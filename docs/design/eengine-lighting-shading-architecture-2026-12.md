---
id: design/eengine-lighting-shading-architecture-2026-12
state: current
status: 草案，待用户审阅与选型（2026-12-10）
verifies:
  files:
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/shaders/ambient_fill.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - tools/diagnostics/component-ledger.mjs
---

# 光照与着色体系：现状梳理、问题分级与重构选型

> 草案。本文只做梳理与选型，**批准前不改生产路径**。入口：[gi-lab 全量测试工作线](../workstreams/gi-lab-full-test.md)。
> 证据：[Cycles 对标基线报告](../reports/2026-12-10-cycles-parity-baseline/README.md)、工作线日志 2026-12-10 各条、分量对账 `.local/diagnostics/ledger-20261210-022920/`、逐 pass 计时 `.local/probe/timing.json`（lighting-parity，GTX 1650 Ti，1080p，GI `quality` 档，静止收敛 300 帧后 24 帧 P50）。
> 现行 GI 设计仍是 [GI 表面缓存设计](eengine-gi-surface-cache-2026-11.md)，本文不复制其内容，只引用它的结构与参数。

## 0. 结论先行

1. **框架层（帧图、材质编译、可见性、GPU 驱动）是清楚的；光照层的问题集中在三处**：GI 的多次反弹能量与收敛速度、反射的回退路径、以及把各项加起来的组合层没有统一合同。
2. **直接光基本对**（对 Cycles 0.89–1.18），**但局部光直接光太贵**：lighting-parity 只有 4 盏局部光，`ReSTIR DI spatial & shade` 一个 pass 就 8.6–10.9 ms，占整帧（26–29 ms）约 37%。这是当前最大的性能问题，比 GI（约 5 ms）还大。
3. **间接漫反射是最大的画质误差**：主厅 0.66–0.80，几乎全是「太阳照亮表面的多次反弹」不足；同时 GI 收敛极慢（2400 帧后仍漂移 9%）。两者很可能同源：世界表面缓存每帧只更新 2048 个 cell、每次只加一次反弹（§3.4）。
4. **建议顺序**：先做不改画面的基础（组合层 C0、局部光成本归因），再做 GI 表面缓存的收敛与能量，再做反射回退，最后透明光照体积。每一步都用分量对账 + parity 验收。具体选型见 §6，待你拍板的决策点见 §8。

## 1. 约束

| 约束 | 含义 |
| --- | --- |
| WebGPU，无硬件光追、无 64 位原子、无 bindless | 所有求交都是 compute 软件实现（屏幕 HiZ、SDF、精确三角形查询） |
| 开发机 GTX 1650 Ti 4 GB，1080p / 60 FPS 目标（16.7 ms） | 光照全链预算有限；`quality` 档以 RTX 2060S 为目标，1650 Ti 只承诺 `performance` |
| [AGENTS.md](../../AGENTS.md) 全局目标：逼近硬件极限的性能 + AAA 画质，同一本账 | 画质修复不能靠加 pass 换；性能优化不能牺牲对账 |
| [Native Shading 不变量](../architecture/native-shading.md) | 每个 opaque 像素一个 HDR 写者；Reflection / GI 必须声明与 IBL 的替换关系，不能重复叠加能量 |

## 2. 现状：一帧里光是怎么算出来的

帧图阶段（`FrameProgramStage`，与光照有关的部分，按执行顺序）：

```
visibility ──► vsm（太阳 VSM + 局部 VSM）──► local-light-work（簇化光源列表）
          ──► surface-gbuffer（NativeSurface 写 Split MRT RT0–RT3 + 自发光）
          ──► contact-ao（XeGTAO / ContactAO）
          ──► global-illumination（World SDF + 表面缓存 + 屏幕探针）
          ──► sssr（屏幕空间反射，含 Mirror SDF 回退）
          ──► surface（DeferredResolve：OpaqueDeferredLightingPass 合成所有光照）
          ──► transparency（按需 OIT）──► environment-resolve（天空 / 雾 / 云合成）
          ──► native-taa / FSR3 ──► separate-translucency（Post-TSR 透明）──► 后处理 ──► present
```

### 2.1 着色路径

| 路径 | 用于 | 实现 |
| --- | --- | --- |
| **不透明延迟（生产主路径）** | 所有受光不透明材质 | `NativeSurface/GBuffer` 按材质 Program 分桶写紧凑 Split MRT；`NativeSurface/DeferredResolve` → `OpaqueDeferredLightingPass` 统一计算光照 |
| 不透明非延迟 | unlit、bootstrap、表面诊断 | `native_surface.ts` 全率融合着色，自带一套 `native_environment` |
| 透明（Separate Translucency，默认） | alpha 混合 | Post-TSR 单趟前向，`native_transparency.ts`；2026-12-10 起读背后不透明表面的 GI 探针 |
| 透明（Layered OIT，按需） | `transparency_order = "oit"` | 四近层 + 加权尾 WBOIT；间接光仍是天空 IBL |
| 植被地被 / Impostor | 植被 | 各自的 shade pass |

### 2.2 直接光

| 项 | 实现 | 状态 |
| --- | --- | --- |
| 太阳 | 物理大气太阳；`Opaque deferred/sun shadow mask`（VSM 页采样，PCF / PCSS）；云影 | 对 Cycles 0.99–1.12；S1 阴影锯齿（VSM 粗级回退 / 深度内容）未修 |
| 局部光（点 / 聚 / 矩形） | `LocalLightWorkGenerator` 簇化 → ReSTIR DI（initial & temporal → spatial & shade → ReBLUR-lite 降噪；Mode A VRS 粗细两档、Mode B 64 光 reservoir）；矩形光 LTC；局部 VSM + Bend 屏幕接触阴影 | 对 Cycles 0.89–1.18；**成本 10.5–13.6 ms**（见 §3.1）；P1-8 局部光穿墙 |
| 折叠矩形光（ambient fill） | ≥ 16 m、≥ 400 m² 无阴影矩形光解析折叠进 `AmbientFillUniform`，在 Phase 3B 计算 | 在多个诊断模式里重复计入（§3.5） |
| 自发光 | G-Buffer 写 base radiance | 对 Cycles 0.81–0.94 |

### 2.3 间接漫反射（GI）

Lumen 式软件光追，参数见 [GI 设计](eengine-gi-surface-cache-2026-11.md) §3、§6.8–6.9：

- **World SDF**：两级环形稀疏 SDF（fine / coarse），由 cook 好的资产 SDF 合成，`r8unorm` 3D 图集，砖级 DDA + 砖内 sphere tracing。
- **世界表面辐亮度缓存**：哈希 cell，`s0 = 0.125 m`（quality），按距离 2^k 变粗；容量 2¹⁸；每 cell 存 albedo / 自发光 / 太阳可见度 / 间接辐照度。**稳态每帧只更新 `U_CELLS_STEADY = 2048` 个 cell**，每个 cell 每次最多 1 条太阳射线 + 1 条余弦反弹射线，按 `1/min(n+1, 32)` 累积；「每过一次更新多积累一次反弹」。
- **屏幕探针**：16 px 一个（1080p 120×68），每探针 8×8 八面体方向缓存；屏幕 HiZ 命中读上一帧光照，未命中走 SDF 查表面缓存；时域 + 25-tap 视差感知空间复用 → SH-L1；另有世界砖 SH 稳压层。
- **消费**：DeferredResolve Phase 2 对 GI 漫反射与天空 IBL 做 `mix`，权重来自 GI 有效性、天空可见度、34–40 m 远距淡出、室内判定等。
- 成本：`GI/screen probe setup` 3.3–4.3 ms + world cache 0.5 ms + hit resolve 0.2 ms + DeferredResolve 里的 `GI half-res resolve` 0.4 ms ≈ **4.4–5.4 ms**。

### 2.4 间接镜面（反射）

- SSSR（`SssrRuntime`）：半分辨率 / quarter-rate 档，Base / Coat 两层，HiZ 步进；未命中走 Mirror SDF → 表面缓存（0.25 m 格子）。
- GI 镜面：用探针 SH-L1 沿反射方向求值作为「局部镜面」，粗糙时与 GI 漫反射辐照度按 roughness² 混合。
- 天空 IBL：预滤波八面体图集，用 GI 天空可见度遮蔽。
- 合成：Phase 3 `radiance·(1−conf) + refl·route_w`。
- 成本：SSSR 1.2–2.9 ms。

### 2.5 AO、环境、时域

- XeGTAO / ContactAO 0.84 ms；物理天空 + 大气 LUT + IBL 图集；EnvironmentResolve 0.33 ms；Native TAA 1.2 ms（`renderScale < 1` 时 FSR3）。

### 2.6 整帧成本（lighting-parity，1080p，P50）

| 阶段 | hall | corridor | atrium |
| --- | ---: | ---: | ---: |
| **局部光直接光**（ReSTIR initial 1.5 + spatial & shade 8.6–10.9 + 降噪 1.0 + 簇化 0.3） | **13.8** | **13.9** | **12.4** |
| GI（屏幕探针 + 表面缓存 + resolve） | 5.0 | 4.4 | 5.4 |
| SSSR | 2.9 | 1.2 | 2.1 |
| DeferredResolve 其余（GI & 环境合成 1.4–1.6 + 太阳阴影 0.6） | 2.2 | 2.1 | 2.1 |
| AO + TAA + 环境 + present | 2.8 | 2.8 | 2.8 |
| 几何（遍历 + 光栅） | 1.7 | 1.5 | 1.6 |
| **整帧 GPU** | **28.8** | **26.8** | **26.4** |

只有 4 盏局部光、25 个盒子的场景跑到 27–29 ms，离 16.7 ms 预算差 10 ms 以上，局部光一项就超了。

## 3. 问题清单（附证据与分级）

分级：**A** = 明确 bug，局部修；**B** = 参数 / 预算不当，调或小改；**C** = 架构上限，需要重构选型。

### 3.1 局部光直接光成本（C，性能第一优先）

- 证据：§2.6，`ReSTIR DI spatial & shade` 8.6–10.9 ms，4 盏光。
- 可能原因（未归因）：spatial 阶段每像素多邻居复用 × 每个候选做 LTC 矩形 + 局部 VSM 比较 + 接触阴影；ReSTIR 设计目标是成百上千盏光，少量光时固定开销远大于直接循环。
- 需要先做：按「光数 / 阴影开关 / 矩形光开关 / 分辨率」二分归因（不改代码，用现有开关）。

### 3.2 间接漫反射能量不足（C）

- 证据：分量对账主厅四机位 0.66–0.80，误差 −7 至 −19%；Cycles 细分显示该项 28–55% 来自多次反弹、天空直接照射只占 1–4%；局部光驱动的 corridor / glass 反而 1.04–1.08。天花板只有 0.45–0.51。
- 推断（待验证）：太阳能量要经过「太阳照亮地面 → 地面 cell 的 `L_o` → 别的 cell 的反弹射线读到 → 再被屏幕探针读到」至少两级缓存才到天花板；每级都受 §3.3 的更新速率限制，且表面缓存的 `E_ind` 只靠每次 1 条未分层射线估计。
- 相关：gi-lab S3 漏光、S4 暗部发死、S5 红墙拖影都在 `gi/diffuse`。

### 3.3 GI 收敛极慢（B→C）

- 证据：corridor 480 → 2400 帧 GI 辐照度 +12%；atrium 2400 帧后仍漂移 9%；所有 160–480 帧取图的 parity 结果都低估了间接光。
- 推断：稳态每帧 2048 个 cell 更新，场景若有数万 cell，每个 cell 几十帧才更新一次；`N_MAX = 32` 的累积窗口 × 每次只多一次反弹 → 多次反弹要上千帧才稳定。
- 需要先做：读出活跃 cell 数与每 cell 样本数分布（已有统计 lab `world-stats.mjs`）。

### 3.4 反射回退质量（C）

- 证据：gi-lab S2 镜面马赛克（Mirror SDF → 表面缓存 0.25 m 格子，`r < 0.08` 无空间滤波，且 alpha = 1 覆盖 GI 探针混合）；P1-3 地面 / 金属球倒影缺失；分量对账主厅间接镜面 0.49–0.73，金属 / 清漆球 0.33–0.36。
- 问题本质：屏幕外反射只能拿到粗缓存的值；「局部镜面」用 GI 漫反射辐照度冒充镜面辐亮度。

### 3.5 组合层没有统一合同（B，基础）

- 同一项在 DeferredResolve、`native_environment`、透明前向、ECP 诊断读回里各算一遍（ECP 分量相加 ≠ 画面：corridor 0.60 vs 0.52）。
- 交接靠魔法常数：GI 远距淡出 `smoothstep(34, 40)`、室内判定 `gi_sky < 0.55`、GI 镜面置信 `smoothstep(0.25, 0.70)`、可见度 `smoothstep(0.20, 0.55)·v`、SSSR `radiance·(1−conf) + refl·route_w`、GI 下接触 AO 减半。
- 折叠矩形光在 direct-only 与 diffuse-only / specular-only 里都被计入。
- 分项只能靠切诊断模式观测（要换帧、受历史影响、每机位约 5 分钟）。

### 3.6 透明光照（C，范围小）

- 2026-12-10 P1-4b 改为读背后不透明表面的屏幕探针，是近似：探针在背景深度求值；OIT 路径仍是天空 IBL。

### 3.7 明确 bug（A）

| 编号 | 现象 | owner |
| --- | --- | --- |
| P1-8 | 主厅北墙下半段局部光是 Cycles 的 7–9 倍（穿墙） | 局部光阴影（局部 VSM / 接触阴影 / 光源距离窗） |
| S1 | 太阳阴影锯齿 | `vsm/coarse-fallback`、`vsm/depth-content` |
| — | 太阳直射 / 解析 0.95–0.97 | 未归因 |

## 4. 哪些要重构、哪些不动

| 模块 | 结论 | 理由 |
| --- | --- | --- |
| 帧图、材质编译、可见性、G-Buffer、TAA | **不动** | 有清楚的 owner 与历史实测，不是本次问题来源 |
| 太阳直接光、VSM | **局部修**（S1） | 对 Cycles 已基本一致 |
| 局部光直接光 | **先归因，大概率要改算法分档**（§6.2） | 画质够，性能超预算一倍 |
| 组合层 | **重构（基础，不改画面）**（§5） | 是后续所有修改的验收前提 |
| GI 表面缓存 | **重构更新与反弹机制**（§6.1） | 能量与收敛的主要怀疑点 |
| GI 屏幕探针、World SDF | **保留** | G6 / G7 刚重构过，G1 硬门通过；先看表面缓存修好后的残差 |
| 反射回退 | **重构**（§6.3） | 马赛克与镜面能量 |
| 透明光照 | **后做**（§6.4） | 只影响 glass 机位，可复用雾的 froxel |

## 5. 组合层合同（原「光照组合层」草案并入）

**目标**：画面 = Σ 分项，逐像素、同一帧、同一份代码；每一项一个 owner、一个输入定义、一份对应的 Cycles pass。

| 项 | 定义 | owner | Cycles 对应 |
| --- | --- | --- | --- |
| `emit` | 表面自发光 | 材质 | Emit |
| `sun` | 太阳直接光（含阴影 / 云影） | 物理太阳 | sun 阶段 DiffDir·DiffCol + GlossDir·GlossCol |
| `local` | 局部光直接光，**含折叠矩形光** | 局部光 | local 阶段（`render_components.py`） |
| `diffInd` | 其余全部漫反射（天空 + 多次反弹） | GI（天空 IBL 只是 GI 的 miss） | DiffInd·DiffCol + (DiffDir − sun − local)·DiffCol |
| `specInd` | 其余全部镜面 | 反射（SSSR → GI 追踪 → 天空 IBL，权重和 = 1） | GlossInd·GlossCol + (GlossDir − sun − local)·GlossCol |
| `trans` | 透射 | 透明层 | Transmission* |

规则：一份能量只属于一项；间接项只接受「辐亮度 × 权重」的凸组合；AO / 接触遮蔽在各项内部乘一次；透明前向与不透明共用同一组分项函数。

机制：生产合成写 `LightingTerms { emit, sun, local, diffInd, specInd }`，最后 `hdr = Σ`；诊断只是选择输出某个字段（编译期开关，冷路径 0 成本），`PhysicalLightingDiagnostic` 不再改变光照计算本身，于是没有反馈污染、切换瞬态与停帧要求；ECP 增加 `term_*` 通道，删除 G-Buffer 重建那套公式；`component-ledger` 每机位只抓一帧。

| 阶段 | 内容 | 画面变化 | 验收 |
| --- | --- | --- | --- |
| C0 | 分项结构 + 诊断输出，公式原样搬入 | 无 | 闭合 ≤ 0.1%；画面差 ≤ 1/255；DeferredResolve 耗时 +≤ 0.1 ms |
| C1 | 折叠矩形光只属于 `local`；AO 只乘一次 | 小 | 对账 local / diffInd |
| C2 | `specInd` 权重分配，删除「漫反射冒充镜面」 | 中 | 对账 specInd；S2 复核 |
| C3 | `diffInd` 单一来源，删除合成处 IBL 回退混合与远距淡出 | 中 | 对账 diffInd；S3 / S4 复核 |
| C4 | 透明前向接入同一分项函数 | 小 | glass 机位 |

C2、C3 依赖 §6.1、§6.3 的结果：输入本身偏暗时，组合层改对了画面也不会变好。

## 6. 技术选型

### 6.1 GI：多次反弹能量与收敛

| 方案 | 做法 | 优点 | 风险 / 成本 | 参照 |
| --- | --- | --- | --- | --- |
| **A. 保留路线，重做表面缓存更新**（推荐） | 更新预算按活跃 cell 数自适应（保证每 cell N 帧内必更新）；每次更新多条分层反弹射线；太阳照亮的 cell 优先；反弹读对方 cell 的「已收敛」值而不是上一次应用值；加快收敛的历史窗口（例如按方差自适应 `N_MAX`） | 不换架构，G6 / G7 投入保留；直接针对 §3.2 / §3.3 的推断 | 推断还没验证；更新预算提高会加 world cache 的 0.5 ms | AMD GI-1.0 hash grid cache、Bevy Solari world cache |
| B. 表面缓存改为辐照度探针体积（DDGI） | 光存在空间格点 | 收敛快、实现成熟 | 跨墙漏光是结构性的，B1 已因此否决 | DDGI |
| C. 屏幕空间 ReSTIR GI | 逐像素路径重采样 | 画质上限高 | 依赖硬件 RT；软件射线 0.43–0.9 µs/条，不可行 | Solari、GIBS |
| D. Radiance Cascades 3D | 分层辐亮度 | 无噪声、可扩展 | 研究阶段，WebGPU 无先例 | Split RC 2026 |

推荐 A：先测活跃 cell 数与样本分布，若证实是更新速率问题，按 A 改；若不是，再回到本表。

### 6.2 局部光直接光：分档

| 方案 | 做法 | 适用 |
| --- | --- | --- |
| **A. 按光数分档**（推荐） | 每簇光数 ≤ k（如 8）时直接确定性循环（LTC + 阴影），不走 ReSTIR；只有大量光时启用 ReSTIR DI | 室内少量灯（大多数场景） |
| B. 保留 ReSTIR，优化 spatial | 减邻居数、阴影只对最终样本做一次、降分辨率 spatial | 多光场景 |
| C. 两者都做 | A 为默认，B 用于多光 | — |

先做 §3.1 的归因再定。

### 6.3 反射回退

| 方案 | 做法 | 优点 | 风险 |
| --- | --- | --- | --- |
| **A. 粗糙度分流**（推荐） | `r` 大于阈值直接用屏幕探针八面体方向缓存（G6 已有 8×8 方向辐亮度，不是 SH）求值；光滑表面 SSSR 未命中时用 SDF 命中点的探针 / 缓存值并做命中距离感知的空间滤波；删除 alpha = 1 覆盖 | 复用 G6 数据；去掉 0.25 m 格子直出 | 光滑屏外反射仍受缓存分辨率限制 |
| B. 屏外反射命中点重新着色 | SDF 命中后按命中点材质 + 直接光重新计算 | 画质最好 | 需要命中点材质查询，成本高（精确查询 0.43–0.9 µs/条） |

### 6.4 透明光照

推荐复用现有 3D froxel 雾网格（0.5–300 m）做透明光照体积：每 froxel 存间接辐照度 SH，从屏幕探针 / 表面缓存注入；透明前向与 OIT 都读它。参照 Lumen Translucency Volume。

## 7. 路线（每步单独提交、单独验收）

| 步 | 内容 | 改画面 | 验收 |
| --- | --- | --- | --- |
| R0 | 归因：局部光成本（§3.1）、表面缓存 cell 数与样本分布（§3.3） | 否 | 归因报告 |
| R1 | 组合层 C0 | 否 | 闭合 ≤ 0.1%，画面 ≤ 1/255 |
| R2 | 局部光分档（§6.2） | 否（应逐像素接近） | 对账 local 不变；整帧 −8 ms 量级 |
| R3 | P1-8 穿墙、C1 | 小 | 对账 local |
| R4 | GI 表面缓存（§6.1 A） | 是 | 对账 diffInd → ≥ 0.9；收敛 ≤ 300 帧；gi-lab S3–S5 |
| R5 | 反射回退 + C2 | 是 | 对账 specInd；S2 |
| R6 | C3 | 是 | 对账 diffInd |
| R7 | 透明光照体积 + C4 | 是 | glass 机位 |

## 8. 待你拍板

1. 路线顺序（§7）是否认可，尤其是**性能（R2 局部光）排在画质（R4 GI）之前**。
2. GI 选 §6.1 A（保留路线，重做表面缓存更新），还是要先比较 B / D。
3. 局部光选 §6.2 A / B / C。
4. 反射选 §6.3 A 还是 B。
5. 透明光照体积是否现在立项（§6.4），还是放到最后。

## 附录 A · 分量对账结果（2026-12-10，`.local/diagnostics/ledger-20261210-022920/`）

条件：lighting-parity 6 机位 1080p；每机位收敛 2400 帧、每个诊断模式 200 帧；诊断期间上一帧光照捕获保持；Cycles 128 spp 降噪（局部光阶段 64 spp）。闭合（Σ 项 / 合计）引擎 0.994–1.014、Cycles 0.998–1.006；引擎漂移 0.91（atrium）–1.00。

每格：引擎 / Cycles 亮度比（该项占 Cycles 合计；带符号误差占合计）。

| 机位 | 太阳直接 | 局部直接 | 间接漫反射 | 间接镜面 | 合计 |
|---|---|---|---|---|---|
| hall | 1.12（6%；+0.7%） | 0.89（36%；−4.1%） | **0.80**（36%；−7.1%） | **0.70**（21%；−6.3%） | 0.82 |
| floor | 1.09（6%；+0.6%） | 1.14（20%；+2.8%） | **0.67**（58%；−19.1%） | **0.63**（17%；−6.2%） | 0.79 |
| shafts | 0.99（23%；−0.2%） | 1.18（23%；+4.2%） | **0.69**（45%；−13.7%） | 0.73（9%；−2.5%） | 0.88 |
| corridor | —（0%） | 0.90（50%；−5.2%） | 1.08（38%；+2.9%） | 0.87（4%；−0.6%） | 0.97 |
| atrium | 1.00（45%；+0.2%） | 1.09（11%；+1.0%） | **0.66**（33%；−11.2%） | **0.49**（12%；−6.0%） | 0.84 |
| glass | —（0%） | 0.96（57%；−2.5%） | 1.04（33%；+1.3%） | 0.88（9%；−1.1%） | 0.97 |

结论：

1. **直接光基本对**：太阳 0.99–1.12，局部光 0.89–1.18。局部光的偏差集中在「Hall north wall low」（floor 8.6×、shafts 7.3×，Cycles 那里几乎没有局部光）：局部光穿墙 / 阴影漏光，新缺陷。
2. **差距集中在太阳 / 天空驱动的间接漫反射**：主厅四机位 0.66–0.80，是这四个机位最大的误差项（−7 至 −19%）；由局部光驱动的 corridor / glass 反而 1.04–1.08。Cycles 细分显示这部分几乎全是多次反弹（diffInd 28–55%，天空直接照到漫反射只有 1–4%）。即 GI 对「被太阳照亮的表面再反弹」严重不足，暖色色溢（P1-1）就在这里；天花板只有 0.45–0.51。
3. **间接镜面 0.49–0.73**（主厅），第二大误差项；金属球、清漆球最差（0.33–0.36）。
4. GI 收敛极慢：atrium 在 2400 帧后仍有 9% 漂移。
