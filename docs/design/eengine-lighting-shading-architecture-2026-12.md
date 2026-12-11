---
id: design/eengine-lighting-shading-architecture-2026-12
state: current
status: 总体判断与模块路线已批准（2026-12-10），并于 2026-12-11 按「硬件 Roofline + 光追 AAA」全局目标完成路线升级；R0、R2a、R4a、M0（§10.8）、M1 GI 表面缓存（§10.9）、M2 合成层 C1 + C3（§10.10）、M3 直接光与动态阴影缺陷（§10.11）完成；当前执行 M4 反射命中光照 + C2，随后按 M3b（含动态与近场逐实例 Mesh SDF）→ V3 大考 → M5（屏幕追踪/历史大融合 + 砍独立 XeGTAO）→ M6（3D Froxel 透明体积 + 物理折射）→ M7（极光滑镜面稀疏精确三角形 Hit Lighting）→ M8（VSM/流送零长尾 + 材质 PSO 编译瘦身）推进
verifies:
  files:
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/PrevLitHistory.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/light_attenuation.ts
    - engine/src/shaders/geometry_source_decode_v5.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/shaders/ambient_fill.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiAssetDistance.ts
    - engine/src/render/gi/GiExactTrace.ts
    - engine/src/render/gi/GiSceneQuery.ts
    - engine/src/render/gi/GiSceneMaterials.ts
    - engine/src/render/gi/GiLightGrid.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_world_sdf.ts
    - engine/src/render/vsm/LocalVsmDirector.ts
    - engine/src/render/vsm/VsmInvalidationPass.ts
    - engine/src/render/vsm/VsmAllocatePagesPass.ts
    - engine/src/render/vsm/VsmSamplingPublicationPass.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
    - engine/src/shaders/vsm/vsm_local_allocate.ts
    - engine/src/shaders/vsm/vsm_allocate_pages.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/quick/run.mjs
    - engine/src/devtools/LightingTermsCapture.ts
    - engine/src/devtools/EcpAuditReadback.ts
---

# 光照与着色体系：架构评审、问题分级与重构选型

> 草案。本文只做评审与选型，**批准前不改生产路径**。入口：[gi-lab 全量测试工作线](../workstreams/gi-lab-full-test.md)。
> 依据：**源码**（以代码为准；类注释与领域文档有大量过时内容，见 §3.7）；[Cycles 对标基线报告](../reports/2026-12-10-cycles-parity-baseline/README.md)；分量对账 `.local/diagnostics/ledger-20261210-022920/`（附录 A）；逐 pass 计时 `.local/probe/timing.json`（lighting-parity，GTX 1650 Ti，1080p，GI `quality`，静止 300 帧后 24 帧 P50）。
> 现行 GI 设计仍是 [GI 表面缓存设计](eengine-gi-surface-cache-2026-11.md)，本文只引用它的结构，不复制。

## 0. 结论先行

1. **整体架构合理，不是四不像。** GI 是 **AMD GI-1.0 的结构**（屏幕探针最终收集 + 世界空间哈希表面缓存），**换上 Lumen 的软件追踪链**（屏幕 HiZ → SDF）；反射已经是 Lumen 式（屏幕外走同一条 SDF + 缓存，粗糙表面复用屏幕探针），不只是屏幕空间；AO 已按 Lumen 短程 AO 的思路收窄。这套组合在「WebGPU、无硬件光追」的约束下是主流且说得通的路线。
2. **「四不像」的观感来自三件事，不来自骨架**：命名与文档严重落后于代码（模块叫 SSSR、领域文档还写 GI 未上屏）；同类工作有两套实现（两套屏幕追踪、两套时域历史）；最终合成层堆了大量补丁常数，且有 4 份实现。
3. **结构性弱点有两处**：GI **表面缓存的更新模型**（能量与收敛问题的主因）；**最终合成层**没有统一合同。
4. **独立问题**：局部光没有少光路径（4 盏灯 12–14 ms，性能第一问题）；透明光照是临时方案；镜面反射受缓存格分辨率限制。
5. **R0 归因（§10）**：局部光第 3 盏起就切 ReSTIR（阈值只有 2），调阈值预计整帧省约 8 ms；表面缓存诞生被限速，hall 有 15 万个请求过的 cell 从未诞生，放开后 GI 辐照度 +19%、静止稳态不增耗时。
6. **不需要推倒重来。** 要重构的是表面缓存更新与合成层；局部光少光路径、屏幕追踪合并、透明光照体积可以独立做。

## 1. 约束

| 约束 | 含义 |
| --- | --- |
| WebGPU，无硬件光追、无 64 位原子、无 bindless | 所有求交都是 compute 软件实现（屏幕 HiZ、SDF、精确三角形查询） |
| 桌面独显硬件物理极限（Hardware Roofline），废除 `1080p 60 FPS / 16.7 ms` 固定帧预算封顶口径 | `1920×1080（DPR 1）` 仅作标准诊断与真值对标基准视口；开发基准卡 GTX 1650 Ti（4 GB，`192.0 GB/s`）与对照卡 RTX 2060 SUPER（8 GB，`448.0 GB/s`）按物理工作集准入，在各自工作集内执行同等逐 Pass $T_{\text{floor}}$ / $\eta$ 核算（见 [统一性能与画质度量账本](../performance/README.md)） |
| [AGENTS.md](../../AGENTS.md) 全局目标：逼近硬件物理极限（Hardware Roofline）+ 媲美顶级现代化光追 AAA 引擎画质，同一本账 | 画质修复不能靠加冗余 pass 或调魔法常数换；性能优化不能牺牲 Cycles 分项对账与感知/时域真值 |
| [Native Shading 不变量](../architecture/native-shading.md) | 每个 opaque 像素一个 HDR 写者；Reflection / GI 必须声明与 IBL 的替换关系，不重复叠加能量 |

## 2. 一帧的光照链

帧图阶段（`FrameProgramStage`，与光照有关的部分，按执行顺序）：

```
visibility ──► vsm（太阳 VSM + 局部 VSM）──► local-light-work（簇化光源列表）
          ──► surface-gbuffer（NativeSurface 写 Split MRT RT0–RT3 + 自发光）
          ──► contact-ao（XeGTAO，GI 开启时收窄为短程）
          ──► global-illumination（World：SDF 合成 + 表面缓存更新；View：屏幕探针）
          ──► sssr（统一反射：屏幕 HiZ → World SDF / 探针 → 天空）
          ──► surface（DeferredResolve：OpaqueDeferredLightingPass 合成全部光照）
          ──► transparency（按需 OIT）──► environment-resolve（天空 / 雾 / 云）
          ──► native-taa / FSR3 ──► separate-translucency（Post-TSR 透明）──► 后处理 ──► present
```

### 2.1 着色路径

| 路径 | 用于 | 实现 |
| --- | --- | --- |
| **不透明延迟（生产主路径）** | 受光不透明材质 | `NativeSurface/GBuffer` 按材质 Program 分桶写 Split MRT；`NativeSurface/DeferredResolve` → `OpaqueDeferredLightingPass` 统一计算光照 |
| 不透明非延迟 | unlit、bootstrap、表面诊断 | `native_surface.ts` 全率融合着色，自带一套 `native_environment` |
| 透明（Separate Translucency，默认） | alpha 混合 | Post-TSR 单趟前向 `native_transparency.ts`；2026-12-10 起读背后不透明表面的 GI 探针 |
| 透明（Layered OIT，按需） | `transparency_order = "oit"` | 四近层 + 加权尾 WBOIT；间接光仍是天空 IBL |

材质前端（Material Graph → Native WGSL）与光照合成已经分离：受光材质只写 G-Buffer，光照在一个固定的 compute pass 里算。这是合理的现代延迟结构，本次不动。

### 2.2 整帧成本（lighting-parity，1080p，P50，ms）

| 阶段 | hall | corridor | atrium |
| --- | ---: | ---: | ---: |
| **局部光直接光**（ReSTIR initial 1.5 + spatial & shade 8.6–10.9 + 降噪 1.0 + 簇化 0.3） | **13.8** | **13.9** | **12.4** |
| GI（屏幕探针 3.3–4.3 + 表面缓存 0.5 + hit resolve 0.2 + 半分辨率 resolve 0.4） | 5.0 | 4.4 | 5.4 |
| 反射 | 2.9 | 1.2 | 2.1 |
| DeferredResolve 其余（GI & 环境合成 1.4–1.6 + 太阳阴影遮罩 0.6） | 2.2 | 2.1 | 2.1 |
| AO + TAA + 环境 + present | 2.8 | 2.8 | 2.8 |
| 几何（遍历 + 光栅） | 1.7 | 1.5 | 1.6 |
| **整帧 GPU** | **28.8** | **26.8** | **26.4** |

## 3. 逐层评审（源码 vs Lumen vs AMD GI-1.0）

### 3.1 GI：属于哪个流派

| 层 | EEngine（源码实际） | Lumen（软件模式） | AMD GI-1.0 |
| --- | --- | --- | --- |
| 最终收集 | 屏幕探针：16 px 一个（1080p 120×68），每探针 8×8 八面体方向缓存；时域更新 → 3×3 视差感知复用 + SH-L1 积分 → 多尺度共面 À-Trous → 16×16 边缘稳压 → DeferredResolve 半分辨率上采样（`GiScreenProbes.encode`，单个 `GI/ScreenProbes` compute pass） | Screen Probe Gather，八面体，同类结构 | 屏幕探针 |
| 射线求交 | 先屏幕 HiZ（`gi_screen_trace`，命中读上一帧光照）；未命中按方向分 64 桶紧缩后走 World SDF：fine 0.1 m 体素（约 7 m 环形）、coarse 0.5 m，由各资产 cook 的 SDF 合成为 `r8unorm` 3D 图集 | 屏幕 → 近处**逐网格 SDF** → 远处全局 SDF | 硬件光追 |
| 命中点光照 | **世界哈希表面缓存**：cell 0.125 m 起、按距离 ×2^k，键含 6 主轴法线；cell 存反照率 / 自发光 / 太阳可见度 / 局部光辐照度 / 间接辐照度；读取 `L_o = Le + ρ/π·(E_sun·V_sun·n·l + E_local + E_ind)` | Mesh Cards 表面缓存 | 哈希网格缓存（同一套） |
| 多次反弹 | 每更新一个 cell 打 1 条余弦反弹射线，读命中 cell 的 `L_o` | 表面缓存 radiosity | 同 EEngine |
| 远场 | 无世界辐亮度缓存（源码注释 "0 WRC"） | World Radiance Cache 探针 | — |

**取舍是对的**：没有硬件光追时用 SDF 代替求交是 Lumen 软件模式的做法；缓存用哈希 cell 而不用 Mesh Cards，GI 设计 §1.2 已论证（卡片要逐网格布卡和捕获光栅化，复杂网格有覆盖空洞，实例一多成本高）。

**与 Lumen 的真实差距**：

1. **近场没有逐网格 SDF**，只有 0.1 m 全局 SDF：薄墙易漏、细物体不准（内容规范「墙厚 ≥ 10 cm」就是补丁）。在 WebGPU 上可接受，但是上限。
2. **表面缓存的更新模型太弱（主要弱点）**：`gi_surface_cache.ts` 稳态每帧固定只更新 `U_CELLS_STEADY = 2048` 个 cell（响应期 4096–8192），每个 cell 每次 1 条太阳阴影射线 + 1 条反弹射线 + 局部光 4 候选 RIS；`E_ind` 按 `1/min(n+1, N_max)` 累积，`N_max` 随响应阶段取 2 / 6 / 32。太阳能量要经「被晒的 cell → 被反弹射线读到 → 再被屏幕探针读到」两三级才能到天花板，每一级都被更新速率卡住。与对账一致：主厅间接漫反射 0.66–0.80，几乎全是多次反弹不足；2400 帧后仍漂移 9%。
3. **无远场辐亮度缓存**：长射线全靠 SDF + 粗 cell，远处更粗、噪声更大。

### 3.2 反射：已经不只是屏幕空间

模块名叫 SSSR，实际是 **Lumen 式统一反射**（`SssrRuntime` + `sssr_intersect.ts`）：

1. 屏幕 HiZ 步进（FidelityFX `FFX_SSSR_HierarchicalRaymarch`，镜面 48 步 / 粗糙 28 步）；
2. 屏幕未命中：粗糙度 < 0.30 走**与 GI 共用的** `gi_world_trace` + 表面缓存查询（1×1 全像素 SDF 追踪）；≥ 0.30 读 GI 屏幕探针的八面体方向辐亮度（2×2 双线性）；
3. 逃逸取天空光；
4. GI 开启时粗糙度 > `sssrMaxRoughness = 0.35` 的表面不进反射追踪，完全交给 GI 镜面。

这与 Lumen 反射一致（同一条追踪链、粗糙复用屏幕探针），**架构没问题**。问题：

- **屏幕外镜面的命中光照取自 0.125–0.25 m 的 cell**，镜面上看得出格子（S2 马赛克、P1-3 倒影缺失）。Lumen 软件模式有同样的限制，UE 靠硬件光追的 Hit Lighting 解决。
- **屏幕追踪与时域历史各有两套**（`sssr_march` 与 `gi_screen_trace`；反射 Base / Coat 历史与 GI 方向历史），同类工作做两遍；Lumen 共用。
- **阈值三处不一致**：`SssrRuntime` 类注释写 SDF 镜面回退 `r < 0.15`，`sssr_intersect.ts` 实际 `r < 0.30`，GI 上限 0.35。
- 分量对账主厅间接镜面 0.49–0.73，金属 / 清漆球 0.33–0.36。

### 3.3 AO：已是短程 AO 思路

`GlobalIlluminationSettings`：GI 开启时 XeGTAO 半径收窄到 `shortRangeAoRadiusMeters = 1.2 m`，乘到 GI 漫反射上的权重 `contactOcclusion = 0.75`，24–31 m 外逐渐放宽到原半径。思路与 Lumen 短程 AO 一致（GI 负责中远距遮蔽，屏幕 AO 只管接触），**方向对**。问题：

- Lumen 的短程 AO 在 Screen Probe Gather 内部以全分辨率屏幕追踪得到 bent normal，与 GI 同一 owner；这里是独立 pass（0.84 ms）、独立 owner。
- DeferredResolve 里 AO 被乘了多处（GI 接触 `gi_contact`、材质 AO `gi_mat_occ`、GI 下镜面 AO 减半 `mix(1, ao, 0.5)`、Lagarde 镜面 AO），存在重复压暗。
- 代码与注释不一致：设置注释写短程半径默认 0.35 m、远距对齐 `gi_far_fade = smoothstep(26, 31)`，代码实际默认 1.2 m，DeferredResolve 的 GI 远距淡出是 `smoothstep(34, 40)`。

### 3.4 直接光

- **太阳**：VSM + DeferredResolve 阴影遮罩，与 UE 一致，合理（对 Cycles 0.99–1.12，S1 锯齿另修）。
- **局部光**：`LocalLightWorkGenerator` 簇化 → ReSTIR DI（initial & temporal → spatial & shade → ReBLUR-lite 降噪；Mode A VRS / Mode B reservoir）+ LTC 矩形光 + 局部 VSM + Bend 接触阴影，**相当于 UE 5.5 MegaLights**，架构对，但**没有少光路径**：4 盏灯也走完整 ReSTIR，spatial & shade 8.6–10.9 ms。MegaLights 面向大量光源；少量光应确定性逐盏计算。
- **表面缓存里的直接光**：太阳用 SDF 阴影射线、局部光用 `GiLightGrid` 光源网格 + RIS，与屏幕上的直接光（VSM + ReSTIR）是两套计算。Lumen 也这样分，合理；风险是两边阴影不一致导致反弹偏差（例如 P1-8 局部光穿墙若只在一边发生）。

### 3.5 最终合成层：最乱的部分

1. **同一套合成写了 4 份**：DeferredResolve（`opaque_deferred_lighting.ts` Phase 1 / 2 / 3 / 3B）、非延迟 `native_environment`、透明前向、ECP 诊断读回的 G-Buffer 重建。ECP 那份各分量相加 ≠ 画面（corridor 0.60 vs 0.52）。
2. **交接靠魔法常数与 `mix`**：GI 远距淡出 `smoothstep(34, 40)`、室内判定 `gi_sky < 0.55`、GI 镜面置信 `smoothstep(0.25, 0.70)`、可见度 `smoothstep(0.20, 0.55)·v`、「局部镜面」`mix(SH(R), GI 漫反射辐照度, roughness²)`（漫反射辐照度冒充镜面辐亮度）、反射合成 `radiance·(1−conf) + refl·route_w`。单看各有理由，合起来没有能量守恒约束。Lumen 的规则是：GI 开启时直接**替换**天空漫反射与 SSAO，不做加性混合。
3. **折叠矩形光（ambient fill）在 direct-only 与 diffuse-only / specular-only 里都被计入**。
4. **分项只能靠切诊断模式观测**：要换帧、受 GI / TAA 历史影响，对账每机位约 5 分钟。

### 3.6 透明

Separate Translucency 读背后不透明表面的屏幕探针（P1-4b 的近似修复），探针在背景深度求值；OIT 仍是天空 IBL。Lumen 用 Translucency Volume（视锥 froxel 中的辐照度）。

### 3.7 文档漂移

- `docs/domains/shading.md`：仍写「GI G1 已结项、待 G2 上屏、View 端输出中性产品」，并列出已不存在的 `OpaqueDirectionalLightPass`；
- `GiRenderer.ts` 类注释停在 G1（「每帧绑定中性 D」）；`gi_surface_cache.ts` 头注释写 `s0 = 0.25 m、L_life = 120`，代码 `s0 = 0.125`、`LIFE = 2400`；
- `SssrRuntime` 阈值注释、`GlobalIlluminationSettings` 注释见 §3.2 / §3.3。

读文档会以为架构是另一回事，这是「四不像」观感的一大来源。

### 3.8 总评

| 部分 | 评价 |
| --- | --- |
| 帧图、材质前端、G-Buffer、TAA | 合理，不动 |
| GI 骨架（屏幕探针 + 哈希缓存 + SDF） | 合理，主流路线 |
| GI 表面缓存更新 / 反弹 | **结构性弱点**，能量与收敛问题的主因 |
| 反射 | 架构合理（已是 Lumen 式）；镜面受缓存分辨率限制；与 GI 重复追踪 |
| AO | 思路合理；合成处重复遮蔽；参数与文档不一致 |
| 太阳直接光 | 合理 |
| 局部光 | 架构合理，缺少光路径，太贵 |
| 最终合成层 | **乱**：无合同、4 份实现 |
| 透明光照 | 临时方案 |
| 文档 | 严重过时 |

## 4. 问题清单（证据与分级）

分级：**A** = 明确 bug / 文档错误，局部修；**B** = 参数或重复实现，小改；**C** = 结构问题，需选型。

| 编号 | 问题 | 级 | 证据 |
| --- | --- | --- | --- |
| Q1 | 局部光无少光路径 | C | §2.2：4 盏灯 12.4–13.9 ms；未按光数 / 阴影 / 矩形光二分归因 |
| Q2 | 间接漫反射多次反弹不足 | C | 附录 A：主厅 0.66–0.80，Cycles 中该项 28–55% 为多次反弹；天花板 0.45–0.51 |
| Q3 | GI 收敛极慢 | C | corridor 480 → 2400 帧 GI 辐照度 +12%；atrium 2400 帧后漂移 9%；所有 160–480 帧取图低估间接光 |
| Q4 | 屏幕外镜面命中光照分辨率低 | C | S2 马赛克、P1-3；主厅间接镜面 0.49–0.73 |
| Q5 | 合成层无合同、4 份实现 | B | §3.5 |
| Q6 | 两套屏幕追踪 / 时域历史 | B | §3.2 |
| Q7 | AO 重复乘 | B | §3.3 |
| Q8 | 透明光照临时 | C（范围小） | §3.6 |
| Q9 | 局部光穿墙（P1-8） | A | 主厅北墙下半段局部光为 Cycles 的 7–9 倍 |
| Q10 | 太阳阴影锯齿（S1） | A | `vsm/coarse-fallback`、`vsm/depth-content` |
| Q11 | 文档 / 注释漂移 | A | §3.7 |
| Q12 | 合成之后到屏幕的画面整体暗 3.4–4.4% | 待归因 | §10.8：6 机位 `linear_hdr` / 合成合计 0.956–0.966，GI 已收敛（drift ≤ 1.005）仍在；关大气透视不变；嫌疑雾 / TAA 偏差 |
| Q13 | ECP `pre_taa_hdr` 读到被复用的临时纹理 | A | §10.8：逐帧变化 0.04%、与 `linear_hdr` 差 0.6%，不是带抖动的 TAA 输入；历史审计里 pre / post-TAA 对比的结论需谨慎 |
| Q14 | lighting-parity `?sky=0` 启动即 GPUValidationError | A | §10.8；出错在分项开关打开前，判断为既有问题，未在改动前代码上复现确认 |

Q2 与 Q3 推断同源（§3.1 第 2 条），未验证：需先读出活跃 cell 数与每 cell 样本数分布（已有统计 lab `world-stats.mjs`）。

## 5. 重构范围

| 模块 | 结论 |
| --- | --- |
| 帧图、材质前端、可见性、G-Buffer、TAA、太阳 VSM | 不动（S1 局部修） |
| GI 屏幕探针、World SDF | 保留；表面缓存修好后看残差再定 |
| **GI 表面缓存更新模型** | **重构**（§7.1） |
| **最终合成层** | **重构**（§6），先做不改画面的 C0 |
| 局部光 | 加少光路径（§7.2），先归因 |
| 反射 | 保留架构；改命中光照（§7.3）；与 GI 合并屏幕追踪（§7.4） |
| AO | 并入合成层合同（只乘一次）；是否并入 GI owner 见 §7.4 |
| 透明光照 | 最后做光照体积（§7.5） |
| 文档 | 随本草案批准一并修正 §3.7 各处 |

## 6. 组合层合同

**目标**：画面 = Σ 分项，逐像素、同一帧、同一份代码；每项一个 owner、一个输入定义、一份对应的 Cycles pass。

| 项 | 定义 | owner | Cycles 对应 |
| --- | --- | --- | --- |
| `emit` | 表面自发光 | 材质 | Emit |
| `sun` | 太阳直接光（含阴影 / 云影） | 物理太阳 | sun 阶段 DiffDir·DiffCol + GlossDir·GlossCol |
| `local` | 局部光直接光，**含折叠矩形光** | 局部光 | local 阶段（`render_components.py`） |
| `diffInd` | 其余全部漫反射（天空 + 多次反弹） | GI（天空 IBL 只是 GI 的 miss） | DiffInd·DiffCol + (DiffDir − sun − local)·DiffCol |
| `specInd` | 其余全部镜面 | 反射（屏幕 → SDF / 探针 → 天空，权重和 = 1） | GlossInd·GlossCol + (GlossDir − sun − local)·GlossCol |
| `trans` | 透射 | 透明层 | Transmission* |

规则：一份能量只属于一项；间接项只接受「辐亮度 × 权重」的凸组合；AO / 接触遮蔽在各项内部只乘一次；透明前向与不透明共用同一组分项函数。

机制：生产合成写 `LightingTerms { emit, sun, local, diffInd, specInd }`，最后 `hdr = Σ`；诊断只是选择输出某个字段（编译期开关，冷路径 0 成本），`PhysicalLightingDiagnostic` 不再改变光照计算本身；ECP 增加 `term_*` 通道，删除 G-Buffer 重建那套公式；对账每机位只抓一帧。

| 阶段 | 内容 | 画面变化 | 验收 |
| --- | --- | --- | --- |
| C0 | 分项结构 + 诊断输出，公式原样搬入 | 无 | 闭合 ≤ 0.1%；画面差 ≤ 1/255；DeferredResolve +≤ 0.1 ms |
| C1 | 折叠矩形光只属于 `local`；AO 只乘一次 | 小 | 对账 local / diffInd |
| C2 | `specInd` 权重分配，删除「漫反射冒充镜面」 | 中 | 对账 specInd；S2 复核 |
| C3 | `diffInd` 单一来源，删除合成处 IBL 回退混合与远距淡出 | 中 | 对账 diffInd；S3 / S4 复核 |
| C4 | 透明前向接入同一分项函数 | 小 | glass 机位 |

C2、C3 依赖 §7.1、§7.3：输入本身偏暗时，合成层改对了画面也不会变好。

## 7. 技术选型

### 7.1 GI 表面缓存：多次反弹与收敛

| 方案 | 做法 | 优点 | 风险 / 成本 | 参照 |
| --- | --- | --- | --- | --- |
| **A. 保留路线，重做更新模型**（推荐） | 更新预算按活跃 cell 数自适应（保证每 cell 在 N 帧内必更新）；每次多条分层反弹射线；被太阳 / 局部光照亮的 cell 优先；按方差自适应历史窗口 | 骨架与 G6 / G7 投入全部保留；直击 Q2 / Q3 | 推断未验证；表面缓存 0.5 ms 会上升 | AMD GI-1.0 hash grid cache、Bevy Solari world cache |
| B. 改为辐照度探针体积（DDGI） | 光存在空间格点 | 收敛快、成熟 | 跨墙漏光是结构性的，B1 已因此否决 | DDGI |
| C. 屏幕空间 ReSTIR GI | 逐像素路径重采样 | 画质上限高 | 依赖硬件光追；软件射线 0.43–0.9 µs/条，不可行 | Solari、GIBS |
| D. Radiance Cascades 3D | 分层辐亮度 | 无噪声 | 研究阶段，WebGPU 无先例 | Split RC 2026 |
| 附加：近场与动态逐实例 Mesh SDF（**并入 M3b**） | 复用 `GiAssetDistance` 已驻留的资产级 `mip0` 紧凑 SDF 砖块（`512 B/brick`），对动态刚体实例与近场薄几何做实例 OBB 逆变换局部求交，未命中再走全局 `0.1 m / 0.5 m` World SDF | 0 重烘焙、0 帧延迟同时根治动态大遮挡体脱离 World SDF 与 `< 10 cm` 近场薄墙/门框/细腿几何钳制 | 需控制每步候选实例 OBB 数（`GiSceneQuery` 顶层加速） | UE5 Lumen Mesh SDF |
| 附加：远场辐亮度缓存（**现阶段暂不开卡**） | 在 SDF coarse 层上加稀疏辐亮度探针 | 补百米级超大开阔空间长射线 | Sponza 实测 coarse 射线仅占 `1.33%`（[gi.md](../performance/gi.md)），常态近零收益却背固定更新税；待未来超大场景实测出现远场断崖再按证据触发 | Lumen World Radiance Cache |

先测活跃 cell 数与样本分布；证实是更新速率问题按 A 改，否则回到本表。

### 7.2 局部光

| 方案 | 做法 |
| --- | --- |
| **A. 按光数分档**（已选定） | 每簇光数 ≤ k（`RESTIR_DI_DIRECT_MAX_LIGHTS = 8`）时确定性逐盏计算（LTC + 阴影），超过才走 ReSTIR DI |
| B. 只优化 ReSTIR spatial | 减邻居、阴影只对最终样本做一次、降分辨率 |
| C. A + B | A 默认，B 用于多光 |

先做 Q1 归因再定。

### 7.3 反射命中光照（两阶段闭环：M4 方案 A → M7 稀疏方案 B）

| 方案 | 做法 | 优点 | 风险 / 边界 |
| --- | --- | --- | --- |
| **A. 命中光照取更细的来源 + 命中距离感知滤波**（**M4 在途主线**） | 光滑表面 SDF 命中时优先读屏幕探针八面体方向辐亮度（命中点在屏内时）或上一帧画面重投影，否则读 cell 并按命中距离做空间滤波；删除 `alpha = 1` 覆盖 | 复用现有数据，成本小，彻底消灭 S2 地面马赛克并闭合中粗糙能量 | 屏外极光滑镜面（`r < 0.08`）仍受 `0.125 m` cell 分辨率限制 |
| **B. 有界队列稀疏精确三角形 Hit Lighting**（**M7 独立升级卡**） | 在 M4 基础上，仅对 `HiZ Miss && r < 0.08 && 高菲涅尔权重` 的极光滑镜面像素走 Compact Indirect 有界射线队列（如单帧硬封顶 `2k–4k` 条高光瓦片去重射线），直接复用现役 `GiExactTrace` + `GiSceneQuery`（GPU LBVH / BVH4 + MASK 穿透）+ `GiSceneMaterials`（含 VT）+ 太阳 VSM / 表面缓存二次光现场重着色；超预算平滑退回方案 A | 突破 `0.125 m` 表面缓存格物理上限，在 WebGPU 上还原接近硬件 RT 的屏外锐利几何倒影 | 精确查询单价 `0.43–0.9 µs/条`，必须严格稀疏门控与硬预算封顶，不中途打断在途 M4 |

### 7.4 屏幕追踪、时域历史与短程 AO 大融合（M5 正式闭环）

GI 与反射统一合并为**单套分层屏幕 HiZ 追踪与命中解析 + 共享时域历史引导**（消除 `gi_screen_trace` 与 `sssr_march` 同类负载双跑税）；同时在 GI 开启主路径下，**`1.2 m` 短程接触遮蔽直接由统一屏幕探针追踪内联产出，彻底关停独立 4-Pass `XeGTAO`（`contact-ao` 阶段严格 `0 Pass / 0 B`，立省 `~0.84–1.82 ms` 与多趟全屏显存往返）**，推动整帧向 WebGPU 单逻辑队列 `≤ 18–20 Pass` 的最小融合集合收敛。

### 7.5 3D Froxel 透明光照体积与物理粗糙折射（M6 正式闭环）

在同一 `NativeTransparency` 与材质编译闭环内一次性打通透明介质的两大光追 AAA 能力：
1. **3D 透明光照体积**：复用现有 `FogView` 3D Froxel 网格（`0.5–300 m`），每 Froxel 注入屏幕探针 / 表面缓存间接辐照度 SH 与局部阴影，透明前向（Post-TSR Separate Translucency）与按需 OIT 统一采样（参照 Lumen Translucency Volume）。
2. **物理粗糙折射（解锁 `KHR_materials_transmission`）**：移除 `transmission_factor > 0` 抛错限制，接入基于 IOR 与粗糙度锥角的 `PrevLitHistory` 多级 mip 屏幕折射步进 + 屏外环境/探针回退 + Beer-Lambert 厚度体积吸收，在 `lighting-parity` 的 `glass` 机位正面看齐 `cycles_glass.png` 物理玻璃真值。

### 7.6 P2 / P3 硬件 Roofline 专项：VSM/流送零长尾与材质 PSO 编译墙剥离（M8 独立闭环）

与 `gi-lab` 光照真值线正交、专门清偿 [统一性能与画质度量账本](../performance/README.md) 中 **P2（动态/流送长尾）** 与 **P3（冷启动编译与收敛）** 的零画质改动（`改画面 = 否`）系统级架构手术：
1. **根治 VSM 失效 `75–824 ms` 灾难长尾**：修复 `vsm_caster_invalidation` 中 `maximum_slope = 10002.0` 导致的深度延迟零过滤漏洞，为虚拟几何批量页发布与阴影重绘建立严格的多帧脏页光栅硬预算与已提交页保活降级（在 `Pine Forest / Bistro` 流送压测下消灭单帧数十至数百毫秒尖刺）。
2. **打破材质 PSO `18–45 s` 冷编译墙与流送串行锁**：针对受光不透明材质已切换至紧凑 Split MRT 的现役架构，将每个材质 PSO 重复内联的材质无关逻辑（几何恢复、Surface 读取、Seed 等，展开体积相关性 `r = 0.98`）剥离出材质前端，并同步解开 `AssetRelease` 4 并发与 VT 8-Batch 跨源分片锁。

## 8. 路线：按模块整块修，模块内快检，最后一次大考（2026-12-10 改写）

> 原 R0–R8「每步单独提交、单独验收」作废（对应关系见 §8.4）。原因：每个小步都跑 6 机位对账（15–18 min）和 smoke（4–5 min），R4a 一步就跑了 7 次对账；照此走完剩余各步，光等测试就约 10 h。这种做法也与 [AGENTS.md](../../AGENTS.md) 第 2、3 条不一致（按完整架构闭环划模块；模块内按需快检、闭合时集中验收、一个模块 1–3 个提交）。
>
> 测试慢的根源是本文要修的问题本身：对账每机位要停 2400 帧等 GI 收敛（Q3），要逐个切诊断模式、关太阳重收敛才能拆分量（Q5），6 机位在同一页面连跑带来 7–8% 的跑间波动（工具问题）。所以先修测试链（M0），再整块修引擎，最后一次大考。

### 8.1 测试分层

| 层 | 内容 | 单次耗时 | 何时跑 |
| --- | --- | ---: | --- |
| V0 静态 | typecheck；与改动文件直接相关、逐个点名的单测（AGENTS.md 第 6 条） | < 1 min | 每次改动 |
| V1 快检 | 本模块的专用探针（§8.2 各模块列出）：单机位或 ROI，读回统计 / 分项 / 计时 | 1–3 min | 模块内迭代，随时跑 |
| V2 模块闭合 | `diag:smoke` + 本模块相关位姿（`run.mjs --poses`）+ 相关机位对账 | 10–20 min | 每个模块退出时一次 |
| V3 大考 | gi-lab 全量 + 6 机位对账 + `parity.mjs`（FLIP / JOD） | 约 1.5 h，无人值守 | M1–M4 全部闭合后一次 |

规则：

1. 模块内不跑 V3，也不跑 6 机位对账。V2 不过就回到 V1 修，修完再跑一次 V2；不拿 V2 做调参循环。
2. 每项会改画面的改动带一个 Capture-only 开关（`set_capture_overrides`，与 `gi.surface-cache-birth` 同一机制）。V3 出现回退时逐项关开关、只复跑报错位姿归因，不重跑全量。
3. 探针一律固化进 `tools/diagnostics/quick/`（来源 `.local/probe/`），固定机位、固定帧数、JSON 输出，不再每次临写。
4. 消融 / 方案比较只用 V1，不用对账。
5. **V0 包括代码推演**（2026-12-10，见 [AGENTS.md](../../AGENTS.md)「诊断与修复的工作方式」）：每个改动先写下根因的代码位置、推导与可证伪的预期，再跑 V1；V1 连续两次否定假设就回到代码，不试第三个参数。
6. **快检口径先核对。** 引用 V1 数字前读该探针的计算代码；探针带自检（`cachevs` 的 `localDiffExceeds`、`converge` 的 `tailRise240 / converged`）。2026-12-10 前的 `cachevs` 太阳项（辐照度写死 0）与局部光比值（漫反射 vs 漫反射 + 镜面 + 填充）无效，不作为证据。

### 8.2 模块

顺序：**M0 → M1（M3 可穿插）→ M2 → M4 → M3b（含动态与近场逐实例 Mesh SDF）→ V3 大考 → M5（屏幕追踪与短程 AO 大融合）→ M6（3D Froxel 透明体积 + 物理折射）→ M7（极光滑镜面稀疏精确三角形 Hit Lighting）→ M8（VSM/流送零长尾 + 材质 PSO 编译瘦身）**。

| 模块 | 内容 | 依赖 | 改画面 | V1 快检 | 退出条件 |
| --- | --- | --- | --- | --- | --- |
| **M0 测试提速**（完成，§10.8） | 合成层 C0（§6：`LightingTerms` 分项 + 编译期诊断输出 + ECP `term_*` 通道，删除 G-Buffer 重建那套公式）；对账改为单帧读分项（不切诊断模式、不关太阳）；每机位开跑前重置 GI 缓存与时域历史；固化快检集；开关约定 | — | 否 | 单机位闭合、画面差 | 闭合 ≤ 0.1%；画面差 ≤ 1/255；DeferredResolve +≤ 0.1 ms；同一代码对账连跑两次各项差 ≤ 0.01 |
| **M1 GI 表面缓存**（完成，§10.9） | §7.1 A：每次多条分层反弹射线、受光 cell 优先、收敛期短窗（对称）；缓存太阳可见度与屏幕 VSM 一致；atrium 能量；北墙窗上檐 1.2–1.3×；`PrevLitHistory` 单测 | M0 | 是 | hall / floor / atrium：`cachevs`（可见度 / 局部光漫反射 / 出射）、`converge`（`tailRise240`）、`cells`；运动探针（占用 / 耗时） | 主厅四机位 **GI 输入**（对账 `giSplit.giInputOverCycles`：探针辐照度 × 反照率 / Cycles）≥ 0.95；收敛：`converge` floor / atrium 在 300 帧内达终值 99% 且 `converged = true`；运动占用与耗时不回退 |
| **M2 合成层 C1 + C3**（完成，§10.10） | AO / 接触遮蔽只乘一次；`diffInd` 单一来源，删除合成处 IBL 回退混合与远距淡出常数（「折叠矩形光只属于 `local`」已由 M0 分项输出解决：生产合成本来只算一次，重复计入只发生在旧诊断模式里）；**合成乘数**（`giSplit.compositionFactor`：材质 AO 贴图 `gi_mat_occ`、ContactAO `gi_contact`、`environment_ibl_diffuse_energy`、清漆 `base_attenuation`，2026-12-10 四机位 0.90–0.95）的对标归 M2 | M0、M1 | 小 / 中 | 单机位分项闭合；corridor / glass（局部光驱动）不变差 | 闭合 ≤ 0.1%；主厅四机位合成乘数对标比 `giSplit.compositionFactor / cyclesColorOverAlbedo` 在 `1.00 ± 0.02` 内（2026-12-11 用户按 AGENTS.md 第 5 条批准将跨模块乘积 `diffInd ≥ 0.9` 拆归为 M2 自身移动的合成乘数对标；corridor / glass 不退化；白炉 T3 PASS） |
| **M3 直接光缺陷**（完成，§10.11） | Q9 局部光穿墙；Q10 太阳阴影锯齿与急甩粗页退化（S1）；动态物体 / 动态光源多灯局部 VSM 0 帧延迟局部失效与静止接收面 TAA 移动阴影解锁；直接路径约 1 ms / 盏的成本（原 R2 剩余） | M0（Q10 不依赖） | 小 | 北墙 ROI 局部光比；`run.mjs pg-l3-sun-shadow-edge`（32 位姿）；`local-vsm` GPU oracle；计时探针 | `pg-l3-sun-shadow-edge` 32/32 PASS；北墙局部光 / Cycles ≤ 1.20（2026-12-11 用户拍板，实测 1.096 / 1.063）；局部光耗时下降不回退；`diag:smoke` 全绿 PASS |
| **M4 反射命中光照 + C2**（当前在途） | §7.3 A；`specInd` 权重和 = 1，删除「漫反射冒充镜面」 | M1、M2 | 是 | 镜面 / 金属 / 清漆球 ROI；`run.mjs pg-seed-gi-lab --poses t1-specular,t1-specular-floor`（S2） | S2 两位姿 PASS；主厅 specInd 下限（待定，§9） |
| **M3b 动态场景与近场逐实例 Mesh SDF 专项**（2026-12-11 升级，M4 完成后、V3 大考前必做） | ① **动态局部光 GI 方块闪烁**（`gi_surface_cache.ts:1109` 脏盒每帧将 `E_loc` 清零为 `0` 致 90% 未抽中 cell 黑屏闪烁，且 `GiSurfaceCache.ts:844` 每帧清零 `stationarySteps` 退回单射线短窗 → 保留旧均值压短窗追随并隔离局部光脏盒与全局静止步）；② **连续运动点光 VSM 掉页漏白点与边缘硬锯齿**（`vsm_local_demand.ts` 无跨帧缓存时 `4×4` 稀疏抽样 + 缺 4 个对角邻页膨胀致细页回退粗页偏置放大捅穿球底本影，以及 `radius = 0` 下 `0.75 texel` 窄核暴露纹素锯齿）；③ **点光近距法线偏移跨 Cubemap 面 / 跨页撕裂**（`vsm_local_sampling.ts:231-312` 按 `biased_world` 重选面并重解析跨页描述符，消除墙角折线缺口）；④ **低模球近距阴影终结线多边形环与背光白麻点**（阴影终结线几何凹面补偿 + `gi-lab` 球细分合理化）；⑤ **动态大遮挡体与近场薄几何逐实例局部 Mesh SDF 求交**（不写重拍 `0.1 m` World SDF 的临时补丁，直接复用 `GiAssetDistance` 已驻留的资产 `mip0` 紧凑 SDF 砖块做动态刚体与近场薄件实例 OBB 逆变换局部求交，0 帧延迟根治天窗/移动蓝盒脱离 World SDF 失步并同步突破 `< 10 cm` 薄墙/门框/细腿近场遮蔽钳制）；⑥ **前景暗柱紧贴高曝光庭院轮廓 1–2 px 半分辨率 GI 上采样白边**（收紧 `deferred_upsample_half_gi` 深度/法线容差） | M1–M4 | 是 | `gi-lab` 动态开关全开（`shutterAuto + movingBox + alcoveLightOrbit`）+ `< 10 cm` 薄件遮蔽探针；`local-vsm` 连续运动无预热断言 | `gi-lab` 动态开关全开实机漫游零 GI 方块闪烁、天窗开合与蓝盒移动屏外 GI 实时响应、零点光球底漏光与墙角跨面撕裂、`< 10 cm` 薄几何近场不漏光；静态对账与 Roofline 耗时无未解释回退；用户实机目视确认 |
| **V3 大考** | §8.1 V3 | M1–M4、M3b | — | — | gi-lab 台账无新增缺陷，S3–S5 较基线（`.local/diagnostics/pg-seed-gi-lab-20261210-050554/`）改善；动态开关全开实机场景通过；6 机位对账达到各模块退出条件；性能同账无未解释回退 |
| **M5 屏幕追踪、历史大融合与短程 AO 内联**（§7.4，2026-12-11 升级） | 合并 GI 与反射双份屏幕 HiZ 追踪和双份时域历史；GI 开启时由统一屏幕探针追踪直接内联产出 `1.2 m` 短程接触遮蔽，彻底裁掉独立 4-Pass `XeGTAO`（`contact-ao` 阶段归 `0 Pass / 0 B`），整帧向 `≤ 18–20 Pass` 单队列融合下限收敛 | V3 | 微（时域/短程 AO 等价替换） | `quick/run.mjs timing` 四腿 ABBA、单机位分项闭合与运动时域快检 | 同机 ABBA 整帧与屏幕追踪+AO 合计 GPU 耗时显著净降、活跃 Pass 数减少、关闭独立 XeGTAO 后 `0 B` 残留；6 机位分项对账与 JOD/FLIP 零退化 |
| **M6 3D Froxel 透明体积与物理粗糙折射**（§7.5，2026-12-11 升级） | 复用 `FogView` 3D Froxel 间接辐照度体积供透明前向与 OIT 采样 + 解锁 `KHR_materials_transmission` 物理粗糙折射（IOR + `PrevLitHistory` 粗糙度 mip 屏幕折射步进 + 屏外探针回退 + Beer-Lambert 体积吸收）+ C4 透明合成合同 | V3 | 是 | `lighting-parity` `glass` 机位（对照 `cycles_glass.png`）、`modules/transparency` | `glass` 机位对 `cycles_glass.png` 物理玻璃真值 JOD / FLIP 与现象打分达标；非透明场景 `0 Pass / 0 B` 零税 |
| **M7 极光滑镜面稀疏精确三角形 Hit Lighting**（§7.3 B，2026-12-11 新增） | 对 `HiZ Miss && r < 0.08 && 高菲涅尔权重` 的极光滑像素建立高光瓦片去重与硬预算封顶的 Compact Indirect 队列，复用 `GiExactTrace` + `GiSceneQuery` + `GiSceneMaterials`（含 VT / MASK）+ 太阳 VSM / 表面缓存二次光现场重着色，突破 `0.125 m` 表面缓存格锐度上限 | M4、M5 | 是 | 铬球 / 清漆车漆 / 抛光大理石屏外几何倒影 ROI + `quick/run.mjs timing` ABBA | 屏外锐利几何倒影清晰可辨（消除 `0.125 m` 缓存模糊天花板），极端全屏镜面机位下精确查询 GPU 增量严格受有界预算封顶且无长尾尖刺 |
| **M8 VSM/流送零长尾与材质 PSO 冷编译瘦身**（§7.6，2026-12-11 新增） | 修复 `vsm_caster_invalidation` `maximum_slope = 10002.0` 零过滤漏洞并加多帧脏页光栅硬预算；从 Split MRT 材质 PSO 剥离几何恢复/Surface 读取等材质无关内联代码 + 解锁 `AssetRelease` 4 并发与 VT 8-Batch 串行锁 | 与 M5–M7 正交，可独立按序开卡 | 否 | `Bistro` 50 材质冷编译归因 lab、`Pine Forest / Bistro` 流送 + VSM 失效运动 P99/Max 压测、稳态 ABBA | 画面逐像素零退化；VG 批量发布与 VSM 失效窗口消除 `75–824 ms` 灾难性长尾尖刺；`Bistro` 材质 PSO 展开体积与冷编译窗口、完整视角收敛时长显著下降 |

### 8.3 时间账（2026-12-10 实测）

| 项 | 实测 |
| --- | ---: |
| 6 机位对账（每机位 2400 帧收敛 + 诊断模式 + 关太阳重收敛） | 15–18 min |
| gi-lab 1080p 全量（62 次抓取） | 57 min |
| `diag:smoke` | 4–5 min（255 s） |
| 单个探针 | 1–3 min |

当天约 2.5 h 花在等大规模测试上，落地的引擎改动只有 R2a、R4a 两处。

| | 原小步路线（剩余各步） | 模块路线 |
| --- | ---: | ---: |
| 每步对账 + smoke | 约 2.7 h | 只在 V2：约 1 h |
| gi-lab 全量 | 4 次，约 3.8 h | V3 一次，约 1.5 h（无人值守） |
| 消融 / 方案比较 | 对账方式，约 3.3 h | V1 方式，约 1–1.5 h |
| **合计等测试** | **约 10 h** | **约 4 h** |

M0 实测（§10.8）：6 机位对账约 14 min（每机位约 113 s，其中约 95 s 是 2400 帧收敛、约 15 s 是新页面加载），比旧版 15–18 min 只快一点，估算的 6–8 min 偏乐观；对账从此可信（各机位独立、闭合 1.0000–1.0002），但要变快得靠 M1 把收敛压到 ≤ 300 帧（届时每机位约 25 s，6 机位约 3 min）。单机位快检 `terms` 约 2 min，`converge` / `cells` / `timing` / `noise` 0.5–1.5 min，`motion` 约 1 min。

代价：几块改动一起进大考，回退原因可能叠加。§8.1 规则 2 的开关是这条路线的前提，没有开关的改动不进大考。

### 8.4 原 R0–R8 的去向

| 原步 | 去向 |
| --- | --- |
| R0 归因 | 完成（§10） |
| R1 合成层 C0 | M0 |
| R2 局部光少光路径 | R2a 完成（§10.4）；剩余并入 M3（完成，§10.11） |
| R3 Q9 穿墙、C1 | Q9 → M3（完成，§10.11）；C1 → M2（完成，§10.10） |
| R4 表面缓存更新模型 | R4a 完成（§10.7）；M1 完成（§10.9） |
| R5 反射命中光照 + C2 | M4 |
| R6 C3 | M2（完成，§10.10） |
| R7 屏幕追踪合并 | M5 |
| R8 透明光照体积 + C4 | M6 |

## 9. 决策台账与待拍板项

已定：
- **总体架构骨架**（2026-12-10 批准）：保留 GI-1.0 + Lumen 软件追踪骨架，重构表面缓存更新与合成层；模块路线与 V0–V3 测试分层已启用。
- **「3 原地升级 + 2 新增模块 + 1 延后」终极目标收口路线**（2026-12-11 用户拍板）：
  1. 在途 **M4** 保持 §7.3 方案 A + C2 不打断闭合；极光滑镜面（`HiZ Miss && r < 0.08`）有界队列稀疏精确三角形 Hit Lighting 单立为 **M7**（复用 `GiExactTrace` + `GiSceneMaterials`）；
  2. **M3b** 第 ⑤ 项直接升级为基于 `GiAssetDistance` 已驻留 `mip0` 砖块的动态刚体与近场薄几何逐实例局部 Mesh SDF OBB 求交（一并突破 `< 10 cm` 薄几何钳制）；
  3. **M5** 升级为屏幕追踪/历史大融合 + GI 路径下内联短程 AO 并彻底裁掉独立 4-Pass `XeGTAO`；
  4. **M6** 升级为 3D Froxel 透明体积光 + 解锁 `KHR_materials_transmission` 物理粗糙折射（对标 `cycles_glass.png`）；
  5. 新增 **M8** 独立清偿 P2/P3 系统级 Roofline 欠账（VSM 失效 `75–824 ms` 长尾修复与多帧脏页预算 + Split MRT 材质 PSO 剥离材质无关内联代码与流送并发解锁）；
  6. **远场 WRC** 现阶段暂不开卡（Sponza coarse 射线仅占 `1.33%`，待超大尺度场景实测有证据再触发）。

待定（随对应模块闭合或进入时确认）：
1. 新增验收数值（AGENTS.md 第 4 条，验收参数需你定）：M3 北墙局部光 / Cycles 上限 ≤ 1.2（2026-12-11 已拍板并完成，§10.11）；M4 主厅 `specInd` 下限（建议 ≥ 0.85）；M7 单帧稀疏精确镜面射线硬预算上限（建议 `2,048–4,096` 条内校准）。

## 10. R0 归因结果（2026-12-10，用户批准总体判断后执行）

测量：lighting-parity，1080p，GTX 1650 Ti，GI `quality`；原始数据 `.local/probe/r0.json`、`r0-birth-*.json`、日志 `r0*.log`。

### 10.1 局部光（Q1）：少光路径存在，阈值只有 2

`OpaqueDeferredLightingPass`：可见局部光 ≤ `RESTIR_DI_DIRECT_MAX_LIGHTS = 2`（`restir_di.ts`）时走确定性直接循环；3–16 盏且开局部阴影时走 Mode B（完整 ReSTIR + ReBLUR-lite），否则 Mode A。

| 光源集（hall） | 整帧 ms | ReSTIR ms | 路径 |
| --- | ---: | ---: | --- |
| 0 盏 | 14.83 | 0 | — |
| 1 点光 | 15.96 | 0 | 直接 |
| 2 点光 | 16.84 | 0 | 直接 |
| 2 点光 + 聚光 | 23.46 | 7.68 | ReSTIR |
| 2 点光 + 聚光 + 矩形光 | 27.81 | 12.23 | ReSTIR |
| 4 盏，`castShadow = false` | 27.61 | 12.23 | ReSTIR（`castShadow` 不影响局部阴影开关） |

corridor 同趋势：12.1 / 13.7 / 15.0 / 22.8 / 26.1 ms。结论：直接路径约 1 ms / 盏，第 3 盏光一来就切到 ReSTIR，多花约 6.6 ms。把阈值调到 8 左右，4 盏光预计约 4–5 ms，**整帧可省约 8 ms**，且直接路径无噪声、不需要降噪。矩形光在直接路径的成本未测。另：直接路径约 1 ms / 盏在 1080p 下本身也偏贵（含 LTC、局部 VSM、接触阴影），R2 一并看。

### 10.2 GI 表面缓存（Q2 / Q3）：诞生被限速，绝大部分请求的 cell 从未诞生

hall 稳态（2400 帧）：容量 262,144；**未诞生（new）150,291**、就绪 24,495、void 23,049。原因（`GiSurfaceCache.step`）：前 24 步每步可诞生 2048 个，之后相机静止时每 8 步只诞生 8 个，而静止时表面缓存每 4 帧才走一步（`canSkipStaticStep`），即**约每 32 帧诞生 1 个**。射线命中未诞生的 cell 记为 Unknown 丢弃，多次反弹链在这些地方断掉。

其他观测：每 60 帧只有约 9.5k / 24.5k 个就绪 cell 的间接值变化（预算 2048 / 步）；平均 `E_ind` 在 1200 → 2400 帧仍涨 4.5%；就绪 cell 中太阳可见的只有 3.3%。

反事实（`set_capture_overrides { off: ["gi.surface-cache-birth"] }`，诞生不限速，新页面从头跑）：

| hall，2400 帧 | 基线 | 诞生不限速 |
| --- | ---: | ---: |
| 就绪 / void / 未诞生 | 24.5k / 23.0k / 150.3k | 121.8k / 126.0k / 1 |
| GI 辐照度（画面平均） | 0.0268 | **0.0318（+19%）** |
| 画面线性亮度 | 0.0468 | **0.0497（+6%）** |
| 平均 `E_ind`（就绪 cell） | 0.112 | 0.169（+51%） |
| 收敛：1200 → 2400 帧画面变化 | +0.9% | +0.2% |
| 静止稳态整帧 / GI 耗时 | 27.8 / 4.52 ms | 27.0 / 4.05 ms |

结论：

1. **诞生限速是 Q2（多次反弹不足）与 Q3（收敛慢）的主要原因之一**，而且放开后静止稳态不增加耗时（诞生排空后空闲 lane 早退）。限速原本是为了运动时省精确查询（注释：平滑走动 75% 的帧 0 ms），**运动时的成本未测**。
2. **一半诞生出来的 cell 是 void**（精确查询没打到几何），放开后缓存占用到 95%：cell 在空气中被创建（查询抖动 ±0.5 cell、相邻 LOD 回退等），浪费容量与诞生预算。大场景会撞容量。
3. GI 辐照度 +19% 还不足以补齐主厅间接漫反射 0.66–0.80 的缺口，剩余部分要在 R4 重跑分量对账后再分（更新速率、反弹射线数、void）。

### 10.3 对路线的影响

- R2（局部光）可以先做最小改动：提高 `RESTIR_DI_DIRECT_MAX_LIGHTS` 并实测画质 / 耗时，再看是否需要更大的分档改造。
- R4（表面缓存）的第一步改为：诞生策略（静止也按需诞生、运动时按预算）+ 减少 void cell；测运动成本与分量对账后，再决定更新速率与反弹射线数要不要动。
- 文档 / 注释漂移（Q11）已修：`domains/shading.md` 生产主链按源码重写；`GiRenderer`、`gi_surface_cache.ts`、`SssrRuntime`、`GlobalIlluminationSettings` 注释与代码对齐。
- 2026-12-10 下午：本节把 R2 / R4 拆成小步、逐步跑对账的做法已由 §8 模块路线替代。

### 10.4 R2a：局部光直接路径阈值 2 → 8（2026-12-10，用户批准调整后的路线）

改动：`RESTIR_DI_DIRECT_MAX_LIGHTS` 2 → 8；`RendererCore` 管线预热分桶原来写死 `<= 2` / `> 16`，改为引用同一组常数（不改会预热错管线）。直接路径按像素簇范围逐盏循环，无数量上限，不会丢灯。

测量：lighting-parity，1080p，GTX 1650 Ti，GI `quality`，GPU P50（24 帧）；6 / 8 盏为探针临时加的点光（投影，强度 3）。探针 `.local/probe/r2a-probe.mjs`，数据 `r2a-t2.json` / `r2a-t8.json`。

| 可见局部光 | hall 整帧 阈值 2 → 8（ms） | corridor 整帧 阈值 2 → 8（ms） |
| ---: | ---: | ---: |
| 0 / 1 / 2 | 14.6 / 15.8 / 16.8 → 不变（±0.3） | 12.1 / 13.6 / 15.0 → 不变 |
| 3 | 23.0 → **17.5（−5.5）** | 22.8 → **15.8（−7.1）** |
| 4（场景原样） | 27.6 → **18.7（−9.0）** | 26.2 → **18.1（−8.2）** |
| 6 | 30.9 → **20.9（−10.0）** | 27.4 → **20.3（−7.1）** |
| 8 | 32.6 → **23.2（−9.4）** | 28.1 → **21.9（−6.3）** |

- 直接路径约 1.0 ms / 盏（hall 0.97、corridor 1.07）；ReSTIR Mode B 3 盏起 7.7–9.9 ms，之后约 0.35–0.85 ms / 盏。8 盏时直接路径仍省 6–9 ms；按斜率外推交叉点约 15–20 盏，8 是保守值，没有测更多光。
- 画质（`component-ledger.mjs --poses hall,corridor`，`.local/diagnostics/ledger-20261210-061926/`）：局部直接光 / Cycles hall 0.89 → **0.92**，corridor 0.90 → **0.94**，更接近真值（直接路径无 ReSTIR 噪声与降噪偏差）。改前数字取自附录 A（同一局部光代码，pose settle 2400）；本次 pose settle 用默认 480，GI 未完全收敛（闭合 1.02–1.04、漂移 1.015–1.02），所以只比较局部光项（direct-only、太阳关闭，与 GI 收敛无关），diffInd / 合计不可比。
- gi-lab smoke 门禁：FAIL 项与 720p 时相同（`s-redwall-gate` 时域 / 阴影，`pg-l3-sun-shadow-edge` 太阳阴影锯齿），都与局部光无关；1080p 下像素类数值变大属阈值未重标定。门禁耗时 250 s，超出 120 s 预算（1080p 所致，待用户定预算）。
- 剩余：4 盏光 hall 仍 18.7 ms，超出 16.7 ms；0 盏光底座已有 14.6 ms（其中 GI 4.6 ms），整帧性能缺口主要已不在局部光。直接路径 ~1 ms / 盏在 1080p 下仍偏贵（LTC + 局部 VSM + 接触阴影），列入 R2 后续。

### 10.5 R4a 测量：诞生不限速时的运动成本与缓存容量（2026-12-10，未改代码）

探针 `.local/probe/r4a-motion.mjs`（数据 `r4a-motion-base.json` / `r4a-motion-full.json`）：每臂新页面，hall 静止 600 帧，然后 hall → floor → shafts → atrium → glass → corridor → hall 每段 120 帧平滑移动，最后 hall 原地 ±70° 甩镜 120 帧；每段移动中抓 24 帧 GPU 时间（mean / p95），每段结束读回缓存状态。`full` = `gi.surface-cache-birth` 反事实（诞生不限速）。

| | 基线（限速） | 不限速 |
| --- | ---: | ---: |
| 移动段整帧 mean（ms） | 21.3–24.4 | 20.7–23.8（每段低 0.3–0.8） |
| 甩镜整帧 mean / p95（ms） | 23.6 / 26.9 | 21.9 / 24.0 |
| `GI/screen probe setup` mean（ms） | 3.8–5.9 | 3.6–5.1 |
| `GI/world cache update` mean（ms） | 0.50–0.54 | 0.48–0.54 |
| 全程结束：未诞生 / 就绪 / void | 132,757 / 39,711 / 37,760 | **0 / 126,936 / 134,836** |
| 缓存占用（容量 262,144） | 80% | **99.9%** |

结论：

1. **运动成本可以接受**：不限速在运动中不增加耗时，反而略低（诞生队列早早排空，基线的 `GI/world birth query` 0.2 ms 段消失；屏幕探针命中就绪 cell 更多，setup 略省）。限速原本要省的运动成本在本场景不存在。
2. **容量不可接受**：一个 20 × 10 m 的场景就把哈希表占满（99.9%），其中 **51% 是 void**。基线虽只有 80%，但那 15 万个「未诞生」cell 同样占着键位，只是从未产出光照。`lookup_or_create` 只线性探测 8 格，表满后新表面拿不到 cell，大场景会直接失效。
3. **void 同时是画质问题**：被查询的 void cell 每帧刷新寿命、永不回收；命中 void 的世界射线返回 `ready = false`，等同未知。void 是诞生精确射线（沿 −n、半跨度 min(0.9 s, 0.55 m)）未命中、命中 Unknown 或命中动态实例的结果；在本场景（全是静态盒子和球）比例这么高，说明大部分 void 很可能是假的（cell 建在空气里，或精确查询漏判），会直接切断多次反弹。
4. 因此 R4a 不能只放开限速：**先查清 void 的成因**（命中码 miss / unknown / dynamic 的分布、void cell 到最近几何的距离、由哪类查询创建），再决定「放开诞生 + 修 void 来源 + void 回收 / 不占键位」的组合。

### 10.6 R4a 测量：void 的成因（2026-12-10，只读探针，未改代码）

探针 `.local/probe/r4a-void.mjs full hall`（数据 `r4a-void-full-hall.json`）：诞生不限速，hall 静止 1200 帧后读回全部 cell 的位置 / 法线 / 状态；在 CPU 上用全部可见网格（含 `castShadow = false` 的玻璃、灯牌）建 BVH，对每个 cell 复算诞生射线（原点 p + n·h，沿 −n，跨度 2h，h = min(0.9 s, 0.55)），并测沿 ±n 到最近表面的距离。

| 状态 | 数量 | CPU 复算诞生射线命中 | 到最近表面的距离（沿 ±n） |
| --- | ---: | ---: | --- |
| ready | 119,988 | 100% | 全部 ≤ 0.12 m（约一半在表面外侧、一半在实体内侧） |
| void | 123,733 | **0.3%** | 99% 在 0.12–1.2 m：外侧 56k、内侧 72k，峰值 0.12–0.45 m；1,249 个两侧 1.2 m 内都没有表面 |

结论：

1. **GPU 精确查询没有问题**：void cell 的 CPU 复算也几乎全部未命中，void 判定是对的。问题出在 **cell 建在离表面太远的地方**：LOD 0（s = 0.125 m）诞生射线只能覆盖表面两侧 0.1125 m，而 void cell 都在 0.12 m 以外。
2. **来源是查询端的「退一步重试」**：GI 屏幕探针世界追踪、表面缓存反弹、SSSR Mirror SDF 三处，SDF 命中后先在命中点（SDF 停在表面外约 0.06 m / 粗层 0.20 m）查一次，未就绪就再查 `p − 0.06 n`、`p − 0.20 n`（SSSR 是 `± 0.06 n`）。`gi_world_radiance` 每次都 `lookup_or_create`，所以**一次命中最多建 3 个 cell**，键按 3D 格子量化，沿法线错开的点落进不同的键；离表面超过 0.1125 m 的那些诞生即 void。ready cell 一半在实体内侧（来自 −0.06 / −0.20 那次），也印证了这一点。
3. **void 不会被回收**：被查询的 void 每帧续命（本次 24k 个 void 仍被查询）；重试链每帧都会再去查它们，占键位、浪费诞生预算，还让那条射线拿不到光照。
4. 文档漂移：`GI_SURFACE_CACHE_D0` 代码为 6 m，GI 表面缓存设计 §3 写的是 4 m。

修复方向（待用户选）：命中点先按命中层级的停距投回表面，只在投回后的位置 `lookup_or_create` 一次；重试改为只读查找（不建 cell）；void 被查询时不续命。预期 void 接近 0、占用约减半，然后再放开诞生限速，并复测 GI 能量与收敛。

### 10.7 R4a 落地（2026-12-10，用户批准）

改动（`gi_world_trace.ts`、`gi_surface_cache.ts`、`gi_screen_probe.ts`、`sssr_intersect.ts`、`GiSurfaceCache.ts`）：

1. **建 cell 只在表面上**：`GiWorldHit` 新增 `standoff`（命中停距）与 `fine_level`；`gi_world_hit_cache_point` 给出表面上的建键点：精细层命中按停距投回；粗层（0.5 m）命中在精细窗口内用精细场最多 4 次投影修正，精细场证明附近无表面则只读，在精细窗口外则「宽诞生」。法线一律朝向来射方向（薄板上 SDF 梯度可能顺着射线）。`−0.20 m` 回退删除，`±0.06 m` 回退改为只读（`gi_world_radiance_lookup` / `_bilinear_lookup`）。
2. **宽诞生**（life 字 bit 19）：粗层命中在精细窗口外时建 cell，按 ≥ LOD 2（0.5 m）建键（与粗层精度一致，避免一块表面收集多个细键）；诞生射线 ±0.55 m，只接受正面命中；只有命中面法线一致（cos > 0.9）且位移 ≤ min(cell, 0.25 m) 时才把 cell 挪到精确表面。无条件挪动实测把 cell 挪过 0.2–0.3 m 薄板与被埋的接触面，floor 北墙窗上檐间接漫反射 3.3×、北侧天花板 2.2×。
3. **寿命**：void 最多 48 步、查询不续命；`GI_SURFACE_CACHE_LIFE` 2400 → 480（跟随相机的 LOD 键副本此前 1440 帧一个都不淘汰）。
4. **诞生不再限速**：冷启动后每步统一 512（移动 / 静止 / 瞬移相同），删除旧的 128–192 / 8 分档摊销。

消融（floor，间接漫反射 / Cycles）：宽诞生改只读 0.54（粗层命中携带大量真实能量，不能丢）；宽诞生不挪 0.80；无条件挪 1.26；受限挪 + 粗键 0.88。诞生预算压到每步 4 时窗上檐仍 1.84 → 冲高来自 cell 位置而不是诞生速度。

结果（lighting-parity 1080p，GTX 1650 Ti）：

| | R4a 前 | R4a 后 |
| --- | ---: | ---: |
| hall 静止 2400 帧：void / 占用 | 2.2 万 / 80%（另有 15 万未诞生） | 约 1–3 千 / 约 20–22% |
| 走完 6 机位 + 甩镜：占用 / void | 80%（13 万未诞生） | 51% / 1.8 千（宽诞生 cell 约 9 千） |
| 移动段整帧 mean / 甩镜 p95（ms） | 21.3–24.4 / 26.9 | 19.9–21.6 / 22.8 |
| `GI/world birth query` | 0.2 ms（偶发） | 约 0.2 ms |

分量对账（6 机位，pose settle 2400，`.local/diagnostics/ledger-20261210-083039/`），间接漫反射 / 合计：hall 0.80 → **0.87** / 0.82 → 0.85；floor 0.67 → **0.81** / 0.79 → 0.87；shafts 0.69 → **0.85** / 0.88 → 0.92；atrium 0.66 → 0.66 / 0.84 → 0.83（漂移 0.89，未收敛）；corridor 1.08 → 1.09；glass 1.04 → 1.06。间接镜面 shafts 0.73 → 0.96、floor 0.63 → 0.71，其余持平。

注意：同一代码 hall + floor 两机位单独跑为 hall 0.95、floor 0.88，与 6 机位连跑相差 7–8%（同一页面连续切机位，缓存状态与诞生顺序不同）。对账的跑间波动需要单独量化，在那之前 ±0.08 以内的变化不算结论。

gi-lab smoke：失败项与改前完全相同，数值一致到小数点后 3 位（smoke 位姿的时域误差全部归 `direct-lag`，不含 T1 物理位姿），255 s，在 300 s 预算内。S3–S5 的 GI 侧变化需跑 gi-lab 全量（含 8 个 T1 位姿）确认。

剩余：atrium 间接漫反射 0.66 未改善且不收敛；北墙窗上檐仍 1.2–1.3×；GI 单元测试 75 / 76（失败项 `PrevLitHistory` 改前即失败）。

### 10.8 M0 测试提速（2026-12-10，用户批准模块路线后执行）

**改动**（生产画面不变）：

1. **分项输出（C0）**：`opaqueDeferredEnvGiWgsl` 增加 Capture-only 变体（profile `lightingTerms`，由 `engine/src/devtools/LightingTermsCapture.ts` 打开，ECP `visual.set_lighting_terms`）。变体在合成画面的同一批语句旁记下 `emit / sun / local（含折叠矩形光）/ diffInd / specInd` 和合成自身的合计，写入 48 B / 像素的存储缓冲区（f16，group 0 binding 12）；ECP 读回通道 `term_emit`、`term_sun`、`term_local`、`term_diff_ind`、`term_spec_ind`、`term_total`。生产变体逐字节不变：576 种 profile 组合（太阳 / GI / 反射 / AO / 阴影 / 涂层 / 半透 / 填充光 / 调试视图 / f16）的 WGSL 哈希与改动前一致；生产路径每帧只多一次布尔读取。
2. **对账**（`component-ledger.mjs`）：每机位新页面冷启动；一帧全光照读分项，不再切诊断模式、不再关太阳；输出 `closure`、`displayOverTotal`、`drift`；`--engine-only` 只抓引擎。`component-ledger.py` 读新分项并排除合成不负责的像素（背景、非延迟分箱，约 4%）。
3. **快检集** `tools/diagnostics/quick/run.mjs`：`terms`、`converge`、`noise`、`cells`、`timing`、`motion`（来源 `.local/probe/` 的 R0–R4a 探针）；`--override` 打开 Capture-only 开关做 A/B。开关约定写进 `CaptureOverrides.ts` 头注释与 [诊断工具说明](../../tools/diagnostics/README.md) §4.3：`revert.<模块>-<改动>`，打开 = 改动前路径。
4. ECP 旧的 G-Buffer 重建通道（`indirect_diffuse` 等）对账已不再使用；`tools/audit/` 的历史脚本仍引用，未删除。

**验收**（lighting-parity 1080p，GTX 1650 Ti，`.local/diagnostics/ledger-20261210-102440/`，每机位冷启动收敛 2400 帧）：

| 退出条件 | 结果 |
| --- | --- |
| 闭合 ≤ 0.1% | 引擎 1.0000–1.0002（6 机位）；Cycles 0.998–1.006 ✅ |
| 画面差 ≤ 1/255、DeferredResolve +≤ 0.1 ms | 生产 WGSL 逐字节相同，画面与耗时不可能变化 ✅ |
| 连跑两次各项差 ≤ 0.01 | hall / floor 两次冷启动：sun、local、emit 完全相同；diffInd 差 0.002 / 0.007；合计差 0.003 / 0.010；**specInd 差 0.020 / 0.022 ❌** |

specInd 的跑间差不是工具噪声：同一次运行中逐帧变化 ≤ 0.3%（`quick/run.mjs noise`，floor，16 帧），4 帧平均后 ≤ 0.1%；差异来自冷启动 2400 帧后反射 / GI 的状态本身（floor 每 240 帧还在涨 0.5–0.7%）。旧对账 hall / floor 7–8% 的跑间差（同页连跑）已经消失。

**新口径下的对账**（引擎 / Cycles）：

| 机位 | 太阳 | 局部光 | 间接漫反射 | 间接镜面 | 自发光 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| hall | 0.97 | 0.94 | 0.86 | 0.71 | 1.01 | 0.87 |
| floor | 1.07 | 1.10 | **0.73** | **0.61** | — | 0.81 |
| shafts | 1.00 | 1.00 | **0.74** | 0.72 | — | 0.86 |
| corridor | — | 0.95 | 1.05 | 0.84 | 1.00 | 0.99 |
| atrium | 1.00 | 0.88 | **0.69** | **0.49** | — | 0.83 |
| glass | — | 0.97 | 1.06 | 0.95 | — | 1.00 |

与 §10.7（同一份 R4a 代码、旧口径）相比：floor 间接漫反射 0.81 → 0.73、shafts 0.85 → 0.74。旧口径的同页连跑让后面的机位继承了前面机位已经长好的缓存（额外收敛时间），并且测的是 TAA 之后的画面；新口径每个机位独立、测合成本身。M1 以新口径为准。

**新发现**：

1. **Q12 合成之后画面整体暗 3.4–4.4%**：6 机位 `linear_hdr` / `term_total` = 0.956–0.966，GI 收敛后（drift ≤ 1.005）仍在，各深度段大致相同，关大气透视不变。比值图在墙面上呈 GI 状的低频斑块。旧口径的每一项因此都被低估约 4%。归属待查（环境合成里的雾 / TAA 截断偏差），列入 M1 / M2 前的归因。
2. **Q13 ECP `pre_taa_hdr` 不可信**：读的是帧图临时纹理，帧结束后已被复用：逐帧变化 0.04%（分项逐帧 2.5%）、与 `linear_hdr` 差 0.6%。`NativeSurface` 的 HDR 目标同理（读回几乎全 0）。产品目录已标注；需要上一帧合成用 `term_total`。
3. **Q14** lighting-parity `?sky=0` 启动即 GPUValidationError（在分项开关打开之前）。
4. **对 M1 的提示**：atrium 间接漫反射 240 帧时已到 2400 帧值的 97%（`converge`），atrium 的 0.69 主要是能量不足，不是收敛慢；floor 在 2400 帧时仍每 240 帧涨 0.5–0.7%，才是收敛慢的机位。

已跑：engine `tsc --noEmit`；`node tools/test-node.mjs --strict engine/tests/unit/ecp-preset-and-bridge.test.mjs`（5 / 5）；WGSL 哈希对照；6 机位对账 1 次；hall / floor 冷启动复跑 1 次；6 个快检各 1 次。未跑：`diag:smoke` 与 gi-lab 全量（生产着色器逐字节不变、只改诊断工具链，V3 大考时统一跑）。

### 10.9 M1 落地与验收结果（2026-12-11）

详细过程与否决方案见[工作线日志](../workstreams/gi-lab-full-test-log.md)。核心落地项（共保留 15 个 `revert.gi-*` 归因回退开关，全部临时 `diag.gi-*` 开关已剥离）：

1. **几何与直接光基底**：`geometry_source_decode_v5.ts` 对齐 `ResidentClusterPage` 的 8 B / 12 B / 24 B 重排 AoS 属性步长，修复纹理网格（木地板、大理石、砖墙）出生 UV 读错；表面缓存接入与屏幕一致的太阳 VSM 深度图集采样（含预热编译防冷启动混合可见度）及统一局部光衰减 `light_attenuation.ts`。
2. **屏幕探针无偏化（F2–F6）**：屏幕命中经 `PrevLitHistory` alpha 传递与视角无关漫反射占比（剔除朝相机的太阳高光与环境反射，F2）、移除有偏亮值硬截断（F3）、半分辨率 GI 按几何法线处精确线性辐照度 $4(\mathbf{l}_1\cdot\mathbf{n})$ 重标 Geomerics 重建（F4）、Stage 1B 浮雕收集修正为均匀半球编码 $(l_0, \frac{1}{2}l_0\mathbf{n})$（F5）、命中未就绪 cell 时回退同平面 $2\times 2$ 就绪邻格（F6）、Pass 3C SH 空间滤波由整点剔除改为 $C^0$ 连续亮度钳制。
3. **队列分槽、周期寿命悬崖与时域收敛**：静止步启用 $K=4$ 分层反弹射线与 8,192 更新预算；队列按屏幕直接请求位 `DIRECT_BIT` / `WAS_DIRECT_BIT` 优先装填一跳并允许溢出复用空闲 `t2` 槽（步长 `25u`）；初始收敛期 `stillSteps < 140` 开放多跳反弹建 cell 补齐 `atrium` 背向三跳地面，稳态与运动帧锁回一跳建 cell，`E_ind` 窗口 `8 -> 20` 在 `stillSteps 92..140` 线性无偏爬坡；新增 `CAMERA_STILL_BIT`（`stillSteps >= 64`）与 `VOID_HOLD_BIT`（`stillSteps >= 160`）消除 480 步只读 cell 集体驱逐悬崖与 48 步 `VOID` 重生粗层漏光脉冲（移动帧立即释放）。

| 退出条件（1920×1080） | 实测结果 |
| --- | --- |
| 主厅四机位 `giSplit.giInputOverCycles >= 0.95`（`poseSettle = 600`，`.local/diagnostics/ledger-20261211-061813/`） | `hall` **1.1168**（对称 1.0473，`diffInd` 1.0145，北墙窗上檐 `diffInd` 1.31×）、`floor` **1.1685**（对称 1.1308，`diffInd` 1.1065）、`shafts` **0.9892**（对称 0.9444，`diffInd` 0.9195）、`atrium` **0.9500**（对称 0.8980，合成乘数 0.9011，`diffInd` 0.8561）；闭合 `1.00001–1.00013` ✅ |
| `converge` `floor` / `atrium` `frameTo99 <= 300` 且 `converged = true`（600 帧） | `floor`：`frameTo99 = 300`、`tailRise240 = +0.0050`、`converged = true`；`atrium`：`frameTo99 = 120`、`tailRise240 = -0.0004`、`converged = true`（`.local/tmp/m1l2-conv-*.json`）✅ |
| 运动耗时与缓存占用不回退；静止闪烁不退化 | `motion` `whip ±70°` 均值 **21.100 ms**（基线 21.297 ms）、7 段均值 20.99 ms，终点占用 **46.27%**（`<= 55%`，基线 52.24%）；`noise` `floor` `term_diff_ind` **0.01271**（基线 0.0127–0.0130）✅ |
| V0 静态 / 单测 & V2 `diag:smoke`（`<= 300 s`） | `typecheck` 0、`build:test` 0、Naga 39 真实变体全过、10 个相关单测 `50/50 PASS`、`check-docs` PASS；`diag:smoke` **219.3 s**（白炉与 `redwall@f15-settled` PASS，无新增回归）✅ |

### 10.10 M2 合成层 C1 + C3 落地与验收结果（2026-12-11）

详细过程见[工作线日志](../workstreams/gi-lab-full-test-log.md)。核心落地项（共新增 3 个 `revert.comp-*` 归因回退开关：`revert.comp-single-ao`、`revert.comp-single-diff`、`revert.comp-dielectric-energy`）：

1. **C1 单次遮蔽与短程 AO 激活**：修复 `GlobalIlluminationSettings.ts` 原 `shortRangeAoRadiusMeters = 1.2 m > radiusMeters = 1.0 m` 导致短程 AO 收窄恒不生效的死代码，默认改为 `shortRangeAoRadiusMeters: 0.35 m`、`contactOcclusion: 0`（同步 `RendererCore.ts`、`FrameProgramLowering.ts`、`examples/modules/gi-lab/panel.ts`）；`opaque_deferred_lighting.ts` 与 `native_surface.ts` 对 GI 漫反射统一采用单次 `min(mat_occ, mix(1.0, ao_screen, contact_strength))`，消除光线追踪 GI 上的 `1.457 m` 房间级 XeGTAO 二次压暗与材质遮蔽双乘。
2. **C1 半金属漫反射介电界面能量校准**：`mat_diffuse = base * (1 - metallic)` 已剔除金属导体份额，底层漫反射在 `environment_dfg_multi_scatter` 中改为仅按上覆介电界面 `diff_f0 = min(mat_f0, vec3f(0.04))` 衰减，消除导体菲涅耳二次扣减（`Clearcoat paint sphere` `metallic = 0.55` 合成乘数由 `0.5085` 升至 `0.8676`，Cycles `0.848`；白炉 T3 能量守恒 `PASS`）。
3. **C3 `diffInd` 单一来源与 LDS 细边兜底**：GI 激活时删除合成层 `diffInd` 上的 `34..40 m` 远距淡出与 `gi_sky` 天空 IBL 回退混合（`gi_weight >= 0.9999` 时跳过 `environment_diffuse` 贴图采样，`hall` `Opaque deferred/GI & environment` `p50` 由 `1.708 ms` 降至 `1.644 ms`）；`deferred_upsample_half_gi` 对 `2×2` 双线性落空的 1 px 亚像素轮廓回退扫描已加载的 `6×6` workgroup LDS 邻域（0 额外全局内存读取）；前向透明 `forwardGi` 保持隔离留待 M6 C4。同时修复 `tools/diagnostics/quick/run.mjs` `terms` 子命令漏传 `--override` 的缺陷。

| 退出条件（1920×1080） | 实测结果 |
| --- | --- |
| 分项闭合 `closure.engine <= 0.1%` | 主厅四机位 `1.000008–1.000123`（`<= 0.013%`），`corridor 1.000158`、`glass 1.000191`（均 `<= 0.019%`）✅ |
| 主厅四机位合成乘数对标 `compositionFactor / cyclesColorOverAlbedo ∈ [0.98, 1.02]`（`.local/diagnostics/ledger-20261211-073945/`，`poseSettle = 600`） | `hall` `0.9412 / 0.9381` = **1.0033**（`diffInd` `1.0145 → 1.0387`）、`floor` `0.9710 / 0.9678` = **1.0033**（`diffInd` `1.1065 → 1.1607`）、`shafts` `0.9616 / 0.9553` = **1.0066**（`diffInd` `0.9195 → 0.9622`）、`atrium` `0.9432 / 0.9461` = **0.9970**（`diffInd` `0.8559 → 0.8814`，剩余 `-1.9%` 来自 M1 对称 GI 辐照度 `0.8842`，留待 V3 复核）✅ |
| `corridor` / `glass` 不退化 & 合成耗时不回退 | V1 `terms` 同口径 A/B（`settle = 600`）：`corridor` `local +2.41%`、`diffInd +6.08%`、`emit 0.00%`，`glass` `local +1.38%`、`diffInd +4.34%`、`emit 0.00%`；`hall` DeferredResolve `p50` **1.644 ms**（M1 `1.708 ms`）✅ |
| V0 静态 / 单测 & V2 `diag:smoke`（`<= 300 s`） | `typecheck` 0、`build:test` 0、Naga `50/50` 变体全过、相关单测全过、`check-docs` PASS；`diag:smoke` **219.2 s**（`pg-t3-white-furnace` 白炉能量守恒与 `redwall@f15-settled` PASS，无新增回归）✅ |

### 10.11 M3 直接光与动态阴影缺陷落地与验收结果（2026-12-11）

详细过程见[工作线日志](../workstreams/gi-lab-full-test-log.md)。核心落地项（共新增 5 个 `revert.*` 归因回退开关：`revert.direct-local-vsm-normal-bias`、`revert.direct-local-pcss-umbra`、`revert.vsm-requested-dirty-priority`、`revert.vsm-local-dynamic-invalidation`、`revert.taa-shadow-shift-unlock`）：

1. **Q9 局部光穿墙抑制（`vsm_local_sampling.ts`、`native_local_lighting.ts`、`opaque_deferred_lighting.ts`，开关 `revert.direct-local-vsm-normal-bias`）**：原局部光 VSM 法线偏移按固定 `world_texel * bias_scale` 推离接收面，掠射或背光墙根处偏移矢量穿入 `0.15–0.22 m` 薄墙受光侧。改为 Holbert $\sin\theta$ 斜率缩放 `bias_world = world_texel * bias_scale * (0.35 + 0.85 * sqrt(max(1 - ndl^2, 0)))` 叠加强度受控的沿光程 `0.35 * world_texel` 偏移，`Hall north wall low` 局部光 / Cycles 由 M2 的 `1.483×`（`floor`）/ `1.341×`（`shafts`）压至 **`1.096×` / `1.063×`**（远低于 `<= 1.20` 门限）。
2. **局部光少光直接路径成本削减（`vsm_local_sampling.ts`、`opaque_deferred_lighting.ts`，开关 `revert.direct-local-pcss-umbra`）**：局部光软阴影 PCSS 阻塞搜索加入中心纹素验证与本影包络提前退出（`blocker_count >= 3.5` 且中心深度被遮挡时跳过后续 4 次硬件比较采样），并将 `deferred_rt0.a` 与 `ao_visibility` 推迟至确认存在有效直射光或首盏未全遮挡局部光时按需读取；同口径 1080p A/B 实测 `Opaque deferred/local lights & VSM` 在 `hall` / `floor` / `shafts` 分别下降 **`3.562 → 3.222 ms`（`-9.5%`）**、**`4.082 → 3.590 ms`（`-12.1%`）**、**`4.630 → 4.271 ms`（`-7.8%`）**。
3. **Q10 / S1 太阳阴影靶场校准与动态遮挡急甩粗页退化根治（`EcpAuditReadback.ts`、`RendererCore.ts`、`ViewRenderState.ts`、`surface.mjs`、`t0-analytic-shadow.mjs`、`vsm_allocate_pages.ts`、`vsm_caster_invalidation.ts`、`vsm_receiver_demand.ts`、`vsm_sampling_publication.ts`、`VsmSamplingPublicationPass.ts`，开关 `revert.vsm-requested-dirty-priority`）**：
   - 补齐 `inspectAuditProducts()` 的预 TAA 抖动投影矩阵 `jitteredProjectionMatrix` 用于深度反投影（消除斜向地面 `0.5–1.5 mm` 地下偏移造成的 `370,748 px` 伪自遮挡，同时保持 T1 Cycles 非抖动相机矩阵零缓存失效），并将 T0 解析射线起点偏移校准至 `depth32float` 量纲（`1e-4 + 2e-5 * dist`），`pg-l3-sun-shadow-edge` **32/32 位姿全部 `PASS`**。
   - 方向光 VSM `publish_dirty` 升级为 6 级调度（Tier 0 粗页 → Tier 1 请求态未提交新页 `reserved_0 == 0` → Tier 2 请求态跨帧等待页 `dirty_since < frameSerial` 及近距 `clip <= 2` → Tier 3 当帧重标脏请求页 → Tier 4 屏外积压 → Tier 5 分离态动态页），跳过空粗页请求，并对未发生全局 `depth_range` 扩张且当帧未进入清除队列（`(flags & 4u) == 0`）的已提交页保留 1 帧精细采样，彻底消除 `gi-lab` `s-redwall-gate@f15` 急甩时的 `24.87%` 粗页退化（`coarse: 0.24872 → 0`、`leakMaxComponentPx: 5010 → 0`、`jagTileMaxPx: 1.16 → 0.429`、`smearMaxComponentPx: 71067 → 28`）。
4. **动态物体 / 动态光源复杂多灯局部 VSM 与静止接收面 TAA 解锁（`RendererCore.ts`、`LocalVsmDirector.ts`、`LocalVsmResources.ts`、`LocalVsmPass.ts`、`vsm_local_allocate.ts`、`vsm_local_demand.ts`、`NativeTaaRuntime.ts`，开关 `revert.vsm-local-dynamic-invalidation`、`revert.taa-shadow-shift-unlock`）**：将 `encodeFields()` 与 `casterRevision++` 前移至 `LocalVsmDirector.prepare()` 之前实现 **0 帧延迟**响应；GPU 侧 `collect_caster_damages` + `aabb_overlaps_face_tile` 仅失效重叠面片并对未触及静态槽位原地推进版本号（稳态 0 原子访存），动态帧启用 `±4.5` 纹素边界膨胀与 `mip 3/4` 粗页预热，ReSTIR Mode B 动态光源限制 `M <= 4`；1.0x TAA 与 TSR 在 `static_lock` 路径检测 `hull_outside` 解锁静止接收面上的移动阴影残影。

| 退出条件（1920×1080） | 实测结果 |
| --- | --- |
| `pg-l3-sun-shadow-edge` 全量（`.local/diagnostics/pg-l3-sun-shadow-edge-20261211-104817/`） | **32 / 32 位姿全部 `PASS`**（含 8 个高速扫掠/静止位姿；`jagTileMaxPx <= 0.791 <= 1.0`、`offsetAbsP99Px <= 1 <= 2.5`、`leakMaxComponentPx = 0`）✅ |
| 北墙局部光穿墙 `Hall north wall low` `local` / Cycles `<= 1.20`（`.local/diagnostics/ledger-20261211-122058/`，`poseSettle = 600`） | `floor` **`1.096×`**（M2 `1.483×`，R0 `8.6×`）、`shafts` **`1.063×`**（M2 `1.341×`，R0 `7.3×`），闭合 `0.999995–1.000156 <= 0.1%`，其余 5 机位分项零退化 ✅ |
| 局部光直接路径耗时不回退（1080p 24 帧同口径 A/B） | `Opaque deferred/local lights & VSM`：`hall` **`3.562 → 3.222 ms`（`-9.5%`）**、`floor` **`4.082 → 3.590 ms`（`-12.1%`）**、`shafts` **`4.630 → 4.271 ms`（`-7.8%`）** ✅ |
| 动态物体多灯 `local-vsm` GPU Oracle & V2 `npm run diag:smoke`（`<= 300 s`） | `local-vsm` **PASS**（8 灯移物 0 帧延迟局部失效 `256` 页 / 保活 `349` 页，1080p 稳态 **`0.2968 ms <= 0.35 ms`**、动态 **`0.7974 ms <= 1.40 ms`**）；`diag:smoke` **全绿 PASS**（`pg-seed-gi-lab`、`pg-l3-sun-shadow-edge`、`pg-t3-white-furnace` 三用例全 PASS，耗时 **`217.7 s <= 300 s`**）✅ |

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
