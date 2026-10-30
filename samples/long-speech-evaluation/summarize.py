"""Verify real long-recording outputs and build a combined listening report."""

from collections import defaultdict
import hashlib
import html
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "speech-evaluation"))
from evaluate import edit_alignment, normalize, save_json, score, validate_timestamps

CONFIGURATIONS = [("large-v3", "standard"), ("large-v3-turbo", "standard"), ("medium", "expanded")]


def clock(seconds):
    return f"{int(seconds) // 60}:{seconds % 60:04.1f}"


def regional_scores(reference, hypothesis):
    expected, actual = normalize(reference), normalize(hypothesis)
    split = len(expected) // 2
    regions = [{"reference_characters": split, "errors": 0},
               {"reference_characters": len(expected) - split, "errors": 0}]
    for operation, position, _, _ in edit_alignment(expected, actual):
        if operation != "equal":
            regions[0 if position < split else 1]["errors"] += 1
    for region in regions:
        region["cer"] = region["errors"] / region["reference_characters"] if region["reference_characters"] else None
    return regions


def diagnose(data, comparison):
    validate_timestamps(data)
    segments = data["segments"]
    gaps = []
    order_issues = []
    seen = defaultdict(list)
    for index, segment in enumerate(segments):
        if index:
            previous = segments[index - 1]
            if segment["startMs"] < previous["startMs"]:
                order_issues.append(index)
            if segment["startMs"] > previous["endMs"]:
                gaps.append({"startMs": previous["endMs"], "endMs": segment["startMs"]})
        text = normalize(segment["text"])
        if len(text) >= 16:
            seen[text].append({"startMs": segment["startMs"], "endMs": segment["endMs"]})
    repeated = [{"text": text, "occurrences": positions} for text, positions in seen.items() if len(positions) > 1]
    missing = [index + 1 for index, row in enumerate(comparison)
               if normalize(row["reference"]) and not row["aligned_recognition"]]
    return {
        "segment_count": len(segments), "timestamps_in_range": True,
        "segment_start_order_issues": order_issues,
        "first_segment_start_seconds": segments[0]["startMs"] / 1000 if segments else None,
        "last_segment_end_seconds": segments[-1]["endMs"] / 1000 if segments else None,
        "tail_gap_seconds": data["duration"] - segments[-1]["endMs"] / 1000 if segments else data["duration"],
        "longest_internal_gap_seconds": max(((gap["endMs"] - gap["startMs"]) / 1000 for gap in gaps), default=0),
        "unmatched_reference_paragraphs": missing, "repeated_full_segments": repeated,
        "limits": "空白对齐、时间间隔和文字重复均为复核线索，不能单独判定漏读、重复幻觉或时间偏移。没有人工逐词时间标签。",
    }


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    manifest_path = HERE / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_hash = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    selected = {}
    for path in sorted((HERE / "runs").glob("*/run.json")):
        run = json.loads(path.read_text(encoding="utf-8"))
        if run["status"] != "completed" or run.get("profile", "standard") != "standard" or run["source_sha256"].get("manifest.json") != manifest_hash:
            continue
        for filename, expected in run["source_sha256"].items():
            if hashlib.sha256((HERE / filename).read_bytes()).hexdigest() != expected:
                raise ValueError(f"Changed source: {filename}")
        for result in run["results"]:
            configuration = (result["model"], run["search"])
            if configuration not in CONFIGURATIONS:
                continue
            audio = HERE / "audio" / result["audio_file"]
            if hashlib.sha256(audio.read_bytes()).hexdigest() != result["audio_sha256"]:
                raise ValueError(f"Changed audio: {audio}")
            response_path = path.parent / f"{result['model']}_{result['clip_id']}.json"
            data = json.loads(response_path.read_text(encoding="utf-8"))
            if data["model"] != result["model"] or data["decoding"].get("hotwords") or data["decoding"].get("initial_prompt"):
                raise ValueError("Unexpected model or answer prompt")
            clip = next(clip for clip in manifest["clips"] if clip["id"] == result["clip_id"])
            if result["reference"] != "".join(clip["reference_lines"]) or result["audio_sha256"] != clip["audio_sha256"]:
                raise ValueError("Response does not match the frozen reference or recording")
            if data["decoding"]["beam_size"] != (10 if run["search"] == "expanded" else 5):
                raise ValueError("Reported search mode differs from actual decoding")
            hypothesis = "".join(segment["text"] for segment in data["segments"])
            if hypothesis != result["hypothesis"] or score(result["reference"], hypothesis) != result["score"]:
                raise ValueError("Saved score differs from actual response")
            row = {**result, "device": data["device"], "search": run["search"], "response_path": response_path.relative_to(HERE).as_posix(),
                   "run_path": path.relative_to(HERE).as_posix(), "model_revision": run["model_revisions"][result["model"]],
                   "diagnostics": diagnose(data, result["line_comparison"]), "segments": data["segments"]}
            row["regional_scores"] = regional_scores(result["reference"], hypothesis)
            selected[(*configuration, result["clip_id"])] = row
    missing = [(*configuration, clip["id"]) for configuration in CONFIGURATIONS for clip in manifest["clips"]
               if (*configuration, clip["id"]) not in selected]
    if missing:
        raise SystemExit(f"Waiting for completed real runs: {missing}")
    results = [selected[(*configuration, clip["id"])] for configuration in CONFIGURATIONS for clip in manifest["clips"]]
    devices = "、".join(sorted({f"{row['device']}/{row['compute_type']}" for row in results}))
    lines = ["# 连续长音频实测结果", "",
             "两段连续真人日语朗读正文分别为 **4:14.9** 和 **9:24.9**，总计 13:39.8。未拼接或循环，也没有提供原文和关键词给模型。", "",
             "[播放并逐段对比](report.html) · [素材及复现方法](README.md)", "",
             "## 各素材结果", "",
             f"CER 越低越好，按原文字符数加权；保留汉字/假名、数字及旧写法差异，不等同于语义准确率。实际设备与精度：{devices}。", "",
             "| 模型 / 搜索 | 《満願》CER | 《仙人》CER | 汇总 CER | 推理总耗时 |", "| --- | ---: | ---: | ---: | ---: |"]
    summary_rows = []
    summary_stats = []
    for model, search in CONFIGURATIONS:
        rows = [row for row in results if row["model"] == model and row["search"] == search]
        errors = sum(row["score"]["errors"] for row in rows)
        total = sum(row["score"]["reference_characters"] for row in rows)
        seconds = sum(row["timing"]["inference_seconds"] for row in rows)
        label = f"{model} / {search}"
        summary_stats.append({"label": label, "cer": errors / total, "seconds": seconds})
        lines.append(f"| {label} | {rows[0]['score']['cer']:.2%} | {rows[1]['score']['cer']:.2%} | {errors}/{total} = **{errors / total:.2%}** | {seconds:.1f} 秒 |")
        summary_rows.append(f"<tr><td>{html.escape(label)}</td><td>{rows[0]['score']['cer']:.2%}</td><td>{rows[1]['score']['cer']:.2%}</td><td>{errors / total:.2%}</td><td>{seconds:.1f}</td></tr>")
    leader = min(summary_stats, key=lambda row: row["cer"])
    lines += ["", "标准搜索为 Beam 5，扩展搜索为 Beam 10；这是各配置实际可用效果的比较。推理耗时包含解码、VAD、识别与词级对齐，不包含模型加载、下载及评分。", "",
              "## 本轮判断", "",
              f"本轮优先尝试 **{leader['label']}**：汇总 CER 最低，为 **{leader['cer']:.2%}**，两段推理总耗时 **{clock(leader['seconds'])}**（分:秒）。", ""]
    for clip in manifest["clips"]:
        best = min((row for row in results if row["clip_id"] == clip["id"]), key=lambda row: row["score"]["cer"])
        lines.append(f"- {clip['id']} 单段最低：{best['model']} / {best['search']}，CER {best['score']['cer']:.2%}。")
    lines += ["", "这两篇同一人朗读的结果应与上一轮短教材录音分开解读；不能据此认为某个模型在所有长音频或日常对话中都更准确。", "",
              "## 长音频检查", "", "| 配置 / 素材 | 片段数 | 最后片段结束 | 距音频结束 | 时间戳倒序 | 完全未对齐的原文段落 | 重复完整片段 |",
              "| --- | ---: | ---: | ---: | ---: | --- | ---: |"]
    cards = []
    for result in results:
        diagnostic = result["diagnostics"]
        label = f"{result['model']} / {result['search']} / {result['clip_id']}"
        lines.append(f"| {label} | {diagnostic['segment_count']} | {clock(diagnostic['last_segment_end_seconds'] or 0)} | {diagnostic['tail_gap_seconds']:.2f} 秒 | {len(diagnostic['segment_start_order_issues'])} | {diagnostic['unmatched_reference_paragraphs'] or '无'} | {len(diagnostic['repeated_full_segments'])} |")
        compare_rows = "".join(f"<tr><td>{index + 1}</td><td>{html.escape(row['reference'])}</td><td>{html.escape(row['aligned_recognition'])}</td></tr>"
                               for index, row in enumerate(result["line_comparison"]))
        segment_rows = "".join(f"<tr><td><button data-seek='{segment['startMs'] / 1000}'>{clock(segment['startMs'] / 1000)} → {clock(segment['endMs'] / 1000)}</button></td><td>{html.escape(segment['text'])}</td></tr>"
                               for segment in result["segments"])
        cards.append(f"<section><h2>{html.escape(label)}</h2><audio controls preload='metadata' src='audio/{html.escape(result['audio_file'], quote=True)}'></audio>"
                     f"<p>CER {result['score']['cer']:.2%}；推理 {result['timing']['inference_seconds']:.1f} 秒；<a href='{result['response_path']}'>原始响应</a></p>"
                     f"<details><summary>识别时间段（点击时间回听）</summary><table><tr><th>时间</th><th>实际识别文字</th></tr>{segment_rows}</table></details>"
                     f"<table><tr><th>段落</th><th>青空文库原文</th><th>全文对齐的识别文字（去标点）</th></tr>{compare_rows}</table></section>")
    lines.append("")
    for result in results:
        for repeated in result["diagnostics"]["repeated_full_segments"]:
            starts = "、".join(clock(position["startMs"] / 1000) for position in repeated["occurrences"])
            lines.append(f"- 重复片段复核：{result['model']} / {result['clip_id']}，开始于 {starts}；文字：{repeated['text']}。")
    lines += ["", "所有时间戳均通过非负、起止顺序和音频时长范围检查。倒序、空白对齐与重复完整片段是复核线索；没有独立人工时间标签，不能据此声称逐词时间准确或完全无漏读。", "",
              "## 原文前后半对照", "", "| 配置 / 素材 | 原文前半 CER | 原文后半 CER |", "| --- | ---: | ---: |"]
    for result in results:
        first, second = result["regional_scores"]
        lines.append(f"| {result['model']} / {result['search']} / {result['clip_id']} | {first['cer']:.2%} | {second['cer']:.2%} |")
    lines += ["", "按原文字符数分成前后半，沿用同一次全文编辑距离对齐分配错误；不是按音频时间切半。后半错误较多也可能来自内容难度，不能单独证明上下文漂移。", "",
              "原文是出版文本，不是人工逐字校订的录音转写。朗读省略、书写变体和同音字都可能计入错误；两篇又由同一朗读者录制，不能推广为自由对话或所有口音的准确率。", "",
              "## 原始记录", ""]
    for result in results:
        lines.append(f"- {result['model']} / {result['search']} / {result['clip_id']}：[JSON]({result['response_path']})；CER {result['score']['errors']}/{result['score']['reference_characters']}；推理 {result['timing']['inference_seconds']:.2f} 秒。")
    lines += ["", "素材：[LibriVox 目录](https://librivox.org/librivox-multilingual-short-works-collection-003/)、[《満願》原文](https://www.aozora.gr.jp/cards/000035/files/1564_14134.html)、[《仙人》原文](https://www.aozora.gr.jp/cards/000879/files/144_15208.html)。", ""]
    (HERE / "RESULTS.md").write_text("\n".join(lines), encoding="utf-8")
    page = ("<!doctype html><html lang='zh-CN'><meta charset='utf-8'><title>连续长音频识别对比</title>"
            "<style>body{font:16px/1.7 system-ui;max-width:1200px;margin:32px auto;padding:0 16px}table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{border:1px solid #ccc;padding:8px;vertical-align:top;overflow-wrap:anywhere}th:first-child{width:20%}section{margin-top:40px}button{cursor:pointer}audio{width:100%}details{margin:16px 0}</style>"
            "<h1>连续长音频识别对比</h1><p>4:14.9 与 9:24.9 的连续真人朗读，同一原文、无答案提示。CER 包含汉字/假名及旧写法差异。</p>"
            "<table><tr><th>模型 / 搜索</th><th>満願 CER</th><th>仙人 CER</th><th>汇总 CER</th><th>推理秒数</th></tr>"
            + "".join(summary_rows) + "</table><p>时长范围和顺序检查不代表已验证逐词时间；详见 <a href='RESULTS.md'>实测结论</a>。</p>"
            + "".join(cards)
            + "<script>document.addEventListener('click',event=>{const button=event.target.closest('[data-seek]');if(!button)return;const audio=button.closest('section').querySelector('audio');audio.currentTime=Number(button.dataset.seek);audio.play().catch(()=>{});});</script></html>")
    (HERE / "report.html").write_text(page, encoding="utf-8")
    save_json(HERE / "comparison.json", {"status": "completed", "manifest_sha256": manifest_hash,
                                         "configurations": CONFIGURATIONS, "results": results})
    print("Verified six real long-recording responses; wrote RESULTS.md, report.html and comparison.json.", flush=True)


if __name__ == "__main__":
    main()
