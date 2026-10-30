# Contributing

See [development setup](docs/DEVELOPMENT.md). Use a small focused pull request
describing the user-visible problem, change and validation. Keep JavaScript as
ES modules with two-space indentation and single quotes; Python uses four-space
indentation. Preserve Japanese/Chinese UTF-8 text and existing theme variables.

Run Node tests, syntax checks, the production build and all three Python suites
before submitting. Include UI screenshots when possible, and state any manual
checks you could not complete. Do not represent mocked API/DOM tests as real
browser or recognition validation. Accuracy changes need independent audio and
references, CER, timing and failure analysis, not a subjective improvement claim.

Do not commit personal audio, project exports, model weights, tokens, local
environments or third-party test text. Use short synthetic fixtures in tests.
Report bugs with OS, Kiko version, engine/model, reproduction steps and redacted
logs. Share recordings only when you have permission and wish to make them public.

Contributions are accepted under the repository's MIT license. No separate CLA
is required; contributors must have the right to submit their work.
