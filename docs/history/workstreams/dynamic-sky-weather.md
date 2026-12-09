---
id: dynamic-sky-weather
state: history
verifies:
  files:
    - docs/design/eengine-dynamic-sky-weather-2026-12.md
    - docs/workstreams/dynamic-sky-weather-log.md
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/AtmosphereLutResources.ts
    - engine/src/render/environment/AtmosphereView.ts
    - engine/src/render/environment/GlobalWindField.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/CloudTemporal.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/WeatherPresets.ts
    - engine/src/render/environment/WeatherController.ts
    - engine/src/render/environment/PrecipitationOcclusionPass.ts
    - engine/src/render/environment/PrecipitationPass.ts
    - engine/src/render/environment/LightningDirector.ts
    - engine/src/render/environment/LightningBoltPass.ts
    - engine/src/shaders/atmosphere/cloud_noise.ts
    - engine/src/shaders/atmosphere/precipitation.ts
    - engine/src/shaders/atmosphere/lightning_bolt.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/temporal/GpuRadiometryPass.ts
    - engine/tests/contract/atmosphere-lut.test.mjs
    - engine/tests/contract/fog-w2.test.mjs
    - engine/tests/contract/weather-m3.test.mjs
    - engine/tests/contract/weather-controller-w4.test.mjs
    - engine/tests/contract/precipitation-w5.test.mjs
    - engine/tests/contract/surface-weather-w7.test.mjs
    - engine/tests/contract/lightning-w6.test.mjs
    - engine/tests/contract/physical-environment.test.mjs
    - engine/tests/contract/physical-sky-cache.test.mjs
    - engine/tests/oracle/atmosphere-hillaire-gpu.mjs
    - engine/tests/oracle/volumetric-fog-w2-gpu.mjs
    - engine/tests/oracle/volumetric-clouds-w3-gpu.mjs
    - engine/tests/oracle/weather-cycle-w4-gpu.mjs
    - engine/tests/oracle/precipitation-w5-gpu.mjs
    - engine/tests/oracle/surface-weather-w7-gpu.mjs
    - engine/tests/oracle/lightning-w6-gpu.mjs
    - engine/tests/oracle/environment-optical-gpu.mjs
    - engine/tests/oracle/sky-radiometry-gpu.mjs
    - tools/gpu-oracle/registry.mjs
---

# 动态天空、体积云雾与全气象系统工作线

[设计](../design/eengine-dynamic-sky-weather-2026-12.md) · [日志](dynamic-sky-weather-log.md) · [现役着色链路](../../domains/shading.md) · [体积云历史实测](../../performance/clouds.md) · [验证体系](../../VALIDATION.md)

## 状态（2026-12-03）

- **当前阶段：`W5-R + W7-R` AAA 影视级降水与地表天气联合重构卡已全量闭合（全工作线 W1-R–W7-R 均通过真 GPU 验收、1080p 前后对比目视复检与文档账本落盘）。**
- **策略更新（2026-12-03）**：同步更新根 [AGENTS.md](../../../AGENTS.md)、[来源账本](../../porting/README.md) 与 [设计 §2.3 A9 / §8](../design/eengine-dynamic-sky-weather-2026-12.md#23-跨模块架构锚点w1w7-全程不得破坏)——确立 **AAA 画质优先原则**：存在 AAA 级 MIT 开源源时忠实移植（W1-R–W3-R）；缺乏 AAA 级开源 MIT 实现的领域（如降水与地表天气）**绝不降级采用低质玩具 Demo**，直接研读顶尖 AAA 商业引擎公开技术与 SIGGRAPH/GDC/HPG 前沿论文，用原生 WebGPU WGSL/TS 完整重写复现。
- **全栈实测闭环（NVIDIA Turing + Chrome 158，详见 [实测总账](../../performance/clouds.md#33-phase-2--3w5-降水--w7-地表天气--w6-雷暴闪电1080p-真-gpu-timestamp-与显存总账2026-12-03nvidia-turingchrome-158)）**：
  - **Phase 1（`W1-R`–`W4`）**：`8e04347b`、`2e60520c`、`fa23aa98`/`cc6d780d`、`37207bcc`/`febfe4ab` + `b8d6771e`（太阳光晕/Orbit 拖尾精修）+ **本次 AAA 画质精修**（浓雾多散射统一与三色可配置雾色体系 `FOG_UNIFORM_BYTES = 320` 零增长 + 独立 1/4 & 1/8 屏高光镜头光晕管线与丝滑 6 芒星/5 重镀膜鬼影/虹彩光环 + 仰视云底冷银蓝多散射校准、防穿地动态仰角限位与远云零二次吃雾；Phase 1 1080p 联合实测 **`1.7807 ms ≤ 3.0 ms`**，Froxel `0.4736 ms ≤ 1.0 ms`，Balanced 云 `1.3458 ms ≤ 1.8 ms`，`sky-weather-showcase` 1080p `143 FPS`）；
  - **Phase 2 `W6`**（`71ea8160`）：四位一体雷暴闪电与 A7 自动曝光防黑屏全绿闭合（激活 `0.0092 ms`、闪后跌幅 `0.00%`）；
  - **Phase 2+3 `W5-R + W7-R`（AAA 深度重构 + UE5 实景对标精修闭合）**：
    - `W5-R`：GPU 一次性烘焙 Garg & Nayar 8 变体振荡雨丝 + 4 变体有机散景雪花 + 4 帧自然微珠溅射 + 无缝雨/雪幕图集（`512 KiB`，稳态烘焙 `0 ms`）、3 层嵌套高密环形体积（Near 9.5 m / Mid 16 m / Far 26 m）、解析无散度 3D Curl 旋流飘雪、2048 槽解耦持久地面溅射池（367 枚/帧，收紧 `-0.10..0.14 m` 深度偏置）、对标 UE5 *EasyRain* 宽片高斯针芯玻璃丝雨丝（零断线、锚定真实世界速度消除 Orbit 旋转甩斜）、全羽化统一纯白雪花（消除雪地暗圈）、地面边界层风力标定、64×4 世界方位锁定无缝 UV 风斜帘、Cloud BSM + 屋檐侧影 3D 受光；实测 1080p `balanced` 32k **`0.1844 ms ≤ 0.55 ms`**、稳态遮挡 **`0.00 ms`**、增量重绘 **`0.0210 ms`**、Mesh + Sponza VG 室内穿透 **`0.00%`**、A5 **`0 B`**；
    - `W7-R`：严守 A8（0 新增 PSO、`+0` 采样纹理、64 B `SurfaceWeatherUniform` 零增长），Lagarde 单瓣湿润水膜 + 零额外采样斑驳潮湿粗糙度（`0.12–0.32`）衬托 `0.024` 镜面水洼 + 域旋转扭曲无网格水洼与毛细暗边 + 19°/56° 双层旋转 0-SFU 纤细同心波前涟漪（近景 `9.83°` / 远景与室内 `0°`）+ 暴露垂直墙柱下行雨痕 + 屋檐羽化 + 对标 UE5 详细雪景的 3 尺度雪丘/风蚀雪纹/糖霜颗粒浮雕、冰蓝次表面凹槽与纯白雪脊、零自发光纯阳光 1 px 钻石闪点（配合 `cloud_eval_ibl` 4 阶多散射+雪地反弹）；实测 1080p 干地早退 **`-0.0091 ms ≤ 0.03 ms`**、满水洼涟漪 **`+0.1100 ms ≤ 0.15 ms`**、粉雪闪点 **`+0.0985 ms ≤ 0.15 ms`**、SSSR 反射差 **`0→0.4549`**、A5 **`0 B`**。
- **阻塞项**：无；全工作线（`W1-R`–`W7-R`）已全量闭合。

## 模块表

| 阶段 / 模块 | 依赖 | 目标与设计 | 验收口径 | 实测链接 / 未测 | 提交 |
| --- | --- | --- | --- | --- | --- |
| **Phase 1 · W1（初版）**<br>动态物理大气与昼夜天体 | — | 初版 Hillaire 4-LUT 骨架与退役 16 MiB Takram LUT，存在近景 Aerial 切片、月光单步硬编码与天体简陋缺陷 | 已被 **[W1-R 卡](#w1-r大气与昼夜天体忠实修补sebh--wickedengine)** 返工取代 | `.local/validation/dynamic-sky-weather/w1/` | `b85dc0ba` |
| **Phase 1 · W2（初版）**<br>三段统一雾、光束、`GlobalWindField` | W1 | 完成了 `GlobalWindField` 落地与退役 `WeatherEndpoints`/`CloudDemand`，但雾/光束着色器为手写极简版 | 已被 **[W2-R 卡](#w2-r三段统一雾与太阳光束忠实移植godot-4--wickedengine)** 返工取代 | `.local/validation/dynamic-sky-weather/w2/` | `130572f1` |
| **Phase 1 · W3（初版）**<br>体积云与 2D 卷云 | W2 | 完成了退役静态云资产与 A5 开关框架，但噪声/光照/BSM/重投影/上采样均为手写简版，实景效果差 | 已被 **[W3-R 卡](#w3-r体积云忠实移植与重写wickedengine-11-shader--sebh-noise--takram-resolve)** 返工取代 | 基线留档 `.local/validation/dynamic-sky-weather/baseline-before-rework/` | `acc0efcf` |
| **Phase 1 · W1-R**<br>大气与昼夜天体忠实修补 | — | 忠实对照 `sebh/UnrealEngineSkyAtmosphere` + `WickedEngine/skyHF.hlsli` 修复 `0–500 m` Aerial 切片（64 步前缀积分+距离线性插值）、真实物理 10 步月光单散射+SkyView 多散射与地影、3D fBm/陨石坑月球与等角 3×3 闪烁星空、清除废弃 Earth 辅助函数并校准白昼曝光基准（[设计 §3.1](../design/eengine-dynamic-sky-weather-2026-12.md#31-动态物理大气与昼夜天体w1--w1-r--hillaire-2020-4-lut)） | [W1-R 卡](#w1-r大气与昼夜天体忠实修补sebh--wickedengine)（**已闭合**） | 3 合同单测 25/25、`style-guard` 0 告警；7 项串行真 GPU Oracle 全绿（Transmittance ≤ 0.84%、SkyView ≤ 2.34%、近景 Aerial `50 m–2 km` ≤ 0.32%、物理月光 ≤ 4.73%、稳态 **0.0369 ms** / 动态太阳 **0.270 ms**）；5 张 1080p 对比图目视达标（`.local/validation/dynamic-sky-weather/w1-r/`） | `8e04347b` |
| **Phase 1 · W2-R**<br>三段统一雾与光束忠实移植 | W1-R | 忠实移植 `Godot 4` Froxel（16 帧 Halton+`hash3f`、重投影先行失配关抖动、3D Cluster `LocalLightWork` SPARSE、NaN 防护与 5-tap XY 去噪）+ `WickedEngine/fogHF.hlsli`（`startDistance`/`maxOpacity`/太阳内散射/3-tap 远景 BSM 阴影 + `froxel_far/cos_view` 根治画面四角 A3 双倍计雾）+ `WickedEngine/lightShaftsCS.hlsl`（接入 `cloud_luminance.a` 48-tap 径向光束 + 4-tap 双边上采样）及 `VSM/media_receivers` 深度遮挡剔除（[设计 §3.2](../design/eengine-dynamic-sky-weather-2026-12.md#32-三段统一雾与双保险太阳光束w2--w2-r)） | [W2-R 卡](#w2-r三段统一雾与太阳光束忠实移植godot-4--wickedengine)（**已闭合**） | 5 合同单测 32/32；`volumetric-fog-w2` 13/13 门禁全绿（4 角 A3 误差 ≤ 0.257%、64 光源 SPARSE 提速 **8.39×** 误差 0%、Balanced Froxel **0.3447 ms**、48-tap LightShafts **0.0773 ms**）；7 项串行回归真 GPU Oracle 全绿；`sky-weather-showcase` + `sponza` 1080p 双场景目视达标（`.local/validation/dynamic-sky-weather/w2-r/`） | `2e60520c` |
| **Phase 1 · W3-R**<br>体积云忠实移植与重写 | W2-R | 忠实移植 `WickedEngine` 11 个体积云着色器 + `sebh/TileableVolumeNoise`（7-oct Perlin-Worley/3×Worley/Curl/双层天气图）+ 4 阶能量守恒多散射 + `VolumetricGroundContribution` + HZB 深度早退 + 真 3 通道 BSM 宏阴影 + `Takram` Catmull-Rom 历史与 3×3 方差裁剪 + `WickedEngine` 高斯双边上采样；后续完成 `64³` 细节噪声、表层加密步进与解除 `0.7x` 双重降采样精修（[设计 §3.3](../design/eengine-dynamic-sky-weather-2026-12.md#33-rdr2--msfs-屏幕空间轻量化体积云与-2d-卷云w3--w3-r)） | [W3-R 卡](#w3-r体积云忠实移植与重写wickedengine-11-shader--sebh-noise--takram-resolve)（**已闭合**） | 4 合同单测、`style-guard` 0 告警；`volumetric-clouds-w3` 真 GPU Timestamp 全绿（64³ 精修后 `performance` **0.50 ms**、`balanced` **1.32 ms ≤ 1.8 ms**、`quality` **3.12 ms ≤ 3.2 ms**、HZB 提速 **20.4×**、A5 全关 **0 B**）；1080p 纯云区焦点锐度 **3.51×**（`.local/validation/dynamic-sky-weather/cloud-crisp-after/`） | `fa23aa98` / `cc6d780d` |
| **Phase 1 · W4**<br>统一天气状态机、旧旋钮清理与 24h 自动曝光收口 | W3-R | 由 `Scene.weather` 持有 `WeatherController`（0–24h 解析星历 / 11 套物理预设 / `blend` & `transitionTo` / 湿润与积雪惯性演进 / 8 项核心滑杆 + 物理覆盖），按 A6 彻底删除 `PhysicalWeatherInput` 14 项旧 Takram 旋钮并迁移全仓调用方，校准全天 24 小时真实自动曝光并补齐物理 Mie 光晕、可开关 Takram 镜头光晕与太阳穿透/拖尾修复（[设计 §4B](../design/eengine-dynamic-sky-weather-2026-12.md#4b-模块-w4-端到端闭环详细设计下一可开工模块)） | [W4 卡](#w4统一天气状态机sceneweather旧旋钮清理与-phase-1-全天自动曝光收口)（**已闭合**） | 5 项类型检查 0 错、`style-guard` 0 告警、合同单测全绿；`weather-cycle-w4` 真 GPU 全绿（**Phase 1 1080p 联合 `2.08 ms ≤ 3.0 ms`**、24h 自动曝光收敛、A1 `0` 重建、A5 `0 B`）；5+ 项回归 GPU Oracle 与 1080p 双场景目视达标（`.local/validation/dynamic-sky-weather/{w4, showcase-fixes-v2}/`） | `37207bcc` / `febfe4ab` |
| **Phase 2 · W5**<br>防室内遮挡与 Post-FSR3 全分辨率 GPU 降水 | W4 | `PrecipitationOcclusionMap`（`512² depth32float` 复用 `ViewGeometryExecution` 顶视正交深度，同时覆盖普通 Mesh 与 VG，不依赖 GI）+ `64 B SurfaceWeatherUniform` + Post-FSR3 / Post-TAA `1.0x` 原生分辨率 GPU 环绕 16k/32k/64k 雨雪粒子、微溅射、单 Pass 融合双层远景雨/雪帘与云底雨幡压暗；关闭 `0 Pass / 0 B`（[设计 §4C](../design/eengine-dynamic-sky-weather-2026-12.md#4c-phase-23-联合端到端详细设计w5防室内遮挡与-post-fsr3-降水w7地表潮湿涟漪与积雪)） | [W5 卡](#w5防室内遮挡图与-post-fsr3-全分辨率-gpu-环绕降水)（**已闭合**） | 3 合同单测 32/32、`tsc` 0 错、`style-guard` 0 告警；`precipitation-w5` 真 GPU 全绿（Mesh 凉亭 + Sponza VG 室内穿透 **0.00%**、稳态遮挡 **0.00 ms**、增量重绘 **0.0209 ms**、1080p `balanced` 32k **0.1630 ms**、102 m 移动 12 次重绘、A5 **0 B**）；5 项回归 GPU Oracle 与双场景 8 张 1080p 目视达标（`.local/validation/dynamic-sky-weather/w5/`） | `23c63835` / `7254b08d` |
| **Phase 3 · W7**<br>地表物理天气响应（潮湿积水涟漪与积雪） | W5 | 严守 A8（**0 新增 `NativeSurface` PSO 变体、0 额外 G-Buffer、`+0` 采样纹理**）：固定 Group 1 `@binding(23/24)` 消费 `SurfaceWeatherUniform` + `512 KiB u16` 打包遮挡缓冲，融合 Lagarde 多孔潮湿压暗、粗糙度降低自动触发 SSSR 实时倒影、水平面积水紧支 2×2 无缝雨滴涟漪与坡度积雪/冰晶闪点，支持 `GPU_INSTANCE_FLAGS.NoSurfaceWeather` 实例屏蔽（[设计 §4C](../design/eengine-dynamic-sky-weather-2026-12.md#4c-phase-23-联合端到端详细设计w5防室内遮挡与-post-fsr3-降水w7地表潮湿涟漪与积雪)） | [W7 卡](#w7地表物理天气响应零-pso-膨胀潮湿积水涟漪与坡度积雪)（**已闭合**） | 7 合同单测全绿、`tsc` 0 错、`style-guard` 0 告警；`surface-weather-w7` 真 GPU 全绿（Lagarde 压暗 `0.54→0.22`、粗糙度 `0.88→0.04`、SSSR 反射差 `0→0.4449`、涟漪近景 `8.12°` / `>32 m` 与室内 `0°`、雪地室内/垂直墙面/屏蔽实例误差 `0`、1080p 干地早退 **≤ 0.00 ms** / 满水洼涟漪 **+0.0909 ms** / 积雪 **+0.0371 ms**、A5 **0 B**）；回归套件与双场景 8 张 1080p 目视达标（`.local/validation/dynamic-sky-weather/w7/`） | `689c2f1a` / `136463e6` |
| **Phase 2 · W6**<br>四位一体雷暴闪电与自动曝光保护 | W4（紧随 W7） | `LightningDirector` + 激活云/雾/天已有闪电槽（0 ABI 改动、0 光学 LUT 重建）+ Post-FSR3 `1.0x` 瞬态分叉云地电弧（Reverse-Z 前景遮挡、`16.1 KiB`）+ `GpuRadiometryPass` `metering.z` `exposureHold` 防黑屏（A7，0 字节 ABI 增长）+ `LightningEvent` 雷声事件；静默期严格 `0 Pass / 0 B`（[设计 §4D](../design/eengine-dynamic-sky-weather-2026-12.md#4d-phase-2-独立模块详细设计w6四位一体雷暴闪电与自动曝光保护)） | [W6 卡](#w6四位一体雷暴闪电与-gpuradiometrypass-自动曝光保护)（**已闭合**） | 8 合同单测 58/58、`tsc` 0 错、`style-guard` 0 告警；`lightning-w6` + 7 项回归共 8/8 真 GPU Oracle 全绿（云内闪 `0.017→0.570`、雾闪 `0.031→0.198`、前景墙遮挡亮像素 `0`、A7 保护跌幅 **0.00%** vs 无保护 **58.60%**、1080p 激活电弧中位 **0.0092 ms ≤ 0.15 ms**、静默/闪后严格 **0 Pass / 0 B**）；6 张 1080p 雷暴夜实景（含穿凉亭遮挡、闪后 `0.15%` 稳态曝光、A5 `0 B`）目视达标（`.local/validation/dynamic-sky-weather/w6/`） | `71ea8160` |
| **Phase 2+3 · `W5-R + W7-R`**<br>AAA 影视级降水与地表天气联合重构 | W5 / W7 | 彻底重构初版手写 W5/W7：按 A9 路径 B 对标 Garg & Nayar (2006) + *Driveclub/Frostbite/RDR2* + *God of War* + Lagarde *Water Drop 2b/3b* + Bowles (2015) / Deliot-Belcour (2023)，交付单张 GPU 烘焙光学图集、宽片能量守恒 AA 玻璃雨丝、纯 3 层嵌套 3D 体积（`±9.5 / ±16 / ±31.5 m`，已彻底移除 2D 圆柱雨/雪帘消除高空俯视地面圆环与过绘）、2048 槽持久微珠溅射池、地面边界层风力与 3D Curl 飘雪、BSM 真实阴影受光，以及 A8 零 PSO / 64 B 零 ABI 增长的 Lagarde 斑驳湿润、19°/56° 双层旋转 0-SFU 纤细同心涟漪、毛细暗边、垂直墙柱下行雨痕、羽化屋檐、3 尺度立体粉雪与 0-emissive 阳光 1 px 钻石闪点（[设计 §4E](../design/eengine-dynamic-sky-weather-2026-12.md#4e-联合深度重构详细设计w5-r--w7-raaa-影视级降水与地表天气)） | [`W5-R + W7-R` 卡](#w5-r--w7-raaa-影视级降水与地表天气联合重构)（**已闭合**） | 点名合同单测、`tsc`（引擎+示例）0 错、`style-guard` 0 告警、`check-docs` 0 错；串行真 GPU Oracle 全绿（移除圆柱帘后 `precipitation-w5` **`0.0636 ms ≤ 0.55 ms`** / `1.45 MiB` / 室内 `0.00%` / `369` 持久溅射 / A5 `0 B`；`surface-weather-w7` 干 `-0.0091 ms` / 涟漪 `+0.1100 ms` / 粉雪 `+0.0985 ms` / SSSR `0→0.4549` / 室内与垂直墙积雪 `0` / A5 `0 B`；`weather-cycle-w4` / `lightning-w6` / `volumetric-fog-w2` / `multi-view` 全 PASS）；1080p 高空俯视+平视+UE5 对标复检 `143–144 FPS`、0 错（`.local/validation/dynamic-sky-weather/{w5-r-w7-r, ue5-parity-after, w5-r-no-curtain}/`） | `0b96e812`..本次提交 |

**跨模块锚点**（[设计 §2.3](../design/eengine-dynamic-sky-weather-2026-12.md#23-跨模块架构锚点w1w7-全程不得破坏)）：A1 分项变化键、A2 World/View 严格隔离、A3 距离域三段零重算边界（`0.5–300 m` Froxel / `>300 m` 解析双层高度雾 + Aerial）、A4 Rec.709 积分 → Rec.2020 预曝光输出、A5 单帧提交零回读与关闭零开销、A6 一次切换无双轨桥、A7 闪电曝光隔离、A8 W7 零 PSO 膨胀与 W5 不依赖 GI、**A9 AAA 前沿标准、忠实移植/原生重写与「高画质 × 高性能」四层权衡纪律**。任何模块欲改锚点必须先停问。

## 实施红线：AAA 前沿对标与「高画质 × 高性能」权衡纪律（W1-R–W7-R 全部强制适用）

- **核心骨架对标业界顶尖水准，严禁拍脑袋手写简版，亦严禁降级凑低质玩具开源**：
  - 存在 AAA 级 MIT/Apache 成熟开源上游时（如 `W1-R`–`W3-R`），固定 commit SHA 并对照本地 `.local/porting-refs/` 逐函数忠实移植；
  - 缺乏 AAA 级开源 MIT 仓库的领域（如 `W5-R + W7-R`），严禁退化采用画质低劣的玩具 Demo；直接研读顶尖 AAA 引擎公开技术与 SIGGRAPH/GDC/HPG 经典论文，在不复制闭源代码的前提下，用原生 WebGPU WGSL/TS 严谨重写其完整光学模型、数学方程与工程架构。
- **反缩水硬门（拒绝假绿测试）**：
  1. 性能计时必须采用真 WebGPU `GPUQuerySet("timestamp")`，禁止以 JS `performance.now()` 编码耗时充当 GPU 帧时；
  2. 数值与画质 oracle 必须包含上游公式/双精度 CPU 参考对照、能量守恒断言、相机运动/画面四角边界压力测试，禁止仅靠自吹自擂的宽松比值通过；
  3. 每张返工卡出口均须导出与 `.local/validation/dynamic-sky-weather/baseline-before-rework/` 同机位同参数的 1080p 前后对比截图，经肉眼逐帧复检达标后再提交。
- **鼓励「视觉近无损 / 高性价比」的 AAA 性能换取；有感知代价的取舍必须显式分档**：凡导致脏灰塑料云、闪烁、鬼影或光柱断裂的劣化方案直接否决；唯有默认档穷尽 A9 第三层近无损优化仍无法兼顾帧时预算与 AAA 观感底线时，才停问附对比图与真 GPU 耗时由用户拍板。

## 验证纪律（所有卡通用）

- **施工中只做快检**：`npx tsc --noEmit -p engine`；`npm --prefix engine run build:test`；与改动直接相关的单测/合同测试逐个点名运行 `node tools/test-node.mjs --strict <文件>`；必要时跑 1 个定向 GPU oracle。每次快检预计 ≤ 2 分钟并设超时。
- **集中验收在整卡完成后执行一次**，仅运行本卡验收表所列条目；GPU 任务严格串行；严禁擅自运行 `npm test`、`npm run test:node`、`check:unit` 或通配测试（根 `AGENTS.md` 第 6 条）。
- 原始验证数据写入 `.local/validation/dynamic-sky-weather/<模块>/`；实测汇总写入 `docs/performance/`；每完成一张返工卡在 [来源账本](../../porting/renderer.md) 中登记该卡真正落地的上游文件与随包许可，并在本页模块表与[日志](dynamic-sky-weather-log.md)追加结论与链接。

## 模块卡

### W1-R：大气与昼夜天体忠实修补（sebh + WickedEngine）

- **目标**：在不破坏 W1 已验证的 4-LUT World/View 架构（`0.71 MiB`）与 176 B ABI 的前提下，根治初版 W1 遗留的 4 项简化缺陷（`AerialPerspective` 0–500 m 切片失效、月光单步硬编码近似、简化月球/星空、废弃 Earth 辅助残留），并对标 `sebh` 与 `WickedEngine` 校准物理天空亮度与昼夜过渡。
- **固定 MIT 上游来源与逐函数 1:1 映射表**（参考源码位于 `.local/porting-refs/{sebh-atmosphere, wicked-engine}/`）：

| 上游仓库 / Commit / License | 上游文件与核心函数 | 本地目标文件与函数 | 必须忠实保留的语义与修复点 |
| --- | --- | --- | --- |
| `sebh/UnrealEngineSkyAtmosphere`<br>`183ead5bdacc701b3b626347a680a2f3cd3d4fbd` · MIT | `RenderSkyRayMarching.hlsl::{RenderCameraVolumePS, IntegrateScatteredLuminance}`、`RenderSkyCommon.hlsl::AerialPerspectiveLut` | `engine/src/shaders/atmosphere/{hillaire_lut, runtime}.ts`（`atmosphere_aerial_lookup`） | **根治 `0–500 m` 切片失效**：按我们 `32 km` 平方分布（`slice = sqrt(dist / 32) * 32`）精确映射 `w`，彻底删除误照搬 128 km 的 `if (slice < 0.5) slice = 0.5` 硬跳转；严格保留 `aerialStartDistanceKm`（W2-R `300 m` 起点）近场线性淡入与 0 双倍计算 |
| `sebh/UnrealEngineSkyAtmosphere` (`183ead5b`) + `turanszkij/WickedEngine`<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · MIT | `RenderSkyRayMarching.hlsl::IntegrateScatteredLuminance`、`skyHF.hlsli::{AccurateAtmosphericScattering, GetDynamicSkyColor}` | `engine/src/shaders/atmosphere/runtime.ts`（`atmosphere_lunar_sky_radiance`） | **彻底替换单步硬编码蓝紫月光**：改用共享 `Transmittance LUT` + `MultiScattering LUT` 的物理多步（8–12 步）Rayleigh+Mie+地影积分计算月光大气散射与真实月晕，消除 `1/(view_cos+0.15)` 与 `[0.28, 0.42, 0.72]` 硬编码；实现太阳 $+5^\circ \to -15^\circ$ 与任意独立月亮方位角的无跳变物理黄昏/月夜衔接 |
| 本地物理天体模型（对标真实光学口径） | — | `engine/src/shaders/atmosphere/celestial.ts` | ① 月面升级为 3D 球面多倍频 fBm/Worley 月海与陨石坑反照率 + 物理相位晨昏线（Lommel-Seeliger/Oren-Nayar 临边亮度特征），替换 `sin*cos`；② 星空升级为 **3×3 邻域格点搜索**（根治晶格边界裁切）、物理黑体色温（O/B/A/F/G/K/M 恒星分布）、近地平线 `Transmittance LUT` 消光与时间驱动大气闪烁（scintillation） |
| 代码净身（Anchor A6） | — | `engine/src/shaders/atmosphere/runtime.ts` | 彻底删除未使用的过渡硬编码地球常量辅助函数 `atmosphere_cloud_segment`、`atmosphere_sky_transport_cloud` |

- **范围**：
  - **可改**：`engine/src/shaders/atmosphere/{hillaire_lut, runtime, celestial}.ts`、`engine/src/render/environment/{AtmosphereLutResources, AtmosphereView, PhysicalEnvironmentState, PhysicalEnvironmentRuntime}.ts`、`engine/src/render/assets/atmosphere/`（补充随包 `WickedEngine` 许可记录）、`engine/tests/contract/atmosphere-lut.test.mjs`、`engine/tests/oracle/{atmosphere-hillaire-gpu, environment-optical-gpu, sky-radiometry-gpu}.mjs`、`examples/modules/sky-weather-showcase/{presets, main}.ts`（仅校准曝光基准以便验证晴空与月夜天空真实亮度，不改云/雾逻辑）、`docs/porting/renderer.md`（卡出口登记）。
  - **只读复用**：`FrameGraph`、`working_color.ts`、`PhysicalSkyIblResources` 与其余 10 个大气消费者的现有绑定布局（保持 176 B `PhysicalAtmosphereUniform` 兼容）。
  - **禁止改动**：OEGPACK / cooker、VG / VSM / NativeSurface 外部 ABI；不越界改 W2-R 雾或 W3-R 云着色器；不实现人工 22° 冰晶晕或彩虹。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `.local/porting-refs/{sebh-atmosphere, wicked-engine}/` 参考源码就位 | 准备工作 | **已就绪** | 已核对 commit SHA 与 MIT 许可 |
| 返工前视觉基线留档（`.local/validation/dynamic-sky-weather/baseline-before-rework/`） | 准备工作 | **已就绪** | 4 张 1080p PNG + `baseline-report.json` 已落盘 |
| `W1-R` 卡面获用户批准开工 | 用户评审 | **已批准并闭合** | 已完成全量 `W1-R` 实施、真 GPU 验收与 1080p 对比图复检 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型与点名合同测试 | `tsc --noEmit -p engine`、`npm --prefix engine run build:test` 0 错；点名跑 `atmosphere-lut.test.mjs`、`physical-environment.test.mjs`、`physical-sky-cache.test.mjs` 全部通过；确认 `atmosphere_cloud_segment` 等废弃函数已彻底删除 | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `atmosphere-hillaire` 真 GPU Oracle（升级版） | ① `Transmittance` ≤ 1.0%、`SkyView` ≤ 2.5%（4 工况 × 5 方向 vs 双精度 CPU 参考）；② **`AerialPerspective` 近景 `50 m / 150 m / 300 m / 500 m / 2 km` 严格单调且与 CPU 积分误差 ≤ 3%**（证明 `0–500 m` 切片修复）；③ **物理月光天空 4 仰角（含地平线附近地影）vs 双精度 CPU 参考误差 ≤ 5%**、太阳 $+5^\circ \to -15^\circ$ 连续无跳变；④ **真 GPU Timestamp**：稳态 ≤ **0.08 ms**、动态太阳 ≤ **0.35 ms**、显存仍 ≤ **0.75 MiB**；0 NaN/Inf | `node tools/gpu-oracle.mjs atmosphere-hillaire --json` + `.local/validation/dynamic-sky-weather/w1-r/` | ≈ 2 min |
| 3 | 跨模块回归 GPU Oracles | 串行跑 `environment-optical`、`sky-radiometry`、`physical-sky-motion`、`environment-m1-renderer`、`multi-view` 全部 PASSED 且 0 WebGPU 错误 | `node tools/gpu-oracle.mjs <name> --json` | ≈ 3 min |
| 4 | 前后视觉对比验收（Headless Chrome 1920×1080） | 采集 `sky-atmosphere` 与 `sky-weather-showcase`（清晨/正午/月夜）截图，与 `baseline-before-rework/` 并排核验：正午天色自然清亮、月夜可见物理月晕/立体月相/无裁切闪烁繁星、0 GPU/控制台错误 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w1-r/` | ≈ 2 min |

- **退出**：验收 1–4 全部达标并经视觉复检确认；更新 `docs/porting/renderer.md`、本页状态与日志后提交（1–2 个中文提交），停在 `W1-R` 出口请用户复检并确认进入 `W2-R`。
- **停问条件**：需改 176 B `PhysicalAtmosphereUniform` 外部 ABI 或消费者绑定槽位；物理月光多步积分在默认档超出 0.08 ms 稳态预算且穷尽 3 种近无损优化仍不达标。

---

### W2-R：三段统一雾与太阳光束忠实移植（Godot 4 + WickedEngine）

- **目标**：彻底替换初版 W2 的手写极简 Froxel/高度雾/光束着色器，忠实移植 **Godot 4 `volumetric_fog_process.glsl`**（时域重投影失配关抖动、cluster 光源剔除、稳定过滤与 NaN 防护）、**WickedEngine `fogHF.hlsli`**（完整双层高度雾 + 修复画面四角 A3 双倍计雾）与 **WickedEngine `lightShaftsCS.hlsl`**（接入云透射形成真云隙光柱 + 深度双边上采样），在 1080p 下同时达成清晰立体的近景丁达尔光柱、丝滑无接缝的远景大气雾以及严格预算内的真实 GPU 耗时。
- **固定 MIT 上游来源与逐函数 1:1 映射表**（参考源码位于 `.local/porting-refs/{godot-fog, wicked-engine}/`）：

| 上游仓库 / Commit / License | 上游文件与核心函数 | 本地目标文件与函数 | 必须忠实保留的语义与修复点 |
| --- | --- | --- | --- |
| `godotengine/godot`<br>`40be60ed71f431c4907e4e3f82607fd2d62f4387` · MIT | `volumetric_fog_process.glsl::{get_depth_at_pos, hash3f, cluster_get_item_range, cluster_get_range_clip_mask, main}`、`volumetric_fog.glsl::main` | `engine/src/shaders/atmosphere/volumetric_fog.ts`、`engine/src/render/environment/FogView.ts` | ① **时域重投影防闪烁/防鬼影**：完整移植 Godot 在重投影越界或历史无效时**主动关闭采样抖动**（`reproject` 失效 → `jitter = 0`）、深度感知历史权重自适应与 `NaN/Inf` 清洗 + 可选轻量 3D 空间去噪，替换 `sin(dot)*43758` 白噪声为 Halton/STBN 低差异序列；② **剔除 64 光源暴力循环**：移植 Godot `cluster_get_item_range` 思路，对接 EEngine 现有 `LocalLightWorkGenerator` / Tile-Cluster 光源列表，按 froxel 所属分块只遍历相交的局部点/聚光源；③ 保留并精确衔接 SIGGRAPH 2023 HG-Draine 相函数、VSM 阴影光柱、W3 BSM 云隙阴影、`GlobalWindField` 3D 晨雾与 W6 `lightning_flash` 槽 |
| `turanszkij/WickedEngine`<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · MIT | `fogHF.hlsli::{GetFogAmount, GetFog}` | `engine/src/shaders/atmosphere/height_fog.ts` | ① 完整移植 `startDistance`、`maxOpacity`、方向光太阳 `inscatterColor`/`inscatterExponent`（HG-Draine 物理统一）及双层闭式指数高度雾 + BSM 远景云影衰减；② **根治 Anchor A3 画面四角双倍计雾**：将 Froxel 截断距离与远景解析高度雾、`AerialPerspective` 起点统一到**同一射线几何度量**（线性 view-Z `z_view = froxelMaxDistance` 换算为射线距离 `t_start = froxelMaxDistance / max(cos_view, 1e-4)`），彻底消除广角四角 `[300, 300/cos_view]` 重复积分 |
| `turanszkij/WickedEngine`<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · MIT | `lightShaftsCS.hlsl::main` | `engine/src/shaders/atmosphere/light_shafts.ts`、`engine/src/render/environment/LightShaftsPass.ts` | ① **接入云透射遮罩**：遮罩提取不再只读 `scene_depth`，同步绑定云层透射率（与太阳可见度），让清晨穿云阳光真正拉出自然云隙光柱；② 移植 WickedEngine 的屏幕空间径向衰减采样 + **深度感知双边上采样** + 背光/离屏平滑淡出；绝不合成 22° 人工日晕或彩虹 |

- **范围**：
  - **可改**：`engine/src/shaders/atmosphere/{volumetric_fog, height_fog, light_shafts}.ts`、`engine/src/shaders/fog.ts`、`engine/src/render/environment/{FogView, LightShaftsPass, PhysicalEnvironmentRuntime}.ts`、`engine/src/render/passes/EnvironmentResolvePass.ts`（接入双边光束合成与统一 `t_start`）、`engine/src/shaders/native/native_transparency.ts`、`engine/src/shaders/sssr/sssr_intersect.ts`、`engine/src/scene/Scene.ts`（补齐 `startDistance`/`maxOpacity`/`inscatterExponent` 等 `SceneVolumetrics` 字段）、`engine/src/render/assets/fog/`（补齐 Godot + WickedEngine 随包许可与 `source.json`）、`engine/tests/contract/fog-w2.test.mjs`、`engine/tests/oracle/{volumetric-fog-w2-gpu, fog-m4-gpu}.mjs`、`docs/porting/renderer.md`（卡出口登记）。
  - **只读复用**：`GlobalWindField`、`AtmosphereLutResources`、`AtmosphereView`、`LocalLightWorkGenerator` 现有光源分块数据、`VsmReceiverDemandPass`。
  - **禁止改动**：不恢复 `WeatherEndpoints`/`CloudDemand`；不越界重构 W3-R 体积云主着色器（仅消费其已有输出/透射绑定接口）；不改 OEGPACK/cooker 与 `NativeSurface` 核心材质 ABI。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `W1-R` 已通过全量验收并合并 | 前序卡 | **已就绪** | `W1-R` 已通过全部真 GPU 与视觉门禁 |
| `.local/porting-refs/{godot-fog, wicked-engine}/` 参考源码就位 | 准备工作 | **已就绪** | 已核对 commit SHA 与 MIT 许可 |
| Sponza 已 cook 资产就位（用于室内廊柱丁达尔光柱实景验证） | 场景前置 | **已就绪** | 已在 `.local/assets/sponza` 挂接主仓库已 cook 资产并完成 `view-settled` + `vsmValid: true` 1080p 对比验证 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型、规范与点名合同测试 | `tsc --noEmit -p engine`、`npm --prefix engine run build:test` 0 错；改动文件 `style-guard` 0 告警；点名跑 `fog-w2.test.mjs`、`fog-m4.test.mjs`、`atmosphere-lut.test.mjs`、`transparency-m2.test.mjs` 全绿 | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `volumetric-fog-w2` 真 GPU Oracle（反缩水升级版） | ① 均匀介质 Froxel vs 解析 Beer-Lambert 误差 **< 2%**；② **画面中心 + 4 个广角边角（FOV 边缘）** `300 m` 交界连续性误差 **< 0.5%** 且零双倍计雾（验证 A3 修复）；③ 相机快速平移/旋转 8 帧：重投影失配区自动关抖动、0 NaN、无剧烈闪烁/鬼影；④ 64 局部光源下 Cluster 剔除实测耗时明显优于暴力遍历且照明准确；⑤ VSM 廊柱光柱 + 云透射 `LightShafts` 正/负对照均明显可见且关闭严格 **0 Pass / 0 B**；⑥ **真 GPU Timestamp**：`FogView` Balanced `160×90×64` ≤ **1.0 ms**、`LightShafts` `1/4` Res ≤ **0.25 ms** | `node tools/gpu-oracle.mjs volumetric-fog-w2 --json` + `.local/validation/dynamic-sky-weather/w2-r/` | ≈ 3 min |
| 3 | 串行集成回归 GPU Oracles | `fog-m4-renderer`、`atmosphere-hillaire`、`environment-m1-renderer`、`multi-view`、`gi-surface-cache` 全部 PASSED 且 0 WebGPU 错误 | `node tools/gpu-oracle.mjs <name> --json` | ≈ 3 min |
| 4 | 双场景实景对比验收（Headless Chrome 1920×1080） | `sky-weather-showcase`（清晨光束 + 晴空远雾，与 `baseline-before-rework/` 同机位对比）+ `sponza`（清晨侧光入廊丁达尔光柱）均 0 错、0 `deviceLost`，目视确认光柱立体清晰、画面四角无接缝突变 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w2-r/` | ≈ 3 min |

- **退出**：验收 1–4 全部达标并经视觉复检确认；更新 `docs/porting/renderer.md`（登记 Godot 4 与 WickedEngine 雾/光束源码）、本页状态与日志后提交（1–3 个中文提交），停在 `W2-R` 出口请用户复检并确认进入 `W3-R`。
- **停问条件**：Cluster 光源剔除对接 `LocalLightWorkGenerator` 需改动现有光照外部缓冲布局；或在默认档（`160×90×64`）穷尽 3 种近无损优化后仍超 1.0 ms。

---

### W3-R：体积云忠实移植与重写（WickedEngine 11 Shader + sebh Noise + Takram Resolve）

- **目标**：彻底重写初版 W3 的手写极简体积云管线，忠实移植 **WickedEngine 完整体积云管线**（4 张程序化噪声烘焙 + 双层密度/砧状/Curl 雕刻 + 4 阶能量守恒多散射 + 地表反光 + 2-Cascade 3 通道 BSM + 重投影 + 高斯深度双边上采样）、**`sebh/TileableVolumeNoise`** 3D 可平铺噪声算法以及 **Takram `cloudsResolve`**（Catmull-Rom 历史采样 + 3×3 方差裁剪 + `getClosestFragment`），引入 HZB 深度早退、修复质量分档显存 bug、补齐真 GPU Timestamp 评测，并把 `sky-weather-showcase` 校准为真正达到 AAA 观感的白昼蓬松积云、清晨金色云隙光与月夜流云繁星场景。
- **固定 MIT 上游来源与逐函数 1:1 映射表**（参考源码位于 `.local/porting-refs/{wicked-engine, sebh-noise, takram-clouds}/`）：

| 上游仓库 / Commit / License | 上游文件与核心函数 | 本地目标文件与函数 | 必须忠实保留的语义与修复点 |
| --- | --- | --- | --- |
| `turanszkij/WickedEngine` (`accaa68f`, MIT) + `sebh/TileableVolumeNoise` (`1f879a26b89aaa4b5a7f112f14ec149d08057661`, MIT) | `volumetricCloudsHF.hlsli::{Perlin, GetPerlin_7_Octaves, GetWorley_3_Octaves, DilatePerlinWorley, CurlNoise}`、`volumetricCloud_{shapenoiseCS, detailnoiseCS, curlnoiseCS, weathermapCS}.hlsl`、`TileableVolumeNoise.cpp::{PerlinNoise, WorleyNoise}` | `engine/src/shaders/atmosphere/cloud_noise.ts`、`engine/src/render/environment/CloudResources.ts` | ① `128³ RGBA8` ShapeNoise：**忠实移植 7-octave Perlin-Worley (`DilatePerlinWorley`) + 3 档多倍频 Worley + 完整 3D Mip 链**，彻底删除截断半数动态范围的 `remap(pw, 0.50, 0.96)`；② `32³ RGBA8` DetailNoise：忠实 3 频段 Worley FBM 细节侵蚀 + 3D Mip；③ `128² RGBA8` CurlNoise：忠实 3D 旋度偏移；④ `512² RGBA8` WeatherMap：忠实 WickedEngine 多尺度天气图（覆盖/类型/密度 + 第二层高空卷云/高层云分布），保留外部天气贴图覆盖接口 |
| `turanszkij/WickedEngine`<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · MIT | `volumetricCloudsHF.hlsli::{LayerParameters, SampleWeather, SampleHeightGradient, SampleAnvilDeformation, SampleCloudDensity, SampleAlbedo, SampleExtinction}`、`volumetricCloud_renderCS.hlsl::{ParticipatingMedia, ParticipatingMediaPhase, VolumetricShadow, VolumetricGroundContribution, SampleAmbientLight, VolumetricCloudLighting, RenderClouds}` | `engine/src/shaders/clouds.ts`、`engine/src/render/environment/CloudView.ts` | ① **双层云架构**：Layer 1（积云/层积云/积雨云，完整高度梯度、砧状外扩、Curl 切变、细节侵蚀）+ Layer 2（高空卷云/高层云，真实参与大气透射与逆光散射）；② **4 阶能量守恒多散射（`MS_COUNT = 4`）**：严格按逐阶衰减消光/散射/相函数偏心率（主阶接 SIGGRAPH 2023 HG-Draine），**彻底删除非守恒 `silver_boost` 及 `sky_irr * 2.8` / `top_sky * 1.45` 暴力提亮环境光**，根治暗灰塑料云块；③ 忠实移植 `VolumetricGroundContribution`（地表反射经底部云光学深度衰减）、`SampleAmbientLight`（物理 `SkyIrradiance` 高度渐变）与 `VolumetricShadow`（多步短光步进 + 长步进 + **BSM 宏阴影查询**）；④ **接入屏幕 HZB 金字塔深度早退**（彻底删除 `CloudView.ts` 对全分辨率 `scene_depth` 的嵌套暴力循环）；⑤ 重写真正轻量的 `CLOUD_IBL_WGSL`（粗步进、免细节侵蚀与多散射轻量近似，不再套壳调满载 `cloud_march_ray`）；⑥ 保留 W1 同刻度月夜光照与 W6 云内闪槽位 |
| `turanszkij/WickedEngine`<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · MIT | `volumetricCloud_shadow_renderCS.hlsl::{VolumetricShadowMap, main}` | `engine/src/render/environment/CloudResources.ts`、`engine/src/shaders/clouds.ts` | 2-Cascade `2×256² rgba16float`（`1.00 MiB`）升级为 24–32 步 + 级联交替时域更新，**完整写入并实际消费全部 3 个 Beer 通道 `(frontDepth, meanExtinction, transmittance)`**（直连 `OpaqueDirectionalLight`、`NativeSurface`、`FogView` 云隙体积光、`LightShafts` 与云自身宏阴影） |
| `takram-design-engineering/three-geospatial` (`b012ad06d858fc035d88aacfd73f092f93c994e4`, MIT) + `turanszkij/WickedEngine` (`accaa68f`, MIT) | `cloudsResolve.frag::{getClosestFragment, temporalUpscale, temporalAntialiasing}`、`varianceClipping.glsl::{clipAABB, varianceClipping}`、`catmullRomSampling.glsl::textureCatmullRom`、`volumetricCloud_reprojectCS.hlsl`、`volumetricCloud_upsamplePS.hlsl::{Gaussian, main}` | `engine/src/render/environment/{CloudTemporal, CloudView}.ts`、`engine/src/render/passes/EnvironmentResolvePass.ts` | ① **根治棋盘糊边与鬼影**：历史采样改用 **5-tap Catmull-Rom 双三次采样**（停止 `linear_sampler` 逐帧模糊累积），结合 **3×3 邻域均值/方差裁剪（`clipAABB`）**、`getClosestFragment` 深度防串扰与独立云深度缓冲（`frontDepth`/`weightedMeanDepth`）驱动去遮挡判定与 `AerialPerspective`；② **修复分档显存 bug 并落实三档显式规格**：`performance`（`1/4 Res 2×2`）、`balanced`（默认 `1/2 Res 2×2`）、`quality`（`1/2 Res full-rate`），关闭严格 **0 Pass / 0 B**；③ 在 `EnvironmentResolvePass` 移植 WickedEngine 高斯深度加权双边上采样，消除山峰/建筑边缘云晕渗色 |
| 实景展示校准 | — | `examples/modules/sky-weather-showcase/{presets, scene, main}.ts` | 校准白昼/清晨/月夜物理曝光（与 W1-R 天空刻度一致）、为水面补充微浪程序法线与合理粗糙度（根治糊镜面反光）、优化建筑凉亭/山峰/云隙光构图，使其成为高质量长期视觉验收基准 |

- **范围**：
  - **可改**：`engine/src/shaders/atmosphere/cloud_noise.ts`、`engine/src/shaders/clouds.ts`、`engine/src/render/environment/{CloudResources, CloudTemporal, CloudView, PhysicalWeather}.ts`、`engine/src/render/passes/EnvironmentResolvePass.ts`、`engine/src/render/environment/{FogView, LightShaftsPass, PhysicalSkyIblResources}.ts`（消费完整 3 通道 BSM 与云透射）、`engine/src/shaders/{opaque_directional_light, physical_sky_ibl}.ts`、`engine/src/shaders/native/native_surface_lighting.ts`（消费完整 3 通道 BSM）、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/render/assets/clouds/`（新建仅存放随包 `LICENSE*` + `source.json` 文本清单，**绝不恢复二进制资产**）、`examples/modules/sky-weather-showcase/*`、`engine/tests/contract/weather-m3.test.mjs`、`engine/tests/oracle/{volumetric-clouds-w3-gpu, weather-m3-gpu}.mjs`、`docs/porting/renderer.md`（卡出口登记）。
  - **只读复用**：`GlobalWindField`、`AtmosphereLutResources`、`AtmosphereView`、现有 HZB 金字塔产物、`FrameGraph`。
  - **禁止改动**：不恢复旧 Takram 二进制云资产、`WeatherEndpoints`、`CloudDemand` 或 prefix/table/queue/indirect 缓冲；不改 OEGPACK/cooker 与 `NativeSurface` 材质 ABI；不提前实现 W4 `WeatherController` 状态机或 W5/W6/W7。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `W1-R` 与 `W2-R` 均已通过全量验收并合并 | 前序卡 | **已就绪** | `W1-R`（`8e04347b`）与 `W2-R`（`2e60520c`）均已闭合 |
| `.local/porting-refs/{wicked-engine, sebh-noise, takram-clouds}/` 参考源码就位 | 准备工作 | **已就绪** | 全部 MIT 源码已下载核对并落盘随包许可清单 |
| Sponza 已 cook 资产就位 | 场景前置 | **已就绪** | 已完成 `view-settled` + `vsmValid: true` 双机位 1080p 天际线云遮挡验证 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型、规范与点名合同测试 | `tsc --noEmit -p engine`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather` 0 错；改动文件 `style-guard` 0 告警；点名跑 `weather-m3.test.mjs`、`atmosphere-lut.test.mjs`、`fog-w2.test.mjs`、`fog-m4.test.mjs` 全绿 | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `volumetric-clouds-w3` 真 GPU Oracle（反缩水重构版） | ① **真 WebGPU `GPUQuerySet("timestamp")` 分 Pass 实测**（Bake / BSM / Raymarch / Reproject / Upsample）：1080p 下 `balanced`（`1/2 Res 2×2`）云总耗时 ≤ **1.8 ms**、`performance`（`1/4 Res 2×2`）≤ **1.0 ms**、`quality`（`1/2 Res full-rate`）≤ **3.2 ms**；② **三档显存严格区分**（彻底修复 `balanced == quality == 37.08 MiB` bug）且关闭严格 **0 Pass / 0 B**；③ **物理与反缩水硬门**：4 阶多散射能量守恒（反照率 ≤ 1，无非守恒 `silver_boost`/环境光暴力乘系数）、白昼积云向阳面明亮洁白与背光面自然灰度层次、2-Cascade 3 通道 BSM 实测云隙体积光对比与云间宏阴影有效、HZB 遮挡区早退加速可测、相机快速旋转 12 帧下 Catmull-Rom + 3×3 方差裁剪无明显拖尾鬼影与棋盘伪影、W6 云内闪槽有效、0 NaN/Inf | `node tools/gpu-oracle.mjs volumetric-clouds-w3 --json` + `.local/validation/dynamic-sky-weather/w3-r/` | ≈ 4 min |
| 3 | 串行集成回归 GPU Oracles | `volumetric-fog-w2`、`atmosphere-hillaire`、`environment-m1-renderer`、`weather-m3-renderer`、`multi-view` 全部 PASSED 且 0 WebGPU 错误 | `node tools/gpu-oracle.mjs <name> --json` | ≈ 4 min |
| 4 | 双场景前后对比验收（Headless Chrome 1920×1080） | `sky-weather-showcase`（4 镜头与 `baseline-before-rework/` 同机位并排对比 + A5 全关 `0.00 MiB`）+ `sponza`（庭院上空立体积云、建筑屋檐锐利防渗色遮挡与地面流动云影）；0 控制台/GPU 错误、0 `deviceLost`，目视复检必须彻底消除塑料灰云、棋盘噪点、死黑云块与缺失光柱 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w3-r/` | ≈ 4 min |

- **退出**：验收 1–4 全部达标并经用户肉眼复检前后对比图；更新 `docs/porting/renderer.md`（登记 WickedEngine 云、sebh TileableVolumeNoise 与 Takram Resolve 源码与许可）、`docs/performance/clouds.md`、本页状态与日志后提交（1–3 个中文提交），停在 `W3-R` 出口等待用户授权进入 `W4`。
- **停问条件**：默认档 `balanced`（`1/2 Res 2×2`）在穷尽 A9 第三层近无损优化（空跳、HZB 早退、光步进免细节、BSM 交错更新、f16 审计）后，真 GPU Timestamp 仍超过 1.8 ms（需与用户拍板调整默认档至 `1/4 Res 2×2` 或放宽预算）；或同一视觉/时域缺陷尝试 3 种方案仍不达标。

---

### W4：统一天气状态机（`Scene.weather`）、旧旋钮清理与 Phase 1 全天自动曝光收口

- **目标**：交付由 `Scene.weather` 直接持有的统一天气状态机 `WeatherController`（0–24h 解析天文星历、11 套物理预设与无缝过渡、湿润/积雪物理惯性演进、8 项高层核心控制 + 底层物理覆盖，严守 A1 增量更新门控），按 A6 彻底删除 `PhysicalWeatherInput` 遗留的 14 项旧 Takram 旋钮并原子迁移全仓调用方，并以 `GpuRadiometryPass` 4 点补偿曲线校准全天 24 小时真实自动曝光，在 `sky-weather-showcase` 与 `sponza` 上完成整个 Phase 1 的 1080p 观感与真 GPU Timestamp 总收口（详细架构见 [设计 §4B](../design/eengine-dynamic-sky-weather-2026-12.md#4b-模块-w4-端到端闭环详细设计下一可开工模块)）。
- **范围**：
  - **可改（新增 / 重构）**：
    - 引擎核心：新建 `engine/src/render/environment/{WeatherPresets, WeatherController}.ts`；更新 `engine/src/scene/Scene.ts`（持有 `readonly weather: WeatherController`，默认惰性未激活不干预既有场景）、`engine/src/render/environment/{PhysicalWeather, CloudView}.ts`（删除 `CloudLayerInput` / `CloudLayerNoise` / `layers` / `prefixBudgetBytes` / `silverLiningBoost` / `cloudUpsample` / `cloudUpsampleMode` / `shapeStretch` / `warpAmount` / `warpScale` / `marchStepScale` / `marchLightScale` / `skyOcclusion` / `noiseFilter` / `cloudSharpness` / `historySamples`）、`engine/src/index.ts`（导出 `WeatherController`、`WEATHER_PRESETS`、`WEATHER_AUTO_EXPOSURE_SETTINGS`、`WeatherStateSnapshot` 等并移除旧 `CloudLayerInput`）。
    - 全仓旧旋钮调用方原子迁移：`examples/modules/sky-weather-showcase/*`（切为完全由 `scene.weather` + 真实 `GpuRadiometryPass` 自动曝光驱动，保留手动/自动曝光切换与 A5 `0 B` 按钮）、`examples/modules/weather/{main, presets}.ts`、`examples/modules/sea-island/{main, presets}.ts`、`validation/cases/transparency-environment/{main, combined-scene}.ts`。
    - 测试与验证：新建 `engine/tests/contract/weather-controller-w4.test.mjs` 与 `engine/tests/oracle/weather-cycle-w4-gpu.mjs`（登记到 `tools/gpu-oracle/registry.mjs`）；更新 `engine/tests/contract/weather-m3.test.mjs`、`engine/tests/oracle/{weather-m3-renderer-gpu, weather-m3-gpu, weather-diagnostics-gpu}.mjs`；卡出口更新本页状态、日志与 [docs/performance/clouds.md](../../performance/clouds.md)（补充 Phase 1 联合 1080p 实测汇总）。
  - **只读复用**：W1-R `AtmosphereLutResources`/`AtmosphereView`、W2-R `GlobalWindField`/`FogView`/`LightShaftsPass`、W3-R `CloudResources`/`CloudView`/`EnvironmentResolvePass`、现役 `GpuRadiometryPass` & `ExposureSettings`（**不修改自动曝光核心 shader 与 176 B / 304 B / 288 B 外部 GPU ABI**）。
  - **禁止改动**：不改动 W1-R / W2-R / W3-R 既已验收通过的核心着色器算法与 GPU 布局；不提前实现 W5（降水粒子/遮挡图）、W6（闪电电弧/`exposureHold`）或 W7（地表潮湿/积雪 shader）；不修改 OEGPACK/cooker 与 `NativeSurface` ABI。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `W1-R`、`W2-R`、`W3-R` 均已闭合验收并推送 | 前序卡 | **已就绪** | `8e04347b` / `2e60520c` / `fa23aa98` 均已推送且全绿 |
| `W4` 关键设计决策拍板（`Scene` 持有、清理旧旋钮、自动曝光） | 用户评审 | **已就绪** | 用户已明确确认三项核心决策 |
| `W4` 详细设计与本执行卡获用户批准开工 | 用户评审 | **已批准并闭合** | 已完成全量 W4 实施、8/8 真 GPU Oracle 与 1080p 双场景自动曝光目视验收 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型、规范、文档与点名合同测试 | `node tools/test-build.mjs`、引擎 `tsc --noEmit`、`examples` 全部受影响示例类型检查（`typecheck:sky-weather`、`typecheck:weather`、`typecheck:sea-island`、`typecheck:sponza`）均 0 错；新增/修改 `engine/src/` 文件 `style-guard` 0 告警；`node tools/check-docs.mjs` 0 错；点名运行 `weather-controller-w4.test.mjs`、`weather-m3.test.mjs`、`atmosphere-lut.test.mjs`、`fog-w2.test.mjs`、`fog-m4.test.mjs`、`physical-environment.test.mjs` 全部通过（验证星历连续性、11 套预设、过渡单调性、稳态 `0` 次 `opticalRevision` 递增、惯性演进与旧 14 项字段彻底删除） | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `weather-cycle-w4` Phase 1 全链与 24h 自动曝光真 GPU Oracle | ① **Phase 1 联合真 `GPUQuerySet("timestamp")`**：1080p `balanced` 默认档全链（`Atmosphere + FogView + LightShafts + CloudView + BSM`）总 GPU 耗时 **≤ 3.0 ms**；② **24h 真实 `GpuRadiometryPass` 自动曝光闭环**：清晨（`06:20`）/ 正午（`13:00`）/ 黄昏（`18:20`）/ 月夜（`23:30`）4 时段适应曝光严格单调上升（夜 > 昏 > 昼）、0 NaN/Inf、白昼云体无大面积剪裁过曝、月夜场景保底有层次不死黑；③ **A1 稳态零重建验证**：稳态帧 `update(dt)` 触发 `0` 次 World LUT 重建；④ **A5 一键全关验证**：`disableWeatherEffects()` 严格回收至 `0 B` | `node tools/gpu-oracle.mjs weather-cycle-w4 --json` + `.local/validation/dynamic-sky-weather/w4/` | ≈ 3 min |
| 3 | 串行集成回归 GPU Oracles | 串行跑 `volumetric-clouds-w3`、`volumetric-fog-w2`、`atmosphere-hillaire`、`weather-m3-renderer`、`environment-m1-renderer`、`sky-radiometry`、`multi-view` 全部 PASSED 且 0 WebGPU 错误 | `node tools/gpu-oracle.mjs <name> --json` | ≈ 4 min |
| 4 | 双场景 1080p 真实自动曝光视觉验收（Headless Chrome） | ① `sky-weather-showcase`（100% 由 `scene.weather` + 真实自动曝光驱动）：采集 `morningMist`（`06:20`）、`fairCumulus`（`13:00`）、`overcast`（`14:30`）、`goldenDusk`（`18:20`）、`moonlitNight`（`23:30`）5 态 1080p 截图 + A5 全关 `0 B`；② `sponza`（由 `scene.weather` + 自动曝光驱动清晨光柱与正午积云，`view-settled` + `vsmValid: true`）；0 控制台/GPU 错误、0 `deviceLost`，目视复检全天自动曝光自然均衡、无白昼过曝与月夜拉灰 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w4/` | ≈ 4 min |

- **退出**：验收 1–4 全部达标并经目视复检；更新 [docs/performance/clouds.md](../../performance/clouds.md)、本页状态与日志后提交（1–2 个中文提交），**停在 `W4` 出口**，与用户共同复盘 Phase 1 成果并联合讨论 Phase 2/3（`W5`–`W7`）的详细设计与实施合并/分拆边界。
- **停问条件**：清理旧 `PhysicalWeatherInput` 字段意外波及未列出的生产消费者或需要改动外部 GPU ABI；或现役 `GpuRadiometryPass` 在不修改核心 shader 的前提下无法用 4 点 `compensationCurve` 同时兼顾白昼云层高光与月夜暗部层次。

---

### W5：防室内遮挡图与 Post-FSR3 全分辨率 GPU 环绕降水

- **目标**：落地与 W7 共享的相机跟随俯视正交深度图 **`PrecipitationOcclusionMap`**（`512×512 depth32float`，复用 `ViewGeometryExecution` 同时覆盖普通网格与流式 VG、不依赖 GI、增量更新稳态 0 开销），并在 **Post-FSR3 / Post-TAA `1.0x` 原生输出分辨率**（`BloomPass` 之前）构建 GPU 环绕雨丝/飘雪粒子池（32k–64k）、地面溅射水花与远景 2 层雨幕/雪帘及云底雨幡联动；严守 A5（降水=0 且干地无雪时 `0 Pass / 0 B`）。详细设计见 [设计 §4C](../design/eengine-dynamic-sky-weather-2026-12.md#4c-phase-23-联合端到端详细设计w5防室内遮挡与-post-fsr3-降水w7地表潮湿涟漪与积雪)。
- **范围**：
  - **可改（新增 / 接线）**：
    - 引擎核心：新建 `engine/src/render/environment/{PrecipitationOcclusionPass, PrecipitationPass}.ts` 与 `engine/src/shaders/atmosphere/precipitation.ts`（含共享 `64 B SurfaceWeatherUniform` 打包器与遮挡重构 WGSL 供 W7 直接复用）；
    - 管线接线：`engine/src/render/ViewRenderState.ts`（View 级按需持有 `precipitationOcclusion` & `precipitation`）、`engine/src/render/program/{FrameProgram, FrameProgramLowering}.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/render/passes/fsr3/Fsr3RcasPass.ts`（输出纹理补充 `GPUTextureUsage.RENDER_ATTACHMENT` 实现零拷贝 in-place 绘制）、`engine/src/shaders/clouds.ts`（降水强度 > 0 时柔和强化云底雨幡消光）；
    - 示例与验证：`examples/modules/sky-weather-showcase/{panel, main}.ts`（开放 `lightRain` / `storm` / `snowfall` / `blizzard` 预设与降水档位/强度调试控件）；新建 `engine/tests/contract/precipitation-w5.test.mjs` 与 `engine/tests/oracle/precipitation-w5-gpu.mjs`（登记 `tools/gpu-oracle/registry.mjs`）。
  - **只读复用**：`ViewGeometryExecution`（`kind: "orthographic"`）、`GlobalWindField`、`WeatherController`、`EnvironmentResolvePass`、`NativeTaaRuntime`、`Fsr3UpscalerRuntime`、`BloomPass`。
  - **禁止改动**：不改动 `NativeSurface` PSO 布局（留给 W7 原子落地）；不改动 `GpuRadiometryPass`（留给 W6）；不改动 OEGPACK / cooker。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| Phase 1（`W1-R`–`W4`）全部闭合 | 前序卡 | **已就绪** | 全部真 GPU Oracle 与双场景视觉复检通过 |
| W5 + W7 联合设计与本执行卡获用户批准开工 | 用户评审 | **待授权** | 架构方案已获用户认可，待用户下达 W5 开工指令 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 构建、类型、规范与点名合同测试 | `node tools/test-build.mjs`、引擎与 `sky-weather` `tsc --noEmit` 0 错；改动文件 `style-guard` 0 告警；`check-docs` 0 错；点名运行 `precipitation-w5.test.mjs`、`weather-controller-w4.test.mjs`、`frame-program.test.mjs` 全绿 | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `precipitation-w5` 真 GPU Oracle | ① **防室内遮挡硬门**：顶视 `512²` 深度图同时遮挡普通 `Mesh` 屋顶与 VG 几何，屋顶下方粒子绘制存活率 = **0%**、室外粒子正常可见；② **相机高速平移连续性**：连续移动 100 m 粒子环绕不断档、0 NaN/Inf；③ **Post-FSR3 `0.7x` 全分辨率锐利无拖尾**：与 `result.frame.depth` 软遮挡无穿透；④ **真 `GPUQuerySet("timestamp")`**：稳态遮挡图 **`0.00 ms`**、增量重绘 **≤ 0.25 ms**、`balanced` 32k 粒子模拟+渲染 **≤ 0.55 ms**；⑤ **A5 零开销**：关闭降水且无湿雪时严格 **0 Pass / 0 B** | `node tools/gpu-oracle.mjs precipitation-w5 --json` + `.local/validation/dynamic-sky-weather/w5/` | ≈ 3 min |
| 3 | 串行回归 GPU Oracles | `weather-cycle-w4`、`volumetric-clouds-w3`、`volumetric-fog-w2`、`m1-native-taa-post-sky`、`multi-view`（验证双 View 遮挡图与粒子池严格隔离）全部 PASS | `node tools/gpu-oracle.mjs <name> --json` | ≈ 4 min |
| 4 | 双场景 1080p 视觉验收（Headless Chrome） | ① `sky-weather-showcase`（`0.7x` FSR3）：`lightRain` / `storm`（凉亭外清晰雨丝+远景雨幕、凉亭屋顶下严格零雨滴）+ `snowfall` / `blizzard`（旋风飘雪与雪帘）+ 关闭恢复 `0 B`；② `sponza`：庭院大雨而拱廊室内零雨滴；0 GPU/控制台错 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w5/` | ≈ 3 min |

- **退出**：验收 1–4 全部达标并经目视复检；更新本页状态与日志后提交（1–3 个中文提交），停在 `W5` 出口待用户复检确认后进入 `W7`。
- **停问条件**：`ViewGeometryExecution` 顶视正交复用需破坏现有主视角/VSM 几何 ABI；或 `balanced` 32k 粒子在穷尽 3 种优化后仍超 `0.55 ms`。

---

### W7：地表物理天气响应（零 PSO 膨胀潮湿积水涟漪与坡度积雪）

- **目标**：在不新增任何 `NativeSurface` PSO 变体与不增加任何 G-Buffer 的硬约束（Anchor A8）下，直接消费 W5 的 `PrecipitationOcclusionMap` 与 W4 的 `WeatherSurfaceState`，在 `NativeSurface` 固定 Group 1 `@binding(23/24)` 中动态融合 **Lagarde 物理潮湿压暗与粗糙度降低（自动联动 SSSR 实时倒影）**、**水平面积水与纯程序化雨滴涟漪** 以及 **朝上坡度积雪与抗锯齿冰晶微闪点**，并支持实例/材质级天气屏蔽标志。详细设计见 [设计 §4C](../design/eengine-dynamic-sky-weather-2026-12.md#4c-phase-23-联合端到端详细设计w5防室内遮挡与-post-fsr3-降水w7地表潮湿涟漪与积雪)。
- **范围**：
  - **可改**：`engine/src/shaders/native/{native_surface, native_surface_weather}.ts`（新增 `native_apply_surface_weather` 纯程序化模块，固定接入 Group 1 `@binding(23)` `SurfaceWeatherUniform` 64 B + `@binding(24)` `precipitation_occlusion`）、`engine/src/render/surface/NativeSurface.ts`（干地绑共享 64 B 零缓冲 + `1×1` 空深度占位）、`engine/src/gpu/GpuInstanceAbi.ts` & `engine/src/materials/Material.ts`（预留 1 bit `weatherResponse` 屏蔽位）、`engine/src/render/program/FrameProgramLowering.ts` & `engine/src/render/pipeline/RendererCore.ts`、`examples/modules/sky-weather-showcase/{panel, main}.ts`（开放潮湿/积水/涟漪/积雪手工微调与惯性演进观测）；新建 `engine/tests/contract/surface-weather-w7.test.mjs` 与 `engine/tests/oracle/surface-weather-w7-gpu.mjs`（登记 `tools/gpu-oracle/registry.mjs`）。
  - **只读复用**：W5 `PrecipitationOcclusionMap` 与 `SurfaceWeatherUniform`、现役 `SSSR` 路由、W4 `WeatherController` 湿润/积雪惯性演进与雪地 `groundAlbedo` 反哺。
  - **禁止改动**：**严禁新增任何 `NativeSurface` 编译期 PSO 变体或额外 G-Buffer**；不改动 OEGPACK / cooker；不改 W6 闪电系统。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `W5`（`PrecipitationOcclusionMap` + `SurfaceWeatherUniform`）已闭合 | 前序卡 | **待 W5 闭合** | W5 验收通过后自动解锁 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 构建、类型、规范与点名合同测试 | `node tools/test-build.mjs`、引擎与 `sky-weather`/`sponza` `tsc --noEmit` 0 错；`style-guard` 0 告警；`check-docs` 0 错；点名运行 `surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`、`frame-program.test.mjs`（重点断言 **0 新增 PSO 变体** 与 64 B 布局对齐） | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `surface-weather-w7` 真 GPU Oracle | ① **潮湿与 SSSR 倒影联动**：湿润多孔表面漫反射压暗、粗糙度显著降低、SSSR 镜面反射能量显著高于干地基线；② **雨滴涟漪与远距抗锯齿**：水平水洼在降雨时法线随时间周期扰动、`> 30 m` 自动淡出无闪烁；③ **室内干燥与坡度积雪隔离**：`OcclusionMap` 遮挡下（屋顶内）严格零潮湿零积雪，室外朝上平面正常积雪、垂直墙面零积雪，屏蔽 bit 实例严格跳过；④ **真 `GPUQuerySet("timestamp")`**：干地早退增量 **≤ 0.03 ms**，潮湿涟漪/积雪开启增量 **≤ 0.15 ms** | `node tools/gpu-oracle.mjs surface-weather-w7 --json` + `.local/validation/dynamic-sky-weather/w7/` | ≈ 3 min |
| 3 | 串行回归 GPU Oracles | `precipitation-w5`、`weather-cycle-w4`、`m1-native-taa-post-sky`、`multi-view` 及 SSSR 相关回归 Oracle 全部 PASS | `node tools/gpu-oracle.mjs <name> --json` | ≈ 4 min |
| 4 | 双场景 1080p 视觉验收（Headless Chrome） | ① `sky-weather-showcase`：大雨湿滑广场 SSSR 倒影 + 雨滴涟漪 + 凉亭内干燥分界 + 暴雪广场积雪反哺冷白地平线；② `sponza`：庭院湿石板倒影 vs 拱廊干燥对比 + 屋顶积雪；0 GPU/控制台错 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w7/` | ≈ 3 min |

- **退出**：验收 1–4 全部达标并经目视复检；更新本页状态与日志后提交（1–3 个中文提交），停在 `W7` 出口待用户复检确认后进入 `W6`。
- **停问条件**：动态 uniform 分支导致干地增量 > `0.03 ms`、开启增量 > `0.15 ms`，或发现 Group 1 在某些低限设备超出 `maxSampledTexturesPerShaderStage`。

---

### W6：四位一体雷暴闪电与 `GpuRadiometryPass` 自动曝光保护

- **目标**：交付四位一体雷暴闪电系统——`LightningDirector`（确定性泊松调度、云内闪 + 云地闪双模式、`LightningEvent` 声速雷声延迟）、激活 W2/W3 已预留的云内闪与雾闪光槽（0 ABI 返工）、Post-FSR3 瞬态分叉云地电弧 Pass（静默期 `0 Pass / 0 B`），以及利用 `GpuRadiometryPass` 现有 `Settings.metering.z` 实现 **A7 自动曝光防拉黑保护**（脉冲期 + 250 ms 尾窗冻结向上适应，0 字节 ABI 增长）。详细设计见 [设计 §4D](../design/eengine-dynamic-sky-weather-2026-12.md#4d-phase-2-独立模块详细设计w6四位一体雷暴闪电与自动曝光保护)。
- **范围**：
  - **可改**：新建 `engine/src/render/environment/{LightningDirector, LightningBoltPass}.ts` 与 `engine/src/shaders/atmosphere/lightning_bolt.ts`；接入 `engine/src/render/environment/WeatherController.ts`（持有 `LightningDirector`、暴露 `onLightning` 事件与每帧闪电状态）、`engine/src/render/temporal/GpuRadiometryPass.ts`（复用 `metering.z` 实现 `exposureHold` 冻结向上适应）、`engine/src/render/program/{FrameProgram, FrameProgramLowering}.ts` & `engine/src/render/pipeline/RendererCore.ts`、`examples/modules/sky-weather-showcase/{panel, main}.ts`（增加“立即触发云内闪/云地闪”调试按钮与雷暴开关）；新建 `engine/tests/contract/lightning-w6.test.mjs` 与 `engine/tests/oracle/lightning-w6-gpu.mjs`（登记 `tools/gpu-oracle/registry.mjs`）。
  - **只读复用**：W3-R `CloudResources`/`clouds.ts` 预留闪电槽、W2-R `FogView`/`volumetric_fog.ts`/`height_fog.ts` 预留闪电槽、`BloomPass`、`PrecipitationPass` Post-FSR3 渲染锚点。
  - **禁止改动**：不改动云/雾外部 uniform 字节布局（直接复用既有槽位）；不扩大 `GpuRadiometryPass` 112 B `Settings` 字节数；不引入音频引擎依赖（只发射纯数据 `LightningEvent`）。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| Phase 1（`W1-R`–`W4`）已闭合（建议在 `W5`/`W7` 后落地以联动雨幕与湿滑倒影） | 前序卡 | **已就绪（架构正交）** | W2/W3 闪电槽已验通，随时可按序或提前开工 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 构建、类型、规范与点名合同测试 | `node tools/test-build.mjs`、引擎与 `sky-weather` `tsc --noEmit` 0 错；`style-guard` 0 告警；`check-docs` 0 错；点名运行 `lightning-w6.test.mjs`、`weather-controller-w4.test.mjs`、`frame-program.test.mjs` 全绿 | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `lightning-w6` 真 GPU Oracle | ① **四位一体联动**：云内闪提亮 `CloudView` 局部积雨云、雾闪光同步提亮 `FogView`/`height_fog`、云地分叉电弧可见且受前景深度软遮挡；② **A7 防黑屏对照硬门**：400 ms 高亮闪电下开启 `exposureHold` 后闪后 1–10 帧 `adaptedExposure` 跌幅 **< 2%**（对照组关闭时显著拉黑）；③ **真 `GPUQuerySet("timestamp")`**：电弧激活帧 **≤ 0.15 ms**；④ **静默期 A5**：无闪电时 `LightningBoltPass` 严格 **0 Pass / 0 B** | `node tools/gpu-oracle.mjs lightning-w6 --json` + `.local/validation/dynamic-sky-weather/w6/` | ≈ 3 min |
| 3 | 串行回归 GPU Oracles | `weather-cycle-w4`、`sky-radiometry`、`volumetric-clouds-w3`、`volumetric-fog-w2`、`precipitation-w5`、`surface-weather-w7`、`multi-view` 全部 PASS | `node tools/gpu-oracle.mjs <name> --json` | ≈ 4 min |
| 4 | 1080p 雷暴大片视觉验收（Headless Chrome） | `sky-weather-showcase`（`storm` 预设夜间/黄昏）：捕捉云内蓝紫闪光、云地分叉电弧 + Bloom 辉光 + 湿滑水洼倒影、以及闪后第 1/5/15 帧无自动曝光黑屏连续帧；0 GPU/控制台错 | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w6/` | ≈ 3 min |

- **退出**：验收 1–4 全部达标并经目视复检；更新 `docs/performance/clouds.md`（补齐 Phase 2/3 全气象实测总账）、本页状态与日志后提交（1–3 个中文提交），宣告动态天空与全气象系统（W1–W7）全量闭合。
- **停问条件**：`GpuRadiometryPass` `exposureHold` 意外破坏 `sky-radiometry` 既有回归断言；或需要新增额外方向光阴影 Pass 投射闪电实时阴影（当前按设计由环境脉冲 + 云/雾闪光完成，不另起 VSM 闪电阴影）。

---

### W5-R + W7-R：AAA 影视级降水与地表天气联合重构

- **目标**：一次性彻底消除初版手写 W5 降水与 W7 地表天气的 11 项视觉短板（细雨丝断线锯齿、粗圆柱雨/雪帘撕裂 V 形折纸三角、单盒近景粒子稀疏、2×2 静态白点雪花、1 帧丢失地面溅射、缺失场景阴影受光、40–60 cm 巨型橡胶环涟漪、缺少水洼毛细暗边与垂直墙柱下行雨痕、屋檐方格硬边、湿冰塑料感粉雪以及错误的视向点积闪点）。按更新后的 **锚点 A9（路径 B）** 严谨对标 Garg & Nayar (2006)、*Driveclub / Frostbite / RDR2*、*God of War: Ragnarök* (GDC 2023)、Lagarde *Water Drop 2b/3b*、Huw Bowles (SIGGRAPH 2015) 与 Deliot-Belcour (HPG 2023)，以原生 WebGPU WGSL/TS 完整重写，同时严守 **A5（关闭 `0 Pass / 0 B`）**、**A8（0 新增 `NativeSurface` PSO、0 额外 G-Buffer、`+0` 采样纹理）** 与真 GPU 性能预算（详见 [设计 §4E](../design/eengine-dynamic-sky-weather-2026-12.md#4e-联合深度重构详细设计w5-r--w7-raaa-影视级降水与地表天气)）。
- **AAA 技术参考与核心模块映射表**：

| AAA 文献 / 工业标杆 | 核心物理/光学模型与工程架构 | 本地目标文件与函数 | 根治的既有缺陷 |
| --- | --- | --- | --- |
| Garg & Nayar (SIGGRAPH 2006) + NVIDIA Tariq (2007) *Rain* | 振荡雨滴 8 变体光学雨丝图集（暗边折射轮廓 + 振荡高光核 + 柔和端头）、解析宽片（`>= 4 px`）能量守恒抗锯齿 | `engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/PrecipitationPass.ts` | 根治 Post-FSR3 0-MSAA 下斜向雨丝虚线断线、扁平白条感 |
| *Driveclub* / *Watch Dogs* / *Frostbite* / *RDR2* 降水管线 | 3 层嵌套相机环绕环形体积（Near/Mid/Far 同预算 4–6× 近景密度）、64×4 高细分安全斜切无缝远景雨/雪帘 + GPU 烘焙无接缝雨/雪幕图集、解耦持久水冠溅射池（`0.24–0.38 s` 独立寿命）、接入 Cloud BSM 宏阴影与立体光照 | `engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/PrecipitationPass.ts`、`engine/src/render/program/FrameProgramLowering.ts` | 根治 32 段粗圆柱 V 形撕裂三角、涂抹壁纸雨帘、单盒稀疏、1 帧消失溅射与无阴影 2D 滤镜感 |
| *God of War: Ragnarök* (GDC 2023) / *RDR2* / *Ghost of Tsushima* | 3D 无散度 Curl 湍流飘雪、重尾景深散景绒絮图集（2×2 变体）+ 柔和拉伸；高粗糙粉雪（`0.78–0.88`）、冷蓝阴影次表面包绕 + 暖象牙向阳高光、风向拉伸 sastrugi 雪脊与粒雪微法线 | `engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/shaders/native/native_surface_weather.ts` | 根治 2×2 静态死点/短横线飞虫雪、生硬 sin/cos 轨迹与 `roughness=0.48` 远景湿冰塑料反光 |
| Sébastien Lagarde (2012–2013) *Water Drop 2b/3b* + *TLOU II* | 复用 `NativeSurface` 内置 Clear Coat 实现双瓣湿润水膜 + 水洼 SSSR 镜像 + 毛细浸润深暗边缘；4 层错相真实尺度（8–16 cm）紧支雨滴涟漪 + 风吹水洼双层微纹；暴露垂直墙柱下行雨痕（rivulets）；512² 屋檐亚纹素抖动羽化 | `engine/src/shaders/native/native_surface_weather.ts`、`engine/src/shaders/native/native_surface.ts`、`engine/src/render/environment/PrecipitationOcclusionPass.ts` | 根治 40–60 cm 巨型橡胶环涟漪、贴纸感硬水潭、干燥塑料感垂直墙柱与屋檐方格硬切边 |
| Huw Bowles & Beibei Wang (SIGGRAPH 2015) + Deliot & Belcour (HPG 2023) | 基于太阳半程向量 `H = normalize(L_sun + V)` 与距离像素足迹抗锯齿的双尺度 3D 抖动格点雪晶微平面闪点 | `engine/src/shaders/native/native_surface_weather.ts` | 根治错用视向点积的弱闪点，实现真实钻石雪晶微光且远景零抖动 |

- **范围**：
  - **可改**：`engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/{PrecipitationPass, PrecipitationOcclusionPass}.ts`、`engine/src/shaders/native/{native_surface_weather, native_surface}.ts`、`engine/src/render/surface/NativeSurface.ts`、`engine/src/render/program/FrameProgramLowering.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/tests/contract/{precipitation-w5, surface-weather-w7}.test.mjs`、`engine/tests/oracle/{precipitation-w5-gpu, surface-weather-w7-gpu}.mjs`、`docs/performance/clouds.md`、本页与工作线日志。
  - **只读复用**：`ViewGeometryExecution`、`GlobalWindField`、`WeatherController`、`CloudResources`（只读 BSM）、`SSSR` 现有路由与 `NativeSurface` 内置 `coatFactor/coatRoughness/coatNormal`。
  - **禁止改动**：**严禁新增 `NativeSurface` PSO 变体、严禁增加采样纹理数（`+0` sampled textures）、严禁破坏 `16/16` 纹理槽合同与 A5 `0 Pass / 0 B`**；不改动 OEGPACK/cooker 与 W6 闪电系统。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| W5 / W7 初版与 1080p 视觉缺陷基线采集 | 审图准备 | **已就绪** | `.local/validation/dynamic-sky-weather/{precip-audit,w7-audit}/` 全量基线与 2× 裁切图已落盘 |
| 全局与工作线 AAA 策略更新及 `W5-R + W7-R` 开工授权 | 用户审批 | **已授权开工** | `AGENTS.md`、`docs/porting/README.md` 与设计/工作线文档已同步更新 |

- **集中验收（整卡完成后单轮串行执行，禁止跑全库测试）**：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型、构建、文档与点名合同测试 | `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`node tools/check-docs.mjs`、`style-guard` 均 0 错；点名运行 `precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`、`fog-w2.test.mjs`、`final-pixel-phase1.test.mjs` 全绿（断言 **0 新增 PSO 变体**、`+0` 采样纹理） | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | `precipitation-w5` 真 GPU Oracle | ① Mesh 凉亭 + Sponza VG 室内穿透严格 **0.00%**；② 3 层体积 + 持久水冠溅射 + 64×4 平滑帘 + BSM 阴影全部实测生效、102 m 移动连续无断档、0 NaN；③ **真 `GPUQuerySet("timestamp")`**：稳态遮挡 **`0.00 ms`**、增量重绘 **≤ 0.25 ms**、`balanced` 32k 全分辨率（含烘焙复用与溅射）**≤ 0.55 ms**；④ **A5 严格 `0 Pass / 0 B`**（含光学图集释放） | `node tools/gpu-oracle.mjs precipitation-w5 --json` + `.local/validation/dynamic-sky-weather/w5-r-w7-r/` | ≈ 3 min |
| 3 | `surface-weather-w7` 真 GPU Oracle | ① Lagarde 潮湿压暗 + Clear Coat 水膜 + SSSR 反射跃升；② 8–16 cm 4 层涟漪近景法线清晰、`> 30 m` 与室内严格 `0°`；③ 垂直墙柱下行雨痕室外可见而室内 `0`；④ 粉雪高粗糙（无湿冰反光）、太阳半程向量 `H` 雪晶闪点可测、室内/垂直墙/屏蔽实例积雪误差严格 `0`；⑤ **真 `GPUQuerySet("timestamp")`**：干地早退 **≤ 0.03 ms**，激活潮湿涟漪与积雪增量 **≤ 0.15 ms**；⑥ A5 关闭 **`0 B`** | `node tools/gpu-oracle.mjs surface-weather-w7 --json` + `.local/validation/dynamic-sky-weather/w5-r-w7-r/` | ≈ 3 min |
| 4 | 串行集成回归 GPU Oracles | `weather-cycle-w4`、`lightning-w6`、`volumetric-fog-w2`、`multi-view` 全部 PASSED 且 0 WebGPU 错误 | `node tools/gpu-oracle.mjs <name> --json` | ≈ 3 min |
| 5 | 1080p 实景前后对比视觉验收（Headless Chrome） | 对标 `{precip-audit,w7-audit}/` 同机位采集 `storm`/`lightRain`/`snowfall`/`blizzard`/`shelter`/`puddles-ripples-closeup`/`shelter-wet-boundary`/`snow-accumulation-closeup`/`wall-rivulets` + 2× 局部裁切图，目视确认：① 0 断线锯齿雨丝；② 0 折纸 V 形三角雨帘；③ 清晰地面水冠溅射；④ 真实 8–16 cm 细密涟漪+水洼风纹+墙柱雨痕；⑤ 蓬松哑光高粗糙粉雪与闪烁钻石雪晶；⑥ 凉亭室内严格干燥无雨雪且 A5 关闭 `0 B` | 验收脚本 + 对比图落盘 `.local/validation/dynamic-sky-weather/w5-r-w7-r/` | ≈ 4 min |

- **退出**：验收 1–5 全部达标并经前后截图肉眼复检；更新 `docs/performance/clouds.md`、本页状态与日志后提交（1–3 个中文提交）。
- **停问条件**：`W5-R` `balanced` 32k 超过 `0.55 ms` 或 `W7-R` 开启增量超过 `0.15 ms` 且穷尽 3 种近无损优化仍不达标；或需修改外部非天气核心 ABI。

## 决策记录

- `2026-12-03` / `AAA 画质优先策略更新与 W5-R + W7-R 联合重构立项` / 更新根 `AGENTS.md`、`docs/porting/README.md` 与锚点 A9：存在 AAA 级开源源时固定 revision 忠实移植，缺乏 AAA 级开源源的领域绝不向低质玩具 MIT Demo 妥协，直接研读顶尖 AAA 商业引擎公开技术与 SIGGRAPH/GDC/HPG 论文并以原生 WebGPU WGSL/TS 完整重写复现；据此打包并开工 `W5-R + W7-R` 联合重构卡 / [设计 §4E](../design/eengine-dynamic-sky-weather-2026-12.md#4e-联合深度重构详细设计w5-r--w7-raaa-影视级降水与地表天气)

- `2026-12-01` / `全局选型` / 选定方案 A（RDR2 + MSFS/UE5 屏幕空间轻量化物理闭环）、放弃穿云、Froxel 体积雾默认 `0.5–300 m` 并清理旧 `PhysicalWeatherInput` 底层旋钮 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `全气象顶层架构补齐` / 一次性纳入三阶段 7 模块（W1–W7）：补齐全程解析双层指数高度雾、双保险太阳光束、统一全局风场、俯视防室内遮挡图、GPU 环绕雨/雪与雨幕雪帘、四位一体闪电与 `GpuRadiometryPass` 曝光保护、以及 `NativeSurface` 零 G-Buffer 潮湿积水涟漪与坡度积雪；明确排除人工太阳光晕与彩虹 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `W1–W7 执行依赖与红线重构` / `GlobalWindField` 提前至 W1 契约+W2 落地、W2 预留 `lightning_flash` 并显式剥离旧 `CloudView` 对 `fog_header()` 耦合、W5 与 W6 解耦为均依赖 W4 并列解锁、锁死锚点 A8（W7 零 `NativeSurface` PSO 变体膨胀 & W5 不依赖 GI）、明确 Sponza 工程验收夹具与综合展示场景 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `实施红线 A9` / 确立全工作线强制约束 A9（四层权衡）：核心骨架必须跨语言忠实移植/全阶段等价复现 + WebGPU 2026 等价替代，同时鼓励视觉近无损的高性价比 AAA 性能优化；有感知代价的取舍以实测数据沉淀为显式质量档位（`performance`/`balanced`/`quality`），禁止暗中阉割 / [架构设计 §2.3](../design/eengine-dynamic-sky-weather-2026-12.md#23-跨模块架构锚点w1w7-全程不得破坏)
- `2026-12-02` / `W1–W3 忠实移植返工方案定稿` / 针对初版 W2/W3 手写极简实现及 W1 简化缺陷，锁定 5 个 MIT 开源上游（`sebh/UnrealEngineSkyAtmosphere`、`sebh/TileableVolumeNoise`、`godotengine/godot`、`turanszkij/WickedEngine`、`takram-design-engineering/three-geospatial`），彻底删除旧 `examples/modules/sky-clouds`，按 `W1-R → W2-R → W3-R` 串行返工重构并在每卡出口用真 GPU Timestamp + 同机位对比图验收 / [架构设计 §8](../design/eengine-dynamic-sky-weather-2026-12.md#8-来源忠实移植策略与许可映射)
- `2026-12-02` / `W4 详细设计定稿与 W5–W7 分阶段细化` / 拍板 W4 三项核心架构：① `WeatherController` 由 `Scene.weather` 直接持有（默认惰性不干扰既有场景）；② 按 A6 一次清理 `PhysicalWeatherInput` 14 项旧 Takram 遗留旋钮并原子迁移全仓调用方；③ 在 `sky-weather-showcase` 与 `sponza` 切回现役 `GpuRadiometryPass` 4 点补偿曲线实现 0–24h 真实自动曝光；Phase 2/3（W5–W7）暂保持顶层纲要，待 W4 闭合后再结合关联度联合细化设计与卡面边界 / [架构设计 §4B](../design/eengine-dynamic-sky-weather-2026-12.md#4b-模块-w4-端到端闭环详细设计下一可开工模块)
- `2026-12-03` / `Phase 2/3（W5 + W7 + W6）详细设计定稿` / 拍板剩余三阶段方案：① W5 + W7 联合设计、按 `W5 → W7 → W6` 顺序施工；② `PrecipitationOcclusionMap`（`512² depth32float`）复用统一 `ViewGeometryExecution` 顶视正交深度同时覆盖普通网格与 VG 资产（不依赖 GI）；③ W5 降水与 W6 电弧渲染在 **Post-FSR3 / Post-TAA `1.0x` 原生输出分辨率**（in-place 写 `reconstructedRadiance`，零 TAA 黑尾且 0 额外全屏拷贝）；④ W7 严守 A8（0 新增 PSO 变体、固定 Group 1 `@binding(23/24)` 动态早退 + 纯程序化涟漪/积雪 + 实例屏蔽 bit）；⑤ W6 复用 `GpuRadiometryPass` `Settings.metering.z` 实现 A7 自动曝光防黑屏（0 字节 ABI 增长） / [架构设计 §4C–§4D](../design/eengine-dynamic-sky-weather-2026-12.md#4c-phase-23-联合端到端详细设计w5防室内遮挡与-post-fsr3-降水w7地表潮湿涟漪与积雪)

## 待验证问题

1. ~~**W1-R 物理月光与 `0–500 m` Aerial 切片稳态开销**~~：已于 `W1-R` 验证闭环（稳态 `0.0369 ms` ≤ `0.08 ms`，近景误差 ≤ `0.32%`）。
2. ~~**W2-R `300 m` 广角四角 A3 统一与 64 光源 Cluster 剔除收益**~~：已于 `W2-R` 验证闭环（四角误差 ≤ `0.257%`，64 光源 SPARSE 提速 `8.39×` 误差 `0%`）。
3. ~~**W3-R 默认档 `balanced`（`1/2 Res 2×2`）真 GPU Timestamp 与三档显存**~~：已于 `W3-R` 验证闭环（`performance 0.258 ms / 17.80 MiB`、`balanced 0.658 ms / 31.15 MiB` ≤ `1.8 ms`、`quality 1.680 ms / 37.08 MiB` ≤ `3.2 ms`，HZB 早退提速 `2.23×`；`64³` 清晰度精修后 `0.50 / 1.32 / 3.12 ms` 仍全绿）。
4. ~~**`PrecipitationOcclusionMap` 顶视 `ViewGeometryExecution` 重绘耗时与 Post-FSR3 软深度边界**~~：已于 `W5` 验证闭环（稳态 `0.00 ms`、增量重绘 `0.0118 ms` ≤ `0.25 ms`、`balanced` 32k 全分辨率 `0.1628 ms` ≤ `0.55 ms`，Mesh 凉亭 + Sponza VG 室内穿透 `0.00%`）。
5. ~~**`NativeSurface` 地表潮湿/积雪动态早退与开启增量**~~：已于 `W7` 验证闭环（`@binding(24)` 改用 `512 KiB u16` 只读存储缓冲实现 `+0` 采样纹理、严格 0 PSO 膨胀；1080p 干地早退 `<= 0.00 ms` ≤ `0.03 ms`，满水洼涟漪 `+0.0909 ms` / 积雪 `+0.0371 ms` 均 ≤ `0.15 ms`）。
6. ~~**`GpuRadiometryPass` `metering.z` `exposureHold` 对 400 ms 闪电防黑屏效果**~~：已于 `W6` 验证闭环（400 ms 强闪后第 1–10 帧 `adaptedExposure` 跌幅 **`0.00%`** < `2%`，对照组关闭 A7 拉黑 **`58.60%`**；1080p 实景雷暴夜闪后仅 `0.15%`，且 `sky-radiometry` 回归全绿）。
