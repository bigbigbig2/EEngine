---
id: eengine-offline-asset-compiler-2026-11
state: current
verifies:
  files:
    - engine/tools/image-payload-index.mjs
    - engine/tools/image-payloads.mjs
    - engine/tools/offline-cook-budget.mjs
    - engine/tools/offline-foliage-profile.mjs
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/texture-codec/CanonicalResampleNative.cpp
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/offline-asset-catalog.mjs
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/offline-geometry-checkpoint.mjs
    - engine/tools/offline-assembled-geometry.mjs
    - engine/tools/offline-geometry-products.mjs
    - engine/tools/package-access-units.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/CanonicalGeometry.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/CookedGeometryDomain.cpp
    - engine/tools/asset-core/src/product/DecodedGeometryProduct.cpp
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/asset-core/include/eengine_asset/GeometryZstd.h
    - engine/tools/web-geometry-cooker/src/WebGeometryCookerAbi.cpp
    - engine/tools/extreme-web-asset
    - engine/src/assets/geometry-product
    - engine/src/assets/OegPackV6.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/MaterialProduct.ts
    - engine/src/assets/InstanceProduct.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/tools/repack-asset-release.mjs
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/ImageTexturePages.ts
    - engine/src/assets/PcMaterialTextures.ts
    - engine/src/assets/codec
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/material/StandardAppearanceGraph.ts
    - engine/src/loaders/loadProductModel.ts
    - engine/src/loaders/gltf/streaming/GlbSceneCatalog.ts
    - engine/src/loaders/gltf/GltfTextureSource.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryDirectory.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryProductBytePool.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/GeometryProductMultiRuntime.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/tools/asset-release-accounting.mjs
    - engine/tools/asset-size-accounting.mjs
    - engine/tools/verify-offline-scene.mjs
    - engine/tools/offline-work.mjs
    - engine/tools/offline-release-verifier.mjs
    - engine/tools/offline-release-reader.mjs
    - engine/tools/offline-geometry-verifier.mjs
    - engine/tools/offline-geometry-inspector.mjs
    - engine/tools/offline-geometry-worker-pool.mjs
    - engine/tools/offline-geometry-verify-worker.mjs
    - engine/tools/offline-geometry-products.mjs
    - engine/tools/offline-assembled-geometry.mjs
    - engine/tests/contract/offline-publication-concurrency.test.mjs
---

# EEngine Offline Asset Compiler：Exact 优先的统一资产编译与发布

2026-11-07 范围更新：Geometry/Query 生成、产品/发布/恢复与运行时消费的未来目标统一由[虚拟几何新设计](eengine-virtual-geometry-reconstruction-2026-11.md)及[执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)定义。新设计尚未实施；上一版 Geometry 的实施与实测已归历史，不因新文档抹除。本文既有事实与原执行记录保留，纹理、材质及通用 Offline/CAS 职责继续有效。不得据新设计假定旧包已迁移或立即重跑全场景。

日期：2026-11-01。源码基线：`bc50a6398d1328c959c13d8373aa3defaf910293`，北京时间14:44:19。本文定义目标与取舍，不证明实现、移植、画质或性能通过；唯一实施状态见[执行计划](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)，固定来源与采用边界见[来源账本](../porting/renderer.md#offline-asset-compiler-research-2026-11-01)。

本文完整吸收原《离线 Cook：实例语义、查询数据与无损几何传输》及C1–C4计划，旧二文件删除，不保留平行设计。编译、产品身份、离线优化、CAS、发布布局及未来transport选择由本文负责；全局不变量仍由[Native Shading母稿](../architecture/native-shading.md)负责。现有[图片传输/驻留设计](eengine-extreme-web-asset-compression-2026-10.md)保留当前Runtime合同与算法说明，其执行记录保留原失败与结果；其中AVIF唯一路线不再冻结未来Offline codec选择。尚未发生生产切换时，当前AVIF与SoA4链仍是源码事实。

<a id="decision"></a>
## 1. 决策与范围

将Offline Cook视为Ahead-of-Time Asset Compiler：`Source → Catalog → Canonical IR → Usage/Whole-Asset Optimization → Typed Compilers → CAS → Package Planner → Range Release → 既有Runtime owners`。优化目标同时包含部署/网络字节、首屏、冷解码、CPU/RAM/VRAM峰值、增量构建和发布复用，不只比较`.oegpack`压缩率。

1. **Exact先行**：先删除确定死数据、常量、重复内容和重复表示，再无损transport；不以减少精度、LOD、覆盖、身份或场景范围换体积。
2. **产品语义、内容字节与位置分离**：具体材质不制造无依据的几何差异；重新分包不重新LOD Cook、不改变产品身份。
3. **大数据分页、小根索引**：Query、Image目录和Scene实例不必全量进入启动metadata；图索引也受合计工作集预算限制。
4. **Offline重工作、Runtime少工作**：codec在cold stream-in边界运行，解码进入既有GPU表示/资源owner；不默认引入每帧解压、独立submit或同帧GPU→CPU→GPU控制。
5. **少数稳定产品和owner**：不增加OfflineWorld、AssetRuntimeManager、PluginManager或第二个Renderer；不引入Project OS、碎片化YAML、Claims门禁。
6. **成熟实现优先**：已固定内核继续复用；新codec在源合同核对和本地成本比较后选择，不自写近似替代，也不凭上游数字宣布采用。

Compact只定义后续授权边界，不预建详案。正式GPU ABI、二进制record宽度和新类接口在启动对应单元时依据当时源码冻结；本文不把拟议名称当已落地格式。

2026-11-02落地边界：P1-4～P1-7以[Asset Release V1](../specs/offline-asset-release-v2.md)冻结Image5、Material/Scene/Instance及统一发布合同。Instance使用exact world matrix→可逐F32位重建的TRS列，否则matrix exception；没有预设独立carrier/custom列。空间目录采用简单64单位桶与完整world bounds，不引入3D Tiles/Morton框架；Planner采用bootstrap/stream×16个稳定affinity桶及有界shards。当前选择保留Exact语义和既有GPU owners，P2采用逐块meshoptimizer vertex v1 stride4+Zstd与OELC二进制locator，exact mask仅增加离线Zstd effort选择，未采纳新的图像codec；当前合同见[Release V2](../specs/offline-asset-release-v2.md)，实际数据与验证边界只读执行计划§19。

## 2. 当前源码事实与直接问题

| 链路 | 已读取的producer→consumer | 当前事实与问题 |
| --- | --- | --- |
| Native几何 | [Catalog](../../engine/tools/offline-asset-catalog.mjs) → [Importer](../../engine/tools/asset-core/src/import/GltfImporter.cpp) → [统一编译](../../engine/tools/compile-offline-geometry.mjs) | 两入口统一选定scene/primitive/instance域。普通共享与EXT TRS实例均生成prototype+placement；custom列明确拒绝；列式Instance/cell Scene Product已由统一Release编译。 |
| 内存与增量 | Canonical Primitive → [Action/CAS](../../engine/tools/asset-compiler-store.mjs) → LOD Product | 一次准入一个primitive；Native进程默认2GiB硬commit预算。单primitive仍在此上限内运行现有完整LOD算法，不宣称外存LOD或任意巨大primitive可处理。import与LOD分别缓存，等价编码在Canonical blob汇合。 |
| 几何身份/属性 | Canonical hash、[MaterialUsage](../../engine/src/assets/MaterialUsage.ts)、GeometryCooker | concrete material ID移出hash；保留alpha/two-sided、完整原LOD权重和属性。活性只控制最终发射，删除无consumer的TANGENT/UV/COLOR，不改简化精度。 |
| 几何产品 | DecodedGeometryProduct → Writer → 容器 reader → Provider | 此设计基线为 [OEGPACK5](../specs/oegpack-v5.md) / schema4 / binary4 / profile5 / WebCook ABI8。新生产格式见[虚拟几何执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。 |
| 驻留 | ResidentAttributes → GpuModelResidency/VirtualGeometryResidency/BytePool | 继续复用既有SoA4和16B分配。Query root+CSR+resident页在device共享64MiB CPU准入账本计费；读取/ready预算按G/Q实际extent，GPU上传只算geometry。 |
| Query | [QueryProduct](../../engine/src/assets/geometry-product/GeometryQueryProduct.ts) → Cut → Directory → WorkingSet/SCGI | small graph + 独立页correspondence；连续base、coarse invalid constant与raw例外，refineGroup+CSR替代展开children/parents对象图。coarse仍无exact覆盖证明，query cut下钻精确leaf；source身份/角点不变。 |
| Image生产 | [PcMaterialTextures](../../engine/src/assets/PcMaterialTextures.ts)、[ImageTextureCook](../../engine/src/assets/codec/ImageTextureCook.ts)、`extreme-web-asset/*` | Image5接通Usage channelMask/逻辑remap，R/RG走原BC4/BC5，RGB/RGBA保留原BC7；全消费mip常量plane零payload/零纹理分配，exact按constant/raw/Zstd选择。interior identity不绑定sampler/address，VT view保留真实border身份。canonical decode/mip、AVIF encode与quality evaluation共用local CAS；全局Planner对Image/Exact Blob去重与定位。普通specular A仍是shading数据，不以exact coverage冒充无损。 |
| Image消费 | `ImageTextureImport/KtxImport/Preparation/Pages` → [Transcoder](../../engine/src/gpu/ImageTextureTranscoder.ts) → [TextureResidency](../../engine/src/gpu/TextureResidency.ts)/[VT](../../engine/src/gpu/VirtualTextureResidency.ts) | Web冷导入PNG/Canonical KTX；P0-2使Offline复用同一受限KTX importer与扩展source选择。Offline AVIF→browser bitmap→RGBA upload→GPU mip/assembly/BC7/BC5/BC4，`data-rgba`走线性BC7 RGBA，exact R8独立且coverage常驻。KTX输入能力不等于direct BC transport。 |
| Material/发布 | [AppearanceGraphCompiler](../../engine/src/material/AppearanceGraphCompiler.ts)、`CanonicalMaterial`、`shaders/native_material`、`AppearanceProgramRegistry`、`GpuNativeMaterialPublication` | 图DCE/readMask、native code、literal/parameter分离保留；正式Material Product分别intern Definition/F32参数/bindings/samplers/transforms，恢复独立Standard可变参数或原custom图；发布消费统一Release，不再加载原glTF材质JSON。 |
| Model/Scene | `ModelDefinition/ModelAsset/InstanceSet/RenderSource` → [ScenePublication](../../engine/src/gpu/ScenePublication.ts) | Scene/cell/列式Instance经loadAssetRelease进入既有ModelAsset/InstanceSet；Geometry admission按独立Product身份共享。sourcePlacements仍展开placement×model primitives的CPU记录，不能因文件列式化就声称Runtime复杂度变O(N+P)。 |

P0-2已修复原specular A被`data-rgb`置255、Offline忽略Basis扩展source、Native导入全部scene节点和未绑定primitive误用材质0的问题。独立小输入已验证Web PNG与Native AVIF经真实BC7 RGBA→Standard材质消费，未用exact coverage掩盖普通shading alpha；完整结果、消费者必要性与限制见[执行§16](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p0-2-results)。原有错误输出不是Exact基准；这不证明全场High画质/性能资格，P1-1～P1-3随后完成实例与Query切换；通道收窄、常量/Exact transport与正式Image/Material/Scene/Release产品现已按[稳定合同](../specs/offline-asset-release-v2.md)切换，实际验证范围以执行§18为准。

## 3. 负载与已测字节依据

单位B；GB/MB均十进制，除非明确GiB/MiB。表中是既有产物快照和会话只读诊断，不是全场最新recook，也不是统一质量/性能资格；完整出处与原失败见[执行计划证据段](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#evidence)。

| 现有资产 | Geometry encoded pages，含LOD | Query raw | 包内其他metadata | Image logical payload | 其中exact alpha | Image目录 / payload objects |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Venice hello | 10,007,600 | 5,506,608 | 29,648 | 12,873,120 | 6,990,505 | 60,571 / 170 |
| Dungeon cooked | 2,328,140 | 1,975,576 | 404,200 | 7,726,448 | 0 | 251,167 / 750 |
| Sponza本地快照 | 8,594,614 | 5,187,240 | 114,776 | 34,455,464 | 4,194,303 | 342,181 / 984 |

Scene/Material根JSON另为23,070 / 431,842 / 109,800B。Image logical按引用计量，物理文件及全局唯一blob另外统计；Geometry页表中不含Query，不能再加完整pack一次。

Zorah源：2,068 meshes、3,163 primitives、16,988 mesh placements、1,627,207,159源三角形、18,937,042,387实例展开三角形；0 images/textures，3,283材质描述。BIN为10,001,629,940B的已压缩meshopt数据；31,690,629,768B为虚拟decoded buffer，不是第二份物理文件。旧全量2,150个OEGPACK3合计48,816,885,070B，其中encoded pages48,696,911,950B、metadata119,973,120B；场景19,144个primitive placements，源三角形未按实例重复Cook。

旧全量有效Group payload55,592,053,344B；按receipt反推Position约32.685GB、Normal约10.895GB、triangle/alignment约9.814GB、meshlet/group headers约2.199GB。反推来自16B打包顶点与打印ratio，顶点字节不确定量约37,831B，不是逐页解码所得的各字段compressed体积。`vertexDuplicationRatio`是packed bytes / 72B CPU Canonical bytes，不能解释为顶点份数。

当前v4三样本mesh1400/815/351共1,702,233源三角形，仅全场约0.1046%；264页CRC和真实Group-based identity检查通过：

| v4三样本 | Leaf LOD0 | 全部Parent LOD | 合计 |
| --- | ---: | ---: | ---: |
| 三角形 | 1,702,233 | 1,316,955 | 3,019,188 |
| 顶点出现份数 | 1,214,523 | 1,371,058 | 2,585,581 |
| 有效decoded payload | 25,477,872 | 26,969,648 | 52,447,520 |
| encoded pages | 17,722,548 | 18,394,346 | 36,116,894 |

源unique vertex988,608；leaf重复1.2285×，全部LOD2.6154×。Parent合计约一份Leaf，不是9–13层各一份原模型。有效payload中Position31,026,972B、Normal10,342,324B、triangle9,057,564B、meshlet header1,859,044B、group header88,000B、内部对齐73,616B；完整decoded pages69,206,016B，尾padding16,758,496B。字段比例不能分摊同一压缩流的encoded bytes。

三样本完整v4包65,067,422B，Query28,831,348B；Query分256KiB、同版本Zstd 9/15/19选择后5,659,302B，111块原字节往返，假设目录1,968B。此前约72.64GB / 46.77GB仅为v4以及只压Query的局部外推，**不是新Compiler目标、上下界或承诺**。

额外只读结果：Venice exact items全部为255，RAW6,990,505B应常量消除；Sponza exact4,194,303B经Zstd9为627,939B，往返通过。按encoded payload SHA全局去重，Venice12,873,120→7,280,716B，Sponza→31,244,510B；这与常量消除重叠，不能相加。Zorah材质去掉name/extras后只有11种JSON描述，不等于11个Runtime Program，也不证明几何去重率；其primitive accessor引用组合各不相同，尚未对不同accessor内容做全量比较。

## 4. 总体结构与所有权

```mermaid
flowchart TB
    S[Source files / Blender export] --> C[Metadata Catalog / immutable source snapshot]
    C --> IR[Canonical Asset IR / subasset tasks]
    IR --> U[Material Usage / permitted variants]
    U --> O[DCE / constants / dedup / prototypes]
    O --> G[Geometry Compiler / existing LOD kernel]
    G --> Q[Query Compiler / graph and correspondence chunks]
    O --> I[Image Compiler / semantic mips and exact planes]
    O --> M[Material Compiler / definition parameters bindings]
    O --> N[Model and Scene Compiler / cells instance columns]
    G --> P[Typed Runtime Products]
    Q --> P
    I --> P
    M --> P
    N --> P
    AC[Action Cache] -. reuse stage outputs .-> O
    P --> CAS[Immutable Blob CAS]
    CAS --> PL[Global Package Planner]
    PL --> R[Release root / bootstrap / range shards / paged directories]
    R --> W[Existing Product Providers / Worker preparation]
    W --> MOD[ModelAsset / InstanceSet / ScenePublication]
    MOD --> VG[GpuModelResidency / VirtualGeometryResidency]
    MOD --> VT[TextureResidency / VirtualTextureResidency]
    MOD --> MAT[Native material publication / registry]
    VG --> GPU[Main / VSM / Query / SCGI consumers]
    VT --> GPU
    MAT --> GPU
```

| Owner | 持有的产品/状态 | 生命周期与边界 |
| --- | --- | --- |
| Compiler任务编排 | source snapshot、Action依赖、并发/bytes预算、临时结果 | 无长期GPU资源；两个CLI成为同一编译入口的薄包装，移除重复语义解释器 |
| Catalog / Canonical / typed compilers | 子资产IR、Usage、Geometry/Query/Image/Material/Model/Scene语义 | 有界任务/spill；成熟内核处理高风险算法，不把全场IR常驻内存 |
| CAS / Action index | 不可变blobs、Action结果、保留root | 不决定可见性/驻留；不创建通用Manager框架 |
| Package Planner / publisher | release闭包、shard位置、bootstrap/affinity | 只布局，不能重新量化、LOD或改写Product语义 |
| Provider / Worker preparation | 目录快照、range、codec、在途信用、ready lease | 先准入再分配；最后consumer后释放；不持长期GPU缓存 |
| 既有Scene与GPU owners | membership、native程序、纹理/几何物理资源、generation/fence | 保留唯一writer、隐藏候选、submit/abort/retry、device-loss/retirement；Renderer只composition |

产品族保持少数：Geometry、Image、Material、Model、Scene。Query是Geometry的显式子产品/依赖块，Exact Alpha是Image plane，Instance Block是Scene/Model的数据，不分别引入新的Runtime体系。GPU pipeline仍由既有native compiler/registry按实际device/layout冷准备，不发布不可移植PSO binary。

<a id="exact"></a>
## 5. Exact合同与优化许可

Exact保留源leaf position F32位模式、primitive identity、oriented topology/corner语义、source/query对应、材质数值/通道/coverage/采样语义；保留当前oct normal/tangent、half UV、UNORM color精度与既有LOD/error/refinement算法profile。当前已有LOD近似和纹理有损不被改名为源全字节无损。

Image Exact遵守当前**High质量合同**，exact coverage mip R8必须逐字节一致；常量/transfer/normal方向与moment长度等硬语义不得放宽。`High/Extreme`是当前图像质量档，不等于Compiler的`Exact/Compact`；不能默认用Extreme低Q作为Exact。换初始BC encoder/packing可能改变最终block，即使transport无损，也须达到相同High合同；若要求保存既有GPU BC blocks，单列byte-exact block profile，不能称任意新编码器自动满足。

允许DCE、相同内容共享、default/base/range/constant、无损位模式编码、cold展开和repack。拒绝F32尾数丢弃、重新量化、减LOD/geometry coverage、缩分辨率/场景、删除有消费者通道、以coarse遮挡代理冒充exact query。对已知旧实现错误，以规范/独立oracle恢复正确语义，不要求复现旧错误。

材质variant必须声明可用attribute/channel集合；活性取全部允许variant、主/VSM/SCGI覆盖和合法Application消费者的并集。可变参数当前为零不是编译常量，任意运行时换材质不能被默认无限允许；超出已编译能力明确拒绝或要求新Cook variant，不能补临时Runtime fallback。

## 6. Catalog、IR、增量编译与身份

Catalog先读取描述、选定scene与实例accessor，几何任务准入后才读所需view。统一默认/显式scene可达性、extension source选择、buffer/accessor范围、源primitive/placement/material/flags映射。glTF/GLB和各类图片以已实现能力子集检查；不支持的skin/morph/animation、USDC/MDL或编码明确拒绝，不宣称完整DCC/USD求值器。

Canonical IR是任务边界上的设备无关数据，不是全场常驻对象图。每任务包含精确源对应、消费属性、采样域、cook compatibility、依赖指纹；canonicalize、LOD、mip、encode、assemble和pack可分别缓存。源PNG/WebP不同但消费的canonical通道相同，应在规范化后按内容复用；ICC/方向/transfer与滤波合同不相同时不能强合并。

```text
ActionKey = SHA256(stageVersion, tool/dependencyHashes, normalizedRecipe,
                   targetProfile, consumedInputHashes, dependencyProductHashes)
ActionKey -> immutable output ProductIDs / BlobIDs
ProductID = SHA256(schema + runtime semantic profile + ordered logical content references)
BlobID    = SHA256(stored immutable bytes)
ReleaseID = SHA256(product closure + blob locations + package policy)
```

ProductID排除路径、URL、pack offset、shard顺序与不影响输出的计时/日志；ActionKey保留真实编译依赖。Product引用逻辑decoded block身份/语义，编码选择由对应manifest关联BlobID及decoded digest；只更换无损transport或位置不改变同一decoded产品。改变decoded目标、High资格、算法profile或identity namespace时正常产生新Product。版本标记与hash均使用规范编码，不依赖对象插入顺序。

编码/交付manifest自身不可变，其内容digest由Release root认证，并把ProductID、logical decoded digest与实际BlobID/codec逐项绑定；位置目录同样由ReleaseID覆盖。稳定的语义ProductID不授权可变、未认证的交付元数据；repack产生新Release，替换无损编码产生新编码manifest，两者都不改同一decoded产品的语义身份。

大BIN不能仅因无关range改动就重建全部mesh。hash消费的view/span或canonical输入并共享重复读取；stat/mtime只作快速提示，不能授权错误cache hit。读取期间source必须快照一致；依赖修改使Action失败/重试，不能混合两个版本。native/WASM、mip filter、encoder、quality evaluator/browser/device精度等真实依赖进入相应Action，不能只以整个exe或文件路径代替阶段依赖。

Geometry identity拆为prototype内容与cook compatibility；后者仅含影响算法的coverage、two-sided、活属性、normal UV、UV weights等，不含concrete material ID/数值参数/placement。源primitive/vertex namespace与实例源出处保留独立映射；共享字节不等于合并可变材质实例或丢失Application identity。大型原型的domain切分必须在有完整边界锁/源覆盖的算法入口决定，不能事后截断DAG/cohort。

## 7. Material Usage、DCE与正式Material Product

复用现有`AppearanceGraphCompiler`的instructions/inputs/samples/readMask，增加离线Usage输出，不另造图语言或VM。所有存活output及coverage closure共同决定：

```text
TextureUsage: logical channel mask + physical remap + transfer + normal semantic
              + exactCoverage + mip/filter policy + UV/transform/sampler signature
GeometryUsage: position / normal / tangent basis / UV sets / vertex color
MaterialProduct: Definition + ParameterBlock + TextureBindings + Sampler/Transform refs
```

先冻结LOD/identity结果，**在最终发射阶段裁剪死attribute**，避免删UV/color的simplification metric改变父几何、误差或synthetic identities后仍称纯DCE。Normal当前ABI与query/lighting有必需消费者，不因某材质unlit就直接删；Tangent须核对normal/coat/custom basis；Standard Graph默认vertexColor存活。后续让活性改变LOD求解属于另一个有独立语义依据的recipe决策，不暗混入存储优化。

通道由真实消费决定：occlusion可能R、roughness可能G、specular weight可能A；可映射到物理scalar R，native生成代码恢复逻辑swizzle。Normal XY只在半球/方向合同允许时使用，moment-xyz长度/负Z不能抹除。常量分析覆盖全部被消费mips及采样语义，不能凭base某个像素判定；全常量texture改成已有native constant/parameter输入，不强建完整neutral图片层。

Packing只在采样域可等价时进行。三BC4约1.5B/texel/最多3samples，ORM BC7约1B/texel/1sample，双通道BC5约1B/texel，单BC4约0.5B/texel；最终选择还计network、High质量、co-usage、sampler/binding footprint、VT生命周期。不同UV/transform、分辨率、transfer和filter不能为凑布局无授权重采样。sampler/transform独立intern；它们的可变参数值不制造逐材质Program。

Model以material slot关联Geometry；初期按primitive/compatible domain发射，publication冷解析具体binding到现有material columns。多slot Model不等于要求每像素新增binding表查找；若未来同一geometry domain必须混多slot，单独核对全部直接shader成本。结构相同的材质Definition共享，参数块可按字节共享但material实例身份/后续mutation保持独立；不把Zorah11种源JSON当已验证Program数量。

## 8. Geometry编译与transport

保留当前Nyx/meshoptimizer完整meshlet、partition、seam/border locks、attribute simplification、WithUpdate/fallback、error传播、全部refinement roots、conservative descendant bounds。不可用重建拓扑、丢source maps或删parent LOD换数字。

把昂贵Geometry kernel输出冻结为可缓存的prototype/domain结果；product assembly才决定有界bundle中的local group/page编号与目录，并显式重定位对应关系。一个Runtime Geometry Product仍可含多个asset，以兼顾小原型metadata/bootstrap开销；bundle组成是稳定、可缓存的assembly输入，不随CDN shard位置变化。Package Planner只移动完整immutable块，不再patch group/material IDs。大模型不能靠不断增大bundle规避准入。

256KiB保留为逻辑geometry page上限，transport decoded length改为有效prefix长度；空尾不再强制分配/解码/transfer。保留全部group offset/内部对齐与既有page identity语义，是否允许小页、如何认证未用区域在实际切换单元一次冻结。当前GPU byte pool已有效长度分配，不虚构额外VRAM或staging-copy收益。

无损候选按同一decoded SoA bytes比较raw/Zstd、meshopt vertex+可选Zstd、NVIDIA uint32 arithmetic完整内核；位模式预测使用可逆整数操作，不用浮点减法代替bit-exact变换。meshopt sequence仅用于已核对范围的local indices；完整u32/sentinel remaps默认Zstd。meshlet/index-buffer循环角点旋转必须保存并恢复sideband，或选保序方案。计入transpose、sideband、decoder module、scratch与外层frame；不因单页encoded小就默认采用。

<a id="query"></a>
## 9. Query必要性与新表示

当前OGQ2 magic / version3的精确公式：

```text
160 + 32*A + 80*C + 4*(Children + Roots + Minimum + MinimumPages + PrimitiveMap + VertexMap)
```

三样本primitive map12,076,752B、vertex map10,342,324B、cluster3,380,080B、children2,939,440B，其他92,752B。主视图resident validation也读Query，关闭GI不能取消这项依赖。

| 字段 | 真实消费者 | Leaf | Coarse / 分类 | 发射决策 |
| --- | --- | --- | --- | --- |
| page/group/meshlet、format、material slot | resident validation、QueryDirectory、SCGI地址恢复 | 必需 | 必需，但多字段Derived | 复用group/format表，细节分页；联合校验不删 |
| bounds/error/lod | QueryCut、validation、工作集 | bounds必需；leaf error/lod可派生 | 必需 | graph用覆盖全部后代的保守bounds，细cluster列按需读 |
| source primitive ID | leaf完整覆盖、QueryDirectory→SCGI hit identity | 必需 | identity保留，常为Derived | leaf无损map；coarse base+local，非连续时显式例外 |
| source vertex ID | Query结构/leaf sentinel及源对应；目前无GPU deformation消费者 | Exact保留对应 | 当前样本全invalid，可Derived | leaf分页correspondence；coarse invalid constant+必要例外，不逐顶点存同一值 |
| refinement children | Cut、resident refine校验、cohort/ancestor closure | 无 | 必需关系 | refineGroupID→连续cluster range，不复制整份children |
| roots/minimum/pages | Cut、覆盖、reachability、page准入 | 必需语义 | 范围/分类可Derived | 紧凑索引与leaf分类；不常驻展开所有leaf列表 |
| topology/deformation revision | 当前static为零 | 当前无deformation消费 | Optional能力 | static常量；未来deformation另定义真实consumer，不能冒称已支持 |
| 源名称/调试追溯 | Application metadata/调试 | 不参与渲染 | Optional / Debug only | 独立调试/源映射块，按声明使用 |

本轮三样本22,561个coarse cluster的primitive IDs全部cluster内连续，coarse primitive map5,267,820B可改base；coarse vertex5,484,232B全部invalid；children可引用group range。约13.5MB原始展开量可消除，但Zstd已压缩重复/连续值，**不能声称同等encoded收益**。任何新源不满足连续/constant特性，选显式无损例外编码，不能假设数据总如此。

目标为small root/group graph + paged graph/details + cluster SoA columns + paged identity/correspondence payload。每列比较constant/default、base+offset、range、bit packing、unsigned delta/varint和Zstd；复杂integer codec不因“列式”自动引入。图索引必须也能分页或按有界产品划分，不能把旧cluster全集换成另一个全场常驻图。

保留每个coarse meshlet→finer group的关系及group→cluster range、incoming边/cohort与单调ancestor闭包。不能把DAG简化成一棵树，或假定一个coarse group只指一个fine group；CPU使用typed/CSR目录，不重建全cluster parents[][]。用于剪枝的bounds为自身几何与全部可达后代的保守并集，简化后的bbox本身不足以证明没有细几何。

页准备只获取其geometry与必要Query chunk，联合检查count、format、material、lod、bounds、refine、完整写域和源对应。prepared身份绑定Product/revision/generation、geometry decoded hash和Query chunk hash集合；完整root digest认证目录，块独立验证，不先hash完整decoded Query。描述快照由明确owner捕获一次，private/transfer防异步可变buffer；TS readonly/Object.freeze不是字节不可变证明。

QueryDirectory仍按完整cut分段发布并保留SCGI primitive identity。当前coverage-critical近似coarse仍须下钻exact leaf；新表示不改变maximumError/pending含义，不生成第二份精确几何。未知页产生demand/pending，不能ray miss。延迟GPU query需求覆盖完整相关实例域；新增成员、shadow、query不能只依主相机cell。全世界无限域exact查询仍可能超能力，须显式容量失败，不能靠分块承诺任意设备装下。

## 10. Image编译、通道、mip与Exact Plane

当前Offline canonical为已定向straight RGBA8，color转换sRGB、linear data不套gamma；AVIF固定10-bit/full-range，color/data/normal多为444，scalar为400。10-bit不是源新增精度；是否多余需看最终BC误差与冷成本，data独立通道也不能默认改420。当前normal半球与moment分支、canonical mip filter、alpha scale/coverage、NPOT与VT邻域语义全部保留。

Image身份拆分为规范化内容、semantic/mip产品、sampler/address binding、实际payload。hash消费的canonical通道、尺寸与真实filter/transfer合同，不用imageIndex当内容身份。min/mag filter和transform不应复制同一interior payload；address确实影响预烘焙border时只进入相应边界产品身份，不能无条件共享不同border。相同blob可被不同Image Product引用，最终GPU驻留是否共享仍由TextureResidency的真实布局/语义决定。

小resident当前只发base+GPU mips是合法策略；virtual/moment/exact须保持canonical provided域。全mip不等于重复浪费，不能因某条路径还会GPU生成mip就删合法provided链。消除exact constant不自动切换RGB mip算法；tiny mip可合并tail/目录，内容相同的payload由CAS去重。

Exact alpha首批生产表示为`constant / raw / Zstd`，bit-exact恢复R8；RLE/palette/bitplane/binary+exceptions仅P2候选。选encoded bytes含header/decoder成本，不把有灰度边缘的foliage/hair强转binary。全链constant可降为native constant input；否则保持当前coverage resident要求，不能顺手把MASK alpha变成可缺页VT或改变cutoff/filter。

VT保持128 interior、8 gutter与144物理页语义作为当前事实，transport owner不必等于物理页；512 owner可提升压缩却放大稀疏解码/上传。直接BC候选可离线生成正确address域的物理页，代价是gutter字节；NPOT/repeat/mirror导致的block边缘不能用错误拼接替代。RGB与exact可逻辑独立、物理相邻，tail与cold模块在Planner中统一计费。

## 11. AVIF与GPU块传输的选择合同

未来Offline不预设唯一AVIF。现有AVIF链继续作为可工作的基准，不恢复退休BC Product/schema；direct BC是新Image Product下的codec能力，若选择则producer→preparation→residency全部原子接通。

| 候选 | stream-in链 | 冷成本/随机访问边界 | Exact资格 |
| --- | --- | --- | --- |
| A AVIF | browser decode→bitmap/RGBA→GPU assembly/mip/BC encode | 编码小不代表首屏快；计RGBA backing/upload、GPU scratch、每owner dispatch；按独立image item访问 | 保留High、data/normal/coverage语义；不能单凭SSIM |
| B BC7/5/4+Zstd | bounded CPU/WASM decode→直接block upload | 少RGBA/AV1/GPU BC工作；部署可能更大；按独立tile/frame访问，计row alignment | lossless transport；初始BC encoder按同High资格，已有block精确另验 |
| C UASTC+Zstd | frame decode→CPU/WASM transcode→BC | 跨BC/ASTC目标适用；计UASTC/BC双buffer、module/heap；独立tile而非整图加载 | UASTC及transcode的实际质量须测；不是源RGBA无损 |
| D XUBC7/XUASTC | 专用decode/transcode→BC | XUBC7自然目标BC7；XUASTC自然ASTC，转BC有代价；stripe不等于任意tile独立range | 相对基础blocks的lossless与初始lossy区分；DCT/RDO不得自动开启 |
| E Hybrid | bootstrap低mip BC，fine AVIF/UASTC等 | 低首屏潜力与第二模块/缓存复杂度同时计；同一mip不重复发布两份 | mip/filter一致、quality接缝与完整fallback coverage另验 |

先比较B、D、C与当前A；单codec不足才评估E。KTX2是容器，不是选择理由；当前libktx `TranscodeBasis`模型范围不能当最新XUBC7已接通。可以用KTX工具导入/提取，再发原生tile blob，不强制每个小tile套独立KTX容器。ASTC需要实际WebGPU capability/target协商，不以平台名假设支持；现有BC目标先闭合。

费用至少包括network Range bytes、cold decode、GPU encode/copy、CPU encoded/decoded/decoder heap、临时VRAM、最终resident、WASM/module下载、pipeline准备、dispatch和稳定帧ALU/samples。`T ≈ E/Bnetwork + Tdecode + Tvalidate/transform + Tupload + TcoldGPU`仅预算模型，真实overlap和critical path须量测。不能只用上游吞吐或最终文件大小选codec。

## 12. Instancing、Model与空间Scene

共享mesh节点与EXT进入同一prototype/placement合同。复用现有cgltf 1.15结构、validate/accessor read/unpack/transform；实例view也走现有meshopt decoder。Blender 5.2本机exporter已含GPU Instances和独立GN导出选项，会发TRS及可选normalized SHORT rotation；共享mesh/相同父对象/无子节点/材质变化等限制要显式报告，不能把Blender内部全部instanceable关系当已输出EXT。

扩展carrier不额外画本体；N实例、P primitive产生N×P完整绑定，唯一几何只Cook一次/profile。世界变换为nodeWorld×instanceTRS×primitiveLocal；父matrix/shear、负/非均匀/零缩放按源合同与Runtime能力处理，不能为了TRS丢弃。缺省T/R/S、同count、normalized BYTE/SHORT quaternion、sparse/stride/offset/压缩view、非法四元数/非有限/溢出均按规范校验。通过显式(node, instance ordinal, primitive)映射关联材质与cast/receive，不靠循环顺序；不复制扩展到无mesh父节点。

Instance Block采用carrier + translation/rotation/scale/flags/binding/custom typed columns，允许default/constant列与无损编码。Exact保留源TRS；matrix例外包括shear及任何不能精确重建的矩阵，不用epsilon反解假装等价。affine 3×4或完整matrix具体表示在单元冻结，当前Runtime仍cold展开为既有矩阵，不能宣称仅改文件就降低GPU instance stride。自定义列只在声明consumer或独立authoring metadata范围保留，不假装标准EXT定义了逐实例材质。

Scene Product包含prototype table、paged spatial cells、instance blocks、material binding refs和dependencies；Morton/subtree availability用于目录与物理邻近，不导入3D Tiles Runtime。大跨cell对象有唯一placement身份，可进入上层/loose cell，不能重复渲染或漏query blocker。Exact不为cell locality擅自重心化变换、改变F32组合顺序。

有限ModelDefinition在model级先具备完整primitive/slot字典，场景随后按cell生成既有InstanceSet/RenderSource；不把全世界实例预塞进一个ModelDefinition来满足`loadProductModel`当前首revision约束。cell激活/撤销通过现有ScenePublication事务；主/VSM/query需求和最后GPU consumer决定资源寿命。source撤销立即阻止late IO复活，缺新成员时旧query不能冒充新world完整。

## 13. CAS、Package Planner与原子发布

先实现local CAS + 简单Action index，不建remote execution平台；同Digest的remote GET/PUT用于构建机/CI复用是可选后续部署。Geometry/Query/Image/Exact/Material/Instance字节均可作为immutable blob，多Product跨Scene共享；CAS存储不要求一个blob对应一个HTTP object。

Action输出先写临时文件、校验hash/完整长度再原子发布；同key并发结果不同视为非确定性/依赖缺失错误，不以last writer覆盖。cache hit验证receipt与blobs，损坏失败不能授权发布；重试不污染成功对象。GC从保留Release、固定Action结果与在途lease标记可达性，宽限期后回收；不删正在发布/消费的对象，不把失败scratch加入成功root。

Planner输入是immutable blob、encoded/decoded/scratch、codec、bootstrap priority、asset/spatial/material/query affinity与原子activation closure；输出shard/u64 offset/length、paged locator与bootstrap pack。`[G42][Q42]`、`[RGB][ExactAlpha]`只作邻近，不耦合逻辑身份。任何重新编排只产生ReleaseID，不改Product/Blob，不重跑LOD/mip/编码；有界Geometry bundle assembly与CDN package planning分开。

Planner比较首屏请求与bytes、overfetch、更新放大、目录开销和工作集，采用稳定分组/局部重排，不能全局排序导致一个新增资产改写全部shard。不跨优先级等待凑range；单巨大压缩流/全局必须预取的字典不符合随机读取。directory自身分页，bootstrap不含全Query/全Image items/全instances。

2026-11-09容量纠正：16MiB是常规物理分片目标；不可拆分access unit超过目标时独占shard，仍不得超过既有writer/locator的64MiB硬上限。不为物理目标重跑LOD或改变Product/Blob字节；实际超硬上限必须由producer拆分。完整组装后允许显式`resumePublication`：从当前source snapshot绑定的已提交import-index/LOD/assembly receipts恢复，复用正常pipeline的authored cohort分组、字典和placement逻辑，缺项/变更直接失败，不隐式调用Native producer。发布实际消费的pack完整SHA、每block/shard认证和root原子发布继续执行。

成本：本地打包与恢复glue，无新上游算法/codec。普通unit的排序、打包和IO成本不变；大unit不再错误拒绝，单shard仍≤64MiB，既有两个prepare槽和durability背压不变，不扩大硬buffer上界。恢复只读receipt及prototype字典，省去未被发布消费的中间LOD重读/计算；pack读取、哈希、最终shard读写、coverage/独立验证不省略。实际0/50/100%缓存完整时，显式恢复分别拒绝/拒绝/复用；不以缺失缓存回退重算。

保留206/Content-Range、identity Content-Encoding、长度/范围/hash验证、取消合并、先信用后allocation。Node publisher以流式hash/copy避免整blob反复readFile；Runtime仍沿既有Worker/lease/FrameGraph命令，不增加独立frame submit。发布顺序为全部immutable依赖→不可变Release root→最后切换小入口；中止保持旧成功root，回退只选择旧完整Release，不搭旧格式adapter。

编码命令、候选搜索缓存和完整质量报告归build artifacts；发布只带读取所需语义、依赖、hash与必要recipe标识。发布前仍须完成真实资格/闭包验证，分离报告不等于取消质量检查。原有`fixed/qualityEvaluated:false`事实必须保留，不能把固定参数产物写成已选优。

<a id="accounting"></a>
## 14. 统一Size Accounting与Optimization Remarks

P0先实现既有schema的只读计量，再由compiler各阶段直接发计数；不新增registry/YAML门禁。

| 分类 | 必须计量 |
| --- | --- |
| Source | encoded、物理源文件、实际读取span、canonical；虚拟decoded声明另列 |
| Geometry | source/leaf/parent顶点与三角形、每LOD、每attribute、triangles、meshlet/group headers、hierarchy、内部alignment、有效prefix、decoded/encoded pages |
| Query | graph/cluster列、leaf maps、coarse bases/constants、relation/roots/minimum/page refs、decoded/encoded、startup/working-set |
| Image | color/normal/data/scalar、exact、每mip、resident/VT、owner/gutter/tail、目录/encoded、target BC/R8字节 |
| Material | unique definitions、parameter blocks、binding/sampler/transform表、authoring metadata |
| Instance | unique prototypes/placements、TRS/default/matrix例外、flags/custom、raw/encoded、发布展开记录数 |
| CAS | logical references、unique blob bytes、physical store、跨Scene去重；收益重叠说明 |
| Package | header/index/directory、padding、shard/object数、bootstrap、range overfetch、更新放大、发布附属文件 |
| Runtime / build | module字节、encoded/decoded/heap/scratch/ready/retiring、old+candidate峰值、upload/allocated VRAM、Cook峰值与候选缓存，分别统计 |

`ReleasePhysical = unique published payload + physical directories/headers/padding + release metadata`。LOD包含在Geometry内，Exact包含在Image内，不能再加一次；工作目录总量、历史Release保留和最终发布闭包分开。压缩流跨字段时只报raw字段分项和真实整体encoded，不伪分摊压缩后Position字节。

Optimization remark至少含对象/Action/consumer、decision、before/after logical与physical bytes、missed reason、证据级别。例：`UV1 removed: no permitted consumer`；`tangent retained: coat normal basis live`；`specular A -> scalar R`；`exact plane -> constant255, all mips checked`；`prototype not shared: two-sided compatibility differs`；`interior shared, border differs: mirror NPOT`；`coarse map -> base, exceptions explicit`。动态参数为零、未知custom graph或未知采样域必须输出保留原因，不猜测DCE。

<a id="cost"></a>
## 15. Cost Cards与选择条件

所有性能数字待本地验证；I/E/W为ideal/expected/worst，不是阈值。复用/可消除量按0/50/100%计算，新增功能按必要ADD与上界记录；无消费者不分配，零收益路径不加固定每帧税。

| 机制 | Disk/CDN / Network | CPU / RAM | Upload / VRAM / 稳定GPU | Complexity / Quality / I-E-W |
| --- | --- | --- | --- | --- |
| Attribute DCE | 减活性外stream的encoded量，压缩率实测 | 少emit/decode；LOD先不改 | `Vocc×width`下降；shader带宽下降/中性，新增dispatch0 | 复用现有mask；Exact；有全死stream/部分/无死数据零收益 |
| Material/prototype解耦 | 减兼容重复Geometry，增加小binding表 | 少重复Cook，source remap保持 | 同内容可共享；publication解析，目标不增shader查表 | 改identity/slot合同；Exact；高度重复/混合/全唯一 |
| Query DCE/列编码 | 样本约13.5MB raw展开可去；encoded待测 | 少扫描/对象图，增加冷派生 | 几何不变；目录按真实cut；新增codec热工作0 | 改Query ABI；Exact；高重复/普通/高熵需raw例外 |
| Query分页 | 只传实际工作集与必要graph | 全Q复制→graph+bounded chunks；含old+candidate | 既有query目录/AS预算；完整覆盖仍需完整工作 | consumer闭包大；Exact；局部/移动/全世界域可能容量失败 |
| 几何prefix | encoded零尾收益小、目录另计 | 样本decoded69.206→约52.448MB；少清零/copy | 当前已prefix上传/16B lease，不能重复记VRAM收益；ALU增加0 | 改page decoded-length；Exact；稀疏尾/混合/满页零收益 |
| 无损geometry codec | 最终frame+sideband+module比较 | decoder/transpose/scratch均限额 | 重建同SoA，无每帧解压/新submit | 新固定内核；Exact；局部性好/实测/高熵选择raw或Zstd |
| Alpha constant / Zstd | Venice raw6.991MB可消；Sponza4.194→0.628MB已测 | constant删decode；Zstd增加冷decode | constant可删采样/层，否则R8不变；热解压0 | 改Image/constant binding；Exact；常量/灰度可压/噪声raw |
| Blob/content去重 | Venice image12.873→7.281MB为当前encoded唯一量，非叠加收益 | 少重复任务/IO，hash/索引成本 | blob共享不自动等于GPU纹理可共享；热工作0 | 简单CAS；Exact；全重复/半重复/全唯一hash开销 |
| Scalar/packing | 依真实semantic压缩 | 离线channel扫描/组合 | BC7→BC4可减半；3BC4→ORM可少0.5B/texel和samples | 新remap/quality资格；同High；同域/部分同域/不兼容拒绝 |
| Direct BC / XUBC7 / UASTC | 可能比AVIF大；计module与range | 少AV1/RGBA，增加frame/transcode/heap | block upload，少RGBA/BC encode scratch；相同BC采样 | P2选择；初始编码High资格；低首屏潜力/实测/低带宽可能更慢 |
| Hybrid | bootstrap潜在下降，计两decoder/不重复mip | 更多缓存/策略与模块 | target不变，冷encode可少；稳定成本目标0 | 最后候选；High；模块已复用/混合/小资产得不偿失 |
| Instance列式 | 完整F32 TRS40B vs matrix64B，默认列再少 | 少JSON，增加冷矩阵生成，仍计N×P发布 | 当前GPU矩阵不变；codec热成本0 | 改Scene合同；Exact matrix例外；重复默认/普通/全matrix |
| Spatial cells | 少首屏目录/instance IO，不删完整数据 | 少全场对象，增加目录/activation成本 | 按既有owner工作集，不省略query/shadow | Exact；局部/移动/无限query仍昂贵 |
| AC/CAS | 少重复产物和无关重建 | hash/index与持久化ADD；删除重复kernel工作 | GPU不变，热成本0 | 简单本地先行；Exact；hit100/50/0%分开 |
| Planner | 少objects/相邻range；目录/overfetch另计 | 有界locator/调度 | 既有目标表示不变，新增热dispatch0 | Exact；affinity好/混合/过取失败，稳定分包减少更新放大 |

不因“只少磁盘”声称GPU更快；最终resident字节不因AVIF更小自动下降。目标ABI上界、完整源覆盖和必要画面先验证，正式整Renderer P50/P95集中到集成，不把缺历史性能资格变为新单元启动门禁。

## 16. 外部候选、复用边界与未决选择

完整revision/license/文件/保留步骤→本地owner映射集中在[账本](../porting/renderer.md#offline-asset-compiler-research-2026-11-01)，不另建组件skill或来源数据库。本轮新增研究均为Reference/Candidate/Proposed reuse或port，既有依赖采用状态沿原账本，未提升新adoption。

| 决策 | 依据与具体入口 | 状态 |
| --- | --- | --- |
| cgltf实例/现有meshopt内核 | 现有1.15 pinned header；meshoptimizer v1.3 vertex/index/meshlet/LOD | 直接复用现有依赖，Offline EXT已接入统一Catalog；不因2026新提交升级简化profile |
| attribute/channel分析 | gltfpack `mesh.cpp::filterStreams`；glTF-Transform `list-texture-channels/dedup` | 拟采纳分析思想/可许可局部逻辑；不套默认quantize/merge/prune |
| Geometry无损编码 | meshoptimizer vertex codec；NVIDIA uint32 arithmetic与raw条件 | Candidate；角点、F32与全部异常分支本地验证后选 |
| DGF/DGFS、VMV GTS | DGF `Quantization/DGFS.cpp`；VMV `OptimalStrips.cpp/GTS*.hlsl` | DGF不作Exact ABI；GTS/量化/mesh shader只Reference，Compact另议 |
| OctMesh | v1恢复坐标/边/无向面集合，未核得匹配完整合同的开源decoder | 不作生产依赖，不用bits/face预测Zorah |
| Image候选 | Basis XUBC7/XUASTC/UASTC；KTX `texture2/basis_transcode`；bc7enc/rgbcx；astcenc | P2 Candidate；既有KTX输入不宣称已接新codec；ASTC另Target |
| exact plane/列压缩 | 既有Zstd；Blosc bitshuffle可逆内核 | Zstd优先；bitplane需测收益，不先增加decoder |
| 编译/CAS/发布 | O3DE AP/RCJob/ImageConvert；Bazel Action/Digest；Stride ODB/Bundle | 采纳阶段与身份分离思想，不搬UI/daemon/框架 |
| Image语义与场景分块 | Godot texture importer、Bevy processor、Cesium subtree | Reference；不引入另一Runtime |
| bc_packed/NNTC/RTXNTC/NTBC | 新检索的BC4/5 supercompression、latent材质、on-load BC研究 | bc_packed实验参考；NNTC热ALU/采样、NTC平台/许可、NTBC目标/成熟度不适合当前默认 |

P2需要确定的不是“哪种格式现代”，而是同质量、同目标设备/网络/trace下的codec、tile/owner大小、mip策略与decoder集合。最多保留少数有真实用途的production codec；未胜出的候选保留实验结论，不保生产A/B owner。

## 17. Compact边界、迁移与删除

Compact在Exact闭合后单独设计/授权：位置/UV量化、RDO/DCT、激进LOD与可证明error预算。明确区分cold恢复F32（部署小但GPU stride不变）与GPU保持量化（改GPU ABI/有稳定ALU成本）；跨group/LOD裂缝、error/bounds传播、C/X/Y/LOD、normal/moment和coverage不得省略。当前不冻结其编码或范围。

Geometry合同已冻结为OEGPACK5、Geometry Product schema4/binary4/profile5、Query4及WebCook ABI8；Image5、Material/Model/Scene/Instance/Release V2已在对应原子单元冻结，完整布局与容量见[稳定合同](../specs/offline-asset-release-v2.md)，容器不等于所有typed schema。Native/WASM/原生writer-validator/reader-provider/descriptor-capture/spill/Worker/全部实际consumer、reset/capacity/abort/retry/retire必须在对应unit一并切换。旧产物重Cook，稳定边界删除旧parser/writer/exports/vendor/build依赖与过期表示测试；只迁移必要语义oracle，不建V3/V4/V5永久adapter或伪造旧全Query的bridge。

原局部C1的catalog/实例/恢复保留为新P1输入单元；C2扩为Query/身份/有效prefix；C3保留为P2无损geometry比较；C4扩为统一产品/完整source/release集成。删除“全LOD完整map数组必须永久保存”“任何块固定256KiB”“pack hash等于Product”“47GB是新方案目标”的解释。旧局部两文件删除，导航和来源引用更新；仅Git/原始诊断追溯，不留redirect文档。

实施次序、各unit数据合同/ABI/验证/停止点只维护在[执行计划](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)。初次设计整理授权止于文档；后续实施仅按用户明确授权的单元推进，不由目标设计自动授权代码、WASM/资产生成、提交/部署或全Zorah recook。

## 18. Whole-Asset Semantic Optimization（2026-11-02）

本轮源码起点为`7055dd163a68136bd3bbfb01c77444c37ec30ce5`，fetch后本地master与origin/master一致。本节替代此前“活性只控制最终发射”和“primitive天然等于最终产品”的当前实现描述；早期计量与失败仍保留其日期语义。

Primitive只拥有bounded import和LOD任务。Canonical Primitive CAS之后新增compiler-only `OELOD001`完整LOD/domain产物，再由兼容prototype assembly生成OEGPACK5。改变同组一个primitive不重新LOD Cook未变siblings；中间文件不发布。Runtime只保留Model V2消费路径。

Prototype使用现有Product多asset字典，不把不同材质网格焊成一个asset。每个domain保留bounds、hierarchy/refine DAG、Query leaf身份和页需求。最多8个source domains、32MiB canonical聚合总量、512MiB cooked domain总量；alpha classification、two-sided/culling、live vertex mask及normal UV basis不兼容即拆分；AABB间距大于两倍较大domain extent则拆分。聚合限制不截断primitive；单大canonical可独立成组，任务仍受原2GiB进程预算，单LOD intermediate超过512MiB显式拒绝，不伪装成功或漏输出。具体material表不进入geometry identity；`materialId`仍是独立geometry domain的local slot（当前静态Offline为0），Model domain→material slot由冷publication映射到现有GPU material columns。

Model V2含geometry引用、去重materials字典及`{asset,slot,source}`domain表。profile直接由OEGPACK Query group→vertexFormat推导，不在每个Model复制。Instance Product按兼容prototype placement写一行原F32矩阵。GPU Scene仍按独立domain发布物理裁剪行，没有声称GPU row从N×D降为N。稳定帧沿用revision journal，无新增逐帧prototype rebuilding、decompression或JS slot lookup。

静态Cook属性分类：position/normal恒为runtime+LOD live；实际图使用的UV/color为runtime+LOD live；normal-map需要的authored tangent及UV orientation为runtime/topology live。无消费者字段用CanonicalVertex确定默认值并清mask，不参与hash、full-record weld、simplify attributes、seam/orientation和LOD error。保留72B fixed vertex，不声称canonical bytes减少。indices/source vertex numbering不改，不跨domain weld Query identity。未实现的KHR_materials_variants显式拒绝，不能用当前材质DCE破坏尚未发布的variant。未来新增variant先提供cook union，不能后加载不兼容图复用已DCE数据。

物理布局继续CAS/immutable shard/OELC1与Release V2，新增first-use dependencies、dependencyGroup/spatialKey/firstUseClass及可选BlobID demand顺序。priority0 closure只含显式启动依赖，不把cell目录递归升级为整场instance。G/Q为不可拆access unit，stable bucket内做deterministic locality排序和bounded next-fit，无solver或新Manager。`repack-asset-release`只输入发布闭包，不调用source/import/LOD/image encoder；trace只改shard与ReleaseID。冷cell激活最多16个instance block/8MiB批量读取，精确邻接合并，无overfetch/cache或逐帧工作。

Texture first-use closure直接复用`ImageTexturePages.tail()`全部protected levels的page owners（含NPOT/gutter）及全部resident planes，不再使用最后四级mip近似。提交前复查发现并修正该计量遗漏；最终repack/加载数值见执行§20.7，不能继续沿用修正前偏低的bootstrap收益。

Transport先资格后迁移：A保留AVIF→RGBA→原Spark BC；B固定Basis完整BC7E/BC4/5→Zstd直传；C官方UASTC+Zstd/XUBC7/XUASTC；D为完整BC-ready tail+原AVIF refinement。候选用原final GPU sample/BRDF/normal/exact evaluator，不降低阈值。冷delivery另测完整provided mip的Worker/decode、queue-fence wall、upload、scratch、first-resident和目标VRAM；metric readback时间不冒充GPU时间。只有质量、平台闭包和整体成本真实胜出才改production。实际结果和拒绝见执行记录，不由本文宣告通过。


## 19. 收敛边界（2026-11-02，基线99662044）

§18的Prototype/Model/Runtime语义保留，本轮只消除编译中必经的primitive placement展开，并补齐semantic import action与真实trace闭环。唯一流向是Catalog → Material Usage → primitive Canonical/LOD Actions → compatible Prototype Domains/slots → once-per-prototype Model V2 → logical Instance/Cell → CAS → physical planner → Release V2。Native geometry-only诊断工具不作为另一条Scene生产路径。

完整source snapshot负责来源可信与拒绝编译中变更；semantic key负责增量复用。二者不可替换。Dead authored data的变化必须让snapshot变化而不重跑Canonical/LOD；Live UV/normal basis变化必须失效；material factor与placement只影响各自typed products。固定72B canonical struct、现有LOD/Query/编码精度不变。

真实冷访问observer是可关闭的IO诊断，不是新Manager/遥测平台。planner在stable buckets里比较三种有界布局；trace first-use可影响顺序，但无净收益时cost模式保留更低成本候选。Runtime访问采集、repack CLI、同trace认证IO replay和相同相机Renderer对照共用现有helper。没有新的每帧material lookup、decompression或prototype rebuilding。

Transport加上PNG对照；AVIF/PNG/BC+Zstd的decode、准备、upload、首次/完整mip成本与质量一起比较。Basis候选仍固定既有pin，未通过完整质量/Web部署闭包者不升级ABI。整体未胜出则保留Image5 AVIF/PNG与exact raw/Zstd；局部tail或toy图胜出不授权所有texture切换。精确结果及不可测指标见[执行§21](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#offline-final-results)。本轮不进入Compact Geometry。

## 20. 默认启动优化边界（2026-11-04）

用户授权A→B→C→D→E：保持完整场景与原画质，优化真实冷工作而非新增降质首屏。Loader以最多32个block、8MiB instance frontier分层批读model→Geometry Product→metadata，再原子激活cell；metadata仍受64MiB retained admission。Release metadata复用既有Image delivery区间规划，单批最多64 blobs、8MiB useful、9MiB fetched、4KiB gap、12.5% overfetch，逐blob认证不变；Compiler/composition/repack用同一activation locality提示，不改变任何Product/Scene内容身份。

Cooked preparation按最多16个任务/8MiB估算工作集合并跨Product Worker消息，既有codec、query校验和prepared attributes不变；每项保留session/epoch/task与结果身份。几何范围只合并相邻/包含区间，不借用未预留的overfetch；descriptor clone与encoded副本纳入cold credit，取消共享任务不能提前释放仍在Worker消费的input credit。无长期payload cache，无新增稳态任务。

Renderer仅在真实candidate descriptor/layout已成立后，并行启动material、必要view/VSM/AO及SSSR准备；不以未入驻Product发布GPU候选。所有activation页、mandatory textures与native program ready后才commit。纹理bootstrap最多16次record共用既有command，scratch不足先drain重试，最终publication前排空；不得删除fence或将未完成mapping提前公开。销毁先abort未提交world/image事务，再销毁GPU owners。

初次admission区分metadata-ready与activation-ready：前者只允许生成真实material/layout和启动异步编译，不允许消费GPU页。GpuRenderWorld延迟获取geometry bindings和实例化，直到完整content及native准备成功后的command finish；等待期间仍服务原有capacity事务，不排到自身publication tail后。后续revision必须等activation成功才替换旧part，失败/取消先drain再归还源与allocation。实际完成范围、成本与残余关键路径只见[执行§23](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#startup-results)。不进入GI算法/BVH专项。

<a id="prepared-assembly-contract"></a>
## 21. 准备检查点与直接组装（2026-11-05）

离线闭包分为 `prepareOfflineGeometry` → v1 preparation checkpoint → `assembleOfflineGeometry`，普通 `compileOfflineGeometry` 继续组合这两个阶段的唯一 import/LOD 与 prototype assembler。检查点绑定完整 `sourceSnapshot`、Native cooker SHA-256、按 catalog 顺序的全部 task、canonical/LOD action key 与 output 身份。只允许完整准备覆盖；组装不能回退为重新 import/LOD。对应实现为 [checkpoint](../../engine/tools/offline-geometry-checkpoint.mjs) 和 [compiler](../../engine/tools/compile-offline-geometry.mjs)，验证见[执行§25](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#prepared-assembly-repair)。

新进程仍须获得新鲜完整 source snapshot，并保留组装结束及发布前的 source recheck。恢复阶段只校验 action 元数据的 receipt hash、ActionKey、原生 producer、精确 recipe、task 顺序/完整性与 canonical→LOD 依赖。Canonical payload 无组装 consumer，不读取；LOD 在真正被未命中 assembly action 消费时完整 SHA-256 校验。命中已组装 pack 由既有 store 校验其输出。最终 release 全页 Geometry/Query/leaf/placement 验证不删减；checkpoint 内容哈希不冒充 payload 校验或来源 adoption 证据。

Native DomainReader 以只读 `ifstream` 消费同一 CAS 文件系统的 LOD hard link，删除 work 只移除临时链接，避免全量输入副本；分组、72B canonical、LOD、Query、pages、数值和容量参数均不改。进度区分 metadata checkpoint、实际 LOD 校验字节和已完成 prototype，不将 prepared task 100% 称为整场发布完成。

Cost Card：记所有 task 的 canonical/LOD 字节总和为 C/L，checkpoint/action metadata 为 M。旧恢复前段重算 source semantic input，并进行约 2(C+L) 的缓存 SHA 读取；直接组装前段为 O(M) 元数据，未命中组装产物才需实际 LOD 校验，读取上界 L，Native 消费上界另计 L。临时 domain 副本的最多 L 读取及 L 写入删除。source identity/recheck、pack/CAS/materialization、发布与独立最终验证仍按实际闭包计费，不能从该局部修复声称全流程只需 M 字节或几分钟完成。0/50% 完成的 checkpoint 均拒绝，不以缺任务换成本；完整准备才适用恢复。元数据成本须低于省去的扫描才有收益。GPU bytes/ALU/samples/dispatch 增量为0，无 runtime hot-path/history/cache 新税，无新增压缩或降质算法。大模型真实总时间资格仍见执行记录。

独立prototype组装通过 `offline-assembly-scheduler.mjs` 有界并发，结果按原group顺序合并，commit容量按已记录的LOD producer峰值与输入字节保守预留，上界仍为调用者Native limit；总预留另受assemblyMemoryBudget约束，并在82%整机目标下准入。一个任务失败时取消并排空兄弟任务，已提交CAS action保留、最终场景不提前发布。已存在assembly action只按256MiB以内的校验读取工作预留，所有pack仍完整认证；该action若在准入后消失则拒绝回退大规模重建。Native `WritePack`内部仍单线程，不伪称`--threads`已经并行化其page循环。

可选pilot只消费本轮真正需要的四个相近规模group，LOD输入合计不超过256MiB，期限10分钟；1/2并发各处理两个group，产物直接进入同一CAS并由本轮继续使用。缓存命中不能资格化冷工作吞吐；两并发实测字节吞吐至少提升10%才选择2，否则选1。0%收益保留1，接近50/100%收益只依实际观测选择，最大CPU理想加速2倍不当保证。线程亲和性13/16是上限，不能将它当作整流程CPU利用率目标。pilot不替代全量正确性、同条件P50/P95或物化/发布/最终验证成本测量。


<a id="offline-parallel-publication"></a>
## 22. 有界发布与独立产品校验（2026-11-05）

Native geometry assembly、发布 I/O 和解码/统计是三个独立执行域。发布读写以 publicationConcurrency（默认4，允许1～13）控制；完整 geometry 统计与最终 WASM/resident 校验由最多13个真正的 Node Worker 按独立 Geometry Product 执行。一个产品的全部页和 source leaf coverage 留在同一 worker，跨产品只按原顺序合并整数统计；实例 stable ID/coverage 仍由唯一主线程全局核对。最终 root 仍只在完整物理/typed closure 校验、source snapshot 与 producer identity 复核之后原子切换，不增加临时可见 release 或并行 root writer。

已生成 Native pack 本身是持久 CAS blob。AssetCompilerStore.admitPackedSource 完整认证其 SHA/extent 后，registerSlice 只登记有界的 build-scoped 页范围，blobSource 为实际 shard consumer 提供范围；不把该登记当成页内容校验。每个 slice 在拷入最终 shard 时独立核对长度与 SHA，发布前再次验证每个 block hash、shard ownership 与 typed dependencies。页不再经过“临时独立文件→独立CAS文件→重新合并shard”；metadata/material/model 等小产品通过 putBytes 直接写一个pending CAS文件，保留读回校验、fsync、原子提交、取消与拒腐败语义。普通大文件 put 和既有 action receipt/recipe/key 不变，slice 不是持久 CAS locator，也不新增全局信任缓存；构建/发布期间不进行CAS GC。

物理校验的唯一 owner 是 [offline-release-verifier](../../engine/tools/offline-release-verifier.mjs)：按 shard 范围排序，先拒绝重叠、缺口、未拥有尾部与不一致extent，然后顺序读取一次，同步计算每个逻辑block与整shard哈希。保留全部原 typed schema/dependency 检查。打包和物理校验使用有界异步 I/O；CPU Worker 运行原完整 [Geometry verifier](../../engine/tools/offline-geometry-verifier.mjs) 和 [accounting inspector](../../engine/tools/offline-geometry-inspector.mjs)，不是用 Promise 并发冒充CPU并行。每worker仅保留最多128MiB的4MiB编码窗口；不因只需少量页而读取整pack或无上限缓存。CPU worker的512MiB JS heap limit不冒称覆盖WASM/ArrayBuffer RSS，整机内存保护仍保留。

完整组装后的恢复使用 [assembled reader](../../engine/tools/offline-assembled-geometry.mjs)，共享原 [分组/产品/placement owner](../../engine/tools/offline-geometry-products.mjs)。先认证 fresh source/tool/preparation checkpoint、每个 assembly receipt/recipe、prototype JSON、完整 task/材质/placement 对应，再恢复发布所需字典；不执行Native import/LOD/assembly，也不依赖序列化的隐式全局状态。pack payload在真正被发布消费时完整认证。恢复文件不能删掉输入、降低容量或缩小场景来通过。

Cost Card：N为逻辑页数，L为G/Q编码字节，P为已有Native pack字节。Zorah当前记录N=254235，L=42049877297B，2N=508470次逻辑页入库调用；独立页物理文件数受去重影响，不能把调用数当文件数。删除全部逐页scratch写入及最多L的独立页CAS副本；0/50/100%页CAS已命中时，分别最多省去L/0.5L/0的新增CAS payload写入，三种情况都省去L的scratch写入。父pack认证仍读P，最终shard payload读写L和所有必需SHA/解码/coverage保留；发布前检查由多次随机block读取改为每shard一次完整顺序读取，同时维护所有block/whole哈希。同步次数从逐个新页文件转为既有durable pack与最终shard/metadata，不通过删持久化保证获得收益。

新增内存为O(unique page references)元数据（最多100万条）和最多4路有界shard读写buffer（每路4MiB），另有每CPU worker最多128MiB编码窗口与其原完整decoder/coverage工作集；本模型最大primitive约3205万source triangles。新调度不保证CPU保持80%，I/O并发不等于吞吐提升。GPU bytes/ALU/samples/dispatch/submit新增为0；Native压缩、布局、Query/数值和runtime ABI不变。实际完整Zorah耗时、峰值与完成资格只读[执行§26](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#offline-parallel-publication-execution)，不以小输入或开启13 workers冒称净提速。


## 2026-11-12：离线数据流与 CPU 调度优化

目标是减少相同 High/profile 的文件中转和重复产品。BC7E slow、BC5/BC4 HQ、RDO 分支、三档 Zstd、mip 滤波和 alpha/normal 语义全部保留。此处为已有算法的本地 I/O 与调度集成，不新增压缩算法或 renderer owner。

1. 高频目录由调用者显式指定：场景工作区使用 EENGINE_COOK_WORKSPACE，CAS 使用 EENGINE_ASSET_COMPILER_STORE；TEMP/TMP 独立配置。发布根仍归本地 asset 路径。磁盘容量在真实运行前按完整源和工作集估算，实际运行跟踪剩余空间。
2. BcPageEncoder 输出 pages.bin 与 v2 result 索引，每条记录携带 u64 物理 offset。唯一页在一个顺序文件内去重；不再创建逐页原生临时文件。编码算法与独立每页身份不变。
3. image-payloads.mjs 为每个图片产品发布一个内容寻址 packed 文件及 image-payloads.json。BC packed CAS extent 顺序复制到自包含图片包；exact R8/AVIF 负载追加到同一文件。仍有一次 portable packed handoff，不宣称零复制。compileAssetRelease/targeted foliage 直接 registerSlice，图片负载不再进入 publication metadata spool。最终 shard writer 验证每个内容摘要，完成持久化后发布 root；新格式不提供旧 loose-VT 的兼容读取。
4. 树木 source preparation 声明最终 alphaHash。离线 usage 阶段只保存 authoring recipe；完成真实 mean-alpha/premultiplied 产品后，发布编译器用真实 ImageTextureSource 绑定给 MaterialProduct，再启用 hashed 材质。VT 示例只组合已完成的 final profile，不在 composed 后重新烘焙叶片。普通 threshold MASK 的独立语义继续保留。
5. canonical mip 链单次调用原生 --chain，逐级调用原有 image_resample，保持每级 UNORM8 量化和顺序依赖。保留基础层和全部 mip；不引入另一套滤波公式。
6. offlineCookBudget 对场景的 imageWorkers×bcThreads 总量作显式 CPU 准入，默认按总预算分配，不让每个 Worker 独占 hardware_concurrency。并发选择使用独立冷 CAS、真实纹理角色、相同质量并核对产品身份；不把 CPU 调度测量当 Renderer 性能资格。

Cost Card：删除约 O(unique pages) 个 native 散文件、packed 后再次拆页、图片 publication spool 副本，以及每 mip 的输入文件往返和子进程启动；新开销为每产品一个 payload 文件、一个 bounded 索引和一次 packed handoff，索引容量 65536、总 payload 上界 8 GiB、单 item 上界 4 MiB。Native 写入临界区只保护顺序 packed append；编码/RDO/Zstd 保持页级并行。内存增加每个 writer 最多 4 MiB 顺序拷贝 buffer 和 O(items) 索引，仍保留完整 canonical mip 工作集。GPU ADD=0，不新增 pass、submit、readback 或运行时资源。ideal/expected 收益来自省去文件系统操作；worst 为小产品无明显收益但仍增加有限索引开销。没有对最终 FPS 或固定加速倍数作承诺。

来源复用：沿用 bc7enc_rdo b9438627eef73a1157e84201b6fa6eb2ffd6d9f0、Basis canonical resampler 99f52d63aa6799cbdaecfe977111dc5ec3b31d47 和 Zstd 1.5.7 已有固定来源与许可证。EncodePageRaw/CompressBestZstd、image_resample 数学内核未删改；调整线程调度、输出布局、调用边界和计时。Native BC/RDO/Zstd 分段为各工作线程耗时累计，不能相加当作 Wall time。

优化 break-even：令旧散文件创建/持久化/拆包/额外复制可删除成本为 T，新索引、packed append 临界区与 portable handoff 相对成本为 H；删除 0/50/100% 的 T 时收益分别为 -H、0.5T-H、T-H，必须由实测满足删除比例×T>H 才能宣称收益。100% 只指可删中转，BC/RDO/Zstd、必要哈希、最终 shard 和完整验证仍计费。恒值/小图 T 很小可能不获益，格式闭包仍要求统一 packed owner；未测完整旧场景基线时不给总加速倍数。
