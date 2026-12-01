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
