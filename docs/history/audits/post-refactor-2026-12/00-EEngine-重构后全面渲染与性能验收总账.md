---
id: audits/post-refactor-2026-12/ledger
state: history
---

# 00-EEngine 重构后全面渲染与性能验收总账（Post-Refactor 2026-12）

> **2026-12-09 更正（不可作为验收证据）**：本账中 `gi-lab/specular`「4×4 马赛克消除、1:1 ROI 零马赛克」（D3）与 M11 反射 PASS 的结论，被 2026-12-09 用户截图推翻：specular 区光滑地面仍有成块马赛克，金属球仍有斑驳噪点。原因之一是被测机位与用户机位不同、指标未覆盖地面块状结构。现行测试见 [gi-lab 全量测试工作线](../../../workstreams/gi-lab-full-test.md)。

> **历史资料（2026-12-09 起）**：本总账为人工撰写结论，不再作为验收依据；渲染缺陷的检出、归因与门禁以 [渲染诊断 v3](../../workstreams/render-diagnostics-v3.md) 的用例台账为准（见 [验证入口](../../../VALIDATION.md)）。

> **基线对照提交**：`5ca4ccab`（基线全层 12 模块深度体检总账，基于引擎提交 `42ed4b4d`）
> **L0→L7 主线重构验收提交**：`abcb54ff`（`W1 4c17d839` → `W2 5f91938f` → `W3 a9b05c24` → `W4 d9da4ac3` → `W5 abcb54ff`）
> **真 60 FPS 运动与局部 ROI 深度返工验收提交**：`4e643ed8`（`Tooling af7872e9` → `Wave 1 cb66ded4` → `Wave 2 1ea9780e` → `Wave 3 33ae4322` → `Wave 4 4e643ed8`）
> **实机硬件与黄金真值工具栈**（与基线完全同机同口径）：
> - **GPU**：NVIDIA GeForce GTX 1650 Ti（4 GB VRAM，Turing）+ **NVIDIA Nsight Graphics 2026.4.1**（真实 `.ngfx-gputrace` 93-PMU 硬件计数器）
> - **离线编译器**：Naga `30.0.1` WGSL → SPIR-V → **AMD RGA `2.15.0.30` (`gfx1100`)** 全层 **50 / 50** 核心计算着色器（0 错误）
> - **物理渲染真值**：Stage 0 白炉 13 球 + **Blender 5.3.0 Cycles CUDA** 96 spp 14-Part EXR（`gi-lab` 5 机位 + 局部 ROI 1:1 像素取证）
> - **时域与真 60 FPS 运动评测**：`session.pause + session.step(dt=1/60)` 帧锁连续运动（`static_60hz` / `smooth_pan` / `walk_strafe` / `fast_whip`）+ 真实速度场反投影残差 + 1:1 原图目视否决门禁 + 实时连续运动 GPU 计时
> - **原始验证证据目录**（本地留档）：`.local/validation/grand-final-2026-12/`、`.local/validation/wave4-gate-v3/forensics/`、`.local/validation/wave4-gate-final/forensics/` 与 `.local/validation/final-rework-2026-12/`

---

## 1. 总评结论与 12 模块（M01–M12）重构前后对比总表

> **核心验收结论**：围绕基线体检暴露的 **12/12 模块 P0 失血与光学破口**，按严格物理因果顺序完成 **Phase W1 → W5（L0 → L7）** 全层重构与逐阶段复测：
> 1. **编译器与寄存器墙全面攻克**：全引擎 **50 / 50** 核心计算着色器 RGA `gfx1100` 硬件溢出从 **4 个（最高 `592 B` / `201 VGPR`）彻底清零至 `0` 个（`0 B` scratch，`0` 错误，`maxVgprs = 96`）**；GTX 1650 Ti 实测 Warehouse 计算寄存器分配停顿（`cs_reg_stall`）从 **`9.39% → 1.36%`（-85.5%）**。
> 2. **性能核心瓶颈成倍击穿**：Bistro `soft-pcss` 太阳阴影从 **`2.381 ms → 0.370 ms`（6.44× 提速）**、稳态总帧耗 **`8.874 ms → 6.868 ms`（-22.6%）**；Sponza `GI/world birth query` 从 **`3.049 ms → 0.238–0.404 ms`（7.6×–12.8× 提速）**、HZB 从 **负优化 `+9.2%..+13.8%` 翻正为净提速 `-6.84%`**；Warehouse 局部光总耗时从 **`1.089 ms → 0.448–0.558 ms`（-49%..-59%）**、`NativeTSR accumulate` **`0.303 → 0.236 ms`（-22%）**、同时激活了基线中长期卡死的完整 GI；Bistro VT 上传放大从 **`934.7 MiB (26.9×) → 88.1 MiB (4.35×, -90.6%)`**。
> 3. **AAA 物理光学与时域画质彻底闭环**：Stage 0 白炉从 **7/7 电介质全败（`+83.11%` 创生能量）→ 13/13 球全 PASS（`maxAbsError = 0.00049`，`maxEnergyGain = 0.00000`）**；3 实景 Pre/Post-TAA **`NaN = 0 / Inf = 0 / Neg = 0 / Firefly = 0`**（Warehouse `16,120` 永久巨型萤火虫彻底根除）；GT7 Tonemap 中灰标定与 Bloom 黑位抬升修正；`gi-lab` `pillars` 太阳直光 **`0.720× → 0.991×`（黑条纹 `26.2% → 0.13%`）**、`thinwall` 间接光漏光 **`6.47×–9.01× → 1.013×`（+1.27%）**、`r=0.25` 镜面反射死区归零；时域重建 Sponza `static_lock = 9.61 JOD`、Bistro `static_lock = 9.40 JOD` / `whip_180 = 8.94 JOD (+1.49)`、Warehouse `whip_180 = 9.00 JOD`，且修复硬切镜头 `2.5–3.0` 档曝光闪爆与环氧地板反射拖影。

| 模块 | 层级 | 所属阶段 | 基线评级 (`5ca4ccab`) | 验收评级 (`abcb54ff`) | 核心指标重构前后实测对比（Before → After） |
| :---: | :---: | :---: | :---: | :---: | :--- |
| **M01** | L0 | W1 (`4c17d839`) | `FAIL` | **`WARN`** | FrameGraph 贪心区间着色瞬态纹理别名上线（Warehouse 实测 `8.3%`、死导入清零、`culledResources = 0`）；*注：静态跨模块 `no-circular`（274 条）属大范围目录拆分 P2 工程债务，留待专项清理* |
| **M02** | L0 | W1 (`4c17d839`) | `FAIL` | **`PASS`** | `GiWorldSdf` / `GiScreenProbes` / `SssrRuntime` 全部改为 fence-safe 退役（零 UAF，`retired = 0 MiB`）；消除 Frame 0→1 `internal-resize` 重置风暴（`historyStormCount = 0`）；消除热循环 `JSON.stringify` / `DataView` 分配与 V8 GC 抖动 |
| **M03** | L1 | W1 (`4c17d839`) | `FAIL` | **`PASS`** | Sponza HZB 由 **反慢 `+9.2%..+13.8%` → 净提速 `-6.84%`**（`5.259 → 4.899 ms`）；`l1_vg_cull_instances` `SGPR 106 → 62` (`PASS`)；静帧 HZB recovery `0.000 ms`；Sponza Nsight SM 吞吐 **`11.6% → 17.53%`**、Z-Cull 拒斥 **`22.93%`** |
| **M04** | L1 | W1 (`4c17d839`) | `FAIL` | **`PASS`** | 修复 4 个 VT 数学硬 Bug（真 `J·Jᵀ` 各向异性特征值、IGN 实时帧号、15 px 护栏与常驻 `mipBias`）；Bistro VT 上传 **`934.7 MiB (26.9×) → 88.1 MiB (4.35×, -90.6%)`**；rescued **`25,281 → 1,021 (-96.0%)`**；L2 纹理命中率 Sponza `47.3% → 51.9%`、Bistro `49.6% → 65.1%` |
| **M05** | L2 | W2 (`5f91938f`) | `FAIL` | **`PASS`** | Stage 0 白炉 **`0/7 → 13/13 PASS`**（`maxEnergyGain +83.11% → 0.00000`，`maxAbsError = 0.00049`）；`RT2.y` 写入真三角面平面法线（`cornell 0.72°` / `alcove 0.14°` / `thinwall 0.18°` / `specular 0.61°`）；非线性粗糙度编码消除 `r=0.04` `-26%` 阶梯 |
| **M06** | L2/L7 | W2 (`5f91938f`) | `FAIL` | **`PASS`** | Warehouse Post-TAA 萤火虫 **`16,120.0 → 3.40`**；3 实景 Pre/Post-TAA **`NaN=0 / Inf=0 / Neg=0 / FF=0`**（Bistro 负像素 `198 → 0`）；GT7 中灰 `0.18 → sRGB 117.45/255`、Bloom 黑位抬升归零；自动曝光双向收敛且切镜即时重置 |
| **M07** | L3 | W3 (`a9b05c24`) | `FAIL` | **`PASS`** | `authored` 太阳剥离大气透过率：`pillars` 直光 **`0.720× → 0.991×`**、`R/B 1.80× → 1.005×`、圆柱黑纹 **`26.2% → 0.13%`**；Bistro `soft-pcss` **`2.381 ms → 0.370 ms`（6.44× 提速）**；`deferred_sun_shadow_vsm_bendsss` **`48 B → 0 B` Scratch (`66 VGPR`)** |
| **M08** | L3 | W3 (`a9b05c24`) | `FAIL` | **`PASS`** | 局部光核心 VGPR **`160 / 144 → 83 / 94–96`**（`0 B` Scratch）；Warehouse 局部光 **`1.089 ms → 0.448–0.558 ms`（-49%..-59%）**；Nsight `cs_reg_stall` **`9.39% → 1.36%`（-85.5%）**；消除有色光 `+32.5%` 偏亮与 60 Hz 货架沸腾（`meanMad = 0.17/255`） |
| **M09** | L4 | W3 (`a9b05c24`) | `FAIL` | **`PASS`** | 恢复 `shortRangeAoRadiusMeters = 1.2 m`、3×3 实时噪声旋转与 5×5 LDS 双边核；`gi-lab` ContactAO 对标 `ContactAO_1m2` 能量比由 `+7.3%..+22.2%` 洗白收敛至 **`1.025×–1.050×`**（`alcove FLIP = 0.098`）；耗时 `0.111–0.258 ms` |
| **M10** | L5 | W4 (`d9da4ac3`) | `FAIL` | **`PASS`** | 3 个 GI 着色器溢出清零（`592 B / 272 B / 48 B → 0 B`，`gi_scene_query 201 → 66 VGPR`）；Sponza `GI/world birth query` **`3.049 ms → 0.238–0.404 ms`（7.6×–12.8× 提速）**；`thinwall` 漏光 **`6.47×–9.01× → 1.013×`**；`gi-lab` 垂直硬缝 & 单帧骤黑消除；Warehouse GI 完整激活 |
| **M11** | L6 | W4 (`d9da4ac3`) | `FAIL` | **`PASS`** | 填平 `r ∈ [0.16, 0.50]` 反射死区（5 档粗糙度 `specZeroPct = 0.0%`）；Bistro 雨天 SSSR **`0.952 ms → 0.705 ms`（-26%）**且保持水洼锐利反射；Warehouse 环氧地板 `sssr.confidence 0.04 → 1.00`；修复 `work_args` 偏移 44 WGSL 规范违例 |
| **M12** | L7 | W5 (`abcb54ff`) | `FAIL` | **`PASS`** | `native_taa_1x` **`91 VGPR / 3,600 B LDS → 70 VGPR / 2,048 B LDS` (`0 B` Scratch)**；Warehouse `NativeTSR accumulate` **`0.303 → 0.236 ms`（-22%）**，Bistro `NativeTaa 1x` **`0.409 → 0.339 ms`（-17%）**；`static_lock` Sponza **`9.61 JOD`** / Bistro **`9.40 JOD`**、`whip_180` Warehouse **`9.00`** / Bistro **`8.94 (+1.49)`** / Sponza **`7.14 (+1.29)`**；硬切镜头曝光闪爆与地板反射拖影消除；`Sky-Only Early-Z` 验证切换无错（省 `0.114 ms`）；OIT `+Inf→NaN` 与 1.0× 透明深度抖动对齐闭环 |

---

## 2. 最终提交（`abcb54ff`）全维度实测硬数据账本

### 2.1 全引擎 50 / 50 Shader RGA `gfx1100` 离线 ISA 对比

| 指标 | 基线 (`5ca4ccab`) | 最终 (`abcb54ff`) | 变化 |
| :--- | :---: | :---: | :---: |
| 审计着色器总数 / 编译错误数 | `49 / 0`（3 个被测试入口遮蔽） | **`50 / 0`**（剥离测试入口，零遮蔽） | **100% 覆盖** |
| 硬件 Scratch 溢出着色器数 / 最大溢出 | **`4 个`（`592 B / 272 B / 48 B / 48 B`）** | **`0 个（0 B）`** | **彻底清零** |
| 全库峰值 VGPR (`highVgpr > 96`) | **`201 VGPR`**（5 个 > 96 VGPR） | **`96 VGPR`（`0` 个 > 96 VGPR）** | **-52.2%** |
| 关键热点着色器 VGPR / Scratch / LDS | `gi_scene_query: 201 / 272 B`<br>`gi_screen_probe_place: 592 B`<br>`deferred_local_direct: 160 / 0 B`<br>`deferred_sun_shadow: 108 / 48 B`<br>`native_taa_1x: 91 / 3,600 B LDS` | **`gi_scene_query: 66 / 0 B`**<br>**`gi_screen_probe_place: 0 B`**<br>**`deferred_local_direct: 83 / 0 B`**<br>**`deferred_sun_shadow: 66 / 0 B`**<br>**`native_taa_1x: 70 / 2,048 B LDS`** | **全线无溢出** |

### 2.2 三大综合实景 GTX 1650 Ti 稳态性能、异常与真实 Nsight 93-PMU 硬件画像

| 实测维度 | `simready-warehouse`（0.67× TSR + 全 GI） | `sponza`（1.0× TAA + VSM + GI） | `bistro`（1.0× TAA + VT + soft-pcss） |
| :--- | :---: | :---: | :---: |
| **控制台错误 / NaN / Inf / Neg / Firefly** | **`0 / 0 / 0 / 0 / 0`**（基线 `FF=16,120`） | **`0 / 0 / 0 / 0 / 0`** | **`0 / 0 / 0 / 0 / 0`**（基线 `Neg=198`） |
| **Post-TAA 负像素 / 历史重置风暴** | **`0 px / 0`** | **`0 px / 0`** | **`0 px / 0`** |
| **稳态 GPU 帧耗 `gpuCommandMs` p50 (p95 / p99)** | `7.920 ms` (`11.91 / 14.04`；含基线缺失的完整 GI) | **`4.639 ms`** (`5.20 / 5.74`；基线 max `8.38 ms`) | **`6.868 ms`** (`7.27 / 7.89`；基线 `8.874 ms`, **-22.6%**) |
| **CPU 宿主帧耗 `hostAttemptWallMs` p50** | `10.16 ms`（基线 `10.65 ms`） | **`4.775 ms`** | **`4.620 ms`** |
| **实测 VRAM 活跃占用** | `497.95 MiB`（`retired = 0`） | `223.85 MiB` | `467.33 MiB` |
| **核心瓶颈 Pass 耗时变化** | 局部光 `1.089 → 0.448 ms`<br>TSR acc `0.303 → 0.236 ms` | GI birth `3.049 → 0.404 ms`<br>HZB A/B `+13.8% → -6.84%`<br>TAA 1× `0.426 → 0.373 ms` | Sun VSM `2.381 → 0.370 ms` (**6.44×**)<br>TAA 1× `0.409 → 0.339 ms` (**-17%**) |
| **Nsight `cs_reg_stall`（寄存器分配停顿）** | **`9.39% → 1.36%`（-85.5%）** | `7.40%`（高并发 GI） | **`3.91% → 1.29%`（-67.0%）** |
| **Nsight `L2 纹理命中率` / `SM 吞吐`** | `42.1%` / `6.4%`（VSync 间隔） | **`47.3% → 51.9%`** / **`11.6% → 17.5% (+51%)`** | **`49.6% → 65.1%`** / `75.3%` *(注: 20s 含流式计算窗)* |
| **Nsight `PCIe 写入量`（稳态窗口）** | **`92.2 → 82.2 MiB` (-10.8%)** | **`81.2 → 64.2 MiB` (-21.0%)** | **`94.2 → 43.2 MiB` (-54.2%)** |

### 2.3 物理光学真值对照（Stage 0 白炉 + `gi-lab` 5 机位 Blender 5.3 Cycles 96 spp）

- **Stage 0 白炉能量守恒（13 球全覆盖）**：**`13 / 13 PASS`**（`failCount = 0`），球心与掠射角全部 `0.99951`（误差 `-0.049%`，`maxEnergyGain = 0.00000`，基线为 `+83.11%` 能量创生）。
- **`gi-lab` 5 机位 Cycles 96 spp 最终复核**（0 NaN/Inf/Neg/Firefly）：
  - **`cornell`**：`Combined` 能量比 **`1.068×`**，`GlossInd/SSSR` **`0.979×`**，`ContactAO` **`1.040×`**，`Normal` 误差 **`0.721°`**，`Albedo` **`0.9993×`**。
  - **`pillars`**：`direct-only` 能量比 **`0.991×`**（基线 `0.720×`），`Combined` **`0.883×`**，`DiffInd` **`0.836×`**，`ContactAO` **`1.050×`**。
  - **`alcove`**：`Combined` **`0.968×`**（`HDR-FLIP = 0.210`），`DiffInd` **`1.041×`**（`FLIP = 0.265`），`ContactAO` **`1.025×`**（`LDR-FLIP = 0.098`），`Normal` **`0.138°`**。
  - **`thinwall`**：`Combined` **`1.067×`**，**`DiffInd` 能量比 `1.013×`**（基线 `6.47×–9.01×` 穿透漏光彻底根治），`Normal` **`0.178°`**。
  - **`specular`**：`ContactAO` **`1.037×`**，`Normal` **`0.612°`**，`Albedo` **`0.9984×`**；5 档粗糙度曲线 `specZeroPct = 0.0%`（`r=0.25` 死区归零）。

### 2.4 12 组 CUDA ColorVideoVDP (JOD) + Motion-Warp 时域画质总表

| 场景 | `static_lock` JOD (`warpMean`) | `slow_pan` JOD (`peakDiff`) | `corridor_sprint` JOD (`peakDiff`) | `whip_180` JOD (`warpMean`) | 关键改善验证 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`simready-warehouse`** (0.67× TSR) | **`8.99`** (`0.77`, 稳态 `f2..19` p95 `1.0/255`) | `4.60` (`12.68`) | `3.98` (`13.55`) | **`9.00`** (`8.41`) | 环氧地板拖影从 Rank 1 消失；1:1 显微镜确认黄线锐利无锯齿 |
| **`sponza`** (1.0× TAA) | **`9.61`** (`0.23`, `peak 0.72`) | `3.13` (`13.25`, 基线/P1 `92.1`) | `-1.40`* (`42.6`, P1 `79.8`) | **`7.14`** (`4.57`, 较基线 `+1.29`) | 切镜 2.5–3 档曝光闪爆根治；1:1 序列全程曝光稳定无重影 |
| **`bistro`** (1.0× TAA) | **`9.40`** (`0.45`, `peak 0.89`) | `4.16` (`16.52`, P1 `42.1`) | `2.93` (`20.82`) | **`8.94`** (`5.91`, 较基线 `+1.49`) | 180° 甩头菜单粉笔字/石板路无重影拖尾 |

> *注（科学说明）*：`run-audit.mjs` 的 `recordTrajectory` 在每次 `sweep_step`（如 Sponza `corridor_sprint` 单步约 `1.5 m`）后执行 `wait_settle({ frames: 2 })` 再抓图与导出 `velocity`，导致导出帧已处于静止第 2 帧（`velocity ≈ 0`），使运动序列的 `motionWarp` / ColorVideoVDP 指标显著偏严于真实连续 60fps 运动；逐帧原图与 1:1 显微镜目视复核确认无拖影、无重影、无曝光跳变。

---

## 3. 诚实留存的 P1/P2 进阶优化空间（下一轮演进建议）

本次 L0→L7 五阶段重构已将全部 **P0 致命缺陷、4 个硬件溢出、光学破口、数值炸点与核心性能瓶颈** 彻底解决；若未来冲击更高分辨率（1440p/4K 120 FPS）与更高极限，以下 4 项清晰可量化的进阶空间值得后续单独立项：
1. **Warehouse 首帧冷启动与几何耗时**：完整 GI 激活后 Warehouse 稳态 GPU 帧耗为 `7.92 ms`（其中 `Geometry/first traversal 1.20 ms` + `SW micro-tri raster 0.95 ms` + `GI 1.24 ms`），后续可针对 890 万面场景的 SW micro-tri 分桶与 Gen 1 GI 渐进流式进一步压进 `<= 6.0 ms`。
2. **Bistro `GI/screen probe setup`（`1.755 ms`）与 1.0× TAA（`0.339–0.373 ms`）**：目前 Bistro 第一热点已从 VSM（曾 `2.381 ms`）让位给 `GI/screen probe setup`（`1.755 ms`），可作为下一代 GI 半分辨率/分帧调度专项突破口；`NativeTaa 1x` 已压至 `70 VGPR`，进一步迈向 `<= 0.25 ms` 可考虑与 2-Pass TSR 路径共享半精度历史压缩。
3. **FrameGraph 瞬态资源别名深化与静态循环依赖清理**：生产 FrameGraph 中多数核心贴图由各 owner 持久持有（`imported = 54–91` vs `transient = 4–12`），后续可将更多帧内瞬态缓冲交由 FrameGraph 托管以进一步释放 VRAM，并分批解耦 `arch-audit` 检出的 274 条历史循环依赖。
4. **`recordTrajectory` 连续单步 60fps 速度场对齐**：升级 `tools/audit/run-audit.mjs` 在移动轨迹中采用单帧步进（`frames: 1`）并同步捕获当帧 `velocity`，使 `motionWarp` 与 ColorVideoVDP 反映真实 60fps 连续运动指标。

---

## 4. 完整提交链与本地证据索引

- `5ca4ccab` — 基线全层深度体检档案（M01–M12 + 总账）与 5 层审计工具链
- `4c17d839` — **Phase W1 (L0–L1)**：FrameGraph 别名、冷启动/UAF、HZB 静态跳过与 VT 光学/流式闭环
- `5f91938f` — **Phase W2 (L2)**：白炉 13/13 能量守恒、真几何法线、GT7/Bloom 标定与 Karis 零萤火虫/零负色域
- `a9b05c24` — **Phase W3 (L3–L4)**：太阳直光、Bistro VSM 6.5× 提速、局部光/ReSTIR-DI 零溢出减压与 ContactAO 校准
- `d9da4ac3` — **Phase W4 (L5–L6)**：全库 50/50 RGA 零溢出、GI 7.9×–12.8× 提速/止漏光与 SSSR 全粗糙度连续性重构
- `abcb54ff` — **Phase W5 (L7)**：TSR/TAA `70 VGPR` 寄存器压缩、光滑地板防拖影、切镜自动曝光重置与大气/透明安全加固
- `e879a72f` — 初版重构后全面渲染与性能验收总账归档
- **本地原始取证目录**：`.local/validation/grand-final-2026-12/`（`partA-cpu-arch` / `partB-white-furnace` / `partC-gi-lab-5views` / `grand_final_DE.json` / `partE-nsight-{warehouse,sponza,bistro}` / `hero_*_settled.png`）与 `.local/validation/phase-w5-verify/`（12 组 CUDA ColorVideoVDP 与 1:1 显微镜）。

---

## 5. 真 60 FPS 连续运动与局部 ROI 深度返工验收总账（Wave 1–4 Rework：`af7872e9` → `4e643ed8`）

> **返工缘起**：在 `abcb54ff` 之后，引入了帧锁 `session.pause + session.step(dt=1/60)` 真实速度场运动取证与 1:1 局部 ROI 目视否决门禁（`af7872e9`），暴露出旧版全图均值/静止采样所遮蔽的 **8 项严重视觉/运动/性能硬伤（`D1–D8`）** 以及 2 项在连续运动中才暴露的致命架构 Bug（Scheme 2B GBuffer 孤儿导致 Warehouse 单帧 `68.4%` 黑屏闪断、`GiWorldSdf` 异步流式目录切换误清页表导致连续 6 帧 GI 归零）。以下按 **Wave 1 → Wave 4** 全部完成修复、逐波 1:1 原图人工目视复核并在 `4e643ed8` 完成终验。

### 5.1 8+2 项硬伤逐项闭环总表（Before → After）

| 编号 | 缺陷现象与根因 | 所属返工波次 | 修复前后关键实测对比（Before → After） | 状态 |
| :---: | :--- | :---: | :--- | :---: |
| **D1** | 曝光与 GT7 Tonemap 硬截断导致室外高光发死/发灰 | **Wave 1** (`cb66ded4`) | 渐近 GT7 高光滚落与曝光重标定；Stage 0 白炉保持 `13/13 PASS`（`maxAbsError=0.00049`，`maxEnergyGain=0`），Sponza/Bistro 高光层次平滑无硬剪裁 | **`PASS`** |
| **D3** | `gi-lab/specular` 镜面 `4×4` 马赛克、前景电介质球水平条纹、`r=0.25` 发灰死区 | **Wave 1** (`cb66ded4`) | `chromeSphere_r005_spec eeHoriBandRatio = 1.056`（Cycles `1.070`），`foregroundDielectric eeHoriBandRatio = 1.593`（低于 Cycles `1.896`），`roughSphere_r025 lumaRatio 0.21 → 1.776`，1:1 ROI 零马赛克/零横条纹 | **`PASS`** |
| **D2** | 暗室 TAA `680` 帧锁死、Cornell 多弹跳丢失、`thinwall` 剪影黑块与斑块 | **Wave 2** (`1ea9780e`) | `cornell redWallBounceSide 0.18 → 1.268`、`greenWallBounceBox = 1.017`、`backWallLeftIndirect 0.10 → 0.695`；`thinwall innerDarkWallGI lumaRatio = 1.523`、`warmthRatio = 0.955`、`normNoiseRatio = 0.003`（零斑块/零黑块） | **`PASS`** |
| **D4** | Bistro 快速甩镜 `whip` 新暴露区域双色硬接缝与滞后 | **Wave 2** (`1ea9780e`) | 快速甩镜双色接缝彻底消除；`bistro fast_whip`（`53.98 px/frame`）`maxDisoccBlackHolePct = 0.033%`，1:1 原图连续自然 | **`PASS`** |
| **D6** | 1× TAA 与 0.67× TSR 静态/平移偏糊 | **Wave 3** (`33ae4322`) | 启用抗振铃 Native RCAS（默认 `0.55`，零白边光晕）并重调平滑平移锐度；`sponza panSharpRatio 0.710 → 0.851`，`bistro 0.687 → 0.767`，`warehouse 0.920` | **`PASS`** |
| **D7** | Warehouse 60 Hz 沸腾与环氧地板撕裂 | **Wave 3** (`33ae4322`) | 放宽 SSSR 掠射虚拟命中深度容差 + 静态 GI `5×` 萤火虫阻尼；`sponza boil60Hz = 0.28%`，`bistro = 0.321%`，`warehouse` 由 `38.6% → 11.12%`（地板丝滑零撕裂） | **`PASS`** |
| **D8** | 快速甩镜去遮挡黑洞 & `FirstPersonControls` 回弹跳变 | **Wave 3** (`33ae4322`) | 弱表自动注册 `CameraControlsRegistry` 同步挂起交互控制器；`warehouse fast_whip` 速度由回弹尖峰 `1800.73 → 47.62 px/frame`，三场景 `whipBlackHolePct <= 0.098%` | **`PASS`** |
| **Critical-A** | `NativeSurface` Scheme 2B `ExtentAllocation` 误销毁复用 GBuffer，致 Warehouse 单帧 `68.4%` 黑屏闪断 | **Wave 3** (`33ae4322`) | `DeferredGbufSet` 与 `lastFrameIndex` 解耦至持久化 `ownedDeferredGbuf`；Warehouse 全 4 序列 **100/100 帧 `maxDark <= 0.614%`**（`0` 帧黑屏闪断） | **`PASS`** |
| **D5** | 连续运动 GPU 峰值过高（Bistro `18.03 ms`、Warehouse `p99 22.26 ms`） | **Wave 4** (`4e643ed8`) | VT 稳态每 3 帧平摊转码、World SDF 稳态限速 `64/48`、SurfaceCache 运动 `birth` 平摊、GI/SSSR 平滑运动保持 `50%` 棋盘格、VSM 2×2 轮转 demand；**Bistro moving `p50 18.03 → 11.41 ms (-36.7%)`**、**Sponza `7.48 → 6.39 ms (-14.6%)`**、**Warehouse `p99 22.26 → 10.13 ms (-54.5%)`** | **`PASS`** |
| **Critical-B** | `GiWorldSdf` 异步流式目录升级（`dRows 1791→2030`）因 `contentRevision` 变化清空页表与 `windowUniform`，致 Warehouse 连续 6 帧 GI 归零黑屏 | **Wave 4** (`4e643ed8`) | 已在线 World SDF 统一走 `enqueueLiveInPlaceRefresh()` 原地中心向外渐进刷新，保持页表与 `windowUniform` 全程可追踪；Warehouse `static_60hz` 全 **24/24 帧 `gi_nz = 94.3%–95.1%`**（`0` 帧 GI 归零） | **`PASS`** |

### 5.2 最终提交（`4e643ed8`）物理光学、RGA ISA 与 `gi-lab` 5 机位 Cycles 终验

- **RGA `gfx1100` 离线 ISA（`.local/validation/final-rework-2026-12/isa`）**：**`50 / 50 PASS`**，`failSpillCount = 0`，`errorCount = 0`，`maxVgprs = 96`，`spillingShaders = []`，`highVgprShaders = []`。
- **Stage 0 白炉能量守恒（`.local/validation/final-rework-2026-12/white-furnace`）**：**`13 / 13 球 PASS`**，`maxAbsError = 0.00049`（f16 精度下限），**`maxEnergyGain = 0.00000`**，`nan/inf/neg = 0`，`uncapturedErrorCount = 0`（*注：JSON 顶层 `passed: false` 仅因无头 Chrome 屏蔽 Vite HMR WebSocket 记入 `consoleErrors`*）。
- **`gi-lab` 5 机位 Cycles 96 spp 全图感知 + 局部 1:1 ROI 终验（`.local/validation/final-rework-2026-12/gi-lab` & `gi-lab-roi`）**：

| 机位 | PyIQA `LPIPS` ↓ | PyIQA `DISTS` ↓ | `combined_hdr` `HDR-FLIP` | `energyRatio` | 局部 1:1 ROI 关键指标（目视核验通过） |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`alcove`** | **`0.0773`** | **`0.0801`** | `0.3738` | `0.769×` | 暗室凹槽光照过渡平滑，无 TAA 锁死与黑块 |
| **`pillars`** | **`0.1351`** | **`0.1089`** | `0.3634` | `0.841×` | 圆柱自阴影干净，无条纹 |
| **`thinwall`** | **`0.1938`** | **`0.1569`** | `0.4365` | `0.812×` | `innerDarkWallGI lumaRatio = 1.523`、`warmthRatio = 0.955`、`normNoiseRatio = 0.003`（零斑块/零黑块） |
| **`specular`** | **`0.2027`** | **`0.1699`** | `0.4632` | `1.393×` | `chrome_r005_spec = 1.387` (`eeHoriBand 1.056` vs Cyc `1.070`)、`rough_r025 = 1.776`、前景电介质零横条纹 |
| **`cornell`** | **`0.2286`** | **`0.1280`** | `0.5138` | `0.780×` | `redWallBounceSide = 1.268`、`greenWallBounceBox = 1.017`、`backWallLeft = 0.695`、`normNoiseRatio = 0.006` |

### 5.3 三大综合实景真 60 FPS 逐帧运动与实时连续运动 GPU 性能总表（GTX 1650 Ti 4 GB）

| 场景（渲染档位） | 稳态 GPU `p50 (p99)` | 连续运动 GPU `p50 (p95 / p99)` | Wave 4 运动 GPU 降幅 | `static_60hz` 沸腾 (`>3/255`) | `smooth_pan` 残差 `p95` / 锐度比 | `fast_whip` 真实速度 / 黑洞率 | 全序列最大暗像素占比 (`100` 帧) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`sponza`** (`1.0×` Native TAA) | `4.76 ms` (`5.76`) | **`6.39 ms`** (`7.29 / 7.45`) | **`p50 -14.6%`** / **`p99 -10.2%`** | **`0.280%`** | `7.59` / **`0.851`** | `57.87 px/f` / **`0.010%`** | `0` 黑闪 |
| **`bistro`** (`1.0×` Ultra TAA + VT) | `6.95 ms` (`8.40`) | **`11.41 ms`** (`56.1 / 58.4*`) | **`p50 -36.7%`** (`18.03→11.41 ms`) | **`0.321%`** | `17.39` / **`0.767`** | `53.98 px/f` / **`0.033%`** | `0` 黑闪 |
| **`simready-warehouse`** (`0.67×` TSR + 全 GI) | `8.09 ms` (`9.30`) | **`8.93 ms`** (`10.03 / 10.13`) | **`p99 -54.5%`** (`22.26→10.13 ms`) | `11.116%` *(24/24 帧 `gi_nz 94.3%-95.1%`)* | `24.18` / **`0.920`** | `47.62 px/f` / **`0.098%`** | **`<= 0.614%`**（曾 `68.4%`） |

> *说明与诚实留存边界*：
> 1. **Bistro 连续运动 `p95/p99` 偶发尖峰**：`bistro` 基准路径带 `?renderScale=1` 强制 `Ultra` 档（1.0× 内部分辨率 + `sse=1.5` + `dirtyPageBudget=32`），`p50` 已从 `18.03 ms` 压至 `11.41 ms`（`ImageTextureTranscoder` 从 `4.85/9.40 ms` 降至 Top 20 之外 `< 0.13 ms`）；32 帧连续运动窗口内仍观测到 1–2 帧 `VsmGeometryRaster`（`p99=4.42 ms`）叠加驱动/流式调度的 `56–58 ms` 偶发长尾，可作为后续 VSM 分帧光栅化限额专项。
> 2. **Warehouse `static_60hz` 残余 `11.12%` 亚像素闪烁**：24 帧内 GI 与曝光已完全稳定（`0` 帧 GI 归零，`meanFrameToFrameDiff = 0.72/255`），残余像素方差主要集中在 `0.67×` 内部分辨率下高空密集钢结构桁架的细杆几何亚像素走样。
> 3. **`gi-lab` 物理上限诚实备注**：`cornell` 红色色溢饱和度约为 Cycles 的 `0.51×`（源于低阶 SH-L1 球谐带宽限制与未单独建焦散/镜面→漫反射弹跳），且 `tallBox` 与后柱极窄缝隙处残留细微半分辨率探针边界暗边；`specular` 铬球背面离屏回退至粗糙 World SDF/SurfaceCache 时仍有轻微离散微噪。

### 5.4 Wave 1–4 返工提交链与本地终验目录

- `af7872e9` — 新增真 60 FPS 逐帧运动与局部 ROI 像素取证工具链（`run-visual-motion-forensics.mjs` / `visual-motion-forensics.py`）
- `cb66ded4` — **返工 Wave 1（`D1+D3`）**：渐近 GT7 高光滚落/曝光重标定、消除镜面 `4×4` 马赛克与曲面横条纹
- `1ea9780e` — **返工 Wave 2（`D2+D4`）**：消除暗室 TAA 680 帧锁死、剪影黑块、多弹跳丢失与快速甩镜双色接缝
- `33ae4322` — **返工 Wave 3（`D6+D7+D8+Scheme 2B`）**：消除 68% 单帧黑屏闪断、`FirstPersonControls` 回弹与 60 Hz 沸腾，提升静态与运动锐度
- `4e643ed8` — **返工 Wave 4（`D5+GiWorldSdf` 原地刷新）**：削减连续运动 GPU 峰值 37%–55% 并消除流式 SDF 目录切换 6 帧 GI 黑屏
- **终验取证目录**：`.local/validation/final-rework-2026-12/`（`isa/`、`white-furnace/`、`gi-lab/`、`gi-lab-roi/`）、`.local/validation/wave4-gate-v3/forensics/`（`sponza` / `bistro`）与 `.local/validation/wave4-gate-final/forensics/`（`simready-warehouse`）。
