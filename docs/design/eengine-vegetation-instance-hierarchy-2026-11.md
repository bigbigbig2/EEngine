---
id: design/eengine-vegetation-instance-hierarchy-2026-11
state: current
verifies:
  files:
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/vegetation/AssemblyDag.cpp
---

# 植被设计：实例层级 + 树表示分档 + 地被交接

[工作线](../workstreams/vegetation.md) · [日志](../workstreams/vegetation-log.md) · [性能证据](../performance/vegetation.md) · [旧多尺度设计（历史）](../history/design/eengine-vegetation-multiscale-2026-11.md)

## 产品合同与决策

**问题**：高密度植被场景的帧成本随**作者实例数**线性增长，而不是随视野内实际需要的工作增长。Pine 全量密林 207 万个放置在主视图与光视图都会逐个处理，单帧 5–10 s，600 s 内不收敛。

**目标**：桌面 WebGPU（基准 RTX 2060 SUPER，1920×1080），Pine 全量密林 8 个标准机位整帧 GPU `≤ 16.6 ms`，运动路径 `p95 ≤ 20 ms`；画质以“同一生产 Renderer 下与原作者几何同画质”为准，远景不允许变稀疏。阈值与验收只在[工作线](../workstreams/vegetation.md)维护。

**非目标**：风、运行时生长、植被编辑、超大世界流式重建；不替换 Geometry / Native Shading / VSM / 时域 owner。

**选定路线（用户确认 2026-11-27）**：

1. **实例层级剔除**：实例按“组”发布（树 = 一棵作者树的全部零件槽；地被 = 空间相邻的一组），每个 View 先剔除组，只为通过的实例写帧快照和根种子。
2. **树表示分档**：近处展开零件（现有簇 LOD），中景用每个原型 Cook 出的**整株合并粗层**（一棵树一个根），远景用**八面体 impostor**。
3. **地被**：保留作者摆放，近处按组实体绘制，远处由地形材质读同源覆盖。
4. **阴影**：光视图走同一套组剔除与分档，粗一档；VSM 静态页缓存与脏页预算收尾。

**为什么不选别的**（均已按数据推算，非实测撞出）：

| 被否路线 | 否决依据 |
| --- | --- |
| 每种树合并成一个完整网格 | 树原型逻辑三角 6,134 万，唯一零件 259 万，展开后存储约 24 倍 |
| 单株离线减面（C50 类） | 生产簇 LOD 在 160–320 px 已选粗切割；实测 100% 接管只少 0.6% 三角，净收益为 0 |
| 几何简化做远景（tile 合并、加误差项） | 针叶是二值 MASK 碎片，简化必然丢覆盖；生产 SSE4 在 107–200 m 已丢 12–25% 覆盖，v8 误差项尝试无效 |
| 卡片簇（C1） | 针叶不透明面积只占投影 8–13%，阈值 MASK 二值化后卡片为空 |
| 体素远景 | 画质最好，但步进成本与实现量高一个量级；impostor 在 4,008 棵树规模足够，体素留作后备 |
| GPU 按密度现场生成地被 | 会改变作者摆放；用户选择保留原样 |

## 现役与目标边界

### 源数据事实（`forest-cook-source-v2/source-assembly.json`，推算脚本见日志）

| 类别 | 作者单位 | 引擎实例 | 说明 |
| --- | --- | --- | --- |
| 树（31 个原型） | 4,008 棵 | 1,190,538 个零件 | 高 > 8 m 的 585 棵占 762,981 个零件；单棵最多 2,138 个零件 |
| 地被 / 苔藓 / 其他 | 877,652 | 877,652 | 每个 128–560 三角 |
| 合计 | — | 2,068,190 | 场景约 210 m × 210 m |

### 现役路径（源码）

- **帧快照按全部作者实例执行**：`view_geometry_instances.ts` 对 `runtime.instanceCount` 个槽逐个读 `EEngineInstanceRecord`（176 B）、写 `EEngineFrameInstanceRecord`（`GPU_FRAME_INSTANCE_STRIDE` = 336 B）。207 万 × 516 B ≈ **1.07 GB/帧**；scope 为 `FrameInstanceTransforms/encode/compute-1`（`NativeScopeCatalog.ts`）。
- **根种子按全部实例静态生成**：`GeometryTraversalPlan.geometryTraversalPlan` 为每个已准入实例的每个资产根写一个种子，按 G1 的静态队列证书切批（`GeometryTraversalPlanPages`，每页 1,024 实例）。视锥/HZB 只在 GPU 节点上判（`select_nodes` → `selection_bounds_visible` / `selection_occluded`），被剔除的根仍算一次访问。
- **光视图共用主视图快照**：`ShadowGeometryWork.prepare` 以 `main.instances` 构造光视图执行，光视图投射者的快照来自主视图的同一个 buffer。
- **跨帧身份按实例槽**：`native_temporal_seed.ts` 用 `instance_slot`、`instance_lifetime_generation`、几何/材质槽签名做历史匹配；VisibilityKey 为 `实例槽 + 24b descriptor + 8b primitive`（`GpuVisibilityKeyAbi.ts`）。**结论：只要零件槽稳定，按需写快照不影响时域。**
- **按槽读快照的直接消费者**都从本帧 VisibilityKey 或本帧 cluster ref 取槽（`native_surface`、`opaque_directional_light`、`local_light_work`、`xegtao_temporal`、`CloudDemand`、`shadow_meshlet_bounds`、`vsm_*`）；`CloudDemand` 与 `select_nodes` 还校验 `generation`。**结论：只写“本帧被引用的槽”是安全的，前提是光视图引用的槽也被写。**
- **旧装配遗留**：`AssemblyDag.cpp` / `PART_REF` / `BuildCoarseClusterLodV5` 走旧 V5 植被段，不进现役 Release。模块 B 开工前比较“修复复用 vs 重写”，本设计不预设。

### 目标结构

```text
Cook：  树原型 = 零件表（现有实例行） + 整株合并粗层（簇 DAG） + impostor 图集
        放置  = 组表：树组（一棵树的零件槽区间 + 树根变换 + 世界 AABB）/ 地被组（Morton 256 个）
发布：  GpuScene 发布组表，与实例记录同代；零件槽保持稳定
帧内（每个 View，主 + 光）：
  1. 组剔除（视锥 / 光视图请求页）→ 可见组
  2. 树组选档（投影尺寸）：近 → 追加零件槽；中 → 追加整株粗层实例；远 → impostor
     地被组：近 → 追加实例槽；远 → 不追加（地形覆盖接管）
  3. 快照只写主 ∪ 光 的可见槽；根种子由 GPU 从可见槽生成，批次仍受 G1 静态证书约束
  4. 现有选择 / packet / VisibilityKey / NativeSurface / VSM 不变
```

| 责任 | 拥有 | 不拥有 |
| --- | --- | --- |
| Cook | 组划分、树零件区间、整株粗层与覆盖证书、impostor 图集；对输入内容寻址 | 每帧选档 |
| GpuScene 发布 | 组表与实例记录同代原子发布；增删改实例时同步组表 | View 剔除 |
| View 工作生成 | 组剔除、选档、可见槽压缩、根种子、间接参数 | 作者数据、着色 |
| Packet / Surface / VSM / 时域 | 不变 | — |

## 模块划分（按依赖，每个模块一次切换、集中验收）

| 模块 | 交付 | 推算收益（dense-forest 机位） | 依赖 |
| --- | --- | --- | --- |
| **A · 实例层级剔除** | 组表 + 组剔除 + 按需快照 + GPU 根种子；删除全实例快照 | 快照实例 207 万 → ~71 万（组 256 视锥剔除）；快照流量 1.07 GB → ~0.37 GB/帧（不含光视图并集） | G1（已闭合） |
| **B · 树分档：展开 / 整株粗层** | 树组按投影尺寸选“展开零件”或“整株粗层”；粗层 Cook 与覆盖证书 | 零件根 39 万 → 4.2 万（粗层合格）或 28 万（粗层不合格，退为展开） | A |
| **C · 远景 impostor** | 八面体 impostor Cook + 主/光视图消费 | 远树（< 128 px，约 860–1,200 棵）从零件/粗层换成每棵一个四边形，并保住覆盖 | B；需批准 Native Shading 合同扩展 |
| **D · 地被与地形交接** | 地被近处实体、远处地形覆盖 | 视野内地被 ~20 万 → ~4.6 万（30 m 内） | A；需确认地形材质消费者 |
| **E · 阴影缓存与整场景验收** | VSM 静态页缓存、脏页预算、过渡、8 机位 + 运动路径资格 | 失效风暴有界；整场景达标 | A–D |

只为 A 写完整施工卡；B–E 只定依赖、进入条件与预先算好的否决条件，进入前按实际代码再出一页成本卡。

## 预先推算（决定是否值得做，不靠实验撞）

全部为源数据 + 源码推算，脚本 `.local/tmp/{group-cull-estimate,band-estimate,tree-size-estimate}.py`（只读，不跑 GPU）。树高由零件原点估计，是**下界**，投影尺寸偏小、高档计数偏低。

### 组剔除（模块 A）

| 机位 | 视锥内实例（逐个） | 组 64 剔除后 | 组 256 剔除后 | 组 1024 剔除后 |
| --- | --- | --- | --- | --- |
| dense-forest | 546,767（26%） | 676,160 | 706,304 | 759,808 |
| terrain-far | 771,725（37%） | 952,704 | 995,328 | 1,069,056 |
| trunk-near | 404,654（20%） | 498,304 | 529,152 | 580,608 |
| canopy-up | 4,847 | 50,432 | 71,168 | 112,640 |

结论：组剔除单独能把逐帧实例工作降到 1/2–1/4，但**不够**，因为视野内本身就有 40–77 万个实例。真正的数量级收益来自 B（树零件）与 D（地被）。A 先做的理由：B、D 的“按需追加槽”与 A 是同一个压缩/种子机制，且 A 只做保守剔除，正确性可以用“与改前逐像素相同”严格判，没有画质判定风险。

### 树分档（模块 B / C）

dense-forest 视锥内 1,095 棵树、390,201 个零件，按树投影高度分档：

| 投影高度 | 树 | 零件 | 距离 |
| --- | --- | --- | --- |
| ≥ 512 px | 26 | 38,452 | 4–53 m |
| 256–512 | 66 | 94,041 | 15–110 m |
| 128–256 | 145 | 144,828 | 20–163 m |
| 64–128 | 150 | 59,631 | 36–163 m |
| < 64 | 708 | 53,249 | 10–170 m |

terrain-far / trunk-near 的同口径：≥ 512 px 零件 23,872 / 41,550；128–512 px 零件 312,089 / 199,988。

两条可选策略，均预先算好上界，**不需要实验去找方向**：

| 策略 | 展开零件 | 整株粗层实例 | impostor | 每帧零件根（三机位最大） |
| --- | --- | --- | --- | --- |
| B1：粗层通过覆盖证书 | ≥ 512 px | 128–512 px | < 128 px | ~4.2 万 |
| B2：粗层不通过，退为展开 | ≥ 128 px | — | < 128 px | ~34 万 |

- B2 是 B1 的确定退路：即使粗层画质不过，零件根也从 119 万降到 34 万以内，快照 ≤ 34 万 × 516 B ≈ 175 MB/帧。
- **粗层覆盖证书**（继承 G2 诊断）：粗层每一级相对 lod0 的累计投影面积比 `≥ 0.95`（三视向），不过的级不发布；发布不出任何合格级 → 该原型走 B2。这把“简化丢覆盖”从运行时风险变成 Cook 期可判的事实。
- **粗层存储上限**：每原型从零件的粗级开始合并，总量 `≤ 2 ×` 现有唯一零件三角（≤ 520 万）；超出则从更粗一级开始合并，仍超出则该原型走 B2。
- impostor 图集预算：约 15 个大树原型 × 8×8 视角 × 128² × 3 B/px（BC 压缩的 albedo+alpha / 法线 / 深度）× 1.33（mip）≈ 63 MB，小原型 64² 约 16 MB，合计约 80 MB；依赖 `texture-compression-bc`，不支持时按 96² 降档并计入内存账。

### 地被（模块 D）

dense-forest 视锥内地被按距离：0–15 m 13,333，15–30 m 32,935，30–60 m 134,720，60–100 m 14,890，>100 m 0。地形接管半径 30 m → 近处实体约 4.6 万；60 m → 约 18 万。半径按地形覆盖画质另判，退路是 60 m。

### 预期总账（推算，未实测）

| 项 | 现状 | A | A+B1+C+D |
| --- | --- | --- | --- |
| 每帧快照实例 | 2,068,190 | ~71 万 | ~9 万（零件 4.2 万 + 地被 4.6 万 + 树/粗层 ~0.2 万） |
| 快照流量 | 1.07 GB | ~0.37 GB | ~46 MB |
| 主视图根访问 | ≥ 207 万 | ~71 万 | ~9 万 |

## 模块 A 的端到端闭环

**producer → product → consumers**：

1. **Cook / 加载**：组表在加载期由已认证 Release 的实例行生成，不改 V7 格式。树组 = 同一作者根（`placement-identities` 的 prototype + ordinal）的连续零件槽；地被组 = 按 XZ Morton 序每 256 个实例一组。每组记录 `slot 区间、世界 AABB（由实例 AABB 保守合并）、角色标志并集`。无作者根信息的普通场景按 Morton 分组，同一机制。
2. **GpuScene 发布**：组表与实例记录同一次提交可见；`append / patch / remove / reconcile` 只重算受影响组；槽号不因分组改变（时域与 VisibilityKey 不受影响）。
3. **每 View 组剔除**（compute，每组一线程）：主视图用视锥；光视图用 `hierarchy_shadow_requested`（与节点级同一函数）。通过的组把槽区间写入该 View 的可见槽列表（原子追加，容量 = 实例总数，溢出不可能）。
4. **快照**：对主 ∪ 光的可见槽各执行一次现有快照内核（间接派发），同一槽本帧只写一次（位图去重）。未写的槽保持旧值，但本帧不会被任何种子或 VisibilityKey 引用。
5. **根种子**：CPU 仍按 G1 静态证书把实例按组序切批（批内实例集合不变，证书仍成立）；GPU 在每批开头只为该批中的可见槽生成种子。被剔除的批成为空批，只付固定的 begin/finish 派发。
6. **消费者**：`select_nodes` 起点之后全部不变。

**删除**：全实例快照派发；CPU 种子上传改为每批的槽区间描述（种子内容由 GPU 生成）。不留开关或双路径。

**失败与恢复**：组表缺失或代不匹配视为发布错误，帧不提交该世界；设备丢失按现有 owner 重建；实例增删期间旧组表随旧代退役。

## 成本与能力

- 新增常驻：组表 ~0.75 万（Pine）组 × 48 B；每 View 可见槽列表 4 B × 实例数（Pine 8.3 MB/View）与去重位图 0.26 MB。
- 新增每帧：组剔除一次派发（0.75 万线程），快照与种子生成各一次间接派发。
- 删除每帧：207 万 × 516 B 快照流量中被剔除的部分；被剔除根的节点访问。
- 能力：只用 storage buffer、原子加、间接派发；不需要 subgroup、64 位原子、bindless。
- 盈亏：设 `p` 为被组剔除的实例比例，净省字节 ≈ `p × N × 516 − 组表与列表读写（< 10 MB）`；Pine 8 机位 `p ≈ 0.5–0.75`，净省约 0.5–0.8 GB/帧；`p = 0`（全视野可见）时额外付 < 10 MB，可接受。

## 整卡的最小充分证据（模块 A）

- **正确性**：剔除是保守的，不改任何选择逻辑，所以 VisibilityKey、深度和 VSM 可见度应与改前一致。判定口径为“与改前的差异不超过改前 A/A 的差异”，覆盖 8 标准机位、画外投射者、运动轨迹和实例增删。这是唯一的画质证据，不需要同画质判定器。
- **工作量**：快照实例数、主/光视图根访问与预先推算一致（±15%），不一致先查推算再查实现。
- **性能**：`FrameInstanceTransforms` scope 与整帧 GPU 中位/p95，3 轮交错，改后不回归；dense 裁剪档的快照 scope 降幅与 `p` 一致。
- **生命周期**：实例 append/remove/patch、设备丢失、View 退出后组表与列表正确退役。

## 来源

- [meshoptimizer `9e1f07b1`](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)（MIT）：整株粗层继续用 `clodBuild`，账本见[几何来源](../porting/geometry.md)。
- [SmartImposter `fe2ac7cc`](https://github.com/SamG-Coder/SmartImposter/tree/fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d)（MIT）：模块 C 的选帧、覆盖率加权 mip 候选；不移植光追执行模型。见[渲染来源](../porting/renderer.md)。
- 架构参考（只读公开资料，不拷代码）：[Nanite Foliage](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage)（装配体、实例层级、远景保覆盖）；Horizon Zero Dawn / Ghost of Tsushima 的地被分组与地形交接；[Bruneton/Neyret](https://diglib.eg.org/items/9de7c594-877a-4d97-a2e0-bcab5acb10bf)（远林与地形交接）。
