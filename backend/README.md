# Kiko local transcription service

See [development and API documentation](../docs/DEVELOPMENT.md) for isolated
installation, engine capabilities, configuration, testing and production serving.

```powershell
python scripts/setup.py --all-engines
.venv/Scripts/python.exe -m uvicorn backend.server:app --host 127.0.0.1 --port 8787
```

Run from the repository root. Do not bind to external interfaces. The portable
distribution uses `backend.portable` and fixed loopback port 18787 instead.
`GET /health` does not download weights; `GET /models` inspects the cache and
`POST /models/{id}/prepare` starts a background preparation task.

Model requests retain the API 4 `/transcribe` contract. Timestamps in responses
are milliseconds, while the frontend editor uses seconds. The model capability
table in `/health` determines supported profiles, search, keywords and alignment.
Whisper/Kotoba run in the base environment; ReazonSpeech/Qwen run in a separate
CPU Python process. Qwen requires its forced aligner as well as recognition weights.

PyAV is pinned below 19 because faster-whisper 1.2.1 still passes the removed
`metadata_errors` argument. Dependencies are pinned in two `.lock` files and
installed only into project or fresh portable environments. Windows portable
dependencies and their native libraries require release-specific license review.
