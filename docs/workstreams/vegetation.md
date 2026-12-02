---
id: vegetation
state: current
verifies:
  files:
    - docs/design/eengine-vegetation-instance-hierarchy-2026-11.md
    - engine/src/gpu/GpuInstanceGroups.ts
    - engine/src/shaders/view_geometry_cull.ts
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/shadow_tile_domain.ts
    - engine/src/shaders/vsm/vsm_caster_invalidation.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/features/VisibilityFeature.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/src/render/vsm/VsmGeneration.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/shaders/vsm/vsm_depth_bounds.ts
    - engine/tests/unit/gpu-instance-groups.test.mjs
    - engine/tests/oracle/view-geometry-precull-gpu.mjs
    - validation/labs/pine-forest/v0-run.mjs
    - tools/gpu-oracle/registry.mjs
---

# 植被执行工作线

[唯一设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md) · [日志](vegetation-log.md) · [性能证据](../performance/vegetation.md) · [验证规则](../VALIDATION.md)

## 状态（2026-12-03）

- **模块 A（引擎底层实例组前置剔除 + GPU 直接 $O(N_{\text{visible}})$ 种子发射 + VSM 0 脏页短路与失效加固）——已完成并经开源引擎对标复核**：
  - 在 `GpuScene` 引入 64-slot 空间组索引（含列主序仿射旋转/切变保守世界 AABB 与 1e19/f32 fail-open）；
  - 在 `ViewGeometryExecution` 把剔除前置到快照与 Wave 0 之前，并以 GPU 直接 `emit_visible_seeds`（从 `visible_slots[]` 直接解析 `metadata` 根节点，对标 NVIDIA `vk_lod_clusters/traversal_init` 与 UE5 `Nanite/InstanceCull`）取代 `O(S)` 全种子扫描与 GPU 种子表上传；
  - 光视图支持 0 脏页工作组统一短路与画外 caster 补写（`FrameGraph` `frameInstances` v2 改线），并收紧 VSM `vsm_caster_invalidation` 的 `maximum_slope`（`10002.0 → 64.0`）。
- **后续植被专项方案（地被 / 树木 / 风场）**：待模块 A 落地后另行单独讨论定案，不在本卡中预先绑定。
- **V0 / V0b 已闭合并归档**：单株减面、tile 合并、卡片簇均已有证据否决，结论在[性能页](../performance/vegetation.md)的“已否决路线”表，不再重开。
- **卡外前置**：G1 遍历容量已闭合（`7ee9c518`）；第九轮修复 1 已提交（`58826d58`）。

## 推进纪律

1. **先算后做**：每个模块进入前，按当前源码给出工作量、流量、存储的上下界；收益上限不超过测量波动就不做。
2. **大模块一次闭环**：一张卡覆盖 producer → product → 全部直接消费者、旧路径删除和集中验收；中途检查通过不停、不提交。
3. **不靠实验找方向**：实验只验证推算。实测与推算偏差 > 15% 时，先查推算假设，再查实现，不换方案试。
4. **设计结论必须能指到源码行**：每条“现役行为”的断言写 `文件:行`；复核时逐条重读，发现与源码不符立即改设计，不带错开工。
5. **同一问题三种方法无解、或需要改卡外合同时停问**（[根协作规则](../../AGENTS.md)）。

## 模块表

| 模块 | 目标与设计 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **A · 引擎核心升级（实例组前置剔除 + GPU 直接 $O(N_{\text{visible}})$ 种子发射 + VSM 0 脏页短路与失效加固）** | `GpuInstanceGroups` + `view_geometry_cull` + 间接快照 + GPU 直接 `emit_visible_seeds`（无 GPU 种子表）+ `FrameGraph` `frameInstances` v2 + VSM `maximum_slope=64` | [卡](#a实例组层级剔除) | 70/70 点名 Node 单测 + 8 项复核 GPU oracle 全绿（`missing=0, extra=0, maxDepthErr=0`；16,384 实例角视 pre-cull 99.75% `41/16384`，0 脏页阴影 `visitedNodes=0`，画外阴影比 26.04×） | 待提交 |
| **后续植被系统（树木 / 地被 / 风场）** | 待模块 A 落地后单独讨论架构设计 | — | 未定案 | — |

## 模块卡

### A：实例组层级剔除

**整卡交付**（数据流按执行顺序）：

1. **组索引（GpuScene 持有）**：按**物理槽**建空间组。键 = `(floor(世界中心.xz / 64 m), geometry_record_index)`，键内按 0.25 m 量化的 XZ Morton 排序，每 64 个一组。GPU 侧是组表（32 B/组：AABB + `memberBase` + `count | flagsUnion`）和固定步长 64 × u32 的组成员；CPU 侧是槽→组、键→组 id 列表、组 id 空闲表。组 AABB 由 GPU compute 按脏组计算。索引随 GpuScene 的 candidate 事务提交或恢复，与 `activeSlots` 同次可见。
2. **每 View 剔除**（主视图、光视图；原 GI 捕获 `GiCardCapture` 已随 GI 重构删除，无此调用者；透明 role 共享主视图）：组剔除 → 每个可见组一个 64 线程工作组做逐实例剔除 → 本 View 的槽位图 + 待写槽列表。判定函数与 `selection_bounds_visible` 同口径（`view_geometry_selection.ts:77-94`），光视图另加 `hierarchy_shadow_requested`，并要求 `flagsUnion` 含 `CastsShadow`。
3. **间接快照**：快照内核语义不变，`settings.x` 改读待写槽计数，派发改为间接（单线程 pass 算二维网格）。光视图只为“光位图 = 1 且主位图 = 0”的槽补写，**绑定主视图 camera buffer、写主视图本帧 generation**，卡内断言两个 buffer 是同一个。
4. **种子过滤**：在 `selectBatches` 内、每批 `selection[0]` 之前加过滤 pass，按本 View 槽位图过滤种子，写入所有批复用的过滤区；用**工作组内前缀和 + 原子基址**压缩，不逐线程原子追加。`begin_packet_selection` 改读过滤计数。五个现役调用者（主不透明、透明前向、透明接收者需求、透明局部光、光视图；原 GI 捕获已删除，无此调用者）全部继承。
5. **FrameGraph 改线**：光视图节点把 `frameInstances` 从读改为写，返回 v2。晚于光视图（传递依赖它）的读者全部改读 v2，早于它的读者留在 v1；lowering 用 `frameInstancesAfterShadow` 一个变量切换，VSM 关闭时等于 v1。
6. **删除**：全实例 `ceil(N/64)` 快照派发、`begin_packet_selection` 对 `selection.batch.y` 的依赖、光视图节点对 `frameInstances` 的只读声明。不留开关，不留全量退路。

现有选择、packet、VisibilityKey、NativeSurface、VSM 页策略、时域不变。

**范围**：

- **可改**：
  - `GpuScene`：组索引的生产、增量维护、事务与设备丢失重建。
  - `ViewGeometryExecution`：每 View 剔除产品、间接快照、`selectBatches` 内过滤 pass 与过滤区。
  - `view_geometry_instances.ts`（GPU 计数）、`view_geometry_selection.ts`（读过滤计数）、新增组 AABB / 组剔除 / 逐实例剔除 / 种子过滤 shader。
  - `ShadowGeometryWork`、`VisibilityFeature`：光视图剔除、补写、`frameInstances` 写句柄。
  - `FrameProgramLowering`：`frameInstances` 读者逐个改线，必要时拆分 `transparentGeometryResources`。
  - ~~`GiCardCapture`~~：已随 GI 重构删除，无此调用者。
  - 对应单测、FrameGraph 编译单测、oracle。
- **只读**：Cook、Release 格式、Loader、`ScenePublication`、VisibilityKey、NativeSurface、VSM 页策略、时域、`VsmDepthBoundsPass`（仍按 `activeSlots` 读源记录，归 E）。
- **非目标**：选档（B）、地被接管（D）、HZB 组遮挡、光视图 GPU 生成种子（A-Q3 决定是否另立）。

#### A 设计复核结论

第一版 A 设计经逐行复核源码，发现以下问题，均已改入设计；开工时以设计第 4 节为准。

**错误（已修正）**

| # | 原写法 | 源码事实 | 修正 | 设计位置 |
| --- | --- | --- | --- | --- |
| E1 | 光视图写 `frameInstances` 即可，其他读者不动 | 新版本写者必须依赖上一版本的全部读者（`FrameGraph.ts:1117-1125`）；NativeSurface 等读 v1 且晚于 VSM，会成环：光视图 → atlas → NativeSurface → 光视图 | 读者按“是否传递依赖光视图”分类：`:256`、`:442` 留 v1；`:604`、`:859`、`:1281` 改 v2；`:270`、`:918`、`:1337`、`:1716` 待 A-Q5 核对 | 2.6、4.6 |
| E2 | VSM / 光视图会读 `object_to_clip`，补写需另算 | `object_to_clip` 的消费者只有 packet 微剔除、主光栅、重心系数、Surface 补全、恢复路径 HZB；光视图 `raster=false`（`ViewGeometryExecution.ts:1257-1258`）、`previousHzb=null`（`ShadowGeometryWork.ts:150`），VSM 只读 `current_object_to_world`（`vsm_geometry.ts:25`） | 结论仍成立，但理由改正：补写必须绑主相机，使记录与主视图写的逐字节一致；A-Q4 关闭 | 2.3、4.4 |
| E3 | 组不跨种子页，可按组区间拷贝种子 | 页按计划输入下标切，每页 1,024（`GeometryTraversalPlanPages.ts:46-49`）；计划输入跳过 `GeometryPending` 行（`GpuScene.ts:1729-1746`），页边界与序号对不齐 | 放弃区间拷贝，改为在 `selectBatches` 内按槽位图逐种子过滤 | 2.2、4.5 |

**缺口（已补）**

| # | 缺口 | 补法 | 设计位置 |
| --- | --- | --- | --- |
| G1 | 正确性硬门写成“逐像素一致” | 现役 wave 追加用原子，本身不确定；改为“改前改后差异 ≤ 改前 A/A 差异”，截断与状态计数为 0 | 4.1、4.11 |
| G2 | 种子压缩的确定性 | 工作组内前缀和 + 原子基址，不逐线程原子追加；剩余的跨工作组顺序不确定与现役同类，按 A/A 判 | 4.5 |
| G3 | 实例包围体是否包住全部根节点包围体 | 等价不变量的前提；种子构建时 CPU 断言并跑全量 Release（A-Q6），不过就报错，不静默 | 4.1、4.8 |
| G4 | 交换删除与发布行序 | `GpuScene.remove`（`:1466-1492`）与 `ScenePublication` 行（`:1466-1481`）都是交换删除、尾部追加，序号与块连续性在退役后不成立；物理槽号稳定（`GpuScene.ts:630-632`）。组改为按物理槽建、GpuScene 派生、随 candidate 事务；结构变更只重建受影响键的组 | 2.1、4.2、4.8 |

由此连带的变更：

- **不再改 Loader**：原“Loader 块内 Morton 排序”作废（排序会被交换删除打乱，且不是稳定身份），排序移到 GpuScene 组索引的键内。
- **A-Q2 关闭**：序号不能当组。
- 主视图快照相关流量推算改为约 **0.38 GB**（计入组表、逐实例测试和过滤流量）。

**开工第一步（纯 CPU，不改生产代码）**：

| 编号 | 内容 | 状态 | 不过怎么办 |
| --- | --- | --- | --- |
| A-Q1 | 对全量 Release 跑 `geometryTraversalPlan` + 分页合并，给出主/光/透明/捕获各 role 的批数、`maxDepth` 分布、种子总数 S，算批固定成本（每批 4 + 2·maxDepth 个派发 + 1 个过滤 pass；主视图另加 packet 与全屏 render pass） | 未算 | > 1 ms 且空批不能零成本 → 停问（需改批结构） |
| A-Q2 | 序号能否当组 | **已关闭：不能** | — |
| A-Q3 | 光视图稳态的过滤 pass（S × 16 B）与批派发能否归零 | 依 A-Q1 | 需要光视图 GPU 生成种子 → 停问 |
| A-Q4 | 光视图是否读主相机量 | **已关闭：不读**；补写绑主相机 + 断言 | — |
| A-Q5 | `FrameProgramLowering.ts:270 / :918 / :1337 / :1716` 是否传递依赖光视图；`transparentGeometryResources` 是否被早于和晚于光视图的节点同时使用 | 未核对 | 存在同时依赖 v1 与 VSM 的读者、无法拆分 → 回设计 |
| A-Q6 | 实例包围体 ⊇ 所有根节点包围体 | 未核对 | 不包含且 Cook 侧无法修正 → 回设计 |
| A-Q7 | CPU 对 207 万实例算键、排序、建组的耗时 | 未测 | 超启动预算 → 按 cell 分片，跟随 Loader 分批激活；分片后仍超 → 回设计 |

**推算预期值（验收对照）**：

| 项（dense-forest） | 现状 | A 之后 |
| --- | --- | --- |
| 主视图快照实例 | 2,068,190 | 546,767（逐实例） |
| 主视图逐实例测试 | — | 696,791（组粒度） |
| 主视图 wave 0 线程 | 2,068,190 × 根数 | 546,767 × 根数 |
| 主视图快照相关流量 | 1.06 GB | 约 0.38 GB |
| 光视图稳态根访问 | 207 万 | 0（过滤 ≥ 33 MB 与批派发仍在） |
| 新增常驻显存 | — | 约 35 MB |
| 新增 CPU 内存 | — | 槽→组 8.3 MB |

其他机位快照实例（逐实例）：terrain-far 77.2 万、trunk-near 40.5 万、dense-pan 57.0 万、canopy-up 4,847。A 不减少视野内实例数，单靠 A 不能让全量达标（设计 4.10）。

**集中验收**：

| 项 | 口径 | 判定入口 / 证据 |
| --- | --- | --- |
| 开工前置 | A-Q1、A-Q5、A-Q6、A-Q7 全部有结论，不过的按上表处理 | CPU 脚本，数据在 `.local/validation/` |
| 正确性（硬门） | 改前改后 VisibilityKey、深度、VSM 各 clip 的差异 ≤ 改前 A/A；覆盖 8 标准机位、`composite-pine-offscreen` / `overlap`、`dense-pan` 运动 | `v0-run.mjs` quality / composite + `compare-shadow-clip.mjs` 口径；同 Release、同协议；先跑改前 A/A 定基线 |
| 补写与各 role（硬门） | 画外投射者判例（主相机转开、投射者全在画外，阴影不变）；透明前向、透明接收者需求 / 局部光各一判例（原 GI 捕获已删除，无此调用者） | 同上 + 专用机位 |
| 截断与完整性（硬门） | 全部采样 `traversalDropped`、`packetDroppedTriangles`、`failedStatus` 为 0；A-Q6 断言全量通过 | `traceWork` |
| FrameGraph（硬门） | {VSM 开/关} × {透明 开/关} × {AO 档位} 全部编译通过，无环、无多写者；确认 FrameGraph 有环检测，没有则补图编译单测，漏改读者时直接报错 | 单测 |
| 工作量 | 快照实例数、逐实例测试数、wave 0 线程数、主/光 `visitedNodes` 与推算偏差 ≤ 15% | `traceWork` + 新增计数 |
| 性能 | 快照 scope 245 与光视图选择 scope 的降幅与可见比例一致；整帧 GPU 中位/p95，3 轮交错；裁剪林 15k/30k/60k/120k 不回归 | `v0-run.mjs timing` |
| 生命周期 | append / remove（交换删除）/ reconcile / patch 后，增量维护的组索引与从零重建一致；mutation 中止后索引恢复；View 退出、设备丢失后资源退役且从 CPU 列重建；无陈旧槽被引用 | 单测 + 既有 oracle（`view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster`） |
| 回归 | `tsc --noEmit`、`check:quick`、Node 单测、registry 受影响项 | [验证规则](../VALIDATION.md) |

**退出**：

- **通过**：硬门全过、性能不回归且工作量与推算一致 → 提交，进入 B 的缺口补齐。
- **缩小范围**：正确性过但某个 role（如 capture）不能共享剔除 → 该 role 保留全量快照并写明原因，其余切换。
- **否决**：可重复的漏投射者或时域错配且三种修法无效 → 停问。

**停问**：A-Q1 / A-Q3 超预算；A-Q5 出现无法拆分的双版本读者；需要改 VisibilityKey、实例 ABI、Release 或 VSM 页策略；推算与实测偏差 > 15% 且查明是推算假设错误。

### B：树分档

依赖 A 已提交。凡是用到 A 产品的地方，设计里都标了"依赖 A 4.x"；B 对 A 只增加输入（N1–N5），不改 A 的数据流。

**整卡交付**（数据流按执行顺序）：

1. **整株粗层 Cook**：每原型、每材质，把代表树的零件第 k 级切面按零件变换合并成一个 `CanonicalGeometryAsset`，走 `CookGeometryAssetV5` 产出普通簇 DAG（覆盖保持简化）。Cook 内按三个视向算累计覆盖比，`< 0.95` 的级及更粗的级截断不发布；`E_sw` 写进树表；收据含证书、三角数、字节。装配路径（PART_PROXY / PART_REF）不用。
2. **Release 树映射**：scene 级树表（每树 64 B：原型、树根 id 区间、期望零件数、真实网格 AABB、`E_sw`）+ `eengine-cell-product-v2` 每块一个零件游程段 `(firstRow u16, count u16, tree u32)`；树根是普通 EINS 行，挂树原点所在 cell，model = 粗层；`compose-asset-releases.mjs` 同步搬运并重映射。构建期断言：游程行数 = 期望数、每树有树根、树 AABB ⊇ 零件包围盒。
3. **Loader → GpuScene**：树号随 `addMany` 传入；GpuScene 按**物理槽**写槽→树（`u32 × highWater`）和 CPU 侧树活跃计数，随 candidate 事务提交或恢复。计数达到期望数才置 `complete`；不完整且有树根时强制粗层，没有树根时按现役画零件。
4. **树 pass**（主视图 `begin` 内、A 的组剔除之前，4,008 线程）：`err_px` 只用主相机距离、不用视锥；滞回系数 `h`；写树状态 v2（跨帧）和本帧切换树列表。
5. **档位谓词**：A 的逐实例剔除（主 / 光；原 GI 捕获已删除，无此调用者）先读槽→树与树状态，零件槽要 `expand = 1`、树根槽要 `expand = 0`，判定在读 96 B 源记录之前。光视图补写仍绑主相机；透明 role 经主视图槽位图继承。
6. **VSM 失效输入**：depth bounds 节点内按光视图把切换树 AABB 投影成 `CasterDamage` 追加；脏页 pass 每帧必跑；不 bump `casterRevision`。
7. **删除**：旧装配 ABI（`OegPackV7.ts` 的 `VegetationSections` 导入与 PART_REF 校验、`packPartRefV5`、`VegetationSections.ts` 及 3 个合同测试、`tools/vegetation/cells.mjs`、asset-core 的 `Build/SerializeAssemblyDomainV5` 与 CLI 入口）。不留开关，不留"全部展开"退路。

现有选择、packet、VisibilityKey、NativeSurface、VSM 页策略、时域 owner 不变；切档不加交叉淡入。

**范围**：

- **可改**：
  - asset-core：新增整株粗层 Cook 入口（复用 `CookGeometryAssetV5` 与覆盖保持简化）、证书与收据；删除旧装配 ABI。
  - Release 工具：`compile-asset-release.mjs`、`offline-instance-spool.mjs`、`compose-asset-releases.mjs`（树表、游程段、树根行）。
  - cell 消费者：`loadAssetRelease.ts`、`offline-release-verifier.mjs`、`release-startup-index.mjs`、`verify-offline-scene.mjs`。
  - `GpuScene`：槽→树、树活跃计数、树状态分配，进 candidate 事务与设备丢失重建。
  - `ViewGeometryExecution` 与 A 新增的剔除 shader：树 pass、档位谓词。
  - `VsmDepthBoundsPass`、`vsm_depth_bounds.ts`：切换树 damage、脏页 pass 每帧必跑（**需 B-Q2c 批准**）。
  - `FrameProgramLowering`：树状态、切换树列表的读写声明。
  - 对应单测、FrameGraph 编译单测、oracle。
- **只读**：实例 ABI（`GpuInstanceAbi`、`GpuFrameInstanceAbi`）、VisibilityKey、NativeSurface、时域 owner（TAA、XeGTAO）、VSM 页策略与 `dirtyPageBudget`、A 已定的组索引与数据流（只加 N1–N5 输入）。
- **非目标**：impostor（C；B 只预留 2 位档位与 `E_impostor = +∞`）、地被接管（D）、VSM 排空窗口（E）、交叉淡入、风与编辑。

**开工前置**：

| 编号 | 内容 | 状态 | 不过怎么办 |
| --- | --- | --- | --- |
| B-Q1 | 树表 + cell-product-v2 游程段（推荐，≤ 1.6 MB）或 EINS0002 加列（8.3 MB） | **需批准** | 不批 → B 不能开工 |
| B-Q2 | (a) 不改实例 ABI / VisibilityKey，确认；(b) 对 A 的新增需求 N1–N5；(c) VSM 失效输入扩展 | **需批准** | (c) 不批 → 切档后阴影错配，B 不能开工 |
| B-Q4 | A 落地后测每 10 万（快照 + wave 0）实例的毫秒斜率 | 依赖 A | 斜率 × 30.8 万 ≤ 0.9 ms → B 只保留树映射、并入 C，停问 |
| B-Q5 | pine_01、silver_fir_01 跑真实整株粗层：三角数、字节、各级三向覆盖（并入 B-Q3 覆盖证书）、`E_sw` | 未核对（纯 CPU） | 多数大树原型证书不过且 B2 超预算 → 停问（路线 3 或放弃） |
| B-Q6 | 沿 `dense-pan` 按 D 口径算每帧切换树数与脏页上界，冻结 `h` | 未核对（纯 CPU） | 超 E 预算 → 加大 `h`；仍超 → 停问 |
| B-Q7 | `rg` 全量确认 PART_REF / `VegetationSections` 无生产消费者 | 未核对 | 有生产消费者 → 回设计 |
| B-Q8 | 新树根行 `MotionInvalid` 初值（原 GI 捕获已删除，无此调用者） | 未核对 | — |
| B-Q9 | 粗层存储预算 0.46–1.8 GB（现有几何页 208 MB） | **需批准** | 不批 → 降 k 或缩原型范围，仍超 → 停问 |

**推算预期值（验收对照）**：

| 项 | A 之后 | A + B1 |
| --- | --- | --- |
| dense-forest 主视图快照实例 | 546,767 | 239,363（−56.2%） |
| terrain-far 主视图快照实例 | 771,725 | 303,635（−60.7%） |
| dense-forest 每帧展开 | — | 39 棵树 / 44,018 零件 / 1,062 树根 |
| dense-forest wave 0 实例 | 546,767 × 根数 | 239,393–246,827 |
| 主视图快照相关流量 | 约 0.38 GB | 约 0.23 GB |
| 新增常驻显存 | — | 约 8.6 MB |
| 粗层盘上存储 | — | 0.46–1.8 GB（B-Q5 定） |
| 脏页 pass | 只在 caster 变化时 | 每帧 49 个工作组 |

B2（D ≥ 128 px 展开）：dense-forest 455,297（−16.7%），terrain-far 615,081（−20.3%）。B1 后快照的 81% 是地被（归 D）。按带宽下界 B1 只省 0.35–0.54 ms，**小于** p95 波动约 0.9 ms，所以 B-Q4 是开工门（设计 5.10）。

**集中验收**：

| 项 | 口径 | 判定入口 / 证据 |
| --- | --- | --- |
| 开工前置 | B-Q1 / B-Q2 / B-Q9 已批；B-Q4–B-Q8 有结论 | CPU 脚本，数据在 `.local/validation/` |
| 互斥（硬门） | 每 View 统计"每树通过谓词的表示数"，`= 2` 与"树根已活跃但两种都不过"的树数为 0；8 机位 + `dense-pan` + 启动期部分激活 | 新增计数器 + `traceWork` |
| 跨 View 一致（硬门） | 主视图与光视图按树的档位差异数为 0；画外投射者判例（转开相机，阴影树档不变） | 同上 + 专用机位 |
| 正确性（硬门） | 展开树区域 Key、深度、VSM 各 clip 差异 ≤ 改前 A/A；粗层树判定器 v2 能量 / 亮度 0.95–1.05（near / mid）；截断为 0 | `v0-run.mjs` quality / composite + `compare-shadow-clip.mjs` |
| VSM（硬门） | 沿 `dense-pan` 走过切换后，缓存页与全量失效重画逐 clip 差异 ≤ A/A；切换脏页数与推算偏差 ≤ 15% | 同上 + 脏页计数 |
| FrameGraph（硬门） | {VSM} × {透明} × {AO 档位} × {GI} 全部编译，无环无多写者 | 单测 |
| 工作量 | 快照实例、wave 0、切换树数与推算偏差 ≤ 15% | `traceWork` + 新增计数 |
| 性能 | 整帧中位 / p95，3 轮交错；改前改后的差大于 A/A 波动才记收益 | `v0-run.mjs timing` |
| Cook | 证书收据、存储收据、构建期断言全量通过 | Cook 收据 |
| 生命周期 | append / remove / reconcile / 中止 / 设备丢失后槽→树与从零重建一致 | 单测 + 既有 oracle |
| 回归 | `tsc --noEmit`、`check:quick`、Node 单测、registry 受影响项 | [验证规则](../VALIDATION.md) |

**退出**：

- **通过**：硬门全过、工作量偏差 ≤ 15%、性能差大于 A/A 波动 → 提交（1–3 个），进入 C 的缺口补齐。
- **缩小范围**：个别原型证书不过 → 该原型不发布粗层、永远展开，收据列出（原 GI 捕获已删除，无此调用者）。
- **否决**：B-Q4 斜率不足 → 只保留树映射、并入 C，停问；B-Q5 多数大树不过且 B2 超预算 → 停问（路线 3）。

**停问**：B-Q1 / B-Q2 / B-Q9 未批；需要改实例 ABI、VisibilityKey 或 Native Shading 合同；需要改 A 的设计（超出 N1–N5）；B-Q5 失败且 B2 超预算；同一问题三种方案不达标；推算与实测偏差 > 15% 且查明是推算假设错误。

#### B 设计复核结论

第一版 §5 写完后，逐条重读 §5 里全部 76 处 `文件:行` 引用（脚本 `.local/validation/vegetation-b-design-20261127/extract-cites.py`、`dump-cites.py`，原文摘录在 `section5-cite-dump.txt`）。

**错误（已修正）**

| # | 原写法 | 源码事实 | 修正 |
| --- | --- | --- | --- |
| E1 | 光视图按页 texel 的误差在 `hierarchy_lod.ts:136-140` | `:136` 是正交误差常量，替换光视图误差的函数在 `:143-152`，注释 `:138-142` | 改为 `:138-152`（2 处） |
| E2 | 普通 cook 的 `dilate` "只在双面时开" | `dilate = twoSided && (borderDilation == TwoSided \|\| cutout)`（`GeometryCooker.cpp:788`） | 写全条件 |
| E3 | PART_REF 在 engine/src 只有 `OegPackV7.ts:374` 一处校验 | 另有 `OegPackV7.ts:483-528` 一组校验、`VegetationSections.ts:656` 上限检查 | 补全行号；删除项同步 |
| E4 | cell 产品直接消费者 7 个（子 agent 清单） | `rg cell-product-v1` 只有写者、`loadAssetRelease.ts`、`offline-release-verifier.mjs`；读 `blocks` 的是 `release-startup-index.mjs`、`verify-offline-scene.mjs`；`asset-package-planner.mjs` 未见直接读取 | 按角色分类；planner 标"未核对" |
| E5 | `Build/SerializeAssemblyDomainV5` "只有离线 CLI 调用" | 还有 `tests/AssemblyDagTest.cpp` | 补上 |
| E6 | `rebuildDepth` 在 `VsmGeneration.ts:160-166` | `rebuildDepth` 是 `:161`，`:162-165` 是 `rebuildDepthRange` | 改为 `:161` |
| E7 | 共享资产循环 `GeometryCooker.cpp:1053-1054` | 函数签名在 `:1055` | 改为 `:1053-1055` |

**子 agent 回报项（已重读确认）**：`AssemblyCook.h:112-128`（`AssemblyDomainInputV5`，实例结构 `:90-93`）；`cli/main.cpp:411`、`:429`。

**仍标"未核对"**：默认 VSM 图集尺寸（3,136 槽 = 49 组只核对了公式 `VsmCapabilities.ts:87-88`）；新树根行 `MotionInvalid` 初值（B-Q8）；Pine 原型材质数（每树 1–8 根的上下界）；`asset-package-planner.mjs` 是否间接消费 cell。

**连带改正的旧设计**：2.1"树身份不进 Release"改为"显式身份只在 Cook 侧，Release 只有隐式行序"；2.1"cell 会被流式激活和退役"改为"只有分批激活与 detach，没有流式退役"（`deactivateCellBlocks` 只有合同测试调用）；旧 B1"3.8 万 + 1,100"、B2"27.7 万"按零件原点估算，偏低，改为真实网格 AABB 的 44,018 + 1,062、260,248 + 766。

## 后续模块

进入前各自补齐设计中的缺口清单，不提前锁 ABI。

| 模块 | 进入条件 | 预先确定的判据 |
| --- | --- | --- |
| **B · 树分档** | 见[卡 B](#b树分档) | 见卡 B |
| **C · 远景 impostor** | B 已提交；C-Q1–C-Q3 补齐；若需 `frag_depth` 等合同扩展，获用户批准 | 图集 ≤ 80 MB；画质判据为对原树的覆盖能量与亮度比（`0.95–1.05`），不满足则该原型保留粗层 |
| **D · 地被与地形交接** | A 已提交；D-Q1–D-Q4 补齐 | 接管半径约 30 m：近处实体 dense-forest 约 5.7 万（逐实例）；60 m 已近全量视锥地被（18.5 万），不作退路；接管区地被几何工作为 0、不露裸地 |
| **E · VSM 缓存与整场景验收** | A–D 已提交 | 在现役页缓存与脏页预算上解决批固定派发与失效期全量读（E-Q1/E-Q2；原 GI 捕获已删除，无此调用者）；全量 8 机位整帧 GPU `≤ 16.6 ms`、运动路径 `p95 ≤ 20 ms`，失效窗口有界 |

## 决策记录

| 日期 | 决定与理由 | 证据 |
| --- | --- | --- |
| 2026-11-27 | V0 可证否决后重选路线：瓶颈是实例数；采用实例组层级 + 树分档 + impostor + 地被交接；地被保留作者摆放；远景 impostor 为主、体素备选 | [设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md) · [日志](vegetation-log.md) |
| 2026-11-27 | 推进纪律：每模块先按源码推算成本与上限，再实施；不再以实验探索方向 | 同上 |
| 2026-11-27 | 设计按源码重写：光视图补写快照；种子处理放在 `selectBatches` 内；地被接管按实例计数（组粒度高估一倍） | 设计第 2–4、7 节 |
| 2026-11-27 | 源码复核后修正 A：组改为按物理槽建、GpuScene 派生、随 candidate 事务（撤回“Release 块内序号区间 + Loader 排序”，交换删除使序号不稳定）；种子按槽位图过滤（撤回按组区间拷贝，页边界与序号对不齐）；光视图写 `frameInstances` v2 并逐个改线读者（避免 FrameGraph 环）；正确性判据改为 ≤ A/A | 设计 2.1–2.6、4.1–4.6；本页[复核结论](#a-设计复核结论) |
| 2026-11-27 | B 写透到可审批：选定路线 1（树根作为实例行 + 主相机距离的每帧树 pass + A 逐实例剔除内的档位谓词，全部 View 读同一份树状态）；否决 PART_REF（快照不省、跨 View 档位不一致、恢复退休链）；路线 3（零件 ↔ impostor）留作 B-Q5 不过时的退路；树映射推荐 scene 级树表 + cell-product-v2 游程段；切档自带 VSM damage 输入。B1 带宽收益低于噪声，B-Q4 作开工门 | 设计第 5 节；本页[B 复核结论](#b-设计复核结论) |
