---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/WeatherEndpoints.ts
    - engine/src/render/gi/surfel/SurfelGiRenderer.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiView.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **Opaque Directional（V6 M2）** | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts` | 全率单写 `rgba16float`（RGB 太阳+云辐照，A VSM 可见度）；`8×8` 平面广播、`Unlit` 零绑定早退、近景 5→9 / 远景 4-tap VSM 快路径。 |
| **Local Lights** | `LocalLightWorkGenerator.ts`、`native_local_lighting.ts` | 消费 Scene `LightDatabase` 与最终 Visibility/Depth，生产稀疏 cluster 索引（溢出回退完整同数学求值）。 |
| **XeGTAO（V6 M5）** | `engine/src/render/ao/*`、`xegtao_*.ts` | 固定率管线（`Performance` 8-tap / `Fast` 12-tap / `Directional` 18-tap Bent / `Reference`），独立低率时域稳定 + 表面感知全率 Resolve。 |
| **生产 GI · Surfel V2** | `engine/src/render/gi/surfel/SurfelGiRenderer.ts`、`engine/src/render/rayquery/WorldRayScene.ts` | **当前唯一生产漫反射 GI**：通过 `surfel-gi` 阶段输出全率 linear Rec.709 `D = E/π`，由 `NativeSurface` 单次读取并乘以 `diffuse * material_visibility`。 |
| **NativeSurface（V6 M2）** | `NativeSurface.ts`、`NativeExecutionTiles.ts`、`shaders/native_surface.ts` | 按 `(Program, BindingSet)` 分桶间接执行；支持编译期切线/清漆 DCE、`wg_cache_cluster` LDS 缓存广播、VT 分层单 Mip IGN 采样；输出预曝光 Rec.2020 HDR、`rg32uint` TemporalSeed 与稀疏 SSSR 接收面。 |
| **SSSR（V6 M5）** | `SssrRuntime.ts`、`sssr_*.ts` | Base/Coat 独立历史与能量替换；V6 M5 新增空工作闸门与 `quarter-rate` 档。 |
| **透明与天气合成（V6 M5）** | `NativeTransparency.ts`、`WeatherEndpoints.ts`、`EnvironmentResolvePass.ts` | 四近层 + 加权尾 WBOIT；Weather 合并为单一 `rgba32uint` 端点（`31.64 MiB @ 1080p`）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |

## 隔离态实现（未切生产）

- **GI V3**（`engine/src/render/gi/v3/*`、`shaders/gi_*.ts`）：已完成隔离 M0–M5 与预 M6 性能重构，但存在 >94% Cell 退化为 `exact`、2.6–3.8 GiB 预算膨胀、`GiScreenGuide` 重跑全材质（443 MiB）与重复 R32 深度金字塔等结构性缺陷；**M6 切换已冻结**，待按 [收敛规划](../design/eengine-architecture-review-and-convergence-plan-2026-11.md) 重建架构后再原子替换 Surfel V2。

## 已知缺口与待处理项

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 占整帧 GPU 40.6%（`7.41 ms`），且 ~100 KiB 单体 Shader 导致冷编 20–26s；与 `OpaqueDirectional` 存在重复 Visibility 解算。规划拆分为极薄材质前端 + 统一标准光影后端（同时供给新 GI）。
