---
id: performance/view-geometry
state: current
verifies:
  files:
    - docs/history/workstreams/view-geometry-capacity.md
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - validation/labs/pine-forest/v0-page.mjs
---

# View Geometry 遍历容量实测

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。工作线见 [View Geometry 遍历容量](../history/workstreams/view-geometry-capacity.md)。原始产物在 `.local/validation/`，下文按目录给出。

## G1 静态波宽分批：离线批次模拟（2026-11-27，CPU）

脚本与输出 `.local/validation/view-geometry-g1-sim-20261127/`（`g1-sim.mjs`、`g1-summary.json`）。所有资产 `rootCount = 1`。

| 档 | 实例 | Σ 波界 | Σ group 界 | Σ 簇界 | 静态分批批次数 | 原根数分批 |
| --- | --- | --- | --- | --- | --- | --- |
| S 15k | 15,008 | 69,119 | 78,522 | 574,643 | 1 | 1 |
| S 30k | 30,013 | 134,425 | 147,635 | 990,594 | 2 | 1 |
| S 60k | 60,020 | 268,804 | 296,799 | 2,027,615 | 3 | 1 |
| S 120k | 120,046 | 562,565 | 645,344 | 4,818,747 | 6 | 1 |
| 全量密林 | 2,069,874 | 10,411,219 | 12,911,038 | 113,201,294 | 116 | 16 |

S 线按深度对齐的界等于实测峰值波（约 1.06 倍余量）；全量密林静态界约为实测峰值的 16 倍（SSE 剔除）。模拟只用首遍波界；实现另按恢复遍反链界取上界。

## G1 GPU 验收（2026-11-27，RTX 2060 SUPER，Chrome 158 headless）

证据 `.local/validation/view-geometry-g1-gpu-20261127/`。S 线各档在第 36 位姿调用 `invalidateVsmPages()`。

| 档 | 主/光 traversalDropped | packet 截断 | 峰值波（主/光） | 失效窗口最大帧 GPU | 旧值（切换前） |
| --- | --- | --- | --- | --- | --- |
| 15k | 0 / 0 | 0 | < 131,072 | 248.7 ms，3 帧恢复 | 遍历无截断 |
| 30k | 0 / 0 | 0 | < 131,072 | 428.0 ms，位姿 36–43 有 7 帧 78–428 ms | packet 截断 18.7 万 |
| 60k | 0 / 0 | 0 | < 131,072 | 824.4 ms，4 帧恢复 | 遍历截断 882 万 |
| 120k（diagnose） | 0 / 0 | 间歇，累计 375,656 三角 | 118,037 | 未测（未 view-settled） | 遍历截断 2,832 万 |
| 全量密林（diagnose） | 0 / 0 | 每帧约 1.85 万三角，推断主视图 | 125,180 / 128,063 | 未测（未 view-settled） | 峰值波 650,596 / 722,570 |

- 120k 第 122 帧主视图：访问节点 646,195、选中簇 180,373、三角 4,630,594，无截断。
- 120k 与全量在 180 s 内未到 `view-settled`：流送发布 `publicationWaitP95` 71.6 s / 171 s，pending 35 / 292，属几何流送 owner。
- packet 截断是三角载荷预算（帧几何字节预算）按比例缩减，不是遍历队列；按视图拆分需 lab 逐帧记录。
- registry `view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster` 均 PASS。
- 15k 稳态 p95 7.30 ms（36 样本，含失效前窗口）对旧记录 6.74 ms 不可直接比较；同机交错 A/B 见下节。

## G1 15k 稳态同机交错 A/B（2026-11-27）

同一 Release（`case-s15k-per-plant-r2-r3`）、协议 sha `208c9a15…`、shot `s-line-s15k`、`timing` 模式，无 VSM 失效。旧版只还原两份分批源文件，旧/新交错 3 轮，每次 72 个样本。证据 `.local/validation/view-geometry-g1-ab-20261127/summary.json`。

| 版本 | p95 均值（极差） | GPU 中位均值（极差） | 主视图访问节点 / 选中簇中位 | 截断 |
| --- | --- | --- | --- | --- |
| 旧（根数分批） | 6.657 ms（0.167） | 6.035 ms（0.111） | 81,793 / 51,544 | 0 |
| 新（静态波宽分批） | 6.767 ms（0.046） | 5.962 ms（0.025） | 81,793 / 51,542–51,544 | 0 |

p95 差 +0.110 ms，小于旧版轮间极差，两组有重叠；中位差 −0.073 ms。判持平，工作量不变。
