"""Download spoken Japanese recordings and evaluate the actual backend route."""

import argparse
from array import array
from collections import Counter
from datetime import datetime, timezone
import hashlib
import html
import importlib.metadata
import json
import os
from pathlib import Path
import sys
import time
import unicodedata
import urllib.request
import zipfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
MANIFEST = HERE / "manifest.json"
sys.path.insert(0, str(ROOT))
from backend.models import MODEL_SPECS, PROFILES, SEARCH_BEAMS
from backend.verification import STRATEGIES


def save_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def normalize(text, ignore_punctuation=True):
    text = unicodedata.normalize("NFKC", text)
    return "".join(
        char for char in text
        if not char.isspace()
        and not (ignore_punctuation and unicodedata.category(char).startswith("P"))
    )


def edit_alignment(reference, hypothesis):
    """Return an optimal character edit path, including reference positions."""
    costs = [array("I", range(len(hypothesis) + 1))]
    for i, expected in enumerate(reference, 1):
        row = array("I", [i])
        for j, actual in enumerate(hypothesis, 1):
            row.append(min(costs[i - 1][j - 1] + (expected != actual),
                           costs[i - 1][j] + 1, row[j - 1] + 1))
        costs.append(row)
    i, j = len(reference), len(hypothesis)
    edits = []
    while i or j:
        # Resolve equal-cost paths toward earlier matches, so omitted trailing
        # utterances do not steal matching characters from earlier sentences.
        if i and costs[i][j] == costs[i - 1][j] + 1:
            edits.append(("delete", i - 1, reference[i - 1], ""))
            i -= 1
        elif i and j and costs[i][j] == costs[i - 1][j - 1] + (reference[i - 1] != hypothesis[j - 1]):
            edits.append(("equal" if reference[i - 1] == hypothesis[j - 1] else "substitute",
                          i - 1, reference[i - 1], hypothesis[j - 1]))
            i, j = i - 1, j - 1
        else:
            edits.append(("insert", i, "", hypothesis[j - 1]))
            j -= 1
    return list(reversed(edits))


def score(reference, hypothesis, ignore_punctuation=True):
    expected = normalize(reference, ignore_punctuation)
    actual = normalize(hypothesis, ignore_punctuation)
    if not expected:
        raise ValueError("Reference is empty after normalization")
    counts = Counter(edit[0] for edit in edit_alignment(expected, actual))
    errors = sum(counts[key] for key in ("substitute", "delete", "insert"))
    return {"reference_characters": len(expected), "substitutions": counts["substitute"],
            "deletions": counts["delete"], "insertions": counts["insert"],
            "errors": errors, "cer": errors / len(expected)}


def compare_lines(lines, hypothesis):
    normalized_lines = [normalize(line) for line in lines]
    owners = [index for index, line in enumerate(normalized_lines) for _ in line]
    if not owners:
        raise ValueError("No reference characters")
    recognized = ["" for _ in lines]
    for _, position, _, char in edit_alignment("".join(normalized_lines), normalize(hypothesis)):
        recognized[owners[min(position, len(owners) - 1)]] += char
    return [{"reference": line, "aligned_recognition": actual,
             "exact_after_normalization": normalize(line) == actual}
            for line, actual in zip(lines, recognized)]


def download(url, destination, limit=25 * 1024 * 1024):
    if destination.exists():
        return
    request = urllib.request.Request(url, headers={"User-Agent": "Kiko-Speech-Evaluation/1.0"})
    chunks = []
    size = 0
    with urllib.request.urlopen(request, timeout=30) as response:
        while chunk := response.read(65536):
            size += len(chunk)
            if size > limit:
                raise ValueError(f"Unexpectedly large download: {url}")
            chunks.append(chunk)
    destination.write_bytes(b"".join(chunks))


def prepare_audio(manifest, offline, data_dir=HERE):
    audio_dir = data_dir / "audio"
    audio_dir.mkdir(exist_ok=True)
    archive = data_dir / "source.zip"
    if not offline and manifest.get("audio_archive"):
        download(manifest["audio_archive"], archive)
        download(manifest["reference_pdf"], data_dir / "source.pdf")
        with zipfile.ZipFile(archive) as source:
            for clip in manifest["clips"]:
                candidates = [name for name in source.namelist()
                              if clip["id"] in Path(name).name and name.lower().endswith(".mp3")
                              and "__MACOSX" not in name and not Path(name).name.startswith("._")]
                if len(candidates) != 1:
                    raise ValueError(f"Expected one recording for {clip['id']}, got {candidates}")
                (audio_dir / f"{clip['id']}.mp3").write_bytes(source.read(candidates[0]))
    for clip in manifest["clips"]:
        path = audio_dir / clip.get("filename", f"{clip['id']}.mp3")
        if not path.is_file() or not path.stat().st_size:
            raise FileNotFoundError(f"Missing downloaded recording: {path}")
    return audio_dir


def markdown_table(text):
    return text.replace("|", "\\|").replace("\n", " ")


def validate_timestamps(data):
    limit = data["duration"] * 1000 + 250
    for segment in data["segments"]:
        for item in [segment, *segment.get("words", [])]:
            if not 0 <= item["startMs"] <= item["endMs"] <= limit:
                raise ValueError(f"Invalid timestamp: {item}")


def write_reports(run_dir, run, manifest, data_dir=HERE):
    lines = ["# 日语说话音频识别实验", "", f"状态：{run['status']}；时间：{run['started_at']}。", "",
             f"素材：[{manifest.get('publisher', '来源')}]({manifest['source_page']})。{manifest.get('description', '使用两段自我介绍及一段多人对话。')}", "",
             f"原文方法：{manifest.get('reference_method', '原文来自官方 PDF。')} {manifest.get('preparation', '')}", "",
             "实验方法：识别时不传入原文或提示词，通过 FastAPI TestClient 调用项目实际 /transcribe 路由，",
             "实际运行所选模型的本地推理后端，固定日语并开启 VAD。未成功执行的步骤不作为实测结果。", "",
             f"处理模式：`{run.get('profile', 'standard')}`；搜索选项：`{run.get('search', 'standard')}`（仅适用 Whisper）。长篇模式外部按停顿分段，最长 28 秒，Whisper 关闭前文关联。", "",
             f"增强模式复核策略：`{run.get('verification_strategy', 'cross_model')}`。repair_only 复现上一轮稀疏片段重分段候选；cross_model 额外比较两种解码并调用 Large v3。", "",
             "Kotoba 为 15 秒窗口、关闭前文关联并返回分段时间；ReazonSpeech 使用官方 ONNX 和首尾各 0.9 秒静音，只返回语音窗口时间；Qwen 使用原生 Transformers 及配套逐词对齐。其他 Whisper 返回逐词时间。", "",
             "CER =（替换 + 删除 + 插入）/ 原文字符数；越低越好，可能超过 100%。",
             "主指标做 NFKC 归一化、去空白和标点；另记录保留标点的 CER。汉字/假名、数字写法的差异仍计错。",
             "逐句结果由全文字符编辑距离对齐，不能据此证明切句时间或说话人正确。小样本不能代表总体准确率。", ""]
    if run.get("error"):
        lines += [f"失败阶段：`{run['phase']}`。", "", f"错误：{run['error']}。", "",
                  "未完成的音频没有识别结果或识别率；以下仅展示已完成项目。", ""]
    if run["results"]:
        lines += ["| 模型 | 音频 | 时长（秒） | 路由耗时（秒） | 推理耗时（秒） | S / D / I | CER | 含标点 CER |",
                  "| --- | --- | ---: | ---: | ---: | --- | ---: | ---: |"]
        for result in run["results"]:
            metric = result["score"]
            lines.append(f"| {result['model']} | {result['clip_id']} | {result['duration']:.2f} | "
                         f"{result['elapsed_seconds']:.2f} | {result.get('timing', {}).get('inference_seconds', 0):.2f} | {metric['substitutions']} / {metric['deletions']} / "
                         f"{metric['insertions']} | {metric['cer']:.2%} | {result['score_with_punctuation']['cer']:.2%} |")
        lines += ["", "路由耗时包含模型加载和可能发生的下载；推理耗时单独计量，包含解码音频、VAD、识别及适用模型的逐词对齐。开发环境计时不是隔离性能基准。", ""]
        for model in run["models"]:
            results = [result for result in run["results"] if result["model"] == model]
            if results:
                total = sum(result["score"]["reference_characters"] for result in results)
                errors = sum(result["score"]["errors"] for result in results)
                lines += [f"{model} 已完成 {len(results)} 段，按字符汇总 CER：{errors}/{total} = {errors / total:.2%}。", ""]
        for result in run["results"]:
            for check in result.get("quality_checks", []):
                lines += [f"复核 {check['startMs'] / 1000:.3f}–{check['endMs'] / 1000:.3f} 秒："
                          f"{check['selected']}；{check['selection_reason']}；触发 {', '.join(check['reasons'])}。",
                          "", f"原输出：{check['original']['text'] or '（空）'}", ""]
                for name in ("repair", "whisper"):
                    if name in check:
                        item = check[name]
                        lines += [f"{name} 候选（通过筛选：{item['eligible']}）：{item['text'] or '（空）'}；"
                                  f"错误：{item.get('error') or '无'}。", ""]
            lines += [f"## {result['model']} / {result['clip_id']}", "",
                      f"音频：[{result.get('audio_file', result['clip_id'] + '.mp3')}](../../audio/{result.get('audio_file', result['clip_id'] + '.mp3')})。", "",
                      "| 原文 | 对齐后的识别文字（去标点） | 对比 |", "| --- | --- | --- |"]
            for row in result["line_comparison"]:
                verdict = "一致" if row["exact_after_normalization"] else "有差异"
                lines.append(f"| {markdown_table(row['reference'])} | {markdown_table(row['aligned_recognition']) or '（漏识别）'} | {verdict} |")
            lines += ["", "实际返回文字（保留识别器标点）：", "", result["hypothesis"], ""]
    else:
        lines += ["尚无已完成的真实识别结果。", ""]
    for clip in manifest["clips"]:
        if clip.get("reference_url"):
            lines += [f"[{clip['id']} 原文]({clip['reference_url']})", ""]
    lines += [f"[原文来源]({manifest.get('reference_pdf', manifest.get('reference_url', manifest['source_page']))}) · [素材使用条款]({manifest['terms']})", ""]
    (run_dir / "report.md").write_text("\n".join(lines), encoding="utf-8")
    cards = []
    for result in run["results"]:
        rows = "".join(f"<tr><td>{html.escape(row['reference'])}</td><td>{html.escape(row['aligned_recognition'])}</td></tr>"
                       for row in result["line_comparison"])
        checks = []
        for check in result.get("quality_checks", []):
            candidates = "".join(f"<details><summary>{name} · eligible={check[name].get('eligible', 'original')}</summary>"
                f"<p>{html.escape(check[name]['text'])}</p><p>{html.escape(check[name].get('error') or '')}</p></details>"
                for name in ("original", "repair", "whisper") if name in check)
            checks.append(f"<article><button data-seek='{max(0, check['startMs'] / 1000 - 1)}'>"
                          f"回听 {check['startMs'] / 1000:.2f}–{check['endMs'] / 1000:.2f} 秒</button>"
                          f"<p>采用 {html.escape(check['selected'])}；{html.escape(check['selection_reason'])}</p>{candidates}</article>")
        cards.append(f"<section><h2>{html.escape(result['model'])} / {result['clip_id']}</h2>"
                     f"<audio controls preload='metadata' src='../../audio/{html.escape(result.get('audio_file', result['clip_id'] + '.mp3'), quote=True)}'></audio>"
                     f"<p>CER: {result['score']['cer']:.2%}</p>"
                     f"<p><a href='{html.escape(result['model'] + '_' + result['clip_id'] + '.json', quote=True)}'>原始响应、完整参数与候选</a></p>"
                     + "".join(checks) +
                     f"<table><tr><th>官方原文</th><th>文本对齐结果（去标点）</th></tr>{rows}</table>"
                     f"<p>实际识别文字：{html.escape(result['hypothesis'])}</p></section>")
    summary_rows = []
    for model in run["models"]:
        results = [result for result in run["results"] if result["model"] == model]
        if results:
            errors = sum(result["score"]["errors"] for result in results)
            total = sum(result["score"]["reference_characters"] for result in results)
            seconds = sum(result.get("timing", {}).get("inference_seconds", 0) for result in results)
            summary_rows.append(f"<tr><td>{html.escape(model)}</td><td>{len(results)}</td>"
                                f"<td>{errors}/{total} = {errors / total:.2%}</td><td>{seconds:.2f}</td></tr>")
    page = ("<!doctype html><html lang='zh-CN'><meta charset='utf-8'><title>日语语音实验</title>"
            "<style>body{font:16px/1.7 system-ui;max-width:1000px;margin:32px auto;padding:0 16px}"
            "table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:8px;text-align:left}"
            "section{margin:28px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>"
            f"<h1>日语说话音频识别对比</h1><p>状态：{html.escape(run['status'])}</p>"
            f"<p>处理模式：{html.escape(run.get('profile', 'standard'))}；搜索选项：{html.escape(run.get('search', 'standard'))}（仅 Whisper）。识别时不传入原文或提示词。CER 越低越好，包含汉字/假名书写差异。</p>"
            "<table><tr><th>模型</th><th>完成段数</th><th>汇总 CER</th><th>推理总秒数</th></tr>"
            + "".join(summary_rows) + "</table>"
            "<p>下方逐句内容为字符对齐，未验证人工时间边界或说话人。详细指标与限制见 report.md。</p>"
            + "".join(cards) + f"<pre>{html.escape(run.get('error', ''))}</pre>"
            "<script>document.addEventListener('click',e=>{const b=e.target.closest('[data-seek]');if(b){const a=b.closest('section').querySelector('audio');a.currentTime=Number(b.dataset.seek);a.play().catch(()=>{});}});</script></html>")
    (run_dir / "report.html").write_text(page, encoding="utf-8")
    save_json(run_dir / "run.json", run)
    save_json(data_dir / "latest-run.json", {"run": run_dir.relative_to(data_dir).as_posix(), "status": run["status"]})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", nargs="+", choices=list(MODEL_SPECS), default=["small"])
    parser.add_argument("--search", choices=list(SEARCH_BEAMS), default="standard")
    parser.add_argument("--profile", choices=PROFILES, default="standard")
    parser.add_argument("--verification-strategy", choices=STRATEGIES, default="cross_model")
    parser.add_argument("--offline", action="store_true", help="Use existing audio and model caches only")
    parser.add_argument("--dataset-dir", type=Path, default=HERE, help="Directory containing manifest.json and prepared audio")
    args = parser.parse_args()
    if args.verification_strategy != "cross_model" and args.profile != "longform_verified":
        parser.error("--verification-strategy repair_only requires --profile longform_verified")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    os.environ.setdefault("KIKO_MODEL_DIR", str(ROOT / ".cache" / "kiko-whisper"))
    os.environ.setdefault("HF_HOME", str(ROOT / ".cache" / "huggingface"))
    if args.offline:
        os.environ["HF_HUB_OFFLINE"] = "1"
    data_dir = args.dataset_dir.resolve()
    manifest_path = data_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    now = datetime.now(timezone.utc)
    run_dir = data_dir / "runs" / now.strftime("%Y%m%dT%H%M%S_%fZ")
    run_dir.mkdir(parents=True)
    run = {"status": "running", "started_at": now.isoformat(), "phase": "dependencies",
           "models": args.models, "search": args.search, "profile": args.profile,
           "verification_strategy": args.verification_strategy, "results": [], "sources": manifest,
           "implementation_sha256": {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
               for path in [ROOT / 'backend' / name for name in ('verification.py', 'models.py', 'server.py', 'asr_worker.py', 'audio.py')]},
           "model_cache": os.environ["KIKO_MODEL_DIR"], "model_revisions": {},
           "source_sha256": {"manifest.json": hashlib.sha256(manifest_path.read_bytes()).hexdigest()},
           "device": "cuda" if os.environ.get("KIKO_CUDA", "0") == "1" else "cpu"}
    try:
        from fastapi.testclient import TestClient
        from backend.server import app
        run["versions"] = {name: importlib.metadata.version(name)
                           for name in ("faster-whisper", "ctranslate2", "fastapi", "av")}
        run["phase"] = "download_audio_and_reference"
        print("Preparing spoken recordings and independent reference text...", flush=True)
        audio_dir = prepare_audio(manifest, args.offline, data_dir)
        for name in manifest.get("source_files", ["source.zip", "source.pdf"]):
            path = data_dir / name
            if path.exists():
                run["source_sha256"][name] = hashlib.sha256(path.read_bytes()).hexdigest()
        print(f"Run directory: {run_dir}", flush=True)
        run["phase"] = "transcribe"
        write_reports(run_dir, run, manifest, data_dir)
        with TestClient(app) as client:
            for model in args.models:
                for clip in manifest["clips"]:
                    path = audio_dir / clip.get("filename", f"{clip['id']}.mp3")
                    print(f"Transcribing {clip['id']} with {model} ({run['device']})...", flush=True)
                    started = time.perf_counter()
                    with path.open("rb") as audio:
                        response = client.post("/transcribe", files={"audio": (path.name, audio, "audio/wav" if path.suffix == ".wav" else "audio/mpeg")},
                                               data={"model_size": model, "search": args.search, "profile": args.profile,
                                                     "verification_strategy": args.verification_strategy})
                    response.raise_for_status()
                    elapsed = time.perf_counter() - started
                    data = response.json()
                    validate_timestamps(data)
                    revision_file = Path(run["model_cache"]) / ("models--" + MODEL_SPECS[model]["repository"].replace("/", "--")) / "refs" / "main"
                    if revision_file.exists():
                        run["model_revisions"][model] = revision_file.read_text(encoding="utf-8").strip()
                    if data.get("model_revision"):
                        run["model_revisions"][model] = data["model_revision"]
                    hypothesis = "".join(segment["text"] for segment in data["segments"])
                    reference = "".join(clip["reference_lines"])
                    result = {"model": model, "clip_id": clip["id"], "audio_file": path.name, "duration": data["duration"],
                              "elapsed_seconds": elapsed, "audio_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                              "timing": data["timing"], "decoding": data["decoding"],
                              "compute_type": data["compute_type"],
                              "device": data["device"], "engine": data.get("engine", "faster-whisper"),
                              "profile": data.get("profile", "standard"), "memory": data.get("memory"),
                              "segmentation": data.get("segmentation"), "timestamp_type": data.get("timestamp_type"),
                              "quality_checks": data.get("quality_checks", []), "verification": data.get("verification"),
                              "reference": reference, "hypothesis": hypothesis,
                              "score": score(reference, hypothesis),
                              "score_with_punctuation": score(reference, hypothesis, False),
                              "line_comparison": compare_lines(clip["reference_lines"], hypothesis)}
                    run["results"].append(result)
                    save_json(run_dir / f"{model}_{clip['id']}.json", data)
                    (run_dir / f"{model}_{clip['id']}.txt").write_text(hypothesis + "\n", encoding="utf-8")
                    write_reports(run_dir, run, manifest, data_dir)
                    print(f"CER: {result['score']['cer']:.2%}", flush=True)
        run["status"] = "completed"
        run["phase"] = "finished"
    except Exception as error:
        run["status"] = "incomplete"
        run["error"] = f"{type(error).__name__}: {error}"
        print(run["error"], file=sys.stderr)
    finally:
        write_reports(run_dir, run, manifest, data_dir)
        print(f"Report: {run_dir / 'report.md'}", flush=True)
    return 0 if run["status"] == "completed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
