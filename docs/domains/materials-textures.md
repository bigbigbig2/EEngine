---
id: materials-textures
kind: domain
owner: materials-textures
state: current
verifies:
  files:
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/assets/ImageTextureSource.ts
    - engine/src/assets/ImageTexturePages.ts
    - engine/src/assets/PcMaterialTextures.ts
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/ImageTexturePayload.ts
    - engine/src/assets/MaterialProduct.ts
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/exact-mask-transport.mjs
    - engine/tests/contract/offline-cook-semantics.test.mjs
    - engine/tests/oracle/offline-material-alpha-gpu.mjs
    - engine/src/assets/codec
    - engine/src/assets/web-cook/WebCookSceneSource.ts
    - engine/src/loaders/gltf
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/render/surface/NativeVisibilityPass.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/gpu/GpuAuthoredEnvironment.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/gpu/NativeMaterialPhysicalBanks.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/assets/AssetLoadBatch.ts
    - examples/integrated/dungeon-warkarma-texture-compression/cooked-scene.ts
---

# Materials And Textures

## 当前代码ownership

2026-10-20：本页只记录当前源码ownership，不代表最终集成通过或性能资格。唯一目标和阶段要求由[文档导航](../README.md)指向的设计/执行决定；不再把旧BC网络产品事实写成当前实现。

普通与VT共用schema5图片目录和`ImageTextureSource`。目录/recipe/来源身份、逻辑mip、semantic/target、image/exact Blob由`ImageTextureProduct`定义；位置由`ImageTexturePayload`绑定source，`ImageTexturePages`拥有immutable空间索引和完整页依赖。`Texture.fromImageSource`是cooked纹理入口。source只拥有准备session，不创建长期GPU资源，close退休其CPU工作。稳定产品合同见[Asset Release V2](../specs/offline-asset-release-v2.md)。

2026-11-02：全消费mip常量plane不存payload、不分配/上传texture，由冷native图编译折叠；live R/RG分别走原BC4/BC5，logical channelMap在图编译恢复。exact保留bit-exact R8，constant/raw/Zstd独立选择，复用既有Zstd WASM；图片item Worker协议7、几何仍6。interior与sampler/address分离，VT view按真实border地址区分身份；本地import view保留原payload/session寿命。`MaterialProduct`分别intern Definition/F32参数/texture binding/sampler/transform，Standard实例仍可修改原参数，custom仍是原AppearanceGraph，没有新VM。实际检查及资格边界只读[执行§18](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-release-results)。

`CookedAssetPreparation`和现有`AssetWorkerPool`统一拥有IO、Worker、credit和image/exact receipt；不另建图片线程池。离线工具从canonical生成AVIF，合法Web输入经新冷导入成为图片item；canonical重采样和KTX冷输入解码是新链依赖，不是最终BC产品直接上传。几何已切为OEGPACK5/Query4/source-exact SoA4与Worker协议6，Zstd完整decoder由同一准备链按需加载，不保留旧几何ABI入口。

`ImageTextureTranscoder`只记录原Spark选定BC7 RGB/RGBA、BC5 RG、BC4 R及exact copy，拥有按设备epoch的pipeline和有限input/scratch；`ImageTexturePageAssembly`装配唯一decoded owner到物理页。scene隐藏批次由`RendererCore`原owner提交，最终scene command发布完整必需域；正常frame不为转码增加独立submit。Spark shader由显式kernel source提供，本地evaluation不等于公开生产再分发授权，未将原shader复制进公开vendor/dist。

`TextureResidency`是普通长期array/layer、handle、neutral层、refcount与fence退休owner；mandatory图片和完整resident exact coverage先隐藏准备，再沿scene事务发布。BC5在Native sample边界重建Z，provided XYZ/moment与之区分；padded物理尺寸不改变源逻辑尺寸，`image_texture_sampling`按逐层逻辑域过滤。

2026-10-21：exact coverage只对masked coverage成立。标准appearance graph无条件输出alpha，因此不能仅凭base sample的readMask bit8判断coverage；cook与runtime统一按`compileCanonicalMaterial(...).coverage === "masked"`请求/要求exact R8。OPAQUE材质不再生成或要求常量R8 plane，颜色plane回到runtime mip；BLEND同理。该修正消除了hello固定Q80基线的6.99MB常量alpha，并使cook与runtime合同一致。

2026-11-01：`materialExactAlphaLeaves`进一步按MASK的真实alpha输出闭包确定exact请求；specular等普通shading A不再仅因同材质为MASK就附带R8。`texture_specular`及live A的linear graph使用新`data-rgba`，canonical保留A、AVIF为linear 444/10-bit、冷GPU编码复用完整BC7 RGBA，最终为`bc7-rgba-unorm`。数据A沿线性mip合同，不套opacity颜色加权；旧data-rgb不能服务live A，要求recook。普通shading A遵守High合同，不声明bit-exact；RGB驱动custom coverage未新增exact能力。

普通glTF、GLB Catalog与Offline共用`gltfTextureSourceIndex`：Basis→WebP→普通source，已声明的优先source非法则拒绝。Offline新增对既有受限KTX2 canonical importer的复用，注入本地资源读取、保持decoder hash/容量校验和作者mips；PNG/JPEG/WebP仍用Sharp。不是direct BC网络传输或任意KTX支持。以上源码与必要检查详见[Offline执行§16](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p0-2-results)。此前hello修复记录不证明当前磁盘快照已重Cook；P0-1只读现存快照仍测得6,990,505B常量exact项，需重新生成/后续DCE，不能把历史改动与该快照重复计作节省。

`VirtualTextureResidency`唯一拥有页表、format atlas、protected tail、主/query需求、父级闭包、pending、victim/eviction/rescue及mapping/退休；`VirtualTextureFeedback`保留延迟wanted/used/union和overflow恢复。V5 Cooked VT 的 BC/R8 页由 worker 解压，owner 用独占 lease 复制到物理 atlas；V6 M4 的初始尾页和流式细页共用同行连续段上传，copy 不跨 texture/layer/行/空槽，页表仍在所有相关 texel 后发布，原逐页预算与优先级保留。见 [M4 验证](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。

## 退休与交付边界

旧`TextureProduct`、`TiledTextureProduct/Source`、旧texture cook/transport/cache/decoder生产入口、旧Worker纹理任务及专用BC/Zstd vendor/build工具已删除；不存在以这些入口维持的双生产链。旧表示测试删除，必要产品/准备/驻留/事务语义由新owner的定向检查承担，完整组合矩阵归E5。历史原始结果保留，不保留可运行的旧纹理全链。

KTX只读decoder已独立归属`vendor/image-ktx`，原生成模块名不改变其冷导入职责；canonical tent resampler分别有独立WASM/native构建，不依赖旧BC encoder。材质冷准备只在本批次去重，失败/取消关闭未发布source；成功source由CPU材质/场景持有，unload后调用`image_source.close()`，不能在GPU device replacement时提前关闭。调用方原bitmap不由材质准备擅自关闭，也不建立全图RGBA replay缓存。

Residency evidence schema8报告实际mandatory上传和image encoder计数，GraphicsContext总分配/临时池单独包含encoder RGBA及block/uniform staging。常规图片任务按实际尺寸收费；冷输入导入另预留256MiB，KTX为384MiB（包含96+64+64MiB模块上界及canonical/PNG临时项），任务结束退休Worker。默认全局temporary预算400MiB，最多4个Worker先预留合计16MiB decoder heap，余量进入task信用；encoded 16MiB、ready 64MiB，local encoded replay另有64MiB上界；不是常驻分配，也不是浏览器RSS保证。

示例加载代码已经改用图片source。最终发布以唯一可变`scene.materials.json`引用不可变geometry manifest、图片directory、receipt与search report；publisher先核闭包再复制依赖、最后原子替换根。静态构建只枚举该闭包，不打包scratch、候选或旧生成物。hello完整High产品已生成；其它资产与组合资格按执行文档E5实际结果记录，未完成目录不可发布，不为暂时不可运行的示例恢复旧路径。Worker/WASM独立资源URL转换只在build生效，dev由Vite原路径提供；本地evaluation shader挂载不随默认静态构建公开分发。

Environment/HDR/IBL及其GPUTextureManager/MipmapGenerator保持各自真实owner，不因材质纹理重构误删。Native材质publication、Visibility/VSM exact alpha、Surface/query沿现有消费者组合，不新增第二套材质系统。

## 离线选优与有界交付

唯一scene Cook入口现在调用有限High/Extreme搜索，最终GPU BC/R8及材质探针评价后选优，保留同路线donor；完整资产搜索在E5才运行。缓存绑定canonical/工具/argv/target/评价/browser/device，报告按身份发布并被scene manifest引用；部署module清单未知时网络总量明确为null，不当作零成本。

统一准备owner对已请求的同urgency pack段合并Range（≤256KiB、gap≤4096B、过取≤12.5%），不等凑批；每item仍经过原Worker完整性检查。decoded图片邻域LRU双backing≤8MiB、idle5秒释放、压力逐LRU退引用，source/session退休所有consumer handle；不缓存全图/BC页，不新增第二准备pool。引用共享不重复收费，只有最后引用关闭backing，失败批次不得归还仍被其它consumer使用的credit。

## 来源与验证导航

来源pin、license、具体函数与移植/本地glue差异见[来源账本](../porting/renderer.md#extreme-web-asset-compression-2026-10-20)。实际已运行与未运行结果只读[当前执行§12](../implementation/eengine-extreme-web-asset-compression-execution-2026-10.md#12-本轮p准备记录与后续实施结果)；历史纹理/VT执行记录不约束当前owner或要求恢复旧ABI。当前设计见[极致资产压缩](../design/eengine-extreme-web-asset-compression-2026-10.md)，全局不变量见[V4母稿](../architecture/native-shading.md)。

2026-11-02 P2：exact R8仅增加原Zstd levels9/15/19逐owner选小，frame/checksum/window与bit-exact R8合同不变；tiny/noise可保持raw。direct BC、UASTC、XUBC7与XUASTC只在offline实验host比较，当前High失败或总成本不支持新production codec；Image5继续原AVIF→原GPU BC路径。owner/cell/tail不改全局默认，完整High search继续决定。结果与限制见[统一执行§19](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p2-results)。
