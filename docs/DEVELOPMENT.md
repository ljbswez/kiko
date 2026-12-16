# 开发与构建

源码支持本地开发，首次发行目标为 Windows 10/11 x64、CPU、Python 3.12.13。
Node 22.12+、uv 0.10.9 用于构建；便携使用者不需要它们。源码一键启动已在仅向
PATH 提供 Node 与 Windows 工具的全新中文/空格目录中验证，能够自动下载工具和
Python 3.12，并安装两套锁定环境。这不替代便携版在干净 Windows 上的发行验收。
`requirements*.txt` 是直接依赖，`.lock` 是完整固定版本闭包。

## 安装和测试

日常源码启动只需 Node.js 22.12+，双击根目录 `启动 Kiko.cmd`，或执行 `npm start`。
启动器自动安装缺失的前端依赖，准备本项目的 uv/Python 和全部 CPU 引擎环境，
成功后打开浏览器。所有自动下载放在 `.cache`，Python 包仅安装在项目独立环境。
再次启动先检查本目录的实例，避免重复安装和重复启动。

`node scripts/start.mjs --no-browser` 用于不自动打开浏览器的启动验证。
日志为 `.cache/startup.log`，端口记录为 `.cache/startup.json`。不需要管理员权限，
不更改 PowerShell 执行策略。没有 Node 时安装官方 LTS 后再双击。

以下为开发者手动安装和测试方式：

```powershell
python scripts/setup.py
# 可选：安装全部高级 CPU 引擎，权重随后在网页中下载
python scripts/setup.py --all-engines
npm ci
npm start
```

安装只操作 `.venv`、`.cache` 下的工具、Python 和高级引擎环境。需要更新依赖时在独立环境安装、验证后，
用 `scripts/freeze_runtime.py` 重新记录版本，并审查许可证及原生轮子变化。
`KIKO_PYTHON` 可指定源码主解释器，`KIKO_ASR_PYTHON` 指定高级引擎解释器。
高级运行环境安装完成需要运行 `backend/setup_asr.py --check-only` 生成探测记录。
不要把含绝对路径的虚拟环境或探测记录直接发给其他人。

```powershell
uv pip install --python .venv/Scripts/python.exe httpx==0.28.1
npm test
node --check src/app.js
node --check launcher.mjs
node --check scripts/start.mjs
npm run build
.venv/Scripts/python.exe -B -m unittest discover -s backend -p 'test_*.py'
.venv/Scripts/python.exe -B -m unittest discover -s samples/speech-evaluation -p 'test_*.py'
.venv/Scripts/python.exe -B -m unittest discover -s samples/long-speech-evaluation -p 'test_*.py'
.venv/Scripts/python.exe -B -m unittest discover -s scripts -p 'test_*.py'
```

Node 测试包含轻量 DOM 桩，不替代浏览器 IndexedDB、音频解码、输入法或布局验收。
Python 契约测试不下载模型，不等于全部引擎实际识别验证。

## 生产页和 API

`npm run build` 生成同源 API 的 `dist/`。构建时不要设置 `VITE_KIKO_API_URL`。
FastAPI 仅提供编译后的 `/assets` 和 `/`；不暴露仓库或用户数据目录。

```powershell
.venv/Scripts/python.exe -m uvicorn backend.server:app --host 127.0.0.1 --port 18787
```

开发模式 `npm start` 自动发现本目录、同应用版本的 API 6+ 后端和匹配的 Vite 前端，
不复用其他源码目录的服务；优先沿用上次端口，冲突时日志显示新地址。单独 `npm run dev`
时默认代理 `/health`、`/models`、`/transcribe` 到 `127.0.0.1:8787`，可用
`VITE_KIKO_API_URL` 更改。它也可指定构建时的 API，但便携构建会清除该变量。
不要向局域网绑定服务，当前 API 无账户或远程访问认证。

| 接口 | 用途 |
| --- | --- |
| `GET /health` | API 版本、应用版本、发行类型、引擎能力及可用性、推荐配置 |
| `GET /__kiko` | 应用标识、版本和发行类型，用于实例复用 |
| `GET /models` | 各模型文件状态、后台下载状态、缓存路径、下载端点 |
| `POST /models/{id}/prepare` | 开始或重试下载；返回 202，另一模型下载时返回 409 |
| `POST /transcribe` | Multipart 的 `audio` 和下列识别字段 |
| `GET /translation/models` | 本地翻译环境、支持语言和模型缓存状态 |
| `POST /translation/models/{id}/prepare` | 后台下载固定版本翻译权重，已缓存时不联网 |
| `POST /translate` | JSON 批量翻译，只读取本地模型，不隐式下载 |

API 6 增加 Sakura、上下文、术语与质量提示，保留现有识别字段和 API 5 的 M2M100
默认请求行为。网页对新项目推荐 Sakura。翻译请求示例：

```json
{"model":"sakura-galtransl-7b-v3.7","source":"ja","target":"zh","before":[{"text":"彼女の名前は美咲だ。","translation":"她叫美咲。"}],"after":[],"glossary":[{"source":"美咲","target":"美咲","note":"女角色"}],"lines":[{"id":"line-1","text":"美咲、こんにちは。"}]}
```

响应保留每句 `id`、`text`，增加 `translation` 和 `warnings`；不返回或改写时间戳。
Sakura 仅支持 `ja` → `zh`，M2M100 支持 `ja`、`zh`、`en`、`ko` 间不同方向。
每批最多16句、共16,000字符，单句最多4,000字符。M2M100 单句最多480个词元；
Sakura 的8192词元窗口包含完整提示与2048词元输出预留，超限报错，不截断。
前后文分别最多3条，每条日文/已有译文各最多1,000字符；术语最多100条、共8,000字符。
M2M100 不支持术语表，传入非空术语表会明确报错。

前端将相邻待翻译句分组，Sakura 每批最多8句且通常不超过2,000字符，M2M100 最多4句。
每批成功后检查原文、已有译文、语言设置和参考上下文是否仍匹配，然后应用并等待
IndexedDB 保存完成，才发起下一批；每批可独立撤销。失败/中止保留已保存的批次，
重新执行时跳过仍有效的结果。保存失败停止后续计算，内存草稿可备份后重试。
任务期间修改了原文、已有译文或所用参考上下文的句子会跳过。
异常行数、重复或空洞输出先重试，再尝试逐句；仍失败时保留原有译文。
数字及术语差异作为警告保存；它们不是语义验证，也不是内容过滤。

`src/workflow.js` 集中分批规则和原文/译文/时间审核提示。`translation.context` 持久保存
上下文版本、批次 ID、前后原文指纹及实际使用的历史译文指纹；校验与导出均使用该记录。
修改、插入、删除邻近片段或改写被引用的译文后，旧结果需要重译或人工重新确认。
没有这些元数据的旧备份仍按原文字段兼容，无法追溯旧上下文。人工确认会绑定当前原文
与邻近上下文；后续改动仍会失效。原文 `reviewed` 与译文 `translation.reviewed` 分开，
手工输入不自动视为确认。`recognition` 保存模型、原始识别文本和可用的 avg_logprob，
仅作为回听排序提示，不是校准过的语义正确率。每次审核使用临时索引，避免逐句全表查找。

M2M100 复用基础环境的 CTranslate2 与 SentencePiece。Sakura 按需准备固定版本
llama.cpp CPU / Vulkan 运行程序，版本/下载地址/SHA-256 在 `packaging/translation-runtime.json`。
模型 GGUF 固定 revision，并在下载后验证 SHA-256；不执行模型附带脚本。
llama-server 由 Kiko 管理，只绑定随机 loopback 端口，使用每进程随机 API key，
关闭 Web UI；内部请求绕过 HTTP 代理。仅终止本次启动的工作进程，退出时清理。
源码工具放 `.cache/tools`；便携版放可写数据目录的 `tools`。可用 `KIKO_LLAMA_SERVER`
指定自行安装的运行程序，非 Windows x64 平台需要该设置。
默认 CPU 目录保留原路径，Vulkan 使用独立的 `llama-版本-vulkan` 目录，不覆盖 CPU DLL。
GPU 启动或推理出错时尝试已安装的 CPU 程序，不会在推理请求中隐式下载运行程序。
`GET /translation/models` 的 `runtime` 返回配置/实际后端、线程、回退原因和最近一批
llama.cpp 计时；`running=false` 时表示下次启动配置，不表示已有 GPU 工作进程。
`POST /translate` 增加 `timing.seconds` 和 `timing.cache_hit`。成功结果在进程内按
模型、缓存根、语言、完整文字顺序、前后文及历史译文、术语表做有界复用；重新绑定
请求的 ID 并深拷贝结果，错误不会缓存。最多64批且原文/译文共20万字符，不落盘。
API 8 增加可选布尔 `refresh`（默认 false）；true 强制重新推理，成功后替换同一缓存项，
失败保留此前成功结果。“重译当前句”使用该字段；启动器要求 API 8 / UI 7，避免复用旧实现。
模型下载管理与识别分开；翻译与识别共用推理锁，切换任务时释放之前的模型，
避免同时占用多份模型内存。译文保存在每句 `translation` 对象中，记录文字、
对应原文、语言、模型、设置指纹和警告；旧 schemaVersion 1 项目仍兼容。应用没有
NSFW 关键词过滤；模型自身仍可能省略或拒译，不作逐字保真保证。Sakura 权重禁止商用。

可用原创或获准使用的冻结测试集进行真实接口对照，参考译文不会发送给模型：

```powershell
.venv/Scripts/python.exe scripts/evaluate_translation.py your-cases.json --model sakura-galtransl-7b-v3.7 --output .cache/translation-results.json
```

测试集格式为列表，每条含 `id`、`text`，可附 `reference`、`category`。建议另保留未用于
调参的新测试集。评阅应关注否定、人物关系、术语和遗漏，不能把少量样例当作总体准确率。

识别与翻译的成对对照可运行：

```powershell
.venv/Scripts/python.exe scripts/evaluate_pipeline.py your-manifest.json --asr-model large-v3 --output .cache/pipeline-results.json
```

manifest 包含 `clips` 列表，每条有 `id`、`reference_lines`（冻结日文参考），可选相对
manifest 的 `audio` 路径，默认 `audio/ID.mp3`。可重复 `--clip ID` 选短片段。
工具先真实识别，再分别翻译整段参考日文和整段识别日文；两路不附术语和额外上下文，
用于排除字幕分段差异，单路最多4,000字符。记录音频/manifest SHA-256、时间戳、原始
响应和 ASR CER；中文参考不进入请求。该 CER 包括假名/汉字等书写差异，只衡量字面，
翻译错误和识别错误的语义传播仍需人工成对评阅，不能相减得出“总准确率”。

关闭本目录的 Kiko 后，可运行：

```powershell
.venv/Scripts/python.exe scripts/benchmark_translation.py --include-vulkan --save
```

源码默认查找 `.cache/kiko-whisper`，`--model-dir` 可指定其他
缓存。基准按256输入/64输出词元的估算耗时选配置，需比8线程 CPU 快至少10%才替换
基线，避免将微小抖动当作加速。它不是完整8192上下文、字幕批次或翻译质量基准。
结果保存在 `.cache/performance`，启动配置保存在 `.cache/translation-performance.json`；
便携环境改用用户数据目录。记录绑定运行程序版本与本机系统标识，更换机器时忽略，
显卡驱动升级后应手工重测。不要提交这些本机记录。基准 CLI 属于源码开发工具。

识别字段保持 API 4 兼容：`model_size`、`search=standard|expanded`、`hotwords`
（最多 500 字）、`profile=standard|longform|longform_verified`、
`verification_strategy=cross_model|repair_only`。以 `/health` 公布的组合为准。
后端时间戳为毫秒，前端编辑器为秒。Kotoba 为片段时间；ReazonSpeech 为语音窗口；
Whisper、Qwen 返回实际对齐。手动修改会清除旧逐词对齐。

健康检查不触发模型下载。准备任务在后台单独线程执行，状态为 missing / downloading /
ready / error；进程重启后重新检查文件。Qwen 就绪还要求强制对齐权重完整。
识别期间不应关闭服务；浏览器中止请求不保证终止服务端计算。
跨模型复核需要本地完整 Large v3；缺失时保留原结果和失败候选记录。

| 环境变量 | 说明 |
| --- | --- |
| `KIKO_DATA_DIR` | 默认 `%LOCALAPPDATA%\Kiko`；非 Windows 为 `~/.local/share/Kiko` |
| `KIKO_MODEL_DIR` | 权重缓存根，优先于数据根；源码启动器默认用 `.cache/kiko-whisper` |
| `HF_ENDPOINT` | 手动指定可信 Hugging Face 兼容端点，启动前设置 |
| `HF_HUB_OFFLINE=1` | 强制只用完整本地缓存 |
| `KIKO_CUDA=1` | 源码 Whisper CUDA，需用户准备匹配 GPU 环境；便携 CPU 包不支持 |
| `KIKO_TRANSLATION_DEVICE` | `auto`（默认，优先有效本机实测配置，否则 CPU）、`cpu`、`vulkan`；仅 Sakura |
| `KIKO_TRANSLATION_THREADS` | Sakura 生成线程1–256，默认8或本机实测值，不建议盲目开满线程 |
| `KIKO_TRANSLATION_BATCH_THREADS` | Sakura 原文处理线程1–256，默认与生成线程相同 |
| `KIKO_TRANSLATION_GPU_LAYERS` | Vulkan 卸载层数1–99，默认99（所有可用层）；仅 Vulkan 生效 |
| `KIKO_DEV_ORIGINS` | 逗号分隔开发页面来源；默认 loopback 5173–5182；便携为空 |

服务拒绝外部网站的 Origin；无 Origin 的本机 CLI 请求仍可调用。便携版同时检查
Host。此本地约束不构成多用户权限隔离，不应公开反向代理给他人。

## 发布构建

```powershell
python scripts/package_source.py
python scripts/build_windows.py
```

源码 ZIP 使用 `packaging/source-files.json` 正向清单并记录每个文件 SHA-256。
Windows 构建下载受控版本的独立 CPython 到工作区，重装基础和高级两套环境，
从 `packaging/Kiko.cs` 编译 WinForms / WebView2 桌面客户端 `Kiko.exe`。它只管理自己启动的进程树，重复启动
会复用同版本实例。固定端口 18787，不会静默换端口。

构建会搬移到含中文和空格的目录，再检查原生导入、全部高级引擎探测、静态页面、
健康/模型 API、同版本实例复用及跨来源拒绝。权重下载和实际识别另行验收。
`scripts/installer.py` 将便携 ZIP 的长度和 SHA-256 写入 `packaging/Setup.cs` 模板，编译后附加原始 ZIP。安装时先验证载荷，再解压到同盘临时目录，最后重命名。产物在 `release/`，包括安装器、ZIP、SHA-256 和版本清单。许可文件在包内 `licenses/`。

`--python-distribution` 可指定原始 python-build-standalone 3.12.13 x64 目录，
不能使用虚拟环境。`--offline` 要求预存 Python 轮子和已校验的 `.cache/webview2.nupkg`，`--wheel-cache` 可以指定其他 uv 缓存。`--installed-frontend` 复用工作区前端构建工具，未指定时仍会执行 `npm ci`。离线缺包时构建失败，
不会改为复制开发环境。失败的 staging 留在 `.cache/windows-build-*` 供诊断。
发布前必须完成 [发行验收](RELEASING.md)。

在项目根目录用下列命令验证安装器。使用空闲的 18787 端口与尚不存在的测试目录。`--extract-test` 只解压，不写入开始菜单。执行桌面检查时本机需要可用的 WebView2。

```powershell
$setup = Start-Process -FilePath .\release\Kiko-1.0.0-Setup-x64.exe -ArgumentList '--extract-test ".cache\桌面 验收"' -WindowStyle Hidden -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw '安装包验证失败' }
.venv\Scripts\python.exe scripts/smoke_portable.py ".cache\桌面 验收" --data .cache\desktop-check --desktop
```

追加 `--audio <已授权日语短音频> --models <缓存目录>` 可运行七模型及跨模型复核。该模式设置 HF_HUB_OFFLINE，校验返回文本非空和毫秒时间范围。结果仅输出模型名、耗时、片段数量和时间类别。
