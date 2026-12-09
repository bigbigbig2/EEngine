---
id: audits/baseline-2026-12/m08
state: history
---
# 08-M08：局部光、LocalVSM 与 ReSTIR DI / MegaLights 深度体检报告

> **层级**：L3（局部直接光与随机采样降噪） · **综合评级**：**`FAIL`**（`simready-warehouse` 局部光 Pass 耗时 `0.872 ms` + 降噪 `0.119 ms` + 作业生成 `0.089 ms` = **`1.080 ms` 居仓库第二大热点**；ReSTIR Mode A 彻底丢弃时域复用 + 2×2 粗分块白噪声广播 + 细货架 `nbr_cnt < 3` 时同时关闭滤波和萤火虫钳制，直接导致仓库**60 Hz 噪点沸腾（S5）**；3 个核心局部光内核高达 **`144–160 VGPR`** 导致 GTX 1650 Ti `cs_reg_stall = 9.39%`；`PointLight` 异常除以 `luminance(color)` 导致有色点光在 `gi-lab/alcove` 系统性偏亮 **`+17.1%`（理论 `+32.5%`）**）
> **数据来源**：
> - `gi-lab/alcove` 局部暖光点光源 Cycles 96 spp 1:1 对照（`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/stage2-gi-lab/alcove/`）
> - `simready-warehouse` 5 机位 `local_direct` AOV 与 GTX 1650 Ti 稳态 GPU Pass 计时 + Nsight 93 项硬件 PMU 计数器（Batch 1）
> - RGA `gfx1100` 49-shader ISA 报告 + `OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`restir_di.ts`、`LightDatabase.ts` 源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **点光 / LTC 面光辐射度物理一致性** | 有色点光/面光与 Cycles 能量误差 `< ±5%` | `gi-lab/alcove` 暖光球（`lum = 0.755`）实测 `direct_lighting` 能量比 **`1.171`（`+17.1%` 偏亮**，即便扣除了 Cycles 天空直光混杂依然严重过亮）；源码查明 `LightDatabase.ts:615-626` 错误地将颜色除以 `luminance(color)`，导致非白光源凭空增亮 **`+32.5%`** | **`FAIL`** |
| **时域稳定性与降噪（Warehouse 60 Hz 沸腾 S5）** | 静态与慢移下无肉眼可见 60 Hz 噪点沸腾，细结构边缘（货架钢梁）保留钳制 | **ReSTIR Mode A 零时域复用**（每帧销毁 reservoir）；Coarse 2×2 使用非相干 PCG 白噪声并直接广播 2×2 像素块；MegaLights 3×3 空间降噪在 1–2 px 细货架上因 `nbr_cnt < 3` **同时关掉空间滤波与萤火虫钳制** → 细货架与地面持续 60 Hz 沸腾 | **`FAIL`** |
| **硬件性能与占用率（Nsight + RGA ISA）** | 局部光主路径 `<= 0.60 ms`（12 盏无阴影高棚面光），`VGPR <= 96`, `SGPR <= 104`, `SCRATCH = 0 B` | Warehouse `local lights & VSM` **`0.872 ms`**（+ ReBLUR-lite `0.119 ms` + WorkGen `0.089 ms` = **`1.080 ms`**, 占全帧 GPU `15.6%`）；3 个核心内核 **`144–160 VGPR`**（`deferred_local_direct = 160 VGPR / 106 SGPR`, `restir_modeA_full = 144 VGPR`, `restir_modeB_spatial = 144 VGPR / 106 SGPR / 6656 B LDS`），与 Nsight 实测 Warehouse **`cs_reg_stall = 9.39%`（三景最高！）** 精确对应 | **`FAIL`** |
| **VRS 粗细着色分级合理性** | 仅高曲率/强镜面边缘进 1×1 Fine，大面积漫反射/地板合理降频 | 仓库环氧地板因 `clearcoat_factor = 0.78`，被 VRS 分类器 **100% 强制打入 1×1 Fine (`VGPR=144`)**，每像素硬算多达 `10–15` 次 LTC 四边形面光积分 | **`FAIL`** |

---

## 2. 实测数据总表

### 2.1 `gi-lab/alcove`（暖色点光源）Cycles 96 spp 对照与 3 实景 `local_direct` 实测

| 场景 / 机位 | `local_direct` 均值 (Luma) | `local_direct` 最大值 | Cycles Direct 能量比 / FLIP | 活跃模式与场景光源配置 |
| :--- | :---: | :---: | :---: | :--- |
| `gi-lab / alcove` (`direct-only`) | — | — | **`ratio = 1.171` (`+17.1%`), FLIP `0.3258`** | 室内暖色点光源（`color` 亮度 `0.755`，实测比 Cycles 偏亮） |
| `warehouse / interior-hero` | `0.0450` | `5.13` | — | **ReSTIR Mode A**（12 盏高棚 `RectAreaLight`，`localShadows = false`；2 盏 `74×60 m` 补光面折入 `AmbientFill`） |
| `warehouse / forklift-hero` | `0.0429` | `1.91` | — | ReSTIR Mode A |
| `warehouse / racks-aisle` | `0.0515` | `1.03` | — | ReSTIR Mode A（高棚灯正下方货架通道，高沸腾区） |
| `warehouse / workbench-closeup` | `0.0206` | `0.09` | — | ReSTIR Mode A |
| `warehouse / hall-overview` | `0.0204` | `0.12` | — | ReSTIR Mode A |
| `sponza`（全 3 机位） | 未启用局部光 | — | — | 纯太阳 + 天光场景 |
| `bistro`（白天默认档） | `0.0000` | `0.00` | — | 白天模式局部街灯未点亮 |

### 2.2 局部光全链路 GPU 耗时（Warehouse 稳态）与 RGA `gfx1100` ISA 寄存器崖壁

| Pass / Shader | GPU p50 (ms) | VGPR | SGPR | LDS (B) | Scratch (B) | 占用率瓶颈级别 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `Opaque deferred/local lights & VSM` (`restir_modeA_full`) | **`0.872`** (`p95 1.014`) | **`144`** | `98` | `0` | `0` | **`WARN`（2-wave 寄存器崖壁）** |
| `deferred_local_direct`（非 ReSTIR 常规局部光） | — | **`160`** | **`106`** | `0` | `0` | **`WARN`（极端 160 VGPR + 106 SGPR）** |
| `deferred_restir_modeB_spatial`（Mode B 空间复用） | — | **`144`** | **`106`** | **`6656`** | `0` | **`WARN`（VGPR+SGPR+LDS 三重挤压）** |
| `Opaque deferred/ReSTIR DI ReBLUR-lite denoise` | `0.119` | `<= 64` | `<= 80` | — | `0` | `PASS` |
| `LocalLightWorkGenerator/encode/compute-1` | `0.089` | `<= 64` | `<= 64` | — | `0` | `PASS` |
| **Nsight GTX 1650 Ti 实测对应指标（Warehouse）** | **`CS Active Warps = 32.9%`** | **`cs_reg_stall = 9.39%`** | **`SM = 34.6%`** | — | — | **三景最高寄存器停顿** |

---

## 3. 源码逐行根因剖析

### 根因 M08-R1（P0）：Warehouse 60 Hz 噪点沸腾（S5）的三重耦合根因
1. **Mode A 零时域复用**：`engine/src/passes/OpaqueDeferredLightingPass.ts:1768` 在 Mode A 路径下**每帧直接清空/销毁 reservoir 历史**，仅执行 1-spp 无偏残差 RIS（Resampled Importance Sampling），且每帧以 60 Hz 随机刷新种子。
2. **Coarse 2×2 块状白噪声广播**：在 2×2 粗着色像素上，采样器使用彼此无关的 PCG 白噪声随机选灯并把单次高方差结果直接广播到整块 2×2 像素，放大了肉眼感知的块状跳动。
3. **MegaLights 3×3 空间降噪在细货架上自毁防线**：`engine/src/shaders/opaque_deferred_lighting.ts:2610-2720` 的 3×3 空间降噪器遇到 1–2 px 宽的细长金属货架柱体时，法线/深度权重筛选出的有效邻域计数 `nbr_cnt < 3`——而代码在 **`lines 2684, 2703, 2712` 把萤火虫钳制（firefly clamping）也一并挂在 `nbr_cnt >= 3` 条件内**！于是越是容易闪爆的细货架高光边缘，反而**既失去空间平滑、又失去尖峰钳制**，造成刺眼的 60 Hz 沸腾闪烁！

### 根因 M08-R2（P0）：`144–160 VGPR` 寄存器悬崖 + VRS 将 100% 仓库环氧地板硬拖进 1×1 Fine
1. **为什么 3 个局部光内核全飙上 `144–160 VGPR`**：
   - `deferred_local_direct`（`VGPR = 160, SGPR = 106`）：在同一巨型函数作用域内同时保活 `StandardMaterial (25 VGPR) + SurfaceGeometry (12) + Occlusion (9) + LtcPixelContext (27)`，还内联了 **两次** `vsm_sample_local_shadow`（含 `mat4x4f` 16 VGPR + PCSS/PCF 状态）并挂载 `18` 个 SRD 绑定描述符！
   - `restir_modeA_full`（`VGPR = 144`）：在 Phase 1 候选灯评估到 Phase 2 最终着色之间跨阶段携带 `~48 VGPR` 活跃状态直接进入 LTC + GGX 评估。
   - `restir_modeB_spatial`（`VGPR = 144, SGPR = 106, LDS = 6656 B`）：同时把 `64 × 96 B` 的 `wg_lights` 塞进 LDS、绑 `23` 个资源、并在同一 Pass 内串联 GRIS + MRP + HiZ 接触阴影 + LocalVSM + Phase 2 按值传递的 `24-VGPR` 光源副本！
2. **为什么仓库环氧地板白烧 4× 算力**：
   - `engine/src/shaders/opaque_deferred_lighting.ts:655-683` 的 VRS 分类器一见 `clearcoat_factor` 非零就强制标记为 `1×1 Fine`；
   - 仓库大片环氧地板具有 `clearcoat_factor = 0.78`，导致**整片地板 + 所有金属货架/托盘 100% 落入 `1×1 Fine (VGPR=144)`**，逐像素硬算高达 `10–15` 次 LTC 四边形积分，推高该 Pass 至 `0.872 ms`！

### 根因 M08-R3（P1）：`LightDatabase.writeLightColor` 擅自除以 `luminance(color)` 破坏非白光源物理能量标定
- **源码位置**：`engine/src/lights/LightDatabase.ts:615-626`
- **精确公式**：写入光源 RGB 强度时执行了 `color / luminance(color) * intensity`（试图保持“感知亮度恒定”），而 Blender Cycles / glTF `KHR_lights_punctual` / UE5 均直接按物理线性系数 `color * intensity` 计算。
- 在 `gi-lab/alcove` 中，暖色点光原色亮度 `luminance(color) = 0.755`，经此除法被无故放大 `1 / 0.755 = 1.325×`（**`+32.5%`**），直接解释了我们在 `alcove/direct-only` 实测到的 **`ratio = 1.171`**（暖光显著过曝）！

---

## 4. 跨模块因果影响

- **→ M06 / M12（TAA 负瓣与萤火虫）**：Warehouse Mode A 未被钳制的 1-spp 高方差尖峰进入 `NativeTaaRuntime` 后，一方面触发 `karis_untonemap` 奇点爆炸（`16,120`），另一方面导致静态画面的时域闪烁（ColorVideoVDP 扣分，待 M12 量化）。
- **→ M03 / GPU 整体占用率**：`144–160 VGPR` 直接把 GTX 1650 Ti 仓库帧的 `cs_reg_stall` 推高至 `9.39%`，浪费三分之二的计算波前并发能力。

---

## 5. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M08-R1 | 为 ReSTIR Mode A 接入轻量时域 Reservoir 复用（带 Motion-Vector 校验与置信度上限，或改为分层低方差蓝噪声序列）；解除 MegaLights 3×3 降噪中**萤火虫钳制与 `nbr_cnt >= 3` 的错误绑定**，在细结构边缘保持独立软上限保护 | Warehouse `static_lock` / `slow_pan` 局部光 60 Hz 沸腾消除（配合 M12 ColorVideoVDP 达标），细货架无闪烁噪点 |
| **P0** | M08-R2 | 拆分巨型局部光内核（分离 Candidate/Visibility 与 Shade 阶段、压缩光源工作集结构体从 `96 B → 48 B`、将 `vsm_sample_local_shadow` 去双内联）；重构 VRS 分类器（平坦大面积高曲率平滑环氧地板改按屏幕空间法线/深度梯度 + 镜面峰值率分档，避免全屏强进 Fine） | `deferred_local_direct` / `restir_modeA_full` / `restir_modeB_spatial` 全部 **`VGPR <= 96, SGPR <= 96`**；Warehouse 局部光总耗时从 **`1.080 ms` 降至 `<= 0.55 ms`**；`cs_reg_stall < 4%` |
| **P1** | M08-R3 | 移除 `LightDatabase.writeLightColor` 的 `/ luminance(color)` 非标准归一化，严格对齐 glTF `KHR_lights_punctual` 与物理单位（Cd / lm / nit） | `gi-lab/alcove` `direct-only` 受光区亮度与 Cycles 误差 **`< ±5%`** |

---

## 6. 证据索引

- `gi-lab/alcove` 对照与 Warehouse 5 机位 `local_direct` 数据：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/batch2-packet.json`
- Warehouse 稳态 GPU Pass 耗时与 Nsight 硬件 `cs_reg_stall = 9.39%`：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/batch1-packet.json`
- RGA `gfx1100` 49-shader ISA 报告：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/shader-isa-49.json`
- 关键源码：`engine/src/passes/OpaqueDeferredLightingPass.ts:1768`、`engine/src/shaders/opaque_deferred_lighting.ts:655-683,2610-2720`、`engine/src/lights/LightDatabase.ts:615-626`
