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
