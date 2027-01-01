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
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/lighting/shared_shadow_volume.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/WorldRadianceField.ts
    - engine/src/render/gi/ScreenProbeGi.ts
    - engine/src/shaders/gi/world_radiance_field.ts
    - engine/src/shaders/gi/screen_probe_gi.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按 `FrameProgramLowering` 实际执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前 HEAD 真实实现状态 |
| :--- | :--- | :--- |
| **基础与稀疏闭包** | `NativeSurface.ts`、`deferred_surface_read.ts`、`SparseTileClosurePoolAbi.ts` | RT0/1/2 逻辑存储合计 16 B/px；attachment 计费另算。EON、薄膜、清漆等进入 Slab1，按需再取 Slab2。 |
| **太阳直接光与阴影** | `SunShadowPass.ts`、`sun_shadow_v2.ts`、`UnifiedShadowSystem.ts` | 4级联 CSM、PCSS 单次解析；按需的共享体积阴影仍为单独消费者。透明/透射是否完整需实际验证。 |
| **局部直接光** | `LightDatabase.ts`、`LocalLightWorkGenerator.ts`、`LocalVsmDirector.ts`、`OpaqueDeferredLightingPass.ts` | 实际局部源及工作列表、局部阴影，面积光积分在现役 ODL；旧 MegaLights shader 不再运行。需要同源/遮挡/材料与消费者一致核验。 |
| **近场 AO** | `shaders/ao/inline_vbao.ts`、`AmbientOcclusionSettings.ts`、`OpaqueDeferredLightingPass.ts` | 独立超薄半分辨 `32-bit VBAO` Compute Pass（`Scope 377`，16-tap + HZB `< 0.35 m` + `2×2` Checkerboard + 双瓣 `Bitmask-GGX`），Pass 2B 复用 GI 6×6 LDS 双边权重与 `W_micro(ρ)`；原 `ContactAoPass` 已退役，关闭态严格 `0 Pass / 0 B`。 |
| **全局光照 GI** | `GiRenderer.ts`、`WorldRadianceField.ts`、`ScreenProbeGi.ts`、`GiSceneQuery.ts` | 三级 64×32×64、0.25/0.75/2.25 m 逐面体素辐射；屏幕探针消费近场和场辐射。粗体素并非精确表面传输，旧 SDF/SHaRC/SRC-GI 退役。 |
| **混合反射** | `HybridReflectionsRuntime.ts`、`SssrAbi.ts`、`shaders/reflections` | 屏幕追踪、世界辐射及条件精确命中；方向、材料、屏幕外可见性和多瓣高频细节仍需独立验证。 |
| **大气与天气** | `AtmosphereView.ts`、`CloudView.ts`、`FogView.ts`、`PrecipitationOcclusionPass.ts` | 云历史、Froxel 及解析高度雾是不同产品。仅开启高度雾不能证明执行了体积网格。 |
| **实心玻璃与焦散** | `SolidGlassRefractionPass.ts`、`solid_glass_refraction.ts` | 当前玻璃与折射有专用路径；RefractiveCausticsPass 已退役，聚焦透射焦散没有现役 producer，产品缺失，不是完整物理。 |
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
