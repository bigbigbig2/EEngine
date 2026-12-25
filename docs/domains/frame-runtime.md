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
| **RendererCore** | `engine/src/render/pipeline/RendererCore.ts` | Composition Root：组装 Device、Scene、World/View 状态与准备门槛；管理设备更代与可重放源恢复；冷世界 GI 准备走尾随事务不阻塞首帧。 |
| **FrameProgram & Lowering** | `FrameProgram.ts`、`FrameProgramLowering.ts` | 根据场景与特性选择逻辑产品并降低为单帧提交的 FrameGraph，拓扑由 `CompiledFrameGraphCache` 缓存并每帧 late-bind。 |
| **FrameGraph & Coordinator** | `FrameGraph.ts`、`GPUCommandContext.ts`、`FrameCoordinator.ts` | 管理宏依赖、单次队列提交、成功 submit 推进角色、abort 回滚与 fence 后资源退休。 |
| **瞬态池与记账** | `GPUTextureAllocator.ts`、`GPUBufferAllocator.ts`、`ResourceAccounting.ts` | 瞬态纹理 128→96 MiB 软水位扫描回收；全量活跃渲染与通用缓冲纳入 `ResourceAccounting` 独立物理记账。 |
| **时域与后处理** | `NativeTaaRuntime.ts`、`NativeTemporalSeed.ts`、`SurfacePresentPass.ts` | 原生两段与放大三段共享累积核心，单独透明位于历史之后；`linear_hdr` 不等于最终呈现。 |
| **物理天空** | `PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts` | 光源、天空、云和 IBL 的状态与时域历史须按实用消费者核对。 |

## 源码边界

- `RendererCore.ts` 已调用 governor 的 VSM 压力回调，但增长与部分维护先于 tick，替换代存在重叠。逐消费者核实 peak 和 fence。
- `PipelineCompilationQueue.ts` 保留的任务历史有上限，允许继续显示已就绪快照；帧计数增加不等于新请求已被消费。
- `EcpAuditReadback.ts` 的 temporal、present 与 fallback 三种域须分开；详见[旧架构证据](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §8.5。
