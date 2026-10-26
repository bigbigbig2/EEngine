---
id: eengine-devtools-system-spec
state: current
verifies:
  files:
    - OEngine/src/debug
    - OEngine/src/devtools
    - OEngine/src/framegraph
    - OEngine/src/gpu/GraphicsContext.ts
    - OEngine/src/gpu/GpuQueueEvidence.ts
    - OEngine/src/gpu/GeometryPageStreamingRuntime.ts
    - OEngine/src/gpu/VirtualTextureResidency.ts
    - OEngine/src/render
    - OEngine/src/shaders
    - examples/integrated
    - validation
---

# EEngine DevTools 系统规范

审计基线：`2e7b9f047bff3ff3c5543b2a7ec4a2bc650cc93d`，2026-10-26。
本文是**最终目标规范，不是全系统已实现声明**。Stage 0–1 已完成；Stage 2 生产采集与直接消费者已切换至唯一 Runtime / FrameStore，旧 profiler/history/Inspector 已删除，核心验证通过，但完整 validation 宿主的 measurement 验证尚未全部闭合。Stage 3–6 的深层工作指标、资源覆盖、Controls/UI 与完整分析仍未完成；逐阶段验证及限制只读执行计划。
唯一配套实施依据为[执行计划](../next-execution/EEngine-DevTools-Execution-Plan.md)。
[原提案](../reviews/EEngine-DevTools-Final-Architecture-Design.md)保留为历史输入；冲突时以本次源码核对后的决策为准。
`verifies.files` 表示本规范的源码依赖，不表示这些文件已经实现本规范。

## 1. Purpose / Goals / Non-Goals

DevTools 要回答：一帧实际执行了什么、花费在哪里、处理了多少工作、资源为何增长、数据是否可信，以及工具本身增加了什么成本。
它服务当前 native GPU-driven Renderer，并为已有 VT、后续光照等 owner 提供同一接入边界。

目标为唯一数据源、严格异步关联、可测扰动、有界内存、可离线比较、可定位真实工作。
不承诺 WebGPU 无法提供的硬件计数器、物理 VRAM、CPU/GPU 校准时钟或 per-dispatch timestamp。
不构建通用 telemetry 平台、任意对象编辑器、第二套 FrameGraph、第二套 renderer history 或通用插件框架。
不通过减少渲染工作、降低画质或关闭生产反馈取得“低开销”。

设计遵循五条规则：源码决定事实；正式 owner 提供事实；诊断不决定本帧 GPU 工作；未知显式保留；替代闭包切换时立即删除旧 owner。
开发工具数据的完整性与渲染 publication 的完整性同等重要，但工具容量不足只能丢诊断，不能丢正式像素/页面/工作。

## 2. 当前源码事实与审评结论

### 2.1 一帧的真实路径

关键入口是 `render/pipeline/RendererCore.ts::render`，不是 Inspector。
publication/pipeline/admission 的等待发生在 profiler begin 之前；被推迟的调用可能根本没有进入帧事务。
`FrameCoordinator.beginFrame` 分配现有三个 command slot，latency/throughput 分别限制 2/3 个 in-flight frame。
`FrameProgramLowering` 构图，`CompiledFrameGraphCache` 持有已编译拓扑，`FrameGraph.execute` 绑定当帧数据并执行。
`ShadeGPUCommandContext.finish` 依次执行 finish 前回调、query resolve、encoder finish、queue submit、捕获 completion fence、publication/finished 回调和异步 timing download。
渲染主帧保持一个主要 encoder/submit；资产、环境准备等已有 one-shot submit 不能伪称不存在。

`RendererCore._frame_count` 只在成功提交或异常但已提交时递增。提交前 abort 后重试会重用 renderer frame index。
TemporalFabric 的 begin/commit/abort 负责 jitter/history，不是诊断身份分配器。
completion fence 负责 admission、retirement 和异步反馈的安全点，不代表硬件 GPU 执行耗时，也不证明已经 scanout。

### 2.2 审计基线中存在的系统（Stage 2 已替换）

| 真实模块 | 写入与消费者 | 审计发现 / 最终处理 |
|---|---|---|
| `debug/FrameProfiler.ts` | Renderer、GraphicsContext、command、VSM、ViewContext 写；示例/benchmark/Inspector 读 | snapshot 数组与 maps；再生成 ProfileHistory；异步 counter 仅传 frameIndex。整体替换 |
| `debug/profiling/ProfileHistory.ts`、`ProfileFrame.ts` | FrameProfiler 写、UI/capture 读 | Map、排序、深拷贝/冻结；第二份权威历史。删除 |
| `addons/inspector/LiveProfilerStore.ts` | snapshot 通知写、各 panel 读 | 第三份 timeline；另有 `Inspector.domainEvidenceByFrame`。删除采集与存储职责 |
| `render/FrameCoordinator.ts` | submit/completion 时写、evidence() 读 | 即使 profiler 关闭仍 push/freeze/shift 两套 600 项样本。保留 admission/fence，历史迁入唯一 Store |
| `debug/BenchmarkHarness.ts`、`BenchmarkRunController.ts` | measuredFrames、record 模式和 capture | 独立克隆/统计；迁为 capture 驱动。保留离线比较与证据策略 |
| `GpuNativeMaterialScene.ts` / `native_surface.ts` cost slices；VSM receiver diagnostics | 编译期 flag + 各模块 URL 参数；validation runner 使用 | 真实实验能力，改变 shader/工作；纳入显式实验 profile，不能当普通生产计时 |
| `validation/tools/dungeon-gpu-audit.mjs` | 浏览器原型拦截、自建资源记录/编译调用历史、暂停式 readback | 有独立验证用途，也有旧字段/产品假设；退出 active performance 数据链，oracle 语义迁实际 fixture |
| `profiling/PerformanceCapture.ts`、`ChromeTraceExporter.ts` | 序列化 ProfileFrame | schema1 状态表遗漏 not-sampled/not-applicable；trace 把 frameIndex 当时间。重写 |
| `framegraph/GPUFrameTiming.ts`、`GPUTimer.ts` | command encode→resolve→延迟 map | 有价值的 query 页/有界并发基础；重构保留 |
| `framegraph/GPUPerformanceTimer.ts`、`gpu/GPUStatisticsHistory.ts` | 前者有旧单测，未发现生产调用；后者未发现外部消费者 | 另一 timer/history，删除；不扩建 |
| `debug/GpuReadbackRing.ts`、`GpuFrameCounters.ts` | 固定 ring / counter ABI；VSM/geometry 等写 | 保留 ring 机制与真实 producer，补身份与能力语义 |
| `profiling/ResourceAccounting.ts` | 各 GPU owner create/retire/destroy 写 | 有用的物理资源账本，不是另一帧历史；迁至中立资源层并修复覆盖/unknown |
| Geometry/VT production feedback | streaming/residency 自有 ring/状态机 | 正式算法输入，必须保留，Off 也正常运行 |
| `RenderDebugView.ts` / `RendererDebugConfig.ts` | 静态能力与旧 UI 配置 | 一些视图无产品却声称 supported；配置未发现活跃接线，退休旧接口 |

这不是简单叠加 profiler UI 的任务。重复主要在**帧存储、历史、模式和归因**，不在所有带 readback 字样的代码。
额外审计发现：上述 audit 脚本给部分 descriptor 添加 COPY_SRC，按 label 追踪资源；其 vsmHeaders 仍读取当前接口已无的 casterRecords，query-key 读取也依赖不再有的产品。
不能用这条脚本能导出 JSON 来证明它仍准确；不得把它的私有资源表或全量 descriptor monkeypatch 搬入新 Runtime。

### 2.3 与原提案的冲突及最终选择

| 分类 | 原决策 / 假设 | 当前事实与最终决定 | 代价 |
|---|---|---|---|
| A：方向正确，代码未达到 | 一套 Store、被动 UI、严格 identity | 保持；替换三份以上历史和异步 current-frame 推测 | 必须同时迁移所有直接消费者 |
| B：设计理解需修正 | rendererFrameIndex 可作 frame 主键 | abort/retry 重用；改为独立 attempt identity，submission/temporal 是上下文 | 新增小型身份协议 |
| B | VT 尚属未来接入 | `VirtualTextureResidency/Feedback` 已在生产；纳入本模块，保留正式反馈 owner | 审计两个现有 streaming 域 |
| B | Surface/Material/Lighting 可逐层计时 | 重建/材质/光照/VSM sampling 融合；只报告真实 native pass 时间，内部成本用工作量或模型解释 | 不再显示虚假的细分 ms |
| B | VSM filter 分项已经真实 | `vsmTimingDiagnostics()` 字符串包含规则将整个 Native Surface 计为 filter | 删除该归因 API，由真实 scope/counter 替换 |
| B | 有指标名/视图名即支持 | 旧 AO/SSR capability 与当前 shader 不符，若干 surfaceFlags 传 null | 必须按实际 profile/product 宣告能力 |
| C：双方优化 | 多层 registry、通用 evidence 对象、每帧不可变快照 | 收敛为静态 catalog + owner 显式采集函数 + 一个数值 Store，按需物化只读视图 | 需制定固定容量与版本协议 |
| C | 后期最后一波统一 Hard Cutover | 新核心闭包完成后早期原子切换，替代后立即删除；余下阶段增加域能力/UI | 切换阶段允许暂时断链，边界不能双系统 |
| C | 阶段时间之和代表 GPU Frame | 只能称 measured scope sum；command copy/gap 和重叠语义不在和中 | UI 必须显示覆盖范围与计时类型 |

总体判断：**方向成立，需要中度架构调整，部分数据正确性协议必须重设计**。
这不是要求把优秀的 FrameGraph、Temporal 或 residency 重写来迎合工具。

### 2.4 GC、CPU 与 GPU 扰动证据

当前 `FrameProfiler.begin/endFrame` 反复创建 record/set/span，结束时克隆并冻结 ProfileFrame、通知快照；history getter 再克隆。
`ProfileHistory.values/latest` 排序，patch 再复制，Inspector 再缓存并读取当前域 evidence；晚到第 N 帧通知可能配上 N+2 的资源/驻留状态。
`ShadeGPUCommandContext` 用 Proxy/Map/闭包/rest args 观察 raw encoder/pass，FrameGraph 每 pass 创建执行闭包；诊断关闭也存在部分 descriptor/closure 构造。
GraphicsContext memory 聚合会调用多个较重 evidence getter，并多次扫描 ResourceAccounting。
`GpuQueueEvidence.writeGpuBuffer` 还把 typed-array 的 offset/size 当字节计，未按 API 的元素单位换算；writeTexture 则把剩余 source byteLength 当上传量，未证明等于所写 region。
上述是分配/数据流事实，**没有在本轮测量它们各自耗时或宣称净提速**。

GPU 当前有 timestamp marker、query 页、counter 清零/复制/readback 与额外 VisibilityCounter 全屏扫描。
VisibilityCounter 统计 syntactically valid VisibilityKey，不等于真正 shaded pixels 或硬件 fragments。
关闭 Live 必须删除这些可选工作，不能删除正式 hierarchy/VT feedback 工作；更多 counter 也不能无条件进 steady shader。

## 3. 最终架构与命名

```mermaid
flowchart TD
  R[Renderer / FrameCoordinator 事务与提交] --> D[DevToolsRuntime]
  G[FrameProgram / compiled FrameGraph 元数据] --> D
  P[各 owner 的显式 Timing / Metrics / Debug 产物] --> D
  Q[唯一诊断 Query 与 Readback 机制] --> D
  L[ResourceAccounting 当前资源账本] --> D
  F[生产 Geometry / VT feedback owners] -->|已消费事实与源身份| D
  D --> S[Canonical Frame Store]
  S --> U[DOM / Canvas2D UI 与 Overlay]
  S --> C[Capture 选择与保留句柄]
  C --> E[JSON / Perfetto export]
  E --> X[离线 Compare / 自动化]
  U -->|显式 control requests| D
  D -->|现有 setter / prepare transaction| P
```

唯一 public 产品名为 **DevTools**；Diagnostics 指渲染诊断数据整体，Timing 指时间观测，Metrics 指有单位和质量状态的数值，Work Metrics 指工作量指标。
Evidence 表示一条数值的来源/覆盖证据，不另建 EvidenceStore；Counters 是 producer 的计数实现，不是另一公共指标系统。
Frame Store 是唯一权威 frame diagnostics 数据源。Resources 账本、GPU feedback/history 是生产状态，不是第二份 diagnostics history。
Capture 是 Store 中一组 frame 的保留/冻结句柄；Export 是离线产物；Compare 只读 capture。

目标代码边界：`src/devtools/` 放 runtime、store、identity、catalog、timing/capture/control 协调；
`src/addons/devtools/` 放可选 DOM UI；中立资源账本放 `src/gpu/ResourceAccounting.ts`。
query/readback 已有实现以原位重构或移动保留算法，一次切换后不能同时存在两套实现。
不为每种 metric 建 class，不要求每个 owner 实现通用插件接口；固定模块直接注册静态描述和显式函数即可。

## 4. Runtime Modes

| 模式 | CPU / 内存 | GPU | UI / 生命周期 |
|---|---|---|---|
| Off | 不建诊断 frame/span/metric 对象、不扫 evidence、不维持 profiler history；保留极小配置/身份计数与生产账本 | 不新编诊断 query、counter、copy、scan、map；生产反馈正常 | UI 可完全不存在；已有提交结果允许异步收尾 |
| Live | 有界 frame ring、固定 descriptor、按组采样，读取低频增量账本 | 可选 timestamp、少量既有 header copy；禁用常驻全屏诊断扫描 | UI 限频且隐藏即停止绘图；保留配置可见 |
| Capture | 预协商 frame/byte/scope/counter 上限，有限录制与 drain | 更多真实 scope 与选中的 reducer/readback；仍有界、不多 submit | 不能无限录；到容量自动停止并报告原因 |

mode 与 UI 可见性分离。打开 UI 不隐式开始 Capture；UI dispose 不恢复一份旧 profiler 设置。
采样决策在 admitted frame begin 固定，frame 内不可改；timestamp 与 counter 组独立采样，不要求每帧同时存在。
结构性 profile 变化在下一 frame 准备，不在 pass 内临时编译。
Off 接受控制请求，Debug View 可以独立开启；如果视图改变渲染工作，必须记录这种测量条件。
“Off 无 readback”严格指**无新增诊断 readback**；退出 Capture/Live 的 drain 和正式 feedback 分别列出。
检验 settled Off 时应先等诊断 drain 完成；不得在 render loop 等待它。
Off drain 结束后退休/释放 DevTools 独占的 query、staging、counter/reducer GPU 资源，清除未保留的 Live 记录和动态引用。
CPU Store使用单个H+C平坦列池：无Capture时释放整个池；有已保留Capture时池保留到release，允许空Live前缀继续占用，避免packing/copy和第二Store，必须如实计入reservedTypedArrayBytes。
已冻结 capture 等候导出/release不产生新frame采集；生产绑定所需counter sink、feedback与资源账本不在释放范围内。GPU ring生命周期由composition接线负责，不能仅凭CPU mode字段认为已释放。

## 5. Frame Identity 与提交协议

身份的最小语义合同如下；实现可用数值列，不要求热路径构造这些对象。

```ts
type FrameKey = Readonly<{
  sessionId: string;       // runtime 创建时一次生成，跨 capture 不重建
  deviceEpoch: number;     // device replacement 后改变
  attemptSerial: number;   // 每次 admitted render attempt 严格递增
}>;
type FrameContext = Readonly<{
  rendererFrameIndex: number;
  submissionSerial: number | null;
  topologyId: number | null;
  configRevision: number;
  outputRevision: number;
  temporalRevision: number;
  temporalFrameIndex: number | null;
}>;
```

主键是 `(sessionId, deviceEpoch, attemptSerial)`，**不是**所有上下文字段的笛卡尔积。
Store 的 slot index/generation 是存储防重用凭证，不对外代替 FrameKey。
rendererFrameIndex 在重试可相同；topology/config/output/temporal revision/capture membership 都是当帧事实，不重新命名旧 frame。
不把不存在的 swapchain serial 强加给生产系统：outputRevision 由实际 resize/configure 事件产生。
所有序号必须为 safe integer；耗尽前终止会话并显式报错，不能截断成 u32 回卷。

`GpuQueueEvidence.submitGpuCommands` 成为 device queue 提交序号的唯一分配 seam。
queue.submit 正常返回后记录一个 issued serial；这只证明 host 已发起，不证明后续 validation/执行成功。
同步 throw 不产生 issued record；异步验证失败使有关结果 invalid，无法精确定位时标记受影响区间，不能声称执行通过。
非主帧 one-shot/tool submit 使用显式 job/unframed identity，仍有 serial，不挂到当前/下一 frame。
deviceEpoch 改变后 serial 可重置；不同 runtime 共用 device 时 serial owner 仍是 queue，FrameKey 各自独立。

提交前 abort：frame 标记 aborted，取消 encoded tickets，不消耗 renderer 成功帧；下次 attemptSerial 不复用。
提交后 observer/publication throw：保持 issued identity/fence/tickets，标记 submitted-with-error；不得当成未提交取消或复用 GPU 资源。
GPU 结果按 ticket 捕获的全 FrameKey、Store generation、producer/sample id、query/ring generation、issued serial 校验。
mode 变化、capture stop、resize 后晚到数据仍可回填**原 retained frame**；不能因当前配置不同错杀有效旧结果，也不能写入新 frame。
device loss/dispose 使未完成样本终态化；旧 epoch callback 只清理自己的资源，不允许复活 frame 或重复计数。

admission-deferred 不伪造一帧：低频记录 deferral 次数/原因/区间；启动 pipeline/texture/IO 等记独立 job。
需要精确调用分析时 Capture 可记录有界 CPU render-call span；它与 admitted frame 通过显式 relation 关联，不能计算成另一套帧。

## 6. 生命周期与异步关联

```mermaid
sequenceDiagram
  participant R as Renderer / Coordinator
  participant D as Runtime / Store
  participant F as FrameGraph / command
  participant Q as Queue / Query / Ring
  participant V as UI / Capture
  R->>D: admitted begin: 新 FrameKey + frozen sampling decision
  R->>F: prepare / bind / execute topology
  F->>D: CPU scope / workload facts（数值 id）
  F->>Q: native timestampWrites / selected counter copies
  F->>Q: query resolve + staging copy（同 encoder）
  R->>Q: finish + queue.submit
  Q-->>D: issued serial（绑定原 FrameKey）
  R->>D: CPU end: submitted / aborted / submitted-with-error
  V->>D: 读取 revision r，可见 pending
  Note over R,Q: 后续 CPU frame 可运行；不 await 诊断结果
  Q-->>D: 延迟 map 结果 + 原 ticket
  D->>D: 校验身份/代际/字段状态，patch revision r+1
  Q-->>D: completion observation（复用生产 fence，独立于 query）
  D->>D: 所需 producer 终态后 finalize
  V->>D: 消费原 frame 新 revision / capture drain
```

CPU frame end、queue completion、query ready 是不同事件；结果可以不同顺序到达。
每条采样字段只允许 `pending → available/invalid/dropped/unavailable` 一次，终态不能被晚到 callback 改写。
frame finalization 等待当帧实际申请的 producer，不等候未采样/未支持项。
Live frame 被淘汰后 callback 只记录 expired/dropped 汇总；它不能通过 frameIndex 找新 slot。

## 7. Canonical Frame Store / Data Model

采用一个有界数值 Store，而非每帧深度不可变对象树。
固定 header 列存 CPU 时间、FrameKey 数值部分、context、状态和 revision；按采样 profile 预建有界 span/metric 数值区。
catalog 保存静态字符串、单位、producer、质量规则；frame 保存数值 id、value、status、source relation。
只有激活组被初始化/写入，不逐帧扫全部 metric catalog。
已登记的 topology/config/resource checkpoint 用 id 引用；目录/拓扑在引用 frame/capture 退休前不可回收。

容量在进入 Live/Capture 前确定：Live frame capacity `H`、capture frames `C`、每 frame spans `S`、metric slots `M`、jobs/events `J`、topologies/config versions `T` 和总 byte ceiling `B`。
先算尺寸再分配；使用平坦 typed arrays/固定块，不实现通用 arena 框架。
接入新 profile 超限则拒绝/降低**诊断范围并记录**，不能在 encode 中扩容或截断正式 work。
query scope 上限不能按 material instance 数增长；按真实 native pass/route/window 的最大计数协商。

Capture 预留自己的 Store slots。录制帧只在这些 slots 写一次；Live 时间轴保存同一 frame 引用，不复制进 Live history。
普通 Live 帧在环中复用；已被 Capture 引用的 slot 不复用。整个 Store 最大 frame slots 为 `H + C`，并受 `B` 约束。
只允许一个 recording/draining capture；已 final capture 留在 Store 的保留区，释放后才能再用其预算。
若需保存多个结果，先导出离线文件并 release；不在 runtime 无限累计 captures。
停止后可以恢复 Live，在普通 H 环写新帧，原 capture slots 继续 drain。

UI 通过 `(FrameKey, revision)` 读取短期只读视图；跨 event-loop 保存时必须重验 revision/generation。
需要长时间选中旧 Live 帧时显式冻结有限范围为 capture，不能偷偷 pin 任意数量 slot。
外部 API 可以按需物化不可变 snapshot（UI 低频/离线/导出），但禁止每 frame notify 深拷贝整个 history。
通知只带 dirty revision/range，合并发送；UI 停止读取不阻止 GPU 清理。
Runtime 是 Store 的唯一 writer：先校验整份 patch，写完数值后一次发布 revision；读者不能看到一半新值、一半旧状态。
worker/job 通过有界消息提交结果，不直接修改 UI 可见 Store；通知回调异常不得回滚已完成数据或阻止 GPU 清理。
jobs/events/catalog/topology/config 也受 J/T/B 限额；版本仍被 frame 引用时不能强行淘汰。录制超限终止并报告，不能静默丢失引用。

metric 的固定描述至少有：稳定 id、unit、scalar type、producer owner、适用 profile、来源语义、采样组、覆盖域、聚合规则。
metric sample 至少有 value/status、source FrameKey 或 observation/job id、observedAt、source revision/age、instrumentation profile。
已有 production feedback 若只有 source renderer index，需在 owner reserve 时捕获对应 FrameKey 的可选诊断关联，不能回包后用当前帧推算。
无源帧证明的 residency snapshot 是 observation（观察时状态），不能伪装成某个过去 frame 的生产结果。

## 8. Failure / Unknown 语义

| 状态 | 含义 | value |
|---|---|---|
| available | producer 对指定源、单位、完整写域给出有效值 | 必须 finite；整数精度/溢出规则明确 |
| pending | 已申请，尚未异步完成 | null |
| not-sampled | 支持，但本帧采样策略未选择 | null |
| not-instrumented | 源码尚无对应 producer | null |
| not-applicable | 本 profile 没有这种工作，如 XeGTAO 独立 history | null |
| unavailable | 环境/feature/隐私/API 不提供 | null + reason |
| unknown | 事实存在但大小/来源等无法确定 | null + reason |
| dropped | ring/Store/采样容量或 drain deadline 丢弃 | null + reason |
| invalid | identity/overflow/数值/validation 失败 | null + reason |

Late 是到达延迟属性（observedAt、latencyFrames/ms），不是把一个正常 available 值变成失败。
超 deadline 后 arrival 只增加 late-discard 计数，不覆写 capture 终态。不要同时创造 `late` 和 `available` 两套互斥语义。
缺失字段不是 0；available 0 必须有真实 producer 完整写入/reset 证据。
GPU u32 累计溢出必须报告 invalid 或独立 overflow；u64 在 JSON 中用十进制字符串并声明类型，不能静默损失整数精度。
聚合只用合法样本，显示有效样本数、coverage、drop/pending 数；不把 unavailable 补零参与平均。
离线 parser 校验状态和值配对、引用完整、单位和 safe integer；不静默删除未知 major schema 字段后声称兼容。

## 9. Timing：四级导航，真实边界

导航层为 **Frame Program Stage → FrameGraph Pass → Native GPU Scope → Work Metrics**。
前三层是执行关联，第四层可以关联多个 scope/owner，不要求形成可相加树。
例如 Surface 内 VSM sampling 属 Surface physical scope，同时关联 VSM 语义；不可在 Surface 和 VSM 总时间中重复求和。

Stage 必须来自当前 `FrameProgramStage`：visibility、hzb、local-light-work、xe-gtao、vsm、surface-cache-gi、surface-cache-gi-gather、sssr、surface、sky/background、aerial、temporal、radiometry、bloom、debug-view、present 等真实分支。
UI 可做 Geometry/Lighting 等导航分组，但不能制造生产不存在的 pass/timestamp，也不能覆盖原 stage id。

CPU 使用 `performance.now()` 的单一 host clock，按固定数值 scope id 记录 prepare、graph lower/compile、encode、finish、submit API wall time、frame-call/job。
inclusive/exclusive 时长只有真实嵌套关系才求差；异步 pipeline 编译记录 queued/start/settled wall time，host API 调用时长不是编译总耗时。
不使用 queue completion latency 冒充 GPU time，不用 FPS 倒数冒充 renderer CPU 工作。

GPU 基线只依赖 negotiated `timestamp-query` 和 native render/compute pass `timestampWrites`。
没有该 feature 仍可采集 CPU/work/resources，并返回 GPU timing unavailable；不创建非法 query。
当前 Renderer 已在 adapter 支持时请求该 feature；保留创建期协商，不因 Off/Live 切换重建设备。外部注入的 device 未启用时不能运行期补开。
一个真实 native pass 可有一个起止 scope，不能在同一 pass 内为每个 dispatch 伪造独立计时。
默认 Live 使用被选真实 pass 的时间，Capture 可增加明确标记的空 timestamp marker pass 以取得 command envelope；marker 增加的 GPU 工作必须显示。
不为得到细分耗时拆正式 pass、拆 fused shader 或多 submit。

分别命名：`cpu.renderAttemptMs`、`cpu.encodeMs`、`queue.completionObservedMs`、`gpu.scopeDuration`、`gpu.measuredScopeSumMs`、可选 `gpu.commandEnvelopeMs`。
没有 envelope 时 `gpu.frameElapsedMs` unavailable。子 scope 之和不是整个 GPU frame；有 envelope 也不能未经非重叠/同钟证据求“空洞时间”或硬件利用率。
timestamp 是 nanoseconds、implementation-defined origin；保留原 u64，先做 bigint 差值后转换 duration。
精度可能被浏览器量化，设备计数器也可能重置；负 delta/异常间隔使样本 invalid，不让渲染崩溃，不硬钳为 0。
同一可比较 clock domain 的 GPU raw 起点可用于 GPU 内部 timeline；未有证据时只导出独立 scope duration。
WebGPU 不提供本规范所需 CPU/GPU calibrated timestamp，禁止画出虚假的 CPU→GPU 排队时间。

## 10. FrameGraph 接入

生产 `FrameProgramLowering` 在 graph node 创建时显式传 `stageId / ownerId / logicalPassId / role`，
用薄 metadata 参数或局部构图上下文传递；不再正则解析 pass label，也不维护平行人工 pass 列表。
`FrameGraph.compile` 保留 culling/version/transient/late binding 行为，产生一次 topology descriptor。
local pass id 仅在该 topology 内唯一；真实 key 为 topologyId + localPassId，不用执行数组下标跨图关联。
同一逻辑节点被多次执行时带 occurrence/window/bank/route 等**有界参数**。
并非所有帧内 GPU 工作都在 FrameGraph：当前 Renderer 在 graph execute 前会 `encodeFrameMaintenance` 和 `PhysicalEnvironmentRuntime.record`。
这些 scope 的 FrameKey 有效、graph pass id 为 null，显式标为 frame-owned work，owner 为实际维护/环境模块；UI 在帧根单列，不虚构一个 FrameGraph node 或强塞到相邻 pass。
同理，非帧 one-shot 属 job，不能因为 helper 恰有当前 graph context 就继承错误 parent。

`FrameGraph.execute` 进入 node 时设置数值 parent context，退出 finally 恢复。CPU scopes 开启时才读 clock/写 span。
`ShadeGPUCommandContext` 和 raw encoder 的 native pass 创建点都用显式 diagnostics-aware begin helper 注入 timestampWrites。
移除通用 Proxy，不要求 renderer 每个 draw 都经万能 wrapper；draw/dispatch 数由现有工作循环显式计数或计划结构产生，indirect 实际工作量由 GPU header 证明。
Off 的 helper 直接转发现有 descriptor，不读 clock、不复制 descriptor 或创建诊断闭包；有限判空/分支的实际成本仍需测量。
未迁移 raw pass 的覆盖必须显式 unavailable，切换退出前完成清单，不能悄悄漏计。

当前 graph cache key 是 program + appearance revision + geometry bindingEpoch。
只有诊断新增/删除 pass、资源使用或 shader binding variant 时，增加有限 `diagnosticLayoutKey`；timestamp 开关、采样帧号、Capture id 不进生产拓扑 key。
counter 启停以 late-bound sampling 决策或有限变体完成，不能每个 sampled frame 重编整图。
删除当前 Off/未选择该组时仍恒在图中的 VisibilityCounter 节点：无 consumer 的 profile 不声明/分配该诊断资源。
已选择 counter 组的 profile 可以在未采样帧 late-bound 跳过编码，复用同一编译拓扑；不能因此每隔几帧重编图。
Live topology UI 读取已登记描述，不能每帧 dump 图或解析 WGSL/label。

## 11. Query / Readback

复用 `GPUFrameTiming/GPUTimer` 的 query 页、resolve、延迟 map，复用 `GpuReadbackRing` 的 encoded→mapping→idle、slot generation 与 full-ring drop 机制。
两者分别服务 query 和普通 buffer，不能再建第二个 profiler ring；生产 Geometry/VT 的专用反馈 ring 不归并。
`GpuFrameCounterBuffer` 必须端到端保留完整 ticket，不得像当前 callback 只剩 frameIndex。

query 页容量在模式/profile 准备时协商并预建，遵守每 QuerySet count 上限 4096、resolve destination 256-byte alignment、MAP_READ staging 只与 COPY_DST 组合。
每个间隔 2 queries，resolve 与 staging 各 16B，约 32B/interval/slot（不含实现不透明的 QuerySet 内存）；分页对齐另计。
原实现活跃帧中扩页到 8192 intervals 的策略改为显式预算；scope 超限只丢诊断并显示 coverage，不在 encode 中扩池。
所有 resolve/copy 编进原 command；submit 后才启动 mapAsync。不 await map 或 queue completion 阻塞渲染，不加独立 debug submit。
Capture command envelope 的两个 marker 必须包住实际帧工作（包括 graph 前维护/环境），并注明其后 query resolve/staging copy 不在该 envelope 内；不能只框住 graph 却标全帧。
MAP 结果可一次复制到 Store 后立即 unmap；不让 UI 持有 mapped range。

统一 ticket 包含源 FrameKey/Store generation、producer group、sample serial、slot generation、提交后绑定的 issued serial。
abort 只取消未提交 encoded slot；提交后必须等 map settlement/原 fence 后才能安全回收。
逻辑 deadline 不等于可以复用仍 mapping 的物理 slot；结果超时可终态化并忽略晚到值，但 slot 必须继续清理或由 device teardown 销毁。
ring 满不等待、不扩容；Live 丢新样本，Capture 同样记录 dropped 并保留帧，不截断正式算法。

## 12. Geometry / GPU-Driven Metrics

以当前路径分别建立 producer capability：ordinary meshlet、virtual hierarchy、Product queue、shadow source，不能拿统一 ABI 的所有字段当每路径都有效。

| 指标族 | 真实来源 / 语义 | 采集规则 |
|---|---|---|
| input instances / GPU Scene capacity | GPU Scene publication / instance owner | 区分 allocated/live/admitted；CPU 计数不声称 GPU visible |
| nodes tested/accepted/rejected、frustum/cone/HZB/SSE | `hierarchical_work_generation.ts` 具体原子路径 | 按 producer 分支映射 offset；未写字段不提供，拒绝原因不假定互斥 |
| candidate attempted/written/overflow/invalid | `virtual_geometry_work.ts`、`MeshletWorkCandidate` header | 复用已有 header，区分 attempted 和 admitted |
| consumed | `meshlet_work_compaction.ts` validator | ordinary 是 validator 消费；Product 路径 reset 后无同义 producer，not-instrumented |
| generated/issued meshlets、selected triangles | candidate / partition / work header | 不等同硬件最终 rasterized triangles 或 fragments |
| hierarchy / work / raster time | 对应真实 native scopes | expand+finalize 同 pass 时只报告联合时间 |

`NativeRasterWorkPartitions` 四次 dispatch 在一个 compute pass 中；`NativeVisibilityPass` 一个 render pass 循环 bins×8 indirect draws。
可给 issued command 数、queue 长度、bin 分布，不给无法计时的每 bin GPU ms。
诊断只复制已有计数，新增遍历 counters 按组使用明确 shader profile；热点每节点/每像素 atomic 不允许默认 Live 常开。

## 13. Visibility Metrics

保留 VisibilityKey/depth/HZB 真实产品及其生命周期；区分历史 HZB、当前 recheck、主视图和 shadow 工作。
`VisibilityCounterPass` 全屏 reducer 的值命名为 `visibility.validKeyPixels`，注明仅检查 key 形状，不能升级为完整 generation-valid Surface 覆盖。
该扫描为 Capture 可选组，不能默认 Live 每帧运行；若要合法性检查应另定义真实 namespace/generation 检查 profile 与成本。
不得沿用 `shadedPixels = visibility validPixels`。
硬件 early-Z fragments、overdraw、最终 rasterized triangle 数当前 unavailable；如实现 overdraw debug shader，只称该 debug profile 的估计/观测，明确它改变了工作。

## 14. Surface / Material Metrics

当前 owner 是 `SurfaceV4` + `NativeExecutionBins`，默认 fused opaque。
不恢复旧 Surface C、GeometryRecord、六 signal、closure hit/miss、全局 material cache 等退休架构。
NativeExecutionBins 的 metadata 为每 bin/window 32B，tile record 12B 含 lane mask；scratch 前四项分别为 invalid、overflow、uniform-bin tiles、uniform-primitive records，其后为 bin/window queue counts。
已有 buffer 含 COPY_SRC，可复用少量 header；uniform-primitive **records** 不能命名为 tiles。

Surface 的可测层为 bins classify/finalize、clear/copy CPU encode 事件与各实际 shading native scope。
reconstruction、material eval、IBL/direct light、VSM sample 在同一 native shader 中；这些子项 GPU ms 为 not-instrumented，不能用标签分摊。
route 数随 unique Program/ExecutionBin/binding/window 增长；区分 unique program 数、bound route 数、issued indirect dispatch 数与 GPU admitted work，不报“每材质实例一 dispatch”。

Capture 可在消费后、scratch/queue 复用前，以独立有界 reducer 读取 queue metadata/records：
统计 record 数、popcount(lane mask) 的 issued shading lanes、active bins、各 window/route 分布、invalid/overflow。
重复 window/route 工作要保留其 issued lanes 语义；要报告 unique shaded pixels 必须去重并验证，不能直接改名。
mixedTiles% 只有定义了分母和唯一 tile 域并用真实 tile/bin membership 归约后才支持；不能用 `1 - uniform/tileCapacity` 猜测。
材质/geometry cache misses 当前没有同名正式缓存 producer，显示 not-applicable 或 not-instrumented，禁止填 0。

材质侧记录 publication revision、program/bin/binding 数、pipeline cache request/create、异步准备任务、texture profile/decoder 和 VT 对应事实。
cold/hot lane 只有建立可验证定义与 producer 才提供，不凭材质 id 熵猜测 shader cache。
`logicalReconstructBytes`、texture samples、full-rate lanes 可来自固定 shader profile 成本模型，但必须标记 **modeled**，含路径、格式和 coverage。
这不是物理 DRAM bytes、cache miss 或 GPU 带宽利用率；单凭这些数据不能下结论“已证明带宽瓶颈”。

已有 `native_surface.ts::NativeSurfaceCostSlice` 提供 A/B0/B/C/D/E/F/G/K 等诊断编译变体，`GpuNativeMaterialScene` 通过显式诊断 build 的 URL 参数选择，Q0 已拒绝。
保留有用的离线受控实验能力，改由集中准备的 experiment profile 传入，不由底层模块自行读 URL。
普通 Live/Capture 必须是 production G；单纯进入 Capture 不能偷偷切片。
A/B/C 特意添加防 DCE anchor ALU 并改变 liveness，D/E/F 也改变光照工作；实验 capture 必须标 altered-shader，不能把 C-B 等差值显示成生产材质的独立 GPU ms。
相同切片、配置和实际编译 source signature 才可比较；它们可作归因证据，不能自动推导完整生产分项。
实验只能由显式 Capture 准备流程选入有限 shader/graph 变体，配置在该 capture 内冻结；不能 Live 热改实验算法。
退出实验经正式 prepare/retire 恢复 G 与普通 receiver shader；恢复和旧诊断资源 drain 完成后才是 settled Off，不能把残留实验状态当 Off 基线。

## 15. Lighting / GI

`LocalLightWorkGenerator` 的列表、tile/header 和容量状态可采样；明确 tested/accepted light work，不能将容量当实际 light evaluations。
Surface 内 direct/IBL 与 VSM sampling 用共同 scope + 对应工作条件解释，不能单列时间后再重复加总。
现有 SCGI preparation/gather/publication 以实际 FrameProgram/owner 接入；其 query/residency feedback 保持本来所有权。
GI 工作若嵌入 Surface window，scope 的 physical parent 是 Surface，semantic owner 可为 GI，UI 必须防止双计。
未来 ReSTIR/GI 仅加入真实 stage/scope、metric 描述和 owner 采集函数，不为尚无代码的 reservoir/history 预建工具协议。

## 16. VSM Diagnostics / 质量视图

按当前 `VsmReceiverDemandPass → VsmAllocatePagesPass → invalidation/geometry/raster → sampling publication` 真实闭包采集。
区分 raw fine requests、admitted fine requests、resident slots、missing/alloc failure、dirty/selected/pending、invalidated、raster vertices/triangles/incidences/chunks、projection/content generation。
`VsmResources.diagnostics` 已暴露 GPU 位置，不直接给 UI GPUBuffer；producer 在安全编码点复制并附正确源帧。
同一页在不同阶段的计数不能任意相减当 cache hit；需要明确集合/epoch/唯一性。

`VsmAllocatePagesPass` histogram/cutoff/admit/prefix/touch/allocate/publish_dirty 在同一个 compute pass；只有联合 native scope。
`VsmDepthBoundsPass` 和 `VsmAtlasRasterPass` 现有 counter copy 保留，替换 profiler sink。
sampling/filter 融于 Surface；旧 `vsmTimingDiagnostics().filterMs` 退休，不能把 Native Surface 时间继续当 filter。

优先统一现有 native shader 的 visibility/clip-level/page-state 视图，保留 point/stable-pcf/soft-pcss 的真实 settings。
virtual/physical page id、invalid reason、dirty/selected、shadow depth、filter footprint 若缺真实产物，先显示不可用；本模块可以加 Capture/debug-only producer，必须预算、正确绑定和生命周期验证后才开放。
atlas depth 当前非 COPY_SRC；可用采样可视化 pass，不能直接安排非法 copy/map。
新增视图不改变正式 page admission/residency 算法，也不能通过读 CPU page map 决定本帧工作。
现有 `vsmReceiverDemandDiagnosticWgsl()` 保留正式 receiver predicate/projection/publication，额外记录 workgroup 统计；主函数有两次 barrier、272B 额外 shared 存储与每组16B输出，不能作生产阶段时间样本。
它的输出规模为 `16 + 16*ceil(width/8)*ceil(height/8)`，还需统计的原子与组内比较 ALU；只在明确 experimental counter profile 中使用，默认 Live/Capture 不编入。
移除 `VsmReceiverDemandPass` 自读 URL 的独立开关；有价值的 group/atomic 统计进统一 metric/source/cost 合同，而不是再建一套 VSM capture。

## 17. Temporal / AO / SSR / Post

XeGTAO 当前为 scalar spatial AO，独立 AO history 是 not-applicable；随机相位与后续 NativeTemporal/FSR 颜色积累分别显示。
旧 `aoHistory*`、`aoEvaluatedPixels` 等注册名不证明 producer 存在；旧 BenchmarkCapabilityEvidence 的 removed pass 映射退休。
AO scope 与真实 preparation/main/denoise pass、depth/normal/edge/output debug 产品对应。

SSSR 已有两 lobe、8B ray/tile counters 和 indirect args。counts 在每个 lobe 前 clear，必须在该 lobe 消费后、下次 clear 前复制，不能帧尾读一次冒充 base+coat。
ray/tile header 是真实工作量，hit/miss/history accepted 仍需真实 producer/reducer；旧 SSR ABI 名不能借用。
保留 reprojection/prefilter/temporal 的真实算法阶段，诊断不能为采样删减源算法。

NativeTemporalV2/FSR3 的 history/reset/reprojection/response 产品按实际 owner 注册。
可选 reducer 测 rejection/mask 分布，不能恢复已删除的 TemporalClassificationPass counters。
tone map/exposure/radiometry/bloom 的参数、尺寸、真实 pass timing 统一接入；UI 切换记录 output/config revision 与 history reset 原因。
各效果不得新增自己的 profiler/history/capture。

## 18. Streaming / Residency / 启动诊断

GeometryPageStreamingRuntime 的 main/shadow demand、work status、publication receipt 与 VirtualTextureFeedback 是生产异步链。
保留 reserve/commit/cancel、epoch、fence、完整性/overflow 语义；DevTools 复用**已经取得**的 header/receipt，不为同一事实再读一遍 GPU。
generation mismatch、partial feedback、丢包与 IO 失败必须展示，不能把所有缺页当正常 miss。

采集 desired/admitted/requested/resident/ready/pinned pages、pending IO/decode/upload、upload bytes、eviction/reload/rescued、主/影子反馈年龄与完整性。
统计时区分累计值与区间增量；owner reset/recovery 后用 revision 标记断点，不能出现负 rate 或跨 epoch cache hit。
上传量区分 host-requested logical bytes、source/staging footprint 与已完成工作。writeBuffer 必须按 TypedArray 元素宽度换算，ArrayBuffer/DataView 按字节；texture 按真实 extent/block/layout 计算，不能直接取 source 剩余长度。
当前重型 `evidence()` 生成产品数组/Map/snapshot，不能 Live 每帧调用；新增廉价固定摘要或读取 owner 已维护的增量计数。
sourceFrame 与 observationTime 不相同；UI 可叠加 delayed series，但必须显示年龄而非移动到当前帧。

用户曾遇到首次加载分钟级等待，因此 Store 同时容纳有界 **jobs/events**：asset fetch/decode/cook（若本来存在）、pipeline queued/start/settled/cancel、texture prepare/upload、first submitted/completed。
优先接入现有 `startupEvidence`、pipeline/texture preparation evidence 的真实事件，不建立第二套 pipeline scheduler。
这些记录可跨 frame、可没有 frame；不能放进“下一帧 pending external metrics”。
异步 wall time/并行队列重叠必须保留；总加载时间不能用各并发 job duration 相加。

## 19. Resource Accounting

保留一个物理资源生命周期账本，生产 owner 在实际 create/retire/release 调用。
DevTools 只将摘要/checkpoint 写 Store；不通过 UI 遍历 GPU 对象再建立一套内存事实。
账本移动到 gpu 中立层，避免 GraphicsContext/资源 owner 依赖旧 profiler 包。

区分**已知逻辑分配量、估算 footprint、未知大小、API 不可用**：
buffer.size 是已知逻辑字节；texture 按 block/mips/layers/samples 算的是逻辑 footprint/estimate，尤其 depth24plus 实际物理大小不保证。
sampler、bindgroup、pipeline、QuerySet 可记已跟踪数量，driver bytes unknown；引用释放不等价于 driver 立刻销毁。
物理 VRAM/可用显存 API 未提供时 unavailable，不能将逻辑总额命名为 VRAM。

tracked total、unknownCount、coverage/未接入 owners 同时展示；现有 AO/SSSR/VSM/sky/post raw create 等覆盖缺口要逐 owner 关闭后才能声称完整。
共享物理 handle 去重，borrowed resource 不重复计；view 不作为第二张 texture 计。
FrameGraph alias/pool 以实际物理资源计，同时给逻辑 transient 需求，不能把两者相加。
retired-but-in-flight 保留到原 fence 释放，device loss teardown 单次结算；double release/negative count 是错误。
按 kind/owner/category 的聚合增量更新；详细列表按需，禁止每次 UI refresh 多次全扫描。
域分类包括 geometry、texture/VT、VSM、temporal、SCGI、framegraph pool、upload staging、readback、instrumentation；这些是资源 owner 标签，不是另建一层资源框架。

## 20. Explicit Controls

只注册 boolean/number/enum/command；id、单位、范围、能力条件和 apply effects 明确。
不可反射/任意修改 Renderer 私有字段。
调用现有 setters 或 owner command（如 `setAmbientOcclusionSettings`、`setScreenSpaceReflectionsSettings`、`setVsmSettings`、`invalidateVsmPages`、`setResolutionScale`）。
tools 不拥有第二套 desired renderer configuration。

apply effects 是集合：如 `history-reset + program-change + resize` 可以同时发生，不能用互斥的“cheap/expensive”枚举掩盖。
control request 记录 requested、accepted/rejected、applied revision 和首次实际使用的 FrameKey。
accepted 表示 setter 接受 desired state，不保证当帧提交；abort 不得伪造 applied frame，下次重试引用同 desired revision。
已有 setter 即刻 invalidate 的行为要如实记录；事务归属在 owner，不由 UI 临时补 reset。
拖动只合并同一 setter 的连续 desired patch；显式 command 不自动重复或合并。
恢复、resize、profile 开关和不兼容 renderer feature 冲突都返回明确原因。

## 21. Debug Views

统一公开 selection 与能力列表，descriptor 指向实际 product 或 native-shader mode；不要求所有视图先生成同一种 debug texture。
VSM native mode 通过 VsmSettings 应用；RenderDebugViewPass 路线通过真实 FrameProgram 产品应用。
能力取决于当前 negotiated profile、已绑定产品、pipeline readiness、尺寸/资源预算；不从静态 enum 推导 supported。
Depth、VisibilityKey、meshlet/LOD、HZB、AO/SSR 中间结果优先复用真实产物。
baseColor/roughness/metallic/normal 等当前 surfaceFlags 为 null 的路径必须补真实 debug-only output 后才启用。
若视图要求额外附件/全屏 pass/存储，则结构 profile 变体在 prepare 阶段协商；标记 altered workload，默认不能和普通画面性能等价比较。
工具不延长全部 transient 产品寿命；只有所选视图声明实际 consumer。

## 22. UI 决策

选择**可选 DOM + Canvas2D**：DOM 做表格、树、折叠、筛选、显式控件；Canvas2D 做固定缓存图表与 timeline。
借鉴 Dear ImGui 的低仪式交互，不引入 ImGui WASM、第二 WebGPU device 或 renderer 绘制 UI。
拒绝为了换库迁 renderer；Tweakpane/lil-gui 的控件可用于独立示例，但不作为 diagnostics 数据架构。
现有包内 tweakpane 无实际引擎 import，切换时移除无用依赖；示例自己的依赖按实际使用判断。

UI 仅持 selection/filter/expansion/layout 与少量可重建绘图缓存。
不得有 LiveProfilerStore、domainEvidenceByFrame 或后台 metrics poller；Overlay 使用同一个 Store 查询。
固定刷新上限、dirty 更新、可见行、复用 DOM；隐藏/后台停止绘图、暂停重建图表，不停止 runtime drain。
CPU frame 更新与 UI cadence 分离；hover/选中旧帧不重新问 renderer 当前状态。
Canvas2D 和 DOM/browser compositing 仍会扰动 CPU/GPU，不能称“没有 GPU 成本”；真实性能验收必须含隐藏 UI/headless 同配置组。

必备面板：Overview、FrameGraph/Timeline、Geometry/Visibility、Surface/Material/Lighting、VSM、Streaming、Resources、Controls/Views、Capture/Compare。
每值可展开单位、源 owner、源帧/观察时刻、采样 profile、质量状态；时间轴标明 partial coverage。

## 23. Capture / JSON Schema

Capture 生命周期：`preparing → warmup → recording → draining → finalized | partial`；失败/取消有显式 reason。
preparing 协商查询/内存/视图变体，warmup 不进测量范围；recording 只纳入 begin 时选中的 admitted attempts，aborted attempts 保留状态但不算成功渲染样本。
以最大帧数、最大字节、最长 host 时间任一达到停止录制；参数在开始时验证，不能无限模式。
draining 不阻塞渲染，只接受已纳入 FrameKey 的 pending producer，直到全终态或指定 host deadline。
停止键的 host time 不截掉已选帧的晚到结果；deadline 后 null+dropped，不往下一 capture 填。
frame release 与 GPU 物理 slot 清理独立，见第 11 节。

唯一 JSON 格式定为 `eengine-devtools-capture`，`schemaVersion: 1`（新格式名，明确拒绝旧 `oengine-performance-capture` schema1）。
runtime 不引入 legacy reader；历史文件确需转换时由离线显式工具处理，不能恢复旧 runtime。

顶层合同为下列普通序列化结构。它是离线文件合同，不要求热路径按这些对象逐帧分配；Store 使用第 7 节的数值布局。
`FrameKey`、`FrameContext` 使用第 5 节定义，id 在同一 capture 的目录内唯一。

```ts
type CaptureDocument = {
  format: "eengine-devtools-capture";
  schemaVersion: 1;
  engine: { version: string | null; commit: string | null; dirty: boolean | null };
  environment: {
    browser: string | null; adapter: object | null;
    features: string[]; limits: Record<string, number>;
    // API 隐私限制时 adapter 字段 unavailable，禁止推测显存
  };
  session: {
    id: string; deviceEpochs: number[];
    cpuClock: "performance.now-ms"; cpuGpuClockAligned: false;
    gpuClockDomains: string[];      // 不能跨未知origin/计数器reset强行拼timeline
  };
  catalogs: {
    metrics: CapturedMetricDescriptor[];
    scopes: CapturedScopeDescriptor[];
    topologies: CapturedTopology[];
    instrumentationProfiles: {
      id: string; mode: "live" | "capture";
      groups: string[]; timestampScopes: number[];
      maxGpuIntervals: number; maxReadbackBytesPerSample: number;
      experimentId: string | null;
      timestampEveryAttempts?: number; // 正整数；省略为1，独立于counter组采样
    }[];
    experiments: { id: string; shaderSignatures: string[];
      changedWork: string[]; diagnosticLayoutKey: string }[];
  };
  configurations: CapturedConfiguration[];
  capture: CapturedRange;
  frames: CapturedFrame[];
  observations: CapturedObservation[];
  jobs: CapturedJob[];
  controls: CapturedControlEvent[];
  overhead: CapturedMetricSample[]; // 来源仍为catalog，仅不归某个生产frame
};

type SampleStatus = "available" | "pending" | "not-sampled" |
  "not-instrumented" | "not-applicable" | "unavailable" |
  "unknown" | "dropped" | "invalid";
type SourceRef = { kind: "frame"; key: FrameKey } |
  { kind: "observation" | "job"; id: number };
type CapturedMetricDescriptor = {
  id: string; semanticVersion: number; unit: string;
  scalar: "f64" | "u32" | "u64";
  origin: "cpu" | "gpu" | "feedback" | "ledger" | "model";
  owner: string; group: string; coverage: string;
  aggregation: "sum" | "last" | "distribution" | "none";
  definition: string; source: string; // producer函数/字段与适用profile
};
type CapturedMetricSample = {
  metricId: string; source: SourceRef;
  status: SampleStatus; value: number | string | null; // u64为十进制string
  reason: string | null; observedAtHostMs: number;
};
type CapturedScopeDescriptor = {
  id: number; owner: string; name: string;
  domain: "cpu" | "gpu";
  role: "production" | "instrumentation" | "experiment";
};
type CapturedTiming = {
  scopeId: number; occurrence: number;
  topologyId: number | null; passId: number | null;
  parentTimingIndex: number | null; // frame.timings 内索引
  clockDomain: string; status: SampleStatus;
  startMs: number | null; durationMs: number | null;
  rawStartNs: string | null; rawEndNs: string | null;
  observedAtHostMs: number; reason: string | null;
};
type CapturedFrame = {
  key: FrameKey; context: FrameContext; revision: number;
  outcome: "aborted" | "submitted" | "submitted-with-error" | "interrupted";
  finalization: "complete" | "partial";
  cpuBeginMs: number; cpuEndMs: number | null;
  issuedAtHostMs: number | null; completionObservedAtHostMs: number | null;
  samplingProfileId: string; experimentProfileId: string | null;
  timings: CapturedTiming[]; metrics: CapturedMetricSample[];
  observationIds: number[]; jobIds: number[];
  incompleteReasons: string[];
};
type CapturedTopology = {
  id: number; programKey: string; diagnosticLayoutKey: string;
  passes: { id: number; logicalId: string; stage: string;
    owner: string; role: "production" | "instrumentation";
    dependencies: number[] }[];  // 来自真实compiled graph，非另一执行图
};
type CapturedConfiguration = {
  revision: number; outputRevision: number;
  outputWidth: number; outputHeight: number;
  internalWidth: number; internalHeight: number;
  cssWidth: number | null; cssHeight: number | null;
  pixelRatio: number; renderScale: number;
  admissionProfile: "latency" | "throughput";
  temporalPolicy: string; debugViewId: string;
  values: { id: string; value: boolean | number | string | null;
    status: SampleStatus }[];  // 显式摘取各owner的实际标量设置，不反射对象
  alteredWorkload: boolean; alteredReasons: string[];
};
type CapturedRange = {
  id: number; createdAt: string;
  state: "finalized" | "partial"; reasons: string[];
  warmupSuccessfulFrames: number;
  beginHostMs: number; stopHostMs: number; finalizedHostMs: number;
  frameKeys: FrameKey[]; // ordered选择，不以renderer index作连续区间
  limits: { maxFrames: number; maxBytes: number;
    maxSpansPerFrame: number; maxMetricSamplesPerFrame: number;
    maxJobs: number; maxTopologyVersions: number;
    prepareTimeoutMs: number; warmupTimeoutMs: number;
    maxRecordDurationMs: number; drainTimeoutMs: number };
  sampling: { groupId: string; everyAttempts: number }[];
};
type CapturedObservation = {
  id: number; kind: "resources" | "streaming";
  sourceFrame: FrameKey | null; sourceRevision: number | null;
  observedAtHostMs: number; complete: boolean; coverageGaps: string[];
  metrics: CapturedMetricSample[];
  resources: { owner: string; category: string; kind: string;
    liveCount: number; retiredCount: number;
    knownLogicalBytes: number; estimatedFootprintBytes: number;
    unknownSizeCount: number }[]; // streaming observation为空数组
};
type CapturedJob = {
  id: number; parentJobId: number | null; owner: string; kind: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  queuedAtHostMs: number; startedAtHostMs: number | null;
  endedAtHostMs: number | null; reason: string | null;
  sourceFrame: FrameKey | null; metrics: CapturedMetricSample[];
};
type CapturedControlEvent = {
  requestId: number; controlId: string;
  phase: "requested" | "accepted" | "rejected" | "applied";
  value: boolean | number | string | null; atHostMs: number;
  configRevision: number | null; appliedFrame: FrameKey | null;
  effects: string[]; reason: string | null;
};
```

engine/environment 是冷路径能力信息；adapter 中未知/隐私限制字段为 null 并附状态，不能填推测值。
其余字符串（unit/group/kind/effects/profile）来自静态目录/当前 owner 的有限集合，不能注入任意业务事件或无界 label。
resource summary 每个物理资源只进入 knownLogicalBytes 或 estimatedFootprintBytes 一个数值桶；unknownSizeCount 同时保留，数值桶的 0 只表示该桶无已知项，绝不表示未知对象占0B。
retiredCount 是 liveCount 中的待释放子集；group总额含retired。真实driver VRAM另以unavailable metric表达。
timing 的 startMs 仅在对应 clockDomain 内解释；CPU用host值，GPU有可比较raw origin时归零，raw pair缺失不能制造起点。
CPU/GPU scope 的parent只在相同clock和真实嵌套关系成立，导航归属用topology/pass；不能拿CPU duration减GPU duration。
frame.finalization 为 complete 表示已申请样本全终态，不表示全部可用；缺采样/不可用仍按status记录。
finalized/partial文件的frame样本不能残留pending；跨窗口仍运行的job允许running/end=null，不能虚构job已结束。
prepare/warmup/record/drain各有有限host时间上限，warmup按成功提交帧推进；无限abort/retry不能让capture永久卡在warmup。
数值单位、raw counter type、clock domain、质量状态和 provenance 必须随 catalog/样本保留。
u32必须为0到2^32-1的整数，u64十进制string必须在0到2^64-1内，f64必须finite；parser按catalog类型验证，不隐式转换null或数字字符串。
配置跨 capture 改变时按 revision 分段，compare 不能默认为同条件。
finalized capture 逻辑不可变；JSON writer 顺序流式读取 Store 保留区，分块输出，不额外复制整份 frames/trace events。
capture JSON/Blob 占用与序列化耗时计入导出成本，不能隐藏在“Store 有界”之外。
解析器校验引用、重复 key、边界、状态、大小限制和 schema；不把损坏文件补零当正常。

## 24. Export / Perfetto / Tracy / Compare

首要稳定产物是 JSON capture。Perfetto 采用其已支持的 Chrome Trace JSON，不新写 timeline viewer 或引入 protobuf runtime。
导出数值 pid/tid、`X` complete spans、`C` **仅 numeric available** counters、`M` metadata；ts/dur 用 microseconds，不用 frameIndex 当 ts。
默认输出 CPU trace 和 GPU trace **两个文件/时钟域**；单独 tid 不能实现时钟隔离。
GPU 文件按可比较的 raw origin 归零；无法证明共同 origin 的批次各自输出 duration 数据，不能伪造全局先后。
两文件用 FrameKey/scope args 关联，不能画出未校准的 CPU/GPU latency 或 flow。
合并的人工 frame 对齐图如未来提供，必须标记 synthetic，不作为真实 trace/性能证据。
null/status 不输出 C 数值，状态作为 metadata/instant；缺 start 的 duration 保留 JSON，不能捏造起点。

Tracy 当前仅参考异步 query 收集思想，不接入 native socket/线程/GL 校准；未来 native/wasm CPU profiling 可独立接入，不取代 renderer 语义。
Chrome DevTools 管 JS、GC、任务与 network，EEngine 管 renderer 工作/资源/控制，两者互补。
Compare 只消费完整或明确 partial 的离线 capture；校验 device/browser/resolution/config/debug/instrumentation/warmup/coverage，再决定能否同条件比较。
统一使用 nearest-rank quantile，导出样本数与 dropped/invalid 分布；不混用 BenchmarkHarness 插值与 ProfileStatistics 的不同 percentile 算法。
median/P95、差值不是瓶颈证明；必须附可追踪工作量与分辨率/视角/驻留状态。

## 25. Overhead Budget / Cost Card

本轮没有新实现/新 GPU 测量，不填写虚构的 ms、FPS 或百分比阈值。
配置必须公开资源/工作上界，预算被拒绝或降档必须在 capture 中保留，不能静默减算法工作。

| 机制 | ADD / DEL 与热路径 | ideal / expected / worst 与约束 |
|---|---|---|
| 唯一 Store | DEL 多份克隆历史；ADD 数值 header/span/metric 与少量版本元数据 | 内存 `<= B`；上界约 `(H+C)*(header+S*spanStride+M*metricStride)+J*jobStride+topology/config`；实际 typed array/JS 元数据分别记 |
| 显式 CPU scopes | DEL Proxy/regex/每帧 descriptor 推断；ADD 选中 scope clock reads/数值写 | Off 无 clock/span；Live 按选中 scope 数；Capture `<=S`，超限为 dropped |
| GPU timing | 2 queries/scope，resolve+copy，异步 maps；可选 marker pass | Q 间隔/R slots 的可见 buffer 约 `32*Q*R` + 对齐；无数据时 0 新 work，worst 为协商 Q，禁止 runtime grow |
| 既有 header | copy/reset/固定 readback payload，不重跑正式 producer | `R*align4(payload)` staging + 聚合存储；sample=0/50/100% 分别记 bytes/copies，pool 满 drop |
| Visibility / Surface reducer | ADD dispatch、读取 full pixels 或实际 queue records、group reduce/atomics | Capture-only 默认；cost 随实际 pixels/records，输出/临时存储有界；不能以小 readback 掩盖大扫描 |
| 既有 VSM 诊断变体 / Surface slices | altered workload、额外shared/atomics/barriers或anchor ALU | 实验profile单独标记与比较；不用作production等价时间，不由Capture自动开启 |
| 资源/streaming 摘要 | ADD lifecycle 增量计数和低频 checkpoint；DEL 每帧 evidence 全扫描 | Off 仅必要账本更新；Live O(变更/固定摘要)，detail 按需；逐 owner 验证覆盖 |
| UI / Export | ADD DOM/Canvas/JSON/Blob | 限频/可见行；隐藏 UI 0 绘图；export 分块可取消，记录 walltime/peak，不计入普通 Live 样本 |

新增 optimization 单独计算 0/50/100% 采样与 break-even：旧克隆/扫描/Proxy 删除多少，新写入/调度增加多少。
收益尚未测量时称候选，不能凭 DEL 行数宣称提速。新增有用诊断允许有明确上界成本。

测量固定相机与 workload、resolution/DPR/admission/temporal/驻留/热状态：settled Off、Live hidden、Live visible、Capture 分开 ABBA 重复；记录 CPU/GC/内存、真实 GPU scopes、query/readback bytes/maps、UI draw、drops 与结果年龄。
Off 基线不可为了测量自己临时启用完整 DevTools；用浏览器 host trace/外部 GPU 工具或明确标识的最小公共 oracle，两组对称施加。
timestamp-query 设备创建 feature 本身若影响后端，记录设备 profile；不能把不同设备协商结果伪装为纯 mode 差异。
工具自测 clock/span 也有成本，只采样记录，避免递归 instrumentation。

## 26. 最终 ownership / 扩展规则

| Owner | 唯一责任 | 禁止 |
|---|---|---|
| Renderer / Coordinator | composition、attempt/submission 边界、原 fence/admission | 自存另一份 profiler/history；为工具额外 submit |
| FrameGraph / command | 真实拓扑/native scope 关联、资源生命周期与编码 | regex 推断语义；替工具接管算法 |
| Subsystem | 正式 GPU/CPU 产品、counter 定义、reset/容量/采集安全点 | 自建 profiler/UI/history；用当前帧替代 delayed source |
| ResourceAccounting | 当前物理资源账本与增量聚合 | 将 unknown 字节记 0；声明真实 VRAM |
| DevToolsRuntime / Store | 模式、采样计划、身份、唯一 frame/observation/job 数据与保留 | 插手正式 GPU work control；多个 store 同时 authoritative |
| UI / Overlay | 展示、选择、显式控制请求、可丢弃绘图缓存 | metrics poller/history、捕获当前域数据拼接旧帧 |
| Capture / Export | Store 保留、冻结、边界和离线序列化 | 第二 runtime metrics store |
| Compare / Automation | 消费 capture、条件检查、离线聚合 | 重新抓 renderer 形成同名指标 |

扩展一个已有/未来 owner，只增加：真实 producer/scope、静态 metric/view/control 描述、预算及小型接入函数、针对性正确性验证。
没有第二 registry 体系、任意事件总线、动态 schema 编译器或每效果专用 Capture。

## 27. 来源、候选取舍与验证边界

| 固定来源 | 检查入口 / 用途 | 采用边界 |
|---|---|---|
| [GPUWeb `0ba4e226`](https://github.com/gpuweb/gpuweb/blob/0ba4e22611c995abd3077e422cb82e5ad203974b/spec/index.bs)，W3C Software and Document License | timestamp query、pass timestampWrites、resolve/map、writeBuffer单位约束 | 规范约束，不是算法 port；不假定非基线 per-dispatch API |
| [Tracy v0.14.1 `30997d5c`](https://github.com/wolfpld/tracy/blob/30997d5ca6bb632cc10807a1da8a6d3de0aeeb3c/public/tracy/TracyOpenGL.hpp)，BSD-3-Clause | GpuCtx::Collect、NextQueryId，异步可用性/有界查询 | Reference；不移植 GL 同步校准/64k query 假设/传输协议 |
| [Perfetto v50.1 `2c4d2ffa`](https://github.com/google/perfetto/blob/2c4d2ffa7ff300e0b0feb8b8553e42afc7945870/src/trace_processor/importers/json/json_trace_parser_impl.cc)，Apache-2.0 | JsonTraceParserImpl::ParseJsonPacket 的 X/C/M；同目录 tokenizer 的 ts/dur 读取 | 兼容导出格式，不搬 trace processor；不用 string pid hack |
| [Dear ImGui v1.92.0 `85b2fe84`](https://github.com/ocornut/imgui/blob/85b2fe8486190fa9326565a2fb5fccb6caea4396/imgui.h)，MIT | BeginTable、TreeNode、CollapsingHeader、PlotLines | 仅交互参考，不引入 renderer/WASM dependency |

本地 query/readback/账本直接重构复用，比搬 GL/D3D/Vulkan profiler 更契合现有 WebGPU 生命周期。
保留原理但拒绝 native 框架移植的具体原因是平台时钟/API/线程和资源调度不匹配，并非个人偏好。
精确来源与计划 owner 映射同时记录在[既有来源账本](../porting/next-renderer.md)。未实施前不宣称 upstream adoption 或性能采用。

本轮完成源码与固定源核对、引用扫描、设计与 docs 验证；不声称通过新系统 GPU correctness、实景性能或画质验收。
后续必须验证 identity/abort-retry、query resolve/map、ring reuse、capture drain、resource lifetime、topology association；实际场景与同条件 overhead 由执行计划安排。
两文档签定后停止，实施各 Stage 需后续授权。
