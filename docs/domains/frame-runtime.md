---
id: frame-runtime
kind: domain
owner: frame-runtime
state: current
verifies:
  files:
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/PreparedPipeline.ts
    - engine/src/gpu/GPUDescriptorCaches.ts
    - engine/src/render/SceneRefinement.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/lighting/FinalPixelLightingPublication.ts
    - engine/src/gpu/GpuVsmFilterAbi.ts
    - engine/src/render/vsm/VsmFilterNoise.ts
    - engine/src/shaders/native_resolved_position.ts
    - engine/src/render/temporal/GpuRadiometryPass.ts
    - engine/src/render/temporal/ExposureSettings.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulatePass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/render/passes/fsr3/Fsr3RcasPass.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareInputsPass.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - examples/shared/frame-pacing.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/RendererConfig.ts
    - engine/src/render/ao/AmbientOcclusionSettings.ts
    - engine/src/render/reflections
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/surface/DisplayColorGrading.ts
---

# Frame Runtime

## 当前源码接线

2026-11-16：用户终止Phase1实例表示重构，恢复`fa3879ee`稳定生产闭包。GpuScene持有source176B/identity16B与活动槽，ViewGeometryExecution产生frame336B供当前域选择、光栅、Surface及Lighting消费；Query使用完整source/identity快照，不混用主相机可见集合。Phase1 World/View Arena、Clip/stamp专用表、QuerySource128及128B热缓存不属于当前生产链。保留Phase0资源账本、森林遍历分页/种子复用和实际group extent优化；当前恢复范围、成本限制与SSSR生产MASK检查未关闭项见[终止记录](../design/eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-terminated-restoration)。该路线后续Phase不推进。

2026-11-05：FrameGraph scratch 在 command 编码期间独占，last-use 仅归还局部 alias 列表；
`GPUCommandContext` 成功 submit 后一次归还共享 buffer/texture allocator，后续同队列提交无需
等待 fence 即可复用物理对象。allocator 独立保存最后 submitted fence；extent/trim/destroy
将未完成对象转退休，旧 fence 不改变新租约。staging/upload source、mapped/readback 和
persistent/history 保留原生命周期。FrameCoordinator 保留2/3帧slot上界，按共享池物理
active/pending/upload占用做额外overlap背压；可复用scratch只计一份基线，删除逐帧lease字节
累加预测。cached与可立即reclaimable已分开。

V6 M6 的共享瞬态纹理池另有 `128/96 MiB` 软缓存字节水位。周期扫描只逐出近期未借用、最后使用已完成的可复用纹理；不限制 active、pending、history 或真实显存。见 [M6 执行](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md#u1--瞬态纹理水位)。

M6 的 Native 计算 PSO 对深不可变的 Surface 描述复用完整 canonical key，验证按设备，不共享 GPU 实例。`GpuNativeMaterialScene` 发布 VT 需求位，`ScenePublication` 分别按当前粗层目录/已提交身份保持 pending 计数。Renderer 仍用最后消费 View 完成 VT feedback，FrameGraph/提交与退役合同不变。[M6 测量与适用边界](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md)。

2026-10-16：生产PSO由各owner持有准确descriptor并显式异步准备；Appearance、Native raster、SSSR及固定compute/render共享device级最多16个编译credit。Renderer按实际场景与启用profile在history/FrameCoordinator事务前gate，pending不提交帧，失败保留最后已提交状态并由`retryPipelinePreparation(scene)`显式重试；device loss撤销等待和进行中结果，旧代late resolve不回填。生产encode只消费`requirePrepared`，没有同步miss补编译。初始化可与Cooked目录/mandatory IO重叠；Native材质初始snapshot按实际SSSR设置及lit需求选择reflection profile，避免首帧从off重复准备；SSSR owner仍按真实scene需求创建/退休。`initializationEvidence(scene)`区分真实首completed、scene/view、lower、encode、finish、submit、queue completion与编译/cache统计，queue/compile累计wall观察不是GPU timestamp。准确范围、集中完整场景测量、原失败与剩余限制只读[GRS执行](../implementation/eengine-geometry-residency-startup-execution-2026-10.md)。

2026-10-13：VSM圆盘滤波的完整64相位STBN及256-entry旋转表存于FinalPixelLighting buffer的不可变tail，复用现有binding；每个fenced allocation创建时上传一次，稳定帧不复制该段。Native采样constants发布当前tail word offset与提交frame相位；AA-off固定相位零。point/gather/零半径/无VSM不分配噪声GPU段；最多3份1,050,624B段，prepare/abort/retry/模式切换/resize/empty/device loss/最后consumer fence退休由共享物理owner闭合。Loader只保留CPU资产，不持有GPU对象。

核对日期：2026-10-15，底座复查基线`2caf5fe2`，后续AO/SSSR增量见下文。这里记录当前owner与主链注册；实际验证结果及阶段状态只在对应模块执行计划。

[RendererCore](../../engine/src/render/pipeline/RendererCore.ts) 创建 FrameCoordinator、NativeSurface、LocalLightWorkGenerator、NativeTemporalSeed 等长期 owners。[FrameProgramLowering](../../engine/src/render/program/FrameProgramLowering.ts) 将场景产品逐帧绑定到缓存 FrameGraph，连接最终 winner/depth→LocalLightWork→native Surface→Temporal/FSR3。

FrameProgram的实际stage/product及lowering决定当前功能依赖；未接入的独立RenderFeatureRegistry已删除。Renderer以显式renderScale改变内部尺寸并选择Native/FSR域，未接入的DynamicResolutionScaling类已删除，未因此增加自动反馈控制。SSSR已有生产stage；GI/透明/局部体积效果仍无生产stage，仅存在数据owner、reference或debug名字不算接入。

2026-10-15：Renderer按有效lit/非空/正strength需求惰性创建SssrRuntime，等待整Native物理profile和算法PSO就绪再admit帧。FrameProgram将最终Depth、Native receiver/H、Seed/response/完整identity及GPU曝光连接到同一encoder中的SSSR宏，宏版本化其真实私有depth/history owner；corrected opaque由FrameGraph持有并借给SSR，进入Sky/Aerial及Native/FSR/bypass后续链。数值设置晚绑定，strength正值编辑仅reset颜色、保SSR累计，其他反射参数/cut/extent变化重置相应历史；成功submit才提交SSR phase、矩阵与配置签名。off/empty/all-unlit成功切换后退休资源并释放debug绑定，abort/retry不前移角色，恢复保desired设置。实际验证及成本只读[SSSR执行§5](../implementation/eengine-sssr-execution-2026-10.md#5-ssr-2-生产接入与逐项复核2026-10-15)。

2026-11-05：上述SSSR外部Native/HDR合同保留，内部已由[Fixed-Rate V4](../design/eengine-sssr-v4-fixed-rate-2026-11.md)替换。默认low-rate（ceil内部宽高/2），手动full-rate共用同管线；24B双缓冲work mapping、rate raw/temporal/九tap spatial及rate radiance/statistics history，全率identity-qualified HDR重建；旧Reproject/Prefilter/Resolve、normal/depth全率快照与整图copy已删。rate进入workset与FrameProgram identity，提交/中止/退休仍由ordinary frame控制；实际验证与成本只读[V4执行](../implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md)。

2026-11-19：V6 M5 添加 `quarter-rate`（ceil 内部宽高/4）。三档共用 `SssrRuntime`；每 lobe 的真实光线计数直接生成 trace 与时空网格参数，两 lobe 需求之和决定是否构建 Hi-Z/蓝噪。空 lobe 仍在当前提交写零 Signal/Statistics，避免旧反射复活。空帧 Finish 完整发布原 HDR；诊断按需保留完整 capture。详见 [M5 执行](../implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md)。


2026-10-14：AO设置是Renderer设备无关desired快照，普通帧捕获后通过SceneFrameBindings晚绑定；图key仅增加有效quality/denoise，off归一化。实际AO内容签名与最后成功submit的签名分开，变化只失效color/当前颜色后端，不标camera cut、不动Seed identity/HZB/VSM/曝光；abort/defer不提交新签名，retry仍处理颜色reset。empty成功提交清空AO签名，unlit不要求AO工作；device recovery checkpoint保存运行期七项设置，replacement首次准备前恢复。无新history、owner容器或独立submit。具体验证范围只读[AO执行](../implementation/eengine-ao-functionality-execution-2026-10.md#5-ao-1-实施与核对2026-10-14)。

`SurfacePresentPass` 已在当前主图消费 DisplayColorGrading 生成的 SDR/HDR LUT、GT7 与曝光/去预曝光比例；内部 setGrade 可重建 LUT，但 RendererConfig 未提供对应完整公开调色设置。无生产或验证消费者的旧独立 ColorGradingPass、MotionBlurPass 与 SharedColorPyramidPass 已删除；不能从独立 ColorGradingPass 未调度推断现行显示没有调色/色调映射，也不能从旧 color pyramid 存在推断 SSR/SSGI 已有可直接消费的颜色版本。

Directional VSM 只服务 Physical Sun；初始化关闭 PhysicalEnvironment 时不创建 VSM 资源或 pass owners，无 Physical Sun 的 enabled shadow Frame Program 被拒绝。无 authored/physical IBL 时，Surface 按需提供共享 1×1 RGBA16F 零辐射绑定，authored directional/local lights 仍执行完整 lit 路径。

[FrameCoordinator](../../engine/src/render/FrameCoordinator.ts) 持有当前 command context，通过 submitFrame 的 command.finish 收口提交，并依据 gpuDone 退役 inFlight。canBeginFrame 限制未完成帧数量；这是 GPU completion 背压，不是读取本帧 visibility/work 后由 CPU 决策。

Geometry、native Material publication、LocalLightWork、Surface、VSM 与后处理注册同一个 graph。各 pass 消费显式产品，不拥有独立 frame submit。LightDatabase 仍归 Scene environment，generator 只拥有自己的 frame allocation；提交后按真实 gpuDone fence 复用或销毁，abort 不推进产品历史，device loss 退休旧 epoch。

Final Pixel Shadow 主链由 VSM post-content publication 直接写 FinalPixelLighting container 的descriptor区间，PhysicalEnvironment发布原half Solar LUT，LocalLightWork直接写lookup区间；Native只读最后resource version。物理container由独立 `FinalPixelLightingPublication` 负责3个有界 frame allocation、abort/fence/epoch和显存记账，三种逻辑producer各自保留owner。Native单次几何恢复后完成原point-PCF与Sun；独立Shadow Resolve、ShadowVisibility、Sun continuation和第二HDR已删除。Native 在已有 winner/position/instance/material facts 时写 Seed rgba32float、response rgba8unorm 与完整 identity rgba32uint；NativeTemporalSeed 管理 identity pair、camera/jitter、commit/abort/fence/epoch。Native AA 与超分现在由同一个 Fsr3UpscalerRuntime 消费 Seed.xy、depth 与同一 classification，统一持有 color/luma/luma-history/accumulation/frame-info。原 NativeTemporalV2、previous-depth pull 图和专属 raw-depth history 已从生产删除；两种尺寸模式共享 SDK 深度重建、变化检测、锁定、累积与 RCAS。AA-off 仍由完整 Surface writer 证明 identity 提交；成功空场景提交后唯一 FSR3 owner 按最后 consumer fence 退休。AO 单帧视图显示固定相位的空间结果；AO 时域预览在 FSR3 前注入 unit-exposure 灰度颜色，复用唯一颜色历史且不污染场景测光。当前设计/执行入口为 temporal-fsr3-unification。

`GpuRadiometryPass` 独立持有曝光双槽和有效性：颜色/TAA reset、resize、Sun/Sky edit、camera cut 不重置曝光，commit 换槽，abort 保留，device epoch 初始化与 `resetExposure()` 显式重置。主链保留 P(n−1) render→去预曝光 HDR histogram→percentile/highlight/log adaptation→E(n)，FSR 先读旧两槽，Presentation 再使用 E/P。常规帧没有 CPU 读回；`readExposureDiagnostics()` 是调用者主动请求的单次 32B readback，不能驱动 frame work。

`RendererCore`按两轴实际尺寸选择唯一颜色 writer：Native 1:1为 Measure→Exposure→Shading Pyramid→半域Shading Change→Analyze→Resolve→RCAS；true upscale为原 FSR3 graph；bypass不写color history。Measure以32×32 tile/128lane合作读取34×34 Seed深度halo，Exposure按原顺序完成64×64归约及half边界。Shading Pyramid一次计算源差异并归约2/4/8尺度，半域producer写R8产品供Analyze filtered读取；原Analyze内联四邻域/三个尺度的重复查询已删除。Native previous-depth pull不分配reconstructed-depth buffer、不clear/scatter，不重建Geometry。必要统计由Temporal owner持有；新增R8和log tiles属于FrameGraph transient，不新增history。inactive domain在replacement成功submit后按最后fence退休，abort恢复上一提交角色/validity/jitter；不是同时运行两套Native路径。

两域都只写本帧RGBA16F color history（RGB与SDK alpha lock），RCAS读取`builder.write(currentHistory)`的写版本，仅使用RGB并输出alpha1，不声明重复upscaled color临时纹理。两域各自owner管理color/luma/luma-history/confidence/frame-info双槽与prepare/commit/abort/resize/fence，Native额外拥有raw depth pair；TemporalFabric协调同一提交事务；只有成功submit后commit换槽。policy切换重置history并推进generation，abort恢复原policy/index/generation/jitter。普通camera motion不reset，defer不推进history；源码切换不证明整帧性能已验收。

成功 empty submit 退休 Surface scene working set、Seed、两个颜色后端及 lighting frame pools；成功 all-unlit submit 退休 local-light 与 final-lighting frame pools。提交失败不释放旧场景；已提交资源等最后使用 fence，返回场景重新生成 Seed validity。Surface neutral bindings、owner/pipeline 与 VSM residency 保留各自寿命。Native V2、FSR 和 Seed 的 actual/candidate/retiring bytes 进入 GraphicsContext 共用资源账本；资源 destroy 后撤账，API 全 owner 同时峰值由验证观察器另核，常规生产无该观察器。

Cooked scene的cold material preparation持有同一未提交scene事务，真实Texture银行、Material association和Native程序准备完成后由scene publication一次消费；取消、初始化失败、device loss及shutdown中止未提交候选。Renderer不把GPU对象移交Worker。

Product streaming scene以SceneRefinement观察真实frame completion、最新完整Main/Shadow需求、pending/staged、full-mip和VSM有效性。view/light/content epoch或quality publication变化后重新refining，需要后续两份完整反馈确认；容量不足为limited，release/loss/失败拒绝等待。该观察不选择本帧GPU工作，不以provider完成代替几何/阴影收敛。Bistro/Dungeon共享该入口，纹理full与view-settled分别显示。

## 原则与验证边界

`PhysicalSkyIblResources`保留最近4组不可变天空IBL，身份来自完整producer f32 uniform位、LUT view和sampler；新探针仍执行完整原卷积，返回命中只暂存同资源。commit推进active/LRU，abort保留旧角色，淘汰按覆盖旧使用的提交fence销毁。Dungeon宿主interactive只对已延期的RAF在GPU ready时重试已更新相机状态，成功后重复ready不再提交；输入仍只在RAF消费，FrameCoordinator在途上限不变。实际质量/成本和追加单元状态只读V5执行§8.2。

唯一生产路径、禁止本帧 GPU→CPU→GPU work control、producer 与直接 consumer 同单元切换，继续由根规则和[当前设计](../architecture/native-shading.md)约束。

camera cut/resize/abort/device loss、history 提交、publication 和资源生命周期必须用当前生产入口验证；仅观察这些 owner 存在不能判所有场景通过。Temporal/FSR3 的接线不表示未来 AI Upscaling 已实现。

当前总体/模块计划从workstream导航。单元集中核对编译、接线、正确性、实际画面、资源边界与必要成本；完整browser/质量/性能矩阵在功能组合稳定后集中进行。旧V5正式性能资格保留未完成，不是所有新效果的统一启动前置。

旧阶段与旧状态说明已收回，Git 保留历史。本页只维护已核实 owner/数据流；阶段和每次运行结果不在这里复制。
