---
id: design/eengine-dynamic-sky-weather-2026-12
state: current
verifies:
  files:
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/architecture/native-shading.md
    - docs/domains/shading.md
    - docs/performance/clouds.md
    - docs/porting/renderer.md
    - engine/src/render/environment/PhysicalEnvironmentState.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/AtmosphereLutResources.ts
    - engine/src/render/environment/AtmosphereView.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/PhysicalWeather.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/CloudTemporal.ts
    - engine/src/render/environment/GlobalWindField.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/temporal/GpuRadiometryPass.ts
    - engine/src/render/temporal/ExposureSettings.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/program/FrameProgramBindings.ts
    - engine/src/render/program/ZeroGeometryEnvironment.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/shaders/atmosphere/runtime.ts
    - engine/src/shaders/atmosphere/hillaire_lut.ts
    - engine/src/shaders/atmosphere/celestial.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/fog.ts
    - engine/src/shaders/physical_sky_ibl.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/gi/gi_world_environment.ts
---

# 动态天空、体积云雾与全气象系统设计：RDR2 + MSFS/UE5 轻量化物理闭环

关联入口：[工作线](../workstreams/dynamic-sky-weather.md) · [日志](../workstreams/dynamic-sky-weather-log.md) · [现役着色链路](../domains/shading.md) · [体积云历史实测](../performance/clouds.md) · [Native Shading 不变量](../architecture/native-shading.md) · [WebGPU 2026 能力合同](../WEBGPU.md)

---

## 1. 产品合同与架构决策

### 1.1 要解决的问题与演进目标

现役环境与天气链（Takram 静态 4D 大气 LUT + 单通道 `r8` 体积云 + 全分辨率 `WeatherEndpoints` + 非时域 `FogView` + `CloudDemand` 透明前缀页）存在五个结构性短板：

1. **画质瓶颈**：静态写死地球常量导致无法动态调整雾霾/气溶胶/臭氧/地面反照率；单通道 `r8` 云噪声配死板双 HG 相函数与指数云底压暗，造成云体松散发软、云底发灰发脏、缺乏 Mie 银边与高空卷云；非时域体积雾缺乏稳定的丁达尔光束（God Rays），也没有中远景双层指数高度雾。
2. **性能与显存过重**：为支持穿云和近距透明穿插付出了巨额常驻代价——16.05 MiB 静态大气 LUT、31.64 MiB `rgba32uint` `WeatherEndpoints`（1080p）、16 MiB `CloudDemand` 前缀页，且云步进单步光照约 25–35 次 3D 采样、无粗到细空跳；`sky-clouds` 空地面场景整帧耗时仍达约 10.30 ms（52.6 FPS），无法支撑完整 AAA 几何 + VSM + GI + SSSR 组合。
3. **跨模块耦合脆弱**：`SSSR` 通过字符串切片借用 `CLOUD_TRANSPORT_WGSL`，`NativeTransparency` 被迫绑定全套云传输与前缀页，`EnvironmentResolvePass` 在全分辨率云模式下仍执行 16-tap 4×4 双三次重建。
4. **气象要素不完整**：缺少统一全局风场、防室内穿帮遮挡机制、GPU 降水（下雨/下雪/雨幕雪帘）、四位一体雷暴闪电（含曝光保护）以及地表天气物理响应（雨天潮湿积水涟漪与雪天坡度积雪），难以构成完整的开放世界动态天气体验。
5. **作者工作流难用**：`PhysicalWeatherInput` 暴露 50+ 互相耦合的底层实现旋钮，缺少统一昼夜天体与高层气象演进状态机。

### 1.2 产品合同（硬约束 / 目标 / 非目标）

| 维度 | 合同定义 |
| --- | --- |
| **目标平台与能力** | [WebGPU 2026 Desktop](../WEBGPU.md)（`core-features-and-limits`，桌面独立 GPU）；遵循 [Native Shading 不变量](../architecture/native-shading.md)：单主管线、无本帧 GPU→CPU→GPU 控制、无效果私有 frame submit、保持 Rec.2020 工作色域与 `pre_exposure[0]` 语义、多 View 隔离。 |
| **视角与地形假设（硬约束）** | 以**地面 / 低空 / 建筑与山地漫游视角**为主；**支持高于云底的雪山、高楼遮挡与视角海拔变化**；**放弃穿云（fly-through）与云内相机精确近距透明穿插**。 |
| **视觉标杆（双核融合 + 完整气象）** | **MSFS / UE5 写实物理底座**（清透物理大气、洁白蓬松亮银边积云、细腻 2D 高空卷云、双层指数高度雾）+ **RDR2 地面电影感一体化**（强空气透视、低空晨雾/暮霭、近景 3D 体积光柱 + 远景太阳光束、戏剧张力厚云层、完整昼夜与月夜星空、GPU 风雨雪与雨幕雪帘、四位一体闪电雷暴、雨天潮湿积水涟漪联动 SSSR、雪天坡度积雪）。 |
| **特性关闭零开销（硬约束）** | 降水（雨/雪）、闪电、远景太阳光束、地表潮湿/积雪均遵循 [产品边界](../PRODUCT.md) 规则：**关闭或强度为 0 时移除对应 Pass、临时显存与绑定，不向晴空稳态热路径加税**。 |
| **性能目标（待本机 GPU 实测校准）** | 1920×1080 DPR 1，桌面独显（RTX 2060 / 3060 档）：<br>• **Phase 1 晴/多云核心闭环**（动态大气 + 体积云 + 2D 卷云 + 级联云影 + Froxel 体积雾 + 双层指数高度雾 + 合成）目标 **≤ 2.0 ms（预期 1.0–1.7 ms）**，云静态收敛 **≤ 4 帧（~66 ms @ 60 FPS）**，常驻显存较现役净省 **≥ 35 MiB**；<br>• **Phase 2 暴雨/暴雪/雷暴叠加增量**（遮挡图增量更新 + 32k–64k GPU 降水粒子 + 雨幕雪帘 + 闪电）目标额外增量 **≤ 0.6–0.9 ms**；<br>• **Phase 3 地表潮湿/积雪增量**（融合进 `NativeSurface`，零额外 G-Buffer）目标额外增量 **≤ 0.15 ms**。 |
| **作者工作流（硬约束）** | 提供统一高层 `WeatherController`（时间 `0–24h` / 气象预设混合与物理惯性演进 / 核心滑杆 + 可选物理覆盖层）；随模块推进**直接清理旧 `PhysicalWeatherInput` 底层调参字段**，不保留旧兼容 adapter。 |
| **明确非目标** | **不包含人工太阳/月亮光晕（如 22° 冰晶晕、附加镜头眩光/Lens Flare，仅保留物理大气与 HG-Draine 自然 Mie 散射）**；**不包含彩虹**；不支持飞机穿云与太空轨道视角；不做完整实时流体 CFD 或物理积雪形变/流体水动力学；不兼容 three.js 运行时或保留旧 Takram/Godot A/B 切换桥。 |

### 1.3 候选架构对比与决策

针对“地面为主、放弃穿云、极致性能 + AAA 画质 + 支持高山/高楼海拔变化 + 可扩展完整风雨雪雷电与地表响应”的合同，评估了三条路线：

| 候选路线 | 核心数据流与更新频率 | 显存与性能特征 | 画质、地形与气象扩展性 | 结论 |
| --- | --- | --- | --- | --- |
| **现役基线（Takram + Godot 魔改）** | 16 MiB 静态 4D LUT + 全/半分辨率交错单通道云 + 全屏 `WeatherEndpoints` + 非时域 `FogView` + `CloudDemand` | 常驻 ~80–88 MiB；无空跳、~30 采样/步、64 帧收敛慢 | 云底发灰、无动态大气/高度雾/丁达尔光、无风场与气象扩展骨架 | **否决并整体替换**。架构税来自穿云与静态 4D LUT，局部调参无法治本。 |
| **方案 A（选定）：RDR2 + MSFS/UE5 屏幕空间轻量化 + 三阶段全气象闭环** | Hillaire 4-LUT 动态大气（World+View 分离）+ 屏幕 `1/4` Res `2×2` Bayer 4 通道云（粗到细空跳 + HZB 深度截断 + 4-tap 双边重建）+ 解析 2D 卷云 + **三段统一雾与太阳光束**（`0.5–300 m` 时域 Froxel + 全程解析双层指数高度雾 + `300 m–32 km` Aerial）+ 共享骨架（`GlobalWindField` / `PrecipitationOcclusionMap` / `Lightning` / `SurfaceWeather`） | Phase 1 预计 ~34–36 MiB（净省 45–53 MiB），1080p 目标 **1.0–1.7 ms**，4 帧快收敛；Phase 2/3 关闭时 0 开销 | 支持雪山/高楼进入云层高度与任意海拔移动；从晴空到雷暴雪夜与湿滑积雪地表一套骨架贯通，无推翻重构 | **选定**。在支持地形高差/高楼遮挡与完整天气演进的前提下，结构最干净、与现役 HZB/VSM/GI/SSSR/NativeSurface 接缝最自然。 |
| **方案 B / C：世界空间八面体云穹顶分帧缓存（± SDF 英雄云）** | 上球面 `1024²` 八面体缓存每帧刷新 1/8–1/16 tile，主屏幕 1 次查表 | 4K 云开销极低（~0.3–0.5 ms），转头 0 重投影拖影 | **硬伤**：无法自然处理超过云底高度的山峰/摩天楼与云层交错；高速平移视差滞后；方案 C 还引入额外云 SDF 资产链 | **否决为主路线**（用户已选方案 A）。 |

**可推翻决策的证据（否决条件）**：
- 若 W1 落地后 Hillaire 4-LUT 在太阳接近地平线时相对离线参考出现肉眼可见带状伪影或 GI/IBL 能量失配且无法通过非线性参数化消除，则停问评审 LUT 分辨率或采样口径。
- 若 W3 落地后 `1/4` Res + `2×2` 交错 + 空跳在目标 1080p 独显上云阶段仍 `> 1.5 ms` 或运动闪烁不可接受，则复盘混合缓存策略。
- 若 W7 在 `NativeSurface` 中加入潮湿/积雪分支导致材质 PSO 变体数或冷编译时间不可接受膨胀，则停问评审是否改为固定常驻分支（靠 `wetness/snow == 0` 动态跳过）还是独立后处理表面修改 Pass。

---

## 2. 现役与目标架构边界

### 2.1 现役关键事实（源码依据）

以下均为当前工作树源码实证事实，作为迁移与退役的精确对照：

1. **大气（World 拥有，静态写死）**：`AtmosphereLutResources`（[AtmosphereLutResources.ts:5-13](../../engine/src/render/environment/AtmosphereLutResources.ts#L5-L13)）原分配 5 张 `rgba16float` LUT（`transmittance 256×64`、`multipleScattering 64×64`、`scattering 256×128×32`、`higherOrderScattering 256×128×32`、`irradiance 64×16`，合计 **16.05 MiB**），由已退役的 `engine/src/shaders/atmosphere/lut.ts`（Three.js TSL 编译产物）一次性生成，物理常量硬编码于旧 `runtime.ts`。
2. **大气全部现役直接消费者（共 10 处）**：
   - 仅读 `transmittance`（2D）：[opaque_directional_light.ts:42](../../engine/src/shaders/opaque_directional_light.ts#L42)、[native_surface.ts](../../engine/src/shaders/native/native_surface.ts)（经 `native_surface_lighting.ts`）。
   - 读 `transmittance + scattering + higher_order`（2D + 2×3D）：
     - World 级：[PhysicalSkyIblResources.ts:395](../../engine/src/render/environment/PhysicalSkyIblResources.ts#L395)（[physical_sky_ibl.ts:38](../../engine/src/shaders/physical_sky_ibl.ts#L38)）、[gi_world_environment.ts:25-33](../../engine/src/shaders/gi/gi_world_environment.ts#L25-L33)（同时被 `GiSurfaceCache.ts:447`、`GiWorldRadianceCache.ts:415`、`GiScreenProbes.ts:1093`、`GiRoughSpecular.ts:302` 共享绑定）。
     - View 级：[EnvironmentResolvePass.ts:57-59](../../engine/src/render/passes/EnvironmentResolvePass.ts#L57-L59)、[SssrRuntime.ts:1003](../../engine/src/render/reflections/SssrRuntime.ts#L1003)（[sssr_intersect.ts:67](../../engine/src/shaders/sssr/sssr_intersect.ts#L67)）、[FogView.ts](../../engine/src/render/environment/FogView.ts)、[CloudView.ts](../../engine/src/render/environment/CloudView.ts)、`WeatherEndpoints.ts`（W2 已退役删除）、[native_transparency.ts:15](../../engine/src/shaders/native/native_transparency.ts#L15)。
   - 编排与绑定校验：[FrameProgramLowering.ts:693,816,1651](../../engine/src/render/program/FrameProgramLowering.ts#L693)、[FrameProgramBindings.ts:345](../../engine/src/render/program/FrameProgramBindings.ts#L345)、[ZeroGeometryEnvironment.ts:167,216](../../engine/src/render/program/ZeroGeometryEnvironment.ts#L167)。
3. **云、雾与端点重税**：
   - `WeatherEndpoints` 为不透明像素分配全分辨率 `rgba32uint`（1080p = **31.64 MiB**）并运行多 Pass 填充；
   - `CloudDemand` 分配默认 **16 MiB** 透明前缀页并在 `NativeTransparency` 中执行云输运；
   - `FogView` 为非时域 `16px × 48` 缓冲区，与云步进紧耦合；
   - 历史实测（[clouds.md](../performance/clouds.md)）：RTX 2060 档下，旧默认 1/2 网格+4×4 交错仅云积分+重建就占 `2.06 ms`，全分辨率+2×2 高达 `15.7 ms`，且相机慢转即出现明显闪烁与细节减半。
4. **自动曝光现状**：[GpuRadiometryPass.ts](../../engine/src/render/temporal/GpuRadiometryPass.ts) 与 [ExposureSettings.ts](../../engine/src/render/temporal/ExposureSettings.ts) 逐帧按直方图适应曝光；当前尚无闪电瞬时脉冲的 `exposureHold` 抑制入口（需在 W6 接入以防闪光后画面被自动曝光拉黑）。

### 2.2 目标 Owner 边界与全局数据流

保留并强化 EEngine 现有的 **World / View 所有权隔离**与**不可变快照帧边界原子发布**机制，同时建立贯穿全部气象模块的三大共享骨架（**`GlobalWindField`**、**`PrecipitationOcclusionMap`**、**`WeatherController`**）：

| Owner | 归属 | 落地阶段 | 核心职责（目标态） | 产出产品 | 明确不负责 |
| --- | --- | --- | --- | --- | --- |
| `WeatherController` + `PhysicalEnvironmentState` | Scene / CPU | W1/W4/W6 | 高层时间（0–24h）、预设混合与物理惯性演进（湿润/积雪累积与蒸发）、风场与闪电调度 → 输出不可变快照与分项 `revision`。 | 不可变 `PhysicalEnvironmentSnapshot`、分项 epoch、`LightningEvent` | 不持有 GPU 资源，渲染永不推进时钟。 |
| `GlobalWindField` | World（`PhysicalEnvironmentRuntime`） | W1 数据契约 / W2 GPU 落地 | 统一基础风向/风速、阵风脉冲（Gust）与共享 2D 湍流纹理；作为云、雾、雨雪及未来植被的唯一风源，避免 W2/W3 写临时风参数后返工。 | `WindUniform (64 B)` + `windNoise (256² rg8)` | 不做局地流体 CFD 求解。 |
| `AtmosphereLutResources` | World（`PhysicalEnvironmentRuntime`） | W1 | 实时计算物理大气 World 级产品；按光学生成键脏标重建，支持 active/pending/retired 代际与 fence 回收；响应地表积雪对 `groundAlbedo` 的动态抬升。 | `transmittance (256×64)`、`multiScattering (32×32)`、`worldSkyView (192×108)`、`skyIrradiance (16×16)` | 不持有特定 View 视锥的 3D Aerial LUT；不绘制人工光晕/彩虹；不直接 submit。 |
| `AtmosphereView` | View（`ViewRenderState`） | W1 | 为当前 View 相机海拔与视锥生成 View 级大气查找表。 | `skyView (192×108)`、`aerialPerspective (32×32×32)` | 不被 World 级 GI/IBL 依赖；不负责云雾阴影。 |
| `CloudResources` | World（`PhysicalEnvironmentRuntime`） | W3 / W3-R | 启动一次性烘焙 `128³ RGBA` 基础噪声（WickedEngine 7-oct Perlin + 3-oct Worley `DilatePerlinWorley`，对照 `sebh/TileableVolumeNoise` 频谱校验）、`32³ RGBA` 侵蚀噪声、`128² RGBA` 2D Curl；维护 `512²/1024² RGBA` 宏观锋面 `WeatherMap` 与 2 级联 3 通道过滤云影 BSM（`2×256² rgba16float`: `frontDepth`, `meanExtinction`, `maxOpticalDepth`，分帧交替更新）。 | 噪声纹理集、`WeatherMap`、过滤级联 BSM | 不做屏幕空间射线步进与时域历史。 |
| `CloudView` + `CloudTemporal` | View（`ViewRenderState`） | W3 / W3-R（W6 接闪电） | 屏幕空间显式分档（`performance`: `1/4` Res `2×2`；`balanced`: `1/2` Res `2×2`；`quality`: `1/2` Res 全帧）双层体积云 + 2D 解析高空卷云 + 真 HZB 深度截断 + 粗到细空跳 + 多阶能量守恒 `ParticipatingMedia`（HG-Draine 第 0 阶 + 高阶多散射）+ 真地面反光光学厚度步进（`VolumetricGroundContribution`）+ 近距非均匀太阳自阴影衔接远距 BSM + 接收 1 枚瞬时云内闪电点光 + 5-tap Catmull-Rom / Playdead `clipAABB` 重投影。 | `cloudRadiance (rgba16float)`、`cloudDepthMeta (rgba16float)` | 不写 `WeatherEndpoints`，不服务 `NativeTransparency` 前缀，不负责近地雾。 |
| `FogView` | View（`ViewRenderState`） | W2 / W2-R（W6 接闪光） | **三段统一雾与太阳光束**：① `160×90×64`（`0.5–300 m`）时域 Froxel（忠实移植 Godot `volumetric_fog_process.glsl` 条件抖动、3D 滤波/方差防鬼影与 NaN 防护，融合晨雾噪声 + 双层高度雾近段 + 局地雾体 + VSM + BSM + 空间裁剪局部灯 + HG-Draine + 闪电瞬时闪光）；② 全程解析双层指数高度雾（对齐 UE5/WickedEngine `startDistance`/`maxOpacity`/太阳前向染色 + BSM 云影，沿斜射线按 `froxel_far / cos_view` 严格接管）；③ 可选 `1/4` Res 远景太阳光束（深度 + 云透射率双遮挡 + 深度双边上采样）。 | `integratedFog (160×90×64 rgba16float)`、`HeightFogUniform`、可选 `farSunShafts` | 不负责 300 m 以外的纯物理大气（交给 `AerialPerspective`）；不画云体。 |
| `PhysicalSkyIblResources` | World（`PhysicalEnvironmentRuntime`） | W1/W3 | 沿用 6 阶段分帧八面体 IBL 与 75 m 滞回锚点；改读 `worldSkyView` + 轻量云投影，为 Opaque / SSSR / GI 提供能量一致的 Diffuse + Specular IBL。 | 八面体 `radiance / specular / diffuse / dfg` | 不做可见天空背景合成。 |
| `PrecipitationOcclusionMap` | World/View 增量缓存 | W5 | 相机跟随的低分辨率俯视正交深度图（`512×512 depth32float`），采用复用 `ResidentClusterHeap` 契约的独立低频正交深度 Pass（**不依赖 GI**），仅在相机水平平移超阈值或场景变动时增量重栅格，一图防雨/雪/湿地/积雪室内穿帮。 | `occlusionDepth (512×512)` + 正交投影矩阵 | 不做高频每帧全场景光栅；不依赖 GI 开启。 |
| `PrecipitationSystem` | View（`ViewRenderState`） | W5 | GPU Compute 驱动相机环绕环形体积降水（32k–64k 雨丝/雪花实例，查 `OcclusionMap` + `GlobalWindField` + 主光/局部灯照明）+ 远景雨幕/雪帘/雨幡。 | GPU 粒子渲染输出（直接合成或软深度混合） | 关闭或 `intensity == 0` 时 0 Pass、0 显存。 |
| `LightningSystem` | World 调度 + View 渲染 | W6（与 W5 并列解锁） | 四位一体雷暴闪电：云内闪点光注入 `CloudView` + 瞬时全局闪光注入 `FogView`/天空/地表 + 放电 `0.15–0.4 s` 内激活程序化分叉闪电电弧 + 向 `GpuRadiometryPass` 发送 `exposureHold` 防止自动曝光拉黑画面。 | `LightningFlashUniform`、瞬态电弧几何、`exposureHold` 标志、`LightningEvent` | 非雷暴期 0 常驻几何开销；不强依赖 W5 雨雪粒子；不负责音频播放实现（仅发事件）。 |
| `SurfaceWeather`（融合进 `NativeSurface`） | View（着色末端融合） | W7 | 零额外 G-Buffer、**零新增 `NativeSurface` PSO 变体**：复用现有 `@group(1) @binding(12)` 环境 uniform 与 1 个 `OcclusionMap` 纹理槽（关闭时绑 `1×1` 占位纹理），在标准材质求值末端动态门控叠加雨天潮湿/积水/程序化涟漪（自动激活现役 `SSSR` 倒影）与坡度积雪/冰晶闪点。 | 直接调制 `NativeSurface` 材质参数并动态回馈 `groundAlbedo` | 不新增 PSO 变体、不拆出独立通用 G-Buffer、不覆盖 Unlit 材质。 |
| `EnvironmentResolvePass` | FrameGraph 合成 Pass | W1–W6 | 单一 HDR 写者：天空像素合成 `skyView` + 太阳/月亮/星空 + 4-tap 深度双边云；不透明像素合成 `Froxel (≤300 m)` + `解析双层指数高度雾 (>300 m)` + `AerialPerspective (>300 m)` + 可选远景太阳光束；叠合 OIT、降水与闪电弧 → `FinalHDR (Rec.2020 pre-exposed)`。 | `FinalHDR` + 时域反应掩码 | 不再执行 16-tap 4×4 双三次滤波，不再读取 `WeatherEndpoints`，不画彩虹与人工光晕。 |

#### 图 2.1：完整次世代天气系统与全引擎融合架构（Phase 1–3 总览）

```mermaid
flowchart TB
  subgraph CTRL["1. 统一气象大脑（CPU · 帧边界原子发布）"]
    WC["WeatherController + 气候演进状态机\n时间 0-24h / 预设混合 / 湿润与积雪物理惯性曲线"]
    WIND["GlobalWindField (World 共享 64B + 2D 阵风)\n统一驱动 云 / 雾 / 雨雪 / 未来植被"]
    LIGHTNING_CPU["LightningDirector\n放电调度 · 云内闪/云地闪触发 · 雷声延迟事件"]
    WC --> WIND
    WC --> LIGHTNING_CPU
  end

  subgraph WORLD["2. World 共享基础设施（PhysicalEnvironmentRuntime · 多 View 共享）"]
    ATMO_W["AtmosphereLutResources (W1)\nTransmittance 256x64 · MultiScatter 32x32\nWorldSkyView 192x108 · SkyIrradiance 16x16"]
    CLOUD_W["CloudResources (W3)\n128³+32³ 4 通道噪声 · 128² Curl\n512² WeatherMap · 2x256² 级联云影 BSM"]
    OCC["PrecipitationOcclusionMap (W5)\n512x512 俯视正交深度 (增量更新)\n一图防雨/雪/湿地/积雪室内穿帮"]
    IBL_W["PhysicalSkyIblResources (W1/W3)\n6 阶段分帧八面体 IBL (75m 滞回)"]
    ATMO_W --> IBL_W
    CLOUD_W --> IBL_W
  end

  subgraph SCENE_IN["现有引擎几何、阴影与光照输入（只读复用）"]
    HZB["HZB 1/4 深度"]
    VSM["VSM 阴影图集"]
    LL["LocalLightWorkFrame\n点光 / 聚光列表"]
  end

  subgraph VIEW_MEDIA["3. View 介质、降水与天象（ViewRenderState · 关闭即 0 开销）"]
    ATMO_V["AtmosphereView (W1)\nViewSkyView 192x108\nAerialPerspective 32³ (300m-32km)"]
    CLOUD_V["CloudView + CloudTemporal (W3)\n1/4 Res 2x2 Bayer · HZB 截断 · 空跳\nHG-Draine · 3 阶多散射 · 2D 卷云 · 接收云内闪"]
    FOG_V["三段统一雾与太阳光束 (W2)\n① 0.5-300m 时域 Froxel (VSM/BSM 丁达尔光 + 路灯 + 闪光)\n② 0-∞ 解析双层指数高度雾 (谷地薄雾 + >300m 无缝接管)\n③ 可选 1/4 Res 远景太阳光束"]
    PRECIP["GPU 降水系统 (W5)\n32k-64k 相机环绕雨/雪粒子 + 远景雨幕/雪帘/雨幡"]
    BOLT["LightningBoltPass (W6)\n云地分叉闪电条带 (仅放电 0.15-0.4s 激活)"]
  end

  subgraph INTEGRATION["4. 与引擎主链的无痛融合"]
    OPAQUE["OpaqueDirectionalLight + NativeSurface (W7 融合地表响应)\n直射透射 + BSM 云影 + Sky IBL\nW7 末端融合: 雨天潮湿/积水/涟漪 (激活 SSSR) + 雪天坡度积雪"]
    GI["GI (SurfaceCache / WRC / ScreenProbes / RoughSpec)\n统一读 SkyView + BSM，能量与 IBL 对齐"]
    OIT["NativeTransparency (OIT)\n1x Froxel 查表 (W2 删 CloudDemand/前缀页)"]
    SSSR["SSSR 镜面反射\n自动反射湿润石板路倒影 · 读 Froxel + Aerial + IBL"]
    RESOLVE["EnvironmentResolvePass (唯一 FinalHDR 写者)\nz==0: ViewSkyView + 太阳/月亮/星空 + 4-tap 双边云\nz>0:  Froxel(≤300m) + 指数高度雾(>300m) + Aerial(>300m) + 远景光束\n+ 叠合 OIT + 降水粒子 + 闪电弧 → Rec.2020 预曝光"]
    POST["TAA / FSR3 → GpuRadiometryPass (W6 闪电 exposureHold 保护) → Bloom/RCAS → Present"]
    RESOLVE --> POST
  end

  WC --> ATMO_W
  WC --> CLOUD_W
  WC --> ATMO_V
  WC --> CLOUD_V
  WC --> FOG_V
  WC --> PRECIP
  WC --> OPAQUE

  WIND --> CLOUD_V
  WIND --> FOG_V
  WIND --> PRECIP

  LIGHTNING_CPU -->|"云内闪点光"| CLOUD_V
  LIGHTNING_CPU -->|"瞬时全局闪光"| FOG_V
  LIGHTNING_CPU -->|"电弧几何"| BOLT
  LIGHTNING_CPU -->|"exposureHold 防拉黑"| POST

  OCC --> PRECIP
  OCC --> OPAQUE

  ATMO_W -->|"Transmittance + MultiScatter"| ATMO_V
  ATMO_W -->|"Transmittance + SkyIrradiance"| CLOUD_V
  ATMO_W -->|"Transmittance + SkyIrradiance"| FOG_V
  CLOUD_W -->|"噪声 + WeatherMap + BSM"| CLOUD_V
  CLOUD_W -->|"BSM 云隙光"| FOG_V
  ATMO_V -->|"t_mean 处 1x Aerial"| CLOUD_V

  HZB --> CLOUD_V
  VSM --> FOG_V
  LL --> FOG_V

  ATMO_W --> OPAQUE
  CLOUD_W --> OPAQUE
  IBL_W --> OPAQUE
  ATMO_W --> GI
  ATMO_V --> GI
  IBL_W --> GI

  FOG_V --> OIT
  FOG_V --> SSSR
  ATMO_V --> SSSR
  IBL_W --> SSSR
  OPAQUE --> SSSR

  ATMO_V --> RESOLVE
  CLOUD_V --> RESOLVE
  FOG_V --> RESOLVE
  PRECIP --> RESOLVE
  BOLT --> RESOLVE
  OIT --> RESOLVE
  SSSR --> RESOLVE
```

#### 图 2.2：单帧 FrameGraph 执行时序与距离域零重算分工

```mermaid
flowchart LR
  S0["阶段 0 · 帧前准备\nSnapshot 原子冻结\n分项 revision 脏标\nWind + Lightning 推进"]

  S1["阶段 1 · World 环境与遮挡更新\n1. Transmittance / MultiScatter (脏时跑)\n2. WorldSkyView / SkyIrradiance (脏时跑)\n3. 级联云影 BSM (分帧更新)\n4. PrecipitationOcclusionMap (仅平移超阈值更新)\n5. PhysicalSkyIBL (6 阶段分帧)"]

  S2["阶段 2 · 几何与阴影\nVG / Visibility / Depth\nHZB 金字塔 (含 1/4 mip)\nVSM 阴影图集\nLocalLightWork"]

  S3["阶段 3 · View 大气、云、雾与降水并行期\nA. AtmosphereView (ViewSkyView + Aerial 32³)\nB. CloudView (1/4 Res + HZB截断 + 空跳 + 2D卷云 + 云内闪)\nC. FogView (Inject → Temporal → Integrate 0.5-300m)\nD. 可选 1/4 远景太阳光束 & GPU 降水模拟 (雨/雪)"]

  S4["阶段 4 · 表面着色与间接光\nOpaqueDirectionalLight\nNativeSurface (+ W7 潮湿/涟漪/积雪融合)\nGI (SurfaceCache / ScreenProbes)\nSSSR (湿润倒影) + NativeTransparency (1x Froxel)"]

  S5["阶段 5 · 唯一 HDR 合成\nEnvironmentResolvePass\n天空: SkyView + 太阳/月亮/星空 + 4-tap云\n实体: Froxel(≤300m) + 指数高度雾(>300m) + Aerial(>300m)\n+ OIT + 降水粒子 + 闪电弧 → FinalHDR"]

  S6["阶段 6 · 时域、曝光保护与呈现\nTAA / FSR3\nGpuRadiometryPass (闪电 exposureHold 钳位)\nBloom / RCAS / Tonemap → Present\nqueue.submit → CPU commit → fence 释放"]

  S0 --> S1 --> S2 --> S3 --> S4 --> S5 --> S6
```

### 2.3 跨模块架构锚点（W1–W7 全程不得破坏）

- **A1（分项变化键）**：大气光学（Rayleigh/Mie/Ozone/地面反照率）、天体方向、云天气场、雾参数、风场、降水、闪电、地表潮湿/积雪各自拥有独立 `revision`；改雾度/雨量不触发大气 `Transmittance`/`MultiScattering` 重算，改时间不触发 3D 云噪声重建。
- **A2（World / View 严格隔离）**：World 级消费者（`GiSurfaceCache`、`GiWorldRadianceCache`、`PhysicalSkyIblResources`）只读 World 级 `AtmosphereLutResources`（`transmittance` + `worldSkyView` + `skyIrradiance`），绝不触碰任何 View 私有资源，保证多 View 零串扰。
- **A3（距离域三段零重算边界）**：
  - `0.5 m – 300 m`：由 `FogView` Froxel 统一积分（包含近段双层指数高度雾 + 晨雾噪声 + VSM/BSM 丁达尔光柱 + 局部灯 + 空气散射）；
  - `300 m – ∞`：解析双层指数高度雾仅积分 `[max(t_fogFar, t_start), t_hit]` 区间，与 `AerialPerspective`（仅积分 `t > t_fogFar` 的纯物理大气增量）正交合成，严禁在 `0–300 m` 内与 Froxel 重复叠算两次散射。
- **A4（色域与预曝光口径）**：大气、云、雾、降水、闪电与 IBL 内部统一在线性 Rec.709 物理辐亮度空间积分，仅在进入 `FinalHDR` 时经 `eengine_linear_rec709_to_rec2020(... * pre_exposure[0])` 转换；GI 天空射线与 `PhysicalSkyIBL` 共享 `sky_ibl_scale`。
- **A5（单帧提交、零回读与关闭零开销）**：所有 Pass 沿主 `GPUCommandEncoder` 编码，零本帧 GPU→CPU→GPU readback，零效果私有 `queue.submit`；降水、闪电、远景光束、地表潮湿/积雪在关闭或强度为 `0` 时跳过对应 Pass 并按 fence 回收临时资源。
- **A6（一次切换、无双轨桥）**：每个模块验收切换后立即删除被取代的旧类、旧资产与旧 shader 路径，不保留新旧切换开关。
- **A7（闪电曝光隔离）**：闪电瞬时闪光必须与 `GpuRadiometryPass` 的 `exposureHold` 信号联动，禁止 150–400 ms 的极亮闪光污染自动曝光直方图造成随后黑屏。
- **A8（W7 零 PSO 膨胀 & W5 不依赖 GI）**：`SurfaceWeather` 禁止为干/湿/雪增加 `NativeSurface` PSO 变体（复用现有 `@group(1) @binding(12)` 与 1 个 `OcclusionMap` 纹理槽，关闭时绑 `1×1` 占位纹理并用动态 uniform 跳过），避免恶化材质冷编译墙；`PrecipitationOcclusionMap` 走独立低频顶视正交 VG 深度 Pass，绝不依赖默认关闭的 GI。
- **A9（忠实移植、WebGPU 等价替代与「高画质 × 高性能」四层权衡纪律）**：
  1. **第一层 · 核心骨架必须忠实移植/完整复现（防偷懒缩水）**：决定画质上限与稳定性的核心算法、架构与 GPU 调度（Hillaire 4-LUT、HG-Draine、3 阶多散射、时域 Froxel、4 通道噪声、空跳状态机、双边重建、曝光保护等）**必须先核读成熟上游一手实现（不限 HLSL/GLSL/C++）再跨语言移植到 WebGPU 2026 WGSL/TS**；许可兼容源固定 commit SHA 并入账 [来源账本](../porting/renderer.md)，受限商业源遵守许可不抄代码但完整复现全部必要阶段与物理方程并过独立数值对照，禁止拍脑袋写土法简化版。
  2. **第二层 · WebGPU 能力对齐与语义等价实现**：对照 [WebGPU 2026 能力合同](../WEBGPU.md) 与真实 `device.features/limits` 启用可用能力；上游依赖但 WebGPU 尚不支持的特性（bindless、64 位原子、mesh shader、固定 wave 宽度、单资源并发读写等）必须改用**语义与画质等价**的 WebGPU 实现（显式 bind group、LDS 规约、双缓冲/Pass 拆分），不得借口平台限制直接砍阶段。
  3. **第三层 · 鼓励「视觉近无损 / 高性价比」AAA 性能换取（自主执行）**：追求极致性能同样是一等目标。在通过客观对照（光学误差带 + 截图观感 + 闪烁/条纹/黑块指标不掉档）的前提下，**允许并鼓励卡内自主实施 AAA 级高性能近似与工程优化**，包括：频率/空间分层（粗到细空跳、远景按像素足迹平滑退场高频细节、太阳自阴影光步进免高频侵蚀、低频/增量更新 BSM/IBL/`OcclusionMap`）、解析替代数值积分（2D 卷云、300 m 外解析双层指数高度雾、HG-Draine 解析相函数）、以及硬件亲和优化（经精度审计的 `shader-f16`、LDS 预取、带宽合并）。
  4. **第四层 · 有感知代价的权衡走「显式分档 + 数据盈亏」，禁止暗中阉割**：若某项性能换取确实带来肉眼可感知差异（如 `1/4` vs `1/2` 云网格、Froxel `128×72×64` vs `160×90×64`、降水 32k vs 64k），**不得静默砍效果凑帧时**，必须拿出「省下的 ms/MiB vs 画质变化」实测数据并沉淀为**显式质量档位（`performance` / `balanced` / `quality`）**，让默认档稳守「1080p 高帧率 + AAA 观感甜点区」；凡为省微小帧时却导致脏灰、闪烁、鬼影、光柱断裂的劣化方案直接否决；唯有默认档穷尽上述手段仍无法兼顾帧时预算与 AAA 观感底线时，才停问附对比证据由用户裁决。

---

## 3. 全局子系统架构设计（Phase 1 – Phase 3 全貌）

### 3.1 动态物理大气与昼夜天体（W1 / W1-R · Hillaire 2020 4-LUT）

1. **4-LUT 规格与刷新频率**：
   - `Transmittance (256×64 rgba16float, 128 KiB)`：64 步中点积分，仅在光学配置（含雪地抬升 `groundAlbedo`）变化时重算。
   - `MultiScattering (32×32 rgba16float, 8 KiB)`：64 方向球面共享内存规约（workgroup `1×1×64`），仅在光学配置变化时重算。
   - `SkyView (192×108 rgba16float, 162 KiB)`：World 与各 View 各自按需更新，采用 Hillaire 非线性纬度映射消除日落色带；月夜期（`moon_intensity > 0`）在同源积分器中执行真实月光物理射线积分（`Transmittance` × `EarthShadow` × Rayleigh/Mie + `MultiScattering`），废除单步解析估算。
   - `AerialPerspective (32×32×32 rgba16float, 256 KiB)`：每 View 视锥体素化积分（默认 32 km，启用 Froxel 雾时从 `fogFar = 300 m` 起算），采用精确对齐 texel center 的平方切片映射并在 `[0, slice0]` 平滑淡出至零增量。
2. **太阳、月亮与夜空**：
   - 太阳高度角 $\theta_s \in [-6^\circ, 90^\circ]$ 期间为主方向光并驱动大气 LUT；$\theta_s < -6^\circ$ 平滑切至月光方向光（柔和冷银色辐照度，同样走 `Transmittance`）。
   - 天空背景在 `EnvironmentResolvePass` 叠加解析太阳盘 / 多八度 FBM 环形山月海与物理月相圆盘（保留现有 2×2 quad 抗锯齿覆盖率）+ 物理夜空辉光（Airglow）+ 3×3 邻格无裁切多星等程序化闪烁星空（带色温与时间闪烁，乘以云透射率 `T_cloud` 与大气透射率自然遮挡）。**不叠加人工太阳光晕/22° 冰晶晕/镜头眩光，不绘制彩虹**，太阳周围的明亮泛白过渡完全由 Hillaire 大气 Mie 散射与云层 HG-Draine 物理产生。

### 3.2 三段统一雾与双保险太阳光束（W2 / W2-R）

1. **近中景时域 Froxel 体积雾（`0.5 m – 300 m`，`160×90×64`，忠实移植 `godotengine/godot` `volumetric_fog_process.glsl`）**：
   - `FogInject & Temporal`：注入双层指数高度雾（主高度层 + 低空谷地/河面第二层）+ 受 `GlobalWindField` 驱动的 3D 低空晨雾噪声 + 局地雾体；采样 **VSM 阴影图集** + **级联云影 BSM** + **经 `LocalLightWorkFrame` 空间裁剪的局部灯** + `FogUniform` 预留的 `lightning_flash` 瞬时闪光槽（W6 直接激活）；方向光用 **HG-Draine** 相函数，在建筑、树林、山谷和云缝处原生拉出**真 3D 丁达尔光束**。
   - **条件抖动与时域稳态（Godot 实战核）**：Ping-Pong 3D `rgba16float` 历史，使用真实 STBN 蓝噪声 / Halton-16 亚体素抖动且**仅在历史可重投影时启用抖动（新暴露/越界体素禁抖动）**；增加速度/切变自适应权与 3D 邻域方差钳位、严格 `isnan/isinf` 清洗及可选 3D 分离空间滤波，彻底消除 VSM 闪烁与旋转拖尾。
   - `FogIntegrate`：沿 Z 轴单 Pass 能量守恒前缀积分输出 `integratedFog (rgba16float)`，供 `EnvironmentResolvePass`、`NativeTransparency` 与 `SssrRuntime` **单次硬件三线性查表**。
2. **全程解析双层指数高度雾（`0 – ∞`，对齐 UE5 / `WickedEngine/fogHF.hlsli`）**：
   - 完整参数模型：主雾层 `(density0, height0, falloff0)` + 次低空谷地薄雾层 `(density1, height1, falloff1)` + `startDistance` + `maxOpacity` + 太阳方向前向染色 `(inscatterColor, exponent)` + **BSM 云影调制**。
   - **A3 斜射线零重算边界**：当 Froxel 开启时，解析高度雾在 `EnvironmentResolvePass` 中严格从斜射线与 Froxel 远平面的精确交点 **`t_start = froxelMaxDistance / cos_view`** 起做闭式积分（与 Froxel 线性 Z 深度积分的真实欧氏终点完全重合），确保全屏中心到四角 0% 重复算雾；当 Froxel 关闭时，它独自覆盖 `0 – ∞` 提供零显存、~0.02 ms 的高颜值保底雾。
3. **可选远景太阳光束（Far Sun Shafts，针对 `> 300 m` 远山与高空云缝，移植 `WickedEngine/lightShaftsCS.hlsl` + 深度双边）**：
   - 仅当太阳位于视野前方锥角内且启用该选项时，在 `1/4` 分辨率同时采样 **场景深度 `scene_depth` 与 W3 云透射率 `cloud_radiance.a`** 提取遮罩，跑 24-tap 蓝噪声径向步进并通过 **深度双边上采样** 合成，让远山剪影与高空厚云缝都能拉出干净锐利的宏观“耶稣光”；关闭或背光时 0 Pass / 0 显存。

### 3.3 RDR2 + MSFS 屏幕空间轻量化体积云与 2D 卷云（W3 / W3-R）

- **噪声与天气场（忠实移植 `WickedEngine` + `sebh/TileableVolumeNoise` 频谱校验）**：`BaseShape (128³ rgba8 + mips: 7-octave 周期 Perlin + 3-octave Worley DilatePerlinWorley)`、`DetailErosion (32³ rgba8 + mips: 3-octave 高频 Worley)`、`CurlNoise (128² rgba8: 2D 无散度 Curl)`、`WeatherMap (512²/1024² rgba8: 多尺相减宏观锋面覆盖率 / 云型 / 降水与云顶调制 / 2D 卷云丝缕)`；启动时 Compute 一次烘焙。
- **步进与加速（忠实移植 `WickedEngine/volumetricCloud_renderCS.hlsl`）**：显式三档分档——`performance`（`1/4` Res `2×2`）、`balanced`（默认 `1/2` Res `2×2`，4 帧收敛 ≈ 66 ms）、`quality`（`1/2` Res 全帧）；**直接读取现役 HZB mip 深度做雪山/高楼截断**（零全分辨率循环读取）；支持双层体积云 + 粗到细空跳；步进循环内零大气 3D 采样，结束后在透射加权深度 `tDepth` 处查 1 次 `AerialPerspective`。
- **光照模型（真多阶能量守恒 + 真地面反光 + HG-Draine）**：忠实移植 WickedEngine `ParticipatingMedia` **4 阶能量守恒多散射数组**（第 0 阶采用 Jendersie & d'Eon SIGGRAPH 2023 **HG-Draine** 相函数还原 MSFS 亮银边，高阶按能量守恒衰减偏心率与消光），**严禁靠硬乘环境光系数洗平云底立体感**；太阳自阴影采用 4–6 步二次非均匀近距步进（`VolumetricShadow`）**并衔接远距 2-Cascade BSM 实现大片云团间互相投射大阴影**；云底采用 **多步 `VolumetricGroundContribution` 地面反光光学厚度积分** + 物理天空辐照度；预留 1 枚瞬时云内闪电点光槽（W6 激活，平时 `intensity == 0` 零分支成本）。
- **2D 高空卷云 & 3 通道过滤 BSM & 抗糊时域重建**：`9–11 km` 球面解析 2D 丝缕卷云；2 级联 `256² rgba16float` **3 通道过滤 BSM**（`frontDepth`, `meanExtinction`, `maxOpticalDepth`，分帧交替更新）同时喂给地表、Froxel 云隙光、远景高度雾、云间自阴影与 GI；时域重投影融合 **`WickedEngine/volumetricCloud_reprojectCS.hlsl` + `Takram/catmullRomSampling.glsl` + `varianceClipping.glsl`**（5-tap Catmull-Rom + Playdead `clipAABB` 精确线段裁剪 + 像素自有稳定深度 + 深度跳变最近邻回退）；`EnvironmentResolvePass` 忠实移植 **`WickedEngine/volumetricCloud_upsamplePS.hlsl` 自适应边缘高斯深度双边上采样**（平坦天空 1-tap、山峰/建筑边缘自动切换高斯空间×深度双边核）。

### 3.4 统一天气状态机与全局风场（W1 契约 / W2 风场落地 / W4 状态机收口）

- **`GlobalWindField`（W1 定数据契约，W2 落地 GPU 资源）**：World 级 `64 B` uniform（主风向、风速、阵风频率/振幅、时间相位）+ 共享 `256×256 rgba16float` 平铺阵风噪声，同步驱动 W2 晨雾流动、W3 云层漂移与风切变、W5 雨雪斜向与旋风、以及后续植被工作线的风动，消除中途临时风参数返工。
- **`Scene.weather` 统一状态机（W4 详细设计见 [§4B](#4b-模块-w4-端到端闭环详细设计下一可开工模块)）**：
  - 由 `Scene` 直接持有 `scene.weather: WeatherController`（默认惰性未激活，不干扰手工配置 `physical_environment` / `volumetrics` 的既有场景）；
  - 集成解析天文太阳/月亮星历（`timeOfDay 0–24h` + 纬度/方位角）、11 套物理校准天气预设（7 套 Phase 1 现役 + 4 套为 Phase 2/3 预埋的雨/雷暴/雪/暴风雪预设）、`blend` / `transitionTo` 平滑过渡、物理惯性状态演进（`wetness`、`puddleLevel`、`snowAccumulation` 及雪地 `groundAlbedo` 反哺）、8 个核心滑杆与可选底层物理覆盖层；
  - 彻底清理旧 `PhysicalWeatherInput` 遗留的 Takram 过渡旋钮（`layers`、`prefixBudgetBytes`、`silverLiningBoost` 等 14 项）并统一 `GpuRadiometryPass` 24 小时自动曝光补偿曲线（`WEATHER_AUTO_EXPOSURE_SETTINGS`）。

### 3.5 防室内遮挡与 GPU 降水系统（W5 · Phase 2）

- **`PrecipitationOcclusionMap`**：相机跟随的 `512×512 depth32float` 俯视正交深度图（覆盖相机周围约 `80 m × 80 m` 水平范围，以像素步长量化锚点避免游泳；采用复用 `ResidentClusterHeap` 契约的独立低频顶视正交深度 Pass，**绝不依赖默认关闭的 GI**，仅在相机移动超过阈值或场景变动时增量重栅格，稳态帧 0 开销）。**同一张图同时给雨粒子、雪粒子、地表潮湿、地表积雪做屋顶/桥洞遮挡判定。**
- **GPU 环绕降水粒子（雨 / 雪）**：
  - Compute Shader 维护固定容量环形粒子池（默认 `32,768` 至 `65,536` 实例，`~1–2 MiB` 存储缓冲），粒子坐标在相机周围 `32 m × 20 m × 32 m` 包围盒内自动 `fract` 环绕（相机任意高速移动粒子永不断档）。
  - **雨模式**：受 `GlobalWindField` 与重力加速下落，光栅化时沿相对速度矢量拉伸成细长雨丝，按距离衰减 alpha，读取主方向光 + 周围局部灯（路灯）做柔和前向高光，触及 `OcclusionMap` 屋顶下方自动裁剪丢弃（室内 0 雨滴），撞击地面高度可触发极简水花/溅射。
  - **雪模式**：下落缓慢并叠加 3D 正弦/Curl 旋风飘荡，渲染为带柔和边缘和旋转的雪花粒子，近处略大带轻微景深柔化，同样严格受 `OcclusionMap` 裁剪。
- **中远景雨幕 / 雪帘与雨幡**：35 m 以外不靠粒子堆数量，而是通过云底垂落雨幡（在 `CloudView`/天际柔和调制）+ 相机外围 2 层低开销滚动程序化雨幕/雪帘纹理 + 自动联动的 `FogView` 散射密度抬升，营造倾盆大雨/暴风雪的纵深能见度压迫感。

### 3.6 四位一体雷暴闪电与自动曝光保护（W6 · Phase 2）

1. **云内闪（Intra-Cloud Sheet Flash）**：`LightningDirector` 在积雨云层内生成瞬时 3D 坐标与高频抖动脉冲曲线（150–400 ms，含 1–3 次回击闪动），写入 `LightningFlashUniform` 注入 `CloudView`，把周围 3–5 km 云团从内部照亮成冷蓝紫色。
2. **云地闪电弧（Cloud-to-Ground Bolt）**：仅在云地放电窗口激活的轻量瞬态 Pass，由 GPU/小缓冲生成主干 + 2–3 级分叉毛细枝条带，渲染核心白热 + 外层蓝紫辉光（天然接入 `BloomPass` 产生强烈电弧光感），静默期 0 draw / 0 显存。
3. **瞬时环境闪光 + 曝光防拉黑（A7 锚点）**：放电瞬间向 `FogView`（照亮雨幕和建筑轮廓）、天空背景及地表环境光叠加短促冷蓝脉冲；**同步向 [GpuRadiometryPass.ts](../../engine/src/render/temporal/GpuRadiometryPass.ts) 下发 `exposureHold = true`（冻结或限幅本帧自动曝光亮度更新）**，彻底避免闪电过后半秒画面被自动曝光压黑。
4. **雷声事件**：对外发射 `LightningEvent { worldPosition, type, peakIntensity, thunderDelaySeconds }`（按声速 `distance / 343 m/s` 计算），供上层音频系统无耦合触发雷声。

### 3.7 地表物理天气响应（W7 · Phase 3）

- **零额外 G-Buffer、零新增 `NativeSurface` PSO 变体（锚点 A8）**：源码核查 [native_surface.ts:756](../../engine/src/shaders/native/native_surface.ts#L756) 证实，所有生产 `NativeSurface` PSO 已常驻绑定 `@group(1) @binding(12)` 环境 uniform，且生产态 Group 1 仅占用 8 张采样纹理（低于 core 上限 16）。因此 W7 **禁止新增干/湿/雪编译期 PSO 变体**（规避冷编译墙），直接在 Standard/Clearcoat 材质求值末端用动态 uniform 门控（`wetness == 0 && snow == 0` 跳过）+ 1 个 `PrecipitationOcclusionMap` 纹理槽（关闭时绑 `1×1` 占位纹理）+ 纯程序化涟漪/积雪噪声完成融合：
  - **雨天潮湿与积水涟漪**：对未被屋顶遮挡的表面，按多孔度/潮湿度压暗基础色（模拟吸水）、平滑压低 `roughness` → **自动触发 EEngine 现役 `SSSR` 在湿润地面和石板路上呈现清晰倒影**；对近似水平面（`N.y > 0.85`）按低频世界空间噪声生成局部积水坑（`roughness → 0.04`）并在降雨时叠加程序化同心圆**雨滴涟漪法线扰动**。
  - **雪天坡度积雪**：对未被屋顶遮挡且朝上表面（基于 `smoothstep(slopeThreshold, 1.0, N.y)` 与世界空间微噪声边界），按 `snowAccumulation` 平滑混合高反照率积雪材质（低金属度、适中粗糙度 + 随视角微弱变化的冰晶闪点），并同步将平均地表反照率回馈给 `AtmosphereLutResources` 的 `groundAlbedo`，让雪天地平线和云底反射出逼真的冷白雪光。

---

## 4. 模块 W1 端到端闭环详细设计（下一可开工模块）

> 本节写透 **W1：动态物理大气底座与昼夜天体（Hillaire 2020 4-LUT）** 的完整闭环。W1 由同一张工作线卡连续完成并一次性切换全部 10 个直接消费者，删除 16 MiB 静态 Takram LUT 与旧 `shaders/atmosphere/lut.ts`，同时在 `PhysicalEnvironmentState` 中为后续 W2–W7 留出干净的分项 `revision` 与扩展位，避免二次破坏性改 ABI。

### 4.1 Producer → Product → 全部直接消费者闭环

```text
PhysicalEnvironmentState (Snapshot + opticalRevision / celestialRevision / wind / fog / cloud / weather)
  │
  ├─► [World] AtmosphereLutResources (owned by PhysicalEnvironmentRuntime)
  │     ├─ Pass 1: Transmittance   (256×64  rgba16float, 2D)  ← 仅 opticalRevision 变化时跑
  │     ├─ Pass 2: MultiScattering (32×32   rgba16float, 2D)  ← 仅 opticalRevision 变化时跑
  │     ├─ Pass 3: WorldSkyView    (192×108 rgba16float, 2D)  ← optical/celestial/anchorAltitude 变化时跑
  │     └─ Pass 4: SkyIrradiance   (16×16   rgba16float, 2D)  ← 同 Pass 3（天顶/地平/地面反光辐照度）
  │
  └─► [View] AtmosphereView (owned by ViewRenderState, 每 View 独立)
        ├─ Pass 5: ViewSkyView       (192×108  rgba16float, 2D) ← cameraAltitude/celestial/optical 变化时跑
        └─ Pass 6: AerialPerspective (32×32×32 rgba16float, 3D) ← 每帧按 View 视锥更新（~0.04 ms）
```

**全部 10 个直接消费者的 W1 原子切换清单**：

| 直接消费者 | 归属 | W1 读取的大气产品 | W1 变更说明 |
| --- | --- | --- | --- |
| `opaque_directional_light.ts` | View | `World.transmittance` + `AtmosphereParams` | 沿用 2D `transmittance` 查表，支持动态光学参数与太阳→月光主方向光平滑切换。 |
| `native_surface.ts` / `native_surface_lighting.ts` | View | `World.transmittance` + `AtmosphereParams` | 同上，直接复用 `atmosphere_sun_irradiance` 新实现，绑定槽不变。 |
| `PhysicalSkyIblResources.ts` / `physical_sky_ibl.ts` | World | `World.transmittance` + `World.worldSkyView` | 用 1 次 2D `worldSkyView` 采样替换原 4 次 3D `scattering/higher_order` 采样；删掉 `higherOrderScattering` 绑定。 |
| `gi_world_environment.ts`（`GiSurfaceCache` / `GiWorldRadianceCache`） | World | `World.worldSkyView` + `AtmosphereParams` | `GI_WORLD_ENVIRONMENT_BINDINGS` 从 `transmittance + scattering(3D) + higherOrder(3D)` 精简为 `transmittance(2D) + skyView(2D)`（省 2 张 3D 纹理槽），保留 `sky_ibl_scale` 能量一致合同。 |
| `GiScreenProbes.ts` / `GiRoughSpecular.ts` | View | `View.skyView` + `AtmosphereParams` | 同 `gi_world_environment.ts` 统一绑定，消费 View 级 `skyView`。 |
| `EnvironmentResolvePass.ts` | View | `World.transmittance` + `View.skyView` + `View.aerialPerspective` | 天空背景查 `View.skyView` + 太阳/月亮/星空（无人工光晕/彩虹）；不透明像素空气透视查 `View.aerialPerspective`（1 次 3D 硬件三线性，替换原 8 次 3D 查表与射线比值回退）。 |
| `SssrRuntime.ts` / `sssr_intersect.ts` | View | `World.transmittance` + `View.skyView` + `View.aerialPerspective` | 空气透视与天空 miss 改读新 4-LUT；W1 保持接口可编译运行，W2 再移除云切片。 |
| `FogView.ts`（过渡期至 W2 替换） | View | `World.transmittance` + `World.skyIrradiance` + `View.aerialPerspective` | 替换原 `scattering/higher_order` 入射光与清空气查询为新 4-LUT 接口，确保 W1 合并后现役雾不退化。 |
| `CloudView.ts` / `WeatherEndpoints.ts` / `native_transparency.ts`（过渡期至 W2/W3 替换） | View | `World.transmittance` + `View.skyView` + `View.aerialPerspective` + `World.skyIrradiance` | 通过统一的 `atmosphere_sky_transport` / `atmosphere_aerial_to_point` 新 WGSL 签名读取 4-LUT，**W1 立即删除 16 MiB Takram LUT，绝不保留旧大气双轨**。 |
| `FrameProgramLowering` / `FrameProgramBindings` / `ZeroGeometryEnvironment` | 管线 | 绑定路由与校验 | 移除 `scattering` / `higherOrderScattering` / `irradiance` 旧视图校验，切换为新 4-LUT 路由与 `AtmosphereView` 生命周期编排。 |

### 4.2 跨边界数据合同（ABI、坐标、单位与无效编码）

- **坐标系与单位**：大气内部统一使用 **千米（km）**，星球中心位于 `(0, -bottomRadius, 0)`（默认 `bottomRadius = 6360.0 km`，`topRadius = 6460.0 km`，标准 100 km 大气层）；世界坐标经 `world_to_unit` 换算（默认 `0.001`，即 1 world unit = 1 m）。
- **`PhysicalAtmosphereUniform`（`176 bytes`，16 字节对齐，替换现役 64 B `PhysicalEnvironmentParameters`）**：
  - 保留原有热区字段（`sun_direction_world`, `world_to_unit`, `sun_irradiance`, `generation`, `sky_luminance_scale`, `diagnostic_mode`, `aerial_disabled`, `solar_disabled`, `sky_ibl_scale`）并追加动态光学、天体与后期衔接字段：
    - `rayleigh_scattering (vec3f)` + `rayleigh_density_exp_scale (f32)`（默认 `1/8.0 km`）
    - `mie_scattering (vec3f)` + `mie_density_exp_scale (f32)`（默认 `1/1.2 km`）
    - `mie_extinction (vec3f)` + `mie_phase_g (f32)`（默认 `0.8`）
    - `absorption_extinction (vec3f)`（臭氧）+ `bottom_radius (f32)`
    - `ground_albedo (vec3f)`（W7 雪天可动态抬升）+ `top_radius (f32)`
    - `moon_direction_world (vec3f)` + `moon_intensity (f32)`（月夜主光与圆盘强度，白天为 `0`）
    - `night_airglow (vec3f)` + `star_intensity (f32)`
    - `aerial_start_distance_km (f32)`（W1 默认 `0.0`，W2 开启 Froxel 雾时设为 `0.3 km` 精确落实 A3 锚点）+ `aerial_max_distance_km (f32)`（默认 `32.0 km`）+ `lightning_sky_flash (vec2f: intensity, tempTint)`（W6 闪电全局闪光预留，默认 `0`）
  - 有效零与无效：`solar_disabled != 0u` 时直射光与太阳盘精确为 `0`；`aerial_disabled != 0u` 时 `AerialPerspective` 返回 `(inscatter = 0, transmittance = 1)`；`AerialPerspective` 起始距离之前或天空像素（`z == 0.0`）不参与不透明空气透视。
- **CPU 快照同步确立风场契约**：W1 在 `PhysicalEnvironmentState` 中同步定义 `wind`（风向、风速、阵风强度/频率）与独立 `windRevision`，供 W2 `GlobalWindField` 直接落地消费。
- **格式与精度**：4 张 LUT 全部使用 `rgba16float`（core WebGPU 必选可滤波 + `STORAGE_BINDING` 支持；不依赖 `float32-filterable` 或 `texture-formats-tier1`）。所有非零光学厚度在积分前做下界钳位（`max(v, 0.0)`），输出做 `min(v, 65000.0)` 防 `f16` 溢出产生 NaN/Inf。

### 4.3 W1 GPU 能力与绑定预算

对照 [WebGPU 2026 能力合同](../WEBGPU.md) 与 Core Limits：

| Pipeline / Stage | Group 绑定明细 | 设备能力需求 / Core 上限 | 说明 |
| --- | --- | --- | --- |
| `Atmosphere/Transmittance` (compute `8×8×1`) | g0: 1 uniform + 1 storage texture (`rgba16float`) | 1 uniform / ≥12; 1 storage tex / ≥4; 2D `256×64` | 仅依赖 `core-features-and-limits` |
| `Atmosphere/MultiScattering` (compute `1×1×64`) | g0: 1 uniform + 1 sampled 2D + 1 sampler + 1 storage 2D | workgroup invocations `64 / ≥256`; `sizeZ 64 / ≥64`; LDS `1024 B / ≥16384 B` | 64 方向并行规约，无固定 subgroup 宽度假设 |
| `Atmosphere/SkyView` (compute `8×8×1`, World & View) | g0: 1 uniform + 1 view-uniform + 2 sampled 2D + 1 sampler + 1 storage 2D | 2 uniform / ≥12; 2 sampled / ≥16; 1 storage / ≥4 | dispatch `(24, 14, 1)`，极轻 |
| `Atmosphere/AerialPerspective` (compute `8×8×1`, View) | g0: 1 uniform + 1 camera-uniform + 2 sampled 2D + 1 sampler + 1 storage 3D | 3D `32×32×32` / ≥256; dispatch `(4, 4, 32)` | 每 slice 沿视锥增量积分 |
| `gi_world_environment`（消费者净变化） | 原：`1 uniform + 1×2D + 2×3D + 1 sampler` → 新：`1 uniform + 2×2D + 1 sampler` | **净减少 1 张采样纹理且全降为 2D** | 缓解 GI 阶段纹理槽压力 |
| `EnvironmentResolvePass`（消费者净变化） | 原：`1×2D + 2×3D` → 新：`2×2D + 1×3D` | **净减少 1 张 3D 纹理** | W2 再额外省掉 `opaque_endpoint` 绑定 |

### 4.4 生命周期、发布边界与三条最小轨迹

沿用并细化 [生命周期清单](../../.agents/skills/writing-technical-design/references/lifecycle-checklist.md) 的三发布边界：

1. **同帧 GPU 可读边界**：`AtmosphereLutResources.record(encoder)` 与 `AtmosphereView.record(encoder)` 均位于主 `CommandEncoder` 渲染图前段（早于 `OpaqueDirectionalLight`、`NativeSurface`、`GI`、`PhysicalSkyIBL`、`CloudView`、`FogView`、`EnvironmentResolvePass`），靠 FrameGraph 资源依赖与 pass 写序保证同帧可见。
2. **CPU 已提交状态边界**：`PhysicalEnvironmentRuntime.commit(ticket)` 仅在 `queue.submit` 成功后推进 `active` 状态；若提交前异常或取消，调用 `abort(ticket)` 回滚 `pending` 并不污染 `active`。
3. **GPU 安全释放边界**：`AtmosphereLutResources` / `AtmosphereView` 重建或销毁的旧纹理进入 `retired` 队列，严格等待最后消费该帧的 `command.gpuDone` fence 完成后才 `.destroy()`。

**三条最小轨迹**：
- **稳定帧**：`opticalRevision`、`celestialRevision` 未变且相机仅小幅平移 → `Transmittance` / `MultiScattering` / `WorldSkyView` / `SkyIrradiance` **全部跳过（0 dispatch）**；仅 `View.AerialPerspective` 随相机更新（`~0.04 ms`）。
- **内容/时间/多 View 变更**：用户拖动 `timeOfDay` 或 `hazeTurbidity` → `opticalRevision` 递增触发 World 级 4-LUT 当帧重建，两个独立 View 各自在自己的 `AtmosphereView` 上用新 World LUT 更新 `View.SkyView` 与 `View.AerialPerspective`，互不覆盖；`PhysicalSkyIBL` 按既有 6 阶段分帧平滑刷新。
- **失败 / Abort / Device Lost**：`record()` 抛出或帧提交前中止 → `abort(ticket)` 销毁本次新建的 `pending` 纹理并恢复 `active` 状态（不推进 `generation`）；`device.lost` 触发时立即将状态置为 `destroyed` 并释放所有句柄，禁止迟到回调写入已销毁资源。

### 4.5 W1 切换与退役

W1 验收通过前在分支上原子完成：
- 替换为新 `shaders/atmosphere/hillaire_lut.ts` + `shaders/atmosphere/runtime.ts` + `shaders/atmosphere/celestial.ts`（太阳/月亮/星空）；
- 删除旧 `engine/src/shaders/atmosphere/lut.ts`（Three.js TSL 编译产物）及 `engine/src/render/assets/takram/` 静态资产与不再使用的引用（同步更新 [porting/renderer.md](../porting/renderer.md)）；
- 迁移全部既有有效断言（`atmosphere-lut.test.mjs`、`physical-environment.test.mjs`、`physical-sky-cache.test.mjs`、`environment-optical-gpu.mjs`、`sky-radiometry-gpu.mjs`、`multi-view` 等）至新物理口径。

---

## 4B. 模块 W4 端到端闭环详细设计（下一可开工模块）

> `W1-R`、`W2-R`、`W3-R` 三个渲染核心子系统已完成忠实移植与真 GPU 验收。本节写透 **W4：统一天气状态机（`Scene.weather`）、旧 `PhysicalWeatherInput` 冗余旋钮清理、以及 Phase 1 全天 24 小时自动曝光综合收口** 的端到端闭环。W4 闭合后，再暂停复盘并联合细化 Phase 2/3（W5–W7）的详细设计与合并/分拆边界。

### 4B.1 Producer → Product → 全部直接消费者闭环

```text
Scene.weather (WeatherController, 默认 enabled = false 不干预既有场景)
  │  输入：timeOfDay(0–24h) / latitudeDeg / dayOfYear / northAzimuthDeg
  │       preset / transitionTo / blend / coreSliders(8项) / overrides / inertia(dt)
  │
  ├─► [CPU 快照] WeatherStateSnapshot（纯只读冻结快照，供 UI / 音频 / 未来 W5–W7 直接消费）
  │     ├─ astronomy: { timeOfDay, sunDirection, sunElevationDeg, moonDirection, moonElevationDeg, daylightFactor }
  │     ├─ precipitation: { type: "none" | "rain" | "snow", intensity: 0..1 }         ← W5 直接消费
  │     ├─ lightning: { frequency: 0..1, activity: 0..1 }                              ← W6 直接消费
  │     └─ surface: { wetness: 0..1, puddleLevel: 0..1, snowAccumulation: 0..1 }       ← W7 直接消费
  │
  ├─► [A1 增量发布] scene.physical_environment (PhysicalEnvironmentInput)
  │     ├─ setSource("physical") + setSolarEnabled(true) + setAerialPerspectiveEnabled(true)
  │     ├─ setSun(...) / setSkyLuminanceScale(...)       ← 仅方向/辐照度变化超阈值时更新
  │     ├─ setOpticalProfile(...)                        ← 仅 Rayleigh/Mie/Ozone/groundAlbedo 变化时更新（防每帧重算 4-LUT!）
  │     ├─ setCelestial(...)                             ← 仅月亮/星空/气辉变化时更新
  │     ├─ setWind(...)                                  ← 仅风向/风速/阵风变化时更新
  │     └─ weather.configure(...)                        ← 精简版 PhysicalWeatherInput（已删除 14 项 Takram 遗留旋钮）
  │
  ├─► [A1 增量发布] scene.volumetrics (SceneVolumetrics)
  │     ├─ configureHeight(...)                          ← 双层指数高度雾 + Froxel 档位/散射/噪声
  │     └─ configureLightShafts(...)                     ← 低仰角太阳/穿云自动按阈值开关光束
  │
  └─► [自动曝光契约] WEATHER_AUTO_EXPOSURE_SETTINGS (Partial<ExposureSettings>)
        └─ 传入 Renderer({ autoExposure: true, exposure: WEATHER_AUTO_EXPOSURE_SETTINGS })
           驱动 GpuRadiometryPass 4 点 compensationCurve 全天 0–24h 无手工切曝光
```

**为什么必须严守 A1 变更门控（防每帧无谓重算 LUT）**：
- `PhysicalEnvironmentInput.setOpticalProfile()` 每次调用都会递增 `opticalRevision`，触发 World 级 `Transmittance` + `MultiScattering` 重建；
- `WeatherController` 内部缓存上次成功发布到 `physical_environment` / `volumetrics` 的分项状态，对 `optical`、`celestial`、`sun`、`wind`、`clouds`、`heightFog`、`lightShafts` 分别做 $\epsilon = 10^{-5}$ 差值比对——**稳态 `update(dt)` 仅推进时间与惯性，对未变化的光学通道严格 0 次调用、0 次 `opticalRevision` 递增**。

### 4B.2 `WeatherController` 数据合同与物理模型

1. **解析天文星历（纯确定性，零外部依赖）**：
   - 坐标约定遵循 EEngine 右手 Y-up 世界系（`+Y` 天顶，`-Z` 默认正北，经 `northAzimuthDeg` 旋转对齐任意建筑朝向，例如让 `sky-weather-showcase` 清晨太阳穿过东侧柱廊或 `sponza` 庭院纵轴）；
   - 太阳赤纬 $\delta = 23.44^\circ \sin\!\left(\frac{2\pi (d - 81)}{365}\right)$，时角 $H = 15^\circ (t - 12)$，太阳高度角 $\sin\alpha_s = \sin\phi\sin\delta + \cos\phi\cos\delta\cos H$，太阳方位角由 $\text{atan2}$ 连续求出；
   - 月亮轨道默认与太阳相位角错开（默认 `moonOrbitalOffsetHours = 11.2h`、`moonInclinationDeg = 5.14°`、`moonPhase = 0.78` 盈凸月，可配置），确保太阳落入地平线（$\alpha_s \in [+6^\circ, -12^\circ]$）时月亮自然高悬夜空并平滑拉起 `moonIntensity` 与 `starIntensity`；
   - 支持可选显式覆盖 `astronomyOverride?: { sunElevationDeg?, sunAzimuthDeg?, moonElevationDeg?, moonAzimuthDeg? }`，便于精准机位回归与艺术定帧。
2. **11 套物理校准天气预设（`WEATHER_PRESETS`）**：
   - **Phase 1 现役 7 套**：`clear`（晴空万里）、`fairCumulus`（晴空积云）、`partlyCloudy`（多云间晴）、`overcast`（厚云阴天）、`morningMist`（清晨薄雾与云隙光）、`goldenDusk`（金色黄昏）、`moonlitNight`（月夜繁星流云）；
   - **Phase 2/3 前向预埋 4 套**（W4 驱动对应的暗云/高湿雾/强风/冷色调与惯性演化，W5–W7 直接接管降水/闪电/地表渲染，零 ABI 改动）：`lightRain`（小雨）、`storm`（雷暴）、`snowfall`（降雪）、`blizzard`（暴风雪）；
   - 每套预设附带推荐时段 `recommendedTimeOfDay`（仅当 `setPreset(id, { syncTimeOfDay: true })` 时同步时钟，默认切换天气不跳变当前时间）；
   - `blend(fromId, toId, t)` 为纯函数，`transitionTo(targetId, durationSeconds)` 在 `update(dt)` 中平滑插值并支持过渡中途无缝换目标（从当前实时插值态作为新起点，绝无跳变）。
3. **物理惯性状态演进（W5–W7 前置契约）**：
   - `wetness ∈ [0, 1]`：降雨时按 $\tau_{\text{wet}} = 20\text{ s}$ 指数上升；雨停后按日照与风速调制蒸发常数 $\tau_{\text{dry}} = \frac{180}{1 + 0.8\,\text{daylight} + 0.04\,v_{\text{wind}}}\text{ s}$ 缓慢干燥；
   - `puddleLevel ∈ [0, 1]`：仅当 `wetness > 0.45` 时滞后蓄积，雨停后比表层水膜更快退水；
   - `snowAccumulation ∈ [0, 1]`：降雪时按 $\tau_{\text{acc}} = 120\text{ s}$ 累积，无雪且非严寒时按 $\tau_{\text{melt}} = 240\text{ s}$ 融化；
   - **大气地表反照率闭环**：`groundAlbedo = mix(baseGroundAlbedo, [0.62, 0.66, 0.72], snowAccumulation)`，降雪累积时自动抬升 W1 `AtmosphereOpticalProfile.groundAlbedo`（仅变化超阈值时刷新 LUT）；
   - 提供 `setInertiaState(patch)` 供测试与场景脚本瞬时定格任意湿润/积雪状态。
4. **两层 API（核心滑杆 + 底层物理覆盖）与 A5 全关入口**：
   - **高层 8 项核心控制**：`cloudCoverage`、`cloudType`、`cirrusCoverage`、`fogDensity`（按能见度与双层高度雾系数统一映射）、`hazeTurbidity`（统一缩放 Mie 气溶胶）、`windSpeed`、`windDirectionDeg`、`precipitationIntensity`；外加 `cloudQuality`、`fogQuality`、`cloudsEnabled`、`fogEnabled`、`lightShaftsEnabled`、`timeSpeed`；
   - **底层可选覆盖**：`setOverrides({ atmosphere?, clouds?, fog?, lightShafts?, wind? })`，在状态机解算完成后合并覆盖；
   - **一键 A5 零税关闭**：`scene.weather.disableWeatherEffects()` 原子关闭云、雾与光束，确保 W2/W3 全部 GPU 缓冲按 fence 回收至 `0 B`。

### 4B.3 彻底清理旧 `PhysicalWeatherInput` 冗余旋钮（锚点 A6）

经全仓 `rg` 源码核查，[PhysicalWeather.ts](../../engine/src/render/environment/PhysicalWeather.ts) 当前残留 14 项已被 W2/W3-R 彻底淘汰的旧 Takram/旧云过渡字段与类型。W4 一次删除并原子迁移全仓全部调用方，不留兼容桥：

| 删除项（来源 `PhysicalWeather.ts` / `index.ts` / `CloudView.ts`） | 淘汰原因 | W3-R / W4 现役替代 |
| --- | --- | --- |
| `CloudLayerInput`、`CloudLayerNoise`、`layers`（3 层旧数组） | 旧 Takram 3 层壳模型，已在 W3-R 被 WickedEngine 双层参数取代 | `cloudBaseAltitude`、`cloudThickness`、`cirrusAltitude`、`cirrusCoverage`、`cloudType` |
| `prefixBudgetBytes`、`CloudView._prefixBudgetBytes` | 旧 `CloudDemand` 透明前缀预算，已于 W2 删除 | 已彻底无此概念（0 B） |
| `silverLiningBoost` | 违反 W3-R 能量守恒多散射红线，着色器已禁用 | HG-Draine 主阶 + 4 阶能量守恒 `multiScatterBoost` / `multiScatterExtinction` |
| `cloudUpsample`、`cloudUpsampleMode()` | 旧平滑/锐利切换，已被 WickedEngine 自适应高斯双边上采样取代 | 固定使用 WickedEngine 高斯深度双边上采样 |
| `shapeStretch`、`warpAmount`、`warpScale`、`marchStepScale`、`marchLightScale`、`skyOcclusion`、`noiseFilter`、`cloudSharpness`、`historySamples` | 旧云着色器私有参数，现役 WGSL 均不消费 | 聚焦 ~20 个 100% GPU 真实消费的物理/分档字段（保留 W6 闪电槽） |

**全仓受影响调用方一次性迁移清单（源码 `rg` 核定）**：
1. 引擎核心：`engine/src/render/environment/{PhysicalWeather, CloudView}.ts`、`engine/src/scene/Scene.ts`、`engine/src/index.ts`；
2. 合同测试与 GPU Oracle：`engine/tests/contract/weather-m3.test.mjs`、`engine/tests/oracle/{weather-m3-renderer-gpu, weather-m3-gpu, weather-diagnostics-gpu}.mjs`；
3. 示例与验证夹具：`examples/modules/sky-weather-showcase/*`、`examples/modules/weather/{main, presets}.ts`、`examples/modules/sea-island/{main, presets}.ts`、`validation/cases/transparency-environment/{main, combined-scene}.ts`。

### 4B.4 24 小时真实自动曝光校准（`GpuRadiometryPass`）

核查 [ExposureSettings.ts](../../engine/src/render/temporal/ExposureSettings.ts#L25-L69) 证实，EEngine 现役 `GpuRadiometryPass` 已原生具备 UE 风格的 4 点 `compensationCurve: [adaptedLogLuminance, EV][]`、中心加权测光 `meteringCenterWeight` 与高光带 `highlightBand`——**W4 无需修改任何自动曝光核心 shader 或新增 pass**，直接导出经物理校准的 `WEATHER_AUTO_EXPOSURE_SETTINGS`：

- **白昼高亮度段**（`adaptedLog >= -2.5`）：`compensation ≈ +0.0 EV`，`highlightPercentile = 0.985`、`highlightHeadroom = 2.2`、`highlightBand = 0.02`，保证晴空白云蓬松洁白不剪裁、蓝天不发灰；
- **晨昏过渡段**（`adaptedLog ≈ -5.0`）：`compensation ≈ -0.35 EV`，防止日出/日落时自动曝光把暖暗阴影过度提亮成灰白；
- **月夜暗场景段**（`adaptedLog <= -9.0`）：`compensation ≈ -1.35 EV` 且收紧 `minAdaptedLogLuminance ≈ -10.5`，保持夜空深邃墨蓝、繁星与建筑暖灯层次清晰，绝不把午夜拉灰成白昼；
- **平滑过渡**：`meteringCenterWeight = 0.35`、`speedUp = 2.5`、`speedDown = 1.2`，使 0–24h 动态昼夜循环与机位切换丝滑无闪跳，同时为 W6 闪电 `exposureHold` 做好现役自动曝光基线。

### 4B.5 生命周期与三条最小轨迹

1. **未启用零干预轨迹**：新建 `Scene` 未调用 `scene.weather` → `scene.weather.enabled === false` → 0 次写入 `physical_environment` / `volumetrics`，既有场景（`sponza`、`pine-forest`、`sky-atmosphere` 及全部既有 GPU Oracle）行为逐字节不变。
2. **稳态 24h 运行与过渡轨迹**：启用 `scene.weather` 并每帧调用 `scene.weather.update(dt)` → `timeSpeed == 0` 稳态帧下 `opticalRevision` 递增 **0 次**（0 World LUT 重建）；开启昼夜循环或 `transitionTo("overcast", 4.0)` 时连续平滑推进太阳/月亮、大气/云/雾、风场与 `GpuRadiometryPass` 自动曝光，0 NaN/Inf、0 GPU 错误。
3. **非法参数与 A5 关闭恢复轨迹**：非法时间/预设/滑杆/覆盖值立即抛出 `RangeError` 且不污染已发布快照；调用 `disableWeatherEffects()` 后云、雾、光束全部置关并验证 GPU 缓冲严格归零（`0 B`）。

### 4B.6 W4 最小充分证据

1. **纯 CPU 确定性合同**：星历连续性（0–24h 无奇点/跳变）、11 套预设有效性与幂等性、`blend`/`transitionTo` 单调与中途换目标无跳变、A1 变更隔离（稳态 0 次 `opticalRevision` 递增）、惯性演进收敛（雨停蒸发、积雪反哺 `groundAlbedo`）、覆盖层优先级、以及旧 `PhysicalWeatherInput` 14 项字段彻底删除与全仓示例类型检查 0 错。
2. **真 GPU Timestamp 与自动曝光闭环**：Phase 1 全链（`Atmosphere + FogView + LightShafts + CloudView + BSM`）1080p 真 `GPUQuerySet("timestamp")` 总耗时 ≤ `3.0 ms`（`balanced` 默认档）；实测 `GpuRadiometryPass` 在清晨/正午/黄昏/月夜 4 时段下的 `adaptedExposure` 单调平滑且白昼云体不过曝、月夜不压黑。
3. **双场景 1080p 真实自动曝光视觉验收**：`sky-weather-showcase`（完全改由 `scene.weather` + 真实自动曝光驱动，采集清晨/晴空/阴天/黄昏/月夜 5 态 + A5 `0 B`）与 `sponza`（由 `scene.weather` + 自动曝光驱动清晨光柱与正午积云，`view-settled` + `vsmValid: true`）全 0 错且经目视复检达标。

---

## 5. 后续模块依赖、进入条件与待决点（W2 – W7）

> 按设计纪律，已闭合模块保留边界汇总；**Phase 2/3（W5–W7）当前保持顶层架构纲要**，待 **W4 闭合后暂停复盘**，结合实际情况评估将关联紧密的子项（如共享 `PrecipitationOcclusionMap` 与 `WeatherSurfaceState` 的 W5 与 W7）联合或分阶段展开详细设计与施工卡，不提前锁死内部类与私有着色代码细节。

```text
Phase 1 (核心底座):
  W1 / W1-R (Hillaire 4-LUT 大气 + 物理月光 + 天体)            [已闭合]
    └─► W2 / W2-R (Godot 4 Froxel + WickedEngine 高度雾/光束)  [已闭合]
          └─► W3 / W3-R (WickedEngine 体积云 + sebh + Takram)  [已闭合]
                └─► W4 (Scene.weather 状态机 + 清理旧旋钮 + 24h 自动曝光收口) [下一可授权]

Phase 2 & 3 (极端天气与地表响应 — 待 W4 闭合后联合细化设计与卡面边界):
  W4 ─┬─► W5 (512² 俯视防室内遮挡图 + GPU 环绕雨雪粒子 + 雨幕雪帘) ──► W7 (NativeSurface 零 PSO 膨胀潮湿涟漪 + 坡度积雪)
      └─► W6 (四位一体闪电 + GpuRadiometryPass 曝光防拉黑保护)
```

| 阶段 / 模块 | 进入条件 | 闭环交付边界与验收场景 | 需在对应模块开工前确认的待决点 |
| --- | --- | --- | --- |
| **Phase 1 · W2 / W2-R**<br>三段统一雾与太阳光束 + `GlobalWindField` + 退役 Endpoints/Demand | W1 / W1-R 闭合。 | **已闭合（`2e60520c`）**：`GlobalWindField` + Godot 4 Froxel + WickedEngine 高度雾/48-tap 云透射光束 + 退役 `WeatherEndpoints`/`CloudDemand`。 | 已全部闭合。 |
| **Phase 1 · W3 / W3-R**<br>WickedEngine + sebh + Takram 物理体积云与 2D 卷云 | W2 / W2-R 闭合。 | **已闭合（`fa23aa98`）**：WickedEngine 11 着色器 + `sebh` 4 噪声烘焙 + 4 阶能量守恒多散射 + 3 通道 BSM + HZB 早退 + Takram Resolve + 高斯双边上采样。 | 已全部闭合。 |
| **Phase 1 · W4**<br>统一天气状态机、旧旋钮清理与 24h 自动曝光收口 | W3-R 闭合（已就绪）。 | 见 [§4B](#4b-模块-w4-端到端闭环详细设计下一可开工模块)：`Scene.weather` (`WeatherController`)、彻底删除旧 `PhysicalWeatherInput` 14 项遗留旋钮并迁移全仓调用方、`WEATHER_AUTO_EXPOSURE_SETTINGS` 24h 真实自动曝光校准；**工程验收场景**：`sky-weather-showcase` + `sponza`。 | 已全部拍板（由 `Scene` 持有、全量清理旧旋钮、切回真实自动曝光）；待确认卡面后开工。 |
| **Phase 2 · W5（纲要）**<br>防室内遮挡与 GPU 环绕降水（雨/雪/雨幕） | W4 闭合后讨论细化。 | 独立 `512×512` 顶视正交 VG 深度 Pass（`PrecipitationOcclusionMap`，不依赖 GI）+ GPU 环绕 32k–64k 雨雪粒子（渲染于 TAA 之后防黑尾/涂抹）+ 远景雨幕/雪帘/雨幡；关闭 0 Pass / 0 显存。**工程验收场景**：Sponza 拱廊/屋檐 + `sky-weather-showcase` 柱廊。 | 待 W4 闭合后联合 W6/W7 评审：1）是否与 W7 联合规划共享 `OcclusionMap`；2）MIT 参考核调研（Godot/WickedEngine 粒子与遮挡方案）；3）顶视深度 Pass 复用 `ResidentClusterHeap` 最小封装边界。 |
| **Phase 2 · W6（纲要）**<br>四位一体雷暴闪电与自动曝光保护 | W4 闭合后讨论细化。 | `LightningDirector` + 激活 W1/W2/W3 预埋闪电槽（0 ABI 返工）+ 瞬态云地分叉电弧 Pass + `GpuRadiometryPass` `exposureHold` 防自动曝光拉黑（A7）+ `LightningEvent` 雷声延迟事件；非雷暴期 0 常驻开销。 | 待 W4 闭合后评审：1）脉冲期 + 250 ms 尾窗冻结向上适应的具体阈值；2）云地电弧是否叠加近景瞬时方向光脉冲。 |
| **Phase 3 · W7（纲要）**<br>地表物理天气响应（潮湿积水涟漪与积雪） | W4 闭合后与 W5 联合评估细化。 | 严格遵守 **A8（0 新增 `NativeSurface` PSO 变体、0 额外 G-Buffer）**：动态门控融合 Lagarde PBR 潮湿压暗与粗糙度降低（联动现役 `SSSR` 实时倒影）+ 水平面积水坑与程序化雨滴涟漪 + 朝上坡度积雪与冰晶闪点。**工程验收场景**：Sponza 湿石板倒影/拱廊干燥对比/屋顶积雪 + `sky-weather-showcase`。 | 待 W4 闭合后评审：1）是否与 W5 合并或紧邻串联设计实施；2）干地关闭态 `≤ 0.03 ms`、开启态 `≤ 0.15 ms` 与零冷编译退化验证方案。 |

---

## 6. Cost Card：显存、GPU 工作与盈亏总账

> **证据口径声明**：现役数字来自源码统计与 [clouds.md](../performance/clouds.md) 历史实测；新架构字节数为精确公式推算（`W × H × D × bytesPerTexel × copies`）；目标毫秒数为架构预算而非实测承诺，将在每个模块闭合时以 GPU Timestamp 实测替换。

### 6.1 常驻与按需工作集对比（1920×1080）

| 阶段 / 子系统资源 | 现役工作集（源码推算） | 新架构工作集（公式推算） | 净变化 / 驻留策略 |
| --- | ---: | ---: | :--- |
| **Phase 1 · 大气 LUT（World + 1 View）** | `16.05 MiB`（5 张静态） | `0.71 MiB`（World `0.30` + View `0.41`） | **-15.34 MiB**（常驻） |
| **Phase 1 · `WeatherEndpoints`** | `31.64 MiB`（全屏 `rgba32u`） | **`0 MiB`**（W2 彻底删除） | **-31.64 MiB** |
| **Phase 1 · `CloudDemand` 透明前缀页** | `16.00 MiB`（默认预算） | **`0 MiB`**（W2 彻底删除） | **-16.00 MiB** |
| **Phase 1 · 体积云噪声 + WeatherMap + 过滤 BSM** | `~4.5 MiB` | `~12.0 MiB`（`128³ RGBA+mips` + `32³ RGBA+mips` + `128² Curl` + `512² WM` + `2×256²` BSM 与过滤中间纹理） | +7.5 MiB（开云时惰性驻留，关闭 0 B） |
| **Phase 1 · 体积云视图缓冲 + 时域历史** | `~8–16 MiB` | `~7.0 MiB`（`performance 480×270`） / `~24.8 MiB`（`balanced/quality 960×540`，含当前+双缓冲历史+STBN） | 按档分配，关闭 0 B |
| **Phase 1 · 三段雾（Froxel `160×90×64` ×3 + 高度雾 + 可选远景光束）** | `~4.0 MiB`（非时域缓冲） | `~21.1 MiB`（`performance 128×72×64` 为 `13.5 MiB`；高度雾 0 显存；可选 `1/4` 光束 `+1.0 MiB`） | +17.1 MiB（或 +9.5 MiB），关闭 0 B |
| **Phase 1 · 核心总工作集（晴/多云稳态）** | **~80–88 MiB** | **~41–59 MiB**（`performance` 档 `~34 MiB`，`balanced` 档 `~58 MiB`） | **净省 ~29–54 MiB** |
| **Phase 2 · 降水遮挡图 + GPU 雨雪粒子（W5）** | 无 | `~2.5–3.5 MiB`（`512² depth32f` 1 MiB + 64k 粒子缓冲 ~2 MiB） | **按需分配，降水=0 时 0 MiB** |
| **Phase 2 · 闪电系统（W6）** | 无 | `< 0.25 MiB`（瞬态分叉条带缓冲） | **按需激活，非雷暴期 0 开销** |
| **Phase 3 · 地表潮湿/积雪响应（W7）** | 无 | `~0.25 MiB`（复用 W5 `OcclusionMap` + 轻量涟漪/噪声贴图） | **零额外 G-Buffer** |

### 6.2 关键优化盈亏点分析

- **空跳（Coarse-to-Fine Empty Skipping）盈亏**：设云层射线段中空域占比为 $p$（晴空积云 $p \in [0.65, 0.90]$，全阴厚云 $p \approx 0.2$）。每细步成本约为 $C_{\text{fine}} = 2\text{ 3D 采样（Base+Detail）} + 4\text{ 光采样} = 6$ 次 3D 采样；空跳大步长（$2.5\times$ 步距）成本 $C_{\text{coarse}} = 1$ 次 3D 采样（仅 Base），单次命中回退固定 $+1$ 次采样：
  - $p = 0\%$（全密实云墙）：仅增 1 次首交回退（< 2%）；
  - $p = 50\%$：总 3D 采样下降 **~42%**；
  - $p = 80\%$（典型晴空积云）：总 3D 采样下降 **~70%**；盈亏点 $p_{\text{be}} < 5\%$。
- **循环内零大气 3D 采样**：原 `clouds.ts` 在步进循环内高频调用 `cloud_update_air`（单射线 20–40 次 3D LUT 采样）；改为步进结束后在 `t_mean` 处查 **1 次 `AerialPerspective LUT`**，省去 95%+ 循环内大气采样。
- **解析指数高度雾与 Froxel 分区（A3）**：若把 3D Froxel 拉到 2 km 覆盖远山谷雾，要么 Z 切片翻 3 倍（显存暴涨至 60+ MiB），要么近景体素过粗导致建筑光柱糊成一团；把 Froxel 锁死在 `0.5–300 m` 保持极高近景光柱锐度，把 `300 m–∞` 交给 0 显存、~0.02 ms 的闭式解析双层指数高度雾，用极小固定成本拿到全视野晨雾纵深。
- **`PrecipitationOcclusionMap` 一图四用**：同一张增量更新的 `512×512` 俯视深度图同时服务雨粒子、雪粒子、地表潮湿、地表积雪四个消费者，稳态无移动时 0 GPU 渲染成本。

---

## 7. 整卡的最小充分证据

> 验收阈值、命令清单、预计耗时与通过/否决状态由 [工作线](../workstreams/dynamic-sky-weather.md) 唯一维护，本节只定义**哪些判例足以证明架构合同成立**。

### W1 必须证明的五类核心合同

1. **物理光学正确性（参考自对照 + 已知失败例）**：
   - 将 W1 的 `Transmittance` + `SkyView` + `AerialPerspective` 输出与离线双精度/Bruneton 数值积分参考对照（覆盖正午天顶、低太阳角 $3^\circ$ 日落、地平线切线、以及改高 `mieScattering` 雾霾度与 `ozoneScale` 蓝调时刻），验证无 NaN/Inf、无色带断层、能量处于物理误差带内。
   - **负控制例**：人为关闭多散射或将 `solar_disabled = 1` 时，必须按预期变暗或直射归零。
2. **昼夜与月夜连续性**：
   - 太阳高度角从 $+5^\circ \to 0^\circ \to -6^\circ \to -15^\circ$ 连续扫描，验证天光平滑衰减且月光/夜空辉光/星空无缝接管，无单帧亮度尖峰或全黑死区。
3. **跨模块能量一致与多 View 隔离**：
   - `PhysicalSkyIBL` 积分与 `gi_world_environment` 天空射线在相同方向与 `sky_ibl_scale` 下能量对齐；
   - 双 View 处于不同相机高度与朝向时，各自 `AtmosphereView` 输出独立正确，互不串扰（`multi-view` 回归）。
4. **生命周期与异常恢复**：
   - 连续修改大气参数触发 LUT 重建、`abort` 回滚不污染 `active`、fence 回收 `retired` 资源、以及 `device.lost` 安全退出均无 WebGPU 校验错误。
5. **生产接线与性能基线**：
   - `sky-atmosphere` 与 `sky-weather-showcase` 真实渲染 0 报错，实测记录 W1 4-LUT 各 Pass 的 GPU Timestamp（稳态 0 World dispatch vs 动态更新耗时）与显存净变化。

---

## 8. 来源、忠实移植策略与许可映射

所有正式采用或纳入架构设计的来源同步维护至 [来源账本](../porting/renderer.md)。严格落实 **锚点 A9**：W1–W3 核心骨架**全部固定许可兼容的 MIT 一手开源仓库与 commit SHA，逐阶段忠实移植到 WebGPU 2026 WGSL/TS**；商业引擎/AAA 论文仅用于公开物理方程补强（绝不拷贝商业代码），所有关键数值与观感必须过独立参考对照 oracle：

| 上游来源 / 固定 Revision / License | 源参考文件与关键核 | 本地映射 Owner | 采用性质与合规边界 |
| --- | --- | --- | --- |
| [sebh/UnrealEngineSkyAtmosphere](https://github.com/sebh/UnrealEngineSkyAtmosphere/tree/183ead5bdacc701b3b626347a680a2f3cd3d4fbd)<br>`183ead5bdacc701b3b626347a680a2f3cd3d4fbd` · `MIT` | `Resources/{SkyAtmosphereCommon, RenderSkyCommon, RenderSkyRayMarching}.hlsl`（Hillaire EGSR 2020 4-LUT 完整数学核） | W1 / W1-R `AtmosphereLutResources`、`AtmosphereView`、`shaders/atmosphere/*` | **已固定并忠实移植**（随包 LICENSE 与 `source.json` 在 `engine/src/render/assets/atmosphere/`）。W1-R 补齐真物理双光源月夜 LUT 积分与精确平方 Aerial 切片映射。 |
| [godotengine/godot](https://github.com/godotengine/godot/tree/40be60ed71f431c4907e4e3f82607fd2d62f4387)<br>`40be60ed71f431c4907e4e3f82607fd2d62f4387` · `MIT` | `servers/rendering/renderer_rd/shaders/environment/{volumetric_fog, volumetric_fog_process}.glsl`（Froxel 注入、条件抖动、3D 分离滤波、防 NaN 重投影与 Z 积分） | W2-R `FogView`、`shaders/atmosphere/volumetric_fog.ts` | **W2-R 拟忠实移植主核**（验收闭合后随包落盘 `LICENSE` / `source.json` 并入账 `porting/renderer.md`）。同步结合现役 VSM、BSM、空间裁剪局部灯与 HG-Draine 相函数。 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/accaa68f838f95ec4b381f877cc86fcee9f4b60b)<br>`accaa68f838f95ec4b381f877cc86fcee9f4b60b` · `MIT` | `WickedEngine/shaders/{volumetricCloudsHF.hlsli, volumetricCloud_{shapenoise,detailnoise,curlnoise,weathermap,render,reproject,shadow_render}CS.hlsl, volumetricCloud_upsamplePS.hlsl, fogHF.hlsli, lightShaftsCS.hlsl, skyHF.hlsli}` | W1-R 天空衔接、W2-R 解析高度雾与远景太阳光束、W3-R 全套体积云管线（`CloudResources`/`CloudView`/`clouds.ts`/`cloud_noise.ts`） | **W2-R / W3-R 拟忠实移植主核**（验收闭合后随包落盘 `LICENSE` / `source.json` 并入账 `porting/renderer.md`）。在忠实保留双云层、多阶 `ParticipatingMedia`、真地面反光步进、3 通道 BSM 与自适应双边上采样的基础上，接入 HG-Draine、HZB 截断与 Takram 抗糊重建。 |
| [sebh/TileableVolumeNoise](https://github.com/sebh/TileableVolumeNoise/tree/1f879a26b89aaa4b5a7f112f14ec149d08057661)<br>`1f879a26b89aaa4b5a7f112f14ec149d08057661` · `MIT` | `TileableVolumeNoise.{h,cpp}`、`main.cpp`（Frostbite SIGGRAPH 2016 周期 3D Perlin-Worley 与 3×Worley 噪声通道定义） | W3-R `shaders/atmosphere/cloud_noise.ts` 与噪声频谱对照 Oracle | **W3-R 噪声标准与离线数值校验源**（随 W3-R 落盘许可与 `source.json`）。 |
| [takram-design-engineering/three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)<br>`b012ad06d858fc035d88aacfd73f092f93c994e4` · `MIT` | `packages/clouds/src/shaders/{cloudsResolve.frag, varianceClipping.glsl, catmullRomSampling.glsl}`（5-tap Catmull-Rom 历史采样 + Playdead `clipAABB` 精确方差线段裁剪） | W3-R `CloudView.ts`（`Cloud/TemporalResolve`） | **W3-R 时域抗糊核忠实移植**（仅移植时域重建与裁剪数学核，不恢复已退役的旧静态二进制资产与 `WeatherEndpoints`/`CloudDemand`）。 |
| [ebruneton/precomputed_atmospheric_scattering](https://github.com/ebruneton/precomputed_atmospheric_scattering)<br>`BSD-3-Clause` | 物理大气高精度参考方程 | W1 / W1-R 离线参考校色基准 | **参考对照基准**（仅用于验证实时 4-LUT 精度，不进入运行时生产链）。 |
| NVIDIA Jendersie & d'Eon (SIGGRAPH 2023)<br>*An Approximate Mie Scattering Function for Fog and Cloud Rendering*（公开论文） | HG-Draine 解析混合 Mie 相函数（5 参数解析近似，~95% 匹配水滴 Mie） | W2-R `FogView`、W3-R `CloudView` | **公开论文公式独立实现**，零第三方代码依赖。 |
| Rockstar North Fabian Bauer (SIGGRAPH 2019) & Guerrilla Games Andrew Schneider (SIGGRAPH 2015–2023) | 地面视角大气/云/雾/雷暴一体化分层与 Nubis 云型构图原理 | W2–W6 全局组织 | **公开演讲架构参考**。 |
| Lagarde (2012–2013) *Water Drop / Wet Surface* & AAA GPU Precipitation 公开技术演讲 | 相机环绕 GPU 降水池、顶视正交遮挡图防室内淋雨、多孔吸水潮湿与涟漪法线模型 | W5 `PrecipitationSystem`、W7 `SurfaceWeather` | **公开原理与架构参考**，本地原生 WGSL 独立实现。 |
| Unity HDRP (`Unity-Technologies/Graphics`, Unity Companion License) & Unreal Engine 5 (`SkyAtmosphere` / `VolumetricCloud` / `VolumetricFog` / `ExponentialHeightFog`, UE License) | 工程级边界处理参考（双层指数高度雾衔接、空跳状态机、双边深度重建、级联云影、闪电曝光保护） | W1–W7 | **严格仅作公开架构与工程避坑研读，绝不拷贝任何代码或 shader 片段**。 |
