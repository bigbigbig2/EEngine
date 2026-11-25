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

## 2026-11-25 GI 审评与文档整理

- 审评分三块（屏幕端、世界端、架构 / 生命周期），结论并入 [GI 设计](../design/eengine-gi-2026-11.md)（追踪保守量、容量超限、开放问题 S1 / P1 / W3 / N1 / L2、退休链残留）和工作线的步骤 R1–R3、N1 与决策记录；审评稿从未提交，已删除。
- 设计按审评修复后的行为写（L1 inactive、W1 0.866v、T1 EXHAUSTED）。修复由另一个代理在工作树中修改，本条记录时没有提交。
- Shading domain：补上 `contactOcclusion`，`GiWorldResidencyPlan` 改写为 clipmap 窗口，删除过时的 GI 材质目录陷阱。
- 只改文档。没跑：test:node、全部 GPU oracle、P2 闭合。
