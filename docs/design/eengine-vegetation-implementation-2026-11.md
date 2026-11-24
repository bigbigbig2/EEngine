---
id: design/eengine-vegetation-implementation-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-vegetation-architecture-2026-11.md
    - docs/workstreams/vegetation.md
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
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
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/primary_surface_identity.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/world_ray_geometry.ts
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

# EEngine 大规模植被渲染实现设计

> 状态：实现契约，2026-11-23 定稿，尚未开工。
> 为什么这么做、整体分层和参考方案，见[架构设计](eengine-vegetation-architecture-2026-11.md)。按什么顺序做、做到哪了，见[植被工作线](../workstreams/vegetation.md)。
> 本文规定**改哪些模块、字节布局、接口契约和测试**。实现时发现本文有错，先改本文对应一节，再在工作线的决策记录里加一行，然后才改代码。

---

## 1. 实现层决策

用户确认的四项（卡片几何化、默认 TAA、一次格式升级并入位置量化、图集流式）见架构设计的「已确认的决策」。下面是实现层的其余选择，原则是**性能和效果优先**。

| # | 决策 | 理由 |
|---|---|---|
| I1 | **版本号**：容器 OEGPACK major 6 → **7**；Geometry Product schema 5 → **6**；几何 ABI V4 → **V5**（`GeometryAbiV5.ts`、`geometry-layout-v5.json`、`GeometryLayoutV5.generated.h`）；可见性键 ABI 5 → **6**；Release 的实例目录 schema 加 1 | 现有 `OegPackV6.ts` 已经是"OEGPACK 6"，再叫 v6 会混淆 |
| I2 | **不保留 OEGPACK 6 / ABI V4 的读取路径**；Pine、Zorah 和测试夹具全部重新 cook | AGENTS.md：切换不留 A/B bridge 和兼容 fallback |
| I3 | **cook 分三段**：A 几何（C++ asset-core）→ B GPU 烘焙（无头 Chrome + 引擎 WebGPU）→ C mip、BC 压缩和写包（C++） | 离线 C++ cook 没有 GPU；凡是要求材质求值的烘焙（替身、体素属性、地面层）都必须和运行时用同一套原生材质程序，SmartImposter 效果好的关键之一就是烘焙和运行时用同一套着色器 |
| I4 | **GPU 烘焙结果按"输入内容哈希 + 烘焙设置 + 烘焙着色器哈希 + GPU 适配器信息"缓存**；同一台机器、同一驱动保证逐字节可复现，跨 GPU 不保证；包里记录烘焙环境哈希 | 浮点光栅在不同 GPU 上不是逐位一致的；性能优先，不改用慢得多的 CPU 软光栅 |
| I5 | **mip 和 BC 编码在 C++ 阶段 C 完成**，复用 `texture-codec/BcPageEncoder`，新增"覆盖率为 0 的 texel 不参与端点拟合"选项 | 确定性、质量可控；GPU 只负责渲染 |
| I6 | **卡片几何化在阶段 A（C++）完成**；alpha 来源由 JS 编排层把 MASK 材质的覆盖率程序**降成覆盖率描述符**（贴图、通道、UV 集、UV 仿射变换、scale/bias、cutoff）；降不下来的材质保持 MASK，且只能出现在部件 DAG 最细两级 | 几何化必须在 DAG 之前；覆盖率程序大多是"贴图某通道 × 常数"，降级是精确的 |
| I7 | **植被只支持离线 OEGPACK 7**。Web 运行时 cooker 输出 schema 6，植被段为空 | Web cooker 是给运行时导入用的，植被的离线烘焙在 Web 上不现实；两条路线仍然输出同一种 Product |
| I8 | **植物就是场景实例**：每株植物按材质域占若干个普通实例行，另有一张植物侧表；部件只在 GPU 遍历时派生出帧实例记录，不进 CPU 场景 | 复用现有发布、lineage、运动和标志；部件数量（近处几十万）不进 CPU |
| I9 | **遍历记录 `vec4u` 和 `ViewClusterRef`（8 B）都不变**；部件展开时分配派生帧实例槽 | 解决记录第四个字被恢复模式占用的冲突；下游全部不用改 |
| I10 | **可见性键 ABI 6**：三角形键不变；新增聚合键（第 0 字最高位为 1），用于体素和替身 | 表面阶段按标签分流；三角形路径零改动 |
| I11 | **体素层待定（D5）**：格式先完整预留（组标志、载荷、资产标志），cook 的体素切换默认关闭；M1-9 用 Pine 真实 cook 数据做离线预算估算后决定（规则见「平台试验」一节）。保留的话，主视图和 VSM 都用硬件屏幕四边形。平台试验 X2：100 万块砖计算两遍 3.1–6.1 ms，硬件屏幕四边形（不写 `frag_depth`，深度取砖最近角）1.4–2.8 ms | 见性能基线「植被平台试验 X1–X3」 |
| I12 | （并入 I11）体素阴影随 D5 决定 | — |
| I13 | **替身 = 保守深度网格两遍**：A 遍每株画所选帧的 16×16 深度网格（每格位移到该格最近的烘焙表面，空格裁掉，按覆盖率随机裁剪），不写 `frag_depth`，硬件提前深度测试有效；B 遍同一网格（`@invariant`）、深度相等、只读深度，只对每个像素的胜出植物做完整步进（逐行移植 SmartImposter）并写键。VSM 只画 A 遍。按 16 个对数深度桶从前往后画；图集用 `texture_2d_array` 页池 | 平台试验 X1：写 `frag_depth` 慢 2.6–14.7 倍；X1c 2000 株 1.0–1.3 ms，与顺序无关；WebGPU 没有 bindless |
| I14 | **VSM 的表示按 clipmap 级选择**（细级用 DAG，粗级用替身）；植物在 VSM 里切换表示时，按植物包围盒标记页损伤 | 切换只在跨 clipmap 级时发生，损伤频率有界 |
| I15 | **GI 体素构建、世界光线 BVH、几何查询只看植物的"查询割"**（装配粗层的固定一级），不展开部件，不用体素和替身 | 这些系统要的是稳定、确定、便宜的几何代理 |
| I16 | **位置量化 = 每轴固定 16 bit + cluster 整数原点**，`positionEncoding = 3` | 解码最简单，位置从 12 B 降到 6 B |
| I17 | **SmartImposter（MIT，提交 fe2ac7cc）** 的替身相交、烘焙语义、mip、LOD 状态机按忠实移植处理，记入[来源账本](../porting/README.md) | 许可兼容，算法已经验证过 |
| I18 | 工作区里还没提交的"根批次修复"（节点队列 524,288、按根数拆批）**存成命名 stash，不提交**；M2 完成后，如果非植被的大场景仍然需要，再单独评估 | 植被方案让种子数下降两个数量级，这个修复针对的症状会消失 |
| I19 | 风和动画（M8）在 OEGPACK 7 里**只预留字段**（部件的骨骼 id、装配的骨架索引），实现排在最后 | 格式只升级一次，字段先占好 |
| I20 | **散布物斑块没有替身**：斑块的层级是 部件 DAG → 斑块粗层 → 地面层 | 每个斑块都不一样，Pine 约 2,500 块，逐个烘替身（每个数十 MB 图集）不可承受；实现 X1c 的格式时发现 |

---

## 2. 端到端数据流

```
源数据（glTF + 装配清单 / 身份旁表）
 │
 ├─ JS 编排  engine/tools/cook-offline-scene.mjs
 │    ├─ 装配清单：assembly-manifest.json（§5.2）
 │    └─ 覆盖率描述符：每个 MASK 材质一条（§5.3）
 │
 ├─ 阶段 A  asset-core（C++）  vegetation-geometry 子命令
 │    卡片几何化 → 部件合并 → 部件 DAG（clod）→ 装配粗层 DAG（含 PART_PROXY）
 │    → 体素切换（占用和误差）→ 散布物斑块 → Cell → 位置量化
 │    输出：中间包 stage-a.oegpack（OEGPACK 7，替身段和地面段为空）+ stage-a.json
 │
 ├─ 阶段 B  engine/tools/vegetation-bake/bake.mjs（无头 Chrome + 引擎 WebGPU）
 │    读中间包 → 体素属性烘焙 → 替身帧渲染 + 可见度体素 DDA → 地面层渲染
 │    输出：bake-cache/<key>/*.bin（未压缩的 mip0 数据）
 │
 └─ 阶段 C  asset-core（C++）  vegetation-finalize 子命令
      覆盖率加权 mip → BC3/BC5 编码 → 帧位置表 → 粗层包 → 写最终 OEGPACK 7
      Release：实例行 + PlantRecord + CellRecord + GroundTile 表
```

运行时每帧（主视图）的顺序，见 §6.2。

---

## 3. 格式：OEGPACK 7

所有多字节字段都是小端。下表里的"偏移"是相对记录起点的字节偏移。

### 3.1 文件头（352 B，原 288 B）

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

前 288 B 里偏移 272、280 的 `reserved1[2]`（V4 要求为 0）在 V5 改为 `sdfSectionOffset`（u64）、`sdfSectionBytes`（u64，0 表示没有 SDF 段），给 GI P2 的网格 SDF 段用，段内布局见 [GI P2 实施设计](eengine-gi-p2-sdf-2026-11.md) §4.3（2026-11-24 定）。

四段范围（SDF、植被、atlas、ground）的规范形式：长度为 0 时偏移也必须为 0；长度非 0 时偏移 ≥ 352 且 `offset + bytes ≤ fileBytes`。

### 3.2 资产记录（128 B，布局不变）

字段和 V4 相同。`reserved[2]`（偏移 120、124）继续留给 GPU 的根目录通道，cook 必须写 0。V4 的 `flags`（偏移 116）全部未用，写包和读包都要求为 0（M0-4 核对），所以新位从 0 开始，常量在 `geometry-layout-v5.json` 的 `assetFlags`：

| 位 | 名字 | 含义 |
|---|---|---|
| 0 | `ASSET_PART` | 部件资产（只会经由 `PART_REF` 进入遍历，不会作为实例的根） |
| 1 | `ASSET_ASSEMBLY_DOMAIN` | 装配的一个材质域 |
| 2 | `ASSET_SCATTER_PATCH` | 散布物斑块（也是装配域） |
| 3 | `ASSET_VOXEL` | 这个资产的 DAG 里含体素组 |
| 4 | `ASSET_QUANTIZED` | 位置已量化（OEGPACK 7 里所有资产都会置位；保留这一位用于校验） |

资产和装配的对应关系不放进资产记录，放在植被段的 `AssetToAssembly` 表（§3.8）。

### 3.3 层级节点（48 B，布局不变，打包字新增一种）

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

### 3.4 组目录（16 B，布局不变）和组标志

V4 现状（M0-4 核对）：cook 写位 0–5（bootstrap/终端根割、opaque、mask、blend、twoSided、simplificationFallback）；位 6、7 保留（OEGPACK 6 读包时拒绝 `0xc0`）；位 8 是运行时的 `EFFECTIVE`；着色器掩码 `0x1ff`。新增的两位用保留的 6、7，**掩码不变**：

| 值 | 名字 | 含义 |
|---|---|---|
| `0x40` | `GROUP_VOXEL` | 体素组，载荷格式见 §3.6 |
| `0x80` | `GROUP_PART_PROXY` | 部件代理组：没有 cluster，也没有页载荷，只携带误差和包围体，用来表达"粗层 cluster 的更细一级是某个部件" |

常量在 `geometry-layout-v5.json` 的 `groupFlags`。`GROUP_PART_PROXY` 组的 `pageId = 0xffffffff`，`payloadBytes = 0`，不进任何页；它的 `PartProxyRecord` 只存在植被段第 4 张表（§3.8），控制段不存（2026-11-24 改，见植被工作线决策记录 M1-7）。

### 3.5 顶点格式与位置量化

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

### 3.6 体素组载荷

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

### 3.7 植被段：目录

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

### 3.8 植被段：记录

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

### 3.9 粗层包（首帧范围）

粗层包复用现有 bootstrap 机制（组标志 `bootstrap`、资产记录的 `bootstrapPageBegin/Count`、头部的 bootstrap 页号表），不单独占头部字段，也不另建偏移表（2026-11-24 改，见植被工作线决策记录 M1-7）：

- **哪些组带 bootstrap 标志**：非植被资产照旧（完整的终端根割）；装配域和斑块域是最粗 3 级载荷组（`bootstrapLevels = 3`），加上所有没有更粗父级的载荷组；D5 保留体素时，体素根组也带（数据随 M3）。PART_PROXY 组不分页（§3.4），不在任何页里。
- **bootstrap 组集合的校验规则**（2026-11-24 定，C++ `ValidateOegPackV7File`、控制段 / 查询段检查与 TS `openOegPackV7` 一致）：普通资产和部件资产要求 bootstrap 组集合**等于**细化 DAG 的根组集合（与 V4 相同）；装配域和斑块域要求集合**包含**全部根组，并且**向上封闭**（bootstrap 组的每个父组也带 bootstrap 标志）。按层数切出的集合天然满足（父组 `lodLevel` 必大于子组）；从 bootstrap 组出发的可达性检查（无不可达洞）两类资产共用。读包时按资产标志区分装配域 / 斑块域，不依赖 cook 参数 `bootstrapLevels`。
- **PART_PROXY 组不带 bootstrap**（2026-11-24 M1-8 实现决定，用户授权代为决定）：PART_PROXY 组没有页（`pageId = 0xffffffff`），首帧不需要它的载荷；根组判定、向上封闭和资产 bootstrap 页推导都只看载荷组（PART_PROXY 组的入边照算，但它本身不参与集合比较）。`SerializeAssemblyDomainV5` 对 PART_PROXY 组不置 bootstrap（撤销原文"cook 不改"；V4 与普通资产不受影响）。读包时 PART_PROXY 组带 bootstrap 即拒绝。
- **没有载荷组的域**（地面接管的斑块域 `kGroundHandoff` 是 0 组；粗层只剩一个终端 PART_PROXY 组的装配域只有 PART_PROXY 组）：没有页。装配域 / 斑块域在没有载荷组时允许 `bootstrapPageCount = 0`（`groupCount` 可为 0），首帧由 PART_REF 指向的部件资产各自的 bootstrap 页回答；有载荷组的域、普通资产和部件资产仍要求 ≥ 1 个 bootstrap 页。装页核心与读包器只在 V5 路径按资产标志放宽，V4 不变。PART_PROXY 组不由层级叶子到达（它的叶子已换成 PART_REF 子树），层级可达性检查对它豁免，它经由 refine 边到达。
- **Product 配方哈希**：V5 资产的量化步长写在各自的 recipe 里（§3.5），所以同一个包里的资产 recipe 哈希不同。OEGPACK 7 头部的 `recipeHash` 取"步长归零"的 V5 配方（`positionStepLog2 = 0`）的哈希，装页时按它校验一致；每个资产的实际步长由它的顶点格式记录 `positionStepLog2` 给出（2026-11-24 M1-8 实现决定）。
- **层级修补**：组包时 `PART_REF` 节点不加 `nodeBase`（它的载荷是域内部件实例序号，不是节点号），只有组叶子加 `groupBase`、内部节点加 `nodeBase`。
- **SDF 段**：植被路径写的 OEGPACK 7 不带网格 SDF（`sdfSectionOffset = sdfSectionBytes = 0`）。现有网格 SDF 从资产的精确叶子割生成（GI P2-1a / P2-1b，`83964040`），装配域和斑块域没有精确叶子；植被 SDF 由 GI 工作线在需要时补。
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

### 3.10 Release 侧表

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

### 3.11 切包：物种包 + cell 包（2026-11-24 M1-9 前定，用户授权代为决定）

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
- **D5 判定：去掉体素层**（决定 (27)，2026-11-25 M1-9，用户授权代为决定）：按 §9 规则在 Pine 切包产物（layout-v3 + stage-a-m19 装配报告，18,459 个顶层单位）上用 CPU 代理割测量（1080p、竖直 60°、眼高 1.7 m、8 个水平视角；三角形割取每单位三角形数 ≤ 0.5/覆盖像素的最细一级；体素区为投影半径 4–64 px 的单位，砖 ≈ 2 px、4³、占用 0.4、可见壳 2 层）。最差视角砖数 6,395,886（判据 ≤ 50 万，超 12.8 倍），8 个视角砖数 72–640 万；同一割下体素区被替换的三角形 53–98 万，三角形/砖比 0.15–0.74（判据 ≥ 4）。两条判据都不满足 → 去掉体素层：M3 删除，格式里 `kAssemblyHasVoxel` 与体素组标志保留为恒 0（V5 字段不变，不再升级格式），cook 不写体素数据；替身切换阈值 τ 往近推，由 M4 闭合测量标定；coarse-layer 材质（苔藓、蕨类、pine_cover）的中距离表示按 M1-4b 的备选：在部件根误差到 1 像素的距离溶解进地面层。理由：中距离植被三角形本就稀疏（每单位几百到几千个），体素在同一覆盖面积上要多一个数量级的图元，X2 已证 100 万砖 ≥ 1.4 ms。影响：性能——省掉 M3 的体素队列与光栅（按代理数字最差视角约 9 ms 以上），GPU 中距离全部走三角形 + 替身；画质——苔藓蕨类中距离靠地面层颜色承接，体积感弱于体素，由 M5 地面层与 M4 替身覆盖。局限：代理未做遮挡剔除与真实 SSE，砖数是上界估计；但即使砖数减到 1/12 也不满足比值判据。

**运行时准入（M2）**：物种包启动时整包准入（首帧一次范围读）；cell 包按 cell 与相机的距离（CellRecord 包围盒 + `maxCullDistance`）做 cell 级准入 / 逐出，每个 cell 一次范围读 `[0, firstFrameEnd)`；PartInstance 页在 GPU 遍历报告某 cell 有部件需展开时按页请求（流式反馈，cell 级聚合）。CPU 只做 cell 级工作，不逐植物、不逐部件（执行守则 3）。

**性能 / 画质影响**：首帧按包受 64 MiB 约束，冷启动只读物种包 + 近处 cell；总体积比单包多 61 份元数据头与目录（KB 级）；画质无损（几何、误差、切换不变）。

---

## 4. GPU 运行时 ABI

### 4.1 帧实例缓冲与派生区

- 现在：帧实例缓冲按 `scene.highWaterCount × GPU_FRAME_INSTANCE_STRIDE`（336 B）分配，`view_geometry_instances` 每帧按槽写入。
- 改为：容量 = `highWaterCount + VEGETATION_DERIVED_CAPACITY`。槽号 ≥ `derivedBase = highWaterCount` 的是派生区，只由遍历写入。
- `VEGETATION_DERIVED_CAPACITY` 默认 65,536（每视图约 22 MiB），按视图配置，主视图和 VSM 各自一份。
- 派生记录的内容（在 `select_nodes` 里写）：
  - `source` = 植物对应材质域的那一行，改写 `geometry_record_index` 为部件资产的引用、`current_affine` 为 植物 × 部件、`bounds_*` 为部件实例包围体、`debug_id` 为部件实例序号；
  - `previous_from_current` 不变（部件对植物是刚性的）；
  - `object_to_clip`、法线矩阵、运动法线矩阵按新的仿射重新计算（和 `view_geometry_instances` 是同一个函数，抽成 `eengine_frame_instance_build`）；
  - `generation` = 当前帧代次。

### 4.2 派生 identity

- 场景 identity（`vec4u`，每个场景槽一条）不变。
- 每个视图新增派生 identity 区：`vec4u(植物 lineage.x, .y, .z, (部件实例序号 << 1) | 1)`。
- 所有按槽读 identity 的着色器改成调用 `eengine_instance_identity(slot)`：槽号 < `derivedBase` 读场景表，否则读派生区。涉及表面、TAA 身份、GI 体素构建（它只看查询割，不会遇到派生槽，但统一走这个函数）。

### 4.3 ViewGeometryControl（96 B → 128 B）

在 `traversal_peak_wave` 之后追加 8 个 u32：

| 字段 | 含义 |
|---|---|
| `derived_instances` | 分配的派生槽数（同时是分配用的原子计数） |
| `derived_dropped` | 派生区满导致没有展开的部件引用数 |
| `voxel_refs` | 体素队列写入数（同时是原子计数） |
| `voxel_dropped` | 体素队列满丢弃数 |
| `plant_dag` | 本帧作为 DAG 种子的植物数 |
| `plant_both` | 处于溶解带的植物数 |
| `plant_impostor` | 作为替身绘制的植物数 |
| `plant_culled` | 被绘制距离、视锥或 HZB 剔除的植物数 |

`VIEW_GEOMETRY_CONTROL_BYTES = 128`，TS 侧 `VIEW_GEOMETRY_CONTROL_OFFSETS` 和读回结构同步更新。

### 4.4 GPU 种子批

- 非植被实例照旧由 CPU 的 `GeometryTraversalPlan` 生成种子。植被实例（植物的材质域行）在 CPU 计划里**排除**：输入带 `roleExcluded` 的同类标志 `vegetation`。
- 植被种子由 P2 在 GPU 上写进 `vegetationSeeds: array<vec4u>`（`instance, geometry, rootNode, 0`），计数在 `vegetationSeedHeader[0]`。
- `SelectionSettings.batch.w` 新增取值 **2 = GPU 种子批**：第 0 波从 `vegetationSeeds` 读，任务数取 GPU 计数（由 `begin_packet_selection` 写间接派发参数）。首遍和恢复遍各一批。
- 容量：`VEGETATION_SEED_CAPACITY` 默认 131,072，超出计入 `plant_culled`，并置状态位 `VEGETATION_SEED_OVERFLOW`。

### 4.5 植物状态缓冲

每个视图类型（主视图、VSM）一份，每株植物一个 u32，跨帧常驻：

| 位 | 字段 |
|---|---|
| 0–1 | 状态：0 DAG，1 BOTH（溶解带），2 IMPOSTOR，3 OUT（超出绘制距离） |
| 2–3 | VSM 用的 clipmap 级（只在 VSM 那份里使用） |
| 8–31 | 上次切换状态的帧号（24 位，用于滞回和调试） |

### 4.6 替身绘制列表

- `impostorPlants: array<u32>`：植物序号；`impostorBuckets: array<u32, 32>`：16 个桶的计数和起点。
- P2 分两步写：先按桶原子计数，再前缀和，最后散射写入。
- 间接参数：16 条 `drawIndexedIndirect`（每条 20 B：indexCount 36，instanceCount 等于桶计数，firstIndex 0，baseVertex 0，firstInstance 等于桶起点）。
- 首遍和恢复遍各一套；容量 `IMPOSTOR_DRAW_CAPACITY` 默认 131,072。

### 4.7 体素队列

`voxelRefs: array<vec2u>`（8 B：实例槽、体素簇常驻描述符槽），由 `select_groups` 遇到 `GROUP_VOXEL` 组时写入；容量 `VOXEL_REF_CAPACITY` 默认 262,144，超出计入 `voxel_dropped`。体素簇常驻描述符和 meshlet 描述符共用同一个命名空间，但体素簇的描述符槽号必须 < 2^19（键的位宽限制，§4.8）。

### 4.8 可见性键 ABI 6（`rg32uint`）

| 类型 | 第 0 字 | 第 1 字 |
|---|---|---|
| 空 | 0xffffffff | 0xffffffff |
| 三角形（不变） | 实例槽（< 2^31） | 描述符 24 位 \| 局部图元 8 位（< 128） |
| 聚合：替身 | `1<<31 \| 1<<28 \| 植物首个实例槽（28 位）` | 帧号 8 位 \| u 12 位 \| v 12 位 |
| 聚合：体素 | `1<<31 \| 2<<28 \| 实例槽（28 位）` | 体素簇描述符 19 位 \| 砖 7 位 \| 体素 6 位 |

- 替身的 u、v 是帧内 texel 坐标：9 位整数 + 3 位亚 texel（帧上限 448 < 512）。
- 第 0 字最高位为 1 就是聚合键。实例槽上限因此变成 2^28（2.68 亿），远大于当前容量。
- `GpuVisibilityKeyAbi.ts` 的 `GPU_VISIBILITY_KEY_ABI_VERSION = 6`，`encodeVisibilityKey`/`decodeVisibilityKey` 增加聚合分支；WGSL 的 `view_geometry_key_decode` 返回 `kind`。

### 4.9 聚合表面的身份与运动

- `primary_surface_identity` 新增 `primary_aggregate_identity(lineage, instance, kind, a, b)`，其中 a、b 是：
  - 替身：帧号、texel 坐标量化到 8 位（只用于历史判断，不要求逐像素精确）；
  - 体素：体素簇的稳定 id、砖内序号。
- 运动矢量：替身和体素都写真实深度，所以由深度和实例的 `previous_from_current` 重投影得到，和三角形路径用同一个函数。

### 4.10 随机数

所有随机决策共用一个函数：
```
fn veg_rand(pixel: vec2u, frame: u32, plant_seed: u32, channel: u32) -> f32
  = rnd(hash2(pixel) ^ pcg(frame * 2654435761u + plant_seed * 97u + channel))
```
通道约定：1 网格/替身溶解，2 绘制距离溶解，3 替身选帧，4 阴影选帧，5 覆盖率阈值，6 体素法线采样。TAA 关闭时，`frame` 固定为 0，`hash2(pixel)` 换成 8×8 蓝噪声（降级档，§6.11）。

---

## 5. Cook 实现

### 5.1 编排

`engine/tools/cook-offline-scene.mjs` 增加 `--vegetation <assembly-manifest.json>` 参数。有这个参数时按 A → B → C 三段执行；没有时走原流程，只是输出 OEGPACK 7（植被段为空）。每段的输出都带内容哈希，可以单独重跑。

**实施偏离（M1-7 + M1-8，2026-11-24）**：运行时到 M2-1 才能读 OEGPACK 7，所以在 M2-1 之前只有植被路径（`engine/tools/vegetation/stage-c-pack.mjs` → `asset-core vegetation-pack`）写 OEGPACK 7；没有植被的原流程仍输出 OEGPACK 6，M2-1 与读包器一起切换，届时 `--vegetation` 并进 `cook-offline-scene.mjs`。

### 5.2 装配清单（JSON）

```json
{
  "schema": "eengine-vegetation-assembly-manifest-v1",
  "assemblies": [
    { "name": "pine_01", "class": "tree",
      "parts": [ { "mesh": 12, "primitive": 0, "transform": [16 floats], "sourceNode": 812 } ],
      "lodScale": null, "cullDistance": null }
  ],
  "plants": { "uri": "plants.bin", "stride": 96, "count": 1824, "sha256": "…",
              "fields": "assembly u32, seed u32, tint u32, flags u32, sourceA u32, sourceB u32, reserved u32x2, transform f32x16" },
  "scatter": [ { "name": "moss_patch_01_lod1", "mesh": 3, "primitives": [0],
                 "placements": { "uri": "scatter-000-moss.bin", "stride": 80, "count": 215756, "sha256": "…",
                                 "fields": "sourceRow u32, sourceA u32, seed u32, reserved u32, transform f32x16" } } ],
  "terrain": { "mesh": 0, "primitive": 0 },
  "replacedNodes": [ 17, 18, 19 ]
}
```

规则：
- `parts` 是装配的模板（部件网格 + 部件空间到装配空间的变换），同一装配的所有植物共用。
- 一个部件是一个（网格、图元）对：多图元网格展开成多个部件，每个部件只有一种材质。
- 植物行带来源键（Pine：原型序号、根序号；通用 glTF：节点序号），用于追溯和校验；`seed` 由来源键做 FNV-1a 得出，跨 cook 稳定。散布行带原始放置行号，变换逐位等于源数据。
- `replacedNodes` 是被植物和散布接管的 glTF 节点；cook 只跳过这些节点，其余照旧导入。被接管的节点必须完整属于同一个原型（不拆节点）。
- 散布判定（`assembly-manifest.mjs` 的 `SCATTER_RULE`，两个生成器共用）：单组件、放置数 ≥ 32、世界包围半径 p95 ≤ 1.5 m、每实例源三角形 ≤ 4,096（= 斑块三角形上限 262,144 ÷ 最小斑块 64 个实例）。斑块会把一个 cell 里所有散布原型混在一起（§5.8），所以数量少的小物件也进斑块；手放的单件、大物件和重网格（Pine 的 fir_sapling_small、lod0 苔藓和岩石）保持普通实例。
- `lodScale`、`cullDistance` 为空时，按架构设计里的 `lod_for` 规则从高度算。
- 没有装配、也没有散布的实例照旧走普通实例。
- **Pine 的生成方式**：`tools/pine-forest-pipeline/derive-vegetation-manifest.mjs` 从冻结的 cook 源（`forest.gltf`、`placement-identities.u32.bin`、`placement-expected.f32.bin`）和 `source-v3/roots.f32.bin` 推导清单，不改冻结源：按（原型、根序号）把行归成植物；植物变换取作者的根变换；部件变换用第一株求一次（根的逆 × 放置），再对所有行逐一校验 植物 × 部件 与冻结放置的误差（线性 ≤ 4e-6，平移 ≤ 2e-6 × max(1, |t|)）。
- **通用输入**：`engine/tools/vegetation/scene-assembly-input.mjs`：一个子树含 ≥ 2 个网格组件、且（网格 + 相对变换）模板出现 ≥ 2 次，就是一个装配，每次出现是一株植物；取最外层的重复子树。散布规则同上，`EXT_mesh_gpu_instancing` 的实例也计入。
- 公共的格式定义、校验和变换工具在 `engine/tools/vegetation/assembly-manifest.mjs`。

### 5.3 覆盖率描述符

`engine/tools/vegetation/coverage-descriptor.mjs`：对每个 `alphaMode = MASK` 的材质，编译它的外观程序（与运行时同一个 `compileCanonicalMaterial`），取 alpha 输出的子程序（`selectAppearanceProductProgram`），用引擎的 CPU 解释器 `evaluateCompiledAppearance` 在**主贴图**（该子程序采样的最大贴图）的每个 texel 上求值，写成 u8 覆盖率图 `.ecov`：

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | char[8] | `ECOV0001` |
| 8 | u32 ×5 | `width`、`height`、`uvSet`、`wrapU`、`wrapV`（0 重复，1 夹取，2 镜像） |
| 28 | f32 | `cutoff`（与 texel/255 比较） |
| 32 | f32 ×6 | `uvAffine`：u' = a·u + b·v + e，v' = c·u + d·v + f（网格 UV → 覆盖率图 UV） |
| 56 | u8[w·h] | 覆盖率，第 0 行对应 v' ∈ [0, 1/h)（glTF 约定） |

- 可降的条件：alpha 只依赖一个 UV 集，而且每个采样坐标是 UV 的仿射函数（用探测点求出、再在 4 个点上验证）；alpha 读到其他输入（时间、顶点色等）或烘焙产品就不可降，保留 MASK（I6）。
- 只采样一张贴图时按它被读的通道建表，结果精确；多张贴图时其他贴图在 texel 中心双线性采样（fir_twig 用到两张）。
- 描述符清单 `coverage-descriptors.json`：材质、文件、哈希、尺寸、UV 集、仿射、包装、cutoff、每个采样的贴图 / 通道掩码 / 仿射、覆盖比例。

### 5.4 卡片几何化

`engine/tools/asset-core/src/vegetation/Cardify.cpp`（`Cardify.h`），命令行 `eengine-asset-cooker cardify <in.prototype> <coverage.ecov> <out.prototype>`；场景级驱动 `engine/tools/vegetation/cardify-scene.mjs`。多边形布尔用 Clipper2，三角化用 earcut（来源账本 GEO-CARDIFY）。

输入：MASK 域的 `MaterialDomain` 和 `.ecov`。输出：替换该域的 `vertices/indices`，MASK 标志换成 OPAQUE，再走 `FinalizeCanonicalGeometryAssetV4`。

1. 按 UV 三角形（三个 UV 的位模式）去重，每个唯一三角形处理一次（并行，结果与线程数无关）。
2. 三角形映射到覆盖率格点（texel 中心为整数）；包围盒内的格点全部在 cutoff 同一侧时直接判定：全覆盖 → 原样保留（复用原顶点和接触锁），全空 → 删除。
3. 否则用 marching squares 提取 cutoff 等值线（马鞍格按双线性中心值），包围盒外一圈强制为空，所以每条环都闭合。
4. 每条闭合环做 Douglas–Peucker（容差 tol），面积 < minArea 的连通块（外环或孔）丢弃。
5. 与精确三角形求交（Clipper2，整数坐标 1/256 texel，EvenOdd），得到带孔多边形，earcut 三角化；输出三角形保持源三角形的绕序。
6. 新顶点按源三角形重心坐标插值位置、法线、切线（xyz 归一化，w 取权重最大的角）、UV、颜色；正好落在源角上的点复用原顶点。
7. 容差（决策记录 M1-3）：tol = max(按材质标定的纹理空间容差, 世界容差 0.25 mm / texel 世界尺寸)；纹理空间容差取 {0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3} texel 中、材质所有图元按面积加权 IoU ≥ 0.975 的最大一档；texel 世界尺寸 = √(Σ 世界面积 / Σ texel 面积) × 放置缩放的 p95；minArea = max(2 texel², (0.5 mm)²)。逐三角形上限（原文 ×8、超了加倍重切）保留为可选安全阀，默认关闭。
8. 模式：材质增长 ≤ 8 倍 → **part**（整个部件 DAG 用几何化结果）；否则 → **coarse-layer**：部件保留 MASK（只在部件 DAG 最细两级，I6），装配 / 斑块粗层用按代理误差（换算成 texel）几何化的结果（M1-4）。
9. 报告 `cardify-report.json`：每个材质的容差、标定轨迹、模式、增长（唯一 / 按放置加权）、IoU 抽检、保留面积；每个图元的明细。数字见性能基线「卡片几何化」。

### 5.5 部件合并

`src/vegetation/AssemblyDag.cpp` 的 `SplitAssemblyPartsV5`（头文件 `include/eengine_asset/AssemblyCook.h`），按材质域分别执行（决策记录 M1-4）：

- 清单里的组件就是部件实例：同一个（网格、图元）只是一份部件资产，所有引用它的组件都是它的实例，跨装配共享（改进了 UE 每个装配各存一份的限制）。
- 三角形数 < 1,024 的组件按中心的 Morton 序贪心合并：累计到 ≥ 1,024 个三角形，或者合并包围盒直径会超过植物尺寸 × 0.15 时换下一组；合并后的部件把组件烘进装配空间（实例变换为单位阵），身份是 `FinalizeCanonicalGeometryAssetV4` 的内容哈希。只剩自己一个的小组件保持原样。
- 每个域的部件实例上限 4,096（硬限制，超了报错）。原设计按子树合并（`mergeTris` 20 万）是针对层级很深的源数据；Pine 的装配是一层组件，每个装配 167–2,112 个实例，已经在目标范围里。

### 5.6 装配粗层 DAG

`src/vegetation/AssemblyDag.cpp` 的 `BuildAssemblyDomainV5`；DAG 循环 `BuildCoarseClusterLodV5` 在 `GeometryCooker.cpp`（clod 实现所在的编译单元）。对每个装配的每个材质域：

1. 部件按正常 recipe cook，`GeometryCookExecutionV4::terminalCapture` 取出它的终端（根）cluster：渲染时的位置（含边界膨胀）、源属性、每个 cluster 自身误差。同一部件的终端 cluster 按顶点字节焊接回共享顶点，避免粗层在 cluster 之间开裂。
2. 每个部件实例 i：E_proxy(i) = 部件终端 cluster 最大自身误差（量化后的组误差，含 δ）× 变换最大缩放（转成 f32 时向上取整）；终端 cluster 变换到装配空间，作为**只在内存里的第 0 层**（简化的输入，不写包），代理号 i。部件处于 coarse-layer 模式（M1-3）时，第 0 层先按部件自身误差做卡片几何化再重新分 cluster，E_proxy 加上轮廓容差。
3. **第 0 层按部件实例分组**（M1-4b，决策记录 M1-6）：一个实例的终端 cluster 全在同一组；按实例的包围中心做空间划分（`meshopt_partitionClusters`，每组平均 `groupTargetMeshlets` 个 cluster）。每个第 0 层组是一个 **PART_PROXY 组**：没有 cluster，只存误差 G₀ = max(成员 E_proxy, 本组简化误差) 和包围体；组内每个实例的 `PART_REF` 都在 G₀ 处切换（`maxParentError = G₀ ≥ E_proxy`，[E_proxy, G₀) 之间由部件自己的终端 cluster 回答，画的三角形和原来的第 0 层拷贝相同）。第 0 层组的简化比例：装配用 recipe 的比例，**斑块用 1/8**。存储从第 1 层开始，之后走 clod 的同一循环（partition → 锁边界 → 合并简化 → 重新分 cluster），打开 sloppy 回退，所以不相连的针叶卡片也能收敛到 1 个根 cluster；误差 = max(子误差, 简化误差)。
4. 只有一个终端 cluster 的域不建粗层：一个终端 PART_PROXY 组（误差 FLT_MAX），`PART_REF` 永不折叠。
5. **斑块里的 coarse-layer 材质（苔藓、蕨类、pine_cover）不建粗层**（地面层接管，`groundHandoff`）：`PART_REF` 没有代理组（`proxyGroup = 0xffffffff`），`maxParentError` = E_h = max(E_proxy, 实例包围半径)，投影误差小于阈值后不再画，由地面层接管（M5 加溶解）；是否改用体素由 D5 定（M1-9）。
6. 每个部件实例一条记录（`PartRefRecordV5`）：装配空间包围球 / 盒、E_proxy、切换误差（G₀、FLT_MAX 或 E_h）和代理组。它同时是 `PART_REF` 节点和 `PartProxyRecord`（§3.8，误差字段存切换误差）。
7. 写包（组序列化、量化顶点、BVH 节点）在 M1-8 和位置量化（M1-5）一起做。

**不变量（`ValidateAssemblyDomainV5`，cook 时必跑）**：第 0 层组恰好是 PART_PROXY 组（没有 cluster），每个部件实例恰好属于一个；`PART_REF` 的切换误差与它的代理组误差逐位相等，且不小于 E_proxy；第 1 层及以上 cluster 的误差与它简化自的组逐位相等，组误差不小于其中 cluster 的误差，深度严格递增；每个非终端组都有更粗一级的 cluster，终端组没有；全域恰好 1 个根（根 cluster 或终端代理组里的 `PART_REF`）；对每个 cluster 在一组阈值（0、两端误差、它们相邻的浮点数、中点）上，"更细的表示回答 / 本 cluster 回答 / 更粗的表示回答"恰好一个成立，简化自代理组的 cluster 的"更细"就是组内每个 `PART_REF` 展开（切换误差 > t）。`groundHandoff` 域没有组，每个 `PART_REF` 的切换误差有限且不小于 E_proxy。

### 5.7 体素切换与体素化

新文件 `src/vegetation/Voxelize.cpp`，挂进 `GeometryCooker.cpp` 的逐级简化循环。

- 只对"聚合几何"打开：开放边比例 > 0.3，或者连通块数 / 三角形数 > 0.05。卡片几何化后的针叶、苔藓、蕨类都满足；树干、石头不满足。
- 每一级计算两个误差：e_tri（clod 的简化误差）和 e_vox = s × k_vox（s 是候选体素边长，k_vox 默认 0.75，M3 用亮度和轮廓对比标定）。e_vox < e_tri 时，这一级改为体素组；之后每往粗一级，s ×2，砖合并，直到只剩 1 个体素簇。
- 占用：在每个体素里 4×4×4 子采样三角形覆盖（复用 GI 体素构建的覆盖规则的 C++ 参考实现 `engine/tests/oracle/reference/gi-v3-coverage.mjs` 的语义，在 C++ 里重写）。覆盖率 < 1/64 的体素丢弃。
- 体素**属性**留空，在阶段 B 填（材质求值）。

### 5.8 散布物斑块

`engine/tools/vegetation/cells.mjs`（只处理放置数据，不碰几何，所以放在 JS 编排层；决策记录 M1-6）。对清单里的 `scatter` 项：

- 按 cell 分组，cell 内按 Morton 序排序，取满足"≤ 512 个实例、≤ 262,144 个全细节三角形（part 模式材质按几何化后计）"的最小块数 k，按累计三角形均分切成 k 块。小于 64 个实例的斑块只出现在放置很少的 cell。
- 每个斑块是一个装配（`ASSET_SCATTER_PATCH`），部件 = 散布原型（每个网格图元一个部件，跨斑块共享，**不合并**），部件实例 = 原始放置相对斑块原点的变换（**不重新散布**）。
- **斑块变换只有平移** o，每个轴取 32 m 的整数倍（`floor(min t / 32) × 32`），部件平移 = fround(t − o)；某个轴上有放置的减法不精确时，该轴 o = 0。这样 f32 的 斑块 × 部件（单位线性部分）对每个放置都精确还原源矩阵（数值相等；线性部分里的 −0 会变成 +0）。cook 时逐个放置校验，不满足直接报错。
- 斑块的类别按原型材质（全 MASK 为只有叶，全不透明为实体，否则为树）；绘制距离按 `lod_for`，高度取斑块里最高的放置。
- 粗层见 §5.6；**斑块没有替身**（I20），超出绘制距离后溶解进地面层。粗层的成本问题和处理见决策记录 M1-6 与 M1-4b。
- 输出 `patch-instances.bin`（每个放置 56 B：散布序号 u32、源行号 u32、斑块空间 3×4 f32）。

### 5.9 Cell

同在 `cells.mjs`：cell 边长 32 m（植物和散布放置在 XZ 上的对角线 > 2 km 时用 64 m，四叉树分级留到世界级场景再做），网格原点对齐到 cell 边长的整数倍；只保留非空 cell，按 cell 坐标的 Morton 序编号。cell 内植物（树和斑块）按（类别、装配、Morton、来源键）排序。

- **PlantRecord**：每株植物的材质域按装配的材质顺序各占一行实例，行连续；`flags` 的 bit0（可用替身）只给树，bit1（有绘制距离）按 `lod_for`；植物缩放让 `lod_for` 变化超过 1% 时，把 lodScale / 绘制距离写成逐植物覆盖值，否则写 0。
- **CellRecord**：XZ 是 cell 的格，Y 是内容的包围范围；`maxCullDistance` 在有不限距离的植物时为 0；地面层瓦片字段在 M5 填。
- 输出 `plant-records.bin`、`cell-records.bin`（用 `VegetationSections.ts` 的编码器写）、`plant-instances.bin`（Release 实例行：植物、装配、域、材质、4×4 变换，80 B）和 `vegetation-layout.json`。

### 5.10 阶段 B：GPU 烘焙

新目录 `engine/tools/vegetation-bake/`：
- `bake.mjs`：启动器。用 `tools/gpu-oracle/browser.mjs` 启动无头 Chrome（加 `--enable-unsafe-webgpu`），加载烘焙页，把中间包通过本地文件服务交给页面，收集输出写进缓存目录。
- `page/`：烘焙页入口，只依赖 `engine/src`。
- 内核放在 `engine/src/vegetation/bake/`：

| 文件 | 内容 |
|---|---|
| `VoxelAttributeBake.ts` | 对每个体素簇的源三角形（该节点下最细一级），复用 `gi_voxel_build` 的三角形-体素覆盖内核加原生材质采样，按覆盖率加权累加 √albedo、法线（求和，长度即离散度）、透射、AO（AO 由可见度网格给出） |
| `VisibilityGrid.ts` | 每个装配一个 256³ 覆盖率体素网格；DDA 步进估计方向可见度 V(L) = a + b·L（每 texel 64 条方向）、天空可见度、AO（余弦采样，半径 0.15R） |
| `ImpostorBake.ts` | 对每个装配（全细节：所有部件展开、最细一级），grid² 个正交帧，每 texel 4× 超采样；用引擎的 packet 光栅和原生材质程序渲染到烘焙目标：√albedo + AO、八面体法线、深度（按半径归一化）、覆盖率；帧按植物伸展范围裁剪（移植 `frame_res`）；每帧再生成 16×16 保守深度网格（ImpostorDepthGrid）和空格掩码 |
| `GroundLayerBake.ts` | 每个 cell 从正上方正交渲染散布物：覆盖率、√albedo、法线 + 离散度、离地高度、天空可见度，4 cm/texel |

- **缓存键**：中间包内容哈希 + 装配序号 + 烘焙设置 + 烘焙着色器源码哈希 + 适配器信息（vendor、architecture、驱动版本）。
- **输出**：每个装配一个未压缩 mip0 文件（四种属性），每个体素资产一个属性文件，每个 cell 一个地面层文件，加一个 `bake-receipt.json`（环境哈希、耗时、每项的内容哈希）。

### 5.11 阶段 C：mip、编码、写包

新子命令 `asset-core vegetation-finalize`（`cli/main.cpp`）：
1. 覆盖率加权 mip（移植 SmartImposter `mip.comp` 的语义：空 texel 不参与加权，法线离散度逐级乘以子 texel 法线的一致性）。
2. BC 编码：`BcPageEncoder` 新增 `coverageMask` 参数，覆盖率为 0 的 texel 不参与端点拟合；albedo + AO 用 BC3，法线和深度 + 覆盖率用 BC5，可见度（半分辨率）用 BC3。
3. 把帧装进 2048² 的图集页，生成 FrameLocation 和 AtlasPage 表；基础级（完整级的第 2 级 mip 及以下）单独装页。
4. 体素属性写回体素组载荷。
5. 写最终 OEGPACK 7：植被段在元数据里，图集 blob、地面 blob 和 bootstrap 页按 §3.9 的页数据顺序排列。M1-8 先写没有烘焙数据的版本（图集、地面为空，`bakeEnvironmentHash128` 全 0）。

### 5.12 Web 运行时 cooker

`engine/tools/web-geometry-cooker` 同步升级到 ABI V5（量化位置、新的头和 meshlet 头），植被段固定为空（I7）。`VirtualGeometrySceneSourceV1` 的"两条路线输出一致"契约保持。

---

## 6. 运行时实现

### 6.1 发布

- `VirtualGeometrySceneSourceV1.ts`：新增可选字段 `vegetation: { plants: Uint8Array /*PlantRecord*/, cells: Uint8Array /*CellRecord*/, assemblyBase: Uint32Array /*每个 Product 的装配序号起点*/ }`。植物的材质域行照旧放进 `geometryIndices / currentTransforms / ...`。
- 新文件 `engine/src/gpu/VegetationScene.ts`：持有 GPU 端的 PlantRecord、CellRecord、装配表（来自 Product 植被段，按 Product 表槽拼接）、两份植物状态缓冲；随场景发布的代次一起换代。
- 新文件 `engine/src/gpu/VegetationAbi.ts`：§3.8、§3.10、§4 里所有记录的 WGSL 结构和 TS 常量，作为唯一定义源。
- `GpuRenderWorld.ts` / `ScenePublication.ts`：把 VegetationScene 挂到运行时，向 ViewGeometryExecution 暴露绑定。
- Pine 示例的 `activePlacementCapacity` 从 2,097,152 改为按植物材质域行数计算。

### 6.2 主视图每帧顺序

`PackedVisibilityPass` 内，顺序固定：

1. `view_geometry_instances`（现有）：写场景槽的帧实例记录。
2. **V1** cell 剔除 + **V2** 植物分类（首遍，用上一帧 HZB）：写植被种子 A、替身列表 A、植物拒绝列表。
3. 遍历首遍：CPU 种子批（非植被）+ GPU 种子批 A → cluster 引用、体素引用、派生记录。
4. packet + 三角形光栅首遍（现有，加溶解类，§6.5）。
5. **V6** 替身光栅 A（新的渲染通道，load 深度和可见性，深度测试）。
6. 当前帧 HZB（现有 `CurrentHzbLateRecheck`）。
7. 恢复遍：现有节点拒绝复查 + **V2b** 植物复查 → 植被种子 B、替身列表 B → 遍历恢复遍 → packet/光栅恢复遍 → 替身光栅 B。
8. **V5** 体素（D5 决定是否保留）：5a 深度、5b 负载（计算着色器，用当前帧 HZB 拒绝被挡住的砖）→ 5c 合并（全屏渲染通道，`frag_depth` + 可见性键，深度测试）。
9. 下一帧用的 HZB（现有，基于包含体素的最终深度）。

### 6.3 V1 / V2 / V2b：植被分类

新文件 `engine/src/shaders/vegetation_classify.ts` 和 `engine/src/render/vegetation/VegetationClassify.ts`。

- **V1**（每个线程处理一个 cell）：视锥测试 + 最近距离 ≤ `maxCullDistance` + 上一帧 HZB → 可见 cell 列表，以及按植物数前缀和得到的派发参数。
- **V2**（每个线程处理一株植物；按可见 cell 的植物区间间接派发）：
  1. 读植物的第一个实例行：变换、包围体；算距离 d、视线仰角、投影的替身 texel 尺寸 p = texelMetres × 焦距 / d；
  2. 绘制距离：d > cull → OUT；d 在 [0.8, 1]·cull 之间 → 标记绘制距离溶解；
  3. 仰角 < −10° → 强制 DAG；
  4. 状态机（DAG / BOTH / IMPOSTOR），阈值 τ = 0.8 px，溶解带为 τ 两侧 ±12% 的距离，滞回按 SmartImposter 的 h1 = 0.5·ls、h2 = 2·ls（ls = lodScale）；结果写回植物状态缓冲；
  5. 视锥 + 上一帧 HZB 测试植物包围盒；不通过的写进植物拒绝列表；
  6. 输出：DAG 或 BOTH → 为每个材质域写一个种子（`instance = firstInstanceRow + d`，`geometry` = 该域的资产，`rootNode` = 资产根节点）；IMPOSTOR 或 BOTH → 写进替身列表（按 16 个对数深度桶）；计数写进 control。
- **V2b**：用当前帧 HZB 复查植物拒绝列表，规则同上，输出到 B 组列表。

### 6.4 遍历扩展

`view_geometry_selection.ts`：
- `select_nodes`：节点是 `PART_REF` 并且需要细化（E_proxy 投影 > SSE）时：
  1. `slot = derivedBase + atomicAdd(&control.derived_instances, 1)`；超出容量 → `atomicAdd(derived_dropped)`，不展开（对应的粗层 cluster 会因为同一个 E_proxy 被画出，所以画面不会出洞）；
  2. 调用 `eengine_frame_instance_build` 写派生记录（植物 × 部件），写派生 identity；
  3. 为部件资产的每个根节点生成子记录 `(slot, 部件资产的几何槽, 根节点, 0)`。
- `select_groups`：组带 `GROUP_VOXEL` 时，选中的体素簇写进体素队列，不进 packet；组带 `GROUP_PART_PROXY` 时，没有 cluster 要选，跳过。
- `ViewGeometryExecution.ts`：分配派生区、体素队列、GPU 种子批；`GeometryTraversalPlan(.Pages).ts`：植被实例不进 CPU 计划。

### 6.5 三角形：溶解类

- `view_geometry_packet.ts` 的 `packet_bin`：实例所属植物处于 BOTH 状态（或绘制距离溶解）时，分到"溶解"光栅类。植物的槽号由植物侧表反查：派生槽的派生 identity 里带植物，场景槽用一张 `instanceToPlant` 表。
- `native_packet_visibility.ts`：溶解类的片元按 `veg_rand(通道 1)` ≥ meshFade 丢弃；绘制距离溶解用通道 2。只有溶解带内的植物付这个代价。

### 6.6 V5：体素光栅

新文件 `engine/src/shaders/vegetation_voxel_raster.ts`、`engine/src/render/vegetation/VoxelRasterPass.ts`。

- **5a 深度**：每个线程处理一块砖。算砖的屏幕投影矩形（通常 1–4 像素），先测当前帧 HZB。对矩形内每个像素，沿相机射线在 4³ 位域里做 DDA，命中就把量化深度写进 `voxelDepth: array<atomic<u32>>`（屏幕分辨率）。按项目的深度约定选 `atomicMax`（反向 Z）或 `atomicMin`，M3-1 核对主视图的约定。
- **5b 负载**：重跑一遍，深度等于缓冲值的线程把（实例槽、簇描述符、砖、体素）写进 `voxelPayload`。同深度并列时取簇描述符小的那个，保证结果确定。
- **5c 合并**：全屏片元 pass，`voxelDepth` 非空时写 `frag_depth` 和聚合键，深度测试和三角形、替身结果正确合并。
- 跨近平面，或投影矩形 > 8×8 像素的砖，改走硬件立方体代理（和 VSM 同一条路径，§6.9）。

### 6.7 V6：替身光栅

新文件 `engine/src/shaders/vegetation_impostor.ts`（顶点 + 片元）、`engine/src/render/vegetation/ImpostorRasterPass.ts`、`engine/src/gpu/ImpostorAtlasPool.ts`。

平台试验 X1 表明写 `frag_depth` 会让每个光栅片元都做完整步进，所以替身分两遍（I13），两遍都不写 `frag_depth`。

- **选帧**：重心权重四次方锐化后按概率选一个帧，随机数只取（植物种子、帧号、通道 3），不取像素，保证 A、B 两遍栅格化同一个网格、深度精确相等。抗重影由帧间随机加 TAA 完成。
- **顶点（A、B 共用）**：`instance_index` → 桶内植物 → PlantRecord → ImpostorDescriptor → 所选帧的 ImpostorDepthGrid；每株 16×16 格 × 6 个顶点（1,536 个），空格输出退化三角形；顶点 = 帧平面上的点沿帧方向位移到保守高度，再乘植物变换；位置声明 `@invariant`。
- **A 遍片元**：网格/替身溶解（通道 1）、绘制距离溶解（通道 2）、按所选帧该点的覆盖率随机裁剪（通道 5，阈值在 [0.03, 0.97]）；不输出颜色，深度写入（`greater`）。
- **B 遍片元**（深度 `equal`、只读）：逐行移植 `impostor.rint`：
  1. 射线变换到植物空间，和 AABB 求交得 [t0, t1]；
  2. mip = log2(足迹 / texel) − 0.75，步进阶段只采样四舍五入后的单一 mip；
  3. 帧空间步进：只认空到实的正面穿越，实体是表面后 0.12R 的薄壳，覆盖率每次穿越判定一次（通道 5），自适应 6–40 步，命中后 6 次二分；
  4. 写聚合键（§4.8，帧号 + 命中 texel 坐标）；未命中时用 A 遍的网格点坐标写键，保证有深度的像素一定有键。深度保持网格深度，误差在 0.12R 薄壳内。
- **图集绑定**：四个 `texture_2d_array`（基础级、完整级各四个）+ FrameLocation 表 + ImpostorDepthGrid + 驻留表（完整级没驻留就用基础级）。
- **绘制**：A、B 两遍各 16 条 `drawIndirect`，桶从近到远。

### 6.8 表面

- `native_surface.ts` / `native_execution_bins.ts`：键解码后，聚合键进入独立的"聚合"执行箱，不走材质程序，属性由 `engine/src/shaders/vegetation_surface.ts` 给出：
  - 替身：按键里的帧号和 texel 坐标采样图集（mip 按像素足迹），得到 √albedo、AO、法线、可见度；
  - 体素：读体素属性。
- 输出和三角形表面相同的结构，再加两个字段：离散度和聚合标志。
- 聚合体光照（在 `native_surface_lighting.ts` 里加分支，语义移植 SmartImposter 的 `impostor.rchit`）：
  - 树类：法线 × max(spread, 0.2) 参与 Lambert，透射保持满强度；
  - 只有叶的类别：spread 缩放全部日光；
  - 透射 = albedo × 物种平均透射色，用宽波瓣；
  - 天空可见度 = a + 2/3·b.y；AO × mix(0.7, 1, 天空可见度)。
- `primary_surface_identity.ts`、`primary_surface_motion.ts`：聚合分支（§4.9）。

### 6.9 VSM

- `ShadowGeometryWork.ts`：VSM 视图的植被分类用"clipmap 级"模式：植物包围盒所在的最细 clipmap 级 ≤ `L_mesh`（默认 2）用 DAG，否则用替身；切换时把植物包围盒覆盖的页标记损伤（走现有的 `VsmDepthBoundsPass` 损伤路径）。
- `VsmGeometryRaster.ts` 新增两条路径，都写 `depth32float` 图集页（`greater` 比较）：
  - 替身阴影：按（植物，受影响的页）实例化画深度网格 A 遍，帧取光照方向周围 3 个帧里随机的一个（通道 4，按植物和帧号），覆盖率随机裁剪的阈值按帧号用黄金比例旋转，累积后得到斑驳的透光；比主视图少了树冠内部的多层衰减，M4-5 用亮度比验收；
  - 体素阴影：随 D5 决定。

### 6.10 GI、世界光线、几何查询

- 查询割：每个装配域在 cook 时标出误差 ≤ `queryCutError` 的那一级组（默认取装配粗层里三角形数 ≤ 每株 2,000 的最细一级），写进 `GeometryQueryDirectory` 的终端前缀。
- `gi_voxel_build.ts`、`world_ray_geometry.ts`（以及 `WorldModelDirectory.ts`）、`GeometryQueryDirectory.ts` / `GeometryQueryWorkingSet.ts`：对植被资产只使用查询割；`PART_REF`、体素组、替身一律忽略。
- 拾取结果返回植物（植物首个实例槽），不返回部件。

### 6.11 时域

- `examples/integrated/pine-forest/main.ts`：`temporal_jitter_enabled = true`，开启 TAA；FSR3 打开时由 FSR 负责累积。
- `NativeTaaRuntime.ts`：聚合像素和溶解带像素做历史拒绝时，只按颜色方差裁剪；表示标签变化（三角形 ↔ 替身 ↔ 体素）只降低历史权重（×0.5），不清空历史。
- 降级档（TAA 关闭）：`veg_rand` 的帧号固定为 0、改用 8×8 蓝噪声；替身改为按权重混合 3 个帧（不随机选）。

### 6.12 图集与地面层流式

`ImpostorAtlasPool.ts`：
- 基础级在粗层包里，启动时全部驻留；
- 当某个装配的基础级 texel 投影 > 1 px 时，它需要完整级：按最近优先，在预算（默认 256 MiB）内上传；上传按每帧字节上限（默认 8 MiB）记录进帧，不阻塞渲染；
- 页分配用 LRU；地面层页同理，按距离优先。

### 6.13 RendererCore 溢出控制

- `derived_dropped`、`voxel_dropped`、`VEGETATION_SEED_OVERFLOW` 任何一个非零 → 植被 SSE ×1.25（上限 ×8），连续 120 帧干净后 ×0.95 回落。
- 删除工作区里未提交的根批次逻辑（I18）。

---

## 7. 计数器与 DevTools

- `debug/GpuFrameCounters.ts`、`devtools/RendererInstrumentation.ts`：接入 §4.3 新增的 8 个字段，以及每像素替身片元数（调试开关，原子计数）、替身平均步进步数。
- `devtools/NativeScopeCatalog.ts` 新增 GPU 时间戳范围：`vegetation.classify`、`vegetation.impostor`、`vegetation.voxel`（5a/5b/5c）、`vegetation.impostor-shadow`、`vegetation.voxel-shadow`。
- Pine 示例的 `window.__pineForest.report()` 增加 `vegetation` 字段（上面全部计数）。

---

## 8. 测试计划

按 [VALIDATION](../VALIDATION.md)：步骤完成后跑模块检查，里程碑跑一次闭合。

| 类别 | 测试 | 时机 |
|---|---|---|
| C++ 单元 | 卡片几何化 IoU ≥ 0.97（合成 alpha 图）；量化解码无裂缝（相邻 cluster 共享顶点逐位相等）；PART_PROXY 互斥不变量（随机 SSE 扫描）；体素占用包含；斑块不重新散布（放置逐位一致） | M1、M3 |
| 契约测试 | `GeometryAbiV5` 编解码往返；可见性键 ABI 6 往返（含边界值）；控制头 128 B 偏移；PlantRecord/CellRecord 解析；遍历计划排除植被实例 | 每步 |
| GPU oracle | `vegetation-part-ref`：派生记录的变换和身份正确；`vegetation-dissolve`：同一像素只有一份表示（不重叠、不出洞）；`vegetation-voxel-raster`：两遍光栅与 CPU 参考一致；`vegetation-impostor`：替身与网格亮度比、轮廓 IoU；`vegetation-key-abi6` | M2–M4 |
| 现有 oracle 更新 | 覆盖率 oracle 改按 OEGPACK 7 夹具；`view-geometry-*` 系列按新控制头；透明度质量 | M1–M2 |
| 闭合 | `validation/labs/pine-forest/forest-measure.mjs`（提交它，并加入植被计数）：一次加载，8 个视角加运动路径，记录 GPU 范围、计数、截图；Zorah 用 `zorah-harness.mjs` 做回归 | 每个里程碑 |

验收指标见[植被工作线](../workstreams/vegetation.md)「目标与验收」。

---

## 9. 平台试验（M0，先于实现）

放在 `validation/labs/vegetation-platform/`，独立页面，不改引擎代码；结论写进[性能基线](../performance/README.md)。

结果（2026-11-23）：X3 通过；X1 不通过，采用备选 X1c（保守深度网格两遍），已改 I13；X2 不通过，体素层待定（D5）。

**D5 的判定（M1-9）**：在 Pine 的阶段 A 产物上，cook 额外输出体素候选证据（每个候选组的砖数、e_vox、e_tri，不写进包）；离线工具 `validation/labs/pine-forest/voxel-budget.mjs` 用 CPU 在 8 个视角上按示例的 SSE 计算 DAG 割，分别统计"切换到体素"和"不切换"两种情况下每帧的砖数与三角形数。规则：
- 最差视角的砖数 ≤ 50 万（按 X2b 的屏幕四边形约 0.7–1.4 ms），并且同一割下三角形方案的三角形数 ≥ 砖数的 4 倍 → **保留体素层**，M3 照做；
- 否则 → **去掉体素层**：删 M3，格式里的体素段保持为空，替身切换阈值 τ 往近推，用 M4 的闭合测量标定。数字见[性能基线](../performance/README.md)「植被平台试验 X1–X3」。

| # | 试验 | 判据 | 影响的决策 |
|---|---|---|---|
| X1 | 同一组重叠代理盒：写 `frag_depth` 与不写，在 Chrome/Dawn（D3D12）上的片元着色次数和耗时 | 写深度后每像素片元数 / 耗时 ≤ 2.5 倍 | I13；如果超出，替身改为两遍（先写深度、再写键），或把切换距离往远推 |
| X2 | 100 万块砖的两遍原子光栅 + 合并，1080p | ≤ 1.0 ms | I11；如果超出，近中距离多用硬件立方体代理 |
| X3 | `texture-compression-bc` 特性；2048² × 64 层 BC3/BC5 数组；采样吞吐 | 特性可用，创建成功 | I13、D4 |

---

## 10. 迁移

1. 删除 `OegPackV6.ts` 和 `GeometryAbiV4.ts`，换成 `OegPackV7.ts` 和 `GeometryAbiV5.ts`；C++ 的 `*V4` 结构改名 `*V5`；布局生成器的版本表从 `[4, 5]` 改成 `[5]`，删除 V4 的 JSON 和生成文件。
2. 所有夹具和示例资产重新 cook：测试夹具、Pine（用新的装配清单）、Zorah（2–3 小时，C 盘先清出空间）。
3. 可见性键 ABI 6 上线时，所有读键的地方（表面、执行箱、计数 pass、调试视图）一次改完。
4. 文档：工作线完成后，结论并入 [Visibility](../domains/visibility.md) 和 [Virtual Assets](../domains/virtual-assets.md) 两份 domain 文档以及性能基线，工作线两页移到 `history/`。

---

## 11. 文件清单

**新增**

| 位置 | 文件 |
|---|---|
| C++ cook | `engine/tools/asset-core/src/vegetation/{Cardify,AssemblyDag,Voxelize,ScatterPatches,Cells}.cpp`（头文件在 `include/eengine_asset/`；Cardify M1-3、AssemblyDag M1-4 已建，部件拆分并入 AssemblyDag）、`src/geometry/PositionQuantization.cpp` + `include/eengine_asset/PositionQuantization.h`（M1-5 已建）、`vendor/{clipper2,earcut}`（M1-3） |
| 布局（M0-4 已建） | `engine/tools/asset-core/geometry-layout-v5.json`、`engine/src/assets/GeometryLayoutV5.generated.ts`、`include/eengine_asset/GeometryLayoutV5.generated.h` |
| JS 编排 | `engine/tools/vegetation/{assembly-manifest,scene-assembly-input,coverage-descriptor,cardify-scene,assembly-stage-a,quantization-report}.mjs`（M1-2 至 M1-5 已建）、`tools/pine-forest-pipeline/derive-vegetation-manifest.mjs`（M1-2）、`engine/tools/vegetation-bake/{bake.mjs,page/}` |
| 烘焙内核 | `engine/src/vegetation/bake/{VoxelAttributeBake,VisibilityGrid,ImpostorBake,GroundLayerBake}.ts` |
| 格式 | `engine/src/assets/GeometryAbiV5.ts`、`engine/src/assets/OegPackV7.ts`、`engine/src/assets/geometry-product/VegetationSections.ts`；C++ `include/eengine_asset/VegetationFormat.h`（M1-1 已建，V5 结构同时加在 `GeometryAbi.h` / `OegPackFormat.h`） |
| 运行时 | `engine/src/gpu/{VegetationAbi,VegetationScene,ImpostorAtlasPool}.ts`、`engine/src/render/vegetation/{VegetationClassify,VoxelRasterPass,ImpostorRasterPass}.ts`、`engine/src/shaders/{vegetation_classify,vegetation_voxel_raster,vegetation_impostor,vegetation_surface}.ts` |
| 测试 | `engine/tests/contract/vegetation-*.test.mjs`（M1-1：`vegetation-format-v5.test.mjs` + C++ 版式 oracle `asset-core/tests/VegetationFormatV5Test.cpp`）、`engine/tests/oracle/vegetation-*.mjs`、`validation/labs/vegetation-platform/`、`validation/labs/pine-forest/forest-measure.mjs` |

**修改**

`OegPackFormat.h`、`GeometryAbi.h`、`GeometryCooker.{h,cpp}`、`OegPackWriter.cpp`、`GltfImporter.cpp`、`DecodedGeometryProduct.cpp`、`cli/main.cpp`、`texture-codec/BcPageEncoder.cpp`、`generate-geometry-layout.mjs`、`cook-offline-scene.mjs`、`web-geometry-cooker`、`GeometryProductV1.ts`、`OegPackDescriptor.ts`、`GeometryControlIndex.ts`、`GeometryRootDirectory.ts`、`GeometryTraversalBounds.ts`、`VirtualGeometrySceneSourceV1.ts`、`AssetRelease.ts`、`ReleaseStartup.ts`、`GpuRenderWorld.ts`、`ScenePublication.ts`、`GpuScene.ts`、`ViewGeometryAbi.ts`、`GpuFrameInstanceAbi.ts`、`GpuVisibilityKeyAbi.ts`、`GeometryGroupReadiness.ts`、`virtual_geometry_product.ts`、`resident_geometry.ts`、`view_geometry_instances.ts`、`view_geometry_selection.ts`、`view_geometry_packet.ts`、`native_packet_visibility.ts`、`native_surface.ts`、`native_surface_lighting.ts`、`native_execution_bins.ts`、`primary_surface_identity.ts`、`primary_surface_motion.ts`、`gi_voxel_build.ts`、`world_ray_geometry.ts`、`WorldModelDirectory.ts`、`GeometryQueryDirectory.ts`、`GeometryQueryWorkingSet.ts`、`GeometryTraversalPlan.ts`、`GeometryTraversalPlanPages.ts`、`ViewGeometryExecution.ts`、`PackedVisibilityPass.ts`、`ShadowGeometryWork.ts`、`VsmGeometryRaster.ts`、`VsmDepthBoundsPass.ts`、`NativeTaaRuntime.ts`、`RendererCore.ts`、`GpuFrameCounters.ts`、`RendererInstrumentation.ts`、`NativeScopeCatalog.ts`、`examples/integrated/pine-forest/{main.ts,cook.mjs}`、`tools/pine-forest-pipeline/assemble-forest-source.mjs`、`docs/porting/renderer.md`

**删除**

`engine/src/assets/OegPackV6.ts`、`engine/src/assets/GeometryAbiV4.ts`、`GeometryLayoutV4.generated.*`、`geometry-layout-v4.json`（随 I2）
