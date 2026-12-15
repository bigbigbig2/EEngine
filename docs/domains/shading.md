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
| **G-Buffer & 稀疏闭包池** | `NativeSurface.ts`、`native_packet_visibility.ts`、`SparseTileClosurePoolAbi.ts` | `Hybrid 2B-Uber` + `8×8` 双位图 `POPC` 稀疏闭包池（全屏 `RT3` 与 `Scope 365` 已退役），基础 `RT0..RT2 <= 24 B/px` 保硬件 DCC 与 100% 零 UAV Early-Z。当前仅 `emissive / coat / canopy_atten / translucency` 有真实读写。 |
| **太阳直接光与阴影** | `VSM 2.0`、`SunShadowPass.ts`、`sun_shadow_v2.ts`、`SharedShadowVolumePass.ts` | `VSM_BORDER = 0` 单池 + 3 阶段混合光追（`groundCoverDepth` 预步进 + `Merged-CWBVH-8` 玻璃透射 + 去抖动时域与 `SIGMA-Pyramid`，原 `BendSSS` 已退出主链）；按需向 Froxel 雾输出 `64×36×32` `SharedShadowVolume`。 |
| **局部直接光** | `LocalLightWorkGenerator.ts`、`LocalVsmDirector.ts`、`megalights_v2.ts`、`restir_di.ts` | `LocalVsmDirector` 将有阴影面光与超额阴影灯分流至 `MegaLightsV2`（4 核先测后着色 + `16 B/px` RGB9E5 历史 + `ReBLUR-lite`）。`restir_di.ts` 尚未彻底退役（`RESTIR_DI_DIRECT_MAX_LIGHTS = 8`，`9..16` 无阴影灯仍走 Mode A VRS）。 |
| **近场 AO** | `shaders/ao/inline_vbao.ts`、`AmbientOcclusionSettings.ts`、`OpaqueDeferredLightingPass.ts` | 独立超薄半分辨 `32-bit VBAO` Compute Pass（`Scope 377`，16-tap + HZB `< 0.35 m` + `2×2` Checkerboard + 双瓣 `Bitmask-GGX`），Pass 2B 复用 GI 6×6 LDS 双边权重与 `W_micro(ρ)`；原 `ContactAoPass` 已退役，关闭态严格 `0 Pass / 0 B`。 |
| **全局光照 GI** | `GiRenderer.ts`、`GiWorldSdf.ts`、`GiSurfaceCache.ts`、`GiScreenProbes.ts`、`GiSceneQuery` (`gi_cwbvh8.ts`) | 三级稀疏 World SDF（`0.1 / 0.5 / 2.0 m`，L2 `±161 m`）+ `SHaRC 2.0`（`80 B/cell = 20 MiB` + 活跃位图间接派发 + 双窗重置 + `stepBurst`）+ `GiScreenProbes`（每 16 px 一探针，`octFiltered` 天光-反弹解耦）+ `GiSceneQuery`（`birthRays` 用 `Merged-CWBVH-8`）。 |
| **混合镜面反射** | `HybridReflectionsRuntime.ts`、`sssr_intersect.ts`、`refl_hit_light.ts`、`sssr_temporal.ts` | 4-Scope 解耦管线（`TraceHiz` → `TraceCwbvh8` → `Refl/HitLight` 精确三角着色 → `ShadeWorld` → `Denoise`），含双瓣清漆 Split-Regime 与 3D Fermat 曲率雅可比；默认半分辨 `low-rate`，关闭态严格 `0 Pass / 0 B`。 |
| **物理大气、云雾与天气** | `AtmosphereView.ts`、`CloudView.ts`、`FogView.ts`、`PrecipitationOcclusionPass.ts`、`EnvironmentResolvePass.ts` | Hillaire 动态 4-LUT + WickedEngine 双层云（3 级 `16 m` BSM + `64×64×16` `CloudLightGrid` + 0 帧 `SkyCloudField`）+ Froxel 统一雾 + 共享 `512² ±40 m` 降水遮挡与 3D 降水/闪电（0 鬼影）。 |
| **实心玻璃与焦散** | `SolidGlassRefractionPass.ts`、`RefractiveCausticsPass.ts`、`solid_glass_refraction.ts`、`refractive_caustics.ts` | 按需折射与弯曲焦散，无折射物体时 `0 Pass / 0 B`。 |
| **独立透明** | `NativeTransparency.ts`、`native_transparency.ts` | Post-TSR Separate Translucency（间接光读背后不透明 GI 探针）+ 按需四近层 WBOIT。 |

## 当前源码真实缺口（按模块严格归口）

- **[M1 表面闭包](../modules/M1-surface-geometry-vt.md)**：`SparseTileClosurePool` 的 `EON` / `Thin-Film` / `coat_darkening` / `F82-Tint` / `Fuzz` / `Anisotropy` 仍为 0 写入/0 消费。
- **[M2 直接光与阴影](../modules/M2-direct-lighting-shadows.md)**：`MegaLightsV2` 耗时 3.1–4.7 ms（`lid==0` 串行 CDF + 未压实 1M 线程 + O(N²) 去重）；`sun_shadow_v2.ts` `[基线待修]` 共享 `range_params.x` 压塌草地接触阴影；Local VSM 90° 面缝；`SharedShadowVolume` 关雾时漏接透明；`restir_di.ts` 未退役。
- **[M3 AO 与多跳 GI](../modules/M3-ao-and-diffuse-gi.md)**：封闭腔体多跳白炉仅 `0.872`（SH-L1 + `effOmegaRad` + `STATE_VOID` + `validRays==kRays` + 大偏置）；`GI/world cache update` 129-VGPR 单体核达 `3.24 ms`；`SHaRC`/`ScreenProbes` 零接入 CWBVH-8；VBAO 缺棋盘格相位对齐与 GI 下法线权重，残留 `XeGtao*.ts`。
- **[M4 混合镜面反射](../modules/M4-reflections-and-roughness.md)**：`[基线待修]` `SpatialPolish` 0 消费者死路 + 错 `frameTag`；`0.67×` 半分辨跌成 `643×362` 闪烁；64-Bin 排序被打散；`ShadeWorld` 130 VGPR（64–88 次哈希探查）；`r=0.35..0.55` 粗糙断层；无真多级 À-Trous 降噪且清漆底瓣未降噪。
- **[M5 大气云雾与玻璃](../modules/M5-atmosphere-media-glass-weather.md)**：实心玻璃二次叠加雾 Bug；薄/嵌套/屏外折射与色散缺失；W4 云魔法常数未清；GI-OFF 室内漏雾；非空间天气 Clipmap；`LightShaftsPass` 未彻底退役。
- **[M6 时域与透明](../modules/M6-temporal-tsr-translucency.md)**：R5 Separate Translucency 零运动重投影（微动即退回单帧）。

## 工程红线与已知陷阱（勿重蹈覆辙）

- **WGSL 保留字**（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须实机/Naga 真实编译。
- **判断是否生效看实际消费**：不能只看 `enabled`，也不能凭新 Pass 跑了毫秒数就认为生效（必须跑 M0 单开关 A/B 像素差非零检验）。
- **未提交命令中的 GPU 资源**：命令被中止时必须通过 `releaseUnsubmitted` 释放，防显存泄漏超准入上限。
- **材质重建判定**：换材质对象时 revision 会从 1 重计，必须用 `(identity, revision)` 判重建。
- **已永久退役不恢复**：Surfel GI V2、WorldRay BVH/BLAS、`ContactAoPass` / `XeGtao*`、`BendSSS`、全屏 `RT3`、ReSTIR Mode B、`Fsr3UpscalerRuntime` 生产路径。
