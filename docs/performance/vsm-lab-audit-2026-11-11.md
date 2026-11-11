---
state: generated
verifies:
  files:
    - examples/modules/vsm-lab
    - engine/src/render/vsm
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/vsm_depth_bounds.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - validation/labs/vsm-audit
---

# VSM Lab 效果、成本与根因审计 · 2026-11-11

## 结论

当前首先需要修正确性与失效策略。PCSS 有可复现的阴影消失/细杆漏影、过滤支持域不完整、时域相位接错；刚进入运动范围的 caster 会连续扩展全局深度域，触发全部驻留阴影页重绘。静态页已经干净时仍承担约 0.7–0.8ms 的 720p VSM producer 工作，1080p 约 1.25–1.52ms，主要来自 receiver demand 与 residency，而不是三角形 raster。

GTX 1650 Ti 上，只有地面与一个盒子的 1080p 原生场景，Stable PCF 整 command P50 为 8.94/10.23ms，关闭阴影为 5.54/5.46ms，同条件 ABBA 中位数差约 **4.09ms**；Soft PCSS 为 **15.86ms，P95 16.25ms**。PCSS 几乎用满 60Hz 一帧，场景却仅 14 个源三角形，因此当前实现的扩展余量不足。以上是 GPU command 时间，不是 FPS、扫描输出或全游戏性能。

同时不能把“所有基础阴影都错”作为结论：Point/Stable PCF 在接触盒、拱门、离屏 caster 的独立硬可见性内部检查中没有漏光/多遮挡；静态细杆的 Stable PCF 也明显优于 PCSS。主要严重问题集中在 PCSS、运动时精细页可用性和固定开销。

本轮只新增独立诊断宿主和报告，未修改生产 VSM 算法、默认参数、画质或已有资产。

## 条件、证据与边界

- 源码 HEAD `30ccb0408`，工作区含此前授权的未提交 VSM Lab；确切源码 SHA-256 见原始目录 `report-data.json/manifest`。不能将本报告理解为 clean-revision 性能资格。
- Chrome `156.0.8078.82`，Windows NVIDIA driver `32.0.15.8142`，WebGPU adapter `nvidia/turing`，ANGLE 识别 GTX 1650 Ti；CIM 报告约 4GiB AdapterRAM。未取得 GPU 热状态/功率/实际显存峰值，不证明 4GB 复杂场景可运行。
- 独立无用户 profile 的 headless Chrome；GPU 作业串行；1280×720 与 1920×1080、DPR=1。Vite 开发模块，浏览器/CPU 编码成本含 instrumentation 开销；不是发布包 CPU 性能结论。
- Isolated 为 native resolution、FSR3/jitter 关闭；固定曝光 3.2、默认太阳/天空/地面、AO/SSSR/Bloom 关闭。Parity 是 Sky 的 0.7 scale + FSR3/jitter。采集前等待 `view-settled`，固定档位冻结已提交 IBL。
- VSM high：4096² depth32float atlas（64MiB），64px 页 + 4px border，56²=3136 个物理槽，fine capacity=3046，10 clips、41120 个虚拟 entries。Ground 为 30km 两三角形，独立程序化纹理；未 cook 原 Sky。
- 标准窗口 32 successful warmup + 120 capture frames；共保存 **44份 CaptureDocument、4992个采集帧、75份独立HDR/页状态观察**，另有时域常量与单点GPU probe。主轮27组/3240帧，补测含全新设备运动预算、1080p ABBA、重建过程、低太阳高度、bias和clip观察。第一轮 `static-contact` 实际仍是 ground-only，已从 contact 结论排除，以 `static-contact-corrected` 补采。所有主轮原始帧保留，没有删除坏样本。
- 主轮、controlled、1080p、temporal 均无生产 GPU validation/page/console 错误。followup 的 240 帧重建被诊断 byte admission 拒绝：保留原失败，以 120 帧重跑；16 页预算窗口不够完整恢复如实记录。单点 blocker GPU probe 的初版误绑定 unused sampler，产生 validation error，初版 artifact 单独保留且不纳入生产错误/数字。
- 计时来自既有 DevTools timestamp。HDR/页表 readback 是 validation observer 在普通 encoder.finish 前追加 COPY，沿同一帧 submit；读回窗口与性能窗口分开。单点 blocker probe 是独立验证计算作业，不是生产新增 submit，也不计入性能。
- `.local/validation/vsm-audit-2026-11-11/` 保存原始 CaptureDocument、PNG、linear Rec.2020 rgba16float、GPU 页/常量/damage/raster header、分析与源码清单。脚本在 [validation/labs/vsm-audit](../../validation/labs/vsm-audit/README.md)。

## 性能实测

### 同条件 VSM 开关

| 输出与场景 | 条件 | command P50 / P95 ms | Native Surface P50 ms | VSM producer P50 ms |
|---|---|---:|---:|---:|
| 720p contact 近景 | PCF on A1 | 4.746 / 5.204 | 2.466 | 0.681 |
| 同上 | off B1 | 2.836 / 3.133 | 1.505 | 不适用 |
| 同上 | off B2 | 3.327 / 3.342 | 1.671 | 不适用 |
| 同上 | PCF on A2 | 4.813 / 5.280 | 2.415 | 0.762 |
| 1080p contact 默认 | PCF on A1 | 8.943 / 10.027 | 5.319 | 1.251 |
| 同上 | off B1 | 5.538 / 6.138 | 3.329 | 不适用 |
| 同上 | off B2 | 5.456 / 6.512 | 3.364 | 不适用 |
| 同上 | PCF on A2 | 10.226 / 10.822 | 6.154 | 1.516 |
| 1080p contact 默认 | PCSS size=1 | 15.861 / 16.249 | 11.003 | 1.709 |

720p 四组 parityHash 相同；1080p 组也固定相同机位/档位。ABBA 两个 A 中位数均值减两个 B 均值：720p **1.698ms**，1080p **4.087ms**。窗口存在明显时钟/系统波动，尤其 1080p A1/A2 差 1.28ms、720p B1/B2 差 0.49ms；不能宣称精确到百分之一毫秒的稳定增量。各行 P95 不可相减作增量 P95，也不可把各 pass P50 相加当整帧 P50。

720p 同机位 filter ABBA：PCF P50 4.688/4.772ms，Point 4.635/4.674ms，本轮中位差仅约 **0.076ms**。因此“把 9 taps 改成 1 tap”在当前极简场景不是解决数毫秒问题的充分方案；查询/分支、producer、编译寄存器与其他固定工作仍在。

### 静态工作归因

720p corrected contact 默认：command 4.996/5.234ms；Native Surface 2.840ms；VSM producer 0.750ms，其中 receiver demand 0.414ms、allocation 0.119ms、raster 0.006ms。Ground-only producer 0.757ms，即使没有 caster 也承担接近相同成本。

地面、细杆、拱门、离屏、层级、64/128 caster 静态收敛后 dirty/selected/pending 都为零。Producer 约 0.67–0.81ms，变化小于 caster 数量变化，证明当前静态基线主要受 receiver/residency 固定工作影响。

1080p receiver demand P50 达 1.073/1.310ms；其按全 internal pixel 调度，比例接近像素数扩展。Allocation 仍发 11 个 stage：histogram/cutoff/count/prefix/admit/touch/prefix_misses/collect/scatter/allocate/publish_dirty。干净页也跑这些管理阶段。Raster 清页/空 bundle 等存在约数十微秒空调度税，但不是首要毫秒级瓶颈。

每帧还将 41120×16=657920B（约0.627MiB）sampling descriptors 拷入 fenced lighting directory；60Hz 逻辑 copy 约37.65MiB/s。它不值得单独作为第一大优化，但应纳入完整成本账；不能在没有代际/fence 方案时直接去掉拷贝。

### PCSS 的成本与收益失衡

720p 默认机位 PCSS size=0/0.5/1/4：command P50 **6.472/7.731/7.874/7.823ms**；producer **0.851/0.872/0.899/1.096ms**；Surface **4.028/5.008/5.093/4.848ms**。size=0 仍付 blocker + Jimenez profile 成本，未化为 Point。size=4 增加 demand 且阴影消失，不能把它的任何低时间解释为优化。

### 运动与预算：必须用全新场景对比

旧场景跑过一次大运动后，全局 depth range 已扩大，再改 budget 会显得失效“改善”。因此补测每组新建 browser document/device、从 contact 原点开始相同运动。

| 新建场景 / 720p | command P50 / P95 ms | VSM producer P50 ms | dirty P50 | selected P50 | pending P50 |
|---|---:|---:|---:|---:|---:|
| budget=16 | 5.242 / 6.673 | 1.089 | 3115 | 16 | 3099 |
| budget=64 | 5.638 / 6.470 | 1.193 | 3115 | 64 | 3051 |
| budget=256 | 6.322 / 6.766 | 1.368 | 3115 | 256 | 2859 |

预算越大此处更新更多，但在连续 all_dirty 中仍追不上；它是质量/延迟取舍，不能当根因修复。初次运动时 duration=120/60=2 秒**提交帧模拟时间**，非固定墙钟速度；RAF/浏览器准入可能降速。所有预算用相同路径/提交帧相位，因此适合算法工作量对比，不拿 RAF FPS 作硬件吞吐证明。

深度范围充分扩大的后续运动：budget64 dirty约86、pending22；budget256 dirty约83、pending0。与全新场景差几十倍，证明测试顺序会影响结果。相机 orbit dirty P50/P95=24/30，dolly=74/697；Parity 运动 dirty≈795、pending≈731，不能与 native 档混用。

单次强制重建 3115 页，120 帧窗口：budget16 最后仍 dirty1211/pending1195；budget64 首个 clean 为第49帧（0-based）；budget256 第13帧。完整服务下限 ceil(3115/budget)=195/49/13 帧。60Hz 若每帧均服务，16/64/256 下限约3.25/0.817/0.217秒；这只是页数下限，不是墙钟实测保证。

## 画质检查

独立 CPU oracle 对已知 axis-aligned caster 逐像素求 camera→ground、camera→box、ground→sun ray/AABB；世界 ±4m ROI，排除物体遮挡与硬阴影边界2px。HDR 从 Rec.2020 转回 Rec.709，避免 tone-map 对数值的影响。它可证明内部硬可见性错误，不能冒充完整 PCF/PCSS 半影参考，也不对 AAA 抗锯齿边界作通过判定。

| 场景/过滤 | 内部应遮挡像素 | 错误全亮（visibility>0.9） | 结论 |
|---|---:|---:|---|
| contact Point/PCF/PCSS size1 | 12526 | 0 | 内部基础遮挡正确；不证明半影正确 |
| overlap Point/PCF | 41515 | 0 | 拱门/叠层内部遮挡正确 |
| offscreen Point/PCF | 23221 | 0 | 离屏 caster 未被主视图漏掉 |
| thin Point/PCF | 1015 | 0 | 薄杆内部保留 |
| thin PCSS size1 | 1015 | **256（25.22%）** | 两轮完全复现漏影，RMSE≈0.02357 |
| contact 默认视角 PCSS size4 | 2178 | **2178（100%）** | 不是变软，而是整块内部影子消失 |

静态近景 page-state ROI 全部 fine，thin-PCSS 漏影不能归咎于中心 receiver 本身缺 fine 页；blocker 跨页 support 与采样策略另查。重建早期的 ground ROI 有 coarse110460、fine32812；恢复后143272全部 fine。视觉上重建/运动会先变成宽糊 coarse 影，再恢复硬朗 fine 影，FSR3不能补回未生产的空间信息。

额外Stable PCF偏移检查：depth/angular bias同时0/1/2时，12526个内部应遮挡像素没有错误全亮；偏移8出现1个内部全亮像素，仍不足以量化接触边缘的peter-panning。太阳高度5°/15°/42°在相同ROI没有内部漏光，5° RMSE约0.00331、15°约0.00072、42°约0.00048；滤波边缘差异不作等核oracle。clip-distance6/12/24/48已保存HDR/层级截图，未量化动态边界跳变，不把这些截图称无接缝证明。

## 根因与源码证据

### P0：PCSS 支持域与稀疏页需求不一致

`VsmReceiverDemandPass.ts:102` 按 `ceil(lightSize*2.5+4)` 声明 active radius，最大一页。`vsm_sampling.ts:337` 的 blocker 半径却为 `lightSize/texelWorld`，两者量纲不一致。

真实常量：近景 thin level1 的 texelWorld=0.0038147m，size1 blocker最远 tap≈229.376 texels，receiver却只声明7texels。默认视角 level2 texelWorld=0.0076294m，size4最远 tap≈458.752texels，声明14texels。已经远超3×3页设计边界。

`vsm_sample_depth_offset` 跨页只查询同级/同mip descriptor；无合法页返回0。Blocker 搜索没找到时本地 `vsm_sampling.ts:69` 直接返回 fully-lit。Sparse support 缺失与8点采样没碰到薄遮挡都会走这条路，使阴影消失。新增的早退与固定 Bevy donor 不同：donor 无 blocker 返回 z_blocker=0，仍执行最小0.5 blur的后续滤波；本地早退跳过此阶段。修复应同时对齐完整 donor profile和 sparse 缺页语义，不能只删早退或盲目扩大半径。

为区分“仅仅半影变软”与“错误fully-lit”，额外在**实际 production atlas/descriptor/常量**上复用原 sampling 函数跑单点 GPU probe（独立验证作业，未计时）。地面点 `(-0.7,0,0.49)` 位于盒子硬遮挡内，Point visibility=0；size0/1的blocker数分别8/2，size4为0，所有8个离散tap深度为0，其中1个tap页status=MISSING、其余虽为fine但tap处没有caster。随后生产PCSS直接return1。`blocker-probe.json` 给出每tap offset/stored/reference/status，确认“宽稀疏blocker样本没有覆盖中心遮挡 + 早退”是消影直接机制，同时存在缺页支持问题；不能把两者混成单一缺页原因。

另外 PCSS penumbra 的深度比值使用全局归一化 reverse depth；添加远端 caster 改变 depth range 时有物理量纲风险。补测原点与远端 caster 的本次内部可见性未变化，故该项只列数值设计风险，不称已复现半影漂移。

### P0：全局 depth range 的 tight expand 导致全页重绘

`VsmGeneration.ts` 把 instance/caster revision 变化标记 `rebuildDepthRange`；`vsm_depth_bounds.ts:220` 只留最小0.01范围 padding。移动一小步超出 prior范围，`publish_depth:228` 就重写全局归一化深度，并设置 `damages.all_dirty=1`。`vsm_caster_invalidation.ts` 在 all_dirty 时使全部可用slot dirty，局部 damage XY 被全局分支覆盖。

读回 moving-16-early：damages `[count=1,invalid=0,all_dirty=1,dirty_slots=3115]`。深度范围从约[-1.434,0.631]向负方向扩到[-2.347,0.631]；当范围已覆盖路径，damage变成 `[1,0,0,67..85]`。它并非一般的“每次 transform 都 fullInvalidate generation”；generation不变，是全局深度编码改变逼着重写内容。

### P1：PCSS 时间相位没有送到 consumer

FrameProgramLowering 传 `frameIndex %64`；`VsmReceiverDemandPass.ts:132` 读取 phase，但 control.y仍写 generation。`vsm_sampling.ts:359` 却用 control.y当 frame 生成随机旋转。Parity真实读回在frame145/202/262/317/379/458/532/593均为 `[clips=10,generation=2,filter=2,temporal=1]`。因此随机相位固定，只在 phase0切 temporal=false；不能获得预期的逐帧旋转噪声覆盖。这是明确接线错误，不需要更换滤波算法。

### P1：receiver/residency hot path 仍接近全屏固定成本

`vsm_receiver_demand.ts::receiver_pages/record_receiver_footprint` 全像素重建世界位置、选两级、workgroup hash/atomic；接着 active list压缩、scores merge和11阶段allocation。静态0 dirty也做。稳定 demand/history不能通过小epsilon猜测，任何复用必须包含提交view、深度/coverage、caster内容/clip、filter footprint及epoch的真实变更；先看现有 submittedViews/activeWords，避免再造全局 proof/cache。

### P2：空重建调度与目录copy

`VsmGeometryRaster.ts::encode` 按capacity plan.chunkCount编码begin/prepare/emit/bin/raster/finish；GPU active_count=0可不做数据工作，但CPU仍编码、GPU仍处理空pass。`VsmSamplingPublicationPass.ts:176` 每帧全目录copy。两项应在修复前述正确性与receiver税后再做，单独理想收益也只有约几十到数百微秒级，不足以解决PCSS数毫秒。

## 优化实施顺序与 Cost Card

### 单元1：PCSS 正确性闭包（优先）

1. 固定目前 Bevy revision的完整profile，对照 blocker0结果、最小blur、8 blocker+8 Jimenez taps及plane correction；明确光源单位为世界尺度或角半径，禁止UI与shader不同单位。
2. 统一采样支持函数与receiver demand：blocker+filter+bilinear corner+clip endpoint都必须涵盖。现有一页最大半径无法涵盖实际数百texel搜索，要选定有依据的完整 bounded profile；超出能力必须显式拒绝/改用有完整页支持的层级搜索，不能把未知页当“无blocker”。
3. 修phase ABI：generation保身份，另送phase/temporal；consumer使用真实frame phase。不需要新history或额外pass。
4. 关闭/移除实际无效的legacy filterRadius UI语义；保持一个明确owner。

Cost：phase修复约0额外样本/dispatch/bytes（可用现有ABI lane）；支持域修复可能增加请求页、resident working set和更新量，质量修复不能宣称净提速。去fully-lit早退会增加之前被错误跳过的8 taps。必须以正确输出为前提，再对8+8和page lookup做cost对比，不能把漏影省下的时间算收益。

验证：size0/0.1/0.5/1/4、thin/overlap/offscreen、page边与clip边、缺页/未完成页、static/temporal、远caster改变depth range、独立GPU函数输出+production HDR。先解决100%消影和thin25.22%漏影，才讨论PCSS性能晋级。

### 单元2：稳定深度编码，保留局部更新

先忠实研究固定 Timberdoodle world/clip depth策略和现有本地publication。可行候选：对light-space Z用确定性量化区间与真实滞后，在不改变当前编码的覆盖范围内保持字节不变，只有跨区间才统一撤销/重建。另一候选为每页深度域，但会增加页metadata、sampler转换、混合页精度与所有consumer复杂度，不建议直接跳到此方案。

世界全局投影的Z平移不改变texel-world bias的单位，但量化范围变大影响depth32精度/PCSS深度公式；范围与精度须数学检查，不能随意加固定1000m掩盖。当前单向range只扩不缩也需要有界策略与明确reset。

Cost：新增每帧几个比较/量化ALU与常量，0新增纹理tap/dispatch/submit/历史池；0%范围扩张收益0，仅很小控制税；50%扩张被吸收时少约一半full invalidation事件；100%受控路径可将3115页dirty降到当前已观察局部约67..90页（约97%页数降低），**不是97%GPU加速**。早期整个producer约1.09..1.37ms、稳态约0.75ms，单纯去掉所有多余producer工作的理想时间上限约0.34..0.62ms，实际受coarse/fine采样变化影响，不作保证。主要收益是阴影及时可用与长尾稳定。

### 单元3：先降低 receiver/residency 固定税

保完整per-receiver需求、clip边界和filter support，研究成熟GPU depth/tile receiver reduction与当前workgroup hash；等价tile支持需严格证明，不能仅比较角点。利用已有active words做dirty-aware工作，清楚区分“静态需求未变”与“颜色/内容更新”；不能停必要geometry/texture feedback。

Cost上限：1080p receiver实测1.07..1.31ms；0/50/100%可删除该工作时最大节省0/0.54..0.66/1.07..1.31ms，然后扣除新分类/间接调度税。若分类新增全屏pass和约同量随机原子，可能不赚钱，应拒绝。allocation约0.12..0.15ms；不要为了它引入比原路径更大的cache/proof系统。

### 单元4：正确profile下优化 Native Surface 阴影采样

1080p PCSS Surface11.00ms、PCF约5.32..6.15ms，无阴影约3.33..3.36ms。PCSS到正确支持/正确phase后再做同机位ABBA：page query复用、gutter快速路径、已知全遮挡/全亮的保守拒绝、采样坐标/plane梯度共享、寄存器liveness和shader compile结构。保完整算法tap与质量；不先改VM、增加Surface缓存或以Point替代。

0/50/100%“PCSS相对PCF额外耗时”被移除的粗上限约0/2.4..2.8/4.8..5.7ms；100%只作理想上界，不是可承诺方案。需要inspect实际WGSL/driver profile；不能用源码tap数量直接预测百分比。

### 单元5：容量、重建优先级与CPU编码

正确性闭合后再按真实screen benefit/temporal error给dirty scheduling排序，保持coarse可用、最老页保底、完整页publication和abort。单独增budget256会使极简重建更快，但带来更大的每帧工作/容量，是可调策略，不是优化。条件不足不得设常态2048。

随后处理空chunkCPU/GPU调度、sampling descriptors copy及重复view退休。1080p六次suite切换后observer仍看到2976B小buffer，标签为XeGTAO camera、Radiometry和未标记uniform；单次fresh release为0。该残留不属于VSM页泄漏主因，是否异步retirement/显式destroy遗漏尚未独立闭合，不因这几KiB中断VSM修复。

## 来源核对与不建议的方向

重读 Bevy `fd98063564218bd210308675602a3e9643014c31`，MIT/Apache-2.0，`crates/bevy_pbr/src/render/shadow_sampling.wesl::search_for_blockers_in_shadow_map/sample_shadow_map_pcss`；原文取自 [固定源码](https://github.com/bevyengine/bevy/blob/fd98063564218bd210308675602a3e9643014c31/crates/bevy_pbr/src/render/shadow_sampling.wesl)，本地核对快照在raw目录。其blocker0不立即返回fully-lit；本地early-return是适配差异，不应称完整等价。

重读 Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae`，Apache-2.0，`src/rendering/virtual_shadow_maps/invalidate_pages.hlsl`：[固定源码](https://github.com/Ipotrick/Timberdoodle/blob/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/rendering/virtual_shadow_maps/invalidate_pages.hlsl)。本报告仅研究与提出候选，没有新增adoption或算法移植声明；后续单元仍须读完整关联depth/clip/sampling闭包再选型，不能移植孤立函数。

不建议先减bias/减lightSize“调到看起来有影子”、一律提高dirtyBudget、缩地面/关闭offscreen caster、换Point作为质量修复、加独立shadow submit，或先造megakernel/全局closure cache。它们不能修复支持域和depth编码根因。

## 尚未覆盖与交付边界

本轮覆盖不透明box/薄杆/远近/离屏、预算、重建、相机运动、Parity与Isolated、720p/1080p、HDR内部visibility与真实GPU常量。未声称完整AAA画质通过；未覆盖树叶hashed alpha、风/蒙皮/deformation、BLEND、局部灯阴影、复杂真实资产、device loss/abort注入、长期热稳定与跨设备/浏览器。clip-ladder完成渲染/成本观察，未完成逐边界高质量滤波oracle；PCSS远caster深度风险未由本次ROI证实。

报告中的性能是开发诊断与优先级依据。正式产品阈值尚未由用户定义；本轮发现的漏影和phase接线错误不依赖阈值即可判定为实现问题。建议下一轮只启动“PCSS正确性+相位+需求闭包”单元，闭合后再启动深度编码单元，按源码复评后续优化。
