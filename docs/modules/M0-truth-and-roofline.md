---
id: modules/m0-truth-and-roofline
state: current
verifies:
  files:
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/terms-check.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/dynamic-t1.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/oracles/t1-cycles/render.py
    - tools/diagnostics/k-cal0.mjs
    - tools/diagnostics/liveness-check.mjs
    - examples/modules/range-m0-calibration/main.ts
---

# M0 · 真值、计量与负控

**回归域，不是实施卡或通关记录。** 从 [MASTER](../MASTER.md) 取得当前任务；依赖、提交与止损只见 [Runbook](../design/eengine-universal-runbook.md)。

- 关联：R0、R8；[架构书](../design/eengine-universal-rendering-2026-12-22.md) §1、§7、§8.1。
- 直接合同：evidence-set → 采集 tap / calibration → gate；参考与实际消费分开。
- 对照入口：pg-m0-calibration / pg-lighting-parity。先按当前卡选一个切片，不默认全跑。
- 覆盖：删帧、错设备、错误速度符号、透明漏抓、错误 exposure epoch、A/A 噪声、缺 scope 和有源负控。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M0-truth-and-roofline.md)，不得据此恢复旧流程。
