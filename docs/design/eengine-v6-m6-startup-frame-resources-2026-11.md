---
state: current
verifies:
  files:
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/assets/AssetRelease.ts
---

# V6 M6：首屏就绪、瞬态水位与 CPU 编码

按 [V6 粗路线](eengine-v6-m1-native-temporal-post-sky-2026-11.md#11-全引擎性能审计结论与-v6-六模块粗路线)启动。M4 的 VT 收敛倍率与 Bistro 峰值仍按 [M4 执行记录](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md#本轮三项裁决停在-m4)原样记账。M6 不改变 Cooked ABI、场景资产、默认分辨率、Surface、物理效果或已验收档位；不把暖帧当首屏，也不承诺 4 GiB 承载任意大场景。

## U1：给共享瞬态纹理池增加软字节水位

FrameGraph 管 graph 内 alias 编码和释放；跨帧仍由 `GraphicsContext.allocator_textures` 以精确描述符复用。已提交的 scratch 可按同一队列顺序立即再借用，但只能在最近 fence 完成后物理回收。resize 的显式 cache epoch、完成后方可复用的 pending、失败与 teardown 保留；M6 水位只针对全局可复用缓存，不向活跃 FrameGraph 借出错误的纹理，也不限制 View history、持久产品或 GPU 未完成工作的峰值。

现有数量阈值（1024 textures）和 3 秒闲置回收挡不住少量大目标留存。对照 GTX 1650 Ti 的两个 1080p M4 原件，正常瞬态纹理 owner 在采样点均为 8 个物理对象、`88,890,240 B`（约 84.77 MiB，不含其他 owner 与驱动）。选择软高/低水位 `128/96 MiB`，不把正常样本的工作集压到高水位之上；扫描时只优先逐出至少两次维护周期未借用、最后一个 fence 已完成的已缓存对象。保留约 200 ms cadenced scan；若一轮预算内无法降至低水位，后续轮次继续。近期工作集大或 fence 未完成可高于水位，不等待 GPU、不拒绝正确的资源。空闲过期和极端数量保护继续存在。

**Cost Card。** 不增加纹理、绑定、GPU ALU、采样、同步、读回或 submit；每纹理仅在构造时核算一次按格式 block 对齐的 footprint，复用现有账本 estimator。每次缓存插入/移除做一次字节加减，复用已有 timestamp 并额外记录维护序号。水位未触发时只有一个常数判断；触发时每约 200 ms 最多检查 32 个已有缓存项，删除仍走相同销毁路径；每次删除的数组位移沿用现有缓存组织。若可回收字节占超额量的 0/50/100%，最多收回 0/50/100% 超额（最后整纹理允许跨过低水位）；没有 fence 资格时不会为了账面数字移入 pending。验证压力下降及新一轮稳定复用，若稳定 1080p 产生持续分配/销毁则修正策略，不通过降档补偿。

## U2：用首屏依赖决定预热顺序，不再加一层队列

`RendererCore.initialize` 已预热设备/Profile 级 PSO；`preparePublication` 已在材质和像素准备间并行准备已知几何，RenderWorld 仍原子发布粗层；符合条件的既有 bootstrap 与完整材质升级不变。现有每 device 四个编译 credit、Native material 优先，不能把「新增并行」当成果。先用同资产的新 Document 对齐导航→首个 GPU 完成、第一份完整材质、首视角及稳定就绪，关联发布 admit/build、PSO 排队与 driver 时间。优先验证能否把**能够提前知道且首帧必需**的 variant 提到缺口里，或从首帧关键路径挪走实际不消费的 variant；不要搜索/编译全效果笛卡尔积、动态改变已选变体或无限提高并发。若重排不减少关键路径，保留当前队列而不是改画面。

不保留提前调度整个固定 VSM 批或提前创建 SSSR owner：两者确实前移 PSO，但本机两场原 Cooked 对照不能证明净提速（实测见执行）。完整帧保留原就绪门槛、Native 优先及每设备四个 credit。下一个冷编译候选必须减少实际重复任务或明确其关键路径，而不是只移动已计入的工作。

只把 compute 编译诊断移出成功路径也不是已接受方案：没有减少真实 driver PSO 数，Bistro 端到端未获益，继续保留原有完整源码诊断。在改动材质编译边界前，先分开测真实进程工作：COOKED 资产导航及粗层入场、Native 冷布局、同 source/entry/profile 的 driver 前端与 PSO 时间、完整材质提交、后续可见几何和 VT。两个已验资产没有可选 startup index，不以重 Cook 替换此基线。

## U3：定位编码与大场景发布

先区分主线程 FrameCoordinator/FrameGraph 编码、上传准备与 driver 异步编译；报告实际 active View、提交次数、改动实例/页数、绑定命中、临时 bytes 和长尾，隔离 M4 VG/VSM GPU 峰值。Uniform、bind group 或发布聚合只在同 workload 有热点时实施，继续复用各 owner 的 GPU identity、范围和 fence；无同帧 CPU 等待 GPU，无新 frame submit。

先移走确定性的稳定帧重复扫描：`GpuNativeMaterialScene` 在快照发布时缓存其现有 binding 列表是否使用 VT；当前及后续 View 查询同一个 `prepared ?? candidate ?? active` 快照标志，仍由最后消费者发布反馈。每快照一个布尔量和一次最多 `O(B)` 冷扫描（`B` 为物理绑定数）；稳定帧从最多每次 `B` 次探测变为一次 `O(1)` 标志读取。无/末尾命中省得最多、首条命中几乎无收益；单 View 的末消费者直接用末 View 身份短路，不分配 slice；多 View 保持原顺序与实际 native publication 语义。不把这类 CPU 小项误称为大场景发布提速。

`ScenePublication.pendingModels` 由延迟 GPU 收敛观察频繁请求。以当前目录 membership revision 和**已经提交**的粗层集合做交集缓存：只有目录成员变动或新的粗层 commit 才重算；如果当前 membership 与已提交 revision 一致，直接用目录总数减已提交成员数，不扫全场。修正相同数量、不同身份时不能用减法的情况；abort 不发布候选集合，但新的目录仍会使缓存失效。Cost Card：保存一个可空计数；没有新增 GPU、临时数组、绑定或提交。稳定/提交代次一致时 `O(1)`，只有目录已变而尚未切换发布时第一次观察为 `O(M)`（`M` 为当前粗层 Model 数）；若每次观察前都变目录，收益为零，若一半能复用约少一半查找，完全稳定则不查逐模型身份。它减少发布观察的 CPU 工作，不改变每批数量、可见工作或资产到达时序。

`AppearanceProgramRegistry` 复用设备同一份 PSO 精确 key。已复用的 Native Surface 描述在生成时变成该 registry 认可的深不可变标准描述；对这类对象，以弱身份记住该设备已校验的 canonical key，同时仍走原按完整 key 的容量与 lease。任意外部/手写可变描述每次照常快照和校验，不以对象身份猜内容。Cost Card：每个仍可达已校验描述保留一个弱映射条目和原 canonical key（上界按完整 WGSL 上限 512 KiB 加 layout）；冷提交多一次不可变规范化，替代后续每次 acquire 的规范化、两次编码校验与串行字符串生成；0/50/100% 复用最多减少约 0/50/100% 重复规范化，未减少真实 PSO 数、GPU 工作或提交。需测封装的重复发布并记录实景端到端差异；不能把局部 CPU 省时当作冷首屏达标。

正式验证原 Cooked Bistro、Dungeon 的冷→暖和 resize/多 View；实景与独立 watermark 夹具分别报告，不将 `ResourceAccounting` 估算称作实际 VRAM。结论只记入 [M6 执行记录](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md)。

## U4：先移除 Cooked 准备的真实串行依赖

此前三次编译重排没有缩短 Bistro 全链。`AssetReleaseScene` 的 Model recipe 已有完整 `geometry` 和有序 `materials` 身份；准备时却先等 shared geometry 元数据、WASM 分析，然后才请求材料所需 Image5 目录。改用同一 Model task 同时开始这两条互不依赖的 CPU 链；单 Model 仍按原顺序取得材质，Model 并发保持 `GpuModelResidency` 的 8 个开模 credit。两边准备齐且未取消才交给原 `mapProduct`，不提前发布半个 Model、不跳 alpha、也不引入另一套 GPU owner。取消仍通过已有 model/source signal 且所有已经取得的材质引用归还原 owner。

第二个串行点在已有的 `readPages`：页批已形成却逐个等待 G/Q locator。按原 ID 先聚合同一批引用，调用 `AssetRelease.locations` 一次，复用同 prefix 去重、`#pending`、既有 locator cache 上界与已有读 credit，回到原页序生成 spans；render 不请求 Q，query 保留非相邻范围、页 hash、取消及逐页验证。页批与 GPU 容量、单提交和原 renderer warm/冷路径不变。

**Cost Card。** 每个已有 Model 最多一个重叠材质链、一只 join；额外临时对象仅属现有八个打开 Model 和原 material lists。字节、decode、PSO 和 GPU 工作不增加；失败可能已启动原先不会开始的另一链，但受相同 credit 并按原事务清理。Locator 批最多原 64 页 × G/Q 两个 ID；临时 `O(128)` IDs/location references、无持久字节或新 range 槽。无独立等待时净收益近零，50/100% 可重叠时按实际相交时间省半/全部串行段，不相加 worker 或 I/O 累计时间。用原包两场及相同材质/页身份、首帧/首完整材质/完整视角、发布总量、CPU 和峰值裁定；若重复收益只在一场或局部成立，保留原件并分清验收缺口。

## 余下收口：区分外部等待、驱动编译和编码长尾

### V6 整合候选：Release 有界定向唤醒（Q0）

当前 Bistro / Dungeon 导航至首个 GPU 是 20.43 / 8.04 s；首次图门仅 154 / 147 ms。先删除资产读取前沿的可证重复工作：现役 Release 四槽 I/O 每归还一槽，会唤醒所有挂起的 locator/metadata 读取，未获槽的重新分配 promise 和 abort handlers；大 Material 的 locator 并发可触达 256 个前缀。保留相同范围、字节和认证边界，复用已有 `CookedAssetCredit` 的 FIFO 定向唤醒，读取 credit 从启动到检验完成交还。冷 `readMany` 同一批使用现有 `locations` 按前缀合并，和 G/Q 批共用认证与 LRU。Cooked Worker/VT 八槽仍独立；这不是扩大读取并发，也不承诺 VT 或 driver 编译提速。

**Cost Card。** 每次读取新增一个现有 credit 节点（仅挂起至准入）与 release 计数，不增加 payload、持久缓存或 GPU bytes/ALU/samples/barriers/dispatch。`W` 个同时等待、一次释放一槽时删除 `W−1` 个无效恢复和 listener 重新注册；`W=1/2/256` 时省 `0/50/99.6%` 的恢复。批 locator 增加临时分组、每前缀只等一次共享 I/O；无同前缀重复时分组有少量 CPU 税。FIFO 对极高并发的大字节请求允许正常反压，当前默认四槽且每任务至多 8 MiB 时 64 MiB byte credit 不构成 HOL，16 槽自定义会显式受双预算限制。关闭时挂起调用取消，单 locator waiter 取消不撤销 sibling；不改发布/认证规则。保留条件：定向证明取消与完整认证，真实两场复测首屏和暖帧；局部调度收益单列。

1. **先固定身份、再画关键路径。** 用相同原 release / 相机 / admitted Model 集，记录每批 Model 的 geometry descriptor、有效 G/Q、材质目录以及可用粗层的开始/完成；用已经存在的编译记录同时对齐 `AppearanceProgramRegistry` 的完整 WGSL/layout identity、队列和真实 driver PSO 调用。用发生时间和等待边界识别最后阻塞者，不用累计 CPU 或编译时间推算。跟踪完整材质前后的首批原输出以及完整视角，防止把工作后移冒充收益。
2. **只消除被证实的重复工作。** 若同签名确实多次调用 driver，就修精确 key、保留 owner 或重复准备；等价必须覆盖源码、入口、布局与 capability，不能跨设备持有 pipeline。若签名原本唯一，就从前端 shader 结构与上屏临界材料入手，先做成本和独立数值测试，不为了少编译改成 VM 或删效果。若等待主要在 source/codec，则继续用批次、验证 lease 和真实失败语义消除串行依赖，不加生产 A/B 开关。
3. **CPU 和生命周期独立验收。** 同已提交场景与相同移动/发布情况下对比 `ViewPrepare`、`FrameGraph encode`、普通 render CPU P50/P95；只有明确热点才继续改 uniform 或绑定。用 ABBA 同资产、相同图与各视图输出，补实际 resize、多 View、abort/retry、release 和终态账本；复测必须同时保住首帧、完整材质、完整就绪、暖帧尾部与 GPU。当前没有用户指定的固定倍数，不自定宽松阈值；重复窗口出现回退则保留原因/原件，不以缓存回收或单场提速代过。
