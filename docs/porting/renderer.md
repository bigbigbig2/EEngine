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
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/gi/GiSdfClipmap.ts
    - engine/src/shaders/gi/gi_trace.ts
    - engine/src/shaders/gi/gi_screen.ts
    - engine/src/shaders/gi/gi_voxel-LICENSE.txt
---

# Renderer 与效果：现役开源来源与许可账本

本页只保留**当前生产或活跃实验模块仍在消费**的第三方算法来源、固定 Revision、许可证与核心适配边界。随包分发的 `LICENSE*` / `NOTICE*` / `source.json` 保留在 `engine/src/` 对应目录内；历史上已退休方案（Signal-Rate、Surface Work V3、SCGI、旧研究笔记）可追溯 `git show 6c526446:docs/porting/renderer.md`。

---

## 1. 时域重建、后处理与曝光（V6 M1）

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| [google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700)<br>`41f996de8fcc2d6b60b73159aa1bc44a05a40700` · `Apache-2.0` | `taa.mat::{sampleTextureCatmullRom, RGB_YCoCg, tonemap/untonemap, clipToBox, preventFlickering}` | `NativeTaaRuntime` → `reconstructedRadiance` → `Radiometry`/`Bloom`/`Present` | 选定数学核适配：5-tap Catmull-Rom + deringing、max3 Karis、YCoCg 精确线段裁剪与 Lottes 抗闪烁；本地适配为单 Pass Compute、Rec.2020 + 预曝光缩放、3×3 逆向 Z 膨胀与 128-bit identity 遮挡检测 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264)<br>`0c97cfcdc2a146e12e31ef9464a7aece71706264` · `MIT` | `temporalaaCS.hlsl` (`TILE_BORDER=1` LDS 预取) | `NativeTaaRuntime` (`10×10` 共享内存邻域预取) | 仅作 Tile 预加载组织参考；不采用其单次双线性历史与 RGB clamp |
| [GPUOpen FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)<br>v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `ffx_fsr3upscaler_*`、`ffx_fsr3upscaler_rcas.h::FsrRcasF` | `Fsr3UpscalerRuntime`（`scale < 1.0`）；`SurfacePresentPass`（内联 5-tap RCAS + 半分辨率 Bloom） | `scale=1.0` 走 `NativeTaaRuntime`，缩放态走 `Fsr3UpscalerRuntime`，按 Fence 互斥释放历史；RCAS/Glow 不回写 TAA 历史 |

---

## 2. Virtual Geometry 剔除与可见性（V6 M3）

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)<br>`9e1f07b159d3cb777f1c67ed31fc11fd117986f4` · `MIT` | `meshletutils.cpp::{computeBoundingSphere, computeClusterBounds}` | `ResidentClusterAbi::computeResidentClusterCone` → 字 18 `cone` → `view_geometry_selection::selection_cone_occluded` | 忠实核移植；本地经余子式逆变换视点至局部空间支持非均匀缩放与镜像（详见 `engine/tools/asset-core/vendor/meshoptimizer/source.json`） |
| `zeux/niagara` (`MIT`) & Wihlidal GDC 2016 | `meshlet.mesh.glsl` 微三角形剔除组织 | `view_geometry_packet::emit_indexed_packet` | Reference + 本地保守 WGSL：2048B LDS 顶点预投影、齐次 6 平面、Y-down 有向面积及扩张像素中心区间测试 |
| [SamG-Coder/solstice](https://github.com/SamG-Coder/solstice/tree/c6338e110ad08c8287496fc00428355b224b02fa)<br>`c6338e110ad08c8287496fc00428355b224b02fa` · `MIT` | `vg/culling.rs`、`cull_control.wgsl::advance` | `ViewGeometryExecution.selectBatches`、`view_geometry_selection.ts` | 单 Pass 多波间接遍历组织参考；本地保持双队列 phase、64-lane prefix 与 HZB fail-open |
| [sebbbi/OffsetAllocator](https://github.com/sebbbi/OffsetAllocator) · `MIT` | 物理字节池分配器 | `engine/src/gpu/OffsetAllocator.ts` → `GeometryProductBytePool` | 用于 4-Bank 几何驻留前缀精确分配与无移动回收 |

---

## 3. Virtual Shadow Maps（VSM）与方向光（V6 M2 / M4）

随包许可：`engine/src/render/assets/vsm/{NOTICE.txt, Sundial-LICENSE.txt, Timberdoodle-LICENSE.txt}`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae` · `Apache-2.0` | `find_free_pages`/`allocate_pages`、`invalidate_pages.hlsl`、`directional_vsm_entry_task` | `VsmAllocatePagesPass`、`VsmInvalidationPass`、`vsm_geometry.ts` | 参考 free-first/unvisited-next 分配、局部失效与 meshlet 位图 broad phase；WebGPU 适配为有序 32-bit 唯一 writer，无 64-bit 原子与 mesh shader |
| Sundial `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d` · `MIT` | `raster.ts::casterVertex`、`kernels.ts::pageRectLs` | `vsm_prepared_raster.ts`、`VsmGeometryRaster` | 硬件 `clip-distances` 路径单角点拉取；软件裁剪路径并存，保留完整 compute SAT 与 MASK 梯度 |
| [bevyengine/bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31)<br>`fd98063564218bd210308675602a3e9643014c31` · `MIT OR Apache-2.0` | `shadow_sampling.wesl::sample_shadow_map_castano_thirteen` + Castano 2013 Tent | `vsm_sampling.ts` → `OpaqueDirectionalLightPass` (`rgba16float`) → `NativeSurface` | 近景/混合端点 5→9 早退、非混合远景 4-Gather Tent；保留接收面梯度、逆向深度与级联混合 |

---

## 4. Virtual Texture、资产压缩与材质/植被（V5 / V6 M2 / M4）

随包许可：`engine/src/assets/codec/vendor/*/{LICENSE*, NOTICE*, source.json}`、`engine/src/shaders/alpha_hash-LICENSE.txt`、`engine/src/render/assets/foliage/LICENSE.txt`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Intel SamplerFeedbackStreaming `714e144df957336fa36022acabaa19e826f9850c` · `MIT` | `StreamingResourceBase::{ProcessFeedback, QueuePendingTileLoads, QueuePendingTileEvictions}` | `VirtualTextureResidency`、`VirtualTextureFeedback` | 延迟反馈、父链闭包、保护尾页与淘汰/救援机制；M4 新增同行连续段上传合并 |
| [core-code/LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a) `464397d9` · `MIT` & WickedEngine `54518f2c`/`df44c3db` · `MIT` | `renderVT.frag::mipmapLevel`、`SampleVirtual`、`visibility_surfaceCS.hlsl` | `VirtualTextureAbi.ts`、`virtual_texture.ts`、`NativeSurface` | 4-word 紧凑页表元数据、稳态单原子反馈；Opaque Surface 时域单 Mip IGN 采样（保留精确双 Mip 诊断/GI 入口） |
| 资产编解码工具链（`libavif 1.3.0 / 1aadfad9`、`libaom 3.12.0 / 3b624af4`、`zstd 1.5.7`、`KTX-Software`、Spark BCn evaluation kernel） | `engine/src/assets/codec/`、`engine/tools/` | `ImageTextureSource`、`CookedAssetPreparation`、`ImageTextureTranscoder` | AVIF/Zstd/R8 离线封装 + WebGPU 运行时 BC7/BC5/BC4 转码；Spark 本地 evaluation 不随公开 dist 再分发 |
| NVTT Alpha Coverage & Godot Alpha Hash (`engine/tools/texture-codec/nvtt-alpha-source.json`、`engine/tests/oracle/reference/foliage/godot/source.json`) | `AlphaCoverage.cpp`、`alpha_hash.ts` | 植被覆盖拟合与 Hashed Alpha 材质路径 | 保持直通 RGB 与精确 R8 覆盖率；独立 coverage 管线 |
| [SamG-Coder/SmartImposter](https://github.com/SamG-Coder/SmartImposter/tree/fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d)<br>`fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d` · `MIT` | `shaders/impostor.rint::{marchFrame, pickFrame, solid, coverageAt}`、`impostor.rchit`（法线离散度、天空可见度、透射）、`bake.rgen`（烘焙语义）、`mip.comp`（覆盖率加权 mip）、`rt.glsl::{bandFade, lodRand}`、`renderer.rs::{frame_res, atlas_mips, update_instances}`、`catalog.rs::lod_for`、`tools/megaplant_to_mtree.py`（部件合并） | **计划移植（[植被工作线](../workstreams/vegetation.md) M4，未落地）**：`vegetation_impostor.ts`（B 遍步进）、`VoxelAttributeBake`/`ImpostorBake`（烘焙）、`vegetation_classify.ts`（LOD 状态机）、`AssemblyBuilder.cpp`（部件合并） | 忠实移植步进、选帧、覆盖率每次穿越判定一次、0.12R 薄壳、光照一致性和 LOD 规则；WebGPU 适配：光追求交改为保守深度网格两遍光栅（平台试验 X1），选帧改为按植物和帧号，烘焙的可见度和 AO 改为体素 DDA，图集改为 `texture_2d_array` 页池。本地副本 `.local/ref/SmartImposter`（未入库） |
| UE 5.8/5.9 Nanite Foliage / Nanite Assemblies 文档、Unreal Fest《The Witcher 4》大规模动态植被分享（仅公开资料，不移植代码） | 部件装配、根 cluster 合并成装配粗层、体素按误差切换、法线分布、骨骼风 | **参考架构**（植被工作线）：`AssemblyDag.cpp`、`Voxelize.cpp`、风（M8） | 本地改进：部件跨装配按内容哈希共享（UE 每个装配各存一份）；体素层是否保留按 D5 的数据决定 |

---

## 5. 屏幕空间效果（XeGTAO、SSSR）与大气/云雾/透明（V6 M5）

随包许可：`engine/src/render/ao/{LICENSE-XeGTAO.txt, LICENSE-PBRT.txt}`、`engine/src/render/assets/{sssr, clouds, fog, takram}/*`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c` · `MIT` | `XeGTAO.hlsli::{XeGTAO_MainPass, XeGTAO_DepthMIPFilter, XeGTAO_PrefilterDepths16x16}` | `XeGtaoPreparation`/`Main`/`Filter`/`Temporal` → `NativeSurface` | 加权深度、视野空间法线与方向积分；提供 `Performance`/`Fast`/`Directional`/`Reference` 固定档与独立时域稳定 |
| FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `ffx_sssr_intersect.h::{SampleGGXVNDF, FFX_SSSR_HierarchicalRaymarch, FFX_SSSR_ValidateHit}`、`ClassifyTiles` | `SssrRuntime` (`sssr_*`) → corrected HDR | Base/Coat 独立历史与能量替换；M5 新增空工作闸门与 `quarter-rate` 档 |
| Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` · `MIT` & Godot `876b290332ec6f2e6d173d08162a02aa7e6ca46d` · `MIT` | Takram `atmosphere`/`clouds.frag::marchClouds`；Godot `volumetric_fog_process.glsl` | `PhysicalEnvironmentRuntime`、`CloudView`、`FogView`、`WeatherEndpoints` → `EnvironmentResolvePass` | M1 新增晴空 6 阶段分帧与 75m 滞回；M5 合并为单一 `rgba32uint` Opaque Endpoint；透明采用有界四近层 + 加权尾 WBOIT（`NativeTransparency`） |

---

## 6. 全局光照

随包许可：`engine/src/shaders/gi/gi_voxel-LICENSE.txt`（Solstice MIT，文件名沿用体素时代，现只覆盖屏幕端数学）。WebGIYA 的 `engine/src/render/assets/surfel-gi/{LICENSE.webgiya.txt, NOTICE.txt, source.json, blue-noise-rgba8.bin}` 随 Surfel GI V2 在 W5 删除。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 采用状态与边界 |
| :--- | :--- | :--- | :--- |
| [SamG-Coder/solstice](https://github.com/SamG-Coder/solstice/tree/7f12a9e7e22088c67099092ba39b46b3bca509d1) `7f12a9e7e22088c67099092ba39b46b3bca509d1` · `MIT` | `gi/{probe_common, probe_project, probe_integrate, screen_trace}.wgsl`、`math.wgsl`（PCG） | `gi_screen.ts`（probe SH9 投影 / 积分、NearestDepth 层级屏幕追踪 `gi_screen_trace`）→ `GiScreen` → FrameProgram `indirect-diffuse` → `NativeSurface`；`GiWorldAbi::gi_pcg` | **忠实移植 · 已采用**（屏幕端数学；`gi-screen` 生产 GI 支撑率 / 收敛 / 180° 转身）。`voxelize.wgsl` / `voxel_light.wgsl` 的移植（`gi_voxel_build.ts`、世界体素光照）随体素链在 P2-3（`8eb04322`）删除 |
| [AMD FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55) v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `sdk/include/FidelityFX/gpu/brixelizer/ffx_brixelizer_trace_ops.h::FfxBrixelizerTraverseRaw`：粗 AABB、砖索引、局部距离查询，返回 brick id/UVWC，而非实例和材质 | B1 查询粗区块→局部砖→有界前进，接资产 SDF 与真实叶几何；现役和 B0 为参考/本地实现 | **B1 拟择核移植，未采用**。不搬运行时建砖、DX12/Wave 假设或旧缓存；对照候选区间/跳空和预算，未知、可证明距离下界及命中身份按本地合同闭合 |
| UE5 Lumen [技术说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) · [性能指南](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine) · [5.1 发布说明](https://dev.epicgames.com/documentation/zh-cn/unreal-engine/unreal-engine-5.1-release-notes?application_version=5.1) · [SIGGRAPH 2022](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) | Mesh/Global DF 软件追踪、软件命中对象关联、Surface Cache、Irradiance Field Gather 与 Screen Probe Gather / World Space Radiance Cache | 现役世界距离场和写入侧卡片概念参考；新设计参考场的摊销与按画质选择 gather | **仅公开技术资料**。不移植 UE 源码；现役卡片无生产读取者，B0 不续建卡片链 |
| [pmndrs/gi](https://github.com/pmndrs/gi/tree/14d16556473324d6817da48d411a2dd5a2f85674) `14d16556473324d6817da48d411a2dd5a2f85674` · `MIT` | `packages/ddgi-core/src/techniques/ddgi/wgsl/{sample,schedule,trace,mark,scroll}.ts`：八面体方向、距离矩、采样权重和预算更新 | B1 World 场与低率 gather，优先方向编码/采样与可独立验证的调度；不复制上游场景/材质系统 | **B1 拟择核移植，未采用**。上游 Chebyshev 权重有非零下限；本地不得把距矩当可见性证明，已证遮挡无贡献；对照方向、积分归一、工作队列和跨代行为 |
| [pmndrs/bvh](https://github.com/pmndrs/bvh/tree/6163232053d200ab0655293e3144cec1d3eccc30) `6163232053d200ab0655293e3144cec1d3eccc30` · `MIT` | `src/trace/wgsl.ts`、`src/trace/wgsl-wide.ts` 中 BVH4/CWBVH8（来自 tinybvh 的遍历需保留 notices），closest/any-hit 与命中信息 | B1 几何精确性/总账失败时替换查询内核做验证；与本地 geometry query cut、驻留和实例表核算 | **条件候选，未采用**。不是恢复已移除的 `WorldRay`；尚未证明可避免复制或额外驻留，不上线两套查询 owner |

B1 验证侧已移植两个数学核：[许可](../../engine/src/shaders/gi/gi_watertight-LICENSE.txt) 同时记录上述 revision。`gi_watertight.ts` 只适配 `bvhMakeRaySetup`、有序边函数与 `bvhIntersectWatertight`，保留世界 `t`，非有限结果返回 unknown；没有移植 BVH 遍历或 tinybvh。`gi_probe_transport.ts` 只适配 `ddgiOctEncode` / `ddgiOctDecode`，不采用上游距矩权重或调度。二者均尚无生产消费者。`gi_asset_distance.ts` 是本地对现有量化无符号距离的跳空下界验证，不作为 AMD 核已移植的声明。

首选与试验边界见 [GI 重构设计](../design/eengine-gi-world-gather-2026-11.md#来源与复用边界)。候选核通过许可证、独立语义验证和真实生产消费才改变采用声明。卡片对照：[Bloom Engine](https://github.com/Bloom-Engine/engine/tree/730ef66e7d683946646cc7323c05a8f6f54cebc5)（`730ef66e7d683946646cc7323c05a8f6f54cebc5` · `MIT`）的 `native/shared/src/renderer/shaders/{gi,ssgi}.rs` 有实际卡片光照读取，但依赖硬件 ray query；离线对照：[Godot LightmapperRD](https://github.com/godotengine/godot/blob/f62fdbde15035c5576dad93e586201f4d41ef0cb/modules/lightmapper_rd/lm_compute.glsl)（4.5.1 `f62fdbde15035c5576dad93e586201f4d41ef0cb` · `MIT`）。均为路线对照，不是实施项。

| Tweakpane（MIT） | 示例参数调试面板 UI | `examples/shared/debug-panel.ts` | 仅用于 `examples/`，不进入 `engine/` 核心包 |
