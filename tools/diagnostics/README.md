# 按需渲染诊断

普通工程施工不自动运行这些工具。完整候选或确有实际判别价值的诊断任务才选择最必要的入口，GPU 必须使用项目独占锁。

- 普通生产帧：`npm run bench -- --out .local/validation/run --scenes atrium`（Truth Lab，native 静态、运动、reset）。
- 独立来源与实际画质：`tools/truth-lab/`、`build-flagship-references.mjs`、`capture-flagship-live-c.mjs`、`compare-flagship-abc.py`。
- ECP 实时观察：`npm run ecp -- --help`；具名 GPU fixture：`npm run gpu-oracle -- --list`。
- 通用按需诊断：`parity.mjs`、`component-ledger.mjs`、`video-parity.mjs`、`roofline-ledger.mjs`、`run.mjs`。选择真实支持域与固定输入，不将专项诊断冒充整帧。

真实原始图像、失败和计时收据保留在 `.local/validation`。不为完成旧任务卡而调用工具，不维护自动覆盖矩阵。当前产品和工程规则见 [AGENTS](../../AGENTS.md) 与 [产品目标](../../docs/PRODUCT.md)。
