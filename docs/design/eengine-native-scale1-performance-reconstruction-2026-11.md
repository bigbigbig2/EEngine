---
state: current
verifies:
  files:
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_surface_frontend.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/surface_geometry_completion.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/vsm
    - engine/src/render/environment
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/fog.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/weather_endpoints.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/render/ao
    - engine/src/render/passes/fsr3
    - engine/src/gpu/GpuAuthoredEnvironment.ts
---

# 原生比例 1.0 的性能重构设计

2026-11-14，最初设计基于 HEAD `1c8fce3691c810c999f83f799551c8e9a59bac13`。本文定义本轮性能模块的目标；当前生产切换、负收益及验证状态只读[执行计划](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md)。全局约束继续使用 [Native Shading 母稿](../architecture/native-shading.md)；其他效果模块的算法语义和已发现失败继续归其原 owner。

## 1. 本轮决策

### 当前执行合同：N1收口后才进入N2

当前唯一顺序为B0→N1→N2→N3→N4→N5→I0，后续再建S0分辨率档。P编号只用于第2节报告映射；下列同日修订为设计沿革，不创建并行执行阶段。实际状态、否决与剩余交付统一读[执行第1节](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md#1-执行顺序与模块边界)。

N1.2以已验证流式前端替代负收益mixed字典，不再围绕缓存做第三轮试错。mixed重复position/coefficient成本明确保留，不能宣称全量消除。N1剩余固定为N1.3独立完整方向光producer→N1.4太阳纹理消费和旧buffer退休→N1组合验证；不再在其后追加报告编号单元。

N1.3/N1.4采用position-only全率方向光产品，RGB为原大气太阳/云incident irradiance，A为原PCF/PCSS visibility；材质仍按原顺序计算`incident * min(shadow,micro)`和BRDF，不在producer合并微遮挡。背景/无效winner明确写neutral，debug颜色通过同一产品传递；透明保留自身世界空间查询，不读取opaque屏幕产品。先保持FP32产品校核，最终存储精度及实际成本按集中结果记录，不把新全率交通藏在Surface标签外。

Cost Card：FP32产品16B/pixel，1080p约31.64MiB，加一次8×8 dispatch。无有效覆盖时只写neutral（16B/pixel），50%／100%有效覆盖且可贡献时按neutral＋覆盖写与材质/debug读最坏计40／64B/pixel；不是DRAM测量。producer另做原位置/plane恢复，无跨像素复用时不能假装这笔工作免费。删除opaque材质内VSM/太阳/云采样树及绑定；太阳原LUT硬件bilinear替代buffer四texel解码，directory每allocation减少128KiB及每帧128KiB copy。0/50/100%重复几何均支付producer位置恢复/产品交通；break-even取决于省下的原材质核时间能否覆盖独立producer＋消费增量，不是命中率承诺。无新增submit、history或持久cache。组合成本若负收益，保留并明确判为未达目标，不继续局部试错也不宣告性能完成。

来源沿用既有Bevy `fd98063564218bd210308675602a3e9643014c31`的完整PCF/PCSS核和Takram `b012ad06d858fc035d88aacfd73f092f93c994e4`太阳/云核；本轮只Local拆分调度和LUT传输，未变采样数/phase/支持域/clip/缺页/地平线/光度。原固定Wicked的shadow-mask独立消费组织仅为Reference，不移植其硬件光追/half/bindless假设。精度差异区分太阳硬件过滤与采样算法，不能用最终half量化掩盖错误。

### N1流式前端与同核早查询的同日设计沿革

上一有效版本已提交`af6d2925`，本单元以35.753ms整帧/13.404ms Surface为直接before，不重用最初40.621ms来夸大新增收益。用户授权提交后连续设计实施；不重启16槽、全局triangle cache或独立RGBA16方向光场。

联合决定是**position-only setup → 原阴影查询 → 流式属性/CXY → 原材质/光照/Seed**，同一native dispatch内完成。它不是只加一个helper：opaque入口删除完整`GeometryCompletion`和完整instance的workgroup传递；setup只含三角形索引、原48B系数、world position corners与plane。属性解码后立即计算真实需要的C/X/Y值，不先构造所有属性corners再逐个helper按值传递。最终receiver只携带position/plane/flags与必要身份，Seed在属性求值前完成，避免完整instance跨过材质/IBL/PCF。

P02选择早查询而不是新增跨pass mask：当前`direct_physical_can_contribute`同时接受`no_l!=0`和`translucency_no_l!=0`，即使translucency为0也不剔除背面，所以普通有限非垂直法线几乎都查询；先运行原VSM核，材质仅在自己的完整贡献门控内消费。极端双垂直/零贡献像素可能新增查询，结果不影响颜色；这笔额外成本明确计入。完整PCF/PCSS、phase、receiver面法线、ReceivesShadow、debug、太阳/云与微遮挡数学不改变。没有把normal map的贡献门控误换成几何NdotL。此调度消除DirectPhysicalResponse、local/IBL RGB和reflection私有结果跨PCF的活跃依赖，不保证编译器register数，整核实测裁决。

| 实际值 | 消费阶段 | 生命周期 |
| --- | --- | --- |
| 完整key/work/entry | winner合法性、route、Seed/材质常量基址 | invocation；不建slot字典 |
| vertices、coefficients、position corners/plane | 同一winner的position/原CXY权重 | setup只在当前workgroup/属性前端存活；单primitive广播只复用setup，不共享normal/UV/tangent/color |
| normal/tangent/UV/color | program真正使用的center或neighbor | 按属性流式解码→插值；不形成全属性triangle结构；normal/tangent变换/normalize次序不改 |
| position/face、flags | 早VSM/太阳/局部光、最终调试 | f32紧凑receiver；motion/identity由原Seed函数先写，不改变Temporal owner |
| 材质/BRDF/IBL | native code与原光照求和 | fused，不物化GBuffer、太阳response或HDR中间图 |

Cost Card：新增persistent/transient GPU bytes、pass/dispatch/submit均0；uniform Tile广播payload从176B instance＋所有属性corners改为128B setup（依最终WGSL layout统计），mixed Tile没有缓存/atomics/额外barrier。完整setup的三位置/系数ALU保留，P01这版主要消除属性包构造/搬运及无消费者neighbor求值，不冒称消掉mixed重复位置恢复。0/50/100%重复覆盖均只有已有uniform广播特例；没有零命中管理税。潜在新增早shadow查询为0～完整receiving-pixel数量，按整kernel承担；不以预测occupancy或源码行数宣称收益。若真实整核负收益，保留原数据并定位新前端/早shadow的具体成本，不恢复LDS cache。

来源：重新读取Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`完整`surfaceHF.hlsli::{preload_internal,load_internal,load}`及`visibility_shadeCS/main`，采用其setup→按属性立即插值→shade的执行组织作为Reference；其bindless、ray bary、顶点normalize/half/tangent差异不移植，沿用本地固定Forge/DAIS homogeneous winner/有限差分与精度，故明确为Local重排，不声称忠实移植Wicked shading。VSM继续既有Bevy固定内核，太阳沿用Takram，不改算法profile。独立验证要比原GPU的normal/tangent/UV/CXY/plane/primary position、近裁剪W=0/镜像、Seed与最终HDR；之后同条件静止一轮、必要运动短窗，仍不跑全套。

本单元已实施上述边界：生产opaque不再构造完整GeometryCompletion；A/B/C诊断切片和GI的真实完整属性消费者仍使用原数学，不能据此称为生产双owner。独立属性对照与同帧HDR/Seed对照已通过，完整成本和剩余P01职责见执行第9节。P01的mixed重复position/coefficient恢复仍存在；P02也没有变成独立阴影pass或证明register spill消除，不能把本轮19%的Surface改善写成报告两项全量完成。

### 2026-11-14修订：第一、二阶段的实际授权边界

本节记录此前已授权并实施的提前子范围，不再覆盖本文开头N阶段顺序。内部与输出保持scale1；原负收益样本保留，不将接线量当成绩。

| 阶段 | 生产闭包 | 对应报告 | 质量与验收 |
| --- | --- | --- | --- |
| 第一阶段：Surface与环境数据流纠偏 | 早期Tile生产和唯一背景Seed writer；稳定extent与有限资源角色bindings复用；完整key局部恢复实际施工与完整着色成本审查；gutter atlas全部真实消费者/中间资源退休与fenced pool | P01、P11的Surface部分、P12 | 保留恢复/插值/材质数学；硬件双线性为明确数值适配。P01两种组织均真实负收益，已撤出生产，不能称阶段全部完成；Surface/VSM内联仍为唯一生产路径 |
| 第二阶段：SSSR准备/工作生成与FSR热核 | 四个窄候选一次加载；同support/tie-break；Base分类融合准备；编译可证明无coat时base物理布局；精确history横纵权重提取；实际消费三层Shading SPD片上归约 | P07、P09 | 不删trace/hit/reprojection/denoiser；相同roughness预算的结构结果先独立报告，不以降低scale或SSR阈值充数 |

本轮允许的数值适配是IBL硬件双线性；尚未闭合donor数值与画面对照的Lanczos LUT/f16、粗糙反射淡出、AO新权重不以“Q0”偷偷开启。它们不被否决：列为紧接第二阶段的显式Q1单元，可独立于未来大模块启动。粗糙反射淡出需要同步修订receiver选择与最终correction混合，不能只减ray留下原baseline扣减。

原N1.3独立方向光没有按r32独立校核施工，本轮先消掉局部恢复、软件过滤和CPU组装税；不重复搬一次全率产品就声称register问题已解决。N3的receiver合流/dirty前置/stream、N4的主视线prefix/逐像素云时域、N5的AO/输出继续保留。P10单列联合深度生产研究：主HZB的RG16保守界、SSSR的R32 nearest与AO加权view-Z不同，目标是合并生成交通而非原样绑定。P03不直接删jitter/MASK/fog资格；保守支持域与唯一writer仍需闭合。P04的当前PCSS支持扩张/量化已存在，不重复修复历史快照。

成本卡：第一阶段局部缓存试验不新增persistent像素产品或submit，最大16槽，0%复用时管理税计入完整kernel，实测负收益已删除；50%/100%复用只减少恢复，材质与光照不按比例减少。role缓存每extent有限8个snapshot，旧提交只由真实fence释放。atlas新增约O(2N²)采样产品，但生产完成后旧filtered/diffuse仅作scratch退休，不能常驻两套；SkySet active/job/pending/retired/pool总数上界16。第二阶段每低率像素候选完整读取由至多20次receiver降到4次窄读取+1次选中读取；不声称DRAM字节必降75%。Base融合去掉一次全域分类dispatch/读取，Coat仍有真实独立域与历史。FSR仅生成被消费的三层，FP32中间留片上，保留原加法顺序和NPOT边界，删除对应scratch纹理与跨pass读写。收益只以集中同条件实测说明。

用户明确要求：先在 **render scale=1.0** 下重构引擎，之后再建立 0.7/0.5 性能档位。内部几何/材质着色分辨率与输出分辨率一致；原有 AO/SSSR/Cloud 的效果工作率保留为各自当前选定 profile，不偷换成新的低率。关闭效果、降低全局比例、缩小场景、改变 SSE/阴影页预算不计作本轮结构收益。

这轮的主要交付是改变昂贵工作如何生成和消费：

1. **Surface 消除重复恢复仍是目标，但不保留经实测负收益的 mixed Tile LDS 缓存。** 本轮窄化无消费者属性并改环境产品；后续恢复复用须先改变大核中完整corners的存活/共享方式，再谈局部命中率。普通材质仍编译为native code。
2. **重新隔离评估主视图 opaque 的 VSM 查询与材质热核。** 独立全率方向光仍是后续结构候选，但首次联合产品负收益，不作为本轮两阶段已完成项；保留准确的采样与贡献门控，而不是宣布内联已轻量化。
3. **环境光照改为可硬件过滤的有 gutter oct mip atlas。** 改真实数据产品与绑定，删除过滤热点与旧产品常驻；太阳 LUT 原纹理消费和 Solar buffer 退休跟随后续方向光单元，不混记为本轮收益。
4. **SSSR 重组候选数据和工作生成。** 四候选各取一次必要字段，Base 分类并入准备，无 Coat 能力的场景选择现有 base 布局。
5. **VSM 将 opaque receiver 和已有 Tile 分类合流，caster 选择绑定实际 dirty 影响域。** 不用简单删除复用条件代替调度设计。
6. **天气主视线采用 Froxel 累积传输，远云保留独立需求与时域；全率 Resolve 成为便宜的消费者。** 反射线仍由自己的介质 owner 求值。
7. **FSR、AO 和输出链随后重组存取与调度。** 保留效果，消掉实际重复字段和中间交通。

这些是计划实施的架构方向，不统一标成“待研究候选”。具体实现仍须通过单元正确性、生命周期和真实 GPU 成本检查；出现负收益时，修正该单元的布局/调度，或明确记录该结构在目标设备不成立，不用降低 scale 掩盖结果。

## 2. 成本依据与投入顺序

两份用户报告提供问题线索；下面只采用已经对照当前实现核实的机制。历史测量用于找大头，数值不能当成新 HEAD 的基线。

| 主线 | 代码/历史依据 | 本轮改变的工作 |
| --- | --- | --- |
| Surface | `native_surface.ts::native_recover_winner/main`；Bistro 约 9 ms，Dungeon 约 11 ms 的历史热入口 | 重复的三角形属性解码、变换、齐次系数构造，以及材质内的全局阴影访问 |
| SSSR | `sssr_work_prepare.ts` 的四候选×四支持；Dungeon 历史 workPrepare 约 2.64 ms | 相同候选反复读、过早解码字段、准备后再次全域分类、无能力 lobe 的分配/调度 |
| VSM | `FrameProgramLowering.ts:309`、`VsmGeometryRaster::encode`、`ShadowGeometryWork` | receiver 独立全域读取、无关 caster 进入后段、capacity chunk 的空命令与重复展开 |
| Weather | `FogView` 只有 incident 场；`EnvironmentResolvePass` 无合格邻域时调用 `cloud_to_depth` | 多消费者的主视线重积分、近雾拖慢远云、快速转向整域刷新 |
| FSR/AO | FSR history 权重重复表达、实际三层 Shading SPD；AO temporal/resolve 是显著工作 | 短寿命中间值写回、重复变换和邻域读取、全率重建后的再次读取 |
| IBL/输出/CPU | oct 每层四 load；Bloom terminal 写读；Surface 身份包含轮换 temporal 纹理 | 热入口手工过滤、全率中间图、轮换资源导致的整组状态重建 |

主要研发顺序为 **Surface → SSSR → VSM → Weather → FSR/AO/输出收敛**。小范围 SSSR/FSR 数学整理可以提前完成，但不能因此把 Surface/Weather 大改一直后置。近期产品需要 Full Weather 时，Weather 在 Surface 模块结束后提前，不要求先清完所有小优化。

这轮研发目标是 scale 1 下获得整帧数毫秒、约 25%–35% 量级的结构改善；高重复覆盖场景争取更大收益。这是投入目标，不是测得收益、测试阈值或对设备的帧率承诺。Surface 的投入目标为包含新增 Shadow Resolve 在内的组合成本下降约 30%–45%，而不是只让原 Surface 计时标签变小。第一版组合后仍主要只省零点几毫秒，就应报告主要目标未达成并定位剩余大头。

### 报告十二项的源码裁决与施工归属

“机制确实存在”“能省多少”“本轮做完”是三件事。报告的毫秒预测和硬件寄存器数没有本机独立计数证明，不用它们否定方向，也不把它们直接写成验收结论。

| 报告 | 当前源码判断 | 决策与边界 |
| --- | --- | --- |
| P01 局部图元恢复 | mixed Tile重复恢复存在；两种完整key缓存均正确但负收益 | N1.1/N1.2：Tile与流式属性已实施，mixed字典已否决；重复位置恢复仍未消除，不追加第三轮缓存试验 |
| P02 内联阴影/大 shader | 内联 VSM/太阳核存在，寄存器压力假说合理；源码体积不能证明 spill/occupancy，独立 pass 还会失去材质贡献门控 | 首次联合场失败保留；后续重新隔离 position-only/R32 或 light/material 调度，不为接线方便直接重做 RGBA16 全率搬运。不是原理否决，也不是已完成 |
| P03 VSM 静态复用 | `viewState` 在 temporal/MASK/fog 下确实被禁用；但本机静止 dirty=0，不能据此说“所有页缓存100%失效” | N3，恢复的是有支持域证明的 receiver work reuse；区分 demand 重扫与 page reraster，不能直接删资格条件 |
| P04 PCSS/深度/Chunk | 当前已有 `expand_support` 和扩张量化；`all_dirty` 只在实际深度编码域失效时触发，删除会读旧编码深度。capacity chunk 重复工作仍值得重构 | N3 receiver 合流→dirty 前置→完整页 stream；保留离屏 caster 与完整最坏 incidence，旧报告的缺邻域结论不作为当前 Bug 重修 |
| P05 主视线雾积分 | incident froxel 不等于已累计的 L/T；边界重积分和反射线重复介质查询真实存在，494 是特定最坏路径而非每像素固定次数 | N4 大改：相机列 prefix、终点紧凑细化、轻量 resolve；任意反射线不能错误复用相机 prefix |
| P06 云时域 | 5° `angular_cut` 当前存在；全域拒绝历史可能引起尖峰 | N4，用逐像素资格+真实 repair 代替全局拒绝。只删条件不能证明快转无拖影；pass 合并按依赖而不是数字决定 |
| P07 SSSR | 四候选重复读取成立；“满屏发射”受 low-rate 与 roughness 选择限制，基线约51万 Base rays，不是207万全率 rays。零 Coat 与无 Coat 能力不同 | 第二阶段先窄加载+Base 合流+不可出现 Coat 的物理裁剪；动态零射线还保留必要历史失效。粗糙反射淡出为紧接着可授权 Q1，不是被否决 |
| P08 AO | temporal 逐像素矩阵、全率 reconstruction/中间图真实存在 | N5，以 instance transform/halo/真实 consumer reconstruction 原子闭包落地，不先删几何资格或方向性输出 |
| P09 FSR | 精确权重循环冗余与多级跨 pass 交通成立；编译器是否已提升不变量由 GPU 计时裁决；history polynomial/f16 不自动属于 Q0 | 第二阶段精确权重提取+实际消费三层单 dispatch SPD；保留 FP32 归约顺序。后续完整 donor LUT/f16 profile 独立报告数值差异 |
| P10 深度金字塔 | 多套结构存在，但主 HZB RG16 保守区间、SSSR R32 nearest、AO 加权 view-Z 不同，第二次 HZB 还有条件执行 | 保留联合深度 producer 目标，先消共同读取/调度而非强绑一种错误数据。不开工时不编造统一 ABI |
| P11 CPU/细 pass | 轮换 temporal 角色触发 Surface bindings/state 重建真实存在；“Group0永远单次绑定”不适用于多个真实 pipeline layout | 第一阶段有限角色元组复用，SkySet mip uniforms 复用；Bloom/其他小瞬态和 CPU scratch 仍有剩余，不能称全引擎零分配 |
| P12 环境过滤/IBL | 软件 oct 每层四 load、SkySet 动态分配真实存在，适合改变产品，不应仅微调 modulo | 第一阶段所有 filtered consumer 切 gutter atlas，物理天空直接生产，authored 中间图按 fence 退休；完整 GGX/漫反射样本不减少，硬件过滤误差单列 |

第一、二阶段只关闭上述真实子范围，并非报告十二项全部完成。后续重头是 P03/P04 的 VSM 实际工作生成与 P05/P06 的天气数据流，再合入 P02/P08/P10/P11 剩余；Q1 可以在 scale1 下独立推进，不必等到 0.7/0.5。若两阶段完整着色仍无显著下降，应继续缩短大核的 live state/采样依赖与实际 ray/dirty 工作，不能再以“已缓存/少了 pass”作为成功理由。

## 3. 目标数据流

```mermaid
flowchart TD
  Vis[现有两阶段 Visibility / 最终深度与 Key] --> Tiles[提前发布 NativeExecutionBins / Tile masks]
  Tiles --> Demand[opaque receiver demand 与 Tile 分类合流]
  Demand --> Vsm[VSM 准入 / dirty-aware caster work / 内容发布]
  Vis --> Ao[AO 既有工作率 / 低率 history]
  Vsm --> Shadow[全率 opaque 方向光：VSM 与太阳透射率]
  Shadow --> Surface[Native Surface：流式属性 / 材质与 BRDF / 硬件 IBL / Seed]
  Ao --> Surface
  Tiles --> Surface
  Surface --> Sssr[SSSR：候选准备与 Base 分类合流 / trace / history]
  Vsm --> Fog[Fog 系数与 incident / 主视线 prefix]
  Vis --> Cloud[远云时域 / 真正介质终点 prefix demand]
  Fog --> Resolve[环境与透明光学合成]
  Cloud --> Resolve
  Sssr --> Resolve
  Resolve --> Fsr[FSR3 Native AA：scale 1]
  Fsr --> Post[原测光 / Bloom / Present 终端融合]
```

图表示宏依赖，WebGPU 同一 queue 不因两条边就自动并行。Shadow 必须消费已发布的 VSM 内容；它不能与产生这些内容所依赖的 receiver demand 合成同一个普通 dispatch。可融合的是前面的 opaque receiver 与已有 Tile 分类。

不建立 Universal SurfaceRecord、全局 Surface history 或强制所有效果共用的时域身份。共享产品只覆盖图中真实消费者；局部图元缓存不写回持久全屏记录。

## 4. N1：Surface 主链重构

本章以N1.1～N1.4组织目标。N1.2的字典描述仅保留为已否决机制的成本依据，不是待办；其替代为已实施流式前端。当前连续工作为N1.3方向光解耦→N1.4太阳纹理与旧产品退休→组合关闭；详细状态只读执行主表。

### N1.1 将执行 Tile 产品从 late Surface state 中拆出

原实现`NativeSurface::prepareFrameNow/createState`同时处理extent/bin分配、四组binding、轮换temporal纹理和数值上传，`encode`内再执行bins。目标是让`NativeExecutionTiles`按extent+publication拥有稳定资源与提交事务，最终Visibility后编码分类/定稿，Surface只读取队列。

保留现有 12 B Tile record、64-bit mask 和 32 B bin indirect metadata；第一步不为每个 Tile 新增 primitive 列表到显存。背景/无效 winner 的 Seed writer 跟随分类移动，dense/empty 路径也有唯一且完整的背景写域。生产 `Surface.encode` 删除重复 bins 调度，所有直接消费者在同一单元切换。

CPU 状态随后分为稳定 program/material/extent 资源和按已提交角色变化的 frame bindings。使用按资源元组缓存的少量 frame binding 组合；不因 identity 双缓冲轮换重新收集所有材质 profile。实际不同 layout 的组仍分别绑定，不能假设所有 PSO 共用一个 Group 0。

### N1.2 局部恢复目标与本次失败边界

本次试验目标是16槽，64 invocation对应一个8×8 bin/Tile。以下算法已完成数值检查但未通过完整成本验收，不再作为生产常规hot path：

1. 64 lane 将各自的完整 `vec2u VisibilityKey` 放入只读的 workgroup key 数组，统一 barrier 后再寻址。
2. 每个有效 lane 将完整 key 的 hash 映射到一个槽，`atomicMin(lane)`选出该槽唯一代表；统一barrier后比较代表的两字key，只有完整相等才命中。直接映射无CAS重试/自旋/逐lane线性搜索；hash碰撞只导致同一恢复函数的正常miss，不截断身份。
3. 至多16个代表 lane 各自恢复自己的 work、entry 与 GeometryCompletion，instance source 在消费时读取；不限制为编号0..15的固定 loader，所有 lane 到达 barrier 后再消费。
4. 命中字典的像素只插值；容量或探测未命中的像素调用同一个当前几何恢复函数完整求值，不截断像素，也不转交退休实现。
5. 现有 uniform primitive Tile 的直接广播保留为该算法的低成本特例，避免简单 Tile 承担完整字典构建。

字典完整 key 包含 instance/descriptor/local primitive 语义；不能仅用 instance 加 local primitive。所有 generation、entry route、invalid geometry、近裁剪/W=0、负尺度和显式导数条件沿用现有真实语义。

试验布局按生成后的corners fields计算shared bytes：每槽work24 B、entry32 B、completion=`80+48×cornerFields` B、valid4 B、代表atomic4 B，各独立workgroup变量按16 B向上取整，再加key staging512 B、广播标量32 B；dense额外528 B，VT mailbox另加。K16约5.03～6.53 KiB（compact、无VT），试验具备16/8/4/1能力缩容。最终生产删除该容量变体及申请/读取路径，恢复仅1个uniform广播payload，descriptor仍保留按生成fields统计完整shared上界与创建前检查。没有第二套可切换生产owner。

执行结果：代表扫描Surface17.383ms、hash28.158ms；撤掉mixed缓存后13.404ms。否定的是两种具体物理组织，不证明恢复便宜，也不证明精确spill。其后流式前端已实施，当前不发出“下一次P01”或第三轮缓存指令；未消除的mixed位置/系数重复在N1结果中公开保留。

GeometryCompletion 的 fields 可按 program needs 生成窄结构；完整语义先闭合，再删确实无消费者的 UV/color/tangent 字段，不靠压低所有属性精度达到预算。缓存生命只到当前 workgroup；新增 persistent bytes、GPU pass、submit 均为 0。

**复用边界：** 现有 winner/interpolation 和 resident reader 原样复用；字典组织是 Local，复用现有 bin classifier 的 u32 原子与完整 mask 思路。Wicked 的 uniform/divergent Tile 组织和 Forge 的插值是 Reference，不宣称该 16 槽字典是上游移植。

### N1.3 独立 opaque 方向光求值

目标owner `render/lighting/OpaqueDirectionalLightPass.ts`与shader `shaders/opaque_directional_light.ts`输入最终Key、FrameInstance、resident position reader、VSM sampling publication/常量与真实phase。最终产品为N1.4定义的RGBA32float；N1.3数值校核由测试专用冻结入口独立写R32，与产品A逐f32比较。没有production R32中间mask、history或额外submit。

保留f32 visibility，不先压R8。完整产品按opaque Physical Sun consumer启停：阴影关闭时A=1但太阳仍有RGB消费者；无opaque lit consumer时不分配。VSM-only而无Physical Sun的独立模式不在当前生产能力内，不为假想consumer保留产品。

shader只恢复面位置/面法线/接收资格，不解码UV、材质贴图、切线或PBR属性；不引入mixed字典。天空/无效winner写neutral，不接收阴影的有效winner仍生产太阳RGB、A=1。unlit像素可能被几何producer额外查询但没有材质消费者，这笔成本计入。合法receiving像素执行完整PCF/PCSS；micro、BRDF和材质贡献门控留在Surface。

当前按 `direct_physical_can_contribute` 才运行的 VSM，在独立 pass 中只能使用可提前证明的贡献门控；因此可能新增少量“结果最终未被使用”的阴影查询。这笔工作必须计入组合成本，不用减少 shader 文本量冒充动态采样次数减少。

切换后，opaque 材质入口删除内联 VSM sampler、atlas/page table/noise 所需绑定和调试依赖。VSM debug 使用新阶段发布的调试/visibility 产品，按需求物化；透明、fog、GI 等真正从其他位置查询阴影的 consumer 继续使用 VSM owner 的当前采样内核，不读取 opaque 屏幕结果。新 lighting pass 只拥有当帧光照查询产物；VSM 与 Atmosphere 继续各自拥有算法、资源和长期生命周期，没有第二个 VSM 缓存 owner。

历史 S3 的独立 Shadow owner 已退休，本轮不恢复其 pass/shader/packed decoder。它过去重复 depth 邻域 receiver recovery、写一次性 mask，未取得稳定净收益；历史后续 fused C0 又因合法 M=10 材质的 17 sampled textures 超过 16 上限，被 C1 buffer Solar 方案替换。此次设计针对当前代码采用精确 winner 几何面、局部 position reuse 和联合方向光产品；成本假设与旧 S3 不同。历史失败继续保留，不能以新名字把同一失败路径重新声明成功。[旧切换记录](../performance/2026-10-12-final-pixel-phase2-cutover.md)。

### N1.4 环境采样产品重构

保留 oct 方向映射、GGX 预滤波与 roughness→LOD 规律，选用 **每级有一圈折叠 gutter 的 mip atlas**，而不是把 128² oct 随意换成低密度 cube：

- 每个 logical mip 的 interior 和 border 放入一个 mipless atlas 的独立矩形；布局元数据由环境 owner 持有。
- 在各 logical mip 内用一次硬件双线性，lower/upper 两次 sample 后仍用原 LOD 权重混合；diffuse 使用一次硬件双线性。
- gutter 采用当前 oct neighbor 的完整折叠语义；1×1/NPOT/四角都覆盖。预过滤或 gutter 发布全部完成后再切换可见 generation。
- 同一单元切换 PhysicalSky、AuthoredIBL、Surface、SSSR 的真实采样 consumer。供背景成像的 source radiance 若有独立 consumer，继续由环境 owner 持有，不重复制造一套采样 owner。
- Cloud IBL completed set 做有界 fenced pool；active/job/pending/retiring 都纳入总预算，未完成 job 与 abort 不得进入可复用池。

每 mip gutter 额外面积是 `4N+4` texel；未含 atlas packing 空洞，不能仅报 perimeter 作为实际峰值。采用硬件滤波会引入插值精度差异，明确按相同逻辑过滤核的数值适配验证，不标成逐比特一致，也不减少预滤波样本。

太阳项在新的方向光阶段直接采样物理环境已有transmittance纹理，沿用Takram的高度、太阳盘/horizon、光度和世界尺度。当前N1.4替代原RGBA16量化设计为 **RGBA32float方向光产品**：

- RGB为原`atmosphere_sun_irradiance`完整光度结果，再按原顺序乘`cloud_solar_world`；A为原f32 VSM。背景/invalid写RGB0/A1，debug写RGB原调试值/A-1。
- Surface读取一次，保留原`incident * min(shadow,micro)`后再应用BRDF的运算次序；不将几何阴影和micro分别相乘。未接收VSM仍保留云太阳透射率。
- HDR irradiance保持f32，不half量化、不clamp大值。原LUT硬件过滤相对buffer软件插值的数值差异单列，不以最终half输出掩盖。
- 1080p最终产品33.18MB、逻辑写+读66.36MB/frame；替换测试中的R32校核mask，不保留两张production产品。相对原RGBA16方案带宽加倍，是保持光度/运算顺序的明确代价，组合成本裁决。
- 材质阶段只增加一个方向光纹理，替换原 atlas 查询纹理，不再为了 Solar 额外增加一个 sampled texture；高贴图材质仍完整可用。cloud/atmosphere 重核和其查询绑定同时退出 opaque 材质 shader。

删除不再有消费者的`FinalPixelSolarPublication` LUT→buffer copy与手工四half texel解码；收缩directory但保留其他模块的完整noise/lighting段。透明直接用原大气纹理，不恢复buffer。新lighting绑定独立协商，不携带材质纹理；不采用Tile单高度透射率广播，不改变原生比例或PCF/PCSS采样。

## 5. N2：SSSR 工作与数据重构

保持本轮对照 profile 的 reflectionResolution、maxRoughness、完整 trace/hit validation、时域和空间条件。

1. `sssr_work_prepare.ts` 新增窄 candidate reader，仅加载选择所需的 base normal/alpha、coat alpha、flags、depth、完整 identity。四个候选只读一次，在局部固定槽内完成原 support 与 tie-break；选中后再加载最终 receiver 所需其他字段。
2. Base 的 classify/queue compaction 并入准备 kernel：已有局部选中值直接产生 ray/list/count，避免再读一遍 work surface。保留完整 raw/endpoint 写域及 uniform barrier；GPU args 在后续必要边界发布。
3. Material compiler/publication 输出 `mayUseClearCoat` 能力。只有整个活跃 publication 的编译图与输入语义能证明不产生 coat，才选择现有 base profile；任意动态/未知图保留 base-coat。不是读回 coatRays 后切换。
4. 动态 coat 保留完整清理/历史退出；后续按 active-or-history Tile 和所需 halo 生成 temporal/spatial 工作。零新 ray 的 Tile 不能直接遗漏仍存活的旧历史或输出。
5. spatial/temporal 重复读取的 guide/identity 进入有界 workgroup halo；不增加全局中间 Surface 产品。数据布局按照实际同时读取的字段拆开，减少不使用字段的带宽。

N2.3本轮成本裁决：上述active/history队列＋guide/identity halo已完整接通并正确性验证；随后删除halo但保留队列也验证。两种具体组织在本机100%/25%有效覆盖均负收益，仅全空域获益，已全部撤出production，不保留隐藏选项或第三种局部试验。当前仍是既有dense Temporal/Spatial与color halo；“避免空域全扫”目标尚未实现，不因正确性通过或本轮停止就声明完成。原始数值、资源代价、原因边界与源码回退依据只读[执行N2](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md#n2-实施与成本否决)。这是否决本机具体物理组织，不是报告问题或上游算法无价值的证明。

这是优先实施的完整 N2。进一步采用 AMD variance-guided tracing 是 **另一个算法单元 N2-A**：可以在 scale 1 下减少粗糙稳定区域的 ray，但需要完整保留选定 donor 的 base ray、variance upgrade、copy flags、mirror 与环境 fallback，并适配身份边界及 denoiser，明确与当前 fixed-rate 的输出差异。N2-A 的节省不混入上述同 profile 结构收益；本轮不直接将 maxRoughness 改到 0.55。

## 6. N3：VSM 需求和 dirty 工作重构

当前已有 blocker support、正确 temporal control、深度范围量化和零 dirty 间接参数，全部保留。新单元针对剩余工作，不重复修复历史快照。

### N3.1 opaque receiver 与 Tile 分类合流

N1.1 的早期分类是天然合流点：同一组读取最终 key/depth，完成 material Tile masks，并调用当前完整 receiver demand 支持计算与 workgroup 去重。保留 PCSS blocker/filter、clip endpoints、border、优先级和 depth range 依赖，最终仍由 VSM receiver owner 定稿/扩张。

fog、透明、多 view 累积有额外 producer，仍显式加入需求。融合不是让 NativeExecutionBins 接管 VSM 长期资源；由 lowering composition 把 VSM frame job 及写域传入一次共享宏 pass，两个产品各归原 owner。关闭 VSM 时不引入其 bindings；single-bin/dense 也按真实需要选择工作，不强制为了形式上的“统一”新增一次分类。

静态 demand reuse 作为这个模块的补充：逐依赖判定，不再以“temporal 总是安全”作假设。jitter/hashed coverage 支持域需要完整保守覆盖后才能复用；不能用页大、相机没动或 dirty=0 代替证明。融合路径本身可以先消独立全域扫描，不等待跨帧复用成为所有场景前置。

### N3.2 dirty 影响域进入 caster 选择前段

把已准入待更新页的 XY/window/clip 支持域做有界层次索引，传给 `ShadowGeometryWork` 的 GPU hierarchy selection。在 node/group/meshlet 级保守拒绝与所有 dirty 支持都不相交的 caster，再进入 source attribute 解码和 triangle/page 工作。

保留光源方向的离屏 caster、coarse/fine、gutter、MASK/双面与缺页请求；不得套主相机 HZB 或主视图 SSE。零 dirty 仍需必要 source/residency 生命管理，但不进入几何展开。

### N3.3 chunk 命令组织作为独立子单元闭合

目标是移除“按总 source capacity 反复 compute→render”的常态组织，采用 **resident geometry vertex pulling + compact source/page work ranges + 少量有界 stream segments**，同一 atlas render pass 消费多个间接 draw。复用当前 native coverage evaluator/纹理身份，不保留全场景展开后的顶点属性副本。

这是新调度设计，不能声称一个 atomic counter 就能从 181 scopes 变成 3 scopes。WebGPU 没有普通生产 draw/dispatch-count 机制来随 GPU 数量创建任意命令；固定 segment 数和 PSO draw slot 必须在 CPU 编码时有界，GPU 填写各 slot 参数。

开工此子单元时，先从当前 source/page incidence 上界确定完整 stream bytes、segment 数和每页完成策略。必须保留现有每帧页准入/待完成语义；若需要新增按字节准入/延期完整页，则单独声明更新时延变化和公平保底，不能作为完全等价调度偷偷启用。过大页/容量不足的完整处理规则未闭合前，不切换生产，也不靠截断 incidence 做出漂亮计时。

N3.1/N3.2 不等待 N3.3 结束才实现；N3.3 的详细数据 ABI 留该子单元开工时依据实际代码设计，避免现在编造可容纳任意场景的全局 append 容量。

## 7. N4：主视线介质传输重构

### 2026-11-14 开工细化：联合传输而非独立雾层叠加

源码核对：`FogView`现有4×vec4/cell只是sigma与solar/sky/local incident；`CloudView`已经按真实球壳相交生成32节点透明prefix，但opaque边界在`EnvironmentResolvePass`仍会调用完整`cloud_to_depth/cloud_segment`。classify的5°全域cut与SSSR离屏incident二次查询均仍存在。以下细化覆盖本节原先“两张fp16雾图”的存储假设，不改变现有云density/secondary/phase/air宏步预算或render scale 1.0。

| 单元 | 生产切换与完整语义 | 不采用的简化 |
| --- | --- | --- |
| N4.1 相机联合prefix | FogView当前incident完成后，用现有Takram/Bruneton/Godot本地联合transport原核沿16px相机列前向积分，48个对数距离节点发布RGB L/T；云/雾/空气重叠在同一Beer步，不相乘两套已累计HDR。零雾不分配；near首段从0开始，far之后仍走原真实区间。含local box的profile不分配/查询列prefix，保留精确box边界的既有joint积分。 | 不把已积分fog叠到含cloud/air的结果，不把沿ray距离当海拔，不对任意反射方向查询相机prefix；不让16px列漏过薄box |
| N4.2 终点消费者 | 相机终点优先消费prefix加节点内partial；opaque无邻域支持的像素由GPU compact队列在独立compute完成原完整终点transport，Resolve只合成。透明保留既有32节点完整页与overflow direct路径，先接相机prefix，超范围不截断。 | 不在普通Resolve内嵌heavy marcher；不把prefix容量不足替换成最近天空；不降低透明层数或删overlap |
| N4.3 逐像素时域 | 移除5°统一拒绝，沿实际投影/代表深度迭代定位历史；保留age≤3、wind仅cloud、opaque端点、prefix-current、逐tap资格、L/T独立variance clip与parallax repair；真正cut仍由View reset控制。 | 不只删除angle条件便声称正确；无效UV/W/深度与新生域必须current/repair |
| N4.4 反射 | 合并incident投影/查询，太阳与sky只在离屏更新一次；每介质HG与原16步/box边界/height support保留，沿反射自身方向积分。 | 不复用相机累计L/T，不降ray/介质采样数，不将本地profile称完整Godot fog移植 |

存储/成本：prefix使用现有Fog frame buffer尾部的FP32 2×vec4/node，而非未曝光fp16；1080p为120×68×48×32=12,533,760B/role（最多3个真实在途角色），消除HDR溢出且不增加全消费者binding；weighted-depth/weight存原有w通道。node内partial与16px列重建是明确froxel离散适配，不称原逐像素积分bitwise等价。终点repair两张全率rgba32float临时L/T（66,355,200B@1080p）和4B/pixel有界queue（8,294,400B+32B保留header），FP32避免相对原Resolve的未曝光结果新增half量化/溢出，无新增history/readback/submit；最坏全屏repair可合法执行，不能靠缩队列漏像素。0/50/100%repair均支付分类、两次产品写读与临时容量，只有真正修复工作indirect；若实测不赚需公开裁决，不用降scale或减少画质掩盖。prefix理想节省重复near积分，far/全云工作不凭空消失；零雾与含local box不收prefix分配/dispatch税。含box的旧near重复积分、全云天空路径仍是明确剩余成本，不写成已轻量化。

来源：Godot MIT `876b290332ec6f2e6d173d08162a02aa7e6ca46d`完整`volumetric_fog_process.glsl::MODE_FOG`的按列Beer前向递推；Takram MIT `b012ad06d858fc035d88aacfd73f092f93c994e4`的`cloudsResolve.frag::{getClosestFragment,temporalUpscale,temporalAntialiasing}`和既有variance核。2026-11-14重新在线读取完整shader，原件在`.local/research/n4-weather-2026-11-14/`。Godot scalar extinction/view-Z/整个RD宿主不适配本项目RGB/实际ray/重叠云；忠实复用其Beer递推内核、既有完整joint transport与Takram具名clip，队列/相机prefix寻址/迭代重投影为Local adaptation，不伪称上游整体port。

保留 RGB extinction/source、真实 fog volume 和 cloud shell 支持、太阳相函数、局部光与 VSM、光学合成顺序，不将同域雾/云分别独立积分后简单相加。

1. 在现有 FogView 系数/incident 后新增主相机射线 prefix。按当前网格深度边界积分 RGB L/T，每列一次前向遍历；本轮选两个FP32 vec4/node存于buffer，避免将彩色透射率压成单alpha或未曝光HDR溢出。
2. 1080p、16px 网格、48 切片时 120×68×48=391,680 cell；本轮约12.53MB/role，完整prefix写入与消费流量单列；不再按已撤销的6.27MB half假设记账。
3. opaque 与沿相机 ray 的透明终点查询 prefix，加所在 cell 的 partial segment。网格外远高度雾和局部 box 边界有完整有界求值，不能夹成最后一层漏掉剩余介质。
4. 云与雾按真实相交区间组织工作；先判断当前 opaque/透明终点是否穿过云区间，真正需要云内深度的终点进入现有按需 prefix。不能用 endpoint distance 与云底海拔直接比较。
5. 深度边界不在普通 full-rate Resolve 内联 heavy marcher。将确有需求的云内细化放入显式紧凑任务，先发布结果再轻量合成；prefix 溢出、全屏在云内等 worst case 必须定义完整能力与成本，而不是静默选择最近天空颜色。
6. 云时域使用可靠的 per-pixel reprojection/当前深度资格代替 5° 全局拒绝；保留真实 disocclusion、wind/cloud-hit 和无支持 repair。先提高有效历史覆盖，再考虑合并队列，不能只删 repair。
7. SSSR/折射 ray 共享系数与 incident，保留自身方向下的有界积分。相机 prefix 不能代替任意反射线。消重复 incident 查询、共享节点变换是第一步，选择更低反射介质采样率属于显式新算法 profile。

Godot `MODE_FOG` 的前向积分是拟移植内核；Godot 标量 extinction 适配本地 RGB、球壳/高度/有限 box 及大气联合域，需要保留本地多介质语义。不能将本地原有 incident reuse 称作已移植整个 Godot 体积雾。

## 8. N5：FSR/AO/深度与输出收敛

### FSR

- 首先提取 history 四个 wx/wy，保留当前精确 Lanczos 核、中心 min/max deringing 与求和语义。
- 三层存活的 Shading SPD 在一个 bounded workgroup reduction 中生成；保留 FP32 scratch→下一层的数值路径，避免意外改成使用量化 rg16 输出继续累计。跨工作组依赖使用必要 dispatch 边界，不用全局 spin barrier。
- 再按固定 AMD revision 选择真实的 **Lanczos LUT permutation** 作为完整独立数值适配单元，包含 LUT 生成/采样、clamp、deringing 和 history invalidation。比直接拿 upsample 的 polynomial 填 history 更有明确来源；不会称它与精确 sin bitwise 一致。
- shader-f16 只用于已有 donor 支持的颜色/权重路径；坐标、深度、motion 和需要范围的累计保留正确精度。没有 shader-f16 的设备继续同一算法的 f32 能力实现。

### AO

- `xegtao_temporal` 的 affine normal inverse-transpose 不再每个半率像素做一遍。现有 `view_geometry_instances` 按实际消费者增加所需当前→上一帧 normal transform/有效性，AO 从 FrameInstance 读取；按需分配/增量 field，不无条件扩大所有全局 Instance 记录。
- temporal 3×3 current signal/guide 使用一次 10×10 workgroup halo，保留原几何资格、四相位和完整 lineage。
- 完整单元目标是将 scalar AO 全率 reconstruction 移入真实 Surface consumer，删除 full AO intermediate 和独立 resolve。第一步复用原 resolve 数学；再利用已有几何位置/法线简化权重时，明确它是重建算法变化，单列轮廓与薄物体质量检查。Directional/debug 若有实际跨 pass consumer，才保留相应显式输出。
- 不直接读取 Surface 之后产生的 Seed，不压缩 lineage 为单 hash，不省掉 motion/previous plane 语义。

### 深度与输出

不直接把 rg16float 主 HZB 绑定给需要 r32float 的 SSSR，也不把 AO view-Z 加权预滤波视为 max-Z。只在实际格式/坐标/归约相同处共享读取和归约；二次 HZB 已有条件 dispatch，继续保留。

Bloom composite 融入 Present，保留色彩、曝光与 tone-map 顺序；参考实现若有 fp16 中间量化，等价路径显式模拟该数值边界。RCAS 不能跨过曝光/Bloom 随意换序；要融合时仍处理原来作用的 HDR 信号。

CPU 配套处理在各模块同步完成，不另建巨大“全引擎缓存层”：稳定 binding 元组、预置 mip uniform、移除 steady-state 小数组和无效 validate。反馈 wanted/used、退休与上传的职责保留，不以“本帧没 miss”暂停驻留保护。

## 9. Cost Card 与结果边界

| 单元 | 新增成本 | 主要删除成本 | 0/50/100% 情景 |
| --- | --- | --- | --- |
| Tile cache | descriptor精确shared、每有效lane一次hash/atomicMin与完整key比较、uniform barriers | mixed Tile 重复恢复；0 persistent bytes/新 pass | 以可复用恢复工作 S、管理税 H 计：`-H / .5S-H / S-H`；uniform Tile 使用低成本特例；碰撞完整miss，零复用税必须进完整kernel |
| 方向光阶段 | N1.3 r32 校核，N1.4 最终 rgba16 8 B/pixel；1080p 最终临时 16.59 MB、写读 33.18 MB；position-only 恢复、一个 pass | opaque 材质内 VSM/大气/云太阳查询核与绑定、Solar buffer copy/half 解码 | 仅按变化后的整个方向光+Surface 组合核算；低贡献场景可能增加查询，不能预付 occupancy 收益 |
| IBL atlas | gutter、packing 空洞、元数据；发布时额外 border 计算 | 每 logical mip 四 load→一次过滤；太阳 buffer copy/half 解码 | 无 coat/有 coat/多次环境 consumer 分别算；硬件 sample 不是零带宽 |
| SSSR | 小固定候选临时值、必要 compaction；能力元数据 | 重复 metadata/identity read，Base 二次分类，不可能出现的 coat 工作 | 全 dense Base 仍保留必要 trace；稀疏收益不强套到 98.68% 覆盖场景 |
| VSM | shared receiver/job bindings、dirty 索引与压缩 | 独立 opaque receiver 读、无关 caster 展开、部分空命令 | dirty=0/稀疏/全域更新均覆盖，不能只有静态赢家 |
| Fog prefix | 两个 RGB 光学产品，当前网格约 6.27 MB，前向积分 | 主视线多个消费者的重复长程积分 | 雾弱/少 consumer 可能不赚；关闭雾时无产品，强天气测 worst case 和边缘 |
| AO/output | 有界 halo、按需 transform field、Surface 局部重建 | 重复矩阵/邻域加载、full AO 中间图、Bloom terminal 写读 | 不能将减少一次写读等同整个效果消失；合并后检查 Surface 寄存器净成本 |

各模块实际 bytes、samples、ALU、atomics、barriers、pipeline/dispatch、peak/retired working set 写在实施记录。这里的 25%–35%、30%–45% 是研发目标，不是 source 推导的保证区间。最终收益不按卡片相加。

原生 Bistro/Dungeon 主基线固定全部可复现参数；Bloom/天气/透明按实际开关另列组合。历史 Dungeon 的温控异常、M4 老版本和不同硬件数据不混成一条 before。不同 scale 的结果留后续，不参加本轮赢面解释。

## 10. 来源与复用安排

本轮已搜索并阅读下列固定源码相关阶段；本地研究快照在 `.local/native-performance-design-2026-11-14/reference/`。这里只记录设计用途，不提升新 adoption。

| 来源 | 固定 revision / license | 本地使用与边界 |
| --- | --- | --- |
| Wicked Visibility | `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT；`visibility_resolveCS.hlsl`、`visibility_shadeCS.hlsl` | Reference：uniform/divergent Tile、材质 bin 与几何/光照消费；不照搬 bindless/Wave，不宣称 16 槽缓存来自该文件 |
| Forge / DAIS | 已有 ledger 的 Forge `cd5046893faba2dc7869243873bf01f02a6f0df9` / Apache-2.0 | Reuse 本地 `winner_interpolation`；仍是本地 HomogeneousWinnerInterpolation，不恢复旧全局字典 |
| Bevy VSM | `fd98063564218bd210308675602a3e9643014c31` / MIT OR Apache-2.0 | Reuse 当前采样内核、PCSS/PCF 支持与 phase；新 Shadow Resolve 只是新调用位置/owner |
| Timberdoodle VSM | `1987cf3b8ddda42585d2470bb5806efbc96c6cae` / Apache-2.0；已读 `invalidate_pages.hlsl` | Reference only：局部页影响域；dirty 层次选择/stream 开工前再读完整对应 producer/raster 闭包，不从孤立失效函数声称已移植调度 |
| Godot fog | `876b290332ec6f2e6d173d08162a02aa7e6ca46d` / MIT；`volumetric_fog_process.glsl::MODE_FOG` | 拟移植前向 Beer 积分；RGB、有限体积和联合大气由本地适配明确覆盖 |
| AMD FSR3 / SSSR | `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` / MIT；`ffx_fsr3upscaler_reproject.h`、`sample.h`、host LUT、`ffx_sssr_classify_tiles.h` | FSR 拟复用完整 LUT permutation；SSSR 当前 trace 继续复用，candidate/合并分类为 Local；variance-guided 单元需要完整 copy/variance/denoiser 适配 |
| Unity Screen Space Shadows | [官方原理说明](https://docs.unity3d.com/cn/6000.0/Manual/urp/renderer-feature-screen-space-shadows.html) | 架构 Reference only，不复制 Unity 源码/不声明 license adoption；性能由 EEngine 的新增产品净成本决定 |

每个大模块开工再固定完整移植文件/函数和实际本地映射，选择的 profile 不暗中删步骤。设计时尚未实施的 future 子模块不提前制造完整 ABI、oracle 或 adoption 状态。

## 11. 实施纪律

按执行计划逐单元闭合：新 producer→全部直接 consumer→bindings/reset/capacity→submit/abort/retry/retirement→原子切换→删除旧 production 依赖。可以用 Git revision 做同场景比较，不在 production 长期保留 A/B owner。

小改期间只做相关编译和必要的局部语义检查；大单元连通后集中做新鲜 build、最小真实 GPU 数值/生命周期、画面与粗成本。正式规模、组合 P50/P95 和 peak 在集成阶段集中验证。既不能每个 patch 重跑全 Renderer 拖慢重构，也不能把已发现的画面错误/容量漏工作留给“最终集成”。

完成这轮原生重构并给出同条件结果后，再建立 0.7/0.5 档位；该后续阶段重新评估瓶颈和质量，不改写本轮的 1.0 成果。
