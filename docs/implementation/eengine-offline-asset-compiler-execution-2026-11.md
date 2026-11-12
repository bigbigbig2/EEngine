---
id: eengine-offline-asset-compiler-execution-2026-11
state: current
verifies:
  files:
    - engine/tools/image-payload-index.mjs
    - engine/tools/image-payloads.mjs
    - engine/tools/offline-cook-budget.mjs
    - engine/tools/offline-foliage-profile.mjs
    - engine/tests/contract/offline-packed-images.test.mjs
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/texture-codec/CanonicalResampleNative.cpp
    - engine/tools/offline-image-canonical.mjs
    - engine/tools/offline-image-resample.mjs
    - engine/tests/contract/offline-image-actions.test.mjs
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/tests/contract/image-texture-product.test.mjs
    - engine/tests/contract/renderer-content-capacity.test.mjs
    - docs/design/eengine-offline-asset-compiler-2026-11.md
    - docs/porting/renderer.md
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/offline-asset-catalog.mjs
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/offline-geometry-checkpoint.mjs
    - engine/tools/offline-assembled-geometry.mjs
    - engine/tools/offline-geometry-products.mjs
    - engine/tools/package-access-units.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tests/contract/offline-geometry-checkpoint.test.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/tools/repack-asset-release.mjs
    - engine/tools/compose-asset-releases.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/loaders/gltf/GltfTextureSource.ts
    - engine/tests/contract/offline-cook-semantics.test.mjs
    - engine/tests/contract/geometry-query-necessity.test.mjs
    - engine/tests/oracle/offline-material-alpha-gpu.mjs
    - engine/tools/asset-size-accounting.mjs
    - engine/tools/asset-size-geometry.mjs
    - engine/tools/extreme-web-asset/scene-package.mjs
    - engine/tests/contract/asset-size-accounting.test.mjs
    - engine/tests/contract/range-offline-cook.test.mjs
    - engine/tools/asset-core
    - engine/tools/web-geometry-cooker
    - engine/tools/extreme-web-asset
    - engine/src/assets
    - engine/src/assets/OegPackV5.ts
    - engine/src/assets/AssetBlocks.ts
    - engine/src/assets/MaterialUsage.ts
    - engine/src/assets/geometry-product/GeometryQueryProduct.ts
    - engine/src/material
    - engine/src/loaders/loadProductModel.ts
    - engine/src/loaders/gltf/streaming/GlbSceneCatalog.ts
    - engine/src/scene/InstanceSet.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/GeometryProductMultiRuntime.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryDirectory.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/render/pipeline/RendererCore.ts
    - examples/lib/cooked-scene.ts
    - engine/tests/contract
    - engine/tests/oracle
    - engine/tools/asset-release-accounting.mjs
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

# EEngine Offline Asset Compiler：执行计划与研究记录

配套唯一[设计](../design/eengine-offline-asset-compiler-2026-11.md)。研究源码基线`bc50a6398d1328c959c13d8373aa3defaf910293`，2026-11-01；P0-1/2已完成并提交为`d2d71600`，结果分别见§15、§16。用户随后授权连续实现P1-1、P1-2、P1-3；三单元已完成必要接线与集中检查，结果见[§17](#p1-results)，P1-4～P1-7结果见[§18](#p1-release-results)，P2-1～P2-3结果见[§19](#p2-results)。2026-11-02用户进一步授权Whole-Asset Semantic Optimization及完整真实场景对照，最新结果与停止边界见[§20](#whole-asset-results)。稳定生产合同为OEGPACK5 / Geometry Product schema4 / Query4 / WebCook ABI8 / Image schema5 / Model V2 / Asset Release V2；旧产物要求重新Cook，不提供永久兼容桥。本轮未部署，不扩展到未选中的全资产库recook。

原局部Cook设计与C1–C4计划由本对文档吸收并删除；来源合并到[同一账本](../porting/renderer.md#offline-asset-compiler-research-2026-11-01)，不保留旧文件redirect或另一份progress。已有图片传输Runtime的实施结果/失败继续属于[原执行记录](eengine-extreme-web-asset-compression-execution-2026-10.md)，未来Compiler目标和P0–P3由此处维护，不能恢复旧BC产品或把AVIF永久锁成唯一Offline候选。

## 1. 执行约束与依赖

Exact优先：DCE/constant/dedup/身份拆分/分页/无损transport先完成；图像遵守High与exact coverage合同，不把当前Extreme低Q档当Compact或Exact。Compact的量化/RDO/激进LOD不在本轮实现授权内。编译器应生成现有ModelAsset/InstanceSet/ScenePublication和GPU residency自然消费的产品，不新增Runtime世界/Manager。

每单元启动重新读取源码与近目录规则，确认直接producer/consumer和固定来源；阶段内可临时断链，稳定边界完整切换并删除旧依赖，不按consumer渐进生产上线、不加伪造旧section或旧schema adapter。复杂算法按固定来源完整复用/移植，保留必要分支/数值/失败语义；适配布局和调度不等于允许算法简化。

开发期间只做必要typecheck/Native或WASM编译、少量独立语义；单元完成集中architecture review、容量/生命周期及必要真实GPU检查，GPU串行。组件基本连通后再集中新鲜build:test、Renderer/画面/组合检查；不每patch或每helper跑全Renderer。按[VALIDATION失败合同](../VALIDATION.md#validation-failure-contract)保留失败、分类修根因，不吞异常、改容差或缩最终输入。正式整Renderer FPS/P50/P95集中集成，不作为所有前置单元的统一许可门禁。

```text
P0-1 Accounting + Remarks ── P0-2 Correctness / consumer oracles
                  ↓                      ↓
               P1-1 Unified Catalog / source coverage
                  ↓
               P1-2 Compiler actions / CAS foundation / Usage IR
                  ↓
               P1-3 Geometry identity + Query + prefix atomic cutover
                  ↓
               P1-4 Image / Material Product atomic cutover
                  ↓
               P1-5 Model / Scene / Instance Product
                  ↓
               P1-6 Global Package Planner / release cutover
                  ↓
               P1-7 Exact end-to-end integration
                  ↓
       P2-1 Geometry codecs / P2-2 Image codecs / P2-3 layout experiments
                  ↓
       selected Exact candidates integration / reject unprofitable candidates
                  ↓
       stop; re-design and separately authorize P3 Compact
```

这是依赖图，不是要求自动连续实施所有单元。独立研究/CPU读写可按实际依赖并行，GPU工作串行；没有连续实施授权时在下一单元边界停止。P1-3与P1-4分别是必须完整闭合的ABI切换，不能为中间可运行保留新旧owner。

## 2. P0-1：统一Accounting与Optimization Remarks

**状态：已实现并完成本单元必要检查，实际结果与限制见§15；后续授权的P0-2结果独立见§16。**

**触及源码**：两条offline脚本、Native `CookEvidenceV4/GeometryCooker/DecodedGeometryProduct/OegPackWriter`、`extreme-web-asset/{cook,delivery,scene-package}`及Image目录。当前schema先做只读分析；正式compiler阶段将计数变成各producer输出。复用现有JSON报告体系，不新建registry/YAML或文档治理CLI。

**合同/ABI**：增加一个统一size report与remarks数据合同；不改GPU/产品ABI。字段和包含关系按[设计§14](../design/eengine-offline-asset-compiler-2026-11.md#accounting)，每项附schema/source/build/profile与measurement/derived/projected分类。

**收益与成本**：先保证各优化可测，不声称仅增加计数就减包或提速。stream字段/LOD计数为现有遍历上的有界ADD；源文件/发布闭包用流式统计，避免读整包到RAM。`TOTAL`以实际release物理文件对账，不重复加LOD/Query/Exact，不把scratch、source、旧Release当新部署量。

**必要验证**：小型手算多LOD/多plane/共享blob/有padding fixture，分别验证logical/unique/physical与总和；压缩混合字段不能虚构encoded分摊。保留不可优化的理由；用现有Zorah样本、Venice、Dungeon做少量独立交叉统计，不为这个单元重Cook全场或跑browser。

**风险/依赖/出口**：错误计账会误导后续全部决策，先闭合；旧`vertexDuplicationRatio`只保留原始解释，新增真实顶点份数。出口是可复核报告，不是codec或Runtime迁移。

## 3. P0-2：语义缺陷与消费者必要性基线

**状态：已实现并完成本单元必要检查，字段审计、原失败、成本与未覆盖项见§16；P0-2关闭时未推进P1-1，随后获授权的P1结果见§17。**

**触及源码**：`PcMaterialTextures/materialTextureSemantic`、`StandardAppearanceGraph`、`ImageTextureCook::canonicalize`、offline texture source选择、`gltfTextures`、Importer选scene、QuerySection/ResidentAttributes/Cut/Directory及SCGI shaders。

**合同/ABI**：明确logical channel与physical remap、extension source优先级、selected-scene源域、static query字段必要性。确需修复现有产品发射语义时更新对应recipe/schema并重新Cook受影响fixture，不授权旧错误输出继续命中缓存；不增加旧格式桥。

**必要验证**：specular A存活且RGB不同的独立材质，非MASK不能被coverage专用plane掩盖；KHR_texture_basisu独占source及fallback source、WebP、unsupported decoder显式拒绝；两个scene与未引用节点的完整计数。Query按设计necessity matrix逐字段追consumer，叶primitive bijection、coarse identity、source vertex sentinel与bounds/refine保守性均有独立期望。GPU仅在需要证明真实材质/SCGI消费时串行跑最小输入输出，不泛扫整类测试。

**收益/风险/依赖**：这是正确性工作，允许有界必要ADD，不要求相对错误旧输出净提速。依赖P0-1形成可观察baseline；规范/source oracle优先于“新旧输出相同”。已知具体错误必须在启动单元解决，不能延期成只欠集成。

## 4. P1-1：统一Catalog、实例语义与有界源任务

**触及源码**：`cook-offline-scene.mjs`、`cook-range-gltf-scene.mjs`、Native `GltfImporter.cpp`、cgltf accessor/view读取、GLB Catalog、Model源映射。对应旧C1的实例/覆盖/恢复范围。

**合同/ABI**：统一选定scene、source mesh/primitive、extension instance ordinal、material slot/flags和view依赖Catalog；Native可读的任务描述与显式source mapping按实际实现冻结。几何按唯一prototype/profile，placement不进入几何内容key。输出当前可消费产品的阶段不能宣称尚未接通custom效果；custom列在IR中明确保留或按输入profile拒绝，不静默丢弃。

**实现闭包**：Catalog只读metadata与实例accessor；mesh任务准入后加载所需压缩view，删除两脚本各自解释扩展/靠循环顺序绑定的逻辑。直接CLI大文件与range包装遵循同一内存预算；byte offsets为u64/BigInt，有界length才转Number。每任务临时文件→内容校验→原子完成，源依赖一致；中止不覆盖旧成功根，resume不能仅靠路径/mtime。

**必要验证**：两primitive prototype、多个父分支、普通共享与EXT混合；N×P绑定、唯一几何Cook次数、本地顶点不变，矩阵按独立规范公式核对。覆盖缺省TRS、BYTE/SHORT normalized quaternion、sparse、stride/offset、压缩实例view、父shear、负/非均匀/零scale、两个scene。非法count/type/nonfinite/quaternion、无mesh carrier、坏URI/大offset拒绝。通过现有prepared model→ScenePublication串行验证最小真实GPU主/VSM/query消费与卸载重载；未运行全场明确记录。

**收益/风险/出口**：完善标准实例能力；Zorah本身无EXT，不能称接线自动减小其包。单个超大mesh也要计source/canonical/LOD候选/encode/in-flight峰值；范围包装不代替底层有界。闭合后停下一单元，不自动全Zorah recook。

## 5. P1-2：Action DAG、local CAS与Material Usage IR

**触及源码**：现有离线入口/resume/native receipt、`extreme-web-asset/{search-cache,optimize,cook}`、`AppearanceGraphCompiler/CanonicalMaterial/StandardAppearanceGraph`、Geometry兼容profile。按实际需要放在现有tools/asset-core边界，不建立Manager/daemon框架。

**合同/ABI**：规范化ActionKey→immutable结果，local CAS按BlobID存储；Consumption/Usage IR包含活inputs、readMask、logical channel、transfer、normal/exact、UV/sampler/transform/filter/mip及允许variants。此单元先准备编译中间结果与唯一cache决策owner；geometry/image生产合同的语义切换分别由P1-3/P1-4完成，不建立旧schema adapter。GPU ABI不改。

**实现闭包**：source-span/canonical子资产依赖、工具/内核/encoder/evaluator指纹完整；阶段缓存与quality evaluator结果用同Action机制，保留不同语义依赖，删除重复失效/命中owner。literal与mutable parameter分开，当前零值不删存活texture。常量分析不读取无关巨大通道；依赖变更和partial source snapshot整体失败。local先闭合，remote cache协议仅记录契约，不启动服务部署。

**必要验证**：改无关BIN span/材质参数仅失效真实consumer；改encoder只失效编码以后；改filter重做mip与其消费者；改pack policy不失效LOD/mip。相同canonical内容不同imageIndex/编码/路径复用，transfer/filter不同不误合并。并发同Action、损坏blob、工具变化、source中途修改、abort/retry、disk-full不发布伪成功。Usage针对custom graph、specular A、coat normal UV、vertexColor、动态参数和variant并集有独立期望。

**收益/成本/风险**：少重复Cook与重复字节，新增hash/index/持久化ADD；0/50/100%cache-hit工作分别计量，不预估固定加速倍数。依赖P0/P1-1；出口为可重用中间产物与明确Usage，不是已切换全部Runtime。

## 6. P1-3：Geometry身份、Query与有效prefix的原子切换

**触及源码**：Native Canonical/GeometryCooker/DecodedProduct/Writer/validator、Geometry ABI/recipe、WASM ABI/manifest、WebCook product/spill/replay、`GeometryProductV1/Binary/QuerySection/ResidentAttributes`、OegPack reader/provider、admission/snapshot、VG/residency/profile/workload、QueryCut/Directory/Coverage/WorkingSet、SCGI直接CPU/WGSL consumers。

**合同/ABI**：一次冻结新的Geometry Product/Query/WASM与必要容器版本。ProductID不再等于位置相关pack hash；concrete material移出canonical geometry，prototype+compatibility+slot/source identity清楚。把Usage用于LOD结果发射后的attribute DCE，保留原LOD/profile/精度。decoded length为有效prefix且≤逻辑256KiB，Query是分页graph/SoA/identity数据。引入最小统一block目录/locator写读能力供后续typed产品复用，P1-6负责全局布局策略，不造第二套writer。

**实现闭包**：coarse base+exceptions、invalid constant+exceptions、refineGroup range替代展开arrays；完整u32身份和corner不变。graph bounds覆盖所有后代，CSR incoming/cohort/ancestor语义完整。主视图页准备联合读取geometry+对应Query块，不先分配全Q。块root/decoded hash、prepared generation/revision/依赖hash、独立frame/extent/window完整校验；一次捕获不可变metadata，消除重复slice和全cluster对象图。QueryDirectory按完整cut发布，SCGI仍借用同一几何banks，不另存精确网格。

**删除边界**：切换全部生产consumer后立即删除OGQ2旧全section生产序列化/解析/完整Map/父对象树、旧OEGPACK reader及失效binary ABI；不建“解压后拼旧section”的adapter。旧ABI表示测试删除/迁移，source identity、数值和生命周期语义由新owner验证。已用库和有效SoA GPU解码保留，不恢复退休owner。

**必要验证**：fork/diamond/cohort、跨group父关系、不同层停止简化roots、细后代超出coarse bbox；完整cut/无重复表示/leaf源primitive bijection、角点及source vertex对应。包括coarse非连续/部分非invalid的显式例外fixture，不能把Zorah样本特性写成所有源假设。损坏/截断/串联frame、全u32/sentinel、u64 range、overflow、hash/recipe mismatch整体拒绝。验证读一个几何页无需完整Query，全部逻辑数据可大于预算但同时在途/retained严格有界。

串行最小真实GPU：主视图/VSM/query使用同一页，source primitive hit正确，missing/new membership产生pending；两reader单方取消、late IO、slot reuse、publication abort/retry、rejected fence、device loss和最后query fence退休均闭合。运行必要fresh Native/WASM build/receipt、typecheck/build:test与少量直接合同，不把整场Renderer FPS设为先决条件。

**收益/风险/依赖**：最大的原子切换单元；依赖Usage/CAS与正确性基线。可减少startup RAM、raw Query和解码padding，但仍有cold chunk decode、目录/closure与old+candidate ADD；现有prefix VRAM优化不重复记账。全世界exact query可能超容量，不能用截断通过。出口为单一新Geometry生产合同，不是完整Compiler集成通过。

## 7. P1-4：Image / Material Product与Exact Plane切换

**触及源码**：`ImageTextureProduct/Source/Pages`、`ImageTextureCook/Import/KtxImport/Preparation/Delivery`、Worker协议/credit、`PcMaterialTextures`、`extreme-web-asset/*`、Material/Native bindings/publication、TextureResidency/VT/Transcoder及主/VSM/query exact alpha consumers。

**合同/ABI**：Image VNext含content/semantic/mip与binding分离、logical channel remap、constant plane、raw/Zstd exact codec、Blob refs；Material Product含Definition/Parameters/Bindings/Sampler/Transform。所有现有producer（Native离线/Web/procedural/import）直接输出新合同。初始AVIF/PNG与Spark完整算法保留，High不降；**direct BC/XUBC7是P2选择，不在此单元恢复旧BC格式**。必要material route/coverage ABI改动一次闭合。

**实现闭包**：Usage驱动scalar/通道映射与dead texture消除，全部mip常量折叠，source content而非imageIndex去重；可变材质实例与共享不可变参数字节分开。sampler/address/transform与interior payload分离，但真实border差异保留。exact非constant恢复bit-exact R8并保留coverage resident语义。provided/runtime mip、normal XY半球、moment长度、ICC/straight-alpha、NPOT、VT边界/tail完整保留；constant alpha消除不暗改RGB mip算法。

**必要验证**：逐channel与transfer oracle、specular A/coat/ORM/AO/custom graph、全/部分constant、多mip中只有某层变化、非binary灰度mask；R8解码逐字节一致。重复imageIndex外内容、同图不同sampler/UV、不同address border、不同filter不可误合并。小真实GPU覆盖最终BC sample、normal角/长度、roughness/material response、主/VSM exact coverage、VT gutter/NPOT/tail，含publication rollback/retry/device loss及最后query lease退休。现有fixed必须保留未质量评价标记；替代初始编码质量以同High合同独立核验，不只看SSIM。

**收益/风险/依赖**：优先获取constant、channel、dedup的零或负热成本；候选BC表示/packing仍须满足High，不能承诺固定压缩率。依赖P1-2/3的身份/目录能力；如活性语义要求新增必要绑定，先记录ADD/limit。删除旧Image schema/receipt决策owner与无效表示测试，不保双生产路径。

## 8. P1-5：Model / Scene / Columnar Instance Product

**触及源码**：Native scene writer、scene/material manifests、`ModelDefinition/ModelAsset/loadProductModel`、`InstanceSet/RenderSource/ScenePublication/GpuModelResidency`、源catalog与查询实例snapshot消费者。

**合同/ABI**：Model prototype/slots/bindings与Geometry refs分离；Scene prototype/cell/index/instance blocks分页；TRS/default/flags/custom列、matrix exception与stable placement身份明确。改Scene/Product文件合同，默认不改GPU矩阵stride；精确重建失败不能用epsilon近似。EXT本身不提供标准逐实例材质，自定义效果须有真实consumer，不冒称自动生效。

**实现闭包**：有限model完整字典先准备，Scene按cell写入现有RenderSource；不把世界实例放进一个巨型ModelDefinition。空间索引可Morton/availability，跨cell大对象只有一个成员身份；parent carrier/shear与矩阵组合顺序保持。membership变更、相同prototype重复、材质binding、主/VSM/query所需cell及取消/loss/recovery通过现有发布事务处理；不足query不能作为ray miss。

**必要验证**：源TRS→指定F32矩阵运算与matrix例外独立对照，默认列/负scale/零scale/父shear，cell边界/大对象/稳定IDs；多cell进出、late load与移除、binding变更、shared model refcount。最小真实GPU验证一份几何被多个InstanceSet消费及全部正确flags/主/VSM/query身份。报告source placements与runtime N×P展开数，不能只报二进制TRS缩小。

**收益/风险/依赖**：完整TRS原始40B vs matrix64B，实际多default/多例外另计；首屏/解析RAM下降，当前publication成本仍在。依赖新产品身份与Material Product；不通过引入OfflineWorld完成。

## 9. P1-6：统一Global Package Planner与发布闭包

**触及源码**：新统一block writer/locator、Native writer剩余位置逻辑、`extreme-web-asset/scene-package/delivery`、offline manifests、Range providers/Worker preparation；复用既有bounded Range/coalescing与信用。

**合同/ABI**：ReleaseRoot/ReleaseID、paged BlobID locator、bootstrap/stream shards与u64 extents；typed ProductID/BlobID与存储位置独立。此单元对全部产品使用同一位置owner，删除各类产品私有发布路径/完整JSON实例位置绑定；现有算法语义和GPU ABI不因repack变化。

**实现闭包**：geometry-query、RGB-exact、cell-model/material依赖闭包参与affinity；先正确的稳定分组/有界range，P2-3再选最优参数。不同urgency不等待凑range；严格206/Content-Range/identity encoding/hash，metadata本身分页。流式hash/copy；immutable依赖先发布、root最后切换。候选缓存、完整QA/commands归build artifacts，必要recipe/hash随产品，发布资格仍验证。GC从保留roots与在途lease可达性+宽限期回收。

**必要验证**：repack只改ReleaseID，Product/Blob与LOD/mip Action cache不变；两Scene共享blob、多路径同内容、更新一资产不重写全场shards。完整闭包range可读、缺块/错误extent/损坏/跨profile引用拒绝；发布中断旧root可用、并发写同key不覆盖不同内容；GC保留active/publishing/root依赖。测请求数、useful/fetched bytes和目录，不把减少object数等同于减少总字节。

**收益/风险/依赖**：全局去重、低首屏与部署复用；affinity错误会增加overfetch，分包扰动会增加更新量。依赖各typed新合同；不将CDN位置反写Product，不部署remote服务、不要求新Runtime owner。

## 10. P1-7：Exact完整集成与规模闭合

以新鲜build:test和实际Native/WASM/decoder module receipt贯通Source→Action→Products→CAS→Release→正常Loader/Model/Scene→主/VSM/VT/SCGI。先完成必要小组件oracle，再集中完整画面、功能组合、资源上界与粗成本；已有未受影响结果不重复跑。组件通过、完整离线覆盖、整场画面和正式性能分开记。

完整Zorah目标保持2,068 meshes / 3,163 primitives / 16,988 mesh placements / 19,144 primitive placements / 1,627,207,159源三角形，身份/slot重组后用source mapping核对，不要求新物理包数等于旧2,150。原始输入与旧成功Cook不覆盖；完整新Cook在磁盘/进程预算明确的独立输出运行，不要求每个前置单元先跑它。全量包/页/correspondence可读取不等于整场Renderer已通过。

带纹理至少覆盖既有Venice/Dungeon及包含normal/moment/exact/多通道的代表源；源范围不缩，全部mips/instances/material variants按合同完整。记录TOTAL、首屏、冷完整下载、模块、RAM/VRAM allocated/live/retiring/old+candidate、IO/decoder/dispatch及update/retry/retirement。容量失败是显式产品结果，不截断身份/像素；复杂全场或无限exact query不承诺4GB设备可运行。

退出条件是当前选择的Exact基线实际连通且正确性/必要容量与成本无已知实现缺陷。未运行正式全Renderer同条件P50/P95仍明确归最终资格，不写“性能提升”；已发现错材质/漏query/容量失控不能延期为只欠集成。无后续授权停在P2边界。

## 11. P2：只选择有依据的Exact codec与布局

### P2-1 Geometry transport

复用当前raw/Zstd，对照meshoptimizer vertex+Zstd与NVIDIA完整uint32 arithmetic+可选Zstd；所有raw盈利条件、bit-width、边界/错误和完整解码保留。topology仅比较保序方案或带角点恢复的meshlet codec；完整u32 maps不默认走IndexSequence。按用户本轮明确要求不使用Zorah，以完整Dungeon与Venice替代，并增加代表性大原型及带全部attribute、薄片、MASK、极值/跨符号F32的小fixture，不只选平面。

要求CPU Native及真实WASM解码重建同SoA/identity/corners；逐字节oracle、malformed拒绝、小真实GPU读取、warm/cold/cancel/loss/reload。最终字节含目录/sideband/module；decoded/scratch上界和0/50/100%复用成本、网络/磁盘break-even完整。未盈利候选不注册默认codec，也不因已写了代码保留第二owner。

### P2-2 Image transport与packing

按同High/coverage合同比较A AVIF、B成熟BC7/5/4+Zstd、D XUBC7、C UASTC+Zstd；单codec不足再评估Hybrid。固定上游revision/license、输入semantic与mip/filter、目标format、device/browser/precision和完整模块inventory；pipeline编译与decoder冷下载不能漏算。XUASTC→BC与XUBC7→BC成本分别测，KTX工具支持不当新codec资格。

对比最终sample/材质误差、normal角/长度、data通道、exact R8、VT/NPOT/gutter、主/VSM/query以及cold critical path；报告CPU decode/heap、RGBA或BC upload、GPU encode/assembly/dispatch、临时/最终VRAM。packing按真实共同采样域决定，RDO/DCT不自动开启；新表示即使transport无损也须重新获得High资格。采用direct BC时只实现新Image Product内的完整codec consumer，不恢复退休产品。

### P2-3 Layout与exact mask候选

比较owner/cell/tail大小、coalescing边界、bootstrap affinity、跨Scene共享与稳定shard策略；用稀疏/密集/移动、主/VSM/query完整需求trace。额外比较exact RLE/palette/bitplane/binary+exceptions与raw/Zstd，始终逐字节R8。所有header、decoder/module、overfetch、update amplification和0/50/100%命中计入，不为一个漂亮压缩率增加全资产强制字典。

三个P2单元在选中方案后各自完成production encode/decode/consumer切换、来源映射与实际GPU消费证据，并重跑受影响P1集成；拒绝候选记录具体合同/成本原因。不能把Candidate表写为已采用，不能把upstream benchmark数字写为EEngine收益。

## 12. P3与停止边界

Exact必要优化和所选transport闭合后，停止并依据当时源码重新设计Compact。位置/UV量化、RDO/DCT、更激进LOD、ASTC target或GPU保持紧凑表示分别有error/quality/能力与稳定帧Cost Card；不把cold恢复F32与GPU stride减小合并，不预建完整后续单元详案。开始实施需用户另行授权，本计划不构成许可。

<a id="evidence"></a>
## 13. 已完成研究、原失败与证据限制

以下是设计形成前的实际研究/诊断，**不是P0基础设施或P1/P2实现完成**：

- 源码审计以本文件基线覆盖两离线入口、Native Canonical/LOD/product/writer、WebCook/WASM、Query/residency、Image/VT/Worker、Material/Model/Instance/发布与直接SCGI消费者。外部固定源码/许可/API核读结果归来源账本；未新增production vendor或adoption。
- Zorah原始源与旧全量Cook位于`.local/validation/nyx-zorah/{extracted,cooked}`；已核对原BIN长度/首尾读取、source/instance计数与全部旧包header，不宣称本轮重新hash完整10GB或完成当前Renderer整场验证。历史`final-validation-progress.json`曾等待manifest失败，后续文件存在不追认该次成功。
- 三样本当前Native v4诊断在`.codex-temp/zorah-v4-size-2026-11-01T07-49-52-859Z/{results.json,query-lossless-probe.json,size-breakdown.json}`。二进制SHA256 `a92695c53e8df4019177a2bc224519740b9bf363d044ebc195a736975abba677`，当时70项构建输入/receipt核对；Node libzstd1.5.7、levels9/15/19、window18、checksum/content-size、no dictionary、256KiB零填尾实验111块往返。不是已生成的合法新包或已验证浏览器decoder。
- `analyze-size.mjs`读取264页、校验encoded CRC32和实际page identity、LOD0源覆盖；第一版误把page identity当raw whole-page SHA而失败。真实identity为domain `EENGINE-GEOMETRY-PAGE-IDENTITY-V1` + LE group count + 每ordered group ID/length/payload SHA，取最终SHA前16B；修正诊断假设后通过，原失败保留`size-breakdown-first-failure.txt`，没有改数据或放宽完整性。
- 后续coarse map/alpha/material分析为会话内Node只读脚本，未写独立长期artifact：三个样本coarse全部连续/invalid；Venice exact55项全255、logical6,990,505B，unique11项1,398,101B；Zstd9分别1,035B/207B。Sponza exact33项4,194,303→627,939B。实际decode bytes逐项相同；Node单次耗时不当浏览器冷性能。
- Image字节从`examples/modules/hello-hdr-gltf/assets/cooked/scene.materials.json`、`examples/integrated/dungeon-warkarma-texture-compression/assets/cooked/scene.materials.json`及`.local/models/scgi-sponza-cooked/scene.materials.json`引用的schema4目录/pack header统计。是现有资产快照，部分root保留旧命名，未重Cook或重获当前High资格；exact/dedup收益重叠。
- Zorah3283→11是忽略name/extras的JSON内容统计，非完整defaults canonicalization或Runtime Program分析；3163个primitive accessor引用组合各异，未全量解码比较几何内容。不能由材质去重率预估几何收益。

## 14. 本轮文档整理与删除映射

| 原局部内容 | 新归属 |
| --- | --- |
| C1实例/有界导入/显式source mapping/恢复 | P0-2、P1-1及设计Catalog/Instance段 |
| C2查询图/块、完整consumer切换 | P1-3；增加必要性矩阵、coarse派生、有效prefix、独立ProductID |
| C3无损geometry kernel | P2-1；保留角点/位模式/raw条件和完整来源审查 |
| C4完整Zorah/展示/source覆盖 | P1-7及受影响P2集成；扩充Image/Material/Scene/CAS/Release |
| 原局部design/execution文件 | 删除；README、porting引用更新为本对文档，不留重复current入口 |
| 原AVIF专项current文档 | 保留已有Runtime/实施证据；顶部明确未来Offline策略权归本设计，禁止旧排他条款覆盖新授权 |

本轮只使用仓库`.agents/skills/writing-technical-design`及其仓库内参考，不使用子agent。整理后核对frontmatter/verifies路径、直接本地链接与anchors、旧文件入链、source引用及`git diff --check`；实际检查结果在完成时记入下一段。文档变更不需要编译、WASM、browser或GPU测试，不运行已退休治理CLI。

### 设计整理阶段的文档检查结果

2026-11-01文档收尾完成：

- 先前检查发现的5处失效路径已修正：来源账本的GeometryCooker、GltfImporter、SurfaceMetadata及geometry-function-map路径，以及图片设计中的web-geometry-cooker目录，均指向当前实际文件/目录。
- 原局部Cook设计/执行二文件已删除；仓库文本检索未发现残留旧文件名引用，不保留redirect或平行current入口。导航、来源账本和现有图片文档的职责说明均指向统一方案。
- 对6份直接相关文档全文检查：221个`verifies.files`目标、157个本地Markdown链接及其锚点全部存在；无重复显式锚点或未闭合代码围栏。扩展到全文检查时另发现来源账本的一处历史Cornell章节链接失效，已改指实际保留的示例来源/验证说明与当前SCGI执行记录；不改变历史验证结论。
- `git diff --check`通过；新二文档另检查尾部空白/冲突标记。工作树变更仅上述6份文档，源码HEAD保持本文件基线；未修改源码、资产或生成二进制，未提交/部署。

这些是文档完整性检查，不是compiler实施或外部算法采用证据。未运行Native/WASM构建、engine tests、全量Cook、Renderer、跨codec GPU benchmark或正式性能资格。

## 15. P0-1实施结果（2026-11-01）

### 15.1 已接通的唯一计量路径

- [asset-size-accounting](../../engine/tools/asset-size-accounting.mjs)负责`eengine-asset-size-report-v1`和Remarks；[geometry inspector](../../engine/tools/asset-size-geometry.mjs)只读当前OEGPACK4/Query3。两离线入口在完成产物后自动原子写`size-accounting.json`，完成日志包含`sizeAccounting`的TOTAL。Range完整/单mesh及resume都接通；报告本身是build artifact，不进入发布闭包/自己的TOTAL。
- 复用[scenePackageFiles](../../engine/tools/extreme-web-asset/scene-package.mjs)枚举发布闭包，没有第二套闭包解释器。保留receipt、完整search或fixed资格、目录、payload extent/hash检查；payload对象改为流式hash、逐range校验，避免每个item重复整对象`readFile`。普通publisher和示例调用仍消费同一`files`，不改生产产品或发布资格。
- Native `CookEvidenceV4/SerializeGroup/AddEvidence/CLI`增加`sourceCanonicalVertices/sourceTriangles/leafVertices/parentVertices/leafTriangles/parentTriangles`，沿现有domain/meshlet遍历加计数。未改页字节、recipe、产品/WASM ABI、LOD或材质算法。canonical输入顶点数可包含未引用顶点，不能冒称referenced unique；旧`vertexDuplicationRatio`仍只是packed bytes/canonical bytes。

现有产物可独立只读复核，例如在仓库根运行：

```powershell
node engine/tools/asset-size-accounting.mjs <cooked-directory>
node engine/tools/asset-size-accounting.mjs <native-output> --manifest scene.oescene --output <report.json>
```

CLI需要当前支持Zstd的Node（本次Node24.1.0），直接复用Node的完整Zstd/CRC32；不新增encoder、decoder模块或第三方依赖。报告输出父目录须已存在。坏输入/取消不覆盖旧成功报告，也不能把输出路径设成任何已发布输入。

### 15.2 计量合同与Remarks解释

`TOTAL`为真实发布文件的互斥物理分类：Geometry=encoded pages+hierarchy，Query=实际raw section，Image=物理对象内被引用范围的并集，Material=`gltf/bindings`实际UTF-8 JSON value spans，Instance=`instances/instanceMaterials/instanceProfiles`实际value spans，其余目录/键/空白等归Metadata，header/alignment/un引用对象区域/随包evidence归Packaging。Source不加进部署TOTAL，报告、scratch、旧文件、未发布候选均不入闭包。每个文件只算一次，和`files[].bytes`对账。

Geometry额外报告leaf/parent/per-LOD、实际顶点出现份数、各属性/符号bitplane、原始triangle、vertex/group内alignment、headers、有效prefix、完整decoded、encoded与尾padding；嵌套计数不是可再次相加的物理分类。混LOD压缩流保留独立mixed列，不按raw比例伪摊encoded。Query用实际8列表公式复核，分leaf/parent primitive/vertex maps，逐页联合metadata/hash/CRC/Group身份校验。

Image按semantic/mip/resident/VT报告logical bytes；物理对象range并集与全局同SHA encoded payload唯一量分开。`targetFullMipBytes`仅是无VT物理gutter/tail的全逻辑链推导，不当实际VRAM。CAS栏为已测内容复用机会，`implemented:false`，不声称已部署CAS；去重、constant收益不可相加。Material source JSON结构统计不当native Program/Definition数量；尚无正式Material/Instance binary产品的字段明确null。

每个remark含object/action/consumer/decision/reason/before/after/evidence，当前是`retained/missed/unavailable`。已报告源属性缺Usage IR而保留、当前raw Query、exact全mip常量/RAW、semantic/packing未编译、JSON实例和encoded重复引用；不把静态猜测写成已删除。报告保存实际analyzer各源文件/hash、Node/Zstd版本、产品/recipe、源声明及传入Native evidence。没有真实source依赖闭包、Cook read spans、Runtime trace/peak/模块证据时写null并解释，不把未测记0。

### 15.3 必要检查与原失败

- 新鲜Native构建成功，独立输出`.codex-temp/p0-1-native/eengine-asset-cooker.exe`和`source.json`；继续使用原固定Nyx/cgltf、meshoptimizer与Zstd，无新算法adoption。编译仅有既有C作为C++、unused、strerror弃用警告。当前默认Native binary未覆盖。
- `node --test engine/tests/contract/asset-size-accounting.test.mjs engine/tests/contract/scene-package.test.mjs`：5项通过。手工ABI fixture覆盖两asset、两LOD、非连续Group页成员、全部attribute/bitplane/alignment、raw/Zstd、精确Query公式；image fixture覆盖多plane/mip、共享range/重复object、constant R8、UTF-8/转义JSON、scratch排除。损坏/超界u64/取消/覆盖输入拒绝；失败不覆盖旧报告。既有publisher闭包与损坏拒绝仍通过。
- 用新Native运行`range-offline-cook.test.mjs`：3项通过，raw/meshopt压缩输入、材料/实例/重试和损坏拒绝保留；实际900源tri、512canonical vertices、612leaf/498parent顶点出现份数与报告一致。完整/恢复路径自动输出并物理对账；未跑全场。
- `npm run build:test --prefix engine`成功。首次普通offline smoke被既有stale build检查拒绝，未跳检查；生成新鲜test build后，完整`cook-offline-scene ... --fixed`最小无纹理GLB成功，TOTAL=2,900B且自动报告，仍明确`qualityEvaluated:false`。该smoke不证明带纹理AVIF重新Cook/画质资格。
- 同一小GLB由旧基线Native和新Native分别Cook，`.oegpack`及`scene.oescene`逐字节一致；记录在`.codex-temp/p0-1-native/exact-comparison.json`。这验证本次计数未改该fixture产物，不外推全场画质/性能。
- 只读交叉统计现有Zorah三样本和Venice：成功值见§15.4，独立旧报告断言结果保存在`.codex-temp/p0-1-cross-checks.json`。Dungeon首次遇到`Page group identity mismatch`，旧基线Native validator也以`decoded page identity mismatch`、exit1拒绝同一现有包；原输出/命令/exit保存在`.codex-temp/p0-1-dungeon-original-failures.json`。独立header/item声明计量仍核得geometry encoded2,328,140B、Query1,975,576B、Image logical7,726,448B，另存`p0-1-dungeon-header-only.json`，明确不是通过完整性校验的报告。没有输出伪成功报告、放宽身份断言、覆盖旧资产或全场recook；既有Dungeon快照完整性问题不作为P0计数修复。
- 开发中曾错误假定page顺序=Group编号顺序、firstGroup+count表示连续编号。已对照真实owner改为按groupDirectory/page membership建立有界typed索引，保持完整覆盖/ascending identity；独立交错asset fixture与真实多asset Native接线通过。初始失败不追认为成功。
- 收尾检查：最终8项定向检查通过，新鲜`build:test`及其receipt核对通过，`git diff --check`通过；6份相关文档的226个verifies路径、161个本地链接/锚点检查通过。变更仅离线tools/直接tests及对应文档，`engine/src`未修改。

### 15.4 负载结果、成本与边界

Zorah三个当前v4样本的报告仍与已有独立page分析核对；其完整Scene+pack物理闭包合计65,069,903B，原pack合计65,067,422B，差额为三个scene JSON。Geometry effective payload52,447,520B、encoded pages36,116,894B、Query28,831,348B；新增source/count字段不改变旧包。报告在原样本ignored目录`accounting-{1400,815,351}.json`。

Venice报告`.codex-temp/p0-1-venice-accounting.json`：218个发布文件，TOTAL29,101,659B；Geometry10,025,360B（含hierarchy）、Query5,506,608B、Image12,873,120B、Material7,789B、Instance1,567B、Metadata85,829B、Packaging601,386B。Packaging包含实际发布的receipt/commands/search及真实alignment，不能漏算；不是证明这些文件已经从部署删除。

P0 Cost Card：磁盘/网络产品变化0，增加build报告；Native只在既有遍历加6个u64累计，无新几何扫描。只读报告增加流式hash、一次逐页Zstd/CRC/Group hash、Query表扫描和exact常量扫描，IO近似额外若干顺序读，实际wall随报告记录，不称Cook提速。working set为有界页/目录slice、至多32MiB的当前pack Group membership索引，加闭包/blob/报告元数据；JSON单对象64MiB、对象与blob索引各100万项上限，超限明确拒绝，不伪造总峰值预算。Upload/VRAM/ALU/samples/atomics/barriers/dispatch/submit与稳定帧新增工作均0；0/50/100%重复内容仅改变观察到的机会，不在P0实际重写任何payload。

Architecture review确认：唯一发布闭包枚举owner、单一report owner、常驻Runtime无新consumer，schema/Renderer所有权不变；没有CAS实施、DCE、codec替换或P0-2语义修复。未运行WASM生成、GPU/browser、全量Zorah/Dungeon重Cook或正式性能资格。以上为P0-1关闭时的历史边界；随后用户授权的P0-2如下，不追改P0-1证据。

<a id="p0-2-results"></a>
## 16. P0-2实施结果（2026-11-01）

### 16.1 已修复的语义与产品边界

**当前源码事实**：

- [PcMaterialTextures](../../engine/src/assets/PcMaterialTextures.ts)将`texture_specular`映射到线性`data-rgba`；[canonicalize](../../engine/src/assets/codec/ImageTextureCook.ts)保留A，不再置255。[ImageTextureProduct](../../engine/src/assets/ImageTextureProduct.ts)选择`bc7-rgba`，CICP仍为线性`1/8/0`；[Transcoder](../../engine/src/gpu/ImageTextureTranscoder.ts)复用完整Spark BC7 RGBA内核，GPU格式为`bc7-rgba-unorm`。通用linear graph读A时也选此语义；旧`data-rgb`不能继续作为live A的合法source，显式要求重新Cook。没有增加swizzle ABI或把A擅自搬R。
- 新`materialExactAlphaLeaves`复用已有`selectAppearanceProductProgram`提取MASK的alpha输出闭包；只有该闭包中真正读A的纹理请求exact R8，普通specular A不因材质同时为MASK而变成coverage数据。OPAQUE/BLEND不请求exact。Offline与CPU材质准备使用同一函数；保留既有exact coverage路径，未新增RGB驱动custom coverage的bit-exact能力。
- [AVIF profile](../../engine/tools/extreme-web-asset/native-profiles.mjs)为data-rgba保留线性444/10-bit与`qalpha`；[metrics](../../engine/tools/extreme-web-asset/metrics.mjs)和[search](../../engine/tools/extreme-web-asset/search.mjs)增加A max/mean/P95必需指标，[GPU评价](../../engine/tools/extreme-web-asset/gpu-evaluate.mjs)的specular探针读取A。data alpha沿现有线性数据mip filter，不套color opacity加权。High仍为既有最终GPU donor-relative合同，普通shading alpha不是无损R8承诺。
- [GltfTextureSource](../../engine/src/loaders/gltf/GltfTextureSource.ts)成为普通glTF、load-image selection、GLB Range Catalog和offline的共享选择函数：Basis source优先，其次WebP，再普通source；已声明的优先source缺失/非法时拒绝，不偷偷回退。Offline检查Basis所选GLB image的`image/ktx2`，PNG/JPEG/WebP继续用Sharp，KTX2复用[现有importer](../../engine/src/assets/codec/ImageTextureKtxImport.ts)及固定libktx/BC只读decoder；unsupported decoder明确拒绝。
- KTX importer只增加资源读取注入，浏览器仍fetch，Offline读取同一vendor文件且核hash；保留所有已提供mips，缺尾层由原canonical resampler补齐。Decoder资源和wrapper指纹进入canonical工具身份；维持既有2D、最大2048、format/transfer和96MiB native decode准入约束，不声称任意KTX支持、直接BC上传或新decoder移植。
- [Native importer](../../engine/tools/asset-core/src/import/GltfImporter.cpp)只解码选定scene可达mesh，只输出可达node；scene缺省为首scene，保留原node顺序。[offline helper](../../engine/tools/offline-asset-catalog.mjs)对齐此成员域，离线primitive binding和source统计不混入其它scene/unused node；[range入口](../../engine/tools/cook-range-gltf-scene.mjs)完整任务选择只取可达mesh。未绑定material的reachable primitive追加并引用真实默认`{}`材质，不再误用已创作的material 0。

OEGPACK4 / Geometry schema3 / Query3 / Web ABI7 / Image schema4布局及GPU ABI均未改；Image合法semantic集合扩展，recipe本来包含semantic，任务key包含semantic/exact/address，受影响specular/coverage任务因此不能命中旧错误语义目录。旧错图要求recook，不提供旧输出adapter。Native binary/source hash改变使旧geometry checkpoint失效，原始GLB/source identity不因这些修复被冒充相同产物。

这是P0局部正确性闭包：Native与普通Offline对选定`EXT_mesh_gpu_instancing`显式拒绝；range继续显式拒绝node extension。没有宣称Offline已支持该扩展；真正Prototype/InstanceSet、custom columns、压缩instance accessor和完整统一Catalog属于P1-1。两脚本仍有各自静态输入限制和顺序绑定；Native embedded data URI仍可能整buffer加载，本轮不把成员过滤等同有界编译器。

### 16.2 Query Field Consumer Necessity Matrix

**当前源码事实**：Query生产代码未改。以下按静态Product、全部直接消费者审计；`Derived`指后续表示可以无损推导，不能在当前schema中直接删字段。`Optional`须有显式产品能力/consumer；不能因未来可能需要就保持全量展开数组。

| 字段/语义 | 直接消费者与实际作用 | Leaf required | Coarse required / 分类 | 后续决策约束 |
| --- | --- | --- | --- | --- |
| header/version/recipe、queryContentHash | [QuerySection](../../engine/src/assets/geometry-product/GeometryQueryProduct.ts)、descriptor/admission、Worker resident receipt：结构/整内容身份，先于页上传 | 必需 | 必需 | 将来root认证chunk目录、chunk各验hash；不能只验证geometry hash |
| asset范围、source triangle/count、cluster flags | QuerySection完整覆盖、leaf primitive bijection、Cut coverage-critical判定 | 必需 | 必需；leaf/approximate等可Derived | 保留原primitive身份域，不把coarse identity误当leaf ID |
| page/group/local meshlet、triangle count、format | [ResidentAttributes](../../engine/src/assets/geometry-product/GeometryProductResidentAttributes.ts)与页header/count交叉校验；[Directory](../../engine/src/gpu/GeometryQueryDirectory.ts)生成GPU地址 | 必需 | 必需语义；部分Derived | page association和format必须可重建且联合校验，关GI也不能删除Query依赖 |
| material domain/slot | ResidentAttributes校验meshlet material；Directory保留记录，query source/native coverage消费实际材质绑定 | 必需语义 | 必需语义；可用表/Derived | 将来拆concrete material identity不等于删material binding/domain正确性 |
| bbox/error/lod | QuerySection数值/图检查、[Cut](../../engine/src/gpu/GeometryQueryCut.ts)需求与误差选择、resident bounds/lod交叉检查 | bounds必需；error0/lod0可Derived | 必需；误差不是exact coverage证明 | coarse自身bbox未必含后代；当前Cut会继续下钻，不能错误提前剪枝 |
| source primitive map | QuerySection leaf bijection与身份检查；Directory复制所选map，[SCGI](../../engine/src/shaders/scgi_query_geometry.ts)恢复source hit identity | 每tri必需 | identity必需；连续base+local可Derived，例外显式 | 不能将所有coarse map标Debug后删除，也不必永远逐tri展开 |
| source vertex map起点/长度与值 | ResidentAttributes核每meshlet范围长度；QuerySection核leaf非invalid和源对应、content hash覆盖值；当前Directory不上传此map | Exact对应必需 | 当前coarse invalid可Derived；保留非默认例外 | 没有当前GPU deformation reader；值不等于GPU常驻刚需。不能因此抹掉Exact源对应 |
| refine children / fine group、incoming cohort | QuerySection DAG/reachability/refinement检查；Cut parents/cohort/ancestor closure；resident refineGroup交叉检查 | leaf无children | 关系必需；group→range可Derived | 多父共享DAG不能变树，同group每meshlet关系不能擅自合并为单child |
| roots / minimum cut / minimum pages | QuerySection完整覆盖与minimum精确性、Cut和工作集page准入 | leaf分类与覆盖语义必需 | 根与page coverage必需；列表可Derived/紧凑索引 | 不把新图索引变成另一份无界常驻全量leaf数组 |
| topology / deformation revision | [WorkingSet](../../engine/src/gpu/GeometryQueryWorkingSet.ts)的静态query合同，目前非零不受支持 | 当前静态0 | Derived constant；非零为Optional能力 | 不为未实现deformation保存每帧映射；未来单独定义consumer/失效合同 |
| cut primitive prefix、physical bank/offset/generation | Directory由cut/retained locations派生；SCGI地址恢复，受binding limit分段 | Derived runtime | Derived runtime | 非Cook永久数据。+60/+64覆盖为原cluster ID/primitive prefix，不是第二份GPU refinement图 |
| triangle corners、position/UV/normal/tangent/color | [SCGI geometry](../../engine/src/shaders/scgi_query_geometry.ts)与[scene](../../engine/src/shaders/scgi_query_scene.ts)通过共享raster page decoder做表面重建/coverage | 几何页必需 | 实际cut几何页必需 | 没有独立Query corner数组；不能为省Query改变corner order或属性合同 |
| 源名称、可视化标签、未来picking辅助 | 当前无生产picking/deformation owner依赖这些Query列 | Optional / Debug only | Optional / Debug only | 另存显式debug/source metadata；不能虚构未来reader阻止DCE |

当前确切字节仍为`160 + 32*assets + 80*clusters + 4*(children + roots + minimum + minimumPages + primitiveMap + vertexMap)`。全量Query位于`openOegPack` metadata prefix；metadata提取query slice、provider slice、admission descriptor snapshot与完整SHA，以及Cut的typed数组/parents/Set/Map都会产生CPU字节/对象成本。它们跨阶段/所有权的生命周期不同，不能直接说所有slice永久同时驻留；但首屏尚不能只取small root。本轮只建立基线，不删除认证或mutable snapshot来“优化”峰值。

**设计建议**：保留small graph + paged query/details目标；source identity、leaf bijection、coarse例外和DAG闭包为硬条件。primitive/vertex coarse默认编码、children group range与SoA只在P1-3重新冻结表示和联合验证后切换；没有新格式、删除map或宣称已减少Query bytes。

### 16.3 独立检查、真实GPU与原失败

- Native新鲜构建到`.codex-temp/p0-2-native/eengine-asset-cooker.exe`并记录`source.json`，默认`.local/bin`未覆盖；沿用固定Nyx/cgltf、meshoptimizer、Zstd与原编译选项。既有C-as-C++、unused、strerror警告保留。
- `npm run typecheck --prefix engine`与新鲜`npm run build:test --prefix engine`成功。最终CPU批次42/42：新增[offline语义](../../engine/tests/contract/offline-cook-semantics.test.mjs)、[Query必要性](../../engine/tests/contract/geometry-query-necessity.test.mjs)，及既有QuerySection、QueryCut、Image Product、Appearance graph检查；另Accounting/Range/publisher 8/8，通过同一新Native运行，无skip。最后补充fixture修正的重跑日志为`.codex-temp/p0-2-contracts-final-rerun.log`；包闭包/恢复记录为`p0-2-package-contracts.log`。
- 输入检查实际运行普通Offline、range、Native两个scene/unused mesh/node/默认material；KTX extension-only和valid fallback均选择实际KTX并核encoded SHA/index/semantic，WebP使用真正lossless图且PNG fallback合法；unsupported BMP与非法优先source明确拒绝。KTX使用现有32² UASTC alpha fixture真实解码；provided mip A按独立`64/192/123`检查。补充EXT实例fixture确认helper、Native与普通Offline明确拒绝而非漏实例，同一文件5/5重跑通过（`p0-2-instancing-rejection.log`）。固定质量`--fixed`仅证明语义接线，不冒称完成High search资格。
- Query手写三cluster独立DAG包含两个不同coarse identity、共享一个exact leaf、invalid coarse vertices；核leaf双射、hash mutation/sentinel/cycle拒绝。一个coarse自身bbox在需求域外而共享后代在域内，Cut仍发现后代，且只输出一次。既有Cut的正确分支保留，没有虚构一次生产“修复”。
- [semantic-fixtures](../../engine/tools/extreme-web-asset/semantic-fixtures.mjs)可重生成8² native AVIF，独立固定avifdec核A0/255；两次目录identity均为`94f6f21424ae718aedbee87101dfab9b7084964131f5c304decd1d8694a5c24f`，encoded SHA为`01be62891b4e452222e731288e34733f9baf29d864c317579bc20ac2417cf2c8`。
- `node tools/gpu-oracle.mjs offline-material-alpha --json`在新鲜test build上串行通过；[真实oracle](../../engine/tests/oracle/offline-material-alpha-gpu.mjs)使用共享Worker→完整Spark BC7 RGBA→TextureResidency→真实Standard native material evaluation，不用替代kernel或exact coverage plane。NVIDIA Turing / Chrome156，GPU/scoped errors、device loss均空；Web A0/128/255对应decoded codepoint0/129/255、specularWeight0/0.25294119119644165/0.5，Native AVIF A0/255对应0/0.5。retain/release后credit归零。最终`.codex-temp/p0-2-material-alpha-gpu-current.json`保存源码/build/oracle指纹；host有一次资源403控制台行，不是GPU错误，不将日志表述为全无诊断。
- 收尾：本轮涉及的18个MJS文件语法检查与`git diff --check`通过；8份相关文档的320个verifies路径、203个本地链接/锚点全部有效。设计当前事实、两个domain页与同一来源账本同步，没有新增平行设计/状态文档。

原失败保留并分类：初版fixture修改frozen descriptor、CPU evaluator用了错误context，以及stale语义拒绝测试意外先准备另一张cold albedo，均只修fixture，不放宽production immutability/Worker/语义检查。曾把读取`.test-dist`的测试与重建并行，导致缺失模块；改为等待新鲜构建完成后测试，保留旧log。首个GPU oracle在A128上以CPU F64比较恰好落边界的GPU F32，误差为一个UNORM8 codepoint加归一化舍入；原`p0-2-material-alpha-gpu.json`保留，改成独立codepoint差≤1及精确F32重建，端点仍0 codepoint，未增加画质预算。最终通过不追改原失败。

### 16.4 Cost Card、architecture review与停止边界

| 改动 | Disk/CDN与Network | CPU / RAM临时 | GPU upload / VRAM | Stable GPU / Complexity / Quality | ideal / expected / worst |
| --- | --- | --- | --- | --- | --- |
| 保留linear A | AVIF多出实际live A信息，量依图片；未全场测量，不报压缩收益 | canonical既有4B/texel；评价增加1KiB A histogram，离线增加A统计 | 原data-rgb已为16B/4×4 BC7，最终block/upload大小不变；完整RGBA kernel替代RGB分支，冷编码成本需后续比较 | 同一采样/BC7 decoder，无新增frame dispatch/资源owner；High保留，非普通alpha bit-exact | constant A开销小；常见live A正确；高熵A网络/冷编码成本增加，不能以旧错误255为正确性基线 |
| coverage closure | 移除与coverage无关的exact请求；节省至多原该任务R8各mip之和，完整场景未计收益 | publication/offline有限图遍历，无逐帧扫描；旧source失配要求recook | 无关exact plane不再分配/上传；真正coverage保持原resident合同 | 稳定帧新增ALU/sample/dispatch为0；复用现有graph selector | 无误请求时0；MASK+specular常见可省R8；共享任务/不同usage可能让节省不成立，不能与dedup直接相加 |
| 共享source/KTX冷导入 | 选正确source可能比错误fallback大或小；KTX输入不是新的发布codec | 复用完整decoder，RGBA输出`4*Σ mip(w*h)`；WASM与native heap维持原准入，Node总RSS未测 | 最终产品/驻留ABI不变；保留作者mip，可能增加此前遗漏的合法层 | 无新frame路径；既有解码器依赖/许可，cold工作 | 单层0额外mip；部分chain保留作者层；最大合法输入仍受96MiB native准入，不保证总RSS=96MiB |
| scene域/默认材质 | 删除未选域几何/实例；默认`{}`及index有界增加；shared mesh仅Cook一次 | 额外可达bitset约nodes+meshes字节及迭代stack；少解码无关mesh | 正确域自然减少不必要上传；本轮无全场量化 | 相同主链/页ABI，未加Runtime实体或实例产品 | 单scene无冗余时近0；多scene避免错误额外域；选定scene很大仍可能全量Canonical峰值 |
| Query基线 | 0变化 | 测试/审计成本，production新增0 | 0变化 | 没有删验证、map、page或SCGI分支 | 0/0/0运行成本收益；P1-3另立编码Cost Card |

Architecture review：producer→semantic→recipe→image target→transcoder→真实材质消费闭合；覆盖请求有唯一图语义，source选择有共享函数。Loader没有长期GPU资源，现有TextureResidency/VT/ScenePublication仍唯一owner；未增加submit、稳定帧扫描、第二套Runtime、CAS/新codec或格式bridge。Query必要性矩阵不等于字段已删除；实例显式拒绝不等于实例能力实现。

没有全场Zorah/Venice/Dungeon recook、整Renderer画面/组合生命周期/跨codec性能或High全资产重新资格；既有Dungeon包身份失败仍按§15保存。本轮结果仅提升上述小输入语义与真实材质消费证据，不授予完整画质/部署/性能adoption。**P0-2完成，停在P1-1之前。**

<a id="p1-results"></a>
## 17. P1-1～P1-3实施结果（2026-11-01）

### 17.1 当前源码事实与原子切换

P1-1 将 `offline-asset-catalog.mjs` 作为两条离线入口的唯一成员与实例解释 owner；Native `GltfImporter.cpp` 负责选定 scene 可达域、普通共享 mesh、`EXT_mesh_gpu_instancing` 的 TRS accessor、父矩阵组合和 source mapping。BYTE/SHORT normalized quaternion、sparse/stride/meshopt view、负/零/非均匀 scale、shear carrier 和有界 placement/source spans 已进入同一 Catalog。自定义 instance columns 显式拒绝，未把“支持 WebCook”写成 Native 能力。primitive action 以 `(mesh, primitive)` 显式绑定，不依赖 node/loop 顺序；严格 Runtime scene manifest 不携带 `sourceNode/sourceMesh/material`，这些溯源字段写入独立 `source-map.json`。

P1-2 增加 `AssetCompilerStore`：canonical JSON → ActionKey → immutable SHA-256 blob → receipt，含原子临时文件、fsync、跨进程 PID lock、死 owner 二次确认、损坏 blob/receipt fail-closed、取消/失败工作目录保留和 materialize 校验。Canonical Primitive import action 与 LOD/Product action 分离；raw glTF、external glTF 和 meshopt 输入在解码后的 canonical blob 汇合，后续 LOD action 可复用。`MaterialUsage.ts` 使用现有 Appearance graph，记录 readMask、transfer、normal/coverage、UV/sampler/transform 和 Geometry attribute emission mask；Optimization Remarks 会说明 retained/eliminated attribute 与 prototype reuse。Image canonical decode/mip 两阶段和 Extreme quality evaluation 已接到同一 CAS owner，旧 `search-cache.mjs` 与 `offline-scene-semantics.mjs` production 路径删除。

Canonical Primitive 中间格式为 `OECAN001`，保存完整作者属性与原LOD兼容状态；Usage只控制最终stream发射，未从简化输入中删除属性。Native import与LOD action当前以完整cooker binary作工具指纹，正确性偏保守：仅改writer也可能使import/LOD失效，不宣称已实现每个内核独立的最细增量粒度。不同PNG压缩/不同imageIndex在canonical RGBA内容汇合，transfer、exact/provided mip需求与filter工具变化仍分别进入消费者key；正式Image/Material Product身份优化属于P1-4。

P1-3 一次性切换 Geometry/Product/Query/transport：OEGPACK5、Geometry Product schema4/binary4/profile5、Query4、WebCook ABI8/protocol2、page artifact2。Query root 是 128B header + group/cluster/page tables，correspondence 按独立 Query page 保存；sequence/base、coarse invalid constant 和显式 raw exceptions 均经验证，leaf primitive bijection 与 source vertex correspondence 保留。Geometry 与 Query block 具有独立 BlobID/CRC/decoded extent，物理布局为 `[G][Q]` pair；effective prefix 取真实使用长度。ProductID 对语义表和 Query root 求 hash，与包含 offset/codec 的 packContentHash 分离，因此 re-pack 不触发 Geometry recook。`GeometryQueryDirectory`、resident validation、scheduler、Worker preparation、spill/replay、Virtual Geometry CPU Query ledger、主视图/VSM/SCGI consumer 均使用 Query4；旧 OEGPACK4/Query3 reader、旧 QuerySection production owner 和旧测试表示已删除/迁移，不保 adapter。

### 17.2 Cost Cards

| 单元 | Disk/CDN 与 Network | CPU/RAM | GPU upload/VRAM 与稳定帧 | Quality / 风险 | 结果 |
| --- | --- | --- | --- | --- | --- |
| Catalog + primitive actions | source bytes 不因 Catalog 增加；每个 action receipt/blob 有 metadata ADD；canonical/LOD hit 可避免重复后续 Cook | 每任务读取被引用 spans；Native 默认 2GiB process commit 上限；Canonical blob 在 CAS 中复用 | 0 upload/VRAM/稳定帧变化 | Exact source mapping、TRS 和 rejection 更严格；单个超大 primitive 仍须在有界任务内可处理 | Adopt，未做全场 recook |
| local CAS + Usage IR | 同内容 blobs 跨 action/scene 共享；receipt、lock、CAS index 是发布外 build overhead | SHA/IO、并发 lock 和失败 work retention；没有 daemon/remote service | 0 Runtime GPU ADD | Action identity 若漏依赖会错误命中，工具/recipe/source spans 均入 key | Adopt，本地并发/损坏/取消测试通过 |
| Query4 + G/Q transport | 旧 full Query prefix 改为 root + paged payload；G/Q pair 可一次 Range；有效 prefix 去除 geometry tail padding | startup root + CSR + resident Query page 受 device 共享64MiB ledger；读取预算按真实 G/Q/derived bytes；Query decode cold-only | Geometry upload 只计有效 prefix；Query 不新增 GPU dispatch/submit/稳定帧工作 | Exact map/leaf identity/角点/coverage-critical 下钻保留；容量不足明确失败 | Adopt，GPU main/shadow/query 与 Worker/spill checks 通过 |
| Product identity split | re-pack 改 physical package hash，不改语义 ProductID；directory/CRC/Blob locator 有小额 ADD | metadata table/block directory 一次校验；custom Range 不下载整包 | 0 stable frame ADD | Product semantic hash 与 package locator 分离，旧包必须 recook | Adopt，repack contract 通过 |

这些是结构成本与可测结果，不是“包体积已降低”的全场 claim。当前 Geometry codec 仍是既有 raw/Zstd；没有在 P1 引入 meshoptimizer arithmetic、DGF、UASTC/BC transport 或 Compact 量化。

### 17.3 验证结果

- 新鲜 Native cooker、portable/pthread WASM、Zstd module、TypeScript typecheck、`build:test`和production `npm run build --prefix engine`均通过；Native output 位于 ignored `.codex-temp/p1-native/eengine-asset-cooker.exe`，未覆盖默认 `.local/bin`。最终test build的source SHA为`5a80d0b665b08bd6f5e6e1a769f4363beb024d8bebf6a63bff9bdedd0fb3a9f5`，output SHA为`6115baa5bf03f760ed4cf3d964ef081d368046826d74eb6425107b4751b70f6f`；提交前再次核对receipt而非跳过stale检查。
- 集中 CPU/contract 批次记录为 **184 passed, 0 failed, 0 cancelled, 0 skipped**（`.codex-temp/p1-targeted-final.log`），覆盖 Catalog 实例/稀疏/stride/meshopt/source snapshot、CAS 进程并发/死 owner/损坏/取消、Material Usage、OEGPACK5/Query4、repack、Range、worker G/Q transfer、protocol2、spill/replay、scheduler、Scene mapper 和旧表示迁移。收尾owner检查43/43，新增/受影响图像canonical、Catalog、CAS和离线语义检查17/17，custom graph Usage与WASM source/artifact检查11/11通过；这些批次有重复覆盖，不相加冒称独立用例总数。custom graph独立期望确认仅G与UV1存活，dead UV0/vertexColor及未用Standard texture不进入Usage。
- Native/Web geometry differential corpus 选定的 5 项通过；Query necessity 的 DAG/cohort、coarse bounds、shared leaf、u32 identity、partial invalid exceptions 通过。OEGPACK5 测试确认 root-only open、单页 G/Q Range、批量相邻 pair coalesce、header/block/query corruption fail closed。
- 真实 WebGPU `scgi-query-cut` 通过：GPU domain demand、exact spatial cut、far page 缺失、delayed feedback、abort/retry、old cut surviving page retirement、negative nonuniform transform 和 empty-domain unknown 均通过。
- 真实 WebGPU `geometry-budgeted-residency` 通过：Query page snapshot、resident/retiring bank lifecycle、VSM/main shared residency、shadow coarse coverage、missing-page feedback、pressure eviction、abort/device-loss boundary 和 source query hit work 均通过。测试曾因 fixture 仍使用旧 mip/page index 和 Shadow WorkSet key 失败，已修正 fixture/准备调用；原日志保留在 `.codex-temp/p1-geometry-budgeted-gpu-first.json`、`...second.json`、`...final.json`，不将初始失败追认为成功。
- Browser `model-content-browser`在新鲜build上通过（`.codex-temp/p1-model-content-browser-current.json`）：真实Worker/WASM+OPFS，2个worker创建/退出对应，store peak436B，最终bytes/owner均0。先前stale build被harness拒绝的日志保留，不追认为生产失败或成功。
- 新增可重生成的[Native输入fixture](../../engine/tests/helpers/generate-offline-compiler-gpu.mjs)和[offline-compiler GPU oracle](../../engine/tests/oracle/offline-compiler-gpu.mjs)。真实Native Catalog/CAS/OEGPACK5→HTTP Range→Dedicated Worker→loadProductModel→ModelAsset→ScenePublication→Renderer main/VSM→Query闭包通过（`.codex-temp/p1-native-runtime-gpu-second.json`）：两primitive不同concrete color，EXT两实例+普通共享node最终6个primitive placements、1个prototype/admission，main/VSM各6份work；Query单primitive/单page，卸载时旧Query lease仍有效。fixture pack1137B，3次Range共1137B，仅证明小输入完整接线。首次host只回200被production严格206拒绝；修复oracle server的single-Range/416和有界文件流，原`...first.json`保留，未放宽production检查。
- 上述真实浏览器检查使用NVIDIA Turing / Chrome156，GPU/scoped errors、device loss均空。host有403资源控制台行与Windows powerPreference warning，取消时存在预期blob请求中止，不表述为“全部日志无诊断”。正式全Renderer、Zorah/Venice/Dungeon全量recook、High全资产画质、P2 codec benchmark和同条件P50/P95未运行；这些不属于本单元出口。
- 提交前重新构建Native并核binary receipt，OEGPACK5四项格式/Range/损坏/repack检查全部通过；15份变更文档的352个verifies路径与224个本地链接/锚点有效，MJS语法和`git diff --check`通过。未运行整仓全量测试、distribution consumer打包验证或独立upstream reference harness；既有目标构建与直接consumer/GPU证据不外推这些范围。

### 17.4 架构复核与停止边界

Producer→Catalog/Canonical→Action/CAS→OEGPACK5/Query4→Provider/Worker→Resident/QueryDirectory→ScenePublication/SCGI 的直接闭包已接通。没有增加 OfflineWorld、AssetRuntimeManager、第二 Renderer、旧 ABI adapter、每帧解压、私有 submit 或 GPU→CPU→GPU work control。Runtime Product owner 仍是 ModelAsset/ModelInstance/InstanceSet/RenderSource/ScenePublication/GpuModelResidency/VirtualGeometry；Offline 只生成这些 owner 可消费的产品。

以上为提交`891fb4c0`时的停止边界。用户随后授权连续完成P1-4～P1-7，禁止直接用Zorah构建，验证优先小型独立输入，必要时使用仓库其他完整模型；后续结果独立记录在§18。P2 codec仍未授权实施。

<a id="p1-release-results"></a>
## 18. P1-4～P1-7：统一产品与发布闭合（2026-11-02）

### 18.1 已启动范围、合同与成本预算

**状态：实现与集中验证已完成；本次停止在P2之前。正式画质/稳态性能资格仍单列，不由本段授予。** 基线`891fb4c0`。只使用仓库`.agents/skills/eengine-code-style`、`webgpu`，不使用子agent。完整Zorah构建目标在本次授权中替换为独立组合输入及仓库非Zorah完整模型；不得将未构建Zorah记作失败或伪造全场规模通过。

| 单元 | 当前实现owner与合同 | Disk / Network | CPU / RAM | GPU / 稳定帧 / Quality | I / E / W与风险 |
| --- | --- | --- | --- | --- | --- |
| P1-4 Image5 | `ImageTextureProduct/Cook/Payload/Source`；item只含BlobID/codec/域，传输位置在source绑定；constant/raw/Zstd exact，R→BC4、RG→BC5，逻辑通道在材质编译时映射 | 常量无payload；独立帧压缩不盈利选raw；Image目录8MiB/65536 items有界；活跃目录/索引/locator引用按12×encoded、合计64MiB在读前准入，末引用退休；不能称全目录零成本 | 复用现有4MiB Zstd WASM，exact单owner≤512²B；原bitmap/credit/High闭包保留 | 无新每帧解码/submit；常量和remap在native graph编译，原normalXY/moment、mip、VT规则保留 | 全常量删除/普通有界节省/高熵raw；High必须实际评价，fixed保持false |
| P1-4 Material | `MaterialProduct`：Definition、F32 bit参数、texture/sampler/transform intern及独立实例；沿用Appearance IR | 重复结构/参数/绑定共享，JSON索引自身有ADD；小输入可能比原glTF JSON更大 | 冷解析与既有native编译；Standard可变数值保持Standard owner，custom保留原图 | 0新shader VM、frame dispatch；同一参数与Application identity不合并 | 高结构复用/普通/全异质；参数和源采样语义遗漏会导致错误，独立图数值验证 |
| P1-5 Scene/Instance | `InstanceProduct` default/constant/dense SoA、完整矩阵exceptions、稳定source ID；`loadAssetRelease` cell→既有ModelAsset/InstanceSet | identity/default约128+4N；普通TRS约40N+ID/flags；例外68N+headers，最差可能比64B矩阵大 | block≤4096行/512KiB；cell按需、Model字典先完整；Geometry metadata合计64MiB预准入，原型随末lease退休 | GPU矩阵stride不改；N×P publication不声称消失；主/VSM/query仍同owner | 多default/普通/全shear；F32逐位不等即exception，不用epsilon |
| P1-6 Planner | `asset-package-planner`统一immutable blobs→稳定affinity桶/有界shards→SHA locator pages→root | 全局同blob只存一次；G/Q及RGB/exact邻近；无padding；增加locator/小shard税 | 流式copy/hash，local发布/GC互斥；Runtime≤4并发/合计64MiB encoded在途，locator按4×encoded收费合计8MiB，root≤128KiB | 既有Worker/credit/Range与residency，0新稳定帧工作 | 高重复/普通/无重复；bootstrap/stream×16个affinity桶内插入可能重写本桶shard，不宣称严格O(1)更新 |

采用的压缩算法仍是既有完整Zstd1.5.7，未增加P2 codec。Native exact encoder直接使用Node24.1.0内置Zstd1.5.7；固定level9/windowLog19/checksum，candidate bytes小于raw才采用。Runtime复用`GeometryZstdDecoder.c`的完整上游frame parser/DCtx/熵/LZ/checksum与固定4MiB WASM，保留单frame/no-dictionary/known-size/window/checksum和trailing拒绝。此为已用依赖的消费者扩展，不声称自写Zstd或GPU解压。

复核固定外部源码：Zstd `f8745da6ff1ad1e7bab384bd1f9d742439278e99`、BSD-3-Clause、`lib/decompress/zstd_decompress.c::ZSTD_getFrameHeader/ZSTD_findFrameCompressedSize/ZSTD_decompressDCtx`；glTF-Transform `8e2a94a2616d293c4b503d0fb6a4b42e6ec7c62f`、MIT、`list-texture-channels.ts`只作通道语义Reference，没有搬入其框架或默认量化。Bazel/O3DE/Cesium继续只借身份/阶段/空间目录思想；native graph/typed产品、F32 exception、locator/发布glue为Local。来源采用边界仍维护同一`docs/porting/renderer.md`账本。

### 18.2 验证中的原失败与修复

- 第一轮真实Release GPU暴露logical/data-rgba与physical/scalar-r混用，已修正为逻辑semantic与channelMap；随后的receipt错位来自把release locator整对象spread进Image item，locator的BlobID覆盖item ordinal。`bindImagePayloads`现在只快照uri/offset/objectBytes；保留完整receipt身份比较，并让失败批次传播原decoder/range原因，不被兄弟AbortError覆盖。
- GPU第六轮小输入通过，日志`.codex-temp/p147-release-gpu-sixth.json`：6 placements、2cells、2models，main/VSM各6work、exact5461B逐字节相等、query lease在卸载后有效、迟到activation拒绝、重载成功。该结果不直接当最终源码证明；随后owner/Standard及预算收尾由最终新鲜build的GPU结果复核。
- 既有常量纹理测试假定必分配、旧schema4内联位置、mock Worker version4均已迁移。页面/驻留测试改成实际非constant输入来保留IO/生命周期语义；常量删除另有独立零payload检查，未放宽原必要断言。当时owner集中46/46通过，图像批次31/32时最后失败为test pack重复同hash导致无意义间隙，已按Blob唯一写入迁移；最终88项联合批次已覆盖并通过。
- High搜索第一次被历史GPU锁阻塞：2026-10-21记录PID45264不存在，原owner目录移入ignored`.codex-temp/offline-gpu-lock-retired-20261102`保留，未抢占活跃任务。后续第一次实际评价发现host未调用transcoder.prepare，已补齐真实owner准备；另一次被stale build合法拒绝。最终High只在新鲜build上串行重跑，不追认这些初始失败。


### 18.3 最终集中验证与必要语义

- 新鲜`build:test`以当前完整src生成，未在High评价/Worker读取期间重建。产品与图像28项、Model/共享owner/Query预算46项、严格Release Range独立检查通过；最终联合批次与生产构建结果见本节末。所有失败原日志保留于ignored`.codex-temp/p147-*`，不是待修复实现被改写成通过。
- 旧`geometry-product-admission`14项初次全部阻断于schema3/padded页flags；原失败与超时保留。fixture迁到独立Query4 triangle、有效176B页、完整queryBytes与真实decoded page SHA，未改生产validator或放宽断言。原activation/rollback/cancel/recovery/跨device预算语义14/14通过。
- `asset-release-sharing`真实GPU：2个concrete-material Model、6个placement共享**1次**Geometry Product admission；source稳定ID为0..5。独立CPU补首provider退出后仍为sibling保留Range source、各reader fence、metadata冲突拒绝与device teardown。
- `asset-release` fixed与完整High搜索的发布结果分别经真实HTTP Range→原Worker→Material/Image5→Renderer。High保留每个resident图像20候选，3个typed Image Product完成整套搜索，最终root `qualityEvaluated=true`；main/VSM各6work，exact5461B逐字节相同，query lease卸载后有效、迟到activation拒绝、重载成功。High实际运行记录`p147-high-search-third.log`与`p147-high-release-gpu.json`；该资格只适用于这份小型完整源/profile，不外推Dungeon。
- `asset-release-vt-scgi`完整256²组合源：3个typed图像、6 placements、2cells，main/VSM各6work，exact87381B逐字节相同，VT有实际resident tail/page，SCGI持有原生产query truth（queryBytes558892/1 arena），卸载/query lease/迟到/reload通过。原第一次等待首帧窗口不足，日志`p147-vt-scgi-first.json`保留；改为45秒有界冷准备deadline，未缩场或关闭SCGI，`p147-vt-scgi-second.json`通过。VT allocated约210.31MB、resident51840B；这是现有format banks/tail预算，不能把小纹理的运输节省称为相同比例VRAM节省。
- 完整Dungeon：源7,990,584B、文件SHA `cac0fc8c16d107e7ac4e69efde89c2cb6ef4bc66c34456a4dd0923218e5aafb1`，798 meshes/primitives/placements、72137源tri、25图像全部Cook。初次全量图像编码后，最新产品通过`--publish-only --fixed --vt`复用receipt重新组装；source.sha256已修正为全源文件hash，Catalog metadata hash不再冒充源文件hash。
- Dungeon全部798 Geometry Product、1611页由固定WASM解压、ResidentAttributes与Query validation验证；72137 source leaf primitive双射、798 stable placement全覆盖。真实GPU `asset-release-dungeon`完整加载798 Model/placement、25材质，4帧主/VSM/VT接线并卸载通过，cold约14911ms；这是该次本机loopback观察，不是同条件P50/P95或所有高分辨率mip都已驻留。加载时Release metadata读取3476次/4,029,662B，另有Worker G/Q与Image请求；**不能把它当全链总HTTP流量**。Geometry metadata收费7,228,416B，locator收费6,853,712B。VT allocated58,917,348B、resident601,344B，image scratch165120B；未测driver RSS/真实VRAM峰值。
- `verify-offline-scene`验证完整新Release（含每个Native G/Q块、Source leaf、所有cell与exact decoded长度）；publisher只复制认证shard/locator/root。真实两个相同来源Release离线composition保留12个唯一placement、共享1个Geometry Product，4个独立材质实例，发布后再验证通过；复用同一Planner，没有第二套Runtime或manifest桥。Dungeon playground composer、共享示例loader、Cornell发布验证与Image5诊断消费者随新合同迁移。

### 18.4 最终物理计量与当前代价

Dungeon最终ReleaseID `02cc7fcc7eeeb0e02f307aeb87c8215822b02711ce210844a1e676d4efcd7e1f`。共5942个唯一Blob、32个shard、256个locator与root，共289个发布对象；source/encoder候选/QA/native pack不计发布体积。

| 互斥分类 | 实测bytes |
| --- | ---: |
| Geometry（page+hierarchy） | 2,604,930 |
| Query（唯一graph+payload） | 445,447 |
| Image（encoded+directory） | 7,536,840 |
| Material | 34,208 |
| Instance | 157,696 |
| Metadata（locator/model/cell/Native目录等） | 2,922,510 |
| Packaging（Native prefix内header/alignment） | 286,768 |
| **TOTAL** | **13,988,399** |

这是7.99MB源经完整LOD/Query/Texture运行产品后的13.99MB发布闭包，**没有证明比源文件更小，也没有与同条件旧发布闭包比较出整体压缩倍率**。初次510 shard调整为稳定16桶后32 shard，最终locator JSON、每primitive Native prefix和多Model仍有明显税；P2需要独立比较二进制目录、metadata聚合、请求合并与codec，不将其隐藏为payload。

嵌套逻辑计数：leaf72137tri/3,317,792B decoded payload，parent52680tri/2,384,032B；leaf POSITION1,754,280B、NORMAL584760B、UV0584760B，TANGENT/UV1/COLOR为0。Query按每Product引用汇总decoded1,386,768B/encoded680265B，其中leaf primitive map288536B、leaf vertex map584744B，parent map物理列0；这些逻辑引用计数与互斥TOTAL允许不同，不能再次加总。25材质只需2个Definition、25参数块、24 binding表、1 sampler、1 transform。CAS logical12,821,624B，物理唯一Blob12,228,852B，实际去重592772B；仍不等于构建CAS全盘占用。Optimization Remarks共1621条，包含真实属性保留/DCE、通道目标/常量、Query与发布原因。

### 18.5 Clean cut与后续停止边界

稳定合同详见[Asset Release V1](../specs/offline-asset-release-v2.md)。普通发布只支持Release root；`scene.oescene/scene.materials.json`是compiler中间结果，低级几何检查仍可读取，但旧内联Image位置与发布reader删除。Image5/Material/Scene/Instance/Release重Cook即可，不保永久schema adapter。原GPU矩阵、VG/VT/SCGI/native shading算法及Spark许可边界不变。

当前列式Instance从exact world matrix选择TRS，没有新增独立carrier/custom列；custom无consumer仍拒绝。没有外存LOD或无上限巨型primitive承诺，没有remote CAS服务/全局CAS自动GC，没有GPU每帧解压、direct BC/XUASTC/XUBC7生产codec或Compact量化。小输入/完整Dungeon与原始Zorah论文体量不混同。本轮未运行Zorah、未部署、未运行最终正式画质/同条件稳态性能矩阵，接下来是P2评测选择，未经继续授权不实施。


收口补充：静态asset插件统一枚举认证Release并显式输出release.json；Bistro dev route允许.oepack，Dungeon真实源路径统一为`examples/assets/three/rendering-lab/dungeon_warkarma.glb`。Playground从完整Dungeon Release与44个新增placement的本地产物组成同一新Release；未向外部部署。此前静态build遗漏旧枚举consumer和缺源路径的失败保留。最后的Image合计64MiB读前预准入与末引用清账不新增GPU工作；source.close共享同一完成promise，退休错误保留到显式close，不能后台吞掉。默认CAS路径按工具位置固定仓库根，避免从examples目录启动时意外分裂成第二个cache；显式cas路径仍受支持。


### 18.6 最终收口检查

最终引擎source test-build SHA `4dd58a62db743f601b0e9386e709b7006f858fabd588b27da99c84aca92781c8`，输出SHA `e952666ef9ed7559747dff416bfedd688f3686a726206ac0b9fcc22a7f983a02`。108项直接相关引擎检查集中通过（`p147-tests-closed.log`）；覆盖所有新产品/Range/计量、Image/VT、Material Usage、source canonical/CAS、Native Catalog与Range、Model共享/替换/取消/失败fence/设备退休。8项示例检查通过。`engine build:test`、生产`engine build`、Dungeon类型检查/静态build、Bistro/Cornell/room相关类型检查、全部修改MJS语法、文档直接链接/源码引用和`git diff --check`通过；保留Vite既有Node WASM wrapper externalization与chunk size提示，不将其当GPU错误。

额外源语义检查暴露并修复：RGB data的A曾可能先被常量255折叠，绕过错误产品拒绝。Image Cook默认RGB mask为7，显式live A要求RGBA；图编译在constant folding之前标记不可用逻辑通道，仅真正活跃的读取拒绝，dead读仍可DCE。新specular源/Standard图、KTX/Basis/WebP、普通/Range/Native场景/default binding语义检查全部通过；未降低质量容差。最后日志的Cook总wallMs也包含产品组装/校验/计量，避免只报Geometry/Image producer阶段耗时。

最终扩展GPU组合源覆盖四种用途：color、normal XY、specular A→scalar/BC4、clearcoat R与roughness G→RG/BC5。第一版用metallic/roughness作为RG fixture时实际Usage保留RGB：可变occlusion strength使ORM.R仍是潜在consumer；原`p147-high-four-gpu.json`的缺少RG断言失败保留，未把R强行删除或放宽断言。改为真实共同读取R/G的clearcoat输入后，完整4×20 High候选通过（`p147-high-four-final.log`），实际新Loader/原Worker/Renderer的`p147-high-four-gpu-final.json`通过且qualityEvaluated=true；该输入新增coat只是扩大验证范围，不改变生产算法。随后完整256² VT四用途输入与主/VSM/SCGI、exact87381B、query lease、迟到activation、重载/close计量全部通过（`p147-vt-four-gpu-final.json`），保留fixed未评价标记。

最终完整Dungeon GPU同一source build通过（`p147-dungeon-gpu-closed.json`），cold观察17620.5ms；与前次14911/13213ms的环境/并发状态不同，不据此比较优化收益。Image metadata收费1,939,284B；四用途小源为133680B，close后清零。Dungeon最终物理计量仍13,988,399B、1621条Remarks，Source leaf72137与全部1611页/798 placement校验不变。新生成的Release/shards/locators仅保留本地，已按既有资产策略加入ignore，不提交大型Cook产物；原始输入与旧成功资产快照未覆盖。

以上关闭P1-4/P1-5/P1-6/P1-7，下一边界是P2。当前没有已知实现失败留给后续集成；正式全Renderer画质、同条件P50/P95、真实网络trace/driver峰值、Zorah与P2 codec/Compact均未执行，也不由本节冒称通过。

<a id="p2-results"></a>
## 19. P2-1～P2-3：Exact transport与发布布局

本轮源码基线为`55be5fbe4a1a2519013475403319f8768bb0fbf0`，用户授权三个单元连续实施后集中测试，明确不使用Zorah；没有Compact、部署或新Renderer授权。三个单元已按本节完成实现、候选拒绝与集中检查，停止于P3之前；不授予Compact或全Renderer性能资格。

### 19.1 Geometry选择与完整合同

比较原raw/Zstd、meshoptimizer vertex v1（stride4/16、level3）+Zstd、NVIDIA完整uint32 arithmetic（DIM1、1024B独立块、raw盈利分支）+Zstd。全部输入按原始字节解释，没有F32减法预测、量化、vertex remap、index sequence、triangle/corner旋转或丢coarse mapping。NVIDIA试验完整提取上游namespace，不移植有损normal/tangent/Vulkan结构，未注册生产codec。异常位模式fixture含正负零、subnormal、跨符号极值、Inf和不同NaN payload；Exact比较Uint8，不用float相等。

| 样本 | raw B | raw/Zstd B | stride4+Zstd B（全用） | stride16+Zstd B（全用） | arithmetic+Zstd B（全用） | 原baseline/stride4逐块选小 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Dungeon 2004个真实unique G/Q块 + 极值fixture | 6,151,120 | 2,537,434 | 3,352,110 | 4,209,967 | 2,637,955 | 2,503,937 |
| Venice 295600源tri / 204个完整G/Q块 | 15,983,728 | 10,736,639 | 10,817,478 | 11,892,799 | 11,459,246 | 10,489,539 |
| 小MASK/用途fixture + 极值，4块 | 65,988 | 240 | 524 | 738 | 274 | 240 |

表含mesh transport每块12B头；NVIDIA含每1024B的4B mode/extent头与raw条件。跨样本总量不是最终Scene包大小，unique块和Native pack页引用次数不同，不能相加伪称完整发布节省。测试专用完整kernel WASM为11468B、固定4MiB heap；6639次Native→WASM解码逐字节和截断/尾字节/超容量/非法header通过，Node冷实例约2.33ms，累计77.46ms，非浏览器或P50/P95 claim。

生产只采纳**逐块**vertex v1 stride4+Zstd；包裹EMV1，原decoded域和intermediate均预验证。Native writer/validator、TS block parser、唯一Worker decoder、Node accounting及真实产品验证全部消费同一合同。Native每块比较raw、Zstd9/15/19、meshopt+Zstd9/15/19，含头严格小于原baseline才选2。生产WASM从66604B到70377B（+3773B），沿用同一4MiB module heap，内部新增512KiB static intermediate；不新增第二decoder heap/Worker/常驻几何或每帧shader。codec与物理locator不进入ProductID。

### 19.2 Image候选与High拒绝边界

候选使用固定Basis Universal v2.50 revision、完整CPU BC7E scalar level6（BC4/5为其DDS exporter完整kernel）、UASTC level4+Zstd、XUBC7 Q100/RDO0/单stripe、XUASTC 4x4 effort6且关闭lossy supercompression。所有源canonical mip来自原import/filter；BC条带复用原GPU material/normal/SSIM指标与donor-relative逐字段AND合同。转码候选逐项比较Native输出与真实WASI WASM BC字节，不以RGBA解压自比当质量资格。实验BC入口只在offline evaluator，不注册Image Product codec、不进入Renderer。

| 完整64² provided mip链 | AVIF+exact B | direct BC+Zstd B / High | UASTC+Zstd B / High | XUBC7 B / High | XUASTC B / High |
| --- | ---: | --- | --- | --- | --- |
| color RGBA / exact coverage | 7052 | 5064 / 通过 | 6827 / 拒绝 | 6566 / 通过 | 6586 / 拒绝 |
| normal XY | 2203 | 271 / 拒绝 | 1653 / 拒绝 | 2074 / 拒绝 | 2316 / 拒绝 |
| data RG | 3085 | 897 / 通过 | 4214 / 拒绝 | 4383 / 拒绝 | 3392 / 拒绝 |
| scalar R | 2403 | 412 / 拒绝 | 2289 / 拒绝 | 2857 / 拒绝 | 3014 / 拒绝 |

例：direct BC normal的materialErrorMean从donor `0.0001711688`变为`0.0002412604`，angleP50从`.072°`变为`.161°`；scalar的materialErrorMean与channelRMean也变差。没有放宽阈值。XUBC7 lossless只相对其初始BC，不是源RGBA；XUASTC→BC与XUBC7→BC分别执行。2348248B完整WASI transcoder冷compile/init约65ms，明显大于小样本收益；这是Node实验模块，尚非浏览器部署inventory/冷路径资格。四用途所有mip保持原目标BC7/BC5/BC4和exact R8；不把native质量提升或局部通过视为全场High资格。

完整Dungeon源image0另按2048²、完整VT分页/gutter/mips比较，未裁剪或降分辨率：原AVIF 589668B，BC+Zstd4633147B、UASTC5377744B、XUBC74206264B、XUASTC4832160B，四项均High失败。以上是全部owner payload与已有KTX headers，不冒称新Image Product完整发布布局。NPOT 131×67全部mip/gutter及exact：AVIF16444B，BC+Zstd11540B/通过、UASTC15149B/失败、XUBC715670B/通过、XUASTC16007B/失败；局部通过不覆盖真实图失败。若某codec拒绝，不引入hybrid调度来掩盖失败。当前生产Image5继续原AVIF+GPU BC路径；无新增payload codec、dispatch、稳定帧分支或新BC shader再分发许可。

### 19.3 Layout、mask与clean cut

采用OELC1二进制locator与Release V2，删除生产JSON row reader/writer；冻结V1 receipt仅是测试oracle。每页`32 + 40*S + 64*N`，完整Blob/SHA及u64 extent保留，kind mask与priority保留，所有未知/重复/排序/容量/保留位检查在publish前与read时一致。Runtime解码仍绑定现有AssetRelease与ModelAsset/InstanceSet；没有第二Scene/runtime。cache按8×encoded保守收费、8MiB上限，close后pending locator不能重新写回cache。Release/typed-product/blob身份与package位置分离，repack不调用Cook。

完整Dungeon5942个Blob的locator从1713428B降至559120B（-67.37%）。只做repack、payload逐Blob保持相同时，总包13988399B→12834090B，省1154309B（8.25%）；32个shard、256个locator页，HTTP对象数未下降，不把字节下降写成请求数量下降。1/4/16/64MiB shard上限四组都得到相同布局/ReleaseID：该样本最大实际shard850892B，无法证明更大shard更优，因此保留16MiB默认。单blob变更最坏可能改其bucket全部shards，实测该样本bucket≤850892B，不承诺任意大场景O(1)更新。

synthetic trace覆盖main/VSM/query全部对应类型，分别sparse/dense/moving、0/50/100% cache hit、gap0/4096/65536，共324行。它是完整声明域角色需求模型，**不是捕获相机trace**。例如dense main，gap0为1347请求/0 overfetch；4096为697请求/+227161B，65536为696请求/+262377B，仅少1请求多35216B；query分别1089/892/891请求。保留原有有界coalescing，不把所有urgency合批或全资产字典写进hot path。

513×257 NPOT全mip owner实验：128/256/512分别36/26/22 items；sparse fetched29137/25875/33659B，dense203493/226751/275867B，moving128298/142424/175302B，decoded峰394752/526336/527364B（dense）。没有一个owner尺寸全局占优，继续由原完整High search选择，而非改全局常量。protected tail最大64时完整小mip/gutter能放入144 slot；32会额外留出64独立页，128单level含gutter就占满144，没有余量容纳完整tail。Dungeon完整798placements在32/64/128/256单位均为1个cell，样本不支持改64默认，不伪造空间流送收益。

exact比较raw、Zstd9/19、RLE、palette、8-bitplane+Zstd、binary+exceptions+Zstd，所有候选独立还原Uint8并逐字节核对；palette/header/padding和exception indices均计入。fixture+三种合成mask：raw283989B、Zstd9为1794B、Zstd19为1006B、bitplane+Zstd960B，仅额外46B收益；binary+exceptions为250035B，软alpha反例很差。因此生产只增加现有Zstd9/15/19逐owner选小，无新mask decoder/module。极小/噪声不盈利保持raw；仍共享4MiB codec heap。

### 19.4 Cost Cards与采用判断

| 单元 | Disk / CDN / Network | CPU / RAM | GPU upload / 临时与最终VRAM | Stable GPU / Complexity / Quality | ideal / expected / worst |
| --- | --- | --- | --- | --- | --- |
| meshopt+Zstd逐块选择 | 相对原payload仅减不增；冷module +3773B，12B头已计 | Offline再做一次vertex encode及3个Zstd effort；stream-in一个Zstd+完整vertex decode；共享4MiB heap内占512KiB静态scratch，ready bytes不变 | 0变化，decoded SoA/Query与原upload完全相同 | 新codec2及小wrapper，无新每帧ALU/sample/dispatch/submit；Exact字节 | 全命中codec2才有压缩收益；本地Dungeon33KB/Venice247KB；不盈利raw/Zstd、冷module仍+3773B |
| AVIF保留 | 上表是含完整mip的实际candidate bytes，生产新增0 | 保留原decode/RGBA/GPU encode；不另载2.35MB Basis module | 原scratch/upload/VRAM，无新分配 | 新候选未达全High资格，明确拒绝注册；stable新增0 | direct BC局部可能省CPU/dispatch；正常维持现状；worst候选质量失败已拒绝 |
| OELC Release V2 | Dungeon减1.154MB；请求对象数量不变；二进制无decoder下载 | 编解码冷路径线性记录；cache收费8×encoded/8MiB，临时buffer≤512KiB+有界records | 0变化 | 无frame GPU工作；一个共享schema owner；位置/u64/typed hash Exact | 高record复用省重复URI；本地-67% locator；极小页32B+40B开销可能比JSON大，边界明确 |
| mask effort | 每owner连完整frame不大于raw/旧9，fixture省788B | offline三effort，stream-in仍原Zstd或raw；固定heap不变 | exact R8 upload/resident无变化 | 新decoder/steady-frame成本0，UNORM8 bit-exact | 可压mask收益；软alpha仍按实际编码；tiny/noise选择raw |
| owner/cell/tail/shard参数 | 本轮数据不支持全局改变默认；完整search/原布局保留 | 没有额外Runtime选择器/cache | 0新增 | Reference/retain，非性能采用 | sparse/dense不同最优，不能相加成单数字 |

mesh codec冷network break-even：新增module3773B；扣module后的样本净收益Dungeon29724B、Venice243327B。固定完整传输场景在0/50/100% encoded cache命中且module未命中时，分别`S-3773`、`0.5*S-3773`、`-3773`；module已缓存时税0。0/50/100%是网络复用模型，不保证任意相机只请求有收益的页；单页冷载可能不赚。完整dependency inventory：JS6127→6235B、WASM66604→70377B、manifest2777→3252B、原license1549B不变、meshoptimizer license+1079B，共77057→82492B（+5435B）。完全冷的部署字节break-even应以5435B为税；以上3773B只代表WASM本体。没有把未测网络下载时间或浏览器RSS填成0。

### 19.5 集中验证与停止边界

最终完整Dungeon Release为`f4aba5e5e6789c99635a18960f8bdc41bbb3f6ede0316d6aa40151d751025ac3`，5942 blobs/32 shards/256 locator页。总包**12788483B**，比P1同源13988399B减少1199916B（8.58%）。分类：Geometry2604930、Query412280、Image7536840、Material34208、Instance157696、Metadata1755761、Packaging286768B。仅repack对照在§19.3，不能把其收益和最终收益重复相加。Dungeon的codec2实际用于363个Query页引用，geometry仍全codec1；unique块实验的118个可盈利样本不等于页引用次数。最终locator546680B；4843条remarks。完整798 placement的稳定ID/flags、全部16个矩阵F32位（含signed zero）、logical Geometry ProductID、材质/图像身份及源hash与冻结P1逐项相同。

- 新鲜`build:test`、引擎typecheck/build、Dungeon typecheck与静态build通过；独立installed-dist consumer真实GPU三帧通过（显式local-evaluation kernels），consumer errors为空。两份本地示例生成包只做V2 repack，分别5942/6002 blobs与原Scene BlobID完整保留。18个相关contract文件共88测试通过，0 failed/skipped。包括Release Range/损坏/取消、binary locator/u64、CAS publication/GC、geometry admission/Worker budget、Image5/VT/材质/卸载生命周期及两Offline入口。
- Native完整成熟kernel和生产WASM的Exact/malformed/fixed4MiB oracle通过；实验Native/WASM6639次逐字节与malformed通过。完整Venice5个prototype的ProductID保持，102页/204块全部生产WASM读取；54个codec2块省247100B。新增薄片MASK/all-attributes为512tri、4页、attributeMask63、3个codec2块，全部解码通过。
- `verify-offline-scene`对最终Dungeon全部1611页、5701824B decoded geometry、1067264B Query、72137源leaf覆盖及798 placements通过；VT fixture完整87381B exact与12-placement跨Scene组合也通过。跨Scene后image payload36→36、geometry payload2→2，12 instances/4cells没有漏成员。
- 真实NVIDIA Turing / Chrome156串行：`geometry-transport`经唯一Worker→GPU逐u32对比、取消/冷热/session reload/auxiliary device销毁与新adapter/device上传通过；主`asset-release`、`asset-release-vt-scgi`及完整`asset-release-dungeon`全部通过。resident完整4×20候选High search，6 placements/main6/VSM6、exact5461B；VT/SCGI exact87381B，query lease/迟到activation拒绝/unload/reload/close归零。完整Dungeon798Model/placement、4帧及卸载通过，不宣称全高mip驻留/全场画质或P50/P95。
- codec2代表页213792B：cold wall92.7ms/Worker busy31.4ms；同内容baseline warm14.9/7.4ms与codec2 warm11.2/5.8ms，encoded164565→164548B。此页只省17B，冷module必然不break-even；几次热样本含JIT/IO/hash/validation，**不足以证明decode提速**。采用依据是大原型/完整发布的字节收益、位合同、冷路径有界以及stable-frame新增0。
- NPOT evaluator的cold prepare361ms（原canonical首次prepare，非shader-only GPU时间），保留RGBA slots709972B/block scratch225280B；实际AVIF9 encode+9 assembly dispatch、9 owner uploads，direct BC候选0 encode/assembly及RGBA upload。WASI候选heap21102592B。metric host wall含readback/RPC/SSIM，不能当GPU transcode时间；完整模块下载和全browser CPU/RSS未获资格，拒绝候选不借此宣称性能优胜。

原失败保留：第一次2048²无损PNG reference超过4MiB owner上限，改完整VT页域验证，未缩图；GPU oracle曾误用未实现assert.rejects、复用已consumed的adapter，修测试后重跑，未改production或容差。实验中间receipt的JSON丢signed zero，已在helper按Native catalog恢复，并以独立全placement bit oracle验证；production直接传内存catalog没有这个实验中转。分发consumer最初缺显式kernel scope被拒，随后用固定kernels+local-evaluation执行。示例build发现本地旧V1生成包，按原scene/blob集合重新打包V2，未删内容或加兼容reader。原日志在`.codex-temp/p2-*`，完整候选数据在`.local/p2-research`与`.local/extreme-web-asset/p2-image-transport`。

GPU/scoped errors与意外device loss为0；host仍有既有资源403/Windows powerPreference warning，不称console完全干净。没有运行Zorah、Compact、RDO/DCT或全Renderer同条件性能/全场High资格。执行终点为P3之前。

<a id="whole-asset-results"></a>
## 20. Whole-Asset Semantic Optimization（2026-11-02）

### 20.1 最新源码审计与实际切换

开工`git fetch origin master`，本地HEAD与origin/master均为`7055dd163a68136bd3bbfb01c77444c37ec30ce5`；收口`ls-remote`仍是同一revision。源码确认primitive task直接决定pack/model、placement逐primitive展开，attribute活性只控制emission，且planner主要依赖priority/affinity/hash bucket。现有CAS/ActionCache、Query4、OEGPACK5、Image5/channel DCE、Material/Instance/Scene、Range、GpuModelResidency及VG/Renderer owner保留。没有按旧文档“已完成”跳过这些问题。

当前完整闭包：

```text
Catalog + actual material graph usage
  -> bounded primitive import, cook-live canonical CAS
  -> independent complete LOD domain CAS (OELOD001, compiler-only)
  -> bounded compatible prototype assembly (OEGPACK5/Query4)
  -> Model V2 {geometry, materials[], domains[{asset,slot,source}]}
  -> one Instance row / compatible prototype placement
  -> typed immutable blobs -> access-aware planner -> Release V2
  -> existing ModelAsset/InstanceSet/ScenePublication/GpuModelResidency
```

`compile-offline-geometry`保留primitive级任务与独立LOD Action；assembly不再次运行LOD。OELOD完整保存group bytes、source triangle/vertex correspondence、hierarchy/roots/formats/bounds/recipe，LE序列化，截断/count/index/correspondence错误拒绝；最终pack继续完整验证。修改一个primitive时，同组未变siblings的LOD Blob复用，只有assembly失效。`scene.oescene`及`scene.materials.json`仍是现有工具中间描述，可能包含展开primitive记录；它们不是Range Release发布闭包。没有建立旧Model V1生产reader或adapter。

每组最多8个source domains、32MiB canonical聚合预算、512MiB cooked数据；单大canonical独立成组，单LOD intermediate超过512MiB显式拒绝（任务进程预算仍2GiB），不会截断primitive。alpha OPAQUE/MASK/BLEND、two-sided/culling、live format及normal UV basis不兼容即拆组，远距离AABB也拆组。各domain独立hierarchy、bounds、Query和page需求，不将不同primitive无条件join/weld。Geometry身份不包含concrete material；原materialId为独立geometry domain的local slot0。Model materials是具体binding字典，`source`保留源primitive ordinal。相同几何可共用asset但不同source domain仍有独立Model引用，不丢source Query归属。

Runtime冷publication一次映射local slot到原GPU material列；没有新每帧JS绑定、prototype rebuilding或解压。**逻辑Instance行已减少，GPU仍按domain保留N×D物理裁剪行**；这是保留fine culling/main/VSM work的明确边界，不将其冒称压到N行。新Model profile从OEGPACK Query group→vertexFormat推导，删除每Model复制的profile，避免单primitive场景元数据回退。

### 20.2 Prototype与真实场景 before / after

全部真实输入完整读取，没有缩primitive、纹理、source triangle或分辨率。普通PBR texture-heavy为完整Sponza；geometry-heavy为完整Venice；Dungeon补充高mesh数量。另以完整Sponza构造100 placements：所有原mesh/index/attributes/material/image字节保留，增加普通shared node及EXT_mesh_gpu_instancing，未复制geometry payload。该真实内容fixture不是原艺术场景的天然实例分布。

| Source | meshes | primitives | source placements | source triangles（唯一mesh域） |
| --- | ---: | ---: | ---: | ---: |
| 小语义fixture | 1 | 3 | 100 | 3 |
| Sponza | 1 | 103 | 1 | 262267 |
| Sponza ×100 | 1 | 103 | 100 | 262267（placement展开26226700） |
| Venice | 5 | 5 | 5 | 295600 |
| Dungeon | 798 | 798 | 798 | 72137 |

| Product，before→after | 小fixture | Sponza | Sponza ×100 | Venice | Dungeon |
| --- | ---: | ---: | ---: | ---: | ---: |
| geometry prototypes / models | 3→1 | 103→45 | 103→45 | 5→5 | 798→798 |
| logical instance rows | 300→100 | 103→45 | 10300→4500 | 5→5 | 798→798 |
| material definitions | 1→1 | 3→3 | 3→3 | 1→1 | 2→2 |
| Material binding tables | 1→1 | 25→25 | 25→25 | 5→5 | 24→24 |
| model-local slot bindings | 3→3 | 103→89 | 103→89 | 5→5 | 798→798 |
| Image Products | 0→0 | 69→69 | 69→69 | 15→15 | 25→25 |
| blobs / locator entries | 32→16 | 2315→2106 | 8659→4912 | 453→453 | 5942→5942 |
| shards | 12→6 | 32→32 | 32→32 | 32→28 | 32→32 |

45组而不是1组是兼容性/容量/空间边界的结果，不为追求数量无条件合并。小fixture Model字节780→243、Instance6336→2112、Geometry metadata3072→1792，最终Geometry payload230→111、Query38→44；Query不是所有输入都减小。

以下B为互斥物理分类，after用最终physical repack。geometry包含payload，不重复计metadata/Query；packaging是Native header/alignment等原有归类，不是所有locator。

**提交前复查补正**：本表和§20.5/20.6原样本是首次收口布局；复查发现生产planner仍以最后四级mip低估protected tail。已修复并重新repack/加载；最终布局、bootstrap与新鲜加载数据以§20.7为准。原样本保留用于解释修正，不能继续当最终bootstrap收益。

| Bytes before→after | Sponza | Sponza ×100 | Venice | Dungeon |
| --- | ---: | ---: | ---: | ---: |
| geometry | 8521698→8520787 | 8521698→8520787 | 9965367→9965367 | 2604930→2604930 |
| query | 510367→527955 | 510367→527955 | 626916→626916 | 412280→412280 |
| image | 27879381→27879381 | 27879381→27879381 | 8312823→8312823 | 7536840→7536840 |
| material | 34159→34159 | 34159→34159 | 10837→10837 | 34208→34208 |
| instance | 14832→6480 | 1058840→462600 | 720→720 | 157696→157696 |
| metadata | 538602→474554 | 1657323→993689 | 133489→131914 | 1755280→1684772 |
| packaging | 40840→18552 | 40840→18552 | 2064→2064 | 286768→286768 |
| total | 37539879→37461868 | 39702608→38437123 | 19052216→19050641 | 12788002→12717494 |
| conservative bootstrap | 1855097→1767154 | 2361021→2016861 | 322907→321332 | 3158123→3087615 |
| Model JSON | 26819→9950 | 26819→9950 | 1300→875 | 208791→140163 |
| Scene JSON | 12317→8430 | 12316→8429 | 2138→2138 | 55961→55961 |

Sponza Query增加17588B来自多domain pack图与源归属元数据，已纳入净收益，不隐藏。Dungeon/Venice没有可聚合的多primitive mesh，不能给它们编造prototype数量收益。

### 20.3 Deep Geometry Liveness与Cook成本

Authored mask保留在receipt用于诊断；cook-live mask在Import读取前决定。POSITION/NORMAL为runtime+LOD live；图实际使用UV/color为runtime+LOD live；normal-map实际消费者需要的tangent/chart为topology/runtime live。无消费者optional accessor不读取，固定CanonicalVertex的dead字段确定默认化；hash/weld/simplify/seam/orientation/error不再观察dead authored值。普通Standard图实际总消费vertexColor，因此本轮不宣称Standard COLOR必死。未来variant不能悄悄复用缺属性prototype；当前未实现的KHR_materials_variants显式拒绝。

大liveness fixture：3200tri、6400leaf vertices、499280B canonical。A两份仅dead UV1/tangent不同，before两个canonical/LOD身份，after相同canonical及同一个340940B完整LOD Blob；第二份命中，额外复用499280B canonical+340940B LOD，及115210B pack中间产物。B材质真消费UV1时，两份canonical/LOD身份不同。C无normal map的authored tangent可从cook mask完全删除；新增normal UV1消费者时tangent保持live，identity与无normal消费者不同。

| liveness A | before variant0 / variant1 | after 两份 |
| --- | ---: | ---: |
| canonical bytes / 每份 | 499280 / 499280 | 499280（72B fixed struct未缩小） |
| leaf vertices | 6400 / 6400 | 6400 |
| parent vertices | 5356 / 5374 | 5511 |
| meshlets / groups | 189/10；188/10 | 192/10 |
| encoded Geometry bytes | 106964 / 103907 | 102982 |
| pack bytes | 119180 / 116124 | 115210 |
| measured wall ms | 613.6 / 545.3 | 654.7 first / 164.0 dedup hit |

释放dead约束不保证parent vertices/meshlets单调下降；本例二者反而增加。没有调低LOD质量/改误差容差。before native cook计import/LOD/assembly/compression（304.1/290.0ms），after原始LOD action101.3ms，**计时范围不同，不把它们相除宣称LOD提速**。

| 完整场景after | canonical B / ms | 原始LOD action ms | leaf / parent vertices | meshlets / groups |
| --- | ---: | ---: | ---: | ---: |
| Sponza | 17015156 / 501.1 | 5378.0 | 219064 / 273649 | 8112 / 604 |
| Venice | 16066672 / 129.6 | 6111.6 | 210486 / 272323 | 7771 / 270 |
| Dungeon | 11427444 / 10259.9 | 1848.8 | 146190 / 103474 | 4544 / 1620 |

三真实场景没有提供额外可删除的有效authored streams，以上canonical bytes、leaf/parent/meshlets/groups与before相同，收益归aggregation/metadata而非假称DCE。记录的before native总action分别19922.7/17345.1/23109.0ms，不同计时域。最终Cook wall分别Sponza198637→112753ms、Venice84732→36813ms、Dungeon469596→375142ms；before实际LOD缓存命中103/5/798，after新LOD action命中0、miss103/5/798，image/import缓存状态也不同。它们只是本轮实际执行耗时，**不是同条件Cook性能结论**。image阶段结束累计（含此前geometry）分别100235→70628、67552→23545、273475→261450ms；逐image worker wall在日志，不能把并行worker wall求和当全场CPU时间。高mesh数任务的进程启动、snapshot hashing、CAS反复认证仍是明显成本。

实际image Cook worker累计wall（非CPU ms、非并行阶段elapsed）为Sponza139512.9→40230.3ms、Venice118088.6→8725.9ms、Dungeon445494.0→29540.4ms；复用canonical/filter缓存和并行调度状态不同，不把这些巨大差额归功于未改变的生产texture transport。Sponza ×100复用已认证image checkpoint，image重编码0，单独标为publish-only，不能与完整image cook直接比速度。

### 20.4 Texture delivery-to-residency资格与拒绝

保留Image5/AVIF与原Spark生产路径，未注册新codec。固定Basis pin、许可、完整算法profile见[来源映射](../porting/renderer.md#2026-11-02-whole-asset-semantic-optimization-来源映射)。BC7E scalar6/BC4/5，UASTC level4+Zstd，XUBC7 Q100/RDO0/self_validate，XUASTC effort6/no-DCT；Native/WASI输出BC字节一致。WASI module2348248B、heap21102592B、该次cold compile/init85.2ms；WASI不是已经可分发的browser module。

首次Dungeon image0旧实验显式作为color-rgb，不能代表该材质真实role。本轮增加**同一完整2048²源的metallic/roughness G/B消费（channelMask6，linear data-rgba→BC5）**，348个144² page/mip域全部测试，没有缩图。network为唯一encoded payload（不含目录/module），baseline worker实际多次page owner read额外encoded972655B，不能把240561B当实际IO总和。

| 完整Dungeon MR | A AVIF→RGBA→BC5 | B BC5→Zstd | C UASTC+Zstd | C XUBC7 | C XUASTC |
| --- | ---: | ---: | ---: | ---: | ---: |
| unique encoded network B | 240561 | 3086072 | 3317186 | 3149718 | 3135207 |
| CPU decode/transcode ms | Worker busy588.3 | browser57.7 | WASI249.9 | WASI422.1 | WASI334.5 |
| temporary CPU | credit peak16833066B；ready峰12582912B，decoder4MiB，owner cache8MiB另列 | 34304B + fixed4MiB | fixed WASI heap21102592B + encoded/BC owner buffers | 同左 | 同左 |
| GPU prep queue-fence wall ms | 1402.2 | 118.5 | 未单独测（质量已否决） | 未单独测 | 未单独测 |
| upload B / final requested BC B | 28864512 / 7216128 | 7216128 / 7216128 | 7216128 / 7216128 | 同左 | 同左 |
| temporary GPU B | 9023828 | 0 | direct upload无RGBA scratch；未browser qualification | 同左 | 同左 |
| first-resident ms / delivery wall ms | 54.0 / 2300.6 | 24.7 / 1070.6 | 未browser qualification | 未browser qualification | 未browser qualification |
| final GPU High相对donor | donor | true | false | false | false |
| production新增module B | 0 | 共享已有Zstd（潜在main-realm实例4MiB仍须收费） | WASI本体2348248+browser glue未获资格 | 同左 | 同左 |
| stable-frame新增工作 | 0 | 采用时应为0，当前未采用 | 未采用 | 未采用 | 未采用 |

全BC虽然省CPU/upload，网络多2845511B；仅以传输时间计，须带宽高于约2.31MB/s才可能抵消本次约1.23s本地delivery差额，且尚未计CDN RTT、目录、模块、整场并行及cache。不能据单loopback样本切production。C同时质量失败且网络更大，故不为失败候选继续引入browser production adapter。这里明确未测字段，不将它们写0。

小完整mip fixture同样有反例：color-rgba A7052B/B5064B且aggregate High true，但tail mip4/5相对donor失败；scalar A2403/B412B aggregate失败，hybrid aggregate true却mip4失败。normal/data/NPOT也测试完整UASTC/XUBC7/XUASTC，未产生统一合格profile。不允许总体均值掩盖bootstrap低mip退化。

Hybrid D重新对齐真实protected tail：VT最大level≤64，而不是只取最后四级。完整Dungeon MR tailMip5，mip5..11逐级High均true；tail3435B、145152B独立BC上传，first9.2ms；unchanged AVIF refinement238424B，完整union241859B（比A多1298B），delivery2620.4ms（tail51.6+refinement2568.3），GPU临时8224256B，upload28429056B，final requested BC7216128B。初始tail快，但完整wall本次更慢，且实验为七个独立144²页，生产是一个packed protected slot；不能隐去packing/gutter/atlas复制成本而称Production胜出。NPOT131×67全部tail为mip2..7，14827B、逐mip通过但本次wall329.9ms；小color/scalar逐mip失败。结论为**qualification完成，当前没有整体获胜且全质量闭合的替代profile，保留AVIF生产；不是“全换Basis”，也不是Hybrid已上线**。

CPU busy含Worker/WASM各自计时，GPU数字为queue fence wall而非GPU timestamp；临时RAM为owner credit/heap，不是整browser RSS。final BC B为完整独立请求域总和，不是生产VT atlas预留。质量测完整sample/BRDF/normal/alpha，未变阈值，未引入RDO/DCT。0/50/100% encoded cache模型：B额外network为2845511/1422755.5/0B；无用户真实trace不把该模型当发布收益，100%命中仍可能有decoder实例税。未采用codec的生产收益为0，不能加到总包收益。

### 20.5 Package locality、Repack与Cold-load Cost Card

显式bootstrap closure→stable hash bucket→dependency locality/first-use/affinity→bounded next-fit。桶内同时计算affinity与locality两种候选，先比较exact access runs，再locality-shard references；trace可选择首次需求顺序，但不改typed blobs。G/Q accessUnit整体跨shard准入；多用途dedup union kinds/dependencies并用完整稳定tie-break。Composition与release-only repack重建同一typed locality hints，未增加Manager/solver/trace产品身份。

单独repack完全不读取Source、不运行Native/Image encoder；Sponza/Dungeon/Venice逐Blob集合与Scene BlobID保留。最终ReleaseIDs：Sponza`03d569f875837c5b7b8384dc1773f000210e5e1b0f68c8828e9d50639a966ff1`，Dungeon`68364422b4dfa7c77d50e9328a490c77df60b5d13ad09a3423af50831c4a8f8d`，Venice`cc1d51845bdc48754bf39329f810e6b5455cfc4165e77c704fcd38bcd8e3d20f`。shard容量≤16MiB，root最后原子发布。trace/shuffled枚举/边界unit/闭包/损坏/abort契约通过。

静态cost的access runs：Sponza affinity750→local678，Dungeon4057→2460，Venice143→140。这是可合并需求模型，不是浏览器请求保证。固定semantic blobs隔离加载对比，Sponza实Range840→830，Dungeon4915→4916（+1，流送时序不同），不能声称Dungeon真实请求下降1597。相同semantic blobs仅repack的bootstrap变化Sponza1767235→1767154（-81B）、Dungeon3087415→3087615（+200B），全为locator布局差额，不假称texture/bootstrap payload减少。总体源before/after bootstrap下降大部分来自Model/Instance/metadata，而非额外planner DCE。

冷activation新增`AssetRelease.readMany`，最多64 blobs/8MiB；cell每16 Instance blocks批读，只合并精确邻接，不过取、不缓存，每个Blob仍完整SHA验证，取消后不返回late结果。stable-frame新增bytes/ALU/samples/atomics/dispatch为0。离线layout多一次O(n log n)排序与两次线性有界packing，最高每Release100万blob/800万closure边；最坏无邻接收益时只付冷sort/hash，不付每帧税。0/50/100%已命中请求的可省Range模型为R/0.5R/0，不保证任意相机R大于0。至少有界cold batching的8MiB临时buffer上界已进入容量合同，不能把它说成免费。

### 20.6 全链真实GPU/加载、退化核查与停止

NVIDIA Turing / Chrome156.0.8078.76，fresh Chrome/device、loopback/no-store、完整所有cell激活、64²主视图/VSM四帧及卸载。first residency在prepare期间每20ms采样，和prepare-complete分开；旧helper把prepare完成误叫first-resident，旧日志保留但不使用其时间结论。下面单次原始样本，不是同条件P50/P95；disk/OS cache/JIT没有强制冷却。

| Load before→after | Sponza | Sponza ×100 | Venice | Dungeon |
| --- | ---: | ---: | ---: | ---: |
| Range requests | 1126→830 | 7463→2790 | 152→148 | 4952→4923 |
| non-Range metadata requests | 257→255 | 257→257 | 161→158 | 257→257 |
| requested release bytes | 2103155→1982375 | 4243870→2949984 | 393952→392433 | 3641454→3508681 |
| first geometry ms | 3061.5→2201.3 | 19201.5→7600.8 | 1430.6→1442.0 | 17005.3→13404.3 |
| first resident texture ms | 3540.3→2605.1 | 19863.5→8124.2 | 7375.1→6842.1 | 25398.8→20554.0 |
| complete prepare ms | 10746.0→10062.7 | 27238.6→15342.1 | 7375.1→6842.7 | 25398.8→20554.0 |
| sampled peak JS heap B | 90359494→82317324 | 123385391→107050694 | 51082437→48343371 | 121414307→120966540 |
| final JS heap B | 67668057→74676608 | 104705679→93291910 | 48889184→46151357 | 93279268→98687769 |
| charged CPU metadata B | 6632028→6256924 | 10568476→8149020 | 1715904→1711424 | 13536980→13521940 |
| accounted final GPU B | 302787221→302615477 | 406653465→406653465 | 249193593→249193593 | 105005349→105005221 |
| accounted peak GPU B | 302806645→302788213 | 408149849→408131417 | 249198361→249198361 | 105395941→105395941 |

Sponza/Dungeon final JS heap这次增加；GC/异步需求时序不一致，不能宣传全场CPU RAM必降。metadata收费是真实owner容量估算，不等于JS对象RSS；四帧并非全部高mip或完整geometry refinement收敛，Dungeon最后驻留texture bytes也不同。此表可证明新链实际跑通和初始工作集成本，不证明全场VRAM减少或稳定帧性能提升。GPU物理domain rows分别103/10300/5/798，before/after相同；所有product/placement内容完整，未以漏工作换预算。

小GPU oracle另验证100 logical placements/1 Model/1 admission、300独立物理domain rows、3 Query primitives、main work10/VSM work300、main三个material slots齐全；query lease跨cell/Model退休保持有效，释放后reload成功。完整四场景独立all-page verification与leaf triangle Query bijection、全部F32 leaf位置/transform bits、material definitions/bindings、flags、bounds逐项before/after一致；Sponza ×100展开10300 domain placements完全一致。所有新GPU errors为空；宿主既有403/Windows powerPreference warning仍保留，不称console完全干净。

最终fresh `build:test`、typecheck、引擎production build通过；集中5个直接相关contract文件21 tests，0 failed/skipped；其中新增prototype grouping（含BLEND）、concrete material不改变geometry、相同asset保留独立source slots、live/dead UV1/tangent/normal、incremental sibling reuse、invalid OELOD、composition remap、deterministic trace、G/Q/shard边界、Range hash/corruption/abort。Native OELOD已构建并通过最终pack全验证。未改shader算法，无每帧新工作，故不为本轮启动全Zorah/Bistro/FPS工程。

原失败分类保留在`.local/validation/offline-semantic-final`：系统Temp导致clang/canonical/esbuild拒绝访问，改用已验证workspace temp后通过；prototype list Windows Unicode绝对路径转换失败，改只传工作目录本地文件名；并发重建`.test-dist`导致cook导入缺失，消除重建与consumer重叠后通过；新trace测试shard只装一个unit导致交换不改变content-addressed集合，调整为两unit有真实物理顺序变化；malformed拒绝已正确发生但regex大小写错误，修断言匹配后通过。未放宽数值/质量容差、吞异常或恢复旧生产reader。

可复查原始artifact：`final-scene-report.json`（source/products/bytes）、`load-scenes-final.json`、`load-layout-isolated.json`、`liveness/measurements.json`、`*-verified-physical.json`、`sponza-instanced-exact.json`、`semantic-gpu-final.json`、`final-concentrated-tests.log`；transport在`.local/extreme-web-asset/p2-image-transport/results-*.json`与`hybrid-delivery-final.json`。对应helper已加入`engine/tests/helpers`；冻结baseline需从指定git revision提取到`.local/offline-before`，只用于独立对比，不进入release或runtime。

按用户要求复核收益归属：prototype减少Model/Instance/metadata与冷激活；deep liveness增加dead-data canonical/LOD CAS命中，本轮真实场景无额外dead streams则收益0；texture是完成候选资格并拒绝未整体胜出者，生产network/CPU收益0；planner改善确定性局部性并提供repack与cold adjacent batching，真实request变化单列，不重算aggregation收益。剩余瓶颈为每primitive native/snapshot/CAS overhead、VT AVIF decode/BC preparation、原GPU每domain物理行，以及renderer固定atlas/VSM/geometry容量。没有新的逐帧material税。

**本轮结构单元与必要真实验证闭合，停止在Compact之前。** 已适合另行设计Compact Geometry，因为prototype/slot/cook-live身份及发布边界已稳定；不代表F32→UNORM16、UV量化、RDO、lossy LOD或压缩GPU geometry已获授权或性能资格。正式部署前全场High search、同条件cold-load分布/全process RSS及完整Renderer画质/稳定帧P50/P95仍是更高等级资格，不伪称本轮单次四帧已完成这些资格。

### 20.7 提交前源码复查与修正（2026-11-02）

用户要求再次检查有没有走偏/未完成后，重新审读primitive→canonical/LOD→prototype→Model/Instance→loader/publication、liveness全部直接消费者、transport实验与planner/repack/composition，远端master仍为`7055dd163a68136bd3bbfb01c77444c37ec30ce5`。未发现需要重建Runtime owner、引入逐帧slot绑定或开始Compact的依据；以下真实遗漏已修复，而不是直接提交先前结论。

- 生产编译/repack/composition的texture bootstrap原来仍是`mipCount-4`，与Runtime全部≤64 protected levels不一致。现在共用`imageBootstrapPayloads`，直接复用`ImageTexturePages.tail()`的全部level/page owner闭包，包含NPOT/gutter和完整resident exact planes。新增131×67契约证明mip2必须包含、refinement mip0不得提升；不是只修实验、放任生产低估。
- `AssetRelease.readMany([])`原来绕过关闭/abort检查；现在入口和返回前都检查owner/调用方signal，新增空批次取消/关闭断言。
- OELOD reader补上实际vertex format ABI（包括reserved）、sphere非负与payload meshlet counts一致性验证；新增format损坏和header count矛盾负例。正常序列化字节与Geometry算法不变，Native已重建，原有真实payload证据仍适用。
- before/after helper改为只在读取冻结baseline时动态加载历史tool，不让仅测新release也依赖机器上的baseline目录；仍无生产旧reader。修正fixture注释，COLOR实际live不能称dead。

最终四组均为**仅repack**，没有再次source/image/LOD Cook；`review-repack-identities.json`逐项断言Scene BlobID和完整BlobID集合相同。Model/Instance/Geometry/Query/Image的语义和字节不变，只是first-use分类及locator/shard位置改变。真实protected tail priority0 payload分别增加164022/73427/77402/164022B；它们以前就被Runtime读取，不能把之前漏计说成免费收益。

| 最终reviewed布局 | Sponza | Venice | Dungeon | 完整Sponza ×100 |
| --- | ---: | ---: | ---: | ---: |
| metadata B | 475435 | 131954 | 1684612 | 997409 |
| total B | 37462749 | 19050681 | 12717334 | 38440843 |
| conservative bootstrap B | 1932057 | 394799 | 3164857 | 2184603 |
| 相对本轮source baseline total净节省B | 77130 | 1535 | 70668 | 1261765 |
| 相对原baseline conservative bootstrap变化B | +76960 | +71892 | +6734 | -176418 |
| blobs / shards | 2106/32 | 453/28 | 5942/32 | 4912/32 |

最终ReleaseID：Sponza`366727764e5627fb87b005841e0fce8dd0bd99495b5642eba2cb5e71dfd91f3d`、Venice`76e2ca000791cc811482021a17727a976706efe20c79b0703b225ef265f4624d`、Dungeon`8a0be8107d026838173b8f3c59bdafb418ff04b5c967c36aa950c64c00b224aa`、Sponza×100`9f9f93c1b1883aa791bbc97acc8ac47eb6b0d28be3a05ed5ea13eb2813a32637`。

修正后四组完整cell激活/四帧/main+VSM/卸载再测（同§20.6限制，单样本不是P50/P95）：

| reviewed Load | Sponza | Venice | Dungeon | Sponza ×100 |
| --- | ---: | ---: | ---: | ---: |
| Range / metadata requests | 830/255 | 148/158 | 4916/257 | 2793/257 |
| release requested B | 1983256 | 392473 | 3504451 | 2960959 |
| first geometry / texture ms | 2666.3/3169.0 | 1668.3/7129.2 | 11742.3/19081.7 | 7861.9/8513.2 |
| complete prepare ms | 10732.2 | 7129.2 | 19082.5 | 15321.0 |
| peak / final JS heap B | 83132421/68669709 | 50131718/44705966 | 121402415/105607472 | 111029352/89296236 |
| charged CPU metadata B | 6263964 | 1711744 | 13520660 | 8178780 |
| accounted final / peak GPU B | 302615477/302788213 | 249193593/249198361 | 105005221/105395941 | 406653465/408131417 |
| physical domain rows | 103 | 5 | 798 | 10300 |

`review-native-build.log`、fresh `review-test-build.log`、含typecheck的production `review-build.log`通过。集中相关5文件**22 tests，0 fail/skip**（`review-concentrated-tests.log`）；`review-gpu.json`真实GPU oracle通过、无page errors/runFailure；四组`review-load-scenes.json` errors均空。增强的Native reader另读取完整Venice的8020180B真实LOD domain并组装36页，通过最终pack完整验证（`review-domain-read/receipt.json`），没有只测三角形toy就声称大domain可用。物理闭包完整哈希验证通过，`review-scene-report.json`分类互斥核账。未改LOD算法、threshold、shader或texture codec，不为局部防御性修正再跑全Zorah/高代价候选。所有旧失败保留，源码/文档/测试均纳入本次连贯提交；用户原有`prototypes/`不纳入。

复核结论：没有用“全换codec”、取消fine culling、不同缓存时间相除、减少输入内容或跳过直接消费者来凑完成。保留已明确的资格限制和GPU物理行瓶颈；这些不是承诺已完成的优化收益。仍停在Compact之前。


<a id="offline-final-results"></a>
## 21. 最后阶段收敛与真实访问闭环（2026-11-02）

### 21.1 源码基线、范围与唯一数据流

开始和收口各执行`git fetch origin master`，HEAD/origin master均为`9966204413be91930be840c3caf2e5f8044e9541`。不是重新执行§20的优化：该基线已经具备Prototype/Model V2、cook-domain DCE和Range Release。实际发现的是编译中仍构建旧primitive placement数组、Canonical import action依赖全部源views、trace没有正常Runtime→CLI消费闭环。本节取代§20.1中“中间展开仍保留”的当前描述，旧数值/失败保留原日期语义。

Whole-scene唯一表示现在是`Catalog placements → compatible Prototype Domains → Model V2 → logical Instance/Cell → CAS → physical Release`。删除`scene.instances`、`instanceMaterials/instanceProfiles/sourceInstances`、`geometryManifest`及两次whole-scene JSON复制；不为每个placement重做material dictionary/model bounds。assembly写无矩阵的`prototype.json`；`source-map.json`只存model级id/prototype/node/EXT ordinal，source primitive仍在domains/source。`cook-receipt.json`只保留source与image checkpoint/evidence，非Runtime root。删除依赖旧展开receipt的`republish-transport-model.mjs`，并删除Runtime `OegPackSceneManifestV4.ts`/`OegPackSceneSourceV1.ts`及公开exports；低级OegPackProductAsset不再解析/自动HTTP请求manifest，观察实验已迁到Release/Model V2。Examples、Range cook、Texture/Geometry/CPU验证宿主及compiler GPU oracle全部迁移实际Release消费者。独立Native geometry-only writer/pack inspector保留其低级manifest用于直接pack API，不是第二条Scene发布路径；Whole-scene不再创建或消费它。没有新Manager/adapter、没有Model V1生产reader。

完整Sponza×100基线的冗余中间`scene.oescene`为1,431,341B/10,300行，`scene.materials.json`为1,892,566B（两个10,300项映射）；新cook-receipt32,985B，不再生成这两份展开。普通Sponza对应33,706+83,842B→33,000B，Dungeon402,795+176,345B→12,515B。这是编译中间数据与分配的删除，不伪算为CDN节省；旧文件在复用scratch目录可残留，但新writer不创建/读取它们，publisher只枚举新root认证闭包。

### 21.2 Semantic Action Cache

`offline-asset-catalog`完整哈希source闭包（GLB及所有外部buffers）并核对元数据属于同一快照；在阶段边界用size/mtimeNs/ctimeNs拒绝修改，最终在物理包装完成、mutable root rename前再完整哈希。故dead数据变化仍改变sourceHash/snapshot，cache hit仍受快照验证。`compileAssetRelease`的beforePublish回调在root最后切换前执行；失败保留旧release。

Canonical action改为`geometry-import-semantic-v3`：只哈希实际live accessor元素与indices/mode，加兼容alpha/culling、live mask、normalUV/LOD weights、tool/profile。排除buffer offsets、interleaved dead字段/padding、concrete material和placement。共享accessor只算一次；view缓存限32MiB，单source view限512MiB，sparse覆盖取有效值，meshopt view使用既有锁定1.0.0 MIT JS decoder，不重写decoder。Canonical固定72B/vertex未改；LOD action继续按Canonical Blob复用。

执行计数在实际action build callback内增加，不用最终Blob相等冒充cache hit。小fixture明确断言：dead UV1/tangent更改Canonical/LOD均reused且执行0；normal-map liveUV1更改两者miss且执行1；baseColorFactor只改Material Product，Model/Geometry不变；transform只改Instance/Cell，Model/Geometry不变。interleaved POSITION+dead UV1的三个primitive只哈希一个position accessor；snapshot仍变化。源文件在包装中改变会拒绝发布且旧root不变。

40×40 wedge fixture：canonical仍499,280B；after dead0首次Canonical/LOD执行各1，dead1各0，Canonical与LOD Blob均一致；墙钟1005.4→116.6ms（一次小fixture样本，不是稳态性能比）。对应102,982B encoded geometry、6400 leaf vertices、5511 parent vertices、192 meshlets/10 groups；LOD receipt207.991ms是原action时间，cache hit没有再次执行LOD。旧fixture两dead variant Canonical不同、encoded106,964/103,907B；不能把它们LOD质量/顶点差异混为本轮Semantic Action收益。新增节省来自真正跳过import/LOD；canonical字节缩减0。本轮完整Sponza×100复用普通Sponza的全部103个Canonical/LOD actions，实际执行均0。

### 21.3 实际Trace、确定性Planner与Release-only对照

冷IO observer选项贯通AssetRelease/readMany、ImageTextureSource/preparation、G/Q Worker读取。事件保存请求开始/完成、完整Blob IDs、priority、kind、cache hit、实际字节/useful/ranges；G/Q有accessUnit/page，image有plane/mip/x/y，cell/instance block有cell key。记录logical demand batch，不把原layout拆好的Range当永远不可合并的需求；成功完整认证后才记录，decoded命中记0字节/Range。关闭时没有帧回调/逐帧分配，只有冷IO optional branch/session lookup；无常驻全局trace。记录器由验证host提供100万event上限。

正常compile的trace参数、scene CLI `EENGINE_ASSET_TRACE`、range/repack CLI `--trace`都接受`eengine-asset-access-trace-v1`文件并验证scene identity。CLI新增`--layout affinity|locality|trace|cost --shard-bytes N`。Planner不再以trace非空强制locality：三候选真实需求成本比较；trace started/first-use优先于dependencyGroup字典序，未覆盖数据稳定fallback。G/Q先形成整个accessUnit再next-fit；stable hash buckets与priority闭包保持，trace不能改变Product/Blob/Scene身份。无trace默认不变、trace是物理选项，不重Cook。测试含不同dependencyGroup同stable bucket的真实event顺序、逆序枚举确定性、G/Q邻接与bootstrap闭包。

真实Venice全源/相同相机采集148个冷访问批次，包含Scene/Model/Cell/Instance/G/Q/Image，实际149个IO Range（一个image邻域两次请求）；原始metadata请求由host另记。只repack完整453 blobs到1MiB目标shards，A Affinity、B Dependency Locality、C真实Trace均41 shards/453 locator entries；geometry bootstrap payload相同，locality-shard references均56。完整Blob集合和Scene ID逐项不变，没有调用source/geometry/image producer。

同一实际trace、同一顺序、三轮round-robin认证IO replay（使用生产readMany/imageRanges，不是planner估算）：

| Replay | Affinity | Dependency Locality | Trace |
| --- | ---: | ---: | ---: |
| 实际Range请求（每轮） | 150 | 148 | 148 |
| host实际release请求B（含root/locator） | 383409 | 383409 | 383409 |
| useful payload B / overfetch B | 311574 / 0 | 311574 / 0 | 311574 / 0 |
| G/Q完整unit单Range次数 | 8 | 8 | 8 |
| IO replay wall P50 / P95 ms（n=3） | 1147.0 / 1344.8 | 1202.7 / 1215.1 | 1188.4 / 1371.6 |
| 首G/Q payload P50 ms | 381.2 | 410.8 | 380.5 |
| 首Texture payload P50 ms（非resident） | 433.6 | 467.8 | 442.6 |

另用相同相机/全cell、新Chrome/device、loopback no-store、16成功帧预热+48帧timestamp采样，布局按round-robin各3次：

| 完整Renderer测量 | Affinity | Dependency Locality | Trace |
| --- | ---: | ---: | ---: |
| 实际Range / metadata请求 | 150 / 158 | 148 / 158 | 148 / 158 |
| 实际请求B | 392873 | 392833 | 392833 |
| settled加载P50 / P95 ms | 9141.4 / 9567.7 | 9331.1 / 9957.0 | 9332.7 / 9342.6 |
| 首resident geometry P50 / P95 ms | 1526.1 / 1562.9 | 1464.4 / 1562.1 | 1482.0 / 1579.2 |
| 首resident texture P50 / P95 ms | 7001.1 / 7413.6 | 7061.4 / 7656.3 | 7178.8 / 7189.5 |
| 稳定48帧CPU P50中位 / 帧P95中位 ms | 3.6 / 4.9 | 3.5 / 5.1 | 3.6 / 5.3 |
| 稳定GPU native scope sum P50中位 ms | 1.3440 | 1.3412 | 1.3423 |
| 注册GPU allocated B | 248321265 | 248321265 | 248321265 |

结论：本场景Dependency Locality已取得2个Range收益，Trace对顺序真实生效但无额外Range收益，更没有稳定端到端提速证据。cost默认不会因为有trace强选它；不宣传微秒噪声或三次P95为高置信统计。无WAN限速/CDN RTT测试，不把loopback当公网。bootstrap payload完全相同；40B请求差额为locator布局，不是DCE。trace排序成本在offline，Runtime稳定帧新增GPU bytes/ALU/samples/dispatch为0。

### 21.4 Texture生产决策：保留现有Image5

补齐PNG：同一完整2048² Dungeon metallic/roughness输入、全provided mip链、原High final GPU evaluator、全独立page delivery；与既有Basis pin/BC/AVIF完全同一source hash。metric readback/SSIM/RPC时间不用于delivery性能。下表delivery是fresh owner、已有device的单次原始墙钟，GPU preparation fence wall不是GPU timestamp，CPU busy包括Worker decode/prepare而非纯codec函数。

| 完整2048² MR | AVIF | PNG | BC5+Zstd | Hybrid BC-tail+AVIF |
| --- | ---: | ---: | ---: | ---: |
| 唯一payload B | 240561 | 2828500 | 3086072 | 241859 |
| 实际Worker重复owner读取B | 972655 | 10845050 | 3086072 | 973953（tail+refinement） |
| Worker busy / browser Zstd decode ms | 670.7 | 269.4 | 61.6 | tail0.7 + refinement855.0 |
| admitted CPU peak B（非RSS） | 16833066 | 17328994 | scratch34304 + decoder4194304 | 原路径上界+tail scratch |
| temporary GPU B | 9023828 | 9023828 | 0 | refinement8224256 |
| GPU preparation fence wall ms | 1308.3 | 1266.5 | 128.6 | tail6.6 + refinement1350.7 |
| upload B | 28864512 | 28864512 | 7216128 | 28429056 |
| 首resident mip ms | 81.1 | 61.8 | 27.9 | 14.4 |
| 完整delivery ms | 2365.1 | 1927.4 | 1141.4 | 2709.6 |
| final独立page VRAM B | 7216128 | 7216128 | 7216128 | 7216128 |

PNG是lossless canonical参考，通过hard语义；BC5与Hybrid（tail mip5..11逐mip）此次High通过。该fixture Hybrid首mip胜出但完整加载更慢；BC5本地更快却比AVIF实际传输多2.11MB，不能只看decode胜利。粗break-even：完整BC相对AVIF本地节省1223.7ms，但多传2113417B；忽略RTT/并行/缓存时网络带宽低于约1.73MB/s即抵消该收益，不能当通用CDN结论。

补测131×67 NPOT/透明边界（all exact alpha保留）：AVIF/PNG/BC7+Zstd payload16444/25974/11540B，完整delivery177.9/170.4/85.5ms，首mip72.2/78.6/28.8ms；Hybrid14827B、163.8ms/8.7ms。BC/PNG/Hybrid此fixture High+tail逐mip通过。它说明候选可在特定图胜出，不掩盖既有normal/scalar fixture质量失败或完整纹理集合的不同成本。NPOT/gutter/alpha仍经实际ImagePages/原GPU evaluator，没有更小输入、删除mips或降低质量门槛。

固定Basis073eb6a的既有完整MR候选UASTC+Zstd/XUBC7/XUASTC分别3317186/3149718/3135207B，Native/WASI目标一致但High失败；WASI transcode约249.9/422.1/334.5ms、heap21102592B，module2348248B。它们没有通过浏览器生产部署闭包，不为失败方案增加生产codec。既有Zstd WASM70377B/fixed4MiB heap；image_decode WASM19226B不能冒充浏览器AVIF/PNG内建decoder或Spark全部module网络成本，未提供真实部署inventory的module总量记不可测。

生产决策：保留AVIF/PNG、exact raw/Zstd、原Spark BC4/5/7 residency，不升级ImageTextureProduct ABI、不保双codec生产路径。此次texture生产network/CPU收益为0；完成的是有证据的保留/拒绝决策。仍需在目标公网/设备和完整deployment许可/inventory上另行qualify候选，不从实验局部胜出自动迁移。

### 21.5 全场语义、Parent、GPU生命周期与成本

以下before是99662044 reviewed Release，after是本轮新source recook/复用原已认证完整image checkpoints；`--publish-only`没有重新跑High search，全部仍qualityEvaluated=false，不能升级High资格。全source无缩减，geometry/query/image/material/instance字节全部不变，只有locator metadata顺序造成几十/几百B差额。

| 源 / 产品 | Sponza | Venice | Dungeon | Sponza×100 |
| --- | ---: | ---: | ---: | ---: |
| source meshes / primitives / placements | 1/103/1 | 5/5/5 | 798/798/798 | 1/103/100 |
| source triangles | 262267 | 295600 | 72137 | 262267 |
| geometry prototypes / models | 45/45 | 5/5 | 798/798 | 45/45 |
| material definitions / binding tables / Model slot bindings | 3/25/89 | 1/5/5 | 2/24/798 | 3/25/89 |
| logical Instance rows / GPU physical rows | 45/103 | 5/5 | 798/798 | 4500/10300 |
| images / blobs=locator entries / shards | 69/2106/32 | 15/453/28 | 25/5942/32 | 69/4912/32 |
| before → after total B | 37462749→37462829 | 19050681→19050681 | 12717334→12717094 | 38440843→38440883 |
| geometry B | 8520787 | 9965367 | 2604930 | 8520787 |
| query B | 527955 | 626916 | 412280 | 527955 |
| image B | 27879381 | 8312823 | 7536840 | 27879381 |
| material B | 34159 | 10837 | 34208 | 34159 |
| instance B | 6480 | 720 | 157696 | 462600 |
| metadata / packaging B | 475515/18552 | 131954/2064 | 1684372/286768 | 997449/18552 |
| after bootstrap B | 1932137 | 394799 | 3164617 | 2184643 |

Instance/model行数相对本轮基线**不再下降**：Model V2此前已经生效，本轮不重复领取§20中10300→4500的收益；消除的是编译中仍必经的10300旧rows。小3primitive+普通node+EXT100-placement fixture维持1 Model/100 logical rows/3 slots，GPU300独立domain行不变。没有giant product、吞primitive、削弱fine culling或Query粒度。

`compare-offline-semantics`已比较全部源域与全部LOD：position F32、normal/tangent packed oct、tangent sign、UV0/UV1 half、color UNORM8、meshlet flags、LOD level/error F32、Query triangle identity、domain bounds、Material Product、F32 placement矩阵、flags、stable ID/source slot严格相同。四场景分别覆盖103/5/798/10300 domain placements和256518/295335/52680/256518 parent triangles。编码before/after容差0，无新量化。新增mask63 fixture另以authored canonical逐顶点核对leaf（oct1e-4、half现有相对半精度、color半UNORM8步长）；parent独立验证平面、法线、镜像UV1切线handedness与两套UV的镜像关系。WithUpdate独立优化position/attribute，错误的“parent UV必须等于新position/40且仅half误差”断言已按真实算法合同改为关系不变量，没有放宽现有生产质量预算。所有LOD exact comparison仍为0容差。

集中Native10契约通过。真实GPU：offline-semantic 100 logical/300物理域、3 material slots进main、main10/VSM300、Query3，query lease跨retire有效、reload成功，close后models/instances/metadata/locator/inflight全0、Geometry GPU allocations/bytes0、Texture allocated0。迁移后的offline-compiler通过6 GPU域/1 geometry Query域（相同内容去重但两个source/material槽保留）。Parent near/far/equal/missing/overflow/invalid等50个真实GPU handoff场景通过；旧fixture曾按过时48B meshlet/triangle bit16构造，改用当前44B生成ABI/bit8，生产shader/阈值未修改。

所有load helper都在16成功帧预热、48稳定帧采样后报告，而非四帧结论。完整场景单轮诊断：

| Load after（单轮，不是加载分布） | Sponza | Dungeon | Sponza×100 |
| --- | ---: | ---: | ---: |
| Range / metadata /实际请求B | 1138/257/6437882 | 6001/257/5367859 | 2893/257/3580794 |
| first geometry / texture / settled ms | 2506.9/2969.6/13948.2 | 11722.3/18902.9/23117.0 | 7402.1/8017.9/19101.4 |
| 稳定CPU P50/P95 ms（n48） | 3.8/5.2 | 4.8/6.7 | 9.0/10.1 |
| 稳定GPU native scope sum P50/P95 ms | 1.7198/1.9842 | 1.5258/1.7717 | 不可测：384 interval上限 |
| sampled JS heap peak / final B | 129921101/129921101 | 170048794/162011440 | 182026098/182026098 |
| charged CPU metadata B | 6269788 | 13518740 | 8179100 |
| registered GPU allocated / peak B | 301898029/323935117 | 104417085/120228581 | 405934929/407254737 |

更长settling/采样会流入更多页，故不能同§20四帧Range/heap相除得“退化/收益”。JS heap不是进程RSS，GPU数字是注册/估算allocated footprint不是驱动物理驻留，20ms首次resident采样不是精确GPU时间；完整GPU scope sum也不含未instrumented copy。Sponza×100产生497个native scope超出现有384 query-profile和512 span预算，全部GPU总和显式null并保留每个missing reason，未过滤掉失败帧来制造P95；没有为了本任务扩大生产诊断owner。其加载、48帧CPU、完整内容/生命周期仍真实验证，完整GPU P95须独立诊断容量工作后再测。

### 21.6 收口验证、失败与收益归属

fresh test build、engine typecheck、validation完整tsc、engine production build通过。最终9个直接相关contract文件34 tests，0 failed/skipped；Native pack三个契约文件中退休3项旧parser/mapper表示测试，保留Geometry source/range/pack6项并迁移flags到Model V2契约；clean-cut后计数见追加验证。真实GPU三个oracles通过，无pageErrors/runFailure；原宿主favicon403/Windows powerPreference warning仍保留。Runtime稳定帧不增加work，IO trace关闭无额外GPU资源。完整四场景all-page哈希闭包/Query/所有live streams/parent语义严格通过。未跑完整Zorah/Bistro、WAN/CDN、全部image High search或driver物理RSS/VRAM；不把这些未测项写成已通过。

失败原件留`.local/validation/offline-final`：首次DevTools128-frame store仍给128MiB超预算→只在验证host显式256MiB；Range fixture错误期待忽略不兼容alpha组的两个placements→明确正确4 rows；interleaved fixture遗留SCALAR count15越extent→修合法fixture count3；无EENGINE_FFMPEG拒绝transport→设置实际固定binary后运行；旧handoff ABI fixture错误→按当前生成ABI修；Sponza×100 GPU timing overflow→明确不可测null，不缩场景、过滤frame或宣称GPU通过。中断末轮contract日志没有最终计数不当作通过；fresh `completed-contracts.log`34/34及最终image/semantic targeted10/10才作证据。

原始文件：`scenes.json`、`*-exact.json`、`layouts.json`、`trace-venice-final.json.trace-0.json`、`repack-cli.json`、`replay-venice-authenticated.json`、`load-layouts-roundrobin.json`、`load-real-scenes.json`、`load-instanced-final.json`、`verified-{gpu,handoff,compiler}.json`、`completed-contracts.log`、`native-contracts.log`、`last-semantic-image.log`、`final-{typecheck,validation-typecheck,test-build}.log`、`production-build.log`。Texture新增`results-dungeon-metallic-roughness-bc-zstd.json`/`results-npot-vt-bc-zstd.json`，既有完整Basis多codec结果保持原日期和pin，不把WASI说成browser已部署。

收益拆分：旧展开删除减少编译中间JSON/矩阵/material映射，发布bytes基本0变化；Semantic Cache真正消除dead-only改动Canonical/LOD执行（0 vs1），struct bytes不变；Texture当前生产收益0，拒绝没有整体优势/质量资格的切换；Package真实小场景150→148 Range，Trace相对已有locality额外收益0。不能把原CAS dedup和§20聚合节省再算一次。剩余瓶颈是每primitive Native进程/metadata开销、重复CAS验证/IO、AVIF decode→BC preparation、GPU独立domain物理行以及renderer固定容量；trace不是万能求解器。Compact可以在这些稳定语义边界上另行设计，但本轮没有实施position UNORM16、UV量化、RDO或新lossy budget，停止在Compact之前。


### 21.7 最终clean-cut复查

提交前直接搜索生产消费者，又发现`assets.ts`公开的旧manifest parser/scene mapper和virtual-product-observer仍可绕过Model V2。现已删除两个Runtime文件及全部导出，OegPackProductAsset只保留纯Geometry Provider/Range/memory能力，不再保存manifest、自动请求scene.oescene或装配primitive场景；lab改为loadAssetRelease/activateCell，配原image kernels。原parser/mapper表示测试删除，pack/replay/range与cast/receive必要语义保留并由Model V2验证；history spec降为history，入口和source map更新。独立Native低级manifest仅为pack诊断，不进入runtime。此处不是为测试保留旧Production路径。

最终Native源重新构建（`closed-native-build.log`），PE重建工具hash变化记录`native-rebuild-identity.log`，新的14项Native/semantic/image小契约通过（`closed-native-semantic.log`）；这是source provenance/工具版本正常失效，不当作CAS产品差异。现有真实Scene页/所有LOD证据对应相同算法和生产payload，最后纯API删除后再fresh build/typecheck/相关契约与GPU闭环，不为已核对的相同payload重复全场重Cook。最终结果见clean-cut日志；任何未测项保留§21.5的资格限制。


最终clean-cut验证：`clean-cut-test-build.log`、`clean-cut-typecheck.log`、`clean-cut-validation-typecheck.log`和`clean-cut-production-build.log`通过；12个直接相关contract文件共**41 tests，0 failed/skipped**（`clean-cut-contracts.log`）。`clean-cut-{gpu,handoff,compiler}.json`三个真实GPU oracle均passed、pageErrors空、runFailure null；包含Model V2 lifecycle/final zero-allocation与50个LOD handoff条件。过时的3项manifest表示测试已删除，cast/receive flags现直接核对Model V2 Instance Product，不丢必要语义。最终纯provider不再发起implicit scene.oescene请求有明确负断言。没有把尚未完成的GPU计量/许可/WAN资格藏在“全部通过”里；§21.5不可测项保持不变。


提交前补充：Model编译现在显式校验并消费Prototype `materialSlot`，相同slot出现不同concrete binding立即拒绝；既有正常Model字节不变，`slot-contracts.log`9/9通过。纯Geometry Provider的implicit manifest负断言及Image冷trace/缓存诊断`review-direct-contracts.log`4/4通过。观察lab不在默认validation tsconfig include中，因此额外将其加入同一tsconfig构建Program，`observer-typecheck-final.log`通过；同时修其历史错误类型导入并把UI入口改成release.json。最初临时ts host用相对config路径导致WebGPU ambient types解析失败的日志保留，不冒充源码失败或跳过类型验证。文档链接/frontmatter检查通过。用户原有未跟踪`prototypes/`保持原样，不纳入提交。

## 22. Bistro Loader 后续单元（2026-11-03）

用户授权优化 locator 重读及串行加载链，完整场景/材质效果不变、SCGI off。本单元不改 pipeline 编译并发、IO 四 credit、8 MiB locator 预算或 cell 发布原子性，不 recook/repack。Local integration：复用现有 OELC sorted fixed-record 格式与同一校验规则，改为紧凑验证后页查找；复用既有 16-block/8 MiB activation window 及 readMany，窗口内依赖准备与 payload 读取重叠。无新算法移植或外部依赖。

Cost Card（实施前）：删除每页全 record Map/string/object 常驻展开，保留认证 binary、共享 shard 表，按需二分查找/解码；GPU bytes/ALU/samples/dispatch/submit 新增均为 0。CPU cold lookup 为 O(log N) hash 比较及一条记录解码；retained budget 保持 8 MiB，binary+shard 元数据明确计费。Bistro 256 页 binary 合计 1.70 MiB，对比旧 *8 计费 13.60 MiB；0/50/100% 重读消除对应固定诊断样本约 4571/2414/256 次 locator 请求，不承诺相同 wall 收益。模型窗口只重叠既有有界依赖，保留 IO=4、encoded<=64 MiB、payload window<=8 MiB；新增同时活跃模型任务<=16，失败必须等待窗口 drain 后释放引用，禁止半 cell publish。相较 sequential 必须验证峰值、abort/retry、共享 model/material reader、close 零 owner。

实施完成：

- `ReleaseLocatorPage` 复用原 OELC ABI、完整校验全部 shard/record（排序、prefix、u64 extent、kind mask、reserved、priority），持有独立 binary 副本；按需二分解码一条 locator，不常驻 per-record Map/URI/string/object。离线 `readReleaseLocators()` 复用同一 validator 后遍历，writer/planner 与 runtime 无第二套校验/格式。缓存按 binary bytes+512B 页/容器估算计费，保持 8MiB，并将命中刷新为 LRU；不是 measured JS heap。
- `AssetRelease.readMany` 在原 <=64 blobs / <=8MiB 中先解析位置、合并严格相邻 Range，保留每 blob SHA 验证，使用原 IO 四 credit 调度有界请求前沿，不 overfetch、整 shard 下载或无界预取。任何失败取消本批非共享 Range 并等待 drain，所有认证成功后才返回 map/observer event；调用者不能撤销共享 locator waiter 或别的 batch。
- `activateCell` 仍逐 cell 原子发布，原16-block窗口内先批量读取未加载的 Model Product，和 instance payload 并行；再准备至多16个模型依赖，按原 block 顺序建立 InstanceSets。窗口 allSettled 后统一检查、失败 rollback，保留 source ID/transform/flags、material/geometry 引用与 epoch 检查。**不增加** IO credit；这里是使用既有16-block前沿消除 model 逐个 await，不是无限加并发。Model JSON 在单独 readMany 内<=16x256KiB=4MiB，instance payload<=8MiB，两个完成 payload 合计上界12MiB（旧约8MiB+单个256KiB）；并发模型所需源 metadata 仍受原geometry/image各64MiB预算。以上额外短期存活成本明确，不称为零内存税。

架构复查：保持唯一 release source/ModelAsset/ScenePublication/GPU owners；无新 GPU 缓存/submit/readback、无生产 A/B/fallback、无格式更改或 recook。紧凑查找以 O(log N) CPU 比较/单行解码换掉反复 I/O/全页对象展开，0%消除重读场景保留这项lookup税但省常驻展开；容量仍允许真实 LRU 淘汰。错误、共享取消、关闭、失败重试、retirement drain 都有直接回归。没有把 future native compile 提前实现到本单元。

验证：fresh `node tools/test-build.mjs`及identity核对通过；examples完整tsc通过。locator/range/activation/products与SCGI默认关闭共 **17/17**（含超过8MiB后的真实淘汰、命中刷新与close归零）；额外现有 `offline-semantic-optimization` 的 compatible primitive/100 placements/3 slots消费者 **1/1**。新增重读/range回归用测试专用ESM loader替换本单元前3个冻结模块，原实现的4项当时范围检查中 **2/4失败**（prefix重读、range峰值只用1credit），当前对应4项通过；随后补充的淘汰测试当前也通过，未改生产切换路径。完整场景GPU两轮成功、155 pipelines/0 failed/0 SCGI、远近景截图检查；正常释放texture owner与geometry bytes归零。

本机同探针/完整场景对比（1280x800 DPR1 scale1、相同source hash/132材质/1269 Products/2,829,226源三角形、相同相机与VSM/Ultra AO/SSSR/FSR3配置；SCGI off）：

| 指标 | Before 1 | Before 2 | After 1 | After 2 |
| --- | ---: | ---: | ---: | ---: |
| firstUseful（秒） | 56.924 | 51.868 | 31.944 | 39.606 |
| catalog ready -> cell全部激活（秒） | 29.174 | 25.601 | 7.073 | 7.791 |
| Renderer.prepare（秒） | 24.594 | 24.202 | 22.066 | 29.555 |
| 激活阶段locator requests | 4574 | 4574 | 256 | 256 |
| 激活阶段locator body bytes | 32,015,944 | 32,015,944 | 1,782,824 | 1,782,824 |
| 激活阶段shard Range | 5284 | 5284 | 5281 | 5281 |
| 激活阶段shard body bytes | 7,929,452 | 7,929,452 | 7,929,452 | 7,929,452 |

样本均值firstUseful 54.396->35.775秒（约34.2%减少），activation 27.387->7.432秒（约72.9%减少）。Locator全集只请求一次，binary合计1,782,824B+256x512B=1,913,896B（约1.83MiB）计账工作集即可保留，预算未扩大；模型批读取在现有physical layout仅多合并3个Range，不夸称其单独大幅减少shard请求。剩余5千多个小Range尚未消失。两项优化联合实施，未测各自独立wall贡献。

限制：before-before-after-after、非驱动冷缓存隔离/交错多轮，后台应用未清空，不提升为正式performance qualification。四轮source/camera/effects/quality/fullGeometrySettled/0 errors/155 pipelines由`compare.mjs`自动等值检查；pipeline累积编译时间存在83.1-124.8秒波动，不能把prepare变化归给loader净收益。firstUseful不等于全质量settled或presented time，本单元不承诺完整settled加速；原两轮67/75秒仍留历史，不用它们当本次同条件baseline。

原件在`.local/bistro-loader-2026-11-03/`：`before-{1,2}.json`、`after-{1,2}.json`、`comparison.json`、`after-release.json`、远近景PNG、测试/构建日志、`*.before.ts`冻结源及测试专用loader。最初新增test的Buffer.slice别名导致重试读坏、snapshot字段误用matrices分别归为fixture错误，改用独立Buffer/真实transforms+flags并重跑，原失败日志保留；没有放宽production断言。上轮浏览器加载中途Release的pending-mutation风险不属于这次正常释放通过，不宣称已解决。本单元到此停止，后续native pipeline编译优化未启动。

<a id="startup-results"></a>
## 23. Dungeon 默认启动优化（2026-11-04）

授权A→B→C→D→E；GI默认关闭，未改渲染算法、采样/材质/几何精度、效果配置或场景范围。基线HEAD `3085785c`，保留同会话已有GI面板改动。实现：

- A：32-block/8MiB instance frontier，分层batch读取Geometry Product/metadata；Release复用`imageRanges`有界gap并逐blob hash，4 IO不变。Compiler、composition和repack的`assignActivationFrontiers`使model/descriptor/metadata/instance及bootstrap G/Q按消费批次聚集，G/Q access unit保留。普通`read()`不增加共享payload缓存。当前Dungeon通过release-only repack发布，无recook。
- B：最多16任务/8MiB估算的跨Product Worker envelope，真实结果session/epoch/task逐项核对后才授予provenance；每页原decoder/query校验/resident attributes全部保留。decoded/input/descriptor clone credit、独立session取消、compound sibling drain及Worker重建有针对性检查。几何只合并相邻范围，metadata overfetch最多12.5%。
- C：初次admission新增独立metadata-ready通知，只将已验证descriptor/appearance用于真实candidate编译；GpuRenderWorld延迟geometry bindings与实例化到最终finish，完整activation/native ready前不发布。material/view/VSM/AO/SSSR与activation IO重叠，不新增投机shader变体。后续revision仍等完整activation再替换旧part；提前part失败/取消必须撤回且只归还一次shared引用。等待content期间继续服务既有capacity事务，不排到自身publication tail后。早期试接曾因提前暴露bindings破坏容量边界，最终以延迟绑定闭合，不恢复该试接。
- D：hidden image record最多16项/command，scratch满先完成fence后重试，最终publication前排空；submit从168降到11，不改Spark内核或mip/tail集合。Native准备失败先drain所有reader再abort，旧device epoch的异步drain不得创建/清除新batch。
- E：framing/camera/resize在加载期建立，RAF只处理输入、不提交空画面，完成后保留最新camera；进度区分首帧等待与geometry/VT/VSM补齐；删除共享loader伪造的细分时间，保留真实catalog/activation/publication边界。

来源/成本：本地工程集成，区间规划直接复用本仓库`ImageTextureDelivery.ts::imageRanges`，codec/LOD/Spark等既有pin与许可不变，不声称新算法移植。无新增每帧ALU/sample/atomics/readback/dispatch。Metadata useful≤8MiB/fetched≤9MiB，overfetch上限1MiB；无合并收益时仍支付有界sort/descriptor开销。Worker聚合增加有界clone与encoded副本，纳入原400MiB temporary/16MiB encoded/64MiB ready信用，最多4路envelope；无收益时不增worker并发。16-record batch提高同时busy scratch（本样本约11MiB RGBA、0.65MiB block scratch，原scratch硬上限未变），换掉157次submit/fence；无质量/净收益阈值推断。

架构复查发现并实修：加载中destroy曾报`GpuScene cannot be destroyed during a pending mutation`，改为Renderer记录当前publication command并在shutdown先abort，再销毁GPU owners。metadata owner可提前存在后，Product release/retire不能再用owner存在推断activation已drain，现始终等待create结束再归还allocation；无active的bindings拒绝不得改变bootstrap容量状态。完整场景读取中/准备中取消复跑通过，geometry分配归零。新测试首次期待pageLocation=null实际为undefined、遗漏fixture abort事件归为测试错误；补断言后发现提前bindings副作用导致重试等待capacity，按上述生产根因修正，未放宽语义。

验证：fresh `build:test`、engine与examples全量tsc、Dungeon production build通过（保留既有Zstd node:module browser externalization warning）。此前Range/activation/Worker/scene/texture/VT **26/26**；最终early-C相关五文件 **61/61**，另Range/activation/Worker/Model/GI面板 **27/27**（含重复Model测试，不相加为独立总数）。新增测试覆盖metadata不授予GPU-ready、初次activation失败/取消/retry、replacement保旧part、延迟实例化abort/finish及late capacity无自锁。真实`source-lifecycle` GPU oracle最新通过（publication/frame abort、late withdrawal、prepare期间release、same-facade device recovery；保留host favicon403，runFailure null）。`image-texture-residency` oracle未通过，原因旧`.local/extreme-web-asset/e1-fixtures/*`目录缺失/transport失败，无GPU错误，未删断言或改fixture路径掩盖。完整Dungeon最终两轮正常、相机/resize/释放通过；额外加载期drag/resize保留到ready、Appearance编译3.76/3.81s启动而activation Worker约6.56s仍完成，证明重叠确实发生，不等于所有texture数值/完整画质资格。

| 指标（导航起点） | 默认GI-off优化前1/2 | 当前1/2 |
| --- | --- | --- |
| catalog ready→cell activation（duration） | 本轮详细探针9.65/7.70s | 1.49/1.42s |
| 首个完成帧（navigation clock） | 轻量探针19.84/16.65s | 10.07/9.69s |
| view-settled（navigation clock） | 22.98/19.83s | 14.36/13.99s |
| activation Worker消息/页 | 801/801 | 51/801 |
| hidden image submit | 168 | 11 |
| geometry Product | 801 | 801 |
| API resource accounting peak | 约505MB | 505,066,241/505,065,761B |

Chrome156 headless/GTX1650Ti4GB/1280x720 DPR1/scale1；source hash `c46457ba...8613c00`、86,875 triangles、完整Dungeon+playground、主相机及VSM/Ultra AO/SSSR/FSR3一致。最终两轮asset响应2062/2065，body约5.77/5.86MB；窗口含settled后交互，不当严格同窗网络速度。Scene BlobID保持`0d804a3e...126d75a`，release repack ID `33aa848d...58b04`；所有blobs/product identity不变。没有清驱动shader缓存、冷热隔离或正式P50/P95，前后探针不同，时间仅诊断趋势，不给正式提速百分比。最长main longtask469/491ms，未发生GI-on的秒级BVH任务。117条pipeline累计compile约51.4/51.0s是并发任务时长之和，不是51秒wall；view准备约3.74/3.51s启动，约9.62/9.28s完成，编译仍是剩余关键成本，未声称秒开。

原件`.local/startup-analysis-2026-11-04/final/`保留前段结果及失败image oracle；`final-early-c/`保存最终source-lifecycle GPU、取消、加载期输入/编译重叠、61项测试及production build，`final-stable/`保存无并行build干扰的最终两轮JSON/PNG/summary。此前最短8.75s样本不挑作最终代表；另一次HMR期间导航前置延迟较大仍保留。A→E工程单元至此闭合，不代表所有启动成本清零；GI启用/BVH/编译OOM仍在下一专项边界，未启动算法修改。

## 24. 大 LOD domain 离线容量闭包（2026-11-04）

完整 Zorah 重 Cook 的真实失败：最大 primitive mesh 2018/primitive 0，32,054,609 triangles，在 `WriteCookedGeometryDomain` 的固定 512 MiB 文件门限失败；当时 Native peak working 16,482,590,720 B、peak commit 18,365,177,856 B，没有触及其 22 GiB 进程限额。2,219 个任务完成后调度器停止，旧模型、旧发布包和原始失败保留在 `.local/zorah-recook-20261104/`，不能把这些任务计为完整发布成功。

Local engineering integration：复用当前 `CookGeometryAssetV4`、`OELOD001` reader/writer、`WritePack` 以及既有 Windows Job Object，没有新增/简化 LOD、压缩、页或 query 算法。增加显式 `--domain-bytes`（Native）/`domainCapacityBytes`（Offline API）/`--domain-gib`（range CLI）；默认单域容量仍为不超过 Native 预算的 512 MiB。`prototypeTargetBytes` 是常规聚合目标，默认不超过域容量的 512 MiB；大于目标但不超显式域容量的 domain 独立成组，不再被 Native 聚合门限二次拒绝。三处执行点共同消费显式容量；缓存命中也校验当前容量。进程 commit limit 与文件字节准入分开，文件字节不冒称 RSS 上界。

Writer 在创建输出文件前按 64 位受检加法计算完整序列化长度，逐数组保留 u32 数量约束；reader 保留文件 extent、truncation、格式、层级、meshlet、source correspondence 与尾部校验，修正 group 的最小序列化 stride 为 24 B。`OELOD001` 和 OEGPACK5 的字节布局、page size、材质/实例语义不变。`geometry-cook.json` 记录 memory/domain/grouping 三项准入值。Runtime GPU/CPU metadata、frame capacity 和模型质量均未改。

Cost Card：GPU bytes/ALU/samples/atomics/dispatch/submit 新增均为 0；合法 domain 的磁盘/产物字节新增为 0。Writer 新增 O(groups) 的长度预检，删除超过门限时无效写出的最多 512 MiB 中间文件；新增少量标量配置。大 domain 必需工作由显式准入允许执行，不宣称性能优化。其组装仍有 decoded/encoded/output 暂存，保留独立 Native hard process limit 和整机内存调度，不能通过无上限并发规避。Native binary hash 正常失效旧 CAS action，不伪造旧 receipt 以复用；不同限额下的合法结果 byte identity 保持，不把限额加入几何 recipe。

验证：本次新 Native 构建通过；`offline-semantic-optimization.test.mjs` 9/9 通过，覆盖既有 Model/LOD/源身份语义和新增 capacity singleton/cache-hit/writer preflight/assembly aggregate 断言；随后补充零容量、超进程容量用例的 targeted test 1/1 通过。字节对照验证容量不改变 domain payload，最小损坏输入检查未放宽。没有更改 TS/WGSL，不重复全 Renderer build/GPU 性能验证。

大输入验证和全量重 Cook 由 `.local/zorah-capacity-fix-20261104/` 串联：先 mesh 2018，24 GiB Native commit/4 GiB domain file 准入；正式 assembly 回读与 Native 全页验证、统一发布/size accounting，再由 `verify-offline-scene.mjs` 通过真实 WASM/生产 resident validator 检查所有页、完整源叶三角形和 placement 覆盖。只有该阶段通过且 producer hash 未变，才允许 8-worker 全场景前处理及正式发布；最后独立全页验证后才标记 complete。任务有整机约 70% 内存目标，其他应用已占用过高时等待，不关闭用户程序。本文记录代码与小输入验证，**不预先声明最大 primitive 或完整 Zorah 已通过**；真实结果读取该目录 gate-status/largest-verified/status/原始日志。没有运行当前完整场景 GPU 加载或帧率验证。

### 24.1 源读取慢诊断与续跑（2026-11-04）

用户随后要求用机期间最多两个计算进程、直接启动而不再等 70% 准入：本地调度改为最多 2 worker、BelowNormal、4/16 logical CPU affinity，最大输入先单任务；保留 24 GiB Native commit 和资源危险水位保护，不关闭其他用户程序。旧的 canonical-only 重复读源进程已停止，原日志保留。此前 `largest-cooking` 标签包含 catalog 阶段，不能据该标签冒称已进入 LOD。

源码核对 `hashFile` 原来使用 Node 默认 64 KiB read stream；catalog 构建先完整 SHA-256，再由 `assertSnapshot` 重新完整扫描。硬件核对 D 为 ST2000DM005 SATA HDD，诊断时磁盘忙碌度约 97%，另有 Rust 编译等进程 IO；不把它们关闭或更改优先级。Local engineering fix 将顺序 hash 分块改为有界 4 MiB，按 AbortSignal 取消，完整字节和 SHA-256 保持；增加可选 source-hash/native-catalog/source-recheck 阶段、bytes/elapsed/EOF 观测，不删除第二次校验，不增加缓存或跨阶段信任路径。每个活跃 stream 暂存从默认约 64 KiB 增到约 4 MiB 级；调用方并发有界，GPU 成本 0，不能当整 Renderer FPS 改善。

同一首 64 MiB 暖缓存、同低优先级/affinity 的四次观测：64 KiB 分块 96.46/100.91 ms，4 MiB 分块 46.93/50.16 ms，四个 SHA-256 完全一致。修复后完整 10,001,629,940 B BIN 的 initial hash 8.418 s、recheck 8.658 s，已进入最大输入 Native canonical，随后进入 `--domain-output` LOD。原二十多分钟窗口受文件缓存、重复 reader 和 HDD 外部写入影响，不将这些不受控条件折算为新实现的净提速倍数，也不能据此定位所有延迟为某一个原因。原始诊断和新鲜进度在 `.local/zorah-capacity-fix-20261104/logs/`；尚未产生完整最大输入成功资格。

`asset-compiler-store.test.mjs` 和 `offline-catalog.test.mjs` 合计 9 tests 全通过，包含跨 4 MiB 尾块/空文件/二进制 SHA 一致、EOF progress、取消、缺文件错误，以及源更改/实例依赖拒绝和已有 CAS 生命周期。Native 没有重建，内容 key/receipt/格式不变；已有本次合法 action 可直接复用，未伪造上轮其他 cooker 身份的 receipt。

<a id="prepared-assembly-repair"></a>
## 25. Zorah 准备完成后的重复扫描修复（2026-11-05）

原始结果保留：本地 run 的3163个 canonical/LOD preparation task 于07:03完成，随后 supervisor 调回完整 `compileOfflineGeometry`，在真正 prototype assembly 之前串行重算源 accessor semantic hashes，并通过 action load + 显式 blob 调用对 canonical/LOD 各完整读两遍。09:09暂停时主进程累计读取302,305,216,508B，release目录仍空；累计读取包含此前 catalog 阶段，不能全算作本次组装。先前EPERM与PowerShell/WMI监控失败仍保留在原日志，不能由这次修复追认为成功。

暂停保留全部 `.local/zorah-capacity-fix-20261104/jobs/`、CAS、Native binary与原状态归档。旧run supervisor、start/resume入口已明确拒绝重新执行。一次性本地 metadata converter核对旧manifest、原任务membership、固定Native/policy与任务引用，转换为v1 checkpoint；转换计划不重复读取CAS receipt或payload。CAS receipt、recipe与canonical→LOD引用由正式恢复consumer在新鲜source验证后统一认证。新恢复仍由普通 `readOfflineCatalog` 获得新鲜sourceSnapshot，严格匹配checkpoint后进入同一生产assembler，不再调用import/LOD producer或逐accessor语义哈希。

生产变更：`AssetCompilerStore.actionMetadata` 明确只读取并校验receipt、ActionKey与输出extent/identity；原 `action()` 仍验证所有输出，不改变常规cache-hit拒腐败语义。`prepareOfflineGeometry`输出完整绑定的checkpoint；`assembleOfflineGeometry`消费它并拒绝task/source/cooker/recipe/LOD依赖或容量不匹配。Canonical只消费元数据；LOD在实际消费处全哈希，Native只读同CAS hard link，保留原分组、native pack与全量发布路径。metadata、LOD bytes与prototype完成数均有进度回调。新run工具默认只展示成本计划，`--run`才启动组装；停止标记、20GiB磁盘余量、86%整机物理内存保护和Native 24GiB/4GiB domain上界保留，不增加每任务PowerShell监控。

复用/来源：本轮为Local阶段衔接，直接复用既有Native canonical/LOD/`--domain-list` assembler、source snapshot、CAS receipt和最终WASM/resident验证；不新增或简化几何算法。具体既有来源与许可证沿用[来源账本](../porting/renderer.md#prepared-checkpoint-local)，没有新来源adoption声明。Cost Card见[设计§21](../design/eengine-offline-asset-compiler-2026-11.md#prepared-assembly-contract)。不对尚未完成的Zorah发布、I/O总量或墙钟提升授予资格。

集中验证：3个直接相关contract文件20 tests，0 fail/cancel/skip，约59.08s，原日志 `.local/zorah-capacity-fix-20261104/logs/checkpoint-repair-tests.log`。checkpoint恢复与独立fresh编译的全部pack字节、prototype与placements一致，并由独立 `verify-offline-scene` 完整WASM Geometry/Query/leaf/placement链通过；删除无组装consumer的canonical payload后仍通过。覆盖source/cooker变更、缺失/错序task、篡改checkpoint、消费LOD同长度损坏与恢复、校验中abort及retry；原store跨进程kill recovery、完整6 live streams/parent LOD、属性DCE、material/placement隔离、分组/capacity与source publication race回归通过。JS syntax检查通过。未改TS/WGSL/C++，未重建全Renderer或运行GPU/FPS；未启动修复后的全Zorah，不能把小输入验证或metadata计划记为全场成功。

2026-11-05 11:53继续授权：先前小输入和metadata计划不改变暂停事实；本次才启动修复后的完整Zorah。新增独立prototype有界并发与memory admission，默认API仍1，显式assemblyConcurrency/`--assembly-workers`可设置上限。相同CAS现存assembly key只改变资源预留分类，不省略输出验证；消失时fail closed。并发任务由独立signal-bound store/Natives执行，失败取消并排空，按原group顺序确定性合并，无部分场景发布。新run采用24GiB总Native预留、13/16 affinity、BelowNormal、86%物理内存stop与20GiB磁盘余量；来源快照只由这一个owner构建，不再每worker重复全源hash。state区分preparedCompleted、实际组装completed/total、active groups、LOD完成字节、pilot与后续publishing/verifying，prepared100%不冒充cook complete。

本轮最终四个直接相关contract文件28 tests，0 fail/cancel/skip，36.48s（`logs/assembly-concentrated-final.log`）；包括真实2 Native工作重叠且与串行pack逐字节一致、scheduler ordered结果/commit上限/失败drain、pilot输入预算与有效产物复用、缓存action消失禁止低预算重建。先前3项Range测试Windows启动码0xC0000142的失败原日志保留；同一冻结Native binary本轮三项全部通过，不据此捏造OS根因修复。syntax和`git diff --check`通过。无TS/WGSL/C++修改，不为本轮重建全Renderer或运行GPU/FPS。

完整任务PID27220于11:53启动，首先新鲜校验source，之后认证全部checkpoint/action metadata。11:56已完成source校验、进入metadata阶段；此时没有宣称pilot、最终pack或完整Zorah通过。pilot最多256MiB LOD/10分钟，生成的CAS产物留给同一完整组装，按实测选择1/2并发。profile只能给Native+CAS阶段观测估计，物化/发布/独立最终全页验证仍待实际完成，不给整流程固定结束时间。实际结果以该run的status、原日志与最终verification为准；旧cooked完整包48,816,885,070B仍保留，95,188,880,132B canonical和79,423,979,724B LOD是本轮中间产物，不冒称最终包大小。

### 25.1 撤销后的恢复与续跑（2026-11-05 下午）

用户确认误撤销了上午未提交的改动；15:30 的启动在 producer 文件身份检查处因 checkpoint 模块缺失退出，未启动 Native assembly。该次失败和之前停止于 681/3152 的状态均保留，没有删除已完成 CAS。按原操作记录恢复 store 元数据接口、完整 checkpoint 校验、唯一 geometry assembler、bounded scheduler、官方 Range CLI 与对应测试；没有重写 Native 算法、改 producer binary 或降低最终验证要求。

恢复后同四个 contract 文件重新运行 28/28 通过，0 fail/cancel/skip，35.23s；新日志为 `.local/zorah-capacity-fix-20261104/logs/restored-assembly-tests-20261105.log`。测试重新覆盖双 Native 任务重叠与串行产物字节一致、损坏输入、源身份、取消重试、内存预留与缓存消失拒绝重建。未改 TS/WGSL/C++，未运行全 Renderer/GPU 验证。

本地恢复入口保留已有通过资格的 1/2-worker pilot 作为最多 2 个并行任务的配置依据，不用已缓存的四个 pilot action 再做冷吞吐比较；这不是新的性能测量。仍受 24GiB 总 Native 预留、13/16 affinity、BelowNormal、整机内存和磁盘余量保护；`retainedCompleted` 区分此前保留的任务数与本进程重新认证的完成数。完整源重新认证、消费 LOD 与已有 pack 校验、发布及独立全页验证仍执行；完整任务完成与 ETA 仅由实际运行结果决定。

20:15 用户明确要求闲置电脑期间提高并发，按约 80% 逻辑 CPU 上限运行。旧进程于 3083/3152 时通过 STOP 主动取消并排空在途 Native；该次 AbortError 属于配置切换取消，原状态与 CAS 保留。仅将本地启动配置改为最多 13 个独立组装任务、Normal priority 与原有 13/16 affinity；24GiB 总 Native 预留、单进程上界和整机保护继续约束实际准入。Native `WritePack` 内部仍单线程，没有改算法、binary、recipe 或生产模块；不将亲和性/任务数上限冒称实际 80% CPU 利用率或已证实提速。续跑仍从新鲜源/检查点及已有 action 输出认证开始，保留全部已提交缓存与最终发布/验证。此配置修改只做脚本语法/参数检查，不重复已通过的算法测试；实际加速程度与完成情况以新运行观测为准。


<a id="offline-parallel-publication-execution"></a>
## 26. 发布与最终校验并行闭包（2026-11-05 夜间）

完整Zorah的3152/3152组装已完成；geometry-cook.json/source-map.json于20:46写出，旧PID29912进入publishing。用户21:17再次指出后续串行：assemblyConcurrency只约束Native assembly，compileAssetRelease仍逐页await“scratch→put→hash/copy/fsync”，verifyAssetRelease逐blob随机读且重复整shard哈希，accounting和最终解码也都串行。现场6/15秒短采样分别约1.4/15.1MiB读取、0.69/7.57MiB写入，CPU时间很少；这些短窗口不是完整阶段吞吐，也不能据它们线性给全场ETA。发布确实有IO和临时文件更新，原任务不是死进程。

在隔离副本构建并核对新闭包，原任务继续运行至切换前。只改离线工程调度/数据来源：持久Native pack的build-scoped CAS slice→有界并行shard copy→单遍每shard且逐block完整SHA/ownership校验→原子root；putBytes保留CAS落盘完整性。最终完整统计和验证按独立Geometry Product分给最多13个真正Worker，完整WASM解码、Query、resident attributes、每个source leaf的唯一/完整覆盖及全局placement/stable IDs均保留。具体owner与Cost Card见[设计§22](../design/eengine-offline-asset-compiler-2026-11.md#offline-parallel-publication)，来源映射见[本地账本](../porting/renderer.md#offline-parallel-publication-local)。没有改C++/WGSL/TS、cooker binary、codec/profile或质量范围。

readAssembledOfflineGeometry共享唯一分组/字典/placement逻辑，从已完成receipt和producer JSON恢复发布输入，不再回到Native assembly或重验全部canonical/LOD payload。source、tool、recipe、task顺序/完整覆盖、材质slot、pack字典和source-map仍核对；pack内容在发布实际消费时认证。新本地resume-publication入口仅接收已停止且完全组装的run；保留3152完成数、原CAS、旧partial和失败日志，配置4路I/O与最多13CPU workers、13/16 affinity、Normal priority、86%整机内存和20GiB磁盘余量保护，source/producer复核仍在唯一root提交前。

验证：既有store/checkpoint/semantic/Range与新增发布并行合计34个唯一测试，另2个planner/physical-layout测试，共36项相关用例已分别通过。新6项覆盖1/4并发发布全部runtime文件字节一致、durable slice与独立blob的release字节一致、篡改parent payload拒绝并保留旧root、13个真实线程与原串行WASM/resident/Query/leaf/placement结果一致、完整统计串并行一致、worker取消/排空/retry、跨4MiB窗口、已组装恢复字典一致与篡改/缺placement拒绝。原始集中日志publication-concentrated-candidate.log保留33/34及隔离junction下vendor路径断言失败；该原断言未放宽，使用--preserve-symlinks单独重跑原六live streams用例1/1通过。新13线程/窗口用例6/6见publication-13worker-final.log，planner 2/2见publication-planner-final.log。最初candidate路径/参数错误及修复前失败也保留，不能把它们追认为通过。

语法、集中架构review与直接链接核对按最终部署代码完成；没有重建全Renderer或运行GPU/FPS。小输入通过不代表完整Zorah发布/统计/最终验证已完成；真实当前状态只由run/status.json、阶段进度和logs/full-verification.json记录。发布阶段现在明确区分pack认证/页范围登记、实际shard bytesWritten、物理closure校验与CPU统计/解码进度，不能用页范围登记或assembly100%冒称cook complete。


### 26.1 完整 Zorah 发布结果（2026-11-06）

本次 publication-only 恢复进程于 2026-11-05 22:35 启动，2026-11-06 02:13:34 完成，约 3 小时 38 分钟；不含此前 Native 前处理、组装和旧发布尝试。3152/3152 Geometry Products、254235 页、19055 个实例、141 个 cell 全部完成。最终 WASM 解码、Query/resident 检查、1627207159 个源叶三角形完整覆盖及全局 placement/stable IDs 通过；accounting 与最终校验各实际使用过 13 个 Worker。原件为 `.local/zorah-capacity-fix-20261104/status.json`、`logs/full-verification.json` 与 `logs/publication-20261105-223521.out.log`。

Release ID 为 `4040a784928c4ae97acd3cf53510cf69510ec19f6595f0c032c57d97474999a0`。最终运行闭包为 42681354305 B（约 39.75 GiB）：2571 个 shard 共 42633707729 B、256 个 locator 共 47599944 B、root 46632 B；共 2828 个运行文件、521293 个去重内容块。几何/Query 页范围登记的实际编码字节为 42049877297 B，不能把旧 compressedPageBytes 指标当成 G+Q 总量。报告、Native pack、CAS、canonical/LOD 中间产物不是运行依赖。

此次完整运行证明发布与数据校验完成，不构成净提速或 GPU 画质/工作集资格。Model/Instance/Cell 等小产品写 CAS 的循环仍串行，曾造成长时间等待，不能称所有发布阶段均已并行。`qualityEvaluated=false`；没有重跑全 Renderer、场景加载/画面或 FPS 验证。

合并验证（2026-11-06）：拉取远端 master `5f977cc0` 后，cook 代码逐文件恢复；唯一冲突为来源账本的并行追加，保留两边记录。使用与完整 Zorah 相同且 SHA 已核对的冻结 Native 程序，store/checkpoint/publication/semantic/Range 五个 contract 文件共 34/34 通过，0 fail/cancel/skip，46.47s；日志 `.local/git-sync-2026-11-06T01-16-18-928Z/merged-cook-tests-frozen-native.log`。首轮误用默认目录旧 Native，因不支持 `--domain-bytes` 失败，原日志保留为 `merged-cook-tests.log`，未修改断言或 production 行为规避。远端未更改资产/加载器及 Native 源码，本轮未重建或重新验证其无关 Renderer/GPU 改动。

### 26.2 完整 Zorah 分片容量失败与恢复纠正（2026-11-09）

原run `.local/zorah-full-20261108-01`于11月8日23:51在发布layout失败：3163个LOD、1246个assembly已经完成，237734页G/Q登记50942703117B；未写出完整release，不追认为成功。检查全部已组装pack，超过默认16MiB目标的metadata有3个：mesh2018/primitive0为20255488B，mesh1967/0为18962688B，mesh2023/0为17807872B，均小于64MiB真实硬界。不是页G/Q容量不足，不需要改变LOD/recipe、属性、Exact Query或场景成员。

`package-access-units::packAssetAccessUnits`区分物理目标与硬容量：大unit独占有界shard，普通unit维持next-fit；超64MiB报告确切unit/blob extent并拒绝。planner所有cost/affinity/locality/trace候选及composition/repack共同消费；writer、locator、runtime ABI不变。`readAssembledOfflineGeometry`直接复用既有source-index/LOD receipt认证及prototype merge，补齐无checkpoint的pipeline恢复；authored cohort/helper与正常compile共享，不再假定一个pack等于一个Model prototype。Range入口`resumePublication`和CLI`--resume-publication`只恢复完整场景，不允许隐式Native rebuild；发布完整pack/页/shard验证及独立验证保留。来源为本地工程集成，无新增上游算法或许可变化。

针对性首轮10/10通过：真实20255488B Blob写出、locator/完整hash验证；16MiB目标/64MiB边界/成对GQ；大unit前后普通unit不混装/无漏工作；旧root原子保留、失败drain/retry；无checkpoint多Model恢复、产品ReleaseID一致、source/tool/字典/placement变更拒绝和取消后retry。后续相关回归及真实续跑结果依据新run记录，不以这些小输入测试冒称完整Zorah已发布、画质或性能已通过。原失败、CAS、Native products及原source保留，无目录清理。

相关回归22/23通过，另一次最终针对性10/10通过（resume用例两组重复，不重复计独立覆盖）。唯一失败为`asset-release-products`的replayable geometry运行时读取用例：Node宿主缺少Dedicated Worker初始化能力；未修改runtime或放宽断言。语法与diff检查通过。新后台run `.local/zorah-full-resume-20261109-01`于00:19:33启动（PID43504），`2026-11-08T16-19-36-202Z`输出日志于00:21:09确认1246/1246组装字典恢复，00:22最新心跳完成88个pack认证；尚未完成最终发布/独立验证。只执行现有pack认证和发布链，runner显式拒绝Native import/LOD/assembly compute租约；旧失败run未覆盖。原失败及当前验证分类保存于新run的`validation-results.json`，不是性能资格。

### 26.3 8K 离线图片的重复内存纠正（2026-11-10）

Island Tree 完整输入的 VT fixed cook 在第五张图触发真实物理内存压力停止，原记录保留于 `.local/island-tree/official-pressure-failure.json`，不追认为通过。更早试验的伪内存探针和推测 alpha 已拒绝；新源使用 Poly Haven 同名资产的官方 8K `leaves_alpha` PNG，固定 MD5/SHA256，数值 UNORM16→UNORM8 后保留 BLEND，没有阈值或颜色推断。独立流式 PNG16 解码与几何/全部图片 extents 对照记录在同目录；这是本地资产准备，不是新的渲染算法采用。

修复只在既有 Offline Image owner：`prepareOfflineImage` 从缓存元数据决定是否需要加载 decoded pixels；仅在 mip action 实际执行时读取原图，fresh 生成的完整输入直接交给原 consumer，不再重读。CAS/Sharp/Native resampler 返回的独占 Buffer 用普通 Uint8Array view 持有，去掉整图复制，同时保留 Uint8Array.slice 的复制语义，不把 Buffer.slice 的别名行为带入 canonical cooker。原 Native resampler、AVIF、Image5、全部 mip/normal/alpha/通道、source hashes 和缓存失效规则保留；没有新 codec、Runtime owner 或来源 adoption。

Cost Card：8K RGBA base 为 256MiB、完整链约 341.33MiB。缓存命中不再额外加载 base；每次 readMips 不再复制完整链；fresh 路径不再重读该链。Native 半尺寸 RGBA 输出不再额外复制 64MiB（第一层）。这些减少项在不同生命周期重叠，不能相加当作实测峰值；新增仅固定大小 view/引用，GPU 与稳定帧新增成本为零。实际任务仍单图、真实内存准入与压力停止，不能把显式调低系统保留量当作减少工作集。

随后真实压力停止在 5/9，原始失败保留为 `official-pressure-failure-2.json`。`ImageTextureCook` 对 source/coverage mip 的 WebCrypto SHA-256 改为逐层等待，避免整链同时复制进入 WebCrypto；输入 snapshot、摘要、顺序、recipe 与编码不变。本地单图 worker 在 canonical 返回后回收可达域外的暂存，并在每张图后退出；没有替换内存提供者、削减 mip 或放宽危险水位。

`build:test` 通过；`offline-image-actions.test.mjs` 与 `image-texture-product.test.mjs` 合计 10/10 通过：source 编码/transfer 身份、NPOT 全 mip、连续 alpha、normal，以及 fresh/cache 内容一致；调用方修改返回像素不会污染下一次缓存读取，slice 保持独立。AVIF 测试 fixture 用当前 Native 生成，并将旧测试的 uri 访问迁到现行 schema5 的 sha256 blob 名，保留真实 AVIF 元数据及损坏拒绝断言。完整资产后续结果见下节。

### 26.4 Island Tree 完整离线发布与 GPU 容量等待修复（2026-11-11）

真实续跑已完成 9/9 张 8192² 图片及全部 mip；Release ID 为 `85f21120830b2dd74a1cfcd5cb9b210c2a7a7bd2a8a528f679a55f60d531deb0`，可加载入口 `.local/island-tree/release/release.json`。完整不可变运行闭包 164417188 B / 285 文件：geometry 51602721 B、query 13526928 B、image 97996135 B、material 18870 B、instance 396 B、metadata 1271002 B、packaging 1136 B。CAS、原图、Native 中间文件和报告不计入运行包。官方 alpha 对照保留 500599 个部分透明 UNORM8 像素，未推断 RGB alpha、改成 MASK 或改变材质 opacity。

独立 `verify-offline-scene` 完整核对全部内容哈希，固定 WASM/生产 resident validator 解码全部 3 个 Geometry Products、328 页 geometry/query、1599403 个源叶三角形、3 个实例 placement 与 1 个 cell；3150 个图像 item 完整性通过。本地发布再次校验实际复制闭包和原子 root。真实 os.freemem 准入，显式系统保留量 1GiB，危险水位 512MiB；本轮 cook/verify/publish 最低采样可用内存 1170472960 B，没有触发压力停止。原先两轮内存失败不追认为通过。

首次完整 GPU 加载超时，随后诊断运行触发真实 512MiB 停止，分别保留 `official-gpu-failure-1.json`、`official-gpu-memory-failure.json`。两次 debugger 栈均落在 `prepareContentCapacity → GPUCommandContext.finish`；几何 bank 扩容在旧代 fence 尚未归还预算时继续保持 capacityPending，而显式 preload 提交后立即重试，产生连续提交并饥饿完成事件。Local integration 修复仅让 `Renderer.prepareContentCapacity` 的显式加载路径等待已提交命令的 `gpuDone` 再返回；沿用原 GeometryProductBytePool 的预算、拷贝、submission commit、fence retirement、abort/retry 与 device-loss 规则。普通帧路径不变，没有新增 submit、CPU 可见集反馈或预算例外。

Cost Card：此处没有新增 GPU bytes/ALU/samples/dispatch/pipeline，也没有新算法或上游采用；已有容量命令新增一次冷路径 fence 等待，删除 fence 未完成期间无界的重试提交。代价是显式加载期间串行等待该容量事务，普通稳定帧无新增等待；不将这次活性修复宣称为正式 FPS 改善。

修复后新鲜 `build:test` 通过；新增 `renderer-content-capacity.test.mjs` 2/2 验证已提交命令必须等待 GPU 退休信用，以及 fence 失败必须拒绝加载且不得 abort 已提交事务。此前尝试旧 `geometry-compact-capacity` 套件为 1/16，通过项之外的 15 项均在 mock device 缺失 `features.has` 处失败，分类为过期测试夹具，未降低断言、修改 production 能力协商或冒称通过；新测试最初 Node 宿主缺 GPU 常量的失败也未计入通过，补齐宿主常量后重跑上述 2 项。

真实 GTX 1650 Ti / Chrome 156 加载完整同一 release，约 10s 完成 prepare，86 帧内达到当前视角 view-settled；9 个 VT source、193 个 resident 页、需求缺页 0、feedback overflow 0、geometryTarget/texturesFull 均 true。叶片材质 transparencyMode=2、8192²、virtual、bc7-rgba、alphaConstant=null；Frame Program 确认 transparency 阶段，VT 实际上传非零。detach→releaseScene→source.close 后 contents/leases/shared products 为 0；三个 GPU error scope 均无错误，无 uncaptured GPU/page error。报告 `official-gpu-verification.json`、截图 `official-model.png`；console 留有一条未定位具体 URL 的 403 资源错误，原文保留，未将其伪报为 GPU error scope 失败或宣称所有 console 均无错误。截图使用关闭额外环境效果的聚焦加载宿主，不构成最终组合画质或性能验收。固定 High Q80/speed4，`qualityEvaluated=false`，没有完成候选质量搜索或 FPS/P50/P95 资格。


<a id="offline-packed-cook-20261112"></a>
## 28. 离线 Cook 五项优化与完整 Bistro（2026-11-12）

本轮已完成NVMe工作区/总CPU准入、原生与图片packed全链路、树木首次最终profile、完整mip链批处理、真实测量选择2×8并发五项。生产与诊断全部直接消费者统一packed owner，无loose-VT兼容桥；真实ImageTextureSource在mean-alpha/premultiplied产品完成后才启用hashed MaterialProduct，并在finally关闭CPU源。未改engine/src/runtime ABI，算法与质量参数保留。来源见[本轮账本](../porting/renderer.md#offline-packed-cook-20261112)，成本见[设计追加](../design/eengine-offline-asset-compiler-2026-11.md)。

原生15组BC和9组mip与冻结旧工具逐字节一致，直接contract 14/14通过；真实小型foliage完整cook与targeted最终producer得到相同产品（reused=true），独立验证通过。真实GPU packed页18项及resident/transcode14产品/20图像项/56 donor comparisons/682 exact checks通过，原失败日志保留，不追认为通过。局部真实Bistro纹理2轮冷CAS测量：1×16/2×8/4×4中位数11.490/10.085/11.292秒，产品身份相同，选2×8；不授予全场speedup。

完整输入D:/data/opensourceModel/Bistro_v5_2/Bistro_v5_2/glb/BistroExterior_static_fixed_occlusion.glb，1,035,637,812B，SHA256 fd2e08c41da4d89bba1b04f4bd8df4824c6937bbe53a17edd4e278f7e3b5f641；1,296 meshes、2,829,226 authored triangles、132 materials、405图像任务全部保留。源顺序复制C:NVMe 8.112秒；本轮CAS全新隔离。High --vt --fixed、qualityEvaluated=false，BC uber4/lambda.75/lookback64、Zstd9/15/19全保留；图像2×BC8，总预算16；几何并发4，admission8192MiB、系统reserve4096MiB。

11:47:50～12:04:01总run970.727秒，含身份记录和阶段间检查；源复制和实现/调度测量不计入。cook897.179秒，其中catalog1.590、geometry46.702、textures761.505、组包/验证84.374、大小分析2.854秒；发布17.532秒，独立最终验证34.952秒。

Release 0cdefe8ea4c060f0a6e1e3ba07eac3cbca96ec6989817d1877575c8b365a8b29，665,355,458B（634.53MiB，源的64.25%），60 shards+256 locator pages+1 root，317活动文件、65,629去重blob。完整图片任务去重成203个唯一OEIMv6产品；Native217记录中172实际执行、45场内命中，其余可由恒值不调用Native。发布旧不可达immutable337,896,608B保留，不计入活动闭包；compiler output1,473,808,297B、CAS7,725,680,916B另计，不当包大小。

独立验证同source SHA与全source leaf/placement coverage，通过33 Geometry Products、4,137几何/Query页、2,807,094物理去重leaf triangles、59,166图片items、55,924,050解码exact bytes、1,331 placements和9 cells。物理去重leaf数不是authored triangle数。15秒采样cook进程树Working Set峰值783,466,496B，可能遗漏瞬时峰值，不代表commit/VRAM；最小采样NVMe余量47,937,921,024B，8GiB保护未触发。

Architecture review已核对唯一packed append writer、index在完整payload持久化后原子切换、最终slice内容摘要、source/preparation finally释放与全部直接消费者；容量8GiB/65536项/4MiB每项保留。来源内核未改，GPU新增资源/pass/submit为0。未进行Bistro整Renderer画面/FPS/跨硬件资格，无同条件旧Bistro全场基线。

报告与JSON/日志在C:/eengine-cook/20261112/bistro/report/；原run在.local/cook-runs/bistro-optimized-20261112-01/。producer-source-identity.json记录30个相关修改/新增源码及SHA，cook完成后重核未变化。结果已完整生成；收尾D:小文件写入阻塞单独记录，不计入cook主run，未停止其他用户进程。未自动提交。
