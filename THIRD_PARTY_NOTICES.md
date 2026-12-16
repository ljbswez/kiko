# Third-party software and model notices

The MIT license in this repository covers Kiko's own code. It does not relicense
Python, Python packages, native libraries, model weights, or evaluation material.
Kiko does not bundle downloadable transcription or translation weights or
third-party evaluation recordings/texts. The faster-whisper wheel includes
its Silero VAD asset. Review bundled assets and native libraries independently.

The desktop build uses Microsoft.Web.WebView2 SDK 1.0.2903.40. The package
contains its x64 loader, Core and WinForms libraries and the SDK license at
`licenses/WebView2-LICENSE.txt`. It uses the separately installed Microsoft
Edge WebView2 Runtime. The pinned NuGet package and SHA-256 are defined in
`scripts/desktop.py`. Review redistribution terms before public release.

## Software distributed in the Windows package

The build preserves the standalone Python `LICENSE.txt` in each runtime and
collects installed distributions' full metadata and bundled LICENSE, NOTICE,
COPYING and copyright files under `licenses/`. `base-packages.json` and
`asr-packages.json` list exact versions, upstream project URLs and notice paths.
Dependency locks are shipped with the binary. These inventories are generated
from the clean build, not from the developer's system-wide package list.

Principal projects include [CPython](https://docs.python.org/3/license.html),
[python-build-standalone](https://github.com/astral-sh/python-build-standalone),
[FastAPI](https://github.com/fastapi/fastapi),
[faster-whisper](https://github.com/SYSTRAN/faster-whisper),
[CTranslate2](https://github.com/OpenNMT/CTranslate2),
[SentencePiece](https://github.com/google/sentencepiece),
[ONNX Runtime](https://github.com/microsoft/onnxruntime),
[PyAV](https://github.com/PyAV-Org/PyAV),
[PyTorch](https://github.com/pytorch/pytorch),
[Transformers](https://github.com/huggingface/transformers),
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx),
[nagisa](https://github.com/taishi-i/nagisa), and their transitive dependencies.
Vite is used to build the vanilla frontend; Node and Vite are not shipped.

Native wheels may contain separately licensed libraries. In particular, inspect
PyAV/FFmpeg, SoundFile/libsndfile, NumPy/SciPy/BLAS, PyTorch and ONNX notices.
The release maintainer must check the exact wheel's FFmpeg configuration and
LGPL/GPL obligations, corresponding source and replacement/relinking provisions
where applicable. Preserve upstream attribution and source/build links. A Python
package's top-level license does not settle the licenses of its bundled binaries.
The automated collector is an inventory aid; the manual review in
[the release checklist](docs/RELEASING.md) is required before publishing binaries.

## Models downloaded by users

Official repositories and their current license/model cards:

| Models | Publisher's model card / license |
| --- | --- |
| Whisper Small | https://huggingface.co/Systran/faster-whisper-small |
| Whisper Medium | https://huggingface.co/Systran/faster-whisper-medium |
| Whisper Large v3 | https://huggingface.co/Systran/faster-whisper-large-v3 |
| Whisper Large v3 Turbo | https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo |
| Kotoba v2 | https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0-faster |
| ReazonSpeech K2 v2 | https://huggingface.co/reazon-research/reazonspeech-k2-v2 |
| Qwen3-ASR 1.7B | https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf |
| Qwen3 forced aligner | https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B-hf |
| M2M100 418M INT8 translation (MIT model card) | https://huggingface.co/jncraton/m2m100_418M-ct2-int8 |
| Sakura-GalTransl 7B v3.7 Q6_K (CC BY-NC-SA 4.0; noncommercial only) | https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7 |

Consult each publisher's terms before use or redistribution. Whisper converted
repositories track `main`; the three advanced weights use revisions in
`backend/models.py`. Kiko does not claim ownership or grant model licenses.
Translation weights are pinned to a revision in `backend/translation.py`; the
original model is [facebook/m2m100_418M](https://huggingface.co/facebook/m2m100_418M).
Sakura is not covered by Kiko's MIT license and must not be used commercially
under its publisher's terms. Read the pinned model card and license before use.

The optional [llama.cpp](https://github.com/ggml-org/llama.cpp) CPU/Vulkan runtime is MIT
licensed and downloaded separately, with version and archive checksum pinned in
`packaging/translation-runtime.json`. Runtime archive notices remain alongside
its executables. Neither its executables nor GGUF weights are included in the
source ZIP; a portable package prepares them on demand in the user data folder.

## Evaluation material

Local experiments used recordings and official reference text from
[The Japan Foundation](https://www.irodori.jpf.go.jp/starter/audio/lesson03.html)
and [LibriVox](https://librivox.org/librivox-multilingual-short-works-collection-003/)
with [Aozora Bunko](https://www.aozora.gr.jp/) references. Downloadability or a
foreign public-domain label does not establish worldwide redistribution rights.
Release source contains evaluation code and aggregate metrics only. Obtain your
own permitted material; no original transcripts, HTML comparison reports, PDFs,
archives, audio or model caches are included.
