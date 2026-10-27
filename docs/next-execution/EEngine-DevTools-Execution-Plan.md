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
    - OEngine/src/debug/RenderDebugView.ts
    - examples/shared/devtools-host.ts
    - validation
---

# EEngine DevTools 执行计划

唯一目标架构是[DevTools 系统设计](../next-design/EEngine-DevTools-System-Spec.md)。本计划是唯一实现顺序与退出条件；历史提案只用于追溯。源码优先，阶段状态不复制到 workstream 入口。审计基线为 `master @ eb483f4a70f8b55d32b9f8c65b514c4dc2c68bee`（2026-10-27）。

## 1. 当前状态和推进规则

- Stage A（审计、核心闭包、Hard Cutover）已完成。`DevToolsRuntime -> FrameStore` 已是唯一诊断 writer；Renderer、FrameCoordinator、FrameGraph、native scope、GPU timing/readback、queue issued serial、ResourceAccounting 和 device-loss 入口已经接通。
- Stage B（工作证据）进行中，当前唯一 owner slice 是 `devtools-stage3-geometry-work-metrics`。下一步只闭合 Geometry producer → counter buffer → clear/copy/readback → FrameStore → query 的真实链路，完成后停在下一个 owner 边界。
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

#### B1 Geometry（当前 `devtools-stage3-geometry-work-metrics`）

**主要修改模块**：`RendererInstrumentation.ts`、`CommandDiagnostics.ts`、`GpuFrameCounters.ts`、`RendererCore.ts`、`render/program/FrameProgramLowering.ts`、Geometry/Visibility producer 与其直接 consumer、catalog/query/capture 接口。

**必须交付**：

- ordinary、Product、main/shadow 等真实 branch 的 nodes tested、clusters accepted、meshlets selected、queue bytes、Product queue bytes、work produced、candidate triangles、attempted/written/consumed/overflow/invalid 分开定义。
- 每个字段有真实写入 offset、清零时机、完整写域、capacity/overflow 语义、copy source、readback 解码、FrameKey/issued 绑定和 Store status。
- Product-only 或 ordinary-only 字段在另一 branch 返回 `not-applicable`，不能复用同义值；`meshletsSelected` 必须来自真实 hierarchical expansion/selection producer，不能从候选 shader 写入推断。
- Counter consumer 明确覆盖 main/shadow、geometry/product route；Producer 失败、未执行、overflow、旧 generation 都保留原因。

**明确不做**：不新增全屏扫描、计数 megakernel、第二 counter buffer、通用 metric plugin、为了测试伪造 geometry owner；不把 queue capacity 当 executed work。

**完成条件**：任一声明 available 的 Geometry 字段可从真实 producer 追到 reset/copy/readback/query/capture；关键空、边界、overflow、reset、ordinary/Product route 有最小真实输入检查；Stage B 未完成前不得进入 Visibility 或 UI 验收。

#### B2 Visibility

**主要修改模块**：`VisibilityCounterPass`、Visibility feature/FrameProgram、`RendererCore` profile 选择和 counter readback。

**必须交付**：明确 `visibility.validKeyPixels` 的 key-validity 语义、覆盖的实际 geometry routes、完整 reducer 写域和 profile/topology 绑定。Live 不做 full-resolution reducer；Capture 才能显式选择并记录额外像素成本。Profile/resize/recovery 后不得残留旧布局。

**明确不做**：不把 Product-only reducer 描述成全 Geometry coverage；不以 Surface lanes、material records 或零值替代 valid pixels；不为指标增加独立 submit。

**完成条件**：真实 reducer 输出、capacity/overflow、readback、Capture status 与小型 GPU/CPU oracle 闭合；不支持的 profile 明确 `not-instrumented`/`unavailable`。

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

只从 Stage B1 Geometry 开始：先核对当前 geometry counter catalog 与真实 producer/consumer 调用链，补齐每个字段的 reset、写域、容量/overflow、readback 和 status 证据；完成 B1 的集中局部验证后停在 B2 边界。不要并行实现 Visibility、UI、Capture Compare 或其他渲染模块。

本计划未运行本轮代码、shader、browser、GPU oracle、完整场景或性能基准；本轮只改设计/执行文档，未修改生产代码、shader、测试、构建配置或 package。
