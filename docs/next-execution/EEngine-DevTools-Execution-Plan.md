---
id: eengine-devtools-execution-plan
state: current
verifies:
  files:
    - OEngine/src/devtools
    - OEngine/src/debug/GpuReadbackRing.ts
    - OEngine/src/framegraph
    - OEngine/src/gpu/GpuQueueEvidence.ts
    - OEngine/src/gpu/ResourceAccounting.ts
    - OEngine/src/render/FrameCoordinator.ts
    - OEngine/src/render/pipeline/RendererCore.ts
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
    - OEngine/src/debug/RenderDebugView.ts
    - examples/shared/devtools-host.ts
    - validation
---

# EEngine DevTools 执行计划

唯一目标架构是[DevTools 系统设计](../next-design/EEngine-DevTools-System-Spec.md)。本计划是唯一实现顺序与退出条件；历史提案只用于追溯。源码优先，阶段状态不复制到 workstream 入口。审计基线为 `master @ eb483f4a70f8b55d32b9f8c65b514c4dc2c68bee`（2026-10-27）。

## 1. 当前状态和推进规则

- Stage A（审计、核心闭包、Hard Cutover）已完成。`DevToolsRuntime -> FrameStore` 已是唯一诊断 writer；Renderer、FrameCoordinator、FrameGraph、native scope、GPU timing/readback、queue issued serial、ResourceAccounting 和 device-loss 入口已经接通。
- Stage B（工作证据）进行中，B1 Geometry、B2 Visibility 已闭合；用户追加授权 B2 后完成下述局部验证，当前停在 B3 未启动边界。
- Stage C–E 尚未开始：资源/驻留与启动观察、独立 UI/controls/debug views、Capture/Compare/成本资格和整合收口均不得提前宣称完成。
- 不恢复旧 profiler、Inspector、旧 history 或永久 adapter；不新建第二 Store、第二 readback ring、第二 feedback ring 或测试专用 production path。
- 阶段内可暂时断链；阶段边界只允许一套 production ownership。每个大阶段结束后集中验证，未运行的实景、GPU、成本和性能项明确归属后续阶段。

## 2. 阶段总览

| 阶段 | 交付闭环 | 依赖 | 状态 |
|---|---|---|---|
| A | 审计、唯一 identity/Store、GPU 异步机制、生产 Hard Cutover、旧系统删除 | 源码审计 | 已完成 |
| B | 真实 Work Evidence：Geometry → Visibility → VSM → Surface/Lighting/Temporal | A | 当前进行 |
| C | ResourceAccounting、Residency/Streaming、启动 jobs 与 device/recovery 观察 | B 的 source/coverage 规则 | 未开始 |
| D | 独立 DOM+Canvas2D UI、Controls、Debug Views | B、C | 未开始 |
| E | Capture/Export/Compare、实景解释、Off/Live/Capture 成本和最终集成 | B、C、D | 未开始 |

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

## 4. Stage B — Work Evidence 闭环（当前阶段）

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

#### B3 VSM、Lighting/GI、Surface/Material、Temporal/Post

按实际 producer 顺序连续接入，不并行铺开未来效果：

- VSM：invalidation、allocation/admission、raster header、pending/selected/dirty 的来源和复用时机分开；无 producer 或未选 profile 不写 0。
- Lighting/GI：接入已有 local-light、SCGI 等 owner facts；区分 capacity/executed work，避免同一 physical Surface scope 被语义 child 重复求和。
- Surface/Material：保留 fused physical scope；只有现有 queue/metadata 或经授权的 Capture-only reducer 能证明的字段才注册。shader 子阶段、miss、cache hit 不从相关性推断。
- Temporal/AO/SSR/Post：只保留实际 scope/product/lobe facts；history/reset/失效在 owner 侧表达，未存在的旧 history/hit/miss 项退休。

**Stage B 集中验证**：B1–B3 全部闭合后一次进行 typecheck/build:test、受影响的 unit/contract、最小真实 GPU counter/readback、空/拒绝/overflow/reset/lobe 生命周期、Capture profile、device/error 和真实 Renderer 接线检查。不要在每个 counter patch 后运行完整宿主；不要用旧路径修复失败。

**Stage B 删除边界**：删除重复 catalog ordinal、假 producer、零值填充、旧 counter consumer 和临时兼容字段；保留仍被正式 Geometry/VT/VSM owner 使用的生产反馈与资源生命周期。

## 5. Stage C — 资源、驻留、流送与启动观察

### 目标

解释 tracked logical memory、resident/retired/borrowed/unknown、feedback age、missing/upload/evict/pending 以及首次加载阶段，不重复生产反馈或建立第二 memory history。

### 主要模块与步骤

1. 以 `ResourceAccounting.snapshot()` 为当前观察源，核对 physical dedup、retire/fence、abort/retry、resize、device loss、double destroy；未知 driver bytes 保持 unknown。
2. 在已有 Geometry/VT/VSM/texture feedback 消费点记录 source identity/revision/complete/age；不新增 readback ring，不把 delayed observation 归属到当前 frame。
3. 将 pipeline/texture preparation、decode/compile/upload/admission/first submit/first complete 等真实异步 job 接入有限 job records；并行 wall time 与 host API time 分开。
4. 让 device recovery 终止旧 epoch 的 pending observation，且新设备重新协商 profile/limits；保留生产 owner 的 recovery 语义。

### 明确不做

不统计物理 VRAM、不以 unknown 写 0、不每帧全资源扫描、不复制 streaming scheduler/residency ring、不把启动慢因全部归为 GPU。

### 集中验证与退出

完成后集中验证 create→borrow→retire→fence→release、abort/retry、resize、device loss、late feedback、missing/upload/evict 和 job cancel/fail；确认 Off 与诊断开启时正式 feedback/admission 行为一致。只有所有声明 coverage 的 owner 接入后，Stage C 才关闭。

## 6. Stage D — 独立 UI、Controls 与 Debug Views

### 目标

交付首个真实可用的开发者界面，UI 不成为第二数据 owner，也不直接接触 Renderer/GPU 内部对象。

### 形态与主要模块

- 新建可选 `OEngine/src/devtools-ui/`，沿用 OEngine TypeScript/Vite 工具链；同仓库模块，不引入第二 WebGPU device、ImGui WASM、第三方 store 或新通信协议。
- Runtime 提供只读 query port（cursor/snapshot/catalog/capture/revision/subscribe）和 typed control port（mode/profile/capture/export/renderer controls/debug view）。examples/validation 通过 host adapter 挂载，不能把宿主对象模型变成 UI authority。
- DOM 负责 toolbar、表格、树、筛选、折叠和 controls；Canvas2D 负责固定缓存 timeline/chart。dirty revision 限频，隐藏 UI 停止绘图和 snapshot，但不停止 runtime drain。

### 首期交付

1. Overview 与有界 frame rail：FrameKey、CPU/GPU summary、coverage、pending/drop/partial、采集开销。
2. Timeline：Stage → FrameGraph Pass → Native Scope，下钻时显示真实 topology/pass/occurrence；父子 scope 默认不相加。
3. Evidence drawer：metric value、unit、owner/source、coverage、status/reason、observed age 和关联 work。
4. Live/Capture 控制、容量/终止原因、JSON 流式导出。
5. Geometry、VSM、Resources 三个真实数据页；Surface/Material/Lighting 只显示已有 scope/fact，缺失项 disabled。
6. Debug Views capability 页：只开放 `RenderDebugView` 中真实 supported 产品；altered workload、额外 consumer、history reset 影响可见。

### 明确不做

不做任意对象 Inspector、不从 UI 轮询 Renderer 内部字段、不存 UI history、不在 UI 中重复聚合 Capture、不增加 render submit 或第二 GPU context。Compare、Perfetto 深链、Streaming/Startup 专页属于 Stage E 或后续扩展。

### 集中验证与退出

验证 query revision/旧帧选择、断开 UI、隐藏 UI、快速控制请求、invalid/unsupported controls、debug view 资源退休和恢复正常图；确认 UI 无 history、无每帧全量 snapshot、无诊断数据伪造。

## 7. Stage E — Capture、Compare 与集成收口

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

## 8. 验证策略与失败处理

- 小步骤只做源码/接口/类型/局部静态检查；阶段闭合后再做受影响的集中验证。禁止每个 patch 重跑完整 Renderer、browser、benchmark 或 GPU oracle。
- GPU 作业串行；真实 GPU 输入→输出验证只覆盖本阶段新增 owner。未运行项目写明“未运行”，不以模拟或旧结果替代。
- 失败先归类为实现错误、设计错误、环境/feature 不可用、旧测试合同、未运行集成或真实性能退化；定位 owner 后局部修复并只重跑受影响项。
- 不吞异常、不补零、不放宽容差、不缩场景、不恢复 retired owner、不混接新旧 ABI、不增加测试专用 production fallback。
- 新增 reducer/counter/control 先记录 Cost Card（bytes、ALU、samples、dispatch、atomics/barriers、readback/map、working set、ideal/expected/worst）；为省工作引入的优化另行测量 0/50/100% 采样收益与 break-even。

## 9. 当前下一步

当前已停在 Stage B3 未启动边界。下一轮获授权后先追踪 VSM invalidation/allocation/raster 的真实 header、copy/reset 与 pending/selected/dirty 语义，再依本节 B3 顺序闭合其他已有 owner；不并行预建所有效果指标，不将 B1/B2 局部通过当作 Stage B、UI 或全 Renderer 验收。

2026-10-27 文档重构轮次仅改文档的历史限制保持原义；随后用户授权 B1 并追加 B2 实施，实际改动与局部验证见各自小节；B3 尚未启动。
