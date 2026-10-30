"""Run frozen longform configurations, audit saved responses, and gate promotion."""

import argparse
from datetime import datetime, timezone
import hashlib
import html
import json
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent / "speech-evaluation"))
from evaluate import compare_lines, save_json, score, validate_timestamps

CONFIGS = {
    "turbo": {"model": "large-v3-turbo", "profile": "standard", "strategy": "cross_model"},
    "repair": {"model": "reazonspeech-k2-v2", "profile": "longform_verified", "strategy": "repair_only"},
    "cross_model": {"model": "reazonspeech-k2-v2", "profile": "longform_verified", "strategy": "cross_model"},
}
IMPLEMENTATION = tuple(ROOT / "backend" / name for name in
                       ("verification.py", "models.py", "server.py", "asr_worker.py", "audio.py"))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def validation_materials(manifest):
    clips = manifest["clips"]
    readers = {clip.get("reader") for clip in clips} - {None, "", "ekzemplaro"}
    return (len(clips) == 3 and len(readers) >= 2 and all(
        clip.get("reader") in readers and 300 <= clip.get("duration_seconds", 0) <= 900 and
        clip.get("human") is True and clip.get("continuous") is True and clip.get("spoken_language") == "ja" and
        clip.get("kind") in ("reading", "speech") and clip.get("audio_url") and clip.get("reference_url")
        for clip in clips) and any(clip.get("kind") == "speech" for clip in clips))


def freeze_dataset(base, role):
    manifest = load(base / "manifest.json")
    if role == "validation" and not validation_materials(manifest):
        raise ValueError("新验证集须有三段 5–15 分钟连续真人日语录音、至少两名新说话者及一段真实演讲。")
    ids = [clip["id"] for clip in manifest["clips"]]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate clip ID")
    audio_hashes = {}
    for clip in manifest["clips"]:
        path = (base / "audio" / clip["filename"]).resolve()
        if not path.is_relative_to((base / "audio").resolve()):
            raise ValueError("Audio path escapes dataset")
        actual = digest(path)
        if actual != clip["audio_sha256"] or not "".join(clip["reference_lines"]).strip():
            raise ValueError("Audio hash or independent reference is invalid")
        audio_hashes[clip["id"]] = actual
    frozen = {"role": role, "manifest_sha256": digest(base / "manifest.json"), "audio_sha256": audio_hashes,
              "implementation_sha256": {str(path.relative_to(ROOT)): digest(path) for path in IMPLEMENTATION}}
    destination = base / "verification-freeze.json"
    if destination.exists() and load(destination) != frozen:
        raise ValueError("冻结数据或实现已改变；请使用新的实验目录，不能覆盖已冻结的验证轮次。")
    save_json(destination, frozen)
    return manifest, frozen


def audit_run(path, base, manifest, frozen, config):
    run = load(path / "run.json")
    if run["status"] != "completed" or run.get("profile", "standard") != config["profile"] or run.get("search", "standard") != "standard":
        raise ValueError("Run incomplete or wrong decoding configuration")
    if run.get("source_sha256", {}).get("manifest.json") != frozen["manifest_sha256"]:
        raise ValueError("Run used a different frozen reference")
    if config["profile"] == "longform_verified":
        if run.get("verification_strategy") != config["strategy"] or run.get("implementation_sha256") != frozen["implementation_sha256"]:
            raise ValueError("Enhanced run strategy or implementation differs from frozen policy")
    rows = []
    selected = [row for row in run["results"] if row["model"] == config["model"]]
    if sorted(row["clip_id"] for row in selected) != sorted(clip["id"] for clip in manifest["clips"]):
        raise ValueError("Missing or duplicate recordings")
    for saved in selected:
        clip = next(clip for clip in manifest["clips"] if clip["id"] == saved["clip_id"])
        reference = "".join(clip["reference_lines"])
        response_path = path / f"{config['model']}_{clip['id']}.json"
        response = load(response_path)
        validate_timestamps(response)
        hypothesis = "".join(segment["text"] for segment in response["segments"])
        if (response["model"] != config["model"] or response.get("profile", "standard") != config["profile"] or
                saved["reference"] != reference or saved["hypothesis"] != hypothesis or
                saved["audio_sha256"] != frozen["audio_sha256"][clip["id"]] or saved["score"] != score(reference, hypothesis)):
            raise ValueError("Saved output, input or score is inconsistent")
        if frozen["role"] == "validation" and not 300 <= response["duration"] <= 900:
            raise ValueError("Actual validation recording duration is outside 5–15 minutes")
        decoding = response["decoding"]
        if decoding.get("hotwords") or decoding.get("initial_prompt"):
            raise ValueError("Reference prompting is prohibited")
        if config["profile"] == "longform_verified":
            if (decoding.get("beam_size") != 4 or decoding.get("decoding_method") != "modified_beam_search" or
                    response["verification"]["strategy"] != config["strategy"]):
                raise ValueError("Unexpected actual verification configuration")
        rows.append({"clip_id": clip["id"], "score": saved["score"], "response": response,
                     "response_path": response_path.relative_to(base).as_posix(), "reference_lines": clip["reference_lines"],
                     "hypothesis": hypothesis, "audio_file": clip["filename"]})
    return rows


def promotion_gate(results, role, materials_ok, reviewed):
    summaries = {}
    for name, rows in results.items():
        errors = sum(row["score"]["errors"] for row in rows)
        characters = sum(row["score"]["reference_characters"] for row in rows)
        summaries[name] = {"errors": errors, "characters": characters, "cer": errors / characters}
    turbo, repair, cross = (summaries[name] for name in CONFIGS)
    base_clips = {row["clip_id"]: row["score"]["cer"] for row in results["turbo"]}
    checks = {"independent_validation_set": role == "validation" and materials_ok,
              "better_than_repair": cross["cer"] < repair["cer"],
              "ten_percent_better_than_turbo": cross["errors"] * turbo["characters"] * 10 <= turbo["errors"] * cross["characters"] * 9,
              "no_clip_regresses_over_two_points": all(row["score"]["cer"] <= base_clips[row["clip_id"]] + .02 for row in results["cross_model"]),
              "manual_source_and_audio_review": reviewed,
              "no_failed_verification": all(not check.get(name, {}).get("error") for row in results["cross_model"]
                  for check in row["response"].get("quality_checks", []) for name in ("contrast", "repair", "whisper"))}
    return {"passed": all(checks.values()), "checks": checks, "summary": summaries}


def review_template(frozen, runs, results):
    return {"manifest_sha256": frozen["manifest_sha256"], "implementation_sha256": frozen["implementation_sha256"],
            "runs": runs, "source_verified": False,
            "windows": {f"{name}:{row['clip_id']}:{check['chunk_index']}": {
                "output_checked": False, "boundaries_checked": False, "no_unread_full_sentence": False}
                for name, rows in results.items() for row in rows for check in row["response"].get("quality_checks", [])}}


def review_complete(review, expected):
    return (all(review.get(key) == expected[key] for key in ("manifest_sha256", "implementation_sha256", "runs")) and
            review.get("source_verified") is True and set(review.get("windows", {})) == set(expected["windows"]) and
            all(all(row.get(key) is True for key in ("output_checked", "boundaries_checked", "no_unread_full_sentence"))
                for row in review.get("windows", {}).values()))


def write_report(base, frozen, runs, results, gate):
    lines = ["# 长篇增强模式：冻结配置对比", "", f"数据用途：{frozen['role']}。仅新验证集及人工回听全部通过才允许更新推荐。", "",
             "| 配置 | 错误数 / 原文字数 | CER |", "| --- | ---: | ---: |"]
    for name, item in gate["summary"].items():
        lines.append(f"| {name} | {item['errors']} / {item['characters']} | {item['cer']:.2%} |")
    lines += ["", "turbo：原标准模式；repair：束搜索 4＋稀疏片段 15 秒重分段；cross_model：增加解码分歧检测与 Large v3 复核。", "",
              "更多文字和更高置信度不能证明正确；CER 保留汉字、假名及旧写法差异。", "", "## 推荐门槛", ""]
    lines += [f"- {name}: {passed}" for name, passed in gate["checks"].items()]
    lines += ["", f"最终通过：{gate['passed']}。未通过时不修改现有推荐。", "", "## 原始实测记录", ""]
    lines += ["旧 Turbo 耗时来自上一轮，不能与本轮时间直接当作隔离性能基准比较；未采集的内存显示为未记录。", ""]
    cards = []
    for name, rows in results.items():
        for row in rows:
            response = row["response"]
            peak = (response.get("memory") or {}).get("peak_rss_bytes")
            memory = f"{peak / 1024**3:.2f} GiB" if peak else "未记录"
            lines += [f"- {name} / {row['clip_id']}：CER {row['score']['cer']:.2%}；"
                      f"[原始响应]({row['response_path']})；推理 {response['timing']['inference_seconds']:.2f} 秒；"
                      f"峰值 RSS {memory}。"]
            reviews = []
            for check in response.get("quality_checks", []):
                candidates = "".join(f"<details><summary>{candidate}</summary><p>{html.escape(check[candidate]['text'])}</p></details>"
                                     for candidate in ("original", "repair", "whisper") if candidate in check)
                reviews.append(f"<article><button data-seek='{max(0, check['startMs'] / 1000 - 1)}'>回听 "
                               f"{check['startMs'] / 1000:.2f}–{check['endMs'] / 1000:.2f} 秒</button>"
                               f"<p>采用 {html.escape(check['selected'])}；{html.escape(check['selection_reason'])}</p>{candidates}</article>")
            comparisons = "".join(f"<tr><td>{html.escape(item['reference'])}</td><td>{html.escape(item['aligned_recognition'])}</td></tr>"
                                  for item in compare_lines(row["reference_lines"], row["hypothesis"]))
            cards.append(f"<section><h2>{name} / {html.escape(row['clip_id'])} · CER {row['score']['cer']:.2%}</h2>"
                         f"<audio controls preload='metadata' src='audio/{html.escape(row['audio_file'], quote=True)}'></audio>"
                         f"<a href='{html.escape(row['response_path'], quote=True)}'>完整响应、候选及实际参数</a>"
                         + "".join(reviews) + f"<table><tr><th>独立原文</th><th>对齐的识别文字</th></tr>{comparisons}</table></section>")
    (base / "VERIFICATION.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    page = ("<!doctype html><html lang='zh-CN'><meta charset='utf-8'><title>长篇增强实测</title>"
            "<style>body{font:16px/1.7 system-ui;max-width:1100px;margin:32px auto;padding:0 16px}table{border-collapse:collapse;width:100%;table-layout:fixed}"
            "td,th{border:1px solid #ccc;padding:8px;vertical-align:top;overflow-wrap:anywhere}audio{width:100%}p{white-space:pre-wrap;overflow-wrap:anywhere}section{margin:40px 0}</style>"
            "<h1>长篇增强模式对比</h1><p>开发素材不能证明泛化效果。候选、置信度和回听记录见各片段；"
            "<a href='VERIFICATION.md'>完整指标与推荐门槛</a>。</p>" + "".join(cards) +
            "<script>document.addEventListener('click',e=>{const b=e.target.closest('[data-seek]');if(b){const a=b.closest('section').querySelector('audio');a.currentTime=Number(b.dataset.seek);a.play().catch(()=>{});}});</script></html>")
    (base / "verification.html").write_text(page, encoding="utf-8")
    save_json(base / "verification.json", {"frozen": frozen, "runs": runs, "gate": gate})


def run_configuration(base, config):
    command = [sys.executable, "-B", str(HERE.parent / "speech-evaluation" / "evaluate.py"), "--dataset-dir", str(base),
               "--offline", "--profile", config["profile"], "--models", config["model"]]
    if config["profile"] == "longform_verified":
        command += ["--verification-strategy", config["strategy"]]
    process = subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, encoding="utf-8", env={**__import__('os').environ, "PYTHONUTF8": "1"})
    run_path = None
    for line in process.stdout:
        print(line, end="", flush=True)
        if line.startswith("Run directory: "):
            run_path = Path(line.removeprefix("Run directory: ").strip())
    if process.wait() or run_path is None:
        raise RuntimeError("Actual API evaluation did not complete")
    return run_path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset-dir", type=Path, default=HERE)
    parser.add_argument("--role", choices=("development", "validation"), default="development")
    parser.add_argument("--reuse", action="append", default=[], metavar="CONFIG=RUN_DIRECTORY")
    parser.add_argument("--promote", action="store_true")
    args = parser.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    base = args.dataset_dir.resolve()
    manifest, frozen = freeze_dataset(base, args.role)
    reuse = {}
    for item in args.reuse:
        key, value = item.split("=", 1)
        if key not in CONFIGS or key in reuse:
            parser.error("Unknown or duplicate --reuse configuration")
        reuse[key] = Path(value).resolve()
    results, runs = {}, {}
    for name, config in CONFIGS.items():
        path = reuse.get(name) or run_configuration(base, config)
        results[name] = audit_run(path, base, manifest, frozen, config)
        runs[name] = path.relative_to(base).as_posix()
    template = review_template(frozen, runs, results)
    review_path = base / "verification-review.json"
    if not review_path.exists():
        save_json(review_path, template)
    reviewed = review_complete(load(review_path), template)
    gate = promotion_gate(results, args.role, validation_materials(manifest), reviewed)
    write_report(base, frozen, runs, results, gate)
    if args.promote:
        if not gate["passed"]:
            print("未通过门槛，现有推荐保持不变。", flush=True)
            return 2
        save_json(ROOT / "backend" / "longform-recommendation.json", {
            "model": "reazonspeech-k2-v2", "profile": "longform_verified", "verification_strategy": "cross_model",
            "verified": True, "improvement_gate_passed": True, "cer": gate["summary"]["cross_model"]["cer"],
            "manifest_sha256": frozen["manifest_sha256"], "report": str((base / 'VERIFICATION.md').relative_to(ROOT)),
            "reason": "独立长录音验证与人工回听通过；增强模式实测优于重分段及 Turbo 基线。"})
    print(json.dumps(gate, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
