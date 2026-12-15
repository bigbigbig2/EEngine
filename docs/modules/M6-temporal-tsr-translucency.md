---
id: modules/m6-temporal-tsr-translucency
state: current
verifies:
  files:
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/gsr1-gate.mjs
---

# M6 · 统一时域重建（1:1 TAA / Native TSR v2）与独立透明

> **前置依赖**：M0–M5 `DONE`（必须待 M4 解决 `0.67×` 反射四分之一分辨率闪烁后再评判 `G-SR1` 真实超分质量）。

## 1. 唯一职责与边界

- **管什么**：① 彻底统一 1:1 `NATIVE_TAA_WGSL` 与 3-Pass `Native TSR v2` 为同一套核心物理算法（消除 6 处行为分叉）；② 落地真正的 *Frozen History* Lanczos 子像素样本质量 `M_t / 16` 与逐像素动态 MIP 偏置；③ 为 `R5` Post-TSR Separate Translucency 补齐真实运动矢量重投影与运动抗闪烁；④ 修复 RCAS 超分噪点放大，清零 `T-SR0` 全部 33 项遗留偏差（含 6 项真负能量偏置与斜边 MTF50 跌破 0.80），并一次打穿 `G-SR1` 硬门禁与 `T-SR2` 业界基线对照。
- **不管什么**：不负责不透明光照/GI/反射算法本体（M2–M4）或实心玻璃折射（M5）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 统一 1:1 TAA 与 Native TSR v2（零分叉架构）

- **消灭 6 处分叉**：将 1:1 原生路径并入统一的 3-Pass 核心逻辑（`Prepare + BlockShadingChange + Accumulate`，`scale == 1.0` 时经 WGSL `override` 零成本跳过超分升采样步骤），使 1:1 与 `0.67× / 0.50×` 共享同一套：
  1. `thin_feature_confidence` 细线/电线防闪烁锁；
  2. 4 帧 `lumaHistory` 时域振荡抑制；
  3. `BlockShadingChange` 块级光照变化检测（防动灯/开关灯拖影）；
  4. Pass 2→3 `sceneLumaStatsBuffer` ISO-100 自适应高亮膝盖（解决 6 项 `-4.07%` 负能量偏置）；
  5. `sky_sun_reactive` 太阳/云隙高能响应；
  6. 统一的无偏锁逃逸（lock-escape）与软方差裁剪（废除老版硬运动截断与硬 `clip_ycocg_to_box`）。

### 2.2 真正的 *Frozen History* 与逐像素 MIP 偏置

- **替换 3 帧假坡道**：废除 `NativeTaaRuntime.ts:1839-1842, 1997` 固定 `+1/3` 计数器，按 Lanczos 重建核真实累加每个输出像素的子像素样本质量 $M_t \in [0, 16]$ 存入 `convergenceHistory`（静止收敛后自动进入稳态冻结防反复重采样模糊，去遮挡或像素失配时精确清零并按新样本快速重建）。
- **逐像素动态 MIP 偏置**：纹理采样 MIP 偏置根据逐像素收敛样本质量 $M_t$ 与当前 `renderScale` 自适应调度（替代当前全局帧计数偏置），确保静止细节锐利如 1:1 原生、刚去遮挡区域零高频摩尔纹与过锐闪烁。
- **可控 RCAS 锐化**：重构 RCAS 仅在局部信噪比与收敛质量 $M_t$ 达标处施加能量守恒锐化，严禁放大半分辨噪点或高频边缘振铃。

### 2.3 `R5` Post-TSR Separate Translucency 真运动矢量重投影

- 修复 `native_transparency.ts:163-227` 与 `NativeTransparency.ts:897-916`：为独立透明层输出透明表面运动矢量（相机运动 + 透明动态刚体运动），重投影读取上一帧透明历史并做邻域方差约束；彻底废除“相机只要微动（`maxDiff > 9e-4`）就把 `alphaBlend` 拉到 `1.0` 关掉时域”的粗暴回退，同时消除静相机下移动透明物体的拖影。

### 2.4 模块 Roofline 目标

| Pass / 范围 | RTX 2060 SUPER（1080p 输出） | GTX 1650 Ti（1080p 输出） |
| :--- | :--- | :--- |
| **统一 3-Pass Native TSR v2（`0.67× → 1.0×`）** | `<= 0.70 ms`（聚合 `η >= 40%`） | `<= 1.40 ms`（`η >= 35%`） |
| **统一 1:1 Native TAA（`1.0× → 1.0×`）** | `<= 0.45 ms`（`η >= 42%`） | `<= 0.90 ms`（`η >= 38%`） |
| **`R5` Separate Translucency（含运动重投影）** | 活跃 `<= 0.25 ms`、无透明物体严格 **`0 Pass / 0 B`** | 活跃 `<= 0.50 ms` |
| **`0.67× TSR` 相对 `1.0×` 整帧 GPU 净省率** | **`>= 30%`**（且满足 `G-SR1 ΔvideoJod <= 0.15`） | **`>= 30%`** |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-temporal-tsr/`（自动化用例 `validation/labs/proving-ground/pg-range-temporal-tsr/`）。
- **场景覆盖矩阵**：
  1. **静态超分与细微结构**：斜边 MTF50 测试卡（5°/15°/30° 高对比斜边）、1 px 细栅栏/电线/百叶窗、高对比细小文字与高频砖纹墙（检验真 Frozen History 锐度与零摩尔纹）、HDR `0.01..100` 能量守恒色块阵（检验 0 负能量偏置）。
  2. **60 FPS 连续动态压力**：① 低速亚像素平移（0.25 px/帧）与中高速横向/轨道运镜（检验斜边运动 MTF50 `>= 0.80` 与零闪烁）；② 前景物体高速横穿高频背景（去遮挡零鬼影）；③ 移动半透明玻璃板 + 移动相机透过半透明窗看运动物体（专测 `R5` 透明运动重投影零重影零闪烁）；④ 动灯闪烁与云隙扫过（检验 `BlockShadingChange` 零滞后拖影）。
  3. **极端边角**：瞬切机位（`cut` 0 帧清空无上一镜残影）、关闭时域/无透明物体严格 `0 Pass / 0 B`、极低渲染比例 `0.50×` 退化边界验证。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **`G-SR1` 超分画质与收益双门禁** | `0.67× Native TSR` vs `1.0× Native`：**`ΔvideoJod <= 0.15`**（当前 `+0.684` FAIL），且整帧 GPU 净省 **`>= 30%`** |
| **Cycles 60 FPS 动态视频真值（全链同域）** | 靶场 36 帧动态序列（移动相机 + 运动刚体 + 移动透明）对原生 60 FPS Cycles：**`1.0×` 与 `0.67×` 均 `videoJod >= 9.50`**、逐帧 FLIP 均值 & 中位数 `<= 0.05` |
| **`T-SR0` 全量矩阵清零 & `T-SR2` 基线** | `T-SR0` 原 33 项偏差全清零：能量偏置 **`<= ±0.5%`**（清零 `-4.07%`）、运动斜边 **MTF50 `>= 0.80`**、拖影/鬼影不劣于 FSR3 对照；在 RTX 2060 SUPER 上补齐与 `T-SR2`（DLSS/XeSS/FSR3 业界参照）的同场景量化对照表 |
| **`R5` 独立透明运动零退化** | 运动相机 + 移动透明物体序列 `alphaBlend` 不塌回 `1.0`，透明区帧间闪烁与鬼影误差 `<= 1.5%` |
| **Roofline & 双卡实测** | 达 §2.4 Roofline 目标（2060S + 1650Ti 双卡实测 + ABBA）；单开关 A/B 消费探针全绿；`zero-tax PASS` |
| **Agent 视觉自审** | 1:1 裁剪检视动态斜边、细栅栏、高速物体尾迹、运动半透明玻璃帧序列与 FLIP 热图 |

## 5. 当前源码真实差距与待修根因清单

1. **1:1 `NATIVE_TAA_WGSL` 与 3-Pass `TSR` 存在 6 处分叉**：1:1 TAA 缺少 `thin_feature_confidence`、4 帧 `lumaHistory`、`BlockShadingChange`、Pass 2→3 `sceneLumaStatsBuffer` 自适应膝盖与 `sky_sun_reactive`，保留老运动截断与硬 `clip_ycocg_to_box`。
2. **`convergenceHistory` 非真 *Frozen History***：`NativeTaaRuntime.ts:1839-1842, 1997` 仅做 3 帧 `+1/3` 坡道累加，非 Lanczos 子像素样本质量 `M_t / 16`；MIP 偏置按全局帧计数而非逐像素 `M_t`。
3. **`R5` 独立透明零运动重投影**：`native_transparency.ts:163-227` 同像素读历史，`NativeTransparency.ts:897-916` 相机微动（`maxDiff > 9e-4`）即把 `alphaBlend` 拉到 `1.0` 关掉时域累积，静相机动透明拖影。
4. **`G-SR1` FAIL (`+0.684 > 0.15`)**：`0.67×` 半分辨反射闪烁 + RCAS 放大噪点。
5. **`T-SR0` 33 项真偏差未清零**：实含 6 项 Native TSR 真负能量偏置（最差 `-4.07%`）、1 项运动斜边 MTF50 `0.7944 < 0.80`、16 项拖影弱于 FSR3、10 项峰值/相位偏高；且 `T-SR2` 业界参照未补齐。
