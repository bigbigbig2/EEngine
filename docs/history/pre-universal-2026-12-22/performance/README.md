---
id: performance/readme
state: history
verifies:
  files:
    - AGENTS.md
    - docs/MASTER.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/architecture/native-shading.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/quick/run.mjs
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# 统一性能与画质度量账本（Hardware Roofline & AAA Parity Ledger）

本页是 EEngine 全引擎性能与画质同账的**唯一权威度量规约与诚实实测总看板**，承载 [AGENTS.md](../../AGENTS.md)「全局目标」与 [MASTER.md](../MASTER.md) 的落地核算。原始实测产物存放在 `.local/`。

---

## 1. 账本总纲：废除固定帧预算，锚定双极物理标尺

EEngine 的工程度量同时受以下两条不可妥协的全局硬约束支配，绝不以一方换另一方：

1. **性能标尺——逼近硬件物理极限（Hardware Roofline）**
   - **彻底废除「1080p 60 FPS / 16.667 ms 帧预算」式的及格线与封顶线**。`1920×1080（DPR 1）` 仅作为统一诊断与跨渲染器真值对标的基准视口，绝不是性能优化的终点。
   - 无论当前整帧耗时是 `25 ms` 还是 `5 ms`，只要任一 Pass 的实测耗时显著偏离其在目标 GPU 上的 **理论物理下限（DRAM/L2 带宽下限、ALU/SFU/纹理吞吐下限）**，或存在同类工作重复执行、冗余全屏显存往返、低占用率或流送/失效长尾尖刺，即判定为**未清偿的性能欠账**。
2. **画质标尺——媲美顶级现代化光线追踪 AAA 游戏引擎**
   - **脱离画质真值账的性能数字一律无效**。禁止靠有偏近似、能量截断、降低内部物理精度或魔法常数换取耗时下降。
   - 所有模块与整帧性能账必须绑定同提交、同场景下的独立原生离线物理真值（T0 解析射线、T1 原生 Blender Cycles 静态 + 60 FPS 动态、T2 零摊销参考、T3 单跳与封闭腔体多跳白炉）。

---

## 2. 逐 Pass 硬件物理极限（Roofline）核算模型

### 2.1 理论物理下限与极限效率公式

对单个 GPU Scope / Pass，先由源码与真实活跃工作集推算算法最小必需资源消耗，再除以目标 GPU 的实测/峰值吞吐，得到 **理论物理下限 $T_{\text{floor}}$** 与 **Roofline 硬件极限效率 $\eta$**：

$$T_{\text{floor}} = \max\left(\frac{B_{\text{dram}}}{BW_{\text{eff}}},\; \frac{W_{\text{alu}}}{FLOPS_{\text{peak}}},\; \frac{W_{\text{xu}}}{XU_{\text{peak}}},\; \frac{W_{\text{tex}}}{TEX_{\text{peak}}}\right), \qquad \eta = \frac{T_{\text{floor}}}{T_{\text{measured}}} \in (0, 100\%]$$

> 其中 $BW_{\text{eff}}$ 为 M0 `K-CAL0` STREAM-WGSL 在当前显卡上实测的可持续有效带宽天花板（约理论峰值的 `75%–85%`）；$W_{\text{xu}} / XU_{\text{peak}}$ 为 Turing `pipe_xu`（SFU / `MUFU` / `F2I` / `I2F` / `POPC`）特殊指令管线物理下限（每 SM 16 ops/周期）。

每个重点 Pass 必须说清 6 项物理账：**① 活跃工作量**（稀疏工作严禁全屏盲扫）、**② 显存冷热字节账**、**③ ALU/SFU/纹理算力账**、**④ 瓶颈归属与三大铁律**（VGPR 占用率、Wave 发散压实、Fragment 100% 零 UAV 保 Early-Z）、**⑤ 单逻辑队列 Pass 融合与屏障税**、**⑥ `0 / 50 / 100%` 盈亏平衡门禁**。

> **重要废除声明（2026-12-15）**：**正式废除 AMD RGA (`gfx1100`) 静态反汇编作为 NVIDIA Turing `0 B spill` 证明**。RGA 仅可作 WGSL 编译参考，NVIDIA 寄存器/占用率问题一律以真机时间戳、Roofline $\eta$ 与按需 Nsight Compute 实测为准。

### 2.2 仓库校准硬件档案（Reference GPU Profiles）

| 硬件角色与型号 | 架构 / 计算单元 | 理论 FP32 / FP16 / `pipe_xu` 峰值 | 显存规格与理论峰值 $BW_{\text{peak}}$ | M0 `K-CAL0` STREAM-WGSL 实测天花板（$BW_{\text{eff}}$ / FMA / `pipe_xu`） | 1080p（2.07M px）单趟 `rgba16f`（16.59 MB）纯带宽下限 |
| :--- | :--- | ---: | ---: | :--- | ---: |
| **开发基准卡**：NVIDIA GTX 1650 Ti Mobile | Turing TU117 · 16 SMs | `3.07` / `6.14` TFLOPS / `384` Gops/s | 4 GB GDDR6 (128-bit) · **`192.0 GB/s`** | 待 1650Ti 宿主执行 `node tools/diagnostics/k-cal0.mjs --gpu gtx-1650-ti` 冻结 | 理论 `0.0864 ms`（读+写 `0.1728 ms`） |
| **桌面对照卡**：NVIDIA RTX 2060 SUPER | Turing TU106 · 34 SMs | `7.18` / `14.36` TFLOPS / `898` Gops/s | 8 GB GDDR6 (256-bit) · **`448.0 GB/s`** | **`406.11 GB/s`**（Triad, 90.65%；Copy `395.39 GB/s`）/ **`8.19 TFLOPS`** / **`1006.55 GOPS/s`**（32 ns 未量化、1950 MHz 零漂移，`.local/validation/k-cal0-rtx-2060-super.json`） | 实测 `0.0408 ms`（理论 `0.0370 ms`） |

---

## 3. 五维全生命周期考核定义（P1–P5）

| 维度 | 核心度量指标与自动化硬门禁 | 权威工具 |
| :--- | :--- | :--- |
| **P1 · 稳态逐 Pass Roofline** | `GPU Production Union` P50/P95、逐 Scope 真 GPU 时间戳（含反射 6 子 Pass 拆分）、$T_{\text{floor}}$ 与 $\eta$、同条件串行四腿 `A1→B1→B2→A2` ABBA 净胜（跑前须 `nvidia-smi` 核验未锁频） | `roofline-ledger.mjs audit / abba`、`quick/run.mjs timing` |
| **P2 · 动态与流送长尾** | 高速甩镜、动灯、动刚体、VG 页发布与 VSM 失效窗口下的 **P99 / Max 单帧耗时**（`P99/P50 <= 1.50`、`Max/P50 <= 2.00`、`historyStormCount = 0`） | `roofline-ledger.mjs audit --motion`、`quick/run.mjs motion` |
| **P3 · 冷启动与资产收敛** | Bistro Fresh-Profile 冷 PSO 编译窗 **`<= 4.0 s`**（2060S）、VT 24 页 GPU 转码耗时、VG `view-settled` 收敛时间 | `validation/labs/pso-compile-attribution/`、`run.mjs` |
| **P4 · 显存工作集与零税** | 双卡物理工作集水位（1650Ti `<= 3.5 GiB` 稳态驻留）、10 min 漫游零泄露、**全特性关闭态严格 `0 Pass / 0 B`**（Anchor A5） | `roofline-ledger.mjs zero-tax`、`ResourceAccounting`、`vram-soak` |
| **P5 · 自动化静+动光追画质** | ① 原生 Blender Cycles 静态 + 60 FPS 连续动态：**逐机位 JOD `>= 9.50`、LDR FLIP 均值 & 中位数 `<= 0.05`、FLIP `< 0.1` `>= 90%`**；<br>② T3 单跳 & 封闭腔体多跳白炉 **`1.000 ± 3%`（0 增益）**、物理五主项闭合 `<= 0.1%`、单开关 A/B 消费非零、全帧 `0 NaN/Inf/负值`；<br>③ 专治靶场交互页完整保留供可选检视，**不设强制人工签认阻塞门禁** | `parity.mjs`、`dynamic-t1.mjs`、`video-parity.mjs`、`component-ledger.mjs`、`terms-check.mjs` |

---

## 4. 诚实现状总看板（基线 `cd9def61`，2026-12-15 审计实况）

> **只记实证，不粉饰**。下列任一项未达绝对硬门禁均如实标红 `FAIL` 或 `MISSING`，直至对应 `M0–M7` 模块自动化通关后凭新收据更新。

### 4.1 画质真值现状（P5）

| 指标 | 全局硬门禁 | 最新实测现状（RTX 2060 SUPER） | 缺口 | 状态 | 归属模块 | 收据 |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **8-seed Cycles JOD**（`lighting-parity` 6 机位） | 逐机位 **`>= 9.50`** | 均 **`8.295`**（`8.039 .. 8.530`，0/6 达标） | `-0.97 ~ -1.46 JOD` | **FAIL** | M0, M3, M4, M7 | `.local/diagnostics/compare-20261215-055249/metrics.json` |
| **LDR FLIP 均值 / 中位数**（6 机位） | 逐机位 **`<= 0.050`** | 均 **`0.1350`** / 中位 **`0.1097`**（0/6 达标） | 超限 `1.4× ~ 3.5×` | **FAIL** | M3, M4, M5, M7 | 同上 |
| **FLIP `< 0.1` 像素占比**（6 机位） | 逐机位 **`>= 90.0%`** | 均 **`44.6%`**（`23.0% .. 59.4%`） | `-30.6 ~ -67.0 pp` | **FAIL** | M3, M4, M7 | 同上 |
| **T3 单跳白炉（16 球 OpenPBR 1.1）** | `1.000 ± 0.005`，0 增益 | **`0.9994–0.9999`**（`maxAbsError = 0.0006`，`gain = 0`） | 无 | **PASS** | M1 已闭环 | `.local/validation/m1-live-gpu-probe.json` |
| **M1 Direct+IBL 8-seed Cycles（3 机位）** | 逐机位 `JOD >= 9.50` / `FLIP <= 0.05` / `<0.1 >= 90%` | `openpbr 9.561 / 0.0357`、`micro-mips 9.810 / 0.0364`、`vt-uber 9.741 / 0.0424`（`<0.1` `93.8–97.9%`） | 无（纯直接光+IBL 表面域） | **PASS** | M1 已闭环 | `.local/diagnostics/compare-20261216-030219/ab.html` |
| **M2 纯直接光 Cycles（静态 7 机位 + 4 项分项 + 60 FPS pre-TAA 动态）** | 逐机位 `JOD >= 9.60` / `FLIP <= 0.04` / `<0.1 >= 93%` + 局部 `worstRoi / edgeBand / edgeJitter` 硬门禁；分项 `E/C ∈ [0.98, 1.02]` | 2060S 原 4 机位全过；2026-12-17 M2f（GTX 1650 Ti）新增 3 组纯白平面照妖镜与局部硬门禁：`local-vsm-seam 9.869 / 0.0226 (worstRoi 0.0743, edgeP95 0.1229)` 与 `white-mega-soft 9.931 / 0.0280 (worstRoi 0.0743, edgeP95 0.0717)` 全项 `PASS`；`white-local-soft` `JOD 9.351→9.848 / worstRoi 0.4896→0.1112 / edgeP95 0.5060→0.1177 (PASS)`；`sun-contact 9.722 / 0.0247`、`area-lights 9.695 / 0.0312 (edgeP95 -33%)`、`stress-64 9.765 / 0.0412 (edgeP95 -38%)`、`white-sun-slanted 9.833 / 0.0387`；7/7 机位 4 项分项 `0.9835–1.0092`（闭合 `<= 0.048%`）；60 FPS pre-TAA 动态：`direct-shadows-local-soft` 全项 `PASS`（`videoJod 9.676 / FLIP 0.0230 / worstRoi 0.0915 / edgeJitterRms 0.00609`）、`direct-shadows-sun-slanted` 修复 `GiSceneLease` 活锁后 `videoJod 6.266→9.502 / FLIP 0.0381 / 0 px lag` | 如实归因：`sun-contact` `edgeP95 0.1474` 含 M5 天空地平线 `EDGE#1=0.3001`；`white-sun-slanted` `worstRoi 0.0934` 为关 GI 态暗顶棚天空 IBL；`direct-shadows-sun-slanted` `edgeJitterRms 0.03284` 含关 TAA 态 3 cm 薄板 1 px 几何边缘锯齿 | **双卡闭环（纯直接光域）** | M2 / M2f 已闭环 | `.local/diagnostics/compare-20261217-104704/`、`ledger-20261217-114002/`、`dynamic-t1-direct-shadows-local-soft-20261217T105417/`、`a3-dynamic-t1-direct-shadows-sun-slanted-20261217T113926.json` |
| **T3 封闭腔体多跳白炉** | **`1.000 ± 3%`**，0 增益 | **`0.9803`**（球） / **`0.9870`**（墙，`gain=0.0000`, `seam=0.47%`, AO 消融 `0.00%`） | 无（较基线 `0.872` 根治 +10.8 pp） | **PASS** | M3 待用户确认 | `.local/validation/t3-closed-cavity-furnace-m3-frozen-final.json` |
| **M3 漫反射 GI + 32-bit VBAO Cycles（静态 4-seed 3 机位 + 分项 + 16b 动态 + 实机甩镜）** | 逐机位 `JOD >= 9.50` / `FLIP <= 0.05` / `<0.1 >= 90%`；`diffEnvDirect / diffMultiBounce ∈ [0.95, 1.05]` | 静态：`cornell-slit` **`9.536 / 0.0405 (med 0.0344, <0.1 96.06%) ALL PASS`**、`offscreen-bleed` **`9.538`** `/ 0.0631 (<0.1 96.77%, lumRatio 1.007)`、`vbao-crevices` `9.254 / 0.0558 (med 0.0494 PASS, <0.1 93.46%)`；外部 `component-ledger` 3/3 `PASS`（`diffEnvDirect 0.9966–1.0140`, `diffMultiBounce 0.9920–1.0308`, 闭合 `>=0.99999`）；7/7 零缺陷全绿（开关灯 `T_95%=2f`、薄墙 `0.000%`、1 px 细柱 `0.016%`、0 全清）；16b 动态 `PASS`（`m0..m4 0.086..0.076, rec0 0.0597, rec30 0.0543`）；`gi-lab` 145° 甩镜与 24 帧慢推肉眼零云团 | 如实记录：`vbao-crevices` 0 cm 接触微缝与 5 cm 百叶背光；动态含 1-seed 256-spp 16b Cycles 自噪与非 M3 `SkyEquirectBake` 地平线（M5）；待用户实机目视确认 | **2060S 待用户确认** | M3 待用户确认 | `.local/diagnostics/compare-20261217-093119/`、`ledger-20261217-091621/`、`.local/validation/a3-dynamic-t1-gi-ao-dynamic-m3-final-v3.json` |
| **M4 混合镜面反射与全粗糙度连续性（`pg-range-reflections` 静/动 Cycles + 白炉 + MTF50 + 甩镜）** | T3 `1.000 ± 3%`（0 增益）；MTF50 `>= 85%`；闭合 `<= 0.1%`；静/动 Cycles `JOD >= 9.50 / FLIP <= 0.05`；`0.67×` 零退化；清漆底瓣稳态同量级 | 官方 T3 13 球白炉 **`13/13 PASS`**（`0.99951 / maxErr 0.049% / gain 0`）；封闭腔体金属/清漆金属 `0.9806–1.0007`；屏外 `r=0.02` **MTF50 `100.93% PASS`**；`overflow-hall` `1920×1080` 零溢出零马赛克 `0 NaN/Inf/Firefly`；4/4 分项闭合 `0.999985–1.000089 <= 0.1%`（`specInd 1.069–1.122`）；静态 4-seed `T1_JUDGE`：`roughness-ramp 8.269 / 0.0904 (lum 0.984)`、`offscreen-hitlight 8.072 / 0.1252 (lum 0.960)`、`clearcoat 7.841 / 0.1150 (lum 0.946)`、`overflow-hall 6.843 / 0.2493 (worstRoi -0.041)`；60 FPS `preTaa` 动态：`hall-sweep 0.67× videoJod 5.391 / FLIP 0.2390` 优于 `1.0× 5.178 / 0.2400`（零 `0.33×` 退化），`dynamic-cross` 经 `mid_bounce` 修复后 **`videoJod 5.673 / FLIP 0.2730`**（`f000→f007` 零黑块零拖影）；`1.0×/0.67×` 24 帧慢推锐度保持 `0.9434/0.9487`，清漆 `secondary_base` RMS `0.00052–0.00794` | 如实记录：静态与 `hall-sweep` 绝对 JOD/FLIP 未过 9.50/0.05，主因 `T1_JUDGE` 太阳→镜面→漫反射焦散自噪（`splitHalfRelMad` 达 `56.4%`，焦散属 M5）；待用户实机目视确认 | **2060S 待用户确认** | M4 待用户确认 | `.local/diagnostics/compare-20261217-220813/`、`ledger-20261217-183233/`、`.local/validation/m4-rework-v2/m4-stress-probes.json`、`a3-dynamic-t1-reflections-dynamic-cross-20261217T222745.json` |
| **M5 大气、云雾、表面天气与折射焦散（`pg-range-weather-glass` 4-seed Cycles + 体积真值 + G1–G7 + D1–D3）** | 静态 4-seed `JOD >= 9.50 / FLIP <= 0.05 / <0.1 >= 90%`；T0/VDB/G1 `<= 1.0–1.5%`；G3 密室 `0` 漏雾；G4 屋檐 `0` 渗透；G5 闪电 `0` 残影；D1–D3 60 FPS 动态无跳变/滞后/渗透 | GTX 1650 Ti 冻结代码实测：G1–G7 + T0 自检 **`7/7 PASS`**（G1 `0.804%`、G2 `0.539%`、G3 密室漏雾 `0.000`、G4 屋檐 `0.015% / 0.094%`、G5 闪电 `ghostDeltaF3=0.00011 / exposureRetention=1.000`、G6 `core8=8` 零报错、G7 零 `queue.submit` / `LightShaftsPass` 已删 / 零 W4 魔法常数）；OpenVDB 体积对账 **`0.561% PASS`**；`surface-weather-w7 PASSED`；3 条 60 FPS 动态演进 D1–D3 **`3/3 PASS`**（24h 晴/云 IBL 滞后 `1.83% / 2.25%`、晴→雷暴→闪电→大雪过渡、`gi=0` 走廊密室漏雾 `0.000001`）；静态 4-seed（4096 spp）：Z1 `8.838 / 0.0687 (<0.1 82.05%)`、Z2 `9.220 / 0.0644 (<0.1 90.71% PASS, flipP95 0.1354 PASS)`；动态序列 1（`weather-24h-storm-cycle` 512×4 `preTaa`）**`16/17 PASS`**（`staticSampleJodMean 9.542 / FLIP 0.0319 / <0.1 97.71% / edgeJitterRms 0.00781`，真运动惩罚 **`0.000 JOD`**） | 如实记录：Z1 上 Cycles 4096-vs-GT 纯自噪上限已仅 `9.279 < 9.5` 且 `Z1_BiconvexLens` 存在 Cycles MNEE `0.655 W` vs 物理 Snell `0.478 W` 断崖（纯玻璃项仅 `FLIP 0.0084`）；Z2 玻璃换真值即 `9.566 PASS`（局部块为 6 跳部分 Fresnel）；动态序列 1 `videoJod 9.275` 为 CVVDP 静态多帧积分基线（`Δ=0.000`）；`glass-fog-corridor-sweep` 512×4 动态 Cycles 留待 2060S 补测 | **1650Ti 待用户确认** | M5 待用户确认 | `.local/validation/m5-physical-gates-20261220T093732.json`、`m5-dynamic-gates-20261220T093347.json`、`volume-vdb-parity-20261219T142819.json`、`.local/diagnostics/compare-20261220-044725/`、`a3-dynamic-t1-weather-24h-storm-cycle-20261220T082319.json` |
| **M1–M4 综合动态靶场（`pg-range-m1-m4-showcase` 4 机位 4-seed Cycles）** | 复杂多系统联调（18 局光 + 2K VT + OpenPBR 1.1 + SW-OMM + GI/VBAO + 纹理 HitLight）绝对标尺与跨模块排雷 | Round 1（5 项根因修复后）4-seed Cycles：`atrium-overview 8.003 / FLIP 0.2199 (worstRoi 0.622)`、`alcove-gi-mirror 8.046 / 0.1815`、`openpbr-kinetic-closeup 7.476 / 0.2655 (worstRoi 0.638)`、`gallery-corridor 7.689 / 0.2228 (worstRoi 0.554)`，全机位领先 Blender EEVEE Next `+0.9–1.1 JOD`；Round 2 三项修复（SW-OMM 次级镂空、绒毛次级反照率、À-Trous L3 `stride=4`）已过 L0/Naga/35 点名单测 | 如实记录：18 局光+镜面场景下 4096 SPP Cycles 自噪 `splitHalfRelMad` 达 `5–8%` 且含 M5 镜面→地面焦散；Round 2 复测、60 FPS 动态 Cycles 与 `pg-range-reflections` 回归留待 M7 | **阶段入账（待 M7 复验）** | M1–M4 / M7 | `.local/diagnostics/compare-20261218-042610/`、`ledger-20261218-035024/` |
| **M6 统一时域超分重建、光学视差与 R5 独立透明（`pg-range-temporal-tsr` + L1 `T0` + `T-SR2` + 抽样 Cycles）** | L1 4 倍率 `T0` 全绿；`G-SR1`（Option 1 校准：`1.0× >= 9.40`、`0.67× >= 9.10`、`Δ <= 0.30`、省时 `>= 30%`、线性清晰度 `>= 0.90/0.85`、`excessLog2Rms <= 0.02`、`R5 RGB L1 <= 1.5%`）；`T-SR2` 误差优于 FSR3 且 `<= 0.75×`；Cycles `selfNoise >= 9.70` | 2026-12-21 RTX 2060 SUPER 冻结实测：**L1 `T0`** `1.0×/0.67×/0.58×/0.50×` 100% `PASS`（含双门控 RCAS）；**L2 `T2`（`v7`）**：`1.0× videoJod 9.450 (FLIP 0.0472, <0.1 89.81%, 线性清晰度 0.9356, R5 L1 0.47%)`、`0.67× videoJod 9.158 (Δ 0.292, FLIP 0.0588, 线性清晰度 0.8692, excessLog2Rms -0.0037, R5 L1 0.63%, fallback=0)`，4× 放大拼图逐帧目视零波纹/零振铃/零鬼影；**`G-SR1` 联合门禁 `PASS`**；**`T-SR2`** `nativeErr 0.06607 < fsr3Err 0.06962`（`dRms 0.00241 vs 0.07495` 领先 31×，`pRms 0.06779 < 0.06837`）；抽样 60 FPS `dynamic-t1` Cycles（`128 spp × 2 seeds`）：`cyclesSelfNoiseJod 9.828 / 9.926 PASS`，`f000 T2 8.901 / Live 0.67× 8.848 (Δ 0.053)` | 如实记录：极端压力靶场 Z1 1.5 px 悬空细线与 Z3 倒像水晶球 vs 16-SPP `T2` 以 `INFO` 入账（绝对去遮挡与视差已由 L1 `T0` & `T-SR2` 锁死）；`pg-lighting-parity` 旧全栈场景留待 M7 总装复验 | **2060S PASS（1650Ti 待补测）** | M6 已闭环 | `.local/validation/m6-p3-l1-final.json`、`m6-p3-gsr1.json`、`m6-p3-tsr2-final.json`、`m6-p3-video-v7-067x/crops/crops_4x_*.png`、`m6-p3-cycles-anchor/` |
| **60 FPS 动态视频 & `G-SR1`（旧全栈 `pg-lighting-parity` 基线）** | `videoJod >= 9.5`；`ΔvideoJod <= 0.15` | `live/Cycles = 6.994 (1.0×) / 6.828 (0.67×)`；**`G-SR1 +0.684`**（M6 前旧基线，待 M7 全栈总装重跑） | 全栈复测待 M7 | **FAIL（待 M7 重跑）** | M0, M4, M7 | `.local/validation/card-i-tsr-b-gsr1.json` |
| **Cycles Judge 参考自噪声** | `t1-judge-floor.py` 严格半门禁 `FLIP <= 0.025, JOD >= 9.75` | M0 校准完成：`render.py` 净化为纯原生 `Principled BSDF`；`pg-m0-calibration`（含 `HDR>100` 信标与焦散）无降噪 1-seed `FLIP 0.0636 / JOD 8.85`、4-seed `FLIP 0.0513 / JOD 9.03` | 强焦散场景无降噪须 `>=16-seed`（或能量守恒核验 OIDN） | **标尺就绪** | M0 已闭环 | `.local/validation/m0-judge-floor-4seed.json` |
| **M0 60 FPS 并发动态基线** | `combined-camera-box-light` `videoJod >= 9.5 / FLIP <= 0.05` | 管线 7/7 检查 `PASS`（`G-6` 同域 + 1 帧偏移误差分离）；引擎基线 **`videoJod 8.093 / FLIP 0.1911`** | 引擎动态画质差 `-1.4 JOD` | **标尺 PASS / 画质 FAIL** | M3, M4, M6 | `.local/validation/m0-dynamic-t1-combined.json` |

### 4.2 双卡性能与 Roofline 现状（P1–P4）

| 指标 | 硬目标 | RTX 2060 SUPER（8 GB）实测 | GTX 1650 Ti（4 GB）实测 | 状态 | 归属模块 |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **`pg-lighting-parity @ 1.0×`** | 逐 Pass 达模块 Roofline 目标 | M0 `K-CAL0` 校准后实测 **`17.82 ms`** union（`η = 12.8%`，`raysPerProbe=32`、`activeCacheCells=3072`、`unmodeled=0`，GI Probes `2.86 ms` + MegaLights `3.55 ms` + Refl `2.35 ms`） | **缺测**（停留在 12-13 Card C `25.11 ms`；10+ 卡无实测） | **FAIL / MISSING** | M2–M4, M7 |
| **`pg-lighting-parity @ 0.67× TSR`** | 较 `1.0×` 省 `>= 30%` 且 `G-SR1 PASS` | `10.44–10.84 ms`（`η 11.6–11.8%`，`G-SR1` FAIL） | **缺测** | **FAIL / MISSING** | M4, M6, M7 |
| **M3 漫反射 GI + 32-bit VBAO Roofline（`pg-range-gi-ao @ 1.0×`）** | `VBAO <= 0.25 ms (<= 4 MiB)`、`GI/world <= 0.45 / 0.80 ms`、`ScreenProbes+HalfRes <= 1.60 ms`、ABBA / P2 / P4 `PASS` | `GI/world cache update` 稳态 **`0.351–0.362 ms`** / Bay-5 突发 `0.783 ms`（较 `3.24 ms` 降 **4.1–9.1×**）；`VBAO half-res` **`0.252–0.255 ms` (`3.955 MiB`)**；`GI/screen probes fused` `1.665–1.727 ms` + `Half-Res Resolve 0.453–0.487 ms`（较 `3.1–3.7 ms` 降 `1.5–1.7×`，SHaRC 世界引导 + 8×8 oct + CWBVH-8 如实入账）；ABBA 整帧 **`-0.464 ms (-5.26%; ScreenProbes -16.4%, World -30.3%) PASS`**；P2 300 帧长尾 **`1.294–1.306× / 1.349–1.377× PASS`**；P4 `zero-tax (ao,gi)` **`0 Pass / 0 B PASS`** | **缺测**（待 1650Ti 宿主补测；全管线 LDS `<= 16 KiB` 双卡兼容） | **2060S 待用户确认** | M3 待用户确认 |
| **M4 混合镜面反射 Roofline（`pg-range-reflections @ 1.0× & 0.67×`）** | `<= 1.80 ms`（2060S）/ `<= 3.60 ms`（1650Ti）、VRAM `<= 32 / 24 MiB`、LDS `<= 16 KiB`、ABBA / P2 / P4 `PASS` | `1.0×` 6 子 Pass 总计（返工优化 `-15.2%..-22.8%`）：`roughness-ramp 5.147 ms`、`offscreen-hitlight 8.150 ms`、`clearcoat 10.181 ms`、`overflow-hall 13.201 ms`（16 块 `36,864` 射线 + 紧致 `MirrorBounce` + `leanOpaque` CWBVH-8，`TraceCwbvh8(C0) 0.184 ms / 5.0 ns/ray`、`HitLight(C0) 0.322–1.073`、`ShadeWorld(C0) 0.170`、`HitLightOverflow(C1..15) 2.906–9.778`、`Denoise 0.420–1.181`、`SpatialPolish 0.439–0.980 ms`）；`0.67×`：`roughness-ramp 3.930 ms`、`offscreen-hitlight 6.728 ms`、`clearcoat 8.804 ms`、`overflow-hall 11.660 ms`；VRAM **`31.997 MiB @1080p`**（`-56.7%`）/ `~18.5 MiB @0.67×`、LDS `<= 3.6 KiB`；ABBA **`-35.64 ms (-69.58%)` / `-5.977 ms (-21.74%) PASS`**；P2 300 帧长尾 4/4 **`PASS`**；P4 `zero-tax (sssr)` **`0 Pass / 0 B PASS`**；5/5 `revert.m4-*` liveness `PASS` | **缺测**（待 1650Ti 宿主补测；4 GB `low-rate` 契约 VRAM `~20.2 MiB <= 24 MiB` 与 LDS `<= 3.6 KiB` 已通过单测守卫） | **2060S 待用户确认** | M4 待用户确认 |
| **M5 大气、云雾、天气与玻璃焦散 Roofline（`pg-range-weather-glass @ 1.0×`）** | `P2` 300 帧长尾 `PASS`、`P4 zero-tax` 5/5 `0 Pass / 0 B`、5× `revert.m5-*` liveness `PASS`、`core8=8` 兼容 | **缺测**（待 2060S 宿主补测跨机 Roofline 与 `glass-fog-corridor-sweep` 512×4 动态 Cycles） | **2026-12-20 1650Ti 冻结实测**（`100%` 建模覆盖、`0` 未建模）：P2 300 帧长尾 **4/4 `PASS`**（`1.067–1.351× / 1.073–1.372×`）；P4 `zero-tax`（`fog/clouds/precipitation/weather/glass`）**5/5 严格 `0 Pass / 0 B`**；5/5 `revert.m5-*` liveness **`PASS`**（SNR `3.20–3193.6×`）；分 Pass：`Cloud/initial 0.317 ms (η 81.7%)`、`Cloud/resolve 0.203 ms (η 53.3%)`、`EnvResolve 0.329–0.627 ms (η 48.2–92.0%)`、`SharedShadowVolume 0.231 ms`、`Caustics/Resolve 0.340–0.649 ms (η 59.9–114.4%)`、`PhotonSplat 1.135–1.870 ms`、`SolidGlassRefract 8.782–11.339 ms`（7 玻璃 45% 极端覆盖率已获用户豁免 `<= 1.20 ms`）、`FogView/inject & scatter 9.468–18.166 ms`（24 节点 SDF+SHaRC 耦合如实记账为 1650Ti Roofline 债） | **1650Ti 待用户确认（2060S 待补测）** | M5 待用户确认 |
| **M6 统一时域重建（1:1 TAA / Native TSR v2）+ R5 独立透明 Roofline（`pg-range-temporal-tsr @ 1.0× & 0.67×`）** | `0.67× <= 0.70 ms`、`1:1 <= 0.86 ms`（Option A）、`R5 <= 0.25 ms`、整帧省时 `>= 30.0%`、`T-SR2 <= 0.75×`、P2 / P4 / ABBA / liveness `PASS` | 2026-12-21 冻结实测（`deadResources = 0`, `maxVgprs = 80 / 0 spill`）：`1.0×` 整帧 `21.629 ms`（**`taa1xMs = 0.8504 ms`**，双门控 RCAS 融合）；`0.67×` 整帧 `13.431 ms`（**`tsr067Ms = 0.6820 ms`** / 峰值 `0.7604 ms`，**`r5Ms = 0.1733 ms`**，净省 **`37.90%`**）；4 腿串行 ABBA **`-8.00 ms (-38.21%)`, 95% CI `[-8.55, -7.46] ms` PASS**；**`T-SR2 = 0.7393×`**（`0.9175` vs `1.2411 ms`）；P2 300 帧运动长尾 **`12.68 / 15.92 (1.256×) / 17.15 ms (1.352×) PASS`**；P4 `zero-tax`（`ao/sssr/gi/bloom` + 玻璃/R5/1:1 复活）严格 **`0 Pass / 0 B PASS`**；7/7 `revert.*` liveness **`PASS`**（SNR `2.84–4711.2×`） | **待跨机补测**（WebGPU Core `<=8/16/4`、TSR 历史 `<= 24 MiB` 与 4 GiB `HybridReflections` 缩放预算已由 L0 契约单测守卫） | **2060S PASS（1650Ti 待补测）** | M6 已闭环 |
| **M1–M4 综合动态靶场 Roofline（`pg-range-m1-m4-showcase @ 1.0× & 0.67×`）** | 复杂多系统全开 Roofline、ABBA、P2 长尾与 `zero-tax` | 2060S 性能优化轮（混合 20,480 射线宏块 + 单 Uber GI 路由 + `exactConstant` + 寄存器 TLAS）：`1.0×` `atrium-overview` **`72.14 → 48.82 ms (-32.3%)`**（P2 300f `PASS` `39.21 / 59.59 / 59.72 ms`）、`alcove-gi-mirror 22.47 ms`（P2 `PASS`）；`0.67×` `atrium-overview` **`57.22 → 38.45 ms (-32.8%)`**、`alcove-gi-mirror 17.03 ms`；4 腿 ABBA（`revert.m4-hybrid-macro-chunk`）**`-29.41 ms (-34.78%) PASS`**；P4 `zero-tax` **`0 Pass / 0 B PASS`**；`liveness-check --expect-zero PASS`（画质修复后性能复测留待 M7） | **缺测**（留待 M7 双卡收官） | **2060S 阶段入账** | M1–M4 / M7 |
| **P2 300 帧连续运动长尾** | `P99/P50 <= 1.50`、`Max/P50 <= 2.00` | `P50 18.83 / P99 20.52 / Max 20.89 ms`（`1.09× / 1.11×`，`storm=0`） | 停留在 Card D（`1.121× / 1.129×`） | **尾比 PASS / 基线高** | M2, M3, M7 |
| **M1 `NativeSurface` Roofline（`pg-range-surface-vt @ 1.0×`）** | `<= 1.2 ms`、`η >= 35%`；P2 尾比达标 | `openpbr` **`0.5617 ms` (`η=44.0%`)** / `vt-uber` **`0.5305 ms` (`η=46.8%`)**；P2 `1.32–1.33× / 1.39–1.98×`（M2 局部光 `1.276 ms` 留待 M2） | **缺测**（待 1650Ti 宿主补测） | **2060S PASS** | M1 已闭环 |
| **M2 直接光与阴影 Roofline（`pg-range-direct-shadows @ 1.0×`）** | `Sun+VSM η>=30%`、`MegaLightsV2 η>=25%`、ABBA、P2/P4 `PASS` | `Sun+VSM` **`1.231 ms` (`η=32.1%`, `CWBVH-8 0.236 ms / 72.7%`)**；`MegaLightsV2` **`1.947 ms` (`η=34.2%`, `stress-64`) / `2.138 ms` (`η=31.2%`, `area-lights`)**（ABBA 净胜 **`-17.537 ms / -77.83%`**）；`local-vsm-seam 1.958 ms`；P2 长尾 **`1.29–1.30× / 1.33–1.35×` `PASS`**；`zero-tax` 4/4 `0 Pass / 0 B` | **2026-12-17 M2f 实测**：`sun-contact 10.39 ms (η 39.7%, CWBVH 2.04 ms)`、`white-sun-slanted 10.01 ms (η 40.6%)`、`local-vsm-seam 13.30 ms (η 26.1%)`、`white-local-soft 13.00 ms (η 26.3%, 消除 VGPR 溢出 -57%)`、`area-lights 16.08 ms (η 28.8%, ABBA -0.079 ms)`、`stress-64 14.89 ms (η 30.9%)`；P2 300 帧长尾 **`1.121–1.299× / 1.126–1.338×` `PASS`**；P4 `zero-tax` 4/4 **`0 Pass / 0 B` `PASS`** | **双卡闭环（如实记账）** | M2 / M2f 已闭环 |
| **M1 MicroNTC 24 页 GPU 转码** | `<= 0.15 ms`（2060S）/ `<= 0.25 ms`（1650Ti） | **`0.1356 ms`**（`useF16+subgroups`, `2 MiB`, `42.64 dB`, FLIP `0.0192`） | **缺测** | **2060S PASS** | M1 已闭环 |
| **P3 Bistro Fresh-Profile 冷 PSO** | 编译窗 **`<= 4.0 s`**（2060S） | **`1.359 s`**（4 pipelines, `failed=0`, `errors=0`, 较 `20.15 s` 提速 **14.8×**） | **缺测** | **2060S PASS** | M1 已闭环 |
| **P4 关闭态 `zero-tax` & 全栈 VRAM** | 全项 `0 Pass / 0 B`；1650Ti `<= 3.5 GiB` | `zero-tax` 4/4（`ao/sssr/gi/bloom`）严格 **`0 Pass / 0 B`**（修复 GI retire 43 MiB 阻塞）；全栈 VRAM 待 M7 复测 | Card D 后无全栈 VRAM 实测与 10 min 浸泡 | **zero-tax PASS** | M1 / M7 |

---

## 5. 分领域实测分账索引

以下主题页保留各子系统的历次实机实测原始记录、ABBA 证据与「实机否决台账」（不要重复已证伪的负优化）；推进新修复一律以 [MASTER.md](../MASTER.md) 与 [模块设计书](../modules/README.md) 为准。

| 主题分账 | 账本页面 | 记录内容 |
| :--- | :--- | :--- |
| **主渲染链与综合实景** | [main-chain.md](main-chain.md) | Bistro / Sponza / Warehouse / Dungeon 基线、历史 Card G/H2/M7 实测与否决台账 |
| **全局光照、AO 与混合反射** | [gi.md](gi.md) | SDF / Compact Indirect / SHaRC / VBAO / CWBVH-8 实测与 Nsight 否决台账（含内联 VBAO、21 槽 LDS 负优化教训） |
| **材质 PSO 冷编译墙** | [pso.md](pso.md) | Bistro 50 材质冷启动编译归因（`r = 0.98`）与阶段性压降数据 |
| **植被与高密生态** | [vegetation.md](vegetation.md) | 八面体 BC7 Impostor、风动林静动分离 VSM 与 `N=3 SW-OMM` 单元实测 |
| **View Geometry 与流送长尾** | [view-geometry.md](view-geometry.md) | 百万实例遍历与 Card D 运动长尾实测 |
| **物理大气、体积云雾与气象** | [clouds.md](clouds.md) | Hillaire 大气、WickedEngine 云、3 级 BSM、Froxel 雾、3D 降水与闪电 0 鬼影真 GPU 时间戳 |

> 早期已彻底退役方案的原始实测保留在 `docs/history/` 及 Git `6c526446`，仅作溯源参照，不作现役达标依据。
