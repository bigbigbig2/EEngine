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
| **时域与后处理** | `NativeTaaRuntime.ts`、`NativeTemporalSeed.ts`、`FrameProgramLowering.ts`、`SurfacePresentPass.ts` | `native` 和 `upscale` 都进 `nativeTaa.addToGraph`。前者走原生 TAA，后者走 Native TSR Prepare / Accumulate（`TSR-a0/a1` 插桩与多尺度 `T-SR0` 预言机已合入 `c7b279e9`，3-Pass `TSR v2` 移植归 `TSR-a`）。`Fsr3UpscalerRuntime` 供独立测试对照。实例身份与按需动态速度见 `FinalPixelAbi.ts`。`linear_hdr` 抓重建输出，独立透明与最终显示另取。 |
| **物理天空 IBL（V6 M1）** | `PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts` | 晴空探针使用 `0.75 * step` Schmitt-Trigger 滞回；在线更新分 6 阶段渐进构建，首帧同步完成。 |

## 已知缺口与待处理项

- **~~Surfel V2 启动耦合~~（W5 已移除）**：原 `RendererCore.ts` 在开启 Surfel GI 时等待全场景 `pendingModels === 0`、在 `renderViewsFrame()` 中保留生成器 `yield`，并禁用视锥与 bootstrap。方案 S 的冷世界准备以尾随事务（`FrameCoordinator.enqueueTransaction`）加入后续普通帧，GI 未就绪时帧绑定中性 D，从不等待；开 GI 时首完成帧与关 GI 同量级（见[执行记录 §14](../history/implementation/eengine-final-convergence-execution-2026-11.md)）。
- **冷启动编译墙**：Bistro 50 个材质 PSO 的编译时间与展开（内联）后代码规模近线性相关（`r = 0.98`，见[材质 PSO 分账](../performance/pso.md)与历史记录[材质 PSO 冷编译](../history/workstreams/pso-cold-compile.md)）。现行 V2 根治方案归[重构计划 V2 Card D / G](../design/eengine-endgame-refactoring-plan-v2.md)（清零主循环同步管线编译 + 单模块 WGSL `override` 特化 + 通用 2-PSO `1/8 VT Feedback` + `Hybrid 2B-Uber`）。
