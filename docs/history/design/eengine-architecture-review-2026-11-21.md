---
id: eengine-architecture-review-2026-11-21
state: history
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/gpu/GPUDescriptorCaches.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/GpuMaterialStore.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/shaders/vsm/vsm_caster_invalidation.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/tests/oracle/native-surface-production-gpu.mjs
    - tools/test-node-known-failures.json
    - validation/labs/architecture-reconstruction/run.mjs
---

# EEngine 现状审查与下一模块选择（2026-11-21）

审查基线 `1203a2f2`（GI W6 收尾提交，工作树干净）。依据是源码、[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)、[GI W6](../history/workstreams/gi-w6.md) 与[性能基线](../performance/README.md)。本次审查没有运行 GPU 或浏览器测试，实测数字全部引自上述记录，以性能基线为准；本文只引用量级。

本文是设计依据，不是执行记录：下一模块的状态、失败与验证历史写在该模块自己的执行记录或工作线里，不回写本文。

证据标签：[源码] 直接读到的代码事实，[实测] 执行记录或性能基线的测量，[推导] 由前两者推出、尚未测量。

## 1. 问题、工作负载与非目标

**问题**：W0–W6 之后，判断效果、性能和架构的真实状态，找出领域文档与执行结论之间的偏差，并选出下一个架构单元。

**工作负载**：GTX 1650 Ti 4 GiB，1920×1080，DPR 1，Chrome 156。Bistro（无 GI、VT、约 50 个材质 program）、Sponza（GI 性能档）、Dungeon。正式目标卡 RTX 2060 SUPER 尚无整机数据。

**非目标**：

- 不重新设计 GI：W6 的交接项归 [GI W6](../history/workstreams/gi-w6.md) 及其后继工作线。
- 不恢复退休链，不重开下文「已关闭或已否决的候选」中的方案。
- 不为下一模块之后的工作预排详细计划。

## 2. 当前生产结构（事实）

生产链以 [文档导航](../README.md) 顶部的速览为准，本节只列审查中确认的结构性事实。

| 方面 | 事实 | 证据 |
| --- | --- | --- |
| 材质着色 | 每个 `(programIndex, bindingSet)` 一条 route；有 bin 队列时每条 route 一次 `dispatchWorkgroupsIndirect`，实际工作数由 GPU 决定 | [源码] `NativeSurface.ts` `native winner shading` 循环 |
| 材质 PSO | 每个 program 一个 compute PSO（`publication.pipeline(programIndex)`） | [源码] `NativeSurface.ts`、`GpuNativeMaterialPublication.ts` |
| 无本帧 GPU→CPU 控制 | 全部 `mapAsync` 都是提交 fence 之后的环形读回或显式诊断，例如 GI backlog、曝光诊断 | [源码] `GiVoxelWorld.ts` `captureBacklog`、`GpuRadiometryPass.ts` `readDiagnostics` |
| 管线创建 | 生产路径走 `prepare()` → `createComputePipelineAsync` / `createRenderPipelineAsync`，同步 `obtain()` 只剩 3 处调用，并计 `syncMisses` | [源码] `GPUDescriptorCaches.ts` |
| 编译并发 | `PipelineCompilationQueue` 固定并发 4 | [源码] `PipelineCompilationQueue.ts` |
| 帧内资源寿命 | FrameGraph 按 pass 的首次/末次使用 acquire/release 瞬态资源，提交后按 fence 交还分配器 | [源码] `FrameGraph.ts` 执行循环与 `availableTextures` 归还 |
| 设备 | adapter 判空；`device.lost` 在创建 GraphicsContext 前挂接；required features 逐项核对 adapter 与 device | [源码] `RendererCore.ts` 初始化段 |
| 能力底线 | 必需 `texture-compression-bc`、`texture-formats-tier1`、`indirect-first-instance`、WGSL `unrestricted_pointer_parameters` 与较高存储缓冲数 | [源码] `RendererCore.ts` 初始化段 |

## 3. 评估

### 3.1 效果

功能面已覆盖：虚拟几何、VSM、物理天空与大气、云雾、XeGTAO、SSSR、WBOIT 透明、分簇局部光、VT、Native TAA / FSR3、Bloom + RCAS、方案 S GI。

主要画质缺口集中在 GI，W6 收尾时性能达标、画质与稳定性未达标 [实测]：

- arcade 太阳反弹偏高，S5 之后出现，两次双面体素修复没有改变 −x 立面。
- 静止 CV 与重投影闪烁高于目标，94% 的闪烁在表面内部，属于 probe 估计方差。
- 天空可见度 体素 / 网格 偏低；MASK 植被透光误差大；局部光无 GI 阴影；屏幕端法线只来自深度。

细项与数字见 [GI W6](../history/workstreams/gi-w6.md) 的「收尾」。

### 3.2 性能

| 项 | 现状 | 判定 |
| --- | --- | --- |
| 稳态整帧 | Bistro 无 GI 约 15 ms，Sponza 开 GI P95 约 19 ms（1650 Ti）[实测] | 达标；2060S 未测 |
| NativeSurface | 约 6 ms，整帧最大 scope；W3 实测其中约 89% 是材质前端（几何恢复、纹理/VT 采样、Seed），光照约 0.66 ms [实测] | 热点在材质前端，不在共享光照 |
| VSM 流送长尾 | W1 引擎默认 `dirtyPageBudget = 64` 后，768 帧往返去掉采集分块开头的降频帧，最大帧约 25 ms、无 >30 ms 帧 [实测][源码 `VsmSettings.ts`] | **已关闭** |
| 冷启动 | Bistro 首个完整材质 31–35 s、视角就绪 54–58 s；根因是材质 PSO 编译 [实测] | **当前最大问题** |
| GI | 合计约 2.7 ms，预算内 [实测] | 达标 |

### 3.3 架构与工程

- **RendererCore 过大**：约 5,000 行、85 个 import、约 120 个方法 [源码]。`FrameProgramLowering.ts` 的 `compileSceneGraph` 单函数约 1,860 行 [源码]。两者都超出“composition root + 一次局部可审计的图构建”的尺度，但拆分本身没有性能收益，只在触碰时按真实 owner 边界拆。
- **旧材质 Store 仍在**：`GpuMaterialStore` 由 `GraphicsContext.material_store` 按需创建，`GpuRenderWorld` 仍引用其 association/stage 类型 [源码]。早先审查计划把它与实例列迁到 Native publication 编号一起删除，未执行。这违反“稳定边界只留一套生产路径”。
- **VSM 深度延迟机制几乎无效**：`vsm_caster_invalidation.ts` 中 `maximum_slope = 10002.0` 让 `reference_limit` 远大于任何 caster 深度，实景只延迟约 1 页 [源码][实测]。它仍然每帧为每个驻留槽执行。按 [Native Shading 不变量](../architecture/native-shading.md)「成本与推进纪律」，零收益的机制不留在常规 hot path。
- **测试债**：`tools/test-node-known-failures.json` 168 条，其中 stale 92 条（geometry-product 78、web-cooker-abi 11、retired-shader-text 3），env 54 条，unclassified 19 条 [源码]。几何产品契约基本失去回归保护。
- **既有 oracle 失败**：`native-surface-production` 断言 `pipelines.concurrency === 16`，生产值是 4 [源码][实测]。两者之一是错的，需要和编译并发一起裁决。
- **可读性**：`GPUDescriptorCaches.ts` 的描述符包装类名为 `iu` / `zu` / `hu` / `xu` / `bu`，`GPUTextureDescriptors.ts`、`GPUSamplerCache.ts` 也有类似命名 [源码]，与本仓库代码风格不符。
- **能力协商的小问题**：`requiredLimits` 直接复制 adapter 的 `maxStorageBufferBindingSize`、`maxBufferSize`、`maxStorageTexturesPerShaderStage` [源码]。按需请求更符合 [WEBGPU 合同](../WEBGPU.md)；影响低。

## 4. 已关闭或已否决的候选（不再重复）

| 候选 | 结论 | 来源 |
| --- | --- | --- |
| VSM 按工作量（incidence）计预算 | W1 把默认预算降到 64 后长尾已消除，剩余尖峰是测量伪影，不实施 | [执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)「W1 结果」「W1 剩余长尾复测」 |
| `AssetRelease` 并发 4→8、VT 批槽 8→16、同源跨 mip 合批 | 视角纹理就绪无变化，已撤回；VT 与视角就绪的关键路径在材质 PSO 可用时间 | 执行记录「W2 结果」「W0 结论」 |
| 共享表面前端 + 固定光照合成 | GPU 只少约 0.27 ms，首个完整材质不降，未过决策门，已撤回 | 执行记录「W3 结果」 |
| 把 OpaqueDirectional 合回 NativeSurface | M2 拆出方向光带来整帧收益；W3 证明共享前端也只省约 0.3 ms，不值得 | [早先审查](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md)、执行记录「W3 结果」 |
| `override` 常量分支 + 缩减 profile 轴 | 把光照完全移出 PSO 都不改变编译时长，期望收益为零 | 执行记录「§6.6 保底的执行」 |
| VSM 深度延迟扩展到 PCSS / 透明 / 多 View | 停止 | 早先审查 |
| 屏幕 GI 边缘 probe（S4c） | 闪烁变差，已撤回 | [GI W6](../history/workstreams/gi-w6.md) |

## 5. 文档与执行结论的偏差

以下当前文档仍写着已被执行记录推翻的结论。按 [文档导航](../README.md)「文档规则」，工作线完成后结论应并入 domain 文档与性能基线，W1–W3 没有做这一步。本文不修改它们，留给下一次改动对应文档的单元一并修正。

| 文档 | 过时内容 | 执行结论 |
| --- | --- | --- |
| [Visibility](../domains/visibility.md)「已知缺口」 | VSM VG 发布帧长尾 75–109 ms，需要多帧限流 | W1 已关闭；深度延迟机制的去留见本文第 3.3 节 |
| [性能基线](../performance/README.md)「各模块累计收益摘要」M4+M6 行 | 自然流送 P95 78–92 ms | 该数据来自预算 1287；预算 64 的复测在执行记录 |
| [Frame Runtime](../domains/frame-runtime.md)「冷启动编译墙」 | Bistro 154 PSO、20–26 s，归因为单体 NativeSurface | W3：50 个材质 PSO，成本在材质前端的纹理/VT 采样与几何恢复 |
| [Materials & Textures](../domains/materials-textures.md)「VT 8-Batch 跨源分片锁」 | 批槽与 IO 并发导致冷收敛 36–37 s | W2 否定，根因是 PSO 编译 |
| [Virtual Assets](../domains/virtual-assets.md)「IO 并发与逐页 SHA-256 阻塞」 | IO 并发与校验拉长视角就绪 | W2 并发实验无改善；SHA-256 未单独证明在关键路径上 |
| [Shading](../domains/shading.md)「已知缺口」 | 重复 Visibility 解算约 1.3 ms | W3 实测共享前端只省约 0.3 ms，重复解算的可回收量远小于 1.3 ms |

执行记录还建议在 `run.mjs` 每个 128 帧采集分块前加不计入统计的热身帧，以消除 GPU 空闲降频伪影。当前 `run.mjs` 只有整体 `--warmup`，没有看到分块前的热身 [源码]。

## 6. 下一模块候选

| 候选 | 解决什么 | 收益 | 风险 / 依赖 |
| --- | --- | --- | --- |
| **A. 材质 PSO 冷编译** | 首个完整材质 31–35 s、视角就绪 54–58 s | 用户可见，且是 VT 与视角就绪的共同关键路径 | 需先归因；跨材质编译器、publication、编译队列 |
| B. GI W6 交接项 | arcade 太阳、闪烁 / CV、天空可见度、MASK | 画质 | 已有工作线；arcade 需先在合成场景复现 |
| C. 工程债清理 | `GpuMaterialStore`、VSM 深度延迟、stale 测试、文档偏差、可读性 | 回归检测、单一生产路径 | 无性能收益；可在 A 或 B 的边界上顺带完成 |
| D. RendererCore / compileSceneGraph 拆分 | 可审计性 | 无 GPU 收益 | 改动面大，回归风险高；只在触碰时做 |
| E. NativeSurface 材质前端 GPU 成本 | 约 6 ms 热点 | GPU 帧时 | 与 A 共用归因数据，A 之后再定 |

**选择 A。** 它是唯一同时阻塞多个用户可见指标、又已经有明确杠杆方向（W3 的逐 PSO 插桩）的问题。B 继续在 GI 工作线推进，不并入本模块。C 中与 A 直接相关的部分（oracle 并发断言、`GpuNativeMaterialPublication` 附近的旧 Store 引用）在 A 内完成，其余留在各自边界。

## 7. 推荐模块：材质 PSO 冷编译

### 7.1 现状

- PSO 粒度：每个 program 一个 compute PSO；Bistro 约 50 个 [源码][实测]。
- 编译调度：并发 4。W3 测得 50 个 PSO 的编译时长和约 80–93 s，编译窗口约 21–24 s，有效并行度约 3.8，队列处于饱和 [实测][推导]。
- 编译时长与 PSO source 大小相关（r ≈ 0.76），与纹理采样数相关（r ≈ 0.74）；14 个含 7 次纹理采样、90–100 KiB 的 PSO 约占总编译时间一半 [实测]。
- 移除全部共享光照（常量材质 source 减少约 43%）后编译时长不变 [实测]。成本是每个材质的纹理/VT 采样代码与几何恢复，且非线性 [推导]。
- `native-surface-production` oracle 期望并发 16，生产为 4 [源码]。

### 7.2 目标与约束

- 目标：Bistro 首个完整材质下降 ≥ 50%（沿用 W3 门槛），视角就绪同向下降。
- GPU：稳态 NativeSurface 不回退超过会话噪声；编译期间整帧 P95 不出现新的长尾。
- 画面：与基线的线性相对误差在基线自身噪声内（W3 口径）。
- 不变量：不引入解释器或 General VM；不让参数值、texture layer 或实例数量制造 ProgramKey；不保留新旧编译路径 selector；保留导数/LOD、coverage、minimum resident mip 与 VT 语义。

### 7.3 设计

**第 0 步：归因（不改生产语义）。** 在同一棵树上采集逐 PSO 的 source 分段字节（结构体、几何恢复、材质图、VT/纹理采样 helper、Seed、`main`）、纹理采样数、program 来源（哪些材质图拓扑或采样语义导致 program 不同）、编译时长和完成时刻。同时以诊断配置跑一次并发 4 / 8 / 12。输出一张归因表进入执行记录，这一步决定第 1 步走哪条杠杆。

**第 1 步：按数据选一条杠杆，一次只做一条。**

| 杠杆 | 适用条件（来自第 0 步） | 做法 |
| --- | --- | --- |
| 1a 编译并发 | 编译窗口随并发近线性下降，且编译期间帧时不出现新长尾 | 把并发改为按设备/CPU 能力确定的上界；同单元裁决 oracle 的 16 vs 4 |
| 1b 采样代码形态 | 单次采样的展开代码占 PSO source 的主要部分 | 让同一 PSO 内的多次纹理/VT 采样共享一个 helper 体（循环或单一函数），而不是逐次展开；保持每次采样的 UV、梯度、LOD 与 resident mip 语义不变 |
| 1c Program 数量 | 大量 program 只在可由 binding-set 数据表达的维度上不同 | 把这些维度移出 ProgramKey，减少 PSO 数；拓扑、采样语义和真实 layout 仍留在 key 中 |

1b、1c 都依赖第 0 步证明的前提；不满足前提就不做，结论记入执行记录。

### 7.4 Cost Card [推导，第 0 步标定]

| 杠杆 | 增删 bytes | ALU / 采样 / 访问 | dispatch / pipeline | 工作集 | ideal / expected / worst | 0 / 50 / 100% 收益与 break-even |
| --- | --- | --- | --- | --- | --- | --- |
| 1a 编译并发 | 0 | 运行期 0；编译期 CPU 线程与驱动内存上升 | PSO 数不变 | 编译峰值内存随并发上升，需测 | 窗口 ≈ 和 / 并发；预期受 CPU 核数与驱动内部串行限制；最差为无收益且编译期间帧时变差 | 0%：维持 4；break-even 是编译期间帧时与内存不劣化 |
| 1b 采样代码形态 | PSO source 减少；运行期 0 | 循环或函数调用可能增加寄存器压力与少量 ALU | PSO 数不变 | 不变 | ideal：编译时长随 source 下降；worst：NativeSurface GPU 变慢 | break-even：首完整材质的下降值得 NativeSurface 不超过噪声的回退；超过即拒绝 |
| 1c Program 数量 | 少量 binding-set 数据 | 运行期可能多一次数据读取或分支 | PSO 数与 route 数下降，dispatch 数下降 | 不变 | ideal：编译和与 PSO 数近线性下降；worst：合并后单个 PSO 变大，总时长不降 | break-even：PSO 数下降带来的编译和下降 > 单 PSO 变大的增量 |

### 7.5 生命周期与切换边界

- 编译队列、publication lease、device epoch 与 abort/retry 语义不变；新 PSO 与旧 PSO 不并存。
- 1c 若改变 ProgramKey，`GpuNativeMaterialScene` 的 program 目录、GI 轻量材质租约与 coverage（Visibility / VSM）消费者在同一单元切换，不保留旧 key 映射。
- 同单元删除：选定杠杆所取代的旧代码形态；oracle 中与生产不一致的断言（按裁决修 oracle 或修生产，不放宽语义断言）。

### 7.6 验证

按 [VALIDATION](../VALIDATION.md) 的两个时机：

- 单元内：typecheck、相关 Node 测试，以及 `native-surface-frontend-production`、`native-surface-production`、`m2-surface-directional-vt`、`final-pixel-solar` 等材质与表面 oracle。
- 里程碑：一次 Bistro 加载，取首个完整材质、PSO 编译和与窗口、视角纹理需求就绪、视角就绪、GPU union P50 / P95（含编译期间）、画面对比；数字只记入性能基线。

### 7.7 风险

- 编译时长由驱动编译器决定，可能对 WGSL 写法敏感（与 GI trace 的经验一致），比较必须用同一着色器哈希、同一 Chrome 与驱动。
- 1650 Ti 机器的 CPU 与内存不代表目标环境；并发上界不能按本机写死。
- 第 0 步可能证明三条杠杆都不成立，那时本模块以归因结论结束，不为了“有改动”而实施。

## 8. 不在下一模块内的建议

- **工程债**：删除 `GpuMaterialStore` 与旧材质编号链；删除或按实测标定 VSM 深度延迟；按 [AGENTS](../../AGENTS.md) 迁移或删除 92 条 stale 测试，并分类 19 条 unclassified；修正第 5 节的文档偏差；`GPUDescriptorCaches.ts` 等文件的类名改为可读名称。
- **测量宿主**：`run.mjs` 每个采集分块前加入不计统计的热身帧。
- **未运行项**：RTX 2060 SUPER 整机资格；W6 之后的 Bistro 开 GI 整帧；多 View 实景；浏览器内生产 Device Loss。

## 9. 待决问题

- GI 闪烁的正式口径（同像素 / 重投影）仍待用户确认，见 [GI W6](../history/workstreams/gi-w6.md)。
- RTX 2060 SUPER 是否仍是正式资格卡，以及何时测量。
- 编译并发提升对低核数 CPU 的影响，需要至少一台非本机设备的数据。
