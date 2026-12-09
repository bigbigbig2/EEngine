---
id: audits/baseline-2026-12/m12
state: history
---
# 12-M12：时域重建（TSR/TAA）、运动向量、透明大气与后处理深度体检报告

> **层级**：L7（时域抗锯齿与超分、透明/OIT、大气雾云与后处理终呈） · **综合评级**：**`FAIL`**（全 3 综合实景 × 4 轨迹 12 组 CUDA ColorVideoVDP 评测中 **`10/12` 跌破 AAA 门禁**——`bistro/slow_pan JOD = 2.17`、`sponza/corridor_sprint JOD = 2.40`、`sponza/static_lock JOD = 2.42`、`warehouse/corridor_sprint JOD = 4.29`；1:1 显微镜同时坐实**光泽地板零 Reactive/零虚拟反射 MV 拖影**与 **GI 单帧骤暗硬跳**；Warehouse `hall-overview` `temporal: true/false` 隔离实证 TAA/TSR 直接制造 Rec.2020→709 负值与 `65504 / P_t = 16,120` 永久锁定萤火虫；透明 OIT 存在 `+Inf → NaN` 漏洞、缺折射与局部光阴影；大气空气透视在 `authored` 模式下误开并拖废 `Sky-Only Early-Z`；默认 `scatter = 0.08` Bloom 抬升暗部黑位达 `+3.15 EV`）
> **数据来源**：
> - 全 3 综合实景 × 4 轨迹（12 组 60fps 序列）真实 **CUDA ColorVideoVDP (SIGGRAPH 2024 JOD) + Motion-Warp 残差 + NIQE + 1:1 时域显微镜**（`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/temporal-suite-{warehouse,sponza,bistro}/`）
> - Warehouse `hall-overview` `temporal: true` vs `temporal: false` 隔离 EXR；`transparency` & `sky-weather-showcase` 启动快检
> - `NativeTaaRuntime.ts`、`FinalPixelAbi.ts`、`sssr_temporal.ts`、`NativeTransparency.ts`、`native_transparency.ts`、`EnvironmentResolvePass.ts`、`BloomPass.ts`、`SurfacePresentPass.ts` 源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **3 实景 × 4 轨迹时域稳定性（ColorVideoVDP CUDA）** | `static_lock JOD >= 9.0`，运动轨迹 `JOD >= 7.5`，Motion-Warp P95 `<= 12/255`，无光泽地板拖影与单帧骤跳 | **`10/12` 轨迹未达标**：Warehouse `slow_pan 4.59 / sprint 4.29`（P95 `32.5/255` 光泽地板拖影 + Mode A 沸腾）；Sponza **`static_lock 2.42`**（`t=5→6` GI 硬跳 `38.5/255`）、**`sprint 2.40`**；Bistro **`slow_pan 2.17`**（`t=7→8` GI 硬跳 `50.1/255`, P95 `49.3/255`）、**`sprint 2.96`** | **`FAIL`** |
| **TAA/TSR 数值洁净与隔离实证** | 零 `>100` 虚假萤火虫，零 Rec.2020→709 负像素，快速甩头无鬼影 | **`hall-overview` 因果隔离铁证**：`temporal=true` 产生 `neg=16`（及 Batch 2 `16,120` 永久锁定萤火虫）；`temporal=false` 立即 **`neg=0, min=0.00000`** 与 `pre_taa_hdr` 像素级一致！查明 `NativeTSR` 与 `NativeTaa` 共享完全相同的 `karis_untonemap` 极点与 YCoCg 越界缺陷 | **`FAIL`** |
| **TSR/TAA 管线性能与寄存器健康** | 1× TAA 与 2-Pass TSR 均 `<= 0.35 ms`，无冗余 LDS/VGPR 浪费 | 2-Pass `NativeTSR` 表现优秀（Warehouse `0.104 + 0.204 = 0.308 ms`, `55/73 VGPR`）；1-Pass `NativeTaa` 较慢 `22%`（Sponza `0.394 ms` / Bistro `0.387 ms`, **`91 VGPR / 98 SGPR`**, 17 绑定 + 2× 内联重投影 + **`1,600 B` 死 LDS `tile_facts[100]`**） | **`WARN`** |
| **透明/OIT、大气与 Bloom/Post 主链路健壮性** | 零 `+Inf/NaN` 隐患、物理特性一致、`authored` 不误开大气透视、Bloom 能量守恒不抬黑位 | 模块快检 0 JS 报错，但源码揪出 **4 项 P1 实锤缺陷**：① OIT `near_color` 无 `65504` 钳制引发 `EnvironmentResolvePass` `+Inf → NaN`；② 透明无折射、无 SSSR、无局部光阴影、1.0× 抖动深度失配；③ `authored` 天空误开 Hillaire 蓝雾空气透视并拖废 `Sky-Only Early-Z`；④ 默认 `scatter=0.08` Bloom 抬升暗部黑位 **`+3.15 EV`** | **`FAIL`** |

---

## 2. 实测数据总表

### 2.1 全 3 综合实景 × 4 轨迹 CUDA ColorVideoVDP (JOD) + Motion-Warp 全量评测

| 实景（时域路径） | 轨迹 | ColorVideoVDP JOD (CUDA) | JOD Loss | Motion-Warp Mean (0-255) | Peak Frame Diff (0-255) | Warp P95 (0-255) | NIQE | 主导退化根因 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`warehouse`** (2-Pass TSR `0.67×`) | `static_lock` | **`9.47`** (`PASS`) | `0.53` | `0.26` | `1.56` (f1) | `1.05` | `4.03` | 轻微 ReSTIR Mode A 60Hz 残差 |
| **`warehouse`** | `slow_pan` | **`4.59`** (`FAIL`) | `5.41` | `8.07` | `9.06` (f1) | **`32.48`** | `3.56` | **环氧地板高光拖影 + 托盘/货架 Mode A 沸腾** |
| **`warehouse`** | `corridor_sprint` | **`4.29`** (`FAIL`) | `5.71` | `8.43` | `10.05` (f16) | **`29.37`** | `3.61` | 地板反射视差错位 + 细货架遮挡去显鬼影 |
| **`warehouse`** | `whip_180` | **`9.11`** (`PASS`) | `0.89` | `6.19` | `9.55` (f16) | `27.04` | `3.20` | 甩头高 P95 拖尾（`vel_decay` 20px 起跳太晚） |
| **`sponza`** (1-Pass TAA `1.0×`) | `static_lock` | **`2.42`** (`FAIL!`) | **`7.58`** | `4.64` | **`38.54` (f6!)** | `8.37` | `2.53` | **静止帧 `t=5→6` `giWorldReady` 单帧骤暗硬跳！** |
| **`sponza`** | `slow_pan` | **`4.61`** (`FAIL`) | `5.39` | `4.22` | `6.81` (f3) | `14.26` | `4.46` | 拱廊明暗交界重投影 + 暗部曝光拉升 |
| **`sponza`** | `corridor_sprint` | **`2.40`** (`FAIL!`) | **`7.60`** | `11.91` | **`31.65` (f1)** | **`26.93`** | `3.26` | 冲入暗拱廊曝光冲击 + GI 滞后 + 去遮挡重影 |
| **`sponza`** | `whip_180` | **`5.85`** (`FAIL`) | `4.15` | `3.25` | `19.51` (f1) | `7.92` | `2.54` | 1.0× TAA 甩头保留 `>51%` 失配历史 |
| **`bistro`** (1-Pass TAA `1.0×`) | `static_lock` | **`8.95`** (`WARN`) | `1.05` | `0.43` | `1.77` (f1) | `1.47` | `3.88` | `soft-pcss` 逐像素 IGN 抖动 + VT Mip 细微跃迁 |
| **`bistro`** | **`slow_pan`** | **`2.17`** (`WORST!`) | **`7.83`** | **`18.42`** | **`50.05` (f8!)** | **`49.34`** | `3.24` | **`t=7→8` GI 激活阴影石板单帧砸死黑 + VT 跃迁！** |
| **`bistro`** | `corridor_sprint` | **`2.96`** (`FAIL!`) | **`7.04`** | `13.19` | `17.97` (f1) | **`48.91`** | `2.88` | VT 流式弹出 + `soft-pcss` 噪点 + TAA 拖影 |
| **`bistro`** | `whip_180` | **`7.45`** (`WARN`) | `2.55` | `4.10` | `10.05` (f1) | `15.05` | `3.06` | 高速转角去遮挡拖影 |

### 2.2 Warehouse `hall-overview` TAA ON vs OFF 因果隔离实测 & 模块快检

| 测试项 | `pre_taa_hdr` (Max / Min / Neg) | `linear_hdr` (Max / Min / Neg) | 结论 |
| :--- | :---: | :---: | :--- |
| **`hall-overview` (`temporal = true`)** | `3.59 / 0.00000 / neg = 0` | `3.58`（Batch 2 偶爆 **`16,120`**）`/ -0.00200 /` **`neg = 16`** | TAA/TSR 稳定注入负红像素并在高光边触发 `65504 / P_t` 奇点 |
| **`hall-overview` (`temporal = false`)** | `3.59 / 0.00000 / neg = 0` | **`3.59 / 0.00000 / neg = 0`** | **100% 因果坐实**：关闭 TAA/TSR 后负值与奇点萤火虫立即归零 |
| **`examples/modules/transparency`** | `0 pageErrors / 0 consoleErrors` | `t=8.11s` 仍在编译 **`122 / 123` 管线** | 零运行报错，但冷启动管线编译墙高达 `> 8.1 s`（印证 M02） |
| **`examples/modules/sky-weather-showcase`** | `0 pageErrors / 0 consoleErrors` | `t=8.13s` 仍在编译 **`160 / 162` 管线** | 零运行报错，但冷启动管线编译墙高达 `> 8.1 s`（印证 M02） |

---

## 3. 1:1 像素级显微镜视觉证据

已直接目视核查 `warehouse/slow_pan`（`temporal_rank1_x586_y284.png`）：
- **同一张 256×256 显微镜下半图**清楚拍到：在光滑的灰色环氧地板反射高光带上，热力图拉出一条**炽亮橙黄色的粘稠拖影带（Motion-Warp P95 = `32.48/255`）**，而**上半图**木托盘与蓝色工具车处则密布高频点状亮斑（ReSTIR Mode A 60Hz 沸腾），两种运动伪影泾渭分明、一目了然。

---

## 4. 源码逐行根因剖析

### 根因 M12-R1（P0）：光泽反射地板拖影——SSSR 零 Reactive Mask + 零虚拟反射 MV + `r >= 0.20` 关闭视差重投影
- **源码位置**：`engine/src/shaders/opaque_deferred_lighting.ts:3688-3698, 3721-3727` + `engine/src/shaders/sssr/sssr_temporal.ts:40-41, 324-346, 378-379` + `NativeTaaRuntime.ts:585, 598, 1133, 1147`
- **三重断链**：
  1. `opaque_deferred_lighting.ts:3688-3698` 在 Phase 3 合成 SSSR **之前**就写完了 `temporal_response`（仅含 `gi_reactive_val`），且 `sssr_temporal.ts` 只输出 `out_radiance/out_statistics`，**既不产出 SSSR Reactive Mask，也不产出虚拟反射运动向量**；
  2. TAA/TSR 只能用**地板几何表面的运动向量**去重投影贴在地板上的虚拟倒影（倒影真实视差距离为 `surface_dist + ray_dist`），叠加 `reactive = 0`、`moving_cap = 20..24`、`base_blend_alpha = 0.055..0.07` 与 `move_flicker` 阻尼，直接把反射像拉成浓稠重影！
  3. 即便在 SSSR 内部，`sssr_temporal.ts:324` 仅在 `curr_alpha < 0.04`（即 **`roughness < 0.20`**）时才算虚拟命中点视差重投影，半光环氧地板与湿石（`r ∈ [0.20, 0.35]`）连 SSSR 自己都退化成纯表面 MV 重投影并累积高达 `12–32` 帧！

### 根因 M12-R2（P0）：`NativeTSR` 与 `NativeTaa` 共享 `karis_untonemap` 永久锁定萤火虫（`65504 / P_t = 16,120`）与 Rec.2020→709 负值
- **源码位置**：`engine/src/render/temporal/NativeTaaRuntime.ts:82-167, 264-265, 381, 571-604, 1030-1153`
- **精确数值验证**：
  - `65504 / 16120 = 4.0635`（精确吻合仓库 `preExposure ≈ 4.17`！）；
  - 因 `karis_tonemap` 吃的是**预曝光 Rec.2020**（`3.44 × 4.17 ≈ 14.3 → m = 0.935`），YCoCg AABB 角点（`B = Y - Co - Cg` 轻易 `> 1.0`）+ TSR `kernel_bias = 1.38` 放大的 Lanczos2 负瓣 + `static_lock` 下高达 `5.1σ` 的椭球放行（关闭 `box9`）把 `max3(clean)` 推过 `1.0`，引爆 `1 / max(1/65504, 1 - max3)` 撞上 FP16 天花板 **`65504`**；
  - 更致命的是，下一帧在静态高对比边上 `lock_escape` 绕过裁剪 + Lottes 防闪（`min_alpha = 0.0`）把 `alpha` 压到 `~0.0005`，使 **`65504` 萤火虫在乒乓历史中永久自持不灭**！
  - 同时 YCoCg 负瓣/盒裁将 Rec.2020 颜色推出 Rec.709 凸子锥，经 `M_{2020→709}` 立即生成 `neg = 33..206` 负红像素。

### 根因 M12-R3（P1）：去遮挡（Disocclusion）剔除不足、`lock_escape` 静态鬼影与 `native_taa_1x` 死 LDS/高寄存器
- **去遮挡放水**：`NativeTaaRuntime.ts:495-511, 587, 830-846, 1135` 在 `any_instance_match == false` 时从不置 `hard_invalid`，而是将 `disocclusion_activity` 封顶 `0.75`（边缘仅 `0.20`），即便在极端甩头去遮挡下仍硬留 **`51.25%` 过期历史权重**；
- **`lock_escape` 静态鬼影**：`579-580, 1124-1125` 在静态表面绕过 YCoCg 裁剪，造成移动阴影/动态反射残影；
- **1-Pass TAA 性能落后 2-Pass TSR `22%`**：`native_taa_1x` (`0.394 ms`, `91 VGPR / 98 SGPR`) 塞进 17 个绑定 + 2 次内联 `temporal_reproject_pixel` + 13 次 `previous_identity` 读；且 **`NATIVE_TAA_WGSL` 与 `NATIVE_TSR_PREPARE_WGSL` 均浪费了 `1,600 B` 的死 LDS `tile_facts[100]`**（只读中心 `center_idx` 却把整个 `10×10` 邻域都装进共享内存，白做 36 次纹理读/组）。

### 根因 M12-R4（P1）：透明/OIT、大气 Resolve 与 Bloom 主链路隐患
1. **透明/OIT (`native_transparency.ts:72, 194-361, 428-433, 630-633, 757`)**：
   - **OIT `+Inf → NaN` 漏洞**：`!abi_ok` 返回 `3.402823e38` 且 OIT `shade` 写 `near_color (rgba16float)` **无 `65504` 钳制**，传进 `EnvironmentResolvePass.ts:701-703` 执行 `Inf * (4096 / Inf)` 直接产出 **`NaN`**；
   - **AAA 视觉缺项**：`KHR_materials_transmission` 直接 `throw`（零折射）；无 SSSR 玻璃反射；无局部光与非物理太阳阴影；默认 `"separate"` 跨物体无从后到前排序；`1.0×` 分离透明不加抖动却测抖动深度引发 `±0.5 px` 边缘 Z-clipping 且无抗锯齿。
2. **大气/Resolve (`PhysicalEnvironmentState.ts:396`, `RendererCore.ts:5035-5043`, `EnvironmentResolvePass.ts:473-554, 699-703`, `FrameProgramLowering.ts:2771`)**：
   - `aerialPerspectiveEnabled` 默认 `true` 且未在 `source === "authored"` 时屏蔽，导致人工 HDRI 场景（夜景/室内/日落）白白套上 Hillaire 蓝天空气雾、白跑 `AtmosphereView` LUT，并**破坏 `skyOnlyInPlace` 判据使 `Sky-Only Early-Z` 失效，白白强行全屏拷贝 `16.6 MiB` `FinalHDR`**！
   - `EnvironmentResolvePass` 与 `opaque_deferred_lighting` 的 `4096` 截断前均缺少 `isFinite` 防护。
3. **Bloom (`PostProcessSettings.ts:188-198`, `SurfacePresentPass.ts:209-214, 657-659`, `BloomPass.ts:210-318, 424`)**：
   - Mip 0 的 13-tap Karis 平均防爆有效（`0.055 ms` 性能极佳），但 Mip `1/2/4/5` 退化为朴素 2×2 盒式降采样易致小高光 4×4 脉冲；
   - **默认 `scatter = 0.08, threshold = 1.0` 走非守恒加法 `mix(hdr, max(hdr, glow), 0.08)`**，Mip 5（64 px 半径）把 `0.005` 暗部拉亮至 `0.0446`（**`+3.15 EV` 灰纱黑位抬升**！连仓库示例自己都被迫硬覆写成 `0.024 / 1.85`）。

---

## 5. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M12-R1 | 将 `temporal_response` 写出移到 Phase 3 SSSR 之后，由 `sssr_temporal` 写入镜面反应度权重 + 扩展虚拟命中视差重投影至 `roughness <= 0.40`（并按需输出虚拟反射 MV / 降低高光历史权重） | Warehouse `slow_pan` / `corridor_sprint` ColorVideoVDP **`JOD >= 7.5`**，环氧地板 Motion-Warp P95 从 **`32.5` 降至 `<= 10/255`** |
| **P0** | M12-R2 | 空间滤波与历史裁剪改为在**去预曝光 Karis-RGB 凸包（3×3 RGB Min/Max）**内执行，硬钳 `mapped <= min(max_rgb9_karis, 0.9995)` 且禁止 `lock_escape` 越过 `max_rgb9`；彻底一举消灭 `16,120` 永久萤火虫与 Rec.2020→709 负值 | 全 3 实景 12 机位 Post-TAA **`neg = 0`**, `max <= 1.25 * pre_taa_max` |
| **P1** | M12-R3 | 放开 `any_instance_match == false` 下的真去遮挡硬重置（`effective_prev → 0`）；限制 `lock_escape` 仅在无阴影/反射变化时生效；删除 1,600 B 死 LDS `tile_facts[100]` 并拆轻 `native_taa_1x`（或统一采用更快的 2-Pass 架构） | Sponza/Bistro `whip_180` 与 `corridor_sprint` **`JOD >= 7.5`**；1.0× TAA `<= 0.28 ms`、`VGPR <= 72` |
| **P1** | M12-R4 | 为 OIT `near_color` 加 `65504` 钳制与 `EnvironmentResolvePass` `isFinite` 保护；`authored` 模式自动屏蔽 Hillaire 空气透视以恢复 `Sky-Only Early-Z`（省 16.6 MiB 拷贝）；修正默认 Bloom `scatter` 防黑位抬升；规划透明 1.0× 抖动对齐、局部光阴影与粗糙折射 | OIT 零 `+Inf/NaN`；`authored` 场景 `Sky-Only Early-Z` 命中率 `100%`；暗部零值经默认 Bloom 黑位抬升 `< 0.5/255` |

---

## 6. 证据索引

- 3 实景 × 4 轨迹 ColorVideoVDP (CUDA) & Motion-Warp 报告与 1:1 显微镜：`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/temporal-suite-{warehouse,sponza,bistro}/`
- Warehouse `hall-overview` TAA ON/OFF 隔离统计与模块快检：`.local/validation/deep-audit-2026-12/raw/batch3-m10-m12/` (`warehouse-taa-isolation/`, `batch3-final-probe.json`)
- 关键源码：`engine/src/render/temporal/NativeTaaRuntime.ts:82-167,220-604,882-1156`、`FinalPixelAbi.ts:100-372`、`opaque_deferred_lighting.ts:3688-3727`、`sssr_temporal.ts:40-41,324-379`、`native_transparency.ts:72,346-361,428-433,742-757`、`EnvironmentResolvePass.ts:473-554,699-703`、`BloomPass.ts:119-318,424`、`SurfacePresentPass.ts:209-214,657-659`
