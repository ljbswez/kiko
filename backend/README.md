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

API 8 exposes `GET /translation/models`,
`POST /translation/models/{id}/prepare` and JSON `POST /translate`.
Sakura-GalTransl 7B v3.7 Q6_K adds Japanese-to-Chinese context and glossary
translation through pinned, locally managed llama.cpp CPU/Vulkan runtimes. Its weights
are CC BY-NC-SA 4.0 and noncommercial only. M2M100 418M INT8 remains the fast
multilingual fallback using CTranslate2 and SentencePiece in the base environment.
Text is never sent to a translation provider. Weights and the optional runtime are
downloaded only through explicit preparation. See development docs for limits
and response fields. No application keyword/content filter is applied; model
outputs may still omit or mistranslate words. Repetition/line-count failures are
retried; unrecoverable malformed output is not applied. Numeric and glossary
differences are returned as warnings, not semantic correctness guarantees.
`POST /translate` accepts `refresh: true` to bypass successful-result memoization;
failed refreshes retain the last successful cached result. The field defaults to false.

PyAV is pinned below 19 because faster-whisper 1.2.1 still passes the removed
`metadata_errors` argument. Dependencies are pinned in two `.lock` files and
installed only into project or fresh portable environments. Windows portable
dependencies and their native libraries require release-specific license review.
