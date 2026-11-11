---
state: generated
---
# 门前近景与道路漫游的优化路线图

本轮只建立诊断、补测并修复诊断Shader，**没有实施下列生产优化**。P0代表主要成本已经实测，P1代表有潜力但方案尚未证实；同一热点内的具体架构方案仍可能是P1。以下毫秒区间是下一轮可证伪的实验预算，不是已取得收益。基于静态近景21.608ms、Surface9.008ms、SSSR3.593ms和动态原始数据；不套用远景预算。

## 依据与顺序

| 类别 | 已测对象 / 候选 | 成本依据 | 下一轮净收益实验预算 |
|---|---|---|---|
| P0热点；P1方案 | NativeSurface几何/材质/inline lighting组织 |kernel8.766ms，204.5万有效像素，预测136.3万恢复；材质锚定差2.081ms、inline VSM差1.130ms|GPU .3–1.2ms；失败可为0或负|
| P0 | VSM零更新固定组织及快移页面工作 |dirty0时Producer2.685ms，120compute/61render；快去程3.123ms|GPU .5–1.0ms；CPU .25–.50ms|
| P0热点；P1方案 | SSSR近乎dense的Ray和邻域消费 |51.2万Ray，3.593ms；intersect1.110、prepare/finish1.216、Base temporal .582ms|GPU .2–.5ms；不得按稀疏Base预期大幅跳过|
| P1 | IBL消费与材质过滤路径 |IBL耦合差.747ms；每像素1.949静态material query|GPU .15–.45ms探索；动态过滤覆盖需先补证|
| P1 | Surface静态准备、VT稳定反馈CPU |prepare1.01–1.21ms；采样命中VT reconcile/observe|同步CPU .3–.7ms；异步busy净收益另测|
| P1 | Admission/温度/浏览器尾延迟归因 |GPU21.6ms已接近提交间隔，completion回调约40ms，时钟变化|可回收尾部unknown；不承诺shader外的固定ms|
| P2 | FSR3/AO全屏数据组织、少量绑定/dispatch |FSR1.857、AO .990ms，已拆分完整阶段|GPU .05–.25ms探索；新方案须单列成本|

这些预算**不能相加**。尤其cache、材质、IBL、inline VSM改变同一kernel的编译与cache状态；SSSR消费Surface输出。最终只能用完整组合的同画质A/B净收益决定采纳。

## P0热点 / P1方案：NativeSurface V2应先证明有限复用回本

【实测】已有单primitive广播节省68.3万次恢复；预测剩余R=136.3万，primitive-tile incidences U=18.2万，无限Tile cache还能理想减少118.0万次恢复。20个program有像素，两个高覆盖bin占89.74%；bin组织只约.242ms，合并28个dispatch不是9ms问题的充分解法。

位置：`native_surface.ts::native_recover_winner/main`、`surface_geometry_completion.ts::geometry_complete_resolved`、`NativeExecutionBins.ts`。当前恢复按bin/tile单primitive一次、mixed按活跃像素；属性请求按program编译，不能虚构完全没有缓存或按132材质实例编码。`Tsurface=F(Tgeometry,Tmaterial,Tibl,Tvsm,Toutputs,Register/Cache/Occupancy)`，slice A的2.564ms不能当生产几何部分的精确Tg。

候选先做完整key、有限K=8/16的workgroup复用，保留fused opaque、真实derivatives、MASK/normal/tangent和全部输出。新GPU persistent bytes=0、新pass=0；共享存储约5–10KiB/组，加既有变量需满足16KiB。新增有限key lookup、发布barrier与分支，删除命中项的descriptor、三角角点、变换和系数构建；每像素材质、插值、IBL、VSM与输出仍执行。CPU变化预计很小，仅有界profile描述，不按材质实例增加pipeline。

设可复用的生产几何耦合成本Tg、实际命中比例h、新税H，净收益`h*Tg-H`，0/50/100%为`-H/.5Tg-H/Tg-H`。**Tg和真实有限K命中未知**，不能把86.63%乘整个8.766ms；8.766ms仅是极宽的整个kernel绝对成本边界，不是几何可回收上界。探索目标净省.3–1.2ms，保守0–.6ms，先要求H明显低于约.15–.25ms且近景高覆盖program确实获益；这些阈值是研究预算。

失败条件：共享存储/活跃变量降低并发，lookup与barrier吃掉节省，mixed高unique尾部退化，或完整key/derivatives/normal发生语义差异。没有硬件counter时只报告总时间与工作量代理，不能声称occupancy提高。

**全局Visible Geometry Preparation暂后置。** 若按U完整存368B记录，仅结果就约67MB；再加像素映射、hash/sort/临时集和1–3个pass，很容易比原远景规划大一个数量级。全局unique数量尚未测得，实际dedup可降低分配但不能先当成已实现。新owner还需处理generation、溢出、abort/retry和fence退休。先比较有限cache和源码可推导的属性最小化，不建立全局Surface cache/history或Universal GBuffer。

验证：同一门前pose及道路每个相同空间样本，先比完整visibility key、HDR、finite derivatives/LOD、normal/tangent、identity、seed/motion、reactive、receiver，再比较normal CPU、独立GPU与counter。A/B/C锚定只能帮助诊断，不作生产性能验收替代。

## P0：VSM固定组织与移动更新应作为两个成本项

【实测】静态Producer2.685ms，dirty/selected/pending0仍有27,991 shadow meshlets、120compute和61render scope；相关CPU encode约.789ms。VsmGeometryRaster+atlas约1.560ms，receiver demand .581ms及其他必要light-view工作另计。快去程dirty均值1.173/Max8，Producer3.123ms；折返/停下减少，不允许仅以静态零更新设计。

位置：`VsmGeometryRaster.ts::encode`、VsmAtlasRaster/Allocate/ReceiverDemand与`ViewGeometryExecution` light-view路径。当前固定chunk组织与实际页面三角工作耦合；缓存bundle已存在，不将它描述为每帧逐材质重建draw。

候选先复用成熟的GPU任务compact/argument生成方式，在WebGPU限制下让实际页面/triangle work驱动indirect，并减少固定chunk组织。严格禁止本帧GPU→CPU→GPU控制或独立submit；不能拿上一帧dirty=0跳掉本帧新需求，也不草率融合成megakernel。

Cost Card：若复用既有stream，小型60项job约960B、args约720B，含compact scratch控制集可在数KiB内；新增1–2个小dispatch、少量顺序读写与atomics，删除部分O(chunkCount)固定shader/pass工作。若跨chunk批量要求多个完整triangle stream同时存活，内存会变为数十MiB或更多，必须重新算，不能继续声称数KiB。资源由VSM owner管理，容量覆盖全部需求、MASK、双面、coarse/fine和跨页语义，退休受同一提交fence约束。

设可删除固定成本S、新组织H，0/50/100%为`-H/.5S-H/S-H`。1.560ms是相关已测组织/raster范围的宽上界，仍含必要工作；目标GPU .5–1.0ms、CPU .25–.50ms，保守GPU0–.7ms。H若接近.15–.25ms、活跃页面场景明显回退、stream容量失控或页面漏工作即失败。Producer2.685ms与inline差1.130ms不能合成一个可全回收的“VSM时间”。

验证：静态零更新、同道路快慢去程/折返/停下，以及有真实dirty的相同pose序列。比page demand/allocation/status、shadow work、draw/dispatch与最终阴影；页面0更新不能是唯一case。保持过滤参数、clip分配和无漏页/漏MASK，再验完整组合净收益。

## P0热点 / P1方案：SSSR应围绕高密度Base，保留完整算法

【实测】Base Ray/Tile约98.68%/99.12%占满低率域，稀疏列表不是本近景的主要空工作。intersectAir1.110ms是真实大头之一，prepare .634、full finish .583、Base temporal .582、spatial .273ms也不能忽略。Coat完整组织约.198ms，但没有Ray不等于Coat能力可删除。

位置：`SssrRuntime.ts::encode`和workPrepare/intersect/temporal/spatial/finish WGSL。下一步先取得低扰动ray steps/hit/miss和邻域复用证据，再评估忠实保留既有选定SSSR profile的局部共享/布局组织；不删除accept/reject、history更新或Atmosphere消费，不降低rate、roughness、ray预算或质量。

Cost Card：优先在现有pass内复用邻域/metadata，persistent buffer/pass新增0；若workgroup staging有依据，shared约1–4KiB及一个有界barrier/lookup税，删除重复的metadata/历史邻域读取。实际可省read bytes需由新方案逐地址计算，不能把整个receiver66MB都算重复。若使用新tile标记，仅限少量已有list/不超过约64KiB/lobe，并另算compact/dilation pass与历史维护；Base dense时不得常规增加高税稀疏机制。

对独立确认的冗余S，收益`f*S-H`；0/50/100%仍为`-H/.5S-H/S-H`。目标净省.2–.5ms，保守0–.25ms；3.593ms是模块成本，不是可回收上界，S未测时ideal unknown。只有空Coat组织即使全部无税删除也约.198ms，真实历史/输出维护后更小。

失败条件：邻域halo与身份语义不完整、Coat再次激活复活旧历史、共享存储降低并发，或高密度Base新增list税大于节省。验证同一路线Base/Coat raw/confidence、reprojection、history acceptance、roughness边界、HDR与动态最终输出，再测GPU。Ray数下降而画质/接受条件改变不能算等质量收益。

## P1：材质过滤与IBL的针对性组织

【实测】material锚定C-B≈2.081ms，主要屏幕program两项query覆盖大；E-D环境kernel差.747ms。两者均为编译耦合观测，不是精确分量。动态hardwareDomain覆盖未知，**先映射可见program/texture bank到真实物理采样路径**，再决定哪一条值得改。

候选保留native material code，不引入VM或按实例变体。可研究相同query中的地址/导数/域判据复用，以及环境oct映射的合法过滤组织。环境diffuse4load、specular双mip8load仍有明确调用级工作；若考虑硬件双线性，需要保留oct边界折叠、原mip权重和源精度，而非简单改成clamp textureSample。

Cost Card：地址/导数局部复用新增buffer/pass=0，增加的临时活跃值可能反增寄存器压力。若另研究带完整折叠边界的环境mip atlas，每个NxN层一圈padding的理论新增为`(4N+4)*formatBytes`，还需布局/对齐和预过滤更新写入；这是环境owner内的资源替换，不是新增全屏GBuffer。它会新增地址元数据读取，可能以硬件bilinear替换四显式load，但真实texture事务/收益未知；格式与采样精度必须独立oracle验证。实际实现前先研究成熟许可实现与当前WebGPU binding限制，不在本轮宣布adoption。

目标GPU .15–.45ms，保守0–.2ms；材质或IBL真实S未被精确隔离，ideal unknown，不能把2.081/.747直接当可回收上界。0/50/100%按`-H/.5S-H/S-H`，需要新地址/atlas税小于所省工作。失败条件包括seam、LOD/梯度、MASK/normal/HDR变化、新bank/pipeline线性膨胀、缓存收益被临时值或采样格式吞掉。

## P1：CPU稳定准备、VT与反馈应增量化，而不是停止反馈

【实测】Surface同步preparation1.01–1.21ms；稳定B无新增上传但Geometry/shadow反馈仍提交，VTrescued增加117,232。独立profile命中`validateProfiles`、`VirtualTextureResidency.observe/reconcileDemand`；同步render以外也有反馈CPU任务，异步wall不能当busy相加。

位置：`NativeSurface.prepareFrameNow/validateProfiles/createState`，`VirtualTextureResidency.observe/reconcileDemand`，`GeometryPageStreamingRuntime`。Surface的immutable code/layout与Temporal/VT角色identity目前共享判据，已有allocation/BindGroup cache，不能谎称每帧重新编译整个shader。VT要区分真正变化的primary/query demand、refs、pool admission与不变source/lease，不用新全局proof/cache/history掩盖工作。

Cost Card：GPU buffer/pass/read/write新增0；CPU保留真实有限2–3角色组合和有界dirty集合，删除重复静态校验/全量描述重建；VT工作从每次全工作集遍历向真正变化集推进，仍保留新需求和负反馈语义。CPU内存目标仅当前角色/工作集引用，不按frame无限保留，publication/reset/abort/retry/device loss/fence retirement全闭合。

同步目标净省.3–.7ms，绝对宽上界为preparation本身；保守0–.4ms。反馈async busy收益需用真实CPU scope/统计重复样本确认，当前ideal unknown，不将采样207+197ms除提交数伪造成逐帧精确结果。`f*C-H`的0/50/100%模型同上。GPU shader净收益预期0，吞吐是否提高取决于当前GPU限制。

失败条件：旧generation/角色绑定误复用、稳定反馈关闭导致新页漏需求、observer/readback/Timer/lease增长，或CPU P95回退。先比refs/admission/上传/失效语义与资源账本，再看CPU。

## P1调度与P2小项

本近景GPU时间已接近提交间隔，不能继续用远景“主要浏览器调度”代替shader工作；completion≈40ms包含两帧in-flight、队列与浏览器callback。后续如果GPU优化后仍有尾部差，再用独立Chromium/ETW/GPUView等证据定位，工具开销另列，真正display timestamp未取得就unknown。不改latency/2来提高成绩。

FSR3/AO仅针对已证实重复读写、真实冗余copy/clear和可忠实移植的成熟组织；不跳SDK必需阶段。目标GPU .05–.25ms，保守0–.1，真实可删S未知。新资源、共享同步、CPU encode、临时寿命逐项记录；若需persistent全屏资源就必须有消费者和回本依据。小dispatch/BindGroup复用放P2，因为当前NativeSurface实质kernel远大于其bins税。

## 下一轮同输入验证合同

1. 一次只改一个完整owner闭包；先保真/生命周期，再测组合净收益。所有新增pipeline按unique program/有限profile有界，不能按材质实例增长。
2. 静态沿用本报告锁定pose与全部默认质量，三轮交错normal/capture/counter。快慢沿同一道路，比较相同pose/phase/有效像素/Ray/Page工作；不把不同位置耗时直接称算法差。
3. 当前轨迹按成功提交推进，优化后实际m/s可能变快。GPU成本比较应按相同空间样本；若验证固定实际步速体验，需另设相同墙钟camera轨迹并记录每帧pose，不将两种输入合同混用。
4. Capture先验完整性、source fingerprints、clock/温度范围、generation与工作量；计数census约2.5ms，正常成绩只取独立窗口。频率与温度配对并交错，不用粗1Hz时钟强行做精确周期归一化。
5. 正常净收益以完整组合CPU/GPU/submit/completion分别报告；所有目标均允许失败，保留失败原始数据。Presented FPS、hardware counter和未知分量不补假数，不将降低质量或关闭效果计为同质量优化。
