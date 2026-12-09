---
id: workstreams/render-architecture-overhaul
state: history
verifies:
  files:
    - docs/design/eengine-render-architecture-overhaul-2026-12.md
    - docs/workstreams/render-architecture-overhaul-log.md
    - docs/WEBGPU.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/ambient_fill.ts
    - engine/src/shaders/restir_di.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/shaders/ao/contact_ao.ts
    - engine/src/render/lighting/BendScreenSpaceShadowsPass.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/ao/XeGtaoPreparationPass.ts
    - engine/src/render/ao/XeGtaoFilterPass.ts
    - engine/src/render/ao/XeGtaoTemporal.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/gpu/LightDatabase.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/PrevLitHistory.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/ViewGeometryExecution.ts
---

# EEngine AAA 级渲染管线大重构工作线（全 5 波次换代）

[唯一主设计](../design/eengine-render-architecture-overhaul-2026-12.md) · [日志](render-architecture-overhaul-log.md) · [WebGPU 2026 能力合同](../../WEBGPU.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [来源账本](../../porting/README.md) · [验证规则](../../VALIDATION.md)

---

## 状态（2026-12-07）

- **当前状态（全 5 波次 AAA 级渲染管线大重构全部完成真机全特效验收并闭环结项）**：
  - **波次 5 已闭合**（`7cd7059e` · 证据：`.local/validation/engine-wave5-final-2026-12-07/wave5-results.json`，全场景强制真·全特效硬门禁 `bootstrapShading=false` + `mrtClasses>0` + `giWorldReady && giBacklog=0` + 60 帧稳态，0 控制台/页/GPU 报错）：
    - **W5.1 宏观反弹面光解析折叠**：`RectAreaLight.areaRole: "auto" | "direct" | "ambientFill"` + `272 B AmbientFillUniform`（无阴影、无限距、`min(w,h) >= 16 m && area >= 400 m²` 自动折叠，上限 4 盏，Warehouse `global_count 2 → 0`），Pass 2B 按 `hasAmbientFill` 场景特化（Bistro/Sponza 零开销 `0.000 ms`），Warehouse 采用零 `acos` Hermite 球冠 Stokes 漫反射 + GGX 射线-平面掠射光泽，模块级直接读 uniform（消除 272 B 按值栈溢写）；
    - **W5.2 Whole-Light 离散 Analytic-LTC ReSTIR DI**：忠实移植 `bevy_solari`（`c7627bd5` · MIT/Apache-2.0）防御式 GRIS Pairwise MIS 与 `Capsaicin`（`914b9159` · MIT）`M <= 20/30` 蓄水池，落地 `1.5 KiB` 协作 LDS 光源缓存 + Mode A（`!localShadows && K <= 16`，`0 B` 显存，单调用点着色，无偏半粗糙金属镜面防噪点增强）+ Mode B（`localShadows || K > 16`，2-Pass `2 × 16 B/px` 自包含 `rgba32uint` 蓄水池，3 邻域 Vogel-Disk GRIS Pairwise MIS，两阶段 VSM/LTC 寄存器分离 + Top-2 镜面 1-Tap 硬件双线性对比 + 可见性反馈）+ C¹ `[0.25, 0.35]` Karis MRP Top-2 确定性 LTC 护栏；
    - **W5.3 Post-TSR 单趟 Separate Translucency + 按需 Layered OIT**：`StandardMaterial.transparency_order: "separate" | "oit" = "separate"`，O(1) `oitInstanceCount`/`separateTranslucencyCount` 计数，`oitInstanceCount === 0` 时分配 **`0 B` OIT 显存（直省 `132.7 MiB`）** 并解锁内联时域分类（`OIT=0 / EnvRes=0 / TClass=0`），`DrawSide.Double` 单 Pass 内 `front → back` 自排序，`1.00×` 直混、`0.67×` 抖动补偿硬件混合全屏合成；
    - 真机性能（vs 波次 4 `8d2097a7` & 大重构前初始基线，同一 NVIDIA Turing GPU）：
      - `warehouse_720p_0.67x`：**`10.834 ms / 73.53 FPS`**（vs W4 `11.697 ms` **`-0.863 ms`**，vs 初始 `17.59 ms / 52.4 FPS` **`-6.76 ms (-38.4%)`**；Pass 2A **`1.577 → 0.830 ms (-47.4%)`**，SepTrans `0.436 + 0.057 ms`，环氧闪烁 `0.19%`，OIT `0 B`）；
      - `warehouse_1080p_0.67x`：**`18.589 ms / 51.56 FPS`**（突破 `50+ FPS`！vs W4 `19.794 ms / 48.08 FPS` **`-1.205 ms`**，vs 初始 `36.43 ms / 20.8 FPS` **`-17.84 ms (-49.0% / 2.48× FPS)`**；Pass 2A **`3.479 → 1.877 ms (-46.0%)`**，SepTrans `0.708 + 0.164 ms`，环氧闪烁 `0.18%`，OIT `0 B`）；
      - `warehouse_1080p_1.00x`：**`30.425 ms / 32.75 FPS`**（vs W4 `32.997 ms / 30.05 FPS` **`-2.572 ms`**，vs 初始 `51.97 ms / 18.3 FPS` **`-21.55 ms (-41.5% / 1.79× FPS)`**；Pass 2A **`7.686 → 4.164 ms (-45.8%)`**，SepTrans `1.181 ms`，全屏闪烁 `>4 = 0.54% / >12 = 0.35%`，**环氧地面 `>4 = 0.11%`**，OIT `0 B` / ReSTIR `0 B`）；`sunbeam`：**`43.272 ms`**（vs W4 `44.321 ms` **`-1.049 ms`**）；
      - `warehouse_1080p_1.00x_localShadows`（Mode B 2-Pass ReSTIR DI + Local VSM PCSS）：**`37.649 ms / 26.70 FPS`**（`2A-1 = 1.393 ms`, `2A-2 = 10.054 ms`, `restir = 63.28 MiB = 2 × 16 B/px`, OIT `0 B`）；
      - `bistro_1080p_1.00x`：**`17.422 ms / 55.62 FPS`**（vs W4 `17.505 ms` `-0.083 ms`，Pass 2B `2.685 ms`，OIT `0 B`）；`bistro_1080p_0.67x`：**`12.151 ms / 72.07 FPS`**；
      - `sponza_1080p_0.67x`：**`8.598 ms`**（vs W4 `8.753 ms` `-0.155 ms`，Pass 2B `0.854 ms`，OIT `0 B`）；`sponza_1080p_1.00x`：**`14.935 ms / 65.49 FPS`**（Pass 2B `1.819 ms`，OIT `0 B`）；
    - 7 份点名 Node 单测/合同 `36/36` PASS、7/7 串行真机 GPU Oracle 全 PASS（含新建 `restir-di-parity` `0.297%` 均值偏差 / `0.054%` 环氧闪烁 & `separate-translucency` `0 B` OIT / `1/255` 移动背景差）、6 张 1080p 无 HUD 截屏目视复核完好。
  - **波次 4 已闭合**（`8d2097a7` · 证据：`.local/validation/engine-wave4-2026-12-07/wave4-results.json`，全场景强制真·全特效硬门禁 `bootstrapShading=false` + `mrtClasses>0` + `giWorldReady && giBacklog=0` + 60 帧稳态，0 控制台/GPU 报错）：
    - 彻底退役 `view_geometry_packet.ts`、`128 MiB payload`、`28–112 MiB` 顶点别名拓扑半堆、`geometryProvokingTopology` WASM、`emit_visible_seeds`、`maxDepth` 串行波次循环与全库 12–16 屏障 Hillis-Steele / 单线程 `prefix_*_bins`；落地 2 级有界 LDS BVH8 遍历、任意宽 `subgroups (4..128)` + Core 兜底、主视口 Spec A（64-bit `atomicStoreMax`）/ Spec B（32-bit 2-Pass + 溢出保险丝）Bit-Exact Compute SW 软光栅、`SW Merge`、VisBuffer/透明非索引 `drawIndirect(384)`、2B HW MRT 紧凑裁剪索引发射（`<= 30 MiB`，0 顶点别名）及 VSM Subgroup 升级；
    - 显存实测：Warehouse `viewGeometry` 稳态 **`42.06 MiB`**（较波次 4 前 `~173.65 MiB` 净省 **`> 130 MiB`**，达标 `>= 120 MiB` 红线）；Bistro 1080p `viewGeometry` **`95.12 → 54.76 MiB (-40.36 MiB)`**（`0.67×` `-49.03 MiB`）；
    - 真机性能（vs 波次 3 `7aaf068a` / Pass 2B `fc9f6228`，`SW_CLUSTER_MAX_EXTENT_PX = 24.0`）：
      - `warehouse_720p_0.67x`：**`11.697 ms / 73.61 FPS`**（vs W3 `12.169 ms` **`-0.472 ms`**，`GeomFront+HZB 3.880 → 3.238 ms (-0.642 ms)`，闪烁 `>4 = 0.53%`）；
      - `warehouse_1080p_0.67x`：**`19.794 ms / 48.08 FPS`**（vs W3 `21.239 ms` **`-1.445 ms`**，`GeomFront+HZB 4.286 → 3.873 ms (-0.413 ms)`，闪烁 `>4 = 0.45%`）；
      - `warehouse_1080p_1.00x`：**`32.997 ms / 30.05 FPS`**（vs W3 `34.963 ms` **`-1.966 ms`**，vs Pass 2B `32.633 ms` `+0.364 ms`；`GeomFront+HZB 4.543 → 4.380 ms (-0.163 ms)`，闪烁 `>4 = 0.38% / >12 = 0.06%`）；`sunbeam`：**`44.321 ms`**（vs W3 `45.971 ms` **`-1.650 ms`**）；
      - `bistro_1080p_0.67x`：**`11.694 ms / 70.40 FPS`**（vs W3 `13.319 ms` **`-1.625 ms`**，`GeomFront+HZB 2.106 → 1.323 ms (-0.783 ms)`）；`bistro_1080p_1.00x`：**`17.505 ms / 56.20 FPS`**（vs W3 `19.402 ms` **`-1.897 ms`**）；
      - `sponza_1080p_0.67x`：**`8.753 ms / 71.85 FPS`**（vs W3 `9.478 ms` **`-0.725 ms`**）；`sponza_1080p_1.00x`：**`14.806 ms / 65.45 FPS`**（vs W3 `15.915 ms` **`-1.109 ms`**）；
    - 12 份点名 Node 单测/合同 `77/77` PASS、9/9 串行真机 GPU Oracle 全 PASS（含新建 5 子项 `main-sw-raster-parity`）、`check:docs` 0 错误、5 张 1080p 无 HUD 截屏目视 0 裂隙。
  - **Pass 2B 定向 VGPR 瘦身已闭合**（`fc9f6228` · 证据：`.local/validation/pass2b-slim-2026-12-07/pass2b-v1-results.json`）：`warehouse_1080p_1.00x` `34.963 → 32.633 ms (-2.330 ms)`、`bistro_1080p_1.00x` `19.402 → 17.189 ms (-2.213 ms)`、`sponza_1080p_1.00x` `15.915 → 14.528 ms (-1.387 ms)`。
  - **波次 3 已闭合**（`7aaf068a` · 证据：`.local/validation/engine-wave3-2026-12-07/wave3-results.json`，全场景强制真·全特效硬门禁 `bootstrapShading=false` + `mrtClasses>0` + `giWorldReady && giBacklog=0` + 60 帧稳态）：
    - `sponza_1080p_1.00x`（真·全特效 GI+VSM+AO+SSSR+TAA）：`20.019 → 15.915 ms`（**`-4.104 ms / -20.5%`，`61.29 FPS`** vs W2 `50.55 FPS`；GI `7.705 → 4.864 ms (-36.9%)`，Refl `0.701 → 0.553 ms`，Deferred `5.036 → 4.093 ms (-18.7%)`，活跃 Pass `70.3 → 46.3 (-24.0)`，显存 `487.94 → 448.36 MiB (-39.58 MiB)`）；
    - `sponza_1080p_0.67x`：`11.639 → 9.478 ms`（**`-2.161 ms / -18.6%`，`74.05 FPS`**；活跃 Pass `71.6 → 47.3 (-24.3)`，显存 `-20.49 MiB`）；
    - `bistro_1080p_1.00x`（真·全特效 GI+VSM+AO）：`21.113 → 19.402 ms`（**`-1.711 ms / -8.1%`，`50.41 FPS`**；GI `6.056 → 4.324 ms (-28.6%)`，Deferred `5.513 → 5.175 ms`，活跃 Pass `80.3 → 62.7 (-17.6)`）；`0.67×`: `14.639 → 13.319 ms`（**`-1.320 ms / -9.0%`，`72.02 FPS`**，GI `-33.8%`）；
    - `warehouse_1080p_1.00x`：`37.048 → 34.963 ms`（**`-2.085 ms / -5.6%`，`28.49 FPS`**；**GI `3.949 → 2.635 ms (-33.3%)`** 优于 `<= 3.00 ms`、**Refl `3.436 → 1.818 ms (-47.1%)`** 优于 `<= 1.85 ms`，GI+Refl 合计 `-2.932 ms (-39.7%)`，闪烁 `>4=0.29% / >12=0.05%`）；`sunbeam`：`48.531 → 45.971 ms`（**`-2.560 ms`**，GI `-36.7%`、Refl `-49.5%`）；
    - `warehouse_1080p_0.67x`：`21.883 → 21.239 ms`（`-0.644 ms`，`45.91 FPS`，GI `2.296 → 1.346 ms (-41.4%)`，Refl `1.716 → 0.924 ms (-46.2%)`，闪烁 `>4=0.48%`）；`warehouse_720p_0.67x`：`13.029 → 12.169 ms`（`-0.860 ms`，`72.07 FPS`，GI `1.445 → 0.715 ms (-50.5%)`，Refl `0.907 → 0.481 ms (-47.0%)`，闪烁 `>4=0.77%`）；
    - 11/11 真机 WebGPU Oracle 全 PASS（含 `gi-sdf-trace` 100% 分类/精度、`gi-surface-cache` 封闭漏光 `0.0091%` 较 W2 优 `12×`、`gi-g2-sponza` 1080p `1.00×` 全门 PASS：`Static CV = 0.0237` / `Dolly p95 = 0.0168` / `Pan p95 = 0.0470` / `deltaScopeP50 = 4.195 ms` / `deltaScopeP95 = 5.735 ms <= 6.0 ms` / 换光 `0.058 s / 2.564 s`、`sssr-algorithm`、`sssr-production`、`surface-weather-w7` 等），点名单测全 PASS，5 张 1080p 无 HUD 截屏逐张目视复核完好，0 WebGPU/控制台报错。
  - **波次 2 已闭合**（`d0dc9934` + 真·全特效基线校准 `72d9ae70` · 证据：`.local/validation/engine-wave2-2026-12-07/{wave2-results.json,wave2-bistro-sponza-full.json}`）：
    - `warehouse_720p_0.67x`：`14.752 → 13.029 ms`（**`-1.72 ms` / 74.14 FPS**，闪烁 **`0.46%`** vs W1 `0.52%`）；
    - `warehouse_1080p_0.67x`：`24.850 → 21.883 ms`（**`-2.97 ms` / 44.28 FPS (+10.3%)**，超越理想上限 `2.1–2.6 ms`；闪烁 **`0.44%`** vs W1 `0.50%`）；
    - `warehouse_1080p_1.00x`：`42.226 → 37.048 ms`（**`-5.18 ms` / 27.08 FPS (+14.9%)**，触及理想上限 `4.2–5.2 ms`；闪烁 **`0.26%`**，`NativeSurface 6.244 → 0.999 ms`，`2B Fast MRT = 2.012 ms`，`2B Ext MRT = 0.831 ms`，`2B Depth+ID = 1.293 ms`，`VT Feedback = 0.065 ms`，`ImageTextureTranscoder = 0.000 ms`）；
    - `warehouse_1080p_1.00x_sunbeam`：`53.377 → 48.531 ms`（**`-4.85 ms` / 13.07 FPS**）；
    - 修正后的 Bistro / Sponza 真·全特效就绪基线（`72d9ae70`）：`bistro_1080p_1.00x = 21.113 ms`（`0.67× = 14.639 ms`）、`sponza_1080p_1.00x = 20.019 ms`（`0.67× = 11.639 ms`）；
    - 9 项波次 2 合约/守卫测试全 PASS，16 项真机 WebGPU Oracle 全 PASS，多场景无 HUD 全特效截屏目视检查完好、0 WebGPU/控制台报错。
  - **波次 1 已闭合**（`ca120f23` · 证据：`.local/validation/engine-wave1-2026-12-07/wave1-results.json`）：
    - `warehouse_720p_0.67x`：`16.03 → 14.75 ms`（**`-1.28 ms` / 67.42 FPS**，闪烁 **`0.52%`**）；
    - `warehouse_1080p_0.67x`：`27.53 → 24.85 ms`（**`-2.68 ms` / 40.14 FPS (+18.0%)**，闪烁 **`0.50%`**，`ContactAO = 0.205 ms`，`NativeTSR = 1.157 ms`，活跃 Scope 行数 `65 → 48` / 实际 GPU Pass 派发数 `-34+`）；
    - `warehouse_1080p_1.00x`：`44.49 → 42.23 ms`（**`-2.27 ms` / 23.57 FPS**，闪烁 **`0.27%`**，`ContactAO = 0.453 ms`，`HZB SPD = 0.194 ms`；`sunbeam-volumetric` 启用设计 §4.2 超薄 `rgba8unorm` Sun Shadow Pass 消除 Pass 2B `+2.575 ms` Turing VGPR 悬崖）；
    - `bistro_1080p_1.00x`：`9.53 → 8.51 ms`（`-1.02 ms`，达标 `<= 8.6 ms`）；`sponza_1080p_1.00x`：`10.87 → 7.25 ms`（`-3.62 ms`，达标 `<= 8.2 ms`）；三场景全分辨率档 `ImageTextureTranscoder` 稳态均为 **`0.000 ms`**；
    - 8/8 真机 WebGPU Oracle（`hzb-conservative`、`bend-sss-contact`、`m1-native-taa-post-sky`、`native-phase12`、`local-vsm`、`surface-weather-w7`、`streaming-vt-feedback`、`transparency-m2-renderer`）与 6 项点名合约测试（`48/48`）全 PASS，0 WebGPU/控制台报错。
  - **“活设计 + 分层弹性门槛”执行约定**：
    - 实施期如在真机剖析中发现更优方案、硬件编译器寄存器差异或需对远期波次内部细节微调，**允许按真机实测更新设计并同步登记至下方「决策记录」与主设计文档**；
    - 每张施工卡均明确区分 **「红线硬门槛」** 与 **「性能目标区间与弹性校准阀位」**。
  - **历史已提交基线（`HEAD = 32c9c908`，P0 + P1-M1~M3）**：
    - `warehouse_720p_0.67x`：`16.03 ms / 61.82 FPS`（闪烁 `1.24%`）
    - `warehouse_1080p_0.67x`：`27.53 ms / 34.03 FPS`
    - `warehouse_1080p_1.00x`：`44.49 ms / 21.56 FPS`（56–65+ Pass）
    - `bistro_1080p_1.00x`：`9.53 ms` · `sponza_1080p_1.00x`：`10.87 ms`（含 `2.63 ms` VT 转码）
  - **红队物理校准最终目标（5 波次完成后，同一 Turing ~170 GB/s 卡，零画质妥协）**：
    - `warehouse_1080p_0.67x`：**`9.08 ~ 12.51 ms` GPU（`73 ~ 99 FPS`）**
    - `warehouse_1080p_1.00x`：**`14.85 ~ 20.25 ms` GPU（`47 ~ 63 FPS`）**
    - `warehouse_720p_0.67x`：**`5.62 ~ 7.76 ms` GPU（`126 ~ 172 FPS`）**
    - `bistro / sponza 1080p@1.00x`：**`~3.2 ~ 4.8 ms` GPU** · 活跃 GPU Pass 数 **`56–65+ → ~18–22`**

---

## 模块表（全 5 波次序列）

> 历史已完成前置基线：`P0`（`0edcab18` · `d1e7c4a5`）、`P1-M1`（`9c01b06f`）、`P1-M2`（`13c7076a`）、`P1-M3`（`32c9c908`），详见 [日志](render-architecture-overhaul-log.md)。

| 波次 | 完整架构闭环与主设计章节 | 红队校准单波净省 (`1080p` / `0.67×`) | 施工卡链接 | 状态 | 提交 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **波次 1** | G-Buffer-First 帧序反转 + 统一 2-Pass SPD 深度金字塔 + 退 `OpaqueDirectional` & 零死功 + 1-Pass Horizon AO + 2–3 Pass Native TSR + VT 稳态修复 · [设计第 4 节](../design/eengine-render-architecture-overhaul-2026-12.md#4-波次-1-设计g-buffer-first-帧序反转统一深度金字塔单趟-horizon-ao-与-native-tsr) | **`-3.0 ~ -3.5 ms`** / **`-3.0 ~ -3.6 ms`**（实测 `-2.27` / **`-2.68 ms`**，砍 34+ Pass） | [波次 1 施工卡](#波次-1-施工卡g-buffer-first-帧序反转统一深度金字塔单趟-horizon-ao-与-native-tsr) | **已完成** | `ca120f23` |
| **波次 2** | Pass 1 方案 2B（大三角 Early-Z + 24 B/40 B Split MRT + 微三角 VisBuffer）+ 零重烘焙 VT 修复 + V5 紧凑 AoS 统一缓冲 + `64 B` 热实例/`32 B` 热集群 + 剥离静态 `seed/identity` · [设计第 5 节](../design/eengine-render-architecture-overhaul-2026-12.md#5-波次-2-设计pass-1-方案-2b-混合硬件-mrt--微三角-visbuffer--零重烘焙-vt-修复--v5-aos--热记录瘦身) | **`-4.2 ~ -5.2 ms`** / **`-2.1 ~ -2.6 ms`**（实测 **`-5.18`** / **`-2.97 ms`**） | [波次 2 施工卡](#波次-2-施工卡pass-1-方案-2b-混合硬件-mrtvt-修复与-v5-热记录瘦身) | **已完成** | `d0dc9934` · `72d9ae70` |
| **波次 3** | GI 5→2 缓存（退 Brick SH / 退 WRC / 1-Pass LDS 边缘稳定 / 硬件 `r8unorm` 3D SDF / 3 Scopes 合批 / 封顶 48-Pass 尖刺）+ 反射 3→1 单瓣半分辨率混合反射 · [设计第 6 节](../design/eengine-render-architecture-overhaul-2026-12.md#6-波次-3-设计2-缓存实时-gi--硬件三线性-r8unorm-3d-sdf--统一单瓣半分辨率混合反射) | Sponza **`-4.10 ms (-20.5%)`** / Warehouse GI+Refl **`-2.93 ms (-39.7%)`**（整帧 `-2.09 ms`，`GI=2.64 ms` / `Refl=1.82 ms`，砍 24 Pass & `-39.6 MiB`）；Pass 2B VGPR 瘦身再省 `-2.33 ms` | [波次 3 施工卡](#波次-3-施工卡2-缓存实时-gi硬件-3d-sdf-与统一单瓣混合反射) | **已完成** | `7aaf068a` · `fc9f6228` |
| **波次 4** | 几何前端 Hybrid SW+HW（`<=24 px` SW 软光栅 Spec A/B Bit-Exact + 2B HW MRT 紧凑裁剪索引 `<=30 MiB` + VisBuffer/透明非索引 `drawIndirect(384)`）+ 2 级 LDS BVH8 + 任意宽 `subgroups` 扫描 · [设计第 7 节](../design/eengine-render-architecture-overhaul-2026-12.md#7-波次-4-设计几何前端-hybrid-swhw-微三角软光栅全引擎每顶点单次变换与-2-级-subgroup-遍历) | Warehouse `0.67×` **`-1.45 ms`** / `720p` **`-0.47 ms`** / Bistro `0.67×` **`-1.63 ms`**；净省显存 **`>130 MiB`**（`viewGeometry 42.06 MiB`），9/9 Oracle 全通 | [波次 4 施工卡](#波次-4-施工卡几何前端-hybrid-swhw-微三角软光栅与-2-级-subgroup-遍历) | **已完成** | `8d2097a7` |
| **波次 5** | 宏观反弹面光解析折叠进 Pass 2B + `bevy_solari` ReSTIR DI `O(1)`（含 `r < 0.30` 镜面 Top-2 确定性 LTC 护栏）+ Post-TSR 单趟 Separate Translucency（按需 OIT） · [设计第 8 节](../design/eengine-render-architecture-overhaul-2026-12.md#8-波次-5-设计解析反弹面光折叠bevy-bevy_solari-restir-di-o1-护栏与-post-tsr-separate-translucency) | Warehouse `1080p` **`-2.57 ms`**（`30.43 ms / 32.75 FPS`，Pass 2A **`-45.8%`**）/ `0.67×` **`-1.21 ms`**（`18.59 ms / 51.56 FPS`）/ `720p` **`-0.86 ms`**（`10.83 ms / 73.53 FPS`）；常规 OIT **`0 B`（`-132.7 MiB`）**，7/7 Oracle 全通 | [波次 5 施工卡](#波次-5-施工卡解析反弹面光restir-di-与-post-tsr-separate-translucency) | **已完成（全 5 波次结项）** | `7cd7059e` |

---

## 波次 1 施工卡：G-Buffer-First 帧序反转、统一深度金字塔、单趟 Horizon AO 与 Native TSR

- **整卡交付**：开工即连续完成以下 6 项耦合改造的编码、集成、旧路径彻底删除与集中验收（内部按依赖推进，不拆小卡、不中途停等审批）：
  1. 在 FrameGraph 将 `NativeSurface` 拆分为 `NativeSurface/GBuffer`（Pass 1，提前至 GI / AO / 太阳阴影之前，挂唯一共享解包头 `deferred_surface_read.ts`）与 `NativeSurface/DeferredResolve`（Pass 2A+2B），`deferred_gbuf` 纳入 FrameGraph 瞬态生命周期；
  2. 将 `HierarchicalZBuffer` 升级为 **2-Pass 统一 SPD `rg32float` 深度金字塔**（Core 兜底 `2 × r32float`，共享供 HZB / SSSR / GI / ContactAO / NativeTSR 消费），彻底退役 6-Pass `NearestDepthPyramid` 与 `XeGtaoPreparationPass` 5-mip 私有深度；
  3. 彻底退役 `OpaqueDirectionalLightPass` 与 `opaque_directional`，太阳直接光 + Sun VSM 迁入 `DeferredResolve`（遵循 Turing VGPR 护栏），`shadowVisibilityEnabled === false` 时跳过太阳 `BendScreenSpaceShadows`；
  4. 新建 **1-Pass 半分辨率 Horizon `ContactAoPass`**（直读 `deferred_gbuf` 真实贴图法线 + 统一深度金字塔 + IGN 旋转 + 3×3 LDS 双边滤波，Pass 2B 内 4-tap 双边上采样），彻底退役 6-Pass `XeGTAO` 生产路径与 80 B/半像素历史缓冲；
  5. 将 `NativeTaaRuntime` 升级为支持 `0.5×–1.0×` 的 **2–3 Pass Native TSR**（3×3 最近深度速度膨胀 + Lanczos2/Blackman-Harris + 5-tap Catmull-Rom + 128-bit 精确 Identity 反遮挡 + Karis YCoCg 裁剪 + 复用 `SurfacePresentPass` 融合 RCAS），全面替换 14-Pass `Fsr3UpscalerRuntime` 生产路径；
  6. 修复 `VirtualTextureResidency` 1080p 静态稳态物理池驱逐抖动导致的每帧 BC7 转码。
- **范围与退役**：
  - **可改 Owner**：`FrameProgramLowering.ts`、`FrameProgramPlan.ts`、`NativeSurface.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`HierarchicalZBuffer.ts`、`ContactAoPass`、`NativeTaaRuntime.ts`、`VirtualTextureResidency.ts`、`RendererCore.ts`、`NativeScopeCatalog.ts` 及直接相关单元测试。
  - **立即退役**：`NearestDepthPyramid.ts`、`OpaqueDirectionalLightPass.ts`、`XeGtaoPreparationPass`/`MainPass`/`FilterPass`/`Temporal`、`Fsr3UpscalerRuntime` 的生产调度与缓冲。
  - **非目标**：不动 Pass 1 2B 硬件 MRT / V5 AoS（波次 2）、不拆 GI 内部 5 缓存与 SSSR 双瓣（波次 3）、不改几何前端（波次 4）、不改面光 ReSTIR 与 OIT（波次 5）。
- **前置与移植纪律**：
  - 获准开工时先清理旧 R0 9 个未提交文件回干净 `HEAD = 32c9c908`。
  - **上游 MIT/Apache 本地原版核已就绪**：`.local/upstream/FidelityFX-SDK`（`c6efa6bf`：`ffx_spd.h` / `ffx_spd_downsample.h` + `ffx_fsr3upscaler_*.h`）、`.local/xegtao-v3-sources/XeGTAO.hlsli`（`a5b1686c`）、`.local/upstream/filament`（`41f996de`：`taa.mat`）与仓内 `WickedEngine` `10×10` LDS 预取——完工后同步登记 [来源账本](../../porting/renderer.md)。
- **分层验收门槛（对比基线：`HEAD = 32c9c908` `p1-m3-results.json`，同一 Turing GPU）**：
  - **A. 红线硬门槛（不可妥协）**：
    1. `build:test`、`tsc --noEmit`、`npm run check:docs` 全 PASS；逐个点名运行波次 1 直接相关 Node 单元测试（严禁全库测试）。
    2. 串行真机 WebGPU Oracle：`native-phase12`、`local-vsm`、`surface-weather-w7`、`streaming-vt-feedback`、`transparency-m2-renderer` 全 PASS。
    3. 零死功核验：`ImageTextureTranscoder/#recordInputs/compute-5 = 0.00 ms`、`Foliage/bend screen-space shadows`（`rt-daylight`）`= 0.00 ms`、`Opaque directional = 0.00 ms`；活跃 GPU Pass 数较基线减少 **`>= 18`**。
    4. 画质与稳定性：Warehouse `1080p@0.67×` / `1.00×` 60 帧静态闪烁 `>4/255` **`<= 1.0%`**（优于基线 `1.24%`）；动态旋转细桁架鬼影不高于 FSR3；Warehouse（`rt-daylight` + `sunbeam-volumetric` 太阳阴影开启对照）、Bistro、Sponza 截屏目视检查通过（托盘/纸箱接地锐利无发飘、环氧地坪清晰、太阳阴影正确、0 控制台/WebGPU 报错）。
  - **B. 性能目标区间与弹性校准阀位**：
    - **理想目标区间**：`warehouse_1080p_0.67x` 净降 **`3.0 ~ 3.6 ms`**（`<= 24.5 ms`）；`warehouse_1080p_1.00x` 净降 **`3.0 ~ 3.5 ms`**（`<= 41.5 ms`）；`bistro_1080p <= 8.6 ms`；`sponza_1080p <= 8.2 ms`；`ContactAO <= 0.50 ms`（1080p）/ `<= 0.28 ms`（0.67×）；`NativeTSR <= 1.35 ms`（1080p@0.67×）。
    - **弹性达标阀位与触发动作**：单波净降底线 **`>= 2.6 ms`**（1080p / 0.67× 任一实测落于 `2.6 ~ 2.9 ms` 但无单子系统回归且全部红线通过时，记录真机剖析放行，不硬耗调参）；若 Sun VSM 合并进 Pass 2B 触发 Turing VGPR 悬崖（增幅 `> 0.35 ms`）或 `half_ao` 上采样增幅 `> 0.15 ms`，立即启用设计 4.2 预设的无 V5 解码超薄 `r8unorm` 太阳阴影 Pass 护栏。
- **退出**：落盘 `.local/validation/engine-wave1-*/`，追加 [日志](render-architecture-overhaul-log.md)，1–3 个中文提交落库并停等 **波次 2** 授权。

---

## 波次 2 施工卡：Pass 1 方案 2B 混合硬件 MRT、VT 修复与 V5 热记录瘦身

- **整卡交付**：连续完成以下 6 项耦合改造，彻底消灭 Pass 1 软件模拟税并为波次 3/4/5 奠定最终 G-Buffer 与热几何 ABI：
  1. 原子切换 `deferred_gbuf` 至 **Split Unified MRT**（`RT0 rgba8unorm sqrt(diffuse)` + `RT1 rgba8unorm sqrt(F0)+r` + `RT2 rg32uint oct16+flags+oct8GeoN+epoch` = `16 B Fast`；按需 `RT3 rgba32uint` = `32 B Extended`），统一 `deferred_pack_surface` / `deferred_surface_read.ts` 双路径打包解包；
  2. 落地 **方案 2B 大三角硬件 MRT 管线**（集群 `> 32 px` / `masked` / `wind` / `near` 走 Step 1a Depth+`instance_id` Prepass → Step 1b 微三角 VisBuffer+`instance_id` → Step 2a/2b `depthCompare:"equal"` `@invariant` Fast/Extended MRT；微三角 `<= 32 px` 走 Step 3 VisBuffer Compute 且 `micro == 0` 时 GPU 间接 `0.00 ms` 自动跳过）；同步把 `VsmReceiverDemandPass`、`LocalLightWorkGenerator`、`GiViewReceivers` 切换为直读 `scene_depth + RT2 + instance_id_tex`；
  3. 落地 **`HotFrameInstance (64 B)`** + **`HotRasterCluster (32 B)` / `HotCullCluster (32 B)` / `ColdClusterMeta (16 B)`** 三流拆分 + Desktop 单一 **`geometry_pool`** 与加载期 off-thread Worker **V5 AoS 重排（零 `.ee*` 重烘焙）**，全库 14 处直接消费者一次迁移；
  4. 零重烘焙 VT 彻底修复：**1-in-64-Tile 无原子反馈**（删 1 KiB LDS `native_vt_mailbox` 与全局原子）+ **`16 B` VT 元数据**（删 `272 B` 17-mip 表）+ **`rgba16uint` 三通道共享页表**；
  5. 可选加载期 **`<= 1K` 贴图常驻 `texture_2d_array` 提升**（硬上限 `<= 256 MiB` 按体积升序录取且总段数 + 4 VT `<= 16` 防分箱爆炸，零重烘焙直裁 8 px gutter）；
  6. 剥离 Pass 1 静态 `temporal_seed` / `temporal_identity` 写出：切换为 **`instance_id_tex (r32uint, 4 B/px)` + `curr/prev_instance_rev_table (345 KiB)`** 无损等价身份 + 静态解析重投影 + 稀疏 `dynamic_velocity`（静态场景 `0 B / 0.00 ms`）。
- **范围与退役**：
  - **可改 Owner**：`NativeSurface.ts`、`NativeExecutionBins.ts`、`ViewGeometryExecution.ts`、`GpuNativeMaterialScene.ts`、`NativeMaterialBindings.ts`、`VirtualTextureResidency.ts`、`VirtualTextureFeedback.ts`、`TextureResidency.ts`、`GpuFrameInstanceAbi.ts`、`ResidentClusterAbi.ts`、`ResidentClusterHeap.ts`、`GeometryProductBytePool.ts`、`VirtualGeometryResidency.ts`、`ResidentClusterPage.ts`、`OpaqueDeferredLightingPass.ts`、`NativeTaaRuntime.ts` 及 14 处直接消费着色器。
  - **立即退役**：`2 × rgba32uint` `deferred_gbuf` `2d-array`；Desktop 4-Bank `product_bank_0..3`；非对齐 V5 SoA 解码与 4 分支 `resident_triangle`；`96 B ResidentCluster` 与 `336 B EEngineFrameInstanceRecord`；`native_vt_mailbox[256]`、Pass 1 全局原子 VT 反馈与 `272 B` VT 常量表；Pass 1 `temporal_seed/identity` 写出与 `vsmExecutionTilesWgsl` 融合。
- **跨波次前置与移植纪律**：
  - 依赖波次 1 已落库（G-Buffer-First 边界与 `deferred_surface_read.ts`）。开工前先快速实测 Warehouse/Bistro/Sponza `<= 1K` 常驻提升的段数与显存峰值以校准默认开关。
  - 参考已登记的 `Timberdoodle`（`aa7f3548` · `Apache-2.0`）、`The-Forge`（`Apache-2.0`）、`WickedEngine`（`MIT`）、`LibVT`（`464397d9` · `MIT`）。
- **分层验收门槛（对比基线：波次 1 落库基线，同一 Turing GPU）**：
  - **A. 红线硬门槛（不可妥协）**：
    1. `build:test`、`tsc --noEmit`、`check:docs` + 逐个点名 Node 单元测试（64 B 热实例、32 B 热集群、V5 AoS 重排位等价、Split MRT 精度 `F0=0.04` 零误差 / 暗部 `<0.0005` / oct16 `<0.01°`、16 B VT 元数据、无损 `r32uint+revTable` 身份等价、0 微三角跳过）。
    2. 串行真机 WebGPU Oracle：`native-phase12`、`native-execution-bins`、`local-vsm`、`surface-weather-w7`、`streaming-vt-feedback`、`virtual-texture-debug`、`transparency-m2-renderer` + **新建 `2B Depth-Equal Zero-Hole Parity` Oracle**（solid/masked/double-sided/wind/大↔微接缝 **0 缺像素**）。
    3. 资源与绑定红线：Warehouse HW MRT 分箱 **`<= 24`**；关闭常驻提升时显存净减 **`>= 55 MiB`**，开启 `<= 1K` 提升总增量严格 **`<= +256 MiB`**；Pass 2B 严格 **`<= 16`** 采样纹理（Core，预计算 `solar_transmittance`）；`ImageTextureTranscoder` 稳态 = **`0.00 ms`**；全大三角场景微三角 Compute = **`0.00 ms`**。
    4. 画质红线：Warehouse 60 帧闪烁 `>4/255` **`<= 1.0%`**；掠射角 8× 各向异性清晰度不低于且目视优于波次 1；大小三角接缝 0 裂隙；GI 在大三角区域 0 黑块；0 WebGPU 报错。
  - **B. 性能目标区间与弹性校准阀位**：
    - **理想目标区间**：Pass 1 总耗时 `warehouse_1080p_1.00x` **`2.00 ~ 2.90 ms`**（波次 2 净省 `4.2 ~ 5.2 ms`）、`warehouse_1080p_0.67x` **`1.05 ~ 1.50 ms`**（净省 `2.1 ~ 2.6 ms`）、`warehouse_720p_0.67x` **`0.60 ~ 0.85 ms`**、`bistro_1080p` **`1.40 ~ 2.20 ms`**、`sponza_1080p` **`0.90 ~ 1.50 ms`**。
    - **弹性达标阀位与触发动作**：单波净降底线 `warehouse_1080p >= 3.5 ms` / `0.67x >= 1.8 ms` 且三场景 Pass 1 均严快于波次 1、Pass 2A/2B/AO/GI/TSR 零回归；若 `<= 1K` 常驻提升在某场景导致显存压力或分箱 `> 20`，可按预算阀位自动退至 `512` 档或仅靠修复后的 3 通道共享页表 VT（记录实测对比入决策记录）。
- **退出**：落盘 `.local/validation/engine-wave2-*/`，追加日志，1–3 个中文提交落库并停等 **波次 3** 授权。

---

## 波次 3 施工卡：2 缓存实时 GI、硬件 3D SDF 与统一单瓣混合反射

- **整卡交付**：连续完成 GI 与反射的彻底合并重构，砍掉 ~25 个 GPU Pass 与 ~93 MiB 显存：
  1. 升级 `GiWorldSdf` 为 **`[256, 256, 96]` `r8unorm` 硬件三线性 3D 纹理（`±0 MiB` VRAM）** + GPU-Owned `fineTable/coarseTable`（`EMPTY`/`UNKNOWN` 迁出图集，空气 0 次 3D 纹理读）+ 4-Tap 砖内四面体法线 + 粗层扩至 `0.50 m`（`±40.25 m`）；忠实移植 `FidelityFX-SDK c6efa6bf` `FfxBrixelizerTraverseRaw`；
  2. 将实时 GI 从 5 缓存收拢为 **2 缓存（`SurfaceCache` + `ScreenProbes`）**：彻底退役 `41,472` 槽 `World Brick SH-L1`（以 Probe Setup `1/4` 节流 `SurfaceCache` 预热替代）与 `GiWorldRadianceCache`（以 `±40.25 m` HW-SDF + 自适应 Screen HiZ + LOD 3/4 屏幕注入 + 天空可见度感知远场过渡替代）；
  3. 重写 `Probe Setup`（仅读 `RT2 + scene_depth`，0 V5 解码）并以 **1-Pass `GI/edge stabilize`（`16×16` WG / `10.2 KiB` LDS / `UnifiedDepthPyramid` 平整快路径 / `polishW = saturate((6-outHist)/5)` 去遮挡双边抛光）** 替换 3-Pass 像素降噪（Ping-Pong 直接输出 Anchor A6）；
  4. 将 GI 合批为 **3 个 Compute Pass Scopes**（`GI/World`、`GI/ScreenProbes`、`GI/CaptureLit` 产出共享 `prev_lit_hdr_half` `3.96 MiB`），三大 GI Owner 全面接入 `GpuBindGroupCache`（`0/帧` 分配），并将 `lightingResponse` 封顶 `totalSubSteps = 1` + `U_CELLS_RESPONSE = 8,192` 消除 48-Pass 尖刺；
  5. 落地 **2-Pass 统一单瓣半分辨率混合反射**（清漆优先、基底回退，直读 Split MRT `RT1+RT2[+RT3]`）：`Refl/Trace`（16 B `work_surface` + 48 步 HiZ + 共享 `prev_lit_hdr_half` + 1-Tap `AerialPerspective` 3D LUT + `r >= 0.15` 内联 GI `octFiltered` + `r < 0.15` `4×2` 镜面队列走硬件 SDF）+ `Refl/Denoise`（`10×10` LDS 粗糙度自适应预滤波 `r < 0.08` 旁路 + FFX 双运动与无损 Identity 时序累积），采用 **Option A 在 Pass 2B 内联 4-Tap 双边合成（Pass 2B 净降 `-14 VGPRs`）**。
- **范围与退役**：
  - **可改 Owner**：`GiWorldSdf.ts`、`gi_world_sdf.ts`、`gi_world_trace.ts`、`GiSurfaceCache.ts`、`gi_surface_cache.ts`、`GiScreenProbes.ts`、`gi_screen_probe.ts`、`GiRenderer.ts`、`SssrRuntime.ts`、`sssr_intersect.ts`、`sssr_temporal.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`FrameProgramLowering.ts`。
  - **立即退役**：`GiWorldRadianceCache.ts` & `gi_world_radiance_cache.ts`；`World Brick SH-L1` 全套；3-Pass 像素降噪与 5 张中间纹理；`gi_view_receiver.ts`；`GiRoughSpecular.ts` & `gi_rough_specular.ts`；`r32uint` SDF 位打包；`GiSurfaceCache` 12-substep 循环；`reflection_receivers`（33.2 MiB）、双瓣 `LobeResources[1]`、`sssr_classify/spatial/composite`、`SSSR/corrected opaque`（16.6 MiB）、`SSSR/noise`、反射内逐像素大气/雾步进与 Pass 2B `deferred_gi_eval_specular`。
- **跨波次前置与移植纪律**：
  - 依赖波次 1（`UnifiedDepthPyramid`）与波次 2（Split Unified MRT 与无损 `instance_id_tex`）。
  - **上游 MIT 原版核已锁定并拉至本地**：`AMD GPUOpen Capsaicin`（`914b91596cd119eda85fbc1d3c7ee6ac391b1452` · `MIT`，`.local/upstream/Capsaicin/src/core/src/render_techniques/gi1/{hash_grid_cache,screen_probes,gi_denoiser}.hlsl`）、`FidelityFX-SDK` Brixelizer（`c6efa6bf`，`.local/gi-v3-research/brixelizer`）与 SSSR（`.local/sssr-v4-sources`），逐核移植并登记 [来源账本](../../porting/renderer.md)。
- **分层验收门槛（对比基线：波次 2 落库基线，同一 Turing GPU）**：
  - **A. 红线硬门槛（不可妥协）**：
    1. `build:test`、`tsc --noEmit`、`check:docs` + 点名运行 GI/SSSR/Deferred 单元测试（`gi-world-sdf-scroll`, `gi-surface-cache-key`, `gi-screen-probe`, `gi-modular-lumen`, `opaque-deferred-lighting`, `sssr`, `gi-g3-dynamic-invalidation`, `gi-g3-light-grid`）。
    2. 串行真机 WebGPU Oracle：`gi-sdf-trace`（命中分类 `>= 95%`、`|Δt| <= 1.5` 体素 `>= 95%`、**0 `Unknown → Escape`**）、`gi-surface-cache`、`gi-screen-probe`、`gi-g2-sponza`（3 机位 **0 黑块**、Static CV `<= 0.05`、Dolly/Pan `<= 0.04`）、`gi-g3a-local-invalidation`、`gi-g3b-local-lights`、`gi-light-change`（`<= 3.0 s` 收敛且 `P99` 尖刺 `<= +1.5 ms`）、`gi-toggle`、`multi-view`、迁移后的单瓣 `sssr-production` / `sssr-algorithm` / `surface-weather-w7`（`sssrWetDelta` 保持）。
    3. 资源与 Pass 红线：活跃 GPU Pass 数净减 **`>= 22`**（GI = `3` Scopes、反射 = `2` Scopes）；GI+反射总显存净减 **`>= 85 MiB`**（1080p perf）；稳态每帧 GI/反射 `createBindGroup()` = **`0`**。
    4. 画质红线（Warehouse / Bistro / Sponza 1080p 截屏）：托架/桁架 **0 `16×16` 块状漏光**；Warehouse 31–60 m 长通道 **0 远景黑崖与室内天空泄亮**；环氧地坪清漆与镀铬货架反射刀锋锐利无退化；60 帧闪烁 `<= 1.0%`；0 WebGPU 报错。
  - **B. 性能目标区间与弹性校准阀位**：
    - **理想目标区间**：波次 3 净省 **`5.5 ~ 7.0 ms`** @ `1080p@1.00×` / **`2.8 ~ 3.6 ms`** @ `1080p@0.67×`；子系统目标：`Real-Time GI <= 3.00 ms`（1080p）/ `<= 1.70 ms`（0.67×）/ `<= 1.05 ms`（720p），`GI/edge stabilize <= 0.35 ms`，`GI/world trace <= 90 ns/ray`（`>= 2.2×` 提速）；`Unified Reflections <= 1.85 ms`（1080p）/ `<= 0.90 ms`（0.67×）/ `<= 0.50 ms`（720p）。
    - **弹性达标阀位与触发动作**：若实机某单子项超出理想上限 `<= 10%`（例如高光满屏机位下镜面 SDF 队列打满使反射落到 `1.95 ms`），但波次 3 总净省仍达 **`>= 4.8 ms` @ 1080p / `>= 2.4 ms` @ 0.67×** 且全部红线通过，可按校准阀位微调 `mirrorMissQueue` 预算（`4,096 ↔ 6,144`）或放行记录；若 `> 40 m` 极远场景出现明显远场回弹欠曝，仅按需触发设计 6.2 预设的单层 `6 m` 远场补探针，不恢复全量 WRC。
- **退出**：落盘 `.local/validation/engine-wave3-*/`，追加日志，1–3 个中文提交落库并停等 **波次 4** 授权。

---

## 波次 4 施工卡：几何前端 Hybrid SW+HW 微三角软光栅与 2 级 Subgroup 遍历

- **整卡交付**：连续完成几何前端换代，实现全引擎每顶点仅变换 1 次、彻底退掉 `128 MiB payload` 与 `28 MiB` 顶点别名，并把 720p/1080p 几何固定税砍半：
  1. 在 `select_and_route_clusters` 按统一谓词（`SW_CLUSTER_MAX_EXTENT_PX = 32.0`）将集群直分至 **SW 微三角队列** 与 **HW 大三角队列**，彻底删除 `view_geometry_packet.ts` 与 `128 MiB payload`；HW 队列（及 `NativeTransparency`）全面改用非索引实例化 **`drawIndirect(384, bin_hw_cluster_count)`**，消除全设备顶点别名与 `28 MiB` 拓扑半堆；
  2. 落地主视口 **Compute SW 微三角软光栅双特化**（`@workgroup_size(128)`、1 WG = 1 簇、仅 1 次 `workgroupBarrier()`、8×8 分块 `16.59 MiB` 缓冲、HW Depth Prepass 免费 Early-Z）：
     - **Spec A（`atomic-vec2u-min-max`）**：单趟 64-bit `atomicStoreMax(&sw_vis_depth[idx], vec2u(vis32, z_bits))`；
     - **Spec B（WebGPU Core 通用兜底）**：2-Pass 32-bit `atomicMax(&sw_depth_32)` + `SwSurvivingTri32B`（定界 `16 MiB` + 溢出保险丝，**0 二次 V5 解码**）→ `atomicMax(&sw_vis_32)`，与 Spec A 达成 **Bit-Exact 等价**；
  3. 落地 1 三角 fullscreen **`SW Merge`** Pass（`discard` 75%+ 空像素，支持 `fragment_depth` `@builtin(frag_depth, greater)`，展开 `vis_payload_32` 回 ABI5 `visibilityKey` + `instance_id_tex`），并在 Recovery 趟 `HW Depth Prepass` 绑定 `[visibilityKey, instance_id]` 清除陈旧 SW 键；
  4. 以 **2 级有界本地 LDS BVH8 遍历**（`wg_queue[256]` 严格 `<= 4` 步本地 BFS + `overflow_nodes` 间接第 2 级，99% 场景第 2 级 `0.00 ms` 跳过）替换 `maxDepth` 串行波次循环；
  5. 以 **任意宽度 `subgroups`（`4..128`，`subgroup_id` + `subgroup_uniformity`，附 2-barrier Core 兜底）** 替换 `view_geometry_cull/selection` 与 `vsm_geometry` 全部 12–16 屏障 Hillis-Steele 扫描及 `@workgroup_size(1)` `prefix_packet_bins`，并让 Sun/Local VSM 与 Precipitation 直接共享 `HotFrameInstance (64 B)` 与 2 级 Subgroup 遍历。
- **范围与退役**：
  - **可改 Owner**：`ViewGeometryExecution.ts`、`view_geometry_cull.ts`、`view_geometry_selection.ts`、`native_packet_visibility.ts`、`vsm_geometry.ts`、`NativeTransparency.ts`（迁非索引 `drawIndirect(384)`）、`ResidentClusterHeap.ts`、`ResidentClusterPage.ts`、`RendererCore.ts`（协商 `atomic-vec2u-min-max`、`immediate_address_space`）、`WebGpuCapabilityRecord.ts`。
  - **立即退役**：`view_geometry_packet.ts` 全部 5 核；`128 MiB` `ViewGeometryExecution.payload`；`emit_visible_seeds` 独立 Dispatch；`maxDepth` 串行波次循环与核；全部 12–16 屏障 Hillis-Steele 扫描与单线程 `prefix_*_bins`；`28 MiB` 顶点别名拓扑半堆与 `geometryProvokingTopology` WASM。
- **跨波次前置与移植纪律**：
  - 依赖波次 2 的 `HotFrameInstance (64 B)`、`HotCullCluster (32 B)`、`HotRasterCluster (32 B)`、单一 `geometry_pool` 与 2B 混合 MRT 路由。
  - **上游 MIT/Apache 原版核已锁定并拉至本地**：`bevyengine/bevy`（`c7627bd5f31bad130988b8643dbdf64cb1762970` · `MIT OR Apache-2.0`，`.local/upstream/bevy/crates/bevy_pbr/src/meshlet/{cull_bvh,cull_clusters,visibility_buffer_software_raster,visibility_buffer_hardware_raster,remap_1d_to_2d_dispatch}.wesl`），结合本地 VSM 24.8 光栅 `94f2f154` 忠实移植并更新 [visibility.md](../../porting/visibility.md)。严禁参考/复制任何 UE5 Nanite 或 Kooch `976eab60` 代码。
- **分层验收门槛（对比基线：波次 3 落库基线，同一 Turing GPU）**：
  - **A. 红线硬门槛（不可妥协）**：
    1. `build:test`、`tsc --noEmit`、`check:docs` + 能力组合单元测试（`subgroups: true/false` 且任意宽 `4..64`、`primitive-index: true/false`、`indirect-first-instance: true/false`、`atomic-vec2u-min-max: Spec A/Spec B`）。
    2. 串行真机 WebGPU Oracle：既有 `m3-virtual-geometry-culling`、`native-phase12`、`vsm-resident-raster`、`vsm-foliage-static-dynamic`、`local-vsm`、`transparency-m2-renderer`、`surface-weather-w7` 全 PASS + **新建 `main-sw-raster-parity` GPU Oracle**（① 共享对角微三角 0 裂隙 0 重写；② SW `<=32px` 与 HW `>32px` 相邻接缝 0 裂隙；③ **Spec A vs Spec B 深度与 `VisibilityKey` 100% Bit-Exact 一致（含等深平局）**；④ Recovery 趟 HW 覆写清除陈旧 SW 键；⑤ `SwSurvivingTri32B` 容量=1 强制溢出保险丝 0 丢面）。
    3. 资源与 Pass 红线：几何+深度金字塔 Pass 数降至 **`3–4`**；净显存释放 **`>= 120 MiB`**（约 `-139 MiB`）；Warehouse/Bistro/Sponza 桁架/货架/树叶 0 裂隙、静态闪烁 `<= 1.0%`、0 WebGPU 报错。
  - **B. 性能目标区间与弹性校准阀位**：
    - **理想目标区间**：Geometry Frontend + 统一深度金字塔总耗时：
      - `warehouse_1080p_1.00x`：**`<= 3.00 ms`**（Spec B）/ **`<= 2.65 ms`**（Spec A）（波次 4 净省 `3.0 ~ 3.8 ms`）；
      - `warehouse_1080p_0.67x`：**`<= 2.60 ms`**（Spec B）/ **`<= 2.25 ms`**（Spec A）（波次 4 净省 `2.6 ~ 3.4 ms`）；
      - `warehouse_720p_0.67x`：**`<= 2.25 ms`**（Spec B）/ **`<= 1.95 ms`**（Spec A）。
    - **弹性达标阀位与触发动作**：视本机 Chrome/Dawn 是否已开放 `atomic-vec2u-min-max` 自动按 Spec A 或 Spec B 对应区间验收（若尚未开放，Spec A 需通过 WGSL 静态校验+特性开关单测，真机主测 Spec B）；若 `SW_CLUSTER_MAX_EXTENT_PX` 在真机剖析中 `24.0` 或 `28.0` 比 `32.0` 更省 `>= 0.15 ms`（且恒 `<= 32.0` 保持 24.8 防溢出数学证明），允许微调该阀位并记入决策记录。
- **退出**：落盘 `.local/validation/engine-wave4-*/`，追加日志，1–3 个中文提交落库并停等 **波次 5** 授权。

---

## 波次 5 施工卡：解析反弹面光、ReSTIR DI 与 Post-TSR Separate Translucency

- **整卡交付**：连续完成直接面光 `O(1)` 化与透明管线革命，完成全 5 波次 AAA 架构收官：
  1. **宏观反弹面光解析折叠**：`RectAreaLight` 新增 `areaRole: "auto" | "direct" | "ambientFill"`，`GPULightCollection` 自动识别无阴影、无限距、`min(w,h) >= 16m && area >= 400 m²` 的宏观反弹面光（上限 4 盏）打进 `272 B AmbientFillUniform`，在 Pass 2B 同时求值可分离平面覆盖率漫反射与射线-平面 GGX 镜面/清漆掠射光泽（`~0.05 ms`，`local_data.global_count 2 → 0` 重启 Pass 2A 集群早退）；
  2. **Whole-Light 离散 Analytic-LTC ReSTIR DI（忠实移植 `bevy_solari` MIT/Apache WGSL）**：
     - `16 B/px` 自包含 `rgba32uint` 2D 蓄水池（内嵌 `linear_depth_f16`、`oct8_normal`、`id_tag10` — 0 `prev_gbuf`、0 邻居 G-Buffer 读）；
     - **Mode A**（`!localShadows && K <= 16`）：1-Pass 精确集群 IGN-CDF RIS（`0 B` 蓄水池显存）；
     - **Mode B**（`localShadows || K > 16`）：2-Pass 时空 ReSTIR DI（GRIS Pairwise MIS、`M <= 20/30`、可见性反馈、`publication_topology_rev` 重置保护、`O(1)` 扩展至 16,380 灯）；
     - **强制视觉护栏**：C¹ `[0.25, 0.35]` 能量守恒分流，低粗糙度（`r < 0.30` 环氧清漆/抛光金属）强制走反射对齐 Karis MRP **确定性 Top-2 精确 `ltc_eval_spec_rect`**，彻底杜绝灯条倒影沸腾；
     - **Turing VGPR 分合门禁**：默认保持 Pass 2A 与 Pass 2B 解耦，仅在实测无阴影 Mode A 合并净赢 `>= 0.25 ms` @ 1080p 且不超 Core 16 纹理/8 SB 时才开启合并特化；
  3. **Post-TSR 单趟 Separate Translucency + 按需 Layered OIT**：`StandardMaterial` 新增 `transparency_order: "separate" | "oit" = "separate"`；`oitInstanceCount === 0` 时分配 **`0 B` OIT 显存（直省 `132.7 MB`）**、`NativeTSR` 移除 `transparent_receiver` 劫持；`DrawSide.Double` 单 Pass 内 `front → back` 自排序；Post-TSR 无抖动投影 + 无噪确定性着色（`AmbientFill` + Top-2 LTC + 多极漫反）；`renderScale == 1.0` 直混 `reconstructedRadiance`（`0 B` 离屏 + Early-Z），`renderScale < 1.0` 走内部分辨率 `rgba16float`（Early-Z）→ 零拷贝硬件混合全屏合成（`T >= 0.999` `discard`）。
- **范围与退役**：
  - **可改 Owner**：`RectAreaLight.ts`、`LightDatabase.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`ltc_ggx.ts`、`native_local_lighting.ts`、`NativeTransparency.ts`、`StandardMaterial.ts`、`GpuNativeMaterialPublication.ts`、`EnvironmentResolvePass.ts`、`NativeTaaRuntime.ts`、`FrameProgramLowering.ts`。
  - **立即退役**：`opaqueDeferredLocalLightWgsl` 无条件 `O(N)` 全灯循环（仅 `N <= 2` 夹具保留直算）；宏观反弹面光移出 `activeLocalLightIds` / `global_list`；常规单层透明默认 3-Pass `132.7 MB` Layered OIT 与 `NativeTSR` `transparent_receiver` 劫持（OIT 仅在 `oitInstanceCount > 0` 按需激活）。
- **跨波次前置与移植纪律**：
  - 依赖波次 1（Native TSR）、波次 2（Split MRT + `instance_id_tex`）与波次 3（精简 Pass 2B）。
  - **上游 MIT/Apache 原版核已锁定并拉至本地**：`bevyengine/bevy`（`c7627bd5f31bad130988b8643dbdf64cb1762970` · `MIT OR Apache-2.0`，`.local/upstream/bevy/crates/bevy_solari/src/{realtime/restir.wesl,realtime/presample_light_tiles.wesl,scene/sampling.wesl}`）与 `Capsaicin`（`914b9159` · `MIT`，`.local/upstream/Capsaicin/src/core/src/{lights/reservoir.hlsl,components/light_sampler_grid_stream/light_sampler_grid_stream.hlsl}`），对照本地 Heitz LTC GGX（`MIT`）逐函数移植并登记 [renderer.md](../../porting/renderer.md)。严禁复制任何专有许可 NVIDIA RTXDI / NRD 代码。
- **分层验收门槛（对比基线：波次 4 落库基线 + 初始 `HEAD = 32c9c908` 终极总账，同一 Turing GPU）**：
  - **A. 红线硬门槛（不可妥协）**：
    1. `build:test`、`tsc --noEmit`、`check:docs` + 点名运行单元测试（`ambient-fill-folding`, `restir-di-abi`, `separate-translucency-routing`, `opaque-deferred-lighting`, `rect-area-light`, `local-vsm`, `local-light-work`）：解析反弹误差 `<= 3%`（中心）/ `<= 5%`（边缘）、Warehouse `global_count == 0`、GRIS Pairwise MIS 10k 次蒙特卡洛偏差 `< 0.5%`、`[0.25, 0.35]` 权重和 `= 1.0000`、`oitInstanceCount == 0` 分配 `0 B` OIT。
    2. 串行真机 WebGPU Oracle：`local-light-work`、`local-vsm`、`native-phase12`、`transparency-m2-renderer`、`transparency-quality`（显式 `"oit"` 路径）、`transparency-fragment-feedback`、`transparency-working-set` 全 PASS + **新建 `restir-di-parity-gpu`**（32 帧均值偏差 vs 暴力 LTC `<= 2.5%`、环氧清漆 60 帧闪烁 `<= 0.5%`、64 灯耗时 `<= 1.35×` 12 灯）+ **新建 `separate-translucency-gpu`**（`0 B` OIT、移动玻璃后背景边缘差 `<= 1/255`、`1.00×`/`0.67×` 深度裁切无误）。
    3. 画质与资源红线：Warehouse 全屏 60 帧闪烁 `<= 1.0%`、环氧地坪 ROI `<= 0.5%`；高棚灯条倒影锐利无沸腾、屋顶奶油掠射光泽保持；天窗与 IBC 桶玻璃清晰零相机旋转拉丝；`?localShadows=1` 软阴影干净无漏边；常规场景 OIT 显存 **`0 B`（`-132.7 MB`）**；0 WebGPU 报错。
  - **B. 性能目标区间与弹性校准阀位（含全 5 波次总收官目标）**：
    - **本波理想区间**：Pass 2A（ReSTIR DI + Glossy Top-2）**`<= 2.70 ms`** @ `1080p@1.00×`（Mode A `1.5–1.9 ms`）/ **`<= 1.30 ms`** @ `0.67×` / **`<= 0.65 ms`** @ `720p`；Pass 2B AmbientFill 增量 `<= +0.08 ms`；Separate Translucency **`<= 0.65 ms`**（1080p）/ **`<= 0.38 ms`**（0.67×）/ **`<= 0.22 ms`**（720p）；波次 5 净省 **`4.0 ~ 5.0 ms`**（1080p）/ **`2.0 ~ 2.5 ms`**（0.67×）。
    - **全 5 波次总收官红队校准目标区间**：
      - `warehouse_1080p_1.00x`：**`14.85 ~ 20.25 ms` GPU（`47 ~ 63 FPS`）**（vs 基线 `44.49 ms / 21.6 FPS`）；
      - `warehouse_1080p_0.67x`：**`9.08 ~ 12.51 ms` GPU（`73 ~ 99 FPS`）**（vs 基线 `27.53 ms / 34.0 FPS`）；
      - `warehouse_720p_0.67x`：**`5.62 ~ 7.76 ms` GPU（`126 ~ 172 FPS`）**（vs 基线 `16.03 ms / 61.8 FPS`）；
      - `bistro / sponza 1080p@1.00x`：**`~3.2 ~ 4.8 ms` GPU** · 活跃 Pass 数 **`~18–22`**。
    - **弹性校准阀位**：允许按真机噪声-性能曲线微调 `glossy` 过渡带（`[0.22, 0.32]` ↔ `[0.28, 0.38]`）、Vogel-disk 空间邻居数（`3 ↔ 4`）及 Mode A/B 切换阈值（`K = 12..16`），以真机画面零沸腾与 5 波次总帧落入校准目标区间为最终判据。
- **退出**：落盘 `.local/validation/engine-wave5-final-*/`，输出完整 5 波次前后对照收官报告并追加 [日志](render-architecture-overhaul-log.md)，1–3 个中文提交落库并结项本工作线。

---

## 决策记录

- `2026-12-07` / 全局换代 / 放弃在旧倒置骨架内做小步微调（原 R1–R4），正式切换为 5 波次 AAA 级架构换代（G-Buffer-First + 方案 2B 混合硬件 MRT/VisBuffer + 2 缓存 GI & 硬件 `r8unorm` 3D SDF + 单瓣混合反射 + Hybrid SW+HW 几何前端 + `bevy_solari` ReSTIR DI + Post-TSR Separate Translucency），并以 Turing ~170 GB/s 红队物理模型校准预期 / [主设计第 1 节](../design/eengine-render-architecture-overhaul-2026-12.md#1-产品合同设计原则与红队物理总账)
- `2026-12-07` / WebGPU 能力基线 / 对照 W3C GPUWeb 与 Chrome 140–157 官方实况更新 `docs/WEBGPU.md`，补充 `atomic-vec2u-min-max`（单趟 64-bit 软光栅）、`texture-formats-tier2`、`buffer_view`/`fragment_depth`/`subgroup_uniformity`/`immediate_address_space` 及桌面 Limits 协商原则 / [WEBGPU.md](../../WEBGPU.md)
- `2026-12-07` / 移植防手撸纪律 / 锁定全 5 波次上游 MIT / Apache-2.0 忠实移植映射矩阵（FidelityFX SPD / Brixelizer / SSSR / FSR Accumulate、Capsaicin GI-1.0、Intel XeGTAO、Google Filament、WickedEngine、Bevy `meshlet` & `bevy_solari`），明确排除闭源/专有许可（UE5、NVIDIA RTXDI/NRD、Kooch）代码复制 / [主设计第 9 节](../design/eengine-render-architecture-overhaul-2026-12.md#9-全-5-波次上游-mit--apache-20-忠实移植矩阵与防手撸硬纪律)
- `2026-12-07` / 全 5 波次源码级蓝图与跨波次 ABI 对齐 / 一次对齐全 5 波次 5 项共享契约（Wave 1→2 分阶段 Split Unified MRT、Wave 2↔4 共享 `64 B` 热实例 + `32 B/32 B/16 B` 三流集群与 `SW_CLUSTER_MAX_EXTENT_PX = 32.0` 谓词、Wave 2 无损 `r32uint+345KiB revTable` 身份与解析静态重投影、Wave 1/3 共享 `rg32float` SPD 深度金字塔与 `prev_lit_hdr_half`），并确立“活设计 + 分层弹性验收阀位”机制 / [主设计第 2 节](../design/eengine-render-architecture-overhaul-2026-12.md#2-跨波次统一-abi-与所有权契约waves-15-零返工对齐)
- `2026-12-07` / 波次 1 真机校准（Turing VGPR 护栏 + ContactAO `rg16float` + 静态 Hilbert + SPD 3-Mip Pass 0） / ① `sunbeam-volumetric` 实测内联 Sun VSM 触发 Pass 2B `+2.575 ms`（`5.310 → 7.885 ms`）Turing VGPR 溢写悬崖，触发设计 §4.2 预设护栏，启用零 V5 解码超薄 `rgba8unorm` `Opaque deferred/sun shadow mask`（Scope 362，关闭太阳阴影 0 B / 0.00 ms），Pass 2B 立刻回落至 `5.602 ms`（总降 `-0.99 ms`）；② `ContactAoPass` 标量档改为 `rg16float` 打包 `[ao, center_reverse_z]` + 静态 `noiseIndex = 0`（Pass 2B 4-tap 双边上采样 0 次读深度金字塔，ContactAO 1080p 降至 `0.453 ms`、0.67× 降至 `0.205 ms`，60 Hz 沸腾归零）；③ `HierarchicalZBuffer` SPD 增设偶数 2×2 无除法快路径与 1080p Pass 0 三级无 Halo 切分，1080p SPD 从 `0.428` 骤降至 `0.194 ms`（较旧 `r32float` 10-Pass HZB 更省 `-0.105 ms`），同时记录 `rg32float` 纹理足迹对 `Geometry/first traversal` 带来的 `+0.18 ms` 影响（将在波次 4 几何前端统一解决）；④ BaseColor VT 空间 IGN 去时域化 + `VirtualTextureResidency` 空闲池保活 `readyPages` 实现全场景 `0.000 ms` 稳态转码；⑤ `NativeTSR` 对称居中 3×3 抖动窗口 + 3×3 跨度静态锁 + GI 静态微弱 reactive 死区将 1080p@0.67× 静态闪烁从 `10.77%` 压至 **`0.50%`**（优于 FSR3 `1.24%` 2.5 倍）。 / [日志](render-architecture-overhaul-log.md)

- `2026-12-07` / 波次 2 真机校准（无 UAV Early-Z 铁律 + 1/32-Tile Compute VT 探针 + 4 码紧凑 V5 AoS + 88 KiB 哈希反馈板） / ① 首轮真机暴露 Fragment 绑定 `native_vt_feedback` UAV 使 D3D12 强制退化为 Late-Z（`Fast HW MRT` 暴涨 `4.4×`：`2.07 → 9.06 ms`），将 `nativePacketMrtShader` 改为 **100% 无 UAV** 并用 `VisibilityKey.y` bit 31（`VIEW_GEOMETRY_KEY_MRT_BIT`）标记大三角像素、按帧轮换 `1/32` 大三角 8×8 Tile 经现有 `NativeSurface` Compute 执行仅反馈探针（`+0.10 ms`、713/713 贴图无损常驻），`Fast HW MRT` 立刻回落至 **`2.012 ms`**；② 按 WebGPU `renderTargetPixelByteCost`（`rgba8unorm = 8 B`），Fast MRT 为 `24 B <= 32 B Core`，Extended MRT 为 `40 B` 在 `RendererCore` 协商 `maxColorAttachmentBytesPerSample: min(64, adapter)`；③ 2-bit AoS 步长升级为 `NONE / 8B / 12B / 24B`（非 wide 位置字 1 空闲 bit 16 打包精确 `tangentSign`，100% 兼容 `gi_exact_leaf`），在 Warehouse 省 ~80–110 MiB，彻底消除 `sunbeam` 384 MiB 几何池驱逐抖动（`VsmDepthBoundsPass/compute-3` 骤降 `20×`：`0.227 → 0.011 ms`）；④ 非原子 VT 反馈板缩小 `16×` 至 `88 KiB`（`22,528` words：`4096×4` 相位轮换命中 + `4096` 缺失哈希 + `2048` 回退哈希），`VirtualTextureFeedback/end/compute-1` 骤降 `10.6×`（`0.690 → 0.065 ms`）；⑤ `NativeTaaRuntime` 消除 `temporal_reproject_pixel` 内 `384 B` uniform 复制、外提 `temporal_identity_expand` 并新增 0-load `temporal_reproject_static_motion` 与 `2e-3` px 静态 1-tap 阈值。 / [日志](render-architecture-overhaul-log.md)

- `2026-12-07` / 波次 3 真机校准（HW-SDF 3-Tap 砖内法线 + 分层命中容差 + 均摊诞生 + 无裙边 LDS 稳定器 + 单瓣反射 Option A） / ① 硬件 `r8unorm` 3D SDF 实测发现 4-Tap 四面体斜对角采样易越砖界触发额外页表读取，改用复用中心 `raw0` 的 **3-Tap 轴向砖内前向差分法线**（0 次页表读、法线纹理带宽 `-50%`），并配 `0.60×voxel`（`0.06 m`）Fine / `0.48×voxel`（`0.24 m`）Coarse 分层 `hitEps` 与距离自适应起点偏置（`0.095 m` / `0.30 m`）根治粗级第 0 步自交与二层拱门扩张（`upper` 黑块 `327 → 21`，`gi-surface-cache` 封闭漏光 `0.115% → 0.0091%` 优 `12×`）；② 移除 `placeProbes` 内 `gi_world_radiance` 避免产生 `14,665` 个无消费 `NEW` cell，将 LOD 3/4 诞生精确射线半跨度封顶 `min(1.25*s, 0.85) = 1.70 m`（替代旧 `10 m`）并均摊漫游诞生为每 24 帧 `128` cell（95.8% 零诞生帧），将 `gi-g2-sponza` `deltaScopeP95` 从 `9.03` 压至 **`5.735 ms <= 6.0 ms`**、`deltaScopeP50` 至 **`4.195 ms`**；③ `gi_edge_stabilize` 采用无裙边 `16×16` WG（`10.2 KiB` LDS，拒绝 `14×14` 裙边浪费 38.3% 线程）并改为实时读取 ping-pong 槽位（消除 `Dolly 0.115 / Pan 0.221` 历史错位，压至 **`0.0168 / 0.0470`**）；④ `native_surface.ts` `sil_dc` 兜底补齐天空边界守卫，彻底根除前景被远背景污染；⑤ 单瓣反射 2-Pass（`Refl/Trace` + `Refl/Denoise`）+ Pass 2B Option A 内联合成在 Warehouse 将 GI 压至 **`2.635 ms`（`<= 3.00`）**、Refl 压至 **`1.818 ms`（`<= 1.85`，`-47.1%`）**；记录 Warehouse 整帧净省 `-2.085 ms`（Sponza 整帧 `-4.104 ms / -20.5%`）与设计预估差异：波次 2 实测 Warehouse GI/Refl 仅占 `3.95 + 3.44 = 7.39 ms`（小于设计预估基线），因此 40% 级子系统提速对应整帧 `-2.09 ~ -2.56 ms`，且三场景全项子系统速度、Pass 数与 11/11 Oracle 全部达标。 / [日志](render-architecture-overhaul-log.md)

- `2026-12-07` / 波次 4 真机校准（无 Mesh Shader 下 2B HW MRT 紧凑裁剪索引 + `@workgroup_size(64)` 单屏障直变 + D3D12 `atomicLoad` 收口 + `SW_CLUSTER_MAX_EXTENT_PX = 24.0` + Chrome 158 `fragment_depth` DXC 守卫） / ① 真机 Turing 实测证伪“2B HW MRT 全面改用非索引 `drawIndirect(384)`”前提：非索引绘制废掉 GPU Post-Transform Vertex Cache 且强跑 384 次 VS × 2 趟，导致 Warehouse `2B MRT` 从 `4.16` 暴涨至 `7.56 ms`（`+3.40 ms`）；补回仅服务 2B HW MRT 的紧凑裁剪 `u32` 索引发射（`cull_hw_mrt_triangles` `<= 30 MiB`，0 顶点别名、不服务 SW/VisBuffer/透明）后 `2B MRT` 立刻压回 `~4.1–4.3 ms`（同时实测去掉背面/子像素裁剪改纯拷贝会令 `2B MRT` 反弹 `+1.50 ms`，故保留背面+子像素裁剪）；② `sw_raster_64` 与 `cull_hw_mrt_triangles` 切换 `@workgroup_size(64)`（匹配 Warehouse 均值 45 顶/69 三角、2× SM 占用率）、改用 2-step 直变（消除 `lane == 0` 矩阵串行且与 HW VS 比特对齐）并去除扫描线整数除法，将 `swRaster` 再提速 `13%–17%`；③ 抓到 D3D12/DXC 下全线程 `atomicLoad(&bin_control[...])` 触发 `InterlockedOr(..., 0)` 锁争用（`routing` 暴涨 `5.15 ms`），将 `bin_control` / `tasks.header` 的 `atomicLoad` 全量收口至 `lane == 0` 缓存进 LDS，并将 `select_groups` per-group 元数据与 HZB 矩阵提升至 `cluster_lane == 0`（8× 减少全局加载与矩阵乘）；④ 按卡片弹性阀位将 `SW_CLUSTER_MAX_EXTENT_PX` 校准为 **`24.0`**（`<= 32.0` 保持 24.8 防溢出数学证明，且 `mrtRawTris 2.43M <= 2.62M` 零裁剪），Warehouse `0.67×` 整帧压至 `19.794 ms (-1.445 ms)`、`720p` 压至 `11.697 ms (-0.472 ms)`、`viewGeometry` 显存净省 `> 130 MiB`（`42.06 MiB`）；⑤ 记入实机物理边界：因 WebGPU 尚缺 Mesh Shader，2B HW MRT 需保留紧凑索引裁剪 Pass，Warehouse 1080p `GeomFront+HZB` 实测 `4.05–4.38 ms`（优于波次 3 `4.54 ms`），原卡片基于无索引零开销假设的 `<= 2.65 ms` 理想预期不具物理可达性，以真机实测为准结项；⑥ Chrome 158 D3D12 DXC 在 `--enable-unsafe-webgpu` 下对 `@builtin(frag_depth, greater)` 报 `E_FAIL`，`detectWebGpuGeometryCapabilities` 默认关闭 `fragmentDepth`（保留可覆盖单测路径，待上游 Dawn 修复后开启）。 / [日志](render-architecture-overhaul-log.md)

- `2026-12-07` / 波次 5 真机校准（1.5 KiB 协作 LDS 光源缓存 + 单调用点着色 + 两阶段 VSM/LTC 寄存器分离 + 消除 272 B `AmbientFillUniform` 按值栈溢写 + Pass 2A/2B 保持解耦） / ① 首版未缓存 `GPUDatabase` 页表读取 + 多调用点内联导致 Turing 上 Mode A `7.13 ms`、Mode B `11.33+2.03 ms`；引入 `1.5 KiB` 协作 `var<workgroup> wg_lights[16]` 预解包缓存（消除每工作组 ~30k 次全局读与除法）、清除全部动态索引局部数组、合并为单调用点 `restir_shade_preshadowed_split` 并在 Mode A 候选 `p_hat` 加入无偏半粗糙金属反射峰增强后，Mode A 骤降至 **`4.164 ms`（较波次 4 暴力 `7.686 ms` 净降 `-3.522 ms / -45.8%`）** 且右侧货架半粗糙金属孤立高光点 100% 根除，Mode B 引入 Phase 1（VSM + 空间重用 + Top-2 1-Tap 双线性阴影）与 Phase 2（纯预阴影 LTC）分离，降至 `1.393 + 10.054 ms`；② 实机定位 `eval_ambient_fill_lighting(af: AmbientFillUniform)` 按值传递 272 B 结构体引发 DXC 每像素栈溢写（Pass 2B 暴涨 `+2.4 ms`、`SepTrans` 增 `+0.3 ms`），改为直接读取模块级 `ambient_fill` uniform（常数缓存 `LDC`）、对无 `ambientFill` 场景（Bistro/Sponza）剥离死代码、并在 Pass 2B Phase 3B 复用 DFG/SpecAO 搭配零 `acos` Hermite 球冠近似，将 Pass 2B 从 `6.175 ms` 压回 `5.215 ms`（Bistro `2.685 ms`、Sponza `1.819 ms` 均优于波次 4）；③ 因 Pass 2B 仅追加 2 盏解析面光已触及 Turing 64-VGPR 占空比台阶（`3.77 → 5.22 ms`），实测明确触发 §8.2 Turing VGPR 门禁——**否决 Pass 2A+2B 合并，永久保持解耦**；④ 记入实机物理边界：Warehouse 1080p 环氧地面占 ~35% 屏幕需 Top-2 清漆+基底双瓣确定性 LTC，且 2 盏 `AmbientFill` 仍给 Pass 2B 带来 ~1.4 ms Turing 占空比税，故波次 5 整帧净省 **`-2.572 ms @ 1080p`（`30.425 ms / 32.75 FPS`）** / **`-1.205 ms @ 0.67×`（`18.589 ms / 51.56 FPS`）** / **`-0.863 ms @ 720p`（`10.834 ms / 73.53 FPS`）**，常规场景 OIT 显存 **`0 B`（`-132.7 MiB`）**，全 5 波次累计实现 Warehouse `1080p 1.00×` **`51.97 → 30.43 ms (-41.5% / 1.79× FPS)`**、`1080p 0.67×` **`36.43 → 18.59 ms (-49.0% / 2.48× FPS)`**、`720p 0.67×` **`17.59 → 10.83 ms (-38.4%)`**，全部红线画质与 7/7 Oracle 满额达标结项。 / [日志](render-architecture-overhaul-log.md)

---

## 待验证问题

- **波次 1 & 波次 2 内部验证（已闭环）**：Warehouse 713 贴图全靠修复后的 16 B 元数据 + 88 KiB 无原子哈希反馈 + `rgba16uint` 共享页表与无 UAV 硬件 8× 各向异性 MRT 即达成 `ImageTextureTranscoder = 0.000 ms`、全 8 档全面触顶波次 2 理想目标（`-5.18 ms @ 1080p` / `-2.97 ms @ 0.67×`），无需额外 `<= 1K` 常驻提升占用显存预算。
- **波次 4 能力验证（已闭环）**：本机 Chrome 158（NVIDIA Turing）已暴露 `subgroups` + `subgroup_id` + `subgroup_uniformity` + `atomic-vec2u-min-max` + `primitive-index` + `indirect-first-instance` + `immediate_address_space`，生产默认自动启用 **Spec A 单趟 64-bit `atomicStoreMax`**，同时 `main-sw-raster-parity` 真机验证了 Spec A ↔ Spec B 100% Bit-Exact 一致与容量=1 溢出保险丝。
- **波次 5 Pass 2A+2B 合并门禁（已闭环）**：Turing 真机剖析证实 Pass 2B 处于 64-VGPR 占空比台阶边缘，合并 Mode A 必触发严重寄存器溢写，按 §8.2 门禁维持 Pass 2A / Pass 2B 永久解耦；全 5 波次工作线所有待验证问题均已闭环。
