import gc
import platform
import shutil

import psutil
import json
import math
import os
import tempfile
import time
import wave
from pathlib import Path
from threading import Lock

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.concurrency import run_in_threadpool

from backend.audio import SAMPLE_RATE, VAD_SETTINGS, offset_segments, prepare_audio
from backend.metrics import MemoryMonitor
from backend.models import ALIGNER_SPEC, MODEL_SPECS, PROFILES, SEARCH_BEAMS, decoding_options, model_capabilities
from backend.runtime import run_worker, runtime_status, stop_worker
from backend.verification import RULES, STRATEGIES, whisper_eligible
from backend.config import ROOT, VERSION, data_dir, development_origins, distribution, model_dir, workspace_id
from backend.model_store import ModelStore
from backend.translation import DEFAULT_TRANSLATION_MODEL, LANGUAGES, TRANSLATION_SPECS, TranslationStore, LocalTranslator, TranslationRequest, translation_available

app = FastAPI(title="Kiko Local Transcription")
app.add_middleware(CORSMiddleware, allow_origins=development_origins(), allow_methods=["GET", "POST"], allow_headers=["Content-Type"])
if distribution() == "portable":
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
MODEL_CACHE = str(model_dir())
MODEL_STORE = ModelStore(MODEL_CACHE)
TRANSLATION_STORE = TranslationStore(MODEL_CACHE)
TRANSLATOR = LocalTranslator()
INFERENCE_LOCK = Lock()
_loaded_model = None
_loaded_key = None


@app.middleware("http")
async def local_origin(request, call_next):
    origin = request.headers.get("origin")
    if origin and origin != str(request.base_url).rstrip("/") and origin not in development_origins():
        return JSONResponse({"detail": "仅允许 Kiko 本机页面访问。"}, status_code=403)
    return await call_next(request)


@app.get("/__kiko")
def instance_info():
    return {"app": "kiko", "version": VERSION, "api_version": 8, "distribution": distribution(), "workspace_id": workspace_id()}


@app.get("/translation/models")
def translation_models():
    return {"available": any(translation_available(model_id) for model_id in TRANSLATION_SPECS),
            "runtime": TRANSLATOR.llama.status(),
            "default_model": DEFAULT_TRANSLATION_MODEL, "languages": LANGUAGES,
            "models": [{**TRANSLATION_STORE.status(model_id), **{key: spec[key] for key in
                        ("label", "engine", "context", "glossary", "license")},
                        "directions": spec.get("directions"), "available": translation_available(model_id)}
                       for model_id, spec in TRANSLATION_SPECS.items()]}


@app.post("/translation/models/{model_id}/prepare", status_code=202)
def prepare_translation_model(model_id: str):
    if model_id not in TRANSLATION_SPECS:
        raise HTTPException(400, "不支持的翻译模型。")
    if TRANSLATION_SPECS[model_id]["engine"] != "llama.cpp" and not translation_available(model_id):
        raise HTTPException(503, "翻译依赖缺失，请关闭启动窗口后重新双击启动 Kiko.cmd。")
    try:
        TRANSLATION_STORE.prepare(model_id)
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    return TRANSLATION_STORE.status(model_id)


@app.post("/translate")
def translate(request: TranslationRequest):
    global _loaded_model, _loaded_key
    if not translation_available(request.model):
        raise HTTPException(503, "翻译依赖缺失，请重新启动 Kiko。")
    if not TRANSLATION_STORE.status(request.model)["weights_ready"]:
        raise HTTPException(409, "请先下载本地翻译模型。")
    if not INFERENCE_LOCK.acquire(blocking=False):
        raise HTTPException(409, "本机正在识别或翻译，请等待完成后重试。")
    try:
        _loaded_model = None
        _loaded_key = None
        stop_worker()
        gc.collect()
        started = time.perf_counter()
        lines = TRANSLATOR.translate(request, MODEL_CACHE)
        return {"model": request.model, "source": request.source, "target": request.target,
                "lines": lines, "timing": {"seconds": time.perf_counter() - started, "cache_hit": bool(TRANSLATOR.cache_hit)}}
    except (ValueError, FileNotFoundError) as error:
        raise HTTPException(400, str(error)) from error
    except Exception as error:
        raise HTTPException(502, f"本地翻译失败：{error}") from error
    finally:
        INFERENCE_LOCK.release()


def hardware_info():
    gpu = []
    if os.name == "nt":
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DEVICEMAP\VIDEO") as devices:
                for index in range(winreg.QueryInfoKey(devices)[1]):
                    key = winreg.EnumValue(devices, index)[1]
                    if not isinstance(key, str) or not key.lower().startswith("\\registry\\machine\\"):
                        continue
                    try:
                        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key[18:]) as adapter:
                            name = winreg.QueryValueEx(adapter, "DriverDesc")[0]
                            if isinstance(name, str) and name not in gpu:
                                gpu.append(name)
                    except OSError:
                        continue
        except OSError:
            pass
    location = Path(MODEL_CACHE)
    while not location.exists() and location.parent != location:
        location = location.parent
    try:
        free = round(shutil.disk_usage(location).free / 2**30, 1)
    except OSError:
        free = None
    return {"cpu": platform.processor() or platform.machine(), "threads": psutil.cpu_count() or 1,
            "memory_gb": round(psutil.virtual_memory().total / 2**30, 1), "gpu": gpu,
            "disk_free_gb": free, "whisper_device": "CUDA" if os.environ.get("KIKO_CUDA") == "1" else "CPU"}


@app.get("/models")
def model_status():
    return {"hardware": hardware_info(), "models": [MODEL_STORE.status(model_id) for model_id in MODEL_SPECS],
            "translation": translation_models(),
            "cache_dir": MODEL_CACHE, "data_dir": str(data_dir()),
            "endpoint": os.environ.get("HF_ENDPOINT", "https://huggingface.co")}


@app.post("/models/{model_id}/prepare", status_code=202)
def prepare_model(model_id: str):
    if model_id not in MODEL_SPECS:
        raise HTTPException(400, "不支持的模型。")
    if "engine" in MODEL_SPECS[model_id] and not runtime_status()["available"]:
        raise HTTPException(503, runtime_status()["error"])
    try:
        MODEL_STORE.prepare(model_id)
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from error
    return MODEL_STORE.status(model_id)


# Only expose compiled frontend assets, never the repository, caches or uploads.
if (ROOT / "dist" / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=ROOT / "dist" / "assets"), name="assets")


@app.get("/", include_in_schema=False)
def frontend():
    index = ROOT / "dist" / "index.html"
    if not index.is_file():
        raise HTTPException(503, "页面尚未构建，请运行 npm run build。")
    return FileResponse(index, headers={"Cache-Control": "no-store"})


def recommended_longform():
    path = Path(__file__).resolve().parent / "longform-recommendation.json"
    if path.exists():
        try:
            recommendation = json.loads(path.read_text(encoding="utf-8"))
            if (recommendation.get("verified") and recommendation.get("model") in MODEL_SPECS and
                    recommendation.get("profile") in model_capabilities(recommendation["model"])["profiles"]):
                return recommendation
        except (OSError, ValueError):
            pass
    return {"model": "large-v3-turbo", "profile": "standard", "verified": False,
            "reason": "上一轮长录音最佳配置；新增长篇模式仍需对比验证。"}


@app.get("/health")
def health():
    try:
        import faster_whisper  # noqa: F401
        whisper_available = True
    except ImportError:
        whisper_available = False
    runtime = runtime_status()
    models = []
    for model_id, spec in MODEL_SPECS.items():
        external = "engine" in spec
        available = whisper_available and (not external or runtime["available"])
        models.append({"id": model_id, "label": spec["label"], **model_capabilities(model_id), "available": available,
                       "error": runtime["error"] if external else ("" if whisper_available else "请安装 backend/requirements.txt")})
    return {"ok": whisper_available, "engine": "faster-whisper" if whisper_available else None, "api_version": 8,
            "version": VERSION, "distribution": distribution(), "workspace_id": workspace_id(),
            "engines": sorted({model["engine"] for model in models if model["available"]}),
            "model_ids": [model["id"] for model in models if model["available"]], "models": models,
            "search_modes": list(SEARCH_BEAMS), "profiles": list(PROFILES),
            "verification_strategies": list(STRATEGIES),
            "optional_runtime": runtime, "recommended_longform": recommended_longform(),
            "translation": {"available": translation_available(), "models": list(TRANSLATION_SPECS)}}


def validate_options(model_id, search, hotwords, profile):
    if model_id not in MODEL_SPECS:
        raise HTTPException(400, "不支持的模型，请选择：" + ", ".join(MODEL_SPECS))
    if search not in SEARCH_BEAMS or profile not in PROFILES:
        raise HTTPException(400, "不支持的搜索或处理模式。")
    capability = model_capabilities(model_id)
    if profile not in capability["profiles"]:
        raise HTTPException(400, "该模型仅支持：" + ", ".join(capability["profiles"]))
    if not capability["search"] and search != "standard":
        raise HTTPException(400, "该模型不支持 Whisper Beam 搜索设置。")
    if not capability["hotwords"] and hotwords.strip():
        raise HTTPException(400, "该模型暂不支持关键词设置。")
    if "engine" in MODEL_SPECS[model_id] and not runtime_status()["available"]:
        raise HTTPException(503, runtime_status()["error"])


@app.post("/transcribe")
async def transcribe(audio: UploadFile = File(...), model_size: str = Form("small"),
                     search: str = Form("standard"), hotwords: str = Form("", max_length=500),
                     profile: str = Form("standard"), verification_strategy: str = Form("cross_model")):
    validate_options(model_size, search, hotwords, profile)
    if verification_strategy not in STRATEGIES or (profile != "longform_verified" and verification_strategy != "cross_model"):
        raise HTTPException(400, "不支持的复核策略；repair_only 仅供长篇增强对比实验使用。")
    content = await audio.read()
    if not content:
        raise HTTPException(400, "音频文件为空。")
    suffix = Path(audio.filename or "audio.wav").suffix or ".wav"
    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as temp:
        temp.write(content)
        source = temp.name
    try:
        if profile == "longform_verified":
            return await run_in_threadpool(recognize, source, model_size, search, hotwords, profile, verification_strategy)
        return await run_in_threadpool(recognize, source, model_size, search, hotwords, profile)
    except HTTPException:
        raise
    except (ValueError, EOFError) as error:
        raise HTTPException(400, str(error)) from error
    except Exception as error:
        raise HTTPException(502, f"本地识别失败：{error}") from error
    finally:
        Path(source).unlink(missing_ok=True)


def finite_or_none(value):
    return value if isinstance(value, (int, float)) and math.isfinite(value) else None


def whisper_segments(segments):
    result = []
    for segment in segments:
        words = [{"startMs": round((word.start or 0) * 1000), "endMs": round((word.end or 0) * 1000),
                  "text": word.word.strip(), "confidence": finite_or_none(getattr(word, "probability", None))} for word in (segment.words or [])]
        result.append({"startMs": round(segment.start * 1000), "endMs": round(segment.end * 1000),
                       "text": segment.text.strip(), "words": words, "confidence": finite_or_none(getattr(segment, "avg_logprob", None))})
    return result


def external_chunks(audio, chunks, model_id, profile="longform", verification_strategy="cross_model"):
    with tempfile.TemporaryDirectory(prefix="kiko-asr-") as temporary:
        files = []
        for index, chunk in enumerate(chunks):
            path = Path(temporary) / f"{index:04d}.wav"
            with wave.open(str(path), "wb") as output:
                output.setparams((1, 2, SAMPLE_RATE, 0, "NONE", "not compressed"))
                output.writeframes(np.clip(np.rint(audio[chunk["start"]:chunk["end"]] * 32768), -32768, 32767).astype("<i2").tobytes())
            files.append(str(path))
        return run_worker({"model": model_id, "cache": MODEL_CACHE, "files": files,
                           "profile": profile, "verification_strategy": verification_strategy})


def model_revision(model_id):
    spec = MODEL_SPECS[model_id]
    ref = Path(MODEL_CACHE) / ("models--" + spec["repository"].replace("/", "--")) / "refs" / "main"
    return spec.get("revision") or (ref.read_text(encoding="utf-8").strip() if ref.exists() else None)


def verify_with_whisper(audio, chunks, local_results, checks):
    """Release ONNX before loading Whisper; a failed review preserves prior text."""
    global _loaded_model, _loaded_key
    from faster_whisper import WhisperModel

    timing = {"verification_model_load_seconds": 0, "verification_seconds": 0}
    if not checks:
        return timing
    stop_worker()
    started = time.perf_counter()
    key = ("large-v3", "cpu", "int8", MODEL_CACHE)
    try:
        if _loaded_model is None or _loaded_key != key:
            _loaded_model = None
            _loaded_key = None
            gc.collect()
            _loaded_model = WhisperModel(MODEL_SPECS["large-v3"]["repository"], device="cpu", compute_type="int8",
                                         download_root=MODEL_CACHE, local_files_only=True)
            _loaded_key = key
    except Exception as error:
        for check in checks:
            check["whisper"] = {"text": "", "segments": [], "eligible": False,
                                "error": f"{type(error).__name__}: {error}"}
        timing["verification_model_load_seconds"] = time.perf_counter() - started
        return timing
    timing["verification_model_load_seconds"] = time.perf_counter() - started
    started = time.perf_counter()
    for check in checks:
        index = check["chunk_index"]
        chunk = chunks[index]
        duration = (chunk["end"] - chunk["start"]) / SAMPLE_RATE
        candidate = {"text": "", "segments": [], "eligible": False, "error": None}
        try:
            native, _ = _loaded_model.transcribe(audio[chunk["start"]:chunk["end"]], language="ja", task="transcribe",
                                                 beam_size=5, temperature=0, condition_on_previous_text=False,
                                                 vad_filter=False, word_timestamps=True)
            native = list(native)
            candidate["segments"] = whisper_segments(native)
            candidate["text"] = "".join(segment["text"] for segment in candidate["segments"])
            candidate["metrics"] = [{"avg_logprob": finite_or_none(segment.avg_logprob), "no_speech_prob": finite_or_none(segment.no_speech_prob),
                                     "compression_ratio": finite_or_none(segment.compression_ratio)} for segment in native]
            candidate["eligible"] = whisper_eligible(native, duration)
            if candidate["eligible"]:
                for segment in candidate["segments"]:
                    segment.update(source_model="large-v3", timestamp_type="word")
                # Validate/bound the candidate before replacing the safe existing result.
                offset_segments(candidate["segments"], chunk["start"], chunk["end"], len(audio) / SAMPLE_RATE)
                local_results[index] = candidate["segments"]
                check["selected"] = "whisper"
                check["selection_reason"] = "whisper_passed_confidence_gates"
        except Exception as error:
            candidate["eligible"] = False
            candidate["error"] = f"{type(error).__name__}: {error}"
        check["whisper"] = candidate
    timing["verification_seconds"] = time.perf_counter() - started
    return timing


def recognize(source, model_size, search="standard", hotwords="", profile="standard", verification_strategy="cross_model"):
    global _loaded_model, _loaded_key
    from faster_whisper import WhisperModel

    with INFERENCE_LOCK, MemoryMonitor() as memory:
        TRANSLATOR.unload()
        spec = MODEL_SPECS[model_size]
        external = "engine" in spec
        device = "cuda" if not external and os.environ.get("KIKO_CUDA", "0") == "1" else "cpu"
        compute = "float32" if external else ("float16" if device == "cuda" else "int8")
        started = time.perf_counter()
        if external:
            _loaded_model = None
            _loaded_key = None
            gc.collect()
            load_seconds, cache_hit = 0, False
        else:
            stop_worker()
            key = (model_size, device, compute, MODEL_CACHE)
            cache_hit = _loaded_key == key and _loaded_model is not None
            if not cache_hit:
                _loaded_model = None
                _loaded_key = None
                gc.collect()
                _loaded_model = WhisperModel(spec["repository"], device=device, compute_type=compute, download_root=MODEL_CACHE)
                _loaded_key = key
            load_seconds = time.perf_counter() - started
        options = decoding_options(model_size, search, hotwords, profile) if not external else {
            "language": "ja", "word_timestamps": model_capabilities(model_size)["word_timestamps"],
            "beam_size": 1,
            "decoding_method": "greedy_search" if model_size == "reazonspeech-k2-v2" else "greedy",
            "boundary_silence_seconds": 0.9 if model_size == "reazonspeech-k2-v2" else 0,
            "hotwords": "", "max_new_tokens": 1024 if model_size == "qwen3-asr-1.7b" else None}
        verified = profile == "longform_verified"
        if verified:
            options.update(beam_size=4, decoding_method="modified_beam_search", contrast_decoding_method="greedy_search",
                           verification_strategy=verification_strategy)
        started = time.perf_counter()
        alignment_seconds, clamped, windows, versions = 0, 0, [], {}
        checks = []
        verification_timing = {"verification_model_load_seconds": 0, "verification_seconds": 0}
        if profile == "standard":
            segments, info = _loaded_model.transcribe(source, **options)
            result = whisper_segments(segments)
            duration = info.duration
        else:
            audio, chunks = prepare_audio(source)
            duration = len(audio) / SAMPLE_RATE
            windows = [{"startMs": round(chunk["start"] * 1000 / SAMPLE_RATE),
                        "endMs": round(chunk["end"] * 1000 / SAMPLE_RATE), "hard_cut": chunk["hard_cut"]} for chunk in chunks]
            if external and chunks:
                response = external_chunks(audio, chunks, model_size, profile, verification_strategy)
                local_results = response["chunks"]
                load_seconds = response["timing"]["model_load_seconds"]
                cache_hit = response["timing"]["model_cache_hit"]
                alignment_seconds = response["timing"]["alignment_seconds"]
                versions = response["versions"]
                checks = response.get("quality_checks", [])
                if verified and verification_strategy == "cross_model":
                    verification_timing = verify_with_whisper(audio, chunks, local_results, checks)
            elif external:
                local_results = []
            else:
                local_results = []
                for chunk in chunks:
                    segments, _ = _loaded_model.transcribe(audio[chunk["start"]:chunk["end"]], **options)
                    local_results.append(whisper_segments(segments))
            if len(local_results) != len(chunks):
                raise RuntimeError("分段识别数量不一致，已中止。")
            result = []
            for local, chunk in zip(local_results, chunks):
                positioned, count = offset_segments(local, chunk["start"], chunk["end"], duration)
                result.extend(positioned)
                clamped += count
            for check in checks:
                chunk = chunks[check["chunk_index"]]
                check.update(startMs=round(chunk["start"] * 1000 / SAMPLE_RATE),
                             endMs=round(chunk["end"] * 1000 / SAMPLE_RATE),
                             status="partial" if any(check.get(name, {}).get("error") for name in ("repair", "whisper", "contrast")) else "reviewed")
                for name in ("original", "repair", "whisper"):
                    if name in check:
                        check[name]["segments"], _ = offset_segments(check[name].get("segments", []),
                            chunk["start"], chunk["end"], duration)
        for index, segment in enumerate(result):
            segment["id"] = str(index)
        inference_seconds = time.perf_counter() - started - (load_seconds if external else 0) - verification_timing["verification_model_load_seconds"]
        revision = model_revision(model_size)
        timestamp_type = "speech_window" if model_size == "reazonspeech-k2-v2" else ("segment" if model_size == "kotoba-v2" else "word")
        if any(check["selected"] == "whisper" for check in checks):
            timestamp_type = "mixed"
        return {"language": "ja", "duration": duration, "segments": result,
                "model": model_size, "repository": spec["repository"], "model_revision": revision,
                "engine": spec.get("engine", "faster-whisper"), "profile": profile,
                "device": device, "compute_type": compute, "decoding": options, "versions": versions,
                "timestamp_type": timestamp_type,
                "quality_checks": checks,
                "verification": {"strategy": verification_strategy, "rules": RULES,
                    "fallback_model": {"model": "large-v3", "repository": MODEL_SPECS["large-v3"]["repository"],
                        "revision": model_revision("large-v3"), "device": "cpu", "compute_type": "int8",
                        "decoding": {"beam_size": 5, "temperature": 0, "condition_on_previous_text": False,
                                     "vad_filter": False, "word_timestamps": True}} if verification_strategy == "cross_model" else None,
                    "notice": "复核和置信度阈值不能证明转写正确，请回听。"} if verified else None,
                "aligner": ALIGNER_SPEC if model_size == "qwen3-asr-1.7b" else None,
                "segmentation": {"sample_rate": SAMPLE_RATE, "vad": VAD_SETTINGS if profile != "standard" else None,
                                 "max_chunk_seconds": 28 if profile != "standard" else None,
                                 "chunks": windows, "clamped_timestamp_fields": clamped},
                "memory": {"peak_rss_bytes": memory.peak, "method": "100ms sampled sum of service and worker RSS; shared pages may be counted twice"},
                "timing": {"model_load_seconds": load_seconds, "inference_seconds": max(0, inference_seconds),
                           **verification_timing,
                           "alignment_seconds": alignment_seconds if external else None, "model_cache_hit": cache_hit}}
