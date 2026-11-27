---
id: design/eengine-vegetation-instance-hierarchy-2026-11
state: current
verifies:
  files:
    - engine/tools/compile-asset-release.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/vsm/vsm_geometry.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/features/VisibilityFeature.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/vsm/VsmReceiverDemandPass.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/gi/GiCardCapture.ts
    - engine/tools/asset-core/include/eengine_asset/AssemblyCook.h
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/vegetation/AssemblyDag.cpp
    - engine/tools/offline-instance-spool.mjs
    - engine/tools/compose-asset-releases.mjs
    - engine/src/assets/InstanceProduct.ts
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/GeometryAbiV5.ts
    - engine/src/assets/geometry-product/VegetationSections.ts
    - engine/src/gpu/InstanceSlotTable.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/vsm/VsmGeneration.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/shaders/hierarchy_lod.ts
    - engine/src/shaders/shadow_tile_domain.ts
    - engine/src/shaders/vsm/vsm_depth_bounds.ts
    - engine/src/shaders/vsm/vsm_caster_invalidation.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/shaders/xegtao/xegtao_temporal.ts
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - tools/pine-forest-pipeline/derive-vegetation-manifest.mjs
---

# 植被设计：实例组层级 + 树分档 + 地被交接

[工作线](../workstreams/vegetation.md) · [日志](../workstreams/vegetation-log.md) · [性能证据](../performance/vegetation.md)

数字分三类标注：

- **源码**：写成 `文件:行`。
- **推算**：脚本在 `.local/validation/vegetation-redesign-20261127/`（模块 B 在 `.local/validation/vegetation-b-design-20261127/`），只读源放置数据和现有 Release，没有跑 GPU。
- **实测**：链接到性能页。

没有依据的毫秒数不写。带宽换算只作下界。

本文的写法是"全局写清，下一模块写透"：

- **模块 A**：写到数据结构、owner、每帧数据流、全部直接消费者、FrameGraph 版本、失败处理、成本、证据和删除项。
- **模块 B**：按同样的深度写到可审批（§5）。依赖 A 的地方标"依赖 A 4.x"，对 A 的额外要求列为"对 A 的新增需求"，不改 A 的设计；需要批准的 schema / 契约项集中在 5.12。
- **模块 C–E**：只写到"源码依据 + 明确缺口"。缺口在进入该模块前补齐，本文不猜。

## 1. 产品合同

| 项 | 内容 |
| --- | --- |
| 设备 | RTX 2060 SUPER（8 GB，448 GB/s），1920×1080，SSE 4，VSM 开 |
| 场景 | Pine 全量 2,068,190 个放置：树零件 1,190,538 个（4,008 棵），地被 877,652 个；范围约 210 m × 210 m；地形是普通网格 `terrain_main` |
| 目标 | 8 个标准机位稳态整帧 GPU `≤ 16.6 ms`；运动路径 `p95 ≤ 20 ms`；VSM 失效窗口有界 |
| 画质 | 与作者几何同画质；远景不变稀疏（判定器 v2，能量/亮度在 `0.95–1.05`） |
| 硬约束 | 只有一条生产路径；VisibilityKey / NativeSurface / VSM / 时域的 owner 不替换；不做本帧读回；不留 A/B 桥 |
| 非目标 | 风、生长、编辑、流式世界重建 |
| 参照 | 12k 裁剪林整帧中位 7.77 ms，p95 8.1–9.0 ms（[性能页](../performance/vegetation.md)） |

## 2. 现役每帧实例链路（逐行核对过源码）

这一节只写会影响设计决定的事实。

### 2.1 实例行、序号与物理槽

**Cook 阶段**

- 放置 × 原型展开成行，按 `cell(64 m) / model` 分组，每 4,096 行一个 `EINS0001` 块（`compile-asset-release.mjs:420-441`）。块内行序就是源放置序。
- 场景、cell、model 的 schema 都做严格校验，没有通用的可选段机制。唯一的先例是 `meshSdf?`（`compile-asset-release.mjs:237`）。
- 作者树身份显式地只存在于 Cook 侧的源数据 `placement-identities.u32.bin`（`assemble-forest-source.mjs:149-161,218-221`）。Release 里只有隐式痕迹：块内行序是源放置序，`id = instanceIndex++`（`compile-asset-release.mjs:437-440`）；没有"树 → 零件"字段（5.3）。

**Loader 阶段**

- 每块建一个 `InstanceSet(model, {maxInstances: 4096})`，用 `addMany(matrices, flags)` 填入。`ids`、`runtimeIds` 是与之平行的数组（`loadAssetRelease.ts:1116-1120`）。
- 建好后 `scene.add(...sets)`（`:1137`）。
- 存在 `deactivateCellBlocks`（`:1170`），但生产路径没有调用者，只有 `offline-publication-concurrency.test.mjs:162-163` 调用。现役只有分批激活和整体 detach，**没有流式退役**（5.3、5.8）。

**ScenePublication：把所有 set 合成一个全局行数组**

- placement 的 key 是 `${prefix}:${id}`（`ScenePublication.ts:991`）。
- `append` 把新行**追加到数组尾部**（`:1483-1492`）。
- `remove` 是**交换删除**：用尾部那一行覆盖被删的位置，然后 `pop`（`:1466-1481`）。
- 行号就是 GPU domain 的序号。`count = rows.length`（`:1673`）。
- 没有就绪的行会带上 `GeometryPending` 标志（`:1715`）。
- 实例包围盒取自资产记录：包围球在偏移 32，min/max 在 48/60（`:1723-1734`）。

**GpuScene**

- 一个 World 只有一个实例 domain（`GpuRenderWorld.ts:442`）。
- `reconcile` 的注释写明 "Surviving physical identities never move"（`GpuScene.ts:630-632`）：**物理槽号稳定，序号不稳定。**
- `remove` 同样是交换删除：把尾部记录 `copyWithin` 到被删位置，然后散写 `activeSlots`（`:1466-1492`）。
- `remove` 用 candidate 事务：先建 `candidateDomain`（`:1501-1506`），在 `submitted` 时提交，在 `aborted` 时恢复（`:1507-1544`）。
- 物理槽从空闲表或 `highWater` 取，**不保证连续**。

**遍历输入**

- `geometryTraversalMembers` 按序号产出 `{instance: physicalSlots[i], ordinal: i}`，并跳过 `GeometryPending` 的行（`GpuScene.ts:1729-1746`）。
- `#planInputs` 保持这个顺序（`ViewGeometryExecution.ts:407-430`）。

> **结论：序号既不是空间序，也不稳定**（流式退役会交换删除，再次激活会追加到尾部）。唯一稳定的实例身份是**物理槽号**。凡是"按序号区间分组"的方案都不成立。

### 2.2 主视图：三处与实例总数成正比的工作

一次 `PackedVisibilityPass` 节点里依次做 `begin` 和 `encode`。

1. **快照**
   - 内核本来就是按槽列表写：`slot = slots[at]`（`at < settings.x`），读 `source[slot]`（176 B），写 `records[slot]`（336 B），并盖上 `settings.y = generation`（`view_geometry_instances.ts:18-34`）。
   - 写入的 `object_to_clip = camera.view_projection_matrix * model`，所以**快照与绑定的相机有关**。
   - 现役情况：绑定的是 `activeSlots`，`settings.x = instanceCount`，只有 owner 派发 `ceil(N/64)`，scope 245（`ViewGeometryExecution.ts:1166-1172、1225-1232`）。
   - 缓冲大小是 `highWater × 336 B`（`:477-482`）。Pine 全量下 **≥ 695 MB**，所以不可能再为光视图单独开一份快照。
   - 每帧流量：2,068,190 × 512 B ≈ 1.06 GB，按峰值带宽下界约 2.4 ms。
2. **根种子**
   - CPU 为每个准入实例的每个根写一个 16 B 种子，按序号排列（`GeometryTraversalPlan.ts:339-372`）。
   - 当 node wave、group 队列或 ref 上界任一将溢出时，关闭当前批（`:355-357`）。
   - 页按**计划输入的下标**切，每页 1,024 个（`GeometryTraversalPlanPages.ts:46-49`，`ViewGeometryExecution.ts:66`）。因为计划输入跳过了 Pending 行，**页边界和序号对不齐**。
   - 相邻页的批在三个上界都容得下时合并（`GeometryTraversalPlanPages.ts:107-126`）。
   - 种子只在发布或 role 标志变化时重建（`ViewGeometryExecution.ts:628-739`，失效入口 `:656、664`）。
3. **wave 0 与每批固定成本**
   - 每批有 512 B 设置（`:1197-1222`）。
   - `selectBatches` 每批的派发是：`selection[0]` 1 次、`maxDepth × (selection[1] 间接 + selection[2])`、`selection[4]`、`selection[3]` 间接、`selection[5]`。**每批共 4 + 2·maxDepth 个派发**（`:1349-1377`）。
   - `begin_packet_selection` 的计数来自 CPU 写的 `selection.batch.y`（`view_geometry_selection.ts:180`）；恢复路径改用 rejected 列表（`:181`）。
   - `select_nodes` 每个种子一个线程，读 336 B 帧记录 + 资产元数据 + 根节点（`:210-228`）。
   - 主视图的 `consume` 每批还要付一次 packet 和一个全屏 render pass（`:1259-1301`）。

**关键安全事实**

- `select_nodes` 要求 `instance.generation == selection.frame.x`，并检查 required/excluded 标志（`view_geometry_selection.ts:227-228`）。本帧没写快照的槽，种子会被拒。
- 读快照的着色器一共 14 个，都经 Key 或 cluster ref 解出的 `instance_slot` 取记录。
- 其中多数还会再复核 generation：`local_light_work.ts:45`、`xegtao_temporal.ts:63`、`native_execution_bins.ts:73`、`render_debug_view.ts:404`、`native_surface.ts:1118、1162、1359`。

所以，只为部分槽写快照不会让下游读到旧数据。

### 2.3 `object_to_clip` 的真实消费者

| 消费者 | 用途 |
| --- | --- |
| `view_geometry_packet.ts:251` | packet 微剔除 |
| `native_packet_visibility.ts:34-41` | 主光栅顶点 |
| `native_surface_frontend.ts:43-44` | 重心系数 |
| `surface_geometry_completion.ts:53` | Surface 补全 |
| `view_geometry_selection.ts:122` | 当前帧 HZB 遮挡（仅在 `batch.w ≠ 0` 的恢复路径） |

光视图 execution 不使用这个量：

- 它不做光栅：`encode` 遇到 `!raster` 直接抛错（`ViewGeometryExecution.ts:1257-1258`）。
- 它的 `previousHzb = null`（`ShadowGeometryWork.ts:150`）。
- VSM 着色器只用 `current_object_to_world`（`vsm_geometry.ts:25`）。

### 2.4 `selectBatches` 的全部调用者

| 调用点 | View / role | 快照来源 |
| --- | --- | --- |
| `ViewGeometryExecution.ts:1260`（`encode`） | 主视图不透明 | 自有 |
| `FrameProgramLowering.ts:821` → `encodePackets`（`:1386-1412`） | 主视图透明（前向） | 共享主视图（`:605-617`） |
| `VsmReceiverDemandPass.ts:593` | 透明接收者的阴影需求 | 共享主视图 |
| `LocalLightWorkGenerator.ts:699` | 透明接收者的局部光 | 共享主视图 |
| `VsmAtlasRasterPass.ts:272` | 光视图 | 共享主视图（`ShadowGeometryWork.ts:94-104`） |
| `encodeCapturePackets`（`:1106-1112`） | GI 卡片捕获 | **自有**（`GiCardCapture.ts:278-287`，role 为 `capture`） |

透明 execution 一帧内可能被调用三次。它的同帧缓存只在 `#directRefs` 时命中（`:1336-1345`）。

### 2.5 光视图：共享主视图快照，排在主视图之后

- 光视图 execution 构造时传入的是主视图的 camera buffer 和 `main.instances`（`VisibilityFeature.ts:102`，`ShadowGeometryWork.ts:94-104`）。它沿用主视图的 generation（`:135-137`）。
- 帧序（`FrameProgramLowering.ts:324-579`）依次是：
  1. 主视图 visibility
  2. VSM invalidation
  3. depth bounds
  4. receiver demand（需要主视图深度/Key）
  5. allocate pages
  6. 光视图选择：`dirty.encode` 先建本帧选中页的金字塔，再 `begin`（`ShadowGeometryWork.ts:139-154`）
  7. atlas raster
- 光视图判定节点时调 `hierarchy_shadow_requested`（`view_geometry_selection.ts:85`）。稳态没有选中页时，每个实例的根仍被访问一次再拒掉。12k 实测 `shadow.visitedNodesMedian = 12,015`，等于实例数。

**由此推出**：主视图写快照时，还不知道光视图要哪些页。如果主视图只写自己可见的槽，光视图需要的画外投射者会因为 generation 不匹配被拒。所以光视图必须在自己的节点里**补写**这些槽，而且要用主视图的相机写（因为快照内容依赖相机）。

### 2.6 FrameGraph 版本规则与 `frameInstances` 的读者

- 规则：新版本的写者，必须依赖上一版本的所有读者（`FrameGraph.ts:1117-1125`）。
- `frameInstances` 是导入资源（`FrameProgramLowering.ts:2078-2082`）。光视图节点现在只读它，并原样返回（`VisibilityFeature.ts:136-153`）。

读者清单：

| 读者 | 位置 | 是否依赖 VSM |
| --- | --- | --- |
| NativeExecutionTiles | `FrameProgramLowering.ts:256` | 否（visibility 阶段） |
| receiver demand 的 executionTiles 依赖 | `:442` | 否 |
| 光视图节点本身 | `:557` | — |
| atlas raster | `:604`（已经用 `shadow.frameInstances`） | 是 |
| 透明接收者资源 `transparentGeometryResources[1]` | `:270` | 由使用者决定（见 A-Q5） |
| 读 `vsmSamplingConstants` 的节点 | `:859` | 是（`:850`） |
| XeGTAO temporal | `:918` | 待核对 |
| 读 `vsmAtlasDepth` 的 producer | `:1281-1282` | 是 |
| native | `:1337` | 待核对 |
| `:1716` 处的节点 | `:1716` | 待核对 |

### 2.7 其他与实例数成正比、A 不动的 pass

| pass | 何时运行 | 读什么 | 依据 |
| --- | --- | --- | --- |
| VSM complete caster bounds | 只在 `rebuildDepth` 或 spatial key 变化时 | **源**实例记录 | `VsmDepthBoundsPass`，按 `activeSlots` 做 `ceil(N/64)` |
| VSM spatial coverage | 同上 | 源实例记录 | 同上 |

这些是失效期成本，归模块 E。

## 3. 目标结构

```text
GpuScene：按物理槽建空间组索引（组表 + 组成员 + CPU 侧槽→组），跟随 mutation 事务     [A]
每 View（主 / 光 / GI 捕获；透明共享主视图）：
  组剔除 → 组内逐实例剔除 → 本 View 的槽位图 + 待写槽列表                              [A]
  按列表写快照（光视图只补写主视图没写的槽，用主相机）                                [A]
  selectBatches 内按槽位图过滤种子 → 现有 select_nodes                                [A]
FrameGraph：光视图写 frameInstances 新版本，依赖 VSM 的读者改读新版本                 [A]
树分档（每帧一次，主相机距离 err_px + 滞回）：写树状态表，树根行 ↔ 零件行互斥        [B]
  A 的组内逐实例剔除按 槽→树 读树状态；全部 View 读同一份，不按 View 各自选档          [B]
  切档树写 VSM damage 输入                                                          [B]
远树 → impostor；地被 → 近处实例、远处交给地形                                     [C][D]
VSM：现有页缓存 + 脏页预算；A 之后剩下的批固定成本与失效期全量读                      [E]
```

## 4. 模块 A：实例组层级剔除（写透）

### 4.1 目标与不变量

**目标**：每个 View 的实例工作（快照、wave 0 线程）只随本 View 的可见实例增长。

**等价不变量**：被 A 新剔除的实例，在现役路径里也必然在 wave 0 被拒。

- 前提是：实例包围体包含它所有根节点的包围体（A-Q6）。
- 剔除判定和 `selection_bounds_visible` 用同一组函数和同样的 guard（`view_geometry_selection.ts:77-94`）。主视图用视锥平面；正交视图另加 `hierarchy_shadow_requested`。

**判据**：

- 现役的 wave 追加用原子操作，本身就有顺序不确定性。所以改前改后 Key、深度、VSM 的差异只要求**不超过改前的 A/A 差异**，而不是逐像素一致。
- 截断与状态计数必须为 0。

A 不改 LOD、批划分和 G1 证书，也不改 Release 格式和 Loader。

### 4.2 组：按物理槽建立的空间索引（GpuScene 持有）

**为什么不用序号区间**：见 2.1 的结论——序号会因交换删除和尾部追加而变化。组必须用物理槽建，并作为 GpuScene 的派生索引，跟随它的 mutation 事务。

**分组规则**

- 键 = `(floor(世界中心.xz / 64 m), geometry_record_index)`。
- 同一个键内，按世界 XZ 量化 0.25 m 的 Morton 码排序，每 64 个切成一组。
- 世界中心由 CPU 列（变换 × 包围球中心）算出。这些列在 GpuScene 的 domain bytes 里已经有了（`GpuScene.ts:1751-1756`）。

**推算**：脚本 `group-cull-block-*.py` 用的键是 `(64 m cell, mesh)`，与 `(cell, geometry)` 近似。结果是 33,240 组；树零件与地被不混组；组水平尺寸中位 10.8 m、p90 27.3 m。

| 机位 | 视锥内实例（逐实例） | 组粒度：组内 Morton | 组粒度：源序不排序 | 全局 Morton（对照） |
| --- | --- | --- | --- | --- |
| dense-forest | 546,767 | 696,791 | 933,093 | 676,160 |
| terrain-far | 771,725 | 968,037 | 1,258,487 | — |
| canopy-up | 4,847 | 62,203 | 378,321 | — |
| trunk-near | 404,654 | 530,377 | 767,636 | — |
| dense-pan | 569,876 | 707,405 | 932,537 | — |

结论：

- 组内排序是必须的（canopy-up 不排序是 37.8 万，排序后是 6.2 万）。
- 加上键约束只比全局 Morton 差 3%。
- 组大小为 256 时，dense-forest 是 79.7 万，所以取 64。

**数据结构**

| 名称 | 位置 | 布局 | 尺寸（Pine） |
| --- | --- | --- | --- |
| 组表 | GPU，storage | 32 B/组：`min.xyz, memberBase, max.xyz, count(低 7 位) \| flagsUnion(高位)` | 33,240 × 32 B ≈ 1.06 MB |
| 组成员 | GPU，storage | 固定步长 64 × u32 物理槽 | 33,240 × 256 B ≈ 8.5 MB |
| 槽→组 | CPU，`Uint32Array(highWater)` | 增量维护和 patch 标脏用，不上传 | 8.3 MB |
| 键→组 id 列表 | CPU，`Map` | 局部重建用 | 小 |
| 组 id 空闲表 | CPU | 组 id 回收 | 小 |

- `flagsUnion` 是组内 `CastsShadow / Transparent / Active` 等标志的并集。光视图用它整组跳过不投影的组。
- 成员采用固定步长，所以组的增删不需要重排其他组。

**生产与增量**

- **结构变更**：包括 `instantiate / append / reconcile / remove / release`。受影响的键 = 被触及序号在变更前后所在的键。只重建这些键下的组，组 id 从空闲表取或还回去。用现有的散写 helper 上传脏组的头部和成员（同 `GpuScene.ts:1486-1500` 的写法）。不做全表重建（见 `engine/src/gpu/AGENTS.md`："单对象变化不得退化为全量 rebuild"）。
- **组 AABB**：由一个 GPU compute 计算，每个脏组一个线程，循环 ≤ 64 个成员。读源记录的包围盒和当前变换，做保守变换，与 `selection_bounds_visible` 同口径。Pine 加载时跑一次，读约 2.07M × 96 B ≈ 0.2 GB。
- **字段变更**（`patch` 改变换）：用槽→组把相关组标脏，只重算 AABB。
- **事务**：索引的修改随 GpuScene 的 candidate 走。在 `submitted` 时提交，在 `aborted` 时恢复（同 `GpuScene.ts:1507-1544` 的写法）。组表和 `activeSlots` 在同一次提交里可见。
- **设备丢失**：从 CPU 列重建（同 `recoveryInstances` 的路径，`GpuScene.ts:1759`），不读回。
- **启动成本**：CPU 对 207 万个实例算键和排序，耗时未知，归在 A-Q7 里实测。如果超过启动预算，就按 cell 分片，跟随 Loader 的分批激活逐步建。

### 4.3 每个 View 的可见槽产品

每个快照 owner（主视图、GI 捕获）各有一份，光视图单独有一份。透明 role 共享主视图的那份（因为它也共享快照）。

| 产品 | 布局 | 尺寸（Pine） | 寿命 |
| --- | --- | --- | --- |
| 槽位图 | `ceil(highWater/32)` × u32 | 259 KB | 每帧 `clearBuffer` |
| 待写槽列表 | u32 × highWater + 计数 + 间接参数 | 8.3 MB | 每帧重写 |
| 可见组列表 | u32 × 组数 + 计数 | 133 KB | 每帧重写 |

**主视图**：在 `begin` 内、原快照派发的位置。

1. **组剔除**（33,240 个线程）：组 AABB 对视锥平面，追加到可见组列表。不按透明标志过滤。
2. **逐实例剔除**（间接派发，每个可见组一个 64 线程工作组）：
   - 读成员槽，再读该槽源记录的包围盒和当前变换，用同一函数判定。
   - 通过的槽：在槽位图里 `atomicOr` 置位，并追加到待写槽列表。
3. **快照**：见 4.4。

**光视图**：在 `ShadowGeometryWork.encode` 里 `dirty.encode` 之后、`execution.begin` 之前。

1. **组剔除**：组 AABB 转成世界球，调 `hierarchy_shadow_requested`。并要求 `flagsUnion` 含 `CastsShadow`，与光视图的 `requiredFlags` 同义（`ShadowGeometryWork.ts:151`）。
2. **逐实例剔除**：用同一函数，通过的槽写入**光视图的槽位图**。
3. **补写列表**：只把"光视图位图为 1 且主视图位图为 0"的槽追加进去。判断读的是主视图位图，不读帧记录的 generation，因为位图更便宜，也确定。

**GI 捕获**：role `capture`，自有快照。用同一套剔除，平面取捕获包围盒的 6 个面（`GiCardCapture.ts:192-202`）。不留全量退路。

### 4.4 快照：间接派发与光视图补写

- **内核**：语义不变。`settings.x` 改为读待写槽列表的计数。派发改成间接：先用一个单线程 pass 按计数算出二维网格（与 `ViewGeometryExecution.ts:1229-1231` 的二维拆分一致）。
- **光视图补写**：用同一条管线，绑定**主视图的 camera buffer**，写入的 generation 等于主视图本帧的 generation。这样写出的记录和主视图写的完全一致。
  - 光视图 execution 本来就持有主视图的 camera buffer（`VisibilityFeature.ts:102` → `ShadowGeometryWork.ts:94-98`）。卡内要加断言：两者是同一个 buffer。
- **为什么不给光视图单独一份快照**：每份 ≥ 695 MB（2.2），显存承受不了。

### 4.5 种子过滤：在 `selectBatches` 内按槽位图过滤

**为什么不按组区间拷贝**：一个组的种子在种子数组里不连续——组按物理槽空间聚类，而种子按序号排列；而且页边界与序号也对不齐（2.2）。

**做法**

- 每批在 `selection[0]` 之前加一个过滤 pass，线程数 = `batch.count`（CPU 已知，直接派发）。
- 每个线程读一个种子，检查 `seed.x` 在本 View 槽位图里的位。为 1 的种子写进**过滤区**，并对本批计数原子加。
- 过滤区是一段临时区，容量 = 最大批的种子数，所有批复用。复用成立的依据是：每个消费者处理完一批，才会进入下一批的选择（`ViewGeometryExecution.ts:1324-1326`）。
- 选择改读过滤区：本批 settings 的 `batch.x` 指向过滤区起点；`begin_packet_selection` 的计数从 `selection.batch.y` 改为读过滤计数（`view_geometry_selection.ts:180`）。
- 恢复路径（`batch.w ≠ 0`）不变，仍读 rejected 列表（`:181`）。
- 过滤放在 `selectBatches` 里面，所以 2.4 表里六个调用者全部继承。
- **精度**：wave 0 线程数 = 本 View 可见实例的根数（实例粒度），不再有"组内被剔除、后来又被 generation 拒掉"的浪费。
- **顺序**：过滤用工作组内前缀和 + 原子基址。批内的顺序在不同工作组之间不确定，与现役 wave 追加属于同一类，判据按 A/A。

**成本**：每次调用读 S × 16 B，其中 S = 该 role 的种子总数（A-Q1 一并统计）。透明 role 一帧最多调三次。

### 4.6 FrameGraph：光视图写 `frameInstances` 新版本

- 光视图节点把 `frameInstances` 从读改为写（`VisibilityFeature.ts:138、151` 改成 `pass.write` 并返回新句柄 v2）。

**为什么必须改读者**：按 2.6 的规则，v2 的写者（光视图）必须依赖 v1 的所有读者。如果 NativeSurface 还读 v1，就会形成环：光视图 → 图集 → NativeSurface → 光视图。

**改线规则**：一个读者能继续读 v1，当且仅当它**不传递依赖**光视图节点。其余全部改读 v2。

| 读者 | 读的版本 | 依据 |
| --- | --- | --- |
| NativeExecutionTiles（`FrameProgramLowering.ts:256`） | v1 | visibility 阶段，是 receiver demand 的输入 |
| receiver demand 的 executionTiles 依赖（`:442`） | v1 | 早于 allocation |
| atlas raster（`:604`） | v2 | 已经读 `shadow.frameInstances` |
| `:859` 节点 | v2 | 读 `vsmSamplingConstants`（`:850`） |
| `:1281` producer | v2 | 读 `vsmAtlasDepth`（`:1282`） |
| `:270` 透明接收者资源、`:918` XeGTAO temporal、`:1337` native、`:1716` | 待定 | A-Q5：逐个确认依赖 |

- `transparentGeometryResources` 如果同时被 receiver demand（早于光视图）和 `:861` 节点（晚于光视图）使用，就要拆成两份数组，分别带 v1 和 v2。
- VSM 关闭时没有光视图节点，所有读者读 v1。lowering 用一个变量 `frameInstancesAfterShadow` 统一切换。
- **验证**：FrameGraph 编译要覆盖 {VSM 开/关} × {透明 开/关} × {AO 档位}。卡内要确认 FrameGraph 有环检测；如果没有，加一个图编译单测，漏改时直接报错。

### 4.7 A 消不掉的固定成本（开工前先算清）

- 被整批剔除的批仍要付 4 + 2·maxDepth 个派发，外加 1 个过滤 pass。
- 主视图每批还要付 packet 和一个全屏 render pass（load/store Key 8 B + 深度 4 B，1080p 约 25 MB 读 + 25 MB 写）。

**A-Q1**：全量 Pine 各 role 的批数、maxDepth 分布和种子总数 S，现在都不知道。纯 CPU 就能算：对全量 Release 跑一次 `geometryTraversalPlan` 加分页合并，不需要 GPU。判定：

- 批数 × 每批固定成本 ≤ 1 ms：按本节方案做。
- 超过 1 ms：要同卡加入"计数为 0 的批零成本"的手段。间接派发参数清零可以让 compute 为空，但 render pass 的 load/store 仍在；由 CPU 跳过需要读回，违反硬约束。这会改卡的范围，按停问处理。

**A-Q3**：光视图稳态下，A 能让 wave 0 线程归零，但过滤 pass（S × 16 B）和批派发仍在。要彻底去掉，需要光视图由 GPU 生成种子、不走 CPU 批。这是架构决策，由 A-Q1 的结果决定要不要做。

### 4.8 失败与边界

| 情况 | 处理 |
| --- | --- |
| 待写槽列表溢出 | 容量 = `highWater`，不会溢出；随 `highWater` 增长重分配 |
| 交换删除 / 尾部追加 | 组按物理槽建，序号变化不影响组；只重建受影响键的组 |
| mutation 中止 | 索引随 candidate 恢复（4.2 事务） |
| 组表与 `activeSlots` 代不一致 | 本帧发布错误，不静默退回全量 |
| `GeometryPending` 行 | 不进种子（`GpuScene.ts:1742`）；组照常包含它，逐实例剔除按当前标志过滤 |
| 动态实例（patch 变换） | 用槽→组标脏，重算 AABB；Pine 全静态，此路径用单测覆盖 |
| 运动向量 / 时域 | 时域按 `instance_slot + lifetime generation + 签名` 匹配；运动只用实例的 `previous_from_current`；槽号不变 |
| 帧中止 | 沿用现有的 `aborted` 清理（`ViewGeometryExecution.ts:1238-1245`）；位图和列表每帧重写，无跨帧状态 |
| 实例包围体没包住根节点 | 剔除会漏几何。A-Q6 在种子构建时做 CPU 断言，不过就报错 |

### 4.9 删除

- 全实例快照派发：`ViewGeometryExecution.ts:1225-1232` 的 `ceil(N/64)` 版本。
- `begin_packet_selection` 对 `selection.batch.y` 的依赖。
- 光视图节点对 `frameInstances` 的只读声明。
- `activeSlots` 保留：VSM depth bounds 和 coverage 仍用它遍历源记录，GpuScene 的删除也维护它。
- 不改 Loader，不改 Release。不留开关。

### 4.10 成本推算（dense-forest）

| 项 | 现状 | A 之后 | 依据 |
| --- | --- | --- | --- |
| 主视图快照实例 | 2,068,190 | 546,767 | `instance-cull-split.py` |
| 主视图逐实例测试 | — | 696,791（组粒度） | `group-cull-block-split.py` |
| 主视图 wave 0 线程 | 2,068,190 × 根数 | 546,767 × 根数 | 4.5 |
| 主视图快照相关流量 | 1.06 GB | 组表 1 MB + 测试 69.7 万 × ~96 B ≈ 67 MB + 快照 54.7 万 × 512 B ≈ 280 MB + 过滤 S × 16 B（S ≥ 207 万时 ≥ 33 MB）≈ **0.38 GB** | 源码字节数 × 推算计数 |
| 光视图稳态（无选中页） | 207 万次根访问 | 组剔除 33,240 个线程；0 实例、0 次 wave 0；**过滤 ≥ 33 MB 和批派发仍在** | 2.5 + 4.7 |
| 光视图失效期 | 全部 | 选中页覆盖的组 + 补写画外投射者 | 依赖页分布，A 不承诺，归 E |
| 新增常驻显存 | — | 组表 1.06 MB + 组成员 8.5 MB + 每 View（主、光、捕获）位图 259 KB + 列表 8.3 MB ≈ 35 MB | 4.2 / 4.3 |
| 新增 CPU 内存 | — | 槽→组 8.3 MB | 4.2 |

其他机位的快照实例数（逐实例）：terrain-far 77.2 万、trunk-near 40.5 万、dense-pan 57.0 万、canopy-up 4,847。

**A 的上限**：A 不减少视野内的实例数。dense-forest 主视图仍有约 55 万个实例，远超 12k 基线，**只靠 A 不可能让全量达标**。A 的价值在于：

1. 光视图稳态的 wave 0 归零。
2. 主视图快照流量降约 2/3。
3. 给 B、D 提供一个统一的入口，"按组 / 按实例决定哪些槽进入本帧"。

### 4.11 最小充分证据

- **开工前（纯 CPU）**：A-Q1 批数与 S；A-Q6 包围体包含断言跑全量 Release；A-Q7 全量建索引的耗时。任一不过，先回到设计。
- **正确性（硬门，判据按 A/A）**：
  - 覆盖 8 个机位 + `dense-pan` 运动，改前改后 Key、深度、VSM 各 clip 的差异 ≤ 改前 A/A。
  - 补写反例：把主相机转开，让投射者全部在画外，阴影不得变化。
  - 透明前向、透明接收者需求 / 局部光、GI 捕获各一个判例。
- **截断（硬门）**：全部采样 `traversalDropped`、`packetDroppedTriangles`、`failedStatus` 为 0。
- **FrameGraph（硬门）**：4.6 的编译组合全部通过，没有环、没有多写者。
- **工作量**：快照实例数、逐实例测试数、wave 0 线程数、主/光 `visitedNodes` 与 4.10 的推算偏差 ≤ 15%。
- **性能**：裁剪林 15k/30k/60k/120k 整帧不回归；scope 245 与光视图选择 scope 的降幅与可见比例一致。
- **生命周期**：
  - append / remove（交换删除）/ reconcile / patch 后，组索引与从零重建的结果一致。
  - 中止 mutation 后索引恢复。
  - View 退出、设备丢失后资源退役。

### 4.12 A 的缺口与状态

| 编号 | 缺口 | 状态 / 怎么补 |
| --- | --- | --- |
| A-Q1 | 各 role 的批数、maxDepth、种子总数 S | 未算。CPU 跑计划，是开工第一步 |
| A-Q2 | 序号能否当组 | **已关闭：不能**（交换删除，`GpuScene.ts:1466-1483`、`ScenePublication.ts:1466-1481`）。改为按物理槽建组 |
| A-Q3 | 光视图稳态的批派发能否归零 | 依 A-Q1；需要 GPU 生成种子时停问 |
| A-Q4 | 光视图是否读主相机量 | **已关闭**（2.3）：不读；补写必须绑主相机，卡内加断言 |
| A-Q5 | `:270 / :918 / :1337 / :1716` 是否传递依赖光视图；`transparentGeometryResources` 是否需要拆分 | 未核对。读这些节点的依赖 |
| A-Q6 | 实例包围体 ⊇ 根节点包围体 | 未核对。在种子构建时加 CPU 断言并跑全量 |
| A-Q7 | CPU 建索引的耗时 | 未测。Node 对全量 Release 测一次 |

**顺带发现（不属于 A）**：GI 捕获 execution 自有快照（`GiCardCapture.ts:278-287`）。按 `ViewGeometryExecution.ts:477-482` 的分配规则，它也可能分配 `highWater × 336 B`，要核对是否按需分配。归 E 的显存账。

## 5. 模块 B：树分档（写到可审批；开工需先过 5.12 的停问项）

推算脚本、数据和汇总在 `.local/validation/vegetation-b-design-20261127/`（`summary.md`、`results.json`）。本节的"推算"都指这个目录下的脚本，括号里写脚本名。B 建立在**现役源码 + A 的设计**之上，A 还没有代码。凡是用到 A 产品的地方，都标注"依赖 A 4.x"。

### 5.1 目标与不变量

**目标**：中远处的一棵树只起一个"树根"（整株粗层），近处的树展开成作者零件。快照和 wave 0 的实例数随"展开的树的零件数 + 树数"增长，而不是随"视野内零件数"增长。

**不变量**

1. **互斥**：任何一帧、任何一个 View、任何一个 role，同一棵树只能以一种表示进入种子，要么是全部零件槽，要么是全部树根槽。
2. **跨 View 一致**：主视图、光视图、透明 role、GI 捕获读同一份本帧树档位，任何 View 不得自己另算。
3. **只切换表示，不改作者几何**：零件仍是作者零件。粗层是普通 Geometry Product，经过现有选择、packet、Key、NativeSurface、VSM 光栅，不新增 shader 类别。
4. **切换误差有界**：一棵树在本帧选粗层，当且仅当粗层最细一级对整株的误差投影到主相机后 ≤ 阈值，与 `AssemblyCook.h:9-15` 的 G0 规则同义。
5. **覆盖证书**：粗层每一级相对整株 lod0 的累计投影覆盖比，三个视向都 ≥ 0.95。不过的级不发布。

**判据**（沿用 A 4.1 的口径）：

- 展开树的画面与现役比较，差异 ≤ 改前 A/A。
- 粗层树按判定器 v2 判（能量、亮度在 0.95–1.05）。
- 截断计数为 0。
- 每棵树、每帧的"表示数"恰好为 1（计数器断言，见 5.11）。

### 5.2 资产与 Cook

**现役可复用的部分**

| 项 | 源码事实 |
| --- | --- |
| 装配粗层输入 | `AssemblyDomainInputV5`：零件终端簇 + 零件包围 + `{part, 3×4 变换}`（`AssemblyCook.h:112-128`；实例结构 `:90-93`） |
| 参数 | `merge_additive=0`、`fallback_sloppy=true`、`dilate_borders=false` 写死在 `GeometryCooker.cpp:1222-1226`。普通 cook 对应 `:845-847`：`dilate = twoSided && (borderDilation == TwoSided || cutout)`（`:788`） |
| G0 | `eProxy = part.error × MaxScale`（`AssemblyDag.cpp:343-346`）；`G0 = max(合并误差, 简化误差)`（`GeometryCooker.cpp:1373`）；简化失败时 `G0 = FLT_MAX`（`:1368-1371`） |
| 输出 | level 0 不存盘，叶子是 PART_PROXY 组，序列化时换成 PART_REF（`GeometryCooker.cpp:1561-1564`；`AssemblyCook.h:9-12`） |
| 普通资产入口 | `CookGeometryAssetV5`（`GeometryCooker.cpp:1176`）→ 共享资产循环（`:1053-1055`）→ `clodBuild`（`:847`）；每个 domain 推一个根（`:1149`） |
| MASK 卡片化 | 装配路径对 MASK 零件先 `CardifyTerminal`（`AssemblyDag.cpp:327-328`） |

**结论：装配路径不能直接产出普通 Geometry Product**（level 0 不存、叶子是 PART_REF）。B 的粗层改走普通入口：

1. Cook 按原型、按材质，把一棵代表树的全部零件**按零件变换合并**成一个 `CanonicalGeometryAsset`（合并方式同 `AssemblyDag.cpp:270-304`）。
2. 走 `CookGeometryAssetV5` 产出普通簇 DAG。每个材质 domain 一个根，`select_nodes` 按普通方式遍历（`GeometryTraversalPlan.ts:345-348` 按根生成种子；`view_geometry_selection.ts:230-232` 判节点）。
3. 粗层的源取零件第 k 级切面，不取 lod0（5.10 存储）。k 的取值归 B-Q5 决定。
4. **切换误差** `E_sw`：取粗层根 domain 最细一级的组误差，与"零件第 k 级切面"的最大误差，两者取大。语义与 G0 相同：只要 `E_sw` 的投影 > SSE，就展开零件。

**每原型的根数**：Release 里全部资产 `rootNodeCount = 1`；2,066,506 个放置各 1 根，1,684 个放置各 2 根（推算 `dump-release.mjs`）。粗层 = 每材质 domain 一个根；Pine 原型的材质数**未核对**，推算按每棵树 1–8 个树根行取上下界（假设区间，B-Q5 定）。

**覆盖证书（B-Q3）**：Cook 时按原型、按级算三个视向（顶、+X、+Z）的正交投影覆盖比，写进收据。

- 任一视向 < 0.95 的级，以及比它更粗的级，**不发布**（在 DAG 里截断）。
- 断言写在 Cook 里，不过就报错，不静默。

现有零件 DAG 拼成的整株代理（推算 `coverage-proxy.mjs`，每原型 1 棵，未计 alpha 与遮挡）：

| 原型 | 三向都 ≥ 0.95 的最粗级 | lod2 / lod3 / lod4 覆盖比 |
| --- | --- | --- |
| pine_01–05 | lod1 | 0.92–0.95 / 0.79–0.84 / 0.41–0.48 |
| silver_fir_02–06、pine/fir_sapling_medium | lod1 | — |
| silver_fir_01、fir_sapling_small | lod2 | — |

结论：**直接拼零件现有的 LOD 拿不到"过证书又够粗"的整株层**，与 G2 诊断一致（针叶 1.000 / 0.977 / 0.897 / 0.640 / 0.173）。整株重新简化**必须带覆盖保持**，也就是 G2 卡里方案 (b)/(c)，或者"累计覆盖亏损证书"。这项工作并入 B 的 Cook 范围（G2 已决定并入 B，见 `geometry-lod-coverage.md` 状态）。真实整株简化后的覆盖与三角数**未核对**，是开工前的第一项纯 CPU 前置（B-Q5）。

**旧 ABI 的实际状态**（逐项 `rg` 核对）：

| 对象 | 状态 | 依据 |
| --- | --- | --- |
| `SerializeAssemblyDomainV5` / `BuildAssemblyDomainV5` | 编进 asset-core；调用者是离线 CLI（`cli/main.cpp:411`、`:429`）和 `tests/AssemblyDagTest.cpp` | `rg` |
| `VegetationFormat.h` | 写包与校验在用 | 同上 |
| `VegetationSections.ts` | 运行时可达：`OegPackV7.ts:23`。另被 `tools/vegetation/cells.mjs:32`、3 个合同测试引用，`VegetationFormat.h` 里有同名对照 | `rg` |
| PART_REF | engine/src 里只有校验（`OegPackV7.ts:374`、`:483-528`；`VegetationSections.ts:656`）和打包函数（`GeometryAbiV5.ts:117-119`）；没有任何 shader 展开它 | `rg` |

B 选定路线 1 以后，PART_REF 就永久不会接进 `select_nodes`，这些旧 ABI 改为删除项（5.9）。

### 5.3 Release / Loader / GpuScene 中的树映射

**现役事实**

- **树身份只在 Cook 侧**：`placement-identities.u32.bin` 每行 24 B，字段是 `prototypeIndex, sourceRootOrdinal, fullPersistentId, sourceComponentNode, mesh, matrixFallback`（`assemble-forest-source.mjs:218-221`）。`derive-vegetation-manifest.mjs:78-87` 按 (prototype, ordinal) 分组；树原点矩阵来自 `roots.f32.bin`（`:73-76`）。
- **源行序**：prototype → mesh → root（`assemble-forest-source.mjs:149-161`）。一棵树的零件**不连续**，只有同一 mesh 内同一棵树的零件才连续。
- **cell 按零件平移切，不按树原点**：`floor(t.xyz / 64)` 取 xyz 三轴（`compile-asset-release.mjs:420`），分组键 `cell/model`（`:424`）。Release id 就是展开序号 `instanceIndex++`（`:437-440`），不含树身份。cell schema 是 `eengine-cell-product-v1`（`:476-478`）。
- **块**：每块 ≤ 4096 行（`InstanceProduct.ts:16-19`）；spool 行宽 72 B（`offline-instance-spool.mjs:5`）。`compose-asset-releases.mjs:142-147` 读出块再原样重写，新增的列会被丢掉。

**实算**（推算 `tree-span.py`；近似 Model ≈ mesh、放置序 ≈ identities 行序，两者都未核对）：

- 4,008 棵树中 **1,010 棵跨 cell**，最多跨 5 个。
- 每棵树占的块数 p50/p90/max = 1 / 21 / 42，最多涉及 18 个 mesh。
- **59 棵树**在同一 (cell, mesh) 组内被 4096 行边界切开。
- 全场 32 个 cell、2,457 组、2,741 块。

所以**一棵树的零件跨 cell、跨块、跨 model 是常态**，树表不能挂在 cell 上。

**Loader 激活**

- 每块建一个 `InstanceSet`（`loadAssetRelease.ts:1116-1120`），`scene.add(...sets)`（`:1137`）。
- 启动时按视锥选块（`:848`），之后 `advance` 每次激活 8 块（`:882-892`）。
- `deactivateCellBlocks`（`:1170`）**只有合同测试调用**（`offline-publication-concurrency.test.mjs:162-163`）。现役没有按距离退役的代码。

**原 2.1 的"cell 会被流式激活和退役"写过了头**：现役只有逐批激活加 detach，没有流式退役。但启动期一棵树**会只激活一部分**，B 必须处理这种情况（见下面的"完整性"）。

**B 的映射设计**

| 产品 | owner | 布局 | 尺寸（Pine） |
| --- | --- | --- | --- |
| **树表**（Release，scene 级新产品） | Cook | 每棵树 64 B：原型、树根的 Release id 区间、期望零件数、树世界 AABB（真实网格）、`E_sw` | 4,008 × 64 B ≈ 256 KB |
| **零件游程段**（Release，每块一段） | Cook | `(firstRow u16, count u16, tree u32)`，同一 mesh 内同一棵树连续，所以按游程存 | ≤ 16.8 万段 × 8 B ≈ ≤ 1.3 MB |
| **树根行** | Cook | 普通 EINS 行，挂在树原点所在 cell，model = 该原型的粗层 model；带树号游程 | 4,008 × 1–8 行 |
| **槽→树**（GPU 侧） | GpuScene | `u32 × highWater`：`tree + 1`，高位标"树根"；0 = 不是树 | 8.3 MB |
| **树活跃计数**（CPU 侧） | GpuScene | 每树：已活跃零件数、已活跃树根数 | 4,008 × 8 B |
| **树状态**（GPU 侧，跨帧） | GpuScene 分配，B 的树 pass 写 | 每树 u32：`expand` 位、`complete` 位、上次切换帧（滞回用） | 16 KB |

- **映射挂在物理槽上**：Loader 把每行的树号随 `addMany` 传给 GpuScene。GpuScene 在 `instantiate / append / reconcile / remove` 里按**物理槽**写槽→树，用现有的散写 helper 上传脏区。
- 槽→树和树活跃计数随 candidate 事务一起提交或恢复（同 `GpuScene.ts:1501-1508`、`:1535-1536` 的写法），与 `activeSlots` 同次可见。
- 交换删除只改序号，不改物理槽（`GpuScene.ts:630-632`），所以映射不受影响。槽回收时写回 0。
- **完整性**：树活跃计数等于树表的期望数时，才置 `complete`。
  - 树根已活跃、零件不完整：本帧强制用粗层。零件槽全部不进种子，画面就是一棵完整的粗层树。
  - 树根未活跃：零件照现役路径画（等同不分档）。
  - 两种情况下表示都唯一。
- **构建期 CPU 断言**（Loader 发布时，不过就报错）：
  - 游程覆盖的行数之和 = 树表期望数；
  - 每棵树至少有一个树根行；
  - 树 AABB ⊇ 全部零件的变换后包围盒。树 AABB 也是 A 的包围体前提（A-Q6 同类）。

**schema 变更（B-Q1，需批准）**：

- 新增 scene 级树表产品；
- cell 升为 `eengine-cell-product-v2`，每块带一个游程段引用；
- `compose-asset-releases.mjs` 要同步搬运游程段并重映射 id；
- 直接消费者（`rg cell-product-v1` 与 `.blocks` 复核）：写者 `compile-asset-release.mjs:476-478`；按 schema 名校验的 `loadAssetRelease.ts`（cell 解析与 `:1116-1120`）、`offline-release-verifier.mjs`；读 `blocks` 的 `release-startup-index.mjs`、`verify-offline-scene.mjs`；原样重写块的 `compose-asset-releases.mjs:142-147`。`asset-package-planner.mjs` 未发现直接读取，**未核对**是否经间接路径消费，开工时复核。

被否决的另一种放法是扩展 EINS 行（第 6 列 u32 树号）：

- 头部只剩 12 B 保留，放不下 16 B 的列描述，必须升到 EINS0002；
- Release 盘上 207 万行 × 4 B ≈ 8.3 MB，而游程段 + 树表 ≤ 1.6 MB（GPU 侧槽→树两种放法都是 8.3 MB，不构成差别）；
- 而且 EINS 的读写方有 5 处，比游程段多。

### 5.4 每 View 选档与互斥

**路线比较**

| | 路线 1：树根作为实例行 + 每帧树 pass | 路线 2：零件烘进 DAG（PART_REF） | 路线 3：不做整株粗层（零件 ↔ impostor） |
| --- | --- | --- | --- |
| 数据 | 树表、游程段、槽→树、树状态（5.3） | 粗层 DAG 叶子 = PART_REF（零件实例号）；运行时要零件实例表与展开 | 同路线 1，但树根槽只给 C 的 impostor |
| 选档位置 | 主视图树 pass（每树一线程），写树状态；A 的逐实例剔除按树状态取舍 | `select_nodes` 内部：节点误差 > SSE 时展开 PART_REF | 同路线 1 |
| 互斥 owner | 树状态（一份，每帧一次） | DAG 切面（每个 View 各自遍历，自带互斥） | 同路线 1 |
| 快照 | 零件槽只在展开时写，收益在快照 + wave 0 | 快照在选择之前，展开到哪些零件要遍历后才知道；要么全写可见树的零件槽（快照不省），要么本帧 GPU→GPU 二次快照 | 同路线 1 |
| 跨 View 一致 | 天然一致（同一份树状态） | 各 View 按各自的尺度遍历，光视图按页 texel（`hierarchy_lod.ts:138-152`），**主视图与阴影的档位必然不同** | 同路线 1 |
| 现役状态 | 新增，复用现有选择、Key、Surface、VSM | PART_REF 在 GPU 上不存在；属于已退休的装配 / 切包链（M0–M2） | 新增 |
| 存储 | 粗层 0.46–1.8 GB（5.10） | 装配粗层只存上层，约 0.74 GB | 0 |
| 结论 | **选定** | **否决**：快照不省、跨 View 不一致、恢复退休链（根协作规则禁止） | 留作 B-Q5 不过时的退路：64–512 px 的树（dense-forest 653 棵）用 impostor，画质未证 |

**选定路线 1 的每帧数据流**（依赖 A 4.3 / 4.4 / 4.5）：

1. **树 pass**（新，在主视图 `begin` 内、A 的组剔除之前，4,008 个线程）：
   - 读树表（AABB、`E_sw`）和主相机，算 `err_px = E_sw · H / (2·tan(fov/2) · max(d − r, near))`。
     - `d` 是相机到树 AABB 中心的距离，`r` 是 AABB 半对角线。
     - 与 `hierarchy_projected_error_pixels` 的透视分支同量纲，但**只用距离，不用视锥**，所以画外的树也有档位，转动相机不会改档。
   - 滞回：
     - `expand` 由 0 变 1：`err_px > sse.x`；
     - 由 1 变 0：`err_px < sse.x / h`，`h` 在 5.12 B-Q6 里冻结；
     - `complete = 0` 时强制 `expand = 0`。
   - 改档的树追加到本帧"切换树列表"（给 VSM，见 5.5）。
2. **逐实例剔除**（A 4.3）多一个**档位谓词**，在读 96 B 源记录之前判定：
   - 读 `槽→树`（4 B）。
   - 若 `tree ≠ 0`：零件槽要求 `expand = 1`，树根槽要求 `expand = 0`，不满足就拒绝。
   - 非树槽不受影响。
   - 被拒的槽不进本 View 的槽位图，于是 A 4.5 的种子过滤自然把它的种子过掉。
3. **光视图**（A 4.3 光视图剔除 + 4.4 补写）：同一个谓词，读**同一份本帧树状态**。补写仍绑主相机（A 4.4），所以画外树的零件或树根以主相机的记录补写，和主视图逐字节一致。
4. **透明 role**：共享主视图槽位图（A 4.3），自动继承。
5. **GI 捕获**：用自己的平面做剔除（A 4.3），但档位谓词读主视图的树状态，不按捕获尺度另算。
   - GI 捕获与主视图同帧（`GiRenderer.ts:359-362`）。
   - 卡片只在待捕获时重捕，所以缓存的卡片会保留捕获那一刻的档位。这是低频间接光，可以接受；C 落地后若一档是 impostor，这一项要重新判定（交给 C）。

**光视图尺度**：光视图**不**用页 texel 选档，只在已选定的表示内部按页 texel 选 LOD（`hierarchy_lod.ts:138-152`、`ShadowGeometryWork.ts:147`）。理由是不变量 2：如果按 texel 选档，主视图展开的近树可能在阴影里是粗层，自阴影就对不上。代价是画外远树在阴影里的档位由主相机距离决定，这与现役主视图 SSE 驱动几何精度的口径一致。

**互斥的证明**：

- 对任一树槽，谓词只取决于（槽是零件 / 树根，树状态的 `expand` 位）；
- 树状态在本帧只写一次（树 pass），之后所有 View 只读；
- 所以每棵树恰好一侧通过谓词。
- 被谓词放行但被视锥拒绝的槽，不产生第二种表示。

### 5.5 时域 / VSM / FrameGraph

**时域**

- **身份**：
  - TAA 身份 = （`slot + 1`，`lifetime / geometry_gen / geometry_slot` 的哈希，材质签名，`material_slot + 1`）（`native_temporal_seed.ts:73-82`）；
  - XeGTAO lineage = （`slot + 1`，`lifetime`，`geometry_gen`，`geometry_record_index`）（`xegtao_temporal.ts:38-41`）。
- **切档 = 像素上的 `instance_slot` 改变**：
  - TAA：`.x` 不同，不算 hard 拒绝（hard 只在 revision 变化时，`NativeTaaRuntime.ts:407-408`）。只有邻域无实例匹配、运动 > 0.05 px 且非植被时，才有软 disocclusion（`:409-410`）；阈值 tile 内邻居 id 不同时，reactive = 0.15（`:378-385`）。
  - XeGTAO：lineage 不等就跳过（`xegtao_temporal.ts:113-116`），这些像素从当前帧重建 AO。
- **运动**：树根与零件都是静态行，`previous_from_current` 都由各自的行给出（快照 `view_geometry_instances.ts:30-34`）。切换不产生错误的运动向量。新建树根行的 `MotionInvalid` 初值未核对（`GpuScene.ts:395-398` 的 `motionFrameId`），列入 B-Q8。
- **跳变**：切换点是 `E_sw` 的投影 = SSE，由不变量 4 保证几何差 ≤ SSE 像素；覆盖由证书保证。滞回让同一棵树不会每帧来回切。TAA 对植被的历史混合会把单帧切换平滑掉，**不加交叉淡入**（交叉淡入会让一帧里出现两种表示，违反互斥）。

**VSM**

- 现役失效链：
  - `casterRevision` 只在 coverage 变化、首个世界视图的 view-dependent coverage、或 patch 有脏实例时 +1（`RendererCore.ts:3772-3785`）；
  - 它进入 `casterChanged`，再进入 `rebuildDepth`（`VsmGeneration.ts:113-119`、`:161`），不进全量失效（`:131-132`）；
  - 依赖于此的 depth bounds 节点在 `!rebuildDepth && !spatialChanged` 时整段跳过（`VsmDepthBoundsPass.ts:379-385`），这一段包括 damage 清头（`:449`）和脏页 pass（`:520-539`）；
  - damage 只比对实例记录字段（`vsm_depth_bounds.ts:141-151`）和 source stamp（`:83-88`、`:208-226`）。
- **结论**：**切档不改任何实例记录**，现役检测不到。缓存页会保留切档前的表示，造成阴影与画面错配。B 必须自带失效入口，不能等 E。
- **B 的做法**：
  - 树 pass 产出"切换树列表"（树号 + 旧 / 新档）。
  - 在 depth bounds 节点内加一个小 pass：按光视图把每棵切换树的 AABB 投影成 light XY，直接追加 `CasterDamage(old_xy = new_xy = 树 AABB, enabled = (1, 1))` 记录（结构同 `vsm_depth_bounds.ts:227-231`）。
  - 脏页 pass（`VsmDepthBoundsPass.ts:520-539`，`ceil(residentSlots / 64)` 个工作组；`residentSlots = atlasPagesPerAxis²`，`VsmCapabilities.ts:87-88`；默认档 3,136 个槽 = 49 组，默认图集尺寸本轮**未核对**）改为**每帧都跑**：CPU 不知道本帧有没有切换，又不许读回。
  - 不 bump `casterRevision`：bump 会触发 spatial 重建和全实例 damage 扫描，2.07M × 176 B ≈ 0.36 GB / 次，运动时几乎每帧都有切换，不可接受。
- **失效范围**：只脏切换树 AABB 覆盖的页。每帧的脏页仍受 `dirtyPageBudget` 限制，排空窗口归 E（E-Q2）。滞回同时限制切换频率；沿 `dense-pan` 路径每帧的切换树数，在开工前用 CPU 推算（B-Q6）。
- **这改的是 VSM 的失效输入，不是页策略**。但它修改 `VsmDepthBoundsPass` 的早退条件，属于 A 卡"只读"范围之外。列为需批准的范围扩展（5.12 B-Q2c）。

**FrameGraph**（按 A 4.6 的方法逐个核对读者）

规则：

- 读者依赖同版本写者；
- 写者依赖上一版本的写者与全部读者（`FrameGraph.ts:1117-1126`）；
- 同版本多写者直接报错（`:1102-1104`）；
- 有环检测，在 `:1130` 拓扑排序，`:1681-1683` 报出成环路径。

| 资源 | 生命周期 | 写者 | 读者 | 成环核对 |
| --- | --- | --- | --- | --- |
| 树表、槽→树 | 导入（GpuScene） | 无（发布时上传） | 主 visibility、光视图、GI 捕获宿主 | 只读，无版本 |
| 树状态 | 导入、跨帧；v1 → v2 | 主 visibility 节点（`FrameProgramLowering.ts:2088-2090` 调入） | 光视图（`VisibilityFeature.ts:136-153` 的节点，新增 read）、GI 捕获宿主（新增 read） | v1 只有写者自己读，v2 写者不新增依赖；光视图本来就在 visibility 下游 → 无环 |
| 切换树列表 | 帧内 transient | 主 visibility | VSM depth bounds 节点（`VsmDepthBoundsPass.ts:543-545` 附近新增 read） | depth bounds 本来就晚于 visibility（2.5 帧序） → 无环 |

- **GI 捕获的宿主节点与帧序未核对**（B-Q8）。如果宿主早于 visibility、又被 visibility 传递依赖，那么读 v2 会成环；这种情况下 GI 捕获改读 v1（上一帧档位）并写明原因，否则不允许。
- 透明 role 不读树状态（经 A 的槽位图继承），无新边。

### 5.6 跨模块接口

**对 A 的新增需求**（不改 A 已有的数据流，但给 A 的 pass 增加输入；**需批准**，见 5.12 B-Q2b）：

| # | 需求 | A 的位置 |
| --- | --- | --- |
| N1 | 逐实例剔除增加档位谓词：先读槽→树与树状态，判定在读 96 B 源记录之前 | 4.3 |
| N2 | 光视图逐实例剔除与补写读同一份树状态；补写的待写列表由谓词放行后的槽组成 | 4.3 / 4.4 |
| N3 | GI 捕获剔除读主视图树状态 | 4.3 |
| N4 | GpuScene 的 candidate 事务一并提交或恢复槽→树与树活跃计数（同 4.2 事务） | 4.2 |
| N5 | 树根行与零件行的 geometry 不同，A 的组键 `(cell, geometry)` 天然把它们分到不同组；不需要改组规则 | 4.2（只是确认） |

**给 C 的接口**

- C 的 impostor 占用同一组树根槽（C-Q4）。
- 树状态预留 2 位档位：`0 = 零件`、`1 = 粗层`、`2 = impostor`，B 只用 0 / 1。树表预留 `E_impostor`（B 写 `+∞`）。
- C 落地时，树 pass 改成三档判定，谓词改成"树根槽在 `档 ∈ {1, 2}` 时放行"。C 自己决定 impostor 是另一组树根行，还是在同一行上切 geometry。

**给 E 的接口**

- 切换树 damage 记录、每帧必跑的脏页 pass（5.5）；
- 每帧 damage 记录数、因切档脏掉的页数，作为两个新计数器交给 E 的失效窗口验收。

### 5.7 固定成本与上限

| 项 | 量 | 依据 |
| --- | --- | --- |
| 树 pass | 4,008 线程 × 读 64 B + 写 4 B ≈ 0.3 MB | 5.3 |
| 档位谓词 | 逐实例测试数 × 4 B：dense-forest 69.7 万 × 4 B ≈ 2.8 MB；被拒的零件槽省掉 96 B 源记录读 | A 4.10 |
| 脏页 pass 每帧必跑 | 49 个工作组 | 5.5 |
| 切换树 damage | 每棵切换树一个线程 | — |
| 新增常驻显存 | 槽→树 8.3 MB + 树表 256 KB + 树状态 16 KB + 切换列表 16 KB ≈ 8.6 MB | 5.3 |
| 新增 CPU 内存 | 树活跃计数 32 KB；Loader 游程段解析是临时的 | 5.3 |

**上限**：

- B 不减少地被。B1 之后 dense-forest 快照里的地被有 194,283 个，占 81%，所以 B 之后的主项是地被（归 D）。
- 视野内展开树的零件数，由离相机最近的几十棵树决定（B1 约 4.4 万），B 压不下去。

### 5.8 失败与边界

| 情况 | 处理 |
| --- | --- |
| 树跨 cell / 跨块 / 跨 model | 树表是 scene 级的，游程段按块，映射按物理槽；与块和 cell 的边界无关 |
| 启动期部分激活 | `complete = 0`：有树根就强制粗层，没树根就照现役画零件（5.3） |
| 交换删除 / 尾部追加 / 槽回收 | 映射挂物理槽，随 candidate 事务；槽回收写 0 |
| mutation 中止 | 槽→树与计数随 candidate 恢复 |
| `highWater` 增长 | 槽→树随实例缓冲重分配，旧内容拷贝 |
| 设备丢失 | 从 CPU 列重建槽→树与树表；树状态清零后全部按当前距离重算（首帧 = 无滞回） |
| 本帧没有主视图（只有次级 View） | 树 pass 不跑，各 View 读上一帧的 v1；VSM 无切换 |
| 粗层简化失败（`E_sw = FLT_MAX`） | 永远展开，等同不分档 |
| 原型的证书全部不过 | 不发布该原型的粗层与树根行；它的树永远展开，在收据里列出 |
| Release 树表与游程段不一致 | 构建期断言报错（5.3），不静默 |
| 帧中止 | 树状态由 GPU 写；命令没提交就没写，状态保持；切换列表是帧内的 |

### 5.9 删除

- **旧装配 ABI**（PART_REF 永不接入，见 5.4 路线 2）：
  - `OegPackV7.ts:23` 的 `VegetationSections` 导入，以及 PART_REF 校验分支（`:374`、`:483-528`）；
  - `GeometryAbiV5.ts:117-119` 起的 `packPartRefV5`；
  - `VegetationSections.ts` 及其 3 个合同测试；
  - `tools/vegetation/cells.mjs`；
  - asset-core 的 `SerializeAssemblyDomainV5` / `BuildAssemblyDomainV5` 与 CLI 入口、`VegetationFormat.h` 的打包使用。
  - 删前用 `rg` 全量确认没有生产消费者（B-Q7）。`AssemblyDag.cpp` 里的零件合并逻辑，如果粗层 Cook 复用，就搬进新的整株 Cook 再删。
- **设计 2.1 的旧表述**："树身份不进 Release"、"cell 会被流式激活和退役"（本次已改）。
- 不留开关，不留"全部展开"的退路。证书不过的原型只是没有粗层，不是另一条路径。

### 5.10 成本推算

**真实网格包围盒分档**（推算 `tree-bands-bbox.py`；D = 树 AABB 包围球的投影直径，r = 半对角线；另给 AABB 高度口径 Hpx 作对照）：

- dense-forest 视锥内：1,101 棵树、379,341 个零件（旧推算按零件原点是 1,095 / 390,201）。
- 4,008 棵树的 AABB 高度 p10/50/90/max = 0.33 / 1.59 / 16.28 / 25.33 m（旧口径 0 / 0 / 15.28 / 23.84 m）。

| 机位 | 视锥内 树 / 零件 | D 档树数 ≥512 / 256 / 128 / 64 / <64 | D 档零件数 |
| --- | --- | --- | --- |
| dense-forest | 1,101 / 379,341 | 39 / 121 / 175 / 357 / 409 | 51,943 / 152,104 / 84,651 / 73,712 / 16,931 |
| terrain-far | 1,616 / 541,018 | 36 / 100 / 200 / 331 / 949 | 52,883 / 146,256 / 186,767 / 96,260 / 58,852 |
| trunk-near | 888 / 314,566 | 61 / 129 / 198 / 271 / 229 | 76,271 / 129,654 / 52,210 / 52,923 / 3,508 |
| lod-transition | 310 / 247,440 | 56 / 115 / 67 / 45 / 27 | 77,864 / 137,291 / 29,156 / 3,102 / 27 |
| road-rock | 144 / 50,910 | 48 / 27 / 49 / 17 / 3 | 47,215 / 3,626 / 49 / 17 / 3 |
| grass-near | 88 / 19,812 | 46 / 35 / 5 / 2 / 0 | 12,171 / 5,993 / 1,041 / 607 / 0 |
| canopy-up | 6 / 8,761 | 6 / 0 / 0 / 0 / 0 | 8,761 / 0 / 0 / 0 / 0 |
| needle-backlight | 16 / 23,062 | 16 / 0 / 0 / 0 / 0 | 23,062 / 0 / 0 / 0 / 0 |

按 Hpx 口径，dense-forest 是 25 / 73 / 151 / 178 / 674，与旧推算的 26 / 66 / 145 / 150 / 708 基本一致。按 D 口径，≥ 128 px 的树从 237 棵增至 335 棵。**分档以 D 为准**：包围球投影直径不随视向变化，与 5.4 的"只用距离"一致。

**B1 / B2**（B1 = D ≥ 512 px 的树展开，B2 = D ≥ 128 px；快照 = 视锥内地被 + 展开零件（逐实例剔除后）+ 树根；512 B/实例；wave 0 的树根数按每树 1–8 根取上下界）：

| 机位 | A 之后快照 / MB | B1 快照（降幅）/ MB | B1 wave 0 | B2 快照（降幅） |
| --- | --- | --- | --- | --- |
| dense-forest | 546,767 / 279.9 | 239,363（−56.2%）/ 122.6 | 239,393–246,827 | 455,297（−16.7%） |
| terrain-far | 771,725 / 395.1 | 303,635（−60.7%）/ 155.5 | 303,652–314,712 | 615,081（−20.3%） |
| trunk-near | 404,654 / 207.2 | 168,296（−58.4%）/ 86.2 | — | 347,686（−14.1%） |
| lod-transition | 282,376 / 144.6 | 151,209（−46.5%）/ 77.4 | — | 272,838（−3.4%） |
| road-rock | 195,419 / 100.1 | 181,895（−6.9%） | — | 184,867（−5.4%） |
| grass-near | 108,180 / 55.4 | 104,179（−3.7%） | — | 104,190（−3.7%） |
| canopy-up / needle-backlight | 4,847 / 7,829 | −1.2% / −1.1% | — | 同 B1 |

- dense-forest 每帧：B1 展开 39 棵树、44,018 个零件、1,062 个树根（按每树 1 根计）；B2 展开 335 棵树、260,248 个零件、766 个树根（同口径）。
- 这替代旧推算的"B1 约 3.8 万 + 1,100"和"B2 约 27.7 万"。
- terrain-far 每帧零件 + 树根：B1 约 3.5 万，B2 约 34.7 万（= 快照 − 地被）。
- **B1 / B2 是像素代理**。真实切换点由 `E_sw` 决定（5.4），`E_sw` 与 px 的对应关系要等真实粗层 Cook（B-Q5）。

**主视图流量**（A 之后是 0.38 GB，见 A 4.10）：

- B1 之后：快照 123 MB + 组表 1 MB + 逐实例测试 67 MB + 过滤 ≥ 33 MB + 档位谓词 3 MB ≈ **0.23 GB**。
- 逐实例测试与过滤按组粒度和种子总数计，B 不减少这两项。

**粗层存储**（推算 `coarse-storage.py`；17.86 B / DAG 三角，取自 Release 页编码实测；普通几何 DAG / lod0 = 1.676）：

| 粗层源 | 完整 DAG | 说明 |
| --- | --- | --- |
| 零件 lod0 | 约 1,837 MB | 31 个树原型 lod0 合计 61.34 M 三角 |
| 零件 lod1 切面 | 约 919 MB | 证书代理里 lod1 能过 |
| 零件 lod2 切面 | 约 462 MB | pine lod2 覆盖 0.92–0.95，**过不了** |
| 对照：现有 Release 几何页合计 | 207.9 MB | — |

- 普通 Product 要存 level 0，所以"只存上层"（741 MB / 186 MB）的数字不适用于路线 1。
- 单原型最大：pine_05 约 232 MB。
- 这些都是比例估算，真实整株简化后的三角数和压缩率**未核对**（B-Q5）。
- 显存驻留只需要被选中的粗层页；中远树多数停在粗层的粗级，驻留远小于盘上总量（未核对，归 B-Q5 一并统计）。

**B 的收益上限**

- **快照带宽**：dense-forest 省 157 MB/帧，按 448 GB/s 的下界约 **0.35 ms**；terrain-far 省 240 MB，约 0.54 ms。
- **wave 0**：dense-forest 少约 30.8 万个线程。每线程的毫秒成本**没有实测**，现有数据不能把它从整帧里分出来。
- **测量波动**：12k 基线 p95 在 8.1–9.0 ms 之间（[性能页](../performance/vegetation.md)），跨度约 0.9 ms。
- **直说**：只按快照带宽下界算，B1 的收益（0.35–0.54 ms）**小于测量波动**，不能证明值得做。B 是否值得做取决于每实例的选择成本，而它要等 A 落地才能测（B-Q4）。近景机位（grass-near、road-rock、canopy-up、needle-backlight）收益 ≤ 7%，B 对它们没有意义。

### 5.11 最小充分证据

- **开工前**：纯 CPU 的 B-Q5–B-Q8 有结论；B-Q4 在 A 落地后实测（5.12）。
- **互斥（硬门）**：
  - 新增计数器"每树本帧通过谓词的表示数"，对每个 View 统计；
  - 全部采样里，`= 2` 的树数为 0；"树根已活跃但两种都不通过"的树数为 0；
  - 覆盖 8 个机位 + `dense-pan` 运动 + 启动期部分激活。
- **跨 View 一致（硬门）**：
  - 主视图展开、阴影里也必须展开（反之亦然）。按树统计主视图与光视图的档位，差异数为 0；
  - 画外投射者判例：转开相机，阴影里的树档不变。
- **正确性（硬门）**：
  - 展开树的区域：Key、深度、VSM 各 clip 的差异 ≤ 改前 A/A；
  - 粗层树：判定器 v2，能量、亮度在 0.95–1.05，覆盖 near / mid 两档；
  - 截断计数为 0。
- **VSM（硬门）**：沿 `dense-pan` 走过一次切换后，缓存页与"全量失效后重画"的页逐 clip 比较，差异 ≤ A/A；切换脏页数等于推算（偏差 ≤ 15%）。
- **FrameGraph（硬门）**：{VSM 开 / 关} × {透明 开 / 关} × {AO 档位} × {GI 开 / 关} 全部编译通过，没有环，也没有多写者。
- **工作量**：快照实例、wave 0、切换树数与 5.10 的推算偏差 ≤ 15%。
- **性能**：整帧中位与 p95，3 轮交错；改前改后的差必须大于 A/A 波动，才能记作收益。
- **Cook**：证书收据（每原型每级三向覆盖比）、存储收据、构建期断言全量通过。
- **生命周期**：append / remove / reconcile / 中止 / 设备丢失后，槽→树与从零重建的结果一致。

### 5.12 缺口与状态

| 编号 | 缺口 | 状态 |
| --- | --- | --- |
| B-Q1 | 树→零件映射进 Release | **需批准**：scene 级树表 + cell-product-v2 游程段（推荐，≤ 1.6 MB），或 EINS0002 加列（8.3 MB，读写方多 5 处） |
| B-Q2 | 互斥的运行时表达 | **路线已选定**：路线 1（树根作为实例行 + 树 pass + 档位谓词），路线 2 否决。以下三项**需批准**：(a) 不改实例 ABI 与 VisibilityKey（槽→树作为 GpuScene 的旁路缓冲），只确认；(b) 对 A 的新增需求 N1–N5（N5 只需确认）；(c) VSM 失效输入扩展：切换树 damage + 脏页 pass 每帧必跑 |
| B-Q3 | 粗层覆盖证书 | **未关闭**：零件 DAG 拼整株的代理只到 lod1；真实整株覆盖保持简化后的结果未知，归 B-Q5 |
| B-Q4 | 收益是否超过测量波动 | **未核对**：A 落地后，用 A 的计数与 scope 计时给出每 10 万（快照 + wave 0）实例的毫秒斜率；斜率 × 30.8 万 ≤ 0.9 ms 则 B 不做粗层，只保留树映射，并入 C |
| B-Q5 | 真实整株粗层 | **未核对（纯 CPU）**：对 pine_01 与 silver_fir_01 用现有 cooker 跑"零件 lod1 切面合并 → 覆盖保持简化"，产出三角数、字节、各级三向覆盖（关闭 B-Q3）、`E_sw`；多数大树原型证书不过且 B2 超预算 → 停问（选路线 3 或放弃） |
| B-Q6 | 滞回系数 `h` 与切换频率 | **未核对（纯 CPU）**：沿 `dense-pan` 路径按 D 口径算每帧切换树数与脏页上界；冻结 `h` |
| B-Q7 | 旧装配 ABI 删除 | **未核对**：`rg` 全量确认 PART_REF / `VegetationSections` 没有生产消费者 |
| B-Q8 | GI 捕获宿主节点与帧序；新树根行 `MotionInvalid` 初值 | **未核对**：读 `GiRenderer.ts` 所在节点与 `GpuScene.ts:395-398` |
| B-Q9 | 粗层存储预算 | **需批准**：0.46–1.8 GB（推算），现有几何页 208 MB |

## 6. 模块 C：远景 impostor（全局写清）

**为什么必须换表示**：生产 SSE4 在中远处已经丢覆盖（mid 能量/亮度 0.880/0.814，far 0.747/0.646），B 的证书在远处多半过不了。impostor 为主，体素为退路。

**源码依据**

- Key V5：instance 32 位 / descriptor 24 位（有效值 1..0xFFFFFE）/ primitive 8 位（< 128）。EMPTY 是唯一哨兵（天空）。唯一的 Key 写者是 PackedVisibilityPass（主光栅 + late recheck）。
- 主光栅用 rg32uint + depth32float，reverse-Z `greater`。MASK 用 discard，没有 `frag_depth`。
- 材质取实例的 `material_handle`；ExecutionBin 按 (program, bindingSet) 分；运动只用实例的 `previous_from_current`。
- **最小改动路线**：把 impostor 卡片发布为**真实的驻留簇**，复用光栅 / Surface / VSM / 时域。否则要改约 8 处 owner。

**推算**：图集约 80 MB，远树每帧约 860–1,200 棵。

**缺口**

| 编号 | 缺口 |
| --- | --- |
| C-Q1 | 八面体选帧随视向变化，而簇几何是静态的：卡片用固定壳还是按 View 朝向？固定壳的误差要实算 |
| C-Q2 | 帧索引与图集采样在材质里怎么表达 |
| C-Q3 | 没有 `frag_depth` 时，卡片深度对 VSM 与接触阴影的误差；可能需要批准扩展 Native Shading 合同 |
| C-Q4 | 与 B 粗层的切换（同一个树根槽），依赖 B-Q2 |

## 7. 模块 D：地被与地形交接（全局写清）

**近处**：就是 A 的逐实例剔除加一个距离上限，不需要新机制。**接管距离必须按实例计算**，按组粒度会高估一倍：

| 机位 | 视锥内地被（逐实例） | 30 m 内（逐实例） | 30 m 内（组粒度） | 60 m 内（逐实例） | 60 m 内（组粒度） |
| --- | --- | --- | --- | --- | --- |
| dense-forest | 194,283 | 57,007 | 116,447 | 185,442 | 242,655 |
| terrain-far | 268,472 | 0 | 10,119 | 81,242 | 178,848 |
| trunk-near | 105,880 | 42,331 | 87,776 | 104,989 | — |
| dense-pan | 177,604 | 52,253 | 108,869 | 170,433 | — |

60 m 内几乎就是视锥内的全部地被，**所以 60 m 起不到退路的作用**。

**远处**：Cook 按同一个放置分布生成世界 XZ 覆盖图（覆盖率 + 平均颜色），`main_terrain` 在接管半径之外混合它。engine/src 里没有地形 owner。材质图有 `worldPosition` 输入，纹理节点接受任意坐标。

**缺口**

| 编号 | 缺口 |
| --- | --- |
| D-Q1 | `main_terrain` 加上覆盖图后的采样纹理数上限 |
| D-Q2 | 世界坐标采样的导数 / mip 选择是否正确 |
| D-Q3 | 接管边界处，实例淡出与地形淡入在主视图与 VSM 下是否一致 |
| D-Q4 | 30 m 处的同画质判据 |

## 8. 模块 E：VSM 缓存与整场景验收

**现役已经有的缓存**：

- 页缓存跨帧保留，只有新分配或损坏的页是脏页。
- `dirtyPageBudget` 默认 64；默认图集 3,136 个槽，全量重画约 49 帧排空。
- 全量失效只在首帧、设备、场景、太阳或 clip 范围变化时触发。几何发布只 bump `casterRevision`（`RendererCore.ts:3772-3785`）。

**A 之后 E 剩下的**：

1. 光视图的过滤 pass 与批固定派发（A-Q3）。
2. 失效期 depth bounds / coverage 按 `activeSlots` 全量读：2.07M × 176 B ≈ 0.36 GB/次。可以用 A 的组表先拒（E-Q1）。
3. 失效窗口内的补写与选择峰值（E-Q2）。
4. GI 捕获快照的显存（4.12 顺带发现）。

**验收**：全量 8 个机位整帧 `≤ 16.6 ms`，运动路径 `p95 ≤ 20 ms`，失效窗口有界。

## 9. 总账（推算，dense-forest 主视图）

| 项 | 现状 | A | A + B1 | A + B1 + C + D(30 m) |
| --- | --- | --- | --- | --- |
| 快照实例 | 207 万 | 54.7 万 | 约 23.9 万（5.10） | 约 9.6 万（未按新 B1 重算） |
| 快照相关流量 | 1.06 GB | 约 0.38 GB | 约 0.23 GB（5.10） | 约 0.08 GB（未按新 B1 重算） |
| 光视图稳态 wave 0 | 207 万 | 0（过滤和批派发仍在） | 0 | 0 |

B1 之后剩下的快照实例约 81% 是地被，所以 D 的权重高于 B2。B1 按带宽折算只省约 0.35–0.54 ms，低于运动路径 p95 的波动（约 0.9 ms）；B 的实际价值取决于 A 之后逐实例选档的成本（B-Q4），由 A 的实测决定。

最后一列比 12k 裁剪基线（整帧 7.77 ms，访问节点约 4.2 万）大约 2 倍。能否做到 16.6 ms，取决于 A-Q1 和 C 的像素成本，由 E 实测判定，本文不作承诺。

## 10. 会推翻这个方案的证据

- **A**：全量批数 × 每批固定成本 > 1 ms，且空批无法零成本。
- **A**：实例包围体不包含根节点包围体，而且无法在 Cook 侧修正。
- **A**：CPU 建索引的耗时超过启动预算，分片后仍然超。
- **A**：4.6 改线后仍有无法消除的依赖环（说明某个读者同时依赖 v1 和 VSM）。
- **B**：多数大树原型的粗层覆盖证书不过（B-Q5），且 B2 也超预算 → 停问；默认退到路线 3（零件 ↔ impostor，无粗层），见 5.8。
- **B**：A 实测后，逐实例阶段的成本不随快照实例数下降（B-Q4）→ B1 只剩带宽收益，低于噪声，B 推迟到 C 之后。
- **B**：dense-pan 路径上每帧切档的树导致 VSM 脏页超过 E 的预算，加大滞回也压不住（B-Q6）。
- **B**：粗层存储超过批准的预算（B-Q9）。
- **C**：固定壳误差过大，且合同扩展不获批。
- **D**：30 m 处画质判据不过。

## 11. 来源

- [meshoptimizer `9e1f07b1`](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)（MIT），见[几何来源](../porting/geometry.md)。
- [SmartImposter `fe2ac7cc`](https://github.com/SamG-Coder/SmartImposter/tree/fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d)（MIT），见[渲染来源](../porting/renderer.md)。
- 架构参考（不拷代码）：[Nanite Foliage](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage)；[Bruneton/Neyret](https://diglib.eg.org/items/9de7c594-877a-4d97-a2e0-bcab5acb10bf)。
