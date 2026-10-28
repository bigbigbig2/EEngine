---
id: eengine-devtools-execution-plan
state: current
verifies:
  files:
    - OEngine/src/devtools
    - OEngine/src/devtools-ui
    - OEngine/tests/oracle/devtools-ui-gpu.mjs
    - OEngine/tests/oracle/devtools-work-gpu.mjs
    - examples/modules/hello-cube/main.ts
    - examples/modules/hello-hdr-gltf/main.ts
    - OEngine/src/debug/GpuReadbackRing.ts
    - OEngine/src/framegraph
    - OEngine/src/gpu/GpuQueueEvidence.ts
    - OEngine/src/gpu/ResourceAccounting.ts
    - OEngine/src/gpu/PipelineCompilationQueue.ts
    - OEngine/src/gpu/VirtualTextureResidency.ts
    - OEngine/src/gpu/GeometryPageStreamingRuntime.ts
    - OEngine/src/gpu/TextureResidency.ts
    - OEngine/src/render/FrameCoordinator.ts
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/render/gi/ScgiRenderer.ts
    - OEngine/src/render/gi/ScgiQueryScenePublication.ts
    - OEngine/tests/contract/scgi-query-scene-publication.test.mjs
    - OEngine/tests/oracle/scgi-production-gpu.mjs
    - OEngine/src/assets/PcMaterialTextures.ts
    - OEngine/tests/oracle/appearance-graph.test.mjs
    - OEngine/src/render/lighting/FinalPixelLightingPublication.ts
    - OEngine/tests/contract/final-pixel-phase1.test.mjs
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/render/passes/PackedVisibilityPass.ts
    - OEngine/src/render/passes/VisibilityCounterPass.ts
    - OEngine/src/gpu/GpuVisibilityKeyAbi.ts
    - OEngine/src/render/ShadowGeometryWork.ts
    - OEngine/src/render/MeshletWorkCandidate.ts
    - OEngine/src/shaders/meshlet_work_compaction.ts
    - OEngine/src/shaders/virtual_geometry_work.ts
    - OEngine/tests/oracle/devtools-geometry-gpu.mjs
    - OEngine/tests/oracle/devtools-visibility-gpu.mjs
    - OEngine/tests/oracle/devtools-resources-gpu.mjs
    - OEngine/tests/unit/devtools-observations.test.mjs
    - OEngine/tests/unit/devtools-offline.test.mjs
    - OEngine/tests/unit/devtools-export.test.mjs
    - OEngine/src/debug/RenderDebugView.ts
    - examples/shared/devtools-host.ts
    - examples/integrated/bistro-texture-compression/main.ts
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - examples/integrated/dungeon-warkarma-texture-compression/frame-pacing.ts
    - examples/tests/dungeon-frame-pacing.test.mjs
    - examples/integrated/dungeon-warkarma-texture-compression/assets/playground-cooked/scene.materials.json
    - validation
---

# EEngine DevTools 执行计划

唯一目标架构是[DevTools 系统设计](../next-design/EEngine-DevTools-System-Spec.md)。本计划是唯一实现顺序与退出条件；历史提案只用于追溯。源码优先，阶段状态不复制到 workstream 入口。审计基线为 `master @ eb483f4a70f8b55d32b9f8c65b514c4dc2c68bee`（2026-10-27）。

## 1. 当前状态和推进规则

- Stage A（审计、核心闭包、Hard Cutover）已完成。`DevToolsRuntime -> FrameStore` 已是唯一诊断 writer；Renderer、FrameCoordinator、FrameGraph、native scope、GPU timing/readback、queue issued serial、ResourceAccounting 和 device-loss 入口已经接通。
- Stage B已闭合：B1/B2提交`b867b707`，B3补齐后提交`bb5f4792`。C先按用户追加授权完成，随后本轮复核返工并补齐B3，不把先前C完成追认为当时B3已完成。
- Stage C owner-local闭环已完成；复核修复Capture自动超时任务排空缺口（`0fc73aab`）。Stage D独立UI/controls/debug views已提交`af424f68`。Stage E已完成离线消费者和本机复杂场景闭环，停在DevTools模块边界；正式whole-renderer成本/画质资格仍未授予，不能把本轮观察提升为性能结论。
- 2026-10-28用户追加授权继续资格与覆盖补全：Q1完整Dungeon及两场景交错成本实验已闭合，Q2–Q4按第9节串行推进；A–E功能完成不等于这些资格全部完成。
- 不恢复旧 profiler、Inspector、旧 history 或永久 adapter；不新建第二 Store、第二 readback ring、第二 feedback ring 或测试专用 production path。
- 阶段内可暂时断链；阶段边界只允许一套 production ownership。每个大阶段结束后集中验证，未运行的实景、GPU、成本和性能项明确归属后续阶段。

## 2. 阶段总览

| 阶段 | 交付闭环 | 依赖 | 状态 |
|---|---|---|---|
| A | 审计、唯一 identity/Store、GPU 异步机制、生产 Hard Cutover、旧系统删除 | 源码审计 | 已完成 |
| B | 真实 Work Evidence：Geometry → Visibility → VSM → Surface/Lighting/Temporal | A | 已完成 |
| C | ResourceAccounting、Residency/Streaming、启动 jobs 与 device/recovery 观察 | B 的 source/coverage 规则，不等待 B3 效果指标 | 已完成（见第5节覆盖边界） |
| D | 独立 DOM+Canvas2D UI、Controls、Debug Views | B、C | 已完成（见第6节边界） |
| E | Capture/Export/Compare/Trace、实景解释、四模式成本观察和最终功能集成 | B、C、D | 功能与本机集成完成；正式性能资格未授予，见第7节 |

Stage E 是本模块的最终集成边界，不自动进入其他渲染模块或全 Renderer 性能重构。

## 3. Stage A — 审计、核心闭包与 Hard Cutover（已完成）

### 目标与交付

形成真实的 attempt/submission identity、唯一 bounded Store、native GPU scope、异步 readback/capture 和最小查询 API，并在一个原子单元中切换所有生产 consumers。

已确认的生产路径：

```text
RendererCore.beginDiagnostics
 -> DevToolsRuntime.beginAttempt
 -> FrameCoordinator / ShadeGPUCommandContext
 -> CommandDiagnostics + FrameGraph topology/pass metadata
 -> NativeScopes + GPUFrameTimingRing/GPUTimer
 -> GpuReadbackRing/GpuMetricReadback
 -> GpuQueueEvidence issued serial
 -> queue completion observation
 -> FrameStore patch/finalize
 -> FrameQueries / CaptureSchema / host adapter
```

### 已完成的边界

- `FrameKey = sessionId + deviceEpoch + attemptSerial`；renderer frame index 只作 context。
- queue submit 成功后才分配 issued serial；submit 前 abort、submit 后 observer error、device loss 和 dispose 分开终态化。
- `FrameStore` 是唯一 writer，flat typed columns、有界 Live/Capture slots、revision 通知和严格 status/value 配对。
- GPU timing 只测实际 native pass timestamp；不创建 marker pass、不按 dispatch 伪造时间、不用 completion latency 冒充 GPU time。
- query/readback ring 满时 drop 诊断、不等待、不扩容；物理 mapping/fence settle 后才复用或退休。
- FrameGraph 提供显式 stage/owner/role/pass metadata；不使用 label regex；ResourceAccounting 以 physical object 去重并区分 retired。
- `RendererCore.device.lost` 使旧 epoch 失效并退休 instrumentation；新设备重新协商能力。

### 删除与验证结论

旧 profiler/history/Inspector 数据所有权已经退出生产；不能为旧测试恢复兼容桥。Stage A 的 unit/oracle、实际 Renderer 接线、device recovery 和离线数据验证已记录在历史提交和本地验证目录；它们不等于正式 Off/Live/Capture overhead 或跨设备性能资格。

## 4. Stage B — Work Evidence 闭环（已完成）

### 目标

让 UI/离线分析能够回答“哪一个真实 scope 在做什么工作”，而不是只给毫秒。每个 metric 必须完成 producer、清零/reset、容量/overflow、copy/readback、identity、Store、query 和适用分支闭包；没有真实 producer 就保持 `not-instrumented`、`not-applicable` 或 `unavailable`。

### 实施顺序（连续 owner 单元）

#### B1 Geometry（已完成，2026-10-27）

**主要模块**：`RendererInstrumentation.ts`、`CommandDiagnostics.ts`、`GeometryMetrics.ts`、Geometry producer 与其直接 consumer、catalog/query/capture 宿主。复用 `GpuFrameCounters` 的既有 offset 和 `RendererCore/FrameProgramLowering` 的实际绑定，不为本轮重排整个 ABI 或主管线。

**必须交付**：

- ordinary、Product、main/shadow 等真实 branch 的 nodes tested、clusters accepted、meshlets selected、queue bytes、Product queue bytes、work produced、candidate triangles、attempted/written/consumed/overflow/invalid 分开定义。
- 每个字段有真实写入 offset、清零时机、完整写域、capacity/overflow 语义、copy source、readback 解码、FrameKey/issued 绑定和 Store status。
- Product-only 或 ordinary-only 字段在另一 branch 返回 `not-applicable`，不能让非同义字段共用推断值；`meshletsSelected` 必须在真实 validation/LOD selection 后、reservation 前计数，不能从候选 shader 的存在、capacity 或 written 数推断。
- Counter consumer 明确覆盖 main/shadow、geometry/product route；Producer 失败、未执行、overflow、旧 generation 都保留原因。

**明确不做**：不新增全屏扫描、计数 megakernel、第二 counter buffer、通用 metric plugin、为了测试伪造 geometry owner；不把 queue capacity 当 executed work。

**完成条件**：任一声明 available 的 Geometry 字段可从真实 producer 追到 reset/copy/readback/query/capture；关键空、边界、overflow、reset、ordinary/Product route 有最小真实输入检查。按最初授权，B1 闭合后集中局部验证并停在 B2，随后用户追加 B2 授权；B 阶段整体接线在 B3 后检查，不以此取消各已授权闭包的局部检查。

**本轮实现与边界**（基线 `7a3589a4191a5c5e68d5f0428f8634374defefc1`，开工工作区干净）：

- `PackedVisibilityPass` 在 hierarchy encode 后登记真实访问/发布 receipt，meshlet producer 后复制 final work header；删除 `CommandDiagnostics.resolve` 按 selected path 将全部字段假定已生产的逻辑。没有 producer 不再因 buffer 已 clear 而 available 0。
- `MeshletWorkCandidate` 的既有 publish 阶段记录 validated candidate selection；Product 在现有 complementary LOD/prefix 阶段记录 reservation 前 selection。两条 native route 在开始前清除旧 hierarchy selection 计数；Product finalize 的 work/bytes 只报告失败抑制后的实际 publication。未改变选择、LOD、剔除、完整 cut、raster 或像素质量。
- `geometry.queueAttempted/Written/Overflow/Invalid` 直接来自两类 final work header，ordinary consumed 来自实际 validation reader。Product 没有 consumed writer，返回 `not-instrumented`；Product candidateTriangles、ordinary productQueueBytes 为 `not-applicable`。`workProduced` 与 queueWritten 明确为同源事实。u32 累计上界无法证明时 unavailable。
- `ShadowGeometryWork` 只复制自己的五个 final header 字段到同一 buffer 的尾部；没有为观察开启 shadow atomic counters、添加 shader/pass 或建立第二数据链。Shadow hierarchy/triangle/raster 总数仍未埋点，不声称全引擎 coverage；StickyFailure 的保留状态如实持续。
- `GeometryMetrics` 只定义紧凑 tail 的字段和容量，catalog、decode、profile 共用 offset；查询与 Capture 沿用唯一 Store。宿主 `select/beginCapture` 接受 `geometryHeaders`。默认 metrics 容量 48，可选 group 按需准备；小容量宿主只在请求超限组合时拒绝，不因预注册未使用组合失败。
- 首次 typecheck 暴露基线已有的 VisibilityCounterPass → `producedCounter` 缺方法；仅补共享 receipt 方法使实际调用可编译，未启动 B2 reducer/coverage 实现或验收。

**Cost Card**：无新 submit、dispatch、pipeline、barrier、全屏 scan 或生产 feedback readback。采样帧 main 最多六次 4B header copy、shadow 最多五次 4B copy；一个 4B selection clear，ordinary publish 增加一次 selected atomic，Product 每个实际 selected-group workgroup 增加一次 selected atomic。Product Off 仍有一个 uniform flag 分支，不能宣称 shader 绝对零扰动；Off 无新增诊断 copy/readback/allocation。
单 payload 由 848B 到 868B，源 buffer + 三个 staging 共增加 80B；timestamp pool 不变（3 × 384 × 32 = 36,864B，可见 buffer），总诊断已知 GPU buffer 上界 40,336B，query implementation bytes unknown。默认 H+C=184，M 由32到48使预留 typed columns 增加120,704B；字符串/JS metadata 与保守预算另计，不冒称精确 heap。采样 0/50/100% 的 header work 对应 0/半数/全部选中 attempts，忙槽 drop 不扩容；未作净性能收益声明。
`storeAllocationBytes` 的默认保守预算由114,176,256B变为115,827,840B，仍在128MiB ceiling内；该预算包含有界 reason/reference 预留，不等于实际 typed-array 或进程 heap。

**集中局部验证（通过）**：最终 `npm run typecheck`、新鲜 `npm run build:test`、17/17 项 `node --test tests/unit/devtools-runtime.test.mjs`、`node tools/gpu-oracle.mjs devtools-geometry --json`。GPU 用例串行运行，实际 Chrome 156.0.8078.48 / NVIDIA Turing hardware；本机单卡 `nvidia-smi` 报 RTX 2060 SUPER 8192MiB、driver 610.88，不沿用历史 GTX 1650 Ti 身份。
覆盖 ordinary/Product 两个64×64真实 Renderer：ordinary 8个 Capture attempts（含双 meshlet / 单记录容量 overflow 与恢复），Product 6个；分别6/4份独立 shadow header，对比 final header、公开查询、Capture 与 JSON round-trip。覆盖相机移出/返回、empty frame、采样、pre-submit abort/同 renderer index retry、Off 资源退休与单 frame submit。另用真实 Product publication → hierarchy → work → 原 command/readback/Store 检查正常、overflow、empty reset、invalid header、valid retry、sticky failure、u32 bound 拒绝、缺 producer 以及三槽满后的第4样本 dropped；不制造 mock GPU 或 fallback。

**原失败分类**：编译缺口见上；旧 unit 断言 profile id 字符串而非语义，已改为检查 profile 内容/容量；首轮 GPU 等待准备期次数不足，后改为有界30s并报告准备状态；oracle 使用宿主不支持的 throws/match、漏传 parser limits、Product normal profile 未声明其真实 mask=3/normal offset=12，均为 fixture/API 接线问题。最后一次查询/Capture 对照被 browser assert shim 的共享对象 alias 判定误拒（逐字段无值差异）；改为比较完整序列化 wire 值，所有字段和数值仍严格相等。未改宿主框架、生产路径或放宽数值断言。所有原始 GPU 失败与后续结果保留于 `.local/devtools-b1/`，不覆盖原失败。

最终结果 `.local/devtools-b1/geometry-both-overflow.json` 为 passed，GPU/scoped GPU/page errors 均为空；两个真实 Renderer 共14个 attempts、10份 shadow header，Product fault 闭包另有9个顺序样本与4个饱和样本，恰好 drop1。unit 输出 `.local/devtools-b1/unit-final.txt`。新鲜 source SHA256 为 `fda989f8c21ea011920e3a7ff949eb3dfdad7fbb8d46a459149a75e03a4f80a0`，oracle SHA256 为 `42a3eda143b61f3ff105e8e0a8a8df590a591f5b8db0a47955d51cc05bc5a646`；`.local` 是忽略的本机 diagnostic-only 产物，不冒称提交后的正式性能证据。

本轮没有运行整场景画质/性能基准、正式 Off/Live/Capture 对称成本、跨设备资格或 B2 Visibility；这些分别留 B/E 对应集成阶段。局部通过不提升性能 claim、外部来源 adoption 或整个 Stage B 完成状态。

#### B2 Visibility（已完成）

**主要修改模块**：`VisibilityCounterPass`、Visibility feature/FrameProgram、`RendererCore` profile 选择和 counter readback。

**必须交付**：明确 `visibility.validKeyPixels` 的 key-validity 语义、覆盖的实际 geometry routes、完整 reducer 写域和 profile/topology 绑定。Live 不做 full-resolution reducer；Capture 才能显式选择并记录额外像素成本。Profile/resize/recovery 后不得残留旧布局。

**明确不做**：不把 Product-only reducer 描述成全 Geometry coverage；不以 Surface lanes、material records 或零值替代 valid pixels；不为指标增加独立 submit。

**完成条件**：真实 reducer 输出、capacity/overflow、readback、Capture status 与小型 GPU/CPU oracle 闭合；不支持的 profile 明确 `not-instrumented`/`unavailable`。

**实现与删除边界**（2026-10-27，继续同一 HEAD，保留未提交 B1 工作）：

- 复用既有 `VisibilityCounterPass` 8×8 WGSL 分类/树归约，公开三个已有 offset 的 `validKeyPixels / emptyPixels / invalidKeyPixels`。精确 sentinel、primitive≤127 的 shape-only 合同见系统设计3.4；不验证 queue generation/引用，未声称当前未接线的 SW raster coverage。
- FrameProgram 在最终 native visibility/current-HZB recovery 后挂一次 reducer；检查完整 R32Uint 尺寸和 counter owner，拒绝 u32 总数/dispatch 越界。真实 encode 后登记三项 receipt；empty 为 not-applicable，漏 producer 为 not-instrumented，未采样保留 not-sampled；查询、Capture、JSON 都读取同一 Store，未改 schema 或增加数据链。
- `DevToolsRuntime.frameProfile` 返回 receipt 的冻结 descriptor；command、图布局、cache key 同用这份合同，避免帧内 mode 切换改变拓扑。Capture-only 检查覆盖直接 visibility 选项和 producerGroups；管线按需冷准备，删除初始化时无条件 prepare、单选项 contract/pipeline map 和多余 sampling wrapper。
- Scope225 与 FrameGraph pass 都标记 instrumentation；production sum 不含 reducer，不以225代替整体诊断税。复用同一个868B样本/三槽ring、原 clear/submit/map/fence/retire，未新增 submit、纹理或 buffer。成本为4B/像素、1KiB shared/group、3全局atomic/group和一次dispatch；完整 Cost Card 在设计3.4。
- 宿主 `beginCapture` 支持 visibilityCounters 和 counterEveryAttempts；没有开始 UI、B3 或新增正式效果工作。

**集中局部验证（通过）**：`npm run typecheck`、新鲜 `npm run build:test`；`node --test tests/unit/devtools-runtime.test.mjs tests/unit/framegraph-executor.test.mjs` 共29/29项；`node tools/gpu-oracle.mjs devtools-visibility --json` passed，GPU/scoped GPU/page errors 均为空。

真实 GPU 检查采用独立 CPU 分类，13×11 mixed→[81,21,41]、1×1 empty→[0,1,0]、9×17 invalid→[0,0,153]、7×3 valid→[21,0,0]，覆盖非整组尺寸、primitive127/128、极端slot、sentinel和跨样本清零；无 timestamp feature 的计数仍可用、时间 unavailable。两个小型真实 Renderer 分别覆盖 ordinary native 和 Product native/current-HZB recovery 最终纹理，逐像素 copy 与三项计数对照；Capture every2的四帧产生两份真实采样，resize13×11→17×9、图缓存复用/替换、无产品、帧内Off后冻结profile、Off退休0B/单submit、恢复Live无旧reducer、故意漏producer均检查。ordinary另做真实device destruction→未完成Capture partial/unavailable→恢复新session→新Capture；未冒称Product单独恢复或跨设备验证。

**原失败分类**：首次GPU用例期望单帧Capture在device-lost回调后为partial，但map失败可先结算该range为finalized，GPU/API错误为空；这是fixture回调顺序假设错误。改为maxFrames2使丢失时仍在recording，验证实际device interruption与pending unavailable，不改生产Capture状态语义或放宽数值断言。原失败`.local/devtools-b2/visibility-first.json`保留；通过结果`.local/devtools-b2/visibility-loss-recording.json`，unit输出`.local/devtools-b2/unit-first.txt`。

新鲜source SHA256 `1e5a89dc9b1ca5f25edac0cb5a3f36345ed9aa7a4e6a9a5028b35609ed05a6c4`；oracle SHA256 `e343674523a6206c351c8ff4bc6503930fd5dbc38f87deb605180543168d74c7`。Chrome156.0.8078.48 / NVIDIA Turing hardware（本机RTX2060 SUPER 8192MiB、driver610.88，沿B1同机身份）；`.local`为忽略的diagnostic-only产物，不是正式性能证据。未运行整场景画质/性能基准、正式Off/Live/Capture对称成本、跨设备资格、B3或UI；分别留B/E对应集成，不宣称Stage B整体或性能资格完成。

#### B3 VSM、Lighting/GI、Surface/Material、Temporal/Post（已完成）

按实际 producer 顺序连续接入，不并行铺开未来效果：

- VSM：invalidation、allocation/admission、raster header、pending/selected/dirty 的来源和复用时机分开；无 producer 或未选 profile 不写 0。
- Lighting/GI：接入已有 local-light、SCGI 等 owner facts；区分 capacity/executed work，避免同一 physical Surface scope 被语义 child 重复求和。
- Surface/Material：保留 fused physical scope；只有现有 queue/metadata 或经授权的 Capture-only reducer 能证明的字段才注册。shader 子阶段、miss、cache hit 不从相关性推断。
- Temporal/AO/SSR/Post：只保留实际 scope/product/lobe facts；history/reset/失效在 owner 侧表达，未存在的旧 history/hit/miss 项退休。

**Stage B 集中验证**：B1–B3 全部闭合后一次进行 typecheck/build:test、受影响的 unit/contract、最小真实 GPU counter/readback、空/拒绝/overflow/reset/lobe 生命周期、Capture profile、device/error 和真实 Renderer 接线检查。不要在每个 counter patch 后运行完整宿主；不要用旧路径修复失败。

**Stage B 删除边界**：删除重复 catalog ordinal、假 producer、零值填充、旧 counter consumer 和临时兼容字段；保留仍被正式 Geometry/VT/VSM owner 使用的生产反馈与资源生命周期。

### B3 实现与集中验证（2026-10-27）

真实 VSM caster damage word3、allocation words0/1、overflowCounters word7 经既有 counter copy/readback 接同一 Store。caster 源未变化而主动跳过时显式 not-applicable；禁用/empty 不补零，预期 producer 漏接保持 not-instrumented。invalidatedPages 仅指 caster damage，不代表全部失效原因。

新增6个显式选择的 work facts：Surface prepared routes/实际编码dispatch命令数（含零工作indirect）、LocalLight admitted ID数、SCGI query revision/输入history有效、NativeTemporalSeed输入history有效。都来自真实encode owner，不是材质实例数、GPU有效lane、逐光求值、cache命中或像素接受率；不增加pass、GPU buffer、submit、扫描或readback。沿用 NativeScopes encoder binding 送入唯一Runtime，Off不分配事实记录。追加CPU descriptor不改变既有GPU ordinal，全部选择44项仍在默认48 slots内。GI/VSM禁用和empty给出明确状态。

Cost Card：GPU bytes/ALU/samples/dispatch/atomic/barrier/readback/submit增量均0；CPU每个已编码owner至多2次有界catalog查询/写入，只有显式work profile增加6个既有frame slots，无独立history。保留现有VSM四字header copy；没有宣称净提速。使用现有本地producer（Local integration），无新算法移植。

集中验证：typecheck、新鲜build:test通过；真实GPU `devtools-work`通过（.local/devtools-b3-close.json），覆盖实际SCGI/点光/Surface/VSM强制失效→稳定跳过、关闭GI/VSM、empty、2帧Capture。原fixture API错误和稳定跳过状态失败保存在 .local/devtools-b3-*，未改容差/伪造零值。source SHA256 fabce9b738a01bc8419d34ed25f6c1866a641cc91ecb1f0a22fdba189d697b40。GPU/scoped/page errors为空；另有403 console项，非全console无错误。未验证完整组合性能/复杂场景，归E。无旧producer/临时桥待删。

## 5. Stage C — 资源、驻留、流送与启动观察（已完成）

### 目标

解释 tracked logical memory、resident/retired/borrowed/unknown、feedback age、missing/upload/evict/pending 以及首次加载阶段，不重复生产反馈或建立第二 memory history。

### 主要模块与步骤

1. 以 `ResourceAccounting.snapshot(true)` 为显式冷 checkpoint 源，核对 physical dedup、retire/fence、abort/retry、resize、device loss、double destroy；未知 driver bytes 保持 unknown。默认 snapshot 不构建新增分组行。
2. 在已有 Geometry/VT/VSM/texture feedback 消费点记录 source identity/revision/complete/age；不新增 readback ring，不把 delayed observation 归属到当前 frame。
3. 将 pipeline/texture preparation、decode/compile/upload/admission/first submit/first complete 等真实异步 job 接入有限 job records；并行 wall time 与 host API time 分开。
4. 让 device recovery 终止旧 epoch 的 pending observation，且新设备重新协商 profile/limits；保留生产 owner 的 recovery 语义。

### 明确不做

不统计物理 VRAM、不以 unknown 写 0、不每帧全资源扫描、不复制 streaming scheduler/residency ring、不把启动慢因全部归为 GPU。

### 集中验证与退出

完成后集中验证 create→borrow→retire→fence→release、abort/retry、resize、device loss、late feedback、missing/upload/evict 和 job cancel/fail；确认 Off 与诊断开启时正式 feedback/admission 行为一致。只有所有声明 coverage 的 owner 接入后，Stage C 才关闭。

### 实现与实际覆盖（2026-10-27）

开工基线 `master @ b867b707`，B1/B2 已按用户要求提交后再启动 C。C 沿用唯一 Runtime/FrameStore，不改变生产 shader、GPU work、submit/queue credit、feedback/admission 或恢复算法；无需新的外部算法 port。

- **资源**：ResourceAccounting physical dedup 现在连 category 冲突也拒绝，实际创建/释放/retire 变化递增 revision；显式 true 的 checkpoint 按 owner/category/kind 给出 logical buffer、estimated texture、unknown object 行。Renderer 的 `observeDevToolsResources` 先检查 Off/device，再枚举账本，不懒创建 TextureResidency；宿主 resources 查询改读 canonical observation，Capture prepare 后显式请求一次。driver/borrowed/unregistered coverage 未知，不补零、不宣称物理 VRAM。
- **Geometry/VSM streaming**：仅在原 `consumeAfterCompletion` 成功后读 evidence；scheduler、Product resident/eviction、main/shadow completeness 和既有 VSM cost receipt 进入 observation。每个 index 独立保留，混合快照 complete=false、sourceFrame=null；独立 VSM invalidation/allocation/raster 工作量仍属 B3，未接线或无 Product receipt 为 unknown，不借 C 提前完成 B3。
- **VT/texture**：既有 `VirtualTextureResidency.observe` 接受 identity/view 后发布 primary/query facts，保留 epoch、producer index/view/residency revision；query missing 未提供保持 unknown。TextureResidency 已创建时的 checkpoint 以及 completed preparation task 的 decodeMs/encodeMs 接同一目录。没有新 readback/ring/observer scheduler，没有把消费时刻冒充 GPU 生产帧。CPU wall time 与 GPU scope 分开。
- **任务**：实际 pipeline queue credit、scene preparation、texture batch、hidden image submit→complete、Product activation、first scene submit→complete、采样 feedback consume 接 `begin/start/endObservedJob`；同步 throw、reject、cancel、旧 epoch、显式 Off 和 dispose 收口。诊断 cancel 不取消正式工作；PipelineCompilationQueue 原16 credits和image串行尾链不变。decode/encode 只有真实 completed task durations，没有伪造独立 worker start/子任务时间线；first scene 不宣称全部 asset startup complete。
- **容量/Capture**：27个 observation-only descriptor 在已有 device metrics 后追加，不占 frame metric slot，不改 GPU ordinal/868B ABI。Live 有界回收无 frame 引用 observation/terminal job；Capture 整份目录 pin 到 release，容量只 drop，新字段 auxiliaryDroppedRecords 导出范围丢失量。queued/running预留4096/2048B用于安全终态，reason最多256字符。drain等自动准入任务，deadline取消记录且partial；旧epoch回调不复活，纯observation/job Capture也记录来源epochs。JSON schema1保留可选 provenance/job epoch/drop 字段；修复无scope Capture parser零容量错误。

**Cost Card**：没有新增 GPU buffer/query/ring/dispatch/atomic/barrier/readback/submit，默认 frame typed columns 和 GPU 诊断上界沿 B2。Off 没有新增资源扫描/观察 clock/record allocation；Live Geometry/VT 使用producer index %30==0，Capture每个既有accepted receipt。显式资源 checkpoint O(resources)，目录 clone/freeze/序列化检查为有界 O(directory)，terminal job回收最坏 O(J²)，cold query分配有界引用数组。Capture满不扩容；没有CPU/GPU净成本或性能改善声明，正式对称成本仍归E。

### 集中局部验证与保留缺口

- `npm run typecheck`、新鲜 `npm run build:test`；`node --test tests/unit/devtools-runtime.test.mjs tests/unit/devtools-observations.test.mjs tests/unit/framegraph-executor.test.mjs`：34/34通过。覆盖物理去重/冲突/double release、retired/estimated/unknown/revision、Off不枚举、Live回收、Capture pin/drop/JSON、queued→running→终态、任务失败/超时/旧epoch/晚到/饱和，以及原frame abort/retry和FrameGraph生命周期语义。
- `node tools/gpu-oracle.mjs devtools-visibility --json`：真实ordinary/Product Renderer接线通过；新增检查真实compile和first-scene-complete任务、checkpoint不增加submit、Product stream facts/feedback-consume任务进入Capture。原B2的计数、resize、profile冻结、Off退休与ordinary device destruction→recovery保留。未称Product独立device recovery已验证。
- `node tools/gpu-oracle.mjs devtools-resources --json`：真实64Bbuffer物理去重→原命令fence retirement→release；既有texture upload→VT primary/query demand→细页mapping，各2帧，6条accepted feedback进入同一Capture。checkpoint/export额外submit为0，Off不新增观察；原生产release/fence继续有效。GPU/scoped GPU/page errors为空。
- 验证设备Chrome156.0.8078.48、NVIDIA Turing hardware；沿B1同机RTX2060 SUPER 8192MiB/driver610.88身份，不冒称跨设备或整Renderer性能资格。原始产物保留于忽略目录`.local/devtools-c-*`，是本机diagnostic-only，不是formal evidence。

最终产物：`.local/devtools-c-typecheck-close.txt`、`.local/devtools-c-build-close.txt`、`.local/devtools-c-unit-close.txt`、`.local/devtools-c-renderer-close.json`、`.local/devtools-c-resources-close.json`。两项GPU均使用新鲜source SHA256 `ab454fe98596828f61d3770c88f958989be59e716b5d20ef66094cb8e4016f3e`；Renderer oracle SHA256 `1d9cca1f956e467fa4a890d440aaac6d90c1b583e0e7dd9b732ec8b4bf2372a4`，resources oracle SHA256 `a1f19253812eea9455123b59b5f9ac6e2abdb682d3b1b99de0dfa84f000e53cd`。

**失败分类**：初次CPU检查发现无Scope的observation-only Capture传入parser capacity=0，是实际实现错误，已修复。VT首次fixture没有显式配置既有授权evaluation kernels，随后static server未放行其已有`.local/extreme-web-asset/`路径，分别为fixture配置/宿主允许路径问题；只补配置与registry的限定allowPrefix，未改codec/shader/算法或放宽数值断言。原始unit-first/second、resources-first/kernels与后续结果均保留。Renderer oracle保留一条浏览器403 console项（功能断言、GPU/API、page errors均通过），不描述成console全空，不为此扩张无关服务器权限。

本阶段不运行整场景基准/画质、正式Off/Live/Capture对称成本、跨设备资格、真实worker/网络故障注入或多Product eviction压力。累计eviction/missing/upload facts已接现有producer，但局部fixture未制造所有owner的驱逐/缺页组合；每个owner原有正确性不因本次观察接线重新宣称全面验证。旧反馈exact attempt/issued serial仍未暴露，明确null与coverage gap，不是要靠推断补齐的TODO。UI/Compare留D/E，独立VSM工作证据留B3。C没有新增旧consumer/临时bridge待删；正式streaming rings、texture preparation和资源owner均保留。

**后续复核返工**（基线`b4151084`）：发现idle recording/warmup/preparing deadline在进入draining前计算jobsPending，可能提前冻结尚未完成的自动任务；现统一先进入drain，再等待/超时终态，增加idle recording deadline回归。hidden image command创建也纳入任务的try/catch，避免创建同步失败遗留running记录。typecheck、新鲜build:test和同组35/35定向测试通过（`.local/devtools-recheck-*`）；没有改变GPU算法/ABI，本次CPU生命周期返工不重跑未受影响GPU数值，后续B3/D集中接线检查另记。

## 6. Stage D — 独立 UI、Controls 与 Debug Views

### 目标

交付首个真实可用的开发者界面，UI 不成为第二数据 owner，也不直接接触 Renderer/GPU 内部对象。

### 形态与主要模块

- 新建可选 `OEngine/src/devtools-ui/`，沿用 OEngine TypeScript/Vite 工具链；同仓库模块，不引入第二 WebGPU device、ImGui WASM、第三方 store 或新通信协议。
- Runtime唯一数据经Renderer composition adapter提供只读query port（status/frames/snapshot/catalog/topology/configuration/observations/controls/subscribe）和typed control port（mode/profile/capture/stop/release/export/checkpoint/request）。examples/validation 通过 host adapter 挂载，不能把宿主对象模型变成 UI authority。
- DOM 负责 toolbar、表格、树、筛选、折叠和 controls；Canvas2D 负责固定缓存 timeline/chart。dirty revision 限频，隐藏 UI 停止绘图和 snapshot，但不停止 runtime drain。

### 首期交付

1. Overview与最多180行frame rail：FrameKey、CPU attempt/GPU根scope sum、coverage、pending/drop/partial；旧帧过期不自动跳当前。
2. Timeline：Stage → FrameGraph Pass → Native Scope，下钻时显示真实 topology/pass/occurrence；父子 scope 默认不相加。
3. Evidence drawer：metric value、unit、owner/source、coverage、status/reason、observed age 和关联 work。
4. Live/Capture控制、容量/终止原因、Runtime JSON chunk export；File System Access逐chunk sink，非支持/无activation为明确告知分配的Blob下载。
5. Geometry、VSM、Resources 三个真实数据页；Surface/Material/Lighting 只显示已有 scope/fact，缺失项 disabled。
6. Debug Views capability 页：只开放 `RenderDebugView` 中真实 supported 产品；altered workload、额外 consumer、history reset 影响可见。

### 明确不做

不做任意对象 Inspector、不从 UI 轮询 Renderer 内部字段、不存 UI history、不在 UI 中重复聚合 Capture、不增加 render submit 或第二 GPU context。Compare、Perfetto 深链、Streaming/Startup 专页属于 Stage E 或后续扩展。

### 集中验证与退出

验证 query revision/旧帧选择、断开 UI、隐藏 UI、快速控制请求、invalid/unsupported controls、debug view 资源退休和恢复正常图；确认 UI 无 history、无每帧全量 snapshot、无诊断数据伪造。

### 已实现的闭包与删除边界（2026-10-27）

- `devtools/DevToolsPort.ts`为公共窄端口；`RendererDevToolsPort`只作composition（readonly query绑定/已有setter/真实command observer），UI模块不import Renderer、不访问GPU对象。可选`mountDevTools`公开导出；hello-cube用`?devtools=1`动态mount，pagehide销毁。恢复返回新Renderer/session，旧panel必须dispose，新port重新mount。
- DOM/ShadowRoot + 一个复用Canvas2D：Overview、最大真实GPU scope入口、Stage→Pass→Scope树、按同owner筛选work、可点击source/unit/coverage/status/reason drawer、Geometry/Visibility/Surface/VSM/Resources/Views页。只画同GPU clock域raw ticks，BigInt减原点；根scope sum排除instrumentation和被GPU父scope包含的子项，不伪称elapsed GPU frame；CPU单独标attempt encode。UI不把相关性升级成瓶颈证明。
- rail每页≤180个轻量Store概要，不全历史snapshot；可切Retained Capture并Older/Newer翻页，不丢大Capture的早期帧入口。选中frame独立于latest，Live过期显示expired而不是跳帧。dirty≤10Hz、隐藏/后台/CSS隐藏/断开DOM不snapshot/draw；固定canvas、最多256个展开状态、resource页最近4个canonical checkpoint，无第二history或pin。Runtime drain与UI连接/visibility无关。
- daily/work/visibility三个预设；work仅显式请求B1/B3现有证据，visibility在Live不加reducer、Capture才加。mode/profile错误在UI展示，不自动恢复旧路径。Capture显示容量/终态原因/pending/dropped，JSON沿同一Runtime chunk export。真实File System Access sink逐chunk await write/close，失败abort并保留错误；无支持/activation用Blob并告知整文件分配，峰值/人工picker仍未资格验证。
- typed controls：AO/SSSR/temporal/bloom/shadows/HZB/late-HZB、scale、admission、VSM预算、supported debug view；invalid/unsupported/容量失败不改Renderer。AO中间view额外要求开启、strength>0和保留的lit-scene XeGTAO topology证据，无证据disabled（先Live）；选中时拒绝直接关闭AO，先none。不新建debug产品；条件是当前已观察scene，不承诺未来任意外部换scene后的产品仍存在，正式consumer仍负责真实请求合法性。
- Runtime唯一目录记录控制requested→accepted→applied/rejected。只有原command真实submit才applied，带原FrameKey/config；abort保留accepted供retry，同control superseded显式rejected。Off用户控制允许有界冷CPU记录，Off submit的frame/config可null；dispose/device replacement不复活旧请求。count≤4J，pending预留terminal空间和8192B目录容量，Capture pin/freeze，Live按整组回收；不新造通用状态机/调度器。

**Cost Card**：新UI/query/control接线本身新增GPU buffer/pass/query/dispatch/submit/readback均0；用户明确切view/effect/profile时使用原owner的真实成本，不能混为UI绘图成本。未mount无DOM/interval/subscription；无pending时Renderer仅可选binding检查，无submit closure。mount可见时O(min(H+C,180)×S + S + M)冷投影/DOM更新，canvas900×110约396000B像素（不含浏览器额外copy），资源冷checkpoint沿C的O(resources)，导出Blob最坏整份maxBytes且JS/浏览器峰值未知。原frame typed allocation不扩张；控制目录沿既有B上界预留，拒绝满容量，不阻塞正式render。没有净提速/固定毫秒/跨设备资格声明。

### 集中验证、原失败与未运行范围

- typecheck、新鲜build:test通过；`devtools-runtime / devtools-observations / framegraph-executor`集中38/38通过。新增根/子GPU scope不重复求和、rail无sample materialization、control重入/late phase、Live原帧进入Capture、count饱和仍能终态、旧epoch拒绝和freeze不被后续control改变。结果`.local/devtools-d-unit-close.txt`。
- 真实`devtools-ui`通过：ordinary生产Renderer、DOM/Canvas、旧帧选择与覆盖过期、隐藏/CSS隐藏/脱离DOM不snapshot、work/visibility profile、invalid/unsupported/AO前置控制、supersede、真实pre-submit abort→retry applied、AO raw/depth→none图切换、resize、3帧Capture和原FrameKey/control JSON、资源checkpoint额外submit0、Blob下载、device destruction→新Renderer/新port重新mount。具体最后source/oracle身份记录见本节末尾；没有通过mock替代提交。
- 集成复核串行运行`devtools-geometry`、`devtools-visibility`、`devtools-work`全部通过（`.local/devtools-d-{geometry,visibility,work}-close.json`），包含ordinary/Product、最终像素计数、B1 reset/overflow/abort、B2 profile/resize/recovery和B3真实SCGI/VSM/点光事实；这些使用当时新鲜source `1abd71ed6a457617346911c0fa0cd3cd288d6e30c2b7e17f649b2e7542f824f6`。随后UI的AO capability/rail分页修正不改GPU算法/ABI，不反复重跑未受影响数值。C的原resources GPU结果保留，本轮CPU deadline修复与control目录由定向生命周期检查覆盖，不宣称已重新运行全部VT压力。
- hello-cube宿主独立TypeScript检查通过。真实Renderer截图用同一公共port，1280px桌面和390px移动端视觉检查通过；修复初次截图暴露的grid超长溢出与raw timestamp未画出问题，移动documentWidth=390无横向溢出。截图`.local/devtools-d-desktop.png`、`.local/devtools-d-mobile.png`；这是视觉/功能诊断，不是UI性能资格。原生file picker人工交互未运行；UIquery+render显示的是单次wall观测，不是正式P50/P95。
- 原失败保留`.local/devtools-d-*`：浏览器assert shim不支持throws、静态capability label大小写和topology owner错误期望分别属fixture合同，改为真实try/catch/精确descriptor/显式debug-view stage断言，未放宽生产语义。真实export成功消息被通用action清空、async action类型错误、grid滚动与raw tick缺失分别属实现错误，已修复并重跑受影响UI/编译/截图。没有为测试恢复旧Profiler/Inspector或增加生产fallback。

最终Stage D产物：`.local/devtools-d-delivery-typecheck.txt`、`devtools-d-delivery-build.txt`、`devtools-d-delivery-ui.json`、`devtools-d-delivery-example.txt`、`devtools-d-delivery-visual.json`（均在.local）。最终UI新鲜source SHA256 `16768ce3c5bd761df564baa5292535ffeeea9b78295df1c27cafd82f0a2995f4`，oracle SHA256 `e293d262e8af3738e005c9fd3505565166c5fc3cf1905d26fa6f1efdad4a8054`；Chrome156.0.8078.48 / NVIDIA Turing hardware，本机RTX2060 SUPER 8192MiB/driver610.88同机身份，不冒称跨设备。GPU/scoped/page errors为空；保留403 console项和Deliberate pre-submit abort原错误，不能称console全空。

不运行复杂场景画质、formal Off/Live hidden/Live visible/Capture CPU/GPU/GC成本、导出峰值、跨设备、原生picker人工操作或Compare/Perfetto，归E。没有新增临时迁移桥/第二数据链待删；原GPU/效果资源owner保留。Stage D关闭的是声明的独立UI闭包，不是整个DevTools模块的最终资格。

## 7. Stage E — Capture、Compare 与集成收口（功能与本机集成完成）

### 目标

把同一 Store 变成可重现的离线证据，并在真实场景中验证解释能力与工具成本；完成后停在 DevTools 模块边界。

### 主要交付

- Capture：单 recording/draining 会话、warmup/record/stop/drain/finalized/partial、容量和 deadline 原因、device epoch/旧结果过期语义。
- Export：流式 JSON、u64/status/coverage 无损；未知 major schema 拒绝；导出 wall time/peak 作为工具成本，不混入普通 frame GPU time。
- Compare：条件检查（device/browser/features/limits/resolution/DPR/config/debug/coverage/warmup），共同 available 样本的 nearest-rank p50/p95/p99、delta、missing/drop/invalid 分布；不将相关性升级为瓶颈证明。
- Trace：CPU/GPU 独立 clock-domain Chrome Trace/Perfetto JSON；未校准时不画跨时钟 flow。
- 实景闭环：`examples/integrated/dungeon-warkarma-texture-compression`、`bistro-texture-compression`，并以 `hello-hdr-gltf`/专项 lab 做小场景；从异常帧 →真实 scope→work evidence→resource/streaming coverage 形成可复核假设。
- 成本资格：固定 device/browser/feature/scene/camera/resolution/admission/residency/thermal 条件，集中测 settled Off、Live hidden、Live visible、Capture；记录 CPU/GC/allocation、GPU scopes、query/readback/map/drop、Store peak、UI/export wall time。无实测不写性能改善或固定毫秒门槛。

### 明确不做

不为旧格式提供隐式 runtime 兼容、不重建第二 metrics store、不把历史失败改写为通过、不以较小场景或降低画质取得“低开销”，不自动启动下一渲染模块或全 Renderer 优化。

### 最终退出条件

- 至少一个复杂真实场景完成 frame → topology/pass/scope → work evidence → resource observation → capture/export/compare 链路。
- Off settled 无新增诊断 query/readback/scan/history；Live/Capture 预算、drop、late、partial 可解释；UI hidden/disconnected 不阻塞 drain。
- 资源上界、device loss/recovery、capture lifecycle、JSON/trace parse 和关键画面正确性集中通过；所有未运行 GPU/设备/能力项列明。
- 正式 whole-renderer P50/P95、画质和 claim promotion 只有在固定条件证据齐备后才能单独声明；本计划不把通过测试等同于性能提升。
- 删除 Stage A/B/D 产生的临时迁移文件、重复 consumer、旧 UI binding 和无消费者 descriptor；保留历史文档与原失败，不保留 production bridge。

### 实施闭环与边界（2026-10-28）

基线`master @ af424f68`、开工工作区干净。沿用原Capture recording/draining/deadline、FrameKey/issued serial、Store handles和immutable metadata，不重写已验证的生命周期。新增`CaptureCompare.ts`、`TraceExport.ts`及公开导出；`DevToolsPort.read.capture(maxBytes)`是有显式materialization上限的冷读取，超过上限在拼完整字符串/parse之前拒绝，仍可用原streaming export。宿主conditions冻结、校验并纳入字节预留；旧artifact缺conditions显示unknown，不建adapter。比较详细语义只见系统设计5.1，不另造第二合同。

UI交付A/B文件导入、从retained Capture选择、条件差异、nearest-rank分布/status/missing/reason/coverage、受条件约束的delta、分页report和分域Trace导出；两份artifact各≤32MiB JSON，一次一个import/export，Clear/dispose释放。统计/trace目录只在显式动作计算，dirty更新不重算、Compare页不snapshot当前frame。toolbar可填写warmup和宿主conditions；公共port仍不暴露Renderer/GPU对象。Bistro/Dungeon `?devtools=1`挂载同一UI，自动化`.ui(visible)`与mode分离，release/pagehide删除面板。无新GPU buffer/pass/query/dispatch/readback/submit，无shader/渲染算法/构建配置变更；无旧Profiler/Inspector/第二历史待保留。

**Cost Card**：新增GPU成本全部0，使用原采集profile的既有成本。离线Compare为O(样本数+各series排序)，u64保留BigInt，不为求mean丢精度；trace逐event产chunk，原点/目录有界。未mount无UI循环；已mount hidden保持既有100ms轻量可见性检查，不读Store或绘图。显式offline JSON parser/验证和Blob有整文件文本/对象/编码临时分配，32MiB是输入文件上限而非总内存保证；大文件只能streaming sink。可见UI有DOM/query/绘图成本，未宣称零分配、固定ms预算或净提速。

### 集中验证与真实场景

- `npm run typecheck --prefix OEngine`、新鲜`build:test`通过；`devtools-offline/runtime/observations/framegraph-executor`集中43/43通过，覆盖exact u64 nearest-rank/delta、语义版本/条件漂移、missing/excluded、混合config、未知设备、unknown major、materialization容量、epoch同名clock拆文件、raw缺失/超安全整数和已有abort/retry/deadline/freeze/control生命周期。原生命周期数值未因E改变。
- 真实GPU `devtools-ui`通过：原ordinary生产链与device destruction→recover新session，新增真实文件导入、retained读取、Compare、Trace Blob导出、Clear，确认dirty后不重复capture/snapshot。source SHA256 `41e4e536647123226a51ce651c9a1f413b530473d1a00dfa22b70dd334d705b0`，oracle SHA256 `40d219f4abe720fa31d18976f2c93d510caa1d5802ea86402e3199ece04ea1b7`；GPU/scoped/page errors为空，保留403 console项及原Deliberate abort信息，不称console全空。
- 两个实景宿主独立TypeScript检查通过。`validation/labs/devtools-integration/run.mjs`沿现有Vite、独立Chrome profile、公共host/port运行；原始结果在`.local/validation/devtools-e-bistro-complete/`，含source fingerprint、report、64帧A/32帧B、UI下载逐字段一致JSON、Compare、两个Trace和场景/UI截图。完整Bistro为2,829,226源triangles、1,591 primitives、132 materials、405 image leaves/202 products；不是smoke fixture。1920×1080、DPR1、默认固定相机、latency、原VSM/native temporal/HZB及原默认效果配置；未缩场景/降分辨率/关闭效果。实际view-settled后开始窗口，两个Capture均finalized、warmup8。
- A中每帧141个真实native GPU scopes，合计11,200条CPU/GPU timing全部available；metric available2240、not-applicable256、not-instrumented128。readback实际owner payload每帧3124B，不是总设备流量。32条observation上限触发auxiliary drops141，明确保存在range，不靠扩容或清零掩盖；资源与Geometry/VT streaming均有记录，driver VRAM持续unknown。release后textureOwnerZero=true、geometry totalBytes=0，page/console/network错误数组为空。
- 真实异常帧下钻与离线分布均可定位NativeTemporalV2、SurfaceV4、VSM allocate等实际Pass/Scope；例如样本的meshletsSelected/workProduced与Surface route/dispatch可在原FrameKey对照。它们支持“先检查有效work增长、时间是否同向”的候选假设，不能由dispatch数或shape-valid像素推导带宽/ALU瓶颈；无Surface内部细分时间。正式source-material/近景MASK/VSM画质验收仍不在此升级。
- 官方Perfetto v50.1固定revision实际加载Bistro CPU/GPU trace：CPU1151、GPU4512 slices，incomplete均0，无非零error/data_loss stats；结果`.local/devtools-e-complete-perfetto-{cpu,gpu}.txt`。两个文件分别加载，不在同一时钟轴合并。390px移动Compare视觉检查无横向溢出（documentWidth390、mainWidth/mainScrollWidth366），桌面与复杂场景Compare可用；新增bounds不改变布局。

### 四模式成本观察，不授予正式性能资格

设备为RTX2060 SUPER 8192MiB / driver610.88，Chrome156.0.8078.48硬件adapter。串行Off→Live hidden→Live visible→Capture，每窗口前60帧稳定等待；同1920×1080/相机/效果，Live timestamp cadence4，Capture每帧并显式Geometry/VSM/work facts。CDP Performance、GC trace和32768B allocation sampling在各窗口同时开启；下表是**全页观测累计值**，不是DevTools净开销，更不是同条件P50/P95提升结论。GC按原name记录inclusive项，不相加父子或后台阶段。

| 窗口 | 实际推进帧 / wall ms | ScriptDuration ms | TaskDuration ms | sampled allocation B | UI refresh增量 |
|---|---:|---:|---:|---:|---:|
| settled Off | 135 / 2177 | 248.28 | 473.04 | 75,050,708 | 0 |
| Live hidden | 134 / 2181 | 278.84 | 506.10 | 93,098,176 | 0 |
| Live visible | 136 / 2153 | 325.09 | 734.95 | 88,691,916 | 23 |
| Capture（64 retained，含warmup/drain窗口） | 88 / 1367 | 242.48 | 571.77 | 86,946,444 | 0 |

Off reservedTypedArrayBytes=0，账本无GPUFrameTimingRing/DevTools独占资源；Live/Capture typed reservation固定30,477,568B（该示例512 Capture预算），未随运行增加。Off/hidden UI均无新query/draw；Capture pending归零。Live visible单次query+render末值约2.52ms，说明可见UI不是免费；它不是P95。GC Minor/Major原始count/inclusive时间、全页heap、native timings和drop见report；精确map调用数无canonical producer，保持unavailable，不按指标数量猜测。Off不为测量GPU时间额外开query。

两份artifact+Compare+Trace显式冷动作wall约227.66ms；UI真实Blob导出2,319,154B、15.32ms，导出期间全页JS heap观测峰619,674,301B，totalPeakBytes=null。离线阶段另有全页heap观测648,338,296B；它们不是DevTools净增量/浏览器总峰值，不能称为低内存资格。温度约63–65°C且GPU clock变化，单机单顺序、观察器税、不同采样profile及部分异步驻留无法证明完全固定；导出artifact未伪填device/driver/residency/thermal，Compare相应为unknown并禁用delta。正式成对多轮、稳定热/驻留、跨设备、whole-renderer P50/P95、净成本归因和浏览器/native sink总峰值仍归既有最终`integrated-performance`，不是本轮已通过项。

### 原失败、删除和未运行范围

- Dungeon当前playground-cooked缺少hash纹理directory（如`35c0d69e.../directory-b6e29fa2....json`），HTTP404导致首帧前`Image directory transport status/length/encoding mismatch`；实际缺文件已核实，保留`.local/devtools-e-scene-probe*.json`。这是既有输入包不完整，不修Renderer校验、不构造占位资源、不换smoke场景；Dungeon完整链仍未验证。按“至少一个复杂实景”退出条件由完整Bistro闭合，Dungeon输入修复留资产owner，不能把其失败改写为通过。
- 复杂宿主首次UI export timeout是验证脚本合成user activation误开无人值守原生Save picker；改为等activation过期、CDP `userGesture:false`点击真实Blob分支，未替换浏览器API或增加production fallback；保留`.local/validation/devtools-e-bistro-close/`。Perfetto首次双SELECT返回行的CLI查询不合法，改为一条UNION查询；没有修改trace以规避错误。
- 原生Save picker人工交互、file sink/browser总内存峰值、长时间热稳态/多设备、hello-hdr实景和完整效果组合画质未运行；B1/B2/B3 shader/ABI本轮未改，不重复既有GPU数值资格。原unit/UI小场景不能替代复杂Bistro，Bistro也不能替代跨设备或正式性能。
- 完成ownership复核：只有原Runtime/Store/两套原底层ring，新增Compare/Trace为终态artifact的冷consumer；UI artifact与图表缓存可释放，不是production history。没有临时bridge/重复collector/旧UI binding需要保留；原资源/streaming/effect owners不删除，不创建Stage F或下一模块实现。

## 8. 验证策略与失败处理

- 小步骤只做源码/接口/类型/局部静态检查；阶段闭合后再做受影响的集中验证。禁止每个 patch 重跑完整 Renderer、browser、benchmark 或 GPU oracle。
- GPU 作业串行；真实 GPU 输入→输出验证只覆盖本阶段新增 owner。未运行项目写明“未运行”，不以模拟或旧结果替代。
- 失败先归类为实现错误、设计错误、环境/feature 不可用、旧测试合同、未运行集成或真实性能退化；定位 owner 后局部修复并只重跑受影响项。
- 不吞异常、不补零、不放宽容差、不缩场景、不恢复 retired owner、不混接新旧 ABI、不增加测试专用 production fallback。
- 新增 reducer/counter/control 先记录 Cost Card（bytes、ALU、samples、dispatch、atomics/barriers、readback/map、working set、ideal/expected/worst）；为省工作引入的优化另行测量 0/50/100% 采样收益与 break-even。

## 9. 追加授权：资格与覆盖逐步补全（2026-10-28）

用户已授权继续完善正式成本、Dungeon、导出/原生保存、长时间/画质组合和有价值的细粒度指标。A–E功能状态不回滚，也不虚构Stage F或自动启动其他渲染模块；当前先闭合完整输入与可复现配对成本实验，再串行推进后续单元。所有资格按实际结果分别授予，不用单机功能成功替代全部完成。

| 顺序 | 功能闭环与退出边界 | 当前状态 |
| --- | --- | --- |
| Q1 完整输入与配对成本 | 完整Dungeon发布闭包→实景Capture/Compare/释放；Bistro/Dungeon同目标帧数、四轮交错四模式，保留原样本/无效原因；条件满足的本机差值才可显示 | 实验闭环完成；不是正式性能资格，结果见下文 |
| Q2 导出和成本归因 | 原生Save成功/取消/失败、同一artifact的流式file与Blob对照、冷/热Compare和UI归因；记录支持的进程/JS内存范围和未测总峰值 | 自动化闭包与本机归因已验证；原生picker、OS失败和总峰值仍未验证，不宣称Q2全部关闭；见下文 |
| Q3 持续运行与画质组合 | 真实hello-hdr、明确近景相机/材质/MASK/VSM/mip、效果组合、持续运行与恢复，保留截图/错误/资源上界；其他设备独立执行相同输入 | 本机集中功能/有界持续运行/明确视图观察闭合；逐像素参考画质、小时级/热稳态及跨设备资格未取得，见下文；停在Q4边界 |
| Q4 有价值的生产者补证 | 依据前述具体异常选择最少新增指标，逐个完成producer/reset/容量/identity/readback/Store/UI/Capture；没有问题与必要成本依据不加计数 | 本轮SCGI异步提交观测闭环完成；集中结果见本节末，不扩展其他后置指标，不授予正式性能资格 |

**Q1实施边界**：只改验证lab、既有demo观测reset接口与必要资产发布/文档；不改Renderer/shader/队列。新统计helper为本地glue，复用现有Chrome/Playwright launcher、publisher和原demo bounded CPU/interval采样，不新建benchmark框架或第二诊断history。32条auxiliary目录drop按原容量暴露，不为得到好看结果扩容。先完成工具，再集中运行统计回归、两个宿主类型检查、完整实景与串行多轮；失败分类定位，不恢复旧路径。

### Q1输入修复与原失败

原始Dungeon的404仍保留在第7节。进一步核实：组合清单的25份纹理目录全部缺失，不能把只有geometry文件当完整包。本地`.local/models/dungeon-playground-cooked/composed`经现有`scenePackageFiles`完整hash/receipt/payload检查，源场景hash `30ac593f992901bea095adf76d8ef11ee724415ed562a20c5883ecd48442c306`、geometry hash `c702d3efeeee916f2d5d78088b1599d9c30d61c61de392ca6a7537731ad7a1de`、triangles86875、842 primitives、33 materials、framing/playground均与原目标一致。使用既有`publishScenePackage`先发布不可变依赖、最后替换清单；没有重编码纹理、占位资源、缩场景或关闭效果。新包829个对象、15,352,306B；仍是原fixed High且qualityEvaluated=false，不提升纹理质量资格。原清单备份`.local/validation/devtools-qualification/dungeon-original-manifest.json`。

初次修复后实景`run.mjs --scene dungeon --frames 64`已通过且view-settled；随后在最终源码下重跑通过，结果见下节。发布产物仍按既有政策本地使用，清单入Git不代表忽略的大型依赖已经远程分发。

成本实验首次256帧Capture被`checkCaptureByteReservation`正确拒绝：默认512 spans/frame与48 metrics/frame的JSON最坏预留超过当前budgetBytes387,631,232；原失败`.local/validation/devtools-qualification/dungeon-cost/report.json`。不放宽生产容量，改为四模式共同使用128帧目标窗口、120帧warmup、四轮Williams交错顺序；实际超出目标的帧数/CPU样本/interval全部保存，不宣称边界恰好128帧。样本环600满或缺失使窗口无效。Capture终态/导出及冷查询不放进计时窗口；Capture中的实际recording/terminal转换仍按真实帧区间声明，不将其冒称恒定稳态GPU成本。

### Q1集中结果与不能提升的结论

- 新增`validation/labs/devtools-integration/cost.mjs`及小型统计helper；回归放`tools/tests/devtools-cost-statistics.test.mjs`，由既有tooling-suites自动发现。3/3检查覆盖交错表位置/有向carryover、nearest-rank空/坏样本、未知sensor/条件变化/热漂移拒绝delta。两个demo独立TypeScript检查通过；Engine源码未改，`verifyTestBuild`确认既有source SHA256 `41e4e536647123226a51ce651c9a1f413b530473d1a00dfa22b70dd334d705b0`仍新鲜，不重跑未受影响shader/ABI。docs-verify为0 findings、87既有历史warnings。
- 最终Dungeon全链路`.local/validation/devtools-qualification/dungeon-final/`：1920×1080/DPR1、完整86,875源triangles、842 primitives、33 materials、默认VSM/native temporal/HZB和原效果；实际view-settled，A64帧/B32帧均finalized，A每帧69个native GPU scopes、6,592条timing全部available；metrics available2240、not-applicable256、not-instrumented128；owner readback1972B/frame。auxiliary drops134照实保留，资源/streaming observation齐备。真实UI Blob下载JSON与retained B逐字段一致，文件导入/Compare/Trace导出通过；未知device/driver/residency/thermal时Compare仍禁用delta，没有伪填。page/console/network错误数组为空，释放textureOwnerZero=true、geometry totalBytes=0。实际场景/UI/Compare截图已检查；不是近景材质或完整画质验收。
- 本机RTX2060 SUPER / driver610.88 / Chrome156.0.8078.48硬件，两场景串行，各16窗口、四份128帧Capture及完整source fingerprint；结果目录`.local/validation/devtools-qualification/{dungeon,bistro}-cost-128/`。窗口实际Dungeon129–134帧、Bistro129–131帧，均保留原样本而非截取最好的128帧。两场景执行/错误/释放/源码检查通过；`accepted=true`仅表示这些检查，不代表所有窗口有效或性能通过。

下表是**四个独立窗口分位数的范围**（ms），不是池化的全局分位数或净诊断税；CPU只含同步demo draw，interval是submitted interval，不是GPU elapsed或presentation。

| 场景/模式 | 每窗口CPU P50范围 | 每窗口CPU P95范围 | 每窗口submitted interval P95范围 |
| --- | --- | --- | --- |
| Dungeon Off | 1.050–1.455 | 1.495–2.135 | 18.060–18.370 |
| Dungeon Live hidden | 1.305–1.595 | 2.065–2.515 | 18.100–18.240 |
| Dungeon Live visible | 1.140–1.365 | 1.650–2.345 | 18.130–18.210 |
| Dungeon Capture | 1.530–1.885 | 2.195–2.940 | 18.080–18.310 |
| Bistro Off | 1.365–1.595 | 1.945–2.480 | 18.165–18.375 |
| Bistro Live hidden | 1.470–1.770 | 2.015–3.185 | 18.225–18.965 |
| Bistro Live visible | 1.460–1.620 | 2.055–2.580 | 18.375–18.565 |
| Bistro Capture | 2.015–2.385 | 2.680–4.300 | 19.280–19.850 |

Dungeon12/12配对通过本轮端点/样本筛查；Bistro仅6/12通过，其他delta为null。Bistro round2 Live hidden实际推进129帧，但host只保留118份CPU/interval有效样本；源码的stableView/stableFrames/visibility采样门控并非每个提交都记录，当前原样本不足以唯一确定是哪一个条件瞬变，不补造漏样、不把两端settled当全程稳定。其他拒绝包含graphics clock跨度>5%。无效窗口也保留在表中，用于识别实验局限，不参与有效配对。Capture四份均finalized，但Dungeon auxiliary drops243/258/258/258、Bistro244/258/258/257；这些是辅助目录丢弃，不冒称全事件覆盖。

本轮没有独立控制外部CPU/GPU后台负载，也没有全程热/clock采样、allocation/GC归因、实际presentation或Off GPU elapsed；Dungeon温度端点总体63–69°C。短窗口端点筛查不能消除JIT/调度/热漂移。已有数据提示详细Capture的同步CPU更高、Bistro Capture interval有增加，仍只是候选线索；不将Live visible较低的局部CPU值解释为UI带来加速。UI自身异步query/render需要Q2结合CDP task/显式冷动作归因。跨设备、正式净开销、长期稳态与完整画质仍未取得资格，不用`accepted`或12个有效配对升级性能claim。

### Q2实施与集中结果（2026-10-28）

开工基线`master @ 32b91e51`。仅改独立UI导出sink、单次attempt统计、demo公共chunk出口、定向测试和归因lab；没有改Renderer/shader/生产GPU资源、query/ring/readback/submit。完整Dungeon输入沿Q1，不重建资产、不降效果。新增`ExportDownload::streamExport`复用浏览器顺序write/close/abort；iterator创建/生产/写入/close失败与dispose统一收口，abort/return失败保留原错误。picker取消不触发Blob，新attempt立即覆盖旧成功；picker返回前panel已dispose时不得createWritable。UI只增O(1)累计query+DOM wall，未建第二history。

**Cost Card**：新增GPU工作与资源均0；stream仍逐chunk等待、不聚合整文件，沿Runtime现有完整字节预算预检后再次产chunk，UTF-8计数增加每chunk短暂编码buffer；一个TextEncoder/一个stats record、每chunk clock和一次whole-page heap采样，不保留chunk数组。Blob沿既有整文件parts/Blob；离线validate/Compare保留全部校验和现有容量，未为了降低数字添加trusted缓存/旁路。可见refresh每次加一个累计值，hidden不query/draw；采样器与OS查询仅在lab，不进入Runtime正常路径。容量有界不意味着低分配或低峰值。

`validation/labs/devtools-integration/export-cost.mjs`沿原Chrome launcher/公共host，完整86,875 triangles Dungeon、1920×1080/DPR1、默认相机/效果、RTX2060 SUPER / driver610.88 / Chrome156.0.8078.48硬件。最终自动化产物`.local/validation/devtools-q2/cost-final/`，source fingerprint在运行末重新核对；128帧finalized Capture、5,762,267B，SHA256 `9b8b96a4a5038bd5b45b542a4dc4b9c90934842f00c3ffab84e1666cfb2d4e76`，auxiliaryDroppedRecords=242照实保留。五次真实OPFS stream与五次真实UI Blob下载均与同一artifact逐字节hash一致，142 chunks；GPU场景只在首段UI观察中持续运行，随后使用原pause control暂停、mode Off，保留资源做离线归因，不能冒称Q1稳态或GPU性能比较。

| 显式动作（各5次） | 页内调用wall范围 ms | CDP采样累计分配范围 B | 归因范围 |
| --- | ---: | ---: | --- |
| materialize Capture | 84.61–96.40 | 36,537,744–39,200,920 | 原chunk预检/生产、snapshot、join、parse及验证 |
| OPFS stream | produce 35.72–46.15；write等待167.00–209.95；close 1.49–2.69 | 17,726,564–20,303,308 | 真实browser file sink，另含读取/hash；不是原生picker |
| UI Blob生产/发起下载 | 38.84–47.04 | 17,061,376–20,115,204 | 未包含下载落盘完成；自动化端到端157.92–178.14ms含等待/读取 |
| 页内validate | 33.66–47.04 | 10,181,760–10,854,372 | 同一已materialize artifact，含序列化字节上限和完整校验 |
| 页内Compare | 242.23–272.03 | 149,872,908–155,837,932 | 含双方重新validate、canonical/collect及排序，145 rows |
| 页内Trace目录 | 36.44–48.57 | 11,562,860–13,835,976 | 含重新validate和clock目录，不含事件chunk导出 |
| UI两文件导入→Compare | 端到端2435.51–2597.45 | 654,090,100–675,218,240 | 含Playwright文件payload传输，绝非UI净分配 |

首次动作不是新V8/JIT冷启动，后四次只是同页重复；CPU100µs/heap16KiB采样有observer税，raw profiles保留，不当无观察器P50/P95。单独不启用这些采样器的公开Compare调用五次213.26–238.63ms仍含双方校验，也不当独立CPU净成本。allocation sample是累计分配估计而非同时存活峰值；CPU profile timeDeltas是按leaf归属的采样wall interval，不是精确CPU self time。页内profile将Compare主要热点定位到`canonical/collect`及反复验证，将materialization/stream主要分配定位到`chunks/snapshot`，没有将GPU/驱动时间或自动化传输归给UI。Compare的真实分配偏大是已识别成本，不以“只在冷路径”宣称已优化或低内存达标；本轮不因此扩张新cache/store架构。

Live UI先hidden→visible→visible→hidden，各约2s；hidden两段refresh/queryDOM增量均0，可见21/20次刷新分别累计70.87/65.12ms query+DOM（约3.37/3.26ms每次）。它排除layout/paint/compositor；全页TaskDuration分别368.31/589.89/564.25/341.41ms，包含Renderer和浏览器其他工作，不相减冒称精确UI净税。UI观察未启CPU/heap profiler，与离线profile分开。

**内存与失败**：逐chunk记录的全页JS heap观测最高OPFS223,568,174B、Blob224,051,520B，materialize动作后checkpoint最高252,403,840B；clear/dispose/强制GC后91,396,504B。Windows仅记录本次CDP拥有的browser/renderer/GPU/service进程working set/private bytes，并有暂停离线前baseline、结束checkpoint；共享页/驱动native/已保留Capture/场景资源/GC时机未隔离，不把差值当DevTools净内存，不把checkpoint称总峰值，`totalBrowserNativeGpuPeakBytes=null`。没有据一次GC后的下降证明长期无泄漏。真实OPFS向已close sink写入得到TypeError；生产中途dispose触发abort，原文件内容不变。OS权限拒绝、磁盘满和原生picker失败不是这些OPFS测试的等价覆盖。

自动实验accepted=true仅表示hash/错误聚合/源码一致/释放检查通过；page/console/network错误为空，release后textureOwnerZero=true、geometry totalBytes=0。原失败`cost-first`是隐藏折叠区的pause checkbox不可由Playwright check点击，lab改为触发原DOM change；不改生产暂停或放宽断言。`cost-second`是较早通过结果，最终以`cost-final`为准，不混用artifact hash。

集中typecheck、新鲜build:test、`devtools-export + devtools-offline`共11/11通过；两个实景宿主独立TypeScript检查通过。6项新export测试覆盖UTF-8/order、write失败关闭producer/abort、末次write后dispose、producer+abort双错、iterator创建失败仍abort、producer触发dispose不继续write。原`devtools-ui`首次在旧文案`Export Blob`大小写断言失败，GPU/scoped/page errors为空；新文案为`Export blob`，测试同步文字并增加真实attempt/status/sink断言，不改产品路径来迁就旧断言。首失败保留`ui-final.json`，集中复跑结果单列，不覆盖原失败。

最终`devtools-ui`真实GPU复跑通过（`.local/validation/devtools-q2/ui-close.json`），source SHA256 `f7023272d4e680269a4ba6e68ac82b1b7f64e1f94ee56049cffb2f7baade375d`、oracle SHA256 `fa4b0ab263b0d742c7ec2b2d40c70eace4c92949392f51d61521d9fd639057a9`；覆盖原DOM/旧帧/hidden/controls abort-retry/Debug Views/resize/3帧Capture/真实Blob/离线导入Compare与Trace/device recovery新port，checkpoint额外submit=0。GPU/scoped/page errors为空；保留原403 console项与Deliberate pre-submit abort记录，不称console全空。没有重跑未受影响shader数值或Q1配对实验。`docs-verify`为0 findings、87既有历史warnings；格式和diff whitespace检查通过。

### Q2尚未获得的资格与下一步

- **原生Save**：先前headless/CDP launcher隐藏窗口，改用已有headed launch；Windows UI工具因不能可靠确定浏览器URL而停止，未发生真实Save或cancel，不能以OPFS/Blob冒充。lab `--native`使用隔离Chrome和真实按钮/系统picker，`ready.json`给出目标路径；必须实际保存后读取`native-capture.json`与同次Capture hash/字段一致，再实际取消下一attempt，核对cancelled/0 bytes/no Blob。待该交互真实完成才更新状态。
- **OS故障与总峰值**：未制造受控原生权限拒绝/磁盘满；没有覆盖整个export间隔的浏览器/native/GPU联合内存峰值或干净对照净增量。保持明确未验证，不伪造数值或通过标记。`--native`的report始终单独保留accepted=false直到真实动作与释放等检查完成。
- Q2提交时停在Q3边界；后续用户已明确允许原生保存阻塞项保持未验证，先推进下文Q3。原生Save成功/取消、有条件的OS失败与总峰值仍是独立缺口，不因Q3启动或本机自动实验通过而提升。正式整帧GPU elapsed、全程热稳态、净成本与跨设备资格也保持原边界。

### Q3追加授权与实施边界（2026-10-28）

用户明确授权Q2原生保存受阻项先保持未验证，继续Q3；因此Q2人工/OS/总峰值缺口不作为Q3前置，也不追认为通过。开工基线`2abd58f8`，复用现有完整Dungeon/Bistro/hello-hdr与Chrome launcher，不移植新渲染算法，不启动Q4。`sustained.mjs`是同一公共Runtime的验证consumer，不是新性能框架；新增demo retention冷查询只读bounded概要/目录计数。hello-hdr只在`performanceCapture=1`暴露相同公共host，controlled device.destroy后调用Renderer现有recovery并使用新port，不模拟device lost或重写恢复算法。Bistro原自动相机glue调用FirstPersonControls.reset会恢复旧位置，近景实际未移动；改为stop/lookAt同步控制器，验证必须断言实际相机，不能仅因setCamera返回就声称近景完成。

集中协议：每个完整实景先确认原输入/纹理与geometry refinement，默认视图→明确近景→实际已有效果组合（复杂场景AO/SSSR/native temporal/bloom/VSM/HZB；Dungeon另用既有balanced SCGI）→广景需求变化；每个关键视图保留32帧真实Capture、原配置/topology、shape-valid/invalid VisibilityKey计数和截图。HDR维持其真实authored IBL/temporal bypass配置并遍历4个已有tone mapper，不把名为Venice Mask的全opaque模型当AlphaTest MASK覆盖。持续阶段固定相机/效果，Live hidden每30秒记录实际提交、H帧回收、typed reservation/目录容量、原资源账本、streaming错误、全页JS heap与硬件sensor；不启allocation profiler/强制GC，不用短checkpoint授予热稳态/净性能/泄漏资格。结束集中resize→restore、UI重新连接、HDR真实单Product device recovery、终态Capture及fence释放检查。

截图只支持明确视图的目视检查，完整mip目录/exact-R8 metadata不等于正确LOD/边缘数值，shape-valid key不等于三角身份正确。没有独立参考渲染/逐像素预期、实际第二硬件或小时级运行的部分必须保持未验证。不得因已有correctness/容量通过就把全部画质、跨设备或长期热稳定状态改成通过。实际结果在本节追加，不新增独立权威报告。

**Q3 Cost Card**：采集机制没有新增正式GPU资源类型、Shader、query/readback ring、work dispatch或submit。关键视图的32帧Capture显式启用既有Visibility reducer（额外全屏scan的已有成本），只在Capture发生，持续Live不启；不得把这段额外工作算成正常渲染基线。retention只在checkpoint冷读≤H+C个frame概要及有界目录，不snapshot所有帧；lab每30秒读取原资源/streaming账本、JS heap和nvidia-smi，本身有CPU观察成本，产物仅在本地文件。HDR诊断host按显式query启用原512帧budget（Live/Capture typed reservation沿已有30,477,568B），正常入口不mount UI、不启采集；错误列表≤64。query退休promise只保存实际待退休generations，冷release扫描该world，成功立即移除、失败留原quarantine；不加逐帧查询。后续纹理叶子修复会让缺漏的自定义图真正分配其必要的原TextureProducts，不能将正确执行相对原失败路径的bytes算作“零GPU成本”或净提速；仍由原16本地slot/descriptor/驻留预算作创建前admission。没有新生产history、GPU算法、算法来源adoption或对照净提速声明。

**保留原失败**：`dungeon-first`在`gi=1`的240s startup等待超时，但原始`diagnostic-loading.json/png`证明实际frame4570、owner view-settled/textureFull/geometryTarget/VSM valid、无page/console/network错误；demo的firstUsefulMs/fullQualityMs仍null。源码追踪确认SCGI的`renderFrame` generator在Promise后提交，demo仅凭同步render前后frame_count差触发完成观测，漏掉真实异步提交。修复为原onFrameFinished→原queue fence观察，完成后移除listener，release也移除；不是跳过原质量条件、放宽timeout、关闭GI或把原失败追认为通过。同步demo CPU/回调采样仍只覆盖同步attempt，不用其零样本/0FPS外推SCGI真实提交或整Renderer CPU；本轮真实帧推进只读Renderer计数与canonical Capture。正式timing采样扩展不在Q3顺手完成。

`dungeon-close`真实持续600s及41,572个新增提交、32帧视图Capture、resize/UI操作完成，但最终release失败`TextureResidency did not reach zero after release fence`，accepted=false；保留原report/截图，不把固定账本当释放通过。源码追到SCGI query publication的`retainQuery`持有NativeMaterial→TextureResidency和Product页lease，而`releasePackedScene`只等待withdrawal GPU fence、未退出该world query consumer。已局部修复原owner：取消pending preparation，withdrawal submit后调用`ScgiRenderer/ScgiQueryScenePublication.releaseWorld`等待active及以前retiring query generations的consumer/feedback fences，再进入原Product销毁；其他world不被关闭。Renderer以weak scene key保留withdrawal后的query release promise至成功，普通/Product重试都不能把原失败抹成成功。没有empty render、新submit、强制destroy未完成lease或吞异常；实际GPU局部回归与实景释放复跑结果另记。新增CPU合同只验证publication/多代lease/其他world/失败重试，不冒充真实GPU释放。

### Q3集中结果、返工与资格边界

真实GPU作业串行，RTX2060 SUPER 8192MiB / driver610.88 / Chrome156.0.8078.48硬件adapter；完整输入、1920×1080/DPR1，未缩场景、降分辨率、替换纹理或关闭原场景必要工作。原始Capture/截图/错误/每30秒checkpoint及每次source fingerprint保留在`.local/validation/devtools-q3/`；产物不入Git。`accepted=true`只授予该脚本实际断言的功能、容量、无记录错误、源码一致与释放，不授予性能/参考图像/全部画质资格。

| 持续实验 | 实际持续区间 / 新增提交 | Live历史 / typed reservation | 原资源账本观测 B | 全页JS heap checkpoint范围 B |
| --- | --- | --- | --- | --- |
| `dungeon-final`，balanced SCGI及AO/SSSR/native temporal/bloom/VSM/HZB | 600,374.63ms / 41,258帧 | 120 / 30,477,568B | 1,120,920,337恒定 | 75,605,840–120,367,464 |
| `bistro-final`，同已有效果组合、不含SCGI | 600,355.41ms / 33,940帧 | 120 / 30,477,568B | 初始959,149,300；首30s后959,148,276恒定 | 118,297,376–176,502,740 |

两个10分钟实验的hidden UI refresh/query+DOM累计值均未增长；每次真实提交继续推进，目录未超容量，结束Capture均32帧submitted/complete、timings全部available、validKeyPixels>0且invalidKeyPixels=0。Dungeon视图auxiliary drops101–122，Bistro58–82，按原容量暴露；不是完整observation覆盖。Bistro初始1024B差来自`VirtualTextureResidency/upload`退出，之后created/destroyed计数也固定，不能写成从首点所有资源绝对恒定。两者resize 1280×720→1920×1080、UI重连及最终textureOwnerZero=true/geometry totalBytes=0，page/console/network错误数组为空。温度/clock仍变化（例如Dungeon端点74→83°C、Bistro75→83°C），分钟级固定账本与heap波动不证明热稳态、无泄漏、工具净开销或物理VRAM上界。

**近景补证而非追认旧截图**：首轮固定等待120/180帧后，Dungeon近景`texturesFull=false`、Bistro部分视图也仍refining。`sustained.mjs`增加只观察原owner的有界`--refinement-seconds`等待，超时如实记录`settled=false`，不跳质量条件、不把accepted当全mip通过。Bistro原MASK far坐标落在对面建筑内部，截图中树被遮挡；保留`bistro-final`原图，但该图不算MASK远景覆盖。`bistro-views-close`将far改为同视线1.4倍near距离、位于街道内，目标仍为原Italian_Cypress1、material #1 `Foliage_Leaves.DoubleSided`，near `[-4,5.02,-13]`、far `[-1.9596,5.02,-10.2096]`、target `[-9.101,5.02,-19.976]`。实际坐标断言及目视截图均确认原树可见，5个需求变化视图都view-settled（近景额外约4.80s、MASK near约5.91s、far约1.08s），原textureFull/geometryTarget/vsmValid=true；32帧Capture/resize/最终释放通过。该次仅60.34s/3283帧补证，不冒称另一次10分钟或独立参考图像对比。

**SCGI GPU回归根因与集中修复**：保留`scgi-production-close.json`的scalar-r→data-rgb旧fixture合同失败；按现有occlusion槽要求用相同像素/mip的data-rgb输入，没有生产语义旁路。后续`scgi-production-final.json`在Product上传报`undefined[0]`；独立CDP exception暂停（仅本地debug产物`scgi-debug.json`）追到`TextureResidency.stage`描述符检查。真正实现错误是`PcMaterialTextures.materialTextureLeaves`仍只枚举Standard槽位，而custom Appearance Graph有8份真实color图纹理及2个VT sampler，未进入allocations。局部改为编译后`appearance.samples`唯一活跃叶子，原准备与驻留consumer统一使用；常量消除后无consumer的纹理不保留，不为fixture回填Standard槽位。新CPU回归验证自定义活跃叶子/重复采样去重/死图叶子及无关Standard纹理排除/返回Standard图。

`scgi-production-close-final.json`继续发现旧oracle只复制256B VSM uniform、写旧word46，当前真实VSM投影ABI为432B；Dawn警告明确报告binding过小、整命令无效，后续零场值不是可以放宽的光照容差。测试改用既有`VSM_PROJECTION_CONSTANT_BYTES`完整复制/绑定及`VSM_CONTROL_WORD+2`滤波模式，保留全部原数值/曝光/条带/重映射/粗页采样断言。未改Shader、VSM算法、质量或生产ABI。

最终`scgi-production-vsm-abi-close.json`真实硬件GPU **passed**：valid=800、positive=800，10个原sampling/window组合及abort/retry、16 storage/16 sampled bindings、内部4K、submitted notification失败、device recovery、pending resize、world切换、原HDR/rigid mutation和新增queryLeaseRelease=true均完成。source SHA256 `f8c1e30d2359031d343c63e2a44307f06b4240eab5139a2e7209ee81781eee62`，oracle SHA256 `5f0e55a8404ac1ec29a59a2cfd756762ad65bc50b401255ed732d0ce0ac19f0a`。GPU/scoped/page errors为空；仍保留既有403 console项和Windows powerPreference警告，不称console全空。它验证原小型生产路径，不代替完整实景或gather profile全部资格。

Engine typecheck、新鲜build:test及`appearance-graph + scgi-query-scene-publication + devtools-runtime`集中43/43通过；HDR/Dungeon/Bistro三宿主独立类型检查通过。没有因patch反复运行完整测试、重跑Q1成本或新增benchmark/算法框架。该轮生产改动仅为暴露的活跃纹理清单与SCGI lease生命周期正确性修复，其余为demo观测/验证consumer和文档。

HDR收尾首次`hdr-final`由用户主动叫停，report未终态、accepted=false，不计为完成。后续`hdr-close-final`在持续60s checkpoint发现frame2676→615、session改变、Live清空，正确失败；原Vite服务日志同时记录09:40:05的page reload。Engine `verifyTestBuild`仍确认相同source/output SHA，无device lost或page/console/network错误；这是开发宿主热刷新打断测量，不把重启前后帧拼接成持续窗口。lab仅对`/@vite/client`返回空ES模块以关闭开发HMR，并增加窗口session恒定断言；场景、Engine、Worker和资产请求未替换，未改Vite配置或Renderer。后续独立完整运行单列，不覆盖失败产物。

上述HMR隔离首次尝试对`/@vite/client`返回空模块，Vite转换后的模块还依赖其`createHotContext`等导出，导致宿主未启动；该次`hdr-final-closed`已中止，无accepted结果，不当GPU失败或通过。最终lab保留原Vite模块和错误通道，仅在本机dev WebSocket中过滤`full-reload/update`消息并计数，原源码末端fingerprint检查和持续session恒定断言仍执行；不替换生产模块/资产/Worker，不修改构建配置。

**HDR恢复原失败与返工**：`hdr-session-close`持续180.40s/10,780帧后真实device.destroy恢复、新session、32帧Capture、纹理/几何释放都已执行，但page error出现Resource137/164重复释放，accepted=false；不因资源终值为0而改写成功。60s定向复现`hdr-recovery-diagnose`通过，不能据此否定间歇失败；再跑`hdr-recovery-close-final`捕获完整stack，明确`FinalPixelLightingPublication.release ← completed`晚到callback。原device.lost先销毁allocation，fence成功callback随后无条件state=free，导致第二次销毁；失败callback也可能把destroyed复活为poisoned。局部补充两个callback对destroyed终态检查，原ResourceAccounting仍严格抛重复释放，不吞异常或改变Renderer恢复策略。CPU测试按实际lost→成功/失败晚到fence两种次序验证每个buffer只destroy一次、账本归零及重复owner.destroy安全。首次局部测试缺GPUBufferUsage测试常量，另有同文件旧ranges112B断言与当前128B ABI失配，均保留`unit-lifecycle.txt`；只补测试host常量、引用原`FINAL_PIXEL_LIGHTING_RANGES_BYTES`，7/7复跑通过，不改生产ABI/Shader/容差。该修复仅在fence冷回调增加终态分支，无新增GPU资源/work/submit。

**最终HDR闭环**：`hdr-qualified-local`在最后生命周期修复后accepted=true，完整Venice Mask 295,600 triangles/5 materials/15份1024²全mip TextureProducts和真实Venice Sunset HDR，维持authored temporal bypass/HZB/AO/VSM/Bloom off（不是以关闭效果换通过），遍历neutral/aces/reinhard/engine四个原tone mapper。持续180,341.36ms、10,819个提交，Live保持120帧/30,477,568B reservation、hidden UI累计refresh/queryDOM不变；资源账本首点217,202,875B，首30s后192,319,675B固定，JS heap checkpoint36,529,832–42,729,500B。传感器59°C/1470MHz只是这些采样点，不是正式热稳态资格。默认/近景/持续结束/恢复后各32帧Capture全部submitted/complete，分别992条timing available，auxiliary drops15/42/42/17，valid pixels272,150/704,795、malformed0。近景原refinement=view-settled且texturesFull/geometryTarget/vsmValid=true；最后一项对该authored无VSM配置只作owner就绪，不当VSM效果测试。真实device.destroy→原recoverAfterDeviceLoss后session从`renderer-ee1ddfad-9fa6-455a-94a5-47d165ba1e9d`换为`renderer-87e7cccc-fa6a-4e3d-9666-faaf1c56a46c`，resize/UI重连、恢复后Capture、textureOwnerZero/geometry0均通过，page/console/network与gpuErrors均空，blockedHotReloads=0。目视检查近景及恢复后模型/材质/HDR实图，无明显空白或几何缺失；不提升source-reference、材质数值或AlphaTest资格，该模型仍全OPAQUE。原60s通过和两个恢复失败不覆盖/合并成此结果。

**最终Dungeon近景闭环**：`dungeon-near-close --seconds 60 --refinement-seconds 120`在最终Engine上accepted=true；相机为原closeView真实坐标，仍是完整86,875 triangles/842 primitives/33 materials原Dungeon+playground输入、gi=1 balanced SCGI、原完整AO/SSSR/native temporal/bloom/VSM/HZB。近景120帧后原纹理需求仍未齐，继续只观察owner，实际额外等待51.32s才view-settled；近景组合与回广景随后也各自view-settled，texturesFull/geometryTarget/vsmValid=true、无error。这说明固定等120帧不足以证明细mip就绪，不将原未齐截图追认通过。默认/近景/组合/广景/结束各32帧submitted/complete，timing全部available、validKeyPixels>0/malformed0，auxiliary drops100/120/120/120/120；原截图已目视检查房间/道具/材质及投影，不是材质参考渲染或VSM边缘数值资格。该次补证固定窗口60.41s/760帧，Live120、hidden UI累计值不变，resize/重连、textureOwnerZero=true/geometry0、page/console/network为空、blockedHotReloads=0、末端source fingerprint一致；较慢的真实推进照实保存，不将其与先前10分钟/41,258帧拼成同条件性能分布。

最终集中CPU检查50/50（4个直接相关文件），Engine typecheck/新鲜build:test通过；文档验证、最后GPU新鲜度和结果在提交前收齐。已有Bistro10分钟及MASK近/远景结果源码与本次两项后续修复的影响范围分开：Bistro没有custom Appearance Graph/SCGI，也未执行device loss；不为未受影响结果重复十分钟实验，不宣称其在每个中间revision都重跑。

### Q3关闭范围和Q4边界

本轮授权的本机持续/明确视图/组合/恢复/释放收尾完成，发现的生产错误在原owner返工，失败产物和后续独立通过均保留；没有新的GPU算法、Shader、指标、采集链、依赖或构建配置改动。以下仍**未验证/未取得资格**，不因Q3本机闭合升级：

- 小时级连续运行、全程热稳态、多轮固定热/驻留配对和第二物理设备；本机唯一RTX硬件，远程/虚拟显示适配器不算跨设备。
- 独立source-reference/逐像素材质、normal/LOD/mip选择、MASK边缘/VSM滤波质量、动态运动ghosting与完整质量组合的数值资格。当前明确截图/metadata/shape-valid只是观察证据；Bistro树近远景不是整套质量oracle，HDR全OPAQUE不算MASK。
- 自发驱动reset、复杂多Product同次device recovery及全部容量/OS故障矩阵。只声称本次真实deliberate destroy/单Product恢复和原SCGI小型GPU回归覆盖。
- Q2原生Save成功/取消、OS拒绝/磁盘满和browser/native/GPU总峰值仍受原条件限制；正式整Renderer GPU elapsed P50/P95、DevTools净CPU/GPU/内存开销仍未授予。

**停在Q4边界**：未增加任何后置细粒度计数器；下一轮如获授权，先依据本次真实异常选择一个能由最少生产证据回答的问题，确认来源/覆盖/成本，再闭合producer→Store/query/UI/Capture。比如当前同步demo CPU/interval对SCGI异步提交不全，现有“0 FPS”不能作为全Renderer性能读数；是否补这一观测需在Q4内先定具体合同，不能把它当作所有GPU不推进，也不顺带实现所有设计后置指标。Q2与正式资格缺口保持各自owner，不成为新架构治理或永久兼容层。

**提交前收口**：最后Final Pixel回调修复后的`scgi-production-final-lifecycle.json`再次真实GPU passed，queryLeaseRelease/recovery及原数值组合全部保留，GPU/scoped/page errors为空；仍有原403和powerPreference console项。最终source SHA256 `78623d1b6a6cf1f144b5b8df2ccfc75d55871811b275a0e9930d2c795f46c105`，oracle SHA256仍`5f0e55a8404ac1ec29a59a2cfd756762ad65bc50b401255ed732d0ce0ac19f0a`。该次取代“最后GPU结果待收齐”的临时状态，不改写任何原失败；最终docs-verify为0 findings/87既有历史warnings，diff whitespace检查通过。没有运行完整测试集合、正式性能基准、跨设备或新增GPU指标验证，原因是本轮仅Q3直接受影响闭环，剩余资格明确保留。

### Q4：SCGI异步提交观测（2026-10-28，本轮授权）

基线`5add8768`。本轮只解决Q3已证实的SCGI“同步调用未提交却被显示成零帧率/缺CPU样本”及attempt墙钟误标CPU encode；不是后置GPU指标大扩张，不启动下一渲染模块。最终合同见系统设计§3.1。

**生产闭环**：Dungeon实际`onFrameFinished`通知更新pacing提交时钟/计数和暂停single step；callback同步delta仅用于当前调用内提交事实及retry，不推断异步帧失败。提交interval复用原≤600样本数组，FPS用独立标量窗口，不另建权威frame history；暂停/隐藏/reset边界不混样，release移除listener。可见、未暂停的提交含refinement全部计入FPS，不以资源是否settled来丢真实推进，也不把它授予稳定成本资格；CPU调用样本仍有独立稳定采样条件。同步render()调用样本包括deferred ticks、排除async resume/其他准备callback，改名`renderCallMs`并在快捷读数、详情和observations声明范围，无同步提交的callback frameIndex为null，不指向前一个已提交帧；旧成本脚本若假设每提交恰有一个CPU样本，按原coverage检查拒绝，不能将这些样本提升为whole-Renderer CPU。

Renderer的原SCGI两处yield各记录scope15的async wall occurrence0/1，View prepare scope11按同步段0/1/2拆分；承诺边界是主generator同步段与yield悬挂区间，不覆盖所有准备callback CPU。正常、拒绝、取消经原finally结束，原FrameHandle/slot generation/Store容量与Capture deadline防止过期写入。CPU数据无需GPU清零/读回，不新增GPU资源或submit；无GI只保留一个view segment，不生成假零wait。FrameOverview直接改为`attemptWallMs`，UI/Compare/Trace不再称encode/CPU busy；Capture保留已有host边界wire字段，查询/导出仍由同一Store拥有。Compare scope描述变化不能与旧inclusive View prepare无条件作等义差值。

**Cost Card / 来源**：Local integration，直接复用本地基线的ChangeSignal、FrameCoordinator计数、Runtime CPU scope ticket与既有Store/Capture/Compare/Trace，无新增第三方算法、依赖或移植。GPU ADD为0 bytes/ALU/samples/atomics/barriers/dispatch/pipeline/query/readback/submit；不修改Shader/渲染产品。Live/Capture每个GI admitted attempt最多比原来增加4个timing ticket（2个额外view segment+2个wait），沿原spansPerFrame上界，满时明确dropped，不扩预算；Off ticket为null，不新增scope计时/采集数组。Dungeon每次实际提交增加有限标量更新及原有有界采样；不增加GPU fence或timer。新增成本有界不等于已取得净开销资格。

**集中验证与退出**：先engine typecheck/新鲜build:test、Runtime/Offline/FramePacing定点单测及Dungeon类型检查，再串行真实GPU：完整Dungeon gi=1吞吐模式、gi=1交互模式、gi=0对照；覆盖Off真实帧推进/无Store分配、Live帧率/interval/同步样本、暂停单步恰好一次、16帧Capture的scope occurrence/非重叠/host边界、JSON往返/Compare/Trace、UI语义、resize/release与来源一致。原SCGI生产oracle集中检查生成器取消/重试/恢复等受影响生命周期。不在每个patch后重复全套。真实结果收齐前不标通过；原生Save、OS失败、总峰值、小时级/跨设备/正式whole-Renderer成本和参考画质资格仍保持Q2/Q3原未验证边界。

**实际集中结果**：engine typecheck、新鲜build:test、Dungeon独立类型检查通过；`devtools-runtime + devtools-offline + dungeon-frame-pacing` **37/37通过**。单测保留原identity/abort/retry/deadline/容量/设备epoch合同，新增80ms admitted wall与2/75/3ms分段的query/Capture一致性、Compare/Trace host-wall命名及异步单步/时钟验证。没有恢复旧profiler/history，也没有伪造whole-Renderer CPU。

真实GPU串行，RTX2060 SUPER 8192MiB / driver610.88 / Chrome156.0.8078.48，1920×1080/DPR1，完整Dungeon+playground **86,875 triangles / 842 primitives / 33 materials**，非fixture。`.local/validation/devtools-q4/`下最终三组`accepted=true`，代码fingerprint逐文件完全相同：

| 产物目录 | Off / Live窗口真实提交 | 同步提交callback计数（Off / Live） | 16帧Capture中View段 / wait段 | 其他结果 |
|---|---|---|---|---|
| `scgi-interactive-refinement` | 180 / 181 | 0 / 0 | 48 / 32 | 真实交互pacing；auxiliary drops32，阻止1次dev reload |
| `no-gi-refinement` | 183 / 180 | 182 / 179 | 16 / 0 | 原无GI分支，不填假零wait；auxiliary drops12，dev reload0 |
| `scgi-throughput-refinement` | 181 / 184 | 0 / 0 | 48 / 32 | 原吞吐pacing；auxiliary drops35，dev reload0 |

同步callback列使用自身callback窗口（排除首个interval锚点），不等同提交窗口。三组提交采样数均独立核对等于实际Renderer frame delta，interval样本数等于提交数减1（原600上界内），无同步提交callback的frameIndex为null；修复后SCGI没有同步提交仍显示真实正帧率，refinement不能再抹掉提交。Off reservedTypedArrayBytes=0，Live沿原30,477,568B，样本CPU作用域仍不是逐提交总CPU。每组暂停稳定后Step恰好增加1帧；各16帧submitted/complete，全部timing available，分别4015/1648/4015条，View/wait按producer顺序不重叠且在原attempt host边界内。原JSON export经有界parser往返，Compare生成host-wall/原scope行，Trace明确host-attempt-wall-not-cpu-busy，UI真实截图已目视核对含rail与摘要的正确语义；未知条件不授予成本delta。resize→restore继续推进，最后textureOwnerZero=true / geometry.totalBytes=0；page/console/network errors为空。dev reload只在验证宿主过滤，保留Vite原模块/error通道，fingerprint不变；不把该运行方式或以上窗口提升为固定条件性能资格。

`scgi-production.json`真实GPU **passed**：valid=800/positive=800、原10个sampling/window组合、abort/retry、16 storage/16 sampled bindings、内部4K、submitted notification失败、恢复/world切换/queryLease释放及新增`diagnosticSuspensionCancelRetry=true`。新增检查在实际第一处yield悬挂时resize同步取消：旧attempt为aborted、wait关闭，retry沿相同rendererFrameIndex但不同attemptSerial，旧wait不被晚到promise改写。GPU/scoped/page errors为空，保留既有403 console项与Windows powerPreference警告，不称console全空。最终source SHA256 `7afae2755e91b0ad17b83014a180bbe907b634014a947bb35f471f19de8432ec`，oracle SHA256 `50846000ef1de62b6e7fa02dfd50350b41fa2f6ca16319aebdafb39094f8015f`。

**失败与返工保留**：早期脚本未打开Frame/profiling折叠区、交互模式的DevTools overlay遮挡原控件，均通过真实展开/原disposeUi修正验证动作，不修改生产可见性或强制点击。开始时间相同的0ms wait被脚本先拼View/wait再排序打乱，改按真实producer顺序检查，不放宽非重叠断言；parser缺少必需limits为调用错误，改传有界limits，不放宽生产parser。上述原产物与中间通过均保留，不追认为最终source结果。`scgi-interactive-final`另暴露**实际实现问题**：FPS错误沿用settled成本门槛，在真实refinement时提交继续但采样被清空；生产修复为吞吐与稳定成本资格分开，再独立完成上述三组最终验证。

**Q4退出**：本轮选定的观测闭环完成，停在DevTools模块边界。仅增加必要host scope/事件接线，没有新GPU算法、Shader、counter/readback链、依赖或构建配置。系统设计仍为目标唯一authority，本计划仍为执行/结果唯一authority；来源账本只记本地复用。Q2人工原生Save/OS失败/总内存峰值、Q3小时级/跨设备/严格参考画质与正式成本资格继续未验证；它们不被本轮重标通过，也不是其他引擎模块统一启动前置。不启动新模块，不承诺把全部后置细粒度指标实现。
