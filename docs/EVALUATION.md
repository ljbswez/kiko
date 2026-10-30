# 实验代码与素材

公开源码保留 `samples/speech-evaluation` 和 `samples/long-speech-evaluation` 的
Python 实验及合成单元测试，指标摘要见 [BENCHMARKS.md](BENCHMARKS.md)。
不附带原音频、PDF、ZIP、完整参考文本、对齐结果、HTML 报告或本机运行清单。
已有本地素材保留在开发工作区，通过 Git 忽略与源码打包白名单排除。

短素材来源为 [日本国际交流基金 Irodori 初级第 3 课](https://www.irodori.jpf.go.jp/starter/audio/lesson03.html)，
长素材曾使用 [LibriVox 朗读集](https://librivox.org/librivox-multilingual-short-works-collection-003/)
中《満願》《仙人》与青空文库原文。使用者应自行判断许可、所在地区和下载用途。
这些来源链接不是再分发许可；Kiko 的 MIT 不覆盖素材。

实验脚本需要你在本机准备 `manifest.json`、`audio/`，可按
[合成清单示例](evaluation-manifest.example.json) 替换成自己有权使用的录音，
不要直接执行缺少清单的脚本。短实验示例的 reference_lines 需在识别前独立确定；
模型不接收参考原文作为提示。长实验可用 `prepare.py` 从自己填写的 audio_url /
reference_url 制作录音和参考；`verify.py --help` 列出冻结、验收和报告选项。

发布包故意不包含本地原始结果的跳转链接。合成测试只验证评分、时间戳和提升门槛，
不验证实际识别质量。不要将开发集指标当作独立验证集表现。
