---
id: eengine-scgi-reconstruction-2026-10
state: current
verifies:
  files:
    - engine/src/render/gi
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/ViewOutputPass.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/render/GPUCameraState.ts
    - engine/src/render/ViewContext.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/scgi_influence.ts
    - engine/src/render/lighting
    - engine/src/shaders/scgi_anchor.ts
    - engine/src/shaders/scgi_cache.ts
    - engine/src/shaders/scgi_estimator.ts
    - engine/src/shaders/scgi_filter.ts
    - engine/src/shaders/scgi_native.ts
    - engine/src/shaders/scgi_occlusion.ts
    - engine/src/shaders/scgi_gather.ts
    - engine/src/shaders/scgi_gather_source.ts
    - engine/src/shaders/scgi_query_scene.ts
    - engine/src/shaders/primary_surface_identity.ts
    - examples/modules/scgi-cornell-box
    - docs/porting/renderer.md
    - validation/labs/sponza
    - examples/integrated/sponza
---

# SCGI 重构设计：空间缓存、源行为与紧凑重建

## 2026-11-02 用户授权：R14 真值、候选裁决与预算化表面缓存

用户已连续授权按[最新审计](../reviews/eengine-scgi-architecture-audit-2026-11-02.md)四步实施：真实cosine/多跳/L1误差分离和完整命令计时；冻结producer＋所有consumer裁决；完整缓存闭包原子切换；Cornell/Dungeon/Sponza真实场景定档。不再以“必须无损”限制质量档，但所有空间精度/样本/更新/去噪取舍单独记录。主视图点光阴影不在范围。旧R13-I未完成的容量、生命周期与完整计时责任仍在，不追认为已通过。

候选来源：Wicked MIT固定`df44c3db4c4927492bc9c791eac715d98d7ed091`的完整influence count→offset→scatter组织（`surfel_updateCS.hlsl`、`surfel_gridoffsetsCS.hlsl`、`surfel_binningCS.hlsl`）及4×4depth moments写入/测试；保半径/cell交集、完整list，不截tail。移植绑定/布局/调度，不能照搬其截位身份、bindless或跳工作溢出行为。实际裁决前仅candidate，不提升adoption。pbrt Apache-2.0固定`b4ce9687e6c695f5582997c61b0c66cf064bdb4a`的`PathIntegrator::Li/SampleLd`作为独立f64 Lambert参考；Unity UCL只Reference，不翻译代码。

成本先验：r=1s/r=2s的membership保守≤27K/125K，u32 list合计608K bytes，cell count/offset/cursor三lane×两个域另24C R³；K8192/R24/C3约4.98MB list＋1.0MB cell头，另计控制、参数、生命周期。完整构建至少clear/count/offset/scatter四dispatch，所有consumer算入冻结比较；空域和高overlap不预设盈利。4×4f32 depth/depth²为128K/role，双角色256K；统计/有效性/初始化另账。具体能力在分配前按buffer/dispatch/u32 membership界准入。

独立reference同时输出真实cosine和相同路径首段L1投影；下游bounce始终物理cosine，不读缓存。finite-depth必须做独立seed/样本数/深度收敛，不把depth8直接命名无限多跳truth。fixture保持原几何/灯/材质，范围明确限原无纹理Lambert Cornell，不冒充任意Native/MASK/VT真值。完整GPU命令计时为显式`command-span`仪器profile的两marker/一个query区间，预留在native scopes之前，包含中间copy/clear/Present，不把区间与其子pass相加；无此profile仍零marker。

新缓存/索引/统计/预算的最终选择由独立数值和冻结成本裁决。候选不盈利或损失不可接受时保留失败并否决，不为了预定“切换”结果而上线。稳定边界只保留一个production owner；全部直接消费者、observer、多View、Gather、目录、abort/retry/fence/loss同单元闭合。

### R14 选定架构与非等价边界

实际实现结果与运行资格只读[执行记录 R14](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#scgi-r14-results)，源码为最高事实。来源及完整 MIT notice 见[来源闭包](../porting/renderer.md#2026-11-02-scgi-r14-来源闭包)。

1. **表示/身份**：每个 cascade cell × normal bin 为四个完整精确 owner layer；每个 slot 的 RGB L1、统计、lifetime/transport version 保留，新增 4×4 半球 depth/depth²。这提高同格多表面共存能力，不把四层说成无界空间表示。第五 owner 可有界替换，计数显式；同一个代表的材质 revision 必须替换/失效，而不同材质/实例能共存。没有截短 identity、固定 list tail、哈希碰撞当相同 owner。
2. **索引**：运行时只剩 count→offset→scatter 的完整 sphere/cell membership。默认半径1只分配/构建最多27K的narrow列表；显式`spatialRadius:2`另准入最多125K的wide列表。receiver halo 是 `(R+4)^3*C`，不是只分配 R³ 后在边界丢支持。控制/count/offset/cursor clear 是 buffer clear，不是第四个 compute kernel。每个 world writer 在 Cache 后和 rank1/积分后各 build 一次；observer 在私有 scratch 建只读世界索引。无旧 map/bin occupancy reader 或生产 A/B 路径。
3. **全部消费者**：A1、screen lookup、Estimator previous continuation、world seed 都读取完整合格 surfel 列表及对应矩；不再沿旧格/normal bin 选一个代表。该 normalized radial kernel 是明确的算法变化，不能称逐 bit 保留旧 one-vote-per-cell。精确依赖、normal、双 plane、有限半径、previous-only 与 unknown 不当 black 保留。Native、Gather 通过同一 64B field、receiver witness、divisor 和完整窗口消费；没有另开一个 GI backend。
4. **遮挡**：复用真实 transport 射线积累 16 个深度矩，未观测 bin 保持 open；只有完整 cohort 可更新，newborn 首次真实观测直接初始化，mature 观测按 0.02 更新。world 数值/previous immutable role 带完整 moments；重建采用 bilinear moments 和 Chebyshev³。距离按 support diameter 归一化，不能将统计近似说成逐 receiver 精确 visibility ray。几何/transport 失效、abort/retry、slot reuse 必须一起失效/保留矩。
5. **预算/档位**：默认 bounded U2048、N2、screen divisor4，质量档 U4096/N4/divisor2/K32768；显式 all-active 仍可研究原工作量。完整 Native 材质/几何始终 full rate。screen divisor4 会损失薄/高频 diffuse 边界，U/N 减少会降低更新密度和多跳响应；这些不记为结构性提速。局部物理 query batch 自动按完整 slice 规划，不少发剩余射线。
6. **历史/重建范围**：短/长历史从 0.91/0.995 改为 0.85/0.97，明确更快响应但增加噪声；没有拉长 history 掩盖差异。保留原 compact radial A1/A2，不新增全屏模糊链。L1 表示和软件 traversal 仍是实际画质/成本边界，不因采用距离矩或增加候选就变成无偏 physical path tracing。

Cost Card：新增 world moments128K、previous 双角色256K、raw moments256U bytes，cohort 从96U→288U；owner map/claims 由单层变四层，额外36·R³·16·C bytes。默认完整影响列表108K＋12·(R+4)³·C的cell三lane头；显式半径2为608K＋24·(R+4)³·C，均另计对齐参数。删除旧 occupancy mask、field 重复全域 clear、旧消费者扫描；没有删除 field→Native 目录 copy。writer 正常增加两次三 compute pass 的 build、每个 accepted query 最多4个 moment tap及相应随机读，visibility accumulation 每射线16个方向权重；没有新 transport ray。最坏 overlap 仍可达到 H×K / K²，必须测空/半/全原输入 owner occupancy，不以容量上界宣称常态吞吐。最终实际 bytes、producer＋全部consumer、完整命令和原场景成本见执行记录。

**多View/退休补充**：Estimator的兼容域是world/numeric/scratch/index完整layout和真实transport profile，不包括screen width/height/divisor。仅View域变化时退休该View的Gather/screen，不能让共享world重新编译整组query PSO；真实query/geometry/material/environment改变仍完整重建，不借旧publication。设备丢失回调以WeakRef观察真实owner，显式退休/fence仍由原owner执行；不让永不settle的`device.lost` promise保活已退休pipeline/场景/数值闭包。无强制GC、全局新history/cache或GPU工作删减。

## 1. 决策与边界

2026-10-31，用户接受重新设计和大胆重构，要求先生成设计与执行两份文档，步骤按实际工作量划分。本设计与[执行计划](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)是本轮SCGI唯一详细依据；初次交付仅文档；随后用户已授权分阶段实施并提交。实施状态、验证和失败只记执行文档。

源码基线 `fae4e16b21309ba70e4e6dc7ca65e63d349efb24`，叠加本聊天示例/UI和诊断工作树。依据是[源码对照与GPU诊断](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md)，不是旧文档的“已完整移植”措辞。原SCGI设计/执行转历史，保留原失败与通过范围；未完成的SCGI-10不追认为完成，其仍相关的质量、容量、生命周期责任由本计划接续。

**目标：重建源行为可解释、低固定税、适合WebGPU的完整SCGI生产链。** 恢复成熟算法必要机制，修本地语义冲突；允许重构GI内部ABI、资源和执行，不为保住现有类而保留旧结构。显著改善现有效果与成本是工程目标；达到或超过源实现需要实际证据，不是文档承诺。

**three.js只提供测试场景，不是算法、画质或性能基准。** 不把点光阴影、背景、材质、曝光的非GI变化算成本轮收益。

2026-11-01 Sponza综合性能复审的最新执行架构提案见本文§18；它在执行调度、遍历和存储选择上优先于前文旧目标，**尚未实施或授权实施**。R4-R12的已实现行为及原失败保留；本次不调用设计skill、不使用子agent，不把新的设计裁决写成实现事实。

保留单Renderer/FrameGraph、GeometryProduct/GpuScene、Native材质与VT、完整世界query及现有提交机制。不建Unity world adapter、全局SurfaceRecord、通用ray VM、第二套production GI、当帧GPU→CPU→GPU控制或独立effect submit。主表面local shadows、SSSR、skin/morph、镜面cache、SDF和ReSTIR不在本轮范围。

## 2. 问题与结构裁决

| 已核事实 | 本轮裁决 |
|---|---|
| allocator全identity拒绝，screen宽资格借用并touch，旧revision可能持续占cell；已有真实GPU复现 | 精确代表、空间支持和数值依赖分开，闭合replacement/refresh/失效；不能由宽lookup保活失效owner |
| 已有patch只touch，不刷新位置；source持续刷新代表 | cell winner唯一writer刷新；代表变化明确保留/重置历史 |
| 逐lane CAS约6.82ms，一次atomicAdd诊断约0.59ms | 有界分组预约/唯一索引生产，删除常规全局CAS重试，不外推整帧倍数 |
| 无方向旋转、同triangle共享seed、固定disk；filter/reset不同 | 统一地址与逻辑patch QRNG，恢复具名源profile；公开所有非等价差异 |
| missing continuation的confidence衰减整个transport | availability与统计分开，不重复衰减已合法估计的能量 |
| 整world bank copy、K容量move、重复扫描、112B field/目录行copy | 单份有序拓扑、稳定slot、必要双缓冲数值，紧凑产品与批量copy |
| Gather jitter绕过period，执行税高而修正弱 | 保留完整残差能力并重构执行，单独衡量收益，不靠它掩盖world问题 |

720p旧默认world-only SCGI currentOwned约102MiB，Gather另约66.8MiB；Anchor约7.14ms、filter约4.31ms、estimator kernels约0.57ms、query traversal约1.24ms。均为GTX1650Ti/Chrome156/84～88°C探索性短样本，不能当Unity A/B、完整GI/Native总成本或正式帧时；原异常慢帧保留。

## 3. 来源与固定profile

### 3.1 来源

| 来源 | 固定revision / license | 本轮采用 |
|---|---|---|
| [Unity Graphics SCGI](https://github.com/Unity-Technologies/Graphics/tree/a7e4c051d256a781ab362c64316b125a1e104694/Packages/com.unity.render-pipelines.core/Runtime/Lighting/SurfaceCache)及URP、Sampling、UnifiedRT Compute | `a7e4c051d256a781ab362c64316b125a1e104694`；Unity Companion License | 行为/数学Reference；不复制或逐行翻译UCL代码进非Unity引擎，不称已完成代码port |
| [RadeonRays SDK](https://github.com/GPUOpen-LibrariesAndSDKs/RadeonRays_SDK/tree/c8890b96b1f976bedd2cd280cc170dff5d655e0a) | `c8890b96b1f976bedd2cd280cc170dff5d655e0a`；MIT/Bullet notices | 保留既有build/refit/treelet/intersection选定Adapt，不无依据重写完整query |
| [FidelityFX SDK1.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/brixelizergi) | `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`；MIT | Gather阶段/协作执行参考；本地paired residual和triangle/source请求是Original，不是完整Brixelizer GI port |

核读与函数映射继续维护在[来源账本](../porting/renderer.md#surface-cache-gi-2026-10-17)。新production消费与独立oracle完成前不晋级adoption。找不到合法完整donor的部分记录具体原因与Local依据，不用Reference标签省略必要算法。

### 3.2 保留与恢复的行为

- 世界RGB L1 irradiance、旋转oct 16方向、cascaded spatial cache；A0累计、A1空间、A2时域post全部保留。
- hemisphere承担environment、directional/physical sun、Le及previous A0 continuation；punctual single bounce保完整light-origin pool、no-hit槽、reconnect、PDF/Jacobian和遮挡，不改成普通直接光循环。
- 正交SH `[1,x,y,z]`显式对应source `[1,y,z,x]`，卷积L0乘π、L1乘2π/3；Le不乘albedo，材质响应不重复。
- filter effective count饱和32，count<32 running mean，之后drift adaptive；source-derived默认short0.91/long0.995；A2保相同启动语义。相对variance只作等价HDR安全表示，不换递推含义。
- patch独立相位的低差异Kronecker；A1按patch/frame推进，screen lookup按receiver确定且独立采位置/方向。失败serial/abort/retry按完整合同推进，不用同triangle共用seed。
- 新patch motion seed只读previous world-only field，完整身份/normal/双plane/depth/运动资格；可信seed可赋effective filter count16，real query cohorts保持0，二者分开。
- unknown/coverage/alpha安全保留；unknown不当天空或物理零。inside/backface失败整cohort保旧、fixed-N和失败序号是公开Local差异，不按成功子集放大能量。
- continuation只读previous已提交数值角色；当前已完成拓扑定位、上一数值版本验证，消除source同A0 UAV读写次序依赖，见§5。

### 3.3 不能混淆的比较profile

同一生产架构只保一套算法，允许显式参数profile：

| profile | 用途 |
|---|---|
| 同工作量诊断 | 保旧示例internal1、half域、U128/hemi16/connect2/pool32及完整几何/材质，隔离执行重构；算法修正的变化另外记录 |
| source-derived生产目标 | all-active更新优先，hemi2/connect2/pool128，A1四tap/radius1、lookup六tap、upsample两tap/radius5及源数值启动；默认screen仍half保现有接收范围，quarter只作显式source-rate对照 |
| bounded更新 | 用户显式选择U预算，保rank0/rank1/dirty公平与age，显示实际轮期；不称与all-active等响应，不静默降档 |

2sample源profile不是给旧16sample降质量偷跑；性能必须同时报告真实L/U/ray数/材料求值/screen rate/传播延迟，并以等误差、等动态响应评价。all-active超admission明确拒绝或由用户选bounded，不截active数。未运行同设备Unity Compute时不能宣称速度优于源实现。

## 4. 目标数据流与所有权

```text
GpuScene / GeometryProduct / Native / LightDatabase immutable publications
  -> compact receivers + bounded receiver/bounce demand
  -> ordered spatial cache: scroll / invalidate / winner refresh-replace / allocate
  -> live / update / new-seed lists
  -> previous numeric A0 + current query/light proposals
  -> raw cohorts -> A0/stats -> A1 -> A2
  -> compact directional field + guides + exact snapshot references
  -> Native reconstruction at shaded normal -> diffuse composition
  -> existing HDR / SSSR / FSR3 / Present

Optional Gather:
  previous signed residual -> reprojection -> current Native consumption
  current probes -> exact query / unique source requests
  -> Native source preparation -> visibility / fill / project / interpolate
  -> next submitted residual, never world seed/A0
```

`ScgiRenderer`只组合；`ScgiRuntime`拥有cache/数值角色/screen publication事务；`ScgiCache`拥有空间生命周期和工作表；Estimator/Filter拥有传输统计；screen产品拥有seed引用；Gather独立拥有残差。query、材质、驻留继续由原owner拥有，FrameGraph只管宏依赖和寿命，不接管shader微调度。

## 5. 世界缓存：稳定slot与正确身份闭包

### 5.1 三种事实不再混用

| 事实 | 内容与消费者 |
|---|---|
| 精确代表身份 | 完整instance/Product/geometry/meshlet/primitive/material/deformation事实；用于代表、seed、endpoint与依赖更新，不hash/truncate |
| 空间支持资格 | 真实surface domain内可跨triangle；instance lifetime、geometry/material依赖、normal/双plane/距离有效；screen/A1/continuation共享明确合同，不各自取前N字段 |
| 数值版本 | slot lifetime、representative transport version及lighting/material/environment/必要view依赖；决定A0/A2/seed可读性，不被touch升级 |

cell仍是一个空间照度代表，不是primitive永久锁，不引入无限bucket。每cell有限winner、visible优先、提交序号轮转，同cell唯一writer处理保留刷新、兼容空间借用、替换失效或明确unsupported。material/geometry版本变化不能只拒绝新需求又保活旧owner。

相容cell内代表刷新保空间历史；跨normal/双plane/距离边界、换owner或数值依赖变化推进transport version，重置或合格seed。无效版本不能被宽lookup touch续命；rank1成功continuation走有序touch归并。primitive交界、material变更、几何替换、slot重用必须验证整闭环。

首选空间支持合同具体限定为：完整instance lineage相等、Product/geometry lifetime与asset相等、material handle/实际内容revision及deformation依赖相等，再满足normal cosine、双向plane与voxel尺度距离。asset-local meshlet/local primitive可以不同，物理页地址不参与。local slot重用、material版本变化不相容；同实例的平行薄面仍由plane/距离拒绝。跨material或跨instance借用不是本轮默认能力，若源对照揭示必要质量缺口须显式扩展合同，不能悄悄少比字段。代表当前位置及完整identity可刷新，而spatial numeric version仅在这些支持/依赖条件改变时推进。

单代表不能分辨同cell同方向的多层面；不相容consumer显式invalid/unsupported并计冲突，不跨面借光、不把query改成miss、不加厚墙。若独立质量目标仍不满足，必须修订表示选择，不把缺口当已解决。

### 5.2 物理执行

- **删除物理defrag和ring搬迁。** slot在lifetime内稳定，释放重用generation递增；只压紧live/update ID表，不移动照度record，删除K×384B move和搬迁修补。
- 必要slot classify/portable prefix一次生成survivor/free，winner prefix分配后接到live域；使用既有scan原语，无跨workgroup轮询。仅真实拓扑维护边界压紧，不让每consumer重复扫K。
- 请求采用workgroup prefix＋每组一次有限reservation，或唯一cyclic索引写；完整容量证明、overflow显式，不保逐laneCAS循环。
- claim通过上次touched IDs或本次winner域有序复位，首帧/rebase可全初始化；不每帧clear整个C。不能跨abort破坏仍被GPU使用的scratch事实。
- 单份空间topology/meta在同queue中有序原位维护；真实dispatch依赖保证写后可读，旧frame的consumer按queue先完成使用。
- A0是唯一真实previous-frame数值consumer，保存独立双角色的64B/slot快照（generation/transport/count/valid与48B A0）；A2/stats是同queue先读后写的当前状态，不为无consumer制造第二份。快照header与全部slot完整写，inactive明确invalid；未更新/失败保合法数值，不复制整map/owner/world bank。

rank1 demand恢复同提交消费：estimator输出的bounce请求在其全部query结束后，独立有序阶段去重并只为未占用cell分配/续命，不替换本帧已选中或仍在被读的rank0代表；新slot数值保持invalid，下一帧才获得真实估计。随后filter看到完整current拓扑并拒绝尚无数值的rank1。删除默认跨帧bounce请求bank及额外传播等待，保有限overflow/下一帧再发现语义。post-estimator分配不得复用仍被本帧数值writer引用的slot，free/版本完整性需GPU验证。

### 5.3 previous-only与事务

CPU encode未执行GPU写，pre-submit abort丢command，拓扑不变，CPU serial/role不推进。提交后只登记角色/fence，GPU依序维护拓扑→数值→consumer；失败不回滚已执行内容，poison后继history直至恢复。

continuation用**当前已发布拓扑定位**，只读previous A0中匹配slot lifetime/transport version的数值；新分配/换owner不能借旧地址数值。source也用current map，本地只把数值改为确定previous-only。缺高阶continuation不等于环境miss。

同queue角色复用不要求每帧CPU等GPU。旧screen历史必须持immutable snapshot租约，不引用下帧原位变化的metadata；disable/resize/replacement保最后consumer fence，late callback不得复活loss资源。拓扑/字段双缓冲减少不等于生命周期语义减少。

FrameGraph对persistent topology、数值角色、touched队列与post-estimator allocation声明真实读写和跨宏stage顺序，不能只挂ready token。cached graph每次绑定当帧owner/角色；in-flight帧的CPU参数不可覆盖，初始化/clear与indirect使用分pass保证合法usage。

## 6. 估计、滤波与能量合同

旋转oct地址统一数学owner，cache/filter/continuation/诊断同合同、独立oracle。source-derived用球形保守cascade和round中心；focus允许显式camera或view-target，默认camera，不把关注域变化混成性能收益。

logical sampling ID独立于triangle共用identity和预约ticket，随patch lifetime保持；hash仅作随机，不作身份相等证明。QRNG分开hemisphere/connection/light/A1/lookup维度，提交相位、失败serial、abort重试明确。不因物理slot稳定就省略generation。

all-active由GPU live count驱动，batch B只控临时内存不改N；创建前核对K×sample、光源数、Native/alpha及所有limit。保既有flat wavefront/query，不盲改megakernel。CPU窗口上界和空indirect税仍计入；bounded模式有实际age/公平合同，不冒充每帧全更新。

源filter数学独立表达，同raw流覆盖startup shortMean、variance、count32、drift、零variance、A2、seed16、局部失效和四种spatial/post组合。HDR相对variance/scale保等价；失败cohort保旧而非伪黑。A1恢复patch/frame相位、tangent square采样及源权重；必要双plane/identity资格仍在，不无条件跨面混合。

**availability不是confidence。** 合法primary transport按原能量发布；count/variance/continuation completeness用于诊断与调度，不乘暗整个已知照度。缺continuation不能使Le/太阳/punctual单跳再衰减。有效field不再叠完整diffuse IBL；field invalid才走明确环境fallback。XeGTAO只作用于未集成几何可见性的fallback和既有micro-shadow，material AO/coat各按合同一次。

## 7. 紧凑screen产品与Native重建

### 7.1 产品裁决

默认half域不变。重复64B identity改为**精确immutable snapshot引用**，不是碰撞hash：

| 产品 | 目标布局与职责 |
|---|---|
| current receiver | 64B/H：位置、normal/source pixel、depth/flags与精确snapshot内instance/meshlet/primitive/material引用；不全H预计算previous position/motion |
| directional field/history | 64B/H/role：32B packed RGB L1、16B depth/oct-normal/source pixel/valid-scale、16B精确receiver reference |
| snapshot lease | publication级完整lineage/instance/Product/material；引用无损恢复身份，存活至最后seed/consumer，不指向mutable live表 |
| new seed work | 仅新分配/重置代表列表重建current/previous位置、运动与资格，不为整个H生成冗余previous facts |

R6已落实64B ABI，事实源为`ScgiAbi`：receiver words0..3 position/valid、4..7 normal/sourcePixel、8 depth、9..11 reserved、12..15 reference；field words0..7 packed L1、8..11 guide/flags、12..15 reference。reference四个完整u32依次为snapshot instance slot、asset record、asset-local meshlet、local primitive。snapshot每instance 112B（64B精确身份基础事实＋48B column affine），从既有query immutable instances/lineage/Native material publication每新revision投影一次；不保留可变live metadata、不截断或hash，16word身份由snapshot加三个局部几何整数完整恢复，reserved identity归零。

query与已提交screen role各持独立引用；replacement提交前旧role仍有效，提交后旧快照带本次最后seed fence退休，abort释放候选不切role。screen resize无旧field consumer时仍按最后fence释放旧租约；失败fence隔离至device loss。新/reset代表由cache同一winner闭包压紧seedList＋GPU indirect args，默认不再全H写previous位置/motion；只有new seed按shared motion规则恢复，optional Gather按自己实际consumer需求恢复。Gather用publication级current/previous staging共用既有binding17，保16 SSBO上限，额外容量显式为`224*max(Icurrent,Iprevious)`，不把该成本藏进像素节省。page relocation不改变语义identity。

720p新receiver＋双field`192H=44,236,800B`，旧`352H=81,100,800B`；理论减少36,864,000B，另计snapshot延寿、目录帧槽/Gather/retiring，不能直接称整GI省45%。

### 7.2 重建与完整consumer

screen lookup采用receiver固定相位的独立tangent-square位置/0.9 cone方向采样、rank0支持、中心0.01与有效权归一化；cone只决定方向寻址，几何plane仍用真实receiver normal；coarse/边界/thin-surface需非恒定独立输入验证，不以邻bin无限搜索替代filter。

Native在shaded normal评估directional SH，独立表达源两tap/半径5 half-pixel盘状upsample及normal/plane权重，替换2×2 bilinear；normal×min(1/planeDistance,32)+0.01仅在精确instance/双plane安全拒绝之后使用，incremental归一避免HDR乘权溢出。复用当前primary geometry/normal，不第二遍完整材质图，不读自身最终HDR。源0.01弱fallback若越过本地不相容surface必须拒绝，作为显式安全差异。

优先保既有lighting-directory绑定，用紧凑typed field覆盖full/stripe/remap。full按最大连续合法区间跨segment批量copy；stripe/remap只搬真实halo，删full逐row描述构造/重复compound验证。纹理直绑不是隐含前提；只有全部binding inventory与成本支持时，在本单元修订承载并一起切换，不留长期buffer/texture算法A/B。

seed/debug/Gather/FrameProgram/Native全部route及capacity/reset同时消费新产品；odd/background完整invalid，曝光前线性SH和GPU scale保留。产品更紧凑不能靠漏guide/身份/normal-map/VT语义实现。

资源分片、odd extent和world-focus/profile替换不允许留下部分旧role：screen extent变化丢screen/残差历史，仍相容world可保；material/geometry/source epoch使相应空间/数值依赖拒绝；lighting/filter参数只重启实际数值历史；曝光不重置scene-linear GI。所有新field/domain/schema改动都在FrameProgram facts与目录planner里真实表达，不把quarter/half等不同采样域混用。

## 8. Gather：保能力、重构执行、独立验收

保留完整near-field paired signed residual，不因world重构默认删功能；仍为Local算法，默认关闭、独立计成本/误差，不作为Unity阶段或world缺陷补丁。

- 更新判断使用稳定view/projection及cut/lighting/geometry依赖；真实重投影仍用正确jitter矩阵。period1/4、静止AA、移动、cut、freeze及abort提交语义全部保留。
- GPU压紧有效probe/需transport集合，query/source随实际work计数；不发无效probe全部D方向，不删有效方向或减D冒充等质量提速。directional history/checkerboard是额外算法变化，本轮不自动加入。
- 保exact triangle visibility、unique sourcePixel、Native本次求值共享、完整灯proposal/PDF、合格visibility复用与missing query；world/residual隔离，current Native不读本帧post未完成的残差。
- project每probe协作归约全部D，用portable workgroup/barriers；保fixed-N、hemioctahedral PDF、Gram、signed HDR、missing零修正、variance/history/拒绝、edge-aware interpolate。
- batch/scratch/工作表按admitted实际上界，复用稳定group/view。reuse仍付reproject/interpolate，不能称零工作。

R7执行裁决：`ScgiGatherWork`保8B方向映射（sourceHalfPixel+1、distance），删除无人读取的reserved两lane，新增4B/probe compact ID和32word header；真实query count来自GPU，不再CPU写最大ray数。compact固定64lane组内prefix，每非空组一次reservation；logical probe ID保持随机序列/history地址，与压紧顺序无关。project每probe一个workgroup，lane数为`nextPow2(min(D,64))`，全部D按lane步进；共享内存80B/lane，D16为1280B、D64/256为5120B。不要求subgroups。归约前取共同magnitude，moment scale存probe word35（原reserved identity lane15），word36存physical variance/scale²；精确语义身份lane0～12不变，signed SH仍f32 scene-linear。时域判断和confidence以等价归一数学防HDR平方溢出，不clip、不删missing-zero。

实际小样本Cost Card否决“协作project必然更快”：1024有效probe隔离交错测量D16约0.018→0.026ms、D64约0.059→0.081ms、D256约0.215→0.135ms。D16/64是有界ADD，换取完整HDR二阶矩和统一合作归约，不以它宣称净提速；低D收窄workgroup是同一算法的静态编译布局，不恢复单lane第二生产owner。Gather整体还含source/Native/query/reproject，最终成本见执行§12。

R7实测发现screen lookup身份恢复在候选/lane循环反复加载snapshot和动态数组。改为每receiver预取11个完整支持依赖lane（lineage4＋Product/asset/geometry4＋material/deformation3）及guide normal，A1同样预取patch支持；候选一次精确比较，不比较被允许跨越的meshlet/primitive。中心相容identity的等价关系与find内已完成的双plane/distance使返回后的两次重复校验可删除；rank0、球形cascade、全部address/bin、center0.01、position/cone与完整tap域不变。无新buffer/history/dispatch；独立非恒定/每lane拒绝和同输入whole-field逐byte验证后才采用，局部测量不外推其他GPU。

最后单元在修好的world上重新比较修正前后独立near-field误差、静动画面及增量成本。若收益仍不成立，保失败并修订方案，未经新的算法选择与确认不替换为另一GI或标完成。不为保现有代码无限叠cache/proof/history。

## 9. 成本与能力

记P=internal像素、H=half域、C=16R³×cascades、K=capacity、L=live、U=selected、Q=requests、B=query batch、Np/D=probe数/方向。

| 区域 | REMOVE / ADD及最坏情况 |
|---|---|
| cache | 删整world bank copy、defrag/move/搬迁修补、全C claim clear和重复scan；ADD稳定map/meta、touched IDs、有限分组prefix/必要slot scan。静态少变收益最大，全dirty仍完整维护 |
| numeric | 保真实previous A0双角色；A2/stats同queue原位，未更新/失败保合法数值；snapshot完整写，不能宣传没有history带宽 |
| screen | 目标192H对352H，另计snapshot/目录寿命；删冗余顺序写读和全速随机payload/copy命令；未减少H |
| sampling | QRNG/旋转ADD少量ALU；U/N/pool/taps变化独立列。ray上界`pool+U(hemi+connect)+U*hemi*directionals`，alpha/node另计 |
| Gather | 上界NpD不变，仅删无效工作；协作project ADD shared scratch/barriers，删lane串行D归约；source/history/visibility仍完整计费 |

优化候选分别列0/50/100% live/dirty/request时的bytes、ALU/samples、随机/顺序访问、atomics/barriers、dispatch/pipeline/CPU编码与break-even；删掉的工作不足付压紧/indirection时拒绝常规上线。少dispatch不是天然目标，不合并真实依赖。

资源创建前协商storage/sampled/storage-texture/uniform/groups/workgroup/dispatch/segment上界。portable baseline完整，subgroups/f16仅可选等价执行。总账含query、目录多帧槽、history、candidate/retiring、borrowed延寿与driver未知项；4GB只作实测类别，不保证复杂大场景全效果。

## 10. 切换与验证边界

按执行计划四个完整单元切换：先构建新producer→产品→全部直接consumer，再原子切ownership并删旧依赖。阶段内可暂时断链，稳定边界不保legacy flag/adapter/第二owner；Git追溯旧实现，reference fixture不进生产。

R4换world ownership时同步seed/estimator/filter/Gather世界读取；R6前可保尚未替换的同一screen ABI，不是新旧world桥。R6换screen ABI时所有Native routes/Gather/debug/history一起切。旧表示测试可迁移/退休，数学、HDR、身份与生命周期语义不删。

开发中按需typecheck/shader compile/极小targeted，单元末集中review、直接编译与少量独立语义/生命周期检查，GPU串行。完整Renderer/组合/峰值在基本连通后集中做，不每patch跑全套；已知replacement/inside/overflow/容量错误不能当“仅欠集成”。

最终独立算法参考＋完整Renderer：同raw流/高采样积分验证数值，Cornell与既有复杂实验屋验证画面/动态/所有consumer/成本。保原几何材质，internal1的720p/1080p，不强加4K，不缩场景/降sample/关能力换预算。Native消费、query/AS、copy/clear、CPU和FSR独立计账，不用FPS推GPU。

Unity Compute对照须固定revision/profile/设备/输入并列MaterialPool/opaque与Native/alpha差异；无法运行时明确缺上游运行证据，不阻本地修复，但不能宣称超源。旧短样本、running-mean变体、最小oracle不当新重构成绩。

## 11. 备选与停止点

仅修CAS/jitter不能闭合身份、代表、数值与重建；全照搬Unity受UCL/多writer/UAV时序/wave/opaque能力限制；立即换SDF/probe/ReSTIR没有当前整链更优证据；造全局cache/history框架或把宽记录挪位置不删除实际成本。这些均不作为本轮主线。

文档初次交付停在R4前；后续按用户已授权的阶段范围实施。四单元完成后停止，不自动跨local shadows、SSSR、动画或最终全Renderer优化。质量/能力或来源算法发生额外变化先修订设计/执行，不在实现后改名解释。


## 12. R8 用户授权的画质闭包：需求、空间历史与边界支持

基于R7后[实际诊断§13](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md#13-r7后用户画质复查边角脏点与运动后铺光)，用户授权三项共同修复，不更换GI/场景/transport预算、不启动其他模块。本单元是Local质量设计，Unity固定UCL源码的shuffle、代表刷新、Lookup/Upsampling只作Reference；不能把以下行为改造称忠实原样port。

需求采用每extent固定的互质仿射全域排列，再按提交serial旋转Q个唯一priority。CPU选择与halfWidth邻近的互质乘数，限制`(H-1)*multiplier<=UINT_MAX`，GPU乘模/减法完整u32；H1独立合法。替代连续条带、不加request数量/扫描/pass，任意odd/分片共享同一global index。abort同serial重试，全域双射与周期公平独立检查；不使用任意cap cycle-walking或复制UCL permutation。

空间历史绑定代表：兼容需求只续liveness/rank，不随随机winner搬动数值位置。cell内更接近几何cell中心且score改进超过`scale²/64`时才更换代表；同位置浮点范围内不换。任何实际代表更换均推进transport、清A0/A2/effective/真实cohort并走稀疏seed；attempt serial同lifetime不退回。完全不相容的owner/plane仍立即替换/拒绝，真实geometry/material/affine变化仍由原validator退休；有效count0且故障持续的代表可在有界8帧后尝试不同合法候选，避免永久困在inside失败点。不是冻结所有代表，也不把新位置样本无条件累积到旧历史。单cell单代表不能表达的冲突保持observable，不删薄面身份安全。

field保持原center0.01+独立position/cone所有tap与归一；只有原查询完全无支持时，额外在每cascade的receiver邻接3³cell、16orientation内查找最近合格rank0支持。仍同完整11lane依赖、当前numeric/provenance、原scale距离和双plane阈值，不扩大接受空间、不跨墙借光；不对整个K brute-force。Native原2disk/radius5保持，有合法disk结果时不改变其归一；完全失败才检查当前center，再以最多8个相邻half receiver找合法支持，所有样本走相同exact frame slot、Visibility、dual-plane与SH/shaded-normal/HDR资格。halo仍5，所有full/stripe/remap同时闭合，不新增像素产品或绑定。该有界恢复是Local，不是未验证blur/无条件fallback。

Cost Card：不新增persistent buffer；需求每H增加整数乘/模，CPU每extent一次互质搜索；兼容cache少写代表，必要重定位ADD reset/seed/cohort重新收敛，阈值限制反复追逐中心。field正常路径不增lookup，仅invalid lane最坏ADD `cascades*27*16`个map读及候选拒绝；0/50/100%invalid分别0/0.5H/H fallback，最坏必须测量，不能称免费。Native仅零有效tap时ADD center和最多8邻点，既有halo/目录不增；完整最坏11候选比2有税，必须报告触发率/时间而非以删除黑洞当净提速。若fallback成本失控，须改实际搜索执行而非丢像素/放宽资格。diagnostic availability/support读取真实重建结果，不用confidence冒充有效域。

验证按同预算720p/1080p原Cornell和固定新表面相机路径，逐帧coverage、同世界/屏幕静止统计、边角缺口与normal/thin/HDR；数学/布局/abort/capacity与全部目录route独立oracle，真实Gather共享继续保无反馈。全局光照仍需多跳/统计收敛，不承诺第一帧全局物理真值或无限精细接触。完成后如实保未能消除的噪声/支持限制，不改曝光/加灯/改模型。


## 13. R9 连续运动画质修复

R8覆盖率验收不能证明radiance稳定。用户再次授权多视图诊断与修复；90个受控逐提交camera pose（原场景/transport预算不变）观察field覆盖最低99.21%，但原始field已存在screen-fixed稀疏支持颗粒，90提交1361次center-seeking relocation，返回原pose后平均field仍从0.653到再暖128提交0.728。整屏均值含视角/支持变化，不作物理误差。诊断必须区分invalid、valid-dark、空间估计方差、AA，不再只凭coverage关闭画质问题。

来源重新核读Unity固定UCL `ScreenResolveLookup/ScreenResolveUpsampling/SpatialFiltering/TemporalFiltering`（Reference only）；另外核读WickedEngine MIT `df44c3db4c4927492bc9c791eac715d98d7ed091` 的 `surfel_coverageCS::gather_surfel`、`ShaderInterop_SurfelGI::surfel_geometry_weight`、`surfel_denoiseCS`。后者的normalized compact radial support、输出侧几何引导去噪是行为Reference，不直接移植其moments/随机surfels/temporal/框架。本轮不增加screen history或a-trous产品，不用64帧fade-in掩盖用户的慢铺光。

局部替换整个screen reconstruction闭包（不是增加第二profile）：field不再用screen-index随机position/cone的6tap估计，改每cascade邻接3³cell的有界、与屏幕像素编号无关的紧支撑归一重建。每cell选择原折叠oct相邻bin内第一个合格rank0代表，仍精确11lane/epoch/generation/normal/双plane/原scale距离拒绝；半径内权重 `(1-distance²/radius²)²`，边界为零，必要时保最近合格中心作零权极限，不跨面补光。细层真实cohort不足8时，只在有合法粗层的归一support mixture里平滑交接；没有粗层仍输出细层原能量，不以confidence压暗，不保留已失效surface历史。照明变化仍由原epoch/dirty重启，linear HDR/SH保持。

Native改为receiver中心坐标的4点bilinear、加原normal/plane权重；全部tap沿原exact frame slot/Visibility/双plane资格，边界全miss仍走原中心/8邻点/两点半径5的有界安全搜索。SH仍在shaded normal求值、Gather signed correction使用同样权重，无第二次材质求值。半径5/halo和64B产品、所有full/stripe/remap/seed/Gather consumer不变。退休lookupTaps/lookupRadius控制与源两点随机正常路径，不留下无效UI开关。A1世界随机空间filter和A0/A2 source-derived统计不改。

健康代表的cell中心改进不再作为搬迁理由；同cell内同完整依赖/normal/双plane只touch；tangent距离超重建radius只表示该receiver无直接支持，不得当作owner失效而替换健康代表。consumer距离资格完全不变。原代表validator仍在每次消费前核对完整identity/affine/material；不相容必须reset/replace。持续无有效cohort且fault的8帧重试仍能换数值原点、重置版本并保attempt serial。不是永不刷新几何，也不在新位置混旧历史。

Cost Card（实现前）：无新persistent/transient像素产品、binding、dispatch或GPU读回；删除H×(center+random taps)重复find及全miss额外27×16搜索，新增每H最坏C×27cell×9折叠bin map候选、compact radial ALU和受控coarse接续；成熟细层即可停止coarse。0/50/100%无支持域仍须完整有界搜索，不能丢像素换性能。Native正常4候选对旧2候选是明确ADD，zero-support bounded recovery只在必要时执行；halo不变。不承诺净提速，测原场景实际GPU与CPU成本后记录。拒绝为降成本删薄面身份或降低transport预算。

执行两块实际工作：先一起闭合cache代表、field、Native和全部控制/测试；再集中做独立非恒定/HDR/每身份lane/薄面/abort与真实Gather/routes、720p/1080p逐提交连续移动/返回/暖态多视图。逐帧支持和固定pose参考误差、空间高频/时间变化分别报告；同视角不同MC流不冒称无偏truth。仍有粗cache细节/MC低频误差或缺主点光阴影须保留，不以滤平图像宣称AAA或源性能等价。


R9追加源头初值：sparse new/reset seed先从已提交previous A0数值role按同完整11lane、lifetime/transport/epoch、normal/双plane/scale距离寻找同层或粗层成熟（真实cohort>=8）support；只初始化effective16/real0，绝不把另一个本次seed当输入。原screen reprojection仍作为无世界支持时的后续初始化，不覆盖已合格world seed。read previous A0而非过滤后的screen/A2避免形成额外空间反馈；current dirty/relocated source版本不符则拒绝。普通camera cut允许兼容world，light/material/geometry epoch仍拒绝。新增一条GPU indirect sparse dispatch、3个SSBO共既有buffer，最坏newCount×C×27×9 map，zero-newCount不执行invocation；不加history产品、不增加submit，不给新暴露surface凭空造光。


R9完整小房间验证发现边界语义回归：原source lookup对jittered sample做cascade范围判断，receiver可在球外而存储support在球内；连续重建若先拒绝球外receiver会错误丢掉合法支持。修为只验证存储map/generation/当前依赖与receiver→support原有限距离/双plane，邻接地址仍在完整grid范围内；最后层/无粗层的归一权不因球边界变零。不是扩展allocation sphere或放宽薄面距离。原失败保持，所有语义source控制必须重新跑，不能将漏emitter/shadow归为稀疏偶然。


## 14. R10 拉远覆盖与粗场光斑闭包

用户11-01反馈拉远褪光和绿色地面块斑。原例实际z18→95→18路径，最外cascade半径`4*(24/2-.5)=46m`以camera eye为中心；z36/48覆盖74.61%/40.34%，z60为0、live0，返回需重建。不是物理衰减，也不是仅参数strength。R9运动检查只到30m，未覆盖此边界，保原局限不追认通过。

重新核读固定Unity UCL `SurfaceCacheGIRendererFeature::_cache.Volume.TargetPos=camera.position`、`PatchUtil::ResolveVolumePosition/IsInsideCascade`、`SpatialFiltering`，仍Reference only。原source有有界camera-follow空间，并不保证任意拉远保光；本地显式提供关注点而非伪称source无限覆盖。Wicked同MIT pin的screen-radius/stable-level也只参考；不引入surfel框架、world auto readback或隐式动态体素缩放。

引擎新增显式`cacheFocus: readonly [number,number,number] | null`，null维持普通相机跟随，非null为调用方选择的世界关注点。关注点与真实view camera严格分开：cache allocation/scroll/header供所有world reader共用；query working-set、Native材质view、hemisphere锥/运动/Gather/投影仍真实camera。focus只在prepare捕获，提交前settings不可变，不加独立submit、不重置相容world；真实focus pan仍按原网格/cascade退休和容量规则。设置校验三个finite f32分量并深拷贝冻结，不能指向外部mutable数组。Cornell orbit示例每交互tick在draw之前仅target变化时更新focus到orbit target，zoom不改变其world工作域；生产render retry不推进orbit。默认camera模式的有限范围必须在evidence明确展示，不自动扩大每场景显存/voxel。

Cost Card：新增CPU常量级focus值、设置目标变化时一份immutable tuple；无GPU产品/ABI/binding/dispatch改变。改变示例关注点会把大量原4m支持变成1m/2m，提高真实live和query工作，属于画质ADD而非免费提速，仍K8192/Q8192/hemi2/connect2/pool128，不减少有效工作/薄面资格。跟随target而非eye为明确场景profile裁决，不承诺无限场景覆盖；最外半径外仍无支持，需显式配置或未来另设计。两点问题分别验收：拉远full field/Native支持和同world点照度；绿色floor固定ROI的patch尺度/非恒定场曲线/低频块斑另测。若缩小实际world支持后仍有块斑，按源头数值/重建实证局部修，不将“变平滑”当物理truth，也不盲加blur/history。

实施一个cache-focus→全部消费/例子/UI/evidence原子闭包，然后集中做immutable设置、真实camera不受污染、abort/retry/focus pan/resize、720/1080原scene远近往返、多视图与必要成本。保持三角形场景/灯/曝光，不能用加厚墙/辅助光/减少样本/放宽拒绝补图。


R10块斑补充诊断：target-focus细层live约2600（原270）后，原窄radius1 reconstruction仍把1m patch间有限A0方差直接显示为1m岛；单跳冷1024提交84个实际点×131072spp独立GLB三角形L1积分，绿色通道A0 RMSE0.03509，不能只靠等待或confidence当truth。参考Wicked同pin/MIT output-only geometry-guided denoise的分离原则，本地选择在既有A1世界patch域而非新增全屏history/纹理做确定性compact radial滤波：每live最多5³cell×9近bin，radius默认2scale（准入0<radius<=2），全11lane/epoch/normal/原双plane容差和rank规则；允许扩的是输出滤波切向footprint，不能扩大plane容差/trace接受，不回写A0或previous continuation。原随机4tap/center1的A1退休，spatial开关保留，退休无效spatialTaps。A2数学不变，filter配置epoch重启A2防混旧语义。screen64B/Native/radius1精确支持仍不变，源Unity A1不再称忠实保持，明确Local；Wicked并非同patch算法移植。

成本：删除live×随机taps×多cascade find，新增live×125×9map最坏候选/紧支撑权+12SH归一；maxK仍完整覆盖，未将工作cap截断或CPU读回调度。无新buffer/binding/dispatch；在K≪H域支出不把125map放每H。0/50/100%live工作按实际validlane，fullK空lane仍付调度。保geometry/temporal语义与HDR，独立非恒定f64 A1/高采样场点和两档完整route后评价bias/成本；原失败和blur风险必须记，不能以低频平滑本身宣布物理改善。


## 15. 开源运行时合并适配（2026-11-01）

远程 U1-U4 的 `engine/`、统一 Scene 发布、紧凑 world-local query 与显式 View 是运行时基线，不恢复旧上传接口或 renderer 全局 GI facade。SCGI R4-R10 的单可变 world、双 immutable numeric A0、64B receiver/field、cacheFocus、径向 A1 和 Native 重建保留。

每个世界同一 command 只由首个稳定 View 更新 transport/A0/A2/allocator/numeric；其它 View 仅重建私有有效性（post=false 时重算同一确定性 A1）、lookup/Native/Gather，均不推进共享历史。各 View 的 field/history/receiver lease、motion 与 Gather 独立，缩放/释放不影响其它 View。

不可变 receiver publication 为 `16B header + 112N compact records + 4D physical→compact directory + 4N compact→physical directory`，D 为该世界最大物理槽+1（至少1），N 为 compact query count（记录分配至少1）。field 的第一引用仍为真实物理槽，seed/filter/Gather 经目录恢复 compact ordinal；query hit 本身已是 compact ordinal，直接取该记录，二者不能混用。无 hash、身份截断或额外 shader binding。目录成本对稀疏物理域是有界 ADD，能力/总预算在分配前计入；Gather staging 为当前/历史 publication 字节上界，不再按112N猜测。世界实例事实不扩回全局176D表。

configure 在异步 error scope 期间持有候选 allocation；之前 frame fence 完成触发 collect 不能提前销毁尚未安装到 View 的候选 world/numeric。提交后角色推进、中止不推进、失败隔离与最后消费者 fence 保持原合同。完整验证与残余画质问题只记执行文档。


## 16. R11 合并架构上的支持质量闭包（2026-11-01）

用户授权继续修低频块、噪点和运动慢铺。基线`d4ff6e2c`，原8实例290tri/720p/hemi2/connect2/pool128/Q8192/K8192保持；先用单跳/多跳、A0/A1/A2世界floor atlas、field/coverage/valid-zero、patch/estimator计数及连续move/stop对照，不以图平滑或覆盖率代替物理truth。

实证：静止512提交后单跳仍在cascade接缝出现~57.5%相邻采样跃变。世界点[1.279,15,-8.458]仍有3个合法fine支持（径向权重和1.13），但距focus11.71>fine分配半径11.5，原edge强压fine至0.001，粗层只1个距离1.933/半径2的权重0.0044样本被归一到满能量并主导输出；粗层几乎零的支持质量被误当满支持。修为按真实compact径向mass与maturity分配跨cascade残余，合格fine不再二次被receiver分配球拒绝；紧致kernel自身随候选距离消失，保持最终归一及黑值合法。不扩大原normal/双plane/身份或支持半径。

多跳512提交每帧3327次continuation仅2850命中（约14.3%缺失），field覆盖99.79%并不证明transport完整；move结束覆盖99.999%仍在停128提交后增亮。原continuation只读中心cell/单oct bin，而screen/A1已使用有界周围支持。将continuation改为同一半径1scale compact radial、27cell×9折叠邻bin、每cell一个合格代表，读取immutable previous A0、当前topology与完整11依赖/lifetime/transport/version/normal/双plane。rank1允许，query hit/material shading normal、未知与已知Le语义不变。每cascade有合法质量才归一读取；无支持仍发同预算稀疏需求，不能把missing当环境或吞Le。不用A2反馈transport，不新建history或增加submit。

来源：Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694` UCL `PathTracing::OutgoingDirectionalBounceAndMultiBounceRadiance`/`PatchUtil::FindPatchIndex`与`ScreenResolveLookup`仅行为Reference，现有本地拓扑/immutable previous数学继续Local。radial partition-of-unity是已采用R9/R10同一数学的本地一致性修复，不伪称Unity port；未引入新的GI算法或第三方代码。

Cost Card（实现前）：不新增GPU产品、buffer、绑定、sample、history、dispatch或submit（identity reverse目录另见下文4N ADD）。field删除focus length/edge权重，新增支持mass的clamp/maturity乘法；continuation由每path最多C次单map变为最多C×27×9 map，合格cascade停止、每cell首合法bin停止，其后仅读取合格A0；ADD明显最坏随机读/ALU，0/50/100%半球hit分别0/0.5Uhemi/Uhemi实际查找，不宣称免费或净提速。需要独立非恒定/边界/thin/HDR/version/epoch/abort数值与原场景实测；若必要ADD太大，优化同一完整支持搜索而不是删工作。A2暂不改，先测当前两处修复剩余慢收敛，不能只调hysteresis。


R11第二轮诊断：上述修复将512帧continuation miss从14.34%降至9.45%，multi接缝最大相邻跳变36.33%→22.32%，但P95并未普遍降低，停128提交同pose相对变化P50仍2.46%（原2.92%）。不能以此关单。A2仍将**原始cohort的短均值/方差**用于已进行A0时域＋A1径向滤波的输入，统计域不一致：128提交floor A1/A2相对滞后P50约7.3%、512提交约2.6%；A1已平滑，A2却依然用高方差raw判断变化，额外双层延迟遮挡新支持/多跳爬升。

被否决候选（不在当前生产路径）：A2拥有自己的32B/patch short mean3/relative variance3/effective count/transport tag，输入必须为实际A1，不共享raw moments。前31成功输入running mean，32后沿用现有variance-guided权重与0.91/0.995/0.25常数不调参；计数与有效A1更新对应，不虚构真实transport cohorts。重置由配置/transport tag/合法性/原post状态决定；raw失败保原A2与post moments，abort不提交，observer不写；seed只初始化已有A0/A2，首次成功post从真实A1建立独立统计。A0/previous continuation数学和GPU numeric ABI不变。

候选 Cost Card（已撤回）：ADD world内32K bytes（K8192=262144B，K32768=1MiB），每有效post sequential读写32B加3channel原短moments数学；无新binding/dispatch/像素history/submit。0%有效只检查，50/100%有效付0.5K/K记录；world clear/retirement预算自动计入且新布局不可与旧workset复用。source temporal公式仍Reference，A2统计域分离为Local修复，不称Unity原样移植。


A2候选实测否决：虽A1→A2滞后下降，运动终点对停128提交的差P50/P95从2.46%/6.23%恶化到3.22%/10.50%，单跳亦恶化，故撤回该32K allocation/生产改动，不用它掩盖源头。原candidate输出保`.local/validation/scgi-convergence-post-fixed`。原共享moments暂保，真正反馈问题继续定位。

R11第三轮已证实**合并残留错误**：query hit 的instance ordinal写入bounce request.source，随后representative validator按物理槽读，原场景ordinal0..7对应physical1..8；数值证据为512提交175个rank1的real全0，每帧淘汰再生。修复在既有receiver publication内增加4N精确reverse目录（header.word3为字偏移，不占semantic identity）；estimator现有binding8从raw lineage转同immutable snapshot，identity_for取record lineage，bounce.source用reverse slot，完整producer→consumer同时切换，无额外binding/buffer/截断；ADD4N字节和一次顺序CPU目录写入，仅scene publication变化时更新，不上传112N空记录。普通Raster request仍物理槽，query内部仍compact，不改全局GpuScene编号。


R11搜索预拒绝候选未采用：cell AABB球/receiver-plane完整保守资格虽通过边界/large/tilted/thin独立数值，但跨run探索总GPU pass时间无可确认收益，生产撤回；不引入运行时选择分支。保持完整27cell资格并如实付ADD，未来优化须同输入paired测量。最终结果与未达标范围只见执行§17。


## 17. R12 固定世界点估计与搜索成本（2026-11-01）

用户明确授权不加模糊/历史/采样，按真实固定点误差修输送。基线b9ff02d5，在原scene同84个长期稳定代表逐提交捕获raw/A0/A1/A2与hemisphere/connection分量。独立f64三角形重放匹配实际单跳raw，光源发射池重连接存在强长尾；同2条半球样本下命中点next-event estimation离线green均值RMSE0.04640→0.01177，平均raw variance0.3683→0.1462。不能据离线结果直接称GPU改善。

研究复用pbrt-v4固定`b4ce9687e6c695f5582997c61b0c66cf064bdb4a`/Apache2.0 `cpu/integrators.cpp::PathIntegrator::SampleLd`：hit→选择完整光源/PDF→SampleLi→BRDF/cos→可见性→delta完整权重；纯行为Reference，复用本地Gather既有CDF/point-spot入射/finite endpoint与Native diffuse facts，非逐行复制pbrt框架。独立表达把punctual支路整体替换为每hemisphere hit一个CDF光源、原hit shaded normal/diffuse/underlayer/material AO一次、point/spot原radius/range/角衰减、exact shadow query与物理miss/unknown。环境/emission/physical/authored directional/previous-A0 continuation不变；full fixed hemi N归一不按成功数缩分母。pool/proposal/reconnect ABI、dispatch、owner与公开lightSamples/connectionSamples一并退休，不留production A/B。hemisphere attempt serial按真实N推进，abort不推进；transport配置epoch切换不混旧数值。

Cost Card：删除192×lightSamples pool、两轮closest查询（光源发射/重连）、两轮radiance准备/reduce、其uniform与bind组；新增每实际半球hit至多1个CDF选择及endpoint阴影（用既有shadow compact队列，与directionals同窗）。hemi2/connect2不变为hemi2+每hit1shadow，不增加估计积分方向；opaque时替代同数量的material closest reconnection为geometry anyHit，零hit不发shadow。无新persistent pixel/history/binding/submit；最多hemi×(physical+directionals+1)候选，整数工作与bind/admission在创建前核。0/50/100%hit按真实compact发0/0.5H/H punctual shadow，完全不响应光源的BRDF/cos可跳；缺页/overflow失败必须保留。阴影capacity不截断、多光/VT/MASK与完整生命周期同单元验证。

搜索优化必须同一world/topology/previousNumeric/path输入做配对GPU时序与逐bit结果比较；先改变数据读取/执行方式，不能扩大plane、删bin/cell或用A2反馈换速度。画质复测固定点truth/多跳raw趋势与原相机30move/128stop，仍有残余则如实记录，不以coverage或平均变亮替代验收。


R12时域候选（需运动指标裁决）：fixed raw→A0→A2表明低频bootstrap变化被单cohort方差压制。独立数学对比的是short/long两个均值，而非raw-cohort与mean；对相同白噪声输入，差值滤波器方差系数 `g=(1-s)/(1+s)+(1-l)/(1+l)-2(1-s)(1-l)/(1-sl)`，现s=.91/l=.995得到g=.0401079114。候选仅将drift的标准差改为sqrt(rawVariance*g)，相同0.91/0.995/0.25和count/seed/failure/epoch，未增加历史；新元数据/dispatch/buffer为0，ALU常量折叠。由于真实QMC/自回归并非独立白噪声，不能直接假设最优或源等价，必须看静态噪声/同pose运动与真实bootstrap；若更差撤回，不调整阈值以通过。


R12候选裁决：A0+A2同时缩放drift方差虽然motion P50/P95降到0.46%/1.76%，fixed单跳A0 RGB RMSE由0.00858恶化到0.01830、bias0.00210→0.01309；改读previous moments反而RMSE0.06749/bias0.04754，均撤回，不能以运动更快接受偏置。最终A0完全保原source-derived统计；仅A2输出端用上式均值差方差，既有A1/A2中间量不反馈transport。fixed同输入A0保持不变且A2误差下降，运动收益较小但P95/最大变化降低。当前不声称解完多跳slow convergence。

独立参考修正：此前R10/R11 C++ shadow误用普通closest，没有检查原triangle CastsShadow；新reference严格只在shadow过滤该标志、transport保持完整surface。旧reference与数值仍保存，不能追认为先前物理误差有效。新point-only和full参考分离，不拿错误truth判断更亮就一定偏置。


## 18. R13 提案：SCGI执行架构复审与重构（2026-11-01）

### 18.1 范围、事实等级与不变量

提案时用户只授权重新审查和设计；后续已授权并实施R13-Q，实际映射/验证与原失败见执行§19.6；R13-S已另获授权。源码基线为`bc50a6398d1328c959c13d8373aa3defaf910293`及当前Sponza示例/诊断工作树；本节不恢复旧owner，不改变采样/质量，不把设计中的类型或产品说成已存在。详细基线见[性能诊断](../performance/2026-11-01-sponza-integrated-audit.md)；步骤/停止点只维护在[执行§19](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#19-r13-执行架构重构提案2026-11-01)。

结论不是“禁止场景射线”，也不是“换一个大batch”。当前成本来自三层相互独立的问题：

1. **执行域不匹配**：完整all-active任务被串行排成许多1024-ray窗口，重做count/route/bin/material/reduce；冻结等工作量实测确认损失。
2. **遍历物理表达偏离donor**：parent-return反复读取父/子节点、多个物理shard串接、每次命中做descriptor搜索；与成熟栈式child-pair traversal不同。高访问量已测，但“每种改造分别占多少ms”尚未分离。
3. **本地支持/通用能力增加真实工作**：完整Native/VT/MASK，continuation邻域、A1三维邻域、half field和Native严格重建等。它们不能靠关掉恢复源速度；先保语义降低执行税，表示/质量替换另作有证据裁决。

**锁定的比较合同**：同原模型/262267三角形、材质/曝光/灯、voxel/focus/K/Q、all-active、hemi2、完整directional/physical/punctual NEE、MASK、normal-map/coat-underlayer/material AO、VT需求和原half场/4tap+miss recovery；Gather开关能力保留。世界transport只读immutable previous A0，A1/A2不反馈；fixed-N、失败整cohort、不截断身份、unknown不当天空、真实零合法、attempt serial/abort规则不变。默认不开更多history、不冻GI、不改bounded64、不稀疏更新、不加blur、不换SDF/粗几何或低精度。基本Renderer/FrameGraph/Native所有权不推倒。

事实等级分开：下表实测来自旧生产链；新栈/布局/协作搜索仅具源码与成本依据，未获得新生产性能；同输入batch重放不能证明其他改造，也不能代替新算法的阴影/质量/生命周期验证。

### 18.2 新鲜证据与误区纠正

复用已完成720p全需求结果，不再重复八分钟warm：GPU span P50/P95=407.90/416.28ms，场景query标签合计P50=289.28ms，hemisphere_hits=38.16ms，A1=12.38ms、lookup=10.37ms，Native=18.42ms；只关闭GI为30.79ms GPU。这不是等质量收益，只定位主要owner。温度86-87C、降频/桌面显存压力限制泛化。

本次新增**诊断计数打开的冻结重放**：`.local/validation/sponza-perf-execution-review-rays/result.json`。在原完整Sponza第131帧捕获21556条真实半球射线，固定场景/VT/Native输入，1024/8192/32768三组轮换8轮，首轮不计；诊断buffer不反馈VT。它不是全纹理需求暖态，不能与前述帧时配对。

| 同一输入，完整closest-query链 | B1024 | B8192 | B32768 |
| --- | ---: | ---: | ---: |
| 实际窗口数 | 22 | 3 | 1 |
| GPU median，含相同诊断计数 | 110.705ms | 26.795ms | 23.904ms |
| host encode median | 0.885ms | 0.225ms | 0.170ms |
| routed ray-invocations，跨两route合计 | 25398 | 25398 | 25398 |
| 节点循环访问（含parent重复访问） | 6637709 | 6637709 | 6637709 |
| triangle tests / MASK coverage tests | 133213 / 1212 | 相同 | 相同 |
| 全result / 18959个实际hit的96B Native结果差异 | 0 / 0 | 0 / 0 | 0 / 0 |

实际1 arena、144物理BLAS shard、2 coverage routes、3 Native bins。平均每输入射线约308次节点循环、6.18次triangle test；不能把node循环等同独立node或由此断言BVH质量差多少。8192到32768只再减少约10.8%该链时间，因此“大batch”只消除一部分损失。当前缺少阴影同输入计数、唯一node/栈深/child load分解、原Unity Compute同机A/B；这些是实施首单元的明确验证，不伪造来源性能。

**已核实重复存储**：`ScgiQueryBlas.acquire`分配并保留静态hierarchy+48B/triangle，`ScgiQueryArena.create/encode`复制它们到arena，同时保留entry引用。账本逐shard静态BLAS=51451132B，shared static arena=51483648B，总query=106130884B。约49.1MiB重复常驻不是页面重定位必须的第二语义副本；它有跨场景共享动机，但当前复制粒度不合适。它对稳态ms的独立影响尚未实测。

**不作错误优化**：Sponza主表面只有3个program dispatch，不是25材质逐个全屏。静止帧没有BVH rebuild pass；不能把重写builder当作已定位的首要提速。shadow的两个candidate窗口交错punctual与sun，不等于其中一个整窗全空；不能因无punctual就删除一半现存窗口而声称等价。

### 18.3 成熟实现取舍与固定来源

本次固定源码和许可都重新读取，SHA256保`.local/research/scgi-execution-review-2026-11-01/manifest.json`；Unity研究文件按既有manifest复核。来源导航在[renderer账本](../porting/renderer.md#2026-11-01-scgi-r13-执行架构复审提案)。

| 来源/固定revision/license | 已读实际入口与保留profile | 决定 / 不采用部分 |
| --- | --- | --- |
| Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694` / UCL | core `Estimation.hlsl::Estimate`、`PathTracing`、`SurfaceCache.cs::Estimate`、`PatchUtil`，URP lookup/upsample，URT Compute `RayQuerySoftware/ComputeRayTracingShader` | **Reference only**：all-active、2sample、single estimator-wide invocation域、closest/太阳/previous cache成立。UCL不复制/逐行翻译。专用MaterialPool/ForceOpaque、单cell、4/6/2随机tap不是本地等能力替代；硬件RT不是唯一源路径 |
| RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a` / MIT，builder保Bullet notice | `dx/kernels/{top_level_intersector,intersector,intersector_common}.hlsl::TraceRays/PushStack/PopStack/IntersectInternalNode`，`fallback_intersector.cpp`；既有Morton/refit/treelet | **选定忠实Adapt目标**：二叉near-first、far-child显式栈、LDS热段+storage spill、TLAS/BLAS切换、closest/any。适配arena offset/精确MASK/finite t/tie/error；不复制NonUniformResourceIndex、epsilon替换方向、D3D封装，不省overflow/未完成 |
| TinyBVH `c9be3103cc9693b456b0a0353927c11cac7d710f` / MIT | `kernels/traverse_tlas.cl::{traverse_tlas,isoccluded_tlas}`、BVH4/CWBVH kernels | **Reference**：实例直接BLAS descriptor、node自带child-pair bounds。不选压缩BVH4/CWBVH为本轮核心：需另一转换/量化/深栈/alpha完整闭包，当前binary已有两child bounds却未正确利用；先修已证实成本，不称宽BVH无价值 |
| pbrt-v4 `b4ce9687e6c695f5582997c61b0c66cf064bdb4a` / Apache2.0 | `wavefront/aggregate.{h,cpp}`、`workitems.h`、`gpu/optix/aggregate.cpp::IntersectClosest/IntersectShadow`及R12 SampleLd | **Reference**：大域typed队列、closest与visibility不同输出、material后分类；本地保R12 NEE，不恢复pool重连。不移植OptiX/CUDA/medium/pathtracer/动态kernel launch；新队列不是PBRT完整port |
| WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT | `surfel_coverageCS.hlsl` cooperative base-cell vote/cache+完整tail，`ShaderInterop_SurfelGI.h`、`surfel_denoiseCS.hlsl` | **Reference**：合作加载空间相近候选且不截tail、output不反馈transport。不是donor整套surfel；不带它的sample/update amortization、radiance clamp、额外a-trous/屏幕history，避免暗降质 |
| GPUWeb `4e829b310ba7381034b93b974eb1a6aabfb464f7` / W3C | `spec/index.bs` feature/limits、compute indirect、usage scope | **规范**：本次读到的标准表面没有RT或GPU生成可变command list；indirect只能提供尺寸，不消除预录命令。无GPU→CPU→GPU控制/新submit，跨workgroup真实依赖用dispatch边界；不假设固定wave/可跨组spin barrier |

选择**完整大域wavefront，但不是每sample都拆一条小管线，也不是一切塞进megakernel**。Unity融合 estimator适合简单专用材质，本地Native/VT/MASK已接近16 SSBO并存在多个program/resource bins；硬把所有材质/lighting/query塞一kernel会产生binding与代码/寄存器笛卡尔积。保留确有全局依赖与program边界的有限stage，消除按窗口反复重建相同事实。最终仍只一套production路径。

### 18.4 本地改造逐项裁决

| 本地owner/机制 | 必要性与实际成本 | 本轮裁决 |
| --- | --- | --- |
| full world query、Product精确cut、coverage certificate | 物理命中和offscreen遮挡必需；Sponza query106.1MB/289ms大标签包含所有查询 | **保**完整域/缺页unknown，不视锥删遮挡物；延迟working set仍只能对未来publication建议 |
| all-active、fixed-N、每patch QRNG/attempt serial、NEE | 源all-active成立；固定分母/失败cohort/R12 NEE是已验证Local数学，不是源原样 | **保**真实L×N，不以稳定/远处/黑值少发样本；不恢复已退休池 |
| parent-return traversal | 避免栈内存但反复node loads；本次663.8万循环 | **替换**成熟显式栈child-pair traversal；新增栈上界与数值对照，禁止未测宣称收益 |
| 4096-build shard、同instance逐descriptor续接 | 控制builder shader规模，不等于合理trace hierarchy；144 shard会被大asset实例串接 | **保物理分块，改变trace root组织**：TLAS leaf直接对应instance×shard，bounds为真实shard world bounds；不顺扫不相交shard；无语义身份截断 |
| descriptor二分/线性查source primitive | 当前TLAS ref只有instance，命中材质阶段重找descriptor | **替换**16B exact leaf-ref→instance/descriptor/primitive range；material分桶携带4B内部descriptor索引，不存hash identity |
| donor node存两child bounds，本地重新load child求union | 布局与算法不匹配，父节点已有足够信息却重复随机访存 | **直接利用**父节点两child bounds；保原f32 bounds、build/refit/treelet；本轮不量化 |
| static BLAS+arena双副本、长期builder scratch | sharing和binding打包混在一起，约51.45MB重复；build-only资源未按last writer退休 | **改canonical page ownership**，build直接入最终arena page分配范围；只保真实共享引用，builder scratch按最后build fence回收 |
| Runtime.queryBatch预留rays/results/payload、重复整域clear | 当前ScgiCapacity按112B×B预留，但直接消费者只用cacheIndirect64B；Estimator另有真实batch；Runtime/Estimator/Filter重复清部分域与lookup零写 | **删无人读取范围**，queryBatch改明确cache/seed args；清除按producer完整写域证明收窄，不删feedback/错误/未写lane初始化。K/H域零写与clear成本单独计，不混成射线提速 |
| 两route，opaque+MASK class/segment | 有限binding实现任意coverage，源helper ForceOpaque不能替换 | **保**完整route覆盖，按完整slice一次route而非每1024重做；无native binding数组假设 |
| Native material bins+VT feedback | 材质/normal/coat/LOD/alpha是真能力；closest accepted约6.9ms、query布局上界16SSBO | **保**现有native graph投影，按Program/resource/source-segment一次分类；anyHit不做diffuse/full hit输出，geometry-only消费者只写需要的几何 |
| 240B path复制96B hit/32B result/64B identity | phase传递有必要，重复大record是执行表达；hemi_hits38ms含搜索，未分配独立copy耗时 | **删重复拷贝**：持有ray/result/hit至reduce，路径只存64B方向/累积Lo/flags/logical mapping，identity按命中publication恢复一次 |
| 每帧light CDF扫描与serial loop | Sponza无punctual，四light pass总约0.02ms；非当前主因 | 零灯通过不可变snapshot确定不生成proposal；light revision不变复用CDF，变化才更新。完整PDF/支持/容量保持，不能缓存不含revision的CDF |
| current dirty/完整11lane/源snapshot/reverse目录 | 防ABA/薄面/材质变更/物理槽和compact ordinal混淆；representative约0.073ms | **保**，不删身份换速度；新支持read-view沿真实publication/fence |
| stable slots、touched claims、rank、同提交bounce分配 | 本地替代ring/defrag避免移动，实际cache单项小于query | **保**唯一topology，不恢复物理defrag；稀疏支持产品由同拓扑派生，不另建cache/history owner |
| previous-only A0、双numeric、失败隔离 | 避免源同UAV读写次序依赖；约128K numeric bytes（K=patch数） | **保**，不改Gauss-Seidel或在本帧消费更新后的A0换收敛速度 |
| continuation 27×9×C、world seed同类搜索 | 源单cell为Local支持扩展，已修多跳缺口；38ms标签不是全归此搜索 | **保数学/顺序/完整候选**，引入只供本帧使用的hot support view；geometry先于identity，无新时域cache |
| A1 125×9、half lookup27×9×C | Local确定性径向支持，不是Unity4tap/6tap；合计22.7ms量级 | **保既有kernel与归一**，改占用掩码、hot/cold读、合作候选加载/完整tail；禁止换回少tap并称同质量 |
| Native4tap+11miss recovery、64B field、snapshot验证 | Local代替源2tap、half代quarter；NativeGI增量约6.7ms非单纯upsample测量 | **保**采样/资格，缩重复source Visibility/guide读取；不从总体Native标签虚构精确upsample成本 |
| Gather paired residual/Gram/source共享 | Local非完整Brixelizer，默认off不解释基线慢；开启时仍大方向域 | **保**全部D/visibility/signed/history，复用同query执行owner，独立验证和计账；不扩大默认能力范围 |
| async prepare/每窗Map+bindgroup+staging | UI render-call漏async，真实encode8ms/estimator4ms；40个accounted buffer/frame创建销毁不等于全GPU对象统计 | 稳态同步encode、准备完成后无await；预建role/resource groups与一次immutable参数slab。不得跨in-flight覆写uniform |
| VT四单页pump/重复owner upload | 约525s精化，9.81GB输入/105MB最终页，独立texture owner问题 | **本轮只保需求完整**并记录cold/settled；多页/owner-local transcoding归Texture专项，不让SCGI拥有loader/VT缓存或独立submit |

### 18.5 目标数据流和owner

```text
GpuRenderWorld / Product lease / Native material publication
  -> ScgiQueryScene: canonical AS pages + exact leaf refs + coverage routes
     (only change/build/refit publishes new immutable scene; no per-frame rebuild)

one command, one world writer:
  anchors -> current representative validation -> cache rank0 maintain/allocate/select
  -> frame-read support view (current topology + immutable previous A0) -> sparse seed
  -> global admitted slice plan (GPU real counts)
  -> hemisphere ray generation
  -> complete coverage-route closest traversal (stack kernel)
  -> accepted-hit binning -> Native diffuse/material hit
  -> transport prepare (Le + previous-A0 continuation, logical IDs unchanged)
  -> per-light-phase compact shadow candidates -> geometry anyHit traversal
  -> deterministic path/patch reduction -> finish cohorts
  -> same-command rank1 allocation
  -> qualify/integrate A0 -> publish hot support view -> A1 -> A2
  -> private half field -> existing lighting directory -> Native at shaded normal
  -> numeric export / submit publication

observer View: no world transport/allocator/A0/A2 writes;
  private anchors/validity/field/Gather only, deterministic A1 reuse per plan.
Gather: same complete query executor, its own logical IDs/history/source lifecycle.
```

职责不新增“万能GI manager”：`ScgiRuntime`继续world/numeric/screen transaction；`ScgiEstimator`改为typed transport队列及确定性cohort reducer；`ScgiQueryScene/Arena`拥有AS canonical storage和immutable publication；`ScgiQueryBatch/Traversal/HitWork`整体替换为一个内部`ScgiQueryExecution`产品接口（提案名），唯一生产query owner供Estimator/Gather消费。FrameGraph只声明trace/material/transport/filter宏依赖和实际buffer read/write，不调shader内部stack。`ScgiFilter`拥有hot支持view构建/重建，Native仍融合着色。所有后续View必须读取同world提交，不重复推进世界序号。

#### A. 真实工作域与有限大slice，不是改一个batch常量

令`U`为GPU selected、`N`为不变hemi数、`H=U*N`；`Hcap=updateCapacity*N`。创建前选可完整承载的物理slice `T`，通常Sponza `T=Hcap=32768`，而非默认1024；它只受buffer binding/总scratch/admission约束，不暗改U/N。H>单binding时按完整物理slice依次处理，不截断。GPU写每slice/每route/每bin的实际xyz indirect参数；CPU只预录`ceil(Hcap/T)`固定上界，没有GPU可变command buffer或readback控制。2D workgroup flatten处理总groups超过一维上限。现有公开`batchRays`作为执行内存分块请求重新定义或退休需同一API/UI/tests切换：不能仍显示1024却内部无视；新能力推导的T必须公开到evidence，并明确不改变采样。若保留该选项就遵守其物理上界，示例默认改为auto execution capacity而非偷偷强制32768。

每slice的ray/result/hit仅一份；closest完成后transport prepare消费result/descriptor并把后续仍需的compact instance、状态、逻辑ID写入64B path；96B hit保持只读到阴影完成。随后ray/result及descriptor sidecar可分别复用为shadow ray/result与ticket→path映射，anyHit不清写hit96，最后reduce只读path方向/Lo。不会为shadow另持一份完整closest队列，也不能覆盖尚有consumer的结果。shader按global logical path `selectedIndex*N+sample`索引，cohort sample seed/serial与物理批次无关。64B path明分16B方向、16B累积Lo、32B完整状态/compact instance/sample/cohort/light映射；不打包截断ID。结果写回原logical ray ID，不以压紧ticket作随机种子。保既有采样加法次序：每path按punctual→physical→authored directionals原序累积，每patch按sample序reduce。T非N整数倍时，跨slice cohort只保存已完成的原序前缀，下一slice继续，最后一个sample后才finish；不能各slice归一后再平均或重复增加attempt。即使shadow在队列中重排也不能用float atomic或乱序sum改变数值。

阴影按**有语义光源phase** drain，而非`path×allLights`巨大中间：每phase最多T candidates，GPU compact只保非零响应且真需遮挡者，anyHit结果scatter回同path，然后按原序增加。灯phase数来自已经捕获的完整LightDatabase snapshot，物理容量空洞不建假光。Sponza没有punctual源时不预录那个phase；不是删太阳或改变样本。所有phase数在bind/work预算中计算，极多灯明拒绝无法承载的profile而不截断。每一个真实global依赖仍分dispatch。

原估计1575dispatch上界替换为`W*(closest(C,M,S)+D*visibility(C,S)+finite transport stages)+world filters`，`W=ceil(Hcap/T)`，C为coverage routes，M为实际Program/resource/source-segment bins，S为物理AS页。命令不与材质实例或patch数量同比。不要承诺“固定十几个dispatch”：WebGPU仍必须编码有限route/bin/segment命令，即使GPU count=0。 以当前完整query阶段分解为保守预算模板，Sponza C2/M3/S1/W1的closest为`2 count/init + 2*(compact/finalize/trace) + 5 bin + 3 material + 1 status =17`，visibility为`2+2*3+1=9`；一次太阳phase、无punctual时，transport本地begin/gen/prepare/shadow-gen/args/scatter/reduce/finish/epochs约9阶段，合计约35次（light revision变更另4，world/cache/filter不含）。这是设计排程账，不是最终kernel数或性能结果；任何为合法binding/usage所需新增阶段必须更新此账，不能省工作凑数字。

#### B. 选定的遍历profile：RadeonRays栈式binary child-pair

保已存在f32 node两child bounds，构建结束验证header实际depth<=64（检查当前balanced rescue是否把非法深度置fault，而非猜测）。一次load当前internal node，立即测试两child区间并near-first；far child只压栈，pop的node仍会用更新best测试它的child区间，不额外压near值到栈改变内存账；不重访父节点、不为near排序再load两个child node。每ray保存world/object-space t语义，非均匀/反射变换不normalize方向。stack只保存node/sentinel，当前descriptor与TLAS返回状态在invocation寄存器内，不把原triangle/source ID塞高位编码。

选64-laneWG、每lane16个u32 workgroup热栈槽=4096B；far-node栈的其余部分为storage spill，**不得照搬donor64-word全局栈后假设TLAS+BLAS总深度<=64**。本地两棵树各可深64，含TLAS sentinel/页root，按`2*64+8=136 u32/ray`保守全spill=544T bytes，先实现checked push/pop和完整spill。lane私有stack区域互不重叠，无跨lane依赖，不在发散循环放workgroup barrier。条件发生溢出视为内部不变量失败/unknown并保整cohort，不能成功miss；合法admitted树必须由深度证明保证不会溢出。新profileshader编译时核storage<=limit，无假设wave32/64。

slab沿本地严格0-direction/finite/无限t规则，不复制donor `safe_invdir`把小方向改为1e-5；运算次序变化在独立axis/parallel/boundary/HDR-scale几何oracle中核对，不能用大容差吞薄面。closest保持完整stable instance/sourcePrimitive tie-break；near顺序变化不得改变同t身份。anyHit只需boolean/status，不暴露任意遮挡endpoint为稳定身份；MASK被拒继续原栈，unknown/fault保留。opaque fast path只在真opaque route，不能套ForceOpaque到MASK。

#### C. shard-aware leaf和canonical AS存储

不为了消灭144shard重新引入大builder shader。物理shard用于编译/build scratch边界，查询TLAS leaf用`{compactInstance, descriptorIndex, primitiveBegin, primitiveCount}`完整16B引用；它的bounds来自该shard真实object root经实例affine变换，不是整个asset bounds。一个instance多个shard是多个精确leaf，剪枝由TLAS完成；不按instance命中后顺扫该asset所有shard。material阶段携带4B内部descriptor index，原32B公共query result/source primitive保持；ordinal不是语义身份替代。

每个node仍f32/64B，TLAS hierarchy尾部的独立16B leaf-ref表存完整引用（Q实施选择，复用同一storage binding）；BLAS leaf保持原source primitive/原几何，不把父bounds需要的存储覆写成ID，也不高位截断。builder reference publication、membership/update key必须同时切换。TLAS capacity改为真实instance×参与shard对数，capability/overflow在分配前核；不是简单沿用source.count，坏case记更大TLAS/重建成本。共享同一BLAS的多个实例不复制triangle/node，只增加TLAS精确leaf/transform索引；`pairs=sum(active instances × that asset参与shards)`必须用实际Product目录计算。三角形48B位置/原meshlet/primitive保留，不预计算压缩edges换数值或复制另一mesh。

最终AS pages为canonical、device+Product+cut持有；**不可变指已发布range**，不是禁止同一page中其它未发布range写入。分配/退回范围由AS owner掌握，不能覆写尚有consumer的range。现有builder用4096容量shader而published shard按真实count紧凑规划，**不能直接假设两者range offset一致**：保一个共享有界build hierarchy/scratch，build后按header/nodes/links/references的真实count范围一次发布到canonical page，随后不保留逐shard源副本；可兼容offset的布局才直接写最终range，不为省一次cold copy制造每shard PSO。必要build临时hierarchy仅一个有界scratch，不逐shard长期留source+copy。多个pages的共享引用与multi-product场景通过AS局部page owner的stable范围解决；range分配直接复用本仓库`gpu/OffsetAllocator.ts`（已采用sebbbi MIT固定revision），不另写allocator、不把AS allocation绑进Loader或几何页池；不能为每scene打包再复制整BLAS。旧publication/pages保最后consumer，更新在candidate ranges（TLAS另candidate），共享static只读；abort未提交range退回、submitted失败隔离。无consumer的page在最后lease/fence后释放，不建无界idle AS cache。估计可删约49.1MiB重复payload，但页碎片/metadata/transition需新账本实算，不把它预先称净省一半query。

#### D. 材质与coverage：保能力，不强行全融合

coverage route继续按opaque/真实Native coverage program/resource/source segment分组，query root与route包围域先做完整保守路由，再stack trace。每slice只一次完整closest traversal链，之后对最终accepted rays一次binning，以`Program+resource identity+source-segment`为key。当前各segment×all bins的空组合可在准备时由真实publication inventory删除；不能根据本帧CPU可见性删bin。

任何MASK候选都保exact geometry/UV/derivative/LOD/view输入、alpha cutoff和双面。为了shader binding成立，route-specific inline coverage继续存在；不同coverage route的closest按同stable key合并。anyHit只可在某route有真实accepted遮挡后跳过后续，其输出为visibility/status。完整shadow flags、finite light endpoint和未知coverage保留。Native材料只在accepted closest结果求一次；query payload保96B供真实消费者，不对shadow强写无人读取的96B。

storage binding账：当前closest最大16SSBO、shadow14；栈不能简单加第17个buffer。先将route count/ID、descriptor sidecar和spill放同一个query-work storage arena，用u32 offset定位，不与INDirect buffer同时绑定；xyz先copy至专用INDIRECT。这样query slot总数不增加；material pass无栈binding。每个确实发生的binding复制/参数copy计成本，不承诺零copy。pipeline layout按阶段真实consumer声明，无需输入则不绑全世界。

#### E. 本帧hot support view：保完整搜索，不再随机读304B原record

当前304B patch把geometry/identity/count/epochs/A0/A2揉在一起；continuation/filter热随机读与writer atomic混在同array。提案新增**可复用的本帧派生read-view，不是历史或通用closure cache**：每slot96B（32B position/radius+normal/plane，48B完整支持11lane+padding，16B slot generation/transport/rank/live）；A0/previousNumeric和A1/A2仍原owner；confidence/maturity/源有效count只在通过资格的survivor读取，不能因hot view没复制它们而改变权重。96K bytes、无像素域新增history。support+occupancy同一只读buffer的两个对齐range，Estimator从10→11SSBO、Filter从7→8、world-seed从3→4，均在现有16上限内；其他seed/Native布局按真实consumer核对，Native不增加binding，Gather仍消费field而不变16SSBO。304B与96B首先是record pitch差异，**不意味着旧shader每probe实际读304B，也不自动减少所有逻辑读字节**；获益假设是geometry-first/cold身份延后与更好的cache locality，必须包含view producer成本实测，不能据stride直接宣称带宽降68%。

cache rank0完成后构建pre-estimator view，只快照current geometry/identity、slot generation/transport和不被seed改变的live/rank；**dirty、effectiveCount、numeric validity仍读各阶段当前owner，不压进旧快照**。world-seed会写A0/统计并清dirty，必须保留这个可观察顺序；后续continuation仍只读immutable previous A0并用各自原valid条件。不得把seed刚写的numeric发布为previous，也不得把只对world-seed成立的资格通用化。rank1分配+A0 integrate后完整刷新post view供A1/lookup；两phase复用同buffer，前者reader先结束。同一frame后续observer不得overwrite尚被前consumer读取的角色；post阶段rank/post有效性仍按当前原owner读取，不能因A2随后写post标志而变成过期view。queue依赖明确，无同dispatch跨组写读。

每空间cell一个u32精确16-bit occupancy（约`4*R^3*C`，Sponza165888B）由当前map产生，build时穷举map16slot并验证slot lifetime，或同cache writer维护；当前选择**单producer full cell-domain build**，避免atomic更新遗漏，cost单列；Sponza每次读`41472*16*8=5308416B` map，两phase约10.125MiB顺序读，另含lifetime校验/165888B mask写，不能只计算mask本身的0.158MiB。它只是候选bit提示，consumer仍查slot/generation/identity/plane/radius/数值。每normal bin的9方向折叠顺序预制16×9表；occupied bits过滤但不改原direction顺序/每cell首合法代表/候选归一顺序。折叠方向可能产生重复bin时也不随意去重，除非独立证明与原每cell首合法规则完全一致。空cell直接退出不读9条map；密集cell最坏加一mask load，不能宣称100%占用稳赚。

A1与continuation先读geometry拒绝，再读11lane。不得用hash/domain token代替精确相等。receiver normal、stored normal双plane、radius、lifetime/version/epoch/rank、nearest fallback、成熟fine/coarse mass全部保持。candidate table/occupancy可能为空只能表示map真空，不能复用上帧过期提示跳过工作。world seed与debug复用相同当前read-view合同；Gather现行world prediction实际来自half field，并不直接读world map，不强加新的support binding或重复搜索，继续消费已经由该view生成的完整field。

half lookup采用8×8 receiver tile WG，完整tile一组；共同base cell/cascade时合作缓存邻域map，所有lane uniform到barrier，背景lane不提前return。cache最多27cell×16bin×8B=3456B的map；phase逐cascade循环。非共同cell走同helper直接读取，**同一kernel内工作分支，不是另一个低质backend**；原候选序、完整tail保留。Wicked只参考共同cell投票/完整tail，不移植其surfels/history/fade。若tile协作ADD在高分歧场景不赚，则不采用该协作候选，hot-view和精确mask不依赖它；无常规低收益税。

Native融合着色保持4tap与11个zero-support恢复候选，half field64B/Visibility witness完全不改。利用既有8×8 Program tile，合作读6×6 half-cell正常tap halo（2304B field；原`(pixel-.5)/2`坐标使8像素tile的4tap并集每轴从-1到4，不是5格），在所有lane分歧返回前装载；radius5 recovery仍完整直接读或完整tile radius5并集14×14 halo按limit成本单独验证，不能只缓存前若干tap截tail。不默认cache全部196×64B造成全tile固定税。源sourcePixel、exact instance、normal/dual-plane判断仍每receiver；SH在shaded normal求值，Gather correction同权。

#### F. 稳态宿主与观测

scene/profile/extent变更时异步prepare所有资源/PSO/groups，完成后正常frame prepare只验证当前snapshot并返回已准备handle，不因每帧`async`包装强制generator多次yield。资源真的未ready依旧推迟/abort，不提交混合快照。mutable frame参数写入预分配immutable-per-command slab，按frame slot与GPU fence轮换或encode-order copy到固定GPU参数；不同frame不可queue.writeBuffer覆写前frame尚未执行的uniform。cache groups key包含world/numeric role/scratch/snapshot/light/VT feedback资源身份，失败/retirement销毁。

新增coarse完整stage GPU intervals（AS update / cache / hemisphere query / material / continuation / shadow / reduce / reconstruction / Native），计时预算不随每个microdispatch膨胀；细timing仅诊断。支持实际H/shadow数、routed/unique node区分、stack spill/max、bin/route空工作、bytes/copies/host active段。默认无强制每帧readback；诊断开关不控制当前工作。内存主表使用同一ResourceAccounting完整owner覆盖并列driver未知，不再把GraphicsContext枚举值当total。

### 18.6 Cost Card与能力边界

以下是实施前上界/取舍，不是性能承诺。`T=32768,K=16384`数字仅本例，所有乘法/对齐、u32 ID、dispatch flatten、total active+candidate+retiring在分配前核。新transient总上限建议32MiB（world transport scratch，非含AS/Gather/screen）；能力不足可选择更小物理slice但必须完整drain，不能降U/N/quality。具体T是能力/字节推导，不是adapter显存猜测。

| 机制 | 新增/删除bytes | GPU工作/上界与break-even |
| --- | --- | --- |
| 大域typed slice | 每ray ray48+result32+hit96+path64+descriptor4=244T；T32768为7.625MiB；cohort96K=1.5MiB；控制/route/bin另算 | sample/triangle/material数不减；删W重复的count/route/bin/reduce和parameter objects；0%命中仍完整trace，0个selected只保有限args/初始化，所有transport dispatch xyz=0 |
| 显式stack | 16×64×4=4KiB WG；全spill544T=17MiB复用closest/shadow不相加；两者合计主scratch约26.125MiB+route/bin小账 | 删除parent返程/child load/反复slab与descriptor搜索；ADD Push/Pop+spill。合法深树峰值额外128个以上word有明确空间，不能只验证浅场景。0/50/100% hit不等于stack压力，分别记录深度/分歧/实际node load；只有frozen全链含spill盈利才切生产，不以donor名称证明；若失败回到设计边界，不自动恢复另一production算法 |
| path去重复复制 | 240B/B path改64B/T且持96B hit/32B result至reduce；不复制16word身份入path | 避免每hit重复192B读写量级；不是说总scratch比B1024更小。raw/cohort加法序保留，无float atomic |
| one canonical AS page | 删除双持的约51.45MB，ADD exact leaf ref16×pairs、descriptor sidecar4T、page metadata/空洞 | 不在每frame复制AS，不加query payload；首次build按紧凑range发布一次，dynamic/refit写候选range，TLAS leaf数上升需测剪枝收益与cold/update成本；canonical页immutable chunk共享会保必要碎片，预算不通过时分更多完整page而不截geometry |
| support96K+cell mask | 1.5MiB+0.158MiB，两个phase复用；至少两遍source读和96K写，mask两phase顺序map读10.125MiB（本例）+slot验证 | 304B→96B record pitch（非整record读取量），11lane只survivor。mask空/半/满分别省大量/部分/0候选map，满额ADD4B/cell；实测含producer必须过break-even，hot-view和occupancy分别消融，任一不盈利就不装进生产 |
| 协作map/Native tile | WG map3456B或normal field2304B，静态pipeline校验总WG storage；无persistent像素产品 | 0%共同cell为vote/barrier税，50/100%复用只减少重复loads，不减合法candidate；`saved bytes/带宽 > vote+producer+barrier`且P95不恶化方可采用。disjoint thin edge/full noise场景必须测 |
| immutable参数slab/预建groups | 一个按frame context数/phase数有界slab，删每frame97参数group分配；opaque query可不建coverage参数 | 稳态JS/GPU对象创建不按窗口增长；CPU8ms不是GPU408ms的主解释，需分别测host主动编码与async墙钟 |
| 整体 | 约+26MiB transport+1.66MiB support相对旧约2MiB estimator和原runtime query scratch，减约49MiB重复AS，尚有route/bin/page/transition未精算 | 不把粗算净余量当admission或4GB保证；32MiB传输预算必须包含route/bin对齐与spill。该值不是截工作预算：大M/S时完整drain更小T并重算pass上界；不能为了守建议32MiB拒绝原本能力可承载的完整profile或裁掉bins。多views仅world writer分配transport，Gather自己另账 |

Query阶段现有16 SSBO不能超：新栈/sidecar复用query-work arena binding，INDIRECT args独立copy；writable ranges与storage/indirect usage分开dispatch。各stage的uniform/sample/storage纹理完整清点，Native仍零新增binding，baseline f32/portable prefix，不依赖subgroup/f16、bindless或RT。大program数/极大source segment数先计算command upper bound和资源，不能无声省route/texture/geometry；overflow返回明确failure而非裁掉实例。

0/50/100% selected、hit、MASK接受、map占用、共同cell各自独立，不混成一个“命中率”。表中优化若理想100%都不赚直接拒绝；平均盈利而最坏高税的候选不能常规hot path，需静态/局部工作条件或不采用。不会为凑净收益把新增必要能力关闭。

### 18.7 生命周期、原子切换与完整验收

- 单Renderer command、原submit owner；没有本帧readback控制、私有queue submit或GPU跨组spin。新scene/page/ray scratch都进入实际FrameGraph依赖/账本。
- CPU只prepare immutable scene/plan，GPU数量/accepted/bin产生工作。cache/writer仍同world唯一，observer View只读；Gather使用新query的所有closest/anyHit/geometry-only消费者同一切换，不能留下旧Traversal被部分消费者调用。
- pre-submit abort：不推进sampleSerial/角色/CDF版本/页可共享状态，丢候选写并保最后有效快照；retry保相同logical随机序列。submitted failure：不回滚GPU已写状态，不将failed cache/page标成ready，隔离至loss/recovery。
- slot lifetime/transport/instance/material/VT mapping/scene epoch、physical↔compact reverse ID完整跨owner。release/resize/disable/scene switch/view release必须持全部已编码未提交和已提交consumer，fence后释放canonical page/scratch/receiver lease。profile变更把旧/新峰值一并admit，不先破坏旧publication换内存假通过。
- producer→payload→Estimator/Gather→Filter/Native全部连通后一次切生产ownership；立即删除parent query、旧240B path、per-window参数group、重复静态AS副本依赖；不得做永久legacy/candidate开关。研究重放允许临时两kernel，同一输入证明，不进入production。

验证分三类，不互相替代：

1. **执行等价**：冻结相同scene/VT/rays，old/current与新kernel交替；opaque/MASK+reject继续、closest stable tie、shadow casts/finite endpoint、geometry-only/source IDs、完整Native96B/feedback集合、0/1/max count、非整窗、multiple segments/arenas、深TLAS+BLAS/spill。same expression改调度逐bit相同；浮点slab不同次序则另以独立f64交点/边界数学确定合法差异，绝不宽容差掩漏遮挡。shadow不以anyHit任意endpoint逐位相等，比较status/visibility、必要stable closest语义。
2. **支持/统计**：同world/previous/paths/anchors，所有11lane依次扰动、max-u32/ABA、rank/thin/parallel、cascade边界/negative坐标、非恒定SH/HDR/valid-black、exact候选顺序/weight、world seed/Native full/stripe/remap/Gather；occupancy/read-view producer成本算在timing内。A0/A1/A2/attempt和多跳Jacobi数学不改，原84固定点truth和move/stop数字只作受影响回归，不拿旧错误reference。
3. **新production整合**：新鲜build、原完整Sponza720p全需求冷/满cache/运动、Cornell fixed点、多View/Gather/所有effect组合、resize/释放/取消/abort重试/device recovery；1080p单独完整admission/transition检查，原OOM保留直到同路径通过。分别记录GPUspan、全stage、host encode、dispatch/copy/clear、真实ray/访存计数、owner active/candidate/retiring峰值、thermal/driver；不重复未受影响全库oracles、不缩场景过验收。

本次方案不承诺60FPS或GTX1650Ti4GB满效果。即使消除query大税，SSSR/AO/AA和Native基础仍约30ms级；“能否达到目标分辨率/响应/画质”由新链完整实测回答。若已选栈式query完整合法实现仍不盈利或支持表示本身需换算法，保原失败和证据，停在单元边界修订该决策，不能继续堆patch/blur/history，也不能偷偷恢复旧production owner。


### 18.8 R13-S 实测裁决后的生产设计（2026-11-02）

本节替换§18.5E中尚未验证的物理表达选择，不替换原支持数学。实际结果/原失败在[执行§19.7](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#197-r13-s-支持搜索与重建执行2026-11-02)。最终**不采用96B slot hot read-view，不采用合作27-cell LDS缓存，不新增Native tile/guide缓存或更小halo**。它们仅留在隔离诊断候选，生产无A/B开关；不能因为已写提案就强行增加不盈利producer。

生产采用`ScgiSupport`的current cell occupancy，单独runtime scratch product，布局为`4*R^3*C`字节精确16bit occupancy＋storage-aligned96B filter参数。每lane遍历16个map entry，只有完整slot range/live/generation匹配置位；每cell完整覆写，不需全buffer clear，不存dirty/effectiveCount/numeric/post资格。rank0 cache完成后build供world-seed与continuation；rank1完成、qualify/integrate后重建供A1/field；observer只建private产品、不写世界或推进serial。此产品不是history，queue顺序保护pre/post复用，abort丢命令、resize/retire/loss沿runtime原fence闭包。SSBO world-seed3→4、Estimator10→11、Filter7→8；query和Gather最大16不变，Native零新增binding。

`scgi_support_bin`统一原16bin×9direction折叠，仍按原direction顺序访问、每cell首合法代表、原权重与浮点归一顺序。occupancy只跳过经当前map证明真空的整个cell；非空cell继续原slot/generation/full11lane/双plane/normal/radius/nearest/rank/epoch/maturity/valid-zero检查，不用hash、不减邻域、不改单cell为少tap。未用occupancy位重排或去重，防止改变首合法者。continuation仍读immutable previous A0，seed刚写的numeric不成为previous；A1/A2/half/Native/Gather数学与history未改。A1/field/debug继续共用原重建函数；Gather消费同half field，不重复world搜索。

Filter参数改一次immutable-per-command upload、ordered copy到同support product的独立uniform范围；有限4×physical segment role组缓存完整world/scratch/anchor/field/numeric/receiver资源key，避免逐segment/window新group与unbounded retired resource持有。uniform与occupancy storage绑定不重叠，真实绑定offset/size由plan统一定义；support构建只绑定occupancy范围，无storage写与uniform读usage重叠。

**Cost Card（最终选择）**：新增每View165984B（SponzaR24/C3：mask165888B＋96B参数，对齐256），无96K=1572864B read-view、无新屏幕history；world writer每帧2次648WG×64占用构建，每次顺序读取5308416B map＋存活entry的live/generation随机校验、写165888B，2dispatch/2有限group、无原子/跨WGspin；observer1次。consumer每合法cell新增1个mask load，空cell省9个map/bin/slot检查，非空不省必要候选；满占用最坏只增税。实际producer合计约0.420ms P50探索值（非固定预算），密集压力约1–5%额外成本保留，不宣称全占用也盈利。0/50/原需求/合成满占用分别实测；break-even是这些已计producer的同输入区间，不能由stride直接推断内存带宽收益。常用稀疏域显著净盈利；满域高税的96B/LDS候选已拒绝。未根据本帧CPUreadback选择工作。

### 18.9 R13-I 集成执行与尺寸域退休（2026-11-02）

本单元不改Q/S算法、采样和效果profile。`ScgiRenderer.prepare`用同一生成器执行闭包：资源/程序确实未准备时才yield，稳态直接返回Frame；同步throw及异步reject仍进入同一Renderer abort/retry。Native GI pipeline与representative program同样只在真实缺失时返回Promise。没有第二套fast-path owner或本帧readback控制。

Gather的368B参数按设备uniform alignment放入每command独占slab。完整参数域上界为`S² + S*ceil(P/PB) + (S+L)*ceil(Q/B) + S + 1`，S为screen segments、P为probe容量、PB为probe batch、Q为source容量、L为完整shadow phases；每条参数仍保存原camera/previous matrices/receiver sizes/first/count/phase，dynamic offset不改变着色数学。一个queue.writeBuffer在提交前上传整块不可变数据，buffer lease未完成前不复用；正常Gather bind group只按segment/history/source/texture角色创建，不按窗口创建。全部probe/source/query/NEE窗口仍编码执行，不增加batch或更新周期、不少任何方向/样本。WebGPU dynamic uniform offset与queue ordering沿既有GPUWeb规范pin，本地glue不称新算法移植。

尺寸变化使旧像素history在新域不可用。先按各owner最后fence退休FSR3/Native Seed/Native Surface/SSSR/SCGI View屏幕资源，再准入替代分配；保留SCGI world/numeric与query AS。该显式尺寸cut后abort/retry不能读取旧尺寸history，非尺寸普通帧的publication atomicity不变。completed transient cache在extent epoch变化时立即清理；active/pending lease不提前destroy，fence后obsolete epoch不回缓存。同尺寸、多View交替不触发逐帧清池。没有同步GPU等待、独立submit或质量降档。物理OOM仍受系统commit/driver heaps影响，不能把逻辑账有界当4GB可运行保证。

多View中先编码的canvas可能遇到后View冷准备跨RAF，已取得的swapchain会过期。因此仅multi-View canvas和既有viewport使用View私有color暂存，全部准备完后在同command末尾取得当前canvas texture并呈现。单View full-target保持直接输出，普通借用GPUTexture亦不加copy。私有输出计入`View/output`、按lastFence退休，target仍借用。GPU device loss允许最终销毁被stranded的GpuScene mutation；live-device destroy仍拒绝pending mutation，不以回滚已提交GPU状态冒称恢复。

成本：steady sync删除无条件microtask，GPU bytes/ALU/dispatch零变化。Gather slab以512B stride计，Sponza720/1080为204288/456192B/command；相对368B独立record有alignment ADD，但替代数百buffer/staging/write/copy和数千窗口组，测总CPU/GPU而非以字节宣称收益。extent retirement新尺寸首帧有一次fence调度延迟，删除无效旧像素资源与新分配重叠，steady零额外dispatch/scan；活跃GPU lease仍是必要峰值。multi-View canvas每View新增`W*H*bytesPerTexel`及一次完整读写present，1080 BGRA为8294400B，单View为0；这是正确性必要ADD，不冒充性能优化。完整GPU计时为独立诊断两query marker与16B resolve/readback，无遗漏SCGI/Gather；详细逐pass只作小窗口归因，不混入粗计时P50/P95。

R13-I强引用复核补充：`GeometryQueryInstanceSnapshot`在immutable copy提交后保copied标志但不再持encodedCommand；`ScgiQueryScene`在拓扑copy编码后放updateSource、build fence后放buildCommand。`GPUCommandContext`在全部submitted/failed或aborted通知完成后清空观察者、signals与已释放临时数组，last-fence未来仍由实际reader闭包持有，不能提前清除失败通知或资源退休。这删除查询快照→已关闭command→各View frame/旧allocation的强引用保留链，不改变GPU工作。SSSR把其原实际texture/buffer创建、退休/释放接入既有ResourceAccounting，registered总数不再遗漏该大owner；borrowed Native输出不重复记账。旧GraphicsContext subtotal仍显式标为subtotal，不当renderer总量或driver驻留。

R13-I在途容量：FrameGraphResourceManager统计本command唯一physical lease（不按logical alias重复），GPUCommandContext加上command private transient，提交时传给FrameCoordinator；512MiB只是overlap准入上界，不是图像/样本工作预算。正常2/3帧上限与此上界取交集，空队列始终允许一个完整frame，即单帧大于512MiB也不丢工作。pending bytes＋上次同链实际descriptor footprint超过上界时只等原fence，完成后coalesced唤醒；不新增submit/readback，不降低采样/分辨率/Gather period。首次未知footprint按既有slot准入，extent首帧已通过尺寸退休避免旧域重叠，记录首新frame大小后后续受限。稳态无新GPU bytes/ALU/dispatch，仅CPU有界求和；最坏全场单帧吞吐可能因无法CPU/GPU并行降低，但避免多份数百MB scratch叠加触发paging/OOM；实际收益不能用较低inFlight数代替GPU实测。

R13-I overcommit实测更正：720p约200MB/1080p约451MB是两帧池合计，真实per-command lease分别约100.19MB/225.50MB；最终overlap上界选256MiB（不是512MiB）。720双帧约200MB继续并行；1080每帧完整225.5MB，第二帧等上一帧完成，不再形成451MB fence-retained叠峰。512MiB初值仍允许1080双帧，已被原路径OOM反例否决，失败artifact保留。首次未知domain的必要单帧分配仍不承诺在任意系统commit下成功。
