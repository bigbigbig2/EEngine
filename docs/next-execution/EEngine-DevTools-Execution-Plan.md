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
正式对称成本与全 renderer 画质/性能资格留在 Stage 6。
本计划不重复所有数据合同；身份、模式、采集状态、Store、Capture 与成本约束以 Spec 为准。
阶段表只定义范围与依赖。唯一当前工作项和关闭状态见 §6；阶段目标不是当前待办清单。

## 1. 执行策略与原子切换边界

采用七个大阶段（0–6）。先在未连接生产的代码闭包中完成新核心与必要验证，再在 Stage 2 一次切换所有 production writers/readers，并立即删除旧系统。
不保留 LegacyProfilerAdapter、LegacyInspectorBridge、双写 history 或旧 ABI→新 UI 的常驻翻译。
阶段内部允许临时编译失败；稳定边界只允许一个 authoritative diagnostics owner。
Stage 3–6 是新系统的域能力/UI/分析补全，不允许旧系统为“过渡”恢复生产连接。

| Stage | 交付范围 | 依赖 |
|---|---|---|
| 0 | 固定基线、调用闭包、切换与成本准备 | 本轮审计结论 |
| 1 | 未接生产的 identity/Store/timing/readback/capture 核心 | 0 |
| 2 | 原子切换生产端与消费者，删除旧 profiler/history/Inspector | 1 |
| 3 | Geometry/Visibility/Surface/Material/Lighting/VSM/效果工作指标 | 2 |
| 4 | 资源、Geometry/VT streaming、启动 job 诊断 | 2；复用 3 的指标语义 |
| 5 | 显式 Controls、真实 Debug Views、被动 UI | 3、4 |
| 6 | Capture/Export/Compare 与实景/生命周期/overhead 集成验收 | 3、4、5 |

**Hard Cutover 精确位置：Stage 2 完成时。**
此时 Renderer.profiler、旧 configure/live/record/deep-capture、旧 history/snapshot 通知和旧 Inspector package entry 全部退休。
所有活跃示例、validation 宿主、benchmark 与 oracle 改用新 DevTools 数据/捕获边界。
新系统可以暂未提供后续高级 reducer/视图，但必须诚实报告 not-instrumented；不能拿旧值填空。
新 Capture 最小稳定 JSON、必要读取 API 在 Stage 1 就完成，避免 Stage 2 为迁移消费者造临时 store。

## 2. 执行阶段

稳定数据合同见[System Spec](../next-design/EEngine-DevTools-System-Spec.md)。历史源码审计与旧架构取舍见[最终架构审评](../reviews/EEngine-DevTools-Final-Architecture-Design.md)；Stage 0–2 的实际实施与验证记录保留在下方。它们是追溯材料，不是当前待办。继续实施时只检查当前单元涉及的源码闭包，不重跑已完成的全树迁移审计。

## 3. Stage 0 — 基线与切换准备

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

- 开工 HEAD `29ee355263d0cd92a2b9a7c454d60d359ea9b539`；重新扫描 src、examples、validation、tools，37 个源码/宿主/工具命中文件保存在 `.local/devtools-stage01/consumers.txt`，该扫描清单是当时切换准备记录；命中不是 37 个独立 owner。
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

## 4. Stage 1 — 新核心闭包（尚不接生产）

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

## 5. Stage 2 — 全闭包 Hard Cutover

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

**Delete**：本阶段删除 Stage 0–2 迁移清单中的 FrameProfiler、ProfileHistory/ProfileFrame/ProfileSpan、旧 Metric/Registry、GpuFramePhase、SurfacePhaseTiming/GpuTimingCost、旧 PerformanceCapture/错误 trace exporter、GPUPerformanceTimer/GPUStatisticsHistory、`addons/inspector/**`、RendererDebugConfig。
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

### 5.1 实施结果（2026-10-27）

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

### 5.2 验证、原失败与修复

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

### 5.3 成本与关闭边界

Stage 2 的成本卡为实现上界，**没有同条件 Off/Live/Capture 性能改善声明**：

- Off：不创建 FrameStore/history、诊断 query/resolve/readback/counter 资源。native seam 只有显式调用与 WeakMap 查询；queue serial/生产 feedback 是独立生产责任。已有资源只在真正 fence/map settle 后退休。
- Live/Capture：query pool 冷准备3槽，每槽384 native intervals、每interval两query；resolve+readback 已知 buffer 上界 `3 × 384 × (16+16) = 36,864 B`，query implementation footprint 不计为已知字节。采样帧 timestamp readback 上界6,144B；显式选 VSM 另加848B payload、一个848B源buffer与三槽848B readback。没有新 full-resolution scan/atomic shader；CPU scope/receipt/object 与查询/UI开销仍需 Stage 6 做实测。
- Store：预协商 live/capture/frame/sample/directory 容量，按需分配；Capture 保留同一 Store handles，逻辑超时冻结不等于物理 GPU 资源可复用。JSON 保守字节上限可拒绝过大的 capture；宿主不得把 frame-slot 上限当作任意 sample/JSON 组合都可成立的承诺。
- 本轮 actual Renderer oracle 验证 settled Off 的 profiler category GPU bytes 为0。该值只表示 DevTools 专属已知 allocations 被释放，不是物理 VRAM 为0，也不涵盖未登记资源。

Hard Cutover 已生效：`Old system OFF / New system authoritative`。Stage 2 的完整宿主测量/接线验收已通过。Stage 3 仅按下一节启动域工作指标；Stage 4–6 的资源完整 coverage、controls/UI/trace/compare 与正式组合/overhead 资格没有提前完成。

## 6. Stage 3 — 工作量与解释能力

**Goal**：能从真实 scope 走到真实工作量，特别是近距离 Surface、GPU-driven geometry 和 VSM；不能只展示 ms。按单一 owner 顺序闭合，不并行铺开全域，不要求先完成全域勘察。

**Stage 3 交付闭包**：将 Spec §12–17 所属的 Geometry、Visibility、Surface/Material、Lighting/GI、VSM 与 temporal/effect diagnostics 一次作为同一连续实施批次完成。允许内部按真实 owner 顺序落地，但不可在批次中途以 production tests 验收或为测试另造/保留旧路径；所有改动必须最终收敛为唯一生产链。每个子系统仅接它实际拥有且可观测的事实；对不存在的 producer 直接给出准确的 `not-instrumented` / `not-applicable`，不为填 catalog 项制造伪 producer。

**生产闭包范围**：

- Geometry：ordinary / Product / main / shadow 按真实 production branch 分开定义 headers、写入与 reset。已完成的 Product queue bytes ordinal 修正保留；核对其余 geometry counters 的路径覆盖与 catalog ordinal。`geometryMeshletsSelected` 必须以实际 hierarchical expansion producer 判断，不能只凭 meshlet candidate shader 写入判断；建立正确 source/consumer 或明确不可用。Geometry 的 queue、overflow、invalid 与 work-produced 必须对应实际 GPU producer，非同义字段不得共用值。
- Visibility：默认 Live 不得执行全分辨率 reducer。Capture 才可选择额外 reducer，但必须准确声明它扫描的 key-validity 语义、对所有实际几何路径适用性、与正式 reducer 输出的关系及额外像素工作；不能把 Product-only 限制藏成 Geometry metric。生产 product 和读取必须由单一 graph topology/profile contract 绑定，profile 切换/恢复不得留下旧 graph 诊断布局。
- Surface / Material：若无真实 CPU/GPU product 可安全观察，不虚构 shader 子阶段时间或“miss”。只有现有 producer 队列/metadata 确有收益且能在复用前安全读取时才加入有界 Capture reducer；otherwise 准确记不可用。保留 fused pass 的真实时间 owner。
- Lighting / GI：接入已有真实 local-light、SCGI 等 owner facts；区分 capacity 与 executed work，避免 Surface parent 下 semantic child 重复计时。
- VSM：分别追溯 invalidation、allocation/admission、raster header 的来源、copy 时机、profile 请求及样本状态；只有所有 producer 成功执行时才 available，无选择/无 producer 是 not-applicable，不可从旧 union buffer 的零值推断通过。
- AO / temporal / post / SSSR：只记录现存可证明的 scopes/products。SSSR 每个 lobe 的计数必须在下次 clear/reuse 之前被消费；不存在的旧 history/hit/miss 指标退休或明确不适用。实验 shader / altered workload 不可混作默认 production 样本。

**统一出口**：所有 Stage 3 catalog 项有真实来源、单位、coverage、profile/cadence 与准确 status；有来源的项目完成 producer→资源绑定→clear/reset/写域→consumer/复用→readback→capture 全链，缺来源项从 production selection 退出或有可解释状态。默认 Live 无额外 full-resolution scan；Capture 成本与容量有界。单次新鲜 Stage 3 完整验证在上述实现闭合之后进行，集中覆盖真实接线、关键小型 GPU 输出/CPU oracle、空/拒绝/overflow/reset/lobe 生命周期、Capture profile、device/error 和原产品正确性。UI 完整交付与正式 Off/Live/Capture overhead/整 Renderer 性能资格分别仍归 Stage 5/6。

## 7. Stage 4 — 资源、驻留与启动路径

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

## 8. Stage 5 — Controls、Debug Views 与 UI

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

## 9. Stage 6 — 离线分析与真实集成收口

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

## 10. 关键正确性验收矩阵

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

## 11. 实景验证、工作压力与瓶颈证据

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

## 12. 成本验收方法与失败处理

固定同一device/browser、feature协商、场景/camera、resolution、admission、驻留/热状态，测settledOff、Livehidden、Livevisible、Capture。
ABBA重复，记录CPU分布/GC/分配、GPU真实scope、readback bytes/maps/年龄/drop、Store/query资源峰值、UI与export时间。
目标是知道Live比Off多多少，并核对Spec的成本上界；未有实测前不设虚构“<某ms”门槛。
query markers/reducers引入的scope可分辨；UI/browser compositing不能忽略。
关闭诊断时测量工具不得暗中重开完整instrumentation，使用外部host/GPU测量或两组同样最小oracle并标明扰动。

失败先分类：实现错误、旧表示测试退休、环境/feature不可用、未运行集成、真实性能退化。
保存原失败→定位owner→局部修复→只重跑受影响项；不吞异常、补0、放宽容差、恢复旧owner或混接新旧ABI。
所有新增reducer/counter先记录ADD/capacity再采样；为了省工作引入的优化另算0/50/100%采样收益与break-even。
若Live税高，先定位allocation、scan、query、copy、UI等真实成本，不立即加cache/proof/history或造megakernel。

## 13. 来源与本轮交付验收

本地直接复用点：GpuReadbackRing状态机、GPUFrameTiming/GPUTimer query/resolve/map、ResourceAccounting账本、真实GPU headers与productionfeedback。
外部Reference点：固定GPUWeb规范、Tracy异步query思想、Perfetto JSON导入语义、Dear ImGui交互；revision/license/具体入口见Spec第27节及[既有来源账本](../porting/next-renderer.md)。
没有引入新依赖或移植新GPU算法；不得把Reference升级为adopted或性能证明。

本轮文档交付检查：源码审计与全树调用闭包、A/B/C冲突分类、单一最终架构、早期HardCutover、逐阶段删除、真实场景/正确性/成本安排、docs验证与diff检查。
原设计审评轮次未运行完整build/GPU/实景benchmark：当时未改TypeScript/WGSL/运行时逻辑，不能用旧系统验证新设计。后续实施验证见第6–8节。
2026-10-26实际文档检查：`node tools/docs-verify.mjs`及changed检查均为0 findings、71 historical warnings；两份新authority无warning，代码围栏闭合且无行尾空白。
`git diff --check`通过；`vibe context OEngine/src/debug/FrameProfiler.ts`已返回本规范/执行计划这一对authority。
这些结果仅验证文档结构/依赖/导航与差异格式，不验证新系统实现或性能。
