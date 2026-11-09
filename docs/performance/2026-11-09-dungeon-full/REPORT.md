---
id: performance/2026-11-09-dungeon-full/report
state: history
---
# Dungeon 完整默认示例性能诊断报告

测量日期：2026-11-09（Asia/Hong_Kong）。源码 revision：`c1c524f8105dc94bca382fd70dde3d4cd39b1a3a`。测试生产源码未修改；脚本、探针和结果均在本目录。报告范围是单机完整示例的诊断，不是跨设备性能资格。

## 结论与处理优先级

1. **近景主要受 GPU 限制。** 独立于引擎 DevTools 的时间戳测得静止 command P50 29.53ms、绕行32.44ms；同步 render CPU 通常约2–5ms，没有对应100ms尖峰的主线程长任务。1080p/高覆盖下完整默认组合本身已接近30fps级GPU预算。
2. **NativeSurface 着色是第一持续热点。** 独立复核的原生 winner shading P50 11.38ms（静止）/11.79ms（绕行）；该pass包含材质/VT/BRDF/光照/VSM/AO消费，不能把全部时间归给单个纹理或阴影采样。
3. **FSR3 与 SSSR 都是大头。** 独立复核绕行时FSR3合计P50 4.74ms、SSSR合计4.35ms。SSSR最大单阶段是workPrepare约2.64ms，实际intersectAir约0.105ms；当前场景不能把反射成本主要归因于追踪步数。
4. **相机位置变化触发持续天空IBL重建。** 绕行独立复核498帧中291帧执行完整sky IBL链，活跃帧P50 2.58ms；引擎采集两轮绕行活跃帧约2.72–2.86ms。源码键包含相机位置每个float32位，位置改变即新建产品。固定位置转朝向无同样持续成本。
5. **100–200ms尖峰不是“转动必然触发某个效果”的证据。** 静止也出现GPU command187.53ms，多个阶段同步放大；同批温度88–91℃，软件温控限制Active。热状态/驱动调度的影响很强，硬件温控标志是直接证据，但不能据1Hz频率把每个尖峰全部归因温控。
6. **VT 首次近景补齐与帧时间是两个问题。** 一次延长观察在轨迹结束后约12.08s首次观察到view-settled且VT pending=0；重复路径无页淘汰/重载、无新增几何上传。CPU采样仍显示VT observe/reconcileDemand等需求整理持续成本。

优先处理顺序：分开解决设备持续负载尖峰与算法稳定成本；软件上先审天空IBL位置键/产品生命周期，再深入NativeSurface；随后SSSR workPrepare、FSR3 Accumulate、VT CPU反馈整理和VSM receiver demand。不直接关效果或删阶段来制造优化。

## 实际配置与真实性

- 完整Dungeon+playground：842实例、33材质实例、24独立图片产品，实例展开三角形86,875；source hash `c46457ba4427a73d4901eacfc2589ac7267ca4691048720681a6011c85438c00`。release ID见conditions.json。
- Windows，Chrome156.0.8078.82，NVIDIA GTX1650Ti，驱动581.42，i7-10750H，16GB RAM。前台可见独立Chrome，1920×1080 DPR1，renderScale1；另有1280×720诊断。所有GPU作业串行。
- 实际默认开：VSM Stable PCF/Castano、AO Fast、SSSR low-rate、FSR3 Native AA+jitter、HZB、物理天空/日期太阳与aerial perspective。**Bloom实际关闭，GI关闭，天气关闭**；program阶段列表中的bloom标签不代表执行。无额外开启效果。
- 太阳2026年第44天13:00、纬度35°；固定曝光5，天空scale3；原页面reflection demo材质保留。所有路径不改材质/质量/容量。
- 主机位 position=(14,5,-12)，target=(5,0,-10)，FOV60°；完整场景均保留。面板可见，GPU覆盖分母为全内部画布，面板遮挡不从分母扣除。
- 普通页面，无performanceCapture最大吞吐模式；OrbitControls仍连接。相机重放按墙钟时间推进，不按成功渲染帧减速。正常鼠标路径另跑。

## 像素覆盖验证

从真实ABI5 VisibilityKey读取物理实例slot，使用GpuScene已提交CPU实例记录映射稳定debug id：0–797为Dungeon；其余为playground。巨大地面由实例变换中超过100的线性尺度识别，排除平移分量。代码映射在browser-probe.mjs及runtime-map.json；ground识别错误的早期预检记录不作为最终地面分类依据。单独扫描不在计时窗口执行。

| 路径 | 九个轨迹相位中最低Dungeon本体覆盖率 |
|---|---:|
| 静止近景 | 95.43% |
| 小角度转向 | 92.24% |
| 大角度转向 | 83.03% |
| 绕行 | 95.35% |
| 靠近/远离 | 82.75% |
| 快速转向后停止 | 80.69% |


54个离散验证点均>80%，invalid key均为0。**这不是每一计时帧>80%的证明**，真实鼠标路径另记录相机范围，未逐帧做实例覆盖扫描。轨迹参数可直接重放，不用包围盒面积或地面凑覆盖。

## 样本与方法

- 交互基线：六路径×五轮×16s，30窗口。轮次正反顺序交错，但同一浏览器会话，不能视为30个独立冷启动。
- GPU分阶段：六路径×两轮×16s，12窗口，保留运动和未收敛帧。
- 工作量：静止/大角度/快速转向各10s，3窗口；GPU query和计数每四次attempt采样。
- 真实鼠标拖拽五轮×16s；首次观察三次独立浏览器×16s；720p同路径两轮×16s。
- 浏览器trace三条原始窗口加一条带严格起止mark的绕行窗口，另有CPU profile。早期未标记trace只供追溯，不用其整段self-time评估正式窗口。
- 独立GPU计时：DevTools Off，在本地浏览器探针处包装原生command encoder/pass/submit；静止536帧、绕行498帧。独立query/readback环，不使用DevTools阶段汇总；同一WebGPU时钟仍非外部硬件计数。零丢弃/零错误。
- Off/command-span-only/full校准：三种顺序×三轮，每窗6s。
- 首次近景延长恢复一轮，最多观察90s，实际约12s恢复。

基础59窗口保留26,813次提交、93,592次render尝试、7,585帧有效GPU command timestamp；8326条GPU frame记录中有未采GPU的普通帧，不把它们当0ms。独立复核及校准另计。主摘要记录约15.52分钟计时窗口，另有预热/覆盖/恢复/导出时间。

## 正常交互基线：持续负载五轮

以下为每轮分布的最小–最大，不把不同温度的帧直接拼成一个“精确平均”。单位ms，计量为提交间隔，不是扫描显示时间。静止第一轮含首次近景VT补齐，单独标记。

| 路径 | 各轮P50范围 | 各轮P95范围 | 各轮最大间隔范围 |
|---|---:|---:|---:|
| 静止近景 | 34.35–37.16 | 40.28–74.16 | 44.01–213.16 |
| 小角度转向 | 31.99–36.71 | 34.90–91.31 | 38.50–213.48 |
| 大角度转向 | 31.88–36.60 | 39.23–65.54 | 74.02–197.70 |
| 绕行 | 35.03–37.45 | 40.05–67.13 | 44.07–208.84 |
| 靠近/远离 | 35.21–37.32 | 46.68–72.00 | 156.88–201.37 |
| 快速转向后停止 | 34.26–36.65 | 39.63–72.75 | 42.24–211.86 |


持续负载窗口温度到91℃，部分秒采频率低至300MHz。静止同样可出现213ms间隔，故不能用“运动P95-静止P95”直接定义相机逻辑独占成本。单次长帧需要查看对应GPU事件和传感器。基线所有窗口LongTask>50ms记录为0，不表示CPU零成本或全部短任务无害。

## 当前GPU阶段：默认完整组合

下面使用第二轮静止近景与绕行的逐帧阶段求和分布；各阶段中位数不能直接相加得到总中位数。sky IBL行仅对活跃帧统计，其他未执行阶段不伪造0成本。

| 阶段 | 静止P50/P95 | 绕行P50/P95 |
|---|---:|---:|
| visibility | 1.80/3.05 | 1.26/2.52 |
| hzb | 0.41/0.70 | 0.40/0.59 |
| vsm | 2.21/3.48 | 2.27/3.45 |
| xe-gtao | 2.87/4.71 | 2.70/4.46 |
| surface | 13.77/24.73 | 12.83/22.90 |
| temporal-classification | 0.63/0.91 | 0.63/0.70 |
| sssr | 4.53/5.67 | 4.40/5.28 |
| environment-resolve | 0.70/1.11 | 0.66/1.05 |
| fsr3 | 5.18/7.85 | 5.06/7.63 |
| present | 0.32/0.58 | 0.30/0.43 |
| environment-ibl | 未执行 | 2.72/4.54 |
| **完整command** | **34.25/53.28** | **34.08/52.80** |
| command内未归属区间 | 1.30/1.98 | 1.23/1.70 |


阶段按每条timing的topologyId/passId归属；无FrameGraph passId的物理天空IBL按固定原生scope owner单独列出，不能漏进“其他”。command内未归属约1.2–1.3ms，含尚未计时的clear/copy/驱动与阶段间间隔，不能全部叫barrier成本。所有本轮已选择timestamp的记录无incomplete；这不代表所有工作都有独占计时。

## 独立复核与更细热点

| 项目 | 静止P50/P95 | 绕行P50/P95 |
|---|---:|---:|
| Independent/command | 29.53/31.17 | 32.44/33.77 |
| NativeSurface/native winner shading | 11.38/12.24 | 11.79/13.07 |
| SSSR/workPrepare | 2.64/2.91 | 2.64/2.88 |
| SSSR/intersectAir | 0.10/0.13 | 0.11/0.13 |
| FSR3 Accumulate | 1.69/1.80 | 1.79/1.81 |
| VSM/receiver demand | 1.39/1.49 | 1.48/1.50 |
| XeGTAO/Resolve/fast | 0.94/1.01 | 1.00/1.01 |
| XeGTAO/Temporal | 0.63/0.67 | 0.66/0.67 |


- NativeSurface单个pass循环两条program route，fused内容含多项消费；本报告不能拆成“贴图精确x ms，VSM采样精确y ms”。下一步应按保持数值/产品语义的受控shader实验定位。
- SSSR/workPrepare从低率块内选择真实surface，候选遍历又做support邻域匹配；当前选定profile使用2×2工作块，每块最多4×4候选匹配。2.64ms是实际pass测量，具体ALU/带宽瓶颈尚无硬件counter。
- AO Fast里Resolve约0.94–1.00ms、Temporal约0.63–0.66ms，而Main约0.45–0.48ms级；仅优化AO Main并不能覆盖整个AO成本。
- VSM即使静止dirty页为0，receiver demand仍约1.4–1.7ms，不应只盯页面光栅。
- FSR3此处仍是Native AA，属于额外重建成本；本次不切换超分/关效果，避免混入其他质量配置。

## 相机位置变化：可直接复查的IBL问题

`PhysicalSkyIblResources.record()` 的key由lutGeneration、sun/sky、cameraPosition等float32位构成；精确位置改变后找不到已有set，`createSet()`分配source/filtered/diffuse，`encodeSet(...,-1)`本帧运行sky radiance、diffuse convolution、7级source mip及8级GGX预滤波。缓存容量4个set；提交后按fence退休。

绕行独立复核498帧中291帧发生IBL生成，基本对应60%运动时间；活跃帧链合计P50=2.58ms/P95=3.02ms。普通GPU两轮绕行活跃帧P50=2.86/2.72ms，dolly=2.78/2.63ms。即使天气关闭，固定owner名仍为CloudIBL，实际执行的是clear physical-sky IBL，不是云效果被偷偷打开。

这是有明确触发→源码→GPU工作映射的持续增量；但不直接提出删掉大气位置依赖或任意量化位置。后续需按大气语义与误差预算重新审产品更新策略，并测保持质量后的成本。

## CPU、资源等待与工作量

严格mark窗口的绕行CPU profile：16.085s内约75.16%样本为idle；VT observe self269.8ms、reconcileDemand self184.1ms，相关匿名函数/排序/准入另有成本，互为独占self不能再叠加父函数inclusive。页面源由Vite转译，cpuprofile行号不能直接当仓库TS行号；源码对应入口为VirtualTextureResidency.ts::observe/reconcileDemand。需求处理中构造Map、Set及数组并sort，重复路径仍运行。

主线程完整落在mark窗口内的最长RunTask约12.64ms，最长主线程MajorGC约12.57ms；背景标记22ms不能当主线程停顿。跨越window-end的导出RunTask165ms已排除，不作为渲染卡顿。GC有成本，但本窗口无>50ms主线程任务。

工作量专项：
- 静止main selected meshlets=599；大角度转动P50=626、P95=905、max944，是真实生产header计数，不等于实际像素光栅总量。
- shadow selected refs=1741；Product路径legacy consumed/overflow等没有producer，不推导通过。
- 大角度VSM dirty/selected P95=17，max32；pending=0，fullInvalidation=0，rebuildDepth=0，未观察到转向导致每帧全局阴影重建。
- 重复路径graph cacheMiss=0；管线completed无增长；geometry新增上传0；VT eviction/reload0；FSR generation与颜色reset计数不变。
- GPU完成背压是主要未提交原因；attempt很多不等于每次都编码整帧，不用render调用次数算FPS。
- 首次路径VT仍需大量页面与GPU编码，不等于网络堵塞：3次新浏览器路径P50提交30.8–32.61ms但末尾pending1266–1319。一次延长观察在轨迹16s结束后约12.08s（相对最后运动姿态约16s）首次检测到收敛；轮询精度1s。不能把单次恢复值称为稳定P95。

## 真实鼠标、720p与显示交叉观察

真实鼠标拖拽通过Chrome输入及OrbitControls，五轮每轮约434–444个事件，相机位置范围有实际变化；无相机脚本重放。提交P50=31.51–33.13ms、P95=34.88–37.25ms、最大38.77–45.37ms，没有>50ms间隔。拖拽幅度为±55CSS像素，不等于任意大幅度用户操作；没有声称穷尽全部卡顿。

1280×720全默认比例同大角度轨迹两轮：GPU command P50=14.98/15.63ms，P95=15.88/16.29ms；Surface约5.54/5.86ms，SSSR2.07/2.10ms，FSR3 2.12/2.24ms。与1080p明显不同，支持大量成本随像素增长；热/顺序不同，不给正式净提速百分比，也不作为降低画质的默认建议。

带mark浏览器trace中，Chrome compositor `Display::FrameDisplayed`去重后间隔P50=27.785ms、P95=41.678ms、P99=41.740ms、max55.518ms。该事件是浏览器/显示合成代理，可能包含重复或UI更新，不具有精确EEngine帧身份；不能据此报告input-to-photon或精准丢帧数。

## 最严重GPU事件（可定位）

| 文件 | renderer frame | command ms | Surface ms | FSR3 ms | 最近采样VT pending | 最近采样GPU状态 |
|---|---:|---:|---:|---:|---:|---|
| gpu-1-static.json | 4820 | 187.53 | 68.14 | 29.13 | 0 | NVIDIA GeForce GTX 1650 Ti, 89, 570 MHz, 6000 MHz, 1580 MiB, 30.77 W, 100 %, Active |
| gpu-0-small-turn.json | 835 | 185.27 | 80.59 | 19.96 | 0 | NVIDIA GeForce GTX 1650 Ti, 90, 1260 MHz, 6000 MHz, 1815 MiB, 33.24 W, 99 %, Active |
| gpu-0-static.json | 387 | 172.53 | 86.31 | 41.73 | 705 | NVIDIA GeForce GTX 1650 Ti, 90, 1350 MHz, 6000 MHz, 1802 MiB, 33.81 W, 97 %, Active |
| gpu-1-small-turn.json | 5457 | 163.71 | 68.82 | 16.16 | 0 | NVIDIA GeForce GTX 1650 Ti, 89, 1350 MHz, 6000 MHz, 1592 MiB, 20.23 W, 99 %, Active |
| gpu-0-small-turn.json | 1242 | 159.14 | 65.07 | 22.60 | 0 | NVIDIA GeForce GTX 1650 Ti, 88, 300 MHz, 6000 MHz, 1811 MiB, 21.08 W, 100 %, Active |
| gpu-0-rapid-stop.json | 4096 | 154.05 | 71.41 | 9.67 | 0 | NVIDIA GeForce GTX 1650 Ti, 90, 1320 MHz, 6000 MHz, 1556 MiB, 33.99 W, 100 %, Active |
| gpu-0-large-turn.json | 1600 | 153.42 | 73.12 | 6.90 | 0 | NVIDIA GeForce GTX 1650 Ti, 88, 1020 MHz, 6000 MHz, 1565 MiB, 28.68 W, 100 %, Active |
| gpu-0-small-turn.json | 942 | 145.23 | 67.01 | 7.78 | 0 | NVIDIA GeForce GTX 1650 Ti, 90, 1245 MHz, 6000 MHz, 1815 MiB, 33.41 W, 100 %, Active |
| gpu-1-small-turn.json | 5719 | 137.24 | 61.58 | 9.77 | 0 | NVIDIA GeForce GTX 1650 Ti, 89, 720 MHz, 6000 MHz, 1595 MiB, 32.22 W, 100 %, Active |
| gpu-0-small-turn.json | 1223 | 136.34 | 61.68 | 20.32 | 0 | NVIDIA GeForce GTX 1650 Ti, 88, 300 MHz, 6000 MHz, 1811 MiB, 21.08 W, 100 %, Active |


最近状态为0.5s/传感器1s采样，时间差在worst-gpu-events.json中，不能当瞬时硬件因果。最慢静止frame4820，VT pending=0、geometry pending=0、pipeline completed114，GPU多个阶段同步扩大；静止frame387仍有VT补齐，不能与前者混作同一原因。原始JSON保留attemptSerial/submissionSerial和所有区间。

## 工具开销、失败与未覆盖项

- 三轮Off/Span/Full校准P50提交间隔：

  - round0: off 29.81ms；span 30.35ms；full 31.00ms。

  - round1: off 30.71ms；span 30.50ms；full 31.13ms。

  - round2: off 30.80ms；span 30.69ms；full 30.99ms。


- Full同步CPU中位数比Off约高0.48–0.62ms，提交间隔约高0.19–1.19ms；温度/顺序不同，不逐帧机械扣除。独立query也有marker/readback开销。没有claim“测量零开销”。
- 常规探针500ms采一次CPU可读资源快照，有开销；未测得绝对无探针真值，报告不作无扰动资格。
- 捕获512帧因协商JSON容量被真实拒绝，原失败initial-work-capacity-failure.json保留；改用已有work Live profile与定时排空，时间戳/计数每4attempt，未扩容量或放宽必需断言。早期preflight错误及脚本版本见inspect.mjs/日志，不当产品错误。
- GPU timestamp是pass在GPU时钟上的经过时间，可能含抢占/并发争用；不是独占busy cycles。没有Nsight硬件带宽、cache、occupancy或每shader指令计数，没有ETW独立调度资格。
- 没有网络带宽/磁盘冷缓存限制、Driver shader cache清空、内存强制压力、跨设备测试；cold仅表示新浏览器会话/首次近景，不表示OS或驱动全冷。
- 运动基线5轮在一会话内，GPU路径2轮，cold3轮，真实输入5轮；未达到每种状态5次独立会话；持续热状态不稳定，不能给锁频配对净收益。
- 九相位覆盖采样而非每帧证明；未跑另外720p覆盖扫描；trace浏览器显示事件没有一一对应frame。
- 只直接计时到pass；NativeSurface内部各shader子项与SSSR硬件瓶颈需要下一轮定向实验。
- 所有成功窗口页面/记录错误为空，时间戳所采帧无incomplete；释放时textureOwnerZero=true，但现有teardown证据geometry仍38081424B，未确认全部归零，**不宣称整体生命周期/泄漏检查通过**。
- 生产源码未修改，未提交；不因诊断运行而修算法或测试。

## 后续精准定位建议与证据入口

| 顺序 | 目标 | 已测依据 | 下一步应验证 |
|---|---|---|---|
| 1 | Thermal/系统争用与长帧 | SW thermal Active、静止也有百毫秒级多阶段放大 | 更稳定散热条件重复同路径；必要时ETW/DXGI调度，分离频率变化与抢占，保留当前热态原样 |
| 2 | PhysicalSkyIBL位置变化 | 291/498帧重建，活跃P50 2.58ms，精确位置键 | 物理位置语义、更新频率与cache/分配成本；不能任意删掉位置依赖 |
| 3 | NativeSurface | winner shading约11.4–13.3ms | 材质/VT读取、VSM过滤、光照ALU、bin布局逐项成本卡及保持语义的实验 |
| 4 | SSSR workPrepare | 2.64ms，比本场景实际intersection贵得多 | 2×2候选与support重复读取/布局，保留真实surface选择和所有条件 |
| 5 | FSR3 Accumulate | 最大FSR单阶段约1.7–2.0ms | 16 history+9 current读、滤波/权重等价特化，保持重投影拒绝/锁/裁剪 |
| 6 | VT feedback CPU | mark profile observe269.8ms、reconcile184.1ms | 无需求变化时仍做哪些工作、Map/Set/sort成本，保持延迟反馈/生命周期 |
| 7 | VSM receiver/AO Resolve | 静止receiver约1.4–1.7ms，AO Resolve约1ms | 按实际像素与工作量审访存/冗余，不能只减少页面光栅或AO Main |

复现脚本：`run.mjs baseline/gpu/work/coverage/trace`、`run-extra.mjs input/cold/resolution`、`run-independent.mjs`、`run-overhead.mjs`、`run-recovery.mjs`。GPU作业必须串行，命令从仓库根执行；独立timing脚本会在本地浏览器内包装API，仅用于诊断。

主要数据：summary.json（逐窗口分布）、gpu-frames.csv（逐帧阶段）、host-intervals.csv（提交间隔）、worst-gpu-events.json（最慢20事件）、independent-*-passes.csv（所有原生pass）、marked-trace-orbit.json（Perfetto/Chrome导入）、marked-cpu-orbit.cpuprofile（CPU调用采样）、coverage-trajectories.json、conditions.json与source-fingerprint.json。脚本只引用绝对实际页面/现有资源，无模型替换。

## 证据与工具边界补充

本次source-fingerprint.json在测量结束生成，起止git status均干净，不能把结束指纹冒充每秒源码不可变校验。探针读到的GPU资源账本在1080p约617.29MiB；PhysicalSkyIBL.createSet直接创建的纹理没有在该函数接入resource_accounting，因此该账本不是完整所有权内存总数，更不是实际VRAM。IBL每set的理论纹理数据约349.5KiB（两张128² RGBA16F全mip+32² diffuse），不含driver对象/临时buffer。

Phase分布按每窗墙钟时间前15%/中间60%/后25%分类。静止也沿用同一分段名字；静止没有运动。cold延长恢复从16s路径窗口结束算12.08s，真正相机停止在12s附近，不能混淆“窗口结束”与“最后运动帧”。

正式诊断只覆盖本机近景及给定轨迹，较稳定的独立计时重放没有复现百毫秒尖峰；既没有否认原基线尖峰，也不能证明独立计时消除了问题。温控、不同会话/顺序和浏览器GPU调度均未被严格隔离。对具体优化方案尚未进行算法调整、同质量前后验证或性能承诺。

## Git 归档范围

本目录提交详细报告（Markdown/HTML/PDF）、汇总 JSON、逐帧 CSV、复现/分析脚本和主机位截图。大型原始 JSON、Chrome trace、CPU profile 均留在仓库根 `.local/validation/dungeon-full-performance-2026-11-09/`，没有进入 Git。本目录 `data-manifest.json` 区分已提交文件和仅本机原始资料，记录字节数及 SHA-256。HTML 的 trace/profile 链接显式指向本机 `.local`，其他 checkout 没有这些原始文件时无法打开。历史采样不能仅凭汇总反向重建。
