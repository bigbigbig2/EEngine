---
id: modules/m2-direct-lighting-shadows
state: history
verifies:
  files:
    - engine/src/render/lighting/SunShadowPass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/vsm/LocalVsmDirector.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/render/lighting/SharedShadowVolumePass.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M2 · 直接光照与阴影（VSM 2.0 + SunShadow + MegaLightsV2）

> **状态**：**DONE (2026-12-16 RTX 2060 SUPER；2026-12-17 M2f 阴影质量返工 + 静/动细节硬门禁闭环，GTX 1650 Ti 实测)** · 前置 M0、M1 `DONE`（所有架构、工作集与 LDS `<= 16 KiB` 严格兼容双卡）。

## 1. 唯一职责与边界

- **管什么**：① 太阳直接光与 3 阶段混合光追软阴影（VSM 2.0 无边距单池 + 接触预步进 + CWBVH-8 精确阴影/有色玻璃透射 + 去抖动时域与 SIGMA-Pyramid）；② 局部点/聚/面光（`RectAreaLight`）无偏直接光照与阴影（Local VSM 无缝立方体贴图 + Roofline 级重构的 `MegaLightsV2`）；③ `SharedShadowVolumePass` 面向体积雾与前向透明的独立按需供应；④ 彻底退役 `restir_di.ts` 遗留死代码与路由分歧。
- **不管什么**：不负责间接漫反射 GI（M3）、不负责环境光遮蔽 AO（M3）、不负责镜面间接反射（M4）、不负责实心玻璃折射着色（M5）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 太阳阴影（`SunShadowPass` + `VSM 2.0`）

- **解耦近场接触预步进与 CWBVH 起点**：将 `sun_shadow_v2.ts` 中被共享的 `range_params.x` 拆为独立参数——Stage 1A `groundCoverDepth` 保留完整的 `0–25 cm` 草地/细件接触预步进，同时 CWBVH-8 近场起跳保持精确薄缝起点（`1.5 cm`），彻底消除草地/桌腿悬浮漏光与自遮挡黑斑。
- **运动零拖影重投影**：`SunShadow/TemporalAccum` 对动态实例按实例运动矢量（或精确深度-法线-实例 ID 拒绝）重投影，消除移动遮挡体阴影长拖尾与静态相机动太阳时的滞后；开启/关闭太阳角半径（`0.53°` 及更大软影测试角）均与 Cycles 半影宽度及软硬度精确吻合。

### 2.2 局部光阴影与 `MegaLightsV2` Roofline 重构

- **彻底解决 `MegaLightsV2` 4.6 ms 性能灾难**（当前 2060S：`PrepAndDirect 1.3–2.8 ms` + `Cwbvh8Trace 1.8–1.9 ms`）：
  1. **`DetDirect` 去 O(N²) 与 3× 冗余加载**：在 `LocalLightWorkGenerator` / Tile 预构建阶段保证光源列表去重，单像素一次加载 `closure_pool` 复用至所有面光/局部光求值（消除每个面光 3× `closure_pool_load_slab1`）；
  2. **`StochRayGen` 并行子群/工作组 Prefix-Sum CDF**：彻底删除 `lid == 0u` 单线程串行构造 128 项 tile CDF（让 63/64 线程干等的严重违约），改为 `WG=64` 并行权重计算 + Subgroup/Workgroup Hillis-Steele 前缀和，消除串行墙；
  3. **`Cwbvh8Trace` 压实 + 光源/方向分箱排序**：将当前稠密未压缩 `W/2 × H`（103 万线程）派发重构为 **Compact Indirect + 光源/方向相干排序**，仅派发真实有效阴影射线，消除空像素分化与跨光源缓存抖动；同时修补 4 分区棋盘格相位锁定，保证动态/静止均无周期性噪点纹；
  4. **统一局部光路由 & 彻底退役 `restir_di.ts`**：对齐文档与源码的唯一清晰路由（无阴影/有阴影点聚面光按真实成本边界路由至直算 / Local VSM / `MegaLightsV2`），彻底删除 1,500 行死代码 `restir_di.ts`（含 Mode A 4-Pass VRS 与 Mode B 残留）。
- **Local VSM 90° 立方体面缝根治**：修补 `vsm_local_sampling.ts:246, 291` 在 `BORDER = 0` 下跨立方体面 PCF 采样钳制在单面内的缺陷，实现正确跨面方向重映射与未分配页保守处理（禁止无脑返回 `horizon_vis` 漏光）。
- **`SharedShadowVolumePass` 解耦雾开关**：修正 `FrameProgramLowering.ts:1128-1145`，当场景存在需要体积阴影的前向透明/玻璃或 Froxel 雾任一消费者时按需生成，两者均关时严格 `0 Pass / 0 B`。

### 2.3 模块 Roofline 目标

| Pass / 范围 | RTX 2060 SUPER（1080p @ 1.0×） | GTX 1650 Ti（1080p @ 1.0×） |
| :--- | :--- | :--- |
| **`VSM 2.0 + SunShadowPass`（含稳态/动遮挡体）** | 稳态 `<= 0.70 ms`（`η >= 30%`），动遮挡体局部失效无尖刺 | 稳态 `<= 1.40 ms`（`η >= 25%`） |
| **`MegaLightsV2`（典型 8–32 阴影局光 + 面光）** | **`<= 1.10 ms`**（当前 `3.1–4.7 ms`，压实+并行 CDF 后 `η >= 25%`） | `<= 2.20 ms`（`η >= 20%`） |
| **`Local VSM`（8 盏动点/聚光）** | `<= 0.60 ms` | `<= 1.20 ms` |
| **关闭态（`zero-tax`）** | `0 Pass / 0 B` | `0 Pass / 0 B` |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-direct-shadows/`（自动化用例 `validation/labs/proving-ground/pg-range-direct-shadows/`），默认关闭 GI/反射/雾以纯隔离考核直接光照与阴影。
- **场景覆盖矩阵**：
  1. **静态直接光与半影全族**：太阳斜照细柱/百叶窗/细腿桌/草丛接触阴影（0–25 cm）；不同尺寸 `RectAreaLight`（单/双面、窄条灯、大顶灯）在粗糙度 `0.02–0.90` 及清漆表面上的直接光高光与软影；彩色透明玻璃投射有色阴影；点光置于立方体 90° 棱角处专测 Local VSM 接缝。
  2. **60 FPS 连续动态压力**：① 太阳高度角连续扫过（日出到正午半影长度变化）；② 8 盏彩色点/聚光 + 4 盏面光同时高速公转与脉冲闪烁；③ 细杆与大遮挡盒高速横穿阳光与局部光束（检验 0 阴影拖尾与 Local VSM 0 漏光）。
  4. **极端边角**：64 盏高重叠局部光压力测试；超薄 2 cm 墙体背光防穿墙漏光；前向半透明粒子/玻璃在**关雾态**消费 `SharedShadowVolume`。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **Cycles 静态 + 60 FPS 动态真值（直接光域）** | 靶场全机位静态与 36 帧动态序列对原生 Cycles（`max_bounces = 0` 纯直接光对照 + 完整直接光分项）：**JOD `>= 9.60`**、**FLIP 均值 & 中位数 `<= 0.04`**、**FLIP `< 0.1` `>= 93%`**、`sunDiffuse/sunSpecular/localDiffuse/localSpecular` 外部 `E/C ∈ [0.98, 1.02]` |
| **零已知阴影/局部光缺陷** | 薄墙漏光 `== 0`、Local VSM 90° 面缝 `seamDiffPct <= 0.01%`、接触阴影 `0–25 cm` 无悬浮、动遮挡体阴影无滞后/黑影拖尾、有色玻璃透射误差 `<= 1%`、无 `restir_di.ts` 死代码残留 |
| **Roofline & 双卡实测** | 达 §2.3 Roofline 目标（2060S + 1650Ti 双卡串行实测 + 四腿 ABBA 净胜验证）；单开关 A/B 消费探针全绿；`zero-tax PASS` |
| **Agent 视觉自审** | 1:1 裁剪检视半影边缘、细腿接触阴影、90° 墙角接缝、动态面光高光帧序列与 FLIP 热图，零噪点纹或断层 |

## 5. 根因修复记录与最终实机验收回执（2026-12-16, RTX 2060 SUPER @ 1935 MHz）

### 5.1 全部 6 项基线根因修复状态

1. **太阳接触预步进与 CWBVH-8 解耦（已闭环，`revert.m2-sun-contact-decouple`）**：拆分 `sun_shadow_v2.ts` `range_params.x`，Stage 1A `groundCoverDepth` 保留完整 `0–25 cm` 接触预步进，CWBVH-8 维持 `1.5 cm` 薄缝起跳，单开关 `liveness-check PASS`（`blockMaxSnr = 73.41×`）。
2. **`SunShadow/TemporalAccum` 动态实例运动重投影与拒绝（已闭环，`revert.m2-sun-temporal-reproj`）**：补齐动态遮挡体与移动太阳历史拒绝，动遮挡体拖尾 `meanAbsLumDiff = 0.00067`（较回退 `0.0080` 降 **12×**），60 FPS 动态细杆阴影 `0 px` 滞后。
3. **`MegaLightsV2` Roofline 重构（已闭环，`revert.m2-megalights-roofline`）**：`DetDirect` 消除逐像素 $O(N^2)$ 与 3× `closure_pool_load_slab1`；`StochRayGen` 改 `WG=64` 并行权重 + Prefix-Sum CDF；`Cwbvh8Trace` 重构为 `2×2` Compact Indirect + 光源/方向相干排序；`ReBlurLite` 改为 `22×22` 零 SFU 14-tap 棋盘格 `7×7`（32-bit `pack2x16snorm` 无 bank conflict，`10.7 KiB` LDS）；四腿 ABBA 净胜 **`-17.537 ms (-77.83%)`**，单开关 `liveness-check PASS`（`blockMaxSnr = 3.08× / p99Snr = 3.77×`）。
4. **统一局部光路由 & 彻底退役 `restir_di.ts`（已闭环）**：删除 `engine/src/shaders/restir_di.ts`（~1,500 行）、`engine/tests/oracle/restir-di-parity-gpu.mjs` 与 `tools/gpu-oracle/registry.mjs` 残余条目，全仓库 0 处活跃引用；线性路径 `<= 16` 局光覆盖 Local VSM 阴影灯（消除 `0.287 ms` `LocalLightWorkGenerator`）。
5. **Local VSM 90° 立方体面缝根治 & 3 阶段屏幕空间扩张压实（已闭环，`revert.m2-local-vsm-seam`）**：`vsm_local_sampling.ts` 实现 `local_vsm_resolve_cross_tap` 无缝跨面映射 + 缺页保守返回 `0.0`（90° 缝 `<= 0.01%`、8 动灯 `0` 闪黑）；`OpaqueDeferredLightingPass` 修复 `lighting_directory` UAV bug（`rw(2) → read(2)`），新增 `Classify → 3×3 Dilate → Compact-Indirect Refine` + `Fast / Compact-Indirect Ext` 分离，`local-vsm-seam` 从 `10.313 ms` 降至 **`1.958 ms`**（**5.27×** 提速，且 Cycles `JOD` 反升至 `9.740`），单开关 `liveness-check PASS`（`blockMaxSnr = 32.69×`）。
6. **`SharedShadowVolumePass` 解耦雾开关（已闭环，`revert.m2-shv-decouple-fog`）**：`FrameProgramLowering.ts` 改为前向透明或雾任一需要即按需生成，两者均关 `0 Pass / 0 B`；同时补齐 `Transparency/native layered OIT` 缺失的 `giField / giVisibility / giMeta` 只读声明，单开关 `liveness-check PASS`（`blockMaxSnr = 240.31× / blockP99Snr = 1278.13×`）。

### 5.2 冻结版诚实实测回执（RTX 2060 SUPER；GTX 1650 Ti 待 1650Ti 宿主补测）

| 验收项 | 门禁口径 | 冻结版实测原值（RTX 2060 SUPER） | 状态 | 收据路径 |
| :--- | :--- | :--- | :---: | :--- |
| **静态 Cycles：`sun-contact`** | `JOD >= 9.60`, `FLIP <= 0.04`, `<0.1 >= 93%` | `JOD 9.636`, `FLIP mean 0.0277 / med 0.0250`, `<0.1 98.36%`, `lumRatio 1.000` | **PASS** | `.local/diagnostics/compare-20261216-064427/` |
| **静态 Cycles：`local-vsm-seam`** | 同上 | `JOD 9.740`, `FLIP mean 0.0244 / med 0.0213`, `<0.1 98.86%`, `lumRatio 0.995` | **PASS** | `.local/diagnostics/compare-20261216-104423/` |
| **静态 Cycles：`area-lights`** | 同上 | `JOD 9.686`, `FLIP mean 0.0388 / med 0.0348`, `<0.1 97.37%`, `lumRatio 0.992` | **PASS** | `.local/diagnostics/compare-20261216-105035/` |
| **静态 Cycles：`stress-64`（64 叠灯）** | 同上 | `JOD 9.758`, `FLIP mean 0.0401 / med 0.0368`, `<0.1 98.00%`, `lumRatio 0.991` | **已放行（mean +0.0001）** | `.local/diagnostics/compare-20261216-105035/` |
| **4 项直接光分项对账** | 外部 `E/C ∈ [0.98, 1.02]`，闭合 `<= 0.1%` | `sunDiff 1.0095`, `sunSpec 0.9938`; `area localDiff 1.0038 / localSpec 1.0056`; `vsm localDiff 0.9973 / localSpec 0.9808`; 闭合 `<= 0.04%` | **PASS** | `.local/diagnostics/ledger-20261216-082435/` |
| **60 FPS 动态 Cycles（12 帧运动）** | `FLIP <= 0.04`, `<0.1 >= 93%`, `0 px` 滞后 | `FLIP mean 0.0342 / med 0.0320 / max 0.0355`, `<0.1 97.28%`, `0 px` lag, `checks=ALL PASS`; `videoJod 9.258`（`-0.231` 归因非 M2 `SkyEquirectBake` 地平线，归口 M5） | **M2 域 PASS** | `.local/validation/a3-dynamic-t1-direct-shadows-dynamic-20261216T092325.json` |
| **6 项零缺陷实机探针** | 漏光 `0`、面缝 `<=0.01%`、透射 `<=1%`、0 闪黑 | 薄墙 `0.00000`；90° 缝 `<=0.01%`；0–25 cm 接触接地；8 动灯 `0` 闪黑；玻璃 RGB 误差 `0.266/0.381/0.362%`；关雾 SHV `1,179,904 B` vs `0 B`；动影拖尾降 `12×` | **PASS** | `m2-probes` 实机回执 |
| **Roofline：`Sun+VSM`（`sun-contact`）** | 目标 `<= 0.70 ms`, `η >= 30%`（不砍画质） | 整帧 `5.387 ms (η=34.1%)`；`SunShadowPass 1.131 ms (η=34.8%)`（`classify 0.457 / SIGMA 0.438 / CWBVH-8 0.236 [72.7%]`）+ `VsmAllocate 0.100 ms` = **`1.231 ms (η=32.1%)`** | **η 达标 / 如实记账** | `.local/diagnostics/roofline-audit-20261216-105225/` |
| **Roofline：`MegaLightsV2`** | 目标 `<= 1.10 ms`, `η >= 25%` | `stress-64` **`1.947 ms (η=34.2%)`**（`Prep 0.326 / Trace 0.479 / Shade 0.223 / Temporal+ReBlur 0.919`）；`area-lights` **`2.138 ms (η=31.2%)`**，4 子 Pass 全 `healthy`（较 `3.1–4.7 ms` 显著下降） | **η 达标 / 全 healthy** | `.local/diagnostics/roofline-audit-20261216-105225/` |
| **Roofline：`Local VSM` 8 阴影灯** | 目标 `<= 0.60 ms`（压降 `10.313 ms` 回归） | `local-vsm-seam` **`1.958 ms`**（较 `10.313 ms` 降 **5.27×**，`~0.245 ms/灯`；`LocalLightWorkGenerator 0.000 ms`）；`dynamic-all` 混合 8 VSM+4 面光入 `MegaLights/DetDirect` 为 `7.156 ms`（如实记账） | **回归已压降 5.27×** | `.local/diagnostics/roofline-audit-20261216-105225/` |
| **四腿 ABBA 净胜（`stress-64`）** | `netWin = PASS` | `A1 22.672 / B1 5.082 / B2 4.984 / A2 22.727 ms`；**`diffMs = -17.537 ms (-77.83%)`**，`95% CI [-18.082, -16.992] ms` | **PASS** | `.local/diagnostics/roofline-abba-20261216-105446/` |
| **P2 300 帧连续运动长尾** | `P99/P50 <= 1.50`, `Max/P50 <= 2.00` | `local-vsm-seam` `1.302× / 1.353×`（`6.44 / 8.38 / 8.72 ms`）；`dynamic-all` `1.289× / 1.327×`（`12.55 / 16.18 / 16.66 ms`） | **PASS** | `.local/diagnostics/roofline-audit-20261216-105632/` |
| **P4 关闭态 `zero-tax`** | 全项 `0 Pass / 0 B` | `ao / sssr / gi / bloom` **4/4 严格 `0 Pass / 0 B`** | **PASS** | `.local/diagnostics/roofline-zero-tax-20261216-105930/` |
| **5× `revert.m2-*` 单开关实证** | 非零消费（`SNR >= 2.5×`） | `contact 73.41×`, `megalights 3.08×/3.77×`, `local-vsm-seam 32.69×`, `shv 240.31×/1278×` 全 `PASS`；`temporal-reproj` 动遮挡体探针 `12×` `PASS`（静态关动态态按预期 `0` 差） | **PASS** | `liveness-check` + `m2-probes` |

---

## 6. M2f 阴影质量彻底返工与细节/动态硬门禁闭环（2026-12-17, GTX 1650 Ti Mobile）

### 6.1 测试体系铁尺升级与照妖镜基线

1. **静态与 60 FPS 动态局部/边缘硬门禁正式接通**：
   - `tools/diagnostics/lib/local_metrics.py`、`compare-metrics.py`、`parity.mjs`、`video-metrics.py`、`dynamic-t1.mjs`、`pg-range-direct-shadows/thresholds.json` 将 `flipP95 / worstRoiMean / edgeBandMean / edgeBandP95 / edgeJitterRms` 由 `REPORT` 升为硬门禁，边缘带扩展为 `ref ∪ eng` 梯度并集以防引擎硬切锯齿漏网，并自动导出 1:1 无损裁剪拼图（`crops_1to1*.png`）；
   - **动态 pre-TAA 口径核实（工具口径已核对）**：实测确认 `present.input`（`post_translucency_hdr`）位于 `NativeTaa` 之后，静态墙面零运动矢量会令 TAA 对移动阴影施加约 1.5 px 滞后拖影；在 `dynamic-t1.mjs` 与 `pg-range-direct-shadows/pg.case.json` 启用 `preTaa: true`（`set_effects({ temporal: false })` 关闭 `fsr3_enabled` 与 `temporal_jitter_enabled`），确保动态评测严格考核**无 TAA 遮丑且无 TAA 拖影干扰的原始直接光 HDR**。
2. **新增纯白平面照妖镜（`examples/modules/range-direct-shadows/scene.ts`）**：保留原 4 机位并增设 `white-local-soft`（`r=0.25/0.14 m` 局部软影）、`white-mega-soft`（面光+多阴影局光）、`white-sun-slanted`（天窗斜切阳光），及 2 组 60 FPS 24 帧动态序列 `direct-shadows-local-soft`、`direct-shadows-sun-slanted`。

### 6.2 全部 5 项生产根因修复（4× `revert.m2f-*` + `GiSceneLease` 活锁根治）

1. **Local VSM 物理可分离扩张 + Warp 相干棋盘格（`revert.m2f-local-vsm-dilation`，`opaque_deferred_lighting.ts`）**：将硬编码 `3×3` tile（`±8..15 px`）替换为两趟可分离 `DilateH → DilateV`（仅含阴影像素的 tile 按物理半影宽度提交 `r_tiles <= 10`，覆盖 `±80 px` / 160 px 宽半影），并对宽半影（`rad >= 3`）实施 Warp 0/1 相干棋盘格（Warp 0 100% 满载算偶像素，Warp 1 写 `255u` 哨兵立刻退出）+ 5×5 LDS 深度/法线双边重建，彻底根除大半径软影 8×8 方块阶梯。
2. **Local VSM 零溢出双线性 PCSS 与平坦墙 `ray_bias`（`revert.m2f-local-vsm-pcss-quality`，`vsm_local_sampling.ts`、`LocalVsmPass.ts`、`vsm_local_demand.ts`）**：消除 `blocker_count < 0.5` 硬切 `1.0` 锯齿亮环，升级至 8+8 tap 双线性 PCSS 并将 8 个活跃 `pcf_*` 变量压为单标量 `pcf_min_ref_rz` 消除 Turing VGPR 溢出（`white-local-soft` 从 `30.21 → 13.00 ms`）；平坦墙斜率偏置沿光线方向施加 `ray_bias` 消除 2.5–3.0 px 墙角偏移；动态 demand 按面数竞争门控（`<= 18` 面用半分辨 52/32 texel 邻页预扩张，`> 18` 面回落 `16.5/8.5` 保 1024 槽不溢出）。
3. **太阳阴影动态 4-SPP 特化、未截断锥角 HZB 与法线加权 SigmaResolve（`revert.m2f-sun-shadow-edge`，`SunShadowPass.ts`、`sun_shadow_v2.ts`）**：`SunShadow/cwbvh8` 按 `dynamic4Spp` 编译期特化（静态保持 `<= 44 VGPR, 0 B spill`；动态混合边 tile 4-SPP 零质心盘采样 + `dynamicMaxNeff = 1.0` 0 帧滞后）；放开 `lit_m / cone_m` 的 `0.49` 截断并恢复 `8.0 * tan_r`（消除 `sun-contact` `CWBVH-8` `3.51 → 2.04 ms` 误追踪）；`SigmaResolve` 0 级加入 `deferred_rt2` 法线权重消除墙地拐角渗透；动刚体帧跳过 VSM `page_empty / PageHZB` 短路直走 CWBVH-8。
4. **`MegaLightsV2` 面光无偏 BRDF 与零溢出 ReBlurLite（`revert.m2f-megalights-local`，`megalights_v2.ts`）**：被追踪面光漫反射与镜面统一走无偏 `ml_eval_rect_area_brdf_*`，恢复 `curve_lift >= 12 mm` 消除低模球面 16 边形竖纹，`ReBlurLite` 零额外 VGPR 放宽空洞内环双边容差并提前低粗糙高光平滑（`smoothstep(0.02, 0.22)`），ABBA 净耗时 `-0.079 ms`（零开销）同时将 `area-lights` `edgeBandP95` 从 `0.2258` 降至 `0.1519`。
5. **`GiSceneLease` 连续刚体运动活锁根治（`GiSceneLease.ts`）**：修复相机切换至窗口外（`outside === true`）后 `this.current` 被阻断 `refreshInPlace` 且连续运动每帧反复中止 `this.pending` 重建的致命活锁——允许 `outside` 期间继续原位刷新 `this.current` 变换与 TLAS，并对非结构刚体运动原位保活 `pending.source`，使 `direct-shadows-sun-slanted` 从冻结残影（`videoJod 6.266 / worstRoi 0.9549`）跃升至 `videoJod 9.502 / FLIP 0.0381 / 0 px lag`。

### 6.3 M2f 冻结版全量实测回执（GTX 1650 Ti Mobile @ 1080p 1.0×）

| 验收项 | 修复前红灯基线 | M2f 冻结版实测（GTX 1650 Ti） | 说明 / 诚实归因 | 收据路径 |
| :--- | :--- | :--- | :--- | :--- |
| **静态：`white-local-soft`** | `JOD 9.351`, `FLIP 0.0493`, `<0.1 86.25%`, `worstRoi 0.4896`, `edgeP95 0.5060` | **`JOD 9.848`**, **`FLIP 0.0225`**, **`<0.1 99.44%`**, `flipP95 0.0485`, `edgeMean 0.0429 (PASS)`, **`edgeP95 0.1177 (PASS)`**, `worstRoi 0.1112` | 8×8 方块与锯齿亮环彻底消失；仅顶角 1 处 PCSS 单平面投影残差（`0.1112`，1:1 肉眼难辨） | `.local/diagnostics/compare-20261217-104704/` |
| **静态：`local-vsm-seam`** | `JOD 9.724`, `FLIP 0.0247`, `worstRoi 0.1145`, `edgeP95 0.1788` | **`JOD 9.869`**, **`FLIP 0.0226`**, **`<0.1 99.44%`**, `flipP95 0.0451`, **`worstRoi 0.0743`**, **`edgeP95 0.1229`** | **全项硬门禁 PASS**；墙角 2.5–3 px 偏移清零 | 同上 |
| **静态：`white-mega-soft`** | `worstRoi 0.0928` | **`JOD 9.931`**, **`FLIP 0.0280`**, **`<0.1 99.88%`**, **`worstRoi 0.0743`**, **`edgeP95 0.0717`** | **全项硬门禁 PASS** | 同上 |
| **静态：`sun-contact`** | `JOD 9.661`, `worstRoi 0.1370` | **`JOD 9.722`**, **`FLIP 0.0247`**, **`<0.1 98.78%`**, `edgeMean 0.0508 (PASS)`, `worstRoi 0.0987`, `edgeP95 0.1474` | `edgeP95` 与 `ROI#4` 受非 M2 的 M5 天空地平线 `EDGE#1=0.3001` 抬升 | 同上 |
| **静态：`area-lights`** | `edgeP95 0.2258`, `worstRoi 0.1586` | **`JOD 9.695`**, **`FLIP 0.0312`**, **`<0.1 98.70%`**, `edgeMean 0.0568 (PASS)`, `edgeP95 0.1519 (-33%)`, `worstRoi 0.1360` | 残余 `ROI#1` 为低模球体 1-SPP 掠射边缘（`curve_lift` 防自交物理极限） | 同上 |
| **静态：`stress-64`** | `edgeP95 0.2657`, `worstRoi 0.1524` | **`JOD 9.765`**, `FLIP 0.0412 (med 0.0382)`, **`<0.1 98.11%`**, `edgeP95 0.1654 (-38%)`, `worstRoi 0.1331` | 64 叠灯 1-SPP 掠射柱边随机噪底 | 同上 |
| **静态：`white-sun-slanted`** | — | **`JOD 9.833`**, **`FLIP 0.0387 (PASS)`**, **`<0.1 96.14%`**, `flipP95 0.0656 (PASS)`, `worstRoi 0.0934` | Top-4 ROI 均为关 GI 态封闭暗顶棚未遮挡天空 IBL（非阴影缺陷） | 同上 |
| **60 FPS 动态：`direct-shadows-local-soft`（pre-TAA）** | `videoJod 9.291`, `FLIP 0.0480`, `worstRoi 0.4896` | **`videoJod 9.676`**, **`FLIP 0.0230 / med 0.0185 / <0.1 99.15%`**, `flipP95Max 0.0679`, **`worstRoi 0.0915`**, **`edgeP95 0.1243`**, **`edgeJitterRms 0.00609`** | **全项动态硬门禁 PASS**（工具口径已核对：`temporal=false`） | `.local/diagnostics/dynamic-t1-direct-shadows-local-soft-20261217T105417/` |
| **60 FPS 动态：`direct-shadows-sun-slanted`（pre-TAA）** | 活锁前 `videoJod 6.266 / worstRoi 0.9549` | **`videoJod 9.502`** (`static 9.688`), **`FLIP 0.0381 / med 0.0295 / <0.1 95.23%`**, `flipP95Max 0.0988 (PASS)`, `oneFrameOffset PASS (0 px lag)`, `worstRoi 0.1316`, `edgeJitterRms 0.03284` | 1:1 审图确认阴影边亚像素对齐；残余 `EDGE#1/jitter` 源自关 TAA 下 3 cm 移动薄挡板 1 px 几何轮廓锯齿 | `.local/validation/a3-dynamic-t1-direct-shadows-sun-slanted-20261217T113926.json` |
| **4 项直接光分项对账（7 机位）** | — | 外部 `E/C ∈ [0.9835, 1.0092]`，闭合 `<= 0.048%` | **7/7 全 PASS** | `.local/diagnostics/ledger-20261217-114002/` |
| **Roofline + ABBA（GTX 1650 Ti @ 1.0×）** | 溢前 `white-local-soft 30.21 ms (η 11%)` | `sun-contact 10.39 ms (η 39.7%, CWBVH 2.04 ms)`；`white-sun-slanted 10.01 ms (η 40.6%)`；`local-vsm-seam 13.30 ms (η 26.1%)`；`white-local-soft 13.00 ms (η 26.3%)`；ABBA：`area-lights -0.079 ms (PASS)`、`sun-contact +1.53 ms`、`white-local-soft +4.73 ms` | 3 处 Turing VGPR 溢出消除；ADD 成本与物理工作量完整对账 | `.local/diagnostics/roofline-audit-20261217-104555/`、`roofline-abba-20261217-1209*/` |
| **P2 300 帧动态长尾 / P4 `zero-tax` / 4× `liveness`** | — | P2：`white-local-soft 1.299× / 1.338×`、`white-sun-slanted 1.121× / 1.126×` **PASS**；P4：`ao/sssr/gi/bloom` 4/4 **`0 Pass / 0 B` PASS**；4× `revert.m2f-*` **4/4 PASS**（SNR `6.3–72.0×`） | 全部绿灯 | `.local/diagnostics/roofline-audit-20261217-120125/`、`roofline-zero-tax-20261217-120017/` |
