---
id: design/eengine-endgame-refactoring-plan-v2
state: current
verifies:
  files:
    - docs/design/eengine-endgame-architecture-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - tools/tests/diagnostics-gate.test.mjs
    - tools/tests/diagnostics-usgrf-ruler-v2.test.mjs
    - docs/workstreams/geometry-lod-coverage.md
    - docs/workstreams/geometry-streaming-convergence.md
    - docs/research/2026-12-12-diagnostics-truth-and-roofline.md
    - docs/research/2026-12-12-weather-and-environment.md
    - tools/diagnostics/gate.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/t1-seed-noise.mjs
    - tools/diagnostics/dynamic-coverage.json
    - tools/tests/diagnostics-reference-cost.test.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/oracles/t1-cycles/index.mjs
    - tools/diagnostics/oracles/t2-reference.mjs
    - tools/diagnostics/detectors/furnace.mjs
    - docs/VALIDATION.md
    - docs/performance/README.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSceneMaterials.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/gi/gi_world_environment.ts
    - engine/src/shaders/gi/gi_scene_query.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/tests/unit/m8-roofline-tail.test.mjs
    - validation/labs/pso-compile-attribution/replay.mjs
    - tools/diagnostics/verdict.mjs
    - tools/diagnostics/run.mjs
    - tools/diagnostics/quick/run.mjs
    - tools/diagnostics/viewing-geometry.json
    - tools/diagnostics/t1-judge-floor.py
    - tools/diagnostics/t1-variant-delta.mjs
    - tools/diagnostics/lib/gpu-clock.mjs
    - tools/diagnostics/lib/warm-l1.mjs
    - tools/diagnostics/warm-l1-check.mjs
    - tools/tests/diagnostics-warm-l1.test.mjs
    - tools/ecp/daemon.mjs
    - tools/ecp/gpu-lock.mjs
    - tools/diagnostics/dynamic-t1.mjs
    - tools/audit/shader-isa-audit.mjs
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/CaptureTaps.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/RenderTargets.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/tests/contract/tsr-v2-multiscale-oracle.test.mjs
    - tools/gpu-oracle/registry.mjs
  symbols:
    - tools/diagnostics/detectors/temporal.mjs#detectMotionShimmer
    - tools/diagnostics/detectors/furnace.mjs#detectClosedCavityFurnace
    - tools/diagnostics/oracles/t1-cycles/index.mjs#combineT1SeedEnsemble
    - tools/diagnostics/parity.mjs#parseParityArgs
    - tools/diagnostics/lib/roofline-model.mjs#evaluateSteadyRoofline
    - tools/diagnostics/lib/roofline-model.mjs#evaluateZeroWhenOff
    - tools/diagnostics/lib/roofline-model.mjs#evaluateAbba
    - engine/src/shaders/gi/gi_world_environment.ts#gi_environment
    - engine/src/shaders/gi/gi_scene_query.ts#GI_SCENE_QUERY_WORKGROUP
    - engine/src/render/environment/CloudResources.ts#BSM_EXTENTS
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
---

# EEngine 终局重构计划 V2 · 依赖、证伪与交付顺序

**本轮以[终局架构 V2](eengine-endgame-architecture-v2.md)的七个跨系统合同、六大支柱 `USGRF`（统一天空-云雾-GI 辐射场）与 `3-Pass Native TSR v2` 为设计依据。** 本文是全引擎重构的执行入口，统一维护 A–J 的状态、范围、依赖与退出条件。实测归[统一账本](../performance/README.md)。周次用于估算投入，节点以证据为准。

## 1. 当前状态与执行顺序

**`A / R0a / R0b / B` 与 `TSR-a0/a1` 已合入 `master`（`c7b279e9`），`USGRF` 六大支柱与 `Ruler-v2` 七大标尺加固已同步定型就绪；全线统一按用户确定的单工作树、单卡严格串行顺序在 `master` 上推进：`C → D → TSR-a（a2–a4）→ E → F → V3 → G → H（M5 → M7 虚像运动引导）→ I（M6 → TSR-b 终局闭环）→ J`。** 不拆并行工作树、不开并发 GPU 任务。接手只需读本节、对应施工卡和[验证入口](../VALIDATION.md)，旧实验按需查证。

| 进度 | 已有证据 | 下一责任与边界 |
|---|---|---|
| A 已按测量范围交付 | A1 `a7ad98eb` 集合与判定，A2 `c1cb4c06` 采集，A3 `bb1fd764` 参考与成本。见[适用域](#资格与适用域) | `T2` 重访失败交 C，P4 归属与唯一物理峰值交 D。动态表的 PASS 表示有测量证据，画质另判 |
| R0a / R0b 已闭合 | `941c5e28` 统一观看条件 `37.84 ppd`（Q13）；`R0b` 完成 `--ready-only` 首帧清理、`Q14` `hall,floor` `1024 spp` 双种子基线、`t1-judge-floor.py` 参考地板与反弹上限无截断验证、`Q16` 热会话 L1 代码及 `Q17` `32 ns` tick GCD 与逐段时钟防掩盖（见[§2.9 闭合记录](#29-r0--b-前置对标补强)） | `1024 spp` 单种子不降噪开焦散双种子互评 JOD `7.025/7.069`、FLIP `0.1014/0.1022`（`gateResolvable: false`），已由下方 `Ruler-v2` 落地 `combineT1SeedEnsemble`（`--seed-count K` 多子线性 `.f32` 集成）解决 |
| **B 已闭合（`b3995616`）** | B1 局部光基址/24-bit 跨切片/全消费者接收集合统一、B2 `C4` 分层无偏概率与双瓣控制变量/存活校验/RGB 分瓣闭合（`terms-check` 3 机位 + 4 负控全绿，`wgsl-identity` 0 Pass / 0 B）、B3 `GiLightGrid` 动态扩容 + Top-32/64 与尾池两层无偏 RIS 全部实机通过；`hall,floor` FLIP 降至 `0.1892 / 0.1966` | 当前唯一在途生产卡为 **C**（`SHaRC 2.0` 活跃压实哈希底座、联合空间脏位图、三级 `±161 m` World SDF、4C 命中材质队列与 `T2` 二次到访确定性复位）；C 闭合后串行进入 **D → TSR-a** |
| **时域超分 `TSR-a0/a1` 已合入（`c7b279e9`）** | [架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建)已定型 **3-Pass 单历史直出 `Native TSR v2`**（GTX 1650 Ti 预算 `~1.45–1.70 ms`）；`a0` 插桩（`Math.ceil` `18` 相、`taa.output / post_taa_hdr`、Scope `375`）与 `a1` 多尺度三臂 `T-SR0` 预言机（`final-pixel-tsr-baseline-matrix` / `final-pixel-tsr-v2-parity-matrix` + `family 6` + ISO 12233 斜刃 `MTF50/Overshoot`）已合入 `master` | 紧接 D 后在 `TSR-a` 一键跑 `a2` 实机基线并完成 `a3/a4` 3-Pass 移植（闭合 `R10/R12/Q12` 并冻结 `-1.58` MIP 偏置）；`H/M7` 交付虚像运动（`R9`）；`I/TSR-b` 闭合透明（`R5`）、60 FPS Cycles 瞬时快门视频与 `G-SR1` |
| **`USGRF` 六大支柱架构与 `Ruler-v2` 七大标尺加固已就绪** | [架构 V2 §3.3、§4、§5.2、§6.2–§6.3、§9.2](eengine-endgame-architecture-v2.md#52-usgrf-统一动态天空-云体-闪电-体积雾辐射场pillars-1--5)已通过 Turing 微架构占用率模型与 `65,536 spp` 蒙特卡洛积分定型 `USGRF` 六大支柱（双卡 `0.67×→1.0×` 整帧目标：1650 Ti **`7.72 ms / 129.5 FPS`**、2060S **`3.15 ms / 317.3 FPS`**，子系统显存净省 `-41.9 MiB`）；**`Ruler-v2` 诊断与标尺代码（`combineT1SeedEnsemble`、`--seed-count K`、`--require-judge`、`flipMedian`、`ContactAO` `4×` 与 `Scope 241` 下限去水分、`ReSTIR DI / Cloud / Fog / VSM / GI` 全系下限规则、`minModeledTimeCoverage`、`detectClosedCavityFurnace`、`source-map.json` 天气着色器联动）及 L0 负控单测（`diagnostics-usgrf-ruler-v2.test.mjs`）已就位，0 生产 WGSL 改动** | 按单树串行职责分步落入生产卡：**C**（`SHaRC 2.0` 活跃压实底座 + `L2 ±161 m` SDF + `SH-L2` 回灌）→ **E**（3 级 `16 m` 云 BSM + `64×64×16` 云光照体 + `0.06 ms` 零帧 `SkyCloudField` + `octFiltered` 天光-反弹解耦去 `63.97` 截顶 + `512²` 天气空间场 + `EnvDirect/MultiBounce` 闭合）→ **F**（`SHaRC 2.0` 快慢双窗 `T_95% = 1` 帧方差重置）→ **H**（`Merged-CWBVH-8` `WG=64` + 内联微缝弯曲法线 `AO_mb` 退役 `ContactAoPass`/`XeGtao*` + `HybridReflectionsRuntime` 分级反射）→ **I**（Froxel `(LocalGI, V_sky)` 耦合退役 `LightShaftsPass` + 同密度 OpenVDB 体积对标） |

**交接规则。** 本节维护进度和下一步，[资格矩阵](#a-的三段提交与资格矩阵)限定测量能支持哪些结论。§2.6–2.8 是 A 的历史记录。新发现直接记到最先能修复它的生产模块，避免在 R0 前置范围内累计后续专项。实测与原始收据分别归[统一账本](../performance/README.md)和 `.local/`。

**物理判定分辨率与 `T2` 适用域铁律（2026-12-13 加固）。**
1. **`1.0×` 物理对标口径**：B–H 各卡的光传输物理对标一律在 `renderScale: 1.0` 下执行。默认 `0.67` 的工具（如 `video-parity`）在 B–H 物理卡中显式传 `1.0`，而 `0.67` 超分重建误差与整帧盈亏单列在 `E − U` 层由 `TSR-a / TSR-b` 专责考核。将 `TSR-a` 置于 `E/F/G` 之前是为了先消除 `1.0×` 与 `0.67×` 共有的 `Q12` 凹映射暗化（`-4.3%`）、`R10` 同实例自遮挡失明及确定 `-1.58` MIP 偏置下的真实 VT 页压力。
2. **`T2` 严禁冒充 GI/反射物理真值**：`T2 (U)` 冻结世界累积 `pre_taa_hdr`，但上游 `SHaRC 2.0`、`GiScreenProbes` 与 `HybridReflectionsRuntime` 的自身历史、缓存状态与任何残余有偏近似仍原样保留在 `U` 中。因此 **`T2` 只能审判 `TSR` 重建器（`E − U`）**；GI、反射、微缝 `AO_mb`、动态天空云体、闪电与体积雾的物理正确性必须直接对 **`T0` 解析解、`T1` 多子线性集成 Cycles（`--require-judge --seed-count 8..16`）与 `T3` 封闭腔体多跳白炉（`detectClosedCavityFurnace`）** 判定。

**接入基线。** 当前工作树基线为 `c7b279e9`。接手时记录 HEAD、受影响文件实际内容、生成 WGSL 与产物指纹。缺少合格速度、亮度、计时或内存信号时，涉及该信号的决策保留待验证。文中 `文件:行` 落笔前按符号复核，失配的行号不作为证据。

| 次序 | 交付闭环 | 主要依赖 | 先做的理由 | 进入下游所需结果 |
|---|---|---|---|---|
| A / R0 / B | 可信对照、判定档校准与无偏光源集合 | 已于 `c7b279e9` 闭合 + `Ruler-v2` 就绪 | 建立无偏局部光集合、观看几何、`32 ns` 计时自证与完备 Roofline/多子集成标尺 | Q1–Q17 与 `Ruler-v2` 标尺已就绪 |
| C | `SHaRC 2.0` 压实缓存底座、`L2 ±161 m` SDF、4C 命中材质与 `T2` 复位 | B 已闭合光表、`Ruler-v2` | 先消除 `262,144` 全表盲扫（`1.84 ms`）、哈希断链、64 脏盒截断、`±40 m` 远场逃逸与 `T2` 重访漂移 | 活跃压实缓存、三级 SDF 覆盖标志、4C 材质队列与 `t2-check.mjs` 二次到访合格 |
| D | 唯一物理资源账、关闭态 `0 Pass / 0 B`、长窗 `perf.capture` 与 ABBA 标定 | B/C 真实高水位、`Ruler-v2` `minModeledTimeCoverage` | 新索引、天气/云体纹理、TSR 历史和四腿 ABBA `netWin` 均依赖精确物理分配账与 `> 45` 帧长窗 | 唯一物理峰值、关闭态零残留、四腿 ABBA 标定与编译增量收据落盘 |
| TSR-a | 3-Pass TSR v2 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP 冻结 | C 的可复现 `T2`、D 的资源账与 ABBA（`a0/a1` 已就绪） | 先消除重建侧 `4.3%` 暗化（`Q12`）、`0.9990` 高光截顶（`R12`）与同实例自遮挡失明（`R10`），杜绝跨模块归因污染 | 落盘 `a2` 基线，过 `G-SR0` 与 `T-SR1`，3-Pass 一次切换并冻结内部分辨率链 |
| E | `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 天光-反弹解耦、`512²` 天气空间场与 `H31` 消偏 | B、C、TSR-a、`Ruler-v2` 多子集成与封闭腔体白炉 | 一次性打通动态天空/体积云/闪电对 GI 与反射的 `0` 帧共源供给，消除 `63.97` `f16` 截顶并以 `0 B` 增量将中粗糙光泽误差降 `4.5×`、自然拆出 `EnvDirect/MultiBounce` | 0 帧云/闪电响应（0 鬼影）、主次命中干湿/积雪本征一致、11 项分项与多跳白炉闭合 |
| F | `M3b` 动态近场六类问题与 `SHaRC 2.0` 快慢双窗同帧重置 | B–E 及 TSR-a（已闭合 `R10`） | 激活 `SHaRC 2.0` 快慢双窗（`M=2/M=24`）方差触发重置（`T_95% = 1` 帧，0 黑块），闭合动态灯、薄件与阴影页跳变 | 六类动态判例与 `W6` 3 帧闪电脉冲全部 `0` 帧响应闭合，获 V3 资格 |
| V3 | 中期集成验收（多子集成 `T1` + 多跳白炉 + 完备 Roofline） | M4、E、F、TSR-a | 在进入主可见性与 `Merged-CWBVH-8` 大切换前冻结无偏物理基线与真实性能账 | 六机位（`--seed-count 8`）、S2–S5、动态组合与 Roofline（覆盖率 `>= 85%`）集中通过 |
| G | 主可见性、薄表面产品与全链路植被表达 | V3、TSR-a `-1.58` MIP 偏置 | 在真实超采样纹理请求下解决 HW 切片截断、共面 winner、VT 驻留与针叶覆盖/透射一致性 | 所有消费者身份完整、密林覆盖与能量闭合，净胜或保留修正后 2B++ |
| H | `Merged-CWBVH-8`、内联微缝 `AO_mb`（退役 `ContactAoPass`/`XeGtao*`）与 `HybridReflectionsRuntime`（交付 `R9`） | M5 需 V3、F、G；M7 另向 TSR 输出 `R9` | 以 `WG=64` 满占用 `Merged-CWBVH-8` 释放 `21.8×/4.4×` 软件光追吞吐，消除独立 AO Pass 与二次压暗，并将精确镜面覆盖扩至 `r < 0.25` | `0 B` spill、`ContactAoPass` 与 7 个 `XeGtao*` 退役（`0 Pass / 0 B`）、粗糙度连续无接缝、`R9` 虚像运动就绪 |
| I | Froxel `(LocalGI, V_sky)` 耦合（退役 `LightShaftsPass`）、实体玻璃折射与 `TSR-b` 终局闭环 | M6 需 E、G、H/M5；TSR-b 消费 H/M7 `R9` 与 M6 `R5` | 闭合室内外体积雾分段恒等式（消除 `+28,560%` 室内雾漏光与重复光束）和实体折射，最终以 60 FPS Cycles 瞬时快门视频与 `G-SR1` 锁死 `0.67×` 生产档 | 同密度 OpenVDB 体积 T1 闭合、`LightShaftsPass` 退役、`G-SR1` 与 60 FPS `live/Cycles` 双达标 |
| J | 双设备、跨场景发布资格总决算 | 全部生产变更 | 在 GTX 1650 Ti（`4 GiB`）与 RTX 2060 SUPER（`8 GiB`）共同工作集与极限准入集做总决算 | 正式证据、全生命周期 P1–P5 达标及用户实机目视签认 |

```mermaid
flowchart LR
    A["A1-A3 / R0a-R0b / B · 已闭合"] --> RV2["Ruler-v2 标尺加固 · 已就绪"]
    RV2 --> C["C · SHaRC 2.0 压实底座 + L2 ±161m SDF + T2 复位"]
    C --> D["D · 物理资源账 + 关闭态 0B + ABBA 标定"]
    D --> TSRa["TSR-a · 3-Pass 核心移植与 Q12/R12 消暗"]
    TSRa --> E["E · USGRF 零帧天空云闪电 + octFiltered 解耦 + 512^2 天气场"]
    E --> F["F · SHaRC 双窗 1帧重置 + M3b 六类动态"]
    F --> V3["V3 · 中期集成验收"]
    V3 --> G["G · 主可见性 VT 与植被光学"]
    G --> HM5["H/M5 · Merged-CWBVH-8 + 内联微缝 AO_mb（退役 ContactAO/XeGtao）"]
    HM5 --> IM6["I/M6 · Froxel (LocalGI,V_sky) + 退役 LightShafts + 实体玻璃"]
    IM6 --> HM7["H/M7 · HybridReflections (r<0.25 精确三角) + R9 虚像运动"]
    HM7 --> TSRb["I/TSR-b · R5 透明 + 60FPS Cycles 瞬时快门视频 + G-SR1"]
    TSRb --> J["J · 双设备总验收与目视签认"]
```

整条主线在单一 `master` 工作树上逐卡串行合入与取证；仅只读源码分析、离线脚本准备或公式推导可在不占 GPU 锁的前提下预先梳理。G 的薄表面竞争方案被否决时，冻结经纠正的现役 2B++ 接口即可推进 H。

### 1.1 原路线与 V2 `USGRF` 的执行关系

按实际消费的产品承接[原光照路线](eengine-lighting-shading-architecture-2026-12.md)中 M4 → M3b → V3 → M5 → M6 → M7 的先后约束，并将原路线中割裂的天气（M6）、GI（M3b/M5）、反射（M4/M7）与 AO 统一收束进 **`USGRF` 六大支柱**。原计划 §4 中未压缩 `WG=64 + 24 KiB` 二叉栈、纯 `3D Split Radiance Cascades`、逐像素软件 `ReSTIR GI`、9 系数 `L=2` `SH-Exp` 全局光泽、全 Compute 直出与无 Tensor Core 神经重建均已按定量推算记录否决边界。

| 生产边界 | 必需输入 | 定型收束与后置边界 |
|---|---|---|
| M4 与 E（`USGRF` 辐射源 + 方向解耦） | B 的无偏光表、C 的 `SHaRC 2.0` 压实缓存、TSR-a 无暗化基座、`Ruler-v2` 多子集成与封闭腔体白炉 | 在 E 卡直接落成 3 级 `16 m` 云 BSM、`64×64×16` 云光照体、`0.06 ms` 零帧 `SkyCloudField`、`octFiltered` 方向天光解耦与 `512²` 天气空间场，不必拖到 I 卡才让 GI 看见动态云与闪电 |
| M3b = F | A–E 稳定产品与 TSR-a `R10` 深度去遮挡 | 在 F 卡激活 `SHaRC 2.0` 快慢双窗（`M=2/M=24`）方差重置（`T_95% = 1` 帧），一次性闭合动态灯、快门、云内闪电与近场阴影六类动态判例 |
| V3 | 原六机位（`--require-judge --seed-count 8`）、S2–S5、动态组合、封闭腔体白炉与完备 Roofline（`modeledTimeCoverage >= 0.85`） | 扩场景（Bistro / Sponza / 密林 / 暴风雪连续轨迹）在 G–J 验收 |
| M5、M6、M7 | G 冻结表面与植被产品。H/M5 先落地 `Merged-CWBVH-8` 与内联微缝 `AO_mb`（退役 `ContactAoPass` 与 `XeGtao*`）；I/M6 落地 Froxel `(LocalGI, V_sky)` 耦合（退役 `LightShaftsPass`）与实体玻璃；H/M7 落地 `HybridReflectionsRuntime`（`r < 0.25` 精确三角 + `R9` 虚像运动）；I/TSR-b 完成最终视频闭环 | 生产侧一次切换并同步删除退役 Pass 与死代码文件，不留双套冗余开关 |
| M8 与 J | D 对 M8 既有实现做增量复核，补唯一物理分配账、PSO 与长尾；J 在 1650 Ti 与 2060S 双卡总决算 | 缺场景、缺卡、缺光路一律如实标待验证，绝不降低门槛或用日历日期关闭 |

### 1.2 产品所有权边界与单树单卡串行排程

**单树单卡串行原则（2026-12-12 用户确定）。** 全引擎重构不再拆分多棵 `git worktree`，也不做多卡或多模块并行编码合入；全程在单一 `master` 工作树与单块目标 GPU 上按模块卡严格串行推进。下表三大产品域用于约束**单次改动的职责与文件所有权边界**（缩写路径相对 `engine/src/`）。

| 产品所有权域 | 长期负责的产品与主要写入范围 | 向下游串行卡移交的不变量与证据 |
|---|---|---|
| 1 · 辐射源、光照与材质域 | `render/environment/`（`CloudResources.ts`、零帧 `SkyCloudField`、`FogView.ts`、`WorldWeatherClipmap`）、`render/lighting/`、`GiLightGrid.ts`、`GiHitMaterial.ts`、`shaders/clouds.ts`、`shaders/atmosphere/`、`shaders/native/native_surface_weather.ts`、`shaders/opaque_deferred_lighting.ts`、`render/reflections/HybridReflectionsRuntime.ts`（原 `SssrRuntime.ts`）、`shaders/sssr/`、`NativeTransparency.ts` | 同帧共源的 3 级 `16 m` 云 BSM、`64×64×16` 云光照体、0 帧 `SkyCloudField`、`512²` 天气本征场、`octFiltered` 解耦 `EnvDirect / MultiBounce`、内联微缝 `AO_mb`、实体透射段 `(T,S)` 与 `R9` 虚像运动。退役 `PhysicalSkyIblResources` 分帧节流、`ContactAoPass`、`XeGtao*` 与 `LightShaftsPass` |
| 2 · 几何与分层查询域 | `render/gi/` 与 `shaders/gi/` 中 `Merged-CWBVH-8`、三级 `±161 m` `GiWorldSdf`、`SHaRC 2.0` 压实表面缓存、屏幕探针与 4C 材质路由队列，`ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、可见性、植被与几何烘焙 | 唯一 winner 表面与命中身份、`WG=64` 满占用 `Merged-CWBVH-8`（`0 B` spill）、`HIT / CLEAR_TO_END / ESCAPE / UNKNOWN` 四态覆盖证明、`T_95% = 1` 帧双窗缓存及 `T2` 冷态可复现复位 |
| 3 · 执行、资源账与时域重建域 | `ResourceAccounting.ts`、VG/VT 驻留、流送、PSO、FrameGraph、`RenderTargets.ts`、`TemporalFabric.ts`、`FinalPixelAbi.ts`、`NativeTaaRuntime.ts`、`SurfacePresentPass.ts` | 唯一物理分配去重与最后 fence `0 Pass / 0 B`、设备准入、`Ruler-v2` 完备 Roofline（`modeledTimeCoverage >= 0.85`）、深度/收敛历史与 [3-Pass Native TSR v2](eengine-endgame-architecture-v2.md#72-3-pass-有状态-native-tsr-v2-架构与否决边界) |

#### 从 C 到 V3（单卡串行施工总表）

| 串行次序 | 核心改动范围（按产品域解耦验证） | 整卡闭合与进入下一卡的硬条件 |
|---|---|---|
| **1 · C `SHaRC 2.0` 压实底座、`L2 ±161 m` SDF 与 `T2` 复位** | ① 二分并修复 `t2-check.mjs` 同机位二次到访（`A→B→A` / `A→A`）漂移与 `floor` 尾窗漂移；② 将 `gi_surface_cache.ts` 升级为墓碑安全开放寻址 + **活跃单元 GPU 压实派发（`~2.4k–3.2k` 活跃 cell/帧，废除 `Scope 326` `262,144` 全表盲扫 `1.84 ms`）** + **`SH-L2` 屏幕探针方向回灌** + 无偏 `UNKNOWN` 保持（禁 `validRays` 有偏重归一化）；③ 空间页联合脏位图替代 `64+64` 脏盒截断；④ `GiWorldSdf.ts` 增设 **Level-2 远场级联（`2.0 m` 体素 → `±161 m`，`+4.0 MiB`）** + 每页 `4 B` 覆盖原因位 + 超限代恢复；⑤ `GiSceneMaterials.ts` 落地 `4C` 计数-扫描-散射命中材质队列（消除 128 路由 `VOID` 黑块）与 17 层安全查询边界 | 点名缓存/查询/SDF 单测与 GPU Oracle 全绿；`Scope 326` 耗时从 `1.84 ms` 压至 `<= 0.45 ms`；`t2-check.mjs` 二次到访合格，解除 `TSR-a` 的 `T2` 前置阻塞 |
| **2 · D 唯一物理资源账、关闭态 `0 B` 与 ABBA 标定** | ① 建立 `ResourceAccounting` 唯一物理 allocation ID 峰值账；② 修复 A3 检出的 AO、反射、GI（及云/天气）关闭态残留至最后 fence 严格 `0 Pass / 0 B`；③ 修 `DevToolsRuntime` `perf.capture` 单次 `45` 帧上限以支持长运动窗口；④ 完成 1650 Ti 完整四腿相同两臂 ABBA `nullResidualMs` 标定，启用 `Ruler-v2` `minModeledTimeCoverage >= 0.85` 防豁免审计并复核 M8/冷 PSO | 唯一物理峰值与全部子系统关闭态 `0 Pass / 0 B` 有实机收据；四腿 ABBA 噪声地板落盘，建模时间覆盖率 `>= 85%` |
| **3 · TSR-a 3-Pass 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP** | 消费 `c7b279e9` 已落地的 `a0/a1` 底座：① 一键跑 `wgsl-identity` 与 `final-pixel-tsr-baseline-matrix` 落盘 `a2` 基线；② 按单变量移植 3-Pass `Native TSR v2`（`depthPrevious + expected_depth` 修 `R10`、内联振荡与薄脊线、Pass 2 Scope `375` 8 帧块阴影变化与几何锁解耦、独立 `r8unorm` `convergenceHistory`、膝点分段线性混合修 `Q12` `-4.3%` 暗化、`0.9990 → 65503/65504` 修 `R12`、收敛门控 `-1.58` MIP 偏置） | 过 `G-SR0`（`final-pixel-tsr-v2-parity-matrix` 零失败、有符号能量偏差 `<= 0.5%`、斜刃 `Overshoot <= 3%`）与 `T-SR1`（`videoJod >= 9.40`），1650 Ti 3-Pass P50 `<= 1.75 ms`、`0 B` spill、`bypass` `0 B`；冻结内部分辨率链交 E |
| **4 · E `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 解耦与天气空间场** | 全程 `renderScale: 1.0`：① **Pillar 1**：`CloudResources` 扩为 **3 级 `[2048,14000,65000] m` 云 BSM（近场 `16.0 m/texel`）** + **`64×64×16`（`0.50 MiB`）三维云双散射光照体**（含 `W6` 闪电体发射，`CloudView` 降至 3 tap/步）+ **`0.06 ms` 单趟 `0` 帧 `SkyCloudField`（`64² Oct + LDS SH-L2 + 事件驱动 128² GGX`）**，彻底废除 `PhysicalSkyIblResources` 6–12 帧渐进节流，将 `gi_world_environment.ts` 与 `gi_surface_cache.ts` 太阳云影全部切至 `USGRF`；② **Pillar 2**：去掉 `octFiltered` `1024.0`（`63.97`）`f16` 截顶，`.rgb` 仅存纯有限距场景反弹、`.a` 存方向 $V_{\text{oct,sky}}$ 并在延迟着色乘 `128² SkyCloudIBL / SH-L2`，在 `term-attribution.mjs` 闭合 `EnvDirect` 与 `MultiBounce` 独立 RGB 分项，单变量消融剥离 `H31` 有偏 soft-knee/max-tap；③ **天气场 `W5`**：落地主次命中共享 `512×512` `WorldWeatherClipmap`，剥离 `native_surface_weather.ts` 视角/太阳依赖积雪 albedo 并统一 Lagarde `IOR = 1.333` 湿润模型；④ 统一主次命中 IOR/F0、多散射与双瓣 BSDF | `W6` 3 帧闪电脉冲 `0` 帧响应且 `f3+` 熄灭后鬼影 `= 0.000`；主次命中本征 albedo 视角漂移 `= 0%`；`detectClosedCavityFurnace` 三档粗糙度多跳白炉通过；11 项光路内部闭合 `<= 0.1%`；多子集成参考（`--require-judge --seed-count 8`）下 M4 两位姿与主厅显著向 `9.5 / 0.05` 收敛 |
| **5 · F `SHaRC 2.0` 双窗 1 帧重置与 `M3b` 六类动态** | 在 `SHaRC 2.0` 激活**快慢双窗（`M_fast = 2 / M_slow = 24`）方差触发同帧历史重置（偏离 `> 20%` 或脏页命中时 `M_slow ← M_fast`，`T_95% = 1` 帧，彻底废除 `E_loc = 0` 黑块清零）**；逐项闭合动态灯 GI 方块、点光扫页边、跨 cube 面偏移、低模终结线、`< 10 cm` 动态薄件与暗柱 1–2 px 双边权重白边，跑 `shutterAuto + movingBox + alcoveLightOrbit` + 动态云闪电组合 | 六类动态判例与动态天气阶跃全部首帧同向响应（`T_95% <= 2` 帧），F 名下 `dynamic-coverage.json` 行全部退出 `UNCOVERED` |
| **6 · V3 中期集成验收** | 在冻结快照上以 `--require-judge --seed-count 8`（确保 `t1-judge-floor.py` `gateResolvable: true`）集中复核 `pg-lighting-parity` 六机位、S2–S5、封闭腔体多跳白炉、动态组合、唯一物理峰值与 `Ruler-v2` Roofline 账本 | 集中验收收据闭合且经确认后，串行进入 G 生产切换 |

#### 从 G 到 J（单卡串行施工总表）

**生产串行次序为 `G（主可见性 → 植被）→ H/M5（Merged-CWBVH-8 + 内联微缝 AO_mb）→ I/M6（Froxel 耦合 + 实体玻璃）→ H/M7（HybridReflections + R9 虚像运动）→ I/TSR-b（R5 透明 + 60 FPS Cycles 瞬时快门视频 + G-SR1）→ J`。**

| 串行次序 | 核心改动与跨模块衔接 | 必须交给下一环的闭合证据 |
|---|---|---|
| **7 · G 主可见性与全链路植被** | 修 `view_geometry_route.ts` HW 切片截断、共面 winner 与 primitive 恢复，在 `-1.58` MIP 偏置下实测薄表面产品与真实 VT 页集；打通 `MeshSdfMask.cpp → GiAssetDistance.ts → foliage_optics.ts → OctahedralImpostorBaker.ts` 单叶/单株/密林覆盖、透射、风场速度与 VSM 失效 | 同一 primitive 在 HW/SW/MASK/混合 tile 的身份、深度、速度和 VT 页可复算；密林投影覆盖、正背光透射与时域稳定闭合 |
| **8 · H / M5 `Merged-CWBVH-8` 与内联微缝 `AO_mb`** | ① **显式跳过 `WG=64 + 24 KiB` 未压缩二叉栈负优化**，直接落地 **`Merged-CWBVH-8`（`WG=64`，`80 B` 合并共享平面八叉量化节点 + `36 B` 簇内联压缩三角 + `uint2` 寄存器位栈 + `4.00 KiB` 16 层 LDS 短栈 + 八分象限/Morton 射线排序，`32–48 VGPR`、`0 B` spill，Turing `16,384` VGPR/SM 下达 `10/32–16/32` Warps 满额寄存器驻留并保住 `64 KiB` L1）**；② 在屏幕探针近场阶段**内联 `< 0.35 m` 4 方向视界弯曲法线 $\mathbf{n}_{\text{bent}}$ + Jimenez 多跳反照率补偿 $AO_{\text{mb}}(\rho)$**，移除 `opaque_deferred_lighting.ts:4433, 4693` 对间接光的标量 `mat_occ` 二次乘算，**生产一次退役 `ContactAoPass`（`0 Pass / 0 B`）并删除仓内 7 个 `XeGtao*` 死代码文件** | 1650 Ti 相干/非相干查询吞吐达 `>= 1,500 / >= 220 kRays/ms`（`shader-isa-audit` `0 B` spill）；浅色/积雪微缝与 `detectClosedCavityFurnace` 多跳白炉零压暗闭合；整帧 ABBA 净胜且 AO 独立 Pass/显存严格归零 |
| **9 · I / M6 Froxel `(LocalGI, V_sky)` 耦合、退役 `LightShaftsPass` 与实体折射** | ① **当 `FogView` 启用时硬性退役屏幕空间 `LightShaftsPass`（闭合 `W2` 重复光束，`0 Pass / 0 B`）**；② 在 `volumetric_fog.ts` 接入 `SHaRC 2.0` 局部多跳 GI、`L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}$、3 级 `16 m` 云 BSM 与局部 VSM 阴影（将室内暗房雾漏光从 `+28,560%..+47,177%` 压至 `<= ±3%`，闭合 `W3`）；③ 实现反射/折射离轴光段 `R → H` 的视锥 Froxel 步进 + 视锥外解析高度雾/云体回退；④ `CanonicalMaterial.ts` 与 `NativeTransparency.ts` 接通实体玻璃 Snell 折射、TIR、Beer-Lambert 吸收与 `Merged-CWBVH-8` 双面出射；⑤ 导出同三维密度场 OpenVDB 至 Blender Cycles（HG+Draine Mix Shader、`volume bounces >= 64` 并以 `128` 核截断）执行体积 `W-T1` 对标 | 均匀介质 T0、异质云雾 OpenVDB T1 与实体玻璃独立 T1 全部闭合；平移相机不改变固定世界光段 `R → H`；透明响应与前后景身份移交 H/M7 与 I/TSR-b |
| **10 · H / M7 `HybridReflectionsRuntime` 与虚像运动 (`R9`)** | **将 `SssrRuntime` 正式重命名为 `HybridReflectionsRuntime`**；修复满幅全域 VNDF、异法线双瓣 `coat + base` 条件 PDF、分层风险压实队列（去 `85,680` `atomicAdd` 先到先得截断）与 `> 4096` 线性工作索引；借 `Merged-CWBVH-8` 将**精确三角命中着色扩展至 `r < 0.25`**（命中采样 `GiHitMaterial + 512² WorldWeatherClipmap + 16 m 云 BSM`），`0.25..0.55` 走短距 Hi-Z/SDF → `SHaRC 2.0 + 128² SkyCloudIBL` 并与 `octFiltered` 解耦锥平滑过渡，`r >= 0.55` 零反射射线直读 `octFiltered`；降噪接入 HPG 2026 兼容性引导邻居选择；产出解析平面/近轴曲面虚像运动向量与反射主导度（`R9`）及降噪方差光泽反应度（`R4`） | 1650 Ti 反射子系统耗时从 `5.65 ms` 压至 `<= 0.95 ms`（`1.0×`）/ `<= 0.50 ms`（`0.67×`）；粗糙度阶梯（`0.02..1.0`）与 `detectClosedCavityFurnace` 跨档接缝 `<= 2.5%`；静镜动体与 `R9` 虚像速度 EPE 闭合 |
| **11 · I / TSR-b 最终时域重建与 60 FPS 视频闭环** | 在 `NativeTaaRuntime.ts` 接通 `H/M7` 的 `R9` 虚像运动/`R4` 方差反应度与 `I/M6` 的 `R5` 透明时域稳定；解耦 `RendererConfig.ts` `"balanced"` 几何 LOD 与 `renderScale`；扩展 `dynamic-t1.mjs` 导出连续 60 FPS 样条相机轨迹（含动态破云/闪电天气轨迹）至 Cycles（强制瞬时快门 `use_motion_blur = False` + 多子线性集成确保参考双跑 `videoJod >= 9.7`），执行 `G-SR1` 拍板默认 `0.67×` | `1.0 / 0.77 / 0.67` 同时间轴分列 `live/T2`、`T2/Cycles`、`live/Cycles` 的 `ColorVideoVDP videoJod >= 9.5`、`temporalPenaltyJod <= 0.25`、斜刃 `MTF50`、`FLIP 均值与中位数 <= 0.05`；1650 Ti `0.67×` 整帧逼近 `~7.72 ms`（`~129.5 FPS`） |
| **12 · J 全引擎双设备发布验收** | 在 GTX 1650 Ti（`4 GiB`）与 RTX 2060 SUPER（`8 GiB`）共同工作集与各自极限准入集上，以 `--require-judge --seed-count 8..16` 集中复核静态、连续 60 FPS Cycles 视频、冬季动态天气/云雾/闪电/积雪湿润、11+ 光路、五类 BSDF、14 项现象卡及 P1–P5 全生命周期指标 | 按 §7.2–§7.4 逐项合并，交用户实机目视签认；任何修复触发候选变更时按 §2.4 使受影响收据失效并重验 |

#### 单树提交、回退与单卡 GPU 排程

1. **单卡一次切换与死代码即刻清理**：每张卡在单一 `master` 树上先跑通 L0 单测与验证侧负控，生产侧完整闭环一次切换并同批删除被替代的旧分支与死文件（如 E 删 `PhysicalSkyIblResources` 分帧节流状态机、H/M5 退役 `ContactAoPass` 并删 7 个 `XeGtao*` 文件、I/M6 退役 `LightShaftsPass`），禁止半套 ABI 落盘或长期保留双路径桥接。每卡闭合附单一意图中文提交。
2. **整机 GPU 互斥与防干扰**：Chrome WebGPU、Blender Cycles、PyTorch CUDA（`pycvvdp / flip_evaluator`）及热会话严格通过 `~/.eengine/gpu-lock.json` 串行互斥；四腿 ABBA 与冷启动计时期间暂停后台重编译与大文件 I/O。
3. **退化回退**：按 §2.4 只复用身份一致的独立参考；引入新机制若在 L1 违反门禁或出现不可接受跨消费者退化，立即在工作树回退该单变量改动并保留最小失败输入与否定证据，不带病进入下一张串行卡。

## 2. A 可信对照与证据身份

**查阅顺序。** 接手当前任务直接按 §1 单卡串行表进入 **C**。复用 A、R0 与 `Ruler-v2` 的成果查[资格矩阵](#a-的三段提交与资格矩阵)、[快检规则](#24-小改动怎样快速得出可信结论)和[实测适用域](#资格与适用域)。

**整卡范围。** 按[架构 C7](eengine-endgame-architecture-v2.md#91-第一项可实施设计测量闭环)校准生产信号、独立参考与硬件成本。第一批样本来自 `pg-lighting-parity` 和 `pg-seed-gi-lab`，选例、证据身份、误差与计时归属适用于全引擎。

### A 与诊断专题的对应关系

[诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md)是 `a774b091` 的问题清单与推导。A、`R0a/R0b` 与本次 **`Ruler-v2`** 将全部指标与标尺漏洞彻底封口（详见[架构 V2 §9.2 七大标尺漏洞闭环表](eengine-endgame-architecture-v2.md#92-真值判定与-ruler-v2-七大标尺漏洞闭环)）。

### A 的三段提交与资格矩阵

**资格矩阵（含 `Ruler-v2` 加固要求）。** 本表列出各串行模块消费的测量能力。生产开工顺序以 §1 单树单卡串行次序为准。

| 下游 | 所需测量输入 | 退出所需（含 `Ruler-v2` 硬约束） |
|---|---|---|
| B 光源集合 | Q1–Q4、Q7、Q13、Q14 | 已于 `b3995616` 闭合 |
| C `SHaRC 2.0` 底座与 `T2` 复位 | Q1–Q6、Q13、`Ruler-v2` 非虚高 `Scope 241/326` 模型 | 闭合 Q8 `T2` 二次到访（`A→B→A` / `A→A`）可复现性；启用热会话提速前补 Q16 实机热冷等价收据 |
| D 资源账与 ABBA 标定 | Q1–Q4、Q9、Q10、`Ruler-v2` `minModeledTimeCoverage` | 交付唯一物理分配峰值、全特性关闭态 `0 Pass / 0 B`、`perf.capture > 45` 帧长窗、1650 Ti 完整四腿 ABBA 标定且 `modeledTimeCoverage >= 0.85` |
| TSR-a 核心重建移植 | C 闭合后的可复现 `T2`、D 的资源账与 ABBA、`a0/a1`（已于 `c7b279e9` 合入） | 落盘 `a2` 实机基线，过 `G-SR0` 与 `T-SR1`（`T2` 仅判 `E − U`），`shader-isa-audit` `0 B` spill，`bypass` `0 Pass / 0 B` |
| E `USGRF` 辐射源与天光解耦 | B、C、TSR-a、`Ruler-v2` `combineT1SeedEnsemble` 与 `detectClosedCavityFurnace` | 全程 `renderScale: 1.0`；正式对标强制 `parity.mjs --require-judge --seed-count 8`（先验 `t1-judge-floor.py` `gateResolvable: true`）；闭合 `EnvDirect/MultiBounce` 分项、`W6` 0 鬼影闪电与封闭腔体多跳白炉 |
| F / M3b 动态近场 | Q1–Q17、E 的 0 帧 `USGRF` 与 `SHaRC 2.0` 双窗 | 本卡负责的 `dynamic-coverage.json` 行全部退出 `UNCOVERED`；单灯/快门/闪电阶跃 `0` 帧同向响应 |
| V3、G–J | A 整卡、R0 与 `Ruler-v2` 全套门禁 | 各卡负责的矩阵行退出 `UNCOVERED`；`parity.mjs --require-judge --seed-count 8..16` 同时卡死 `JOD >= 9.5`、`FLIP 均值 <= 0.05`、`FLIP 中位数 <= 0.05`、`< 0.1 >= 90%` 与 14 项现象 `"到位"` |

**判定状态合同（A1）。** 逐项状态只有五种：`PASS`；`FAIL`，证据有效而结果越界；`INVALID`，证据身份、完整性或自检失败（含 `--require-judge` 下误传 `128 spp + OIDN` 参考）；`UNCOVERED`，预期项未被选中、未实到或无规则覆盖；`PENDING`，缺外部宿主或参考。退出码按优先级取最高项：`FAIL`=1，`INVALID`=2，运行错误=3，`UNCOVERED`/`PENDING`=4，全部 `PASS`=0。

**动态覆盖矩阵（A3 交付，`USGRF` 增补天气与闪电行归属）。** 机读文件 `tools/diagnostics/dynamic-coverage.json` 维护全部动态事件；其中“太阳与天气阶跃”在 **E** 交付 `USGRF` 零帧 `SkyCloudField` + `W6` 3 帧云内闪电脉冲零鬼影 L1 对照，在 **F** 验证 `SHaRC 2.0` 双窗同帧多跳收敛，在 **I** 完成含动态破云/体积雾与连续样条相机轨迹的 60 FPS Cycles 瞬时快门视频对标。

### 2.1–2.5 交付范围、实施自检与快检规范

沿用 A1–A3 已验证的冷/热 L1（`<= 120 s` 单变量快速证伪）与整卡闭合 L2 集中取证纪律：

| 问题 | 现役入口（已含 `Ruler-v2` 升级） | 强制门禁与防作弊约束 |
|---|---|---|
| 静态对标 | `tools/diagnostics/parity.mjs`（`--require-judge --seed-count K`）、`compare-renderers.mjs`、`compare-metrics.py`、`t1-judge-floor.py` | 迭代定位可用 `128 spp`，**正式判定强制 `--require-judge` + `--seed-count 8..16` 多子线性 `.f32` 集成**；同时卡 `JOD >= 9.5`、`flipMean <= 0.05`、**`flipMedian <= 0.05`**、`< 0.1 >= 90%`、显示自检与 14 键现象卡 |
| 光传输与多跳白炉 | `tools/diagnostics/component-ledger.mjs`、`terms-check.mjs`、`detectors/furnace.mjs#detectClosedCavityFurnace` | 内部闭合 `abs(Σterms−total) <= 0.1%`；E 卡借 `octFiltered.a` 闭合 `EnvDirect` 与 `MultiBounce` 独立 RGB 分项；`GI + HybridReflections + AO_mb` 全开下过三档粗糙度封闭腔体多跳白炉（接缝步差 `<= 2.5%`） |
| 运动与重建 | `tools/diagnostics/video-parity.mjs --domain taa-output`、`video-metrics.py`、`oracles/t2-reference.mjs`、`dynamic-t1.mjs` | **`T2` 严禁用于判定 GI/反射/云雾物理无偏性（仅判 `TSR` `E − U`）**；物理动态真值统一用 `dynamic-t1.mjs` 瞬时快门（`use_motion_blur = False`）Cycles 序列 |
| P1/P2 Roofline | `tools/diagnostics/roofline-ledger.mjs`、`lib/roofline-model.mjs`、`tools/audit/shader-isa-audit.mjs` | 已去水分的 `ContactAO` 半屏下限（`0.054 ms`）与 `Scope 241` 13 阶段真实下限；全系 `ReSTIR DI / Cloud / Fog / VSM / GI` 已建模，正式审计强制 `minModeledTimeCoverage: 0.85` 与 Turing `0 B` 寄存器溢出 |
| P3/P4 生命周期 | `validation/labs/pso-compile-attribution/`、`pg-l0-runtime`、`ResourceAccounting`、`evaluateZeroWhenOff` | 唯一物理 allocation 去重峰值；AO、反射（含 `HybridReflectionsRuntime`）、GI、云、降水关闭后最后 fence 严格 `0 Pass / 0 B` |

<details>
<summary>§2.6–2.8 · A1 / A2 / A3 历史闭合记录（a7ad98eb / c1cb4c06 / bb1fd764）</summary>

### 2.6 A1 闭合记录（`a7ad98eb`）
判定状态合同（5 态 + 优先级退出码）、期望/实到集合、收据身份、全仓 `source-map.json` v2 选例、快检参数透传与 `~/.eengine/gpu-lock.json` 整机互斥锁全部落地，9 个单测文件 63 项全绿。

### 2.7 A2 闭合记录（`c1cb4c06`）
- **速度约定**：`EcpAuditReadback.ts` 直接复用 `FinalPixelAbi.temporal_reproject_pixel` 并减去当帧 `jitter_delta_uv`（`prev = cur − v`），`velocity-check.mjs` 实机 p95 误差 `0.0001 px`。
- **写域捕获**：`CaptureTaps.ts` 在 transient 复用前做图内拷贝，未武装时 `wgsl-identity.mjs` 证明 143 个 shader 模块、98 个纹理、531 个缓冲 `0 Pass / 0 B` 逐字节不变；实测发现旧 TAA/TSR 静止帧偏暗 `4.3%`（`Q12`）。
- **分项归属**：建立 `lib/term-attribution.mjs` 互斥表，`terms-check.mjs` 3 机位 + 负控全绿。

### 2.8 A3 闭合记录（`bb1fd764`）与资格适用域

#### 资格与适用域

| 资格 | 状态 | 适用域与 `Ruler-v2` 升级结论 |
|---|---|---|
| Q8 T1 静态 | **已由 `Ruler-v2` 解锁多子线性集成** | `128 spp + OIDN` 仅限快速定位且被 `--require-judge` 硬性拦截；`R0b` 单种子 `1024 spp` 因 `seedPair JOD = 7.03` 受限，现由 `combineT1SeedEnsemble` + `--seed-count 8..16`（`8192–16384 spp` 线性 `.f32` 无偏均值）解锁 `JOD >= 9.5 / FLIP <= 0.05` 终局分辨力 |
| Q8 T1 动态 | 开放（固定相机），I 扩连续轨迹 | `dynamic-t1.mjs` 已验 8 帧几何 sha256 身份绑定与错帧拦截；I 卡扩样条连续相机瞬时快门轨迹 |
| Q8 T2 | 限制适用域（**仅判 TSR `E − U`**，重访交 C） | 单次到访两半 MAD `0.66–0.71%`；二次到访 `A→B→A` 漂移 `2.3–4.5%` 交 **C** 修复；**严禁将 T2 当作上游 GI/反射无偏真值** |
| Q9 / Q17 计时与 Roofline | **已由 `Ruler-v2` 加固开放** | GTX 1650 Ti 实测原始时间戳 `gcdNs = 32 ns`（未量化）与逐段 `<= 2%` 时钟门禁；`Ruler-v2` 已修正 `ContactAO` `4×` 与 `Scope 241` 下限虚高并补齐 `ReSTIR DI / Cloud / Fog / VSM / GI` 规则（`3.48 ms` 屏幕探针如实标为 `roofline-debt`） |
| Q10 资源寿命 | P4 筛查开放，唯一峰值归 D | A3 检出 AO（1 Pass）、SSSR（`44.0 MB`）、GI（`7.58 MB`）三处关闭态残留，由 **D**（及 H 退役 `ContactAO`）清零 |
| Q11 / Q16 L1 快检 | 冷起开放，热会话待 C/D 启用前认证 | 冷起 4 条 L1 均 `<= 120 s`；热会话 `warm-l1.mjs` 代码与污染降级单测已绿 |
| Q12 动态覆盖矩阵 | 开放 | `dynamic-coverage.json` 22 行均已绑定 owner |
| Q13 观看几何 | 开放 | `viewing-geometry.json` 固定 24 英寸 `1080p @ 0.6 m`、`200 nits`、**`37.84 ppd`** |
| Q15 局部与 HDR 统计 | 开放报告，可选门禁已接通 | `compare-metrics.py` 输出 `flipMedian`、64 px 最差 ROI、HDR-FLIP、PU21 与 EV 分带；`parity.mjs` 已支持 `flipMedianMax`、`worstRoiMeanMax`、`hdrFlipMeanMax` |

</details>

### 2.9 R0 · B 前置对标补强与 `Ruler-v2` 就绪记录

- **R0a / R0b 闭合摘要（2026-12-12）**：统一 `37.84 ppd` 观看几何、`T1_JUDGE`（`1024 spp`、`sunSamples: 64`、不降噪、关自适应、`Filter Glossy 0`、焦散开）、`hall` 合并反弹加深 `(10; 8,8,10)` 无截断验证（相对 MAD 仅为双种子地板的 `1.5%–4.6%`）、CDP 浏览器子进程树干净回收、热会话 L1 代码单测及 GTX 1650 Ti `32 ns` tick GCD 计时自证。
- **`Ruler-v2` 标尺加固落地（2026-12-12，0 生产 WGSL 改动）**：
  1. `tools/diagnostics/oracles/t1-cycles/index.mjs` 新增 `combineT1SeedEnsemble`（多独立种子线性 `.f32` 无偏均值 + 分半自噪声 MAD），`compare-renderers.mjs`、`parity.mjs` 与 `t1-judge-floor.py` 接通 `--seed-count <K>` 与 `--require-judge`。
  2. `tools/diagnostics/compare-metrics.py` 与 `parity.mjs` 补齐 `flipMedian` / `hdrFlipMedian` 输出与 `flipMedian <= 0.05` 门禁（及可选 `worstRoiMeanMax / hdrFlipMeanMax`）。
  3. `tools/diagnostics/lib/roofline-model.mjs` 修正 `ContactAO` 默认半分辨率 `quarterPixels` 下限（`0.216 → 0.054 ms`）与 `GI/screen *` 13 阶段真实每探针/每射线/50% 离屏 SDF 下限（消除 `Scope 241` `99.1 MiB` 水分，如实暴露 `3.48 ms` 债务），补齐 `ReSTIR DI`、`Cloud/CloudIBL`、`Fog/FogView/LightShafts`、`VSM/LocalVSM`、`GI/rough specular`、`GI/LBVH`、`Transparency/Bloom` 及 `HybridReflectionsRuntime` 物理下限规则，并新增 `modeledTimeCoverage` 与 `minModeledTimeCoverage` 防豁免检查。
  4. `tools/diagnostics/detectors/furnace.mjs` 新增 `detectClosedCavityFurnace` 封闭腔体三档粗糙度多跳白炉检测器；`tools/diagnostics/source-map.json` 将 `clouds.ts`、`atmosphere/`、`native_surface_weather.ts` 等天气/环境 shader 关联至 `pg-lighting-parity` 与 `diagnostics-usgrf-ruler-v2.test.mjs`（点名单测全绿）。

## 3. 基线修复、`TSR-a` 与 `USGRF` 核心落地（B → V3）

### B · 让每个光源可达并可计量（已于 `b3995616` 闭合）

- **B1 地址不变量与跨消费者接收集合统一**：`GpuLocalLightWorkAbi.ts` 提取共享基址与切片 helper，修复 Mode B 漏加 `indices_offset` 越界与 `admitted > 16` 断流，统一主表面、透明与 `volumetric_fog.ts` 有效半径和聚光锥角。
- **B2 `C4` 分层概率、双瓣控制变量与 RGB 分瓣写者**：`restir_di.ts` 与 Mode A 溢出域实现 `S = min(K, 32)` 半开分层、无偏 `W`（去 `K×2.5` 截断）、双瓣 `p̂`、镜面残差控制变量与阴影无关 `M` 更新；Capture 武装时输出真实 RGB `term_local_diff / term_local_spec / term_ambient_fill`（未武装 `0 Pass / 0 B`）。
- **B3 `GiLightGrid` 动态扩容与两层无偏 RIS**：取消 `1024` 灯截断，落地每页 Top-32 / 全局 Top-64 + 尾池 `3+1` 两层无偏 RIS，`hall,floor` FLIP 分别降至 `0.1892 / 0.1966`。

### C · `SHaRC 2.0` 活跃压实缓存底座、三级 `±161 m` SDF、4C 材质队列与 `T2` 复位

| 施工顺序 | 源码落点与最小反例 | 必须达成的 `USGRF` 机制与消费者不变量 |
|---|---|---|
| 1 · `T2` 二次到访确定性复位 | `browser/adapters.mjs#resetPoseState`、`GiSurfaceCache.ts`、`GiScreenProbes.ts`；按“确定性 → RNG/帧号 → 历史有效位 → 浮点原子”二分 `A→B→A` 与 `A→A` | `t2-check.mjs` 同机位二次到访 MAD 回落至单次到访水平（`<= 1.3%`），`floor` 360 帧尾窗漂移 `<= 1.5%`，解除 `TSR-a` 与 F 的 0 帧前置阻塞 |
| 2 · 墓碑哈希 + **`SHaRC 2.0` 活跃压实队列** + **`SH-L2` 屏幕回灌** | `shaders/gi/gi_surface_cache.ts:496, 558, 593`、`GiSurfaceCache.ts`；三个同 primary 不同校验 key 删中查末 + 并发插入同 key | 引入墓碑标记、完整 `(cellCoord, normalAxis, cascadeLod)` 校验与排序去重 `claim -> publish`；**废除 `Scope 326` 每帧盲扫 `262,144` 全表与 `2,048` 轮转，改为 GPU 压实当帧可见及出生/回灌活跃槽位（`~2.4k–3.2k` cells）间接派发**；屏幕探针以 **`SH-L2`（9 系数，`0.50 MiB`）截断余弦卷积定向回灌**至命中世界格（复用既有 `16 B/cell` `vec4u` 槽位以保持 `<= 14` storage 绑定与 `16.0 MiB` 主表），双缓冲读旧写 staging 再 apply；1650 Ti `Scope 326` 耗时从 `1.84 ms` 压至 `<= 0.45 ms` |
| 3 · 联合空间页脏位图（去 `64+64` 截断） | `GiRenderer.ts:619`、`GiDynamicClassifier.ts:125`；同 serial `64` 几何盒 + `64` 灯光盒（及 `512` 盒压力） | 以空间页位图标记 + 线性压实替代 $O(n^3)$ `giMergeDirtyBoxes` 与前 64 截断，保留 `transform / material / light / sky` 独立原因位，覆盖率 `100%` |
| 4 · 超限代恢复与 **Level-2 `±161 m` 远场稀疏 SDF** | `GiWorldSdf.ts:466, 479, 627`、`gi_world_sdf.ts:294, 520`；`65,535→65,537→较小域` 恢复 + `40..150 m` 屏外山体/庭院遮挡 | 分离累计超限计数与当代 `ready` 状态；在 `L0 (0.10 m, ±8.05 m) / L1 (0.50 m, ±40.25 m)` 之外**新增 `L2 (2.0 m 体素 / 14.0 m 页跨度 → 水平 ±161.0 m、垂直 ±63.0 m，+4.00 MiB [256,256,64] r8unorm)` 远场级联**（写存储纹理 `3 <= 4` 核心上限），每页增 `4 B` 覆盖与原因标志（`PROVEN_EMPTY / SAMPLABLE / PROXY_ONLY / UNRESOLVED`）；无偏保持 `UNKNOWN`，严禁对缺失方向做 `validRays` 重归一化 |
| 5 · 17 层安全查询栈与 `4C` 命中材质压实队列 | `gi_scene_query.ts:523, 902`、`GiSceneMaterials.ts:107`；`65,536` 重叠 AABB + `129` 条真实不同材质路由 | 补齐 17 层栈顶越界保护（耗尽标 `UNKNOWN` 而非 `ESCAPE`）；将 `R×C×4`（`8..64 MiB`）材质 ID 区改为 `coverage / shading` 两相**分类计数 → exclusive scan → scatter → indirect 求值**（仅占 `4C` scratch），超 128 路由分批执行，彻底消灭黑色 `VOID` |

点名验证：`gi-surface-cache-key.test.mjs`、`gi-g3-dynamic-invalidation.test.mjs`、`gi-scene-lease-recovery.test.mjs`、`gi-world-sdf-scroll.test.mjs`、`gi-g3c-instance-scale-gpu.mjs` 与实机 `t2-check.mjs`。

### D · 唯一物理资源账、关闭态 `0 Pass / 0 B`、长窗计时与四腿 ABBA 标定

1. **唯一物理分配峰值账**：在 `ResourceAccounting` 按底层物理 allocation ID 去重跟踪 `准备中 / 已发布 / 瞬态活跃 / 可复用缓存 / 在途上传 / 等待退休`，先在 VG/VT/PSO 大事务验证准入拒绝、原子回滚与最后 reader fence 减账，再覆盖 VSM、GI、反射、天气云体、Froxel 与 `TSR v2`。
2. **全子系统关闭态 `0 Pass / 0 B` 清零**：逐一修复 A3 实测检出的关闭态残留（AO 关闭残留 `ContactAO` Pass、反射关闭残留 `44.0 MB`、GI 关闭残留 `GI/capture previous lit color` `7.58 MB`，以及云/降水/天气场关闭态惰性释放），跑 `roofline-ledger.mjs zero-tax --features ao,sssr,gi,bloom,clouds,precipitation` 全部 `PASS`。
3. **`perf.capture` 长窗突破与四腿 ABBA 实机标定**：将 `DevToolsRuntime` 固定 `512 span × 4 KiB` 悲观预留改为按真实活跃 Scope 流式分段缓冲，解除单次 `45` 帧上限；在 GTX 1650 Ti 独占锁下跑完整四腿相同两臂 ABBA 生成 `.local/validation/abba-null-gtx-1650-ti.json`，并在 `roofline-ledger.mjs audit` 启用 `minModeledTimeCoverage: 0.85` 确认无未建模热点逃逸，同步完成 M8 流送/VSM 页投射体预算与冷热 PSO 复核。

### TSR-a · 3-Pass `Native TSR v2` 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP 冻结

**单树单卡串行次序：紧接 D 闭合后、E 开工前执行（`a0/a1` 代码与单测已合入 `c7b279e9`）。** 完整架构见[架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建)。

| 步骤 | 内容与优先移植落点 | 状态 | 退出证据与直接开工命令 |
|---|---|---|---|
| a0 标尺挂点与微修 | `Math.ceil` `18` 相、`CaptureTaps` `taa.output / post_taa_hdr`、Scope `375`、`roofline-model` 单历史写下界、`video-parity --domain taa-output` | **已合入 `c7b279e9`** | 实机跑 `node tools/diagnostics/wgsl-identity.mjs` 验证未武装 0 Pass / 0 B |
| a1 `T-SR0` 多尺度矩阵 | `final-pixel-temporal-matrix-gpu.mjs`（`1.0/0.77/0.67/0.58` + 14-Pass FSR3 未锐化同口径 + `family 6` 同实例柱遮挡/慢移/细线/斜刃 `MTF50 & Overshoot <= 3%`） | **已合入 `c7b279e9`** | 实机跑 `node tools/gpu-oracle.mjs final-pixel-tsr-baseline-matrix --json` 验证 4 项负控独立触发 |
| a2 现役基线取证 | 采集 7 族 × 8 ROI 三臂基线与 `video-parity.mjs --render-scale 0.67 --domain taa-output`，固化 2-Pass `R1–R3/R10/R11/R12/Q12` 数字 | 待跑 1 次 L1 | `.local/validation/` 基线收据落盘 |
| a3 3-Pass 单变量移植与 ABBA | ① `RenderTargets.setDepthHistoryEnabled(true)` + `expected_depth` 视角自适应深度去遮挡（修 `R10`，`1.0×` 共用）；② Pass 1 内联 4 帧振荡与 9-tap `thin_feature_confidence`；③ Pass 2（Scope `375`）`@pmndrs/upscaler` `rgba32uint` 8 帧块阴影变化（与几何锁解耦）；④ Pass 3 独立 `1920×1080 r8unorm` `convergenceHistory`、YCoCg 椭球逃逸、中心 `2×2` 防振铃、**膝点分段线性混合（修 `Q12` `-4.3%` 暗化）**、**`0.9990 → 65503/65504`（修 `R12`）**；⑤ 收敛门控 `-1.58` MIP 偏置 | 单变量 L1 + 四腿 ABBA | `node tools/gpu-oracle.mjs final-pixel-tsr-v2-parity-matrix` 零失败；`shader-isa-audit.mjs` `0 B` spill；`bypass` 关闭态 `0 Pass / 0 B` |
| a4 `T-SR1` 视频复验与定型 | 在 `pg-seed-gi-lab` 与高频贴图慢移序列跑 `video-parity.mjs --domain taa-output` 对 `1.0×` 32-spp `T2`（仅判 `E − U`），一次切换删旧 `static_lock/rgb9_max/0.9990` 分支并冻结内部分辨率链 | L2 | `videoJod >= 9.40`、`temporalPenaltyJod <= 0.25`、清晰度中位数 `>= 0.90`（`Overshoot <= 3%`），1650 Ti 3-Pass P50 `<= 1.75 ms`、`η >= 32%` |

### E · `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 天光-反弹解耦、`512²` 天气空间场与 `H31` 消偏

**在 `TSR-a` 消除重建侧 `Q12` 暗化后，全程以 `renderScale: 1.0` 及 `Ruler-v2` 多子线性集成参考（`--require-judge --seed-count 8`）执行物理对标。** 完整公式与蒙特卡洛推导见[架构 V2 §4、§5.2、§6.2](eengine-endgame-architecture-v2.md#62-usgrf-方向性天光-反弹解耦sharc-20-世界缓存分级混合反射与微缝多跳遮蔽pillars-2-4-6)。

| 施工子项 | 源码落点与替换机制 | 单变量证伪与整卡退出硬指标 |
|---|---|---|
| **1 · `USGRF` Pillar 1：3 级 `16 m` 云 BSM + `64×64×16` 云双散射光照体 + `0.06 ms` 零帧 `SkyCloudField`** | `CloudResources.ts:134, 640`、`clouds.ts:519, 1038`、`PhysicalSkyIblResources.ts`、`gi_world_environment.ts:39`、`gi_surface_cache.ts:2002`：将 `BSM_EXTENTS` 扩为 **`[2048, 14000, 65000] m`（`3×256² = 384 KiB`，近场 `16.0 m/texel`）**；新增每帧 **`64×64×16`（`0.50 MiB`）三维云双散射+闪电体发射光照网格**（将 `CloudView` 主步进压至 `3` tap/步）；用 **`0.06 ms` 单趟 `64² Oct + LDS SH-L2 + 事件驱动 128² GGX` `SkyCloudField`** 彻底替代 `PhysicalSkyIblResources` 的 `0.1 s` 节流 6 阶段状态机；将 `gi_environment` 与 `gi_surface_cache` 太阳云影全部接入 `USGRF` | ① `sebh` 大气与固定云层 `W-T0` 逃逸辐射闭合；② 天井破云阴影边界漏光消除；③ **`W6` 3 帧云内闪电脉冲（`f0..f2` 亮、`f3+` 灭）负控：间接漫射与反射 `f0` 同帧响应，`f3..f15` 迟到鬼影辐射严格 `= 0.000`**；④ `CloudView + SkyCloudField` 1650 Ti 耗时较旧路径净降 `>= 0.8 ms` |
| **2 · `USGRF` Pillar 2：`octFiltered` 方向性天光-反弹解耦、去 `63.97` 截顶与 `EnvDirect / MultiBounce` 分项闭合** | `gi_screen_probe.ts:18`、`opaque_deferred_lighting.ts:3340-3355, 4458`、`lib/term-attribution.mjs:35, 37`：废除固定 `1024.0` 乘数并改为当帧相机 `pre_exposure` 缩放（时域累积按 $E_{\text{cur}}/E_{\text{prev}}$ 重标定，既恢复室外 `65504/E_pre` 全量程又避免室内暗腔 `< 6.1e-5` `f16` 次正规色带），`octFiltered.rgb` 仅存纯有限距场景反弹，`octFiltered.a` 存双边滤波方向天空可见度 $V_{\text{oct,sky}}(\omega)$；粗糙高光（`GI/rough specular` Scope `348`）与漫射分项求值 $L_{\text{local}} + V_{\text{oct,sky}} \cdot L_{\text{SkyCloud,128}^2/\text{SH}}$；在 Capture 武装时直写 RGB `term_env_diff / term_env_spec`（`EnvDirect`）与 `term_gi_diff / term_gi_spec`（`MultiBounce`） | ① 旋转窄亮条/破云窗框下 `r = 0.18..0.45` 光泽 RelRMSE 下降 `>= 3×` 且室内封闭区天光漏光 `= 0.000`；② `terms-check.mjs` 闭合 E 名下 `EnvDirect` 与 `MultiBounce` 独立 RGB 分项（内部残差 `<= 0.1%`，且与 Cycles Light-Group 逐项对齐） |
| **3 · `H31` 噪声依赖偏差单变量剥离** | `PrevLitHistory.ts:106`、`gi_screen_probe.ts:1239, 1419, 2308`：在天光控制变量已从探针局部反弹剥离后，依次单变量解除/上调 soft-knee（`24`）、亮度上限与最大 tap 丢弃，复核同均值不同方差输入下的期望守恒 | 同均值高方差合成输入与 `hall` 中间调 EV `-2..+1` 负偏消除，且无非有限值或持续火萤发散 |
| **4 · `512×512` 共享世界天气空间场（`W5`）与主次命中 BSDF 统一** | 新增 `WorldWeatherClipmap`（`512² rgba8unorm` + `512² r16f` 顶视屋檐高度遮挡，天气关时 `0 B`），同时绑定 `NativeSurface`（`native_surface_weather.ts:485-528`）与 `GiHitMaterial`（`gi_hit_material.ts:87`）：删除积雪漫射 albedo 对 `sun_dir / V` 的依赖，统一相对 IOR `F0`（水膜 `1.333 → 0.0204`）、Lagarde 孔隙湿润暗化、水洼展平法线、多散射 DFG 与 `coat/base` 分层 `R+T+A=1` | ① 固定世界湿润/积雪交换太阳与视角，本征 albedo 漂移 `= 0%` 且屋檐下无假落雪；② 单跳白炉 `pg-t3-white-furnace` 与 **`detectClosedCavityFurnace`（封闭腔体多跳白炉 `mirror / glossy / rough`）** 同步 `PASS`（误差 `<= 3%`、跨档接缝 `<= 2.5%`） |

### F · `SHaRC 2.0` 快慢双窗 1 帧重置与 `M3b` 动态近场六类问题

| 原问题与动态天气扩展 | 验证设计与 `USGRF` 落地方案 | 退出硬指标（0 帧口径：看事件当帧有符号响应，`T90` 仅作诊断） |
|---|---|---|
| 1 · 动态灯 / 快门 / 闪电引发 GI 方块或百帧滞后 | 在 `gi_surface_cache.ts` 激活 **`SHaRC 2.0` 快慢双窗（`M_fast = 2` / `M_slow = 24`）方差触发同帧历史重置**：当空间脏页命中或 $\lVert L_{\text{fast}} - L_{\text{slow}}\rVert / \max(L_{\text{slow}}, \epsilon) > 0.20$ 时同帧执行 `M_slow ← M_fast`，**彻底删除 `:1534` 清零 `E_loc` 的黑块分支** | 单灯开关、快门阶跃与 `W6` 闪电在**事件第 0 帧即产生同向物理亮度跳变**（`T_95% <= 2` 帧，较旧 `119` 帧快 `60×`），`0` 有效零黑块，静止帧无额外闪烁 |
| 2 · 点光连续运动漏页 | 固定 receiver 轨迹扫过 Local VSM 页边与四角，核对滤核覆盖、请求页、映射代与粗细回退 | 无未声明缺页当亮，球底本影连续保持，首次暴露帧与 T0 遮挡一致 |
| 3 · 跨 cube 面与跨页近距偏移 | 以法线偏移后世界位置重新核对 cube 面、投影、页与过滤足迹，扫过六面交界 | 交界两侧与解析 T0 遮挡对齐，无折线断层 |
| 4 · 低模终结线 | 固定几何比较几何法线、着色法线自阴影微偏移与背侧可见性（加密网格仅作独立对照） | 原几何终结线无硬锯齿黑带，记录离散几何固有残差 |
| 5 · 动态大物与 `< 10 cm` 薄几何 | 近场动态实例 OBB / 精确簇求交与 `L0/L1/L2 World SDF` 按同帧姿态与 T0 对比 | 天窗、移动蓝盒、门框、细桌腿与 `< 10 cm` 薄件屏内外遮挡可追溯且 0 帧跟随 |
| 6 · 暗柱与亮庭院 1–2 px 白边 | 在 `TSR-a` 已闭合同实例深度去遮挡（`R10`）基础上，审计半分辨率 `GI / rough specular` 双边上采样深度/法线/平面距离权重 | 单列未腐蚀 1–2 px 前景/背景轮廓带：无亮庭院向暗柱渗白边，且内部细纹理不糊化 |

最后运行 `shutterAuto + movingBox + alcoveLightOrbit + 动态破云闪电` 四合一组合序列，并推进 **V3 中期集成验收**（以 `parity.mjs --case pg-lighting-parity --require-judge --seed-count 8` 集中复核六机位、S2–S5、封闭腔体多跳白炉、动态覆盖矩阵与 `minModeledTimeCoverage >= 0.85` Roofline 账本）。

## 4. 高风险路线的最小证伪实验与已定型否决边界

每行设计为具备依赖后 1–2 个工程日内可给出第一项否决证据的独立实验。**凡已通过 Turing 微架构占用率模型或蒙特卡洛积分证伪的负优化路线，直接标明“已证伪跳过”，不在生产树上重复踩坑。**

| 实验与依赖 | 最小对照、直接测量与微架构约束 | 淘汰条件与当前定型裁决 |
|---|---|---|
| **查询栈与 `Merged-CWBVH-8`，H/M5（接 C/D）** | **已证伪跳过 `WG=64 + 24 KiB` 未压缩二叉栈**（Turing `64 KiB/SM` 下仅 `12.5%` 占用率，非相干吞吐跌至 `28.8 kRays/ms` 负优化 `2×`）。直接在同一 V5 cut 上对比现役 `BVH2 WG=1` 与 **`Merged-CWBVH-8`（`WG=64`、`80 B` 合并共享平面八叉量化节点、`36 B` 内联三角、`uint2` 位栈 + `4.00 KiB` 16 层 LDS 短栈）**，先过薄板/共边 watertight T0，再测 200 株 MASK 实例与 32k 相干/非相干射线 | 任何 T0 漏命中、栈满变 `ESCAPE` 或 `shader-isa-audit` 检出 `> 0 B` spill（`VGPR > 64`）即停；1650 Ti 目标 `>= 1,500 kRays/ms` 相干、`>= 220 kRays/ms` 非相干 |
| **世界缓存与级联，C/E/F** | **已证伪否决纯 `3D Split RC`**（1650 Ti `11.4 ms` + `+40.1 MiB` + `49–280` 帧滞后）与**逐像素软件 `ReSTIR GI`**（`16.5 ms` + 墙角空间腐蚀）。在封闭漫反射盒、拐角发光体、交错薄墙与 3 帧闪电脉冲上直接验证 **`SHaRC 2.0`（活跃压实 + `SH-L2` 回灌 + `M=2/M=24` 双窗重置）+ `octFiltered` 天光解耦** | 能量随方向有效率漂移、阶跃响应 `> 2` 帧、出现 `E_loc = 0` 黑块或封闭腔体白炉增益/损失 `> 3%` 即回查键校验与 `UNKNOWN` 分支 |
| **方向光泽表示，E/H** | **已证伪否决 9 系数 `L=2` `SH-Exp` 作全局光泽表示**（`r = 0.18..0.55` RelRMSE 达 `140%–156%`）。直接验证 **`0 B` 增量 `octFiltered` 天光-反弹解耦（`.rgb` 场景反弹 + `.a` $V_{\text{oct,sky}} \times 128^2$ `SkyCloudIBL`）** 与 H/M7 三级粗糙度交接（`r < 0.25` 精确三角、`0.25..0.55` 交叉过渡、`r >= 0.55` 方向锥） | 旋转窄亮条峰值/半高宽失真、室内漏天光或 `detectClosedCavityFurnace` 跨档接缝 `> 2.5%` 即停 |
| 查询域与多视图，C/D | 大量离屏实例加单个镜中可见物；依次增大总实例域保持实际需求域相同，交换双 View 顺序 | 查询快照仍线性复制全域、屏外投射体丢失或旧代迟到覆盖新代即退回空间块分片准入 |
| 命中材质 `4C` 队列，C/E | 固定有效 hit 数，扫真实 route 数（`1..256`）与 VT bank 数；分类计数-扫描-散射对照 `R×C` 预留 | 分配仍为 `R×C`、超 128 路由落入黑色 `VOID` 或未解析数不闭合即停 |
| 主可见性与薄表面产品，G | 混合 2B++ 对照薄表面产品（及全 Compute 备选），在 `-1.58` MIP 偏置下测共面 MASK、近裁剪、混合 tile 与 Bistro 实际消费者 | 任一 winner、导数、VT 页或速度不一致先查根因；整帧四腿 ABBA 未达 `netWin: PASS` 则保留修正后 2B++ |
| 植被全链路光学，G | 单叶 → 单株 → 林段，独立切换几何 LOD、alpha mip、风场姿态、八面体 impostor 与冠层代理 | 可见跳变、正背光透射无法同时闭合或同株在 VSM 与冠层重复消光即否决该近似 |
| 体积介质、云光与实体折射，E/I | 均匀雾 T0 解析两段闭合 → 同三维密度场 OpenVDB Cycles `W-T1`（HG+Draine、`volume bounces >= 64/128`）→ 室内暗房雾 `W3` → 固定 `R, H` 平移相机离轴段 → 实体玻璃板/球 Snell+TIR+吸收 | 平移相机改变固定世界光段 `R → H`、屏幕光束与 Froxel 重复计入（`W2`）、室内雾漏晴空或实体玻璃出口错误即停 |
| 时域与 3-Pass 超分，TSR-a / TSR-b | `final-pixel-tsr-v2-parity-matrix`（`1.0/0.77/0.67/0.58`，`family 0..6` 含同实例柱遮挡 `R10`、慢移斜刃 `MTF50 & Overshoot <= 3%`、`8192` 高光 `R12`）+ `video-parity --domain taa-output` + 60 FPS Cycles 瞬时快门视频 `G-SR1` | 任一 `G-SR0` 指标劣于 `1.0×` TAA 或 14-Pass FSR3、能量偏差 `> 0.5%`、斜刃过冲 `> 3%` 或 Turing `> 0 B` spill 即否决 |

**六类射线单独记账。** 短程 opaque any-hit、短程 MASK any-hit、相干镜面 closest-hit（`r < 0.25`）、中粗糙镜面（`0.25 <= r < 0.55`）、非相干漫射（世界出生/补查）、动态 TLAS refit 后的混合查询。逐类记录请求数、真正进入 `Merged-CWBVH-8` 或三级 SDF 的条数、`HIT / CLEAR_TO_END / ESCAPE / UNKNOWN` 分布、平均步数、着色耗时与四腿 ABBA 净收益。

## 5. V3 后的生产切换与终局收口（G → I）

### G · 可见性、材质产品与植被

先解决 `view_geometry_route.ts` HW index 切片截断、共面 winner 和 indexed primitive 可恢复性，再在 `TSR-a` 冻结的 `-1.58` MIP 偏置下测 2B++ 薄表面产品稀疏扩展。按 `Visibility → NativeSurface（含 512² WorldWeatherClipmap）→ GI/HybridReflections/Direct/Temporal/VT` 完整写域验收。若薄表面产品与修正后 2B++ 画质等价且四腿 ABBA `netWin: PASS`，按单次 ownership 切换并删除旧 MRT 绑定；否则保留修正后 2B++。

植被由 Cooker、远景几何、MASK、主视图、VSM、`Merged-CWBVH-8`、GI、反射和运动向量共同交付。由单叶到单株到林段再到代表性密林逐层闭合投影覆盖、双向透射、冬季冠层挂雪与风场速度。

### H · `Merged-CWBVH-8`、内联微缝 `AO_mb`（退役 `ContactAoPass`/`XeGtao*`）与 `HybridReflectionsRuntime`

分两步在单一 `master` 树串行闭合（`H/M5` → `I/M6` → `H/M7`，或 `H/M5` 验证完精确命中接口后移交 `I/M6`）：
1. **`H / M5` 统一高速查询与微缝多跳遮蔽**：
   - 将 `GiSceneQuery.ts`、`GiExactTrace.ts` 与 `gi_scene_query.ts` 一次切换至 **`Merged-CWBVH-8`（`WG=64` + `uint2` 位栈 + `4.00 KiB` LDS 短栈 + `36 B` 内联三角）**，通过 `shader-isa-audit.mjs` 确认 Turing `<= 48 VGPR`、`0 B` spill。
   - 在屏幕探针近场深度邻域内联 `< 0.35 m` 4 方向视界扫描输出弯曲法线 $\mathbf{n}_{\text{bent}}$ 与 Jimenez 多跳反照率遮蔽 $AO_{\text{mb}}(\rho) = \frac{V_{0.35}}{1 - \rho(1 - V_{0.35})}$；移除 `opaque_deferred_lighting.ts:4433, 4693` 标量 `mat_occ` 对 GI 的二次乘算；**同批提交删除 `ContactAoPass.ts`、`shaders/ao/contact_ao.ts` 生产挂载以及仓内 7 个零引用 `XeGtao*` 死代码文件**，由 `evaluateZeroWhenOff` 与 `detectClosedCavityFurnace` 双重签收。
2. **`H / M7` `HybridReflectionsRuntime` 分级反射与 `R9` 虚像运动**：
   - 将 `render/reflections/SssrRuntime.ts` 及其 Scope/配置正名为 **`HybridReflectionsRuntime`**（`roofline-model.mjs` 已兼容新旧键名）。
   - 落地全域无截尾 VNDF、异法线 `coat + base` 双瓣条件采样、分层风险压实队列（替代 `85,680` `atomicAdd` 截断）、三级粗糙度物理连续路由（`r < 0.25` Hi-Z → `Merged-CWBVH-8` 精确三角命中着色；`0.25..0.55` 短距 Hi-Z/SDF → `SHaRC 2.0 + 128² SkyCloudIBL` 与 `octFiltered` 锥平滑淡入；`r >= 0.55` 直读 `octFiltered`）及 HPG 2026 兼容性引导邻居时空降噪。
   - 从精确几何命中导出对方实例上一姿态变换计算的**解析平面/近轴曲面虚像运动向量、反射主导度（闭合 `R9`）与降噪方差光泽反应度（闭合 `R4`）**，移交 `I / TSR-b`。

### I · Froxel `(LocalGI, V_sky)` 体积介质耦合（退役 `LightShaftsPass`）、实体折射与 `TSR-b` 最终重建

1. **`I / M6` 体积介质分段闭合与实体玻璃折射**：
   - **退役重复光束（`W2`）与根治室内雾漏光（`W3`）**：当 `FogView` 活跃时硬性裁剪并退役屏幕空间 `LightShaftsPass`（`0 Pass / 0 B`）；在 `shaders/atmosphere/volumetric_fog.ts` 注入 `SHaRC 2.0` 局部多跳辐照度 + `L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}(\mathbf{x})$ × `SkyCloudField SH-L2` + 3 级 `16 m` 云 BSM + 局部 VSM 阴影，消除室内 `+28,560%..+47,177%` 晴空泛白雾；为反射与折射实现 `R → H` 离轴介质段 `(T_RH, S_RH)`。
   - **同密度场 OpenVDB Cycles 体积对标（`W-T1`）**：将引擎当帧三维云/雾密度网格无损导出为 OpenVDB 送入 Blender Cycles（HG+Draine 双散射 Mix Shader、断言 null scattering、`volume bounces = 64` 并以 `128` 检验零截断），验证体积透射与银边内散射物理一致性。
   - **实体玻璃折射与多域核账**：接通 `CanonicalMaterial.ts` 与 `NativeTransparency.ts` 的正反面 Snell 折射、TIR、Beer-Lambert 体积吸收与 `Merged-CWBVH-8` 屏外/多层出射，在雾前（`:2542`）、OIT（`:2649`）、环境后（`:2794`）、TSR 输出（`taa.output`）与独立透明后（`:2949`）逐域核账，透明关闭时专属资源 `0 Pass / 0 B`。
2. **`I / TSR-b` 终局时域重建与 60 FPS 物理视频放行**：
   - 在 `NativeTaaRuntime.ts` 接通 `H/M7` 的 `R9` 虚像运动/`R4` 方差反应度与 `I/M6` 的 `R5` `Separate Translucency` 时域稳定；解耦 `RendererConfig.ts:65-72` `"balanced"` 几何 LOD 与 `renderScale`。
   - 扩展 `dynamic-t1.mjs` 导出连续 60 FPS 样条相机轨迹（覆盖室内外穿梭、镜中动体、动态破云光柱与冬季降雪湿润场景）至 Blender Cycles（**强制瞬时快门 `use_motion_blur = False`** + 多子线性集成确保参考双跑自噪声 `videoJod >= 9.7`），联合 `video-parity.mjs` 输出 `live/T2`、`T2/Cycles`、`live/Cycles` 全套 `ColorVideoVDP` 与逐帧 FLIP 分布。
   - 在两档设备执行采用门 `G-SR1`（`E(0.67)−U` 相对 `E(1.0)−U` 单侧非劣效：`ΔvideoJod <= 0.15 JOD`、整帧 GPU 时间净省 `>= 30%`），锁定默认 `0.67× → 1.0×` 生产超分档。

## 6. 半年资源安排与取舍

| 参考窗口 | 单树单卡串行关键路径 | 不占 GPU 时可提前准备的 CPU/静态工作 | 延误时优先保留 |
|---|---|---|---|
| 第 1–4 周 | `A1 → A2 → A3 → R0a → R0b → B` + `TSR-a0/a1` + `Ruler-v2`（**均已闭合/就绪**） | C 的墓碑哈希、空间脏位图与 17 层栈纯 CPU 反例 | 可信完备标尺与无偏光源集合优先，不预设固定帧率上限 |
| 第 4–8 周 | **C**（`SHaRC 2.0` 压实底座、`L2 ±161 m` SDF、4C 材质与 `T2` 复位）→ **D**（物理资源账、关闭态 0 B 与 ABBA）→ **TSR-a**（`a2–a4` 3-Pass 移植与 `Q12/R12` 消暗） | `Merged-CWBVH-8` 离线/CPU 量化节点构建器与 watertight T0 自检 | 优先保住 `T2` 可复现性、活跃压实去全表扫、关闭态 0 B 与 3-Pass 零溢出能量无偏 |
| 第 8–13 周 | **E**（`USGRF` 零帧天空云闪电、`octFiltered` 解耦、`512²` 天气场、`H31`）→ **F**（`SHaRC 2.0` 双窗 1 帧重置 + M3b 六类动态）→ **V3** 中期集成 | OpenVDB 密度导出脚本、主可见性切片扫描与植被覆盖反例 | 优先完成 `0` 帧天空云闪电共源、`EnvDirect/MultiBounce` 闭合与 M3b 六类动态判例 |
| 第 13–20 周 | **G**（主可见性与植被）→ **H/M5**（`Merged-CWBVH-8` + 微缝 `AO_mb` 退役 `ContactAO/XeGtao`）→ **I/M6**（Froxel 耦合退役 `LightShafts` + 实体玻璃）→ **H/M7**（`HybridReflections` + `R9`） | 60 FPS 连续样条轨迹导出与 Cycles 瞬时快门多子序列缓存身份校验 | 生产一次切换并彻底清理被退役 Pass 与死代码；未净胜表面候选保留修正后 2B++ |
| 第 20–26 周 | **I/TSR-b**（`R5` 透明、Cycles 60 FPS 视频与 `G-SR1`）→ **J**（1650 Ti / 2060S 双设备总验收与目视签认） | 复用同身份多子 T1 参考与已通过收据 | 优先消除可见时域/光路/天气失效；缺第二设备实机时如实标待验证，绝不降门槛 |

日历只表达投入顺序。高投入非主线候选（无 Tensor Core 神经重建、纯 3D Split-RC、逐像素软件 ReSTIR GI、全 Compute 直出）已按定量推算排除或降为受限实验，任何正式验收参数变化按根规则由用户确认。

## 7. 证据、退出与回退

### 7.1 每个模块如何运行

1. **L0 先判确定性错误（`< 1 min`，纯 CPU）**：运行点名单测（`node tools/test-node.mjs --strict <named-files>`，严禁跑全库测试套件）、`node tools/check-docs.mjs`、`node tools/style-guard.mjs <modified-files>` 与 `npm --prefix engine run typecheck`。
2. **L1 单变量快速证伪（`<= 120 s`，独占 GPU 锁）**：单机位或单事件（如 `wgsl-identity`、`terms-check`、`velocity-check`、`final-pixel-tsr-v2-parity-matrix`、`W6` 3 帧闪电负控），连续两个假设被推翻立即回退查源码。
3. **L2 整卡闭合集中取证**：静态对标统一走 `parity.mjs --require-judge --seed-count 8`（先验 `t1-judge-floor.py` `gateResolvable: true`）；多跳守恒走 `detectClosedCavityFurnace`；性能走 `roofline-ledger.mjs audit`（`minModeledTimeCoverage: 0.85`）、`zero-tax` 与四腿串行 `abba`（`nullResidualMs` 已标定，`aDrift/bDrift <= 5%`，逐段时钟 `<= 2%`，`gcdNs < 1000 ns`）加 `shader-isa-audit.mjs` 零溢出验证。

### 7.2 J 的正式验收矩阵

| 维度 | 输入与必须交付的证据 | 无法判定时 |
|---|---|---|
| 物理与画质 | `T0`、`T1`（`--require-judge --seed-count 8..16` 多子线性集成）、`T2`（仅限 `E − U`）、`T3`（单跳 + `detectClosedCavityFurnace` 封闭腔体多跳白炉），11+ 子项（含 `EnvDirect / MultiBounce` 独立闭合）`<= 0.1%`、五类 BSDF、实体玻璃与同密度 OpenVDB 云雾、`JOD >= 9.5`、`FLIP 均值与中位数 <= 0.05`、`< 0.1 >= 90%`、14 项现象卡全 `"到位"` | 任一光路缺失、参考对 `gateResolvable: false` 或误差分母未冻结，保留待验证 |
| 动态与天气 | 60 FPS 同世界逐帧 Cycles 瞬时快门（`use_motion_blur = False`）对照：镜像物移动、运动灯、动态破云光柱、云内闪电 3 帧脉冲（`0` 帧响应、`0` 迟到鬼影）、冬季积雪/降雨湿润空间场、急甩、风场 WPO、去遮挡、分辨率切换 | 只有 `T2` 或 Cycles 关键帧插值时，完整物理视频仍待验证 |
| P1 硬件屋顶 | GTX 1650 Ti 与 RTX 2060 SUPER 同域 P50/P95、真实唯一 Scope、`modeledTimeCoverage >= 0.85`、冷/热字节、ALU/TEX、`shader-isa-audit` Turing `0 B` spill、整帧与增量四腿 ABBA `netWin`（`0.67×` 生产档参考目标：1650 Ti `~7.72 ms`、2060S `~3.15 ms`） | 仅有理论推算或未锁住 `<= 2%` 时钟漂移时保留缺证，不给实测效率结论 |
| P2 动态长尾 | 运动、VG 批量发布、VSM 失效、VT 缺页、PSO 首次使用、雷暴天气阶跃复合窗口：`P99/P50 <= 1.85`、`Max/P50 <= 2.50`、`Max − P50 <= 25 ms`（无固定 `16.67 ms` 上限） | 样本不足、单次截断在 45 帧内或过滤掉尖刺帧时补测 |
| P3 冷启动 | 首帧 GPU 完成、完整着色、请求/有效字节、解码、PSO 编译窗口、资产与 `SHaRC 2.0` 光照分别收敛 | 缓存条件不明或仅有页面 ready 时间时不能证明冷启动改善 |
| P4 零驻留税 | 关闭 AO、反射、GI、Bloom、体积云、降水闪电、天气场、TSR（`bypass`）及退役 `ContactAoPass / XeGtao* / LightShaftsPass`：关闭当帧无专属新工作，最后 fence 后严格 `0 Pass / 0 B` | owner 截断或物理分配未去重时保留关闭态缺证 |
| 最终目视 | `1.0×` 原生与 `0.67×` `TSR v2` 超分、室内/室外、金属/清漆/实体玻璃、密林与冬季动态云雪天气，在两档准入工作集内复看 | 用户实机确认单列，自动打分无法替代 |

### 7.3 如何防止完成计划却没有达到画质或性能目标

**从 A 与 `Ruler-v2` 开始维护同一份硬差距表。** 每张生产卡退出时必须同时交代四件事：① 移动了哪一项物理真值（`U − C` 或 `E − U`），且没有靠 `EnvDirect` 过亮冲抵 `MultiBounce/AO` 过暗；② 封闭腔体多跳白炉三档粗糙度是否仍守恒；③ 四腿 ABBA 实测耗时与 `T_floor / η` 距硬件物理极限还有多少可回收余量（`wasteMs`）；④ 特性关闭后是否保持 `0 Pass / 0 B`。

| 对照范围 | 必测内容与起点 | 产品决策 |
|---|---|---|
| 已知静态 | `pg-lighting-parity` 的 `hall`、`floor`、`shafts`、`corridor`、`atrium`、`glass` 各自对多子集成 Cycles（`glass` 含 alpha 与实体折射双参考） | 每个机位逐项满足 `JOD >= 9.5`、`FLIP 均值与中位数 <= 0.05`、`< 0.1 >= 90%`，不跨机位平均 |
| 动态天空与冬季天气 | 室外厚阴云遮日、破云光柱扫过天井、3 帧云内闪电脉冲、屋檐内外积雪/降雨湿润切换、室内暗房与室外浓雾交界 | 固定三维密度场对 OpenVDB Cycles；闪电熄灭后 `0` 鬼影，室内雾 `0` 晴空泛白，主次命中 `0%` 本征 albedo 视角漂移 |
| 动态连续视频 | `1.0×` 与 `0.67×` 各跑相机运动、静镜移动物、动态灯、遮挡切换、WPO、动态天气、流送及组合事件 | `live/Cycles` 瞬时快门完整序列给 `ColorVideoVDP videoJod >= 9.5`，`live/T2` 与 `T2/Cycles` 严格分层归因 |
| 14 项现象覆盖 | `compare-metrics.py` `PHENOMENA` 14 键逐位姿完整填写 | 不适用只接受预先说明的物理原因，整组覆盖全部 14 键且达 `"到位"` |

### 7.4 结果与迁移规则

每项结论记录 `假设 → 版本与输入 → 同域参考 → 正负控制 → 实际结果 → 未覆盖边界 → 下一决策`。生产切换时在一个模块内同步变更 producer、产品、全部直接消费者、编译与资源键、失效、关闭、退休和诊断，并**立即删除原路径的退役 Pass 与死代码文件**。交接时更新本文 §1 当前状态，性能与画质实测收据归[统一账本](../performance/README.md)。
