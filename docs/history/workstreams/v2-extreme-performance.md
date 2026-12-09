---
id: workstreams/v2-extreme-performance
state: history
verifies:
  files:
    - docs/design/eengine-v2-extreme-performance-architecture-2026-12.md
    - docs/workstreams/v2-extreme-performance-log.md
    - docs/VALIDATION.md
    - docs/WEBGPU.md
    - tools/gpu-oracle/registry.mjs
    - engine/tests/contract/m2-surface-directional-vt.test.mjs
    - engine/tests/contract/virtual-texture-residency.test.mjs
    - engine/tests/contract/texture-residency.test.mjs
    - engine/tests/contract/image-texture-product.test.mjs
    - engine/tests/contract/shading-program-specialization.test.mjs
    - engine/tests/contract/native-execution-bins.test.mjs
    - engine/tests/contract/surface-weather-w7.test.mjs
    - engine/tests/contract/native-temporal-math.test.mjs
    - engine/tests/contract/post-process-l0-l1.test.mjs
    - engine/tests/contract/webgpu-2026-capability.test.mjs
    - engine/tests/unit/view-geometry-r2.test.mjs
    - engine/tests/unit/gi-g3-light-grid.test.mjs
    - engine/tests/unit/gi-screen-probe.test.mjs
    - engine/tests/unit/opaque-deferred-lighting.test.mjs
    - engine/tests/oracle/2b-depth-equal-parity-gpu.mjs
    - engine/tests/oracle/main-sw-raster-parity-gpu.mjs
    - engine/tests/oracle/streaming-vt-feedback-gpu.mjs
    - engine/tests/oracle/virtual-texture-debug-gpu.mjs
    - engine/tests/oracle/hzb-conservative-gpu.mjs
    - engine/tests/oracle/m1-native-taa-post-sky-gpu.mjs
    - engine/tests/oracle/surface-weather-w7-gpu.mjs
    - engine/tests/oracle/sky-ibl-dfg-gpu.mjs
    - engine/tests/oracle/gi-screen-probe-gpu.mjs
    - engine/tests/oracle/gi-g3b-local-lights-gpu.mjs
    - engine/tests/oracle/post-process-l0-l1-gpu.mjs
---

# EEngine V2 极致性能架构重构工作线（AAA 2× 换代）

[唯一主设计](../design/eengine-v2-extreme-performance-architecture-2026-12.md) · [日志](v2-extreme-performance-log.md) · [前序 5 波次闭环基线](render-architecture-overhaul.md) · [WebGPU 2026 能力合同](../../WEBGPU.md) · [验证体系](../../VALIDATION.md)

---

## 状态（2026-12-08）

- **当前状态**：**`V2-W1`（`8933e233`）、`V2-W2`（`1d615e7b`）、`V2-W3`（`70f0c2c4`）与 `V2-W4A`（`c58f9064`）四波次主线性能闭环均已真机验收闭合落库，三场景六档全特效实现零回归连续提速**（Wave 5 `f472d90a` → `V2-W1` `8933e233` → `V2-W2` `1d615e7b` → `V2-W3` `70f0c2c4` → `V2-W4A` `c58f9064` / `.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`）。`V2-W4B`（AAA 材质/雾效/蒙皮生态扩展）按规划解耦，后续按需独立定卡。
- **`V2-W4A` 结项摘要（GTX 1650 Ti 4 GB / Chrome 158，0 报错，12/12 现役 GPU Oracle PASS，4 张 1080p 无 HUD 截屏目视完好）**：
  - **Warehouse `0.67×`（`1280×720 → 1080p TSR`）**：**`16.089 ms / 60.85 FPS`**（较 W3 **`-1.178 ms` 首次稳定破 60 FPS**；较 Wave 5 `1.00×` `30.425 ms` 提速 **`1.89×`**；TSR 全屏闪烁 `0.599 → 0.337` **`-43.7%`**、钢桁架 `1.022 → 0.289` **`-71.7%`**）；
  - **Warehouse `1.00×`**：**`25.790 ms / 38.59 FPS`**（较 W3 **`-1.745 ms`**、较 Wave 5 **`-4.635 ms`**；`SW micro-tri raster` `1.632 → 0.870 ms` **`-46.7%`**、`GI & environment` `3.330 → 3.001 ms` **`-0.329 ms`**、`NativeSurface` `1.003 → 0.799 ms` **`-20.3%`**、`NativeExecutionBins` `0.495 → ~0.10 ms` **`-80%`**）；
  - **Bistro `1.00× / 0.67×`**：**`14.367 ms / 69.61 FPS`**（`-0.210 ms`，较 Wave 5 `-3.055 ms`）与 **`9.377 ms / 106.64 FPS`**（`-0.524 ms`，较 Wave 5 `-2.774 ms` / `+48%` FPS）；
  - **Sponza `1.00× / 0.67×`**：**`10.896 ms / 91.78 FPS`**（`-0.055 ms`，较 Wave 5 `-4.039 ms`）与 **`6.656 ms / 150.25 FPS`**（`-0.207 ms`，首破 **150 FPS**，较 Wave 5 `2.23×` FPS）。
- **Turing 实机架构裁决（纯 `MaterialDepth` VisBuffer 否决 → 混合 Scheme 2B++ 胜出）**：原定方案 B 纯 `MaterialDepth` 统一 VisBuffer 经完整实机原型压测被证伪（Bistro `1.00×` `14.58 → 21.12 ms / +6.54 ms`、Sponza `1.00×` `10.95 → 11.89 ms / +0.94 ms`）：在 WebGPU/Turing 上大三角软件顶点拉取+重心插值慢于固定功能硬件插值器 `1.7–2.4×`、`emit` 全局 `atomicLoad` 撞击单 L2 缓存行（`1.20–1.94 ms`）、去索引损失 80% 硬件顶点缓存（`+0.35 ms`）且多桶粗 Hi-Z 退化。改为落地 **混合 Scheme 2B++（`SW_CLUSTER_MAX_EXTENT_PX = 16.0` + 保留硬件索引光栅与插值器 + `NativeExecutionBins` 4 B 空/一致瓦片头 + `deferred_pack_mrt_fast` + VT 组缓存 + 6×6 半率 GI/SSSR LDS + 4×4 GI 探针 LDS）**，同步交付 W4A-1 几何前端融合、W4A-2 16 B/px 干态天气收口与 `RenderQuality` / `0.67× TSR` 平衡预设。
- **真实阻塞**：无。本机 Chrome 158 + GTX 1650 Ti 已验证支持 `atomic-vec2u-min-max` 与 `shader-f16`；`.local/bin/eengine-bc-encoder.exe` 在无头终端返回 `0xC0000142`（`"bc-page"` 运行时零解码路径已由合同测试验证，实景离线重烘焙标为环境受限未测）。

---

## 模块表

| 模块 | 目标与设计链接 | 1650 Ti 校准目标（Warehouse `1.00× / 0.67×`） | 验收口径 | 实测链接 / 未测 | 提交 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`V2-W1`** | 底座止血 + 零回归基建（1/8 HW VT Feedback / `bc-page` / `<=1K` 紧凑常驻 / 纯常驻零分支 Uber-PBR / Spec A 64w+LDS+脏瓦片 / 16px HZB / 深层 BVH 独立降级 / TSR LDS / HDR P3 & LUT / P0 活 Bug 全清）· [设计 §3](../design/eengine-v2-extreme-performance-architecture-2026-12.md#3-v2-w1-端到端架构闭环开工模块--精确-abi-与改动边界) | `30.27 / 18.52 ms`（已过，Sponza `12.70`、Bistro `16.91`，4 场景严格快于 W5 零回归） | [V2-W1 施工卡](#v2-w1底座止血零回归基建spec-a-脏瓦片与-tsr-lds) | `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`（12/13 Oracle PASS，59/59 合同单测 PASS；`bc-page` 实景重烘焙受 `0xC0000142` 限制未测） | `8933e233` |
| **`V2-W2`** | 光照频率革命（半分辨率 GI 预解算 Scope 372 + Pass 2B `f16` 4-tap 双边 + Pass 2A Classify→Coarse→Fine 拆分 VRS + Sky-Only `z==0` Scope 373 + 低 VGPR Separate Translucency + ContactAO 满 `16×16` 去 Halo + SPD 2-Pass Bloom）· [设计 §2.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#22-v2-目标全局数据流与-4-波次职责边界) | **`28.25 / 17.67 ms`**（已过，Bistro `15.67 ms / 63.8 FPS`、Sponza `12.26 ms / 81.6 FPS`、6 子闭环全部净胜零回归） | [V2-W2 施工卡](#v2-w2光照频率革命半分辨率-gi组内压缩软件-vrsf16-与合批) | `.local/validation/v2-w2-2026-12-08/v2-w2-results.json`（6/6 GPU Oracle PASS，53/53 点名测试 PASS，4 张 1080p 截屏复核完好） | `1d615e7b` |
| **`V2-W3`** | 2× GI/SSSR + 软件 MegaLights + VSM 工业化（GI 棋盘格半探针 + `prev_meta` LDS + 64 桶方向排序世界追踪 + **方案 C：静镜头 `world cache` 1/4 降频与 0 birth** + SSSR `Refl/Classify` 满宽压紧棋盘格/间接 `Refl/Intersect`/4-Mip `PrevLitHistory`/去 6.3% 镜面硬顶 + MegaLights Mode A `16` / Mode B `wg_lights[32]`/Screen Hi-Z 局部阴影早退/`mega_1tap` VSM/ReBLUR-lite 解调降噪 + VSM 粗页强 HW/紧凑 `hw_tri_mask`/动态投影分桶/滚动缓存/Local VSM AlphaTest）· [设计 §2.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#22-v2-目标全局数据流与-4-波次职责边界) | **`27.54 / 17.27 ms`**（已过，Sponza `10.95 / 6.86 ms`、Bistro `14.58 / 9.90 ms` 破 100 FPS、6 档全胜且闪烁全面优于 W2） | [V2-W3 施工卡](#v2-w32-gisssr软件-megalights-与-vsm-工业化) | `.local/validation/v2-w3-2026-12-08/v2-w3-results.json`（12/12 现役 GPU Oracle PASS，16 份点名测试 PASS，4 张 1080p 截屏复核完好） | `70f0c2c4` |
| **`V2-W4A`** | **主线极限冲刺（几何融合 + 混合 Scheme 2B++ + 16 B/px 收口 + `0.67× TSR` 平衡预设）**：**方案 D** 遍历+路由融合 / `hierarchy_lod` SVD LDS / `select_groups` 延后冷元数据 / SW 21-VGPR 瘦身 & 24.8 预量化 / `SW_CLUSTER_MAX_EXTENT_PX = 16.0` / 保守边缘与平滑运动动态 SSE + **方案 A 修正版** 干态 `surfaceWeather` 留守 16 B/px & 6×6 半率 GI/SSSR LDS + **混合 Scheme 2B++**（实机否决纯 `MaterialDepth` VisBuffer `+6.54 ms`，落地 `NativeExecutionBins` 4 B 空/一致瓦片头、`deferred_pack_mrt_fast`、VT 组缓存、GI 4×4 探针 LDS 与 Mode A VRS 压紧）+ **方案 E** `RenderQuality` 与 `0.67× TSR` 平衡预设 · [设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae) | **`25.79 / 16.09 ms`**（已过，Warehouse `0.67×` 破 **60.85 FPS** 闪烁 `-43.7%`、`1.00×` 再降 `-1.75 ms`；Bistro `14.37 / 9.38 ms`；Sponza `10.90 / 6.66 ms` 破 **150 FPS**；全 6 档零回归） | [V2-W4A 施工卡](#v2-w4a主线极限冲刺几何融合动态-sse16-bpx-收口与混合-scheme-2b) | `.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`（12/12 现役 GPU Oracle PASS，48/48 点名测试 PASS，4 张 1080p 截屏复核完好） | `c58f9064` |
| **`V2-W4B`** | **独立 AAA 生态扩展（与 W4A 解耦）**：G-Buffer `shadingModelID` 材质生态（Decals / Sheen / Anisotropy / Skin SSS / 折射）+ `FogView` 局部阴影/3D 噪声图 + GPU Compute Skinning & `GpuScene` 零 GC 动态分桶 · [设计 §2.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#22-v2-目标全局数据流与-4-波次职责边界) | 画质与通用动态生态扩展（零主路径回归） | 按需独立定卡 | 未测 | — |

---

## 模块卡

### `V2-W1`：底座止血、零回归基建、Spec A 脏瓦片与 TSR LDS

- **整卡交付**：获准继续收口后，完成多 VT/多 Bank Uber-PBR 回退特化 MRT 与以下 6 条子闭环的集中验收（达到整卡退出条件后 1–3 个中文提交落库并停在 `V2-W2` 边界）：
  1. **1/8 分辨率无 UAV 硬件 VT Feedback 与 Pass 1 解耦**：`nativePacketVtFeedbackShader` + `ViewGeometryExecution.encodeVtFeedbackPass`（`240×135 rgba32uint + depth32float`，`lambda += -3.0 + mipBias`，64 帧 Halton 抖动，静镜头 1/4 摊销）与 `VirtualTextureFeedback` 的 `fold_hw_feedback`（同时输出 `wanted` 与 `used`）；**已删除** `mrtVtProbeActive`、`mrtVtPhase`、`is_mrt_vt_probe` 与死 `vtFeedback` 绑定代码，恢复 0 微三角自动跳过；对齐 `virtual_texture.ts` Data/Color `mipBias` 与 `stageGroup`；修复 `VirtualTextureResidency` `holdWindow` 与 `limited` 滞回防驱逐正反馈；
  2. **纹理流送升级与纯常驻零分支 Uber-PBR**：`ImageTextureCook.ts` 接通 `"bc-page"` 输出；`TextureResidency.ts` 支持 `"bc-page"` 零解码裁边直传与紧凑场景（`<=96 VT`）`<=1K` 常驻提升（4 GB 默认 `240 MiB` VT 池防换页，大显存可配 `512–1024 MiB`，`pump()` 放宽至 24 批、动态切分 `linearBytes`）；`UberStandardMaterialBindings.ts`（含 OEIM `channelMap` 与部分常量通道重映射）**仅对纯常驻、无 VT 混合的 `StandardMaterial` 启用**（如 Sponza `mrtClasses = 2`、`Fast MRT -45.8%`），多 Bank/多 VT 材质走原有零分支特化 MRT（避免无 Bindless `switch` 倒亏 `+0.30~0.55 ms`）；
  3. **几何前端 Spec A `64w`+LDS + `8×8` 脏瓦片位图 + 16 px 内部对齐 + 深层 BVH 独立降级**：内部渲染宽高在 `renderScale < 1.0` 时对齐 `16 px`（`1286×723 → 1280×720` 恢复偶数 SPD HZB）；Spec A `sw_raster_64` 保持 `@workgroup_size(64)` + `lane == 0u` LDS 提升（否决 `128w` 防 64-VGPR 悬崖）；引入 `swDirtyTiles`（~4 KiB @ 1080p）驱动按需清零与 `sw_merge_fs` 零触碰早退；`view_geometry_selection.ts` 新增 `prepare_deep_bvh_fallback` + `traverse_deep_bvh_fallback`（按 `hierarchyMaxDepth > 12` 独立派发，常规树 0 税且消除深度溢出白屏）；
  4. **TSR LDS 预取、Present RCAS 修正与完整 HDR 分级**：`NATIVE_TSR_ACCUMULATE_WGSL` `1.6 KiB` 动态边界 LDS 预取（`<= 10×10`，`0.67×` 精确 `<= 8×8`）+ 速度/元信息双线性过滤；TAA/TSR 去 `response_or_mask` 重复读并保持 `static_lock` 稳定护栏（TSR `0.0` 配 `lock_escape` / TAA `0.004`）；1:1 原生分辨率默认关闭 Present RCAS，修复 `packPresentRcasStrength` 连续性与 tone-mapped RCAS 含中心 `en` 钳制；`DisplayColorGrading.gradeHdrP3` 支持全 `toneMapping`、可配 `hdrPeakNits`/`hdrPaperWhiteNits` 与 sRGB/LogC `.cube` LUT；
  5. **全套已证实活 Bug 修复**：删除 `RendererCore.ts` 太阳 `fullInvalidate` 清空 `state.seed`；统一 `GiLightGrid` / `gi_surface_cache` / `GiDynamicClassifier` 为 `3.5 m`（含 `radius` 比较与空表免传）及 `native_surface.ts` 远场 `34–40 m`；`gi_screen_probe` `performance` 档 `oct_temporal` / `oct_spatial_sh` 升级 `@workgroup_size(4, 4, 4)`（4 探针/WG 满宽）并修复 `gi_edge_stabilize` 边界回退；接入 Fdez-Agüera 多散射 GGX 能量补偿（LTC 折叠进 `ctx.spec_fresnel` 0 额外 VGPR）；修复 `RT1` 雪面高光截断与 `RT3.y` 清漆+树叶 `subsurfacePower` 冲突；
  6. **零阻力 Compute 合批与空 RenderPass 清理**：合并 `LocalExposurePass`（5C→1C）、`VsmDepthBoundsPass`（2–5C→1C）、`LocalVsmPass`（6C→1C & 2–3C→1C）；延迟路径由 Pass 2B 对 `depth == 0` 写入完整背景写域，删除 `NativeSurface` 空清 HDR RenderPass。

- **目标**：闭合 [设计 §3](../design/eengine-v2-extreme-performance-architecture-2026-12.md#3-v2-w1-端到端架构闭环开工模块--精确-abi-与改动边界) 全部 6 条 `producer → product → direct consumers` 路径，在保持或提升画质的前提下显著压低冷编译墙、Pass 1/VT、SW 光栅、HZB、GI SIMD 与 TSR/Present 耗时，为 `V2-W2`（Software VRS + 半分辨率 GI）扫清底座障碍。

- **范围**：
  - **可改 Owner 与文件**：
    - VT/纹理/Uber-PBR：`VirtualTextureAbi.ts`、`VirtualTextureFeedback.ts`、`VirtualTextureResidency.ts`、`TextureResidency.ts`、`NativeMaterialBindings.ts`、`GpuNativeMaterialScene.ts`、`GpuNativeMaterialPublication.ts`、`AppearanceProgramRegistry.ts`、`StandardAppearanceGraph.ts`、`AppearanceGraphCompiler.ts`、`virtual_texture.ts`、`ImageTextureCook.ts`、`engine/tools/extreme-web-asset/cook.mjs`；
    - 几何/Pass 1/FrameGraph：`ViewGeometryExecution.ts`、`view_geometry_sw_raster.ts`、`view_geometry_route.ts`、`view_geometry_selection.ts`、`native_packet_visibility.ts`、`NativeExecutionBins.ts`、`native_execution_bins.ts`、`NativeSurface.ts`、`native_surface.ts`、`FrameProgramLowering.ts`、`RendererCore.ts`、`HierarchicalZBuffer.ts`；
    - 时域/后处理/GI/PBR/合批：`NativeTaaRuntime.ts`、`SurfacePresentPass.ts`、`DisplayColorGrading.ts`、`GiLightGrid.ts`、`GiDynamicClassifier.ts`、`GiScreenProbes.ts`、`gi_surface_cache.ts`、`gi_screen_probe.ts`、`native_environment_brdf.ts`、`lighting_brdf.ts`、`ltc_ggx.ts`、`deferred_surface_read.ts`、`native_surface_weather.ts`、`opaque_deferred_lighting.ts`、`native_transparency.ts`、`foliage/{octahedral_impostor,ground_cover}.ts`、`LocalExposurePass.ts`、`VsmDepthBoundsPass.ts`、`LocalVsmPass.ts` 及直接相关单测/Oracle。
  - **只读系统与明确非目标**：本卡**不动** Pass 2A ReSTIR 17 灯算法、不删 `AmbientFill`、不做 Software VRS、不做半分辨率 GI 预解算（全归 `V2-W2`）；不动 SSSR 棋盘格与 `GiSceneQuery` 淘汰、不动 VSM `hw_page*128`/粗页强 HW/Local VSM AlphaTest（全归 `V2-W3`）；不动 `SkinnedMesh` 与 G-Buffer `shadingModelID` 扩容（全归 `V2-W4`）。
  - **受影响的内部 ABI**：`VT_FEEDBACK_EMPTY_SLOT` 与 1/8 `vt_feedback_ids` 瞬态纹理；`swDirtyTiles` 瞬态位图；`RT3.y` 在 `has_coat && has_translucency` 组合下的 `oct12 + sub_power8` 打包；Uber-Standard `uber_slot_flags` 与 `Group 3` 规范化槽位；`OEIM v6` 外部资产格式**零破坏**（`"bc-page"` 已是现行合法格式）。

- **前置**：
  - `eengine-bc-encoder.exe`（owner：`engine/tools/texture-codec/BcPageEncoder.cpp` · 卡外既有产物）：**已就绪**（`.local/bin/eengine-bc-encoder.exe` 存在且自带收据）；若某环境缺失，Cooker 自动回退 AVIF 并标为未测 `"bc-page"` 重烘焙项，不阻断其余卡内工作；
  - `atomic-vec2u-min-max`（owner：本机 Chrome 158 / GPU 驱动 · 卡外硬件能力）：开工首步在真机读取 `WebGpuCapabilityRecord` 核实是否启用；若驱动未开放，Spec A 通过 WGSL 编译与能力单测校验，真机主测 Spec B + `swDirtyTiles`（明确记录 provenance，不把 Spec B 当 Spec A 达标）；
  - 现有静态验证资产（Warehouse / Bistro / Sponza 本地包）：卡内复用现役已发布资产跑运行时基准，另用单场景（如 Bistro 纹理子集或合成离线资产）做 `"bc-page"` 离线重烘焙对照验证，不要求一次性重烘焙全仓全部旧包才能闭合其余子项。

- **集中验收**（所有硬门均对照基线 `HEAD = f472d90a` / `.local/validation/engine-wave5-final-2026-12-07/wave5-results.json`，同一中端桌面 Turing GPU，严格串行执行）：
  - **A. 静态与逐个点名 Node 单元/合同测试（严禁全库测试）**：
    1. `npm run check:quick`（含三处 `tsc`、`check:docs`、WASM 收据）与 `npm --prefix engine run build:test` 0 错；
    2. 逐个点名 `node tools/test-node.mjs --strict` 运行以下 14 份直接相关文件（含本卡新增用例，预计 < 45 s，设超时 120 s）：
       - `engine/tests/contract/m2-surface-directional-vt.test.mjs`
       - `engine/tests/contract/virtual-texture-residency.test.mjs`
       - `engine/tests/contract/texture-residency.test.mjs`
       - `engine/tests/contract/image-texture-product.test.mjs`
       - `engine/tests/contract/shading-program-specialization.test.mjs`
       - `engine/tests/contract/native-execution-bins.test.mjs`
       - `engine/tests/contract/surface-weather-w7.test.mjs`
       - `engine/tests/contract/native-temporal-math.test.mjs`
       - `engine/tests/contract/post-process-l0-l1.test.mjs`
       - `engine/tests/contract/webgpu-2026-capability.test.mjs`
       - `engine/tests/unit/view-geometry-r2.test.mjs`
       - `engine/tests/unit/gi-g3-light-grid.test.mjs`
       - `engine/tests/unit/gi-screen-probe.test.mjs`
       - `engine/tests/unit/opaque-deferred-lighting.test.mjs`
  - **B. 串行真机 WebGPU Oracle（`npm run gpu-oracle -- <id>`，全绿 0 GPU/控制台报错）**：
    - 既有必过回归（11 项）：`2b-depth-equal-parity`、`main-sw-raster-parity`、`streaming-vt-feedback`、`virtual-texture-debug`、`hzb-conservative`、`m1-native-taa-post-sky`、`surface-weather-w7`、`sky-ibl-dfg`、`gi-screen-probe`、`gi-g3b-local-lights`、`post-process-l0-l1`；
    - 本卡新增/扩展判例（纳入以上或新注册 Oracle）：
      1. **`hw-vt-feedback-parity`（新增）**：验证多三角集群中非 0 号三角形精准请求正确 VT 页与 mip（彻底终结 `prim=0` 外推）、0 微三角场景 `NativeSurface = 0.00 ms`、60 帧稳态 `ImageTextureTranscoder = 0.00 ms` 且无驱逐抖动；
      2. **在 `main-sw-raster-parity` 扩展**：`swDirtyTiles` 脏瓦片清零/早退与全清 Bit-Exact 一致 + BVH 深度 >12 强制溢出降级粗叶无白屏；
      3. **在 `gi-g3b-local-lights` / `m1-native-taa-post-sky` / `surface-weather-w7` / `sky-ibl-dfg` / `post-process-l0-l1` 扩展断言**：相机 `200 m` 外 `GiLightGrid` 局部光非零；太阳连续移动 60 帧 `previousValid === true`（0 时域清空）；白炉粗糙金属多散射 GGX 能量误差 `< 2%`；雪面高光与雨湿树叶 `subsurfacePower` 无截断/丢失；`gradeHdrP3` 验证 AgX/ACES + sRGB `.cube` LUT 生效；TSR LDS 输出与参考差异 `< 1e-4`。
  - **C. 三场景真·全特效实测性能与零回归门槛（`bootstrapShading=false && mrtClasses>0 && giWorldReady && giBacklog=0` + 稳态采样，落盘 `.local/validation/v2-w1-*/`）**：
    - **红线硬门槛（必过，严禁带回归结项）**：
      1. **纯常驻 PSO 收敛与多 VT 零编译回归**：全常驻场景 Sponza `mrtClasses <= 4` 且显存净降 `>= 140 MiB`；多 VT 场景 Bistro 走零分支特化 MRT，纯材质编译 `fullMaterialMs <= 6,500 ms`（不劣于基线 `6,424 ms`）；
      2. **零死功核验**：Warehouse / Bistro / Sponza 稳态 `vt.evictions === 0` 且 `ImageTextureTranscoder = 0.000 ms`（消灭 Bistro 驱逐转码）；纯大三角对照下 `NativeExecutionBins + NativeSurface = 0.000 ms`；`warehouse_1080p_0.67x` 内部尺寸严格为 `1280×720`，`HierarchicalZBuffer/build <= 0.14 ms`（较基线 `0.260 ms` 降 `>= 45%`）；
      3. **整帧相对 Wave 5 基线硬底线（4 场景全部严格快于 Wave 5，零单项回归）**：
         - `sponza_1080p_1.00x`：**`<= 13.0 ms`**（较基线 `14.94 ms` 净省 `>= 1.9 ms`）；
         - `bistro_1080p_1.00x`（`?renderScale=1&quality=balanced`）：**`<= 16.5 ms`**（较基线 `17.42 ms` 净省 `>= 0.9 ms`）；
         - `warehouse_1080p_0.67x`：**`<= 18.3 ms`**（严格快于基线 `18.59 ms`）；
         - `warehouse_1080p_1.00x`：**`<= 30.0 ms`**（严格快于基线 `30.43 ms`，破 30 ms，绝不倒退）；
      4. **显存红线**：Sponza 开启 `<=1K` 提升后显存净降 `>= 140 MiB`；大场景常驻增量严格 **`<= +256 MiB`**（4 GB 默认 `240 MiB` VT 池不触发换页）；
      5. **视觉与稳定红线**：Warehouse / Bistro / Sponza 1080p 无 HUD 截屏逐张对照 Wave 5 复核（0 材质通道错位、`lumaMeanDiff <= 2.5/255`、粗糙金属无发黑、无 64×64 GI 去遮挡块缝、0 WebGPU/控制台报错）；`warehouse_1080p_0.67x` 全屏闪烁优于 Wave 5 `1.74%`，`restir-di-parity` 环氧闪烁 `<= 0.1%`。

- **判例与续跑**：
  - 所有 A/B 对比固定同一 Chrome/驱动、同一场景资产、同一相机轨迹与 60 帧预热窗口，分别记录 git hash 与 capability fingerprint；
  - 若中途失败，先按失败子闭环修补并只复跑受影响点名单测 + 对应 Oracle，最后再做一次全套串行集中验收，不重复无意义全库测试。

- **退出**：
  - **通过**：全部 A/B/C 硬门槛 PASS → 落盘 `.local/validation/v2-w1-*/` 原始数据与截屏、更新 [性能页](../../performance/README.md) 摘要、向 [工作线日志](v2-extreme-performance-log.md) 追加 1 条 `<= 10` 行结论、更新本页顶部状态与模块表，1–3 个中文提交落库并停在 **`V2-W2`** 边界等待授权；
  - **可证否决 / 缩范围**：若实测某子项不满足盈亏点（例如 Uber-Standard 在某高材质变体下因额外分支使 `Fast MRT` 反而慢于基线 `> 0.2 ms`，或 `<=1K` 提升超出 `16` 采样纹理限制导致分箱反弹），保留实测对比证据，按 [设计 §4.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#42-gpu-能力与绑定预算按实际-pipeline-stage-核验) 收缩 `<=1K` 提升阈值（如收紧至 `<=512`）或对 Uber 变体拆清 `hasNormal`/`hasOrm` 热分支并同步登记至下方决策记录，严禁带回归强行结项；
  - **`V2-W2` 进入条件**：`V2-W1` 全部退出条件达标落库，且基于 `V2-W1` 真机逐 Pass 剖析确认 Pass 2A/2B 与 GI 的最新占比后，再冻结 `V2-W2`（Software VRS + 半分辨率 GI + `f16` + 撤 `AmbientFill`）精确 ABI 与施工卡。

- **停问**：遵循根 [AGENTS.md](../../../AGENTS.md) 规则 4——模块内实测变差、局部回滚换方案、细节 bug 全部自主处理；仅在需改动卡外核心 ABI（如 `OEIM v6` 破坏性变更）、调整验收门槛、同一问题 3 种方案仍不达标或可能破坏 Native Shading 不变量时停下来询问。若 `atomic-vec2u-min-max` 或 `"bc-page"` 重烘焙工具链受环境限制，先完成其余全部卡内工作并如实标注未测项，不把缺项当完成。

---

### `V2-W2`：光照频率革命（半分辨率 GI、组内压缩软件 VRS、`f16` 与合批）

- **整卡交付**（基于 `V2-W1` 终验剖析 `8933e233` 冻结精确 ABI，连续完成以下 6 条子闭环，全绿验收后 1–3 个中文提交落库并进入 `V2-W3`）：
  1. **W2-A · 半分辨率 GI 预解算 + `shader-f16` Pass 2B（消灭全率 39 读 `ring9` 与 17-VGPR 占用）**：
     - 新增 `Opaque deferred/GI half-res resolve`（Scope `372`，`[ceil(W/2), ceil(H/2)]`，`@workgroup_size(8, 8)`）：在 `2×2` 内选取有效代表像素执行 `native_gi_sample`（去重 `ring9` 内 4 探针重复读，启用 `f16` SH-L1 且修复 `native_surface.ts:284` `len2Eps = 1e-7 → 1e-4` 防 FP16 FTZ），输出 3 张半分辨率瞬态纹理替换 Pass 2B 的 `b17..b19`（零新增采样纹理槽，严守 `<=16/16` Core）：`half_gi_diff` (`rgba16float`: diffuse irradiance + `gi_valid`)、`half_gi_spec` (`rgba16float`: local spec + `gi_sky`)、`half_gi_meta` (`rg32uint`: `pack4x8unorm(oct8N, conf, reactive)` + `bitcast<u32>(view_depth)`)；
     - Pass 2B 改为 4-tap 联合双边上采（乘全率 `RT0` 反照率保持像素级纹理锐度），并启用 `shader-f16`（对表面颜色/粗糙度/AO/累加器用 `f16`，严格保留 `reverse_z/position/view_depth/GGX alpha2/denom^2/sun incident/AmbientFill Stokes` 为 `f32`）；保留 `AmbientFill` 场景特化（保护 Warehouse 35% 反弹通量与 `restir-di-parity` 门禁，非 Warehouse 场景仍 0 成本）。
  2. **W2-B · Pass 2A 组内流压缩 `16×8` 软件 VRS（`2×2`/`1×1`）+ 粗糙面 Karis MRP + `f16`**：
     - `opaqueDeferredRestirModeAWgsl` 升级为 `@workgroup_size(16, 8)`（128 线程 = 4 Warp = 32 个 `2×2` Quad）：零额外 Pass/纹理，在 `~6 KiB` LDS 内完成分辨率感知分类（`1.00×`: `r >= 0.30`, `relZ <= 0.03`, `nDot >= 0.94`, 无 coat/trans；`<1.00×`: 方案 E 纪律收紧至 `r >= 0.40`, `relZ <= 0.018`, `nDot >= 0.96`）与流压缩至 `wg_work_px[128]`（全粗糙块 `128 → 32` 项 = 1 满宽 Warp，其余 3 Warp 立即早退），解调后在写回阶段乘回全率 `RT0` 反照率；
     - 同步启用安全 `shader-f16` 缩减 `StandardMaterial` 活寄存器，并对 `r >= 0.55` 无清漆电介质面光镜面走 Karis MRP（保持漫反射精确 Heitz Stokes 积分，`restir-di-parity <= 2.5%`）。
  3. **W2-C · Sky-Only `z==0` 硬件 Early-Z 绕过 `EnvironmentResolvePass`**：
     - 当 `!hasOit && !clouds && !fog && !lightShafts && !hasGroundCover && !hasImpostors && usesDeferred && (!physical || aerialDisabled)` 时（覆盖 Warehouse / Sponza 等全延迟无雾无云场景），Pass 2B 直接执行色度保持 `<= 4096.0` 峰值钳制，并用单趟 `depthCompare: "equal"` (`z = 0.0`) Sky-Only RenderPass 直接写入 `nativeHdr` 天空像素，彻底省去 `33.2 MiB` `Environment/FinalHDR` 全屏拷贝与 `0.35 ms` 独立 Compute（保持 `GI/captureLit` 无雾不变量）；含雾/云/OIT/大地形场景完整保留 `EnvironmentResolvePass`。
  4. **W2-D · 低 VGPR 快速 Separate Translucency**：
     - `native_transparency.ts`（`"separate"` 路径）以已有 Karis MRP 镜面 + 多极漫反射替代高寄存器 Top-2 Heitz LTC（上限 16 灯），方向阴影由 13-tap Castano PCF 改为 1-tap `vsm_sample_point`，去重 `sample_environment_dfg` 重复采样，按 `normalTS || coatNormalTS` 条件开启 `needsTangent` 隐式切线求导；保持 `cullModes: ["back", "front"]` 与零 TAA 污染不变量。
  5. **W2-E · ContactAO 消除 30.6% Halo 冗余追踪**：
     - `ContactAoPass` / `contact_ao.ts` 的 `@workgroup_size(16, 16)` 改为 100% 有效写出（不再浪费 30.6% 外圈 Halo 重复步进，LDS 3×3 边界夹紧 `[0..15]` 交由 Pass 2B 4-tap 双边平滑），消除 `~30%` 无效工作组。
  6. **W2-F · SPD 2-Pass Bloom（`11 Pass / 11 纹理 → 2 Pass / 2 Mip 纹理`）**：
     - `BloomPass.ts` 改为 2 张 mipmapped 瞬态纹理（`Bloom/pyramid` + `Bloom/up`，mip 0 兼容 `SurfacePresentPass` 与 `post-process-l0-l1-gpu.mjs`）：Pass 1 在单 `GPUComputePassEncoder` 内以 `3+3` 两趟 LDS 融合降采样（严格 `<= 4` Core storage textures，保留 `karis_weight` 13-tap 防萤火虫与惰性 1×1 哑纹理保护 `mockDevice`）；Pass 2 在单 `GPUComputePassEncoder` 内以 4-tap 双线性 Tent 完成渐进上采，使 `bloomOnlyMs <= 0.22 ms`（通过 `post-process-l0-l1` 0.32 ms 硬门）。

- **验收门槛（GTX 1650 Ti 4 GB，对比 `V2-W1` 基线 `8933e233`）**：
  - `npm --prefix engine run typecheck` + `build:test` 0 错；9 份直接相关点名 Node 合同/单测 53/53 PASS；
  - 6 项串行真机 GPU Oracle 全绿：`restir-di-parity`、`separate-translucency`、`gi-screen-probe`、`m1-native-taa-post-sky`、`2b-depth-equal-parity`、`sssr-production`；
  - 四场景真机终验实测（`.local/validation/v2-w2-2026-12-08/v2-w2-results.json`，0 报错，4 张 1080p 截屏目视完好，全部 6 子闭环严格净胜）：`warehouse_1080p_1.00x = 28.25 ms`（`-2.02 ms`）、`warehouse_1080p_0.67x = 17.67 ms / 55.36 FPS`（`-0.85 ms`）、`bistro_1080p_1.00x = 15.67 ms / 63.82 FPS`（`-1.24 ms`）、`sponza_1080p_1.00x = 12.26 ms / 81.59 FPS`（`-0.44 ms`）。注：Warehouse 实际几何 38% 环氧清漆地板 + 30% 细钢桁架决定了真实可 VRS 粗糙块占比约 20%，且删 `AmbientFill` 违反 35% 能量守恒、独立 RenderPass 倒亏 `+0.065 ms`，故 W2 已按硬件实证最优收口，后续由 W3（GI/SSSR/MegaLights/VSM）与 W4A（`MaterialDepth` + 16B G-Buffer + BVH 融合）继续打穿帧时。

---

### `V2-W3`：2× GI/SSSR、软件 MegaLights 与 VSM 工业化

- **整卡交付**（基于 `V2-W2` 终验剖析 `1d615e7b` 与全链路只读源码调研冻结精确 ABI，按 4 批子闭环推进，集中验收通过后 1–3 个中文提交落库并进入 `V2-W4A`）：
  1. **W3-1 · GI 2×（棋盘格半探针 + `prev_meta` LDS 提升 + 24 步漫反射 HiZ + 64 桶射线排序 + 静镜头 `world cache` 1/4 降频）**：
     - `GiScreenProbes.ts` / `gi_screen_probe.ts`：在 `params.prevDims.w` bit 1 编码 `checkerboard`（复位帧与 `lightingResponse === 1` 自动关闭），派发 `ceil(gridW/2) * gridH * spp` 射线（50% WG），`probeX = (slot % halfW) * 2 + ((probeY ^ frame) & 1)`；`oct_temporal` 在 `!probeTraced` 时保持 `wg_out_hist = wg_prev_hist`（杜绝奇偶衰减闪烁，保留 `probeTraced && validCount == 0` 淘汰语义）并用 `probeFrame = frame >> 1u` 驱动抖动槽位；将 5-tap `gi_prev_meta` 提升至 WG LDS（`80 → 5` 次/探针），漫反射 `gi_screen_trace` 上限由 `48 → 24`（逆向 `12`）并消除循环内 `textureDimensions`；
     - 复用现有 `counters` 缓冲（`16 B → 528 B` 增 `binCounts[64]`/`binCursors[64]`，0 新增绑定）与 `sortedMissQueue`（`+2 MiB`，屏幕总显存 `18.7 MiB <= 30 MiB`）实现 8×8 八面体 64 桶方向排序 + `gi_world_trace_cone(origin, dir, 42.0, 4.0)` 粗细锥体步进；
     - **方案 C**：`GiRenderer.ts` 暴露 `worldSdf.hasPendingWork`，当 `stepsSinceClear >= 96 && stationarySteps >= 64 && !worldDynamic` 时每 4 帧步进一次 `"GI/World"`（其余 3 帧跳过 ComputePass），`stationarySteps >= 128` 置 `birthBudget = 0` 消除稳态 `0.72–1.92 ms` 出生查询尖峰。
  2. **W3-2 · SSSR 2× 与画质上限解锁（满宽 `2×1` 棋盘格 + HZB 快筛 + 28 步粗糙 HiZ + SVGF-lite + 4-Mip `PrevLitHistory` + 去 6.3% 镜面硬顶）**：
     - `SssrAbi.ts` / `sssr_trace.ts` / `sssr_temporal.ts` / `SssrRuntime.ts`：使用 `SssrWorkSurface.packed_meta` bit 19 (`0x80000u`) 标记 `traced_this_frame`（结构体保持 16 B），历史有效且非诊断态派发 50% WG（每线程处理 `2×1` 对，HZB mip 0 快筛天空/平坦块，仅追踪活动奇偶像素，非候选自动回退配对像素保 100% Warp 满载，粗糙光线 `alpha >= 0.0225` 起始 `mip = 1` 且封顶 28 步）；`sssr_temporal` 扩充 `halo_ray_len[100]`（LDS 校验上限 `2560 → 3072 B`）使未追踪像素零额外 Pass 聚合 4 邻域并维持 `r < 0.08` 镜面零模糊，严格保留 `["Refl/Trace", "Refl/Denoise"]` 两 Pass；
     - `PrevLitHistory.ts` 分配最多 4 级 Mip（`+1.3 MiB`）并在 `"GI/CaptureLit"` 内用单趟 Alpha 加权 Karis LDS 降采，SSSR 粗糙反射按圆锥角度采样预滤波 Mip；移除 `SSSR_MIRROR_QUEUE_MAX = 4096`（6.32%）硬顶，按 `max(4096, tiles * 4)` 动态分配（总预算 `~38.4 MiB < 42 MiB`）。
  3. **W3-3 · 软件 MegaLights（消灭 17 灯断崖 + Screen Hi-Z 局部接触阴影早退 + 相干 `mega_1tap` VSM + ReBLUR-lite 解调降噪）**：
     - `restir_di.ts` / `opaque_deferred_lighting.ts` / `OpaqueDeferredLightingPass.ts` / `vsm_local_sampling.ts`：将 `wg_lights` 扩至 `32`（`3 KiB` LDS），`admitted > 32` 时按 `8×8` 瓦片活跃深度片协作聚合至多 32 盏唯一局部灯（消灭 17 灯 LDS 断崖）；Mode B Spatial G0 b10 绑定 `frame.depthPyramid`（`12/16` Core），Phase 1 先跑 8–12 步 Reverse-Z Hi-Z 短距局部接触阴影早退，遮挡像素 100% 跳过 Local VSM；新增 `mega_1tap`（IGN 抖动单 HW 比较采样 + `subgroups` 标量化）；Mode B Spatial 拆分输出解调漫反射/镜面至 1 趟 ReBLUR-lite 时空降噪 Pass（Scope `374`）再重调制回 `local_direct_out`（保持 Pass 2B 零变更且 `restirReservoirBytes` 严格等于 `W * H * 32`）。
  4. **W3-4 · VSM 工业化防爆（粗页强 HW + 紧凑 `hwIncidences` 消除 `hw_page×128` 笛卡尔积 + 动态刚体/蒙皮静态分离 + 太阳滚动缓存 + Local VSM AlphaTest & Wind WPO）**：
     - `vsm_geometry.ts` / `vsm_prepared_raster.ts`：SW 光栅门控增加 `(page_work.flags & 16u) == 0u`（强制粗页走 HW，根除 123 ms 原子尖峰）；基于 `wg_hw_hits` 写出紧凑 `hwIncidences: array<vec2u>` 彻底替代 `hw_page_count * 128` 笛卡尔积；
     - `GpuInstanceAbi.ts` 新增 `DynamicShadowCaster = 1 << 21` 并在 `view_geometry_instances.ts` / `vsm_depth_bounds.ts` / `view_geometry_cull.ts` / `RendererCore.ts` 贯通动静分桶（静场景 0 B 静态图集）；`VsmSettings.ts` / `VsmGeneration.ts` / `vsm_allocate_pages.ts` 增加 `sunDirectionHysteresisRad = 0.002` 滞回与首帧粗页保底预算（消灭首帧全亮块）；
     - `LocalVsmPass.ts` / `vsm_local_raster.ts` 保留 2-bin 不透明快路径，为含 `MASK`/Wind 材质按 `rasterClass` 补齐 `nativeCoverageEvaluationWgsl` 透明裁剪与 `foliage_wind_displace` + 按面局部脏失效。

- **验收门槛（GTX 1650 Ti 4 GB，对比 `V2-W2` 基线 `1d615e7b`）**：
  - `npm --prefix engine run typecheck` + `build:test` 0 错；16 份直接相关点名 Node 测试全部 PASS；
  - 12 项现役串行真机 GPU Oracle 全绿：`gi-screen-probe`、`gi-surface-cache`、`gi-g3b-local-lights`、`gi-g3a-local-invalidation`、`sssr-production`、`sssr-algorithm`、`restir-di-parity`、`vsm-n3`、`vsm-resident-raster`、`vsm-foliage-static-dynamic`、`vsm-local-invalidation`、`local-vsm`（注：`gi-light-change` / `gi-screen-motion` 依赖已退休 `epochCycles` 轮询口径，已由现役 G2/G3 Oracle 覆盖）；
  - 三场景六档真机全特效终验实测（`.local/validation/v2-w3-2026-12-08/v2-w3-results.json`，0 报错，4 张 1080p 截屏目视完好，6 档全胜）：`sponza_1080p_1.00x = 10.95 ms / 91.32 FPS`（`-1.31 ms`）、`sponza_1080p_0.67x = 6.86 ms / 145.72 FPS`、`bistro_1080p_1.00x = 14.58 ms / 68.60 FPS`（`-1.09 ms`）、`bistro_1080p_0.67x = 9.90 ms / 101.00 FPS`、`warehouse_1080p_0.67x = 17.27 ms / 57.99 FPS`（`-0.41 ms`）、`warehouse_1080p_1.00x = 27.54 ms / 36.52 FPS`（`-0.72 ms`，SSSR `-25%`、GI `-17%`、全屏/地板闪烁优于 W2）。

---

### `V2-W4A`：主线极限冲刺（几何融合、动态 SSE、16 B/px 收口与混合 Scheme 2B++）

- **整卡交付**（基于 `V2-W3` 终验剖析 `70f0c2c4` 与 Turing 真机实证完成以下 3 批端到端闭环，12/12 GPU Oracle 与 6 档真机基准全绿落库 `c58f9064`）：
  1. **W4A-1 · 方案 D 几何前端融合、遍历/路由热点消除与 SW 软光栅瘦身**：
     - `hierarchy_lod.ts` + `view_geometry_selection.ts`：在 `lane == 0u` 将视角不变的 2×2 SVD 投影参数 `(focal, w_length, parallel.xy)` 提升至 16 B LDS，并跳过均匀实例的 Gershgorin `hierarchy_conservative_scale`；在 `evaluate_bvh_node` 将 `!valid || !frontier` 检查前移到 `resolve_asset` 之前，将 16-word 元数据堆头校验提升至 WG LDS，消除 `traverse_level1_bvh` Round 0 重复解析；在 `select_groups` 将 `cold_cluster_meta_read` 延后至视锥/背面圆锥/SSE/HZB 剔除之后，支持 `subgroups` 时采用 0-barrier 子群压紧；
     - `view_geometry_route.ts` + `ViewGeometryExecution.ts` + `GeometryDemandSnapshot.ts`：`classify_cluster_ref` 加入保守子像素 AABB 剔除；`route_and_bin_clusters` / `scatter_hw_clusters` 子群归约（32→1 LDS 原子）；`cull_hw_mrt_triangles` 将 `wg_inst`/`wg_cluster` 提升至 `lane == 0u` LDS；空恢复帧早退 `prefix_and_finalize_queues` / `finalize_hw_cull_bins`；合并遍历+路由 ComputePass（`finish_groups` 折叠进 `prepare_route_dispatch`，严守 `<= 10` storage buffer 合同）及 `GeometryDemandSnapshot` 3→1 合并；
     - `view_geometry_sw_raster.ts` + `ResidentClusterAbi.ts`：顶点循环局部作用域直读 LDS 释放 21 VGPR；每顶点一次性预量化 24.8 定点 `wg_q_xy[128]` + `wg_z[128]` 与整数 `area2` 早剔；将 `SW_CLUSTER_MAX_EXTENT_PX` 由 `24.0` 收紧至 `16.0`（Warehouse SW 光栅 `1.632 → 0.870 ms` **`-46.7%`**；保留原位每三角 `atomicOr` 以避免 Turing `wg_dirty_mask` 额外循环回退）。
  2. **W4A-2 · 方案 A 16 B/px 干态天气收口 + 方案 D4/E 分级动态 SSE 与 `0.67× TSR` 平衡预设**：
     - `GpuNativeMaterialScene.ts` 将 `surfaceWeather` 强升 `extended`（32 B/px）收敛为仅在雨雪/潮湿实际生效时触发（`surface-weather-w7` 验证干/湿/雪全绿 `0.045 ms`）；
     - `RendererConfig.ts` / `RendererCore.ts` / `GeometryViewUniform.ts` / `AgentBridge.ts` / `ScenePresetV2.ts` / `index.ts` 新增 `RenderQuality = "quality" | "balanced" | "performance"`、`RENDER_QUALITY_PRESETS`（`balanced`: `renderScale: 0.67, sseThreshold: 1.5, motionSseScale: 2.0, peripherySseBoost: 0.35, enableTsr: true`）、`BALANCED_TSR_RENDERER_CONFIG` 与 `renderer.setQualityPreset()`（无参 `new Renderer()` 保持 `1.00×` 向后兼容），经 `camera_position.w` 贯通保守边缘径向 SSE 与平滑运动 SSE，并新增 `render-quality-presets.test.mjs`。
  3. **W4A-3 · 混合 Scheme 2B++ 极限收口（实机证伪纯 `MaterialDepth` VisBuffer 后落地）**：
     - 完整原型压测证伪纯 `MaterialDepth` 统一 VisBuffer 在 Turing 上倒亏（Bistro `+6.54 ms`、Sponza `+0.94 ms`），立即清退原型文件并保留零回归的硬件索引 Scheme 2B 骨架；
     - 落地 5 项经实机验证的零误差提速：① `native_execution_bins.ts` 4 B 空/一致瓦片头（跳过 85–99% 瓦片 124 B 全局读写与 256 字 LDS 清零，三场景均省 **`-0.31~-0.39 ms`**）并修正 `native-execution-bins-gpu.mjs` 陈旧偏移；② `deferred_surface_read.ts` + `native_packet_visibility.ts` 新增 `deferred_pack_mrt_fast`（Fast 档剔除 `StandardMaterial` 与 `RT3` 打包）并配合 `virtual_texture.ts` `NativeVtGroupLookup` 组级各向异性缓存（`NativeSurface` `-20.3%`）；③ `opaque_deferred_lighting.ts` 新增 `6×6` 半率 GI/SSSR 协作 LDS 预取与 DFG 复用（Warehouse `GI & environment` `3.330 → 3.001 ms` **`-0.329 ms`**，Bistro `-0.060 ms`）；④ `opaque_deferred_lighting.ts` + `restir_di.ts` Mode A VRS 分类早退、子群压紧与 `leanCoarse` 瘦身；⑤ `gi_screen_probe.ts` `gi_edge_stabilize` `4×4` 探针瓦片 LDS 预取。

- **验收门槛（GTX 1650 Ti 4 GB，对比 `V2-W3` 基线 `70f0c2c4`）**：
  - `npm --prefix engine run typecheck` + `build:test` 0 错；7 份直接相关点名 Node 合同/单测 **48/48 PASS**；
  - 12 项串行真机 GPU Oracle **12/12 PASS**：`native-execution-bins`、`2b-depth-equal-parity`、`hw-vt-feedback-parity`、`main-sw-raster-parity`、`view-geometry-precull`、`m3-virtual-geometry-culling`、`surface-weather-w7`、`m1-native-taa-post-sky`、`gi-screen-probe`、`sssr-production`、`restir-di-parity`、`separate-translucency`；
  - 三场景六档真机全特效终验实测（`.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`，0 报错，4 张 1080p 无 HUD 截屏目视完好，6 档全胜）：`warehouse_1080p_0.67x = 16.089 ms / 60.85 FPS`（`-1.178 ms`，首破 60 FPS，闪烁 `-43.7%`）、`warehouse_1080p_1.00x = 25.790 ms / 38.59 FPS`（`-1.745 ms`）、`bistro_1080p_0.67x = 9.377 ms / 106.64 FPS`（`-0.524 ms`）、`bistro_1080p_1.00x = 14.367 ms / 69.61 FPS`（`-0.210 ms`）、`sponza_1080p_0.67x = 6.656 ms / 150.25 FPS`（`-0.207 ms`）、`sponza_1080p_1.00x = 10.896 ms / 91.78 FPS`（`-0.055 ms`）。

---

## 决策记录

- `2026-12-07` / `V2-立项` / 采纳 V2 顶层取舍（Software VRS + 半分辨率 GI、两段式 Pass 1 演进、软件 MegaLights、屏幕回注+簇均色代理淘汰 `GiSceneQuery`、预烘焙 `bc-page` + `<=1K` 硬件阵列 + Uber-Standard PBR），按 V2-W1..W4 四波次推进，仅锁 V2-W1 精确 ABI。/ [主设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae)
- `2026-12-08` / `V2-W1 硬件红线与盈亏收敛` / 6 轮 GTX 1650 Ti 4 GB 真机实测确认 3 条硬件红线（64-VGPR 悬崖、4 GB 换页线、无 Bindless 大 `switch` Uber 税）：否决 Spec A `128w`（`+0.21 ms`）、Pass 2A 循环 `energyCompensation`（`+0.785 ms`）、内联深层 BVH 栈（`+0.51 ms`）、`512 MiB` 默认 VT 池与 `>96 VT` 急切 AVIF 提升；**仅对纯常驻场景保留零分支 Uber-PBR（Sponza `-45.8%`），多 Bank/多 VT 场景回退零分支特化 MRT 杜绝 `+0.30~0.55 ms` 负优化**，并校准 W1 帧时口径至 4 场景全零回归。/ `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`
- `2026-12-08` / `V2 极限方案正式纳入（A 修正版 / B / C / D / E）` / 基于 W2+W3 后几何前端将占帧时 `>50%`（`~10 ms`）的算术剖析，将 **方案 B（Nanite `MaterialDepth` 统一 VisBuffer）+ 方案 A 修正版（`16 B/px` Fast G-Buffer，保留 `<32 VGPR` 门禁否决盲目融合 Pass 2A+2B）+ 方案 D（几何遍历/路由融合 + SW 早剔 + 分级动态 SSE）+ 方案 E（`0.67× TSR` 默认档与 3 条跨波次纪律）** 升级为 **`V2-W4A` 主线波次**；同步将 **方案 C（半分辨率 ContactAO 双边上采、静镜头 `world cache` 降频）** 纳入 `V2-W2`/`V2-W3`，并拆分 1650 Ti 与 RTX 3060/4060 两档真实预期。/ [主设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae)

- `2026-12-08` / `V2-W2 光照频率革命收口与 Turing 寄存器/带宽实证` / 6 子闭环全部实机净胜（`1d615e7b`）：Bistro `1.00×` 突破 60 FPS 至 **`15.67 ms / 63.82 FPS`**（`-1.24 ms`），Sponza `1.00×` **`12.26 ms / 81.59 FPS`**（`-0.44 ms`），Warehouse `0.67×` **`17.67 ms / 55.36 FPS`**（`-0.85 ms`），Warehouse `1.00×` **`28.25 ms`**（`-2.02 ms`）。真机否决单趟 `16×8` VRS（`+2.062 ms` 64-VGPR 溢出，改为单 Pass 内 Classify→Coarse→Fine 3 趟拆分）与独立全屏 `AmbientFill` RenderPass（`+0.065 ms` DRAM RMW 税），并确认 W4A 方案 A 保持 Pass 2A/2B 独立（不盲融）。/ `.local/validation/v2-w2-2026-12-08/v2-w2-results.json`
- `2026-12-08` / `V2-W3 收口与 W4A 精确定卡` / `V2-W3`（`70f0c2c4`）全 6 档净胜（Sponza `10.95 ms / 91.3 FPS`、Bistro `14.58 ms / 68.6 FPS` & `0.67× 9.90 ms / 101 FPS`、Warehouse `17.27 / 27.54 ms`、SSSR `-25%`、GI `-17%`~`-35%`、12/12 现役 GPU Oracle PASS）。真机否决全局 Mode A 扩 `wg_lights[32]`（`+0.436 ms`）、单线程双像素 `2×1` SSSR（72-VGPR 溢出，改为 `Refl/Classify` 压紧队列 + 间接 `Refl/Intersect`）与超 `pageCapacity` 粗页预算；基于 W3 剖析（几何前端 + Pass 1 占 Warehouse 40.5% / Bistro 44.2%）冻结 `V2-W4A` 三批闭环施工卡。/ `.local/validation/v2-w3-2026-12-08/v2-w3-results.json`

- `2026-12-08` / `V2-W4A 收口与 Turing 混合 Scheme 2B++ 架构裁决` / 完整实机原型证伪纯 `MaterialDepth` 统一 VisBuffer（Bistro `1.00×` `+6.54 ms`、Sponza `+0.94 ms`：大三角软件顶点拉取+重心插值慢于固定功能硬件插值器 `1.7–2.4×`、`emit` `atomicLoad` 撞击单 L2 缓存行、去索引失 80% 顶点缓存）。果断回退并收敛至 **混合 Scheme 2B++（`SW_CLUSTER_MAX_EXTENT_PX = 16.0` + `NativeExecutionBins` 4 B 空/一致瓦片头 + `deferred_pack_mrt_fast` + VT 组缓存 + `6×6` 半率 GI/SSSR LDS + `4×4` GI 探针 LDS）**，同步交付 W4A-1 几何融合、W4A-2 16 B/px 干态天气与 `RenderQuality` / `0.67× TSR` 平衡预设（`c58f9064`），三场景六档全胜（Warehouse `0.67×` **`16.089 ms / 60.85 FPS`** 首破 60 帧且闪烁 `-43.7%`、Warehouse `1.00×` `25.790 ms`、Bistro `14.37 / 9.38 ms`、Sponza `10.90 / 6.66 ms` 破 150 FPS；12/12 GPU Oracle PASS）。真机同时否决 `sw_raster_64` `wg_dirty_mask`（`+0.225 ms`）、ContactAO `6×6` LDS（`+0.036~0.090 ms`）、TAA `pack4x8unorm`（`+0.065~0.240 ms`）、Mode B Spatial VGPR 缓存与 L2 BVH 深度门控。/ `.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`

---

## 待验证问题

1. ~~**本机 Chrome 158 是否对当前 Turing 驱动实际暴露 `atomic-vec2u-min-max`？**~~ **已验证（2026-12-07）**：本机 Chrome 158 + GTX 1650 Ti 已暴露并实跑 Spec A `64w` + LDS + `swDirtyTiles`；`128w` 触发 64-VGPR 悬崖已否决。
2. ~~**Uber-Standard PBR 合并后，Bistro / Warehouse 在 `Fast MRT` 上的真实寄存器与帧时变化？**~~ **已验证（2026-12-08）**：纯常驻 Sponza `Fast MRT` 降 **`-45.8%`**（整帧 `-2.0~2.3 ms`、显存 `-151 MiB`）；多 Bank/多 VT 场景（Bistro / Warehouse）因无 Bindless `switch(bank)` 倒亏 **`+0.30~0.55 ms`**，已确立 W1 仅纯常驻走 Uber-PBR、多 VT 保持零分支特化 MRT。
3. ~~**V2-W2 落地 `f16` + 半分辨率 GI 后，Pass 2A 与 Pass 2B 各自 VGPR 是否均降至 `<32` 且合计采样纹理 `<= 16`？**~~ **已验证（2026-12-08）**：Pass 2B 经半分辨率 GI + `f16` 净省 `-1.575 ms`（Warehouse）/`-0.827 ms`（Bistro），但 Turing 实测 Pass 2A（Heitz LTC）与 Pass 2B（GI+SSSR+Sun+AmbientFill）均仍 `>32 VGPR`（单趟 `16×8` VRS 即触发 `+2.062 ms` 溢出），故明确锁定 **W4A 方案 A 仅做 `16 B/px` 紧凑 Fast G-Buffer，绝不盲融 Pass 2A+2B**。
4. ~~**V2-W4A `MaterialDepth` 按 `(bankTuple, vtFormat)` 分桶后，Bistro / Warehouse 的全屏 Quad 数量与 `dFdx/dFdy` 导数重建精度是否达到零回归与 `>= 1.8 ms` 净省？**~~ **已验证并证伪（2026-12-08）**：纯 `MaterialDepth` 统一 VisBuffer 在 GTX 1650 Ti 上因大三角软件顶点拉取+重心插值、`emit` 单缓存行 `atomicLoad` 与去索引失 80% 硬件顶点缓存导致 Bistro `+6.54 ms`、Sponza `+0.94 ms` 显著倒退；已改为 **混合 Scheme 2B++（`SW_CLUSTER_MAX_EXTENT_PX = 16.0` + 4 B `NativeExecutionBins` 瓦片头 + `deferred_pack_mrt_fast` + VT 组缓存）**，在全部 6 档实现零回归净胜（Warehouse `0.67×` 破 `60.85 FPS`、`1.00×` 再降 `-1.745 ms`）。
