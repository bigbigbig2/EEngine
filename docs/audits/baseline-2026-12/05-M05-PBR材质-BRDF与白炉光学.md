---
id: audits/baseline-2026-12/m05
state: history
---
# 05-M05：PBR 材质、BRDF 光学与白炉能量守恒深度体检报告

> **层级**：L2（着色表面与光学底座） · **综合评级**：**`FAIL`**（白炉 13 球中 7 个电介质球全线违背能量守恒、掠射角无中生有 `+83.11%` 能量；G-Buffer `RT2.y` 误写平滑顶点法线引发 VSM 圆柱黑条纹；线性 UNORM8 粗糙度量化导致光泽带状阶梯）
> **数据来源**：
> - Stage 0 白炉 13 球 + 全掠射角 16f Linear EXR（`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage0-white-furnace/`）
> - Stage 2 `gi-lab` 全 5 机位 Cycles 96 spp 1:1 对照（`cornell / alcove / specular / pillars / thinwall`，`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/`）
> - 3 综合实景（`simready-warehouse / sponza / bistro`）材质/ExecutionBin 运行态统计与源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **物理光学（白炉能量守恒）** | 13 球（5 档粗糙度金属/电介质 + 3 档清漆）中心与掠射角误差全部 `< ±2%`（绝对值 `∈ [0.98, 1.02]`，严禁能量创生 `> 1.02`） | **6 个金属球 `PASS`（`0.99951`，`-0.05%`）**；**7 个电介质球全部 `FAIL`**：球心 `+1.37%..+3.91%`，中掠射 `+2.83%..+4.40%`，**边缘真掠射角峰值 `1.831058`（`+83.11%` 无中生有能量！）** | **`FAIL`** |
| **G-Buffer 精度与法线几何一致性** | Albedo `LDR-FLIP < 0.04`，Normal 均值误差 `< 1.5°`，`RT2.y` 存真几何平面法线，光滑表面无量化阶梯，双面 TBN 正交一致 | `cornell/alcove/specular/thinwall` Albedo `0.0206..0.0261`、Normal `0.16°..0.755°` (`PASS`)；**`pillars` Normal `3.741°` (`FAIL`)**；**`RT2.y` 误塞平滑法线**；线性 UNORM8 粗糙度在 `r=0.04` 处 1 LSB 造成 GGX 峰值跳变 **`-26%`**；双面法线翻转破坏 TBN 左/右手系且 HW MRT 叶片 `is_underside` 恒为 `false` | **`FAIL`** |
| **材质架构与 ExecutionBin 扩展性** | 材质数量增长时 Program/Bin 可控，无隐式静默退化，主路径与硬件资源对齐 | Uber-Standard 在 `warehouse (372 材质)` / `bistro (122 材质)` / `sponza (25 材质)` 正常运行；但 `appearancePrograms` 实测仍为 `372 / 122 / 25`（逻辑材质表 1:1），且存在 **非 4 倍数常驻 BC 纹理静默踢出 Uber**、`NATIVE_MRT_MAX_CLASSES = 24` 超限静默回退 Compute VisBuffer 等架构隐患 | **`WARN`** |

---

## 2. 实测数据总表

### 2.1 Stage 0 白炉能量守恒（13 球全量 + 掠射峰值）

在恒定纯白环境辐射 `L_env = (1.0, 1.0, 1.0)`、无直光、纯白基色 `albedo = (1, 1, 1)`、关闭曝光/后处理的 16f Linear EXR 下测得：

| 球体名称 | Roughness | Metallic | Clearcoat | 球心 Luma | 球心偏差 | 采样掠射 Luma | 采样掠射偏差 | 判定（`±2%`） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `Dielectric_r0.05` | 0.05 | 0 | 0 | `1.03906` | `+3.91%` | `1.03906` | `+3.91%` | **`FAIL`** |
| `Metal_r0.05` | 0.05 | 1 | 0 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| `Dielectric_r0.25` | 0.25 | 0 | 0 | `1.03906` | `+3.91%` | `1.04102` | `+4.10%` | **`FAIL`** |
| `Metal_r0.25` | 0.25 | 1 | 0 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| `Dielectric_r0.5` | 0.50 | 0 | 0 | `1.03613` | `+3.61%` | `1.04395` | `+4.40%` | **`FAIL`** |
| `Metal_r0.5` | 0.50 | 1 | 0 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| `Dielectric_r0.75` | 0.75 | 0 | 0 | `1.02539` | `+2.54%` | `1.03613` | `+3.61%` | **`FAIL`** |
| `Metal_r0.75` | 0.75 | 1 | 0 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| `Dielectric_r1` | 1.00 | 0 | 0 | `1.01367` | `+1.37%` | `1.02832` | `+2.83%` | **`FAIL`** |
| `Metal_r1` | 1.00 | 1 | 0 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| `Clearcoat_smooth_base05` | 0.50 | 0 | 1 | `1.03418` | `+3.42%` | `1.03613` | `+3.61%` | **`FAIL`** |
| `Clearcoat_rough_base05` | 0.50 | 0 | 1 | `1.03418` | `+3.42%` | `1.04199` | `+4.20%` | **`FAIL`** |
| `Clearcoat_metal_base05` | 0.50 | 1 | 1 | `0.99951` | `-0.05%` | `0.99951` | `-0.05%` | `PASS` |
| **全帧真掠射角极限（`hdrStats.max`）** | — | 0 | 0/1 | — | — | **`[1.83105, 1.83106, 1.83106]`** | **`+83.11%`** | **`CRITICAL FAIL`** |

> **关键数学洞察**：纯金属球（含金属底清漆）全部精确贴合 `0.99951`（仅 FP16 舍入误差 `-0.05%`），证明 Fdez-Agüera 多次散射补偿项对纯金属 `kD = 0` 是精确守恒的；**一旦 `metallic = 0` 引入漫反射项，全帧立即发生系统性净能量创生**，在正视角为 `+3.91%`（正好约等于 `F0 = 0.04`），而在边缘真掠射角（`N·V → 0`）直接冲上 **`1.831`（漫反射 `1.0` + 菲涅尔掠射镜面 `0.831`）**！

### 2.2 Stage 2 `gi-lab` 全 5 机位基础表面属性对齐门禁（Cycles 96 spp）

| 机位 | Albedo (`BaseColor`) LDR-FLIP | Albedo 能量比 | Normal 均值角误差 (°) | Normal LDR-FLIP | 几何对齐判定 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `cornell` | `0.0261` | `0.999` | `0.755°` | `0.0220` | `PASS` |
| `alcove` | `0.0206` | `0.999` | `0.160°` | `0.0063` | `PASS` |
| `specular` | `0.0251` | `0.999` | `0.650°` | `0.0211` | `PASS` |
| `pillars` | `0.0396` | `1.010` | **`3.741°`** | **`0.0988` (P95 `0.632`)** | **`FAIL`** |
| `thinwall` | `0.0228` | `1.000` | `0.213°` | `0.0063` | `PASS` |

### 2.3 三大实景 G-Buffer 产出与材质开销（GTX 1650 Ti 稳态）

| 实景 | 逻辑材质 / AppearancePrograms | `2B Fast HW MRT` p50 | `2B Extended HW MRT` p50 | `NativeSurface (Compute)` p50 | `NativeExecutionBins` p50 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `simready-warehouse` | `372 / 372` | `0.392 ms` | `0.123 ms` | `0.582 ms` | `0.105 ms` |
| `sponza` | `25 / 25` | `0.510 ms` | — | `0.069 ms` | `0.125 ms` |
| `bistro-texture-compression` | `122 / 122` | `0.696 ms` | — | `0.408 ms` | `0.127 ms` |

---

## 3. 1:1 像素级视觉与显微镜取证

- **已核查 1:1 显微镜图**：`pillars/compare/microscopes/normal_rank1_x157_y0.png`（`FLIP mean = 0.181, peak = (197, 0)`）。
- **直观缺陷**：
  1. 在 `pillars` 机位中，圆柱顶部边缘法线由 Cycles 的纯水平径向渐变（青→绿白）偏移为 EEngine 的**明显粉红偏斜（法线向 `+Y` 端盖倾斜）**，FLIP 热力图在柱体顶端呈亮橙红色并向下线性衰减——证实 `gi-lab` 圆柱顶点与顶/底端盖共享了平滑法线或双面薄顶板法线朝向不一致。
  2. 右上角薄顶板处 Cycles 与 EEngine 法线符号完全相反（灰 vs 粉红），直指双面几何法线翻转缺陷。

---

## 4. 源码逐行根因剖析

### 根因 M05-R1（P0）：全引擎电介质 BRDF 缺失 `(1 - E_spec)` / `(1 - F)` 漫反射能量守恒——且守恒函数已写好却 100% 是死代码
1. **IBL 间接光全部直接叠加 `diffuse + specular`**：
   - `engine/src/shaders/opaque_deferred_lighting.ts:3567, 3615, 3740-3751`（延迟主路径）
   - `engine/src/shaders/native_surface.ts:1352-1390`（前向/透明/扩展路径）
   - `engine/src/shaders/ground_cover.ts:1237-1711`（植被草地路径）
   - `engine/src/shaders/ambient_fill.ts:375-383`（环境补光路径）
   - 以上 4 条生产着色路径在 `metallic = 0` 时均将完整漫反射反照率 `diffuse_color = base_color * (1 - metallic)` 直接乘以 `1.0` 的环境漫反射辐射，再**无衰减地加上**完整多次散射菲涅尔镜面项 `E_spec(N·V, r)`（从 `0.04` 攀升至掠射角 `0.831`），导致总半球方向反照率恒 `> 1.0`（最高 `1.831`）。
2. **最具讽刺意味的死代码证据**：
   - `engine/src/shaders/environment_brdf.ts:25-27` 中**其实早就定义了正确的能量守恒函数**：
     ```wgsl
     fn eengine_ibl_diffuse_energy(directional_albedo: vec3<f32>) -> vec3<f32> {
       return clamp(vec3<f32>(1.0) - directional_albedo, vec3<f32>(0.0), vec3<f32>(1.0));
     }
     ```
   - 但全库没有任何一条生产着色路径调用它——**100% 死代码**！
3. **直接光 BRDF 同样缺失 `(1 - F)`**：
   - `engine/src/shaders/lighting_brdf.ts:121-207`、`opaque_deferred_lighting.ts:3480-3491`、`restir_di.ts:1410-1479` 在评估直接光漫反射时仅乘 `1 - metallic`，未乘电介质菲涅尔透射因子 `(1 - F(V·H))`（或基于 Kulla-Conty / Turquin 的 `1 - E_spec`）。
4. **清漆（Clearcoat）IBL 掠射过曝**：
   - `opaque_deferred_lighting.ts:3621-3655` 对清漆层使用解析式 `Schlick(0.04, N·V)` 而非经 DFG LUT 粗糙度积分的定向反照率，导致粗糙清漆（`coatRoughness > 0.3`）在掠射角严重偏亮。
- **下游连锁恶果**：这是用户体感 **“整体发白/蒙灰（S1）”** 的三大元凶之一——墙面、木头、粗糙地砖、货架柱体在斜视角全部自带一层无物理依据的 `+4%..+83%` 白色掠射雾纱。

### 根因 M05-R2（P0）：G-Buffer `RT2.y` 误写入平滑顶点法线而非真实三角面几何法线（直接引爆 M07 圆柱黑条纹！）
- 在 `engine/src/shaders/deferred_surface_read.ts:182-466` 的 Split MRT 布局中，`RT2.y` 定义为 `geom_oct8`（16-bit 八面体编码的**几何平面法线**，供 VSM Receiver-Plane Depth Bias 与 ContactAO 防自相交使用）。
- 然而**两条写入路径全写错了**：
  - HW MRT：`engine/src/shaders/native_packet_visibility.ts:973, 1053, 1067` 传入的是插值平滑顶点法线；
  - Compute Pass 1：`engine/src/shaders/native_surface.ts:1216` 同样打包了平滑插值法线而非真实三角形叉积法线 `normalize(cross(p1 - p0, p2 - p0))`。
- 这导致所有曲面（`gi-lab` 28 边圆柱、Sponza 石柱、Bistro 摩托车油箱与灯柱）在 VSM 采样中出现 `slope_smooth` 与阴影图真实平面 `slope_geom` 的系统性失配（详见 [07-M07](07-M07-太阳直接光-VSM阴影与BendSSS.md) 实测 `pillars` `26.2%` 受光面变黑）。

### 根因 M05-R3（P1）：Split MRT G-Buffer 粗糙度与金属基色量化失真
- `engine/src/shaders/deferred_surface_read.ts:182-466`：
  - `RT1.a` 以**线性 UNORM8** 存储感知粗糙度 `roughness`，且低端 `0..9`（`< 0.04`）因引擎最小粗糙度钳制完全浪费。
  - 在 `r = 0.04`（对应 `α = r² = 0.0016`）处，**仅 1 LSB (`Δr = 1/255 = 0.00392`) 就会让 GGX 镜面峰值 `1/(π·α²)` 剧烈跳变 `-26.0%`**；在 `r = 0.08` 处仍达 `-17.7%`，在光滑车漆、抛光地板和金属球上形成肉眼可见的高光阶梯带（Banding）。
  - `RT0.rgb` / `RT1.rgb` 采用 `sqrt` 编码，导致高亮度反照率/金属 F0（接近 `1.0`）处量化步长放大 2×（`Δ = 0.0078`）；`RT3.z`（透光率）与 `RT3.w.y`（清漆粗糙度）同样采用线性 UNORM8。

### 根因 M05-R4（P1）：双面材质法线翻转破坏 TBN 手性，且 HW MRT 叶片背面判定永远失效
- `engine/src/shaders/native_packet_visibility.ts:908, 919-945` 与 `engine/src/shaders/native_surface_frontend.ts:241-244`：
  - 未使用片元级 `@builtin(front_facing)`，且在翻转背面时**同时翻转了 `N → -N` 和 `T → -T` 却保持 `tangent_w` 不变**，把原本右手正交的 `(T, B, N)` 变成了错误的 `(-T, +B, -N)`，导致双面法线贴图（布料、旗帜、叶片）的切线空间凹凸方向反向！
  - HW MRT 路径使用 `geometric = cross(dpdy, dpdx)`（屏幕空间导数永远朝向相机）并传入 `engine/src/shaders/foliage_optics.ts:389`，使得 **`is_underside` 在 HW MRT 植被上恒为 `false`**，叶片正背面透射/高光光学差异完全消失。

### 根因 M05-R5（P2）：Material Graph 与 ExecutionBin 隐式退化悬崖
- `engine/src/materials/UberStandardMaterialBindings.ts:239-256`：任意尺寸非 4 倍数的常驻 BC 纹理会被**静默踢出 Uber-Standard** 退化为独立 shader 变体。
- `engine/src/renderer/GpuNativeMaterialPublication.ts:121`：`NATIVE_MRT_MAX_CLASSES = 24` 为硬上限，一旦场景超 24 类材质类，超出部分会被静默分流到开销更高的 Compute VisBuffer 路径（且无告警指标）。
- 非 Uber 自定义材质的字面量常量直接拼进 WGSL 编译键，易在未来资产扩充时引发 PSO 管线爆炸。

---

## 5. 跨模块因果影响

- **→ M06（色彩与曝光）**：电介质 `+4%..+83%` 掠射白雾直接抬升暗角与斜视角亮度，叠加 GT7 Tonemap 压缩，共同制造“画面发灰、不沉稳（S1）”。
- **→ M07（VSM 阴影）**：`RT2.y` 误写平滑法线直接导致 `pillars` 机位 `26.2%` 受光像素产生黑色垂直自阴影条纹。
- **→ M11（SSSR 与金属粗糙度）**：`RT1.a` 线性 UNORM8 在低粗糙度处的 `-26%` 跳变直接造成光滑表面反射粗糙度断层与光泽带状伪影。

---

## 6. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M05-R1 | 全 4 条 IBL 路径接入 `eengine_ibl_diffuse_energy(E_spec)`；全直接光 BRDF 引入 `(1 - F)` 或 Kulla-Conty 透射守恒；清漆 IBL 改为查 DFG LUT 定向反照率并向下层施加 `(1 - clearcoat * E_coat)` 衰减 | **Stage 0 白炉 13/13 球 `PASS`（球心与真掠射角全部 `∈ [0.98, 1.02]`，`hdrStats.max <= 1.02`）** |
| **P0** | M05-R2 | HW MRT（`dpdx/dpdy` 或 barycentric/顶点缓冲）与 Compute VisBuffer Pass 1 向 `RT2.y` 严格写入真实三角面几何平面法线；同时修复 `gi-lab` 圆柱顶/底端盖平滑法线焊接 | `gi-lab` 5/5 机位 Normal 误差 `< 1.5°`；`pillars` 圆柱 `direct-only` 受光区黑条纹归零（`< 1%`） |
| **P1** | M05-R3 | `RT1.a` 改用非线性编码（如 `sqrt(roughness)` 或 `pow(r, 0.5)`，并重映射 `[0.04, 1.0] → [0, 255]`），消除 `0..9` 死码位并使 `r=0.04..0.15` 精度翻倍 | `r = 0.04` 处 1 LSB 导致的 GGX 峰值跳变 `< 8%`（较当前 `-26%` 缩减 >3×） |
| **P1** | M05-R4 | HW MRT 接入 `@builtin(front_facing)`，正确保留 TBN 手性（仅翻转 `N` 与 `B` 或同步翻 `tangent_w`），向 `foliage_optics.ts` 传递真实几何面正反标志 | 双面旗帜/树叶正反面法线与 Cycles 误差 `< 1.5°`，HW MRT 植被 `is_underside` 恢复真值 |
| **P2** | M05-R5 | 暴露 Uber 退化计数与 `MRT class overflow` ECP 诊断指标；为非 Uber 材质推行常量 Uniform Buffer 参数化 | 3 大实景 `uberEjectionCount = 0`（或显式可审计原因） |

---

## 7. 证据索引

- 白炉 13 球与掠射统计：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/batch2-packet.json` (`whiteFurnace`)
- `gi-lab` 5 机位 Albedo/Normal 对照与 `pillars` 1:1 显微镜：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/stage2-gi-lab/pillars/compare/microscopes/normal_rank1_x157_y0.png`
- 关键源码：`engine/src/shaders/environment_brdf.ts:25-27`、`engine/src/shaders/opaque_deferred_lighting.ts:3480-3751`、`engine/src/shaders/deferred_surface_read.ts:182-466`、`engine/src/shaders/native_packet_visibility.ts:908-1067`、`engine/src/shaders/native_surface.ts:1216,1352-1390`
