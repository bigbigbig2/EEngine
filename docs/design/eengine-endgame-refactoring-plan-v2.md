---
id: design/eengine-endgame-refactoring-plan-v2
state: current
verifies:
  files:
    - docs/design/eengine-endgame-architecture-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - tools/tests/diagnostics-gate.test.mjs
    - docs/workstreams/geometry-lod-coverage.md
    - docs/workstreams/geometry-streaming-convergence.md
    - docs/research/2026-12-12-diagnostics-truth-and-roofline.md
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
    - tools/diagnostics/lib/roofline-model.mjs#evaluateSteadyRoofline
    - tools/diagnostics/lib/roofline-model.mjs#evaluateZeroWhenOff
    - tools/diagnostics/lib/roofline-model.mjs#evaluateAbba
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
---

# EEngine 终局重构计划 V2 · 依赖、证伪与交付顺序

**本轮以[终局架构 V2](eengine-endgame-architecture-v2.md)的七个跨系统合同为设计依据。** 本文是全引擎重构的执行入口，统一维护 A–J 的状态、范围、依赖与退出条件。实测归[统一账本](../performance/README.md)。周次用于估算投入，节点以证据为准。

## 1. 当前状态与执行顺序

**R0b 与 B 已闭合；全线统一按用户确定的单工作树、单卡严格串行顺序在 `master` 上推进：`C → D → TSR-a → E → F → V3 → G → H（M5 → M7 虚像运动引导）→ I（M6 → TSR-b 终局闭环）→ J`。** 不拆并行工作树、不开并发 GPU 任务。接手只需读本节、对应施工卡和[验证入口](../VALIDATION.md)，旧实验按需查证。

| 进度 | 已有证据 | 下一责任与边界 |
|---|---|---|
| A 已按测量范围交付 | A1 `a7ad98eb` 集合与判定，A2 `c1cb4c06` 采集，A3 `bb1fd764` 参考与成本。见[适用域](#资格与适用域) | Q8–Q11 仍有限制。T2 重访失败交 C，P4 归属与峰值交 D。动态表的 PASS 表示有测量证据，画质另判 |
| R0a 已提交 | `941c5e28` 统一观看条件 Q13、判定档配置、局部/HDR 报告与计时检查 | Q15 仅作报告，深度、法线、实例边缘及局部双种子地板仍缺证。旧 128 spp 只供定位 |
| **R0b 已闭合** | `--ready-only` 首帧与清理实机通过；`Q14` 判定档 `hall,floor` 双种子基线、门禁单位参考地板（`t1-judge-floor.py`）与 `hall` 合并反弹上限（无截断）已落盘；`Q16` 热会话 L1 代码与负控单测就位；`Q17` 锁频支持结论、逐段时钟防掩盖与 `32 ns` tick GCD 已实机闭合（见[§2.9 闭合记录](#29-r0--b-前置对标补强)） | 引擎 FLIP（`~0.20` vs 参考对地板 `~0.10`）、最差 ROI 与暗部 EV 漏光高出地板 `2–3×`，原样交 B/E；`1024 spp` 不降噪开焦散对 `9.5 JOD / 0.05 FLIP` 终局门禁不可分辨（`seedPair` JOD `7.025/7.069`），限制适用域并交 E/J 通过双种子线性均值/增 spp 或 `--no-caustics` 分解升级；`Q16` 实机认证挂 C/D 启用热会话前；`Q17` 完整 ABBA 随 D 首次判 `netWin` 执行 |
| **B 已闭合，C 接棒（单树单卡串行）** | B1 局部光基址/跨切片/全消费者接收集合统一、B2 `C4` 分层无偏概率与双瓣目标/控制变量镜面残差/存活校验/RGB 三项分瓣闭合（`terms-check` 3 机位 + 4 负控全绿，`wgsl-identity` 0 Pass / 0 B）、B3 `GiLightGrid` 无截断全量上传 + Top-32/64 与页尾池两层无偏 RIS 全部实机通过（见[§3 B 闭合记录](#b--让每个光源可达并可计量)）；`hall,floor` 对 R0b `seed 0` FLIP 分别降至 `0.1892 / 0.1966`（`<0.1` 升至 `22.64% / 15.41%`） | 当前唯一在途卡为 **C**（GI 查询、表面缓存哈希/脏集合、T2 重访复现性与 `floor` 尾窗漂移）；C 闭合后串行进入 **D**（立资源账、修 `perf.capture > 45` 帧上限、完成四腿 ABBA `netWin` 标定），随后串行进入 **TSR-a → E** |
| **时域超分三段式嵌入已定型，`TSR-a0/a1` 测量与预言机底座已就绪** | [架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建)已核定 `R1–R12` 与 `Q12` 源码根因及 **3-Pass 单历史直出 `Native TSR v2`** 架构（GTX 1650 Ti 预算 `~1.55–1.70 ms`，激活态 `+16.39 MiB`、`bypass` `0 B`）；**`a0` 插桩微修（`fsr3JitterPhaseCount` `Math.ceil`、`taa.output / post_taa_hdr`、Scope `375`、`roofline-model` 单历史写下界、`video-parity --domain taa-output`）与 `a1` 多尺度三臂 `T-SR0` 预言机（`final-pixel-tsr-baseline-matrix` / `final-pixel-tsr-v2-parity-matrix` + `family 6` + ISO 12233 斜刃 `MTF50/Overshoot` + 4 项负控）代码与 L0 单测已落地** | 拆为三段串行嵌入：① **[TSR-a](#tsr-a--超分测量与重建选型)**（紧接 D 后、E 前，底座已可直接开跑实机 L1）：消费 C 的可复现 T2 与 D 的 ABBA/资源账，一键跑 `final-pixel-tsr-baseline-matrix` 落盘 `a2` 基线后即进入 `a3/a4` 3-Pass 移植，根治 `R10/R12/Q12` 并冻结 `-1.58` MIP 偏置交 E/F/G/H；② **H/M7**：交付虚像运动引导（`R9`）；③ **I/TSR-b**：接通 M6 透明响应（`R5`）、60 FPS Cycles 瞬时快门视频与 `G-SR1` |

**交接规则。** 本节维护进度和下一步，[资格矩阵](#a-的三段提交与资格矩阵)限定测量能支持哪些结论。§2.6–2.8 是 A 的历史记录。新发现直接记到最先能修复它的生产模块，避免在 R0 前置范围内累计后续专项。实测与原始收据分别归[统一账本](../performance/README.md)和 `.local/`。

**物理判定分辨率（2026-12-13 定）。** B–H 各卡的光传输物理对标一律在 `renderScale: 1.0` 下执行。默认 `0.67` 的工具（如 `video-parity`）在 B–H 物理卡中显式传 `1.0`，而 `0.67` 超分重建误差与整帧盈亏单列在 `E − U` 层由 `TSR-a / TSR-b` 专责考核。将 `TSR-a` 置于 `E/F/G` 之前是为了先消除 `1.0×` 与 `0.67×` 共有的 `Q12` 凹映射暗化、`R10` 同实例自遮挡失明及确定 `-1.58` MIP 偏置下的真实 VT 页压力，防止上游材质、柱边去遮挡与页表准入被旧重建器污染（见[架构 V2 §7.1–§7.2](eengine-endgame-architecture-v2.md#71-现役生产路径与源码根因)）。

**接入基线。** `1d9f44da` 已包含 `a3cfe994` 的 Roofline 工具和 M8 的部分 VSM/资产修改，真实长尾由 D 复核。`018eff6b` 保存 M4 反射在途实现，S2、主厅、分项和性能仍待复验。接手时记录 HEAD、受影响文件实际内容、生成 WGSL 与产物指纹。A 的采集路径与普通生产路径分别记录身份。缺少合格速度、亮度、计时或内存信号时，涉及该信号的决策保留待验证。文中 `文件:行` 以 `eca9daa3` 为准，落笔前按符号复核，失配的行号不作为证据。

| 次序 | 交付闭环 | 主要依赖 | 先做的理由 | 进入下游所需结果 |
|---|---|---|---|---|
| A | 可信对照与证据身份 | 当前可复现构建 | 修复生产信号读错、测错范围、失败样本被漏掉 | 按[资格矩阵](#a-的三段提交与资格矩阵)分段开放：A1 集合与判定，A2 采集 ABI，A3 参考与成本 |
| R0 | 对标补强（§2.9） | A 整卡 | 参考设置与观看几何一变，B 起所有结论都要重算，越早换成本越低 | Q13–Q17 |
| B | 直接光与 GI 光列表的完整性 | R0b 共同基线、A 的分项和集合校验 | 错误光源集合会污染所有采样与阴影对比 | 光 ID、概率、分项及多灯可见性基线可信 |
| C | GI 查询、缓存、动态失效与恢复 | R0b 共同基线、A 的版本、计数和动态对照 | 先排除复位、地址、状态和容量导致的表观噪声 | 有效域、缺失原因、恢复与事务生命周期可追踪 |
| D | 工作集准入、流送、PSO 与长尾 | B/C 的真实光列表与查询高水位、A 的关闭态筛查 | 新索引、材质产品、TSR 新增历史和四腿 ABBA 判胜都依赖精确分配账与 `perf.capture` 长窗 | 两档可准入规模、关闭态 0 B、四腿 ABBA 标定与编译增量有证据 |
| TSR-a | 3-Pass TSR v2 核心移植、Q12 消暗与内部分辨率链冻结 | C 修复后的可复现 T2、D 的资源账与 ABBA 标定 | 先消除重建侧 `4.3%` 暗化（`Q12`）与同实例深度去遮挡失明（`R10`），再进 E/F/G 可彻底杜绝跨模块归因污染并锁定 `-1.58` MIP 下的真实 VT 页压力 | 过 `G-SR0`（解析 + T2 + Roofline）、3-Pass 核心一次切换、冻结内部分辨率链 |
| E | 主次命中 BSDF、环境与估计器 | B、C、TSR-a（已剥离重建侧 Q12 暗化）、稳定的 M4 对照 | 在无暗化重建基座与 `1.0×` 物理判定口径下，材质、入射与上游 H31 误差可逐项精确闭合 | 同输入的主次命中、环境与逐瓣误差可判定 |
| F | 动态近场与局部阴影，完成 M3b 范围 | M4、B–E 及 TSR-a（已闭合 R10 柱边深度去遮挡与薄件锁） | 排除 TSR 柱边伪影后，精确确认哪些动态误差来自几何、缓存、滤波或阴影页 | 六类动态判例闭合后才有 V3 资格 |
| V3 | 原路线中期集成验收 | M4、M3b、TSR-a、相关测量资格 | 在大规模换表示前冻结可工作的真值与性能基线 | 失败项回到责任模块，复核合格再切换下游 |
| G | 主可见性、材质产品与植被表达 | V3、TSR-a 冻结的 `-1.58` MIP 偏置与薄脊线锁 | 在真实超采样纹理请求压力下解决 overflow、输入身份、VT 驻留和针叶覆盖率 | 所有消费者完整、代表内容同条件净胜或保留基线 |
| H | 分层查询、间接光、镜面和局部光可见性 | M5 需 V3、F 查询合同与 G 表面接口；M7 另向 TSR 输出虚像运动（`R9`） | 依据射线类别选后端，同时为 TSR 产出经验证的镜面虚像运动与反射主导度 | 查询、光照和 `R9` 虚像时域引导端到端可核验 |
| I | 介质、透明、天气与 TSR-b 终局时域闭环 | M6 需 E、G、M5；TSR-b 消费 H/M7 的 `R9` 与 M6 的透明响应（`R5`） | 接齐最后两项上游信号后，以连续 60 FPS Cycles 瞬时快门视频与 `G-SR1` 闭合默认 `renderScale` | 重建真值（`E−U`）与独立物理视频真值（`E−C`）同时闭合 |
| J | 双设备、跨场景发布资格 | 全部在范围内的生产变更 | 单卡开发后在两档设备共同集与极限准入集做总决算 | 正式证据、未达项及用户实机目视结论 |

```mermaid
flowchart LR
    A[A1–A3 可信对照] --> R0a[R0a 参考规范]
    R0a --> R0b[R0b 实机校准]
    R0b --> B[B 光源集合 · 已闭合]
    B --> C[C 查询与 T2 复位]
    C --> D[D 资源账与 ABBA 标定]
    D --> TSRa[TSR-a · 3-Pass 核心移植与消暗]
    TSRa --> E[E · BSDF 环境与 H31]
    R0b -.->|M4 快照| E
    E --> F[F · M3b 动态近场六类问题]
    F --> V3[V3 中期集成]
    V3 --> G[G · 主可见性 VT 与植被]
    G --> HM5[H · M5 共享查询与间接光]
    HM5 --> IM6[I · M6 介质与透明]
    IM6 --> HM7[H · M7 镜面命中与虚像运动 R9]
    HM7 --> TSRb[I · TSR-b 透明 R5 与 G-SR1 终局闭环]
    TSRb --> J[J · 双设备发布资格]
```

整条主线在单一 `master` 工作树上逐卡串行合入与取证；仅只读源码分析、离线脚本准备或公式推导可在不占 GPU 锁的前提下预先梳理。G 的竞争方案被否决时，冻结经纠正的现役 2B++ 接口即可推进 H。H 的精确路径只覆盖部分射线时，I 仍可做已覆盖域；缺失域继续记在发布缺口内。

### 1.1 原路线与 V2 的执行关系

按实际消费的产品承接[原光照路线](eengine-lighting-shading-architecture-2026-12.md)中 M4 → M3b → V3 → M5 → M6 → M7 的先后约束，M8 可独立复核。具体进入条件统一按本文判定。研究中的全量 BVH8、统一降噪器、全 Compute 直出与神经重建都可被否决。

| 生产边界 | 必需输入 | 可以后置的工作 |
|---|---|---|
| M4 | A 的反射分项、屏内外身份、亮度与成本对照。S2 与主厅分别报结论 | 新 BLAS、全材质重编、双卡发布矩阵 |
| M3b = F | A 的首帧动态信号；B 的实际灯源和遮挡集合；C 的失效、查询和恢复；D 的相关峰值与 VSM 页证据；E 的光路归属和真实受影响材质 | 全引擎显存仲裁、所有 BSDF 扩展、全场景 BVH 和完整天气系统。与本卡无交集的 B–E 项另列责任模块 |
| V3 | 原机位、原缺陷、M4 与 F 的真实生产结果，因 A 失效的旧结论已补证 | 扩场景与发布级动态长序列在 J 验收。需要全量执行时按根规则取得明确指令 |
| M5、M6、M7 | G 冻结可供后续使用的表面产品。H 先交付 M5 的查询和分瓣接口，I 交付 M6 的光段与透明，H 再闭合 M7 镜面命中。I 的最终重建消费三者稳定结果 | 可提前做隔离对照。M7 不作为 M6 接口开发的前置 |
| M8 与 J | D 对 M8 既有实现做增量复核，补 PSO、峰值和动态长尾。J 复核 B–I 全部在范围内的能力 | 缺场景、缺卡、缺光路一律留缺口，不用日历日期关闭 |

### 1.2 产品所有权边界与单树单卡串行排程

**单树单卡串行原则（2026-12-12 用户确定）。** 全引擎重构不再拆分多棵 `git worktree`，也不做多卡或多模块并行编码合入；全程在单一 `master` 工作树与单块目标 GPU 上按模块卡严格串行推进。下表保留的三大产品域仅用于约束**单次改动的职责与文件所有权边界**（防止跨层越权修补，例如禁止在 TSR 内用经验压暗/锐化掩盖上游光照漏光或纹理缺页），缩写路径相对 `engine/src/`。

| 产品所有权域 | 长期负责的产品与主要写入范围 | 向下游串行卡移交的不变量与证据 |
|---|---|---|
| 1 · 光照与材质域 | `render/lighting/`、`GiLightGrid.ts`、`GiHitMaterial.ts`、`shaders/gi/gi_hit_material.ts`、`shaders/opaque_deferred_lighting.ts`、`render/reflections/`、`shaders/sssr/`、`NativeTransparency.ts`、`native_transparency.ts` | 稳定光源集合、物理单位、逐瓣贡献与 PDF、材质本征值、透射段、反射主导度与虚像命中距离（`R9`）。附解析或 Cycles 误差与实际成本 |
| 2 · 几何与查询域 | `render/gi/` 与 `shaders/gi/` 中查询、缓存、屏幕探针和调度，`ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、可见性、植被与几何烘焙 | 唯一 winner 表面与命中身份、姿态、覆盖、有效域、距离、属性及未解析原因。附 T0、动态首帧、T2 冷态可复现复位、缓存与查询成本 |
| 3 · 执行与重建域 | `ResourceAccounting.ts`、VG/VT 驻留、流送、PSO、FrameGraph、`RenderTargets.ts`、`TemporalFabric.ts`、`FinalPixelAbi.ts`、`NativeTaaRuntime.ts`、`SurfacePresentPass.ts` | 物理分配去重与退休、设备准入、工作量与计时归属、深度/运动历史与 [3-Pass Native TSR v2](eengine-endgame-architecture-v2.md#72-3-pass-有状态-native-tsr-v2-架构与否决边界)（`TSR-a` 核心与 `TSR-b` 终局闭环） |

#### 从 C 到 V3（单卡串行）

| 串行次序 | 核心改动范围（按产品域解耦验证） | 整卡闭合与进入下一卡的硬条件 |
|---|---|---|
| **1 · C 查询、缓存与 T2 复位** | 定位并修复 `t2-check.mjs` 同机位二次到访（`A→B→A` / `A→A`）漂移与 `floor` 360 帧尾窗漂移；修复 `gi_surface_cache.ts` 哈希删除断链、64+64 联合脏盒截断、快照超限恢复与 17 层查询栈边界（接 B 已闭合的两层无偏 GI 光表） | 点名缓存/查询单测与 GPU Oracle 通过；`t2-check.mjs` 二次到访合格，为 `TSR-a` 的 `T2` 视频超采样真值解除前置阻塞 |
| **2 · D 资源账、关闭态与 ABBA 标定** | 核实并修复 AO、SSSR、GI 关闭态残留至最后 fence `0 Pass / 0 B`；建立 `ResourceAccounting` 唯一物理分配峰值账；修 `perf.capture` 单次 `45` 帧字节上限以支持长运动窗口；完成 1650 Ti 完整四腿相同两臂 ABBA `netWin` 标定与 M8/冷 PSO 复核 | 唯一物理峰值与关闭态零残留有实机收据；四腿 ABBA 噪声地板落盘，为 `TSR-a` 单变量机制盈亏判定提供合法计时标尺 |
| **3 · TSR-a 核心重建移植与消暗** | 按[架构 V2 §7.2–§7.5](eengine-endgame-architecture-v2.md#72-3-pass-有状态-native-tsr-v2-架构与否决边界)升级 `T-SR0` 解析矩阵预言机（`0.67×` + 同实例深度遮挡 + 斜刃 `MTF50/Overshoot`），补 `taa.output` 图内 tap，优先从仓内 `passes/fsr3/` 与 MIT `@pmndrs/upscaler` 移植落成 3-Pass `Native TSR v2` 核心（含 `RenderTargets.depthPrevious` + `expected_depth` 修 `R10`、8 帧块阴影变化、独立 `r8unorm` 收敛历史 `M_t`、膝点线性域修 `Q12` 重建侧 `4.3%` 暗化、`-1.58` MIP 偏置） | 过 `G-SR0`（细线、斜刃清晰度、闪烁、能量偏差 `<=0.5%` 逐项不劣于 `1.0×` 原生 TAA 与仓内 14-Pass FSR3，1650 Ti 3-Pass P50 `<=1.75 ms`、`0 B` spill、`bypass` `0 B`）；一次切换删旧分支，冻结内部分辨率链交 E/F/G/H |
| **4 · E（含 M4 复验）BSDF 与环境** | 在 `renderScale: 1.0` 与无暗化重建基座上复验 M4 两位姿、主厅和分项；统一 `lighting_brdf.ts` 主次命中 IOR/F0、多散射、coat、湿润与环境光学入射；单变量剥离上游 `PrevLitHistory` / `gi_screen_probe.ts` 的 `H31` 噪声依赖偏差 | 白炉、逐瓣 RGB 闭合（补齐 E 名下分项写者）、窄亮条与真实成本齐备后交 F；需判细微焦散残差时补同 `sceneHash` `--no-caustics` 分解档 |
| **5 · F / M3b 动态近场六类问题** | 在 TSR-a 已消除同实例柱边深度失明（`R10`）的基础上，逐项闭合动态灯 GI 方块、点光掉页、跨 cube 面偏移、低模终结线、动态大物/薄件（`<10 cm`）与暗柱 1–2 px 白边，最后跑 `shutterAuto + movingBox + alcoveLightOrbit` 组合运动 | 六类动态判例按 §3 全部闭合，动态覆盖矩阵中 F 名下行脱离 `UNCOVERED` |
| **6 · V3 中期集成验收** | 在冻结快照上集中复核六机位静态、S2–S5、动态组合、资源峰值与 Roofline 账本；任何退化回溯至最先偏离真值的产品域修复并补受影响复验 | 集中验收收据闭合且经确认后，串行进入 G 生产切换 |

#### 从 G 到 J（单卡串行）

**生产串行次序为 `G（主可见性 → 植被）→ H/M5 → I/M6 → H/M7（交付 R9 虚像运动）→ I/TSR-b（闭合 R5 透明与 G-SR1 采用门）→ J`。** 每步只基于前一卡已提交并验证的生产输出推进。

| 串行次序 | 核心改动与跨模块衔接 | 必须交给下一环的闭合证据 |
|---|---|---|
| **7 · G 主可见性与植被** | 先修 `view_geometry_route.ts` HW 切片截断、共面 winner 与 primitive 恢复，在 `TSR-a` 冻结的 `-1.58` MIP 偏置下实测薄表面产品候选与真实 VT 页集；再打通 `MeshSdfMask.cpp → GiAssetDistance.ts → foliage_optics.ts → OctahedralImpostorBaker.ts` 的单叶/单株/密林覆盖、透射、风场速度与 VSM 失效 | 同一 primitive 在 HW/SW/MASK/混合 tile 的身份、深度、速度和 VT 页可复算；密林投影覆盖、能量与时域稳定，未净胜候选保留经修正的 2B++ 基线 |
| **8 · H / M5 共享查询与间接光** | 统一 `GiSceneQuery.ts`、`GiExactTrace.ts`、`GiScreenProbes.ts` 与 `SssrRuntime.ts` 对分层查询结果的消费；按 §4 六类射线记账，验证近场遮蔽等价与整帧净胜后决定独立 `ContactAoPass` 去留 | 命中、逃逸、未解析及超预算可区分；可查询的距离、身份、方向与分瓣接口移交 I/M6 与 H/M7 |
| **9 · I / M6 介质、天气与透明** | `AtmosphereView`、`CloudView`、`FogView` 与 `volumetric_fog.ts` 闭合分段恒等式；`CanonicalMaterial.ts` 与 `NativeTransparency.ts` 接通实体玻璃折射/吸收、OIT 与独立透明，在雾前（`:2542`）、OIT（`:2649`）、环境后（`:2794`）、TSR 输出（`taa.output`）与独立透明后（`:2949`）逐域核账 | 均匀介质 T0 与异质场/实体玻璃独立 T1 闭合；同世界光段只计一次，透明反应度与前后景身份移交 H/M7 与 I/TSR-b |
| **10 · H / M7 镜面命中与虚像运动 (`R9`)** | `sssr_intersect.ts`、`sssr_temporal.ts`、`SssrAbi.ts` 完成双瓣采样、无偏补查队列与精确几何命中返回（对方实例、上一姿态、局部位置），生成平面/近轴曲面虚像运动候选、反射主导度与命中方差 | 粗糙度阶梯、异法线清漆、静镜动体与满屏超限复核通过；向 TSR Pass 1 交付经验证的虚像运动引导（`R9`）与方差驱动光泽反应度（`R4`） |
| **11 · I / TSR-b 最终时域重建闭环** | 在 `NativeTaaRuntime.ts` 接通 M7 的 `R9` 虚像运动/方差反应度与 M6 的 `R5` 透明时域处理；解耦 `RendererConfig.ts` `"balanced"` 的几何 LOD 与 `renderScale`；扩展 `dynamic-t1.mjs` 跑连续 60 FPS Cycles 瞬时快门轨迹（先过参考双跑自噪声 `videoJod >= 9.7`），执行 `G-SR1`（`E(0.67)−U` 对 `E(1.0)−U` 非劣效）拍板默认 `renderScale` | `1.0 / 0.77 / 0.67` 同时间轴分列 `live/T2`、`T2/Cycles`、`live/Cycles` 的 `ColorVideoVDP videoJod`、`temporalPenaltyJod`、斜刃 `MTF50`、最差帧 FLIP 与整帧 ABBA 净收益，冻结候选交 J |
| **12 · J 全引擎双设备发布验收** | 在 GTX 1650 Ti（`4 GiB`）与 RTX 2060 SUPER（`8 GiB`）共同工作集与各自极限准入集上，集中复核静态、连续 60 FPS Cycles 视频、11+ 光路、五类 BSDF、14 项现象卡及 P1–P4 全生命周期指标 | 按 §7.2–§7.4 逐项合并，交用户实机目视签认；任何修复触发候选变更时按 §2.4 使受影响收据失效并重验 |

#### 单树提交、回退与单卡 GPU 排程

1. **单卡一次切换**：每张卡在单一 `master` 树上先跑通 L0 单测与验证侧负控，生产侧完整闭环一次切换并同批删除被替代的旧分支，禁止半套 ABI 落盘或长期保留双路径桥接。每卡闭合附单一意图中文提交，记录根因、范围、基线/候选指纹与实测收据路径。
2. **整机 GPU 互斥与防干扰**：Chrome WebGPU、Blender Cycles、PyTorch CUDA（`pycvvdp / flip_evaluator`）及热会话严格通过 `~/.eengine/gpu-lock.json` 串行互斥；`parity` 预检、离线视频评分等子进程持锁外 CUDA 调用同样串行排程，四腿 ABBA 与冷启动计时期间暂停后台重编译与大文件 I/O。
3. **退化回退**：按 §2.4 只复用身份一致的独立参考；引入新机制若在 L1 违反门禁或出现不可接受跨消费者退化，立即在工作树回退该单变量改动并保留最小失败输入与否定证据，不带病进入下一张串行卡。

## 2. A 可信对照与证据身份

**查阅顺序。** 接手当前任务直接到 [R0b](#r0b-接手与退出)。复用 A 的成果查[资格矩阵](#a-的三段提交与资格矩阵)、[快检规则](#24-小改动怎样快速得出可信结论)和[实测适用域](#资格与适用域)。以下 A 的第一步、原错配和验收设计供回归核对，后续施工按当前源码重查。

**整卡范围。** 按[架构 C7](eengine-endgame-architecture-v2.md#91-第一项可实施设计测量闭环)校准生产信号、独立参考与硬件成本。第一批样本来自 `pg-lighting-parity` 和 `pg-seed-gi-lab`，选例、证据身份、误差与计时归属适用于全引擎。后续模块按受影响的合同复用已校准的证据。

- **第一步**：记录源码、工作树、构建和用例身份。先读 `tools/diagnostics/compare-metrics.py`、`parity.mjs`、`gate.mjs`、`source-map.json` 与 `tools/tests/diagnostics-gate.test.mjs`。用两个预期位姿的完整合格夹具，分别注入失败位姿、漏掉失败位姿和空打分卡，确认每种负例都能独立阻止通过。先用 CPU 固定输入判定，再接实机通道。
- **施工范围**：`tools/diagnostics/`、`tools/tests/`、现有 proving-ground 用例、显式 Capture 和必要的生产者读出。共享文件先核对 M4 快照与当前差异。生产光照算法、默认质量、采样预算由后续相应模块负责。
- **迭代与交接**：按[§2.4 快检](#24-小改动怎样快速得出可信结论)同时列质量与成本，L0 可判错就结束该实验，L1 单变量、单机位或单事件 ≤120 秒，口径见[下节 L1 决定](#a-的三段提交与资格矩阵)。按[§2.5 集中验收](#25-a-的最小集中验收与交接)交付可复算的生产基线，保留每个失败、缺证及责任模块。整卡执行、资源与停问条件沿用[根规则](../../AGENTS.md)及[验证入口](../VALIDATION.md)。

### A 与诊断专题的对应关系

[诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md)是 `a774b091` 的问题清单与推导，列出 15 个 S0、13 种指标漏洞和 7 组建议。A 将它们压到一个可交付的决定：**现在这套测量能否把引擎缺陷、参考误差和采集错误分开，并复现到同一帧？** 后续 `a3cfe994` 已提供自动 Roofline，现阶段要校准该实现。A 对应诊断 v3 的 D4 续作，沿用已有 runner 和用例。

| 专题来源 | A 必须交付的证据 | 负控或后续归属 |
|---|---|---|
| PR-D1、PR-D4 · M-06、M-07、M-13；G-7、G-8、G-11、G-13 | `gate.mjs`、`source-map.json` 明确列出静态、分项、动态、性能各自选中或未覆盖的原因。核对请求清单、case/阈值版本、14 键、退出状态和报告一致性 | 删除失败位姿、空卡、未知 setter、替换阈值、仅改诊断工具都要被识别。空选择记未覆盖。保持原 smoke 范围和全量授权边界 |
| PR-D2 · M-01、M-02、M-03、M-11；U-1、U-3 | 速度符号、定点解码、去抖、刚体与 WPO、近裁剪、实例身份和网格对齐。解析投影独立生成位移期望 | 反号、用 half 解 seed、删刚体变换、跨近平面丢整三角都应触发。另验前景细线与深度边界 |
| PR-D3 · M-04、M-05、M-14；G-5、G-6、G-10；U-1 至 U-3 | 图内抓取及帧标签、状态回读、A→B→A 复位、冷起对照、冻结仿真与独立采样、短视频 T1 和 T2 分开 | 污染历史、注入一帧滞后、重用上一镜头、错序、少一帧或独立透明缺失均有明确结果 |
| PR-D5 · M-08、M-09、M-15；G-1 至 G-4、G-12；U-4、U-5 | 主/太阳/局部阶段的 Blender 配置、单位标定、双种子、收敛、PPD、显示与局部结构自检。自动曝光使用同一曝光轨迹 | 叠加偏色、模糊、截暗、错曝光。缺少对应功能时标缺证，E/I 补材质、焦散及体积口径 |
| PR-D5 · M-10、M-12；G-9；U-6 | 逐项能力清单、清洗前计数、同帧同域分项。读取实际 Direct/A/B 及光源 ID，不能靠簇内灯数猜路径 | 总量守恒但颜色/位置或两个光路互换仍须失败。B 提供真实局部光写者，E/H/I 补新光路及独立参考 |
| PR-D6 · 账本 P1–P4 | 真实 scope、工作量、完整 owner、冷热与事件窗口、ABBA 的原始样本和配置身份 | 未建模热点、拆碎 Pass、Top 21 残留、相同两臂和跨设备收据应能区分。D 承担物理驻留与流送执行改造 |
| PR-D7 · 采集效率 | 按 §2.4 交付最小选例、分段耗时、限时、证据复用与失效判定，保留可恢复的汇总和失败帧 | 比较前后像素、统计和失败集合。仅在实测确定传输或编码是瓶颈时改造采集实现 |

专题建议的具体容差仍是候选。Q-D1 涉及焦散支持范围，Q-D2 分别量化 T1 和 T2 噪声，Q-D3 属执行资源规划。将实际决定及证据链接记在本卡，验收门槛变更按根规则确认。

### A 的三段提交与资格矩阵

**A 分三次提交，每段一个提交，不再细拆。** 段内按 §2.2 连续推进，闭合即提交并开放该段资格。后段发现前段缺陷时在后段提交内修正，使受影响资格重新核验。三段只改诊断路径，生产算法、默认质量和采样预算不变。

| 段 | 要作出的决定 | 范围（§2.2 步骤） | GPU | 闭合证据 | 开放资格 |
|---|---|---|---|---|---|
| A1 · 集合、身份与判定 | 工具能否拒绝不完整、错身份或空的证据 | 步骤 1；判定状态合同；全仓选例覆盖；续跑与收据身份；快检参数透传；整机 GPU 锁 | 不使用 | 点名单测与负控全部按预期；四条变更回放的选中集合与覆盖缺口可复算 | Q1 集合与身份、Q2 判定传播、Q3 选例覆盖、Q4 GPU 互斥 |
| A2 · 采集 ABI | 生产信号能否在真实写域、同帧、同口径读出 | 步骤 2–4；速度约定及全部消费者同次切换；图内捕获与 alias 负控；分项互斥表与缺证 | 串行，单机位 L1 | CPU 解析夹具先行；Capture 关闭时 0 Pass / 0 B 且生产 WGSL 逐字节不变；各采集点负控在实机触发 | Q5 速度与身份、Q6 写域捕获、Q7 分项归属 |
| A3 · 参考与成本 | 参考误差、硬件成本能否与引擎缺陷分开 | 步骤 5–7；T1/T2 身份与噪声；Scope 标识与工作量；ABBA 判胜；§2.4 效率验收；§2.5 集中验收；动态覆盖矩阵 | 串行，L1 与一次 L2 | §2.5 全表；至少一次真实 L1 ≤120 秒且与 L2 同域一致；矩阵机读文件及其自检 | Q8 T1/T2 资格、Q9 计时与工作量、Q10 资源寿命、Q11 L1 快检、Q12 动态覆盖矩阵 |

**资格矩阵。** 本表列出各串行模块消费的测量能力。生产开工顺序以 §1 单树单卡串行次序为准。满足某行测量条件后仍需核对上游生产卡交付物。缺外部宿主只阻止依赖它的判定，范围外的结论标待验证。

| 下游 | 所需测量输入 | 退出所需 |
|---|---|---|
| B 光源集合 | Q1–Q4、Q7、Q13、Q14（`hall,floor` 双种子与漫射/光泽反弹上限已闭合） | 另加 Q8（受影响位姿，按 Q14 新基线）、Q9、Q15（报告级）；已于 `b3995616` 闭合 |
| C 查询与失效 | Q1–Q6、Q13 | 另加 Q9、Q10；启用热会话提速前补 Q16 实机热冷等价收据（未认证前保持冷起单点）；闭合 Q8 T2 二次到访可复现性 |
| D 工作集与长尾 | Q1–Q4、Q9、Q10 的关闭态筛查 | 另加 Q11，启用热会话提速前补 Q16 实机收据，并由 D 补齐唯一物理分配峰值与 `perf.capture` 长窗分段；首次报告 `netWin` 时补完整四腿 ABBA 标定 |
| TSR-a 核心重建移植 | Q1–Q6、Q8（C 闭合后的可复现 T2）、Q9–Q11（D 的分配账与四腿 ABBA 标定）、Q13、Q17 | 补 `CaptureTaps` 的 `taa.output` 图内捕获（过 `wgsl-identity` 未武装 0 Pass / 0 B）、`roofline-model.mjs` 3-Pass 下限模型与 `shader-isa-audit.mjs` 零溢出检查；过 `G-SR0` |
| M4 复验与 E | Q1–Q7、Q13–Q15 及 TSR-a（已消除重建侧 Q12 暗化） | 另加 Q8、Q9、Q17（全程 `renderScale: 1.0` 物理口径）；归因焦散残差时按同一 `sceneHash` 补 `--no-caustics` 分解档（与 H/I 共用） |
| F / M3b | Q1–Q17 | 同左；本卡负责的矩阵行退出 UNCOVERED；动态 T1 序列缺宿主时 F 不得退出 |
| V3、G–J | A 整卡与 R0 | 按 §7.2；各卡负责的矩阵行退出 UNCOVERED，J 要求矩阵全部行闭合或带证据限制适用域 |

**判定状态合同（A1）。** 逐项状态只有五种：`PASS`；`FAIL`，证据有效而结果越界；`INVALID`，证据身份、完整性或自检失败；`UNCOVERED`，预期项未被选中、未实到或无规则覆盖；`PENDING`，缺外部宿主或参考。汇总保留五个集合，任何一项都不遮盖另一项。空输入是 `UNCOVERED`，不是 `PASS`。退出码按优先级取最高项：有效 `FAIL`=1，`INVALID`=2，运行错误=3，`UNCOVERED`/`PENDING`=4，全部 `PASS`=0。只有期望集合与实到集合相等且全部 `PASS` 才返回 0。`FAIL` 优先是为了让真实缺陷始终可见，报告同时列出无效项。§7.4 的模块状态由此映射：全集 `PASS` 为满足，`FAIL` 为未达，`INVALID` 为无效，`UNCOVERED`/`PENDING` 为待验证。候选否决与限制适用域只能由附证据的结论写入，不由脚本授予。

**生产文件白名单（A2/A3 预先授权）。** `engine/src/devtools/EcpAuditReadback.ts`、`AgentBridge.ts`、`NativeScopeCatalog.ts`；为诊断读者声明图内节点所需的 `engine/src/framegraph/FrameGraph.ts`；采集点所在的 `render/program/FrameProgramLowering.ts`、`render/temporal/NativeTaaRuntime.ts`、`render/reflections/SssrRuntime.ts`、`render/gi/GiScreenProbes.ts`、`render/pipeline/RendererCore.ts`、`render/surface/NativeSurface.ts`，以及 A2 补入的 `render/temporal/NativeTemporalSeed.ts`（只加只读 `oracle*` 访问器），仅限导出、Scope 标识和 Capture 挂点。`gpu/FinalPixelAbi.ts` 只复用，不改编码。硬约束：Capture 关闭时生产 WGSL 与 A 开工基线逐字节一致，专属 Pass、分配、清零和读回均为 0。超出白名单或必须改生产编码时停下请示。

**L1 120 秒口径。** 当前采用冷起单点。R0b 证明热冷等价后，仅合格路径可将共享启动、加载与首次收敛单列为 `T固定`，每例仍从零重建效果状态。120 秒从派发到结论，含排队、稳定、回读、分析与清理。首帧、历史隔离和冷启动保持冷起。超出预算时先寻找能回答同一问题的最小解析反例，必须长时间收敛的判定留到 L2。smoke 单列 1080p 300 秒预算。

**速度约定（A2）。** 导出当前减上一帧、未抖动、输出网格像素的速度，`prev = cur − v`。解析投影负控中当前 x=100、上一帧 x=90 时输出 `+10`。有效域和未覆盖的刚体、天空与 WPO 对照见 §2.7。

**效率验收取舍。** §2.4 不另建调度系统。A1 交付选例覆盖与缺口、显式超时和分段墙钟记录；A3 用实测分段墙钟校准 L1 估算并完成效率验收。不做基于历史的自动排程。

**动态覆盖矩阵（A3 交付，2026-12-12 用户定）。** 综合动态不能等到 J 才第一次跑。A3 交付机读文件 `tools/diagnostics/dynamic-coverage.json`，每行固定 `事件 / 场景 / 现有用例与位姿 / 当前真值层级 / 缺口 / 负责模块 / 状态`。真值层级从低到高分为冻结自收敛、T2、T1 序列、T0 解析。A3 同时交付点名单测，检查三件事：引用的用例与位姿必须存在；每个非 PASS 行必须有负责模块；事件集合必须覆盖 §7.2 动态维度和 F 的六类问题。建表只做清点与登记，不触发任何运行。补真值时按 §2.4 走最小样本，全量按根规则单独授权。各卡退出时说明自己让哪些行脱离了 UNCOVERED，J 只按这张预先冻结的表复核。下表是 A3 落表时的初始行，依据 `eca9daa3` 的用例清点：

| 事件 | 现有用例与位姿 | 当前真值 | 缺口 | 负责 |
|---|---|---|---|---|
| 相机快速平移 | `pg-seed-gi-lab` `m-fast-pan` | 冻结自收敛 | T2、T1 序列 | A3 建参考，I 验收 |
| 相机暴力甩 | `m-random-whip`；`pg-l0-runtime` `vram-soak`；快检 `motion` 的 ±70° 急甩 | 自收敛；计时仅短窗 | T1 序列；P2 的 P99/Max | I；D |
| 相机环绕 | `m-orbit` | 自收敛 | T1 序列 | I |
| 去遮挡 | `m-pillar-disocclusion` | 自收敛 | T0 暴露帧与期望运动 | I |
| 镜头扫移 | gi-lab 7 个、阴影用例 3 个 `s-`/`g-` 位姿 | 自收敛；阴影用例对 T0 太阳可见度 | T1 序列 | F、I |
| 切镜、同一世界第二次进入 | `t2-check.mjs` | 重访对照失败 | 独立历史复位与切镜轨迹 | C 修复，I 复核 |
| 分辨率切换 | 无 | — | 全部 | I |
| 单灯开关 | 无 | — | T0/T1 首帧响应 | F，B 提供灯集合 |
| 灯光绕圈 | gi-lab 默认 `alcoveLightOrbit`，只作背景动态 | 无独立判定 | 固定相机单灯 T1 | F |
| 运动点光扫页边与四角 | 无 | — | T0 遮挡 | F |
| 太阳与天气阶跃 | 无 | — | T1 序列 | I，E 提供入射 |
| 刚体移动 | gi-lab 默认 `movingBox`，只作背景动态 | 无独立判定 | 固定相机单刚体 T1（即 §2.5 动态 T1 样本） | A3，F |
| 镜中物移动（相机固定） | 无 | — | T1 序列 | H/M7 |
| 风场 WPO 植被 | 无 | — | T0 速度、T1 | G、I |
| 薄件与小于 10 cm 物体运动 | 无 | — | T0 | F |
| 流送与缺页尖刺 | 无 | — | P2/P3 事件窗口 | D |
| 组合：快门 + 方块 + 灯绕圈 + 相机甩 | gi-lab 运动位姿（三种动态默认全开） | 自收敛 | T1 序列、首帧响应、最差片段 | F 首验，J |

场景维度单列。现有动态全部来自 `pg-seed-gi-lab`，`pg-lighting-parity` 没有任何动态位姿；室内外过渡、`sssr-kitchen`、`pine-forest`、Bistro 与动态天气的动态行由 G/H/I 补用例，J 复核。

### 2.1 交付范围与前置

**要作出的决定**是当前工具能否可靠区分真实物理差异、重建误差、测量误差和硬件成本。范围覆盖 ECP 信号生产、捕获寿命、T0/T1/T2/T3、自检、静态 parity、分项、视频、计时、关闭态以及最终判定。卡内只允许诊断所需的显式 Capture 路径和零税计数设计；生产算法变更另由 B 以后模块负责。每项采集先绑定源码及消费者，记录可解释现象、无法解释项和能推翻判断的最小测量。

| 前置与 owner | 本卡负责补齐 | 外部缺口与处理 |
|---|---|---|
| 当前构建和 M4 shader 身份，FrameProgram/材质 | 记录源码、dirty diff、编译产物、生成 WGSL、实际 specialization | 在途修改期间可完成已固定输入的静态自检，生产对照使用同一冻结快照 |
| 采集与诊断，ECP/`tools/diagnostics` | 速度 ABI、图内捕获、分项、样本全集、时间与资源归属 | 未提供真实 GPU 时保留宿主和算式验证，GPU 消费证据待补 |
| 参考，T0/T1/T2/T3 | 输入协议、双种子、单位和噪声判定，识别未支持材质及体积 | Blender、正式资产、对应显示配置和工具版本由验证宿主提供，缺少时该资格为待验证 |
| 微架构与实机，设备和驱动 | 后端、适配器、时间戳精度、CPU/GPU 时间域和可用计数器元数据 | 无对应板卡、ISA、驻留计数或视频参考时保留缺证列，其他验证继续 |

### 2.2 实施顺序与自检

1. **[A1] 冻结身份与预期集合。** 从请求生成 case、pose、frame、signal、设备、质量档、光路、材质标签的预期集合。以提交 serial、相机、仿真时间、曝光、历史和配置回读核对实到集合。`compare-metrics.py:213` 对失败位姿会跳过，`parity.mjs:100` 只迭代剩余集合。删一位姿、重复一帧、全空或全不适用打分卡、错误 setter、过期产物均须被检出。
2. **[A2] 校准空间和时间。** 从 `FinalPixelAbi.ts` 复用生产 seed 和刚体重投影，读取未抖动输出速度、有效位、expected depth，写明原始网格。用独立解析投影验证。例如当前 x=100、上一帧 x=90，输出 `+10`，检测器必须回到 90。覆盖反向、静止 jitter、WPO、刚体、天空、遮挡暴露和分辨率切换。误差界按量化半步、矩阵精度和坐标换算推导。轮廓用同一前景的深度与速度，禁止双线性混合不同实例。
3. **[A2] 按真实写域捕获。** 在 FrameGraph 中为雾前表面、介质后重建输入、重建输出和最终显示声明诊断读者，先复制到专用 staging，再按提交异步解码。`NativeTaaRuntime.ts:2196` 的 transient 引用要在复用前取样。给被回收 slot 注入已知图案做负控。`sssr_raw` 拆明 trace、resolve、temporal 和合成，接入实际分辨率与 coverage。多批 AOV 读回要求同 serial，内容版本不一致整组作废。
4. **[A2] 修正物理归属。** 建立 C3 的互斥贡献表，太阳/局部光按真实 RGB 分瓣提取，环境直达与多跳、透射直接与间接、介质及额外填充分记。对 Mode A/B 未提供的子项返回缺证。以正负相抵、等亮度变色、透明与边缘独占、故意重复一次环境光、清洗前非有限值作负控。保持 `Σterms≈total` 作为内部一致性自检，单独判与独立真值误差。
5. **[A3] 清理参考链。** T1 固定 Blender、节点和灯光导出，先跑单位场、自对照和双种子，区分低噪物理档与去噪观察档。T2 每个仿真时刻从独立历史启动，世界收敛与相机重建解耦，冻结场景，按独立 jitter/随机序列累积真实重建输入。复制同一场景 A→B→A 与冷启动 A 对照，验证重置没有残留。取相机和运动物体逐帧状态哈希。另采最终显示序列，覆盖独立透明、降水、运动模糊与 RCAS。
6. **[A3] 重建计时映射和资源证据。** 按实际 ID、occurrence、pass 和 variant 建清单，用真实活跃计数生成成本。采集工具引入的 copy、readback、日志不并入生产范围，额外工作量另列。校准空图、已知字节 copy、重复同名 scope、空活跃列表、合并与拆开同一计算、排在第 21 位的残留 owner。保留连续提交的 P2 轨迹，再做隔离计时归因。
7. **[A1 建判定，A3 集中验收] 合并判定与一次集中验收。** 同一 case 输出物理、静态、视频、P1–P4 与可用性，并把缺口向上层传播。固定错误输入必须按预期触发；正确自对照在独立精度范围内闭合。真实引擎缺陷被稳定检出时保留原失败，工具模块可以完成其可检测性目标，渲染模块继续记为未达。

### 2.3 现役入口与必要改动

以下命令和文件仅供后续已授权的模块选用。此次文档交付未执行这些实验。

| 问题 | 复用入口 | 必须新增的判定 |
|---|---|---|
| 静态对标 | `tools/diagnostics/parity.mjs`、`compare-renderers.mjs`、`compare-metrics.py` | 原始精度判定、请求集合相等、14 键完整、显示自检、PPD 和单位、参考收敛、均值与中位数并列 |
| 光传输 | `tools/diagnostics/component-ledger.mjs` 与同名 Python、`physical-stage.mjs` | 分项资格、同域 RGB、零参考项、边界带、逐材质和全帧分母。`displayOverTotal` 只用于跨阶段排查 |
| 运动与重建 | `tools/diagnostics/video-parity.mjs`、`video-metrics.py`、`oracles/t2-reference.mjs`、`knobs/sweep.mjs` | ECP 速度与重建真实输入、冻结状态、历史隔离、最差帧、独立 T1 序列与 T2 分开判定 |
| P1/P2 | `tools/diagnostics/roofline-ledger.mjs`、`lib/roofline-model.mjs`、`engine/src/devtools/NativeScopeCatalog.ts` | 真正的时间域、模型覆盖率、工作量、缺帧与不确定度、连续提交和事件窗口 |
| P3/P4 | `validation/labs/pso-compile-attribution/`、`pg-l0-runtime`、`AgentBridge.auditMemory`、`ResourceAccounting` | 冷启动因果时间线、实际 allocation 去重、全 owner、关闭后最后 fence、在途和峰值 |

**A3 后的计时映射。** `SssrRuntime.ts` 中 Trace 为 184，Denoise 为 185。`GiScreenProbes.ts` 的 241 覆盖 13 个阶段，按融合范围核算。拆段测量只用于归因并记录扰动。

1080p 原生尺寸下探针 `120×68=8160`，每探针 performance/quality 为 8/32 条，满发 65,280/261,120，棋盘格为 32,640/130,560。A3 修正网格与 View 口径，D/H 继续按实际活跃数、入队、溢出和补查分账。零样本、性能计数缺失、未建模和已测但低效率四种情况分开。

**最小开工文件集。** 先复核 `tools/tests/diagnostics-temporal.test.mjs`、`tools/tests/diagnostics-upgrade.test.mjs`、`tools/tests/diagnostics-physical.test.mjs`、`tools/tests/diagnostics-gate.test.mjs`、`tools/tests/diagnostics-roofline.test.mjs` 对已知答案的覆盖。每次只选与当次假设直接相关的文件。生产 TSR 对照可改接 `engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs` 的解析输入，保留独立 FSR3 对照。新通道必须先有可失败的负控，再读真实数字。

### 2.4 小改动怎样快速得出可信结论

**以下是 A 的交付要求。选例覆盖、显式限时与分段计时在 A1 交付，实测校准与效率验收在 A3 完成。** 每次改动先列两栏。质量栏写受影响的物理项、可见现象及最小反例，成本栏写实际活跃数、读写字节、操作和资源寿命的预期变化。两栏都写清哪些结论必须等到 L2。即使本次只跑 CPU，新增全屏读写、历史、变体和每帧提交也能先在纸上发现。实测与推算分栏，缺少硬件计数时保留缺证。

<details>
<summary>A1 之前的反例与旧成本（843717d8，供回归对照）</summary>

| 审查点 | 当前源码和可复现输入 | 对决策的影响 |
|---|---|---|
| 选例 | `tools/diagnostics/gate.mjs:16–36` 只看 `engine/src/`，首个前缀命中，任一规则请求全部位姿就覆盖同用例的子集。`source-map.json` 的 reflections 只覆盖运行时，SSSR shader 落入通用 shaders | 在 `843717d8` 用 `node tools/diagnostics/gate.mjs plan --files <仓库相对路径>`，`SssrRuntime.ts` 选 5 个，`sssr_temporal.ts` 选白炉 1 个和 GI 37 个，`physical-stage.mjs` 选空且无 unmapped。相对 `1d9f44da` 的 49 文件选到 4 个用例共 67 个位姿定义。含扫镜和反事实，定义数无法换算成等量帧或墙钟。提交后要指定变更基线或文件 |
| 空集合 | `gate.mjs:78` 空选择返回 PASS。`run.mjs:487–490,533` 按存在的位姿过滤，`verdict.mjs:28` 合并空数组也返回 PASS | 漏拼一个 ID 可能只跑剩余集合。请求中有未知项、空实到、缺必需检测器或仅 INFO 均须显式报告，不能授予对应资格 |
| 快检代价 | `quick/run.mjs:240–248` 的 `terms` 只转发位姿、等待帧和 override，`--query`、`--frames` 未传递。`component-ledger.mjs:65,168–184` 默认等 2400 帧、取 1 帧，前后相距 240 帧查漂移，首帧三批读回。`browser/adapters.mjs:87–96` 每步等待 GPU | 2400 帧要在 120 秒内完成，忽略其余开销也要求每步平均 ≤50 ms。仅略去 Blender 仍可能超时。`quick/run.mjs:273–300` 的 converge 默认另有 40 次采样，每次读 keys、life、indirect 整个缓冲，不能作为低成本常驻探针 |
| 计时与判胜 | `run.mjs:53,615–617` 的 smoke 记录 300 秒预算，退出码只看 verdict。`quick/run.mjs:205–235,642–646` 的 timing 默认稳定 300 帧、预热 8、测 24，逐帧同步。`lib/roofline-model.mjs:732–790` 比较四腿 P50，默认允许 +2% | smoke 的预算与 L1 的 120 秒是两套口径。短计时只能定位异常，不能证明生产在途 P99、零换页或优化净胜。相同两臂和慢 1% 的合成输入均不得判为提速 |

</details>

#### 一次改动的执行顺序

1. **先产出计划，默认零 GPU。** 在现有 `plan` 输出变更路径、实际 producer → 产品 → 消费者、受影响的真值和成本项、当前假设选中的最小检查、推迟到闭合的集合及原因。运行时和生成同一个 kernel 的 shader 共用规则。跨模块取并集去重，通用规则保留在闭合清单。工具、场景、阈值、删除和改名两端也要归属。未知依赖保留覆盖缺口，先查直接消费者。文档单改只选文档检查。保留 `layer`、`smoke`、`full` 原语义，调用者显式选层。
2. **L0 先判确定性错误。** 目标沿用光照设计 §8.1 的一分钟以内。先核对输入指纹，再做必要的增量构建和点名单测。用固定样本或旧的同域原始数据检验算式、掩码、方向、ABI、溢出和缺帧。已能否决假设立即停止该实验。修改汇总算法时用正负例重算，无需为同一份完整原始数据重渲染。原始数据缺字段则只补对应采集。
3. **L1 只回答一个剩余问题。** 单机位或单事件、单个可回退机制。按根规则单次上限 120 秒，口径见 [L1 决定](#a-的三段提交与资格矩阵)：热会话的启动、加载与首次收敛单列为 `T固定`，其余排队、稳定、回读、分析与清理计入。用上一次同设备同输入分段墙钟估算 `T固定 + N步 × t步 + T采集分析`，另记冷启动与缓存命中。没有历史时先做最小可判样本。超预算先缩到能独立判错的解析场景或最小事件。到期停止派发并释放本次资源，写已完成集合和超时原因，保留未决。禁止自动升级长测、越过 GPU 锁或把外层超时当算法失败。
4. **L2 在整卡退出时集中取证。** 对冻结候选合并同场景、同状态、同帧的读者。画质诊断和普通生产计时分次重放同一输入。冷启动、历史隔离、流送尖刺保留真实起始状态。先用可判的最小证据否决，必要时回到 L0/L1，修正后按依赖补齐失效证据。按原卡完成规定的对照和复验，全量 L3 单独授权。

**精度约束。** 预先固定样本、事件、种子、窗口长度和最小可分辨差异。静态短窗只证明该时刻的行为。`quick/run.mjs:302–314` 的尾部漂移检查依赖全图漫反射亮度，局部正负抵消或镜面仍在漂移时不能代表收敛。用独立校准轨迹确定所需长度，两臂按相同窗口复核 RGB、局部高频、最差区域和有效像素。禁止看到有利结果提前结束并判胜。若差异落在自对照噪声内，保留未决。P1 用同条件 ABBA 和真实工作量核查整帧与增量，P2 看连续在途的完整事件，P3 看冷启动，P4 追到最后 fence。核算效率时还要排除通过增加无效工作抬高理论下限的情况。

#### 只重做被改动影响的证据

| 改动 | 可复用 | 必须重做与负控 |
|---|---|---|
| 仅显示评分、汇总、Roofline 成本公式 | 同域完整原始帧、原始计时和实际工作量。已有 `parity --metrics-only`、`video-parity --metrics-only`、`roofline-ledger offline` 各按支持范围复算 | 用新版计算重判，保留原结论与版本。缺原始像素、事件顺序或真实计数就补采。交换等亮度颜色、删除最慢帧和移除一个 Scope 应分别可检出 |
| 仅 SSSR 历史或 resolve | 物理场景、采样与导出标识相同的独立 Cycles 参考 | 生产反射、新历史、最终合成、相关 T2、受影响计时与关闭态。只改同一 HEAD 下的 WGSL 必须使旧采集失效。一帧滞后必须失败 |
| 相机、姿态、光、导出器、采样或工具链 | 仅输入及生成依赖仍相同的独立子产品 | 主 T1 缓存已含场景、相机、脚本、Blender 版本、种子与质量参数，读取时校验产物清单。另核对各分项脚本与输入，重建受影响参考 |
| 中断、切镜、重试 | 完整且身份匹配的独立位姿或完整片段 | `run.mjs` 已检查续跑收据。另核对设备和构建，时序从有效初态重放。T2 重访失败交 C，快复位要与独立冷起及 A→B→A 对照 |

**M4 实例。** 若只改反射历史权重，先检查 `sssr_temporal.ts` 的有效位、反投影和能量公式，列出历史读写、活跃像素及队列上限变化。L1 选一条镜面前景移开的短轨迹，看首帧和拖尾，并核对实际命中域。若改的是静态回退亮度，则优先选 `t1-specular-floor` 对照同一命中点。L2 再取原卡两位姿、主厅、分项和受影响动态回归，复用合格参考。性能复验单列真实生产帧的 Trace、Denoise 与整帧。

**A 自身的效率验收。** 用上面三条单文件变更和一条跨模块变更回放选择结果，冻结预期最小集及闭合全集。增加空选择、错误位姿、未生效参数、同 HEAD 不同构建、过期缓存和人为超时。交付逐阶段墙钟、读回及落盘字节、复用命中与失效原因、首次可判结果、原始失败集合。对完整路径和快速路径比较同一假设的判定、样本域及误差界。快路径漏掉已知失败或只能靠降低采样质量达标时撤回该项快检资格。超预算或精度不足的样本单列，不能从效率统计删除。先用固定夹具，再搭载 §2.5 已需的采集，避免另起一套全量运行。

### 2.5 A 的最小集中验收与交接

下表是 A 的原验收合同，实际资格及限制见 §2.6–2.8。复验时按一个冻结构建集中取证，纯 CPU 自检先行，后续采集按官方宿主串行。每一类都要有正确自对照、故意破坏一项的负控和实际消费者。按单变量依次验证，避免用同一套错误公式生成输入与期望。

| 样本 | 最小实际消费与控制 | A 退出证据 |
|---|---|---|
| 静态 T1 | `pg-lighting-parity` 的 `hall` 与 `floor`，固定相机与显示，独立渲染两种 seed；故意从汇总删一个位姿 | 预期两个、实到两个、每个一份证据。缺任一位姿阻止通过；有数据时原始指标能复算，渲染差距保留 |
| 动态 T1 | `pg-seed-gi-lab` 的墙外有效机位，先固定相机只移动一个刚体。在事件前、首个变化帧、运动中及恢复期连续采样，轨迹和长度在跑前固定。以 60 FPS 时钟逐帧导出，注入一帧偏移 | 两侧帧 ID、仿真和几何一致，完整 T1 序列进入真实视频函数。单帧错位必须由身份或事件指标检出。记录参考自身噪声与最差帧 |
| T2 与重建 | 同一短轨迹，独立复位后冻结世界，原生超采样；静止 jitter、反向运动、切镜、同一世界第二次进入 | 与冷起或独立解析对照一致，历史污染和错误速度可检出。T2 的产品只用于隔离时域与摊销 |
| T0/T3 与子项 | 解析光段和材料白炉，固定一项非零光路，检查 RGB、零项、方向和掩码；交换等亮度颜色 | 解析误差有推导，非物理异常、空掩码和色偏能检出。缺失子项返回不可比较并指向后续 owner |
| 性能与寿命 | 同一输入的普通生产帧与显式 Capture 对照，已知字节、重复 Scope、关闭/重开、最后 fence、相同两臂 | 计数闭合、关闭采集无专属成本，耗时与画质采集分开。相同两臂不能声称净胜，缺硬件计数标明范围 |

**输出到现有证据目录。** 运行汇总保存 `请求集合、实际集合、缺失/重复/失败、基线与候选身份、实际配置、参考来源、适用域、原始精度统计、控制结果、产品结论、未决项和重放入口`。分项与重建分别指明抓取阶段；按 `run → case → pose/sequence → frame → signal → ROI/材质` 定位。收据必须包含设备、实际着色器、dirty 内容、场景和阈值 hash，不能只核对 HEAD。构建发生变化只复用身份一致的独立参考，保留旧失败和新的复测结果。

**退出。** 必需控制全部得到预期结果，完整的最小生产样本与独立参考能走到判定，Capture 关闭态有证据，并完成 §2.4 的效率验收。至少一项真实单机位或单事件的 L1 在 120 秒内给出可复算、与集中验收同域一致的判定，故意超时和精度不足能分别返回未决。若真实画面低于门槛，A 应准确报告该失败并保留给 B–I。尚未实现的物理能力由 A 证明其缺失会阻止对应资格，不要求 A 先实现后续渲染器。缺上述最小实机、参考或负控时，整卡仍为待验证。只有某个单测通过、脚本退出 0 或 `diag:smoke` 通过，都不能替代整卡退出。A1、A2 按分段表闭合并开放资格；A 整卡退出以 A3 为准。

<details>
<summary>§2.6–2.7 · A1/A2 历史施工单、失败记录和原验收数据</summary>

### 2.6 A1 施工单与闭合记录

**基线。** HEAD `eca9daa3`，工作区仅本文未提交。2026-12-12 点名运行 `tools/tests/diagnostics-{attribution,detectors,gate,physical,roofline,temporal,upgrade}.test.mjs`，43 通过、0 失败，墙钟约 1 秒。A1 不使用 GPU，不改 `engine/src/`。

| 根因（已读源码） | 改动 | 负控（每项独立阻止通过） |
|---|---|---|
| `verdict.mjs:28` 空数组返回 PASS，INVALID 遮盖 FAIL | 按判定状态合同返回五个集合与优先级退出码 | 空输入、仅 INFO、FAIL 与 INVALID 共存时两者都保留 |
| `run.mjs:489` 按存在的位姿过滤，未知 ID 被丢弃；`:533` 合并空数组 | 从请求生成期望集合，报告实到、缺失、重复与失败；未知位姿直接报错 | 拼错一个位姿 ID、重复一帧、零位姿 |
| `run.mjs:496` 续跑只核对 case 与短 HEAD | 收据身份：完整 HEAD、dirty diff 与未跟踪文件 hash，case、阈值、`source-map.json` 与诊断工具内容 hash，实际参数；续跑任一不符即拒绝 | 同 HEAD 不同 dirty、替换阈值、改诊断工具后续跑 |
| `compare-metrics.py:214` 跳过出错位姿；`parity.mjs:100` 只迭代剩余集合 | 出错位姿保留为 INVALID 项；`gate()` 按期望集合迭代；14 键缺失、全空或全“不适用”且无原因判 INVALID | 删一个失败位姿、空打分卡、全不适用打分卡、缺一键 |
| `gate.mjs:26` 只看 `engine/src/`，`:18` 首个前缀命中，`:78` 空选择返回 PASS | 全仓路径参与选择，匹配规则取并集；新增诊断工具、用例、阈值与文档规则，诊断工具规则要求点名单测与 metrics-only 复算，文档规则明确记为已覆盖；无规则覆盖记 UNCOVERED；无变更集且未给 `--base`/`--files` 时报错；SSSR shader 与运行时同规则；修正头注释的 smoke 时限 | `tools/x.mjs`、`physical-stage.mjs`、`sssr_temporal.ts`、空变更集；修改 `tools/tests/diagnostics-gate.test.mjs:36` 的旧断言 |
| `gate.mjs:71,83` 以 `Math.max` 合并退出码，INVALID 压过 FAIL | 改为合同优先级，列出每个子运行的状态 | 一个子运行 FAIL、另一个 INVALID |
| `quick/run.mjs:240–248` 未转发 `--query`、`--frames` | 透传全部已声明参数，未知参数报错，回显实际生效值 | 传 `--frames 3` 后核对实际帧数 |
| `gpu-lock.mjs:6` 锁在工作树根下 | 改为整机唯一路径，可用环境变量覆盖且覆盖值写入收据；保留现有 API | 两个不同根的进程同时申请，只有一个获得 |

**点名测试。** 修改 `tools/tests/diagnostics-gate.test.mjs`；新增 `tools/tests/diagnostics-evidence-set.test.mjs`，覆盖判定合同、期望与实到集合、收据身份以及 parity 与 `compare-metrics.py` 夹具；新增 `tools/tests/gpu-lock-machine.test.mjs`。为了可测，`run.mjs` 中的集合与身份逻辑抽到 `tools/diagnostics/lib/evidence-set.mjs`，`run.mjs` 只调用。

**运行清单。** 原 7 个诊断单测（含改过的 gate）加 2 个新文件，共 9 个，`node tools/test-node.mjs --strict <文件…>`，预计不超过 30 秒，超时设 120 秒；`compare-metrics.py` 夹具以子进程调用 Python 3.14。另回放 `gate.mjs plan` 的三条单文件变更（`SssrRuntime.ts`、`sssr_temporal.ts`、`physical-stage.mjs`）和一条跨模块变更（`843717d8..1d9f44da` 的 49 个文件），记录选中集合与覆盖缺口。

**退出码消费者。** `package.json` 的 `diag:smoke`、`diag:layer`、`diag:full`、`diag:plan` 经 `gate.mjs`；`run.mjs`、`parity.mjs` 在 A1 对齐合同；`roofline-ledger.mjs`、`component-ledger.mjs`、`video-parity.mjs` 在所属段对齐。

**A1 不做。** 速度、捕获与分项归 A2；T1/T2、Scope 标识、Roofline 公式与 ABBA 判胜归 A3。A3 同时修 `roofline-model.mjs:68` 的 `/8` 探针网格，删除未被引用、与 `quarterPixels` 同式的 `halfPixels`。

#### A1 闭合记录（2026-12-12）

**结论。** 判定状态合同、期望/实到集合、收据身份、全仓选例、快检参数透传和整机 GPU 锁均已落地，表中每项负控都能单独阻止 PASS。开放 Q1–Q4。全程未使用 GPU，未改 `engine/src/`，生产 WGSL 不受影响。

| 证据 | 结果 |
|---|---|
| 点名单测（9 个文件） | 63 通过、0 失败、0 跳过，墙钟约 2 秒；`compare-metrics.py` 夹具经 Python 3.14 实跑 |
| `SssrRuntime.ts` | `pg-seed-gi-lab` 5 个反射位姿，与改前相同 |
| `sssr_temporal.ts` | 改前为白炉 1 个加 GI 全部 37 个，现与运行时同为 5 个反射位姿 |
| `physical-stage.mjs` | 改前选空且不报缺口，现选 8 个诊断单测并要求 metrics-only 复算 |
| `843717d8..1d9f44da`（49 个文件） | 四个用例整例选中（67 个位姿定义，与改前相同），另加文档检查、诊断单测与 metrics-only；5 个文件记 UNCOVERED：`engine/tests/contract/sssr.test.mjs`、`engine/tests/unit/gi-modular-lumen.test.mjs`、`engine/tests/unit/opaque-deferred-lighting.test.mjs`、`tools/check-docs.mjs`、`tools/tests/validation-tools.test.mjs` |
| 命令行负控 | `gate layer --files ""` 退出 4；`gate layer --files tools/x.mjs` 退出 4 且未启动任何子运行；`quick cells --frames 3` 报错退出；未知位姿在取 GPU 锁之前报错 |

**实际改动。** `verdict.mjs`（合同与退出码）、新增 `lib/evidence-set.mjs` 与 `lib/phenomena.mjs`、`run.mjs`（期望集合、收据、续跑校验、退出码）、`gate.mjs` 与 `source-map.json` v2（并集、fallback、诊断工具、用例目录、文档规则，`--files`/`--base` 要求，按优先级合并）、`parity.mjs`、`compare-metrics.py`、`compare-renderers.mjs`（记录 `requested`）、`quick/run.mjs` 与 `component-ledger.mjs`（逐检查参数表、`--frames`/`--query` 透传、生效值回显）、`report.mjs`、`tools/ecp/gpu-lock.mjs`（`~/.eengine/gpu-lock.json`，`EENGINE_GPU_LOCK` 可覆盖）。同步了 `tools/diagnostics/README.md` 与 `docs/VALIDATION.md`。

**留给后段的已知项。**
- metrics-only 复算尚未自动化，诊断工具改动经 `gate layer` 时固定返回 UNCOVERED，A3 自动化后才能得到 PASS。
- 只有 INFO 检查、或检测器都不适用的位姿现在判 UNCOVERED，`diag:smoke` 可能因此返回 4。实际哪些位姿受影响，A2 首次实机运行时列出，补阈值还是标为不适用由该位姿所属模块决定。
- `engine/tests/**` 与 `tools/` 下其他脚本尚无选例规则，按 UNCOVERED 如实报告。
- `quick/run.mjs` 运行错误仍返回 1，`roofline-ledger.mjs`、`component-ledger.mjs`、`video-parity.mjs` 的退出码按计划分别在 A2/A3 对齐。
- 旧版 `.local/gpu-lock.json` 不再被读取：A1 合入前已启动、仍持旧锁的进程需等其结束后再启动新任务。

### 2.7 A2 闭合记录

**结论（2026-12-12）。** 速度约定、写域捕获和分项归属都已落地，每个采集点的负控都在实机采集上触发过。Capture 关闭时生产 WGSL 与 `a7ad98eb` 逐字节一致，分配也一致。开放 Q5–Q7。动态覆盖矩阵节的文档改动并入本提交。

#### 步骤 2 速度约定：已完成（2026-12-12）

**根因（读源码确认）。** 生产 `FinalPixelAbi.ts` 的 `temporal_reproject_pixel` 输出 `uv − prev_uv`，带抖动，由 NativeTaa 减去 `jitter_delta_uv` 后使用。旧审计着色器是另写的一份副本，有四处缺陷：
- 静态分支写成 `prev_uv − uv`，符号与 `detectors/temporal.mjs:273` 的约定相反；
- 动态速度用 `unpack2x16float` 解码，而生产编码是 21+21+22 bit 种子；
- 刚体实例的 `previous_from_current` 分支、地被/替身哨兵和天空分支都没有实现，天空直接写 0；
- 没有去抖动。

**改动。**
- `EcpAuditReadback.ts` 直接调用生产 `temporal_reproject_pixel`，再减去 NativeTaa 同帧的 `jitter_delta_uv`。导出约定为当前减上一帧、未抖动、目标网格像素，`prev = cur − v`；z 为生产有效位，w 为路径码（0 无历史、1 静态、2 刚体、3 动态种子、4 天空、5 哨兵、6 网格不符、7 无种子视图）。`probe` 字段记录约定、网格、实际去除的抖动差及其所属 TAA 帧。
- `NativeTaaRuntime.ts` 在 commit 时保存本帧抖动差，`NativeTemporalSeed.ts` 增加只读的 `oracleInstanceRevsBuffer()`，`RendererCore.inspectAuditProducts` 转交实例修订与源实例缓冲。这三处都只改 CPU 侧，生产 WGSL 未变。
- `browser/session.mjs` 透传 `probe`。
- 消费者无需改动：`detectMotionShimmer` 原本就按 `prev = cur − v`（`velocitySign: 1`），之前只是生产者给反了；`disocclusionBand` 只用模长。

**证据。**

| 项 | 结果 |
|---|---|
| CPU 解析参考 `tools/tests/diagnostics-velocity.test.mjs` | 3 通过。x=100、上一帧 x=90 时输出 +10，回溯到 90；反号、未去抖动（0.4 px）、无有效位、刚体当静态、用错 `camPrev` 都会被判非 PASS |
| L1 `node tools/diagnostics/velocity-check.mjs`（`pg-seed-gi-lab` `cornell`，1920×1080，墙钟 39 秒） | 相机右移 0.03 m：判定 2,012,806 个静态像素，p95 误差 0.0001 px，最大 0.00028 px，平均 −4.278 px 与解析值一致。下一帧相机不动：p95 0.00012 px，而当帧抖动差约为 (−0.81, 0.33) px，未去抖动必然失败。开 `movingBox`：104,701 个刚体像素全部有运动，最大 11.67 px，同时静态像素 p95 0.00008 px。结果在 `.local/validation/a2-velocity-20261212T090757.json` |
| 误差预算 | 种子量化半步 0.0018 px、f32 矩阵约 0.002 px、抖动采样点偏移不超过 0.01 px，门槛取 0.05 px（p95，排除深度台阶像素） |

**相关引擎单测。** 点名运行与改动文件直接相关的 6 个文件（`camera-whip-stability`、`diagnostics-sun-shadow-probe`、`final-pixel-phase1`、`direction-a-pipeline-squeeze`、`m1-temporal-seed-codec`、`wave1-pipeline-overhaul`），14 通过、9 失败。撤回本段 `engine/src` 改动、在 `a7ad98eb` 上重跑，失败的 9 项逐一相同，所以都是既有失败，与本段无关。其中 6 项不在 `tools/test-node-known-failures.json` 里：`final-pixel-phase1` 5 项、`wave1-pipeline-overhaul` W1.4 1 项。`direction-a-pipeline-squeeze` A1–A3 已登记。这几项断言的是已被替换的 Seed 与着色器布局，归属 3 号工作树（Seed/TAA），A 不修。

**遗留。** 刚体速度只验证了存在与运动，尚无解析期望；天空在纯平移下应为 0，尚未单独判定；地被、替身和动态种子路径要有对应场景才能覆盖。这几项在 A3 动态覆盖矩阵中登记。

#### 步骤 3 写域捕获

**根因。** `NativeTaaRuntime` 在 TAA/TSR pass 里只保存了 FrameGraph transient 的引用（`lastInputTex`），审计在帧结束后才去读它，读到的是被复用后的内容。

**改动。**
- 新增 `engine/src/devtools/CaptureTaps.ts`，沿用 `CaptureOverrides` 的单布尔模式：每个 owner 只读一次 `captureTapArmed(id)`。
- 武装 `taa.input` 后，TAA 与 TSR 两条 pass 在开始 dispatch 前各做一次 `copyTextureToTexture`，拷到 tap 自己的 staging 纹理。tap 是一个 copy，不是新 shader，也不新增图节点。
- 帧编码时写 pending，NativeTaa commit 时发布，abort 时丢弃。每条记录带 TAA 帧号和单调提交序号，审计只接受与已提交 TAA 帧一致的记录。
- `pre_taa_hdr` 改读 tap，没有任何回退；旧路径保留为 `pre_taa_hdr_legacy`，只作负控。
- 新增 ECP 动词 `visual.set_capture_taps`、`clear_capture_taps`，以及负控用的 `poison_taa_input_transient`。
- `SssrRuntime.lastProducts` 增加 `raw`，新增通道 `sssr_trace`。分段为：`sssr_trace` 是 trace 加世界补查（两者在同一 pass 内，不加 in-pass tap 分不开，记为缺证）；`sssr_raw` 是降噪和时域 resolve 之后；`term_spec_ind` 是乘 BSDF 之后的合成。

**L1 证据。** `node tools/diagnostics/capture-check.mjs`，`specular` 机位，墙钟 33 秒，全部 PASS。
- 未武装和武装后尚未出帧两种情况，`pre_taa_hdr` 都明确不可用。
- 出一帧后，tap 带上 TAA 帧号（174）。
- 相机不动再出一帧，帧号连续，内容变化 0.84%，正是抖动后的输入。
- 往被回收的 transient 写入 4096 的图案：legacy 读数从 0.036 变成 412，tap 一个值都没变。
- 清除 tap 后 staging 为 0 B。
- SSSR trace（960×540）与 resolve 输出不同，降噪确实执行了。

**留给 E 的发现（INFO，不判定）。** 同一静止帧上，TAA 输入均值比输出高 4.3%（1.0426，两次运行分别是 1.0465 和 1.0426），也就是重建后偏暗 4.3%，与 Q12 终端暗化一致。tap 的身份由帧号、抖动变化和负控三条独立证明，这个差值归重建本身，交 E 在 Q12 下定位。

#### 步骤 4 分项归属

- 新增 `tools/diagnostics/lib/term-attribution.mjs`，内容是 C3 路径到引擎通道的互斥表：每行写明载体、形式（RGB、亮度或无）和缺口 owner。缺写者的 9 行返回 PENDING，不用“总量减其余”去推。
- 读源码确认：`term_sun_diff` 只有亮度；`term_local_diff` 是局部 pass 漫射亮度的灰值加 RGB 补光，MegaLights 路径为 0（`opaque_deferred_lighting.ts:518–521、4068、4629`）。所以局部光 RGB 分瓣是缺证（归 B），派生的局部镜面只能做亮度交叉检查。
- 闭合按 RGB 逐通道判，同时看有符号残差和绝对残差，非有限值在任何清洗之前计数。f16 预算：每像素 0.4%·最大项，整帧 |残差|/总量不超过 0.1%。

**证据。**
- CPU 单测 `tools/tests/diagnostics-term-attribution.test.mjs` 4 项，正负相抵、R/B 互换、环境光重复计入、NaN、分瓣损坏均判非 PASS；红色局部光配灰度漫射判 PASS。
- L1 `node tools/diagnostics/terms-check.mjs`，`cornell`、`specular`、`alcove` 三个机位，约 52 秒，全部 PASS。约 207 万个覆盖像素中超出预算的为 0，整帧绝对残差约 2.2–2.5×10⁻⁴。三类负控在真实采集上分别判 FAIL、FAIL、INVALID。
- 过程中有一次实机失败值得记录：第一版判定按逐通道比较 `term_local_diff`，在 `alcove` 上把 120 万像素判为 INVALID。原因是我把亮度载体当成了 RGB，并非通道损坏。改为亮度比较，并补了彩色光对照。
- 另有一次运行在 `alcove` 卡住超过 4 分钟，重跑在 52 秒内完成。已给每个机位加 90 秒显式超时：超时记为 ERROR，并停止派发后续机位。

#### 闭合项

| 项 | 结果 |
|---|---|
| Capture 关闭态 | `node tools/diagnostics/wgsl-identity.mjs`，在 `a7ad98eb` 与 A2 上各渲染 120 帧，不调用任何 ECP：143 个 shader 模块 sha256 完全相同，98 个纹理、531 个缓冲的数量和字节全部相同 |
| 首次 `diag:smoke`（A1 合同下） | 3 个用例、7 个结果全部 PASS，期望集合与实到集合相等，墙钟 111 秒（预算 300 秒），退出 0。没有位姿因为只有 INFO 检查而变成 UNCOVERED，A1 记下的风险没有发生 |
| 实机负控 | 速度：反号和保留抖动差（0.50, 0.33 px）都判 FAIL。捕获：未武装、过期、投毒都按预期。分项：三类全部触发 |
| 点名单测 | 11 个诊断文件 69 通过；引擎 `tsc --noEmit` 通过；6 个相关引擎单测的 9 项失败与 `a7ad98eb` 逐项相同 |

**A2 不做、已登记。**
- 雾前表面与最终显示的 tap（需要 `FrameProgramLowering` 雾前与独立透明之后的挂点），归 A3 或 I；
- SSSR 单次 trace 与世界补查拆分（需 in-pass tap）；
- 太阳和局部光的 RGB 分瓣写者（B/E）；
- 刚体速度的解析期望、天空与哨兵路径（已在动态覆盖矩阵登记）。

</details>

### 2.8 A3 闭合记录

**结论（2026-12-12）。** 参考链、计时与工作量、ABBA 判胜、动态覆盖矩阵和集中验收都已在实机上走通，每个采集点的负控都在真实数据上触发过。A 整卡闭合。下面列出的引擎缺陷都由 A 稳定检出并保留原失败，按规则交给后续模块，A 不修。

#### 资格与适用域

| 资格 | 状态 | 适用域与限制 |
|---|---|---|
| Q8 T1 静态（迭代档） | 限制适用域，仅迭代定位 | `128 spp + OIDN` 仅保留作开发期快速方向定位，严禁作达标判定（OIDN 与旧 `Filter Glossy 1.0` / `67 ppd` 掩盖了约 `1.21 JOD` 的高光与暗部误差）；正式静态判定统一走下方 `Q14` 判定档 |
| Q8 T1 动态 | 开放，仅固定相机 | `dynamic-t1.mjs`：固定相机、单个刚体。相机轨迹的 T1 序列归 I |
| Q8 T2 | 限制适用域 | 单次到访合格：稳定后两半相对 MAD 为 0.66–0.71%，冻结累积期间 TAA 历史重置 0 次。同一机位的二次到访不合格：A→B→A 为 2.3–4.5%，A→A 为 7.6%，界限 1.3–1.4%。复位加稳定本身不可复现，交 C 定位。候选根因有两个：`resetPoseState` 没有恢复冷状态；帧均值稳定判据早于逐像素收敛就判了稳定。在 C 解决之前，切镜和第二次进入只用冷启动对照 |
| Q9 计时与工作量 | 开放 | 生产 Scope 的 id 与 owner/name 唯一，静态检查加运行时检查，运行时重名 0。SSSR 的 Trace 和 Denoise 分开计。perf.capture 单次上限 45 帧（见发现 3）。ABBA 净胜必须用同机相同两臂标定并满足 `Q17` 逐段时钟与 tick 粒度自证 |
| Q10 资源寿命 | 限制适用域 | 只开放 P4 关闭态检测（`zero-tax`），它在实机上检出 3 处真实残留。分配去重、峰值和在途账没有做，归 D |
| Q11 L1 | 限制适用域（默认冷起） | 冷启动 L1 有 4 条，都在 120 秒内：速度 41–54 秒、捕获 31–43 秒、分项 52–63 秒、`diag:smoke` 111 秒（自己的 300 秒预算）。故意超时返回 UNCOVERED，退出码 4。需要已收敛状态（2400 帧）的问题仍在 L2；T2 检查要 173–185 秒，也属 L2 |
| Q12 动态覆盖矩阵 | 开放 | `tools/diagnostics/dynamic-coverage.json` 共 22 行，2 行 PASS（静态相机平移速度、刚体移动），20 行 UNCOVERED，均已写明 owner |
| Q13 观看几何 | 开放 | `tools/diagnostics/viewing-geometry.json` 固定 24 英寸 `1920×1080`、`0.6 m`、`200 nits`、**`37.84 ppd`**（CVVDP `standard_fhd`），FLIP 与 CVVDP 启动互核，失配直接 `INVALID`（退出码 2） |
| Q14 判定档 T1 参考 | 限制适用域（大差距可分辨，终局 `9.5 / 0.05` 门禁在 `1024 spp` 不降噪下未分辨） | `T1_JUDGE`（`1024 spp`、`sunSamples: 64`、不降噪、关自适应、`Filter Glossy 0`、开焦散、`maxBounces: 8` / `6,6,8`）。`t1-judge-floor.py` 测得两独立种子参考互评（`seedPair`）：`hall` **JOD `7.025`、FLIP `0.1014`（p95 `0.2226`、`<0.1` `55.95%`）**，`floor` **JOD `7.069`、FLIP `0.1022`（p95 `0.2184`、`<0.1` `55.56%`）**，`gateResolvable: false`（`1024 spp` 不降噪开焦散的高频焦散/高光蒙特卡洛颗粒使参考对自身无法跨过 `JOD >= 9.5 / FLIP <= 0.05`）。但当前引擎对参考的 FLIP 均值（`0.1968 / 0.2006`）、p95（`0.4034 / 0.4054`）、`<0.1` 占比（`19.2% / 14.1%`）、最差 64 px ROI（`0.716 / 0.595`）及暗部 EV 偏差均显著超出 `seedPair` 地板（约 `2×`），足以支撑 B/E 当前缺陷定位与大幅改进判定；当引擎 FLIP 逼近 `0.12` 以内或需判 `9.5 / 0.05` 终局门禁时，须在 E/J 升级为多子线性均值/更高 spp 并配合 `--no-caustics` 分解（不降低门禁）。`hall` 固定 `seed 0` 合并抬高反弹至 `10 (8,8,10)` 相对 MAD 仅 `[0.38%, 0.21%, 0.08%]`（双种子地板的 `1.5%–4.6%`），证明漫射与光泽无截断；物理玻璃透射截断归 **I** 实体玻璃独立 T1 核验 |
| Q15 局部与 HDR 统计 | 报告级（只报告不门禁） | `compare-metrics.py` 随每次对标输出 FLIP p95/p99/p99.9、64 px 最差 ROI、Canny 边缘带、HDR-FLIP、PU21-PSNR 与 EV 分带有符号偏差。阈值待人工翻转测试批准前不进硬门禁；深度/法线/实例边缘带随消费者补齐 |
| Q16 热会话 L1 | 待实机启用认证（代码与负控单测已就位） | `tools/ecp/daemon.mjs` `diag.run_l1`、`lib/warm-l1.mjs`、`warm-l1-check.mjs` 及 3 条 L1 `--warm` 路径已实现并通过 CPU 负控单测（含 `stateManifest`、`inputFingerprint`、周期冷起抽检与污染降级 `UNCOVERED`）。实机已验 `velocity` 与 `capture` 冷起基线；完整三项热冷同判收据延至 **C/D** 启用热会话提速前执行，在此之前 L1 统一使用冷起单点 |
| Q17 计时自证 | 开放（审计自证已闭合；完整 ABBA 随 D 执行） | GTX 1650 Ti Mobile（驱动 `581.42`）实测：`3904` 个原始 GPU 时间戳最大公约数 **`gcdNs = 32` ns**（`quantized: false`）；`nvidia-smi -lgc` 锁 SM 频率在移动版无权限不支持，`-lmc 6000` 支持并已即时 `-rmc` 复位，统一执行逐段前后采样 `<= 2%` 时钟漂移门禁（实测 `1905 → 1920 MHz`，`+0.79%`）。多段抓拍逐段防掩盖已写入 `roofline-model.mjs` 并单测通过；完整四腿 ABBA 实机报告随 **D** 首次宣称 `netWin` 时绑定产出 |

<details>
<summary>A3 旧参考档的实现与验收记录（bb1fd764）</summary>

#### 改动

- **Scope 标识：**
  - SSSR Trace 改用 184，名为 `SssrRuntime/Refl/Trace`；Denoise 保持 185，名为 `SssrRuntime/Refl/Denoise`。
  - 241 改名 `GI/screen probes fused`，成本模型为 13 个阶段下限之和。
  - 260 改名 `Cloud/temporal resolve`。它原本和已无调用点的 290 同名，会被账本静默相加。
  - `NativeScopeCatalog` 增加唯一性检查（单测），`roofline-ledger` 在运行时检出重名即判 INVALID。
- **Roofline 视口：**
  - 探针按 16 px 一个，1080p 下为 120×68 = 8160；射线数按 8 / 32 条计，棋盘格减半。删除未用的 `halfPixels`。
  - `GiRenderer.cost.probesPerUpdate` 改读真实视图，不再写死 1080p。
- **ABBA：**
  - 原来的 +2% 回归筛查保留。
  - 另设 `netWin`：以每条腿为独立单元，合并方差、自由度 2、t = 4.303；半宽同时不小于 2 倍的同机相同两臂残差。没有标定就是 UNCOVERED。
  - 相同两臂的运行会把残差写进 `.local/validation/abba-null-<gpu>.json`，取历次最大值。
  - perf.capture 带出逐帧样本 `frameSamples`。
- **T1：**
  - Cycles 种子（`render.py --seed`）和 Blender 版本计入身份。
  - meta 记录每个输出文件的字节数和 sha256，`verifyT1Cache` 逐个校验；旧格式缓存、被删或被改的输出都会重新渲染。
  - `compare-renderers.mjs` / `parity.mjs` 增加 `--seed`；新增 `t1-seed-noise.mjs`，同种子或同一缓存判 INVALID。
- **T2：**
  - `setT2` 武装 `taa.input` tap；`accumulate` 改用 tap 的单调提交序号判断新帧（TAA 帧号会在历史失效时归零）。
  - 新增 `settleT2`：变体生效、历史不再重置、均值稳定之后才累积。`video-parity` 的 T2 改为平均重建输入，并要求先稳定。
  - 新增 `t2-check.mjs`，包含两半一致、过期帧、A→B→A、A→A 四项控制。
- **动态 T1：** 新增 `dynamic-t1.mjs`，流程见下节。
- **L1：** 新增 `lib/l1-budget.mjs`。超时或精度不足都判 UNCOVERED，`terms-check` 已改用它。
- **单测：** `tools/tests/diagnostics-reference-cost.test.mjs` 共 7 项。

#### 集中验收证据（§2.5）

| 样本 | 结果 |
|---|---|
| 静态 T1 | 预期 2 个位姿、实到 2 个，各有一份证据。真实 `metrics.json` 删掉 floor 后，floor 进入缺失集合，hall 的 FAIL 保留。同一运行喂给种子工具判 INVALID |
| 动态 T1 | `pg-seed-gi-lab` `t1-cornell`，相机固定，只动 `movingBox`。共 8 帧：停放 → 首个变化帧 → 4 帧连续 60 FPS → 停止 → +30 帧。Cycles 128 spp，每帧约 107 秒，2 帧命中缓存，总墙钟 723 秒。几何身份通过每帧 `scene.bin` 的 sha256 绑定，8/8 一致。5 帧运动帧的几何哈希两两不同，停放帧与起始帧相同。把每帧配给下一帧的参考（一帧错位），4/4 被身份检查拦下。同时，运动区域的图像误差只从约 0.440 升到约 0.446，单靠图像指标分不出错位，所以错位检测只认身份检查，撤销图像快检的资格。连续帧送进真实视频评分函数：视频 JOD 7.08，静态样本 JOD 8.25，时域惩罚 1.17 JOD，FLIP 均值 0.29 |
| T2 与重建 | 见资格表 Q8 T2。冻结时间下重复读取同一提交会被拒绝。T2 与生产输出的相对 MAD 为 3.2%，记为 INFO，归 E（Q12） |
| T0 / T3 与子项 | 已在 A2 闭合（§2.7） |
| 性能与寿命 | 审计：hall 的 30 个活跃 Pass 中有 20 个 Scope，15 个有模型；整帧建模效率 15.7%，未归属 0.95%。相同两臂两次：残差 0.22 / 0.02 ms，回归筛查都是 PASS（+1.18% / +0.07%）。第一次在旧的帧块区间下被误判为“回归”，改成以腿为单元后才是未决，这也是统计口径要用腿而不是帧的实证。Capture 关闭态在 A2 已证明 0 Pass / 0 B。`zero-tax` 结果见发现 4 |

#### A3 发现（交后续模块，A 不修）

1. **SSSR 真实成本（归 H）。** 拆开 Scope 后，hall 的 `Refl/Trace` p50 为 5.28 ms，效率 1.8%；`Refl/Denoise` 为 0.37 ms，效率 26.1%。以前两段合在 185 下，套的是同一个模型。
2. **GI 屏幕探针（归 C/H）。** 合并 Span 为 3.48 ms，13 阶段下限之和为 0.54 ms，效率 15.6%。
3. **perf.capture 帧数上限（归 D）。** `DevToolsRuntime` 为每帧预留 2,654,464 B 的 JSON 上界（512 span × 4 KiB，加 128 个指标样本），而存储预算是 124,085,760 B，所以单次最多 45 帧。默认的 48 帧必然报 “Capture byte ceiling”，`a7ad98eb` 之前就是如此。账本现在每次采 32 帧、连采 3 次。
4. **关闭态残留（归 D 汇总，各特性 owner 修）。**
   - AO 关闭后，`ContactAO/horizon & LDS bilateral` 仍是活跃 Pass，字节数为 0；
   - SSSR 关闭后，`Refl/unified half-res reflections` 仍在，占用 43,996,708 B；
   - GI 关闭后，`GI/capture previous lit color` 仍在，占用 7,581,120 B；
   - bloom 为 0 Pass / 0 B。
5. **T2 复位不可复现（归 C）。** 见资格表。
6. **重建偏暗（归 E，Q12）。** A2 测到 TAA 输入比输出高 4.3%；T2 与生产输出的 MAD 为 3.2%。
7. **gi-lab 收敛偏慢（归 C/F）。** 动态 T1 中，引擎对 Cycles 的整帧误差在 66 帧内从 0.239 单调降到 0.200，说明位姿稳定 160 帧时并未收敛。

#### §2.4 效率验收

| 路径 | 实测分段墙钟 | 复用与失效 |
|---|---|---|
| 选例计划（CPU） | 4 条回放各约 1 秒（A1） | 无 |
| L1 冷启动 | 加载 17–24 秒，判定 9–40 秒；速度 41、捕获 33、分项 52–63 秒 | 每次读回 1080p float32 为 33 MB |
| `diag:smoke` | 111 秒，3 个用例、7 个结果 | 无 |
| 静态 T1（每个种子 2 个位姿） | 488–513 秒，Cycles 约 107 秒/帧 | 换种子后缓存命中 0，符合设计 |
| 动态 T1（8 帧） | 723 秒，其中 Cycles 6 × 107 秒 | 停放帧缓存命中 2/8，身份由哈希校验 |
| T2 检查 | 173–185 秒（L2），首次稳定 330–600 帧 | 无 |
| ABBA（4 条腿 × 96 帧） | 约 2–3 分钟 | 标定文件累积 2 次运行 |

快速路径与完整路径的对比结论：一帧错位用图像指标分辨不了，这项快检资格已撤回，只认身份检查。速度 L1 与 `diag:smoke` 在同一用例上都通过，没有漏掉已知失败。超出预算的 T2 检查已按 L2 单列，不计入 L1 统计。

</details>

### 2.9 R0 · B 前置对标补强

**范围。** R0a 已统一观看条件并显式设置 Filter Glossy。旧参考与新判定档使用不同身份，需在改光照前重测。R0b 只收口下列既定校准，其他对标缺口归本节末表的生产模块。调研与来源见[对标缺口调研](../research/2026-12-12-cycles-parity-gap-closure.md)。

#### R0b 接手与退出

**断点。** `.local/research/cycles-parity/r0b-rerender.log` 第 12、27 行均为 `lighting-parity did not become ready`。两个空目录不具备续跑资格。`compare-renderers.mjs` 原先在 `ready` 成功后才接管会话，只在 Blender 阶段释放锁。异常清理已用模拟失败验证。页面为何未就绪仍待实机定位，不能用本次超时推断 Cycles 耗时或引擎画质。

| 顺序 | 负责人要做的最小工作 | 怎样决定下一步 |
|---|---|---|
| 1 · CPU 自检 | `node tools/test-node.mjs --strict tools/tests/diagnostics-reference-cost.test.mjs`。覆盖快复位与冷起失败清理、总反弹与分瓣边界、相机/场景/档位错配。已有 11 项通过，旧 hall/floor 两组参考均能只读配对 | 同一代码指纹可复用该结果。变更后只复查受影响的测试文件 |
| 2 · 页面就绪 | 在独占 GPU 的授权窗口运行 `node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --ready-only`。记录 hook、加载阶段、控制台、首个有效帧及清理。该命令在 Blender 前退出 | 先按 `loader.initialize`、`loader.prepare`、页面通信定位最后阶段。检查进程、服务和锁均已释放。未到首帧前停止双种子批量任务 |
| 3 · Q14 | 判定档 `hall,floor` 各用 seed 0、1（`--no-glass` 跳过仅作旁证的额外玻璃重渲），固定场景、相机与显示。量双种子自噪声后，在 `hall` 固定 `--seed 0` 先一次合并抬高总反弹与三瓣上限（`--max-bounces 10 --lobe-bounces 8,8,10 --no-glass`）做群试筛查 | 重测位姿的真实画质失败原样交 B/E。因反弹能量非负单调，合并加深落在双种子噪声地板内即证明有效光路无截断；超出地板时再拆单变量定位。物理玻璃透射与 `--no-caustics` 分解分别随 I、E/H/I 跑，禁止混用旧 128 spp 结果 |
| 4 · Q16 | 实现热会话 L1 零状态重建、`stateManifest`、`inputFingerprint` 与状态篡改降级负控单测；实机三项热冷同判收据挂到 C/D 启用热会话提速前执行 | 未完成实机热冷同判收据前，L1 保持独立冷起单点（结论完全有效）；污染或抽检过期样本一律降级 `UNCOVERED` |
| 5 · Q17 | 加固多段采集逐段时钟与逐段 tick 粒度校验（防止首尾时钟掩盖段内漂移），实机探测 `-lgc/-lmc` 锁频支持并复核原始 timestamp tick GCD 与单机位审计；完整四腿 ABBA 随 D 首次判 `netWin` 执行 | 保存适配器、驱动、锁频结论、逐段时钟与原始帧样本。回归筛查和 `netWin` 各自报告 |

**退出与交接。** R0 负责人在 §1 登记上述三项的证据路径、适用范围、未达项及其 owner。Q13 沿用观看几何校验，Q15 只报告。将通过校准的源码和相应结果绑定为共同基线，再按 §1.2 分工。引擎分数低于 9.5 应原样交接；缺失必需参考、热冷等价或计时自证时，保留对应资格待验证。后续专项按下表推进。

**用户决定（2026-12-12）。** 先 R0 再 B。主参考开焦散；关焦散参考只作分解，"焦散缺失项"单列（回答 Q-D1，兼容架构 V2 §9.2 "禁止给参考添加引擎同款截断"）。判定级真值 1024 spp、不降噪、关自适应采样、Filter Glossy 0；128 spp + OIDN 档保留用于迭代，不作判定，身份不同不混用。

| 项 | 内容 | 提交 | GPU | 闭合证据 | 资格 |
|---|---|---|---|---|---|
| R0-1 观看几何 | 单一观看几何文件（分辨率、屏幕尺寸、观看距离、峰值亮度）；`compare-metrics.py`、`video-metrics.py` 的 FLIP PPD 与 CVVDP display model 都从它读，启动时互核 pix/deg，失配即 `INVALID` | R0a | 否 | 失配负控；两端 PPD 相等 | Q13 |
| R0-2 参考规范 | 判定档参数写进 meta 与缓存身份并断言；hall/floor × 双种子重渲；反弹上限检验改为固定种子先合并抬高筛查（落在双种子地板内即证毕，超出再拆单变量）；关焦散分解档延至 E/H/I 归因焦散残差时补渲 | R0a 代码，R0b 重渲 | R0b 串行，后台 L2 | 新基线 JOD/FLIP 与双种子地板；合并抬高变化落在地板内（物理折射透射归 I 实体玻璃 T1） | Q14 |
| R0-3 局部与 HDR 统计 | FLIP p95/p99、64 px 最差 ROI 与 top-5 截图、边缘带（深度、法线、ID、Canny 膨胀）、HDR-FLIP、PU21-PSNR、按 EV 分带的有符号偏差，均附双种子地板与块 bootstrap 区间；跨门槛判 `UNDECIDED`。**只报告不判定**，阈值待地板标定与人工翻转测试后由用户批准进门禁 | R0a | 否，metrics-only 复算 | 夹具：局部 5% 区域错误整帧均值过而 ROI 抓到；暗部偏差 tonemap 后不可见而 EV 分带抓到 | Q15（报告级） |
| R0-4 热会话 L1 | `tools/ecp/daemon.mjs` 上的 L1：每例从零重建效果状态，跑满帧数与 spp，复用仅限设备、编译缓存与输入完全相同的计算；收据含状态清单与输入指纹；按预定频率插冷启动对照，任一不一致降级为 `UNCOVERED`。不改任何验收参数 | R0b 代码与负控单测；C/D 启用前实机认证 | 启用前串行 L1 | 代码与污染降级单测通过；三项实机热冷同判收据在 C/D 启用热会话前补齐（此前保持冷起） | Q16（待启用实机认证） |
| R0-5 计时自证 | 由 timestamp tick 的最大公约数自证量化已关，未关判 `INVALID`；多段采集逐段核对时钟防首尾掩盖；试 `nvidia-smi -lgc/-lmc`，不支持时采样频率与 throttle 原因，时钟偏差 >2% 判 `INVALID`；结论写入采集收据 | R0a/R0b 代码与实机自证；D 首次 `netWin` 跑完整 ABBA | R0b 串行 | 1650 Ti 锁频支持结论、`32 ns` tick GCD 自证与逐段时钟门禁；完整四腿 ABBA 随 D 执行 | Q17（加固 Q9） |

**提交边界。** R0a 已交付观看条件、局部及 HDR 报告的可用子集、参考与时钟检查代码和显示守卫。当前边缘带仅 Canny，深度、法线、实例 ID 边缘和局部噪声地板的缺口随实际消费者复核。R0b 交付 R0-2、R0-4 和 R0-5 的实机证据。重渲在后台，与其余 GPU 项严格串行。

**R0a 闭合记录（2026-12-12）。**

- **改动。** `tools/diagnostics/viewing-geometry.json` 加 `lib/viewing_geometry.py`：FLIP 与 CVVDP 共用 24 英寸 1080p、0.6 m、37.84 ppd（CVVDP `standard_fhd`），启动互核，失配退出 2；`parity.mjs`、`video-parity.mjs` 原样传出 2。`render.py` 显式写 Filter Glossy（默认 0）、`--judge`（关自适应、Light Threshold 0、禁 Scrambling、禁降噪）、逐瓣上限参数，配置后从 Blender 读回断言，结果写进 meta；`index.mjs` 导出 `T1_JUDGE`（1024 spp、不降噪、焦散开）与 `t1Quality`，新参数全部进缓存身份；`compare-renderers.mjs --reference` 改用 `T1_JUDGE`，另加 `--no-caustics`（只作分解）与 `--lobe-bounces`。`compare-metrics.py` 每个位姿附 `local`（p95/p99/p99.9、64 px 最差 ROI 与前 5、Canny 边缘带、32 px 块 bootstrap 区间）与 `hdr`（HDR-FLIP、高光掩膜 p95、PU21-PSNR、EV 分带有符号偏差、非有限值计数），均为 `REPORT`。显示守卫改读生效状态 `renderer.bloom_enabled`，加入景深与运动模糊，不支持的效果直接抛 `INVALID display state`。计时自证：`AgentBridge` 的 `perf.capture` 返回原始 tick 的最大公约数（只读汇总，无 GPU 工作），`lib/gpu-clock.mjs` 用 `nvidia-smi` 前后采样；`evaluateSteadyRoofline` 与 `evaluateAbba` 在量化未关、tick 不足 16、无时钟证据或时钟漂移 >2% 时判 `INVALID`。
- **验证。** 诊断点名单测 13 个文件 85 项全部通过（新增 `diagnostics-viewing-geometry`、`diagnostics-local-stats`，负控：PPD 篡改、显示模型不符、局部 5% 错误、暗部偏差、生效 bloom/景深/运动模糊、量化 tick、时钟漂移）；`engine` 类型检查通过；`check-docs` 通过。旧 `compare-20261212-095726` 的 metrics-only 重算：显示自检 FLIP 0.0108/0.0104，新观看几何下仍 <0.02，阈值不需重标。
- **新统计第一次量出的事实（旧参考，Filter Glossy 未设，只作方向）。** hall/floor 整帧 FLIP 0.128/0.109，最差 64 px ROI 0.70/0.60，边缘带 p95 0.69/0.55：局部错误约为整帧均值的 5 倍。tonemap 前 HDR-FLIP 均值 0.30/0.24，高光区 p95 0.72/0.52，tonemap 后的指标低估了误差。EV 分带：hall 从 −5 到 +6 EV 普遍偏暗 5–17%；floor 最暗三档（−6 到 −4 EV，约 1.8 万像素）引擎亮 128–301%，指向暗区漏光或遮蔽缺失，交 B/E 按 R0b 新基线复核。

**R0b 闭合记录（2026-12-12）。**

- **页面启动定位与会话清理（Step 2）。** 授权宿主会话下单卡独占运行 `node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --ready-only`，`19.92 s` 首帧就绪（`firstFrame: true, frame: 32, status: "PASS"`），浏览器、Vite 服务与 `~/.eengine/gpu-lock.json` 完整释放。先前 `.local/research/cycles-parity/r0b-rerender.log` 超时根因为受限沙箱令牌下 Chromium 无法建立 Mojo IPC / GPU 子进程（`tools/gpu-oracle/browser.mjs:73-76`）。另将 `tools/diagnostics/browser/session.mjs` 与 `tools/ecp/daemon.mjs` 切换至显式跟踪子进程树的 CDP 传输并补齐 `closeAllConnections` 与超时守卫，消除渲染器偶发无响应时的进程残留。
- **Q14 判定档双种子基线与合并反弹检验（`T1_JUDGE`：`1024 spp`、`sunSamples: 64`、不降噪、关自适应、`Filter Glossy 0`、开焦散、`37.84 ppd`）。**
  - **产物与缓存身份**：`seed 0` 为 `.local/diagnostics/compare-20261212-142243`（`hall` 缓存 `08fb7c3769384974/4af43bc4bda355a8`，`floor` 缓存 `715cf841d1b82711/f20b6f01f04311b4`）；`seed 1` 为 `.local/diagnostics/compare-20261212-163055`（`hall` 缓存 `08fb7c3769384974/151fa602a719c68c`，`floor` 缓存 `715cf841d1b82711/78bbb21c5abf45e1`）；线性 RGB 自噪声收据 `.local/validation/r0b-t1-seed-noise.json`（`status: "PASS"`），门禁单位参考地板收据 `.local/validation/r0b-q14-judge-floor.json`（`t1-judge-floor.py`，`status: "PASS"`）。
  - **门禁单位参考地板与真实引擎差距拆解（关键发现）**：线性域双种子 RGB 相对 MAD 在 `hall` 为 `[0.08425, 0.07195, 0.05352]`（亮度比 `1.00029`），在 `floor` 为 `[0.1639, 0.1203, 0.06573]`（亮度比 `0.99980`）。经同一引擎显示变换后由 `t1-judge-floor.py` 对两独立种子参考互评（`seedPair`）：`hall` **JOD `7.025`、FLIP 均值 `0.1014`（p95 `0.2226`、`< 0.1` `55.95%`）**；`floor` **JOD `7.069`、FLIP 均值 `0.1022`（p95 `0.2184`、`< 0.1` `55.56%`）**，三项终局门槛均报 `gateResolvable: false`。原因：`1024 spp` 不降噪 + `Filter Glossy 0` + 开焦散 + 20 余盏局部强光产生的高频蒙特卡洛噪点与焦散火萤在高维像素空间与引擎系统误差近似正交——同一引擎帧对 `seed 0 / seed 1` 的 JOD 几乎相等（`hall` `6.891 / 6.890`，`floor` `7.060 / 7.056`），但其中整帧 JOD 已被 `1024 spp` 参考自身噪点封顶在 `~7.03–7.07`（尤其 `floor` 引擎 JOD `7.060` 已贴近参考对天花板 `7.069`）。相反，引擎 FLIP 均值（`hall` `0.1968` vs 地板 `0.1014`；`floor` `0.2006` vs 地板 `0.1022`）、FLIP p95（`0.4034 / 0.4054` vs `0.2226 / 0.2184`）、`< 0.1` 占比（`19.24% / 14.10%` vs `55.95% / 55.56%`）、最差 64 px ROI（`0.7163 / 0.5947`）、HDR-FLIP 均值（`0.4043 / 0.3675`）及有符号 EV 分带均高出参考噪声地板 **`2×` 以上**。因此当前基线对 B/E 的光照缺陷定位与大幅改进可清晰分辨，但对终局 `JOD >= 9.5 / FLIP <= 0.05` 达标放行尚不具备分辨力（限制适用域，不降门槛；进入 E/J 终局放行前须用多子线性均值/更高 spp 并配合 `--no-caustics` 分解压低参考方差）。
  - **合并反弹上限群试检验**：`hall` 固定 `--seed 0` 抬高至 `--max-bounces 10 --lobe-bounces 8,8,10 --no-glass`（`.local/diagnostics/compare-20261212-164335`，缓存 `08fb7c3769384974/a668af76ea0dfa74`），由 `t1-variant-delta.mjs --axis all-lobes` 校验收据 `.local/validation/r0b-t1-bounce-lift.json`（`status: "PASS"`）：相对基准 `(8; 6,6,8)` 的 RGB 相对 MAD 仅 **`[0.003845, 0.002089, 0.0007945]`**（亮度比 `1.00244`），仅为双种子噪声地板的 **`4.56% / 2.90% / 1.48%`**（`withinSeedNoiseFloor: true`），一次证毕漫射与光泽瓣无反弹截断。主导出 22 个材质全部 `transmission = 0`，物理折射透射截断归 **I** 实体玻璃独立 T1 检验；`--no-caustics` 分解档延至 **E/H/I** 归因焦散残差时补渲。
- **Q16 热会话 L1 与 Q17 计时自证。**
  - **Q16**：新增 `tools/diagnostics/lib/warm-l1.mjs`、`warm-l1-check.mjs`、`tools/tests/diagnostics-warm-l1.test.mjs`，并在 `tools/ecp/daemon.mjs` 接入 `diag.run_l1`，`velocity-check` / `capture-check` / `terms-check` 均支持 `--warm`、`stateManifest`（`before`/`after`）、`inputFingerprint` 与污染/过期降级 `UNCOVERED`（单测全绿）。实机三项热冷同判启用收据挂至 **C/D** 启用热会话提速前执行，此前 L1 保持冷起单点。
  - **Q17**：`lib/gpu-clock.mjs`、`lib/roofline-model.mjs` 与 `roofline-ledger.mjs` 已补齐多段抓拍（`--captures`）逐段时钟与逐段 tick GCD 校验（防止首尾时钟相同掩盖段内 `> 2%` 漂移）及 `probeGpuClockLock` 锁频探测。实机收据 `.local/diagnostics/roofline-audit-20261212-165542/roofline.json`（GTX 1650 Ti Mobile，驱动 `581.42`，WebGPU `turing 0x1f95`）：`3904` 个原始时间戳 **`gcdNs = 32` ns**（`quantized: false`）；`-lgc` 无权限不支持、`-lmc 6000` 支持并已 `-rmc` 复位，采用逐段采样 `<= 2%` 门禁（实测 `1905 → 1920 MHz`，`+0.79%`，`throttle: 0x4`）。完整四腿 ABBA 随 **D** 首次判 `netWin` 执行。
- **原样移交下游模块的真实引擎未达项（R0 不修，门槛不降）。**
  - **交 B / E**：`hall`（FLIP `0.1968` vs 参考对地板 `0.1014`）与 `floor`（FLIP `0.2006` vs 地板 `0.1022`）静态对标未达（整帧 JOD 受 `1024 spp` 参考噪点封顶在 `7.03/7.07`，改进期优先看超出地板 `2×` 的 FLIP、最差 ROI、有符号 EV 分带与分项闭合）；`hall` 中间调 EV `-2..+1` 偏暗 `7%–23%`，`floor` 暗部 EV `-6..-4`（约 `1.66` 万像素）双种子一致偏亮 **`+95%` 至 `+256%`**（暗区漏光或近场遮蔽缺失）。
  - **交 C**：`floor` 360 帧尾窗亮度漂移 `1.0412 / 1.0438`（`> 1.5%` 未收敛），以及 A3 检出的 T2 同机位二次到访不可复现。
  - **交 D / H**：`hall` 稳态 Roofline 整帧建模效率 `15.9%`（`commandP50Ms: 23.56 ms` vs `modeledFloorSumMs: 3.30 ms`，单帧死瞬态资源 `1` 处，归 **D**）；头号热点 `SssrRuntime/Refl/Trace` `p50 = 5.15 ms`、`etaPct = 1.9%`（归 **H**），次热点 `OpaqueDeferredLightingPass/local lights & VSM` `p50 = 3.16 ms`、`etaPct = 11.0%`（归 **B/D**），`GI/world cache update` `p50 = 1.84 ms`、`etaPct = 0.6%`（归 **C/D**）。
- **验证。** 14 个诊断点名单测文件共 **96 项**全部通过；`check:docs`、`style-guard`（新增/修改工具文件）与 `git diff --check` 通过。

**其余缺口写进各卡退出条件。**

| 卡 | 补充的退出条件 |
|---|---|
| C | 复位不可复现按"确定性 → RNG 与帧号 → 历史有效位 → 浮点原子"二分；A→B→A 哈希回归。它是 F 的 0 帧门禁前置 |
| D | 6 类 WebGPU 微基准实测屋顶替代纸面峰值；SSSR 下限取带宽、延迟、发散三者最大；PIX 与 label 计数器对账，计时禁用 `emit_hlsl_debug_symbols`；关闭态 dummy 绑定与惰性分配、释放 |
| E | sebh 大气路径追踪对照作 W-T0；W1：GI 注入乘云 BSM、GI 与屏幕探针 miss 读带云 IBL、云天空 AO；引擎侧易漏因素调研确认的材质缺陷 |
| F | 0 帧口径：事件帧有符号误差、缺失与多出、响应率、最差窗口、残余积分，T90 只作诊断；一帧延迟用相对参考时域差加互相关；4 条预注册序列（急甩、环绕、平移、综合）；速度对 Cycles Vector 的 EPE |
| H | SSSR 先测平均迭代数，再做分类与 indirect；镜面 specular AA |
| I | Cycles 体积：HG-Draine 用 Mix Shader 复现、断言 null scattering、volume bounces ≥64 并以 128 检验、云 VDB 信标负控、Mitsuba 3 第二真值；湿润按 Lagarde 的 IOR 关系；降水用 Garg & Nayar 统计；屏幕光束与 Froxel 互斥 |
| D/J | 可接受损失 v1：判定层为 E−U，单侧非劣效，PASS 须跑满预注册样本，噪声地板取 Cycles 双种子与 T2 冷启动重复的 Q95，局部终点同时不劣；双设备前沿。只在动摊销开关时需要 |

**已定（2026-12-12）。** 可接受损失 v1 按上表执行；早停只允许为劣效（只会让结论更保守），不允许为获胜早停，组序贯与单向 SPRT 不采用，维持 §2.4 "禁止看到有利结果提前结束并判胜"（测试占比估计 25–35%，未实测）。Q-SR1、Q-W1–Q-W5 与第 9 条线的 8 项按[调研 §11](../research/2026-12-12-cycles-parity-gap-closure.md)执行。R0-3 阈值待双种子地板与人工翻转测试标定后再进门禁，在此之前只报告。

## 3. 基线修复与原路线承接

### B · 让每个光源可达并可计量

**先地址，后概率，最后重用。** 先以首帧、无历史、固定光源排列核对精确 tile 和逐像素候选 ID。65 盏有限灯，首个非空 cluster 只含第 52 项。核对 `LocalLightWorkGenerator.ts:511`、`local_light_work.ts:435` 与 `opaque_deferred_lighting.ts:1770,2206`。检查空 global、非空 global、跨切片、完整回退、重复 tuple 与最后一个切片。源列表整体置换后同一光集合应保持一致。该步骤能解释候选错读，无法解释候选正确后的权重偏差。

再以 65 个实际候选强制进入 overflow 采样域。唯一有贡献的灯在宽 2 和宽 3 的层之间交换，解析枚举所有层内选择，核对 C4 期望。单独验证极端 `p̂`、截断、全零、光源删除复用、跨帧预曝光、高光候选与漫射重合。加入时域和空间后以独立参考验证偏差及相关性。GI 侧检查 31/32/33 灯同页、63/64/65 全局及 1024 边界，记录被挤掉的贡献与补偿。用同一形状、单位和可见性定义核对雾、透明及主表面。

依据 `engine/tests/unit/restir-di-abi.test.mjs`、`engine/tests/oracle/restir-di-parity-gpu.mjs`、`engine/tests/oracle/gi-g3b-local-lights-gpu.mjs` 补上述反例。退出要求候选与解析枚举一致、无丢失或重复贡献、分项正确、动态响应和 P1/P2 成本均入账。若仅更正地址仍有偏差，保留该证据并转概率层；不能从一个像素亮度推导整套替代方案。

**B 闭合记录（2026-12-12）。**

- **B1 地址不变量与跨消费者接收集合统一。** 在 `GpuLocalLightWorkAbi.ts` 提取共享 WGSL 基址与切片 helper（`local_light_work_global_tuple_base`、`local_light_work_cluster_tuple_base`、`local_light_work_z_slice`），修复 `opaque_deferred_lighting.ts` Mode B tile-gather 漏加 `local_data.indices_offset` 误读 `[0..global_count)` 的越界错位，并将 `wg_slice_mask` 改为精确 24-bit 跨切片并集 + tuple 去重；修复 `OpaqueDeferredLightingPass.ts` 在 `!canUseModeB && admitted > 16` 时清零 `localLightCount` 的断流缺陷（回退至完整 `mode = 1` 集群直算）；将 `native_transparency.ts` 前 16 截断升级为 `S = min(k_pix, 16)` 无偏分层采样并接入 `abi_ok` 守卫，同步对齐 `volumetric_fog.ts`（`abi_ok`、`l_radius + l_cutoff` 有效半径与聚光锥角裁剪）。`local-light-work-gpu.mjs`（补齐 `count = 65` 与空帧 Reverse-Z `depthClearValue = 0`）实机全绿。
- **B2 `C4` 分层概率、双瓣目标、复用消融与 RGB 分瓣写者。** `restir_di.ts` 与 Mode A 溢出域统一实现 `S = min(K, 32)` 半开区间分层 `[floor(sK/S), floor((s+1)K/S))`、拒绝采样 `(0u - n_s) % n_s`、无偏 `W = sum(n_s * phat) / phat_sel`（移除 `K * 2.5` 有偏截断）；Pass 2A-1 在 0 额外 G-Buffer 读取下改用 `diffuse + view-reflection GGX` 双瓣 `phat`；Mode A/B 镜面残差升级为控制变量 `det(Y) + W * (1 - det(Y))`（消除 Top-2/3 之外 100% 镜面丢失）；补齐 `GPUDatabase` 页表/位图 `restir_light_tuple_is_live` 存活校验、`lightingLightRevision` 暗室唤醒与删灯拒绝、与阴影结果无关的历史 `M` 更新（消除阴影边界 `+15%..+200%` 增亮偏置）及 GPU 侧 `[Pcur, Pprev]` 预曝光尺度比。Capture 武装时扩展 15-word（`60 B/px`）写入真实 RGB `term_local_diff`、`term_local_spec`、`term_ambient_fill`，`term-attribution.mjs` 闭合 B 名下 3 项 `PENDING`（剩余 6 项归 E/H/I），`EcpAuditReadback.ts` 改为 `<= 16 MiB` 条带流式读回。`restir-di-parity-gpu.mjs`（含 65 灯第 52 项 `offset = 130` 宽 2/宽 3 互换误差 `0.034%` 与 8 镜面灯残差 `0.004%`）、`terms-check.mjs`（3 机位 `badPixels = 0` + 4 项负控含等亮度色交换 `swapLocalIsoLuma` 全触发）与 `wgsl-identity.mjs`（未武装 143 模块 / 98 纹理 / 531 缓冲 0 额外开销）全部通过。
- **B3 `GiLightGrid` 全量可达与两层无偏 RIS。** `GiLightGrid.ts`、`GiRenderer.ts` 与 `gi_surface_cache.ts` 取消 `1024` 灯硬截断（动态扩容 + fence 安全回收），粗页相交改为 `range + radius`，保留每页 Top-32 / 全局 Top-64 加速层并将溢出灯写入 `pageTailMeta + tailPool`，在着色器执行 `3` Top-K + `1` Tail 两层无偏 RIS，同时记录 `displacedImportance` / `compensatedImportance` 审计指标。单测 `gi-g3-light-grid.test.mjs`（31/32/33 同页、63/64/65 全局、1050 扩容）与实机 `gi-g3b-local-lights-gpu.mjs`（含 33 灯外挡板遮挡 Top-32 仅第 33 盏尾池灯照亮房间）全绿。
- **R0b 基线同条件复验（`renderScale: 1.0`，`seed 0`，`compare-20261212-190437` vs `compare-20261212-142243`）。** `hall` FLIP `0.1968 -> 0.1892`（`< 0.1` `19.24% -> 22.64%`，最差 64 px ROI `0.7163 -> 0.7035`，HDR-FLIP `0.4043 -> 0.3935`，PU21 `27.887 -> 27.959 dB`，线性亮度比 `0.813 -> 0.840`，EV `-2..+1` 负偏收敛 `5–9 pp`，JOD `6.891 -> 6.876` 处双种子噪点顶内）；`floor` JOD `7.060 -> 7.068`、FLIP `0.2006 -> 0.1966`（`< 0.1` `14.10% -> 15.41%`，最差 ROI `0.5947 -> 0.5828`，HDR-FLIP `0.3675 -> 0.3622`，PU21 `29.151 -> 29.202 dB`，EV `-3` 偏差 `-0.0334 -> -0.0016`）。暗部 EV `-6..-4` 漏光（归 C/F 近场遮蔽与缓存厚度）及 `floor` 360 帧尾窗漂移 `1.0453`（归 C）按职责移交后续卡。

### C · 修复缓存可达性、失效与容量恢复

| 顺序 | 最小反例 | 必须保持的结果与消费者 |
|---|---|---|
| 哈希 | 三个同 primary 不同校验的 key，删除中间、再查末项，再并发插入同 key。另造不同坐标同 checksum | 后项可达，每份身份至多一条 live 记录，未初始化记录不可读。检查漫射、镜面、邻域和跨 LOD 所有 lookup |
| 脏集合 | 同一 serial 48 个几何盒加 48 个灯光盒，随后 64+64；只走局部失效分支。旧/新 AABB 分离 | 原集合覆盖率 100%，各类事件有效，未更新项有债务和首帧状态。核对 `GiRenderer.ts:619` 与 `GiDynamicClassifier.ts:125` |
| 快照与恢复 | 同 owner 让 65,535→65,536→65,537→较小域，插入取消、过期目录和新旧产品同长度换序 | 明确当代超限、恢复当代 ready，累计计数保留。缺绑定容量的设备应在创建前报告；迟到结果不替换新代 |
| 查询栈 | 65,536 个重叠 AABB，左右子树同时相交。另测共边、零方向分量、镜像变换和多层 MASK | 访问深度有界，17 项反例无越界，耗尽归为未解析；CPU 最近命中与 GPU 属性、朝向和距离一致 |
| 表示覆盖 | 有效 MASK 烘焙、无 mip、257 个候选中最小者唯一遮挡、遍历触顶、滚动/脏页同槽 | 区分缺表示、确定空、代理与真实命中。`GiWorldSdf.ts:627` 的 reset 数组与 compose 队列分别去重，环槽身份无遗漏 |
| 材质 | 分别制造 127/128/129 条真正不同 route，含 VT 和 coverage；引入未支持 graph input | 所有有效 hit 有材质或明确的未解析原因，超容量不得写成黑色 VOID。回收后零残留，重试不串代 |

按需复用 `engine/tests/unit/gi-surface-cache-key.test.mjs`、`gi-g3-dynamic-invalidation.test.mjs`、`gi-scene-lease-recovery.test.mjs`、`gi-world-sdf-scroll.test.mjs` 及 `engine/tests/oracle/gi-g3c-instance-scale-gpu.mjs`。退出时同时给物理可见性和缓存统计。命中率上升本身不能证明能量正确。

### D · 先立资源账，再扩大工作集

先在现有 owner 上记录物理分配、最后使用、替换和退休时间线。按固定资源、峰值瞬态、预取、驻留页、在途上传和可回收块去重。选已有压力最大的 VG/VT/PSO 发布事务试接准入，验证拒绝、原子回滚、迟到回调和 fence。随后整合 VSM、GI、SSSR、环境、重建和 FrameGraph。保留各 owner 各自的驱逐知识，由设备仲裁器决定本轮增量与并发代数。以最低正确工作集不足时的显式拒绝验证不会静默减质。

M8 复核包括 locator 与 Range 两级并发、Worker 信用、静止尾盘、页面 hash、VT 缺页保持、冷热 PSO 与按需同步编译。`RendererCore.ts:5328` 的 `activeCasterCount` 取域内槽数，`vsm_foliage_wpo.ts:21` 的预算下限为 8。200 万实例时 `8×2,000,000=16,000,000`，说明 262,144 只是代理控制量。用实际 page-caster 候选数、SAT、三角与最老债务验证改动。相同页数配稀疏和密集投射体，分别计静态、WPO、低分辨率保底与 VSM 恢复。对比正常连续提交与强制逐帧等待，隔离回压来源。

退出要求每个峰值可归属且同物理对象仅计一次，关闭后按最后 fence 清零，首个可见帧、首个完整材质帧、`view-settled`、光照稳定和全链收敛分列。使用 `engine/tests/unit/m8-roofline-tail.test.mjs`、`engine/tests/contract/virtual-texture-residency.test.mjs`、`validation/labs/pso-compile-attribution/` 和 `pg-l0-runtime`。已有回归测试只提供它所覆盖的合同证据。

### TSR-a · 超分测量与重建选型

**单树单卡串行次序：紧接 D 闭合后、E 开工前执行。** 完整架构、移植供体映射、绑定预算与四级真值合同见[架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建)。先做 C 与 D 是为了拿到可复现的 `T2` 二次到访复位、唯一物理资源账与四腿 ABBA `netWin` 标尺；放在 E/F/G 之前是为了先根治 `1.0×` 与 `0.67×` 共有的 `Q12` 凹映射暗化（`-4.3%`）、`R10` 同实例自遮挡失明，并冻结 `-1.58` MIP 偏置下的真实纹理页压力。主线采用 **3-Pass 有状态 `Native TSR v2`**，优先从仓内 MIT `render/passes/fsr3/` 与 MIT `@pmndrs/upscaler` 移植成熟机制，仓内 14-Pass `Fsr3UpscalerRuntime` 同场作 `T-SR2` 对照；无 Tensor Core 的重型 UNet/MLP、雾后 `RT0` 反照率解调与动态分辨率已按架构推导排除。

| 步骤 | 内容与优先移植落点 | 层级与状态 | 退出证据与直接开工命令 |
|---|---|---|---|
| a0 标尺挂点与微修 | `TemporalJitterController.ts:53` `Math.trunc → Math.ceil`（`0.67×` 为 `18` 相）；`CaptureTaps.ts` + `NativeTaaRuntime.ts` + `EcpAuditReadback.ts` 新增 `taa.output / post_taa_hdr` 图内拷贝通道；`NativeScopeCatalog.ts` 注册 Scope `375` `Temporal/NativeTSR block shading`，`roofline-model.mjs` 修正单历史 `rgba16f` 写下界并建模 3-Pass；`video-parity.mjs` 默认 `t2Samples = 32` 并支持 `--domain taa-output` | **L0 代码与单测已就绪**；待实机跑 1 次 L1 | `native-temporal-math`、`diagnostics-roofline`、`diagnostics-temporal` 已绿；实机跑 `node tools/diagnostics/wgsl-identity.mjs` 验证未武装时 0 Pass / 0 B 且 WGSL 哈希不变 |
| a1 `T-SR0` 矩阵升级 | `engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs` + `lib/tsr-slanted-edge-metrics.mjs` + `tools/gpu-oracle/registry.mjs`：接入生产 `NativeTaaRuntime`（`Rec.2020` 工作色域 + `pack_temporal_seed` + `NativeTemporalSeedView`）与 `1.0 / 0.77 / 0.67 / 0.58 → 1080p` 缩放域，直读 `"FSR3/current color"` 未锐化层同口径对照 14-Pass `Fsr3UpscalerRuntime`；新增 **`family 6`（同 `owner == 1u` 前景柱横移遮挡、`0.35 px/frame` 慢移蠕动、`0.5/1.0/1.5 px` 亚像素细线、ISO 12233 斜刃 `MTF50` 与 `Overshoot <= 3%`）** | **L0 代码与 4 负控单测已就绪**；已登记 `final-pixel-tsr-baseline-matrix` 与 `final-pixel-tsr-v2-parity-matrix` | `tsr-v2-multiscale-oracle.test.mjs` 已绿；实机跑 `node tools/gpu-oracle.mjs final-pixel-tsr-baseline-matrix --json` 验证 14-Pass FSR3 臂与去历史、1 帧延迟、过冲 `>3%`、同实例遮挡漏检四项 GPU 负控独立触发 |
| a2 现役基线取证 | 直接消费 `final-pixel-tsr-baseline-matrix --json` 输出的 7 族 × 8 ROI 三臂读数（加上 `video-parity.mjs --render-scale 0.67 --domain taa-output`），固化现役 2-Pass `NativeTaaRuntime` 相对 14-Pass FSR3 的 `R1–R3` 细线丢失、`R10` 同实例尾迹、`R11` 慢移 `MTF50`、`R12` `0.9990` 高光截顶与 `Q12` 有符号能量暗化基线 | L1（单卡一键取证） | `.local/validation/` 原始基线 JSON 收据落盘，闭合 `TSR-a1` 单一意图提交 |
| a3 逐机制移植与 ABBA | 按单变量依次移植并以 `node tools/gpu-oracle.mjs final-pixel-tsr-v2-parity-matrix` 死卡 `G-SR0`：① **`R10` 物理深度去遮挡**（启用 `RenderTargets.setDepthHistoryEnabled` 绑 `depthPrevious` + 消费 `FinalPixelAbi.expected_depth` + 移植 `Fsr3PrepareReactivityPass.ts:60-98` 视角自适应 4-tap 分离度，`1.0×` 共用）；② **Pass 1 内联振荡与薄脊线**（移植 `Fsr3LumaInstabilityPass.ts:43-108` 动态分辨率修正版 + `Fsr3PrepareReactivityPass.ts:127-163` `thin_feature_confidence` 直写 `tsr_meta.a`）；③ **Pass 2（Scope `375`）8 帧环形块阴影变化**（移植 `@pmndrs/upscaler` `rgba32uint` 8 帧 `f16` 块记忆 `322×181` 直读 `next_luma_history.r`，阴影变化与几何锁解耦）；④ **Pass 3 通道隔离收敛历史、膝点线性混合与 `R12` 满幅解封**（`histories.color.a` `f16` 专存连续 `lock`，独立 `1920×1080 r8unorm` `convergenceHistory` 存 `M_t/16` 防硬件双线性串扰；移植 `Fsr3AccumulateShader.ts:224-256` YCoCg 方差椭球逃逸、中心 `2×2` Catmull-Rom 钳制、膝点分段线性混合消除 `Q12`，将 `0.9990` 恢复至 `65503/65504` 消除 `R12`，删 `static_lock / box9 / rgb9_max / 0.48 floor`）；⑤ **收敛门控 `-1.58` MIP 偏置**（`FrameProgramLowering.ts:351, 1536`） | 每项一次 L1 + 四腿 ABBA | `final-pixel-tsr-v2-parity-matrix`（`0.67× & 0.58×` `strictCandidateGate: true`）零失败通过；`shader-isa-audit.mjs` 确认 Turing `0 B` 寄存器溢出，`bypass` 关闭态最后 fence 后 `0 Pass / 0 B` |
| a4 `T-SR1` 视频复验与定型 | 在 `pg-seed-gi-lab` 柱后去遮挡/慢移及高频贴图场景（Sponza / Bistro `0.35 px/frame` 横移）跑 `video-parity.mjs`（`taa.output` 与显示双域对 `1.0×` 32-spp `T2`），执行生产一次切换、删旧死分支并冻结内部分辨率链（SSSR 速率、GI 探针网格、VT 负偏置页需求） | L2 | `ColorVideoVDP videoJod >= 9.40`、`temporalPenaltyJod <= 0.25`、清晰度中位数 `>= 0.90`（`Overshoot <= 3%`），GTX 1650 Ti 3-Pass P50 `<= 1.75 ms`、`η >= 32%` |

**门禁 `G-SR0` 与提交切分。** 候选在细线保持、静止/运动斜刃 `MTF50`（过冲 `<= 3%`）、运动补偿闪烁（`shimmerLog2Rms / signFlipRate`）、拖尾长度、同实例去遮挡恢复帧数上逐项不劣于 `1.0×` 原生 TAA 与 14-Pass FSR3 臂，且静态/动态有符号能量偏差 `<= 0.5%`。分两次单一意图提交：`TSR-a1`（本补丁已交付完整 `a0–a1` 代码与单测，未武装时生产 WGSL 逐字节不变；单卡实机跑完 `wgsl-identity` + `final-pixel-tsr-baseline-matrix` 落盘 `a2` 收据即可提交），`TSR-a2`（`a3–a4` 3-Pass 生产切换、通过 `final-pixel-tsr-v2-parity-matrix` 与 `T-SR1`、删除旧 `static_lock/rgb9_max/0.9990` 路径并更新 `docs/porting/renderer.md` 与主链性能账本）。

### E · 统一输入，再归因亮度与分层

**在 `TSR-a` 闭合重建侧 `Q12` 暗化后，全程以 `renderScale: 1.0` 执行物理对标。** 按材料本征参数 → 主次命中一致性 → 环境入射 → 方向积分推进。先用不依赖屏幕追踪的材质与灯光夹具覆盖 IOR、roughness、coat、薄壁、金属和 wetness。对每次只改变一个变量的光照序列，保留基准材质、几何和光路身份。对动态大气分别改变 optical profile 和云 BSM，固定其余入射项。每一项同时记录相对 T1 误差和新增成本。

| 问题 | 能说明什么 | 单变量证伪与决策 |
|---|---|---|
| Q12 雾前与环境余项复核 | `TSR-a` 已消除重建器凹映射暗化；核查 `taa.input` 之前是否仍有系统负偏 | 同帧比对雾前表面、环境合成后 `taa.input` 与 `taa.output`；若 `taa.input` 相对 T1 仍偏暗，直接在环境入射、单位标定、遮蔽或前序写者闭合 |
| H31 噪声依赖 | 有效方向选择、soft knee、最大 tap 和历史能分别改变均值 | 回放同均值不同分布，记录 `PrevLitHistory` 与 `gi_screen_probe.ts` 每级有符号损失与方向有效率。每次只绕过一个裁剪，先复算当前 8→20 窗和每步有效 ray 数 |
| 中粗糙反射 | 方向分辨率、VNDF 支持域、清漆优先与时域选择混合 | 以全域参考、旋转窄亮条、相同反照率不同粗糙度、coat/base 异法线分开验证。固定相机移动被反射物，另外单独移动相机 |
| 天气材质 | 屏内与世界命中看到不同本征参数 | 固定世界位置与湿润/积雪，交换太阳方向与观察方向。本征 albedo 不得随视角漂移。以相同湿膜和吸收定义对照 T1 |

M4 沿用原有 `t1-specular` 和 `t1-specular-floor` 两位姿、主厅与六机位分项。新工具校准后重判涉及修订通道的证据。主厅下限若仍待定，保留待定状态。构建或 shader 指纹变化时按 §2.4 使受影响采集样本失效。

### F · M3b 六类问题与 V3 前置

| 原问题 | 验证设计与替代路线 | 退出需观察的结果 |
|---|---|---|
| 动态灯引发 GI 方块 | 固定相机单灯开关，再走轨道。分别记录 `E_loc`、`E_ind`、cell 年龄、当帧脏页和更新集合 | 不因未抽中而写成有效零；开关同帧有正确方向的光照变化，静止区无额外闪烁 |
| 点光连续运动漏页 | 固定 receiver 轨迹扫过页边与四角，比较实际滤核覆盖、请求页、映射代、粗细回退 | 无未声明缺页当亮，球底本影保持，首次暴露帧独立判断 |
| 跨 cube 面与跨页近距偏移 | 以偏移后世界位置重新核对面、投影、页和过滤足迹，扫过面交界 | 相同世界点两侧分别与解析遮挡对齐，无折线断层 |
| 低模终结线 | 固定几何先比较几何法线、着色法线、背侧与可见性。加密仅作独立对照 | 原几何上的能量与边界正确，记录几何离散造成的剩余项 |
| 动态大物与薄几何 | 近场实例 mip0 OBB、现役 World SDF、簇级精确求交按同一帧姿态与 T0 比较 | 天窗、蓝盒、门框、细腿、低于 10 cm 薄件的屏内外遮挡可追溯。缺 mip0 和刚体切换有完整处理 |
| 暗柱与亮庭院白边 | 高对比深度阶跃（TSR-a 已闭合同实例深度去遮挡 `R10`），逐像素保存半分辨率 GI/SSSR 来源、深度、法线、身份和双边权重 | 单列 1–2 px 前景/背景带，禁止只看腐蚀后内区。既测半分辨率上采样漏色也测细节损伤 |

最后组合 `shutterAuto + movingBox + alcoveLightOrbit`，复核无预热运动、静态和快速切镜。按原 V3 的 gi-lab 缺陷台账、S3–S5、六机位、动态组合与性能同账做一次集中验收，保留用户目视环节。A–F 的内部检查均不能代替 V3。暂停的几何专项仅复用反例，跨模块扩展按根规则确认。

## 4. 高风险路线的最小证伪实验

每行设计为具备依赖后约 1–2 个工程日内可给出第一项否决证据的独立实验，完整生产迁移另计。先固定单变量和最小输入，能在 L0 判错时停止向 GPU 升级。表中零错址、零越界、集合相等和守恒属于正确性要求。新性能阈值只作候选选型依据，未经确认不写入正式验收参数。

| 实验与依赖 | 最小对照、直接测量 | 淘汰条件与后续 |
|---|---|---|
| 查询栈与调度，C | 同一批射线和场景，先保持二叉节点，仅改变组宽和必要的栈布局。分别测 512、2048 和大批量，统计实际 ray、节点、三角、LDS、spill | WG64 原栈需 24 KiB，能力不足则跳过该变体。任何未解析变 miss、越界或实际 spill 淘汰；小批和大批各自决策 |
| 三角后端，C/D | 复用同一 V5 cut，比较二叉、已有 BVH4、量化 BVH8。先用薄板与共边，再用 200 株有 MASK 的复用实例。只变节点布局 | T0 确定判例出现漏命中、错误材质或不保守量化即停。通过后按六类射线测整链盈亏，保留获胜域 |
| 查询域，C/D | 大量离屏实例加单个镜中可见物。依次增大总实例域，保持实际需求域相同，交换双 View 顺序 | 查询快照仍线性复制全域、屏外投射体丢失或旧代迟到覆盖新代即退回分片设计 |
| 命中材质，C/E | 固定有效 hit 数，扫真实 route 数与 VT bank 数；计数扫描散射对照现有每路预留 | 分配仍为 `R×C`、出现未申明路由丢弃、未完成绑定、冷热成本转移到更大长尾即停 |
| 主可见性，C/E | 混合 2B++ 对照薄产品、全 Compute。先用共面 MASK、近裁剪、uniform/mixed tile、非线性 UV。再以 Bistro 实验实际消费者 | 任一 winner、导数、取样页、材质响应或速度不一致先查根因。最终联合测量必须净胜，否则保留混合路线 |
| 植被，C/E | 一株多角度再到小林段。独立切换几何 LOD、alpha mip、风场姿态、impostor 和冠层表示。测方向覆盖、透射、阴影、频谱 | 可见跳变、正背光无法同时闭合、同一叶片重复消光即否决该表示；仅改误差阈值不作为修复证据 |
| 镜面，A/E | `r=0.04/0.15/0.35/0.6`、异法线清漆、球面与平面、静态镜前移动物体。分别测 VNDF、lobe PDF、来源转换与虚像 MV | 整体亮度改善但瓣宽、峰值、反射运动或屏外结构退化即停。回到条件分布或命中几何排查 |
| 阴影与多灯，B/F | 固定接收区域，扫 8/9/16/17/64/65/128 和更大光集。分别改变是否投影、半影、可见列表与隐藏强光，测事件首帧 | 强光入选概率为零、不同接收点错误共享阴影、缺页当空或区域偏差不收敛即停。确定性/VSM 作对照 |
| 缓存与级联，C/E | 封闭漫反射盒、拐角发光体、交错薄墙。固定同一命中流，对比哈希、分跳更新与稀疏级联 | 能量与可用方向相关、稳态随噪声漂移、屏外反弹视角依赖或显存超准入则缩小适用域 |
| 介质与透明，A/E | 固定均匀雾的两段解析结果，再用同一异质网格、移动云影、室内局部灯、玻璃板/球与 TIR | 平移相机改变固定世界光段、段乘积不闭合、实体出口错误或覆盖层重复即停。优先修路径定义 |
| 时域与超分，TSR-a | 解析细线（0.5/1/1.5 px）、西门子星、同实例前景柱横移去遮挡（`R10`）、`0.35 px/frame` 慢移斜刃（`MTF50 + Overshoot`）与阶跃；内部 1.0/0.77/0.67/0.58，生产抖动相数；原生 TAA、3-Pass Native TSR v2、仓内 14-Pass FSR 3.1 三臂同场，`taa.output` 与显示双域同口径 | 任一 `G-SR0` 指标劣于原生 TAA 或 FSR3 臂、能量偏差 `>0.5%`、斜刃过冲 `>3%` 或 Turing 出现寄存器溢出即否决该机制。靠模糊降闪或靠 RCAS 拉白边伪装清晰均无选型资格 |
| 资源与执行，A/D | 零请求、半命中、全命中，冷热 PSO、VG 发布撞上 VSM、VT 父页保活、关闭再开、损失设备和迟到 promise | 重复计账、物理峰值未回收、锁死、丢需求或 P99/Max 成本转移即停。保留最后可复现构建与失败输入 |

**六类射线单独记账。** 短程 opaque any-hit、短程 MASK any-hit、相干镜面 closest-hit、中粗糙镜面、非相干漫射、动态 TLAS 更新后的混合查询。逐类记录请求数、真正进入后端的条数、命中/逃逸/未解析、步数分布、补查、排序、属性、光照和重建。TLAS 构建单列。对某类有 N 条后端请求，若基线可替代时间为 `Tbase`，候选固定成本及其他增量为 `Tother`，所需 `R>N/(Tbase−Tother)`。分母非正可直接否决该优化路径。画质新增项单独核算 ADD 与物理下界，不以降质凑吞吐。

## 5. V3 后的生产切换

### G · 可见性、材质产品与植被

先解决 HW index 切片截断、共面 winner 和 primitive 可恢复性，再测 2B++ 稀疏扩展。按 `Visibility → NativeSurface → AO/GI/SSSR/Direct/Temporal/VT` 的完整写域验收。全 Compute 竞争者必须承担相同图依赖。记录 0/50/100% 稀疏命中、连续多材质、边缘混合、热启动与 PSO 冷编译窗口。若两条路径质量等价且薄产品净胜，按单次 ownership 切换，删被替代 MRT 和旧绑定。收益不足时保留现役产品与已修复的身份约束。

植被由 Cooker、远景几何、MASK、主视图、阴影、GI、反射和运动向量共同交付。原 G2 的投影与 UV 退化用例作为反例。由单叶到单株到林段再到代表性密林，逐层要求可解释。200 万实例只在能力与物理工作集已准入后进入规模资格，缩小输入不能代表该规模已完成。

### H · 统一查询与间接光

把 M7 的验证提前，生产采用顺序仍以 M4、M5 的相关输出准备好为前提。先接入高价值、易对照的薄件与屏外镜面，再按实测盈亏扩展到局部阴影和漫射。每次切换涵盖请求、命中、属性、缺失、材质、消费者、诊断和退休。M5 共用追踪输入、调度和身份，保留不同瓣的 PDF、历史和失败原因。GI 开启时独立 AO 的退出由同条件近场真值与整帧净胜决定。M7 原有的极光滑条件作为首个对照输入，真实准入依据投影足迹、几何误差和队列覆盖证据。

局部光分别对照少光确定性、纠正后的 ReSTIR、重要光 VSM 加补充查询、固定样本随机可见性。纳入构建和光网格更新、缺页代价、解调与历史延迟。优先淘汰零支持、无完整身份或单位不闭合的候选。保留合法光路和静态低税，不为强行统一调度增加不活跃场景开销。

### I · 介质、透明与最终重建

先完成环境与介质段接口、光源和云影一致性，再接 OIT、Separate Translucency、实体折射和世界天气场。为 M6 补齐真实 Blender 体积输入、颜色消光、坐标与密度采样自对照，验证相同网格和介质单位。单层、嵌套、屏外和遮挡恢复分别计账。复查屏幕光束与 Froxel 重叠贡献。云形或水洼位置变化与光传输误差独立评价。

**TSR-b（最终重建闭环）。** 在 `TSR-a` 已投产的 3-Pass `Native TSR v2` 基座上，接齐最后两项跨模块生产信号并执行终局双轨放行：① 接入 H/M7 产出的镜面虚像运动候选、反射主导度（闭合 `R9`）及由 SSSR 降噪方差推导的光泽反应度（替换固定高反应度地板，闭合 `R4`）；② 接入 I/M6 的透明响应，评测 `Separate Translucency`（`NativeTransparency.ts:726`）在 `<1.0×` 下入历史或轻量独立时域稳定的盈亏（闭合 `R5`），并在 `taa.output` 与最终显示双域联合复核 `-1.58` MIP 偏置与单次色调域 RCAS；③ 将 `RendererConfig.ts:65-72` `"balanced"` 预设的几何 LOD（`sseThreshold / motionSseScale / peripherySseBoost`）与 `renderScale` 解耦；④ 扩展 `dynamic-t1.mjs` 导出连续 60 FPS 样条相机轨迹至 Blender Cycles（强制瞬时快门 `use_motion_blur = False`，固定采样序列并配合高 spp / `--no-caustics` 分解确保参考双跑自噪声 `videoJod >= 9.7`），与 `video-parity.mjs` 联合输出 `live/T2`、`T2/Cycles`、`live/Cycles`；⑤ 在两档设备执行采用门 `G-SR1`（`E(0.67)−U` 相对 `E(1.0)−U` 单侧非劣效：`ΔvideoJod <= 0.15 JOD`、整帧 GPU 时间净省 `>= 30%`，去遮挡带单列），据此拍板默认 `renderScale`（`0.67×` 或回退 `0.77×`）。单个场景的锐化或去噪结果不能决定默认 `renderScale`；若仅去遮挡带越界，携原始收据按根规则交用户裁决。完整合同见[架构 V2 §7.5](eengine-endgame-architecture-v2.md#75-四级时域真值与-roofline-双轨判定合同)。

## 6. 半年资源安排与取舍

| 参考窗口 | 单树单卡串行关键路径 | 不占 GPU 时可提前准备的 CPU/静态工作 | 延误时优先保留 |
|---|---|---|---|
| 第 1–4 周 | A1 → A2 → A3 → R0a → R0b → B（均已闭合） | C 的缓存/查询栈 CPU 反例、D 的分配事件字典 | 可信测量与无偏光源集合优先，不预设固定帧率承诺 |
| 第 4–8 周 | C（缓存与 T2 复位）→ D（物理资源账与 ABBA 标定）→ TSR-a（3-Pass 核心移植与 Q12 消暗） | `T-SR0` 解析刺激算式、斜刃 `MTF50` 纯 CPU 评分单测 | 优先保住 T2 可复现性、关闭态 0 B、3-Pass 零溢出与重建能量无偏 |
| 第 8–13 周 | E（1.0× BSDF、环境入射与 H31）→ F（M3b 动态近场六类问题）→ V3 中期集成 | 主可见性切片扫描、植被覆盖反例、透明与体积 T0 夹具 | 优先完成分项闭合与 M3b 六类动态判例；未净胜候选如实否决 |
| 第 13–20 周 | V3 合格后串行推进 G（主可见性与植被）→ H/M5 → I/M6 → H/M7（虚像运动 `R9`） | 连续相机轨迹导出脚本与 Cycles 瞬时快门序列缓存身份校验 | 缩小未获胜后端适用域，保留全部未达项与真实页表账本 |
| 第 20–26 周 | I/TSR-b（透明 `R5`、Cycles 60 FPS 视频与 `G-SR1`）→ J（双设备总验收与目视签认） | 复用同身份 T1/T2 参考与已通过的孤立收据 | 优先消除可见时域/光路失效；缺设备或参考未分辨时如实标待验证，绝不降低门槛 |

日历只表达投入顺序。单卡在参考窗口结束后仍无新的可判证据时，牵头者携原始证据按根规则提请限制适用域、换方案或延期，不降低目标。若 F 尚缺动态近场或 V3 证据，下游可以准备实验，生产 ownership 切换继续受前置约束。高投入候选优先缩减探索范围，按风险依次推迟神经重建、全量级联、全 Compute 直出、全光源软件追踪。任何已批准工作范围、正式验收参数或画质性能取舍的变化按根规则处理。

## 7. 证据、退出与回退

### 7.1 每个模块如何运行

1. L0 先记录源码位置、假设、适用输入、不能解释项、独立参考和否决条件。测量前核对计算代码、单位、样本集、干预变量和自检。每次运行前列具体文件、预计时长、产物字节、超时和磁盘余量。按[验证规则](../VALIDATION.md)点名测试，不使用全库选择。
2. L1 用最小单机位或隔离实验，单次只改变一个机制。可回退开关放验证侧。预计超过一分钟的任务后台运行，GPU 严格串行。连续两个假设被推翻时回到源码，保留否定证据。按根规则处理跨范围、硬目标冲突与三种方案仍不达标的情况。
3. L2 在整张模块卡闭合时集中执行一次，合并可共享的加载与参考，生产时序、真实绑定、首帧和生命周期须有实际消费者证据。L3 全量依用户明确指令。诊断产物默认只留汇总与回放身份，在 `.local/validation/` 或现有入口约定位置保存。
4. A/B 固定设备、后端、资产、轨迹、相机、光、姿态、seed、曝光、内外分辨率、热状态、采样窗口、效果和构建身份。串行 A1→B1→B2→A2，记录两侧漂移，遵守现有 ≤5% 上限。预先冻结独立重复单位、统计方法与精度要求。建议对成组差异做分块置信区间，B−A 上界仍小于零才声称优化净胜。相关帧不能当作独立实验。`evaluateAbba` 当前允许 +2% 退化的结果只有现行回归筛选意义。
5. 每次记录平台、脚本、源码、产物、输入、标尺和显示变换指纹。参考不变可复用 T1，几何/材质/灯光/相机/介质/导出器改变则重建对应参考。变动计时映射重算成本与性能结论，改速度通道重做使用速度的比较，保留未受影响的原始观测。缺帧、指标缺失、回退未生效、时间戳失效或证据身份冲突均标 INVALID。

### 7.2 J 的正式验收矩阵

| 维度 | 输入与必须交付的证据 | 无法判定时 |
|---|---|---|
| 物理与画质 | T0、T1、T2、T3，11+ 子项、五类 BSDF、额外透明与介质、全帧和 ROI、14 项现象卡。沿用设计首节硬目标和现有正式门禁 | 任一必要光路缺失、参考噪声未分辨、误差分母未冻结，保留待验证 |
| 动态 | 60 FPS 同世界逐帧对照，镜像物移动、运动灯、太阳/天气阶跃、急甩、WPO、流送、去遮挡、分辨率切换。首次响应、峰值误差、拖尾和最差片段逐事件列出 | 只有 T2 或 Cycles 关键帧时，完整物理视频仍待验证 |
| P1 | 两卡同域的 P50/P95、真实 Scope、union/span、实际工作量、冷/热字节、ALU/TEX、占用和 spill、整帧与增量 ABBA | 仅有理论峰值或 ISA 来自其他架构时保留缺证，不给实测效率结论 |
| P2 | 运动、VG 批量发布、VSM 失效、VT 缺页、PSO 首次使用、天气和复合事件。每个窗口记录原始样本数、事件次数、P95/P99/Max、主线程与 GPU 等待 | 样本不足、逐帧强制串行化、无关键事件或过滤掉失败帧时补测 |
| P3 | 首帧 GPU 完成、完整着色、请求/有效字节、解码、PSO 编译窗口、资产与光照分别收敛、冷/热启动 | 历史缓存条件不明或仅有 ready 时间时不能证明冷启动改善 |
| P4 | 关闭每个效果、共享消费者仍开/全部关闭、反复开关、resize、替换、中止、设备丢失。关闭当帧无专属新工作，最后 fence 后 0 Pass / 0 B、无残余增量 | owner 截断、共享归属不明、无物理迁移证据时分别保留关闭态或驻留缺证 |
| 最终目视 | 原生与超分、室内/室外、金属/清漆/玻璃、密林与天气，在两档准入工作集内复看失败点 | 用户实机确认单列，自动打分无法替代 |

先用 `pg-seed-gi-lab`、`pg-lighting-parity`、`pg-l3-sun-shadow-edge`、`pg-t3-white-furnace`、`pg-l0-runtime` 和已有 `sssr-kitchen`、`pine-forest`、PSO lab 构建最小判例。综合资格再扩至 Bistro、Sponza、代表性密林、室内外过渡和动态天气。新用例按[宿主协议](../specs/validation-case.md)接入，日常迭代保持单变量。

### 7.3 如何防止完成计划却没有达到画质目标

**从 A 开始积累同一份差距表。** 每个场景、机位或连续片段分别记录 `目标现象 / 必需物理项 / 关联 owner / T0、T1、T2、T3 资格 / 当前误差及不确定度 / 原始失败帧与 ROI / 最新复验 / P1–P4 / 目视`。A 产生首份可复算结果，后续每张生产卡都要说明移动了哪一项、代价是多少、关联消费者是否退化。J 从预先固定的矩阵逐条复核，禁止按成功采集的样本反向定义测试范围。

| 对照范围 | 必测内容与起点 | 产品决策 |
|---|---|---|
| 已知静态 | `pg-lighting-parity` 的 `hall`、`floor`、`shafts`、`corridor`、`atrium`、`glass` 各自对 Cycles。`glass` 的 alpha 参考和实体玻璃参考分列 | 每个机位逐项满足[账本 P5](../performance/README.md)。单个失败保留在台账，不跨机位平均 |
| 独立泛化 | 在选型前冻结额外的室内外过渡、强色溢、屏外反射、薄件密林和大规模流送轨迹；与调参用例分开 | 保留未参与调参的资产或视角。用过的失败点进入回归，另补独立样本。导出覆盖不足先补参考 |
| 动态序列 | 原生与目标超分各跑相机运动、静镜移动物、动态灯、遮挡切换、WPO、天气、流送以及组合事件 | live/Cycles 完整序列给 JOD，逐帧保留 FLIP 与最差事件。live/T2、T2/Cycles 归因按[设计的三方对照](eengine-endgame-architecture-v2.md)执行 |
| 局部和材质 | 按 11+ 路径与五类材质建立适用矩阵。补定向照明、无直射拐角、清漆、面积光半影、实体透射和固定密度场 | 每个适用格都要有独立参考、有效样本与真实消费。缺失格指定责任 owner。物理不可发生的组合预先说明，不能把意外零值改成不适用 |
| 最终交付 | 两档设备在共同工作集和各自极限准入集分别核验。显示自检、用户确认、运行完整性、物理画质和全生命周期性能一并交付 | 任一必需项未达、未测、无效或缺目视，整体保留未闭合状态。单侧性能收益不能冲抵另一侧画质损失 |

**14 项现象的覆盖方式。** `compare-metrics.py` 的 `PHENOMENA` 是现役键集。每个请求位姿都要有完整对应卡，逐键记录取景、证据和人工结论。不适用只接受预先说明的物理原因，整组须覆盖全部键。下表为首轮布置建议，开跑前核实目标确实可见。

| 必须观察的键 | 建议场景与局部检查 |
|---|---|
| `soft-shadow`、`contact-shadow`、`local-lights` | 窗格与球底、细腿、运动点光、矩形面光，检查半影宽度、贴地和跨页连续性 |
| `color-bleed`、`multi-bounce`、`sky-falloff`、`emissive-lighting` | 红绿墙、暗走廊、天井与灯牌，检查 RGB 色溢、拐角反弹、漏光与衰减 |
| `roughness-continuity`、`metal-reflection`、`clearcoat`、`specular-occlusion` | 粗糙度阶梯、镜球、异法线双瓣和反射缝隙，覆盖屏内、离屏及重新进入 |
| `transparency`、`texture-detail`、`artifacts` | 玻璃隔断、木纹法线与密林边缘，核对透射、细节、拖影、闪烁与拼接断层 |

**结果判定顺序。** 先检查身份和采集完整性，再检查独立参考资格，然后分别判物理、感知、动态和成本，最后附目视。必需项缺证时列出具体原因，保留其他已知失败。工具误差无法区分门槛两侧时继续提高测量精度。已测失败回到第一个偏离真值的生产者，记录修复与受影响的复验范围。三种方案仍无法满足同一问题时，携原始证据按根规则重新决策。验收参数的任何变更均需明确确认。

### 7.4 结果与迁移规则

每项结论记录 `假设 → 版本与输入 → 同域参考 → 正负控制 → 实际结果 → 未覆盖边界 → 下一决策`。阶段状态仅允许按证据区分待验证、无效、未达、候选否决、限制适用域和满足该模块退出条件。否决一个高成本候选可以完成该次选型；原始产品缺口继续保留。最终资格需物理与感知、硬件及生命周期和用户目视共同成立。

实验失败可回到冻结构建与单变量对照。生产切换时在一个模块内同步变更 producer、产品、全部直接消费者、编译与资源键、失效、关闭、退休和诊断，删除原路径的失效依赖。外部 ABI 如需变更，先明确版本迁移、既有资产可用性、发布原子性和失败恢复。交接时更新本文 §1 当前状态，在对应模块记录结论、缺口与证据位置，性能数字归[性能与画质账本](../performance/README.md)。
