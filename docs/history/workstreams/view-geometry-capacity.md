---
id: workstreams/view-geometry-capacity
state: history
verifies:
  files:
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - validation/labs/pine-forest/v0-page.mjs
---

# View Geometry 遍历容量闭合

[植被工作线](vegetation.md) · [几何流式收敛](../../workstreams/geometry-streaming-convergence.md) · [验证规则](../../VALIDATION.md)

## 状态（2026-11-27）

- **G1 已闭合（2026-11-27）：方案 1 静态波宽分批达标，未转方案 2/3。** S 线 15k/30k/60k/120k 逐株与全量密林，主/光视图都是 `traversalDropped = 0`、`failedStatus = 0`（S 线含 VSM 失效窗口）。全量密林峰值波从 `650,596 / 722,570` 降到 `125,180 / 128,063`。15k 稳态同机交错 A/B 持平：p95 +0.11 ms，在轮间波动内，访问节点与选中簇不变。registry 三项 PASS。证据见[实测](../../performance/view-geometry.md)，决策见[日志](view-geometry-capacity-log.md)。
- **仍开放，不属本卡**：
  - 120k 与全量密林在 180 s 内未到 `view-settled`，原因是流送发布积压（几何流送 owner），这两档没有稳态 GPU 与失效窗口数据。
  - 30k/60k 的 VSM 失效恢复帧为 428/824 ms（VSM owner）。
  - 120k/全量仍有 packet 三角载荷预算缩减。这是帧几何字节预算，不是遍历队列；按视图拆分与预算策略另立卡。
  - 全量密林光视图峰值波离节点容量只剩约 2.3%。多物种或更大场景会先撞到这里，届时按本卡方案 2 处理。

## 模块表

| 模块 | 整卡产出 | 闸门 / 状态 | 证据 / 提交 |
| --- | --- | --- | --- |
| **G1 · 遍历容量闭合** | 主/光视图任意已准入实例数下节点/group/ref 队列不截断；工作随可见实例增长；稳定帧无新增回读与提交 | [卡](#g1遍历容量闭合) · **已闭合** | [实测](../../performance/view-geometry.md) / 待提交 |

## 当前模块卡

### G1：遍历容量闭合

**整卡交付**：`已准入实例 → 根种子计划 → 分批 → GPU 逐波选择 → group/ref → packet → 主视图光栅 / VSM 光栅` 在 S 线 30k/60k/120k 逐株与全量密林上，主视图和 VSM 失效帧光视图的 `traversalDropped = 0`，访问节点随可见实例增长，整帧不回退。一次切换分批规则，删除被替代的仅按根数分批逻辑，迁移原有容量断言。

**现役事实（源码）**

- 种子：每个角色内已准入实例按 `rootCount` 推根（`GeometryTraversalPlan.ts` 的 `geometryTraversalPlan`）；分批只保证**根数** `≤ nodeCapacity`，`upperBound` 被截到 ref 容量而不拆批。CPU 相机证书与运动包络已按审查 10.20 撤除（`f5323f1b`），不得恢复本帧 CPU 可见性裁剪。
- GPU：`select_nodes`（`view_geometry_selection.ts`）逐根做视锥、投影误差与 HZB 判定，子节点写入下一波；下一波超过 `selection.tasks.x`（`= nodeCapacity ≤ 131,072`）的部分直接丢弃并累加 `traversal_dropped`；group 队列同容量；`finish_groups` 把 ref 超出 `batch.z` 的部分记为丢弃。丢弃会让流送放宽 SSE（`GeometryPageStreamingRuntime.ts`），即画质降级。
- 光视图：`ShadowGeometryWork` 复用同一 `ViewGeometryExecution` 与批次，静态时由脏页域剔除；VSM 失效帧要遍历全部投射者。

**实测下限（证据 `.local/validation/vegetation-v0-recovery-20261125/s-final-elig-*`、`dense-attribution.json`、`.local/validation/vegetation-v0b-s1-20261127/s1c-vsm-invalidation.md`）**：主视图峰值波 15k `65,257`、30k `127,422`（+ packet 截断）、60k `254,631`、120k `524,596`、全量密林 `650,596`；光视图全量密林 `722,570`；15k 失效帧光视图 `65,257`、选中 26.6 万簇。根数已在容量内，溢出发生在**子节点展开波**。

**设计（按序尝试，前一方案达不到验收再换）**

1. **静态波宽分批（首选）**：每个资产离线可得、与相机无关的 `waveBound`（层级森林中任一深度的节点数最大值）、`groupBound`（group 节点总数）与现有簇上界；分批同时满足 `Σ waveBound ≤ nodeCapacity`、`Σ groupBound ≤ nodeCapacity`、`Σ clusterBound ≤ refCapacity`。构造上保证三类队列不溢出，仍无相机证书。代价：批次数随实例增长，每批一次选择 + packet + 消费者光栅。
2. **上一帧反馈的 GPU 续批**：若方案 1 的批次数使全量密林整帧显著回退，根种子先经一次 GPU 全根预筛（视锥 + LOD + 光视图脏域）压缩为可见根列表并累计其 `waveBound`，按前缀和切块；CPU 依上一帧回读的块数（延迟反馈，非本帧控制）加余量编码块数，不足部分仍计丢弃并在下一帧补足。
3. **分层实例层级**：按已有 cell/block 的世界 AABB 构造实例层级，作为遍历的顶层节点，使根种子数随可见 cell 增长。

**允许范围**：上述文件及其直接消费者（packet、主光栅、VSM 光栅、流送反馈）、对应测试与 `validation/labs/pine-forest` 取证。不改公开 ABI、`VisibilityKey`、深度/键合同、VSM 页策略、流送调度；不加本帧回读或提交；不放宽 SSE 以避开溢出。

**集中验收**

| 项 | 口径 | 入口 |
| --- | --- | --- |
| 无截断 | S 线 30k/60k/120k 逐株与全量密林固定机位：主视图全窗口、光视图含一次 `invalidateVsmPages()` 失效窗口，`traversalDropped = 0`、`failedStatus = 0` | `v0-run.mjs … timing`（`traceWork`，协议 `diagnostic.vsmInvalidatePose`） |
| 工作量 | 访问节点随可见实例增长；15k 档主视图访问节点与选中簇相对切换前不变（±1%） | 同上 |
| 稳定帧 | 无新增回读、`queue.submit`、临时 encoder；相同 feature/尺寸复用 pipeline 与 bind group | 代码审查 + 现有 renderer 合同测试 |
| 整帧 | 15k 逐株稳态 GPU p95 不回退超过 3 轮波动；30k+ 记录切换后基线（旧值有截断，不可比） | `timing` ≥3 轮交错 |
| 回归 | registry `view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster`；相关 Node 合同；`tsc`、`check:quick` | `tools/gpu-oracle/registry.mjs`、`npm run check:quick` |

**退出**：全部验收通过即闭合并提交（1–3 个提交）。方案 1 不达标转方案 2，再转方案 3；三者都不达标附数据停问。

**停问**：需要改公开/外部 ABI、`VisibilityKey`、深度/键合同；需要修 VSM 或流送 owner；撞 Native Shading 不变量；三种方案均不达标。
