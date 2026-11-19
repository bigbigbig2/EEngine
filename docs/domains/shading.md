---
id: shading
kind: domain
owner: shading
state: current
verifies:
  files:
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/render/reflections
    - engine/src/shaders/sssr_temporal.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_local_lighting.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/weather_endpoint_abi.ts
    - engine/src/render/program/ZeroGeometryEnvironment.ts
    - engine/src/render/environment/PhysicalEnvironmentState.ts
    - engine/src/render/gi
    - engine/src/render/rayquery
    - engine/src/gpu/NativeGiMaterial.ts
    - engine/src/shaders/surfel_integrate.ts
    - engine/src/shaders/surfel_resolve.ts
    - engine/src/shaders/view_geometry_instances.ts
    - engine/src/shaders/specular_ambient_occlusion.ts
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
    - engine/src/shaders/xegtao_filter.ts
    - engine/src/shaders/xegtao_main.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/NativeMaterialMutation.ts
    - engine/src/debug/RenderDebugView.ts
    - engine/src/gpu/GPUSceneEnvironmentContext.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/surface/SurfacePresentPass.ts
---

# Shading

## 环境成像当前入口（2026-11-07）

`Scene.physical_environment.source`显式选择physical/authored/none并统一背景与IBL；solar/air独立。`PhysicalEnvironmentRuntime`拥有World LUT/参数与有界probe cache，View借用精确anchor的不可变IBL；所有同batch借用scope在同一submit后发布或全部abort。`EnvironmentResolvePass`在SSSR后一次生产FinalHDR，以Rec.709 optical基处理RGB透射，再转工作Rec.2020；旧PhysicalSky/Aerial/Authored background生产owner已经删除。零几何同样复用该Resolve、sky Seed与既有FSR/Post，不再清黑屏替代环境。

V6 M5：Weather opaque endpoint 是单一 `rgba32uint` 瞬态产品（FP32 RGB luminance + RGB UNORM10 transmission）。常规像素由分类写，深度不合格由完整间接 repair 写。Resolve 在不透明域复用同一端点 T 写颜色、reactive 与 T&C，不读无关低率格子的 T。不改变云历史、透明任意 z 或 SSSR 反射段。[成本与验证](../implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md)。

SSSR的air specialization只对真实receiver→hit段消费原LUT，miss仍使用完整选定IBL；原SSSR算法和历史保留。FSR3接独立T&C入口，M1无新增透明/介质贡献时显式常量零。SurfelGI保持可选，仅迁移环境/太阳bindings。实际验证、容量、来源、原失败及成本限制见[联合执行M1](../implementation/transparency-environment-execution-plan.md#2026-11-07--m1-实施结果)，目标范围见[最终设计](../design/transparency-environment-final-design.md)；下文较早Sky/Aerial职责描述为其历史接线，不能覆盖当前入口。

## 当前源码接线

核对日期：2026-10-15，底座复查基线`2caf5fe2`，后续AO/SSSR增量以本文直接消费者段及模块执行记录为准。Surface 和 LocalLightWork 使用唯一生产入口；Lighting阶段结果与原验收范围只读 [M3 执行计划](../implementation/eengine-v4-lighting-execution-2026-10.md)。未来功能方向从workstream读取，本页不把目标能力写成生产事实。

[GpuNativeMaterialScene](../../engine/src/gpu/GpuNativeMaterialScene.ts) 从 scene material slots、GraphCompiler、TextureResidency 和 cooked Products 建立 immutable native publication。参数及 dynamic inputs 是实例数据；完整物理资源集合决定 BindingSet，Program 由 shader/layout 结构决定。async PSO 未就绪时延迟整 tick；成功提交才切 active，abort 保留 candidate 供 retry，旧 publication 按实际 fence 退休。

每个 authored material source 只保留一份当前 CPU code/binding snapshot。复用依据是 immutable compiled graph/Product、物理 bank view、set generation、texture route、mip 与 live publication 的精确身份和值；资源改变重新建立绑定，Scene resync/device loss 仍由原 owner 处理。材质字段/分量和RuntimeInputs变更事件、TextureResidency publication通知标记dirty；`canPrepareFrame()`稳定路径只检查已选snapshot的ready，dirty时才重新构造/验证数值与物理资源快照，保留candidate/active/abort/retry语义。Canonical编译缓存按scalar/UV/texture/sampler/content等实际依赖精确比较，不以32位hash等于内容相等。该CPU快照不拥有GPU资源或shading结果。

[NativeSurface](../../engine/src/render/surface/NativeSurface.ts) 消费 ABI5 rg32uint VisibilityKey、驻留 cluster descriptors/banks、有界 View refs 与 frame instances、native publication 与真实 LocalLightWork/VSM/IBL/AO/environment providers。Dense one-route 无 pixel queue；multi-route 在 GPU 构造 compact pixel bins 并 indirect native dispatch。winner geometry、C/X/Y、material、BRDF、lighting 默认在同一 shader 内求值，直接写 pre-exposed working-color HDR 和 demanded reactive。

[LocalLightWorkGenerator](../../engine/src/render/lighting/LocalLightWorkGenerator.ts) 借用 Scene-owned LightDatabase staged-or-active publication 和最终 raw winner/depth，产生 128B parameters/header、8B cluster ranges 与 typed complete/compact IDs。零 local lights 使用 NONE；非零生产默认 SPARSE，预算溢出以完整 DIRECT 同数学求值，自动非零 DIRECT 阈值仍禁用。Renderer 拥有 device-local async pipelines 与 fenced frame allocations，Surface 只读 finalized 产品；cache 图逐帧绑定参数/资源/command，不捕获旧 Scene，Lighting 不再要求 HZB。Sun、VSM、IBL、AO 保持独立 provider。

当前 native IBL 使用共享 `native_environment_brdf.ts`：physical/authored 的 DFG 均为 Fc/total visibility，消费系数 `mix(Fc,Total,F0)`；texel-centred NoV/roughness 做 clamp-to-edge 双线性。Clearcoat 以 Schlick NoV Fresnel 衰减 base lobes 并添加 coat，仍为既有 single-scatter profile。2026-10-29 方向性第一单元：单个 r32uint AO 产品在材质求值后准备一次局部 screen/material/effective visibility 与 world bent normal。环境 diffuse 保持 min 与 multi-bounce，并按 normalize(normal+bent) 转向采样；base/coat 镜面按各自 reflection、perceptual roughness 平方后的 alpha 计算 GTSO，同因子进入 IBL 和 SSSR response/baseline。AO 内容键变更拒绝反射历史，成功提交后才推进 committed key。无新 receiver ABI、pass、history 或全局 Surface cache；direct/emissive/sky不变；GI后续由下述V2独立owner消费。PhysicalEnvironment 分项诊断不改变 IBL cache identity。

分项观察共用既有 16B NativeShadingView 的第 4 个 word，authored/physical 环境均支持 diffuse、combined/base/coat specular、direct 与 emissive；没有 sidecar、额外 Surface invocation 或按模式编译新 program。SSSR receiver 随选择的 base/coat 分量发布，diffuse/direct/emissive 模式不发布有效镜面 response。direct-only 不包含 emissive；无 local-light provider 的正式 lit 路径仍输出材质自发光，不随 local-light 工作裁剪一并丢弃。unlit 表面保持既有显示行为，不属于 lit 分量求和域。实际场景验证覆盖与缺失资源见 AO 执行计划，不据此宣称两个场景均已验收。

2026-10-11 P3：`native_environment_sample.ts` 的 diffuse/specular/coat radiance保持四点f32权重和原roughness整数mip blend，利用neighbor∈[-1,N]的范围删除通用oct wrap的division/modulo，seam/corner/NPOT不变。DFG使用两个IBL owner稳定linear/clamp sampler，Native group1 binding7为float、binding15为filtering sampler；FrameProgram逐帧绑定当前authored或physical owner。环境GGX128/diffuse256、texture尺寸/mips/格式/预算与publication commit/abort/fence不变，无新增GPU pass/texture/history。radiance硬件bilinear候选因HDR精度失败已拒绝，成本与缺项只读[性能执行§5](../implementation/eengine-v4-performance-optimization-execution-2026-10.md#5-p3ibl完整publication优化)。

旧 LightClusterPass、cluster-centric kernels、16B metadata/CAS/private256、legacy lighting_direct 和不可达的 PackedTransparentOitPass/wrapper 已删除；透明当前 producer 见下文 Native Forward Transparency。GpuFrameCounters schema29 封存旧 local-light 槽位，追加 finalized header 的按需采样复制，不能把这些字段解释为 BRDF evaluations 或真实 DRAM traffic。

生产 Native 使用完整 Final Pixel profile。V6 M2 检查点里，`OpaqueDirectionalLightPass` 在最终 Visibility 与 VSM 发布后为不透明 Physical Sun 消费者写全率 `rgba16float`（8 B/像素）：RGB 为太阳/云入射光，A 为 VSM 可见度。背景、无效赢家以及非诊断 Unlit 写 `(0,0,0,1)`。Surface 恢复材质属性并消费该光照，保留 BRDF、微遮挡、Seed 与唯一 HDR 写入，不内联不透明 VSM／太阳 LUT 查询。透明按自身位置查询 VSM／太阳 LUT，不消费屏幕方向光，也不读取不透明 XeGTAO 产品。FrameGraph 管理方向光产品寿命，无新增 submit。实际实现边界和未通过的验证见 [V6 M2 执行记录](../implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md)。

## 直接消费者与边界

2026-10-30 SSSR SR2：immutable编译图/range证明决定off/base/base-coat，live零参数不删coat。Native发布单buffer平面guide/response/baseline，base24P/dual32P；Surface、SSSR、debug按当前产品范围绑定，背景完整清理。SSR按L保独立历史与单层/双层guide、共享完整队列，变更遵守candidate/abort/retry/fence；不存在coat资源的debug明确inactive。Balanced默认normalized varianceThreshold=.0016，零值保压力配置、High保全采样，阈值进入实际UBO/history key。来源与实际验证/成本限制见[重构执行§8](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。

2026-10-30 SSSR SR1及SR3执行修正：有限追踪终点长度与hit confidence独立；R32F -1表示无endpoint、0是有效长度。Reproject先做逐tap几何/identity资格，可能胜出的候选再取radiance；最终选中后才重新获取4tap guide计算repair统计资格，不为搜索输掉的候选预计算repair指数。普通资格mask缓存，坐标/权重按UV廉价重建。Reproject/Resolve按真实需求使用完整9×9协作或稀疏标量，原4KiB halo复用、额外256B demand；水平两中心用显式vec3累计量，全部barrier保持uniform。完整三阶段滤波、独立lobe历史、顺序scratch及事务不变；实际数值、原失败与成本见[重构执行](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。

2026-10-30 SSSR SR3：Classify仅在已协商subgroups设备使用硬件prefix/count与每非空subgroup范围预留，无能力设备保同owner portable压缩；quad/copy使用显式屏幕坐标交换，不依赖wave大小或lane映射。最终颜色baseline replacement和全部normal/alpha/depth快照由唯一finish dispatch写入，排在两个Reproject读旧guide之后；独立Snapshot已删除。Raw/Reprojected仅在选择对应有效lobe视图时由FrameGraph创建8P临时纹理，在scratch覆盖前复制；Endpoint按需4P buffer区分未追踪/invalid/zero/finite。debug直接显示生产产品，不经过最终FSR3，不反馈材质；正常路径无这些capture/copy。

2026-11-06 AO产品：唯一 XeGTAO V3.1 Fixed-Rate 管线，默认 Fast（half12tap Scalar），另有 Performance（half8）、Directional（half18 Bent）、Reference（full54 Bent）。Preparation完整Weighted View Depth；Scalar Main用固定64帧scrambled Sobol与四相位2×2代表，线性R16F→View私有低率AO Temporal→固定0/1次3×3几何Filter→全率Surface-Aware Resolve，curve/strength各一次，最终R8/Lagarde。Directional保留Algorithm2、R32/Bent/GTSO及1/3次Filter。AO在Native前借VisibilityKey/驻留几何/Instance仿射motion和Seed camera重投影，完整lineage/plane/normal拒绝，形变拒绝history；提交/中止/退休接原View事务。FSR3只重建最终AO灰度或着色颜色。Native、SSSR response/baseline与SurfelGI遮蔽作用域不改。无Adaptive/局部升档/例外队列；实际39.55MiB history ADD、画质局限及未达1.5–2ms目标见[V3.1执行](../implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md#2026-11-06--v31完整空间独立时域重构)。

2026-10-15 SSSR：Native publication按有效需求选择off/sssr-base-coat有限物理profile。Surface在完整winner域发布32B receiver，复用原IBL/DFG/coat计算的真实两套normal/α、响应W和baseline B；背景无效，unlit不作为receiver。SssrRuntime独立管理私有R32F depth、完整SSSR追踪及Reproject→Prefilter→Resolve、base/coat两套history和共享scratch；现有authored/physical specular texture提供屏外补缺。FrameProgram在Sky/Aerial前发布corrected opaque，以同lobe/颜色域的baseline replacement避免重复IBL，随后沿原颜色链显示；不创建opaque color pyramid或第二套材质求值。四个SSR debug读取真实阶段和所选lobe，旧SSR shader/null输入已删除。设置、验证及资源边界只读[SSSR执行§5](../implementation/eengine-sssr-execution-2026-10.md#5-ssr-2-生产接入与逐项复核2026-10-15)。

当前FrameProgram已由SurfelGI发布full-rate indirect-diffuse；局部镜面probe仍未接入；透明合成与局部体积光已由下文联合环境链提供，通用indirect debug selector尚未接此产品。GPUSceneEnvironmentContext的probe/Brick4/volumetrics惰性数据及MomentOitReference不能证明这些效果已接入。非零transmission仍被CanonicalMaterial明确拒绝，不能仅取消拒绝而宣称折射/透射可用。


2026-10-13：Native 的 VSM 默认为4点旋转Vogel、1.5 shadow texel半径；可选择稳定raw gather 2×2或单点，零半径圆盘在CPU折叠成单点。每个receiver只调用一次含fine/coarse回退的页查询，所有tap复用结果；无效页及反向深度空零继续返回中性可见度。已有base/coat BRDF响应都为零时在查询前退出；Bias使用已有几何平面按实际读取texel中心修正，Depth/Angular默认1/1，重复Normal/Slope与per-axis配置、旧16点核、死`ShadowContract`已删除。深度/坐标保持f32，没有稀疏两点猜测、专用shadow history或新增GPU pass。成本与画质边界只读[V5执行§8.3](../implementation/eengine-v5-final-pixel-performance-execution-2026-10.md#83-vsm采样与bias优化2026-10-13)。

NativeVisibilityPass 和 VSM native alpha caster 消费同一 native material publication。Native 在一次 winner/geometry 恢复后直接写紧凑 Seed `rg32uint`（21-bit 有符号定点 `motion.xy` + 22-bit `e8m14` `expected_depth`，8B/px）、response `rgba8unorm`、完整 identity `rgba32uint`。`NativeTemporalSeed` 拥有 identity pair 与成功提交事务，cached graph late bind 当前角色。2026-11-18 V6 M1：`TemporalPolicy === "native"`（`internal == output`）由单 Pass Compute `NativeTaaRuntime` 唯一持有（仅 1 对 `rgba16float` 颜色历史，31.64 MiB @ 1080p），在无 OIT/Cloud/Temporal Debug 时通过 `"inline-taa"` 直接内联消费 `seed/response/identity/previous_identity`，省去独立 `Temporal/Seed classification` Pass 与瞬态 `temporal-mask`；`TemporalPolicy === "upscale"`（`renderScale < 1.0`）继续由 `Fsr3UpscalerRuntime` 持有，两套运行时按 Fence 互斥释放非活跃历史；`bypass` 仅由完整 Native writer 证明 identity 提交。`BloomPass` 仅产出半分辨率 `Bloom/up0`（`output-half`），全屏 `Bloom/composite HDR` 已删除并连同可选 5-tap 线性 RCAS 锐化一起融合进终端 `SurfacePresentPass`（锐化与辉光绝不回写 TAA 历史）。`PhysicalEnvironmentRuntime` 对晴空探针启用 `0.75 * step` Schmitt-Trigger 滞回死区，`PhysicalSkyIblResources` 在已有活跃晴空探针后将在线晴空更新拆分为 `stage 0..5` 六阶段渐进构建（首帧仍同步完成）。实测证据与边界见 [V6 M1 执行计划](../implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md)。

旧 SurfaceWorkRuntime、GPU Tape/ExactDag interpreter、Closure Cache、coherence、field/signal heap、global Signal History 和 generic opaque Reconstruct 已从本工作树删除；不保留 adapter 或第二条生产路径。资产 cook、Graph 数学/CPU oracle、Geometry、providers、FrameGraph 与 Registry 生命周期继续由真实 owner 持有。历史 B2 数值失败没有被追认为修复；存活语义由 native update/publication/abort-retry/HDR 测试承担。
















XeGTAO 的固定来源与旧迭代结果保留于[来源账本](../porting/renderer.md#2026-11-05--xegtao-v3-fixed-rate)和历史执行记录。V3 当前不再采用旧 Denoise gather/beta/1.5 working-scale 与 denoise 驱动的噪声条件；当前算法/实际产品以[设计](../design/eengine-xegtao-v3-fixed-rate-2026-11.md)及源码为准。

## Surfel GI V2 当前 Owner

2026-11-03生产路径已替换旧SCGI。`WorldRenderState.surfelGi`拥有每View独立的persistent pool、cascaded grid、MSME/guiding/radial双角色与full-rate Resolve；捕获的WorldRay scene/材质/静态BLAS在同Scene共享。准备异步、编码借用既有command，成功提交才推进frame/parity，abort不发布，最后fence后退休。

`GpuNativeMaterialScene`随native candidate冻结轻量baseColor/metallic/MASK alpha依赖与数字/资源，GI lease不能重读迟到CPU修改。`render/rayquery`拥有通用完整geometry/query cut、coverage unknown/fault、BLAS/TLAS和inline traversal；没有旧query transaction wrapper或完整Surface hit求值。太阳与环境、previous-only diffuse bounce为当前profile；local-light GI、skinning和透射不在其中。

FrameProgram唯一`surfel-gi` stage发布rgba16float、linear Rec709、unexposed D=E/pi。NativeSurface一次texel读取并乘diffuse/material visibility，不再做cache/provenance/window lookup，不重复/pi或screen AO/environment diffuse。FinalPixelLighting保留32B范围描述及local/VSM/filter数据，太阳原LUT不再进入目录。旧SCGI owner/API/shaders/runtime示例已删除，历史细节只读[历史执行](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。

源数学、适配差异、真实GPU验证及尚未达标的性能/画质只维护[Surfel GI设计](../design/eengine-surfel-gi-v2-2026-11.md)和[执行](../implementation/eengine-surfel-gi-v2-execution-2026-11.md)，不由本页晋级资格。

## 仍需验证

当前单机完整authored场景、streamed多Product、Lighting矩阵和受控恢复/释放的实际覆盖读执行记录；跨浏览器/GPU、完整AAA画质、超出本轮窗口的长序列/极值峰值与正式evidence/claims仍未完成。小场景闭包或预算有界不能证明这些结果，非Surface基线失败继续留在对应执行计划。

未来接口见[V4 母稿](../architecture/native-shading.md)，来源与 adoption 边界见[porting ledger](../porting/renderer.md)。算法 history/cache 属于算法 owner，Surface 不恢复通用记录或 reuse 操作系统。


## Native Forward Transparency

BLEND由`NativeTransparency`消费`ViewGeometryExecution.transparent`的精确驻留几何indexed packet独立route，硬件fragment使用与Native Surface共享的material/PBR/IBL/VSM数学，先遍历全部窗口插层、再遍历全部窗口着色，输出四近层packed storage + Near RGBA16F + FP32 weighted tail/总Reveal（完整算法见联合设计§5）。透明不写winner/主depth/HZB/SSSR receiver，不消费opaque屏幕AO/GI；Local/VSM需求在其原producer中逐窗口合并透明resident cluster bounds。VT使用同全局反馈owner，最后writer后finalize。唯一`EnvironmentResolvePass`完成空气后与OIT合成，并写FSR实际使用的reactive/T&C；opaque motion/depth保持配对。含BLEND的Geometry Product在实际asset lease激活及idle恢复时固定完整group页，缺预算拒绝准入。资源/成本与实际验证范围只读[联合设计](../design/transparency-environment-final-design.md)和[本地G5移植执行记录](../implementation/transparency-environment-execution-plan.md#g5-weather-port-20261109)。


### Weather / Cloud当前生产链（2026-11-08）

`Scene.physical_environment.weather`为显式输入，绝对时间只由用户推进。World `CloudResources`持Takram固定noise/field、3cascade256²分层太阳tau节点，current太阳版本由分帧IBL capture冻结引用，不另造lighting太阳图；太阳图与几何VSM相乘。`PhysicalSkyIblResources`按4tile capture、diffuse/mips、GGX六stage完成整代后发布，100ms仅为最短启动间隔，View代内保持自身实际capture anchor，cut/source/sun/weather变化换代，未曝光资源不串View曝光。

View `CloudDemand`逐透明窗口消费resident bounds和最远receiver，`CloudView`发布quarter-grid联合air/cloud光学、opaque终点及32checkpoint完整ray页。页满走同内核完整query；hit及overflow demand区域不混旧history。`CloudTemporal`只持cloud光学，camera+wind重投影/variance clip/revision和终点拒绝，submit才切role。Native transparent按自身z消费prefix，SSSR hit沿反射线段查询，miss用cloud IBL；唯一Resolve复用opaque终点并输出FinalHDR/FSR masks。来源、误差和未完成资格见[执行记录](../implementation/transparency-environment-execution-plan.md#2026-11-08--m3-实施与集中验证)，不声称任意整屏多层miss已具备目标性能或完整donor/AAA资格。


2026-11-08 Q1/Q2已切换：`clouds.ts`使用density cell独立于空气子段、strict-zero连续空气合并和ray-local自适应Bruneton macro；同kernel服务相机、prefix、透明miss、IBL capture与SSSR反射自身方向。`CloudView`使用phase lattice当前邻域、RGB L/T moment/clip和有界年龄；普通移动逐像素重投影，>5°单帧cut完整当前，运动高对比边界的代表深度视差不确定性保一次repair。R8 age携带cloud-hit，只有真实云历史补偿风。FrameProgram当前版本、零几何reconstructed角色、透明当前prefix和overflow完整miss保持原合同。无新增空气volume/全屏纹理或生产dispatch；结果与取舍只读[执行§5.2](../implementation/transparency-environment-execution-plan.md#cloud-optimization-execution-20261108)，不由本页提升AAA/跨设备资格。


### Fog / Local Media 当前生产链（2026-11-08）

`SceneVolumetrics`保留RGB每米介质、HG、仿射盒/fade，直接字段变化进入batch snapshot。View `FogView`按需完整生产当前sigma，再进入共享LocalLightWork/VSM receiver和受光q；当前近场16×16像素×48深度、FP32 64B/cell共享incident，实际点逐介质HG，1500m内几何体积阴影与远域低频profile。没有独立Fog prefix/history owner，现有CloudView联合air/cloud/fog积分发布background和需求深度prefix，transparent/Resolve消费同源产品；SSSR hit/miss按反射实际点/方向求Fog，几何太阳阴影复用同帧VSM point atlas/descriptor。最多3buffer角色、GPU fence退休、abort/retry，关闭Fog释放系数；GI可关闭。具体profile、来源、资源上界、失败与已通过范围见[联合设计§7.3](../design/transparency-environment-final-design.md)和[执行计划M4](../implementation/transparency-environment-execution-plan.md)，不由本页提升AAA/性能资格。

GPU pipeline编译统一经现有device串行queue，Cloud诊断仅按实际profile准备，Resolve准备实际组合；冷编译可观测但不属于GPU frame毫秒。Windows GPU测试使用`tools/run-gpu-oracle.ps1`限制测试进程CPU，正式GPU性能仍按固定条件评估。
