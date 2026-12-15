---
id: performance/main-chain
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
---

# V6 主链基线

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。

## 1. V6 主链（无 GI）硬件实测基线（GTX 1650 Ti 4 GiB，1920×1080，DPR 1，Scale 1.0）

条件：Chrome Headless 156、NVIDIA Driver 581.42、i7-10750H，同资产原 Cooked Release，串行四腿 `A1→B1→B2→A2` ABBA，各腿 256 帧（自然往返 768 帧）。**注：本组数据采集于 4 GB 开发基准卡 GTX 1650 Ti（`192.0 GB/s`）；8 GB 桌面对照卡 RTX 2060 SUPER（`448.0 GB/s`）按账本双卡物理规格独立核算 Roofline 效率。**

### 1.1 各模块累计收益摘要

| 阶段 | 测试场景与条件 | 核心实测变化（GPU Production Union / Span） | 显存 / Pass 变化 |
| :--- | :--- | :--- | :--- |
| **M1**（Native TAA + `rg32uint` Seed + Present 融合 + 6 阶段晴空） | Bistro / Dungeon 静态（256 帧 ABBA） | Bistro P50 `23.07 → 19.33 ms`（`-16.2%`）；Dungeon `19.43 → 15.60 ms`（`-19.7%`）；动态太阳 P99 `18.22 → 5.90 ms`（`-67.6%`） | 活跃资源 `-123.6 MiB`，每帧 `-14` Pass |
| **M3**（VG 法线锥 + LDS 微剔除 + 共享 `FrameInstances`） | VG 压力（4096+96 实例）/ Bistro / Dungeon | VG 压力整帧 `-6.93%`（VG 子系统 `-36.67%`）；Bistro CPU `-14.85%`、Dungeon CPU `-29.04%` | VG 缓冲 Bistro `-54.3 MiB`、压力 `-174.8 MiB`，`-8~23` Pass |
| **M2**（`rgba16float` 方向光 + Surface DCE/LDS + VT 4-word） | Bistro / Dungeon 静态（256 帧 ABBA） | Bistro Union P50 `18.19 → 16.09 ms`（`-11.5%`，Scope 193 `-17.4%` / 299 `-35.9%`）；Dungeon `14.58 → 13.27 ms`（`-9.0%`） | FrameGraph 瞬态峰值 `-15.82 MiB` |
| **M5**（SSSR quarter-rate + Performance AO + Weather 单端点） | Bistro / Dungeon 运动（192 帧 ABBA） | Bistro P50 `17.30 → 15.60 ms`（`-9.85%`）；Dungeon `14.16 → 11.73 ms`（`-17.1%`） | Weather 端点 `63.28 → 31.64 MiB` |
| **M4 + M6 收敛** | Bistro 768 帧自然往返 + 冷启动 | 固定 VG 发布重放 VSM prepare `5.31 → 1.84 ms`、raster `12.52 → 11.73 ms`；自然流送 P95 仍有 **`78.1–92.4 ms`**（峰值 `106.56 ms`）；冷启动首 GPU `20.5–24.9 s`、首完整材质 `38.5–45.7 s`、视角就绪 `53.9–61.0 s` | VT copy `-66.7%`（但冷收敛仍 `36–37 s`）；Bistro 账本峰值 `~794 MB`、Dungeon `~388 MB`，释放归零 |

### 1.2 稳态逐 Scope 硬件耗时分布（GTX 1650 Ti，1080p，M3/M6 短程实测参考）

- **Bistro（最终短程 `range-bistro-B2` 各 Scope 独立 P95，不直接相加）**：
  - `NativeSurface (193)`: **`6.42 ms`**（M3 阶段 P50 `7.41 ms`，占整帧 `~40.6%`）
  - `OpaqueDirectionalLightPass (299)`: **`1.57 ms`**（M3 P50 `2.10 ms`）
  - `NativeExecutionBins (186)`: `1.44 ms` · `VG Indexed Raster (255)`: `1.38 ms` · `VG First Traversal`: `0.92 ms`
  - `NativeTaaRuntime (304)`: `1.18 ms` · `XeGTAO Resolve + Temporal`: `0.72 + 0.72 ms` · `EnvironmentResolve (164)`: `0.52 ms`
  - `SurfacePresentPass (190)`: `0.39 ms` · `HZB Recovery`: `0.33 ms` · `SSSR (quarter-rate)`: `0.20 + 0.26 ms`
- **Dungeon（最终短程 `range-dungeon-B2` 各 Scope 独立 P95）**：
  - `SSSR`: `1.25 + 2.36 ms`（大面积光滑地面）· `NativeSurface`: `2.29 ms` · `NativeExecutionBins`: `1.31 ms`
  - `OpaqueDirectional`: `1.05 ms` · `NativeTaa`: `1.05 ms` · `XeGTAO Resolve + Temporal`: `0.46 + 0.59 ms`

## 2. V2 主线终版（`V2-W4A` `c58f9064`，2026-12-08）

条件：GTX 1650 Ti 4 GB、Chrome 158，1080p 输出，三场景全特效，0 报错，12/12 现役 GPU Oracle PASS。原始数据：`.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`。工作线原文见[历史](../history/workstreams/v2-extreme-performance.md)。

| 场景 / 档位 | 帧时间 | 相对渲染架构大重构 Wave 5（`f472d90a`） |
| --- | --- | --- |
| Warehouse `0.67×`（720p 内部 + TSR） | **16.089 ms / 60.85 FPS** | — （W3 → W4A `-1.178 ms`；TSR 全屏闪烁 `-43.7%`） |
| Warehouse `1.00×` | **25.790 ms / 38.59 FPS** | `30.425 → 25.790 ms`（`-4.635 ms`） |
| Bistro `1.00×` / `0.67×` | **14.367 / 9.377 ms** | `-3.055 / -2.774 ms` |
| Sponza `1.00×` / `0.67×` | **10.896 / 6.656 ms** | `-4.039 ms` / FPS `2.23×` |

主要收益来源：混合 Scheme 2B++（`SW_CLUSTER_MAX_EXTENT_PX = 16`、保留硬件索引光栅与插值器、`NativeExecutionBins` 4 B 空 / 一致瓦片头、`deferred_pack_mrt_fast`、VT 组缓存）、半分辨率 GI 与 SSSR（6×6 LDS）、GI 4×4 探针 LDS、几何遍历与路由融合、SW 光栅 21 VGPR 瘦身、`0.67× TSR` 平衡预设。

实机否决（不要再试，除非前提改变）：

| 方案 | 实测 | 原因 |
| --- | --- | --- |
| 纯 `MaterialDepth` 统一 VisBuffer | Bistro `+6.54 ms`、Sponza `+0.94 ms` | 大三角软件顶点拉取与重心插值慢于固定功能插值器 1.7–2.4×；`emit` 全局 `atomicLoad` 撞单 L2 缓存行；去索引丢失 80% 顶点缓存 |
| 单趟 `16×8` VRS | `+2.062 ms` | 寄存器溢出 |
| 独立 `AmbientFill` RenderPass | `+0.065 ms` | DRAM 读改写 |
| 全局 Mode A `wg_lights[32]` | `+0.436 ms` | — |
| 单线程 `2×1` SSSR | 72 VGPR 溢出 | 镜面 SDF 无上限膨胀 |
| `sw_raster_64` `wg_dirty_mask` / ContactAO 6×6 LDS / TAA `pack4x8unorm` | `+0.225` / `+0.036–0.090` / `+0.065–0.240 ms` | — |
| Spec A `128w`、Pass 2A 循环 `energyCompensation`、内联深层 BVH | `+0.21` / `+0.785` / `+0.51 ms` | — |
| `512 MiB` VT 池 | 4 GB 设备换页 | — |
| 非 VT 大三角扩展材质强踢 `8-chunk MicroVisAttr + Ext-Via-Vis`（Card G 方案 2 否决） | RTX 2060S `hall @ 1.0×` `NativeSurface/compute-3 = 1.0023 ms`（`+0.96 ms`，整帧 `14.42 ms`） | Nsight + RGA 实证非寄存器溢出（`69 VGPR / 0 B spill`）：20 次空 `(0,0,0)` `ExecuteIndirect` 触发 Dawn D3D12 校验+排空占 `0.4408 ms`，50.6 万清漆大三角脱离固定功能插值器并多一次 `64 B/px` DRAM 往返占 `0.5967 ms`；改走 `TileClosurePreAlloc (0.0868 ms / η=43.0%) + 16 B Extended-Sparse HW MRT (0.3294 ms / η=33.8%)` 并仅对 VT 核启用 `MicroVisAttr` 后，`compute-3` 降至 `0.0445 ms`（`-22.5×`） |
| 全屏 1080p 16-tap VBAO 硬塞 97 VGPR Pass 2B / 外置二次循环 `vbao_resolve_from_gi_hint`（Card H/M5 否决） | Pass 2B `+0.91–2.09 ms`（全屏内联）；`+0.0794 → +0.1333 ms @ 1470 MHz`（外置二次循环） | Nsight 实证全屏 1080p 16-tap 使 TU106 `pipe_xu` 达 `65.4%` 饱和且压垮 97 VGPR Pass 2B；改定超薄半分辨率独立 Pass（0 `inverseSqrt` + `2×2` Checkerboard，`0.2233 ms @ 1935 MHz`, `η = 18.8%`）+ Pass 2B 单循环复用 GI 6×6 LDS 权重（`+0.0575 ms`），合计 `0.2808 ms`（较旧 ContactAO 快 `41.5%`、较 XeGTAO 快 `5.0×`） |

## 3. Card G 主表面、稀疏闭包池与单核 VT 超压缩实测账（RTX 2060 SUPER `8 GiB`，2026-12-14）

条件：RTX 2060 SUPER（`448.0 GB/s`）、1920×1080、严格串行单 GPU；彻底退役全屏 `31.64 MiB RT3` 与 `40 B Scope 365`，全路径着色附件 `RT0..RT2 = 16 B <= 32 B` Core WebGPU。原始收据：`.local/diagnostics/roofline-audit-20261214-{094202,094248,094332}/`、`.local/diagnostics/compare-20261214-094523/`、`.local/validation/audit-shader-isa-card-g/shader-isa-report.json`。

| 维度 / 机位 | V3 冻结基线（`27f40099`） | Card G 终态（方案 2 收口） | 备注与 Roofline 效率 |
| --- | ---: | ---: | --- |
| `pg-lighting-parity / hall @ 1.0×` (`cmdP50 / unionP50`) | `12.9317 / — ms` | **`13.1534 / 12.9010 ms`** | `30 passes`、`cov = 1.00`、`storm = 0`；较方案 2 前 `14.42 ms` 降 **`-1.27 ms`** |
| `pg-lighting-parity / floor @ 1.0×` (`cmdP50 / unionP50`) | `13.3155 / — ms` | **`13.4943 / 13.2688 ms`** | `TileClosurePreAlloc = 0.0868 ms (η = 43.0%)`、`2B Fast+ExtSparse HW MRT = 0.3254 ms (η = 34.3%)` |
| `pg-lighting-parity / hall,floor @ 0.67× TSR` | `8.1198 / 8.2134 ms` | **`8.5012 / 8.5422 ms`** | `32 passes`、`cov = 1.00`、`storm = 0`；`2B HW MRT = 0.1597 / 0.1577 ms (η = 31.3%–31.7%)` |
| `1.0×` 300 帧连续甩头运动长尾（`--motion`） | `P50 14.09 / P99 15.70 ms`（`1.114×`） | **`P50 14.62 / P99 16.53 / Max 17.16 ms`** | **`tailStatus = PASS`**（`P99/P50 = 1.130 <= 1.85`、`Max/P50 = 1.173 <= 2.5`、`spikeExcess = 2.536 ms`） |
| `pg-lighting-parity @ 1.0×` 唯一物理显存（`Live / Peak`） | `503.86 / 505.70 MiB`（`NativeSurface 79.13 MiB`） | **`486.27 / 488.11 MiB`**（`NativeSurface 61.54 MiB`） | 净省 **`-17.59 MiB`**（非扩展场景全省 `31.64 MiB RT3`、`0 B` 闭包池） |
| 8-seed Cycles 6 机位观感（`displaySelfCheck 6/6 PASS`） | 均 `JOD 7.9865` / 均 `FLIP 0.2512` | 均 **`JOD 7.9920`** / 均 **`FLIP 0.2524`** | 零退化（`+0.005 JOD`）；`terms-check PASS (<= 0.0347%)`、`pg-t3-white-furnace 13/13 PASS` |
| `G.6b` 单核 `TV-MicroNTC + u16 Guided-BC7`（24 物理页） | 旧 `TryMode137CS 3.04 ms` / `72 MiB` 暂存 | **`0.5404 ms`** / **`2 MiB`** 环形暂存 | **`5.6×`** 提速、`p0PsnrDb = 42.57 dB`、`normalAngle = 0.3894°`、`FLIP = 0.0193`（`<0.10 = 99.98%`） |
| 全量 RGA ISA 审计 & 关闭态 `zero-tax` | 57/57 `0 B spill` · 7/7 `0 Pass / 0 B` | **63/63 `0 B spill`** · **7/7 `0 Pass / 0 B`** | 新增 `TileClosurePreAlloc (14 VGPR)`、`CompactMixed (19 VGPR)` 等 6 核全部 `0 B spill` |

## 4. Card H/M5 `Merged-CWBVH-8` 与半分辨率 `32-bit VBAO` 实测账（RTX 2060 SUPER `8 GiB`，解锁 `1935 MHz` Boost，2026-12-14）

条件：RTX 2060 SUPER（`448.0 GB/s`、`897.6 Gops/s` `pipe_xu`，已通过 NvPerf 解除锁频恢复 `1935 MHz` 正常 Boost）、1920×1080、严格串行单 GPU；彻底退役 `ContactAoPass` 与 7 个 `XeGtao*` 死 Pass。原始收据：`.local/diagnostics/roofline-abba-20261214-144042/`、`.local/diagnostics/roofline-audit-20261214-{144226,144322,144410}/`、`.local/diagnostics/roofline-zero-tax-20261214-140831/`、`.local/diagnostics/compare-20261214-141143/`。

| 维度 / 机位 | Card G 终态（`f4869570`） | **Card H/M5 终态（`1935 MHz` Boost）** | 备注与 Roofline 效率 |
| --- | ---: | ---: | --- |
| AO 子系统总耗时（`hall @ 1.0×` ABBA `ao=false→true`） | `ContactAoPass 0.48 ms`（旧 XeGTAO `1.396 ms`） | **`0.2808 ms`**（半屏 `VBAO 0.2233` + Pass 2B `+0.0575 ms`） | 较 ContactAO **-41.5%**、较 XeGTAO **5.0×**；`livePassCount 30 → 29`；`VBAO η = 18.8%` |
| `pg-lighting-parity / hall,floor,atrium @ 1.0×` (`cmdP50 / unionP50`) | `13.15 / 12.90` · `13.49 / 13.27` · `—` ms | **`13.52 / 13.28` · `13.81 / 13.59` · `13.91 / 13.67` ms** | `29 passes`、`cov = 1.00`、`storm = 0`；`VBAO = 0.216–0.227 ms (η = 18.3–19.3%)`、`Pass 2B = 0.970–1.159 ms (η = 15.2–18.1%)` |
| `pg-lighting-parity / hall,floor,atrium @ 0.67× TSR` (`cmdP50 / unionP50`) | `8.50` · `8.54` · `—` ms | **`8.55 / 8.33` · `8.59 / 8.39` · `8.79 / 8.50` ms** | `31 passes`（`-1 Pass`）、`cov = 1.00`、`storm = 0`；`VBAO = 0.104–0.119 ms (η = 15.8–18.0%)` |
| `1.0×` 300 帧连续甩头运动长尾（`--motion`） | `hall P50 14.62 / P99 16.53 / Max 17.16 ms`（`1.173×`） | **`hall P50 14.69 / P99 16.75 / Max 16.85 ms`**（`floor P50 15.45 / P99 17.20 / Max 18.32 ms`） | 双机位 **`tailStatus = PASS`**（`hall P99/P50 = 1.140 / Max/P50 = 1.147` 优于 Card G） |
| `Merged-CWBVH-8`（262k 射线 / 64 实例 / 73,728 三角，`1935 MHz`） | `WG=1` 遗留 | **`shadowOpaque 747.9` / `coherent 341.9` / `incoherent 142.7 kRays/ms`** | 真实 GPU 时间戳；双界面玻璃透射误差 `0.00000`、`SW-OMM 32/32/0` |
| 8-seed Cycles 6 机位观感（`displaySelfCheck 6/6 PASS`） | 均 `JOD 7.9920` / 均 `FLIP 0.2524` | 均 **`JOD 8.0578 (+0.0658)`** / 均 **`FLIP 0.2233 (-0.0291)`** | **6/6 全线净胜**（感知误差净降 **11.5%**）；`terms-check PASS (<=0.035%)`、`pg-t3-white-furnace PASS` |
| 全量 RGA ISA 审计 & 关闭态 `zero-tax` | 63/63 `0 B spill` | **70/70 `0 B spill / 0 error`** · **`zero-tax 4/4 (0 Pass / 0 B)`** | `vbao_half_res 68 VGPR PASS`、`ao` 关闭含 `"VBAO"` owner 严格归零 |

## 5. Card H2 `V2-H2-Ultra` 阴影终局与 Roofline 压优实测账（RTX 2060 SUPER `8 GiB`，解锁 `1920–1935 MHz` Boost，2026-12-14）

条件：RTX 2060 SUPER（`448.0 GB/s`，`1920–1935 MHz` 正常 Boost，未锁频）、1920×1080、严格串行单 GPU；彻底退役 `VsmResources` 静态双池（`0 B`）、`BendScreenSpaceShadowsPass`（Scope 334）、`32 B/px` ReSTIR Mode B 蓄水池与 `LocalVsmDirector` 158° 假针孔 `RectAreaLight`；Roofline 压优阶段进一步将 `MegaLightsV2` 重构为 Ray-First / Shade-Only-Lit 精简核（`DetDirect` `0 B LDS` + 半分 `StochRayGen` + `2.00 KiB LDS` `Cwbvh8Trace` + 半分 `ShadeLitStoch` 85% 遮挡直退）并升级 `SunShadow` 精确邻块 HZB 分类。原始收据：`.local/diagnostics/roofline-audit-20261214-{191940,192046,192142}/`、`.local/diagnostics/roofline-zero-tax-20261214-192237/`、`.local/diagnostics/compare-20261214-192619/`、`.local/diagnostics/pg-t3-white-furnace-20261214-192604/`、`.local/validation/a2-terms-20261214T192545.json`。

| 维度 / 机位 | Card H2 初版（`a6fdfb59`） | **Card H2 Roofline 终态（`1920–1935 MHz` Boost）** | 备注与 Roofline / ADD 成本核验 |
| --- | ---: | ---: | --- |
| `pg-lighting-parity / hall,floor,atrium @ 1.0×` (`cmdP50 / unionP50`) | `18.29 / 18.02` · `18.34 / 18.10` · `18.83 / 18.54` ms | **`16.75 / 16.44` · `17.22 / 16.90` · `17.20 / 16.92` ms** | **整帧均降 `-1.43 ms`**（`30 passes`、`cov = 1.00`、`storm = 0`）；`hall` `MegaLights/PrepAndDirect` 由 `2.769 → 1.286 ms (-53.6%, η=14.4%)`、`ShadeLitStoch < 0.15 ms`、`Cwbvh8Trace 1.88 ms (2.00 KiB LDS)`、`ReBLUR-lite 0.725 ms (η=30.6%)`；`SunShadow` 由 `1.386 → 1.133 ms`（`CWBVH-8 active tiles 0.629 → 0.357 ms, -43.2%, η=47.9%`） |
| `pg-lighting-parity / hall,floor,atrium @ 0.67× TSR` (`cmdP50 / unionP50`) | `10.78 / 10.54` · `10.74 / 10.51` · `11.15 / 10.94` ms | **`10.12 / 9.87` · `10.14 / 9.94` · `10.40 / 10.14` ms** | **整帧均降 `-0.67 ms`**（`32 passes`、`cov = 1.00`、`storm = 0`）；`hall` `SunShadow` 合计 `0.62 ms`、`MegaLightsV2` 合计 `~1.85 ms`（`PrepAndDirect 0.61 + Cwbvh8Trace 0.91 + ReBLUR-lite 0.33 ms`） |
| `1.0×` 300 帧连续甩头运动长尾（`--motion`） | `hall 1.084× / 1.145×` `PASS` | **`hall cmdP50 = 16.77 ms` · `tailStatus = PASS`** | `historyStormCount = 0`、连续甩头无长尾尖峰 |
| 8-seed Cycles 6 机位观感（`displaySelfCheck 6/6 PASS`） | 均 `JOD 8.1007` / 均 `FLIP 0.2203` | 均 **`JOD 8.1047 (+0.0040)`** / 均 **`FLIP 0.2220`** | **零画质回退且再净增 `+0.004 JOD`**（`hall 7.7900 / floor 7.8170 / shafts 8.4800 / corridor 8.1550 / atrium 8.0540 / glass 8.3320`）；较 Card H/M5 净增 `+0.0469 JOD` |
| 物理闭环、松针 `SW-OMM` 与关闭态 `zero-tax` | `terms-check 3/3 PASS` · `zero-tax 4/4` | **`terms-check 3/3 PASS (<= 0.0345%)`** · **`pg-t3-white-furnace PASS`** · **`zero-tax 4/4 (0 Pass / 0 B)`** | `swOmmSkipRate = 94.14%`、`glassRgRatio = 3.69`、`mlMultiZeroBiasRatio = 0.958`、`mlTwoActiveRatio = 2.000`、`SharedShadowVolume` 雾关严格 `0 Pass / 0 B` |
| H2 专项核 RGA ISA（`gfx1100`） | 19/19 核 `0 B spill` | **全核 `0 B spill / 0 error`** | `megalights_v2_stoch_ray_gen 63 VGPR / 1.5 KiB LDS PASS`、`det_direct_nolocal 68 VGPR / 0 B LDS PASS`、`shade_lit_stoch 72 VGPR / 0 B LDS PASS`、`cwbvh8_trace_opaque 2.00 KiB LDS (Turing 16 blk/SM + 32 KiB L1)`、`temporal_reblur_lite 54 VGPR PASS` |

## 6. Card I/M6 参与介质 GI/SDF 耦合、实体玻璃折射/通用焦散与多域真值账实测账（RTX 2060 SUPER `8 GiB`，解锁 `1920–1935 MHz` Boost，2026-12-14）

条件：RTX 2060 SUPER（`448.0 GB/s`，`1920–1935 MHz` 正常 Boost，未锁频）、1920×1080、严格串行单 GPU；Froxel 活跃时强制退役屏幕空间 `LightShaftsPass`（`0 Pass / 0 B`），`FogView` 接入纯只读（`0` 原子）`L1/L2 World SDF` $V_{\text{sky}}$ / 墙体点光遮挡 + `SHaRC 2.0` + 0 帧 `SkyCloudField SH-L2` Funk-Hecke HG 卷积，新增面向任意三角网格的 `SolidGlassRefractionPass`（Scope 386/387）与 `RefractiveCausticsPass`（Scope 384/385，无折射材质严格 `0 Pass / 0 B`），补齐 `term_media` 与 `term_transmission` 多域捕获写入器（`pendingRows: 2 → 0`）。原始收据：`.local/diagnostics/roofline-audit-20261214-{201531,201643,201736}/`、`.local/diagnostics/roofline-zero-tax-20261214-201824/`、`.local/diagnostics/compare-20261214-201908/`、`.local/diagnostics/pg-t3-white-furnace-20261214-201516/`、`.local/validation/a2-terms-20261214T201512.json`、`.local/validation/volume-vdb-parity-20261214T201204.json`。

| 维度 / 机位 | Card H2 终态（`7232b5a0`） | **Card I/M6 终态（`1920–1935 MHz` Boost）** | 备注与物理/Roofline 核验 |
| --- | ---: | ---: | --- |
| `pg-lighting-parity / hall,floor,atrium @ 1.0×` (`cmdP50`) | `16.75 · 17.22 · 17.20 ms` | **`16.89 · 17.16 · 17.22 ms`** | 均 `17.09 vs 17.06 ms`（零退化）；非折射场景严格 `30` Pass、`0` 未建模、`storm = 0` |
| `pg-lighting-parity / hall,floor,atrium @ 0.67× TSR` (`cmdP50`) | `10.12 · 10.14 · 10.40 ms` | **`10.15 · 10.17 · 10.53 ms`** | `storm = 0`、零新增 Pass 税 |
| `1.0×` 运动长尾（`--motion`）& 关闭态 `zero-tax` | `hall 16.77 ms PASS` · `4/4` | **`hall 16.95 / P99 17.74 ms PASS`** · **`zero-tax 4/4 (0 Pass / 0 B)`** | 连续运动零尖峰，四项关闭态全归零 |
| `terms-check` 多域真值闭环 & `pg-t3-white-furnace` | `3/3 PASS · pendingRows = 2` | **`3/3 PASS (<= 0.0346%) · pendingRows = 0`** · **`White Furnace PASS`** | `term_media` 与 `term_transmission` 实卡捕获全通且关态严格 `0 B` |
| `card-i-m6-media-glass` 实卡 5 项门禁 & `W-T1` OpenVDB Cycles | — | **5/5 GPU 门禁 PASS · OpenVDB Cycles `W-T1` PASS** | `LightShafts = 0 B`、密封暗室室外雾泄漏 `0.00060`、穿墙点光被挡 `0.00008`、绿釉玻璃双界面折射/焦散峰值 `12.91`（`17×` 汇聚）移除归 `0 B`；Blender 5.3.1 OpenVDB `bounces 64 vs 128` 截断差 `6.42e-8`、透射误差 `0.00561`、银边比 `18.27×` |
| 8-seed Cycles 6 机位观感（`displaySelfCheck 6/6 PASS`） | 均 `JOD 8.1047` / 均 `FLIP 0.2220` | 均 **`JOD 8.0988`** / 均 **`FLIP 0.2224`** | `hall 7.765 / floor 7.815 / shafts 8.471 / corridor 8.152 / atrium 8.055 / glass 8.335`，0 invalid，目视 `shafts/glass/hall` 干净 |
| Card `I/M6` 新增/改动核 RGA ISA（`gfx1100`） | — | **4/4 核 `0 B spill / 0 error`** | `volumetric_fog_gi_coupled 97 VGPR / 0 B LDS`、`solid_glass_refraction 108 VGPR / 2 KiB LDS`、`refractive_caustics 90 VGPR / 2 KiB LDS` |

未做：`V2-W4B`（材质生态扩展、GPU 蒙皮）未开卡；1650 Ti 跨卡实测留待第二设备在 **J** 补齐。

## 7. Card H/M7 `HybridReflectionsRuntime`（64-Bin 解耦追踪/着色 + `R9` 曲率速度虚像 + SHaRC 冷启动/LOD-0 消噪）实测账（RTX 2060 SUPER `8 GiB`，解锁 `1920–1935 MHz` Boost，2026-12-14）

条件：RTX 2060 SUPER（`448.0 GB/s`，`1920 MHz` 正常 Boost，未锁频）、1920×1080、严格串行单 GPU；退役旧 `SssrRuntime`（2-Pass 巨核），一次切换为 4-Scope 解耦 `HybridReflectionsRuntime`（Scope `388 ClassifyBinSort` 64-Bin `(rough, depth, 16-octant)` + `2×2` LDS 曲率 $\kappa$ + 双瓣清漆 Regime 1/2 分治 → Scope `184 TraceGeometry` `Hi-Z` / 紧缩 `Merged-CWBVH-8` (`r < 0.25`) / `World SDF` (`0.25 <= r < 0.55`) → Scope `389 ShadeHits` 互斥分派 `ShadeScreen` (`70 VGPR / 43.5 KB`) + 紧缩 `ShadeWorld` (`0` 空转屏幕线程，`48 B GiCwbvh8ShadowOptics.surfaceMeta` 屏外动态自发光/漫射着色，`r < 0.14` 尖锐镜面 4-tap 只读共面 `E_ind` 环消噪）→ Scope `185 Denoise` 12×12 LDS 兼容引导时空降噪 + `R9` Fermat-Jacobian 虚像运动 `v_virt, w_dom` 与 `R4` 反应度输出，关态严格 `0 Pass / 0 B`）；同步修复 `GiSurfaceCache` Tier-1 样本计数冷启动让路（无偏向、不占 Tier 0，将 `hall` 天花零反弹单元由 `44.3% → 2.4%`）。原始收据：`.local/diagnostics/roofline-audit-20261214-{231458,231558,231652}/`、`.local/diagnostics/roofline-zero-tax-20261214-231800/`、`.local/diagnostics/compare-20261214-232558/`、`.local/diagnostics/pg-t3-white-furnace-20261214-232024/`、`.local/validation/a2-terms-20261214T232017.json`、`.local/validation/card-h-m7-mirrored-object-t1.json`。

| 维度 / 机位 | Card I/M6 终态（`d32c6f00`） | **Card H/M7 终态（`1920 MHz` Boost）** | 备注与物理/Roofline 核验 |
| --- | ---: | ---: | --- |
| `pg-lighting-parity / hall,floor,atrium @ 1.0×` (`cmdP50`) | `16.89 · 17.16 · 17.22 ms` | **`16.58 · 16.80 · 16.63 ms`** | **三机位全线净胜 `-0.31 / -0.36 / -0.59 ms`**；`ShadeHits` `0.727 / 0.915 / 0.692 ms`（较合核前快 `1.6×–2.8×`），`cov = 1.00 / storm = 0` |
| `pg-lighting-parity / hall,floor,atrium @ 0.67× TSR` (`cmdP50`) | `10.15 · 10.17 · 10.53 ms` | **`10.49 · 10.56 · 10.59 ms`** | `Refl` 全 4 作用域 `1.19–1.53 ms`，`cov = 1.00 / storm = 0` |
| `1.0×` 运动长尾（`--motion`）& 关闭态 `zero-tax` | `hall 16.95 / P99 17.74 ms PASS` · `4/4` | **`hall 16.57 / P99 17.74 ms · floor 16.78 / P99 17.74 ms PASS`** · **`zero-tax 4/4 (0 Pass / 0 B)`** | `sssr` 关态严格 `0 Pass / 0 B`，双机位连续运动零尖峰 |
| `terms-check` 多域闭环 & `pg-t3-white-furnace` | `3/3 PASS (<= 0.0346%) · pendingRows = 0` | **`3/3 PASS (<= 0.0339%) · pendingRows = 0`** · **`White Furnace PASS`** | `badPixels = 0`，4/4 负控触发 |
| `HybridReflections` + `CWBVH-8` + `SHaRC` 实卡 GPU Oracle | — | **6/6 GPU Oracle 全 PASS** | `card-h-m7-hybrid-reflections` 4/4（`R9 maxVirtMotionPx = 8.083, maxDom = 0.938`，`leftPeakR 7.77 → 0.065`，Regime 1/2 双瓣清漆，凸面镀铬球 `CWBVH-8` 精确命中，关态零残留）、`sssr-algorithm` 4/4、`sssr-production` 7/7、`gi-surface-cache` 8/9（`sealedCheck = 9.0e-6`）、`card-h-m5-cwbvh8-vbao`（`302.3 / 290.5 kRays/ms`） |
| `mirrored-object-move` 固定相机动态 T1 序列 | `UNCOVERED` | **`PASS`（6/6 项全绿）** | `t1-specular-floor` 移动顶部发光带 5 连续 60 FPS 帧 + `pre/rec0/rec30` vs Cycles 128 spp，`videoJod = 3.952 / staticJod = 6.392 / flip = 0.3213`，`dynamic-coverage.json` 翻绿 |
| 8-seed OpenPBR 1.1 Cycles 6 机位观感（`displaySelfCheck 6/6 PASS`） | 均 `JOD 8.0988` / 均 `FLIP 0.2224` | 均 **`JOD 8.2702 (+0.1714)`** / 均 **`FLIP 0.1362 (-38.8%!)`** | 6/6 机位 JOD 与 FLIP 全线跃升：`hall 7.940 (0.1296)`、`floor 8.134 (0.1363)`、`shafts 8.544 (0.1276)`、`corridor 8.311 (0.1335)`、`atrium 8.199 (0.1776)`、`glass 8.493 (0.1125 / <0.1 51.9%)`；目视镀铬球棋盘格黑块与移动高光条全消除 |
| 全量修改核 RGA ISA（`gfx1100`） | — | **30/30 核 `0 B spill / 0 error`** | `refl_shade_screen 70 VGPR`、`refl_denoise 95 VGPR`、`refl_shade_world 122 VGPR / 0 B spill`、`gi_surface_cache_* 0 B spill`、`solid_glass 108 VGPR` |

未做：`V2-W4B`（材质生态扩展、GPU 蒙皮）未开卡；1650 Ti 跨卡实测留待第二设备在 **J** 补齐；`H/M7` 人工目视审查发现的屏外体素块/半分辨清漆锯齿/半粗糙椒盐噪点与反射耗时由专项返工卡 **H/M7-R** 根治。

## 8. Card I/TSR-b（`R9/R4` 反射虚像接入 + `R5` 独立透明超分稳定 + Mode A `restir-di-parity` 根因修复 + 60 FPS Cycles 视频与 `G-SR1` 首轮标定，2026-12-15）

条件：RTX 2060 SUPER（`448.0 GB/s`，`1920–1935 MHz` 解锁 Boost）、1920×1080、严格串行单 GPU。原始收据：`.local/diagnostics/video-gsr1-1x/`、`.local/diagnostics/video-gsr1-067x/`、`.local/diagnostics/video-res-switch/`、`.local/diagnostics/roofline-audit-20261215-{010133,010257}/`、`.local/validation/card-i-tsr-b-gsr1.json`。

| 维度 / 项目 | 改动前 / 门禁 | **Card I/TSR-b 实测结果** | 备注与诚实归因 |
| --- | ---: | ---: | --- |
| `restir-di-parity`（5/5 GPU Oracle） | Case 2 `2.706%` FAIL | **5/5 PASS（`epoxyMaxFlickerPct = 0.0376% <= 0.5%`）** | 根因定位并修复 2 个真引擎 Bug：① 删 `restir_ign_step_fast` 跨步相关采样，改用无冲突 `4 KiB` LDS 单 `U` 逆 CDF + 24-bit Weyl 黄金角旋转；② `SparseTileClosurePool` 小分辨（`<=300k px`）改 `1.0` 且高分辨异步水位自动扩容防静默丢瓦片；`modeAReservoirBytes = modeB64ReservoirBytes = 0`，`megaV2HistoryBytes = 786,432 B` |
| `NativeTaaRuntime` `R9/R4` 与 `R5` 独立透明 | 静态 `0.45` 盲反应度 / 1-tap 双线性透明 | **`R9/R4` 接入 + `@compute 8×8` `R5` 9-tap 去振铃 Lanczos2 + 曝光补偿时域稳定** | 4/4 TSR 核 `0 B spill (max 82 VGPR)`、`separate_translucency_composite_r5 82 VGPR / 0 B spill`；`separate-translucency` (`0.67× == 1.0×`, `vacatedDiff = 0`)、`card-h-m7-hybrid-reflections` 4/4、`card-i-m6-media-glass` 5/5 全部 PASS，关态严格 `0 B` |
| `pg-lighting-parity` `1.0×` vs `0.67×` Roofline（`hall/floor/atrium`） | `>= 30.0%` 净省 | **`16.839 ms → 10.608 ms`（净省 `37.0%` PASS）** | `1.0×` `16.579 / 16.937 / 17.001 ms`（较 H/M7 零退化）、`0.67×` `10.441 / 10.542 / 10.841 ms`；`cov = 1.00 / storm = 0`、`R5` `0.144 ms` |
| 60 FPS 连续样条视频 `G-SR1`（`cornell → specular` 12f + 2-seed 128 spp 瞬时快门 Cycles） | `ΔvideoJod <= 0.15` / `selfNoise >= 9.7` | `cyclesSelfNoise = 9.800 JOD` **PASS**；`resolution-switch (1.0→0.67→1.0)` `7.596 JOD` **PASS**；`ΔstaticJod = 0.046`、`sharpness 0.9905 vs 0.9850`；**`ΔvideoJod = +0.684 JOD` FAIL（挂账 `H/M7-R` 复测）** | `1.0× live/T2 = 8.322 JOD (temporalPenalty = -0.265)` vs `0.67× = 7.638 JOD (temporalPenalty = +0.373)`；差值几乎全部来自 `0.67×` 下 `H/M7` 半分辨反射（`1/9` 像素密度）在光泽地板上的时域闪烁；待 **Card H/M7-R** 切至全内部分辨率 + 多级 Specular Denoiser 后复测 `G-SR1`，GTX 1650 Ti 实测留待第二设备 |

## 9. V2 修复模块 1（CWBVH-8 精确 Hit Lighting + TSR `R9` 镜面能量权重 + GI SHaRC 无压榨 HDR 自发光，2026-12-15）

条件：RTX 2060 SUPER（`448.0 GB/s`，`1920 MHz` 稳频零降频）、1920×1080、严格串行单 GPU。原始收据：`.local/diagnostics/roofline-audit-20261215-{060736,055036}/`、`.local/diagnostics/roofline-zero-tax-20261215-055127/`、`.local/diagnostics/compare-20261215-{055249,060908}/`、`.local/diagnostics/pg-t3-white-furnace-20261215-054915/`、`.local/validation/audit-shader-isa-{refl,gisc,direct,sw}/shader-isa-report.json`。

| 维度 / 项目 | 改动前基线（`010133 / 232558`） | **模块 1 实测结果（`1920 MHz`）** | 备注与诚实归因（ADD 成本与遗留项） |
| --- | ---: | ---: | --- |
| 屏外锐利反射架构（Scope `393 Refl/HitLight`） | `stack=6` 截断 + `ShadeWorld` 20–32 原子探针 SHaRC 体素块 | **单 chunk（`98,304` 上限，`0` 空 chunk）`stack=12 (3.50 KiB LDS)` + V5 属性解码 + 复用 `GiSceneMaterials`（`0` 新材质 PSO）+ 确定性太阳与 4-draw RIS 局部光 CWBVH-8 阴影 + `{n0, nAlt}` 共面 `E_ind` 滤波** | 镀铬球 1:1 目视确认屏外体素块、墙顶黑缝、背面黑墙与红墙萤火虫全部根除；`refl_cwbvh_*` / `refl_shade_world` / `gi_surface_cache_*` 全核 **`0 error / 0 B spill`**（`direct_shadow 84 VGPR / 2 KiB LDS`、`shade_world 130 VGPR`） |
| `pg-lighting-parity / hall,floor,atrium @ 1.0×` (`cmdP50`) | `16.579 · 16.937 · 17.001 ms` | **`17.821 · 18.227 · 18.290 ms`**（`30 passes`, `cov = 1.00`） | 诚实 ADD 成本 **`+1.24 / +1.29 / +1.29 ms`**：`Refl/HitLight 0.653 / 0.716 / 0.605 ms`（其中 V5+原生材质 `0.19–0.27 ms`，太阳+走廊 `distance=200` 局部光阴影射线 `0.40–0.46 ms`）+ `ShadeWorld 0.547 / 0.632 / 0.539 ms`；整帧主要带宽/算力欠账仍在待修的 **模块 2**（`GI/screen probes 2.85–3.17 ms` + `MegaLightsV2 ~3.9 ms`） |
| `1.0×` 300 帧运动长尾 & 关闭态 `zero-tax` | `hall PASS` · `4/4` | **`hall P99/P50 = 1.090 / Max/P50 = 1.110 PASS`** · **`sssr & gi 0 Pass / 0 B PASS`** | `spikeExcess = 2.068 ms`，`sssr` 关态释放全部 `HitLight` 暂存零残留 |
| 8-seed OpenPBR Cycles 观感（`displaySelfCheck PASS`, `0 invalid`） | `hall 7.940` / `atrium 8.199`（6 机位均 `8.2702 / FLIP 0.1362`） | **最终复拍 `hall 8.040 (+0.100)` / `atrium 8.277 (+0.078)`**（6 机位全扫均 `8.2953 / FLIP 0.1350`，`floor <0.1: 34.3% → 44.1%`） | 同步修复 TSR `R9` `w_dom` 乘以 Fresnel 镜面能量占比（亮色光滑绝缘体 `<10%`，金属镜面保留 `~100%`）与 `gi_surface_cache` 删除 `1.5→3.5` 自发光压榨（保留线性 HDR 至 `65000`） |
| 实卡 GPU Oracle 与物理不变量 | — | **`card-h-m7-hybrid-reflections 4/4`、`sssr-algorithm 4/4`、`sssr-production 7/7`、`pg-t3-white-furnace` 全 PASS** | 已知未决项（非本模块回归）：`t3-closed-cavity-furnace` 纯 GI（关 SSSR/AO）`meanRatio = 0.903` 留待模块 2 修 GI 暗偏；`gi-surface-cache` `emissive-panel/lit-floor` 去除假压榨后由 `0.1377` 露真实 SDF 面积微胀至 `0.1385`（超 `1.15×` 阈值 `0.39%`） |


