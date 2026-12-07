---
id: workstreams/v2-extreme-performance
state: current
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

[唯一主设计](../design/eengine-v2-extreme-performance-architecture-2026-12.md) · [日志](v2-extreme-performance-log.md) · [前序 5 波次闭环基线](render-architecture-overhaul.md) · [WebGPU 2026 能力合同](../WEBGPU.md) · [验证体系](../VALIDATION.md)

---

## 状态（2026-12-08）

- **当前状态**：**`V2-W1` 已闭合落库（提交 `8933e233`），四场景全特效实测严格快于 Wave 5 零回归；现已进入 `V2-W2`（光照频率革命）精确 ABI 定卡与施工阶段**（Wave 5 基线 `HEAD = f472d90a` / `.local/validation/engine-wave5-final-2026-12-07/wave5-results.json`，`V2-W1` 终验 `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`）。
- **`V2-W1` 结项摘要**：Sponza `1.00×` **`12.70 ms / 78.75 FPS`**（`-2.24 ms / -15.0%`、`mrtClasses = 2`、显存 `-151 MiB`）；Bistro `1.00×` **`16.91 ms / 59.15 FPS`**（`-0.52 ms`、`Fast MRT 3.26 → 2.77 ms`、`vt.evictions = 0`）；Warehouse `0.67×` **`18.52 ms / 53.78 FPS`**（`-0.07 ms / +2.22 FPS`、`1280×720`、`HZB 0.113 ms -56.5%`）；Warehouse `1.00×` **`30.27 ms / 33.18 FPS`**（`-0.15 ms`、0 报错、截屏还原完好）。
- **真实阻塞**：无。本机 Chrome 158 + GTX 1650 Ti 已验证支持 `atomic-vec2u-min-max` 与 `shader-f16`；`.local/bin/eengine-bc-encoder.exe` 在无头终端返回 `0xC0000142`（`"bc-page"` 运行时零解码路径已由合同测试验证，实景离线重烘焙标为环境受限未测）。

---

## 模块表

| 模块 | 目标与设计链接 | 1650 Ti 校准目标（Warehouse `1.00× / 0.67×`） | 验收口径 | 实测链接 / 未测 | 提交 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`V2-W1`** | 底座止血 + 零回归基建（1/8 HW VT Feedback / `bc-page` / `<=1K` 紧凑常驻 / 纯常驻零分支 Uber-PBR / Spec A 64w+LDS+脏瓦片 / 16px HZB / 深层 BVH 独立降级 / TSR LDS / HDR P3 & LUT / P0 活 Bug 全清）· [设计 §3](../design/eengine-v2-extreme-performance-architecture-2026-12.md#3-v2-w1-端到端架构闭环开工模块--精确-abi-与改动边界) | `30.27 / 18.52 ms`（已过，Sponza `12.70`、Bistro `16.91`，4 场景严格快于 W5 零回归） | [V2-W1 施工卡](#v2-w1底座止血零回归基建spec-a-脏瓦片与-tsr-lds) | `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`（12/13 Oracle PASS，59/59 合同单测 PASS；`bc-page` 实景重烘焙受 `0xC0000142` 限制未测） | `8933e233` |
| **`V2-W2`** | 光照频率革命（半分辨率 GI 预解算去 `ring9` + 分辨率感知 Compute Software VRS `2×2`/`1×1` + **方案 C：半分辨率 ContactAO 双边上采** + 撤 `AmbientFill` + Pass 2A/2B `f16` `<48 VGPR` + 粗糙面 MRP + Per-Tile 预采样光块 + 内联天空 + SPD Bloom + 单趟薄玻璃）· [设计 §2.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#22-v2-目标全局数据流与-4-波次职责边界) | **`~23–24 / ~13.8–15.0 ms`**<br>（净省 `5.5–6.5 ms`，`0.67×` 稳 60+ FPS） | 待 `V2-W1` 闭合后定卡 | 未测 | — |
| **`V2-W3`** | 软件 MegaLights（Screen Hi-Z 优先 + 相干 VSM / 1-spp ReSTIR + ReBLUR-lite 解调降噪）+ 2× GI/反射（棋盘格重要性采样 + 64 桶射线方向排序 + 屏幕回注/离线 `8 B/簇` 均色代理淘汰 `GiSceneQuery` + **方案 C：静镜头 `world cache` 降频** + SSSR 棋盘格/Mip 链/去 6.3% 硬顶）+ VSM 工业化防爆 · [设计 §2.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#22-v2-目标全局数据流与-4-波次职责边界) | **`~19.5–21 / ~11.8–13.0 ms`**<br>（再省 `2.3–3.0 ms`，`0.67× ~80 FPS`，破 17 灯断崖） | 待 `V2-W2` 闭合后定卡 | 未测 | — |
| **`V2-W4A`** | **主线极限冲刺（打穿 `10 ms` 几何与带宽物理墙）**：**方案 B** Nanite `MaterialDepth` 统一 VisBuffer（大三角仅 1 遍光栅，按 `(bankTuple, vtFormat)` 零分支全屏 Quad 着色，同步淘汰二次光栅、`NativeExecutionBins/Surface` 与无 Bindless Uber 税）+ **方案 A 修正版** `16 B/px` 紧凑 Fast G-Buffer（Pass 2A+2B 仅在 `<32 VGPR` 门禁实证后评估融合）+ **方案 D** 几何遍历/路由融合 + SW 早剔 + 分级动态 SSE（`1.0/1.5/2.0 px`）+ **方案 E** 默认 `0.67× TSR` 档 · [设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae) | **`14.5–16.5 / 8.5–10.5 ms`**<br>（1650 Ti 稳翻 `2.0× / 3.0×+`；RTX 3060/4060 级 `6.5–8.5 / 4.0–5.0 ms`） | 待 `V2-W3` 闭合后按真机剖析定卡 | 未测 | — |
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
  - **通过**：全部 A/B/C 硬门槛 PASS → 落盘 `.local/validation/v2-w1-*/` 原始数据与截屏、更新 [性能页](../performance/README.md) 摘要、向 [工作线日志](v2-extreme-performance-log.md) 追加 1 条 `<= 10` 行结论、更新本页顶部状态与模块表，1–3 个中文提交落库并停在 **`V2-W2`** 边界等待授权；
  - **可证否决 / 缩范围**：若实测某子项不满足盈亏点（例如 Uber-Standard 在某高材质变体下因额外分支使 `Fast MRT` 反而慢于基线 `> 0.2 ms`，或 `<=1K` 提升超出 `16` 采样纹理限制导致分箱反弹），保留实测对比证据，按 [设计 §4.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#42-gpu-能力与绑定预算按实际-pipeline-stage-核验) 收缩 `<=1K` 提升阈值（如收紧至 `<=512`）或对 Uber 变体拆清 `hasNormal`/`hasOrm` 热分支并同步登记至下方决策记录，严禁带回归强行结项；
  - **`V2-W2` 进入条件**：`V2-W1` 全部退出条件达标落库，且基于 `V2-W1` 真机逐 Pass 剖析确认 Pass 2A/2B 与 GI 的最新占比后，再冻结 `V2-W2`（Software VRS + 半分辨率 GI + `f16` + 撤 `AmbientFill`）精确 ABI 与施工卡。

- **停问**：遵循根 [AGENTS.md](../../AGENTS.md) 规则 4——模块内实测变差、局部回滚换方案、细节 bug 全部自主处理；仅在需改动卡外核心 ABI（如 `OEIM v6` 破坏性变更）、调整验收门槛、同一问题 3 种方案仍不达标或可能破坏 Native Shading 不变量时停下来询问。若 `atomic-vec2u-min-max` 或 `"bc-page"` 重烘焙工具链受环境限制，先完成其余全部卡内工作并如实标注未测项，不把缺项当完成。

---

## 决策记录

- `2026-12-07` / `V2-立项` / 采纳 V2 顶层取舍（Software VRS + 半分辨率 GI、两段式 Pass 1 演进、软件 MegaLights、屏幕回注+簇均色代理淘汰 `GiSceneQuery`、预烘焙 `bc-page` + `<=1K` 硬件阵列 + Uber-Standard PBR），按 V2-W1..W4 四波次推进，仅锁 V2-W1 精确 ABI。/ [主设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae)
- `2026-12-08` / `V2-W1 硬件红线与盈亏收敛` / 6 轮 GTX 1650 Ti 4 GB 真机实测确认 3 条硬件红线（64-VGPR 悬崖、4 GB 换页线、无 Bindless 大 `switch` Uber 税）：否决 Spec A `128w`（`+0.21 ms`）、Pass 2A 循环 `energyCompensation`（`+0.785 ms`）、内联深层 BVH 栈（`+0.51 ms`）、`512 MiB` 默认 VT 池与 `>96 VT` 急切 AVIF 提升；**仅对纯常驻场景保留零分支 Uber-PBR（Sponza `-45.8%`），多 Bank/多 VT 场景回退零分支特化 MRT 杜绝 `+0.30~0.55 ms` 负优化**，并校准 W1 帧时口径至 4 场景全零回归。/ `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`
- `2026-12-08` / `V2 极限方案正式纳入（A 修正版 / B / C / D / E）` / 基于 W2+W3 后几何前端将占帧时 `>50%`（`~10 ms`）的算术剖析，将 **方案 B（Nanite `MaterialDepth` 统一 VisBuffer）+ 方案 A 修正版（`16 B/px` Fast G-Buffer，保留 `<32 VGPR` 门禁否决盲目融合 Pass 2A+2B）+ 方案 D（几何遍历/路由融合 + SW 早剔 + 分级动态 SSE）+ 方案 E（`0.67× TSR` 默认档与 3 条跨波次纪律）** 升级为 **`V2-W4A` 主线波次**；同步将 **方案 C（半分辨率 ContactAO 双边上采、静镜头 `world cache` 降频）** 纳入 `V2-W2`/`V2-W3`，并拆分 1650 Ti 与 RTX 3060/4060 两档真实预期。/ [主设计 §1.2](../design/eengine-v2-extreme-performance-architecture-2026-12.md#12-已批准的-6-项顶层架构取舍与极限路线含纠偏后方案-ae)

---

## 待验证问题

1. ~~**本机 Chrome 158 是否对当前 Turing 驱动实际暴露 `atomic-vec2u-min-max`？**~~ **已验证（2026-12-07）**：本机 Chrome 158 + GTX 1650 Ti 已暴露并实跑 Spec A `64w` + LDS + `swDirtyTiles`；`128w` 触发 64-VGPR 悬崖已否决。
2. ~~**Uber-Standard PBR 合并后，Bistro / Warehouse 在 `Fast MRT` 上的真实寄存器与帧时变化？**~~ **已验证（2026-12-08）**：纯常驻 Sponza `Fast MRT` 降 **`-45.8%`**（整帧 `-2.0~2.3 ms`、显存 `-151 MiB`）；多 Bank/多 VT 场景（Bistro / Warehouse）因无 Bindless `switch(bank)` 倒亏 **`+0.30~0.55 ms`**，已确立 W1 仅纯常驻走 Uber-PBR、多 VT 保持零分支特化 MRT，终态由 W4A `MaterialDepth` 统一解决。
3. **V2-W2 落地 `f16` + 半分辨率 GI 后，Pass 2A 与 Pass 2B 各自 VGPR 是否均降至 `<32` 且合计采样纹理 `<= 16`？**（归属：`V2-W2` 实测剖析；决定 `V2-W4A` 方案 A 仅做 `16 B/px` Fast G-Buffer 还是进一步单趟融合光照。）
4. **V2-W4A `MaterialDepth` 按 `(bankTuple, vtFormat)` 分桶后，Bistro / Warehouse 的全屏 Quad 数量与 `dFdx/dFdy` 导数重建精度是否达到零回归与 `>= 1.8 ms` 净省？**（归属：`V2-W4A` 定卡前原型核验。）
