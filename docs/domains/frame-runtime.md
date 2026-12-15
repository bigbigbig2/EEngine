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
| **时域与后处理** | `NativeTaaRuntime.ts`、`NativeTemporalSeed.ts`、`SurfacePresentPass.ts`、`BloomPass.ts` | `native (1.0×)` 走 `NATIVE_TAA_WGSL`，`upscale (<1.0×)` 走 3-Pass `Native TSR v2`（`Prepare + BlockShadingChange + Accumulate`）；`Fsr3UpscalerRuntime` 仅作独立测试对照，已退出生产。`linear_hdr` 早于 Post-TSR Separate Translucency。 |
| **物理天空 IBL** | `PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts` | 开启体积云时走 0 帧 `64² SkyCloudField` + LDS `SH-L2` + 闪电解析注入 + 同帧 `128²` GGX；无云晴空仍保留 6 阶段渐进更新路径。 |

## 当前源码真实缺口

- **1:1 TAA 与 3-Pass TSR 存在 6 处分叉 & 假 Frozen History**：`NATIVE_TAA_WGSL` 缺 `thin_feature_confidence` / 4 帧 `lumaHistory` / `BlockShadingChange` / 自适应膝盖 / `sky_sun_reactive`；TSR `convergenceHistory` 仅为 3 帧 `+1/3` 坡道而非真 Lanczos 样本质量 `M_t / 16`（归 [M6](../modules/M6-temporal-tsr-translucency.md)）。
- **透明后抓帧双域错位（`G-6`）**：`linear_hdr` 早于 Separate Translucency，导致静态截屏与 `video-parity` 不在同一光学域（归 [M0](../modules/M0-truth-and-roofline.md)）。
- **晴空无云 IBL 滞后与私有 `queue.submit`**：无云晴空仍走 6 阶段渐进构建；`CloudResources.ts:683` 仍含一处私有 `queue.submit`（归 [M5](../modules/M5-atmosphere-media-glass-weather.md)）。
- **冷启动 PSO 编译墙**：Bistro Fresh-Profile 编译窗仍为 `20.15 s`（`AppearanceProgramRegistry` / `NativeSurface` / `NativePacketPipelines` 尚未全面单模块 `override` 特化，归 [M1](../modules/M1-surface-geometry-vt.md)）。
- **`GpuVramGovernor` 回调未接线**：`setVsmAtlasPressure` 尚未由 `RendererCore.ts` 接入 `VsmResources`（归 [M1](../modules/M1-surface-geometry-vt.md)）。
