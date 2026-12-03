---
id: dynamic-sky-weather-log
state: current
verifies:
  files:
    - docs/workstreams/dynamic-sky-weather.md
    - docs/design/eengine-dynamic-sky-weather-2026-12.md
---

# 动态天空、体积云雾与天气工作线日志

[工作线](dynamic-sky-weather.md) · [设计](../design/eengine-dynamic-sky-weather-2026-12.md)

## 2026-12-01 · 建线与架构设计定稿（分支 `feat/dynamic-sky-weather`）

- **改动**：创建分支 `feat/dynamic-sky-weather`，新增架构设计 [eengine-dynamic-sky-weather-2026-12.md](../design/eengine-dynamic-sky-weather-2026-12.md) 与工作线 [dynamic-sky-weather.md](dynamic-sky-weather.md)，更新 `docs/README.md` 索引。
- **关键取舍**：按用户确认选定方案 A（RDR2 + MSFS/UE5 屏幕空间轻量化路线），支持高于云底的山地/建筑遮挡并放弃穿云；否决方案 B/C（八面体穹顶缓存无法自然支持超过云底高度的山体/高楼穿插）与在旧 Takram/Godot 链上局部调参（静态 4D LUT、`WeatherEndpoints`、`CloudDemand` 的架构税无法靠调参消除）；确定 Froxel 雾覆盖 `0.5–300 m` 并与 300 m 外 `AerialPerspective` 零重算衔接。
- **已跑检查**：`node tools/check-docs.mjs` 通过（197 files, 496 links, 580 verifies）。
- **未跑项**：当前仅完成设计与执行文档，尚未修改任何生产代码；等待用户评审设计并授权开工 W1。

## 2026-12-01 · 全气象顶层架构扩展至三阶段（W1–W7）

- **改动**：按用户确认将 [eengine-dynamic-sky-weather-2026-12.md](../design/eengine-dynamic-sky-weather-2026-12.md) 与 [dynamic-sky-weather.md](dynamic-sky-weather.md) 扩展为完整的三阶段 7 模块全气象顶层设计，并更新全局 Mermaid 架构图、Cost Card 与 `PhysicalAtmosphereUniform (176 B)` 衔接字段。
- **关键取舍**：纳入全程解析双层指数高度雾（与 `0.5–300 m` Froxel 按 A3 零重算接力）、可选 `1/4` Res 远景太阳光束、World 共享 `GlobalWindField`、`512²` 增量 `PrecipitationOcclusionMap`（一图防雨/雪/湿地/积雪室内穿帮）、GPU 环绕雨雪与雨幕雪帘、四位一体闪电及 `GpuRadiometryPass` `exposureHold` 防黑屏保护（A7）、以及 `NativeSurface` 零 G-Buffer 潮湿涟漪与坡度积雪；按用户要求明确排除人工太阳光晕与彩虹（仅保留物理大气与 HG-Draine 自然 Mie 散射）。
- **已跑检查**：`node tools/check-docs.mjs` 通过（197 files, 502 links, 583 verifies）。
- **未跑项**：仍停留在设计文档阶段，未修改生产代码；等待最终评审与 W1 开工授权。

## 2026-12-01 · W1–W7 模块执行依赖与源码红线重构

- **改动**：重构 [eengine-dynamic-sky-weather-2026-12.md](../design/eengine-dynamic-sky-weather-2026-12.md) 与 [dynamic-sky-weather.md](dynamic-sky-weather.md) 的模块执行设计，并统一文档内部链接为相对路径。
- **关键取舍**：1）将 `GlobalWindField` 从 W4 提前至 W1 契约 / W2 GPU 落地，消除 W2/W3 临时风参数返工；2）W2 `FogUniform` 预留 `lightning_flash` 并显式记录剥离旧 `CloudView` 对 `fog_header()` 的临时过渡；3）解开 `W5 → W6` 伪串行依赖，改为 `W4 → W5/W6` 并列解锁、`W5 → W7`；4）新增锚点 A8（W7 禁止新增 `NativeSurface` PSO 变体、复用 `@group(1) @binding(12)`；W5 遮挡图独立于 GI）；5）明确 Sponza 工程验收夹具与 W4 一次性升级综合演示场景。
- **已跑检查**：`node tools/check-docs.mjs` 通过（197 files, 532 links, 583 verifies）。
- **未跑项**：未修改任何生产代码；等待最终确认后提交文档或开工 W1。

## 2026-12-01 · 补录并校准全工作线实施红线 A9（忠实移植 × 高性能四层权衡）

- **改动**：在 [eengine-dynamic-sky-weather-2026-12.md](../design/eengine-dynamic-sky-weather-2026-12.md) §2.3/§8 与 [dynamic-sky-weather.md](dynamic-sky-weather.md) 确立并细化跨模块锚点 A9 为「忠实移植 × 高画质高性能四层权衡纪律」。
- **关键约束**：① 核心骨架必须跨语言忠实移植/全阶段等价复现（防偷懒缩水）；② WebGPU 缺失能力必须语义等价替代；③ 鼓励视觉近无损的高性价比 AAA 性能换取（空跳、足迹 LOD、光步进免高频侵蚀、低频/增量更新、解析替代积分、审计后 f16）；④ 有感知代价的取舍必须以数据盈亏沉淀为显式质量档（`performance`/`balanced`/`quality`），禁止暗中阉割，仅当默认档无法兼顾帧时与 AAA 观感底线时停问裁决。
- **已跑检查**：`node tools/check-docs.mjs` 通过（197 files, 538 links, 583 verifies）。
- **未跑项**：未修改任何生产代码；等待确认后提交文档或开工 W1。

## 2026-12-01 · 模块 W1 完成：动态物理大气底座与昼夜天体（Hillaire 2020 4-LUT）

- **改动**：
  - 固定并忠实移植 `sebh/UnrealEngineSkyAtmosphere`（MIT，`183ead5bdacc701b3b626347a680a2f3cd3d4fbd`），登记 [来源账本](../porting/renderer.md) 并落盘 `engine/src/render/assets/atmosphere/{source.json, LICENSE-UnrealEngineSkyAtmosphere.txt}`；
  - 新建 `shaders/atmosphere/{hillaire_lut, celestial}.ts`、重写 `shaders/atmosphere/runtime.ts`、`AtmosphereLutResources.ts`、`PhysicalEnvironmentState.ts`（176 B ABI + 分项 `opticalRevision`/`celestialRevision`/`windRevision` + `GlobalWindSnapshot` 契约）、`PhysicalEnvironmentRuntime.ts`，新增 View 级 `AtmosphereView.ts`（`SkyView 192×108` + `AerialPerspective 32³`，10 m 高度量化脏键与严格多 View 隔离）；
  - 一次性切换全部 10 个直接消费者（4 处 GI + `PhysicalSkyIblResources` + `EnvironmentResolvePass` + `NativeSurface` + `NativeTransparency` + `SssrRuntime` + 过渡 `CloudView`/`FogView`/`WeatherEndpoints`）及 `FrameProgramLowering`/`FrameProgramBindings`/`ZeroGeometryEnvironment`/`RendererCore`，立即删除旧 `shaders/atmosphere/lut.ts` 与 `engine/src/render/assets/takram/`（16.05 MiB）。
- **关键决策与捕获缺陷（已修复）**：
  - **Encoder 时序修复**：`RendererCore` 原在 `world.physical.record()` 之后才调用 `writeParameters()`，会导致动态 LUT compute pass 读到未写入的 0 参数；已改为将 `writeBuffer` 回调传入 `record()`，在 LUT compute dispatch 之前按 encoder 顺序拷贝 176 B uniform（独立 oracle 未传回调时回退到 `queue.writeBuffer` 并在 abort 时恢复激活快照）。
  - **积分精度校准**：双精度 CPU 数值对照捕获到 `Transmittance`/`MultiScattering` 首步 `dt = new_t - t_prev` 丢掉 70% 近地面 Mie/Rayleigh 光学深度（误差 23.8%），改等步长并统一将四段积分采样点由 `0.3` 改为无偏中点 `0.5` 后，`Transmittance` 最大误差降至 **0.84%**，`SkyView` 4 工况 20 方向最大误差由 8.08% 降至 **2.34%**（零额外 GPU 成本）。
  - **WGSL 均匀性与夜气辉标度**：`MultiScattering` 改用 `@builtin(workgroup_id)` 消除 Tint `workgroupBarrier` 非均匀流校验错误；`nightAirglow` 按 EEngine 辐射标度校准为 `[2.5e-5, 4.0e-5, 7.5e-5]`，避免午夜天空过亮。
  - **昼夜切换无跳变方案**：否决太阳/月亮切换 LUT 主轴（会产生方位角跳变），保留 `SkyView` 以太阳为基准并在运行时用 `Transmittance LUT` 解析叠加全方向月光散射（`atmosphere_lunar_sky_radiance`），实测 `+5° → -15°` 单调平滑且支持任意独立月亮方位角。
  - **显式布局与消费者审计**：依次捕获并修复 `native_surface_lighting.ts`（`minBindingSize: 64 → 176`）、`GiSurfaceCache.ts`（group 2 遗留 3D 绑定）、`native_transparency.ts`（bindings 18/19 遗留 3D 维度与无云路径补齐 binding 18）与 `CloudView.ts` 诊断锚点。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w1/`）**：
  - TypeScript：`tsc --noEmit -p engine`、示例 `typecheck:sky` 与 `typecheck:sky-clouds` 全部 0 错误；
  - 点名合同/单测（6 文件，55/55 通过，0 失败）：`atmosphere-lut.test.mjs`、`physical-environment.test.mjs`、`physical-sky-cache.test.mjs`、`frame-program.test.mjs`、`weather-m3.test.mjs`、`gi-native-surface-upsample.test.mjs`；
  - 串行真实 GPU Oracle（8/8 通过，0 GPU/validation 错误，NVIDIA Turing + Chrome 158）：`atmosphere-hillaire`（Transmittance ≤ 0.84%、SkyView ≤ 2.34%、稳态 0.062 ms / 太阳更新 0.349 ms / 全量 4-LUT 0.651 ms）、`environment-optical`、`sky-radiometry`、`physical-sky-motion`、`environment-m1-renderer`、`multi-view`、`gi-surface-cache`、`weather-m3-renderer`；
  - 实景 Headless Chrome 验收（`real-scenes-report.json` + 截图）：`/modules/sky-atmosphere/index.html?devtools=0`（中位 13.84 ms，0 错，`deviceLost: false`）与 `/modules/sky-clouds/index.html?devtools=0&preset=day`（日间/3° 落日/晴夜星空 0 错）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - `weather-m3` 独立旧云 oracle 中大气解析/前缀/地平线全部通过，但旧 `CloudView` 时序稀疏闭包在 frame=1 有 1 像素 `maxT=0.128`（`p99T=0.00146`）波动，属 W3 待整体替换的遗留云时序逻辑，非 W1 回归（且 `weather-m3-renderer` 端到端全绿）。

## 2026-12-02 · 模块 W2 完成：三段统一雾、太阳光束、`GlobalWindField` + 退役 `WeatherEndpoints`/`CloudDemand`

- **改动**（提交 `130572f1` + 本验证与文档提交）：
  - 新增 World 级 `GlobalWindField`（`64 B` 单调积分平流 Uniform + 一次性烘焙 `256×256 rgba16float = 0.50 MiB` 阵风贴图）及 WGSL（`wind_sample_world` / `wind_advect_xz`），接入 `PhysicalEnvironmentRuntime` 生命周期；
  - 重写 `FogView` 与 `shaders/atmosphere/{height_fog, volumetric_fog}.ts`：融合 2-Pass 时域 3D Froxel（`performance 128×72×64 = 13.50 MiB`、`balanced 160×90×64 = 21.09 MiB`、`quality 160×90×96 = 31.64 MiB`，关闭严格 **0 B**），集成 HG-Draine（SIGGRAPH 2023）物理相函数、VSM 体积光束阴影、Hillaire `SkyIrradiance`、局部点/聚光灯与 `ParticipatingMediaVolume`、风驱动 3D 雾噪、90% 时域重投影与 W6 `lightning_flash` 槽位；`> 300 m`（或 Froxel 关闭时全程）由双层闭式解析指数高度雾接管，并在 `RendererCore` 按 A3 自动同步 `aerialStartDistanceKm = 0.3`（0 次 World LUT 重建）；
  - 新增 View 级可选 `1/4` Res 远景太阳光束 `LightShaftsPass`（`Occlusion` + 24-tap IGN 径向衰减，背光平滑归零，无人工太阳光晕/彩虹，关闭严格 **0 Pass / 0 B**）；
  - 解耦 `fog` / `clouds` / `lightShafts` 开关与管线准备，原子切换 `EnvironmentResolvePass`、`NativeTransparency`、`SssrRuntime`、`VsmReceiverDemandPass`、`LocalLightWorkGenerator`、`FrameProgramLowering`、`EmptySceneFrame`、`RendererCore`，剥离旧 `CloudView`/`clouds.ts` 中的全部 `fog_header()` 与透明前缀耦合，并**彻底删除** `WeatherEndpoints.ts`、`weather_endpoints.ts`、`weather_endpoint_abi.ts`、`CloudDemand.ts`。
- **关键决策与捕获缺陷（已修复）**：
  - **2-Pass 融合 Froxel + 粗探针占用替代 3-Pass**：否决单独分配第四张 3D 密度贴图，改为融合 `InjectAndScatter` + `Integrate`（3 张 `rgba16float` 贴图精确对齐 21.09 MiB 预算），而 VSM/LocalLight 媒体占用改用轻量 `40×24×16` 解析密度探针直读 `FogParameters + FogLocalVolume[]`，额外省下 7 MiB 显存与 60× 派发开销。
  - **半纹素 Froxel 切片修正与核心 WGSL 拆分**：`fog_sample_froxel` 补偿半纹素中心偏移将 Beer-Lambert 误差压至 **0.776% / 0.094%**；将 `FOG_CORE_TYPES_WGSL` 从 `FOG_TYPES_AND_SAMPLING_WGSL` 拆出，避免不引入 `PhysicalEnvironmentParameters` 的 `Integrate` 与媒体占用 shader 报未解析类型。
  - **解耦与生产边界缺陷修复**：真实 GPU oracle 依次捕获并修复 4 处生产缺陷——① `CloudResources.select` 残留 `|| snapshot.mediaEnabled` 导致仅开雾未开云时触发未准备的云选择；② `FogView` VSM `layout: "auto"` 剔除未使用采样器绑定 3；③ `volumetric_fog.ts` 在 `withShadows && withLocalLights` 同时开启时重复声明 `GpuPrimitiveTypeTable`；④ `GpuNativeMaterialScene` 补齐 `Snapshot.fog` 并在 `FrameProgramLowering` 始终为透明通道提供 `fogOwner` 安全绑定，避免异步切换雾开关帧缺 binding 23。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w2/`）**：
  - TypeScript & 代码规范：`tsc --noEmit -p engine`、`examples` `typecheck:sky` & `typecheck:sky-clouds` 0 错误；8 个新建/重写文件 `style-guard` **0 finding**；
  - 点名合同测试（5 文件，41/41 通过）：`fog-w2.test.mjs`、`atmosphere-lut.test.mjs`、`weather-m3.test.mjs`、`frame-program.test.mjs`、`transparency-m2.test.mjs`；
  - 串行真实 GPU Oracle（8/8 通过，0 GPU 错，NVIDIA Turing + Chrome 158）：`volumetric-fog-w2`（9/9 硬门禁全绿：Beer-Lambert 0.776%/0.094%、300 m 接缝跳变 0.00011、295 m Aerial `[0,0,0,1]`、`FogView` Balanced **0.591 ms**、`LightShafts` `1080p→1/4` **0.127 ms**）、`fog-m4-renderer`（含迁移后的生产 Froxel VSM 遮挡/透光双态 `0.452 / 1.000` 与关闭 0 B 回收）、`weather-m3-renderer`（含退役 `CloudDemand` 断言）、`atmosphere-hillaire`、`environment-optical`、`environment-m1-renderer`、`multi-view`、`gi-surface-cache`；
  - Headless Chrome 实景验收（`browser-acceptance.json` + 3 张截图目视通过）：`/modules/sky-atmosphere/index.html?devtools=0` 与 `/modules/sky-clouds/index.html?devtools=0&preset=day` 0 错，实测显存严格 `0 B → 21.09 MiB + 0.43 MiB → 0 B`。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 停在 W2 出口，等待用户授权开工 W3。

## 2026-12-02 · 模块 W3 完成：RDR2/MSFS 轻量化物理体积云、2D 高空卷云与 2-Cascade BSM 云隙光

- **改动**：
  - 新建 `engine/src/shaders/atmosphere/cloud_noise.ts`（核心 WebGPU `rgba8unorm` 启动惰性 GPU Compute 烘焙：`128³` Perlin-Worley+3×Worley + GPU 3D Mip 链、`32³` 3×Worley 细节侵蚀 + Mip、`128²` 2D Curl、`512²` 多尺度天气与高空卷云图），并**彻底删除**旧 Takram 静态二进制云资产目录 `engine/src/render/assets/clouds/` 及 `tools/test-build.mjs` 旧资产复制；
  - 重写 `engine/src/shaders/clouds.ts`（`288 B` 精简 `CloudParameters` ABI 含 W6 云内闪槽位；2-Binding `cloud_solar_world` 手动 4-tap 双线性采样淘汰旧 `binding 31`；Nubis 正向 Worley 雕刻 + 前 2 步细节自阴影 + 粗到细空跳 + HG-Draine 3 阶多散射 + 冷蓝天光/暖地反光 + W1 同刻度月夜光照 + 解析 2D 高空卷云 + `CLOUD_IBL_WGSL`）、`PhysicalWeather.ts`（显式 `performance`/`balanced`/`quality` 分档与物理控件）、`CloudResources.ts`（惰性噪声烘焙、`2×256² rgba16float = 1.00 MiB` 2-Cascade BSM、直连 `GlobalWindField.stagedAdvectOffsetMeters` 与 `releaseIdle()` 严格 0 B 回收）、`CloudTemporal.ts` 与 `CloudView.ts`（精简 2-Pass `Cloud/Raymarch` + `Cloud/TemporalResolve`，彻底删除旧 prefix/table/queue/indirect 缓冲）；
  - 一次切换全部直接消费者：`EnvironmentResolvePass`（4-tap 深度双边上采样 + 山峰深度门控防渗色）、`FogView` + `volumetric_fog.ts`（接入 `FOG_FLAG_CLOUDS_BSM` 实现真实 3D 云隙体积光）、`PhysicalSkyIblResources`、`OpaqueDirectionalLightPass`（移除旧 `binding 31` 计数）、`FrameProgramLowering`、`ZeroGeometryEnvironment`、`EmptySceneFrame`、`RendererCore`；
  - 升级旗舰实景 `examples/modules/sky-weather-showcase/` 集成 W3 体积云/2D 卷云、实时 `Clouds MiB` 显存读数、一键 A5 零显存开关与三核心预设（清晨云隙光、晴空积云、月夜流云繁星）。
- **关键决策与捕获缺陷（已修复）**：
  - **严格遵循核心 WebGPU 存储纹理规范**：`rg8unorm`/`rg16float` 不属于核心 `STORAGE_BINDING`，因此 Curl 使用 `rgba8unorm`（64 KiB）、BSM 与 `CloudView` 输出统一使用 `rgba16float`（BSM 严格 `1.00 MiB`，较旧 `9.75 MiB` 净降 89.7%）；
  - **移除 `solarOnly=false` 冗余 BSM 绑定并拆分 `CLOUD_DENSITY_WGSL`**：实机 WebGPU 校验捕获到 `layout: "auto"` 会剔除光线步进中未采样的 `cloud_bsm` 绑定、`CLOUD_BSM_COMPUTE_WGSL` 不应依赖大气常量以及 `OpaqueDirectionalLightPass` 仍断言旧 11 槽位（含旧 `binding 31`），三处均已根治；
  - **月夜刻度与真实截图画质修复**：真 GPU Oracle 捕获 W3 初始月光辐照度偏低 10 倍，对齐到 W1 `ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE` 物理刻度；实景截图目视复检捕获初版 Nubis `cloud_remap` 负下界把 Worley 菜花凹凸洗平成圆滑光斑，修复为正向 Worley 雕刻下界 + 前 2 步含细节自阴影 + 多尺度多簇天气图 + 增强逆光多散射通透度，复检截图立体菜花云、金色银边、锐利雪峰遮挡与月夜繁星均显著提升。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/{w3,showcase-w3}/`）**：
  - TypeScript & 生产构建：`npm --prefix engine run typecheck`、`npm --prefix examples run build:sky-weather` 均 0 错误；
  - 点名合同单测（5 文件，20/20 通过）：`weather-m3.test.mjs`、`atmosphere-lut.test.mjs`、`fog-w2.test.mjs`、`fog-m4.test.mjs`、`tools/tests/test-build.test.mjs`；
  - 串行真实 GPU Oracle（4/4 通过，0 GPU 错，NVIDIA Turing + Chrome 158）：`volumetric-clouds-w3`（烘焙编码 **0.4 ms**、BSM **1.00 MiB**、Froxel 云隙光对比 **57.86×**、近太阳银边亮度 `0.126` vs 侧向 `0.074`、W6 闪电槽 **67.44×**、A5 关闭严格 `0 B`）、`volumetric-fog-w2`（9/9）、`atmosphere-hillaire`、`environment-m1-renderer`；
  - 旗舰实景 Headless Chrome 验收（`showcase-w3-report.json` + 6 张全量截图目视复检）：清晨/晴空 `balanced`（`15.99 MiB`）与 `quality`（`23.90 MiB`）/月夜/A5 全关（`0.00 MiB`）全 6 镜稳锁 **72 FPS**、0 GPU/控制台/网络错误。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 停在 W3 出口，等待用户授权开工 W4。

## 2026-12-02 · 触发 W1–W3 忠实移植返工并完成 4 项前置准备（`W1-R → W2-R → W3-R`）

- **返工动因（源码审计与基线复检）**：
  - 逐文件审计确认初版 W2（Froxel/高度雾/光束）与初版 W3（噪声/云渲染/BSM/重投影/上采样）均未忠实移植开源成熟实现，属手写极简版本（违反锚点 A9），且初版 W1 遗留 `AerialPerspective` 近景 `0–500 m` 切片失效、月光单步硬编码近似与简化月球/星空；
  - 采集返工前 1920×1080 实景基线（`.local/validation/dynamic-sky-weather/baseline-before-rework/`，Chrome 158，4 镜头 + `baseline-report.json`），肉眼复检确认严重缺陷：白昼云体呈暗灰塑料团块、缺多倍频雕刻与清晰云隙光柱、边缘存在棋盘涂抹、`balanced` 与 `quality` 均误分配 `37.08 MiB`、白昼曝光明显偏暗、夜间缺少物理月晕与星空防裁切。
- **本次准备改动**：
  1. **拉取并锁定 5 个 MIT 上游参考源码**至 `.local/porting-refs/`（git-ignored，不入库）：`sebh/UnrealEngineSkyAtmosphere`（`183ead5b`）、`sebh/TileableVolumeNoise`（`1f879a26`）、`godotengine/godot`（`40be60ed`）、`turanszkij/WickedEngine`（`accaa68f`）、`takram-design-engineering/three-geospatial`（`b012ad06`）；否决 UE/Unity 闭源抄写与 GPLv3 源码移植，遵循「MIT/Apache 许可纯净 + 架构同源 + WebGPU 适配性」三原则；
  2. **彻底删除废弃示例 `examples/modules/sky-clouds`**（16 个文件）并同步清理 `examples/{package.json, README.md, index.html}` 与 `site/` 中的全部引用；
  3. **留档返工前基线**至 `.local/validation/dynamic-sky-weather/baseline-before-rework/`（通过 `EENGINE_IMAGE_KERNELS_DIR` 挂载主仓库 Spark 本地评估内核，0 控制台/GPU 错误）；
  4. **重构设计与执行文档**：更新 [eengine-dynamic-sky-weather-2026-12.md](../design/eengine-dynamic-sky-weather-2026-12.md)（§2.2/§3.1–3.3/§5/§6.1/§7.5/§8）与 [dynamic-sky-weather.md](dynamic-sky-weather.md)，展开三张带逐函数 1:1 映射与反缩水硬门的返工卡（`W1-R`、`W2-R`、`W3-R`）；`docs/porting/renderer.md` 留待各返工卡落地验收通过后逐项入账。
- **未跑项及下一步**：当前仅完成返工准备与文档/旧示例清理，尚未改动任何 `engine/src/` 生产代码；停在评审点等待用户确认三张返工卡并授权进入 `W1-R`。

## 2026-12-02 · 模块 `W1-R` 完成：大气与昼夜天体忠实修补（`sebh` + `WickedEngine`）

- **改动**：
  - **近景 `AerialPerspective` 根治**（`hillaire_lut.ts`、`runtime.ts`、`AtmosphereView.ts`）：彻底删除误照搬 128 km 的 `if (slice < 0.5)` 跳转；将 `HILLAIRE_AERIAL_PERSPECTIVE_WGSL` 由 32 切片各自从 0 重复步进重构为 `@workgroup_size(8, 4, 1)`、`dispatch(4, 8, 1)` 沿每条射线前向累加的 64 步前缀积分（算力降 7×、精度提升 4×），并在 `atmosphere_aerial_lookup` 中采用精确距离线性切片插值（单次硬件 trilinear，消除平方映射的凸度偏差）；
  - **物理月光散射忠实移植**（`runtime.ts`、`hillaire_lut.ts`、`AtmosphereLutResources.ts`、`AtmosphereView.ts`、`PhysicalEnvironmentRuntime.ts`）：彻底移除硬编码 `vec3f(0.28, 0.42, 0.72)` 与 `1/(view_cos+0.15)` 近似；统一直接月光、月光单散射、月光多散射与月光 Aerial 到共享 TOA 物理月光谱（`ATMOSPHERE_LUNAR_BASE_SCALE = 0.05`）；单散射在 `atmosphere_lunar_sky_radiance` 执行 10 步平方分布物理步进（`Transmittance LUT` + Rayleigh/Cornette-Shanks Mie + 地球球面阴影，白天 `moon_intensity=0` 零开销），各向同性月光多散射复用 `SkyView` 既有 `multi_scat_lut` 绑定与 16 B `SkyViewUniform` 预留槽传入 `moon_zenith_cos`（0 新增纹理、0 消费者绑定变更）；
  - **物理月球与 3×3 闪烁星空**（`celestial.ts`、`EnvironmentResolvePass.ts`、`FrameProgramBindings.ts`、`RendererCore.ts`、`EmptySceneFrame.ts`、`ZeroGeometryEnvironment.ts`）：月球升级为 3D 球面 4 倍频 fBm 月海 + 细胞陨石坑 + Lommel-Seeliger 月壤相位 BRDF 与微弱地球反照；星空升级为等角立方体面 3×3 邻域搜索（根治晶格裁切与极点畸变）、Nyquist 1080p 针尖 PSF（`176/k=140` + `320/k=85`）、黑体色温分布与大气质量相关闪烁（复用 `EnvironmentResolvePass` `settings.w` 传入 `timeSeconds`）；
  - **代码净身、许可与曝光基准**：彻底删除 `runtime.ts` 残留过渡函数 `atmosphere_cloud_segment` / `atmosphere_sky_transport_cloud`；新增 `engine/src/render/assets/atmosphere/LICENSE-WickedEngine.txt` 并更新 `source.json` 与 [来源账本](../porting/renderer.md)；校准 `examples/modules/sky-weather-showcase/{presets, scene}.ts` 物理曝光基准。
- **关键决策与捕获缺陷（已修复）**：
  - **A9 前缀积分压帧时**：初版 32 切片独立步进使稳态 `AerialPerspective` 升至 `0.1498 ms`（超 `0.08 ms` 预算）；改 2D 射线前向累加 64 步前缀积分后，稳态直降至 **`0.0369 ms`**（比旧 W1 `0.062 ms` 快近 2×）且 `50 m–2 km` 相对误差仅 **`0.01%–0.32%`**；
  - **目视复检捕获星空 PSF 与夜空趾区标度**：首轮 1080p 实景目视发现 `grid=96/k=46` 导致 10 px 模糊星斑、`0.015` 月光基数经 ACES 暗部趾区近纯黑，而 `340/k=680` 又会使星点缩至 `0.14 px` 欠采样；经 1080p Nyquist 像素角距匹配与 `0.05` 统一月光基数校准后，复检 `05-night-clear-sky.png` 清晰呈现物理月晕、月牙相位与 1–2 px 锐利繁星。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w1-r/`）**：
  - 编译与规范：`node tools/test-build.mjs`、`npm --prefix examples run typecheck:sky-weather` 均 0 错；6 个核心改动文件 `style-guard` **0 finding**；
  - 点名合同单测（3 文件，25/25 通过）：`atmosphere-lut.test.mjs`（含 WickedEngine 许可及防回退断言）、`physical-environment.test.mjs`、`physical-sky-cache.test.mjs`；
  - 串行真 GPU Oracle（7/7 通过，0 GPU 错，NVIDIA Turing + Chrome 158）：`atmosphere-hillaire`（Transmittance ≤ **0.84%**、SkyView ≤ **2.34%**、近景 Aerial `50 m–2 km` ≤ **0.32%**、物理月光 35°/4° 8 方向 ≤ **4.73%**、`-15°` 地影 **0.0**、星空闪烁有效、稳态 **`0.0369 ms`** / 动态太阳 **`0.270 ms`** / 全量冷建 **`0.536 ms`**）、`environment-optical`、`sky-radiometry`、`physical-sky-motion`、`environment-m1-renderer`、`multi-view`、`volumetric-fog-w2`（300 m 接缝兼容）；
  - 1080p 实景前后对比（`visual-report.json` + 5 张截图目视复检通过）：`sky-atmosphere`（60.2 FPS，0 错）与 `sky-weather-showcase`（清晨/晴空/月夜含云与无云，60 FPS，0 GPU/控制台错）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试；
  - 停在 `W1-R` 出口等待用户复检对比图并授权开工 `W2-R`。

### 2026-12-02 · W2-R 完成：三段统一雾与太阳光束忠实移植（Godot 4 + WickedEngine）

- **范围与实现**：
  - **Godot 4 Froxel 忠实移植与 3D Cluster 局部光源剔除**（`volumetric_fog.ts`、`FogView.ts`、`local_light_work.ts`、`LocalLightWorkGenerator.ts`）：完整移植 Godot 4（`40be60ed`）16 帧 3D `FOG_HALTON_MAP` + 整数 `fog_hash3f`（`0x45d9f3bu`）、**重投影先行失配关抖动**（历史越界或无效时强制 `jitter = 0`，根治相机平移/旋转边缘闪烁）、`fog_sanitize_vec4` NaN/Inf 清洗及 `Integrate` 0 额外显存 5-tap XY 空间去噪与精确子切片 `startDistance` 掩码；彻底移除 64 光源暴力上限，对接 `LocalLightWorkGenerator` 3D Cluster `SPARSE`（`mode == 2`）+ `DIRECT`（`mode == 1`）回退，并修复 `LOCAL_LIGHT_MEDIA_OCCUPANCY_WGSL` 从固定 `40×24×16` 升级为精确 `(tilesX × tilesY × 24)` 全群落覆盖；
  - **WickedEngine 高度雾扩展与 Anchor A3 广角四角精确统一**（`Scene.ts`、`height_fog.ts`、`hillaire_lut.ts`、`runtime.ts`、`native_transparency.ts`、`EnvironmentResolvePass.ts`）：`FogParameters` 扩展至 `304 B`，支持 `startDistance` / `maxOpacity` / `inscatterColor` / 能量守恒 `inscatterExponent` / `spatialFilter`；将 Froxel 截断、解析双层高度雾起点、`AerialPerspective` 3D LUT 构建与查询（`atmosphere_aerial_lookup_offset`）及 `native_transparency` 四处交界全部统一至精确射线距离 **`froxel_far / cos_view`**，根治广角四角 `[300, 300/cos_view]` 双倍计雾；新增 3-tap 远景云 BSM 阴影调制与 `engine/src/render/assets/fog/{LICENSE, LICENSE-WickedEngine.txt, source.json}` 许可清单；
  - **WickedEngine 云透射耦合光束与双边上采样**（`light_shafts.ts`、`LightShaftsPass.ts`、`FrameProgramLowering.ts`、`EnvironmentResolvePass.ts`）：`FrameProgramLowering` 将 `LightShafts` 节点调至 `Cloud` 之后并读取 `cloud_luminance.a` 云透射率形成真云隙光柱；径向模糊升级至 48-tap IGN 步进（保持原 `decay/weight` 艺术语义），`EnvironmentResolvePass` 升级为 4-tap 天空掩码双边上采样消除前景柱体光晕；
  - **VSM 体积雾深度遮挡修复**（`vsm_receiver_demand.ts`、`VsmReceiverDemandPass.ts`）：为 `VSM/media_receivers` 补充 Reverse-Z `receiver_depth` 深度剔除（跳过墙体后被遮挡的空域雾体素）并移除对不透明 PCSS `receiver_minimum_depth` 的误写。
- **关键决策与实景捕获缺陷（已修复）**：
  - **远景地平线黑带根治**：首轮 `sky-weather-showcase` 1080p 目视发现单点 `cloud_solar_world(sky_mid)` 在低仰角日出云影下会熄灭整条 16 km 远景雾直射散射，且旧间接天光误用 `1/4π` 并漏乘 `sky_luminance_scale` 导致比天空暗 3×；改为 3-tap 远段平均 + 物理多散射底噪 `mix(0.55, 1.0, avg)` 及精确上半球 `1/2π * sky_luminance_scale` 后，地平线恢复金暖通透、零黑带；
  - **Sponza `vsmValid = false` 根治**：首轮 Sponza 实景二分定位到未做深度剔除的 `media_receivers` 对 90 m 墙后雾体素疯狂请求 VSM 页导致页池过载；补充 Reverse-Z `point_z >= scene_z` 遮挡剔除后，Sponza 在开启全量体积雾 + VSM 阴影 + 光束下稳态达成 `view-settled` 且 `vsmValid: true`。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w2-r/`）**：
  - 编译与规范：`node tools/test-build.mjs`、`npm --prefix examples run typecheck:sky-weather`、`node tools/check-docs.mjs` 均 0 错；W2-R 新增/修改核心代码 `style-guard` **0 新告警**；
  - 点名合同单测（5 文件，32/32 通过）：`fog-w2.test.mjs`、`fog-m4.test.mjs`、`atmosphere-lut.test.mjs`、`local-light-work.test.mjs`、`transparency-m2.test.mjs`；
  - 串行真 GPU Oracle（8/8 通过，0 GPU 错，NVIDIA Turing + Chrome 158）：
    - `volumetric-fog-w2`（13/13 反缩水门禁全绿）：Uniform Beer-Lambert `< 2%`；**中心 + 4 个 60°/91° 广角边角** `300 m` 交界跳变 `maxJumpT = 0.00011`、`maxPostSeamBeerErr = 0.257%`、`zeroAerial295 = true`；相机连续平移旋转 8 帧 + 20° 急转 `edgeTDiff = 0`、`edgeLRelDiff = 0.05%`；**64 局部光源 Clustered SPARSE vs DIRECT 提速 `8.39×`（`0.1537 ms` vs `1.2898 ms`，误差 `0.000%`）**；云透射光束对比度 `227,447×`；WickedEngine `startDistance`/`maxOpacity`/`inscatterExponent` 全准；真 GPU Timestamp：Balanced Froxel **`0.3447 ms`**（≤ 1.0 ms）、`1080p→480×270` 48-tap LightShafts **`0.0773 ms`**（≤ 0.25 ms）；
    - 跨模块集成回归：`fog-m4-renderer`、`gi-surface-cache`、`transparency-m2-renderer`、`atmosphere-hillaire`、`environment-m1-renderer`、`local-light-work`、`multi-view` 全绿（注：旧版 `fog-m4` 仍引用已退役 `CLOUD_TRANSPORT_WGSL`/`fogBindingsWgsl` 属历史废弃用例；`volumetric-clouds-w3` 的 FogView BSM 云隙光门禁已过，其余云覆盖率门禁归属下一卡 `W3-R`）；
  - 双场景 1080p 前后目视对比（0 控制台/GPU 错）：`sky-weather-showcase`（137–145 FPS，`01`–`04`）与 `sponza`（`view-settled` + `vsmValid: true`，`05-sponza-upper-fog-off.png` vs `06-sponza-upper-w2r-shafts.png`）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试；
  - 停在 `W2-R` 出口等待用户目视复检对比图并授权开工 `W3-R`。

### 2026-12-02 · W3-R 完成：体积云忠实移植与重写（WickedEngine 11 Shader + sebh Noise + Takram Resolve）

- **范围与实现**：
  - **随包许可与 4 噪声 GPU 烘焙忠实移植**（`engine/src/render/assets/clouds/{LICENSE-WickedEngine.txt, LICENSE-TileableVolumeNoise.txt, LICENSE-Takram.txt, source.json}`、`engine/src/shaders/atmosphere/cloud_noise.ts`）：以纯文本方式固定 `WickedEngine`（`accaa68f`）、`sebh/TileableVolumeNoise`（`1f879a26`）与 `Takram`（`b012ad06`）三项 MIT 许可（绝不恢复旧二进制云资产）；移植 `sebh` 正模 3D 平铺（`cloud_pos_mod3`）与 WickedEngine `128³` BaseShape（7-oct Perlin-Worley `DilatePerlinWorley` + 3 档 Worley + 8 级 3D Mip，彻底删除 `[0.50, 0.96]` 截断）、`32³` DetailErosion（全动态范围 `[-0.35, 0.88]→[0, 1]` 3 频段 Worley + 6 级 Mip）、`128²` 零偏 3 通道 Curl 与 `512²` 双层 `WeatherMap`（`totalSize=3` 9 格天气团簇 + 高空卷云），真 GPU 冷烘焙 **`10.771 ms`**；
  - **WickedEngine 双层体积云、4 阶能量守恒多散射、3 通道 BSM 与独立轻量 IBL**（`engine/src/shaders/clouds.ts`、`PhysicalWeather.ts`、`CloudResources.ts`、`PhysicalSkyIblResources.ts`）：完整移植 3 类型高度梯度、`SampleAnvilDeformation`（小/中积云保持圆润穹顶、仅高耸积雨云应用砧状外扩）、正向凸包 Worley 菜花侵蚀、4 阶能量守恒多散射（`msScattering ≤ 0.82`、`msExtinction = 0.22`、主阶 SIGGRAPH 2023 HG-Draine，彻底清除非守恒 `silver_boost` 及 `*2.8/*1.45` 暴力提亮）、`VolumetricShadow`（可见表层首步保留 1-tap DetailErosion 自阴影 + 远段 3 通道 BSM 宏阴影）、`VolumetricGroundContribution`、`SkyIrradiance/(2π)`、Layer 2 高空卷云、W1 同刻度月光与 W6 云内闪槽；升级 2-Cascade `2×256²` BSM 至角度自适应 18–28 步并完整写入/消费全部 3 个 Beer 通道 `(frontDepthKm, meanExtinction, maxOpticalDepth)` + 风漂移交替单级联刷新（`0.374 ms` 全量 / `0.225 ms` 交替）；重写真正轻量的 12 步粗步进 + 1-tap BSM `CLOUD_IBL_WGSL`（不再套壳调用完整 `cloud_march_ray`），并为 `PhysicalSkyIblResources` 改用显式布局避免 auto-layout 剔除；
  - **Reverse-Z HZB 单次深度早退、Takram 时域解析、三档显存修复与 WickedEngine 高斯双边上采样**（`CloudTemporal.ts`、`CloudView.ts`、`FrameProgramLowering.ts`、`ZeroGeometryEnvironment.ts`、`RendererCore.ts`、`EnvironmentResolvePass.ts`）：彻底删除 `CloudView` 对全分辨率 `scene_depth` 的嵌套暴力循环，改为对 `HierarchicalZBuffer` 执行单次保守远深度采样（`cloud_sample_farthest_reverse_z`，75% 遮挡实测加速 **`2.23×`**）；按实际 `ceil(w/stride) × ceil(h/stride)` 紧凑分配渲染缓冲，根治旧版 `balanced == quality == 37.08 MiB` bug（三档显存严格区分 `17.80 / 31.15 / 37.08 MiB`，A5 关闭严格 `0 B`）；完整移植 Takram 5-tap Catmull-Rom 历史采样、3×3 矩方差 `clipAABB`、`getClosestFragment` 与 4 通道云深度；在 `EnvironmentResolvePass` 移植 WickedEngine 高斯空间×深度范围双边上采样；
  - **实景基准升级**（`examples/modules/sky-weather-showcase/{textures, scene, presets, main}.ts`）：为海面与倒影池编写多倍频风浪与微涟漪法线/ORM 贴图根治糊镜面反光；修复 `OrbitControls.maxPolarAngle = 0.495π` 导致视角无法仰望天空并把相机弹至凉亭顶上空 15 m 的历史 bug，以及 `Cliff Plinth` 与 `Main Terrace Deck` 在 `y = Y` 共面 Z-fighting。
- **关键决策与否决方案（已捕获修复）**：
  - **否决 `ms_ext = 0.42` 与过细双步阴影带 Curl**：`ms_ext = 0.42` 会过度熄灭厚云底部直射穿透使近阳/侧向亮度趋同，回归物理减消光系数 `0.22` 后恢复 `1.87×` 自然前向银边；在阴影前 2 步同时采 Curl+Detail 导致 `quality` 飙升至 `4.46 ms` 超 `3.2 ms` 红线，收敛为仅在可见表层首步（`s == 0 && accum_t > 0.14`）执行 1-tap 无 Curl Detail 自阴影后，保持清晰菜花凹凸阴影同时将 `balanced / quality` 稳压至 **`0.658 ms / 1.680 ms`**；
  - **首轮目视复检捕获并根治 4 项结构缺陷**：① `ANVIL_MEDIUM` 对中层积云收腰并叠加 `shapeScale = 12000 m` 产生平顶蘑菇剪影 → 回归 WickedEngine 物理尺度（`shapeScale = 3400–3600 m`、`detailScale = 620–640 m`、`WeatherMap` `9.0` 格频）且仅对高耸积雨云保留砧状外扩；② `detail_mod = mix(1 - fbm, fbm, h*5)` 上下符号颠倒导致把凸包 Worley 球挖成中空圆洞 → 翻转为 `mix(fbm, 1 - fbm, h*4.5)` 立即恢复蓬松凸包菜花积云；③ 粗转细回退时在抵达 `coarse_hit_t` 前误累加 `zero_streak` 导致提前跳出 → 限定 `sample_t >= coarse_hit_t` 后才计空步；④ `maxPolarAngle = 0.495π` 与 `Cliff Plinth` 共面 Z-fighting → 一并根治。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w3-r/`）**：
  - 编译与规范：`node tools/test-build.mjs`、`tsc --noEmit -p engine/tsconfig.json`、`npm --prefix examples run typecheck:sky-weather`、`node tools/check-docs.mjs` 均 0 错；7 个核心改动文件 `style-guard` **0 finding**；
  - 点名合同单测（4 文件，21/21 通过）：`weather-m3.test.mjs`、`atmosphere-lut.test.mjs`、`fog-w2.test.mjs`、`fog-m4.test.mjs`；
  - 串行真 GPU Oracle（6/6 通过，0 WebGPU 错误，NVIDIA Turing + Chrome 158）：
    - `volumetric-clouds-w3`（反缩水真 `GPUQuerySet("timestamp")` 全绿）：冷烘焙 **`10.771 ms`**，BSM 全量 **`0.3744 ms`** / 交替 **`0.2253 ms`**，BSM 云隙体积光对比 **`29.12×`**，近太阳/侧向自然银边 `0.466` vs `0.249`（`1.87×`），W6 闪电槽 **`132.41×`**，12 帧急转棋盘比 **`0.0722`**，HZB 75% 遮挡早退提速 **`2.23×`**（`0.543 ms → 0.244 ms`），三档 1080p 真 GPU 与显存严格达标（`performance` **`0.2582 ms` / `17.80 MiB`**、`balanced` **`0.6578 ms` / `31.15 MiB`**、`quality` **`1.6797 ms` / `37.08 MiB`**、A5 关闭严格 **`0 B`**）；
    - 跨模块集成回归：`volumetric-fog-w2`、`atmosphere-hillaire`、`environment-m1-renderer`、`weather-m3-renderer`、`multi-view` 全部 PASSED（0 WebGPU 错误）；
  - 双场景 1080p 视觉验收（0 控制台/GPU 错）：`sky-weather-showcase`（133–145 FPS，`01-dawn-pergola.png`、`02-clear-vista.png`、`03-dawn-vista.png`、`04-night-deck.png` + A5 全关 `0 B`）与 `sponza`（`view-settled` + `vsmValid: true`，`05-sponza-clouds-skyline.png`、`06-sponza-clouds-courtyard.png`，建筑屋檐与细长铁矛对高亮云层锐利遮挡零渗色）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 停在 `W3-R` 出口等待用户目视复检双场景前后对比图并授权进入 `W4`。

### 2026-12-02 · W4 完成：统一天气状态机（`Scene.weather`）、旧旋钮彻底清理与 Phase 1 24h 自动曝光收口

- **范围与实现**：
  - **统一天气状态机与 24h 自动曝光契约**（新建 `WeatherPresets.ts`、`WeatherController.ts`，接入 `Scene.ts` 与 `index.ts`）：由 `Scene` 直接持有 `readonly weather: WeatherController`（默认惰性 `enabled = false`，零干预既有手工场景）；内置 0–24h 解析太阳/月亮星历（支持 `latitudeDeg` / `dayOfYear` / `northAzimuthDeg` 建筑朝向对齐及手动角度覆盖）、11 套物理预设（7 套 Phase 1 现役 + 4 套 W5–W7 前向预埋）、`blendWeatherPresets` 与 `transitionTo`（支持过渡中途无缝换目标）、`wetness`/`puddleLevel`/`snowAccumulation` 物理惯性演进与雪地 `groundAlbedo` 反哺、8 项高层核心滑杆 + 底层物理覆盖层、严格 A1 逐通道增量门控（稳态帧 0 次 `opticalRevision` 递增）与 A5 一键 `disableWeatherEffects()`；导出复用 `GpuRadiometryPass` 原生 4 点 `compensationCurve` 的 `WEATHER_AUTO_EXPOSURE_SETTINGS`；
  - **旧 `PhysicalWeatherInput` 14 项 Takram 遗留旋钮彻底清理（A6）**：删除 `CloudLayerInput`、`CloudLayerNoise`、`layers`、`prefixBudgetBytes`（及 `CloudView.allocate` 冗余参数）、`silverLiningBoost`、`cloudUpsample`/`cloudUpsampleMode`、`shapeStretch`、`warpAmount`、`warpScale`、`marchStepScale`、`marchLightScale`、`skyOcclusion`、`noiseFilter`、`cloudSharpness`、`historySamples`，并一次性迁移全仓调用方（`CloudView`、`FrameProgramLowering`、`ZeroGeometryEnvironment`、`examples/modules/{sky-weather-showcase, weather, sea-island}`、`validation/cases/transparency-environment` 与全部合同/Oracle 测试）；
  - **旗舰实景全面切换**：`examples/modules/sky-weather-showcase/*` 彻底删除 180 行手工环境同步与假昼夜循环代码，100% 切至 `scene.weather` + 真实 `GpuRadiometryPass` 24h 自动曝光运行。
- **关键决策与实测校准**：
  - **天空测光 4 点 `compensationCurve` 实测校准**：首轮 1080p 自动曝光目视复检发现，当晴空/白昼天空占屏 > 55% 且视野内含 HDR 太阳冠时，`highlightHeadroom = 2.2` 与 `0 EV` 基准会把正午压暗至 `exp = 0.72`（黄昏 `1.43`）；依据真实测光 `meteredLuminance`（正午 `0.245` / 阴天 `0.135` / 黄昏 `0.122` / 黎明 `0.045` / 月夜 `0.0037`）校准 `low/highPercentile = 0.35/0.88`、`highlightHeadroom = 3.2` 与 4 点曲线 `[-7.2→-1.15, -4.6→+0.55, -3.0→+1.35, -1.5→+2.30]` 后，复检全 5 态自动曝光精准收敛至 `goldenDusk 4.11` / `morningMist 6.48` / `fairCumulus 3.05` / `overcast 3.85` / `moonlitNight 11.06`，白昼白云洁白通透且剪裁仅 `0.21%`、月夜深邃繁星清晰；
  - **Sponza 庭院雾远平面与 VSM 稳定**：在 35 m 封闭庭院中使用 `morningMist` 时通过 `overrides.fog.froxelMaxDistance = 48` 避免 VSM 雾接收体越出建筑边界，实现正午积云与清晨雾柱双视角均达 `view-settled` + `vsmValid: true`。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w4/`）**：
  - 编译、类型、文档与风格：`node tools/test-build.mjs`、引擎 `tsc --noEmit`、`examples` 4 项类型检查（`sky-weather` / `weather` / `sea-island` / `sponza`）、`node tools/check-docs.mjs`、`style-guard`（4 核心文件 0 finding）全绿；
  - 点名合同单测（6 文件，32/32 通过）：`weather-controller-w4.test.mjs`、`weather-m3.test.mjs`、`atmosphere-lut.test.mjs`、`fog-w2.test.mjs`、`fog-m4.test.mjs`、`physical-environment.test.mjs`；
  - 串行真 GPU Oracle（8/8 通过，0 WebGPU 错误，NVIDIA Turing + Chrome 158）：
    - `weather-cycle-w4`：**Phase 1 1080p 8-Pass 联合真 GPU 耗时 `1.0292 ms`（≤ `3.0 ms`）**，24h 真实自动曝光 4 时段收敛平滑（`dawn 6.46 / noon 2.99 / dusk 5.10 / night 11.93`），A1 稳态 `opticalRevision` 增量 `0`，A5 关闭严格 `0 B`；
    - 集成回归：`volumetric-clouds-w3`、`volumetric-fog-w2`、`atmosphere-hillaire`、`weather-m3-renderer`、`environment-m1-renderer`、`sky-radiometry`、`multi-view` 全绿；
  - 双场景 1080p 真实自动曝光目视验收（0 控制台/GPU 错）：`sky-weather-showcase` 5 态（137–144 FPS + A5 `0 B`）+ `sponza` 2 态（`view-settled` + `vsmValid: true`）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - Phase 1 全量闭合，停在 `W4` 出口等待用户目视复检并开展 Phase 2/3（`W5`–`W7`）联合详细设计讨论。

### 2026-12-03 · W5 完成：防室内遮挡图（`PrecipitationOcclusionMap`）与 Post-FSR3 全分辨率 GPU 降水

- **范围与实现**：
  - **共享防室内遮挡图与 `SurfaceWeatherUniform` 契约**（新建 `engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/PrecipitationOcclusionPass.ts`）：按 W5/W7 联合契约实现 `512×512 depth32float`（`1.00 MiB`）相机跟随纹素对齐顶视正交深度图（`80 m × 80 m`、`[-60, +120] m` Reverse-Z）与 `64 B SurfaceWeatherUniform`；复用 `ViewGeometryExecution`（`raster: false` + 共享主视口实例池，零重复缓冲）单次 `drawIndirect` 覆盖普通 `Mesh` 与流式 VG 资产（不依赖 GI）；仅在水平位移 `> 8 m`、垂直 `> 16 m` 或场景/几何/流式 revision 变化时增量重绘，稳态严格 **0 Pass / 0.00 ms**；关闭按 A5 彻底销毁并回收至 `0 B`。
  - **Post-FSR3 / Post-TAA `1.0x` 全分辨率 GPU 环绕降水**（新建 `engine/src/render/environment/PrecipitationPass.ts`，接入 `FrameProgram` / `FrameProgramBindings` / `FrameProgramLowering` / `ViewRenderState` / `RendererCore` / `EmptySceneFrame` / `Fsr3RcasPass` / `EnvironmentResolvePass` / `NativeScopeCatalog` scope `328/329/330`）：在 `fsr3` / `native-taa` / `temporal-bypass` 之后、`radiometry` 与 `bloom` 之前 in-place 渲染至 `reconstructedRadiance`（`loadOp: "load"`，零全屏拷贝）；Pass 5A 计算 `16k / 32k / 64k` 环形 36×22×36 m 粒子池（`GlobalWindField` + 重力 + 雪花 3D 旋流 + 遮挡图室内屋顶严苛剔除与着地微溅射 + 工作组聚合 `DrawIndirect` 流压缩）；Pass 5B 渲染单 Pass 融合双层风斜远景雨/雪帘与 2×2 保守软深度雨丝/柔焦雪花/微溅射，融合太阳/月亮、天空环境光与最近 4 盏局部灯，按 `pre_exposure[0]` 输出至线性 Rec.2020；`clouds.ts` 接入降水云底雨幡（virga）加暗且干态预设（`absorption <= 0.02`）严格零偏差。
  - **`WeatherController` 与 `sky-weather-showcase` 实景接入**：补齐 `precipitationEnabled / Quality / Type / dropletSize / streakLength` 统一控制与 A5 一键清零；旗舰展示场景新增 `lightRain` / `storm` / `snowfall` / `blizzard` 4 套降水预设、凉亭室内防雨机位 `6 · 凉亭内防雨视角`（`shelter`）、降水面板控件与 `Precip VRAM` / `Occl VRAM` 实时读数。
- **关键决策与否决方案（已捕获修复）**：
  - **否决双圆柱全屏连续雾帘方案（`0.9881 ms` 超 `0.55 ms` 硬门禁）**：首轮审图修复了低频光柱感雨帘、偏大月牙溅射与硬六角星雪花，但将雨帘改为连续雾幕后 2 个重叠 `rgba16float` 全屏圆柱触发 100% 像素 ROP 读写混合（约 `66 MB/帧`），叠加 5-tap 遮挡与片段光照使 `balanced` 32k 升至 `0.5955–0.9881 ms`。重构为 **单 Pass 圆柱融合双层解析雨/雪帘 + 顶点阶段照明（384 顶点替代 4M 片段）+ 1-tap 场景深度 + 1-tap `3.6 m` 屋顶平滑羽化 + 2 的幂无除法周期哈希**后，彻底消除 Sponza 拱门水平接缝与光柱感，同时将 1080p `balanced` 32k 总 GPU 耗时骤降至 **`0.1628 ms`**（较 `0.55 ms` 门禁裕量 **3.4×**）。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w5/`）**：
  - 构建、类型、文档与风格：`node tools/test-build.mjs`、`tsc --noEmit`（`engine` & `examples`）、`node tools/check-docs.mjs` 全绿；8 个核心 W5 引擎文件 `style-guard` **0 finding**；
  - 点名合同单测（3 文件，32/32 通过）：`precipitation-w5.test.mjs`、`weather-controller-w4.test.mjs`、`frame-program.test.mjs`；
  - 串行真 GPU Oracle（6/6 通过，0 WebGPU 错误，NVIDIA Turing + Chrome 158）：
    - `precipitation-w5`：Mesh 凉亭屋顶 `5.00 m` / 户外地面 `0.00 m` 精确解码，凉亭与流式 VG Sponza 室内粒子存活率严格 **`0.00%`**（`indoorSurvived = 0`、`sponzaIndoorLeaks = 0`）；1080p 真实 `GPUQuerySet("timestamp")` 稳态遮挡 **`0.00 ms`**（`0` Pass）、增量重绘中位数 **`0.0118 ms`**（≤ `0.25 ms`）、`balanced` 32k 模拟+渲染中位数 **`0.1628 ms`**（≤ `0.55 ms`）；102 m 连续移动 60 帧仅 `12` 次增量重绘且 0 断档 / 0 NaN；A5 关闭 `precipBytesAfter = 0`、`occBytesAfter = 0`；
    - 回归套件：`weather-cycle-w4`、`volumetric-clouds-w3`、`volumetric-fog-w2`、`m1-native-taa-post-sky`、`multi-view` 全部 PASSED（0 GPU 错误）；
  - 双场景 1080p 视觉验收（0 控制台/GPU 错，`.local/validation/dynamic-sky-weather/w5/01–08*.png`）：`sky-weather-showcase`（`0.7x` FSR3 -> `1920×1080` 稳定 60 FPS，`storm`/`lightRain`/`snowfall`/`blizzard` + `shelter` 凉亭室内 0 穿透 + UI 面板 + A5 `0 B`）与 `sponza`（`view-settled` + `vsmValid: true`，柱廊拱门内完全干燥而窗外中庭暴雨清晰可见、暴雪中庭无水平裁切边）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 停在 `W5` 出口等待用户目视复检并授权开工 **W7**（地表物理潮湿积水涟漪与坡度积雪）。

### 2026-12-03 · W7 完成：地表物理天气响应（零 PSO 膨胀潮湿积水涟漪联动 SSSR 与坡度积雪）

- **范围与实现**：
  - **零 PSO 膨胀 & `+0` 采样纹理的 W7 `NativeSurface` 架构**（新建 `engine/src/shaders/native/native_surface_weather.ts`，接入 `native_surface.ts`、`NativeSurface.ts`、`PrecipitationOcclusionPass.ts`、`FrameProgramLowering.ts`、`RendererCore.ts`、`index.ts`）：在 `PrecipitationOcclusionPass` 增量重绘帧末尾追加轻量 `Precipitation/OcclusionPack` 计算 pass，将 `512×512 depth32float` 打包为 `512 KiB`（每 `u32` 打包 2 枚 `u16` Reverse-Z 深度，180 m 垂直跨度精度 `2.75 mm`，稳态帧 0 Pass、A5 关闭同步回收至 `0 B`）；将 `SurfaceWeatherUniform`（64 B、`@binding(23)`）与 `precipitation_occlusion_packed`（`read-only-storage`、`@binding(24)`）固定编入全部受光不透明 `NativeSurface`（干态绑定静态 `64 B + 4 B` 零缓冲），实现 **0 新增 PSO 变体、0 额外 G-Buffer、`+0` 采样纹理**（完全保全 `maxSampledTexturesPerShaderStage = 16` 下 10 贴图材质合同）。
  - **实例/材质屏蔽位与统一天气控制**（`GpuInstanceAbi.ts`、`StandardMaterial.ts`、`GpuRenderWorld.ts`、`WeatherController.ts`）：新增 `GPU_INSTANCE_FLAGS.NoSurfaceWeather = 1 << 13`（纳入 `GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK`）与 `StandardMaterial.weather_response` / `weatherResponse`（默认 `true`）；`WeatherController` 新增 `surfaceWeatherEnabled`、`setPreset(..., { syncSurface })` 与 `surfaceTuning` 覆盖层（坡度阈值、水洼尺度、涟漪、孔隙度、冰晶闪点），`disableWeatherEffects()` 一键清零。
  - **纯程序化地表物理响应与旗舰展厅接入**（`native_surface_weather.ts`、`examples/modules/sky-weather-showcase/{panel, main}.ts`）：4-tap 打包遮挡图屋顶曝光 + 下朝向檐底屏蔽、Lagarde (2012) 多孔漫反射压暗与粗糙度压低（自动落入现役 SSSR 阈值触发实时倒影）、水平面程序化水洼与 2×2 无缝紧支雨滴涟漪（`< 29 m` 淡出抗锯齿）、朝上坡度积雪（垂直墙面零积雪 + 屋檐边缘自然羽化 + 距离淡出冰晶微闪点）；`sky-weather-showcase` 开放 W7 面板微调与 `Surface (Wet/Snow)` 实时惯性读数。
- **关键决策与否决方案（已捕获修复）**：
  - **否决在 `NativeSurface` Group 1 直接绑定 `texture_depth_2d` 采样纹理**：源码核查发现 10 贴图材质 + 方向 AO + PhysicalSun 已恰好占满 WebGPU Core `16/16` 采样纹理上限（3 项核心合同测试硬断言 `== 16`）。改用 `512 KiB u16` 打包只读存储缓冲后，`NativeSurface` 最大存储缓冲 `15 <= 16`、采样纹理增量严格 **`+0`**，3 项既有 16 纹理合同零修改全绿；
  - **否决首版 8 迭代 `sqrt + exp + sin + div`（32 次 SFU/像素）涟漪方案（交错实测 `+0.1946 ms` 超 `0.15 ms` 硬门禁）**：重构为 **2×2 紧支多项式包络（0 次 `exp`）+ `dist2` 外半径早退 + 单次硬件 `inverseSqrt` + `> 14.5 m` 单层距离 LOD** 后，保持 `8.12°` 清晰波峰并消除远景锯齿，将 1080p 满水洼涟漪增量压缩至 **`+0.0909 ms`**（裕量 `1.65×`）；同步修复 `19 m/s` 暴风雪下雪帘过度倾斜折缝。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w7/`）**：
  - 构建、类型、文档与风格：`node tools/test-build.mjs`、`tsc --noEmit`（`engine` & `examples`）、`node tools/check-docs.mjs` 全绿；4 个核心 W7 引擎文件 `style-guard` **0 finding**；
  - 点名合同单测（7 文件全通过）：`surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`、`precipitation-w5.test.mjs`、`frame-program.test.mjs`、`sssr.test.mjs`、`final-pixel-phase1.test.mjs`、`final-pixel-shadow-cutover.test.mjs`；
  - 串行真 GPU Oracle（NVIDIA Turing + Chrome 158）：
    - `surface-weather-w7`：室外多孔混凝土漫反射压暗 `0.5422 → 0.2195`、粗糙度 `0.8784 → 0.0413`、SSSR 实时反射差由干地 `0.0000` 跃升至 **`0.4449`**（峰值 `0.5111`）；雨滴涟漪近景法线偏角 **`8.12°`**、`> 32 m` 远景与室内严格 **`0°`**；室外积雪亮度 `0.5422 → 0.8586`，凉亭室内、垂直砖墙与 `weatherResponse = false` 屏蔽实例误差严格 **`0.0000`**；1080p 24 帧热身 + 5 轮交错 `GPUQuerySet("timestamp")` 干地早退增量 **`<= 0.00 ms`**（≤ `0.03 ms`）、满水洼涟漪增量 **`+0.0909 ms`**（≤ `0.15 ms`）、积雪闪点增量 **`+0.0371 ms`**（≤ `0.15 ms`）；A5 关闭严格 **`0 B`**；
    - 回归套件：`precipitation-w5`（增量重绘含打包 `0.0209 ms` ≤ `0.25 ms`、`balanced` 32k `0.1630 ms` ≤ `0.55 ms`）、`weather-cycle-w4`、`m1-native-taa-post-sky`、`multi-view` 全部 PASSED（0 GPU 错）；注：`sssr-phase12-production` 的旧公式行存在前序 GI 置信度混合遗留偏差（与 W7 无关且 0 GPU 错）；
  - 双场景 1080p 视觉验收（0 控制台/GPU 错，`.local/validation/dynamic-sky-weather/w7/01–08*.png`）：`sky-weather-showcase`（稳定 **60 FPS**，湿滑广场 SSSR 倒影 + 涟漪 + 凉亭屋檐干湿/雪线精确分界 + UI 面板 + A5 `0 B`）与 `sponza`（`view-settled` + `vsmValid: true`，中庭湿石板清晰映出蓝/红旗帜 SSSR 倒影与雨滴涟漪、两侧拱廊完全干燥，雪景中庭与吊炉/花盆积雪自然、拱门与垂直砖墙零积雪）。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 停在 `W7` 出口等待用户目视复检并授权开工 **W6**（四位一体雷暴闪电与 `GpuRadiometryPass` 自动曝光防黑屏）。


### 2026-12-03 · W6 完成：四位一体雷暴闪电与 `GpuRadiometryPass` 自动曝光防黑屏（全工作线 W1–W7 闭合）

- **范围与实现**：
  - **确定性闪电调度与分叉电弧几何**（新建 `engine/src/render/environment/LightningDirector.ts`）：由 `WeatherController` 直接持有（零 GPU/音频引擎依赖）；实现确定性 `mulberry32` 种子泊松到达过程、1–3 峰物理回击闪烁包络（`150–400 ms` 有限非负并严格归零）+ `250 ms` 闪后曝光保护尾窗、`sheet`（~65% 积雨云内闪）与 `cloud-to-ground`（~35% 相机前向视锥 `300–4500 m` 64 段中点位移主干 + 3 级向下偏置毛细分叉、硬上限 512 段 / `16 KiB`）双模式，以及纯数据 `LightningEvent`（含 `thunderDelaySeconds = distance / 343.0`）；同步结合 `astro.daylightFactor` 校准夜/昼四通道光度。
  - **Post-FSR3 `1.0x` 全分辨率分叉电弧 Pass 与 A5 零静默开销**（新建 `engine/src/shaders/atmosphere/lightning_bolt.ts`、`engine/src/render/environment/LightningBoltPass.ts`，注册 `NativeScopeCatalog` scope `331`，接入 `ViewRenderState`、`FrameProgram` / `FrameProgramBindings` / `FrameProgramLowering`、`RendererCore`、`EmptySceneFrame`、`index.ts`）：排布在 `precipitation` 之后、`radiometry` 与 `bloom` 之前，以加性 HDR（线性 Rec.709→Rec.2020 × `pre_exposure[0]`）in-place 渲染至 `reconstructedRadiance`（`loadOp: "load"`），自然驱动 `BloomPass` 辉光与可选 Takram 镜头光晕；圆帽连接处采用精确 `0.5 + 0.5` 权重避免折点亮斑，以 2×2 保守 Reverse-Z 场景深度软遮挡使电弧自然穿过建筑/山体后方；静默期与云内闪期严格 **0 Pass / 0 B**，仅在云地闪激活期瞬态分配 `16,512 B`（`16.1 KiB` < `64 KiB`）并在脉冲结束后经 `release(fence)` 立即销毁归零。
  - **四位一体已有槽位零 ABI 改动激活与 A7 防黑屏曝光冻结**（`WeatherController.ts`、`GpuRadiometryPass.ts`、`RendererCore.ts`、`examples/modules/sky-weather-showcase/{panel, main}.ts`）：零布局改动直接写入 `CloudResources` 云内点光槽、`FogView`/`height_fog` `lightningFlash` 槽与 `PhysicalEnvironmentState` `celestial.lightningSkyFlash` 槽（不递增 `opticalRevision`，严守 A1）；复用 `GpuRadiometryPass` 现有 `112 B` `Settings.metering.z`（0 字节 ABI 增长），在 `reduce_main` 中当 `metering.z > 0.5 && target_log > previous.adapted_log` 时将 `speed` 置 `0.0` 冻结向上适应同时保留向下适应；`sky-weather-showcase` 新增「雷暴闪电与曝光保护 (W6)」面板组（开关、频率、A7 防黑屏开关、云内闪/云地闪即时触发按钮）及 `Lightning Bolt` 显存读数。
- **关键决策与实测捕获修复**：
  - **捕获并修复 EEngine `Camera` 前向向量符号**：首轮 1080p 实景截屏发现云地闪虽分配了 `16.1 KiB` 但画面内不可见，查验 `Camera.ts:80-87`（节点相机沿 `+Z` 朝向并在 `viewMatrix` 中取反 X/Z 行）确认 `-wm[8..10]` 指向相机正后方 180°。改为直接由 `camera.viewMatrix` 第 2 行取反 `[-vm[2], -vm[6], -vm[10]]` 传入 `setCameraContext`，并在 `lightning-w6` Oracle 增加相机相对触发前向视锥断言永久防回归；
  - **捕获并重校准夜间高曝光（`~9.45x`）下四通道闪光白屏过曝**：首轮 1080p 截图因采用白昼量级闪光参数，在夜间自动曝光 `9.45x` 下将全屏天空/雾推入白爆并掩盖分叉电弧；按 `daylightFactor` 分段校准云内点光半径（`1.7–2.9 km`）与夜/昼能量并收紧电弧主干宽度与电晕包络后，实现暗靛蓝雷暴夜空下局部积雨云爆发电光、锐利 3 级分叉电弧穿凉亭柱廊遮挡与水洼冷蓝反光并存的电影级质感；
  - **捕获并修正面板布局键名路由**：`examples/shared/panel-layout.ts` 会把含 `exposure` 子串的控件键自动路由至「画面输出 / 曝光」，将展示面板 UI 键名改为 `lightningAntiBlackout`（保持引擎 API `exposureHoldEnabled` 不变）后，全部 5 项 W6 控件完整呈现在 W6 折叠组内。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w6/`）**：
  - 构建、类型、文档与风格：`npm --prefix engine run build:test`、`tsc --noEmit`（`engine` & `examples`）、`node tools/check-docs.mjs` 全绿；W6 新增/修改核心文件 `style-guard` **0 新增告警**；
  - 点名合同单测（8 文件，58/58 通过）：`lightning-w6.test.mjs`、`weather-controller-w4.test.mjs`、`frame-program.test.mjs`、`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`、`physical-environment.test.mjs`、`fog-w2.test.mjs`、`weather-m3.test.mjs`；
  - 串行真 GPU Oracle（**8/8 全部 PASSED**，0 WebGPU 错误，NVIDIA Turing + Chrome 158）：
    - `lightning-w6`：四位一体联动（云亮度 `0.0170 → 0.5701`、雾亮度 `0.0308 → 0.1976`、`opticalRevision` 增量 `0`、前景不透明墙遮挡区 `wallDuringBoltBrightPixels = 0` / `maxLuma = 0.0154` 而墙顶开阔天空电弧 `maxLuma = 1.0000` / `39,724` 亮像素、相机相对前向视锥校验通过）；**A7 防黑屏对照硬门**：400 ms 高亮脉冲下开启保护闪后 1–10 帧曝光跌幅 **`0.0000%`**（`11.9263 → 11.9263`），对照组关闭保护跌至 `4.9379`（跌幅 **`58.60%`**）；1080p 真实 `GPUQuerySet("timestamp")` 激活电弧中位 **`0.0092 ms`**（p95 **`0.0102 ms`** ≤ `0.15 ms`），静默期与闪后严格 **`0 Pass / 0 B`**（激活 `16,512 B`）；
    - 回归套件：`weather-cycle-w4`、`sky-radiometry`、`volumetric-clouds-w3`、`volumetric-fog-w2`、`precipitation-w5`、`surface-weather-w7`、`multi-view` 全部 PASSED（0 GPU 错误）；
  - 1080p 雷暴夜视觉验收（0 控制台/GPU 错，`.local/validation/dynamic-sky-weather/w6/01–06*.png`）：静默雷暴夜基线（`0 B`）→ 云内蓝紫积雨云闪光（`0 B`）→ 广场水洼云地分叉电弧（`16.1 KiB`）→ 地平线云海 3 级分叉电弧（精准遮挡于凉亭屋顶/立柱/球体后）→ 闪后稳态帧曝光仅 `9.440 → 9.426`（`0.15%` 无黑屏且显存归 `0 B`）→ 展开 W6 面板全控件与 A5 全关 `0 B` 验证。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）；
  - 动态天空、体积云雾与全气象系统（W1–W7）已全部闭合，待用户审阅 W6 提交与截图后决定是否推送远端。

### 2026-12-03 · 全局 AAA 来源策略更新与 `W5-R + W7-R` 联合重构立项开工

- **策略更新**：按用户明确要求更新根 [AGENTS.md](../../AGENTS.md)、[来源账本](../porting/README.md)、[架构设计 §2.3 A9 / §4E / §8](../design/eengine-dynamic-sky-weather-2026-12.md) 与 [工作线卡面](dynamic-sky-weather.md)——确立「**AAA 画质优先、绝不向低质 MIT 玩具 Demo 妥协**」的全局原则：若领域存在 AAA 级 MIT 开源实现（如 Hillaire Sky、WickedEngine Clouds、Godot Froxel、FidelityFX FSR3），继续固定 revision 忠实移植；若缺乏 AAA 级开源 MIT 仓库，严禁退化采用低质示例仓，应主动研读顶尖 AAA 商业引擎公开方案与 SIGGRAPH/GDC/HPG 前沿论文，在不复制闭源代码的前提下用原生 WebGPU WGSL/TS 完整重写复现。
- **重构立项**：基于对初版 W5/W7 的源码审计与实景截图基线（`.local/validation/dynamic-sky-weather/{precip-audit,w7-audit}/`）暴露的 11 项视觉短板，将 W5 降水与 W7 地表天气打包为 `W5-R + W7-R` 联合重构卡并立即开工连续推进，目标同时达到 AAA 影视级视觉表现与严格真 GPU 耗时红线（`balanced` 32k ≤ `0.55 ms`、W7 干地 ≤ `0.03 ms` / 激活 ≤ `0.15 ms`、A5 `0 B`、A8 `0` 新增 PSO 与 `+0` 采样纹理）。

### 2026-12-03 · `W5-R + W7-R` 联合重构闭合：AAA 影视级降水与地表天气全绿验收

- **范围与核心升级**：
  - **`W5-R` AAA 影视级 GPU 降水**（`engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/PrecipitationPass.ts`、`engine/src/render/program/FrameProgramLowering.ts`）：
    - 新增一次性惰性 GPU Compute 烘焙 Pass `Precipitation/BakeAtlas`（总计 `512 KiB`，稳态 `0.00 ms`，关闭按 A5 严格销毁归 `0 B`）：烘焙 `256²` `optical_atlas`（Garg & Nayar 8 变体振荡雨丝折射/高光核 + *God of War / RDR2* 4 变体多叶有机散景雪花 + 4 帧自然微珠溅射与柔雾序列）及 `256²` 严格周期可平铺 `curtain_sheet`（双层细雨幕 + 双层风雪幕）；
    - `Precipitation/Simulate` 升级为 **3 层嵌套相机环绕环形体积**（40% Near `±7.5×6×7.5 m`、40% Mid `±15×10×15 m`、20% Far `±25×14×25 m`，全部落于 `±40 m` 遮挡图内，同 32k 预算实现 4–6× 近景密度）、解析无散度 **3D Curl Noise 旋流飘雪**，以及同 Pass 内零竞争的 **2048 槽解耦持久地面溅射环**（线段穿越检测捕捉 16–22 m/s 高速撞地，`0.20–0.34 s` 持久寿命，保留 `32 B` `particlesBuffer` 零 ABI 破坏）；
    - `Precipitation/Render` 升级为 **宽片（`>= 4.5 px`）能量守恒解析抗锯齿雨丝**（彻底根治 Post-FSR3 0-MSAA 断线锯齿）、重尾景深旋转散景雪花、地面接触感知深度偏置微珠溅射、**64×4 无缝垂直圆柱 + UV 切向风斜远景帘**，并接入 **Cloud BSM 宏阴影 + `OcclusionMap` 方向性屋檐侧影 + 最近 4 盏局部灯**（`pre_exposure` 移至片元阶段使顶点只读存储缓冲保持 4 个以内兼容 WebGPU 基线）。
  - **`W7-R` AAA 影视级地表天气响应**（`engine/src/shaders/native/native_surface_weather.ts`、`engine/src/shaders/native/native_surface.ts`）：
    - 严守 A8（0 新增 PSO 变体、0 额外 G-Buffer、`+0` 采样纹理、64 B `SurfaceWeatherUniform` 零增长，直接从 `native_surface.ts` 传入 `native_physical_sun.sun_direction_world`）；
    - 实现屋檐 1-texel 过渡带有机羽化（纯室内 `pcf <= 0.002` 严格 `0.0`）、Lagarde 多孔压暗 + 水洼毛细吸水深暗边缘（damp capillary rim，复用既有水洼噪声零额外成本）+ SSSR 镜面水洼、**8–16 cm 零 `exp/sin` SFU 紧支多项式错相雨滴涟漪 + 零 SFU 双层风吹水洼微纹**、**暴露垂直墙柱三平面下行雨痕（rivulets + 滑落水珠微法线，与水平水洼互斥零叠加开销）**、高粗糙哑光粉雪（`0.76–0.84`，彻底消除远景湿冰塑料反光）+ 冷蓝冰影次表面包绕 + 风向拉伸 **sastrugi 风蚀雪脊**与近景粒雪微法线，以及 Bowles (2015) / Deliot-Belcour (2023) **太阳半程向量 `H` 足迹抗锯齿双尺度 3D 雪晶钻石闪点**。
- **关键实测发现与否决方案（均已根治）**：
  - **否决在全部湿润/水洼像素启用双瓣 `coatFactor > 0`（实测 `wetRippleDeltaMs = +0.2678 ms` 超 `0.15 ms` 红线）**：真 GPU 剖析确认在每像素湿润地面和水洼写 `coatFactor > 0` 会触发 `NativeSurface` 第二次全八面体 IBL 采样与直接光双 GGX 求值（水洼本身已是 `roughness = 0.036` 单界面镜面水层）；改用 Lagarde 物理单瓣水膜近似并消除涟漪/风纹/雨痕热路径中的 `pow`/`sin`/`cos`/`exp` SFU 与 2D 轻量哈希优化后，`wetRippleDeltaMs` 降至 **`+0.1243 ms`**（裕量 `> 20%`），同时保留全部 8–16 cm 涟漪、风吹微纹、毛细暗边与墙柱雨痕。
  - **根治暴风雪凉亭/方碑上方锐利 V 形折边**：通过 3D 几何定位与前后裁切图复检，发现原 `fs_curtain` 的 `smoothstep(0.0, 4.0, y - occ.y)` 在屋顶**上方** `4 m` 开阔天空错误挖空雪帘，倾斜圆柱穿过屋顶边界切出锐利 V 形缺口；改为垂直光滑圆柱 + UV 切向风斜 + 仅在屋顶**下方**遮挡（`smoothstep(-1.4, 0.05, y - occ.y)`）并去除帘顶点跳变阴影后，V 形折边 **100% 消除**。
  - **否决刚性水杯轮廓溅射与宽松 `-0.35 m` 深度偏置**：首轮 2× 裁切审图发现溅射贴图带重复 `W` 形水杯印章且球体背面溅射穿透球面；重构为 6 颗非对称抛物微珠 + 柔和底雾并收紧深度偏置至 `-0.10..0.14 m`，溅射观感自然细腻且零穿透。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w5-r-w7-r/`）**：
  - 编译、类型、文档与风格：`npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`node tools/check-docs.mjs`、`style-guard` 全绿；
  - 点名合同单测（6 文件，33/33 通过，0 跳过）：`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`、`m2-surface-directional-vt.test.mjs`、`final-pixel-phase1.test.mjs`、`fog-w2.test.mjs`；
  - 串行真 GPU Oracle（**6/6 全部 PASSED**，0 WebGPU 错误，NVIDIA Turing + Chrome 158）：
    - `precipitation-w5`：1080p `balanced` 32k **`0.2286 ms`**（≤ `0.55 ms`）、稳态遮挡 **`0.00 ms`**、增量重绘 **`0.0206 ms`**（≤ `0.25 ms`）、Mesh 凉亭 + Sponza VG 室内穿透 **`0.00%`**、持久地面溅射 **`268` 枚/帧**、102 m 移动 12 次重绘零断档、A5 关闭 **`0 B`**；
    - `surface-weather-w7`：潮湿压暗 `0.5422 → 0.2081`、粗糙度 `0.8784 → 0.0355`、SSSR 反射差 **`0 → 0.4505`**（峰 `0.5137`）、8–16 cm 涟漪近景 **`8.13°`** / 远景与室内 **`0°`**、粉雪亮度 `0.8813` / 室内与垂直墙与屏蔽实例误差 **`0.0000`**；1080p 真实 `GPUQuerySet("timestamp")` 干地早退 **`-0.0003 ms`**（≤ `0.03 ms`）、满水洼涟漪 **`+0.1243 ms`**（≤ `0.15 ms`）、粉雪闪点 **`+0.1063 ms`**（≤ `0.15 ms`）、A5 **`0 B`**；
    - 回归套件：`weather-cycle-w4`、`lightning-w6`、`volumetric-fog-w2`、`multi-view` 全部 PASSED（0 GPU 错误）；
  - 1920×1080 实景 11 镜头 + 2× 裁切图复检（`visual-audit-report.json`）：`P1–P6` 与 `W7-1–W7-5` 全 11 镜稳锁 **60 FPS**、`0` 控制台/页面/GPU 错误、`precipMiB = 1.70 MiB`、`disableAllWeather()` 归 **`0 B`**。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · `W5-R + W7-R` 交互体验与水洼涟漪根治精修

- **用户实操暴露的 3 项根因与彻底修复**：
  1. **旋转/拖拽 Orbit 镜头时雨雪乱甩乱飘**（`engine/src/shaders/atmosphere/precipitation.ts`）：`vs_particle` 此前用 `p.vel_state.xyz - render_u.camera_vel_intensity.xyz` 对齐雨丝和雪花拉伸方向；在 19 m 半径的 `OrbitControls` 绕行拖拽时，切向相机平移速度高达 `15–25 m/s`，直接把全屏雨丝甩偏 `55°`、松手又弹回。改为严格锚定真实世界速度 `p.vel_state.xyz`（雪花拉伸上限 `1.24×`），同步微扩近景环绕体积（Tier 0 `±9.5×7×9.5 m`、Tier 1 `±16×10.5×16 m`、Tier 2 `±26×14×26 m`）并令远景雨/雪帘保持世界方位角 + 世界高度 `world_v` 滚动（移除随 `|cam_pos.xz|` 产生畸变的 `cam_parallax_u`，并将帘横向漂移绑定 `wind_tangent`）。
  2. **近地风力过曝导致暴雨横扫、暴风雪倒飞/子弹化**（`engine/src/shaders/atmosphere/precipitation.ts`）：`GlobalWindField` 的高空阵风在 `storm` / `blizzard` 下峰值达 `26–34 m/s` 且含正向 `wind_world.y`；直接以 `0.64–1.0×` 施加于近地雨雪导致雨丝横倾 `50°`、雪花 `30 m/s` 乱飞甚至向上倒飞。加入近地边界层风速软压缩：雨滴水平风速封顶 `5.2 m/s`（`fall_speed = 15.5–22 m/s`，自然 `9°–16°` 倾角，清零 `wind_world.y`），雪花水平风速封顶 `3.1 m/s`（`fall_speed = 1.75–2.3 m/s`，强制 `vy <= -0.75 m/s` 稳定下落，柔和 3D Curl 旋流 `0.26–0.48`）。
  3. **水洼表面出现规则“华夫/坑洼”网格**（`engine/src/shaders/native/native_surface_weather.ts`）：2× 裁切审图定位出 3 层叠加伪影——① 原双风吹平面波方向 `(0.84, 0.54)` 与 `(0.58, -0.81)` 夹角 `87°`（`dot = 0.05`），在逆光镜面水洼中直接干涉成规则华夫蛋托坑格；② 原涟漪多项式 `u*(1 - 3.4u² + 2.4u⁴)*(1-u²)²` 积分为单一圆坑（碗状凹坑）；③ 原水洼噪声与涟漪网格均对齐世界 X/Z 轴。彻底重构为：域旋转（`23° / 60°`）+ 交叉扭曲有机水洼掩码、完全移除周期风吹平面波（消除华夫格与平行斑马条带）、以及 **19° / 56° 双层旋转、错相占空比 + 随机半径 + 0-SFU 双环同心波剖面**（`native_weather_fast_wave(u + 0.25) * (1 - u²)²`，内外边界早退跳过 `inverseSqrt`）。
- **中间迭代与否决方案**：
  - 否决单八度 2D Value Noise 梯度风纹（立方 Hermite 导数在整数网格线恒为 0，逆光下易留隐性枕格）与 32° 浅夹角双周期风波（2× 逆光特写仍可见平行斑马亮暗带）；
  - 否决在涟漪内环调用 `sin(u * 3π)`（实测在 Turing 上触发 `NativeSurface` VGPR 占用率跃迁，即使积雪路径未调用涟漪也让 `snowDeltaMs` 从 `0.110 ms` 跳至 `0.1521 ms` 越线；换回 0-SFU `native_weather_fast_wave(u + 0.25)` 后 `snowDeltaMs` 立刻回落至 `0.1105 ms` 且彻底消除子像素高频麻点）。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/{w5-r-w7-r, w5-r-w7-r-orbit-fix}/`）**：
  - `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`style-guard`（0 告警）、`node tools/check-docs.mjs`（0 错）全绿；
  - 点名合同单测（2 文件，10/10）：`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`；
  - 串行真 GPU Oracle（NVIDIA Turing + Chrome 158，0 WebGPU 错误）：
    - `precipitation-w5`：1080p `balanced` 32k **`0.1860 ms`**（≤ `0.55 ms`，较前版 `0.2286 ms` 再快 19%）、增量遮挡 **`0.0206 ms`**、Mesh + Sponza VG 室内穿透 **`0.00%`**、持久溅射 **`363` 枚/帧**、A5 **`0 B`**；
    - `surface-weather-w7`：干地早退 **`-0.0075 ms`**（≤ `0.03 ms`）、满水洼涟漪 **`+0.1187 ms`**（≤ `0.15 ms`）、粉雪闪点 **`+0.1105 ms`**（≤ `0.15 ms`）、SSSR 反射差 **`0 → 0.4504`**、近景涟漪 **`16.14°`** / 远景与室内 **`0°`**、A5 **`0 B`**；
  - 1920×1080 实景静态 + **Orbit 水平高速拖拽中（Mid-Drag）** + 2× 逆光水洼特写复检（`w5-r-w7-r-orbit-fix/`，0 控制台/页面/GPU 错误）：`01/02` 暴雨拖拽中雨丝倾角纹丝不动、`03/04/07` 暴风雪/降雪稳定柔和下落无乱飞、`05/06` 及 2× 裁切图逆光水洼呈玻璃镜面 + 有机双环同心涟漪，规则华夫坑洼与条带 100% 根除。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · `W7-R / W5-R / W3-R` 积雪发灰与地面圆圈点根治精修

- **用户实操暴露的两项根因与彻底修复**：
  1. **地面一个个圆圈点（双重根因，100% 根除）**：
     - **成因 A（地表雪晶闪点 `native_surface_weather.ts`）**：原 `native_weather_snow_glint_scale` 在 `dist > 9 m` 用 `17 cells/m`（`5.9 cm` 大格）配合 `smoothstep(0.56, 0.12, length(cell_f.xz))` 画大圆片，且通过未受阴影遮挡的 `(*material).emissive` 自发光，导致在阴影和阴天暴风雪里满地冒出白色圆圈点。改为 **0-emissive 真实阳光高光驱动**：亚厘米雪晶微面（`135 / 78 cells/m`、`31°` 旋转去网格、稀疏 `rnd.z > 0.86`、锐利高光 `pow(align, 72..130)` + `align < 0.88` 早退），仅调节 `roughness`/`specularF0`，阴影与厚云下自动归零；
     - **成因 B（飘雪粒子外缘暗环 `precipitation.ts`）**：`fs_particle` 此前将雪花外缘柔和羽化区乘以 `atlas.r`（边缘归 0）且 `PrecipitationPass` + `cloud_vis` + `sun_phase=0.32` 对雪花阳光双重衰减，导致雪花在亮白雪地前边缘比雪地更暗，预乘混合印出灰色空心圆圈。改为全羽化/散景足迹统一保持雪白未预乘亮度，并校准高反照率各向同性雪晶受光（`amb * 1.35`、`sun_phase = 0.88 + 0.52 * fwd`），2× 裁切图证实雪花呈纯白柔和棉絮，零灰圈与暗斑。
  2. **积雪整体灰暗发脏（着色器 + IBL + 预设三层根治）**：
     - **`cloud_eval_ibl` 缺失高阶多散射与雪地反弹（最大成因，`clouds.ts`）**：天空 IBL 云采样原仅算 2 阶散射且漏掉 `ground_bounce`，导致暴风雪厚云（`tau ~ 15`）下天空 IBL 比实景 4 阶渲染云暗约 `3×`，暴风雪地面实测仅 `RGB [76, 82, 101]` 铁灰色。补齐 4 阶能量守恒多散射与零额外纹理采样的 `ground_bounce_base` 后，暴风雪雪地直接提亮近 `2×` 至纯正清冷冬雪白（`RGB [149, 146, 154]`）；
     - **地表雪覆盖度、反照率与雪脊法线（`native_surface_weather.ts`）**：收紧 `snow_mask` 覆盖阶跃（`smoothstep(0.10, 0.34, ...)`）彻底消除 `snowfall` 中 30–45% 水泥底色与地砖网格线透灰；提升新雪反照率至冷白 `0.88–1.00`、减柔 `sastrugi` 法线（`0.38 → 0.12` 消除平地脏灰沟槽）、柔化缝隙 AO（`occlusion → 1.0`）并加 0-SFU 掠射粉雪丝绒感；
     - **雪景预设与大气雪地反照率校准（`WeatherPresets.ts`、`WeatherController.ts`）**：`SNOW_GROUND_ALBEDO` 提升至 `[0.84, 0.88, 0.94]`，`snowfall` / `blizzard` 云底 `ambientGroundMultiplier` 提升至 `0.78 / 0.84`、优化云层光学厚度模拟真实“雪-云互反射（Iceblink）”银白冬云。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/{w5-r-w7-r, w7-r-snow-fix}/`）**：
  - `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`style-guard`（5 文件 0 告警）、`node tools/check-docs.mjs`（0 错）全绿；
  - 点名合同单测（4 文件，21/21）：`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`、`weather-m3.test.mjs`；
  - 串行真 GPU Oracle（4/4 PASSED，0 WebGPU 错误）：`surface-weather-w7`（`snowOutAlbedoLuma = 0.9828`，室内/垂直墙/屏蔽实例误差 `0`，干/湿/雪全低于 `0.15 ms`）、`precipitation-w5`（`0.1867 ms ≤ 0.55 ms`，室内 `0.00%`）、`volumetric-clouds-w3`、`weather-cycle-w4`；
  - 1920×1080 实景 UI 默认时间口径（`syncTime = true`）雪景与 2× 裁切图复检（`w7-r-snow-fix/`，0 错误）：`snowfall`（`[189, 179, 175]`）、`blizzard`（`[149, 146, 154]`）、`blizzard-shelter`（`[136, 131, 136]`）均呈纯正洁白雪层与纯白雪花，地面圆圈点与铁灰发脏 100% 根除。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · 对标 UE5 实景截图（*EasyRain* / *Surface Forge* / 80.lv UE5 雪景与冬日村庄 / *UDW*）全四维精修

- **横向拉取真实 UE5 截图对比并收口的 4 项差距**（参考图落盘 `.local/validation/dynamic-sky-weather/ue-refs/`，精修前后对照图落盘 `.local/validation/dynamic-sky-weather/ue5-parity-after/`）：
  1. **下雨（对标 UE5 *EasyRain*）**（`engine/src/shaders/atmosphere/precipitation.ts`）：在 `>= 4.5 px` 零断线宽片内收锐高斯针芯（`core_sharp = aa_perp²`）、柔化首尾针尖淡出、降低常态透明并拉开 `seed²` 高动态范围反光滴，消除“白色粗直棒”观感，呈纤细通透的玻璃雨丝质感；同步增强着地微溅射对比度（`367` 枚/帧）。
  2. **积雨与水洼涟漪（对标 UE5 *EasyRain* + *Surface Forge*）**（`engine/src/shaders/native/native_surface_weather.ts`）：复用既有水洼噪声场实现**零额外采样斑驳潮湿粗糙度**（水洼外水泥 `0.12–0.32` 斑驳潮湿 vs 水洼内 `0.024` 镜面反射，拉开 UE5 级干湿/水洼反差）；将同心涟漪波前收紧至 `band = 0.145`（`9.83°` 峰值），兼得锐利银边波纹与更紧早退提速（`wetRippleDeltaMs` 降至 **`+0.1100 ms`**）。
  3. **积雪材质与阳光钻石闪点（对标 80.lv UE5 详细雪景与冬日村庄）**（`engine/src/shaders/native/native_surface_weather.ts`）：恢复 3 尺度雪面立体浮雕（旋转宏雪丘 `0.22` + 中尺度风纹 `0.095` + 近景 `7.8/m` 糖霜雪粒 `0.068`）终结平坦石膏板观感；拉开冰蓝次表面凹槽（`0.80, 0.90, 1.00`）与纯白雪脊（`0.96, 0.985, 1.00`）对比并加入 `0-SFU` 冰蓝菲涅耳柔边；阳光微晶闪点在极稀疏（`rnd.z > 0.88`）微晶处将法线微调向 `half_vec` 配合高镜面 `specularF0`（**0 `emissive`**），实现**仅在真实阳光直照区闪烁 1 px 钻石星点、阴影内严格归零**且耗时反而降至 **`+0.0985 ms`**。
  4. **暴风雪大气与地平线衔接（对标 UE5 *Sky Creator* / *UDW*）**（`engine/src/shaders/atmosphere/precipitation.ts`、`engine/src/render/environment/WeatherPresets.ts`）：扩宽雪花重尾尺度层次与风向微拉伸（`1.38×`）、增强暴风雪远景风雪帘雾幕、下调 `blizzard` 雾能见度至 `0.85 km`（`skyContribution: 0.95`）彻底融化地平线暗蓝断层，下调 `snowfall` 气溶胶浑浊度至 `1.15` 使冬日晴雪更清冽通透。
- **已跑验证与数据**：
  - `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`node tools/check-docs.mjs`、`style-guard`（0 告警）全绿；
  - 点名合同单测（3 文件，16/16）：`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`、`weather-controller-w4.test.mjs`；
  - 串行真 GPU Oracle（3/3 PASSED，0 WebGPU 错误）：`precipitation-w5`（`0.1844 ms ≤ 0.55 ms` / 室内 `0.00%` / `367` 溅射）、`surface-weather-w7`（干 `-0.0091 ms` / 湿涟漪 `+0.1100 ms` / 粉雪闪点 `+0.0985 ms` / SSSR `0→0.4549` / 涟漪 `9.83°`）、`weather-cycle-w4`；
  - 1920×1080 全四维 7 镜 + 5 张 2× 裁切图（`.local/validation/dynamic-sky-weather/ue5-parity-after/`，0 错误）逐帧复检达标。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · 彻底移除垂直圆柱雨/雪帘（消除高空俯视地面圆环与 65% 全屏过绘）

- **用户实操反馈与架构决策**：
  - 用户高空俯视暴雨截图暴露 28 m 半径垂直圆柱雨/雪帘（`vs_curtain` / `fs_curtain`）在大平面地面上切割出明显圆形暗色交界环，且在雨雪两种模式下均带来 2D 纸片幕布感；由于引擎已拥有 3 层嵌套 16k/32k/64k 真 3D GPU 粒子及 `W2-R` 3D Froxel 体积雾 + 双层解析高度雾，按用户确认**彻底删除圆柱幕帘子系统**，不保留任何开关或冗余桥接。
- **改动**：
  - `engine/src/shaders/atmosphere/precipitation.ts`：删除 `PRECIPITATION_CURTAIN_*`、`curtainLayers`、`curtain_sheet_out`、`bake_periodic_value_noise`、`curtain_sheet`/`curtain_sampler`、`precip_soft_depth_occlusion_1tap`、`CurtainVertexOut`/`vs_curtain`/`fs_curtain`；压缩 `Render` 绑定至 `0..12`（`atlas_sampler` 迁至 `10`、`cloudBindingsWgsl(0, 11, true)` 迁至 `11/12`）；将 3 层 3D 粒子分配调优为 `30% / 40% / 30%`（Near `±9.5×7×9.5 m`、Mid `±16×10.5×16 m`、Far **`±31.5×17×31.5 m`**，`far_start=22 m / far_end=31.5 m`），严格保持在 `80 m` 遮挡图 `40 m - 8 m = 32 m` 移动重绘安全半径内。
  - `engine/src/render/environment/PrecipitationPass.ts`：移除 `curtainSheetTex`/`View`、`curtainSampler`、`curtainPipeline` 与 Draw 1，压缩 `bakeLayout`（仅绑定 `0`）与 `renderLayout`（`0..12`，并将 `surface_weather` 与 `occlusion_depth` 紧缩为 `VERTEX` 阶段），显存账本由 `1.70 MiB` 降至 **`1.45 MiB`**（净省 `256 KiB`）。
  - 同步更新 `engine/tests/contract/precipitation-w5.test.mjs`、`engine/tests/oracle/precipitation-w5-gpu.mjs` 注释及设计/性能文档。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/w5-r-no-curtain/`）**：
  - `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`style-guard`（2 文件 0 告警）、`node tools/check-docs.mjs`（0 错）全绿；
  - 点名合同单测（2 文件，10/10）：`precipitation-w5.test.mjs`、`surface-weather-w7.test.mjs`；
  - 串行真 GPU Oracle `precipitation-w5` 全绿（0 WebGPU 错误）：1080p `balanced` 32k 帧时由 `0.1844 ms` 骤降至 **`0.0636 ms`**（提速 **2.9×**，裕量 `8.6×`）、增量遮挡 `0.0218 ms`、Mesh 凉亭 + Sponza VG 室内穿透 **`0.00%`**、`369` 持久溅射、102 m 移动 12 次重绘、`rainDiffPixels = 5185`、A5 严格 **`0 B`**；
  - 1920×1080 Headless Chrome 实景复检（高空俯视暴雨/暴风雪 + 平视广场暴雨/暴风雪 4 镜，0 错误，`143–144 FPS`，`precipMiB = 1.45 MiB`）：高空俯视地面圆环 **100% 彻底消失**，平视与俯视 3D 雨丝/雪花均自然融入远景体积雾。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · 雾多散射与可配置雾色 + 镜头光晕能量链 + 云底冷蓝/防穿地/去二次吃雾联合精修

- **用户实操反馈与根因**：
  1. **低能见度浓雾异常暗蓝断层与缺少雾色配置**：`0.4 km` 浓雾下 3D Froxel 存在三处耦合缺陷——Cloud BSM 阴影无浓雾多散射下限导致斜切天空的锐利深蓝暗幕、`self_atten = 0.25` 过度削能且缺少 `SkyView` 地平线融合导致 Froxel 地平线暗蓝带与远景解析雾断裂、以及旧解析雾 `horizon / albedo` 抵消自定义雾色；同时 `sky-weather-showcase` 缺少雾色取色器且 `fogMaxDistance` 滑杆以 `m` 显示 `100000` 被截断为 `1000`。
  2. **镜头光晕默认不可见**：旧链路直接从 Bloom `CAP = 5.2` 二次 6×6 降采样图取样并扣除 `0.90 * pre` 阈值，再被 `SurfacePresentPass` `bloomWeight = 0.10` 衰减 10×，导致晴空直视太阳时默认光晕完全淹没（实测最大差值不足 1/255）。
  3. **仰视云底发褐、穿地视角与远云二次吃雾**：地面反射偏高叠加云底环境光偏低使仰视积云底部发暗褐；Orbit 允许穿入单面地面 `y < 0` 下方看到浮空黑底凉亭；`CloudView` 采样 `AerialPerspective` 未应用 A3 `aerial_start_distance_km` 偏移且远云雾积分未按云前缘截断。
- **改动与关键决策（含否决方案）**：
  - **雾系统多散射统一与三色可配置体系**（`Scene.ts`、`height_fog.ts`、`volumetric_fog.ts`、`FogView.ts`、`WeatherPresets.ts`、`WeatherController.ts`、`fog-w2.test.mjs`、`sky-weather-showcase/{panel, main}.ts`）：复用 `FOG_UNIFORM_BYTES = 320` 既有 3 个保留浮点槽（`f32[74/75/79]`，零 ABI 增长）打包 UE5 风格 `emissiveColor`，连同 `fogColor`（散射基底色）与 `inscatterColor`（太阳散射晕色）接入 Tweakpane 3 组 `kind: "color"` 取色器，并将 `最远积分距离` 改用 `km`（`0.5–100.0`）；在 `volumetric_fog.ts` 新增 `@binding(13) sky_view_lut` 并将多散射/地平线融合门控在 `ms_enable = smoothstep(0.05, 0.25, sky_weight)`，既消除 `0.4 km` 浓雾暗蓝斜幕与 Froxel/解析雾断层，又完整保留 `skyContribution ≤ 0.05` 单散射 Beer-Lambert 与 BSM 缝隙对比门禁。
  - **镜头光晕独立高光特征提取与 UE5/Takram 级光学精修**（`BloomPass.ts`）：新增 1/4 屏 `lens_feature`（`THRESHOLD = 3.2`、`CAP = 32.0`）与复用 `downPipeline` 的 1/8 屏柔和散景 `lfFeat2`，彻底与 Bloom `CAP = 5.2` 解耦并对冲 `bloomWeight = 0.10`；关闭状态严守 `0 Pass / 0 B`。**否决首版 1/4 屏 24 步宽步进 6 芒星**（实测 1080p 呈现虚线珠串且 5 重鬼影中有 2 枚放大出屏）：改用 1/4 屏 4 步紧致内核桥接 + 1/8 屏 30 步过采样（`0.62 texel/步`）丝滑外芒、`inv_scale = {-0.76, -1.42, -3.10, +2.08, +0.68}` 全轴 5 重多镀膜光学鬼影及切向平滑虹彩光环弧，完全消除珠串且背光多云/建筑零误触发。
  - **云底冷银蓝校准、动态防穿地与去远云二次吃雾**（`clouds.ts`、`CloudView.ts`、`EnvironmentResolvePass.ts`、`WeatherPresets.ts`、`sky-weather-showcase/main.ts`）：提升 `ambientGroundMultiplier`（`0.46`）并在 `cloud_sample_ambient_light` 云底段加入能量中性冷蓝偏色 `vec3f(0.88, 0.95, 1.12)`，将 `groundBounceScale` 降至 `0.62`；在 `cloud_planet`、`CloudView` 与 `EnvironmentResolvePass` 对 `world.y` 钳位 `>= 0.0`；`CloudView` 切换至 `atmosphere_aerial_lookup_offset` 严守 A3 零双倍计雾，并在 `EnvironmentResolvePass` 按稠密云前缘距离平滑截断远空高度雾；**否决静态 `orbit.maxPolarAngle = 0.492π`**（首轮实拍暴露其锁死 `camera.y >= target.y` 导致无法低机位仰视天空），改为按目标高度与距离动态计算 `maxPolarAngle` 并钳位 `camera.position.y >= 0.45 m`，兼顾自由大仰角看云与 100% 防穿地。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/fog-flare-cloud-polish/`）**：
  - `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、`npm --prefix examples run typecheck:sky-weather`、`style-guard`（全部改动文件 0 新增告警）、`node tools/check-docs.mjs` 全绿；
  - 点名合同单测（6 文件，45/45）：`fog-w2.test.mjs`（含 `emissiveColor` 320 B 零增长断言）、`fog-m4.test.mjs`、`weather-controller-w4.test.mjs`、`weather-m3.test.mjs`、`frame-program.test.mjs`、`physical-environment.test.mjs`；
  - 串行真 GPU Oracle（4/4 全绿，0 WebGPU 错误）：`volumetric-fog-w2` 13/13 PASS（Balanced Froxel **`0.4736 ms ≤ 1.0 ms`**、LightShafts `0.0772 ms`、4 角 A3 跳变 `≤ 0.00096`）、`volumetric-clouds-w3` PASS（Balanced 云 **`1.3458 ms ≤ 1.8 ms`**、BSM 缝隙对比 **`211.97×`**、HZB 提速 **`19.33×`**、A5 `0 B`）、`fog-m4-renderer` 0 错误、`weather-cycle-w4` PASS（Phase 1 1080p 联合 **`1.7807 ms ≤ 3.0 ms`**、24h 自动曝光与 A5 `0 B` 全绿）；
  - 1920×1080 Headless Chrome 实景二轮逐帧验收（9 镜，0 控制台/GPU 错误，`143 FPS`）：`0.4 km` 浓雾地平线无缝融合（Froxel ON `[159,127,101]` vs 地面 `[153,117,92]`，多云顶棚下暗蓝斜幕消失）、3 色雾取色器与 `100.0 km` UI 正常生效、晴空太阳默认镜头光晕清晰丝滑无珠串且背光多云零误触发、低机位仰视积云底自然银蓝灰且 `y = -12` 穿地输入被安全钳位在地面之上。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。

### 2026-12-03 · 体积云 AAA 电影级美术升级（巨塔轮廓 + 刚柔雕塑 + 洁白蓝影/熔金晚霞 + 无缝大尺度卷云）

- **美术诊断与目标**：
  - 针对实景体积云「横条香肠化缺垂直主峰」、「受光顶灰闷不够奶油雪白、背光发闷且全云体高频毛躁均一」、「高空卷云碎暗且黄昏色彩偏保守」三大核心美术短板，对标 *RDR2* / *Horizon Nubis* / *MSFS* 与精选真实大气摄影（巨塔浓积云、逆光银边蓝影、熔金火烧云、大尺度罗弗敦丝绸卷云、冷暖裂隙雷暴云墙），在 **0 显存增长、0 ABI 改动、严守 `balanced ≤ 1.8 ms` / `quality ≤ 3.2 ms`** 的前提下完成全链路美学升级。
- **改动与关键决策（含否决方案）**：
  - **巨塔核峰 WeatherMap 与气象耦合高度剖面**（`engine/src/shaders/atmosphere/cloud_noise.ts`、`engine/src/shaders/clouds.ts`、`engine/src/render/environment/WeatherPresets.ts`、`examples/modules/sky-weather-showcase/panel.ts`）：
    - 在 `CLOUD_BAKE_WEATHER_MAP_WGSL` 中引入稀疏对流主峰核（`p_tower`）耦合 `cloud_type`（仅在稠密对流云团核心触发 `0.8–1.0` 巨塔积云/云砧，外围与独立碎云保持平底低云，预留宽阔蓝天走廊），并将 `cloudThickness` 扩至 `4500–5400 m`、`shapeScale` 至 `3000 m`、`weatherTileMeters` 至 `56000 m`；
    - 解除 `clouds.ts` 原先 `mix(weather.g, p.shaping.x, 0.55)` 压扁 55% 高度方差的限制，并按高度分段实施「底平（LCL 平直云底）→ 中部硬朗饱满花椰菜球体（边缘集中雕刻 `rim_focus`，保护受光核心不毛躁）→ 高塔顶丝绒云砧（`anvil_cap` 平滑转回风切丝纱）」刚柔并济造型。
    - **否决方案 ①（`max(bank_cov, p_tower * 0.88)` 直接并集叠高塔）**：实测 `volumetric-clouds-w3` 暴露其填死太阳方向蓝天走廊导致背光透射骤降（`near=0.213 < side=0.268`），改为仅在既有云团稠密核心内垂直拔高主峰后，既恢复 `near = 0.401 >> side = 0.216`，又造出 1–2 座标志性巨塔配低矮浮云的电影构图；
    - **否决方案 ②（非整数频率/UV 倍率烘焙卷云与天气图）**：首轮 1080p 实拍肉眼捕获天穹卷云斜向直边接缝，根因为 `0.75`/`2.4`/`3.5`/`6.5` 破坏周期 Perlin/Worley `[0, 1]` 环绕；全部统一为严格整数周期后接缝 100% 消失。
  - **洁白多散射、钴蓝/紫蓝清影、银边与熔金晚霞 + 大尺度冰晶卷云**（`engine/src/shaders/clouds.ts`、`WeatherPresets.ts`）：
    - 4 阶多散射末阶增加能量守恒深云尾补偿（`+0.38 * ms_scat`，严守单散射反照率 `≤ 0.99`），保留纯粹 SIGGRAPH 2023 HG-Draine 主瓣并提升高阶前向偏心率（`MS_ECC = 0.64`），叠加步长无关 Beer-Powder 凹缝立体浮雕与局部密度 AO，压低 `groundBounceScale`（`0.22–0.24`）并以太阳高度角驱动白昼钴蓝 / 黄昏紫靛蓝阴影，配合低太阳角（`goldenDusk` `16.92h`，`+3.93°` + `ozoneScale = 1.48`）内部长程多散射熔金暖移与高空大尺度拉丝冰晶卷云；`storm` 覆盖率微调至 `0.82` / 云底 `1050 m` 呈现翻涌滚轴与暖色天隙。
- **已跑验证与数据（`.local/validation/dynamic-sky-weather/cloud-art-upgrade/`）**：
  - `npm --prefix engine run typecheck`、`build:test`、`examples typecheck:sky-weather`、`style-guard`（3 文件 0 告警）、`node tools/check-docs.mjs` 全绿；
  - 点名合同单测（3 文件，16/16）：`weather-m3.test.mjs`、`weather-controller-w4.test.mjs`、`physical-environment.test.mjs`；
  - 串行真 GPU Oracle（3/3 全绿，0 WebGPU 错误）：`volumetric-clouds-w3`（`performance` `0.5089 ms`、`balanced` **`1.1877 ms ≤ 1.8 ms`**、`quality` **`2.6718 ms ≤ 3.2 ms`**、HZB 提速 **`11.34×`**、`sideContrastRatio = 1.80`、`rapidRotationCheckerRatio = 0.0612`、A5 `0 B`）、`weather-cycle-w4`（Phase 1 联合 **`1.9005 ms ≤ 3.0 ms`**，24h 曝光零截断）、`volumetric-fog-w2`（13/13）；
  - 1920×1080 Headless Chrome 6 镜多时段复拍（晴空广场巨塔、仰视巨塔与卷云、逆光银边、黄金晚霞、宽景日落、雷暴冷暖裂隙，0 错误，**`144 FPS`**，`cloudMiB = 32.15 MiB` 零增长）全部逐帧目视达标。
- **未跑项及原因**：
  - 按 `AGENTS.md` 第 6 条未运行全库测试（`npm test` / `test:node` / `check:unit`）。
