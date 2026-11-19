"""Inspect local weights and prepare one download at a time off the API thread."""

import logging
import threading
import time
from pathlib import Path

from backend.models import ALIGNER_SPEC, MODEL_SPECS

LOGGER = logging.getLogger(__name__)


def requirements(spec):
    if "files" in spec:
        return [[name] for name in spec["files"]]
    if spec.get("engine") == "sherpa-onnx":
        return [[name] for name in ("encoder-epoch-99-avg-1.onnx", "decoder-epoch-99-avg-1.onnx",
                                   "joiner-epoch-99-avg-1.onnx", "tokens.txt")]
    if spec.get("engine") == "qwen3-asr":
        return [[name] for name in ("config.json", "processor_config.json", "tokenizer.json",
                                   "tokenizer_config.json", "chat_template.jinja", "model.safetensors")]
    return [["model.bin"], ["config.json"], ["tokenizer.json"], ["vocabulary.txt", "vocabulary.json"]]


def snapshot_directory(spec, cache):
    repository = Path(cache) / ("models--" + spec["repository"].replace("/", "--"))
    revision = spec.get("revision")
    if not revision:
        try:
            revision = (repository / "refs" / "main").read_text(encoding="utf-8").strip()
        except OSError:
            return None
    # Refs are external files. Never allow them to escape the snapshot directory.
    if not revision or any(char not in "0123456789abcdef" for char in revision.lower()):
        return None
    return repository / "snapshots" / revision


def weights_ready(spec, cache):
    directory = snapshot_directory(spec, cache)
    if directory is None:
        return False
    try:
        return all(any((directory / name).is_file() and (directory / name).stat().st_size > 0
                       for name in alternatives) for alternatives in requirements(spec))
    except OSError:
        return False


def dependencies(model_id, registry=MODEL_SPECS):
    specs = [registry[model_id]]
    if model_id == "qwen3-asr-1.7b":
        specs.append({**ALIGNER_SPEC, "engine": "qwen3-asr"})
    return specs


def download_weights(model_id, cache, registry=MODEL_SPECS):
    from huggingface_hub import snapshot_download

    for spec in dependencies(model_id, registry):
        names = [name for alternatives in requirements(spec) for name in alternatives]
        snapshot_download(repo_id=spec["repository"], revision=spec.get("revision", "main"),
                          cache_dir=str(cache), allow_patterns=names, max_workers=2)
        if not weights_ready(spec, cache):
            raise RuntimeError("下载结束但必要文件不完整，请检查磁盘空间、下载端点后重试。")


class ModelStore:
    def __init__(self, cache, downloader=None, registry=MODEL_SPECS):
        self.cache = Path(cache)
        self.registry = registry
        self.downloader = downloader or (lambda model_id, directory: download_weights(model_id, directory, registry))
        self.lock = threading.Lock()
        self.jobs = {}
        self.active = None

    def ready(self, model_id):
        return all(weights_ready(spec, self.cache) for spec in dependencies(model_id, self.registry))

    def status(self, model_id):
        ready = self.ready(model_id)
        with self.lock:
            job = dict(self.jobs.get(model_id, {}))
        state = "downloading" if job.get("state") == "downloading" else "ready" if ready else job.get("state", "missing")
        if state == "ready" and not ready:
            state = "missing"
        return {"id": model_id, "weights_ready": ready, **job, "state": state,
                "error": "" if ready and state != "downloading" else job.get("error", ""),
                "repository": self.registry[model_id]["repository"],
                "source_url": "https://huggingface.co/" + self.registry[model_id]["repository"]}

    def prepare(self, model_id):
        if model_id not in self.registry:
            raise ValueError("不支持的模型")
        if self.ready(model_id):
            return
        with self.lock:
            if self.active is not None:
                if self.active == model_id:
                    return
                raise RuntimeError("另一个模型正在下载，请等待完成后重试。")
            self.active = model_id
            self.jobs[model_id] = {"state": "downloading", "error": "", "started_at": time.time()}
        threading.Thread(target=self._download, args=(model_id,), daemon=True, name="kiko-model-download").start()

    def _download(self, model_id):
        try:
            self.downloader(model_id, self.cache)
            if not self.ready(model_id):
                raise RuntimeError("模型文件不完整，请重试下载。")
            result = {"state": "ready", "error": "", "finished_at": time.time()}
        except Exception as error:
            LOGGER.exception("Model preparation failed: %s", model_id)
            result = {"state": "error", "error": f"下载失败（{type(error).__name__}）。请检查网络、HF_ENDPOINT 和磁盘空间后重试；详情见日志。",
                      "finished_at": time.time()}
        with self.lock:
            self.jobs[model_id] = result
            self.active = None
