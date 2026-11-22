---
id: workstreams/vegetation-log
state: current
verifies:
  files:
    - docs/workstreams/vegetation.md
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - examples/integrated/pine-forest/main.ts
---

# 植被工作线施工日志

只追加。每完成一步（或一次有结论的实验）写一节，不超过 10 行：做了什么、实测数字（链接性能基线）、和验收对比、遗留问题。当前进度和下一步看[植被工作线](vegetation.md)的「状态」。

## 诊断：实例数下限（2026-11-22）

- 离线：从冻结源和 `geometry-cook.json` 统计，194 个图元几乎都能简化到 1 个根组，问题不在单资产简化。
- 运行时：对照工作树（65460e1c），同一视角 SSE 4 与 SSE 10 万对比，遍历节点数几乎不变，cluster 只少一半左右（数字见性能基线「Pine Forest 实例下限诊断」）。
- 结论：cluster 下限被 207 万个顶层实例钉死。
- 临时脚本在 `.local/forest-diag-*.mjs` 和对照工作树的 `validation/labs/pine-forest/forest-diag-sse.mjs`，未提交。

## 源数据还原（2026-11-23）

- `placement-identities.u32.bin` 可以按（原型、根序号）把 2,068,190 行还原成 881,660 株：其中 1,824 株是 17 种组合树（每株 181–2,138 个组件），约 87 万株是 0.2–0.4 m 的微小散布物。
- 同一原型的所有根共用一个组件模板，所以装配 = 原型。
- 全细节场景中 alpha 卡片占 96.8% 的三角形（pine_twig 53%、fir_twig 36%、moss 7%），唯一卡片三角形约 98 万。

## 调研与设计（2026-11-23）

- 读完 SmartImposter 源码（本地副本 `.local/ref/SmartImposter`，fe2ac7cc，MIT）、UE 5.8/5.9 Nanite Foliage 与 Assemblies 文档、《巫师 4》Unreal Fest 植被分享转录。
- 写定[架构设计](../design/eengine-vegetation-architecture-2026-11.md)和[实现设计](../design/eengine-vegetation-implementation-2026-11.md)；用户确认 D1–D4，其余实现层决策 I1–I19 见工作线决策记录。
- 下一步：M0-1、M0-2。
