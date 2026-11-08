---
state: history
---

> 旧混合示例记录。展示入口已拆为 Weather 与 Transparency；联合回归场景迁至 validation/cases/transparency-environment/combined-scene.ts。以下数据保留原条件，不是新示例性能结果。

# Weather Valley · 光与介质（M1–M4）

M4已接到本示例。本轮性能重构把展示重点改为**太阳体积光柱与太阳光晕**：近场高度/局部雾消费共享的云太阳遮挡和VSM几何遮挡，展台后石肋柱提供真实透光缝隙；保留大气前向散射，并启用既有Bloom。没有发光圆锥或假光束mesh。Point/Spot仍可手动开启，但默认关闭，避免把局部灯束误作太阳体积光。

面板可调高度雾、能见度、基准高度、衰减、g、有限雾域、局部体积，以及太阳方向/高度/强度、云层与天气。太阳光柱氛围按钮不移动相机。Display新增光晕/Bloom开关，保留几何调试。按用户要求，当前默认内部比例为 **1**，FSR仍开启；云自身仍按内部尺寸的四分之一宽高计算，细几何、SSSR/VSM开启、GI关闭。面板可手动调整渲染比例；下文`.67`性能数据为前轮测试条件，不代表当前默认。低频体积阴影与云边缘较旧逐点profile柔和。真实细节/限制读正式设计§16。

旧性能记录只供追溯，不代表本轮输入或画质。GPU采样会先预热所选诊断管线，单独记录preparationMs，之后再记录稳态host提交率和同钟command区间；不把分钟级诊断编译算成FPS。loading只在首个实际提交后宣布出图。初始化仍须以最终测量说明，不因为减少编译数量宣称秒开。

在 `examples` 下运行 `npm run demo:weather`，打开 `http://localhost:5183/modules/weather-transparency/index.html`；全库server也可使用5173同路径。

24×24km、512×512网格的程序化山谷，按高度/坡度/确定性noise写入草地、岩石与山顶vertex colors，无外部模型或贴图。中心320m范围保持平坦，独立水平展示台斜向取景，象牙粗糙球/翠玉釉面球、金属球、反射板、交叉透明片和透明球用于比较材质与天气。球源网格64×96；全场源三角形约57.3万，实际GPU工作由Geometry LOD/culling决定。

默认原生渲染比例1、LOD SSE 0.5px（数值越小越细），FSR3开启用于时域重建；可在Geometry面板调整SSE、HZB、Cone以及实际支持的meshlet/LOD/normal调试视图。提高精度会增加实际几何和像素成本。地形Product先准备，再加入展示台几何，避免小Product主导初始窗口。

只保留材质展示取景，鼠标左拖旋转、右拖平移、滚轮缩放。低层云底默认3300m、厚1600m，中层7200m、薄云11000m；山顶约2km，地形中心海拔0，展示台和物体统一抬高20m，相机/target同步上移20m。面板逐层支持云底、厚度、密度、shape/detail、高度轮廓、weather contrast、覆盖柔度，并提供风、时间、吸收/散射、太阳与透明控制。时钟默认暂停；透明运动独立于天气时钟。

复用 `ExampleDebugPanel` 和独立DevTools。顶部显示实际提交FPS；Diagnostics按需采90帧并等待准确GPU收据，提供full分项、command-only、diagnostics-off和work诊断变体。full使用正常shader，work才统计实际rays/steps/air/source与拒绝原因；work耗时不能代表正常性能。更新阶段同时给出发生频率、条件分布和全帧摊销；真实未执行帧可计0，缺失/失败绝不补0。整帧用command elapsed和区间并集对账，不能把owner的P50/P95相加。UI按raw GPU起止位置画时间线；提交FPS不是呈现FPS。首次shader/cook/LUT生成与稳定帧分开看。

当前诊断与cloud版本/零几何接线修复读[2026-11-08详细性能报告](./weather-transparency-diagnostics-2026-11-08.md)。后面的早期窗口保留追溯，不代表修复后预算。最新1920×912实测：天空占比大、关闭SSSR/VSM/FSR、暂停天气仍43.81ms，cloud36.44ms、Solar/IBL没有更新；不能继续主要归因IBL。完整方法、长尾、实际工作量与未覆盖项以报告为准。

当前为M1–M4观察场景，已接入高度雾、两个RGB局部volume、Spot/Point体积散射、太阳雾阴影与透明联合消费。不含雨雪或物理折射；BLEND是覆盖混合，透明不作为SSSR hit。Surfel GI默认关闭。

`npm run typecheck:weather` / `npm run build:weather` 检查和构建本示例。


完整性能复核（2026-11-08）

前一版1440×900分项分布不足以解释1080p实际帧率，本节替换其结论。主输入：NVIDIA Turing / Chrome156 headless硬件WebGPU，1920×1080、devicePixelRatio1、SSE0.5、FSR3开启、AO/GI/Bloom关闭，固定相机，约57.3万源三角形；天气coverage.45、默认三层，播放速度1。每个条件warm20个实际提交，采90提交帧，全部90 GPU command样本有效，无timing gaps或dropped。动态条件时间持续前进，密度场相位不同；顺序运行无频率锁定，差值是定位证据而非正式净收益认证。

| 条件 | 实际提交FPS | GPU command均值 / P50 / P95 ms |
| --- | ---: | ---: |
| 天气暂停，完整诊断 | 18.76 | 53.31 / 52.73 / 58.39 |
| 暂停，仅关闭SSSR | 20.21 | 49.39 / 49.14 / 52.67 |
| 暂停，仅关闭Cloud（保SSSR/大气/透明） | 38.02 | 26.19 / 26.00 / 27.71 |
| 天气播放，比例1，完整诊断 | 14.67 | 68.04 / 70.99 / 74.19 |
| 播放，比例.7，完整诊断 | 23.68 | 42.09 / 38.72 / 50.09 |
| 播放，比例.7，诊断关闭 | 23.86 | 无timestamp，不填0 |
| 播放，恢复比例1，诊断关闭 | 14.84 | 无timestamp，不填0 |

Command时间由既有query owner在同一production command前后各一个compute marker测量，涵盖两者之间copy/clear/pass gaps，不含排队等待、submit前CPU工作和浏览器compositor/present。不是以scope P50之和冒充整帧。

完整播放90帧中28帧无IBL更新，command均值58.93/P50 58.57/P95 61.84ms；62帧更新，均值72.15/P50 72.35/P95 74.26ms。全帧加权均值 `(28×58.932312+62×72.153116)/90=68.039977ms`，对应1000/68.04≈14.70，与实际14.67FPS闭合。10Hz为绝对时刻tick；低帧率下大多数帧跨tick，IBL不是稀有尖峰。本段90帧约6.14s，更新约10次/秒。IBL全部采样帧平均7.10ms，发生更新时约10.31ms；不能直接把更新条件P50当每帧成本。

同一代表性更新帧433（按command中位选取）的完整对账：

| 部分 | 同一帧ms |
| --- | ---: |
| 云view积分/reset+demand+temporal | 26.322400 |
| 云solar（含current和相容lighting scope） | 5.881344 |
| Cloud IBL capture+diffuse/mips/GGX | 10.082784 |
| Native Surface（BRDF/太阳云影/IBL等） | 9.777152 |
| SSSR全链 | 4.470080 |
| FSR全链 | 6.167968 |
| Transparency（两遍/分层OIT） | 1.153760 |
| 唯一Environment Resolve | 1.325056 |
| VSM及shadow work | 1.484384 |
| Geometry/visibility/HZB | 1.683968 |
| Temporal seed/present | .915328 |
| 已计native scopes合计 | **69.264224** |
| 未覆盖间隙/copy/clear/marker等净差额 | **1.723552** |
| 实际完整GPU command | **70.987776** |

这帧云view约37.1%、solar8.3%、IBL14.2%，天气三项约59.6%；Surface13.8%、FSR8.7%、SSSR6.3%。占比来自同一帧，非相互独立P50相除。

CPU/队列：播放比例1时实际编码并提交的render call P50 3.525/P95 5.04ms；90提交期间352次RAF因GPU完成准入暂缓（与FrameCoordinator completionDeferredTicks增量352完全对应），2个in-flight上限，不是publication等待或瞬态预算超限。绝大多数无提交render call接近0，故旧Render call读数误导。提交到completionObserved平均126.51ms含排队/浏览器回调，在两帧在途情况下不能当单帧GPU时间。CPU Execute与其内部Pass encode嵌套，不可相加。GPU-bound，不能把CPU3.5ms再加到GPU68ms机械解释FPS。

诊断对照第一轮独立窗口：暂停off17.87FPS、command-only17.65、full16.79；播放off13.30、command-only12.26、full12.55。不同窗口有热状态/天气相位差，不给诊断开销精确百分比；恢复比例1后的off14.84与同轮full14.67接近，低帧率不是诊断造成。首次shader/cook/atmosphere/DFG不在稳定采样中。

源码成本解释：相机half-grid=960×540=518400 rays，即使暂停仍每帧积分，cloud段最多500主步，每点包含空气LUT等效系数、多次density/secondary sun2/ground3、solar knots、8octave phase；增加球体面数不是此项主因。太阳3×256²×48≈944万density/scope，current每新time更新，IBL需要相容tick scope时另计；复用无dispatch。IBL128²完整capture后diffuse、7次source mip、8次GGX，保持完整generation，mip0复制及其余128sample原profile；单个136 scope跨这些dispatch汇总，未独立拆分capture与filter，不虚构各自比例。Surface全率着色大量地形像素并读云solar，关闭Cloud除了view还改变Surface开销；关闭效果差值不是纯单pass时间。FSR即使native比例1仍执行temporal/upscaler阶段。prefix一般地面透明位于云前，当前透明约1ms；云内高overdraw仍另有M3压力风险。

本轮没有修改生产算法。优先方向是减少相机云实际sample/昂贵空气与光照重复工作，其次solar每sample读取/构建和IBL完整更新；需要独立数值/动态画质再决定profile，不为提高帧率暗改质量。维持精细几何默认1比例；用户可手动选.7。完整原始数据：`.local/weather-m3/example-total-performance.json`（off/span/full）与`example-ablation-performance.json`（对照、逐帧、CPU、准入、resolution），预览`raised-gallery-final.png`。

面板新增完整分项采样、command-only、diagnostics-off实际FPS三种显式按钮以及JSON导出；采样结束恢复mode，平时不常驻GPU读回。逐帧JSON包含same-frame nativeSum/command/uncovered、有效状态、CPU scope与提交序号；span-only不猜IBL分类，不把整段当未覆盖差额。FPS为提交率，尚未取得浏览器displayed frames/compositor trace、跨GPU、GPU clocks/功耗与OS实际驻留，不能将此本机复现等同用户机器精确耗时。


2026-11-08 P1～P3后续诊断：当前生产已改四相位/repair、200m空气macro与carry、地面total tau、current太阳供分帧IBL，上述“未修改生产算法”是前一轮记录。最终1080p90帧暂停GPU均值37.28ms/P95 38.39、26.72提交FPS；播放40.12ms/P95 41.77、24.86FPS，诊断off25.11FPS。IBL scope252～255分别capture/diffuse/mips/GGX，全部纳入逐帧统计；`iblUpdate`现在表示有IBL构建工作，不等于完整generation发布。实际完整更新约4.14Hz、非旧10Hz。边界画质修正前36.82ms不是最终结果。两轮天气相位/热状态和IBL频率不同，不作正式同质量速度对比。详细改造/失败/验证范围读[执行记录](../implementation/transparency-environment-execution-plan.md#2026-11-08--p1p3实施与集中验证结果)，原始JSON/PNG在`.local/weather-m3/p123-*`；仍未达原生30FPS，不进入M4。


2026-11-08 M4示例集成验证：`typecheck:weather`与`build:weather`通过；1280×800硬件WebGPU浏览器实际出图，晨光→通透→蓝调→晨光最终构图切换至39个submitted帧，两个local volume正确增删，错误列表为空。仅作接线/外观检查，没有采集正式FPS或GPU成本，不以短窗口面板FPS作为性能结果。测试进程限制两个逻辑CPU并单独运行，原始截图/JSON位于忽略目录`.local/weather-m3/example-m4-*`。


2026-11-08 M4性能重构最终窗口：1080p输出/.67内部/细几何/VSM+SSSR+透明+Bloom，太阳光柱静止24.42ms/40.09提交FPS，晨雾26.45ms/34.34FPS，天气播放30.25ms/32.72FPS；恢复旧太阳/雾/局部灯并原生比例1为50.60ms/19.68FPS。各30帧GPUcommand，非正式同质量benchmark；新profile牺牲低频体积/反射精度，保太阳BSM/VSM遮挡、逐介质HG。首图约48秒，仍慢；runtime程序地形cook未改成离线包，不能称秒开。最终Shader与GPU验证、原失败详见[联合执行计划本轮收口](../implementation/transparency-environment-execution-plan.md#2026-11-08-m4性能重构执行abc已实施并集中验证)。

2026-11-08 M5：默认renderScale=1。完整24km/572966输入三角形/32实例生产case已加入`validation/cases/transparency-environment`，覆盖独立/联合、运动、prefix压力、多View/Scene、resize、abort/retry与真实device loss。修正共享SSSR准备、相机后方Fog、透明前缀需求/二分lookup、云内蓝色地平线。原生1080p静态GPU47.35/50.76ms(P50/P95)，运动58.64/62.83ms；diagnostic-off平均提交间隔47.76ms，不能称60FPS。源/数据/限制及未关闭资格读[执行计划M5记录](../implementation/transparency-environment-execution-plan.md#2026-11-08-m5实施与联合验收结果)。
