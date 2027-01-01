# EEngine 按需开发与验证

- 普通开发：根 README 给出构建、类型检查与按文件选择的 CPU 测试；没有默认全仓验证。
- 普通 GPU：`npm run bench -- --out .local/validation/new-run --scenes atrium`；观察真实静态/运动/reset、P50/P95 及实际采样。真实 GPU fixture 通过 `npm run gpu-oracle -- --list` 查名称，选择必要一项。注册不代表通过或完成最终产品。
- 独立物理参考：Truth Lab 的 `run_truth.mjs`、`truth_cycles.py`、`compare_truth.py` 与旗舰资产 `build-flagship-references.mjs`、`capture-flagship-live-c.mjs`、`compare-flagship-abc.py`。实际 C 采集默认保留完整生产后处理；`--no-core-baseline` 只作显式显示对照诊断。明确原源 A、规范化 B、实际 C 的身份、相机、曝光和误差；参考生成仅在确有必要时执行。
- 诊断：`npm run ecp -- --help` 查看实时观测；使用针对性 `compare-renderers.mjs`、`component-ledger.mjs`、`dynamic-t1.mjs`、`run.mjs`、离线 `video-metrics.py` 和 `tools/audit/` 专业工具。原始测量与诊断开销分离。旧 T2 自身参考、warm L1 资格和硬编码 Roofline 门禁退役；不得用旧架构的诊断输出签发新产品。
- 所有 GPU 任务遵守机器独占锁，设备异常立即停止；专业工具/原始证据不是可随意回收的缓存。历史源码和失败原件可从 Git 与实际保留资料查阅。

唯一产品目标与整体施工参考：[PRODUCT](../../docs/PRODUCT.md)、[ARCHITECTURE](../../docs/ARCHITECTURE.md)、[AGENTS](../../AGENTS.md)。
