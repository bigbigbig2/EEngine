---
id: porting/renderer
state: current
verifies:
  files:
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/tests/oracle/reference/prev-lit-history.mjs
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/shaders/hzb_reduce.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/ambient_fill.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/assets/fog/source.json
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/assets/clouds/source.json
    - engine/src/render/gi/GiSceneQuery.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/tests/oracle/reference/gi-world-sdf-legacy-trace.mjs (retired independent reference)
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_watertight.ts
    - engine/tests/oracle/reference/retired-gi_probe_transport.mjs (independent reference)
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/shaders/native/micro_vis_attr.ts
    - engine/src/shaders/foliage/sw_omm.ts
    - engine/src/shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.ts
    - engine/src/assets/codec/MicroNtcGuidedBc.ts
    - engine/src/shaders/gi/gi_voxel-LICENSE.txt
---

> The Wave 3 camera-radiance `PrevLitHistory` and separate reflection hit-light paths below describe their historical ports, not the current production owner. Current reflection and GI screen endpoints consume current world-source lighting or the shared precise residual. Historical camera capture reference now lives only under `engine/tests/oracle/reference/`.

# Renderer 与效果：现役开源来源与许可账本

本页只保留**当前生产或活跃实验模块仍在消费**的第三方算法来源、固定 Revision、许可证与核心适配边界。随包分发的 `LICENSE*` / `NOTICE*` / `source.json` 保留在 `engine/src/` 对应目录内；历史上已退休方案（Signal-Rate、Surface Work V3、SCGI、旧研究笔记）可追溯 `git show 6c526446:docs/porting/renderer.md`。

---

## 1. 时域重建、后处理与曝光（V6 M1）

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| [google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700)<br>`41f996de8fcc2d6b60b73159aa1bc44a05a40700` · `Apache-2.0` | `taa.mat::{sampleTextureCatmullRom, RGB_YCoCg, tonemap/untonemap, clipToBox, preventFlickering}` | `NativeTaaRuntime` → `reconstructedRadiance` → `Radiometry`/`Bloom`/`Present` | 选定数学核适配：5-tap Catmull-Rom + deringing、max3 Karis、YCoCg 精确线段裁剪与 Lottes 抗闪烁；本地适配为单 Pass Compute、Rec.2020 + 预曝光缩放、3×3 逆向 Z 膨胀与 128-bit identity 遮挡检测 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264)<br>`0c97cfcdc2a146e12e31ef9464a7aece71706264` · `MIT` | `temporalaaCS.hlsl` (`TILE_BORDER=1` LDS 预取) | `NativeTaaRuntime` (`10×10` 共享内存邻域预取) | 仅作 Tile 预加载组织参考；不采用其单次双线性历史与 RGB clamp |
| [GPUOpen FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)<br>v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `ffx_fsr3upscaler_upsample.h`（抖动感知 3×3 Lanczos2 + 椭球方差裁剪 + 静态锁）、`ffx_fsr3upscaler_rcas.h::FsrRcasF`、`spd/ffx_spd.h`（4-mip/dispatch LDS 单趟金字塔降采样） | `NativeTaaRuntime`（统一 `1.00×` 单趟 TAA + `0.50×..0.99×` 2-Pass Native TSR，彻底替换 14-Pass `Fsr3UpscalerRuntime` 生产路径）；`SurfacePresentPass`（内联 5-tap RCAS）；`HierarchicalZBuffer` + `hzb_reduce.ts`（2-Pass 统一 SPD `rg32float` 深度金字塔，退役 6-Pass `NearestDepthPyramid`） | 波次 1 已采用：Native TSR 对称居中 3×3 Lanczos2 + 5-tap Catmull-Rom + 128-bit Identity 反遮挡 + 静态锁（1080p@0.67× 1.16 ms、闪烁 0.50%）；SPD 按 WebGPU Core `<=4` write-only storage 纹理实现 4-mip/dispatch LDS + 精确保守 NPOT 覆盖（偶数 2×2 无除法快路径，1080p 0.194 ms） |

---

## 2. Virtual Geometry 剔除与可见性（V6 M3）

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)<br>`9e1f07b159d3cb777f1c67ed31fc11fd117986f4` · `MIT` | `meshletutils.cpp::{computeBoundingSphere, computeClusterBounds}` | `ResidentClusterAbi::computeResidentClusterCone` → 字 18 `cone` → `view_geometry_selection::selection_cone_occluded` | 忠实核移植；本地经余子式逆变换视点至局部空间支持非均匀缩放与镜像（详见 `engine/tools/asset-core/vendor/meshoptimizer/source.json`） |
| `zeux/niagara` (`MIT`) & Wihlidal GDC 2016 | `meshlet.mesh.glsl` 微三角形剔除组织 | `view_geometry_packet::emit_indexed_packet` | Reference + 本地保守 WGSL：2048B LDS 顶点预投影、齐次 6 平面、Y-down 有向面积及扩张像素中心区间测试 |
| [SamG-Coder/solstice](https://github.com/SamG-Coder/solstice/tree/c6338e110ad08c8287496fc00428355b224b02fa)<br>`c6338e110ad08c8287496fc00428355b224b02fa` · `MIT` | `vg/culling.rs`、`cull_control.wgsl::advance` | `ViewGeometryExecution.selectBatches`、`view_geometry_selection.ts` | 单 Pass 多波间接遍历组织参考；本地保持双队列 phase、64-lane prefix 与 HZB fail-open |
| [sebbbi/OffsetAllocator](https://github.com/sebbbi/OffsetAllocator) · `MIT` | 物理字节池分配器 | `engine/src/gpu/OffsetAllocator.ts` → `GeometryProductBytePool` | 波次 2 升级为 Desktop 单一 `geometry_pool` 物理字节池 + 加载期 off-thread Worker 紧凑 4 码对齐 V5 AoS 重排（`NONE/8B/12B/24B`，零 `.ee*` 重烘焙）与三流热记录（`64 B HotFrameInstance` / `32 B HotRasterCluster` / `32 B HotCullCluster` / `16 B ColdClusterMeta`） |
| [Timberdoodle](https://github.com/Sunset-Flock/Timberdoodle) `aa7f3548` · `Apache-2.0` & [The-Forge](https://github.com/ConfettiFX/The-Forge) · `Apache-2.0` | 混合大三角硬件 MRT + 微三角 Visibility Buffer 分流组织 | `ViewGeometryExecution` / `NativePacketPipelines` / `NativeSurface` / `SparseTileClosurePoolAbi` / `NativeTaaRuntime` | 波次 2 采用并经 Card G 演进为 `Hybrid 2B-Uber + Extended-Sparse HW MRT`：全路径硬件着色附件严格守住 `16 B RT0..RT2 <= 32 B` WebGPU Core（彻底退役全屏 `31.64 MiB RT3` 与 `40 B Scope 365`），纯 VT 材质零 `switch` `Uber-VT-Pure` 归并，扩展材质在 `TileClosurePreAlloc`（Scope 376，`14 VGPR`）+ `8×8` 双位图 `POPC` 变长（`0/16/32 B`）OpenPBR 1.1 闭包池零原子直写与 `TileClosureCompactMixed` 无损合流，VT 微三角核走 `MicroVisAttrInterpolate` 前端解耦 + `VIEW_GEOMETRY_KEY_MRT_BIT` 1/8 随机双 Mip VT 反馈 + 共面 Winner `visibility` 守卫 + `hwIndices` 溢出零丢面降级 |

---

## 3. Virtual Shadow Maps（VSM）与方向光（V6 M2 / M4）

随包许可：`engine/src/render/assets/vsm/{NOTICE.txt, Sundial-LICENSE.txt, Timberdoodle-LICENSE.txt}`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae` & `4ab9446c07ccaa97a03e6f719275fe98d362be25` · `Apache-2.0` | `find_free_pages`/`allocate_pages`、`invalidate_pages.hlsl`、`cull_and_draw_directional_pages.hlsl`、`directional_vsm_entry_task` | `VsmAllocatePagesPass`、`VsmInvalidationPass`、`VsmDepthBoundsPass`、`ShadowDirtyDomain`、`VsmAtlasRasterPass`、`vsm_geometry.ts`、`vsm_foliage_wpo.ts`（植被 M4 已采用） | 参考 free-first/unvisited-next 分配、局部实例失效与 meshlet 位图 broad phase；WebGPU 适配为有序 32-bit 唯一 writer，并在 M4 扩展为两比特静动页状态机（`DYNAMIC_ONLY`/`STATIC_CACHED`）、双金字塔 `ShadowDirtyDomain`、惰性 `staticAtlasDepth` 与 WPO Disable Distance 距离截断 |
| Sundial `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d` · `MIT` | `raster.ts::casterVertex`、`kernels.ts::pageRectLs` | `vsm_prepared_raster.ts`、`VsmGeometryRaster` | 硬件 `clip-distances` 路径单角点拉取；软件裁剪路径并存，保留完整 compute SAT 与 MASK 梯度 |
| [bevyengine/bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31)<br>`fd98063564218bd210308675602a3e9643014c31` · `MIT OR Apache-2.0` | `shadow_sampling.wesl::sample_shadow_map_castano_thirteen` + Castano 2013 Tent | `vsm_sampling.ts` → `OpaqueDeferredLightingPass`（零 V5 解码超薄 `rgba8unorm` Sun Shadow Pass Scope 362，无太阳阴影 0 B / 0.00 ms）→ Pass 2B | 波次 1 退役独立 `OpaqueDirectionalLightPass`；近景/混合端点 5→9 早退、非混合远景 4-Gather Tent，保留接收面梯度、逆向深度与级联混合 |

---

## 4. Virtual Texture、资产压缩与材质/植被（V5 / V6 M2 / M4）

随包许可：`engine/src/assets/codec/vendor/*/{LICENSE*, NOTICE*, source.json}`、`engine/src/shaders/alpha_hash-LICENSE.txt`、`engine/src/render/assets/foliage/{LICENSE.txt, WickedEngine-LICENSE.txt, Filament-LICENSE.txt, GodotOctahedralImpostors-LICENSE.txt, SmartImposter-LICENSE.txt, BendSSS-LICENSE.txt, QuickGrass-LICENSE.txt, BevyFeronia-LICENSE.txt}`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Intel SamplerFeedbackStreaming `714e144df957336fa36022acabaa19e826f9850c` · `MIT` | `StreamingResourceBase::{ProcessFeedback, QueuePendingTileLoads, QueuePendingTileEvictions}` | `VirtualTextureResidency`、`VirtualTextureFeedback` | 延迟反馈、父链闭包、保护尾页与淘汰/救援机制；M4 新增同行连续段上传合并 |
| [core-code/LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a) `464397d9` · `MIT` & WickedEngine `54518f2c`/`df44c3db` · `MIT` | `renderVT.frag::mipmapLevel`、`SampleVirtual`、`visibility_surfaceCS.hlsl` | `VirtualTextureAbi.ts`、`virtual_texture.ts`、`VirtualTextureFeedback.ts`、`NativeSurface` | 波次 2 升级为 `16 B` 紧凑 VT 元数据 + `rgba16uint` 三通道共享页表 + `88 KiB` 紧凑无原子哈希反馈板（16× 瘦身，1080p 反馈仅 `0.065 ms`，彻底删除 1 KiB LDS `native_vt_mailbox` 与 Pass 1 全局原子） |
| [microsoft/DirectXTex](https://github.com/microsoft/DirectXTex/tree/368b2d89c2278fd59bec49b04abb1159183ce1ab) `368b2d89c2278fd59bec49b04abb1159183ce1ab` · `MIT` & [darksylinc/betsy](https://github.com/darksylinc/betsy/tree/cc723dcae9a6783ae572f64d12a90d60ef8d631a) `cc723dca` · `MIT` | `DirectXTex/Shaders/BC7Encode.hlsl::{TryMode456CS, TryMode137CS, TryMode02CS, EncodeBlockCS, compress_endpoints0..7, block_package0..7}`、`betsy/bin/Data/bc4.glsl`（Fabian Giesen / stb_dxt 最优索引） | `engine/src/shaders/gpu_bc_encoder/{directxtex_bc7.ts, betsy_bc4_bc5.ts, fused_micro_ntc_guided_bc.ts, mips.ts}` → `ImageTextureTranscoder` → `TextureResidency` / `VirtualTextureResidency` | **已采用**：全 8 模式 64+64 分区 DirectXTex BC7 与 Betsy 4×4×4 BC4/BC5 忠实 WGSL 移植（随包 `LICENSE-DirectXTex.txt` / `LICENSE-betsy.txt` / `source.json`），替代闭源 Spark EULA 内核；Card G.6b 新增洁净室单核融合 `FusedMicroNtcGuidedBc7Bc5CS`（`TV-MicroNTC + u16 Guided-BC7` 局部 P-bit 重拟合 + 时分复用 `5.5 KiB` LDS 直调 MIT `EncodeBlockCS` 与去原子 `betsy_pack_bc4_indices`，`<= 2 MiB` 环形暂存，`0 B` spill，24 页 `0.54 ms` / `FLIP 0.0193`） |
| 洁净室论文重写：稀疏索引 `N=3 SW-OMM`（参考 NVIDIA Opacity Micromap 规范公开几何划分原理） | 重心 `8×8`（`64` 等面积子三角）`2-bit` 状态机 + 每 32 三角稀疏位图索引（无闭源依赖） | `engine/src/geometry/SparseOpacityMicromap.ts`、`engine/src/shaders/foliage/sw_omm.ts` → 植被离线烘焙、`H/M5 Merged-CWBVH-8` 与 `H2 VSM 2.0` | **已采用（Card G.5）**：不透明几何 `0 B`、AlphaTest 植被 `12 B/32 tri` 头 + 仅 `Mixed` 三角 `16 B` 块（实测松针卡 `4.25 B/tri`、跳过率 `96.44%`、4096/4096 逐比特零 Alpha 误差） |
| 资产编解码工具链（`libavif 1.3.0 / 1aadfad9`、`libaom 3.12.0 / 3b624af4`、`zstd 1.5.7`、`KTX-Software`） | `engine/src/assets/codec/`、`engine/tools/` | `ImageTextureSource`、`CookedAssetPreparation`、`ImageTextureTranscoder` | AVIF/Zstd/R8 离线封装 + 内置 MIT WebGPU 运行时 BC7/BC5/BC4 转码 |
| [Microsoft DirectXTex](https://github.com/microsoft/DirectXTex/tree/368b2d89c2278fd59bec49b04abb1159183ce1ab) · MIT | `DirectXTex/BC6HBC7.cpp::D3DX_BC7::Decode`、`DirectXTex/BC4BC5.cpp::BC4_UNORM::DecodeFromIndex` | `engine/src/shaders/gpu_bc_encoder/portable_bc_decode.ts`，共用现有 DirectXTex 分区与权重表 | BC4/5 UNORM 和 BC7 八模式的 WGSL 解码，oracle 对同块硬件采样及独立插值。当前只验块，尚未签生产驻留与 VT 消费。 |
| NVTT Alpha Coverage & Godot Alpha Hash (`engine/tools/texture-codec/nvtt-alpha-source.json`、`engine/tests/oracle/reference/foliage/godot/source.json`) | `AlphaCoverage.cpp`、`alpha_hash.ts` | 植被覆盖拟合与 Hashed Alpha 材质路径 | 保持直通 RGB 与精确 R8 覆盖率；独立 coverage 管线 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264) `0c97cfcd` · `MIT` | `shaders/windCS.hlsl::{compute_wind, main}`、`globals.hlsli::{sample_wind, sample_wind_prev}` | **已采用（M1）**：`GlobalWindField` + `foliage_wind.ts` → `PackedVisibility` / `OpaqueDirectionalLight` / `GiScreenProbes` / `NativeSurface` + `NativeTemporalSeed` | 保留单纹双帧 `.rg=curr / .ba=prev` 精确运动向量与 6-octave 周期阵风；WebGPU 适配为 `256×256 rgba16float`（`1.00 MiB`，不可变消费视图 + `copyTextureToTexture` 前帧快照）叠加刚体保宽弧长旋转弯曲与位置连续水密叶颤 |
| [SmartImposter](https://github.com/SamG-Coder/SmartImposter/tree/fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d) `fe2ac7cc` · MIT & [SmartImposter-WebGPU](https://github.com/SamG-Coder/SmartImposter-WebGPU) · MIT & [Godot-Octahedral-Impostors](https://github.com/wojtekpil/Godot-Octahedral-Impostors/tree/706e9a5550e77844815c8608879514e702d77e84) `706e9a55` · MIT & WickedEngine `0c97cfcd` · MIT | `impostor.rint`（`atlasUV` 半纹素防串格）、`forest/march.wgsl`（`SHELL=0.14` 深度壳层光线步进 + 6 步二分细化）、多视角 64 射线树冠 AO / 法线离散度扩散与逐株植物光学、`impostor_prepareCS / impostorPS` | **已采用（M2 + P0/P1）**：[foliage_optics.ts](../../engine/src/shaders/foliage/foliage_optics.ts)、[octahedral_impostor.ts](../../engine/src/shaders/foliage/octahedral_impostor.ts)、[OctahedralImpostorAtlas.ts](../../engine/src/render/foliage/OctahedralImpostorAtlas.ts)、[OctahedralImpostorBaker.ts](../../engine/src/render/foliage/OctahedralImpostorBaker.ts)、[OctahedralImpostorPass.ts](../../engine/src/render/foliage/OctahedralImpostorPass.ts)、[native_surface.ts](../../engine/src/shaders/native/native_surface.ts)（许可随包写入 `GodotOctahedralImpostors-LICENSE.txt` / `SmartImposter-LICENSE.txt`）；单测 [foliage-impostor-math.test.mjs](../../engine/tests/unit/foliage-impostor-math.test.mjs)、[foliage-optics.test.mjs](../../engine/tests/unit/foliage-optics.test.mjs) 与实机 Oracle [foliage-impostor-gpu.mjs](../../engine/tests/oracle/foliage-impostor-gpu.mjs) | 忠实移植半八面体 3 帧视差、深度壳层光线步进（近景 `SHELL=0.14` + 6 步二分）、4 平面 64 射线多视角树冠 AO / SkyVis / 矢量平均法线离散度（`foliage_spread_ndl`）与逐株植物变色 / 角质层菲涅尔光泽；新增每树种 `16³` 3D 树冠体素网格（`@group(1) @binding(25)`，`8 KiB/种`，0 新增采样纹理、0 新增 PSO 变体）统一近景 3D VG 与中远景 Impostor 树冠内腔阴影，并维持 Visibility-Buffer（`r32uint` 4 B/px）+ 1× Deferred Compute 架构 |
| WickedEngine `0c97cfcd` · `MIT` (`hairparticle_simulateCS.hlsl`)、[NicoZweifel/bevy_feronia](https://github.com/NicoZweifel/bevy_feronia/tree/f3ab133f683791e5f52b8ed57e88cb40b3c9b4b3) `f3ab133f` · `MIT OR Apache-2.0`、[simondevyoutube/Quick_Grass](https://github.com/simondevyoutube/Quick_Grass/tree/6b56164272f213e353a4045d1439d071d5a968cd) `6b561642` · `MIT` | Compute 滑窗地被散射与 workgroup 原子压缩、跨叶曲面法线、锥形弯曲草叶与掠射加厚 | **已采用（M3）**：[ground_cover.ts](../../engine/src/shaders/foliage/ground_cover.ts)、[GroundCover.ts](../../engine/src/render/foliage/GroundCover.ts)、[GroundCoverPass.ts](../../engine/src/render/foliage/GroundCoverPass.ts)（许可随包写入 `QuickGrass-LICENSE.txt` / `BevyFeronia-LICENSE.txt`）；单测 [foliage-ground-cover-abi.test.mjs](../../engine/tests/unit/foliage-ground-cover-abi.test.mjs) 与实机 Oracle [foliage-ground-scatter-gpu.mjs](../../engine/tests/oracle/foliage-ground-scatter-gpu.mjs) | 独立 24 B/实例有界缓冲不进 `GpuScene`（V1）；采用硬件 Early-Z Visibility-Buffer（`r32uint` Scope `333`）+ 1× Deferred Compute Shade（Scope `335`）接入 M1 双帧风场、Filament 次表面与精确双帧运动向量 |
| Sony Interactive Entertainment / Bend Studio Screen-Space Shadows（`WatchDogStudios/WDScreenSpaceShadows@81d04dcd`, `Apache-2.0`） | `BuildDispatchList`、`ComputeWavefrontExtents`、`WriteScreenSpaceShadow` | **Card H2 已退役**：原 `bend_sss.ts`、`BendScreenSpaceShadowsPass.ts` 与 `bend-sss-dispatch.test.mjs` 已删除，其 `0–25 cm` 接触阴影由 [SunShadowPass.ts](../../engine/src/render/lighting/SunShadowPass.ts) + [sun_shadow_v2.ts](../../engine/src/shaders/lighting/sun_shadow_v2.ts) 1-FMA Reverse-Z `groundCoverDepth` 预步进原生替代（保留 `BendSSS-LICENSE.txt` 与历史参考记录） | 消除 4 象限波前冗余派发与高 VGPR 耦合，零独立接触阴影 Pass；实机门禁由 [card-h2-v2-ultra-shadows-gpu.mjs](../../engine/tests/oracle/card-h2-v2-ultra-shadows-gpu.mjs) 接管 |
| 洁净室论文重写（Card H2 `V2-H2-Ultra` 阴影终局）：Heitz JCGT 2018 GGX `VNDF` + Heitz-Hill-McGuire i3D 2018 分瓣比率估计 + UE5 VSM 2.0 `SMRT` + 后验方差椭圆 `SIGMA-Pyramid` | 无闭源依赖；严格按第一性原理物理方程在原生 WebGPU WGSL 重写 | [SunShadowPass.ts](../../engine/src/render/lighting/SunShadowPass.ts)、[sun_shadow_v2.ts](../../engine/src/shaders/lighting/sun_shadow_v2.ts)、[megalights_v2.ts](../../engine/src/shaders/lighting/megalights_v2.ts)、[SharedShadowVolumePass.ts](../../engine/src/render/lighting/SharedShadowVolumePass.ts)、[vsm_cull_aux.ts](../../engine/src/shaders/vsm/vsm_cull_aux.ts) → `OpaqueDeferredLightingPass` / `FogView` | `VSM_BORDER = 0` 单池 + `vsm_cull_aux` 8×8 PageHZB + `0–25 cm` 预步进 + `Merged-CWBVH-8` 有色玻璃透射 + 去 Halton 抖动漂移双线性时域与椭圆 `SIGMA-Pyramid`；无偏三核 `MegaLightsV2`（确定性分瓣、2 次纯 ALU VNDF + MRP、`16 B/px` RGB9E5 历史、退役 `32 B/px` ReSTIR Mode B 与假针孔 `RectAreaLight`）与 `64×36×32` 共享体素阴影体 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/6c5d0e61f1e4ad7ecd4fe0d7ce9927e1c4e8cc71) `6c5d0e61` · `MIT` | `wiNoise.h`、`wiTerrain.h`、`wiTerrain.cpp::{ComputePropPlacements, grass_band_weight, pow8}` | **已采用（示例，文件于 `7ab87698` 随植被示例清理删除）**：`wicked-terrain-port.mjs`（许可随包写入 `WickedEngine-LICENSE.txt`）；单测 `procedural-forest-wicked-terrain.test.mjs` | 忠实移植 Perlin+Voronoi 地形修饰栈、样条压路排斥、4 区域坡度/海拔生态、SplitMix64 椭圆树丛聚落与 `pow8` 边界锐化草海，叠加空间哈希防穿插与通道 B 浏览器实时生态重算 |
| [Nanite Foliage](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage) · 公开设计资料 | 断开树叶的覆盖保持、聚合表示与独立阴影问题 | 参考架构，不移植代码 | WebGPU 不复刻其逐砖软件体素光栅 |
| [Proland 森林](https://github.com/rubenanapu/proland/tree/e59a245f1f8901023c7cb726b4392b898113ec04/forest) `e59a245f` · GPLv3+／另行许可 | `renderTreeShader3D.glsl`、`terrainShader.glsl`、`renderTreeShadow3D.glsl` → 单株／远地表／阴影分开选择的参考 | 参考架构，不移植代码 | 林分接管以本地世界空间分布、天际线和遮挡合同验证。 |
| [`rgbcx`](https://github.com/richgel999/bc7enc_rdo/blob/b9438627eef73a1157e84201b6fa6eb2ffd6d9f0/rgbcx.h) `b9438627` · 可选 MIT | `encode_bc3` / `encode_bc5` → 可能的离线编码 | 候选依赖，未引入 | 仅在确定需要相关压缩属性后引入，评材与覆盖率 mip 不由编码器负责。 |

---

## 5. 屏幕空间效果（XeGTAO、SSSR）与大气/云雾/透明（V6 M5）

随包许可：`engine/src/render/ao/{LICENSE-XeGTAO.txt, LICENSE-PBRT.txt}`、`engine/src/render/assets/{atmosphere, sssr, fog, clouds}/*`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c` · `MIT` | `XeGTAO.hlsli::{Multi-bounce AO polynomial, Algorithm 2}`、`vaGTAO.hlsl::SpatioTemporalNoise`（共用 ABI/数学/噪声辅助） | Card H/M5 已退役独立 `ContactAoPass` / `XeGtao*` 生产路径，保留共用辅助并在 `shaders/ao/inline_vbao.ts` + `OpaqueDeferredLightingPass.ts` 落地超薄半分辨率 `32-bit VBAO` + `Bitmask-GGX` + 条件区间比 `W_micro(ρ)` | 解决薄件黑晕、`0.15–0.35 m` 与屏幕探针二次乘算以及掠射角镜面遮蔽问题；关闭态 `0 Pass / 0 B` |
| FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `ffx_sssr_intersect.h::{SampleGGXVNDF, FFX_SSSR_HierarchicalRaymarch, FFX_SSSR_ValidateHit}`、`ffx_denoiser_reflections_reproject.h`（双运动时域重投影） | `SssrRuntime`（2-Pass `Refl/Trace` + `Refl/Denoise`）+ 共享 `PrevLitHistory` → `OpaqueDeferredLightingPass` Pass 2B 内联 4-Tap 双边合成 | 波次 3 已采用：合并双瓣为清漆优先、基底回退的统一单瓣半分辨率反射（`16 B` 紧凑 `SssrWorkSurface`、直读 Split MRT、`1-Tap AerialPerspective`、`r>=0.15` 内联 GI `octFiltered`、`r<0.15` 镜面 SDF 回退、10×10 LDS 粗糙度自适应预滤波 + FFX 双运动时域累积与 Pass 2B Option A 内联合成）；彻底退役 `sssr_work_prepare/classify/prepare/spatial/composite`、`LobeResources[1]`、`reflectionReceivers` 与 `GiRoughSpecular`（1080p 反射 `3.436 → 1.818 ms`，提速 1.89×） |
| [sebh/UnrealEngineSkyAtmosphere](https://github.com/sebh/UnrealEngineSkyAtmosphere/tree/183ead5bdacc701b3b626347a680a2f3cd3d4fbd) `183ead5bdacc701b3b626347a680a2f3cd3d4fbd` · `MIT` + [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/accaa68f838f95ec4b381f877cc86fcee9f4b60b) `accaa68f838f95ec4b381f877cc86fcee9f4b60b` · `MIT` | `RenderSkyCommon.hlsl`、`RenderSkyRayMarching.hlsl::{RenderTransmittanceLutPS, NewMultiScattCS, SkyViewLutPS, RenderCameraVolumePS, IntegrateScatteredLuminance}`、`SkyAtmosphereCommon.cpp`、`skyHF.hlsli::AccurateAtmosphericScattering`、`skyAtmosphere_cameraVolumeLutCS.hlsl` | `AtmosphereLutResources`（World 4-LUT）+ `AtmosphereView`（View SkyView + 32³ Aerial）→ 全 10 个直接消费者 | W1/W1-R 忠实核移植 Hillaire EGSR 2020 动态 4-LUT 并退役 16 MiB 静态 Takram LUT（随包 `engine/src/render/assets/atmosphere/{source.json, LICENSE-UnrealEngineSkyAtmosphere.txt, LICENSE-WickedEngine.txt}`）；W1-R 修复 32 km `AerialPerspective` 为 64 步前向累加前缀积分 + 距离线性切片插值（`0–2 km` 误差 ≤ 0.32%、稳态 0.037 ms），移植物理 10 步平方分布月光单散射 + SkyView 月光多散射（全方向 ≤ 4.73% + 地球球影），并升级 3D fBm/陨石坑月面与等角 3×3 闪烁星空 |
| [godotengine/godot](https://github.com/godotengine/godot/tree/40be60ed71f431c4907e4e3f82607fd2d62f4387) `40be60ed71f431c4907e4e3f82607fd2d62f4387` · `MIT` + [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/accaa68f838f95ec4b381f877cc86fcee9f4b60b) `accaa68f838f95ec4b381f877cc86fcee9f4b60b` · `MIT` | `volumetric_fog_process.glsl::{halton_map, hash3f, cluster_get_item_range, main}`、`volumetric_fog.glsl`、`fogHF.hlsli::{GetFogAmount, GetFog}`、`lightShaftsCS.hlsl::main` | `FogView`（Balanced `160×90×64` Froxel + 解析双层高度雾）+ `LightShaftsPass`（`1/4` Res 云透射光束）→ `EnvironmentResolvePass` / `native_transparency` / `sssr_intersect` | W2-R 忠实移植（随包 `engine/src/render/assets/fog/{LICENSE, LICENSE-WickedEngine.txt, source.json}`）：① Godot 4 16 帧 3D Halton + 整数 `hash3f`、重投影先行失配关抖动、NaN/Inf 清洗与 0 额外显存 5-tap XY 空间去噪；② 对接 EEngine 3D Cluster `LocalLightWork` SPARSE（补齐全 `(tilesX×tilesY×24)` 雾群落占位，64 光源实测提速 **8.39×** 且误差 0%）；③ WickedEngine `startDistance`/`maxOpacity`/能量守恒太阳内散射锥 + 3-tap 远景 BSM 阴影，统一 `froxel_far / cos_view` 根治 60°/91° 画面四角 A3 双倍计雾（误差 ≤ 0.26%）；④ 48-tap 云透射耦合光束 + 4-tap 天空掩码双边上采样，以及 `VSM/media_receivers` Reverse-Z 深度剔除 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/accaa68f838f95ec4b381f877cc86fcee9f4b60b) `accaa68f838f95ec4b381f877cc86fcee9f4b60b` · `MIT` + [sebh/TileableVolumeNoise](https://github.com/sebh/TileableVolumeNoise/tree/1f879a26b89aaa4b5a7f112f14ec149d08057661) `1f879a26b89aaa4b5a7f112f14ec149d08057661` · `MIT` + [takram-design-engineering/three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4) `b012ad06d858fc035d88aacfd73f092f93c994e4` · `MIT` | `volumetricCloudsHF.hlsli`、`volumetricCloud_{shapenoise,detailnoise,curlnoise,weathermap,render,shadow_render,reproject}CS.hlsl`、`volumetricCloud_upsamplePS.hlsl`、`TileableVolumeNoise.cpp`、`cloudsResolve.frag`、`catmullRomSampling.glsl`、`varianceClipping.glsl` | `CloudResources`（4 噪声烘焙 + 2-Cascade 3 通道 BSM）+ `CloudView`/`CloudTemporal`（HZB 早退光线步进 + Takram 时域解析）+ `EnvironmentResolvePass`（高斯双边上采样）→ `FogView` / `LightShaftsPass` / `OpaqueDirectionalLight` / `NativeSurface` / `PhysicalSkyIBL` | W3-R 忠实移植（随包仅文本许可与清单 `engine/src/render/assets/clouds/{LICENSE-WickedEngine.txt, LICENSE-TileableVolumeNoise.txt, LICENSE-Takram.txt, source.json}`，原 Takram 二进制云资产与旧 `WeatherEndpoints`/`CloudDemand`/prefix 队列永不恢复）：① `sebh` 正模 3D 无缝平铺 + WickedEngine `128³` BaseShape/`32³` DetailErosion/`128²` Curl/`512²` 双层 WeatherMap 惰性 GPU 烘焙；② WickedEngine 双层云（积云+高空卷云）、4 阶能量守恒多散射（主阶 HG-Draine）、近表细节自阴影 + 3 通道 BSM 宏阴影、`VolumetricGroundContribution`、`SkyIrradiance/(2π)` 与独立轻量 `CLOUD_IBL_WGSL`；③ Reverse-Z 单次 HZB 深度早退 + Takram 5-tap Catmull-Rom / 3×3 方差 `clipAABB` / `getClosestFragment` + WickedEngine 高斯深度双边上采样；三档显存严格区分（`17.80 / 31.15 / 37.08 MiB`，关闭严格 `0 B`） |

---

## 6. 全局光照

随包许可：`engine/src/shaders/gi/gi_watertight-LICENSE.txt`（pmndrs/bvh 与 pmndrs/gi 的 MIT 声明）。现行 GI 架构与缺口见 [M3 模块书](../modules/M3-ao-and-diffuse-gi.md)（早期原设计已归档至 [GI 表面缓存设计](../history/design/eengine-gi-surface-cache-2026-11.md)）。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 采用状态与边界 |
| :--- | :--- | :--- | :--- |
| [AMD FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55) v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `sdk/include/FidelityFX/gpu/brixelizer/ffx_brixelizer_trace_ops.h::FfxBrixelizerTraverseRaw`（紧砖内步进 + 空砖 DDA 跳过） | `GiWorldSdf`（现役雾空间场）+ `engine/tests/oracle/reference/gi-world-sdf-legacy-trace.mjs`（旧 GI/反射 SDF ray 独立参考） | **历史波次 3（SDF ray 生产路径已退役，完整参考保留）**：升级为 `2 × 256×256×96 r8unorm` 硬件三线性 3D SDF（`12.00 MiB`，±0 显存）+ GPU-Owned 页表（`EMPTY`/`UNKNOWN` 哨兵零纹素读 DDA）+ 3-Tap 砖内法线 + 仅遮挡阴影变体 `gi_world_trace_occluded`；距离仍来自本地已 cook 资产 SDF，不搬运行时体素化；`Unknown` 严格不判 `Escape` |
| [AMD FidelityFX SDK Brixelizer GI](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/brixelizergi) · v1.1.4 / MIT | 实际 `FfxBrixelizerGIEmitPrimaryRayRadiance`、`EmitIrradiance`、`PropagateSH` 的分相注入与独立方向场职责 | `GiSurfaceCache` / `GiScreenProbes` / sparse Native direct injection；按实际源面片、余弦PDF、当前精确例外适配 WebGPU；[许可证](../../engine/src/shaders/gi/gi_brixelizer_gi-LICENSE.txt) | **联合源码候选，未准出**；不搬闭源Lumen，不声称当前质量或净成本达标 |
| [GPUOpen Capsaicin](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/tree/914b91596cd119eda85fbc1d3c7ee6ac391b1452) GI-1.0 `914b91596cd119eda85fbc1d3c7ee6ac391b1452` · `MIT` | `render_techniques/gi1/{hash_grid_cache,screen_probes,gi_denoiser}.hlsl`（2 缓存架构 + 去遮挡双边边缘稳定） | `GiSurfaceCache` + `GiScreenProbes`（`gi_screen_probe.ts` 1-Pass `16×16` 无裙边 `10.2 KiB` LDS `gi_edge_stabilize`）+ 共享 `PrevLitHistory` | **已采用（波次 3）**：GI 从 5 缓存收拢为 2 缓存（`SurfaceCache` + `ScreenProbes`），彻底退役 `GiWorldRadianceCache`、41,472 槽 `World Brick SH-L1`、3-Pass 像素降噪与 `gi_view_receiver`；合批为 `GI/World` + `GI/ScreenProbes` + `PrevLitHistory`；硬件 RT 部分不移植，追踪由本地屏幕 HiZ + HW-SDF 承担 |
| [bevyengine/bevy](https://github.com/bevyengine/bevy/tree/c7627bd5f31bad130988b8643dbdf64cb1762970) `bevy_solari` `c7627bd5f31bad130988b8643dbdf64cb1762970` · `MIT OR Apache-2.0` + [GPUOpen Capsaicin](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/tree/914b91596cd119eda85fbc1d3c7ee6ac391b1452) `914b91596cd119eda85fbc1d3c7ee6ac391b1452` · `MIT` | `bevy_solari/src/realtime/restir.wesl`（参考蓄水池思路，已于 M2 退役） | `OpaqueDeferredLightingPass` + `megalights_v2.ts` + `opaque_deferred_lighting.ts` + `ambient_fill.ts`（`272 B AmbientFillUniform` 解析折叠）+ `NativeTransparency`（Post-TSR 单趟 Separate Translucency） | **已演进（M2 退役 `restir_di.ts`）**：原 ReSTIR DI Mode A/B 死代码已于 M2 彻底删除，局部光统一路由至线性直算 / 3 阶段屏幕空间扩张 Local VSM / `MegaLightsV2`（并行 Prefix-Sum CDF + Compact Indirect + 零 SFU `ReBlurLite`），保留 `ambient_fill.ts` 与 Post-TSR 单趟 `NativeTransparency`；未复制任何专有许可 RTXDI / NRD 代码 |
| UE5 Lumen [技术说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) · [SIGGRAPH 2022](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) | Screen Probe Gather、先屏幕后 SDF 的追踪链、World Radiance Cache、内容规范（墙厚 ≥ 10 cm） | 架构参考 | **仅参考公开资料**，不移植 UE 源码；卡片式 Surface Cache 已否决（见设计 §1.2） |
| [pmndrs/gi](https://github.com/pmndrs/gi/tree/14d16556473324d6817da48d411a2dd5a2f85674) `14d16556473324d6817da48d411a2dd5a2f85674` · `MIT` | `ddgiOctEncode` / `ddgiOctDecode` | `retired-gi_probe_transport.mjs` 的八面体方向编码（独立参考） | **已采用（仅编码）**。B1 的距离矩与调度随 G1 删除 |
| [pmndrs/bvh](https://github.com/pmndrs/bvh/tree/6163232053d200ab0655293e3144cec1d3eccc30) `6163232053d200ab0655293e3144cec1d3eccc30` · `MIT` | `bvhMakeRaySetup`、有序边函数、`bvhIntersectWatertight` | `gi_watertight.ts` → `GiSceneQuery` 精确叶查询 → 表面缓存诞生时取材 | **已采用（仅三角形求交）**。没有移植 BVH 遍历或 tinybvh |

`gi_asset_distance.ts` 是本地对已有量化无符号距离的下界实现，不算移植了 AMD 的核。候选核只有在许可、独立语义验证、真实生产消费三者都满足后，才改成"已采用"。离线对照（不是实施项）：[Godot LightmapperRD](https://github.com/godotengine/godot/blob/f62fdbde15035c5576dad93e586201f4d41ef0cb/modules/lightmapper_rd/lm_compute.glsl)（4.5.1 `f62fdbde15035c5576dad93e586201f4d41ef0cb` · `MIT`）。

| Tweakpane（MIT） | 示例参数调试面板 UI | `examples/shared/debug-panel.ts` | 仅用于 `examples/`，不进入 `engine/` 核心包 |
