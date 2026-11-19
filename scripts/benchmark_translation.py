"""Compare local Sakura CPU/Vulkan speed; optionally save a measured startup profile."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.config import distribution, model_dir
from backend.llama_runtime import SPEC, list_devices, machine_key, prepare_runtime, profile_path, tools_dir
from backend.model_store import snapshot_directory
from backend.translation import SAKURA_ID, TRANSLATION_SPECS


def select_result(results):
    """Require a 10% estimated latency win before replacing the safe 8-thread CPU baseline."""
    valid = [row for row in results if row.get("estimated_seconds", 0) > 0]
    if not valid:
        raise RuntimeError("没有成功的基准测试，请检查日志。")
    best = min(valid, key=lambda row: row["estimated_seconds"])
    baseline = next((row for row in valid if row["backend"] == "cpu" and row["threads"] == 8), None)
    return baseline if baseline and best["estimated_seconds"] > baseline["estimated_seconds"] * 0.9 else best


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--include-vulkan", action="store_true", help="Prepare the verified official Vulkan runtime and test GPU offload")
    parser.add_argument("--save", action="store_true", help="Save the measured choice for subsequent one-click starts")
    default_cache = model_dir() if distribution() == "portable" or os.environ.get("KIKO_MODEL_DIR") else ROOT / ".cache/kiko-whisper"
    parser.add_argument("--model-dir", type=Path, default=default_cache)
    parser.add_argument("--repetitions", type=int, default=3)
    args = parser.parse_args()
    if os.environ.get("KIKO_LLAMA_SERVER"):
        parser.error("此工具测试固定版本运行程序；请先取消 KIKO_LLAMA_SERVER 自定义路径再测。")
    if not 1 <= args.repetitions <= 10:
        parser.error("repetitions must be 1..10")
    import psutil
    for process in psutil.process_iter(["name", "exe"]):
        try:
            if process.info["name"].lower() == "llama-server.exe" and process.info["exe"] and any(
                    Path(process.info["exe"]).resolve().is_relative_to(tools_dir(backend).resolve()) for backend in ("cpu", "vulkan")):
                parser.error("请先关闭本目录 Kiko 的启动窗口，再运行基准测试，避免并发推理影响结果。")
        except (psutil.AccessDenied, psutil.NoSuchProcess):
            continue
    spec = TRANSLATION_SPECS[SAKURA_ID]
    model = snapshot_directory(spec, args.model_dir) / spec["files"][0]
    if not model.is_file() or model.stat().st_size != spec["size"]:
        parser.error("请先在 Kiko 中下载完整 Sakura 模型，或传入 --model-dir 缓存根目录。")
    prepare_runtime("cpu")
    devices = []
    if args.include_vulkan:
        try:
            prepare_runtime("vulkan")
            devices = list_devices()
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            print(f"Vulkan 未就绪，继续测试 CPU：{error}", flush=True)
        print("Vulkan:", devices or "没有检测到可用设备", flush=True)
    folder = profile_path().parent / "performance"
    folder.mkdir(parents=True, exist_ok=True)
    candidates = [("cpu", threads, 0) for threads in sorted({min(count, os.cpu_count() or 1) for count in (4, 6, 8, 12, 16)})]
    if devices:
        candidates += [("vulkan", 8, layers) for layers in (99, 16)]
    results = []
    report = {"runtime_version": SPEC["version"], "machine_key": machine_key(), "devices": devices,
              "time_utc": datetime.now(timezone.utc).isoformat(), "model": SAKURA_ID, "results": results}
    for backend, threads, layers in candidates:
        label = f"{backend}-threads{threads}-layers{layers}"
        command = [str(tools_dir(backend) / "llama-bench.exe"), "-m", str(model), "-p", "256", "-n", "64",
                   "-r", str(args.repetitions), "-t", str(threads), "-ngl", str(layers), "-o", "json"]
        if backend == "vulkan":
            command.extend(["-dev", "Vulkan0"])
        row = {"backend": backend, "threads": threads, "threads_batch": threads, "gpu_layers": layers}
        print("Testing", label, flush=True)
        started = time.perf_counter()
        with (folder / (label + ".json")).open("w", encoding="utf-8") as output, (folder / (label + ".log")).open("w", encoding="utf-8") as log:
            try:
                run = subprocess.run(command, stdout=output, stderr=log, timeout=300,
                                     creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)
                if run.returncode:
                    raise RuntimeError(f"llama-bench exited {run.returncode}; see {label}.log")
                data = json.loads((folder / (label + ".json")).read_text(encoding="utf-8"))
                pp = next(item["avg_ts"] for item in data if item["n_prompt"] == 256 and not item["n_gen"])
                tg = next(item["avg_ts"] for item in data if item["n_gen"] == 64 and not item["n_prompt"])
                row.update(prompt_tokens_per_second=pp, generation_tokens_per_second=tg, estimated_seconds=256 / pp + 64 / tg)
            except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired, StopIteration) as error:
                row["error"] = str(error)
        row["wall_seconds"] = time.perf_counter() - started
        results.append(row)
        (folder / "benchmark-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(row, ensure_ascii=False), flush=True)
    selected = select_result(results)
    print("Selected:", json.dumps(selected, ensure_ascii=False), flush=True)
    if args.save:
        profile = {**selected, "runtime_version": SPEC["version"], "machine_key": machine_key(), "time_utc": report["time_utc"]}
        destination = profile_path()
        temporary = destination.with_suffix(".json.part")
        temporary.write_text(json.dumps(profile, ensure_ascii=False, indent=2), encoding="utf-8")
        temporary.replace(destination)
        print("Saved:", destination, flush=True)
    print("Synthetic token timings are not translation-quality scores. Recheck actual translations before forcing GPU mode.")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
