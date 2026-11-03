---
id: design/eengine-surfel-gi-v2-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/render/rayquery/WorldRayMaterial.ts
    - engine/src/gpu/GeometryQueryTransforms.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/world_ray_inline.ts
    - engine/src/render/assets/surfel-gi/source.json
    - engine/src/gpu/GpuAuthoredEnvironment.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
---
# Surfel GI V2：WebGIYA donor-first 替换设计评审

目标平台：桌面WebGPU；不做手机适配，以1080p为成本目标。

日期：2026-11-03。源码基线：`f0d98edfa3adb9488ccbd2920903ed476d4739df`。

**本文是用户于2026-11-03确认的目标设计，不是实施完成声明。** 用户已授权按A→C0→B→C1→D→E连续实施；若能力限制或必须改变donor算法则先停下讨论。2026-11-03本轮实现已将生产owner切换为SurfelGI，旧SCGI行为层已删除；设计确认本身不证明性能达标，实际结果仅见执行记录。详细实施与验证状态只在[执行计划](../implementation/eengine-surfel-gi-v2-execution-2026-11.md)。全局不变量仍由 [Native Shading 母稿](../architecture/native-shading.md)定义。

## 1. 评审结论

同意整体替换，而不是继续改造 R14。新生产路径是 GPU-driven raster + Visibility Buffer + persistent surfels + guided per-surfel rays + software WorldRay + MSME + MSM4 radial visibility + full-resolution resolve。删除旧 L1 field、A0/A1/A2、Gather residual、Native provenance/window consumers；不加 SSGI、probe、ReSTIR 或旧 SCGI fallback。

但“照 donor 接现有 query 就自然低调度、低内存、4 rays/surfel”不成立。必须先解决以下事实冲突：

1. Donor 是每个 surfel 内逐样本 trace、shade、更新 guiding，然后才生成下一个样本。批量预生成整帧 rays 会改变后续分布及 PDF，不是等价调度。推荐可内联 WorldRay traversal + native GI-material switch；先证明真实场景资源全集可绑定。
2. Donor stable/unstable/newborn 请求分别为 4/16/32；另有约四分之一 surfel 的 depth probe，且每次 GI hit 再追太阳阴影。262144 capacity 的冷启动上界不是一百万，而是约 1684 万次 traversal/frame。
3. Donor core 约 744 B/slot，desktop grid 约 65 MiB，尚无并发安全修复、实例身份、active lists、screen output、BVH。不能凭“少量 surfel”推断总内存小。
4. Donor 并发读写同一 radial buffer，parent seed 也可能被同轮回收覆盖。必须显式确定时间域并消除竞争，不能把未定义顺序作为 parity。
5. FindMissing 和 Resolve 都需要每个有效像素的位置/法线；“只对 candidate 重建任何 geometry”与忠实 donor 不相容。可以不建 GBuffer、不跑 full material，但不能省去这些几何输入。
6. Donor 缓存名叫 irradiance，实际量是 `D = E / pi`。新 Surface 消费为 `D * diffuseAlbedo`；保留旧 `* 1/pi` 会再次除 pi。

推荐先按本文明确的 admitted profile 忠实闭合；资源全集不能绑定时停止在 C0，而不是悄悄换成高调度 wavefront 或简化材质。C0应先于B的大量工程投入完成，执行字母表示闭包而非强迫串行依赖。**不承诺整个任意 EEngine scene 一定能落入一条 integrate dispatch，也不承诺 GTX 1650 Ti 4GB 的复杂场景。**

## 2. 调研范围与来源等级

阅读的是当前 producer、直接消费者、资源/生命周期闭包，不宣称逐字读完无关 loader/editor 或整个仓库。核对入口：

| 闭包 | 实际源码 |
| --- | --- |
| Visibility/geometry | `NativeVisibilityPass.ts`、`gpu/GpuVisibilityKeyAbi.ts`、`render/surface/NativeSurface.ts`、`shaders/native_surface.ts`、`shaders/geometry_source_decode.ts` |
| GPU scene/Product/query | `GpuInstanceAbi.ts`、`GeometryQueryInstanceSnapshot.ts`、`GeometryQueryTransforms.ts`、`GeometryQueryCut.ts`、`GeometryQueryCoverage.ts`、`VirtualGeometryResidency.ts` 与全部 `ScgiQuery*`/`ScgiBvh*` |
| Material | `GpuNativeMaterialScene.ts`、`GpuNativeMaterialPublication.ts`、`GpuQueryMaterialPublication.ts`、`NativeMaterialBindings.ts`、`NativeMaterialPhysicalBanks.ts`、`shaders/scgi_query_geometry.ts` |
| 当前 GI | `render/gi/` 的 ABI/settings、Renderer/Runtime、Cache/Support/Influence、Estimator、Filter、Gather、Publication、Native/Lighting windows 及对应 shaders |
| 灯光/消费/调度 | `PhysicalEnvironmentRuntime.ts`、`PhysicalEnvironmentState.ts`、`RadiometryContract.ts`、`FinalPixelLightingPublication.ts`、`RendererCore.ts`、`FrameProgram*.ts`、`scgi_occlusion.ts` |
| 现状记录 | 当前 SCGI 执行记录第 20 节；旧 architecture audit 已是 history，不把其 pre-R14 数字当当前测量 |

外部依据：

- Primary implementation donor：[WebGIYA 固定提交](https://github.com/jure/webgiya/tree/0cd7f96859adc34e181f34a5d804e53fa94799cb)，MIT，Copyright (c) 2026 Jure Triglav。逐文件 SHA-256 在 [source manifest](../../engine/src/render/assets/surfel-gi/source.json)，保留[原 MIT 许可证](../../engine/src/render/assets/surfel-gi/LICENSE.webgiya.txt)。只登记 source-reviewed，未登记 adopted。
- [作者文章](https://juretriglav.si/surfel-based-global-illumination-on-the-web/)用于解释，不能替代固定版本实际代码。
- [EA SEED GIBS 2021 slides + speaker notes，210 页](https://advances.realtimerendering.com/s2021/SIGGRAPH%20Advances%202021%20-%20Surfel%20GI.pdf)：surface discretization、持久缓存、temporal transport、动态 geometry、ray budget、guiding、radial visibility 的算法权威，不当作源码许可证。
- [Ray Tracing Gems chapter 25](https://media.contentapi.ea.com/content/dam/ea/seed/presentations/2019-ray-tracing-gems-chapter-25-barre-brisebois-et-al.pdf)，PDF 页 26–27 的 MSME listing：核对更新顺序。直接移植来源仍是 WebGIYA MIT 代码，不从书中擅自复制授权不明代码。
- [Blue-noise 原作者来源与 CC0](https://momentsingraphics.de/BlueNoise.html)：官方 ZIP 的 `Data/1024_1024/LDR_RGBA_0.png` 与 donor PNG **逐字节一致**，SHA-256 为 `54ad95664c4e751aa31d449291f1e7af0731fed996b76b663e2fe0a53e118e65`。不换成 SSSR 的另一套序列。
- [WGSL 现行规范](https://www.w3.org/TR/WGSL/)与 [WebGPU 现行规范](https://gpuweb.github.io/gpuweb/)用于 storage layout、数据竞争、resource usage 和 limits；不假定通用 bindless、硬件 RT、固定 wave size 或跨 workgroup barrier。

`PORT` = 保留 donor 数学与必要分支；`ADAPT` = 平台/接口/明确数值域适配；`EENGINE EXTENSION` = donor 没有的新行为。标记不等于已实现或来源 adoption。

## 3. 当前 SCGI R14 的实际架构

### 3.1 主链与成本来源

`ScgiRenderer` 捕获不可变 GPU scene/Product/query/material cut，经 `ScgiRuntime` 准备 world writer 与 per-View field；Native winner geometry → anchors/requests → cache lifecycle/claim/owner allocation/update selection → estimator → bounce allocation → filter/support → 屏幕 field → Native lighting windows。可选 Gather 又依赖 Native source，输出 signed near-field residual。

R14 不是早期的每格一个代表：当前有四 exact-owner layer、完整 count/offset/scatter membership，radius1 默认 narrow list 为 `27*K`，radius2 额外 `125*K`；four-consumer continuation 读取也已切换。当前可见性是 Wicked 来源的 4×4 **二矩 Chebyshev³**，不是 WebGIYA 的四矩 MSM4。不能说“已有 radial depth，所以直接留着”。

`ScgiCache.encode` 仍有 claim clear/begin/claim/maintain/resolve/classify/scan/scatter/allocate/quotas/select/finish；bounce 还有第二段 allocation。`ScgiFilter` 包含 qualify/integrate、support build、spatial/post/publish、每 segment lookup、touch/export。`ScgiEstimator` 使用 flattened work 的 CPU physical windows；每 window closest query、hit shading、light/shadow windows、reduce。它不是逐 CPU ray，但 route/material fan-out 和多阶段窗口造成固定调度税。

默认 settings：GI off；Balanced 开启后 `K=16384, U=2048, hemisphere=2, screenDivisor=4, resolution=16, cascades=3`，默认 Gather off。Quality 是另一组设置，不用 Cornell 的 all-active 诊断设置冒充全局默认。新 owner 相对成本必须与当时真实同场景、同画质目标的旧版本比较，不能从旧 audit 的几十毫秒推断当前表现。

### 3.2 旧 ABI 为什么不适合继续装 donor

`ScgiAbi.patch` 为 304 B，包含 L1 a0/a2、cohort/history/address/identity；identity 单独定义为 64 B；halfField 为 64 B 并携带 receiver refs/provenance。Native 当前低分辨率 field 重建依赖 identity、source/plane 检查与 4 tap/最多 15 tap 搜索。Surface `indirect * diffuse * RECIPROCAL_PI` 对旧 E 单位正确，对 donor D 单位不正确。

新算法不需要旧 owner/plane lineage 贯穿最终像素，不需要 A0/A1/A2 稳定器，也不需要 Gather 的第二条残差系统。保留它们只会把新 algorithm 重新绑回旧 transaction 产品。

### 3.3 真正值得迁移的基础设施

迁移 exact query cuts、off-screen world coverage、BLAS/TLAS、instance transforms、页 lease、checked traversal stack、missing-page/unknown/fault 语义及 fence 退休。现有 near-first traversal 已保留 RadeonRays MIT attribution，revision `c8890b96b1f976bedd2cd280cc170dff5d655e0a`，不能改名后丢 notice。

但不是整个 `ScgiQueryExecution` 都应原样沿用：当前 query arena 由 AS page/source segment/coverage class 分 route，material bin 再分派；`cost.totalDispatches` 随实际 routes/bins 增长。route scratch 单 ray 仅 checked stack 就有 136 words，加 index 为 548 B；自动 slice 约 32 MiB。这些是通用 query 的有界机制，不是新 integrator 必须继承的 hot path。

## 4. Donor 的实际闭包及 GIBS 差异

| 模块 | 固定 donor 的真实行为 | V2 决策 |
| --- | --- | --- |
| Pool | 32 B spatial，80 B moments×2，72 f32 guiding，16 vec4 radial，free stack/touched；age/health 非简单倒数 TTL | PORT 必要状态；ADAPT integer frame、active list、debug 分离 |
| FindMissing | full-res，8×8 tile 竞选至多一个 winner；每 pixel 旧 grid 最多读 128；coverage/second/crowding/random gates、keep-alive/kill | PORT，Visibility/depth/normal 输入适配 |
| Allocate | 16 B packed position/normal、tile parent/GI seed；parent normal 再查 >.95；count seed cap4；radial 清零 | PORT seed 数学；ADAPT 先冻结 seed，消除 parent ABA |
| Age | TTL500；income0/1..50/51..100/255；crowding rent；age 只停止增长，不因 touched 反向返老还童 | PORT |
| Grid | donor含32³×8 desktop/×6 mobile，EEngine仅桌面8cascade；camera origin snap .2 + .001；dense cascaded flatten，没有随机 hash collision | PORT 算法；ADAPT scan/workgroup、完整 overflow |
| Radius | `.24 * max(1, distance(camera)/3.2)`；continuous distance scaling，非只取 cascade radius | PORT |
| Integrate | 每 surfel 串行；4/16/32 请求；cosine/8×8 guiding mixture；每 hit 太阳 ray + 旧 GI；miss 环境 | PORT；WorldRay/material/lighting ADAPT |
| Guiding | hemi-oct+Jacobian；64 weights+8 row sums；每 sample bilinear EMA .02；pGuide ramp16frames，最大.9 | PORT，不冻结成 frame-lag distribution |
| MSME | startup32 次成功帧更新，随后原 estimator；累计 count cap200 | PORT，不把 count 误认为累计 rays |
| Radial | 4×4×4 f32 moments，最近 bin 更新、近.05/远.01；MSM4 Hamburger + 退化二矩分支 | PORT；跨 surfel 读取固定 previous 时间域 |
| Resolve | full-res 每 pixel 最多64，单 cell list；几何/normal/fade/confidence/radial 权重 | PORT，geometry normal profile 见第5节 |
| Query/material | 静态 world-baked merged BVH；texture array 每材质1024²、level0；无完整 MASK/emission hit | 不移植 BVH/大数组；EEngine native GI projection |

实际帧序是 raster GBuffer → prepare → find → age args → age → allocate → alive sync → grid(7) → integrate args → integrate → resolve → composite/FXAA → moments swap。稳定 GI 有 **16 compute dispatches**，另有首次 init2；不把一个源码类当一个 GPU pass。donor 没有真正 alive-index compaction，age/integrate 主要用 high-water，grid count/slot 按 capacity dispatch；注释的“alive list”不能当实现事实。

GIBS 与 WebGIYA 不能混称同一完整实现：GIBS 页35–40 的 center uniform + trapezoidal grid 不等于此 cascaded dense grid；页90/103 默认6×6、8bit guiding+scale 不等于8×8 f32；页53–57 为二矩 radial，不等于 MSM4；页78有总 ray budget，donor 没有同等 global proportional grant；GIBS 还有 irradiance filtering、ray binning、多灯和后续远场机制，这次**不引入**。本次选择的是 WebGIYA profile，而非移植 shipping Frostbite 的全部系统。

## 5. Geometry/Visibility 适配，不重建传统 GBuffer

`GpuVisibilityKeyAbi` v4 的 u32 是 MeshletWork slot24 + local primitive8，queue generation 外置；不是持久几何身份，不能存入长期 surfel。`NativeVisibilityPass` 为 r32uint + reverse-Z depth32float/greater；validity 用 key/当前 queue 和既有 depth 合同，不能复制 donor `0 < depth < .999`。

FindMissing 对全部有效像素按 depth 重建 position，按共享 resident/Product decoder 重建插值 authored normal；不执行 Appearance Graph，不输出 position/normal/albedo/material GBuffer。Resolve 同样按需重建 position+normal。winner 才取完整 lifecycle reference；donor surfel 本身不存 albedo，所以 **spawn 不需要额外 material evaluation**。hit albedo 由 WorldRay GI projection 求值，最终 pixel albedo 仍由正常 Native Surface 求值。

必须明确一个正常映射差异：donor GBuffer 用 `normalWorld`，可能包含 material normal map；其 ray hit 则是朝入射 ray 的几何三角面法线。V2 建议 screen/spawn 使用 authored interpolated normal、WorldRay hit 使用对应 face normal，**不在 GI 的 screen pass 求 normalTS**。这是 `ADAPT`，对无 normal-map donor reference 场景一致，对有 normal-map场景不是逐像素严格 parity。若要求 GI lookup 也忠实使用任意 graph 的 shading normal，就必须增加 normal-only material projection 或已有 normal 产品消费；这与“仅 candidate material”的约束冲突，不能同时声称零成本满足。建议确认上述 profile，而不是暗中建立新 full-screen material pass。

current/previous geometry identity 由 scene publication 判断 lifecycle。motion/previous_from_current 仍供现有 temporal 等 owner；新最终 resolve 不消费 motion/provenance。VG raster winner 与 world query 的 exact cut 是两种合法表示，必须共享源几何/变换与误差合同；不能把只入镜几何当 world scene。

## 6. WorldRay 与 GI Material：最先验证的 C0

### 6.1 推荐执行方式

为 donor 串行积分提供 `worldRayClosest(ray)` / `worldRayOccluded(ray)` WGSL 可内联函数，复用现有 checked near-first traversal/intersection 数学、BLAS 和 captured scene。每个 integrate invocation 拥有一个 surfel，保留其样本循环；hit 后立即调用 native GI material 函数、sun query、previous GI，随后更新本 surfel guiding。没有 screen rays，没有递归。

将当前 query 的 AS page/geometry segment/resource bins 发布成**有限、预协商的 WorldRay tracing view**：固定几何 buffer banks + native program switch + 完整 physical texture/VT bank union。switch 按 unique compiled Program 增长、参数按 material slot 取，不按材质实例生成 dispatch，不引入 VM。可共享既有 AS/geometry 数据；确需 packed tracing directory/triangle hit-attribute view 时计入新增字节，不重复导入 mesh，不让 Loader 持有 GPU 资源。

这不是已证可行的“一定一个 shader”。现有任意数量的 AS pages、material Product textures 和 VT pools 可能不能组成一个有限资源全集；合并代码还可能提高寄存器、编译和 instruction-cache 成本。C0 必须对 Cornell、代表 room、Dungeon、Sponza 的实际 descriptor plan、shader size 与编译检查给出结果。资源不适配时先报告具体超限和成本，不靠场景裁剪、材质降级或回到旧 query window 程序解决。

可行替代是逐 sample-round 的 wavefront continuation：每 surfel 只在上一 sample shade/guiding 完成后发下一条，最多32轮，每轮含 query routes/material bins/太阳 visibility。它能保留算法，但调度上界可能很高。**本设计不选它作默认，也不把它作为静默 fallback。** 若 inline tracing view 不成立，需重新评审这两个代价，不能按原性能目标继续盲实施。预生成所有 rays、frame末更新 guiding更便宜，但确实改变算法，首版拒绝。

### 6.2 GI material profile

现有 `nativeMaterialDiffuseProgram` 选择 baseColor/metallic/emissive/occlusion/coatWeight/normalTS/coatNormalTS 等，不能直接改名算完成。新 `nativeMaterialGiProgram` 只选择实际 diffuse response 的依赖闭包：

- donor Lambert reference：baseColor × vertexColor/纹理/UV transform，已线性解码；标准 EEngine material 明确定义 `diffuse = baseColor*(1-metallic)`，这是 material `ADAPT`，不是把金属涂成漫反射。
- 没有 normalTS、ORM全集、coat/specular/transmission/anisotropy 求值；metallic 若来自一张 packed图，只读所需通道，不触发其他 output。
- 初始 opaque 为必需闭包。MASK 为 `EENGINE EXTENSION`，只有现有 exact coverage projection 能纳入资源全集并通过任意层拒绝继续 traversal 时才启用；不能用 nearest opaque hit 后丢弃冒充正确 MASK。
- emissive hit 不在 donor baseline；首版关闭该扩展并明确提示内容范围，不把 Unlit 的 baseColor 擅自当 emitter。之后单独开启 emission，不等于 emissive importance sampling。
- 复用 publication/TextureResidency/VT 的解码、采样/缺页与 lease；没有“WebGPU bindless textures”假设。donor parity fixtures 用 level0 resident textures；生产 VT 的 LOD/缺页行为须作为 ADAPT 独立核对，不能把缺页当黑色命中或环境 miss。
- 原图若把 view-dependent、nonlocal 或被排除效果接入 baseColor，本 profile 必须显式判定支持/拒绝，不能 DCE 掉真正依赖后称 faithful。

### 6.3 WorldRay ABI 草案

这些是本模块实施目标，不提前宣称稳定跨 owner ABI。C0 根据真实 bindings 细化后与 shader/CPU布局一起锁定。

| 记录 | offset / 字段 | stride |
| --- | --- | --- |
| WorldRay | 0 origin.xyz+tMin；16 direction.xyz+tMax；方向归一、t 为 world distance | 32 B |
| WorldRayRequest（仅分离队列/诊断需要） | surfel slot、slot generation、sample serial、kind/mask；不进入每 pixel | 16 B |
| WorldRayResult | 0 t/bary.xy/status；16 capturedInstance/primitive/geometryGeneration/front；32 descriptor/page/materialSlot/flags | 48 B |
| WorldRayHit（只为实际 hit 求） | 0 position/t；16 geometricNormal/flags；32 uv0/uv1；48 materialSlot/instance/primitive/status | 64 B |
| GiMaterialValue | diffuse.rgb + flags；可选扩展单独增加 emission.rgb，不强制存每 ray buffer | 16 B |
| GiMaterialDirectory | programId、constantBase、resourceProfile、flags | 16 B/material slot |

inline hot path 返回 function-local struct，不强制每 ray 写 48+64 B；debug/frozen-ray oracle 才 materialize。primitive/instance 是 publication 范围内完整索引，不能塞进16bit。逻辑状态至少 hit/miss/unknown/invalid/fault；迁移保留当前 status0 hit、1 miss、2 unknown、3 stale-instance、5 fault 的区别，新增值要明确定义。unknown、missing-cut、fault 绝不变成 environment miss。任一必要 sample 不完整，不提交该 surfel 的新 MSME/guiding/radial 数值；保留 previous 并计数，不能只除以成功 rays 改变估计分布。具体实现将本surfel的72个guiding scalars载入invocation私有工作状态，仍逐sample更新，只在whole-cohort成功后写回；radial失败则next恢复previous。不能先原地写guiding再仅回退MSME。私有数组的register/spill税必须在C0/C1检查，不能把288 B/lane当免费寄存器。

## 7. 资源布局、Surfel/Grid/Guiding/Radial ABI

### 7.1 Surfel ABI 与资源责任

持久 owner 为 `SurfelGiPool`，每个 GI View 一个 pool/grid（见第10节）。保持必要的 donor f32 精度，不先压 f16、低bit guiding 或低bit moment。

| 资源/stride | 字段及语义 | producer → consumer |
| --- | --- | --- |
| Spatial 32 B | offset0 position.xyz+birthFrame:u32；16 normal.xyz+age:i32 | allocate/age → grid/integrate/resolve；radius 按 donor 计算，不另存 stale radius |
| Lifecycle 48 B | 0 instanceSetId/setGeneration/localSlot/physicalLifetime；16 productSlot/productGeneration/assetIndex/materialSlot；32 transformRevision/materialRevision/surfelGeneration/flags | scene+allocate → active validation/retire；最终 resolve不读取 |
| Moments 48 B ×2 | 0 D.rgb+successfulUpdateCount；16 shortMean.rgb+vbbr；32 variance.rgb+inconsistency | integrate → 下帧 integrate/find、当前 resolve |
| Guiding 288 B | 64 f32 weights+8 f32 row sums，linear stride72 | seed/integrate 同 surfel 唯一 writer → 后续 sample；下一帧 seed |
| Radial 256 B ×2 | 16×vec4f `(z,z²,z³,z⁴)`，w==0 为未初始化 | integrate writes next → resolve；previous → inter-surfel visibility |
| Touched 4 B | atomic max importance/kill；按 donor取值 | find/integrate/resolve → 下轮 age atomicExchange |
| FreeStack 4 B | 空闲 slot | age → allocate；有界 CAS/分阶段计数，禁止溢出 rollback 竞争 |
| ActiveIndex 4 B ×2 | previous/current 活跃 slot数组及计数/indirect args | age survivors+allocate new → grid/integrate/下一帧 age |

donor Moments 的 `guiding` summary 与 `hit` vec4 只给 debug，生产不保留80 B整条；当前debug从真实guiding/radial/moments直接读取，不常驻summary buffer。删除这两个诊断字段不是删除 guiding distribution 或算法步骤。birth 改 u32避免 f32 在长时间运行丢 frame；wrap-age 用明确模运算测试，不能把新生判定改错。

必要持久 per-slot总计 **996 B**，含上述48 B lifecycle、双 radial、双 active，另含4 B lifecycle validity；不含 header/scan/grid/query/diagnostic。对照：donor744 B；只给 donor 增加 radial ping-pong 即1000 B。二者字段组成不同，不能拿1000 B再重复加所有扩展。

### 7.2 Candidate 与 parent snapshot

实现锁定400 B/tile：16 B header，32 B spatial，48 B lifecycle，16 B GI seed/count，288 B guiding。chosen normal保留donor11/10/11量化再normalize；直接存解码f32，避免重复packing。Find唯一winner在age之前冻结全部parent seed，因此无需独立freeze dispatch。1080p T=32400，12.36 MiB。invalid tile只写flag；不清整块seed。parent后续同slot回收也不影响冻结值。

### 7.3 Grid ABI

`C` 为 cascade数，`N=32³*C`。origin为floor(camera/.2)*.2+.001；每 cascade坐标与flatten完全保留 donor，包括边界±.2 hysteresis、normal squish与 influence insertion。它叫 hash grid 但没有hash碰撞链；不另建“hash key owner”。

- Header：origin.xyz、baseCellDiameter；camera.xyz、baseRadius；CS/C/N/listCapacity；totalMembership/overflow/valid/generation，64 B。
- Offsets：`u32[N+1]`；count→inclusive prefix→atomic decrement scatter后成为start offsets。可分离count/cursor便于审计，但增加字节/dispatch须计账，不强制。
- List：`u32[L]`，最初容量取 donor `L=64*(N+1)`；**不是每 cell硬截64**。consumer分别读first128/32/64，是 donor近似本身。
- Segment scratch：按实际scan分段，f32不参与prefix。采用256线程、每组512元素的donor segmented scan适配；保留 clear/count/scan/collect/segment-prefix/merge/slot共7 dispatch。
- 旧 `scgiBvhScanWgsl/scgiCacheScanWgsl` 是特定arena/多级布局生成器，不是现成零成本通用scan owner。仅可提取等价整数helper；若替换令dispatch或barrier增加，首版保留donor结构。

必须在 scatter之前知道完整total。prefix用容量饱和且可检错的整数scan（`L+1`哨兵，防u32总和绕回）；若total>L，整个grid invalid，scatter不得写越界/洞，consumer不得按伪造完整offset读。GPU fault产品必须上报；它是**容量失败，不是允许丢surfel/pixel的常规预算路径**。B单元必须给定admitted密度/位置域证明或实测其上界；无法提供所需容量就拒绝该配置，不把overflow留待最终集成。

### 7.4 Radial 时间域与数值

每 integrate invocation先拷本surfel的previous16 texels到next，之后按donor顺序更新next。bounce lookup只读previous；screen resolve在dispatch结束后读next。对新生previous清零。这样没有跨workgroup读写竞争，也不需要单独radial pass或全pool copy。

保留 nearest-bin update、近.05/远.01、m2≥m1²/m4≥m2²、screen四tap有效重归一、bounce point sample、sqrt(m2)尺度化、moment bias2e-6、LDLt/quadratic solve/所有退化fallback、bleed/grazing/variance参数和次序。不是把MSM4换回旧二矩。

Donor额外depth probe的注释有错误：`(index^frame)&3==0` 与 `bin=(frame+13*index)%16` 组合使固定surfel的probe只覆盖**4个bins**，不是16；其他GI rays仍可学习全部bins。首版保留此代码行为，记录该限制；更改为轮转16bin是后续显式算法修正，不假装已经PORT。behind-hemisphere代码将z clamp0，不等同于注释的硬拒绝，也按实际分支建立oracle。

## 8. 积分与光度合同

### 8.1 Guiding/采样

cosine：`r=sqrt(u.x), phi=2*pi*u.y, z=sqrt(1-u.x)`。hemi-oct square decode/encode、Jacobian `2/|v|³`、binPDF `(weight/mass)*64/J`、row/column选择、边界端点保护逐项保留。`pGuide=0`或随birth/16增长至.9；至少10% cosine exploration。混合PDF为 `(1-p)*cos/pi+p*pdfGuide`。

noise为1024² RGBA8 raw/nearest，purpose分离；`combined=sampleIndex+purpose*0x10000`，`seq=(combined*4099+surfelIndex*7919)&(1024²-1)`，lighting sampleIndex=frame*64+i。active list ordinal不能替代surfelIndex，否则改变序列。按样本更新bilinear lobe EMA .02和row sums，下一sample使用新mass。完成整surfel才更新MSME一次。

### 8.2 MSME

startup count<32采用running blend1/(1+count)，保留high variance/inconsistency。成熟阶段：firefly上限`.1+shortMean+8*sqrt(max(var,1e-5))`；shortBlend=`clamp(1-exp(-validSamples/12.5),.01,.10)`；variance blend为其一半；relativeDiff用(.299,.587,.114)；inconsistency混合.08；VBBR范围[1/32,1]；catch-up范围[1/256,1]，**先乘previous vbbr，再mix更新vbbr(.1)**。不能按字段顺序随意重排。

CPU独立donor oracle同时检查中间state，不仅最终RGB。NaN/Inf不是donor已有清楚定义的合法输入：V2入口finite guard拒绝该次cohort/保留previous并置诊断，坏previous触发明确reset；这是EENGINE EXTENSION，不用clamp吞异常，也不宣称对undefined donor NaN结果“数值一致”。HDR要测firefly有意bias以及四次幂的f32合法范围，不能放宽测试容差掩盖overflow。

### 8.3 Sun/Environment/多跳

hit radiance=`sunIrradianceAtHit*albedo*max(dot(N,L),0)/pi*sunVisibility + previousD(hit)*albedo`；miss为environment。随后估计本surfel `D=average(Li*(cos/pi)/mixturePdf)`。不在同帧递归，不读取其他surfel本帧MSME值。donor允许newborn seed出现在transport read view中；它是从previous邻居继承的先验，不是同帧积分结果。

太阳选择world shadow ray，而不是第一版VSM：VSM是receiver/page-demand产品，离屏query hit未必有valid页；其fallback/depth bias不自动等价donor。必须保留完整遮挡，不把缺VSM页当可见。inline any-hit可代替closest shadow，因为这里只使用boolean遮挡，但需完整MASK/castShadow语义。NdotL≤0可跳过无贡献shadow traversal，这是可证明等价的执行优化，统计requested/actual分开；不要同时跑VSM和相同world shadow。

Physical Sun使用现有atmosphere sun irradiance/transmittance，不重造DirectionalLight单位。环境复用当前物理scattered-sky（不含重复solar disk）或authored-preserve-asset合同；保留完整作者HDR中太阳意味着原有overlap风险，不能偷偷删太阳。局部点/聚光不纳入GI首版，但正常主视图direct lighting不被关闭。

donor `sampleEnvEquirect` 有luminance knee5、asymptote15的soft compression与默认LOD4；这不是无界physical HDR。推荐保留为**明确可记录的donor environment response**，核心parity fixtures用相同输入/单位；EEngine physical环境编码/采样几何是ADAPT。若用户要求raw physical HDR，须显式切换profile并单独验收MSME/guiding/HDR成本，不暗中删clamp后称逐项相同。cache全程unexposed linear Rec709，与当前lighting shader域一致；Native最终统一转Rec2020并乘GPU preExposure一次，不把preExposure写进cache或让exposure变化清GI。

## 9. 完整每帧pipeline与调度上界

推荐core（C0 inline成立、单View、无diagnostic/无scene rebuild）：

| 顺序 | GPU工作 | dispatch | 工作域 |
| --- | --- | --- | --- |
| 0 | 既有Visibility raster/depth | 不计新GI dispatch | 既有macro stage |
| 1 | prepare counters/old-active lifecycle validity/旧age args | 1 | previous active；至少一组保证lane0写固定header |
| 2 | find_missing，使用old grid/valid flags/previous moments | 1 | full screen 8×8 |
| 3 | freeze winner parent seed/必要identity | 0 | 融合Find唯一winner，age前完成 |
| 4 | age/retire/recycle/survivors append | 1 | previous active |
| 5 | allocate/newborn seed/append active | 1 | candidates，pool满则明确spawn失败计数 |
| 6 | finalize counts+current indirect args | 1 | header |
| 7 | grid clear/count/scan/collect/prefix/merge/slot | 7 | N cells/active/memberships |
| 8 | integrate：串行samples+inline query+sun+previousGI+guiding+MSME+next radial | 1 | current active，GPU indirect |
| 9 | resolve：weighted donor lookup，完整写屏幕texture | 1 | full screen |
| 10 | 既有Native Surface消费 | 0新增dispatch | 每有效fragment一次GI textureLoad |

稳定core实现为**14 dispatch、2个新增full-screen compute、0个常规pool-capacity扫描**；另有1个当前instance lifecycle dispatch（同command多View共享）。其余是active-list/tile/cell工作；grid header clear是有consumer的必要N域，不清整个list/guiding/radial。初始化至少pool/free/headers与grid初始化工作，单列，不当稳定成本。radial update融合在integrate；Composite计入既有Surface的incremental read/multiply，无新全屏composite。CPU固定编码这些dispatch，不按sample/per-ray循环发pass。

这个数只对已准入的inline tracing view成立。AS更新、instance transform/TLAS、VT feedback、资源publication、diagnostic reductions、debug overlay为条件工作；必须报告实际dispatch加和。一个FrameGraph macro不等于一个WebGPU compute pass；可在一个compute pass内顺序dispatch、使用dispatch级storage依赖，绝不能用shader内假全局barrier替代必要边界。计时profile可拆scope，记录其marker成本。

WorldQuery独立GPU timing在fused版本不能由timestamp直接插到WGSL函数内部。报告Integrate总时间+ray/node/triangle计数；独立frozen-query诊断重放用于分解，明确不是生产时序的可加子区间。不得在UI虚构同时可精确测出的Integrate、Radial、WorldQuery三个互不重叠时间。

## 10. 生命周期、动态geometry与多View

- **static + rigid dynamic**：首版按captured instance lineage、geometry/transform/material revision retire/invalidate，重新spawn；不把动过的旧位置继续贡献到新表面。geometry不变但变换变化可复用object-space BLAS、更新captured TLAS；不重建全部静态BLAS。
- 首版不做local-anchor随物体移动；这少了GIBS页19–20的local transform attachment复用，是明确EENGINE lifecycle profile。它支持rigid正确位置，但不承诺快速运动表面的cache连续性/离屏重建；移动物体离屏后新表面无seed，这是screen-driven donor的实际能力边界。若产品要求无缝跟随，再独立增加local anchor，而非resolve provenance。
- lifecycle validation在find之前生成valid flag，find跳过无效old entries；age真正回收。screen/transport最终只访问current active grid；不在每像素做多wordidentity比较。
- 太阳/环境连续变化走MSME与adaptive requests，不每帧清所有cache。刚体改变也会影响其他surfel照明，这由后续world sampling响应；几何owner retire不等于已无历史光照滞后。正式测ghosting/response latency。
- 准备、encode、submit严格分开：encoder未submit的abort不推进CPU frame/parity/counters角色；正常submission observer才推进previous/next。submitted failure poison该cache/query publication，不能继续借旧可信标记；device loss销毁并按能力重新创建。只借用外层submit，不增加GI独立submit/readback。
- 记录header记录device/scene/query-generation和配置layout；late mutation需重捕获或abort，不允许混合cuts/material/instances。资源经最后consumer fence退休；避免长寿命device.lost闭包强持有已退休owner。
- **多View选择每View独立pool/grid/history，WorldRay scene/BLAS/material publication共享。** donor grid/radius/spawn依赖camera，用一个world pool在任意View顺序间切camera并不等价。此决策使每cache唯一writer，避免新anchor-owner hierarchy；代价是GI内存/rays乘启用GI的View数。不是复制Renderer或另建多档管线。若要多View共享GI，是后续明确的算法/成本决策，不能免费承诺既有world-once效果。
- Resize只改本View的candidate/resolve，不清world场景query或重编与extent无关的integrate。GI off释放/按fence退休本View产品；不留下永久debug资源。layout/capacity更改需新pool冷启动，不能越界复用。

## 11. Native消费与最终产品

唯一产品 `SurfelGiDiffuse`：full extent `rgba16float`（donor baseline），RGB为D，alpha只供availability/diagnostic，不成为plane/provenance门禁。每lane包括background/无支持/odd tail必须完整写；无支持输出0，维持donor缺覆盖时黑GI，不偷偷加probe/SSGI。有效且不足confidence的权重按donor处理。

Native在当前pixel一次`textureLoad`，做`D*material.diffuse`。这替代该材质的环境diffuse IBL，不再相加一份environment irradiance；specular IBL/SSSR保留。GI已积分几何可见性，不再次乘屏幕XeGTAO；material AO是否乘由现有transport/detail合同明确执行一次，donor对照fixture设1。这不是修改整个主视图BRDF/normal/full-rate材质能力。

RGBA16F不能表达超过65504的D：不允许静默饱和后声称HDR正确。profile准入需检查实际输入范围；HDR语义fixture必要时使用rgba32float产品（明确额外15.82 MiB/1080p，非滤波textureLoad不依赖float32-filterable）。A单元锁定representation/limit；不因测试失败放松范围。

`ScgiNativeWindow`、`ScgiLightingWindow`、field目录copy、source reconstruction、plane/identity门禁、Gather source export与reactivity链一并删除。若Temporal需要GI change/reactivity，只接真实新owner的独立简量产品并计成本，不把旧source记录复活。

## 12. Memory / Ray Budget / Cost Card

### 12.1 可复算内存，非adapter可用显存承诺

MiB按2²⁰。以下为单View、8cascade、1080p、RGBA16F、无debug；WorldRay/geometry/material共享成本另列。

| 项 | K32768（起始调试容量） | K65536 | K262144（donor desktop） |
| --- | ---: | ---: | ---: |
| Pool 996*K | 31.125 | 62.25 | 249.00 |
| Grid offsets +64*(N+1)list | 65.00 | 65.00 | 65.00 |
| Candidate/seed 400*T | 12.36 | 12.36 | 12.36 |
| Resolve RGBA16F | 15.82 | 15.82 | 15.82 |
| Blue noise（device共享） | 4.00 | 4.00 | 4.00 |
| 小计（不含下列项） | 128.31 | 159.43 | 346.18 |

另有header/scan、pipeline/driver、WorldRay tracing view、AS/TLAS/instance snapshot、既有geometry/texture/VT working set、有限lane-private stack spill和diagnostic。每并发integrate lane保留136u32 spill则为544*A B：K32768上界17 MiB，K262144为136 MiB；它不再乘rays/sample，但不是零scratch。GI reference贴图每材质1024²RGBA8为4 MiB/material，**不复制donor这项税**。

若保留old-grid跨当前build之后的consumer，必须另加一份grid；本pipeline在build前结束old-grid consumers，只需一份grid。6cascadegrid为48.75 MiB，降低cascade范围是明确profile变化，不伪称相同coverage。allocation前检查storage binding、buffer、texture dimension、workgroup、storage/sampled/sampler/uniform总数和全部retained峰值；不能用总VRAM估计替代WebGPU limits。

### 12.2 Rays上界

设alive数A，新生B，不稳定U，其余S，`A=B+U+S`。默认GI ray请求 `R=32B+16U+4S`；额外probe按**slot ID**谓词计算，`P<=min(A,ceil(K/4))`。只有ID低位大致均匀时才约为A/4，稀疏active list不能假设如此。hit fraction h，则实际query约 `R*(1+h)+P`，通用保守上界65A，满pool时收紧为`64K+ceil(K/4)`。shadow any-hit只改变traversal工作，不抹掉ray计数。

| A | stable GI rays | all newborn GI rays | traversal worst（K262144，含sun/probe） |
| ---: | ---: | ---: | ---: |
| 16384 | 65536 | 524288 | 1064960 |
| 32768 | 131072 | 1048576 | 2129920 |
| 65536 | 262144 | 2097152 | 4259840 |
| 262144 | 1048576 | 8388608 | 16842752 |

这些是有限capacity下的硬上界，不是长期实时建议值。首轮parity保留4/16/32，不伪造一个更小的global cap而仍声称逐surfel一致。K是能力/质量参数，不随pixel数发ray；spawn上限仍由tile候选决定。

建议在parity集中验证后，同一模块的第二轮优先评审GIBS页78的global proportional ray grant（而不是half-res先行）：例如目标GI131072+probe8192，含sun总上限270336。它会降低拥挤/变化时per-surfel实际样本数/收敛速度，属明确扩展，**尚未批准、未实现**；完整计数/grant/fairness/精确整数上界需独立设计，不能用浮点prefix偷偷漏预算。首版是否需要它才能真正实时，由D单元真实数据决定，不用预设“4 rays就必然便宜”。

### 12.3 主要成本与风险

| 工作 | ideal / expected / worst及ADD |
| --- | --- |
| Find | 空背景低读 / 满屏有效并查old grid / 1080p×128≈2.65亿候选；2次几何重建之一，非免费spawn |
| Grid | cells clear+prefix固定约1MiB header / active多cell原子与scatter / 高重叠导致L容量失败；不按64每cell偷截 |
| Integrate | env miss无material/sun / 混合hit+previous32个surfel / newborn32样本全hit+长BVH路径；随机AS/texture/grid访问，guiding每样本更新 |
| Radial | 无支持不开MSM / bounce point+screen4tap / 1080p×64×4×16B≈7.91GiB逻辑moment读取（缓存可复用，非实测DRAM）及MSM4 ALU；2×256K持久字节 |
| Resolve | 空grid / 通常若干surfel / 1080p×64≈1.327亿surfel读取；输出15.82MiB/frame；须测fetch与贡献两种分布 |
| Surface | 固定一次texel读取+RGB multiply / 与material shading融合 / full extent和HDRformat增加带宽；删除原field/provenance/window循环 |

首版是功能新增/替换，不要求每步比GI off更快。最终相对R14“明显更快”是待同条件实测的资格，不是设计结论。1080p Balanced可用**候选**预算：GI合计P50≤5ms/P95≤7ms，其中Resolve P50≤1.5ms/P95≤2ms、query不出现持续几十ms，Surface增量接近一次load；这是待目标GPU校准的工程目标，不是oracle阈值、已达结果或4GB兼容承诺。记录冷热/thermal稳定、CPU编码、PSO编译、VRAM峰值、实际场景/相机/setting，不拿最快帧或frozen子阶段和代替整帧。

## 13. 新目录与公开API

```text
engine/src/render/gi/surfel/
  SurfelGiRenderer.ts        # View composition / publication
  SurfelGiSettings.ts        # defaults/profile/limits
  SurfelGiAbi.ts             # single host/WGSL layout owner
  SurfelGiPool.ts            # pool/lifecycle/active/free
  SurfelGiGrid.ts            # dense cascades + scan
  SurfelGiSpawn.ts           # find/seed/allocate/age kernels
  SurfelGiIntegrator.ts      # guided serial loop/MSME/radial integration
  SurfelGiScreen.ts         # Find + full-rate Resolve + demand debug
  SurfelGiLifecycle.ts      # exact instance revision projection
engine/src/render/rayquery/
  WorldRayAbi.ts / WorldRayScene.ts / WorldRayBvh.ts
  WorldRayBindings.ts / WorldRayMaterial.ts
  WorldRayCapacity.ts / WorldRayBlas.ts / WorldRayGeometry.ts
engine/src/shaders/surfel_*.ts / world_ray_*.ts
engine/src/render/assets/surfel-gi/
  source.json / LICENSE.webgiya.txt / NOTICE.txt / blue-noise asset
examples/modules/surfel-gi/
```

shader entry names：surfel_prepare/find_missing/freeze_seed/age/allocate/args/grid_clear/grid_count/grid_scan/grid_collect/grid_prefix/grid_merge/grid_slot/integrate/resolve。radial是共享math/update函数，无必要不造独立dispatch；debug entry按需。

公开换成 `SurfelGiSettings`、`SURFEL_GI_DEFAULTS`、`SURFEL_GI_PRESETS`、`surfelGi` 配置及新debug枚举。repo内所有实际消费者、导出、FrameProgram request/product/condition、DevTools、example harness一次切换。不保留`SurfaceCacheGiSettings`、旧preset、deprecated shim或永久`new/old`开关。两种容量preset仍是一套算法owner，不是双架构。

## 14. 全部旧 GI 文件分类与删除闭包

此表覆盖基线 `engine/src/render/gi/` **全部39文件**。MIGRATE 表示拆出真实通用逻辑后删原文件；RENAME 不承诺只做文本替换。

| 文件 | 分类 | 处理 |
| --- | --- | --- |
| ScgiAbi.ts | MIGRATE | ray/node/link/instance等通用布局去WorldRayAbi，所有cache/field/provenance记录DELETE |
| ScgiAnchors.ts | DELETE | 新Visibility reconstruction直接供spawn/resolve，不保旧anchor产品 |
| ScgiBvhBuild.ts | RENAME | WorldRayBvh，保留成熟build/refit/来源，移除SCGI类型 |
| ScgiBvhLayout.ts | RENAME | WorldRayBvh布局/limits |
| ScgiCache.ts | DELETE | donor pool/lifecycle替代 |
| ScgiCacheLayout.ts | DELETE | 无旧arena/owner map |
| ScgiCapacity.ts | MIGRATE | 有界arena/descriptor/对齐helper按真实consumer抽出，旧GIplan DELETE |
| ScgiDemand.ts | DELETE | 新owner声明真实产品需求 |
| ScgiEstimator.ts | DELETE | 不复用旧window/light/cohort行为 |
| ScgiEstimatorLayout.ts | DELETE | 无L1/旧cohort |
| ScgiFilter.ts | DELETE | MSME直接移植，无A1/A2 |
| ScgiFiltering.ts | DELETE | 旧算法退休 |
| ScgiGather.ts | DELETE | 无双系统/residual |
| ScgiGatherLayout.ts | DELETE | 同上 |
| ScgiGatherWork.ts | DELETE | 同上 |
| ScgiInfluenceLayout.ts | DELETE | donor grid接管 |
| ScgiInvalidation.ts | DELETE | 生命周期新owner直接处理，不沿用plane规则 |
| ScgiLightingWindow.ts | DELETE | 新纹理产品无需灯光窗口 |
| ScgiNativeWindow.ts | DELETE | 一次texelLoad替代 |
| ScgiPublication.ts | DELETE | 新owner小型publication，保submit/abort语义而非旧产品ABI |
| ScgiQueryArena.ts | MIGRATE | WorldRayArena：保有界AS/page/lease；inline tracing view需真实适配 |
| ScgiQueryBlas.ts | RENAME | WorldRayBlas，保静态共享/最后fence退休 |
| ScgiQueryExecution.ts | MIGRATE | 保通用query合同/独立oracle所需部分；旧wavefront控制不作为Surfel hot path |
| ScgiQueryGeometry.ts | RENAME | WorldRayGeometry，复用Product解码/bounds |
| ScgiQueryHitWork.ts | MIGRATE | 有真实独立query消费者才保留compact helper，否则删除旧fan-out |
| ScgiQueryRayCount.ts | MIGRATE | 有真实consumer才迁移通用count/indirect，删除旧descriptor耦合 |
| ScgiQueryRouteWork.ts | MIGRATE | checked stack/有限路由抽出，旧生产route循环不继承 |
| ScgiQueryScene.ts | MIGRATE | WorldRayScene，去ReceiverSnapshot/SCGIsettings；保完整off-screen world |
| ScgiQueryScenePublication.ts | RENAME | WorldRayScene publication/fence |
| ScgiQueryTraversal.ts | MIGRATE | 提取inline traversal，独立批query有需求才保留wrapper |
| ScgiReceiverSnapshot.ts | DELETE | 旧screen provenance删除；底层GeometryQueryInstanceSnapshot直接REUSE |
| ScgiReconstruction.ts | DELETE | 不复用旧L1/source/plane重建 |
| ScgiRenderer.ts | DELETE | 新SurfelGiRenderer不继承旧类 |
| ScgiRuntime.ts | DELETE | 不复制重型旧world/field transaction；保必须生命周期语义 |
| ScgiSampling.ts | DELETE | donor noise/PDF替换 |
| ScgiSpatial.ts | DELETE | donor grid/radius替换 |
| ScgiSupport.ts | DELETE | donor lists/resolve替换 |
| ScgiVisibility.ts | DELETE | donor MSM4替换，旧二矩不混入 |
| SurfaceCacheGiSettings.ts | DELETE | breaking public API统一改 |

REUSE（不复制）：GpuScene、NativeVisibility/共享geometry decoder、GeometryProduct/QueryCut/Coverage/InstanceSnapshot/Transforms、Native material publication/TextureResidency/VT、FrameGraph/GPUCommandContext、GPU timing、PhysicalEnvironment、radiometry。现有blue-noise系统只有loader/resource管理可复用，采样数据与索引按本donor。

shader删除：`scgi_anchor/cache/estimator/filter/gather/gather_source/influence/invalidation/lighting_gather/native/occlusion`；`scgi_bvh_build/query_geometry/query_scene/query_stack`迁移为world_ray命名并清imports/保license。旧`native_diffuse_hit`如果仍有非GIconsumer仅按需求保留；GI必须接新轻量projection。所有旧tests/validation/labs/registry按必要语义迁移，旧算法表示fixture退休；不为旧fixture恢复production owner。

## 15. Demo、debug与来源迁移

新 `examples/modules/surfel-gi/`，不把旧scgi-cornell-box改成双系统。首批同一example内scene presets：Cornell/interior、procedural WebGIYA-style room、Sun方向/强度变化、camera motion/new view、thin wall/corner/stacked floors；另加rigid移动/删除/reuse验证。尽量移植`content.ts`的房间布局与参数，但model/HDR逐assetlicense未闭合前用结构等价的本地procedural几何与已许可资源；不能把repo根MIT当所有Sponza/bust/HDR的许可证。

UI：GI on/off、base samples、guiding开关/概率、MSME mean/variance/inconsistency、active/new/retired/free、grid occupancy/cascade、radial debug开关、single/multibounce、environment intensity、direct/indirect scale；radial off只作带明显标识的诊断ablation，默认生产必须on。

Donor的`albedoBoost`保留为显式设置（默认1，room可设1.2），逐hit执行上游luminance重映射；不以提高默认反照率冒充物理能量或收敛改善。

Debug views：positions/normals/radius/age/D、8×8 guiding、radial atlas/visibility/rejected contribution、grid cascades、resolve weight/fetched count/accepted count；保留cross-wall定位。debug资源按需分配/退休，不常驻每pixel debugbuffer。

timing按真实pass报告Spawn/seed/Allocate/Age/grid7/Integrate/Resolve；Composite为Surface增量，WorldQuery/radial若融合则标“包含于Integrate”，诊断重放独立列。计数：GI/probe/shadow rays、rays/surfel、nodes/triangles/ray、hit/miss/unknown/fault、active/capacity、grid total/occupancy P50/P95/max、memory峰值、resolve fetched/accepted平均/P50/P95/max。histogram/reduction只在profiling启用，异步低频读回，绝不驱动本帧work。

MIT notice随移植源码/发行资源保留，noise附CC0来源；source manifest记录函数/阶段→本地owner与差异，来源账本只写reviewed/planned，等WGSL/CPU oracle和真实新production consumer都有证据再升级adoption。

## 16. 验证、切换与待确认决策

按[执行计划](../implementation/eengine-surfel-gi-v2-execution-2026-11.md) A/source+ABI+math → C0/inline resource可行性 → B/pool+grid → C1/query+material+integrator frozen oracle → D/完整Cornell/room闭包 → 原子生产切换/删除 → E/Dungeon/Sponza组合与成本。没有在每patch跑全套Renderer或Sponza；没有只跑math就声称系统完成。

新模块先在isolated test/demo entry构建完整闭包，不对生产consumers逐个迁移。D证明必要正确性/生命周期后，在一个coherent单元统一Renderer/API/FrameProgram/Surface/examples接线并删除旧生产SCGI。切换单元集中fresh build:test、接线/画面、abort/retry/resize/loss、多View资源上界；E的大场景未跑就明确列未验证，不拿它掩盖已发现容量/漏工作错误。

需要本轮确认的实际取舍是：

1. **采用inline donor-parity为首选，C0先证resource全集；不符合时重新评审，不自动启用旧query风格wavefront。** 这是最大可行性/性能风险。
2. **screen/spawn使用无normal-map的authored normal、hit为几何normal；rigid通过retire/refill而非local-anchor附着；每View独立cache。** 三者都明确能力/成本影响，不能用“平台适配”藏起来。
3. **保留donor环境soft response和4/16/32首轮profile；先拿到真实闭包数据，再决定GIBS global ray cap/物理HDR/half-rate等扩展。** 如果要求第一生产版本立刻同时有严格较小总ray cap，就需在确认时把它列为单独批准的GIBS扩展，不叫严格WebGIYA parity。

这些决策确认后才实施。当前结论是：方向值得彻底替换，但性能优势必须通过上述执行方式与实际working set获得，不能仅由donor名字、少量surfels或删除文件数量推出。

## 17. 本轮实现补充（2026-11-03）

- GI material以native依赖投影执行baseColor/metallic及必要alpha；不同于full Surface BRDF。C/X/Y相同对应donor diffuseArray显式level0，VT仍使用现有完整tail/feedback，不冒称ray differentials。objectPosition/normal与worldPosition/normal分开；不支持的live input明确拒绝。
- Scene cut冷IO不抛普通帧失败：请求所有exact cuts，尚未frame-readable的asset发布inactive cut；GeometryQueryCoverage使其成为unknown，whole-surfel cohort保留previous，不伪装environment。空TLAS也先检查coverage，真正空world才miss。
- 静态canonical BLAS若因旧generation/碎片跨物理page，冷publication构建完整packed tracing view，增加一次完整hierarchy+triangle copy/scene generation；不按ray或stable frame复制。该适配保算法，但峰值必须计入共享AS成本。
- 当前GPU实际adapter storage binding最大2147483644 B；小oracle默认协商128 MiB，而Renderer已有代码协商adapter真实limit。K262144池249 MiB和stack136 MiB在默认128 MiB device上拒绝，不等同于当前adapter能力不支持。没有为绕限缩distribution、精度或ray数。
- full-rate Resolve输出RGBA16F；超过65504或非finite显式fault，不静默饱和。当前正式profile不是任意无界HDR。
- Native Surface只读D纹理并乘diffuse/material visibility，不再世界lookup/plane/provenance/Native source导出或15tap恢复。lighting directory恢复32 B ranges且不存GI；不留deprecated API。
- debug/diagnostic关闭时无readback；显式请求只把COPY录进下一正常frame encoder，末尾fence后map，绝不增加effect submit。GI/probe/Sun/hit/node计数为shader specialization；radial/WorldRay融合在Integrate，不能重复相加计时。

## 18. 执行表达补充（不改变 Donor 数学）

- Pool仍996B/slot；同一binding内数值`array<u32>`与末尾atomic touched分域，只有importance/control原子。Find/Resolve同dispatch单调max先load筛掉已饱和值，Age在独立dispatch交换；不会丢donor最大income。拒绝让每次普通position/moment/radial读取都走atomic。
- Resolve profiling直方图先在8x8 workgroup归约，最后累加global，避免数百万像素争用少数计数器；profiling off不读取诊断。debug atlas直接覆盖既有输出，不额外建atlas/pass。
- Inline stack为depth-major SoA，完整136个slot语义不变；前16层以32lane分离workgroup hot stack保存、余层storage spill，资源绑定数不增加。Guiding72f32临时state也按lane放workgroup，逐sample PDF/学习顺序不变；32lane总workgroup11264B，低于baseline16KiB，Radial仍previous/next。
- `indirect[0]`为64lane lifecycle/grid args，`indirect[16]`为32lane integrate args；args shader一次生成，两次buffer copy，无新增dispatch或CPU控制。core仍14dispatch，另instance lifecycle1。
- TLAS叶代表instance×BLAS shard。必须使用完成BLAS root的局部AABB经实际affine变换（outward rounding），不能对每个shard重复整instance AABB；invalid transform/build保留conservative fault路径。属于WorldRay执行修正，不改变donor rays/hits材质语义。
- 新owner及WorldRay分配接入ResourceAccounting；`memoryBytes`明确只列View工作集，WorldRay/geometry/材质/VT、world lifecycle/noise、retiring和峰值另读全Renderer accounting，不能相加重复计算共享资源。

以上变化的实际成本、失败与保留/否决仅见执行记录，不由本节保证性能。

## 19. Donor parity 正确性补充

- Screen与bounce lookup不能误共用小权重拒绝：screen返回`sum/max(1e-5,sumWeight)`，bounce在`sumWeight<1e-5`直接零。radial bilinear的有效权重总和低于`1e-8`须返回未初始化零moment，不保留未归一的微小moment。
- `indirectScale=0`只关闭transport radiance，donor仍执行previous lookup的touched/importance。跳过lookup会改变surfel生命周期；第一版不以开关短路省掉该副作用。
- Environment读取现有**非GGX的radiance mip**，保留LOD4和donor knee5/asymptote15；不能把specular roughness-prefilter mip当成普通环境mip。PhysicalSky和Authored owner本来已创建/持有source mip，新增稳定view发布供GI消费；不新增texture/bytes/dispatch，不改变主视图specular/background。octahedral相对equirectangular的方向表示/足迹仍为明确ADAPT，不宣称任意HDR逐texel等价。
- `tools/surfel-gi-reference.mjs`按manifest核验原文件hash后抽取33个实际WGSL block，仅展开固定desktop constants。测试reference保留原函数体，资源`.value`外壳、WorldRay与radial previous/next为显式facade；Resolve原本是TSL，其literal WGSL translation必须标明是reference translation而非原始WGSL。
- Frozen replay只属于测试宿主：同一pool/grid/frame，记录并检查ray/hit/albedo，比较完整next MSME/guiding/radial和importance；每轮还原输入后再记录整个Integrate dispatch的timestamp。hit replay会改变执行依赖和cache/occupancy，时间差不是可相加的纯函数成本，不成为生产fallback或新算法profile。
