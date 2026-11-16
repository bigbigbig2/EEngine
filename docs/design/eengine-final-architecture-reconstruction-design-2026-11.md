---
id: eengine-final-architecture-reconstruction-design-2026-11
state: history
verifies:
  files:
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/GeometryQueryInstanceSnapshot.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GeometryPublicationColumns.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/rayquery/WorldRayScene.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/world_ray_inline.ts
---
# EEngine 最终架构重构设计（2026-11）

> **2026-11-16 最终裁决：Phase 1 已终止，后续 Phase 2～7 不推进；本文转历史研究，不再是生产设计或施工授权。** 生产实例与全部消费者恢复到包含Phase0/森林改进的`fa3879ee`稳定链，不保留World/View实验ABI或兼容路径。128B热行实验未采纳。恢复范围、架构图和实际验证统一见[执行记录的终止与恢复章节](eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-terminated-restoration)。下文的暂停状态、目标ABI、推荐顺序和旧路径仅表示当时研究，不能作为当前实现事实。后续方案未被本次实验验证，停止推进不等于已证明所有后续模块收益微小。

日期：2026-11-16，Asia/Hong_Kong。配套文件：[分阶段执行计划](eengine-final-architecture-reconstruction-execution-plan-2026-11.md)。

**状态（2026-11-16）：用户要求暂停 Phase 1，保存代码与问题检查点；未验收，未进入 Phase 2。** 直接寻址方案取得实例缓冲容量收益，但没有证明完整链净提速超过噪声。128B 热行＋4B 版本仅在隔离副本做代表消费者实验，未达到继续条件，没有采纳或迁入主工作树。主工作树最后的类型化 World reader 试验仍有已知 WGSL 重复声明失败，不能把较早的小测或隔离副本结果视为最终树通过。当前问题、失败与重试、恢复前条件统一见[执行计划 §4.G](eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-paused-checkpoint)。§2～§4.1 的原始审查事实属于具名历史基线；首次试行差异与采样见 §5 及执行计划 §4.H～K。既有 Native Shading 母稿定义不变量；不把旧失败改成通过。

**基线（2026-11-16）：** Phase 0 已提交 `7e9cd1ab9`；第一次 Phase 1 试行差异仍在工作树，未通过阶段关闭。旧采集保留为单 Bistro 固定机位、GTX 1650 Ti 的具名历史数据；没有 RTX 2060 SUPER 实测，本轮不补跑。

## 1. Executive Summary

**唯一推荐：保留 Native/GPU-Driven 主干，替换实例执行表示与 WorldRay 准备/AS 表示，重组相机天气产品；其余 owner 沿真实消费者局部改造。** 不重造 Renderer/RenderGraph，不修改 G5/Q5、DAG、Page、SSE、Exact Query、Release 或资产质量，不恢复 B++、Software VRS、独立 Seed、LowColor 或全像素材质映射。

1. **Arch-01：World 按物理槽直读，只有相机预计算 Clip。** 目标 World 256 B facts＋32 B Source AABB，相机 64 B Clip＋4 B stamp；移除消费者 map 和未接通的 compact 队列。Opaque/BLEND 共用 Clip，Shadow 无每实例 Clip，Query 只 gather 128 B 所需成员字段。先用稳定直读基线否决热链回归，再整体切换。详见 §5。
2. **Arch-02：推荐 A，完整 native shader 内融合方向光消费。** 在已有一次 winner setup 后、材质大活跃值展开前查询几何阴影，材质后计算 BRDF/微遮挡与太阳 incident；删除独立全率 RGBA32F directional 产品。不给所有像素建立共享 setup/GBuffer。该决定有明确资源、精度和 producer+consumer 配对验收门槛；融合不赚钱就停止此单元，不把它强行装进生产。
3. **Arch-03：推荐实例 TLAS → 共享 Asset/Chunk 层次 → BLAS，分离 closest 与 shadow-any 接受路径。** 当前节点已是 64B 双子边界，near-first 已存在；新收益来自消除 I×C 配对、K 个 Instance×Chunk TLAS 叶、叶节点/links 的遍历存储和 packed tracing 第二份复制，不重复发明已有 slab 内核。保留 Surfel guiding/MSME/radial、采样、重要性副作用、材质/alpha/远距 Exact 语义。
4. **Arch-04：推荐方向明确的 Transport owner + 有界 screen-band endpoint/resolve。** 保留现有完整联合 RGB 积分、quarter Cloud、16×16×48 Fog、32 checkpoint 及接受/拒绝条件；常见端点在最终消费点读取既有 prefix/low 产品，只有未接受端点写 band 内 FP32 exception。删除两张 full endpoint 纹理，以更多有限 dispatch 换更小工作集和更少常见域写读。没有证据承诺天气毫秒大幅下降；昂贵积分仍必须测量，不能用新 froxel 近似冒充无损移植。
5. **Arch-05：保留已有稀疏 publication，移除其上游 placement/primitive 对象物化。** 冻结输入 columns、共享 primitive prototype、数字复合身份、有界打包与增量目录；复用已有 priority/4 并发 PSO、Range/Worker credit 与同帧提交事务。完整成员目录、first-valid、first-complete、settled 分开，不用少成员制造快首屏。
6. **Arch-06：保留四个 packed u32 近层 + weighted tail。** 真实基础附件是 44P，Temporal 为 64P。推荐 phase-specific coverage 子图及字段活跃性；不默认降至 2 层，不把 packet 重放说成三次独立 LOD 系统，不无界缓存全部透明几何。
7. **Arch-07～10 保留核心。** VSM 暂不立新重构项；SSSR Low/Prefilter/Reprojection 与 AO Fast half 固定档保持；FrameProgram/FrameGraph、FSR3/Seed/Radiometry 及 Offline Cook 保留。共享的是明确的事实与 source load，不共享不同数学语义的 history。
8. **所有当前 HEAD 的新 GPU 时间与净收益均为待测。** 结构字节和复杂度可以算，RTX 2060 SUPER 的毫秒不能由带宽标称值、1650 Ti 或旧快照拼出来。Phase 0 不要求引擎先达到某个 FPS，但必须提供身份完整的基线和布局可行性；每个大模块闭合后单独裁决是否继续。

## 2. 当前源码基线、范围与证据规则

### 2.1 本次重新核对

| 项目 | 结果 |
|---|---|
| 第一事实源 | D:/code/EEngine - 副本 |
| Branch / HEAD | master / 7e62395e472f66640a5814ec1c42afaf4d82494f |
| Remote | origin = https://github.com/bigbigbig2/EEngine.git |
| staged / unstaged / untracked（开始） | 全空 |
| 本地跟踪差异 | HEAD...origin/master = 0/0 |
| 实时远程查询 | git ls-remote origin refs/heads/master 同 SHA；没有 fetch |
| Worktree | 15 个登记，含 6 个 prunable 历史 perf；没有切换、清理或修改 |
| 历史变化 | ceb18015 → B++ 研究 → ab8350a9 恢复 → 森林合并与接线 → 7e62395e |
| 实际 profile | 稳定 full-rate NativeSurface；SSSR Base 24B / Base+Coat 32B；Seed 由 Surface/空域 writer 生产 |
| 森林当前示例 | 1080p/DPR1/scale1、全部 32 Cells；VSM/AO/SSR/GI/FSR/Bloom 关闭；完整 attach/prepare 在 pacing 前 |
| 本轮运行 | 只读检索、已有资料复核、外部源码研究、离线成本计算；没有构建、测试、Benchmark、Cook、依赖安装或 GPU probe |

恢复后八个生产文件仍有森林相关变化，不能把整个树等同 ceb18015：CookedAssetPreparation、GpuScene、loadAssetRelease、AppearanceRuntimeInputs、CanonicalMaterial、GeometryTraversalFrustum、ViewGeometryExecution、FrameProgram。相同 HEAD 说明上一轮本地审查的源码快照仍可追溯，不免除本轮对关键字段、调度和消费者的重新核读。

本轮完整读取三份报告全文；重新核读实例 ABI/所有引用入口、selection/packet、Sun/Surface、Query prepare/AS/inline/Sun consumer、Fog/Cloud/endpoint/透明、publication/source/loader、VSM planner/encode、SSSR prepare/ABI、AO motion 与现有验证入口。其余材质/VT/FSR/Offline 的已读内容依同 SHA 追溯，再核直接接线。没有声称逐行穷尽所有 codec、shader permutation、错误交错或资产二进制。

### 2.2 三份报告身份

报告仅是证据输入。以下简称保留各自范围，不能互相借用其“已实测”标签。

| ID | 输入文件 | SHA-256 | 原报告基线 |
|---|---|---|---|
| R1 | G:/我的云端硬盘/eengine_full_readonly_architecture_audit_2026_11.md | a085a4281e55275f3a040ae3f49da9acb9700c8814cf7c97dd7a713a0a278950 | 自述归档 7e62395e，很多路径/数据与该树不符 |
| R2 | G:/我的云端硬盘/EEngine_Full_ReadOnly_Architecture_Audit_2026-11(1).md | e450b568ac508bc14a9d8fc49b90d1c83bb8be48b718d9f60e69f196cf64c754 | 另一工作区 90b19b3c，自述 engine 与参考一致 |
| R3 | G:/我的云端硬盘/EEngine_Full_ReadOnly_Architecture_Audit_2026-11.md | 323ab24c044e17d330c37c2882158cfee110a2da32e9d33cfce65b036f0203b1 | 本地 7e62395e，只读审查 |

标记：CONFIRMED=当前源码证实；PARTIALLY CONFIRMED=事实成立但频率、因果或范围被放大；STALE=历史阶段已改变；INCORRECT=与源码/数学相反；UNKNOWN=证据不足。CONFIRMED 不自动包含 GPU 时间、占用率或质量通过。

## 3. 三份报告重新裁决

| ID / 报告位置 | 裁决 | 当前依据、影响 |
|---|---|---|
| J01 R1 §2“190 个源码、旧文件路径即当前树” | INCORRECT | 实际大量 owner 在 gpu/、surface/、rayquery/、environment/；不存在其 SssrPass/Fsr3Pass 等当前入口。其路径/行号不能直接转成修改清单 |
| J02 R1 §2.3“没有 architecture/native-shading.md” | INCORRECT | 文件实际存在，:46 明确恢复；domains 不能替代母稿 |
| J03 R1 §1/§8 256MiB 单池、逐 evictPage submit+全表上传 | INCORRECT | gpu/VirtualGeometryResidency 与 GeometryProductBytePool 已四 bank、staged/effective mapping、fence；GeometryProductResidencyProfile:93 默认 auto cap128MiB且可配置。所列 render/VirtualGeometryResidency 伪代码不属于本树 |
| J04 R1 §4/§8“每帧3～6次 submit” | INCORRECT | GPUCommandContext:460 对 contexts 批量 finish，:492 一次 submit；FrameCoordinator:235 唯一 batch 提交；同一次 submit 可有多个 command buffer |
| J05 R1 §1 CPU循环只为 fast pipeline、固定8轮 | INCORRECT | ViewGeometryExecution:563 是缓存/增量容量证明，:601 随视图/变更重做，稳定细化有预算；:1128 用 batch.maxDepth，非固定8轮。CPU proof 成本本身成立，但机制、时间和删法错误 |
| J06 R1/R2/R3 336B frame record、Pine单份663.26MiB | CONFIRMED | GpuFrameInstanceAbi:5；ViewGeometryExecution:429；producer view_geometry_instances:17。不是176B静态Transform+若干随意字段，而是176 source+64 clip+48 normal+48 motion-normal |
| J07 R1/R2 主/透明/Shadow 必然三完整副本 | PARTIALLY CONFIRMED | 独立 owner 可重复分配；透明仅 transparentRoutes.length>0 (:541)，shadow仅 job.shadowFrame (:87)。不能用×3作为森林当前基础日光基线；主表仍是结构问题 |
| J08 R2 §10/§11 世界共享 object_to_clip | INCORRECT | 它等于各 camera.view_projection × current affine；World 可共享 cofactor，Camera/Light clip 不能共享 |
| J09 R1 双重完整 normal/tangent/UV恢复 | PARTIALLY CONFIRMED | opaque_directional_light:56 的 setup 只恢复 position/coefficients/plane；Surface另外做真实属性。重复 position setup成立，重复全部材质属性不成立 |
| J10 R1 零命中1-slot cache、atomicAdd及85%四槽收益 | INCORRECT / UNKNOWN | native_surface:975～1056 是已存在单 primitive broadcast，当前没有所描述 wg_same_work 计数器；旧 mixed 字典两版负收益已删除。命中率/85%/occupancy/spill没有当前计数 |
| J11 R2/R3 broadcast、mixed恢复、近景query负载 | CONFIRMED（历史量另列） | native_surface 与 native_surface_frontend；旧 census 的1.949 query/V不是硬件 sample/load 次数，也不证明当前cache瓶颈 |
| J12 R1 SSSR 2×2×16邻域64次全记录读 | INCORRECT | sssr_work_prepare:31 先载4个候选，:65～76只在候选数组内比较4×4次；不存在外围4×4全率邻域global读取 |
| J13 R1 SSSR scan屏障 | PARTIALLY CONFIRMED | :119 初始+6×2+结束同步，共14个静态 barrier调用；确有portable scan税，无计时不能认定“灾难性” |
| J14 R1 把24B Receiver缩8B、删world position无损 | INCORRECT | SssrAbi:13 为16+8L，实际包含packed lobe guide、response、IBL baseline等；本就不存三分量world position。8B无法保持当前完整数据语义 |
| J15 R2 统一写32B Receiver/所有profile | PARTIALLY CONFIRMED | 当前Base24B，Base+Coat32B；高历史账不能覆盖Base |
| J16 R1 “GI约0.8ms、天气0.55ms、森林8.081ms” | UNKNOWN，拒作基线 | 引用的 test-results/performance 路径在当前树无法对应完整条件；与可追溯 GI/Weather/森林记录不符。不能证明全效果生产性能 |
| J17 R2 VSM60chunk/2.685ms作为当前首要重构 | STALE | 当前 planner按resident pulling与字节预算；旧近景是5525950/pre-N1.3，后来已有少segment改造。当前动态C和GPU时间待测，不启动新VSM重构 |
| J18 R1/R2 零dirty仍完整展开caster | PARTIALLY CONFIRMED / STALE | ShadowGeometryWork.begin可能执行，但当前dirty-domain GPU拒绝可让source展开归零；CPU已编码的chunk/dispatch并不自动归零，两笔成本分开 |
| J19 R2 92B/px透明、降2层省32B/px | INCORRECT | native_transparency:52 每层1u32，NativeTransparency:314=28+4×4+(Temporal?20:0)；44/64B。4→2仅省8B/px且改变近层排序能力 |
| J20 R1 无BLEND仍必分配所有OIT | INCORRECT | 路由和FrameProgram条件准入；不能以支持透明能力推断allocation必存在 |
| J21 R2 每个phase“三次完整VG遍历” | PARTIALLY CONFIRMED | NativeTransparency:182确实每phase调用encodePackets→selectBatches→packet；共享冻结和prepare，不是三套独立LOD准备。执行次数须分别统计selection、packet、raster，不能把三者全乘3 |
| J22 R2 per-Product query每稳定帧创建 | PARTIALLY CONFIRMED | SurfelGiRenderer:265 仅snapshot/products变化时重建；此时每Product/window扫source确实O(P×I)，稳定帧复用。冷长尾成立，每稳定帧增长结论不成立 |
| J23 R2 publication任何结构变更全量copyRecords | STALE / PARTIALLY CONFIRMED | GeometryPublicationColumns:52 beginDelta为O(edits+removals)，ScenePublication:1342维护affected/undo。上游sourcePlacements:945仍对象化；不能重做已有稀疏列事务 |
| J24 R2 per-View GI pool/grid移World绝无画质差 | INCORRECT | spawn/importance/cascade origin/生命周期随View，不能仅因surfel在world space就免费合并；本设计仅共享World Query |
| J25 R2 单dispatch while替掉跨波全局依赖 | INCORRECT | WebGPU无dispatch内全局barrier及保证前进的跨WG轮询；保留有限dispatch边界 |
| J26 R2 temporal+spatial、classify+args可直接融合 | UNKNOWN / 条件不成立 | 邻域消费全局producer、counter finalized是实际依赖；同compute pass多dispatch可行不等于同dispatch融合合法 |
| J27 R2/R3 WorldRay软件查询有规模税 | CONFIRMED | WorldRayScene:298 I×C；:280/448 packedArena分配复制；Integrator:108 136栈/容量；各自频率与源代际不同 |
| J28 R3 新软件BVH会比现有快 | UNKNOWN | 当前world_ray_inline:203已经一个64B内部节点取双子bounds且near-first；不能仅移植同slab流程算新收益。新增目标是层次/叶布局/owner，不预报ms |
| J29 R3 GI replay归因21.99→1.845ms | CONFIRMED为历史归因 | 旧Sponza冻结JSON可追溯；replay替代的是命中计算，不是真实Query算法，不能许诺省20ms |
| J30 R1/R2 Fog12,288cells/约3MB | INCORRECT | 1080p grid=ceil(1920/16)×ceil(1080/16)×48=391,680；coeff64B≈23.906MiB，prefix32B≈11.953MiB |
| J31 R3 Fogprefix仅便宜scan已完成 | 报告未作此结论；反例CONFIRMED | FogView:242仍完整cloud_advance_limit；不能把新cheap coefficient方案写成当前已实现 |
| J32 R3 双全率Weather endpoint32P税 | CONFIRMED | EnvironmentResolvePass:480两RGBA32F；WeatherEndpoints:108另4Pqueue；当前已有低率重建和完整fallback，不能再算一次“首次降率”收益 |
| J33 R3 Cloud quarter、Fog当前profile | CONFIRMED | CloudView:718 width/4,height/4；fog.ts常量；历史half/8×8×64仅追溯 |
| J34 R2/R3 Seed/FSR history重复 | PARTIALLY CONFIRMED仅名字近似 | Seed52P已包含两identity；FSR38P是不同历史。R2的“52P再×2”与RG16F=8B有误；RG16F为4B |
| J35 R1 无条件净赚、零occupancy税、整帧27～34% | INCORRECT作为证明；收益UNKNOWN | 没计新采样/索引/分类/编译/寄存器/邻域依赖，部分基线不可追溯；所有整帧ms/FPS预测撤出本次合同 |
| J36 R2/R3 启动异步队列需要从1改并行 | STALE（若指当前） | PipelineCompilationQueue:41已4并发且有priority；优化依赖frontier，不无界Promise.all |
| J37 R3 Pine173.54/301.69s、恢复后缺新fullGPU | CONFIRMED为旧记录/当前缺口 | 旧sourceSHA2c9421d0，当前main高级效果关；完整加载不代表coverage、阴影和当前全效果通过 |
| J38 R1/R2/R3 保留native图编译、G5/Q5、FrameGraph | CONFIRMED为合理方向 | 当前真实native compiler、唯一writer、产品依赖、lease/fence存在；“已达AAA/生产完全就绪”仍UNKNOWN |
| J39 R2 SSSR groups.create代表每帧native createBindGroup | INCORRECT | SssrRuntime持有GpuBindGroupCache(128)；GpuBindGroupResourceCache:26～64命中返回已有group，只有miss才device.createBindGroup。真实miss/evict与CPU税待测，不能重复设计已有缓存 |

**裁决影响：** 本设计不采纳R1的秒数/毫秒收益、伪Residency代码、8B SSR和缓存命中率；不采纳R2的固定60chunk、新世界clip共享、92B透明和任意同dispatch融合；R3的保守候选继续细化，但不因它出自本聊天就免审。没有把不同报告的P0标签当成必须施工的授权。

## 4. 当前与目标整体架构

### 4.1 当前真实链路

~~~mermaid
flowchart TD
  A[Offline Canonical / meshoptimizer clod] --> R[G5-Q5 / Image / Material / Cell Release]
  R --> L[AssetRelease Range / Worker]
  L --> P[ScenePublication objects and columns]
  P --> W[GpuScene 176B + identity16B]
  L --> G[World shared Geometry pool / Pages / metadata]
  W --> E[ViewGeometry 336B per execution]
  E --> V[PackedVisibility + Depth / HZB / late recovery]
  G --> V
  V --> Q[Query / AO / VSM / bins]
  V --> SUN[Position setup -> RGBA32F Directional]
  Q --> S[NativeSurface full-rate]
  SUN --> S
  S --> T[HDR + Seed + SSR receiver]
  T --> SSR[SSSR fixed Low / temporal / prefilter / finish]
  G --> OIT[Transparent selection and 2-3 packet phases]
  SSR --> OIT
  MED[Atmosphere / Cloud / Fog / Prefix] --> OIT
  MED --> EP[Full FP32 endpoint L and T]
  OIT --> RES[EnvironmentResolve]
  EP --> RES
  RES --> F[FSR3 -> Radiometry / Bloom -> Present]
~~~

阶段不是各一个GPU pass。实际宏调度在FrameProgramLowering，selection/packet/VSM/effect内部各自编码dispatch。一个batch由FrameCoordinator提交；提交前CPU可以准备候选，GPU结果不在同帧读回控制visible work。

### 4.2 EEngine Target Rendering Architecture

~~~mermaid
flowchart TD
  RELEASE[既有 G5-Q5 / Release / Range] --> IO[有界IO Worker / Product leases]
  RELEASE --> PUB[完整成员目录 + frozen columns / prototypes]
  PUB --> FACT[World facts256 / Source AABB32 / stable physical slot]
  FACT --> DERIVE[dirty World cofactor / motion settle]
  DERIVE --> CV[Camera direct Clip64 + stamp4 by slot]
  CV --> OV[Opaque VG first / recovery -> Key + final Depth]
  CV --> TV[BLEND独立Exact cut / shared camera facts]
  IO --> OV
  IO --> TV
  FACT --> LV[Light独立caster域 / 无实例Clip / VSM dirty raster]
  OV --> BINS[现有 Native bins / complete Seed write domains]
  OV --> AO[Fast half XeGTAO / own history]
  FACT --> AS[Instance TLAS -> Asset chunk hierarchy -> shared BLAS]
  IO --> AS
  AS --> GI[Surfel数学不变 / closest + alpha-aware shadow-any]
  OV --> GI
  BINS --> SURF[一次winner setup / early geometric visibility / native material / Sun+PBR+IBL]
  AO --> SURF
  GI --> SURF
  LV --> SURF
  ENV[World atmosphere LUT / solar / cloud shadow / IBL] --> SURF
  SURF --> HDR[HDR + existing Seed / Identity / SSR receiver]
  HDR --> SSR[Low SSSR / Prefilter / Reprojection / IBL replacement]
  SSR --> TR[4 packed near layers + weighted tail / coverage slice]
  TV --> TR
  ENV --> TRANSPORT[View方向明确的Cloud/Fog Transport + histories]
  TRANSPORT --> TR
  SSR --> ER[Band classify / exception integrate / light resolve -> FinalHDR]
  TR --> ER
  TRANSPORT --> ER
  ER --> FSR[FSR3 / own history / pre-exposure]
  FSR --> POST[Radiometry / Bloom / Present]
  POST --> SUB[现有FrameCoordinator单batch提交 / commit / last-reader fence]
~~~

### 4.3 全局数据合同

| 产品 | Producer / owner | 直接consumer | 寿命 / 频率 |
|---|---|---|---|
| World facts256、Source AABB32 | GpuScene / transaction；derived cofactor 由 dirty kernel 单独写 | View selection、Surface、VSM、Query gather、AO motion、debug | World 持久，按结构/字段/settle 更新；完整代际 |
| Camera Clip64＋stamp4 | ViewGeometry 的相机域，一个 epoch 一个 producer | Opaque/BLEND raster、current HZB recovery、真实需要 Clip 的位置/CXY 消费者 | 从 projection 到最后 reader；两相机不共享写域 |
| Light caster work | ShadowGeometryWork | VSM selection/raster | 独立 light/dirty 支持域，直读 World；无每实例 Camera/Light Clip 副本 |
| VisibilityKey / Depth | PackedVisibility | bins/Surface/AO/GI/VSM/Weather/SSSR/FSR | 保现有 uint2 Key、稳定 32 位 physical slot 和 reverse-Z；完整 lineage 不变 |
| Geometry setup | shader调用内值 | 同invocation内Sun/材质/Seed | 无全率存储；保128B逻辑setup、CXY/奇异fallback |
| Seed/Response/Identity | Surface assigned域及已有空域writer | SSSR、AO相关策略、FSR | 现有52P；各effect历史仍归自己 |
| Query AS | WorldRayScene、Product BLAS lease | GI/probe/alpha-aware Sun query | immutable拓扑与完整source witness；变更候选、提交、最后reader fence |
| Camera optical products | Cloud/Fog Transport | 相机endpoint/天空/透明各有接受条件 | View epoch +天气/光/介质代；不当反射射线prefix |
| Reflection segment transport | SSSR对应方向调用 | reflection response | receiver→hit段，保自身采样位置/方向/单位/曝光语义 |
| Exception endpoint band | WeatherEndpoints | 同band EnvironmentResolve | 4阶段完成即可覆盖下一band；无跨帧history |
| FinalHDR | EnvironmentResolve | FSR/输出/计量 | 不被天气owner再次后加一遍介质 |

### 4.4 统一 Depth / Normal / Motion / Identity 的裁决

共享现有 final depth、Visibility身份入口、World仿射/cofactor、连续重建函数、Seed motion及完整lineage。**不新建全屏统一Normal/GBuffer，不合并effect histories。** shading normal、几何face、AO低率guide、SSR代表normal不是同一信号；原生visibility HZB、SSSR nearest-depth和AO weighted view-Z也不是同一金字塔。只有相同depth版本/extent的source load可联合，所有必要归约输出仍在。

对一个gB/有效像素共享产品，若写一次、k消费者各读一次，则新增至少(1+k)gV逻辑字节，另有map/分类/clear/对齐/峰值。必须满足“删掉的恢复与读取时间 > 新产品生产+全部consumer税”；函数复用无需GPU产品，优先函数/事实复用。一个已经存在的Seed产品不能仅因多个效果都叫identity再减一半。

## 5. Arch-01：Phase 1 重设计——保稳定槽，缩消费者路径

### 5.1 失败样本与本次决定

**暂停裁决补充（2026-11-16）：** 本节及下文的直接槽目标不再表示已获性能资格，也不授权继续施工。最新研究候选为 CameraHotRow128（Clip64＋currentAffine48＋geometry/material/flags/epoch 各4B）与独立 cached revision4B/槽；保 World256＋AABB32、Shadow World-only、QuerySource128，物理槽直接寻址。只在实际字段变化时刷新热事实，每帧仍生成 Clip/epoch，无新增全屏产品、Map/scan/sort 或方向光融合。它相对 Clip64＋stamp4 增加64B/相机可寻址槽容量，生成逻辑流量保守模型由124N增至132N＋124D B/帧（N为有效生成行，D为热字段脏行；不计header/无效成员检查），新增8N＋124D，不能把缓存命中当成免费。此模型并不证明实际DRAM流量或GPU毫秒下降。

GTX1650Ti、Bistro原固定机位的代表消费者ABBA实验中，Surface＋方向光＋真实实例生成的合并均值9.499225→9.410806ms，观察节省0.088419ms，小于两次分离基线漂移0.142650ms；整帧command均值23.201983→23.031644ms，观察节省0.170339ms，小于基线漂移0.319706ms。真实生成均值0.012725→0.018459ms，增加0.005734ms；Camera分配108544→210432B，增加101888B；CPU P95 3.610→4.145ms存在未解释差异。必要字段字节没有消失，只有局部性/寻址的潜在收益；Surface收益不稳定，不能用方向光的小幅信号推进全量迁移。**结论为未证明超过噪声，暂停而非宣称一定无收益或已达标。** 测试条件、画质限制、系统显存/Streaming干扰及重试事实以执行计划§4.G为准。隔离修复、诊断和热表试验不属于本次提交的生产源码。

可信基线是已提交的 `7e9cd1ab9`；原 Bistro 采集是具名历史工作区 SHA，Phase 1 冻结采集又早于最后几项工作树修正。两次 GTX 1650 Ti 固定机位运行中，NativeSurface 作用域均值 7.265→7.875 ms、方向光 2.196→2.285 ms、实例准备 0.029→0.057 ms、整命令 23.247→24.164 ms。25 个 Surface dispatch 不变；驻留页 3874→3918，没有逐帧等工作量或缓存证明。这是回归定位线索，不是指令归因或新方案收益。原 Phase 1 试行和证据保留在[执行计划§4.H–K](eengine-final-architecture-reconstruction-execution-plan-2026-11.md#h-phase-1-实施事实与设计差异)。

**唯一推荐：World 事实直读 + 仅主相机生成直接寻址 Clip + Light 只消费 World + 窄 Query 快照。** 保持 ABI5 的 32 位稳定物理槽。生产代码的地址计算先从 Key 或 ref 解出 slot，再直接计算所需列地址；不从数据中读第二个索引才能定位 Clip。消除当前 map、反向校验、compact list、扫描和无人消费的 args；维持现有完整 seed、LOD、HZB 与实际间接 packet。这里只重排实例执行数据，不改可见性算法、几何编解码、方向光融合或资产。

| 方案 | 热路径和新增成本 | 容量 / 正确性 | 裁决 |
|---|---|---|---|
| 继续 World256 + Camera compact map/index | 每阶段额外读取 ordinal、epoch、反查；每域扫描根和压紧；当前没有缩小 seed 调度 | View 按本 World 成员分配；原逻辑拒绝条件另需覆盖证明 | **否决**；省存储不能补偿消费者热路径 |
| 稳定 slot 直接寻址，仅相机 Clip；World 专用 accessor | 0 次每像素依赖索引；Clip consumer 多一块独立存储绑定；保持预计算 | Camera 容量跟随 World capture 的可寻址物理上界；碎片需单独记账 | **推荐**；全链测量之前不发布 |
| Key 改 compact slot / WorldOrdinal | 可使 Camera row 局部；但 ref、winner、alpha、temporal、debug 需共同改身份或翻译 | 易造成历史借用、跨 World 重用或 per-pixel 反查；当前无可靠净收益 | 本 Phase 排除，不做迁移前置 |
| 所有消费者重算 Clip 或增加全屏 Geometry/GBuffer | 每像素增加矩阵运算或全率写读；额外 RAM/VRAM 与带宽 | 需重新证明 CXY、导数、MASK、时间域 | 否决；Phase 2 仍独立 |

### 5.2 ABI、Producer / Consumer 与绑定

以下是候选合同；已实现部分及差异见执行计划 §4.F。GPU World 沿现有单绑定 arena；保留可审计的 16 B 对齐，避免为了省十几字节把不常用字段强塞热结构。

| 产品 | 布局 | 生产与读取 |
|---|---|---|
| World facts，256 B/物理槽，256 B arena header | `+0` geometry/material/flags/debug；`+16` geometryGeneration/dynamicRevision/productTableSlot/lifetime；`+32` motionFlags、`+36…47` 保留（Bounds 同 slot、无 active ordinal 或重复 row generation）；`+48` 完整 4×u32 lineage；`+64` 当前 affine48；`+112` previousFromCurrent48；`+160` 当前 cofactor48；`+208` motion cofactor48 | `GpuScene` 按事务写事实；dirty GPU derive 只写受影响 cofactor。当前 affine 与 motion 分开标记受影响域，motion settle 不全表扫；保持原 f32 cross/dot、符号和奇异行为。 |
| Source AABB，32 B/物理槽 | 两个 `vec4f`，min/max xyz 原始 f32，w 预留；和 facts 同一 storage binding 的独立区段，直接 slot 寻址 | VSM snapshot/invalidation、Query domain/gather。CPU 原始 sphere、bounds、公开字段仍保；当前 GPU instance sphere 只有打包/还原点未找到直接生产读取者，LOD 读取的是**节点** sphere。实施前再次核对全部生成 profile；若发现真实 GPU sphere consumer，则按 48 B 重算并保留，不能删语义。 |
| Camera Clip，`256+68H_v` | 256 B header：addressable slot count、Clip/stamp offsets、当前 epoch 和有效标志；随后 `64H_v` Clip、`4H_v` u32 stamp，均用原 physical slot | 活动槽列表是唯一投影输入，64 lane、每 lane 独占写对应 slot，64+4 B；无原子、组扫描、根边界查询、间接 args。只投影当前合规 ACTIVE 成员，未写行 stamp 无效；无额外 frustum 拒绝。Opaque 与实际 BLEND 共享。同一相机的 first/recovery 使用同一投影。 |
| Light 实例产品 | **0 B/实例**；现有 Light frame/批次 generation 和 VSM 产品仍在 | Shadow 遍历保自身世界→光空间支持域、dirty pages、caster flags、SSE 和原有 cut；编译明确无相机/HZB 分支的 shadow 表示，VSM raster 已用 `constants.light_view` 等自身投影。任何相机外 caster 都不能依赖 Camera stamp。 |
| Query source，`256+128N_q` | `+0` geometry/material/flags/geometryGeneration；`+16` dynamicRevision/productTableSlot/lifetime/保留；`+32` 当前 affine48；`+80` AABB32；`+112` lineage16 | `GeometryQueryInstanceSnapshot` 以一遍 GPU gather 从完整 World active slots 取 128 B 有效字段，按原 Query ordinal 冻结；不读也不存相机 Clip、normal/motion cofactor 或相对运动矩阵，不提前执行 AS 重构。 |

`World` header 内记录物理容量、AABB 区段、ABI 版本；读取上界 additionally 由冻结视图/查询产品提供，不能拿 buffer 容量证明成员有效。World binding 每阶段最多 1 个；只有 Clip 用户额外绑定 1 个，分箱、AO、Shadow/Query 明确为 World-only。所有 shader/layout variants 由同一字段声明生成，避免 raw `64+slot*64` 漂移；storage/texture/sampler/workgroup limits 按 entry 实际绑定组验算。16 storage 的实际设备是硬边界；超限先调整资源绑定合并（同一生命周期且可证明的 section）或拒绝候选，不能增加旧链 fallback。不会为了“将来可能用”加多 bank 或让每个热访问都选择 bank。

| 生产消费者 | 必读字段 / 有效域 | 执行约束 |
|---|---|---|
| `native_execution_bins`、debug winner、VSM receiver demand/深度范围 | material/flags/身份；后两者的 AABB 仅在需要的路径读 | 使用当前 owner 冻结的 Visibility/队列版本、slot 上界和 World active/lifetime 语义；不恢复 Clip 或 cofactor。 |
| `view_geometry_selection` Main/BLEND；`view_geometry_packet` | flags、geometry generation、当前 affine；旧 HZB 另需 relative affine；**仅 current HZB recovery** 使用 Clip；packet 只需 material/flags/镜像符号与工作 witness | 按原 seed 执行，不能丢 root、frontier、rejection 或 demand；packet/Shadow 不因原来共用 helper 被迫读 Clip。若某 profile 存在真实 Clip 依赖先在生成矩阵里定位，不能删除测试分支即算迁移。 |
| `native_packet_visibility`、透明 packet/raster | Clip＋原覆盖 profile 指定 World 字段 | 同一 View stamp，保原 Key、primitive 顺序、alpha hash 输入和镜像。透明接收与 motion 始终用命中对象原身份。 |
| NativeSurface / `resident_surface_reader` / `native_surface_frontend` | 身份一次、Clip 一次、当前 affine；normal、tangent、relative motion 随生成 profile 取用 | 显式 SSA 局部值复用：`decode → 读 header/验证一次 → descriptor/route → setup → 按需取 normal/affine/motion → CXY/Seed`。每条路径不重复稳定槽解析或派生矩阵。已有 tile broadcast 保持，不能强制让只有 winner/setup 生产者才需的字段全像素活跃；编译后检查寄存器/局部临时压力，不能新增全像素中间层。 |
| `opaque_directional_light`、GI screen receiver、Cloud/LocalLight | 按现有 shader 的实际位置、normal/affine 或 flags；仅真实使用 CXY/Clip 的变体绑定 Clip | 保独立方向光阶段和既有输出；Phase 1 不把融合收益算进来。 |
| AO Temporal、透明 temporal、Seed motion | relative affine、lifetime/几何身份、motion flags；AO 额外 motion cofactor | 不恢复 Clip；保 AO history/disocclusion、deformation rejection 与 determinant guard。Seed 已进入同 invocation 时复用其 World 字段。 |
| Light、VSM raster/Bounds | 自己的队列 witness、World geometry/material/flags、当前 affine、必要 normal/符号与 AABB | 不从相机选择 caster、不依赖相机裁剪或相机 epoch。保 dirty 支持域、MASK 梯度与 offscreen caster。 |
| Query Coverage、WorkingSet、Transforms、`WorldRayScene` material directory | `QuerySource128` 的完整成员、AABB/current transform、lineage 与 Deformation revision | `GeometryQueryCoverage` 的 dynamic revision 检查、`GeometryQueryDomain` 数学、material/alpha、AS 回退与 Exact 语义保持；禁止直接用新 World 改写未完成的历史 Query witness。 |

World-only 消费者须明确区分 **帧产物是否属于当前 World/命令** 与 **某槽是否已写入相机表**。前者由 FrameProgram 绑定 witness（World buffer/resource epoch、publication/active list、View 身份、队列 generation、最后 writer）和 producer 的区间/Active 校验传递，错误或失配必须拒绝。不能把某一条 generation 检查替换为 `true`；若某一消费者接受未受 native producer 约束的 key/ref，先保明确 membership 验证（必要时仅对该消费者读直接 stamp），不能拿“生产不会出现”绕过现有无效输入 oracle。

### 5.3 执行与生命周期

~~~mermaid
flowchart LR
  P[GpuScene: transactional deltas] --> W[World facts / source AABB]
  W --> D[Only dirty cofactors]
  D --> S[Camera Clip + stamp by physical slot]
  A[Per-World complete active slots] --> S
  W --> LG[Shadow existing seeds / Light cull / VSM]
  W --> SEL[Native opaque and BLEND existing selection]
  S --> SEL
  SEL --> K[Packet / raster / VisibilityKey]
  S --> K
  W --> FX[World-only bins / AO motion / temporal]
  K --> FX
  K --> SUR[Surface / Sun / actual Clip consumers]
  W --> SUR
  S --> SUR
  W --> Q[QuerySource128 gather by complete World membership]
  A --> Q
  Q --> AS[Existing Exact / AS algorithms]
~~~

1. 维持现有 transaction/queue 顺序。World delta 在其所有消费者之前编码；同一 encoder 内提交后 publication 才可见。已经排队的旧 View 必须继续匹配旧 buffer/witness；变更时整体换 owner，槽位 retirement 与增长旧表都等最后真实 fence。设备丢失隔离，不将失败 fence 当可复用。GPU 写过但 CPU abort 的逻辑缓存不能被标为已发布。
2. `ViewInstanceSet` 改为仅相机 owner，容量依据**该 World 在冻结 capture 中最大物理槽 + 1** 与现有限额（可保适当 slack、不得超过有预算的上界）。先用 GPU Scene 结构变更时可得的安全上界，允许直接使用 device high-water；若能在现有结构 delta 中维护 World high-water，精确值只在 cold/structural path 维护，不为 Camera 每帧扫描或同步 readback。`H_v` 取实际分配容量，含空洞与 slack，不能偷换成 `N`。
3. Main 的 projection 只一次 dispatch，写原始 f32 `view_projection * current_affine` 和 stamp。freeze 合同包含真实抖动后矩阵、World 变换/成员、当帧 generation；固定机位开启 FSR3 jitter 仍有新投影，本方案**不承诺跨帧复用**。同相机 Opaque/BLEND 仅共用同 epoch 的 Clip，Shadow 分离；多相机不互写。第一次或显式 epoch rollover 清 stamp，其后不全表 clear；旧 generation 留在读域外。失败、空域、abort/retry 和跨 View work reset 要独立验证。
4. FrameGraph 显式声明 World、Camera Clip、active slots 与 work 完成边。每个执行队列 header 只在真正拥有初始化职责的位置写；空 seed 仍发布非零 generation 和零 count。后续窗口、recovery、OIT 重播保原 reset 语义，不能为了减少小 copy 把失败断言或必要初始化删掉。控制上传若验证可合并，沿现有 `uploadRegions` 与 FIFO；无额外 `submit`。Cache 绑定按实际 buffer/range/generation contract，不按帧创建 PSO。
5. Query gather 使用已有 World lease，保持原 AS ordinals、material 目录、版本与失效条件；一个新快照只被 Query owner持有，仍需考虑 old/new 重叠。冷路径拷贝收益按真实连续段 `R` 评估：旧约 `2R` copy，新一次 dispatch＋header upload；连续世界不是“省了 N 次 copy”。

### 5.4 全链 Cost Card 与盈亏线

`N` 为活动实例，`Cw` 为 World 物理分配行数，`H_v` 为 Camera 实际分配行数，`D_c/D_m` 是两种 cofactor dirty 数，`N_q` 是实际 Query 完整成员。下表只算实例数据；ActiveSlots、Draw/packet、shadow pages、history、allocator slack、部分字段更新均另计。每个消费者按实际 invocation 和实际字段归账，减少的逻辑 bytes 不等于 DRAM bytes。

| 项 | Phase 0 稳定代码 | 未验收 Phase 1 | 推荐候选 |
|---|---:|---:|---:|
| World＋Camera＋Light 常驻/帧分配 | `192Cw+336ΣH_exec` | `304Cw+76ΣN_domain+headers` | `288Cw+68ΣH_v+headers`；Light 增量 0，仅 Camera Clip counted |
| 主相机投影 GPU 工作 | 每执行 1 dispatch，`N` lanes + clip + 两套 cofactor + 整行写 | 每域 2 dispatch，`N` lanes + root lookup/cull + 14 barriers/组 + reserve + Clip/map/index | 每实际 Camera 1 dispatch，`N` lanes + Clip/stamp，0 scan/atomic；Bistro Main+Light 由 2 个 freeze dispatch 或试行 4 个 dispatch 降到 1；静态 dirty=0 |
| Shadow 实例准备 | 1 dispatch/执行，复制并算 Clip | 2 dispatch/执行，扫描并写 Clip | 0 专用实例 dispatch/表；保真正的 shadow selection/raster 工作 |
| 主相机生产逻辑字节 | 每域源及 active slot 读取约 `180N`、写 `336N` | 独立的 metadata/Map/scan 成本；正文写 `76A`，`A≤N` | 最坏每 Camera 读 `52N`，需读 active flags 时 `56N`；写 `68A`、`A≤N`。dirty 另加 dirty list、各受影响 affine 读取＋cofactor 写各 48 B/行/类。 |
| 像素/工作消费者 | 直接 `slot+field`；原 setup 和 CXY | World→ordinal→map→reverse index→Clip，部分调用重复 | 可直接 `slot→World` 或 `slot→Clip/stamp`，0 次依赖索引查表；相较旧直接读取仍可能产生双 buffer 局部性损失。对比时计分箱、Surface、Sun、AO、透明、GI、shadow，不能只计 ABI helper。 |
| Query 快照 | `192N_q` allocation、约 `384N_q` 逻辑读写 | `304N_q`、约 `608N_q`＋索引 | `128N_q`、约 `256N_q`＋activeSlot `4N_q`，一次 gather；不含后续消费者及旧连续复制可能更优的驱动路径。 |
| Draw / samples / 同步 / CPU | 现有 | 此 Phase 不改变算法采样和 Draw 语义；显式 copy 多 2440 B/帧是历史观测 | Draw/实际完整 cut、采样公式、不增私有 submit/本帧 readback。保控制生命周期，去空 dispatch/重复清头，CPU 编码和缓存成本按正常窗口核证。 |

**实际容量可算，GPU 时间要过门槛。** 等容量、一 Camera 与一个 Light，旧 `864N`、试行 `456N`、推荐 `356N`（历史 Pine N=2,069,874 ⇒ 1705.52 / 900.14 / 702.74 MiB），未加 ActiveSlots、Query、growth、对齐。只一个 Camera 旧 `528N`、试行 `380N`、推荐 `356N`；若没有任何 Camera 或 Light，则 World 本身从 `192` 增到 `288 B`/行，不能通报全场景都省。`Cw=N`、单 Camera occupancy 使试行占 `380N` 时，推荐相对试行只有 `H_v/N<92/68≈1.35` 才省；同时有一 Light 的示例阈值为 `168/68≈2.47`。一般门槛用上表完整表达式计算，真实超限先推迟新候选直到可回收或显式拒绝整个 profile；**不**自动降 SSE、删远景或改每像素索引。旧+新 World、View、Query、retired 与 staging 同时计费，本阶段不承诺全 Pine/Zorah 容量资格。

Bistro 历史 `N≈1591`、Main+Light：旧准备正文逻辑写约 1.020 MiB/帧，推荐上界 0.103 MiB/帧，按 56B 读取估算完整准备约 0.19 MiB/帧、旧约 1.57 MiB/帧（不含头和变更）；不得用它推导毫秒。旧准备历史均值仅 **0.029 ms** 是量级警告，不是目标收益上限或 noise floor。对旧稳定基线，定义 `S` 为实测能消除的 producer/consumer 费用，`α` 为兑现比例，`H` 为新绑定/缓存/CPU work 的 GPU 侧等价新增成本（CPU 单独比较），净 `αS−H`：0%= `−H`，50%= `0.5S−H`，100%= `S−H`，盈亏要求 `H<αS`。相对失败实现删除 map 是纠错，不是相对旧基线的附加收益。寄存器、缓存命中、occupancy、驱动 DRAM、冷/动态 worst case GPU ms 皆待测。不讲话质通过之前的速度胜利。

**来源边界：** 保留 [现有 Geometry 来源记录](../porting/geometry.md) 中已经落地的 Render/DAG/queue；本 Phase 的 direct addressing、typed facts、投影和 lease 是本地数据布局与 glue。没有移植新的 culling/mesh/ray 算法；保留 XeGTAO 原运动 normal、VSM 原 dirty 和 Exact 原接受条件。用本地 `7e9cd1ab9` 原投影/仿射数值与独立 CPU 数学做参考，不能把旧 runtime 再装回生产。

## 6. Arch-02：NativeSurface + Directional Lighting（推荐A融合，能力/净收益门槛）

### 6.1 当前链路与成本根因

[opaque_directional_light.ts](../../engine/src/shaders/opaque_directional_light.ts):45～81按全率8×8执行，先neutral写，再从Key与FrameInstance恢复position setup、plane/coefficients、primary position、VSM和太阳/Cloud incident；输出RGBA32F RGB incident/A visibility。它**不恢复normal map/UV/tangent**。NativeSurface随后再次position setup并做真实CXY、材质、PBR/IBL、Seed和Receiver。当前Sun不是重复加能量；其产品还保留f32和原min(shadow,micro)次序。

NativeSurface已有单primitive broadcast；mixed Tile依lane恢复。已有mixed字典尝试负收益，不重新推荐四槽“85%命中”；也不把geometry setup 128B直接扩成全屏产品。当前编译CSE/DCE、Program与参数分离、bin indirect均保留。

### 6.2 A/B/C的完整比较

| 方案 | 真正删除 | 新成本 / 风险 | 容量与能力 | 裁决 |
|---|---|---|---|---|
| **A 同invocation融合方向光与Surface** | 一个full directional dispatch、其16P allocation/一次写读32P、重复position setup/Key读取 | 完整VSM/Solar/Cloud代码进入材质kernel；寄存器活跃、PSO编译、sampled footprint增加，可能退化 | 必须全Feature layout逐项计数；不以舍弃材质资源解限 | **推荐目标**，先隔离内核再生产闭包；净成本未过即停止 |
| B 全局窄setup共享 | 可能把R次恢复改U次 | 唯一化/scan/map、setup写读、overflow、索引/生命周期；Sun仍需独立产品或再次采样 | 128U+map量随全部window的最终winner增长；不能拿一个packet容量作全帧arena | 否决为默认；已有大arena容量反例，当前无净收益依据 |
| C 保留独立position consumer、精简/压缩产品 | 不扩Surface资源；可跳Unlit | 重复setup仍在；depth重建不能无条件替代几何plane/bias；R32 mask会把Sun重算/绑定移回Surface | 原RGBA32F可全profile工作；half旧尝试失败 | 保留为现状对照，不作为本轮新双生产链 |

| 评分1～5 | A | B | C |
|---|---:|---:|---:|
| 性能潜力 / 低交通 / 低峰值 | 5 / 5 / 5 | 3 / 2 / 2 | 2 / 2 / 3 |
| 低实现复杂度 / 低CPU税 | 3 / 4 | 1 / 2 | 5 / 4 |
| 质量安全 / WebGPU适配 / 维护 | 4 / 3 / 4 | 3 / 2 / 2 | 5 / 5 / 5 |

选择A不是把既有split阶段的历史失败“追认修复”，也不是restore某个旧commit。它从当前共享native物理函数构建新的完整consumer闭包；若Phase0完整布局不成立或Phase2完整成本失败，就不部署A、不自动造adapter/fallback，保留当前稳定生产owner并记录本设计该单元未通过。

### 6.3 目标shader与pass组织

~~~mermaid
flowchart LR
  K[最终Key / WorldFacts / ViewClip] --> SET[一次native geometry setup / 原broadcast]
  SET --> EARLY[validity + geometric face + VSM visibility]
  EARLY --> MAT[CXY attributes -> native material]
  MAT --> BRDF[direct response / micro visibility]
  BRDF --> SUN[同position的原Solar/Cloud incident]
  SUN --> OUT[PBR + Local + IBL/GI/AO -> HDR / Seed / SSR]
~~~

- 入口继续按unique Program/ExecutionBin调度，既有compact Tile/mask有效；shader静态Unlit specialization不引入VSM/太阳输入。所有有效像素仍full-rate，纹理/normal/coat/CXY频率不变。
- geometry setup阶段保留vertices、position、coefficients、plane；VSM使用同几何face、double-sided取向、receives flags和同pixel phase。查询完成后只保f32 shadow标量，尽早结束VSM临时值作用域；材质插值/求值随后执行。不要同时把VSM大状态和全部材质中间数组保持活跃。
- Solar irradiance在原position、单位和LUT/profile下计算；Cloud solar使用同tau表。BRDF/micro gating允许跳过严格零贡献，但不能据roughness单独改变采样/反射质量。Sun颜色Rec.709→工作色域与pre-exposure仍只发生一次。
- Debug shadow、无receives、VSM off、Cloud off、仅间接、emissive、Unlit、bootstrap各自生成已存在语义的有限profile；不保production runtime old/new开关。用于实验的frozen旧核仅在oracle/独立验证宿主，切换后退休旧产品和失效表示测试。
- Seed仍由Surface assigned域写，Bins/空域writer补全，保持publication/motion/identity；没有独立Seed补丁。SSR Receiver Base24/Coat32与IBL replacement不变。

### 6.4 绑定与CPU组织

沿现有4 bind groups：G0几何/World arena/Key/HDR/Seed/Receiver，G1局部灯与环境/VSM/Solar/Cloud solar-only，G2native publication/bin/route/frame inputs，G3材质资源。复用native_surface_lighting中的完整Sun函数、vsm_sampling与Cloud solar-only binding，不能把Density/shape/detail全部绑进opaque。

现有布局要求storage≥16、sampled实际协商上限为min(19,adapter值)。目标最宽sampled枚举为材质bank视图9 + Key1 + IBL/DFG3 + AO1 + GI1 + VSM atlas1 + solar transmittance1 + Cloud solar2 =19；**这是布局上界推导，仍须枚举当前所有生成profile核验实际额外输入**。World arena1-bank替换旧frame storage1，有限多bank要再计storage。texture/sampler/visibility/layout/格式全部创建前验证；不能因GPU商品型号判定支持。若发生第20个真实sampled输入，必须先重新设计资源/consumer边界，不能移除AO/GI/纹理银行或退回低质量shader。

移除OpaqueDirectionalLightPass、其prepare/profile声明、FrameProgram的opaque-directional产品、Lowering节点、NativeSurface ownedDirectional/borrowedDirectional分配和对应绑定缓存；其普通太阳/阴影函数仍在各真实世界方向consumer中使用，不删除VSM、透明或GI自己的查询。PSO key依完整capability/filter/Cloud/material profile，不依实例数。稳定帧复用bind group，不重新compile。

### 6.5 Cost Card及正确性

| 指标 | 当前 | A目标 | 净变化/待测 |
|---|---|---|---|
| Pass/dispatch | directional1 + Surface routes | Surface routes | −1 compute pass/dispatch |
| Draw | 不涉及 | 不变 | 0 |
| geometry setup | Surface的R + directional有效V | Surface的R | 删除directional那一份；不是删全部材质/UV恢复 |
| Texture samples | 两阶段总VSM/Solar+材质/IBL | 同语义；严格零贡献可能少Solar | 不预报cache命中；VSM tap不减 |
| full产品 | directional16P | 0 | −31.641MiB allocation；下界−63.281MiB一次写读/帧 |
| buffer traffic | Key/descriptor/World 及实际 Clip 读取重复 | 少一次 directional 恢复；Arch01 不引入 WorldMap | 不重复计 Arch01 收益；实际 DRAM 待测 |
| ALU | 两次position setup + same Sun/BRDF | 一次setup + same Sun/BRDF | 编译后指令数待测 |
| register/occupancy | split两个较短kernel | shader更大、活跃区间可能更长 | Unknown，不能声称零代价 |
| CPU/冷编译 | 独立PSO/绑定 +材质PSO | 更重材质PSO、少一个encode | 编译wall/driver RAM可能上升 |
| GPU ms（2060/1650） | 当前同条件待测 | 待测 | 不采用R1的−1.3/−3ms |

Break-even：省directional完整时间+少Surface输入交通 > Surface因融合增加的时间+冷/稳态真实CPU税。0/50/100% lit覆盖时，理论可删的有效恢复按覆盖缩放；独立full产品capacity虽相同，但clear/store/cache不按理想字节线性计时。全复杂材质/全Coat/Cloud+VSM下是最坏register/layout场景，必须保完整组合。

逐f32比较VSM可见度、Sun incident、几何position/face及最终response；重排造成的合法舍入依据独立数学误差分析，不能仅用全图PSNR放过阴影漏页、normal/coverage或HDR NaN。先复用现有独立frontend/physical sun输入，再在Bistro近景、Pine coverage、Dungeon局部灯、镜像/奇异affine、多View/resize/abort中验证完整链。

## 7. Arch-03：Surfel GI / WorldRay Query（执行表示C，GI数学A）

### 7.1 当前完整路径与根因

SurfelGiRenderer:265只在snapshot/products变化时创建各GeometryQueryWorkingSet；每window initialize+reduce，reduce扫完整source实例。已知GI ray为unbounded t_max，不允许按相机距离删occluder。cut页未齐时query有Unknown/旧状态保留，不能当Miss。WorldRayScene:158按每4096 primitive切chunk，:298对I个实例扫描C个chunk输出K真实pair；TLAS以pair为叶。共享BLAS可能分布在不同buffer，:280创建packedArena，:448复制hierarchy与48B/tri。

world_ray_inline:203已经在64B节点中读左右child bounds、near-first；目标不是再给它起一个Aila/Laine名字。当前hierarchy按(2T−1)个64B node、每node8B links、4B references分配，叶也有完整node。Integrator为每capacity行保136×4B栈，balanced为17MiB，11,264B workgroup；命中后仍要alpha/材质、Sun shadow及previous Surfel lookup（含importance副作用）。Sun目前调用worldRayClosest(...,true)，consumer只用Hit/Miss/Unknown，不用最近hit材质。

历史Sponza frozen replay约21.99→1.845ms支持遍历为主要研究域，但不是可实现加速。并非所有GI成本都在trace：dense grid约65.002MiB/View与7dispatch，Find/Resolve仍有screen恢复。当前GI pool/grid跟camera/cascade/spawn状态有关，不直接合并World owner。

### 7.2 方案对比与选择

| 方案 | 数据/语义 | 优点 | 新成本/否决原因 |
|---|---|---|---|
| A 保现有pair TLAS，只建CPU chunk索引、cache binding | 完整兼容当前Query | 最低风险，O(I+C+K)替代I×C | K、packedArena、叶node/links和136stack基本仍在 |
| **B Instance TLAS→Asset chunk tree→BLAS，内部节点/叶分离** | exact leaf集合不变；full identity；closest与shadow-any专门接受 | K不再逐实例展开，BLAS共享可直接address，叶存储减少 | 多一层Asset traversal；build/convert/refit、地址和binding复杂度 |
| C 全wavefront ray/material排序队列 | 可保持数学但需完整continuation | 可改善发散、归并hit material | 每ray32B+result48B+sort/scan、多个递推样本阶段；guiding/radial依前样本更新；默认新增税过高 |
| D CWBVH/硬件ray-query | 更宽/压缩node或硬件 | 潜力高 | CWBVH量化/ISA/位编码与栈适配未证明；标准Chrome不支持Solari的wgpu_ray_query，不作为本轮基线 |

选择B，先交付A中的索引作为同一重构的独立准备单元。C不进入默认hot path；D仅保研究，不装成fallback。评分：B在性能潜力/交通/峰值为5/4/4，复杂度低2、CPU4、质量安全4、WebGPU4、维护3；A为2/2/2、5、4、5、5、4；C为4/2/2、1、2、3、3、2。评分不是毫秒收益。

### 7.3 目标 owner 与拓扑

~~~mermaid
flowchart TD
  S[完整World snapshot / full Product-generation-asset key] --> I[O I+C 索引 / instance references]
  CUT[GeometryQueryCut Exact / 完整页pins] --> BLAS[每Product资产共享BLAS chunks]
  BLAS --> ASSET[每Asset共享chunk bounds hierarchy]
  I --> TLAS[每真实instance一个TLAS leaf]
  ASSET --> TLAS
  TLAS --> Q[closest / shadow-any / full status]
  Q --> MAT[同hit reconstruction / exact alpha / material]
  MAT --> GI[原guiding / MSME / radial / importance / multi-bounce]
~~~

- GpuScene提供完整World事实witness；GeometryQueryInstanceSnapshot不再额外复制176B source给每Product，但仍拥有稳定source代/身份引用，不能只把它删成裸指针。
- 新WorldQueryDirectory将完整(productTableSlot, productGeneration, assetReference)映射到dense AssetOrdinal；CPU用三层数字Map或排序索引，不能拼截断bit key；GPU有对应u32字段目录。冷构建O(I+C+K)先保原K；目标最终TLAS仅I_active叶，Asset tree另C叶，所有真实chunks都在其对应Asset树内。
- GI unbounded域直接从完整active asset membership形成Exact cut请求，**该GI profile不需要每Product扫描同一实例N遍来求相机局部AABB**。普通有界Query仍保原domain reduction数学，按全局AssetOrdinal分桶归约；不是删除所有GeometryQueryWorkingSet公共能力。IO/streaming仍统一去重和pin，延迟反馈不变。
- 保留当前GPU Morton/radix/topology/treelet/refit builder的已验证输入及数值，不在同阶段重写构建算法。增加最终traversal-layout转换；build-only links/levels/scratch在转换与验证完成后退休，不进入长期trace页。
- TLAS构建以65,536实例为shard研究上界，实际取该值与完整hierarchy/scratch/dispatch准入容量的min；每shard全部实例由原builder构建，所有shard根在GPU组成顶层BVH，无本帧CPU读回。Pine约32个shard，顶层约31个内部节点；增加各shard构建及一次顶层build/convert，不减少实例。每个物理BVH沿用最大深度64的验证合同，超过时必须原builder合法重建/平衡或Fault，不能发布截断树。
- BLAS chunk以Product/asset/source revision/cut identity为缓存key，变换更新不重建共享几何BLAS。Asset tree在chunk集合/bounds变化时更新；TLAS在instance membership/transform变化时更新。refit/rebuild以完整bounds与quality退化计量裁决，不据帧号盲全重建。

### 7.4 目标 ABI与布局

| 产品 | target stride / 字段 | 完整性 |
|---|---|---|
| Ray / Result | 仍32B / 48B，WorldRayAbi现有协议 | origin/t_min、direction/t_max、distance/bary/status、full identity不变 |
| InternalNode | 64B：leftMin.xyz+leftRef@12；leftMax.xyz+rightRef@28；rightMin.xyz+leftCount@44；rightMax.xyz+rightCount@60 | count=0表示内部ref；非零表示leaf range；ref/count均完整u32，空child用具名sentinel且有范围检查 |
| LeafRecord | 16B：sourcePrimitiveOrInstance, descriptorOrAsset, generation, flags | 完整u32，无24bit primitive/8bit instance拼接；triangle身份由descriptor/local source映射恢复 |
| TraceTriangle | 初版保现有48B p0/p1/p2+三个u32元数据 | 不引有损压缩、不先换Möller/Woop数学；后续edges预计算须独立数值验证 |
| QueryInstance | 64B：worldToObject affine48 + WorldOrdinal, rowGeneration, AssetOrdinal, flags | objectToWorld由同World witness读取；不重复存当前affine48；奇异/invalid保持明确status |
| AssetDescriptor | 64B：完整Product/generation/asset范围、root、bank/offset/count、cut/source witness、material映射 | 所有byte/word单位明确，越界Fault，不把missing写成Miss |
| AS arena address | {bank:u32, wordOffset:u32}（8B）用于外部descriptor；单bank内部node ref为u32 index | 每bank≤device binding/maxBuffer；固定1/2/4-bank helper，无pointer/bindless |
| Traversal stack | 元素{nodeRef:u32, context:u32}=8B或按层独立u32栈，由最大深度证明选定 | 不预定“24层足够”；overflow为Fault，禁止漏node继续 |

Source donor TinyBVH CompactLeafRef的24bit offset/7bit count不适合本引擎身份域，明确不采用该编码。只移植完整64B双子bounds转换/near-first/closest与any-hit控制流程，使用上述full-width叶表及本地既有精确triangle/alpha接受函数。当前已用的双子bounds结构不计新收益；适配边界与独立oracle在§16记录。

### 7.5 closest / any-hit与数值合同

Closest保同t_min/t_max、非单位direction、非均匀scale下不归一化local ray、镜像朝向、边/顶点tie-break、alphaReject后继续、closest distance更新和full result身份。world→object方向不normalize，确保参数t仍在原域。box边界包含规则、零方向/NaN/Inf/negative-zero、far t_max与退化triangle按当前独立reference保持。

Shadow-any只在**已通过castsShadow、generation、完整Exact coverage、alpha/material接受**后返回Blocked；不能见AABB/triangle候选就early-out。没有已接受遮挡且遇未齐页/无支持材质/过期代则Unknown，不伪造Miss。全局coverage certificate仍先检查。Sun consumer不需要closest hit的position/BRDF，所以可省后续closest搜索和hit material重建；alpha纹理/UV和必要LOD仍执行。GI射线、probe和radial距离仍走closest。

新的层次包含TLAS→Asset→BLAS，栈深上界可能增加。目标保守栈为272个{nodeRef,context}双u32条目/ray：顶层、instance shard、Asset、BLAS各最多64层，另16条continuation余量；实际深度合同必须由builder与独立oracle证明。balanced容量32768时逻辑storage约68MiB，较旧17MiB增加51MiB；若保16项hot stack则workgroup storage由11264B约增至13312B，仍需完整生成核枚举验证。更紧凑上下文/分层独立栈只能在同语义证明后另计，不能同时承诺删17MiB。WG storage预算同时计guiding、radial和栈，32lane baseline不假定warp宽度。纯trace局部工作变化不能删掉previous Surfel lookup的importance副作用，不能按radiance scale=0跳过它。

### 7.6 AS银行、复制与生命周期

新trace view由WorldRay owner直接在固定bank arena分配最终BLAS/Asset/TLAS区域，builder scratch写出后转换到最终目的地，descriptor指向稳定地址；没有再建立一份complete packedArena。现有几何payload仍由Geometry residency/lease持有，AS不可代管Geometry页。bank增长必须先预算old/new/转换scratch/引用页，候选提交后才换root。一个bank不能fit完整合法chunk时可分完整chunk，Asset tree收全；**不是只保低层/近处chunks**。

当前Integrator trace group已有10个storage，cache另3、VT feedback另1；四个新AS banks若直接叠加会超过16。因此目标同时合并top/directory/coverage/query-instance/AS分段为同一WorldRayArena的section，保Geometry banks4、stack1、GI cache3、VTfeedback1；AS banks B_q个加World fact B_i个，总storage模型约9+B_q+B_i，另按material实际descriptor核数。B_q≤4、B_i=1时目标≤14；不能把旧10个trace binding全部保留再加4。binding表由WorldRayBindings计算全组closure并在分配前拒绝，capability variant进入PSO key。

Query构建事务仍借用同一frame command；不为BLAS/AS发新submit。source superseded取消候选；abort释放仅候选资源，已提交旧AS仍活到最后reader。GPU错误/coverage fault使更新保持旧有效Surfel状态，不吞错误、不把旧状态称当前完整结果。多Scene各有World Query，多个View共享其AS，但GI pool/grid/history继续各View。

**大场景能力边界：** 完整1.627B Exact集合不可能只靠新node格式装进8GiB。若unbounded查询所需完整AS/页超预算，必须报告容量不支持/Query pending，不能截远处、改t_max、返回sky。跨帧continuation/paged exhaustive query是另一个需要完整递推/冻结域设计的模块，本轮不冒称已经解决。该限制必须进入Zorah全效果能力验收，不能用358M子集代替。

### 7.7 Cost Card

令I为参与Query实例、C为所有chunks、K为真实instance×chunk pairs、T为唯一trace triangles；只比较相同Exact集合。

| 指标 | 当前 | 目标 | 变化 / 新税 |
|---|---|---|---|
| CPU pair搜索 | I×C匹配 + K物化 | 索引I+C，实例叶I+Asset叶C | 删除交叉搜索；新key index/Asset tree构建 |
| TLAS叶 | K | I，另共享Asset层C | 删逐实例重复chunks；多一层traversal |
| 每chunk长期BVH逻辑字节 | 64(2T−1)+8(2T−1)+4T+48T≈196T−72 | 64max(1,T−1)+16T+48T≈128T−64 | 理想单triangle叶表示约−34.7%；root/sentinel/alignment/material目录另计 |
| packed tracing view | 分bank时额外hierarchy+48T复制 | 最终bank直接被trace读取 | 删除第二份copy；可能多bank switch和更复杂allocator |
| GPU build/convert | 现有builder | 现有builder+layout conversion+Asset构建 | cold dispatch增加，build scratch峰值待测 |
| rays/surfel samples | 原完整profile | 不变 | 不靠减少ray省成本 |
| closest query | 现有near-first | 同 + Asset层 | node visits可能升降，必须测 |
| Sun query | closest含完整最近搜索 | alpha-aware shadow-any | 遮挡早命中可能省大量访问；全Miss最坏仅多分支 |
| stack / WG | 17MiB /11264B指定balanced | 保守272×8B/ray约68MiB /约13312B | +51MiB storage、约+2048B WG；完整生成核/深度证明待验证 |
| GPU/CPU时间 | 当前待测；旧replay仅归因 | 待测 | 不承诺−20ms或全局O(1) |

0/50/100% shadow rays能在早期找到接受遮挡时，可删除closest尾部工作比例由实际node/triangle分布决定；0%全Miss时新增路径/Asset层可能更慢。BLAS conversion若每帧重建，其开销可能吃掉trace节省；必须分别报cold build、transform-only update、steady Integrate与完整GI owner。成功标准是同ray tape所有结果/状态与GI递推语义通过，并在GI开启的完整场景链净成本下降。

## 8. Arch-04：Weather / Cloud / Fog Transport（组织C，数学profile保留）

### 8.1 当前结构、物理边界与根因

CloudView:718为480×270低率网格；initial/repair与history接受不是固定每帧1/4条ray。FogView:301为120×68×48=391,680 cells；complex64B系数约23.906MiB、camera prefix32B约11.953MiB，local volumes存在时不分配camera prefix。prefix:242仍执行完整cloud_advance_limit，不能宣称“只差一个scan优化”。CloudView:204仅无cloud support等特定域复用Fog prefix，其他march有自己的footprint与32checkpoint请求语义，不能直接拿Fog一列覆盖所有Cloud rays。

WeatherEndpoints的classify已经使用Fog prefix、4个low候选、相对深度0.15等接受条件，失败queue→indirect cloud_to_depth。两个full RGBA32F输出共32P=63.281MiB，另4P queue，最终Resolve再读。当前Resolve避免嵌入完整heavy cloud kernel有真实编译/执行理由；本设计不把heavy kernel重新塞回full Resolve。

数学边界：Cloud/Fog/air重叠段按联合sigma/source积分；有序光学组合为L_ab=L_a+T_a L_b、T_ab=T_a T_b。Cloud shadow是太阳体积tau，VSM是固体遮挡，不能复用同atlas身份。Camera prefix只服务同相机投影支持域；SSR receiver→hit段仍沿反射方向；透明深度有自己的端点。Bloom/flare不进入介质owner。

### 8.2 方案比较与推荐

| 方案 | 质量/完整性 | 总成本 | 结论 |
|---|---|---|---|
| A 只缓存bind group，保full32P endpoints | 最易保持 | 降CPU小税，积分与全率交通仍在 | 可作低风险子单元，不足以闭合本目标 |
| **B Direction-specific transport + bounded band exception/resolve** | 保当前完整kernel、同接受/拒绝、同f32例外结果 | 删除常见域endpoint写读，scratch由full降band；增加band调度、mode map和部分重建重复 | **推荐**，不擅自改散射/步进/分辨率 |
| C 新统一均匀froxel系数+并行prefix，任意方向复用 | 光程/源项近似改变；不能证明保持当前profile | 便宜cell积分潜力大，但density/incident网格、插值、cache、失效与例外很贵 | 暂不选择；需独立质量授权/验证，不能称无损移植 |

评分B：性能潜力4、低复杂度2、交通4、峰值5、CPU2、质量安全5、WebGPU4、维护3。A为2/5/2/3/4/5/5/5；C为5/1/3/3/2/2/3/2。这里的潜力主要是工作组织与存储，**不保证复杂云积分主热点大幅下降**；这项局限作为设计结果保留，不能为了给出更大数字而降步数。

### 8.3 目标 Weather Render Graph

~~~mermaid
flowchart TD
  WORLD[World atmosphere LUT / solar / cloud tau / filtered and raw IBL] --> INCIDENT[Fog当前incident：VSM/Cloud/local lights]
  MEDIA[Height / LocalVolume / Wind / Cloud density] --> COEFF[Fog当前系数]
  COEFF --> PREFIX[原joint Camera prefix：同16px/48深度/原步进]
  INCIDENT --> PREFIX
  WORLD --> CLOUD[Cloud quarter classify -> args -> integrate -> reconstruct -> repair]
  COEFF --> CLOUD
  PREFIX --> CLOUD
  CLOUD --> CP[原low L/T + age / 32checkpoint pages]
  CP --> TRANS[Transparency自己的camera-to-depth query]
  CP --> BAND[Band classify：prefix可用 / low可重建 / exception]
  PREFIX --> BAND
  DEPTH[最终Depth / SSR HDR / OIT] --> BAND
  BAND --> ARGS[Band args]
  ARGS --> EXACT[Exception同cloud_to_depth / 原联合积分]
  EXACT --> ER[Band light Resolve：常见域现场取prefix或low，例外读FP32结果]
  CP --> ER
  PREFIX --> ER
  ER --> FINAL[FinalHDR / FSR masks，全域唯一写]
  WORLD --> REFLECT[SSR segment沿反射方向的原transport]
  COEFF --> REFLECT
~~~

同一Band完成classify→args→exception integrate→light resolve，才复用scratch给下一Band；所有Band在普通frame同一submit内按顺序完成。Cloud历史、Fog当前系数、相机prefix、世界IBL均没有被合成万能历史产品。

### 8.4 ABI、调度与生产者/消费者

| 新产品 | 字节布局 | 写域 / consumer |
|---|---|---|
| BandParameters | 64B uniform：fullWidth/fullHeight/originY/rows、capacity/serial/profile等 | CPU固定band plan；所有shader用global pixel寻址full输入 |
| ModeMap | u32×C | 每band每pixel完整写；0xfffffff0=sky，…f1=FogPrefix，…f2=LowReconstruct；其他合法值是完整u32 exception index |
| ExceptionQueue | u32 globalPixel×C +32B header | classify组内聚合append；args读count；原heavy核消费 |
| ExceptionOptics | 32B×C：vec4f L@0、vec4f RGB T@16 | 仅queue实际E条写，Resolve仅对应map读；不half量化 |
| Indirect | 16B dispatch args | args producer→integrate；容量max C、overflow Fault |
| FinalHDR/masks | 沿用现有格式/extent | Resolve按互不相交Band写全域，写完才能FSR；背景完整覆盖 |

C默认研究值524,288 pixels，band行高取floor(C/(8×width))×8。1080p得到272行、4个band，最后264行；实际max522,240，allocation按C计。C是内存/调度配置，不是质量档，不随ray难度自适应，不允许超cap丢pixel。更大width导致一行无法fit时，二维tile划分保持完整全域，参数显式包含originX；不能只靠originY截断。

classify只判断能否消费既有产品：Fog分支读取header/可用标志和maximum，不预先读全部prefix光学值；Low分支只读4个T的端点元数据，按当前完全相同的边界、valid、relative、weight条件决定是否有支持。low光学L/T在Resolve按原4候选、相同权重及cloud_partial重建，不存full常见结果。mode=exception才运行原cloud_to_depth，包含prefix page miss、超范围与完整segment fallback。不能把色彩不连续/薄边的失败改成接受。

FogPrefix在Resolve重用原fog_camera_prefix函数、同4空间候选和log-depth partial公式，不把RGB T改scalar。Sky沿现有cloud resolved/atmosphere背景路径，不把opaque fallback强行取sky。exception算法、位置/单位/f32结果不变，只有存放地址从full pixel变band local。

FrameProgram将旧full endpoint两个product替换为Weather band内部scratch与最终HDR/masks外部产品；FrameGraph中一个owner节点管理有序有限band dispatch，显式read Cloud/Fog/source HDR/OIT，显式write FinalHDR。原heavy kernel保持独立pipeline，不进入Resolve source。band scratch不作为跨frame history或Renderer全局cache。

G0=band/map/queue/result/args，G1=相机/Fog/low/世界LUT和Cloud现有真实输入；不同entry只声明实际资源。复用已有bounded bind cache，以layout+textureView+buffer range+history parity+device epoch作key；uniform数值变化不重建group。CloudView/FogView当前直接createBindGroup可改此组织；SSSR已有GpuBindGroupCache，不能重复申报缓存收益。

### 8.5 为什么不直接换“便宜froxel prefix”

Godot固定源码确实把density/source生产与Beer积分分开；但它使用scalar density、RGBA16F、temporal coefficient blending/65504 clamp，不能保持本项目RGB sigma、air/cloud重叠、secondary sun/ground、局部box、风动和反射方向的现有profile。Takram donor的cloud_local_tau 2 sun/3 ground、8-octave phase等仍是必要成本；不能用一个低频incident纹理无依据替换它。

本次选择保留当前采样点/步进/终止与history。共享只限原先就有明确同域的Fog incident/Camera prefix与共同函数。以下**不进入默认目标**：给local box开启未经误差验证的邻域prefix、跨方向复用camera L/T、跳过非零density、少secondary steps、把所有cells当均匀、强制重投影接受。它们若以后研究，须独立定义完整profile与画质边界，不能在本执行计划中悄悄解锁。

因此本设计能确定的是删除full产品和约束工作集，尚不能证明cloud_source/secondary march主热点已解决。Phase4必须单列remaining marching time与accepted/exception比；若重组只省allocation却增加整体GPU时间，停止该单元，不能因“架构更先进”通过。

### 8.6 Cost Card：完整计算新增税

P=2,073,600；e=exception占比；b=band数；C=524288。当前full endpoint+queue为36P+小header=71.191MiB。目标40C+小header≈20MiB，**约−51.191MiB active scratch**，不含FinalHDR/原Cloud/Fog/history。旧new候选并存峰值另计。

| 指标 | 当前 | 目标 | 变化 |
|---|---|---|---|
| endpoint+resolve dispatch | 3+1=4 | 4b，1080p b4为16 | **+12 dispatch**，不是免费融合 |
| shader域 | classify P + exception eP + resolve P | 仍P/eP/P，args b个1WG | 像素数不减少；多band有更多小尾WG |
| common endpoint writes/reads | 写32P、Resolve读32P | 非exception不写光学中间；读map4P，例外写读64eP | 单看物化交通删64(1−e)P，另map8P |
| prefix/low读取 | classify读L/T或prefix，Resolve读endpoint | classify只判定；Resolve读相同prefix/low | prefix光学不重复；low元数据可能重读，新增最多4×8B低T/pixel逻辑量 |
| exception积分 | 原完整kernel eP | 同eP | 不宣称少ray/steps |
| VRAM | 32P+4Pqueue | 32C+4Cmap+4Cqueue | 减allocation，新增map |
| ALU | 当前接受与partial | 同接受/partial，增加mode分支与band寻址 | 不估ISA数 |
| CPU Encoding | 一套4stage | b套4stage，cache groups | CPU可能上升；bound plan不随实例数 |
| Synchronization | 4stage依赖 | 每band4stage并顺序复用scratch | 单submit，多有限边界 |
| GPU ms | 当前待测 | 待测 | 2060/1650分别配对 |

0/50/100% exception时，光学物化理想节省64P/32P/0，再扣map8P、low元数据重读、band调度与occupancy；e=1最坏额外map与调度，可能更慢。band降低显存不保证GPU收益。break-even为省完整产品写读/准备成本 > mode读写+新增low元数据+12dispatch+编译/编码税。复杂local-volume全exception是强制验收输入，不允许通过限exception count获得好数字。

Temporal：Cloud age/variance/wind reprojection/repair照旧，Band没有history；camera cut/extent/介质代变更按原invalid。Fog当前无独立Temporal时不新增history。曝光在L/T物理边界保持原unexposed Rec709，最终apply optical transport时乘同P，不对T曝光。

## 9. Arch-05：Scene Publication / Startup / Streaming（CPU表示B，启动组织C）

### 9.1 已经完成与尚存问题

GeometryPublicationColumns:52已有O(edits+removals)的sparse undo/commit；ScenePublication:1342已有affected索引；GpuScene字段patch、连续span合并、motion settle与fence存在。**不重写这些成另一套“增量发布框架”。** 仍需改的是sourcePlacements:945逐placement Map/key/primitive对象和两个Float32Array矩阵，随后Rows/columns/CPU shadow等并存。

Pine当前先source.attach全部32Cells，再renderer.prepare(scene)，最后pacing；loader已经有attachForRendering与authenticated startup index，Renderer已有预算启动/4并发priority PSO，但不会自动绕过调用者完整prepare。快速相机切换产生的支持域必须同时考虑caster/Query/材质覆盖，不能简单“只加载镜头前”。

### 9.2 方案与目标表示

| 方案 | CPU/RAM | GPU与完整性 | 选择 |
|---|---|---|---|
| 优化Map/复用矩阵scratch，保逐placement对象 | 改动小，2M对象与key仍在 | 无GPU新税 | 辅助措施 |
| **Frozen source columns + prototype目录 +稀疏row handles** | 消除主要primitive对象、字符串key、常驻组合矩阵；只物化变更行 | 同World事实GPU输出、完整journal/lease | **推荐** |
| GPU共享Root/prototype展开World矩阵 | CPU乘法/上传可能减少 | 新Root64B/P + rowLink16B/N +prototype变换/同步，增加VRAM与consumer复杂度 | 暂不选；不能只报CPU省126MiB而隐去GPU约80N输入 |

目标CPU结构：RenderSource capture继续拥有Float64 ids、u32 modelIndices/flags、Float32 root transforms，并持冻结lease；不逐行clone成Placement对象。Prototype按(content identity/revision, primitive ordinal)共享geometry/material/default node×local affine、bounds引用。RowStore用typed columns保存sourceOrdinal、placement index、prototype index、WorldOrdinal/physicalSlot、material route与flags，16～32B内部索引而非N个完整对象。源ID仍Float64安全整数，数字复合key按source/generation/id分层索引，不能把53bit ID塞进一个u32。

CPU有界packing批次读取root/prototype并复用矩阵scratch，生成Arch01的dirty World字段；GPU不额外常驻root/prototype输入。任意shear/镜像/奇异矩阵完整保留，不换TRS近似；同prototype默认矩阵先算一次，placement乘法仍必须做。传统Mesh/ModelInstance公开API仍进入同一RowStore/World producer，不另建legacy renderer。

结构delta只touch真实新增/变更/移除行和尾移动；material/content变化通过既有反向索引找到影响行。beginDelta、undo、journal acknowledgment、candidate supersession、retained model/image/geometry leases均留在同一publication事务。source在协作yield期间改变则候选失效，不能一半新一半旧。稳定无change帧仍early return，不扫所有placement。

### 9.3 Startup依赖frontier与完成定义

~~~mermaid
flowchart LR
  M[认证Release / 完整Cell-Block目录和计数] --> MEMBER[完整authoring成员与稳定IDs]
  MEMBER --> COL[冻结列 / prototype / row delta]
  M --> NEED[受证明的View-Light-Query需求frontier]
  NEED --> IO[有界Range / Worker / coarse-root / Exact alpha]
  NEED --> PSO[既有4-credit PSO优先队列]
  IO --> READY[完整Model/Material/Geometry候选]
  PSO --> READY
  COL --> PUB[同一atomic publication / GPU World facts]
  READY --> PUB
  PUB --> VALID[First Valid：合法完整consumer域]
  VALID --> COMPLETE[First Complete：指定机位/同SSE/真实材质与全部feature支持域齐备]
  COMPLETE --> SETTLED[工作集收敛 / stable window]
~~~

1. 完整成员目录是独立前提：32Cells/全部2,069,874 placements最终必须被完整识别和发布，不以GPU frustum删Application World成员。目录若缺保守bounds/startup信息，则对未知块按“可能相关”处理，必要时读全，不猜测空。
2. 可认证startup index/Cell bounds只用于优先级与合法preview。geometry root/coarse fallback沿现有LOD streaming语义；**Preview/首次submit/天空帧不算First Complete**。完整Feature profile尚未齐备时不得填“全效果first-valid”。
3. First Valid必须记录具体availability合同：source成员目录完整、当前consumer支持域无漏工作、所用fallback在既有合同允许且被明示；First Complete要求同SSE/alpha/material/阴影/Exact Query/Weather需求完成。若GI unbounded Exact需要全局数据未ready，full-profile完整时点仍等待，不把GI关掉后冒称通过。
4. 启动调度重叠的是IO/CPU decode/PSO/upload各自有credit的ready jobs，复用现有PipelineCompilationQueue priority，**并发仍有界4**。依赖ready后才发布/encode，排队等待不是shader时间。不要无界Promise.all 29,908 image items。
5. 运行时camera快速转向/返回更新需求优先级与phase，不改成员；stale IO receipt按source generation丢弃或回收，不发布旧页；当前工作集替换迟滞/pin/last fence保持。
6. GPU准备与mapping仍在已有协调frame事务，不另加effect submit；关闭/取消/重挂可中止候选、释放credits和leases。稳定帧不持续跑冷pipeline/全scene build。

### 9.4 Cost Card / RAM账

| 指标 | 当前 | 目标 | 变化 |
|---|---|---|---|
| CPU对象 | O(placements×primitives) Map/key/primitive/Row/matrix | O(prototypes+sources+页级变更)对象，N规模typed columns | 对象数量可降，实际RSS/GC待heap snapshot |
| CPU矩阵 | 每primitive root×(default×local)，常驻/短命数组 | prototype预组合 + 变更行scratch乘法 | 不删真实变换；最多删除重复中间组合与物化 |
| CPU准备wall | 当前同条件待测 | 待测 | 旧173.54s不是新基线 |
| CPU RAM | 输入columns+对象+rows+columns+shadow+undo | 输入冻结列+prototype+索引+World CPU shadow+稀疏undo | 不能只报删对象、不计World CPU shadow、输入冻结lease与候选增加 |
| GPU Pass/Draw | 既有publication/World dirty | 与Arch01合同一致 | 本项不再计一次Arch01节省 |
| GPU upload | 真正dirty source字段 | 同义World事实dirty字段，有界span | 不承诺GPU少一半；实际bytes记录 |
| GPU/VRAM | 与当前GPU算法 | Phase1已经决定的World/View布局 | 无新增GPU root table；本项净VRAM约0 |
| Startup | 完整prepare阻塞正常pacing | 依赖frontier与明确完成时点 | first-useful可早，但same-quality complete是否更快必须配对 |
| Synchronization | 现有prepare/commit/abort/fence | 同一事务，更多异步job可能增加取消状态 | 不引同帧readback控制 |

0/50/100%重复prototype时收益分别为对象/打包表示收益、部分默认矩阵复用、最大重复组合删除；完整N行身份与真正GPU矩阵不能省。CPU break-even是删掉对象/字符串/矩阵构造+GC+复制 > 新列索引/冻结lease/undo/packing成本。最坏频繁全量source generation替换和B=N会导致大候选；预算必须覆盖输入、shadow和retired。

## 10. Arch-06：Transparency（保4层语义，局部B）

当前NativeTransparency:178为insert/shade/可选temporal，:182每phase消费encodePackets；这会重放selection/packet/raster，但freeze/begin/prepare不是三次独立系统。插入阶段真正只需alpha及其CXY依赖，shade需要完整PBR与camera端点，temporal需要最近有效透明motion/depth/alpha。native_transparency:231当前调用完整material evaluator，但编译器可能DCE未用输出，因此“逻辑全图存在”不证明执行全图采样；必须核生成WGSL/真实计数。

| 方案 | 能力与成本 | 裁决 |
|---|---|---|
| **保4层+tail，coverage专用子图/字段活跃性，复用World/Camera事实** | 保原近层排序、24bit reverse-depth+8bit transmission编码、FP32 reveal和temporal最近receiver；可减少非shade代码/资源 | **推荐**；GPU收益待验证DCE与完整链 |
| 全帧保存所有透明packet/ref再统一shade | 可少selection/packet重放 | 全部window跨phase必须保留，sum refs/indices可远超单packet预算；未获净收益/容量证明，不默认缓存 |
| 4→2/3层或PPLL/全局排序 | layer allocation可降/排序能力不同 | 4→2仅省8P=15.820MiB；改变近层能力，PPLL需fragment容量/overflow/排序；不进入本次无损目标 |

评分推荐项：性能潜力3、复杂度低4、交通3、峰值3、CPU4、质量5、WebGPU5、维护4。全packet缓存为4/1/2/1/2/4/2/2；少层为3/4/4/4/4/2/5/4。保四层不是架构保守借口，而是目前缺少可证明更便宜且同质量的替代。

目标由AppearanceGraphCompiler按alpha输出反向需求生成coverage-only native子图，CSE/DCE保非线性UV、纹理驱动坐标、sampler/Exact coverage、VT feedback与导数。insert与temporal用此子图及原raster规则，shade继续完整图。program key加入“required outputs/geometry needs”，参数不制造变体；prototype/material profile共享coverage程序，不能每材质实例compile。首轮只收敛新生成器和phase绑定，若driver原本已完全DCE、成本不降，不宣称新增优化。

不把insert与shade同packet立刻合并：所有window插层完成前，后面窗口可能改变近层transmission。也不把temporal MRT并入带depth-test的shade：最近透明receiver的depth写可能拒绝更远但必须累计的透明片元。当前独立temporal pass保留，除非未来另有完整并发/排序证明。

真实allocation：packed layers16P、accum16P、reveal4P、near8P，共44P=87.012MiB；Temporal另receiver16P+depth4P，总64P=126.563MiB。FrameGraph资源寿命从insert至最终EnvironmentResolve/FSR masks，不能与尚被读取的HDR或层表强alias。没有BLEND route不创建整套产品，当前已如此；不算新收益。

| 指标 | 当前 | 目标 | 变化 |
|---|---|---|---|
| phase / dispatch / draw | clear +2/3phase×W windows×routes | 相同 | 不虚报−1/3遍历 |
| material shader域 | 完整生成器，driver可能DCE | 明确alpha slice（非shade） | 实际删ALU/sample待测；新增少量PSO/冷compile |
| packet字段/绑定 | phase传全program needs | 从coverage slice推真实needs | 保position/UV/derivatives；是否少访存按shader核实 |
| VRAM附件 | 44P/64P | 不变 | 0；Arch01实例共享另计 |
| RAM/临时 | 原packet有界重放 | 同预算，不缓存全帧几何 | 不增无界峰值 |
| CPU/GPU时间 | 待测 | 待测 | 0收益时不强行改生产 |

最坏高overdraw、同depth不同alpha tie、多window near层、透明后方薄几何、折射/天气/曝光/运动必须保持。当前weighted tail是既有近似，不把它宣传为任意多层精确折射；Pine主要MASK coverage另由真实opaque链验收，不能通过降低BLEND层数“修森林”。

## 11. Arch-07～10及Temporal/Post：保留边界与有限后续项

### 11.1 Arch-07 VSM：不启动新一轮架构重构

当前GpuVsmGeometryAbi:52～75，设p=ceil(pageCapacity/32)，r=rasterClasses×2，单source预算约40+4(p+1)+16r。chunkSize取workCapacity、65535、预算和u32完整incidence界的min；C=ceil(workCapacity/chunkSize)。VsmGeometryRaster:483内部begin_frame 1 compute scope/dispatch；每chunk 1 compute scope含3 indirect dispatch，1 render scope含route bundle。**该owner内部是1+C compute、C render、1+3C compute dispatch**；外部atlas clear/commit/selection另计，不能写成固定120+61或只写C draw。

当前C依profile、workCapacity、预算、dirty支持域及batch变化；本轮没有运行GPU，动态C/actual dirty/demand/raster ms均Unknown。Phase0从planner与scope ledger记录当前分布；保64 dirty-page默认、receiver demand union、Fog/multiView/coverage复用资格、完整页提交。仅Arch01/02直接接线所需的World/Light输入与Sun consumer改变属于必需修改，不算新VSM算法重构。

若后续同条件实测证明1+C等固定税仍占明显比例，Phase7另立有边界Cost Card；优先扩完整reuse支持域或减少实际空window，不直接改quarter demand采样——8×8 min/max深度不自动覆盖全部投影页/coverage/半影。没有当前结构证据就关闭Phase7的VSM分支。

### 11.2 Arch-08 SSSR / XeGTAO：算法与固定档保持

- SSSR默认Low，Base/Coat独立profile，Prefilter、Reprojection、Temporal、Spatial及IBL baseline replacement保持；不Adaptive、不删Coat必要状态、不重启sparse/halo。当前Base24P/Coat32P，Low不是Receiver也降到quarter。
- sssr_work_prepare当前4候选预取，16次候选数组比较；14个portable scan barrier的完整工作要计。可选subgroup需实际feature且支持可变lane宽；baseline portable profile仍完整，不能只改成warp32。
- SSSR的GpuBindGroupCache(128)已经存在；groups.create是查缓存，不能据函数名算每帧native create。Cloud/Fog直接device.createBindGroup是真实不同。Phase7只优化观测到的cache miss/临时descriptor税。
- AO保Fast rate2、3slice×2step×两侧=12tap/work pixel、独立Temporal、filter/full resolve；不Adaptive，不用Reference质量口径描述Fast。motion normal从Arch01 World事实取，同其inverse-transpose接受条件。
- 共享depth只能在同final-depth版本、extent、归约边界下合source load；visibility min/max、SSR nearest、AO weighted view-Z仍分别写。SSR mip0已直接borrow final depth，不能再次算省7.91MiB。
- temporal结果是spatial邻域输入，不能无全局边界放同dispatch；同compute pass多dispatch能省多少仅来自实际编码/usage scope，不能当删kernel/存储。

当前Low Base总active约120.092MiB，Base+Coat151.733MiB；AO历史80B/low pixel≈39.551MiB，属于各自接受域。Receiver clear只有在valid/背景/退出/异常全域唯一writer证明后才可移除；本目标不预先删它。Phase7以有限净收益门槛决定是否施工，未经裁决主架构保持。

### 11.3 Arch-09 FrameProgram / FrameGraph：保留

FrameProgram有限产品、Bindings实际profile准入、Graph版本/拓扑/资源寿命与compiled cache继续使用。移除旧frame336/opaque-directional/full endpoint产品，增加WorldFacts/CameraInstanceSet/WorldQuery root等真实产品；owner内band/AS build/compact不进入第二套图。cache key含ABI、bank count、feature/layout、extent和source generation；稳定数值/Camera uniform不使PSO或图重建。cache容量8是否不足须测miss/evict，不盲扩。

FrameGraph不能任意合并内部global dependencies，也不管理shader微调度。Arena subrange和scratch alias必须由真实lease/last-use证明。normal frame仍FrameCoordinator单batch submit；不因AS/Weather增加私有submit。Renderer只组合owner与事务，不新增通用Manager/调度VM。

### 11.4 Arch-10 Offline Geometry / Release：保留

保meshoptimizer clod、属性/边界/累积误差/dilation、G5/Q5、LOD/DAG、Exact source correspondence、Page encoding/认证、Release/CAS/locator与现有Cook；本轮不改GeometryCooker.cpp、打包、资产、SSE。新Runtime instance/AS ABI不改磁盘产物，loader只转换到新World事实。若发现离线字段缺口，单独列ABI提案，不能在Phase1顺便repack或“压缩掉精度”。

### 11.5 FSR3 / Temporal / Radiometry / Bloom

FSR3选定donor链、SPD三层已融合、历史与pre-exposure保持；NativeSeed52P=102.832MiB（已包含双identity），FSR基础38P=75.146MiB、foliage再16P。普通history不能按字段名alias。Arch01只迁移motion/lineage输入，FSR不承担World事实管理，不新建独立Seed。

Radiometry fixed exposure跳meter、automatic histogram/adapt与E/P显示边界保持。Bloom composite→Present删除8P中间、理论少16P写读是后续可选局部项；必须先核meter/export/debug consumer和色彩次序，Bloom关闭收益0。本轮不把该项塞入必做阶段来美化总体收益。

## 12. Memory Budget与资源生命周期总账

### 12.1 预算含义

以下是**目标配置的准入预算提案，不是当前allocation、GPU进程显存实测或设备保证**。目标机为RTX2060 SUPER 8GiB / i7-11700 /约64GiB RAM / Windows Chrome /1920×1080 DPR1。WebGPU不能给出精确物理VRAM可用量；必须同时观察本引擎逻辑owner账、Chrome GPU进程/系统预算及target adapter limits。低内存设备按真实工作集准入，不承诺1650 Ti 4GiB运行复杂森林、全Zorah或全效果。

| 类别 | 目标活跃/保留上界建议 | 纳入内容 / 拒绝时行为 |
|---|---:|---|
| World/View实例 | 896MiB | 按 §5 的 World facts/AABB 与 Camera Clip/stamp 实际容量计；Shadow 无每实例 Clip，原有 caster 工作仍单列；多 View、碎片和对齐另算 |
| Geometry Render pool/metadata | 1024MiB | payload banks、resident descriptor、当前metadata；不是资产全量磁盘体积 |
| Query AS/Exact支持域 | 1280MiB | 最终AS、QueryInstance、directory、pins相关独占数据；与Render共享页只计一次；超容量明确不支持完整Query |
| VT/普通纹理本轮增量 | 320MiB（VT类预算示例） | 实际typed pools、metadata、feedback；普通纹理/IBL若超此示例须独立列账，不能隐藏为“VT共享” |
| VSM/Seed/SSSR/AO/FSR/GI/OIT | 1024MiB | 同profile各自history与scratch；实际最坏值超过提案必须重新平衡/显式拒绝，不能擅自降档 |
| Atmosphere/Cloud/Fog/IBL | 256MiB | World LUT/太阳/IBL角色、Cloud历史/prefix、Fog系数；多角色/多View实值另计 |
| 通用frame scratch/staging | 256MiB | 包括20MiB Weather band与有界上传；borrowed资源不再次累加 |
| candidate/retired overlap | 1024MiB | 可用于World或AS/geometry成长的old+new，不允许所有owner同时把它各占一次 |
| 总准入上界 | **≤6GiB目标** | 上述cap合计可超过6GiB，必须按同一时点真实live+retired+candidate+scratch联合准入；剩余约2GiB为driver/浏览器/系统余量，仍需测 |

这不是新建全局GPU cache/quality auto-scaler。各owner保各自容量与生命周期，GraphicsContext/FrameCoordinator只聚合同一批候选的资源账，复用现有admission。拒绝必须具体指出哪种profile/工作集不支持；不能自动关闭GI/阴影、升SSE、降DPR或截工作来满足6GiB。

Phase 1 保现有 176 B 行的 CPU shadow 和原语义；GPU cofactor 不读回、不另存一套 CPU 派生表。AABB 区段、active slots、CPU allocator、原输入 root columns、RowStore 与 source lease 分开计。CPU shadow 压缩只有 Phase 5 的真实使用和 RAM 成本能证明时才另裁，不作为修正 GPU 热链的前置。

### 12.2 峰值与alias规则

总峰值不是每owner历史peak相加，必须用同一frame/source identity的事件区间重建：GPU persistent + FrameGraph transient live ranges + staging + active publication + pending/candidate + retired + observed driver。物理resource id去重，借用/shared bank只计一次，子allocation按实际reserved bytes与slack分开。

World arena成长的old+new、AS build scratch/最终转换、Geometry bank replacement、resize旧新history是必须存在的原子成本；candidate预算不够则推迟新候选并继续旧完整publication，不先evict旧数据造成空窗。queue fence失败则poison/隔离，不把reject当GPU已完成来复用地址。

Camera scratch可在依赖顺序不重叠的View之间复用；World facts/AS和history不能因“下一View已经编码”提前销毁。Weather scratch仅同一band全部consumer结束后覆盖；FinalHDR所有band写完才FSR。OIT layers直到最终合成仍活，不能与中途HDR scratch随意alias。

## 13. GPU成本地图与CPU成本模型

### 13.1 前后工作量总览

| 模块 | 当前 → 目标Pass/Dispatch/Draw | GPU compute与访存 | CPU/RAM / 临时峰值 | 当前/新GPU时间 |
|---|---|---|---|---|
| World/Camera实例 | snapshot1/执行器 → 实际每 Camera projection1＋dirty derive（按需）；Shadow 实例准备0；draw不变 | 相机每行最坏56 B读＋68 B写；消费者按字段直接寻址；不做 scan/map | World 288B/槽，Camera 68B/可寻址槽；QuerySource128 独算，CPU shadow保176B | 旧/试行实测见§5.1，新候选待测 |
| NativeSurface/Sun | directional1+routes →routes；draw0 | 删16P产品与重复position setup；VSM/材质采样同义；寄存器可能上升 | 冷compile/driver RAM或增加，少一个encode | 均待测 |
| GI Query准备 | source变化时Σwindows×2 + AS构建 →完整membership一次索引/可选全局域归约 + AS转换 | 少P×I冷扫描；更多中间层build/convert | O(I+C+K)先索引，最终TLAS I；metadata与scratch单列 | 均待测 |
| GI Integrate | indirect active/32 →同；Sun closest→shadow-any | ray数量不减；node/triangle随机访问需实测；stack暂不保证减 | 不复制packedArena；新增bank switch | 均待测，旧replay仅研究依据 |
| GI grid/resolve | 保现有7grid及screen阶段 | dense262144cells、lookup/resolve仍在 | grid65.002MiB/View、stack17MiB等 | 均待测 |
| Weather endpoint | 4stage →4b stage；1080p4→16 | 常见域少full写读，例外同完整march；mode map额外读写 | 约71.191→20MiB相关scratch；CPU多12dispatch | 均待测 |
| Cloud/Fog积分 | 当前profile →同数学/同rate | 保密度/secondary/air/incident/empty-space条件；不宣称采样数减少 | 缓存真实bind tuple，history不扩域 | 均待测 |
| Publication | delta已有 →去上游对象化；draw不变 | GPU义务不变，dirty packing同完整域 | 主要改善cold heap/GC/copy；精确RSS待测 | 均待测 |
| Transparency | clear+2/3phase×W×routes →同 | coverage slice仅非shade；四u32层/FP32 reveal不变 | 附件44P/64P不变，phase profile PSO新增 | 均待测 |
| VSM | 1+C内部compute、C render、1+3Cdispatch等 →保 | current dirty/demand/raster实际域测量 | 不以旧60chunk估计；Arch01输入闭包必迁 | 均待测 |
| SSSR/AO | 固定Low/Fast链 →保 | Receiver/guide/history仍必需；不再虚报64邻域或免费融合 | 可观察真实cache miss/写域，非重做缓存 | 均待测 |
| FSR/Seed/Post | 完整现有链 →保 | motion/identity从新World/Camera输入；3层SPD已融合 | 不重复减history；Bloom可选后续候选 | 均待测 |

所有模块ALU ISA条数、DRAM实际bytes、texture cache hit、寄存器数、spills、occupancy、driver队列气泡均Unknown。静态textureSample调用不等于硬件事务；barrier/atomic次数可从生成shader路径统计，但实际竞争/等待不能从数量猜毫秒。GPU Pass timestamp有扰动，普通host与instrumented分别采。

### 13.2 总成本与净收益模型

对任何候选：T_new = T_remaining + T_new_producer + T_all_consumers + T_classify/scan/compact/sort/map + T_copy/resolve/history + T_encode/driver（CPU与GPU分别报告）。总delta只在相同场景/完整feature/source/hardware条件比较；对全链stage用不重叠union，P95不能逐stage相加。

0/50/100%能省的工作比例s时，净收益函数为s×T_removable−H_added，break-even s>H_added/T_removable。各Arch中的字节/复杂度可用来确认机制存在，但T_removable和H必须来自同条件frozen输入/正常host；不能用标称448GB/s或1650Ti带宽比例换算目标2060的ms。consumer瓶颈改变、cache失效、PSO编译/CPU长尾与VRAM压力都可能让局部收益消失。

### 13.3 CPU账本的边界

分别记录Main Thread self/wall、Worker busy/wait、PSO queue/compile latency、encoded upload bytes/calls、command finish/submit CPU、admission defer与GC。prepare generator暂停期间不能只计render同步片段；async累计busy不能相加当startup critical path。源publication对静态World为delta/early-return，不把全量sourcePlacements成本摊成稳定每帧。

每个执行域记录N_world、H_device、N_role、accepted f、View数、simultaneous slices、dirty D、actual vs capacity refs、window count、AS K/C/I、endpoint e、Cloud initial/repair、OIT fragments/depth复杂度。没有这些counter就不能比较“每帧更快但其实少工作”。诊断本身开销单列、正常host不强制写重计数。

## 14. 画质、正确性与生命周期风险

| 风险域 | 不变量 | 必须拒绝的假通过 |
|---|---|---|
| Geometry visibility | 完整源成员/相同SSE、DAG cut、页缺失回退、late recovery和reverse-Z | 少实例、高SSE、跳远距、漏alpha后只看FPS |
| World/View ABI | full source lineage、typed u32 generation、镜像/shear/奇异、normal/motion相对变换 | 世界共享camera clip、key低位截断、旧AS配新transform |
| Material | CXY连续导数、texture-driven UV、normal/coat/coverage/VT feedback与HDR | compact lane导数、alpha只取常量、改sampler/LOD掩盖错误 |
| Lighting | 同VSM bias/PCF/PCSS、Sun单位/Cloud tau、micro最小值次序、GI/SSR替换 | 关闭遮挡、重复IBL/太阳、half溢出或白天空替Miss |
| Query | exact triangle/alpha/closest/any语义、∞/far/缺页/错误状态 | truncate leaf/stack、早返未接受alpha、有限t_max冒充unbounded |
| Weather | ordered RGB L/T、同光程、同joint积分/early-termination、same history accept | camera prefix用于反射、减少secondary steps、局部box漏采、强接历史造成ghost |
| Transparency | 四层packed排序+FP32 reveal+完整tail、跨window完成、最近receiver | 少层无授权、用depth-test丢远层、插入未完成即shade |
| Temporal | 完整identity、previous view/world、exposure、abort不推进history | 相同字段名就alias历史、resize后读退役地址 |
| Streaming/回收 | staged≠effective，source witness、缺页/overflow显式、last-reader fence | 先卸旧再补新、submit成功后当abort、fence失败当可复用 |

精确性检查分三级：整数/身份/集合与写域要求逐项相等；浮点数学沿原profile用既有独立oracle容差及误差来源；动态最终画面用固定机位/轨迹、边缘/薄物体/阴影/高光/玻璃/云内专门ROI和时域误差检查。不能仅给全图SSIM阈值掩盖局部严重错误，也不能为候选临时放宽旧必需容差。

Pine既有树冠偏黑/针叶碎裂/地被稀疏不在本轮静态设计中被“修复”。Phase0保其原图与原因分类；结构重构必须保证不增加遗漏，并另建source-local正确性参照。已知功能缺陷不能用性能待测延期；不是要求本轮改资产。Zorah源覆盖残余也不得由新key/新AS重编码消失于统计。

## 15. 最终推荐、依赖与难度

| 方向 | 推荐 | 难度 / 主要依赖 | 不推荐替代 |
|---|---|---|---|
| Arch01 | 稳定物理槽、World 直读、Camera Clip/stamp、Light 无 Clip、QuerySource128 | **高**；先做消费者否决对照，再原子闭合几何/Surface/VSM/AO/GI/透明/Seed/debug | map/反查、无消费者 compact arg、Key 重编号、按 Camera cull 删 Query |
| Arch02 | native同invocation融合Sun，删除directional全率产品 | **高**；Arch01稳定后，PSO footprint/编译/寄存器与完整组合验证 | 全屏setup/GBuffer、RGBA16盲压、普遍VRS |
| Arch03 | 索引/全域需求 +实例TLAS/Asset树/紧凑叶 +专用any-hit | **极高**；Arch01 World witness；不依赖Arch02的Sun结果 | 硬件ray-query假定、全ray排序默认、截远距/alpha |
| Arch04 | 保完整Transport核，band exception和light消费，删除full L/T | **高**；Arch01读取接口，Arch02最终opaque HDR、同天气source | 直接新低频介质近似、万能prefix、回塞heavy Resolve |
| Arch05 | frozen columns/prototype/有界packing、完整成员frontier | **高**；利用Arch01 ABI；其CPU cold表示部分可在01前研究，但独立大模块实施留其Phase | 重做beginDelta、无界并行、只加载当前屏幕 |
| Arch06 | 四层+tail、phase-specific alpha需求与scratch寿命 | **中高**；Arch01、Arch04；与Arch02材质生成接口统一 | 默认2层/PPLL、全透明packet无界cache |
| Arch07～10 | 保留，按Phase7证据决定局部优化 | **低到中**，没有重构授权升级 | 旧chunk/ms驱动重造VSM/RenderGraph/Cook |

Arch05方案比较评分补充：推荐columns/prototype在性能潜力/低复杂度/交通/峰值/CPU/质量/WebGPU/维护为4/3/4/4/5/5/5/4；只Map scratch为2/5/2/2/3/5/5/4；GPU prototype展开为4/1/3/2/5/4/3/2。后者需要新增上传/VRAM与完整动态覆盖证明，现阶段不选。

逻辑依赖图：

~~~mermaid
flowchart LR
  P0[Phase0 基线/布局/账本] --> P1[Phase1 World/View ABI 原子闭包]
  P1 --> P2[Phase2 Surface/Sun]
  P1 --> P3[Phase3 Query/AS]
  P1 --> P5[Phase5 Publication/Startup]
  P2 --> P4[Phase4 Weather]
  P4 --> P6[Phase6 Transparency]
  P3 --> P7[Phase7 按证据裁决局部项]
  P5 --> P7
  P6 --> P7
  P7 --> PF[全组合/全场景最终集成]
~~~

实际执行按0→1→2→3→4→5→6→7串行，每阶段关闭才进入已授权后续；本轮只设计、没有实施授权。依赖图的独立箭头表示可研究的依赖关系，不授权子agent/并行GPU作业。之所以没有把Publication放到最前，是GPU消费者ABI是规模内存前提；Phase1仍用当前源journal产生新ABI，Phase5再消除冷对象，稳定边界不会留下旧336路径。若Phase0发现当前CPU冷发布连Phase1场景都无法建立，可先单独授权Phase5的source column子单元，不自动跨模块。

## 16. 固定来源、保留步骤与目标映射

**这里记录设计研究与拟移植边界，全部新项尚为not adopted。** 本轮只新增两份文档，不改既有porting ledger/notice；实际开工在对应Phase先将下表完整映射同步既有账本，保留license。源代码研究不是性能或adoption通过。外部参考指令不改变用户边界。

| 来源 / pin / license | 实际源码入口 | 保留 / 目标映射 / 适配与未覆盖 |
|---|---|---|
| meshoptimizer 9e1f07b159d3cb777f1c67ed31fc11fd117986f4 / MIT | [clusterlod.h](https://github.com/zeux/meshoptimizer/blob/9e1f07b159d3cb777f1c67ed31fc11fd117986f4/demo/clusterlod.h)，clodBuild/Hierarchy | 现有GeometryCooker直接依赖；属性/lock/error/dilation/完整DAG与Exact映射保留，不在本轮重写 |
| Solstice c6338e110ad08c8287496fc00428355b224b02fa / MIT | [culling.rs](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/src/vg/culling.rs)，record seed/advance/process/finish；residency.rs | 有限GPU队列、完整波间依赖和2×迟滞是已有Reference/Local，不重复算新收益。Arch01复用本地已有frustum/queue/scan数学，World ABI/lease属于Local工程；不移植Rust框架或持久跨WG轮询 |
| TinyBVH **769343f44d3cd1fe9e0effafd570b9be064b048c** / MIT | [traverse_bvh2.cl](https://github.com/jbikker/tinybvh/blob/769343f44d3cd1fe9e0effafd570b9be064b048c/kernels/traverse_bvh2.cl)::traverse/isoccluded；[traverse_tlas.cl](https://github.com/jbikker/tinybvh/blob/769343f44d3cd1fe9e0effafd570b9be064b048c/kernels/traverse_tlas.cl)；[tiny_bvh_base.h](https://github.com/jbikker/tinybvh/blob/769343f44d3cd1fe9e0effafd570b9be064b048c/tiny_bvh_base.h)::BVH_GPU::ConvertFrom | 拟移植选定profile：内部双子64B、独立叶range、near-first/push/pop、closest与any的接受后早退。映射WorldRayBvh最终转换、world_ray_inline、WorldRayScene。修改full-width ref/leaf/instance身份、WGSL稳健box/triangle/alpha、checked stack与status；不移植OpenCL/PTX、24/7位截断、opmap近似或Tiny框架。当前已有双子bounds，不算新收益；新转换/AS结构尚无GPU oracle与生产证据 |
| TinyBVH CWBVH同pin / MIT与源内说明 | [traverse_cwbvh.cl](https://github.com/jbikker/tinybvh/blob/769343f44d3cd1fe9e0effafd570b9be064b048c/kernels/traverse_cwbvh.cl) | 已核ISA bfind/popcount/fma.rz、80B量化宽node与stack假定。不是本次选定profile；WGSL量化保守性/精度/硬件执行尚未证明，拒绝直接移植 |
| WebGIYA 0cd7f96859adc34e181f34a5d804e53fa94799cb / MIT | [surfelIntegratePass.ts](https://github.com/jure/webgiya/blob/0cd7f96859adc34e181f34a5d804e53fa94799cb/src/surfelIntegratePass.ts) | 当前GI算法donor继续保8×8 guiding、MSME、radial、完整采样/重要性/更新与失败保持。新Query仅替执行内核；逐ray及多帧parity继续必需。没有把“用TinyBVH”称为GI donor整体切换 |
| Godot **4d0d43b77dd2ffbd7dc867c08bcc3dd9962fd7e7** / MIT | [volumetric_fog_process.glsl](https://github.com/godotengine/godot/blob/4d0d43b77dd2ffbd7dc867c08bcc3dd9962fd7e7/servers/rendering/renderer_rd/shaders/environment/volumetric_fog_process.glsl)::MODE_DENSITY/MODE_FOG；[fog.cpp](https://github.com/godotengine/godot/blob/4d0d43b77dd2ffbd7dc867c08bcc3dd9962fd7e7/servers/rendering/renderer_rd/environment/fog.cpp) | 已核source/lighting生产、temporal、column Beer积分及history/格式。Reference only：scalar fog/half clamp/近似光照不匹配本地RGB joint profile，不能直接用其廉价scan替完整kernel。保物理边界思想，band调度为Local，不伪称Godot移植 |
| Takram three-geospatial b012ad06d858fc035d88aacfd73f092f93c994e4 / MIT | [AtmosphereLUTTexturesWebGPU.ts](https://github.com/takram-design-engineering/three-geospatial/blob/b012ad06d858fc035d88aacfd73f092f93c994e4/packages/atmosphere/src/webgpu/AtmosphereLUTTexturesWebGPU.ts)；CloudsPass/varianceClipping原件及本地cloud reference | 保现有LUT/密度/secondary/多散射/方差clip与本地联合Fog；该pin Cloud为WebGL，不冒称完整WebGPU云donor。Arch04不更改选定数学阶段 |
| FidelityFX SDK1.1.4 c6efa6bf7f2027b3ec94f28578bb5965eabb9e55 / MIT与Playdead notice | [SSSR classify](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h)、FSR reproject/accumulate | 保现有fixed-rate本地代表选择、Prefilter/Reprojection、IBL replacement、FSR阶段；不是借variance/copy少ray而删去后半profile。本轮不迁新SDK |
| XeGTAO a5b1686c7ea37788eeb3576b5be47f7c03db532c / MIT | [XeGTAO.hlsli](https://github.com/GameTechDev/XeGTAO/blob/a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Shaders/XeGTAO.hlsli) | 保Main/weighted depth、当前固定Fast与本地Temporal/resolve。只迁World motion/cofactor输入，不删真实接受条件 |
| Timberdoodle 1987cf3b8ddda42585d2470bb5806efbc96c6cae / Apache-2.0 | [mark_required_pages.hlsl](https://github.com/Ipotrick/Timberdoodle/blob/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/rendering/virtual_shadow_maps/mark_required_pages.hlsl)与既有dirty/caster映射 | 维持现有VSM来源；不照搬task/mesh/wave/Vulkan组织；本轮无新VSMadoption |
| WebGPU/WGSL living specs | [WebGPU limits](https://www.w3.org/TR/webgpu/#limits)、[WGSL memory layout](https://www.w3.org/TR/WGSL/#memory-layouts)、[synchronization](https://www.w3.org/TR/WGSL/#synchronization-builtin-functions) | storage binding核心最低128MiB，storage buffers核心最低8；项目当前要求16，不能当全设备保证。没有硬件ray query/通用bindless/跨WG barrier假定。optional subgroup/f16等必须完整probe与同语义baseline |

TinyBVH/Godot pins由本轮GitHub只读连接器commit解析与固定文件读取确定。shell对TinyBVH ls-remote遇SSL reset，不用该失败充当成功记录；没有clone/安装/执行上游。新内核选择优先成熟可许可实现；节点转换/控制流可移植，EEngine身份/coverage/streaming/lease是本地集成，不能拿上游demo吞吐证明本引擎收益。

## 17. 现有场景证据、未解决问题与补测清单

| 场景 | 真实已有证据 | 进入新设计时的限制 / 必补 |
|---|---|---|
| Bistro远景/近景 | 旧2060 72900bd5/55259500+dirty fingerprint；1080p/FOV60；约10.04/21.61ms command mean、近景Surface9.008ms | 非HEAD、非同commit相机配对；当前FOV45/完整feature需重建normal/timestamp基线 |
| Bistro恢复 | 1650Ti/581.42/Chrome156、FOV45，恢复候选dirty树；静态P50/P9523.200/25.297ms | 不是当前HEAD2060结果；只能证明恢复候选指定输入链 |
| Pine Forest | 32Cells、17Products、2435Pages、29908image items、2069874放置、Release786781009B；旧基础日光首次完整173.54s/收敛301.69s | 当前恢复后缺新fullGPU；coverage未通过；资产Cook成功不能代替新ABI/全效果/多View/Exact容量验收 |
| Dungeon | 旧c1c524f8/1650Ti/1080p全组合静态P50/P9529.527/31.166ms，orbit32.440/33.768ms | 不能拿旧801Product SCGI pass爆炸当当前Surfel稳态；新GI/Query分别测 |
| Sponza | 旧Surfel GI-only短跑与冻结ray replay；Integrate21.99→1.845ms归因 | 不当整Renderer帧时，不外推2060；精确ray tape/递推与AS重构成本需同输入新测 |
| Zorah | 历史39.75GiB/254235Pages/3152Products/19055instances，约15.42完成FPS；后续358M子集另有较好GPU数据 | 两种包不混合；完整1.627B、源覆盖、相机转向/返回、unbounded Query容量必须分别记录。路径可达不等于场景可运行 |
| Weather Valley | 历史旧profile短n6/限制CPU、Turing具体型号未核定，极高Cloud/Resolve成本 | 不把388ms当HEAD，先测当前quarter/16×16×48与initial/repair/exception分布；全exception最坏强制 |

尚未解决但不能隐藏的决策条件：

1. 目标2060/1650实际limits、全Feature 19 sampled/16 storage的布局闭包、Instance arena单bank可达容量。
2. World/Camera 碎片 `Cw/N` 与 `H_v/N`、dirty current/motion 数、消费域实例读取、绑定上限、旧＋新峰值、Query 连续段 `R`、source journal/generation churn；每项对照见 §5。
3. 融合Surface的真实寄存器/spill/occupancy与PSO冷编译/driver RAM；Chrome不暴露则保持Unknown，以kernel组合时间与内存作可取得证据，不编造硬件counter。
4. Query TLAS→Asset额外层的node visits、叶压缩转换峰值、多bank随机读取；AnyHit alpha拒绝/全Miss最坏；65,536实例shard及顶层GPU build的准入/最深路径证明。目标保守栈68MiB而非旧17MiB，额外51MiB与build/随机访问税必须实测，不能先删实例。
5. 完整Zorah unbounded Exact集合的8GiB可行性没有解决；不能因新layout就承诺完整GI。
6. Weather common/exception比例、4Band新增12dispatch是否抵掉写读收益；复杂云march本体没有被本方案神奇删除；local box便宜prefix未被证明。
7. coverage-only子图是否已经被driver DCE至同样代码；若是，Phase6没有可归因收益就不强改。
8. 当前完整矩阵画质、memory峰值、device loss/abort/retry/retire交错；已有单元通过不等于新ABI组合通过。

## 18. 设计关闭条件与源码索引

本设计选择一个目标架构，但每个高风险单元都有可失败的机制/净收益门槛。**不以“文档完成”宣称架构可运行，不以“更少字节”宣称GPU更快。** 下一份计划给出原子迁移、删除、明确文件与独立闭合验收。本轮到文档交付即停止，不开始Phase0工具实现或Phase1代码。

| 证据入口（当前HEAD） | 本设计使用的函数/字段与直接consumer |
|---|---|
| [GpuInstanceAbi.ts](../../engine/src/gpu/GpuInstanceAbi.ts):5、48、110 | source176、identity16、完整flags/affine→Scene/Query |
| `7e9cd1ab9:engine/src/gpu/GpuFrameInstanceAbi.ts:5、21`（历史文件，当前已删除） | frame336→所有几何/像素consumer |
| [ViewGeometryExecution.ts](../../engine/src/render/ViewGeometryExecution.ts):429、541、563、1012、1103 | highWater、条件透明、容量proof、snapshot、波/window/packet |
| `7e9cd1ab9:engine/src/shaders/view_geometry_instances.ts:17`（历史文件，当前已删除） | source+slot→全量frame记录 |
| [ShadowGeometryWork.ts](../../engine/src/render/ShadowGeometryWork.ts):81、125 | 独立Light支持域→VSM |
| [NativeSurface.ts](../../engine/src/render/surface/NativeSurface.ts):792、928、1168 | 资源profile准入、directional分配、完整writer/encode |
| [native_surface.ts](../../engine/src/shaders/native_surface.ts):194、248、549、975、998 | 物理profile、Sun消费、broadcast、winner→HDR/Seed/Receiver |
| [native_surface_frontend.ts](../../engine/src/shaders/native_surface_frontend.ts):27、59 | position-only setup与CXY按需属性 |
| [OpaqueDirectionalLightPass.ts](../../engine/src/render/lighting/OpaqueDirectionalLightPass.ts):36、96 | 当前f32产品生产/绑定→Surface |
| [opaque_directional_light.ts](../../engine/src/shaders/opaque_directional_light.ts):45 | position/Sun/VSM，没有完整材质恢复 |
| [WorldRayScene.ts](../../engine/src/render/rayquery/WorldRayScene.ts):144、280、298、421 | leases、packed view、I×C配对、AS生产 |
| [WorldRayBvhLayout.ts](../../engine/src/render/rayquery/WorldRayBvhLayout.ts):10 | 2T−1节点/links/references/scratch |
| [world_ray_inline.ts](../../engine/src/shaders/world_ray_inline.ts):131、203、275 | checked trace、当前双子64B/near-first、alpha接受 |
| [SurfelGiRenderer.ts](../../engine/src/render/gi/surfel/SurfelGiRenderer.ts):265、603 | 条件query重建与完整GI阶段 |
| [SurfelGiIntegrator.ts](../../engine/src/render/gi/surfel/SurfelGiIntegrator.ts):72、108 | 当前binding闭包/136stack/WG容量 |
| [surfel_integrate.ts](../../engine/src/shaders/surfel_integrate.ts):166、201、212 | GI closest、Sun query、importance副作用 |
| [CloudView.ts](../../engine/src/render/environment/CloudView.ts):32、174、718、873 | prefix/fallback、原积分、quarter、initial/repair |
| [FogView.ts](../../engine/src/render/environment/FogView.ts):211、300、564 | joint积分prefix、grid/alloc、local volumes排除 |
| [WeatherEndpoints.ts](../../engine/src/render/environment/WeatherEndpoints.ts):85 | 当前full queue/indirect→FP32输出 |
| [weather_endpoints.ts](../../engine/src/shaders/weather_endpoints.ts):31、40、51、84 | prefix/low接受、完整exception |
| [EnvironmentResolvePass.ts](../../engine/src/render/passes/EnvironmentResolvePass.ts):450、480、584 | full32P endpoint与最终HDR |
| [NativeTransparency.ts](../../engine/src/render/surface/NativeTransparency.ts):178、182、314 | phases/真实packet调用/44P和64P账 |
| [native_transparency.ts](../../engine/src/shaders/native_transparency.ts):52、231、249 | 4u32层、材质/temporal/插层 |
| [ScenePublication.ts](../../engine/src/gpu/ScenePublication.ts):338、928、1324、1631 | early-return、冷对象、affected/column delta |
| [GeometryPublicationColumns.ts](../../engine/src/gpu/GeometryPublicationColumns.ts):52 | 已有稀疏undo，禁止重复设计为未实现 |
| [loadAssetRelease.ts](../../engine/src/loaders/loadAssetRelease.ts):736、766 | complete/progressive attachment及认证 |
| [PipelineCompilationQueue.ts](../../engine/src/gpu/PipelineCompilationQueue.ts):41、172 | 已4并发priority，不是串行1 |
| [GpuBindGroupResourceCache.ts](../../engine/src/gpu/GpuBindGroupResourceCache.ts):24 | groups.create查缓存；不能当每次native create |
| [GpuVsmGeometryAbi.ts](../../engine/src/gpu/GpuVsmGeometryAbi.ts):28 | 当前chunk预算公式 |
| [VsmGeometryRaster.ts](../../engine/src/render/vsm/VsmGeometryRaster.ts):470 | 实际内部scope/dispatch模型 |
| [SssrAbi.ts](../../engine/src/render/reflections/SssrAbi.ts):13 | Base24/Coat32与内存合同 |
| [sssr_work_prepare.ts](../../engine/src/shaders/sssr_work_prepare.ts):31、65、119 | 候选预取、局部比较、portable scan |
| [NativeTemporalSeed.ts](../../engine/src/render/temporal/NativeTemporalSeed.ts):236 | seed/response/双identity52P |
| [FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts):1209、1620 | directional/透明资源及生产接线 |
| [GPUCommandContext.ts](../../engine/src/framegraph/GPUCommandContext.ts):460 | 批量command buffers一次submit |
| [FrameCoordinator.ts](../../engine/src/render/FrameCoordinator.ts):218 | pending事务与提交/abort/fence |
| [pine-forest/main.ts](../../examples/integrated/pine-forest/main.ts):148、186 | 当前基础日光与完整attach/prepare策略 |
