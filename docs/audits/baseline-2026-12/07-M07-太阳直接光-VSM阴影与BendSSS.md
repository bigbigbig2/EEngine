---
id: audits/baseline-2026-12/m07
state: history
---
# 07-M07：太阳直接光、VSM 虚拟阴影图与 BendSSS 深度体检报告

> **层级**：L3（直接光与太阳阴影） · **综合评级**：**`FAIL`**（`packPhysicalAtmosphereUniform` 对 `authored` 太阳强套大气透过率导致直光实测偏暗 `-28.0%`、红蓝比暖偏 `1.80×`；G-Buffer 错存平滑法线导致 `pillars` 圆柱 **`26.2%` 受光面爆出黑色垂直条纹**；Bistro 太阳阴影 **`2.381 ms`（Sponza 的 `11.8×`）** 登顶全帧第一热点；`deferred_sun_shadow_vsm_bendsss` 存在真实 **`48 B` 硬件 Scratch 寄存器溢出**）
> **数据来源**：
> - `gi-lab` 5 机位 `direct-only` 16f EXR（剥离 Cycles 天空直光混杂后的纯受光区 RGB 精算）+ 1:1 显微镜（`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/stage2-gi-lab-5views/`）
> - 3 综合实景 GTX 1650 Ti 稳态 GPU Pass 计时（Batch 1 `perfWork`）+ RGA `gfx1100` ISA 49-shader 审计报告（`shader-isa-audit.mjs`）
> - `PhysicalEnvironmentState.ts`、`vsm_sampling.ts`、`vsm_page_table.ts`、`examples/bistro-texture-compression/main.ts` 源码逐行取证

---

## 1. 模块范围、三支柱标准与评级摘要

| 评估维度 | AAA 硬门禁标准 | 本次实测结果 | 评级 |
| :--- | :--- | :--- | :---: |
| **太阳直接光物理辐射度（`direct-only`）** | `authored` 模式受光面与 Cycles 误差 `< ±5%`，白平衡偏差 `< ±3%`，无自阴影黑条纹 | **`pillars` 受光区实测 `ratioRGB = [0.970, 0.647, 0.540]`（`ratioLuma = 0.720`，`-28.0%` 偏暗，`R/B = 1.796×` 严重暖偏）**——与源码理论预测（`-28% / R/B 1.84×`）精确吻合！且圆柱 **`26.2%` 受光像素出现黑色垂直条纹** | **`FAIL`** |
| **VSM 性能与过滤扩展性（3 实景）** | 太阳阴影 Mask `<= 0.50 ms`（GTX 1650 Ti），宽半影平滑且跨页不退化 | Sponza `0.201 ms` (`PASS`)；**Bistro 飙升至 `2.381 ms`（占全帧 GPU `26.8%`、第一热点，Sponza 的 `11.8×`！）**，根因是 `soft-pcss` 无早退 + 搜索半径 `56..450 texels >> 4 px` 页边距引爆 `64–128` 次跨页发散采样 | **`FAIL`** |
| **Shader ISA 寄存器与溢出（RGA `gfx1100`）** | `SCRATCH_MEM = 0 B`, `VGPR <= 96`, `SGPR <= 104` | **`deferred_sun_shadow_vsm_bendsss` 硬 `FAIL`：`VGPR = 108, SGPR = 106, SCRATCH_MEM = 48 B, ISA = 24.4 KiB`**（直接拖累占用率与 L1/L2 缓存） | **`FAIL`** |
| **BendSSS 屏幕空间接触阴影** | 植被/细长物接触阴影自然、成本 `< 0.15 ms`、无漏光断裂 | Bistro 实测 `Foliage/bend screen-space shadows = 0.086 ms`（性能达标）；但 `vsm_sampling` 融合内核因同时背负 VSM+BendSSS 导致寄存器暴涨溢出 | **`WARN`** |

---

## 2. 实测数据总表

### 2.1 `gi-lab` 受光面太阳直接光 RGB 精度与自阴影黑条纹定量测算

> **方法论勘误与精算**：在视觉核查 `cornell/compare_direct_only` 与 `pillars/compare_direct_only` 1:1 显微镜时，发现 Blender Cycles 将 World 天空背景（`0.08`）计入 `DiffDir`，而 EEngine `direct-only`（关闭 GI/AO/SSSR）不含天空漫反射，直接全图算 FLIP 会混入暗部天空差（`cornell 0.704 / pillars 0.802`）。因此我们额外在**纯受光区域掩码（`ee_luma > 0.05 & cyc_luma > 0.05`）**下做了无混杂 RGB 精算，并统计了 Cycles 强受光区（`cyc_luma > 0.15`）中 EEngine 变黑（`< 0.02`）的像素占比：

| `gi-lab` 机位 | 纯受光像素占比 | EEngine RGB 均值 | Cycles RGB 均值 | `ratioRGB (EE/Cyc)` | 亮度比 `ratioLuma` | 色温偏移 `R/B` 比 | Cycles 受光区中 EE 变黑占比（自阴影条纹） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `cornell` | `12.3%` | `[0.3184, 0.1973, 0.1233]` | `[0.3902, 0.3225, 0.2216]` | `[0.816, 0.612, 0.556]` | `0.661` | **`1.468×` 暖偏** | `2.2%`（平墙正常，仅少量边缘） |
| **`pillars`** | `22.5%` | `[0.6400, 0.3647, 0.2341]` | `[0.6597, 0.5637, 0.4339]` | **`[0.970, 0.647, 0.540]`** | **`0.720` (`-28.0%`)** | **`1.796×` 暖偏** | **`26.2%` (`38,368 / 146,711` 严重黑条纹！)** |

### 2.2 三大实景太阳阴影 Pass 耗时、过滤模式与 RGA ISA 对比

| 场景 | VSM 过滤模式 | `sun shadow mask` p50 | `BendSSS` p50 | 占全帧 GPU 占比 | VSM Atlas / Fine Capacity / Overflow |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `simready-warehouse` | 室内无太阳主导（`sun_shadow` 未启用） | — | — | — | `16.78M px / 3046 / overflow=null` |
| `sponza` | `"stable-pcf"` | **`0.201 ms`** | — | `4.26%` | `16.78M px / 3046 / overflow=null` |
| **`bistro-texture-compression`** | **`"soft-pcss"`**（`lightSize=0.45, clipExtent=0.25`） | **`2.381 ms`** | `0.086 ms` | **`26.83%` (#1 热点!)** | `16.78M px / 3046 / overflow=null` |

| Shader 名称（RGA `gfx1100`） | VGPR | SGPR | LDS (B) | Scratch (B) | ISA 大小 | 判定 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`deferred_sun_shadow_vsm_bendsss`** | **`108`** | **`106`** | `0` | **`48 B`** | `24.4 KiB` | **`FAIL` (溢出)** |
| `vsm_page_request` / `vsm_raster` | `<= 64` | `<= 64` | `<= 2048` | `0` | 正常 | `PASS` |

---

## 3. 1:1 像素级显微镜视觉证据

- 已核查：`pillars/compare/microscopes/combined_hdr_rank1_x200_y28.png` 与 `pillars/compare_direct_only/microscopes/direct_lighting_rank1_x657_y66.png` / `rank3_x271_y29.png`。
- 在 `pillars/combined_hdr` 左柱体边缘（`x ≈ 220`, `peak = (248, 269)`）清晰可见沿圆柱母线贯穿上下的暗色垂直自阴影槽线，与 `26.2%` 受光像素在 `direct-only` 下归黑的统计完全吻合。

---

## 4. 源码逐行根因剖析

### 根因 M07-R1（P0）：`packPhysicalAtmosphereUniform` 未判断 `source === "authored"`，对人工设定太阳误乘地球大气透过率
- **源码位置**：`engine/src/environment/PhysicalEnvironmentState.ts:222-326`
- **精确机理**：
  - 即使场景明确配置了 `source === "authored"`（如 `gi-lab` 设 `elev=48°, intensity=1.8` 的纯白物理太阳），`packPhysicalAtmosphereUniform` 仍无条件将其乘以海平面大气光学透过率与 `SUN_RADIANCE_TO_LUMINANCE * 1.32e-5`。
  - 在 `48°` 太阳高度角下，该大气系数约为 **`[1.05, 0.69, 0.57]`**（总体亮度降 **25–30%**，红蓝通道比畸变为 **`1.84×`**），而 **GI Surface Cache 与 Cycles 均直接使用原始 `authored` 太阳强度与白平衡**！
  - 这导致 EEngine 自身的**直接太阳光与 GI 间接反弹光从源头就不守恒、色温分裂**，并直接复现了我们在 `pillars` 实测到的 **`ratioRGB = [0.970, 0.647, 0.540]`（`-28.0%`, `R/B = 1.796×`）**！

### 根因 M07-R2（P0）：`direct-only` 圆柱垂直黑条纹的 100% 精准根因（M05 `RT2.y` 错写平滑法线 × Castano 13-tap Receiver-Plane Bias）
- **源码位置**：`engine/src/shaders/vsm_sampling.ts:206-216` + `native_packet_visibility.ts:973,1053,1067` + `native_surface.ts:1216`
- **数学证明**：
  - VSM 采样器调用 `vsm_receiver_plane_gradient` 用 `RT2.y`（预期为真实几何平面法线 `n_geom`）估算邻近 13-tap Castano 采样脚印内的接收面深度斜率 `slope`。
  - VSM 阴影图本身光栅化的是**真实平面三角形**（深度斜率为 `slope_geom`），但 G-Buffer 却往 `RT2.y` 塞入了**插值平滑顶点法线 `n_smooth`**！
  - 在 `gi-lab` 的 28 边圆柱上，每个平面条带的左右边缘处 `n_smooth` 与 `n_geom` 夹角高达 **`±6.43°`**；跨 3 texel 脚印时，斜率预测误差 `3.0 × Δslope` 飙升至 **`3..10 texels`**，远远超过 `gi-lab` 的 `depthBiasTexels = 2.5`（安全阈值仅 `2.75 texels`）——于是**每个圆柱面片的左右边缘全被误判自遮挡变黑，而面片中心线 `Δslope = 0` 保持受光，形成规律的明暗交替垂直黑条纹**！（平面墙面因 `n_smooth ≡ n_geom` 所以完全干净；`gi-lab` 未开 BendSSS 故与 BendSSS 无关。）

### 根因 M07-R3（P0）：Bistro 太阳阴影飙至 `2.381 ms`（Sponza `11.8×`）——`"soft-pcss"` 跨页发散风暴
- **源码位置**：`examples/bistro-texture-compression/main.ts:1765-1770, 2083` + `engine/src/shaders/vsm_sampling.ts:484-554`
- **机理**：
  - Bistro 在 `renderScale = 1` 下自动提档到 `"ultra"`，将 VSM 过滤切换为 **`"soft-pcss"`**（`lightSize = 0.45, clipExtentScale = 0.25`），而 Sponza 使用 `"stable-pcf"`。
  - `soft-pcss` 实现存在三大性能灾难：
    1. **无全亮/全黑（Umbra / Lit）早退分支**：即使处于大片纯阴影或纯受光区，每个像素依然死跑完整 `16–32` 次双线性采样；
    2. **搜索半径远超页边距**：`search_radius = 56..450 texels >> 4 px` 页边界保护带，导致大量采样点越出当前物理页，触发昂贵的**跨页查表回退循环（单像素高达 `64–128` 次发散内存读！）**；
    3. **逐像素随机 IGN 旋转核**：彻底打碎相邻线程（Quad/Warp）的纹理采样局部性，叠加 Batch 1 Nsight 实测 Bistro `L2 tex hit = 49.61%` 的缓存雪崩，将单 Pass 耗时推至 `2.381 ms`！

### 根因 M07-R4（P1）：`deferred_sun_shadow_vsm_bendsss` 精确 `48 B` Scratch 溢出的逐字节解剖
- **源码位置**：`engine/src/shaders/vsm_sampling.ts:390`、`engine/src/shaders/vsm_page_table.ts:14-27`
- **精确拆解为何不多不少恰好溢出 `48 B`**：
  1. `vsm_sampling.ts:390` 使用运行期分支 `if (vsm_constants.dimensions.z >= 4u)`，编译器无法在静态裁剪掉昂贵的慢速跨页 Castano 回退循环，使其寄存器压力全程污染主路径；
  2. Castano 采样内对 `u[x], v[y], uw[x], vw[y]` 四个 `vec3f`（**`4 × 3 × 4 B = 48 B` 严丝合缝！**）进行了动态索引，迫使 RGA `gfx1100` 将这 48 字节逐线程溢出到局部 Scratch 显存；
  3. `VsmPageEntry` 结构体占 `48 B`（12 个字段中竟有 **9 个硬编码为 `0`** 的死字段！），且在 clipmap 过渡循环内同时保活 3 份副本，推高 `VGPR = 108, SGPR = 106` 并让 ISA 膨胀至 `24.4 KiB`。

---

## 5. 重构优先级与硬退出门禁

| 优先级 | 缺陷编号 | 改造方案概要 | 量化退出门禁 |
| :---: | :---: | :--- | :--- |
| **P0** | M07-R1 | `packPhysicalAtmosphereUniform` 显式分支 `source === "authored"`：跳过地球大气衰减，直接输出作者标定的精确线性太阳辐照度与色温，确保直光与 GI Surface Cache 辐射标尺 100% 一致 | `gi-lab` `cornell / pillars` 受光区 `direct-only` 亮度比 `∈ [0.95, 1.05]`，`R/B` 色偏 `< 3%` |
| **P0** | M07-R2 | 随 M05-R2 修复 `RT2.y` 写入真三角面平面法线，核验 `vsm_receiver_plane_gradient` 在曲面上的最大深度偏斜 | `pillars` `direct-only` 受光区黑条纹占比从 **`26.2%` 降至 `< 1%`** |
| **P0** | M07-R3 | 为 `soft-pcss` 增加 Blocker Search 后的全亮/全黑早退；将搜索半径按物理页边界限幅（或采用级联低一档 Clipmap 查宽半影，杜绝跨页随机发散读）；将逐像素 IGN 改为 2×2 / 4×4 空间相干旋转以恢复 L1/L2 纹理命中率 | Bistro `sun shadow mask` p50 从 **`2.381 ms` 降至 `<= 0.60 ms`**（提速 `>= 4×`），半影无断层 |
| **P1** | M07-R4 | 展开 `u[x]/v[y]/uw[x]/vw[y]` 动态索引（消除精确 `48 B` Scratch）；精简 `VsmPageEntry` 砍掉 9 个恒零死字段（`48 B → 12–16 B`）；将 `dimensions.z >= 4u` 改为编译期特化常量并分离 VSM 与 BendSSS 或缩减活变量 | `deferred_sun_shadow_vsm_bendsss` RGA `gfx1100` **`SCRATCH_MEM = 0 B`, `VGPR <= 72`, `SGPR <= 96`** |

---

## 6. 证据索引

- `gi-lab` 5 机位 `direct-only` 与纯受光区 RGB/黑条纹数据：`.local/validation/deep-audit-2026-12/raw/batch2-m05-m09/batch2-packet.json` (`giLab5Views`)
- 3 实景 GPU Pass 耗时：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/batch1-packet.json` (`perfWork.topScopes`)
- RGA `gfx1100` 49-shader ISA 报告：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/shader-isa-49.json`
- 关键源码：`engine/src/environment/PhysicalEnvironmentState.ts:222-326`、`engine/src/shaders/vsm_sampling.ts:206-216,390,484-554`、`engine/src/shaders/vsm_page_table.ts:14-27`、`examples/bistro-texture-compression/main.ts:1765-1770,2083`
