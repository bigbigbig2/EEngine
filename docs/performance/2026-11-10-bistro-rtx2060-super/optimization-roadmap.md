---
state: generated
---
# 后续优化路线图与 Cost Card

本表优先级与收益预算依据原始默认远景。酒馆门前近景的独立证据与重排见 [门前路线图](../2026-11-11-bistro-tavern-front/optimization-roadmap.md)；不要把这里的低覆盖 Surface 估计直接用于近景。

本轮没有实施以下优化。正式实测值见 [成本报告](bottleneck-analysis.md) 和 `audit-summary.json`；本文件中的目标区间是后续候选的实验预算，均标为【合理推断】或【尚未验证】，不是性能承诺。主基线保持完整 Bistro 原始相机、全部默认质量与 latency/2 admission。

优先级首先看已确认的成本与语义闭包。P0 表示热点和工作组织问题已确认，仍须验证具体新方案的净收益。GPU 工作缩短后，当前约 57/s 的 RAF/提交节奏未必提高；不得把 `1000 / commandSpan` 当作优化后 FPS。

## 顺序与收益边界

| 顺序 | 类别 | 候选 | 目标净收益预算 | 不能据此宣称 |
|---|---|---|---|---|
| 1 | P0 | NativeSurface 稳定绑定的 CPU preparation | CPU 0.30–0.60ms/提交帧，GPU unknown/预计不变 | GPU shader 同幅提速 |
| 2 | P0 | VSM 零更新时的固定组织与 caster work | GPU 0.50–1.20ms、CPU 0.20–0.45ms/帧 | 关闭阴影、遗漏需求或全 Producer 可免费删除 |
| 3 | P1 | 提交 / completion / RAF 尾部的外部调度归因 | GPU shader 0ms；尾延迟可回收量 unknown | 调高 in-flight 自动获得等质量低延迟收益 |
| 4 | P1 | 有限 Multi-Primitive Geometry Cache | GPU 0.05–0.30ms 的探索目标 | 几何恢复次数下降 80% 等于 Surface 时间下降 80% |
| 5 | P1 | SSSR 空/稀疏 lobe 的完整历史与邻域组织 | GPU 0.10–0.25ms 的探索目标 | 本场景 Coat 零 Ray 允许删除 Coat Capability |
| 6 | P2 | Geometry/VT 稳定反馈的 CPU 增量处理 | CPU 0.05–0.15ms；GPU unknown | 稳定上传 0 字节等于没有扫描或反馈成本 |
| 7 | P2 | FSR3 / 全屏资源读写与固定 Pass 税 | GPU 0.05–0.25ms 的探索目标 | 可以跳过 SDK 必需阶段或以关闭 FSR3 算优化 |

以上收益不可相加：VSM/Surface/cache 的编译和 cache 状态耦合，SSSR 消费 Surface 输出，CPU/Queue 调度也会改变温度、频率和观察者成本。必须在完整组合下重新测量。

## P0-1：Surface CPU preparation

【实测】现有 `prepareFrameNow` 是正常窗口中的显著同步热点；Capture 的 per-pass CPU 也把它归入 Surface encode。独立 CPU sampling profile 命中 `validateProfiles`、`validateEntries`、相关遍历和绑定构造。

【源码可推导】`NativeSurface.prepareFrameNow` 的 identity 同时包含 immutable publication 和逐帧角色资源，例如 Temporal identity ping-pong、VT feedback buffer。物理角色改变会进入 `validateProfiles/createState`。`reusableAllocation` 和现有 BindGroup cache 已避免把每次 state rebuild 都变成 GPU 分配；不能将其描述为“每帧重编 Pipeline/分配整个 Surface”。但静态质量、布局、route 和容量校验及 CPU 描述构造仍可能重复。

候选是区分既有 owner 内的 immutable code/layout 验证与有限物理角色绑定选择，利用已有 allocation 和 BindGroup cache。最多保留实际 2–3 个角色组合，不能按 frame serial 无限保留，不能按 132 个材质实例创建 shader variants。文件：`engine/src/render/surface/NativeSurface.ts` 的 `prepareFrameNow`、`validateProfiles`、`reusableAllocation`、`createState`。

Cost Card：新增 GPU Buffer/Pass/read/write/ALU/atomics 为 0；CPU 新增有限角色查找和最多约几十至一百 KiB 的描述引用，删除重复静态验证、数组展开和 route 描述创建。CPU 上界是实测 preparation 本身，不能把 Graph Execute 父 scope 再加一次。以 preparation 成本 C、可删除比例 f、查找税 H 计，净收益 `f*C-H`：0% 必亏 H；50% 只有 `H < .5C` 才成立；100% 上界 C。目标保留动态数值、尺寸和资源用途检查后净省 0.30–0.60ms；未验证。

必须保持 Publication 原子切换、abort/retry、resize、Device Epoch、VT feedback 三槽角色、Temporal ping-pong 与旧资源 fence 退休。失败条件是错误复用旧绑定、验证移入热循环反而更贵、角色组合容量失控或正常 CPU P95 回退。验证用原始 Bistro 3 轮交错窗口，比较 off-normal CPU、API/分配计数、所有输出及 release；不能只看 profiling 窗口。

## P0-2：VSM 固定组织与无页面更新工作

【实测】稳定窗口 dirty/selected/pending pages 为 0，仍有 shadow cluster work，以及约 60 chunk ×（2 compute pass + 1 raster pass）的固定命令结构。这个事实比“VSM 总耗时很高”更能指导改造。内联 sampling 属于 Surface，不能算进 Producer 再算一次。

【源码可推导】`VsmGeometryRaster.encode` 在每个 chunk 编码 begin_chunk、prepare/emit/bin、executeBundles；即使某个 indirect count 为 0，Pass 仍存在。bundle 的 draw 命令在冷构建时缓存，运行时不是逐材质重新调用 draw API。`ViewGeometryExecution.selectBatches` / `ShadowGeometryWork` 另有独立 light-view traversal，不能拿相机 meshlet 数代替 shadow 输入。

候选先研究成熟 GPU job compaction / VSM 调度，再在真实 WebGPU 限制下，把“无更新时 GPU 不做重活”和“减少固定 CPU/Pass 组织”作为两个问题。前者可用已存在 GPU 页面计数控制 indirect work；后者需重新组织 source/chunk/job 的有界批次。不能通过本帧 GPU→CPU→GPU 控制、独立 submit 或读回页面数来跳 Pass，也不能把所有阶段草率融合成 megakernel。

Cost Card：理想新增 job/argument 控制集可在数 KiB 内（例如 60 个 16B job 加 12B args），复用现有三角/page stream；可能新增 1–2 次小型 compact/argument dispatch、少量 sequential read/write 和 atomics。若方案要求多个 chunk 的完整 stream 同时存活，新增成本可能变为几十 MiB 甚至超过容量，必须重新核算，不能仍声称数 KiB。目标减少 O(chunkCount) 空组织，而保持 O(actual caster/page work) 必要工作；CPU 目标少开关 Pass 和绑定。页面、原始 primitive identity、MASK、双面、跨页覆盖、coarse/fine 和溢出完整性必须保留。

对可回收固定部分 S 和新调度税 H，0/50/100% 情况为 `-H / .5S-H / S-H`。按本次固定 raster/scheduling 部分的毫秒量级，只有 H 明显低于约 0.1–0.2ms 才有吸引力；目标 GPU 0.50–1.20ms、CPU 0.20–0.45ms，均须实测。完整 Producer 时间是绝对上界，不是预计收益。活跃页面很多时，新增 compact 税、额外原子争用、stream 容量或重新读取几何可能使净收益为负，应拒绝作为常规路径。

验证覆盖默认静止、近景、平移（真实 dirty pages）、快转停、离开返回；相同 camera pose、太阳、材质和 resident state 逐阶段比较 demand、selected/update pages、shadow status 和最终阴影。至少检查 page miss、coarse/fine、MASK 边缘、abort/retry、LOD/page publication 与 release。画质等价后再验默认原始相机的组合净收益。

## P1-3：调度与尾延迟

【实测】GPU timestamp、Submitted FPS、RAF 和 completion latency 显著不同。普通稳定窗口出现过远长于同步 `render()` 的提交 / completion 尾部；普通窗口没有同帧 GPU timestamp，不能把该尾部归因给某一个 shader。

下一步是独立辅助窗口中的 Chromium trace / Windows ETW / 可用的 GPUView 或 Nsight（本轮未取得硬件 counter），观察浏览器 renderer、GPU process、Dawn queue、compositor 与系统任务。需保留工具开销和跨域时钟限制。先核实后台负载、窗口可见性、显示刷新和真实浏览器调度，再讨论 admission 策略；正式主基线禁止改 profile 的规则继续有效。

Cost Card：生产 GPU Buffer/Pass/read/write/dispatch 为 0；外部 trace 自身 CPU/内存成本单列，不能混进正常成绩。GPU shader 净节省目标为 0ms，端到端尾延迟的可回收上界 unknown。失败条件是利用不同视图、不同 v-sync / Chrome flags / in-flight 伪造 FPS 改善，或降低队列延迟时引入新的 frame/history hazard。

## P1-4：有限 Geometry Cache 与 Visible Geometry Preparation

【实测】完整 visibility key 的 Tile 分布给出当前恢复次数 R、primitive-tile incidences U 和既有广播次数。默认值量级约 R=9.4 万、U=1.8 万；`1-U/R` 约 81% 是**恢复次数**的无限 Tile cache 理想减少比例。它不是 Surface 时间、实际 vertex invocation 或全局 unique primitive 的减少比例。已有 Single-Primitive Broadcast 已先取得收益。

文件：`native_surface.ts` 的 `native_recover_winner` / workgroup broadcast、`surface_geometry_completion.ts` 的三角角点、`resident_surface_reader.ts` / `resident_geometry.ts` 的属性读、`winner_interpolation.ts` 的有限一像素导数。

候选 K=8/16 的有限 workgroup cache 必须保存完整 key 和当前 owner 语义。按当前结构声明，GeometryCompletion 约 368B，再加 work/entry/instance 数据，一个完整缓存项约 0.6KiB；16 项约 9–10KiB 加查找元数据。当前设备 maxComputeWorkgroupStorageSize=16KiB，32/64 项完整照搬不成立。多于 K 个 primitive 的 Tile 必须继续完整恢复未缓存项，不能漏像素或截断 key；不是引入 VM 或第二套几何 owner。

Cost Card：新增 persistent GPU bytes 为 0，workgroup storage 增约 5–10KiB/组、有限 key lookup 和发布 barrier；删除命中项的 descriptor、三角角点/属性读取及变换/系数构建；每像素插值、材质、IBL、VSM、输出仍执行。ALU、barrier、并发与 cache 变化为主要税。设几何实际耦合部分为 Tg、命中比例 h、新税 H，净收益 `h*Tg-H`。Tg 未被现有 slice 精确隔离，因此 0/50/100% 理想命中模型只能是公式，不能编造 Tg。默认目标 0.05–0.30ms；低于测量噪声或增加共享存储后净负即失败。

全局 Visible Geometry Preparation 是另一候选：要 compact/deduplicate 完整 instance+descriptor+primitive 身份，并保留 program attribute needs。按 U 的默认上界，368U 已约 6–7MB；再加完整像素映射、排序/哈希临时键与写回，可达约 15–25MB 和 1–3 个新 Pass。此数是规划预算，非已实现分配。全局 unique primitive 尚未测得，不能用 Tile incidences 冒充。只有额外读写/同步低于节省的重复恢复才成立，优先级低于有限 cache 的低成本试验。

验证必须保持 near clipping、finite derivatives/LOD、normal/tangent、世界平面、motion、材质输入和所有输出等价。用相同 default / near / mixed-primitive trajectory 对照几何次数与完整 Surface 时间；同时测 occupancy 的代理影响，但没有硬件 counter 不能称已确认 occupancy 改善。

## P1-5：SSSR 稀疏工作组织

【实测】Low-Rate 为 960×540。Base 约 2.9 万 Ray / 约 517 Tile，Coat 本场景 0 Ray，但两 lobe 的 classify/temporal/spatial 组织仍存在。全部细分耗时见成本报告；不能删除 Coat 能力。

候选复用既有 classifier/Tile list，研究空 lobe 与稀疏邻域的等价调度。文件：`SssrRuntime.encode`、classify、temporal、spatial 与 finish shader。必须完整维护空 lobe 历史更新/失效、重投影拒绝、邻域 halo、边界、Coat 激活后的首次有效帧和输出初始化。直接跳过 temporal/spatial 可能让旧历史复活，不能当等价优化。

Cost Card：优先复用现有 lists/counts，必要时新增不超过约 64KiB/lobe 的 Tile flag/list 与小型 args；新增 compact/dilation dispatch、少量原子和顺序读写，删除空/不参与 Tile 的昂贵邻域工作，不新增全屏 GBuffer。CPU API 税可能增加一小段，也可能减少绑定。以测得可跳过 lobe 阶段之和 S 为上界，净收益 `f*S-H`，0/50/100% 分别 `-H/.5S-H/S-H`；保守目标 0.10–0.25ms。若 halo/历史维护使 H 接近 S、列表扩张或活跃场景回退，拒绝方案。

同一轨迹按 SSSR source profile 的完整接受/拒绝条件验证 Base/Coat、Hit confidence、History acceptance、粗糙度边缘与运动；然后在原始默认相机做组合 A/B。不能用改变反射率、roughness 阈值、采样率或关闭 Coat 作为同质量收益。

## P2-6：Geometry / VT 稳定反馈 CPU

【实测】稳定视角中上传/eviction/reload 可停止，但 feedback-consume、demand decode、recordResidencyFeedback 等仍在运行。CPU profile 证明存在这些工作；异步 job wall 包括 fence 等待，不能作为 CPU busy 相加。

候选审查 `GeometryPageStreamingRuntime.consumeFeedback/consumeCompleted/recordResidencyFeedback`、`GeometryPageDemandAbiV1.decodeRecords`、`VirtualTextureResidency.prepareFrame/observe/pump` 的增量边界。优先避免不变 source/lease 的重复构造和全量扫描，复用真实 owner 的 revision/dirty 状态；不另造全局 proof/cache/history。没有新 demand 不代表未来帧可永久停反馈。

Cost Card：新增 GPU Buffer/Pass 优先为 0，CPU 有界 dirty 集可限于当前工作集；删除已证明重复的 decode、数组/Set 构造或目录遍历。若新 GPU 稀疏 compact 被提出，必须另算 dispatch、bytes 和额外读取的 break-even。当前目标只给 CPU 0.05–0.15ms，GPU unknown。0/50/100% 以被独立计时的冗余 CPU 部分 C 计算 `-H/.5C-H/C-H`；原始上传已为 0，不能宣传 upload 节省。

验证 source/lease publication、取消、重试、同视角重访、离开返回、missing/overflow 和 release，确保不会漏 demand、制造无限 worker/readback 或把旧 generation 的反馈应用到新产品。

## P2-7：FSR3 与全屏带宽 / Pass 税

【实测】FSR3 是必要的完整默认重建链，分辨率实验显示明显像素项；这不等于已经测得 DRAM 瓶颈。Native AA 1:1 仍运行既有 SDK 阶段。

候选只针对已证实的重复 resource/view 构造、真正冗余的 copy/clear 或可忠实移植的成熟 SPD/组织内核。必须先研究并固定对应 SDK revision / license / WGSL 适配映射。不能以少 dispatch 为由融合所有阶段，不可使用不成立的跨 workgroup barrier / wave 假设，不删必需 shader 分支、history 或 reject 条件。

Cost Card：目标保持永久资源和质量不变；任何新 transient Buffer/Pass、mip 读写、atomics 与工作集逐项重算。当前目标净省 0.05–0.25ms，理论上界仅为实际可删除工作，不能取整个 FSR3 时间。0/50/100% 仍以独立测得冗余 S 的 `-H/.5S-H/S-H` 判断；在 S 尚未测得前，不给收益承诺。若 SDK fidelity、storage binding limit、全局同步或 memory 上界阻止忠实复用，记录缺口并拒绝近似替代。

## 统一 A/B 验证规则

先完整构建新 producer→所有直接 consumer→binding/reset/capacity→submit/abort/retry→退休闭包，再在一个原子单元切换生产 ownership，不建立长期 A/B bridge。相同源码/资产指纹、相机每帧轨迹、曝光、太阳、质量、历史资格、内部尺寸和 admission。测试窗口交错；至少 3 轮 normal、独立 timestamps 和 counters，GPU 作业串行。

先比正确性、画质与完整工作，再比 CPU / GPU / submit / completion。量化 normal/live/capture 开销，保留 raw intervals、invalid/missing、温度/时钟、资源账本和原失败。图像不只比最终 tonemapped 截图：按改动核对 HDR、identity、seed/motion、receiver、阴影/反射/AO 语义及动态 history。最后在完整组合测净收益；slice 差值不机械相加，降低质量与关闭效果不计作优化。大模块完成后停在下一模块边界，依据当时源码重新设计。
