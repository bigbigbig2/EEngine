---
id: domains/frame-runtime
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/gpu/ResourceAccounting.ts
---

# Frame Runtime

## 当前生产 Owner 与入口

| Owner | 核心源码入口 | 当前职责与直接消费者 |
| :--- | :--- | :--- |
| **RendererCore** | `engine/src/render/pipeline/RendererCore.ts` | Composition Root：组装 Device、Scene、World/View 状态与准备门槛；管理设备更代与可重放源恢复。 |
| **FrameProgram & Lowering** | `FrameProgram.ts`、`FrameProgramLowering.ts` | 根据场景与特性选择逻辑产品并降低为单帧提交的 FrameGraph，拓扑由 `CompiledFrameGraphCache` 缓存并每帧 late-bind。 |
| **FrameGraph & Coordinator** | `FrameGraph.ts`、`GPUCommandContext.ts`、`FrameCoordinator.ts` | 管理宏依赖、单次队列提交、成功 submit 推进角色、abort 回滚与 fence 后资源退休。 |
| **瞬态池与记账** | `GPUTextureAllocator.ts`、`GPUBufferAllocator.ts`、`ResourceAccounting.ts` | 瞬态纹理采用 128→96 MiB 软水位扫描回收（仅回收已过 fence 且非近期对象）；按物理资源独立记账。 |
| **时域与后处理（V6 M1）** | `NativeTaaRuntime.ts`、`Fsr3UpscalerRuntime.ts`、`NativeTemporalSeed.ts`、`BloomPass.ts`、`SurfacePresentPass.ts` | `scale === 1.0` 使用单 Pass `NativeTaaRuntime` + `rg32uint` 8B Seed（支持 `"inline-taa"` 省去独立分类 Pass）；`scale < 1.0` 走 FSR3；两者按 Fence 互斥释放历史。`BloomPass` 仅产出半分辨率 `up0`，与 5-tap RCAS 融合进 `SurfacePresentPass`。 |
| **物理天空 IBL（V6 M1）** | `PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts` | 晴空探针使用 `0.75 * step` Schmitt-Trigger 滞回；在线更新分 6 阶段渐进构建，首帧同步完成。 |

## 已知缺口与待处理项

- **~~Surfel V2 启动耦合~~（W5 已移除）**：原 `RendererCore.ts` 在开启 Surfel GI 时等待全场景 `pendingModels === 0`、在 `renderViewsFrame()` 中保留生成器 `yield`，并禁用视锥与 bootstrap。方案 S 的冷世界准备以尾随事务（`FrameCoordinator.enqueueTransaction`）加入后续普通帧，GI 未就绪时帧绑定中性 D，从不等待；开 GI 时首完成帧与关 GI 同量级（见[执行记录 §14](../history/implementation/eengine-final-convergence-execution-2026-11.md)）。
- **冷启动编译墙**：Bistro 50 个材质 PSO。单个 PSO 的编译时间与展开（内联）后的代码规模近线性相关；2026-11-21 编译并发改为按 CPU 取 [4, 8]（`pipelineCompilationConcurrency`），VT 采样 helper 改为单调用点，首个完整材质在 RTX 2060 SUPER 上从约 28 s 降到约 18 s。剩余成本分散在每个材质 PSO 都带的几何恢复、Surface 读取、Seed 与环境采样代码上，见 [材质 PSO 冷编译](../history/workstreams/pso-cold-compile.md)。
