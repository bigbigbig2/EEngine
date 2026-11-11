---
id: transparency-environment-final-design
state: current
verifies:
  files:
    - engine/src/scene/Scene.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/GPUVolumetrics.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/environment
    - engine/src/render/surface
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/passes/fsr3
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/shaders/transparent_receiver_bounds.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/shaders/fog.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere
---

# Transparency × Physical Environment 最终推荐设计

2026-11-07；性能目标修订于2026-11-08。本文是本轮联合项目的唯一目标设计，与[执行计划](../implementation/transparency-environment-execution-plan.md)配套。**M1～M4已实施；用户已授权M5，当前联合验收、实测成本与剩余资格只读执行计划§7的日期化结果。不能以功能测试通过代替AAA全资产、跨GPU或60FPS资格。§14的P1～P3现已实施；修复当前云产品接线后的诊断推翻了其中的旧瓶颈排序。后续云积分、空气和repair优化及本轮实际修订读§15～§17；§14保留为前轮决策与实际profile记录。** 用户授权本轮独立修订原稿，包括其候选算法；原稿及附录供追溯，不再以其中“冻结”字样阻止本次纠正。

## 1. 结论、范围与证据边界

选择一条主链：**现有 GPU Geometry/VB/Native Opaque → 既有 SSSR → 一次 Environment/Transparency Resolve → 既有 FSR3 → Radiometry/Post**。BLEND 使用 GPU meshlet 分流、native fragment forward shading 和四近层分层 OIT（加权远尾）；Atmosphere 保留现有 Takram/Bruneton 数值内核；Cloud 采用 Takram 云密度、光照与分层太阳 optical-depth knots 的具名适配组合；Fog 采用按需系数网格及光学前缀。World 共享物理输入和有作用域的光照资源，View 拥有观察计算与历史。Surfel GI 始终可关闭。

不建立第二套材质语言、Geometry publication、Texture/VT 驻留、全场景 Temporal 或 Renderer 框架。没有 BLEND 不生成透明队列/附件；没有新增介质不建立介质网格；普通纯高度雾不执行局部灯光注入。新增功能允许必要 ADD，不能把“相对关闭效果没有净提速”作为拒绝理由。

本轮完整阅读了[输入联合稿（含两个附录）](../reviews/EEngine_Transparency_Weather_Integrated_Architecture_Design_2026-11-07.md)，直接检查本地源码及消费者，而非根据提交说明推断实现。本地基线 **commit `d2eea8e3b4dd78f1c2490d0d0749f413c3c08e90`，tree `4411e55bd212e3aa45160a69950afa530b255afb`**；原稿把前者称为 tree SHA，须纠正。工作区输入稿原已未跟踪，保留原样。

本次研究读取固定 revision 的 Takram 云 shaders/调用与质量参数、Diligent Tutorial29、Godot Fog shaders，以及 WebGPU living spec、McGuire 作者实现说明、AMD FSR 指南。源码映射见 §12。设计审查阶段没有执行引擎 build、浏览器、GPU oracle、benchmark；M1 实施后的新证据单独记录于执行计划，不能外推到未实施模块。以下目标成本数值除显式实施记录外均为容量或工作量推导。

### 来源优先与有依据的算法适配

后续实施优先复用现有生产 owner，再移植许可证兼容的成熟算法内核。先固定 donor 的 commit/tag、license、具体文件和函数，完整读取所选 profile 的输入、输出、循环、分支、边界、历史失效、溢出和资源生命周期，再按 producer→product→consumer 记录 source map。先以 donor 建立正确性依据，避免在不了解其关键步骤时自行发明近似替代；不要求把上游 C++/OpenGL/WebGL/Vulkan 框架整体搬入 EEngine。

**按用户本轮补充，允许为了真实 GPU 成本和架构，在维持本项目功能与代表场景画质目标的前提下简化算法或调整 profile。** 这不是逐行照搬的要求，也不要求每次调整都重新询问用户。普通坐标/颜色/深度、WGSL、绑定、dispatch、布局、queue/fence 适配，需说明等价性；减少采样、改变重建/更新频率、用有限表示替代完整积分等行为变化，则在本文件和执行记录中写清 donor→实际方案的差异、收益来源、额外固定成本、误差/时域风险和适用范围，并在模块闭合后集中验证。保留必要的独立 oracle，不保留第二条生产路径。

数学等价的改造仍可称忠实移植；改变算法行为的部分标为 `Adapted algorithm/profile`，不能继续称完整忠实移植。未验证前不得写成“几乎无损”或已提速。身份、完整写域、缺页/溢出、commit/abort/retry、生命周期及防止 NaN 的关键条件不能靠画质近似省掉；丢透明层、截断光程、漏介质或降低承诺功能不属于已授权的小幅取舍。若必须牺牲这些能力，或代表资产出现明显质量损失，在模块边界说明具体影响后再请求调整目标；有独立依据且仍满足既定目标的适配继续自主完成。

没有合适 donor 的 EEngine 特有部分可以本地实现，包括简单 glue，也包括经比较后确有必要的 prefix/publication/联合积分设计；标为 `Local integration / Original` 并说明 donor 缺口，不能伪称已移植。来源核对、独立 CPU/WGSL oracle、真实新生产 GPU producer→consumer 和生命周期证据齐备前，状态只能是 `Reference` 或 `Pending port`，不能提升为 adopted、correct 或 faster。

| 复杂部分 | 后续模式 | 忠实移植内容 | 本地实现/适配内容 |
| --- | --- | --- | --- |
| 分层OIT/加权远尾 | `Adapted algorithm/kernel port` | Diligent Tutorial29 packed atomicMin近层/透射；McGuire/Bavoil修订式(6)/(9)远尾 | §5明确Reverse-Z/量化/阈值/远尾/归一化差异，FP32总Reveal、Native材质/lighting/air与唯一Resolve |
| Cloud density / lighting / BSM | `Faithful kernel port`，整体为 `Adapted profile` | Takram `sampleWeather`、`sampleMedia`、phase、多散射、局部太阳光程、太阳光空间组织、解析单步积分和早停 | Y-up场坐标、WGSL、显式LOD、interval、分层8节点太阳表示、publication与prefix；实际差异见§6/§13 |
| Fog column integration | `Scoped algorithm port` | Godot 系数到沿深度积分的数学阶段与连续 Beer 组合 | RGB sigma/source、斜射线 ds、WebGPU 资源和 EEngine Light/VSM/History；不搬 RD/Vulkan 宿主 |
| Atmosphere / FSR / BRDF | `Reuse existing local owner` | 仓库已有固定来源和本地生产数学 | 本轮做 source selection、颜色域和最终消费者接线，不重写算法 |
| Transparent route、VT feedback、receiver 合并、deep-prefix atlas、统一 Resolve、scoped publication | `Local integration / Original` | 只借鉴成熟实现的约束和失败经验 | 没有 ABI/平台语义完全匹配的直接 donor；必须独立设计并证明，不能伪称移植 |

能力范围为 glTF BLEND 覆盖混合、双主云层及高层薄云、云自阴影/地面云影、云感知 IBL、Global/Local Fog、按需体积光照、透明与介质深度组合、多 View 与完整生命周期。物理折射、彩色实体玻璃吸收、Water、粒子模拟、雨雪粒子、蒙皮、Point/Spot Shadows、Local Specular Probe、气象 CFD 不在本项目。保留 `transmission_factor > 0` 的显式拒绝。

### 初始实施 profile 的地位

本文固定一套算法架构，数值 profile 用于让实施有明确起点，**不是经过 EEngine 实测的最优参数**。Cloud 半宽/半高、500 主步/200 km，太阳图3×256²/48步（M3实测后修订），IBL 初始 10 Hz，prefix 16 MiB/32 checkpoints，Fog 8×8×64 都是初始容量/质量选择；后文Cost Card区分初始推导与M3实际修订。各模块集中验证后可在同一方案内调整分辨率、预算、采样和更新频率，记录画质与成本差异，不维持多套长期候选实现，也不为通过 benchmark 临时降低最终质量。当前没有足够证据宣称其中任一个数值同时达到极致性能和 AAA 画质。

## 2. 独立终审：重大问题与裁决

严重程度表示对目标闭包的影响，不把未实现的功能记成已运行的代码缺陷。

| 问题与本地源码依据 | 后果 | 最终修正 |
| --- | --- | --- |
| `native_raster_partitions.ts::native_raster_partition` 直接排除 Transparent；`FrameProgram.ts` 无透明/云/雾产品 | Loader 能解析 BLEND 不等于可显示 | 建立独立 fragment consumer，禁止进入 opaque winner/depth |
| 原稿把完整 native program 当作可直接扩展的 raster publication；`AppearanceProgramRegistry.ts::AppearanceProgramDescriptor/Lease` 实际仅描述 compute pipeline，`nativeSurfaceMaterialGraph` 又 DCE 掉 alpha | 改 stage visibility 或 import Surface shader 均不能完成透明材质 | 同一 graph/compiler/资源身份，新增明确 render descriptor/lease 和含 alpha 的输出选择；不强改 compute descriptor 为万能对象 |
| `virtual_texture.ts::VIRTUAL_TEXTURE_FEEDBACK_WGSL` 使用 `var<workgroup>`；`FrameProgramLowering.ts` 在 Surface 后立即 finalize VT | 原样放入 fragment 不合法；透明 wanted/used 被提前结束 | 共享全局 bitset/append 协议，fragment 版本取消 compute mailbox；finalize 移到最后真实 writer 后 |
| `local_light_work.ts::occupancy/pair_task` 只保留 opaque winner 深度切片；`vsm_receiver_demand.ts::receiver_pages` 排除 Transparent | 透明漏灯、读到无有效需求的细页，体积点也有相同问题 | 同一个 light builder 接收多个 receiver domain 的保守占用并集；VSM allocation 前合并独立 receiver 需求 |
| 现有分桶分 early/recovery，`NativeVisibilityPass::prepareEncoding` 会重写分桶；原稿“一次分类供全部后续”忽略完成时点 | 缓存早期透明 list 会丢 recovered work 或引用被覆写的 indices | 一次 hierarchy；opaque 保留现有两阶段，透明在最终 recovery 后仅 compact 一次完整集合，承认额外 O(W) 分类成本 |
| `PhysicalEnvironmentRuntime.record` 只有一个 pending/active IBL，`RendererCore` 只在 `firstWorldView` record；`PhysicalSkyIblResources.record` 每次新 key 完整 radiance/mips/diffuse/GGX | 多 View 误用第一相机；风时间直接进 key 会频繁全量卷积 | World 管有界 scoped publication，View 显式选取；IBL 有自己的确定性采样时刻和更新频率，完整 generation 原子发布 |
| `FrameProgramRequest` 允许 physical/authored 同为真；Surface/SSSR 优先 authored，Sky/Aerial 仍可 physical | 天空、反射、太阳和空气路径来源不一致 | 单一 background/IBL source 枚举；独立显式 Solar/Atmosphere 状态，不把 authored 意外解释成关闭所有太阳或雾 |
| 原稿 `MediaToDepth` 未给出存储、采样、容量和 miss 行为 | 只有终点 CloudColor 不能回答任意 z；每片元重跑完整积分造成乘法工作量 | 统一 `(L,T)` 数学，普通空气/高度雾程序求值；复杂 Fog 共享前缀；Cloud 积分按真实透明需求顺手发布有界 deep prefix，完整 miss 由同一积分内核求值，成本与限制见 §7 |
| `AerialPerspectivePass` 的 `scene_color` 是 Rec.2020，LUT 的 RGB `transmittance` 属于既有 Rec.709 光谱近似基 | 跨基底直接逐通道相乘不等价；重叠介质时误差扩大 | 所有介质运算在 LUT 的线性 Rec.709 基进行，进出 View HDR 时转换一次；不把 RGB T 当作颜色向量直接转换后相乘 |
| 原稿预期FP16加权HDR累积；前版又低估R16F Reveal的小alpha逐次舍入 | FP16累积可能溢出；R16乘积可使大量低alpha层的覆盖完全丢失 | 固定FP32 Accum+R32F Reveal，共用显式`float32-blendable`；接受带宽与设备覆盖取舍，见§5数值依据 |
| 二审发现作者 2015 示例的 alpha/depth 权重容易在本引擎户外深度范围饱和 | 仅反转 Reverse-Z 并不能恢复层序区分；alpha=0.5 时示例权重在整个深度域均被夹到同一上限 | 选原论文式(9) 的 camera-space 距离权重，独立验证物理距离映射；Diligent 只提供附件/resolve 的具体实现来源 |
| 原稿让 Environment Baseline 和 OIT Resolve 两份全屏颜色长期存在 | 多一次 HDR store/load，生命周期相交时不能凭“别名”省内存 | 透明先累积，最后一个 compute 同时解释背景光学、OIT 和最终 masks；Baseline 只是局部变量 |
| `Fsr3UpscalerRuntime.addToGraph` 的 T&C 接 `defaultMask`；早期 temporal classification 在 SSSR 前 | 只换 HDR 仍会拖影；加权速度与 opaque depth 不匹配 | 保留早期 opaque facts；最终生产真实 reactive/T&C/validity；保持 opaque depth/motion 配对，不平均多层速度冒充几何 |
| `sssr_intersect.ts::intersect` hit 直接采样 pre-environment opaque radiance | 只有相机路径雾化，会漏掉 receiver→hit 的介质；不能用屏幕 prefix 修正反射路径 | SSSR 命中处对真实反射线段消费同源 transport；miss 使用 scoped cloud IBL，明确 probe 近似和局部雾边界 |
| 原计划先做产品壳，最后再接材质灯光/Resolve/Temporal | 每个“大单元”可能无法真实出图，已知漏工作拖到末尾 | 四个有实际成像闭环的生产模块，随后一个联合验收单元，见执行计划 |

原稿正确且保留的部分：透明不写主 depth、保留 native material 真值、区分 alpha 与物理 transmission、World/View 分工、唯一最终 HDR、Surfel GI 可选、无同帧 CPU visible-list 回读，以及大模块闭合后集中测试。

## 3. 架构图与 FrameGraph

```mermaid
flowchart TD
    SC[Scene publications / absolute world time] --> WS[World environment snapshot]
    SC --> GEO[Existing hierarchy / residency / meshlet work]
    GEO --> VB[Opaque MASK visibility + final reverse Z]
    VB --> REC[Current HZB recovery completes]
    GEO --> REC
    REC --> TW[Final transparent native routes / indirect work]
    WS --> FM[Optional Fog media coefficients / active cells]
    FM --> RD[Receiver domains: opaque + transparent bounds + active fog]
    REC --> RD
    RD --> LW[One LocalLightWork build / one VSM allocation]
    WS --> ATM[Existing atmosphere LUT]
    WS --> CL[Weather field / cloud density]
    CL --> SOL[Scoped BSM + local sun transport]
    CL --> SKY[Atomic scoped cloud sky IBL publication]
    ATM --> SKY
    ATM --> OP[Native opaque surface]
    LW --> OP
    SOL --> OP
    SKY --> OP
    OP --> EF[Early opaque temporal facts]
    OP --> SSR[Existing SSSR + reflected-segment media query]
    EF --> SSR
    SKY --> SSR
    ATM --> SSR
    CL --> SSR
    SOL --> SSR
    FM --> SSR
    LW --> SSR
    FM --> FOG[Optional Fog lighting source / column prefix]
    LW --> FOG
    SOL --> FOG
    SKY --> FOG
    VB --> OPT[View cloud integration / demanded deep prefix]
    TW --> OPT
    CL --> OPT
    SOL --> OPT
    ATM --> OPT
    FOG --> OPT
    TW --> TR[Layer insertion + native forward layered OIT]
    LW --> TR
    SKY --> TR
    SOL --> TR
    OPT --> TR
    FOG --> TR
    SSR --> RES[One Environment + OIT + final facts resolve]
    TR --> RES
    OPT --> RES
    FOG --> RES
    ATM --> RES
    RES --> FSR[Existing FSR3]
    FSR --> POST[Radiometry / Bloom / Present]
```

这是数据依赖图。单 WebGPU queue/现有 command 生命周期，不声称独立框会异步重叠。Cloud optical producer 不依赖 Surface HDR；Sky IBL 不依赖本帧最终画面；SSSR 保留早期事实，均无环。

| 编码组 | 真实输入→输出 | 存在条件 |
| --- | --- | --- |
| World publication | immutable inputs→Atmosphere、weather/noise、BSM、完整 IBL generation | 只更新自身依赖实际变化的资源 |
| Geometry/visibility | 一次 hierarchy、opaque early/recovery→最终 opaque depth、原 Work 身份 | 有几何；空世界仍可有天空天气 |
| Media/receiver preparation | local volumes→不依赖灯光的介质系数/active cells；与最终 Work/opaque depth合成light occupancy、VSM demand | 有对应受光消费者；不复制 light database |
| Fog lighting | 介质系数、共享light lists/有效VSM/BSM/IBL→方向相关source及column prefix | 复杂Fog；禁止先求带灯光的q再用它反推同一轮灯光需求 |
| Opaque/early facts/SSSR | 现有 native shading→opaque corrected HDR | 原 feature demand；透明不被 SSSR 当 hit |
| View optics | depth、weather、lighting→background optics；按需 cloud prefix | Cloud/Fog 开启；可与 opaque shading 相邻编码 |
| Transparent forward | final work、只读 opaque depth、材质、light、transport→Accum/Reveal | Scene publication 有 BLEND demand |
| Unified resolve | opaque HDR/depth、optics、可选 OIT、early facts→FinalHDR/final masks | 至少有环境或透明；完全恒等时直接引用 opaque HDR |
| FSR3/Post | final color + 配对 depth/motion + final masks→输出 | 沿既有 temporal policy；bypass 仍输出正确最终色 |

`FrameProgram` 只新增有限 stage/product；长寿命光空间/方向资源作为 imported bindings，有显式 scope，不伪装成 `internal-full` 图像。风、时间、alpha 数值、sun direction 不进结构 key；presence、能力 profile、执行资源布局和尺寸才改变结构。**没有 BLEND 的 Scene**可以完全裁剪 OIT；Scene 有 BLEND 但本 View 不可见时，CPU 仍可能编码零计数 indirect/固定 resolve，不能未经 GPU 条件执行机制宣称零 CPU 命令或零全屏成本。

## 4. 几何与 native fragment 透明闭包

### 4.1 Work 与容量

同一 Geometry publication、instance slot/generation、LOD/residency、FrameGeometryArena 和 decode helpers。opaque early/recovery 不被透明修改。recovery 完成后，从原队列选择所有有效 Transparent 且不再 deferred 的 Work，count/scan/scatter 到透明 route，包含 early 和 recovered；不再次 hierarchy traverse。分桶依据完整 `(Program/layout、BindingSet/physical banks、geometry ABI、cull state)`，不按 instance 或深度切片排列 CPU draws。

复用 count/prefix/scatter 组织与三角桶，但**透明 class 不能沿用只区分 OPAQUE/MASK alpha 程序的 raster class**。透明使用完整 radiance+alpha program。CPU 命令随发布 route×有限 triangle bucket/cull 增长；记录空 draw 数和 PSO 数。M2明确准入最多128个完整program/physical binding route，即1024个triangle/cull分区；每route有insertion/shading两份描述符和各2个cull PSO，超出在publication前拒绝。prefix的单invocation循环因此有1024项硬上界；不声称这个上界已取得大材质库性能资格。增加route能力时需替换为现有并行scan并集中验证，不无限增长lane-0循环。

透明只读 `depth32float`，Reverse-Z `greater`、禁 depth write；主 HZB 只来自 OPAQUE/MASK。previous-HZB reject 必须经过 current-HZB recovery；透明不会成为遮挡者。DoubleSided 必须同时关闭对应 cone/backface culling 并修正背面法线；当前 cone 判断读 cluster 标志，不能只改 raster pipeline。负尺度和退化 transform 保留保守处理。

LOD 必须保留 BLEND 的层数、UV/alpha 覆盖与薄面拓扑。沿用 Geometry publication 的源 meshlet/受保护拓扑能力；对没有透明保真证明的简化 Product 使用该几何 owner 的 exact source cut，预算不足显式拒绝资源 admission。M2实装通过现有activation机制固定含BLEND的Product完整group页（含refine判断需要的header页）；支持材质override时保守固定整个Product，不另建query/scene/frame资源管理器。首次pool按真实descriptor预规划，后续沿既有fenced growth。代价是BLEND所属Product无法像opaque粗层一样只驻留bootstrap，必须计入实际工作集；长期更紧的source-page集合归Geometry产品能力，不能擅自退回粗层。不得建另一套 CPU 裸 Mesh renderer。未来 Geometry 重构另有设计、尚未实施，不成为本项目的前置，也不能按其未来 ABI 写本轮源码。

### 4.2 编译与资源绑定

复用 `AppearanceGraphCompiler`、`lowerNativeMaterial` 的 typed IR/CSE/DCE/CXY 和 `NativeMaterialBindings`。透明 output selection 包含 `alpha`；常量、非线性 UV、纹理驱动坐标、normal moment、sampler、minimum resident mip 和 decode 与当前生产数学一致。fragment 以硬件插值得到中心输入，在合法控制流取得 `dpdx/dpdy` 后构建 C/X/Y；不能从 compact queue 相邻 lane 求导。

render program 使用有限 render descriptor/lease，复用既有device compilation queue，publication内精确intern同descriptor的back/none PSO pair，最后lease释放后移除render entry；不另外叠加第二份常驻render cache；compute program registry 保持其明确类型，publication 同时持有需要的 leases。graph topology 与资源 layout 决定 program，texture layer、alpha 值和 material instance 不增 program。候选所有 render/compute 变体、banks/常量和资源完整 ready 后一起 commit；编译失败保持原 committed publication，取消/替换/设备丢失不泄漏 lease。

BRDF、direct lights、环境采样、clearcoat、Unlit 等复用纯数学 helper。**不使用 opaque screen AO、opaque SSSR receiver 或 GI screen result 给透明层着色**。既有材质自带 occlusion/normal 合同保留；透明默认不主动触发 GI 工作。

fragment VT 使用现有 wanted/used 全局 bitset、append、overflow、protected tail 和 residency owner；去掉 compute-only workgroup mailbox，允许重复请求合并，不能 hash 碰撞丢页。VT finalize/readback 必须等 opaque、transparent、已启用 GI/query writer 全部结束；多 View batch 保留其已有合并与最后 writer 约定。

存储副作用不保证发生在硬件 early depth test 之后。带 VT feedback 或 receiver atomics 的 fragment 在导数准备后，以只读 opaque depth 做一致的手动 Reverse-Z 判断，再执行昂贵采样/副作用；仍保留硬件只读 depth test。不能假定 HLSL `earlydepthstencil` 是 WGSL baseline。alpha 恰为零可跳昂贵光照/介质，不能擅设阈值丢小 alpha，也不能无条件先完整求图再重复求 alpha 子图。

### 4.3 共用 receiver 需求

保留当前 32×32 screen tiles、24 depth slices、LightDatabase、bounds/task/scan/scatter 与完整 DIRECT overflow 语义。增加 receiver occupancy 输入：opaque 真实深度占用 OR 透明 selected meshlet 保守屏幕/深度 bounds OR 真实 active fog cells。透明/雾不经 opaque 深度截断后再当唯一 receiver；fragment/cell 按自己的位置精确判断灯影响。

这是**同一个 light builder 的占用域扩展**，不建全屏第二套 Forward+。透明 bounds 会过估计，记录额外非空 cell 和 light-index 数；容量不足沿现有完整 admitted-light DIRECT 模式处理，是有限场景完整路径，成本 O(fragment×admitted lights)，不能宣传为恒定低成本。关闭透明和 Fog 时保留原稀疏域。

VSM 独立增加 selected transparent receiver bounds 的 light-space page footprint demand，合入原 allocation 前；无需为了需求再绘制一遍完整透明材质。保留 filter footprint、clip shell、valid coarse page、priority/overflow 合同，显式核算保守需求放大。透明不作为几何 shadow caster；体积光需要独立有效 receiver 覆盖。页面不足遵循当前 VSM 的完整 coarse/缺页语义，不能拿无效 fine 页或固定白值掩盖。Point/Spot 继续当前无影模型。

## 5. 最终选择：四近层分层 OIT 与加权远尾

**2026-11-07 画质复核修订。** 真实 256×192 Renderer 三层红绿蓝、alpha=1 时，原 WBOIT 输出 Rec.2020 约 `[0.333596,0.333385,0.332927]`，source-over 应为 `[0.627404,0.069097,0.016392]`。完全不透明的前层仍被混灰，不接受以调整距离权重或延期 M5 处理。生产只保留以下**单一四近层分层算法**；加权估计成为其远尾阶段，纯 WBOIT shader/resolve 生产路径已删除。

固定参考为 DiligentSamples `41fdf49f7a11a2424794f47ae16281a3fef377b7`、Apache-2.0、Tutorial29 的 `update_oit_layers.psh / oit.fxh / layered_oit_blend.psh / attenuate_background.psh`。保留 bounded atomicMin 携带插入、packed duplicate 停止、近层前方透射相乘、第二次 native 着色。明确选为 **Adapted profile**：正 Reverse-Z IEEE 有序位的高24bit排序，透射8bit四舍五入，所有非零alpha插入，独立FP32总Reveal，donor量化tail count/平均颜色替换为论文加权远尾，最终按贡献和归一化。不是原样移植或精确OIT；逐项映射读[来源账本](../porting/renderer.md)。

```mermaid
flowchart LR
  W[最终 MeshletWork / 一次 partition] --> I[第一遍 raster: material alpha / opaque reject / atomicMin K4]
  C[clear 4P u32 sentinel] --> I
  I --> L[四 packed depth/transmission]
  W --> S[第二遍 native material + lighting/air]
  L --> S
  S --> N[Near RGBA16F: ordered radiance / contribution weight]
  S --> A[Tail RGBA32F: weighted color / alpha]
  S --> R[Reveal R32F: all fragments]
  L --> E[唯一 Environment Resolve]
  N --> E
  A --> E
  R --> E
  B[opaque/sky + optical transport] --> E
  E --> F[FinalHDR + existing FSR masks]
```

第一遍复用相同vertex pulling/CXY/material constants/physical bindings，在手动opaque Reverse-Z reject之后求alpha，不做BRDF/light/VSM/air。当前调用完整native material evaluator，编译器可消去无副作用的非alpha计算，但VT反馈有副作用，不能称alpha-only samples：复杂VT材质可能付两次采样。两遍共享一次partition的indirect work，第二遍只做一次完整lighting/air。第一遍近色附件writeMask=0、store discard，第二遍clear重写；两render pass提供storage writer→reader同步，无软件全局barrier或独立submit。

正Reverse-Z排序key为 `(~bitcast<u32>(depth))>>8`，避免 `1-depth` 线性量化在远处丢精度。低8bit存`round((1-alpha)*255)`。同深度采用donor的`+1` packed容差及exact packed duplicate合并；所有原fragment仍在第二遍着色并参与实际Reveal，不因K溢出丢像素。每fragment的`F`仍为完整optical transport到相机后的Rec.2020/pre-exposed颜色。

```text
N.rgb = Σnear alpha*Tfront*F; N.a = Σnear alpha*Tfront
TN = Πstored quantized transmission
A.rgb = Σtail alpha*w*F; A.a = Σtail alpha*w
R = Πall (1-alpha)
q = A.a>0 ? max(TN-R,0) : 0
U = N.rgb + (A.a>0 ? q*A.rgb/A.a : 0); D = N.a+q
Final = R*Background + (D>0 ? (1-R)*U/D : 0)
```

归一化为明确本地适配：同色任意层由真实FP32 Reveal控制覆盖，避免量化/duplicate导致亮度消失或增亮。它不恢复同深度异色层的物理层序。远尾权重仍为下文修订论文式(6)/(9)，不再用于近层平均。

| 产品 | 大小/写域 | 生命周期和能力 |
| --- | --- | --- |
| nearest layers | `4*u32=16P B`；完整clear `0xffffffff`，fragment atomicMin→readonly | FrameGraph transient；`16P≤min(maxBufferSize,maxStorageBufferBindingSize)`，View准备前拒绝超限 |
| Near | `rgba16float=8P B`；clear0/additive radiance+weight | 第二遍写→Resolve读 |
| Tail Accum | `rgba32float=16P B`；clear0/additive | 仅尾部写；保完整FP32低alpha/HDR estimator |
| Reveal | `r32float=4P B`；clear1/multiplicative | 所有fragment写；coverage/masks共用 |
| opaque depth | 原depth | 只读；不改HZB/SSSR receiver或opaque motion |

合计**44P B**，比旧20P增加24P。第二遍三个MRT按WebGPU格式对齐计算为**32 B/sample**（附件实际28P），要求`maxColorAttachments≥3`、`maxColorAttachmentBytesPerSample≥32`、`float32-blendable`。FP32仍使用unfilterable-float loads。fragment增加一个storage绑定，publication前核对全部资源；128完整route→至多256 render descriptors/512 cull PSO，每帧16 indirect draws/route。不以降低分辨率、截断层数或漏片元适配容量。无BLEND不分配这些产品。

近四个分离深度层恢复强色/高alpha遮挡及交叉两侧换序；透射8bit单层量化≤0.5/255，FP16颜色/贡献求和与多个前层乘积再累积误差。四层之后仍近似，近乎共面异色层受深度量化/duplicate/+1容差影响；不承诺任意source-over精确。正Reverse-Z高24bit保指数但仍丢低8mantissa bit。Near FP16沿既有pre-exposed HDR范围，仍要避免极端同深度高HDR累加溢出，不以变灰补救。PPLL随机列表容量、跨material bins排序的WebGPU执行约束、随机覆盖时域噪声仍不合目标；不引入第二套算法或K次depth peeling生产遍历。

远尾权重沿 McGuire/Bavoil 修订论文式(6)/(9)：

```text
z_m = abs(cameraSpaceZ_world) * worldToUnit * 1000
w = alpha * clamp(0.03 / (1e-5 + (z_m/200)^4), 1e-2, 3e3) / 3e3
```

权重全局缩放在比值中抵消，不引入颜色/曝光依赖。未选作者2015 clip-depth示例：当前Reverse-Z常用alpha/距离下会饱和，且调权无法恢复高alpha近层序。FP32 Reveal保留依据为1000×alpha=0.0001时FP16可每步舍回1，导致覆盖消失；真实FP32乘积误差约1.47e-5。总Reveal不是介质T，不混淆两个语义。尾部GPU公式测试仍保留，但它不能证明完整分层OIT或AAA资产资格。

## 6. Weather、Cloud Solar Transport 与动态 IBL

### 6.1 世界输入与作用域

Scene 提供显式 `PhysicalWeather/AuthoredHDR/None` 天空来源、绝对世界时间、weather field 描述、两层体积云/一层薄云、风相位及 Fog 状态；太阳仍由 `physical_environment` 的唯一 solar input 提供。同 Scene batch 冻结一份 immutable snapshot；render/multi-View/abort/retry 不推进时间。`worldToUnit` 沿现有 0.001 与 Y-up、planet center 转换，不增加独立 km/m 默认值。

authored/procedural Weather 最终进入同一个多通道 field。Weather content 变化更新 field；wind 改采样相位，不重新生成 noise 或 Atmosphere LUT，但会改变 BSM/Cloud/IBL 的依赖。Local media 的 add/update/remove/transform/material 修改均要触发版本，替换当前只有 `add` 的不完整 `SceneVolumetrics` 修改协议。

Atmosphere LUT 保留当前固定 Earth profile 和 stage/commit/abort。World 存 scoped BSM/IBL 集合，scope 包含 snapshot 子集、probe/coverage、planet frame、device epoch；不从 first View 猜全 World 适用。活动 scope 有明确容量，当前 batch 已借用条目不能被 LRU 驱逐；不足在编码前 admission，不能偷用远处相机资源。

### 6.2 云场与相机积分

优先移植固定 Takram 的 `sampleWeather/sampleMedia`、高度 profile、shape/detail remap、太阳/天空辐照、phase/multiple scattering、局部太阳与地面二次光程、解析单步积分和早停。两体积层在同一有序 ray interval 集合内计算，重叠时先相加 sigma/source，再积分；薄云为有厚度界限的低频层，不作为无限远随意 overlay。保留多次散射的 8 octave、双 HG 相函数、2 次近太阳查询、3 次 ground 查询的选定光照组合，ground albedo/sky gradient/powder 的 donor 近似及参数单独标明。

这不是对 Takram `high` preset 的全效果移植：本地 Y-up 场映射、compute 执行、统一 media integration、独立 fog 与 final resolve 会替换其 globe UV、haze/shadow-length 后处理、representative-front aerial 和旧 temporal upscaler。大地坐标/云层交点沿现有planet几何保留曲率；局部切平面只用于weather/noise坐标，不把200 km地平线云壳改成无限平板。保留density/lighting子算法的完整起点；后续若按§1进一步化简，明确改标Adapted profile并验证。donor经验近似不等于精确物理多散射。

基线每帧计算 **half width/height** 云射线，使用按50m名义间距、长路径伸展覆盖的bounded分层步长，最大 500 个主步、200 km 户外距离为初始有界 profile，实际单位换算严格继承 World。独立高步数 oracle 验证地平线、层内、层间空隙、sunset 和细云。达到最大步数不能无声丢掉尾段：步长计划覆盖全部 admitted 路径，记录受限采样误差，不把 budget exhaustion 当已无云。未来调节分辨率/步长是明确质量参数，不是测试时自动减质。

本轮**不采用 Coverage MaxMip 跳空优化**。当前 donor 的 detail remap 可改变 weather density 的支持域，原稿没有给出整体上界证明；普通 mip 平均也不能做空域证明。保留精确层交点、weather 便宜筛选、detail LOD、透射早停；不能沿用 donor 中标明会 banding 的无上界大步跳空。成熟积分内核可以复用，未经证明的 MaxMip 不值得先建 generation/缓存系统。后续只有证明保守性且 ideal 净收益为正才加，非本计划的未完成项。

低率采样与时域重建保留 effect-local owner：wind displacement + camera transform 重投影，depth interval/snapshot/cut/resize/device 检查，邻域方差裁剪、曝光补偿、disocclusion current sample。不得只用 donor 当前未补风运动的矩阵速度，也不照搬其注释“云不易看出拖影”的宽松 rejection。每帧半率全部射线有 current 样本，不用 16 帧 Bayer 才补齐的旧 upscaler。云 history 不包括最终 opaque HDR。

### 6.3 唯一 Cloud Solar Transport 方案

选择 **Takram density/太阳光空间积分 + 分层 optical-depth knots + 有限局部太阳光程**（M3 Adapted profile）。原 frontDepth/meanExtinction/maxOpticalDepth/tail 的单线性拟合已替换：低光学厚度的层内 receiver 暴露约9.6%透射误差，不能靠厚云接近零的透射掩盖。现在每个 authored shell 独立保存8个累积tau节点，receiver根据球壳交点、到shadow top距离和local offset在自身深度插值，然后三层tau相加。完整覆盖每层，不再依赖early-stop tail拟合。仍是有限表示，节点内密度分布并不精确。

唯一生产profile为3级256²、每层16 density samples（合计48/cascade texel）、每层2个RGBA16F array slice，合计18 slices。覆盖半径8/40/200km；tau≤65504的FP16饱和对Beer输出是零透射极限。保留Takram structured-plane方向选择/固定相位的起点，采样改为层内完整分层求积；保留2次局部太阳与3次ground查询、8octave双HG/powder。太阳图不保存view history，每个新scope完整生成，避免旧影子跟随相机。四点按正确半texel坐标进行双线性tau过滤，cascade分别过滤后在0.8～0.9覆盖半径区间过渡。此为算法适配，不能称原BSM忠实移植。

每scope太阳图9MiB，参数320B。最坏3×256²×48≈944万次density，比初始3×512²×50≈3932万减少约76%的名义密度求值；读取端每tap×3层×2texel，过渡处至多两cascade。实测与限制见执行记录；不从工作量推导FPS。不同View仅相同snapshot/time/实际anchor精确共享。风变化产生新current scope，IBL快照需要自己的相容scope。所有Surface/Transparent/可选GI直射复用此太阳传输，VSM只管几何。

### 6.4 动态 Sky IBL

复用当前 128² octahedral radiance、32² diffuse、8 mip specular、Filament GGX/DFG 数学；DFG 仍按 device 一次生成。环境 radiance 不含 direct solar disk。source capture 调用同一 cloud density/lighting kernel，以 probe 为原点；不读取 View FinalHDR，不从 screen cloud history 烘出 IBL，也不把 Local Fog 烘入世界天空。

每 scope 使用一个独立的**确定性照明快照时刻** `t_ibl=floor(t*10)/10`（初始 10 Hz profile），一次更新完成全部方向、source mips、diffuse 与 GGX 后原子发布。禁止逐 mip/逐方向把不同时刻混成一个 generation；同一更新里的 BSM、weather phase、sun、probe 必须相互兼容。可为 snapshot 生成独立 BSM 或复用相容项，计入 IBL 成本，不能读取当前帧不相容 BSM。

Surface/Transparent/SSSR miss/已启用 GI 共同绑定该完整 lighting publication。View background cloud 用当前 t，因此存在最多一个照明 tick 的动态反射滞后；这是明确的时间采样近似，快风/镜面场景必须验证。sun/source/天气突变触发即时完整更新，不能等待 tick。需要更低延迟时提高同一方案 update rate，并核算全部成本；不通过减少 GGX 样本冒充同画质。低 alpha/低 coverage 的连续风不触发每 View 全局 temporal reset。

Atmosphere-only IBL 按已有实际依赖重用，不因 wind 更新。cloud probe scope 按View在该10Hz tick首个成功提交的实际 capture anchor选择（tick内保持；cut/source/sun direction/weather变化即时更新）。clear-sky 使用确定性 stable probe anchor：按实际 `worldToUnit` 换算后，水平量化为 100 m、垂直量化为 5 m；同一格内相机浮点抖动不重建完整 IBL，跨格才生成新 probe。source、sun direction、sky scale、world scale 或 LUT 变化仍立即失效；direct sun irradiance 不属于无太阳盘 sky radiance 的输入。该 profile 的最大水平偏移为 50 m、最大高度偏移为 2.5 m，对 local Earth-sky radiance 是有界近似；cloud probe 继续使用精确 capture anchor，不能借用该 clear-sky 近似。World cache 辐射未曝光，消费时使用各 View 自己的 P。

## 7. 统一光学、MediaToDepth 与 Fog

### 7.1 数学与颜色

在固定线性 Rec.709 optical 基内定义段 `O=(L.rgb,T.rgb)`。不重叠段 `a⊕b=(La+Ta·Lb,Ta·Tb)`；同一点重叠介质先合并 `sigma_t=sum(sigma_t_j)`、`q=sum(q_j)`。单步常系数：`T=exp(-sigma_t*ds)`，`L=q*(1-T)/sigma_t`，零 extinction 用 `q*ds` 的连续极限。不能把三张已完整积分的 Atmosphere/Cloud/Fog HDR 顺序相乘假装重叠正确。

HDR 是 Rec.2020，变换记为 M。正确传输是 `Cout2020=M*(L709+diag(T709)*(M^-1*Cin2020))`。一般不等于 `M*L + diag(M*T)*Cin`，也不等于 `M*L + diag(T)*Cin`。alpha/R/tau 不乘曝光。World cache 存未曝光辐射；View history/Accum 采用同一个 P，rescale 只作用 L。

仅 Atmosphere 的路径直接调用现有 `atmosphere_to_point/sky_transport`。有额外介质的段，从相邻位置的 LUT segment 得到 `(La,Ta)`，转为该小段的等效系数 `sigma_a=-ln(Ta)/ds`、`q_a=La*sigma_a/(1-Ta)`（逐通道稳定极限），与 Cloud/Fog 相加后执行上式。这样在没有额外介质时恢复原 LUT 段，在细分极限逼近同路径组合；这是一种**保持 clear-air LUT 的有限段近似**，不是重新求解被云遮挡的完整大气多次散射。不能让云块先经过 representative-depth aerial，最后再加全路径 aerial。

sun-shadowed Fog/volume 直接光从自身位置采 BSM×有效 VSM；天空项从独立环境照明读取，保留 phase。Atmosphere 高阶散射仍是既有 clear-air 模型，其对云全局反馈没有被完整求解。地平线/厚云/浓雾的近似误差需单独报告，不能宣称全耦合离线光传输。

### 7.2 具体查询实现，避免默认 fragment×完整 march

`MediaToDepth` 是静态编译的具体 helper + 按需资源，只有下面一套执行策略：

| 实际介质 | 相机→透明 z 的生产/消费 |
| --- | --- |
| 无介质 | identity，结构裁剪 |
| 只有空气 | 现有 LUT segment |
| 纯 global height fog，无局部阴影/局部灯 | 解析高度 optical depth；有限固定阶源项求积与空气共同组成段，不建 3D lighting grid |
| Local Fog 或 shadowed/point/spot volumetric lighting | View froxel **系数**与前缀；fragment 插值到自身深度，不重跑注入 |
| Cloud 位于透明之后 | 由层交点/透明深度判断，Cloud prefix 为 identity，背景有云但近透明不付云查询 |
| 透明进入/越过云层 | 当前 cloud integrator 为 demand rays 发布 deep prefix，fragment 取到自身 z；cache miss 由同一内核完整求指定路径 |

Cloud deep prefix 只在 GPU selected transparent bounds 可能进入 cloud intervals 时请求。采用 cloud half-rate ray grid 的 保守screen rectangle demand与GPU atomicMax最远receiver深度（work使用GPU indirect），固定每条 ray **32 个按有序云有效区间分布的 checkpoint**，每点16B packed记录存L709、T709六个FP16及一个u32元数据槽；前三点元数据保存ray direction，第四点保存实际opaque/sky终点距离，深度位置由该 ray 与层交点映射推导；薄云层边界和空隙必须保留，不能把间隔涂成连续雾。主 march 在已有样本推进时写 checkpoint，**不为命中 atlas 再 march 一遍**。

atlas 是 View/frame scratch，初始16 MiB budget，每页容纳完整ray的32点及明确alignment；page table的key是本帧ray，清完整映射，GPU原子分配页，无CPU同帧读回分配。超容量只使该ray标记miss，不能截断工作、写半条前缀或拿别的ray结果。miss使用同一个bounded cloud/media query内核从相机积到z；这是缓存的完整求值，不是第二种云算法。每次查询有步数上界仍可能产生昂贵的 `未命中片元数×主步×二次采样`，**有界不代表可接受性能**，M3必须独立验证满容量长尾；不能仅以“罕见”接受失控成本。

prefix 节点间用等效常系数 optical segment 重建，不能简单线性插值 opacity 和 L 后宣称精确。它具有半率空间/32 点深度的明确误差。查询对前后、层边界、T 单调性、partial-cell 一致性做 oracle；opaque/cloud background 与透明在 demand 区域使用同一当前 prefix 重建和 spatial footprint，避免一边旧 history、一边 current 形成拼缝。该区域使用 current evidence + final reactive，不能拿时域模糊的终点插成所有中间深度。高频云边或深度误差不达画质时提升本 profile 的采样密度/预算，不能擅自只支持“透明永远在云前”。

一般地面BLEND不分配atlas。16 MiB不代表足够覆盖整屏云内透明：1080p half-ray grid约覆盖6%ray（未扣metadata），全覆盖32点约253 MiB。max budget、miss次数和实际direct query数必须可观测；不能假定交叉域罕见或宣称该极端场景满足性能目标。32点/16 MiB为初始admission profile，可依据实际需求、画质与break-even重定预算；direct query长尾不可接受时必须在M3修正存储/采样组织，不能把问题留到M5。

**来源边界**：这是`Local integration / Original`，没有找到可直接移植的同产品donor。Takram输出终点/representative depth，不能直接回答透明任意z；Godot提供Fog列积分，但不包含GPU透明需求、cloud有效区间、完整ray页与超容量查询协议。复用它们的density/光照/积分内核，新增EEngine的demand、checkpoint和分页接线；这部分必须以独立数学、真实fragment consumer、满容量/abort/reset验证建立依据，不能借Takram项目名宣称成熟源码已覆盖。

### 7.3 Fog/Local Media（2026-11-08 M4 修订）

Fog 是现有 Atmosphere 之外的 RGB 参与介质，不能再次包含空气基底。Scene 提供高度雾、最多256个仿射盒 volume、每米 RGB scattering/extinction、各自 HG g、density 与 fade；约束 `0≤sigma_s≤sigma_t`、`abs(g)<.99`、可逆矩阵、有限参数。渲染 batch 冻结 media snapshot，add/update/remove 和直接 matrix/particle 修改都会发布新版本。

纯高度雾不分配3D网格：沿同一联合积分器使用指数高度密度的解析光学厚度，水平极限使用稳定展开；source 在当前段中点求积。复杂介质仍为 `ceil(W/8)×ceil(H/8)×64`、近端对数加密、以米计真实 ray distance 的 View 网格。当前采用完整当前帧 FP32 sigma/q 两个vec4，共32B/cell；精确世界盒边界、fade和多volume不同g保留。相机方向网格源项只有在域、方向、每个volume混合比例和RGBsigma匹配时可读，否则在实际位置重求；SSSR始终按自身方向重求source。网格是受光共享产品，不是截断世界查询的依据。

**删除独立 Fog 累计前缀。** 原计划两个RGBA16F系数+两个RGBA16F前缀共32B/cell；独立雾前缀无法在空气/云重叠时直接组合，还会成为无消费者资源。现在32B/cell用于FP32当前系数，累计L/T由现有CloudView的联合ray-prefix按真实透明需求产生，32节点、512B/page、既有预算及完整miss不变。边界/partial cell沿同一光学核完成，不三线性插值累计opacity。空气等效系数、云、Fog先相加sigma/q，再Beer解析步进；没有第二次Fog HDR后处理、额外全屏Fog颜色或嵌套Fog march。

```mermaid
flowchart LR
  S[Scene media batch snapshot] --> D[Fog current sigma / active cells]
  D --> R[Shared LocalLightWork occupancy + VSM receiver demand]
  R --> L[Final local-light list / VSM atlas and descriptors]
  D --> Q[Fog current q injection]
  L --> Q
  B[Existing cloud BSM + atmosphere sun/sky] --> Q
  Q --> C[Joint air + cloud + fog ray integration]
  C --> P[Current background L/T + demanded joint depth prefix]
  P --> T[Native transparent fragment arbitrary depth]
  P --> E[Unified Environment Resolve]
  L --> W[SSSR world position / direction queries]
  S --> W
  W --> E
  E --> F[Existing FSR temporal response]
```

先生成与灯光无关的sigma，再把非零cell并入同一局部灯builder和VSM需求；灯和阴影就绪后注入q。相机注入读共享稀疏global/cluster列表，溢出沿既有完整DIRECT；反射与边界补偿使用完整admitted light记录，成本随实际query×lights增长。Point/Spot的衰减/锥角与LightDatabase相同，不增加本项目范围外的局部灯阴影。太阳用同源大气透射、cloud BSM和现有VSM point profile；天空为现有irradiance LUT的低频半球近似，不能称多次雾散射。世界查询复制当前最终VSM常量/descriptor段到View发布buffer，并读取同一个atlas，重用同一point采样内核；不使用相机方向q冒充反射source。无caster的零几何场景阴影自然中性，本地灯使用完整DIRECT列表。

不增加Fog coefficient history：当前sigma/q每次完整写，既有联合光学history拥有输出时域；media/light版本变化失效，Fog相机运动强制current以避免把静态Fog和移动云的单代表深度混用。这是有意的成本/质量取舍，后续不能冒称实现Godot的完整temporal fog。无Fog时跳过incident、world density、light/shadow查询；不开weather的Fog载体跳过BSM dispatch且仅分配1×1中性太阳图。关闭Fog退休全部系数buffer；最多3个未完成角色，超容量明确拒绝，abort/retry和最后GPU fence控制复用。

1080p：2,073,600cells×32B=66,355,200B=63.28125MiB/role；3角色仅系数上界189.84375MiB，另加336B头、112B/volume、64B/light、432B VSM常量+16B计数+16B/descriptor，以及已有联合prefix/history。相较初案不增加每cell常驻总量，删除独立column积分及额外coefficient history；FP32带宽仍高，不能宣称整个M4低成本。最坏成本是每cell多volume/受光注入、视线直接补偿、反射query×admitted lights、透明prefix miss及联合march。maxDistance是以当前View相机为中心的有限世界球域，域外没有该View的Fog；网格XY外、球域内依然直接查询world volumes。


## 8. 联合成像、SSSR 与 FSR3

### 8.1 一次最终 Resolve

对 opaque 像素，在真实深度 D 得 `B=L(0,D)+T(0,D)·OpaqueSSSR(D)`；背景 ray 积到 atmosphere/ground/sky 边界，太阳 disk 作为远端源被沿途云雾衰减。**已有 `atmosphere_sky_transport` 返回已沿空气积分的 sky**，不能把它当未积分远端色再施加整个空气前缀。使用该内核的段源与透射重构相同 clear-sky 结果，在云雾段替换为联合系数；无额外介质直接用原 sky helper。

同一个 full-resolution compute 读取可选 Accum/Reveal，按 §5 合成，并写 FinalHDR 及实际需要的 final masks。`EnvironmentBaselineHDR` 不分配。旧 `PhysicalSkyPass`、`AerialPerspectivePass`、`AuthoredEnvironmentBackgroundPass` 的生产成像职责在第一个模块就由 unified resolve 原子接管，保留 atmosphere/IBL 数学，删除旧 Lowering/prepare/dispose 链和无用产品。

compute 不从同一个 HDR subresource 同时 sample/store；FinalHDR 是新版本的真实输出纹理。FrameGraph 只能在 lifetime 不重叠且 descriptor/usage 合法时复用物理分配，不因名称相近就别名。同帧 prefix、OIT attachments、SSSR HDR 和 FinalHDR 的读写/退役上界一起核账。

### 8.2 SSSR 真实消费边界

SSSR 仍只 trace opaque depth，透明不成为 hit，也不为其建立多层 VB。hit confidence/endpoint、roughness 两 lobe、历史/过滤阶段保持现有 donor profile；在 `sssr_intersect` 已知 receiver/hit world endpoints 时，对 **receiver→hit 反射路径**应用相同 optical transport，然后交原时域/空间过滤。颜色转换、P 和 visibility 与反射现有 Rec.709 工作域对齐，禁止用 camera→hit 的 view prefix 冒充。

空气用 segment LUT；Fog 沿真实反射线段读世界 volume/介质系数，按反射方向重求phase/source后bounded积分；Cloud只在反射段与层相交时调用相同density/BSM kernel，不读取camera prefix或camera方向的q。它会增加SSSR ray工作，单独计费；不为了少工作默认漏掉浓雾中的远处反射衰减。边界外/屏外本来就使用IBL近似，当前scope是其空间假设。

miss 使用 cloud-aware IBL，IBL 已含 probe→天空云/空气，不再重复积分整段天空。局部额外 Fog 的有限段需在 miss transport 中计入；局部 Fog 与远处 cloud/sky 的分离属于 probe 近似，近距局部云/强视差不是局部 reflection probe 的替代品。禁止用 fogged camera HDR 供 SSSR hit，那会引入错误路径和双重相机雾。

两条分支分别完成各自transport后才按既有hit confidence融合，避免先mix再对二者重复施加同一光程。重求方向相关source所需的介质、light/VSM/BSM资源必须在SSSR之前ready，FrameGraph显式导入；不能读取camera方向q代替。无介质时结构裁剪。现有屏幕hit辐射具有主相机视角近似，本轮只纠正路径介质，不能因加了transport宣称SSSR变成精确反射。

启用 Surfel GI 时只迁移其已存在的 environment/solar bindings 到同一完整 publication，并在太阳可见性中消费 cloud solar；不修改 GI 算法或引入 GI 更新前置。关闭 GI 的全部基础功能仍完整。

### 8.3 最终时域事实

早期 opaque seed/identity/response 和 classification 继续服务 SSSR/AO 等原消费者。最终 facts 为 `OpaqueDepth + OpaqueMotion + FinalReactive + FinalTransparencyComposition + FinalValidity`；final classification 从 opaque facts 与环境/透明 evidence 合并，不回写 opaque 身份。

分层OIT合成仍无唯一物理 motion/depth。基线保留配对 opaque depth/motion；由 `1-R` 作为透明 reactive 的覆盖代理，结合材质变化、亮度响应、invalid 等，按 AMD 建议的约 0.9 常规上界调校，不能把 coverage=1 简单变成永远完全拒绝历史。T&C 是 locks/clamp 的独立语义，不是 reactive 的别名。Cloud/Fog 的局部历史已经用自身 motion，最终 FSR 对不受 opaque motion 描述的成分接收相应 masks，避免伪造平均速度。

不添加常驻 TransparentMotion MRT。高覆盖运动透明可能比有专用 motion/depth 的精确层差，必须作为画质风险实测，不能宣称 masks 足以修复任意场景。若验收需要 dominant-surface motion，须同时设计 FSR 专用的匹配深度与置信度、保留主 geometric depth，另在本模块修订后整体替换；本方案不预建该第二路径。

`Fsr3UpscalerRuntime` 增加真实 T&C input，替代当前 `defaultMask` 绑定；无贡献时可绑定常量零 mask。FSR 内 prepare inputs、reactivity、locks、accumulation、RCAS 和 exposure ratio 阶段保持，不能因新 masks 删 donor 分支。Radiometry 按既有时序观察重建后的最终画面，Bloom 使用最终色；debug unit-exposure 特例仍不能改变生产曝光。

## 9. 资源所有权、发布与退休

| 资源 | 唯一 owner / 写域 | 生命周期与容量 |
| --- | --- | --- |
| Scene weather/source/time/volumes | Scene CPU authority | immutable snapshot；所有修改有 change/revision；无 GPU owner |
| Atmosphere LUT/noise/weather field | World 专业 owner | content/profile/device 变化创建候选；风不重建静态数据 |
| BSM / 完整 IBL generation | World scoped publication | coverage/time/sun/probe/epoch key；active/pending/retiring 计峰值；scope 数编码前协商 |
| Transparent route leases/banks | 现有 material publication | 与 opaque 变体同一原子候选；last consumer fence 退休 |
| Work indices/indirect、receiver occupancy | View frame scratch | 完整队列容量；共享原 Work 身份；GPU reset→count→publish→consumer |
| OIT Near/Layers/Tail/Reveal | View FrameGraph | clear 完整写域，所有 fragment blend writers 属同一 attachment accumulation；resolve 后释放 |
| Cloud image/history | View cloud owner | current/committed 分开；wind/camera/epoch/resize rejection；提交才换 history role |
| Cloud prefix atlas/table | View/frame scratch | 16 MiB 初始 budget + table；完整 ray page 或 miss；每帧映射 reset，无旧帧可见缓存 |
| Fog coefficients/prefix/history | View fog owner | 仅复杂 Fog；cells×格式×实际并发角色；完整写域含未激活零系数 |
| FinalHDR/final masks | FrameGraph；历史归既有 Temporal/FSR | 唯一 resolve writer，所有 pixel 含背景写满；最终消费后 fence 退休 |

延续 prepare/stage→encode→submit/commit 或 abort→fence retire。World shared snapshots 每 batch 一致；View 独立 cloud/fog/FSR/exposure/history。abort 不推进 t、IBL tick、atlas/history role 或 content generation；retry 消费同一授权输入。设备丢失拒绝旧 leases/late IO，全部新资源按新 epoch 重建。多 View 一个 encoder 内不能 `queue.writeBuffer` 覆盖前一 View 尚未消费的共享 uniform；使用 command-local staging/独立 ranges。

## 10. Cost Cards 与上界

下面是必要 ADD，**没有 FPS/ms 承诺**。P=internal pixels，F=执行透明着色的片元数，W=selected work，Rr=透明 routes，Pc=ceil(Wpx/2)×ceil(Hpx/2)，G=ceil(Wpx/8)×ceil(Hpx/8)×64。理想、常见、最坏是负载形态，不是测量结果。

| 机制 | bytes / 访问 / ALU、同步与工作 | ideal / expected / worst |
| --- | --- | --- |
| 透明工作 | 新 index 4W 上界 + partition metadata/indirect；两次 O(W) 分类、count/scatter atomics、prefix；一次最终透明 compact，无第二 hierarchy | 无 BLEND 为零；少量 routes；大量 unique Programs 的 PSO/空 draws 增长 |
| Forward/OIT | 两遍geometry/material，一次BRDF/light/air；≤4F atomicMin与≤4F layer读取；28P附件+16P layer buffer=44P bytes | 稀疏简单透明；多层有贴图PBR；整屏N层F≈NP，存储反馈可能阻止高效early-Z |
| 联合 Resolve | opaque HDR 8P read + OIT44P read + final8P write + masks；全屏一次 | 无环境/透明恒等可无pass；常见一次；附加prefix/多View带宽 |
| 删除 Baseline | 不建立额外 RGBA16F 背景 | 相对原两阶段设计可避免约 8P store+8P load 与 8P 同时容量；是否转为时间收益待测 |
| Cloud view | Pc×主有效样本×(weather/shape/detail + 局部 sun2 + ground3 + BSM/phase8)；随机 3D fetch；输出/局部 history | 无云 zero；有效云段/早停；近厚云+地平线最多 admitted 500 步且覆盖尾段 |
| BSM | 3×256²×48 density steps + filter reads/发布；每风 tick 更新 | 静态匹配 scope 复用；动态每帧；多 scope 全部更新，不能只报单 view |
| 动态 IBL | 128² 个 cloud/air rays + diffuse/source mip/GGX128 samples；独立 snapshot BSM；完整 publication | 晴空缓存命中；10Hz更新摊销；快 sun edit/多 scope 全更新及 active+pending+retiring |
| Fog | coefficients16G + prefix16G，history 再计；顺序 cell write/read/prefix；light-index 和 volume overlap | pure height 无 G；局部低频；密集 volumes/lights，全 G 注入和独立阴影覆盖 |
| Cloud prefix | 初始每ray32×16=512B，atlas16MiB+page table；demand/compact/scan、GPUpage atomics及barrier；同主march附带顺序写，fragment多点读 | 无交叉无atlas；命中后固定查询；全屏交叉超budget触发 `Fmiss×Squery×每步density/lighting`，须在M3证明尾部成本可接受 |
| SSSR transport | 每条有效反射ray的segment LUT/volume/cloud query；反射方向phase/light/BSM/VSM；原SSSR history/filter不变 | 无介质identity；空气少量LUT；大量长反射穿云，增加另一组density/sun查询，不能只给camera march预算 |

1080p：OIT44P=**87.01 MiB**，比原20P增加**47.46 MiB**；FinalHDR另15.82 MiB，final masks约9.89 MiB。4K OIT348.05 MiB，其中layer buffer126.56 MiB接近常见128MiB binding上限。Layers增加16P全屏clear、第一遍原子、第二遍随机层读取及Resolve16P读取；附件28B/fragment读改写为粗界，不能当实际DRAM流量。两render pass、一次clear compute，复用原partition。峰值另计frame pool、resize/in-flight/retiring，不把逻辑分配当OS实际VRAM驻留。

1080p Cloud half rays=518,400；48 次有效主 density≈2488万，尚未计 sun/ground 二次取样。3×256²×48 的太阳图上界≈944万次 density。Fog 240×135×64=2,073,600 cells，coeff+prefix 约 **63.28 MiB**，M4修订为当前FP32系数同为63.28MiB/role、删除独立Fog前缀及系数history，详细见§7.3。初始格式不能被“低分辨率很小”掩盖。多 View、resizing、in-flight 和 retired epochs 加到同时峰值；不承诺4GB复杂全效果可运行。

优化项单独算盈亏：

* Prefix：`C_demand+C_publish(K rays)+Nq*C_lookup < Nq*C_direct`。0%有效命中时需求/写入纯税；50%/100%命中分别代入实际查询数。无交叉结构裁剪；同 ray 多层透明和原本已有 Cloud march 才有高收益。未命中 direct 是完整成本，不隐瞒尾部。
* BSM：`C_bsm+ΣNj*C_read+局部段 < ΣNj*C_fullSun`。0/50/100%被替代远程查询都计；阴天厚云、静态 scope 与多消费者收益来源明确，少消费者有固定税，不能以“cache”命名当收益。
* IBL 10Hz：稳定输入0更新；动态正常比每帧全卷积少更新，付出≤一个 tick照明滞后；突变100%更新无摊销收益。更新帧峰值与平均值都要报告。

**最大成本与首要风险排序是负载相关的**：常见户外先关注Cloud主march×sun/ground二次采样，之后是动态BSM与完整IBL更新尖峰；复杂Fog关注全网格coeff/prefix/history容量和灯光/阴影查询；高overdraw透明关注两遍material、layer原子竞争、完整native lighting与FP32 blend带宽。透明穿云的prefix miss和长SSSR反射段可能反过来支配整帧。两者没有直接匹配产品donor；M3已取得小场景/溢出实测但未取得完整成本资格，是本设计最高的实现/性能风险，不能只用有界循环或缓存名称背书。相应模块不通过就局部改正同一方案，不能把“最终集中优化”解释为可带已知乘法爆炸进入下一模块。

诊断沿现有 GPU timestamp/resource accounting；新增 work/route、fragment 抽样、prefix demand/hit/miss/direct-step、cloud density/sun/ground、BSM scope/update、IBL tick/update、light candidates/overflow、VSM新增需求、history rejection 和 peak/retiring bytes。production 不常驻每 fragment/每 ray-step atomics。

## 11. 画质约束、替换范围与实施顺序

必须分别验证：单层 source-over、四近层/远尾/共面量化误差、RGB 光学与色域、介质重叠、云太阳深度、IBL 时间/空间近似、反射路径、FSR 动态响应。不存在“编译通过所以 AAA”的结论。高 alpha 彩色玻璃、全屏多层透明、云内透明、强局部彩雾、镜面动态云是显式压力用例。

主要改造 owner：Scene/World/View；FrameProgram request/facts/bindings/lowering；material graph 输出选择与 render lease；shared geometry decode/最终透明分桶；VT fragment writer 与 finalize；LocalLightWork receiver 并集；VSM demand；PhysicalEnvironmentRuntime/IBL scoped publication；新 Cloud/Fog optical producers；SSSR segment consumer；unified resolve；FSR3真实 masks。新增 owner 只对应这些真实资源，不新造 Manager/Registry 平台。

原子删除范围：旧 Sky/Aerial/Authored background 的最终输出链、旧 `sky-radiance/aerial-radiance` 成像产品、无消费者的准备/销毁分支和相关表示测试；不删除 Atmosphere LUT/太阳/IBL 数值或当前 temporal/SSSR 内核。原始 shader port notices 保留。

实施为 **M1 环境成像/来源/生命周期 → M2 完整透明 → M3 Weather/Cloud/共享照明 → M4 Fog/体积光 → M5 联合真实场景与性能收口**。M1 先解决现有来源和颜色错误，并给 M2/M3 一个唯一可出图出口；M2 与 M3 的算法工作在 M1 后可独立推进，但推荐先 M2 暴露真实 fragment/VT/receiver 约束，再让 M3 一次闭合 prefix 与透明消费者；M4 复用已经真实存在的 Cloud/Solar/Light/Resolve 契约，避免与云各建一套 Fog。每个模块完成画面与生命周期后集中测，M5 才做完整组合 P50/P95、峰值和优化。详细目标/源码/完成条件见[执行计划](../implementation/transparency-environment-execution-plan.md)。

## 12. 固定来源、拟复用映射与未覆盖项

本节记录本轮**已研究的具体来源和拟实施映射**，因用户限定只产出两份正式文档，本轮不改[既有 renderer 来源账本](../porting/renderer.md)。各模块实施时将实际函数映射/notice/差异同步到该账本；source audit + 独立 CPU/WGSL oracle + 真实 production 消费齐备后才可写 adopted。研究原件可重取，`.local` 下载不作为 authority。

| 来源、固定 revision、license | 本轮读取的阶段→拟本地 owner/consumer | 保留/适配/不覆盖 |
| --- | --- | --- |
| [DiligentSamples](https://github.com/DiligentGraphics/DiligentSamples/tree/41fdf49f7a11a2424794f47ae16281a3fef377b7)，`41fdf49f7a11a2424794f47ae16281a3fef377b7`，[Apache-2.0](https://github.com/DiligentGraphics/DiligentSamples/blob/41fdf49f7a11a2424794f47ae16281a3fef377b7/License.txt) | `Tutorials/Tutorial29_OIT/assets/weighted_blend.psh/weighted_resolve.psh`、`src/Tutorial29_OIT.cpp::BS_WeightedBlend/BS_WeightedResolve`→M2附件/resolve局部源码移植；`update_oit_layers.psh/oit.fxh/layered_oit_blend.psh/attenuate_background.psh`→§5四近层Adapted profile | M2 Adapted scoped port：保累积与reveal乘积、只读depth、clear与resolve等价关系；其weight/ComputeLighting不是donor，改用下一行数学来源和本地native lighting。Reveal从输出alpha+one-minus-src-alpha改成输出R+one-minus-src为明确等价适配；FP32/compute resolve为Adapt。不称完整Tutorial或其weight profile移植 |
| [McGuire/Bavoil JCGT 2(2), 2013](https://jcgt.org/published/0002/02/09/)的[修订PDF](https://jcgt.org/published/0002/02/09/paper.pdf)，2014-05-23勘误版，SHA256 `3472477725e1f84e604f0c91e53c03e20b7158a07576aa26f38668189f858c32` | §3.4式(6)/(9)、Listing 3→M2权重/累积/reveal/resolve的数学权威 | M2 mathematical implementation；论文文档CC BY-ND 3.0，不把文档许可冒称源码许可，不复制改写论文正文/代码listing；具体glue代码来自Apache-2.0 Diligent，权重按具名公式表达。保2014修正的alpha乘法，不用错误首版的加法；米制profile与1/3000归一化见§5 |
| [作者2015实现说明](https://casual-effects.blogspot.com/2015/03/implemented-weighted-blended-order.html)，2026-11-07读取 | `writePixel`、composite和FP16失败说明→M2来源比较 | Reference only：正文推荐式与示例代码本就使用不同常数；本方案均未选为最终weight，不混拼两者。借其数值失败经验，不复制无独立许可确认的代码、overflow变灰补丁或KHR transmission语义 |
| [Takram three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)，`b012ad06d858fc035d88aacfd73f092f93c994e4`，[MIT](https://github.com/takram-design-engineering/three-geospatial/blob/b012ad06d858fc035d88aacfd73f092f93c994e4/LICENSE) | `packages/clouds/src/shaders/clouds.glsl::sampleWeather/sampleMedia/getLayerDensity`，`clouds.frag::phaseFunction/marchOpticalDepth/approximateMultipleScattering/approximateRadianceFromGround/marchClouds`，`CloudsMaterial.ts/qualityPresets.ts`→M3 density/lighting kernels→View cloud、IBL、SSSR segment、prefix miss | 拟忠实移植具名 density/lighting 子内核；保 shape/detail/profile、phase8octave、sun2/ground3、powder 和解析单步积分。compute 显式 LOD 替 GLSL implicit derivatives；Y-up scene field 替 globe UV；修零 density 归一化无效值；不照搬其 banding 跳步和最大步数截尾。整体系统为 Adapt，不能称完整 CloudsEffect/high preset 移植 |
| 同 Takram revision / MIT，附源码内第三方许可 | `cloudShape.frag/cloudShapeDetail.frag/tileableNoise.glsl`、`perlin.glsl`、`localWeather.frag`→World procedural field/noise | noise 源内含 Sébastien Hillaire MIT、GLM MIT 选择，原 notice 全留；procedural 与 authored 走同字段。薄云 profile/映射为显式本地集成，不虚称 donor 全地球天气 |
| 同 Takram revision / MIT | `shadow.frag::marchClouds/getRayNearFar/cascade`，`structuredSampling.glsl`，`clouds.frag::readShadowOpticalDepth/sampleShadowOpticalDepth*`，`CascadedShadowMaps.ts`→M3 BSM→所有 solar consumers | 实际M3保density/local offset/filter/cascade，front/mean/tau/tail改为分层8tau节点（见§6.3）；使用当前快照稳定采样，不启用 donor shadow temporal-jitter/resolve 分支；不宣称覆盖 `ShadowResolveMaterial` 的 temporal profile。核读发现 `insideLayerIntervals` 与实际“gap intervals”命名相反，按 `CloudLayers.ts` 的真实 gap 数据核对，不按函数名改语义 |
| 同 Takram revision / MIT | `cloudsResolve.frag/varianceClipping.glsl`、`CloudsPass.ts/ShadowPass.ts`→M3 effect-local reconstruction | Adapted scoped port：移植具名variance clip/基础reprojection内核，替换Bayer4×4采样为每帧half-grid current与spatial reconstruction，补wind/depth/snapshot rejection；明列替换输入和时域差异，不能凭“效果局部history”自行发明整套temporal。无法直接复用的confidence glue为Local；MJP Catmull-Rom未选入热路径，不额外复制 |
| [Godot 4.5-stable](https://github.com/godotengine/godot/tree/876b290332ec6f2e6d173d08162a02aa7e6ca46d)，`876b290332ec6f2e6d173d08162a02aa7e6ca46d`，[MIT](https://github.com/godotengine/godot/blob/876b290332ec6f2e6d173d08162a02aa7e6ca46d/LICENSE.txt) | `servers/rendering/renderer_rd/shaders/environment/volumetric_fog_process.glsl::MODE_DENSITY/MODE_FOG`，`volumetric_fog.glsl`→M4 coefficients/integration/prefix | 拟移植解析 cell 积分；参考 local injection/reprojection，RGB sigma、斜射线长度、native lights、WebGPU buffers 为 Adapt。拒绝直接带入 RD/Vulkan/cluster/atomics 的宿主框架，不复制 Godot 全部 GI/SDFGI 分支 |
| [Frostbite 2016 PBS](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf) §5.6.3/5.9.1 | energy-conserving integration/云与 aerial 的限制→M3/M4 optical review | 论文 Reference；沿用上面开源 kernels，不能以论文代替具体源码 provenance。prefix 物化、联合等效系数为本地设计 |
| [WebGPU living spec](https://gpuweb.github.io/gpuweb/)（2026-11-07读取，非浏览器支持保证） | color formats/blendable、resource usage scope、color-attachment byte算法、limits→M1/M2 admission | FP32 blend为显式feature；三个target32 B/sample，无float32-filterable需求。核读原始表确认r16float的format-tier条件只涉及storage，不涉及基础render/blend；本方案改R32是精度决策。不假设mesh shader/bindless/multi-draw-indirect/全局barrier；OIT后续要采样，不能套render-pass-local transient-attachment |
| [AMD FSR integration guide](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/)；本地已移植 SDK1.1.4 的 `Fsr3*Pass` | motion/depth/reactive/T&C；本地 `Fsr3PrepareReactivityPass`/`Fsr3UpscalerRuntime`→M1/M2/M3/M4 | 直接复用既有算法内核与其原固定来源，不新增 SDK migration；文档是语义核对，不因网页更新覆盖本地已选 profile |

本地原创部分包括receiver域合并、native fragment数据绑定、sparse deep-prefix budget/page mapping、LUT等效系数融合、一次最终resolve、World scoped publication和事务接线。它们没有一份许可适配且ABI/语义匹配的完整donor可直接搬入，缺口与拒绝理由见上表及§7；成熟子内核仍优先移植。允许按§1记录并验证性能化简，改变部分明确标Adapted profile。所有未验证风险均由执行计划对应模块闭合，不能提前提高adoption或性能结论。


## 13. M1 落地约束与公开调用

M1使用 `scene.physical_environment.source`（`physical | authored | none`，默认physical）作为唯一背景/IBL选择；`setSource()`与赋值同义并递增revision。authored必须先提供`scene.lights.environment`，不再凭纹理是否存在暗中覆盖physical。`solarEnabled`与`aerialPerspectiveEnabled`独立；选择authored/none不会隐式关太阳/空气。`timeSeconds`是应用绝对时间，render/abort/retry不推进，snapshot冻结source/time/solar/vector事实；M1没有天气时间消费者。

`PhysicalEnvironmentRuntime.record`只stage一批World参数/LUT；每个受光View用`selectView`取得具名不可变IBL产品。cloud scope最多4个不同精确capture anchor/snapshot scope在同batch借用，创建候选前拒绝超过容量；clear-sky只对100 m水平/5 m垂直stable anchor量化，不按first View共享。无受光消费者的empty/unlit场景不生产IBL，只求可见sky。已有4-entry缓存仍可持有旧scope，pending与retiring另计，不能宣称总容量只有4条。

无几何World不伪造GPU RenderWorld。`ZeroGeometryEnvironment`仅是现有FrameGraph recipe对零几何的specialization：clear opaque/depth→同EnvironmentResolve→同sky Seed/classification→FSR/bypass→Radiometry/Bloom/Present。图缓存与每Viewhistory使用late binding，shader/资源owner与正常Scene共用；不是第二套环境算法。普通几何仍由FrameProgram声明唯一`environment-resolved-hdr`产品。两个入口共享同一Resolve数学和最终消费者，零几何无需固定Earth IBL。

太阳盘从fragment迁到compute后，不能调用`fwidth`。M1从同2×2quad的相邻pixel重建chord差分，保持既有SunNode向内smoothstep边缘与角半径；只在太阳盘角域求邻居方向。已有真实GPU逐pixel独立太阳oracle保留原容差通过，具体结果见执行记录。


## 13. M2 实装闭包与成本约束（2026-11-07）

实际owner为`NativeTransparency`，shader由`nativeVisibilityShader`的有限forward profile复用vertex pulling、Product decode、镜像winding与硬件CXY，`nativeSurfaceShadingWgsl`同时生成opaque/transparent完整PBR数学。没有复制Opaque compute主函数、dense SurfaceRecord、屏幕GI/AO或SSSR receiver。`hasOpaqueLit`决定AO/SSSR/GI screen需求，`hasLit`保留透明local/solar/IBL需求。

`NativeRasterWorkPartitions(transparent=true)`仅在最终recovery之后执行begin/count/prefix/scatter。raw queue身份保持，材质slot映射到透明独立directory中的constant base和route；BLEND不占opaque execution bin，混合一opaque+一BLEND仍保持opaque dense profile。0 route不分配OIT/分流资源；有BLEND但当前View为空仍清理layer buffer和三个附件，并执行有界route命令，不误称zero-cost culling。

共享LocalLightWork在opaque occupancy之后、count之前增加actual-count header prepare与透明meshlet bounds union。直接读现有ordinary/Product source AABB，无新全屏或meshlet bounds buffer；非uniform/shear使用保守半径，近裁面交叉放宽到全屏。VSM同样在allocation前读source AABB，按世界距离区间覆盖所有可能clip及相邻transition级，并扩filter footprint；保留原coarse/admission/sampling。二者各增加一header dispatch和一actual-work dispatch；不按capacity扫空lanes，不再建light list或shadow材质prepass。

| 资源/执行 | 无BLEND | 有BLEND的必要新增与最坏来源 |
| --- | --- | --- |
| OIT附件 | 不分配/不clear | 44WH B逻辑存储（layer16+Near8+Tail16+Reveal4）；layer完整clear和原子/读取、第二遍MRT blend及Resolve读44WH，实际缓存/压缩量需测 |
| Final masks（有FSR/debug消费者） | 保opaque分类 | RGBA8+R8共5WH B输出；Resolve额外读opaque mask 4WH B；与FinalHDR同dispatch，不另写BaselineHDR |
| 分流 | 无透明目录/partitions | 透明directory 16S B；4W B indices；P=8R≤1024，32P B states/draw+aligned16P uniform；4dispatch、2次O(W)分类与每透明work两次atomic |
| 顶点/fragment | 无 | 每route16个indirect draw，insertion/shading各2个cull PSO；两遍source attributes/material CXY/VT，一次实际灯与太阳/VSM/IBL/physical空气LUT |
| receiver union | 无 | Local/VSM各actual-work2dispatch；source metadata读取，tile/page范围atomic OR/max；高overdraw/大meshlet/近裁面/长光程可放大灯表或VSM页，原DIRECT/coarse上界保持 |
| exact geometry | 原opaque streaming | 含BLEND Product完整group页固定驻留，allocation前验证；active/pending/retiring都由原Geometry owner计账 |

FP32 Reveal保证低alpha不被FP16舍为1；仍有f32累乘误差，1000×0.0001的独立解析coverage为0.09516710644，真实GPU为约0.09518182，绝对误差约1.47e-5。不能称精确source-over：不同深度/颜色/高alpha重叠仍有WBOIT estimator误差；GPU oracle同时输出有序source-over数值与误差。10/100/1000m强色HDR三层压力例出现RGB最大绝对误差约3.49（source HDR红约2.84），这属于实测的显著偏差，不可仅以公式符合便宣称画质合格。原纯WBOIT已被本轮真实关键画质失败否决，§5四近层Adapted profile取代它；M5复杂资产仍需真实验收。最终AAA资产级审美验收和大场景长序列/跨GPU资格未由这些小输入取得。

M2不分配cloud/fog/cache/prefix，也未改M3算法。已选M3应直接扩展此forward transport与唯一Resolve；不得恢复旧环境pass或另造透明renderer。详细验证、失败与实施边界只读[执行计划M2](../implementation/transparency-environment-execution-plan.md#2026-11-07--m2-实施结果)。

## 13. M3实际产品与边界（2026-11-08）

```mermaid
flowchart TD
  S[Scene weather/time immutable batch snapshot] --> W[World CloudResources: donor noise / field]
  W --> C[Current solar knots per View scope]
  W --> Q[10Hz lighting snapshot solar knots]
  Q --> I[128² whole sky capture → diffuse / mip / GGX]
  C --> O[Native opaque and forward direct × VSM]
  I --> O
  C --> V[Half-grid current cloud + air integration]
  D[Final GPU MeshletWork bounds + far receiver] --> V
  Z[Opaque depth / actual endpoint] --> V
  V --> P[32 checkpoint complete pages / explicit miss]
  V --> H[View variance history; demand hit/miss use current]
  P --> T[Native transparent at its own depth]
  C --> R[SSSR receiver→hit segment]
  I --> R
  O --> R
  H --> E[Unique Environment Resolve]
  P --> E
  T --> E
  R --> E
  E --> F[FinalHDR + masks → FSR / Post]
```

`PhysicalWeatherInput`提供3层、coverage/wind/absolute time、RGBA authored field及prefix预算，CPU输入不持GPU资源。运行时noise固定来源见来源账本；普通mip在load阶段生成，不随风重建。`CloudResources`最多8个batch scopes（4current+4lighting），active/pending/retiring分别持有，旧scope等fence退休，超过在途容量显式拒绝。`CloudView`每View拥有current L/T、4张history纹理、page table、完整ray页；resize与budget变化退休旧产品。所有工作在既有command内提交，abort不切history/IBL tick/捕获锚点。

半率图同时保存opaque终点，Resolve深度一致时复用，深度边界不匹配时完整query；背景与透明demand区域必须使用本帧光学，不混旧history。prefix满页使用专门miss sentinel并禁用该ray的history；漏页不丢层或截尾。完整query仍贵：这是有容量上界的缓存，并非任意整屏N层透明的性能保证。半率nearest重建、32深度点、太阳图有限节点、clear-air LUT等效系数、10Hz视点保持均是显式近似；长时域/银边/复杂资产/跨GPU资格与M5总体性能尚未完成。M3的已测输入及未覆盖项读执行记录，不能把本节当作全部完成条件自动通过。

当前View基础光学容量为48Pc（current16Pc+history32Pc）+4(Pc+1)+prefix；1080p约23.73MiB光学+1.98MiB页表+默认16MiB prefix，另camera/参数及在途资源。一个current与一个lighting太阳scope约18MiB；四View不同scope约72MiB，不含retiring/IBL/noise。IBL每generation source+filtered约349,520B，diffuse8,192B，DFG device32,768B。OS实际驻留不可由这些逻辑字节推断。

## 14. M3性能最终修订：减少积分工作与重复环境生产（2026-11-08）

### 14.1 评审裁决与真实基线

用户提供的《weather-transparency性能专项审查》与当前`bac2e4f9`生产源码的主判断一致：不是Geometry/VSM/透明主导，而是Cloud View、Solar、IBL及其全率消费者。其毫秒来自同一份[示例记录](../performance/weather-transparency-demo-history-2026-11-08.md)，不是独立复测。本文再次从逐帧JSON复算；没有新增GPU测量，以下预测不能写成已实现收益。

1080p、renderScale1、NVIDIA Turing、Chrome156、天气播放、90个实际提交帧：完整command均值68.03998ms，P50 70.98778ms、P95 74.18669ms，宿主14.67次提交/秒。关闭计时另一窗口14.84次/秒，CPU成功render P50 3.525ms。窗口串行、未锁GPU频率，天气相位变化；适合定位，不具正式同条件速度对比资格。

| 不重叠计时分组 | 全90帧均值ms | 实际解释 |
| --- | ---: | --- |
| Cloud integration/reset | 26.52703 | 全half-grid dispatch；包括不穿云及提前终止，不是每ray都500步 |
| Cloud demand + temporal | 0.48396 | 现有调度/滤波税，不含未来稀疏调度新增税 |
| Solar所有scope | 5.39015 | current与lighting合计；不能当成单scope成本 |
| IBL所有帧摊销 | 7.10077 | 62/90帧更新；更新条件均值10.30757ms |
| Native Surface | 10.77093 | 含云太阳查询，未细分PBR/重建/查询占比 |
| SSSR / FSR整链 | 4.59463 / 4.78790 | FSR代表帧6.17ms不能替代均值 |
| Transparency / Resolve | 1.18812 / 1.21893 | 当前示例低于主云成本，不能外推整屏N层 |
| 其余已计时及未覆盖 | 5.97756 | 含几何/VSM/seed/present；未覆盖部分1.80392ms |

外部评审的低频计算方向采纳；不采纳直接新增3D光照缓存、散射拟合LUT、独立原生TAA作为本轮必做。它们缺少采样占比、生产成本与break-even，且地面遮蔽、银边与原生AA能力不能无依据删减。相函数常量提取与散射LUT不是同一优化；前者可保持公式，后者会引入插值误差和纹理依赖。clear-sky stable anchor只消除相机浮点微移和亚格移动重建；cloud/weather动态输入仍需更新。IBL分帧只削峰；不减少总工作时，不计平均提速。

### 14.2 最终选择与GPU数据流

选定一条生产方案：**原Takram密度与光照模型 + 光线内分段空气/辐照复用 + 像素足迹采样 + 四相位当前积分与显式补算 + 分层太阳节点/地面总厚度 + current太阳快照供分帧IBL捕获 + 原子发布**。复用World/View、现有FrameProgram和唯一Resolve，不增加通用缓存框架；Surfel GI可关闭。

```mermaid
flowchart TD
  W[World weather / exact current time] --> S[Stable sun-space scoped knots + total tau]
  S --> N[Native Surface / Forward solar queries]
  S --> K[Cloud optical kernel: per-ray constants / coarse air anchors]
  Z[Current depth / camera / cloud history] --> C[Reproject validity and four-phase classification]
  D[Existing GPU transparent bounds demand] --> C
  C --> Q[Deduplicated current ray queue + GPU indirect args]
  Q --> K
  K --> P[Current demanded prefix + current optical samples]
  P --> T[Reconstruct unexposed L/T and validate confidence]
  T --> B[Rejected uncomputed rays: compact and complete once]
  B --> K2[Same optical kernel repair]
  K2 --> R[Final View optical product]
  T --> R
  P --> F[Transparent depth query / complete miss]
  S --> I[Retain same actual-time solar snapshot for pending IBL]
  I --> CAP[Footprint-aware tiled capture / frozen generation]
  CAP --> FIL[Existing diffuse / mip / GGX stages over submissions]
  FIL --> PUB[Publish only complete IBL generation]
  PUB --> N
  PUB --> SSR[Existing SSSR / own reflection segment kernel]
  K --> SSR
  R --> E[Unique Environment Resolve + final temporal facts]
  F --> E
  N --> SSR
  SSR --> E
  E --> OUT[Existing FSR / Post]
```

图中repair是有界的一轮补算，不是反复收敛循环；首次分类可判定失效的ray直接入队。Resolve没有新背景HDR中间图。宏观producer/consumer/lifetime仍归FrameGraph，光线内部采样调度归Cloud owner。

### 14.3 光学内核：保模型，分离高低频工作

1. `cloud_integrate_span/cloud_source/cloud_multiple`沿ray提取`dot(view,sun)`及8阶dual-HG系数，不删除任何octave；每步仍求依赖tau的Beer项。8个标量常量可能增加寄存器压力，需看真实GPU结果，不为减少`pow`宣称等比例提速。
2. 从`atmosphere_to_point`提取端点状态，在相邻步carry；保ground分支、Mie fade、clamp和颜色基。N步的散射3D读取由约8N降至4(N+1)，透射率端点采样同样复用；这只代表查询数量，不代表总内核减半。浮点重排必须独立核对。
3. 最终采用**光线内200m宏区间起始profile**复用空气等效sigma/source及sun/sky辐照，云密度仍按自己的主步采样；在云层边界、prefix checkpoint、真实终点处拆段。宏区间端点求同源LUT传输，再与云sigma/source联合Beer积分；不把云和空气事后简单叠色，不缓存跨ray的directional source。低太阳、地平线和长斜路径需数值/画质集中核对；200m是实施起点，结果不合格时在本模块调整间距，不能暗中替换成一次全云段aerial叠加。空密度段连续合并为空气区间，不能省略空气。
4. 采用既有Takram `marchClouds`的透视步长与footprint LOD组织；保50m近处起点、500/200km已声明完整路径边界。不得沿用达到循环预算后遗漏尾段的语义；先分配完整区间采样，再按footprint放大步长，薄层/层边界需有样本。当前prefix按32区间各自最多15步，与direct采样不同；改为同一个有状态积分器在checkpoint发布，避免32次重启端点、phase和采样序列。
5. 保shape/detail、sun2/ground3、8octave、powder及所有三层重叠。仅消光consumer用等价的density-only输出，太阳每层积分可直接求对应层消光，避免先求全部weight再乘回；不以跨层不重叠为前提。空区跳跃只使用可证明保守的support，当前不新增稀疏密度层级，也不复制donor已知banding跳步。

空气宏区间与footprint采样为`Adapted profile`；端点carry/phase提取为同公式消重；地面二次遮蔽不能被低频环境缓存替代。源码调用和实际编译指令可能不同，DCE/CSE后的收益要实测。

### 14.4 四相位调度与透明闭包

半宽半高输出网格保留，每帧每2×2位置选一相位，另将失效/新显露/需本帧prefix的ray合并入同一队列。计数和indirect在GPU完成，不读回决定本帧工作；队列容量为Pc，去重后每ray最多一个任务，容量失败必须完整处理，不截断。

先重投影旧的代表云深度与置信度，结合当前opaque终点、相机/风、revision、age作分类；代表深度来自实际积分贡献，不再用首个云层区间中点替代云前沿。不能在尚未计算当前L/T前假称已做当前颜色拒绝；第一轮只能做几何/历史资格判定。后续用真实当前phase样本作几何引导空间重建、moment/variance clip，对缺乏支持的非计算像素生成一次repair。旧3×3全current邻域协议删除，不能读取未写像素。reset/cut/time reversal/resize/weather突变当帧完整计算；连续快速运动允许退化为完整当前工作，以成本增长保画质。

透明需求按完整当前光学处理：CloudDemand保守bounds先转实际云交点/深度需求，不因bounds覆盖但没有云交叉而全量强制更新。页命中与溢出需求都禁旧history；同一ray的背景与prefix来自同一积分状态。页仍32×16B、默认16MiB，不靠放大atlas掩盖问题。无页完整direct query、SSSR反射路径都复用新内核；相机history不能用于不同方向反射。Resolve因opaque深度不匹配的完整query需要计数，不能假定这些query随四相位一起减少。

最终光学纹理以command-local明确角色绑定给Resolve，不再将两张history输出复制回current。保未曝光Rec.709 L/T、View独立、提交后才切history；abort/retry不推进phase/age/publication。

### 14.5 太阳与IBL：同一快照，不重复生产

太阳仍保3cascade×256²、每层8深度节点、每层16密度样本。另由同一producer将三层末tau相加，写入**单张256²×3层R32F总厚度图**（0.75MiB/scope），地面4tap手动双线性只需4次标量load，替代24次RGBA节点load；cascade transition仍双查询。仅在沿太阳路径已通过全部有效云层的几何条件成立时用总厚度路径，云内与低太阳特殊交点仍完整节点。不能只用平面世界y比较代替球面资格。实际少读多少DRAM由cache决定，不把指令字节当显存带宽实测。

`cloud_filtered_shadow`把uv、球面交点和各层node定位提到tap外。每cascade太阳空间anchor按自身texel对齐，近级联16km/256=62.5m，另外两级312.5m/1562.5m；保覆盖guard和超域完整策略，不把超域clamp当有效采样。太阳方向/field/time仍为真实依赖，风动不能靠anchor获得静态复用。多cascade独立anchor需要调整参数ABI，仍是一个CloudResources owner。

**删除第二个向下取整time的lighting solar生产。** IBL到期启动时直接保留该View本帧已生成的current太阳版本、实际时间和实际捕获点；10Hz仅决定启动资格，不把快照时间强制改成floor(t×10)/10。后续分帧全部冻结该版本，主View继续消费新的current。不同View仅在时间/覆盖/所有依赖真实相同时共享，不强迫全World一个probe。静态天气加稳定anchor可复用；动态单scope每帧最多一张新current场，IBL不再另造同类场。

IBL保128²、8mips、现有Filament diffuse/GGX和device DFG。capture按oct角像素footprint选择同模型采样/LOD，不照抄主相机近处密度步长，不先减少128个GGX样本。mip0已是copy，真正GGX循环约699,008次sample iteration/代，diffuse约262,144次；不能按128²×8×128夸大过滤工作，也不能尚未细分就认定GGX占10ms大头。

调度固定为active完整generation + 每scope至多一个pending generation；capture分tile，全部capture完成后diffuse/source mip/GGX依真实依赖推进。启动间隔至少100ms且pending时不堆积tick，完成后才启动最新输入；突变取消未完成代，创建新代，首次无active时完整初始化。一次提交使用此前完整active，generation最后一阶段提交后才能在后续提交选择新代；同queue顺序保障，资源释放等fence。pending期间不能持续重启导致永不完成。慢风可见滞后为tick等待加构建时间，须报告实际generation age，不能仍声称≤100ms。持续突变或高负载造成超画质允许age时，在当前模块增加该代工作以闭合，不能无限延迟。generation复用现有radiance allocation，不额外常驻新3D光照cache。

### 14.6 Cost Card、盈亏与组合推算

四相位强制当前集合占比q，包含去重后的历史失败、repair、有效透明需求；基础计算比例`r=q+(1-q)/4`。不是全屏ray都等价，最终以步数加权比例校核。q=0/0.1/0.2/0.5/1时，r=.25/.325/.4/.625/1；全失效仍有调度税，不许承诺全场景4倍。

| 选择 | 减少工作 | 新增或保留的税 / 上界 |
| --- | --- | --- |
| endpoint carry + 200m空气宏区间 | 细步空气查询与不变量重算；camera/IBL/SSSR共用 | ray局部状态和寄存器；宏区间插值误差；不增加persistent空气体纹理 |
| 四相位 + repair | 稳定区域积分数量下降 | full-grid分类/重建、一次repair dispatch；紧凑任务/状态最多16Pc bytes≈7.91MiB/1080p，含队列索引、flags/confidence/depth，不再额外复制第二套；indirect/counters另小量 |
| 删除两次half-grid optical copy | 避免约32Pc bytes读写，1080p15.82MiB/frame逻辑流量 | command-local输出binding；不是16ms级主要收益 |
| 总tau图 | 地面24 RGBA load→4 scalar load/查询 | 新0.75MiB/scope，约同量producer store；4View×每View3角色预分配新增9MiB，不含未释放旧epoch |
| current供IBL太阳快照 | 去掉新IBL tick的第二太阳场生产 | 必须保留捕获代的不可变太阳版本，不能覆盖 |
| tiled IBL | 降更新峰值；capture footprint降低实际步骤 | 分帧本身不减少总work；pending age、active旧环境近似 |

Solar steady pool按实际准入角色创建：每View current可写角色至少覆盖在途帧与一个pending IBL保留版本，四角色为单View初始上界；无pending可复用。单scope knots9MiB+tau.75MiB，四View×四角色约156MiB，另旧epoch fence退休；不通过每帧create/destroy逃避记账，不把池容量当所有设备最优。超预算在创建前按总预算拒绝或协商质量/能力，不能覆盖在途版本。精确角色数量在实施按command的并发模型固定，不复制四份每View cache。

总tau的break-even：`groundQueries×(C_nodeQuery−C_totalQuery)>C_extraStore`；0个地面消费者时纯税，图按真实consumer裁剪。稀疏调度break-even：`(1-r)×C_march>新增classification/repair/reconstruct税`；q=1无收益。IBL单次capture节省按实测capture占比算，不能把过滤时间一起乘缩减比例。

组合模型使用同90帧均值：`C=26.52703`、旧demand/temporal `H=.48396`、其余全部工作`B=28.53807`ms。令k为新内核在实际新采样profile下每条积分的成本比（已包含步数变化，禁止再次乘一遍），S为新solar每帧成本，I为每代IBL总成本，A为新增调度/重建税，ΔB为基础着色等其余工作实际减少量。稳定完成10代/秒且GPU饱和时：

`T = (B−ΔB+C×r×k+H+A+S)/(1−0.01×I)`。

分母来自IBL每帧更新比例约`10×T/1000`，而不是固定沿用62/90；若一代耗时或age限制导致达不到10Hz，应使用实际完成频率并报告质量差异，不能偷偷用更少更新换数字。公式是线性近似，不含占用率、cache、热状态和采样相位变化。

| 敏感性情形；非性能预测 | q / k | A / S / I / ΔB（ms） | 解得T（ms） |
| --- | --- | --- | ---: |
| 只改四相位，其余内核不变 | .10 / 1 | 1 / 5.39015 / 10.30757 / 0 | 49.09 |
| 组合假设一 | .20 / .70 | 1 / 2.7 / 5 / 0 | 42.26 |
| 组合假设二 | .10 / .50 | .75 / 1.8 / 3 / 0 | 36.99 |
| 组合二再降低基础成本4ms | .10 / .50 | .75 / 1.8 / 3 / 4 | 32.87 |

这些k、S、I、A是**有意变化的未知量**，不是源码已经证明可达到的范围，更不是承诺从68ms变成33ms。该表说明单做低率仍不够；即使内核/太阳/IBL取得较强收益，30FPS通常还需要Surface等基础工作下降。60FPS的16.67ms甚至低于B，天气专项不可能单独保证原生1080p60。优化后必须重新分组，Surface地面tau收益记在ΔB，不能又从S里扣同一次查询。

### 14.7 实施裁决与验收

三个完整模块依次为 **P1光学内核与太阳查询 → P2当前ray调度/Temporal/prefix/Resolve → P3太阳版本池与分帧IBL共享快照**；P1给两个消费者提供唯一优化内核，P2移除最大逐帧积分数量，P3收拢World生命周期与更新峰值。P2/P3算法独立但按单人顺序做，不能在边界遗留两套owner。每模块开始只补直接需要的低扰动诊断，不建独立profiling项目；完整实现后集中验证。源码范围、完成条件见[执行计划§5.1](../implementation/transparency-environment-execution-plan.md#51-m3性能优化模块待单独授权实施)。

完成P1～P3后仍停M4前，重新评估Surface/SSSR/FSR；本轮不批准引入新原生TAA、替换SSSR或重做OIT。FSR在1:1仍承担时域AA/抖动重建，不能作为纯无用pass删除。需要60FPS时后续基于新成本决定同owner原生优化及基础着色模块，不能用关效果或70%scale冒充原生达标。

来源继续固定Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` MIT：`clouds.frag::marchClouds/getCloudsSunSkyIrradiance/phaseFunction`、`cloudsResolve.frag::temporalUpscale`、`varianceClipping.glsl`；保留8octave、sun2/ground3，适配四相位、footprint、200m joint-air和透明当前需求。现有Bruneton空气、Filament过滤直接复用。ray队列、repair、太阳snapshot引用和发布是Local integration，未获新adoption资格。没有选中新的完整云算法或未核许可源码。


### 14.8 P1～P3实际profile与证据（2026-11-08）

P1～P3已实施，具体结果以[执行计划收口](../implementation/transparency-environment-execution-plan.md#2026-11-08--p1p3实施与集中验证结果)为准，前文敏感性表仍只是规划假设。实际空气macro起点200m，端点carry；macro/checkpoint拆步使500是名义预算而非严格子步上限，保守约1000子步加有限checkpoint边界，不漏200km admitted尾段。prefix保持LOD0查询精度，不采用低屏幕尺寸的camera footprint；同积分state在checkpoint限定macro边界。没有实现跨ray光照cache或空区层级。

四相位实际附一次repair、两张R8Uint age（≤3次沿用），1m/frame位移或方向余弦≤.99999当帧完整；受透明需求的负代表深度标记防止下一帧误用prefix历史。额外调度约14Pc而非16Pc上界。512×384对照中稳定段实际约41%ray，fast motion/切换/真实透明需求可100%，小尺寸或边缘多时高补算是明确成本。

太阳固定world light plane、各cascade texel-snapped anchor；总tau固定binding31，全部直接consumer同selection。单scope9.75MiB加368B参数；16角色总pool上界（4View准入），fence退休另依实际epoch，无每帧无限新建。IBL current太阳冻结代按4tile+diffuse/mips+GGX推进，pending不积累tick，启动最短100ms而实际完成受帧率约束；最终示例约4.14Hz，不再声称10Hz完整发布或≤100ms滞后。age>250ms同帧补完剩余stage；首代/不相容突变完整初始化；取消/离开View释放引用。

最终示例播放GPU均值40.12ms、P95 41.77ms、24.86提交FPS；关闭诊断25.11。旧68.04ms窗口和本轮没有固定天气相位/热状态且更新profile不同，只作定位，非正式同质量收益资格，原生30/60均未承诺达到。后续瓶颈已转向Surface9.53、Cloud8.59及SSSR4.59/FSR4.83ms；M4不自动开始。

## 15. 准确诊断后的最终优化方案：联合积分器与时域重建（2026-11-08）

### 15.1 决策、源码基线与问题纠正

本节基于`b6bc54c2`的生产源码和[修复后诊断报告](../performance/weather-transparency-diagnostics-2026-11-08.md)，替代§14对后续优化的判断。本节随后已获用户连续实施Q1/Q2授权；当前生产实现与集中验证见执行计划§5.2收口。以下初始参数由本节末实际profile修订覆盖；不提升跨设备/完整AAA/正式净提速资格，不进入M4。

最终组合是：**密度优先的联合介质积分 + 零密度连续区间合并 + 与密度步独立的自适应空气宏区间 + 相位感知当前邻域/variance clipping + 仅针对真实失效的一轮repair**。保持现有World/View、FrameProgram、同encoder、32节点prefix、完整miss、Solar与IBL owner。无需新空气volume、全局光照cache、通用Temporal框架或第二套渲染路径。

| 源码事实 | 为什么慢/为什么要改 | 裁决 |
| --- | --- | --- |
| `clouds.ts::cloud_advance`先`cloud_update_air`，再采`cloud_media` | 空云格也先付空气散射LUT、sun/sky开销；天空约872万air更新，而非空source约213万 | 密度先行，严格零云消光的连续格只做一段既有空气传输；不能将微小非零sigma当零 |
| `ds=min(nominal,high-distance,air_end-distance)`；air宏区间通常200m | 名义透视步长到1000m，却被空气边界截断；边界还改变density/source采样位置与数量 | 密度采样格与空气子段独立。空气拆段复用当前格的density/source，不重新采云；独立记录两种步数 |
| carry命中仍至少7条sampler指令/air更新 | 天空至少约6104万sampler指令调用，另含起点miss；carry消重远不够 | 非空区域沿ray共享更长、误差检查后的空气状态；保Bruneton完整RGB/高阶散射，不用单次aerial替代 |
| `CloudView::reconstruct`因T/L邻域范围大直接repair | 越复杂的云边越贵；天空repair21.449ms，超过initial14.144ms | 高方差用于约束历史，不能单独当成重走整条光线的理由 |
| sparse half-grid当前3×3只读本相位/强制当前像素，还要求代表深度接近 | 当前支持稀疏，不是成熟donor所用稠密low-res邻域；展示/天空各约2万无支持repair | 在实际相位采样格上收集完整邻域，区分opaque遮挡与云深度变化，不把云边当不透明深度边 |
| 每帧位移≥1m或方向余弦≤.99999就完整当前 | 普通导航也可能失去全部四相位收益，且阈值不随距离/屏幕运动变化 | 保显式cut/不相容revision完整刷新；正常移动按重投影、端点、有效支持和年龄逐像素处理 |
| Solar/IBL静止窗口均0；默认风动IBL仅1.636ms摊销 | 无法解释天空43.812ms，继续主攻IBL不可能大幅救帧 | 本轮不再改其质量/更新频率；共享积分器自然覆盖IBL capture，不把过滤时间一起打折 |

`6104万`是源代码sampler调用模型，不是DRAM事务或硬件瓶颈结论。现有证据定位到算法工作；寄存器、纹理吞吐、ALU和外部抢占的占比仍需硬件profiler。提高球精度、prefix溢出和IBL都不是本例已证实的主要根因：meshlet约2千、prefix需求/分配为0、Resolve directCloud为0。

### 15.2 成熟实现研究与选择理由

本轮读取固定revision的实际shader、分支和许可，并读取Frostbite论文§5.6.3/5.9.1及Salvi的variance clipping原始说明。具体映射见[来源账本](../porting/renderer.md#cloud-optimization-20261108)。

| 来源 | 实际机制与适用边界 | 本方案采用/拒绝 |
| --- | --- | --- |
| Takram `b012ad06d858fc035d88aacfd73f092f93c994e4`，MIT，`clouds.frag::marchClouds/getCloudsSunSkyIrradiance` | 云密度/光照、透视步长；非accurate sun/sky分支在层高端点插值；最终代表深度aerial | 继续复用现有density/sun2/ground3/phase8；借鉴平滑量分频，不直接采用全层两端辐照或代表深度aerial |
| 同revision，`cloudsResolve.frag::temporalUpscale`、`varianceClipping.glsl` | 稠密low-res当前邻域→一二阶moment→mean±gamma·std→AABB ray clip；非当前相位使用受约束history，没有全光程repair | 拟移植具名moment/clip内核；适配四相位、RGB L/T、真实遮挡与当前prefix。不是原16帧Bayer完整移植 |
| WickedEngine `754848e403986314cf49a038793ae9b62aebb74a`，MIT，`volumetricCloud_renderCS.hlsl::RenderClouds`与`volumetricCloud_reprojectCS.hlsl::main` | 四相位、current/history、opaque终点校验、邻域moment/clamp；也用代表深度空气，disocclusion可退cloudmap | 参考四相位数据组织和失败处理；不移植bindless/cloudmap替代当前结果、标量云T、硬距离截尾或全部宿主框架 |
| Hillaire `UnrealEngineSkyAtmosphere` `183ead5bdacc701b3b626347a680a2f3cd3d4fbd`，MIT，`RenderSkyCommon.hlsl::sampleMediumRGB`、`RenderSkyRayMarching.hlsl::IntegrateScatteredLuminance` | 物理局部sigma/source与解析积分；另一套多散射LUT/近似和camera volume | 验证分离系数与联合Beer的组织依据；不更换现有Bruneton高阶散射成另一种模型，不复制camera volume |
| [Frostbite 2016](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf) §5.6.3/5.9.1；[Salvi GDC2016](https://developer.download.nvidia.com/gameworks/events/GDC2016/msalvi_temporal_supersampling.pdf) | 解析step；单深度aerial节省及近似；variance clipping的抗ghosting与细特征闪烁限制 | 论文Reference。使用已有许可内核；不把论文名称当作本地完整算法移植证明 |

**不选择单一代表深度aerial**：它对独立背景云很省，但我们还要回答云前/云内/云后透明任意z、RGB空气与重叠层、SSSR真实反射段。一次后叠不能给出同一条可组合`L(z),T(z)`；按consumer各写近似会制造多套光学。保留联合系数积分的额外成本，以空区合并、低频状态复用和减少repair解决实际工作。该裁决不表示成熟实现错误，而是消费者语义不同。

**不选择本轮增加3D光照/密度层级cache**：构建、更新、wind/多View、低太阳、范围外与任意反射查询的成本尚无break-even；当前已有明确可删除的重复工作。保守空区层级有潜力，但不是最终组合里的另一条候选实现。也不把Takram的非保守大跳步、低质量preset、删ground或减8阶散射作为隐藏收益。

### 15.3 共享联合积分器：最终数值与调度组织

仍输出未曝光Rec.709的`CloudOptics={L_RGB,T_RGB}`：

`sigma = sigma_air_RGB + sigma_cloud`，`q = q_air_RGB + q_cloud_RGB`；

`Tstep=exp(-sigma·ds)`，`Lstep=q·(1-Tstep)/sigma`，零sigma用连续极限；前到后组合`L+=Tprefix·Lstep`、`Tprefix*=Tstep`。

#### A. 密度采样与空气拆段脱钩

1. 保50m近处起点、透视增长、1000m名义上限、200km admitted边界和T全通道≤.001早停。所有真实shell交点（包括被旧interval合并隐藏的薄层/重叠层边界）、opaque终点和prefix发布深度仍是显式边界，不跨边界漏薄云。每段短于名义步长仍有样本；不能只检查合并区间中点。
2. 每个density cell只在自己的中点按既有footprint/LOD求一次media；非零格再按现有sun2/ground3/phase8/powder求cloud source。空气macro边界穿过该格时，分段积分相同格值，不额外重采density或secondary。prefix checkpoint也只发布/积分partial cell，不能重启整个采样序列。
3. 取消`air_end`作为density格生成条件；保其作为光学积分子段边界。因此减少的不是覆盖范围，而是旧空气边界人为增加的density/source位置。相较旧200m中点序列，云采样位置会变，属于明确`Adapted sampling profile`，必须与独立高步数reference核对薄层、银边、条带和风动。
4. 远处density格的允许长度同时受实际层段宽度和屏幕footprint约束；不能因为1000m上限而把350m薄层丢成零样本。先按真实层边界分段，再以名义步长覆盖完整路径；需要更细以通过画质时在同一profile内调整，不能用多套生产旧/新开关。

#### B. 严格零密度连续格合并

先求media。只有`extinction==0`且cloud source为零，才把该格加入pending clear span；遇非零格、prefix checkpoint、终点或需要输出时，将整段用现有`cloud_air(start,end)`一次合成。sky尾部仍走`atmosphere_sky_transport`，不丢大气顶/ground分支。不得用`extinction<=1e-5`作零判断：当前source阈值与透射消光不同，微小sigma仍必须累计T。

合并是在既定piecewise density采样模型下删除重复空气工作，不证明连续真实云在这些格之间一定为空；不能据此跳过后续density测试。只合并空气求值，不做未经保守证明的空间跳跃。cloud source恰为零但sigma非零仍走联合积分。既有LUT段里的clamp、Mie fade和浮点差会使多小段组合与一次长段略有不同，不能宣称逐bit等价，必须独立核对。最差零/非零交替可能不省甚至多付端点税，必须计数验证。

#### C. 非空区域自适应空气macro

保Bruneton端点散射、higher-order、Mie fade、RGB透射率、sun horizon与irradiance数学。将原固定200m起始macro改为**沿ray局部、无需持久纹理的误差检查macro**：

* 初始最大候选1600m；按球面高度变化≤100m、shell/ground/大气边界和太阳有限盘horizon过渡进一步切分；最小100m，真实短段可更小。数值是待验证的单一生产profile起点，不是已证明画质或提速。
* 对候选起点/中点/终点计算同源空气段，比较两半等效`RGB sigma/q`及sun/sky变化。**不能仅比较整段L/T与两半合成**：LUT端点差近似会望远镜相消，这种测试无法检出内部source变化。用两半source差×段长、光学厚度差和太阳过渡检查决定二分；端点状态留在ray局部，复用被二分的端点。
* 初始细化准则：两半sigma/q/sun/sky相对变化超过5%就细化，接近零时使用绝对光学预算（该候选T差.002、未曝光L差.00025）避免除零。它们是细化策略参数，不是最终画质容差；100m为固定叶尺度，仍高变化则记录未收敛叶并完整积分，不能谎称局部误差已保证。若代表数值/画质不通过，在模块内统一收紧叶尺度/准则。有限1600→100m层级用有界局部状态，无WGSL递归/动态分配；真实边界可产生不足100m短段，不漏尾。
* macro接受后使用其等效sigma/source；sun/sky按通过检查的局部状态插值，cloud source在density位置求值。跨macro分段继续同一个density cell。低太阳或强空气变化时可退到接近旧甚至更细的工作量，保画质；不承诺所有光线都获得8倍宏间距。
* 空气端点、相函数和sun/sky求值分开计数，避免把“去掉7次中的某些读取”当作air update次数同比。被拒候选的端点与检查工作也计费。长macro增加局部状态/寄存器和分歧，必须测实际GPU，不假定ALU免费。

这是现有Bruneton段数学的**Local/Adapted联合求积**，没有完全匹配任意prefix/反射消费者的现成donor。成熟代码支持解析积分与低高频分离；不能声称1600m自适应策略来自某个上游。若联合介质oracle表明该策略在强云密度变化下误差过大，收紧本策略，不用单深度后叠作为临时fallback。

#### D. 所有直接消费者一次切换

`CloudView`背景、32checkpoint、`cloud_to_depth`完整miss、`sssr_intersect`自身反射段、`physical_sky_ibl`capture全部生成同一新transport kernel。camera/IBL保原各自footprint；prefix/direct query保LOD0，不给任意透明深度借用模糊相机profile。近/远区采样精度有已声明差异，光学定义、单位和颜色基一致。

prefix始终本帧生成；页满完整direct、不遗漏写域；早停后补写全部剩余节点。clear span在checkpoint正确flush，partial cell不得重复或漏积分。反射不读camera空气macro/history，IBL冻结本代solar/time并在各capture ray局部求空气。无额外FrameGraph产品或独立submit。

### 15.4 四相位重建：消除“高变化即全光程补算”

保half-grid光学输出和2×2四相位，不降全局render scale，不变成16帧更新。每个half-grid 2×2 block有一个当前phase样本；把这些样本视为**稠密逻辑sample lattice**，从相邻3×3个block读取真实phase坐标、L/T、opaque终点和代表深度。可继续用现有scratch纹理存放，直接按phase索引，避免先新增一张全half-grid空间重建图。reset/强制当前和prefix样本由status明确标记；不得读取未写scratch。

1. **classify**只处理当前可知条件：全局cut/首次/resize/time reversal/不相容revision、有效投影、opaque端点、history age、真实透明需求。去掉全局1m/.99999普通移动硬门槛，按有效重投影逐像素判定；越屏/明确显露立即current。保年龄≤3次历史沿用，phase/age只提交后前进。
2. **reproject/gather**使用上一代表深度投影，取得合法history taps；bilinear的四tap分别校验端点/标记/年龄，元数据不能盲目线性插值。云代表深度变化用于confidence和有效运动估计，不再因云前沿不同就拒掉所有云边邻居。opaque前后景是硬分离，不能跨建筑轮廓借云值。
3. **current statistics**收集相位格的真实3×3当前样本，按真实sample位置做空间权重/opaque有效性过滤，生成当前估计及RGB L/T的一二阶moment。所有tap都是同一帧光学值；不同opaque端点不混。比较并统一`ray()`的half-cell中心与`endpoint()`的depth取样坐标语义，先修正采样合同，再评价边缘支持，不能用放宽阈值掩盖坐标不一致。
4. **variance clipping**拟移植Takram具名moment与AABB ray clip，gamma起点1，统计box同时受当前有效min/max限制。L与T各自clip，T保[0,1]；不是把历史每通道简单夹在宽范围就永久接受。非当前相位以受约束history与当前空间估计混合，起点current权重.15，位移/confidence下降时提高current权重；不提高gamma来吞ghosting。当前phase与强制当前样本直接输出当帧积分，不引入额外时间延迟。
5. **repair**只覆盖无合法history且当前空间支持不足、opaque端点/显露冲突无法重建、数值无效等真实缺口。**邻域range宽、history被clip、云代表深度差异本身不触发全ray repair**；有有效当前支持时输出当前空间估计或clip后的历史。cut/首次及明确真实需求仍完整current。repair仍一轮、每ray最多一次积分，不设丢工作配额，不允许待下帧再补洞。
6. **透明/输出合同**不变：真实云交叉需求当帧强制current，prefix和背景同stream；hit/overflow均禁history，SSSR独立方向无camera history。保当前FrameProgram四个write版本、正常与零几何reconstructed角色、final temporal facts/FSR，不能回到修复前的消费顺序。

**明确画质取舍**：旧方案在复杂边缘通过完整ray补算换取局部准确性；新方案更多采用当前邻域与有限历史，会使亚像素薄云/银边变软，可能增加风动残留或采样闪烁。3×3 logical lattice覆盖半率图约数个像素，比旧稀疏3×3更宽，这是实质滤波变化。不得宣称同profile无损。保4相位/年龄上限、gamma1、当前颜色反馈、遮挡硬拒绝和当前prefix，以限制风险；代表场景若出现明显拖尾/漏薄云，就在本模块修正重建和局部current判定，不永久回退为高range全ray补算。旧逐像素max-error断言保留原失败记录；空间/时域重建改profile须增加边缘/序列指标，不能只抬原阈值。

无云像素的空气没有云风速度；重投影应区分实际cloud贡献与无cloud的方向/opaque端点。必要时复用现有R8 age空闲位携带cloud-hit标记（年龄仍独立解码），不把200km默认代表深度当真实云面。该元数据由真实积分写入，commit/abort与历史同生命周期；不新建全局history身份系统。

### 15.5 FrameGraph、资源和生命周期

```mermaid
flowchart TD
  W[World weather / noise / current solar snapshot / Bruneton LUT] --> K[唯一联合transport kernel]
  D[Opaque depth + camera + current transparency demand] --> C[View classify + four-phase queue]
  H[Committed view L/T + age/metadata + previous camera] --> C
  C --> I[Initial integration: density cells / clear spans / adaptive air]
  K --> I
  I --> P[Current prefix + sparse phase samples]
  P --> R[Phase-aware lattice gather + variance clip]
  H --> R
  R --> Q[Only unsupported / disoccluded repair queue]
  Q --> J[One complete current integration + finish]
  K --> J
  J --> O[Current-version reconstructed L/T]
  P --> T[Native transparent arbitrary-depth query]
  O --> E[Unique Environment Resolve]
  T --> E
  E --> F[Existing FSR / Post]
  K --> S[SSSR own reflection segment / prefix miss / frozen IBL capture]
```

不新增全屏HDR拷贝、空气体积纹理或历史回拷。复用现有current16Pc、history34Pc、queue4Pc、status8Pc、table4Pc等角色，prefix预算不扩大；新metadata优先利用age空闲位。期望新增持久全屏bytes=0；真实实现若增加资源必须先写对应cost，不以“复用owner”隐去容量。1600m候选细化状态只在ray局部；实现时限制同时存活endpoint，避免大private数组spill。

World solar/IBL版本池、active/pending/retiring和冻结快照语义不动。View reset/resize/关闭/device epoch沿原owner退休；abort不发布纹理角色、phase、age、previous camera；同frame retry使用同输入，所有scratch完整覆盖。diagnostic work变体同步统计新算法，full仍原生产变体，无每步全局atomic。

### 15.6 Cost Card与可核验收益

用`N`表示density cells、`O`非零cells、`Z`连续零云runs、`A`接受air macro、`E`试算/细化端点、`Q`完整修补工作、`H`重建税。旧成本约`N·C_density + U·C_air7 + O·C_source + Q`；新成本约`N'·C_density + Z·C_air_segment + E·C_endpoint + A·C_light + O'·C_source + Q' + H'`。air endpoint与sun/sky拆开核算，不能再统一乘7；这些项在同shader里竞争资源，时间不是独立可加的硬件计数。

| 改动 | 收益依据 | 固定税、最差情况与质量代价 |
| --- | --- | --- |
| 零密度合并 | 旧872万air vs213万source，存在大量非source工作；但两者差不全等于严格零sigma | 每run端点约10个既有LUT sampler调用，短交替run可能比carry单步更贵；sampler调用粗break-even为`7×被替代air更新>10×runs+边界miss税`，不是GPU时间break-even；记录严格零cells/runs才算节省 |
| 密度/air解耦 | 旧远处nominal1000却经200截断；理想局部可少至原1/5 density位置 | 实际薄层、早停、near、宏预算、prefix限制；源项采样变化影响银边与薄云，不把1/5外推整帧 |
| 自适应air | 平滑斜长路径候选可覆盖多个旧200m格 | 接受前中点/两半检查有税，低太阳/垂直高变化可无收益；更多局部状态、分歧、log/exp，不能承诺8倍 |
| 相位格+variance clip | 天空T/L range原因约7.71万repair，占repair rays约70.7%；展示约2.60万，占52.7% | 分类原因是互斥首因，删除range判据后仍可能暴露其他失效；不能直接当70.7%耗时减少。更宽gather、合法history tap和moment增加采样/ALU |
| 正常移动按像素有效性 | 不再每1m/约.256°转向强制整屏 | 大位移/显露仍全current；逐tap校验有税，不能从静止窗口推导移动收益 |

**0/50/100%盈亏模型**：设本模块真正覆盖的旧工作时间为`X`、新固定/检查税`A_tax`，有效消除比例`s`，净收益为`s·X−A_tax`。0%纯亏税；50%须`A_tax<.5X`；100%理想上界`X−A_tax`。两个模块组合应使用`T_new=B+k_i·C_initial+k_r·(1-p)·C_repair+H_new`，其中`p`是旧repair工作按成本加权的消除比例，`k_i/k_r`已包含density/air/source变化。**不能把ray数、source数和air数的降幅再次相乘**，也不能把Q1的repair内核收益和Q2消掉同一repair重复扣费。

天空窗口可作透明预算演示：`B=7.377ms`，`C_initial=14.144`，`C_repair=21.449`，旧其他云阶段`.844`。这是历史同窗均值，含波动；下表是代入未知量的敏感性，**不是预测或验收阈值**。

| 假设 | 新command模型值 |
| --- | ---: |
| 不改善积分/repair，只新增.5ms税 | 44.312ms |
| 两种积分成本均降25%，repair按工作量少25%，新增.5ms税 | 31.394ms |
| 两种积分成本均降50%，repair按工作量少50%，新增.5ms税 | 21.155ms |

实现目标是显著减少真实steps/air endpoints/repair加权工作，并把完整command改善转成证据；当前数据不能确定`k/p/A_tax`实际值。不能把“source占比低”解释为air占用全部时间，也不从6104万sampler指令直接编造毫秒。

**整帧收益边界**，按修复后的合并full窗口：

| 负载 | 旧command / 云八阶段 | 假设整个云阶段净降50% | 假设净降70% | 云全部免费理论剩余 |
| --- | ---: | ---: | ---: | ---: |
| 展示/关闭其他/静止 | 22.934 / 11.056 | 17.406 | 15.195 | 11.878 |
| 天空/关闭其他/静止 | 43.812 / 36.436 | 25.594 | 18.307 | 7.377 |
| 默认/静止 | 48.053 / 13.601 | 41.253 | 38.532 | 34.452 |
| 默认/风动 | 59.725 / 15.812 | 51.819 | 48.657 | 43.913 |

单位ms，除理论边界外没有实测新性能；50/70%是敏感性假设，不是宣称可达到的区间。风动IBL完成节拍、Solar/Surface缓存与热状态可能随实际FPS变化，真实改善必须重测，不能把本表当新FPS。共享积分器对IBL capture/SSSR也可能有收益，表内未预支，过滤/材质/FSR不能一起乘云系数。

### 15.7 两个大模块、验证与后续预算

**Q1共享联合积分器 → Q2四相位重建与repair，并在Q2完成后做联合复核**。Q1覆盖最贵的每ray成本，包括Q2无法消除的首帧/显露/透明/反射；先形成新单一transport闭包并验证，再让Q2在该内核上减少数量。两个算法可独立研究，修改同一CloudView/诊断ABI与验证输入，按此顺序实施，不并行维护两个production owner。每模块完整实现后集中数值/画质/生命周期/粗成本；中途只做必要静态与shader检查。

验证必须同时保留：固定输入强制完整当前的新积分器→独立高步数联合reference（测Q1误差）；新稀疏→同新积分器完整当前序列（测Q2误差）；原生产reference输出与旧失败（识别profile质量变化）。测试reference只在验证侧，不做可切换旧生产路径。执行范围和完成条件见[执行计划§5.2](../implementation/transparency-environment-execution-plan.md#cloud-optimization-execution-20261108)。

后续整体高帧率仍有真实工作：默认NativeSurface约12.09～13.50ms、FSR/seed约6.51～7.25ms、SSSR约4.75～5.41ms、风动Solar约4.13ms。**Q1/Q2完成后先按新报告决定下一独立优化模块，不自动进入M4，也不承诺本轮天气优化实现原生30/60FPS全效果。** Surface下一轮需区分VSM/云太阳/IBL/BRDF/材质，FSR区分各stage及1:1必要工作，SSSR看有效反射段，Solar看实际变化/覆盖；这些目前缺内部成本证据，不在本轮捏造具体替换算法或给出未知提速承诺。


### 15.8 Q1/Q2实施后的实际profile修订

用户随后授权一次完成Q1/Q2并查漏、集中验证。生产已切换，原profile不保留production开关。详细结果只维护执行计划§5.2收口；目标与实际差异如下：

* 空气候选1600m、100m叶、100m球面高度变化约束、5%相对/绝对变化检查已实现；候选两半取同源Bruneton等效系数，接受后平均sun/sky，未实现端点辐照线性插值。被拒候选会重求部分端点，未缓存整个二分树，以保持小局部状态。检查次数/未收敛叶单独统计，不能宣称误差上界。
* density cell与air/checkpoint子段分离；真实shell边界只在到达后更新，不每cell重复六球面求交。strict-zero连续run走既有LUT长段，微小非零sigma不省略。prefix按实际interval交集逐段积分，checkpoint不重启density序列，早停后所有节点仍写满。
* 初版gamma1/current .15对示例密度的少量云边出现最大T约.1003的失败。原.03/.01阈值未放宽；修正为高对比降低空间均值权重、限制历史每帧clip更新幅度（未曝光L .001、T .005）。这是额外Local temporal profile adaptation，减少静止边缘软化，但可能保留有限历史残留；年龄≤3和四相位强制当前限制其持续时间，不称完整Takram temporalUpscale移植。
* 运动高对比云边显示代表深度无法可靠解释视差，最终保留`T邻域跨度>.05 && 重投影位移>.05 half-grid pixel`的一次current repair，归因为parallax uncertainty；不是单凭range宽补算。仅真实相机位姿或真实风位移准入该repair，投影jitter不单独触发；快速风动仍可能增加工作，必须实测。单帧转向>5°视为cut，取消原1m/.256°普通移动门槛；端点/越屏/age/明确cut仍拒绝。
* half-cell中心继续定义camera ray；opaque深度在同射线坐标重建。R8 age低2位年龄、高位cloud-hit；200km无云默认值与≤199km云代表深度区分，风只用于真实云。bilinear历史tap各自校验，prefix demand禁history。half-grid宽<128且存在风/相机运动时完整current；小网格实际支持不足，不强求四相位净收益。
* 无新增全屏纹理/生产dispatch/空气volume；新增局部cell/air状态、候选求值、phase lattice moment/bilinear校验与work-only计数。diagnostic ABI1100B（原988B），新增112B；metric版本2说明旧range槽位，parallax另有新metric。queue/status分配前检查storage limit。

以上是基于真实失败的模块内修正，没有减少云层数、散射阶数、sun/ground样本或截短200km路径。最终结果以执行记录的新鲜source身份为准，修正前快照只作调查过程，不追认为最终收益。


## 16. M4性能重构：共享太阳体积光照（2026-11-08，用户授权实施）

本节覆盖§7.3的精确memoization网格和§15在Fog参与时的高成本求值profile。太阳体积光柱、云影/几何阴影空间遮挡和太阳前向散射光晕为必需；示例启用既有Bloom补充光晕。不是局部灯光束替代太阳光束，不新增M5。

唯一生产组合：修正prefix实际需求与正代表深度；近场16×16像素×48深度、最多1500m的当前incident网格；每格FP32 sigma、带BSM/VSM的太阳incident、天空incident、局部灯等方incident四vec4（64B/cell）。保FP32避免未经验证FP16 HDR溢出。消费者按空间插值incident，在实际查询点计算高度/盒sigma及各自HG太阳phase；局部灯采用等方散射近似，离视锥场不再跑VSM/全灯。高度雾光学厚度解析，远域太阳/天空低频求值，远域几何体积阴影停止于近场域；薄盒仍保精确支持和边界分段。太阳体积阴影完整保留在近场，不承诺原逐点阴影锐度。

云、Fog区间流式联合：云壳区间与Fog支持按有序union合并，保空隙，不以全部包围区间代替；Fog格内云壳外不采云noise。空气采用明确固定宏段等效RGB系数，删除Fog细步中的自适应双半段反复试算；保Bruneton RGB传输及解析Beer混合，宏段近似误差作为本profile质量取舍验证。相机方向opaque采用深度加权邻域光学重建，必要的本地partial segment；透明仍按需prefix、完整miss，反射用有限Fog步、共享incident和动态IBL远云。没有独立雾HDR叠加。

默认云尺寸为internal/4；2026-11-08按用户后续要求，主示例默认renderScale恢复为1，FSR保留，后续画质修复与性能诊断以原生内部比例为基线，.67仅为手动可选及前轮测量条件。Native材料/几何精度不降；half-grid硬编码改为实际产品尺寸映射，需求、prefix查询、重投影、Resolve同步切换。当前光学历史只有opaque资格/实际motion/age失效，不以prefix标记符号污染深度。普通相机微动不刷新所有远云。

Cost Card：原32B×ceil(W/8)×ceil(H/8)×64，改64B×ceil(W/16)×ceil(H/16)×48，1080p单role约23.9MiB，三role约71.7MiB（随内部尺寸缩放）；cell数减少81.25%，格宽插值增加8tap但替代逐步VSM/太阳场/全灯循环。网格仅当前帧，无新跨帧体积cache。quarter cloud相较half减少75%像素，主scale另计；不将工作量比例直接当FPS收益。

启动只准备最终消费profile、精简透明插层shader、SSSR只编译选中光学profile。保device编译credit=1，避免再次打满CPU；场景一次最终准备需先修真实Geometry预绑定增长，不能恢复先画半成品的两次prepare。阶段UI区分内容准备、管线准备和首提交。程序化资产预cook复用现有tool能力，若当前闭包不能直接接则记录实际缺口，不新增通用资产框架。

来源：继续现有Takram b012ad06 MIT密度/光照/variance clip；Godot4.5 876b2903 MIT的MODE_DENSITY太阳遮挡注入和Beer积分组织为Reference；FP32 incident分频、局部等方profile、RGB联合积分与WebGPU绑定为Local Adapt。逐介质太阳HG保留；局部灯方向/远域阴影/宏段误差为已授权明确取舍，非完整Godotport。测试集中在完整闭包后执行，见执行计划本轮记录。


§16实施纠正：代表深度用Fog+Cloud extinction加权，真实cloud hit与prefix profile以独立status/age bit发布；不能把近雾随风移动。quarter边缘格按实际覆盖中心，prefix到背景LOD切换做一次current；时域空间weight=.05、T clip创新≤.002，运动视差contrast/motion>.025才必要repair。近场incident域8..64m步长保太阳光束，远域仍粗步；新增同格64B换掉重复VSM查询。prefix与背景用一个checkpoint循环、缺页和超范围用一个direct调用点，缩小驱动内联展开。最终本机性能、全部失败和预cook未交付边界读执行计划本轮收口；不以方案中的预cook意图冒称实现，也未达到秒开或60FPS。

## 17. M5联合校验后的局部修订

保持§16的单生产链和renderScale=1。透明前缀的有效深度改为`min(opaque/background endpoint, farthest transparent receiver)`；32节点仅覆盖真实需求区间。生产者在相同ray/state中继续走完背景，背景段恢复原footprint LOD；consumer必须用保存的有效深度重建相同节点。fragment端点超出有效深度即走完整direct kernel，禁止容忍1%越界后将缺失的Fog/Cloud当空气。近透明需求不再使整个远云用LOD0。

合法page的32节点深度单调，consumer二分找第一个`distance >= maximum`，仅加载前后两个光学值；间隙空气解析、Beer局部插值、重复边界及最终尾段规则不变。miss才需要查询fragment射线支持，避免hit上重复shell/volume相交。成本：原最多32次节点加载/深度查询改为最多6次深度查询及2次16B节点加载；每条prefix ray多一次需求支持计算和一次继续背景的循环，不增加纹理、buffer、dispatch或submit。0% page hit没有lookup收益，50/100%命中按实际fragment数节省；页溢出仍完整积分，不能声称解决高overdraw最坏情况。

SSSR共享程序同时共享stage准备Promise；layout存在不代表pipeline ready，多View切换光学profile必须等待同一个编译结果。Fog投影显式保留相机前后符号，后方/越屏/远域查询使用已授权的direct低频incident，Cloud和SSSR更新其LUT输入；合法近网格不重复求incident LUT。仅纠正消费者接线，不改变太阳HG、Beer、云散射阶数或Fog网格分辨率。

联合验收采用完整Weather Valley生产者、1920×1080、DPR1、renderScale1、SSE0.5、固定曝光16、GI关闭，既有VSM/SSSR/FSR3/Bloom开启。完整work计数、仅command-span、关闭诊断分别记录；CPU编码、提交帧间隔、GPU整段和top-level scopes不混算。资源从原生API创建/销毁观察，按格式/mip/维度计算逻辑bytes；不能把它当OS显存驻留。失败与本机数据见执行计划，不建立新renderer框架。

云内地平线实图暴露半精度transmittance LUT的小值比值错误：原统一`1e-5`分母下限在蓝色小值上逐宏段制造额外消光，导致散射相减蓝色跳变。保留原LUT与普通比值，仅当某RGB通道的两端transmittance最小值<1e-5时，按固定Earth Rayleigh(8km)/Mie(1.2km)/三角臭氧剖面求该段tau，用exp(-tau)替代该通道。求积为2km目标步距、8～128个midpoint，短200～1600m宏段8点，长direct有128点上界；新增exp/ALU仅低值分支，无新纹理/资源。对16条短/长解析剖面输入以独立CPU4096步对照，不能称精确积分或修改Takram必要物理剖面。

球面判别式的`r²-R²`使用`(r-R)(r+R)`减少大半径消减；同射线macro固定初始ground分支，地面终止后不查询天空余段。数值稳定性修改不抹去可见地面/地平线，也不用色彩clamp隐藏伪影。实图失败、隔离与修正后截图归M5证据。


## 18. 2026-11-09 本地 G5/Q5 几何基线上的移植整合

本轮授权以本地 `86350d9b` 及既有离线发布/Zorah保存提交为基础，移植远端 `7327186c3a5b9b79f251a81f5becabd7f83b55df` 的完整天气/透明效果。旧 MeshletWork/FrameGeometry arena/NativeRasterWorkPartitions 与 r32uint key 已退休；远端旧阶段的描述仅用于追溯，不覆盖当前 G5/Q5/OEGPACK6、80B resident descriptor、8B View ref 与 ABI5 rg32uint 身份。保留远端所选 K=4 layered OIT、weighted overflow tail、完整 Cloud/Fog/BSM/IBL/prefix/repair 及统一 Environment Resolve 数学，不削减算法阶段。

生产数据流：现有 Model/Material 需求与共享驻留 → BLEND 完整 source 页准入 → 同一 ViewGeometryExecution 算法的透明选择 profile → 每窗口驻留索引 packet → 全窗口 near-layer insertion → 全窗口 forward shading → 原联合 Environment Resolve → 原 Temporal/FSR/Radiometry。OPAQUE/MASK 仍用现有预测/恢复与覆盖路径。透明从同一冻结相机/实例与完整 pinned source 选择 exact cut；不把透明写入不透明深度/HZB。透明窗口在下一窗口覆盖 refs/payload 前完成实际消费；OIT 两阶段之间只重新枚举同一冻结选择，不保存无界全场工作队列。

CloudDemand、LocalLightWork 与 VSM receiver 按完整透明窗口累积 bounds 需求；不读取不透明最终 refs 假称透明全集。bounds 直接来自当前 resident descriptor，失效按实例完整 bounds 保守处理。共享 VT fragment/compute writer 在所有透明消费者后 finalize，仍由普通帧事务提交。云/IBL 的共享资源、逐 View 快照与 commit/abort/退休沿远端 owner 接入，不把 source/scene 变更或 device epoch 简化成相机标识。

Cost Card：仅真实有 BLEND publication 才创建透明 View profile；有界索引 payload 受现有每 View packet 上限控制，新增控制、实例快照、node/ref/reject 工作集必须计入 owner 账；OPAQUE-only 不创建该 owner。透明精确页全部计入既有驻留上限，容量不足明确失败，不用 proxy 改透明层数。每个 receiver 消费闭包及两次 OIT pass 重新枚举 exact 选择，新增 dispatch/随机 resident reads 与 indexed 输出是本执行适配的成本；最坏随透明源 cut、窗口数和 unique routes 增长，不按每实例增加 CPU draw。OIT 仍为 44WH bytes，近层 clear 一次、所有窗口 insertion 完毕后再 shade；空窗口必须保完整初始化。此次为功能集成，不宣称比远端旧几何组织或关闭效果更快。后续可据真实成本优化枚举，但不能删 receiver、近层或 tail。

本地准入是 metadata-only 后由 asset lease 激活，不能仅修改 `activationPageIds` 就声称完整驻留；首次激活、增量 revision 与 idle 恢复都由 `VirtualGeometryResidency.retainAssets(..., exact)` 取得完整 group 页 pin，最后租约在覆盖的 fence 后释放。含真实 BLEND 时，主/透明各有一个受 `maxBytes` 限制的 packet，共同受既有 owner 总预算约束；`allocatedBytes` 包含透明子 profile。透明的 CPU 容量证明只允许保守 frustum 剔除，禁止按 SSE 排除零误差节点。

实例分类与材质发布统一使用现有 `materialCoverageMode`，保留可证明 alpha 恒为 1 的 Standard BLEND→OPAQUE 化简及对应结构变更。透明 forward 常量使用 `NativePublicationAbi` 的 header 偏移读取，MASK 保留裸 coverage 常量；两者不共享错误的地址规则。完整插层/着色和 130 层跨窗口的独立颜色参考同时验证有/无 `primitive-index` 路径，退休 partition oracle 的存活语义迁至当前 packet 生产链。实际结果归[本轮执行](../implementation/transparency-environment-execution-plan.md#g5-weather-port-20261109)。

## 2026-11-11 · 连续透明时域与 VSM jitter 收敛修正

本轮只修用户授权的两个问题，保持连续 BLEND、VT、FSR3 和 jitter；不改变材质 alpha、不切 MASK、不修改地面或重新 cook。OIT 的完整插层、近层、weighted tail 与 FP32 Reveal 保留，图像 mip/透光材质/透明投影阴影不在本次范围。

### 透明 receiver 与时域输入

有 BLEND 且启用时域时，在原有两遍 OIT 后增加独立 receiver raster。RGBA32F 写入最近非零 alpha 前景的 current-minus-previous UV motion、真实 Reverse-Z 深度与带有效性符号的原连续 alpha；独立 Depth32F 只用于选择 receiver，不覆盖 opaque depth，不参与最终颜色遮挡。所有非零 alpha 都保留，不增加猜测 cutoff。通过已提交的 Temporal Seed 前相机矩阵和 instance previous-from-current affine 计算真实运动；首帧、cut、不可逆 motion 和越界按无效处理。

FSR PrepareInputs 在前景存在且位于 opaque 前方时成对选择它的 motion/depth，沿原 SDK 3×3 dilation、重建深度与 jitter cancellation 消费；PrepareReactivity 同步采用前景有效性，避免把 opaque 的身份不连续错误套给前景。未改造 FSR 的累积/锁/亮度/拒绝阶段，也不生成跨层平均 depth 或 motion。单个 receiver 是多层颜色的显式代表，不宣称任意多层各自运动都能由一个向量精确表达。

Resolve 将原来直接灌入两个 masks 的 `C=1-Reveal` 改为 `C(1-C)` 混合 receiver 不确定性。依据为两个覆盖成分的 Bernoulli 混合方差：完全覆盖和完全背景不因覆盖率本身持续摧毁历史，最不确定的混合区域为 C=0.5；最大0.25。此为 **Local 输入策略**，不是 AMD 常数或完整 auto-reactive port；真实着色变化仍由完整 FSR shading-change、运动/深度拒绝和原 opaque facts 处理。Cloud optical masks 保持原行为。

Cost Card：开启透明时域额外20WH bytes（16B receiver+4B独立深度），OIT+receiver共64WH；本例896×560新增约9.57MiB，1920×1080新增约39.55MiB。额外一次完整透明 selection/packet/raster，增加材质/VT反馈及motion ALU；理想无 BLEND 或 bypass 为0，期望随透明可见集合，最坏随完整透明窗口/overdraw增长。publication 一次预编译第三对 cull pipeline；资源由同一FrameGraph寿命和普通帧提交管理。此成本用于修正确性，不宣称等价性能优化；第三遍复用/alpha-only优化留后续授权。

### VSM 有界 jitter support

原来每帧只保护当前 jitter 采样到的页。本例每帧约2820细页，16phase并集4070细页，超过3046细页容量；前一phase暂未请求的页反复被逐出，dirty budget64永远追不上。不能把这误称为每帧caster全失效或靠增大budget解决。

单View静态观察采用原完整 requested bitset 的单调 phase union，另加每页最大**单帧**屏幕贡献表；每帧清当前score、生成完整当前请求、合并max，不累加帧数。原log2 benefit admission、页key tie、容量限制与完整coarse保障保持。相机 view/projection参数、尺寸、实例/材质/scene source、sun/clip窗口/epoch、影响footprint的设置变化重置support；仅 successful submit 更新CPU依赖快照，abort不提交它。多View合成或Fog动态receiver按原逐帧完整路径，不错误复用单View资格。只保一个当前owner/view快照，切走再返回也必须重置。

Cost Card：已有bitset/score复用，新增每virtual entry 4B peak；默认10clip为164480B（约160.63KiB），无新全率纹理。每帧新增active-word score reset与max merge各一次dispatch，仅访问完整活动页，保原精确单帧聚合；无GPU→CPU→GPU工作控制、独立frame submit或扩大atlas。有限域内support与peak单调且有界，稳定观察收敛到有限quality admission；超出细页容量仍使用既有coarse回退，**不表示4070页全部细精度驻留**。移动持续新需求时仍可出现有界必要工作，不承诺所有动态场景零换页。

来源复核与本地映射见[来源账本](../porting/renderer.md#island-tree-temporal-vsm-20261111)，实际验证和已知限制见[执行记录](../implementation/transparency-environment-execution-plan.md#island-tree-temporal-vsm-20261111)。
