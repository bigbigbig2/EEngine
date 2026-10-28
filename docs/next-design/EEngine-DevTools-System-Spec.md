---
id: eengine-devtools-system-spec
state: current
verifies:
  files:
    - OEngine/src/devtools
    - OEngine/src/devtools-ui
    - OEngine/tests/oracle/devtools-ui-gpu.mjs
    - OEngine/tests/oracle/devtools-work-gpu.mjs
    - OEngine/src/debug/GpuReadbackRing.ts
    - OEngine/src/debug/RenderDebugView.ts
    - OEngine/src/framegraph
    - OEngine/src/gpu/GpuQueueEvidence.ts
    - OEngine/src/gpu/GraphicsContext.ts
    - OEngine/src/gpu/ResourceAccounting.ts
    - OEngine/src/gpu/PipelineCompilationQueue.ts
    - OEngine/src/gpu/VirtualTextureResidency.ts
    - OEngine/src/gpu/GeometryPageStreamingRuntime.ts
    - OEngine/src/gpu/TextureResidency.ts
    - OEngine/src/render/FrameCoordinator.ts
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/render/gi/ScgiRenderer.ts
    - OEngine/src/render/gi/ScgiQueryScenePublication.ts
    - OEngine/src/assets/PcMaterialTextures.ts
    - OEngine/src/render/lighting/FinalPixelLightingPublication.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/render/passes/PackedVisibilityPass.ts
    - OEngine/src/render/passes/VisibilityCounterPass.ts
    - OEngine/src/gpu/GpuVisibilityKeyAbi.ts
    - OEngine/src/render/ShadowGeometryWork.ts
    - OEngine/src/render/MeshletWorkCandidate.ts
    - OEngine/src/shaders/hierarchical_work_generation.ts
    - OEngine/src/shaders/meshlet_work_compaction.ts
    - OEngine/src/shaders/virtual_geometry_work.ts
    - examples/shared/devtools-host.ts
    - examples/integrated/dungeon-warkarma-texture-compression
    - examples/modules/hello-hdr-gltf/main.ts
    - validation
---

# EEngine DevTools 系统设计

审计基线：`master @ eb483f4a70f8b55d32b9f8c65b514c4dc2c68bee`，2026-10-27。
本文是 DevTools 的唯一目标架构合同；当前实现状态、已完成验证和下一步只记录在[执行计划](../next-execution/EEngine-DevTools-Execution-Plan.md)。源码优先：文档不能把未被调用链证明的能力写成已完成。

旧提案[Final Architecture Design](../reviews/EEngine-DevTools-Final-Architecture-Design.md)仅用于追溯，已标记 `state: history`，不再是额外合同。

## 1. 审计结论与问题裁决

### 1.1 已确认的真实调用链

```text
RendererCore.beginDiagnostics
  -> DevToolsRuntime.beginAttempt(FrameContext)
  -> FrameCoordinator.beginFrame(FrameHandle)
  -> ShadeGPUCommandContext.attachDiagnostics
  -> CommandDiagnostics
      -> NativeScopes / FrameGraph diagnostics
      -> GPUFrameTimingRing -> GPUTimer -> resolve/copy/map
      -> GpuReadbackRing -> GpuMetricReadback
  -> GpuQueueEvidence.submitGpuCommands -> issued serial
  -> FrameCoordinator gpuDone fence -> observeCompletion
  -> DevToolsRuntime / FrameStore (唯一 writer)
  -> FrameQueries / CaptureSchema / examples/shared/devtools-host
```

- `FrameGraph` 在构图时写入 `stage/owner/role`，编译后登记 topology；执行时用 pass id 建立 CPU scope 和资源生命周期。它不从 label 或正则推断语义。
- `NativeScopes` 通过明确的 `beginComputePass`/`beginRenderPass` 调用注入 timestamp；当前 `GPUFrameTimingSession` 只测真实 native pass，不制造 marker pass，也没有 per-dispatch timestamp。
- `GpuQueueEvidence.submitGpuCommands` 是 issued serial 的唯一分配点。`queue.submit` 返回前没有 issued；submit 后 observer 抛错仍保留已提交资源和原 FrameKey。
- `GpuReadbackRing` 和 `GPUFrameTimingRing` 是实际 slot/query/map owner；忙槽只丢诊断，不等待、不扩容、不影响正式提交。
- `RendererCore` 在 `device.lost` 时调用 `devtools.replaceDevice()` 并退休 instrumentation；新设备拥有新 `deviceEpoch`。
- `ResourceAccounting` 以 physical object 去重，区分 live/retired/category/owner，但其快照是当前资源观察，不是过去帧的生产结果。
- 资源、Geometry/Product streaming、VT primary/query 和 texture preparation 的 CPU 观察经无历史的 `RendererObservations` 写入同一 Runtime 目录；异步任务也使用同一目录。只有能证明 exact FrameKey 的任务才带 `sourceFrame`，不能用 consumption frame 替代旧反馈的 producer frame。
- 独立 `devtools-ui` 只接 `Renderer.devtoolsPort` 暴露的 read/control 端口；`examples/shared/devtools-host.ts` 的可选挂载只是宿主。`RenderDebugView` 提供静态 capability，composition 端口再校验 AO 中间产品前置，不从旧 Inspector 取数据。

### 1.2 设计漂移和最终裁决

| 观察 | 裁决 |
|---|---|
| 旧 Profiler、History、Capture、Inspector 曾各自持有状态 | 保留一个 `DevToolsRuntime -> FrameStore`；Capture 只保存 Store handles，UI 不存历史 |
| 为了通用性把每个 metric 建成对象/插件 | 保留静态 `MetricCatalog` 描述 + owner 的显式 producer；不引入事件总线、动态 schema 或每指标 class |
| GPU timing 容易把 parent/child 相加或把 completion 当 GPU 时间 | 只显示 native scope duration；父子层级由 topology/occurrence 表示，汇总默认不相加；completion 独立命名 |
| 旧 UI 延后，示例直接读取 renderer 内部 | 选择可选 `OEngine/src/devtools-ui/` DOM+Canvas2D 模块，只依赖只读查询/控制端口；示例宿主只是适配层 |
| catalog 项多于真实 producer | `not-instrumented`/`not-applicable`/`unavailable` 是正式结果；没有 source、reset、写域和消费证据就不注册为 available |
| 每新增指标都要改通用基础设施 | 新指标只增加 owner producer、静态 descriptor、profile group、必要的 ABI 读取函数和针对性验证 |
| 通过额外 pass 或 readback 取得更多数字 | Live 禁止无条件全分辨率 scan；Capture 才可选择有界 reducer，并显式记录 altered workload 和成本 |
| 资源/streaming 快照被误挂到当前帧 | 无 source FrameKey 的数据是 observation，带 observation time/age，不伪装成 frame metric |

## 2. 最终架构

```mermaid
flowchart LR
  R[RendererCore / FrameCoordinator] -->|attempt / submit / fence| D[DevToolsRuntime]
  F[FrameGraph / FrameProgram] -->|topology + pass metadata| D
  O[Subsystem owners] -->|CPU facts, native scopes, counters| D
  Q[GPUFrameTimingRing + GpuReadbackRing] -->|async ticket results| D
  A[ResourceAccounting + streaming owners] -->|observation/checkpoint| D
  D --> S[Canonical FrameStore]
  S --> P[Read-only query port]
  P --> U[Optional DevTools UI]
  P --> X[Capture/export/compare]
  U -->|typed control request| D
  D -->|existing setters / next-frame config| R
```

### 2.1 Owner 边界

- **RendererCore / FrameCoordinator**：创建 admitted attempt、提交边界、abort/retry、配置/输出/temporal context 和 queue completion；不得拥有第二份 profiler history，也不得为 DevTools 增加 submit。
- **FrameGraph / FrameProgramLowering**：提供 topology、pass、stage、owner、role、occurrence；管理 graph 资源和编码，不实现统计算法。
- **Subsystem owner**：提供真实 counter、debug product、CPU scope 和 reset/capacity 语义；只在安全的生产写入/复用边界复制或读取，不让 DevTools 控制正式 work。
- **GPU timing/readback owner**：复用现有 ring/query/map 机制，负责 physical slot、resolve、map、retire；结果必须携带 source receipt、`deviceEpoch` 和 issued serial。
- **ResourceAccounting**：当前已登记物理资源的账本；不声称 driver VRAM，不把未知写成 0。
- **DevToolsRuntime / FrameStore**：唯一诊断 writer、模式和采样决策、FrameKey、状态终态、capture 保留和只读 revision。
- **UI**：只保存 selection/filter/expansion/layout 和可丢弃图表缓存；通过只读端口读 snapshot/cursor，通过 typed control port 发请求。

### 2.2 Frame Identity 与异步关联

```ts
type FrameKey = {
  sessionId: string;
  deviceEpoch: number;
  attemptSerial: number;
};
```

`rendererFrameIndex` 只是上下文，不能作为异步主键。每次 admitted attempt 都递增 `attemptSerial`，包括最终 abort 的 attempt；设备替换递增 `deviceEpoch`。Store slot/generation 只用于防止复用写入。

提交协议：

1. `beginDiagnostics` 生成 FrameKey 和冻结的 profile/config/output/temporal context。
2. encode 期间 ticket 记录 FrameKey、producer、scope/metric id 和 Store generation。
3. `queue.submit` 成功返回后，`GpuQueueEvidence` 分配 issued serial；同步 throw 没有 issued。
4. 诊断 GPU readback 只在原 issued serial 和 epoch 匹配时 patch 原 frame；乱序、重复、旧 epoch、过期 slot 都变成 `invalid`/`dropped`，不能写当前帧。复用旧生产 feedback 的 CPU observation 不适用 frame patch：保留 owner 验证后的 producer index/view/revision，缺少 exact attempt/issued serial 就留 null，详见7.2。
5. `onSubmittedWorkDone` 仅表示 completion observation 和资源退休，不表示 GPU scope duration。
6. abort、submit 后 observer error、device loss、dispose 分别终止对应 attempt；已提交资源按 fence/map settle 后退休。

### 2.3 Canonical FrameStore

`FrameStore` 是唯一权威诊断历史，采用有界 flat typed columns + 小型目录：

- header：FrameKey、renderer index、context revisions、outcome、finalization、revision；
- timing：CPU scope、native GPU scope、raw timestamp、clock domain、topology/pass/parent occurrence；
- metrics：catalog id、scalar、unit、producer、sample status/value/reason、source age；
- directory：topology/config/job/observation 的版本化不可变记录；
- capture：同一 slots 的 retained handles，不复制第二份 history。

进入 Live/Capture 前协商 `H/C/S/M/J/T/B`（live/capture frames、spans/metrics per frame、jobs、topologies、configs、总字节）。超限时降低诊断范围或拒绝 profile，并保留原因；绝不截断正式渲染工作。通知只发送 revision/range，UI 按需 snapshot，不能每帧深拷贝历史。

实现上 frame columns 由 FrameStore 持有，小型目录由 Runtime 持有，合为一个权威存储闭包，不要求为形式统一另造 Store 层。`RendererObservations` 只转换 producer facts，没有缓存或第二历史。`observation` catalog group 不进入 frame metric slots，不改变既有 GPU ordinal/payload；UI 和 Capture 查询同一不可变目录记录。

### 2.4 状态和准确性

| status | 语义 | value |
|---|---|---|
| `available` | 指定 producer、单位和完整写域已完成 | finite 或合法 u64 字符串 |
| `pending` | 已申请，尚未 map/解码完成 | null |
| `not-sampled` | 支持但本次 profile 未采样 | null |
| `not-instrumented` | 真实 owner 尚无 producer | null |
| `not-applicable` | 当前分支不存在该工作 | null |
| `unavailable` | feature/device/API 不提供 | null + reason |
| `unknown` | 事实存在但大小/来源无法证明 | null + reason |
| `dropped` | ring、Store 或 deadline 容量不足 | null + reason |
| `invalid` | identity、数值、validation 或完整写域失败 | null + reason |

`late` 是延迟属性，不是额外终态；应记录 `observedAt` 和 latency。available 0 必须有真实 clear/write/consumer 证据。u64 在 JSON 中保留十进制字符串。任何聚合都显示 coverage、pending/drop/invalid 数，不把缺失补零。

## 3. Timing、FrameGraph 和 Work Evidence

### 3.1 四层导航

```text
Frame Program Stage -> FrameGraph Pass -> Native GPU Scope -> Work Evidence
```

Stage/pass/scope 是实际执行层；Work Evidence 是 owner 计数/资源事实，可以关联多个 scope，不能强行组成可加树。Surface 中的 VSM sampling 仍属于 Surface physical scope，同时挂 VSM semantic evidence；UI 必须避免双计时。

CPU 只使用 `performance.now()` host clock，分别记录 scene/view prepare、graph compile/execute/encode、finish、submit API 和 job wall time。GPU 只使用 negotiated `timestamp-query` 的真实 pass `timestampWrites`。没有该 feature 时 GPU timing 为 `unavailable`，CPU/work/resource 仍可用。不得用 FPS、queue completion 或 readback latency 代替 GPU 时间。

**异步提交与CPU覆盖**：`onFrameFinished(count)`是实际Renderer提交后的通知，含SCGI generator异步恢复；不是GPU完成或presentation。宿主帧率/单步以该事件计数，`render()`前后同步frame delta只说明本次调用内是否提交，不能据其缺样显示“GPU 0 FPS”。Dungeon提交interval来自事件host clock，帧率窗口含最后提交后的空闲尾部；reset/隐藏或暂停边界重置采样。可见且未暂停的真实提交全部计入，不能因资源refinement未settled而漏掉真实推进；refinement状态另行显示，帧率不是settled-cost资格。同步call样本有自己的稳定条件、callback窗口和范围说明，不与提交窗口混称。

`FrameOverview.attemptWallMs`、Compare `host.attempt-wall`和Trace attempt轨描述admitted attempt起止墙钟（包含异步悬挂），不是CPU busy。Capture保留原schema的`cpuBeginMs/cpuEndMs`字段，但仅具有上述host-wall语义；不增加重复字段/第二份历史。`View prepare` scope 11按同步segment记录，SCGI两处yield前后分段，occurrence 0/1/2；scope 15 occurrence 0/1分别记录GI pipeline与query-scene preparation的yield→resume/throw墙钟，不当作GPU时间或纯空闲，也不反推异步回调CPU。正常返回、拒绝和同步取消均经原generator finally关闭scope；slot/deadline失效按原Store规则丢弃，不将晚到结果归入重试帧。无SCGI分支不制造0ms wait。CPU scope与attempt墙钟不能相加，尚无全Renderer CPU busy总量。demo同步render()调用样本（含deferred tick，排除async resume/其他callback）与提交帧数分开；不能提升为逐提交CPU成本。

`nativeScopeSummary` 只汇总完整且同一 scope 集合的 duration；没有 envelope 时不展示“GPU frame elapsed”。scope 数量按真实 native pass/profile 上限协商；不为细分而拆 fused pass、增加 submit 或 marker pass。

### 3.2 Work Evidence 规则

每个指标 descriptor 必须声明 `id/unit/scalar/origin/owner/group/coverage/aggregation/definition/source`。Producer 必须证明：GPU/CPU 写入、clear/reset、容量/overflow、提交与读回、复用/退休以及适用分支。

当前真实 catalog 重点：

- CPU/host：geometry published pages、view prepare、FrameGraph cache、command upload/copy/clear/readback bytes、VSM generation revisions。
- VSM：invalidation/dirty/selected/pending pages（来自 VSM depth/allocation/raster producer；无执行分支时不可写 0）。
- Geometry：nodes tested、clusters accepted、meshlets selected、queue bytes、Product queue bytes、work produced、candidate triangles、attempted/written/consumed/overflow/invalid；ordinary 与 Product path 的不适用项必须分开。
- Visibility：最终主视图 VisibilityKey 的 shape-valid、empty、invalid 三类像素；仅显式 Capture profile 的真实 reducer 写入后 available；Live 禁止 full-resolution reducer。
- Surface/Material、Lighting/GI、Temporal/Post：当前以真实 native scopes 和已有 owner facts 为主；没有独立 producer 时明确 `not-instrumented`，不伪造 shader 子阶段或 cache miss。

未来 owner（VT、更多 GI、局部阴影等）只在启动模块时从真实 source 设计接入，不预建通用 effect framework。

### 3.3 Geometry 指标的精确合同

`geometry.*` 的既有十二项 GPU 指标只覆盖 main view；`geometry.shadow.queue*` 单独覆盖 shadow work。两者不得相加后称为整个 Renderer 的工作总量。

| 指标 | 真实来源与边界 |
|---|---|
| `nodesTested / clustersAccepted` | hierarchy root/traversal 的访问节点及成功发布的 VisibleCluster；不包含未通过 instance 过滤的所有原始节点 |
| `meshletsSelected` | ordinary candidate 有效性验证或 Product complementary LOD 后、bounded reservation 前选中的 meshlets；不从 hierarchy triangle expansion、容量或最终 written 数猜测 |
| `queueBytes` | 成功发布的 hierarchy traversal/selection payload 加 ordinary MeshletRasterWork payload；不含 Product MeshletRasterWork、staging/scatter 的重复流量、header、indirect 或硬件带宽 |
| `productQueueBytes` | Product finalize 后有效发布的 MeshletRasterWork payload；失败 cut 为 0；ordinary 为 `not-applicable` |
| `workProduced / queueWritten` | 同一 final main work header 的 written count，两者是同源事实，不是不同阶段可相加的工作量 |
| `queueAttempted / queueOverflow / queueInvalid` | final main work header 的 reservation、overflow、invalid 事实；不是 culling ratio，也不是 raster/像素计数 |
| `queueConsumed` | ordinary GPU validation consumer 的读记录数；Product raster 没有同义 writer，明确 `not-instrumented` |
| `candidateTriangles` | ordinary risk classifier 处理的实际候选 triangle 总数；Product 为 `not-applicable` |
| `geometry.shadow.queueAttempted/Written/Consumed/Overflow/Invalid` | ShadowGeometryWork 完成 expansion/validation 后、复用前的独立 header。Product consumed 仍为 `not-instrumented`；无 shadow producer 为 `not-applicable` |

main 的十二项 descriptor 使用 semanticVersion 2，保留稳定 id；离线比较必须检查版本。Shadow 只登记这五项实际 header，不为补全表格制造 shadow hierarchy、triangle 或 pixel 指标。StickyFailure header 的 overflow/invalid 是该 workset 保留的失败状态，可跨帧持续；不是每帧新增失败的累计和。

producer receipt 仅在真实 encode 完成后登记，不能根据 profile 或 geometry path 预填 available。没有执行 main producer 的 empty frame 显示 `not-applicable`；声明了路径却漏生产显示 `not-instrumented`；abort 由统一 attempt 合同使 pending 终态化。所协商工作上界不能证明 u32 累计不会溢出时，该累计指标返回 `unavailable`，不把可能回卷的数值当事实。

所有指标仍走既有 `GpuMetricReadback -> FrameStore -> FrameQueries/Capture`。原 848B counter ABI 保持原 offset；同一个诊断缓冲尾部另放 20B shadow header sample，总 payload 868B，仍用一套三槽 readback。默认仅注册 host Live/Capture；可选 counter profile 按请求与 Store 容量协商，不预注册各 group 的笛卡尔组合。

### 3.4 Visibility 指标的精确合同

唯一输入为 `lowerVisibility` 返回的最终 internal-resolution、单 mip/layer/sample 的完整 R32Uint VisibilityKey 纹理：ordinary/Product native winner raster，以及启用时的 Product current-HZB late recovery 后版本。不声称覆盖未接入的独立软件 raster、shadow、透明或全 Renderer 像素。

| 指标 | GPU 分类条件与含义 |
|---|---|
| `visibility.validKeyPixels`（semanticVersion 2） | 不是下面两类的 key，且高8位 primitive index ≤127；只是编码形状有效，不验证 work slot 是否存在、generation/identity、真实 triangle 或材质引用 |
| `visibility.emptyPixels` | key 为 `0xffffffff` 的背景像素 |
| `visibility.invalidKeyPixels` | key 为 `0xfffffffe`，或非 empty key 的高8位 primitive index >127；不是所有潜在坏引用的总数 |

三项互斥且完整覆盖输入，available 时总和等于 internal width × height。`validKeyPixels` 是最终胜出像素的形状覆盖，不是执行过的 fragments、overdraw、Surface lanes 或 shading 工作量；与耗时相关不能直接证明瓶颈。

数据链为最终纹理 → 原 `VisibilityCounterPass/count_visibility_keys` → 原 counter buffer 三个固定 offset → 同一868B readback → 原 FrameKey/issued receipt → Store → query/Capture。每个采样 attempt 开头清整个诊断 buffer，实际 reducer encode 成功后才登记三项 producer receipt，复制采样后才允许后帧复用。没有主视图产品为 `not-applicable`；有 geometry route 却漏 reducer 为 `not-instrumented`；未选 group 不产生该组样本，未到采样期为 `not-sampled`；丢槽/map/device 失败沿统一 dropped/unavailable 合同，不把 clear 后的零当产出。

Profile 在 attempt begin 冻结；图布局和 cache key 从该 frame 的 profile 读取，不读取可能在异步准备期间改变的全局模式。Capture visibility selection 进入图身份，采样频率只控制执行，不逐帧编译；resize 使用新尺寸图，恢复使用新 session/device owner。Off/Live 图不包含 reducer；管线仅在显式选中时冷准备，不在 Renderer 初始化无条件编译。`visibilityCounters` 和 `producerGroups` 两个请求入口均拒绝 Live visibility。

Scope 225 和对应 FrameGraph pass 的 role 均为 `instrumentation`，只包围这次 compute pass；计入可见采集开销，从 production native scope sum 排除。clear/header copy/resolve 等未被独立 timestamp 包围的成本不包含在225中，不能称为诊断总成本。无 timestamp feature 时三项计数仍可 available，225 时间为 unavailable。

**Cost Card**：复用已有8×8树归约，读取4B × internal pixels；每组64 lanes、1KiB workgroup shared storage、初始同步加6轮 reduction/barrier、3次全局 atomicAdd；一条 dispatch，无新增 submit、纹理、counter buffer、ring 或868B payload 增量。像素总量超过u32或dispatch尺寸超过 device limit 时拒绝，不截断；绑定时检查完整纹理尺寸/格式和 attempt-owned counter buffer。采样0/50/100%分别无 scan/半数 attempts scan/全部 attempts scan，最坏每采样帧一个全分辨率 scan；忙槽仍 drop 不扩容。额外 empty/invalid 输出复用原归约，不增加扫描；实际净成本在集成期对称测量，不预报性能收益。

## 4. Off / Live / Capture

| mode | 允许的 CPU 工作 | 允许的 GPU/内存工作 | 退出条件 |
|---|---|---|---|
| Off | 不创建 frame/store/history，不读 clock；保留极小配置和已有结果 drain | 不创建诊断 query/counter/readback/reducer；正式 feedback/admission 不变 | drain、map、fence 完成后释放 DevTools 独占资源 |
| Live | 有界 ring、选定 scope/metric、低频 revision 通知 | 冷准备固定 query/readback；只采样真实 pass/header；不做常驻全屏 scan | ring 满只 drop；不等待 GPU、不 runtime grow |
| Capture | 预留 frame/byte/scope/metric/job 上限，warmup/record/drain deadline | 可启用选定 counters/reducers/debug product；每项标注 altered workload 和 ADD 成本 | 达 max frames/deadline/容量停止，partial 也必须可解释 |

模式切换在 frame begin 冻结 profile；UI 可见性与 mode 分离。停止 Capture 后保留的 frame 继续 drain，不能因当前 mode 变化错杀。Capture 只有一个 recording/draining 会话；长时间结果导出后 release，不在 runtime 无限累计。

## 5. Capture、查询、导出和比较

- Query API：`cursor -> FrameKey -> snapshot`；提供冷读取 `readDevToolsFrames`，不让 UI 直接访问 Store columns。
- Capture：`start -> prepare/warmup -> record -> stop -> drain -> finalized/partial`，只持有同一 Store handle；超时、device loss、容量和 map 失败带 reason。
- Capture drain 同时等待已准入的自动观察任务，draining 不再准入新任务；deadline 取消未完成诊断记录并标记 `capture-job-drain-timeout`/partial，不取消正式编译、上传或流送。观察目录满只丢诊断，以 `auxiliaryDroppedRecords` 导出本次范围的丢失量；finalized 不意味着零丢失或全引擎覆盖。
- Export：以当前 schema 的流式 JSON 为稳定 runtime 产物；未知 major schema 拒绝，u64/status/coverage round-trip 无损。
- Trace：可导出 Chrome Trace/Perfetto JSON；CPU 和 GPU 为独立 clock-domain 文件，未校准不画跨时钟 flow。
- Compare：只读取两个已完成 capture，先校验 device/browser/features/limits/resolution/DPR/config/debug/coverage/warmup，再输出 nearest-rank p50/p95/p99、delta、样本质量和缺失原因。比较结果是证据整理，不自动宣布瓶颈或优化。

### 5.1 离线消费者合同

- `CaptureStart.conditions` 是显式宿主声明：scene、camera、residency、thermal 为 string/null，可补精确 device/driver。每字段最多2048字符，入场冻结并计入Capture字节预留；缺失不是相同条件。浏览器只给vendor/architecture、隐藏device/driver时不能据此证明两次采集在相同物理设备上。UI可以填写，自动宿主只写自己能够证明的条件，不从帧号、温度瞬时读数或“full mips”推导稳定驻留/热状态。
- `compareCaptures(a,b,limits)` 是显式冷查询；复用现有严格schema parser和`Statistics` nearest-rank，不持有Runtime引用。接收terminal finalized/partial artifacts；partial仍展示分布与原因，但不产生可信delta。未知major、非法引用/status/u64、parser容量失败直接报错。旧schema1可不含可选conditions；字段缺失显示unknown，不增加迁移adapter。
- 比较首先输出equal/different/unknown的逐项条件。忽略仅用于版本身份的config revision/output revision/profile id/topology id，比较实际输出/内部尺寸、DPR、renderScale、admission、temporal/debug、typed values、altered workload、采样频率/组、scope集合/容量、实际topology和experiment。多种实际config混在同一Capture时不做混合delta，即使两次混合集合相同。语义版本、scalar、unit、source/coverage等descriptor不同的metric不共同比较。
- 共同series按metric id或真实scope+pass logical id+occurrence匹配，不按label猜测、不把父子scope求和、不用一次dispatch的平均值伪造其他scope。仅submitted且frame终态完整的available样本进入各自分布；两边样本数不必相同，**不是按frame位置配对**。其他status、缺项missing、排除frame和reason计数始终可见；空集合返回null。所有条件equal且series兼容才给candidate-minus-baseline的p50/p95/p99 delta，否则给null及原因。u64用BigInt排序/相减、输出十进制字符串；f64溢出的delta拒绝，绝不回落到0或Infinity。
- `exportCaptureTraces(document,limits)` 只读取同一artifact。每个CPU clock一个JSON文件，每个GPU(epoch,clockDomain)一个JSON文件，均为numeric pid/tid、微秒ts/dur的Chrome Trace X/M格式；参考固定Perfetto v50.1 parser，不引入它的运行时。GPU必须有原始raw pair：BigInt减域内最小ns原点再转换，保留原raw字符串和FrameKey/submission/topology/pass/parent args；relative ns超出JS安全整数范围时报错。缺raw不能按duration顺序拼接。CPU attempt/scope与异步job wall分轨，不把并行job相加当CPU busy；CPU/GPU文件不合并、不画flow、不声称已校准。
- Trace是有损的**视图**，只包含真实available interval；缺失/丢弃/coverage的完整解释继续由canonical JSON提供。Trace与Compare不回写Store、不创建另一采集器。调用者不得在导出迭代期间修改输入artifact；runtime JSON在release后继续迭代会显式失败。

B3 已接通的窄范围事实：Surface prepared route数/实际encode dispatch命令数（不是有效GPU lane），LocalLight admitted IDs（不是逐光求值），SCGI query revision/输入history有效和NativeTemporalSeed输入history有效（不是cache命中/像素接受率）。仅显式work profile采集。VSM invalidated为caster damages[3]，dirty/selected为allocation[0/1]，pending为overflowCounters[7]；稳定caster跳过producer为not-applicable，不能读旧header冒充本帧零值。

## 6. 独立 UI 方案

### 6.1 形态和边界

最终 UI 是可选模块 `OEngine/src/devtools-ui/`，与 `OEngine/src/devtools/` 分目录、同一 TypeScript/Vite 工具链，不引入第二 WebGPU device、WASM ImGui、第三方状态管理或新的通信协议。它可被 examples/validation 宿主挂载，也可由独立开发页挂载；没有 UI 时 runtime/capture 仍完整工作。

UI 只依赖两个窄端口：

```ts
// 实际公共类型见 devtools/DevToolsPort.ts；下列为职责索引，不另造接口合同。
interface DevToolsPort {
  read: DevToolsReadPort;     // status / frames(limit) / snapshot(key) / catalog
                             // capture (explicit cold) / topology / configuration / observations / controls / subscribe / debugViews
  control: DevToolsControlPort; // mode / profile / capture / stop / release / exportJson / checkpoint / request
}
```

实际实现可由 `DevToolsRuntime` 和 Renderer composition adapter 提供，但 UI 不读取 `RendererCore`、GPUBuffer、query、readback ring、ResourceAccounting 内部对象，也不持有第二历史。请求返回 typed accepted/rejected receipt、requestId、effects和reason；Runtime唯一目录记录 requested/accepted/rejected/applied 的host时刻，applied关联真实提交的FrameKey/configRevision。UI不直接改字段。没有device recreate control，不把受理当成应用。

### 6.2 信息架构（首期最小可用）

```text
+--------------------------------------------------------------+
| toolbar: mode | profile | capture | frame selector | export |
+----------------------+---------------------------------------+
| frame rail           | Overview                              |
| frame/status list   | CPU/GPU summary, coverage, cost       |
| [older] [newer]      +---------------------------------------+
|                      | Timeline: stage > pass > native scope |
|                      +---------------------------------------+
|                      | Evidence drawer / selected frame      |
+----------------------+---------------------------------------+
| domain tabs: Geometry Visibility Surface VSM Resources Views |
+--------------------------------------------------------------+
```

首期只交付：

1. Overview + 有界 frame rail，选择 FrameKey/revision，不把当前帧状态替代旧帧。
2. Timeline 的 stage/pass/scope 下钻，显示 inclusive/exclusive 仅在真实父子关系成立时提供。
3. Evidence drawer：值、单位、owner/source、coverage、sample status/reason、observed age、诊断开销。
4. Live/Capture 控制、进度、容量/drop/partial 原因和 JSON export。
5. Geometry/VSM/Resources 三个真实数据页；Surface/Material/Lighting 先显示 scope 和已存在事实，缺失明确 disabled。
6. Debug Views 页只显示 `RenderDebugView` capability；选择视图时提示 altered workload 和额外资源 consumer。

UI 后续扩展按同一 read/control port 展示显式 Capture 的 Visibility 三类证据、Streaming/Startup jobs、Compare、Perfetto 链接，不改 runtime ownership；Visibility reducer 是采集层 owner，不由 UI 管理。

### 6.3 关键交互

**异常帧定位**：发现异常 -> 选择 FrameKey -> Overview 显示 coverage -> 按真实 GPU duration 排序 scope -> 展开其 topology/pass -> 查看匹配 work evidence -> 检查 pending/drop/not-instrumented -> 形成候选假设。父 scope 与子 scope 默认分组而非相加；未完成 scope 显示partial/status。Overview列出最大的真实GPU intervals，点击后仅筛选同owner证据，不自动归因、不把owner不同的语义产品当成已证明对应关系；其余证据由domain tab检索。

**比较**：选取两个terminal Capture -> 显示条件差异 -> 展示共同语义series的available分布 -> 分开显示delta资格、coverage和dropped/invalid -> 提供export，不把相关性改写成因果。

Capture级比较使用Compare页的A/B两个显式artifact槽（各≤32MiB JSON、其余parser计数上限仍生效），可导入文件或从公共`read.capture()`取得当前terminal Capture。它们是用户选定的离线文件，不是第二份Live历史；Clear/dispose释放。一次最多一个异步import、一个export，失败保留原artifact并显示原因。采集条件在toolbar的折叠区填写；Compare显示逐条件详情、每页≤60行series、两侧p50/p95/p99/数量/status/reason/coverage及delta不可用原因，提供report与独立clock Trace导出。artifact验证、trace目录构造和统计只在用户动作时执行，不在每次dirty refresh重新计算；Compare页不读选中frame snapshot。首期不增加frame-to-frame配对统计或自动归因，单帧仍由既有rail/timeline查询。

**长时间运行**：Live只保留H帧；rail每页最多180行，可选择Retained Capture并前后翻页，选中旧帧过期明确提示，保留selection key，不静默跳最新、不无限pin。Capture在采集前启动，不承诺追溯保存已过期Live帧。UI dirty更新最多10Hz，隐藏/后台/CSS display:none/断开DOM不snapshot/draw，Runtime drain不依赖UI。

**开销透明**：现有frame overhead metrics与其采样状态在Evidence显示；footer展示Store typed reservation、总预算、auxiliary drops、上次UI query+render wall time。query/readback/maps仅显示真实producer已有样本，未采集项不补零。export展示真实bytes/wall time；Off/Live/Capture、导出峰值和完整诊断总成本资格留E。

### 6.4 端口、控制与查询成本合同

- 可选入口为 `mountDevTools(container, renderer.devtoolsPort)`，返回panel；显式`dispose()`释放interval/subscription/DOM。`setVisible(false)`隐藏UI不改变模式。模块顶层不访问document、不创建device；不mount就没有UI循环。Renderer恢复会返回新实例/新session，宿主必须dispose旧panel再mount新port，不把旧selection映射到新设备。
- DOM/ShadowRoot隔离样式，Canvas2D只绘真实raw GPU tick interval。先用BigInt减同clock-domain原点，再转number；CPU/GPU不对齐，没有raw/pending时画明确缺失提示，不以scope耗时顺序拼假时间线。一个固定900×110 backing canvas，不创建WebGPU context；树和指标由DOM展示。
- rail从Store typed columns投影CPU attempt时长、GPU production根scope和status，不materialize所有frame.metrics/timings。每次dirty更新最多读180个header/timing概要和一个选中snapshot（AO capability页另外查询1个最新topology概要）；不轮询所有完整帧。复杂度O(min(H+C,180)×S + S + M)，资源页最多最近4条canonical checkpoint，展开状态最多256项。当前有界DOM重建与绘图仍有CPU成本，不称为零成本/性能资格。
- profile只有daily、work、visibility三种预设；Live默认每4 attempts timestamps，Capture每帧，work显式选择Geometry/VSM和6个CPU facts。visibility仅Capture执行完整reducer；选择该预设时Live仍是无reducer的daily采集，UI名称明确Capture only。每个attempt冻结profile，切profile不回写旧帧。
- typed Renderer controls开放AO/SSSR/temporal/bloom/shadow/HZB/late-HZB、scale(0,1]、latency/throughput、VSM dirty预算1..2048、supported debug views；仅调用已有setter。AO中间view需开启非零强度AO且有保留的lit-scene XeGTAO producer topology（无证据先Live），选中时拒绝直接关闭AO，先切none；不会自动增加缺失shader产品或静默打开效果。其他外部直接setter不经过本控制口的变化只能由frame config体现，不伪造control receipt。
- accepted指setter已成功更新下一次encode配置，不表示GPU已应用。composition仅在有待应用请求时给真实admitted command挂submit observer；successful submit才写applied(FrameKey,configRevision)。abort保留accepted供retry；同control快速请求将前一accepted终态为rejected/superseded。device replacement/dispose终结旧请求，不重放到新renderer。Off显式用户控制允许有界CPU记录，实际提交没有诊断FrameKey时appliedFrame/configRevision为null；它不是虚构attempt。
- controls也归Runtime唯一目录，不属于UI第二history。最多4×maxJobs个event，准入为accepted/terminal预留记录数与每pending 8192B保守目录余量；byte/count满则拒绝新控制，不能修改Renderer后才报告容量失败。Capture recording/draining不回收其事件；freeze后保留不可变版本，Live按完整request组回收终态。config被事件引用时保留；需要回收旧无frame引用config时同时回收相应终态control组，不能留下dangling revision。Capture可能包含此前Live应用事件，保留原session/epoch/attempt，不要求其帧也在range内，不改成capture首帧。
- export使用Runtime `exportJsonChunks()`。用户激活且浏览器支持File System Access时逐chunk写file sink；不支持或无user activation用有界Blob下载，明确提示整文件sink分配与wall time。不增加格式/第二history，异步sink错误报告并abort文件；capture release中断导出不吞错。原生file picker人工交互/峰值资格未验证，不能以Blob通过冒称已验证。
- `viewStats.lastExport`记录最近一次attempt（running/succeeded/cancelled/failed），新attempt立即替换旧成功，保留错误而不伪造成功。file成功必须await close，分列picker等待、chunk生产/UTF-8计数、write等待和close wall；生产时间包含Runtime现有全份字节预算预检，不是单遍序列化时间。取消picker不降级Blob；panel在picker期间dispose后不得createWritable，生产/写入失败或dispose必须关闭iterator并abort，清理失败连同原错误保留。Blob成功只表示已发起下载，不等于用户已完成原生保存。
- JS heap观测峰值为全页离散采样，浏览器/GPU/native sink总峰值保持null；wall含picker等待，不记入frame GPU时间。Blob和offline parser存在整份文本/对象开销，32MiB文件上限不是32MiB总内存保证；较大Capture应使用runtime streaming sink，不在UI强行materialize。`viewStats.totalViewMs`是O(1)累计query+DOM构造wall，用差值归因可见刷新，不覆盖layout/paint/compositor，也不是第二history；hidden刷新增量必须为0。测试通过不授予低开销资格。
- 首期示例入口为hello-cube的`?devtools=1`；可选toggle，pagehide显式dispose。它与validation/oracle都消费同一公共port；不移植旧Inspector、不改变宿主对象模型。
- Bistro/Dungeon宿主同样支持`?devtools=1`及显式show/hide，`?performanceCapture=1`只安装自动化宿主，不自动mount面板。宿主release/pagehide销毁UI，不让面板延长GPU owner生命周期；自动化`.ui(visible)`只挂载相同公共port，没有第二性能历史。

## 7. Debug Views、Controls 和资源诊断

`RenderDebugView` 是 capability source。当前 `visibility-key`、`meshlet-id`、depth、Material ID、AO、SSSR、velocity、history validity、reactive、linear HDR 等已有真实产品可开放；base color/normal/roughness/metallic/emissive/IBL 等当前 fused path 没有独立 product，必须保持 disabled，不能用占位颜色。

视图若增加 attachment、全屏 pass 或 altered shader，必须在 prepare 阶段形成结构 profile revision，声明额外资源 consumer 和成本；不把 debug texture 永久留在所有帧。Controls 只调用现有 typed setter/command（AO、SSSR、temporal、bloom、shadow、HZB、render scale、admission profile、VSM/debug view），并记录 next-frame/history-reset/graph-rebuild 影响。

### 7.1 资源 checkpoint

Resource 页面由宿主显式调用 `Renderer.observeDevToolsResources()` 请求冷 checkpoint，再读取 Runtime 的 observation。`ResourceAccounting.snapshot(true)` 是 producer，不是 UI 的第二查询 authority；UI 不扫描 live ledger，不推断选中旧帧的历史资源量。宿主开始 Capture 后请求一次 checkpoint；自动 per-frame memory history 不实现。需要观察退休前后变化时再次显式请求。

- 物理对象登记去重；owner/kind/bytes/category 冲突拒绝，不因 alias 重复计费。borrow/import 不自动新增长期 physical owner。revision 只在 create/destroy/retirement 实际变化时前进。
- 行按 owner/category/kind 聚合；`liveCount` 是尚未 release 的数量，包含 `retiredCount`；liveBytes 不含 retiredBytes。buffer 是 known logical bytes，正 footprint texture 是 estimated bytes，未知纹理/其他 GPU 对象进入 unknownSizeCount。estimated 不是 driver VRAM，也不是实际驻留页。
- GPU owner 继续管理 abort/retry、retire fence、destroy、resize 和 device loss；观察只读账本，既不 release 也不提前复用。未登记、borrowed、driver/allocator 内部存储大小无法证明，coverageGaps 与 `resources.driverBytes = unknown/null` 持续显示，资源 observation 的 complete=false。
- 默认 `snapshot()` 保持既有轻量输出，不为老 consumer 构造新增聚合行；只有显式 true 才构造行。checkpoint 不懒创建 TextureResidency、VT 或其他 GPU owner，Off 在枚举/读 clock 之前返回。

### 7.2 驻留与流送 observation

保留 `sourceFrame/sourceRevision/observedAtHostMs/complete/coverageGaps`，增加可选 provenance `{ owner, deviceEpoch, rendererFrameIndex, submissionSerial, viewRevision }`。schema major 仍为1，老记录可缺少可选字段；新自动记录显式写 epoch，sourceFrame 与 provenance epoch 冲突拒绝。

| producer → 消费点 | 保留的事实、身份与限制 |
|---|---|
| `GeometryPageStreamingRuntime.consumeAfterCompletion` → `evidence()` | scheduler pending/staged/requested/resident/uploadedBytes、已登记 Product 的累计 evictedPages、main/shadow feedback indices 与 completeness、既有 VSM publication cost receipt。混合异步快照 complete=false；main/shadow/costFrame 分别保留，不伪造一个 sourceFrame；移除 Product 后不声称其历史 eviction 仍在累计中 |
| `VirtualTextureResidency.observe` → owner identity/view 检查与 reconcile 后 | primary/query wanted/used，消费时primary wanted尚缺mapping数；累计recorded input uploadBytes（含后续abort命令）与已提交evictions；保留 owner epoch、producer index、view 与 residencyRevision。query 未提供 missing 为 unknown；complete=true 只表示该 accepted owner payload 完整，不表示渲染引擎或所有 feedback 完整 |
| 已创建的 `TextureResidency.evidence` → 显式 checkpoint | resident/pending/retiring 与累计 committedUploadBytes；publicationRevision，CPU 当前观察，无 sourceFrame。没有 owner 不造全零样本 |
| `prepareMaterialTextureProducts` completed callback → texture preparation observation | 实际返回的 decodeMs/encodeMs，表示完成 task 的 wall time；没有独立 start receipt，不伪造 worker 子任务时间线，不把多 task 累计相加当作 batch elapsed |

旧 Geometry/VT feedback 没有可证明的 exact FrameKey/issued serial，不修改正式 ring 协议来补全诊断。其 sourceFrame/submissionSerial 留 null，UI 只能显示同 epoch producer index 与观察时刻；没有 producer host timestamp 就不伪造毫秒 age，最多展示可比 producer index 差。当前 VSM streaming receipt 只来自 Product publication，不替代 B3 的独立 VSM allocation/raster 工作量，也不是 VSM 分段 GPU 时间。

Live 仅在 producer index %30==0 的既有消费点记录 Geometry/VT 观察；Capture 记录每次已接受的反馈消费。不是每30个 accepted event 保证采样一次，缺反馈时允许无新观察，UI 显示陈旧来源。Geometry 完整 evidence 只在诊断任务准入后构建；Off 不为这些记录扫描/分配，不改变正式 consume/admission。VT/texture/Geometry 回调检查生产 epoch；旧设备回调不能写新 epoch。

### 7.3 启动和异步任务

`beginObservedJob/startObservedJob/endObservedJob` 返回 `{id, deviceEpoch}` receipt，值仅在 Runtime 的 immutable job record 中，Set 只跟踪待结束 ID。当前接入：pipeline queue admission/实际 credit start/compile settle、scene pipeline preparation、texture preparation batch、既有 hidden image upload submit→complete、Product activation admission、首个 scene submit→complete、采样 Geometry feedback consume。原 PipelineCompilationQueue 16 credits、image batch 串行尾链、正式 submit/fence 均不变。

queued/running/succeeded/failed/cancelled 足够表达记录，不引入通用 job scheduler。queuedAt→startedAt 是等待，startedAt→endedAt 是异步 wall duration；并行任务不相加当 CPU busy。compile 包含实际 API Promise 等待，first-scene-submit-complete 包含队列前缀/提交/回调，image job 包含该正式隐藏提交；都不是 GPU 时间或 submit API time，也不代表全部资产已加载。首次 scene job 在已知时携带 FrameKey，其他没有 exact attempt 就为 null；任务无精确 issued serial 时不补猜值。

同步 prepare throw、异步 reject、abort 和 device loss 必须收口任务。device replacement/dispose/显式 Off 终止未完成自动观察记录；这仅取消诊断记录，不向 production scheduler 发取消。晚到完成不能复活 terminal/旧 epoch。Off 下无 receipt 不读诊断 clock。device recovery 仍由原 Renderer/owner 重建并协商资源，DevTools 不增加第二恢复流程。

### 7.4 有界保留与查询

Live 达 maxObservations/maxJobs 时回收最旧、没有 frame 引用的 observation 或无 child 的 terminal job，不回收 pending job；Capture 期间整份目录 pin 到 release，容量不足 drop 新记录。除数量上限，还有 maxDirectoryBytes 与 Capture 序列化预算；queued/running job 分别保留4096/2048B增长余量，reason 截至256字符，确保已准入记录可终态化。容量拒绝是可见 drop，不能抛出容量异常中断正常渲染/编译。

`observationRecords()/jobRecords()` 是冷查询，返回有界数组与冻结记录；revision/subscribe 通知后再按需读，不在每帧扫描和拷贝全部目录。Capture freeze 后阻止自动观察继续发布，导出保留同一目录与 drop delta；release 后 Live 才能继续回收。UI 只维护 selection/filter，未来 Streaming/Startup 页从这些目录展示，不建第二 memory/job history。

**Cost Card**：本接线增加0 GPU buffer/query/ring/dispatch/atomic/barrier/readback/submit，不改变868B counter payload、时间戳池或默认 frame typed columns。资源 checkpoint O(已登记资源)枚举与分组，只有显式请求；Live Geometry/VT 为上述低频 event，Capture 每个既有 receipt，texture/compile 为任务事件。每次目录写入会 structuredClone/freeze 新记录并做有界 O(directory)序列化预算检查，job 回收最坏 O(J²)查 child（J 固定），不是零 CPU 成本；查询 O(J/O) 数组分配、export O(保留数据)留冷路径。Off 稳态仅有少量模式/epoch分支，没有新增观察枚举、job clock 或 GPU 工作；保留旧结果/drain 不等于删除既有 Capture。容量满 drop 而非增长；0/50/100%采样的观察成本随准入事件数变化，不减少正式生产 feedback 成本。尚无对称成本实测，不声称净提速。

## 8. 成本、容量和禁止项

新增机制必须先写 Cost Card：新增/删除 bytes、ALU、samples、dispatch/pipeline、atomics/barriers、readback/map、working set 的 ideal/expected/worst。当前已知上界由 profile 预协商；query 每个真实 scope 两个 timestamp，readback 每 interval 16B，counter 使用固定 ABI payload，ring 满 drop。query set 的实现存储和 driver VRAM 保持 unknown。

禁止：

- 在本帧 GPU -> CPU -> GPU 循环中用诊断结果控制正式 work；
- 为指标增加独立 submit、marker pass、全分辨率常驻 reducer 或第二 readback history；
- 用 `rendererFrameIndex`、当前帧或零值修补 delayed source；
- 用 Proxy/label regex/通用事件总线隐藏 producer；
- 恢复 retired profiler/Inspector，或长期保留 adapter/双写/第二 Store；
- 将测试 fixture、实验 shader、debug altered workload 当作默认生产证据；
- 把 correlation、通过测试或 bounded memory 写成性能改善 claim。

## 9. 未来扩展边界

### 已授权的资格补全边界（2026-10-28）

A–E功能关闭不等于工具成本或画质资格。继续复用同一Runtime/Store、完整场景宿主和既有publisher；不为验证引入第二采集链、独立submit或生产fallback。验证推进顺序与实际结果只记执行计划第9节。

- 成本实验使用相同目标帧数、至少四轮交错顺序，按轮配对，不把相关的逐帧样本冒充独立试验。日常Live和详细Capture分别声明profile；whole-mode差值不冒称query、UI或readback单项归因。
- 保存同步draw CPU、实际submitted interval原样本及P50/P95/P99、实际帧区间、效果/相机/分辨率、资源驻留和真实adapter/driver/热状态。submitted interval不等于presented frame time；native scope之和不等于整帧GPU elapsed，Off不为测量临时开启timestamp。
- Timing主窗口不同时启用allocation sampling/GC tracing。GC/allocation/导出峰值另作归因实验，不能将带不同observer税的数据直接配对。窗口前后冷查询和100ms轮询仍有观察开销，必须声明。
- 几何/纹理未settled、驻留变化、样本环满/缺失、条件不等或传感器不可用时，窗口保留但相应配对delta为空。端点温差≤2°C、GPU clock跨度≤5%只是本机配对筛查，不证明全程热稳定或后台GPU负载相等，也不是性能通过阈值。
- 同机测量、原生文件保存、内存、画质与跨设备各自结论独立。没有硬件/权限/人工操作的项保持未验证；Windows进程working set、JS heap、逻辑资源账本均不得冒称浏览器/native/GPU总峰值或DevTools净增量。
- Q2将实际完整场景暂停、关闭采集后单独测显式离线动作，保留原资源与artifact；同一artifact逐字节核对OPFS/File System Access stream与UI Blob，OPFS不冒充原生picker。页内validate/compare/trace目录调用与文件导入/自动化传输分开归因；Compare当前仍重新验证双方，不为好看数字跳校验或加trusted缓存。CPU profiler的timeDeltas只是按leaf归属的采样wall interval，不是精确CPU self time；allocation sample是累计分配估计，不是同时存活峰值。首次动作不冒称全新V8/JIT冷启动，反复动作不冒称独立热稳态样本。Windows只读本次CDP拥有的进程，checkpoint与总峰值/净增量分开。
- Q3复用真实完整场景/原效果owner做持续提交、明确相机/需求变化、效果组合、resize与恢复。宿主startup/完成观察依赖真实`onFrameFinished`及原queue fence；SCGI可在`render()`返回后提交，同步`frame_count`前后差只能描述同步attempt，不能代表所有提交或整Renderer CPU。相机操作必须核对实际坐标，避免控制器reset悄悄覆盖请求。Live只保留H帧，持续实验记录容量/回收/错误与原账本，不另建生产历史；截图、全mip目录、exact-R8 metadata、shape-valid像素各自只证明其真实范围，不能冒充参考图像/逐像素MASK/LOD/完整光照数值资格。单Product deliberate device destruction恢复不外推复杂多Product或自发驱动reset，分钟级运行不冒称小时级/热稳态/跨设备验证。
- 持续/组合验证发现的实际生命周期错误必须闭合，不能归为“只欠资格”：`releaseScene`先取消异步SCGI准备，原withdrawal submit后等待该world的全部query generations consumer/feedback fences及原GPU完成，再释放正式Product owner。SCGI publication只保存实际未退休lease的promise；失败继续quarantine并向release caller传播，withdrawal后的retry不能丢失该失败。该机制属于原生产资源owner，不移入DevTools，不新增submit、GPU→CPU控制或诊断Store。
- 材质纹理准备/驻留清单来自编译后`appearance.samples`的真实活跃texture叶子，不能用Standard槽位清单代替自定义图，也不能保留常量消除后的无消费者纹理。它是原publication冷路径的正确性约束，不是DevTools新增扫描或第二资源owner。
- Device loss已销毁的Final Pixel directory allocation是终态：晚到的成功/失败fence均不能重新置为free/poisoned再销毁一次；ResourceAccounting继续严格拒绝重复释放，不靠吞异常或放宽账本合同处理恢复时序。
- 指标扩展逐个从真实owner生产者闭合。先回答实际诊断问题并写必要成本，再决定是否增加Capture计数；不承诺补齐所有硬件/有效lane/逐像素接受率，不新增虚构Shader细分时间。

### 仍保留的扩展边界

当前必须实现：唯一 Store/identity、native timing、真实 work evidence、resource observation、Capture/JSON、首期 UI 和状态/覆盖显示。

允许后置：更深的 Visibility 引用有效性检查、Smoothing reducer、更多 GI/VT/局部阴影指标、Streaming/Startup 专页与更细的真实任务 receipt、Perfetto compare、更多 debug products；既有第7节观察/任务闭包不是这些未来页面的前置重写项目。每次扩展从真实 owner source 开始。

不实现：通用 telemetry 平台、任意对象 inspector、统一 effect history/cache/proof store、GPU hardware counters（WebGPU 未提供）、CPU/GPU 校准时间线、每 dispatch timestamp、为未来模块预建 generic plugin framework。

## 10. 设计完成判定

设计只有在以下条件同时满足时才算闭合：每个 producer 有 owner/source/coverage；每个 frame GPU 异步结果有 FrameKey+issued identity，非 frame observation 明确保留原 owner 身份和缺口而不 patch frame；Runtime/FrameStore 是唯一 writer；Off 不产生新增诊断 GPU 工作；Live/Capture 有固定容量和明确 drop；UI 只读端口/typed controls；比较和导出复用同一 Store；未实现能力显示缺失而非零值；执行计划只保留一条实现顺序。

## 11. 来源与复用边界

- **直接复用/本地移植**：`OEngine/src/debug/GpuReadbackRing.ts` 的固定 MAP_READ ring、`framegraph/GPUFrameTiming.ts` + `GPUTimer.ts` 的分页 query/resolve/map、`gpu/ResourceAccounting.ts` 的 physical 去重账本、`gpu/GpuQueueEvidence.ts` 的 issued serial，以及 `FrameGraph` 的显式 topology/pass metadata。DevTools 只重接 ownership 和 receipt，不复制第二套算法；必要适配是 FrameKey、epoch、generation 和 WebGPU 异步生命周期。
- **本地集成**：`DevToolsRuntime`、`FrameStore`、`MetricCatalog`、`Capture`、`CommandDiagnostics` 和 `NativeScopes` 是 EEngine 本地合同，当前没有宣称上游 profiler adoption。
- **格式/交互参考**：GPUWeb timestamp-query 规范约束 API 语义；Chrome Trace/Perfetto JSON 用于导出格式；Tracy 的异步 query 生命周期和 Dear ImGui 的表格/树交互仅作参考，不引入其 native socket、时钟校准、WASM 或第二 renderer。
- **未覆盖项**：WebGPU 不提供硬件性能计数器、物理 VRAM、CPU/GPU calibrated clock 或通用 per-dispatch timestamp；这些能力不以估算或外部工具结果伪装为 EEngine DevTools 事实。
