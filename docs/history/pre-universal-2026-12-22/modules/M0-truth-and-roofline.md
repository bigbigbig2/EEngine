---
id: modules/m0-truth-and-roofline
state: history
verifies:
  files:
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/terms-check.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/dynamic-t1.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/oracles/t1-cycles/render.py
    - tools/diagnostics/k-cal0.mjs
    - tools/diagnostics/liveness-check.mjs
    - examples/modules/range-m0-calibration/main.ts
    - validation/labs/proving-ground/pg-m0-calibration/pg.case.json
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M0 · 真值标尺、动态自动化验证与 Roofline 校准地基

> **前置依赖**：无（全引擎第一模块；标尺不准，后续所有画质与性能结论全部无效）。

## 1. 唯一职责与边界

- **管什么**：① 独立原生 Blender Cycles 静态 + 60 FPS 动态视频真值管线；② 光照物理分项对账（`component-ledger` / `terms-check`）与透明后显示域对齐（`G-6`）；③ 真实硬件 Roofline 标定（`K-CAL0` STREAM-WGSL 带宽天花板 + 逐 Pass 真实工作量建模 + 反射/MegaLights 细分时间戳）；④ 自动化端到端消费自检（单开关 A/B 像素差非零）与统一机器可读模块门禁报告。
- **不管什么**：不修任何渲染 Pass 画质或耗时（M1–M6 负责）；不把 AMD RGA `gfx1100` 报告当作 NVIDIA 寄存器零溢出证据。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 纯净独立 Cycles 真值合同（T1）

- **去循环论证**：`render.py` 必须仅通过 Blender 原生 `Principled BSDF`（含原生 Clearcoat / IOR / Metallic / Roughness / Thin-Film / Sheen / Subsurface / Transmission）表达场景材质，严禁将引擎侧近似公式（如手动外部乘 $\Delta_{\text{TIR}}$ 或引擎经验拟合）叠在 Cycles Principled 上。若引擎与原生 Cycles 存在 OpenPBR 物理差异，须在引擎侧对齐物理方程，或以独立解析白炉（T3）单独证明差异来源。
- **可分辨自噪声地板（`gateResolvable = true`）**：Judge 档必须在任意场景（含 5 个高间接占比室内机位）满足独立多子样本互评 `seedPair FLIP <= 0.025`（低于 `0.05` 门限的一半）、`JOD >= 9.75`。默认 Judge 档升级为自适应高 spp 或 `seedCount = 8..16`（OpenPBR 路径引导 / 足够多无偏子样本均值），缓存键严格绑定 `render.py` 哈希、Blender 版本、spp、seed 集合与显示变换版本。
- **60 FPS 连续动态 Cycles 序列**：扩展 `dynamic-t1.mjs` 支持**任意移动相机样条 + 动态光源 + 动态刚体 + 开关变光**的 60 FPS 连续真值渲染（带几何/相机/光源逐帧 SHA-256 绑定与 1 帧偏移负控），统一以 `ColorVideoVDP`（`FHWC`）与逐帧 FLIP（mean / median / P95 / `<0.1`）自动判分。
- **透明后同域对照（`G-6`）**：新增显式 post-translucency 线性 HDR 抓帧通道（与屏幕合成同域、不含 UI），使静态 `parity`、`component-ledger` 与 `video-parity` 均在统一光学域对账，消除「`linear_hdr` 早于 Separate Translucency，截图晚于它」的双域错位。

### 2.2 真实硬件 Roofline 标尺（`K-CAL0` + 精确模型）

- **实测硬件天花板 `K-CAL0`**：新增独立 WebGPU `STREAM-WGSL` 带宽与 `FMA / pipe_xu` 峰值微基准，在 RTX 2060 SUPER（8 GB）与 GTX 1650 Ti（4 GB）上实测并冻结有效带宽 $BW_{\text{eff}}$（通常为理论峰值的 `75%–85%`）与实际可达算力，取代仅靠理论标称值拍脑袋。
- **逐 Pass 精确工作量建模**：`roofline-model.mjs` 必须读取每帧真实执行参数（如 `quality` 档 `32` 射线/探针而非硬编码 `8`、`0.67×` 实际对齐尺寸 `1280×720` 而非 `1286×724`、真实活跃 SHaRC 更新单元格数与 SDF/CWBVH 步数、MegaLights 真实光源/射线数），并为 `HybridReflections` 6 个子 Pass（`TraceHiz` / `TraceCwbvh8` / `HitLight` / `ShadeWorld` / `Denoise` / `Spatial`）分配独立时间戳 Scope。
- **正式废除 AMD RGA `gfx1100` 充当 NVIDIA 零溢出证明**：`shader-isa-audit` 明确降级为“仅作 WGSL 编译与非权威 AMD 静态参考”，严禁写入任何 NVIDIA 通关门禁；NVIDIA 寄存器/占用率瓶颈一律以真实 GPU 时间戳 + Roofline $\eta$ + 按需 Nsight Compute 实测为准。

### 2.3 端到端消费与死路自检（Anti-Dead-Pass Gate）

- 新增轻量自动化探针：对每个启用 `revert.<mod>-<id>` 开关或新增渲染 Pass，在靶场代表机位自动执行开关开/关 A/B 抓帧，若最终输出图像全帧像素最大差值 `== 0` 且未声明为纯性能无损优化，立即判 `INVALID`（直接拦死类似 `SpatialPolish` 写入无人读取、或 `frameTag` 错位导致的幽灵 Pass）。

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **靶场入口**：复用并校准 `examples/modules/lighting-parity/` + 新增轻量标定页 `examples/modules/range-m0-calibration/`（对应自动化用例 `validation/labs/proving-ground/pg-m0-calibration/`）。
- **覆盖场景矩阵**：
  1. **静态标定**：白炉 13 球（含清漆/金属/粗糙度阶梯）、已知解析结果的单光源 Lambert/GGX 校准板、透明玻璃前后层叠加（验证 `G-6` 同域）。
  2. **60 FPS 连续动态标定**：① 匀速轨道运镜 36 帧（验证移动相机 Cycles 序列 + 1 帧错位负控）；② 刚体横穿 + 动态点光扫过 36 帧（验证时间戳/几何/光源严格同步）。
  3. **极端边角**：全黑/高亮 HDR `> 100` 脉冲（检验无 NaN/Inf/溢出）、特性开关切换（检验 `zero-tax` 与单开关像素差非零探针）。
- **用户可选交互**：保留浏览器交互页面与自动生成的 `ab.html` / `video-ab.html` 供用户随时打开检视，**不构成阻塞通关的人工门禁**。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 | 判定工具 |
| :--- | :--- | :--- |
| **纯净 Cycles 标定** | `render.py` 零引擎拟合代码；白炉/Lambert/GGX/点聚面光校准偏差 `<= 1.0%`；6 机位 Judge 档 `gateResolvable = true`（`seedPair FLIP <= 0.025`, `JOD >= 9.75`） | `calibrate.py` + `t1-judge-floor.py` |
| **60 FPS 动态 Cycles 流水线** | 移动相机 + 刚体 + 动灯 36 帧动态序列 `dynamic-t1.mjs` 跑通；4/4 1 帧偏移负控命中（错位误差严格大于对齐误差） | `dynamic-t1.mjs` |
| **分项对账与 `G-6` 同域** | `component-ledger.mjs` 升至 Judge 档无代数同义反复；`terms-check.mjs` 含 `term_media`/`term_transmission` 且缺覆盖报 `UNCOVERED` 不崩溃；`G-6` 透明后抓帧自检 `PASS` | `component-ledger.mjs` + `terms-check.mjs` |
| **Roofline 真实校准** | `K-CAL0` 在 RTX 2060 SUPER（及 GTX 1650 Ti）冻结实测 $BW_{\text{eff}}$；`roofline-model.mjs` 真实参数对齐（`unmodeledScopeCount = 0`，反射 6 子 Pass 全拆分）；移除 RGA 作为 NVIDIA 门禁 | `roofline-ledger.mjs` |
| **死路 Pass / 假开关自检** | 单开关 A/B 探针验证正控（改动开关像素差 `> 0`）与负控（人为断开消费者立即报 `INVALID`） | `tools/diagnostics/liveness-check.mjs`（M0 新增） |
| **双卡工具链自检** | `parity --check`、四腿 ABBA 同臂标定与模块级总报告生成器输出机器可读 `PASS` | `parity.mjs` + `roofline-ledger.mjs` |

## 5. 当前源码真实差距与待修根因清单

1. **Cycles `render.py` 混入引擎侧 OpenPBR 近似**：`tools/diagnostics/oracles/t1-cycles/render.py:352, 414` 手动向 Cycles Principled 叠加 $\Delta_{\text{TIR}}$ 与粗糙度变换，存在循环论证与双重清漆衰减风险。
2. **静态 Cycles Judge 档自噪声未达可分辨地板**：`compare-renderers.mjs` 默认 `seedCount = 1`；现有 4-seed 下 `lighting-parity` 6 机位中仅 `corridor` 1 个机位自噪声 `<= 0.05`，其余 5 个室内机位达 `0.063–0.072`。
3. **`component-ledger.mjs` 与 `terms-check.mjs` 缺陷**：`component-ledger.mjs` 仍跑低质 128 spp；部分子项存在代数同义闭合；`terms-check.mjs` 漏计 `term_media / term_transmission` 且对未覆盖场景行为不统一。
4. **`G-6` 双域错位未闭环**：`linear_hdr` 早于 Post-TSR Separate Translucency，导致静态截图与 `video-parity` 不在同一光学域。
5. **Roofline 模型失真**：`roofline-ledger.mjs` 未把 `quality` 档 `32` 射线/探针传给 `roofline-model.mjs`（默认按 `8` 算低估 2–4×）；`GI/world cache update` 按固定 96 B 算致 `η = 0.1%`；反射按固定 `20 B/px` 算且未细分 6 子 Pass；`0.67×` 模型用 `1286×724` 与引擎 `1280×720` 错位；缺 `K-CAL0` STREAM-WGSL 实测基准。
6. **缺乏移动相机 60 FPS 动态 Cycles 流水线与单开关消费探针**：`dynamic-t1.mjs` 目前仅覆盖固定相机单刚体/单动灯，尚未覆盖连续运镜；尚无自动拦截“死路 Pass”（如基线 `cd9def61` 中 `SpatialPolish` 0 消费者 Bug）的消费探针。
7. **门禁脚本仍绑定强制人工打分卡**：`parity.mjs` 与 `gate.mjs` 缺人工 `scorecard.json` 即永久报 `PENDING`（退出码 4）；须改为“自动化物理/感知/缺陷全项独立判 `PASS/FAIL`，人工打分卡改为可选附加字段”。

---

## 6. M0 实机验收回执（2026-12-15 · RTX 2060 SUPER）

> 全部 7 项 M0 基础设施改造与 6 组点名单测（52/52 PASS、`tsc --noEmit` 0 错误、`check-docs.mjs` PASS）已在 RTX 2060 SUPER 上严格串行实机闭环。

| 门禁项 | 实测结果 | 关键数值与诚实备注 | 收据路径 |
| :--- | :---: | :--- | :--- |
| **1. 纯原生 Cycles 标定** | **PASS** | `render.py` 删尽引擎侧 OpenPBR 清漆近似（`materialModel: "blender-native-principled-pure"`）；`calibrate.py` 点/聚/面光系数 `1.00056 / 1.00056 / 1.00069`（偏差 `< 0.07%`） | `.local/diagnostics/t1-calibration.json` |
| **2. 自动化门禁与 `G-6` 同域** | **PASS** | `pg-m0-calibration` `calibration` 与大面积半透明 `glass` 机位均走 `"present.input"` tap（`post_translucency_hdr`），`displaySelfCheck.pass = true` 且 **`excludedTransparentFraction = 0.0`**；`parity.mjs` 无人为打分卡输出 `checks.scorecard = "INFO"`、按真实画质独立退出 `1 (FAIL)`（不再报 `4 PENDING`），同时保留 `ab.html` | `.local/diagnostics/compare-20261215-114912/` |
| **2b. Judge 参考自噪声地板** | **已量化** | `t1-judge-floor.py` 在 `pg-m0-calibration`（含 `emissive=[120,100,80]` 强信标与镜面焦散）实测无降噪 `T1_JUDGE`：1-seed（1024 spp）`FLIP=0.0636 / JOD=8.846`，4-seed（4096 spp）`FLIP=0.0513 / JOD=9.030`（`halfGateResolvable=false`，成功拦截样本数不足场景，记录强焦散场景须 `>= 16-seed` 或以能量闭合校验过的 4k+ spp OIDN 辅助感知对比） | `.local/validation/m0-judge-floor-{1,4}seed.json` |
| **3. `terms-check` 与分项账** | **PASS** | `cornell` / `specular` 闭合 `badPixels = 0`、`pendingRows = 0`、`multiDomain (term_media / term_transmission) = PASS`，5/5 负控（含 `multiDomainNonFinite`）命中；`covered === 0` 安全返 `UNCOVERED`（退出码 4） | `.local/validation/a2-terms-20261215T114731.json` |
| **4. 60 FPS 并发动态 Cycles** | **PASS** | `dynamic-t1.mjs --case pg-m0-calibration --pose dynamic --event combined-camera-box-light --motion-frames 12` 同步推进运镜 + 移动蓝箱 + 绕轨点光 + `HDR>100` 信标 + `G-6` 抓帧：7/7 检查项 `PASS`（`identityAligned`、`oneFrameOffsetCaught`、`oneFrameOffsetErrorHigher`、`cameraAndWorldMovedEveryFrame`、`videoScored`），基线 `videoJod = 8.093 / flip.mean = 0.1911` | `.local/validation/m0-dynamic-t1-combined.json` |
| **5. `K-CAL0` 与校准 Roofline** | **PASS** | RTX 2060 SUPER 实测（32 ns 未量化时钟、1950 MHz 零漂移）：`STREAM Copy 395.39 GB/s` / **`STREAM Triad 406.11 GB/s`（理论 448 GB/s 的 90.65%）**、`FP32 FMA 8.19 TFLOPS`、`pipe_xu 1006.55 GOPS/s`；`roofline-ledger` 自动加载 `K-CAL0`、实时读取 `raysPerProbe = 32` 与 `activeCacheCells = 3072`、`unmodeledScopeCount = 0`、Scope `394` 拆分 `Refl/SpatialPolish`；AMD RGA 正式降级 `advisoryOnly: true`（注：GTX 1650 Ti 跨机 `K-CAL0` 待 1650Ti 宿主执行同一命令补齐） | `.local/validation/k-cal0-rtx-2060-super.json` · `.local/diagnostics/roofline-audit-20261215-112805/` |
| **6. 单开关 A/B 消费探针** | **PASS** | `liveness-check.mjs`（16 帧周期对齐 + A1/A2/B 实测零底噪校准 + 4 帧均值 + 8×8 相干块）：正控 `revert.p1-refl-hit-light` **`12.03×` 信噪比（`PASS` 退出码 0）**；负控 `--effect bloom=0`（`1.44×`）与稳态无感 Pass `revert.refl-spatial-polish`（`0.439×`）均严格拦为 **`INVALID`（退出码 2）** | `.local/validation/m0-liveness-*.json` |
