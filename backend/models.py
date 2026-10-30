"""Allowlisted local Japanese ASR models and reproducible decoding settings."""

MODEL_SPECS = {
    "small": {"repository": "Systran/faster-whisper-small", "label": "Whisper Small"},
    "medium": {"repository": "Systran/faster-whisper-medium", "label": "Whisper Medium"},
    "large-v3-turbo": {"repository": "mobiuslabsgmbh/faster-whisper-large-v3-turbo", "label": "Whisper Large v3 Turbo"},
    "large-v3": {"repository": "Systran/faster-whisper-large-v3", "label": "Whisper Large v3"},
    "kotoba-v2": {"repository": "kotoba-tech/kotoba-whisper-v2.0-faster", "label": "Kotoba Whisper v2.0"},
    "qwen3-asr-1.7b": {
        "repository": "Qwen/Qwen3-ASR-1.7B-hf", "label": "Qwen3-ASR 1.7B", "engine": "qwen3-asr",
        "revision": "bcd2b5b7f32b480ab5790554cfa8347f246a14f3",
    },
    "reazonspeech-k2-v2": {
        "repository": "reazon-research/reazonspeech-k2-v2", "label": "ReazonSpeech K2 v2", "engine": "sherpa-onnx",
        "revision": "291488c8151be24d7da4bf7af26e533fad96e407",
    },
}

SEARCH_BEAMS = {"standard": 5, "expanded": 10}
PROFILES = ("standard", "longform", "longform_verified")
ALIGNER_SPEC = {"repository": "Qwen/Qwen3-ForcedAligner-0.6B-hf",
                "revision": "c07281df297b9905d24a508279258cccf987a064"}


def model_capabilities(model_id):
    external = "engine" in MODEL_SPECS[model_id]
    profiles = (["longform", "longform_verified"] if model_id == "reazonspeech-k2-v2" else
                ["longform"] if external else ["standard"] if model_id == "kotoba-v2" else ["standard", "longform"])
    return {"profiles": profiles,
            "search": not external, "hotwords": not external,
            "word_timestamps": model_id not in ("kotoba-v2", "reazonspeech-k2-v2"),
            "engine": MODEL_SPECS[model_id].get("engine", "faster-whisper")}


def decoding_options(model_id, search="standard", hotwords="", profile="standard"):
    options = {
        "language": "ja", "task": "transcribe", "word_timestamps": True,
        "vad_filter": True, "beam_size": SEARCH_BEAMS[search],
    }
    if model_id == "kotoba-v2":
        # Settings recommended by the publisher of the Japanese distilled model.
        # Its converted config retains large-v3 alignment heads outside the
        # distilled decoder's layers. Native word alignment crashes on Windows;
        # use real segment timestamps and leave words empty for this model.
        options.update(chunk_length=15, condition_on_previous_text=False, word_timestamps=False)
    if hotwords.strip():
        options["hotwords"] = hotwords.strip()
    if profile == "longform":
        options.update(condition_on_previous_text=False, vad_filter=False)
    return options
