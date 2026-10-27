---
id: eengine-devtools-system-spec
state: current
verifies:
  files:
    - OEngine/src/devtools
    - OEngine/src/debug/GpuReadbackRing.ts
    - OEngine/src/debug/RenderDebugView.ts
    - OEngine/src/framegraph
    - OEngine/src/gpu/GpuQueueEvidence.ts
    - OEngine/src/gpu/GraphicsContext.ts
    - OEngine/src/gpu/ResourceAccounting.ts
    - OEngine/src/render/FrameCoordinator.ts
    - OEngine/src/render/pipeline/RendererCore.ts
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
- 当前 UI 事实只有 runtime 查询和 `examples/shared/devtools-host.ts` 的宿主控制，没有独立 DevTools UI 包；`RenderDebugView` 只提供 capability/产品状态，不是 UI。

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
4. GPU readback 只在原 issued serial 和 epoch 匹配时 patch 原 frame；乱序、重复、旧 epoch、过期 slot 都变成 `invalid`/`dropped`，不能写当前帧。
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
- Export：以当前 schema 的流式 JSON 为稳定 runtime 产物；未知 major schema 拒绝，u64/status/coverage round-trip 无损。
- Trace：可导出 Chrome Trace/Perfetto JSON；CPU 和 GPU 为独立 clock-domain 文件，未校准不画跨时钟 flow。
- Compare：只读取两个已完成 capture，先校验 device/browser/features/limits/resolution/DPR/config/debug/coverage/warmup，再输出 nearest-rank p50/p95/p99、delta、样本质量和缺失原因。比较结果是证据整理，不自动宣布瓶颈或优化。

## 6. 独立 UI 方案

### 6.1 形态和边界

最终 UI 是可选模块 `OEngine/src/devtools-ui/`，与 `OEngine/src/devtools/` 分目录、同一 TypeScript/Vite 工具链，不引入第二 WebGPU device、WASM ImGui、第三方状态管理或新的通信协议。它可被 examples/validation 宿主挂载，也可由独立开发页挂载；没有 UI 时 runtime/capture 仍完整工作。

UI 只依赖两个窄端口：

```ts
interface DevToolsReadPort {
  cursor(): ReadonlyFrameCursor;
  snapshot(key: FrameKey): CapturedFrame | null;
  catalog(): MetricCatalogView;
  captureState(): CaptureView;
  subscribe(listener: (revision: number) => void): () => void;
}
interface DevToolsControlPort {
  setMode(mode: "off" | "live"): void;
  startCapture(request: CaptureRequest): void;
  stopCapture(): void;
  setRendererControl(request: TypedControlRequest): ControlReceipt;
  selectDebugView(view: RenderDebugView): ControlReceipt;
  exportCapture(): AsyncIterable<string>;
}
```

实际实现可由 `DevToolsRuntime` 和 Renderer composition adapter 提供，但 UI 不读取 `RendererCore`、GPUBuffer、query、readback ring、ResourceAccounting 内部对象，也不持有第二历史。控制返回 `requested/accepted/applied` revision、影响（next-frame/history-reset/graph-rebuild/device-recreate）和失败原因；UI 不直接改字段。

### 6.2 信息架构（首期最小可用）

```text
+--------------------------------------------------------------+
| toolbar: mode | profile | capture | frame selector | export |
+----------------------+---------------------------------------+
| frame rail           | Overview                              |
| p50/p95, status      | CPU/GPU summary, coverage, cost       |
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

**异常帧定位**：发现异常 -> 选择 FrameKey -> Overview 显示 coverage -> 按真实 GPU duration 排序 scope -> 展开其 topology/pass -> 查看匹配 work evidence -> 检查 pending/drop/not-instrumented -> 形成候选假设。父 scope 与子 scope 默认分组而非相加；未完成 scope 显示 partial。

**比较**：选择两个完整 capture/frame -> 显示条件差异 -> 仅比较共同 available metric/scope -> 分开显示 delta、coverage 和 dropped/invalid -> 提供 export，不把相关性改写成因果。

**长时间运行**：Live 只保留 H 帧；选中旧帧时提示“冻结为 Capture”而不是无限 pin。UI dirty 更新限频，隐藏/后台停止绘图和 snapshot，不停止 runtime drain。

**开销透明**：Overview 展示 query count、readback bytes/maps、counter/reducer bytes、Store reserved bytes、UI/export wall time；Off/Live/Capture 的正式对照留集成阶段测量。

## 7. Debug Views、Controls 和资源诊断

`RenderDebugView` 是 capability source。当前 `visibility-key`、`meshlet-id`、depth、Material ID、AO、SSSR、velocity、history validity、reactive、linear HDR 等已有真实产品可开放；base color/normal/roughness/metallic/emissive/IBL 等当前 fused path 没有独立 product，必须保持 disabled，不能用占位颜色。

视图若增加 attachment、全屏 pass 或 altered shader，必须在 prepare 阶段形成结构 profile revision，声明额外资源 consumer 和成本；不把 debug texture 永久留在所有帧。Controls 只调用现有 typed setter/command（AO、SSSR、temporal、bloom、shadow、HZB、render scale、admission profile、VSM/debug view），并记录 next-frame/history-reset/graph-rebuild 影响。

Resource 页面显示 `ResourceAccounting.snapshot()` 的 tracked logical bytes、live/retired/category/owner/count/peak 和 unknown coverage；文案明确不是物理 VRAM。Streaming/启动数据只有在 owner 已有 feedback/job/queue 事实时接入；不新增重复 feedback ring 或每帧扫描。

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

当前必须实现：唯一 Store/identity、native timing、真实 work evidence、resource observation、Capture/JSON、首期 UI 和状态/覆盖显示。

允许后置：更深的 Visibility 引用有效性检查、Smoothing reducer、更多 GI/VT/局部阴影指标、Streaming jobs、Perfetto compare、更多 debug products；每次扩展从真实 owner source 开始。

不实现：通用 telemetry 平台、任意对象 inspector、统一 effect history/cache/proof store、GPU hardware counters（WebGPU 未提供）、CPU/GPU 校准时间线、每 dispatch timestamp、为未来模块预建 generic plugin framework。

## 10. 设计完成判定

设计只有在以下条件同时满足时才算闭合：每个 producer 有 owner/source/coverage；每个异步结果有 FrameKey+issued identity；Store 是唯一 writer；Off 不产生新增诊断 GPU 工作；Live/Capture 有固定容量和明确 drop；UI 只读端口/typed controls；比较和导出复用同一 Store；未实现能力显示缺失而非零值；执行计划只保留一条实现顺序。

## 11. 来源与复用边界

- **直接复用/本地移植**：`OEngine/src/debug/GpuReadbackRing.ts` 的固定 MAP_READ ring、`framegraph/GPUFrameTiming.ts` + `GPUTimer.ts` 的分页 query/resolve/map、`gpu/ResourceAccounting.ts` 的 physical 去重账本、`gpu/GpuQueueEvidence.ts` 的 issued serial，以及 `FrameGraph` 的显式 topology/pass metadata。DevTools 只重接 ownership 和 receipt，不复制第二套算法；必要适配是 FrameKey、epoch、generation 和 WebGPU 异步生命周期。
- **本地集成**：`DevToolsRuntime`、`FrameStore`、`MetricCatalog`、`Capture`、`CommandDiagnostics` 和 `NativeScopes` 是 EEngine 本地合同，当前没有宣称上游 profiler adoption。
- **格式/交互参考**：GPUWeb timestamp-query 规范约束 API 语义；Chrome Trace/Perfetto JSON 用于导出格式；Tracy 的异步 query 生命周期和 Dear ImGui 的表格/树交互仅作参考，不引入其 native socket、时钟校准、WASM 或第二 renderer。
- **未覆盖项**：WebGPU 不提供硬件性能计数器、物理 VRAM、CPU/GPU calibrated clock 或通用 per-dispatch timestamp；这些能力不以估算或外部工具结果伪装为 EEngine DevTools 事实。
