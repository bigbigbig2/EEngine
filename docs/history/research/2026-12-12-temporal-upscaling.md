---
id: research/2026-12-12-temporal-upscaling
state: history
verifies:
  files:
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/ViewContext.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
---

# 研究提案 · 时域超分（FSR3 / Native TSR）的设计合理性与选型方向

> **文档性质：研究提案（Research Proposal）。** 基于只读源码审计与外部调研，回答「现状离全局目标差在哪、可以朝哪些方向走」。
> **它不是**：现役事实（以源码与 `domains/` 为准）、设计（`design/`）、或实施计划（`workstreams/` 模块卡）。文中的方向、成本与优先级都是待证实的假设；进入实施前须按 [AGENTS.md](../../AGENTS.md)「先读代码定根因」重新做详细分析与设计，再转为设计文档或模块卡。
> **基线**：`HEAD = a774b091`（2026-12-12），工作区含 M4 在途未提交改动；`文件:行` 以该工作树为准，后续提交可能漂移。只执行了 `git log/status`、`rg` 与读文件，未运行 GPU / 浏览器 / Blender。
> **范围**：`renderScale < 1` 的时域超分（生产 Native TSR 与仓库内 FSR 3.1 移植）、抖动 / 运动向量 / MIP 偏置约定、透明层与锐化；外部方案 DLSS / FSR4 / XeSS / Arm NSS / UE5 TSR。
> **相关提案**：[诊断与 Roofline](2026-12-12-diagnostics-truth-and-roofline.md) · [天气与环境光传输](2026-12-12-weather-and-environment.md) · [目录](README.md)



## 目录

- [0. 摘要](#0-摘要)
- [1. 生产路径实际是什么](#1-生产路径实际是什么)
- [2. 已核对闭合的部分（不是根因）](#2-已核对闭合的部分不是根因)
- [3. 发现 · 0.67 下画质差的代码级根因 R1–R8](#3-发现--067-下画质差的代码级根因-r1r8)
- [4. 游戏引擎的通行做法](#4-游戏引擎的通行做法)
- [5. DLSS / FSR4 / XeSS 在本引擎的可用性](#5-dlss--fsr4--xess-在本引擎的可用性)
- [6. 提案 · 超分真值体系](#6-提案--超分真值体系t-sr0--t-sr1--t-sr2)
- [7. 提案 · 选型方向与取舍](#7-提案--选型方向与取舍)
- [8. 待决策](#8-待决策)
- [9. 开放问题](#9-开放问题进入详细设计前需补的证据)
- [附录 A：关键推导](#附录-a关键推导)
- [附录 B：外部来源](#附录-b外部来源)

---

## 0. 摘要

1. **生产路径用的不是 FSR3。** `renderScale < 1` 实际运行的是 `NativeTaaRuntime` 自研 2-Pass「Native TSR」；仓库里的 FSR 3.1（SDK 1.1.4）忠实移植 `Fsr3UpscalerRuntime` 只被测试引用，是生产死代码。
2. **几何约定基本正确**（抖动方向、运动向量符号、去抖动、透明层对齐都核对闭合），问题出在**重建算法的设计与调参**：运动中有效样本不足、砍掉了 FSR3 保护细线 / 高光的机制、运动时历史被裁进低分辨率混叠包围盒、TSR 兼任上游随机噪声降噪器、透明层不进累积。
3. **生产 TSR 从未对照过任何画质真值**，只有「着色器源码包含某行字符串」式断言；仓库已有的解析真值 oracle 测的是死代码 FSR3。
4. **DLSS / FSR4 / XeSS 都无法在浏览器 WebGPU 中运行**，但可在原生程序中离线运行，作为**行业参照真值**。
5. **长期方向之一**是参数预测型神经超分（Arm NSS 路线：网络预测每像素滤波核与累积系数，后处理仍是解析步骤），但 WebGPU 矩阵加速尚处实验阶段，需先做 Roofline 成本卡。
6. **本提案的判断**：在真值证明达标之前，1080p 输出默认 0.67 的风险较高（见第 7 节）。

---

## 1. 生产路径实际是什么

| 组件 | 状态 | 证据 |
|---|---|---|
| `Fsr3UpscalerRuntime`（FSR 3.1 移植，约 14 Pass：PrepareInputs / LumaPyramid / ShadingChangePyramid / ShadingChange / PrepareReactivity / LumaInstability / Foliage / Accumulate / RCAS） | **生产不用**；全仓无 `new Fsr3UpscalerRuntime`，仅 `final-pixel-temporal-pull-gpu.mjs`、`final-pixel-temporal-matrix-gpu.mjs`、`native-temporal-v2-gpu.mjs`、`fsr3-frame-lifetime.test.mjs` 引用 | `docs/porting/renderer.md:51` 写明「彻底替换 14-Pass `Fsr3UpscalerRuntime` 生产路径」 |
| `NativeTaaRuntime` Native TSR（Pass 1 内部分辨率：速度膨胀 + identity 去遮挡分类 → `dilated_velocity` / `tsr_meta`；Pass 2 输出分辨率：3×3 Lanczos2 上采样 + 5-tap Catmull-Rom 历史 + 椭球 / 凸包裁剪 + 防闪烁） | **实际生产路径**，`temporalPolicy === "upscale"` | `FrameProgramLowering.ts:2906-2935`；Pass 1 `NativeTaaRuntime.ts:~700-997`；Pass 2 `NativeTaaRuntime.ts:1000-1302` |
| 引入提交 | `ca120f23`「渲染管线波次1：…ContactAO与NativeTSR」 | `git log -S NATIVE_TSR_ACCUMULATE_WGSL` |
| 文档漂移 | `docs/domains/frame-runtime.md:31` 仍写「`scale < 1.0` 走 FSR3」 | — |
| 质量预设 | `RendererConfig.ts:67, 75, 182`：存在 `renderScale: 0.67` 与 `0.58` 预设 | — |

Native TSR 来源构成（`NativeTaaRuntime.ts:1000-1002` 注释）：FSR3 的抖动感知 3×3 Lanczos2 + 高斯整流盒 + 椭球方差裁剪；Filament 的 5-tap Catmull-Rom（含 1-tap 静止快路径）+ Karis YCoCg 裁剪 + Lottes 防闪烁；再叠加大量手调常数（`:1236-1295`）。

---

## 2. 已核对闭合的部分（不是根因）

| 项 | 代码 | 结论 |
|---|---|---|
| 抖动注入 | `ViewContext.ts:100-106`：`setViewportOffset(-2x/W, -2y/H)`，`P[8] += off.x, P[9] -= off.y` | 与 FSR「raster 像素偏移」约定一致 |
| 抖动序列 | `TemporalJitterController.ts:39-46` Halton(2,3) − 0.5；长度 `TemporalFabric.ts:69` 用 `fsr3JitterPhaseCount` | 正确；小差异：代码 `trunc(8·r²)`（0.67 → 17），FSR 文档为 `ceil(8·n²)`（→ 18） |
| 种子运动向量符号 | `native_packet_visibility.ts:623-626`：`m = uv - prev_uv`（当前 − 上一帧，UV，含抖动） | 与 TSR 的 `history_uv = uv - unjittered_motion`（`NativeTaaRuntime.ts:1137`）闭合 |
| 去抖动 | `jitter_delta_uv = (J_cur − J_prev)/W`（`NativeTaaRuntime.ts:1778-1779`），`unjittered = dilated − jitter_delta_uv`（`:896`） | 推导闭合：静止时 $m = J_{cur}-J_{prev}$，减去后为 0 |
| 输出像素到内部采样对齐 | `nearest_input = floor(source_position + jitter_offset)`（`:1127`），`base_offset ∈ (−0.5, 0.5]`（`:1156`） | 与 FSR `ffx_fsr3upscaler_upsample.h` 一致 |
| 透明层合成去抖动 | `native_transparency.ts:132`：`sep_uv = uv + jitter_px/internal` | 方向正确 |
| 速度膨胀（最近深度） | Pass 1 `:834-863` | 存在，且区分静态 / 动态实例 |

> 与[诊断提案](2026-12-12-diagnostics-truth-and-roofline.md)的关系：速度符号 / 抖动问题只在诊断 AOV 读回（F-3.1.a–f），生产 TSR 无此问题。

---

## 3. 发现 · 0.67 下画质差的代码级根因 R1–R8

### R1. 运动中历史累积上限过短 → 有效样本密度不足（主因）

- **代码**：`NativeTaaRuntime.ts:1273-1282`
  ```wgsl
  let vel_pan   = smoothstep(0.6, 10.0, motion_speed_px);
  let vel_decay = smoothstep(18.0, 64.0, motion_speed_px);
  let moving_cap = mix(mix(14.0, 4.5, vel_pan), 3.5, vel_decay);
  let max_accum  = mix(moving_cap, 64.0, static_lock);
  ```
  另有 `sample_contrib` 下限 0.20–0.48（`:1276`）、`moving_floor` 0.24–0.34（`:1283`）。
- **推导**：1080p 输出、0.67 内部分辨率 ≈ 1286×724。每帧每输出像素新样本数 $\rho = \frac{1286\times724}{1920\times1080} \approx 0.449$。有效样本密度 $\approx \rho \cdot N_{eff}$：

  | 状态 | $N_{eff}$ | 样本 / 输出像素 |
  |---|---:|---:|
  | 静止 | 64 | ≈ 29 |
  | 慢移（< 0.6 px/帧） | 14 | ≈ 6.3 |
  | 平移（≥ 10 px/帧） | 4.5 | **≈ 2.0** |
  | 急甩（≥ 64 px/帧） | 3.5 | ≈ 1.6 |

- **解释现象**：静止接近原生、一动就只剩约 2 个抖动样本 / 像素，接近「无抗锯齿的原生分辨率」——与「动起来锯齿、抖动」完全吻合。
- **改进方向**：运动中的历史有效性应由**重投影误差与去遮挡**决定，而不是由速度本身决定。FSR3 / UE TSR 在可靠重投影下运动时仍保持长累积。去掉以速度为自变量的累积上限，改为由 identity / 深度一致性 / 重投影残差推导的置信度；常数须给推导（AGENTS.md 第 2 条）。

### R2. 砍掉了 FSR3 保护细线与高光的机制

- FSR3 移植版具备（`Fsr3UpscalerRuntime.ts:594-653`）：LumaInstability（亮度不稳定历史）、ShadingChange（着色变化金字塔）、PrepareReactivity（自动反应性）、new locks（细特征锁，`Fsr3AccumulateShader.ts:224-231`，`lock_contribution` 允许历史逃逸裁剪 `:251-255`）。
- Native TSR 只保留 identity 去遮挡分类 + 以速度为条件的 `static_lock`（`NativeTaaRuntime.ts:1250-1254`：`1 − smoothstep(0.02, 0.25, motion_speed_px)`）——**相机一动锁即失效**。
- **影响**：电线、栏杆、法线贴图高光、镜面高光边缘在运动中爬行、闪烁。
- **代价记录**：文档仅记录「1080p@0.67× 1.16 ms、闪烁 0.50%」（`docs/porting/renderer.md:51`），没有任何真值证明砍掉这些机制不损画质。

### R3. 运动时历史被强制裁进 3×3 低分辨率混叠包围盒

- **代码**：`NativeTaaRuntime.ts:1263-1265`
  ```wgsl
  let moving_hull = clip_ycocg_to_box(box9_min, box9_max, upsampled_ycocg, clipped_history);
  clipped_history = mix(moving_hull, clipped_history, max(static_lock, foliage_bernoulli));
  ```
- `box9` 由 9 个内部分辨率抖动样本构成，覆盖约 4.5×4.5 输出像素，本身就含当前帧混叠。运动时 `static_lock → 0`，历史每帧被拉回该包围盒 → 超采样累积的细节被抹平，锯齿重新出现。
- FSR3 运动时只用方差椭球（`Fsr3AccumulateShader.ts:236-243`，`box_scale` 1–3），并允许 lock / instability 逃逸。

### R4. TSR 兼任上游随机噪声的降噪器

- 光滑表面 reactive 最高 0.45：`opaque_deferred_lighting.ts:4584-4590`；TSR 取 `alpha = max(alpha, effective_react * 0.45)`（`NativeTaaRuntime.ts:1285`）→ 光滑地面 α 长期 ≥ 约 0.2，等效累积 ≈ 5 帧。
- SSSR rate 2（`opaque_deferred_lighting.ts:3651` 注释），0.67 下 ≈ 640×360；GI 半分辨率 resolve、屏幕探针同理。
- 1.0x 下这些噪声靠 TAA 长时间累积平滑；0.67 下样本更稀、累积更短 → 沸腾 / 闪烁。行业上 DLSS 3.5 为此单独引入 Ray Reconstruction。
- **改进方向**：各随机估计器自带时域降噪并输出方差，reactive 改为由方差推导；或长期走「重建与降噪合一」的学习型方案。

### R5. 透明层不进时域累积，只做双线性放大

- `FrameProgramLowering.ts:2937-2992`：Separate Translucency 在内部分辨率、带抖动相机渲染后，经 `SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL`（`native_transparency.ts:128-138`）每帧**双线性**采样合成到 Post-TAA 输出。
- 无历史 → 边缘覆盖率随抖动逐帧变化（发抖）；1.5× 双线性（发糊）。
- **改进方向**：透明层进入 TSR 输入（配合 transparency / reactive mask），或单独做透明时域累积；M6 透明体积卡应一并考虑。

### R6. 超分时默认 RCAS 0.55

- `FrameProgramLowering.ts:3351-3358`：`rcasEnabled = allowPresentRcas && (isUpscaling || rcasAtNative)`，默认强度 0.55。
- 在样本不足的重建结果上锐化会放大 R1 / R3 的闪烁。强度应在 T-SR1 真值下按 MTF 与稳定性联合标定。

### R7. 生产 TSR 没有画质真值 oracle

- `engine/tests/unit/camera-whip-stability.test.mjs:85-94` 只断言着色器字符串（如 `"min(1.38"`）。
- `engine/tests/oracle/native-surface-production-gpu.mjs:1155-1172` 只验证策略切换与资源生命周期。
- 已有的解析真值 oracle `final-pixel-temporal-matrix-gpu.mjs`（细线 / 西门子星 / 正弦 / 8×8 积分，指标 hdr / display / peak / phase / energy / trail）测的是 `Fsr3UpscalerRuntime`（`:4-5, 209`）。
- 这违反 AGENTS.md「先验证测量工具」「禁止改参数看数字」。

### R8. MIP 偏置缺 −1

- `FrameProgramLowering.ts:351-354, 1536-1537`：`mipBias = log2(internal/output)`。
- FSR 官方：`log2(render/display) − 1.0`；NVIDIA DLSS 指南同样带 −1。
- 缺 −1 → 失去超采样带来的额外纹理细节。**必须在 R1–R3 修好、累积足够长之后再加**，否则只会加剧闪烁。

---

## 4. 游戏引擎的通行做法

- 主流 3A 均为「低分辨率渲染 + 时域重建」。FSR 的 Quality 档即每轴 1.5×（≈ 0.667），对应抖动序列长度 18；Balanced 1.7×、Performance 2.0×。
- 对清晰度、时域稳定性、锯齿的要求非常严格；判断标准通常是「接近或优于原生 + TAA」。
- 现代顶级方案已从手调规则转向学习型：Arm 明确指出手调规则难以泛化，鬼影、去遮挡、时域不稳在超分时更严重；FSR 4 相对 3.1 的改进集中在鬼影、去遮挡、粒子、细特征闪烁。
- 结论：FSR3 一类手调 TAAU 本身不是「极致」档；当前 Native TSR 比 FSR 3.1 还少了几道机制。

---

## 5. DLSS / FSR4 / XeSS 在本引擎的可用性

| 方案 | 运行条件 | 浏览器 WebGPU 生产可用 | 作为离线参照 |
|---|---|---|---|
| DLSS SR | RTX（Tensor Core）+ 原生 API；Bevy `dlss_wgpu` 仅原生 wgpu Vulkan 后端 | 否 | **可**：RTX 2060 SUPER + `dlss_wgpu`；GTX 1650 Ti 无 Tensor Core，不可 |
| FSR 4 | RX 9000 系列 + Windows + DX12，签名 DLL，源码有限 | 否 | 当前无对应硬件 |
| XeSS SR | SM 6.4（DP4a）原生运行时 | 否 | **可**：1650 Ti / 2060S 均支持 DP4a |
| FSR 3.1 | 开源 MIT | 是（已有 WGSL 移植） | 可直接作基线 |
| Arm NSS | Vulkan ML 扩展（可用 Emulation Layer）；模型为 Arm 自有许可，训练代码开源 | 否（需移植推理到 WGSL） | 可作架构参考与离线对照 |

---

## 6. 提案 · 超分真值体系（T-SR0 / T-SR1 / T-SR2）

超分要逼近的不是 Cycles，而是**引擎自己在输出分辨率下的超采样画面**（与 DLSS / NSS 的训练真值同一思路：NSS 用 540p 1 spp 输入对 1080p 16 spp 真值训练）。

| 层级 | 真值 | 做法 | 前置 |
|---|---|---|---|
| **T-SR0 解析** | 解析积分场景（细线、西门子星、正弦、阶跃运动） | 把 `final-pixel-temporal-matrix-gpu.mjs` 的被测对象从 `Fsr3UpscalerRuntime` 换成生产 Native TSR；增加 0.67 / 0.58 与平移 / 急甩 / 去遮挡用例；保留 FSR3 移植作为同场对照 | 无 |
| **T-SR1 引擎超采样** | 同帧同仿真时间，原生 1.0x（或 2x 后面积降采样），**关闭 TAA 混合与全部摊销**，累积 16–64 个抖动样本至分块收敛 | 复用 `video-parity.mjs` 双遍框架，但 Pass 2 每帧切历史；Pass 1 改真实帧节奏 | [诊断提案](2026-12-12-diagnostics-truth-and-roofline.md) M-04 / M-05（T2 污染）、F-3.2.d（Pass 1 节奏） |
| **T-SR2 行业参照** | 同一份逐帧输入（color / depth / MV / jitter / exposure，ECP 已可读回）喂给原生程序中的 FSR 3.1.5、XeSS（DP4a）、DLSS（2060S） | 四家结果 + 本引擎结果统一对 T-SR1 打分，形成排名 | 导出器：MV 需统一为「当前 − 上一帧、已去抖动」（见[诊断提案](2026-12-12-diagnostics-truth-and-roofline.md) F-3.1.e/f） |

**指标**（全部对 T-SR1，逐帧计算）：

- 视频 ColorVideoVDP JOD、逐帧 FLIP（门禁看最差帧 / P95，不看均值）；
- 时域稳定性：运动补偿后的帧间变化与参考自身帧间变化之差；
- 鬼影拖尾长度、去遮挡恢复到 ε 的帧数；
- 细线保持率（解析场景）、斜边法 MTF50、透明层边缘覆盖率稳定性。

**门禁思路（待定）**：阶段一「所有指标不劣于 FSR 3.1 移植」→ 终局「逼近 DLSS」；阈值只许收紧，规则同 `pg-lighting-parity`。

---

## 7. 提案 · 选型方向与取舍

1. **近期方向：先建测量，再处理根因**
   - 建 T-SR0、T-SR1，验证测量工具；
   - 用同一套真值对比「生产 Native TSR」与「已有 FSR 3.1 移植」；
   - R1–R6 各自需要推导与可回退开关（Capture-only `revert.*`）；若 FSR 3.1 移植在真值下更优，可选择恢复 locks / instability 机制，或将其融合进 2-Pass 结构（成本差约数 ms，需 ABBA 核算）。
2. **中期方向**：参考 UE5 TSR 公开文档的思路，研究更高的历史分辨率、细几何检测、学习型 reactive 预测。
3. **长期方向（极致）：自研参数预测网络（NSS 路线）**
   - 结构：四级 UNet，每像素输出 4×4 滤波核 + 累积 / 拒绝系数 + 跨帧隐藏状态；稀疏上采样、Catmull-Rom 历史、整流与累积仍是解析后处理；量化友好、带宽低。
   - 训练数据：直接由 T-SR1 生成，可针对自有内容训练；权重自训（不依赖 Arm 模型许可）。
   - **成本推算（未实测）**：NSS 540p→1080p 约 10 GOPs；按像素数线性外推，1286×724 输入约 18 GOPs / 帧。GTX 1650 Ti FP16 峰值约 6.14 TFLOPS，按 30–40% 效率约 7–10 ms；改用 WGSL `dot4I8Packed`（INT8）可能 4–5 ms；RTX 2060 SUPER 约 3–4 ms。
   - **前提**：WebGPU subgroups 已正式发布；subgroup matrix（矩阵加速）仍处 Tint 实验阶段。在 1650 Ti 上省下的渲染时间可能被推理吃掉大半——需先做 Roofline 成本核算，再判断是否值得投入。
4. **默认缩放策略**：T-SR1 / T-SR2 证明达标前，1080p 默认 0.67 风险较高。候选：1440p / 4K 输出用 0.67；1080p 用 0.77–0.83；或按帧耗时动态分辨率。
5. **归属**：若进入实施，按 AGENTS.md 应在现有工作线下以模块卡推进，不另开工作线。

---

## 8. 待决策

| # | 事项 | 选项 |
|---|---|---|
| Q-SR1 | 1080p 输出默认 renderScale | 0.67 / 0.77–0.83 / 动态分辨率 |
| Q-SR2 | 超分门禁阶段一基线 | 不劣于 FSR 3.1 移植 / 直接对 XeSS |
| Q-SR3 | 是否恢复 FSR3 的 locks / instability 机制（接受数 ms 成本） | 先由 T-SR0/T-SR1 数据决定 |
| Q-SR4 | 神经超分是否做可行性研究 | 先做成本核算 / 暂缓 |

---

## 9. 开放问题：进入详细设计前需补的证据

| # | 项 | 最小验证 |
|---|---|---|
| U-SR1 | Native TSR Pass 1 的 `reactive` 在生产默认（`inlineClassify`）下实际取值分布 | V1：读 `tsr_meta.z` 直方图 |
| U-SR2 | 0.67 下 SSSR / GI 半分辨率产品的实际分辨率 | L0：读 `SssrRuntime` / GI resolve 的尺寸计算 |
| U-SR3 | 成本推算中的推理效率（30–40%）在 WebGPU 上是否可达 | 小规模 WGSL 卷积微基准 |
| U-SR4 | `RendererConfig.ts` 中 0.67 / 0.58 预设当前是否被任何示例默认启用 | L0：`rg renderScale` 于 `examples/` |

---

## 附录 A：关键推导

| 项 | 公式 | 数值 |
|---|---|---|
| 每帧新样本 / 输出像素 | $\rho = (s W \cdot s H)/(W H) = s^2$ | $s = 0.67 \Rightarrow 0.449$ |
| 有效样本密度 | $\rho \cdot N_{eff}$ | 平移 ≈ 2.0；慢移 ≈ 6.3；静止 ≈ 29 |
| 抖动序列长度 | FSR：$\lceil 8 n^2 \rceil$，$n = 1/s$ | 0.67 → 18（代码 trunc 得 17） |
| MIP 偏置 | FSR / DLSS：$\log_2(s) - 1$ | 0.67 → −1.58（代码为 −0.58） |
| 光滑表面等效累积 | $\alpha \ge 0.45 \times 0.45 \approx 0.2 \Rightarrow N \approx 1/\alpha$ | ≈ 5 帧 |
| 神经超分算力 | $10\,\text{GOPs} \times (1286\cdot724)/(960\cdot540)$ | ≈ 18 GOPs / 帧 |

## 附录 B：外部来源

- FSR 3.1 Upscaler 文档（缩放档位、抖动序列长度、MIP 偏置公式）：https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/
- AMD FSR 4 发布（ML 改进点、RX 9000 + DX12 限制）：https://gpuopen.com/learn/amd-fsr4-gpuopen-release/
- Arm NSS 模型卡（许可、Vulkan ML 扩展、训练工具）：https://huggingface.co/Arm/neural-super-sampling
- How Arm NSS works（UNet、参数预测、训练数据、10 GOPs 成本）：https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/how-arm-neural-super-sampling-works
- Arm Model Training Gym：https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/introducing-the-model-gym-training-neural-graphics-models-on-arm
- Bevy `dlss_wgpu`（仅 Vulkan 原生）：https://github.com/bevyengine/dlss_wgpu
- DLSS MIP 偏置公式讨论：https://github.com/tangerineturtle1/NX2navi/pull/600
- Intel XeSS SDK（DP4a）：https://github.com/intel/xess
- UE5 TSR 文档：https://dev.epicgames.com/documentation/unreal-engine/temporal-super-resolution-in-unreal-engine
- WebGPU subgroups（Chrome 134）：https://developer.chrome.com/blog/new-in-webgpu-134
- Tint subgroup matrix 实验状态：https://issues.chromium.org/issues/490877749
- 社区 FSR 3.1 WGSL 移植示例：https://github.com/47PADO47/nfs-mw/pull/41
