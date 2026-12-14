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

> **闭合状态**：Card F 全部 5 项复审硬缺口已逐一清零并完成全套串行实机复测（11/11 真 GPU Oracle、17 文件 121/121 点名单测、57/57 ISA `0 B spill`、配对 ABBA `PASS`、固定相机 `moving-light` & `rigid-body` Cycles T1 序列 `PASS`、`t2-check PASS`、`zero-tax PASS`、8-seed Cycles 6 机位全盘净胜），已获用户实机目视确认与 F1 响应曲线签认，正式闭合并进入 **V3 中期集成验收**。

- **F1–F6 实机交付与收口验证（RTX 2060 SUPER）**：
  - **F1（`SHaRC 2.0` 双窗 + 事件驱动 `stepBurstLocal / stepBurstBounceTrace / stepBurstBounceCommit` + 3 帧屏探针冲洗）**：复用 `updateLayout` 与同一 `GPUShaderModule`（`0 B` 额外显存、稳态与平滑公转 `0.000 ms` 零税、`0 B spill`）；`card-f-dynamic-m3b` F1 **`PASS`（9/9）**：
    - 关灯：`SHaRC E_loc` `f0` 即达 `100.0%`；屏幕 GI `offF0 = 84.81%` → **`offF1 = 94.93%–95.24%`（`T_95% = 1` 帧）** → **`offF2 = 98.95%–99.02%`（`T_99% = 2` 帧）** → `offF4 = 99.25%`；
    - 开灯：`SHaRC E_loc` `f0` 即达 `100.0%`、`SHaRC E_ind` 全房 84k 单元 `allIndF2 = 97.96%–98.20%` / 固定直照 `onIndF2 = 93.71%–95.60%`（`T_95% <= 2` 帧，`allDebt 75,782 → 0` 于 `f4` 清零）；屏幕 GI（较初版 `f2 = 21.5% / f30 = 71.3%` 跃升至）`onF0 = 74.18%–79.43%` → `onF1 = 87.60%–93.09%` → **`onF2 = 92.26%–95.36%`** → `onF30 = 98.34%–99.52%`（`f2` 与 `f30` 余 `~5%–8%` 差属离屏 SHaRC 量化与屏内 `prevLit` 回灌间物理口径差，交用户按选项 2 看曲线拍板）；平滑公转 `orbitMinBlock = 0.43074`（0 黑块）、`clears0 = clearsAfter = 0`；`lightning-w6` `PASS`（`f0 0.0090 → 0.3535`、`ghostDeltaF3/F15 = 0`）。
  - **F2–F4（Local VSM 动灯/接缝/低模终结线 + Loop-Free 2-Probe 优化）**：`card-f-dynamic-m3b` F2–F4 `PASS`（`totalUmbraSamples = 1607`、`worstUmbraLeak = 0`、`seamDiff = 0.0008`、`maxBacklitSphereVis = 0`）、`local-vsm` 8 灯全动 `0.6451 ms <= 1.40 ms` / `seamDiffPct = 0.0004%`、`vsm-local-invalidation` `PASS`。
  - **F5（`GpuScene` 同帧 `changesSince/effectiveContentRevision` + `recentTransformMask` 0 帧纳入 + SoA Plane-2）**：消除 `GpuScene` 提交后 1 帧滞后，静止厚刚体首动 `f0` 立即命中 Plane-2（`t = 1.4999 m, flags = 8`）、次帧跳回即 `ESCAPE`（0 残影 / 0 `PAGE_UNKNOWN`），`gi-g3a-local-invalidation` `PASS`（`0` 全清）；实景 `shutter` 打开 `f0` 即开天窗边缘光斑、`f1` 达 `90.0%`；`dynamic-t1 --event rigid-body`（`.local/validation/card-f-dynamic-t1-final.json`）**`PASS`（6/6）**，**`videoJod` 由 `6.621 → 6.840`（`+0.219`）**、`staticSampleJodMean 7.984 → 8.111`、`temporalPenaltyJod 1.363 → 1.271`。
  - **F6（`2×2` 最近前景代表 + Cauchy-Schwarz 快路径 3D 点到面双边上采样）**：`card-f-dynamic-m3b` F6 `PASS`（`60.69×` 对比宽柱 `edgeToInnerRatio = 1.005 / leak = 0.008%`；**跨 `2×2` 奇列 `x = 199` 1 px 暗细栏杆 `prod = 0.00013`（`0.002×`）vs `revert = 0.13031`（`2.102×` 亮白边，1,000× 区分）**）；实景 `pg-seed-gi-lab / pillars` `1920×1080 pre_taa_hdr` `18.74×` 对比 **`edge1ToInner = 1.0853 / edge1LeakFrac = 0.48%`**（4× 特写零白边）。
  - **固定相机 `moving-light` Cycles T1 序列（选项 1A）**：`dynamic-t1.mjs --event moving-light --pose t1-alcove`（`.local/validation/card-f-moving-light-t1.json`）**`PASS`（6/6）**，几何+光源双 SHA-256 绑定、`oneFrameOffsetCaught` 4/4 且 `alignedRelErrMotionRoi (0.29894..0.29954) < shifted (0.30271..0.30344)`（`1.19M–1.23M` ROI 像素）、**`videoJod = 8.138`、`staticSampleJodMean = 8.886`、`temporalPenaltyJod = 0.748`、`FLIP = 0.3770`（`max 0.3798`）**；`dynamic-coverage.json` `moving-light` 翻绿 `T1-sequence / PASS`（移动相机 `camera-sweep` 与 `combined-shutter-box-light-whip` 诚实归属 `I/TSR-b`）。
- **静态 ADD 成本收回、全量 ISA 与配对 ABBA 账（RTX 2060 SUPER `1935 MHz` 锁频，`pg-lighting-parity / hall @ 1.0×`）**：
  - 全量 ISA 审计 57/57 `0 B spill`；配对 ABBA `PASS`（`+1.87% / +0.232 ms`），`hall P50 = 12.93 ms / P95 = 13.63 ms`。

## 6. V2 Card H/M5 实机闭合账（2026-12-14，RTX 2060 SUPER `8 GiB`，解锁正常 `1935 MHz` Boost）

- **交付范围**：① `Merged-CWBVH-8`（`WG=64`、`80 B` 量化 8-wide 节点、`36 B/tri`、GPU 128-lane 3D Morton 位双调排序 + `<= 4` 三角微叶子 1–2 级子树、TLAS 构建期预解析 `gi_instance_cwbvh` `O(1)` 根表、`6.00 KiB` LDS 5-block Turing 占用率、$O(1)$ 原子 64-Bin 排序、解耦 V5 命中属性解码与 H2 拆核 `opaque-omm` / `full` 双模 `SW-OMM + 通用玻璃菲涅尔/Beer` 阴影入口）；② 超薄半分辨率 `32-bit VBAO` Compute Pass（0 `inverseSqrt` 有理地平线映射、`2×2` Checkerboard 帧间抖动、100% `< 0.35 m` HZB 覆盖、双瓣 `Bitmask-GGX`、Pass 2B 单循环复用 GI 6×6 LDS 双边权重与条件区间比 `W_micro(ρ)`，彻底退役 `ContactAoPass` 与 7 个 `XeGtao*` 文件，关闭态严格 `0 Pass / 0 B`）；③ V3 封闭腔体多跳白炉金属反弹反照率与曲面 SH-L1 传输修复。
- **`Merged-CWBVH-8` 真实 GPU 时间戳吞吐（`1935–1950 MHz` Boost，262,144 射线 × 8 轮，64 实例 / 73,728 瓦楞三角多层 TLAS+CWBVH-8，`card-h-m5-cwbvh8-vbao`）**：
  - `shadowOpaque (opaque-omm)`：**`0.3505 ms` → `747.9 kRays/ms`**（过 `>= 600–1,000 kRays/ms` 校准门禁）；
  - `coherent` 完整 watertight 最近命中（含 `192 B` `GiSceneHit`）：`sort 0.1262 ms`（`2,077 kRays/ms`）+ `pureTrace 0.7667 ms`（**`341.9 kRays/ms`**）+ `resolve 0.0586 ms` = `0.9516 ms`（`275.5 kRays/ms`）；
  - `incoherent` 全向随机漫反射 watertight 最近命中：`sort 0.1269 ms` + `pureTrace 1.8371 ms`（**`142.7 kRays/ms`**）+ `resolve 0.0660 ms` = `2.0303 ms`（`129.1 kRays/ms`）；
  - 玻璃双界面菲涅尔/Beer RGB 透射最大相对误差 **`0.00000`**、`SW-OMM` `32 clear / 32 occluded / 0 fallback`。
- **实机否决台账（不要再试）**：
  - 全屏 1080p 16-tap VBAO 硬塞 97 VGPR Pass 2B：Nsight 证伪 `pipe_xu` 达 `65.4%` 饱和且触发 Pass 2B 暴涨 `+0.91–2.09 ms`，正式定型超薄半分辨率独立 Pass；
  - `gi_cwbvh8_trace` 扩 `wg_tr_ctx` 至 `21` 槽（`9,728 B` LDS）+ 运行时 `r0[kx]` 动态向量下标：Turing 32 KiB 共享内存掉至 `3` blocks/SM（`-25%` 占用率）叠加 36 条动态选择指令致 `pureTrace` 倒退 `+16%`（`1.176 → 1.366 ms @ 1470 MHz`），压缩回 `8` 槽（`6,144 B` LDS，`5` blocks/SM）并保留无分支 `FFMA` `dot` 后净提速至 `1.005 ms @ 1470 MHz / 0.7667 ms @ 1935 MHz`；
  - Pass 2B 外置 `vbao_resolve_from_gi_hint` 二次 4-tap 循环：虽降 VGPR `102 → 98`，但二次循环与位解包反致 Pass 2B 增量从 `+0.0794 → +0.1333 ms @ 1470 MHz`，回退至单循环复用版（`1935 MHz` 实测 `+0.0575 ms`）。
- **画质、白炉与全栈回归**：
  - 8-seed Cycles 6 机位（`.local/diagnostics/compare-20261214-141143/`）**6/6 机位较 Card G 全线净胜**：均值 **`JOD 7.9920 → 8.0578 (+0.0658)`**、均值 **`FLIP 0.2524 → 0.2233 (-0.0291, -11.5%)`**；
  - `t3-closed-cavity-furnace`：`allSpheres 0.8302 → 0.9074`（`dielectric 0.9132 / metal 0.9017 / walls 0.9580 / maxEnergyGainRel = 0.0000`）；
  - `terms-check` 3/3 `PASS`（`<= 0.035%`）、`pg-t3-white-furnace PASS`、6/6 GPU Oracle 零回归、70/70 RGA ISA `0 B spill / 0 error`。
  - **全量 ISA 审计**（修补多入口 SPIR-V 隔离后 `.local/validation/audit-shader-isa/shader-isa-report.json`）：**57/57 `0 B spill / 0 errors`**；Plane-1 优先 + SoA + 单候选 mip0 + `< 6 cm` 精 OBB 使 `gi_screen_probe_world_trace` 降 **`102 → 84 VGPR`**、`gi_surface_cache_update_trace` 降 **`148 → 129 VGPR`**、`gi_surface_cache_step_burst_bounce_trace` 降 **`130 → 112 VGPR`**、`deferred_local_direct = 84 VGPR`、`deferred_env_gi_full_f32 = 88 VGPR`、`deferred_half_res_gi = 88 VGPR`。
  - **同会话配对 ABBA**（生产 vs 全 5 项 Card F `revert.*` 开关，`.local/diagnostics/roofline-abba-20261214-051223/`，基线标定 `.local/validation/abba-null-rtx-2060-super.json` `0.27257 ms`）：**`regression = PASS`**（`deltaMs = +0.232 ms / +1.87%`、`netWin: unresolved (inside calibrated null band)`、`aDriftPct = 0.66%`、`bDriftPct = 0.09%`，较收口前初版 `+1.305 ms` 收回 `> 82%`；核心三项单 Pass 增耗压缩至：`Opaque deferred/local lights & VSM +0.045 ms`（收回 `94.4%`）、`Opaque deferred/GI & environment +0.028 ms`（收回 `85.8%`）、`GI/screen probes fused +0.116 ms`、`SssrRuntime/Refl/Trace +0.102 ms`、`GI/world cache update +0.015 ms`、`Opaque deferred/GI half-res resolve -0.003 ms`）。
  - **稳态 Roofline 审计**（`.local/diagnostics/roofline-audit-20261214-051011/`）：`hall` 锁频 `1935→1935 MHz` 整帧 `P50 = 12.93 ms / P95 = 13.63 ms / Union P50 = 12.72 ms`、`modeledTimeCoverage = 1.00`、`historyStormCount = 0`（初版 `3.28–5.08 ms` P95 尖刺全面回落至 `1.21–3.30 ms`）；`zero-tax` 4/4（`.local/diagnostics/roofline-zero-tax-20261214-050938/`）严格 `0 Pass / 0 B`。
- **无退化与 8-Seed Cycles 6 机位全盘收据**：
  - `t2-check.mjs`（`.local/validation/card-f-t2-check-final.json`）：**`PASS`**（`halves = 0.837%`、`resetABA = 0.781%`、`resetAA = 0.882%`、`taaHistoryResets = 0`、`committedFrames = 422 / 422`）。
  - 完整 6 机位 × 8-Seed OpenPBR 1.1 Cycles 对照（`.local/diagnostics/compare-20261214-051329/` 对 Card E `195233/`，100% 命中 48 组缓存）：**6 机位聚合指标全线优于 Card E**——均 JOD **`7.986 → 7.987`**、均 FLIP **`0.2522 → 0.2512`**、中位 FLIP **`0.2492 → 0.2453`**、`<0.1` **`11.4% → 11.5%`**、hdrFLIP **`0.5099 → 0.5069`**（其中 `hall` FLIP **`0.2575 → 0.2337`** `-0.0238`、`floor` JOD **`7.691 → 7.727`** `+0.036`）。
  - 11/11 真机 GPU Oracle 全绿（`card-f-dynamic-m3b`、`local-vsm`、`vsm-local-invalidation`、`gi-sdf-trace`、`gi-surface-cache`、`gi-g3a-local-invalidation`、`gi-g3b-local-lights`、`gi-card-c-cache-recovery`、`gi-screen-probe`、`lightning-w6`、`sssr-production`）。非本卡既有项：`restir-di-parity` Case 2 清漆地板 `0.850%` 60 帧抖动归 **H2 / I/TSR-b**。
