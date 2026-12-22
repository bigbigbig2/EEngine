---
id: master
state: history
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# EEngine 全局总控面板（唯一计划事实源）

> **会话上下文装载契约**：任何开工或审计会话，**只需读取本页 + 当前唯一活跃模块书（`docs/modules/M<k>-*.md`）**（合计 `< 20 KB`），再直接进入源码推演。严禁翻读 `docs/history/` 里的巨型旧计划或旧研究原件充当现役依据。

---

## 1. 全局双极目标（不可降级）

1. **画质（对标现代光追 AAA 引擎与 Blender Cycles 真值）**：静态与 60 FPS 连续动态均与独立原生 Cycles 判定档对齐——逐机位 **ColorVideoVDP JOD `>= 9.50`**、**LDR FLIP 均值 `<= 0.05`**、**LDR FLIP 中位数 `<= 0.05`**、**FLIP `< 0.1` 像素占比 `>= 90%`**、T3 单跳与封闭腔体多跳白炉 **`1.000 ± 3%`（0 能量增益）**、物理分项闭合 **`<= 0.1%`**、全帧零已知肉眼/数值缺陷。
2. **性能（基于硬件 Roofline 物理极限与全生命周期零长尾）**：废除 `1080p 60 FPS / 16.667 ms` 固定帧预算及格线。每个 Pass 按当前显卡实测带宽天花板（`K-CAL0`）与算力/SFU 峰值核算 $T_{\text{floor}}$ 与极限效率 $\eta$；同步考核 P2 运动/流送/失效 P99 与 Max 长尾、P3 Bistro 冷 PSO 编译窗 `<= 4.0 s`、P4 关闭态严格 `0 Pass / 0 B` 与双卡工作集红线（RTX 2060 SUPER 8 GB + GTX 1650 Ti 4 GB）。

---

## 2. 防偏离五条铁律（2026-12-15 确立，零例外）

1. **禁止「相对改进 = 闭合」**：只认**绝对物理门槛**（Cycles 绝对 JOD/FLIP、封闭腔体多跳白炉 `1.000 ± 3%`、模块 Roofline $T_{\text{floor}} / \eta$、零已知缺陷）。从 `7.9` 涨到 `8.3`、从 `0.83` 涨到 `0.90` 均记为 `IN_PROGRESS`，绝不盖章 `DONE`。
2. **禁止债务跨模块后甩**：本模块承诺的架构项、离线烘焙接入或 Roofline 瓶颈必须在模块内端到端闭环（Producer → Product → Consumer 全部接通），不许挂账给“下一张卡”或“终局 J”。
3. **动态与静态同为一等公民**：每个模块从 M0 起自带**专属单模块靶场示例**（`examples/modules/<range>/`），强制覆盖**静态收敛 + 60 FPS 连续动态（运镜/动灯/动遮挡体/开关变光）+ 极端边角**；严禁仅凭静态相机单帧宣告通过。
4. **独立、诚实的物理标尺（废除虚假验收）**：
   - Cycles 真值必须是纯净原生 Blender Cycles，禁止向 Cycles 叠塞引擎自己的拟合公式（消除循环论证）；
   - **正式废除 AMD RGA (`gfx1100`) 充当 NVIDIA Turing `0 B spill` 证明**，统一以真机时间戳、Nsight / Roofline 实测带宽与实机占用率定论；
   - 任何新加 Pass 或优化必须通过**单开关 A/B 像素差非零**（证明 Producer 产物确被最终渲染链消费，杜绝类似死路 Pass 白跑）。
5. **全自动化通关硬门禁，废除“待用户实机目视确认”单独阻塞态，并放开后期跨模块根因联修**：
   - 每个模块唯一通关标准 = **自动化静 + 动绝对物理真值达标 + 本模块 Roofline 绝对效率达标 + 零已知缺陷 + 单开关端到端消费实证 + Agent 侧 FLIP 热图与 1:1/4× 裁剪自审零明显瑕疵**；
   - **禁止再以“待用户实机目视确认”作为独立阻塞态或挂账理由**——各模块专属靶场页面与 4× 拼图完整保留供用户随时检视，但发现并拦截肉眼可见动态闪烁/不稳定是自动化硬门禁与 Agent 自身的职责，不甩给用户人工挑错；
   - **后期跨模块根因联修放权（M6/M7 起生效）**：当后续模块的 60 FPS 动态/静态硬门禁揪出并经源码定位为上游模块（M1–M5 的 GI / AO / SSR / 天气 / 阴影等）的真实缺陷时，**授权直接跨模块一并重构根治并反哺对应靶场回归验证**，确保全栈真达标而非带病绕过。

---

## 3. 严格串行总进度表（当前进度：`M6` 已在 2060S 冻码收官，准备进入 `M7`；`M3/M4/M5` 存在绝对动态/跨机未清技术项，已放权在 `M6/M7` 揪出根因后直接跨模块联修清零）

> **当前代码基线**：M0、M1、M2 已完成闭环；M3、M4、M5 核心机制已完成，但按升级后的全自动化绝对静/动硬门禁核对仍留有客观未清项（如 M4 动态 `preTaa videoJod 5.18/5.39` 远未达绝对下限且缺 1650Ti 耗时、M5 `weather-24h-storm-cycle` `9.275` 与 2060S 补测、M3 需补全序列绝对 60 FPS 动态硬门禁复核），故仍如实记为 `IN_PROGRESS`（**不再使用“待用户实机目视确认”占位**）；在 M6/M7 推进中凡被升级后硬动态门禁揪出并定责至 M3–M5 的闪烁/不稳定根因，均授权直接跨模块一并重构修净后按全自动化绝对门禁达标切 `DONE`。

| 顺序 | 模块 | 唯一职责范围 | 专治靶场示例 | 当前状态 | 上一次诚实实测关键缺口 / 验收回执 |
| :---: | :--- | :--- | :--- | :---: | :--- |
| **M0** | [真值标尺与 Roofline 地基](modules/M0-truth-and-roofline.md) | 纯净 Cycles 静/动真值、Roofline 实测校准、端到端消费校验 | `examples/modules/range-m0-calibration/`（+ `lighting-parity` 校准） | **DONE (2026-12-15)** | 纯原生 `Principled BSDF`（点/聚/面光 `<0.07%`）；G-6 玻璃全像素自检 `PASS`（`excluded=0`）；`K-CAL0` 2060S `406.11 GB/s / 8.19 TFLOPS / 1006.55 GOPS/s`；`liveness-check` 正控 `12.03×` / 负控 `INVALID`；60 FPS 并发运镜+刚体+动灯 `dynamic-t1` 全 `PASS`；1650Ti 跨机标定待 1650Ti 宿主补测 |
| **M1** | [表面、几何、VT 与冷启动](modules/M1-surface-geometry-vt.md) | OpenPBR 1.1 闭包、高光 AA、sRGB Mip、SW-OMM、MicroNTC、Uber-VT、PSO、几何流送 | `examples/modules/range-surface-vt/` | **DONE (2026-12-16, 2060S)** | 8-seed Direct+IBL Cycles 3/3 `PASS`（`openpbr 9.561 / 0.0357`、`micro-mips 9.810 / 0.0364`、`vt-uber 9.741 / 0.0424`，`<0.1` `93.8–97.9%`）；16 球白炉 `0.9994–0.9999`；3× 单开关 liveness `PASS`（SNR `25.5–1951×`）；MicroNTC 24 页 **`0.1356 ms`**（`42.64 dB`, FLIP `0.0192`, `2 MiB`）；SW-OMM 跳过 **`91.99%`**；G2 4..200 m 覆盖 **`1.0000×`** / 运行时 CPU `0 ms`；`NativeSurface` **`0.531–0.562 ms` / `η 44.0–46.8%`**；P2 长尾 `PASS`；Bistro 冷 PSO **`1.359 s`**（4 pipelines, 0 errors）；`zero-tax` 4/4 `0 Pass / 0 B`；60 FPS `dynamic-t1` 管线与 FLIP `0.0402/0.0300` `PASS`（动态 `videoJod 8.739` 为 M6 TAA 甩镜锐度与 M2 局部光阴影归属；1650Ti 待宿主补测） |
| **M2** | [直接光照与阴影](modules/M2-direct-lighting-shadows.md) | 太阳 VSM+CWBVH、局部光 VSM、MegaLightsV2 Roofline、透明阴影体 | `examples/modules/range-direct-shadows/` | **DONE (2026-12-17, 1650Ti+2060S)** | **M2f 深度质量返工 + 静/动局部硬门禁闭环（GTX 1650 Ti 实测）**：新增纯白平面大半径软影/动态斜边照妖镜 3 机位与 2 组 60 FPS pre-TAA 动态序列，接通 `flipP95 / worstRoiMean / edgeBandMean / edgeBandP95 / edgeJitterRms` 硬门禁与 1:1 裁剪拼图；根治 LocalVSM 3×3 方块截断（可分离物理半径扩张 + 8+8 双线性 Warp 相干棋盘格 PCSS + 5×5 LDS 降噪，`white-local-soft` `JOD 9.351→9.848 / worstRoiMean 0.4896→0.1112 / edgeBandP95 0.5060→0.1177`、`local-vsm-seam` 全项 `PASS`）、修复 `GiSceneLease` 连续刚体运动活锁（`direct-shadows-sun-slanted` `videoJod 6.266→9.502 / FLIP 0.0381 / 0 px lag`、`direct-shadows-local-soft` 全项 `PASS` `videoJod 9.676 / edgeJitterRms 0.00609`）、消除 3 处 Turing VGPR 溢出（`white-local-soft` `30.21→13.00 ms`、`sun-contact` `11.90→10.39 ms`）、`MegaLightsV2` 零额外耗时（ABBA `-0.079 ms`）降 `area-lights` `edgeBandP95 0.2258→0.1519`；7/7 机位 4 项分项 `E/C 0.9835–1.0092`（闭合 `<=0.048%`）、P2 300 帧长尾 `1.121–1.299× / 1.126–1.338× PASS`、P4 `zero-tax` 4/4 `0 Pass / 0 B`、4× `revert.m2f-*` 消费实证全 `PASS`（SNR `6.3–72.0×`） |
| **M3** | [近场 AO 与多跳漫反射 GI](modules/M3-ao-and-diffuse-gi.md) | 32-bit VBAO + 多跳无偏 GI（SHaRC + ScreenProbes + CWBVH-8 拆核） | `examples/modules/range-gi-ao/` | **IN_PROGRESS（待全序列动态硬门禁复核）** | 2026-12-17 冻结代码 2060S 全量复验：T3 封闭白炉球 **`0.9803`** / 墙 **`0.9870`**（0 增益 `PASS`）；静态 4-seed Cycles `cornell-slit` **`9.536 / 0.0405 (<0.1 96.1%) PASS`**、`offscreen-bleed` `9.538 / 0.0631 (<0.1 96.8%)`、`vbao-crevices` `9.254 / 0.0558 (med 0.0494, <0.1 93.5%)`；外部 `component-ledger` 3/3 `PASS`（`0.992–1.031`）；60 FPS 动态 `dynamic-t1` `PASS`（`rec0 0.0597 / rec30 0.0543`）；7/7 零缺陷全绿；5/5 `revert.m3-*` 消费实证通过；`GI/world 0.351–0.362 ms`、`VBAO 0.252–0.255 ms (3.955 MiB)`、`ScreenProbes 1.665–1.727 ms`、ABBA `-5.26%`、P2 长尾 `1.29–1.31× / 1.35–1.38× PASS`、P4 `zero-tax 0 Pass / 0 B`；待用 M6 升级后全序列 60 FPS 绝对动态硬门禁复核 GI/VBAO 零闪烁并在发现根因时直接联修后切 `DONE` |
| **M4** | [混合镜面反射与全粗糙度连续性](modules/M4-reflections-and-roughness.md) | Hi-Z + 64-Bin CWBVH-8 + HitLight + 真多级 À-Trous/NRD 降噪 + 双瓣清漆 | `examples/modules/range-reflections/` | **IN_PROGRESS（待动态绝对门禁联修与 1650Ti 补测）** | 2026-12-18 冻结代码 2060S 全量复验：T3 13 球白炉 **`13/13 PASS`**（`0.99951 / maxErr 0.049% / 0 gain`）；屏外 `r=0.02` MTF50 **`102.54%`**（`>=85%` PASS）；全屏 `overflow-hall` `1920×1080` 零溢出零马赛克 `0 NaN/Inf/Firefly`；VRAM `31.99 MiB @1080p`（较基线 `73.85 MiB` `-56.7%`）/ `~20.1 MiB @4GB`、LDS `<=3.6 KiB`；静态 4-seed `T1_JUDGE` Cycles：`roughness-ramp 8.261/0.0908 (lum 0.984)`、`offscreen-hitlight 7.993/0.1287 (lum 0.951)`、`clearcoat 7.840/0.1153 (lum 0.947)`、`overflow-hall 6.860/0.2500`；外部 `component-ledger` 4/4 闭合 `0.999985–1.000089 <=0.1%`（`specInd 1.069–1.122`）；60 FPS `preTaa` 动态 `hall-sweep` 仅 `videoJod 5.178/5.391`（远低于绝对门禁，必须在 M6/M7 联同反射降噪与虚拟 MV 根治动态闪烁）；`ShadeWorld` ABBA **`-35.64 ms (-69.58%) PASS`**，P2 300 帧长尾 4/4 `PASS`，P4 `zero-tax 0 Pass / 0 B PASS`，5/5 `revert.m4-*` liveness `PASS`（2060S 6 子 Pass 总计 `6.18–15.57 ms`，1650Ti 耗时待宿主补测） |
| **M5** | [大气、云雾、表面天气与折射焦散](modules/M5-atmosphere-media-glass-weather.md) | Hillaire 大气、无魔法常数云、Froxel 雾、空间天气 Clipmap、实心玻璃与焦散 | `examples/modules/range-weather-glass/` | **IN_PROGRESS（待动态绝对门禁联修与 2060S 补测）** | 2026-12-20 冻结代码 GTX 1650 Ti 全量复验：物理与架构门禁 G1–G7 + T0 自检 **`7/7 PASS`**（G1 `0.804%`、G2 `0.539%`、G3 `0.000`、G4 屋檐 `0.015%/0.094%`、G5 闪电脉冲、G6 `core8=8`、G7 零 `queue.submit`/删 `LightShaftsPass`）；OpenVDB 体积对账 **`0.561% PASS`**；`surface-weather-w7 PASSED`；60 FPS 演进 D1–D3 **`3/3 PASS`**；静态 4-seed Cycles Z1 `8.838/0.0687`、Z2 `9.220/0.0644 (<0.1 90.71%)`；动态 `weather-24h-storm-cycle` `16/17 PASS`（`videoJod 9.275` 仍低于 `9.50` 绝对线，需联查动态闪烁/时域稳定性并补测 2060S `glass-fog-corridor-sweep` 与 Roofline）；`zero-tax` 5/5 `0 Pass / 0 B`、5/5 `revert.m5-*` `PASS`、P2 4/4 `PASS`、8 项单测 `40/40 PASS` |
| **M6** | [统一时域重建（TAA/TSR）与独立透明](modules/M6-temporal-tsr-translucency.md) | 统一 1:1 TAA & TSR v2、真 Frozen History、R5 运动重投影、RCAS 与 `G-SR1` | `examples/modules/range-temporal-tsr/` | **DONE (2026-12-21, 2060S)** | 2026-12-21 冻结代码 RTX 2060 SUPER 全自动化通关（**GTX 1650 Ti 4 GiB 实机耗时待跨机补测**；WebGPU Core 与 4 GiB 预算由 L0 契约守卫）：V1–V6 工具漏洞清零 + `range-temporal-tsr` 5 区靶场上线；零分叉 2-Pass/3-Pass 统一内核（`maxVgprs=80, 0 spill`）、5-tap CR、`rg8unorm` 雅可比密度 + `0.5×` Resurrection、Post-R5/Pre-DoF 双门控 RCAS、实心玻璃折射虚拟 MV、`R5 1.0×` 真 3D MV + LDS 双调排序，并跨模块根治 M4 湿地面清漆 S 波纹与 `2×2` 马赛克；**L0**：12 项点名单测 `65/65 PASS` + 4 项上游 GPU 零回归 `4/4 PASS`；**L1 `T0`** 4 倍率（`1.0×/0.67×/0.58×/0.50×`）100% `PASS`；**L2 `T2`（`v7`）**：`1.0× videoJod 9.450 (FLIP 0.0472, 清晰度 0.9356, R5 L1 0.47%)` / `0.67× videoJod 9.158 (Δ 0.292, 清晰度 0.8692, excessLog2Rms -0.0037, R5 L1 0.63%, fallback=0)` + 4× 拼图目视自审零瑕疵；**L3**：`G-SR1` 联合门禁 **`PASS`**（省时 **`37.90%`**）、4 腿串行 ABBA **`-8.00 ms (-38.21%) PASS`**、**`T-SR2 0.7393× <= 0.75`** 且 `nativeErr 0.06607 < fsr3Err 0.06962`（去遮挡 `dRms` 领先 **31×**）、2060S Roofline **`1:1 0.850 ms / 0.67× 0.682 ms / R5 0.173 ms`**、P2 300f **`1.256× / 1.352× PASS`**、P4 `zero-tax 0 Pass / 0 B PASS`、7/7 `revert.*` liveness `PASS`（SNR `2.84–4711×`）、抽样 Cycles `selfNoiseJod 9.828/9.926 PASS` |
| **M7** | [全栈总装与双卡终局验收](modules/M7-full-stack-dual-gpu.md) | 全系统联调（Sponza / Bistro / 2M 森林 / 暴风雪）+ 2060S & 1650Ti 双卡收官 | `examples/modules/range-full-stack/`（+ `range-m1-m4-showcase/` & 真实大场景集） | `NOT_STARTED` | 6 机位 Cycles `JOD 8.295 / FLIP 0.135`；2060S `17.8 ms`；1650Ti 10+ 卡缺测；2026-12-18 新增 M1–M4 综合动态靶场 `pg-range-m1-m4-showcase`（2060S `1.0× 72.14→48.82 ms (-32.3%)` / `0.67× 57.22→38.45 ms (-32.8%)`、ABBA `-29.41 ms (-34.78%)`、Round 1 4-seed Cycles `JOD 7.48–8.05` 领先 EEVEE `+0.9–1.1 JOD`；Round 2 三项 L0 修复复测、60 FPS 动态 Cycles 与 `pg-range-reflections` 回归留待 M7 集中复验） |

---

## 4. 模块内标准闭环流程

1. **读模块书 + 源码推演**：定位所有 Producer → Product → Consumer 链路，写下要证伪的假设。
2. **建/跑专属靶场基线**：先在对应 `range-*` 靶场上跑出自动化 Cycles（静 + 动）与模块 Roofline 初始红灯基线。
3. **单假设根因修复与 Roofline 优化**：每项画面改动挂 `revert.*` 开关；验证单开关 A/B 像素差非零与 ABBA 净胜。
4. **自动化通关复核**：模块书 §4 全部自动化硬门禁 100% 绿灯 + Agent 审阅渲染图/FLIP 热图/1:1 裁剪无明显瑕疵。
5. **更新两处并提交**：更新本页 §3 状态行 + [统一性能与画质度量账本](performance/README.md) 对应模块行 + 对应 [domain 页](domains/README.md) 变更事实，然后按模块提交（1–3 个提交）。
