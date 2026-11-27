---
id: workstreams/vegetation-log
state: current
verifies:
  files:
    - docs/workstreams/vegetation.md
---

# 植被执行日志

只追加已完成模块的决策、变更和验证证据；当前计划在[执行工作线](vegetation.md)，实测在[性能页](../performance/vegetation.md)。

## 2026-11-22 至 2026-11-27：旧路线（已退出）

- 旧装配/切包路线（M0–M2）与多尺度 V0/V0b 验证均已闭合退出。结论与关键数字只保留在[性能页](../performance/vegetation.md)的“已否决路线”表；过程文档、候选夹具与判定脚本已删除，需要时从 Git 历史（`b166c43d` 及之前）查回。
- 保留的验证入口：`validation/labs/pine-forest/` 下的 `v0-run.mjs`、`v0-page.mjs`、`v0-capture.mjs`、`v0-protocol.mjs`、`v0-freeze.mjs`、`v0-cook.mjs`、`v0-composite-compare.mjs`、`v0-q-metric.mjs`（判定器 v2），供模块 A 的改前/改后对照和后续画质判定使用。
- 期间落地的引擎修复：光视图按本批选中页 texel 判 LOD（`58826d58`）。

## 2026-11-27：路线重选——实例层级 + 树分档 + 地被交接

- **决定**（用户确认）：瓶颈是作者实例数（树零件 1,190,538 + 地被 877,652），不是单株三角数。新设计 [实例层级植被设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md)，工作线重写为 A–E 五个大模块。
- **否决依据（均为推算，未新跑 GPU）**：每原型整网格合并存储约 24 倍（6,134 万 vs 259 万三角）；单株减面、tile 合并、卡片簇沿用 V0/V0b 证据；体素作 impostor 的后备。
- **推算**：组 256 视锥剔除后 dense-forest 快照实例约 70.6 万（逐个视锥内 54.7 万，组粒度保守）；树分档 B1 每帧零件根约 4.2 万、退路 B2 约 34 万；地被 30 m 接管后近处约 4.6 万。脚本在 `.local/validation/vegetation-redesign-20261127/`（只读）。
- **推进纪律**：每模块先按源码出成本卡与上限，实测偏差 > 15% 先查推算；不以实验探索方向。
- **清理**：删除旧植被历史文档（7 份）、V0 候选/判定专用脚本（19 个）与 `validation/labs/vegetation-platform/`；性能页精简为现役基线 + 已否决路线表 + 判定器口径。
- 检查：`check:docs`、`check:quick` 通过。未改引擎源码，未跑 GPU。
