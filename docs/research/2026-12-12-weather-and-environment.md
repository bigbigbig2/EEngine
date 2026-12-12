---
id: research/2026-12-12-weather-and-environment
state: current
verifies:
  files:
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/shaders/atmosphere/light_shafts.ts
    - engine/src/shaders/atmosphere/precipitation.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/render/environment/WeatherController.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - docs/performance/clouds.md
---

# 研究提案 · 天气与环境光传输（大气 / 云 / 雾 / 降水 / 地表天气）

> **文档性质：研究提案（Research Proposal）。** 基于只读源码审计与外部调研，回答「现状离全局目标差在哪、可以朝哪些方向走」。
> **它不是**：现役事实（以源码与 `domains/` 为准）、设计（`design/`）、或实施计划（`workstreams/` 模块卡）。文中的方向、成本与优先级都是待证实的假设；进入实施前须按 [AGENTS.md](../../AGENTS.md)「先读代码定根因」重新做详细分析与设计，再转为设计文档或模块卡。
> **基线**：`HEAD = a774b091`（2026-12-12），工作区含 M4 在途未提交改动；`文件:行` 以该工作树为准，后续提交可能漂移。只执行了 `git log/status`、`rg` 与读文件，未运行 GPU / 浏览器 / Blender。
> **范围**：大气、体积云、Froxel 雾与光束、天空 IBL、降水、地表湿润 / 积雪、闪电、天气状态机，以及它们与 GI / 反射 / 合成层的耦合；外部参考 sebh 路径追踪对照、Cycles 体积、Nubis³、Disney 云数据集。
> **相关提案**：[诊断与 Roofline](2026-12-12-diagnostics-truth-and-roofline.md) · [时域超分](2026-12-12-temporal-upscaling.md) · [目录](README.md)



## 目录

- [0. 摘要](#0-摘要)
- [1. 模块范围与移植来源](#1-模块范围与移植来源)
- [2. 发现 · 代码级问题 W1–W7](#2-发现--代码级问题-w1w7)
- [3. 发现 · 性能口径问题](#3-发现--性能口径问题)
- [4. 目标设定是否合理](#4-目标设定是否合理)
- [5. 提案 · 天气真值体系](#5-提案--天气真值体系-w-t0--w-t3)
- [6. 提案 · 架构级方案 A–F](#6-提案--极致方向的架构级方案-af)
- [7. 提案 · 优先级判断与待决策](#7-提案--优先级判断与待决策)
- [8. 开放问题](#8-开放问题进入详细设计前需补的证据)
- [附录 A：关键常数清单](#附录-a关键常数清单)
- [附录 B：外部来源](#附录-b外部来源)

---

## 0. 摘要

1. **移植来源是一线水准**：Hillaire 大气（sebh UnrealEngineSkyAtmosphere）、WickedEngine 体积云 / 光束、Godot 4 Froxel 雾、Takram 云时域、HG-Draine 相位（SIGGRAPH 2023）。
2. **问题是结构性的**：天气没有接进引擎光传输主链；大量效果靠手调常数拼接；没有任何辐亮度真值。
3. **最关键的一条（W1）**：GI（表面缓存、屏幕探针）与反射**完全不知道有云**。直接太阳光乘了云透射，间接光没有；阴天时 `diffInd`（M2 后单一来源）整体按晴天太阳和蓝天计算，直接光与间接光对不上。
4. **第二条（W2）**：屏幕空间光束与 Froxel 雾对同一份太阳体积散射**重复计入**。
5. **性能数据口径不可用于 Roofline**：在 RTX 2060 级卡、合成 oracle 场景实测，写的是「预算红线」，1650 Ti 与真实场景从未实测。
6. **对标 Cycles 合理，但要拆两类**：光传输可以有路径追踪真值；形态（云形、水洼位置、雨量）没有唯一真值，改用物理一致性 + 统计合理性。关键做法：**固定同一份密度场，只对光传输求真值**。
7. **本提案认为收益 / 改动比最高的方向**：环境辐亮度单一来源（方案 A）+ 删除重复光束，改动面小、收益大。

---

## 1. 模块范围与移植来源

| 子系统 | 主要文件 | 来源（`engine/src/render/assets/*/source.json`） |
|---|---|---|
| 大气 | `AtmosphereLutResources.ts`、`AtmosphereView.ts`、`shaders/atmosphere/{hillaire_lut,runtime,celestial}.ts` | sebh UnrealEngineSkyAtmosphere `183ead5b`（EGSR 2020）+ WickedEngine skyHF |
| 体积云 | `CloudResources.ts`、`CloudView.ts`、`CloudTemporal.ts`、`shaders/clouds.ts`、`shaders/atmosphere/cloud_noise.ts` | WickedEngine `accaa68f` + sebh TileableVolumeNoise + Takram three-geospatial（时域） |
| 雾 / 光束 | `FogView.ts`、`LightShaftsPass.ts`、`shaders/atmosphere/{volumetric_fog,height_fog,light_shafts}.ts`、`EnvironmentResolvePass.ts` | Godot 4 `40be60ed` volumetric_fog + WickedEngine fogHF / lightShaftsCS |
| 天空 IBL | `PhysicalSkyIblResources.ts`、`shaders/physical_sky_ibl.ts` | 自研（6 段渐进） |
| 降水 | `PrecipitationOcclusionPass.ts`、`PrecipitationPass.ts`、`shaders/atmosphere/precipitation.ts` | 自研（Garg & Nayar 光学参考） |
| 地表天气 | `shaders/native/native_surface_weather.ts`、`shaders/foliage/foliage_weather.ts` | 自研（Lagarde 2012 涟漪 / 湿润参考） |
| 闪电 | `LightningDirector.ts`、`LightningBoltPass.ts`、`shaders/atmosphere/lightning_bolt.ts` | 自研 |
| 状态机 | `WeatherController.ts`、`WeatherPresets.ts`、`PhysicalWeather.ts`、`GlobalWindField.ts` | 自研 |

性能账本：`docs/performance/clouds.md`；GPU oracle：`engine/tests/oracle/{volumetric-clouds-w3, weather-cycle-w4, precipitation-w5, lightning-w6, surface-weather-w7, volumetric-fog-w2}-gpu.mjs`。

---

## 2. 发现 · 代码级问题 W1–W7

### W1. GI 与反射看不到云（S0，物理一致性错误）

- **证据**：
  - `rg cloud|weather` 于 `engine/src/shaders/gi/`、`engine/src/render/gi/`：无云引用（仅注释中出现 fog / cloud 字样，如 `gi_screen_probe.ts:2301`）。
  - 表面缓存环境绑定只有晴空 `transmittance` + `worldSkyView` LUT（`GiSurfaceCache.ts:651-658`）。
  - 直接太阳光乘了云透射：`opaque_deferred_lighting.ts:4181` `incident *= cloud_solar_world(position);`。`cloud_solar_world` 的消费者只有 clouds / volumetric_fog / precipitation / opaque_deferred_lighting / native_surface_lighting / EnvironmentResolvePass。
- **后果**：
  - 云影移过地面：地面直接光变暗，但它弹到墙上的间接光仍按晴天太阳计算。
  - GI 射线 miss：取晴空天色，阴天室内间接光偏亮、偏蓝。
  - M2 后 `diffInd` 单一来源、天空 IBL 只是 GI 的 miss（设计文档 §6）→ 阴天下**主要间接漫反射项整体错误**。
- **改进方向**：见方案 A（环境辐亮度单一来源）。

### W2. 屏幕空间光束与 Froxel 雾重复计入（S0，能量不守恒）

- Froxel 雾已用 VSM + 云 BSM 计算太阳体积散射：`volumetric_fog.ts:473-530`（性能文档以「29.12× 云隙体积光对比度」为卖点，`docs/performance/clouds.md:35`）。
- 屏幕空间光束再额外加一层：`EnvironmentResolvePass.ts:612-645` `result += …`。
  - 48 次 IGN 径向模糊：`light_shafts.ts:104-124`；衰减 / 权重为美术参数（`:99-109`）。
  - 落点经验公式：`light_shafts.ts:63` `exp(-d²·2.4)·0.55 + exp(-d²·0.9)·0.45`。
- **结论**：同一份能量算两次，且后者不是物理散射。**改进方向**：删除屏幕空间光束（或仅在 Froxel 关闭时作为降级路径），零成本消除重复。

### W3. 地表湿润 / 积雪是全局标量 + 手调公式（S1）

- **状态**：`wetness / puddleLevel / snowAccumulation` 为全局 0–1 标量（`WeatherController.ts:88-92`），固定时间常数指数曲线（`:1105-1146`）：湿润 τ≈20 s、干燥 180 s（受日照、风调制）、水洼 45 / 90 s、积雪 120 / 240 s。无空间分布。
- **水洼位置**：世界坐标 2D 噪声（`native_surface_weather.ts:375-384`），与地形低洼 / 积水 / 排水无关。
- **材质改动全为常数**：
  - 湿润：`wet_diffuse = d·√d·0.52`、粗糙度 ×0.84、F0 ×0.62、法线压平 ×0.24（`:336-345`）
  - 水洼：变暗 0.74、粗糙度与 F0 固定 0.024（`:405-409`）
  - 积雪：遮蔽强制提高 ×0.78（`:502`）
- **违反物理定义**：
  - 积雪**反照率随太阳方向变化**：`:485-489` `crest_t` 含 `sun_wrap = dot(snow_normal, sun_dir)`。反照率是材质属性，依赖光照方向会破坏 GI 与白炉。
  - 雪晶闪光把法线拧向半程向量：`:528`，属于伪造高光。
- **GI 一致性**：`gi_hit_material` 无 weather 引用，表面缓存里的反照率仍是干的。
- 正面：屋顶遮挡（`native_weather_roof_exposure`，复用降水 512² 遮挡图）已是空间化信号，可作为方案 D 的基础。

### W4. 云光照的常数与预算驱动步长（S1）

- 主云层：3–6 步光线步进 + 4 阶多次散射近似（`clouds.ts:509-556, 943-946`）。结构是标准游戏做法，但与路径追踪真值的**系统性模型误差从未量化**。
- **卷云**：直接散射 `0.65 / 0.55 / CLOUD_INV_4PI·0.85`、环境 ×1.15、总量 ×0.98（`clouds.ts:690-695`），无能量守恒依据；而文件头注释（`:19-20`）宣称 "zero non-conserving … multipliers"——文档与代码漂移。
- **云 IBL**：月光下光学厚度用 `density·350` 代替（`:1123`）。
- **雨天云底**：`rain_darken` / `virga_boost` 的 0.45、2.2、0.42、0.48（`:963-971`）。
- **远云**：52–92 km 直接淡出到 0（`:1021-1027`），是消失而非被大气透视衰减。
- **雾中云影**：合成时抬底到 0.72（`EnvironmentResolvePass.ts:419, 503`）。
- **步长**：精细步长下限 40 m、云表层 72–145 m（`clouds.ts:868, 891`）；积云表面细节尺度为几十米，靠抖动 + 时域把欠采样藏起来。注释明写为了 "stay comfortably under 1.0 / 1.8 / 3.2 ms budgets"（`:888-890`）——**按固定预算调画质**，违反 AGENTS.md 全局目标。

### W5. 雾的环境光不知道自己在室内（S1）

- Froxel 天光项直接取天空辐照度 LUT（`volumetric_fog.ts:550-581`），不乘天空可见度，也无 GI 注入。
- 后果：室内雾按全天空亮度发光；被局部光照亮的墙不会把反弹光散射进雾。
- 常数：多次散射阴影底 0.45（`:496`）、`ms_shadow = mix(0.55, 1, sun_vis)`（`:526`）。

### W6. 降水光照简化（S2）

- 32k 粒子，相机 ±31.5 m（`precipitation.ts:84`）；最多 **4 盏** CPU 选出的局部光（`:1090-1091, 1176`）；环境光为常量（`:1136`）；Post-超分渲染。
- 雨不进入雾 / 体积系统：雨量不影响远处能见度；2D 雨幕移除后，31.5 m 外没有雨。

### W7. 天气真值只覆盖透射率（S0，测量缺口）

- 雾 oracle 仅以均匀介质 Beer-Lambert **透射率**对比解析解（`volumetric-fog-w2-gpu.mjs:360-423`），散射辐亮度无真值。
- 云 / 降水 / 地表 / 闪电 oracle（W3 / W5 / W6 / W7）为自洽检查与性能检查，**无任何对标路径追踪的辐亮度对比**。
- Cycles 体积链路不存在（[诊断提案](2026-12-12-diagnostics-truth-and-roofline.md) F-3.6.f）。

---

## 3. 发现 · 性能口径问题

- `docs/performance/clouds.md` 数据：**RTX 2060 级**、**合成 oracle 场景**（Phase 1 全开 1.03 ms，降水 + 闪电 0.07 ms，balanced 云 0.66 ms）。GTX 1650 Ti 按带宽 / 算力比推算约 2–2.5×（未实测）；真实场景未拆账。
- 所有条目都是「预算红线 ≤ 1.0 / 1.8 / 3.0 ms」，仍是固定预算口径，无逐 Pass $T_{floor}$ / $\eta$。
- **结构性浪费**：
  1. **云步进受纹理采样延迟限制**：每个精细步 = 密度（形状 / 细节 / curl / 天气图 3–4 次）+ 自阴影 3–6 步 + 地面反射 2 步 + BSM ≈ 10–14 次依赖采样 / 像素 / 步。正确降法是**减少每步采样数**（预计算光照体积），不是放大步长。
  2. **光束重复计算**（W2），可直接删除。
  3. **天空 IBL 带云重渲染**：云状态键变化即触发 128² 立方体 6 段渐进重渲染，最小间隔 0.1 s（`PhysicalSkyIblResources.ts:20, 648`）；有风时状态键持续变化 → 常驻开销。
- **研究建议**：先用 `quick/run.mjs timing` 在 1650 Ti、真实场景中拆出逐 Pass 耗时，再谈优化（AGENTS.md「先读代码、先验证测量工具」）。

---

## 4. 目标设定是否合理

**合理，但必须拆为两类标尺：**

| 类别 | 例子 | 标尺 |
|---|---|---|
| 可物理验证的光传输 | 大气散射、雾散射辐亮度、给定密度场的云光照、湿表面 BRDF、雨滴光学、雪反照率 | 路径追踪真值，与 `pg-lighting-parity` 同级门禁（JOD / FLIP / 分项闭合） |
| 有作者意图的形态 | 云形 / 覆盖、水洼位置、雨量、天气过渡节奏 | 无唯一真值 → 物理一致性（雨量 ↔ 能见度 ↔ 湿润速度 ↔ 云底暗度）+ 统计合理性（照片参考直方图 / 分布） |

**核心方法**：先把密度场（云、雾、雨）固定为同一份数据，引擎与 Cycles 只比较「光怎么穿过它」。

---

## 5. 提案 · 天气真值体系 W-T0 ~ W-T3

| 层级 | 真值来源 | 做法 | 前置 |
|---|---|---|---|
| **W-T0 解析 / 参考实现** | 大气：sebh 仓库自带实时路径追踪对照模式（可对比 Hillaire 与 Bruneton），与本引擎同源；雾 / 光束：现有 `t0-analytic-volume.mjs` | 「同参数下，引擎 LUT vs 路径追踪」辐亮度对比；T0 体积补遮挡区间解析积分（[诊断提案](2026-12-12-diagnostics-truth-and-roofline.md) F-3.6.b） | 无 |
| **W-T1 Cycles 体积** | Principled Volume / Volume Scatter（支持 HG、Fournier-Forand、Draine、Rayleigh、Mie 水滴近似相位） | **雾**：Cycles 节点直接写 `exp(-h/H)` 过程化密度，无需体素化，完全一致。**云**：用同一份 WGSL `cloud_sample_density` 在相机附近烘焙稀疏网格（如 4 km 盒、10–25 m 体素，导出 VDB / 分块 raw），开多次散射与足够体积弹射。**湿表面**：Principled 清漆 IOR 1.333 + 基色变暗；水洼用真实水层几何。**雨**：实例化玻璃水滴球 + 与帧时长一致的运动模糊快门 | [诊断提案](2026-12-12-diagnostics-truth-and-roofline.md) M-08（参考档高 spp、不降噪）；`render.py` 补体积链路；半体素对齐单测（同提案 F-3.6.h） |
| **W-T2 引擎高精度参考** | 同一着色器开极限参数：数千步、64 步自阴影、关时域、全分辨率 | 分离**离散化误差**（步数 / 分辨率 / 时域）与**模型误差**（多次散射近似 / 相位） | 诊断提案 M-04（T2 污染） |
| **W-T3 物理不变量** | 体积白炉：反照率 1 的云 / 雾在均匀白环境中出射辐亮度 = 1；步数收敛性；昼夜连续性；室内雾环境光 = 0 | 接入 `pg-t3-white-furnace` 框架 | 无 |

**补充参考数据**：Disney 公开高精度积云 VDB 数据集可作为「标准云」，同时喂给引擎与 Cycles，专测云光照。Blender 5.x 天空纹理已支持多次散射，但模型不同于 Hillaire，只作参照不作真值。

**分项对账扩展**：新增 `cloud_transmittance`、`fog_inscatter`、`fog_transmittance`、`precip` 通道，与 Cycles 体积 AOV 逐项比对。

---

## 6. 提案 · 极致方向的架构级方案 A–F

### A. 环境辐亮度单一来源（Environment Radiance Provider）

- 把天空 / 云 / 雾 / 大气合成**一个**提供者，接口：
  - `sunTransmittance(worldPos)`（云 BSM + 大气透射）
  - `skyRadiance(dir, pos)`（带云）
  - `skyIrradianceSH(pos)`
- 全部消费者接入：延迟直接光、GI 表面缓存太阳项与 miss、屏幕探针 miss、SSSR miss、透明层、雾环境光、IBL。
- 一次解决 W1、W5；与 PRODUCT.md「单一能量守恒合成合同」一致。

### B. 统一参与介质体积（Froxel → 介质与光照体积）

- 同一张 Froxel 网格承载：雾 / 雨消光（雨量驱动能见度，远雨用介质表现）、局部光散射、**GI 辐照度注入**（与 M6 透明光照体积合并，不做两份）、天空可见度。
- 删除屏幕空间光束（W2）。

### C. 云：程序噪声 + 每步自阴影 → 体素 + 预计算光照

- 参照 Guerrilla Nubis³（SIGGRAPH 2023 Advances）：体素云 + SDF 空域跳步 + 1/16 时域分摊；可飞入云中，每步采样数显著下降。
- 每步 3–6 次自阴影 → 查低分辨率、分摊更新的世界空间「云光照体积」（光学深度 + 多次散射项），每步 1 次采样——按 Roofline 降成本的正确方向。
- 更进一步：多次散射项用学习模型预测（Deep Scattering 思路），训练数据由 W-T1 Cycles 生成，与[时域超分提案](2026-12-12-temporal-upscaling.md)的神经超分共用训练管线。

### D. 地表天气：全局标量 → 空间场

- 相机周围维护世界空间湿润 / 水洼 / 积雪 clipmap。
- 逐格积分：降雨暴露（复用 512² 降水遮挡图）、干燥（日照 / 风 / 遮蔽）、积水（遮挡深度图高度场凹处，而非噪声）。
- 材质改为物理模型：孔隙吸水变暗（Lagarde 结论）、水膜双层 BRDF；去掉随太阳方向变化的反照率与伪造闪光。
- GI 命中材质读同一张图。

### E. 天气状态物理化

- `WeatherController` 的手调时间常数 → 小型状态模型：温度 / 湿度 / 露点 → 云底高度；相对湿度 → 覆盖率；降雨率同时驱动云底暗度、雨消光、湿润速度。
- 「下多大雨」一个量一致地驱动云、雾、雨、地面。

### F. 性能闭环

- Roofline 成本卡给云 / 雾 / IBL 定 $T_{floor}$（云按纹理采样受限核算）。
- 按「采样次数 / 有效像素」优化：预计算光照体积、时域分摊、删光束、IBL 仅在覆盖率真正变化时更新。
- 文档所有「预算红线」替换为 $\eta$。

---

## 7. 提案 · 优先级判断与待决策

### 7.1 优先级判断（供详细设计参考，非排期）

| 方向 | 判断依据 | 依赖 |
|---|---|---|
| **A + 删除 W2 光束** | 改动面小、直接修正阴天 GI 的物理错误，并消除重复能量 | 无；与 M5–M6 正交 |
| **W-T0 / W-T3 真值** | 无前置，可先建立「天气画质可测」 | 无 |
| **B 统一参与介质体积** | 与 M6 透明光照体积目标重合，合并可避免两套实现 | M6 设计 |
| **W-T1 / W-T2 真值** | 体积类对标的主力 | 诊断提案 M-04 / M-08、`render.py` 体积链路 |
| **C / D / E** | 收益大但改动面大，属天气域重构 | 真值体系先就位 |

若进入实施，按 AGENTS.md 应在现有工作线下以模块卡推进；跨模块的 A / B 需配套 `design/` 文档。

### 7.2 待决策

| # | 事项 | 选项 |
|---|---|---|
| Q-W1 | 方案 A 进入详细设计的时机 | M4 后、M5 前 / 与 M5 并行 / M6 前 |
| Q-W2 | 屏幕空间光束去留 | 删除 / 仅作 Froxel 关闭时的降级路径 |
| Q-W3 | 云是否转体素路线（C） | 做可行性研究 / 暂缓，先做光照体积 |
| Q-W4 | 地表天气空间化（D） | 研究 / 暂缓 |
| Q-W5 | 天气真值门禁阈值口径 | 沿用 parity（JOD ≥ 9.5 / FLIP ≤ 0.05）/ 天气单独设阶段阈值 |

---

## 8. 开放问题：进入详细设计前需补的证据

| # | 项 | 最小验证 |
|---|---|---|
| U-W1 | 云在 52–92 km 是否另有大气透视（AerialPerspective）补偿 | L0：读 `EnvironmentResolvePass.ts` 云合成段与 AP 应用顺序 |
| U-W2 | 云 BSM 两级联覆盖范围是否足以覆盖 GI 表面缓存活跃区域 | L0：读 `CloudResources.ts` cascade extent 与 GI 窗口 |
| U-W3 | 有风时 IBL 云状态键实际变化频率 | L0：读 `clouds.key` 的构成；V1：记录 `weather.iblStage` 事实 |
| U-W4 | 1650 Ti 真实场景中天气各 Pass 耗时 | V1：`quick/run.mjs timing`（gi-lab / sky-weather-showcase） |
| U-W5 | 屏幕探针 / SSSR 的 miss 是否经由其他路径间接拿到云 | L0：追 `gi_screen_probe.ts` / `sssr_common.ts` miss 分支 |
| U-W6 | `foliage_weather.ts` 与 GI 命中材质的湿润一致性 | L0：读 `foliage_weather.ts` |

---

## 附录 A：关键常数清单

| 位置 | 常数 | 含义 |
|---|---|---|
| `clouds.ts:690-695` | 0.65 / 0.55 / 0.85 / 1.15 / 0.98 | 卷云直接 / 各向同性 / 环境 / 总量系数 |
| `clouds.ts:868, 891` | 40 m；72–145 m | 精细步长下限；云表层步长 |
| `clouds.ts:963-971` | 0.45 / 2.2 / 0.42 / 0.48 | 雨天云底变暗 |
| `clouds.ts:1023-1027` | 52 000 / 92 000 m | 远云淡出 |
| `clouds.ts:1123` | 350 | 月光下 IBL 光学厚度代替 |
| `EnvironmentResolvePass.ts:419, 503` | 0.72 | 雾中云影可见度抬底 |
| `light_shafts.ts:63` | 2.4 / 0.55 / 0.9 / 0.45 | 光束落点经验公式 |
| `volumetric_fog.ts:496, 526` | 0.45；0.55 | 多次散射阴影底 |
| `native_surface_weather.ts:336-345` | 0.52 / 0.84 / 0.62 / 0.24 | 湿润变暗 / 粗糙度 / F0 / 法线压平 |
| `native_surface_weather.ts:405-409` | 0.74 / 0.024 | 水洼变暗 / 粗糙度与 F0 |
| `native_surface_weather.ts:502` | 0.78 | 积雪遮蔽提升 |
| `WeatherController.ts:1105-1146` | 20 / 180 / 45 / 90 / 120 / 240 s | 湿润 / 干燥 / 水洼 / 积雪时间常数 |
| `precipitation.ts:84, 1176` | 32 768；4 | 粒子上限；局部光上限 |
| `PhysicalSkyIblResources.ts:20, 648` | 128；0.1 s | IBL 分辨率；云重渲染最小间隔 |

## 附录 B：外部来源

- sebh UnrealEngineSkyAtmosphere（含路径追踪对照）：https://github.com/sebh/UnrealEngineSkyAtmosphere
- Blender Volume Scatter 相位函数（HG / Fournier-Forand / Draine / Rayleigh / Mie）：https://docs.blender.org/api/main/bpy.types.ShaderNodeVolumeScatter.html
- Blender Sky Texture（多次散射）：https://docs.blender.org/manual/uk/5.0/render/shader_nodes/textures/sky.html
- Guerrilla Nubis³（SIGGRAPH 2023 Advances）：https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis%20Cubed.pdf
- Guerrilla Nubis, Evolved：https://www.guerrilla-games.com/read/nubis-evolved
- Disney 积云 VDB 数据集：https://disneyanimation.com/resources/clouds · https://github.com/datalad-datasets/disneyanimation-cloud
- UE5 Path Tracer（真值对照用途）：https://dev.epicgames.com/documentation/es-mx/unreal-engine/path-tracer-in-unreal-engine
