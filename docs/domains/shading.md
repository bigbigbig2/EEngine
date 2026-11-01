---
id: shading
kind: domain
owner: shading
state: current
verifies:
  files:
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/render/reflections
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/shaders/sssr_reproject.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/shaders/sssr_denoiser_common.ts
    - engine/src/shaders/sssr_resolve_temporal.ts
    - engine/src/render/surface/SurfaceV4.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_local_lighting.ts
    - engine/src/render/environment/PhysicalEnvironmentState.ts
    - engine/src/render/gi
    - engine/src/render/FrameInstanceTransforms.ts
    - engine/src/shaders/scgi_anchor.ts
    - engine/src/shaders/scgi_query_scene.ts
    - engine/src/shaders/scgi_estimator.ts
    - engine/src/shaders/scgi_filter.ts
    - engine/src/shaders/scgi_native.ts
    - engine/src/shaders/specular_ambient_occlusion.ts
    - engine/src/shaders/scgi_gather.ts
    - engine/src/shaders/scgi_gather_source.ts
    - engine/src/shaders/scgi_lighting_gather.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/shaders/native_environment_brdf.ts
    - engine/src/shaders/native_environment_sample.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/gpu/GpuAuthoredEnvironment.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/gpu/GpuVsmFilterAbi.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/render/vsm/VsmFilterNoise.ts
    - engine/src/render/ao
    - engine/src/render/reflections
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/RendererConfig.ts
    - engine/src/shaders/xegtao_denoise.ts
    - engine/src/shaders/xegtao_main.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/NativeMaterialMutation.ts
    - engine/src/debug/RenderDebugView.ts
    - engine/src/gpu/GPUSceneEnvironmentContext.ts
---

# Shading

## 当前源码接线

核对日期：2026-10-15，底座复查基线`2caf5fe2`，后续AO/SSSR增量以本文直接消费者段及模块执行记录为准。Surface 和 LocalLightWork 使用唯一生产入口；Lighting阶段结果与原验收范围只读 [M3 执行计划](../implementation/eengine-v4-lighting-execution-2026-10.md)。未来功能方向从workstream读取，本页不把目标能力写成生产事实。

[GpuNativeMaterialScene](../../engine/src/gpu/GpuNativeMaterialScene.ts) 从 scene material slots、GraphCompiler、TextureResidency 和 cooked Products 建立 immutable native publication。参数及 dynamic inputs 是实例数据；完整物理资源集合决定 BindingSet，Program 由 shader/layout 结构决定。async PSO 未就绪时延迟整 tick；成功提交才切 active，abort 保留 candidate 供 retry，旧 publication 按实际 fence 退休。

每个 authored material source 只保留一份当前 CPU code/binding snapshot。复用依据是 immutable compiled graph/Product、物理 bank view、set generation、texture route、mip 与 live publication 的精确身份和值；资源改变重新建立绑定，Scene resync/device loss 仍由原 owner 处理。材质字段/分量和RuntimeInputs变更事件、TextureResidency publication通知标记dirty；`canPrepareFrame()`稳定路径只检查已选snapshot的ready，dirty时才重新构造/验证数值与物理资源快照，保留candidate/active/abort/retry语义。Canonical编译缓存按scalar/UV/texture/sampler/content等实际依赖精确比较，不以32位hash等于内容相等。该CPU快照不拥有GPU资源或shading结果。

[NativeSurface](../../engine/src/render/surface/NativeSurface.ts) 消费 r32 Visibility、MeshletWork、FrameGeometryArena/vertex sources、frame instances、native publication 与真实 LocalLightWork/VSM/IBL/AO/environment providers。Dense one-route 无 pixel queue；multi-route 在 GPU 构造 compact pixel bins 并 indirect native dispatch。winner geometry、C/X/Y、material、BRDF、lighting 默认在同一 shader 内求值，直接写 pre-exposed working-color HDR 和 demanded reactive。

[LocalLightWorkGenerator](../../engine/src/render/lighting/LocalLightWorkGenerator.ts) 借用 Scene-owned LightDatabase staged-or-active publication 和最终 raw winner/depth，产生 128B parameters/header、8B cluster ranges 与 typed complete/compact IDs。零 local lights 使用 NONE；非零生产默认 SPARSE，预算溢出以完整 DIRECT 同数学求值，自动非零 DIRECT 阈值仍禁用。Renderer 拥有 device-local async pipelines 与 fenced frame allocations，Surface 只读 finalized 产品；cache 图逐帧绑定参数/资源/command，不捕获旧 Scene，Lighting 不再要求 HZB。Sun、VSM、IBL、AO 保持独立 provider。

当前 native IBL 使用共享 `native_environment_brdf.ts`：physical/authored 的 DFG 均为 Fc/total visibility，消费系数 `mix(Fc,Total,F0)`；texel-centred NoV/roughness 做 clamp-to-edge 双线性。Clearcoat 以 Schlick NoV Fresnel 衰减 base lobes 并添加 coat，仍为既有 single-scatter profile。2026-10-29 方向性第一单元：单个 r32uint AO 产品在材质求值后准备一次局部 screen/material/effective visibility 与 world bent normal。环境 diffuse 保持 min 与 multi-bounce，并按 normalize(normal+bent) 转向采样；base/coat 镜面按各自 reflection、perceptual roughness 平方后的 alpha 计算 GTSO，同因子进入 IBL 和 SSSR response/baseline。AO 内容键变更拒绝反射历史，成功提交后才推进 committed key。无新 receiver ABI、pass、history 或全局 Surface cache；direct/emissive/sky 与 SCGI confidence 分支未改。PhysicalEnvironment 分项诊断不改变 IBL cache identity。

分项观察共用既有 16B NativeShadingView 的第 4 个 word，authored/physical 环境均支持 diffuse、combined/base/coat specular、direct 与 emissive；没有 sidecar、额外 Surface invocation 或按模式编译新 program。SSSR receiver 随选择的 base/coat 分量发布，diffuse/direct/emissive 模式不发布有效镜面 response。direct-only 不包含 emissive；无 local-light provider 的正式 lit 路径仍输出材质自发光，不随 local-light 工作裁剪一并丢弃。unlit 表面保持既有显示行为，不属于 lit 分量求和域。实际场景验证覆盖与缺失资源见 AO 执行计划，不据此宣称两个场景均已验收。

2026-10-11 P3：`native_environment_sample.ts` 的 diffuse/specular/coat radiance保持四点f32权重和原roughness整数mip blend，利用neighbor∈[-1,N]的范围删除通用oct wrap的division/modulo，seam/corner/NPOT不变。DFG使用两个IBL owner稳定linear/clamp sampler，Native group1 binding7为float、binding15为filtering sampler；FrameProgram逐帧绑定当前authored或physical owner。环境GGX128/diffuse256、texture尺寸/mips/格式/预算与publication commit/abort/fence不变，无新增GPU pass/texture/history。radiance硬件bilinear候选因HDR精度失败已拒绝，成本与缺项只读[性能执行§5](../implementation/eengine-v4-performance-optimization-execution-2026-10.md#5-p3ibl完整publication优化)。

旧 LightClusterPass、cluster-centric kernels、16B metadata/CAS/private256、legacy lighting_direct 和不可达的 PackedTransparentOitPass/wrapper 已删除；透明并非当前 production producer。GpuFrameCounters schema29 封存旧 local-light 槽位，追加 finalized header 的按需采样复制，不能把这些字段解释为 BRDF evaluations 或真实 DRAM traffic。

生产 Native 使用完整 Final Pixel profile，单 invocation 共用 primary position 完成 Sun 与 Temporal Seed；不保留 Sun continuation/第二 HDR。完整资源 profile 在创建前按协商 limits 校验；超限明确拒绝，不恢复旧路径。FrameGraph 管宏依赖及借给 Surface 的最终 HDR；Surface 只拥有执行 scratch，不 submit。

## 直接消费者与边界

2026-10-30 SSSR SR2：immutable编译图/range证明决定off/base/base-coat，live零参数不删coat。Native发布单buffer平面guide/response/baseline，base24P/dual32P；Surface、SSSR、debug按当前产品范围绑定，背景完整清理。SSR按L保独立历史与单层/双层guide、共享完整队列，变更遵守candidate/abort/retry/fence；不存在coat资源的debug明确inactive。Balanced默认normalized varianceThreshold=.0016，零值保压力配置、High保全采样，阈值进入实际UBO/history key。来源与实际验证/成本限制见[重构执行§8](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。

2026-10-30 SSSR SR1及SR3执行修正：有限追踪终点长度与hit confidence独立；R32F -1表示无endpoint、0是有效长度。Reproject先做逐tap几何/identity资格，可能胜出的候选再取radiance；最终选中后才重新获取4tap guide计算repair统计资格，不为搜索输掉的候选预计算repair指数。普通资格mask缓存，坐标/权重按UV廉价重建。Reproject/Resolve按真实需求使用完整9×9协作或稀疏标量，原4KiB halo复用、额外256B demand；水平两中心用显式vec3累计量，全部barrier保持uniform。完整三阶段滤波、独立lobe历史、顺序scratch及事务不变；实际数值、原失败与成本见[重构执行](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。

2026-10-30 SSSR SR3：Classify仅在已协商subgroups设备使用硬件prefix/count与每非空subgroup范围预留，无能力设备保同owner portable压缩；quad/copy使用显式屏幕坐标交换，不依赖wave大小或lane映射。最终颜色baseline replacement和全部normal/alpha/depth快照由唯一finish dispatch写入，排在两个Reproject读旧guide之后；独立Snapshot已删除。Raw/Reprojected仅在选择对应有效lobe视图时由FrameGraph创建8P临时纹理，在scratch覆盖前复制；Endpoint按需4P buffer区分未追踪/invalid/zero/finite。debug直接显示生产产品，不经过最终FSR3，不反馈材质；正常路径无这些capture/copy。

2026-10-29 AO产品：Renderer 的不可变设置沿既有绑定晚绑定，FrameProgram 唯一启用 directional-medium/high/ultra 和0..3遍空间降噪。Dungeon示例采用 XeGTAO Ultra 9 slices×3 steps/side（54 taps）+3遍联合降噪（Soft）作为画质优先默认，通用Renderer默认仍为High18/1遍（Sharp）；配置与管线key包含实际profile，不是FSR temporal history。Preparation仍为深度重建法线+完整五级weighted深度；Main按上游Algorithm2积分 bent direction，所有工作/最终产品为RGB8方向+A8可见度打包r32uint，每一遍联合降噪均在方向空间加权后normalize/编码，最终仅visibility恢复1.5。无consumer时整链裁剪，中性binding11同为uint；旧四像素/u32 scalar pack和scalar生产profile退休。既有strength在最终源量化之后应用，并同步插值方向，strength0不生产AO。灰度debug只解码A字节，depth-normal debug不冒称bent。没有专属AO history，final颜色仍交FSR3重建，AO temporal preview不回流材质。late-Sun仍保持材质/local/IBL作用域结束后只携带RGB与sun_response，无二次材质求值。执行与验证范围见[AO光照消费执行](../implementation/eengine-ao-lighting-consumption-execution-2026-10.md)。

2026-10-15 SSSR：Native publication按有效需求选择off/sssr-base-coat有限物理profile。Surface在完整winner域发布32B receiver，复用原IBL/DFG/coat计算的真实两套normal/α、响应W和baseline B；背景无效，unlit不作为receiver。SssrRuntime独立管理私有R32F depth、完整SSSR追踪及Reproject→Prefilter→Resolve、base/coat两套history和共享scratch；现有authored/physical specular texture提供屏外补缺。FrameProgram在Sky/Aerial前发布corrected opaque，以同lobe/颜色域的baseline replacement避免重复IBL，随后沿原颜色链显示；不创建opaque color pyramid或第二套材质求值。四个SSR debug读取真实阶段和所选lobe，旧SSR shader/null输入已删除。设置、验证及资源边界只读[SSSR执行§5](../implementation/eengine-sssr-execution-2026-10.md#5-ssr-2-生产接入与逐项复核2026-10-15)。

当前FrameProgram仍没有GI、局部镜面probe、透明合成或局部体积光阶段，indirect diffuse/specular通用debug输入仍为null。GPUSceneEnvironmentContext的probe/Brick4/volumetrics惰性数据及MomentOitReference不能证明这些效果已接入。非零transmission仍被CanonicalMaterial明确拒绝，不能仅取消拒绝而宣称折射/透射可用。

2026-10-17 SCGI基础设施：`render/gi/ScgiRuntime.ts`提供每view独立双world bank、私有scratch/query batch、按binding limit分片的双screen history及submitted/abort/poison/fence退休事务；当前`ScgiAbi.ts`为64B identity、304B patch、112B field、128B anchor与64B continuation。`ScgiCapacity.ts`计算完整arena、有限AS shards、lighting-directory全量/窗口及Native/query descriptor inventory；`ScgiPublication.ts`复用FrameGraph晚绑定slot并验证compound field合同。世界域query cut/页租约与本地query publication消费GpuScene/GeometryProduct；`ScgiAnchors.encodeSceneAnchors`借用同command共享frame records、lineage、Native材质和Product bindings，编码及提交前校验当前publication，anchor产生rank0需求，new-patch seed只消费previous committed world-only field及原guide/scale，初始化A0/A2而不增加真实query样本。query侧已有共享affine、GPU compact分段TLAS、submitted静态BLAS复用、GPU dirty/refit/restructure/rebuild、同提交完整coverage continuation与Native diffuse/emissive projection；VT查询反馈独立通道，沿原atlas/IO/frame publication产生mapping generation，batch独立报告bytes/dispatch/descriptor。非Product或未支持形变为unknown，单面背向diffuse为不可信，不能当天空。ScgiEstimator现已消费真实query/native hit、LightDatabase全灯与PhysicalEnvironment，输出固定分母RGB L1 raw cohort、失败分类/序列与rank1需求；pool保持no-hit、重连接验证完整实例身份，多跳只读previous committed A0。ScgiFilter现已消费完整raw cohort，写A0/relative moments、独立A1/A2与GPU缩放归一half world-only field，真实anchor seed可消费。ScgiInvalidation在GPU比较同source snapshot的old/new bounds/identity/material/affine，overflow全dirty；filter按revision/age降confidence并由原cache轮转更新。lookup访问经原子归并后写candidate lastAccess。FrameProgram/RendererCore已接入生产基础GI，Native最终融合与目录stripe接线由SCGI-8完成。单元状态和验证限制只读[SCGI执行](../implementation/eengine-surface-cache-gi-execution-2026-10.md)。

2026-10-13：Native 的 VSM 默认为4点旋转Vogel、1.5 shadow texel半径；可选择稳定raw gather 2×2或单点，零半径圆盘在CPU折叠成单点。每个receiver只调用一次含fine/coarse回退的页查询，所有tap复用结果；无效页及反向深度空零继续返回中性可见度。已有base/coat BRDF响应都为零时在查询前退出；Bias使用已有几何平面按实际读取texel中心修正，Depth/Angular默认1/1，重复Normal/Slope与per-axis配置、旧16点核、死`ShadowContract`已删除。深度/坐标保持f32，没有稀疏两点猜测、专用shadow history或新增GPU pass。成本与画质边界只读[V5执行§8.3](../implementation/eengine-v5-final-pixel-performance-execution-2026-10.md#83-vsm采样与bias优化2026-10-13)。

NativeVisibilityPass 和 VSM native alpha caster 消费同一 native material publication。Native 在一次 winner/geometry 恢复后直接写 Seed rgba32float（xy motion、zw previous/current view depth）、response rgba8unorm、完整 identity rgba32uint。NativeTemporalSeed 拥有 identity pair 与成功提交事务，cached graph late bind 当前角色；classification 不读 Visibility/Depth/Geometry/Instances，产生 upscale/debug mask。Native V2直接消费Seed/response/完整identity，按AMD参考仅为颜色历史选择前景receiver；不改变Seed本身的逐pixel事实。classifier仅为true upscale和Temporal debug产生mask；AA-off由完整Native writer证明identity提交，不执行无人消费的classifier。FSR只拥有true upscale；旧Facts/Aux及旧NativeTemporalPasses已删除。background、Sky/Aerial、Radiometry/Post/Present 保持各自 owner。

旧 SurfaceWorkRuntime、GPU Tape/ExactDag interpreter、Closure Cache、coherence、field/signal heap、global Signal History 和 generic opaque Reconstruct 已从本工作树删除；不保留 adapter 或第二条生产路径。资产 cook、Graph 数学/CPU oracle、Geometry、providers、FrameGraph 与 Registry 生命周期继续由真实 owner 持有。历史 B2 数值失败没有被追认为修复；存活语义由 native update/publication/abort-retry/HDR 测试承担。

2026-11-01 开源运行时合并：GI owner跟随远程 `WorldRenderState`，同一command首个稳定View独占world/transport更新，其余View只读world并生成私有A1/field/Gather；screen/history/lease独立，不恢复Renderer全局GI facade。receiver publication用16B header＋112N紧凑记录＋4D physical→compact与4N compact→physical精确目录连接Raster物理槽与world-local query ordinal，无hash/截断/新binding；Gather current/previous staging与query admission按完整字节计入。异步configure候选明确保活，不能被旧frame fence collect提前销毁。完整结果与保留画质缺口见[合并记录](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#16-远程开源重构合并2026-11-01)。

2026-11-01 SCGI R12当前实现：punctual transport整体切为hemisphere hit上的单CDF light NEE，保point/spot/radius/range/完整PDF与有限endpoint可见性、精确Native diffuse/normal/material/unknown；旧光源发射pool/重连接ABI、dispatch、lightSamples/connectionSamples设置及UI已退休，attempt serial只按实际hemi N推进。continuation完整27cell/9bin不减工作，先geometry后完整11lane读取，接受顺序/数值不变。A0保原source-derived数学；仅输出A2按short-minus-long均值的协方差缩放drift variance，0.91/0.995/0.25不变，无新history/blur/sample/binding/submit。filterEpoch6；A0激进响应/lagged候选因偏差撤回。固定点、配对时序、组合/失败与剩余块感见[执行§18](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#18-scgi-r12-固定点估计器与配对搜索2026-11-01)，非全场多跳truth或最终性能资格。

2026-11-01 SCGI R11当前实现：query hit的compact ordinal在持久bounce request写入之前，经同immutable publication反向目录恢复真实physical slot；estimator复用binding8读取snapshot lineage/reverse，代表validator不再因compact/physical错位反复淘汰隐藏rank1。field跨cascade权使用实际radial support mass×maturity，不再按receiver到allocation sphere的距离强压fine；continuation在同半径1scale的27cell×9邻bin内归一读取已提交previous A0，保完整11依赖、lifetime/transport/epoch/normal/双plane，仍允许rank1。没有新增样本、binding、dispatch、submit或屏幕history，snapshot增加4N bytes；source temporal/A2保原数学，独立post moments候选实测恶化已撤回。画面仍有低频误差/静态噪声，实际结果见[执行§17](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#17-scgi-r11-合并后身份与支持修复2026-11-01)，不将coverage/有限收敛改进称完全修好。

2026-11-01 SCGI R10当前实现：显式immutable `cacheFocus`（null=真实camera跟随）仅决定cache allocation/scroll/header和全部world读取的空间，Native材质/query锥/Gather/motion仍真实camera；committed focus/mode/maximumRadius在evidence可见，abort不发布候选。Cornell使用orbit target，不随zoom把观察对象移出46m有限工作域。A1改既有world patch域确定性radial半径2scale/5³cell近bin，读取A0、不反馈A0/previous；完整11lane/normal/原scale双plane，只有切向输出平滑范围扩大，A2统计不变，spatial开关保留、spatialTaps退休。64B screen/Native/Gather/全目录route不变，无新GPU产品/submit。来源Local与有限范围/偏差/成本只读[执行§15](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#15-scgi-r10-远近覆盖与粗场光斑2026-11-01)，不能称无限farGI或最终画质达标。

2026-10-31 SCGI R9当前实现（取代下述R8 screen reconstruction规则）：field按每cascade邻接27cell/折叠oct近bin、有精确11lane依赖/normal/双plane/scale支持的compact radial SH归一，不依screen-index随机选tap；真实cohort成熟度只影响细粗支持归一交接，不乘暗照度。Native四点bilinear＋原geometry权，零支持才有界radius5/center/八邻，Gather同权有符号修正/所有full-stripe-remap和64B ABI不变。健康同cell同面代表只touch，tangent距离超过consumer半径不当owner失效；故障8帧重试/真实身份affine变化仍reset/退休。`ScgiAnchors`先新增一条GPU indirect sparse world seed从已提交A0初始化effective16/real0，不读本次seed；无支持再走原screen motion seed。没有新像素buffer/history/binding或frame submit；删除公开lookupTaps及无效示例UI。实际多视图/移动/数值/完整链检查与残余质量只读[执行§14](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#14-scgi-r9-连续运动质量闭包2026-11-01)，不以光滑截图宣称物理误差已达标。

2026-10-31 SCGI R8当前实现：`ScgiDemand`完整half域互质仿射priority＋commit旋转，在相同Q预算下空间打散新表面需求；代表仅在显著cell-center改进或有界failed-origin retry时换位，任何换位重启transport数值并保attempt序列，兼容需求只续liveness/rank。field完全无支持时邻接27cell×16bin保原资格找最近支持，Native原2disk全miss才center/八邻恢复，精确slot/Visibility/normal/双plane/HDR与原5half halo不变。`availability`调试显示实际重建绿/红而非confidence，filterControl2/3统计补洞触发/成功、4计可用rank0，cache counter36为relocation；不新增buffer/binding/pass或改变64B ABI。原场景720p/1080p固定路径逐帧画质检查及全部route/动态/abort/退休结果见[SCGI执行§13](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#13-scgi-r8-画质闭包实施结果2026-10-31)。原脏边/条带铺光已大幅改善，剩余MC噪声/粗场/复杂场景成本和点光阴影不冒称已解决；来源仍Local/Reference，不提升源性能声明。

2026-10-31 SCGI R7当前实现：Gather transport依赖比较unjittered view/projection提交快照，abort/晚变更不推进，reproject仍用实际jitter矩阵；GPU valid probe prefix、真实batch ray count与indirect query保全部D，方向映射8B＋active IDs4B/probe。project每probe工作组、`nextPow2(min(D,64))`lane合作归约，固定N/PDF/Gram/signed SH/missing-zero不变；probe word35复用reserved lane存scale、word36为归一variance，支持signed HDR1e30时域。Native exact source共享与合格visibility/missing软件ray、world/residual隔离不变，frame参数/group和稳定texture views复用。screen lookup每receiver/A1预取完整11lane支持依赖，删动态数组反复恢复和等价重复校验，没有降低half域、tap或薄面安全；同真实场输入whole-field逐byte一致。完整场景、生命周期、局部成本及残余噪声/边缘暗点只读[SCGI重构执行§12](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#12-scgi-r7-实施结果2026-10-31)；局部重构不证明AAA最终质量、源Compute性能或4GB复杂场景资格，低D合作project也并非净提速。

2026-10-31 SCGI R6当前实现：receiver与world field/history分别64B/H与64B/H/role，保持ceil half域；16B完整reference＋112B/instance不可变发布快照无损恢复身份，query/screen独立lease、最后seed fence退休。cache新/reset代表压紧indirect seed，默认不再全H准备previous position/motion。lookup独立位置/cone寻址、中心0.01/rank0/有效归一；Native两tap/radius5盘状normal/plane重建，在实际shaded normal求值，保精确instance/双plane安全。full/stripe连续区间合并copy、remap完整5half halo；Gather/source/residual/debug/FrameProgram全部使用新ABI，既有满16SSBO/16sampled route不增加绑定。`surfaceCacheGiEvidence`公开screen strides与device级snapshot live/peak/retiring范围，不能把192H节省等同整个GI性能。55项合同、独立非恒定数值与真实主链局部接线结果见[SCGI重构执行§11](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#11-scgi-r6-实施结果2026-10-31)；后文旧112B/128B为历史时点，当前以本段为准。该段为R6时点，Gather执行和整链检查现见上文R7；正式全Renderer资格与未满足的画质目标不追认为完成。

2026-10-31 SCGI R5当前实现：`ScgiSampling`稳定slot/lifetime独立Kronecker维度与完整attempt serial；`ScgiFiltering`short moments、effective32/seed16、A0/A2源数学，真实cohorts单独记录；A1采用patch/frame square采样。`SurfaceCacheGiSettings.updateMode`显式all-active/bounded，source-derived默认hemi2/connect2/pool128；Native有效transport替代diffuse IBL，统计confidence仅debug，invalid才fallback，Gather有效性不再由confidence0否决。HDR/unknown/inside/previous-only和完整材质能力保留；本段R5时点的112B屏幕产品与Native四tap已由上文R6替换。实际证据和限制见[SCGI重构执行§10](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#10-scgi-r5-实施结果2026-10-31)，不据局部通过宣称最终画质/源性能等价。

2026-10-31 SCGI R4当前实现：`ScgiRuntime`单份queue-ordered world承载稳定slot、metadata、A2/stats，previous A0以独立64B/slot数值双角色发布；`ScgiCache`唯一winner刷新/替换代表，vector prefix共享free/live/category，persistent claims按touched IDs清理，无物理defrag或world bank copy。`ScgiInvalidation`核对当前instance/material/geometry/affine，`ScgiSpatial`统一旋转oct与球形cascade；Estimator通过current topology定位并验证previous numeric lifetime/transport，rank1需求同提交消费且成功continuation续命。screen仍112B，采样/能量/重建/Gather后续重构未完成。当前唯一步骤与证据见[SCGI重构执行](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#9-scgi-r4-实施结果2026-10-31)；下文日期段落保留各历史时点，不把旧双bank/defrag描述当当前owner。

2026-10-17 SCGI生产切换：`ScgiRenderer`组合真实query/cache/anchor/estimator/filter；公开`surfaceCacheGi`设置、preset与debug沿FrameProgram进入Surface前宏stage。GI私有112B half field/history分片经有序copy/halo供Native消费；96B lighting ranges保留全部local/VSM/solar/noise引用，单次window×bin partition，必要时GPU gather七个keyed VSM descriptor，无新增Native绑定。Native在真实shaded normal评价SH，以confidence混合environment×AO，材质occlusion仅一次，GI lighting response进入原Temporal；SSSR继续消费被GI照亮的Surface。默认关闭，启用后无旧GI选择器。旧probe/atlas/long-range/screen-diffuse与无consumer的旧BLAS/TLAS已删除，DynamicBvh cooker保留。缺页/非Product/不支持的形变保持unknown；不会把不完整AS当天空。近场residual未实施，完整画质与性能资格仍归后续单元。

2026-10-17 SCGI近场接线：可选`ScgiGather`在同一SCGI owner下复用query scene、Native材质bin/几何与VT反馈，Surface后产生RGBA32F diffuse-only源、tile probe signed SH与下一代32B/H residual。Surface前按previous residual配对的world guide/identity重投影，Native通过112B lighting ranges与原目录读取，先合world+signed residual再非负处理。world seed/field/cache与screen残差独立；旧文的96B ranges及“residual未实施”是SCGI-8时点事实，现由该实现替代。专用场景与调试入口为`tools/scgi-lab.mjs`，测试覆盖与画质/成本限制只读执行§7.15；不宣称完整AAA资格。

2026-10-18 SCGI query执行切换：`ScgiQueryArena`按有限storage范围聚合多Product BLAS与48B精确求交payload，以完整GpuScene实例构建scene TLAS；`ScgiQueryRouteWork`空间筛选实际ray，`scgi_query_scene`在invocation内完整遍历并内联Native MASK，最终material按Native Program bin求值。`ScgiGather` probe消费96B geometry closest，不运行diffuse graph；estimator与两类shadow共享同一query scene。旧per-asset实例TLAS、wavefront/quantum/tail控制和64B/ray continuation已删除；packed静态arena可跨刚体publication共享，candidate/fence/abort协议仍由原query publication持有。默认1080p实验屋已接通；R2 estimator批处理、R3 request-first Native源与SCGI-10仍未完成，不能将R1解读为GI质量或整Renderer性能资格。实际成本、诊断与限制只读执行§8.4。

2026-10-18 SCGI estimator批处理：`ScgiEstimator`以GPU selected前缀组织patch×sample窗口，`scgi_estimator`用独占radiance、工作组prefix shadow队列、固定directional/sample顺序两级reduce产生原raw cohort；Native hit/完整MASK仍走R1 query。全局point/spot灯按稳定page/slot生成CDF，固定no-hit池、PDF/Jacobian、previous A0和abort/serial语义保留。示例batch1024不改变U128/hemi8/connect2/16方向；B7/64多patch及不同pool/shadow窗口真实GPU检查通过，默认1080p接通。R3 source仍全半屏准备；实际成本和验证边界见执行§8.5，不据R2关闭宣称整体实时或AAA画质合格。

2026-10-18 SCGI Gather请求驱动切换：pre-Surface的geometry-only query经完整身份/双plane验证后，以GPU bitset产生exact anchor/sourcePixel请求。Native复用当前真实graph/VT/derivatives结果，只写请求的48B preparation；world-only SH独立于residual/IBL，invalid world仍保留emission/direct。`FinalPixelAbi` ranges当前128B，lighting binding2为read_write；world112B+residual32B+request8B+preparation48B组成200B/window half-pixel。full/stripe/remap在每窗口Native后drain到GI紧凑队列，再覆盖窗口，旧全H source材质分类/重求值已删除。Unlit可发布emission，无lighting owner时使用disabled ranges。post仅对真实缺失的非零visibility贡献compact软件shadow，太阳只复用实际合法fine/coarse VSM及有效receiver depth；source填充后保留原固定N/PDF/Gram/signed residual数学和下一帧消费。FrameProgram显式发布requests与preparation，GI仍拥有source/history；4 storage textures/16 sampled/16 SSBO最满route保持。实际资源增加、局部GPU验证、1080p成本及画质限制只读执行§8.6；前面96/112B与全H准备描述为各自历史时点，当前以本段为准。下一单元为SCGI-10。

2026-10-25 XeGTAO源对齐：Preparation以单一padded r32float五级mip产品替换五纹理，
Main/debug读取同一产品，保持逻辑floor-halved采样域与2/4输出能力档。
Denoise使用源两像素lane与七次gather，修正受限leak的saturate顺序，完整边缘/对角/量化与末遍strength保留。
实际Native Temporal/FSR颜色消费者且denoise>0时使用submitted frameIndex%64，
debug/bypass/denoise0固定0；AO不拥有独立history，既有abort/retry事务保持。
原2026-10-14段的noise0为当时事实。中间debug显示实际raw/edges/normal/depth0–4，
无消费者不延长产品寿命。数值覆盖、残余单帧噪声与实测成本见[AO执行](../implementation/eengine-xegtao-quality-execution-2026-10.md#ao-2后续源内核质量与成本修正)。

2026-10-25 Main执行优化：`xegtao_main`以source两次gather取得中心/四邻深度，
双侧horizon使用设备期nearest point-clamp sampler；对齐16域用源UV，
非对齐域映射logical/padded footprint并保留原UV用于几何重建。
thin=0跳过额外length，动态thin公式完整保留；仍为8×8、原Medium/High采样数、FP32与96B常量。
没有新增GPU图像、history、stage或PSO族，整数取样helper已删除。
本轮实际成本、未采纳候选与数值覆盖只读[AO-3执行](../implementation/eengine-xegtao-quality-execution-2026-10.md#ao-3main源执行与实际瓶颈)。

## 仍需验证

当前单机完整authored场景、streamed多Product、Lighting矩阵和受控恢复/释放的实际覆盖读执行记录；跨浏览器/GPU、完整AAA画质、超出本轮窗口的长序列/极值峰值与正式evidence/claims仍未完成。小场景闭包或预算有界不能证明这些结果，非Surface基线失败继续留在对应执行计划。

未来接口见[V4 母稿](../architecture/native-shading.md)，来源与 adoption 边界见[porting ledger](../porting/renderer.md)。算法 history/cache 属于算法 owner，Surface 不恢复通用记录或 reuse 操作系统。
