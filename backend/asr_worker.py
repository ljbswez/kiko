"""Isolated CPU ASR worker. Stdout is reserved for the JSON line protocol."""

import argparse
import contextlib
import gc
import importlib.metadata
import json
import os
from pathlib import Path
import sys
import time

from backend.models import ALIGNER_SPEC, MODEL_SPECS
from backend.verification import STRATEGIES, repair_eligible, repair_ranges, review_reasons
from backend.config import model_dir

_resident = None
_resident_id = None


def snapshot(spec, cache):
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    required = (["encoder-epoch-99-avg-1.onnx", "decoder-epoch-99-avg-1.onnx", "joiner-epoch-99-avg-1.onnx", "tokens.txt"]
                if spec.get("engine") == "sherpa-onnx" else
                ["config.json", "processor_config.json", "tokenizer.json", "tokenizer_config.json", "chat_template.jinja", "model.safetensors"])
    download_options = {"repo_id": spec["repository"], "revision": spec["revision"], "cache_dir": cache,
                        "allow_patterns": ["*.json", "*.jinja", "*.safetensors", "*.txt", "*.onnx"],
                        "ignore_patterns": ["*.int8.onnx"], "max_workers": 2}
    try:
        cached = Path(snapshot_download(**download_options, local_files_only=True))
        if all((cached / name).is_file() and (cached / name).stat().st_size for name in required):
            return str(cached)
    except LocalEntryNotFoundError:
        pass
    if os.environ.get("HF_HUB_OFFLINE") == "1":
        raise RuntimeError("离线权重缓存不完整，请先联网运行 npm run setup:asr。")
    return snapshot_download(**download_options, local_files_only=False)


def load_model(model_id, cache, verified=False):
    global _resident, _resident_id
    key = (model_id, str(Path(cache).resolve()), verified)
    if _resident_id == key and _resident is not None:
        return _resident, True
    _resident = None
    _resident_id = None
    gc.collect()
    spec = MODEL_SPECS[model_id]
    directory = Path(snapshot(spec, cache))
    if spec["engine"] == "sherpa-onnx":
        import sherpa_onnx

        options = dict(
            encoder=str(directory / "encoder-epoch-99-avg-1.onnx"),
            decoder=str(directory / "decoder-epoch-99-avg-1.onnx"),
            joiner=str(directory / "joiner-epoch-99-avg-1.onnx"),
            tokens=str(directory / "tokens.txt"), num_threads=4,
            sample_rate=16000, feature_dim=80, provider="cpu")
        primary = sherpa_onnx.OfflineRecognizer.from_transducer(
            **options, decoding_method="modified_beam_search" if verified else "greedy_search", max_active_paths=4)
        _resident = {"primary": primary, "greedy": sherpa_onnx.OfflineRecognizer.from_transducer(
            **options, decoding_method="greedy_search") if verified else primary}
    else:
        import torch
        from transformers import AutoProcessor, Qwen3ASRForConditionalGeneration, Qwen3ASRForTokenClassification

        torch.set_num_threads(8)
        aligner_directory = snapshot(ALIGNER_SPEC, cache)
        _resident = (
            AutoProcessor.from_pretrained(directory, local_files_only=True),
            Qwen3ASRForConditionalGeneration.from_pretrained(
                directory, dtype=torch.float32, local_files_only=True, attn_implementation="sdpa").eval(),
            AutoProcessor.from_pretrained(aligner_directory, local_files_only=True),
            Qwen3ASRForTokenClassification.from_pretrained(
                aligner_directory, dtype=torch.float32, local_files_only=True, attn_implementation="sdpa").eval(),
        )
    _resident_id = key
    return _resident, False


def reazon_text(model, audio, sample_rate):
    import numpy as np

    stream = model.create_stream()
    stream.accept_waveform(sample_rate, np.pad(audio, int(0.9 * sample_rate)))
    model.decode_stream(stream)
    return stream.result.text.strip()


def speech_segment(text, start_ms, end_ms):
    return {"startMs": round(start_ms), "endMs": round(end_ms), "text": text,
            "words": [], "confidence": None, "timestamp_type": "speech_window",
            "source_model": "reazonspeech-k2-v2"}


def verified_reazon(model, audio, sample_rate, strategy):
    duration = len(audio) / sample_rate
    primary = reazon_text(model["primary"], audio, sample_rate)
    contrast, contrast_error = primary, None
    if strategy == "cross_model":
        try:
            contrast = reazon_text(model["greedy"], audio, sample_rate)
        except Exception as error:
            contrast_error = f"{type(error).__name__}: {error}"
    original = [speech_segment(primary, 0, duration * 1000)] if primary else []
    reasons = review_reasons(primary, contrast, duration, strategy)
    if contrast_error:
        reasons.append("contrast_failed")
    if not reasons:
        return original, None
    repaired = []
    repair_error = None
    try:
        for start, end in repair_ranges(audio, sample_rate):
            text = reazon_text(model["greedy"], audio[start:end], sample_rate)
            if text:
                repaired.append(speech_segment(text, start * 1000 / sample_rate, end * 1000 / sample_rate))
    except Exception as error:
        repair_error = f"{type(error).__name__}: {error}"
    candidate = "".join(segment["text"] for segment in repaired)
    eligible = repair_error is None and repair_eligible(primary, candidate, duration)
    record = {"reasons": reasons, "original": {"text": primary, "segments": original},
              "contrast": {"text": contrast, "error": contrast_error}, "repair": {"text": candidate, "segments": repaired,
              "eligible": eligible, "error": repair_error},
              "selected": "repair" if eligible else "original",
              "selection_reason": "repair_passed_length_gates" if eligible else "repair_rejected_keep_original"}
    return repaired if eligible else original, record


def recognize(request):
    import soundfile as sf

    model_id = request["model"]
    verified = request.get("profile") == "longform_verified"
    strategy = request.get("verification_strategy", "cross_model")
    if verified and (model_id != "reazonspeech-k2-v2" or strategy not in STRATEGIES):
        raise ValueError("不支持的长篇复核配置")
    started = time.perf_counter()
    model, cache_hit = load_model(model_id, request["cache"], verified)
    load_seconds = time.perf_counter() - started
    inference_seconds = 0
    alignment_seconds = 0
    chunks = []
    quality_checks = []
    for filename in request["files"]:
        audio, sample_rate = sf.read(filename, dtype="float32")
        started = time.perf_counter()
        if model_id == "reazonspeech-k2-v2":
            if sample_rate != 16000 or audio.ndim != 1:
                raise ValueError("ReazonSpeech 需要单声道 16 kHz 音频")
            if verified:
                segments, record = verified_reazon(model, audio, sample_rate, strategy)
                if record is not None:
                    record["chunk_index"] = len(chunks)
                    quality_checks.append(record)
            else:
                text = reazon_text(model["primary"], audio, sample_rate)
                segments = [speech_segment(text, 0, len(audio) * 1000 / sample_rate)] if text else []
            words = []
            inference_seconds += time.perf_counter() - started
        else:
            import torch

            processor, network, aligner_processor, aligner = model
            inputs = processor.apply_transcription_request(audio=filename, language="Japanese").to(network.device, network.dtype)
            with torch.inference_mode():
                output = network.generate(**inputs, max_new_tokens=1024, do_sample=False)
            generated = output[:, inputs["input_ids"].shape[1]:]
            if generated.shape[1] >= 1024:
                raise RuntimeError("Qwen 输出达到生成上限，已中止以避免静默漏句。")
            text = processor.decode(generated, return_format="transcription_only")[0].strip()
            inference_seconds += time.perf_counter() - started
            words = []
            if text:
                started = time.perf_counter()
                # Only the actual recognition is aligned; reference text never enters this worker.
                try:
                    alignment_inputs, word_lists = aligner_processor.prepare_forced_aligner_inputs(
                        audio=filename, transcript=text, language="Japanese")
                    alignment_inputs = alignment_inputs.to(aligner.device, aligner.dtype)
                    with torch.inference_mode():
                        outputs = aligner(**alignment_inputs)
                    timestamps = aligner_processor.decode_forced_alignment(
                        logits=outputs.logits, input_ids=alignment_inputs["input_ids"], word_lists=word_lists,
                        timestamp_token_id=aligner.config.timestamp_token_id)[0]
                    words = [{"text": item["text"], "startMs": round(item["start_time"] * 1000),
                              "endMs": round(item["end_time"] * 1000), "confidence": None} for item in timestamps]
                    if not words:
                        raise ValueError("没有返回逐词时间戳")
                except Exception as error:
                    raise RuntimeError(f"Qwen 逐词对齐失败：{error}") from error
                alignment_seconds += time.perf_counter() - started
        duration_ms = round(len(audio) * 1000 / sample_rate)
        if model_id != "reazonspeech-k2-v2":
            segments = [] if not text else [{"startMs": words[0]["startMs"] if words else 0,
                                         "endMs": words[-1]["endMs"] if words else duration_ms,
                                         "text": text, "words": words, "confidence": None}]
        chunks.append(segments)
        print(f"{model_id}: completed chunk {len(chunks)}/{len(request['files'])}", file=sys.stderr, flush=True)
    return {"chunks": chunks, "quality_checks": quality_checks,
            "timing": {"model_load_seconds": load_seconds, "model_cache_hit": cache_hit,
                                           "recognition_seconds": inference_seconds, "alignment_seconds": alignment_seconds},
            "versions": {package: importlib.metadata.version(package) for package in
                         ("torch", "transformers", "nagisa", "sherpa-onnx", "huggingface-hub")}}


def probe():
    import nagisa
    import sherpa_onnx
    import torch
    from transformers import Qwen3ASRForConditionalGeneration, Qwen3ASRForTokenClassification

    nagisa.tagging("日本語の動作確認")
    return {"ok": True, "python": str(Path(sys.executable).resolve()),
            "versions": {name: importlib.metadata.version(name) for name in ("torch", "transformers", "nagisa", "sherpa-onnx")}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--cache", default=str(model_dir()))
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    output = sys.stdout
    if args.probe or args.download:
        with contextlib.redirect_stdout(sys.stderr):
            if args.download:
                for model_id in ("reazonspeech-k2-v2", "qwen3-asr-1.7b"):
                    snapshot(MODEL_SPECS[model_id], args.cache)
                snapshot(ALIGNER_SPEC, args.cache)
            result = probe()
        print(json.dumps(result, ensure_ascii=False), file=output, flush=True)
        return
    for line in sys.stdin:
        try:
            with contextlib.redirect_stdout(sys.stderr):
                result = {"ok": True, "result": recognize(json.loads(line))}
        except Exception as error:
            import traceback
            traceback.print_exc(file=sys.stderr)
            result = {"ok": False, "error": f"{type(error).__name__}: {error}"}
        print(json.dumps(result, ensure_ascii=False), file=output, flush=True)


if __name__ == "__main__":
    main()
