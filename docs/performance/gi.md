---
id: performance/gi
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - docs/history/workstreams/gi.md
---

# GI 实测

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。本页只记录现行路线（[屏幕 probe + 世界表面缓存 + 稀疏 SDF](../design/eengine-gi-surface-cache-2026-11.md)）的实测。原始数据放在 `.local/validation/gi/<卡>/`。

B0/B1 体积辐照场以及更早的屏幕 probe + 稠密 SDF 链（方案 S、W6–W8、P1–P2、c5–c6）的全部实测，已归档到[旧 GI 实测](../history/implementation/eengine-gi-performance-legacy-2026-11.md)，只用于追溯和单价参照，不作为新路线的基线。新设计 §2.2 和 §4.2 引用的旧数字：

- 旧世界段追踪约 245 ns/条，P95 38 步；
- 屏幕步进约 2.5–5 ns/条；
- 精确查询 0.43–0.9 µs/条；
- 无 GI 主链 Sponza atrium P95 约 20.3 ms（[main-chain](main-chain.md)，以及旧实测"B0 端到端"一节）。

## G1 · World 光照层

硬件：GTX 1650 Ti，1080p，`performance` 档，原始报告见 `.local/validation/gi/g1/`（对应 G1 闭合与 G2 前置优化实测）。

### 集中验收硬门（全部通过）

| # | 验收项 | 实测结果 | 门槛 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `tsc` + `build:test` + GI/NativeSurface 单测与合同测试 | `tsc` 196（基线零新增）；7 项零基线错用例 50/50 通过，另 2 项合同测试仅余既有 `stale:retired-shader-text`（0 新增失败） | 全部通过 | 通过 |
| 2a | `gi-sdf-trace`（解析盒 + 0.1/0.2 m 薄墙 + 缺砖/超限 Unknown） | 14/14：分类 100%、\|Δt\| 100%、法线 100%、Unknown 4/4（0 误判 Escape） | ≥ 95% / 0 误判 / 100% | 通过 |
| 2b | `gi-sdf-trace-sponza`（372 条射线，含非均匀缩放/镜像） | 分类 **95.97%**、\|Δt\|≤1.5 体素 **96.26%**、法线 **100%**、真实表面 100% | ≥ 95% / ≥ 95% / 100% | 通过 |
| 3 | `gi-surface-cache`（sun-gallery / emissive-panel / window-room） | ROI **8/9 (88.9%)**；封闭房漏光 **`1.12e-4`**；未就绪排除 / 换太阳 / 换材质全过 | ≥ 85% / ≤ 3% | 通过 |
| 4 | `gi-toggle` + `gi-b1-lifecycle` | `gi-toggle` 0 材质重编译；`gi-b1-lifecycle` 10/10（关闭后 0 残留） | 全部通过 | 通过 |

### Sponza World 统计 lab（`world-stats.mjs`，只记录不卡门）

| 指标 | 1650 Ti 实测 | G1 目标 / 参照 | 结论 |
| --- | ---: | ---: | --- |
| SDF 平均单价 | **19.24 ns/条**（fine-only **18.21 ns/条**） | ≤ 200 ns/条（设计假设 150） | 远优于目标（> 10× 余量） |
| 步数分布 | mean 8.39 / p50 7 / p95 17 / max 38 / `S_max=48` 为 0 | — | 无长尾超限 |
| coarse 射线占比 / GPU 占比 | **1.33%** / **5.38%** | > 50% 才触发 G4c | 暂无需 G4c 远场 probe |
| World GPU 耗时（稳态 / 漫游） | **0.33 ms** / **0.40 ms** | ≤ 1.5 ms / ≤ 2.5 ms | 远优于目标 |
| Surface Cache 就绪率 / 稳态全清 | **80.23%** / **0 次/min** | — | 稳态无误清 |
| GI 可归属显存（`ResourceAccounting` 全量） | **60.75 MiB**（4× 打包后图集+目录页表 `34.08 MiB`） | ≤ 96 MiB（performance 软目标） | **远低于目标（省 36.00 MiB，富余 35.25 MiB）** |

## G2 开工前联合验证实验（实验 A + B）

硬件：GTX 1650 Ti，1080p Sponza，真实 GPU `timestamp-query`（每档 100 帧，NativeSurface 99 帧）。

### 实验 A：追踪拓扑（Inline vs. Compact Indirect）与消费端增量

| 探针规模（射线数） | Inline（median / p95 ms） | Compact Pass A / Prep / Pass B（median ms） | Compact Total（median / p95 ms） | 提速 | screenHitRate |
| --- | ---: | ---: | ---: | ---: | ---: |
| `60×34 × 8 spp`（16,320） | 1.132 / 1.299 | 0.064 / 0.003 / 0.361 | **0.429 / 0.450** | 2.64× | 18.51% |
| `120×68 × 4 spp`（32,640） | 2.085 / 2.352 | 0.119 / 0.003 / 0.697 | **0.820 / 1.018** | 2.54× | 18.58% |
| `120×68 × 8 spp`（65,280） | 3.938 / 4.416 | 0.210 / 0.003 / 1.311 | **1.524 / 1.822** | 2.58× | 18.48% |

* **1080p Full-rate `NativeSurface`（scope 193）增量**（含 `exp2/log2` 与开阔区跳过）：`gi: false` `8.136 ms`、`1×1 neutral` `8.088 ms`（零成本早退）、`60×34` 实填探针 `+1.249 ms`（P95 `+1.109 ms`）、`120×68` 实填探针 **`+1.275 ms`**（P95 `+1.411 ms`）。
* **结论**：锁定三段式 Compact Indirect，并将 `performance` 档升级为 **`120×68 (16 px) × 4 spp`**（`0.334 + 0.820 + 1.275 ≈ 2.43 ms`，留给放置+滤波 `~0.25 ms` 后中位 `~2.68 ms`，距 `4 ms` 目标余量 `> 1.3 ms`）。

### 实验 B：朝相机屏幕→SDF 接力与 VT `beginQueryFeedback`

| 接力策略（160 条射线 / 146 有效） | 前景背面假命中 | 薄墙漏穿 | pureSDF 一致率 | 分类一致率 | \|Δt\| ≤ 1.5 体素 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 策略 1（基线 `sssr_march` + `t_hit - 0.1 m`） | 1 | 5 | 96.58% | 83.56% | 84.14% |
| 策略 2（专用 `gi_screen_trace` + `t_last_clear`） | **0** | **0** | **96.58%** | 89.04% | 89.66% |

* 策略 2 余下 ~10% 差异全部源于 `towardCamera` 掠射线在廊柱/薄板侧壁触发 G1 无符号 SDF `0.6 × voxel` 提前命中，非接力误差。
* **VT `beginQueryFeedback`**：203/203 全部成功、0 异常；产生 40,653 个 READY cell（40,601 非零 albedo，覆盖 131 种纹理颜色桶）。已在 `FrameProgramLowering.ts` 补齐 GI 节点对 `vtResources` / `vtFeedback` 的显式 FrameGraph 读写边并移除 `GiRenderer.ts` 静默 `try/catch`。

## 3. V2 Card C 实机闭合账（2026-12-13，GTX 1650 Ti 4 GiB & RTX 2060 SUPER 8 GiB）

- **交付范围**：`SHaRC 2.0` 墓碑开放寻址 + Plane-1 128-bit 精确身份（`72 B/cell = 18.00 MiB` + `32 KiB` 活跃位图间接派发 + `decay` 原子守卫）、`SH-L2` 屏幕探针就地回灌（`0 B` 额外表）、空间页脏位图、三级 `±161 m` World SDF（`+4.00 MiB` L2 级联 + `4 B`/页覆盖原因标志 + 超限代恢复）、20 层查询栈保护、`4C` 命中材质队列与 `T2` 二次到访确定性复位。
- **T2 二次到访与收敛（GTX 1650 Ti，Chrome 158，1920×1080）**：
  - `node tools/diagnostics/t2-check.mjs`（`.local/validation/card-c-t2-check-v2.json`）：**`PASS`**；`prewarm` 等待 204 帧至全量 T2 管线就绪零 deferral，Visit 1 / Visit 2 严格一致 `committedFrames = 362 / 362`、`settle = 120 / 120`，`splitHalfRelMad = 0.72%`、`resetABA = 0.94%`、`resetAA = 0.87%`（均 `<= 1.3%` 及 `1.43%` 门限），`staleFrame PASS`。
  - `quick/run.mjs converge --pose floor --frames 600 --every 60 --flush`：f240→f600 `diffInd` `tailRise240 = -0.67%`（`|drift| <= 1.5%`），`meanEind` `0.06294 → 0.06294`（波动 `0.01%`）。
- **逐 Scope GPU 耗时与 Roofline（GTX 1650 Ti，`pg-lighting-parity / hall`，1920×1080，`.local/diagnostics/roofline-audit-20261213-090844/`）**：
  - `modeledTimeCoverage = 100%`（`unmodeledScopeCount = 0`），整帧 `commandP50 = 25.11 ms` / `productionUnionP50 = 24.87 ms`。
  - **`Scope 326`（`GI/world cache update`）**：由 Card C 前 `1.84 ms` 降至 **`1.092 ms P50`**（p95 `1.157 ms`，`-40.7%`）；`Scope 324`（`GI/world birth query`，`WG=1`）为 `0.179 ms`。实测 `decay` 加原子守卫仅省 `~0.03 ms`，确认剩余 `~0.95 ms` 瓶颈在 `3,029` 活跃单元于单体高 VGPR `update_trace` 核内执行 VSM 16-tap + 三级 SDF 反弹 + 局部光 RIS 阴影射线，已归入后续 **H/M5** 拆核与 `Merged-CWBVH-8` 清偿。
- **GPU Oracle 与点名单测**：7 个点名单测 43/43 全绿；6 项真机 GPU Oracle（`gi-sdf-trace`、`gi-surface-cache`、`gi-g3a-local-invalidation`、`gi-g3c-instance-scale`、`gi-card-c-cache-recovery`、`sssr-production`）全 PASS、0 GPU 错误。

## 4. V2 Card E 实机闭合账（2026-12-13，RTX 2060 SUPER 8 GiB，`renderScale = 1.0`）

- **交付范围**：`USGRF` Pillar 1 零帧 `SkyCloudField` / `gi_environment` / `GiSurfaceCache` 3 级云 BSM 接入；Pillar 2 `octFiltered` 方向性天光-反弹解耦（`.rgb` 纯有限距反弹、`.a` $V_{\text{oct,sky}}$、`outEnvSh0/1` 0 帧空间 SH、`pre_exposure` 动态缩放替代固定 `1024/256`、`<= 4` storage textures 守线、Capture RGB `Sun / EnvDirect / MultiBounce` 分项闭环）；`H31` 消偏（去 `PrevLitHistory` Karis 权重、soft-knee / `24.0` 上限 / 最大 tap 丢弃移至 `revert.gi-h31-bias` bit 256）；Pillar 4 `0.002` 无地板二次粗糙度编解码、OpenPBR 1.1 清漆双界面（$\eta_s / r_b' / \Delta(\rho_d, K_0=0.59635)$）与 `GiSurfaceCache` 共用 `gi_apply_world_weather`（`birthApply` 12 storage 绑定 `<= 13`）。
- **逐 Pass Roofline 与 ISA 实机核算（RTX 2060 SUPER `1935 MHz` 锁频，`pg-lighting-parity / hall`，`1920×1080 @ 1.0×`，`.local/diagnostics/roofline-audit-20261213-184922/` 对 Card E 前 `161117/`）**：
  - `modeledTimeCoverage = 1.00`（`0` 未建模 Scope），`historyStormCount = 0`（`hall` 与 `floor` 均归零），`zero-tax` 7/7 全部 `0 Pass / 0 B`（`.local/diagnostics/roofline-zero-tax-20261213-182053/`）；`shader-isa-audit.mjs` **51/51 `0 B spill`**（`.local/validation/audit-shader-isa/shader-isa-report.json`）。
  - **`GI/screen probes fused`**：初版 `2.7709 ms`（`13,824 B` LDS 压低 Turing 占用率至 4 WGs/SM 且 WGSL `select()` 在 95%+ 封闭室内单元仍惰性执行 `gi_environment`）→ 复用 `wg_sh_r/g/b` 分两趟树归约省 **`-3,072 B` LDS（`10,752 B`、`95 VGPR`）** 并改显式 `if cellSky > 1e-4` 分支后降至 **`2.5556 ms`**（收回 **`-0.2153 ms`**，较 Card E 前 `2.3962 ms` 净增 `+0.1594 ms` 为 `octSkyHistory` + 0 帧 `probeEnvShSpatial` 的最小必需 ADD 成本）。
  - **`Opaque deferred/GI half-res resolve`**：实测 `0.3359 → 0.5164 ms`（`+0.1805 ms` 为 0 帧 `half_gi_sample_env_sh` + 解耦 `octFiltered.a × SkyCloudIBL` 采样 ADD 成本）。**实机否决台账**：尝试将 `half_gi_sample_env_sh` 与 `half_gi_sample_oct_cone` 合并为单循环时，`deferred_half_res_gi` VGPR 由 `88 → 94` 反致耗时由 `0.4874 → 0.5283 ms`（`+0.041 ms` 负优化），已按规则即刻回退循环融合，仅保留零 VGPR 成本的 `sc.x > 1e-4` 跳过 `gi_env_sh0` 读与 `if (oct_spec.a > 1e-4)` 分支。
  - **`GI/world cache update`**：`0.6778 → 0.7250 ms`（`+0.0472 ms` 为 3 级 `cloud_solar_world` 与 3D 天气求值接入成本）。
- **物理闭合、白炉与 8-Seed Cycles 真值账**：
  - `terms-check.mjs`（`.local/validation/a2-terms-20261213T185130.json`）：**`PASS`**，`downgraded = false`，`pendingRows = 2`（仅余 Card I 透明/介质），6.19M 像素 `0` 错/`0` 非有限/`0` 负，RGB 子闭合 `sun <= 0.034%`、`diffInd <= 0.030%`、`specInd <= 0.028%`（均 `<= 0.1%`），4/4 负控触发。
  - `pg-t3-white-furnace`（`.local/diagnostics/pg-t3-white-furnace-20261213-182611/`）& `white-furnace-audit`：**13/13 球 `PASS`**（含 3 个清漆球，`mean = 0.9995`、`maxAbsError = 0.001`、`maxEnergyGain = 0`、`0 NaN/Inf/neg`）。
  - **完整 6 机位 × 8-Seed OpenPBR 1.1 Cycles 判定档**（[render.py](../../tools/diagnostics/oracles/t1-cycles/render.py) @ `059d25b7` 同步落地 $\Delta_{\text{TIR}} + \eta_s + r_b'$，`.local/diagnostics/compare-20261213-195233/` 对 Card E 前 `113649/`，`8 × 1024 = 8,192` 有效 spp，48 组缓存已永久落盘 `.local/diagnostics/oracle-cache/t1/`）：**6/6 机位 JOD / FLIP / hdrFLIP / `<0.1` 占比全线净胜**：
    - `hall`：JOD `7.673 → 7.674`、FLIP `0.2866 → 0.2575`（`-0.0291`，中位 `0.2896 → 0.2665`）、`<0.1` `7.8% → 11.6%`、hdrFLIP `0.5949 → 0.5636`、阳光清漆木地板 `E/C = 1.001..1.005`；
    - `floor`：JOD `7.678 → 7.691`（`+0.013`）、FLIP `0.2931 → 0.2628`（`-0.0303`）、hdrFLIP `0.5270 → 0.4985`；
    - `shafts`：JOD `8.266 → 8.302`（`+0.036`）、FLIP `0.2649 → 0.2357`（`-0.0292`）、`<0.1` `12.6% → 15.3%`、hdrFLIP `0.5242 → 0.4971`；
    - `corridor`：JOD `8.030 → 8.045`（`+0.015`）、FLIP `0.2272 → 0.2158`（`-0.0114`，中位 `0.1857 → 0.1667`）、`<0.1` `17.8% → 20.4%`、hdrFLIP `0.3133 → 0.2955`；
    - `atrium`：JOD `7.789 → 7.933`（`+0.144`）、FLIP `0.3143 → 0.2828`（`-0.0315`）、hdrFLIP `0.6610 → 0.6106`；
    - `glass`：JOD `8.255 → 8.270`（`+0.015`）、FLIP `0.2679 → 0.2588`（`-0.0091`）、hdrFLIP `0.6059 → 0.5938`；
    - **6 机位均值**：JOD **`7.949 → 7.986`（`+0.037`）**、FLIP **`0.2757 → 0.2522`（`-0.0234`，`-8.5%`）**、FLIP 中位 **`0.2746 → 0.2492`**、hdrFLIP **`0.5377 → 0.5099`**。
  - **外部 Cycles Light-Group 分项对账（`component-ledger.mjs`，`.local/diagnostics/ledger-20261213-193602/`）**：正式接入 Card E 4 路 RGB 间接分项与 2 路太阳分项：
    - `atrium`：`sunDiffuse E/C = 1.005`、`sunSpecular = 0.997`、`localDiffuse = 1.061`、**`diffEnvDirect = 0.915`（`errShare = -0.34%`）**、`diffMultiBounce = 0.577`（`errShare = -12.1%`）、`specMultiBounce = 0.509`（`errShare = -5.5%`）；
    - `hall`：`sunSpecular E/C = 0.980`、`emit = 1.006`、`localDiffuse = 1.054`、**`diffEnvDirect = 0.845`（`errShare = -0.14%`）**、`diffMultiBounce = 0.734`（`errShare = -9.4%`）、`specMultiBounce = 0.702`（`errShare = -6.1%`）。
    - **归因结论**：`EnvDirect` 与 Cycles 误差 `< 0.35%` 整帧占比，确认零天光-反弹正负抵消；剩余间接漫射与镜面欠账精准隔离在 `diffMultiBounce`（归 **F** 双窗重置 + **H/M5** `Merged-CWBVH-8` / `VBAO` 多跳比）与 `specMultiBounce`（归 **H/M7** `HybridReflectionsRuntime`）。
  - **显式挂账**：① 真 GPU 封闭腔体多跳白炉（`detectClosedCavityFurnace`）挂账 **V3 中期验收**必过门禁；② 上述 `GI/HalfResGi` `+0.39 ms` ADD 成本与窄亮条 `r=0.18..0.45` 光泽 RelRMSE 挂账 **H/M5 + H/M7** 统一重构清偿；③ GTX 1650 Ti 交叉收据归 **J**。
  - GPU Oracle：`gi-screen-probe`、`gi-surface-cache` 全绿（0 GPU 错）；点名单测 16 文件 **97/97** 全绿。

## 5. V2 Card F 实机闭合账（2026-12-14，RTX 2060 SUPER 8 GiB，`renderScale = 1.0`）

- **交付范围**：
  - **F1（`SHaRC 2.0` 双窗 1 帧重置与确定性脏债排空）**：`GiSurfaceCache` 单格扩展至 **`80 B/cell`（`20.00 MiB`，较 Card C `72 B/cell` 增 `+2.00 MiB`）**，落实对称方差归一化 2 帧同号滞回双窗（`M_fast >= 4`、`3.0 σ`、`history <= 0.2`）、零灯态 $O(1)$ 解析清零 `E_loc = 0`、基于活跃查询脏债 `counters[19]/counters[11]` 的 Tier-0/Tier-1 优先排空（排空期间抑制干净单元 `needsWarmup` 抢占，消除 30+ 帧饥饿）、16 帧离散阶跃探针响应与 12 帧步进爆发（平滑公转不重置全局 `stationarySteps`）。
  - **F2–F4（Local VSM 动态漏页、跨 cube 面接缝与低模终结线）**：英雄动灯 `2×2` 需求步幅 + `mip+1` 回退、全动帧 8 邻角扩张 + `mip 3` 兜底与 `1.25`-texel Nyquist PCF 下限；邻面边界预标页 + 跨 90° 面重选、`biased_world` 重投影与页描述符重查；删除 `ndl <= 0.005 -> return 1.0` 背面白点 Bug 并以 `geom_normal` + `shading_normal` 落实 Estevez & Chiang 2019 几何地平线衰减与曲率弦抬升。
  - **F5（动态大物与 `< 10 cm` 薄件 0 帧近场追踪）**：Plane-2 每实例两阶段非嵌套 OBB 过滤 → `<= 2` 候选 `mip0` Mesh SDF 精化（砖内 8 角解析三线性梯度替代 4× 探针，解决三层嵌套导致 DXC 7–9 s 编译墙问题），按 0 帧精确姿态覆盖动态刚体与 `< 14 cm` 静/动薄件（`GiSurfaceCache <= 15 <= 16` storage 绑定，避免 `UNKNOWN` 丢射与静态 `VOID` 污染）；同步修复 `tools/diagnostics/browser/adapters.mjs:waitWorldSdfQuiet` 等待 `worldReady && screens > 0 && tilesComposed > 0`、`OpaqueDeferredLightingPass.prepare()` 预热 `localShadows: false` 变体。
  - **F6（暗柱 1–2 px 白边）**：半分辨率 GI `2×2` 最近前景代表（`88 VGPR` 零增压）+ 零矩阵 3D 点到面双边上采样（4-tap + `6×6` LDS 回退，尊重 `NATIVE_GI_UNRESOLVED_SKY = 0.002`）。
- **逐 Pass Roofline、ISA 与零税实机核算（RTX 2060 SUPER `1920 MHz`，`pg-lighting-parity / hall @ 1.0×`，`.local/diagnostics/roofline-audit-20261214-023938/` 对 Card E `roofline-audit-20261213-184922/`）**：
  - `modeledTimeCoverage = 1.00`（`0` 未建模 Scope），`historyStormCount = 0`，`noUnattributedBarrierBloat = true`（`1.51%`），`zero-tax`（`.local/diagnostics/roofline-zero-tax-20261214-023842/`）`ao / sssr / gi / bloom` 全部 `0 Pass / 0 B`。
  - **整帧净降**：`productionUnionP50Ms` 由 Card E `15.2112 ms` 降至 **`14.4515 ms`（净省 `-0.76 ms`）**，`commandP50Ms` 由 `15.4459 → 14.6657 ms`（`-0.78 ms`），`modeledAggregateEtaPct` 由 `9.2% → 10.7%`。
  - **关键分项对账**：
    - `GI/world cache update`：`0.7250 → 0.6755 ms`（`-0.050 ms`，`80 B/cell` 双窗下反略快）；
    - `Opaque deferred/GI half-res resolve`：`0.5164 → 0.5245 ms`（`+0.008 ms`，最近前景代表近零增耗）；
    - `SssrRuntime/Refl/Trace`：`4.5138 → 2.1056 ms`（`-2.408 ms`）；
    - **显式 ADD 成本**：`GI/screen probes fused` `2.5556 → 2.8390 ms`（`+0.283 ms`，Plane-2 F5 静态薄件近场检查，排入 **H/M5** `Merged-CWBVH-8` 统一清偿）；`Opaque deferred/local lights & VSM` `1.2616 → 1.5812 ms`（`+0.320 ms`，F3/F4 跨面重查与终结线，排入 **H2**）；`Opaque deferred/GI & environment` `0.8617 → 1.0565 ms`（`+0.195 ms`，F6 3D 点到面双边上采样）。
  - **`shader-isa-audit.mjs`**：全量 **55/55 `0 B spill`**（`deferred_half_res_gi 88 VGPR`、`vsm_local_demand 48 VGPR`），最终两阶段 `gi_world_trace.ts` 重写后 `--filter trace` 复检 **5/5 `0 B spill`**（`gi_screen_probe_world_trace 102 VGPR`、`sssr_mirror_sdf_trace 121 VGPR`）。
- **T0 真机 GPU Oracle（11/11 全绿，0 GPU 错误）**：
  - `card-f-dynamic-m3b`（`33.1 s`）：F1（9/9，`offF0 = 78.00%`、`sharcOnF2 = 83.51%`、`sharcOnF4 = 99.34%`、`orbitMinBlock = 0.33802`、`0` 黑块/`0` 清表）、F234（6/6，`worstUmbraLeak = 0`、`seamDiff = 0.0007`、`maxBacklitSphereVis = 0`）、F5（8/8，闭快门 `t=1.91`/开快门 `ESCAPE`/静态 `4 cm` 薄墙 `t=1.98`/动 `4 cm` 细杆 `t=0.58→1.38`，`revert.gi-local-obb-sdf-f5` 三项全漏）、F6（4/4，`59.45×` 暗柱 `1.009 < 1.015`，`0.00016 < 0.00026`）。
  - `local-vsm`（`shadowDarkeningPct = 95.15%`、`seamDiffPct = 0.0004%`、`steadyMedianMs1080p = 0.2151 ms <= 0.35 ms`、**8 灯全动 `dynamicRebuildMs1080p = 0.6451 ms <= 1.40 ms`**、`cachedDirtyPages = 0`、`idleAllocatedBytes = 0`）；`vsm-local-invalidation`（4580 断言）、`gi-sdf-trace`（14/14 100%）、`gi-surface-cache`（8/9 ROI）、`gi-g3a-local-invalidation`、`gi-g3b-local-lights`、`gi-card-c-cache-recovery`、`gi-screen-probe`、`lightning-w6`（`f0 0.0090→0.3535`、`ghostDeltaF3/F15 = 0`、`boltMedianMs = 0.0094 ms`）、`sssr-production`（7/7）全绿。
- **动态实机、T2 与 8-Seed Cycles 零退化收据**：
  - `dynamic-t1.mjs`（`pg-seed-gi-lab / t1-cornell`，5 动帧 60 FPS × 128 spp Cycles，`.local/validation/card-f-dynamic-t1.json`）：**6/6 检查 `PASS`**，`videoJod = 6.621`、`staticSampleJodMean = 7.984`、`flip.mean = 0.3798`，**`rec0 = 0.24721 == pre = 0.24726`（零恢复残影）**，4/4 动帧 `alignedRelErrMotionRoi < shiftedRelErrMotionRoi`。
  - 4-in-1 `pg-seed-gi-lab` 实机组合（`.local/validation/card-f-4in1-gi-lab.json`，`shutterAuto + movingBox + alcoveLightOrbit + dynamicCloudsLightning`）：`cornell / alcove / pillars / thinwall / shutter` 5 视角 + 闪电脉冲 **`0` GPU 错/`0` 清表/`0` NaN/`0` 负值/`0` 黑块**。
  - `t2-check.mjs`（`.local/validation/card-f-t2-check.json`）：**`PASS`**，`splitHalfRelMad = 0.827%`、**`resetABA = 0.732%`**（优于 Card C `0.94%`）、**`resetAA = 0.795%`**（优于 Card C `0.87%`）、`taaHistoryResets = 0`、`staleFrame = PASS`。
  - **缓存 8-Seed Cycles 6 机位复核**（`.local/diagnostics/compare-20261214-024123/` 对 Card E `compare-20261213-195233/`，`--require-judge --seed-count 8 --no-glass`）：**零退化略升**——6 机位均 JOD **`7.986 → 8.000`（`+0.014`）**、均 FLIP **`0.2522 → 0.2526`（`+0.0003`，种子噪声内）**，其中 `hall` JOD `7.674 → 7.710 (+0.036)` / FLIP `0.2575 → 0.2465 (-0.0110)`、`atrium` JOD `7.933 → 7.960 (+0.027)`、`glass` `8.270 → 8.283 (+0.013)`、`floor` `7.691 → 7.698`、`corridor` `8.045 → 8.051`、`shafts` `8.302 → 8.300`。
- **点名单测与非本卡说明**：13 个点名单测 **84/84** + `check-quick.mjs` **5/5** 全绿；`dynamic-coverage.json` 7 项 F 名下 T0 事件全翻 `PASS`。补充记账：`restir-di-parity` Case 1 经 `OpaqueDeferredLightingPass.prepare()` 修复后已 `PASS`，Case 2（清漆环氧地板 `0.850% > 0.5%` 60 帧抖动，未执行任何 Card F 着色器，属 Card D `NativeTSR` 线性无偏 + Card E OpenPBR 1.1 清漆既有项）透明挂账至 **H2 / I/TSR-b**。
