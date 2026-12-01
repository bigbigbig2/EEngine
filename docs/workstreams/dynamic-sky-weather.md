---
id: dynamic-sky-weather
state: current
verifies:
  files:
    - docs/design/eengine-dynamic-sky-weather-2026-12.md
    - docs/workstreams/dynamic-sky-weather-log.md
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/AtmosphereLutResources.ts
    - engine/src/render/environment/AtmosphereView.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/temporal/GpuRadiometryPass.ts
    - engine/tests/contract/atmosphere-lut.test.mjs
    - engine/tests/contract/physical-environment.test.mjs
    - engine/tests/contract/physical-sky-cache.test.mjs
    - engine/tests/oracle/atmosphere-hillaire-gpu.mjs
    - engine/tests/oracle/environment-optical-gpu.mjs
    - engine/tests/oracle/sky-radiometry-gpu.mjs
    - tools/gpu-oracle/registry.mjs
---

# 动态天空、体积云雾与全气象系统工作线

[设计](../design/eengine-dynamic-sky-weather-2026-12.md) · [日志](dynamic-sky-weather-log.md) · [现役着色链路](../domains/shading.md) · [体积云历史实测](../performance/clouds.md) · [验证体系](../VALIDATION.md)

## 状态（2026-12-01）

- **当前阶段：W1（动态物理大气底座与昼夜天体）已全部实现、集中验收通过并闭合（分支 `feat/dynamic-sky-weather`）；停在 W1 退出边界，等待用户确认后展开并开工 W2。**
- **W1 关键实测闭环**：
  - 上游固定：`sebh/UnrealEngineSkyAtmosphere`（MIT，commit `183ead5bdacc701b3b626347a680a2f3cd3d4fbd`）已入账 [来源账本](../porting/renderer.md) 及 `engine/src/render/assets/atmosphere/{source.json, LICENSE-UnrealEngineSkyAtmosphere.txt}`；旧 `shaders/atmosphere/lut.ts` 与 `assets/takram/`（16.05 MiB）已彻底删除。
  - 光学精度（NVIDIA Turing 真实 GPU vs CPU 双精度数值积分，4 组工况 × 5 方向）：`Transmittance` 最大相对误差 **0.84%**（≤ 1.5%），`SkyView` 最大相对误差 **2.34%**（≤ 5.0%），`AerialPerspective` 透射单调递减且散射随距离正增长，负对照（`solarEnabled=false` 严格归零、高雾霾直射衰减 `0.971` vs 理论 `0.969`）、昼夜连续扫描（`+5° → 0° → -6° → -15°` 无跳变、无 22° 人工光晕）、多 View 海拔隔离（2 m vs 4000 m 无串扰）全部通过。
  - 性能与显存（NVIDIA Turing GPU Timestamp）：稳态帧（0 次 World LUT / 0 次 SkyView）**0.062 ms**，动态太阳更新（仅 `WorldSkyView` + `SkyIrradiance` + View）**0.349 ms**，全量 4-LUT + View 首次重建 **0.651 ms**；显存由 `16.05 MiB` 降至 World `0.30 MiB` + View `0.41 MiB` = **`0.71 MiB`**（净降 **15.34 MiB / -95.6%**）。
- **已定全气象范围与执行拓扑（2026-12-01 用户确认）**：
  - 路线：**方案 A（RDR2 + MSFS/UE5 屏幕空间轻量化物理闭环）**，支持高于云底的雪山/高楼遮挡与海拔变化，放弃穿云；
  - **依赖拓扑**：`W1（已完成） → W2 → W3 → W4`，之后 **`W5（降水+遮挡图）` 与 `W6（闪电+曝光保护）` 并列解锁**，`W7（地表潮湿/积雪）` 依赖 `W5`；
  - **明确不做**：人工太阳/月亮光晕（22° 冰晶晕、附加镜头眩光）与彩虹（仅保留物理大气与 HG-Draine 自然 Mie 散射）；所有 Phase 2/3 特性关闭时保证 0 Pass / 0 显存 / 0 税。
- **下一可授权模块**：**W2 · 三段统一雾、太阳光束、`GlobalWindField` + 退役 `WeatherEndpoints`/`CloudDemand`**（待用户确认开工前展开 W2 详细实施卡）。
- **阻塞项**：无技术阻塞；按协作纪律停在 W1 出口等待下一模块授权。

## 模块表

| 阶段 / 模块 | 依赖 | 目标与设计 | 验收口径 | 实测链接 / 未测 | 提交 |
| --- | --- | --- | --- | --- | --- |
| **Phase 1 · W1**<br>动态物理大气与昼夜天体 | — | Hillaire 2020 4-LUT（World/View 隔离）+ 太阳/月亮/星空 + 176 B 扩展 ABI + `wind` 数据契约，切换全 10 个直接消费者并删除 16 MiB 静态 Takram LUT（[设计 §4](../design/eengine-dynamic-sky-weather-2026-12.md#4-模块-w1-端到端闭环详细设计下一可开工模块)） | [W1 卡](#w1动态物理大气底座与昼夜天体)（**已闭合**） | 6 组点名合同/单测 55/55；8 个真实 GPU oracle 全绿（0 GPU 错）；`sky-atmosphere` / `sky-clouds` 实景 0 错（数据见 `.local/validation/dynamic-sky-weather/w1/`）；旧 `weather-m3` 稀疏闭包帧 1 单像素波动属 W3 遗留旧云范畴 | `b85dc0ba` |
| **Phase 1 · W2**<br>三段统一雾、太阳光束、`GlobalWindField` + 退役 Endpoints/Demand | W1 | `GlobalWindField` GPU 落地；`160×90×64`（`0.5–300 m`）时域 Froxel（预留 `lightning_flash`）+ 全程解析双层指数高度雾（>300 m 接管）+ 可选 `1/4` Res 远景太阳光束；切换 Resolve/OIT/SSSR、删 `WeatherEndpoints`/`CloudDemand` 并从旧 `CloudView` 剥离 `fog_header()`；Sponza 验证光柱（[设计 §5](../design/eengine-dynamic-sky-weather-2026-12.md#5-后续模块依赖进入条件与待决点w2--w7)） | 待 W1 闭合后细化卡面 | 未测 | — |
| **Phase 1 · W3**<br>RDR2/MSFS 轻量化体积云与 2D 卷云 | W2 | `128³ RGBA` + `32³ RGBA` + `2D Curl` + `512² WeatherMap`、`1/4` Res `2×2` Bayer + HZB 截断 + 粗到细空跳 + HG-Draine + 3 阶多散射 + 云底冷蓝/暖地反光 + 预留云内闪槽 + 2D 卷云 + 2 级联 BSM，直接消费 W2 `GlobalWindField`（[设计 §3.3](../design/eengine-dynamic-sky-weather-2026-12.md#33-rdr2--msfs-屏幕空间轻量化体积云与-2d-卷云w3)） | 待 W2 闭合后细化卡面 | 未测 | — |
| **Phase 1 · W4**<br>统一天气状态机与综合展示验收 | W3 | `WeatherController`（0–24h / 预设融合 / 惯性演进 / 核心滑杆 + 物理覆盖），清理旧 50+ 底层旋钮；一次性升级 `sky-clouds` 为带建筑屋檐+远山+石板地面的综合场景（W4–W7 复用）并完成 Phase 1 1080p 性能收口（[设计 §3.4](../design/eengine-dynamic-sky-weather-2026-12.md#34-统一天气状态机与全局风场w1-契约--w2-风场落地--w4-状态机收口)） | 待 W3 闭合后细化卡面 | 未测 | — |
| **Phase 2 · W5**<br>防室内遮挡与 GPU 环绕降水（雨/雪/雨幕） | W4（与 W6 并列） | `PrecipitationOcclusionMap`（`512²` 独立低频正交 VG 深度，不依赖 GI）+ 32k–64k GPU 环绕雨丝/飘雪粒子 + 远景雨幕/雪帘/雨幡；Sponza 屋檐防穿帮验证；关闭时 0 Pass / 0 显存（[设计 §3.5](../design/eengine-dynamic-sky-weather-2026-12.md#35-防室内遮挡与-gpu-降水系统w5--phase-2)） | 待 W4 闭合后细化卡面 | 未测 | — |
| **Phase 2 · W6**<br>四位一体雷暴闪电与自动曝光保护 | W4（与 W5 并列） | `LightningDirector` + 激活 W1/W2/W3 预留闪电槽（0 布局返工）+ 云地分叉闪电弧 + `GpuRadiometryPass` `exposureHold` 防黑屏（A7）+ 雷声事件（[设计 §3.6](../design/eengine-dynamic-sky-weather-2026-12.md#36-四位一体雷暴闪电与自动曝光保护w6--phase-2)） | 待 W4 闭合后细化卡面 | 未测 | — |
| **Phase 3 · W7**<br>地表物理天气响应（潮湿积水涟漪与积雪） | W5 | 遵守 A8（0 新增 PSO 变体、0 额外 G-Buffer）：复用 `@group(1) @binding(12)` + 1 个 `OcclusionMap` 槽，融合雨水潮湿/积水/程序化涟漪（联动 SSSR）与坡度积雪/冰晶闪点 + `groundAlbedo` 反哺；Sponza 验证（[设计 §3.7](../design/eengine-dynamic-sky-weather-2026-12.md#37-地表物理天气响应w7--phase-3)） | 待 W5 闭合后细化卡面 | 未测 | — |

**跨模块锚点**（[设计 §2.3](../design/eengine-dynamic-sky-weather-2026-12.md#23-跨模块架构锚点w1w7-全程不得破坏)）：A1 分项变化键、A2 World/View 严格隔离、A3 距离域三段零重算边界（`0.5–300 m` Froxel / `>300 m` 解析双层高度雾 + Aerial）、A4 Rec.709 积分 → Rec.2020 预曝光输出、A5 单帧提交零回读与关闭零开销、A6 一次切换无双轨桥、A7 闪电曝光隔离、A8 W7 零 PSO 膨胀与 W5 不依赖 GI、**A9 忠实移植、WebGPU 等价替代与「高画质 × 高性能」四层权衡纪律**。任何模块欲改锚点必须先停问。

## 实施红线：忠实移植与「高画质 × 高性能」权衡纪律（W1–W7 全部强制适用）

- **复杂骨架必须移植/全阶段等价复现**：每张模块卡开工第 1 步先核读成熟上游一手实现（不限 HLSL/GLSL/C++，许可兼容源固定 commit SHA 并入账 [来源账本](../porting/renderer.md)），做逐阶段映射与对照 oracle，再落到 WebGPU 2026 WGSL/TS；WebGPU 缺失的底层特性用语义与画质等价方案替代，**严禁拍脑袋手写简陋土法**。
- **鼓励「视觉近无损 / 高性价比」的 AAA 性能换取**：高画质与高性能同等重要。在不掉出客观对照与观感底线的前提下，**卡内可自主实施经验证的高性能近似**（空跳、远景足迹 LOD 退场高频、光步进免高频侵蚀、低频/增量更新、解析替代积分、经精度审计的 `shader-f16`、LDS/带宽优化），用实测帧时证明收益。
- **有感知代价的取舍必须「显式分档 + 数据盈亏」，禁止暗中阉割**：若某项加速会带来肉眼可感知的画质妥协，**不得静默砍效果凑预算**，应量化「省下的 ms/MiB vs 画质变化」并沉淀为显式质量档位（`performance` / `balanced` / `quality`），让默认档稳守「1080p 高帧率 + AAA 观感甜点区」；凡导致脏灰、闪烁、鬼影或光柱断裂的劣化方案直接否决；唯有默认档穷尽上述手段仍无法同时达标时，才停问附对比图与 GPU 耗时由用户拍板。

## 验证纪律（所有卡通用）

- **施工中只做快检**：`npx tsc --noEmit -p engine`；`npm --prefix engine run build:test`；与改动直接相关的单测/合同测试逐个点名运行 `node tools/test-node.mjs --strict <文件>`；必要时跑 1 个定向 GPU oracle。每次快检预计 ≤ 2 分钟并设超时。
- **集中验收在整卡完成后执行一次**，仅运行本卡验收表所列条目；GPU 任务严格串行；严禁擅自运行 `npm test`、`npm run test:node`、`check:unit` 或通配测试（根 `AGENTS.md` 第 6 条）。
- 原始验证数据写入 `.local/validation/dynamic-sky-weather/<模块>/`；实测汇总写入 `docs/performance/`；日志仅追加结论与链接。

## 模块卡

### W1：动态物理大气底座与昼夜天体

- **整卡交付**：用户批准本卡开工后连续完成以下全部闭环，中途不停问、不分段交付，整卡 1–3 个提交：
  1. 固定 `sebh/UnrealEngineSkyAtmosphere`（MIT）上游 revision 并补充随包许可与 [来源账本](../porting/renderer.md) 条目；
  2. 实现 World 级 `AtmosphereLutResources`（`Transmittance 256×64`、`MultiScattering 32×32`、`WorldSkyView 192×108`、`SkyIrradiance 16×16`）与 View 级 `AtmosphereView`（`SkyView 192×108`、`AerialPerspective 32×32×32`），升级 `PhysicalAtmosphereUniform (176 B)` 支持动态光学参数（含动态 `groundAlbedo`）、昼夜月光/星空，预留 `aerial_start_distance_km`（W2 衔接）与 `lightning_sky_flash`（W6 衔接），并在 `PhysicalEnvironmentState` 中确立 `wind` 数据契约与 `windRevision`（供 W2 `GlobalWindField` 直接消费）；
  3. 一次性切换全部 10 个直接消费者（`opaque_directional_light`、`native_surface`、`PhysicalSkyIblResources`、`gi_world_environment` 及其 4 个 GI 消费点、`EnvironmentResolvePass`、`SssrRuntime`、`FogView`、`CloudView`/`WeatherEndpoints`/`native_transparency` 过渡适配、`FrameProgramLowering`/`FrameProgramBindings`/`ZeroGeometryEnvironment`）；
  4. 彻底删除旧 `shaders/atmosphere/lut.ts`（TSL 生成物）与 `engine/src/render/assets/takram/` 静态 16 MiB LUT 资产；
  5. 迁移并补齐单测、光学参考 oracle、昼夜连续性、多 View 隔离与生命周期检查，实测 W1 GPU Timestamp 与显存净变化。
- **目标**：建立全动态、低显存（`~0.71 MiB`）、World/View 隔离的物理大气与昼夜天体底座，让光照、IBL、GI、反射、云雾与后续雨雪闪电共享一套可实时动画的物理大气产品。
- **范围**：
  - **可改**：
    - `engine/src/render/environment/{AtmosphereLutResources, AtmosphereView, PhysicalEnvironmentState, PhysicalEnvironmentRuntime, PhysicalSkyIblResources}.ts`；
    - `engine/src/shaders/atmosphere/*`（新建 `hillaire_lut.ts` / `celestial.ts`，重写 `runtime.ts`，删除旧 `lut.ts`）；
    - 直接消费者的绑定与采样调用：`engine/src/shaders/{physical_sky_ibl, opaque_directional_light, clouds}.ts`、`engine/src/shaders/native/{native_surface, native_surface_lighting, native_transparency}.ts`、`engine/src/shaders/gi/gi_world_environment.ts`、`engine/src/shaders/sssr/sssr_intersect.ts`；
    - `engine/src/render/passes/EnvironmentResolvePass.ts`、`engine/src/render/reflections/SssrRuntime.ts`、`engine/src/render/gi/{GiSurfaceCache, GiWorldRadianceCache, GiScreenProbes, GiRoughSpecular}.ts`、`engine/src/render/environment/{FogView, CloudView, WeatherEndpoints}.ts`；
    - `engine/src/render/ViewRenderState.ts`、`engine/src/render/program/{FrameProgramLowering, FrameProgramBindings, ZeroGeometryEnvironment}.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/devtools/NativeScopeCatalog.ts`；
    - `engine/src/render/assets/takram/`（退役删除）、`docs/porting/renderer.md`、`engine/tests/**` 与 `tools/gpu-oracle/registry.mjs` 中对应大气/天空条目。
  - **只读复用**：`FrameGraph`、`PreparedComputePipeline`、`GpuBindGroupCache`、`NativeScopes`、`working_color.ts`（Rec.709→Rec.2020 与预曝光转换）。
  - **明确非目标**：不实现人工太阳光晕与彩虹；不重写 Froxel 雾/双层指数高度雾（W2）、不删 `WeatherEndpoints`/`CloudDemand`（W2）、不重写体积云（W3）、不做风场/雨雪/闪电/地表湿滑实现（W4–W7）。
  - **禁止改动**：OEGPACK / cooker、VG / VSM / NativeSurface 核心材质 ABI；如确需改动先停问。
- **前置**：

| 前置 | 归属 | 状态 | 解除证据 / 阻塞处理 |
| --- | --- | --- | --- |
| `core-features-and-limits` 下 `rgba16float` storage+sampled 与 `workgroupSizeZ ≥ 64` | 卡外（设备基线） | 就绪 | 已在 [WEBGPU.md](../WEBGPU.md) 与现役 `AtmosphereLutResources.ts:43-50` 验证 |
| 固定 `sebh/UnrealEngineSkyAtmosphere`（MIT）commit SHA 并核对算法常数 | 卡内 | **已完成** | 已固定 commit `183ead5bdacc701b3b626347a680a2f3cd3d4fbd`，登记 [来源账本](../porting/renderer.md) 及 `engine/src/render/assets/atmosphere/source.json` |
| 全气象架构设计与 W1 卡面获用户批准 | 卡外（用户评审） | **已批准并闭合** | 用户已授权开工并完成全量 W1 验收 |

- **卡内施工顺序（仅表达依赖，不产生中途停问或分段提交）**：
  1. 核对并固定 `sebh/UnrealEngineSkyAtmosphere`（MIT）算法细节与许可文件，建立 CPU 离线数值积分参考函数供光学单测/oracle 自对照；
  2. 扩展 `PhysicalEnvironmentState`（分项 `opticalRevision` / `celestialRevision`、动态光学与月亮/星空参数、176 B uniform 打包）并新建 `AtmosphereView`；
  3. 重写 `AtmosphereLutResources` 与 `shaders/atmosphere/{hillaire_lut, runtime, celestial}.ts`；
  4. 一次性切换全部 10 个直接消费者及 `FrameProgramLowering` / `FrameProgramBindings` / `ZeroGeometryEnvironment` / `RendererCore`，并删除旧 `shaders/atmosphere/lut.ts` 与 `assets/takram/`；
  5. 迁移并补齐合同测试、光学精度/昼夜连续性/多 View/生命周期 GPU oracle，跑 `sky-atmosphere` 与 `sky-clouds` 实机验收与 GPU Timestamp 记录。
- **集中验收**（整卡完成后单轮串行执行，预计总耗时 ≤ 10 分钟）：

| # | 验收条目 | 测量对象与硬门 | 判定入口与原始证据 | 预计耗时 |
| --- | --- | --- | --- | --- |
| 1 | 类型与合同单测：`npx tsc --noEmit -p engine`、`npm --prefix engine run build:test`、点名跑 `atmosphere-lut.test.mjs`、`physical-environment.test.mjs`、`physical-sky-cache.test.mjs` | 0 编译错误；全部断言通过（含 176 B ABI 布局、分项 revision、abort/retire 状态机） | `node tools/test-node.mjs --strict <逐个文件>` | ≈ 2 min |
| 2 | 光学精度与昼夜连续性 GPU oracle（更新/扩展 `environment-optical-gpu.mjs`、`sky-radiometry-gpu.mjs`） | 与离线参考对照：正午/日落（$3^\circ$）/高雾霾/高臭氧 4 组关键方向相对误差在允许带内（W1 第 1 步以离线参考校准冻结，目标 ≤ 5%）；0 NaN/Inf；太阳 $+5^\circ \to -15^\circ$ 昼夜月光/星空平滑无跳变；负控制（关闭多散射 / `solar_disabled=1`）按预期响应 | GPU oracle + 原始 JSON 落盘 `.local/validation/dynamic-sky-weather/w1/` | ≈ 2 min |
| 3 | 跨模块一致性与多 View 回归：`environment-m1-renderer-gpu.mjs`、`physical-sky-motion-gpu.mjs`、GI `gi-g2-sponza`（或 `gi-surface-cache`）与 `multi-view` | 0 WebGPU 校验错误；`PhysicalSkyIBL` 与 GI 天空 miss 能量对齐（同 `sky_ibl_scale`）；双 View 独立相机海拔与朝向 0 串扰；abort / device-lost / fence 释放无泄漏 | 定向 GPU oracle 串行执行 | ≈ 3 min |
| 4 | 实机示例与性能基线记录：Headless Chrome 加载 `/modules/sky-atmosphere/index.html` 与 `/modules/sky-clouds/index.html` | 0 控制台/WebGPU 错误、0 deviceLost；记录动态全更新与稳态（0 World LUT dispatch）GPU Timestamp 与大气显存净降（目标动态更新 ≤ 0.20 ms，稳态 View 更新 ≤ 0.08 ms，显存净降 ≥ 15 MiB） | 浏览器验收脚本 + 原始指标落盘 `.local/validation/dynamic-sky-weather/w1/` | ≈ 3 min |

- **退出**：
  - **通过**：验收 1–4 全部达标，旧 Takram LUT 与 `lut.ts` 已完全删除，[来源账本](../porting/renderer.md)、本工作线状态与[日志](dynamic-sky-weather-log.md)已更新。
  - **层内调优**：若日落地平线附近出现色带或 `AerialPerspective` 近处采样偏粗，卡内调整非线性映射指数或 slice 分布并复测条目 2、4，不另开卡。
  - **下一卡进入条件**：W1 提交闭合后，细化 W2 模块卡并获授权后进入 W2。
- **停问条件（遵循根 `AGENTS.md` 与锚点 A9）**：需要修改 OEGPACK/cooker 或材质/GI 核心外部 ABI；遇到 WebGPU 能力缺失且无画质等价替代；默认档在穷尽 A9 第三层近无损优化与合理分档后，仍无法兼顾帧时预算与 AAA 观感底线（需动核心阶段或下调硬门）；同一光学精度或性能问题尝试 3 种方案仍不达标（附对比图与实测数据）。

## 决策记录

- `2026-12-01` / `全局选型` / 选定方案 A（RDR2 + MSFS/UE5 屏幕空间轻量化物理闭环）、放弃穿云、Froxel 体积雾默认 `0.5–300 m` 并清理旧 `PhysicalWeatherInput` 底层旋钮 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `全气象顶层架构补齐` / 一次性纳入三阶段 7 模块（W1–W7）：补齐全程解析双层指数高度雾、双保险太阳光束、统一全局风场、俯视防室内遮挡图、GPU 环绕雨/雪与雨幕雪帘、四位一体闪电与 `GpuRadiometryPass` 曝光保护、以及 `NativeSurface` 零 G-Buffer 潮湿积水涟漪与坡度积雪；明确排除人工太阳光晕与彩虹 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `W1–W7 执行依赖与红线重构` / `GlobalWindField` 提前至 W1 契约+W2 落地、W2 预留 `lightning_flash` 并显式剥离旧 `CloudView` 对 `fog_header()` 耦合、W5 与 W6 解耦为均依赖 W4 并列解锁、锁死锚点 A8（W7 零 `NativeSurface` PSO 变体膨胀 & W5 不依赖 GI）、明确 Sponza 工程验收夹具与 W4 一次性升级综合展示场景 / [架构设计](../design/eengine-dynamic-sky-weather-2026-12.md)
- `2026-12-01` / `实施红线 A9` / 确立全工作线强制约束 A9（四层权衡）：核心骨架必须跨语言忠实移植/全阶段等价复现 + WebGPU 2026 等价替代，同时鼓励视觉近无损的高性价比 AAA 性能优化；有感知代价的取舍以实测数据沉淀为显式质量档位（`performance`/`balanced`/`quality`），禁止暗中阉割 / [架构设计 §2.3](../design/eengine-dynamic-sky-weather-2026-12.md#23-跨模块架构锚点w1w7-全程不得破坏)

## 待验证问题

1. **Hillaire 4-LUT 与离线参考的日落色带/误差带**：归属 W1，在 W1 第 1 步通过 CPU 离线数值积分校准误差带并写入条目 2。
2. **`t = 300 m` 处 Froxel、解析双层指数高度雾与 `AerialPerspective` 三段交接连续性**：归属 W2，W2 开工细化卡面时设计分界线连续性判例。
3. **`1/4` Res `2×2` Bayer 与 `1/2` Res `4×4` Bayer 在目标独显上的实机画质/帧时对比**：归属 W3，以本机 GPU Timestamp 与运动闪烁指标定默认档。
4. **`PrecipitationOcclusionMap` 栅格路径与暴风雪 TAA Reactive Mask 权重**：归属 W5，W5 开工前确定是复用 `VsmGeometryRaster` 还是独立极简深度 Pass。
5. **`NativeSurface` 地表潮湿/积雪动态分支对 PSO 冷编译与稳态帧时的影响**：归属 W7，实测确认采用动态 uniform 门控（0 额外 PSO）是否满足 ≤ 0.15 ms 目标。
