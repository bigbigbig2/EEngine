---
state: current
verifies:
  files:
    - docs/design/eengine-native-scale1-performance-reconstruction-2026-11.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/surface
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/reflections
    - engine/src/render/vsm
    - engine/src/render/environment
    - engine/src/render/ao
    - engine/src/render/passes/fsr3
    - engine/src/shaders
---

# 原生比例 1.0 性能重构：执行计划

2026-11-14；设计与源码基线见[设计](../design/eengine-native-scale1-performance-reconstruction-2026-11.md)。N1已提交`8b64b761`，N2裁决`f56b2a90`，N3代码`16f1556c`；当前授权先细设计、再连续实施N4.1→N4.2→N4.3→N4.4，结束停在N5边界。P编号只作报告映射，阶段结果不得混淆正确性与收益。

## 1. 执行顺序与模块边界

唯一执行顺序为 **B0 → N1 → N2 → N3 → N4 → N5 → I0**；S0分辨率档位在后。P01～P12仅为外部报告映射，不定义阶段、施工单元或关闭条件。第7～9节是日期化实施证据，不覆盖本节当前顺序。此前授权的SSSR/FSR子范围已提前完成，不追认为整个N2/N5完成。

| 顺序 | 单元 | 实际交付/切换 | 状态 |
| --- | --- | --- | --- |
| 0 | B0 原生基线 | 固定 scale 1、完整场景与真实效果；保存当前图、参数、资源与短 GPU 样本 | Bistro已采集，按用户要求缩减并停止；见本机报告，非全部场景/生命周期资格 |
| 1 | N1.1 提前 Tile 产品 | 从 NativeSurface late binding分离bins；最终Visibility后发布，Surface不重复编码 | 已切换；每extent/publication至多8个真实资源角色bindings，fence/abort/retry/device loss合同与真实Renderer通过 |
| 2 | N1.2 流式属性前端 | position-only setup、按真实CXY需求流式恢复、uniform广播 | `f4ebd2f3`已实现并验证；mixed跨像素字典两种机制已否决并删除，不再开第三轮缓存试验。mixed重复position/coefficient恢复仍存在，不冒称已消除 |
| 3 | N1.3 opaque方向光解耦 | position-only独立producer、全率产品、全部opaque材质与debug切换 | 已切换；R32对照和真实宿主验证见第3节。没有跨入N3 VSM工作生成 |
| 4 | N1.4 环境采样与太阳产品 | gutter atlas、fenced SkySet pool、原太阳LUT纹理、旧复制和目录段退休 | 已切换；旧Solar copy/软件采样已删除，透明保留世界查询。硬件过滤误差单列 |
| 5 | N1 集中关闭 | Surface＋方向光组合、生命周期、资源上界与一轮同条件成本 | 已按修订范围收口；Bistro原生整帧32.229ms，相比直接before降4.2%，相对B0累计降20.7%。性能目标未全达成；停在N2，不开启新缓存试验 |
| 6 | N2 SSSR（P07） | N2.1/2已提前完成；N2.3稀疏history/几何halo完整接通并验证后因成本失败撤出 | N2.3已否决本次具体机制，不冒称整个N2达成；生产保持N1提交时的有效SSSR，不改ray预算、不自动N2-A或开启第三轮试错。结果见第4节 |
| 7 | N3 VSM（P03、P04） | N3.1 receiver/Tile合流、N3.2 selected-dirty层次拒绝、N3.3 resident pulling已切换；完整CSR incidence、MASK/PCSS/fog/透明语义保持。N3已完成并停在N4边界 | 不采用错误的triangle/page union压缩；chunk仍按完整incidence预算分段，后续只在新N4授权后继续 |
| 8 | N4 Weather（P05、P06） | 四个子单元主体已接通并集中检查；local box保留精确积分、不走粗prefix，未宣告N4全量完成或净加速 | 相机联合prefix→显式终点repair/轻Resolve→逐像素时域→反射incident；scale1，停在N4剩余交付，不跨N5 |
| 9 | N5 FSR/AO/输出（P08～P11） | 精确权重与三层SPD已提前完成 | LUT/f16为待验证profile，非已实施；剩AO transform/halo/重建、联合深度交通、terminal与CPU。不同语义的HZB/SSSR/AO深度不能直接共绑 |
| 10 | I0 原生组合资格 | 同条件 scale 1 GPU/CPU P50/P95、图像、峰值和运动 | 最终集中运行 |
| 后续 | S0 分辨率档位 | 依据新基线设计 0.7/0.5，不记入前面收益 | 延后，未设计细案 |

N3代码已提交，当前授权N4.1→N4.2→N4.3→N4.4连续实施，接通后集中验证；不自动跨N5，不再追加P阶段、Q阶段或局部缓存试验。N2空域全扫目标仍未达成，不因后续阶段追认为完成。

### N1当前决策与剩余交付

| 单元 | 已完成 | 已否决／撤回 | 替代方案 | 剩余交付 | 报告映射 |
| --- | --- | --- | --- | --- | --- |
| N1.1 | 提前Tile、有限角色bindings、原Seed唯一writer与fence | 每帧重建整组state | 稳定extent/publication与资源角色复用 | 无本单元剩余交付 | P01、P11 |
| N1.2 | 流式属性、真实neighbor需求、128B setup、原插值/normal数学 | mixed代表扫描与hash字典完整kernel负收益 | 保留单primitive广播与精确逐像素路径；不再追加缓存设计 | 将mixed位置恢复残余成本随N1结果公开，不列为已省工作；不以新缓存阻塞后续结构切换 | P01 |
| N1.3 | 独立全率方向光、opaque材质与debug消费、R32校核、abort/retry/NPOT resize | 首次RGBA16联合尝试负收益，已撤回；同核早查询不再为opaque生产路径 | 完整VSM原核独立producer＋FP32联合产品，BRDF/微遮挡留材质 | 跨设备与所有VSM边界正式资格归I0，不重复本机矩阵 | P02 |
| N1.4 | atlas全部filtered consumer、scratch退休、fenced pool、太阳原LUT与目录收缩 | 旧软件oct过滤与旧图常驻、太阳buffer copy与四half软件采样 | 保留atlas；opaque和透明直接消费同一原LUT，各用自己的空间查询 | 跨硬件太阳/IBL过滤精度归I0 | P12、P02 |
| N1关闭 | 30项直接合同、真实GPU逐值与生命周期、Bistro静止/运动一轮 | 只看Surface标签／测试通过就称性能完成 | 用Surface＋方向光和整帧共同裁决，公开全部新增临时显存 | 原生1.0正式全组合、跨设备资格归I0；不把前端恢复残余或总体目标欠幅写成通过 | P01、P02、P11、P12 |

## 2. B0：有界建立基线，随后连续实现

2026-11-14实际结果见[Bistro本机重构前基线](../performance/2026-11-14-bistro-native-before/README.md)。用户要求一轮并停止长测：报告只使用各输入第0轮；七组切片取消，道路中断缺最终释放账本，不冒称通过。后续性能对比使用该报告的本机Release与相机，不自动重复三轮完整矩阵。

使用已有 performance/validation 工具，不新建 profiling framework：

- Bistro 门前高覆盖、Dungeon 同固定机位/同运动轨迹为原生主线；Sponza/living-room 做材质与尺度回归。
- scale=1、固定 output/DPR、FSR Native AA+jitter、当前 AO/SSSR/VSM profile；精确保存开关/太阳/曝光/SSE/资源上界及 source/build identity。
- 天气/透明另列固定组合；不把从未开启的效果计作关闭后“优化”。
- GPU 串行，一次静止、一段运动与恢复；检查温度/频率/系统干扰。无需为开工先跑长 benchmark 或全套测试。
- 保存 owner 时间与实际 pass/dispatch、有效恢复/Tile、VSM dirty/source、SSSR rays/lobes、主要物理容量。当前工具缺硬件寄存器 counter 时写 unknown，不制造 96–128 register 断言。

这些结果用于后面配对；不要每个 patch 重做 B0。既有无关失败保持原样，单元只处理实际受影响失败。

## 3. 第一个大模块 N1 的具体施工

### N1.1：先拆资源与编码时序

主要文件：

- `engine/src/render/surface/NativeSurface.ts`
- `engine/src/render/surface/NativeExecutionBins.ts`
- `engine/src/shaders/native_execution_bins.ts`
- `engine/src/render/program/FrameProgram.ts` / `FrameProgramLowering.ts` / bindings
- `engine/src/render/pipeline/RendererCore.ts`

步骤：

1. 让 bins allocation、settings 和 bind groups 有稳定 extent/publication 身份；frame generation 是数值更新，temporal seed/identity 角色只影响当帧绑定。
2. 在 lowering 中明确分类/finalize 的 read/write 产品边，放在 final Visibility 后；保留背景 Seed 的唯一 writer。
3. `NativeSurface.prepareFrameNow` 消费已经准备好的 execution 产品，Surface encode 只处理材质队列；删除旧内嵌执行路径和重复 binding state。
4. dense/empty/多 bin、resize/publication replacement、submit/abort/retry、device loss 直接闭合。

检查：图内 bins 只运行一次、所有像素有唯一 Seed writer、queue masks/indirect 与原始语义一致；typecheck+相关图/生命周期检查。这里不要求先完成整 Renderer 正式性能资格。

### N1.2：流式前端替代负收益局部字典（已实施）

主要文件：`native_surface.ts`、`surface_geometry_completion.ts`、`winner_interpolation.ts`、`resident_surface_reader.ts`、`native_geometry_inputs.ts` 与 descriptor workgroup bytes。

原16槽字典施工指令已被真实负收益否决，不再是当前待办；失败及完整key/碰撞/容量检查保留第8节。当前替代为`f4ebd2f3`的position-only setup、属性流式插值和真实coordinate ancestry需求。其独立24组4320标量与生产HDR/Seed对照见第9节，不重复运行不受本轮影响的属性oracle。跨mixed像素position/coefficient复用尚未实现，不将流式前端称为该目标已完成，也不再开启第三种缓存试验。

### N1.3：完整新 Shadow owner 后原子切换 opaque consumers

新增目标：`render/lighting/OpaqueDirectionalLightPass.ts`、`shaders/opaque_directional_light.ts`。同步修改 `native_surface.ts`、`native_surface_lighting.ts`、Surface descriptors/bindings、FrameProgram lowering，以及实际 debug consumers。它从当前算法构建新 lighting product，不恢复已退休的 S3 Shadow owner。

步骤：

1. 使用当前VSM sampling内核构建position-only全率shader；R32校核由测试冻结入口独立写visibility，与最终FP32产品A逐值比较，不保留production中间mask；不另造新滤波算法。
2. FrameGraph 写清内容 publication→Resolve→Surface；资源关闭条件和无几何/不接收阴影 neutral 值完整。
3. 独立输入验证 PCF/PCSS、clip/page/gutter、动态 caster、filter phase、缺页/dirty/coarse、ReceivesShadow 和负尺度。
4. 全部 opaque 材质/调试消费切到新产品，删除旧内联 VSM 生成与多余 bindings；fog/透明等保留真实 owner 的非屏幕查询，不拼回旧 opaque owner。
5. 记录新增 mask、position recovery 和查询门控差异；用 Shadow+Surface 合计与同 frame 总时间判断，不使用单标签改善作为结果。

新布局与 inline kernel 的临时比较通过独立验证宿主或 Git revision 完成，稳定 production 只留新 ownership；若最终不成立，明确撤回这一单元，不能长期保留两套生产路径或自动退回退休实现。

### N1.4：一次切换环境采样闭包

主要文件：

- `gpu/GpuAuthoredEnvironment.ts`
- `render/environment/PhysicalSkyIblResources.ts`
- `shaders/native_environment_sample.ts`、`environment_ibl.ts`、`physical_sky_ibl.ts`
- `shaders/sssr_intersect.ts`、Surface 环境绑定与其他实际采样 consumers
- `gpu/FinalPixelAbi.ts`、lighting publication；旧Solar publication owner在无consumer后删除

步骤：

1. 环境 owner 实现 atlas 布局/metadata、逻辑 mip interior 与折叠 border 的完整发布；验证 1×1/NPOT/四角/LOD 整数与中间点。
2. GGX/diffuse 采样数、HDR 与 roughness→LOD 不变，consumer 两个 logical mip 采用硬件 bilinear+原混合。
3. Authored/Physical/SSSR/Surface 全部切换；环境 set 的 abort、旧 active fence 和 pending job 不受破坏，删除无 consumer 的旧 filtered-mip 资源与手工 oct sampler。
4. 太阳原transmittance纹理直接绑定方向光阶段；最终采用RGBA32float联合产品，RGB为保留原运算顺序的完整incident irradiance、A=原f32 VSM。没有half HDR溢出或额外量化；相应16B/pixel交通全额记入成本。Surface保留BRDF和`min(shadow,micro)`原顺序；移除LUT buffer copy/软件读取并收缩directory。R32独立校核由测试专用冻结入口写出原visibility，对最终产品A逐f32比较，不在production保留中间mask。
5. SkySet 复用只发生在完整 fence 后；pool/active/job/retired 同时峰值明确有界。关闭天气/释放 view 后资源可回收。

数值检查区分硬件过滤误差与算法改变，不放宽旧核心断言掩盖 seam/错 mip；需要变更数值 profile 时写明依据与图像影响。

### N1 关闭条件

集中 fresh build、实际 Surface+Shadow+IBL 接线与几个固定机位/运动、背景/无阴影/透明共存、resize/abort/retry/释放和粗 GPU 成本。输出：相同 scale 1 的总时间、组合 owner 时间、恢复次数、mask/atlas/scratch 峰值，及未运行正式资格。到此停在 N2 大模块边界，按用户后续授权推进。

### N1 集中关闭结果

- **生产闭包：** `OpaqueDirectionalLightPass`只在有opaque Physical Sun消费者时写FrameGraph全率RGBA32float，8×8、无atomics/barrier；读取最终Key/驻留position及已发布VSM，保留采样、bias、clip与phase。每像素唯一writer先写neutral，有效winner覆盖最终值；材质读取太阳incident与visibility，自己处理微遮挡、BRDF和Seed。透明保持世界查询；未进入VSM producer及天气重构。旧太阳目录段每角色减少128KiB，删除每帧128KiB copy。无第二production路径、无新submit。
- **集中检查：** typecheck、fresh build:test、30项直接合同通过。真实Renderer同帧以冻结`af6d2925`内联查询写R32参考，同用当前太阳纹理transport，不冒称完整冻结原版。stable-PCF静止1665、运动1633、soft-PCSS静止1665个有参考的lit像素visibility逐f32一致，HDR/Seed/response/identity逐字节一致；材质编辑、encode后abort不推进Seed、retry、NPOT resize通过。太阳原LUT独立CPU bilinear对照4145个采样点，最大误差0.00026171，小于既有0.003过滤适配预算；不改插值或HDR验收容差。真实透明M2和Weather M3宿主通过；Weather首次暴露未就绪材质读取pipeline descriptor，改为读取不可变publication profile后原例通过。验证过程首轮构建陈旧、旧Solar表示测试导入及R32额外绑定fixture失败均保留`.local/n1-*`；未重跑全套、跨设备或全部旧长oracle。
- **同条件一轮：** GTX1650Ti，Bistro原包、1920×1080/DPR1/scale1、原AO/SSSR/VSM/FSR预算及6.4m路线。静止有效2045356.125像素、Base 511538.375 rays、Coat0、dirty0，与直接before一致。共1024个完整timestamp帧，静止/运动各一次；两端画面目视无明显缺几何或阴影块，不等于全场景逐像素运动一致。第9节`f4ebd2f3`为直接before，本轮未混入0.7/0.5。

| 输入 | 上版整帧Mean/P95 ms | 本轮整帧Mean/P95 ms | Mean下降 | 本轮Surface＋方向光 Mean ms |
| --- | ---: | ---: | ---: | ---: |
| 门前静止（128帧） | 33.645 / 34.210 | 32.229 / 32.899 | 4.2% | 7.278＋2.103＝9.381 |
| 道路慢速（640帧） | 34.502 / 36.176 | 33.513 / 35.717 | 2.9% | 7.328＋2.154＝9.482 |
| 道路快速（256帧） | 34.454 / 36.569 | 32.960 / 34.603 | 4.3% | 7.151＋2.098＝9.249 |

静态Surface组合为10.857→9.381ms（−13.6%），不是只报Surface单标签−33.0%；相对B0的15.023ms降37.6%。静态整帧相对B0 40.621→32.229ms（−20.7%，未到总体25%～35%研发目标）；普通提交29.79→31.07/s，非显示FPS。1080p全率产品31.64MiB；每像素一次发布＋一次读取的基准逻辑交通约63.28MiB/frame，包含有效覆盖重写与diagnostic额外读取时最坏可到126.56MiB/frame，不等于DRAM实测。账本会话峰值1021986968→1055661888B（+32.12MiB，含启动/诊断），两会话释放后Geometry/resources均0，1024个timestamp样本的camera FrameKey均匹配。没有重复猜测mixed复用或硬件spill；本地实测证明该结构净省时间，但没有减少所有几何恢复，也不是显存优化。原件、条件指纹和summary在`.local/validation/bistro-n1-closure-2026-11-14/`；采集后仅补齐透明-only需求合同和链接，不用新一轮跑分挑数。**停在N2边界。**

## 4. 后续模块的执行单元

以下固定目标和出口，不提前编造所有未来 ABI。各模块开工依据 N1 之后的源码细化。

| 单元 | 连续执行内容 | 必须删除/替换 | 核心独立检查 |
| --- | --- | --- | --- |
| N2.1 candidate | 窄 candidate reader→四个固定槽→同 support/tie-break→最终 receiver | 嵌套重复 receiver/identity 加载 | NPOT、等深 tie、异 identity/法线、base/coat threshold，独立穷举小块 |
| N2.2 workload | 准备+Base classify→indirect args；program coat 能力→既有 base 布局 | Base 独立二次分类；无 Coat 能力的分配/链 | 动态图保守能力、完整输出、abort/profile 切换与旧 history 退休 |
| N2.3 sparse history | 已完整施工/验证；稀疏队列＋geometry halo及删除halo后均成本失败 | 已撤出全部试验production与失效表示测试；空work全域成本仍在 | 20帧精确新旧GPU对照、Coat退出/新生/halo/abort，生产闭包与原生一轮；没有第三轮重设计 |
| N3.1 demand | opaque receiver 数学合入早期 bins→原 VSM 扩张/准入；fused/standalone逐值等价 | standalone opaque 全域扫描（仅compact、非诊断路径融合） | N3独立GPU：PCF/PCSS、weighted score/minimum depth、malformed generation、Tile histogram |
| N3.2 dirty work | selected allocation构建fine/coarse pyramid，node/group/cluster fail-open reject | 无关 caster 的 source 展开 | N3独立GPU 2056球体含空dirty、gutter边界；实际离屏caster/alpha/abort/retry通过 |
| N3.3 stream | 40B驻留header、resident vertex/triangle/attribute pulling，完整triangle/page CSR与间接draw | 256×attributeVec4/source payload副本 | resident VSM geometry fixture：MASK/mirror/gradient/product/clip-distance/polygon/abort/invalid/chunk边界；GPU证据仍为局部闭包，不宣称大场景净FPS |
| N4.1 prefix | 固定 Godot 积分核→RGB/本地域适配→发布 L/T | 主视线重复长积分 | 独立均匀/分层/重叠介质解析对照、HDR 范围、near/far、局部边界 |
| N4.2 consumers | opaque/透明 camera ray 查询→云终点真实 demand→轻 Resolve | 普通 Resolve 内联 heavy fallback | 云下/云内/云外、不同高度、透明多终点、prefix 溢出与全云 worst case |
| N4.3 temporal | per-pixel reprojection→必要 repair→有界队列 | 一刀切 5° reject | 快转、平移、wind、disocclusion、history 有效覆盖与 P95 |
| N4.4 reflected | 共享 incident/系数、消重复读、独立反射线积分 | 重复 incident 查询 | 任意反射方向、screen 外、相函数、薄 fog volume；禁止误用 camera prefix |
| N5.1 FSR | 精确权重预算→三层 SPD 融合→独立 donor LUT profile | 循环冗余、确实存活的中间写回 | 常量/冲激/HDR/边界、phase、deringing、reset/pre-exposure，真实 GPU |
| N5.2 AO | 每 instance motion-normal 预计算→shared halo→Surface reconstruction | 重复 inverse-transpose、邻域 read、无 consumer 的 full AO intermediate | 四相位、affine、lineage、薄物体/轮廓、directional/debug 真 consumer |
| N5.3 output/CPU | Bloom terminal→Present、稳定 mip uniforms/bindings、frame role 组合复用 | terminal 中间图、小瞬态与重复 prepare | HDR/exposure/色彩/量化顺序、resize、capture、abort、steady-state CPU |

### N3 当前连续施工边界

1. Native compact bins classifier与完整opaque receiver数学合流，原64lane→8×8坐标映射精确保留；同一次Key读取，VSM reset/支持扩张/coarse/transparent/media/score与reuse仍归原owner。dense/empty或显式诊断保持实际必要的独立receiver，不为融合新增全屏bins。VSM关闭无新增绑定。FrameGraph以新Seed版本连接consumer，不允许双writer或漏执行。
2. ShadowGeometry在实际selected dirty allocation后构建已有fine/coarse pyramid，GPU node/group/cluster保守拒绝，沿光源轴挤出，不用main HZB/SSE；空dirty不进source展开，但保留既有需求/驻留生命处理。原逐source精确dirty AABB测试仍作为更紧后段，非两个owner。约11.5KiB/domain＋336B constants，一个64lane dispatch，零新像素产品/history/submit。
3. 将source完整属性准备改为40B驻留source header，triangle/page CSR保留完整page mask与prefix；vertex/coverage按原resident地址、原矩阵/normal/导数数学读取。scratch上界仍为`sourceCapacity × (header + 128 × maskStride + bins × 16)`按预算分segment，页在全部segment完成后才commit，不改变页预算/延期语义。去掉256×attributeVec4/source副本，不以遗漏incidence或限大三角换成本；逐segment所有draw均GPU indirect。WebGPU无draw-count，不宣称任意工作只剩一个命令。

来源研究固定Timberdoodle Apache2 `1987cf3b8ddda42585d2470bb5806efbc96c6cae`，完整核读`gen_dirty_bit_hiz.hlsl`、`cull_and_draw_directional_pages.hlsl`、`cull_and_draw_pages_shared.hlsl`，研究原件`.local/n3-sources/`。沿用已有selected-domain/query和SAT，不移植task/mesh/wave/Vulkan执行模型、不引入micro/large triangle裁剪。Sundial MIT `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d`原page clip组织与本地完整polygon fallback保持；绑定/CSR/segments属于Local，收口再记录实际consumer与成本，不预宣告adoption/收益。

### N2 实施与成本否决

N2.1候选窄读取、N2.2 Base合流与Coat能力范围已完成，不重做。N2.3曾完整实现分类→actual denoise队列→indirect Temporal/Spatial→history/退出清理。每Tile角色mask包含各lobe双缓冲history和共享Temporal scratch，队列覆盖当前active、旧history与旧scratch并集，空域退出最终零dispatch；mask只随真实GPU提交执行，abort不推进，不能遗漏上一帧Coat。args同时发布trace/denoise二维indirect，没有新pass/submit。这是**已撤出的试验**，当前生产不保留mask、队列、额外counts/args或A/B开关。

第一版额外协作加载100个24B Surface＋16B identity halo，共5608B shared（含已有color/归约），保持tap顺序/完整identity/曝光/候选接受；previous任意坐标独立查询。第二版删除geometry halo，并将active标记放入队列高位，去掉consumer每像素原子归约及其barrier，仍是同一稀疏调度。两版均通过冻结`8b64b761`的完整runtime/ABI/classify/prepare/temporal/spatial/composite/intersect独立GPU对照；共享未改数学helper与noise资产，不称所有依赖完全冻结。

Cost Card：试验新增8B/Tile＋4B队列count、counts＋4B、args＋12B，1080p low-rate共65300B，无新增像素history。0/50/100%存活并集只省去噪workgroup，不省分类/trace/finish；全密集仍支付queue/mask、原子、indirect寻址。几何邻域576→100次共享预取在理论带宽上有利，不代表真实kernel便宜。所有新增资源和协商能力随撤出删除，当前不收零收益管理税。

集中结果：6项SSSR合同、`native-phase12`候选/数值、真实`sssr-phase12-production`（材质0→非0 Coat、abort/retry/resize）通过；新旧20帧HDR、Base/Coat radiance/statistics逐值一致，包含低/全率、曝光、identity、NPOT、跨Tile薄覆盖、空域、移动需求、Coat退出及重现。第一轮WGSL保留字`active`编译失败、缺feature与增加counter后的旧fixture断言失败均保留，修根因后原例通过，没有放宽容差。未跑全套或重复不受影响GPU作业。

同机1025×513、low-rate、双lobe、同ray预算，一窗口8timestamp帧的Temporal＋Spatial合计：

| 当前有效覆盖 | 原dense ms | geometry halo版 ms | 删除geometry halo版 ms | 裁决 |
| --- | ---: | ---: | ---: | --- |
| 100% | 1.628／1.627 | 1.944 | 2.009 | 两版均负收益，不能留常态热路径 |
| 25% | 0.468／0.495 | 0.554 | 0.579 | 两版仍慢，不能泛称“稀疏就快” |
| 0% | 0.199／0.201 | 0.125 | 0.128 | 空域有收益，但不足覆盖常见非零成本 |

两列原dense分别为对应窗口，不将跨窗口细差作因果。原因只可确认队列/consumer寻址及共享/存活组织的完整成本超过收益，没有硬件register/spill证据，不猜精确瓶颈。不为保留优化再加GPU/CPU模式选择器或第三种变体。

Bistro geometry-halo版同pose、1920×1080/scale1一轮：整帧32.229→32.291ms（+0.2%，无净提升），SSSR两scope合计7.725→7.727ms（基本不变），P95整帧32.899→32.834ms，不拿单轮P95变好掩盖mean。有效2045356.125像素、Base511538.375 rays/Coat0不变；释放后Geometry/resources均0。这个数字只属于已否决revision，撤出后production源码逐文件回到`8b64b761`，不为相同源码再跑Bistro或运动一轮。N2此次**没有新增生产性能收益**，N2.3目标未实现；保留既有N2.1/2成果，停止本次试验，不跨N3。

原件`.local/n2-*.json`、Bistro`.local/validation/bistro-n2-2026-11-14/front/`及试验patch`.local/n2-rejected-sparse-denoise.patch`保留；patch不包含未跟踪新增文件，关键shader另存`.local/n2-rejected-denoise-work.ts`，冻结reference在`.local/sssr-n2-reference/`。试验专用入口/测试随已否决ABI删除，不恢复retired owner；生产仍由现有fixed-rate owner承担HDR、history、abort/retry/resize和精确身份语义。撤出后fresh build:test、6项合同及8项真实GPU算法检查通过；生产源码与`8b64b761`逐文件无diff。

来源：复读固定AMD MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`的`ffx_sssr_classify_tiles.h::ClassifyTiles` denoiser Tile compaction和`ffx_denoiser_reflections_reproject.h::Reproject/InitializeGroupSharedMemory` queue/halo组织；本地快照SHA与已有来源账本不变。Reference＋Local试验已撤出，不提升AMD adoption，也不因失败否决上游完整算法。N2-A variance/copy是不同profile，未授权切换。

N1.4 的方向光场 fp16/硬件过滤是本设计已明确的数值适配，先由 N1.3 f32 核对算法，再单独报告适配误差及组合成本。N2-A variance-guided tracing、AO 新权重、反射介质低率、进一步压 R8 等改变采样/质量的方案单独形成 profile 单元，再按实际授权实施；不提前混入同条件结构成绩。它们也都可以在 scale 1 下工作，但不因分辨率相同就自动等质量。

## 5. I0：最后集中比较原生结果

比较固定 B0 场景/相机/效果/预算/scale 1；使用当前 fresh build、同硬件稳定运行条件、串行 GPU。静止与运动均有配对窗口，报告整帧与组合 owner 的 P50/P95、CPU busy、有效工作计数和 active/pending/retired/driver 可见峰值。

需要展示四类结果：

1. 原生全效果更便宜的实际证据；不能仅展示 Surface 标签或 pass 数下降。
2. 正确性/画质保留，以及硬件过滤/LUT 等明确数值适配的差异。
3. 零复用、全密集、全 dirty、云内等 worst case 的成本和资源上界。
4. 未达研发目标的单元、原失败、尚未运行的验证和下一次真实改进点。

不把所有卡片估计相加，也不把旧热降频数据当清灰后的 before。没有达到约 25%–35% 的整帧研发目标时如实记录；该数字不替代正确性检查或变成可以删工作达到的断言。

## 6. 本次设计轮实际完成

- 已重新核对当前相关 producer/consumer 和 NativeSurface/SSSR/VSM/Fog/FSR 热路径。
- 已研究固定 Wicked、Godot、AMD 源码及当前本地算法闭包；研究快照与 SHA-256 位于 `.local/native-performance-design-2026-11-14/reference/manifest.json`。来源声明见设计和既有 porting ledger 的本轮条目。
- 已将 scale 1 优先、主要结构改动、单元切换及删除范围落实为本设计/执行对。
- 上述条目是设计轮事实；后续实现与失败状态以第7节和第1节状态表为准，不能继续引用为“当前未开工”。

## 7. N1首次实现与负收益（2026-11-14）

基线提交为`fca96b17`；本节保留第一轮失败，不代表最终生产状态。GPU采集保持同Release、1920×1080、scale1、门前固定pose；每个revision仅一轮，不是多轮统计资格。

| 状态 | Command Mean/P95 ms | Surface kernel mean ms | 新方向光 mean ms | 普通提交/s |
| --- | ---: | ---: | ---: | ---: |
| 优化前第0轮 |40.621 /41.157|15.023（Surface stage含bins为15.431）|无|24.69|
| 联合方向光+缩窄局部缓存+atlas尝试 front-r3 |41.370 /41.943|13.569|2.434|约24.08|
| 首次撤回方向光后的旧组合 front-final |42.778 /43.254|17.453|无|约23.52|

原始数据在`.local/validation/bistro-n1-after-2026-11-14/`；`front`与`front-r3`、`front-final`保留完整窗口，`front-r2`的scope ID冲突失败保留。当前组合比基线Command均值约增加5.3%，没有达到研发目标。不能将联合尝试中的Surface下降单独作为收益，也不能用不同revision的差值当严格孤立方向光A/B。当前组合errors/sourceChanged为空，资源与Geometry释放账本为0，但不证明完整图像或算法数值等价。

本次执行偏离：未先完成N1.3的r32独立数值校核就接RGBA16联合场；没有完成N1.2要求的16/17/64-key独立GPU验证、无收益成本卡和能力缩容；N1.1仍每帧构造bindings，Surface轮换身份仍重建state；atlas保留中间filtered/diffuse资源；pool只覆盖部分回收，mapped uniforms仍分配。上述属于实际未完成，不归为“只欠最终集成”。

该旧revision的11项Surface合同通过、typecheck/build:test通过不提升性能资格。旧`native-surface-resource-profile`因退休ABI模块缺失未进入执行；`native-surface-product-production`进入真实生产绘制后停在历史硬编码concurrency16断言（当前队列4），未改生产并发或放宽断言冒称通过。此后已获第一、二阶段连续实施授权，实际新结果如下；旧失败不追认为已修复。

## 8. 第一、二阶段连续实施（重新授权）

### 8.1 实际生产切换

- `NativeExecutionTiles`独立拥有bins/Seed settings与提前编码，lowering在最终Visibility后发布，Surface只读。每allocation有限8组bindings、Surface有限8组资源角色；role复用不重建pipeline/profile，settings只上传新值。多次复用同一snapshot的退休由逐次fence计数保留，abort不发布、resize/scene release/device loss按真实owner清理。
- `surface_geometry_completion`只移除program无需求的UV/color/uv2字段；position/normal/tangent及所有插值、显式导数保持现有精度。**mixed Tile缓存的两种实现已移除**，只有既有uniform primitive广播；没有保留隐藏开关、旧新owner混接或测试专用fallback。
- `PhysicalSkyIblResources`直接运行完整GGX/diffuse核写gutter atlas；authored原filtered/diffuse图在pack后只作scratch，GPU完成退休。Surface、SSSR intersect、EnvironmentResolve全部filtered consumer硬件过滤；raw radiance仍为SurfelGI真实产品。SkySet总角色上界16、完成fence后pool最多4，未完成/取消job销毁；每set各mip/stage uniform复用，urgent多分块不会别名覆盖。
- SSSR候选四个窄读后局部support/tie-break，最终receiver只读一次；Base分类/完整初始化/队列compaction并入prepare。publication输入能证明Coat为0才选择base24B/pixel；参数非0重建相应profile，未知图保留Coat，非GPU读回控制。Coat真实存在时保留完整独立分类/trace/history链。
- FSR精确4横/4纵Lanczos权重提取；真实消费三层Shading SPD一个dispatch、5120B shared，FP32归约留片上，删除三层FP32 scratch纹理与后续无消费者层。保留原加法次序/NPOT clamp/half输出边界；未开启polynomial/LUT/f16。

### 8.2 集中验证与失败保留

- `npm run typecheck --prefix engine`、fresh `build:test`通过；Surface/SSSR 18项合同通过，包含同一role重复退休的未完成fence、abort/resize/release/device loss。
- `native-phase12`最终14项真实GPU检查通过：rate1/2、base/base-coat、空/混合NPOT候选packed Surface逐word一致，Base rays/counts与独立CPU选择一致；atlas1×1/7×7/16×16每组1024方向和fractionalLOD；物理GGX roughness0/0.4/1的interior/gutter逐half一致。此前缓存16项完整key/碰撞/17/64-key溢出控制通过，但该代码已因性能失败删除，不再计入最终14项。
- `sssr-algorithm`8组通过（时域身份/曝光、abort/rate切换、skinny resize、能量、GGX/depth/hit）；`sssr-phase12-production`短真实Renderer通过：6370个Base/Coat队列像素精确覆盖、HDR replacement、Coat参数0→0.7、encode后abort、retry及resize。原完整`sssr-production`暴露了关闭physical环境却准备air变体的问题，已修复实际profile接线；fixture补显式authored source并把Base队列观测迁至intersect入口，不放宽画质断言。完整长oracle未重跑，不声称全项通过。
- FSR frozen GPU products：SPD12组所有3层RG16误差0；accumulate24组误差0。`view-geometry-coverage`最终真实Renderer130实例/4视图覆盖、镜像尺度、depth/HDR通过。`weather-m3`完整IBL发布、分阶段未完成不可见、历史/abort通过。未为之后不影响这些内核的修改反复重跑全部GPU检查，各原件保留source/build identity。
- atlas硬件bilinear不是bitwise：0～约8 HDR测试范围，最大绝对误差1×1为2.98e-8、NPOT7为0.016581、16为0.021787；oracle以0.04作该fixture的绝对误差预算，不是任意HDR/跨设备的解析误差保证。固定Bistro前后及道路端点截图目视无明显缺几何/黑块/接缝；不是完整运动差分或全材质画质资格。
- 原始失败与短测保存在`.local/phase12-*.json`；WGSL hash表达式首次缺括号编译失败保留，修复后真实GPU通过；hash最终仍负收益，不以编译通过留热路径。

### 8.3 一轮原生结果：有净收益，但未达总体目标

保持与[B0](../performance/2026-11-14-bistro-native-before/README.md)相同机器、Release `0cdefe8e…a8b29`、1920×1080/DPR1/renderScale1、固定pose/6.4m道路、FSR+jitter、AO Fast、SSSR low-rate/maxRoughness0.6、Stable-PCF/SSE4/曝光5；没有关闭额外效果或改ray预算。每revision每输入一轮；为处理真实负收益发生了两次局部纠偏，不是三轮统计采样。最终道路只做timestamp replay，不重复已验证不变的重型census或20s普通移动窗口；因此没有新道路normal FPS/CPU，不能用capture开销窗口替代。

| 输入 | 原GPU Mean/P95 ms | 最终GPU Mean/P95 ms | Mean变化 |
| --- | ---: | ---: | ---: |
| 门前静止，128帧 |40.621 /41.157|35.753 /36.045|-12.0%（-4.868ms）|
| 道路慢速，640帧 |40.957 /42.205|36.334 /37.749|-11.3%|
| 道路快速，256帧 |41.462 /43.188|36.399 /38.076|-12.2%|

| 门前owner/host | 原值 | 最终值 | 解释 |
| --- | ---: | ---: | --- |
| Surface kernel |15.023ms|13.404ms|-10.8%；没有P01 mixed cache收益；atlas/needs/数据流联合结果，不分摊为单项因果 |
| SSSR完整stage |10.431ms|7.609ms|-27.1%；真实Base ray数均511538.375、Coat=0，不是减少反射预算 |
| FSR3完整stage |4.384ms|4.228ms|-3.6%；权重/SPD子范围小收益，不宣称整个FSR减半 |
| render同步CPU P50/P95 |3.380 /8.000ms|2.115 /5.730ms|角色状态/绑定联合结果，不等于全部CPU busy或单独prepare函数 |
| 普通提交/s |24.69|28.15|不是display FPS；+约14.0% |
| 资源账本整会话peak |1066092100B|1022344016B|约-41.72MiB；包含startup/profiler/readback，非纯稳定显存，driver数字另看原件 |

早期bins现归visibility stage，不能用Surface stage从15.431→13.421简单当纯Surface同口径下降；表内采用kernel scope193。有效覆盖均2045356.125，约98.64%，静止dirty=0。旧`surface.audit.recoveryEvaluations`是广播预测器，不是缓存实际counter；最终缓存已移除，不拿试验期间相同计数冒称减少恢复。

最终静止/道路errors与sourceChanged均空，1024个timestamp帧完整，camera FrameKey join缺失0，outbound/return/两端stop均覆盖。两会话release后的Geometry/resources均0；道路before缺释放账本的旧事实仍保留。采集源指纹、条件、温度/时钟/driver、截图与最小离线summary在`.local/validation/bistro-phase12-2026-11-14/{front-final,road-final}/`和`summary.json`，不将原始大JSON提交。

### 8.4 N1.2局部缓存否决记录

| 同输入试验 | Command Mean ms | Surface Mean ms | 处理 |
| --- | ---: | ---: | --- |
| 代表lane线性寻找完整key |39.651|17.383|正确，但Surface慢于B0；管理/共享live state不能忽略 |
| 单次hash/atomicMin直接映射 |50.250|28.158|更差；没有自旋/线性扫描仍慢，不能只怪O(64)查找 |
| 删除mixed缓存后的最终生产 |35.753|13.404|保留early Tile/role/needs/atlas与第二阶段，缓存代码移除 |

两种缓存负收益是本机完整kernel事实；没有register counter，原因只限定为需要进一步隔离的shared/private payload复制、barrier、分歧与大核live-state/编译器调度，不虚构精确spill。试验patch保存在`.local/phase12-rejected-hash-cache.patch`；Git只保留最终单一生产路径，不新建生产A/B。

本节为`af6d2925`检查点：约12%未达到总体目标，不构成N1关闭。当前剩余工作和唯一顺序见第1／3节；本段不再发出并行启动VSM或追加Q单元的指令。

本轮复用：Wicked固定df44c3d/MIT的uniform/divergent Tile组织为Reference，已移除的代表lane缓存为Local试验；AMD固定c6efa6bf/MIT的SSSR classify压缩和完整边界为Reference，保留本地fixed-rate选中语义，不冒称启用variance donor；FSR沿用已移植SDK1.1.4的SpdReduce4与精确Lanczos表达，片上调度/不变量提取为Local适配。既有Forge/DAIS插值、Filament预滤波和oct折叠来源不变。实际source→owner→consumer及未覆盖项见[既有来源账本](../porting/renderer.md#native-scale1-performance-design-20261114)，不扩大donor adoption或跨硬件声明。

## 9. N1.2流式前端与N1.3同核早查询实施记录

授权：提交当前有效版后连续实施。before为`af6d2925`、本机固定Bistro35.753ms/Surface13.404ms；不更改scale/反射预算/画质。设计见第1节新修订。本轮新前端/早阴影单元已接通并完成下列集中短验证，不代表P01/P02报告全量目标关闭；没有跨到VSM producer/天气。

1. 提交有效版：完成`af6d2925`，动机/范围/实际验证/未测项目已写commit正文。
2. 新opaque前端：position-only setup、属性流式插值、真实neighbor需求、轻量广播，删除生产完整corners/instance传递；所有opaque直接消费者同步切换。GI的完整corners是自身真实consumer，非生产compatibility bridge。
3. 阴影早查询＋Seed早消费：保留原query/光照算法与精度，完整receiver资格/debug/invalid写域；native材质核不再携带大包或BRDF response跨PCF。
4. 前端原数值独立GPU对照、少量合同/真实Renderer画面与生命周期集中检查；最后静止一轮与必要运动短窗，比较Surface完整kernel和整帧，不每patch跑全库/benchmark。

本单元不增加独立阴影mask、RGBA16方向光场、不启用16槽/全局缓存、poly/f16或低比例；不跨入VSM producer/天气大模块。完整来源核读本地副本`.local/surface-p0102-2026-11-14/wicked-surfaceHF.hlsli`，SHA256 `a29e88a82b91e35337f49c976d4cf30decfffc98144389c14b47338ef847a3ab`；MIT pin与路径见设计，状态保持Reference/Local。

### 9.1 代码切换与验证

- `native_surface_frontend.ts`：128B position/triangle setup、逐属性解码/原次序变换与CXY插值。`native_material.ts`从原IR coordinate ancestry发布`inputPointCounts`，只删除未被evaluator读取的neighbor输入，不改变非线性/texture-driven坐标的三点需求。uniform广播只共享setup，不共享完整instance/全属性corners；没有mixed字典/原子/新增dispatch。
- `native_surface.ts`：原VSM核移到material attributes/evaluator之前；完整contribution gate仍在太阳BRDF消费者内，额外无贡献查询不会写颜色。Seed在同一有效winner路径提前写，提交/abort仍归原Temporal owner。原late-sun分支删除；透明共享shading调用同步改为真实receiver plane，不恢复第二生产路径。Solar buffer、VSM/太阳数学、材质/IBL与half最终输出均保留。
- typecheck与fresh build:test通过。30项直接Surface/光照/材质publication合同通过，新增coordinate ancestry和center-only隔离；原`native-material-scene`另有旧测试期待默认零Coat为base-coat而失败，属于上一版能力裁剪的旧断言；`native-material-bindings`因退休`createNativeDiffuseBindings`导入失败，未恢复API或改无关测试，原失败保留。没有声称全库通过。
- `native-surface-frontend`：24组、4320个scalar与原完整geometry/CXY GPU输出一致，最大误差0；覆盖normal/tangent/UV0/UV1/UV2/color/全部几何语义、mirror/shear、W=0/负W、plane与primary position。首次报告在unmap后读取typed-array length导致scalarChecks错误显示0，随后修复报告，真实比较循环已执行，原件保留。
- `native-surface-frontend-production`：真实Renderer有normal/ORM、MASK、镜像材质与实际VSM页；同帧测试专用`af6d2925`冻结入口对照，stable-PCF静止/移动与soft-PCSS各比较HDR688128B、Seed1376256B、response344064B、identity1376256B逐字节一致。旧入口通过`node engine/tests/oracle/prepare-native-surface-reference.mjs`从Git固定revision生成，仅oracle导入，仍共享未改的数学helpers，不冒称冻结了全部依赖。无production A/B开关或旧owner。还覆盖材质修改、encode后abort不推进Seed、retry及NPOT193×129resize。`sssr-phase12-production`与真实透明M2回归通过；透明覆盖Sun/VSM、normal/coat、VT feedback、abort/resize。
- 测试原件`.local/surface-p0102-2026-11-14/{frontend-02,physical-production-03,sssr-production,transparency}.json`。独立前端/小场景同帧对照不替代全Bistro逐像素运动差分、全天气或跨设备资格；这些未运行。用户指出耗时后停止追加采集，没有重跑三轮/全库。

### 9.2 本机一轮结果

与第8节相同Release、pose、DPR1、1920×1080/scale1、AO/SSSR/VSM/曝光等预算，静止128帧，道路慢640/快256帧，每输入仅一轮。本轮静止覆盖2045356.125、Base rays511538.375、Coat0、dirty0，与before一致；不是少画像素或少射线。GPU时钟/温度/后台干扰记录在原CSV，一轮数字不具备置信区间。

| 输入 | 上版GPU Mean/P95 ms | 本轮GPU Mean/P95 ms | 新增Mean下降 |
| --- | ---: | ---: | ---: |
| 门前静止 |35.753 /36.045|33.645 /34.210|5.9%（-2.108ms）|
| 道路慢速 |36.334 /37.749|34.502 /36.176|5.0%|
| 道路快速 |36.399 /38.076|34.454 /36.569|5.3%|

Surface scope193静态Mean13.404→10.857ms（-19.0%），慢速13.280→10.853、快速13.237→10.791ms；完整Surface下降大于整帧净降，其余阶段单轮略有上升，不能把2.547ms全当净帧收益。SSSR7.609→7.722、FSR4.228→4.304ms，本轮未修改它们；不继续采多轮来挑数。普通静态提交28.147→29.785/s，非显示FPS；render同步P50/P95由2.115/5.730→2.280/3.360ms，P50未改善。没有新道路normal FPS/CPU，不从capture反推。

相对最初40.621ms，累计静态整帧下降17.2%，仍未到总体25%～35%目标。静止/道路均errors与sourceChanged为空，1024个timestamp帧完整、相机FrameKey缺失0，去/返/两端停留覆盖；释放后Geometry/resources均0。两会话资源账本peak约1.022GB，与上版同量级，不将小幅峰值波动解释为新内存优化。截图端点已看，无明显缺几何/黑块；截图不替代运动差分。全部原件和离线`summary.json`位于`.local/validation/bistro-p0102-2026-11-14/`。

本节对应已提交`f4ebd2f3`，不是独立P阶段。mixed重复位置恢复与opaque内联查询仍存在；后续唯一施工入口为第3节N1.3→N1.4→N1集中关闭，不在本记录后追加新局部试验顺序。

### N3 实施收口与验证

- **N3.1：** compact NativeExecutionBins 与 opaque receiver 共用一次 VisibilityKey 读取；VSM standalone、fog、透明、multi-view、reset、support、minimumDepth、score、commit 和 reuse 仍由原 owner 负责。`.local/n3-independent-final.json` 对 stable-PCF/soft-PCSS、malformed generation、weighted score、minimum depth 与 Tile histogram 逐值通过；`.local/n3-production-final2.json` 的真实 Renderer physical Sun/VSM/Seed/abort/retry/resize 闭包通过。
- **N3.2：** selected allocation 在 ShadowGeometry 前端构建 16-clip fine/coarse selected pyramid；ViewGeometry node/group/cluster 查询只做保守 fail-open reject，保留光源轴离屏覆盖、gutter、coarse 与 source AABB 精确检查。独立 2056 球体随机/边界样本含零 dirty 通过；`.local/n3-shadow-view-final.json` 的离屏 caster、MASK、可见接收、abort/retry 通过。domain 为 11,776B，constants 为 336B，资源纳入 `ResourceAccounting`，device loss/异常构造有清理路径。
- **N3.3：** `VsmPreparedMeshlet` 固定 40B header；triangle/page CSR mask、prefix、incidence completion 与间接 draw 均保留，raster 从 resident cluster/bank 拉取 position/triangle/normal/tangent/UV/color/object hash，不复制 256×attributeVec4 source payload。绑定上限按真实 15 storage bindings 协商。局部真实 VSM fixture、production shadow fixture 与 build/test 通过；此前尝试把每源 triangle/page mask union 成单 mask 因会丢失 incidence，已撤回，不计作实现或收益。
- **实际成本口径：** 本轮没有把 resident pull、dirty hierarchy 或融合的局部正确性证据冒称 Bistro 净 FPS；scale=1、页预算、jitter、MASK、PCF/PCSS 未下调。N3 阶段没有重复长 benchmark，最终整机 P50/P95 与资源峰值留 I0。下一边界为 N4，不自动继续。

**N3 集中验证命令：** `npm run build:test --prefix engine`；`node --test engine/tests/oracle/vsm-e9.test.mjs`；`node tools/gpu-oracle.mjs vsm-n3 --json`；`node tools/gpu-oracle.mjs geometry-shadow-view --json`；`node tools/gpu-oracle.mjs native-surface-frontend-production --json`；固定 Bistro `scale=1`、pose `[9,2.020384117508198,17]` 的一轮 front capture/workload 已完成，输出在`.local/validation/bistro-n3-closure-2026-11-14/front/`。上述命令均以本轮 fresh `.test-dist` 执行；403 仅为 harness 静态资源噪声，未出现 page error 或 WebGPU uncaptured error。

## 10. N4 连续实施记录（2026-11-14）

本轮先按[设计第7节](../design/eengine-native-scale1-performance-reconstruction-2026-11.md#7-n4主视线介质传输重构)核读源码与固定Godot/Takram完整shader，再连续接通四个子单元，集中typecheck/build与直接GPU检查；未运行全库、Bistro长矩阵、N5或0.7/0.5性能档。host oracle自身包含旧0.75→1 resize生命周期输入，仅用于尺寸变化，不将该输入计作性能优化。

| 子单元 | 实际切换 | 已否决／保留的边界 | 剩余交付 |
| --- | --- | --- | --- |
| N4.1 | FogView incident后48节点相机列joint prefix，FP32 RGB L/T＋weighted depth；opaque/透明消费，无云近场CloudView跳过重复积分；资源进入原最多3个fenced角色与ResourceAccounting | 不独立叠雾HDR，不用fp16存未曝光L。local box存在时不分配/dispatch粗prefix，原精确有限边界joint积分保持 | 复杂高度/云内边界与高频shadow的逐像素误差、box独立加速方案未完成；不把保留精确路径当作全域prefix完成 |
| N4.2 | WeatherEndpoints分类→GPU全像素容量queue→indirect原核repair→FP32 endpoint L/T；Resolve只有光学产品/太阳/OIT合成，不再包含cloud_segment/cloud_to_depth/fog_world_value | 透明原32节点页/overflow direct保留；最坏全屏repair不截断，near/far不夹成天空；FP32端点额外66,355,200B@1080p，queue8,294,432B，不能隐去 | 当前分类与临时全率写读有固定税；未做相同天气pose的新旧整链净收益比较，不宣称轻Resolve等于净加速 |
| N4.3 | 5°全域cut删除；两次代表深度sphere迭代找历史；reconstruct用同一几何解，保age/wind/端点/逐tap、variance clip与parallax repair，显式reset仍完整刷新 | 不删repair或放宽误差；小尺寸保留已有current-support规则。当前8°快转中仍有大量真实repair，不说“几乎零成本” | 跨设备、剧烈平移/云内快速风与更高频边界正式资格归I0 |
| N4.4 | fog_incident_at和fog_world_value_incident分离共享投影/incident；joint marcher高度积分复用同incident，SSSR离屏太阳/sky只更新一次 | 反射原16步、边界/各g/HG/自身方向与离屏lighting保持，未把相机prefix接给反射 | 单独反射成本配对未运行；不宣称反射介质整体变为O(1) |

### 集中验证与原失败

- `typecheck`、fresh `build:test`与Fog/Weather 6项直接合同通过。`fog-m4` 33项原RGB/Beer/height/薄box/双HG/incident边界保持；simple height原`cells=0`表示断言迁移为`complex=false、cells=4×4×48`，不删除任何数值断言。
- 新`weather-n4`：生产prefix→query对独立解析7距离（0.05～900m）RGB L/T，最大绝对误差`5.570943701904696e-7`，原容差`2e-5`；37×21 NPOT全777像素强制队列repair，唯一像素writer、clear transmission逐f32=1，未截断；源码检查Resolve不嵌heavy核。原件`.local/n4-prefix-endpoints-fp32.json`。
- `weather-m3`：既有200帧三密度/低太阳/NPOT/overflow/abort/monotonic prefix与新12帧快转检查通过，未改原maxT<.03/maxL<.01。最终将近仰视camera的yaw输入纠正为每帧约8°实际方向变化，帧5～7总12,288 ray，initial分别6,854/5,390/5,206，repair3,492/4,388/4,621，maxT .009277/.009277/.029297、maxL .000610/.000786/.001152；最坏T接近原阈值，不能外推更激烈输入。相比旧5°必全current确实保留有效历史，但没有据此算FPS。最终原件`.local/n4-temporal-fast-actual8.json`，较小真实角度的先前输入原件保留`.local/n4-temporal-fast.json`，不混称两次都8°。
- 真实`fog-m4-renderer`32次提交通过：高度天空、局部透明、VSM太阳遮挡field min0/max1、Point/Spot、体积变化、cloud overlap、SSSR+FSR、encode abort/retry、显式cut、multi-view、resize、关闭释放。最后Fog角色1/inFlight0，关闭后bytes0。`weather-m3-renderer`与`weather-diagnostics`通过；后者42帧普通/诊断输出byte equal、counter守恒、overflow/reset/abort/multi-view，最终FP32复核原件`.local/n4-diagnostics-fp32.json`；counter语义升级v3，原Resolve fallback四项改由WeatherEndpoints记录，原保留word记录相机prefix命中。
- 原失败保留：`.local/n4-fog-first.json`为simple cells旧表示断言，`.local/n4-diagnostics.json`为新diagnostic helper仍带compute attribute；修真实fixture/entry属性后原例通过，不恢复旧owner、不放宽数值。harness静态403与WebGPU validation分开；最终作业没有page/uncaptured GPU错误。

### 粗成本与不作的结论

256×192真实host混合32帧输入的scope原始均值：轻Resolve164为0.046921ms；endpoint classify/args302每scope均值0.021673ms、repair303为0.718746ms；云initial259为2.167361ms、repair262为0.306500ms；prefix301仅2个无box输入scope均值0.405424ms。输入包含不同材质/天气/灯/相机，**不能拼成同条件before/after，也不能外推1080p净帧收益**。local box输入未运行prefix，符合能力边界。原件`.local/n4-fog-renderer-fp32.json`，画面PNG已检查height/overlap，非完整画质资格。

N4主体实现已接通，但当前剩余是复杂边界prefix/同条件天气成本，不标成N4全量关闭；停在这里，不以N5转移未完成工作，不追加局部缓存或反复benchmark调参。用户随后要求提交本版，作为N4主体实现检查点，不将提交等同于阶段关闭或净收益通过。
