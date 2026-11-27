---
id: vegetation
state: current
verifies:
  files:
    - docs/design/eengine-vegetation-instance-hierarchy-2026-11.md
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/loaders/loadAssetRelease.ts
    - validation/labs/pine-forest/v0-run.mjs
    - tools/gpu-oracle/registry.mjs
---

# 植被执行工作线

[唯一设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md) · [日志](vegetation-log.md) · [性能证据](../performance/vegetation.md) · [验证规则](../VALIDATION.md) · [V0 工作线（历史）](../history/workstreams/vegetation-v0.md)

## 状态（2026-11-27）

- **路线重选（用户确认）**：瓶颈是作者实例数（207 万，其中树零件 119 万、地被 88 万），不是单棵树的三角数。新路线：实例层级剔除 → 树分档（展开零件 / 整株粗层 / impostor）→ 地被与地形交接 → 阴影缓存与整场景验收。每个模块的收益上限和否决条件已在[设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md#预先推算决定是否值得做不靠实验撞)里按源数据与源码算好。
- **V0 / V0b 已闭合并归档**：单株减面、tile 合并、卡片簇均已有证据否决，结论保留在[历史工作线](../history/workstreams/vegetation-v0.md)和[性能页](../performance/vegetation.md)，不再重开。
- **当前卡**：[A · 实例层级剔除](#a实例层级剔除)，待用户批准开工。
- **卡外前置**：G1 遍历容量已闭合（`7ee9c518`）；第九轮修复 1 已提交（`58826d58`），修复 2 与 [G2](geometry-lod-coverage.md) 暂停，分别并入模块 E 与模块 B 的覆盖证书。

## 推进纪律

1. **先算后做**：每个模块进入前，按当前源码出一页成本卡（工作量、流量、存储、上下界），上限不超过测量波动就不做。
2. **大模块一次闭环**：一张卡覆盖 producer → product → 全部直接消费者、旧路径删除和集中验收；中途检查通过不停、不提交。
3. **不靠实验找方向**：实验只用来验证推算是否成立。实测与推算偏差 > 15% 时，先查推算假设，再查实现，不换方案试。
4. **同一问题三种方法无解、或需要改卡外合同时停问**（[根协作规则](../../AGENTS.md)）。

## 模块表

| 模块 | 目标与设计 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **A · 实例层级剔除** | [设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md#模块-a-的端到端闭环) | [卡](#a实例层级剔除) | 未测 | — |
| B · 树分档：展开 / 整株粗层 | 树组按投影尺寸选档；粗层带 Cook 期覆盖证书 | 见[后续模块](#后续模块) | 未测 | — |
| C · 远景 impostor | 远树换八面体 impostor，主/光视图消费 | 同上 | 未测 | — |
| D · 地被与地形交接 | 近处实体，远处地形覆盖 | 同上 | 未测 | — |
| E · 阴影缓存与整场景验收 | VSM 静态页缓存、脏页预算、过渡、8 机位与运动路径 | 同上 | 未测 | — |

## 模块卡

### A：实例层级剔除

**整卡交付**：组表（加载期从已认证 Release 生成）→ GpuScene 同代发布 → 每个 View（主、光）组剔除 → 只为主 ∪ 光的可见槽写帧快照 → GPU 从可见槽生成根种子 → 现有选择、packet、VisibilityKey、NativeSurface、VSM 不变。同卡删除全实例快照派发和 CPU 全量种子上传，不留开关。

**范围**：

- 可改：`GpuScene`（组表发布与增删改同步）、`ViewGeometryExecution` / `GeometryTraversalPlan*`（种子与批）、`view_geometry_instances.ts`（间接派发）、新增组剔除 shader、`ShadowGeometryWork`（光视图组剔除与快照并集）、`loadAssetRelease`（组表生成）、对应单测与 oracle。
- 只读：Cook、V7 格式、VisibilityKey、NativeSurface、VSM 页策略、时域。
- 非目标：选档（模块 B）、地被接管（模块 D）、HZB 组遮挡（若成本卡证明有收益，在 B 一并评估）。

**前置**：

| 前置 | 归属 | 状态 |
| --- | --- | --- |
| G1 静态队列证书 | 卡外，已闭合 | 就绪；组序切批后证书不变需在卡内断言 |
| 作者根身份（树组划分） | 卡内；Pine 由 Release 实例行 + 加载期 Morton 序生成，不依赖外部 sidecar | 普通场景无作者根信息时退为 Morton 组，同一机制 |
| 全量密林可收敛 | 卡外（修复 2） | 未就绪；A 的计时用无截断裁剪林 + 全量 diagnose 工作量对照，全量整帧资格留 E |

**开工前成本卡（卡内第一项，实施代码前完成）**：按源码确认组表字节、可见槽列表与位图大小、新增派发数、去重方式和每帧流量；对 8 标准机位与 15k/30k/60k/120k 裁剪林各给出快照实例、根数推算值，作为验收的预期值。

**集中验收**：

| 项 | 口径 | 判定入口 / 证据 |
| --- | --- | --- |
| 正确性（硬门） | 改后对改前：VisibilityKey 与深度逐像素差异、VSM directional 可见度按 clip 分级差异，均不超过改前 A/A 的差异；覆盖 8 标准机位、`composite-pine-offscreen` / `overlap`、`dense-pan` 运动 | `v0-run.mjs` quality / composite + `compare-shadow-clip.mjs` 口径；改前改后同 Release、同协议 |
| 截断与完整性（硬门） | 全部采样 `traversalDropped`、`packetDroppedTriangles`、`failedStatus` 为 0；组剔除不漏投射者（画外投射者判例） | `traceWork` |
| 工作量 | 快照实例数、主/光视图根访问与成本卡预期偏差 ≤ 15% | `traceWork` + 新增计数 |
| 性能 | `FrameInstanceTransforms` scope 与整帧 GPU 中位/p95，3 轮交错；裁剪林各档不回归，60k/120k 档快照 scope 降幅与推算 `p` 一致 | `v0-run.mjs timing` |
| 生命周期 | 实例 append / remove / patch、View 退出、设备丢失后组表与列表正确退役；无陈旧槽被引用 | 单测 + 既有 oracle（`view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster`） |
| 回归 | `tsc --noEmit`、`check:quick`、Node 单测、registry 受影响项 | [验证规则](../VALIDATION.md) |

**退出**：

- **通过**：上表硬门全过、性能不回归且工作量与推算一致 → 提交，进入 B 的成本卡。
- **缩小范围**：正确性过但某类 View（如 capture）不能共享组剔除 → 该 View 保留全量快照并写明原因，其余切换。
- **否决**：组剔除导致可重复的漏投射者或时域错配且三种修法无效 → 停问。

**停问**：需要改 VisibilityKey、实例 ABI 版本或 VSM 页策略；推算与实测偏差 > 15% 且查明是推算假设错误（需改设计）。

## 后续模块

进入条件与预先写好的否决条件；进入前各出一页成本卡，不提前锁 ABI。

| 模块 | 进入条件 | 预先确定的判据 |
| --- | --- | --- |
| **B · 树分档** | A 已提交；读完旧 `AssemblyDag` / `PART_REF`，给出“修复复用 vs 重写”的代价对比 | 粗层覆盖证书：每级相对 lod0 累计投影面积比 `≥ 0.95`（三视向），不过的级不发布；存储 `≤ 2 ×` 唯一零件三角。证书不过的原型走 B2（≥ 128 px 展开零件）。B1 预期零件根 ~4.2 万，B2 ~34 万（三机位最大） |
| **C · 远景 impostor** | B 已提交；用户批准 Native Shading 合同扩展（impostor 写 VisibilityKey + 深度，确认命中才写深度） | 图集 ≤ 80 MB；< 128 px 的树切换；画质判据为对原树的覆盖能量与亮度比（沿用冻结 `0.95–1.05`），不满足则该原型保留粗层 |
| **D · 地被与地形交接** | A 已提交；确认地形材质消费者与源分布覆盖产品 | 接管半径 30 m（近处实体 ~4.6 万），退路 60 m（~18 万）；接管区地被几何工作为 0、不露裸地 |
| **E · 阴影缓存与整场景验收** | A–D 已提交 | VSM 静态页缓存与脏页预算（原修复 2）；全量密林 8 机位整帧 GPU `≤ 16.6 ms`、运动路径 `p95 ≤ 20 ms`，失效窗口有界 |

## 决策记录

| 日期 | 决定与理由 | 证据 |
| --- | --- | --- |
| 2026-11-27 | V0 可证否决后重选路线：瓶颈是实例数；采用实例层级 + 装配体分档 + impostor + 地被交接；地被保留作者摆放；远景 impostor 为主、体素备选 | [设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md) · [日志](vegetation-log.md) |
| 2026-11-27 | 推进纪律：每模块先按源码推算成本与上限，再实施；不再以实验探索方向 | 同上 |

## 待验证问题

- 树高下界估计会低估近档树数量；A 的成本卡用真实网格包围盒重算分档数（归 B 的进入条件）。
- 光视图组剔除粒度：光视图可见组通常多于主视图，快照并集上限需在 A 的成本卡给出。
