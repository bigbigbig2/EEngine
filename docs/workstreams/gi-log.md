---
id: gi-log
state: current
verifies:
  files:
    - docs/workstreams/gi.md
---

# GI 施工日志

只追加，每步不超过 10 行。状态和决策在[工作线主页](gi.md)，实测数字在[性能基线](../performance/README.md)。2026-11-25 之前的逐步记录（P0 至 P2-3）在 [旧施工日志](../history/workstreams/gi-rework-log.md)，再早的 W6、W7、世界端 V4 在 `docs/history/workstreams/`。

## 2026-11-25 文档合并

- 「GI 改造方案」与「GI P2 实施设计」合并为 [GI 设计](../design/eengine-gi-2026-11.md)；旧方案、P2 设计、`gi-rework` 工作线两页移入 `docs/history/`，标 `state: history`。
- 新设计按源码 `8eb04322` 重写：模块边界、完整数据路径与生命周期、方案比较（含 P2-3 放弃的回退和梯度支撑平面）、Cost Card、来源映射。
- 来源账本 GI 一节、Shading domain、文档入口与源码注释里的旧引用改指新文档。
- 只改文档和注释，没改代码。检查：`npm run check:quick`。
