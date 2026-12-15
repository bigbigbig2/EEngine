---
id: modules/m2-direct-lighting-shadows
state: current
verifies:
  files:
    - engine/src/render/lighting/SunShadowPass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/vsm/LocalVsmDirector.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/render/lighting/SharedShadowVolumePass.ts
    - engine/src/shaders/restir_di.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# M2 · 直接光照与阴影（VSM 2.0 + SunShadow + MegaLightsV2）

> **前置依赖**：M0、M1 `DONE`。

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

## 5. 当前源码真实差距与待修根因清单

1. **`[基线待修 Bug]` `sun_shadow_v2.ts` 共享 `range_params.x` 压塌草地接触阴影**：`engine/src/shaders/lighting/sun_shadow_v2.ts:53, 665, 858` 将 `SUN_SHADOW_V2_DEFAULT_CWBVH_START_M` 改为 `0.015` 复用了 `range_params.x`，把 Stage 1A `groundCoverDepth` 0–25 cm 预步进一并缩成了 `1.5 cm`。
2. **`MegaLightsV2` 严重偏离 Roofline（合计 3.1–4.7 ms）**：
   - `megalights_v2.ts:736-747` `DetDirect` 逐像素 $O(N^2)$ 去重，且每个面光重复加载 `closure_pool_load_slab1` 达 3 次；
   - `megalights_v2.ts:934-1011` `StochRayGen` 仅 `lid == 0u` 单线程串行构造 128 项 tile CDF，63/64 线程空等；
   - `Cwbvh8Trace` 派发未压缩、未排序的稠密 `W/2 × H`（103 万线程）网格，空像素与跨光源分化严重。
3. **局部光路由阈值矛盾 & 1,500 行 `restir_di.ts` 未退役**：`engine/src/shaders/restir_di.ts:34` 实为 `RESTIR_DI_DIRECT_MAX_LIGHTS = 8`（非注释声称的 `2`），`9..16` 无阴影局部光仍走旧 4-Pass Mode A VRS，且文件残留全部 Mode B 死代码。
4. **Local VSM 90° 立方体面缝**：`vsm_local_sampling.ts:246, 291` 在 `BORDER = 0` 下跨面 PCF 仍钳制在单 cube face 内，落入未分配页时返回 `horizon_vis` 引发漏光。
5. **`SharedShadowVolumePass` 漏接前向透明**：`FrameProgramLowering.ts:1128-1145` 仅在开启 Froxel 雾阴影时创建，关雾时透明层拿不到阴影体。
6. **`SunShadow/TemporalAccum` 缺动态实例运动重投影**：动态遮挡体或移动太阳时易留拖尾。
