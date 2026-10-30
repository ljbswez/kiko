"""Verify longform trials against the frozen baseline and apply a measured gate."""

import hashlib
import html
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent / "speech-evaluation"))
from evaluate import normalize, save_json, score, validate_timestamps
from summarize import clock, diagnose

MODELS = ("large-v3-turbo", "large-v3", "reazonspeech-k2-v2", "qwen3-asr-1.7b")
BASELINE_RUN = "runs/20261029T090215_012957Z/run.json"


def improvement_gate(candidate, baseline):
    """At least 10% relative CER reduction and <= 2 percentage points per clip."""
    if not candidate or not baseline or len(candidate) != len(baseline) or {row["clip_id"] for row in candidate} != {row["clip_id"] for row in baseline}:
        return False
    baseline_errors = sum(row["score"]["errors"] for row in baseline)
    baseline_characters = sum(row["score"]["reference_characters"] for row in baseline)
    candidate_errors = sum(row["score"]["errors"] for row in candidate)
    candidate_characters = sum(row["score"]["reference_characters"] for row in candidate)
    base_clips = {row["clip_id"]: row["score"]["cer"] for row in baseline}
    return candidate_errors * baseline_characters * 10 <= baseline_errors * candidate_characters * 9 and all(
        row["score"]["cer"] <= base_clips[row["clip_id"]] + 0.02 for row in candidate)


def verify_run(path, manifest_hash, manifest):
    run = json.loads(path.read_text(encoding="utf-8"))
    if run["status"] != "completed" or run["source_sha256"].get("manifest.json") != manifest_hash:
        return None
    for filename, expected in run["source_sha256"].items():
        if hashlib.sha256((HERE / filename).read_bytes()).hexdigest() != expected:
            raise ValueError(f"Changed source: {filename}")
    results = []
    for saved in run["results"]:
        row = dict(saved)
        clip = next(clip for clip in manifest["clips"] if clip["id"] == row["clip_id"])
        if row["reference"] != "".join(clip["reference_lines"]):
            raise ValueError("Changed reference")
        actual_audio_hash = hashlib.sha256((HERE / "audio" / row["audio_file"]).read_bytes()).hexdigest()
        if actual_audio_hash != row["audio_sha256"] or actual_audio_hash != clip["audio_sha256"]:
            raise ValueError("Changed audio")
        response_path = path.parent / f"{row['model']}_{row['clip_id']}.json"
        response = json.loads(response_path.read_text(encoding="utf-8"))
        validate_timestamps(response)
        if response.get("profile", "standard") != run.get("profile", "standard"):
            raise ValueError("Response profile differs from requested profile")
        if run.get("profile") == "longform":
            windows = response["segmentation"]["chunks"]
            if any(not 0 <= chunk["startMs"] < chunk["endMs"] <= response["duration"] * 1000 + 1 or
                   chunk["endMs"] - chunk["startMs"] > 28000 for chunk in windows):
                raise ValueError("Invalid speech-window range")
            if any(first["endMs"] > second["startMs"] for first, second in zip(windows, windows[1:])):
                raise ValueError("Overlapping speech windows")
            if row["model"] in ("large-v3", "large-v3-turbo") and (
                response["decoding"].get("condition_on_previous_text") is not False or response["decoding"].get("beam_size") != 5
            ):
                raise ValueError("Unexpected longform Whisper decoding settings")
        hypothesis = "".join(segment["text"] for segment in response["segments"])
        if response["model"] != row["model"] or hypothesis != row["hypothesis"] or score(row["reference"], hypothesis) != row["score"]:
            raise ValueError("Response, model and scores disagree")
        if response["decoding"].get("hotwords") or response["decoding"].get("initial_prompt"):
            raise ValueError("Answer prompting is not allowed")
        row.update(profile=run.get("profile", "standard"), response_path=response_path.relative_to(HERE).as_posix(),
                   device=response["device"], compute_type=response["compute_type"],
                   segments=response["segments"], diagnostics=diagnose(response, row["line_comparison"]),
                   memory=response.get("memory"), model_revision=run["model_revisions"].get(row["model"]),
                   aligner=response.get("aligner"), versions=response.get("versions", {}))
        results.append(row)
    return results


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    manifest_path = HERE / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_hash = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    baseline_rows = verify_run(HERE / BASELINE_RUN, manifest_hash, manifest)
    baseline = [row for row in baseline_rows if row["model"] == "large-v3-turbo"]
    selected = {}
    for path in sorted((HERE / "runs").glob("*/run.json")):
        header = json.loads(path.read_text(encoding="utf-8"))
        if header.get("profile") != "longform" or header.get("search") != "standard" or header["status"] != "completed":
            continue
        rows = verify_run(path, manifest_hash, manifest)
        for row in rows or []:
            if row["model"] in MODELS:
                selected[(row["model"], row["clip_id"])] = row
    missing = [(model, clip["id"]) for model in MODELS for clip in manifest["clips"] if (model, clip["id"]) not in selected]
    if missing:
        raise SystemExit(f"Still need completed actual trials: {missing}")
    new_rows = [selected[(model, clip["id"])] for model in MODELS for clip in manifest["clips"]]
    all_rows = baseline_rows + new_rows
    summary = []
    for model, profile in [("large-v3-turbo", "standard"), ("large-v3", "standard"), *[(model, "longform") for model in MODELS]]:
        rows = [row for row in all_rows if row["model"] == model and row["profile"] == profile]
        errors = sum(row["score"]["errors"] for row in rows)
        total = sum(row["score"]["reference_characters"] for row in rows)
        summary.append({"model": model, "profile": profile, "cer": errors / total, "errors": errors,
                        "reference_characters": total, "clip_cer": {row["clip_id"]: row["score"]["cer"] for row in rows},
                        "seconds": sum(row["timing"]["inference_seconds"] for row in rows),
                        "peak_rss_bytes": max((row.get("memory") or {}).get("peak_rss_bytes", 0) for row in rows),
                        "gate_passed": profile == "longform" and improvement_gate(rows, baseline)})
    eligible = [item for item in summary if item["gate_passed"]]
    observed = min(summary, key=lambda item: item["cer"])
    winner = min(eligible, key=lambda item: item["cer"]) if eligible else summary[0]
    recommendation = {"model": winner["model"], "profile": winner["profile"], "verified": True,
                      "improvement_gate_passed": bool(eligible), "cer": winner["cer"],
                      "manifest_sha256": manifest_hash, "report": "samples/long-speech-evaluation/IMPROVEMENT.md",
                      "reason": f"本轮最低 CER 为 {observed['cer']:.2%}（{observed['model']} / {observed['profile']}）。" + (f"推荐 {winner['model']} / {winner['profile']}，已通过预设提升门槛。" if eligible else "新配置未通过预设提升门槛，推荐按钮沿用原 Turbo 标准模式。")}
    lines = ["# 长篇语音优化与新模型实测", "", "[播放、逐段对照与边界回听](improvement.html) · [实验说明](README.md)", "",
             "固定两段真人日语朗读（4:14.9、9:24.9），原文在识别前已冻结，全部不传原文、关键词或提示答案。新增八次真实识别，旧标准模式基线保留。", "",
             "| 模型 / 模式 | 満願 CER | 仙人 CER | 汇总 CER | 推理总耗时 | 峰值 RSS | 通过门槛 |",
             "| --- | ---: | ---: | ---: | ---: | ---: | --- |"]
    for item in summary:
        memory = f"{item['peak_rss_bytes'] / 1024 ** 3:.2f} GiB" if item["peak_rss_bytes"] else "未记录"
        lines.append(f"| {item['model']} / {item['profile']} | {item['clip_cer']['mangan']:.2%} | {item['clip_cer']['sennin']:.2%} | {item['errors']}/4236 = **{item['cer']:.2%}** | {clock(item['seconds'])} | {memory} | {'是' if item['gate_passed'] else '否' if item['profile'] == 'longform' else '基线'} |")
    lines += ["", "## 推荐与限制", "", recommendation["reason"],
              f"推荐按钮选择 **{winner['model']} / {winner['profile']}**。门槛为汇总 CER 相对原 Turbo 至少降低 10%，且任一素材退步不超过 2 个百分点。", "",
              "CER 为字符错误率，统一 NFKC、去空白和标点，保留假名/汉字与旧写法差异。出版原文不是逐字人工校订的录音转写；两篇来自同一朗读者，不能推广到所有演讲或口音。", "",
              "长篇模式采用相同的外部 VAD、最长 28 秒分段，不重叠、不靠去重算法删除识别文字。Whisper 关闭前文关联；ReazonSpeech 按官方要求首尾各填充 0.9 秒静音。比较的是完整可用配置，不能把差异全部归因于模型权重。", "",
              "实际设备/精度组合：" + "、".join(sorted({row["device"] + "/" + row["compute_type"] for row in all_rows})) + "。Qwen 包含配套 ForcedAligner 逐词对齐，ReazonSpeech 仅返回语音窗口时间。推理耗时包含解码、分段和对齐，不含权重下载、加载及评分；RSS 为每 100 ms 采样的服务与工作进程之和，可能重复计入共享页。开发环境计时不是隔离性能基准。", "",
              "没有独立人工逐词时间标签。时间范围、重复文字和边界检查只是复核线索，不代表已证实没有漏字或时间偏移。", "", "## 实际输出与边界检查", ""]
    cards = []
    for row in all_rows:
        name = f"{row['model']} / {row['profile']} / {row['clip_id']}"
        diagnostic = row["diagnostics"]
        lines.append(f"- {name}：[原始响应]({row['response_path']})；重复完整片段 {len(diagnostic['repeated_full_segments'])}；未对齐整段 {diagnostic['unmatched_reference_paragraphs'] or '无'}；时间戳倒序 {len(diagnostic['segment_start_order_issues'])}；版本 `{row['model_revision']}`。")
        comparisons = "".join(f"<tr><td>{html.escape(item['reference'])}</td><td>{html.escape(item['aligned_recognition'])}</td></tr>" for item in row["line_comparison"])
        segments = "".join(f"<tr><td><button data-seek='{max(0, item['startMs'] / 1000 - 0.5)}'>{clock(item['startMs'] / 1000)} → {clock(item['endMs'] / 1000)}</button></td><td>{html.escape(item['text'])}</td></tr>" for item in row["segments"])
        boundaries = " ".join(f"<button data-seek='{max(0, item['startMs'] / 1000 - 1)}'>边界 {clock(item['startMs'] / 1000)}</button>" for item in (row.get("segmentation") or {}).get("chunks", [])[1:])
        cards.append(f"<section><h2>{html.escape(name)}</h2><audio controls preload='metadata' src='audio/{row['audio_file']}'></audio><p>CER {row['score']['cer']:.2%}；<a href='{row['response_path']}'>原始响应</a></p><details><summary>分段边界回听</summary>{boundaries or '标准模式没有外部分段边界记录'}</details><details><summary>识别时间与实际文字</summary><table>{segments}</table></details><table><tr><th>独立原文</th><th>对齐的识别文字（去标点）</th></tr>{comparisons}</table></section>")
    examples = []
    for row in new_rows:
        if row["model"] == "qwen3-asr-1.7b" and row["clip_id"] == "mangan":
            for expected, actual, kind in [("暮し", "暮らし", "书写差异"), ("西郷隆盛", "最後高森", "实质误识别"),
                                           ("原始二元論", "原子逃げ論", "实质误识别")]:
                if expected in row["reference"] and actual in row["hypothesis"]:
                    examples.append(f"- Qwen / 満願：原文「{expected}」，实际输出「{actual}」；{kind}。")
    if examples:
        lines += ["", "## 错误例子", "", "以下仅解释错误类型；评分仍按完整原始输出计算，未据此修订原文或识别结果。", "", *examples]
    lines += ["", "模型来源：[Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR)、[ReazonSpeech](https://research.reazon.jp/blog/2024-08-01-ReazonSpeech.html)。素材来源与处理见 [README](README.md)。", ""]
    (HERE / "IMPROVEMENT.md").write_text("\n".join(lines), encoding="utf-8")
    summary_html = "<table id='summary'><tr><th>模型 / 模式</th><th>満願 CER</th><th>仙人 CER</th><th>汇总 CER</th><th>推理耗时</th></tr>" + "".join(
        f"<tr><td>{item['model']} / {item['profile']}</td><td>{item['clip_cer']['mangan']:.2%}</td><td>{item['clip_cer']['sennin']:.2%}</td><td>{item['cer']:.2%}</td><td>{clock(item['seconds'])}</td></tr>" for item in summary) + "</table>"
    page = ("<!doctype html><html lang='zh-CN'><meta charset='utf-8'><title>长篇语音优化对照</title><style>body{font:16px/1.7 system-ui;max-width:1200px;margin:32px auto;padding:0 16px}table{border-collapse:collapse;table-layout:fixed;width:100%}th,td{border:1px solid #ccc;padding:8px;vertical-align:top;overflow-wrap:anywhere}audio{width:100%}section{margin:40px 0}button{cursor:pointer;margin:4px}details{margin:12px 0}</style><h1>长篇语音优化对照</h1><p>固定原文与录音，无答案提示。含旧基线与八次新增识别。CER 包含书写差异；语音窗口与逐词时间有区别。</p><p>"
            + html.escape(recommendation["reason"]) + " <a href='IMPROVEMENT.md'>完整指标与限制</a></p>" + summary_html + "".join(cards)
            + "<script>document.addEventListener('click',e=>{const b=e.target.closest('[data-seek]');if(b){const a=b.closest('section').querySelector('audio');a.currentTime=Number(b.dataset.seek);a.play().catch(()=>{});}});</script></html>")
    (HERE / "improvement.html").write_text(page, encoding="utf-8")
    save_json(HERE / "improvement.json", {"status": "completed", "manifest_sha256": manifest_hash,
                                         "summary": summary, "recommendation": recommendation, "results": all_rows})
    save_json(ROOT / "backend" / "longform-recommendation.json", recommendation)
    print(json.dumps({"summary": summary, "recommendation": recommendation}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
