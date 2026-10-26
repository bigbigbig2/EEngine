---
id: eengine-devtools-final-architecture-proposal-2026-10
state: history
supersededBy: ../next-design/EEngine-DevTools-System-Spec.md
---

# EEngine DevTools / Profiling System — 原始架构提案

> 历史输入，正文保留供追溯；其中“Final Design”不再表示当前 authority。
> 当前唯一规范为[系统规范](../next-design/EEngine-DevTools-System-Spec.md)，
> 唯一实施依据为[执行计划](../next-execution/EEngine-DevTools-Execution-Plan.md)。
> 2026-10-26 已结合实际源码修正 identity、VT、融合 scope、capability、Store 和切换时点等决策。

> **状态**：Final Design / 全量重构方案  
> **目标工程**：`bigbigbig2/EEngine`  
> **源码基线**：`master @ 2e7b9f047bff3ff3c5543b2a7ec4a2bc650cc93d`  
> **基线日期**：2026-10-26  
> **设计目标**：建立 EEngine 唯一的一套系统级 DevTools / Profiling / Render Diagnostics / Resource Diagnostics / Capture 工具链，并在完成切换后删除旧 Inspector 与旧性能系统，禁止长期双轨并存。

---

## 0. 文档定位与最终决策

这不是对现有 Three.js 风格 Inspector 的一次升级，也不是给旧 `FrameProfiler` 再做一层 UI，更不是把 Tracy 的界面搬到 Web 上。

本设计的最终决策是：

> **为 EEngine 重新建立一套从 Render Core 出发的、低侵入、证据驱动、GPU-Driven 原生的 DevTools。**

它必须直接理解 EEngine 当前真正的渲染架构：

```text
GpuRenderWorld / Asset Publication
        ↓
Virtual Geometry / Residency / Streaming
        ↓
GPU Hierarchy + Meshlet Work Generation
        ↓
FrameProgram
        ↓
Compiled FrameGraph
        ↓
Visibility / HZB / Local Light / VSM / AO / GI
        ↓
SurfaceV4 / NativeExecutionBins
        ↓
SSSR / Sky / Aerial / Temporal / Radiometry / Bloom
        ↓
Present
```

最终产品只存在一个用户概念：

```text
EEngine DevTools
```

内部可以拆分数据采集、Render Trace、资源账本、Controls、Capture、UI 等组件，但这些只是**同一套系统的内部层**，不能再次演变成：

```text
Inspector
+ FrameProfiler
+ GPU Profiler
+ Resource Profiler
+ Capture Tool
+ Debug Panel
```

六套各自维护状态和历史的工具。

### 0.1 最终必须实现的能力

EEngine DevTools 统一提供：

1. **Live Overview**：实时帧率、CPU/GPU 帧时间、主要 Stage、内存/Residency、队列健康和异常提示。
2. **Timeline**：CPU / GPU 不同 clock domain 的帧与 Scope 时间线。
3. **Render Diagnostics**：`FrameProgram Stage → FrameGraph Pass → Native GPU Scope → Work Evidence` 四层下钻。
4. **GPU-Driven Diagnostics**：Hierarchy、Cluster、Meshlet、Queue、Raster、Pixel Outcome 的真实工作量。
5. **Resources / Residency / Streaming**：Buffer、Texture、Transient、History、Atlas、Virtual Geometry、VT、Streaming、retiring/pending 生命周期。
6. **Controls / Debug Views**：类型安全地修改 AO、VSM、SSR、Temporal、Render Scale 等设置，并明确修改会触发 next-frame、history reset、graph rebuild 还是 renderer recreate。
7. **Capture / Compare / Export**：有界捕获、跨版本对比、统计、JSON 与 Trace/Perfetto 导出。
8. **Self Profiling**：DevTools 自己增加了多少 timestamp、diagnostic pass、readback、CPU work，都必须可见。

### 0.2 最终必须删除的概念

完成切换后，不允许长期保留以下旧体系作为第二条运行链：

```text
addons/inspector/**
旧 Inspector Store / ViewModel / Shell / Panels
FrameProfiler
GpuFramePhase regex classifier
旧 ProfileHistory / ProfileFrame 双份历史
旧 PerformanceCaptureV1
旧 SurfacePhaseTiming / GpuTimingCost 通用依赖
旧 Inspector 自己采集 domain evidence 的逻辑
```

底层有价值的实现允许迁移，但必须变成新架构中的独立 primitive，而不是保留旧系统作为隐藏依赖。

---

# 1. 设计原则

## 1.1 极致性能优先

DevTools 的第一原则不是“信息越多越好”，而是：

> **不开时尽可能不存在；开 Live 时足够便宜；只有显式 Capture 时才允许更重的诊断。**

Off 模式必须满足：

```text
0 active timestamp query
0 GPU counter diagnostic atomic
0 diagnostic reducer
0 readback
0 DevTools frame history allocation
0 GPU encoder Proxy
0 UI polling
```

生产渲染路径允许保留极薄的空指针/布尔分支或通用生命周期账本，但不能为了“以后可能调试”常驻一套 profiler 工作。

---

## 1.2 准确性优先于“面板完整”

任何数据都必须知道它是什么：

```text
measured
counted
derived
estimated
unsupported
not-sampled
pending
failed
dropped
not-applicable
```

不知道的数据必须是 `null + availability`，绝不能为了 UI 好看显示成 `0`。

例如：

```text
submittedFragments = unsupported
```

比：

```text
submittedFragments = 0
```

正确得多。

WebGPU 当前没有可依赖的通用 pipeline statistics producer，因此诸如“真正提交的 fragment 数”如果没有生产者，就应明确标记 unsupported，而不是推测。

---

## 1.3 Render Core 是事实源，DevTools 只是观察者

新系统禁止再次构造一套和渲染器平行的“调试世界模型”。

Stage 的事实来自：

```text
FrameProgramStage
```

FrameGraph 的事实来自：

```text
CompiledFrameGraph
```

GPU Pass 的事实来自：

```text
实际 beginComputePass / beginRenderPass
```

GPU-Driven 工作量来自：

```text
真实 Queue Header / GPU Counter Producer / Diagnostic Reducer
```

资源事实来自：

```text
Allocator / Resource Owner / Residency / Streaming Runtime
```

不允许继续使用：

```text
Pass Label
   ↓ regex
Guess Stage
```

作为主要运行时语义来源。

---

## 1.4 单一事实源

整个 DevTools 只允许一份动态帧历史：

```text
Canonical Frame Store
```

禁止再次出现：

```text
FrameProfiler.frames[]
+ ProfileHistory
+ Inspector timeline map
+ Panel local history
```

这种同一帧被复制多次的结构。

静态数据则与帧历史分离：

```text
Metric Catalog
Render Topology Registry
Resource Descriptor Registry
Control Registry
Debug View Registry
```

---

## 1.5 异步 GPU 结果永不串帧

所有 GPU timestamp、counter、readback 都必须带完整帧身份：

```ts
interface FrameIdentity {
    runId: string;
    deviceEpoch: number;
    frameEpoch: number;
    frameIndex: number;
}
```

必须区分：

```text
sourceFrame
resolvedAtFrame
```

GPU 结果晚了 2～5 帧回来没有问题，但它只能 patch 原来的 `sourceFrame`。

如果对应 frame slot 已回收、run/device epoch 已变化：

```text
→ discard / orphan
```

绝不能写进“当前帧”。

---

## 1.6 UI 与采集完全解耦

UI：

```text
只读 Query API
```

采集：

```text
Renderer / GPU / Resource Core → Canonical Store
```

UI 的暂停只意味着：

```text
freeze selection / viewport
```

不是停止 profiler。

UI 自己绝不能在刷新时去：

```text
扫描所有 GPU resource
调用 renderer.memoryEvidence()
抓 FrameGraph dump
克隆整个 profiler history
```

这些都属于采集层或查询层。

---

## 1.7 大胆清理，不兼容旧架构

这次设计接受 breaking refactor。

原则是：

```text
新系统完成一条闭环
→ 切流
→ 删除旧 owner
```

而不是：

```text
新系统调用旧系统
旧系统兼容新系统
两边互相同步
最后谁都不敢删
```

---

# 2. 当前代码审计与问题结论

## 2.1 旧 Inspector 已经形成第二套状态系统

当前 `OEngine/src/addons/inspector/` 包含：

```text
Inspector.ts
InspectorShell.ts
InspectorViewModel.ts
InspectorLayoutModel.ts
LiveProfilerStore.ts
charts/
panels/
styles/
```

其中 Panel 又拆分为：

```text
OverviewPanel
TimelinePanel
FrameGraphPanel
GpuDrivenPanel
ResourcesPanel
DiagnosticsPanel
```

问题不在于 Panel 多，而在于旧 Inspector 已经拥有自己的：

```text
UI mode mapping
selected frame
follow state
range
own timeline map
own domain evidence history
own profiler start/stop semantics
```

这导致 Inspector 不再是纯 UI，而成为了第二套采集/历史系统。

**结论：不修。整套删除。**

---

## 2.2 `FrameProfiler` 责任过载

当前 `FrameProfiler` 同时承担：

```text
CPU timing
GPU timing
GPU counter scheduling
Metric registry
Frame snapshots
History
Graph cache evidence
Upload/readback evidence
Resource attachment
Capture patching
Notification
```

再加上 Inspector 的 Store，边界继续模糊。

它的部分机制是有价值的，但这个“大 owner”不应该迁入新架构。

**结论：拆解机制，删除 `FrameProfiler` 本体。**

---

## 2.3 `GpuFramePhase.ts` 的正则阶段分类应该退休

当前阶段分类依赖类似：

```text
/surfacev4\/native opaque/
/hierarchy/
/vsm\//
/temporal/
/lighting/
```

把原始 timestamp label 推断成：

```text
hardware-raster
material-resolve
lighting-and-ibl
shadow
...
```

但当前 EEngine 已经有明确的：

```ts
FrameProgramStage
```

包括：

```text
visibility
hzb
local-light-work
xe-gtao
vsm
surface-cache-gi
surface-cache-gi-gather
sssr
surface
physical-sky
authored-background
aerial
temporal-classification
fsr3
native-temporal
temporal-bypass
radiometry
bloom
debug-view
present
```

继续维护 regex classifier 会造成**两个语义系统**。

**结论：删除 `GpuFramePhase.ts`。Stage 直接来自 FrameProgram。**

---

## 2.4 当前 GPU timing 的底层机制值得保留，但上层组织应重做

当前 `GPUFrameTimingRing` 有几个优秀特性：

```text
固定容量
MAP_READ slot 不复用
Ring 饱和直接 drop
绝不等待 GPU
绝不为了采样动态膨胀 staging
```

这些是正确方向。

但是当前：

```text
frame span / stage span
```

通过额外空 Compute Pass 写 timestamp marker，会增加被测工作量。

而 `ShadeGPUCommandContext` 在 profiler 启用后还会通过 `Proxy` 拦截 Encoder / Pass 调用。

**结论：**

- bounded query/readback ring 思想迁移；
- timestamp query primitive 迁移；
- 旧 `GPUFrameTimingSession` 的 stage-marker 模型不直接继承；
- Off / 普通 Live 禁止全局 JS Proxy；
- GPU Scope 在真正创建 WebGPU Pass 时显式注册。

---

## 2.5 当前 GPU Counter ABI 信息丰富，但已经过于扁平

当前 `GpuFrameCounters.ts` 已经达到：

```text
Schema Version 30
848 bytes
```

里面同时包含：

```text
Geometry
Meshlet Queue
Visibility
Local Light
VSM
AO
SSR
Temporal
GI
历史 reserved holes
```

问题并不是 848 bytes 本身太大。

真正的问题是：

```text
一个 flat ABI
+ countersEnabled boolean
```

不能表达“我只想观测 Geometry Queue，而不想打开其它 Shader instrumentation”。

**结论：**

新系统对外改成：

```text
WorkEvidenceGroup
```

底层第一阶段仍允许使用一个 packed GPU packet，但它只是实现细节，不再是公共调试模型。

---

## 2.6 `VisibilityCounterPass` 是诊断 GPU 工作，不应常驻生产图

当前 `VisibilityCounterPass` 会全屏扫描 `VisibilityKey`，统计：

```text
shadedPixels
emptyVisibilityPixels
invalidVisibilityKeys
```

它是一个真实的 extra compute pass。

即使采样关闭后 execute 早退，Graph 本身仍被诊断逻辑污染。

**结论：**

此类 reducer 进入：

```text
Instrumented Graph Variant
```

而不是 Production Graph 常驻。

---

## 2.7 当前 FrameGraph 是正确的生产基础，不应重写成“Profiler Graph”

当前 FrameGraph 已经拥有：

```text
Pass dependency
resource versioning
stable topological execution
transient acquire/release
compiled resource slot
cached binding layout
execution order
```

这部分是生产架构，不是旧 profiler 包袱。

真正缺的是：

```text
Stable semantic pass identity
Stage ownership
Owner metadata
Diagnostic role
```

**结论：扩展 FrameGraph metadata seam，不重造第二个 Debug FrameGraph。**

---

## 2.8 一个 FrameGraph Pass 并不等于一个 GPU Pass

这是整个 Render Diagnostics 设计最重要的源码事实。

例如：

```text
Packed Visibility/MeshletWork bucket producer
```

一个 FrameGraph Pass 内部实际继续执行：

```text
Hierarchy root
Hierarchy traversal rounds
Virtual/standard meshlet candidate
Risk classification
Bucket finalize/scatter
Validation
Frame instance transform
Frame geometry/vertex work
Native raster partition
Native visibility render
```

Surface 同样如此：

```text
SurfaceV4/native opaque
```

内部还包括：

```text
NativeExecutionBins classify
NativeExecutionBins finalize
HDR/Aux initialization
Native winner shading [window N]
```

因此新系统不能只提供 FrameGraph Pass 时间表。

---

## 2.9 当前 ResourceAccounting 有价值，但查询方式需要重构

当前 `ResourceAccounting` 已能记录：

```text
kind
category
owner
bytes
label
live / retired
current / peak
```

这是很好的基础。

但 `snapshot()` 需要遍历 live resources 构造聚合；如果 UI 高频调用，会变成调试器自己制造 CPU 开销。

另外：

```text
Buffer.size
```

是精确 descriptor bytes；而 texture byte size 通常只是根据 extent/format 计算出的 footprint estimate，并不等于浏览器/驱动实际 VRAM。

**结论：将它升级成增量 `ResourceLedger`，并严格标记 exact / calculated / unavailable。**

---

## 2.10 当前 Residency / Streaming 已有大量高价值 Evidence

现有生产模块已经拥有丰富状态，例如：

### Virtual Geometry

```text
requestedPages
residentPages
stagedPages
pinnedPages
residentBytes
retiringBytes
internalSlack
allocationFailure
invalidGeneration
reloads
shortTermRerequests
thrashBytes
...
```

### Geometry Page Streaming

```text
readback slots
scheduler state
last poll/error
work status
publication cost
dirty/selected triangle evidence
main/shadow completeness
...
```

### Texture Residency

```text
resident
retiring
pending
quarantined
allocatedBytes
committedUploadBytes
physicalCopyBytes
virtual evidence
...
```

这些已经是 EEngine 自己最有价值的领域知识。

**结论：不要重算。把这些 owner 注册成 Domain Evidence Provider。**

---

# 3. 最终统一架构

最终结构：

```text
┌──────────────────────────────────────────────────────────────┐
│                         EEngine Core                         │
│                                                              │
│ FrameProgram / FrameGraph / GPU Owners / Resource Owners     │
│ Geometry / Surface / VSM / Temporal / Residency / Streaming  │
└───────────────────────┬──────────────────────────────────────┘
                        │ narrow observability seams
                        ▼
┌──────────────────────────────────────────────────────────────┐
│                    EEngine DevTools Runtime                  │
│                                                              │
│  FrameSession                                                │
│      │                                                       │
│      ├─ CPU Metrics / Events                                 │
│      ├─ RenderTraceRecorder                                  │
│      ├─ GpuScopeRecorder                                     │
│      ├─ WorkEvidenceRegistry                                 │
│      ├─ ResourceLedger Query                                 │
│      ├─ DomainEvidenceRegistry                               │
│      └─ Control / DebugView events                           │
│                                                              │
│                 ↓                                            │
│             Canonical Frame Store                            │
│                 ↑                                            │
│      async GPU patches / readbacks                           │
└───────────────┬─────────────────────────┬────────────────────┘
                │                         │
                ▼                         ▼
        Read-only Query API          Capture Session
                │                         │
                ▼                         ├─ JSON
           DevTools UI                    └─ Trace / Perfetto
```

只有这一套 Runtime 拥有帧历史。

---

# 4. 运行模式：只保留 Off / Live / Capture

## 4.1 Off

目标：尽可能等价于没有 DevTools。

必须：

```text
不创建 history ring
不创建 timestamp query set
不创建 profiler readback buffer
不启用 shader counters
不创建 diagnostic graph variant
不运行 diagnostic reducer
不使用 encoder Proxy
不运行 UI timer
```

允许：

- 生产系统自身必需的 ResourceLedger 生命周期记录；
- 极薄 `sink === null` 分支；
- Render Core 本来就存在的 stable metadata。

---

## 4.2 Live

目标：日常开发一直开着也可接受。

默认策略：

```text
CPU frame summary        every frame, ultra-light
GPU timing               sparse sample
Resource aggregate       low frequency
Domain evidence          low frequency / change-driven
GPU work counters        selected groups only
Full-screen reducers     off
UI refresh               independent from sampling
```

建议初始值（是调优起点，不是协议）：

```text
UI refresh               ~5 Hz
GPU timing               1 / 8 frames
resource aggregates      ~2 Hz
heavy domain snapshots   1 / 15～30 frames
```

后续通过 GTX 1650 Ti 等目标设备实测调整。

---

## 4.3 Capture

用户主动启动一个有界诊断窗口。

Capture 可以打开：

```text
all native GPU scopes
CPU FrameGraph encode timing
selected WorkEvidence groups
diagnostic reducers
optional GPU envelope markers
resource detail snapshot
streaming/residency detail
```

必须有：

```text
frame count / duration bound
warm-up phase
instrumentation metadata
ring saturation drop policy
finalization state
```

禁止：

```text
GPU ring 满 → 等待
MapAsync → 阻塞 render loop
capture 未完成 → 停止正常渲染
```

“Deep Capture”不是第四种 Mode，只是 CaptureProfile 的一组更重选项。

---

# 5. Canonical Frame Store

## 5.1 Frame Identity

```ts
interface FrameIdentity {
    runId: string;
    deviceEpoch: number;
    frameEpoch: number;
    frameIndex: number;
}
```

解释：

- `runId`：一次 DevTools / Renderer 运行会话；
- `deviceEpoch`：WebGPU device 生命周期；
- `frameEpoch`：场景/Renderer 发生会破坏帧可比性的硬切换时递增；
- `frameIndex`：该 epoch 内单调增长帧号。

---

## 5.2 FrameRecord

```ts
interface FrameRecord {
    identity: FrameIdentity;

    timestamps: {
        cpuStartMs: number;
        cpuEndMs: number | null;
    };

    frameMetrics: MetricSampleSet;
    events: readonly FrameEventRef[];

    render: RenderFrameTraceRef | null;
    resources: ResourceFrameSummaryRef | null;
    domains: DomainEvidenceSetRef | null;

    instrumentation: InstrumentationEvidence;

    completion: {
        cpu: boolean;
        gpuTiming: Availability;
        gpuEvidence: Availability;
    };
}
```

---

## 5.3 不要把所有内容直接嵌进一个巨大对象

为避免每帧 deep clone，建议实际内部使用：

```text
FrameRing
SpanArena
GpuScopeArena
EvidenceArena
EventArena
DomainSnapshotArena
```

Frame slot 只保存 slice reference。

slot 被 ring 回收时，对应 arena slice 一起回收/复用。

Query API 在 UI 请求时再生成只读 view。

---

## 5.4 O(1) 异步 patch

必须维护：

```text
Full FrameIdentity → slot + slotGeneration
```

GPU readback 回来：

```text
lookup
 ↓
validate run/device/frame epoch
 ↓
validate slot generation
 ↓
patch in place
 ↓
emit narrow update event
```

不能：

```text
frames.find(frameIndex)
```

也不能：

```text
Math.min(...map.keys())
sort all frames
```

---

# 6. Metric / Evidence 类型系统

## 6.1 Metric Descriptor

```ts
interface MetricDescriptor {
    id: string;
    label: string;
    group: string;

    unit:
        | "ms"
        | "bytes"
        | "count"
        | "percent"
        | "pixels"
        | "triangles"
        | "meshlets"
        | "clusters"
        | "nodes";

    measurement:
        | "measured"
        | "counted"
        | "derived"
        | "estimated";

    source: string;
    description: string;
}
```

Registry 不再维护一个巨大 `KNOWN_RUNTIME_METRIC_IDS` whitelist。

各 subsystem 在自己的 owner 附近注册 Descriptor，由 DevTools 启动时组装成 Catalog。

---

## 6.2 Availability

```ts
type Availability =
    | { kind: "available" }
    | { kind: "not-sampled" }
    | { kind: "not-applicable"; reason?: string }
    | { kind: "pending" }
    | { kind: "unsupported"; reason: string; blocker?: string }
    | { kind: "invalid"; reason: string }
    | { kind: "dropped"; reason: string }
    | { kind: "failed"; reason: string };
```

```ts
interface MetricSample {
    value: number | null;
    availability: Availability;
}
```

---

# 7. Render Diagnostics：四层模型

这是新系统最核心的部分。

```text
Level 1  Semantic Stage
Level 2  FrameGraph Pass
Level 3  Native GPU Scope
Level 4  Work Evidence
```

---

## 7.1 Level 1 — Semantic Stage

直接来自：

```ts
FrameProgramStage
```

例如：

```text
visibility
hzb
local-light-work
vsm
xe-gtao
surface-cache-gi
surface
sssr
physical-sky
aerial
native-temporal
radiometry
bloom
present
```

它回答：

> GPU 时间主要落在哪一个渲染系统？

Stage 默认不额外插 timestamp marker，而是聚合后代 Native Scope。

---

## 7.2 Level 2 — FrameGraph Pass

FrameGraph Pass 必须新增稳定 metadata。

不能再只靠：

```text
id: number
name: string
```

建议：

```ts
interface RenderGraphPassDescriptor {
    logicalId: string;
    label: string;

    stage: FrameProgramStage;
    owner: string;

    role:
        | "production"
        | "instrumentation"
        | "debug";

    topologyPassId: number;
}
```

`logicalId` 跨帧、跨 compiled graph 命名稳定；`label` 只是人类可读名称。

---

## 7.3 推荐 FrameGraph Scope API

当前大量 `graph.add(name, data, execute)` 应逐步迁移为：

```ts
const visibility = graph.scope({
    stage: "visibility",
    owner: "VisibilityFeature"
});

const pass = visibility.add(
    {
        id: "meshlet-producer",
        label: "Packed Visibility/MeshletWork bucket producer",
        role: "production"
    },
    job,
    execute
);
```

形成稳定身份：

```text
visibility / VisibilityFeature / meshlet-producer
```

这样 Stage 关系是显式的，不再需要 `GpuFramePhase` 猜测。

---

## 7.4 Static Render Topology

compiled graph 注册一次：

```ts
interface RenderTopology {
    topologyId: number;

    programKey: string;
    executionKey: string;

    stages: readonly FrameProgramStage[];
    passes: readonly RenderTopologyPass[];
    resources: readonly RenderTopologyResource[];

    executionOrder: readonly number[];
}
```

必须区分：

```text
programKey
```

和当前 Renderer 的：

```text
executionKey = program.key
             + appearance revision
             + geometry binding epoch
```

语义结构相同，不意味着 GPU owner/binding recipe 相同。

---

## 7.5 Topology 与 Frame 动态数据分离

错误：

```text
每帧保存完整 FrameGraph dump
```

正确：

```text
Topology #17
    static passes/resources/dependencies

Frame 1201 → topology #17
Frame 1202 → topology #17
Frame 1203 → topology #17
```

只有 topology 变化时新建记录。

---

# 8. Native GPU Scope

## 8.1 定义

Native GPU Scope 必须对应**真实 WebGPU Compute/Render Pass**。

```ts
interface NativeGpuScopeDescriptor {
    id: string;
    owner: string;

    type: "compute" | "render";

    role:
        | "production"
        | "instrumentation"
        | "debug";
}
```

动态实例：

```ts
interface GpuScopeSample {
    frame: FrameIdentity;
    parentPass: GraphPassKey;

    scopeId: string;
    instance: number;

    durationMs: number | null;
    availability: Availability;

    source: "gpu-timestamp";
}
```

---

## 8.2 Scope ID 与 Instance 分离

Hierarchy：

```text
scopeId  = visibility.hierarchy.round
instance = 0,1,2,...
```

Surface SCGI window：

```text
scopeId  = surface.native-shading
instance = window index
```

不要动态生成无限 descriptor ID。

---

## 8.3 真实 GPU 粒度必须被尊重

如果一个 WebGPU Compute Pass 内执行：

```text
setPipeline A + dispatch
setPipeline B + dispatch
setPipeline C + dispatch
```

标准 pass-boundary timestamp 只能得到：

```text
A + B + C = X ms
```

因此禁止显示虚构的：

```text
A = 0.2 ms
B = 0.7 ms
C = 0.1 ms
```

除非未来专门改变 instrumentation 方法并证明不会破坏可比性。

---

## 8.4 当前具体路径的正确建模

### HierarchicalWorkGenerator

真实不同 Compute Pass 可以独立计时：

```text
visibility.hierarchy.fused-leaf

或

visibility.hierarchy.root
visibility.hierarchy.round [N]
visibility.hierarchy.prepare-raster-dispatch
visibility.hierarchy.expand-raster-work
```

按实际启用路径记录。

### MeshletWorkCandidate

当前 standard path 的多个独立 Compute Pass 可以计时：

```text
visibility.meshlet.prepare
visibility.meshlet.compact
visibility.meshlet.prepare-risk
visibility.meshlet.risk
visibility.meshlet.bucket-finalize
visibility.meshlet.scatter
visibility.meshlet.prepare-validation
visibility.meshlet.validate
visibility.meshlet.publish
```

### NativeRasterWorkPartitions

当前：

```text
begin
count
prefix
scatter
```

四个 pipeline/dispatch 都在**一个 ComputePass** 内。

所以时间只能显示：

```text
visibility.raster.partition     0.XX ms
```

下面可列四个 sub-work，但无独立时间。

### NativeVisibilityPass

一个 RenderPass 内循环：

```text
raster class
  × 8 partitions
    → drawIndirect
```

只能得到整个：

```text
visibility.raster.native
```

GPU 时间。

per class 显示 draw/work evidence，不能伪造 per-class ms。

### NativeExecutionBins

compact path 当前是两个真实 Compute Pass：

```text
surface.bins.classify
surface.bins.finalize
```

可以独立 timestamp。

### SurfaceV4 native shading

每个 SCGI window 一个 Compute Pass；pass 内部多个 material route dispatch。

所以：

```text
surface.native-shading [window N]
```

可独立计时；route 级只显示 work evidence。

---

# 9. GPU Encode Context：去掉通用 Proxy

当前 `ShadeGPUCommandContext` 的资源事务、submit/fence 生命周期仍然有价值，没必要为了 DevTools 整体推倒。

需要删除的是 profiler 专用的通用 Encoder Proxy。

推荐接口：

```ts
interface GpuEncodeContext {
    readonly encoder: GPUCommandEncoder;
    readonly trace: GpuScopeWriter | null;
}
```

或直接给 `ShadeGPUCommandContext` 新增显式方法：

```ts
command.beginComputeScope(meta, descriptor)
command.beginRenderScope(meta, descriptor)
```

内部：

```text
trace == null
    → raw beginComputePass / beginRenderPass

trace active
    → query allocation
    → attach timestampWrites
    → register scope
```

只有一个极薄分支。

---

# 10. GPU Timing 聚合与 Coverage

## 10.1 Graph Pass 时间不是总能完整测量

一个 FrameGraph Pass 内可能同时包含：

```text
compute pass
render pass
copyBuffer
copyTexture
clearBuffer
```

timestamp 能覆盖 Compute / Render Pass，不一定能独立覆盖 copy/clear。

因此：

```ts
type GpuCoverage = "complete" | "partial" | "none";
```

Graph Pass 样本：

```ts
interface GraphPassFrameSample {
    pass: GraphPassKey;

    cpuEncodeMs: number | null;

    measuredGpuMs: number | null;
    gpuCoverage: GpuCoverage;

    nativeScopes: readonly GpuScopeKey[];

    commands: {
        computePasses: number;
        renderPasses: number;
        dispatches: number;
        draws: number;
        copies: number;
        clears: number;
    };
}
```

UI 必须写：

```text
Measured GPU scope sum
Coverage: Partial
```

而不能把 child sum 冒充“完整 Pass 时间”。

---

## 10.2 Stage 默认通过 children 聚合

Stage 不再常驻额外 marker pass。

```text
Native GPU Scope
      ↓ sum
FrameGraph Pass
      ↓ sum
Semantic Stage
```

只有 Capture 显式请求完整 envelope 时，才允许额外 boundary marker。

这种 Capture 必须报告 marker 自身数量和污染。

---

## 10.3 Command Span

可选记录：

```text
GPU command envelope
```

然后派生：

```text
Unattributed Envelope
= command span - measured native scope sum
```

但只能称：

```text
Unattributed GPU Time
```

不能自动命名为：

```text
Bandwidth Cost
Driver Cost
Bubble Cost
```

因为证据不足。

---

# 11. Work Evidence：EEngine 真正区别于通用 Profiler 的核心

Tracy/Perfetto 能很好地告诉我们：

```text
哪个 Zone 花了多少时间
```

EEngine 自己还能回答：

```text
为什么产生了这么多工作
```

因此 Work Evidence 是新工具的一等公民。

---

## 11.1 Evidence Descriptor

```ts
interface WorkEvidenceDescriptor {
    id: string;

    stage: FrameProgramStage;
    owner: string;

    unit:
        | "count"
        | "bytes"
        | "pixels"
        | "triangles"
        | "meshlets"
        | "clusters"
        | "nodes";

    semantic:
        | "input"
        | "accepted"
        | "rejected"
        | "produced"
        | "consumed"
        | "capacity"
        | "overflow"
        | "error"
        | "state";

    source:
        | "existing-gpu-state"
        | "instrumented-counter"
        | "diagnostic-reducer";

    cost:
        | "copy-existing-state"
        | "shader-atomic"
        | "extra-gpu-pass";
}
```

---

## 11.2 三类采集成本必须区分

### Existing GPU State

生产本来就有：

```text
queue header
indirect args
state header
```

只需要 bounded GPU copy/readback。

这是优先级最高、最适合 Live 的证据。

### Instrumented Counter

需要在生产 shader 中：

```wgsl
atomicAdd(...)
```

会改变真实 shader 成本。

因此 Capture 必须标记：

```text
instrumented-production
```

### Diagnostic Reducer

例如额外全屏 compute reducer。

必须标：

```text
extra-gpu-pass
```

并默认只在 Capture instrumented graph 中存在。

---

# 12. Work Evidence Group 设计

新系统禁止 UI 按 counter index 硬编码。

用户/DevTools 请求的是 group。

```ts
type WorkEvidenceGroup =
    | "geometry.selection"
    | "geometry.meshlet-queue"
    | "geometry.raster"
    | "visibility.outcome"
    | "lighting.local"
    | "shadow.vsm"
    | "surface.execution"
    | "reflection.sssr"
    | "ao.temporal"
    | "temporal.reconstruction"
    | "streaming.geometry"
    | "streaming.texture";
```

以后 SCGI/long-range GI 可以继续扩展，不修改核心。

---

# 13. Geometry Selection Contract

基于当前已有 GPU producers，核心字段：

```text
nodesTested
clustersAccepted
meshletsSelected
meshletWorksProduced
```

对应当前已经存在的：

```text
geometryNodesTested
geometryClustersAccepted
geometryMeshletsSelected
geometryMeshletWorksProduced
```

旧的：

```text
candidateClusters
selectedClusters
```

由于跨历史 implementation 语义存在变化，不进入新公共 ABI。

原则：

> 一个 Evidence ID 只有一个严格语义。

派生指标：

```text
Cluster Acceptance Ratio
= clustersAccepted / nodesTested

Meshlets / Cluster
= meshletsSelected / clustersAccepted

Work Production Ratio
= meshletWorksProduced / meshletsSelected
```

这些是 derived，不是直接 GPU 测量。

---

# 14. Meshlet Queue Contract

字段：

```text
attempted
written
consumed
overflow
invalid
capacity
```

当前已有对应 producer：

```text
meshletQueueAttempted
meshletQueueWritten
meshletQueueConsumed
meshletQueueOverflow
meshletQueueInvalid
```

capacity 直接来自 Prepared Work。

派生：

```text
Queue Utilization
= written / capacity
```

例如：

```text
72,340 / 80,000 = 90.4%
```

`overflow > 0` 不是普通性能提示，而是高优先级 correctness warning。

Producer/Consumer Gap：

```text
written - consumed
```

只有 Queue Contract 声明：

```text
expectedConsumption = all
```

时才可以判异常。

---

# 15. Raster Contract

字段：

```text
rasterTriangles
paddedVertices
bucketNonEmpty
bucketDraws
indirectInstances
```

复用当前已有 producer：

```text
geometryRasterTriangles
geometryPaddedVertices
meshletBucketNonEmpty
meshletBucketDraws
meshletIndirectInstances
meshletRasterTriangles
```

派生：

```text
Padding Ratio
= paddedVertices
  / (rasterTriangles * 3 + paddedVertices)
```

可用来判断 bucket organization 是否出现明显浪费。

---

# 16. Visibility Outcome Contract

字段：

```text
validPixels
emptyPixels
invalidKeys
```

新 ABI 需要明确区分：

```text
visibility.validPixels
surface.shadedPixels
```

不要再因为历史兼容把两个近似概念混成同一个意义。

派生：

```text
Empty Ratio
= emptyPixels / (width * height)
```

`invalidKeys > 0`：

```text
semantic = error
confidence = exact
```

---

# 17. VSM Work Contract

当前已有非常适合直接迁移的：

```text
vsmDirtyPagesDirty
vsmDirtyPagesSelected
vsmDirtyPagesInvalidated
vsmDirtyPagesPending
```

新名称建议：

```text
shadow.vsm.dirtyPages
shadow.vsm.selectedPages
shadow.vsm.invalidatedPages
shadow.vsm.pendingPages
```

并结合真实 Stage GPU 时间：

```text
VSM GPU       2.4 ms
Dirty         183
Selected      128
Pending        55
Invalidated    37
```

这比单看 `VSM = 2.4 ms` 更有诊断价值。

后续可以增加：

```text
receiver demand
allocation admitted/rejected
atlas raster work
filter mode/profile
clip level distribution
page reuse
```

但只有实际 producer 存在时才注册。

---

# 18. Local Light Contract

当前已有 LocalLight work header 的 sampled copy：

```text
localLightAdmitted
localLightGlobalCount
localLightClusters
localLightIndexCapacity
localLightIndicesWritten
localLightRegionTasks
localLightTaskBudget
...
```

这些必须明确写：

```text
source = existing GPU header copy
```

它们不是：

```text
BRDF evaluation count
```

新 UI 不允许错误重命名。

---

# 19. SSR / AO / Temporal Contract

现有 counters 中已有：

### SSR

```text
tracePixels
hitPixels
traceSteps
maxTraceSteps
roughnessRejectedPixels
distanceRejectedPixels
validationRejectedPixels
```

可派生：

```text
Hit Ratio
Average Trace Steps
Validation Reject Ratio
```

### AO

```text
evaluatedPixels
historyAcceptedPixels
historyRejectedPixels
```

### Temporal

```text
reactivePixels
disoccludedPixels
historyRejectedPixels
```

这些全部通过同一个 WorkEvidenceRegistry 注册，不单独建立 SSR Profiler / AO Profiler / Temporal Profiler。

---

# 20. Diagnostic Graph Variant

生产 Graph 与诊断 Graph 必须明确分离。

## 20.1 Production Graph

只包含真正渲染需要的：

```text
Visibility
HZB
Lighting
VSM
Surface
Temporal
Post
...
```

## 20.2 Instrumented Graph

Capture 需要 extra reducer 时才包含：

```text
Visibility outcome reducer
VSM diagnostic reducer
selected diagnostic buffers/pass
```

Graph cache key 增加：

```text
instrumentation profile / variant id
```

Capture 开始：

```text
prepare instrumented graph
→ warm-up
→ measured frames
```

Capture 结束：

```text
return production graph
```

---

## 20.3 Timestamp-only Capture 不改变 Graph topology

只需要在真实 Compute/Render Pass 上加入：

```text
timestampWrites
```

不应因此重新 lower 一套 graph。

只有新增 producer/consumer/diagnostic resource 的采集才使用 instrumented variant。

---

# 21. CPU FrameGraph Encode Timing

当前旧实现测量的是：

```text
pass.execute()
```

在 CPU 上完成 command encoding 的时间。

所以新名称统一叫：

```text
CPU Encode Time
```

而不是模糊的：

```text
Pass CPU Time
```

结构：

```ts
interface GraphPassCpuSample {
    pass: GraphPassKey;
    encodeMs: number;
    source: "cpu-clock";
}
```

默认 Live 不开 per-pass CPU encode timing。

Capture 显式开启。

---

# 22. FrameGraph Cache Diagnostics

当前 `CompiledFrameGraphCache` 本身保持生产 owner，不迁进 DevTools。

只暴露 neutral telemetry：

```text
hit
miss
evict
compile
execute
```

每帧记录：

```text
topologyId
executionKeyHash
cacheHit?
compiledThisFrame?
evictionCount
```

UI 展示：

```text
FrameGraph
Topology #17
Reuse       YES
Cache Hit   YES
Compile     0
```

默认不铺完整 JSON key。


# 23. Resource / Memory / Residency：统一资源诊断

资源诊断不能只做一个：

```text
GPU Memory = XXX MB
```

浏览器环境下通常拿不到可信的驱动实际 VRAM 占用，因此新系统必须把不同语义分开。

---

## 23.1 `ResourceAccounting` → `ResourceLedger`

建议将当前 `OEngine/src/debug/profiling/ResourceAccounting.ts` 重构、迁移为生产中立的：

```text
OEngine/src/gpu/telemetry/ResourceLedger.ts
```

它不是第二套 Profiler，而是 GPU 资源生命周期账本。

核心记录：

```ts
interface ResourceRecord {
    id: number;

    kind:
        | "buffer"
        | "texture"
        | "sampler"
        | "bind-group"
        | "pipeline";

    category:
        | "resident"
        | "transient"
        | "history"
        | "atlas"
        | "work-cache"
        | "upload"
        | "readback"
        | "instrumentation";

    owner: string;
    label: string | null;

    size: {
        value: number | null;
        semantics:
            | "exact-descriptor-bytes"
            | "calculated-texture-footprint"
            | "logical-payload-bytes"
            | "unavailable";
    };

    state:
        | "live"
        | "retiring"
        | "destroyed";

    createdEpoch: number;
    retiredEpoch: number | null;
}
```

---

## 23.2 增量维护聚合，不在 UI 刷新时全表扫描

Ledger 在 create/retire/destroy 时直接更新：

```text
byKind
byCategory
byOwner
liveBytes
retiringBytes
liveCount
peakBytes
peakCount
```

Live Overview 读取这些 O(1) aggregate。

完整 resource enumeration：

```text
只在 Resources 面板打开 / filter 改变 / Capture detail 请求时生成
```

不要每 200ms 扫一遍全部 GPU 资源。

---

## 23.3 内存语义必须严格区分

推荐展示：

```text
Exact Buffer Descriptor Bytes
Calculated Texture Footprint
Allocator Reserved Capacity
Allocator Live Payload
Retiring / Fence-Pending Bytes
Pool Reclaimable Bytes
Logical Resident Payload
Internal Slack
Estimated Fragmentation
Driver / OS Actual VRAM: Unavailable
```

禁止把：

```text
Calculated Texture Footprint
```

命名为：

```text
Actual VRAM
```

---

## 23.4 Transient 与 lifetime

FrameGraph transient 资源应能关联：

```text
producer pass
last consumer pass
lifetime interval
physical allocation/pool class
```

静态 topology 中保存：

```text
logical transient count
peak simultaneous transient count
resource descriptor
```

Resources 面板后续可以回答：

> 是 logical transient 多，还是物理 pool 真膨胀？

而不是简单数资源对象。

---

# 24. Domain Evidence Registry

已有 Geometry/VT/Streaming/VSM 等 subsystem 不应被 DevTools 重新实现。

定义：

```ts
interface DomainEvidenceProvider<T> {
    readonly id: string;
    readonly cost: "cheap" | "moderate" | "heavy";

    snapshot(): T;
}
```

核心注册：

```text
geometry.virtual-residency
geometry.streaming
texture.residency
vsm.residency
framegraph.resources
allocator.main
allocator.staging
```

Live 根据 sampling policy 调用。

UI 永远不直接调用 owner 的 `evidence()`。

---

# 25. Virtual Geometry / Geometry Streaming 诊断

当前已有 evidence 应直接成为新 Resources / Streaming 视图的事实源。

建议标准化成：

```text
Virtual Geometry
  Offered Product Revision
  Admitted Revision
  Active Revision
  Failed Revision

  Requested Pages
  Resident Pages
  Staged Pages
  Pinned Pages

  Resident Bytes
  Retiring Bytes
  Internal Slack

  Uploads
  Evictions
  Reloads
  Short-term Re-requests
  Thrash Bytes

  Allocation Failure
  Invalid Generation
```

Geometry Streaming：

```text
Demand Readback Ring
Shadow Demand Readback Ring
Scheduler Backlog
Pending Geometry
Staged Geometry
Blocked Uploads
Main Frame Complete
Shadow Frame Complete
VSM Limited
Last Error
Publication Cost
```

这组信息应该和 Render Timeline 通过同一 FrameIdentity 关联。

例如：

```text
Frame 512
GPU 24 ms
Geometry Streaming pending ↑
Meshlet queue fill ↑
VG nonresident demand ↑
```

这样才能判断近景性能变化到底是：

```text
渲染算法
还是 residency / streaming 状态变化
```

---

# 26. Texture Residency 诊断

统一显示：

```text
Resident Textures
Retiring Textures
Pending Textures
Quarantined Textures
Allocated Bytes
Committed Upload Bytes
Physical Copy Bytes
Upload Copy Operations
Virtual Texture Evidence
```

这里要明确区分：

```text
Allocated GPU texture footprint
```

和：

```text
encoded source asset bytes
```

不能混在一个 `Texture Memory` 数字里。

---

# 27. Controls：从“调参数面板”升级为类型安全控制契约

旧 Inspector/Tweakpane 的主要问题不是控件外观，而是参数修改与真正 Renderer ownership 没有形成严格契约。

新系统定义：

```ts
interface ControlDescriptor<T> {
    id: string;
    label: string;
    group: string;

    type:
        | "boolean"
        | "number"
        | "enum"
        | "readonly";

    range?: {
        min: number;
        max: number;
        step?: number;
    };

    options?: readonly T[];

    get(): T;
    set?: (value: T) => void;

    apply:
        | "next-frame"
        | "history-reset"
        | "graph-rebuild"
        | "renderer-recreate";

    comparability:
        | "preserved"
        | "changed-render-path"
        | "changed-resolution"
        | "changed-scene-state";

    availability(): Availability;
}
```

---

## 27.1 UI 不允许直接 mutate Renderer 字段

例如 AO 应通过真正 setter：

```text
setAmbientOcclusionSettings
```

SSR：

```text
setScreenSpaceReflectionsSettings
```

VSM：

```text
setVsmSettings
```

由 owner 自己负责：

```text
validation
history reset
graph invalidation
resource replacement
```

DevTools 不重复这些业务逻辑。

---

## 27.2 每次 Control Change 都是 Frame Event

```ts
interface ControlChangeEvent {
    controlId: string;
    oldValue: unknown;
    newValue: unknown;
    apply: ControlDescriptor<unknown>["apply"];
}
```

写入 Canonical Frame Store。

Timeline 可以标记：

```text
AO quality medium → high
VSM filter disk4 → pcf
RenderScale 1.0 → 0.75
```

这样性能变化不会脱离上下文。

---

# 28. Debug View Registry

当前 `RenderDebugView.ts` 已经有一个非常正确的思想：

```text
supported
unsupported + reason
disabled + reason
```

这一机制应该迁移成统一 registry。

```ts
interface DebugViewDescriptor {
    id: string;
    label: string;
    group: string;

    availability(): Availability;

    renderPathImpact:
        | "none"
        | "altered-output"
        | "altered-render-path";
}
```

当前已有的：

```text
VisibilityKey
MeshletId
Depth
MaterialId
BaseColor
ShadingNormal
Roughness
Metallic
Occlusion
AmbientOcclusion
AO intermediates
SSR hit/resolve/history
Emissive
Velocity
HistoryValidity
Reactive
IndirectDiffuse
IndirectSpecular
LinearHdr
```

可继续使用现有真实生产/diagnostic producer。

没有 producer 的：

```text
HZB mip
LOD level
rejection reason
raster classification
```

继续显示：

```text
Unsupported — reason
```

绝不为了填满菜单伪造。

---

## 28.1 Debug View 与性能对比

Debug View 很可能改变 FrameProgram / FrameGraph。

因此此类帧自动标记：

```text
comparability = altered-render-path
```

Compare 默认警告：

```text
Debug-view frame is not directly comparable to production frame.
```

---

# 29. Capture System

Capture 不再是旧 `PerformanceCaptureV1` 的延续。

它是 Canonical Frame Store 的一个**有界会话视图**。

---

## 29.1 CaptureProfile

```ts
interface CaptureProfile {
    frames?: number;
    durationMs?: number;

    gpuScopes: "major" | "all";
    cpuGraphPassEncode: boolean;

    workEvidence: readonly WorkEvidenceGroup[];
    diagnosticReducers: readonly string[];

    resourceDetail: "summary" | "full";
    domainDetail: "summary" | "full";

    gpuEnvelopeMarkers: boolean;
}
```

---

## 29.2 Capture 生命周期

```text
Requested
   ↓
Prepare instrumented resources/graph if needed
   ↓
Warm-up
   ↓
Recording
   ↓
Stop boundary
   ↓
Wait asynchronously for already-submitted GPU readbacks
   ↓
Finalized / Partial
```

“等待异步 GPU readback”不等于阻塞 renderer。

Renderer 正常继续运行。

---

## 29.3 Capture Metadata

必须包含：

```text
captureSchemaVersion
engineCommit
buildMode
browser / user agent
GPU adapter identity if exposed
device features
device limits
deviceEpoch
output resolution
internal resolution / render scale
FrameProgram topology IDs
control fingerprint
debug view
scene revision
material publication revision
geometry binding epoch
instrumentation profile
warm-up frames
sample completeness
```

还要记录：

```text
production
instrumented-production
diagnostic
```

测量上下文。

---

# 30. Capture Compare

Compare 必须按稳定 ID 对齐：

```text
Metric ID
Stage ID
Pass logicalId
GpuScope ID
WorkEvidence ID
```

绝不按显示名称字符串模糊匹配。

统计至少提供：

```text
count
mean
P50
P95
P99
min
max
absolute delta
relative delta
```

---

## 30.1 Comparability Key

设计：

```ts
interface ComparabilityKey {
    outputExtent: string;
    internalExtent: string;
    topologyClass: string;
    sceneRevision: string;
    controlFingerprint: string;
    instrumentationClass: string;
}
```

不完全相同仍允许 Compare，但要给 warning。

例如：

```text
⚠ Render scale differs
⚠ Debug view altered render path
⚠ Instrumentation profile differs
```

---

# 31. Export

## 31.1 EEngine Capture JSON

这是权威格式。

包含：

```text
Catalogs
Topologies
Frames
GPU scopes
Work evidence
Resource/domain snapshots
Control events
Instrumentation evidence
Metadata
```

---

## 31.2 Trace / Perfetto Export

可参考 Tracy/Perfetto 的时间线思想，提供额外导出：

```text
Chrome Trace Event / Perfetto-compatible track events
```

目的：

```text
利用成熟外部 trace viewer
```

不是把 Perfetto 数据结构作为 EEngine 内部主存储。

CPU 和 GPU 必须使用不同 track/clock domain；如果没有经过可靠 clock correlation，就不要把两者画成假装绝对同步的同一横轴事件。

---

# 32. Timeline 设计原则

Timeline 是 DevTools UI 的核心，但数据模型必须先正确。

建议 lane：

```text
Frame
CPU Main
FrameGraph CPU Encode
GPU Stage
GPU Native Scope
Streaming / Residency Events
Control / Debug Events
```

### CPU/GPU clock domain

CPU：

```text
performance.now()
```

GPU：

```text
timestamp-query ticks / duration
```

默认只保证：

```text
同一个 domain 内时间关系正确
```

如果未来有可靠 calibration 再增加跨 domain 对齐。

---

# 33. 最终 UI 信息架构

只保留六个一级区域：

```text
1. Overview
2. Timeline
3. Render
4. Resources
5. Controls
6. Capture / Compare
```

不要再做独立：

```text
FrameGraph Panel
GPU-Driven Panel
Diagnostics Panel
```

造成概念碎片。

这些内容全部收进相关上下文。

---

## 33.1 Overview

默认只展示高信噪比信息：

```text
FPS
CPU Frame P50/P95
GPU Frame P50/P95
Internal / Output Resolution
Dominant GPU Stage
Graph Topology / Cache state
Resource live / retiring
VG / Texture residency health
Queue pressure
Capture state
Top observations
```

不展示几十个未经解释的 counters。

---

## 33.2 Timeline

用于：

```text
选帧
选范围
观察 spike
关联 CPU/GPU/streaming/control event
```

长 timeline 用 Canvas2D，而不是几千个 DOM 节点。

---

## 33.3 Render

统一承载：

```text
Stage
  ↓
FrameGraph Pass
  ↓
Native GPU Scope
  ↓
Work Evidence
```

例如：

```text
Visibility                     5.8 ms
  Packed Visibility            5.1 ms [partial coverage]
    hierarchy.root             0.4 ms
    hierarchy.round            0.9 ms
    meshlet generation         1.0 ms
    raster partition           0.6 ms
    native raster              2.2 ms

  Work
    Nodes Tested               401 K
    Clusters Accepted           68 K
    Meshlets Selected          141 K
    Queue                      141K / 160K  88%
    Raster Triangles           4.7 M
    Padding                    4.1%
```

FrameGraph resource dependency 可以作为 Pass detail 的一个 tab/section，而不是一级 Panel。

---

## 33.4 Resources

顶部聚合：

```text
Resident
Transient
History
Atlas
Retiring
Upload / Readback
```

下面切换：

```text
GPU Resources
Virtual Geometry
Geometry Streaming
Texture Residency
FrameGraph Transients
```

---

## 33.5 Controls

分组：

```text
Resolution
Visibility / Geometry
AO
VSM
SSR
Temporal
Environment
Post
Debug Views
```

每个修改显示 apply semantics。

例如：

```text
AO Quality: High
Applies: Graph rebuild + AO history reset
```

---

## 33.6 Capture / Compare

提供：

```text
Capture Profile
Warm-up
Start/Stop
Completeness
Dropped samples
Instrumentation cost
Export
Load Capture
Compare A/B
```

---

# 34. UI 技术选型

## 34.1 DOM + Canvas2D

建议：

```text
DOM       → layout / form / table / tree / control
Canvas2D  → timeline / dense charts
```

禁止使用 WebGPU/WebGL 绘制 DevTools 主 UI。

原因：

> Profiler UI 自己提交 GPU 工作会污染正在分析的 GPU 时间线。

---

## 34.2 不迁移 Dear ImGui 本体

参考 Dear ImGui 的：

```text
dense information layout
immediate interaction
window/panel organization
low ceremony
```

但浏览器版本直接使用 Web UI 技术。

不为了“像 ImGui”引入 WASM/Canvas 全套 UI 框架。

---

## 34.3 不继续依赖 Tweakpane

新 Controls 有自己的 typed registry 后，Tweakpane 不应作为核心依赖。

在旧 Inspector 删除后做一次 import audit：

```text
如果没有其他独立示例真正需要
→ 删除 tweakpane / @tweakpane/core dependency
```

---

# 35. DevTools 自身性能与 Instrumentation Evidence

新工具必须能够回答：

> 我打开 Profiler 后，它自己增加了多少成本？

每个 Capture / sampled frame 记录：

```ts
interface InstrumentationEvidence {
    mode: "off" | "live" | "capture";

    timestampQueries: number;
    timestampMarkerPasses: number;
    timestampResolveCommands: number;
    timestampCopyCommands: number;

    diagnosticPasses: number;
    diagnosticReducerPixels: number;

    enabledCounterGroups: readonly WorkEvidenceGroup[];
    shaderAtomicGroups: readonly WorkEvidenceGroup[];

    readbackBytes: number;
    readbackDropped: number;
    readbackFailed: number;

    cpuInstrumentationMs: number | null;
    uiUpdateMs: number | null;
}
```

---

## 35.1 不以绝对数字承诺“零开销”

建议目标：

```text
Off: functional zero GPU overhead
Live: target average CPU overhead < ~1%
Live: target average GPU overhead < ~0.5%
```

但这些是验收调优目标，不是未经实测就写死的宣传结论。

Capture 可以更重，但必须报告自身 instrumentation。

---

# 36. 自动诊断 Observation：只做证据驱动规则

第一版不做复杂 AI 自动性能诊断。

采用 deterministic observation。

```ts
interface RenderObservation {
    severity: "info" | "warning" | "critical";

    scope:
        | "frame"
        | "stage"
        | "pass"
        | "gpu-scope"
        | "queue"
        | "resource"
        | "streaming";

    confidence:
        | "exact"
        | "derived"
        | "correlated";

    evidence: readonly string[];
    message: string;
}
```

---

## 36.1 可以确定的规则

### Queue overflow

```text
overflow > 0
```

→ `critical / exact`

### Invalid VisibilityKey

```text
invalidKeys > 0
```

→ `critical / exact`

### Queue high pressure

例如：

```text
written / capacity > configured threshold
```

→ `warning / derived`

### VSM backlog

```text
pendingPages 持续增加
```

→ `warning / derived`

### Timing incomplete

```text
GPU coverage = partial
```

→ 信息提示，不假装完整。

---

## 36.2 只能称为 correlation 的规则

例如：

```text
selectedMeshlets ↑
visibilityGpuMs ↑
```

只能说：

> Visibility time rises with selected meshlet work in this range.

不能直接说：

> Meshlet count is the proven bottleneck.

---

# 37. 建议源码结构

```text
OEngine/src/
│
├─ devtools/
│  ├─ EEngineDevTools.ts
│  │
│  ├─ core/
│  │  ├─ DevToolsRuntime.ts
│  │  ├─ DevToolsPort.ts
│  │  ├─ FrameIdentity.ts
│  │  ├─ FrameStore.ts
│  │  ├─ MetricCatalog.ts
│  │  ├─ SamplingPolicy.ts
│  │  ├─ UpdateBus.ts
│  │  └─ InstrumentationEvidence.ts
│  │
│  ├─ render/
│  │  ├─ RenderTopology.ts
│  │  ├─ RenderTopologyRegistry.ts
│  │  ├─ RenderTrace.ts
│  │  ├─ RenderTraceRecorder.ts
│  │  ├─ GpuScope.ts
│  │  ├─ GpuScopeRecorder.ts
│  │  ├─ WorkEvidence.ts
│  │  ├─ WorkEvidenceRegistry.ts
│  │  └─ RenderObservation.ts
│  │
│  ├─ resources/
│  │  ├─ ResourceQuery.ts
│  │  ├─ DomainEvidenceRegistry.ts
│  │  └─ ResourceFrameSummary.ts
│  │
│  ├─ controls/
│  │  ├─ ControlRegistry.ts
│  │  ├─ ControlTransaction.ts
│  │  └─ DebugViewRegistry.ts
│  │
│  ├─ capture/
│  │  ├─ CaptureSession.ts
│  │  ├─ CaptureProfile.ts
│  │  ├─ CaptureDocument.ts
│  │  ├─ CaptureCompare.ts
│  │  ├─ JsonExporter.ts
│  │  └─ TraceExporter.ts
│  │
│  └─ ui/
│     ├─ DevToolsApp.ts
│     ├─ state/
│     ├─ timeline/
│     └─ panels/
│        ├─ OverviewPanel.ts
│        ├─ TimelinePanel.ts
│        ├─ RenderPanel.ts
│        ├─ ResourcesPanel.ts
│        ├─ ControlsPanel.ts
│        └─ CapturePanel.ts
│
└─ gpu/
   └─ telemetry/
      ├─ ResourceLedger.ts
      ├─ GpuAsyncReadbackRing.ts
      ├─ GpuTimestampPool.ts
      └─ GpuEvidencePacket.ts
```

注意：

```text
gpu/telemetry
```

只是低层 primitive，并不是第二套 Profiler。

唯一用户级工具仍然是：

```text
EEngineDevTools
```

---

# 38. Public API

第一版保持极小：

```ts
const devtools = EEngineDevTools.attach(renderer, {
    container,
    mode: "live",
    historyFrames: 600
});
```

控制：

```ts
devtools.setMode("off");
devtools.setMode("live");
```

Capture：

```ts
const capture = devtools.beginCapture({
    frames: 240,
    gpuScopes: "all",
    cpuGraphPassEncode: true,
    workEvidence: [
        "geometry.selection",
        "geometry.meshlet-queue",
        "geometry.raster",
        "visibility.outcome",
        "shadow.vsm"
    ],
    resourceDetail: "summary",
    domainDetail: "full",
    diagnosticReducers: ["visibility.outcome"],
    gpuEnvelopeMarkers: false
});
```

UI 与 API 共用同一个 runtime。

禁止同一 Renderer 同时 attach 两个 active DevTools runtime。

---

# 39. Renderer / GraphicsContext 集成方式

## 39.1 `GraphicsContext.profiler` 删除

当前 GraphicsContext 直接拥有 `FrameProfiler`，会让低层 GPU 系统反向依赖一个庞大 profiler owner。

新设计：

```text
GraphicsContext
  ├─ GPU resources
  ├─ allocators
  ├─ ResourceLedger
  └─ optional narrow telemetry sink
```

DevTools Runtime 由 Renderer/composition root 统一拥有。

---

## 39.2 `Renderer.profiler` / `_profiler` 删除

Renderer 暴露：

```text
DevTools attach point / Observability Port
```

而不是暴露另一个 FrameProfiler 对象。

---

## 39.3 Frame 生命周期

概念流程：

```text
RendererCore.render()
    ↓
DevToolsRuntime.beginFrame(identity) → FrameWriter | null
    ↓
prepare / encode
    ↓
FrameGraph receives trace context
    ↓
GPU scopes / events / resource/domain samples
    ↓
submit
    ↓
DevToolsRuntime.endFrame()
    ↓
async GPU patch later
```

Off：

```text
beginFrame() → null
```

后续分支立即消失。

---

# 40. GPU Counter ABI 重构策略

不要第一步就为了“新架构漂亮”重写全部 WGSL counter layout。

推荐分两层完成：

## 第一阶段

底层仍可维护一个：

```text
GpuEvidencePacket
```

复用现有 verified field offsets / shader producers。

但是：

- 文件和类型不再暴露旧 `GpuFrameCounters` 公共 profiler 语义；
- WorkEvidenceRegistry 负责 descriptor 映射；
- enable mask 按 Evidence Group 决定 shader instrumentation；
- 未启用字段返回 `not-sampled`，不是 0。

## 第二阶段

当 group contract 稳定后，再考虑：

```text
packet compact
split packets
producer-local buffers
```

优先优化 GPU instrumentation，而不是先优化 848B readback。

---

# 41. Sampling Policy

SamplingPolicy 是一个核心组件，不允许每个 subsystem 自己随意 `% N`。

```ts
interface SamplingPolicy {
    gpuTiming(frame: FrameIdentity): boolean;
    workEvidence(group: WorkEvidenceGroup, frame: FrameIdentity): boolean;
    resourceSummary(frame: FrameIdentity): boolean;
    domainEvidence(id: string, frame: FrameIdentity): boolean;
}
```

Live：稀疏、可自适应。

Capture：由 CaptureProfile 强制。

Sampling decision 必须记录在 FrameRecord，所以 UI 能区分：

```text
not-sampled
```

和：

```text
0
```

---

# 42. Async Readback Ring

当前 `GpuReadbackRing` 的思想迁移为通用：

```text
GpuAsyncReadbackRing
```

要求：

```text
fixed capacity
slot generation
full FrameIdentity ticket
no blocking
no emergency allocation
saturation → dropped
map failure → failed
abort → cancel
```

Ticket：

```ts
interface ReadbackTicket {
    slot: number;
    slotGeneration: number;
    sourceFrame: FrameIdentity;
    kind: string;
    bytes: number;
}
```

---

# 43. GPU Timestamp Pool

迁移当前 GPUTimer / GPUFrameTimingRing 中真正有用的 primitive：

```text
query set growth policy
resolve buffer
readback staging
bounded slots
result duration conversion
```

删除：

```text
old profiler mode mapping
old phase classifier
mandatory stage marker strategy
old FrameProfiler callbacks
```

Native Scope 直接拿 query pair。

---

# 44. Production / Instrumented / Diagnostic 三种测量上下文

每条性能数据必须知道自己处在哪种上下文：

```ts
type MeasurementContext =
    | "production"
    | "instrumented-production"
    | "diagnostic";
```

### production

没有会改变 GPU workload 的 counter/reducer。

### instrumented-production

生产 path 不变，但 shader 增加了 counter atomic / timestamp 等 instrumentation。

### diagnostic

Graph 或 shader 已增加专用诊断工作。

Compare 默认只直接比较相同上下文。

---

# 45. 旧代码清理与迁移矩阵

这是本次重构最关键的硬约束之一。

完成新系统切流后必须清掉旧 owner，不能“先留着保险”。

| 当前代码/机制 | 最终处理 | 原因 |
|---|---|---|
| `OEngine/src/addons/inspector/**` | **DELETE** | 旧 UI + Store + ViewModel + 自己的历史与采集 |
| Inspector panels/charts/styles | **DELETE** | 新 UI 重做，不保留第二套 Panel |
| `InspectorViewModel` | **DELETE** | UI 不再拥有事实状态 |
| `LiveProfilerStore` | **DELETE** | Canonical Frame Store 唯一历史 |
| `InspectorLayoutModel` | **DELETE** | 新 UI layout 自己定义 |
| `InspectorShell` | **DELETE** | 旧 shell 不作为兼容层 |
| `addons/debug/RendererDebugConfig.ts` | **DELETE/REPLACE** | 旧 Inspector UI 配置 |
| package export `./addons/inspector` | **DELETE** | 不对外保留旧入口 |
| package export inspector CSS | **DELETE** | 同上 |
| `FrameProfiler.ts` | **DELETE after cutover** | 责任过载；机制拆入新 core |
| `GpuFramePhase.ts` | **DELETE** | FrameProgramStage 直接提供语义 |
| `GpuTimingCost.ts` | **DELETE/REWRITE** | 新 Scope 聚合不依赖旧 Surface 分类 |
| `SurfacePhaseTiming.ts` | **DELETE** | 不让通用 profiler 绑 Surface 特例 |
| `ProfileHistory.ts` | **DELETE** | 替换为 fixed ring + full key index |
| `ProfileFrame.ts` | **DELETE** | 新 FrameRecord |
| `ProfileSpan.ts` | **DELETE/REPLACE** | 新 typed CPU/GPU scope model |
| `ProfileStatistics.ts` | **DELETE/REPLACE** | Compare 层统一统计 |
| `Metric.ts` / `MetricRegistry.ts` | **DELETE/REPLACE** | 新 distributed descriptor catalog |
| `PerformanceCapture.ts` | **DELETE** | 新 CaptureSession/Document |
| `ChromeTraceExporter.ts` | **DELETE after new exporter** | 新 TraceExporter |
| `ResourceAccounting.ts` | **MOVE + REWRITE** | `gpu/telemetry/ResourceLedger.ts` |
| `GpuReadbackRing.ts` | **MOVE + REWRITE** | 通用 full-identity bounded ring |
| `GPUFrameTiming.ts` | **DELETE after port** | 旧 stage marker/session 模型退休 |
| `GPUTimer.ts` | **PORT/REPLACE** | 保留 timestamp primitive，不保留旧 API |
| `GpuFrameCounters.ts` | **REPLACE public model** | 新 WorkEvidence + internal packet |
| `VisibilityCounterPass` | **KEEP algorithm, MOVE to diagnostic variant** | 只在需要时额外运行 |
| `RenderDebugView.ts` | **ADAPT** | 保留 capability/reason 思想，注册 typed registry |
| `FrameProgram.ts` | **KEEP + EXTEND metadata seam** | 生产语义事实源 |
| `FrameGraph.ts` | **KEEP + EXTEND pass metadata** | 生产执行事实源 |
| `CompiledFrameGraphCache.ts` | **KEEP** | 生产缓存 owner |
| Geometry/VG/VT/VSM evidence | **KEEP PRODUCERS + REGISTER** | 已有真实 domain evidence |
| benchmark/oracle/unit tests | **KEEP / ORGANIZE** | 测试不是第二套 runtime profiler |

---

# 46. 特别禁止的“兼容方案”

以下方案一律不采用：

## 46.1 New DevTools 调旧 FrameProfiler

```text
New UI
  ↓
Adapter
  ↓
FrameProfiler
```

拒绝。

---

## 46.2 FrameProfiler 同时写旧 History 和新 FrameStore

```text
FrameProfiler
  ├─ old history
  └─ new store
```

拒绝。

---

## 46.3 Inspector 先保留，用开关隐藏

拒绝。

一旦新 DevTools 达到切流条件：

```text
删除旧 export
删除旧依赖
删除旧源码
```

---

## 46.4 为了 DevTools 再造一套 Debug FrameGraph

拒绝。

只有 Production Graph 与同一个 FrameGraph 系统产生的 instrumented variant。

---

## 46.5 为了细时间拆生产 GPU Pass

拒绝默认这么做。

诊断工具不能为了更漂亮的时间线改变真正被测 workload。

---

# 47. 实施顺序：按闭环推进，不做碎片化长期中间态

这里不是把系统再次切成独立模块，而是实现顺序。

---

## Wave 0 — 冻结旧调试体系

动作：

```text
旧 Inspector / FrameProfiler 不再新增功能
只允许必要 bug fix
建立旧依赖 inventory
```

同时确认所有 import/export consumer。

---

## Wave 1 — 新 Data Plane 闭环

一次完成：

```text
FrameIdentity
Canonical Frame Store
Metric/Availability
SamplingPolicy
Async patch
UpdateBus
InstrumentationEvidence
```

并打通最小：

```text
Renderer frame → store → headless query
```

此时不急着做漂亮 UI。

---

## Wave 2 — Render Core 切入

完成：

```text
FrameGraph stable metadata
RenderTopologyRegistry
Graph Pass parent context
Native GPU Scope
GPU timestamp pool
```

先完整覆盖：

```text
Visibility
Surface
```

因为这两条最复杂，足以验证四层模型。

---

## Wave 3 — GPU-Driven / Resource Evidence

接入：

```text
Geometry Selection
Meshlet Queue
Raster
Visibility Outcome
VSM
Local Light
ResourceLedger
VG/Streaming/Texture providers
```

不要一开始把所有历史 counter 机械搬完。

只迁移：

```text
语义明确
有实际诊断价值
producer 已验证
```

的字段。

---

## Wave 4 — Controls / Debug Views / Capture

完成：

```text
ControlRegistry
DebugViewRegistry
Capture Session
Instrumented Graph Variant
Compare
JSON/Trace Export
```

---

## Wave 5 — 新 UI 完整闭环

完成：

```text
Overview
Timeline
Render
Resources
Controls
Capture/Compare
```

UI 只用 read-only Query API。

---

## Wave 6 — Hard Cutover

这是必须执行的一步。

同一阶段完成：

```text
remove old Inspector exports
remove old FrameProfiler ownership
remove old profiler imports
remove old store/history
remove obsolete package deps
rename/rehome migrated primitives
```

然后全仓 grep：

```text
FrameProfiler
GpuFramePhase
LiveProfilerStore
InspectorViewModel
PerformanceCaptureV1
```

运行时代码必须为 0 命中（测试 fixture/迁移说明除外）。

---

# 48. 测试与验证策略

遵循当前 EEngine 的开发原则：

> 前期做架构/契约检查和小型测试；当大链路接通后，再用真实场景做集中性能验证。不要为了每一小步可运行而制造额外兼容代码。

---

## 48.1 Unit / Contract Tests

必须覆盖：

### Frame Store

```text
ring overwrite
full identity lookup
late patch
slot generation
old device epoch discard
pause UI does not stop capture
```

### Readback

```text
ring saturation drops
map failure
abort/cancel
out-of-order resolve
no blocking
```

### Render Topology

```text
same cached graph → same topologyId
program structural change → new semantic topology
appearance/geometry execution change → correct execution identity
stable logical pass ID independent from label
```

### GPU Scope Parent

```text
Native Scope → correct Graph Pass
Graph Pass → correct Stage
```

### ResourceLedger

```text
create
retire
fence completion
destroy
peak
owner/category aggregate
no double accounting
```

---

## 48.2 继续复用现有高价值测试思想

当前已有的：

```text
performance-diagnostic-shaders.test.mjs
performance-diagnostic-gpu.mjs
framegraph-executor.test.mjs
```

验证了很多非常重要的性质：

```text
production/diagnostic shader semantic consistency
duplicate aggregation
partial workgroup
empty group
reset across dispatch
resource lifetime/fence
FrameGraph ordering/cache/binding behavior
```

这些测试不要因为删除旧 profiler 一起删掉。

必要时移动到更清晰的：

```text
tests/diagnostics/
tests/oracle/
benchmarks/
```

---

# 49. 真实场景验证矩阵

最终性能结论必须来自真实生产链。

至少准备：

```text
A. 小型稳定基线场景
B. Geometry-heavy 场景
C. Material / Surface-heavy 场景
D. VSM-heavy 场景
E. Streaming camera movement 场景
F. 当前项目用于真实性能验证的 Integrated Dungeon / Warkarma 场景
```

Dungeon/Warkarma 的实际示例路径在实施时以当前仓库结构为准，不把历史路径硬编码进 DevTools 设计。

---

## 49.1 同条件 A/B

每次对比必须固定：

```text
GPU / browser
viewport
output resolution
render scale
camera path
scene revision
quality settings
warm-up
capture duration
```

先验证：

```text
画面/工作完整性
```

再谈性能。

---

## 49.2 DevTools 自身 A/B

同一场景分别测：

```text
No DevTools / Off
Live
Capture - timing only
Capture - selected counters
Capture - diagnostic reducer
```

统计：

```text
CPU frame P50/P95/P99
GPU frame P50/P95/P99
Stage breakdown
readback bytes
dropped samples
instrumentation commands
```

---

## 49.3 生命周期压力

必须覆盖：

```text
resize
render scale change
scene replacement
material publication replacement
virtual geometry product replacement
history reset
device lost / recovery
dispose
capture start/stop repeated
UI attach/detach repeated
```

目标：

```text
无 stale GPU result 污染
无 resource leak
无 retiring resource 永久挂住
无旧 topology 错绑新资源
```

---

# 50. 参考项目的使用方式

本设计鼓励参考成熟系统，但只迁移适合 EEngine 的思想/算法。

---

## 50.1 Tracy

参考：

```text
low-overhead instrumentation
zone hierarchy
capture-first workflow
CPU/GPU separation
frame statistics
```

不迁移：

```text
native client/server architecture
C++ macro API
整套 UI
```

EEngine 的优势是能直接理解自己的 FrameProgram / Work Queue / Residency，这部分 Tracy 无法替代。

---

## 50.2 Perfetto

参考：

```text
track / slice / counter model
large trace visualization
external analysis/export
```

不使用 Perfetto 数据模型作为 EEngine runtime 唯一内部 store。

---

## 50.3 Dear ImGui

参考：

```text
dense professional layout
immediate manipulation
low ceremony
```

不移植 ImGui 本体。

---

## 50.4 Chrome DevTools

边界明确：

Chrome DevTools 继续负责：

```text
JavaScript stack
runtime sampling
GC
heap snapshot
network/browser internals
```

EEngine DevTools 负责：

```text
EEngine semantic rendering
GPU work
FrameGraph
resource/residency
engine controls
engine capture
```

不要重复浏览器已经做得更好的东西。

---

# 51. 参考移植记录建议

对于高风险 GPU Hot Path 的 instrumentation/算法，可在源码旁保留简短注释：

```text
Local:
当前 EEngine owner / shader

Reference:
参考的外部项目/commit/file

Adopt:
直接采用的思想

Adapt:
为 WebGPU/EEngine 改动的地方

Original:
EEngine 自己新增的设计
```

只对复杂、高风险、性能敏感路径这么做。

普通 UI glue / registry 不需要堆参考注释。

---

# 52. 关键“不要做”的事情

最终实现过程中，下列行为应直接视为走偏：

1. **把新 UI 接到旧 FrameProfiler 上。**
2. **保留 Inspector 作为 fallback。**
3. **同一帧同时维护两套 history。**
4. **通过 Pass 名字 regex 猜 Stage。**
5. **把未采样 counter 显示成 0。**
6. **Capture ring 满后等待 GPU。**
7. **为了计时拆生产 GPU pass。**
8. **让 UI 每次刷新遍历全部 GPU 资源。**
9. **用 WebGPU 绘 DevTools UI 并污染 GPU profiling。**
10. **把 calculated texture footprint 叫“真实 VRAM”。**
11. **让每个 Feature 建一个自己的 Profiler。**
12. **保留 flat 800+ byte counter ABI 作为用户级模型。**
13. **为了兼容旧 Inspector 暴露大量 Renderer 内部 mutable state。**
14. **把 Debug View 的性能数据直接当 production baseline。**
15. **把 correlation 描述成已证明的 bottleneck。**

---

# 53. 最终 Definition of Done

## 53.1 单一系统

- [ ] 用户只看到 `EEngine DevTools` 一套工具。
- [ ] 旧 Inspector 运行时代码已删除。
- [ ] 旧 FrameProfiler owner 已删除。
- [ ] 不存在旧/新双份 frame history。
- [ ] package 不再导出旧 Inspector。

## 53.2 数据正确性

- [ ] 完整 `FrameIdentity` 贯穿 CPU/GPU/readback。
- [ ] late GPU result 只 patch source frame。
- [ ] stale result 会 discard/orphan。
- [ ] unknown / unsupported / not-sampled 不显示 0。
- [ ] measurement / derived / estimated 明确区分。

## 53.3 Render

- [ ] Stage 直接来自 `FrameProgramStage`。
- [ ] FrameGraph Pass 有稳定 logical ID。
- [ ] Native GPU Scope 对应真实 WebGPU Pass。
- [ ] Work Evidence 与时间关联。
- [ ] 单一 Compute/Render Pass 内部 dispatch 不伪造独立时间。
- [ ] GPU coverage 可以是 partial。
- [ ] Diagnostic work 与 production cost 分离。

## 53.4 GPU-Driven

- [ ] Geometry Selection contract 完整。
- [ ] Meshlet Queue 有 attempted/written/consumed/capacity/overflow。
- [ ] Raster 有 triangle/padding/bucket/indirect evidence。
- [ ] Visibility outcome 有 valid/empty/invalid。
- [ ] VSM work/backlog 可关联时间。

## 53.5 Resource / Streaming

- [ ] ResourceLedger 增量聚合。
- [ ] live / retiring / destroyed 生命周期准确。
- [ ] exact / calculated / unavailable 内存语义明确。
- [ ] VG / geometry streaming / texture residency 纳入同一 FrameStore。
- [ ] UI 不直接抓 owner evidence。

## 53.6 Controls

- [ ] Controls 全部走真实 setter/transaction。
- [ ] apply semantics 明确。
- [ ] 每次改动记录 frame event。
- [ ] Debug View 有 capability/reason。
- [ ] 改变 render path 的帧有 comparability warning。

## 53.7 性能

- [ ] Off 无 timestamp/counter/reducer/readback/history/UI timer。
- [ ] Off 无通用 GPU encoder Proxy。
- [ ] Live 采样有界。
- [ ] Capture 饱和直接 drop，不阻塞。
- [ ] Instrumentation cost 可见。
- [ ] 真实场景完成 Off/Live/Capture A/B。

## 53.8 清理

- [ ] `FrameProfiler` runtime import = 0。
- [ ] `GpuFramePhase` runtime import = 0。
- [ ] `LiveProfilerStore` runtime import = 0。
- [ ] `InspectorViewModel` runtime import = 0。
- [ ] `PerformanceCaptureV1` runtime import = 0。
- [ ] Tweakpane 在无其它消费者时已移除。

---

# 54. 最终目标状态

最终 EEngine 的调试架构应当非常简单：

```text
                    EEngine Production Core
                             │
                             │ explicit facts
                             ▼
                    ┌─────────────────┐
                    │ DevToolsRuntime │
                    └────────┬────────┘
                             │
              ┌──────────────┼──────────────┐
              │              │              │
              ▼              ▼              ▼
         Render Trace   Resource Facts   Domain Facts
              │              │              │
              └──────────────┼──────────────┘
                             ▼
                    Canonical Frame Store
                             │
                    ┌────────┴────────┐
                    ▼                 ▼
                 DevTools           Capture
                    UI             / Compare
```

它没有：

```text
第二套 Profiler
第二套 History
第二套 FrameGraph
第二套 GPU truth
```

它做的事情只有一个：

> **把 EEngine 本来就知道的生产事实，以最小侵入、最高可信度组织起来。**

对于 EEngine 这种 GPU-Driven 引擎，最终真正有价值的诊断链应该是：

```text
Frame slow
   ↓
Which semantic Stage?
   ↓
Which FrameGraph Pass?
   ↓
Which real GPU Scope?
   ↓
How much real GPU-Driven work?
   ↓
Queue / Geometry / Pixel / Residency changed how?
   ↓
Is it production cost, instrumentation cost, or streaming state?
```

而不是停留在：

```text
FPS = 43
GPU = 21 ms
```

这也是新 EEngine DevTools 最核心的定位。

---

# Appendix A — 推荐核心类型汇总

```ts
export type DevToolsMode = "off" | "live" | "capture";

export interface FrameIdentity {
    runId: string;
    deviceEpoch: number;
    frameEpoch: number;
    frameIndex: number;
}

export type Availability =
    | { kind: "available" }
    | { kind: "not-sampled" }
    | { kind: "not-applicable"; reason?: string }
    | { kind: "pending" }
    | { kind: "unsupported"; reason: string; blocker?: string }
    | { kind: "invalid"; reason: string }
    | { kind: "dropped"; reason: string }
    | { kind: "failed"; reason: string };

export interface MetricSample {
    value: number | null;
    availability: Availability;
}

export interface GraphPassKey {
    topologyId: number;
    passId: number;
}

export interface RenderTopologyPass {
    key: GraphPassKey;
    logicalId: string;
    label: string;
    stage: FrameProgramStage;
    owner: string;
    role: "production" | "instrumentation" | "debug";
    scheduleIndex: number | null;
    dependencies: readonly GraphPassKey[];
    reads: readonly number[];
    writes: readonly number[];
}

export interface NativeGpuScopeDescriptor {
    id: string;
    owner: string;
    type: "compute" | "render";
    role: "production" | "instrumentation" | "debug";
}

export interface GpuScopeSample {
    frame: FrameIdentity;
    parentPass: GraphPassKey;
    scopeId: string;
    instance: number;
    durationMs: number | null;
    availability: Availability;
    source: "gpu-timestamp";
}

export type WorkEvidenceGroup =
    | "geometry.selection"
    | "geometry.meshlet-queue"
    | "geometry.raster"
    | "visibility.outcome"
    | "lighting.local"
    | "shadow.vsm"
    | "surface.execution"
    | "reflection.sssr"
    | "ao.temporal"
    | "temporal.reconstruction"
    | "streaming.geometry"
    | "streaming.texture";

export interface WorkEvidenceDescriptor {
    id: string;
    stage: FrameProgramStage;
    owner: string;
    unit: string;
    semantic:
        | "input"
        | "accepted"
        | "rejected"
        | "produced"
        | "consumed"
        | "capacity"
        | "overflow"
        | "error"
        | "state";
    source:
        | "existing-gpu-state"
        | "instrumented-counter"
        | "diagnostic-reducer";
    cost:
        | "copy-existing-state"
        | "shader-atomic"
        | "extra-gpu-pass";
}

export interface InstrumentationEvidence {
    mode: DevToolsMode;
    timestampQueries: number;
    timestampMarkerPasses: number;
    timestampResolveCommands: number;
    timestampCopyCommands: number;
    diagnosticPasses: number;
    diagnosticReducerPixels: number;
    enabledCounterGroups: readonly WorkEvidenceGroup[];
    shaderAtomicGroups: readonly WorkEvidenceGroup[];
    readbackBytes: number;
    readbackDropped: number;
    readbackFailed: number;
    cpuInstrumentationMs: number | null;
    uiUpdateMs: number | null;
}
```

---

# Appendix B — 推荐第一批迁移的 Evidence

## Geometry

```text
geometry.selection.nodesTested
geometry.selection.clustersAccepted
geometry.selection.meshletsSelected
geometry.selection.meshletWorksProduced

geometry.meshletQueue.attempted
geometry.meshletQueue.written
geometry.meshletQueue.consumed
geometry.meshletQueue.capacity
geometry.meshletQueue.overflow
geometry.meshletQueue.invalid

geometry.raster.triangles
geometry.raster.paddedVertices
geometry.raster.nonEmptyBuckets
geometry.raster.indirectDraws
geometry.raster.indirectInstances
```

## Visibility

```text
visibility.validPixels
visibility.emptyPixels
visibility.invalidKeys
```

## VSM

```text
shadow.vsm.dirtyPages
shadow.vsm.selectedPages
shadow.vsm.invalidatedPages
shadow.vsm.pendingPages
```

## Local Light

```text
lighting.local.admitted
lighting.local.globalCount
lighting.local.clusters
lighting.local.indexCapacity
lighting.local.indicesWritten
lighting.local.regionTasks
lighting.local.taskBudget
```

## SSR

```text
reflection.sssr.tracePixels
reflection.sssr.hitPixels
reflection.sssr.traceSteps
reflection.sssr.maxTraceSteps
reflection.sssr.roughnessRejected
reflection.sssr.distanceRejected
reflection.sssr.validationRejected
```

## AO

```text
ao.temporal.evaluatedPixels
ao.temporal.historyAccepted
ao.temporal.historyRejected
```

## Temporal

```text
temporal.reconstruction.reactivePixels
temporal.reconstruction.disoccludedPixels
temporal.reconstruction.historyRejectedPixels
```

迁移顺序不是按“当前 counter index 顺序”，而是按诊断价值。

---

# Appendix C — 源码切入点审计清单

设计实施时重点修改/审计以下当前代码：

```text
OEngine/src/render/program/FrameProgram.ts
OEngine/src/render/program/FrameProgramLowering.ts

OEngine/src/framegraph/FrameGraph.ts
OEngine/src/framegraph/CompiledFrameGraphCache.ts
OEngine/src/framegraph/ShadeGPUCommandContext.ts
OEngine/src/framegraph/GPUFrameTiming.ts
OEngine/src/framegraph/GPUTimer.ts
OEngine/src/framegraph/FrameResourceSummary.ts

OEngine/src/render/features/VisibilityFeature.ts
OEngine/src/render/passes/PackedVisibilityPass.ts
OEngine/src/render/HierarchicalWorkGenerator.ts
OEngine/src/render/MeshletWorkCandidate.ts
OEngine/src/render/MeshletBucketRaster.ts
OEngine/src/render/surface/NativeRasterWorkPartitions.ts
OEngine/src/render/surface/NativeVisibilityPass.ts
OEngine/src/render/surface/NativeExecutionBins.ts
OEngine/src/render/surface/SurfaceV4.ts

OEngine/src/debug/GpuFrameCounters.ts
OEngine/src/debug/GpuReadbackRing.ts
OEngine/src/debug/RenderDebugView.ts
OEngine/src/debug/profiling/**

OEngine/src/gpu/GraphicsContext.ts
OEngine/src/gpu/VirtualGeometryResidency.ts
OEngine/src/gpu/GeometryPageStreamingRuntime.ts
OEngine/src/gpu/TextureResidency.ts

OEngine/src/render/pipeline/RendererCore.ts
OEngine/src/render/RendererConfig.ts
OEngine/src/render/vsm/VsmSettings.ts
OEngine/src/render/ao/AmbientOcclusionSettings.ts

OEngine/src/addons/inspector/**
OEngine/src/addons/debug/RendererDebugConfig.ts
OEngine/package.json
```

这份列表的目的不是要求全部重写，而是明确：

```text
哪些是事实生产者
哪些是旧工具 owner
哪些是应该迁移的底层 primitive
哪些应该直接删除
```

---

# Appendix D — 最终架构判断摘要

如果只保留几个最重要的设计决定，应当是下面 12 条：

1. **只保留一套 EEngine DevTools。**
2. **旧 Inspector 和旧 FrameProfiler 在切换后硬删除。**
3. **只有一个 Canonical Frame Store。**
4. **所有异步 GPU 数据使用完整 FrameIdentity。**
5. **Stage 直接来自 FrameProgram，不再 regex 猜。**
6. **Render 诊断采用 Stage → FrameGraph Pass → Native GPU Scope → Work Evidence。**
7. **一个 WebGPU Pass 内部的多个 dispatch 不伪造独立 GPU 时间。**
8. **Work Evidence 按 typed group 管理，flat counter ABI 退回内部实现细节。**
9. **Diagnostic reducer 使用 Instrumented Graph Variant，不污染 Production Graph。**
10. **ResourceLedger 增量记录，UI 不扫描生产 owner。**
11. **Controls 只通过真实 Renderer setter/transaction 修改，并记录事件。**
12. **Off/Live/Capture 的 profiler 自身成本必须可测、可解释、可比较。**

做到这 12 条，新系统就不会再次滑回“一个 Inspector 里塞很多数字”的旧方向，而会真正成为 EEngine GPU-Driven 架构的一部分。
