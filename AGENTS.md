# Repository Guidelines

## Project Structure & Module Organization

Kiko Lyrics is a Windows-first workspace for transcribing Japanese audio and editing lyrics locally.

- `index.html` loads the vanilla JavaScript frontend in `src/app.js`; `src/styles.css` defines the interface and responsive layouts.
- `launcher.mjs` starts Vite and the Python service together.
- `backend/server.py` implements FastAPI health and transcription endpoints using faster-whisper. Python dependencies are in `backend/requirements.txt`.
- `samples/` contains reference material. `dist/` is generated build output; edit source files instead. `node_modules/` contains installed frontend dependencies.
- `scripts/` contains isolated installation, release packaging and smoke checks; `packaging/` contains the Windows launcher and public source allowlist. `docs/` contains user/developer and release guidance.

## Build, Test, and Development Commands

Run commands from the repository root. Use Node.js 22.12+ and an isolated Python 3.12 environment prepared with uv.

- `npm install`: install frontend dependencies.
- `python scripts/setup.py`: install the locked base environment in `.venv`; `--all-engines` also prepares the isolated advanced CPU runtime.
- `npm start`: launch both development services; never install into system Python at startup.
- `npm run dev`: start only Vite on loopback.
- `backend/requirements.lock` and `backend/requirements-asr.lock` pin dependency closures; refresh them only after validation.
- `python -m uvicorn backend.server:app --host 127.0.0.1 --port 8787`: start only the transcription service.
- `npm run build`: generate the production frontend in `dist/`.
- `npm run preview`: serve the built frontend locally.

## Coding Style & Naming Conventions

Match surrounding code: JavaScript uses ES modules, two-space indentation, single quotes, semicolons, and camelCase names. Python uses four-space indentation, snake_case functions, and uppercase configuration constants. CSS classes use kebab-case; reuse existing theme variables. Preserve UTF-8 Japanese and Chinese text. No formatter or linter is configured.

## Testing Guidelines

Run `npm test`, `node --check src/app.js`, `node --check launcher.mjs`, and `npm run build`. Run Python unittest discovery in `backend`, `scripts`, `samples/speech-evaluation`, and `samples/long-speech-evaluation` with pattern `test_*.py`. Manually verify audio import, lyric editing, undo/redo, search, model selection, transcription, and subtitle export. For backend changes, check `/health` and transcribe permitted short Japanese audio; confirm timestamp conversion between backend milliseconds and frontend seconds. DOM/API mocks do not replace real browser or clean Windows acceptance.

## Commit & Pull Request Guidelines

This checkout has no Git metadata, so existing commit conventions cannot be verified. Use concise imperative subjects, such as `fix: preserve lyric selection during search`. Include a change description, related issues when applicable, validation commands/results, and screenshots for interface changes in pull requests.

## Local Configuration

Keep the service bound to loopback. The portable edition uses fixed `127.0.0.1:18787`. `KIKO_DATA_DIR` overrides the user data root (default `%LOCALAPPDATA%/Kiko`); `KIKO_MODEL_DIR` overrides the weight cache. `KIKO_CUDA=1` is for source Whisper installations with separately prepared GPU dependencies. The first use downloads selected weights. Source development reuses `.cache/kiko-whisper` by default. Use the explicit source allowlist when packaging; exclude personal audio, model caches, secrets, third-party source texts and generated comparison reports. See `docs/RELEASING.md` before publishing.
