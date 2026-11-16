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

2026-11-14纠偏与续作版，开工检查点`8230e2c4`；目标与质量合同见[设计](../design/eengine-native-scale1-performance-reconstruction-2026-11.md)。N1提交`8b64b761`，N2机制裁决`f56b2a90`，N3部分实现`16f1556c`，N4主体`8230e2c4`。步骤一N2结果见第11节，检查点`db59c28f`；**步骤二延期、未完成**，P-01／P-02／Arch-01保留回审。步骤三轻AO和最终depth／Seed相机直接共享闭包已交付，见§13。用户随后授权步骤四N3，当前实施／验证见§14，保持scale 1.0，不进入步骤五。

## 1. 执行顺序与模块边界

撤销“按编号提交后即可顺序关闭父阶段”的旧执行口径。N是owner边界，P是报告问题映射，Arch是长期父目标；没有另起P/Q执行阶段。步骤三结果和未完成父目标见§13；当前授权 **步骤四N3有界需求复用与调度减量闭包**，停在步骤五边界。步骤二N1延期，后续按届时热点和同条件基线回审，不是步骤三到六的技术前置。步骤五到六未获本轮实施授权。I0须列延期欠项；0.7/0.5仍在原生优化之后。

| 顺序 | 单元 | 实际交付/切换 | 状态 |
| --- | --- | --- | --- |
| 0 | B0 原生基线 | 固定 scale 1、完整场景与真实效果；保存当前图、参数、资源与短 GPU 样本 | Bistro已采集，按用户要求缩减并停止；见本机报告，非全部场景/生命周期资格 |
| 1 | N1.1 提前 Tile 产品 | 从 NativeSurface late binding分离bins；最终Visibility后发布，Surface不重复编码 | 已切换；每extent/publication至多8个真实资源角色bindings，fence/abort/retry/device loss合同与真实Renderer通过 |
| 2 | N1.2 流式属性前端 | position-only setup、按真实CXY需求流式恢复、uniform广播 | `f4ebd2f3`已实现并验证；mixed跨像素字典两种机制已否决并删除，不再开第三轮缓存试验。mixed重复position/coefficient恢复仍存在，不冒称已消除 |
| 3 | N1.3 opaque方向光解耦 | position-only独立producer、全率产品、全部opaque材质与debug切换 | 已切换；R32对照和真实宿主验证见第3节。没有跨入N3 VSM工作生成 |
| 4 | N1.4 环境采样与太阳产品 | gutter atlas、fenced SkySet pool、原太阳LUT纹理、旧复制和目录段退休 | 已切换；旧Solar copy/软件采样已删除，透明保留世界查询。硬件过滤误差单列 |
| 5 | N1 检查点 | Surface＋方向光组合、生命周期、资源上界与一轮同条件成本 | 已实现子范围有净收益：Bistro32.229ms，相比直接before降4.2%，相对B0累计降20.7%；不关闭P-01/P-02及Arch-01。mixed重复setup、产品交通与多材质组织剩余重新进入主计划，不开启第三轮小缓存 |
| 6 | N2 SSSR（P07） | N2.1/2已提前完成；原N2.3稀疏history/halo负收益撤出；本轮步骤一增加Q1粗糙度路由 | 步骤一已交付：独立lobe淡出、统一截止、IBL基线、退出/重入及真实减ray；第11节。没有重启稀疏去噪或variance/copy，不追认所有SSSR优化完成 |
| 7 | N3 VSM（P03、P04） | receiver/Tile、dirty层次、resident pulling保留；phase复用、chunk管理退休及source/page少segment见§14 | **不关闭N3。** resident两种裁剪及Bistro卸载已通过；续作raster35→3段，固定pose增量约−0.56ms、短移动约−0.83ms。运动／fog／透明／多View需求复用与最坏dirty成本资格仍欠，旧错误资格记录不追认 |
| 8 | N4 Weather（P05、P06） | 四个子单元主体已接通并集中检查；local box保留精确积分、不走粗prefix，未宣告N4全量完成或净加速 | 相机联合prefix→显式终点repair/轻Resolve→逐像素时域→反射incident；scale1，停在N4剩余交付，不跨N5 |
| 9 | N5 FSR/AO/输出（P08～P11） | 精确权重与三层SPD已提前完成；本轮scalar轻AO、instance motion-normal、最终depth和Seed相机共享见§13 | donor LUT/f16、三种深度层联合归约、terminal和CPU父目标仍有缺口；AO独立lineage保留有实际接受域依据，不计冗余退休 |
| 10 | I0 原生组合资格 | 同条件 scale 1 GPU/CPU P50/P95、图像、峰值和运动 | 最终集中运行；不替代每个连通大单元一次短净成本检查 |
| 后续 | S0 分辨率档位 | 依据新基线设计 0.7/0.5，不记入前面收益 | 延后，未设计细案 |

### P-01～P-12逐项事实账本

“已实现”以当前源码为准；“收益”只认注明条件的配对，不从测试或理论读写次数推断。P-01/P-02/P-11/P-12有共同阶段收益，**没有四项独立可相加收益**。

| 报告／父目标 | 已实现 | 已验证收益 | 未完成 | 否决机制／替代方案 |
| --- | --- | --- | --- | --- |
| P-01 / Arch-01 | 早Tile、position-only setup、流式属性、单primitive广播 | N1组合有收益，见第3/8/9节；无mixed恢复消除或寄存器收益证明 | mixed重复位置/系数、跨真实consumer setup、多材质Tile coalescing | 代表扫描/16槽hash完整核负收益已删；替代为unique窄setup生产与真实共享，不开第三轮字典 |
| P-02 / Arch-01 | 独立opaque方向光、原太阳LUT、材质/debug消费；当前RGBA32F | N1方向光＋Surface同机10.857→9.381ms；整帧33.645→32.229ms | 16B/pixel全率产品、producer额外几何恢复、轻mask及太阳粒度、register/occupancy未知 | 初版RGBA16联合场负收益；不是否决解耦。主计划Q1窄visibility/太阳分离，不能以旧RGBA16失败排除所有紧凑产品 |
| P-03 / Arch-03 | receiver与Tile合流，dirty层次前置 | 局部正确性通过；**无最终整链配对收益** | FrameProgramLowering仍在fog/multiView/temporal/MASK禁viewState；保守支持域复用未交付 | 不直接删资格；替代为可覆盖需求支持域与变化失效，区分demand重扫和物理页更新 |
| P-04 / Arch-03 | 40B resident header、属性pulling、dirty早拒绝；原PCSS扩张/量化保留 | 删除属性scratch是结构事实，不等于净加速；最终resident独立通过记录撤回 | CPU仍循环chunkCount、compute→raster分段；少segment完整stream与最终独立验证未完成 | union实验撤回，不能外推所有union必然错误；按完整incidence/容量和页完成重设计，不截断 |
| P-05 / Arch-02 | 相机joint prefix、endpoint队列、轻Resolve、incident复用 | 有解析/语义结果；**无同天气整链净收益** | prefix仍调用完整joint transport；local box不走prefix；queue仍cloud_to_depth→cloud_segment；SSSR仍16步；新增两张全率RGBA32F | 禁止把搬家算减工作、反射误用相机prefix；替代为便宜系数prefix＋Q1低率边缘重建/有限例外与自身方向反射profile |
| P-06 / Arch-02 | 删除5°cut，逐像素重投影/资格及repair检查 | 8°输入保留部分历史，未验证净帧收益 | reset/classify/args/integrate/reconstruct/repair args/integrate/finish仍8阶段，快转大量repair | 不删必要repair；联合initial/repair产品与依赖调度、降低真实修复量 |
| P-07 / Arch-05 | 窄四候选、Base融合、无Coat布局；本轮Q1逐lobe淡出/统一截止、IBL基线和history退出/重入 | 本轮Bistro整帧31.711→25.307ms，SSSR7.790→1.718ms，Base511538→0；**此机位完全转IBL的Q1收益**，第11节。旧稀疏试验无保留收益 | 未采用variance/copy及动态GPU零Coat物理裁剪；其他粗糙度分布与完整跨场景运动资格未验证，不能按本机位外推 | 两种稀疏/halo组织继续否决；采用Native加权response/baseline＋现有compact/indirect，不新增队列/history/全屏产品 |
| P-08 / Arch-04/05 | scalar中心depth＋Guide源平面Q1；motion-normal按frame instance生成；Seed相机共享 | Bistro同条件AO mean2.0992→1.8248ms，Resolve0.7946→0.5217ms；§13 | directional/reference保持原几何资格；AO独立identity未删；跨全部场景长运动资格未覆盖 | Q1不要求旧权重逐像素一致；identity／coverage／提交生命周期不放宽，不把camera共享叫像素history合并 |
| P-09 / Arch-06 | wx/wy精确提取，实际消费三层SPD单dispatch | 算法/阶段组合结果保留；无完整FSR独立净收益归因 | history精确sin仍在；donor LUT/f16未启用 | 不套报告六层，不称精确sin退休；选固定AMD完整LUT profile与能力精度 |
| P-10 / Arch-04 | late HZB间接条件既有；本轮SSSR逻辑mip0直接消费最终depth32，退休全率R32副本 | 每role删7.91MiB；SSSR stage1.7137→1.5754ms，组合计时不作独立归因；§13 | RG16 conservative／R32 coarse nearest／weighted view-Z仍分别归约，联合producer未交付 | 保留NPOT coverage、两阶段recovery时点及gutter，不将mip0共享冒称整个P-10完成 |
| P-11 / Arch-06 | Surface/Tile有限角色binding复用、部分uniform复用 | 仅阶段CPU结果，不证明全引擎零分配 | Bloom每mip小uniform/createBindGroup、终端独立合成、VSM循环及N4临时资源 | 不全局强行Group0单绑；替代为真实热角色缓存、mip常量与终端闭包融合 |
| P-12 / Arch-01/06 | filtered消费者gutter atlas硬件双线性＋mip混合、fenced SkySet池、scratch退休 | 有误差/生命周期和阶段组合收益，无报告单项毫秒兑现证据 | 跨设备/全HDR资格；raw square消费者仍软件过滤是不同语义，不冒称全部软件过滤已删 | 不强换raw radiance；保留有界pool和真实filtered产品，禁止常驻新旧两套 |

### Arch-01～06与目标架构的父目标状态

| 父目标 | 当前状态 | 仍需交付／验收口径 |
| --- | --- | --- |
| Arch-01 Surface解耦 | 部分实现、N1检查点有收益；不是完整达成 | P-01 mixed唯一setup、P-02轻产品/恢复、multi-material组织；统计调用/流量与组合成本，register未知不能冒称减半 |
| Arch-02 统一体积传输 | 部分接通，无净收益证明 | P-05真正少march/少全率交通、local box/反射覆盖，P-06少repair和冗余调度；记录全天气成本 |
| Arch-03 需求驱动VSM | 部分实现；撤回N3完成 | P-03复用＋P-04少segment与最终resident独立验证；不能用dirty=0替代资格 |
| Arch-04 共享几何/时域 | 主体未实现 | P-08/P-10共同producer/guide与真实可删identity；不造通用SurfaceRecord/history |
| Arch-05 SSSR/AO价值路由 | SSSR准备与Q1粗糙度路由实现，有指定机位净收益；轻AO未实现 | P-07剩余跨分布质量/成本与未采用采样profile分开；P-08实际loads/ALU下降仍欠交付，父目标未关闭 |
| Arch-06 图/精度/CPU | 局部SPD/atlas/bindings实现；总体未闭合 | LUT/f16、Bloom/Present、稳态分配/命令及全图交通；报告pass目标未验证，不拿pass数替代毫秒 |

| 报告目标架构层 | 已有基础 | 目标缺口／归属 |
| --- | --- | --- |
| 1 Visibility＋共享深度/guide | 两阶段VG、最终Key/depth、各效果独立底座 | 联合生产、真实guide/motion/lineage共享，N1/N5；保留不同深度语义与已有late条件 |
| 2 解耦visibility消费者 | early demand、dirty hierarchy、独立方向光、相机prefix | 支持域复用/少segment VSM、窄阴影产品、轻AO、便宜prefix，N1/N3/N4/N5 |
| 3 轻NativeSurface | 流式属性、native材质、VT、硬件filtered IBL | mixed唯一setup、多材质coalescing、VT ancestor/同UV导数研究，N1；不得用16槽失败关闭目标 |
| 4 SSSR/OIT/云/Resolve | 候选整理与Q1粗糙度路由、真实OIT终点、逐像素云时域、光学合成 | 常规终点零重积分/有限例外、反射自身介质profile、少repair阶段，N4；SSSR完整跨场景资格仍欠 |
| 5 精简后处理/Present | Native AA、精确权重与三层SPD | donor LUT/局部f16、紧凑终端和Bloom/CPU，N5 |

父目标关闭必须在本表更新“哪些实际工作消失、哪些仍在、哪个revision的何种证据”。若拒绝一个机制，同时保留父目标剩余及替代owner，不允许再通过缩小标题范围将其关闭。当前不是12项全部完成，也不是6个Arch目标已达成。

### 续作步骤与主计划Q1

以下是纠偏后的施工入口。**步骤一已交付；步骤二延期且未完成；步骤三本轮闭包已交付；步骤四当前子范围结果及父目标欠项见§14。** 步骤二失败候选与路线B裁决保留，不自动选新机制。每个单元连续闭合，不每个小步跑整机；不自动进入步骤五。

| 顺序／单元 | 连续执行步骤 | 真正删除的工作／出口 |
| --- | --- | --- |
| 1 N2（已交付） | 固定路由/能量规则→统一Native/SSSR截止→原compact/indirect→退出/重入/Coat→组合检查/一次配对及分布核对；第11节 | 本机位Base射线归零，明确IBL质量取舍；R=0.55时[0.45,0.55]，保留公开截止控制。短移动仅局部观察，非完整运动资格 |
| 2 N1（延期，未完成） | 保留P-01 mixed恢复、P-02方向光采样／中间交通和Arch-01；回审时使用届时主线同场景scale 1.0新基线，再选择可证明减量的机制。Tile、逆投影和本版B重放不实施，见§12 | 实际恢复与产品成本下降，Surface＋方向光总成本下降；不只把时间移到producer，不以失败或延期关闭父目标 |
| 3 N5 AO/共享（本轮闭包已交付） | scalar轻重建→instance motion-normal→SSSR借最终depth32／退休mip0副本→Seed相机唯一owner／全部直接消费者→集中验证；§13 | AO及组合GPU实测下降；共享深度限mip0、Seed限相机。三种层级联合归约和像素lineage合并未交付，不从已有提交／局部通过扩大完成范围 |
| 4 N3 | 当前ABI独立resident fixture→支持域/失效设计→dirty incidence与完整容量→少segment stream/光栅→页commit/abort/延期闭环→旧chunk组织退休 | 少demand重扫、无关source、CPU命令和compute/raster切换；最终raster独立正确性与VSM/整帧成本不可留空 |
| 5 N4 | 固定天气case→系数prefix与重叠语义→相机低率终点重建/有限repair→local box边界→反射自身profile→云initial/repair依赖合并→全率产品压缩/退休 | 实际march steps、repair覆盖和bytes下降；单列无天气/常规/云内/box最坏，不能只测Resolve或再搬一次队列 |
| 6 N5输出 | 固定AMD LUT/f16完整profile→FSR消费/历史→Bloom mip常量/绑定→终端融合→HDR/capture/resize/退休 | sin/中间写回/瞬态分配与CPU下降；无consumer才删图，不以少pass容忍更贵大核 |
| 最后 I0 | 同机同pose/轨迹/功能范围的原生组合短配对→Q0/Q1差异分列→峰值/生命周期→列剩余父目标 | 只报告测得收益；不把各单元毫秒相加，不把较低scale混入结果 |

主计划Q1包括粗糙反射转IBL、轻AO、窄阴影/太阳粒度及成熟低tap采样候选、froxel/低率边缘重建、反射自身介质profile及donor LUT/局部f16，质量合同读设计第9节。质量变化不再用旧bitwise画面阻塞；覆盖/身份/容量/无NaN/提交生命周期仍严格。若实际阈值或算法改变超出已列取舍，先说明影响，不默默扩大授权。

### N1当前决策与剩余交付

| 单元 | 已完成 | 已否决／撤回 | 替代方案 | 剩余交付 | 报告映射 |
| --- | --- | --- | --- | --- | --- |
| N1.1 | 提前Tile、有限角色bindings、原Seed唯一writer与fence | 每帧重建整组state | 稳定extent/publication与资源角色复用 | 无本单元剩余交付 | P01、P11 |
| N1.2 | 流式属性、真实neighbor需求、128B setup、原插值/normal数学 | mixed代表扫描与hash字典完整kernel负收益 | 保留广播；下一闭包改unique setup生产与多consumer组织，不换第三种字典 | mixed位置恢复残余重新进入主计划，不能仅披露后永久移出交付 | P01 |
| N1.3 | 独立全率方向光、opaque材质与debug消费、R32校核、abort/retry/NPOT resize | 首次RGBA16联合尝试负收益，已撤回；同核早查询不再为opaque生产路径 | 当前完整VSM原核＋FP32产品；主计划Q1另设计窄visibility/太阳消费 | 产品交通/额外恢复需优化；跨设备正式资格归I0，不重复本机矩阵 | P02 |
| N1.4 | atlas全部filtered consumer、scratch退休、fenced pool、太阳原LUT与目录收缩 | 旧软件oct过滤与旧图常驻、太阳buffer copy与四half软件采样 | 保留atlas；opaque和透明直接消费同一原LUT，各用自己的空间查询 | 跨硬件太阳/IBL过滤精度归I0 | P12、P02 |
| N1检查点 | 30项直接合同、真实GPU逐值与生命周期、Bistro静止/运动一轮 | 只看Surface标签／测试通过就称性能完成；撤回父目标随子范围关闭的口径 | 用Surface＋方向光和整帧共同裁决，公开全部新增临时显存 | unique setup/轻产品与多材质组织主计划续作；原生全组合/跨设备资格归I0 | P01、P02、P11、P12 |

## 2. B0：有界建立基线，随后连续实现

2026-11-14实际结果见[Bistro本机重构前基线](../performance/2026-11-14-bistro-native-before/README.md)。用户要求一轮并停止长测：报告只使用各输入第0轮；七组切片取消，道路中断缺最终释放账本，不冒称通过。后续性能对比使用该报告的本机Release与相机，不自动重复三轮完整矩阵。

使用已有 performance/validation 工具，不新建 profiling framework：

- Bistro 门前高覆盖、Dungeon 同固定机位/同运动轨迹为原生主线；Sponza/living-room 做材质与尺度回归。
- scale=1、固定 output/DPR、FSR Native AA+jitter、当前 AO/SSSR/VSM profile；精确保存开关/太阳/曝光/SSE/资源上界及 source/build identity。
- 天气/透明另列固定组合；不把从未开启的效果计作关闭后“优化”。
- GPU 串行，一次静止、一段运动与恢复；检查温度/频率/系统干扰。无需为开工先跑长 benchmark 或全套测试。
- 保存 owner 时间与实际 pass/dispatch、有效恢复/Tile、VSM dirty/source、SSSR rays/lobes、主要物理容量。当前工具缺硬件寄存器 counter 时写 unknown，不制造 96–128 register 断言。

这些结果用于后面配对；不要每个 patch 重做 B0。既有无关失败保持原样，单元只处理实际受影响失败。

## 3. N1已实现子范围的施工与检查点

本节保留已经实施的步骤和对应证据，不是当前继续执行的授权；旧“关闭”仅指该检查点，父目标剩余与续作以第1节为准。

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

### N1已实现子范围的检查条件

集中 fresh build、实际 Surface+Shadow+IBL 接线与几个固定机位/运动、背景/无阴影/透明共存、resize/abort/retry/释放和粗 GPU 成本。输出：相同 scale 1 的总时间、组合 owner 时间、恢复次数、mask/atlas/scratch 峰值，及未运行正式资格。到此停在 N2 大模块边界，按用户后续授权推进。

### N1集中检查点结果（不关闭Arch-01）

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

以下记录既有子单元及其原检查范围，不代表全部已经通过。当前剩余与顺序以第1节为准，各模块续作依据届时源码细化，不提前编造全部ABI。

| 单元 | 连续执行内容 | 必须删除/替换 | 核心独立检查 |
| --- | --- | --- | --- |
| N2.1 candidate | 窄 candidate reader→四个固定槽→同 support/tie-break→最终 receiver | 嵌套重复 receiver/identity 加载 | NPOT、等深 tie、异 identity/法线、base/coat threshold，独立穷举小块 |
| N2.2 workload | 准备+Base classify→indirect args；program coat 能力→既有 base 布局 | Base 独立二次分类；无 Coat 能力的分配/链 | 动态图保守能力、完整输出、abort/profile 切换与旧 history 退休 |
| N2.3 sparse history | 已完整施工/验证；稀疏队列＋geometry halo及删除halo后均成本失败 | 已撤出全部试验production与失效表示测试；空work全域成本仍在 | 20帧精确新旧GPU对照、Coat退出/新生/halo/abort，生产闭包与原生一轮；没有第三轮重设计 |
| N3.1 demand | opaque receiver 数学合入早期 bins→原 VSM 扩张/准入；fused/standalone逐值等价 | standalone opaque 全域扫描（仅compact、非诊断路径融合） | N3独立GPU：PCF/PCSS、weighted score/minimum depth、malformed generation、Tile histogram |
| N3.2 dirty work | selected allocation构建fine/coarse pyramid，node/group/cluster fail-open reject | 无关 caster 的 source 展开 | N3独立GPU 2056球体含空dirty、gutter边界；实际离屏caster/alpha/abort/retry通过 |
| N3.3 stream | 40B驻留header、resident vertex/triangle/attribute pulling，完整triangle/page CSR与间接draw | 256×attributeVec4/source payload副本；少segment组织尚未替换 | **撤回最终resident独立fixture通过。** MASK/mirror/gradient/product/clip/polygon/abort/invalid/chunk独立核对仍欠迁移当前ABI；真实宿主通过不能替代 |
| N4.1 prefix | 固定 Godot 积分核→RGB/本地域适配→发布 L/T | 主视线重复长积分 | 独立均匀/分层/重叠介质解析对照、HDR 范围、near/far、局部边界 |
| N4.2 consumers | opaque/透明 camera ray 查询→云终点真实 demand→轻 Resolve | 普通 Resolve 内联 heavy fallback | 云下/云内/云外、不同高度、透明多终点、prefix 溢出与全云 worst case |
| N4.3 temporal | per-pixel reprojection→必要 repair→有界队列 | 一刀切 5° reject | 快转、平移、wind、disocclusion、history 有效覆盖与 P95 |
| N4.4 reflected | 共享 incident/系数、消重复读、独立反射线积分 | 重复 incident 查询 | 任意反射方向、screen 外、相函数、薄 fog volume；禁止误用 camera prefix |
| N5.1 FSR | 精确权重预算→三层 SPD 融合→独立 donor LUT profile | 循环冗余、确实存活的中间写回 | 常量/冲激/HDR/边界、phase、deringing、reset/pre-exposure，真实 GPU |
| N5.2 AO | 每 instance motion-normal 预计算→shared halo→Surface reconstruction | 重复 inverse-transpose、邻域 read、无 consumer 的 full AO intermediate | 四相位、affine、lineage、薄物体/轮廓、directional/debug 真 consumer |
| N5.3 output/CPU | Bloom terminal→Present、稳定 mip uniforms/bindings、frame role 组合复用 | terminal 中间图、小瞬态与重复 prepare | HDR/exposure/色彩/量化顺序、resize、capture、abort、steady-state CPU |

### N3已实施子范围与剩余边界

1. Native compact bins classifier与完整opaque receiver数学合流，原64lane→8×8坐标映射精确保留；同一次Key读取，VSM reset/支持扩张/coarse/transparent/media/score与reuse仍归原owner。dense/empty或显式诊断保持实际必要的独立receiver，不为融合新增全屏bins。VSM关闭无新增绑定。FrameGraph以新Seed版本连接consumer，不允许双writer或漏执行。
2. ShadowGeometry在实际selected dirty allocation后构建已有fine/coarse pyramid，GPU node/group/cluster保守拒绝，沿光源轴挤出，不用main HZB/SSE；空dirty不进source展开，但保留既有需求/驻留生命处理。原逐source精确dirty AABB测试仍作为更紧后段，非两个owner。约11.5KiB/domain＋336B constants，一个64lane dispatch，零新像素产品/history/submit。
3. 将source完整属性准备改为40B驻留source header，triangle/page CSR保留完整page mask与prefix；vertex/coverage按原resident地址、原矩阵/normal/导数数学读取。scratch上界仍为`sourceCapacity × (header + 128 × maskStride + bins × 16)`按预算分segment，页在全部segment完成后才commit，不改变页预算/延期语义。去掉256×attributeVec4/source副本，不以遗漏incidence或限大三角换成本；逐segment所有draw均GPU indirect。WebGPU无draw-count，不宣称任意工作只剩一个命令。

上述1～3已实施的是融合、dirty前置与resident输入，不包括支持域复用和少segment光栅。`VsmGeometryRaster.ts`仍按`plan.chunkCount`循环；不能将“每个draw是indirect”当成“capacity命令成本消失”。

来源研究固定Timberdoodle Apache2 `1987cf3b8ddda42585d2470bb5806efbc96c6cae`，完整核读`gen_dirty_bit_hiz.hlsl`、`cull_and_draw_directional_pages.hlsl`、`cull_and_draw_pages_shared.hlsl`，研究原件`.local/n3-sources/`。沿用已有selected-domain/query和SAT，不移植task/mesh/wave/Vulkan执行模型、不引入micro/large triangle裁剪。Sundial MIT `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d`原page clip组织与本地完整polygon fallback保持；绑定/CSR/segments属于Local，不以已读来源提升为完整adoption/收益。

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

纠正旧存储/授权口径：当前方向光是RGBA32F，未启用所谓“N1.4最终fp16方向光场”；已验证硬件过滤指IBL atlas/原太阳LUT，二者不能混同。粗糙度路由、轻AO、反射自身介质profile、窄visibility以及donor LUT/f16均进入第1节主计划，不再附到遥远N2-A或分辨率档位之后。variance-guided完整新算法不是已实现项，也不作为本轮粗糙度路由的开工前置。

## 5. I0：最后集中比较原生结果

每个连通大单元先集中一次必要编译/独立语义/生命周期、固定画面与短成本配对；不每patch跑全套，也不把所有净收益检查推到I0。Q1配对固定输出、相机/轨迹、能力范围及其他参数，明确列出变化的profile/质量差异，不能把它冒称Q0同质量数据。

比较固定 B0 场景/相机/效果/预算/scale 1；使用当前 fresh build、同硬件稳定运行条件、串行 GPU。静止与运动均有配对窗口，报告整帧与组合 owner 的 P50/P95、CPU busy、有效工作计数和 active/pending/retired/driver 可见峰值。

需要展示四类结果：

1. 原生全效果更便宜的实际证据；不能仅展示 Surface 标签或 pass 数下降。
2. 正确性/画质保留，以及硬件过滤/LUT 等明确数值适配的差异。
3. 零复用、全密集、全 dirty、云内等 worst case 的成本和资源上界。
4. 未达研发目标的单元、原失败、尚未运行的验证和下一次真实改进点。

不把所有卡片估计相加，也不把旧热降频数据当清灰后的 before。没有达到约 25%–35% 的整帧研发目标时如实记录；该数字不替代正确性检查或变成可以删工作达到的断言。

## 6. 原设计轮记录与本轮纠偏边界

以下为原设计轮记录，不是对当前目标已实现的声明。文档纠偏轮仅重写设计/当前事实账本、撤回错误记录及重排Q1主计划，当时没有修改源码、迁移fixture、补跑测试或重新采样；随后授权的步骤一实施与新采样见第11节。第7～10节是既有实施沿革，旧“停在下一阶段”仅描述当时边界，不能覆盖第1节当前剩余。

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

### N3部分实施及验证纠错（撤回完成）

- **N3.1：** compact NativeExecutionBins 与 opaque receiver 共用一次 VisibilityKey 读取；VSM standalone、fog、透明、multi-view、reset、support、minimumDepth、score、commit 和 reuse 仍由原 owner 负责。`.local/n3-independent-final.json` 对 stable-PCF/soft-PCSS、malformed generation、weighted score、minimum depth 与 Tile histogram 逐值通过；`.local/n3-production-final2.json` 的真实 Renderer physical Sun/VSM/Seed/abort/retry/resize 闭包通过。
- **N3.2：** selected allocation 在 ShadowGeometry 前端构建 16-clip fine/coarse selected pyramid；ViewGeometry node/group/cluster 查询只做保守 fail-open reject，保留光源轴离屏覆盖、gutter、coarse 与 source AABB 精确检查。独立 2056 球体随机/边界样本含零 dirty 通过；`.local/n3-shadow-view-final.json` 的离屏 caster、MASK、可见接收、abort/retry 通过。domain 为 11,776B，constants 为 336B，资源纳入 `ResourceAccounting`，device loss/异常构造有清理路径。
- **N3.3实现事实：** `VsmPreparedMeshlet`固定40B header；triangle/page CSR mask、prefix、incidence completion与间接draw保留，raster从resident cluster/bank拉取属性，不复制256×attributeVec4 source payload；真实15 storage bindings按能力协商。**撤回“最终局部resident VSM fixture通过”及“N3已完成”。** 生产宿主和融合/dirty oracle的有效范围保留，但独立resident raster缺口必须补齐。union source-page实验已撤出，旧passed记录不覆盖最终表示；此前“union必然丢失incidence”的一般性结论没有充分证明，撤回这种泛化，不以此排除所有完整编码方案。
- **实际目标口径：** scale1、原页预算及PCF/PCSS没有下调，但receiver保守支持域复用、少segment光栅和最终resident独立验证仍欠交付，不能推给I0或通过进入N4关闭N3。结构切换不证明净收益，也不等于已证明生产有错误。

**原运行命令不是统一通过清单：** 当时执行过`npm run build:test --prefix engine`、`node --test engine/tests/oracle/vsm-e9.test.mjs`、`vsm-n3`、`geometry-shadow-view`及`native-surface-frontend-production`等入口；必须按下面artifact的source fingerprint和实际检查范围解释，不能再概括为“最终fresh版本全部通过”。本轮不重跑。

| 原件 | 实际结果与源码身份 | 可证明／不能证明 |
| --- | --- | --- |
| `.local/n3-resident-raster.json` | passed，sourceSha256前缀`0ea3ff6`，属于之后撤回的union实验 | 仅覆盖该实验，**不证明最终resident表示通过** |
| `.local/n3-resident-raster-final2.json` | **failed**，sourceSha256前缀`f2a7aec`；createBuffer size无效，fixture仍调用退休ShadowMeshletBounds/profile ABI | 宿主fixture迁移缺口，不能归为403噪声或生产GPU算法失败；最终独立raster数值覆盖未通过 |
| `.local/n3-production-final2.json` | passed，同`f2a7aec` | 真实前端physical Sun/VSM/Seed/abort/retry/resize闭包；其新旧Surface共用已更改的VSM atlas，**不是独立旧新atlas等价证明** |
| `.local/n3-independent-final.json` | passed | receiver融合score/minimum depth/Tile及2056球体dirty oracle，不覆盖完整raster属性/页深度等价 |
| `.local/n3-shadow-view-final.json` | passed | 离屏caster/MASK/abort/retry检查；不替代独立全属性、裁剪/梯度和atlas数值对照 |
| `.local/validation/bistro-n3-closure-2026-11-14/front/` | 原实验采集存在，但source fingerprint中`vsm_geometry.ts`为`f17652…`、ABI为`8d3cf8…`，最终分别为`97338d…`、`da6fea…` | **撤回其作为最终N3画面/成本资格的记录**；保留原实验，不能声称最终版本同条件净收益已测 |

后续只迁移独立fixture到当前owner，核对`engine/tests/oracle/vsm-geometry-fixture.mjs`中profile调用与bounds产品，不恢复旧ABI或生产fallback。registry已无`vsm-resident-raster`入口，不把“工具找不到入口”改写成测试通过。原成功/失败文件均保留；此前未限定的“无page/uncaptured error”结论不覆盖失败fixture。

### 当前可用性能结论

唯一可作本轮累计原生收益依据的本机检查点为N1闭包：GTX1650Ti4GB/i7-10750H、1920×1080、DPR1、scale1、FSR Native AA＋jitter、AO fast、SSSR low-rate/maxRoughness0.6、stablePCF/SSE4、曝光5，**Bloom/Weather关闭**。Release为`0cdefe8ea4c060f0a6e1e3ba07eac3cbca96ec6989817d1877575c8b365a8b29`，相机`[9,2.020384117508198,17]`看向`[5,2.020384117508198,3]`。

- B0 mean40.620544/P9541.157ms；阶段1/2 mean35.753ms；流式前端mean33.645ms；N1检查点mean32.229376/P9532.899072ms。累计frame time下降20.7%（8.391ms），倒数吞吐约增26%，不是60FPS，也未达25%～35%旧研发目标。
- N2稀疏试验32.229→32.291ms，已撤出，没有新增保留收益。
- **N3与N4最终提交没有有效的同条件整链净收益证明；不能沿用N1数字冒称最新HEAD更快。** N4混合低分辨率scope不能拼成配对。本轮不补造数字，不再把全部性能检查延到I0。
- 报告2060S/历史1650Ti数据、Weather开启数据以及不同profile/热状态数据不能混到该before。Q1续作后必须列profile差异与画质，再给对应整帧结果。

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

N4主体实现已接通，但剩余不只是复杂边界检查或补测：便宜系数prefix、local box覆盖、真实减少heavy endpoint repair、反射自身低成本profile、initial/repair调度收敛和全率L/T交通都未完成。第1节重新列入父目标交付；不能用“普通Resolve已轻量”关闭P-05/P-06。用户当时要求提交本版，仅作为主体实现检查点，不将提交等同于阶段关闭或净收益通过；之后先纠偏文档，随后步骤一N2见第11节。

## 11. 步骤一N2粗糙度工作路由实施

2026-11-14，用户授权“执行完成步骤一”。开工HEAD为`8230e2c483117d236f89fcf06fd9be5ee80e4eda`，工作区已有文档纠偏改动；本轮不提交、不跨入步骤二。下列源码与结果替代第4节旧试验“生产未变”的当前口径；原负收益实验仍原样追溯。

### 实际生产闭包与质量选择

- `ScreenSpaceReflectionsSettings`新增`roughnessFadeEnd`，默认0.55；`maxRoughness`保留原值与用户上限，默认仍为`sqrt(0.2)`。有效上限`R=min(maxRoughness,roughnessFadeEnd)`，Native与Runtime共同使用`screenSpaceReflectionsMaxAlpha`，历史key使用同一有效上限。
- `SssrAbi`唯一WGSL权重`1-smoothstep(R²×81/121,R²,alpha)`由Native实际材质生产端使用；R=0.55时感知区间[0.45,0.55]，更低上限同比缩放。Base和Coat按各自normal/alpha/DFG/AO/attenuation独立加权response和可替换IBL基线，再合并写入原24/32B receiver；原opaque HDR保留完整IBL。
- 截止外producer不发布该lobe需求与可扣除基线；既有prepare/support选样与Base融合分类、Coat分类使用相同有效阈值，compact/indirect不发射这些射线。原Temporal/Spatial在invalid guide上清零signal/statistics，不接受旧lobe历史；重新进入仍走原身份/深度/法线/曝光规则。动态零Coat参数publication的物理裁剪、abort/retry/resize不变。
- 最终合成仍为`HDR+strength×(replacement-weightedBaseline)`；一层退出不会扣除其IBL或留下另一层未匹配基线。不在finish重算材质BRDF，不引入新全屏per-lobe基线、稀疏去噪/halo试验、variance/copy或额外submit。原测试已证明的源profile阶段不删；本轮是Local Q1路由，非完整AMD denoiser移植。
- 画质取舍：被排除表面失去屏幕内局部反射，使用原预过滤IBL；过渡内降低局部SSR贡献。它可能减少噪声，也会丢局部反射细节，不称无损。公开`roughnessFadeEnd`可调整；较低用户max仍优先限制，不偷改全局render scale、几何或阴影预算。

### 集中正确性与生命周期检查

`npm run typecheck --prefix engine`、fresh `npm run build:test --prefix engine`、6项`engine/tests/contract/sssr.test.mjs`通过。最终真实GPU源指纹为`4752c8b2cc98168cc96c7f5369379007e7938251516242598567798c76218b6b`；生产oracle追加实际队列断言后重跑该单项，没有重新构建未改变的production或重复全套。

- `sssr-phase12-production`通过：6370个Base/Coat队列像素精确覆盖；7008次独立CPU权重对真实Native response检查；1752个Base退出而Coat保留的像素，且真实Base ray count=0、Coat count>0；两层退出时两个真实ray/tile count均0，1908个有效/中性像素完整保留HDR且历史为零；重新进入、low/full切换、无Coat→Coat扩展的encode-abort/retry、67×51 resize均通过。原HDR能量容差未放宽。原件`.local/sssr-routing-production-final.json`；初次未追加队列断言的成功结果`.local/sssr-routing-production.json`保留。
- `sssr-algorithm`既有8项通过：独立HDR能量、身份/曝光/几何拒绝、abort/retry/rate publication、NPOT/skinny完整写域、非恒定低率重建、二维间接容量及GGX/深度/命中验证。原件`.local/sssr-routing-algorithm.json`。
- 上述最终GPU作业无page/uncaptured GPU错误。没有运行全库、其它模块长oracle或跨设备矩阵。

### 一轮同机配对：显式Q1收益

前后各一轮，使用原front pose `[9,2.020384117508198,17]`看向`[5,2.020384117508198,3]`，GTX1650Ti4GB、1920×1080、DPR1、scale1、FSR Native AA+jitter、AO fast、stable-PCF/SSE4、曝光5、同Release；Bloom/Weather/GI关闭。原设置maxRoughness=0.6不变，**新profile增加fadeEnd=0.55与连续权重，是Q1前后而非同质量Q0**。128帧计时，另128帧工作量；普通CPU窗口前后各15秒。没有三轮或七切片。

| 指标 | 本轮before | 本轮after | 解释 |
| --- | ---: | ---: | --- |
| 整帧GPU command mean | 31.711232ms | 25.307136ms | −6.404096ms，−20.20% frame time |
| 整帧P50 / P95 | 31.522816 / 33.292288ms | 25.231360 / 26.542080ms | 单轮观察，不是置信区间 |
| 完整SSSR stage mean | 7.789568ms | 1.718272ms | −77.94%，包含原层次/准备/trace/temporal/spatial/finish |
| IntersectAir mean | 2.604544ms | 0.028160ms | 零实际射线，仅剩调度/计时量化税 |
| Temporal / Spatial mean | 2.290176 / 0.622080ms | 0.136192 / 0.116224ms | 保留全域dispatch/写域，但不做无效lobe昂贵分支 |
| Finish mean | 1.291776ms | 0.473600ms | 无SSR需求，直接保留原HDR |
| Base rays / 非空Tile mean | 511538.375 / 8088 | 0 / 0 | **这个机位全部转IBL，不能外推为其它场景也省78%** |
| 新增GPU资源/像素bytes/pass/submit | — | 0 / 0 / 0 / 0 | 既有receiver、work/history容量未减少，不称显存优化 |

两次source-fingerprint分别保存，运行期间sourceChanged均空、采集errors均空；结束Geometry/resources归零。会话资源账本峰值约1055.06→1055.47MB，不能当下降或本profile新增持久资源；驱动进程显存、频率与温度原记录保留，不把启动峰值混成稳态差。新鲜before31.711不是旧N1的32.229，禁止跨版本/时段混拼来夸大本次收益。

原件：`.local/validation/sssr-routing-before/front/`、`.local/validation/sssr-routing-after/front/`，均含条件、source fingerprint、原capture/workload、分析summary和静止PNG；精简对比`.local/sssr-routing-comparison.json`。命令为`node validation/tools/run-bistro-audit.mjs --mode front --rounds 1 --quick 1 --timing-only 1 --pose .local/validation/bistro-n1-closure-2026-11-14/front/camera-pose.json --out <对应目录>`，随后运行既有`analyze-audit.mjs`。这不是显示FPS或完整I0资格。

### 分布与画面边界

同机位前后静止PNG已并排检查：未见新增整片黑块、轮廓遗漏或能量断层；遮篷等表面的局部反射/噪声减弱，这是预期Q1差异，不做bitwise视觉等价声明。

另做一次24次提交的平移/转向局部观察，未运行运动性能矩阵；终点GPU接收记录census有效2042137像素全部位于感知粗糙度[0.55,0.60)，below0.55=0、selectedBase=0，解释了本场景零射线结果。该分布属于移动终点，不冒称与静止计时同帧。`.local/validation/sssr-routing-after/inspection/report.json`及PNG保留；移动末帧仍显示几何精化，截图中出现尚未收敛的局部几何/路缘变化，**不把它作为VG运动画质通过或已归因于SSR的回归结论**。完整运动/更多粗糙度分布资格仍归I0；本步骤的光滑Base/Coat实际消费和退出/重入由独立生产GPU fixture覆盖，不能只靠此零射线场景证明功能正常。

### 收口与剩余

续作步骤一的路由、能量、实际工作减少、历史退出/重入和必要生命周期已交付；保留Q1质量差异及上述资格边界。P-07未采用的完整variance/copy、动态GPU零Coat物理裁剪不追认为完成；Arch-05的轻AO仍欠步骤三。该检查点之后用户授权步骤二，见第12节，不将本场景收益当整个原生重构或所有SSSR目标完成。

## 12. 步骤二N1失败记录、清理与重设计

**本节是步骤二历史裁决，不是当前施工指令。** Tile共享与resident逆投影均已否决。12.2/12.3只保留失败设计原推算；原裁决与清理见12.4/12.5，路线B静态裁决见12.7。步骤二延期、未完成；当前授权见第1节与§14。

### 12.1 已否决：Tile排序＋跨pass全屏setup产品

首次实现保留完整64-bit key，8×8组内bitonic排序，唯一lane生产64B coefficients/plane及4B像素map；方向光使用约8968B LDS的完整128B setup，材质读取共享系数后仍解码三个position并做三个world变换。独立GPU完整key排序、同帧原恢复系数/plane逐位、PCF/PCSS同硬件half存储、Seed/response/identity检查通过，不代表性能通过；后来补充的owned宿主/near-plane新断言尚未运行，不合并冒称通过。

同一GTX1650Ti、1920×1080/DPR1/scale1、固定front pose、SSSR步骤一profile，前后各一轮128帧，无窗口硬件WebGPU：

| 指标 | before | 失败方案 | 裁决 |
| --- | ---: | ---: | --- |
| command mean / P95 |25.714688 /26.935296ms|27.552768 /28.442624ms|mean慢7.15%，失败 |
| 方向光299 |2.130432ms|4.109824ms|+1.979392ms |
| Surface193 |7.416832ms|7.430144ms|持平，不证明材质获得净收益 |

原件`.local/validation/surface-step2-{before,after}-headless/front/`。Vite只覆写被比较的owner，外部RendererCore/示例冻结为同一快照；`effective-source-overrides.json`及`served-overrides.json`记录实际加载，sourceChanged/errors空。此前有窗口中断由用户手动关闭，不能列为浏览器崩溃或引擎故障。此前资产准备停滞与外部启动代码并行变化的会话没有after计时，保留失败记录、不拼入这组配对。

失败机制：每个mixed Tile21轮排序／42次barrier，另有分类、发布、二分；64×128B setup LDS；lane重排后进行逐像素VSM；材质引入map→四层纹理依赖，但保留position解码/world变换。快照2045289有效像素、182411唯一(Tile,key)，91.08%是方向光setup次数减少，未减少逐像素VSM/太阳/BRDF/纹理工作。至少22394个多key Tile付排序税。新增记录126.5625MiB、map7.9102MiB，方向光压缩省15.8203MiB，单角色净增118.6523MiB；实际记录写约11.13MiB，容量与DRAM流量不能混同。不能从这些数字精确分摊排序、occupancy、缓存损失毫秒；无硬件counter不声明spill或寄存器实测。

**否决具体机制**：不继续bitonic/subgroup/hash小变体试跑，不保留该全屏setup图或双owner桥。P-01/P-02父目标保留。当前方向光half压缩与共享setup共同测量，没有独立压缩收益，不单独追认压缩已获益。

### 12.2 已否决resident候选：当时索引与容量裁决

核读`ViewGeometryExecution.selectBatches/encode`、`view_geometry_window`、`view_geometry_packet`后确认：packet refs/payload跨batch/window复用，first/recovery也可能改写。临时packet下标不能当最终Surface索引。完整per-view triangle arena若按实测558657.625条分配不能覆盖合法最坏值；即使每个cluster只按128条、每条128B，65536 refs的一个packet就需1GiB，且最终像素可能引用多个已覆盖窗口。此候选在容量设计阶段否决，不先编码再测。

替代索引采用**resident descriptor→该页三角形物体空间基＋冻结instance→view/object变换**。Visibility ABI5的instance32/descriptor24/primitive8保持；descriptor中的冗余`source_map`字段经全部消费者核查当前无读取，迁移为物体空间基的bank内word地址。`basisWord + primitive×12`直接寻址48B基，不用hash、像素map、compact索引或全帧append。bank沿用descriptor.bank。页lease与完整descriptor generation同步发布、替换与fence退休；相同源页的多个实例／多个view共享immutable基，动态变换只影响frame instance。

每个三角形基保存两条affine重心row及原点／平面数据共12个f32；由解码后的原始三个f32 position构建，原顶点索引仍用于属性。每页按实际triangleCount追加，不按descriptor容量×128预建。容量为`align16(authenticatedRawBytes)+48×实际页三角形数`，bootstrap和streaming在reserve之前从已验证G5 control计数得出完全相同值；最大单页扩张、bank cap、GPU预算、Worker ready credit与uploadBytes均计入。原authenticated page与hash不改；derived尾部不伪称离线传输字节。缺容量沿用整页延期／退休策略，不能只上传部分基或缺像素。基和原payload同一lease，bank增长按既有整bank复制保留地址，无新增长期GPU owner。

每个活跃instance附加FP32 clip→object变换和有效标记，按原highWaterCount完整覆盖；shader端按原冻结generation检查，旧实例洞不成为可读有效条目。采用原有归一化cofactor affine inverse数学；不可逆／退化／非有限输入用原homogeneous恢复的数学例外，不能对普通有效输入常规回退；例外不得恢复失败的Tile owner。中心与CXY仍是同一三角形上相邻一像素投影点的有限差分，禁止以局部解析导数替代；mirror/nearclip/negative W/normal/tangent顺序交独立oracle核对，若误差超原预算即修数学或撤销该候选，不扩大数值容差。

### 12.3 已撤回的成本假设与实施顺序

令R为设备所有实际驻留页三角形数、F为活跃instance数、M为材质setup执行数、P为方向光有效像素数。新增持久源数据48R bytes，随页lease预算有界；每view instance新增约80×highWaterCount bytes（最终ABI对齐以代码常量为准）。新增稳态pass／dispatch／submit／原子／barrier均0；驻留Worker一次生成基与一次追加上传。consumer新增最多48B基读取与frame inverse读取，删除每次三个clip变换、homogeneous cross/scale/normalize构建、三个world变换及world-plane叉乘；属性顶点读取和normal/tangent仍按真实needs保留。方向光不再做Tile排序，回到屏幕顺序原64lane，无8KiB LDS。保留必要插值/平面相交、原VSM与太阳消费，不能把它们算作已删除。

0／50／100%像素复用不改变48R容量；该方案收益依赖**跨帧源复用与M+P真实消费次数**，而非Tile命中率。零消费页仍占其驻留基，必须记录；初次加载付Worker/上传，稳定帧不重建。break-even：删除的(M+P)次变换/系数成本，大于(M+P)次基读取/逆投影成本＋摊销加载成本；该式明确删除项，不能先承诺毫秒。最坏微三角、高驻留低覆盖可能不赚；在实施之前检查页内扩张比和budget，不改LOD／覆盖／scale换预算。

连续实施顺序：①resident页基及容量／Worker／页替换回收；②frame instance逆变换／直接consumer数学；③方向光和Native全部接通，原Tile共享图/排序/容量/绑定一次退休；④确认真实删除后，再按P-02选择成熟低tap或太阳采样Q1，不能偷偷改变stable-PCF原profile。当前先闭合前三项，第四项若未实施必须留主目标明确欠项，不以压缩代替。集中fresh build、直接GPU数学/producer-consumer、abort/retry/resize/页lease与一轮同条件scale1对比；不每patch全套。若组合负收益，保留原件并回到成本设计，不跨入步骤三。

来源边界：Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091` `surfaceHF.hlsli::load(prim,rayOrigin,rayDirection,rayDirection_quad_x,rayDirection_quad_y)`提供射线/相邻点重心参考；现有Forge/DAIS齐次核是独立数值reference，原gl-matrix cofactor逆数学及本地`geometry_query_instances`作inverse来源。物体空间基、页尾布局及本地接线属Local，不称Wicked完整算法port。退化例外与原profile必要步骤保持，最终adoption/性能以真实检查为准。

### 12.4 正式否决与诊断澄清

否决当前48B resident basis＋80B instance inverse替代公式，不是一般数学等价性，也不否决P-01/P-02父目标。该候选未完成正确性闭包，未采集新版性能，无净收益资格。试验发生于2026-11-14，本轮记录按随后清理授权更新。

| 原件（均位于`.local/`） | 实际结果 | 裁决 |
| --- | --- | --- |
| `surface-resident-production-full-diagnostic.json` | 9628有效像素，21个原CXY容差超标；完整首坏权重/差分/矩阵已记录 | 侧视/镜像/剪切投影的逆变换与消元数值敏感；独立24用例不代表生产通过 |
| `surface-resident-production-screen-ray.json` | 改屏幕射线仍8个超标 | 不再调inverse/Newton/FMA参数救此机制 |
| `surface-resident-production-incidence.json` | 条件回退后CXY通过，HDR失败1.435546875对1.44140625 | 阈值无全域误差证明；0.4065%超过原0.390625%预算，不放宽容差 |
| `surface-resident-production-plane.json` | 恢复原world-plane算术，同一HDR失败 | 不仅是平面变换；恢复world corners也使原成本删除项失效 |
| `surface-resident-production-forward-diagnostic.json` | 原正向coefficients覆盖新结果后前面比较通过，停在destroy后立即核算737716非零 | 仅隔离诊断，不是优化成功；fence异步退休下立即零断言不能单独证明泄漏，未宣称生命周期通过 |

12.3的“删除三个world变换/plane叉乘”撤回：原position仍读，每consumer仍做视图基底变换/点积/消元/归一化；新增48R驻留与80×instance highWater bytes、加载/上传、dependent reads和branch。Surface/方向光没有共享已经完成的view setup。为一致性重新加入原正向核后，新产品无必要consumer或收益依据，不能因编译DCE部分算术就保留其容量/ABI。

half方向光只有与Tile组合负收益测量，无单独资格；本次一并恢复RGBA32F原未曝光irradiance，保留未来显式Q1紧凑产品目标，不追认独立收益。

### 12.5 清理范围与实际验证

- 删除失败shader/disabled profile开关、Worker basis生成/transfer、页尾上传、descriptor word18地址改义、页4MiB容量放大与instance inverse；实例回288B，页恢复authenticated payload与256KiB上界。恢复原正向homogeneous/CXY/世界属性，无诊断性原计算覆盖或生产新旧桥。
- 删除320B诊断counter/readback、half专用对照与错误时点owned销毁检查；保留独立完整CXY/normal oracle、近裁剪、Seed/HDR/identity精确对照及abort/retry/resize。测试专用冻结inline reference保留，production不导入；未删除数值合同换绿。
- 初始化publication/admission、pipeline queue、缓存、Renderer/示例改动与Worker原descriptor/topology准备路径未回滚；没有整文件checkout/reset。失败JSON/日志和旧性能原件全部保留，不批量清理`.local`。
- typecheck、fresh build:test通过；直接FrameProgram/shadow cutover/residency replacement合同23/23通过。独立前端24组4320 scalar最大误差0；生产oracle通过stable-PCF静止/移动与soft-PCSS的同帧精确HDR/Seed/response/identity、原R32 shadow、近裁剪、abort/retry和193×129 resize，无GPU/page错误。原件`.local/surface-step2-cleanup-{frontend,production}.json`及`surface-step2-cleanup-{typecheck,build,contract}.log`。这只证明清理后的正确基线，不是优化验收；未跑全库、全Bistro画面或性能配对。

### 12.6 新第二步讨论边界

本节保留进入路线B深入设计前的备选，当前B裁决以§12.7为准，路线A仍是独立讨论项、未获实施授权。

新入口为设计4.1：对比全局unique arena、融合回Native、硬件opaque forward与专用receiver/真实needs/低tap Q1。推荐最后一项作有界主线，但主要影响方向光约2.13ms范围，不能宣告P-01 mixed恢复或Arch-01完成。若要求显著消除Surface几何主耗时，应讨论架构级路线并扩展授权，不让小profile替代父目标。

尚未固定新ABI或移植新filter；核读Unity Graphics `0efc28ea742b1966b9dd9cc4489e58b986a13faf`发现Unity Companion License，不直接移植。新方案必须列编译器已DCE项、真实consumer、零收益税、0/50/100%覆盖、最坏页边/transition、命令/容量；用户讨论确认后才实施一个闭包并集中验证、一次scale1配对。当前停止，不跨步骤三。

### 12.7 路线B三门槛静态裁决（2026-11-15）

**否决本版硬件opaque重放作为步骤二的实施方案。** 是开工裁决，不是新的实测性能失败，也不否决所有硬件opaque路线。详细证明、容量和反推见[设计§4.2](../design/eengine-native-scale1-performance-reconstruction-2026-11.md#42-路线b静态裁决不作为步骤二实施方案)。

| 门槛 | 结论 | 证据及边界 |
| --- | --- | --- |
| 首遍＋recovery refs 完整且唯一 | **静态通过** | 合法Product校验拒绝重复根/child/group owner；`geometryTraversalPlan`按非重叠空间子树分批；`selection_reject`成功才转移范围，失败留首遍，recovery只走已记录子树/位。LOD DAG不重新排入空间节点。合法冻结世代/status=0下无需全局去重，并集容量按`8Σ B_i`加头/对齐；现有窗口会覆写，本轮没有新增retention，也没有宣称已验证重放片元逐像素完整 |
| 原CXY、几何平面及输出 | **硬件替代不通过设计门槛** | 正向一像素与quad差分不同，FP32有理外推无原容差/奇点/轴资格保证。原平面与原position可保持，但须同原角序、原余子式与奇异fallback；保守版本仍须原属性CXY，不能按“硬件替代全部恢复”算。原容差与HDR/Seed/identity/LOD/VT合同不放宽 |
| 净省2ms、容量及draw | **无足够开工依据** | 25.715ms基线中旧Surface 7.417ms；1.362ms还含不能删的VSM receiver。假设净去桶0.75ms、全重放税2/2.5ms，则需真正删除旧Surface的43.8%/50.6%。原索引＋光栅1.347ms只是参照；严格路径还要承担新增系数/plane、属性、Key/helper、VT/输出和命令。8192-ref示例的64B数据已64MiB，扣旧队列净增至少54.73MiB，未计refs/在途；缩窗增加draw。任何情景不是新实测或禁止未来优化的数学上界 |

原件：`.local/validation/surface-step2-before-headless/front/{summary,surface-directory}.json`提供时间与队列；`.local/validation/surface-step2-before/front/workload-summary.json`仅为另一轮同机位工作量，不与headless拼汇时长。没有本轮性能采集、质量复测或代码修改。初始化优化不动；不新增实验开关、缓存、replay图或以别的Q1替代此失败边界。

**步骤二回审条件：** 步骤二延期且仍未交付；P-01 mixed恢复、P-02真实采样/中间交通、Arch-01父目标继续追踪。重启B须给出不同的原合同可证明/低税表示及净成本根据，或新的明确Q1授权；不是增加容差、试换窗口参数或先写完再量。路线A未自动获批。步骤三独立启动，收益不记入步骤二。

## 13. 步骤三：轻AO与真实深度／Seed消费者（2026-11-15）

### 13.1 范围、数据流与成本

用户授权步骤二延期后先做步骤三，不进入步骤四；保持1920×1080／DPR1／scale1。旧§12中的停止措辞仅指当时的失败试验，不能覆盖本轮授权。

- scalar performance／fast Resolve改为中心raw depth＋四个已有WorkGuide的源平面／边连接／空间权重；删除全率四邻depth读取、目标法线重构及双侧normal16/target-plane。原权重阈值、strength、power、四相位代表和时域不变；directional/reference保留完整原输出与资格。Q1薄面／折角／轮廓取舍及成本在设计§8，不称Intel完整Denoise移植。
- `view_geometry_instances`既有producer每instance生成motion-normal的3个cofactor与determinant，frame stride288→336B（新增48×highWater容量／48×active写入）；AO temporal读同帧generation，删除每半率像素3cross/1dot。仍保留affine motion、奇异拒绝、独立lineage和有效history权重，不借材料identity冒充AO身份。
- SSSR逻辑mip0直接借两阶段visibility最终depth32；只拥有原nearest mip1..6，每role删4WH=7.91MiB、一次全屏复制dispatch及其读写。原NPOT保守max覆盖和所有消费者的逻辑mip编号保留；新增一个depth binding与mip0选择，sampled能力要求9→10。1×1只保留4B未消费coarse占位，skinny／odd完整写域独立验证。
- Seed像素ABI不变。NativeTemporalSeed持有唯一272B camera buffer、queue-order一次上传；Tiles／Surface／AO temporal／透明temporal receiver借用。删除Tiles私有camera、Surface内嵌272B、透明临时camera；AO camera416→144B。reset／abort只影响未提交角色，releaseHistory／destroy按last fence退役camera，设备丢失后重建。不把小camera节省包装为像素history大幅压缩。
- 仍未交付：RG16保守HZB、R32 coarse nearest和AO weighted hierarchy联合归约；AO与Native像素lineage不能直接合并。前者的首遍／recovery时点和NPOT／gutter仍不同；后者的身份／接受域不同。未新增无consumer产品，不宣告P-10／Arch-04全部完成；后续回审不能丢掉这些父目标。

### 13.2 集中正确性、生命周期与画面

隔离快照`.local/native-step3-qualification/`冻结本轮代码与当时外部初始化改动，避免另一个工作流持续写源码使fresh build失效；不还原／提交其文件。运行期间外部初始化工作另行提交`89a884e5`，本轮比较只用冻结快照，不能混归因。

- 快照及最终工作区typecheck／fresh build:test通过；直接FrameProgram／Seed／SSSR／AO contracts 36/36通过，Seed完整身份与camera账本A3单测另通过。快照后只有外部RendererCore初始化三处改动，未覆盖或回滚；最终工作区真实instance→AO temporal GPU复核通过。
- `xegtao-sampling-closed.json`：原四模式Main／weighted mip／filter验证，加新scalar四相位独立source-plane CPU oracle（斜面、单像素薄层、无效Guide、背景和odd边界），原1byte预算内；没有放宽旧容差。
- `xegtao-temporal-closed.json`：真实`view_geometry_instances`→AO temporal producer/consumer，rigid、非均匀scale/shear、镜像、身份重用、深度/法线拒绝、无效形变motion与reset通过。
- `ao-functionality-final.json`：真实Renderer四模式、所有AO debug、Native HDR strength、半径/单位、运动/动态遮挡、abort/retry、defer、odd resize、upscale、设备恢复及独立多View通过。strength最大1byte、16倍单位误差0、动态遮挡warm/cold均差0。旧fixture未选authored环境导致全黑，修正为实际authored consumer；空场景只检查AO history退休，不把仍有天空/FSR消费者的Seed错误要求为0。
- `sssr-algorithm.json`：完整nearest层逐值、odd/skinny、双lobe能量／identity／曝光／rate切换／abort/retry与GGX遍历通过。`sssr-phase12-production-final.json`：实际Renderer Base/Coat/unlit、IBL淡出与publication abort/retry/resize通过。
- `native-surface-frontend-production-closed-final.json`：移动、近裁剪、镜像/剪切场景、stable-PCF与soft-PCSS的HDR／Seed／response／identity和shadow与冻结正向reference精确一致，abort/retry／193×129 resize通过，无GPU错误。只迁移reference的camera binding，不改变原恢复数学或放宽输出容差。
- Bistro前后截图均已查看，机位一致，未见黑块、缺几何或明显轮廓漏AO；小场景运动由上述Renderer fixture验证，未做Bistro道路长轨迹或跨场景完整视觉资格。截图不替代该欠项。
- `final-pixel-seed-epoch`旧入口静态导入已退休NativeVisibilityPass／缺失S3 reference，不能运行、不称通过；实际AO Renderer device recovery及Seed独立合同承担本轮生命周期，未恢复退休owner。旧direction-a测试的A1/A2源码字符串断言已有不相干陈旧失败，未借本轮回滚生产实现。

### 13.3 一轮同条件性能配对

原件位于`.local/native-step3-qualification/.local/validation/native-step3-pair-{before,after}-ready/`，每侧128个完整timestamp帧。前值通过Vite loader只覆写本轮owner为`36acaaf0a`，保留相同的冻结初始化代码，RendererCore仅恢复本轮删掉的AO camera参数；映射hash见`effective-source-overrides.json`。前后sourceChanged/errors均空、GPU计时完整128/128，Geometry和资源账本释放后均0；未全库、未三轮跑分。

| 指标 | before | after | 实测变化 |
| --- | ---: | ---: | --- |
| 整帧GPU command mean |25.142784ms|24.718848ms|−0.423936ms，−1.69% |
| 整帧GPU P50 / P95 |25.165824 /25.886720ms|24.707072 /25.427968ms|均−0.458752ms |
| AO整stage mean |2.099200ms|1.824768ms|−0.274432ms，−13.07% |
| AO fullResolve mean |0.794624ms|0.521728ms|−0.272896ms，−34.34% |
| AO temporal mean |0.560128ms|0.564224ms|未证明提速，+0.004096ms |
| SSSR整stage mean |1.713664ms|1.575424ms|−0.138240ms，−8.07% |
| Surface193 mean |7.245824ms|7.253504ms|持平，不认领P-01收益 |
| 方向光299 mean |2.132480ms|2.123776ms|持平，不认领P-02收益 |
| renderSync submitted P50 |7.775ms|7.815ms|未改善 |
| capture窗口提交帧率 |32.87/s|31.81/s|未改善，非普通显示FPS |

单轮温度／频率会波动，不将1.69%外推跨机／全场景，也不把所有阶段毫秒相加。资源账本会话峰值约1012.41→1004.77MiB，是包含启动和瞬态池的峰值，不是驱动物理显存独立归因；SSSR每role删7.91MiB是descriptor事实。第一次工作区基线和因缺Spark mount失败的快照启动保留，不混入此配对。紧凑摘要见`.local/native-step3-comparison.json`，完整截图和逐帧原件在上述目录。

**本轮结论：** 已交付轻scalar AO、motion-normal producer、最终depth mip0及Seed相机直接共享的闭包，实测收益小但为正，不是2ms级加速。步骤二仍延期；三种深度层联合归约、像素身份共享可行性及更广视觉资格继续列欠项，不宣告整个N5或报告P-08/P-10全量完成。此为步骤三停止点；随后用户授权步骤四，见§14。

## 14. 步骤四N3实施（2026-11-15，本轮结果与欠项）

用户在已有设计§6及步骤4入口基础上授权连续实施，不再另起方案体系；保持scale1、不动初始化与示例面板并行改动，不进入步骤五。当前子范围完成有界phase支持／完整失效与chunk管理调度退休，集中验证结果如下；这不是整个N3／少segment目标完成。

已查明真实固定税：步骤三后值128帧每帧scope199为36次、206为72次；其mean分别0.105472／0.824320ms。慢速外部geometry快照三条shadow记录的count=0只是异步状态，不冒称128帧dirty全为0。VSM阶段2.70ms包含NativeExecutionBins约1.34ms，不全作可删除预算。

首个调度闭包：在每个refs窗口的begin_frame一次产生全部chunk的独立indirect args并清零其draw records；每chunk只保留prepare_source→emit_triangles→build_bins同一个compute usage scope，再消费该chunk独立draw。build_bins按bin0记录已执行chunk，最终commit仍在全部raster之后；退休begin_chunk／finish_chunk及其独立pass。source／triangle CSR／属性／原plane导数／所有页关系不变，不引入grouped triangle假阳性或额外VS。固定compute pass从2K+2降至K+1，raster仍K，不冒称已经做到单segment；额外indirect/draw容量O(KB)，纳入32／64MiB总预算和buffer限额。零dirty仍有固定命令但重工作indirect=0；不读取GPU结果决定本帧编码。

否决在本轮使用triangle-group union取代完整CSR：虽可缩mask，它会增加每incidence顶点内SAT／rank搜索或多发射无效三角形，dirty场景的额外VS无净收益根据；不以静态零dirty掩盖这个税。支持域复用须保留与实际receiver/过滤范围一致的资格、reset/abort和多view语义，不直接删temporal／MASK限制换速度。

### 14.1 实际切换与成本

`FrameProgramLowering`提供稳定域与真实jittered VP／hashed16-phase；`VsmReceiverDemandPass`只在相同owner、稳定域且已提交phase重访时略过生产与admission。新phase真实扫描并合并支持，score取max；最多32phase，超上界完整清除再生成。静态MASK不再全禁；view-dependent coverage、fog、透明、多View及本command spatial更新仍完整生产并撤销旧资格。只成功提交更新CPU资格，abort不标记phase。支持集／评分是有限相位保守并集，不称与逐帧单集合bitwise相同；fine竞争可能带来coarse回落。PCSS保留原support核，在并集上再扩张可能有额外保守页，不漏当前相位支持，不宣称最小精确并集。移动／持续streaming的reuse可为0，不能外推静态收益。

GPU无新增phase副本／full-rate cache，保留原requested／peak／admitted；host至多32×17相位数值＋稳定域签名。chunk独立参数新增`(K−1)×(48+16B)`bytes，B为双面分开的raster bin数；同一字节预算求完整K、binding/device限制不放宽。scratch共享key加入K，raster每bin uniforms/groups只建一次，K个bundle借用。Bistro总逻辑资源974771409→974851077B（+79668B），其中VSM scratch增加3920B，其余含上传/运行期暂存，不冒称全为固定VSM显存；峰值1053568241→1053650809B。未测驱动物理显存归因。

### 14.2 集中验证与原失败

- 工作区typecheck／fresh build:test通过，直接FrameProgram／shadow cutover／filter publication／VSM plan合同33/33通过；未扫全库。
- `native-step4-demand-final.json`：原fused/standalone的bits／score／PCSS depth逐值相同；新phase并集、peak非累加、重复phase不生产、domain／spatial／多View失效、abort不升级、33phase满容量reset、PCSS当前phase支持无漏，以及2056条selected-dirty hierarchy查询通过。不能由fixture外推移动全场景收益。
- `native-step4-raster-final.json`：迁移退休Product6／10-word refs fixture到当前G5 resident、8B refs、336B frame instance与现行ShadowMeshletBounds。baseline polygon及clip-distances真实两设备profile均通过大三角／gutter／opaque／MASK／mirror／梯度、3chunk、多bin131source、跨64扫描与尾chunk、两个refs窗口完成计数／只清页一次、零source／零dirty清旧draw、错误source拒绝、abort/retry和共享scratch退休；最终销毁fence后accounting为0。保留原8-ULP depth预算，未放宽容差。独立入口`vsm-resident-raster`不导入过时全链fixture。
- `native-step4-production.json`：真实Renderer stable-PCF／soft-PCSS、静止／运动／近裁剪的HDR／Seed／response／identity／shadow对冻结原正向核通过，abort/retry及193×129 resize通过；shadow failure0，无GPU/page错误。该小生产场景通过不替代完整Bistro释放资格。
- Bistro截图已查看，同机位没有明显缺物体、黑块或阴影断层；未跑长轨迹／跨场景完整视觉矩阵。两次128帧计时采集均完整、errors/sourceChanged空；**两侧采样后的Release都在未修改示例的`loader.cancel is not a function`失败**，未执行到资源归零检查，因此不称Bistro卸载通过。保留原失败，不吞异常、不改另一工作流初始化／面板源码；没有为了释放问题重跑性能。
- 初次快照启动缺`engine/.test-dist`工具依赖，失败保留在`native-step4-before/`；补工具junction后才产生下面ready配对。不把此宿主启动错误写成生产VSM失败。旧`vsm-quality-contract`还有退休全链imports，本轮不恢复旧owner；必要当前resident语义由新独立fixture与真实Renderer验证，原历史错误记录不追认通过。

### 14.3 一轮scale1实际性能

冻结当前代码与外部面板／初始化到`.local/native-step4-qualification/`，前值仅由Vite覆写5个本轮production owner为`64d38a82`，其它源码两侧相同，映射hash在`effective-source-overrides.json`。GTX1650Ti／Chrome156 headless／1920×1080／DPR1／scale1，同Bistro tavern-front pose，每侧128完整timestamp帧，仅一轮。原件`.local/native-step4-qualification/.local/validation/native-step4-{before,after}-ready/`，摘要`.local/native-step4-comparison.json`。

| 指标 | before | after | 判读 |
| --- | ---: | ---: | --- |
| 整帧GPU mean |24.527872ms|23.305728ms|−1.222144ms，−4.98% |
| 整帧GPU P50／P95 |24.510464／25.296896ms|23.265280／24.051712ms|各−1.245184ms |
| scope186（含fused receiver的Tiles两个scope总和） |1.316864ms|0.382464ms|实际需求复用后仍有普通分类，不能称纯分类核提速 |
| scope198 residency |0.117248ms|0.041984ms|不再每帧重复五段admission，其余touch/miss仍执行 |
| scope206 chunk compute |0.831488ms／72pass|0.678912ms／36pass|管理pass减半，空raster仍36次 |
| VSM相关非嵌套scope186＋198～209 |2.442240ms|1.239552ms|−1.202688ms；不是标签为VSM的完整stage所有owner |
| Surface193／方向光299 |7.226880／2.093056ms|7.236608／2.098688ms|基本持平，不认领步骤二收益 |
| 提交调用CPU P50／P95 |9.335／13.485ms|8.315／12.135ms|单轮窗口观察，不承诺跨机 |
| capture窗口提交率 |30.44/s|31.06/s|约+2.0%，不是截图瞬时显示FPS或无诊断普通FPS |

固定机位稳态128帧scope209无发生且scope186回普通分类，证明实际新复用消费发生；不以慢速异步count=0推断全帧dirty。收益主体是略过重复receiver／admission，其次管理compute，未做到完整少segment。单轮温度／频率有波动，不能把4.98%外推运动／fog／多View或与步骤三百分比相加。

**此批停止点（后续已继续）：** 首批实现保留，当时P-04减少K次raster／KB固定命令及Bistro卸载仍欠；后续用户授权连续完成分段减量，实际结果见§14.4。P-03运动／fog／透明／多View复用不因续作而自动完成，N3／Arch-03仍不标全完成；步骤二延期，不进入步骤五。

### 14.4 续作：source/page支持、少segment与固定命令减量

用户授权继续步骤四、重点减少raster分段与固定命令。已切换为设计§6.2的source/page candidate ranges：原128份triangle/page mask改每source一份support，真实原SAT在compute构建support、vertex拒绝额外候选；原triangle-plane／MASK导数、polygon／clip-distances／深度／所有实际页关系不变。当前生产没有旧CSR bridge或开关，旧source可由Git／冻结配对追溯。不是纯表示等价省带宽：额外VS／SAT成本显式保留，候选和真实incidence分别统计。

- **容量／调度：** 每source`40+4(P+1)+16B`；保持原32/64MiB预算、全部refs与dirtyPageBudget，不用截断完整页工作。segment同时受byte、device workgroup、u32最坏incidences约束。`FrameProgramLowering`用最大实际batch上界而非全帧clusterBound给窗口owner定容量；不修改selection、初始化与panel。每segment独立args、bundle／bins、唯一clear与最终commit延续前批生命周期。
- **独立验证：** typecheck／fresh build:test通过；33项直接合同通过。`native-step4-segments-raster.json`两种真实裁剪profile覆盖原完整画面／MASK／镜像／gutter／gradient、131source跨scan／尾segment、多窗口clear、零dirty／零source、invalid／abort／共享scratch退休与fence后归零。新增第二triangle完全离页的候选扩张用例，验证2×候选仍与独立CPU atlas depth／MASK输出一致；容差保持原8-ULP。`native-step4-segments-production-final.json`真实Renderer PCF／PCSS／移动／近裁剪、HDR／Seed／identity对照、abort/retry／resize通过，shadow failure0；真实incidence1394、候选2040（1.4634×）单样本，不外推Bistro或所有dirty帧。status尾部新增2个carry counter，无新GPU资源，既有前48B readback语义不变。
- **画面／生命周期：** 前后固定pose截图与移动后截图均查看，无明显漏几何／黑块／阴影断层；不是全长运动视觉资格。外部工作流已修复示例释放入口，当前冻结两侧均完成Bistro release，textureOwnerZero=true、geometry.totalBytes=0、errors/sourceChanged空；前批loader.cancel失败原件保留，不能追认当时通过。未编辑初始化、`examples/**`或面板文件。
- **配对方法：** `.local/native-step4-segments-qualification/`冻结当前外部工作与engine，before仅覆写5个本轮owner为上一批冻结after，映射及hash保存。GTX1650Ti、Chrome156 headless、1080p／DPR1／scale1，每侧128固定pose＋64按提交推进的0.05m／帧短道路移动，仅一轮；没有重复全套或改分辨率。原件`.local/native-step4-segments-qualification/.local/validation/segments-{before,after}/`，摘要`.local/native-step4-segments-comparison.json`。

| 指标 | 上一批实现before | 少segment after | 本轮增量 |
| --- | ---: | ---: | --- |
| 固定pose整帧GPU mean |23.645184ms|23.080960ms|−0.564224ms，−2.39% |
| 固定pose GPU P50／P95 |23.658496／24.444928ms|23.134208／23.855104ms|P95−0.589824ms |
| 移动整帧GPU mean |26.499072ms|25.673728ms|−0.825344ms，−3.11% |
| 移动 GPU P50／P95 |26.476544／27.525120ms|25.690112／26.542080ms|P95−0.983040ms |
| raster199／compute206次数每帧 |35／35|3／3|各删32次，−91.43%；不是零命令 |
| 固定pose scope206 |0.667136ms|0.060416ms|−0.606720ms |
| 移动 scope206／199 |1.206272／0.203776ms|0.441344／0.064512ms|含实际dirty工作，不外推最坏密集场景 |
| VsmGeometryRaster逻辑buffer bytes |33548784B|7092704B|−26456080B，约25.23MiB |
| 固定pose提交CPU P50／P95 |6.215／12.350ms|6.125／12.405ms|P50小降、P95未改善 |
| capture窗口提交率（静止／移动） |35.13／36.11 s⁻¹|39.02／38.22 s⁻¹|非截图瞬时FPS／无诊断显示帧率 |

同窗口量到的compute／raster时间减少与整帧不机械相加；前批1.22ms与本批0.56ms来自不同冻结外部版本，**不能相加成一个正式总收益**。本轮before有35段而非前批36段是当时冻结场景完整容量不同，故重新同条件配对而非拿旧after直接比较。移动时几何与驻留依然按实时路径精化，异步shadow refs快照9336／8483不是同帧因果等值证明；最后单次VSM readback两侧dirty0也不能冒称整移动窗口dirty0。最坏128×候选／全部dirty场景尚未性能资格，完整输出容量正确不等于所有场景更快；不隐去风险。

**本次重点交付完成：** 已真正减少raster分段、固定compute／draw命令与scratch，保留实际输出和完整提交；不是只重命名pass或压测零dirty。**步骤四父目标仍未全部完成：** P-03稳定fog／透明／多View独立贡献复用与运动保守域、跨场景／最坏dirty候选成本资格继续未交付。当前不以“第一批收益＋少segment”关闭N3／Arch-03，不进入步骤五，不自动提交代码。
