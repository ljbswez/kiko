"""Compare Chinese translations of reference Japanese and ASR Japanese locally.

Both branches use one whole-clip paragraph, with no glossary or extra context,
so differences in subtitle segmentation do not confound the comparison.
Chinese semantic accuracy still requires human review; CER measures ASR only.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import time
import urllib.request
from urllib.parse import urlparse
import uuid

ROOT = Path(__file__).resolve().parent.parent


def loopback_url(value):
    address = urlparse(value)
    if address.scheme != "http" or address.hostname not in ("127.0.0.1", "localhost") or address.username or address.password or address.query or address.fragment:
        raise ValueError("Only a loopback HTTP endpoint without credentials is permitted")
    return value.rstrip("/")


def compare_branches(reference_lines, asr, translate):
    texts = {"reference": "".join(reference_lines), "recognized": "".join(item["text"] for item in asr["segments"])}
    if any(not text.strip() or len(text) > 4000 for text in texts.values()):
        raise ValueError("Use a nonempty short clip with at most 4,000 characters per branch")
    results = {}
    for branch, text in texts.items():
        # Allowlist payload fields: never forward reference Chinese, evaluation notes or audio.
        payload = {"source": "ja", "target": "zh", "refresh": True, "lines": [{"id": branch, "text": text}]}
        response = translate(payload)
        rows = response.get("lines", [])
        if len(rows) != 1 or rows[0].get("id") != branch or rows[0].get("text") != text or not rows[0].get("translation", "").strip():
            raise ValueError("Translation response does not match the requested branch")
        results[branch] = {"japanese": text, "chinese": rows[0]["translation"], "warnings": rows[0].get("warnings", []), "timing": response.get("timing")}
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="JSON with clips: id, reference_lines, optional audio path relative to manifest")
    parser.add_argument("--clip", action="append", default=[], help="Evaluate only these clip IDs")
    parser.add_argument("--asr-model", default="small")
    parser.add_argument("--translation-model", default="sakura-galtransl-7b-v3.7")
    parser.add_argument("--url", default="")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    raw = args.manifest.read_bytes(); manifest = json.loads(raw)
    clips = [clip for clip in manifest["clips"] if not args.clip or clip["id"] in args.clip]
    if not clips or set(args.clip) - {clip["id"] for clip in clips}:
        parser.error("Unknown or empty clip selection")
    endpoint = loopback_url(args.url or "http://127.0.0.1:" + str(json.loads((ROOT / ".cache/startup.json").read_text())["backendPort"]))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(route, data=None, content_type="application/json"):
        req = urllib.request.Request(endpoint + route, data=data, headers={"Content-Type": content_type})
        with opener.open(req, timeout=1800) as response:
            return json.load(response)

    def translate(payload):
        return request("/translate", json.dumps({**payload, "model": args.translation_model}, ensure_ascii=False).encode("utf-8"))

    spec = importlib.util.spec_from_file_location("speech_metrics", ROOT / "samples/speech-evaluation/evaluate.py")
    metrics = importlib.util.module_from_spec(spec); spec.loader.exec_module(metrics)
    report = {"time_utc": datetime.now(timezone.utc).isoformat(), "manifest_sha256": hashlib.sha256(raw).hexdigest(),
              "asr_model": args.asr_model, "translation_model": args.translation_model, "health": request("/health"),
              "method": "Whole-clip paired translation; no glossary/context. CER is ASR only. Chinese requires human semantic review.", "complete": False, "clips": []}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    for clip in clips:
        audio = args.manifest.parent / clip.get("audio", f"audio/{clip['id']}.mp3")
        audio_bytes = audio.read_bytes(); boundary = "KikoPipeline" + uuid.uuid4().hex
        body = f'--{boundary}\r\nContent-Disposition: form-data; name="model_size"\r\n\r\n{args.asr_model}\r\n'.encode()
        body += f'--{boundary}\r\nContent-Disposition: form-data; name="audio"; filename="clip{audio.suffix}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + audio_bytes + f'\r\n--{boundary}--\r\n'.encode()
        started = time.perf_counter(); asr = request("/transcribe", body, f"multipart/form-data; boundary={boundary}")
        if not asr.get("segments") or any(not 0 <= row["startMs"] <= row["endMs"] <= asr["duration"] * 1000 for row in asr["segments"]):
            raise ValueError("Missing segments or invalid millisecond timestamps")
        asr_seconds = time.perf_counter() - started
        branches = compare_branches(clip["reference_lines"], asr, translate)
        result = {"id": clip["id"], "audio_sha256": hashlib.sha256(audio_bytes).hexdigest(), "asr": asr, "asr_seconds": asr_seconds,
                  "asr_score": metrics.score(branches["reference"]["japanese"], branches["recognized"]["japanese"]),
                  "branches": branches, "human_review": "pending"}
        report["clips"].append(result); report["complete"] = len(report["clips"]) == len(clips)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"id": clip["id"], "asr_score": result["asr_score"], "branches": branches}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    main()
