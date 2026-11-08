---
id: weather-transparency-m4-startup-audit-2026-11-08
state: history
verifies:
  files:
    - examples/modules/weather-transparency/main.ts
    - examples/modules/weather-transparency/scene.ts
    - examples/modules/weather-transparency/media.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/fog.ts
    - engine/src/shaders/sssr_intersect.ts
---

# M4 Weather Valley：启动与渲染性能专项审查

2026-11-08。源码基线 `52103c1f6` 加工作区现有示例集成修改。本次只审查、浏览器注入观测和短窗口 GPU 对照，没有修改生产渲染代码，也未进入 M5。本报告是日期化诊断及优化建议，正式架构变更仍归[联合设计](../design/transparency-environment-final-design.md)和[执行计划](../implementation/transparency-environment-execution-plan.md)。

## 1. 本轮条件与可信范围

Playwright 启动独立 Chrome，硬件 WebGPU；adapter 返回 NVIDIA/Turing，未公开具体型号。单个测试浏览器串行运行，测试进程限制为两个逻辑处理器、BelowNormal，避免再次打满 CPU。用户原浏览器未关闭，未锁 GPU 时钟，因此不是独占机器正式性能资格。该 CPU 限制会影响初始化时长，不能把此处秒数视为用户机器的精确启动拆账。

相机固定 `[225,127,335]`，天气时间暂停，三云层、coverage .38，SSE .5，FSR 打开但 renderScale=1，VSM 保留。每个开关后至少等待五次实际提交，960×600 普通着色器每组八帧；另一个浏览器六帧工作量统计及六帧 1920×1080 普通着色器。统计模式 `full` 使用生产着色器，`work` 才使用插计数的诊断着色器。没有把 work 的绝对耗时用于预测生产速度。

GPU 总数使用同设备 timestamp 的 command begin/end，不是把 inclusive scope 简单相加，也不是 `1000/FPS`。所有表内窗口有效时间样本完整，误钟/缺失为零；未归属区间均值 960×600 约 .44–.90ms，1080p 约 2.01ms。两个浏览器没有 page error。

原始数据和可重复脚本在本地忽略目录：

- `.local/weather-m3/m4-performance-audit.{mjs,json,log}`：启动与五组开关。
- `.local/weather-m3/m4-performance-audit-detail.{mjs,json,log}`：工作量与 1080p。

样本短、开关顺序非随机，不提供正式 P95 资格，不代表运动、所有太阳角度、动态 IBL 更新或所有 GPU。开关差值包含产品分流、历史、光照变化，不能全部归给某一函数。

## 2. 实测：本例首要问题是 M4 联合介质消费

| 条件，960×600 | command 均值 / 中位数 ms | Cloud initial 均值 | Environment Resolve 均值 | host 提交 FPS |
| --- | ---: | ---: | ---: | ---: |
| 完整晨雾、SSSR 开 | 133.05 / 132.54 | 85.09 | 25.48 | 7.68 |
| 同场景关闭 SSSR | 127.15 / 125.05 | 86.52 | 26.00 | 7.84 |
| 进一步去局部体积/局部灯/雾阴影，仅高度雾 | 70.75 / 70.18 | 45.39 | 14.54 | 14.57 |
| 再关闭高度雾，保留云 | 13.73 / 13.40 | 3.89 | 1.73 | 60.15 |
| 再关闭云，保留物理天空 | 7.30 / 7.33 | — | .26 | 68.67 |

以上采样内 Solar/IBL 均未更新。这个结论仅适用于静止窗口，但足以否定“此时主要慢在云 IBL”。完整窗 Cloud repair 约 .007ms，不能继续套用前轮 M3 的 repair 排序。

1920×1080 同晨雾完整场景，六帧生产着色器：command 均值 **388.13ms**，中位数384.75ms，host提交 **2.64 FPS**。Cloud initial276.97ms、Resolve55.53ms、SSSR intersection所在scope11.95ms、透明10.59ms、NativeSurface9.48ms、Fog source3.02ms。Cloud initial与Resolve合计约85.7%的command时间。实际执行 render call 的CPU中位数12.95ms；并非 JavaScript 每帧占了388ms。GPU completion admission会大量拒绝新提交，RAF仍在跑，不能靠增大in-flight制造吞吐改善。

该 1080p 窗口复现了用户所述严重卡顿，但不宣称与用户当前窗口/DPR完全相同。

## 3. 最优先修复：无需求像素错误分配 prefix，摧毁时域收益

`CloudView.integrate_ray` 读取 `requested_world`，以

```wgsl
intervals.count > 0u && requested_world * scale >= intervals.ranges[0].x
```

决定分配prefix。无请求时请求值为0；Fog扩展后的首区间从0开始，判断变成 `0 >= 0`。因此本来没有透明接收需求的像素也执行 `atomicAdd`，包括分配溢出的像素都被设成非 `0xffffffffu` page marker。输出 `L.a` 以负号标记该状态。

下一帧 `classify` 把这个有符号 `L.a` 直接用作重投影距离，并且后续要求 `estimate > 0 && old_l.a > 0`。`CloudTemporal` 的全局valid可以为1，但每个像素都无法接受历史。不能只在一处加abs：必须统一代表深度、prefix需求标记、age和history consumer语义。

960×600 work第一帧实测（半网格480×300）：

| 项 | 数量 |
| --- | ---: |
| gridPixels / initialRays / prefixAllocated | 144,000 / 144,000 / 144,000 |
| historyValid / historyResetMask | 1 / 0 |
| historyAccepted | 0 |
| projectionRejected（该计数含未到后续资格判断的情形） | 144,000 |
| phaseRefresh / demandRefresh | 36,000 / 3,141 |
| initial density cells / optical substeps | 9,843,089 / 7,848,498 |
| cloud source steps | 109,463 |
| air candidates / accepted macros / endpoints | 1,439,270 / 889,801 / 3,150,773 |
| repairRays | 0 |
| resolveDepthFallback / direct / prefixHit | 18,852 / 17,727 / 1,125 |

`prefixAllocated` 是分配尝试数，不是144,000页成功驻留。16MiB仅有32,768个512B页；错误分配产生竞争和溢出，使真正消费者更容易direct重走。不能用增加prefix预算掩盖。

修复边界：请求必须严格存在才允许申请；prefix需求与代表深度元数据不能相互污染；消费者统一正距离语义；不因修复省掉真实当前透明需求。增加Fog启用/无请求、真实请求、预算溢出、abort/retry与静止多帧history的针对验证。该项首先是实现错误修正，无需牺牲画质。

粗推导：若强制当前集合占比q约.022，四相位比例 `.25+.75*q≈.2665`。这是理想光线数量模型，强制区域更贵时必须按步数加权，修复不保证达到该比例。即使把1080p initial降到25%，其余工作不变，仍约180.4ms，只有约2.15倍command改善，离60FPS很远。因此不能止于这个bug。

## 4. 联合积分与共享产品的结构成本

### 4.1 Fog 把不连续云层变成包围区间

`cloud_transport_intervals` 为避免六区间溢出，将Fog球域和所有云壳区间合为单一包围区间。`cloud_advance_limit`仍对每个格子调用云密度，复杂Fog在球内限制步长至maxDistance/128，本例46.875m。height density为指数且clamp到有限正值，薄到几乎不可见也无法进入严格零密度合并。

正确的性能方向是分清有效介质和求值频率：云壳外不采云噪声，局部盒外不求局部介质，纯高度雾光学厚度解析；边界分段使用active mask/流式边界遍历，不用“包围区间内所有介质均参与”。这不等于把重叠HDR分别叠加；实际重叠处仍须先相加sigma与source再积分。

### 4.2 网格生产了光照，消费者又严格拒绝复用

`FogView` 每帧建8×8像素、64深度的FP32 sigma/q。`fog_world_value`仅在相机方向余弦>.999999、每个volume混合差<1%、RGBsigma差<1%时复用格子中心q，否则走 `fog_direct_value`。高度falloff=.008时，约1.25m高度差便达到1%密度变化；远端深度格远大于此尺度。这里未增加命中率计数，不能伪造拒绝百分比。

逐点退路会重新做height exp、盒矩阵/fade、sun/sky、BSM/VSM和局部灯循环；调用方此前还查过density，网格路径也再次查density与mixture。SSSR方向通常直接拒绝相机q。网格当前更像精确memoization，而非成熟体积渲染中的低频共享光照场，成本不会自然摊薄。

建议明确改为低频体积光照profile：近场局部体积保有界网格，太阳incident与phase分离，源项/方向近似写清；消费者插值共享产品，不再以1%比较触发完整逐步光照。局部灯沿用现有cluster。高度雾sigma保解析；薄盒边界用精确support和局部段处理，不将整个世界退回direct。

画质代价：细光束、薄体积、强各向异性和阴影边缘更柔，移动灯可能需要有界时域稳定。不能把不同g直接平均后仍声称原逐介质精确相位，不能把相机累计L/T当反射方向的世界系数。采用何种角向表示必须在实施前进入联合设计。

### 4.3 Resolve 再次重走整段

`EnvironmentResolvePass`取half-grid的一个像素，opaque终点差超过1%或.01 world unit时调用 `cloud_to_depth`。prefix缺页或范围不足便 `cloud_segment`完整重走。work中每帧约1.77万个opaque direct查询，解释了本例Resolve不只是便宜合成。

先修prefix假分配，再用深度合格的2×2/邻域重建；Fog任意深度由近场共享光学/系数产品提供，边界只做partial cell局部求积。真正云内透明仍保按需前缀，分配失败必须有有界且完整的正确求值，不能静默漏介质。普通地面像素不应把含所有光照的长程积分器重新内联进全分辨率Resolve。

### 4.4 SSSR 无条件支付未使用的环境Fog

`sssr_intersect`在confidence>0时算hit transport，随后只要fog enabled便另做最多约128步的环境Fog积分，最后才mix。confidence=1仍计算完全不用的环境项；maximum为Fog半径两倍，且未先裁球域。

先精确跳过无贡献分支并裁支持域，不损画质；然后将反射介质改为有界低步数、共享incident消费，云远场用既有动态IBL。牺牲云内反射的精确视差/局部灯相位精度，优先保持本例地面材质高光。当前960×600关SSSR只减少约5.9ms，不是本例第一优先，但属于应删除的重复工作。

### 4.5 内存与运动失败上界

当前Fog32B/cell，1080p一角色约63.28MiB，三角色约189.84MiB，不含其他产品；4K单角色约253MiB，在128MiB binding限额设备会失败。建议16×16×48起步，cell数为原18.75%；若16B/cell精度验证成立，单角色约5.93MiB。此为工作集推导，不是总帧时间减少90.6%。FP16需验证HDR溢出/小sigma，不能直接强转。

`fog_camera_motion`任意>1e-5平移或>1e-6轴变化便完整当前，运动仍可能失去四相位。必须在元数据修正后以真实屏幕位移和近雾支持域处理，避免微小阻尼让整幅远云重新积分。不能简单删除条件再容忍严重拖影。

## 5. 初始化为什么接近两分钟

浏览器注入只记录现有GPU API调用，不增加PSO。第一轮到12次实际提交约119.38s；152次createPipelineAsync累计调用延迟113.80s，第一调用3.64s、末次117.66s。第二独立浏览器仍约114.14s到12帧、152次调用累计108.87s。这里不是严格无缓存“冷编译”，API延迟包含驱动、浏览器服务排队和其他系统影响，不能每个都标为纯编译CPU时间。

第一轮耗时显著的调用：

| 调用 | API延迟 |
| --- | ---: |
| Native transparency，最慢一个 | 17.29s |
| Environment Resolve，不含透明版本 | 14.99s |
| Environment Resolve，含透明版本 | 14.60s |
| Cloud integrate | 14.47s |
| Geometry frame_instance_build | 14.23s |
| SSSR intersectCloud | 10.44s |
| IBL cloud radiance | 7.07s |

单个看似简单PSO也可能长时间等待（第二轮长尾换到Atmosphere/Transmittance），故具体标签单次长尾不完全等于shader复杂度。但是启动关键路径长期被串行pipeline准备占据，证据明确。

源码机制：

1. 编译队列concurrency=1；解决CPU峰值，无法减少待编译工作。
2. View/Resolve/透明/反射/IBL嵌入共同完整云、空气、Fog和阴影函数。记录到透明shader源约200KB、SSSR约98KB、Cloud约96KB；字节数不能直接代表ISA，但说明编译输入范围。
3. SSSR初始化同时编译普通、Air、Cloud三套intersection。透明registry会生成back/none两套；插层阶段也拼接完整shared lighting/transport源码，后端DCE能删执行但仍有编译前端成本。
4. 示例先prepare纯地形，再挂gallery和Fog，再prepare，记录到带云Resolve的不透明与透明两版均经历长等待。不能直接删第一prepare导致Geometry bootstrap故障；应提供完整descriptor容量规划并一次准备最终profile。
5. 程序化terrain在页面执行生成/tangent/运行时cook，约57万源三角形；本轮API串行延迟已解释大部分等待，未单独计cook，因此不能把余下时间全部归terrain。复用既有offline cooker预生成确定性程序地形产品，比每次打开重做合理，也无需模型文件或新缓存框架。
6. loading在约82.45s已写“就绪”，但后续重型PSO到117.66s才完成。UI readiness没有代表首个最终profile可提交，必须修正阶段含义。

优先减少完整积分器的消费者和无用变体，再做device级既有产品管线复用、插层专用最小shader、按真实需求准备、一次最终profile。保留重型编译串行；轻型作业才评估有限并发，不能恢复大范围16并发，更不能仅隐藏loading提前宣称完成。WebGPU不能假定可移植持久PSO二进制。

work切换另触发约一分钟诊断pipeline准备，期间host采样算出.099FPS；这不是稳定渲染FPS。work仅用于计数，稳定吞吐采用生产着色器窗口。诊断UI也应明确“准备诊断管线/未进入稳态”，避免用户误读。

## 6. 推荐组合、来源与顺序

### A. 先修真实工作与准备闭包，无画质损失

修prefix请求/有符号history错误、按需分配与overflow；修明确无贡献SSSR分支；建立最终场景descriptor准备及真实首帧状态，删除启动不消费的变体和重复prepare。其后一次集中静止/移动/透明/溢出验证并同条件复测，重新确定剩余成本。不在修一个函数后跑整套benchmark。

### B. 重构共享介质消费闭包，承担有界画质近似

一次完成Fog producer→共享光照/系数→Cloud/opaque/transparent/SSSR消费者→释放与abort/reset。近场局部体积约1–1.5km细网格，远场高度雾保解析sigma与低频source；云壳/局部support分开调度，实际重叠sigma/q统一积分。网格建议16×16×48，太阳/局部光近似与RGB L/T约束显式记录；去除1%精确memoization退路和逐步完整VSM/灯循环。云外空气直接既有LUT，非空长段避免每个Fog细步自适应重求空气。opaque深度重建及partial-cell必须在同模块闭合，不能留下完整march在全分辨率Resolve兜底成为常态。

参考固定Godot4.5 MIT `876b290332ec6f2e6d173d08162a02aa7e6ca46d` 的 `volumetric_fog_process.glsl::{MODE_DENSITY,MODE_FOG}`：低频注入、Beer前缀和重投影的实际组织。不能照搬scalar extinction、整个RD框架或把独立雾前缀直接叠在重叠云HDR上。具体角向场/联合前缀为本地适配，不能称已忠实移植。现有设计7.3选择的严格复用判定和全consumer direct重求应被本轮修订替换。

### C. 最后设默认实用采样profile并集中画质验证

保留精细几何与Native材料；优先降低低频体积工作。建议cloud四分之一宽高候选、主渲染scale .67–.75与FSR、粗化雾网格、反射Fog8–16有效样本、远云反射用现有IBL。统一为一个明确默认profile，不保留多套长期生产架构。quarter云从目前half尺寸减少75%像素；renderScale=.67使依赖内部尺寸的二维工作约为44.9%。这些比例适用的工作分别算，不能与A/B收益直接相乘宣传FPS。

质量代价集中在细云边缘、近处薄雾、窄光束与反射体积视差；保地形/几何细节、天空颜色、材质粗糙度和四近层透明。薄特征/反遮挡采用少量当前边界处理，不能恢复大面积全光程repair。

继续复用固定Takram MIT `b012ad06d858fc035d88aacfd73f092f93c994e4` 的density/lighting和具名variance clip。其 `getCloudsSunSkyIrradiance` 非accurate分支在高度端点插值，可作为低频辐照profile依据。Wicked MIT `754848e403986314cf49a038793ae9b62aebb74a` 的camera-volume与cloud reprojection只作具体源码参考；已积分AP不能当世界位置局部source。完整映射沿用[来源账本](../porting/renderer.md)，本轮研究不增加生产adoption声明。

收益判断以观测到的可改善部分为依据：1080p Cloud+Resolve约332.5ms，优化目标确实覆盖大头；SSSR约12ms和IBL静止0不足以独立救帧。若A/B/C使这332.5ms降至原1/8，其余55.6ms不变，总仍约97.2ms；降至1/16也仍约76.4ms。这只是Amdahl情景，不是预测或验收。想接近16.7ms还须让SSSR/透明/Surface等共享获益并降低内部工作分辨率，不能承诺修复一个bug即60FPS。

正式收口需生产shader稳定窗与work计数分开；同分辨率/相机/天气先A/B，再1080p最终profile；验证静止、导航、动态灯、云风、低太阳、透明云雾前后、冷/热启动、切换resize、budget溢出和有限内存。不用小分辨率数值oracle替代全示例性能，也不把功能闭合宣称为已达性能目标。
