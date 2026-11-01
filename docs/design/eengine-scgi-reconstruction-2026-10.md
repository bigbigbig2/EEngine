---
id: eengine-scgi-reconstruction-2026-10
state: current
verifies:
  files:
    - engine/src/render/gi
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/render/GPUCameraState.ts
    - engine/src/render/ViewContext.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/surface/SurfaceV4.ts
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
---

# SCGI 重构设计：空间缓存、源行为与紧凑重建

## 1. 决策与边界

2026-10-31，用户接受重新设计和大胆重构，要求先生成设计与执行两份文档，步骤按实际工作量划分。本设计与[执行计划](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)是本轮SCGI唯一详细依据；初次交付仅文档；随后用户已授权分阶段实施并提交。实施状态、验证和失败只记执行文档。

源码基线 `fae4e16b21309ba70e4e6dc7ca65e63d349efb24`，叠加本聊天示例/UI和诊断工作树。依据是[源码对照与GPU诊断](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md)，不是旧文档的“已完整移植”措辞。原SCGI设计/执行转历史，保留原失败与通过范围；未完成的SCGI-10不追认为完成，其仍相关的质量、容量、生命周期责任由本计划接续。

**目标：重建源行为可解释、低固定税、适合WebGPU的完整SCGI生产链。** 恢复成熟算法必要机制，修本地语义冲突；允许重构GI内部ABI、资源和执行，不为保住现有类而保留旧结构。显著改善现有效果与成本是工程目标；达到或超过源实现需要实际证据，不是文档承诺。

**three.js只提供测试场景，不是算法、画质或性能基准。** 不把点光阴影、背景、材质、曝光的非GI变化算成本轮收益。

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
