---
id: specs/oegpack-7
state: current
verifies:
  files:
    - docs/design/eengine-vegetation-2026-11.md
    - docs/workstreams/vegetation.md
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/asset-core/include/eengine_asset/MeshSdfFormat.h
    - engine/tools/asset-core/include/eengine_asset/GeometryCooker.h
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/generate-geometry-layout.mjs
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/src/assets/GeometryAbiV4.ts
    - engine/src/assets/OegPackV6.ts
    - engine/src/assets/geometry-product/GeometryProductV1.ts
    - engine/src/assets/geometry-product/GeometryRootDirectory.ts
    - engine/src/assets/geometry-product/VirtualGeometrySceneSourceV1.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/gpu/GeometryGroupReadiness.ts
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/primary_surface_identity.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/gpu/GeometryQueryDirectory.ts
    - examples/integrated/pine-forest/main.ts
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
---

# OEGPACK 7 格式

从植被实现设计（现为 [历史文档](../history/design/eengine-vegetation-implementation-2026-11.md)）拆出；当前设计见 [植被设计](../design/eengine-vegetation-2026-11.md)；格式事实只记在本页。


所有多字节字段都是小端。下表里的"偏移"是相对记录起点的字节偏移。

### 1 文件头（352 B，原 288 B）

保留 `OegPackHeaderV4` 的前 288 B 语义（字段名改为 V5），`formatMajor = 7`，`headerBytes = 352`。在 288 之后追加：

| 偏移 | 类型 | 字段 |
|---|---|---|
| 288 | u64 | `vegetationSectionOffset` |
| 296 | u64 | `vegetationSectionBytes`（0 表示没有植被段） |
| 304 | u64 | `atlasBlobOffset` |
| 312 | u64 | `atlasBlobBytes` |
| 320 | u64 | `groundBlobOffset` |
| 328 | u64 | `groundBlobBytes` |
| 336 | u8[16] | `bakeEnvironmentHash128`（阶段 B 的环境哈希；没有烘焙时全 0） |

`static_assert(sizeof(OegPackHeaderV5) == 352)`。粗层包不单独占头部字段，复用 bootstrap 页（§3.9）。

前 288 B 里偏移 272、280 的 `reserved1[2]`（V4 要求为 0）在 V5 改为 `sdfSectionOffset`（u64）、`sdfSectionBytes`（u64，0 表示没有 SDF 段）。该段存储资产空间网格 SDF，内部格式以 [`MeshSdfFormat.h`](../../engine/tools/asset-core/include/eengine_asset/MeshSdfFormat.h) 为准；与运行时 GI 如何组织世界查询和光照无关。

四段范围（SDF、植被、atlas、ground）的规范形式：长度为 0 时偏移也必须为 0；长度非 0 时偏移 ≥ 352 且 `offset + bytes ≤ fileBytes`。

### 2 资产记录（128 B，布局不变）

字段和 V4 相同。`reserved[2]`（偏移 120、124）继续留给 GPU 的根目录通道，cook 必须写 0。V4 的 `flags`（偏移 116）全部未用，写包和读包都要求为 0（M0-4 核对），所以新位从 0 开始，常量在 `geometry-layout-v5.json` 的 `assetFlags`：

| 位 | 名字 | 含义 |
|---|---|---|
| 0 | `ASSET_PART` | 部件资产（只会经由 `PART_REF` 进入遍历，不会作为实例的根） |
| 1 | `ASSET_ASSEMBLY_DOMAIN` | 装配的一个材质域 |
| 2 | `ASSET_SCATTER_PATCH` | 散布物斑块（也是装配域） |
| 3 | `ASSET_VOXEL` | 这个资产的 DAG 里含体素组 |
| 4 | `ASSET_QUANTIZED` | 位置已量化（OEGPACK 7 里所有资产都会置位；保留这一位用于校验） |

资产和装配的对应关系不放进资产记录，放在植被段的 `AssetToAssembly` 表（§3.8）。

### 3 层级节点（48 B，布局不变，打包字新增一种）

`packedNodeData`（偏移 44）的编码：

| 条件 | 类型 | 位 |
|---|---|---|
| bit0 = 1 | 组节点（不变） | bits 1..24 组 id，bits 25..31 = meshlet 数 − 1 |
| bit0 = 0，bits 28..31 ≥ 1 | 内部节点（不变） | bits 1..27 子节点起点，bits 28..31 子节点数 |
| bit0 = 0，bits 28..31 = 0 | **`PART_REF`（新）** | bits 1..27 = 本装配域里的部件实例序号（cook 限制 < 65,536） |

`PART_REF` 节点的其他字段：
- `boundsSphere`、`bboxMin/Max` = 该部件实例在装配空间里的包围体（部件资产包围体 × 部件变换）。
- `maxParentError` = **切换误差**：部件实例所在 PART_PROXY 组的误差 G₀（替代这个部件的装配粗层从这里开始回答；没有粗层时为 FLT_MAX；斑块里地面层接管的材质为 E_h，见 §5.6 的不变量）。

TS：`hierarchyNodeIsPartRefV5(packed) = (packed & 1) === 0 && (packed >>> 28) === 0`；`hierarchyNodePartInstanceV5(packed) = (packed >>> 1) & 0x07ffffff`。C++ 同名函数在 `GeometryAbi.h`。

### 4 组目录（16 B，布局不变）和组标志

V4 现状（M0-4 核对）：cook 写位 0–5（bootstrap/终端根割、opaque、mask、blend、twoSided、simplificationFallback）；位 6、7 保留（OEGPACK 6 读包时拒绝 `0xc0`）；位 8 是运行时的 `EFFECTIVE`；着色器掩码 `0x1ff`。新增的两位用保留的 6、7，**掩码不变**：

| 值 | 名字 | 含义 |
|---|---|---|
| `0x40` | `GROUP_VOXEL` | 体素组，载荷格式见 §3.6 |
| `0x80` | `GROUP_PART_PROXY` | 部件代理组：没有 cluster，也没有页载荷，只携带误差和包围体，用来表达"粗层 cluster 的更细一级是某个部件" |

常量在 `geometry-layout-v5.json` 的 `groupFlags`。`GROUP_PART_PROXY` 组的 `pageId = 0xffffffff`，`payloadBytes = 0`，不进任何页；它的 `PartProxyRecord` 只存在植被段第 4 张表（§3.8），控制段不存（2026-11-24 改，见植被工作线决策记录 M1-7）。

### 5 顶点格式与位置量化

`VertexFormatRecord`（16 B）：`positionEncoding` 新增取值 **3 = 量化**（2 = F32 SoA 在 OEGPACK 7 里不再出现，因为 I2 要求全部重新 cook）。新增字段 `positionStepLog2: i8`，放在记录的第 12 字节（V4 的 `reserved[0]`），步长 q = 2^positionStepLog2 米。

**流布局**（`geometry-layout-v5.json` 的 `vertex`；偏移是"前面各流的每顶点字节数之和"，乘以顶点数得到流起点，和 V4 同一套规则）：

| 流 | 每顶点偏移 | 宽度 | 内容 |
|---|---|---|---|
| 位置 xy | 0 | 4 | u16 x \| u16 y << 16 |
| 法线 | 4 | 4 | 八面体 snorm16×2（同 V4） |
| 可选流 | 从 8 起 | 每个 4 | 切线、UV0、UV1、颜色（同 V4） |
| 位置 z | 所有 4 字节流之后 | 2 | u16，放在最后，所以前面的流保持 4 字节对齐；载荷总长照旧按 4 字节补齐 |

位置从 12 B 降到 6 B。

切线符号用 SNORM16 保留（`tangentSignEncoding = 2`）时，它的 2 B 流紧跟在 z 之后。`positionStepLog2` 的合法范围是 −24..8（2^-24 m 到 256 m），超出即拒绝。

**meshlet 头 V5**（56 B，原 44 B）：

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0–43 | — | V4 原有字段，不变（vertexCount、triangleCount、flags、vertexByteOffset、triangleByteOffset、refineGroupId、materialId、bboxMin、bboxMax） |
| 44 | i32 ×3 | `positionOrigin`：cluster 整数原点，单位 q |

解码（WGSL 和 C++ 完全一致）：
```
let ip = vec3i(origin) + vec3i(vec3u(ux, uy, uz));   // 整数相加
let p  = vec3f(ip) * q;                              // q 是 2 的幂，乘法精确
```
- 同一量化域里共享的顶点，整数值相同，所以解出的浮点数完全相同，cluster 之间不会裂缝。
- `ip` 的绝对值上限是 2^24：超过时浮点转换不精确。步长由编排层用 `ChoosePositionStepLog2V5(容差, 最大 |坐标|)` 选（取满足 √3/2·q ≤ 容差的最大 2 的幂，再放大到坐标低于 2^24·q），写进 recipe 的 `positionStepLog2`（`positionQuantization = "uniform-pow2-u16-v1"`）；cook 只校验，坐标超界直接报错，不自行改步长。
- **容差（决策记录 M1-5）**：世界空间 0.125 mm（1 m 处 1/8 像素，是卡片几何化轮廓下限的一半），除以该域放置缩放的最大值。
- **量化域**：一个源图元（以及 cook 对它的全部空间切块）是一个域，所有切块用同一个步长，所以切块之间共享的边界顶点解出相同的值；部件、装配粗层、斑块各自是域（见架构设计「位置量化与冷启动」）。原文"整个非植被 Product 一个域"放宽为"按源图元"：不同源图元之间本来就不共享顶点。
- **宽 meshlet**：一个三角形本身就可能跨过 65,535·q（地形的粗层），这时拆 cluster 也没用。这种 meshlet 置 meshlet 标志位 5（`widePosition`，`geometry-layout-v5.json` 的 `meshletFlags`），在所有顶点流之后追加一个高位流（每顶点 u16 hx、hy、hz，6 B），offset = 低 16 位 | 高 16 位 << 16；解码结果不变，所以和相邻 meshlet 不会裂缝。偏移：`geometryPositionHighOffsetV5(count, format) = count × streamBytesPerVertex + 符号位字节`；meshlet 顶点字节 = 上式 + count × 6（宽）后按 4 字节补齐。
- **误差与包围体**：量化后每个顶点最多偏移 δ = √3/2·q。cook 把每个非终端组的误差加上 δ（向上取整），组包围球半径加 δ；meshlet 和组的 AABB 换成解码后位置的精确包围盒。V4 输出不受影响。
- **校验（cook 时可跑，`ValidateQuantizedAssetV5`）**：从序列化字节解码全部 meshlet，检查流在载荷内、宽标志与偏移一致、解码位置在 meshlet / 组 AABB 和组球内、每轴误差 ≤ q/2、组误差 ≥ δ，以及无裂缝——同一个源位置（跨 meshlet、LOD 级、材质域）的所有出现解码出完全相同的位。
- 实现：C++ `GeometryAbi.h`（`QuantizeAxisV5`、`ChoosePositionStepLog2V5`、宽流偏移）、`GeometryCooker.cpp`（`QuantizeDomainV5`、`SerializeGroupV5`、`CookGeometryAssetV5`）、`PositionQuantization.{h,cpp}`（解码与校验）；TS `GeometryAbiV5.ts::decodeMeshletPositionsV5`（WGSL 解码的 CPU 参照）。

### 6 体素组载荷

体素组也用 64 B 的组头（`GroupHeaderV4` 布局），约定：`vertexFormatId = 0xff`，`meshletCount` = 体素簇数（1..128），`meshletHeaderOffset` 指向体素簇头数组，`triangleDataOffset` 指向砖数组，`vertexDataOffset` 指向体素属性数组。

**体素簇头（32 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | f32 ×3 | `origin`：簇原点（资产空间） |
| 12 | f32 | `voxelSize`：体素边长 s |
| 16 | u32 | `firstBrick` |
| 20 | u16 | `brickCount`（1..128） |
| 22 | u16 | `flags`（bit0 投射阴影） |
| 24 | u32 | `firstAttribute`：本簇第一个占用体素的属性序号 |
| 28 | u32 | `refineGroupId`：更细一级的组（语义和 meshlet 的 refineGroupId 相同） |

簇的包围盒放在组目录和层级节点里，不在簇头里重复。

**砖（16 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | u32 ×2 | `occupancy`：4×4×4 = 64 位占用，位序 x + 4y + 16z |
| 8 | u32 | `brickCoord`：10:10:10，砖在簇内的坐标（单位 4s） |
| 12 | u32 | `attributeOffset`：本砖第一个占用体素相对 `firstAttribute` 的偏移 |

砖内第 k 个占用体素的属性序号 = `firstAttribute + attributeOffset + popcount(occupancy 中位 k 之前的位)`。

**体素属性（8 B）**

| 位 | 字段 |
|---|---|
| 0–15 | albedo，RGB565（存 √albedo） |
| 16–31 | 八面体法线 snorm 8:8（平均法线的方向） |
| 32–39 | 法线离散度 unorm8（平均法线的长度） |
| 40–47 | 覆盖率 unorm8 |
| 48–55 | 透射强度 unorm8 |
| 56–63 | AO unorm8 |

### 7 植被段：目录

植被段起始是一个目录，每个子表一条 `{ u64 offset, u32 count, u32 stride }`（16 B），顺序固定：

目录共 176 B。规范布局：子表按下表顺序紧接目录存放，每张表起点 8 字节对齐；`count = 0` 的表 `offset` 必须为 0；表之间不重叠；`Skeleton` 在 M8 之前 `count` 必须为 0。读包时 stride 必须与下表一致。

| # | 子表 | stride |
|---|---|---|
| 0 | `AssetToAssembly`（u32，每个资产一条，0xffffffff 表示不属于装配） | 4 |
| 1 | `AssemblyRecord` | 64 |
| 2 | `AssemblyDomain` | 16 |
| 3 | `PartInstance` | 64 |
| 4 | `PartProxyRecord` | 16 |
| 5 | `ImpostorDescriptor` | 64 |
| 6 | `FrameLocation`（u32） | 4 |
| 7 | `AtlasPage` | 16 |
| 8 | `GroundTile` | 16 |
| 9 | `Skeleton`（预留，count = 0） | 64 |
| 10 | `ImpostorDepthGrid` | 352 |

### 8 植被段：记录

**AssemblyRecord（64 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | f32 ×4 | `boundsSphere`（装配空间） |
| 16 | f32 ×3 | `boundsMin` |
| 28 | f32 ×3 | `boundsMax` |
| 40 | u32 | `firstDomain` |
| 44 | u16 | `domainCount` |
| 46 | u16 | `flags`：bits 0–1 类别（0 树，1 只有叶，2 实体），bit2 有体素，bit3 散布物斑块，bit4 有替身 |
| 48 | u32 | `impostor`（ImpostorDescriptor 序号，0xffffffff 表示没有） |
| 52 | f32 | `lodScale` |
| 56 | f32 | `cullDistance`（米，0 表示不限） |
| 60 | f32 | `queryCutError`：查询割的误差阈值（§6.10） |

**AssemblyDomain（16 B）**：`asset u32`（该材质域的资产）、`firstPartInstance u32`、`partInstanceCount u32`、`material u32`（Product 材质序号）。

**PartInstance（64 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | f32 ×12 | 3×4 仿射（列主序，最后一列是平移），部件空间 → 装配空间 |
| 48 | u32 | `partAsset`（`ASSET_PART` 资产的序号，必须和所在域同材质） |
| 52 | u16 | `bone`（预留，0xffff） |
| 54 | u16 | `flags` |
| 56 | u32 | `proxyGroup`（这个部件对应的 PART_PROXY 组 id） |
| 60 | u32 | 保留，写 0 |

**PartProxyRecord（16 B）**：`group u32`、`domainAsset u32`、`partInstance u32`（`PartInstance` 表的全局序号，不是域内序号）、`error f32`（切换误差，即代理组误差 G₀，装配空间；M1-4b 起第 0 层不存拷贝，见 §5.6）。没有代理组的部件实例（斑块里地面层接管的材质）没有这条记录，`PartInstance.proxyGroup = 0xffffffff`。

**ImpostorDescriptor（64 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | f32 ×4 | `centerRadius`（植物空间包围球） |
| 16 | f32 ×3 | `boxMin`（紧 AABB，代理盒） |
| 28 | u8 | `grid`（每边帧数，8/12/16） |
| 29 | u8 | `mips` |
| 30 | u8 | `class`（0 树，1 只有叶，2 实体） |
| 31 | u8 | `flags`（bit0 有完整级） |
| 32 | f32 ×3 | `boxMax` |
| 44 | f32 | `texelMetres` |
| 48 | f16 ×2 | `frameHalfExtent`（米） |
| 52 | u16 ×2 | `frameRes`（裁剪后每帧的 texel 数，横 / 纵） |
| 56 | u32 | `firstFrameLocation`：基础级 grid² 条，紧接着完整级 grid² 条 |
| 60 | u32 | `transmissionRgb8`（物种平均透射色，RGB8 + 1 字节保留） |

**ImpostorDepthGrid（每帧 352 B）**：保守深度网格（I13）。描述符的第 j 帧在 `firstFrameLocation / 2 + j`（cook 按描述符顺序连续写，所以不需要单独的起点字段）。

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | u8 ×289 | 17×17 个顶点高度，帧空间 [-1, 1] 映射到 0–255，**向观察者方向取整**（保证保守）；值 = 相邻 4 格里覆盖 texel 最近表面的最大值 + 一个量化步长 |
| 289 | u8 ×31 | 保留，写 0 |
| 320 | u32 ×8 | 16×16 位空格掩码（格内没有覆盖 texel） |

**FrameLocation（u32）**：`layer 12 位 | slotX 10 位 | slotY 10 位`，slot 的单位是帧尺寸。同一帧在各级 mip 里位置等比缩放；帧尺寸按最粗一级 BC 块对齐，所以缩放后坐标都是整数。

**AtlasPage（16 B）**：偏移 0 `pool u8`（0 基础级，1 完整级）、1 `codec u8`（0 BC，1 ASTC 预留，读包暂时拒绝）、2 `layer u16`、4 `bytes u32`、8 `blobOffset u64`（相对 `atlasBlobOffset`，一页四种属性连续存放）。按自然对齐排列。

**GroundTile（16 B）**：`cell u32`、`firstPage u32`、`tilesX u16`、`tilesY u16`、`texelMetres f32`。地面页格式：128×128 texel 每页，属性为 覆盖率 + √albedo（BC3）、法线 + 离散度（BC5）、离地高度 + 天空可见度（BC5）。

### 9 粗层包（首帧范围）

粗层包复用现有 bootstrap 机制（组标志 `bootstrap`、资产记录的 `bootstrapPageBegin/Count`、头部的 bootstrap 页号表），不单独占头部字段，也不另建偏移表（2026-11-24 改，见植被工作线决策记录 M1-7）：

- **哪些组带 bootstrap 标志**：非植被资产照旧（完整的终端根割）；装配域和斑块域是最粗 3 级载荷组（`bootstrapLevels = 3`），加上所有没有更粗父级的载荷组；D5 保留体素时，体素根组也带（数据随 M3）。PART_PROXY 组不分页（§3.4），不在任何页里。
- **bootstrap 组集合的校验规则**（2026-11-24 定，C++ `ValidateOegPackV7File`、控制段 / 查询段检查与 TS `openOegPackV7` 一致）：普通资产和部件资产要求 bootstrap 组集合**等于**细化 DAG 的根组集合（与 V4 相同）；装配域和斑块域要求集合**包含**全部根组，并且**向上封闭**（bootstrap 组的每个父组也带 bootstrap 标志）。按层数切出的集合天然满足（父组 `lodLevel` 必大于子组）；从 bootstrap 组出发的可达性检查（无不可达洞）两类资产共用。读包时按资产标志区分装配域 / 斑块域，不依赖 cook 参数 `bootstrapLevels`。
- **PART_PROXY 组不带 bootstrap**（2026-11-24 M1-8 实现决定，用户授权代为决定）：PART_PROXY 组没有页（`pageId = 0xffffffff`），首帧不需要它的载荷；根组判定、向上封闭和资产 bootstrap 页推导都只看载荷组（PART_PROXY 组的入边照算，但它本身不参与集合比较）。`SerializeAssemblyDomainV5` 对 PART_PROXY 组不置 bootstrap（撤销原文"cook 不改"；V4 与普通资产不受影响）。读包时 PART_PROXY 组带 bootstrap 即拒绝。
- **没有载荷组的域**（地面接管的斑块域 `kGroundHandoff` 是 0 组；粗层只剩一个终端 PART_PROXY 组的装配域只有 PART_PROXY 组）：没有页。装配域 / 斑块域在没有载荷组时允许 `bootstrapPageCount = 0`（`groupCount` 可为 0），首帧由 PART_REF 指向的部件资产各自的 bootstrap 页回答；有载荷组的域、普通资产和部件资产仍要求 ≥ 1 个 bootstrap 页。装页核心与读包器只在 V5 路径按资产标志放宽，V4 不变。PART_PROXY 组不由层级叶子到达（它的叶子已换成 PART_REF 子树），层级可达性检查对它豁免，它经由 refine 边到达。
- **Product 配方哈希**：V5 资产的量化步长写在各自的 recipe 里（§3.5），所以同一个包里的资产 recipe 哈希不同。OEGPACK 7 头部的 `recipeHash` 取"步长归零"的 V5 配方（`positionStepLog2 = 0`）的哈希，装页时按它校验一致；每个资产的实际步长由它的顶点格式记录 `positionStepLog2` 给出（2026-11-24 M1-8 实现决定）。
- **层级修补**：组包时 `PART_REF` 节点不加 `nodeBase`（它的载荷是域内部件实例序号，不是节点号），只有组叶子加 `groupBase`、内部节点加 `nodeBase`。
- **SDF 段**（决定 (28)，2026-11-25）：OEGPACK 7 可带网格 SDF 段，段内字节布局与 OEGPACK 6 完全相同（`MeshSdfFormat.h` V1：头、资产记录、brick 表、页目录；页块 kind 2，raw / Zstd）。位置：段目录在元数据内，16 字节对齐紧跟块目录、在植被段之前（`sdfSectionOffset = AlignUp(块目录末尾, 16)`）；SDF 页在全部几何页（以及 PartInstance 块）之后按页序排列，不进首帧前缀。SDF 由**量化前**的精确叶子割生成（与 V6 相同的 `ExtractMeshSdfLeafTrianglesV1` 输入），所以同一输入的 V6 / V7 SDF 段（除页块的文件偏移外）和解码页逐字节一致。校验（C++ `ValidateOegPackV7File` 与 TS `openOegPackV7` 同规则）：长度 0 当且仅当偏移 0、长度 < 2³²−1；段须紧跟块目录且在元数据内；段内容按 `ValidateMeshSdfSectionV1`；页块按序覆盖几何页之后的文件区间，`cursor == fileBytes`。`productId` 不含 SDF，`packContentHash` 覆盖段目录。植被路径（装配域、斑块域）仍不写 SDF：它们没有精确叶子；植被 SDF 由 GI 工作线在需要时补。
- **植被段**放在元数据里：紧跟 SDF 段（没有 SDF 段时紧跟 asset block 目录），16 B 对齐。所以它被 `packContentHash` 覆盖，启动时随元数据 `[0, pageBlobOffset)` 一起读进来。
- **页数据顺序**（从 `pageBlobOffset` 起）：bootstrap 页（页号从 0 起连续，每页几何块、查询块）→ 图集 blob（先基础级 `pool = 0` 的页，再完整级，M4 填）→ 非 bootstrap 页 → 地面 blob（M5 填）→ SDF 页。
- **首帧范围** = `[0, firstFrameEnd)`：`firstFrameEnd` 是最后一个 bootstrap 页块的末尾和最后一个基础级图集页的末尾中较大的一个。C++ 和 TS 按同一规则从页目录、block 目录和 AtlasPage 表算出（不存进头部）；读包校验要求所有 bootstrap 页块、基础级图集页都在范围内，非 bootstrap 页块、完整级图集页、地面 blob 和 SDF 页都在范围外。

启动时一次范围读取 `[0, firstFrameEnd)` 就有第一帧完整画面需要的全部数据。

**首帧上限**（2026-11-24 M1-8 实现决定 (10)，用户授权代为决定）：首帧范围不得超过 64 MiB bootstrap 硬上限，不放宽。Pine 全量单包首帧 124.7 MiB（bootstrap 页块 14.1 MiB，其余是常驻元数据：植被段 56.8 MB、层级节点 50.1 MB，见性能基线 2.14）。`vegetation-assembly --pack` 对超限包在摘要里标 `firstFrameOverLimit: true`，这类包只用于测量，不发布。整改（M1-9 之前）：按空间 cell 切成多个闭合包，PartInstance 表随 cell 流式读取而不常驻首帧。理由：64 MiB 同时是启动范围读取与 CPU 元数据准入的上限，放宽拉长冷启动、挤占流式信用；切包不丢几何，画质不变。

**控制段与查询段（OEGPACK 7，2026-11-24 定）**：两段的字节布局不变，只放宽三条前提，让装配域也走同一套：
- meshlet 头按 56 B（V5）解码；
- PART_PROXY 组的组记录照写（`pageId = 0xffffffff`、cluster 数 0），不占任何 cluster 或查询页记录；
- 装配域、斑块域的资产记录 `sourceTriangleCount = 0`，没有精确叶子（第 1 层 cluster 的 refine 指向 PART_PROXY 组），所以"精确叶子割与源三角形一一对应"对它们自然成立（0 = 0）。它们的查询割按 I15 在运行时用 `AssemblyRecord.queryCutError` 从同一张组图里取，不另建格式。普通资产和部件资产的精确叶子割校验不变。

**写包器与资产来源（M1-7 + M1-8）**：`WritePackV7`（`OegPackWriterV7.cpp`）输入 V5 资产（`CookedAssetV5`：部件与普通资产用 `CookGeometryAssetV5`，装配域用 `SerializeAssemblyDomainV5`，`bootstrapLevels = 3`）加植被段字节，组包由 `PackDecodedGeometryProductV5` 完成（与 V4 共用同一个装页核心，层级修补认得 `PART_REF`，不改它的部件序号）。`ValidateOegPackV7File` 与 TS `openOegPackV7` 按同一套规则校验，并各自算出 `firstFrameEnd`。OEGPACK 7 几何块只用 codec 0 / 1（raw / Zstd），不用 mesh transport（codec 2：它按 44 B V4 meshlet 头解析，读包对 V7 的 codec 2 拒绝）；分块编码、块校验与 Product identity 与 OEGPACK 6 共用（`OegPackBlocks.h`）（2026-11-24 M1-8 实现决定，用户授权代为决定，见植被工作线决策记录）。部件和普通资产的量化步长按 §3.5 的容差（0.125 mm ÷ 该资产放置的最大缩放）选，装配域按装配放置的最大缩放。CLI `vegetation-assembly <job> <out> --pack <dir>` 把一个 job 写成一个闭合的 OEGPACK 7 包（部件、合并部件、装配域依次排列；植被段先只填 AssemblyDomain 与 PartInstance 表），打印 `fileBytes` 与 `firstFrameEnd`（2026-11-24 M1-8 实现决定 (9)，用户授权代为决定）。

### 10 Release 侧表

Release 的实例目录（现有 instance shards）里，植物的每个材质域就是一行普通实例，同一株植物的行连续存放。实例目录 schema 加 1，新增两张表：

**PlantRecord（32 B）**

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | u32 | `firstInstanceRow` |
| 4 | u16 | `domainCount` |
| 6 | u16 | `flags`（bit0 可以用替身，bit1 有绘制距离） |
| 8 | u32 | `assembly`（Product 内的装配序号） |
| 12 | u32 | `cell` |
| 16 | u32 | `seed` |
| 20 | u32 | `tint`：RGB8 色调 + 干枯度 u8 |
| 24 | f16 ×2 | `lodScale`、`cullDistance`（实例级覆盖；0 表示用装配上的值） |
| 28 | u32 | 保留 |

**CellRecord（48 B）**：`boundsMin f32×3`、`boundsMax f32×3`、`firstPlant u32`、`plantCount u32`、`maxCullDistance f32`（0 表示有不限距离的植物）、`firstGroundTile u32`、`groundTileCount u32`、保留 u32。一个 cell 内的植物按（装配类别、装配、Morton 序）排序。

### 11 切包：物种包 + cell 包（2026-11-24 M1-9 前定，用户授权代为决定）

决定 (10) 的落地。Pine 全量单包首帧 124.7 MiB 的来源：PartInstance 表约 869k 条 × 64 B（几乎全是斑块里的散布放置），层级节点里每个部件实例一个 `PART_REF`（48 B）加斑块粗层。这两样都与**斑块**（每 cell 唯一）成正比，与物种（17 个装配、数十个部件，全场共享）无关。

**包边界**（本次一次定完，M2-1 前不再改）：
- **物种包**（1 个）：全部部件资产、合并部件、树装配域（每装配每材质一个域）及它们的 PartInstance。被多个 cell 引用的东西只在这里存一份。
- **cell 包**（每个非空 cell 一个，Pine 61 个，编号即 §5.9 的 Morton 序号）：该 cell 的斑块域及其 PartInstance；斑块的 PART_REF 指向物种包的部件。
- 共享部件放哪里的权衡：每包复制会让每个 cell 包都带上它用到的部件（Pine 斑块用到的苔藓、蕨类、草、地被部件），总体积 ×(引用 cell 数)，并且每个 cell 的首帧都重复这些部件的 bootstrap 页，冷启动读得更多；共享物种包只读一次、常驻一次。代价是包间引用（下面的导入表）。按首帧、总体积、冷启动三项都选**共享物种包**。
- **闭合规则**：一个 cell 包与它导入的包合起来闭合——每个 `PART_REF` / `PartInstance.partAsset` 解析到本包或导入包里的 `ASSET_PART` 资产；物种包不导入任何包，自身闭合。导入深度固定为 1（cell 包只能导入物种包），不允许环。

**格式改动**（OEGPACK 7 唯一一次追加，植被段目录 176 B → **208 B**，子表 11、12 新增；头部不变）：

| # | 子表 | stride | 说明 |
|---|---|---|---|
| 11 | `PartInstancePage` | 32 | PartInstance 表每 64 KiB（1,024 条）一页的 SHA-256 前 16 B + 页起始条目 u32 + 条目数 u32 + 保留 u64（写 0） |
| 12 | `PackImport` | 48 | 被导入包的 `packContentHash`（32 B）、`assetCount u32`、保留 u32 ×3（写 0） |

- **资产序号空间**：`PartInstance.partAsset` 与 `PART_REF` 解出的部件，在"导入包的资产（按导入顺序）→ 本包资产"拼接后的序号空间里取值。物种包没有导入，序号空间就是本包。读包时导入包缺失或 `assetCount` 对不上即拒绝。
- **目录与包级校验的分工**（决定 (17)，用户授权代为决定）：规范目录布局里 PartInstance 表 offset 先写 0、count 照填，写包在页数据区落位后回填绝对偏移；目录解码对它只查 64 KiB 对齐。`PartInstancePage` 按序铺满全表（第 i 页起始 = i × 1,024，末页可短），保留字段必须为 0。blob 位于 `[firstFrameEnd, fileBytes)`、逐页哈希、导入闭合由包级校验（C++ `ValidateOegPackV7File` / TS `openOegPackV7`）完成；解植被段需同时给出 blob。"部件不能是装配域"只对落在本包的序号检查。
- **PartInstance 下沉**：子表 3（PartInstance）的 `offset` 改为**绝对文件偏移**，指向页数据区里的 PartInstance blob，不在元数据里、不在首帧范围内；其余子表仍在植被段内（相对植被段起点不变的规范布局规则照旧，只对子表 3 例外）。blob 不被 `packContentHash` 覆盖，完整性由子表 11 的逐页哈希保证（哈希表本身在元数据里）。
- **页数据顺序**（替换 §3.9 的对应条）：bootstrap 页 → 基础级图集 → **PartInstance blob**（64 KiB 对齐）→ 非 bootstrap 页 → 地面 blob → SDF 页。首帧范围的计算规则不变；校验加一条：PartInstance blob 整体在 `[firstFrameEnd, fileBytes)` 内。
- **块 2b 写包 / 校验细则**（决定 (18)–(20)，用户授权代为决定，C++ 与 TS 逐条一致）：(18) 子表 3 / 11 / 12 归写包所有，调用方目录里三项写 `{0, 0, stride}`；写包把 PartInstancePage、PackImport 追加到植被段末尾，PartInstance blob 起点**正好是** `AlignUp(firstFrameEnd, 64 KiB)`（规范最小位置），回填子表 3 绝对偏移；首帧 > 64 MiB 写包抛错、校验拒绝。(19) `[firstFrameEnd, blob 起点)` 的对齐填充必须全 0，写零、校验非零拒绝。(20) 给出被导入包路径时，导入个数必须等于 PackImport 行数，逐个核对 `packContentHash`、`assetCount`、被导入包自身无导入（深度 1），落在导入包内的部件序号也不得是装配域 / 斑块域；不给路径时只查本包序号。
- **层级节点不下沉**：切包后每包层级节点只剩本 cell 的斑块（Pine 平均 < 1 MB），常驻代价有界；下沉要求遍历在 GPU 上等待层级页，跨越 PART_REF 前就会阻塞，得不偿失。若某个 cell 包首帧仍超 64 MiB，cook 报错而不是放宽（Pine 实测见性能基线）。
- **D5 预留**：体素组就是普通载荷组，按所在资产落在物种包或 cell 包的非 bootstrap 页；体素根组带 bootstrap，随所在包首帧。不另设体素段，不再改格式。

**包清单**（Release 侧，不进 OEGPACK）：`vegetation-packs.json`：`{ schema: "eengine-vegetation-packs-v1", species: {file, packContentHash, fileBytes, firstFrameEnd, assetCount}, cells: [{cell, coord:[x,z], boundsMin, boundsMax, file, packContentHash, fileBytes, firstFrameEnd, assetCount, domains}] }`，cell 序号与 CellRecord 一致。

- **块 2c CLI 切包细则**（决定 (21)–(23)，2026-11-25，用户授权代为决定）：(21) `vegetation-assembly <job> <out> --pack <dir>` 写 `<dir>/species/` 物种包（全部部件、合并部件、树装配域，无导入）与每个非空 cell 一个 `<dir>/cell-<i>/` 包（只放该 cell 的斑块域，导入物种包 1 个）；cell 包装配域的 `asset` 与 PartInstance `partAsset` 都在“物种包资产 → 本包资产”拼接空间里，部件序号即物种包序号。写 cell 包时把物种包路径作为 `importPaths` 交给最终校验。任一包首帧 > 64 MiB 由 `WritePackV7` 抛错、CLI 非零退出（替代决定 (10) 的 `firstFrameOverLimit` 标记）。(22) job 格式扩展：`cell <i> <cx> <cz> <boundsMin xyz> <boundsMax xyz>` 记录按 CellRecord 序号连续出现在斑块之前；`patch <name> <size> <plantScale> <cell>` 第 4 字段为 cell 序号（缺省 = 不属任何 cell，进物种包）。`assembly-stage-a.mjs --layout` 从 `vegetation-layout.json` 的 `cells`（`cells.mjs` 现在写出 `boundsMin/boundsMax`）生成这些记录。(23) 清单字段：`file` 相对 `<dir>`、正斜杠；`packContentHash` 小写十六进制；cell 条目的 `assetCount` 是本包自有资产数，`domains` 为包内校验报告的资产数（与 `assetCount` 相同，留作核对）；包围盒取 CellRecord。清单只列存在的 cell 包，按 cell 序号升序。理由：一个 cell 一次范围读、部件全局一份；清单是运行时准入与 Release 打包唯一入口。影响：画质不变；总体积增加 KB 级包头，首帧按包受限。
- **块 2e oracle 与读包对齐**（决定 (24)，2026-11-25，用户授权代为决定）：(a) CLI `validate <pack> [--metadata-only] [--import <path>]...` 把导入路径按 PackImport 顺序交给 `ValidateOegPackV7File`，给了就做导入哈希 / 资产数 / 深度 1 / 导入装配域不可作部件的检查，个数不符即拒。(b) TS `openOegPackV7` 与 C++ 写包对齐：不带 Assembly 记录的包（cell 包只有斑块域）允许裸域；域 `asset` 按拼接序号解释且必须落在本包自有资产内；斑块 PartInstance 的 `proxyGroup` 可为 INVALID（斑块无 PART_PROXY）。(c) oracle 反例的重算哈希依次覆盖 query、产品哈希、PartInstancePage（子表 11）页哈希、包内容哈希（含子表 12）。理由：C++ 已产出并接受这些包，TS 读侧拒绝是假阴性；导入检查须在 CLI 可达才能做双边 oracle。影响：画质不变；只放宽与 C++ 一致的规则，不新增格式字段。
- **oracle 拒绝规则命中加固**（决定 (25)，2026-11-25，用户授权代为决定）：(a) 首帧 64 MiB 检查在两侧都前移到块覆盖遍历之前，按最后一个 bootstrap query 的 claimed offset+bytes 判定，超限即报首帧规则本身；(b) TS 在解码植被节序号范围前先按 PackImport 解析导入（哈希 / 资产数 / 深度），与 C++ 顺序一致；(c) oracle 每个反例断言 C++ stderr 与 TS 消息都匹配目标规则关键字；首帧超限反例改为只扩 fileBytes、保持 pageBlobOffset 等元数据不动，不再依赖偏移值扫描替换。理由：反例被别的规则先拒会掩盖目标规则回归。影响：画质与格式不变，上限未放宽。
- **无组 cell 包**（决定 (26)，2026-11-25，用户授权代为决定）：只含 0 组斑块域的 cell 包没有几何组，因而没有顶点格式表；C++ 校验与 TS 读包在组表为空时允许顶点格式表为空，其余必需表（资产 / 根 / 层级）仍不得为空。理由：Pine 全量切包 cell 28/53/60 触发假拒；补一条空格式会多写无用记录。影响：格式字段不变，画质不变。
- **终端 PART_PROXY 域无格式**（决定 (26) 补充，2026-11-25 M2-0-4 / F15，用户授权代为决定）：顶点格式表只在存在非 PART_PROXY 组时必需；组全为 PART_PROXY（或无组）的包允许格式表为空。PART_PROXY 组的 query 组记录 format id 必须为 0（不引用格式表），否则按 "Invalid OEGPACK 7 query group/cluster domain" 拒绝；缺格式时报错文本列出空表名（如 `required resident metadata table is empty (formats)`），C++ 与 TS 一致。理由：PART_PROXY 组无顶点数据，强求格式会对终端代理域假拒或迫使写无用记录。影响：格式字段不变，画质不变，规则只对无顶点数据的组放宽。
- **D5 判定：去掉体素层**（决定 (27)，2026-11-25 M1-9，用户授权代为决定）：按 §9 规则在 Pine 切包产物（layout-v3 + stage-a-m19 装配报告，18,459 个顶层单位）上用 CPU 代理割测量（1080p、竖直 60°、眼高 1.7 m、8 个水平视角；三角形割取每单位三角形数 ≤ 0.5/覆盖像素的最细一级；体素区为投影半径 4–64 px 的单位，砖 ≈ 2 px、4³、占用 0.4、可见壳 2 层）。最差视角砖数 6,395,886（判据 ≤ 50 万，超 12.8 倍），8 个视角砖数 72–640 万；同一割下体素区被替换的三角形 53–98 万，三角形/砖比 0.15–0.74（判据 ≥ 4）。两条判据都不满足 → 去掉体素层：M3 删除，格式里 `kAssemblyHasVoxel` 与体素组标志保留为恒 0（V5 字段不变，不再升级格式），cook 不写体素数据；替身切换阈值 τ 往近推，由 M4 闭合测量标定；coarse-layer 材质（苔藓、蕨类、pine_cover）的中距离表示按 M1-4b 的备选：在部件根误差到 1 像素的距离溶解进地面层。理由：中距离植被三角形本就稀疏（每单位几百到几千个），体素在同一覆盖面积上要多一个数量级的图元，X2 已证 100 万砖 ≥ 1.4 ms。影响：性能——省掉 M3 的体素队列与光栅（按代理数字最差视角约 9 ms 以上），GPU 中距离全部走三角形 + 替身；画质——苔藓蕨类中距离靠地面层颜色承接，体积感弱于体素，由 M5 地面层与 M4 替身覆盖。局限：代理未做遮挡剔除与真实 SSE，砖数是上界估计；但即使砖数减到 1/12 也不满足比值判据。

**运行时准入（M2）**：物种包启动时整包准入（首帧一次范围读）；cell 包按 cell 与相机的距离（CellRecord 包围盒 + `maxCullDistance`）做 cell 级准入 / 逐出，每个 cell 一次范围读 `[0, firstFrameEnd)`；PartInstance 页在 GPU 遍历报告某 cell 有部件需展开时按页请求（流式反馈，cell 级聚合）。CPU 只做 cell 级工作，不逐植物、不逐部件（执行守则 3）。

**性能 / 画质影响**：首帧按包受 64 MiB 约束，冷启动只读物种包 + 近处 cell；总体积比单包多 61 份元数据头与目录（KB 级）；画质无损（几何、误差、切换不变）。

---

