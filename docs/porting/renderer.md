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
    - engine/src/render/gi/surfel/SurfelGiRenderer.ts
    - engine/src/render/gi/v3/GiView.ts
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

---

## 5. 屏幕空间效果（XeGTAO、SSSR）与大气/云雾/透明（V6 M5）

随包许可：`engine/src/render/ao/{LICENSE-XeGTAO.txt, LICENSE-PBRT.txt}`、`engine/src/render/assets/{sssr, clouds, fog, takram}/*`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 保留语义与 WebGPU 适配 |
| :--- | :--- | :--- | :--- |
| Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c` · `MIT` | `XeGTAO.hlsli::{XeGTAO_MainPass, XeGTAO_DepthMIPFilter, XeGTAO_PrefilterDepths16x16}` | `XeGtaoPreparation`/`Main`/`Filter`/`Temporal` → `NativeSurface` | 加权深度、视野空间法线与方向积分；提供 `Performance`/`Fast`/`Directional`/`Reference` 固定档与独立时域稳定 |
| FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · `MIT` | `ffx_sssr_intersect.h::{SampleGGXVNDF, FFX_SSSR_HierarchicalRaymarch, FFX_SSSR_ValidateHit}`、`ClassifyTiles` | `SssrRuntime` (`sssr_*`) → corrected HDR | Base/Coat 独立历史与能量替换；M5 新增空工作闸门与 `quarter-rate` 档 |
| Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` · `MIT` & Godot `876b290332ec6f2e6d173d08162a02aa7e6ca46d` · `MIT` | Takram `atmosphere`/`clouds.frag::marchClouds`；Godot `volumetric_fog_process.glsl` | `PhysicalEnvironmentRuntime`、`CloudView`、`FogView`、`WeatherEndpoints` → `EnvironmentResolvePass` | M1 新增晴空 6 阶段分帧与 75m 滞回；M5 合并为单一 `rgba32uint` Opaque Endpoint；透明采用有界四近层 + 加权尾 WBOIT（`NativeTransparency`） |

---

## 6. 全局光照（生产 Surfel V2 与隔离 GI V3）

随包许可：`engine/src/render/assets/surfel-gi/{LICENSE.webgiya.txt, NOTICE.txt, source.json}`、`engine/src/shaders/gi_voxel-LICENSE.txt`。

| 上游来源 / Revision / License | 源参考文件与函数 | 本地 Owner → 产品 → 消费者 | 采用状态与边界 |
| :--- | :--- | :--- | :--- |
| WebGIYA / Surfel GI 参考（见 `engine/src/render/assets/surfel-gi/source.json`）· `MIT` | Surfel 级联网格、MSME/Guiding 积分与 Resolve | **生产现役**：`SurfelGiRenderer` + `WorldRayScene` → `NativeSurface` | 当前生产默认漫反射 GI，待 GI V3 重构达标后原子替换 |
| RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a` · `MIT` | `intersector_common.hlsl` 三角形求交 | `world_ray_intersection.ts::triangle_hit` | 复用于 `WorldRayScene` 与 GI V3 精确求交 |
| [SamG-Coder/solstice](https://github.com/SamG-Coder/solstice/tree/7f12a9e7e22088c67099092ba39b46b3bca509d1) `7f12a9e7e22088c67099092ba39b46b3bca509d1` · `MIT` | `gi/{voxelize, voxel_light, probe_common, screen_trace, probe_project, probe_integrate}.wgsl` | **隔离实验（未切生产）**：`GiVoxelStore`、`GiRadianceSolver`、`GiView` (`gi_screen.ts`) | 仅隔离验证通过，M6 冻结；`GiVoxelStore` 拟在后续架构重建中替换，SH/Screen-Trace/Radiance 数学核计划保留 |
| [mmp/pbrt-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a) `b4ce9687e6c695f5582997c61b0c66cf064bdb4a` · `Apache-2.0` | `media.h::DDAMajorantIterator`、`ray.h::OffsetRayOrigin` | `gi_hybrid_query.ts`、`GiQueryAbi::gi_query_offset` | 数学参考（独立 WGSL 表达） |
| Tweakpane（MIT） | 示例参数调试面板 UI | `examples/shared/debug-panel.ts` | 仅用于 `examples/`，不进入 `engine/` 核心包 |
