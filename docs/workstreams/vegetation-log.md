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

## M0-1：存 stash（2026-11-23）

- 根批次修复的 6 个文件存为 `stash@{0}`（`vegetation-m0: root-limit fix (not committed)`），旧的两个 stash 顺延为 `{1}`、`{2}`。工作区只剩本工作线的文件。

## M0-2：平台试验 X1–X3（2026-11-23）

- 新增 `validation/labs/vegetation-platform/`（独立 WebGPU 页，不加载引擎）：X1、X1c、X2、X2b、X3。数字见性能基线「植被平台试验 X1–X3」。
- X3 通过。X1 不通过：写 `frag_depth` 慢 2.6–14.7 倍，分桶软件早退只降到 2.5–7 倍；备选 X1c（保守深度网格两遍）2000 株 1.0–1.3 ms、与顺序无关 → I13 已改。
- X2 不通过：100 万块砖计算两遍 3.1–6.1 ms，"遮挡跳过 + 普通写"更慢，硬件屏幕四边形 1.4–2.8 ms，立方体 4.4–11.7 ms → D5 待定。
- 写 X1c 的格式时发现斑块替身不可行（Pine 约 2,500 个唯一斑块）→ I20。
- 测量噪声：X2 树冠成团四次运行里有一次三遍同时变慢（12.8 ms），硬件变体两次运行之间差别较大，表里给范围。

## M0-3、M0-4：来源账本与 V5 布局（2026-11-23）

- D5：用户确认格式先预留，M1-9 用 Pine 真实 cook 数据判定；规则写进实现设计「平台试验」。
- M0-3：`docs/porting/renderer.md` 登记 SmartImposter（MIT，fe2ac7cc，计划移植，未落地）和 UE / 《巫师 4》公开资料（只作参考）。
- M0-4 核对 V4：资产 flags 全部未用（写包、读包都要求 0）；组 flags 位 6、7 是保留位（OEGPACK 6 拒绝 `0xc0`）；顶点格式记录第 12–15 字节保留。
- 新增 `engine/tools/asset-core/geometry-layout-v5.json`，生成器改为同时生成 V4 和 V5；V4 的两个生成文件逐字节不变，`--check` 通过。V5 还没有消费者。
