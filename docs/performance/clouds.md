---
id: performance/clouds
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/PrecipitationOcclusionPass.ts
    - engine/src/render/environment/PrecipitationPass.ts
    - engine/src/render/environment/LightningBoltPass.ts
    - engine/tests/oracle/volumetric-clouds-w3-gpu.mjs
    - engine/tests/oracle/weather-cycle-w4-gpu.mjs
    - engine/tests/oracle/precipitation-w5-gpu.mjs
    - engine/tests/oracle/surface-weather-w7-gpu.mjs
    - engine/tests/oracle/lightning-w6-gpu.mjs
---

# 体积云实测

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)；大气、云雾与表面天气的现役缺口与 Roofline 目标归 [M5 模块书](../modules/M5-atmosphere-media-glass-weather.md)。注：下表中的早期 `预算红线` 仅为 2026-12-02 历史阶段记录，**全局已废除固定毫秒预算口径，统一改按硬件 Roofline 效率 $\eta$ 考核**。

## 3.1 W3-R 忠实移植体积云真 GPU Timestamp 实测（2026-12-02，NVIDIA Turing RTX 2060 级，Chrome 158 Headless，1920×1080，`GPUQuerySet("timestamp")`）

数据来自 `node tools/gpu-oracle.mjs volumetric-clouds-w3 --json`（完整 JSON 落盘 `.local/validation/dynamic-sky-weather/w3-r/volumetric-clouds-w3.json`）。覆盖 WickedEngine 4 噪声烘焙 + 2-Cascade 3 通道 BSM + 4 阶能量守恒多散射（主阶 HG-Draine）+ 近表 1 步细节自阴影 + Reverse-Z HZB 单次早退 + Takram 5-tap Catmull-Rom / 3×3 方差 `clipAABB` 时域解析 + WickedEngine 高斯双边上采样。

| 项目 / 质量档位 | 视图网格（Raymarch 渲染网格） | Raymarch 真 GPU | Temporal Resolve 真 GPU | 云总真 GPU | 早期阶段参考（历史） | View 显存 | 总显存（含 World 12.35 MiB） |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`performance`（1/4 2×2）** | `480×270`（`240×135`） | `0.2172 ms` | `0.0410 ms` | **`0.2582 ms`** | `≤ 1.0 ms` | `5.45 MiB` | **`17.80 MiB`** |
| **`balanced`（默认 1/2 2×2）** | `960×540`（`480×270`） | `0.5431 ms` | `0.1147 ms` | **`0.6578 ms`** | `≤ 1.8 ms` | `18.80 MiB` | **`31.15 MiB`** |
| **`quality`（1/2 全速 1×1）** | `960×540`（`960×540`） | `1.5631 ms` | `0.1166 ms` | **`1.6797 ms`** | `≤ 3.2 ms` | `24.73 MiB` | **`37.08 MiB`** |
| **关闭状态（Anchor A5）** | — | `0 ms`（0 Pass） | `0 ms`（0 Pass） | **`0 ms`** | `0` | **`0 B`** | **`0 B`** |

- **一次性惰性 GPU 噪声烘焙**（`128³` BaseShape + 8 mip、`32³` DetailErosion + 6 mip、`128²` Curl、`512²` 双层 WeatherMap）：真 GPU **`10.771 ms`**，3D 边界接缝误差 `baseSeamDiff = 0.0181` vs 内部 `0.0165`、`detailSeamDiff = 0.0714` vs 内部 `0.0841`。
- **2-Cascade 3 通道 Beer Shadow Map**（`2×256² rgba16float = 1.00 MiB`）：全量双级联 **`0.3744 ms`**，稳态风漂移交替单级联更新 **`0.2253 ms`**；驱动 Froxel 云隙体积光实测对比度 **`29.12×`**。
- **Reverse-Z HZB 单次深度早退**（75% 屏幕被近景建筑/山峰遮挡）：Raymarch 由 `0.5431 ms` 降至 **`0.2440 ms`**（实测加速 **`2.23×`**）。
- **相机 12 帧急转棋盘抑制**：`rapidRotationCheckerRatio = 0.0722`（门限 `≤ 0.14`），0 NaN/Inf，0 WebGPU 错误。
- **实景 1080p 帧率**（`sky-weather-showcase` 1920×1080）：`performance` 139 FPS / `balanced` 133–145 FPS / `quality` 144 FPS。

## 3.2 Phase 1（W1-R + W2-R + W3-R + W4）联合 1080p 真 GPU Timestamp 实测（2026-12-02，NVIDIA Turing RTX 2060 级，Chrome 158，1920×1080 `balanced` 全开）

数据来自 `node tools/gpu-oracle.mjs weather-cycle-w4 --json`（完整 JSON 落盘 `.local/validation/dynamic-sky-weather/w4/weather-cycle-w4.json`），在 `goldenDusk` 预设下同时运行全套 8 个 Phase 1 计算 Pass（`AtmosphereView` SkyView + 32³ AerialPerspective、`CloudView` 1/2 2×2 Raymarch + Takram Resolve、`FogView` 160×90×64 Froxel Inject + Integrate、`LightShaftsPass` 1/4 Res Occlusion + 48-tap RadialBlur）：

| Phase 1 子 Pass（1920×1080 `balanced` 全开） | 真 GPU 耗时 |
| --- | ---: |
| `AtmosphereView/SkyView`（192×108） | `0.0491 ms` |
| `AtmosphereView/AerialPerspective`（32³ 前缀积分） | `0.0389 ms` |
| `Cloud/Raymarch`（1/2 Res 2×2 + HZB 早退） | `0.4220 ms` |
| `Cloud/TemporalResolve`（5-tap Catmull-Rom + 3×3 `clipAABB`） | `0.1137 ms` |
| `FogView/InjectAndScatter`（160×90×64 + BSM） | `0.2621 ms` |
| `FogView/Integrate`（含 5-tap XY 去噪） | `0.0676 ms` |
| `LightShafts/Occlusion`（480×270 云透射遮罩） | `0.0266 ms` |
| `LightShafts/RadialBlur`（48-tap IGN 径向步进） | `0.0531 ms` |
| **Phase 1 联合总真 GPU 耗时（中位）** | **`1.0292 ms`（早期阶段参考 `≤ 3.0 ms`，现以 Roofline 考核）** |

- 同步验证 `Scene.weather` 稳态 `opticalRevision` 增量 = **`0`**（0 次无谓 4-LUT 重建）、`disableWeatherEffects()` 显存严格归零（`0 B`），以及 `sky-weather-showcase` 1080p 真实 `GpuRadiometryPass` 24h 自动曝光全 5 态 **137–144 FPS**。

## 3.3 Phase 2 / 3（W5 降水 + W7 地表天气 + W6 雷暴闪电）1080p 真 GPU Timestamp 与显存总账（2026-12-03，NVIDIA Turing，Chrome 158）

数据来自串行真 GPU Oracle：`precipitation-w5`（`.local/validation/dynamic-sky-weather/w5/precipitation-w5.json`）、`surface-weather-w7`（`.local/validation/dynamic-sky-weather/w7/surface-weather-w7.json`）与 `lightning-w6`（`.local/validation/dynamic-sky-weather/w6/lightning-w6.json`）。所有模块均在关闭/静默时按 Anchor A5 严格归零（`0 Pass / 0 B`）。

| 模块 / Pass（1920×1080 `balanced`） | 稳态 / 静默真 GPU | 激活真 GPU（中位数） | 早期阶段参考（历史） | 激活显存 | 静默 / 关闭显存（A5） |
| --- | ---: | ---: | ---: | ---: | ---: |
| **W5-R · `PrecipitationOcclusionMap`**（`512² depth32float` + `512 KiB u16` 打包） | **`0.0000 ms`**（0 Pass） | **`0.0218 ms`**（移动 > 8 m 增量重绘） | `≤ 0.25 ms` | `1.50 MiB` | **`0 B`** |
| **W5-R · `PrecipitationPass`**（Post-FSR3 `1.0x` 纯 3 层 3D 32k 宽片 AA 玻璃丝雨丝/散景雪花 `±31.5 m` + 2048 持久溅射 + BSM 阴影 + GPU 烘焙图集，已移除 2D 圆柱幕帘） | `0.0000 ms`（0 Pass） | **`0.0636 ms`**（烘焙一次性 `0 ms` 稳态） | `≤ 0.55 ms` | `1.45 MiB`（含 `256 KiB` 光学图集 + `72 KiB` 溅射池） | **`0 B`** |
| **W7-R · `NativeSurface` 地表响应**（0 PSO 膨胀 / `+0` 采样纹理 / 64 B 零 ABI 增长：斑驳湿润 + `0.024` 镜面水洼 + 0-SFU 纤细同心波前涟漪 + 垂直墙柱雨痕 + 3 尺度雪丘/糖霜微粒 + 零自发光纯阳光 1 px 钻石闪点） | **`≤ 0.0000 ms`**（干地早退 `-0.0091 ms`） | 满水洼涟漪 **`+0.1100 ms`** / 粉雪闪点 **`+0.0985 ms`** | 干 `≤ 0.03 ms` / 活 `≤ 0.15 ms` | 复用 W5 遮挡图（`+0 B`） | **`0 B`** |
| **W6 · `LightningBoltPass`**（Post-FSR3 `1.0x` 分叉电弧 + Reverse-Z 遮挡） | **`0.0000 ms`**（0 Pass） | **`0.0092 ms`**（p95 `0.0102 ms`） | `≤ 0.15 ms` | **`16.1 KiB`**（`16,512 B` < `64 KiB`） | **`0 B`** |
| **W6 · `GpuRadiometryPass` A7 防黑屏**（复用 `metering.z`，`+0 B` ABI） | `0.0000 ms` 额外开销 | 400 ms 强闪后 1–10 帧曝光跌幅 **`0.00%`**（对照组 **`58.60%`**） | `< 2.0%` | `0 B` | **`0 B`** |

- **全气象联合总账（1920×1080 `balanced` 暴雨雷暴全开峰值，含 `W5-R + W7-R` AAA 重构、UE5 对标精修与移除 2D 圆柱幕帘后）**：Phase 1 大气/云/雾/光束（含 `64³` 清晰度精修后）+ `W5-R` AAA 降水（`1.45 MiB`）+ `W7-R` AAA 地表响应（`+0 B`）+ `W6` 瞬态云地分叉闪电全栈显存约 `55.3 MiB`（`disableWeatherEffects()` 一键严格归 **`0 B`**），Post-FSR3 全分辨率降水 + 闪电总耗时 **`0.0728 ms`**（裕量 `> 7.5×`），W7-R 零 PSO 膨胀且 `sky-weather-showcase` 1080p 实景稳跑 **143–144 FPS**、0 WebGPU 错误（完整 JSON 与 1080p 高空俯视/平视对照图落盘 `.local/validation/dynamic-sky-weather/{w5-r-w7-r, ue5-parity-after, w5-r-no-curtain}/`）。

## 3.4 V2 Card E（`USGRF` Pillar 1 + `W5` 3D 天气空间场 + `W6` 零鬼影）RTX 2060 SUPER 实机账（2026-12-13）

- **3 级 `16 m` 云 BSM + `64×64×16` 视角无关 `CloudLightGrid` + 单趟 0 帧 `SkyCloudField`**（`volumetric-clouds-w3` & `sky-ibl-dfg` GPU Oracle 全 `PASS`，0 GPU 错）：
  - BSM 扩至 `[2048, 14000, 65000] m`（`3×256² rgba16f = 1.50 MiB`，近场 `16.0 m/texel`）：全量更新 **`0.438 ms`**、稳态交替更新 **`0.1178 ms`**，`bsmMinT = 0`、`bsmMaxT = 1`，云隙体积光对比度 **`211.97×`**。
  - `CloudLightGrid`（`64×64×16 = 0.50 MiB`）+ `CloudView`（`clouds.ts` 已用 1-tap `cloud_sample_light_grid` 替代 4–6 步向阳阴影与地面反弹密度步进，外提射线常量 `media` 并移除 `select()` 夜间惰性 BSM 采样）实测：`performance = 0.2808 ms`、`balanced = 0.8246 ms`、`quality = 1.8432 ms`（`worldMiB = 15.35`，相对 2026-12-02 旧账 `0.6578 ms / 12.35 MiB` 的变化源于中间提交 `cc6d780d` 升级 `64³` 细节噪声与前沿细化步进，非 `CloudLightGrid` 退化），`hzbEarlyOut = 10.77×`，`lightningBoostRatio = 221.84`，`idleZeroVramVerified = true`；退役 `PhysicalSkyIblResources` 0.1 s 节流与 6 阶段发布滞后，改为单趟 0 帧 `64²` `SkyCloudField` + LDS `SH-L2` + 解析云地闪电注入 + 同帧 `128²` GGX。
- **`W6` 3 帧闪电脉冲零鬼影验证**（`lightning-w6` GPU Oracle `PASS`，0 GPU 错）：
  - 实机捕获并修复 `FogView.ts` Froxel `0.90` 时域 EMA 在闪电起灭边沿未冲洗导致的 15 帧残影（修前 `f3 = 0.0618 / f15 = 0.0160`）。
  - 修复后实测：`wallSilentMeanLuma = 0.0090` → 闪电 `f0..f2` **`wallDuringBoltMeanLuma = 0.3535`**（`brightPixels = 0`，0 帧同帧漫反射+反射响应）→ 熄灭后 **`wallPostF3MeanLuma = 0.0091`、`wallPostF15MeanLuma = 0.0091`**，**`ghostDeltaF3 = 0`、`ghostDeltaF15 = 0`**；`silentBoltBytes = postReleaseBytes = 0`，`opticalRevisionUnchanged = true`。
- **`W5` 唯一 `PrecipitationOcclusionPass` 3D 天气 + `0.002` 真镜面水洼**（`surface-weather-w7` GPU Oracle `PASS`，0 GPU 错）：
  - 复用 `512² ±40 m` 遮挡图 + `L1/L2 SDF` `+Y` 远场遮蔽供 `NativeSurface` 与 `GiSurfaceCache` 共用（`+0` 采样纹理、关态 `0 B`），剥离积雪 albedo 太阳/视角依赖并统一水膜 `IOR = 1.333` + Lagarde 孔隙暗化。
  - 实测：`wetOutRoughness = 0.0235`（突破旧 `0.04` 钳制）、`sssrWetDelta = 0.427`、180° 换太阳 **`snowSunSwapMeanDrift = 0` / `snowSunSwapMaxDrift = 0`**、`indoorWetAlbedoDiff = indoorSnowDiff = verticalWallSnowDiff = exemptSnowDiff = 0`、`dryEarlyOutDeltaMs = 0.0005`、`wetRippleDeltaMs = 0.0009`、`snowDeltaMs = 0.0003`、`occBytesAfter = 0`。
- **关闭态 `0 Pass / 0 B`（`zero-tax` 7/7 `PASS`）**：`.local/diagnostics/roofline-zero-tax-20261213-182053/` 验证 `clouds`、`precipitation`、`weather`、`gi`、`sssr`、`ao`、`bloom` 全项归零。

---

## 2.16 历史归档：旧版体积云视图网格与时域（2026-11-24，W3 返工前）

1px 细节 = 首帧亮度减 1 px box 模糊的 RMS（云掩码内）；条纹 = 每行垂直二阶差分均值的绝对值（随机噪声抵消，只留整行条纹）。GPU 为 `Cloud/initial integration` + `Cloud/reconstruction` 均值。代码为工作树（`4eb771d7` 之上 + 本次云默认改动，未提交）。

| 配置 | 静止 1px 细节 | 风 ×1 | 慢转 0.02°/帧 | 云上条纹（静止） | 云 GPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| 旧引擎默认（1/4 网格、2×2、smooth、无 jitter） | 0.68 | — | — | — | 约 2.0 ms |
| 1/4 网格 + sharp | 0.67 | 0.62 | 0.54 | — | 1.74 ms |
| **新引擎默认**（1/2 网格、4×4、sharp、jitter） | **1.20** | 0.94 | 0.92 | 0.26 | 2.06 ms |
| 示例预设（全分辨率、8×8、jitter、累积 31） | 3.77 | 1.77 | 1.50 | 0.37 | 2.40 ms |
| 预设，关 jitter | 3.56 | — | — | 0.66 | 2.35 ms |
| 预设，全分辨率 + 2×2 | 1.53 | — | — | 0.27 | **15.7 ms** |

- 天空（云掩码外）条纹各配置 0.05–0.06，无云时整幅行残差 0.1：条纹在云内部（密度步进切片），不在大气。
- 相机慢转 0.02°/帧时所有配置闪烁 mean 约 5，转动 0.1°/帧约 15，与网格大小无关。
- 自阴影（基于预设）：2 步 2.91 / 1.54 ms；3 步 900 m（预设）3.77 / 1.68 ms；6 步 1800 m 3.58 / 1.92 ms；8 步 2500 m 3.34 / 1.99 ms（1px 细节 / 积分）。步数增加使暗部扩大、云掩码缩小（0.41 → 0.28），不提高细节。

