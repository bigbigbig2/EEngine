---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/lighting/SunShadowPass.ts
    - engine/src/render/lighting/SharedShadowVolumePass.ts
    - engine/src/render/lighting/SolidGlassRefractionPass.ts
    - engine/src/render/lighting/RefractiveCausticsPass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/shaders/lighting/shared_shadow_volume.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按 `FrameProgramLowering` 实际执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前 HEAD 真实实现状态 |
| :--- | :--- | :--- |
| **基础与稀疏闭包** | `NativeSurface.ts`、`deferred_surface_read.ts`、`SparseTileClosurePoolAbi.ts` | RT0/1/2 逻辑存储合计 16 B/px；attachment 计费另算。EON、薄膜、清漆等进入 Slab1，按需再取 Slab2。 |
| **太阳直接光与阴影** | `VSM 2.0`、`SunShadowPass.ts`、`sun_shadow_v2.ts`、`SharedShadowVolumePass.ts` | `VSM_BORDER = 0` 单池 + 3 阶段混合光追（`groundCoverDepth` 预步进 + `Merged-CWBVH-8` 玻璃透射 + 去抖动时域与 `SIGMA-Pyramid`，原 `BendSSS` 已退出主链）；按需向 Froxel 雾输出 `64×36×32` `SharedShadowVolume`。 |
| **局部直接光** | `LightDatabase.ts`、`GiLightGrid.ts`、`megalights_v2.ts`、`OpaqueDeferredLightingPass.ts` | 实际按 selectLocalLightRouting 选择 direct/随机灯。显式 fill 不进 rect 表，GI 又从源灯提取，不能假设所有路径等价。 |
| **近场 AO** | `shaders/ao/inline_vbao.ts`、`AmbientOcclusionSettings.ts`、`OpaqueDeferredLightingPass.ts` | 独立超薄半分辨 `32-bit VBAO` Compute Pass（`Scope 377`，16-tap + HZB `< 0.35 m` + `2×2` Checkerboard + 双瓣 `Bitmask-GGX`），Pass 2B 复用 GI 6×6 LDS 双边权重与 `W_micro(ρ)`；原 `ContactAoPass` 已退役，关闭态严格 `0 Pass / 0 B`。 |
| **全局光照 GI** | `GiRenderer.ts`、`GiWorldSdf.ts`、`GiSurfaceCache.ts`、`GiScreenProbes.ts`、`GiSceneQuery` (`gi_cwbvh8.ts`) | 三级稀疏 World SDF（`0.1 / 0.5 / 2.0 m`，L2 `±161 m`）+ `SHaRC 2.0`（`80 B/cell = 20 MiB` + 活跃位图间接派发 + 双窗重置 + `stepBurst`）+ `GiScreenProbes`（每 16 px 一探针，`octFiltered` 天光-反弹解耦）+ `GiSceneQuery`（`birthRays` 用 `Merged-CWBVH-8`）。 |
| **混合反射** | `HybridReflectionsRuntime.ts`、`SssrAbi.ts`、`sssr_intersect.ts`、`refl_hit_light.ts` | 屏幕追踪、方向桶、普通/常量/混合分块与条件尾批；消费受 GI、VT 反馈、PSO 与预算影响。 |
| **大气与天气** | `AtmosphereView.ts`、`CloudView.ts`、`FogView.ts`、`PrecipitationOcclusionPass.ts` | 云历史、Froxel 及解析高度雾是不同产品。仅开启高度雾不能证明执行了体积网格。 |
| **实心玻璃与焦散** | `SolidGlassRefractionPass.ts`、`RefractiveCausticsPass.ts`、`solid_glass_refraction.ts`、`refractive_caustics.ts` | 按需折射与弯曲焦散，无折射物体时 `0 Pass / 0 B`。 |
| **独立透明** | `NativeTransparency.ts`、`native_transparency.ts` | Post-TSR Separate Translucency（间接光读背后不透明 GI 探针）+ 按需四近层 WBOIT。 |

## 当前路径的证据边界

- 表面与光源：Slab 首配与 mixed staging 存在有界写入；分类、阴影和雾的灯集合不能按 UI 判断。
- GI 与反射：屏内接受和世界命中是两个状态，世界队列统计不能区分所有拒绝原因。命中身份、队列尾批与局部灯 PDF 尚有条件风险。
- 玻璃与时域：多层固定辐射项、命中位宽、光学运动和单独透明后的实际采集域分别核实。
- 具体行号、实机证据和未验证边界见[旧架构证据](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §1–3、§8–10。

## 工程红线与已知陷阱（勿重蹈覆辙）

- **WGSL 保留字**（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须实机/Naga 真实编译。
- **消费证明**：效果用有源正负控；等价优化比较同一输出并验证实际执行分支和工作量，不能强求像素差。
- **未提交命令中的 GPU 资源**：命令被中止时必须通过 `releaseUnsubmitted` 释放，防显存泄漏超准入上限。
- **材质重建判定**：换材质对象时 revision 会从 1 重计，必须用 `(identity, revision)` 判重建。
- **已永久退役不恢复**：Surfel GI V2、WorldRay BVH/BLAS、`ContactAoPass` / `XeGtao*`、`BendSSS`、全屏 `RT3`、ReSTIR Mode B、`Fsr3UpscalerRuntime` 生产路径。
