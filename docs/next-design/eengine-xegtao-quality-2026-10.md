---
id: eengine-xegtao-quality-2026-10
state: current
verifies:
  files:
    - OEngine/src/render/ao
    - OEngine/src/shaders/xegtao_preparation.ts
    - OEngine/src/shaders/xegtao_main.ts
    - OEngine/src/shaders/xegtao_denoise.ts
    - OEngine/src/shaders/render_debug_view.ts
    - OEngine/src/debug/RenderDebugView.ts
    - OEngine/src/render/passes/RenderDebugViewPass.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - examples/integrated/xegtao-lab
    - examples/lib/cooked-scene.ts
    - validation/labs/xegtao-lab/chrome.mjs
    - validation/labs/xegtao-lab/temporal-study.mjs
    - validation/labs/xegtao-lab/temporal-study-browser.mjs
    - validation/labs/xegtao-lab/temporal-report.mjs
---

# XeGTAO：真实场景诊断与源实现对齐

2026-10-24 用户结束本轮 VSM 优化，启动 AO 模块。首先交付独立 Bistro 门口示例、
真实中间产物视图、本机 Chrome/Playwright 诊断和固定 revision 源码审查。
本轮不先凭截图更换算法、降低采样质量或加入 AO history。
实际验证与失败只记在[执行计划](../next-execution/eengine-xegtao-quality-execution-2026-10.md)。

## 所选源与能力范围

继续选择 GameTechDev/XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`（MIT）
的 scalar、FP32 depth/math、depth-generated normals、Medium 2 slices × 2 双边 steps /
High 3 × 3、0–3 次 edge-aware denoise profile。
`XeGTAO.hlsli`、`XeGTAO.h`、`vaGTAO.hlsl`、`vaGTAO.cpp` 均已从固定 raw URL 核对本地参考文件。
详细映射在[来源账本 R05](../porting/next-renderer.md#r05--xegtao首选-ao-来源)。
不把 bent normals、Ultra、FP16 或完整时域画质资格声称为当前能力。
AO-2 仅在已有 Native Temporal/FSR 实际消费颜色时启用源定义的随机相位。

## Owner 与数据流

保持唯一生产链：Visibility reverse-Z depth → `XeGtaoPreparationPass` 的 normals 和 weighted
view-depth mip 0–4 → `XeGtaoMainPass` 的 visibility/1.5 与 LRTB edges →
`XeGtaoDenoisePass` 的最终 scalar r8 → Native indirect lighting。
可选 packed scalar 无消费者时由 FrameGraph 剔除，不增加一套算法或 readback 控制。
Renderer 是 composition root，调试通过 `RenderDebugViewPass` 消费现有产品。

新增调试只暴露实际 prepared/main 产品；不执行替代 normals 或重建一套 AO。
`none` 不添加显示 pass，只有选中的 debug consumer 延长相应 scratch 寿命。

| 视图 | 数据与解释 |
| --- | --- |
| 最终 AO | final scalar，白色无遮挡；AO off / strength 0 为白色 |
| 原始 AO | raw r8 ×1.5；已包含 finalValuePower，尚未降噪、未应用 strength |
| edges | 两位 LRTB 连通性，RGB 对应左/右/上，底方向叠加白色 |
| normals | 实际 R11G11B10 UNORM 重建视空间法线，解码 normalize 后 ×0.5+0.5 |
| depth mip 0–4 | 实际 weighted depth，z/(1+z)，世界单位；按逻辑 floor-halved extent 取样，排除 padding |

中间视图要求启用 AO；UI 禁止关闭 AO 时继续选中，内部缺失 producer 直接报错。
背景中间视图为灰色，最终 AO 背景为白色。调试 bypass exposure / lighting，显示仍经过 present 的显示编码。

## 场景与浏览器闭包

完整复用本机 `bistro-fixed-high-r2` 的 scene manifest、四个 Geometry Products 和 image products。
GLB 不复制进仓库、不在线 re-cook，也不裁掉难渲染的场景区域。
Cooked loader 与 dev-only Bistro 路由为共享示例工具；示例不能导入兄弟 integrated 示例。
模型缺失应明确失败，不用小场景代替。

相机以实际 cooked 坐标中的门口为准，通过本机截图确认。
默认 VSM/SSR/SCGI/Bloom/FSR/jitter 关闭，AO 保持 full resolution；固定曝光，提供间接漫反射隔离。
完整画面可显式开启既有时域抗锯齿观察累积，独立 AO debug 保持固定采样相位。
独立 scalar debug 不混入材质 AO；完整画面材质 AO 保留，所以 AO off 的完整画面不保证没有暗缝。

Playwright 使用安装的 Chrome、新 profile、新 document；原始 artifact 存 `.local/validation/xegtao-lab/`。
检查非恒定实际 AO、off/strength0 中性值、radius、denoise、quality、奇数尺寸、所有中间视图与释放。
按 pass timestamp 保存 diagnostics，计时关闭调试视图；数据不足/不可用不记作 0ms。
这是主动诊断，不替代正式同条件整 Renderer 画质、P50/P95 或 source numerical oracle。

## Cost Card 与后续优化判据

这次新增显示每 output pixel：一次 raw depth read + 一次选中产品 point read，
一次 rgba16float write（8 bytes），再复用现有 present。新增 full-screen triangle 一次；
无 atomics、barriers、独立 frame submit、生产 readback、history。
占用 output W×H×8 bytes 加所选产品的延长生命周期；关闭视图 ADD=0 GPU passes/bytes。
理想/通常/最坏均按 output extent 上界，正常图形主链不承担这笔诊断税。

AO-1 初审发现的差异如下；这是切换前记录，AO-2 已替换的项目以后一节为准：

- Source 使用一张 depth mip chain、硬件 point mip sampling；本地五张 r32float 与动态 switch。
- Source prefilter 同 dispatch 写五个 mip；本地按 storage limit 写 2/4 个，剩余独立 dispatch。
- Source denoise 一 lane 两个相邻像素、gather 复用；本地一 lane 一个像素，9 AO+5 edge point loads。
- Source 支持 FP16；当前选 FP32 profile，切换精度须单独说明质量、设备与数值依据。
- Source 无 TAA 时 noiseIndex=0；本地也固定 0。静态噪声不是 temporal convergence；不得只旋转噪声而没有配套 accumulation。
- Source 自身 denoise=0 仍运行最终变换，用 beta=1e4；这不是本地漏关 pass。

以上差异本身不是已证明的瓶颈。AO-2 依据实际分段成本与数值/画面差异，
选择忠实源内核执行方式；每个优化另算 0/50/100%收益与 break-even。
不得通过缩分辨率、减少 sample/profile 阶段、静默换 normals 或恢复历史 effect owner 假称性能优化。

## AO-2：2026-10-25 源偏差修正与执行闭包

用户继续授权先定位颗粒，再按架构优化；采样数、分辨率、FP32、边缘/薄遮挡语义全部保留。
独立 CPU reference 按固定 HLSL 的函数表达，真实 GPU 运行 production WGSL。
原失败见执行计划：Main 三类输入最大1 LSB，denoise 闭合边缘最大16 LSB。

颗粒需要分开判断：Main 的 Hilbert/R2 随机积分本就有空间方差；
`XeGTAO.h` 1.21 的单遍 sharp filter 在 TAA 开启时足够，并未承诺单帧无颗粒。
原生产 lower 即使有 Native Temporal/FSR consumer 仍固定 NoiseIndex=0，缺少源定义的64相位。
原 denoise 将 `saturate(1.5-sum)/1.5` 错写为 `saturate((1.5-sum)/1.5)`，
必须修复但不能将它冒认为全部静态颗粒的根因（旧实现会对孤立像素过度泄漏）。

原子切换以下闭包：

1. Preparation 生产一张 padded r32float 五级 mip chain；每一级仍完整保留16×16 tile gutter。
   首轮2/4个 mip 与其余 reduce 用独立 subresource view，在 FrameGraph 上对同一资源逐次 write version。
   Main、debug 等直接 consumers 同批切换；删除五独立纹理产品。
2. Main 以动态 mip 的 `textureLoad` 取同一纹理，仍按逻辑 floor-halved extent 计算坐标并 clamp。
   不改任何 slice/step/noise/falloff/horizon/integral；不以 padding 纹理尺寸代替逻辑尺寸。
3. Denoise 忠实移植 donor 一 lane 两相邻像素与3 edge +4 AO gather，保留所有 cardinal/diagonal、
   symmetric edge、受限 leak、0次时 beta1e4、逐遍量化和末遍 strength。
   奇数宽度最后 lane 只提交有效像素，夹取邻居由 point-clamp sampler 实现。
4. 仅实际消费 temporal color 的正常视图、denoise>0 使用 submitted frameIndex%64；
   bypass、独立 AO/raw/debug 视图、denoise0 保持0。复用现有 temporal/reset/abort 事务，
   不创建 AO history、proof、cache 或 GPU→CPU→GPU work control。

成本卡：mip chain 与旧五级 FP32 的像素 bytes 相同；4个 sampled bindings 和纹理对象消失，
每个 horizon depth load 删除5路 texture switch，不增 pass、atomics、barriers 或 submit。
denoise 每像素14次 point load → 每两个像素7次 gather（逻辑 fetch texels 总量仍28，不能声称带宽减半）；
lane/地址指令有复用，额外一个设备期 point-clamp sampler，无新增图像/history bytes。
noise phase 在既有96B constants 内，不加 GPU 工作或纹理读取。

收益候选以同条件 GPU 测量决定保留：理想100%有效复用时仅节约上述分支/地址/调度；
50%有效复用时允许实测小收益；0%时不得增加常规 pass/内存固定税。
sampler/gather 的硬件代价未知，break-even 是相同输入/完整输出下测得的 Main/denoise pass成本；
若 gather 比旧 point 更慢，应拒绝该执行候选，不能降低算法工作换数字。

验证依次为小型源公式 oracle（含边界、奇数、关闭、0–3遍、noise相位）、mip准备2/4输出能力档、
FrameGraph 唯一产品/依赖/退休、真实 Bistro 当前视角及 temporal 切换。
保留原失败；不运行上游 D3D 二进制时明确仅为固定 source 的独立 CPU 表达，不提升整个上游工程 adoption。

本轮已完成该闭包与有界成本核对，详见执行 AO-2。High Main 的动态 mip 取样未测得提速；
保留单一 mip 产品以降低资源/绑定数量，不把结构精简冒称为 GPU 性能提升。
继续优化 Main 应先验证源码默认常量特化等候选的实际收益与动态参数合同；本轮没有引入该候选，
也没有改写采样分布、减样或合并有真实依赖的阶段。

## AO-3：Main执行与瓶颈拆解

2026-10-25用户继续授权。先在真实Bistro同一帧的prepared输入上重放生产Main，
验证计时可重复，再分别测depth读取、sample位置/LOD、horizon几何和最终积分的counterfactual。
这些验证专用消融不是生产变体或可用质量档；编译器DCE与GPU重叠使差分不可相加，
不能把删除某段后的差值伪称独立硬件单元的精确时间。
诊断只在validation拥有pipeline/queries/readback，不让Renderer/FrameGraph解释算法内部调度。

源固定revision与license不变。优先核对 `XE_GTAO_USE_DEFAULT_CONSTANTS`、
`XeGTAO_MainPass` step `[unroll]`、source point mip sampler与本地整数坐标适配。
默认常量候选只在真实参数等于默认值时生效；合法动态tuning必须保留，finalPower/radius/noise仍晚绑定。
不能以删除thin compensation合法参数、改采样分布或近似积分减少工作。

Cost Card：默认特化候选删除每step通用pow与默认thin=0时的两次额外length/select，
High每pixel9个step、18个双侧深度读取全保留；不增纹理、bytes、readback、atomics/barrier/dispatch/submit。
代价是有限compiled code/PSO与默认/动态参数选择；不能按材质实例生成变体。
展开候选只改变静态控制流和常量折叠，0/50/100%收益分别是无折叠/部分/全部控制与固定算术删除，
最坏是代码尺寸/寄存器压力增加；break-even用同输入完整输出的Main时间决定，慢则拒绝。
生产消费者与唯一owner不变，所有采样、falloff、horizon、积分、量化语义通过独立source oracle与真实场景差分核对。

point sampler候选忠实于source `SampleLevel`：完整逻辑mip footprint映射到padded物理纹理，
最上界夹到逻辑最后texel中心，负UV由硬件clamp；不允许直接按padded extent改变取样。
新增一个device期nearest sampler与一个binding，不加像素工作/bytes/pass；
代价是每step额外逻辑/物理UV换算，若代价超过integer textureLoad则拒绝。
16倍数完整对齐域可直接用源UV，但不为该候选恢复第二套owner或改动odd-size语义。

实测选择：Main保留一套8×8、动态参数kernel，使用source nearest point-clamp sampler；
对齐16域直接用源UV，非对齐域按logical/padded比率映射并夹到逻辑最后texel中心。
原始UV仍参与view position重建；整个选定mip、双侧sample数与积分保持。
中心/四邻改用源valuesUL/valuesBR两次gather；默认thin=0走统一条件分支，
避免select预先求两次length，合法非零thin分支完整保留。
默认常量pow平方、全展开、线程组变形、手动mip右移均未进入生产；选择依据见执行AO-3。

最终Cost Card：GPU图像/缓冲bytes、96B ABI、PSO数、dispatch、submit、history均不变；
新增一个device期sampler与Main binding7，四个sampled textures与两个storage输出不变。
High的18次horizon深度sample完整保留；对齐域删除手动floor/整数坐标clamp与逻辑尺寸换算。
非对齐域保留精确逻辑footprint换算，不按padding改变样本；两次gather名义取8个texel，
替代5个load不能被说成带宽下降。thin=0时每pixel最多避免18次重复length，
thin>0仍完整计算原weight。无新增atomics/barriers或逐帧GPU对象。
0/50/100%对齐帧占比只改变上述坐标成本的收益比例，不改变算法工作、资源上界或运行owner；
非对齐数值/生命周期已验证，实际1080p长采样与跨GPU性能未在本单元宣称。

## AO-4：残余颗粒与实际时域累积

2026-10-25用户继续要求先定位效果原因，不加模糊掩盖。固定XeGTAO scalar源仍为同一MIT revision；
其时域依赖为外部TAA，不把本地Native Temporal/FSR称为XeGTAO内置denoiser。
保留1遍源空间filter、beta1.2、原边缘/对角、样本数、FP32与所有细节。

诊断读取真实Bistro raw/final AO、edges、时域输入HDR、Analyze coverage/reactive/change/confidence、
Resolve history（RCAS前）与RCAS后，核对GPU constants的phase、jitter和valid。
以无jitter固定/变化phase、实际jitter、AO off、慢相机运动/停止/切镜区分空间偏差、时间方差、
历史误拒绝及锐化放大。phase平均只作同输入收敛诊断，不冒充ray-traced ground truth。
来源数值/行为差异先与source核对，不能通过放宽depth/identity rejection或强留旧history消除颗粒。

Cost Card：新增工作只在validation observer中，固定五个64×64 ROI和有界readback/CPU统计；
不进入生产，不新增AO history/cache/stage/submit。若发现生产修复，按实际owner的完整公式/事务闭合，
不能为AO新建第二套TAA，不能调大空间filter或降低锐度来冒称算法修复。

Resolve探针在原生产dispatch之前、同一encoder内重放五个ROI，复用原全部bindings与WGSL计算，
只替换invocation坐标、删除color/luma history stores并记录alpha、方差盒裁剪距离、锁和instability。
它不写任何生产资源；真实生产Resolve/RCAS及其事务保持。observer和probe分别20,480像素，
storage+readback各约1.31MB与0.66MB，总约3.94MB，GPU读取后才供离线统计，无当前帧控制反馈。
该运行受readback同步影响，不能用于生产性能结论。

同一XeGTAO固定revision的 `IntelTAA.hlsli`、`IntelTAA.h`、`vaTAA.hlsl`、`vaTAA.cpp/.h`（MIT）
仅作Reference：源演示外接Intel TAA；`GetFinalColour`更新confidence为 `1/(2-inWeight)`，
host默认LerpMul0.99、LerpPow1、variance gamma0.75–6、FP16关闭。
本地Native Temporal是既有AMD SDK1.1.4具名profile，不是Intel TAA移植；
当前重建权重、motion limit、variance rectification、lock与RCAS均保留，不能混入Intel权重当成局部修复。
