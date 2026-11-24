---
id: design/eengine-gi-p2-sdf-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-gi-rework-2026-11.md
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/asset-core/include/eengine_asset/MeshSdfFormat.h
    - engine/tools/asset-core/src/geometry/MeshSdf.cpp
    - engine/tools/asset-core/src/geometry/MeshSdfMask.cpp
    - engine/tools/offline-mask-coverage.mjs
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/src/assets/MeshSdfFormatV1.ts
    - engine/src/assets/OegPackV6.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiSdfClipmap.ts
    - engine/src/render/gi/v3/GiSdfClipmapPlan.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_sdf_compose.ts
    - engine/src/shaders/gi_screen.ts
    - validation/labs/gi-visual/p2-sdf-sizing.mjs
---

# GI P2 实施设计：离线 cook 的稀疏 SDF brick（2026-11-23 草案，2026-11-24 评审定稿）

**依据**：[GI 改造方案](eengine-gi-rework-2026-11.md) 的 P2，路线按方案原文，不在这里重选：静态网格在 cook 阶段生成每个网格的稀疏 SDF brick，放进 OEGPACK；运行时只把实例变换后的 SDF 合成进 clipmap（min 合并），不再逐三角形体素化；追踪改成 sphere tracing；cook 产物、运行时合成、追踪一次切换，旧体素建造链整条删掉，不留桥。进度和决策在 [GI 改造工作线](../workstreams/gi-rework.md)，实测数字只记在[性能基线](../performance/README.md)（本文只写量级）。

本文状态：**定稿（2026-11-24 用户评审）**。第 3 节两项决定和第 11 节的问题都已确认，结论写进了对应各节，决策原文在[工作线决策记录](../workstreams/gi-rework.md#决策记录)。按本文施工。

## 1. 要解决的问题（摘自方案第 2 节，不展开）

- 世界建造每帧 2.5–3 ms（GPU 上逐三角形体素化），走动时帧时间尖峰几乎都来自它；Bistro 换源时整份重建，卡顿 160–180 ms。
- 二值体素 DDA 加前缀 popcount 的追踪是最贵的单个 pass，射线分支发散严重。
- 盒体素挡天空、保守外壳漏光，靠覆盖率去猜。

## 2. 原理：为什么距离场可以离线算

### 2.1 SDF 是什么

距离场（distance field）在空间里每个点存一个数：这个点到最近表面的距离。表面上为 0，离表面越远越大。射线追踪时，站在某点读到距离 d，就知道以这一点为球心、半径 d 的球里没有任何表面，射线可以一次前进 d 而不会穿过东西，这就是 **sphere tracing**：

```text
t = 0
重复：
  d = 距离场(起点 + t × 方向)
  如果 d < ε：命中
  t += d
```

空旷处 d 大、步子大；靠近表面时 d 变小、步子变小。现在的二值体素只知道"这一格占没占"，只能一格一格走，每碰到占据格还要做一次前缀 popcount 查体素序号（方案第 2 节）。

**有符号还是无符号**：Brixelizer 存的是**无符号**距离（r8，`d < ε` 判命中），不要求网格封闭。Sponza 这类资产大量是开放的单面片，带符号距离（区分内外）对它们没有定义。本设计跟 Brixelizer，用无符号距离；薄墙不会被误判成实心，"厚度"由 ε 和 brixel 尺寸控制。

### 2.2 为什么可以离线

一个网格自身的形状不变，所以**在网格自己的局部坐标系里**，任意一点到这个网格表面的距离也永远不变。它只取决于网格本身，跟摆在哪里、摆几份、相机在哪都无关。这一部分可以在 cook 时算好，存进资产包：

- **cook 时**（离线，每个网格一次）：在网格局部空间里建一个稀疏网格，只在表面附近存 8³ 的 brick，每个 brixel 存一个 r8 距离。
- **运行时**（每个实例）：实例只有变换。一个世界空间点 p 到这个实例的距离 = 局部点 M⁻¹·p 处查到的距离 × 实例的缩放。多个实例的距离取最小值（min 合并），就得到整个世界的距离场。

这和 Lumen 的 Mesh Distance Field 加 Global Distance Field 是同一个思路：离线算每个网格的距离场，运行时合并成相机周围的 clipmap。Brixelizer 的不同在于它在运行时从三角形算距离（每帧有建造开销），只能参考它的数据组织（8³ brick、r8 图集、级联、按区域增量更新），不能参考它的建造方式。

### 2.3 和现在相比，运行时少做了什么

| 步骤 | 现在（V4 体素） | P2 之后 |
| --- | --- | --- |
| 找出 brick 里有哪些三角形 | GPU 上每帧做（coverage 串行遍历引用） | 离线做完 |
| 逐三角形算覆盖、子格占据、平面 | GPU 上每帧做（`scan_triangle` 三重循环） | 离线算成距离 |
| 运行时剩下的 | — | 每个 clipmap 体素查几个实例的 brick 取 min（一次纹理采样 + 一次比较） |

所以世界端的成本从"按三角形数算"变成"按新进入窗口的体素数和附近实例数算"，与网格精细度基本无关。

## 3. 两项决定（2026-11-24 用户确认）

### 3.1 动态物体

- **刚体移动**：网格 SDF 不变，只有实例变换变了。实例移动时，把它前后两帧包围盒覆盖的 clipmap 区域标成脏，按新变换重新合成（对应 Brixelizer 的失效任务，但不需要从三角形重建）。
- **蒙皮**：不在 P2 范围。运行时几何产品本身不支持 SkinnedMesh（`SceneGeometryCanonicalizerV1.ts` 直接报错 "does not support SkinnedMesh yet"），现在的 GI 里也没有蒙皮物体。几何产品支持蒙皮后再定。
- 因此运行时没有任何"从三角形建距离场"的路径，旧体素建造链可以整条删掉，符合方案。

### 3.2 存储位置：OEGPACK 7 的 SDF 段

- `OegPackHeaderV5` 偏移 272、280 的 `reserved1[2]`（各 8 B，写包时要求为 0，`OegPackWriter.cpp`）改为 `sdfSectionOffset`、`sdfSectionBytes`。头部仍是 352 B，`static_assert` 和植被段（288 起）不动。规范形式同植被段：长度为 0 时偏移也为 0；非 0 时偏移 ≥ 352 且不越界。
- 植被工作线规定 OEGPACK 7 的所有段在 M1 一次定完，它的 M1-8 才真正写包。所以这个字段要在 M1-8 之前定下来，并在[植被实现设计](eengine-vegetation-implementation-2026-11.md)的文件头一节和[植被工作线](../workstreams/vegetation.md)的决策记录里各加一笔（经用户确认后改，本文不直接改植被文档）。
- SDF 段的内部布局见第 4.3 节。
- **实施（P2-1，2026-11-24）**：OEGPACK 7 的写包器要到植被 M1-8 才有，所以现在由现役 OEGPACK 6.0 的写包器写 SDF 段。两版头部在 272 / 280 是同一对字段（`OegPackHeaderV4` 与 `V5` 都已改名），M1-8 直接沿用。没有 SDF 段的旧包两个字段都为 0，读包器照常接受。

## 4. cook 侧

### 4.1 在流水线里的位置

现有离线 cook（`engine/tools/cook-offline-scene.mjs` → C++ `asset-core`，`ParallelFor` 多线程）在写 OEGPACK 之前加一步"网格 SDF"（实现：`src/geometry/MeshSdf.cpp`，由 `OegPackWriter.cpp` 的 `WritePack` 调用）：

```text
网格（cook 后的精确叶子 cut：refineGroupId 无效的 meshlet，即渲染最细一级画的三角形，资产局部空间）
  → 每个三角形的 AABB 扩 4h 后覆盖的 brick，再剔除中心到三角形距离 > 4h + 半对角线的 brick（保守）
  → 每个 brick 的三角形桶（按 brick 键排序的三角形-brick 对）
  → 每个 brixel 的无符号点-三角形距离，量化到 r8（范围 [0, 4h]）
  → mip：h、2h、4h 三级，各自独立算（不从细级下采样，避免薄结构被抹掉）
  → 丢掉所有样本都是 255（≥ 4h）的 brick
  → 写 SDF 段（brick 表 + 压缩后的 brick 页）
```

- **按资产，不按实例**：同一个资产摆多少份都只算一次。这对 Pine Forest 这类重复度高的场景是关键（植被线里 1,824 棵组合树只有 17 个装配、124 个部件资产）。
- **体素尺寸**：最细一级在世界空间 h = 0.1 m（世界 clipmap 最细一层 0.2 m 的一半），2h、4h 给粗层用；更粗的 clipmap 层（0.8–3.2 m）从 4h 级三线性采样。**每个资产的 h 按资产单位存**：`brixelSize = 0.1 m ÷ 该资产所有放置里最大的线性缩放`，于是任何实例在世界空间都不粗于 0.1 m（2026-11-24 实施时定，原文"h 是资产局部单位下的世界尺寸"在 Sponza 上不成立：网格节点缩放 0.008，按资产单位 0.1 会细 125 倍）。离线流水线按网格统计 Catalog 放置的最大缩放，写进装配的 domain 列表和装配动作身份；直接导入 glTF 的写包路径对整个选择取同一个最大缩放（偏细，不会偏粗）。运行时距离 = 资产距离 × 该实例最小轴缩放。
- **量化**：`floor(d / 4h × 255)`，解码值不会大于真实距离（误差 < 4h / 255），sphere tracing 只会走得偏短。
- **上限**：单个资产超过 2^20 个 brick（解码 512 MiB），或一级 mip 的三角形-brick 对超过 2^26，cook 直接报错（通常是实例缩放错了），不静默降级。
- **Web cooker**：运行时导入用的 Web cooker（`engine/tools/web-geometry-cooker`，wasm，同一份 C++）在 P2 同步产出 SDF（已定），否则运行时导入的场景没有 GI 几何。wasm 下的 cook 时间记进性能基线。
- **Web cooker 实施（P2-1c，2026-11-24，ABI 12）**：
  - **单独的 SDF 阶段**：wasm 句柄（单次 cook 和两阶段 plan 都一样）在装配几何产品之前，按资产保留精确叶子 cut；描述符和全部页照常发布，不等 SDF。之后调用 `eengine_web_geometry_cook_build_sdf`，用和离线写包器相同的 `ExtractMeshSdfLeafTrianglesV1` → `ResolveMeshSdfMaskV1` → `BuildMeshSdfAssetV1` → `SerializeMeshSdfSectionV1` 产出 SDF 段，同时释放叶子 cut。这个阶段每个句柄只跑一次。TS 入口是修订对象的 `buildMeshSdf` 和 `WebGeometryRuntimeCooker.buildMeshSdf`，由 P2-2 在 GI 需要时调用。
  - **页保持解码态**：Web 端不压缩 SDF 页，段里的页目录写成 codec 0 的 asset block（偏移 = 全部 SDF 页首尾相接后的位置）。TS 端用同一个 `decodeMeshSdfSectionV1` 校验，并逐页核对 SHA-256。
  - **最大实例缩放**：由 TS 端从 GLB 场景实例（`worldMatrix`）按每个产品资产对应的图元取最大列长，作为参数传给 SDF 阶段，不改 canonical 输入格式。没有实例的图元按 1 处理，并计数 `unplacedAssets`。场景映射时整体的 `fitHeight` 均匀缩放不在其中，运行时按“资产距离 × 实例最小轴缩放”换算时再乘上。
  - **MASK**：覆盖率求值器从 `engine/tools/vegetation/coverage-descriptor.mjs` 移到引擎的 `material/AlphaCoverage.ts`，离线工具改为复用它，所以 Web 和离线是同一个生产者。Web 端用 `webCookMaterialSnapshotV1` 得到和运行时材质相同的外观程序，图像在 Worker 里用 `createImageBitmap` + `OffscreenCanvas` 解码（不预乘、不做色彩转换），没有解码器时 MASK 仍排除并给出原因。按 glTF 材质缓存，每个会话一次。Clipper2、earcut、Cardify 编进 wasm。
  - **身份**：`productId` 依然只覆盖几何（同离线）；ABI 升到 12（新增 2 个导出、3 个段号），producer version 改成 `abi12`。

### 4.2 MASK 材质（植物、帷幔）

只按几何算距离会把 alpha 镂空的卡片当成实心挡光（现在的体素用"几何覆盖率 × alpha"处理）。**做法（已定）**：cook 时对 MASK 三角形按 alpha 判定，alpha 低于材质 `alphaCutoff`（glTF 默认 0.5）的部分不贡献距离。植被卡片先按同一规则，植被线 D5（M1-9）定下后再回看；P2 不等植被线。BLEND 三角形始终不贡献距离。

**实现（P2-1b，2026-11-24）**：不在 brixel 上逐点判 alpha，而是复用植被线 M1-3 的两段现成代码，先把 MASK 三角形沿覆盖率轮廓切开，再照常算距离：

1. **覆盖率图**（JS，`offline-mask-coverage.mjs`）：对 catalog 里用到的每个 MASK 材质，用引擎自己的外观程序逐 texel 求 alpha 输出，得到 u8 覆盖率图（`.ecov`，`evaluateCoverage`，和植被卡片几何化同一个生产者）。图像走离线 canonical 解码缓存，和材质纹理烘焙命中同一条缓存。每张图是一个 CAS 动作，身份含 glTF 材质、被采样的纹理与采样器、编码后的图像字节和求值器源码；alpha 不只依赖一个 UV 集的仿射采样时判为不可约，该材质仍按排除处理。
2. **切割**（C++，`MeshSdfMask.cpp`）：精确叶子 cut 里的 MASK 三角形连同 UV（半精度解码）先放在一边；装配 domain 列表加一列覆盖率路径，有图时用 `CardifyDomainV5` 沿 cutoff 等值线切开，只把覆盖部分加进距离计算。轮廓简化容差取世界空间 h / 4（按该资产最大实例缩放换算），不设世界空间面积下限，免得成片小叶子被整片丢掉。整块透明时允许切成空（`CardifySettingsV5::allowEmpty`，植被默认不变）。
3. **退化情况**：覆盖率用的 UV 集不在 meshlet 里、材质不可约、或两个内容相同的 domain 去重成一个资产却带着不同的覆盖率（资产身份不含材质），都保持排除并计数（`sdfMaskTrianglesExcluded`、`sdfMaskCoverageConflicts`）。资产记录用 `maskCoverage` / `maskExcluded` 两个标志区分。直接导入 glTF 的写包路径没有材质信息，MASK 仍按排除处理。

### 4.3 SDF 段布局（P2-1 实现；字节布局以 `MeshSdfFormat.h` 为准，TS 镜像 `MeshSdfFormatV1.ts`）

| 部分 | 内容 |
| --- | --- |
| 位置 | 包元数据内、紧跟 asset block 目录（16 B 对齐），所以 `packContentHash` 覆盖整个段；之后按 256 B 对齐到 `pageBlobOffset` |
| 段头（64 B） | 魔数 `OSDF`、版本 1、段长、资产数（= 包的资产数，同序）、brick 数、页数、每页 128 brick、世界空间 h（0.1）、3 级 mip、8 brixel、带宽 4 brixel、三张表的偏移 |
| 资产记录（64 B / 资产） | 网格原点（资产空间，三级共用）、标志（`maskExcluded`、`blendExcluded`）、每级 mip 的首 brick 与数量、每级 brick 网格尺寸（3 × u16）、资产单位的 h |
| brick 表（8 B / brick） | brick 坐标 3 × u16、mip。按资产、mip、(z, y, x) 严格递增；第 i 个 brick 在第 i / 128 页的第 i % 128 个槽，不另存页号 |
| 页目录（64 B / 页） | 与几何页同一种 asset block 记录（SHA-256、文件偏移、编码 / 解码字节、codec 0 或 1、CRC32），`kind = 2`、`logicalId` = SDF 页号 |
| 页数据 | 每页最多 128 × 512 B，zstd 压缩（压不小就存原样），追加在几何 / 查询块之后，排到文件末尾 |

页目录、校验和、流式加载复用现有几何页的机制，不新增一套。**常驻按 GI clipmap 窗口决定**（包括屏幕外和身后），不跟随几何的可见性流式：几何按可见性调页，身后的 SDF 缺页会直接漏光。

- **身份**：Geometry Product 的 `productId` 只覆盖几何，不含 SDF 段；`packContentHash` 覆盖段目录，每页由自己的 SHA-256 认证。
- **发布**：发布记录 `eengine-geometry-release-v1` 加 `meshSdf`（按页的 blob id），blob 类别 `mesh-sdf`（`releaseKinds` 末尾追加，旧索引不变），不进 bootstrap；没有 SDF 段的包不写这个字段。运行时加载器核对它与包目录逐页一致。
- **读包**：C++ `ValidateOegPackV4File` 与 TS `openOegPackV6` 用同一套规则校验段（`ValidateMeshSdfSectionV1` / `decodeMeshSdfSectionV1`），TS 端 `pack.meshSdf` / `readMeshSdfPage` 给 P2-2 用。

## 5. 运行时

### 5.1 GPU 资源

| 资源 | 格式 | 说明 |
| --- | --- | --- |
| 网格 SDF 图集 | 3D 纹理 `r8unorm`，可过滤 | 常驻资产的 brick，只通过 `writeTexture` 上传，不需要存储写入 |
| 资产 brick 查找表 | 存储缓冲 | 资产局部 brick 坐标 → 图集位置 |
| 世界 clipmap | 每层 96³（12³ 个 brick 的范围），5 层 | 合成后的世界距离；**密集存储，不再有 brick 间接寻址**（方案："没有间接寻址"） |
| 实例网格 | 存储缓冲 | clipmap 区域 → 与之相交的实例列表，供合成用 |

世界 clipmap 用密集存储：5 × 96³ 个体素。用 `r32float` 存储纹理约 18 MB，比现在的世界端预算小。`r32float` 在 WebGPU 核心规范里可以做存储纹理但不可过滤，追踪时手动三线性（8 次读取），或在 sphere tracing 里用最近点读取加安全系数。`r8unorm` 存储写入不在核心规范里（需要可选特性），所以图集只上传、不在着色器里写。

**实施（P2-2，2026-11-24，`GiSdfLayout.ts` 规划 + `GiSdfWorld.ts` 持有 GPU 资源）**：

- **数据来源**：几何产品的修订源新增 `openMeshSdf()`（`GeometryMeshSdfSourceV1`：校验过的段 + 按页读解码后的 brick）。离线包直接读包里的段；Release 按 `meshSdf` blob 读页、解码、核对 SHA-256；Web 路径由 Worker 在烘焙结束后跑 SDF 阶段（每个宏任务一个资产，不挡页请求），用 `MeshSdfReady` 事件把段和页转给主线程，每个修订恰好一次（修订先被替换、生产者没有该阶段或阶段失败都发 null）。Model 内容存储在释放不可重放的生产者之前把 SDF 复制进内存，再交给后续的读者。`VirtualGeometryResidency.openMeshSdf()` 给 GI 用。
- **mip 与层**：clipmap 第 k 层采样 mip `min(k, 2)`。
- **常驻**：某实例的 mip m 网格盒与任一采样 m 的层窗口相交，就需要该资产的 mip m（屏幕外、身后同样算）。准入顺序：粗 mip 优先，再按到相机的距离、再按键；按顺序装进图集容量，装不下的整个 mip 记为缺失（不留半个 mip），由合成退到更粗的 mip。不再需要的 mip 被驱逐。新 mip 取最低空闲槽，所以一个 mip 的 brick 通常连续。
- **图集**：默认 64 × 64 × 16 = 65,536 个 brick（512 × 512 × 128 `r8unorm`，32 MiB），槽 s 在 (s mod 64, ⌊s/64⌋ mod 64, ⌊s/4096⌋) × 8 texel。上传用 `queue.writeTexture`，同一 brick 行里 x 连续的槽合成一次写入，每帧上限 `uploadBricksPerFrame`（默认 2048 个 brick = 1 MiB）。
- **资产记录（64 B / 资产）**：原点 f32×3、mip 0 的 h（资产单位）；每个 mip（偏移 16 + 12m）：网格 x | y << 16、z、查找表偏移（无则 0xffffffff）；52 位标志：位 0–2 = 该 mip 可用（含没有 brick 的 mip），位 8–15 = 段里的资产标志。
- **查找表**：每个已发布的 mip 一张稠密网格（z、y、x 顺序，u32），值为槽号，没有 brick 的格子是 0xffffffff（该处距离 ≥ 带宽）。总量上限 `maxLookupEntries`（默认 4M 项），超出的 mip 整个不发布并计数。
- **实例记录（64 B / 实例）**：世界→资产仿射的三行（vec4）、资产记录号、距离缩放（线性部分的最小奇异值，资产距离 × 它不会超过世界距离，剪切也成立）、场景槽号。实例来自 GpuScene 的 CPU 实例记录（`product_table_slot` + `geometry_record_index` − `assetReferenceBegin`），GeometryPending 的不计。
- **实例网格**：按 clipmap 环形行（`giRingIndex`，每层 12³ 个 8³ 体素的 brick）存 CSR：该 brick 与实例在该层 mip 的网格盒相交的实例，升序。与图集常驻无关（合成从资产记录读常驻、退到粗 mip）。上限 `maxGridEntries`。
- **可见性时序**：`prepare()` 在后台单飞，基于图集状态的快照做规划并读完所有新准入 brick；`encode()` 在帧命令上应用规划（规划基于的状态已变则丢弃）、上传一批、重写表。一个 mip 只有所有 brick 都上传后才进表；被驱逐的 mip 在其槽被复用的同一帧离开表。`queue.writeTexture` 落在上一帧提交与本帧命令之间，所以 GPU 不会通过不拥有某槽的表读到它。
- **还没有**：合成、距离传播、追踪（P2-3）；`GiSdfWorld` 尚未接进 `GiWorld` 的帧流程（P2-3 切换时一起接，`giSdfWorldProduct()` 已把 `VirtualGeometryResidency` 转成它的输入）。

### 5.2 合成（替代整条建造链）

- **触发**：clipmap 原点滚动时新进入的那一片（每层每轴最多 8 个体素厚的板），以及实例移动、增删时它前后包围盒覆盖的区域。沿用现在的环形寻址和"每帧预算、跟不上就晚一点"的原则。
- **做法**：每个脏体素由一个线程负责：查实例网格得到附近实例，逐个做 `d = 图集采样(M⁻¹·p) × 缩放`，取 min 后直接写回 clipmap。一个体素只有一个写者，不需要原子操作（WebGPU 不能对存储纹理做原子操作，2026-11-24 评审改）。
- **空旷处**：网格 SDF 只在表面附近有 brick，离表面超过 4h 的地方没有值。合成后在脏区域内跑一遍有限步的距离传播，让空旷处也有较大的距离，sphere tracing 才能大步走。先用 JFA（轮数固定，成本可预算），不够再换 Brixelizer 的 eikonal pass。
- **不均匀缩放**：距离按最小的轴缩放取，保守（只会让步子变小，不会穿过表面）。

### 5.3 追踪

按 Brixelizer 的顺序：从射线起点所在的最细层开始，sphere tracing；走出该层窗口或距离超过该层的可靠范围时升到粗一层，只升不降；`d < ε` 判命中，ε 取 0.5 个该层体素。射线起点沿表面法线偏移 ε + 1 个该层体素，避免无符号距离在表面附近一出发就判命中。替换 `gi_trace.ts` 里的 `gi_world_trace_level` 和 `gi_world_voxel_index`。屏幕端（P1 的全屏 HZB 步进、读上一帧画面）不变，仍在离开屏幕或被拒时交给世界端。

### 5.4 命中点的光照（与 P3 的关系，见第 11 节第 1 条）

距离场只有几何，没有材质和光照。现在的世界命中读的是体素自己的出射辐射度（体素建造时写入反照率，世界光照 4 个 pass 给体素打光）。整条体素链删掉以后，这个来源就没有了。Brixelizer GI 的做法是：radiance cache 只由上一帧画面填充（`FfxBrixelizerGIEmitPrimaryRayRadiance` 读 `SamplePrevLitOutput`），屏幕外从未见过的表面没有光照。

**已定（2026-11-24）**：按方案顺序，P2 不提前做 VSM 命中光照，也不单独做 cache。世界命中点用上一帧相机投影回 U1 的 radiance history，深度校验（沿用 0.1 m + 3%）通过就读，否则为 0。屏幕外没见过的表面暂时没有间接光，P3 的哈希网格辐射度缓存接上后直接替换这一步。P2 闭合的太阳项预期比 P1 低，不算回归。

## 6. 删除清单（切换时一次删掉）

- `gi_voxel_build.ts` 的建造链：`build_begin` → clear → coverage → allocate → resolve → publish，以及 `GiVoxelWorld` 的体素记录、物理槽、子格占据、平面体素。
- `GiWorldSource` / `GiWorldResidency` 里为体素化服务的部分：每层 cut、catalog、引用预算、跨帧续建状态机。保留"哪些实例在窗口内"的部分，改成填实例网格。
- `gi_trace.ts` 的占用 DDA、前缀 popcount、盒体素 / 平面体素判定、覆盖率透光。
- 屏幕端为体素误差加的补丁按方案 P4 逐条检查，P2 不动。
- 相关 GPU oracle（`gi-v3-voxel`、`gi-v3-trace` 等）按新表示重写；`gi-screen-equivalence` 的参考快照随追踪变化重新冻结。

## 7. 成本估算（Sponza，量级；数字见性能基线 2.2o）

用 `validation/labs/gi-visual/p2-sdf-sizing.mjs` 在 Sponza 源网格（26 万三角形、约 8,100 m² 表面）上数 brick、抽样真算距离：

| 项 | 量级 | 对比 |
| --- | --- | --- |
| brick 数（h = 0.1 / 0.2 / 0.4 m） | 约 1.3 万 / 2,500 / 560 | — |
| 未压缩 | 约 8 MiB | — |
| 压缩后（zstd 约 6.5×） | **约 1.2 MiB** | 现在几何 6.6 MB + 查询 1.4 MB；整个 Sponza 发布包约 75 MB（图像占 66 MB） |
| cook 时间（单线程 JS 原型，只算距离） | 约 30 s | 现在 Sponza 发布包编译约 44 s（metadata 26.5 s + payload 17.3 s） |
| cook 时间（C++、16 线程，推算） | 几秒 | 原型没用 BVH，也没并行 |

## 8. WebGPU 约束

- 没有 64 位原子：合成用 32 位 `atomicMin`（距离定点化），够用。
- `r8unorm` 存储写入、`r32float` 过滤都是可选特性：图集只上传不写，clipmap 用 `r32float` 存储加手动三线性。
- 每个阶段的存储缓冲上限（GI 的 GPU oracle 现在要求 16）：追踪不再需要体素记录、槽目录等缓冲，绑定数会下降。

## 9. 验收（按方案）

- 世界建造接近 0：走动时世界端 GPU 时间只剩合成和距离传播，目标在 0.5 ms 以内（方案预算表的"世界建造 接近 0"）。
- 世界续追（SDF）约 0.8 ms（方案预算表）。
- 旧体素建造链整条删掉，代码里不留桥。
- 跑一次 Sponza 闭合（同机、同一份 CPU 参考），和 P1 闭合对比；Bistro 走动的整份重建卡顿消失。同一会话里先跑 `cc0186c4`（P1 + 新截断阈值）作基线，再跑 P2。
- 画质口径（2026-11-24 定）：天空项不比 P1 差；太阳项因命中点只读上一帧画面会下降，不算回归，到 P3 再验。开发期同机对比用 RTX 2060 SUPER，最终验收用 GTX 1650 Ti。

## 10. 施工步骤（草案）

| 步骤 | 内容 | 检查 |
| --- | --- | --- |
| P2-1a | C++ 网格 SDF 生成（多线程、三级 mip、按实例缩放取 h）；SDF 段写包读包（C++ / TS）；发布与尺寸统计带上 SDF 页；合同测试（独立暴力距离对照、线程数无关、C++ / TS 字节一致、端到端 cook） | ✅ 2026-11-24：模块检查；Sponza 的 cook 时间和段大小见性能基线 2.2p |
| P2-1b | MASK：材质 alpha 程序求覆盖率图，C++ 沿轮廓切开 MASK 三角形 | ✅ 2026-11-24：合同测试；Sponza 离线流水线 34,940 个 MASK 三角形全部切开（性能基线 2.2q） |
| P2-1c | Web cooker（wasm）同步产出 SDF 段；Pine 的 cook 时间与段大小 | ✅ 2026-11-24：两种 wasm 产物重建；原生 ABI oracle 与 wasm 测试对照解析距离；Sponza 走 Web cooker 与离线流水线 brick 数逐个相同（性能基线 2.2r）。Pine 的冻结 cook 源不在本机，未测 |
| P2-2 | TS 读 SDF 段、上传图集、查找表；实例网格 | ✅ 2026-11-24：合同测试（规划、表、实例网格、SDF 传输）；GPU oracle `gi-sdf-world`（图集逐 texel 回读、表与 CPU 编码逐字节一致、多帧上传、驱逐与槽复用、容量拒绝、内容存储复制）；Sponza 规划见性能基线 2.2s |
| P2-3 | 合成、距离传播、sphere tracing、命中光照（按第 11 节第 1 条的决定）；一次切换生产路径，删除旧体素链 | 模块检查、GPU oracle 重写 |
| P2 闭合 | Sponza 一次加载 + Bistro 走动 | 对比 P1 闭合 |

## 11. 评审结论（2026-11-24，用户确认）

| # | 问题 | 结论 |
| --- | --- | --- |
| 1 | 命中点光照从哪里来 | 甲：按方案顺序，不提前做 VSM，不单独做 cache；世界命中点重投影读上一帧 radiance history（第 5.4 节）。乙（提前 VSM）、丙（保留体素光照）不采用 |
| 2 | 世界 clipmap 存储 | 密集存储，5 × 96³ `r32float`，约 18 MB；合成不用原子（第 5.1、5.2 节） |
| 3 | MASK 材质和植被 | cook 时按 alpha 判定，alpha < 0.5 不贡献距离；植被卡片先按同一规则，D5 定后回看（第 4.2 节） |
| 4 | Web cooker | P2 同步产出 SDF（第 4.1 节） |
| 5 | h 和 mip | h = 0.1 m，三级 mip（0.1 / 0.2 / 0.4 m）；无符号 r8 |
