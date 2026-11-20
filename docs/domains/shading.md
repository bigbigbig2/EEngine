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
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **Opaque Directional（V6 M2）** | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts` | 全率单写 `rgba16float`（RGB 太阳+云辐照，A VSM 可见度）；`8×8` 平面广播、`Unlit` 零绑定早退、近景 5→9 / 远景 4-tap VSM 快路径。 |
| **Local Lights** | `LocalLightWorkGenerator.ts`、`native_local_lighting.ts` | 消费 Scene `LightDatabase` 与最终 Visibility/Depth，生产稀疏 cluster 索引（溢出回退完整同数学求值）。 |
| **XeGTAO（V6 M5）** | `engine/src/render/ao/*`、`xegtao_*.ts` | 固定率管线（`Performance` 8-tap / `Fast` 12-tap / `Directional` 18-tap Bent / `Reference`），独立低率时域稳定 + 表面感知全率 Resolve。 |
| **生产 GI · 方案 S（W5，2026-11-20）** | `engine/src/render/gi/v3/GiRenderer.ts`、`GiWorld`/`GiVoxelWorld`/`GiWorldLighting`、`GiScreen`、`shaders/gi_{trace,world_lighting,screen}.ts`、`render/depth/NearestDepthPyramid.ts` | **当前唯一生产漫反射 GI**（`globalIllumination: { enabled, profile }`）：世界端稀疏体素 clipmap 每帧 4 pass，屏幕端 16 px probe 1/4 分摊每帧 6 pass，输出 `indirect-diffuse` D（rgba16float，rgb = E/π，a = 视深；性能档半分辨率），由 `NativeSurface` 双边上采样单次读取并乘以 `diffuse * material_visibility`。冷世界准备为尾随事务，不阻塞帧。1650 Ti 实测 GI 合计约 1.9（Dungeon）/ 3.0（Sponza）/ 4.1 ms（Bistro），显存 43–59 MB。 |
| **NativeSurface（V6 M2）** | `NativeSurface.ts`、`NativeExecutionTiles.ts`、`shaders/native_surface.ts` | 按 `(Program, BindingSet)` 分桶间接执行；支持编译期切线/清漆 DCE、`wg_cache_cluster` LDS 缓存广播、VT 分层单 Mip IGN 采样；输出预曝光 Rec.2020 HDR、`rg32uint` TemporalSeed 与稀疏 SSSR 接收面。 |
| **SSSR（V6 M5）** | `SssrRuntime.ts`、`sssr_*.ts` | Base/Coat 独立历史与能量替换；V6 M5 新增空工作闸门与 `quarter-rate` 档。 |
| **透明与天气合成（V6 M5）** | `NativeTransparency.ts`、`WeatherEndpoints.ts`、`EnvironmentResolvePass.ts` | 四近层 + 加权尾 WBOIT；Weather 合并为单一 `rgba32uint` 端点（`31.64 MiB @ 1080p`）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |

## 已退役

- **Surfel GI V2 与 WorldRay BVH/BLAS**（W5 删除）；**GI V3 M2–M5 的 exact/fragment 表示、多轮查询、逐光源阴影、`GiView`/`GiScreenGuide` 与 `giGuide` profile 轴**（W4a/W5 删除）。现状与实测见 [GI 状态](../implementation/eengine-gi-status-2026-11.md)、[最终收敛执行记录 §12–§15](../implementation/eengine-final-convergence-execution-2026-11.md)。

## 已知缺口与待处理项

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 约 6.0 ms（整帧约 40%），首个完整材质 31–44 s（50 个材质 PSO 编译）。2026-11-20 W3 原型把它拆成材质前端 + 固定光照合成：GPU 只少 0.27 ms，编译墙不变（成本在含多次纹理/VT 采样的材质前端本身，不在共享光照代码），原型已撤回，见[最终收敛执行记录](../implementation/eengine-final-convergence-execution-2026-11.md) §10。冷编译的下一步需要按 PSO 的 source 构成逐项归因。与 `OpaqueDirectional` 之间重复的 Visibility 解算仍然存在（约 1.3 ms）。
