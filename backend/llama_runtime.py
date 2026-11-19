"""Prepare pinned CPU/Vulkan runtimes and manage only our own inference process."""

import atexit
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import socket
import subprocess
import time
import urllib.error
import urllib.request
import zipfile

from backend.config import ROOT, distribution, data_dir, log_dir

SPEC = json.loads((ROOT / "packaging/translation-runtime.json").read_text(encoding="utf-8"))


def tools_dir(backend="cpu"):
    suffix = "-vulkan" if backend == "vulkan" else ""
    return (data_dir() / "tools" if distribution() == "portable" else ROOT / ".cache/tools") / ("llama-" + SPEC["version"] + suffix)


def executable(backend=None):
    custom = os.environ.get("KIKO_LLAMA_SERVER")
    return Path(custom).expanduser().resolve() if custom else tools_dir(backend or runtime_options()["backend"]) / "llama-server.exe"


def profile_path():
    return (data_dir() if distribution() == "portable" else ROOT / ".cache") / "translation-performance.json"


def machine_key():
    # Do not apply measurements from a different computer or OS installation.
    identity = [platform.node(), platform.machine(), platform.processor(), platform.version(), os.cpu_count()]
    return hashlib.sha256(json.dumps(identity).encode()).hexdigest()


def load_profile():
    try:
        profile = json.loads(profile_path().read_text(encoding="utf-8"))
        if (profile["runtime_version"] == SPEC["version"] and profile["machine_key"] == machine_key()
                and profile["backend"] in ("cpu", "vulkan")
                and all(type(profile[key]) is int and 1 <= profile[key] <= 256 for key in ("threads", "threads_batch"))
                and type(profile["gpu_layers"]) is int
                and (profile["gpu_layers"] == 0 if profile["backend"] == "cpu" else 1 <= profile["gpu_layers"] <= 99)):
            return profile
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {}


def integer_setting(name, default, minimum, maximum):
    try:
        value = int(os.environ.get(name, default))
        if minimum <= value <= maximum:
            return value
    except (ValueError, TypeError):
        pass
    raise ValueError(f"{name} 必须为 {minimum}–{maximum} 的整数。")


def runtime_options():
    requested = os.environ.get("KIKO_TRANSLATION_DEVICE", "auto").lower()
    if requested not in ("auto", "cpu", "vulkan"):
        raise ValueError("KIKO_TRANSLATION_DEVICE 必须为 auto、cpu 或 vulkan。")
    profile = load_profile()
    backend = profile.get("backend", "cpu") if requested == "auto" else requested
    # A profile for another backend cannot tune an explicitly selected backend.
    tuned = profile if backend == profile.get("backend") else {}
    threads = integer_setting("KIKO_TRANSLATION_THREADS", tuned.get("threads", min(8, os.cpu_count() or 1)), 1, 256)
    return {"requested": requested, "backend": backend, "threads": threads,
            "threads_batch": integer_setting("KIKO_TRANSLATION_BATCH_THREADS", tuned.get("threads_batch", threads), 1, 256),
            "gpu_layers": integer_setting("KIKO_TRANSLATION_GPU_LAYERS", tuned.get("gpu_layers", 99), 1, 99) if backend == "vulkan" else 0,
            "tuned": bool(tuned)}


def runtime_available():
    return executable().is_file()


def prepare_runtime(backend=None):
    backend = backend or runtime_options()["backend"]
    if backend not in ("cpu", "vulkan"):
        raise ValueError("Unsupported runtime backend")
    if executable(backend).is_file():
        return
    if os.environ.get("KIKO_LLAMA_SERVER"):
        raise RuntimeError("KIKO_LLAMA_SERVER 指定的文件不存在，请修正该设置。")
    if os.name != "nt" or platform.machine().lower() not in ("amd64", "x86_64"):
        raise RuntimeError("请安装本平台的 llama-server，并设置 KIKO_LLAMA_SERVER 为其绝对路径。")
    spec = SPEC["windows-x64-vulkan" if backend == "vulkan" else "windows-x64"]
    folder = tools_dir(backend)
    folder.mkdir(parents=True, exist_ok=True)
    archive = folder / "runtime.zip.part"
    digest = hashlib.sha256()
    with urllib.request.urlopen(spec["url"], timeout=60) as source, archive.open("wb") as destination:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
            destination.write(chunk)
    if digest.hexdigest() != spec["sha256"]:
        archive.unlink(missing_ok=True)
        raise RuntimeError("翻译运行程序 SHA-256 校验失败，请重试。")
    with zipfile.ZipFile(archive) as bundle:
        for entry in bundle.infolist():
            if not (folder / entry.filename).resolve().is_relative_to(folder.resolve()) or (entry.external_attr >> 16) & 0o170000 == 0o120000:
                raise RuntimeError("运行程序压缩包包含不安全路径。")
        bundle.extractall(folder)
    archive.unlink(missing_ok=True)
    if not executable(backend).is_file():
        raise RuntimeError("翻译运行程序解压后缺少 llama-server.exe。")


def list_devices():
    path = executable("vulkan")
    if not path.is_file():
        return []
    result = subprocess.run([str(path), "--list-devices"], capture_output=True, text=True, encoding="utf-8", errors="replace",
                            timeout=30, cwd=path.parent, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    if result.returncode:
        raise RuntimeError("Vulkan 设备检测失败，请检查显卡驱动。")
    return re.findall(r"^\s*(Vulkan\d+):\s*(.+)$", result.stdout, flags=re.MULTILINE)


class LlamaRuntime:
    def __init__(self):
        self.process = None
        self.log = None
        self.model = None
        self.url = None
        self.key = None
        self.options = None
        self.fallback_reason = ""
        self.last_timings = {}
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        atexit.register(self.stop)

    def stop(self):
        if self.process is not None:
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=10)
            self.process = None
        if self.log is not None:
            self.log.close()
            self.log = None
        self.model = self.url = self.key = None
        self.options = None
        self.last_timings = {}

    def status(self):
        configured = runtime_options()
        running = self.process is not None and self.process.poll() is None
        effective = self.options if running else configured
        return {**effective, "running": running, "fallback_reason": self.fallback_reason if running else "",
                "runtime_version": SPEC["version"], "last_timings": self.last_timings}

    def request(self, route, payload=None, timeout=5):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(self.url + route, data=data,
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.key})
        with self.opener.open(req, timeout=timeout) as response:
            return json.load(response)

    def start(self, model):
        location = str(Path(model).resolve())
        if self.model == location and self.process is not None and self.process.poll() is None:
            return
        self.fallback_reason = ""
        options = runtime_options()
        try:
            self._start(location, options)
        except (OSError, RuntimeError) as error:
            if options["backend"] != "vulkan" or not executable("cpu").is_file() or os.environ.get("KIKO_LLAMA_SERVER"):
                raise
            self.fallback_reason = f"Vulkan 加载失败，已回退 CPU：{error}"
            self._start(location, {**options, "backend": "cpu", "gpu_layers": 0, "tuned": False})

    def _start(self, location, options):
        self.stop()
        path = executable(options["backend"])
        if not path.is_file():
            raise FileNotFoundError("请先准备 Sakura 翻译模型及运行程序。")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        self.key = secrets.token_hex(32)
        self.log = (log_dir() / "translation-worker.log").open("a", encoding="utf-8")
        command = [str(path), "--model", location, "--alias", "kiko-translation",
            "--host", "127.0.0.1", "--port", str(port), "--api-key", self.key,
            "--ctx-size", "8192", "--parallel", "1", "--threads", str(options["threads"]), "--threads-batch", str(options["threads_batch"]),
            "--n-gpu-layers", str(options["gpu_layers"]), "--device", "Vulkan0" if options["backend"] == "vulkan" else "none",
            "--no-webui"]
        try:
            self.process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
                cwd=path.parent, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except BaseException:
            self.stop()
            raise
        deadline = time.monotonic() + 180
        try:
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    raise RuntimeError("翻译工作进程启动失败，请查看 translation-worker.log。")
                try:
                    if self.request("/health").get("status") == "ok":
                        self.model = location
                        self.options = options
                        return
                except (OSError, ValueError, urllib.error.URLError):
                    pass
                time.sleep(0.25)
            raise RuntimeError("翻译模型加载超时，请检查内存和 translation-worker.log。")
        except BaseException:
            self.stop()
            raise

    def complete(self, messages, max_tokens=2048, retry=False):
        try:
            return self._complete(messages, max_tokens, retry)
        except (OSError, urllib.error.URLError) as error:
            if (not self.options or self.options["backend"] != "vulkan" or not executable("cpu").is_file()
                    or os.environ.get("KIKO_LLAMA_SERVER") or isinstance(error, urllib.error.HTTPError) and error.code < 500):
                raise
            location, options = self.model, self.options
            self.fallback_reason = f"Vulkan 推理失败，已回退 CPU：{error}"
            self._start(location, {**options, "backend": "cpu", "gpu_layers": 0, "tuned": False})
            return self._complete(messages, max_tokens, retry)

    def _complete(self, messages, max_tokens=2048, retry=False):
        prompt = self.request("/apply-template", {"messages": messages})["prompt"]
        tokens = self.request("/tokenize", {"content": prompt, "add_special": True})["tokens"]
        if len(tokens) + max_tokens > 8192:
            raise ValueError("原文、上下文和术语表超过模型窗口，请减少每批句数、术语或拆分长句；未截断输入。")
        response = self.request("/v1/chat/completions", {
            "model": "kiko-translation", "messages": messages, "temperature": 0.1 if retry else 0.3,
            "top_p": 0.8, "seed": 42, "repeat_penalty": 1.12 if retry else 1.05,
            "max_tokens": max_tokens, "stream": False, "cache_prompt": True,
        }, timeout=600)
        # llama.cpp includes actual prompt/generation timings; expose no source text.
        self.last_timings = response.get("timings", {})
        choice = response["choices"][0]
        if choice.get("finish_reason") == "length":
            raise ValueError("翻译输出达到长度上限，请减少每批句数或拆分长句；未应用截断译文。")
        return choice["message"]["content"]
