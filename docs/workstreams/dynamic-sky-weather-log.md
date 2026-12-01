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
