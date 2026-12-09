---
id: audits/baseline-2026-12/m11
state: history
---
# 11-M11：镜面反射（SSSR、MirrorSDF 与 IBL 交接）深度体检报告

> **层级**：L6（屏幕空间反射、镜面世界 SDF 回退与环境镜面融合） · **综合评级**：**`FAIL`**（`gi-lab/specular` 5 档粗糙度金属球出现严重交接断层：`r=0.05` 偏暗 `-14.2%` 到 `r=0.50/0.95` 突跳 **`+62%..+86%`（2.48× 悬崖）**，而 `r=0.25` 掉入 **`alpha >= 0.026 && >= 0.055` 双重回退死区**致 HiZ 未命中全吐 `(0,0,0,0)`、`eeSpec` 比 Cycles 暗 `7.1×`；GI 暗将 SSSR `maxRoughness` 从 `0.60` 截断至 `0.35` 导致 **Sponza 白烧 `0.315 ms` 而有效反射 `spLuma = 0.00000`**；Warehouse 环氧地板因 GI 卡死与 `320×184` 低频追踪置信度仅 **`3.96%`**；Bistro 雨天 `puddle-low` 全率 SSSR 耗时 **`0.952 ms`** 且自信度仅 `9.53%`；`work_args` 偏移 44 违反核心 WGSL Uniform 布局规范）
> **数据来源**：
> - `gi-lab/specular` 5 档粗糙度（`r = 0.05, 0.25, 0.50, 0.75, 0.95` × 金属/电介质）精确能量曲线 + `sssr_specular` ON/OFF 消融与 1:1 显微镜（Batch 2 & Batch 3 Phase 1）
> - Sponza SSSR ON/OFF A/B（`frame 2604..5016`）、Bistro `mood=rain-day` 湿滑石板 `puddle-low` SSSR ON/OFF A/B + 像素探针、Warehouse 环氧地板探针（Batch 3）
> - `SssrRuntime.ts`、`SssrAbi.ts`、`sssr_intersect.ts`、`sssr_temporal.ts`、`PrevLitHistory.ts`、`GlobalIlluminationSettings.ts`、`EcpAuditReadback.ts` 源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **5 档粗糙度镜面连续性（`gi-lab/specular`）** | `r = 0.05 → 0.95` 金属与电介质能量平滑连续、无交接断崖、无死区黑斑，与 Cycles `HDR-FLIP <= 0.18` | **全线 `FAIL`**：金属 `r=0.05` `eeComb = 0.01394 (-14.2%)` → `r=0.25` 落入**回退死区（67.1% 像素 `eeSpec=0`, 显微镜呈斑驳灰黑噪声）** → `r=0.50..0.95` 突跳至 `0.0346..0.0349`（**`2.48×` 亮度断崖，`+62%..+86%` 过亮**）；`r=0.05` 铬球因 `0.13 m` 射线起点外推产生斑块伪影 | **`FAIL`** |
| **三大实景反射有效性与 GPU 成本效益** | 反射置信度高、无空转白烧、成本 `<= 0.50 ms`（低率）/`<= 0.80 ms`（全率）、无负像素 | **Sponza 白烧 `0.315 ms` 而 `spLuma = 0.00000`（0% 有效产出！）**；Warehouse 环氧地板 `0.264 ms` 但前 60s 因 GI 未就绪+低率追踪致 `confidence = 3.96%`；**Bistro `rain-day` `puddle-low` 耗 `0.952 ms`（超门禁）**、水坑探针 `confidence = 9.53%`、缺 MirrorSDF 致障碍物后方留白缺口，且 **`indirect_specular` 出现 5 个负像素** | **`FAIL`** |
| **AOV 可观测性与 WGSL 规范合法性** | `indirect_specular` 导出完整 BRDF 镜面（SSSR + GI Spec + IBL），严格符合核心 WGSL 布局与寄存器上限 | `EcpAuditReadback` 仅导出未经 DFG 加权的裸 SSSR 贴图（导致电介质 `r=0.05` 读出 `22.2×` 虚高而粗糙面全 `0`）；**`work_args` (`SssrIndirectWork`) 偏移 `12/28/44` 违反核心 WGSL `var<uniform>` 16 字节嵌套对齐规范**；`sssr_trace_hiz` / `sssr_temporal` 达 `SGPR = 102` | **`FAIL`** |

---

## 2. 实测数据总表

### 2.1 `gi-lab/specular` 5 档粗糙度能量连续性曲线（Cycles 96 spp vs EEngine）

| 材质类型 / 粗糙度档 | 实测 `r` 均值 | 像素数 | EEngine `eeSpec` (裸 SSSR) | `eeSpec = 0` 占比 | Cycles `GlossInd*Col` | **EEngine `Combined`** | **Cycles `Combined`** | **`Combined` 能量比** |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 金属 `r = 0.05` | `0.054` | `5,447` | `0.01495` | `0.0%` | `0.00914` | **`0.01394`** | `0.01625` | **`0.858× (-14.2%)`** |
| 金属 `r = 0.25` | `0.252` | `5,409` | **`0.00149`** | **`67.1%`** | `0.01025` | `0.02160` | `0.01703` | **`1.268× (+26.8%)`** |
| 金属 `r = 0.50` | `0.502` | `3,552` | **`0.00007`** | **`98.6%`** | `0.01137` | **`0.03461`** | `0.02135` | **`1.621× (+62.1% 悬崖!)`** |
| 金属 `r = 0.75` | `0.750` | `2,332` | `0.00000` | **`100.0%`** | `0.01088` | `0.03202` | `0.02421` | `1.322× (+32.2%)` |
| 金属 `r = 0.95` | `0.950` | `2,324` | `0.00000` | **`100.0%`** | `0.00871` | **`0.03490`** | `0.01873` | **`1.863× (+86.3%)`** |
| 电介质 `r = 0.05` | `0.053` | `13,318` | **`0.02070` (`22.2×` 未乘 F0!)** | `0.0%` | `0.00093` | `0.02605` | `0.01468` | `1.774×` |
| 电介质 `r = 0.25` | `0.251` | `9,136` | `0.00188` | `64.8%` | `0.00090` | `0.02654` | `0.01513` | `1.754×` |
| 电介质 `r = 0.50` | `0.501` | `6,896` | `0.00001` | `99.9%` | `0.00069` | `0.03869` | `0.01615` | `2.395×` |

> **隔离消融铁证（`sssr_specular` ON vs OFF）**：开启 SSSR 使全帧 **`68.64%` 像素变暗**（`onToOffRatio = 0.9309`），不仅 `r=0.05` 金属地板降为 `0.575×`（SSSR 的真实暗室反射取代了 `+86%` 过亮的漫反射状 SH-L1 镜面回退），还通过 `PrevLitHistory` 负反馈把全帧 35 万个漫反射墙面像素集体拉暗 `-5.1%`！

### 2.2 三大综合实景 SSSR 实测总览

| 实景 / 场景模式 | SSSR 活跃配置 | GPU p50 (ms) | `indirect_specular` Luma | 关键像素探针置信度 | 隔离 A/B 发现 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`simready-warehouse`** | `low-rate`, `maxR=0.24`, `stab=0.92` | `0.264 ms` | `0.010–0.083`（`interior-hero` `neg=1`） | 环氧地板 **`3.96%`**（近处 `racks-aisle` `29.5%`） | 前 60s 因 GI 卡死剥夺了全部 MirrorSDF/`gi_oct` 回退；`t=95s` GI 激活后下半屏非零覆盖跃升至 `77.6%` |
| **`sponza`** | `low-rate`, 配 `maxR=0.60` **被 GI 砍至 `0.35`** | **`0.315 ms`** | **`0.00000`**（GI OFF 时恢复 `0.00023`） | `0%` | **`baseline (0.01581)` vs `ssr_off (0.01615)`：每帧白烧 `0.315 ms` 做 0 像素有效反射！** |
| **`bistro` (`day` 默认)** | **`enabled = false`** | `0.000 ms` | 未启用 | — | `day` 预设主动关闭水坑与 SSSR，仅 `rain-day/night` 开启 |
| **`bistro` (`mood=rain-day`, `puddle-low`)** | **`full-rate`, `maxR=0.56, fade=0.48, GI=OFF`** | **`0.952 ms`** (`p95 0.979`) | `0.00165` (`p95 0.0082`, **`neg=5`**) | 水坑 `(480,420)` **`9.53%`** | ON vs OFF `ratio = 0.6738`（`62.86%` 变暗、取代过亮天光 IBL），灯串倒影清晰但柱底背后留白缺口明显 |

---

## 3. 1:1 像素级视觉与显微镜证据

已直接目视核查两张决定性证据图：
1. **`ablation_sssr_specular_rank1_x549_y284.png`（`gi-lab/specular` 1:1 显微镜）**：
   - 右侧 `r = 0.05` 金属地板在 `SSSR ON` 下呈现出清晰的暗色底座倒影；
   - **左侧 `r = 0.25` 金属地板却布满斑驳浑浊的灰黑补丁噪声**——肉眼直接证实 `r = 0.25` 掉入无 MirrorSDF 且无 `gi_oct` 的回退黑洞！
   - 右上角 `r = 0.05` 铬球边缘出现高能黄橙斑点（`peak = (788, 300)`），印证 `0.13 m` MirrorSDF 起点外推（占球半径 45%）引发的几何失准。
2. **`bistro-rain-puddle-sssr-ab/rain_sssr_on.png`（雨天湿滑水坑）**：
   - 水坑准确反射出暖黄路灯与彩色灯串，但在黑色防撞柱底部与人行道缘石后方存在明显的**屏幕空间遮挡断层与白色缺口**（因为 `rain-day` 关掉 GI 导致无世界回退，且 `full-rate` 单 Pass 耗掉 `0.952 ms`）。

---

## 4. 源码逐行根因剖析

### 根因 M11-R1（P0）：`r = 0.16..0.35` 反射回退死区 + `giEffectiveSssrSettings` 硬截断 `0.35`（毁掉连续性并让 Sponza 白烧 `0.315 ms`）
- **源码位置**：`engine/src/shaders/sssr/sssr_intersect.ts:687-705`、`engine/src/gi/GlobalIlluminationSettings.ts:102-119`
- **精确断点**：
  1. `is_mirror = (chosen_alpha < 0.026)`（仅限 `r < 0.161`）才触发 MirrorSDF 追踪；
  2. `chosen_alpha < 0.055`（仅限 `r < 0.235`）才启用 `gi_oct` 探针回退；
  3. 当表面处于极常见的半光区间 **`r ∈ [0.235, 0.35]`（如 `r = 0.25` 金属/湿石/抛光漆，`alpha = 0.0625`）** 时，**既不跑 MirrorSDF、也不查 `gi_oct`**——每次 HiZ 射线未命中全部输出 **`(0, 0, 0, conf = 0)`**！
  4. 只要 GI 开启，`giEffectiveSssrSettings` 就把任何场景的 `maxRoughness` 强压到 `<= 0.35`（`Sponza` 石材原本设 `0.60` 被一刀砍到 `0.35`，所有石墙均 `> 0.35`，导致 `Refl/Classify` 与后续 `dispatchCommon` 仍每帧耗费 `0.315 ms` 却吐出 `0.00000` 反射！）。

### 根因 M11-R2（P0）：`r = 0.05` MirrorSDF 三重失真（45% 半径外推 + 弱 HiZ 清零 + `sky_vis` 二次衰减）
- **源码位置**：`engine/src/shaders/sssr/sssr_intersect.ts:689-732, 837-856`
- **三重问题**：
  1. `mirror_origin = world_origin + chosen_normal * 0.13 + world_dir * 0.04`（`line 715`）固定外推 `0.13 m`，对 `0.38 m` 半径金属球或中小物件高达半径的 `45%`，直接跨过底座/邻近物件造成反射错位与黑斑；
  2. 当 `0 < final_conf < 0.25` 时代码直接把合法的弱 HiZ 命中清零（`689-694`），全部赌在 `2×2` 低密度 `is_mirror_leader` 单射线上；
  3. **严重光学双扣暗**：当 MirrorSDF 射线已几何逃逸出场景 SDF（`hit.kind == escape`，`849-855`）时，代码竟又执行 `if (sky_vis > 0.05) rad709 = gi_environment(...) * sky_vis;`！在 `gi-lab/specular` 室内（`sky_vis ≈ 0.042..0.054`），已经逃逸看到天空的反射射线要么被直接丢弃（`<= 0.05`），要么被再砍 20 倍！

### 根因 M11-R3（P1）：Warehouse 环氧地板低置信度（`3.96%`）、`PrevLitHistory` Karis 压暗高光与 Bistro 湿路成本
1. **Warehouse `3.96%` 置信度**：GI 卡死导致前 60s `has_mirror_fallback = 0`；`low-rate` 叠加 `0.67×` 渲染缩放使工作网格缩到仅 **`320×184`**，48 步 HiZ 极易出屏/漏穿细货架；`sssr_temporal.ts:357-366` 在邻域多 Miss 时按 `clip_max / sel_max` 强压置信度，令稀疏命中无法累积；
2. **`PrevLitHistory` 压暗反射高光**：`PrevLitHistory.ts:95` 用 `w = 1 / (1 + lum * 0.25)` 降采样，压扁高亮度灯带/灯具在 `r >= 0.10` 粗糙反射中的物理能量；
3. **Pass 2B 室内 IBL 死区**：`opaque_deferred_lighting.ts:3585` `smoothstep(0.20, 0.55, gi_spec_raw_vis)` 在 `gi_sky < 0.20` 的室内将 Specular IBL 归零，放大了 `r=0.05→0.50` 与粗糙 SH-L1 之间的能量跳变。

### 根因 M11-R4（P1）：`EcpAuditReadback` 镜面 AOV 语义缺陷 & `work_args` Uniform 偏移 44 违例
- `engine/src/devtools/EcpAuditReadback.ts:1158-1166` 直接导出未经 DFG 加权的 `audit.sssr.radiance`，丢失了 GI Specular 与 Specular IBL，导致 `indirect_specular` AOV 无法与 Cycles `GlossInd*GlossCol` 做同口径物理对账。
- `engine/src/shaders/sssr/SssrAbi.ts:37-50` + `sssr_intersect.ts:271, 817` + `sssr_temporal.ts:44` 将含 `12 B` 嵌套结构体的 `SssrIndirectWork` 绑为 `var<uniform>`，导致成员偏移 `12/28/44` 违反核心 WGSL `16 B` 嵌套结构体对齐规范（需改为 `var<storage, read>` 或扁平 `vec4u`）。

---

## 5. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M11-R1 | 打通 `r ∈ [0.16, 0.50]` 回退连续性（平滑混合 HiZ → MirrorSDF / `gi_oct` / GI Specular，彻底消除 `(0,0,0,0)` 死区）；当 Classify 产出 `trace_count == 0` 时用 Indirect Dispatch 真正零成本跳过后续 Pass（杜绝 Sponza 白烧 `0.315 ms`） | `gi-lab/specular` 5 档金属球 `Combined` 能量比全部平滑落入 **`[0.85, 1.15]`**（消除 `2.48×` 断崖与 `r=0.25` 灰黑噪声）；Sponza 零命中时 SSSR 耗时 `< 0.04 ms` |
| **P0** | M11-R2 | 将 MirrorSDF 起点外推改为基于表面曲率/像素足迹的自适应小偏移（`0.02–0.05 m`）；移除 `hit.kind == escape` 对已逃逸天光射线的重复 `sky_vis` 乘法；修复室内 Specular IBL / GI 能量标定 | `r = 0.05` 铬球斑块消除，`eeComb` 误差 `< ±10%`；`sssr_specular` 消融无整体反常拉暗 |
| **P1** | M11-R3 | 为 `sssr_temporal.ts` 输出 **Specular 虚拟反射深度/运动向量与 Reactive 权重**供 M12 TAA/TSR 消费；优化 `full-rate` Bistro 雨天 SSSR 至 `<= 0.60 ms` 并清除负像素；修正 `PrevLitHistory` 高光能量守恒降采样 | Warehouse 环氧地板置信度 `>= 60%`；Bistro `rain-day` SSSR `<= 0.60 ms`、`neg = 0` |
| **P1** | M11-R4 | `SssrIndirectWork` 改为 `var<storage, read>` 或 `vec4u` 消除偏移 44 违规；`EcpAuditReadback` 区分 `sssr_raw` 与完整加权 `indirect_specular` | 核心 WGSL 规范 `0` 告警；`gi-lab` 5 机位 `indirect_specular` 完整对标 Cycles `GlossInd*Col` |

---

## 6. 证据索引

- `gi-lab/specular` 5 档粗糙度曲线：`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/phase1_gilab_deep.json`
- Sponza SSSR A/B 与 Bistro `mood=rain-day` 水坑 SSSR A/B：`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/` (`sponza-gi-sssr-ab/`, `bistro-rain-puddle-sssr-ab/`, `batch3-final-probe.json`)
- 视觉证据：`ablation_sssr_specular_rank1_x549_y284.png`、`bistro-rain-puddle-sssr-ab/rain_sssr_on.png`
- 关键源码：`engine/src/shaders/sssr/sssr_intersect.ts:687-732,817,837-856`、`SssrAbi.ts:37-50`、`sssr_temporal.ts:44,324-366`、`PrevLitHistory.ts:59-95`、`GlobalIlluminationSettings.ts:102-119`、`EcpAuditReadback.ts:1158-1166`
