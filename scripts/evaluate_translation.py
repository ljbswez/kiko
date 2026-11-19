"""Record real local translations for a user-supplied frozen Japanese test set."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import time
import urllib.request
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=Path, help="JSON list: id, text, optional reference/category. References are never sent to the model.")
    parser.add_argument("--model", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--url", default="")
    parser.add_argument("--batch-size", type=int, default=8)
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 16:
        parser.error("batch-size must be 1..16")
    raw = args.cases.read_bytes()
    cases = json.loads(raw)
    if not isinstance(cases, list) or not cases or len({item["id"] for item in cases}) != len(cases):
        parser.error("Cases must be a nonempty JSON list with unique IDs")
    url = args.url or "http://127.0.0.1:" + str(json.loads((ROOT / ".cache/startup.json").read_text())["backendPort"])
    address = urlparse(url)
    if address.scheme != "http" or address.hostname not in ("127.0.0.1", "localhost") or address.username or address.password:
        parser.error("Only a loopback HTTP endpoint is permitted")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    results = []
    timings = []
    for offset in range(0, len(cases), args.batch_size):
        batch = cases[offset:offset + args.batch_size]
        body = {"model": args.model, "source": "ja", "target": "zh", "lines": [{"id": item["id"], "text": item["text"]} for item in batch]}
        started = time.perf_counter()
        request = urllib.request.Request(url.rstrip("/") + "/translate", data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                                         headers={"Content-Type": "application/json"}, method="POST")
        with opener.open(request, timeout=1800) as response:
            data = json.load(response)
        timings.append(time.perf_counter() - started)
        if len(data["lines"]) != len(batch) or any(a["id"] != b["id"] or a["text"] != b["text"] for a, b in zip(batch, data["lines"])):
            raise ValueError("Response rows do not match inputs")
        for case, actual in zip(batch, data["lines"]):
            result = {**case, "actual": actual["translation"], "warnings": actual.get("warnings", [])}
            results.append(result)
            print(json.dumps(result, ensure_ascii=False), flush=True)
        report = {"model": args.model, "time_utc": datetime.now(timezone.utc).isoformat(), "cases_sha256": hashlib.sha256(raw).hexdigest(),
                  "batch_seconds": timings, "case_count": len(results), "cases": results, "complete": len(results) == len(cases)}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    main()
