---
id: design/eengine-v2-extreme-performance-2026-12
state: history
verifies:
  files:
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/VALIDATION.md
    - docs/architecture/native-shading.md
    - docs/porting/renderer.md
    - docs/workstreams/v2-extreme-performance.md
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/shaders/hzb_reduce.ts
    - engine/src/shaders/view_geometry_sw_raster.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/subgroup_primitives.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_execution_bins.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/surface/DisplayColorGrading.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/GpuTextureRefAbi.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/UberStandardMaterialBindings.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/material/StandardAppearanceGraph.ts
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/shaders/native/native_environment_brdf.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/shaders/physical_sky_ibl.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/shaders/ltc_ggx.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/gi/GiLightGrid.ts
    - engine/src/render/gi/GiDynamicClassifier.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/render/post/LocalExposurePass.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/render/vsm/LocalVsmPass.ts
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/extreme-web-asset/cook.mjs
    - engine/tools/extreme-web-asset/native-profiles.mjs
---

# EEngine V2 极致性能架构设计：面向 AAA 级通用动态场景的 2× 渲染换代

[执行工作线](../workstreams/v2-extreme-performance.md) · [日志](../workstreams/v2-extreme-performance-log.md) · [产品边界](../../PRODUCT.md) · [WebGPU 2026 能力合同](../../WEBGPU.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [来源账本](../../porting/renderer.md) · [验证体系](../../VALIDATION.md)

---

## 1. 产品合同与顶层架构决策

### 1.1 问题陈述与产品合同

首轮全 5 波次重构（见[前序工作线](../workstreams/render-architecture-overhaul.md)）已完成 G-Buffer-First 帧序反转、方案 2B 混合 MRT、2 缓存 GI、单瓣反射、Hybrid SW+HW 几何与 ReSTIR DI 落地，但在脱离 Warehouse / Bistro / Sponza 三静态示例、按**通用 AAA 生产负载**核验后，暴露出两类根本瓶颈：

1. **物理利用率远低于屋顶线**：在参照卡（中端桌面 NVIDIA Turing，实效 DRAM 带宽 `~120 GB/s`，~4.5 TFLOPS FP32，64-VGPR 占用率台阶）上，全特效 `1080p 1.00×` 全帧唯一 DRAM 流量理论下限仅 `~5.0–6.2 ms`（`~600–750 MB/帧`），但现役实测落在 `~30.4 ms`（慢 `~5×`）。真实瓶颈是 **64-VGPR 占用率崩塌、100% 全分辨率 `1×1` 着色、Pass 1 内 3 跳软件 VT 与 `mrtVtProbeActive` 死功、几何前端 3–4× 顶点变换与高密度固定税、非排序 SDF 追踪、TSR 零 LDS 预取**。
2. **跨场景扩展断崖与体验墙**：`prim=0` 错误外推污染 VT 反馈 + 32 帧探测驱动驱逐抖动；17 盏灯关闭全场景 LDS 缓存 + Mode B 发散打穿 64 MiB VSM 图集；太阳微动 1-ULP 清空 100% VSM 页并炸毁 TAA/SSSR/ReSTIR 三套时域历史；50 个标准 PBR 材质触发 `35–44 s` PSO 冷编译墙；`GiLightGrid` 2.8 m vs 3.5 m 漂移；SSSR 6.3% 镜面队列硬顶；VSM `hw_page*128` 笛卡尔积与粗页 SW 原子风暴导致 `123 ms` p95 尖刺。

- **V2 目标产品合同**（严格遵守 [WEBGPU.md](../../WEBGPU.md) WebGPU 2026 Desktop，不依赖未稳定 Bindless / MDI / Mesh Shader / HWRT / Async Compute）：
  - **两档实测硬件基线**：
    - **参照约束卡（移动版 Turing / GTX 1650 Ti 4 GB，50W，`~120 GB/s` 实效带宽）**：作为本仓严格回归与极限压榨标尺；支持 `core-features-and-limits`、`subgroups`、`primitive-index`、`shader-f16`、`texture-compression-bc` 与 `atomic-vec2u-min-max`（缺失可选扩展时走等价 Core specialization）。
    - **中端桌面主流卡（RTX 3060 / 4060 级，`~280–320 GB/s`，8–12 GB）**：作为标准桌面 AAA 体验档。
  - **两档真实可兑现性能目标（重型写实场景：55M 三角 + 实时 GI + 混合反射 + 多光源 + AO + 透明 + 时序重建）**：
    - **参照约束卡（GTX 1650 Ti 4 GB，基线 `1.00× = 30.43 ms` / `0.67× = 18.59 ms`）**：
      - `1080p 1.00×` 终态（W1–W4A 全闭合）：**`14.5 ~ 16.5 ms` GPU（`60 ~ 69 FPS`，较 Wave 5 稳翻 `2.0×`）**；
      - `1080p 0.67×` TSR 默认档（方案 E）：**`8.5 ~ 10.5 ms` GPU（`95 ~ 118 FPS`，较 Wave 5 `1.00×` 提速 `3.0×+`）**；
    - **中端桌面主流卡（RTX 3060 / 4060 级）**：
      - `1080p 1.00×`：**`6.5 ~ 8.5 ms` GPU（`120+ FPS`）**；
      - `1080p 0.67×` TSR：**`4.0 ~ 5.0 ms` GPU（`200+ FPS`）**；
    - **跨场景扩展硬底线**：
      - 局部阴影（20–200 动态局部光）：**`O(1)` 稳定 `2.2 ~ 3.0 ms`**（消除 17 灯与 `11.45 ms` Mode B 断崖）；
      - VSM 稳态与太阳慢移：**无 `1.0` 全亮闪烁块、零时域历史清空、`p95 < 18 ms`**；
      - 标准 PBR 冷编译：纯常驻场景由 Uber-PBR 压至 `<= 2` PSO；多 Bank/多 VT 兆级场景先保持零分支特化 MRT 杜绝运行时负优化，最终由 W4A `MaterialDepth` 统一 VisBuffer 兼顾低 PSO 与零分支执行。
  - **WebGPU 2026 / Turing 真机已证 3 条硬件红线（指导 W1–W4 全部设计边界）**：
    1. **64-VGPR 占用率悬崖**：Turing 单 Shader 跨过 64 VGPR 会将活跃 Warp 减半（实证：SW Spec A `128w` 反慢 `+0.21 ms`、Pass 2A 循环携载 3 个 VGPR 回归 `+0.785 ms`、内联深层 BVH 栈回归 `+0.51 ms`）。因此严禁在未将子 Pass 压至 `<32 VGPR` 前盲目合并重型 Shader（如 Pass 2A + Pass 2B 直接融合）。
    2. **4 GB 显存 WDDM 换页线**：4 GB 显存上 `512 MiB` 默认 VT 池会触发 PCIe 换页（桌面默认保持 `240 MiB`，仅大显存适配器按配额上浮）；非 `"bc-page"` 的旧 AVIF 兆级场景（`>96 VT`）不做急切 `<=1K` 提升，防冷启动解码阻塞 60–90 s，紧凑场景（`<=96 VT`）与预烘焙 `"bc-page"` 资产全量直传提升。
    3. **无 Bindless 下大 `switch(bank)` Uber-PBR 盈亏边界**：纯常驻/单 Bank 场景（如 Sponza）Uber-PBR 零分支让 `Fast MRT` 提速 **`-45.8%`**、整帧省 `2.0–2.3 ms`；但多 Bank + 多 VT 场景（如 Bistro / Warehouse）在无 Bindless 下模拟 `switch(bank)` 会引入 **`+0.30 ~ +0.55 ms`** 分支与 VGPR 税。因此 W1 仅对纯常驻场景启用 Uber-PBR，多 VT/多 Bank 场景保持零分支特化 MRT，由 W4A `MaterialDepth` 统一 VisBuffer 彻底绕开无 Bindless 困局。
  - **通用动态负载覆盖**：高密度微三角（`>10M`）、`100–200+` 独特 2K/4K 贴图、`20–200` 动态局部光与阴影、移动太阳/刚体/蒙皮角色、高密风动植被、大面积镜面/湿滑路面、多层玻璃与局部雾。
  - **显式非目标**：不恢复任何退休链（[历史架构摘要](../../architecture/history-summary.md)）；不引入通用解释器 VM（严守 [Native Shading 不变量](../../architecture/native-shading.md)）；不建立兼容 A/B 运行时桥接；不把 4 GB 设备作为复杂大场景全特效保证（[PRODUCT.md](../../PRODUCT.md)）。

### 1.2 已批准的 6 项顶层架构取舍与极限路线（含纠偏后方案 A–E）

以下 6 项结构决策已获产品授权，构成 V2 全线（W1–W4）的唯一主干：

| # | 结构决策 | 选定路线与上游对标 | 否决的最强备选与原因 | 已接受的取舍与画质护栏 |
| :---: | :--- | :--- | :--- | :--- |
| **D1** | **光照频率解耦** | **Compute Software VRS (`2×2` 平坦粗糙 + `1×1` 边缘高光) + 半分辨率预解算漫反 GI/AO + 半分辨率 ContactAO 双边上采**（对标 `id Tech 8` VRCS、Activision *Call of Duty*、UE5 Lumen / Decima） | 否决维持 `1×1` 全像素硬算 LTC + Pass 2B 内联 39 读 `ring9` + 全率 ContactAO：占去 33–46% 整帧且突破 64-VGPR 悬崖 | 接受 `r >= 0.30` 平坦区域 `2×2` 光照求值再乘全率 `RT0/RT1`；护栏：轮廓边、法线跃变、镂空与 `r < 0.30` 镜面强制 `1×1` 全率；`0.67×` 下收紧边缘分类防与 TSR 叠加变糊 |
| **D2** | **Pass 1 材质前端（Turing 实机裁决：混合 Scheme 2B++ 胜出）** | **两段实证演进**：V2-W1 落地 **增强型方案 2B（独立 1/8 HW VT Feedback + Spec A 64w/LDS/脏瓦片 + 纯常驻零分支 Uber-PBR + 多 VT 零分支特化 MRT）**；**V2-W4A 实机证伪纯 `MaterialDepth` 统一 VisBuffer 后收敛为混合 Scheme 2B++**（`SW_CLUSTER_MAX_EXTENT_PX = 16.0`、保留硬件索引光栅与固定功能插值器、`NativeExecutionBins` 4 B 空/一致瓦片头、`deferred_pack_mrt_fast` 与 VT 组级各向异性缓存） | 否决在多 Bank/多 VT 场景强推单 Shader 大 `switch` Uber-PBR（`+0.30~0.55 ms`）；**W4A 真机原型否决纯 `MaterialDepth` 统一 VisBuffer**（大三角软件顶点拉取+重心插值、单缓存行 `atomicLoad` 与去索引失 80% 顶点缓存导致 Bistro `+6.54 ms` / Sponza `+0.94 ms`） | 大于 `16 px` 簇走硬件索引 MRT 保留 80% 顶点缓存与免费硬件插值器，真微三角（`<= 16 px`）走 Spec A SW 软光栅，配合 4 B `NativeExecutionBins` 瓦片头将分箱开销压至 `~0.10 ms`（`-80%`） |
| **D3** | **直接光与局部阴影** | **全链路 `f16` (`<48 VGPR`) + 粗糙面 Karis MRP + Per-Tile 预采样光块 + “软件 MegaLights”（Screen Hi-Z 优先 → 低灯数波前标量化相干 VSM / 高灯数 1-spp ReSTIR + ReBLUR-lite 解调降噪）**（对标 UE5.5 MegaLights、NVIDIA RTXDI + ReBLUR） | 否决保留全局 `admitted <= 16u` + Mode B 发散 8-tap VSM PCSS + Pass 2B `AmbientFill`：17 灯即断崖、4 阴影灯爆 `10.05 ms`、`AmbientFill` 跨房漏光且占 `+1.44 ms` | 接受 >8 阴影灯走 1-spp 重要性采样 + 解调时空降噪；护栏：解调保持 Albedo/法线锐利、去遮挡即时重置防鬼影、低粗糙度保留确定性高光护栏 |
| **D4** | **GI 离屏表面获取与 2× 追踪（含方案 C 时间分摊）** | **屏幕 G-Buffer 回注 + 离线 Cook 期 `8 B/簇` 均色代理** 取代软件 BVH `GiSceneQuery`；配合 **棋盘格重要性采样探针 + 64 桶射线方向排序 + 静镜头 `world cache` 降频 + 棋盘格半分辨率 SSSR & `PrevLitHistory` 粗糙度 Mip 链**（对标 `id Tech 8` SIGGRAPH 2025、AMD Brixelizer GI-1.0） | 否决移植 UE5 Lumen 加载期硬件光栅 Mesh Surface Cards（无 Bindless WebGPU 复杂度过高，[porting/renderer.md](../../porting/renderer.md) 已否决）；否决保留 64–128 MiB 三角缓存与 `1.4 ms` 出生尖刺 | 接受从未入镜离屏几何用簇均色代理（入镜后自动由屏幕 G-Buffer 刷新）；护栏：镜面仍走 Hi-Z + `PrevLitHistory` + 精细 SDF；主光照与运动阴影永不做 `<1/2` 降频防拖影 |
| **D5** | **纹理流送与编译底座** | **预烘焙 `"bc-page"`（接回 `BcPageEncoder.cpp`）+ 紧凑场景（`<=96 VT`）及 `"bc-page"` 默认 `<=1K` 常驻 `texture_2d_array` + 按显存分级 VT 物理池（4 GB 默认 `240 MiB`，大显存可配 `512–1024 MiB`）+ 纯常驻零分支 Uber-PBR** | 否决运行时 528² AVIF 反复转码；否决 4 GB 卡硬开 `512 MiB` VT 池（换页）与兆级旧 AVIF 急切全量 `<=1K` 提升（冷启动阻塞 60–90 s）；否决多 VT 场景强上大 `switch` Uber-PBR | 接受离线资产包体略增（RDO BC7/BC5 + Zstd）换零解码零转码；保留 AVIF 降级兼容；`UberStandardMaterialBindings` 完整支持 OEIM `channelMap` 与部分常量通道重映射保证逐像素等价 |
| **D6** | **极限带宽、几何墙与超分优先（方案 A 修正版 / D / E）** | ① **方案 A 修正版**：Fast G-Buffer 压至 **`16 B/px`**（`RT0+RT1+RT2`，`RT3` 仅扩展材质按标志读写），Pass 2A+2B 严守 `<32 VGPR` 门禁不盲目融合；② **方案 D**：BVH 遍历/路由融合 + SW 软光栅早剔 + **分级动态 SSE**（Quality `1.0 px` / Balanced & `0.67×` `1.5 px` / Perf `2.0 px`）；③ **方案 E**：先压榨 `1.00×` 极限，最终推出 **`0.67× TSR` 默认性能画质档**，W2–W4 全程守住 3 条零成本超分纪律 | 否决不经 VGPR 门禁强行合并 Pass 2A+2B 为单 Shader（Turing 64-VGPR 悬崖 + 16 纹理上限必倒挂）；否决在 `1.00×` 保留 `10 ms` 几何固定税而不打穿遍历/SW 墙（否则 `0.67×` 下几何占比超 60% 锁死上限） | 方案 E 3 条纪律：① 坚守 16 px 内部对齐（W1 已完成）；② W2/W3 空间滤波与 VRS 阈值分辨率感知（保 `mipBias = log2(scale)`）；③ 持续压低几何固定税与 `1.00×` 底座，避免 `0.67×` 返工 |

---

## 2. 现役与 V2 全局架构边界（Owner、数据流与 4 波次划分）

### 2.1 现役核心病灶与源码入口（仅列影响 V2 切换的事实）

- **Pass 1 ↔ VT 反馈损坏与跳过失效**：[FrameProgramLowering.ts](../../../engine/src/render/program/FrameProgramLowering.ts)（`mrtVtProbeActive` 置 `microDispatch = undefined`）、[native_packet_visibility.ts](../../../engine/src/shaders/native/native_packet_visibility.ts)（索引化 MRT 深度预通硬编码 `primitive = 0u`）、[native_execution_bins.ts](../../../engine/src/shaders/native/native_execution_bins.ts)（32 帧轮询 + `uniform_prim_flag` 误置）、[VirtualTextureResidency.ts](../../../engine/src/gpu/VirtualTextureResidency.ts)（`holdWindow = 4/16` 与 `limited` 翻回 `false` 导致 6 帧早退驱逐；`linearBytes` 静态 50/50 切分；`pump()` 8-Batch 分片锁）、[virtual_texture.ts](../../../engine/src/shaders/virtual_texture.ts)（Data 路径漏 `mipBias` 击穿 `stageGroup`）。
- **冷编译与 3 跳 VT 税**：[StandardAppearanceGraph.ts](../../../engine/src/material/StandardAppearanceGraph.ts)、[AppearanceGraphCompiler.ts](../../../engine/src/material/AppearanceGraphCompiler.ts)、[NativeMaterialBindings.ts](../../../engine/src/gpu/NativeMaterialBindings.ts)（可选贴图子集、常量折叠、采样器/VT 格式子集乘性分裂 `ProgramKey`）；[VirtualTextureAbi.ts](../../../engine/src/gpu/VirtualTextureAbi.ts) 默认 `promoteSmallVirtualTextures = false` 且 [TextureResidency.ts](../../../engine/src/gpu/TextureResidency.ts) 拒绝 `"bc-page"` 提升；[ImageTextureCook.ts](../../../engine/src/assets/codec/ImageTextureCook.ts) 与 [cook.mjs](../../../engine/tools/extreme-web-asset/cook.mjs) 未接通已编好的 [BcPageEncoder.cpp](../../../engine/tools/texture-codec/BcPageEncoder.cpp)。
- **几何与 HZB 固定税**：[view_geometry_sw_raster.ts](../../../engine/src/shaders/view_geometry_sw_raster.ts)（Spec A 仍为 `@workgroup_size(64)` 且无 LDS hoist；全屏清屏与无脏瓦片早退合并）；[RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)（`Math.floor(dim * scale)` 产生奇数 `1286×723`，使 [hzb_reduce.ts](../../../engine/src/shaders/hzb_reduce.ts) 退化 NPOT 慢路径）；[view_geometry_route.ts](../../../engine/src/shaders/view_geometry_route.ts)（`status != 0u` 整批白屏）。
- **时域 / 后处理 / GI / PBR / VSM 活缺陷**：[NativeTaaRuntime.ts](../../../engine/src/render/temporal/NativeTaaRuntime.ts)（`NATIVE_TSR_ACCUMULATE_WGSL` 零 LDS 9×读 + 速度点采 + `min_alpha = 0`；TAA/TSR 重复读 `response_or_mask`）；[SurfacePresentPass.ts](../../../engine/src/render/surface/SurfacePresentPass.ts)（1:1 开 RCAS、未含中心 `en`、线性 HDR 负值裁切）；[DisplayColorGrading.ts](../../../engine/src/render/surface/DisplayColorGrading.ts)（`gradeHdrP3` 硬编码 GT7@1000nit 忽略 ToneMapping 与 sRGB LUT）；[RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)（太阳 `fullInvalidate` 清空 `state.seed` 炸毁三套历史）；[GiLightGrid.ts](../../../engine/src/render/gi/GiLightGrid.ts) & [gi_surface_cache.ts](../../../engine/src/shaders/gi/gi_surface_cache.ts)（`2.8` vs `3.5 m` 漂移）；[gi_screen_probe.ts](../../../engine/src/shaders/gi/gi_screen_probe.ts)（`@wg(4,4)` 空转与 `gi_edge_stabilize` 块边界截断）；[native_surface_weather.ts](../../../engine/src/shaders/native/native_surface_weather.ts)（`RT1` 雪面高光截断）；[deferred_surface_read.ts](../../../engine/src/shaders/deferred_surface_read.ts)（`RT3.y` 清漆树叶冲突）；[native_environment_brdf.ts](../../../engine/src/shaders/native/native_environment_brdf.ts)（单散射无能量补偿）。

### 2.2 V2 目标全局数据流与 4 波次职责边界

```text
[离线 Cook / 加载期]
  BcPageEncoder ("bc-page" BC7/BC5/BC4+Zstd) + 簇均色代理(V2-W3)
    → TextureResidency (<=1K 常驻 2d-array: bc-page / <=96 VT 紧凑场景) + VirtualTextureResidency (动态池/直传 BC)
    → 纯常驻零分支 Uber-PBR (W1) / 多 VT 零分支特化 MRT (W1) → (bankTuple, vtFormat) MaterialDepth VisBuffer (W4A)

[每帧 GPU-Driven 主管线 (16px 对齐内部尺寸 · 方案 E 三纪律贯穿)]
  1. Geometry Frontend: 2级 LDS BVH8 (+ >12 独立 indirect 降级) → Spec A 64w+LDS+脏瓦片 + HW MRT (W4A: 遍历/路由融合 + 分级动态 SSE + MaterialDepth 统一 VisBuffer + 16 B/px Fast G-Buffer) → 偶数 SPD HZB
  2. Low-Res 1/8 HW VT Feedback (UAV-free rgba32uint + 自有 depth, 静镜头 1/4 摊销) → VirtualTextureFeedback fold (wanted+used)
  3. ContactAO (W2: 半分 + 双边上采) + ShadingRateClassify (W2: 2×2 Coarse / 1×1 Fine 分辨率感知软件 VRS 分类)
  4. Real-Time GI (W1 修复 SIMD/漂移/边界 → W2 半分预解算去 ring9 → W3 棋盘格+64 桶方向排序+屏幕回注+静镜头世界缓存降频)
  5. Unified Reflections (W3 棋盘格半分 + PrevLitHistory Mip链 + gi_oct_filtered 桥接 + 去 6.3% 死顶)
  6. Direct Lighting Pass 2A (W2 VRCS + f16 <48 VGPR + MRP + Per-Tile光块 → W3 软 MegaLights + ReBLUR-lite)
  7. Deferred Resolve Pass 2B (W2 撤 AmbientFill + f16 4-tap 合成 + 内联天空, 退役独立 EnvironmentResolve; W4A 仅在两趟均 <32 VGPR 时评估融合)
  8. Native TSR/TAA (W1 全 LDS + 双线性速度 + 1:1 关 Present RCAS + 完整 HDR Display-P3/LUT → W4A 方案 E 0.67× TSR 默认性能画质档)
  9. Post-TSR Separate Translucency (W2 单趟薄玻璃 + 深度感知合成 → W3/W4B 局部阴影+折射) + SPD Bloom + Present
```

- **波次边界与 1650 Ti 实测校准预算（仅 V2-W1 锁精确 ABI，W2–W4B 按波次闭合后逐卡冻结精确 ABI）**：
  - **V2-W1（当前收口模块 · 底座止血与零回归基建）**：1/8 无 UAV HW VT Feedback、`"bc-page"` 直传/`<=1K` 紧凑常驻提升、纯常驻零分支 Uber-PBR（多 VT/多 Bank 回退零分支特化 MRT 杜绝负优化）、Spec A 64w+LDS+脏瓦片、16 px 内部对齐 SPD HZB、深层 BVH 独立 indirect 降级、TSR LDS、1:1 关 Present RCAS、完整 HDR Display-P3/LUT、全套活 Bug 清零与零阻力 Compute 合批。*校准预期（1650 Ti）*：4 场景严格快于 Wave 5、零回归（Sponza `-2.0~2.3 ms`、Bistro `-1.0~1.2 ms`、Warehouse `1.00× ~29.6–29.9 ms` / `0.67× ~18.1–18.2 ms`）。
  - **V2-W2（光照频率革命 · 首个大幅降帧波次）**：依赖 V2-W1 闭合；落地半分辨率 GI 预解算去 `ring9`、Compute Software VRS（`2×2` 平坦粗糙 / `1×1` 边缘高光，分辨率感知阈值）、**半分辨率 ContactAO 双边上采（方案 C）**、撤 `AmbientFill`、Pass 2A/2B `f16` 压至 `<48 VGPR`、Per-Tile 预采样光块、粗糙面 MRP、内联天空（退役独立 `EnvironmentResolve`）、SPD 2-Pass Bloom 与单趟薄玻璃透明。*1650 Ti 校准预期*：净省 **`5.5 ~ 6.5 ms`**（Warehouse `1.00× ~23.0–24.2 ms`、`0.67× ~13.8–15.0 ms` 稳过 60 FPS）。*待决点*：`ShadingRateClassify` 粒度（`2×2` Quad 位图 vs `8×8` Tile 队列）；Pass 2A/2B 各自 `f16` 后 VGPR 实测水位。
  - **V2-W3（软件 MegaLights + 2× GI/反射 + VSM 工业化）**：依赖 V2-W2 闭合；落地 Screen Hi-Z 优先局部阴影 + 相干 VSM / 1-spp ReSTIR + ReBLUR-lite 解调降噪；GI 棋盘格重要性采样 / 64 桶射线方向排序 / 屏幕回注 + 离线 `8 B/簇` 均色代理淘汰 `GiSceneQuery` / **静镜头 `world cache update` 降频（方案 C）**；SSSR 棋盘格半分 / `PrevLitHistory` 粗糙度 Mip 链 / 去 6.3% 死顶；VSM 去 `hw_page*128` 笛卡尔积 / 粗页强 HW / 静动分离扩刚体 / 太阳滚动更新 / Local VSM AlphaTest+Wind。*1650 Ti 校准预期*：再省 **`2.3 ~ 3.0 ms`**（Warehouse `1.00× ~19.5–21.0 ms`、`0.67× ~11.8–13.0 ms` ~80 FPS；Bistro `10–12 ms`、Sponza `7–9 ms`；20–200 动态阴影灯稳态 `O(1)`）。*待决点*：离线簇均色代理放 `ColdClusterMeta` 扩展位还是独立伴随流；ReBLUR-lite 迭代趟数（1 vs 2）。
  - **V2-W4A（已收口 `c58f9064` · 几何融合 + 混合 Scheme 2B++ + 16 B/px 收口 + `0.67× TSR` 平衡预设）**：在 V2-W3 闭合基础上落地：① **混合 Scheme 2B++**（实机原型证伪纯 `MaterialDepth` 统一 VisBuffer `+6.54 ms` 后收敛为 `SW_CLUSTER_MAX_EXTENT_PX = 16.0` + `NativeExecutionBins` 4 B 空/一致瓦片头 + `deferred_pack_mrt_fast` + VT 组缓存 + `6×6` 半率 GI/SSSR 协作 LDS + `4×4` GI 探针 LDS）；② **方案 A 修正版**：干态 `surfaceWeather` 留守 `16 B/px` Fast G-Buffer（保持 Pass 2A/2B 独立，严防 64-VGPR 悬崖）；③ **方案 D**：BVH 遍历/路由融合 + 2×2 SVD LDS + 延迟冷元数据 + SW 21-VGPR 瘦身与 24.8 定点预量化 + 保守边缘/平滑运动动态 SSE；④ **方案 E**：推出 `RenderQuality` 与 **`0.67× TSR` 平衡预设**。*1650 Ti 实测终态（6 档全胜、0 报错）*：Warehouse `0.67×` **`16.089 ms / 60.85 FPS`**（较 Wave 5 `1.00×` `1.89×`、TSR 闪烁 `-43.7%`）、`1.00×` **`25.790 ms / 38.59 FPS`**；Bistro `1.00× / 0.67×` **`14.367 / 9.377 ms`**（`69.6 / 106.6 FPS`）；Sponza `1.00× / 0.67×` **`10.896 / 6.656 ms`**（`91.8 / 150.3 FPS`）。
  - **V2-W4B（独立 AAA 生态扩展 · 与 W4A 性能线解耦）**：扩展 G-Buffer `shadingModelID` 补齐 Decals / Sheen / Anisotropy / Skin SSS / 折射；`FogView` 接局部阴影与 3D 噪声图；`L8`/`A2` 独立接入 GPU Compute Skinning 与 `GpuScene` 零 GC 动态分桶。

---

## 3. V2-W1 端到端架构闭环（开工模块 · 精确 ABI 与改动边界）

V2-W1 作为一个完整可验收的架构闭环，覆盖 **6 条耦合子闭环**，全部在单张工作线卡内连续交付、一次切换 ownership 并立即删除旧路径。

### 3.1 子闭环 A：1/8 分辨率无 UAV 硬件 VT Feedback 与 Pass 1 解耦（根治 `prim=0`、跳过失效与驱逐抖动）

**目标**：彻底切除 Pass 1 `mrtVtProbeActive` 耦合，让 HW MRT 零 UAV 保持全速 Early-Z，微三角为 0 时 `NativeExecutionBins + NativeSurface` 严格回落 `0.00 ms`，并彻底消除 `prim=0` 垃圾外推与 32 帧驱逐抖动。

- **Producer → Product → Consumers**：
  1. **Producer**：`ViewGeometryExecution` 新增 `encodeVtFeedbackPass(encoder, frame, target)`（挂载在 `Depth+ID` + `Fast/Ext MRT` 之后、`VirtualTextureFeedback::end()` 之前，仅当 `scheme2bActive && usesVirtualTextures && vtFeedback !== null` 且存在 `usesVt` 的 MRT 分箱时执行）。
  2. **Transient Products（由 FrameGraph 管理，仅本帧存活）**：
     - `vt_feedback_ids`：`texture_2d<u32>`，格式 **`rgba32uint`**（`16 B/px <= 32 B Core`），尺寸 `fbW = ceil(internalW / 8)`、`fbH = ceil(internalH / 8)`（`1080p` 下 `240×135 = 518 KiB`，`1280×720` 下 `160×90 = 230 KiB`），`usage: RENDER_ATTACHMENT | TEXTURE_BINDING`。
       - **精确写域与无效编码**：`loadOp: "clear"` 清除为 `(0xffffffffu, 0xffffffffu, 0xffffffffu, 0xffffffffu)`（`VT_FEEDBACK_EMPTY_SLOT = 0xffffffffu`）。每个通道承载 1 条 32-bit 紧凑请求：`bits[0..19] = page_id (VT_PAGE_MASK)`、`bit[29] = VT_IMPORTANT`、`bit[30] = VT_WANTED`、`bits[20..28,31] = 0`。单像素最多写 4 个不同 VT 组的请求（对应 Standard PBR 最多 `base / normal / orm / emissive-or-coat`，同 `stageGroup` 共享 1 槽）。
     - `vt_feedback_depth`：`texture_2d`，格式 **`depth32float`**（`128 KiB @ 1080p`），`usage: RENDER_ATTACHMENT`（支持 `TRANSIENT_ATTACHMENT` 时启用 `storeOp: "discard"`），`depthClearValue: 0.0`、`depthCompare: "greater"`、`depthWriteEnabled: true`——由硬件 Z 缓冲自动剔除全部被遮挡的几何过绘制。
  3. **Shader 精确契约（`native_packet_visibility.ts` 新增 `nativePacketVtFeedbackShader`）**：
     - **复用既有几何输入**：直接消费 `this.#hwIndices`、`this.binControl`（`drawIndexedIndirect`）、`indexedGroup0Entries`（`hw_clusters`、`resident_heap`、`frame_instances`、`#rasterView`、geometry `banks[]`）、`Group 1`（风场，仅 `wind` 变体）、`Group 2`（`publication.data` + 轻量 `VtFeedbackViewUniform` 32 B）。**不绑定 `Group 3` 材质图集，不绑定任何 Fragment UAV！**
     - **全分辨率等价 Mip 与子像素覆盖**：
       - 视口相机矩阵叠加 64 帧 Halton/R2 子像素偏移 `jitter_sub = (halton(frameIndex & 63) - 0.5) / vec2f(fbW, fbH) * 2.0`（在 8×8 像素块内遍历全部子像素，且任意面积 `>= 8×8 px` 的表面**每帧都被命中**）；
       - Fragment 中对硬件 `dpdx(uv)` / `dpdy(uv)` 乘 `1.0 / 8.0`（等价 `lambda += -3.0 + fullResMipBias`，统一使用 `maxAniso = 8` 与 `view.mrt_params.x`），调用既有 `native_vt_page_at(meta, uv, level)` 计算真实 `wanted` 页号，写入 `@location(0) vec4u`。
       - **Masked 变体**：仅对 `masked` 分箱保留既有 `alpha` coverage `discard`（只采 alpha 通道），不透明分箱零纹理采样、仅按 `(cullMode, wind)` 共享极少数 Pipeline！
  4. **Consumer（`VirtualTextureFeedback::end()` 合并折叠）**：
     - 扩展 [VirtualTextureFeedback.ts](../../../engine/src/gpu/VirtualTextureFeedback.ts) 的 `fold_tiles`（Scope 112，同一 `GPUComputePassEncoder` 内）新增 `fold_hw_feedback` dispatch（`@workgroup_size(8, 8)`，`ceil(fbW/8) × ceil(fbH/8)` = `30×17 = 510` WGs @ 1080p）：
       - 读 `vt_feedback_ids`（`rgba32uint`）和只读 `vt_page_table`（`1024×1024×1 rgba16uint`）；
       - 对每个非 `0xffffffffu` 槽位：
         1. 解析 `wantedPage = word & VT_PAGE_MASK`，原子置位 `wanted` bitset 与 `important`（若设）；
         2. 查 `vt_page_table` 得到当前实际驻留的粗级回退页 `usedPage`（若 `wantedPage` 已驻留则 `usedPage = wantedPage`，否则沿父链记实际驻留页）并原子置位 `used` bitset；
         3. 去重压入既有 `queue` 缓冲。
       - 完整保留 `VirtualTextureResidency` 所需的 `{ wanted, used, important }` 三元语义，确保活跃粗级回退页受 `page.lastUsed` 保护永不误驱逐。
  5. **立即退役与修复**：
     - **原子删除** [FrameProgramLowering.ts](../../../engine/src/render/program/FrameProgramLowering.ts)（`mrtVtProbeActive`、`mrtVtPhase`）、[NativeExecutionBins.ts](../../../engine/src/render/surface/NativeExecutionBins.ts) & [native_execution_bins.ts](../../../engine/src/shaders/native/native_execution_bins.ts)（MRT 探针分支）、[NativeSurface.ts](../../../engine/src/render/surface/NativeSurface.ts) & [native_surface.ts](../../../engine/src/shaders/native/native_surface.ts)（`is_mrt_vt_probe` 分支）以及 `ViewGeometryExecution` 中残留的死 `vtFeedback` 绑定代码；恢复 Scheme 2B `microDispatch` 间接跳过（`sw_count == 0 && vis_count == 0` 时 `NativeExecutionBins` 与 `NativeSurface/GBuffer` 均为 `0.00 ms`）。
     - **修复 [virtual_texture.ts](../../../engine/src/shaders/virtual_texture.ts)**（`native_vt_sample_data_group` / `_coord`）：补齐 `+ bitcast<f32>(settings.source.x)`（超分 `mipBias`），对齐 `Color` 与 `Data` 路径的 `maxAniso` 与整数/IGN 舍入策略，根除 `NativeVtGroupLookup` (`stageGroup`) 缓存击穿与超分下法线/ORM 模糊。
     - **修复 [VirtualTextureResidency.ts](../../../engine/src/gpu/VirtualTextureResidency.ts) 驱逐正反馈**：
       - 将 `holdWindow` 调整为 `query ? 1 : Math.max(24, this.limited ? 48 : 24)`（覆盖 1/8 反馈的细小表面采样周期）；
       - 为 `this.limited` 增加滞回计数（需连续 `>= 64` 帧满足 `desired.size <= capacity * 0.85` 才退出 `limited` 态），彻底斩断“未探测小瓦片过期 → `limited` 误翻 `false` → `cooldown` 从 60 骤降至 6 → 提前驱逐”的死循环。

### 3.2 子闭环 B：预烘焙 `"bc-page"` + `<=1K` 常驻阵列 + 动态 VT 物理池 + Uber-Standard PBR（破 35 秒冷编译与 3 跳 VT 税）

1. **接回 Cooker `"bc-page"` 预压缩管线（复用仓内已建成二进制）**：
   - [ImageTextureCook.ts](../../../engine/src/assets/codec/ImageTextureCook.ts)（`cookImageTexture`）：当 `plane.mode === "virtual"` 且 `sink.encodeBcPlane` 已提供且目标为 `{bc7-rgb, bc7-rgba, bc5-rg, bc4-r, r8}` 时，优先走 `encodeBcPlane` 产出 `kind = "bc-page"`（`144×144` 紧密 36×36 BC 块，`codec = "zstd" | "raw"`）；仅在未提供 `encodeBcPlane`（如纯 Web 轻量模式）时回退 `encodeAvif`。
   - [cook.mjs](../../../engine/tools/extreme-web-asset/cook.mjs)（`nativeCook`）：重新接入已存在的 `prepareBcEncoder()` / `buildBcJobBuffer()` / `parseBcResultBuffer()` 与 [native-profiles.mjs](../../../engine/tools/extreme-web-asset/native-profiles.mjs) 的 `bcPageProfile()`，默认在本地存在 `eengine-bc-encoder.exe` 时输出 `"bc-page"`（新增 `--virtual-codec=bc-page|avif` CLI 参数用于对照验证）。
2. **分级启用 `<=1K` 常驻 `texture_2d_array` 并打通 `"bc-page"` 提升**：
   - [VirtualTextureAbi.ts](../../../engine/src/gpu/VirtualTextureAbi.ts)：支持 `texture-compression-bc` 时默认 `promoteSmallVirtualTextures = true`、`smallPromotionBudgetBytes = 256 MiB`；物理池按适配器显存分级（4 GB / 默认保守档保持 `240 MiB` 避免 WDDM PCIe 换页，大显存适配器支持动态配置至 `512–1024 MiB`），`uploadBytes` 桌面默认 `16 MiB`、`copies` 放宽至 `256`。
   - [VirtualTextureResidency.ts](../../../engine/src/gpu/VirtualTextureResidency.ts)：
     - 替换静态 50/50 `"linear"` 切分：按当前已登记虚拟源在 `bc5-rg-unorm` 与 `bc7-rgba-unorm` 之间的实际页数占比（保留至少 2 层保底）动态切分 `linearBytes`；
     - 放宽 `pump()` 8-Batch 分片锁：并发批上限由 `8` 提升至 `24`，并允许同 `(format, level)` 的不同 `source` 合并进同一加载批。
   - [TextureResidency.ts](../../../engine/src/gpu/TextureResidency.ts)：扩展 `promoteSmallVirtualTextures` 支持 `"bc-page"` 零解码裁边直传（`uploadBcPagesToResidentLayer`，裁去四边 2 块 gutter 直接 `copyBufferToTexture`）；对旧 AVIF 资产仅在紧凑场景（`freshVirtualCount <= 96`，如 Sponza）自动提升 `<=1K` 至常驻，对 `>96 VT` 兆级旧 AVIF 场景保留懒流送避免冷启动 60–90 s 解码阻塞。
3. **纯常驻零分支 Uber-Standard PBR（严守盈亏边界）**：
   - **架构边界（严格遵守 [native-shading.md](../../architecture/native-shading.md) 与真机实证盈亏线）**：[UberStandardMaterialBindings.ts](../../../engine/src/gpu/UberStandardMaterialBindings.ts) 仅对**纯常驻、无 VT 混合的 `StandardMaterial`**（以及无 padded 非 4 倍数 BC、无自定义图节点的标准 PBR）启用 Uber-Standard PBR（按 Role 收缩 Bank/Sampler 开关，并完整支持 OEIM `channelMap` 与部分常量通道重映射，实现全常驻场景 `<= 2–4` PSO 与 `Fast MRT -45.8%` 加速）；含多 VT / 多 Bank 混合的标准 PBR 材质在 W1 保持原有零分支特化 MRT（避免无 Bindless `switch(bank)` 引入 `+0.30~0.55 ms` 负优化），其低 PSO + 零分支终态统一由 **W4A `MaterialDepth` VisBuffer** 解决。

### 3.3 子闭环 C：几何前端 Spec A 64-bit 升级、脏瓦片位图与 16 px 内部尺寸对齐

1. **内部渲染尺寸 16 px 对齐（根治 `1286×723` SPD HZB 退化）**：
   - [RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)（`resize` 与 `prepareView`）：当 `scale < 1.0` 时，将内部宽高规范化为 `16` 的倍数：
     `align16(v, maxV) = Math.min(maxV, Math.max(16, Math.round(v / 16) * 16))`（如 `1920×1080 @ 0.67×`：`1286×723 → 1280×720`，`hzb` mip0..3 为 `640×360 → 320×180 → 160×90 → 80×45`，100% 命中 [hzb_reduce.ts](../../../engine/src/shaders/hzb_reduce.ts) 的偶数 `2×2` 无除法快路径，并同步对齐 `8×8` / `16×16` 所有计算瓦片与半/四分之一分辨率缓冲）。
   - `scale === 1.0` 时严格保持原始输出尺寸不变（不裁切 1:1 画布）。
2. **SW 微三角软光栅 Spec A `64w` LDS 提升 + `8×8` 脏瓦片位图**：
   - **Spec A Workgroup 与 LDS 提升**（[view_geometry_sw_raster.ts](../../../engine/src/shaders/view_geometry_sw_raster.ts)）：保持 `@workgroup_size(64)`（真机实证 `128w` 触发 Turing 64-VGPR 悬崖反慢 `+0.21 ms`），新增 `lane == 0u` LDS 提升（`wg_cluster`、`wg_inst`）消除每通道重复读 `resident_heap`/`frame_instances`。
   - **新增 `swDirtyTiles` 脏瓦片位图缓冲**（由 `ViewGeometryExecution` 与 `#swTarget` 同生命周期管理）：
     - 格式与尺寸：`array<atomic<u32>>`，长度 `ceil((tilesX * tilesY) / 32)` u32（`1080p` 下 `240×135 = 32,400` 瓦片 → `1,013 u32 ≈ 4.05 KiB`；`4K` 下 `16.2 KiB`）；双缓冲或帧末在 `clear_sw_target` 按上一帧脏位清零后重置本帧位图（`encoder.clearBuffer(swDirtyTiles)` 仅清 `4 KiB`）。
     - **写域**：`sw_raster_64`（Spec A）与 `sw_raster_depth_32`（Spec B）在每次通过 `hw_depth` 深度测试并实际写入 `#swTarget` 时，通过局部去重执行 `atomicOr(&sw_dirty_tiles[tileIdx >> 5u], 1u << (tileIdx & 31u))`。
     - **消费 1（下一帧按需清零 `clear_sw_target`）**：按 `8×8` 瓦片调度，仅当 `prev_dirty_tiles` 对应 bit 为 `1` 时清零该瓦片的 64 像素（`512 B`），并在帧切换/resize/首帧执行全清哨兵，**跳过 75%–95% 干净像素写流量**。
     - **消费 2（`sw_merge_fs` 零触碰早退）**：`sw_merge_fs` 入口先查 `sw_dirty_tiles` 对应 bit 为 `0` → 立即 `discard`（仅读 `4 KiB` 驻留 L1 位图，**零次触碰 `16.6–66.4 MiB` 的 `#swTarget`**）。
   - **BVH 深度 >12 独立 Indirect 安全降级（消灭整批白屏且 0 正常树 VGPR 税）**：
     - 在 [view_geometry_selection.ts](../../../engine/src/shaders/view_geometry_selection.ts) 新增独立入口 `prepare_deep_bvh_fallback` + `traverse_deep_bvh_fallback`，仅在 `ViewGeometryExecution` 检测到 `runtime.hierarchyMaxDepth > 12` 时派发（常规树 `<= 12` 层零调度、且避免将 `stk_cur[16]/stk_end[16]` 内联进 `traverse_level2_bvh` 触发 `+0.51 ms` VGPR 悬崖）；同时 `prepare_select_groups` 不再对剩余节点置 `status |= 2u` 导致整批白屏。
   - **开放自适应 SSE 策略入口**（[RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)）：保留默认 `SSE` 不变供 W1 零漂移对照，为 W4A 方案 D（Quality `1.0` / Balanced & `0.67×` `1.5` / Perf `2.0 px`）预留接口。

### 3.4 子闭环 D：TSR LDS 预取、速度双线性采样、1:1 关闭 Present RCAS 与完整 HDR 分级

1. **`NATIVE_TSR_ACCUMULATE_WGSL` 合作 LDS 预取（`9×` 纹理读与 Karis/YCoCg 削减）**（[NativeTaaRuntime.ts](../../../engine/src/render/temporal/NativeTaaRuntime.ts)）：
   - 保持 `@workgroup_size(8, 8, 1)`，声明 `var<workgroup> wg_input_ycocg: array<vec3f, 100>`（`1,200 B`）与 `var<workgroup> wg_input_luma: array<f32, 100>`（`400 B`，合计 `1.6 KiB` LDS）。
   - **精确动态边界**（已验证 `0 < downscale_factor <= 1.0`）：
     - `min_n = vec2i(floor((vec2f(group_id.xy * 8u) + 0.5) * params.downscale_factor + params.jitter_offset))`
     - `max_n = vec2i(floor((vec2f(group_id.xy * 8u + vec2u(7u)) + 0.5) * params.downscale_factor + params.jitter_offset))`
     - `tile_origin = min_n - vec2i(1)`，`tile_dim = (max_n - min_n) + vec2i(3)`（严格 `<= 10×10 = 100`；`0.67×` 下 `<= 8×8 = 64`，每线程精确 `1` 次 `textureLoad` + `1` 次 `karis_tonemap` + `rgb_to_ycocg`！）。
   - **WGSL 均匀性护栏**：将越界早退 `if (any(global_id.xy >= params.output_resolution)) { return; }` 移到 `workgroupBarrier()` **之后**。
   - **速度场与元信息平滑采样**：`dilated_velocity` 与 `tsr_meta` 采样改用带 `bilinear` 过滤（`sampler` 或 4-tap 最近深度加权选择），消除 `1.5×`/`2.0×` 超分下的 1.5–2 px 运动剪影锯齿。
2. **TAA/TSR 去重与 `static_lock` 稳定护栏**（[NativeTaaRuntime.ts](../../../engine/src/render/temporal/NativeTaaRuntime.ts)）：
   - `NATIVE_TAA_WGSL` 与 `NATIVE_TSR_PREPARE_WGSL` 在 `10×10` 预载时缓存 `tile_facts`，删除第二次 `textureLoad(response_or_mask, pixel, 0)`；
   - 保持 TSR `static_lock` 下限 `0.0`（配 `lock_escape` 在真实光照变化时自动释放）与 TAA 下限 `0.004`（真机实证抬高至 `0.015` 会让静态钢桁架闪烁翻倍至 `3.42%`）。
3. **1:1 原生分辨率默认关闭 Present RCAS 与 RCAS 数值修正**（[FrameProgramLowering.ts](../../../engine/src/render/program/FrameProgramLowering.ts)、[SurfacePresentPass.ts](../../../engine/src/render/surface/SurfacePresentPass.ts)）：
   - 仅当 `internalWidth < outputWidth || internalHeight < outputHeight`（超分态）或用户显式设置 `rcasAtNative: true` 时启用 Present RCAS；1:1 原生分辨率默认跳过 4 个邻域 `rgba16float` 读取（`5 → 1` 次读）；
   - 修复 `packPresentRcasStrength(0+)` 从 `0 → 0.25` 跳变；在 RCAS 核中将中心 `en` 纳入 `ring_min/ring_max` 并在 tone-mapped 域执行锐化后反色调映射，彻底消除高 HDR 亮边黑圈伪影。
4. **完整 HDR 分级（`gradeHdrP3`）**（[DisplayColorGrading.ts](../../../engine/src/render/surface/DisplayColorGrading.ts)）：
   - 支持 `options.hdrPeakNits`（默认 `1000`）与 `options.hdrPaperWhiteNits`（默认 `250`）；
   - 按 `options.toneMapping` 分发对应 HDR 曲线（AgX / ACES / GT7 / Neutral / Reinhard 扩展至 `peak / paperWhite`），并在 `lutSpace === "srgb"` 时于 paper-white 归一化域应用 `.cube` 3D LUT 并保持高位 HDR 高光平滑延展（不静默丢弃 LUT 或强硬裁切负色域）。

### 3.5 子闭环 E：已证实活 Bug 全清（太阳时域保护、GI 漂移与 SIMD、PBR 能量守恒与 G-Buffer 冲突）

1. **太阳微动不炸时域历史**：删除 [RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)（L5193）`if (vsmGeneration.fullInvalidate) state.seed.invalidate();`。VSM 世代失效只影响阴影页表与光栅，不再重置 `NativeTemporalSeed`（从而不再清零 TAA + SSSR + ReSTIR 三套历史）。
2. **`GiLightGrid` 2.8 → 3.5 m 对齐与冗余上传消除**：
   - [GiLightGrid.ts](../../../engine/src/render/gi/GiLightGrid.ts)（`GI_LIGHT_GRID_COARSE_SPAN`）、[gi_surface_cache.ts](../../../engine/src/shaders/gi/gi_surface_cache.ts)（L1171）与 [GiDynamicClassifier.ts](../../../engine/src/render/gi/GiDynamicClassifier.ts)（`GI_CACHE_INFLUENCE_RADIUS_M`）统一从 `GiWorldSdf` 导出常量 **`3.5 m`（`7 * 0.5 m`）**；同步把 [native_surface.ts](../../../engine/src/shaders/native/native_surface.ts)（L1297）的 `smoothstep(26.0, 31.0, ...)` 对齐为 `34.0..40.0`；
   - `sameLightRecord` 补齐 `radius` 比较；`GiLightGrid.sync()` 在 `built.lightCount === 0` 且上一帧亦为 `0` 时跳过 `1.6 MB` `gridData` 上传。
3. **GI ScreenProbes SIMD 满宽与边界双边修复**（[gi_screen_probe.ts](../../../engine/src/shaders/gi/gi_screen_probe.ts) + [GiScreenProbes.ts](../../../engine/src/render/gi/GiScreenProbes.ts)）：
   - `performance` 档（`octSize == 4`，16 单元格/探针）：`gi_screen_probe_oct_temporal` 与 `gi_screen_probe_oct_spatial_sh` 改为 **`@workgroup_size(64)`（每工作组并行处理 `4` 个相邻探针，每探针 `16` 连续 lane）**，LDS 按 `[4][16]` 展开，消除 50% NVIDIA / 75% AMD SIMD 通道空转；同步补齐 `cellIdx < octCells` 边界保护与 `lid += octCells` 步进循环；
   - `gi_edge_stabilize`（L2617）：当 `nx < 0 || nx > 15 || ny < 0 || ny > 15` 越出当前 16×16 WG LDS 范围时，**直接对全图 `clamp` 坐标做 `textureLoad` 回退**（仅边缘 60/256 线程触发），彻底根除每 64×64 像素块的去遮挡接缝。
4. **PBR 能量守恒与 G-Buffer 打包修复**：
   - **Fdez-Agüera 多散射 GGX**（[native_environment_brdf.ts](../../../engine/src/shaders/native/native_environment_brdf.ts)、[lighting_brdf.ts](../../../engine/src/shaders/lighting_brdf.ts)、[deferred_surface_read.ts](../../../engine/src/shaders/deferred_surface_read.ts)、[opaque_deferred_lighting.ts](../../../engine/src/shaders/opaque_deferred_lighting.ts)、[native_surface.ts](../../../engine/src/shaders/native/native_surface.ts)、[native_transparency.ts](../../../engine/src/shaders/native/native_transparency.ts)、`ground_cover.ts`、`octahedral_impostor.ts`）：复用既有 [physical_sky_ibl.ts](../../../engine/src/shaders/physical_sky_ibl.ts) `PHYSICAL_SKY_DFG_WGSL` 已存的 `(Fc, E)` 64×64 LUT，零 LUT 变更落地：
     - `energyComp = 1.0 + f0 * (1.0 / max(dfg.y, 1e-4) - 1.0)`
     - IBL 镜面响应 `FssEss * energyComp`（等价 Filament/Fdez-Agüera 多散射），直接光 GGX 与 LTC 同步消费 `energyComp`（消除粗糙金属变黑）。
   - **`RT1` 雪面高光截断修复**（[native_surface_weather.ts](../../../engine/src/shaders/native/native_surface_weather.ts)）：不再将 `vec3f(1.85, 2.15, 2.75) * glint` 硬塞进 `[0, 1]` 范围的 `specularF0`（`RT1 rgba8unorm`）；改为保持物理冰晶 `specularF0 <= 0.15` + 极低粗糙度 `roughness -> 0.06`，同时将太阳直射激发的次像素冰晶闪点注入 `material.emissive`（打包进 `RT3.x` 无损 `rgb9e5` HDR 通道，仅在受光照表面按 `sun_vis` 调制）。
   - **`RT3.y` 清漆 + 树叶透射冲突修复**（[deferred_surface_read.ts](../../../engine/src/shaders/deferred_surface_read.ts)）：当 `has_coat && has_translucency` 同时成立（如雨湿树叶）时，采用 **24-bit `oct12(coatNormal)`（0.02° 精度）+ 8-bit `sub_power_norm`** 共存 `RT3.y`（仅 `has_coat && !has_translucency` 保持 32-bit `oct16`），`RT3.w` 保持不变，彻底消除 `subsurfacePower` 丢失。

### 3.6 子闭环 F：零阻力 Compute Pass 合批与空转 RenderPass 清理

- **合并同类无依赖阻塞的相邻 ComputePass**：
  - [LocalExposurePass.ts](../../../engine/src/render/post/LocalExposurePass.ts)：单 FrameGraph 节点内 `5C → 1C`（WebGPU Compute per-dispatch usage scope 原生支持 3D storage→sampled 纹理转换）；
  - [VsmDepthBoundsPass.ts](../../../engine/src/render/vsm/VsmDepthBoundsPass.ts)：将 CPU `writeBuffer` / `clearBuffer` 提升至首 Pass 之前，合并 `2–5C → 1C`；
  - [LocalVsmPass.ts](../../../engine/src/render/vsm/LocalVsmPass.ts)：合并前置准备阶段 `6C → 1C`、每批光栅前 `2–3C → 1C`；
- **消除 [NativeSurface.ts](../../../engine/src/render/surface/NativeSurface.ts)（L1908）每帧空清 HDR 的 RenderPass**：在延迟路径（`state.deferredGbuf !== undefined`）下，Pass 2B `opaqueDeferredEnvGiWgsl` 对无几何背景像素（`!(reverse_z > 0.0 && reverse_z <= 1.0)`）直接写 `hdr = vec4f(0.0, 0.0, 0.0, 1.0)`，使 `hdr` 拥有完整写域，彻底省去每帧空开 RenderPass。

---

## 4. V2-W1 Cost Card、GPU 绑定预算与生命周期

### 4.1 Cost Card（对比基线：Post-Wave-5 `HEAD = f472d90a` · 已按 Turing 1650 Ti 真机校准）

| 对比面 | 新增 / 改变 | 删除 / 省下 | 净收益与盈亏点（真机校准） |
| :--- | :--- | :--- | :--- |
| **Pass 1 ↔ VT Feedback** | 1/8 硬件光栅（`240×135`，静镜头 1/4 摊销均摊 `~0.04–0.07 ms`）+ `fold_hw_feedback`（`~0.04 ms`）+ 临时纹理 `646 KiB` | 删除 `mrtVtProbeActive` 强开全屏探针，纯大三角 `NativeExecutionBins + NativeSurface` 严格回落 **`0.000 ms`**；有微三角场景（Warehouse/Bistro）`NativeSurface` 省 **`0.31–0.53 ms`**；消灭 Bistro 稳态 `ImageTextureTranscoder` 驱逐转码 | 盈亏点：纯大三角必赚；含微三角实景（Warehouse/Bistro）净省 **`~0.3–0.5 ms`** 且消除驱逐抖动与 `prim=0` 污染 |
| **紧凑 `<=1K` 常驻 + 纯常驻 Uber-PBR + `bc-page`** | 紧凑场景（`<=96 VT`）或 `"bc-page"` 启用 `<=1K` 常驻（`<= +256 MiB`）；仅纯常驻场景走零分支 Uber-PBR（多 VT/多 Bank 保持特化 MRT） | Sponza 消除 VT（显存 **`-150.9 MiB`**）且 `Fast MRT` **`1.632 → 0.884 ms`（`-45.8%`）**、`mrtClasses = 2`；多 VT 场景避免大 `switch` 倒贴 `+0.30~0.55 ms` | 全常驻场景大赚 **`~2.0–2.3 ms`**；多 VT 场景保持 0 回归，待 W4A `MaterialDepth` VisBuffer 统一收割 |
| **SW Spec A 64w+LDS + 脏瓦片 + 16px HZB** | `swDirtyTiles` `4 KiB`（1080p）+ 每瓦片原子置位；深层 BVH >12 独立 indirect fallback（常规树 0 税） | 跳过空瓦片清屏与 merge 读；`0.67×` `1280×720` HZB 恢复偶数 `2×2` 路径 **`0.260 → 0.114 ms`（`-56.2%`）** | `0.67×` 净省 **`~0.18–0.22 ms`**；消除 >12 层 BVH 整批白屏 |
| **TSR LDS + 1:1 关 RCAS + GI `@wg(64)` + Pass 合批 + 多散射 GGX** | TSR `1.6 KiB` LDS；`gi_edge_stabilize` 边界回退；多散射 GGX 折叠进 `ltc_ggx.ts` `ctx.spec_fresnel`（0 额外循环 VGPR） | GI `screen probe` 省 **`0.12–0.27 ms`**；`SurfacePresentPass` 1:1 省 **`0.13 ms`**；`TSR accumulate` 省 **`0.07 ms`**；合批减 CPU/Pass 切换 | 抵消多散射 GGX/边界修复微增后仍稳赚 **`~0.25–0.45 ms`** 且显著提升物理准确度 |
| **▶ V2-W1 整卡净收益校准** | 显存：Sponza `-151 MiB`，大场景 `<= +256 MiB`（4 GB 默认 `240 MiB` VT 池） | 4 场景全零回归，全部严格快于 Wave 5；真正砍 `8–14 ms` 主力清晰落于 W2 / W3 / W4A | Sponza `1.00×`: **`<= 13.0 ms`（`-2.0~2.3 ms`）**；Bistro `1.00×`: **`<= 16.5 ms`（`-0.9~1.2 ms`）**；Warehouse `0.67×`: **`<= 18.3 ms`（`-0.3~0.5 ms`）**、`1.00×`: **`<= 30.0 ms`（`-0.5~0.8 ms`）** |

### 4.2 GPU 能力与绑定预算（按实际 Pipeline Stage 核验）

| Pipeline / Variant / Stage | 绑定与资源需求 | 协商能力上限（[RendererCore.ts](../../../engine/src/render/pipeline/RendererCore.ts)） | 缺失扩展时的等价 Specialization |
| :--- | :--- | :--- | :--- |
| **`nativePacketVtFeedback` / Opaque / VS+FS** | G0: `3+banks` RO SB + 1 UBO；G1(可选风场): 1 RO SB + 2 Tex；G2: 1 RO SB + 1 UBO；**G3: 0 绑定**；Color0: `rgba32uint` (`16 B`) + Depth `depth32float` | SB: `<=8 / 16`；Color: `16 B / 32 B Core`；**0 Fragment UAV**（保硬件 Z 剔除） | 100% WebGPU Core，无可选扩展依赖 |
| **`Uber-Standard MRT` (纯常驻) / Fast / FS** | G2: `1` RO SB + `1` UBO；G3: 仅绑该 Role 实际引用的常驻 `2d-array` 与共享采样器（零 VT 绑定，单 Bank 零 `switch`）；Color: `RT0+RT1+RT2` = **`24 B`** | Sampled Tex: `<=10 / 16 Core`；Color: `24 B / 32 B Core`；**0 Fragment UAV** | 多 VT/多 Bank 材质在 W1 走零分支特化 MRT；Extended MRT (`+RT3 = 40 B`) 协商 `maxColorAttachmentBytesPerSample >= 40` |
| **`sw_raster_64` (Spec A) / CS** | G0: 1 UBO + `6+banks` SB（含 `swDirtyTiles`）+ 1 `texture_depth_2d`；LDS `2,176 B` | `atomic-vec2u-min-max`；单 Bank SB `7 / 8 Core`（4-Bank `10 / 16` Desktop）；LDS `2.1 KiB / 16 KiB Core` | 无 `atomic-vec2u-min-max` 自动切换 Spec B (`sw_raster_depth_32`, SB `8 / 8 Core` 单 Bank / `11 / 16` Desktop) |
| **`sw_merge_fs` / FS** | G0: 1 UBO + `3` RO SB（含 `swDirtyTiles`）；Color: `rg32uint` + `r32uint` (`12 B`) + `depth32float` | SB: `3 / 8 Core`；Color: `12 B / 32 B Core` | 100% WebGPU Core；`fragment_depth` 可用时开启 `@builtin(frag_depth, greater)` |
| **`tsr_accumulate` / CS** | G0: 4 Tex + 1 Sampler + 1 UBO + 2 RO SB + 1 Storage Tex；LDS `1,600 B` | 全部 100% Core；LDS `1.6 KiB / 16 KiB Core` | 100% WebGPU Core |
| **`gi_screen_probe_oct_*` (perf) / CS** | `@workgroup_size(64)`（4 探针×16 槽）；LDS `~5.8 KiB` | 全部 100% Core；LDS `5.8 KiB / 16 KiB Core` | `quality` 档保持 `octSize == 8` (`@workgroup_size(8, 8)` = 64 线程，天然满宽) |

### 4.3 生命周期、状态切换与三条最小轨迹

- **三个发布边界严格分离**：
  1. **同帧 GPU 可见**：`vt_feedback_ids`（写完于 `encodeVtFeedbackPass`）→ `VirtualTextureFeedback::end()`（`fold_hw_feedback` 读）靠 FrameGraph 显式 `write/read` 边；`swDirtyTiles` 在单 `GPUCommandEncoder` 内遵循 `clear(prev) → raster(curr) → merge(curr)` 顺序。
  2. **CPU 已提交状态**：`VirtualTextureFeedback` 仅在 `command.observeSubmission().submitted` 推进环槽至 `"submitted"`；`TextureResidency` 提升的常驻层在提交回调推进 `publicationRevision`。
  3. **GPU 安全释放**：`vt_feedback_ids` / `vt_feedback_depth` 由 FrameGraph 瞬态池在最后 consumer 之后释放；`swDirtyTiles` 随 `#swTargetAllocation` 等最后消费者 fence 退役；设备丢失时清空所有 generation 并重初始化中性 4×4 保护层。
- **三条最小轨迹**：
  - *稳定帧*：`encodeVtFeedbackPass`（`0.1 ms`）→ `fold_hw_feedback` 更新 `wanted/used` → 0 微三角场景 `NativeExecutionBins/NativeSurface` 间接 `0` 派发 → `swDirtyTiles` 跳过 80%+ 空瓦片。
  - *内容 / 相机 / 太阳变更*：相机 `resize` 强制全清 `swDirtyTiles` 与 `#swTarget`；太阳方向移动推进 `VsmGeneration` 但**不调用 `state.seed.invalidate()`**，TAA/SSSR/ReSTIR 平滑收敛；新增标准 PBR 材质复用已编译 Uber PSO（0 次 shader 重编译）。
  - *异常与降级*：WebGPU 帧 abort 时回滚 `VirtualTextureFeedback` 槽位与 `swDirtyTiles`（强制下一帧全清 `#swTarget`）；本地无 `eengine-bc-encoder.exe` 时 Cooker 自动回退 AVIF 且记录 provenance；VT 队列溢出时 `VirtualTextureFeedback` 沿用既有 `"recovery"` bitset 扫描路径。

---

## 5. 整卡最小充分证据与来源账本

- **最小充分证据映射**（验收硬门槛与具体执行命令维护于[工作线 V2-W1 卡](../workstreams/v2-extreme-performance.md#v2-w1底座止血零回归基建spec-a-脏瓦片与-tsr-lds)，本文不重复阈值）：
  1. **独立反例验证 `prim=0` 与 VT 反馈正确性**：新建 GPU Oracle 验证多三角集群中非 0 号三角形 UV 区域在 1/8 HW Feedback Pass 下精准请求正确页与 mip、0 垃圾页请求、且 60 帧稳态 `ImageTextureTranscoder = 0.00 ms`、0 微三角场景 `NativeSurface = 0.00 ms`；
  2. **数值等价与质量防退化**：多散射 GGX 对照解析白炉测试（粗糙金属能量守恒无黑边）；`RT1` 雪面高光与 `RT3.y` 雨湿树叶保留 `subsurfacePower` 回归断言；`gradeHdrP3` 验证 AgX/ACES + sRGB `.cube` LUT 生效；`TSR` LDS 输出与原无 LDS 实现逐像素误差 `< 1e-4`；`Spec A` 64w+LDS + 脏瓦片与 `Spec B` 100% Bit-Exact 一致；`UberStandardMaterialBindings` OEIM `channelMap` 与部分常量通道重映射逐像素等价；
  3. **生命周期与动态场景回归**：太阳连续移动 60 帧验证 `NativeTemporalSeed.previousValid === true`（零 TAA/SSSR/ReSTIR 重置）；相机移至 `200 m` 外验证 `GiLightGrid` 局部光正常注入；`<=1K` `"bc-page"` 提升与纯常驻 `Uber-Standard` PSO 计数验证。
- **上游来源（沿用或登记至 [porting/renderer.md](../../porting/renderer.md)）**：
  - `bc7enc_rdo`（`b9438627eef73a1157e84201b6fa6eb2ffd6d9f0` · MIT：`bc7e.ispc`, `rgbcx`, `ert`）— 离线 `"bc-page"` 编码器 [BcPageEncoder.cpp](../../../engine/tools/texture-codec/BcPageEncoder.cpp)；
  - `google/filament`（`41f996de` · Apache-2.0：`DFV_Multiscatter` / Fdez-Agüera 多散射 GGX 能量补偿）；
  - `FidelityFX-SDK`（`c6efa6bf` · MIT：`ffx_fsr3upscaler_rcas.h`, `ffx_spd.h`）与 `WickedEngine`（`0c97cfcd` · MIT：`TILE_BORDER=1` LDS 预取组织）；
  - `id Tech 8`（Tiago Sousa SIGGRAPH 2025）、Activision *Call of Duty* VRCS（SIGGRAPH 2023/2024）、UE5.5 *MegaLights*（SIGGRAPH 2025）与 NVIDIA *RTXDI* / *ReBLUR* — 仅参考公开论文与演讲架构思想，用原生 WebGPU WGSL / TypeScript 独立实现，不复制任何闭源代码。
