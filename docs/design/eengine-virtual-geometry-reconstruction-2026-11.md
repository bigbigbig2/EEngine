---
id: eengine-virtual-geometry-reconstruction-2026-11
state: current
verifies:
  files:
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/CanonicalGeometry.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/GeometryCoverageError.h
    - engine/tools/asset-core/src/geometry/CookedGeometryDomain.cpp
    - engine/tools/asset-core/src/product/DecodedGeometryProduct.cpp
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/asset-core/include/eengine_asset/GeometryCookRecipe.h
    - engine/tools/asset-core/vendor/meshoptimizer
    - engine/tools/web-geometry-cooker
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/tools/offline-package-io.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/src/assets/geometry-product
    - engine/src/assets/web-cook
    - engine/src/assets/codec
    - engine/src/assets/AssetRelease.ts
    - engine/src/loaders
    - engine/src/scene
    - engine/src/gpu
    - engine/src/framegraph/BufferUploadPlan.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/render
    - engine/src/shaders
    - engine/src/material
---

# 虚拟几何重构：产品语义、层次可见性与有界几何执行

<a id="geometry-c-20261112"></a>

## 2026-11-12：闭包 C，GPU 前端的有序执行

C 在 A/B 之后仅优化既有 View selection/packet 执行。保持 SSE、完整 node/group/cluster 集合、缺页 demand、预测 HZB/当前帧恢复、拒绝 arena 溢出 fail-open、透明/light-view/Query、原提交/中止/fence 生命周期。无 recook、额外 submit、同帧读回控制或软件光栅。只在测试保留 pre-C 基线及被否决候选。

**来源与边界。** Solstice MIT `c6338e110ad08c8287496fc00428355b224b02fa` 的 `crates/solstice-render/src/vg/culling.rs::CullPipelines::record` 在一个 compute pass 内编码 seed/advance/indirect process/finish，`shaders/vg/cull_control.wgsl::advance` 生成独立间接参数；本地仅 Reference 其执行组织，保留 EEngine 原节点 scan、Group 分工、HZB 与完整产品语义，不声明整个算法移植。依据 [WebGPU usage scopes](https://www.w3.org/TR/webgpu/#resource-usages)，compute 的 usage scope 是单次 dispatch；begin/advance 的三组 pipeline layout 包含 writable args，indirect consumer 的两组 layout 完全排除该绑定。同一 dispatch 不同时 writable storage 与 indirect，跨 dispatch 有序依赖由 WebGPU 实现。

**Cost Card。** 每个 batch、每次 first/recovery、D 层遍历：原 D+2 个 selection compute pass 与 D+2 次 12B copy，候选变 1 个 pass/0 次 copy；dispatch 仍为 2D+4 个，访问节点和输出工作不减少。复用原 48B 参数 scratch，新增 persistent GPU bytes=0、ALU/samples/atomics/barriers=0；写参数由原 tasks header 转到 scratch，不额外写两份。新增一个稳定 bind group/producer layout；producer layout 的 storage binding 上界从 12 到 13，仍在既有 device 16 档内，创建资源前显式检查。queue/header 保留原保留区及全部计数，scratch 在有序 packet copy 后复用，最后 reader/fence 退休不变。

0/50/100% 有效 node 工作时，省的编码 pass/copy 数相同，但收益只来自编码/验证/执行边界；计算占比高时趋近零收益，不能推导整 Renderer FPS。工作组大小、lane 数、原子聚合、共享位掩码和 packet hash/packed loads 都先比较完整输出和 timestamp；满 Group 回退或没有足够整链收益的候选不接生产。packet 的 count/prefix/emit/finalize 原阶段与独立 pass 保留，不能把旧同 pass 负结果覆盖为成功。实际取舍和测量见[执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)，来源映射见[账本](../porting/renderer.md)。

<a id="residency-a-20261112"></a>

## 2026-11-12：闭包 A，误差需求与按资源替换

范围：在B现有事务、Product/Query/反馈布局上，改变需求排序和容量压力下的替换；不改SSE、选中页面集合、源页、cook或C的GPU前端执行模型。生产链为`selection_group_error`→dense request/usage→原Snapshot冻结/多窗口→延迟CPU Scheduler→真实Stage失败→共享池候选/分配预检→普通帧撤销→原fence→原Stage/发布重试。

优先级采用成熟来源的线性投影误差比例：`ceil(256 * projectedError / max(targetSSE,1e-6))`，夹在1和调用方16bit ceiling之间，强制完整实例饱和至ceiling。本文不采用附件建议的log编码：log值的2倍并非误差收益的2倍，不适合后续OUTBID比较。main/shadow/query/predictive类别仍独立于16bit数值，原flags低16bit现在是优先级上限；默认仍65535。只复用已计算的Group error，不改变LOD接受条件。FLT_MAX/近面及饱和意味着高于约256倍SSE的请求会并列，这属于16bit传输表达边界，不代表完整收益无损排序。

first-writer mask仅决定身份和count的唯一writer，所有竞争者仍可提高同一记录的priority。原32B/page缺页+usage布局及frozen bank不加列；packed字用CAS合并`max(low16)`与`OR(high flags)`，避免直接atomicMax整个packed字被高位flags挡住数值更新。无需workgroup/subgroup/global barrier，也不增加dispatch；后续pass才读取身份。Snapshot abort/reset/epoch/完整性沿用原owner，未用CPU控制本帧可见性。Scheduler待处理页与Residency驻留bid使用两个2秒span的最大值，不将某次近景高峰保留到操作终身；这是保守的2～4秒窗口，非精确滑窗。

共享池替换先排除activation/pinned、Query lease/intent、仍有resident依赖的祖先、requested retirement与进入页的全部resident祖先。先取无当前使用的旧页，再考虑严格较低类别或同类别显著较低bid的页；predictive不能竞价换出活跃视图。同类别进入bid必须至少为**全部被替换页bid之和的2倍**，避免一个高bid被重复花在多个小页上；低类别仍按类别优先，让步行为与原Scheduler一致。候选在类别/bid后以保留成本每字节排序，最后按完整generation/page身份稳定打破平局，不再按Product注册顺序分配牺牲页。

只有真实Stage失败且已有完整反馈cert时才执行规划。分配预检复用OffsetAllocator的size-class、物理邻接、node余量及free合并规则，检查四个bank是否至少有一个连续区间能放下raw payload、Lease数上限，以及resident descriptor/topology两个域；总字节足够不等于可分配。不在GPU使用中试分配/释放真实lease；预检是只读CPU计算。若整个可负担候选集合仍不能使完整请求可分配，则不退休任何候选；否则用单调prefix搜索只释放足够完成本次分配的前缀。这里是保守贪心前缀，不是寻找全局最优组合的knapsack算法；碎片分布不合适时可能拒绝另有组合可行的请求，不以扩大CPU搜索或强制淘汰来隐藏这一边界。已请求/在途退休lease也计入未来空间，一次delayed pump至多执行一个完整计划，后续轮询先等原fence，不预占可见地址。没有足够价值或资源时明确limited/qualityTargetUnmet，保持pending，不冒充收敛，也不把正常竞争拒绝或未提交退休等待变成120次分配失败的终止错误。

**2026-11-13 完整Zorah后的吞吐纠正。** 上述单进入请求的exact-fit仍控制所有活跃bid竞争，但不再让已经确认不用的旧页也逐页跨普通帧/fence回收。若至少一个进入请求已证明完整可分配、没有任何pending retirement，且有多个verified blocked请求，可把exact plan扩展为有界unused reserve：只追加`category=0 && priority=0`的stale页，活跃predictive的category虽为0但bid非0，不能混入。root/Query/依赖/时间保护及`canRetire`先过滤；按既有keepScore/byte和完整身份排序。目标bytes为本轮blocked真实raw payload和，夹在原publicationPayloadBytes内，页数受publicationBatchPages及blocked数量约束；单个不可拆exact plan仍保留原边界。已有pending capacity时不扩展；pending释放后先由原Stage尝试消费，空间够则不再回收。不是多次花同一bid，也没有为并行进入页虚构allocator reservation。

这一reserve为原未使用空间回收的Local吞吐组织修正，fixed-slot donor可在`install_ready(limit)`一轮处理多个到达页，本地变长lease/fence不能照搬其即时slot覆盖。Cost Card：GPU持久bytes/ALU/samples/dispatch新增0，额外退休mapping/Readiness和后续重新需求的IO是真实成本；一次压力规划额外O(U log U)排序及O(U)临时引用，仅追加到原8MiB/128页与实际blocked需求内，不在正常无压力帧执行。0%unused时不改善活跃竞价吞吐且多一次有界检查；50/100%unused时多个页共享一次发布/fence，不能从页数推导线性加载倍数。不是全局最优批量分配，活跃页竞争仍保守逐计划；实际Zorah与fence语义结果归执行记录。

保留时间单独按monotonic elapsed time归一到60Hz tick：2 tick最小安装/空闲保护、8 tick预测与reload迟滞、60 tick短期重读、32 tick频率半衰期。frame index仍负责已完成反馈证书和最近使用的身份比较，epoch、View身份和GPU fence不换成时间。取样时间为延迟消费时，尚无每条GPU请求的独立时间戳，保守延长保护；不把completion frame伪装成GPU源使用时间。thrashBytes纠正为实际refetch raw payload，旧固定262144B不再用于变长页的字节统计。

Cost Card：新增每个活跃operation三个number、每个既有history五个number；无新增持久GPU bytes/dispatch/submit。每次selection竞争多一个atomicLoad及仅值上升时的packed CAS循环，first-writer统计原子仍在；其最坏竞争成本需真实GPU观察，不称免费。无分配压力时不建替换候选或预检。压力下设R为驻留候选，K为可负担前缀：CPU O(R log R)排序、O(log K)次只读预检，临时O(R+K)引用/Set，预检只遍历释放区间及其空闲邻接，不扫描整产品页域；既有heap/allocator/leases继续唯一ownership。0%可替换为额外规划税且明确denied，50%/100%收益取决于进入页真实画质价值、重复IO及释放后fit，不能从2倍阈值推导加载速度或FPS。新增replacement attempts/denied/waiting/plans/pages/bytes/limited和毫秒驻留寿命用于区分这些情况。

来源固定Solstice MIT `c6338e110ad08c8287496fc00428355b224b02fa`的`shaders/vg/cull.wgsl`、`streaming/residency.rs::{ask,asked,find_outbid,find_victims}`、`streaming/mod.rs`60Hz clock；属于Reference加本地变长池适配，未声明完整Solstice residency移植。其固定slot、band借用及kept-view专用语义不适用于EEngine，不能省略这些后声称忠实移植。来源与本地映射见[账本](../porting/renderer.md#geometry-residency-a-20261112)，测试与局限见执行记录。

<a id="publication-b-20261112"></a>

## 2026-11-12：闭包 B，Stage 到 Effective 的批量发布

范围是既有 Product/Query/GPU ABI 上的发布组织，不改 cooked bytes、SSE、需求优先级或淘汰算法。`GeometryPageScheduler` 已认证页面 → 受上传和隐藏字节信用限制的 Stage → 同一 runtime 的联合预算选择 → `VirtualGeometryResidency` 精确 Readiness 规划 → 所有 Product 的 metadata 一次 staging 上传 → 普通帧提交/中止 → 原 fence 退休。payload 在 Stage 已写入不可见 Lease；发布统计的 payloadBytes 是本批解锁的有效 payload，不能作为本批 metadata 上传流量。

默认联合软目标为128页、8MiB解锁payload、64KiB metadata、2048个metadata region，仍受真实shadow context的damage/triangle work预算约束；主视图missing、camera cut及超时沿用原urgent规则，50ms不是主视图固定限速。单个不可拆页可以超软目标，不能截断Readiness传播；退休撤销也不能被软预算阻断。完整Readiness展开后超目标，用二分搜索选择能容纳的最大page prefix并重算，不用减半后留下可用额度。增加映射只能增加可生效组，已退休页仍物理不可用，因此此处patch数量对prefix单调。上界是已准入的Product图与当前受保护的resident集合，不承诺单页最多2048 patches。

Scheduler隐藏Stage默认上限为两个硬上传预算，按`uploadCost`计信用；核对A时明确其当前值是raw payload，未包含独立resident descriptor/topology写入，不能将16MiB称为全部GPU上传流量上限。后两者由原共享heap固定容量限制，A的替换预检也逐域核对。反复poll而没有普通帧提交不再无限Stage。公共直接Stage保留既有显式物理准入，其已隐藏字节也抵扣后续scheduler信用。提交/撤回/generation取消释放scheduler Stage信用；abort保留隐藏页与信用供重试。metadata归同一runtime收集，所有resource observer在copy编码前安装；编码失败中止整帧，CPU/GPU地址不能半提交。

`BufferUploadPlan`按buffer分组；无重叠时按地址排序，仅拼接完全相邻的真实字节，重叠buffer保留原写序。Page Location的32B连续记录可合并；96B控制记录中的4B flags保持离散，禁止补写间隙。单次uploadRegions仍一次queue.writeBuffer，跨Product则从各自一次变成整个批次一次；相同metadata字节下减少连续区域的copy次数。没有新shader/pass、全表重写或私有submit。

Cost Card：R regions、U upload bytes、P待提交页。新增CPU O(R)引用/region plan及无重叠时O(R log R)地址排序，仍只分配一份U字节packed数组；GPU bytes增量0、dispatch增量0，copy由R变成连续run数C。理想全部连续C=1，完全离散C=R；0/50/100%可合并收益分别为`-H / .5*(R-1)*copyEncodeCost-H / (R-1)*copyEncodeCost-H`，H包括分组/排序。复杂scatter不采用：4B flag加offset至少双倍传输且新增dispatch/synchronization，当前没有足以证明break-even的真实成本。发布更大不是必然更快：actual metadata bytes/region和shadow damage共同限流，集中验证观察吞吐与长尾。

无预算溢出时只做一次Readiness规划；溢出时额外O(log P)次候选图遍历和最终prefix规划，临时状态逐次rollback，未扩成持久cache。隐藏Stage信用限制尚未提交的展开上传工作，不等于整个GPU bank/metadata预留容量；公共显式Stage仍按原物理预算准入。新增等待统计使用最近64个已完成样本：verified到Stage、首次分配失败到Stage、Stage到提交；这些区间存在重叠，不能相加成总加载时间。readLatency仍包含读取、验证和准备，不能当独立物理IO/解码时间。

来源：Solstice MIT固定`c6338e110ad08c8287496fc00428355b224b02fa`的`streaming/mod.rs::merged_runs`为连续更新参考；本地不移植其吞间隙写法（无完整CPU shadow bytes）、直接queue写和192页默认值。具体映射见[来源账本](../porting/renderer.md#geometry-publication-b-20261112)。实施与实际验证只见执行记录。

## 1. 决定与适用范围

2026-11-07。本文是新的 Geometry 设计 authority；实施状态只见[执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。本次文档编写没有实施代码、cook、构建、测试或启动浏览器/GPU。起始 HEAD 为 `04e32ee9018f100df8c7360e13f81e453af5f56f`，工作区已有 213 项改动；这些改动及其既有验证不能算作本文的实施结果。

2026-11-08 性能纠正：同一工程连续覆盖归因、调度、容量、HZB、执行与离线约束，不按原 A/B/C 停顿交付。271ms 首遍选择、26.84ms packet 输出及 13.17ms bin 计数证明既有执行没有实现目标成本；本轮撤销全量 clip/owner 与 triangle scan，保留三范围、完整 cut、descriptor、8B refs 与 ABI5。

本设计完整替代[上一版 Geometry 设计](eengine-geometry-cook-runtime-reconstruction-2026-11.md)的未来目标。旧执行记录、固定来源、真实失败与实测保留。全局不变量仍由 [Native Shading](../architecture/native-shading.md)定义；Scene/Model/Instance 的用户语义、图像/VT、材质编译和各效果自身的历史 owner 不另造一套。

用户要求的一、二、三、四全部进入同一次重构：

| 决定 | 新闭包 | 撤销的生产依赖 |
| --- | --- | --- |
| 一：拆开边界语义 | donor LOD metric、当前 Render bounds、Exact Query closure 各有独立产品与验证 | coarse meshlet 为包住 fine group 而扩大 Render bbox；查询后代范围反向污染 LOD metric |
| 二：提前拒绝不必要工作 | instance → spatial node → group → cluster 的预测遮挡、拒绝 frontier、同帧 current-HZB 恢复 | VG 先完整展开、复制 final 后才做遮挡；只接 early reject 而没有恢复 |
| 三：重定义属性与约束 | authored/generated 来源、soft metric、Protect、Lock、材质/接触/拓扑分别建模 | 将生成 normal 当 authored seam，所有属性 protect，同位置 normal 差异一律 Lock |
| 四：重建工作与执行产品 | unique resident cluster 描述符、紧凑 View 引用、有界 resident indexed pulling packets、独立最终像素身份 | 40B candidate/final 双队列、桶补齐、部分顶点缓存 miss 后重新拉源角点 |

这是 producer、格式、运行时、全部直接消费者与回收的一次切换。允许施工中暂时断链；稳定边界只留一套生产 owner。不会把新前端接回旧 40B 工作表，也不会为旧测试恢复退休产品。

硬件目标按实际能力与工作集分档。60FPS 对应 16.67ms 整帧，可作为产品预算；本文没有新运行时 FPS、新 cook 时间或“接通即达标”的承诺。RTX 2060 SUPER 的 8GiB 专用显存是有限资源，共享 GPU 内存不计作等速预算。

## 2. 证据、根因与不能推导的结论

### 2.1 当前证据范围

| 证据 | 已证明 | 不能据此宣称 |
| --- | --- | --- |
| [架构审查](../../.local/geometry-upstream-architecture-review-20261107-01/report.md)及其 [bounds 抽样](../../.local/geometry-upstream-architecture-review-20261107-01/bounds-sample.json) | `GeometryCooker.cpp:439–443` 把 fine group 范围合入每个 coarse meshlet；24 页、3686 meshlet 样本的非叶 bbox 大幅扩大 | 对角线比例等于过绘、驻留或 FPS 倍数；样本代表全包无偏分布 |
| [最终生产结果](../../.local/geometry-gpu-execution-20261107-01/report.md) | 建筑 27.22FPS，GPU command mean 37.536ms，其中 draw 25.734ms、Product 展开 1.433ms、主准备 0.794ms、Surface 2.292ms | draw 是纯光栅时间；同步 render CPU P50 0.8ms 是总进程 CPU 时间 |
| [真实 cut 归因](../../.local/geometry-raster-attribution-20261107-01/report.md) | early 650443 meshlet，44,864,748 有效面、56,363,456 桶补齐面、169,090,368 角点；meshlet 内唯一顶点累计 38,693,378 | 实际硬件 VS invocation 数、全场唯一顶点数、未来必然工作量 |
| 同一归因实验 | indexed 生成 4.22ms + draw 10.11ms，depth 相同；全量 clip cache 不划算；提前背面版本漏 1 像素，失败保留 | 只看 10.11ms 推算生产 FPS；把 1 像素容差放宽后启用；13.77ms bbox 实验是算法性能下限 |
| 358M 子场景旧 cook | 43m43.58s 包含发布/统计/独立验证；LOD 准备 229.07s、组装 464.54s；源 358,189,766 面、展开 2,826,094,368 面、包 11,011,057,413B | 全部 43 分钟属于 simplifier；旧阶段耗时自动代表后续已改代码 |

上述生产结果绑定 source SHA256 `a079aa8de39e5e902c1145cbe7c36cc64ce96fbfec4d1e57ecca751e461461eb`、output SHA256 `3e8affef07dfcb70b34b2952f2139beeb6bde8a4477028a654545b099dc2cf47`。持续 FPS 是 30 秒窗口，timestamp 是另外的 32 帧窗口，不能把不同窗口拼成同帧分解。

### 2.2 关键源码与纠正

| 当前入口 | 当前事实 | 新处理 |
| --- | --- | --- |
| `GeometryCooker.cpp::ComputeBounds/ClodOutput::Append/BuildGeometryHierarchy/ValidateLodBuild`，94、127、159、437 行附近 | 当前几何范围、fine closure 与 donor metric 被再次合并；验证甚至要求 coarse meshlet sphere 包含 fine group | 删除这种合同，分别生成三种范围；验证迁移到正确产品 |
| `src/product/DecodedGeometryProduct.cpp::BuildQueryProduct`，65、120、158 行附近；`GeometryQueryProduct.ts:178` | Query 从 group bbox 起步，再递归并入后代；后代包含关系是必要语义 | 保留 Query closure，取消与 Render bbox 的共享字段 |
| `PackedVisibilityPass.ts:514`；`virtual_geometry_work.ts:131`；`temporal_occlusion_work.ts:41` | Product hierarchy 的 previous HZB 被显式关掉，后端用扩大后的 meshlet bbox | 替换完整可见性闭包；不能只把 `previousHzb` 改成非空 |
| `GltfImporter.cpp:289/317`；`GeometryCooker.cpp:494/522/542` | 无 NORMAL 输入也生成 normal；normal 权重 0.5、全属性 protect、部分 normal 差异硬锁 | 来源与角色显式编码，保留着色 normal，改变不必要硬约束 |
| `GeometryCooker.cpp:549–551` | ErrorClamped 已开启，误差传播 merge1/add0 | 保留；不再当作尚未修复的问题或未来收益 |
| `GpuMeshletRasterWorkAbi.ts`、`MeshletWorkCandidate.ts`、`NativeRasterWorkPartitions.ts`、`FrameGeometryVertices.ts` | 每帧 40B work、candidate/final、count/prefix/scatter、有限准备与 miss 路径 | 整体退休，必要语义迁入新 ABI 与新 owner |
| `GpuVisibilityKeyAbi.ts`；`FrameProgram.ts:385`；`NativeSurface.ts:615` | key 为 24bit frame-work-slot + 8bit local primitive，纹理 `r32uint` | 改 key 与所有 pixel/temporal consumers，解除对临时工作表寿命的依赖 |

本子场景 809 个源 primitive 都只有 POSITION。约 993 万 locked vertices 中还含开放边界、非流形、方向异常与接触约束，不能全归因于生成 normal。13,502 terminal groups、约 248.2MB decoded terminal payload 也不等于实际去重后的 root pinned 页字节。

根因是错误范围和约束产生额外细化，拒绝发生太晚，每帧表示重复，末端缺少索引复用。硬件差异影响绝对时间，但不能解释这些额外工作。原估算 `37.54 - 25.73 + 14.33 ≈ 26.13ms` 冻结了旧工作量和其他阶段，并非重构的性能上限。

## 3. 固定来源与采用边界

核心文章 [Billions of triangles redux](https://zeux.io/2026/09/30/billions-of-triangles-redux/)已在前一轮审查阅读全文，包括附录和脚注。本文沿用该研究，来源采用状态不因设计而升级。

| 固定 revision / license | 具体入口与本地映射 | 采用方式、保留与差异 |
| --- | --- | --- |
| [meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT | `demo/clusterlod.h::{clodBuild,clodBuildHierarchy,clodLocalIndices,clusterize,partition,lockBoundary,simplify,boundsMerge,boundaryArea,dilateBorders}` → shared Native/WASM cooker | **继续直接依赖**；保分组、动态边界锁、WithAttributes、累计误差、终止/空输出、全部 roots 和显式 foliage profile。只改本地输入合同、callback 与产品；不改成 WithUpdate 后声称同算法 |
| 同 meshoptimizer pin，MIT | `src/meshletcodec.cpp` 中 `meshopt_encodeMeshlet/meshopt_decodeMeshlet` → 页 transport 编解码与 Worker | **拟直接复用 codec 内核**；单独版本/tag，逐 cluster 局部拓扑与现有属性精度无损往返。不是现有 codec2 的别名，不改变 position 精度 |
| 同 meshoptimizer pin，MIT | `src/indexgenerator.cpp::meshopt_generateProvokingIndexBuffer` → 无 primitive-index 档的 page-ready 派生 draw topology | **直接调用 CPU/WASM 内核**，保 valence/rotation、唯一 provoking vertex、非 provoking remap 和 `V+T` 上界；不每实例/每帧重算。GPU packet 编码 resident alias 索引，VS 从同一 resident topology 恢复 local vertex；不另写简化版 provoking 算法 |
| [NVIDIA vk_lod_clusters](https://github.com/nvpro-samples/vk_lod_clusters/tree/20352f04a5bce46938ca63871c1389b0fac921fa)，`20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0；meshopt 衍生头 MIT | `src/scene_cluster_lod.cpp::{storeGroup,buildGeometryLod}`、`src/scene_gltf.cpp` 的实际属性 bits → 三范围与 authored 输入合同 | **参考并适配语义**；实际 cluster bbox 与 `clodGroup.simplified` metric 分离、`partition_sort=true`。不复制 RT/CLAS 布局；不采用副本人工 terminal group 作为单 root |
| 同 NVIDIA pin | `shaders/traversal_run.comp.glsl::{processSubTask,processAllSubTasks}`；`traversal_run_groups.comp.glsl::main`；`traversal_reject_clusters.comp.glsl::main`；`traversal.glsl::{queryWasVisible,queryClusterWasVisible,rasterBinning,testForTraversal}` → View 前端与 reject/recovery | **拟按两遍 profile 适配**；保预测拒绝、frontier/mask、current-HZB 恢复、互补 LOD、缺页粗层。WebGPU 用有限 wavefront dispatch；不移植设备地址、固定 wave、persistent 全局轮询 |
| 同 NVIDIA pin | `render_raster_clusters.mesh.glsl` → unique-vertex 与实际 triangle count；`renderer_raster_clusters_lod.cpp` 的 multipass 编排 | **参考执行原则，本地 compute + indexed 集成**；不能继承 mesh shader 片上输出。上游本身保留通常更快的 multipass，不假定 persistent 是高性能前提 |
| 同 NVIDIA pin | `scene_cluster_compression.cpp::{compressGroupTriangles,decompressGroupTriangles,decompressGroup}`；`docs/streaming.md`、`scene_streaming.cpp`、`stream_update_scene.comp.glsl`、`stream_agefilter_groups.comp.glsl` | **参考**解码/上传分离、请求/使用标记、先 payload 后 location、完成后回收。上游主要 RAM→VRAM，HTTP/HDD/Worker/lease 由本地补齐；上游动态预算之外的粗层在本地总账内 |
| [nanite-webgpu](https://github.com/Scthe/nanite-webgpu/tree/b9cd33f65bb3cdba0464717e0fa621d330d2116f)，`b9cd33f65bb3cdba0464717e0fa621d330d2116f`，MIT | `cullMeshletsPass.wgsl.ts`、`drawnMeshletsBuffer.ts`、`rasterizeSwPass.wgsl.ts` | **仅对照**；重复实例的“十亿面”不证明大 unique 资产流式能力。不采用全 leaf×instance 预分配、降低 depth/normal 精度或 billboard/impostor 替代 |

保留现有 Zstd `f8745da6ff1ad1e7bab384bd1f9d742439278e99`（BSD-3-Clause）、OffsetAllocator `3610a7377088b1e8c8f1525f458c96038a4e6fc0`（MIT）及既有 notice，不重写这些内核。新增本地内容是产品/身份、WebGPU packet、容量分批和磁盘流水线，不能称 NVIDIA 整体移植。

文章的原始 glTF 压缩只减少源读取；clustered LOD、属性误差与驻留、foliage 面积、meshlet transport、CPU 解码、GPU 消费分别计成本。ErrorClamped 的 996→678MB 是文中驻留量结果，不是本地 FPS。作者 7950X 16 核 Eco 的约 3m45s 与本机 i7-11700/SATA HDD、独立验证和发布范围不同；RTX 5070/Vulkan 的时间不能移植为浏览器 WebGPU 承诺。

## 4. 唯一 owner 与目标数据流

以下新类名是目标职责名，实施时允许贴合现有目录命名；不得由此保留两个相同职责的 owner。

```mermaid
flowchart TD
  Source[源闭包与 authored 属性] --> Session[Offline source session / bounded Native workers]
  Session --> Canonical[Canonical + attribute provenance + source identity]
  Canonical --> Clod[固定 clod 内核]
  Clod --> Metric[LOD metric / refine DAG]
  Clod --> Render[Render bounds / payload]
  Clod --> Query[Query closure / exact correspondence]
  Metric --> Product[G5 + Q5 产品与目录]
  Render --> Product
  Query --> Product
  Product --> Release[OEGPACK6 / shards / 独立验证 / 原子 release]
  Release --> Provider[CPU provider / shared reads / Worker]
  Provider --> Residency[Device Geometry Residency]
  World[Application World / 持久实例列] --> GpuWorld[GpuRenderWorld 增量发布]
  GpuWorld --> Snapshot[冻结 Frame Geometry Snapshot]
  Residency --> Snapshot
  Snapshot --> Frontend[View hierarchy / compact references / rejects]
  Frontend --> Packets[有界 resident index packets]
  Packets --> Raster[首遍 HW raster / depth / key]
  Raster --> HZB[current HZB]
  HZB --> Recovery[拒绝 frontier 恢复]
  Recovery --> Packets2[相同 packet owner / 恢复 raster]
  Packets2 --> Winner[最终 depth + VisibilityKey]
  Raster --> Winner
  Winner --> Surface[Native Surface / material / motion / effects]
  Snapshot --> Shadow[独立 light-view work / VSM]
  Residency --> Exact[Exact Query / picking / GI]
  Surface --> Fence[最后消费者 fence]
  Shadow --> Fence
  Exact --> Fence
  Fence --> Residency
```

| 唯一 owner | 拥有 | 明确不拥有 |
| --- | --- | --- |
| Offline compiler coordinator | source session、任务依赖、计算/内存/提交信用、CAS 与 publication 事务 | GPU 或 View；不按小任务启动整个工具链 |
| shared Native/WASM Geometry cooker | canonical→clod→三类 bounds→Render/Query 产品与稳定来源对应 | 世界成员、View demand；不再有第二 TS 简化内核 |
| Asset provider / Loader | CPU 描述符、locator、共享读取、传入 priority/signal、可释放 content lease | 长期 GPU buffer、驻留 pins 或 frame submit |
| Scene / ModelAsset / InstanceSet | authored 成员、可复用内容身份、变换、显式材质/阴影字段 | 页就绪与每帧可见性 |
| `GpuRenderWorld` + `ScenePublication` | 稳定 instance slot/lifetime、增量列、材质绑定与提交快照 | 按 View 重建世界；页缓存策略 |
| Device Geometry Residency（整合现有 `VirtualGeometryResidency`、MultiRuntime、BytePool 的内部职责） | 每 device 的产品/页/描述符分配、pins、group readiness、map、退休与 device epoch | 应用世界或具体 pass 顺序；不得再留第二共享 Product owner |
| View Geometry Execution | 一个 View 的 traversal/reject/ref/bin/packet、capacity plan、HZB history 与帧事务 | 源模型寿命、全局世界或 effect histories |
| Shadow Geometry Work | light-view/dirty VSM domain 的选择与 packet 参数，借用同一驻留与执行内核 | 复用主视图 cut 代表阴影；额外几何副本 |
| Query Directory / WorkingSet | exact source cut、closure、query demand 与 query reader pins | 主视图 SSE/cull；为渲染预取全部 Query |
| Native Surface / 各 effect | 最终 key 的属性恢复、native material；各自 history 与失效 | 临时 packet 的长期引用；统一全效果 history/cache |
| FrameGraph / FrameCoordinator | 宏依赖、编码、单次正常 frame 提交、commit/abort 与最后消费者 fence | shader 微调度或当前帧可见性 CPU 决策 |

多 Scene/View 在同 device 共享 immutable 产品与物理页，分别持有 lease/pin 和 world namespace；跨 device 重建 GPU 资源。最后一个 View 退出只释放该 View 的需求，不能销毁别的 Scene/Query 正在使用的资源。

## 5. 离线输入、属性与 clod 产品

### 5.1 Canonical 与身份

Canonical 新版本保存源 POSITION/索引、source vertex/primitive occurrence、材质域、接触/空间切边标签，以及每个属性的 `authored/generated/absent` 来源与生成策略。材质域不是材质实例；实例 override 经现有 appearance profile 表达。源 NORMAL 缺失时仍按确定的原着色策略生成，不删除 normal、不自动改成 flat shading。

身份分开：`SourceClosureId` 绑定源闭包/选择；`CanonicalId` 绑定规范化数据与 provenance；`GeometryRecipeId` 绑定 donor pin、约束/误差/foliage/cluster 参数；`GeometryProductId` 绑定实际控制目录及 decoded Render 内容；`QueryProductId` 绑定 source correspondence 和 closure；encoded block hash、physical shard hash、ReleaseId 分别另计。仅换 transport 不假装几何改变，仅换算法也不能复用旧 cook ID。

实例稳定 ID 和 source primitive occurrence 不截断到局部 GPU 位宽。GPU slot 是运行时地址，不能当跨产品或跨帧身份。

### 5.2 属性与约束矩阵

| 内容 | 简化 metric | Protect / Lock | 输出与质量合同 |
| --- | --- | --- | --- |
| POSITION | donor object-space geometric error，ErrorClamped | 动态 inter-partition boundary、真实接触/切边等必要 Lock | LOD0 保源数值；coarse 变化由 recipe/误差表达 |
| authored normal | soft appearance metric，起始保现有 0.5 权重 | 真实 authored 硬 seam 用 donor Protect；确需禁止移动的接触/拓扑条件才 Lock | 保 source split、法线方向、镜像与 normal matrix 语义，不把所有 normal 差异升成 Lock |
| generated normal | 仍保 soft metric，起始权重 0.5 | 不仅因同位置生成 normal 不同就 Lock，也不加入全属性 protect mask | LOD0 与原生成策略一致；coarse 仍携带选中属性，本轮不偷偷改成 WithUpdate/重新平滑 |
| UV / tangent sign / color | 按实际语义与单位归一化后传权重 | 关键 UV seam、tangent handedness、离散域用 Protect/域边界；不将连续值全部硬锁 | 保纹理导数、tangent handedness、alpha 与材质域；half/oct/unorm 精度独立验证 |
| material/contact | 材质域先分域；contact 为显式拓扑约束 | 跨材质/接触/空间切边保必要约束 | 不跨 domain 合并为错误表面；不误用实例材质 ID 增加几何分裂 |
| 开边/非流形/退化/方向异常 | 遵守 donor 合法输入及 PreserveFolds | 普通开放轮廓交给donor边界collapse；独立空间切口/真实接触/非流形/方向冲突保持Lock，所有side一致 | 无法简化即完整 terminal，不用人工 root 隐藏源覆盖 |

边/顶点口径分开：sourceOpenEdges/sourceNonManifoldEdges/sourceConflictingEdges是边数，sourceLockedVertices/contact是顶点数；不得相减冒充独占原因。当前未实现逐顶点原因交集账本，不宣称已具备。normal 权重、UV 尺度、Protect 与 Lock 均进入 recipe；不以 weight=0 作为默认加速。

### 5.3 clod 与 cluster profile

继续直接调用固定 `clodBuild`，保 `clusterize → partition → lockBoundary → simplifyWithAttributes → boundsMerge → output callback` 及原版多 terminal/空输出/无法继续分支。终止 sentinel 按 donor 表达，不把极大误差乘尺度导致 Inf/NaN。`clodBuildHierarchy` 只建立空间加速树，不是可绘 LOD 父节点。

新生产起始 profile：max vertices **128**、max triangles **128**、group target **16**、hierarchy fanout 8、`partition_sort=true`。64v→128v 的理由是旧真实 cut 平均约 59.5 顶点/69 面，vertex 上限先饱和而 triangle 利用不足；需要让索引复用与实际输出计数受益。group16 保细粒度流式，不盲抄 NVIDIA RT 倾向的 group32。min triangles、split/failure ratio、ErrorClamped/Permissive/PreserveFolds 沿用已核对语义并显式写入新 recipe。

这组参数是明确起始决定，**尚未被证明最优**。实现收口只比较少量有依据的 64v/128v 与 group16/32 产品统计和实际总 GPU 成本，不做大规模参数搜索；在同质量合同下选择一个默认，不能并存两套生产算法。runtime ABI 支持 counts≤128，参数选择不会再迫使所有消费者改位宽。

Foliage 保固定 donor `boundaryArea/dilateBorders` 的显式 profile：接受拒绝条件、miter 限制、coarse 双面 proxy 标志和移动后范围更新完整保留。LOD0 不移动；coarse 移动后失效的 source vertex 对应不能冒充 exact。不会给所有材质开 dilation，也不用 alpha/MASK 语义变化掩盖覆盖损失。普通几何缺块、LOD 轮廓误差和 foliage 面积/覆盖分别报告。

### 5.4 三种范围的规范

| 产品 | 生成与聚合 | 消费者 | 禁止事项 |
| --- | --- | --- | --- |
| `LodMetric` | 一组 `clodGroup.simplified` 的 support sphere + 累积 error；只在序列化边界做一次必要 outward f32 canonicalization；内部 metric 沿 donor 合并 | group 正向 SSE、coarse cluster 对 generating/refine group 的反向 SSE；metric spatial tree 的保守误差早退 | 用 tight Render bbox 代替；把 Query closure 合回；同一 group 在正反两端不同 rounding |
| `RenderBounds` | 每 cluster 由最终已存位置（包括 dilation）计算实际保守 AABB；group 为当前成员 cluster union；spatial node 为该树叶的 Render union | frustum、预测/当前 HZB、packet 保守拒绝；asset Render envelope | 要求每个 coarse cluster 包住 fine group；用 Query bounds 做 raster cull |
| `QueryClosure` | 独立保存当前 proxy 范围与所有可达 source 后代的 union；exact leaf 保源表面范围；按 DAG postorder 求值 | exact ray/picking/GI，Query cut/coverage 验证 | 用主视图粗 cut 或 tight Render bounds 替代后代；删除 descendant containment 验证 |

目录允许同一空间拓扑有 `metric` 与 `render bounds` 两套列，不再让一个 sphere 同时扮演三种语义。Query 若共享 refine ID，只共享身份和 DAG，不共享错误的 bbox 字段。

互补判断的规范形式：令 `p(g)` 为同一 View/LOD anchor、同一 metric 与 conservative scale 下的投影误差，`ready(g)` 为原子 effective readiness。fine group 仅在其正向条件满足时参与；coarse cluster 对 refine group 的保留条件为 `!ready(g) || p(g) <= SSE`，细侧为 `ready(g) && p(g) > SSE`。等号只归一边。终止 roots 保完整集合，空间树根不能作为它们的替身。

非均匀缩放/剪切继续用保守矩阵范数、对象坐标到世界误差与中心舍入界；正交/透视/近裁面/LOD anchor 从同一 View ABI 读取。Render AABB 变换与误差 sphere 投影分别实现，不能共用错误的距离半径。

## 6. 格式、页面、发布与必要 I/O

### 6.1 格式升级与解耦

目标格式升级为 **OEGPACK6 / Geometry G5 / Query Q5**；Canonical/LOD checkpoint 同步升版（当前 OECAN002/OELOD001 不冒充新 provenance/三范围产品）。内部 CPU/Worker/WASM 协议按实际布局一起升级；Instance ABI 仅在字段真变时升级，不为版本编号整齐而改动。

G5 控制目录包含 asset 范围、全部 terminal roots、metric、Render spatial forest、group→cluster、cluster→refine group、group→page bundle、source/material 域和布局版本；可以按 asset/空间子树分目录 shard。bootstrap 是每个被准入 asset 的**全部 roots、其完整 payload bundle、必要材质/格式/目录依赖**，不是“第零页”。

Q5 保存 Query closure、exact leaf/source occurrence 与对应关系，以及它需要的 G5 payload locator。Query 可以复用 exact Render leaf 的位置/拓扑，不重复存一套几何；Q 页不再被迫与 G 页一一对应。正常 render 只读 G；exact Query 单独请求对应 Q 与 exact G leaf，不能用主视图 LOD 顶替。

### 6.2 group 原子就绪与物理顺序

逻辑 group 不因 256KiB 物理目标页而被错误拆成不同 LOD 单元。通常一 group 在一页；超出时分成有界 bundle 的多个 payload segment，group 的 `ready` 只有在所有必需 segment、描述符、格式和依赖都发布后置位。禁止只发布半组 cluster 后撤粗层。bundle 超过 capability/预算则在资产准入前明确失败，不能静默截断或改 SSE。

`partition_sort` 的空间顺序贯通 group 序、page packing、physical shard 和 Range batch。按 asset/cohort、LOD tier、空间邻近打包；bootstrap 单独邻近，不因打包夹带大量无关页。极少数大 group 的 bundle 连续写入。content hash 用于身份/认证，不再用“hash 小文件散布”承担运行时物理邻近。

flat locator 描述 shard、offset、encoded/decode lengths、codec/profile/hash；offset 在 Native 为 u64，JS 只接受安全整数范围。目录查找不为每个 hash 访问小文件。Range 合并有最大间隙、最大窗口和取消粒度，分别计返回字节/解码字节/overfetch；不推断实际盘读取。

### 6.3 transport 与精度

新增有版本的 `meshopt-meshlet` 拓扑编码，再按页选择 Zstd 后压缩或 raw；小/不可压缩页有唯一解码协议内的明确 raw tag。复用 donor meshlet codec，不把 stride4 vertex codec2 当同一种格式。所有选择由真实编码后长度决定并计入 recipe/transport identity，不靠“压缩必快”的假设。

固定 `meshletcodec.cpp::encodeTriangles` 会循环旋转 triangle corners，不能把 codec 往返误称原始索引字节相同。writer 直接调用原 encoder/decoder，比较原三角形的 cyclic permutation，保存必要 inverse rotation（最多2bit/triangle，交给页压缩）；Worker 在认证 decoded 产品前恢复原角点顺序。这样保持原 winding、primitive ordinal、source barycentric/Query 与 Surface C/X/Y，而不改 donor codec。新增这次小范围离线解码、rotation bytes 与 Worker restore 线性成本都计入 transport；若总成本/大小不赚钱，明确 raw/Zstd tag 仍满足同一 decoded 合同。

默认 position 仍 f32；normal oct16、UV half、color unorm 等沿实际已有属性 profile 分别列明误差。无损拓扑/字节压缩、现有属性量化、重排和几何简化四类分别验证。新增位置或 UV 有损量化不混入本次性能改造。

CPU Worker 解码并完整验证一次，再产出 GPU-ready payload 与 descriptor rows；GPU 消费已解码布局，不在每个角点解释压缩流。WASM heap→可转移 ArrayBuffer→GPU staging 的必要复制分别计账；不能把 transfer 当作解码或 GPU upload 的零复制。

### 6.4 离线计算与提交流水线

保留并完善既有 source lease、warm Native pool、sealed extent/CAS 等真实机制，不重新造后台服务：

1. 一个前台 compiler session 固定 source closure/文件 lease、索引与工具身份；warm worker 处理多个 domain。源解析与全文件身份不按小任务重做。可映射/范围读取由同一 source reader 管理，不能虚报所有 domain 只读过一次。
2. 独立信用为 CPU job slots、预计任务新增内存、实际 retained output、commit queue、encoded I/O。simplify scratch 在计算结束释放；输出在落盘前仍计 retained，不通过进程历史 PeakWorkingSet 冻结并行，也不把保留输出漏出账本。
3. compute→序列化/编码→封存 extent→提交依赖队列流水化。队列满则反压 compute；释放 scratch 不意味着输出已免费提交。某 cohort 依赖齐即组装，不等无关大模型长尾。
4. 本机 16 logical threads 允许约 12–14 个有效 CPU 工作槽作为上限起点，按实际内存、提交排队和 I/O 限流，不承诺全部同时占满；禁止 Native 内部并行×外部进程双重超订。SATA HDD 单顺序 writer/有限合并 reader，NVMe 可显式有限并行，不能为“CPU高”制造随机盘竞争。
5. 小任务复用进程/allocator/scratch；共享库 allocator 配置只在安全初始化时设置。任务内无共享 scratch 竞争。大任务尾部按 clod 的合法并行边界处理，不靠任意切开拓扑并丢跨域 seam。完整 source 对应一次生成、紧凑保留，不重建已退休六域/lineage。
6. 提交记录绑定 source/canonical/recipe/tool/extent hash 和完整依赖。恢复只读认证 receipt/产品，不重复进入 import/LOD；缺失/腐败只失效实际依赖闭包。publication 的统计直接消费该次完整验证解码结果，独立 verifier 仍从最终发布物重读。

必要 I/O 下界包括源身份读取、实际 import ranges、checkpoint/产品写读、最终包写入和独立发布验证；它们不同，不宣称都能合成一次。消除的是逐任务重复解析/哈希、临时逐页落盘往返、无 consumer 的 canonical 再扫和重复统计解码。报告 wall critical path、各任务 CPU 累计与逻辑/物理口径，不相加并行阶段耗时。

### 6.5 发布搬运与持久化流水线

`asset-package-planner` 保持唯一布局/locator/root owner；`OfflinePackageIO` 是它的短生命周期 I/O 子 owner，compile、repack、compose 共享同一条生产路径。产品、blob、分片格式和 runtime consumer 不变，不引入第二缓存或旧路径开关。布局先确定所有 shard jobs，物理读取顺序与部署顺序分开；不能为了顺序读破坏 G/Q access unit、bootstrap 或 first-use locality。

- 每 shard 先收集源 extents，按 path/offset 排序，把精确相邻的范围合为至多 4MiB 的读取；不通过无限 overfetch 造吞吐。目标位置连续时直接读入最终 shard buffer，否则用固定 4MiB scratch scatter。单独的大 blob 也分成至多 4MiB 的系统读取。最多保留16个源只读句柄。
- 准备阶段单路、最多两片 staging，与一个大块 writer 重叠。每片上限仍64MiB，默认16MiB；不把13个 cook worker 无条件变成13个磁盘 writer。完整 blob SHA256 与 shard SHA256 均从实际读取的 staging bytes 计算；随后独立 verifier 继续读取所有发布文件，不用写入回执冒充独立验证。
- writer 不逐片等待 sync。最多64MiB或8文件构成一批，最多两批待持久化，总未提交 payload≤128MiB；每批至多2个 sync。前批同步/rename 与后批写入、下一片读取重叠，信用耗尽才等待。独立文件仍各有一次 sync，**减少的是每片同步对搬运的阻塞，不是谎称一次 sync 能持久化多个文件**。若存储内部 flush 仍主导，进一步减少 sync 次数须评估更大物理对象/容器，不能直接删验证或同步。
- locator、immutable root 和 mutable root 同样先持久化内容。所有 shard/locator sync与immutable rename完成→完整验证→`beforePublish`/abort检查→临时 mutable root sync→单次rename切换`release.json`。POSIX额外同步目录；Node在Windows不能承诺目录项掉电持久性，当前提供文件sync、完整依赖闭包与原子命名空间切换，不声称跨平台掉电事务。
- 任一读取、校验、write/sync/rename、callback或取消失败，停止新任务，排空已经启动的读取和提交，关闭包括尚未开始sync的兄弟文件，清理本次随机`.partial`，才释放release锁。已提交immutable依赖允许保留并在重试时重新认证；根切换前失败保持旧root可读，不清旧包/CAS。原子rename是提交点，其后POSIX目录sync失败属于持久性未确认，不能承诺已经回滚；无论旧根还是新根都只引用完整已验证依赖。

Cost Card：除现有全量 locator/布局元数据，payload live staging≤2×shardBytes，加固定4MiB读取scratch；默认≤36MiB、64MiB shard档≤132MiB。待提交信用是磁盘/打开文件信用，不是额外保留128MiB payload buffer；最多16个输出句柄、16个源句柄，独立校验阶段不与写入阶段重叠。metadata编码缓存另受256×512KiB locator上限约束。正常目标是每片一次大write、每个相邻run一次read，短写/短读可增加调用；仍保留两个SHA与必要最终读回。新税是 extent排序 `Σ O(n_shard log n_shard)`、不连续目标范围的scatter复制、至多一片ahead；极小包主要受metadata持久化成本影响，不能承诺提速。`readMs/writeMs/syncMs/renameMs`是可重叠的累计等待，不能相加当wall；planner另报layout/payload/metadata/verification/root五段wall。

来源：NVIDIA固定revision `20352f04a5bce46938ca63871c1389b0fac921fa`、Apache-2.0，`src/scene_cache.cpp::saveCache` 预计算extent并并行写入映射大文件；`saveProcessingOnly` 用互斥区追加几何并`fflush`。这是局部性/大对象参考，非本地代码移植；`fflush`不能替代我们的持久化合同。文章约3m45s对应16核Ryzen7950X上的处理，不证明包含本项目CAS、shard发布、完整独立验证或等价磁盘落盘。具体映射见[来源账本](../porting/renderer.md)。

## 7. 世界、激活与可信驻留描述符

### 7.1 世界常驻，准备按 asset/frontier

转向CPU采样进一步要求：流式模型加入触发的完整material candidate中，Surface code/layout/profile完全相同的材质只生成一份完整descriptor；publication仅对该descriptor做一次preflight/acquire，参数、纹理、版本、物理binding set和execution bin仍逐材质独立。相同code不同layout/profile不会合并，原registry完整snapshot/string equality与limit校验保留。此项是candidate内编译产物去重，无额外长期GPU owner；临时表最多unique program/profile数。消除的是M×大型shader source构造/UTF8编码/JSON序列化，新增短key/layout/profile查找，真正不同program时退回原完整工作。

Canonical compiler复用依赖既有`StandardMaterial.onChanged.generation`，覆盖Color/LinearModifier组件、数组Proxy UV编辑与资源替换；已关联Texture独立generation以及immutable image/source/contentVersion仍逐项核对。变化时继续完整原始输入快照和数学校验，不用32位hash当相等证明。不可变编译graph的output field身份只计算一次，各次publication仍对各自previous事实生成版本/changed，abort不前进committed版本。只复用CPU compiler artifact，不引入Surface closure缓存/history或shader fallback。相同相机/驻留下的HZB开关诊断不改变production所有权；它只用于排除恢复漏像素，不能替代原始source质量认证。

所有 placement 的 authored identity/transform/Render envelope 留在持久世界。视角改变不删除再添加实例，不重新关联全部材质，不重建完整 source/lease 列表。世界 slot/lifetime、材质绑定、transform、页 map 各自增量版本；一个 page ready 不得提升全世界结构版本。

准备键为 `ProductId + assetId + deviceEpoch`，不是整个 Model，也不是世界块数量。先读取 asset header/完整 root 依赖，深目录按 frontier/目录 shard 准入。一个巨大 asset 的空间子树可独立准备控制目录及细页；这些 subtree 不是独立 LOD 产品，不重新切源拓扑。所有 subtree 共用同一 metric/refine DAG。某 refine control shard 缺失时保持该组 not-ready 并保 coarse；fine effective 发布前必须同时具备其 metric、控制范围和 payload，不能让反向 predicate 读未知 metric。

场景成员只拥有 CPU 内容资格；View/main/shadow/query/preload 分别持有 demand/pin。未准备 root 的可见 asset 明确为 `contentPending`，不能报告“场景完整收敛”。被准入的 asset 一旦开始画，必须有完整 root floor；页面退化可以改变细节，不能掉覆盖。

转向先保住当前所需 roots/已提交消费者，再增加新 frontier。先回收未提交、过期细页/预取与无引用缓存，不能先卸仍会贡献的粗层。新旧两侧 root 同时峰值纳入预算；若当前真实 required root floor 无法装入，则明确 capability/场景不适配，不漏实例伪装加载完成。

### 7.2 resident cluster descriptor

每个 unique resident cluster 只建立一次可信描述符，与 instance/View 数无关。目标 ABI 为 **80B raw-u32 row**，避免 WGSL vec3 隐式 padding；CPU/WGSL 从单一 schema 生成 offset。

| words | 内容 |
| --- | --- |
| 0–4 | payload bank、vertex byte offset、triangle byte offset、packed vertex/triangle counts、format slot |
| 5–9 | Product slot、asset-local ID、group-local ID、cluster-local ID、material domain |
| 10–11 | descriptor lifetime generation、渲染/覆盖/布局 flags |
| 12–17 | 当前 Render AABB min/max 六个 f32 |
| 18–19 | source-map/provenance directory 索引、能力档实际需要的派生 draw-topology 索引（未使用时为明确空值） |

目录/描述符/实际 payload 的完整范围认证在 immutable page preparation 与发布边界完成。View 生成阶段认证 instance↔asset↔descriptor incarnation；角点热路径只做正常局部索引访问，不重复全套 page header/hash/地址解释。错误检查移到 owner 边界，不删除。

描述符 slot 在 frame snapshot 存活期间不得复用。页迁移/池重分配要么保住原地址到所有 reader fence，要么形成下一快照；不能原地修改本帧两遍之间的地址。分配容量、used、physical、effective、pinned、retiring、growth overlap 各自记账。

provoking topology 是按实际 capability 派生的地址产品，cache key 包含 immutable decoded 产品、固定 helper revision 与能力档；它不修改 G5 decoded hash。需要该档时才分配 alias/reorder bytes，属于同一 device residency 的 pins/预算/退休，不成为第二几何 owner。原三角形/source 对应仍是查询与 winner 恢复的唯一事实。

### 7.3 预算与 bindings

完整场景自由移动还要求诊断计数不限制合法队列：`ViewGeometryControl`为80B，前64B的count/status/generation及u32 cluster/node计数偏移保持原义，追加四个u32进位字保存transformed/emitted/selected vertices与emitted triangles。GPU使用低字atomicAdd返回值决定进位，高低字只在普通frame fence后联合读取为精确JS整数；不是u64 atomic，不让本帧选择等待读回。CPU证书仍验证cluster/node的u32命名空间和每batch容量，但不再用`clusterBound*128 <= u32`这个诊断条件拒绝整帧。packet/ref窗口的头长、完整复制、reset、finish copy和主视图/恢复/Surface/MASK/VSM/Query直接WGSL读者由同一ABI更新。新增固定成本每control16B，vertex/triangle累加每次多一次进位比较，只有跨2^32时增加一次high atomic；不增加dispatch、长期owner、几何中间输出或产品字节。

完整Zorah接线要求把CPU内容描述、device共享CPU描述、GPU页、resident descriptor和GPU控制表分别准入。Loader把其描述预算传给同一个`ModelAsset`/`ReusableGeometryProducts`，不在复用层再次用固定32MiB拒绝已通过加载预算的合法产品。`configuredResidentDescriptorBytes`在创建前按device buffer limits及16B对齐校验，进入唯一device pool的共享合同，所有owner存活期间不得变更；heap与产品控制表共用已协商的metadata ledger。描述符不足单独报告`resident-descriptors`，不误报页字节不足；失败创建必须释放此前页banks和metadata reservation，page reader/fence退休语义不变。

64GiB RAM/8GiB显存示例使用Loader/shared CPU描述各8GiB、Query CPU缓存4GiB、descriptor256MiB、控制表稳态512MiB。当前2位bank＋30位字节偏移限制四bank各1GiB，页池峰值4GiB包括扩容新旧代；请求5GiB会协商回4GiB，必须报告实际值。不能把这些上限相加当RSS，或把页池上限当全卡显存；剩余显存继续供世界、帧、scratch、staging及桌面。此处为Local容量接线，不改变LOD/源/产品字节，也不声称提高预算本身就是性能提升。

完整release的定位索引与几何payload分开计账。`AssetReleaseOptions.locatorCacheBytes`经`AssetReleaseSceneOptions`传给唯一认证定位表缓存；一般默认8MiB，完整Zorah示例配置64MiB以容纳45,429,288B表及每页512B缓存开销。只按需求读取，不预取几何；close仍清空缓存并取消等待者。增加上限不是几何驻留或画质变化，收益需按真实prefix复用测量；额外最大缓存税为56MiB，实际完整索引约43.45MiB。`locatorReads/Hits/Evictions`与已保留bytes分别报告。`AssetRelease.fetchedBytes`只覆盖locator/metadata/blob reader；Worker几何传输、累计IO/处理wall与共享credit由`sharedPreparation`另报，示例access事件bytes也另报，不能把单个reader停增判成全链停读。

自动世界发布必须区分“候选尚未返回时被新源/需求取代”与真实数据失败。`ScenePublication.build`在分片行构造前冻结`contentRevisions`覆盖witness；若让出CPU后发现已取代，`ScenePublicationSupersededError`携同一`isSuperseded`判据交回Renderer，跨稀疏rollback仍有效。Renderer只在未提交、同device/Scene owner且未撤销时重建，不把普通abort/损坏数据/撤销强行重试。已提交世界仍可绘制，但`sourcePublicationEvidence`及`SceneRefinement`必须传播真实`ScenePublication.error`，不能只导出directory.error。显式成功retry替换已失败的refinement observer，旧waiter保持拒绝、旧回调不能完成新observer。无新GPU产品、提交、可见性读回或正常帧轮询税。

按实际预算创建有限 payload banks，优先固定容量 bank + slot 分配，不先把全部显存填满。bank 数为能力协商参数，shader 不依赖 WebGPU bindless。descriptor/format/控制目录可放一个有明确 offset 的 resident heap；View control 与 packet payload/control 各有单一 buffer owner，按资源 limit 分批。

预期准备阶段 storage bindings 为 `payload banks B + resident heap + instance columns + View control + packet payload + packet control = B+5`。在 8 storage bindings 档最多 B=3；B=4 要申请更高真实 limit。若某 consumer 还需要 coverage attrs/额外 buffer，必须在创建 pipeline 前重新计数或合并合法同 owner 列，不能以该估算代替实际布局。Surface、MASK、VSM、Query 分别做完整 binding/usage 验证。

GPU 总账为 pages + root pins + descriptors + metadata + world/material + View/recovery/control + packet scratch + visibility/depth/HZB + effects + staging + retiring/resize overlap；root 不在动态页预算外“免费”。任何 grow 在申请前算旧+新同时存在，超预算优先按 fence 分段回收或等待异步可用空间，不在正常帧等待当前可见性 readback。

## 8. 前端层次可见性与同帧恢复

### 8.1 一帧冻结合同

开始 frame 捕获 `deviceEpoch/worldSnapshot/instanceLifetime/materialIncarnation/metricRevision/pageMapRevision/descriptorSnapshot/viewRevision`。两遍之间禁止结构、metric、ready、材质和地址切换。来自 Worker 的新页只进入下个发布事务；upload 可提前编码，但不能只更新半个 group。

空间树与 LOD DAG 分离：树 node 只提供实际空间 union 和 metric 早退，没有可绘父几何；group/cluster 的互补 predicate 决定 cut。page missing 不等于 occluded；request 在需要 refine 且未就绪的 frontier 产生，并继续保留 coarse。

### 8.2 首遍与恢复

1. instance/node/group 使用当前 frustum 与各自 Render AABB；SSE 使用 LodMetric。预测启用域再用 previous HZB 拒绝；camera cut、尺寸/投影、motion 不可信、viewport 外或 near/w 风险均保留，不能永久拒绝。
2. node 被预测拒绝时保存 node continuation；group 内部分 cluster 被拒绝时保存 mask。被拒绝的 subtree 不再先展开全部 cluster。每任务只属于一份 frontier，避免 node 与其后代重复恢复。
3. group 选择直接形成 `GroupChoice`：instance/group、选中 cluster mask、raster class/count。对真实存活 cluster 做 metric 反向判断、tight frustum、必要预测；按 class 做有界 count/prefix 后只写一次 8B `ViewClusterRef(instanceSlot, descriptorSlot)`。不再写 40B candidate 再复制 final。
4. 按 packet 绘首遍，形成完整首遍 depth。构建 current HZB；仅恢复 reject continuations/masks，继续同一 frozen metric/map，不从全场 root 重新选择。
5. 恢复用 current HZB 保守测试，仍遮挡才永久拒绝；其他工作经同一几何 packet owner 绘制。首遍的最终身份不重编号。最终 depth/key 才交给 Surface 与时域。

HZB 继续遵守 reverse-Z farthest=min、uncovered=0、NPOT/边缘全覆盖与 conservative rounding。现有 `hzb_reduce.ts::conservative_rg16_bounds` 已向外舍入，不能把现有 half 格式直接指认为错误。优先复用同一有效 pyramid/footprint 内核，不为新架构复制每个效果的 depth history；需要不同精度/域的效果保自己的真实产品。

预测只节约工作。为控制 reject 容量，frame plan 给每批有界份额；记录成功才从首遍撤掉工作，未获记录空间的域继续首遍处理。一个包含混合域的父节点不能做会丢失 continuation 的预测拒绝。预算不足只减少遮挡优化覆盖，不改质量/LOD，不增加旧算法 owner。当前每批按 nodeBound 比例分配全帧32MiB arena；GPU reserve 超该份额时拒绝记录返回 false，该 node 继续首遍，cluster mask 全部恢复到首遍选择。实际 frontier 无重叠，不能先停止首遍再尝试记录。

首遍之后、恢复之前的 HZB 是当前几何已经提供的保守 occluder，不含尚未画出的遮挡者也只会少拒绝。透明不作为 opaque HZB occluder；MASK 只有精确 coverage 通过的实际 depth 能入 HZB。恢复结果更新下一帧 history 的时点必须在最终 depth 之后；不能把“首遍 HZB”误记为最终历史。

因此有恢复写 depth 的帧需要两次构建：首遍后供恢复测试，最终 depth 后更新 history，可复用当前目标纹理的寿命区间。第二次构建由 GPU 实际恢复写入计数生成零或非零 indirect dispatch，不等 CPU readback。整帧预测关闭时只需最终一次。两次构建的全屏 bytes、mip dispatch 和恢复税在 timestamp 中单列，不能省略第二次又声称历史等价，也不能漏计它的成本。

### 8.3 并行组织

使用有限 wavefront rounds，dispatch/grid 上界来自已认证空间树深度与 nodeBound。最多131072 个控制任务、1048576 个紧凑 refs 与按工作集/预算选择128–65536 refs的几何 packet 分开记账。节点每64个打包，lane 各自测 node；WG prefix 聚合 child/group reserve，下一层间用有序 dispatch 提供全局边界。空间子树不绑定单一长期 WG。独立 group 队列中每8个 group ranges 共享64 lanes，尾 group 使用有效地址但不发布重复工作；每组8 lanes 处理局部 clusters，tile 只 reserve 一段 refs。无每group全WG两轮scan。这个分摊粒度仍需实际成本验证，不声称等同 NVIDIA subgroup 代码。

容量证书不再把所有未驻留细层空间节点计入每帧队列：独立空间subtree的Render输出界为effective groups的完整cluster和，完整asset可使用下述metric已证明单调的互补DAG界；控制前沿包含全部 effective groups、全部 terminal roots，以及与 effective parent 相接的第一层缺页 group。任意合法 refinement 路径的第一个缺页必然留在该前沿；其 page demand 继续通过真实 ancestor closure 补齐所有互补父组，发布后才扩到下一层。没有 CPU camera cut、visible readback 或 SSE 变化。空间祖先及每个有效父节点会排入的无效 sibling 同样计入 nodeBound；shader 读取冻结的每 Product 一 bit/node 前沿，空子树不再展开。`GeometryTraversalBounds` 随 readiness activate/rollback 增量更新，View 只合并变化 Product 的 bit range；未驻留且不在第一缺页层的节点不拥有本帧工作。整个 Product 全驻留时仍按完整最坏树证书有界拆批，不保证零固定税。

这一步针对首次新包实测中实际访问21,529节点却按3,017,993节点拆106批的剩余固定税，而非扩大32768控制队列。新增CPU每节点约8.125B（queue bound、child range、bitset），GPU每唯一节点0.125B冻结bitset；更新随受影响group→空间祖先传播，稳定帧不重建bitmap。零收益条件为全驻留/前沿覆盖全树，此时保留额外bit读/检查；因此最终需独立计量，不用有界性冒充收益。

最终证书再区分累计遍历数与同时队列峰值：空间叶的active-frontier权重为1，非active为0；internal若有active后代，`Q(n)=max(childCount, ΣQ(child))`，否则0。每一轮node队列、任意不相交reject continuation frontier和累积group队列均不超过Q；无效兄弟仍在childCount中，不能省掉。多个seed用ΣQ证明32768容量，累计visited counters另按完整树的node总数保u32，不把Q误当总访问数。

完整asset的ref上界采用控制DAG互补关系：每effective group将其clusters按同一refine group分组，`C(g)=exactOnlyCount + Σ_f max(coarseRefsTo(f), C(f))`；非effective `C(g)=0`。所有terminal roots的ΣC可因共享后代重复计数而偏大，取它与全部effective cluster和的较小者仍为完整保守界。只有一个instance的**全部空间roots同批编码**才使用该asset证书；无法同批容纳时空间subtree继续采用独立effective cluster和，不把一个root的预算借给另一个root。改变group readiness后沿DAG反向祖先按LOD递增重算C、terminal对asset增量求和，activate/rollback一致；新增CPU8B/group+8B/asset，无新GPU产品。这个界允许每一条互补边独立取最坏，不依赖SSE、相机或可见readback。独立多terminal/共享后代DAG枚举所有合法resident/refine choices，验证上界支配全部实际cut；4层单triangle全部驻留仍只需1 ref但保留4个空间roots。这不是无约束砍预算或人工terminal。设计此前“输出界仍为effective group和”的表述只适用于独立空间subtree拆分，完整asset采用此更紧界。

该递归界只在每条metric边具有单调证书时启用：parent error不小于child，metric sphere完全相同或具有覆盖child的严格向外余量（包含center/radius数值guard），保证投影metric选择向下闭合。缺少证书的asset（包括允许导入但metric不单调、或仅因donor f32舍入未能严格证明的产品）保留全部effective cluster和；不改变它的metric/选择/产品，不拿“应该单调”缩预算。独立非单调夹具验证不能借用递归界。此处只改容量证明，不降低渲染质量或恢复第二production路径。

本轮最终控制存储上限明确为131072 node/group任务（3个16B任务region，共6MiB）与1048576个8B compact refs（8MiB）；原固定32768/131072约2.5MiB仅是前轮测量档。上限内按immutable完整world需求取二次幂，小资产不分配完整14MiB（Dungeon1024node、2048ref）；任何超过上限的world仍完整拆batch，无无限扩容。最坏新增约11.5MiB控制容量，packet scratch128MiB、reject32MiB上限都不提高；初始化清零之外，稳定帧只reset control header/实际写域，不逐帧清空整个queue。0%批次节省时新增税主要是有界常驻容量；50/100%节省时减少重复wave/pass/selection，真实ref/index输出不变。最终同包实测决定该容量折中是否保留，不能把更大buffer本身当收益证据。

当前使用完整 portable WGSL 一套，未另建 subgroup 专门化。以后专门化必须保同一集合、尾部、overflow 与身份；不依赖固定 subgroup 宽度或全局持久轮询。GPU任务会随真实 count indirect 缩减，但预编码 wave、空 packet 与 render pass 仍有固定税。

原生 packet 保留 count→prefix→index emit→finalize 的独立 dispatch/pass 顺序；四阶段同 compute pass 的候选已因实测反向 command P50 从15.74增到17.21ms撤回，不以少API命令推断更快。immutable indirect arguments 在 producer pass 结束后复制，避免 writable-storage/indirect 同 usage scope 冲突。非空 gate 对空 packet 跳过 prefix/finalize，清零的完整 indexed draw record 保证空包 indexCount=0；错误输入仍经非空 finalize 或既有 source status 传播。window completion 在覆盖该 scratch 前，与下一次 publish 合并；最后一窗显式提交 completion，VSM consumer 同样适用。每次 publish 最多16个64线程WG，按真实count步进复制完整窗口，空窗不再启动256个WG；完整16384/65536-ref窗口、131072-ref队列与尾部通过独立真实GPU模式数据核对。此处没有删除算法阶段、改变coverage或增加submit，最终收益仍由新测量决定。

## 9. VisibilityKey 与统一几何执行

### 9.1 VisibilityKey ABI5

最终可见性改为 **`rg32uint` 两个 u32**，不需要 u64 atomic：

- word0：world `instanceSlot`，完整 32bit namespace，保留非法 sentinel。
- word1：`residentClusterSlot[23:0] | originalLocalPrimitive[31:24]`；local primitive 0…127，其他值保留给 empty/invalid。
- device/world/descriptor generation 属于冻结 frame context；不是像素中压缩掉的稳定身份。发射时认证 lifetime，slot 直到最后 reader 完成才复用。

Surface 通过 instance 与 resident descriptor 直接恢复 Product/asset/cluster/source，不依赖 packet ordinal、candidate/final 或 bin 的排列。packet 画完即可在后续有序 pass 复用 scratch；首遍 key 不会因恢复 work 追加、分批或重排失效。

24bit 是地址空间上限，实际 descriptor capacity 还受 `80U`、binding size 与总账约束。超限在准入前拒绝，不能截断 cluster ID。跨帧 temporal identity 使用完整 Product/revision、source/cluster primitive、instance lifetime 与原 motion 资格；raw ABI5 key 不写进跨帧缓存当稳定 ID，也不靠 hash 碰撞代替身份比较。

1080p key 从 4B/pixel 变 8B/pixel，增加 8,294,400B 附件容量，相关 pixel consumer 带宽也增加。这个固定税换来 work scratch 可复用与解耦；必须连同实际 Surface/temporal 成本评估，不能只汇报 View 引用变小。

### 9.2 geometry packet 的完整产品

Scratch选择纠正：以完整immutable asset空间树的all-LOD cluster上界（含实例）只作为小世界的allocation需求上限，再取128–65536的二次幂；payload必须在既有`frameGeometry.maxBytes`（默认128MiB）、maxBufferSize与maxStorageBufferBindingSize内，不提高配置预算。大场景native档64K refs=128MiB，provoking档=96MiB，临时ref=512KiB；小世界自动选择较小档。16bit ref与8bit local alias仍落在24bit uint32 indexed vertex namespace，不影响ABI5最终身份。相对旧16K档，大场景最多增加96MiB native scratch，换取每批最多2个预编码window，而非8个；真实索引写入仍为12B/T加必要4B/T映射，未用部分不增加每帧逻辑输出。控制队列32768、完整ref队列131072及reject预算不随此增长，也不按全场leaf×instance分配geometry output。小预算仍用同一算法拆完整窗口；预编码空draw税仍显式存在。该有界容量/命令折中由最终实测决定，不把加buffer本身称为优化。


一个 packet 只包含一段紧凑 refs 的索引与必要原 primitive 映射。CPU 不读回本帧数量；GPU 窗口从独立选择队列复制该段 refs，然后按真实三角形数生成 indexed indirect。

1. `count_packet_bins` 将64个 refs 打包，本tile相同bin仅一个 leader 累加 triangles；不再每cluster分别累加 vertex/triangle 两个 global atomic。prefix 分区的是一个共用的 triangle scratch。
2. `emit_indexed_packet` 从已解码 resident payload/派生 topology 取局部索引，写 `index[12B/T]` 与 primitive-index 档的 `originalPrimitive[4B/T]`。不写clip/vertexOwner，不执行提前triangle测试、alias-live原子或两轮scan。镜像只交换第二/第三角，保原primitive。
3. uint32 index 编码为 `packetRef << 8 | residentAlias`。primitive-index 档 alias 为localVertex；provoking档 alias 为固定meshoptimizer page-ready拓扑的alias。VS 直接取 resident descriptor 和解码的position，以冻结object-to-clip变换。硬件顶点缓存的实际命中/VS invocation尚未由代码证明，不能把source顶点数当硬件调用数。
4. OPAQUE 不运行材质程序；MASK 保独立 native coverage program、精确UV/color/normal/tangent及导数。最终 `rg32uint` key 仍指向 instance/descriptor/originalLocalPrimitive，与临时index/ref序号无关。Surface/Temporal读winner resident身份，VSM仍用独立light-view并逐window消费同一8B refs。
5. 两档共用一个生产owner。primitive-index档保每triangle原primitive stream；无该feature时，固定 `meshopt_generateProvokingIndexBuffer` 的首T alias精确编码primitive，VS从resident reorder找originalVertex，使用flat-first身份。其alias常驻数据、page-ready CPU与可能额外VS调用单列；不恢复压缩角点解释或旧arena。

原实现约0.90% triangle拒绝不足证明全量clip/owner、scan/compaction值得。撤销该优化增加约0.9%原生图元输入，保原生裁剪、精确coverage与全部属性；不是降低质量。未来提前拒绝需重新给独立覆盖与0/50/100% break-even，不作为默认固定税。

当前仍没有通用BLEND forward/order owner。只有已证明alpha恒1的Standard BLEND可精确归入opaque；其余输入在准备前报能力缺口，不静默丢实例或宣称透明合成完成。现有source revision、affine motion、normal matrix和winner C/X/Y恢复继续由原owner消费，不新称skin/morph/displacement能力。

### 9.3 有界容量与巨大单模型

不按全场 `最大 leaf meshlet × instance` 创建 work/clip/index。采用**当前 admitted control/residency 的容量证书 + traversal batches + 可复用 packets**：

1. product 预存空间子树的 node/group/cluster 上界、深度和完整 group leaf ranges。Device Residency 对 ready/effective 改动增量维护子树 resident cluster 计数。CPU 只用这些计数与实例成员 multiplicity 建证书，不读取本帧可见列表，也不每帧扫描页或重建世界。
2. 将空间森林分成互不重叠 leaf ranges 的 `TraversalShard`；一个巨大 asset 可以分成多个 shard。LOD group 不拆语义，所有 shard 读同一 metric/ready；它们结果的 union 等于未分片 cut。一个 shard 过大就细分空间树或 group cluster range，不把它换成 root。
3. batch 的 wavefront ping-pong、GroupChoice、8B ref 容量覆盖该 batch **所有可能输出**；先前 HZB 全部失败、无遮挡、各层 effective 同时存在都计入。一个 batch 完成首遍后可复用这些控制 scratch；预测 reject state 属于有证书的全帧独立有限 arena，不随 scratch 覆盖。
4. 每 batch 预编码 `ceil(W_bound/C)` 个 packet slot；GPU count/indirect 使空 slot 零工作。每个 ref 至多进入一次准备，不为每 packet 重扫整批 W。所有 slot 在同一正常 frame command stream 顺序画入同一附件；不跨帧漏画，不增私有 submit。
5. packet由完整world需求和negotiated limits选择128–65536 refs，遵守既有128MiB scratch预算；它是成本选择，不是质量参数。128v/128t native档保守输出为`16×128C + 8C`，provoking档`12×128C + 8C`；完整64K档分别128MiB/96MiB加512KiB refs，控制与必要MASK绑定另计，全部offset/index/indirect创建前认证。
6. material/raster bins 按 unique coverage/native Program 与 side/mirror/execution profile 增长，不能按 material instance 发 CPU draw。packet 的 bin count/prefix 保留小范围成本，不再接旧 `NativeRasterWorkPartitions` 的全 W 多次扫描。
7. bound、u32 累计、dispatch、binding、descriptor namespace 都在编码前认证。正常容量不足通过增加完整 batch/packet 编码解决；不能 clamp 或临时提高 SSE。证书失配、非法 payload 属于失败，GPU control 不得发布成功 work 或提交 effect history，CPU 异步取得错误后终止/重试；不能把半帧称完成。

packet 参数、bin offsets 与 indirect args 使用各自不可混淆的控制 slice；不能在编码多段后反复 `queue.writeBuffer` 同一 uniform range，让全部已编码 draw 最后读到同一份参数。GPU 最终 geometry-status 位由全部 batch/recovery 汇总，Surface/历史消费该状态，CPU submit 成功本身不代表 GPU 几何成功。异常帧不交付有效几何/历史，诊断异步报告；这不是每帧可见性 readback，也不是恢复旧 renderer 的 fallback。

当前方案**撤回“溢出后按实例重新发完整 root cut”作为正常容量策略**。它需要额外候选/失败传播/根输出和清除已画部分实例，最坏 roots 本身很大；不能修复 index/clip buffer limit。root 的保留职责仍用于合法缺页与 asset bootstrap，不再用于掩盖工作队列溢出。

证书最坏值可显著大于实际可见量，因而空 indirect 与 render-pass 边界是 WebGPU 的真实固定税。plan 缓存每asset/bounds-revision的空间cut，重复实例共用；page更新只使相关asset cut失效。全局批次仍重打包，未消除这项CPU工作，但未扩容且uniform slice有效时保留bindings；稳定帧不重新构造；入场时即估计 `packetSlots × activeBins` 命令量。集中验证要包含 0%/50%/100% 可见与遮挡反转。若空 slot/命令税已超过目标，不能通过少编码 slots 漏工作“达标”，必须在完整大样本 cook 前纠正分批规模或执行布局。

## 10. 页调度、线程、取消与退休

### 10.1 请求与压力

请求键为 `(Product/asset/page, productRevision, deviceEpoch)`，持有 main/shadow/query/preload 各自 lease、priority、View epoch 和 deadline。相同读取共享；一个 caller 取消只撤它的 lease，最后需求消失才 abort 底层 read。`readPages`、priority、AbortSignal 从 Loader 包装、provider、Range 合并、Worker 到 upload admission 全程保留，不能退成孤立 `readPage`。

紧急度顺序以覆盖与真实消费为先：缺失 root/阻止当前完整 cut → 当前可见 refine/必要 Query 或 dirty shadow → 视角相邻预取 → 历史保温；各类有保底配额与 aging，公平不能让过时需求挡住当前覆盖。Query/阴影不被主视图遮挡结果取消，也不替它们冒报精度。

真实 backpressure 分开计在 read bytes/inflight、Worker jobs/decode memory、CPU ready bytes、upload bytes/time、GPU physical/effective/pin/retire bytes 和 descriptor/control capacity。一次 read 多页有有界返回窗口；解码快于 upload 时停止读，不制造 GB 级 ready queue。稳定帧只消费 delta 与 bounded feedback，不排序全历史 operation；完成 resident 后退出 inflight operations，LRU/usage 归驻留账本。

### 10.2 页/组状态机

```text
Absent → Queued → Reading → DecodingAndValidating → CpuReady
       → UploadStaged → UploadSubmitted / PhysicalResident
       → GroupComplete → EffectivePublished
EffectivePublished → EffectiveWithdrawn → Unmapped → FenceRetiring → Free
```

`GroupComplete` 要求 bundle 全部 segment 与描述符就绪；`EffectivePublished` 还满足真实 refine-DAG coarse 祖先覆盖闭包，不把空间树父节点当几何依赖。CPU 事务的成功提交与 GPU 有序消费必须区分：payload/descriptor 上传编码在 location/ready publish 之前，同一提交的 consumers 只读已排序数据；失败未提交则回滚，不留下虚假 resident。

每个异步 completion 带 product/lease/task/device generation，late completion 必须先比对，不能挂到复用 slot。decode/read 失败释放信用、可分类 retry；hash/格式错误不当作普通网络 retry 无限循环。取消后的保留 CPU blob 只能作为认证缓存，不能自动恢复失效 GPU 地址。

淘汰先使细组 ineffective 并保 coarse，再撤 location；payload、descriptor 和附属 bundle slots 等最后 **所有** main/recovery/Surface/MASK/BLEND/VSM/Query reader fence 后复用。generation 只有在安全复用时更新。FrameGraph 内 scratch pass 间顺序复用依赖 WebGPU 命令/资源顺序，不为每 packet 等 CPU fence。

### 10.3 abort、退出与 device loss

- 未提交 frame abort：撤 candidate publication/pins，已编码未提交资源可归还；已提交资源仍挂最后 reader completion。只在成功 submit 后推进 camera/motion/HZB/effect history。
- 退出：先取消新准备与等待者，drain bounded jobs，停止创建新提交，再收齐既有 reader fences；停止 RAF 也能完成取消，不能等待下一帧来解锁 destroy。
- device loss：递增 device epoch，所有任务的 GPU 落地资格失效，终止旧 completion 等待并清空旧 handle；CPU source/product/hash 可保留。从当前世界、完整 roots、材质/纹理 lease 重建，而非 replay 旧 GPU 句柄。
- 多 View/Scene：销毁一方只撤其 lease，最后实例成员退出撤 CPU 内容资格；实际 GPU cache 可按统一预算保温，最终 Renderer/device owner 销毁必须让真实 GPU API 登记分配归零。

## 11. 全部直接消费者的同步切换

| 消费者/当前入口 | 新输入与责任 | 必须删除或改写的旧依赖 |
| --- | --- | --- |
| Native/WASM/Web cook、GLB、procedural/ordinary Mesh | 同一 provenance/recipe/cooker、G5/Q5 与 resident descriptor | 退休 format/checkpoint magic、第二简化内核、只为旧 ABI 的 producer |
| `loadAssetRelease/loadProductModel/OegPackProductProvider/AssetWorkerPool/cooked-asset-worker` | 新格式/locator、批量读取与完整取消、page→descriptor 一次准备 | 包装丢失 `readPages`；render 必须拉 Query 的耦合 |
| `ScenePublication/GpuScene/GpuRenderWorld/WorldModelDirectory` | 稳定 slot、asset readiness patch、冻结 column snapshot | View 激活造成全实例/材质/工作资源重建；页变更提升结构版本 |
| `VisibilityWorkSet/HierarchicalWorkGenerator/PackedVisibilityPass/VisibilityFeature` | 新 View execution、三范围、GroupChoice/ref、预测/recovery、capacity plan | VisibleCluster→40B candidate/final、旧 root-overflow transaction、旧遮挡 flags 产品 |
| `NativeVisibilityPass/NativeRasterWorkPartitions/MeshletBucketRaster/FrameGeometryVertices/FrameGeometryArena` | 统一 packet、真实 counts、indexed/能力 variant、ABI5 key | 全 W count/scatter、32 面桶 padding、部分 cache/miss 重新拉取；无消费者 arena 布局 |
| `NativeSurface/native_surface/surface_geometry_reader/completion/frame_geometry/geometry_source_decode` | ABI5→resident descriptor→winner 三顶点与属性、原 C/X/Y/normal/HDR | frame-work-slot 解码、packet scratch 长期借用、旧 source/cache 双消费 |
| StandardMaterial/native coverage/native execution bins | descriptor material domain + instance appearance/native program；独立 alpha closure | 按材质实例 CPU command；全候选 Universal SurfaceRecord |
| transparent/BLEND | 当前仅精确 alpha-one Standard 归 opaque；其他 BLEND 明确拒绝，通用合成没有存活 owner 可迁移 | 删除静默排除实例的成功路径；不把能力报错当作实现了透明 |
| `ShadowGeometryWork/ShadowMeshletBounds/VsmAtlasRasterPass/vsm_geometry/vsm_receiver_demand` | 独立 light-view/dirty-page 选择，借用统一 packet 与 coverage decoder | 主视图 cut 冒充 caster；旧 MeshletWork 与 arena namespace |
| `GeometryQueryDirectory/Cut/WorkingSet/WorldRayScene/SurfelGI` | Q5 closure + exact source 对应 + 同 device page pins；与 View 独立准入 | 将 Render bbox 套 Query；以 coarse LOD 或失效 coarse vertex 对应报告 exact |
| NativeTemporalSeed/SSSR/XeGTAO/FSR3/motion/debug/picking | 读取最终 ABI5、当前 world/descriptor snapshot；转换为自身稳定身份/历史资格 | r32uint 单字 key 假设、历史 raw work slot、首遍结果提前提交 history |
| FrameProgram/Bindings/Lowering/FrameCoordinator/RendererCore | 新产品格式、宏依赖与 scratch live ranges、单 submit/abort | 退休 meshlet-work/frame-arena 产品注册与旧绑定分支 |
| CommandDiagnostics/NativeScopeCatalog/RendererInstrumentation/oracle ABI | counters/bytes/pass 与新实际产品一致 | 用旧 capacity 计 bytes，保留空旧 pass 来“满足”测试 |

删除以可达生产依赖为准，不能直接按文件名删掉仍服务 Query/数学/其他效果的纯函数。Frame transforms、winner analytic interpolation、normal/tangent decoder、Native material lowering 可保留重接；同名文件如职责已完全退休则删除。所有公开 exports、generated ABI、test fixtures 与 devtools 入口一起清理。

## 12. 成本模型与取舍

记 `N` 为访问的空间任务，`G` 为 group-class choices（一个 group 因真实 side/coverage 类可产生多份 mask），`U` 为 unique resident cluster，`W` 为 View cluster 引用，`V/T` 为 packet 实际输出顶点/三角形，`R` 为 reject frontier，`P` 为最终像素，`K` 为 packet slots，`B` 为 active execution bins。

旧路径近似：`traverse(all frustum LOD) + expand + candidate/final copy + late occlusion + partial prepare + bucket + padded 3T corner + Surface(P)`。
新路径近似：`visible frontier(N,G) + predicted-reject recovery(R) + emit(16T) + resident indexed VS/draw + Surface(P) + bounded(K×B) commands`。实际阶段互相改变工作量，收益倍数不能相乘。

| 机制 | 新增/删除与访问 | ideal / expected / worst 与 break-even |
| --- | --- | --- |
| resident descriptor | 新增 80U，ready 时线性写一次；View/Surface 随机读少量热字段；不按 instance 复制 | U 很小/W 复用高最有利；只用一次的小资产可能无净收益；最坏 metadata limit 在 admission 暴露 |
| GroupChoice/ref | 约 32G + 8W（mask/header 按 schema 实计），prefix O(G+B)；删除 40W×2 容量及 copy 约 80W 逻辑读写 | 旧 883245 work 的一次 copy 约 70.7MB/帧，仅是逻辑 bytes；新增 descriptor 访问计入，不能称全部 DRAM 节省 |
| hierarchy HZB | 每访问节点 AABB/metric、bounded footprint；新增 R 状态/current HZB/恢复 dispatch | 100% 遮挡可省深展开/准备/draw；50% 要算恢复；0% 时是额外税。预测域可按已有统计和预算整域停用，不改变结果 |
| packet | primitive-index档16T，provoking档12T，另有8W窗口copy；删除20V clip/owner输出和读取、triangle/alias两轮scan | 原建筑约1.65GB逻辑输出变为约0.817GB（原T+被拒T的16B）；读/VS成本不能从逻辑bytes推出。0%收益时仅指数准备与原生draw成本；50/100%ref拒绝同时减少index/VS/图元。provoking alias常驻与硬件缓存效率另计 |
| triangle早拒绝 | 从常规kernel删除；原生GPU负责裁剪，不按面积丢三角形 | 旧建筑只剔除460661/51069800约0.90%，不保留未证明盈利的优化；增加原生图元成本与减少中间搬运/同步必须一并实测 |
| ABI5 key | +4P 容量及相关读写，1080p +7.91MiB；省全帧 work/clip 对最终 key 的寿命约束 | 小资产是固定税；大 W 场景可减少数百 MiB 临时常驻。须实测 Surface/key load，不只看几何阶段 |
| 分批 | O(N+G+W+V+T) 实际工作；O(K×B) 编码/空 indirect/重复 render-pass 状态 | 无全 W 重扫；无遮挡且高 multiplicity 最坏命令数大，必须单列 CPU encode 与 GPU bubble；不能拿预算有界当快 |
| 离线流水线 | 复用解析/进程/scratch、一次生成对应；内存信用与 commit 队列有限 | 关键路径约为资源约束下 import/LOD/encode/commit/verify 的依赖图，不是简单线程数倍速；大模型与 HDD 长尾仍真实存在 |

geometry 总显存峰值必须报告并行 View、VSM/Query reader、frames-in-flight、growth/resize、upload/retire overlap。scratch 依赖顺序复用，不为 N 个 packet 分 N 倍容量；多个 in-flight frame 若共用 scratch，必须由同一队列资源顺序证明安全，不能越过仍在读取它的 pass。

原建筑 37.536ms 中其他约 11.8ms 也要重新归因；它们不是固定下限。若新选择后仍有数千万真实高贡献面，硬件图元吞吐可能继续主导，需要工作量与 counter/timestamp 证据。软件微光栅不是此次四闭包的前提：NVIDIA SW 路径依赖 u64 atomic，且 shading profile 有限制；未经完整 depth32/key/MASK/边规则/merge 成本证明，不接生产。未来如果需要，它必须替换同一 packet execution profile，不能另建平行 renderer。

## 13. 旧包、缓存与切换

原位保留完整旧包 `4040a784928c4ae97acd3cf53510cf69510ec19f6595f0c032c57d97474999a0`、358M/11GB 包 `6b898073dfee054fdd5a3631895b8aa54b497a92eff49cf19da89b45e5994fb4` 及所有既有 cache/log/failure；不覆盖、不清理、不修改它们的 hash 或 `qualityEvaluated=false`。

新生产 runtime 只消费新的内部 G5/Q5 产品与 ABI5，不保留 G4 runtime owner/旧工作链。OEGPACK5 不自动冒充新产品；格式不支持时明确报版本与迁移要求。

| 改变 | 可以复用 | 必须重做 |
| --- | --- | --- |
| 只派生真实 Render bounds/目录用于诊断 | 旧位置/拓扑/Query 对应，原包只读 | 派生目录单独身份；无法还原被扩大前的 donor metric，不能声称修完新 LOD |
| 只改 lossless transport、physical shards/locator | decoded 几何/属性/source 对应 | 新目录 repack、encoded/shard/release hash、完整独立验证；不改 cook 身份 |
| 新三范围合同、128v/partition 顺序、属性 Lock/Protect/foliage recipe | 未变化的源 blob/image/material、可证明兼容的源索引 | G5/Q5 recook 与对应 checkpoint。含 provenance 变化的旧 canonical 不能假定可用 |
| runtime ref/key/packet ABI | 合法新 decoded payload | GPU metadata/descriptor、program/binding/pipeline、View scratch，device 恢复重建 |

若为归因确需沿用旧 11GB 几何，可用独立离线导入工具在**新目录**标准化为 G5：从真实顶点派生 Render bounds、保旧 metric 与对应、显式 `legacy metric/provenance`。这只是无损迁移样本，不能评价新 cook/新简化质量，也不是新 runtime 调用旧 owner 的桥；不为此在正常 runtime 保留双 ABI。该工具不是实现新生产闭包的前置，不能让兼容旧包吞掉本轮重构。

权威大样本使用同一 358,189,766 源面/2,826,094,368 展开子场景，新目录从源 recook；完整 Zorah 不在本轮默认执行范围。新 release 验证完成后显式选择新的 ReleaseId，切换引用不覆盖旧目录；失败可通过 Git/旧 release 追溯，不能在新 production 中自动回到旧链。

## 14. 完成定义、验证与停止边界

### 2026-11-08 覆盖、移动与返回成本纠正

后续定位以 `.local/virtual-geometry-followup-20261108-01/` 的独立原始输入与测量为依据；不把前一轮稳态结果追认为本轮通过。分辨率、SSE2、完整 358M 子场景及 Exact Query 不变。

- **像素误差**：径向 `error/(distance-radius)*focal` 是 donor 的近似，不能当画面边缘的严格像素界。当前视图使用实际 world-to-clip 和 viewport width/height，对包含位移线段的 support sphere 上的 projective Jacobian 取保守界；near/w 相交强制细化。正交 light-view 仍按真实 shadow texel 计算。主遍和恢复读取同一冻结矩阵，previous-HZB 矩阵只用于预测。增加一次 64B GPU buffer copy，复用 uniform 预留 width 字段，不加 readback/submit。
- **产品误差**：固定 meshoptimizer 内核和 additive1 profile 保留。后续残差证实 v5 的源索引位移补计仍不完整：净位移不能替代每次 dilation 的路径累计，quadric error 也不是连续表面的距离上界。当前 `meshoptimizer-clod-coverage-error-v7-9e1f07b159d3` 使用实际 fine/coarse position snapshots 测量每次位移，沿 fine-first DAG 累计；另对双面域计算 fine surface→coarse surface 的几何距离上界，沿 DAG 累计后与完整 donor/属性误差取 max。原始位置、exact 叶和 Q5 不移动；新 recipe 必须生成新产品/CAS 身份。
- **容量而非 CPU LOD cut**：对一个资产全部空间根的实际 Render AABB 取 union，使用同一 admitted instance affine 和当前视锥，只有可证明完全在视锥外时才把该实例的 ref 上界记为零、控制界保留初始 root seeds。全部实例/root seeds 仍提交 GPU，由原 shader 决定 frustum/LOD/HZB；不改有效 residency、不隐藏实例、不截队列。CPU guard 比 GPU f32 guard 更宽，未知值 fail-open。camera/transform/readiness 改变后在 begin 冻结新证书；light-view 使用独立视锥。成本为每资产 48B envelope 加 Map 开销和每帧 O(instance×planes) 标量检查，收益为减少视锥外历史驻留造成的预编码空 window/pass。最坏视锥全相交时不能省窗口，仍保原完整队列/packet 上限。
- **publication 成本**：不再给每个 geometry batch 附带整份 descriptor 并立即删除。实际 Worker 持有一次认证的 immutable session directory，LRU 缓存和在途任务共同服从既有 temporary budget；大任务可回收 idle cache。关闭 session、认证失败、取消/worker replacement、late completion 都必须使旧注册失效。缓存不拥有 GPU 页或源模型。
- **View scratch**：同一 camera 的 immutable world publication 切换可复用兼容的 index payload allocation，唯一 allocation/accounting/budget lease 以引用计数延续到最后 execution fence。feedback、实例冻结记录和身份仍独立，不共享晚到 readback 的写域；尺寸/能力不兼容则按原预算新建并退休。避免每次 publication 同步创建/清零 128MiB index scratch，不能把两份执行引用相加当物理分配。

**2026-11-08 移动 CPU 与覆盖追加 Cost Card。** `GeometryCoverageError.h` 的点/三角形核适配 three.js `Triangle.closestPointToPoint` 固定 revision `0af9729d0c143a86a1d725d6e2c3ad83301f3f34`/MIT，退化目标保守退到线段。局部 median BVH 只加速候选查找；每个 fine triangle 的三个角点必须对**同一个凸 target triangle**求距离最大值，凸性给整个 fine triangle 的上界。四个候选、最多两层四分细分仅收紧该界；预算用尽保留较大界，不接受未经证明的三独立最近点最大值。误差采用 double 计算、浮点幅值 guard 与 outward f32，两个互补消费者读同一标量；这不是精确 Hausdorff 值或像素完全一致的保证。

该质量修正增加仅 cook 使用的有界 group BVH/两个 triangle scratch、每 group 的 correction/coverage 标量与 coarse refs，不新增运行时几何流或 GPU pass。Native 工作准入显式增加 8MiB 固定 scratch 与16B/source triangle credit；实际 coverage wall 在 `coverageWallMilliseconds` 单列，不再藏进 identity wall。理想没有新增细节时运行时固定税为0；误差低估域按真实几何界增加必要 refs/triangles，最坏回到完整叶。396052 面诊断的 selected refs138→529、三角形12859→58246，超2px missing3→0，是必要质量成本，不把原低覆盖工作量当性能验收基线。完整大场景成本必须另测。

CPU 容量证明保持原节点预算和全部 GPU roots，使用单个 frozen `GeometryTraversalCertificateView` 共享投影常量、每实例持久 builder 复用 affine/队列/tuple scratch，revision 防止同一对象的新证明命中旧 cut 上界。兼容 publication 只在 instance/geometry、descriptor、asset、bounds、relocation 全部相同后复用 CPU scratch；新帧仍重新 prepare/freeze，abort 仍使证书失效。GPU buffers/feedback/fence 不因 CPU scratch 共享而混用。固定税由每实例多个 typed arrays/closure 改为每冻结视图一次投影准备；最坏节点计算量不变。

上述节点预算在后续同包 CPU 对照后修订：**移动/affine/readiness 变化帧不执行逐节点容量证明**，仅冻结完整 all-LOD instance envelope 并使用原完整 topology/DAG 容量。稳定后仍按每帧16384、每实例4096逐步细证明。32768 moving profile 为32.48FPS/同步P50 14.6ms，0节点38.47FPS/6.0ms，4096节点35.28FPS/9.1ms，均是同v7包10秒诊断窗口、无present证据；不能把该诊断代替最终五站。此处减少的是可选 CPU 证明，不是 GPU 节点/ref 队列、实例或 LOD 质量；空预编码命令的增加由正式测量继续计账。complete forest 可直接入队时不建立每实例 cut Map/stack/key，只有必须拆子树时保原完整分支；readiness frontier 仅在 revision/缓冲/写入位置变化后重传，abort 强制失效。

材质发布先 pack 完整 immutable association，再按所分配 slot 排序合并连续区域，经现有 `GPUCommandContext.uploadRegions` 一次 staging 分配/queue write 后在原 encoder 内复制。slot holes 和其他 live publication 不写；失败/abort 丢 encoder，旧 world 字节不变，generation/最后 reader fence 保留。N 个材质由约11N次 staging/write降到一次 write、2R次 copy（R为连续 slot runs），仍上传完整必要属性和 routes；额外 CPU scratch 是完整 publication 的 material+route bytes，不加私有 submit 或长期第二 material owner。

材质纯编码允许在同一 `GpuMaterialStore` 内按 material/program 各保存一个 bounded CPU memo：canonical身份、binding set、sample texture refs、mip范围和surface slot/revision逐项核对；命中仍重新 patch 全部 material/route generation，资源/slot/publication不复用。abort不使纯函数结果变为committed state，field版本仍只在成功提交时更新。独立 fresh-owner byte comparison覆盖route/mip/residency/numeric/color/binding mutation；不是新旧owner桥或GPU history。实测同包反向material stage最大46.6→6.1ms，world stage61.3→19.0ms；新增持有量上限是一个material/program编码record+10routes，WeakMap随material释放。

后续 CPU 定位还要求分开 demand 与 authored identity：新模型加载意图不取消已经完整准备的 arrival batch；源/材质撤回仍使 candidate 失效。若已发布模型重新被需求而 frozen rows 正准备将其标成 GeometryPending，必须取消该退驻 candidate 保覆盖。新需求保持 dirty/revision，下一 transaction 继续服务，不能以已提交旧 batch 冒充收敛。Native material 初次 snapshot 按约 2ms CPU slice 构建，bin/profile 消费者等待 `nativeReady`，既有 committed world 继续渲染。无纹理/非纹理 Product 依赖的材质不订阅无关 texture-directory 变更；带真实依赖的材质仍完整订阅。Worker directory 缓存使用与 input/ready 相同的 `CookedAssetCredit` 总额度，缓存可回收且不能阻塞最大冷任务；在途关闭 session 后须等 receipt 再 forget，避免异步认证重新安装已关闭目录。当前协议13仅复制 binary descriptor columns、当前页的 block records 和已取得的Range views；group/format object directory 在 Worker 从已认证列派生，几何Worker不再发起HTTP。

返回机位的细层历史还会放大视锥内部的空容量，故零输出证明延伸到空间节点的正常 GPU max-error 测试：使用同一 f32 当前投影与 admitted affine，对生产 shader 的保守像素误差表达式再取更宽上界；只有该上界严格小于冻结 SSE 才记零输出。不是用实际导数的较小界替代 shader 较宽的界。FLT_MAX terminal、near/w、非有限或没有对应投影矩阵时不证明；正交 shadow 没有主视图矩阵时只做空间证明。证明每 View 最多 32768 节点，按实际相交实例公平分摊，每实例最多 256；广度优先覆盖粗分支，剩余分支保完整 residency 上界。GPU 初始 root、所有正常谓词、缺页 demand、恢复与 overflow 状态不变。queue 仍计入需先 enqueue 后拒绝的兄弟。缓存 identity 含当前矩阵、frustum、SSE、viewport、near/orthographic size、instance mutation serial 与 readiness revision；abort 强制重新证明。这是有界 CPU 编码成本，不能称为免费；最终实测须同时报告移动 CPU 和减少的空窗口。

冻结 publication 的重新需求 witness 必须跨 rollback 存活。`ScenePublication.build` 捕获的 `contentRevisions` 决定候选实际能画哪些已发布模型；`isCurrent` 与 `isSuperseded` 都基于这份冻结集合。不能在 abort 清除 `rowsPending` 后改用可变 `wanted` 判定，否则正常 supersession 会被当永久失败，停止自动重试并使返回不收敛。普通未发生新 source/demand 的 command abort 仍不自动无限重试；已有断言继续保留。

上面几项统一接通后集中检查独立覆盖、近裁面/边缘/镜像、容量失败、注册缓存恢复、abort/retry 和 fence，再做完整同场景复测。小样本中的诊断 SSE0 只用于区分 exact 叶与 LOD 误差，不能进入最终性能或质量对照条件。

实施分为三个连续施工部分和一次集中验证，详见[执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。不逐 patch 跑 browser/benchmark，不为 unchanged 测试反复取证；源码/ABI 改完并接通所有直接 consumers 后统一 build/typecheck、必要独立语义/真实 GPU 与固定条件成本。

先用仓库小资产和非零独立边界夹具关闭：三范围、source bijection、multi-root/terminal、group bundle、缺页互补、遮挡反转/恢复、近裁面/非均匀/镜像、packet 跨界、material/alpha/CXY/motion、多个 World/View、abort/retry/late completion、grow/retire/device loss。已有漏 1 像素输入必须保留并通过，不能重写预期。

完整 358M 新 cook 前必须关闭格式/协议接线、容量证书/命令最坏数、真实 GPU packet/key/Surface、exact Query、root 实际 pin bytes、内存准入与小任务提交流水线。随后一次新目录完整 cook，分别计 import/LOD/commit/cache/assembly/publish/independent verify wall 与 CPU/bytes；固定五机位测试首画/完整 root/首次收敛/转向与返回、30 秒真实 FPS/间隔 P50/P95/P99、进程/线程 CPU 与 GPU 各阶段、资源峰值。

新旧 runtime depth 相同只证明没新增差异；新 recipe 的质量要对独立原始 glTF 数值/depth/覆盖/法线/UV/材质与 foliage 对照。旧源对照缺覆盖 0.2302%/1.3670%/1.7950% 不是通过阈值，仍需分类解释；黑细线/碎点不能默认都归 bounds，也不能靠 AO/AA 掩盖。没有完整图像资格就保持 `qualityEvaluated=false`。

完成报告必须分开“新唯一链已接通”“正确性/生命周期通过”“性能实测”“画质资格”。如果新链工作量没下降、prepare 写带宽/empty commands 抵消收益、GPU 总成本没有达到目标，保留失败与对应计数，继续在同一 owner 内纠正；不能报告架构已解决而仅把性能留成一句风险。无可解释正确性问题时，不自动扩展到 SW raster、texture quantization 或完整效果重构。

## 15. 完整场景粗层与加载流水线（2026-11-09）

本节替换此前模型级GPU视锥需求控制粗层存活的策略。源成员 → CPU WorldModelDirectory → GpuModelResidency的有限opening credit → metadata/完整多terminal粗层 → 合并到达的ScenePublication → native world事务。所有成员的粗层租约维持至真实成员撤回/Scene退休，主视图、shadow/light-view、Query/GI共享相同完整基础；相机只驱动GPU的细节页，不再将模型改成GeometryPending。新加入成员仍可分批发布完整Model，不拿部分产品冒充完整Model。Renderer.prepare等待全部粗层；自动渲染允许既有世界继续绘制。没有GPU模型目录、模型bitset回读或恢复需求回放；设备恢复根据CPU成员重建粗层，GPU句柄不跨epoch。

成本依据：完整release的1246产品/3163资产，4155启动页raw payload58,771,216B、编码几何41,417,756B，metadata输入1,161,521,152B；GPU控制列最低291,879,952B（不含余量/扩容旧代/descriptor）。完整根并非免费或最终精细LOD；派生拓扑/描述符、控制表余量和峰值仍进入原预算。示例4GiB页峰值/512MiB控制表/256MiBdescriptor不扩大；低内存配置不足明确失败，不截成员或改质量。根页固定税换取转向无模型退场、反复根页解码/世界材料发布；0%转向收益仍承担完整初始基线，50/100%重复区域省对应模型重新准备。最坏初始metadata/根工作必须完整做，细节依原SSE2补齐。

ScenePublication仅在冷的未完成成员到达时合并到达：32个完整Model、全部尾项、失败/中止或最多128ms唤醒，减少每个完成模型重复整套native发布；初始全部prepare不加窗口，稳定/仅字段路径不付窗口。旧世界/提交语义不变，source撤回、generation、abort/retry和冻结witness仍生效。材质绑定memo按真实StandardMaterial身份继承，图/结构/资源/路由依赖逐项核对；无纹理图不依赖无关texture-set generation。shader descriptor按program/layout/完整profile只保留当前snapshot用到的项。只复用CPU不可变产物，新世界仍拥有自己的GPU publication、数值、引用与最后消费者fence；旧世界结构profile冻结，不能被新unlit/MASK状态污染。固定税为每material依赖核对及每唯一program/profile查找，避免重复lower/binding/约100KB shader compose；未变material0/50/100%对应0/部分/大部节省，GPU上传数值成本仍存在。

几何I/O由CookedAssetPreparation共享信用拥有：先取得完整encoded/decoded/ready最坏额度 → 独立HTTP Range阶段 → 释放IO slot → transfer原buffer的有限views → Worker解码/CRC/SHA/源Query/属性与拓扑 → 有品牌ready receipt → GPU原有上传/地址发布。解码等待不占IO slot，HTTP等待不占Worker；已读但排队字节仍计父信用。located页按有效encoded大小组成逻辑任务，再按真实shard位置合并Range，单Range≤8MiB、gap≤64KiB、总overfetch≤12.5%，不同RequestInit不合并；原pack精确跨度保留。取消单消费者不能释放兄弟仍使用的共享输入，最后消费者取消才中止物理envelope；session/Worker epoch/late completion仍校验。根页与exact Query urgency0，当前细节1、预测2，正在执行的请求不强制抢占。协议13无Worker fetch fallback，不再每个大纯JS metadata任务销毁Worker；真正native冷image导入的退休规则保留。

上游对应与验证证据见现有执行记录及来源账本；该调度为Local integration，持久完整粗层参考NVIDIA，不声称移植Vulkan队列/mmap或单terminal trick。现有产品字节/recipe/源误差/Exact Query不变，无需recook。

主视图页发布不使用VSM的几何damage节流：没有活跃shadow demand context时，保留既有32页/frame、scheduler上传8MiB/frame及64MiB在途/ready背压，按实际物理供给发布；只有真实light-view消费者存在才施加既有64 damage/2M triangle×costScale的软目标。后者估计VSM dirty-page re-rasterization，不能当主视图新增传输成本；同一fine cut会在后续普通帧继续绘制，按全实例三角形数人为限制每页地址发布没有相应的节省。验证负例为已解码940页仍排队约数十秒；主视图取消无消费者的固定税，shadow仍保完整成本反馈/源覆盖/失败与退休。最坏每次正常submit最多32个物理页映射，非无限buffer、私有submit或细节截断；实际CPU/GPU及交互尾部另测，不能把该上限当性能证明。
