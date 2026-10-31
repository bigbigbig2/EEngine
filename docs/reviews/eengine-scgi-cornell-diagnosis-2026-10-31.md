---
id: review/eengine-scgi-cornell-diagnosis-2026-10-31
state: current
verifies:
  files:
    - OEngine/src/render/gi
    - OEngine/src/render/GPUCameraState.ts
    - OEngine/src/render/ViewContext.ts
    - OEngine/src/shaders/scgi_anchor.ts
    - OEngine/src/shaders/scgi_cache.ts
    - OEngine/src/shaders/scgi_estimator.ts
    - OEngine/src/shaders/scgi_filter.ts
    - OEngine/src/shaders/scgi_gather.ts
    - OEngine/src/shaders/scgi_native.ts
    - OEngine/src/shaders/scgi_occlusion.ts
    - OEngine/src/shaders/scgi_query_scene.ts
    - OEngine/src/shaders/native_local_lighting.ts
    - examples/modules/scgi-cornell-box
---

# SCGI Cornell：画质、成本与来源差异诊断

日期：2026-10-31。源码基线 `fae4e16b21309ba70e4e6dc7ca65e63d349efb24`，叠加本聊天创建的 Cornell 示例/UI；本轮没有修改生产 GI 算法。本文是诊断记录，不是第二份设计/执行 authority，不改变当前 SSSR workstream，也不将暂停的 SCGI-10 标记完成。

**用户澄清与本次增补。** three.js 只提供调试场景，不是算法、画质或性能基准；本文相关段落仅解释场景来源/接线，不能据此创建两套算法基准。本次新增§9～§12，逐源码比较 Unity SCGI 与本地生产闭包，并对既有表述作以下纠正：Unity `PatchUtil::updateMax=32`，不是长期无限 running mean；source screen lookup的QRNG逐pixel确定但不随frame推进，随frame变的是A1/estimation；source也有Compute后端，不能把所有差距归于硬件RT。已有长帧/误差数据保持原值，不追认为源实现A/B。

## 1. 结论

**不是“SCGI 方向根本不行”，也不是“只差调几个参数”。现在同时存在可定位的本地实现热点、偏离参考实现的滤波/重建行为、分辨率驱动的高固定成本，以及这个示例的覆盖和光照条件不匹配。**

按优先级排列：

| 优先级 | 问题 | 证据与归属 |
|---|---|---|
| P1 | cell完整身份拒绝与宽screen支持/touch冲突，缺少失效替换闭包 | 本轮§9.3真实cache→filter GPU实验确认：revision2请求持续被拒，旧revision1占格，field却以revision2发布并持续touch。不是完整Renderer材质动态测试，但已定位owner语义缺口 |
| P1 | Anchor 接收请求的逐 invocation CAS 重试严重拖慢 GPU | 同场景前后夹测，原路径约 6.82 ms；仅预约改为一次 atomicAdd 的诊断变体约 0.594 ms，Anchor buffer SHA256 相同。属于本地队列实现，不是射线算法或几何复杂度 |
| P1 | Gather 将投影 jitter 当相机移动，更新周期失效 | 静止相机/period4/FSR3：26 次全部 transport，稳定 VP 不变而 jittered VP 改变25次；关 AA 后26次仅8次 transport，其余18次复用。具体实现错误 |
| P1 | A0 confidence 与实际数值收敛脱钩，默认持续自适应 EMA 保留明显方差 | 冷启动单跳2053帧，70点 confidence 均值0.9988，A0 对独立高采样 L1 参考仍有显著偏差；诊断改静态 running mean 后误差明显下降。不是“继续等几帧就好了” |
| P1 | 固定 stencil + 硬 cell 支持切换，不能把粗 patch 变成平滑可信的照度场 | 原相机没有1m级覆盖；约70%可见 anchors 落4m级。支持集合图与块状结构相符，A0/A2本身也不平滑。主要是本地重建选择与示例 profile，共同叠加估计方差 |
| P2 | 全屏宽记录、全 bank copy/clear、容量扫描和 Native 搬运形成高固定税 | 343 live patch 却保留8192容量；720p world-only SCGI自有约102MiB，额外目录未计；每帧约33.8MB显式copy、34.0MB显式clear。属于实现物理布局/执行组织 |
| P2 | Gather 很贵而可信修正覆盖弱，不能用它补基础 world 的所有缺陷 | 6420 probes ×64方向，上界410880条probe ray；约66.8MiB附加自有资源。实际probe平均confidence仅0.058，正confidence residual像素约93021。属于本地近场方案及当前支持条件 |
| P2 | 空间 patch 随机序列相关，严格身份分配又与单 cell 单 slot 不相容 | 343 patch仅56个base seed；相同triangle的不同cell共享seed，部分serial也相同。每帧约1607次cell身份不相容拒绝。需要分别研究采样与表示，不用加样本掩盖 |
| 非GI缺陷 | 主视图没有点光阴影，与 three 原例不等价 | 原例两个盒子投射1024 cube shadow，本地 Native local-light visibility输入为1。悬浮/接触缺失不能让GI、AO或曝光负责 |

这些问题没有证明必须重写 Renderer、FrameGraph、材质系统；也不能反过来证明当前SCGI内部架构值得保留。用户允许重设计/重构：cache、sampler/filter/resolve、物理产品与Gather均需以源行为和成本重新裁决，不能只允许局部补丁。替换需先完成新闭包并原子切换，不维护两套production owner。

## 2. 本轮取证方法与限制

完整原始数据在 `.local/research/scgi-review-2026-10-31/`，不提交大型 buffer/PNG 到仓库。

- 完整 Cornell：1280×720、DPR1/internal1、8 mesh实例/290三角形；没有替代模型、加厚墙、隐藏辅助灯或缩小几何覆盖。
- Chrome156.0.8078.76，GTX1650Ti，driver581.42；采样时温度约84～88°C。GPU作业串行，但没有隔离整台电脑的其他GPU工作，也没有恒温/锁频。因此所有时间均为**探索性短序列**，不是正式性能资格。
- `measure.mjs` 使用独立Vite5193和Playwright；禁HMR/watch。浏览器路由只在分析宿主中给真实模块附加观测包装，生产文件不变。
- 从现有 DevTools timestamp scopes 采集GPU时间；按frame计算区间sum和首末timestamp跨度，不把JavaScript等待/页面FPS当GPU时间。
- 帧提交完成后，分析encoder复制真实 world/scratch/anchor/field/estimator/Gather数据到staging。这些额外submit与等待只属于诊断，不参与生产调度或当帧可见性决策。
- `visualize.mjs` 从GPU快照解码能量/置信度；支持集合和cascade归属是CPU重建，f64/f32边界可能不同，不冒充逐位一致的生产shader输出。
- `diagnose.mjs` 做baseline→单因素诊断变体→baseline，保留全部失败和阴性结果。变体不写入生产，也不声称已完成优化。
- `oracle.cpp` 是分析专用双精度三角形积分，读取实际源GLB变换；不是另一个生产渲染器，也不是完整多跳path tracer。
- 最终浏览器采集没有GPU/page错误、没有device loss。编译/无validation error不等于光照正确、收敛或AAA画质合格。

本轮没有执行完整Renderer回归、动态门/移动灯/复杂材质/VT最坏工作集/多设备画质资格。既有oracle结果只按原记录解释，不把它们提升为本示例高采样图像真值。

## 3. 源码到底来自哪里

### 3.1 three.js 只是场景与外观参照，不是本地SCGI的算法来源

固定 `three 0.187.0` / `7e89746a687bb88271253698fa108b1dd59825d0` / MIT。原HTML是程序化房间，没有外链模型；示例通过固定版GLTFExporter导出后本地cook。资产hash与变换见示例 `assets/scene-info.json`，不是从别处找一个相似Cornell代替。

[原例HTML](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/webgpu_postprocessing_ssgi.html)、[SSGINode](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/jsm/tsl/display/SSGINode.js)、[TRAANode](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/jsm/tsl/display/TRAANode.js)。

three链：MRT beauty/diffuse/normal/depth/motion → SSGI同时产AO/GI → `beauty*ao + diffuse*gi` → TRAA → 输出。SSGINode是屏幕空间双侧horizon/32-bit visibility-mask切片，不建立整个世界BVH。例中2slice×8step×2侧=32步样本/像素，读的是屏幕depth/normal/beauty；giIntensity默认10，还有亮度限制。它天然利用已有阴影后的beauty，可能屏幕外缺失、薄面漏光/厚度依赖，不是物理GI真值。

本地链：Visibility → half anchors/需求 → 世界patch cache → 三角形query+Native diffuse hit → A0/A1/A2 → half world SH field → Native漫反射 → 可选FSR3 → Present；Gather是独立近场signed correction，XeGTAO是独立AO。

因此不能用three的32次便宜纹理步，与本地世界三角形ray数直接比较；也不能把强度10照搬过来“校准”能量。

### 3.2 Unity SCGI是机制参考，不是完整忠实移植

固定 [Unity Graphics a7e4c051d256a781ab362c64316b125a1e104694](https://github.com/Unity-Technologies/Graphics/tree/a7e4c051d256a781ab362c64316b125a1e104694)，Unity Companion License，仅Reference。本轮重新核读core SurfaceCache和URP SurfaceCacheGIRendererFeature的分配、估计、时空滤波、lookup与upsample，不构建Unity工程，不将UCL代码复制/逐行翻译成WGSL。

| 阶段 | 固定源码的行为 | 本地现行行为与影响 |
|---|---|---|
| 接收者输入 | URP读取现成depth/flat normal，lowResScreenScaling=4；分配前随机permutation | 本地half尺度=2，重建几何/运动/64B identity，再提交有界112B请求。可表达精确身份，但输入与流量成本不同 |
| patch估计 | `Estimation.hlsl::Estimate`处理active patch；patchIdx哈希+Kronecker采样，point池128 | 本地U128预算、hemi16/connect2、point池32；完整Native材质/coverage/query契约；采样序列独立实现 |
| A0滤波 | `PatchUtil.hlsl::updateMax=32`；count<32时running mean，达到32后drift adaptive；long0.995，fallback smoothing0.8映射short0.91 | 本地maximumCount4096，从未饱和阶段就`min(0.98, 1-1/count, adaptive)`，short0.5。两者长期均为自适应有限窗口，不能将无限running mean诊断冒称source行为 |
| A1 | `SpatialFiltering.compute`的Kronecker相位随frame推进 | 本地固定低差异disk，无frame/patch独立旋转。稳定但会固定支持模式 |
| screen lookup | `ScreenResolveLookup.compute`位置扰动和方向cone扰动，逐pixel确定性QRNG，中心0.01 | 本地共用固定disk，方向不变，中心0.1，另加normal/plane/identity、边界与方向邻bin搜索。不是同一个重建filter |
| full-res resolve | `ScreenResolveUpsampling.compute`多tap盘状采样、normal/plane权重 | 本地Native2×2 bilinear，四次guide/identity验证。保边但不足以修复米级支持切换 |
| 无效样本 | 源码valid-count归一化且invalid分支不推进序列 | 本地固定N、失败消费serial，unknown/untrusted整cohort拒绝，物理零保留。已有显式依据，不将这些差异本身判成bug |

这些是算法/profile行为差异，不全是WebGPU语言/绑定适配。不能称“Unity SCGI已忠实搬过来，只差参数”。部分本地约束合理，但需要独立验证画质与成本。

### 3.3 AMD Gather不能直接套用上游性能和画质结论

固定 [FidelityFX SDK1.1.4 c6efa6bf7f2027b3ec94f28578bb5965eabb9e55](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，MIT。核读 `ffx_brixelizergi_main.h` spawn/reproject/fill/project/interpolate、probe shading与文档。

AMD有directional screen-probe history、成功重投影后的checkerboard跳过、9个SH系数、8×8协作LDS归约，其transport依赖SDF/brick radiance。EEngine只参考阶段分解，transport改成exact triangle→screen source请求→Native共享→近场signed residual/hemisphere Gram预测，L1四系数；project每invocation循环64方向。本地paired residual是Original/Local设计，不是完整Brixelizer GI port。不能借AMD成熟度为本地方案背书。

RadeonRays固定revision `c8890b96b1f976bedd2cd280cc170dff5d655e0a` 的build/refit/treelet/intersection选定机制仍按既有MIT/Bullet Adapt账本解释；本轮成本定位不证明BVH零缺陷，也没有发现必须先替换BVH的证据。

## 4. 性能：慢在何处

### 4.1 默认world路径

`measure.json`的19个有效默认采样，GPU owner内native区间按frame求和后取中位数。各owner中位数不保证相加等于整帧中位数。

| owner | 默认AA ms | 关AA ms | 解读 |
|---|---:|---:|---|
| Anchors，含seed | 7.142 | 6.820 | 第一热点，主要是请求预约，不是三角形数量 |
| cache | 1.184 | 1.171 | 少量live仍支付容量/网格工作 |
| estimator kernels | 0.565 | 0.571 | 不是默认第一热点 |
| query traversal | 1.243 | 1.249 | 加其他query glue后仍远小于Anchor+lookup |
| filter总和 | 4.309 | 4.311 | 其中screen lookup约4.002ms |

默认选中SCGI区间sum中位数14.976ms；首末SCGI timestamp跨度15.146ms。它们**不含全部Native消费、FSR、visibility/lighting等成本，不是整帧GPU时间**。关闭multi-bounce后sum约14.613ms，说明默认固定成本仍在；不是多跳反馈占用了全部时间。

后续单独启用全native profile，31帧，结果保存在 `measure-full.json` / `full-timing-analysis.json`：

| 配置 | 已记录GPU区间sum中位数 | 首末native-pass跨度中位数 | 可观测native区间数 |
|---|---:|---:|---:|
| world + AA | 28.269ms | 29.826ms | 183 |
| world，AA关 | 22.480ms | 23.788ms | 165 |
| direct，GI/AA关 | 3.480ms | 3.548ms | 43 |

全native profile的world/AA中FSR3区间sum中位数2.521ms；FSR不是零成本，但不是7ms Anchor的解释。SurfaceV4约5.515ms，关AA world约4.970ms，而direct约1.784ms；GI的Native四tap/解码/guide/目录消费也要算账，不能只看GI宏pass。后者尚未按Native内部指令做单因素隔离，不能将差值全算给某一个helper。

**保留慢样本：** world/noAA序列首末跨度P95约73.648ms、max150.378ms，不能删除或用中位数掩盖，也不能未经证实归咎于温度/驱动。整机未隔离、profile开销/负载状态不同，不能将这些短序列当恒定FPS或正式A/B净收益。

CPU FrameGraph Execute中位数：world/AA2.895ms、world/noAA2.150ms、direct1.155ms；不含所有CPU工作，SCGI async preparation wall不等于CPU忙碌。steady frame缓存命中，没有证据表明“每帧重编整张FrameGraph”是主因。

### 4.2 Anchor热点的因果实验

源码 `scgi_anchor.ts`先完整写Anchor，再进入 cyclic demand budget；`scgi_cache.ts::scgi_append_receiver_request` 对同一个counter逐lane `atomicCompareExchangeWeak`循环。

| 独立实验 | baseline前 / 变体 / baseline后，中位数ms | 结论 |
|---|---|---|
| 只移除延后请求计数atomic | 6.803 / 6.793 / 6.584 | 阴性：约170k次deferred计数不是主要解释 |
| 移除接收请求append | 6.800 / 0.560 / 6.709 | 热点在请求发布，不是完整Anchor几何计算；此变体漏cache需求，只能隔离，不能优化宣称 |
| 保留请求写入，把CAS预约改为一次atomicAdd | 6.824 / 0.594 / 6.818 | 强证据指向逐lane CAS重试/竞争。不是只删日志就能解决 |

每组每配置31个有效样本；三组Anchor buffer的SHA256均为 `5c6c8ce16dccbf64048027201f0d3622e13f6adb6b140dce60d72797d77caff6`。CAS变体保留请求payload写入，cyclic预算在当前anchor producer中保证最多Q个候选；但只核对了Anchor字节，没有把整个cache/allocator/final输出提升为语义等价。

后续正式修复需验证请求集合、容量/overflow、顺序影响、分段、abort/retry和所有producer。可研究利用已知cyclic预算的直接/分组预约，但不能把单宿主试验直接推广成无界fetch-add。**不能宣称整个Renderer提速11倍。**

### 4.3 lookup为什么又慢又有块

本地每half pixel中心+8tap；每次 `find_from`可能搜索3 cascade、3个grid-plane候选、9个orientation bin，并验证generation/rank/normal/plane/distance/identity；coarse blend还可能再查。大部分是随机buffer读取和分支，早退实际成本随内容变化。

同完整场景把lookupTaps改1的**改变质量诊断**：filter总和4.311→1.848ms，lookup约4.002→1.566ms，Anchor基本不变。证明lookup工作税存在，不代表“降tap已解决画质并获得合格性能”。不能以降质量完成优化。

### 4.4 内存与搬运

720p默认world-only实际计划：

| 资源 | 容量/字节 | 问题 |
|---|---:|---|
| world bank | 每份8,020,224B，双份 | 每帧复制完整bank；map本身5,308,416B |
| private scratch | 7,955,776B | 每帧完整clear，含按容量域分配的工作空间 |
| Anchor | 128B×230400=29,491,200B | 全半屏完整写；64B identity占一半 |
| world field | 每份112B×230400=25,804,800B，双history | 64B identity反复落地；先clear，lookup又完整写invalid/valid |
| world-only SCGI currentOwned | 107,004,600B，约102.05MiB | 明确不含directory/借用几何/texture/retired/driver |
| Gather新增owner+private query | 70,044,652B，约66.80MiB | 当前profile；包含dense source、residual histories、request work等 |
| Gather开启后currentOwned | 177,049,252B，约168.85MiB | 仍不是整Renderer VRAM |

完整profile每帧显式command copy约33,831,500B、clear34,044,784B，direct分别736B与0。是command声明字节，不是实测DRAM带宽，不能乘2就叫GPU流量。

`ScgiNativeWindow` full路由仍逐row copy：720p至少360行field copy；每行 `scgiFieldCopies`重复compound验证、创建数组和描述对象。Gather再加residual/request copy与preparation clear。tile/stripe需要行处理不等于full route也必须如此，后续可合并连续合法区间，保留跨segment完整性。

cache每帧清663552个claim，K8192上的free/live与priority scan重复执行；`moveBudget64`使零move的稳定帧仍编码相应链。不是所有dispatch都能无条件合并，但应分清真正依赖与没有实际工作仍付的固定成本。

这里合理的是保持提交原子性/abort不污染active world；不合理的是默认认为它必然要求全宽记录、整bank、每行命令和全capacity扫描。优化应在owner内部改变物理产品，不重建通用VM或全局cache/history层。

## 5. 画质：块、噪声与接触感分别解释

### 5.1 默认相机把精细cascade放在了房间外

相机 `(0,10,30)`，R24/voxel1，camera-follow一级z覆盖约 `[18,42)`；房间z为 `[-10,10]`，一级没有任何可见室内receiver。

第193帧：343个live patch，cascade数量 `[0,133,210]`。176320个有效Anchor的CPU几何归属 `[0,53119,123201]`，约30%使用2m、70%使用4m。UI里的“voxel=1”不表示房间正在使用1m精度。

这是这个示例profile与镜头的冲突，也暴露了camera位置与GI关注域耦合过强的问题。直接把voxel调更小会缩小每级世界覆盖，反而可能让房间落到更粗级或域外；单独增patch容量也不改变cell尺寸。需要显式研究关注域/相机前向偏置与覆盖诊断，而非复制一个数值。

### 5.2 高覆盖不等于平滑场

第193帧有效field176118/有效Anchor176320；非Unlit实例基本完整。patch更新次数中位数51，confidence平均约0.85。所以大块斑驳**主要不是整屏cache空缺**。缺少的202个field大部分与Unlit灯具相关；6个Untrusted零count patch都在灯具上，不能用这6个解释整个地板和墙面。

`find_from`找到第一个合格patch后返回，tap权重取决于固定disk半径，不连续依赖真实patch距离。receiver在同一支持区域内移动，支持与权重基本不变；越过cell、normal/plane/distance或身份边界时支持集合离散切换。CPU复现平均约4.19个unique support/receiver，而非9个独立patch；重复命中同patch还会重复加权。

A1/A2能降低相邻patch的噪声，但不重建真实连续场。Native2×2只能在屏幕相邻half texel插值，不能抹掉数米宽的世界支持台阶。FSR3也不是GI去噪器/正确性修复器。

诊断图见本地 `views/default-193-contact-sheet.png`：cascade、patch标签、支持集合标签、update count、A0/A2能量、confidence、missing continuation、field能量。标签色不是能量，confidence红不代表光照正确；CPU支持集合图不含完整coarse权重混合。

### 5.3 收敛、adaptive与置信度

`scgi_filter.ts::integrate` 使用 `min(longHys, 1-1/count)` 后再与adaptive取min；long0.98意味着稳态也不会成为无限累积running mean。固定EMA的有效样本数约 `(1+h)/(1-h)`：h0.98约99个cohort，h0.5约3个cohort。这不是独立样本保证，相关采样/共享point池还会降低空间表现。

**源实现校正：** Unity也不是无限running mean。其count在32饱和，达到32时进入adaptive0.995→short；fallback short为0.91。因此先前running mean诊断只隔离“更长有效窗口是否显著降低当前静态噪声”，不能证明恢复source滤波就达到相同误差，也不能将0.2027→0.0429解释成source与本地差值。确切滤波差异还包括启动short权重、variance递推、count/更新频率和post策略，见§9.6。

本地confidence为 `support * (1 - 1/(count+1))`，主要表达成功更新次数与missing continuation比例，不读取variance、有效样本窗口、空间插值偏差或SH截断误差。它还参与Native环境/transport混合，不能当作数值误差上界。

为排除“刚切单跳还残留多跳/只暖机193帧”，额外disable→submit→enable清历史，关闭multi/Gather/AA，完整场景运行2053帧：

- 从7个非Unlit实例各取10个真实patch点，共70点；count736～1111，confidence均值0.998812。
- 独立CPU按源GLB全部290三角形求交、双精度、每点1048576个均匀半球低差异样本；记录同L1卷积目标和精确cosine目标。source点光range/逆平方与Unlit `Le=base`合同对应；无ambient/cache/显示变换。
- 与131072样本参考相比，L1参考自身RMSE约0.000134；实际A0对高样本L1参考RMSE约0.202712，相对L2约0.6765。不同表面平均偏离正负都有，不能解释为一个统一曝光倍数或漏乘π。
- 同70点类型的L1参考与精确cosine积分相对L2差约0.1164：表达本身有非恒定角场误差，但当前A0误差显著更大，不能全归咎于L1。
- 独立诊断变体只将A0持续adaptive/capped EMA改为静态running mean，同完整冷启动单跳序列2053帧；对其自身70点高采样参考，RMSE约0.042919、相对L2约0.1316。

**边界：** 两次GPU运行的request顺序和patch位置有变化（所选slot有33/70不同，最大位置差约18.9），不是严格同点配对实验，不将67.65%→13.16%当完整画质提升百分比。参考用源GLB flat normal，不是bit-exact复刻cooked Product/Native复杂材质。它足以说明持续自适应+有限有效窗口是重要嫌疑，并否定“confidence≈1就已收敛”；不足以证明估计器普遍无偏或所有差异均来自滤波。

动态响应仍需adaptive，不能简单把生产改成永远running mean。后续应使用同固定point/raw样本流，同时比较均值/方差/响应/EMA稳态误差，明确confidence语义。

没有发现应当把SH统一乘/除一个π的依据。当前L1采用 `[1,x,y,z]`，Unity采用 `[1,y,z,x]`，排序不同已显式适配。正半球恒定L、反半球零时，本地L1在receiver法线处给出πL，不是1.25πL；不能凭更暗/更亮截图改卷积常数。

### 5.4 RNG空间相关与容量/身份冲突

`begin_cohorts`只哈希slot generation和16-word surface identity，不含patch cell/位置/稳定patch身份。同一triangle在多个cell产生的patch往往generation相同，base seed就相同。第193帧343patch只有56seed，最大几组50/40/35/31个patch共享seed；最大组中8个patch连serial也相同，因此使用相同局部随机方向序列。

它不自动改变Monte Carlo期望值，但会让误差在空间上相关、邻域滤波难以平均，并与固定lookup stencil叠加成结构噪声。后续要在defrag/slot reuse/abort下保持稳定且去相关的逻辑patch采样身份，不能仅把物理slot塞进去而忽视搬迁语义。

另一方面，cache分配 `compatible` 比较完整16-word身份，包括primitive/material等；每个空间cell+orientation只有一个slot。相邻triangle共平面同cell时，已有patch占位可使另一primitive的请求拒绝，实际control6约1607/帧。lookup却允许跨同instance的triangle支持。严格identity防错借是合理的，但存储的单slot容量与所承诺的多surface/细几何覆盖存在张力；当前几乎满覆盖不证明复杂场景不会饥饿。需要区分安全invalidation身份和空间transport兼容性，不能随意删identity比较解决。

### 5.5 Gather：付费高，修正弱

当前tile12/directions64/B65536/距离3：6420probe，上界410880条方向query；对比world每帧128×16+32约2080条hemisphere/pool，加有限reconnect。两者不是同一成本量级，也不是全部probe ray都产生有效screen source。

Gather/AA探索性7帧：选中SCGI区间sum中位数27.937ms，首末SCGI跨度35.855ms；其中Gather owner约6.545ms，query traversal约5.378ms。跨度包含中间Native等工作，不将sum/跨度差全当copy。

独立26帧静止AA诊断的真实GPU结果：

- probe有效4980/6420，平均history count23.88，平均confidence0.0582；有限coeff全部finite，14214个负系数是合法signed residual，不是负光照bug。
- 本帧35156个方向通过screen验证，19791个unique source、19791次Native写源，18463条missing visibility query、fault0。
- residual正confidence像素93021/230400，均值0.1105；其他像素零修正并不等于世界黑场。

近场3m范围、精确source可见/身份/plane条件、方向coverage与variance权重都会削弱修正。correction还会按其confidence缩放，再经world confidence参与最终混合。这里应分析“有多少可信修正、是否改善真值误差”，而不是只确认有一次ray/一张漂亮debug texture。

即使修复jitter更新周期，reuse帧仍要付residual重投影、interpolate、history copy、Native消费，不是3/4帧零成本。当前project串行循环64方向、每dispatch新建group/view/uniform等也可研究，但不能为减少成本暗中删除有效sample/必要history条件。

## 6. 与three外观不一致，但不该算到GI头上的项目

1. **点光主视图阴影缺失。** `native_local_lighting.ts`给point/spot的visibility是1，再乘micro visibility；没有box cube shadow消费者。GI query有遮挡不等于主光已有shadow。AO默认关，开启也不重复乘暗已含可见性的SCGI，因此它不能替代点光阴影；该功能属于独立local-shadow模块。
2. **背景/ambient不等价。** three灰背景不照明，另有线性约0.0036765的AmbientLight；本地独立纯色背景和AmbientLight owner缺失，默认黑。可选常量IBL会改变world miss与镜面，不能称等价配置。
3. **显示变换不等价。** three默认NoToneMapping，本地neutral；不能用最终sRGB亮度直接判能量倍数。
4. **白灯具不是纯物理灯。** 原MeshBasicMaterial白灯具导出为Unlit；本地query按既有Unlit合同返回base作为radiance。加上100cd点光，不能把画面称为只有一个物理点光的标准Cornell。没有额外偷偷新增area light，但Unlit对传输的语义必须说明。
5. **反射率1、纯红/纯绿、开放前方**对多跳稳定性、颜色泄漏和高对比误差很敏感；不是降低材质或封墙才能通过的理由。没有证据证明该场景必然能量发散。

## 7. 架构保留什么，接下来先做什么

### 保留的结构

保留单Renderer composition、FrameGraph宏依赖、GeometryProduct/query与Native材质真值复用、world/residual分离、previous-only多跳、曝光前线性SH、commit-only交换/abort不污染/容量明确拒绝。这些没有因本轮热点而失效。没有发现必须引入全局closure cache、通用ray VM、当前帧GPU→CPU→GPU控制或额外生产submit的理由。

### 建议实施顺序，不是已完成修复

1. **先闭合两个确定实现问题。** receiver队列预约保留公平/容量/完整需求；Gather相机运动判断使用稳定camera/projection事实，实际reprojection仍使用正确jitter矩阵。验证静止AA、运动、cut、lighting变化、period1/4、freeze与abort/retry。
2. **建立固定点/raw样本流的质量基线。** 隔离hemi/point reconnect、A0估计与filter；独立高样本比较，不混入A1/A2/tonemap/多跳。修空间RNG去相关，明确静态收敛与动态响应的目标，confidence不再冒充精度指标。
3. **闭合重建与覆盖profile。** 先可视化实际使用的cascade/voxel、支持距离/数量、拒绝原因和能量误差，再决定恢复参考的采样/滤波profile或设计有独立真值依据的连续重建。算法改变需明确，不把“语言适配”作为理由。
4. **再做world固定成本单元。** hot/cold身份拆分、避免重复clear、合并full-window连续copy、实际live/dirty域工作；保留完整写域与publication事务。每个候选列清新增/删除bytes、dispatch、随机访存和0/50/100%需求break-even。
5. **最后重新评价Gather。** 在world可信后核对残差RMSE/覆盖与成本，修调度、保留准确screen source及visibility；不能用它遮盖world问题。点光阴影另行授权，不跨模块偷偷补。

最后集中进行完整组合：默认原场景、动态相机/灯/几何、cold/warm、resize/disable/re-enable/device loss、峰值资源和同条件长窗口P50/P95；不能用当前短样本或局部oracle晋级SCGI-10/AAA/稳定实时。

## 8. 数据索引与复现

本轮分析目录不属于生产运行依赖：

| 文件 | 内容 |
|---|---|
| `measure.json` / `analysis.json` | 默认、关AA、单跳、Gather和lookup1诊断的逐帧timestamp与buffer统计 |
| `measure-full.json` / `full-timing-analysis.json` | 完整native scopes、CPU scopes、copy/clear声明量；包括异常慢样本 |
| `diagnose.json` | deferred-counter阴性实验、稳定/jittered VP逐帧记录和Gather开关AA数据 |
| `diagnose-anchor.json` | 删除append的漏工作隔离，明确不是优化候选 |
| `diagnose-queue.json` | CAS→atomicAdd单因素诊断，31帧前后夹测、Anchor SHA256 |
| `default-193-*` | 实际world/scratch/anchors/field/estimate快照、元数据、patch列表和final |
| `single-bounce-long-*` / `oracle-long-*.csv` | 冷启动单跳2053帧及70点高采样数值参考 |
| `mean-long-*` / `oracle-mean-1048576.csv` | 改变A0滤波的独立诊断；不是生产修复或严格同点A/B |
| `oracle-long-analysis.json` / `oracle-mean-analysis.json` | 独立参考误差及适用边界 |
| `gather-diagnostic-*` / `additional-analysis.json` | 实际Gather probe/residual/work数据及统计 |
| `views/` / `views/legend.json` | cascade、support、A0/A2、confidence等诊断图，明确颜色/CPU重建语义 |

入口：`node .local/research/scgi-review-2026-10-31/measure.mjs`；全native采集设`FULL_PROFILE=1`；冷单跳设`ORACLE_COLD=1`。`diagnose.mjs`默认测计数与jitter，`ANCHOR_ISOLATE=1`测漏append隔离，`QUEUE_ISOLATE=1`测预约方式。GPU宿主需串行，使用5193，不与另一采集并发。

本轮工具失败也不隐藏：第一次本地harness相对import层数错误已修正；CPU编译器默认TEMP无写权限，改到分析目录，首次运行缺LLVM runtime PATH，补PATH后积分完成。这些不是Renderer失败；完整GPU慢帧原样保留，未按成功图覆盖。

## 9. 逐阶段源码架构对照（用户澄清后追加）

### 9.1 核读边界与两条真实数据链

主要source固定为Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694`，UCL Reference；core/URP共30个本地来源文件，以及本轮追加的 `QuasiRandom.hlsl`、UnifiedRT bindings/TraceRay/TraceRayAndQueryHit、Compute `RayQuerySoftware.hlsl`/host、URP `GlobalIllumination.hlsl`。URL/hash清单保存在本地 `source-manifest.json` 与 `urt/manifest.json`。不是只读设计摘要，不声称审计Unity全部pipeline。

Unity实际链：

```text
Depth / motion / shaded-normal prepasses
  -> full-resolution depth-derived flat-normal texture
  -> camera-follow volume scroll / evict / ring defrag
  -> 1/4-width x 1/4-height screen allocation
       shuffle -> direct cell lookup/allocation -> refresh patch geometry / seed
  -> world MaterialPool / AS update
  -> 128 light-origin samples
  -> one Estimate dispatch over patchCapacity
       active patch -> hemisphere + reconnect + SH + A0/stats
       continuation reads/writes the same A0 UAV
  -> same-frame bounce requests -> rank1 allocation
  -> A1 -> optional A2
  -> 1/16-pixel-count directional screen lookup
  -> full-resolution irradiance upsample at shaded normal
  -> URP material consumer reads one RGB irradiance texture
```

本地实际链：

```text
Visibility / Product / Native publications
  -> runtime world-bank copy + scratch/batch/field clears
  -> half-width x half-height exact geometry/motion/identity anchors
  -> cyclic bounded receiver-request queue
  -> old/new source invalidation
  -> cell claim / maintain / request resolution / free scans / allocation
       + active scans / bounded defrag / 4 priority scans / U update list
       + previous submitted frame's bounce requests
  -> strict previous world-only screen-field seed
  -> light inventory/CDF -> pool / hemisphere / reconnect batches
       each batch: query count/route -> traversal -> hit bins -> Native -> resolve
       deterministic raw/cohort -> A0/stats
       continuation reads previous submitted A0 bank only
  -> A1 -> A2 -> global scale -> half-field SH + guides + identity -> touch
  -> window/stripe/remap directory copies
  -> Native four-tap guide/identity validation + unpack + SH evaluation
       confidence-weighted environment/transport composition
```

Gather另在world filter后做pre-request、在Native后做source/fill/project/interpolate，主画面消费上一重投影残差；它不是Unity这条链缺少的一环。

**判定：阶段名相似，但分配模型、数据产品、采样时域、GPU执行和最终消费均已不同。本地是SCGI机制的本地重设计，不是已经保真移植再做几项优化。**

### 9.2 cell、方向与代表位置：本地改变了cache的含义

source：`PatchUtil.hlsl::GetDirectionIndex/IsInsideCascade/ResolvePatchIndex`，URP `PatchAllocation.compute::Allocate`。

| 项目 | source | 本地 | 判定 |
|---|---|---|---|
| cell key | cascade + spatial voxel + rotated-octahedral 4×4方向 | cascade + spatial voxel + 未旋转oct 4×4方向 | 算法地址行为改变，不是必要WGSL适配 |
| cascade选择 | target周围球形保守范围，半径`scale*(R/2-0.5)`；中心按round更新 | floor整数origin的AABB域 | 世界覆盖不同；AABB角区更宽不等于同quality profile |
| map | 一个cell一个u32 patch index；独立allocation mark | index+generation，独立claim表 | generation防ABA合理，但维护方式可重新设计 |
| 已有patch | screen命中也写最新position/flat normal | 只touch/rank；position/normal/identity主要在allocate时写入 | 空间代表长期冻结，跨cell内采样不再覆盖source代表流 |
| 身份约束 | cell命中不要求instance/material/primitive相等 | allocate/continuation全16word相等；screen lookup只前8word | 局部安全策略与占位/替换机制没有形成一致闭包 |

方向旋转不是无关常数。source注释明确为避免常见cardinal surfaces落在方向分箱不连续处。本地cache/estimator/filter分别实现未旋转oct地址；为补支持又在filter搜索邻bin。独立CPU ±1e-6方向扰动：+Z本地落5/6/9/10四bin，source旋转后同一bin；-Z本地跨四角，source同一bin。其他轴本地通常跨2bin、source单bin。记录 `orientation-bin-diagnostic.json`。这是地址稳定性实验，不直接量化当前画面/时间；源旋转不能无验证当万能修复，但原机制确实被省掉了。

source写已有patch geometry也不能原样照搬：同cell多个invocation会写同record，source并不提供本地要求的唯一writer。正确适配应保留“代表刷新”的算法目的，用cell winner单writer完成，并定义代表改变时A0/A2/采样identity何时保留/失效。冻结代表并不是消除竞争的唯一解。

### 9.3 新确认：严格身份拒绝缺少替换路径，screen touch可让旧身份持续占格

本地入口：`scgi_cache.ts::compatible/claim_requests/maintain/resolve_requests`、`scgi_filter.ts::find_from/lookup/touch`、`scgi_estimator.ts::previous_irradiance`。

冲突链：

1. cell被旧material/geometry/primitive identity占用；新receiver request带更新identity。
2. claim先比较完整16word，不相容时清requestCell并返回；不进入winner/replace，dirty仅标记，不移除旧身份。
3. screen lookup只比较前8word的instance/Product/geometry部分，允许借这个patch；随后touch写lastAccess。
4. lookup field写当前anchor的完整identity；Native按当前receiver资格消费，旧patch在cache内仍未替换。
5. 下帧新request继续拒绝；screen持续touch阻止age淘汰。continuation却仍要求完整16word相等，所以即使本地重新估计了数值，目标新identity也可能持续miss。

**本轮最小真实GPU验证** `cache-identity-diagnostic.mjs/json` 使用当前src的Runtime/Cache/Filter，而非mock或旧test-dist：

- frame1分配revision1、位置x0.25。
- frame2相同identity请求x0.75，patch位置仍x0.25：验证代表不刷新。
- frame3～12持续revision2请求，evictionAge故意设3；真实filter lookup/touch仍正常执行。每帧incompatible=1、allocated=0、stored revision=1、lastAccess跟随当前帧。
- 同时field有效且标注revision2，说明screen重建可跨该身份边界，而allocator不能完成替换。
- raw/照度为显式合成有效输入，以隔离cache→filter语义；不是完整Renderer材质变更能量测试，未冒充复杂材质动态画面验收。GPU/page errors=0。

field身份是receiver身份，空间插值后写当前anchor本身不必然错误；真正缺口是**稳定数值依赖、空间支持资格、精确owner占位与替换条件互相不一致**。不能简单删所有identity，亦不能再加一层proof/cache解决。必须统一cell占用/失效/代表刷新与多consumer兼容性，保留exact query endpoint/lifetime验证。

source没有这个exact-identity锁格，因为本来是空间照度cache；但也更容易混到近邻薄面/其他instance，不能声称“source不检查所以本地也全删掉”。

### 9.4 allocator与生命周期：安全适配变成了过重的常规热路径

source用ring count/start/end、cell mark直接预约、按wave prefix defrag；scroll仅cascade offset变化才编码。Eviction/A1/A2/Estimate仍dispatch完整K并早退，defrag默认两次完整capacity dispatch。**source也不是纯active-count算法，不能神化它没有固定成本。**

本地加入claim/winner、portable prefix、free/live list、generation、优先级和transaction后，默认720p一次生产采样内cache有53个native compute区间：初步19个kernel入口加多层scan/重复free/live。不全部是多余同步，但与source物理组织已不是一回事。

具体浪费有源码依据：

- `ScgiCacheLayout.cacheMoves`按K×384B分配，K8192是3,145,728B；生产moveBudget64只需要容纳最多64个move snapshot，即24,576B数据下界，仍须布局/容量证明，不直接改常数。
- `cacheClaims`2,654,208B每帧清全cell；稳定帧也支付，因为claim是frame scratch，而source mark持久且仅scroll/evict解除。
- free/live扫描在move前后重复；零move仍编码相应链，priority四域每帧扫描K。现有live compact list未用于驱动全部filter工作。
- payload+identity+allocator+A0/A2同world bank，每帧复制完整8,020,224B；两bank是本地previous-only/abort隔离选择，但不等于所有冷metadata和空map都必须复制。

不能恢复source的并行原地写/ring边界hazard来换速度。可重构为紧凑持久cell/owner表、bounded实际需求发布、稳定live/dirty域和必要双缓冲数值；若选“稀疏候选更新后提交”，必须验证GPU提交前不污染active以及后续GPU consumer顺序。这里是设计候选，不是本文承诺某一种patch journal一定更便宜。

### 9.5 estimator：相同传输分解，不同采样预算、时间推进与query能力

共同保留：uniform hemisphere估计环境/方向光/emission/cache continuation，light-origin pool→patch reconnect处理punctual single bounce；SH cosine convolution；不是普通hemisphere命中后又把punctual重复加一遍。

| 项目 | 固定source | 本地生产 | 影响 |
|---|---|---|---|
| 本轮默认profile | fallback每active patch每帧hemi2+connect2，pool128，K65536 | 示例U128、hemi16+connect2、pool32、K8192 | 多hemi不能替代point pool/reconnect质量；非同工作量 |
| 更新节奏 | 所有ring-active每帧更新 | budget U按4类quota轮转 | 多跳每轮传播和墙钟响应变慢；sample count不能与frame互换 |
| sampler | patchIdx hash + CP-rotated Kronecker，frame×sampleCount推进 | hash伪随机、patch serial推进，同triangle不同cell可共享seed | 低样本覆盖/误差谱不同，源序列不能用“都是随机”替代 |
| pool | 128槽，uniform选全punctual light，68B/slot | 示例32槽，带完整support的power-CDF，192B/slot | 共享小池会增加跨patch相关，power采样本身不是缺陷 |
| source material | MaterialPool albedo/emission、几何faceNormal | Native graph diffuse/normal/coat/occlusion/VT/coverage | 能力更强，开销与数学边界更复杂 |
| ray执行 | patch lane循环sample并inline trace/material/SH/stats | flat sample batches、route/bin/query/native/resolve/reduce | 更多pass和payload，但可并行/控工作集；不能一概判wavefront错误 |
| invalid | per-sample跳过，valid-count归一；invalid不NextSample | unknown/untrusted使整个cohort拒绝，fixed-N/失败serial前进 | 更保守避免unknown当黑，但backface局部会冻结更多工作 |
| continuation | 同一个A0 UAV既被其他patch读又被自身更新 | previous submitted A0只读 | 本地是有序Jacobi型更新；source源码不保证严格previous-only |
| rank1访问 | 成功读到rank1会刷新lastAccess | 成功continuation只计attempt/accept，不touch目标patch | 被持续使用的rank1仍可能老化淘汰、重建；需要补GPU生命周期验证 |
| bounce allocation | Estimate后同帧分配，下一帧开始估计 | 消费前一committed bounce队列，且上一bank读取看不到新patch | 额外传播延迟，不能称同源时序 |

本地更慢的多跳传播不是只靠提高hemi数补偿。343live/U128在理想无quota限制下每patch平均约2.68帧才一轮，实际按category/dirty变化；source默认每帧一轮。对K16384/U64的公共balanced，若全live，平均256帧才一轮是容量算术上界情形，不是本例实测，也不应称240Hz级即时动态GI。

本地整cohort失败在遇到partial unknown的世界是合理安全策略，不应“恢复source忽略未知”来对齐画面。但hemi数越大至少一次Untrusted的概率越大：若独立每ray概率p，则拒绝概率`1-(1-p)^N`。该式说明风险，不是当前ray独立或p已测量的证据。需要明确inside/backface语义，不能把已知物理零和未知混为一谈。

source A0原地continuation存在跨invocation调度依赖风险。不能为了追source画面/速度照搬数据竞争；也不能拿这个差异当成所有local质量差距的理由。若保留previous-only，必须按每秒有效更新/传播延迟设计预算并单独计数，不在文档里伪称一模一样。

### 9.6 A0/A1/A2：不是只差三个hysteresis参数

source真实时序：

- `PatchUtil.updateMax=32`。newCount<32强制running mean；第32次及以后进入drift自适应，long0.995。
- fallback smoothing0.8经`lerp(0.75,0.95,0.8)`得到short0.91；这是没有volume override时的固定源码默认，不代表任意Unity演示profile。
- shortMean启动还用`min(1-1/oldCount, short)`；第二次成功更新时oldCount=1，因此shortMean直接取第二个样本，本地固定short0.5不同。
- variance为`lerp((sample-newMean)*(sample-oldMean), oldVariance, short)`；本地改成相对量级防HDR溢出的递推。相对表示可保留，但需核对startup/reset语义，而不只是比较系数名。
- A2调用同一个variance-guided函数，也使用count<32的启动规则；本地独立post0.9、不同reset与未更新patch策略。

因此上一轮“无限running mean更好”的变体不是恢复source；其结果只说明当前静态数值窗口的影响。真正同源比较要给两种实现**同一raw流、相同成功/失败/seed/reset序列**，测稳态噪声、阶跃响应和SH方向误差。

A1差异更直接：source QRNG以patch/frame为相位，square tangent jitter、4tap默认、radius1；本地固定disk、8tap、radius1.5，并加跨cascade/identity/plane/normal资格。没有patch/frame相位的固定支持会让已有结构更难平均。更多tap和更复杂接受条件不自动代表更高质量。

### 9.7 screen reconstruction：本地支付更多工作却改变了source的关键行为

source：screen域1/16像素数，lookup中心0.01+默认6tap；每pixel固定QRNG，位置square扰动+normal cone0.9扰动；每次只取所选cascade的一个方向cell；rank0限制用于邻居。lookup QRNG**不随frame变化**，不能误说成上游依赖每帧重采样消块。

本地：screen域1/4像素数；中心0.1+8tap；共用fixed disk、normal不扰动；每个find可扫多个cascade、grid边界两侧、邻orientation bins、generation/plane/distance/identity，随后可能coarse再查。对大尺度场有更多资格，但重建核不是source那一个。

source final resolve默认radius5 low-res texel、2个spiral samples、normal×plane连续权重+0.01弱fallback，在shaded normal评估SH；本地Native四tap bilinear逐tap做严格资格，重复decode后评估。不同filter不能仅靠半分辨率更高就认定质量不低。

source空间filter也有cell离散支持/L1局限，不是完美连续插值。应恢复源关键采样行为或明确重新设计连续重建并独立验证，不能为了去块直接跨薄面无条件模糊；也不能将9×多级搜索常规化后认为成本必然合理。

### 9.8 screen产品与consumer：差的不只是“多几个字节”

固定source 720p声明的GI screen资源（不含prepass depth/motion/shaded normal、AS/材质）：

- full flat-normal `RGBA8_SNORM`：4P。
- quarter-width/height：L0 `RGBA16F` 8B + 三张L1 `RGBA8_UNORM`共12B + depth `R16_UNORM`2B，即22×P/16。
- full irradiance `RGBA16F`：8P。
- 合计约12,326,400B（11.76MiB）；单套low-res资源在allocation读历史后lookup覆盖，不是双份full identity field。

本地仅anchor128H + 双field112H×2，在H=P/4时就是81,100,800B（77.34MiB），尚未计Native目录/残差/world/query；**这两个资源集合职责和精度不同，不是相同语义省内存百分比**，但能清楚看出本地新增税来源。

source patch SoA共24 geometry+4 cellIndex+28 stats+3×48 irradiance=200B/K。本地304 patch+16cacheState+4freeSlot双bank，再加48A1、384K move、priority/flags等。source default K65536较大、cell allocation mark也占内存，不能拿其screen小就宣称总内存一定小。

source opaque URP consumer通过`SampleScreenSpaceGI`读取一份最终RGB；本地在每个Native pixel重新读四份112B field片段、恢复source visibility/guide/position、解包L1、按当前normal评估，再与环境按confidence混合。source把reconstruction一次做好并发布，本地把一部分复杂重建留到全速消费者。因此只量SCGI pass会漏掉显著Native成本。

保留fused Native/shaded normal不代表必须维持112B×四tap加目录行拷贝：可以研究更紧凑directional texture/typed signal及冷identity owner，或有界专用resolve。哪个更好需按buffer binding、带宽、pass和材质normal求值位置算cost，不预建统一SurfaceRecord。

### 9.9 confidence是能量混合参数，不只是调试读数

source在该SCGI链发布有效RGB irradiance，opaque consumer直接读取；没有本地这个continuous confidence→environment blend。source局部无效/域外如何呈现按具体shader处理，不等于它没有missing问题。

本地`scgi_filter::integrate`把continuation的missing比例写入`confidence = support*(1-1/(count+1))`，Native在`scgi_compose_diffuse_irradiance`中使用这个w混合**整个**transport与环境fallback，而不是只标注多跳项可靠性。

于是已合法估计的emission、directional、punctual single-bounce也被continuation缺口一并衰减；黑环境时就是`E_display = confidence * E_transport`。miss对更高阶的影响已经使本次estimate缺少continuation项，随后又降低所有已知项，不是单纯界面confidence不足。亮环境则可能向不含局部几何可见性的fallback偏移；其意图是安全退化，但与源完整照度语义显著不同，需要质量目标明确裁决。

本轮在真实GPU执行生产compose helper，固定E=(1,2,3)、黑环境、count99，support依次0/1/3/2/3/1；输出依次为0、0.33E、0.66E、0.99E。数据在`cache-identity-diagnostic.json::confidenceComposition`。它是公式级输入输出验证，不是证明任意missing情况下物理真值等于固定E；证明的是质量统计目前直接改了已知照度的能量。

后续需区分：field可用性/几何可见性资格、sample/history可靠性、缺失continuation、最终安全fallback。不能只把confidence改成1隐藏缺失，也不能把这四种语义用一个count/support数当作同源等价。这属于完整估计→field→Native消费闭包，应与cache replacement一起处理。

## 10. 哪些是合理平台适配，哪些不是

| 类别 | 当前内容 | 裁决 |
|---|---|---|
| 必须保留的正确性边界 | unknown不能当天空/物理零；完整几何coverage/alpha；exact endpoint；generation/abort/fence；同帧不回读控制 | 不能为匹配source速度删掉；实现可以变 |
| 适合EEngine的基础复用 | GeometryProduct、GpuScene、Native material compiler/VT、LightDatabase、单FrameGraph/submit | 保留现有owner，不建Unity world adapter副本 |
| 需要重设计的本地闭包 | 严格identity占格却不替换、代表不刷新、rank1不keepalive、confidence修改已知能量、allocator多扫描、wide field/目录搬运 | 不是几个参数；值得成单元重新设计 |
| 算法/profile偏离 | 无方向旋转、hash PRNG替代QRNG、different filter/reset/seed、fixed stencil替代位置+方向采样、2×2替代source resolve | 必须明确逐项选择保留/恢复及独立验证，不能称必需WebGPU适配 |
| 已确认实现热点/错误 | CAS预约重试、Gather jitter绕过period | 可确定修，但不能把它们修完就宣称源等价 |
| 不能直接照搬的source行为 | cell上多writer geometry刷新、A0读写同UAV、wave-size相关defrag、fallback材质/ForceOpaque | 保留算法目的，重建合法单writer/有序WebGPU执行，不复制不适配的风险 |
| 尚未得到证据的结论 | Unity完整运行效果/帧时、本地最终是否超过它、替代方案必然更优 | 本轮没有同设备Unity运行，不承诺源A/B或性能倍数 |

Unity本身选择Hardware或Compute，不能笼统说“源快是因为有硬件RT”。已核Compute后端使用每lane8项LDS栈+64项global spill域，source估计器是patch lane inline trace。当前本地parent回退遍历、flat wavefront、Native graph/coverage语义与它不同；要比较应先选Compute对照并计AS构建、stack scratch与query/material实际工作。硬件RT源profile另列，不和WebGPU软件query混作同能力承诺。

`TraceRayAndQueryHit`还显式加 `kRayFlagForceOpaque`；source MaterialPool只在命中后取albedo/emission。即使MaterialPool有transmission资源，也不能据此声称SCGI进行了本地同等级的alpha/VT/normal-map图求值。当前本地能力更广，成本不能假装相同；优化应避免为opaque简单材料支付不需要的通用路由，而不是把alpha变成opaque。

## 11. 重设计裁决：建议不是继续给现有结构补参数

**建议选“源行为可解释的SCGI重构”，不是全引擎重写，也不是锁死当前SCGI。**

### 11.1 三个可行方向

| 方向 | 好处 | 风险/代价 | 本轮建议 |
|---|---|---|---|
| 仅修CAS/jitter，保持其他内容 | 边界小，确定热点可先消掉 | cache替换/代表/采样/重建问题仍在，无法作为source等价交付 | 只作第一实现单元，不作总方案 |
| 重构world SCGI cache→sampler/filter→resolve/Native产品 | 保留世界query与动态漫反射能力，按source关键行为找回质量，删除本地多余固定税 | 涉及完整owner闭包和ABI切换，需独立oracle与少量真实GPU检查 | **推荐主线** |
| 替换为完整不同GI（SDF/probe/ReSTIR等） | 可能有更适合的成本/质量曲线 | 查询表示、history、近场/薄面能力、许可证/源profile均需重研究；不能凭项目名保证更快 | 当前证据不足，不预先选定；world重构后仍不达标再正式比较 |

### 11.2 推荐的连续实施边界

1. **cache ownership单元**：统一空间cell与exact-owner/invalidation语义，补replacement与代表刷新/失效、rank1访问续命；去除CAS热点与无用容量move/重复扫描。先把真实producer→产品→全部consumer定义完整，不能只换writer留旧reader。
2. **source sampling/filter单元**：固定完整profile，明确Kronecker/独立patch采样身份、hemi与reconnect预算、count32/short/variance/A2/seed规则；unknown/inside保守性作为公开差异。对同raw流做oracle后才切生产，不使用无限running mean诊断冒名替代。
3. **screen resolve/product单元**：把方向分箱/位置方向采样/有效支持与Native消费放在一个完整成本模型里，删宽field冗余与full-route逐行copy；保留所选profile的thin-surface/normal/geometry边界。不先降低分辨率或sample数换取虚假收益。
4. **Gather单独裁决**：修period判断只解决实现bug；其local residual能否保留必须以修好后的world为输入重新测质量收益/成本。可以重设计甚至原子替换它，但不恢复旧owner或提前宣称AMD完整port。

**算法行为对齐与物理执行重构分开验收。** “功能比source多”不能成为持续高固定税的免责理由；“source没检查”也不能成为删除本地必要正确性语义的理由。

### 11.3 最小成本卡与期待，不是保证

- 已确认CAS阶段可消除的局部税约6ms量级，仅适用于此前设备/场景短序列；全帧收益需真实闭合后测，不能按11倍外推。
- move scratch若按实际budget有界，K8192/U64生产场景3,145,728B→24,576B数据下界，减少的是storage/clear，不自动减少所有scan/dispatch。
- screen新产品必须逐项列bytes/role、读写次数、random fetch、Native per-pixel samples与copy命令；避免“省SSBO绑定”换出更昂贵全屏directory搬运。
- active/dirty驱动需同时计0/50/100%需求下scan/queue/dispatch固定税；全部patch活跃时不能漏工作，全部dirty时不能用稳定帧预算声称响应等价。
- 提高sample质量后是否能减少数量，要在等误差/等响应下独立确认，不能先降sample再宣称性能胜源。

## 12. 本轮新增证据、未完成项与来源账本边界

新增：固定revision的UnifiedRT/采样/消费源码核读、最小真实GPU身份替换/代表刷新/cache→filter touch实验、实际compose helper的confidence能量输入输出、独立方向分箱扰动、既有实际native区间计数/布局重新解析。没有修改生产TS/WGSL，没有启动新的大模块实施或改变workstream。局部宿主准备中曾因未请求16 storage bindings被正确拒绝、使用非注册submit label被拒绝、调用不存在的cache.destroy失败，修正宿主后完成；没有修改引擎限额/错误策略以绕过检查。

还欠的关键证据：

1. 固定source Compute profile在Unity里的真实运行，完整灯/材质/分辨率/相机路径/更新/AS成本匹配后再作性能比较。当前没有Unity工程运行，不能给出“比source慢几倍”的数字。
2. 同raw流source数学契约与本地WGSL的CPU/GPU逐阶段对照；现有高采样参考验证绝对能量，不代表source截图/时序匹配。
3. 完整Renderer材质revision/geometry变更后的cache replacement、rank1持续使用跨evictionAge生命周期；本轮局部实验暴露问题，不替代集成。
4. source去除竞态的确定previous-only表达，与本地budget更新传播延迟的动态对照；不能照搬UAV读写次序再把结果当确定真值。
5. 固定内部分辨率和能力范围的长窗口P50/P95、峰值内存、source reconstruct/Native consume总成本；原有异常慢帧保留。

本轮source状态仍为 **Reference**，不提升Unity或整个Brixelizer adoption。具体源码事实/缺口已补既有 `docs/porting/next-renderer.md`；本文是诊断与方案裁决建议，不替代未来授权实施时对唯一设计/执行对的修订。


## 13. R7后用户画质复查：边角脏点与运动后铺光

### 13.1 本次范围与对前轮结论的纠正

源码基线`2697e8b2`。用户提供原Cornell截图并指出边角脏、运动后从黑色逐步铺上GI。本节是R7之后的**实际画质诊断**，不是另一份设计/执行authority；R4～R7执行重构和局部数值/成本通过，不证明这两个问题已解决。尤其R7只有静动画面观察，没有同场产品冻结/拒绝原因分解/逐帧质量验收，不能把其“执行关闭”当用户效果满意。

本轮没有修改生产TS/WGSL、示例默认参数或新增runtime开关；所有替换均为独立Chrome会话的diagnostic response interception，原材质/几何/灯/曝光不变。GPU作业串行；实际1280×720/internal1、原8实例/290tri、point100cd、exposure1、AO/Gather关闭。正式定位不用three.js的GI作基准，也没有借缺失point主表面阴影解释GI有效性黑洞。诊断对照提升sample/tap或改变需求排列均只用于因果分离，不是已采用的生产改动或提速声明。

可复查数据在`.local/scgi-quality-*`（ignored）：`diagnosis`、`motion`、`disocclusion`、`controls`、`frozen`、`rejections-counted`、`reconstruction`、`distributed`、`stability`、`stability-fixed`、`support`各目录包含report与原图；相应根目录`.mjs`保实际注入脚本。所有最后一次运行无page/GPU错误并dispose；不是合格正式性能证据。首次frozen脚本在帧结束后访问已释放prepared state的`SurfaceV4.hdr`失败，原失败保`first-failure.json`；改在实际encode捕获同一HDR纹理后重跑，不改变生产生命周期。

### 13.2 多产品/开关对照已证明的事实

检查原half field有效域/SH、Native world-only/置信度、Native最终接受tap/拒绝原因、最终组合AA关闭/开启、长累积、高transport样本、A1/A2开关和运动序列。注意公开`world-only`仍经过Native重建，不能称它是未重建的raw；本轮额外直接读candidate field与anchors才区分这两层。

| 对照 | 实际结果 | 能支持/不能支持的结论 |
|---|---|---|
| 关闭AA，直接看world-only与candidate field | 边缘黑点/部分大块起伏仍在；field也有真实invalid | AA不是唯一根因；不证明Temporal完全无额外影响 |
| 默认hemi2/connect2累积1000帧 | 边角缺口/噪点仍存在；有效field约98.8%（含Unlit接收域） | 不能让用户单纯多等几帧；统计稳定不等于物理/空间正确 |
| hemi32/connect8，128帧；另64帧A1/A2关闭/开启 | 大面随机方差减小，角落invalid/黑缝仍在 | transport采样是次要可调因素，不是缺覆盖/重建失败的修复 |
| 同一冻结field，两tap与16tap诊断重建 | 有效lit像素696995中，零合法tap由4636降至909 | 部分脏点由重建支持不足；不是同质量提速，也没有证明16tap是最终最佳方案 |
| 同一field，只在两tap都失败时试当前中心，保原身份/Visibility/dual-plane资格 | 4636缺口降到2535，恢复2101像素 | 中心本有合法值却被disk两tap漏掉；不能删安全检查或强行从邻墙借光 |

冻结对照在AA关闭下复用同一份64B/H field。帧切换保持相同subpixel角（每次推进4个phase），field SH和guide字节不更新，避免“切视图后世界估计变了”污染比较；原world owner继续运行，但Native消费的诊断field固定，不反馈为生产结果。

拒绝原因图中绿=至少一个合法tap，红=候选field无transport provenance，蓝=不同exact instance，黄=normal/plane拒绝；两tap全失败4636像素按优先级归因为红2535、蓝1816、黄200、其余85。白色Unlit灯罩6515像素不属于lit覆盖失败。这个分类是一像素可有多个拒绝原因后的优先归类，不代表独立事件计数。候选跨墙而被拒绝本身是正确行为，问题是合法候选搜索不完整。不能放宽normal/plane/identity掩盖。

直接field读回某一固定暖态：176324有效anchor、174748有效field，1576invalid里包括385个Unlit灯罩域；lit invalid为1191。对invalid receiver穷举当前rank0、有效count、非dirty、同精确source slot、原normal/双plane/距离条件：1206处（含344Unlit）找不到任何合格patch，370处（含41Unlit）存在合格patch但当前有限位置/方向查询未选到。说明**世界支持本身缺失与有限lookup漏取同时存在**；只修Native两tap无法把所有洞补齐。穷举是离线诊断O(Hinvalid×L)，不进入生产，也没有把它当高性能方案。

### 13.3 “脏”的结构来源，不是AO参数

1. **稀疏世界场/支持域过粗。** voxel=1不等于画面使用1m patch。原相机[0,10,30]、R24/3cascade的球形范围使1m层几乎不覆盖场景，暖态237个rank0 patch中197在4m层、40在2m层；约83%rank0代表是4m级。同实例/双plane/距离安全测试下角落无合格代表或跨cell支持跳变，会产生洞和低频脏块。默认sample和时域只能降低已有值的方差，不能凭空补空间支持。
2. **代表移动与数值历史不绑定空间。** `scgi_cache::refresh`在support compatible时仍覆盖当前position/normal/primitive，保同transport版本/effective count；`scgi_filter::integrate/post`随后把这个新位置样本累积到旧位置的A0/A2。当前粗4m格上，静止32帧记录到854次同lifetime/transport的代表移动，最大单步3.99m。源码参考也会刷新代表，所以不是“Unity没有这一行”的简单移植错误，而是该近似在本地粗格/安全域/预算和历史语义组合下的质量风险。
3. **固定屏幕随机两tap把支持断裂显示为静态颗粒。** `scgi_native`相位只取pixel seed，无frame变化；两个半径约3.54/5 half-pixel，即约7/10 full-pixel。靠边界很容易两个都落到别的instance/plane或invalid field。拒绝后w=0，示例无环境fallback即黑；固定相位使问题不能靠长期抽不同tap消失，运动时又变成爬动的暗点。
4. **实际inside失败不是所有角落的统一解释。** 本次暖态故障8的3～5个patch主要围绕顶灯圆柱/顶面相交区域，有些effective0、另一些保合法旧值。墙地角黑点同时存在于无该故障的支持域。必须分开处理合法unknown/背面拒绝、原几何相交及采样数，不能把所有黑点归于inside，也不能取消保守拒绝。

固定代表诊断只用于静态因果实验：在support compatible时只更新liveness/rank，保代表位置；不改不相容owner替换、query或样本数。相同2204个持续有效屏幕probe，32帧亮度变异系数中位数由4.52%降到1.45%，P95由21.86%降到14.73%；代表跳动为0，仍有残余方差。它支持“移动代表混历史是重要来源”，**不证明固定代表在动态、曲面、屏幕消失/再发现或物理误差上正确**。不能直接采用这个实验省略R4要求的代表刷新。未来方案须定义稳定空间样本/代表更新与历史变换或局部reset的闭包，而非简单冻结全部代表或每帧全reset。

### 13.4 “从黑色铺上GI”的已确认原因与边界

`scgi_anchor`每帧只接受`demandPriority<Q`的连续线性half-index区间，`ScgiAnchors`以`sampleSerial*Q mod H`平移。Q8192而720p H230400，一次覆盖全half索引需约28.1提交；1080p H518400需63.3提交。用户截图1707×811对应H346724，约42.3提交。它是连续屏幕条带，不是空间均匀的8192个代表；blank/已有支持仍占轮转域。`updateMode=all-active`只更新已存在live patches，不意味着本帧对全部新可见表面产生需求。

实际相同reset流程的观测F7/F10/F14/F22，原8192条带field覆盖13.1%/24.5%/45.7%/72.8%，暖态F134约99.3%。这些是绝对提交编号，脚本`cold1`标签不是GPU冷启动第1提交，不把异步准备/相机事件多出的提交隐藏。world-only图清楚出现从上向下推进的照亮域。大相机位移露出新表面后，floor有约3252/22635 half receiver暂未覆盖，随后补齐；不是全场平均98%就证明没有肉眼明显局部黑块。

**同Q8192、不加任何transport样本**的空间打散诊断：固定720p用模域双射`(i*641) mod230400`（641与230400互质）只改变这8192个请求的位置分布/winner顺序。相同流程F7覆盖99.1%（旧13.1%）、F22约99.6%（旧72.8%）；同大位移最早观测点覆盖100%而旧98.2%，局部floor黑楔明显消退。这证明条带预算是主要的可修局部执行问题，而不是采样总预算必须几十倍增大。该常数只用于固定尺寸诊断，不是任意odd/分片/u32安全的生产permutation；需要独立全域bijection、容量、公平/abort/overlap和source winner质量验证后才可切换。

另外只把Q加到完整H的控制也很快覆盖，却会增加scratch/claim请求工作、改变代表winner，且仍保一些固定invalid；不推荐把“requests调到全屏”当最终修复。其成功不能证明不受成本限制。

**覆盖建立后仍有亮度逐步变化。** 新patch从少量cohort、seed和previous-only多跳继续收敛；同一大位移空间打散后field覆盖已100%，mean仍约0.742→0.810/64帧。这里视角/新表面和估计分布也变化，不能将全局均值增量当同一物理点误差。`A0→A1→A2`两次时域、成熟时longHysteresis0.995（单支半衰约138提交）与moving representative会增加响应延迟；这部分尚无逐世界点高采样动态真值，不冒称已全部定位/修好。

普通相机运动测试queryRevision/scene/material/lighting epoch保持不变，没有看到全库因jitter重建的证据；R7伪Gather更新修复并非本次world铺光的主要原因。此轮AO/Gather均关闭。不是“每动一次相机就要正确重置整个GI”，全reset会更糟。

### 13.5 哪些参数有影响，以及真正下一步

参数确实会改变噪声/成本，但不能替代实现/表示修复：transport样本提高可降随机方差，不能补missing；提高Native tap能显著减少颗粒但增加随机加载/Visibility/plane成本，16tap仍有909无效lit像素；调低hysteresis提高响应同时抖动增加。直接把voxel从1改0.5而保R24/3cascade使最大球半径从46m缩到23m，原远景大部分离域，实际field覆盖降至8.4%。不能只说“调小voxel细化就好”，须同时保完整世界覆盖并重做capacity/成本。

建议保当前query/Native/FrameGraph大方向，只重做相互关联的质量闭包：

- 需求按完整屏幕空间打散/有效缺口优先，删连续条带铺光；严格保请求唯一写、全域公平、abort重试和容量。
- 明确patch代表位置与A0/A2历史的空间合同，避免数米移动还当同一点累积；覆盖/边界资格可解释，保精确实例/材质/薄面安全，不通过邻墙借光填洞。
- Native用中心有效性兜底或边界导向的有界重建，和field支持一起修；保shader normal/linear HDR/目录halo/全部route，统计invalid原因而非仅confidence。
- 最后才按“相同新表面无长时间黑块、成熟静止不爬脏、动态响应/薄面无串光”的固定相机路径定量，再定sample/hysteresis/voxel profile。未补point主表面阴影仍单列，不能用AO或新辅助灯遮掩。

本节只给证据和下一局部设计方向，未授权/实施新的GI算法或整引擎推倒重写。现有R7记录中的局部性能收益保持，但**用户提出的画质目标明确未关闭**。
