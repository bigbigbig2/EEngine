---
id: docs/readme
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - docs/architecture/native-shading.md
    - docs/VALIDATION.md
---

# EEngine 工程知识入口

**源码及其直接消费者是唯一最高事实源。** 本页只负责快速定位当前生效架构、模块 Owner、已知核心问题与验证方式；历史演进细节按需通过 Git 追溯。

## 1. 当前架构速览（`master` 生产事实）

```text
AssetRelease (OELC1 / OEGPACK6 / Image5-6)
  → ScenePublication & GpuModelResidency (共享几何/纹理租约)
  → ViewGeometryExecution (法线锥 + LDS 微剔除 → Visibility rg32uint + FrameInstances 336B)
  → HierarchicalZBuffer (rg16float + 条件恢复)
  → VSM (DepthBounds → Demand → Allocate → Raster → Invalidate) / XeGTAO / LocalLightWork / Clouds & Fog
  → OpaqueDirectionalLightPass (rgba16float 太阳+VSM) + NearestDepth (r32float, GI/SSSR 共用)
  → GI 方案 S（世界体素 clipmap 4 pass + 屏幕 probe 6 pass → indirect-diffuse D，生产漫反射 GI）
  → NativeSurface (Material Graph → Native Compute Bins → HDR + TemporalSeed rg32uint 8B/px)
  → SSSR (quarter-rate + 空闸门) → NativeTransparency (WBOIT) → EnvironmentResolve
  → NativeTaaRuntime (Scale=1.0) / Fsr3UpscalerRuntime (Scale<1.0)
  → BloomPass (半分辨率) → SurfacePresentPass (融合 RCAS + Glow)
```

| 分类 | 状态与入口 |
| :--- | :--- |
| **生产主链（V6 已合流）** | `RendererCore` → `FrameProgram` / `FrameProgramLowering` → `ViewGeometryExecution` → `OpaqueDirectionalLightPass` + `NativeSurface` → `NativeTaaRuntime` / `SurfacePresentPass` |
| **生产 GI** | **方案 S**（W5，2026-11-20）：`engine/src/render/gi/v3/GiRenderer.ts` → `GiWorld`/`GiVoxelWorld`/`GiWorldLighting` + `GiScreen` → FrameProgram `indirect-diffuse`；公开设置 `globalIllumination: { enabled, profile }` |
| **实验 / 未切生产** | 无（GI 已在 W5 原子切换） |
| **已退休（禁止恢复）** | Surface C / SurfaceWorkRuntime V3、General VM、统一 Closure Cache/History、SCGI、**Surfel GI V2 与 WorldRay BVH/BLAS（W5）**、**GI V3 exact/查询/辐射度 solver/Guide 链（W4a/W5）**、OEGPACK 3–5、旧 `HierarchicalWorkGenerator`/`FrameGeometryArena`/`NativeVisibilityPass`、Project OS / `vibe` 治理脚本。详见 [历史架构摘要](architecture/history-summary.md)。 |

## 2. 修改模块时先看什么（按需加载）

| 你要改的模块 | 先读核心源码 | 配套领域文档 |
| :--- | :--- | :--- |
| **Renderer / FrameGraph / 时域与后处理** | `engine/src/render/pipeline/RendererCore.ts`、`FrameProgramLowering.ts`、`NativeTaaRuntime.ts`、`SurfacePresentPass.ts` | [Frame Runtime](domains/frame-runtime.md) |
| **虚拟几何 / 可见性 / HZB / VSM** | `engine/src/render/ViewGeometryExecution.ts`、`HierarchicalZBuffer.ts`、`engine/src/render/vsm/*` | [Visibility](domains/visibility.md) |
| **材质 / 纹理 / VT / 离线与 Web 资产** | `engine/src/gpu/GpuNativeMaterialScene.ts`、`VirtualTextureResidency.ts`、`engine/src/assets/AssetRelease.ts` | [Materials & Textures](domains/materials-textures.md) · [Virtual Assets](domains/virtual-assets.md) |
| **NativeSurface / 光照 / AO / SSSR / 天气 / 透明 / GI** | `engine/src/render/surface/NativeSurface.ts`、`shaders/native_surface.ts`、`OpaqueDirectionalLightPass.ts`、`engine/src/render/gi/v3/GiRenderer.ts` | [Shading](domains/shading.md) · [GI 状态](implementation/eengine-gi-status-2026-11.md) |
| **WebGPU 能力 / 验证与工具链** | `engine/src/gpu/GraphicsContext.ts`、`tools/gpu-oracle.mjs`、`validation/src/runner/run-case.mjs` | [Platform](domains/platform.md) · [WEBGPU](WEBGPU.md) · [VALIDATION](VALIDATION.md) |

## 3. 核心文档索引

- **产品目标与不变量**：[PRODUCT](PRODUCT.md) · [Native Shading 全局不变量](architecture/native-shading.md) · [WebGPU 2026 能力合同](WEBGPU.md)
- **当前规划与活跃设计**：
  - [最终收敛设计（V6 收口 + GI 重建）](design/eengine-final-convergence-2026-11.md) · [执行记录](implementation/eengine-final-convergence-execution-2026-11.md)（**当前唯一施工入口**）
  - [GI W6 最终设计：保留世界端、重构屏幕端](design/eengine-gi-w6-final-2026-11.md)（W6 剩余工作的施工依据）· [GI 设计复盘报告](design/eengine-gi-landscape-review-2026-11.md)
  - [全工程架构审查与收敛规划（2026-11）](design/eengine-architecture-review-and-convergence-plan-2026-11.md)（问题诊断与证据）
  - [V6 全引擎收敛记录](implementation/eengine-v6-overall-convergence-2026-11.md)
  - [GI 当前状态与证据摘要](implementation/eengine-gi-status-2026-11.md)（方案 S 生产，含实测与未闭合项）
  - [GI V3 M0–M5 设计](design/eengine-gi-v3-surface-radiance-2026-11.md)（历史；现行方案 S 见最终收敛设计 §7） · [Surfel GI V2 设计](design/eengine-surfel-gi-v2-2026-11.md)（历史，W5 退役）
  - [SSSR V4](design/eengine-sssr-v4-fixed-rate-2026-11.md) · [XeGTAO V3](design/eengine-xegtao-v3-fixed-rate-2026-11.md) · [DevTools 规范](design/EEngine-DevTools-System-Spec.md)
- **稳定契约与决策**：[Specs 规范](specs/README.md) · [Contracts 合同](contracts/README.md) · [ADR 决策记录](adr/README.md)
- **来源、许可与性能基线**：[Porting 来源账本](porting/README.md) · [性能基线摘要](performance/README.md) · [历史架构摘要](architecture/history-summary.md)
- **验证入口**：[VALIDATION](VALIDATION.md)
