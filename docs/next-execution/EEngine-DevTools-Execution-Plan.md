---
id: eengine-devtools-execution-plan
state: current
verifies:
  files:
    - OEngine/src/debug
    - OEngine/src/devtools
    - OEngine/src/framegraph
    - OEngine/src/gpu
    - OEngine/src/render
    - OEngine/src/index.ts
    - OEngine/package.json
    - OEngine/vite.config.ts
    - OEngine/tests
    - examples
    - validation
    - tools
---

# EEngine DevTools 执行与重构计划

唯一系统设计依据：[System Spec](../next-design/EEngine-DevTools-System-Spec.md)。
审计基线：`2e7b9f047bff3ff3c5543b2a7ec4a2bc650cc93d`，2026-10-26。
设计审评与 Stage 0–1 已完成；Stage 2 生产实现已切换，三个完整 validation 宿主均已实际走通新采集/measurement 路径并通过，Stage 2 已关闭。正式对称成本、全 renderer 画质/性能资格仍属 Stage 6；Stage 3 已进入授权边界。
本计划不重复所有数据合同；身份、模式、采集状态、Store、Capture 与成本约束以 Spec 为准。
阶段表同时记录实施顺序与实际关闭边界；后续阶段不能从前置核心通过验证推定完成。

## 1. 执行策略与原子切换边界

采用七个大阶段（0–6）。先在未连接生产的代码闭包中完成新核心与必要验证，再在 Stage 2 一次切换所有 production writers/readers，并立即删除旧系统。
不保留 LegacyProfilerAdapter、LegacyInspectorBridge、双写 history 或旧 ABI→新 UI 的常驻翻译。
阶段内部允许临时编译失败；稳定边界只允许一个 authoritative diagnostics owner。
Stage 3–6 是新系统的域能力/UI/分析补全，不允许旧系统为“过渡”恢复生产连接。

| Stage | 架构进展 | 依赖 | 当前状态 |
|---|---|---|---|
| 0 | 固定基线、调用闭包、切换与成本准备 | 本轮审计结论 | 已完成；真实小场景与 Dungeon 启动/旧采样基线保留 |
| 1 | 完整但未接生产的 identity/Store/timing/readback/capture 核心 | 0 | 已完成；类型检查、27 项定向检查与真实 GPU oracle 通过 |
| 2 | 原子切换所有直接生产/消费端，删除旧 profiler/history/Inspector | 1 | 已完成；离线 authored 输入、三个完整宿主及新 measurement 接线通过，见 §8.1–8.3 |
| 3 | Geometry/Visibility/Surface/Material/Lighting/VSM/效果工作指标 | 2 | 当前阶段；按 §9 推进 |
| 4 | 资源、Geometry/VT streaming、启动 job 诊断闭合 | 2；复用 3 的指标语义 | 未开始 |
| 5 | 显式 Controls、真实 Debug Views、完整被动 UI | 3、4 | 未开始 |
| 6 | 完整 Capture/Export/Compare 与实景/生命周期/overhead 验证 | 3、4、5 | 未开始 |

**Hard Cutover 精确位置：Stage 2 完成时。**
此时 Renderer.profiler、旧 configure/live/record/deep-capture、旧 history/snapshot 通知和旧 Inspector package entry 全部退休。
所有活跃示例、validation 宿主、benchmark 与 oracle 改用新 DevTools 数据/捕获边界。
新系统可以暂未提供后续高级 reducer/视图，但必须诚实报告 not-instrumented；不能拿旧值填空。
新 Capture 最小稳定 JSON、必要读取 API 在 Stage 1 就完成，避免 Stage 2 为迁移消费者造临时 store。

## 2. 源码审计记录：可核对的事实

本轮读取了 Renderer 主帧/空帧/异常/恢复路径、FrameCoordinator、command finish/abort、queue seam、TemporalFabric、FrameGraph 构图/编译/执行/cache、query/readback 完整状态机。
并追踪 FrameProfiler/History/Capture/Inspector 的创建、每帧写入、延迟 patch、订阅和导出，核对 geometry、Surface、VSM、SSSR、AO、VT/geometry feedback、资源账本及 DebugView 实际 producer。
全树引用扫描覆盖 src、package/build、examples、validation、tools 与 tests；结论不来自 Git message 或文档“完成”标记。

| 关键代码位置（基线行号仅为导航） | 实际发现 | 对实施的约束 |
|---|---|---|
| `render/pipeline/RendererCore.ts` 2786–2801、3504、3534 | renderer index 在成功提交后递增；pre-submit abort 重用 | attemptSerial 独立；成功帧不被诊断重编号 |
| 同文件 2715 起、startup/preparation evidence | begin 之前可能长时间 deferred | jobs/deferral 与 frame 分开，不能只分析 submitted frames |
| 同文件 943 起 `vsmTimingDiagnostics()` | 字符串包含 geometry/Native Surface 的归因 | 删除 API 的错误分项，不保留旧 filterMs |
| `FrameCoordinator.ts` submissionSamples/completionSamples | 关闭 profiler 仍存两组 600 样本 | 删除诊断历史，保留生产 slot/fence/admission |
| `ShadeGPUCommandContext.ts::finish/abort` | submit 后 callback 也可能 throw | issued 状态不可回滚；原 fence 保留 |
| `GpuQueueEvidence.ts::submitGpuCommands` | 当前计数在 submit 前，无真实 serial | 新 serial 绑定 host-issued；异步 validation 独立处理 |
| 同文件 `writeGpuBuffer/writeGpuTexture` | 前者未换算 typed-array 元素单位；后者按 source 剩余长度计上传 | 请求逻辑 bytes、staging footprint 与完成状态分别定义 |
| `FrameProfiler.ts`、`ProfileHistory.ts` | 帧数组/maps/克隆 ProfileFrame；counter callback 只传 frameIndex | 删除整体 owner，不能只换名字保留 maps |
| `Inspector.ts::captureDomainEvidence` | 异步通知到达后读取当前域状态 | 不把当前 observation 挂到过去 frame |
| `GPUFrameTiming.ts`、`GPUTimer.ts` | ring3、query 页、active encode 可扩到8192 intervals | 保留 resolve/map机制，移为 pre-negotiated fixed budget |
| `FrameProgramLowering.ts`、`FrameGraph.ts` | graph stage/timing 由 label regex 归因；部分诊断节点恒在图中 | 构图时 metadata；无 consumer 无诊断产品 |
| `surface/NativeExecutionBins.ts`、`SurfaceV4.ts` | bins header/record 与 fused shader；多 route/window | 真正时间粒度是 native pass，内部 ALU/带宽只做显式模型 |
| `MeshletWorkCandidate.ts`、`virtual_geometry_work.ts` | Product consumed 无同义 producer；expand/finalize 同 pass | capability 按路径，不声明伪 0/伪独立 ms |
| `VisibilityCounterPass.ts` | valid key 写入 shadedPixels 与 geometryVisiblePixels | 改名与删除假别名，全屏扫描 Capture opt-in |
| `BenchmarkCapabilityEvidence.ts` | AO/SSR/temporal 来源指向退休实现 | 删除旧声明，以真实 producer 重建能力 |
| `SssrRuntime.ts` 668、743 起 | counts8B，每 lobe clear/复用 | lobe 消费后立即选中 copy，不能帧尾一次读取 |
| `GpuNativeMaterialScene.ts` / `native_surface.ts`、`VsmReceiverDemandPass.ts` | build flag + module URL 驱动 shader slices/额外诊断变体 | 实验能力集中显式配置；production G，不将差值当真实阶段时间 |
| `validation/tools/dungeon-gpu-audit.mjs` | 拦截API/改usage、自建资源历史/暂停submit，部分字段/产品已退休 | 退出性能权威数据链；保留必要oracle语义，迁真实fixture，不照搬脚本 |
| `VirtualTextureResidency.ts` / `VirtualTextureFeedback.ts` | 已有软件 VT 正式生产反馈 | 本轮覆盖实际 VT，不能列成空的 future stub |
| `ResourceAccounting.ts` / `GraphicsContext.ts` | 账本可保留；memory getter 多次扫描/组合；部分 raw create 未接入 | 修语义/覆盖，不声称真 VRAM；UI 不自己扫描 |
| `RenderDebugView.ts` / lowering / debug pass | enum supported 与 null 产品不符 | 接真实 product 后才开放视图 |

以上表格是设计时源码审计，不是新系统运行验收。后续 Stage 0–1 的实际基线与组件验证单独记于第 6–7 节；没有给这些缺陷估算未经测量的 ms 或收益。

## 3. Migration Matrix：核心、底层与公共入口

路径前缀除特别标记外为 `OEngine/src/`。Target 是最终代码位置/责任，已落地范围以阶段记录为准，不能据该列推定生产已切换。

| Current / class 或模块 | Action | Target / 新责任 | 原因 / 依赖与删除时点 |
|---|---|---|---|
| `debug/FrameProfiler.ts` / FrameProfiler、FrameProfileSnapshot、modes | MIGRATE + DELETE | `devtools/DevToolsRuntime.ts`、identity/store/timing | 多份历史/异步关联/动态归因不可保留；Stage 2 全 consumers 切换后删除 |
| `debug/profiling/ProfileHistory.ts`、`ProfileFrame.ts`、`ProfileSpan.ts` | DELETE / REPLACE | `devtools/FrameStore.ts` 的数值 records、按需只读视图 | 不保留旧冻结对象树；Stage 2 |
| `debug/profiling/Metric.ts`、`MetricRegistry.ts` | REPLACE | `devtools/MetricCatalog.ts` 静态 ids/单位/状态/provenance | 取消每帧字符串推断与旧 whitelist；Stage 2 删除旧模块 |
| `debug/GpuFramePhase.ts` | DELETE | production FrameProgram/graph metadata | 正则 phase 不再决定执行语义；Stage 2 |
| `debug/SurfacePhaseTiming.ts`、`GpuTimingCost.ts` | DELETE / MIGRATE | 真实 scope coverage + 离线模型 | 去除按 label 拼时长和错误 filter attribution；Stage 2 迁全部 consumers |
| `debug/profiling/PerformanceCapture.ts` | REWRITE + DELETE old file | `devtools/Capture.ts`、`CaptureSchema.ts` | Store 保留句柄与新 format，无第二 live store；Stage 1 建、2 切 |
| `debug/profiling/ChromeTraceExporter.ts` | REWRITE | `devtools/TraceExport.ts`（Stage 6 完整交付） | frameIndex 不再作时间、CPU/GPU 两 clock files；Stage 2 撤销错误 exporter，离线调用迁新 JSON 或新 exporter |
| `debug/profiling/ProfileStatistics.ts` | KEEP math / REHOME | capture 离线 statistics | 统一 nearest-rank；删除重复 percentile 实现；Stage 2 |
| `debug/BenchmarkHarness.ts`、`BenchmarkRunController.ts` | REFACTOR | 新 Capture 驱动的运行控制/离线统计 | 删除 measuredFrames/runtime clone history，保留场景/条件策略；Stage 2 |
| `debug/BenchmarkComparison.ts`、`BenchmarkEvidenceGate.ts`、`BenchmarkSceneManifest.ts` | KEEP policy + MIGRATE input | 离线 capture 比较、条件与证据检查 | 不整体删除有效政策；退休旧 Surface phase/capability 类型；Stage 2 输入迁移、6 补全 |
| `debug/EnvironmentManifest.ts`、`FormalPerfFreeze.ts` | KEEP / MIGRATE schema input | 真实环境/固定条件策略 | 不删除可复现性约束，替换旧profiler格式依赖；Stage 2/6 |
| `debug/BenchmarkCapabilityEvidence.ts` | REPLACE stale table | 实际 profile/producer capability descriptors | removed AO/SSR owner 不能继续 supported；Stage 2 删除旧事实表 |
| `framegraph/GPUFrameTiming.ts`、`GPUTimer.ts` | KEEP mechanics / REFACTOR | 唯一 diagnostics timing backend | 保留 query resolve、BigInt duration、ring与失败清理；预算/identity/metadata 新；Stage 1 准备、2 原位切换 |
| `debug/GpuReadbackRing.ts` | KEEP / REFACTOR / REHOME if needed | 唯一普通 diagnostics buffer readback primitive | 保留 slot state/generation/full drop；补完整 ticket；Stage 1/2，不另写 ring |
| `debug/GpuFrameCounters.ts` / GpuFrameCounterBuffer | REFACTOR | 内部 counter producer ABI + 新 sink | 保留仍有 shader producer 的 offset，去掉全字段 available 和 frameIndex-only callback；Stage 2 |
| `framegraph/GPUPerformanceTimer.ts` | DELETE | 无第二 timer owner | 未发现生产消费者，迁其有效 ring/timing 单测；Stage 2 |
| `gpu/GPUStatisticsHistory.ts` | DELETE | FrameStore/离线统计 | 无外部活跃消费者；不能留下同义 history；Stage 2 |
| `debug/profiling/ResourceAccounting.ts` | KEEP / REHOME / REFACTOR | `gpu/ResourceAccounting.ts`，唯一物理账本 | Stage 2 移 neutral owner；Stage 4 完成 unknown/增量/覆盖；不是另一帧 Store |
| `gpu/GPUDescriptorCaches.ts`、PreparedPipeline / PipelineCompilationQueue | KEEP / ATTACH facts | 真实 request/create/lifetime/job 摘要 | 不重建 pipeline cache/scheduler；Stage 2 去 profiler coupling、4 完善 job |
| `gpu/GpuQueueEvidence.ts` | REFACTOR | 明确 command identity、queue issued serial 与 upload 事实 | 删除 WeakMap→current profiler 隐式归属；Stage 2 |
| `render/FrameCoordinator.ts` | KEEP core / DELETE history | slots/admission/fence + 可选事件 sink | 生产数量状态保留，600-entry arrays 删除；Stage 2 |
| `framegraph/ShadeGPUCommandContext.ts` | KEEP core / REFACTOR diagnostics | 显式 scope begin、submit ticket/fence | 删除 Proxy、旧 profiler 强耦合；finish 事务顺序与异常保留；Stage 2 |
| `framegraph/FrameGraph.ts`、`CompiledFrameGraphCache.ts` | KEEP / EXTEND metadata | topology descriptor 与 node association | 保留 compile/lifetime；删除 regex timing和无条件诊断闭包；Stage 2 |
| `render/program/FrameProgram.ts`、`FrameProgramLowering.ts` | KEEP / EXTEND narrow metadata | 真实 stage/pass/role，有限 structural diagnostic key | 不造第二 program graph；Stage 2 |
| `gpu/GraphicsContext.ts` | REFACTOR composition | 接唯一 Runtime 和 neutral resource ledger | 删除 profiler创建/隐式 queue attach/重型 memory 聚合入口；Stage 2 接线、4 关闭旧聚合 |
| `render/pipeline/RendererCore.ts` | REFACTOR composition | frame attempt/submit/context seam、新 devtools API | 删除 `_profiler`、旧 getter/history 聚合、错误 VSM timing；保留实际 setter/transaction；Stage 2 |
| `render/ViewContext.ts`、`RendererCore.ts` scene prepare 写入点 | MIGRATE metrics | 数值 owner 采集接口 | `runtime.viewPrepareCount` 等不能继续字符串逐帧推断；Stage 2 |
| `render/TemporalFabric.ts`、TemporalGpuHistory 等 | KEEP production semantics | 仅发布真实 temporal context/reset relation | 不是诊断 frame key，不因采样重置生产 history；Stage 2/5 |
| `addons/inspector/**`：Inspector、LiveProfilerStore、ViewModel、Shell、LayoutModel、panels/charts/CSS | DELETE | `addons/devtools/` 被动 UI | 切换时删除全部旧 owner/entry；允许择取普通 DOM/CSS 代码，不保留旧身份/模式；Stage 2 删除、5 形成完整 UI |
| `addons/debug/RendererDebugConfig.ts` | DELETE | 显式 DevTools options/control/view | 未发现活跃接线，也不据文件存在推断其曾是已接线公共能力；Stage 2 |
| `debug/RenderDebugView.ts` | REFACTOR | 唯一 view descriptor/真实 capability | 可保留有价值 enum 数值作内部 identity，不保留虚假 supported；Stage 2 关假能力、5 完整接入 |
| `index.ts` 公共 profiler/history/phase/capture/Inspector types | DELETE + EXPORT new | 明确生命周期的新 DevTools types | 不导出 deprecated bridge；Stage 2 一次 public break |

`GpuFrameCounters.ts` 当前 payload848B，存在退休洞。它是内部 ABI，不是新 public catalog。
本轮重构不为“清爽布局”同时重排所有 shader offset；Stage 2 保留活 producer 的真实 offset，Stage 3 删除失去所有消费者的项/代码。
若必须更改布局，producer/shader/CPU decode/绑定/测试在一个单元一起切换，不能用兼容 buffer 混写。

## 4. Migration Matrix：域 producer / 资源 / 调试视图

| Current owner / 文件 | Action / 新接法 | 不能丢的语义 | 阶段 |
|---|---|---|---|
| `render/features/VisibilityFeature.ts`、`render/passes/PackedVisibilityPass.ts`、`render/HierarchicalWorkGenerator.ts`、`render/MeshletWorkCandidate.ts` | 接 graph/native scopes，复用真实 header/counters | main/shadow、ordinary/Product 的写域、overflow、validator consumed 区别 | 2 接 sink，3 补语义 |
| `shaders/hierarchical_work_generation.ts`、`meshlet_work_compaction.ts`、`virtual_geometry_work.ts` | 按 profile producer map 注册；可选组才写诊断 counters | 不改正式遍历/LOD/展开/队列算法，不暗中增全时 atomic | 3 |
| `render/passes/VisibilityCounterPass.ts` | Capture-only validKeyPixels reducer | 不再输出假 shadedPixels；完整图资源声明 | 2 停假能力，3 新名与验证 |
| `render/surface/NativeExecutionBins.ts` | 复用 scratch/header，Capture bounded queue reducer | 32B metadata/12B record、lane mask、实际 bins/windows、无损容量 | 3 |
| `render/surface/SurfaceV4.ts`、NativeRasterWorkPartitions / NativeVisibilityPass | 显式 native boundaries + route/issued command facts | fused opaque、native shader/indirect、原 pass grouping | 2/3 |
| `render/lighting/LocalLightWorkGenerator.ts` | header / 容量/工作 metrics | allocated 与实际 light evaluations 区别 | 3 |
| `render/vsm/VsmDepthBoundsPass.ts`、`VsmAtlasRasterPass.ts` | copyGpuCounter 迁新 sink | invalidated/dirty/selected/pending 的真实生产位置 | 2 |
| `render/vsm/VsmResources.ts`、VsmAllocatePagesPass / Residency / PageState / sampling publication | 按 buffer header 加选中 copy/摘要 | generation、raw/admitted、miss、raster complete status、单 compute 分配阶段 | 3 |
| `render/vsm/VsmSettings.ts`、`shaders/vsm_sampling.ts` | native debug modes 与真实 control | point/stable-pcf/soft-pcss，不能以工具名恢复旧 filter | 5 |
| `render/ao/**`、`shaders/xegtao_*` | actual scopes/产品；可选 reducer | scalar AO，无独立 AO history；保留源 profile | 3/5 |
| `render/reflections/SssrRuntime.ts`、SssrAbi / shader | lobe-safe count copy、scopes/真实 debug outputs | 两 lobe/每次 clear/indirect、原 reprojection/denoise | 3/5 |
| `render/temporal/NativeTemporalV2.ts`、FSR3、radiometry/bloom/sky | scopes/owner facts/选中 reducer | history commit/abort/reset、HDR 与分辨率合同 | 3/5 |
| `render/environment/PhysicalEnvironmentRuntime.ts`、`gpu/GraphicsContext.ts::encodeFrameMaintenance` | frame-owned scope，graph pass id=null | graph前GPU工作不能漏计或伪装成邻接graph node | 2 |
| `render/gi/**`、SCGI query/gather | 真实独立 scope 与 Surface 中语义关系 | 不将跨域关系重复求和、不动正式 feedback | 3/4 |
| `gpu/GeometryPageStreamingRuntime.ts`、`GeometryDemandReadbackRing.ts` | KEEP production ring；消费时附源关联/廉价摘要 | reserve/commit/cancel、epoch、completion、主/影 feedback 完整性 | 4 |
| `gpu/VirtualGeometryResidency.ts`、TextureResidency | 增量摘要代替重型 evidence 每帧遍历 | live/admitted/resident/retired 与上传/eviction 真实 owner | 4 |
| `gpu/VirtualTextureResidency.ts`、VirtualTextureFeedback | KEEP；同一正式反馈事实接 Store | desired/admitted/ready、pinned/tails/pages、主/query、reload/rescue | 4 |
| `gpu/GraphicsContext.ts::gpu_memory_usage/memoryEvidence` 与 owner evidence 聚合 | MIGRATE + DELETE diagnostics aggregation | 正式 owner evidence 可保留给生产/验证，但 UI 不走该聚合副本 | 4 |
| AO/SSSR/VSM/sky/post 等 raw resource create owners | 接共享账本实际 create/retire/release | borrowed 去重、失败回滚、fence retirement、device loss | 4 |
| `render/passes/RenderDebugViewPass.ts`、`shaders/render_debug_view.ts` | 只暴露真实产品；补选中 debug-only outputs | 全写域、资源声明、恢复正常图后退休 | 5 |
| `gpu/GpuNativeMaterialScene.ts`、`shaders/native_surface.ts` 的 costSlice | KEEP experimental kernel / REFACTOR selection | 保留防DCE/真实variant语义与G默认，删除底层URL读取；Q0不复活 | 2迁配置，3登记实验 |
| `render/vsm/VsmReceiverDemandPass.ts`、`shaders/vsm_receiver_demand.ts::vsmReceiverDemandDiagnosticWgsl` | KEEP optional experiment / REFACTOR acquisition | 保留predicate/projection/两barrier/统计含义；预算、采样与source统一，不进production时间 | 2迁配置，3闭合producer |

## 5. 直接消费者闭包：删除不只改被删文件

下列文件在全树扫描中出现现有 API/类型/字符串注入；Stage 0 开工时需重新扫描新增引用。
这不是要求一口气运行全目录测试，而是防止 owner 切换后漏接生产/验证端。

### 5.1 Package / build

- `OEngine/src/index.ts`：FrameProfiler、GpuFramePhase、ProfileHistory、旧 snapshots/metrics/capture、SurfacePhaseTiming 等 exports 同批撤销；ResourceAccounting 改新位置；新 public types 写清生命周期/性能/错误。
- `OEngine/package.json`：删除 `./addons/inspector`、CSS subpath，增加 `./addons/devtools` 可选 UI；无 engine import 的 tweakpane/@tweakpane/core 依赖移除。
- `OEngine/vite.config.ts`：删除 inspector entry、CSS emission 和硬编码 inspector distributableExports mapping，替换新 UI/CSS；不能只改源码 exports。
- `OEngine/package-lock.json` 以及实际 workspace lockfile 同步真实依赖变更；`examples/package.json`、`examples/yarn.lock` 的示例控件依赖独立判断，不能机械全删。
- `tools/test-build.mjs`：确认新源码入口可编译、旧 artifact 不再输出；本轮扫描没有发现必须保留的旧 profiler 特殊构建 owner。

### 5.2 Examples / tools / validation hosts

| 文件 | 旧消费者内容 | 新消费方式 / 时点 |
|---|---|---|
| `examples/integrated/dungeon-warkarma-texture-compression/main.ts` | profiler 配置/history、performance host、诊断查询 | Stage 2 改统一 Live/Capture/Store API；Stage 6 用作实景 |
| `examples/integrated/bistro-texture-compression/main.ts` | profile/history/cost evidence | 同上，不能再自己拼 Surface regex totals |
| `examples/integrated/surface-cache-gi-lab/main.ts` | FrameProfileSnapshot import、订阅 | FrameKey/revision 只读查询/源关联；不建本地 history |
| `examples/integrated/xegtao-lab/main.ts` | profiler 配置/last timing | 新 scope 查询与真实 AO capability；不恢复旧 AO history counters |
| `examples/modules/sky-atmosphere/main.ts` | profiler/diagnostic stats | 同源 Store 查询，startup jobs 可独立显示 |
| `examples/modules/hello-hdr-gltf/main.ts` 及启动证据 UI | startup/preparation 观测（非旧 profiler history） | 保留正式准备流程；Stage 4 改读新 jobs/checkpoints，不能把 wall time 塞首帧 |
| `validation/cases/texture-compression-acceptance/main.ts` | profiler history 与 metrics | Stage 2 新 capture；保留原容量/质量断言 |
| `validation/cases/geometry-scale-acceptance/run.ts` | GPU/CPU profile snapshot | 新 source metrics/capabilities；普通/Product 不再用伪 consumed0 判错 |
| `validation/cases/renderer-cpu-host/measure.ts` | monkeywrap profiler/history | 改用公开 boundary，CPU 外部基准不依赖旧 profiler object |
| `validation/labs/virtual-product-observer/main.ts` | configure、recovery observation | 新 session/epoch/ticket；保持恢复与生命周期验证 |
| `validation/labs/bistro-cost-map/capture.mjs` | old capture/config/history | Stage 2 接新 capture；实景 cost maps 要标 measured/modeled |
| `validation/tools/run-dungeon-performance.mjs`、`write-dungeon-performance-report.mjs` | 性能 host/history 字段或旧报告标签 | 运行入口迁新 schema；旧报告保留原格式/历史，不篡改历史数字 |
| `validation/tools/run-geometry-startup.mjs` | 源码字符串注入锚定 renderer.profiler | 删除 brittle 注入，使用 jobs/startup seam |
| `tools/diagnose-bistro-scheduling.mjs` | 生成的浏览器脚本使用 record/configure/history | 同批改公开 Capture API，不把字符串脚本漏出扫描范围 |
| `validation/tools/dungeon-gpu-audit.mjs` | 自建资源/编译调用历史，regex label归因、descriptor usage修改、temporal/query/header/coverage readback | Stage 2从active performance runner撤销其统计/原型拦截，读新capture；原独立像素/正确性验证迁明确fixture，不能把paused submit搬入Runtime |
| `examples/integrated/dungeon-warkarma-texture-compression/vite.config.ts`、`validation/tools/run-dungeon-performance.mjs`、`tools/gpu-oracle/registry.mjs` | 诊断build flag、nativeCostSlice/vsmDemandDiagnostics与audit helper注册 | build flag可保留为实验能力裁剪；配置由宿主一次显式传入并记capture，去掉底层URL读取；registry迁有效oracle入口 |

当前没有发现 examples 中实际创建旧 Inspector 的调用，但 package 暴露使它仍是公开能力；删除是明确 API break，不能误称“从未存在”。
示例场景的 HUD/FPS 可以保留布局；涉及 renderer diagnostics 时必须读同一 Store。
纯宿主 RAF cadence 应明确标为 host cadence，不能冒充 GPU frame ms。

### 5.3 Tests / oracles

| 现有文件 | 操作 | 必须留给新 owner 的语义 |
|---|---|---|
| `OEngine/tests/unit/gpu-frame-timing.test.mjs` | 迁有效用例，删除 GPUPerformanceTimer/旧 FrameProfiler 表示测试 | query resolve、ring忙/失败/清理、异步错序与容量 |
| `OEngine/tests/unit/native-surface-timing.test.mjs` | 删除 regex phase 假设、改 scope关联 | native scope coverage，融合内部不伪造独立耗时 |
| `OEngine/tests/unit/framegraph-executor.test.mjs` | 迁旧 profiler seam | parent context、exception finally、拓扑复用、资源退休 |
| `OEngine/tests/contract/performance-diagnostic-shaders.test.mjs`、`tests/oracle/performance-diagnostic-gpu.mjs` | 保留并迁costSlice防DCE/predicate与VSM真实aggregation测试；不误删为旧profiler测试 | G默认/退休Q0、完整winner谓词、barrier与实际publication计数；不把实验结果当生产分项 |
| `OEngine/tests/unit/gpu-queue-evidence.test.mjs` | 迁隐式 profiler seam，补 upload bytes/issued 语义 | submit 失败、TypedArray/ArrayBuffer/DataView offset-size 单位、texture region/layout |
| `OEngine/tests/contract/packed-render-world-contract.test.mjs` | 迁 FrameProfiler 构造/数据读取 | 真实 packet/publication 契约，不拿 profiler 旧结构当断言 |
| `OEngine/tests/oracle/frame-timing-gpu.mjs`、`framegraph-lifecycle-gpu.mjs` | 迁真实 timing/lifecycle 宿主 | feature分档、query/issued frame关联、submit前后异常 |
| `tests/oracle/final-pixel-solar-gpu.mjs`、`final-pixel-phase1-gpu.mjs`、`ibl-publication-gpu.mjs` | 迁计时/账本 import | 颜色/HDR/publication/readback 原语义不删 |
| `tests/oracle/native-material-bindings-gpu.mjs`、`native-surface-integration-gpu.mjs`、`local-light-work-gpu.mjs`、`vsm-shadow-resolve-gpu.mjs` | 迁数据读取和 capability | 材质/Surface/VSM真实生产输出与生命周期 |
| `tests/oracle/geometry-scale-production-gpu.mjs`、`native-surface-acceptance-gpu.mjs` | 迁旧 timing/counter 字段与 report 口径 | 实际工作、真实 scope、source profile 与容量不减 |
| `tests/oracle/scgi-estimator-gpu.mjs`、`scgi-transaction-gpu.mjs` | 迁账本/资源/诊断引用 | estimator、abort/retry、唯一生产 owner |
| `tests/unit/direction-a-pipeline-squeeze.test.mjs`；`tests/contract/` 下 frame-geometry-arena、frame-instance-transforms、frame-vertices-owner、fsr3-frame-lifetime、geometry-query-instance-snapshot、native-temporal-pull、packed-shared-geometry、query-material-publication、scgi、texture-residency、virtual-texture-residency | 精确迁 shared ResourceAccounting import /必要 seam，不扩大无关重写 | 原容量、数值、retire/reset/loss 断言 |

表中 oracle 简写路径均位于 `OEngine/`；列出的文件已核对存在，后续按开工时真实引用更新，不建立假入口来满足旧文档列表。
新关键测试应集中在已有 unit/oracle seam，用小型真实 GPU 输入→输出；不制造完整 mock renderer/fake FrameGraph。
不为旧 ABI 测试恢复 production compatibility layer。

### 5.4 ResourceAccounting relocation 的完整直接 import 范围

除第 3–5 节已列的 UI、index、query 与 tests，以下当前源码直接 import 旧账本路径。
Stage 2 同批只改依赖位置/必要签名，Stage 4 才集中修账本语义与覆盖；不能因移走文件漏 consumer，或在旧路径保留 re-export 兼容层。
下列路径相对 `OEngine/src/`：

| 目录 | 当前直接消费者（文件名均含 `.ts`） | 操作 |
|---|---|---|
| `gpu/` | GPUBufferAllocator、GPUTextureAllocator、GPUStagingBufferAllocator、GPUTextureContext、GpuAuthoredEnvironment、GpuAssetStore、AppearanceStaticResidency、GeometryQueryTransforms、GeometryQueryInstanceSnapshot、GeometryQueryCoverage | 迁 shared ledger import；保留物理 create/release/borrowed 语义 |
| `gpu/` | GpuScene、GpuRenderWorld、GpuQueryMaterialPublication、GpuNativeMaterialPublication、NativeMaterialProducts、TextureResidency、VirtualTextureResidency、VirtualTextureFeedback、GraphicsContext | 同批迁 import；资源事实仍归各实际 owner |
| `render/` | FrameInstanceTransforms、FrameGeometryVertices、FrameGeometryArena、TemporalOcclusionWork、ShadowTileDomain、ShadowMeshletBounds、MeshletWorkCandidate、HierarchicalWorkGenerator | 不为诊断更改正式 page/work/history 生命周期 |
| `render/gi/` | ScgiRuntime、ScgiQueryScene、ScgiQueryGeometry、ScgiQueryBlas、ScgiQueryArena、ScgiGather、ScgiBvhBuild | 保留 query/gather allocation 与 fence |
| `render/surface/` | SurfaceV4、SoftVisibilityRasterPass、NativeVisibilityPass、NativeRasterWorkPartitions、NativeExecutionBins | actual scratch/shared input 生命周期不变；归属不得双算 |
| `render/vsm/`、`render/lighting/` | VsmGeometryRaster；LocalLightWorkGenerator、FinalPixelLightingPublication | 迁依赖，保留原资源 retire |
| `render/temporal/`、`render/passes/fsr3/` | NativeTemporalV2、NativeTemporalSeed；Fsr3UpscalerRuntime | 保留 history reset/resize/abort/recovery |

`debug/GpuReadbackRing.ts`、`GpuFrameCounters.ts` 等同目录相对 import 也随 ledger relocation 修改，不能只搜绝对字符串。

## 6. Stage 0 — 基线与切换准备

**Goal**：把本轮审计变成可执行切换清单与对照，避免“重构后才发现旧报表数据有误”。

**Main Changes**：实施开工时确认 HEAD/dirty、实际 adapter/browser/features、原模式与启动/渲染配置；重跑精确 imports、constructor、字段、generated-script 字符串扫描。
选定 Spec 的新目录/公共 API，给现有 query/readback/ledger 标清唯一 owner；按实际 graph/scopes 数算 Store/query/counter 上限。
保存旧 capture/画面/故障原件作为历史输入，并标注已知身份、归因和 capability 缺陷。
基线优先 Dungeon/Bistro 与一个小场景；只做可重复的必要 baseline，不提前全套 benchmark。

**Delete**：本阶段不改 production owner，不抢先删除尚有 consumer 的底层机制；撤掉文档中的“有名字就支持”假设已经在本轮 Spec 完成。

**Migration**：明确旧 reader 需要的最小新 query/capture 能力，作为 Stage 1 闭包范围；不用临时 LegacyAdapter 保持工具接口。

**Validation**：源码扫描、资源/工作成本计算、当前最小实际场景是否能启动、固定视角/配置是否可复用。
实际 baseline 结果见下，不把此前其他模块测量改名为 DevTools baseline。

**Exit Criteria**：所有活跃 writer/reader/package 入口列明；容量可协商；原缺陷/原失败保留，测量条件可复现；不要求旧 profiler 自证数据正确。

### Stage 0 实施结果（2026-10-26，完成）

- 开工 HEAD `29ee355263d0cd92a2b9a7c454d60d359ea9b539`；重新扫描 src、examples、validation、tools，37 个源码/宿主/工具命中文件保存在 `.local/devtools-stage01/consumers.txt`，第 3–5 节仍是 Stage 2 全闭包清单；命中不是 37 个独立 owner。
- baseline 使用本 checkout 的 Vite、Chrome `155.0.8059.86` headless、1920×1080、DPR1；本地 NVIDIA GTX 1650 Ti 4GB / driver `581.42`。初始读到温度82°C/P0，不满足正式稳定性能条件，不据此声称 overhead 或性能改善。
- 小场景 `/modules/hello-hdr-gltf/` 成功显示，无 page error；首个完成帧标记约9573ms、textures-ready约4803ms、material-pipelines-ready约8696ms、首帧编码约11.26ms。它们是启动/host 观测，不是 GPU execution time。
- Dungeon `/integrated/dungeon-warkarma-texture-compression/?performanceCapture=1` 采用 demo 默认固定视图/真实离线产品。corrected baseline 等待 `report().renderState.frame > 3` 且 `report().load.refinement.phase === "view-settled"` 后收集24个旧 profiler 样本，约15.0s结束；firstUseful约8550ms、fullQuality约10318ms。33个 executable graph nodes，84–85个旧 intervals 中实际 native pass scopes 为69–70，其余包括 marker；旧标签、frameIndex归属和counter能力不作为正确性依据。
- 原脚本误读 `report().frame`，场景已运行却等满240s；原失败保存在 `.local/devtools-stage01/baseline.json`，修正脚本/结果为 `baseline-retry.mjs` / `baseline-retry.json`。两次结果和截图均保留，不把脚本错误改写成引擎超时。
- 当前样本 query readback 为1344B（84×16），counter采样帧为2208B（85×16+848）；记录原模式 full、CPU scopes、counter interval4与原 features，不能把混合粒度误称全是 native scope。

**容量与 Cost Card（显式示例，不是 runtime 默认值）**：`H=120,C=32,S=128,M=256,J=16,observations=16,topologies=8,configurations=16,directoryBytes=1MiB,B=64MiB`。
实际 `storeAllocationBytes()` 计算44,930,368B保守payload预算，平坦 typed arrays 为3,373,184B；JS对象头、GC/allocator和字符串编码临时内存不可冒称精确heap上界。
128 intervals仅覆盖本次69–70 native scopes配置，不承诺其他route/window/profile也够；每device三个query slots按 `3×S×32` 为12,288B resolve/staging，QuerySet底层内存 unknown。
若读取完整旧848B内部header，三个staging为2544B；不因此将所有ABI字段标为supported。
新核心不新增shader、ALU、sample、atomic/barrier、dispatch或submit；选中GPU计时每native scope增加2queries、16B resolve和16B readback，counter copy按固定payload计费。0/50/100%采样对应被选attempt的0/一半/全部请求，不声称浏览器时延线性；busy/drop时不扩容。
baseline不是新机制break-even测量；Off/Live/Capture扰动与正式同条件P50/P95仍归Stage 2接线及Stage 6集成。

## 7. Stage 1 — 新核心闭包（尚不接生产）

**Goal**：实现足够让全部直接消费者切换的唯一数据模型与异步机制，不能只做空接口。

**Main Changes**：

- `devtools/FrameIdentity.ts`、`FrameStore.ts`、`DevToolsRuntime.ts`：independent admitted-attempt serial、epoch、Store generation、版本化 typed records；bounded Live ring/capture slots/jobs/topology/config。
- `MetricCatalog.ts` 与 scope descriptors：静态数值 ids、完整 status/value invariant、profile capability、sourceFrame/observation 分开；不引入通用 registry 框架。
- 将现有 query/readback 的算法机械抽取/重构为新核心可用实现；准备固定页/slot/query预算、完整 ticket、BigInt duration、map settlement/late cleanup。不复制第二份 ring/timer。
- `Capture.ts` / `CaptureSchema.ts`：preparing/warmup/record/drain/finalize、Store保留句柄、bounded deadline、最小 JSON 解析/导出与 frame/metric/catalog/config 完整引用。
- 最小只读 API：mode/profile、frame selection/query、dirty revision notification、capture start/stop/release/export；无 UI 依赖。
- 资源账本 neutral relocation 准备与 queue issued token 类型；不修改正式 publication/fence 算法。

这里“未接生产”指新 runtime 还不 authoritative；机械改底层共享代码时所有旧 consumer 必须仍走同一实现，不能 copy 一套 `NewGpuReadbackRing` 再留旧类。
若原签名无法共存，允许 Stage 1–2 作为一个连续工作单元暂时断链；不为阶段提交点造 bridge。

**Delete**：随抽取删除已无引用的同义 helper/复制实现；尚有 production consumer 的旧 FrameProfiler/Inspector 在 Stage 2 一次删除。

**Migration**：保留原 query slot state、resolve layout、ring full drop、mapped data copy/unmap、失败和 destroy 语义；不是新造一套 GPU timing 算法。

**Validation**：集中做 identity 与 Store 独立语义检查：

- 相同 rendererFrameIndex 的 abort/retry、乱序多帧回包、重复 callback、mode变化、旧epoch、slot复用；都不能 patch 错帧。
- capture stop 后旧帧可 drain，deadline 后字段终态，物理 mapping slot 不被提前复用；Live 继续写不改变已保留 capture。
- 无 timestamp feature、query pages满、map reject、device loss、dispose；无 wait/额外 submit/无界分配。
- 新 JSON roundtrip 包含全部 status；available/null非法组合被拒绝，引用断裂/重复 key/oversize 被拒绝。
- 最小真实 GPU query/counter 输入→map→源 FrameKey；GPU 作业串行，不能以 fake GPU 证明 WebGPU 行为。

**Exit Criteria**：新核心能处理完整事务与旧消费者所需最小数据，不只是通过类型检查；生产未切换或已开始连续 Stage 2，绝不双写诊断事实。

### Stage 1 实施结果（2026-10-26，完成）

| 源码 | 已落地责任 |
|---|---|
| `devtools/FrameIdentity.ts` | session/deviceEpoch/独立attemptSerial与slot generation；renderer index和issued serial是上下文，abort/retry不复用诊断身份 |
| `devtools/MetricCatalog.ts` | 静态metric/scope描述、numeric索引、profile capability、组采样；timestampEveryAttempts可独立于counter采样 |
| `devtools/FrameStore.ts` | 唯一可变typed列；H+C有界slots、u64/raw timestamp独立列、pending计数、sample serial/producer/issued校验；不公开可变Store |
| `devtools/DevToolsRuntime.ts` | 唯一writer；Off惰性分配、事务/提交/晚到结果、只读按需snapshot、合并revision通知、版本化topology/config/job/observation、device更换/dispose |
| `devtools/Capture.ts`、`CaptureSchema.ts`、`CaptureValidation.ts` | 准备/成功提交warmup/录制/异步drain/终态；只保留Store handles；固定schema1 JSON流式逐frame导出与严格冷解析 |
| `devtools/GpuTimingRuntime.ts` | 使用现有GPUFrameTimingRing；native pass边界，无marker/regex；逻辑deadline后仍完成物理map/unmap |
| `devtools/GpuMetricReadback.ts` | 使用现有GpuReadbackRing；固定u32/f32/u64 ABI解码，完整source receipt与issued身份，逐attempt累计readback预算 |
| `debug/GpuReadbackRing.ts`、`GpuFrameCounters.ts` | 原ring单机制补完整receipt/issuance、exact ticket与generation、map/observer错误分离、retired清理；848B v30 ABI不重排 |
| `framegraph/GPUFrameTiming.ts`、`GPUTimer.ts` | 同一分页query后端支持cold prepare固定页预算/native模式；满槽drop，已issued session不得abort释放，全部map settle才复用/销毁；保留旧调用端尚在使用的模式直到Stage 2 |
| `src/index.ts`、`devtools/index.ts` | 导出新最小公开API和生命周期类型；没有导出可变FrameStore/CaptureSession，也没有LegacyAdapter |

**所有权与边界**：RendererCore、FrameCoordinator、FrameGraph/queue production seam、Inspector、examples和validation消费端均未切换，新Runtime未被生产实例化/双写。底层query/readback是原位重构，不是第二套机制。
ResourceAccounting仍在原物理账本owner，neutral relocation的全部imports已在第5.4节列出，实际移动和coupling删除在Stage 2一起完成，不预建重导出兼容层。
queue issued token已提供类型/校验；本阶段oracle在真实submit返回后绑定，生产queue seam的serial生成、同步submit失败与submit后回调异常接线仍属Stage 2。

**模式/内存实际合同**：Off不新建frame样本，不读frame clock；已申请结果可drain，未保留Live记录和动态引用清除。无Capture时Store释放；有Capture时同一H+C数值缓冲池保留到release，`capacities.reservedTypedArrayBytes`如实含空Live前缀，不做packing/copy或第二Store。
Capture停录后Live可以继续，Capture只保存handles及不可变目录版本；prepare/warmup/record/drain各有有限deadline，runtime自有一个timer，停止渲染也能终态化。GPU资源关闭由调用方拥有的现有ring负责，Stage 2把模式变化与生产composition接起来；CPU逻辑超时不提前释放物理map槽。
目录、job、observation、profile与导出byte预算显式有限，超限拒绝且回滚；调用方须将诊断容量失败转为诊断缺口，不能截断生产工作。未实现无限目录积累或自动轮换，后续接线按有界会话准备目录。
snapshot/JSON/目录版本冻结是显式冷读取或低频登记成本；frame写入不构建不可变对象树。每attempt仍有少量handle/ticket对象，未声称Live零分配或零GC。`exportJsonChunks()`逐frame物化；`captureDocument()`是明确会物化整份JSON的冷便利API。
Controls/experiments/reducers、TraceExport/Compare/UI与整 Renderer overhead 尚未交付，分别归Stage 3–6。

**集中验证**：

- `npm run build:test`：新鲜TypeScript测试产物构建通过；`npm run typecheck`通过。
- `node --test tests/unit/devtools-runtime.test.mjs tests/unit/gpu-frame-timing.test.mjs tests/unit/gpu-timer.test.mjs`：27/27通过，其中13项新runtime语义测试；包含abort/retry、乱序/重复/slot复用、Off drain、capture/Live并行、空闲timer超时、device epoch、所有终态/u64、JSON损坏/引用/容量、CPU嵌套、通知异常与旧session迟到写入。
- `node tools/gpu-oracle.mjs devtools-core --json`：真实硬件WebGPU通过。相同renderer index4、attempt1/2/3、issued1/2/3精确回读3/11/29；u64为`2^63+signature`，未经JS浮点截断。每frame2queries、0marker、16Bheader+16Btimestamp；fixture预备3slots×4intervals的buffer为384B。
- query/counter各满槽drop1次，无扩容；保留Capture不被后续Live覆盖；secondary真实device不启用timestamp-query时unavailable且query分配0；销毁secondary device使pending map实际reject，旧epoch保持终态；retire/destroy后账本0B，validation/device错误为空。
- 新鲜GPU结果 `.local/devtools-stage01/gpu-oracle-closed.json`，source SHA256 `d86f2e0048dc48d6004d90ae3f26a2cea73b51182cc0ff94a1c95ecb2f07ca78`，oracle SHA256 `3095ab61331e1f41ef949b38af674a6946a0d815b9a305eaeba52d1a0beb9b7b`。`.local`是本地忽略的原始证据，不是已提交可复现产物；命令、fixture与合同测试在源码中。

**退出结论**：Stage 0–1关闭，停在Stage 2前。未运行新DevTools整Renderer接线、package UI build、画质/同条件P50/P95或正式性能资格；这些不是本阶段组件oracle的结论。

## 8. Stage 2 — 全闭包 Hard Cutover

**Goal**：新 Runtime 成为唯一权威；在同一架构单元结束时不存在旧数据系统或公共兼容层。

**Main Changes**：

- `RendererCore`/`FrameCoordinator`：admitted begin/end、abort vs submitted-with-error、config/temporal/output context 与 issued serial；移除 coordinator samples，使用原 completion fence 发观测，不再新建 fence 链来 profiling。
- `GpuQueueEvidence`：显式 command/job identity 与 issued serial；同步 submit 失败、异步 validation、unframed upload/one-shot 不挂错帧。
- 修正 upload metrics 单位：TypedArray offset/size 乘元素宽度，ArrayBuffer/DataView 按字节；texture 根据 block/extent/layout 区分 logical bytes 与 source footprint，仍标 host-requested。
- `ShadeGPUCommandContext`：去通用 Proxy，native pass begin注入 scopes；保持 finish前resolve、submit后fence/publication/cleanup次序。
- `FrameProgramLowering/FrameGraph`：stage/pass/owner/role metadata、一次 topology 注册、execute parent context；有限 structural diagnostics variant，不按采样帧重编图。
- 所有 raw encoder `beginComputePass/beginRenderPass` 真实调用点迁移到同一显式 scope seam，包括 Surface bins/shading、hierarchy、VSM、SSSR、AO、SCGI、temporal/post；不靠漏计省 overhead。
- graph前的maintenance/PhysicalEnvironmentRuntime也接显式scope；其physical parent为frame/job，不编造FrameGraph pass，envelope必须覆盖真正边界。
- `GraphicsContext`/ViewContext/VSM counter writers 和 pipeline/cache observers 接新 sink；ResourceAccounting 移中立层且所有 imports 同批改。
- 活跃 examples、validation、tools、benchmark、tests 用新 Runtime/Capture/Store 读写；基本 UI shell/overlay 可只显示新数据，不保留旧 Inspector 数据模型。
- package/build/index 同步撤销旧 exports 与产物；旧统计策略保留为离线函数，统一 percentile 语义。
- 诊断实验配置集中从宿主传入；去掉GpuNativeMaterialScene/VsmReceiverDemandPass自读URL。退出dungeon-gpu-audit私有资源/编译历史的数据链，保留必要独立oracle入口；production默认G且无VSM额外诊断输出。

**Delete**：本阶段删除第 3 节列出的 FrameProfiler、ProfileHistory/ProfileFrame/ProfileSpan、旧 Metric/Registry、GpuFramePhase、SurfacePhaseTiming/GpuTimingCost、旧 PerformanceCapture/错误 trace exporter、GPUPerformanceTimer/GPUStatisticsHistory、`addons/inspector/**`、RendererDebugConfig。
删除旧 Benchmark capability 表/独立 measuredFrames history、Renderer.vsmTimingDiagnostics 错误归因与 legacy profiler API。
不把这些 DELETE 延至 Stage 6。

**Migration**：原有真实 metrics 可迁，能力不明/假值必须撤销并显式 unavailable；所有旧 API 使用者一次破坏性迁移，不导出 deprecated aliases。
不关闭 production Geometry/VT readback，不改 temporal history 或正式算法；diagnostics Off 的额外 counter/scan 节点才移出。

**Validation**：typecheck、shader compile/必要 targeted oracle、package build:test，集中检查：

- 三条帧路径：普通、empty、pre-submit abort/retry；以及 submit 后 observer throw、恢复换 renderer/device。
- FrameGraph topology 复用与变体改变、culling/side-effect、native scope 对 node 和 occurrence 的覆盖；copies/clear 等未计 GPU work 必须显示缺口。
- 多 submit 类别不会串帧，serial不以frameIndex替代，原资源 fence 没被诊断改变。
- settled Off 无新诊断 query/readback/scan/history/Proxy；正式反馈仍工作，UI不加载可渲染。
- Off drain 后只有生产资源和显式保留 capture 仍占用；DevTools 独占GPU资源正常retire/release，不能因逻辑超时提前复用mapping槽。
- new Capture 最小导出、每个活跃消费宿主至少执行一次其新 API 路径；不必此时跑完整场景性能资格。
- 全树搜索旧 imports/fields/modes/entry/字符串脚本无生产残留；历史文档/报告中的文字不能误判为 production owner。

**Exit Criteria**：`Old system OFF / New system authoritative`；编译与直接接线成立；所有旧 owner 已删；无桥、无双写、无第二 history；必要的新identity/query/ring测试通过。

### 8.1 实施结果（2026-10-27）

本阶段以 `29324ddc` 的 Stage 0–1 闭包为起点，一次切换 production ownership。下列新模块各司其职，只有 Runtime 的 FrameStore 保存权威帧数据：

| 实际代码 | 已关闭的责任 |
|---|---|
| `devtools/RendererInstrumentation.ts` | Renderer 的静态 catalog/profile、诊断 GPU 资源与冷准备；不保存 history。持有同一 Runtime，模式退出后沿真实 fence/map retirement 释放资源 |
| `devtools/CommandDiagnostics.ts`、`NativeScopes.ts`、`NativeScopeCatalog.ts` | 显式 command/frame receipt、数值 scope id、topology/node/occurrence、counter copy 与 issued token。Off 直接取得原生 pass；删除通用 encoder/pass Proxy |
| `RendererCore.ts`、`FrameCoordinator.ts` | admitted attempt、普通/empty/abort/retry/submitted-with-error；command 创建/attach 失败也终结 attempt。renderer 成功帧计数与 temporal 事务保持原义；coordinator 两套历史数组已删 |
| `GpuQueueEvidence.ts`、`ShadeGPUCommandContext.ts` | 每个 queue 在 `submit()` 正常返回后分配 serial。先 resolve、后 finish/submit、捕获原 fence、再 publication/异步 download。同步 submit throw 不推进 serial；提交后 observer throw 保留已发出的 work 与 fence |
| `FrameProgramLowering.ts`、`FrameGraph.ts` | 显式 stage/owner/role、冷注册且冻结的 topology、执行 node 关联。VSM receiver 的结构诊断 key 进入 graph cache；timestamp cadence/capture id 不进入 cache key |
| 全部原生 begin 调用点 | hierarchy、meshlet、Surface、VSM、SSSR、XeGTAO、SCGI、temporal/post，以及图外 maintenance/environment 已接同一 scope seam；不创建第二 encoder/submit，也不拆 fused shader 虚构分项时间 |
| `gpu/ResourceAccounting.ts` | 原物理资源账本迁入中立层，所有 src/test/validation import 同批迁移；旧路径没有 re-export。资源语义/覆盖补全仍归 Stage 4 |
| `devtools/FrameQueries.ts`、`Statistics.ts` | 显式冷查询与 nearest-rank 离线统计；native duration sum 不冒称 elapsed GPU Frame；无 timing/未覆盖工作保持缺口 |
| `debug/BenchmarkHarness.ts`、`BenchmarkRunController.ts` 等 | 控制 canonical capture，结束后离线汇总；保留环境/场景/比较政策，删除第二 measuredFrames/history 和旧标签归因 |
| examples、validation、tools | 原 profile/history/通知入口全部改为新 Runtime/Store/Capture。`examples/shared/devtools-host.ts` 是显式 automation glue；`status()` 初始化前返回未就绪，不能意外终止等待 |

本次实际删除：`FrameProfiler`、`debug/profiling/**`（账本迁出）、`GpuFramePhase`、`SurfacePhaseTiming`、`GpuTimingCost`、`GPUPerformanceTimer`、`GPUStatisticsHistory`、`addons/inspector/**`、`RendererDebugConfig`、旧 capability 声明/trace exporter、package/index/build 旧入口，以及已无消费者的 Tweakpane 依赖。没有 legacy bridge、alias 或运行时双写。

`GpuFrameCounters.ts` 保留仍被正式 shader 使用的 848B v30 ABI。Stage 2 只接真实 VSM invalidated/dirty/selected/pending 四个 header；未选 VSM group 不选择这些 metric rows，也不创建 counter buffer/readback；选中但无 producer 执行明确 `not-applicable`。Geometry/Surface 深层 reducer 不在此阶段补假值。正式 Geometry/VT feedback ring、算法与工作控制保持原 owner。

诊断实验从 `RendererConfig.diagnosticExperiment` 显式传入；普通 shader profile 为 G，VSM receiver 额外输出默认关闭。`dungeon-gpu-audit` 已退出活跃性能采集链，只保留独立 GPU 正确性 oracle 所需入口；固定旧 artifact 的离线报告仍是历史格式读取器，不能恢复 runtime history。Bistro cost-map 的独立 untimed entropy/kernel 断言保留，并改接实际 FirstPersonControls 与 canonical capture。

### 8.2 验证、原失败与修复

主要验证批次的生产源码 build identity：`fb21719a409d5325fc90d5a3490a37924f3e56298ef0b38e4c09966f2b90a2d2`（source SHA-256）。提交前格式整理后重新 `npm ci --ignore-scripts --no-audit --no-fund`、`build:test` 和完整 package build，最终 source SHA-256 为 `c30940b9ae67a95ae6e73c3f407cadfc0c5d7d7e6a1c0be95cbd9c420181324c`；对这一新鲜产物合并重跑下列十个 unit/contract 文件 **72/72 通过**，并重跑实际 Renderer `devtools-cutover` oracle 通过（`gpu-cutover-commit.json`）。其余 GPU / authored smoke 对应前一批次，不冒称已全部在新 hash 重跑。实际设备为 NVIDIA / Turing 硬件 adapter，Chrome 155.0.8059.86；没有据此推定具体 GPU 型号或其他设备资格。结果保留在忽略目录 `.local/devtools-stage2/`，不提交生成报告。

| 实际检查 | 结果与边界 |
|---|---|
| `npm run build:test`、`npm run build`（OEngine） | 通过；包括主库 typecheck、Vite package 与 declaration build；旧 Inspector 产物入口已撤销 |
| examples / validation `tsc -p tsconfig.json --noEmit` | 通过；机械迁移后的直接 TS 消费者接线成立 |
| 修改的 `.mjs` 与文档检查 | 52 个脚本 `node --check` 通过；`docs-verify` 为 0 finding / 72 historical warnings，`git diff --check` 通过；历史 warnings 未冒称已修复 |
| 六个定向 unit/contract 文件 | **59/59 通过**：Runtime/Store、timer ring、queue/upload 单位、FrameGraph executor、completion/admission、RenderWorld publication；没有跑全套无关测试 |
| 四个直接事务合同文件 | **13/13 通过**：command completion、submission fence、renderer submission count、view frame transaction；过时的全 scene mock 由真实 Renderer oracle 替代 |
| `gpu-oracle devtools-core` | 通过；真实 headers/timestamps、满 ring、u64、无 timestamp feature、device destruction/map failure、账本退役 |
| `gpu-oracle devtools-cutover` | 通过；实际 Renderer 普通/empty、中止与同 renderer index 重试、提交后 observer throw、topology 复用、resize、command 尚未 finish 时 Capture 独立超时、晚到 map 不修改冻结 capture、Off/On 退役、**实际 Renderer 换 device 恢复并建立新 session** |
| `gpu-oracle framegraph-lifecycle` | 通过；真实执行数值 `[1,1]`、alias/transient lifetime、node/scope 与 cache 关系；不代表完整 Surface 画质验收 |
| `gpu-oracle frame-timing` | 通过；Off/native 两模式均完成八次依赖写入并精确 readback，无额外空 marker pass；只验证后端及真实 GPU 结果 |
| Dungeon 完整 authored 离线 playground，1920×1080 | 新 Live 与四帧 Capture 跑通，四帧 complete，每帧 71 个 native GPU intervals，无页面异常；这是接线 smoke，不是正式 P50/P95 / overhead 资格 |
| AO 完整 Dungeon / SCGI lab / sky module | AO Live 与共用 validation Capture helper 的两帧实际捕获通过；SCGI 能从唯一 Store 读到 complete native sample；sky 新 diagnostics 查询可运行。Hello HDR 小场景另做启动 smoke，不据此作材质画质结论 |
| Bistro 宿主 API | 原完整 cooked 目录缺失返回404；现有旧 smoke 包 schema 不匹配。保留失败，以测试期网络路由将**现有完整 Dungeon cooked 包**作为外部输入，实际执行 Bistro 宿主 Live/四帧 Capture 全部 complete，无页面异常。此项仅验证宿主与控制/捕获接线，**不计 Bistro 原始场景通过**；没有改生产资产路径、缩场景冒称通过或运行时 cook |

关键原失败保留而非覆盖：

- 默认 profile 选择了未启用 VSM group 的 metric，真实 FrameGraph oracle 报 `Metric is outside profile groups`；已按选中 producer group 构造 metric rows，并使无 producer 的状态写入也只作用于真实 ticket。
- 实际 Renderer oracle 暴露 `temporal_jitter.frame_index` 只有 setter，读取为 undefined；改为 TemporalFabric 实际使用的 `frameIndex` 与 history revision，重试身份仍由 attemptSerial 区分。
- GPU core 最初的 fixture 将 timestamp+header 共享预算写为16B；明确改成该输入所需的32B，未放宽 production profile。
- 旧表示测试依赖 regex/旧 phase，已迁真实 metadata；RenderWorld fixture 缺当前 `uploadImages` / `preparePipelines`，只补无纹理 fixture 的最小入口，原 PSO failure、atomic publication、abort/retire 断言保留。
- `local-light-native` 扩展检查先被旧 fixture 缺显式 kernels 阻住，接入既有 pinned evaluation helper 后暴露原模式覆盖中的 `LocalLightWork target must be the complete aligned lookup segment`。保留两次失败；未改正式光照算法、缩输入或放宽断言。该旧 light-mode counterfactual 的范围/目标段修复属于对应光照验证 owner，**不宣称此 oracle 或光照性能资格已通过**。

先前失败只作历史基线保留，不覆盖或改写。按用户要求改为预先 cook 的完整离线输入，cook 得到完整 authored scene（477,591,060B、4,871,612 triangles、1,920 primitives、518 source images/521 cooked products）；浏览器不运行 WebCook。修复离线材质图装配的 cooker/consumer 语义后，三套宿主在当前工作树分别通过：`renderer-cpu-host`、`geometry-scale-acceptance`、`texture-compression-acceptance`。Texture acceptance 保留完整 Dungeon 发布、VT/geometry 收敛、影像覆盖、设备恢复和资源退休断言；冷/热画面相同覆盖，HDR 浮点汇总以绝对/相对容差比较，记录 delta 与 tolerance，不再要求跨帧 GPU 运算的浮点和逐位一致。运行报告在 `.local/validation/2026-10-27T05-33-21-913Z-renderer-cpu-host-b7ad5b88-190a-4c87-ad1e-c3e296325a4e`、`.local/validation/2026-10-27T05-34-40-217Z-geometry-scale-acceptance-ff11c01a-ebbf-45fb-84f2-208e642507f5`、`.local/validation/2026-10-27T05-38-54-293Z-texture-compression-acceptance-d49cd574-356c-4ef5-bf1d-9992d18dad39`；均为当前 dirty tree 的 diagnostic-only validation artifacts，不是性能资格或 claim promotion。
- 旧 `renderer-submission-count` 中模拟全部 scene owners 的重复 fixture 已退休；同一 pre-submit failure / retry / frame count / identity 语义由实际 Renderer 的 `devtools-cutover` oracle 直接覆盖。保留局部 empty-frame、submit 前后失败、notification 与 admission 合同；未恢复旧 profiler 或增加 fake owner 来维持旧表示测试。

**Stage 2 关闭结论**：硬切换、旧 owner 退休、完整离线数据与三个完整 validation 宿主均闭合。`renderer-cpu-host` 的 authored measurement 已产出 CPU host 分布及真实 scope/Store capture；geometry acceptance 覆盖近/远视角、扩缩分辨率、controlled device loss/recovery 和产品/资源 teardown；texture acceptance 覆盖完整 frozen Dungeon、VT+geometry 达到 view-settled、冷/热相同像素覆盖与容差内 HDR、resize、device loss/recovery 和 owner 清零。完成的是 Stage 2 接线/正确性验证，不据此宣称正式 Off/Live/Capture overhead、跨设备资格或性能改善；这些保留至 Stage 6。验证环境的 Vite 偶发无响应根因是后台残留 Vite 仍占 4178，且裸启动无 validation `vite.config.ts` 时 custom asset middleware 未加载；结束冲突进程后使用 `npm run dev` 的配置入口恢复。此前一次 typecheck 还揭示离线 helper 导入遗漏，已补并通过。

### 8.3 成本与关闭边界

Stage 2 的成本卡为实现上界，**没有同条件 Off/Live/Capture 性能改善声明**：

- Off：不创建 FrameStore/history、诊断 query/resolve/readback/counter 资源。native seam 只有显式调用与 WeakMap 查询；queue serial/生产 feedback 是独立生产责任。已有资源只在真正 fence/map settle 后退休。
- Live/Capture：query pool 冷准备3槽，每槽384 native intervals、每interval两query；resolve+readback 已知 buffer 上界 `3 × 384 × (16+16) = 36,864 B`，query implementation footprint 不计为已知字节。采样帧 timestamp readback 上界6,144B；显式选 VSM 另加848B payload、一个848B源buffer与三槽848B readback。没有新 full-resolution scan/atomic shader；CPU scope/receipt/object 与查询/UI开销仍需 Stage 6 做实测。
- Store：预协商 live/capture/frame/sample/directory 容量，按需分配；Capture 保留同一 Store handles，逻辑超时冻结不等于物理 GPU 资源可复用。JSON 保守字节上限可拒绝过大的 capture；宿主不得把 frame-slot 上限当作任意 sample/JSON 组合都可成立的承诺。
- 本轮 actual Renderer oracle 验证 settled Off 的 profiler category GPU bytes 为0。该值只表示 DevTools 专属已知 allocations 被释放，不是物理 VRAM 为0，也不涵盖未登记资源。

Hard Cutover 已生效：`Old system OFF / New system authoritative`。Stage 2 的完整宿主测量/接线验收已通过。Stage 3 仅按下一节启动域工作指标；Stage 4–6 的资源完整 coverage、controls/UI/trace/compare 与正式组合/overhead 资格没有提前完成。

## 9. Stage 3 — 工作量与解释能力

**Goal**：能从真实 scope 走到真实工作量，特别是近距离 Surface、GPU-driven geometry 和 VSM；不能只展示 ms。

**Main Changes**：逐一完成第 4 节 producer capability map；复用已有 headers，缺失项加有界、分组、可选的真实 counters/reducers。
每一项记录 source buffer/field/reset/complete domain/safe copy point、CPU解码、catalog单位/覆盖、consumer query 和成本。
Surface 读取 metadata/record masks 的 Capture reducer要在 queue复用前消费；validKeyPixels 与 issuedShadingLanes 分开。
SSSR counters 每 lobe 结束、下一 clear 前复制。VSM 联合 scope 与 raw/admitted/dirty/raster 事实闭合，sampling filter 不制造独立时间。
lighting、SCGI、AO/temporal/post 添加实际可证明的指标；没有 producer的命名直接退休。
逻辑 bandwidth/ALU 模型与 measured values 不混列，模型记录 shader/profile revision。
现有costSlice/VSMworkgroup实验内核按Spec登记altered-workload、预算与signature，复用防DCE/完整predicate语义；实验差值不能填生产scope子项。

**Delete**：删除失去 consumer 的旧counter alias、假shadedPixels/假hit-miss/静态available0、废弃shader可选字段与对应断言。
不恢复 closure/GeometryRecord/六signal来满足旧工具，不能保留“等补producer再使用”的supported标签。

**Migration**：existing hierarchy/candidate/VSM/local-light 计数保留真实含义，ordinary/Product 分开；将已有 query 阶段关联迁真实 native scope，不细分同pass dispatch。

**Validation**：对新 producer 做少量独立 CPU/oracle 小输入→真实GPU结果，含空、全可见/拒绝、混合bins/windows/lobes、overflow和reset；检查抽样开关不影响正式输出。
Material numeric/normal/HDR、LOD/derivative、VSM page correctness原语义保留，不为diag绿灯放宽容差。
用小场景确认 scope→metric 关系，不要求此阶段完整 Renderer FPS净收益。

**Exit Criteria**：UI/查询能解释真实 work 并显示全部缺口；new reducers预算有界，Live默认没有额外full-resolution诊断扫描；缺失硬件计数明确unavailable，不能宣称带宽瓶颈已证明。

## 10. Stage 4 — 资源、驻留与启动路径

**Goal**：解释内存、feedback age、missing/upload/eviction与首次加载等待，且不重复采集正式反馈。

**Main Changes**：

- ResourceAccounting 增量聚合 known logical bytes / estimated footprint / unknownCount / tracked coverage，修重复physical/borrowed、retired fence与非destroyable对象语义。
- 接入仍缺共享账本的 AO、SSSR、VSM、sky/post等实际 create/destroy/abort/loss；无实际driver bytes的sampler/pipeline不再写0。
- 删除 GraphicsContext 的 diagnostics memory聚合/旧getter消费者，UI/Capture只读Store checkpoint；详细资源列表按需。
- Geometry/VT streaming owners提供cheap summary，在已有feedback消费点附源identity/revision/complete/age；不再为观察重复readback。
- 接入现有 pipelinePreparation/texturePreparation/startup evidence 真实 job事件；separate host-call/async walltime/排队/取消，修next-frame外部metrics归属。
- `run-geometry-startup.mjs`/hello-hdr等接公开job观测，不做源码字符串注入。

**Delete**：过时重型diagnostics聚合、把delayed observation挂当前frame的getter缓存、重复pending external metrics队列、资源物理字节伪0。
production evidence若仍有真实消费者可保留，不把生产状态查询误删成Profiler。

**Migration**：保留geometry/VT反馈ring、epoch/reserve/commit/cancel与scheduler，保留实际pipeline编译队列，迁事实不迁所有权。

**Validation**：actualcreate→borrow/retire→fence→release，abort/retry、resize、device loss与double-destroy防护；聚合不负数/不双算。
Geometry/VT有feedback晚到/缺页/上传/eviction fixture，Off与On生产行为一致；job并发/失败/取消不会被归为某个后续frame。
用一个小模型重复首次加载，确认能区分network/decode/compile/upload/admission；不凭scene小就把全部慢因归给GPU。

**Exit Criteria**：声明coverage的owners确实接账本，未知明确；startup与residency可追来源/年龄；不新增production反馈ring或第二memory store。

## 11. Stage 5 — Controls、Debug Views 与 UI

**Goal**：统一开发者观察和操作界面，UI只消费事实、通过明确控制入口改变正式owner。

**Main Changes**：`addons/devtools/`采用DOM+Canvas2D，固定表格/树/筛选/折叠/图表/窗口布局；mode、frame selection、pending/late/coverage可见。
实现Spec必备面板与同Store overlay，不引入ImGui WASM或第二GPU渲染上下文。
所有control连接现有setter/command，标注effect集合和request/accepted/applied revision；验证abort不假提交。
统一RenderDebugView与VSMnative mode入口，视图capability源于真实product/binding/profile，缺失Surface产品要么补debug-only producer要么明确disabled。
选中视图声明额外资源consumer，不永久保留所有debug texture。
UI限频/dirty/可见行/隐藏停止绘制；布局/筛选是UI state，diagnostics数据不是。

**Delete**：示例/overlay中重复的renderer diagnostics poller、反射属性编辑、虚假supported view、与统一控制重复的旧engine UI绑定。
独立示例的产品说明/相机控件可保留；同名performance指标必须迁Store。

**Migration**：择取旧Shell/CSS通用交互，但禁止复活Inspector/LiveProfilerStore/ViewModel的数据所有权或旧模式。

**Validation**：控制invalid值/能力冲突/多effect/快速拖动/command/abort；debug模式开关与资源退休、恢复正常图、HDR/normal/depth视图语义。
选中旧frame后资源/streaming不随当前renderer变化；旧slot淘汰明确提示。
隐藏UI不绘图/不poll、不积压通知；断开UI后capture/drain正常完成。

**Exit Criteria**：一个控制/视图入口，所有数值有provenance/单位/状态；UI不存history，不新增render submit；真实视图与产品能力一致。

## 12. Stage 6 — 离线分析与真实集成收口

**Goal**：完成可长期使用的capture/export/compare，验证工具自身成本与真实场景解释能力，最终停在本模块边界。

**Main Changes**：补全adapter/features/limits/config/jobs/resources/debug/overhead元数据，流式JSON、CPU/GPU两时钟域Perfetto trace、offlineCompare、统一quantile和sample-quality摘要。
拒绝旧格式隐式兼容；若确需读历史数据，只做离线一次性显式转换，不进入production依赖。
复核清理全部旧残留/package artifact、无消费者descriptor/resource、废弃测试入口；更新实际实现文档和既有来源账本。

**Delete**：最后只清理本阶段替代的临时离线分析脚本/未用UI helper，不把Stage2应删系统挪到这里。
不要删除历史失败/报告，也不要为compare忽略能力/画质差异。

**Migration**：原benchmark场景/条件/evidence policy消费新capture，不重造另一个性能store；输出可重现报告而非runtime快照拼装。

**Validation**：新鲜build:test、全接线/画面、capture生命周期/JSON/Perfetto解析、组合资源上界与必要成本检查集中进行。GPU作业串行。
实景矩阵见下节；不把旧结果改名为新结果，不对所有历史测试做无关修复。
任何真实实现错误、容量失控、漏工作当场修复并重跑受影响部分；正式全Renderer性能资格延期可明确记录，不能用延期掩盖这些缺陷。

**Exit Criteria**：关键正确性与接线通过；至少一个可运行复杂场景产生完整frame→scope→work→resource解释链；Off/Live/Capture成本实际记录而非预算推断；未运行GPU/场景/设备项明确列出。
在无timestamp或目标GPU不在场的设备上不得声称其timing/显存/性能资格通过；完成可用设备验证并列缺口。
模块完成后暂停，不自动进入VT算法、GI或renderer性能大改。

## 13. 关键正确性验收矩阵

这些是必要语义，不是用mock铺满框架。可合并到少量既有测试/小oracle，阶段收口集中执行。

| 风险 | 最小输入/触发 | 必须观察的结果 |
|---|---|---|
| frame identity串帧 | A abort；B重用renderer index；B提交，A旧callback到达 | B无A数据；key不同，原ticket终态唯一 |
| query错关联 | 连续三帧不同scope/counter签名，延迟/乱序完成 | 每个值回原key/topology/native occurrence |
| ring reuse | slot全忙、第4样本、迟到/重复callback | 第4样本dropped不扩容；原slotmap完成前不可复用 |
| submit异常 | queue同步throw、submit后observerthrow、后续validation错误 | 未issued与issued-with-error分开，已提交资源不提前释放 |
| mode/resize/recovery | capture录制期间改mode/输出尺寸、换device | 旧有效pending可patch原frame；旧epoch失效不污染新device |
| capture边界 | stop后结果晚到、deadline、取消、release后回包 | retained frame drain、过期null+dropped、无第二Store、不复活 |
| topology关联 | pass cull、graph复用/替换、多route/window | localid只在topology内使用；parent正确、无regex |
| unknown/capability | no timestamp、Product未写consumed、无AOhistory、无surfaceFlags | unavailable/not-instrumented/not-applicable；不能available0 |
| GPUcounter完整写域 | 空/边缘尺寸、多lobe、overflow/reset | 原子/reset/归约符合独立oracle，Surface lanes不冒充uniquepixels |
| resource lifetime | 共享/borrow/retire/abort/loss、重复销毁 | 唯一physical计数、fence前仍占用、unknown正确 |
| JSON/trace | 全status、u64、大capture、CPU/GPU不同origin | roundtrip无损、numericcounter、无frameIndex时间/虚假clock对齐 |
| Off行为 | 诊断drain结束后持续渲染/streaming | 无新诊断工作/历史/绘图，正式feedback/admission仍工作 |

## 14. 实景验证、工作压力与瓶颈证据

主要实景：现有 `examples/integrated/dungeon-warkarma-texture-compression/`、`bistro-texture-compression/`。
专项补充：surface-cache-gi-lab、xegtao-lab、hello-hdr-gltf（启动/小场景）。
正式测量从 `validation/` 宿主驱动，示例页面提供同一真实渲染路径，不把临时日志当自动验收。

| 条件 | 必须解释 | 观测联动 |
|---|---|---|
| 远景/普通视角 | hierarchy/LOD/HZB、admitted meshlets、visibility | timing + profile正确的work headers |
| 贴近复杂模型 | 全分辨率Surface、route/bin/window、实际lane/record数 | measuredScope + issuedShadingLanes + modeled logical bytes，不能捏造material misses |
| 大量几何/材质 | 扩展随uniqueprogram/bin增长而非instances | scene输入、program/binding、command数量/indirect实际work分开 |
| 阴影压力/相机移动 | demand/admission/dirty/raster/cache与filter质量 | VSMnative时间/headers/debugview，sampling在Surface |
| streaming pressure | source feedback age、missing/upload/evict/pending | 生产Geometry/VT摘要，不重复readback |
| temporal/AO/SSR组合 | history/reset、两lobe、AO无独立history | framecontext、actualscopes/products与资源生命周期 |
| 首次加载与重复加载 | fetch/decode/compile/upload/firstsubmit/firstcomplete | jobs与frame关联；异步并行walltime不相加 |
| resize/profilechange/device recovery | 资源峰值、pending样本、旧epoch | ledger retirement+ticket+capturepartial |

分辨率记录internal/output/CSS/DPR/scale；目标检查包括1920×1080，实际不能以CSS大小代替。
GTX1650Ti4GB作为需考虑的能力/工作集档位；按真实adapter/limits/可运行组合验收，不承诺复杂大场景/全效果一定放得下。
若该GPU不可用，报告“未运行”，不能以别的GPU或更小场景冒称通过其资格。
不为让诊断性能更好看而缩最终场景、少工作、降低算法质量或把overflow丢工作隐藏。

瓶颈报告必须包含FrameKey/range、配置、actualscope时间、匹配采样work、resource/streaming状态、coverage/缺失。
例如Surface时间高且lane数/逻辑bytes随近景增加，可支持“重建带宽候选”；若无硬件traffic/独立实验，不能写成“已证明DRAM瓶颈”。
独立归因实验必须对称、固定条件，明确变化项；不将模式/视图改变带来的工作量变化当算法优化。

## 15. 成本验收方法与失败处理

固定同一device/browser、feature协商、场景/camera、resolution、admission、驻留/热状态，测settledOff、Livehidden、Livevisible、Capture。
ABBA重复，记录CPU分布/GC/分配、GPU真实scope、readback bytes/maps/年龄/drop、Store/query资源峰值、UI与export时间。
目标是知道Live比Off多多少，并核对Spec的成本上界；未有实测前不设虚构“<某ms”门槛。
query markers/reducers引入的scope可分辨；UI/browser compositing不能忽略。
关闭诊断时测量工具不得暗中重开完整instrumentation，使用外部host/GPU测量或两组同样最小oracle并标明扰动。

失败先分类：实现错误、旧表示测试退休、环境/feature不可用、未运行集成、真实性能退化。
保存原失败→定位owner→局部修复→只重跑受影响项；不吞异常、补0、放宽容差、恢复旧owner或混接新旧ABI。
所有新增reducer/counter先记录ADD/capacity再采样；为了省工作引入的优化另算0/50/100%采样收益与break-even。
若Live税高，先定位allocation、scan、query、copy、UI等真实成本，不立即加cache/proof/history或造megakernel。

## 16. 来源与本轮交付验收

本地直接复用点：GpuReadbackRing状态机、GPUFrameTiming/GPUTimer query/resolve/map、ResourceAccounting账本、真实GPU headers与productionfeedback。
外部Reference点：固定GPUWeb规范、Tracy异步query思想、Perfetto JSON导入语义、Dear ImGui交互；revision/license/具体入口见Spec第27节及[既有来源账本](../porting/next-renderer.md)。
没有引入新依赖或移植新GPU算法；不得把Reference升级为adopted或性能证明。

本轮文档交付检查：源码审计与全树调用闭包、A/B/C冲突分类、单一最终架构、早期HardCutover、逐阶段删除、真实场景/正确性/成本安排、docs验证与diff检查。
原设计审评轮次未运行完整build/GPU/实景benchmark：当时未改TypeScript/WGSL/运行时逻辑，不能用旧系统验证新设计。后续实施验证见第6–8节。
2026-10-26实际文档检查：`node tools/docs-verify.mjs`及changed检查均为0 findings、71 historical warnings；两份新authority无warning，代码围栏闭合且无行尾空白。
`git diff --check`通过；`vibe context OEngine/src/debug/FrameProfiler.ts`已返回本规范/执行计划这一对authority。
这些结果仅验证文档结构/依赖/导航与差异格式，不验证新系统实现或性能。
原设计审评轮次止于文档；后续按用户授权已连续实施至Stage 2，当前停在Stage 3边界，不自动跨模块。
