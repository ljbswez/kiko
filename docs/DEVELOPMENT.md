# 开发与构建

源码支持本地开发，首次发行目标为 Windows 10/11 x64、CPU、Python 3.12.13。
Node 22.12+、uv 0.10.9 用于构建；便携使用者不需要它们。当前依赖锁取自已运行
的开发环境，完整的干净 Python 3.12 安装仍需联网 CI 验证，不应把版本固定视为
便携发行验收通过。`requirements*.txt` 是直接依赖，`.lock` 是完整固定版本闭包。

## 安装和测试

```powershell
python scripts/setup.py
# 可选：安装全部高级 CPU 引擎，权重随后在网页中下载
python scripts/setup.py --all-engines
npm ci
npm start
```

安装只操作 `.venv`、`.cache/asr-venv`。需要更新依赖时在独立环境安装、验证后，
用 `scripts/freeze_runtime.py` 重新记录版本，并审查许可证及原生轮子变化。
`KIKO_PYTHON` 可指定源码主解释器，`KIKO_ASR_PYTHON` 指定高级引擎解释器。
高级运行环境安装完成需要运行 `backend/setup_asr.py --check-only` 生成探测记录。
不要把含绝对路径的虚拟环境或探测记录直接发给其他人。

```powershell
npm test
node --check src/app.js
node --check launcher.mjs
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

开发模式 `npm start` 自动发现 API 4+ 后端和匹配的 Vite 前端。单独 `npm run dev`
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
从 `packaging/Kiko.cs` 编译轻量 `Kiko.exe`。它只管理自己启动的进程树，重复启动
会复用同版本实例。固定端口 18787，不会静默换端口。

构建会搬移到含中文和空格的目录，再检查原生导入、全部高级引擎探测、静态页面、
健康/模型 API、同版本实例复用及跨来源拒绝。权重下载和实际识别另行验收。
产物在 `release/`：ZIP、SHA-256、版本清单；许可证在包内 `licenses/`。

`--python-distribution` 可指定原始 python-build-standalone 3.12.13 x64 目录，
不能使用虚拟环境。`--offline` 仅使用 `.cache/uv` 中已有轮子；缺失时构建失败，
不会改为复制开发环境。失败的 staging 留在 `.cache/windows-build-*` 供诊断。
发布前必须完成 [发行验收](RELEASING.md)。
