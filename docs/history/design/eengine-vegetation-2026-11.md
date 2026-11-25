---
id: design/eengine-vegetation-2026-11
state: history
verifies:
  files:
    - engine/tools/asset-core/include/eengine_asset/VegetationFormat.h
    - engine/tools/asset-core/include/eengine_asset/GeometryAbi.h
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/asset-core/include/eengine_asset/AssemblyCook.h
    - engine/tools/asset-core/include/eengine_asset/Cardify.h
    - engine/tools/asset-core/include/eengine_asset/PositionQuantization.h
    - engine/tools/asset-core/src/vegetation/Cardify.cpp
    - engine/tools/asset-core/src/vegetation/AssemblyDag.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/PositionQuantization.cpp
    - engine/tools/asset-core/src/geometry/CookedGeometryDomain.cpp
    - engine/tools/asset-core/src/product/DecodedGeometryProduct.cpp
    - engine/tools/asset-core/src/package/OegPackWriterV7.cpp
    - engine/tools/asset-core/cli/main.cpp
    - engine/tools/asset-core/tests/VegetationFormatV5Test.cpp
    - engine/tools/asset-core/tests/AssemblyDagTest.cpp
    - engine/tools/asset-core/tests/PositionQuantizationTest.cpp
    - engine/src/assets/GeometryAbiV5.ts
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/geometry-product/VegetationSections.ts
    - engine/src/assets/OegPackV6.ts
    - engine/src/assets/GeometryAbiV4.ts
    - engine/tools/vegetation/assembly-manifest.mjs
    - engine/tools/vegetation/scene-assembly-input.mjs
    - engine/tools/vegetation/coverage-descriptor.mjs
    - engine/tools/vegetation/cardify-scene.mjs
    - engine/tools/vegetation/assembly-stage-a.mjs
    - engine/tools/vegetation/quantization-report.mjs
    - engine/tools/vegetation/cells.mjs
    - tools/pine-forest-pipeline/derive-vegetation-manifest.mjs
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - validation/labs/pine-forest/voxel-budget.mjs
    - engine/tests/contract/vegetation-assembly-dag.test.mjs
    - engine/tests/contract/vegetation-assembly-manifest.test.mjs
    - engine/tests/contract/vegetation-cardify.test.mjs
    - engine/tests/contract/vegetation-cells.test.mjs
    - engine/tests/contract/vegetation-format-v5.test.mjs
    - engine/tests/contract/vegetation-pack-v7.test.mjs
    - engine/tests/contract/vegetation-position-quantization.test.mjs
    - docs/specs/oegpack-7.md
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3FoliagePass.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - examples/integrated/pine-forest/main.ts
---

# 植被设计：部件装配 + 视差替身 + 地面层（2026-11）

> 已作废，仅用于追溯，不再指导实现。现行设计见 [多尺度植被设计](../../design/eengine-vegetation-multiscale-2026-11.md)。

本文是植被唯一的设计依据，合并并取代「大规模植被渲染架构设计」与「大规模植被渲染实现设计」两份文档（移入 `docs/history/design/`）。本文只写设计：问题、边界、数据路径、方案取舍、成本与来源。进度、步骤、决策记录在 [植被工作线](../workstreams/vegetation.md)；实测数字只在 [植被实测](../performance/vegetation.md)；测试规则在 [VALIDATION](../VALIDATION.md)。精确字节布局以 `VegetationFormat.h`、`GeometryAbi.h`、`OegPackV7.ts`、`VegetationSections.ts` 和 [OEGPACK 7 格式](../specs/oegpack-7.md) 为准，本文只给入口。

范围：离线 cook 与 OEGPACK 7 已存在；目标写到 M2（运行时部件展开）为止的完整结构，M4–M8（替身、地面层、流式、时域、风）只写到它们与 M2 的接口。下一个模块边界是运行时读取 OEGPACK 7 并展开 `PART_REF`。

## 问题

### 负载

- **Pine Forest**：203 m × 200 m。17 种组合体（1,824 株，每株 181–2,138 个组件、59 万–776 万三角形）、856 株单网格幼苗、约 87 万个微小散布物（苔藓、地被、碎石、蕨、草，0.2–0.4 m）、约 8.4 千个普通物件。原始放置 207 万个顶层实例。
- **几何构成**：按"唯一三角形 × 放置数"计，96.8% 是 6 种 MASK 卡片材质（pine_twig、fir_twig、moss_01 等，`alphaCutoff` 0.5、双面）；唯一卡片三角形约 98 万。
- **现状瓶颈**（[植被实测](../performance/vegetation.md)「Pine Forest 实例下限诊断」）：每个放置一个顶层实例、各自停在自己的 DAG 根上，SSE 拉满时远景仍有百万级 cluster、两千万级三角形；遍历种子数等于放置数。
- **视图与设备**：1080p，RTX 2060 级（验收），WebGPU 核心能力，无硬件光追、无 64 位原子、无 mesh shader、无 bindless。相机持续平移、贴地仰视、远景俯瞰。
- **回归场景**：Zorah（非植被大场景，走普通实例）、sea-island（实体叶片、普通实例，无 hashed MASK）。

### 期望行为

- 远景每株植物的成本是 O(1) 或 0，与其内部部件数无关；部件只在 GPU 遍历内部展开，永不成为顶层实例或进入 CPU 场景。
- 每个像素只由一份表示回答（部件 DAG / 装配粗层 / 替身 / 地面层），切换用同一个随机数逐像素溶解，不出洞、不重叠、不双重阴影。
- 超容量必须完整、可观察：溢出时降级到更粗但闭合的表示，不让植物消失（[native-shading 不变量](../architecture/native-shading.md)）。
- 不引入本帧 GPU→CPU→GPU 控制；每帧 CPU 无逐植物工作。
- 预算（目标值，不是实测；RTX 2060 级，1080p）：分类 + 遍历 ≤ 1.0 ms，三角形光栅 ≤ 3.0 ms，替身 ≤ 1.5 ms。

### 非目标

- 体素层（决定 (27) 已去掉，见方案比较「中景表示」）。
- 硬件光追求交、运行时三角形精确的替身求交。
- Web 运行时 cooker 产出植被段：Web cooker 输出同一种 Product，植被段为空。
- 程序化重新散布：始终保留原始放置。
- 蒙皮植被：风（M8）只预留字段。

## 当前事实（源码，commit `3677a868`）

M0、M1（含切包与 D5 判定）已落地；运行时尚未接入 OEGPACK 7，现役运行时仍读 OEGPACK 6 / 几何 ABI V4（`OegPackV6.ts`、`GeometryAbiV4.ts`）。V5 cook 与 V4 cook 并存，V4 输出未改。

### 模块边界

| Owner | 源码 | 拥有 | 不拥有 |
| --- | --- | --- | --- |
| 装配清单 | `assembly-manifest.mjs`、`scene-assembly-input.mjs`、`derive-vegetation-manifest.mjs`（Pine） | 装配模板、植物行、散布行、`replacedNodes`、`SCATTER_RULE` | 几何 |
| 覆盖率描述符 | `coverage-descriptor.mjs` | MASK 材质 alpha 子程序 → `.ecov` 覆盖率图 | 切割 |
| 卡片几何化 | `Cardify.cpp`（`Cardify.h`）、`cardify-scene.mjs` | UV 空间沿 cutoff 等值线切割、容差标定、part / coarse-layer 模式、`cardify-report.json` | DAG |
| 装配 DAG | `AssemblyDag.cpp`（`SplitAssemblyPartsV5`、`BuildAssemblyDomainV5`、`ValidateAssemblyDomainV5`，`AssemblyCook.h`）、`GeometryCooker.cpp`（`BuildCoarseClusterLodV5`） | 部件拆分、PART_PROXY 第 0 层、装配 / 斑块粗层、`PART_REF` 切换误差 | 写包 |
| 位置量化 | `PositionQuantization.cpp`（`PositionQuantization.h`） | 每域 2 的幂步长、cluster 整数原点、16 bit 偏移 | 域划分 |
| 斑块与 cell | `cells.mjs` | 散布斑块切分、PlantRecord / CellRecord、Release 实例行 | 几何 |
| 写包 | `DecodedGeometryProduct.cpp`（`PackDecodedGeometryProductV5`）、`OegPackWriterV7.cpp`（`WritePackV7`、`ValidateOegPackV7File`）、`cli/main.cpp`（`vegetation-assembly --pack`） | OEGPACK 7 物种包 + 每 cell 包、`vegetation-packs.json`、逐页哈希、包导入 | 运行时 |
| 读包（TS） | `OegPackV7.ts`（`openOegPackV7`）、`VegetationSections.ts`、`GeometryAbiV5.ts` | OEGPACK 7 结构与植被段语义校验 | 发布（未接入） |
| 现役运行时（将被改） | `ViewGeometryExecution.ts`、`view_geometry_selection.ts`、`GeometryTraversalPlan.ts`、`PackedVisibilityPass.ts`、`ShadowGeometryWork.ts` | V4 遍历、帧实例、packet、VSM 遍历 | 植被语义（尚无） |

### 数据路径

```text
源数据（glTF + 身份旁表 / 通用装配识别）
  → 装配清单（JS）+ 覆盖率描述符 .ecov（JS，compileCanonicalMaterial + evaluateCompiledAppearance）
  → 阶段 A（C++ asset-core，离线）
      Cardify → SplitAssemblyPartsV5 → 部件 V5 cook（clod）
      → BuildAssemblyDomainV5（PART_PROXY 第 0 层 + 粗层）→ ValidateAssemblyDomainV5
      → 位置量化 → 斑块 / cell（cells.mjs）
  → 写包（C++，vegetation-assembly --pack）
      PackDecodedGeometryProductV5 → WritePackV7
      输出：物种包（部件 + 装配粗层）+ 每 cell 包（斑块、PlantRecord、CellRecord、PackImport）
      PartInstance 下沉到页数据区（kPartInstancesPerPageV5 = 1024 条一页）
      首帧范围 ≤ kVegetationFirstFrameLimitBytesV5（64 MiB）
  → ValidateOegPackV7File（C++）/ openOegPackV7（TS）
  ╳ 运行时（未接入）：VirtualGeometryResidency → GpuScene → ViewGeometryExecution
      → 主视图 / VSM 遍历 → packet → 光栅 → NativeSurface
```

阶段 B（GPU 烘焙：替身、地面层）与阶段 C（mip、BC 编码）尚未实现；图集与地面段为空，`bakeEnvironmentHash128` 全 0。

### 表示与算法

**格式**。OEGPACK 7 / Product schema 6 / 几何 ABI V5。植被段目录 13 张表（`kVegetationTableCountV5`，目录 `kVegetationDirectoryBytesV5` = 208 B）：AssetToAssembly、Assembly、AssemblyDomain、PartInstance、PartProxy、ImpostorDescriptor、FrameLocation、AtlasPage、GroundTile、Skeleton、ImpostorDepthGrid（`kDepthGridCellsPerSideV5` = 16）、PartInstancePage、PackImport。各表 stride 见 `kVegetationTableStrideV5`。

**体素位是保留位**。决定 (27) 之后体素表示不存在：资产 VOXEL 标志、组 GROUP_VOXEL 标志、装配 `hasVoxel` 位都必须为 0，写包、C++ 读包、TS 读包三处拒绝非 0。当前源码三处都放行（TS 资产掩码 `0x1f`、组掩码 `0xff`，`OegPackV7.ts` 第 31–32 行；写包 `DecodedGeometryProduct.cpp` 第 356 行），正确掩码是资产 `0x17`、组 `0xbf`、装配标志拒绝 bit2。

**卡片几何化**（`Cardify.cpp`）。按 UV 三角形位模式去重；格点全在 cutoff 同侧时整块保留或删除；否则 marching squares 提取等值线、Douglas–Peucker（容差 tol）、丢弃面积 < minArea 的连通块、与精确三角形 Clipper2 求交（1/256 texel 整数坐标，EvenOdd）、earcut 三角化，新顶点按重心坐标插值全部属性，材质改 OPAQUE 保留双面。tol = max(材质标定的纹理空间档位, 世界容差 0.25 mm / texel 世界尺寸)，档位 {0.5 … 3} texel 中取面积加权 IoU ≥ 0.975 的最大档；texel 世界尺寸用放置缩放 p95；minArea = max(2 texel², (0.5 mm)²)。材质增长 ≤ 8 倍为 part 模式（部件 DAG 全用几何化结果），否则为 coarse-layer 模式（部件保留 MASK，只在部件 DAG 最细两级；粗层按代理误差几何化）。

实测（[植被实测](../performance/vegetation.md)「卡片几何化」）：只覆盖 Pine 的 6 个 MASK 材质；IoU 只有 fern 达 0.978，其余 0.890–0.964；粗层三种材质增长 16–30 倍；只有 MASK 域合计增长 3.45 倍满足 ≤ 4 倍。实际约束 part 材质的是 0.25 mm 世界容差，不是 IoU 档位。**正确设计**：IoU 未达标时 cook 失败并报告，不静默退回 0.5 档；验收口径见「最小验证证据」。

**部件拆分**（`SplitAssemblyPartsV5`，按材质域）。同一（网格、图元）是一份部件资产，跨装配共享；< 1,024 三角形的组件按中心 Morton 序贪心合并（累计 ≥ 1,024 或直径超植物尺寸 × 0.15 换组），合并结果烘进装配空间。每域部件实例上限以源码为准：C++ 与 TS 都按 16 位序号限制为 < 65,536。

**装配粗层与 `PART_REF`**（`BuildAssemblyDomainV5`）。
- 每个部件实例 i：E_proxy(i) = 部件终端 cluster 最大自身误差 × 变换最大缩放（向上取整到 f32）。
- 第 0 层只在内存里：按实例分组成 **PART_PROXY 组**（无 cluster，`meshopt_partitionClusters`），误差 G₀ = max(成员 E_proxy, 本组简化误差)；组内每个 `PART_REF` 的 `maxParentError` = G₀。在 [E_proxy, G₀) 之间**只有部件自身的终端 cluster 回答**。存储从第 1 层开始，走 clod 循环（打开 sloppy 回退），误差 = max(子误差, 简化误差)，收敛到 1 个根。斑块第 0 层简化比例 1/8。
- 只有一个终端 cluster 的域：一个终端 PART_PROXY 组（误差 FLT_MAX），`PART_REF` 永不折叠。
- 斑块里 coarse-layer 材质（苔藓、蕨、pine_cover）走 `groundHandoff`：无代理组（`proxyGroup = 0xffffffff`），切换误差 E_h = max(E_proxy, 实例包围半径)，之后由地面层接管。
- 写包：PART_REF 不加任何 base，组叶子加 groupBase，内部节点与根加 nodeBase。内部节点子节点数 ≥ 1 是区分它与 PART_REF 的唯一约定，cook 端满足；校验器必须显式拒绝子节点数为 0 的内部节点。
- 不变量 `ValidateAssemblyDomainV5` 在**序列化之前**跑。序列化把 PART_REF 误差改写成代理组 `parentError`（`GeometryCooker.cpp` 第 1510 行），之后无人复查。**正确设计**：读包侧（C++ 与 TS）对每个 PART_REF 复查 `maxParentError` == 其代理组误差且 ≥ E_proxy，并检查 PART_REF 序号 < 所在域 `partInstanceCount`（当前两侧只查 < 65,536）。

**位置量化**（`PositionQuantization.cpp`）。每个量化域（部件资产、装配粗层、斑块；非植被 Product 整体一个域）步长 q = 2^k 米，k 取不超过该域最细 cluster 误差 1/4 的最大整数；cluster 存 i32 整数原点，顶点每轴 16 bit 偏移，跨度超 65,535·q 时追加高位流；解码 p = (o + offset) × q，共享边逐位相同。误差界依赖坐标量级：约 2.42 km 外 0.125 mm 容差就会超差，因此域原点必须靠近内容；斑块变换只有平移且按 32 m 取整，植被路径风险低。

**斑块与 cell**（`cells.mjs`）。cell 32 m（对角线 > 2 km 时 64 m），只留非空 cell，Morton 序编号；斑块 ≤ 512 实例、≤ 262,144 全细节三角形；斑块平移逐放置校验能精确还原源矩阵（数值相等；−0 会变成 +0，位级不等）。PlantRecord、CellRecord 由 `VegetationSections.ts` 编码器写。

**切包**。物种包装部件与装配粗层，cell 包装斑块、PlantRecord、CellRecord 并通过 PackImport 引用物种包资产。cell 包里的资产序号是"导入偏移 + 本地序号"：读 AssetToAssembly 时必须先减导入偏移再下标（当前 `VegetationSections.ts` 第 637 行直接用全局序号，导入资产与装配同包时合法包会被拒）。只含终端 PART_PROXY 域的包可以没有任何几何格式：PART_PROXY 组不引用格式，校验时不要求其格式号 < 格式数（当前两侧都要求，`OegPackWriterV7.cpp` 第 317 行、`OegPackV7.ts` 第 503 行）。

**校验对称**。C++ `ValidateOegPackV7File` 与 TS `openOegPackV7` 必须是同一套规则：装配表、域表、PartProxy 表、PartInstance 保留字段、目录规范性（TS 已有，C++ 缺）；逐页深度检查（C++ 已有，TS 缺）。每条规则一个双边反例。

### 生命周期

运行时未接入，当前只有离线生命周期。

| # | 项 | 当前（离线） |
| --- | --- | --- |
| 1 | binding | 无：无 GPU 资源 |
| 2 | reset | 无：cook 每次从冻结源全量重跑，各阶段输出带内容哈希 |
| 3 | 容量与溢出 | cook 侧硬上限报错：PART_REF 序号 < 65,536；首帧范围 ≤ 64 MiB（超出拒写，不放宽）；斑块 ≤ 512 实例 / 262,144 三角形；`ValidateAssemblyDomainV5` 失败即中止 |
| 4 | commit | 写包完成并通过 `ValidateOegPackV7File` 后才写 `vegetation-packs.json` |
| 5 | abort / retry | 无：离线工具失败即退出，不留半成品清单 |
| 6 | 异步交错 | 无 |
| 7 | 设备丢失 | 无 |
| 8 | 退役 | 无 |
| 9 | 一次性切换 | 未发生；见「删除边界」M2-1 |

## 目标架构

### 运行时部件展开（M2）

- **发布**：`VegetationScene`（GPU owner）持有 PlantRecord、CellRecord、装配表与植物状态缓冲，随场景发布代次换代；植物的材质域行是普通实例行。
- **分类**：V1 cell 剔除、V2 植物分类（上一帧 HZB）、V2b 当前帧 HZB 复查，每线程一株；状态（DAG / BOTH / IMPOSTOR / OUT）只写在 GPU 状态缓冲，不进 scene flags（否则触发 O(实例) CPU 重算）。
- **GPU 种子**：V2 把种子写成恢复遍的 8 字记录格式，复用 `batch.w != 0` 读原子计数的路径，不新增模式分支。`maxDepth` 用 cook 时静态上界 max(装配域深度) + max(部件深度)，写进 VegetationScene，不来自读回。GPU 批的拒绝区按 `VEGETATION_SEED_CAPACITY` 固定额度，否则份额为 0 会关掉恢复遍。
- **展开**：`select_nodes` 遇到需要细化的 `PART_REF` 时分配派生帧实例槽（同一个帧实例缓冲尾部，`derivedBase = highWaterCount`，通过 uniform 传入），用与 `view_geometry_instances` 同一个构建函数写完整 336 B 记录（`GPU_FRAME_INSTANCE_STRIDE`，含上一帧变换 = 植物上一帧 × 部件、generation、flags）与派生 identity；所有按槽读 identity 的消费者改走 `eengine_instance_identity(slot)`。派生计数只在 begin 清零，首遍槽在恢复遍保持有效；计数读取前 `min(capacity)`。
- **派生区溢出（修正）**：M1-4b 之后第 0 层没有 cluster，[E_proxy, G₀) 区间只有部件本身能画，派生槽满时不展开就会让部件整体消失。正确语义：溢出的 `PART_REF` 由更粗一级（第 1 层粗层 cluster）回答——遍历在该 PART_PROXY 组的父层终止，等价于把该部件的切换阈值临时抬到 G₀ 以上；同时计 `derived_dropped` 并由 RendererCore 提高植被 SSE（延迟一帧消费）。GPU oracle 用缩小的派生容量断言无洞。
- **派生区溢出不出洞（F14，M2-0-9）**：溢出判定在分配之前做（`atomicAdd` 返回值 ≥ 容量即回退，不写越界槽），回退目标固定为该 PART_PROXY 组的父层粗层 cluster，后者在 cook 时保证存在（第 0 层无 cluster，不能作兜底）；同一 `PART_REF` 在首遍与恢复遍的回退结论一致。`derived_dropped` 进植被统计头，RendererCore 下一帧把植被 SSE 乘 1.25（上限 4×，连续 8 帧无溢出后每帧回落 1/8）。
- **种子溢出（修正，M2-0-9）**：`VEGETATION_SEED_OVERFLOW` 的植物不计入 `plant_culled`，单独计 `seed_overflow`；当帧按装配根（最粗粗层）或 IMPOSTOR 回答，不消失；回退手段是提高植被 SSE（与派生溢出共用同一 SSE 控制，取两者较大倍率），不丢植物。
- **角色**：transparent 角色不展开 `PART_REF`（植被已无透明材质），以 role 常量禁用并断言派生计数为 0。
- **VSM**：VSM 的 `ViewGeometryExecution` 与主视图共享 `main.instances`（`ShadowGeometryWork.ts` 第 94–104 行），而且编码在主视图光栅之后。选定：**VSM 不展开 `PART_REF`**，只在 clipmap 级 ≤ `L_mesh` 时用 DAG 并停在装配粗层（闭合，不出洞），粗级用替身（M4）。这样共享缓冲保持对 VSM 只读。（M2-0-9 复核：选"停在粗层"而非"VSM 分视图派生区"，理由见方案比较「派生帧实例」；VSM 的 `select_nodes` 以 role 常量禁用 `PART_REF` 展开，派生计数恒 0。）
- **HZB**：每帧仍只构建一次（体素合并步骤不存在）；植物恢复计数并进现有恢复控制头，条件重建判定同时看主几何与植被恢复，不新增 HZB pass。原计划中 V2b 之后的第二次 HZB 构建已删除（M2-0-9）：V2b 复用主几何当帧 HZB，oracle 断言 `lastBuildCount` 每帧 1。
- **时域门控（修正）**：现在 FSR3 foliage pass、TAA foliage 保护、覆盖率帧相位都只在存在 `alpha_method === "hashed"` 材质时打开；卡片几何化后 Pine 没有 MASK，保护整体失效，溶解带被当成普通不透明表面。正确设计：溶解类片元与替身覆盖率裁剪片元由 `native_temporal_seed` 置同一个随机覆盖率位；门控改为"有 hashed 路由 **或** VegetationScene 存在"，FSR3 与 TAA 共用这一判定；`veg_rand` 的帧号与覆盖率帧相位共用 `preparedFrameIndex`，不另立帧号源。溶解带与替身覆盖率裁剪片元都设覆盖率位（M2-0-9），使 FSR3 reactive / TAA 保护覆盖到它们。
- **溶解**：植物处于 BOTH 或绘制距离溶解时，其 cluster 进"溶解"光栅类，片元按 `veg_rand(pixel, frame, plant_seed, channel)` 丢弃；只有溶解带植物付代价。
- **查询**：GI SDF、世界光线、几何查询只看装配粗层的一级查询割，不展开部件。

### 交给后续模块的接口

- **M4 替身**：ImpostorDescriptor / FrameLocation / AtlasPage / ImpostorDepthGrid 表已在格式里；运行时 = 保守深度网格两遍（A 遍写深度不写 `frag_depth`，B 遍深度 equal 只对胜出植物做完整步进），16 个对数深度桶前到后。`τ` 因去掉体素往近推，由 M4 闭合测量标定。
- **M5 地面层**：GroundTile 表已在格式里，字节布局与烘焙规则尚无设计；`groundHandoff` 域的切换误差 E_h 是唯一接口。
- **M6 流式**：图集基础级常驻、完整级按需；上传按每帧字节上限进帧。
- **M7 时域**：植被场景默认开 TAA + jitter（Pine 当前 `temporal_jitter_enabled = false`）；表示变化只降历史权重。
- **M8 风**：Skeleton 表与部件骨骼字段已预留。

## 方案比较

### 层级表示

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 每放置一个顶层实例（现状） | 不采用 | 种子数 = 放置数（207 万），远景每实例至少一个根 cluster（植被实测「Pine Forest 实例下限诊断」） |
| **装配（部件微实例化）+ 粗层 PART_PROXY** | **选定** | 部件跨装配共享，远处整株收敛到 1 个根；顶层单位降到 18,459（切包产物） |
| 部件进 CPU 场景 | 不采用 | 近处部件数十万，进 CPU 会让发布与 mutationSerial 按部件增长 |

### 中景表示

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 体素层（计算光栅两遍 / 硬件屏幕四边形） | **放弃（试过）** | 平台试验 X2：100 万砖计算两遍 3.1–6.1 ms，屏幕四边形最快 1.4 ms，均超 1.0 ms（植被实测「植被平台试验 X1–X3」）；M1-9 `voxel-budget.mjs` 在 Pine 切包产物 8 个视角上最差 6,395,886 砖（判据 ≤ 50 万），三角形 / 砖比 0.15–0.74（判据 ≥ 4），决定 (27) |
| **装配粗层三角形 + 替身** | **选定** | 中距离苔藓体积感变弱由地面层与替身承接 |

### alpha 卡片

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 保留 MASK | 不采用 | 96.8% 场景几何是卡片，alpha 测试拖慢光栅并破坏粗层简化 |
| **cook 时沿 cutoff 等值线切成实体几何** | **选定** | 材质 UV 不变，复用原生材质；增长不达标的材质退 coarse-layer 模式 |
| 逐三角形 ×8 上限、超出加倍重切 | 不采用（保留为默认关闭的安全阀） | 按材质标定容差更稳定 |

### 替身光栅

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 代理盒 + 片元步进写 `frag_depth` | **放弃（试过）** | X1：写深度后片元慢 2.6–14.7 倍 |
| **保守深度网格两遍，不写 `frag_depth`** | **选定** | X1c：2000 株 1.0–1.3 ms，与绘制顺序无关 |
| 每像素混合 3 帧 | 不采用（只用于 TAA 关闭档） | 重影与发糊；随机选一帧交给 TAA |

### 格式与切换

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| **一次升级 OEGPACK 7 / schema 6 / ABI V5，含位置量化** | **选定** | 卡片几何化本就需要全量重 cook |
| 保留 OEGPACK 6 / V4 读取 | 不采用 | 仓库规则不留 A/B bridge |
| 单包 | **放弃（试过）** | Pine 全量 266.8 MiB，首帧 124.7 MiB 超 64 MiB 上限（植被实测「OEGPACK 7 写包」） |
| **物种包 + 每 cell 包，PartInstance 下沉页数据区** | **选定** | 物种包首帧 10.1 MiB，cell 包首帧最大 6.4 MiB（植被实测「OEGPACK 7 切包」） |

### 派生帧实例

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 改遍历记录 / `ViewClusterRef` 携带部件 | 不采用 | 记录第四字已被恢复模式占用；下游全部要改 |
| **同缓冲尾部派生区 + 同一构建函数** | **选定** | 下游只读 `instances[slot]`，无需感知部件 |
| VSM 分段派生区 / VSM 自持实例缓冲 | 不采用 | 前者多一套计数，后者多一次 snapshot 与 336 B × N 显存；VSM 停在粗层已闭合 |

### 其余实现决定

| 决定 | 结论 | 理由 |
| --- | --- | --- |
| cook 分三段（几何 C++ → GPU 烘焙 → mip/BC/写包 C++） | 选定 | 烘焙必须与运行时同一套原生材质程序；离线 C++ 无 GPU |
| 散布斑块无替身 | 选定 | 每块都不同，约 2,152 块逐个烘替身不可承受 |
| 变换保留 3×4 矩阵 | 选定 | SmartImposter 实测四元数记录慢约 5% |
| stash 中的根批次修复 | 不采用 | 植物级种子远小于节点容量；与植被 SSE 回退形成两套溢出控制 |
| 重复子树内带 `EXT_mesh_gpu_instancing` 的网格节点（S1，用户授权代为决定） | 不当作装配部件，连同其子树保持普通节点，按实例变换输出散布；实例化节点读不到实例变换时报错 | 稳定优先：实例化节点本身就是成千个实例，并入部件会丢几何；报错比静默丢弃安全。影响：只改变含此类节点的输入，Pine 现有输入不含，清单不变 |
| 实例访问器按 `componentType` / `normalized` 解码（S2，用户授权代为决定） | 支持 float 与归一化 byte/ubyte/short/ushort（glTF 2.0 解码公式，有符号取 max(c/max,−1)）；非归一化整型拒绝 | glTF 与 EXT_mesh_gpu_instancing 允许归一化整型 ROTATION/SCALE；非归一化整型不是合法 TRS，拒绝比误读安全 |
| stage-a `c` 行十进制兼容（M2-0-5，用户授权代为决定） | 写出用 f32 位模式 `0x????????`；读取仍接受十进制 | 稳定优先：手写测试 job 不失效。影响：位精确只对新写出的 job 成立 |
| stage-a `c` 行拒绝 NaN / Inf（M2-0-5，用户授权代为决定） | cooker 读 `c` 行遇 NaN/Inf 报错 | 从入口挡住非法变换。影响：此前可能被静默接受的坏输入现在 cook 失败 |
| 派生溢出 SSE 控制参数（M2-0-9，用户授权代为决定） | 溢出帧下一帧 ×1.25，上限 4×，连续 8 帧无溢出后每帧回落 1/8；种子溢出共用此控制 | 稳定优先：乘性升、缓慢降避免 SSE 振荡；共用一套控制避免两套回退互相打架。影响：溢出时远处细节变粗但不出洞；参数由 M2-5 闭合测量复核 |
| VSM 停在粗层而非分视图派生区（M2-0-9，用户授权代为决定） | VSM 不展开 `PART_REF` | 稳定优先：共享 `main.instances` 对 VSM 保持只读，不新增计数与显存；阴影细节损失在 clipmap 粗级本就不可见。影响：近景阴影用装配粗层轮廓 |
| 派生容量缩小 oracle 暂不注册（M2-0-9，用户授权代为决定） | `engine/tests/oracle/vegetation-derived-overflow-gpu.mjs` 入库，契约测试只检查加载与断言清单，M2-5 运行时落地后再注册进 `tools/gpu-oracle/registry.mjs` | 运行时尚无 VegetationScene，提前注册会让 GPU 门禁必然失败。影响：M2-5 须注册并真跑 |
| V4 cook golden 门禁形态（M2-0-6，用户授权代为决定） | 清单 `engine/tests/fixtures/v4-cook-golden/manifest.txt` 记 4 场景（cornell / dungeon / venicemask / sponza）918 个文件的 sha256，按相对路径码元排序、LF；门禁 `engine/tests/contract/v4-cook-golden.test.mjs` 只比对、列出增删改文件；更新须显式 `node tools/v4-cook-golden.mjs --twice --update`（先证两次 cook 一致再写）；4 场景并行 cook；cooker 或场景源缺失时跳过而非失败 | 稳定优先：逐字节比对不放宽，测试永不自动重写清单；并行使门禁约 45 s，落在 test:node 单文件 90 s 预算内。影响：任何改变 V4 输出的改动都须同时提交新清单并在提交信息说明；无原生 cooker 的环境不覆盖此门禁 |
| M2-1 四段拆分（1a/1b/1c/1d，用户授权代为决定） | 1a：range 类搬到中立模块 `OegPackRange.ts`（V6 处 re-export）并给 `OegPackV7` 补齐与 `OegPackV6` 同形的运行时接口，运行时不切换；1b：ABI V5 / Web cooker 升级，V4 golden 改为 V5 golden；1c：切换前的其余增量；1d：单个提交内切换运行时并删除 V6/V4 读取 | 稳定优先：前三段只增不破坏现役路径，每段都能独立过检查；删除仍集中在一个提交，符合“删除边界”。影响：V4 golden 在 1b 改为 V5 golden；Zorah / Pine / 夹具在 1d 重 cook；`OegPackV6Error` 名称暂留到 1d |
| M2-1b 普通 cook 切换方式（用户授权代为决定） | 原生 cooker 新增 `--pack-format 6` / `7`，默认仍为 6；7 走 `CookAndWriteSceneV7`：每个唯一资产 `CookGeometryAssetV5` + `WritePackV7`（无植被段、无 mesh SDF），量化步长按 §3.5 取 0.125 mm ÷ 选区最大放置缩放；只支持直接 glTF 输入（domain list / canonical 输入到 1d 再迁）。`cook-offline-scene.mjs --vegetation` 调 stage A，`--pack` 写物种包与 cell 包。新增 V5 golden（`tools/v5-cook-golden.mjs`，同 4 场景，逐字节，另对每个包跑完整 `validate`），与 V4 golden 并存到 1d | 稳定优先：默认不变，现役 V6 路径与 V4 golden 不受影响；V5 输出先有逐字节门禁再切换。影响：V7 普通包暂无 mesh SDF（GI 在 1d 前仍读 V6）；Bistro 等 domain-list 场景 1d 前仍只能出 V6 |
| M2-1c 拆为 1c-i / 1c-ii（用户授权代为决定） | 1c-i 只动原生侧：拆出纯内存的 `BuildOegPackV7Bytes`（`OegPackBuilderV7.{h,cpp}`，不依赖 windows.h 与文件系统，可编进 WASM），`WritePackV7` 改为文件 sink 调同一核心；`--pack-format 7` 支持 canonical 输入与显式 `--position-step-log2`。1c-ii 再做 Web cooker V5 链路、ABI 13 与 `consumer.ts:67` 版本断言。 | 原生改动先由 V5 golden 逐字节把关（1c-i 实测不变），Web 侧只增加 | ABI 13 和过期断言留到 1c-ii；1c-i 不改 Web cooker |
| Web V5 页编码坚持与原生逐字节一致（用户授权代为决定） | 两份 Web cooker WASM 都编进 zstd 压缩器，Web V5 输出与原生 `--pack-format 7` 对同一输入逐字节一致 | 保留原始要求，避免以后出现两套页编码 | WASM 体积增长；1c-ii 实测后单份 WASM 增长超过 300 KB 就回报调度员重新评估 |
| V7 显式量化步长参数（用户授权代为决定） | 原生 `--position-step-log2 <k>`（步长 2^k m，k ∈ [−40, 0]），只在 `--pack-format 7` 下有效，作用于本次 cook 的每个资产；不传时仍按 0.125 mm ÷ 最大放置缩放选。canonical 输入按单位放置 cook 一个原型 | Web 侧拿不到原生的放置信息，需要显式传步长才能和原生对齐；默认规则不变，现有输出不变 | domain list 仍只出 V6，到 1d 迁移 |
| M2-1c-ii WASM 体积（用户授权代为决定） | 只给 zstd 源加 `-Oz`，并排除 dfast / greedy / btopt / btultra 块压缩器（只留 9 级用到的 lazy / lazy2 / btlazy2）；decompress 保留（builder 校验 zstd 帧头）。cooker 其余代码优化级别不变 | 初版增长 +439,423 / +440,327 B，超过 300 KB 上限；优化后 single 833,238 B（+247,339）、threads 859,693 B（+248,254），符合原口径。逐字节一致由 `web-native-v7-parity` 判定 | 无 |
| M2-1c-ii 一致性判定口径（用户授权代为决定） | 严格 SHA-256 一致使用二进制精确网格夹具（坐标与法线都是二进制有理数，测试内生成 GLB，再经原生 `--canonical-output` 得到 OECAN003，不提交二进制文件）；opaque-part 在 k=-14 下的已知差异单独钉死：页 1 偏移 40（组头 `parentError`）Web 0x3d9b42d5 / 原生 0x3d9d1fb5，包长 18,926 / 18,927，其余页逐字节一致 | 已知缺口，不是放宽标准；差异变多、变少、移动或消失都会让测试失败 | M2-1c-iii：两端改用确定性实现消除差异 |
| M2-1c-iii opaque-part 差异根因与修复（用户授权代为决定） | 根因不在 meshoptimizer：两端简化器 `error` 逐位相同（组 0 0x3cd9ee01、组 1 0x3d718406）。分歧在 `GeometryCoverageError.h` 覆盖误差 BVH：`std::nth_element` 的分区结果由实现定义（MSVC STL 与 libc++ 不同），叶内扫描顺序不同，等距时选中的最近三角形不同，只有组 0 的 coverage 分歧（原生 0x1.8ad9f37a1beedp-6 / Web 0x1.7bf2f2664d5eep-6）；组 1 自身的 coverage 两端相同（都是 0x1.aea2f9c03c4b3p-5），但组 1 的 `parentError` 取子组误差的最大值，继承了组 0 的分歧，因此两端不同。修复：改为 `std::sort` + (键, 下标) 全序，两端结果一致 | 不改编译口径，不改 vendor；只改本仓库确定性实现。影响：原生输出不变（opaque-part 原生包与修复前逐字节相同，V5/V4 golden 不变，未用 --update），只改 WASM 输出 | 无 |

## Cost Card

### 离线 cook 与包

| 项 | 值 |
| --- | --- |
| 字节 | Pine 全量 266.8 MiB；切包后物种包首帧 10.1 MiB，cell 包首帧 ≤ 6.4 MiB；PartInstance 54 MiB 移出首帧（植被实测「OEGPACK 7 切包」） |
| CPU | 粗层 25 s（12 线程，植被实测「粗层第 0 层不存拷贝」）；其余阶段见各节 |
| 理想 / 预期 / 最坏 | 理想：首帧一次范围读取 ≤ 64 MiB；最坏：超上限拒写（不放宽） |

### 派生帧实例（M2，`view_geometry_selection`）

| 项 | 值 |
| --- | --- |
| 增加字节 | 派生区 `VEGETATION_DERIVED_CAPACITY`（默认 65,536）× 336 B = 22 MiB；派生 identity 65,536 × 16 B = 1 MiB；只有主视图一份 |
| 每线程工作 | 每个展开写 336 B + 16 B，一次 `atomicAdd` |
| dispatch | 不新增；`maxDepth` 增加部件深度层 |
| 工作集 | 按实际展开数，不按容量 |
| 最坏 | 满容量时回退到粗层第 1 层并提高 SSE，下一帧恢复 |

### 分类（M2，V1 / V2 / V2b）

| 项 | 值 |
| --- | --- |
| 工作 | 每株一线程；Pine 顶层单位 18,459（切包产物口径），⌈18,459 / 64⌉ = 289 个工作组 / 遍 |
| 字节 | 种子 `VEGETATION_SEED_CAPACITY`（131,072）× 16 B = 2 MiB × 2（A/B）；状态缓冲每株 4 B |
| dispatch | V1 1 + V2 1（间接）+ V2b 1（间接） |
| GPU 时间 | 待测（与遍历合计预算 ≤ 1.0 ms） |

### 遍历（M2）

| 项 | 值 |
| --- | --- |
| dispatch | 每批 4 + 2·maxDepth，首遍与恢复遍各一次；植被 1 个 GPU 批 + 普通实例约 1 个 CPU 批 |
| 任务缓冲 | `VIEW_GEOMETRY_NODE_CAPACITY`（131,072）× 48 B = 6 MiB；拒绝区 ≤ 32 MiB |
| GPU 时间 | 待测 |

### 三角形光栅

近景部件与中景粗层共享 ≤ 3.0 ms 预算；中景三角形量待测（审评按粗层上界推算约 4.7M，未在 GPU 上测），是最高风险项。

## 来源

| 来源 / revision / license | 源阶段 → 本地阶段 | 性质 |
| --- | --- | --- |
| SamG-Coder/SmartImposter `fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d` · MIT（`.local/ref/SmartImposter`） | `impostor.rint::{marchFrame, pickFrame, solid, coverageAt}` → M4 替身 B 遍步进；`impostor.rchit` → 聚合体光照；`bake.rgen` → 替身烘焙语义；`mip.comp` → 覆盖率加权 mip；`rt.glsl::{bandFade, lodRand}` → `veg_rand` 溶解；`catalog.rs::lod_for`、`renderer.rs::{frame_res, update_instances}` → LOD 状态机与帧裁剪；`megaplant_to_mtree.py`（`MERGE_LIMIT`）→ `SplitAssemblyPartsV5`。**不同**：光追求交改为保守深度网格两遍光栅；选帧按植物与帧号；可见度 / AO 不靠光追；图集为 `texture_2d_array` 页池；部件合并按三角形下限 1,024 与直径约束，不按子树三角形上限 | 计划忠实移植（替身部分未落地）；部件合并为参考架构 |
| UE 5.8 / 5.9 Nanite Foliage、Nanite Assemblies 官方文档 | 部件根合并成装配低分辨率层 → 粗层；部件实例为矩阵数组 → PartInstance；体素按误差切换 → 试过后放弃 | 参考（仅文档） |
| Unreal Fest《The Witcher 4》大规模植被 | 卡片 alpha 慢于几何、轻量虚拟实例远处三角形爆炸、点云原子溅射显存流量 → 卡片几何化与 PART_PROXY 粗层的动机 | 参考（观察到的行为） |
| Clipper2、earcut（`vendor/`，账本 GEO-CARDIFY） | 多边形求交、三角化 → `Cardify.cpp` | 直接依赖 |
| meshoptimizer `meshopt_partitionClusters` | cluster 分组 → 第 0 层 PART_PROXY 分组 | 直接依赖（随 clod） |

[Renderer 来源账本](../porting/renderer.md) 的 SmartImposter 行仍写着 `VoxelAttributeBake` 与"烘焙的可见度和 AO 改为体素 DDA"、`AssemblyBuilder.cpp`，与本文不一致：体素属性烘焙已随决定 (27) 不存在，部件合并实际在 `AssemblyDag.cpp`；该行需同步。采用声明缺 GPU oracle 与真实生产者到消费者证据，所以 SmartImposter 不写"已采用"。

## 删除边界

M2-1 一次切换（同一提交）：
- 删除 `OegPackV6.ts`、`GeometryAbiV4.ts`、`GeometryLayoutV4.generated.*`、`geometry-layout-v4.json`；C++ `*V4` 结构改为 V5；布局生成器版本表只留 `[5]`；`GeometryTraversalPlan.ts` 同时移植到 V5 ABI。
- 所有夹具、Pine、**Zorah** 在同一完成标准内重新 cook（Zorah 未重 cook 前无法加载）。
- 无植被的原流程改为输出 OEGPACK 7，`--vegetation` 并入 `cook-offline-scene.mjs`。

M2 部件展开一次切换（同一单元）：V1/V2/V2b、GPU 种子、`PART_REF` 展开、派生区、`eengine_instance_identity`、溢出计数、绑定合并一起落地；不先做派生区再接 producer，也不先把植被移出 CPU 计划再补展开。

不留：A/B bridge、OEGPACK 6 读取、体素格式段与体素组读路径（保留位必须 0）、stash 中的根批次逻辑。

## 最小验证证据

- **模块检查**：`npm run check:quick`、`npm run test:node`（对照已知失败清单）、asset-core C++ 测试（`VegetationFormatV5Test`、`AssemblyDagTest`、`PositionQuantizationTest`）。
- **离线 oracle**（每条 C++ 与 TS 双边）：PART_REF 序号越域、`maxParentError` ≠ 代理组误差、子节点数 0 的内部节点、体素位非 0、导入偏移下标、只含终端 PART_PROXY 域的无格式包（应接受）、装配 / 域 / PartProxy 表语义、逐页深度检查。
- **卡片几何化**：每材质 IoU 与增长写进报告，不达标 cook 失败；验收覆盖 Pine 之外至少一个物种集；目标表（IoU 0.975、增长 ≤ 4 倍）按实测重新标定后写进工作线「目标与验收」。
- **V4 输出不变**：golden 哈希清单入库，取代一次性人工比对（M2-0-6 已落地，见决定表）。
- **放置还原**：stage-a 变换文本用十六进制浮点或 u32 位模式，断言位级相等（当前文本格式丢 −0，只有数值相等）。
- **GPU oracle（M2）**：`vegetation-part-ref` 逐字段比对派生记录与 CPU 参考（含上一帧变换与法线余子式）、容量 + 1 时 `derived_dropped` = 1 且无洞无越界；首遍被拒恢复遍可见时槽号唯一；VSM 开启时主视图派生记录在 VSM 编码前后不变；transparent 派生计数为 0；`vegetation-dissolve` 每像素只有一份表示，TAA 与 FSR3 两档下溶解带像素带随机覆盖率位；最深装配 × 部件组合下 `finish_traversal` status 为 0；HZB `lastBuildCount` 每帧 1。
- **闭合**：`validation/labs/pine-forest/forest-measure.mjs` 同机同会话一次加载、8 个视角 + 运动路径；Zorah 回归；VSM 路径另在 VSM 打开的夹具上验证（Pine 关着 VSM）。

## WebGPU 约束

- **存储缓冲绑定数**：`ViewGeometryExecution.ts` 第 74 行检查 `maxStorageBuffersPerShaderStage >= banks + 9`（13），但 `begin_packet_selection` / `advance_wave` 实际用 14 个（group0 6 + 4 bank，group1 3，group2 1）。检查必须改为 `banks + 10`；M2 新增数据（派生 identity、植物表、`instanceToPlant`）并进已有缓冲（派生 identity 放实例缓冲尾部，植物表与装配表并进已有段），每个入口列出绑定计数，在上限 16 的 adapter 上创建管线通过。
- 只用 32 位原子；派生分配 `atomicAdd` 后读数先 `min(capacity)`。
- 不写 `frag_depth`（替身两遍），不依赖 bindless（`texture_2d_array` 页池）、mesh shader、64 位原子、固定 subgroup 宽度。
- BC 压缩依赖可选特性 `texture-compression-bc`（X3 在桌面通过）；无该特性时用 ASTC 页池，同一烘焙源重编码。
- 可见性键、计数、历史 identity 不用 f16。
