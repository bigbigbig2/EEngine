---
id: design/eengine-endgame-architecture-v2
state: history
verifies:
  files:
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/architecture/native-shading.md
    - docs/performance/README.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_world_environment.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_scene_query.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/RenderTargets.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/RendererConfig.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/devtools/CaptureTaps.ts
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/tests/contract/tsr-v2-multiscale-oracle.test.mjs
    - tools/gpu-oracle/registry.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/t1-judge-floor.py
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/UberStandardMaterialBindings.ts
    - engine/src/gpu/NativePacketPipelines.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/ResourceAccounting.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/shaders/gpu_bc_encoder/directxtex_bc7.ts
    - engine/src/shaders/gpu_bc_encoder/betsy_bc4_bc5.ts
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/assets/codec/GeometryZstd.ts
    - engine/src/gpu/GpuVsmProjectionAbi.ts
    - engine/src/gpu/GpuLocalVsmAbi.ts
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/src/render/vsm/VsmResources.ts
    - engine/src/render/vsm/VsmCapabilities.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/render/vsm/LocalVsmDirector.ts
    - engine/src/render/ShadowMeshletBounds.ts
    - engine/src/render/lighting/SunShadowPass.ts
    - engine/src/render/lighting/SharedShadowVolumePass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/shaders/lighting/shared_shadow_volume.ts
    - engine/src/shaders/vsm/vsm_cull_aux.ts
    - engine/src/shaders/vsm/vsm_foliage_wpo.ts
    - engine/src/shaders/vsm/vsm_sampling.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
    - engine/src/shaders/vsm/vsm_geometry.ts
    - engine/src/shaders/vsm/vsm_receiver_demand.ts
    - engine/src/shaders/shadow_meshlet_bounds.ts
    - engine/src/render/foliage/GroundCoverPass.ts
    - engine/src/shaders/foliage/ground_cover.ts
    - engine/tools/asset-core/src/geometry/MeshSdfMask.cpp
    - engine/src/shaders/restir_di.ts
    - tools/diagnostics/detectors/furnace.mjs
    - tools/diagnostics/detectors/occlusion-reflection.mjs
    - tools/diagnostics/detectors/surface-closure-pso.mjs
    - tools/diagnostics/oracles/t1-cycles/index.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/dynamic-t1.mjs
    - tools/tests/diagnostics-usgrf-ruler-v2.test.mjs
    - tools/audit/shader-isa-audit.mjs
  symbols:
    - engine/src/render/gi/GiSceneLease.ts#GiSceneGeneration
    - engine/src/render/gi/GiDynamicClassifier.ts#giPackDirtyBoxes
    - engine/src/render/gi/GlobalIlluminationSettings.ts#giEffectiveSssrSettings
    - engine/src/shaders/gi/gi_world_environment.ts#gi_environment
    - engine/src/shaders/gi/gi_screen_probe.ts#GI_SCREEN_PROBE_TILE
    - engine/src/shaders/gi/gi_scene_query.ts#GI_SCENE_QUERY_WORKGROUP
    - engine/src/shaders/clouds.ts#CLOUD_IBL_WGSL
    - engine/src/render/environment/CloudResources.ts#BSM_EXTENTS
    - engine/src/render/environment/PhysicalSkyIblResources.ts#PhysicalSkyIblResources
    - engine/src/render/environment/FogView.ts#FogView
    - engine/src/shaders/ao/inline_vbao.ts#vbaoHalfResComputeWgsl
    - engine/src/render/reflections/HybridReflectionsRuntime.ts#HybridReflectionsRuntime
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/gpu/FinalPixelAbi.ts#temporal_reproject_pixel
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_ACCUMULATE_WGSL
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts#compute_instability
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts#thin_feature_confidence
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - tools/diagnostics/oracles/t1-cycles/index.mjs#combineT1SeedEnsemble
    - tools/diagnostics/detectors/furnace.mjs#detectClosedCavityFurnace
    - tools/diagnostics/detectors/occlusion-reflection.mjs#detectThinBlockerOcclusion
    - tools/diagnostics/detectors/occlusion-reflection.mjs#detectDirectionalSpecularOcclusion
    - tools/diagnostics/detectors/occlusion-reflection.mjs#detectDualLobeClearcoatSeparation
    - tools/diagnostics/detectors/occlusion-reflection.mjs#evaluateCurvedVirtualMotion
    - tools/diagnostics/detectors/surface-closure-pso.mjs#detectCoplanarWinnerCorruption
    - tools/diagnostics/detectors/surface-closure-pso.mjs#detectVtMipSeamAndIndexSpill
    - tools/diagnostics/detectors/surface-closure-pso.mjs#verifyProvokingMeshlet8Bit
    - tools/diagnostics/detectors/surface-closure-pso.mjs#auditSparseTileClosurePool
    - tools/diagnostics/detectors/surface-closure-pso.mjs#auditPsoColdCompileAndStreamingTail
    - engine/src/gpu/GpuNativeMaterialPublication.ts#NATIVE_MRT_MAX_CLASSES
    - engine/src/gpu/UberStandardMaterialBindings.ts#createUberStandardMaterialBindings
    - engine/src/shaders/vsm/vsm_foliage_wpo.ts#resolveVsmCasterComplexityPageBudget
    - engine/src/shaders/shadow_meshlet_bounds.ts#SHADOW_MESHLET_BOUNDS_WGSL
    - engine/src/gpu/FinalPixelAbi.ts#NATIVE_TEMPORAL_GROUND_COVER_SENTINEL
    - engine/src/gpu/GpuVsmProjectionAbi.ts#VSM_BORDER
    - engine/src/render/vsm/VsmResources.ts#VsmResources
    - engine/src/render/vsm/VsmSettings.ts#VSM_DEFAULT_SETTINGS
    - engine/src/render/vsm/LocalVsmDirector.ts#LocalVsmDirector
    - engine/src/render/lighting/SunShadowPass.ts#SunShadowPass
    - engine/src/render/lighting/SharedShadowVolumePass.ts#SharedShadowVolumePass
    - engine/src/shaders/lighting/sun_shadow_v2.ts#sunShadowClassifyAndPreMarchWgsl
    - engine/src/shaders/lighting/megalights_v2.ts#megaLightsV2DetDirectWgsl
    - engine/src/shaders/lighting/megalights_v2.ts#megaLightsV2StochRayGenWgsl
    - engine/src/shaders/lighting/megalights_v2.ts#megaLightsV2ShadeLitStochWgsl
    - engine/src/shaders/vsm/vsm_sampling.ts#vsm_sample_jimenez_fourteen
    - engine/src/shaders/vsm/vsm_geometry.ts#prepare_source
    - engine/src/shaders/vsm/vsm_local_sampling.ts#vsm_sample_local_shadow_mode
    - engine/src/gpu/GeometryPageStreamingRuntime.ts#GeometryPageStreamingRuntimeV1
    - engine/src/gpu/VirtualTextureAbi.ts#virtualTextureSettings
    - engine/src/gpu/VirtualTextureResidency.ts#VirtualTextureResidency
    - engine/src/gpu/ImageTextureTranscoder.ts#ImageTextureTranscoder
    - engine/src/shaders/gpu_bc_encoder/directxtex_bc7.ts#DIRECTXTEX_BC7_WGSL
    - engine/src/shaders/gpu_bc_encoder/directxtex_bc7.ts#EncodeBlockCS
    - engine/src/shaders/gpu_bc_encoder/betsy_bc4_bc5.ts#BETSY_BC5_WGSL
    - engine/src/assets/ImageTextureProduct.ts#validateImageTextureDirectory
    - engine/src/assets/codec/ImageTextureCook.ts#cookImageTexture
    - engine/src/assets/codec/GeometryZstd.ts#decodeGeometryZstd
    - tools/diagnostics/parity.mjs#parseParityArgs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
    - engine/src/shaders/gi/gi_cwbvh8.ts#giCwbvh8TraceWgsl
    - engine/src/shaders/view_geometry_route.ts#finalize_hw_cull_bins
---

# EEngine 终局架构 V2 · 七个跨系统合同与重构设计

**本轮全引擎重构从本文开始。** C1–C7 定义跨系统合同和选型边界。[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)维护当前状态、A–J 执行顺序、施工卡与退出条件。候选算法、性能收益、跨设备资格、Cycles 一致性和目视结论均须以实际证据判定。

接手先查[计划 V2 §1 当前状态](eengine-endgame-refactoring-plan-v2.md#1-当前状态与执行顺序)。[C7 的测量闭环](#91-第一项可实施设计测量闭环)由 A 建立，R0 与 `Ruler-v2` 负责校准独立参考、多子线性集成、观看条件、完备 Roofline 下限和计时。每个生产模块按相同输入分别证明画质和硬件成本。

## 1. 决策与目标

优先修复三类会污染后续选型的错误。第一类使测量看错信号，例如动态速度解码、反射计时归属、未建模 GPU Scope 豁免及 `1024 spp` 单种子参考蒙特卡洛噪点封顶。第二类改变可见集合，例如局部光列表错址、哈希删除断链、几何切片截断、软件光线遍历 `WG=1` 导致 `96.9%` SIMD 空转。第三类改变积分结果，例如动态云体/闪电与 GI 环境脱节、`octFiltered` `63.97` `f16` 硬截顶、采样域截尾、缺失方向重归一化、主次命中天气材质不一致与 `ContactAO` 二次乘算。修复后在统一架构上验证表示和执行策略。

| 决策层 | V2 定型架构 | 改变选择的证据 |
|---|---|---|
| 产品语义 | 单一可见身份、材质语义、物理单位、事件版本、资源寿命与证据链。每个效果持有自己的统计状态 | 新需求改变支持域、外部 ABI 或 Native Shading 不变量时重审 |
| 几何与软件光追 | 保留混合光栅。屏幕 Hi-Z、近场 **`Merged-CWBVH-8`**（`WG=64` + `uint2` 位栈 + `4 KiB` LDS 短栈，受寄存器约束达 `10/32–16/32` Warps 满额活跃 lane 驻留并保住 `64 KiB` L1 划分）与**三级稀疏 World SDF（扩至 `±161 m`）**按射线足迹协作；显式否决 `WG=64 + 24 KiB` 未压缩二叉栈负优化 | 同域 T0 覆盖率、Turing `0 B` 寄存器溢出与六类射线整链 ABBA 盈亏 |
| 着色、稀疏闭包与天气表面 | **`Hybrid 2B-Uber` 零 `switch` 纯 VT 硬件着色（解除 `!usesVt` 与 `24` 类溢出）+ `MicroVisAttrInterpolate`（`<= 36 VGPR` 解耦微三角插值）+ `8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B`）OpenPBR 稀疏材质闭包池（退役 `31.64 MiB` 全屏 `RT3` 与 `40 B` 非标 `Scope 365`）**；主次命中共享 **`512×512` `World Weather Clipmap`** 且天气湿润/积雪零 `RT3` 膨胀 | 含共面守卫、双 Mip VT 接缝、`8-bit` `meshopt` 首顶点 primitive 恢复、OpenPBR 多瓣闭合与四腿 ABBA 净胜 |
| 统一天空-云雾-GI 光传输（`USGRF`） | **六大支柱 `USGRF`（`Unified Sky-Cloud-GI Radiative Fabric`）**：① `3-Cascade 16 m` 云 BSM + `64×64×16` 云双散射光照体 + `0.06 ms` 零帧天空-云-闪电辐射场；② `octFiltered` 方向性天光-反弹解耦（去 `63.97` 截顶，`0 B` 增量降粗糙光泽误差 `4.5×`）；③ `Merged-CWBVH-8`；④ `SHaRC 2.0` 活跃压实双窗世界缓存 + `SH-L2` 屏幕探针回灌；⑤ Froxel `(LocalGI, V_sky)` 耦合与 `LightShaftsPass` 退役；⑥ **`HybridReflectionsRuntime`（`64-Bin` 方向分桶 + 遍历/`4C` 着色解耦 + 双瓣清漆分治 + 近轴曲率-速度放大率虚像雅可比 `R9`）+ 超薄半分辨率独立 `32-bit` 可见性位图（`VBAO`）条件区间比多跳 `AO_mb` 与 `Bitmask-GGX` 方向镜面遮蔽 + Pass 2B 零重算复用上采样**（退役 `ContactAoPass` 与死代码 `XeGtao*`，AO 关闭态严格 `0 Pass / 0 B`） | 逐瓣无偏闭合、冬季阴云/破云光柱/云内闪电 0 帧响应、薄件透光与掠射镜面遮蔽、凸球面动体反射及双卡硬件 Roofline 净胜 |
| 阴影（`V2-H2-Ultra`：`VSM 2.0` 单池 + `25cm` 深度预步进/椭圆 `SIGMA` + Heitz `VNDF` 分瓣多光 + 共享体素阴影体） | **`VSM 2.0` 无边距 `64×64` 单池（默认 `4096² = 64 MiB` 保足额 Local VSM 槽，退役双倍静态 Atlas；`GpuVramGovernor` 应急高压可降 `2048×4096 = 32 MiB`；`HPB` + `SMRT` 包络膨胀 `8×4 ReceiverMask` + `receiver_min_rz` 拆槽 + `8×8 Min/Max PageHZB` + `DeferredInvalidationBudget <= 48` 页/帧）**；太阳采用 **`0–25 cm` `groundCoverDepth ?? sceneDepth` 屏幕深度预步进（覆盖 `21.5 万` 无实例草海并跨过简化 BVH 凹槽，安全退役 `BendSSS`）→ `0.25–45 m` `Merged-CWBVH-8`（含稀疏索引 `N=3` `64` 子三角 `SW-OMM` 与通用网格双界面菲涅尔/Beer 有色透射）与动态 WPO `VSM SMRT` 并集 + 远场 `SMRT` → 后验伯努利方差门控椭圆 `SIGMA-Pyramid` + `1080p` 接触直通**（叠乘 `16 m` 云 BSM）；局部光分离无阴影分簇直算、静态点/聚光缓存 Local VSM，以及**单/双面 `RectAreaLight` + 动灯 + `>64` 溢出灯的 `8×8` 瓦片加权 CDF + `4×1` 子掩码 + `ray_end_bias = 0.08 m` Heitz `GGX VNDF` 分瓣比值估计器（退役 `32 B/px` ReSTIR Mode B 水库，保留解调漫/镜时空降噪）** + **`64×36×32` 共享体素雾/前向透明阴影体** | 薄件/草海/WPO 风影零伪影、`0.53°..5°` 太阳（含 `N=2` 切帧）与柱后高光遮挡面光对齐 Cycles `T1`、`SMRT` 零斜射切影、松针 `SW-OMM >= 80%` 跳过率、密林 VSM `<= 1.8 ms`、`16–128` 混合灯 `<= 1.2 ms` 与双档实测显存/Roofline 净胜 |
| 时域、冷起 PSO 与流送工作集 | **3-Pass 有状态 `Native TSR v2`**（`0.67× → 1.0×` 单历史直出 + 独立 `r8unorm` 收敛历史 + 膝点线性无偏域）；**单模块 WGSL `override` 特化 + 通用 2-PSO `1/8 VT 反馈` + `0` 主循环同步管线编译**（冷编译窗 `47.6–110.1 s → 2.9–4.0 s`）；**RDO 双门禁自适应 `TV-MicroNTC + u16 Guided-BC7` 单核直出虚拟纹理超压缩流送**（包体缩 `3×–8×`，1650 Ti 24 页转码 `3.04 → 0.21 ms`，暂存池 `72 → <= 2 MiB`，稳态 `0.00 ms / 0 VGPR`）；**VSM 簇页三角发生量预算** + **静默基线边际流送与单帧重事件互斥** + `GpuVramGovernor` 唯一物理准入，关闭态最后 fence `0 Pass / 0 B` | 完整分配时间线、冷起 PSO 编译收据、VT RDO 双门禁 `FLIP <= 0.045` / 跨 Super-Tile 裙边一致性与 `0 B` spill 审计、流送/VSM `P2` 长尾（`P99/P50 <= 1.85`）、`G-SR0/G-SR1` 与 `ColorVideoVDP` 连续 60 FPS 视频真值 |

硬目标沿用[产品合同](../PRODUCT.md)和[统一账本 P1–P5](../performance/README.md)。静态及 60 FPS 动态序列以独立 Cycles 对照，**0 帧同帧响应动态天空、体积云、闪电、局部光与遮挡阶跃**，覆盖 11+ 光传输子项、五类材质与 14 项现象。60 FPS 描述视频采样时钟，性能用硬件 Roofline（$\eta = T_{\text{floor}} / T_{\text{measured}}$，无固定 `16.67 ms` 上限）与全生命周期证据判定。标准浏览器 WebGPU 当前无跨平台硬件 `ray_query` 标准接口，且基准下限卡 **GTX 1650 Ti Mobile**（Turing `TU117`，`16 SMs`、`1.0 MiB L2`、`4 GiB`、`192 GB/s`、`3.072 FP32 / 6.144 FP16 TFLOPS`、`96 GTex/s`，**无 RT Core、无 Tensor Core**）与主流甜点卡 **RTX 2060 SUPER**（Turing `TU106`，`34 SMs`、`4.0 MiB L2`、`8 GiB`、`448 GB/s`、`7.181 FP32 / 14.362 FP16 TFLOPS`、`224 GTex/s`）均必须在纯 Compute/Raster 路径上跑出物理极限吞吐与等同离线光追的画面。现有工具和证据缺口见[验证入口](../VALIDATION.md)。

**证据口径。** 本文的“事实”来自可定位的生产分支，“推导”附触发条件、微架构占用率公式或蒙特卡洛积分验证，“候选”需要实验，“待验证”涵盖缺失的真机、反例、参考精度或用户确认。文中数值预算算例基于 Turing 硬件规格与实测 Scope 基线校准，用于严格淘汰自相矛盾或负优化的方案。

### 1.1 基线与来源分歧

读码与重构基线已同步至 **Card C 闭合基线**（在 `c7b279e9` 的 `A1–A3`、`R0a/R0b`、`B`、`TSR-a0/a1` 与 `06d0431a / d4eb6328` 的 `USGRF` / `Ruler-v2` 基础上，通过 `e954180a / e1ad68f0` 及 C 卡收口闭合 `SHaRC 2.0` 压实底座、三级 `±161 m` SDF、4C 命中材质与 `T2` 二次到访确定性复位）。复现须记录工作树内容指纹及实际生成的 WGSL。下文 `render/`、`gpu/`、`shaders/` 等简写相对 `engine/src/`，行号用于定位快照，符号及调用点优先。

| 研究输入 | 采用 | V2 修订与 `USGRF` 定型结论 |
|---|---|---|
| [终局总审](../research/2026-12-12-endgame-architecture-review.md) | 分层查询、足迹自适应反射历史上限 $N_{\max}$、虚像运动 `R9`、资源反压 | 生产查询 `gi_scene_query.ts:13` 实为 `WORKGROUP = 1`（`3.125%` SIMD），未压缩 `WG=64 + 24 KiB` 二叉栈倒退 `2×`，定型 `Merged-CWBVH-8` + 近轴放大率雅可比 $M(\kappa)$；核对源码证实 `winner_interpolation.ts:16-58` 已是精确齐次透视重心微分（非仿射近似），HW/SW 接缝 VT 跳变真因实为 `native_packet_visibility.ts:1205` 单 Mip `floor(lambda)` 漏报 `level + 1` 三线性伙伴页 |
| [Carbon](../research/carbon.md) | `64-Bin` 射线桶排序、`0.002` 真镜面解码、OpenPBR 闭合、单模块 `override` 特化、`MB-1` 未腐蚀接触带 | 吸纳 `109 VGPR` 反射拆核与 Dawn `#592718538` `override` 特化；纠正其“1D 随机散射与全屏 Compute 替代 2B”误判（`native_execution_bins.ts:161-177, 325` 已保 `8×8` 连续瓦片，而无 Mesh Shader `TU117` 上全屏纯 Compute `4.28 ms` 劣于解除 `!usesVt` 后的 `Hybrid 2B-Uber 2.18 ms`），定型 `2B-Uber + MicroVisAttr + 8×8 双位图变长闭包池` |
| [GPT6A](../research/gpt6a.md) 与 [交叉审查](../research/gpt6av2.md) | 哈希墓碑删除、`UNKNOWN` 状态、权重截断消除、关闭态与流送 | 撤回 68 bit 装入 8 B 的布局；定型 $r_b' \ge 0.22$ 清漆独占射线+解耦底瓣与双锐层稀疏瓦片副槽分治；纠出 `vsm_foliage_wpo.ts:34` `<= 4096` 实例整段旁路与 `GeometryPageStreamingRuntime.ts:50` `18.33 ms` 60 Hz 固定常数两处 M8 实码根因 |
| [诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md) | 速度、T2、完整性、参考校准和局部误差 | **闭合 `Ruler-v2` 九大标尺漏洞**：除多子集成、`flipMedian`、`--require-judge`、封闭腔体白炉、`contactRim` 环带与 `occlusion-reflection.mjs` 外，修复 `roofline-model.mjs:490` `1/8 VT 反馈` `116×` 下限虚高与表面 4 Pass `400%` 像素重复计入，并新增 `surface-closure-pso.mjs` 五大自动化检测器 |
| [超分专题](../research/2026-12-12-temporal-upscaling.md) | 3-Pass 有状态 Native TSR v2、仓内/MIT 机制优先移植与四级时域真值 | `TSR-a0/a1` 底座已合入 `c7b279e9`；保留单历史 `rgba16float` 直出 + 独立 `r8unorm` 收敛历史，否决动态分辨率、雾后 `RT0` 解调及无 Tensor Core 的重型 UNet/MLP |
| [天气专题](../research/2026-12-12-weather-and-environment.md) | 固定密度场的光传输对照、环境共源、天气空间场 | **升级为 `USGRF` 统一辐射场**：根治 `gi_world_environment` 零云零闪电脱节、`PhysicalSkyIblResources` 6–12 帧闪电鬼影、`109.4 m/texel` 粗云影、`LightShaftsPass` 重复散射与室内体积雾 `+28,560%` 泛白漏光 |

## 2. 一帧的数据流与所有权

```mermaid
flowchart TD
    admission["设备能力与工作集准入"] --> publish["资产页、实例、材质、灯光和天气版本发布"]
    publish --> usgrf["USGRF 辐射源：3级 16m 云 BSM + 64x64x16 云双散射光照体 + 0帧天空云闪电辐射场 + 512x512 天气空间场"]
    publish --> domain["世界查询域与联合脏盒变化集"]
    domain --> visibility["VG 选择、HZB 恢复、混合光栅"]
    domain --> world["Merged-CWBVH-8 索引、三级 ±161m World SDF 与 SHaRC 2.0 缓存失效"]
    visibility --> surface["唯一 winner、表面产品与 512x512 世界天气本征调制"]
    usgrf --> surface
    surface --> shadow["VSM 2.0（64x64 单池 + SMRT膨胀 8x4 ReceiverMask + PageHZB + 16m 云 BSM）与 64x36x32 共享体素/透明阴影体"]
    surface --> rays["屏幕探针、25cm 深度预步进太阳/Heitz VNDF 分瓣多光射线与 64-Bin 排序分级反射射线生成"]
    previous["上一提交的雾前表面辐亮度与 SH-L2 屏幕回灌"] --> world
    previous --> rays
    world --> hit["Hi-Z -> Merged-CWBVH-8（含稀疏 N=3 SW-OMM 与通用玻璃菲涅尔/Beer 有色透射）-> 三级 SDF 分层查询"]
    usgrf --> hit
    rays --> hit
    shadow --> hit
    hit --> indirect["SHaRC 2.0 双窗缓存、octFiltered 天光-反弹解耦与 HybridReflections"]
    usgrf --> indirect
    shadow --> direct["直接光（太阳后验方差椭圆 SIGMA-Pyramid + 静态 Local VSM + Heitz VNDF 分瓣比值多光）"]
    surface --> direct
    direct --> hdr["线性雾前表面 HDR（超薄半分辨率 32-bit VBAO + Pass 2B 复用双边权重 + Bitmask-GGX 镜面遮蔽）"]
    indirect --> hdr
    hdr --> capture["下一次提交可见的雾前表面历史"]
    usgrf --> media["CloudView 3-tap 积分 + FogView (LocalGI, V_sky) Froxel 耦合（退役 LightShaftsPass）"]
    indirect --> media
    hdr --> media
    media --> tsr["Native TAA (1.0x) 或 3-Pass Native TSR v2 (0.67x->1.0x)"]
    tsr --> present["独立透明、后处理与显示变换"]
```

图表示逻辑依赖。提交沿 `GPUCommandContext` 的主帧路径。FrameGraph 编排依赖、读写版本、裁剪、寿命与编码；世界更新每个提交序列至多一次，视图局部产品按 View 生成。**`USGRF` 辐射源在主帧光照前单次更新完成并同帧发布给主表面、`SHaRC 2.0` 世界缓存、屏幕探针、`HybridReflectionsRuntime`、`CloudView` 与 `FogView` Froxel**，消除跨子系统环境源分裂与多帧渐进滞后。GPU 分类、扫描、压实和 indirect 派发在同一逻辑队列内完成。跨 workgroup 的生产消费用有序 dispatch，不能靠组内 barrier 或自旋建立全局完成语义。

| 产品与频率 | 写入方 | 直接使用方与寿命 |
|---|---|---|
| 几何、材质、页表、实例代际，随发布变化 | Cooker、`ScenePublication`、`GpuModelResidency`、`GpuNativeMaterialScene` | View、Shadow、`Merged-CWBVH-8` 查询租约、VT 和历史身份。替换后保留到最后 reader fence |
| `USGRF` 天气与天空云辐射场，每 World/serial 同帧发布 | `CloudResources`（3 级 BSM + `64×64×16` 云光照体 + 0 帧 `64² Oct / SH-L2 / 128² GGX`）、`WorldWeatherClipmap`（`512²`） | `NativeSurface`、`GiHitMaterial`、`SHaRC 2.0`、`GiScreenProbes`、`HybridReflectionsRuntime`、`CloudView`、`FogView`、`OpaqueDeferredLighting`。0 帧版本对齐，天气/云关闭时退化为纯大气解析路径且专属体纹理 `0 B` |
| 世界变化集、查询域与三级距离场，每 World/serial | `GpuScene`、`GiSceneLease`、`GiWorldSdf`（`L0/L1/L2 ±161 m`） | `Merged-CWBVH-8` TLAS、三级 SDF、VSM、`SHaRC 2.0` 双窗重置、`FogView` 室内遮蔽与历史拒绝 |
| 唯一 Winner、基础 `16 B` Split-MRT（`RT0..RT2`）、`8×8` 双位图变长 OpenPBR 闭包池与内联 `32-bit VBAO` 遮蔽，每 View/内部像素 | `ViewGeometryExecution`（`2B-Uber`）、`NativeSurface`（`MicroVisAttr + TileClosureShade`）、`OpaqueDeferredLighting` Phase 2 `16×16` LDS | 直接光、GI 条件区间比 `W_micro`、`Bitmask-GGX` 镜面遮蔽、`HybridReflections`、时域、VT、拾取。全屏 `RT3`、`Scope 365`、`ContactAoPass` 与 `XeGtao*` 退役后 `0 Pass / 0 B` |
| `V2-H2-Ultra` 阴影底座、分瓣直接光解调历史与共享体素阴影网格（`64×64` 单池、`SMRT` 膨胀 `8×4 ReceiverMask`、椭圆 `SIGMA-Pyramid`、Heitz `VNDF` 分瓣解调缓冲、`64×36×32` Froxel/OIT 阴影体），每 View/帧 | `VsmAtlasRasterPass`、`ShadowMeshletBounds`、`LocalVsmPass`、`SunShadow`（`25cm` 深度预步进+动态 WPO `SMRT`+`CWBVH/SW-OMM`+椭圆 `SIGMA`）、`OpaqueDeferredLightingPass` | 太阳/局部/矩形面光直接光、`GroundCoverShade`、`SHaRC 2.0`、`HybridReflections` 二次命中、`FogView` Froxel（`shafts`）与 `NativeTransparency`（`glass`）。退役双倍静态 Atlas、`BendSSS` 与 `32 B/px` ReSTIR Mode B 水库；关闭态最后 fence 后 `0 Pass / 0 B` |
| 查询请求、区间结果、解耦间接光（`octFiltered.rgb` 局部反弹 + `.a` $V_{\text{sky}}$），每活跃工作项 | 请求归效果，查询归几何，命中求值归材质，方向解耦归 `GiScreenProbes` | 阴影（太阳近场半影 + 面积/动灯 MegaLights + 屏外 GI 太阳补查）、间接漫射、粗糙/镜面反射（含虚像运动 `R9`）、透明、介质。最后消费者后复用 scratch |
| 雾前 HDR、逐瓣统计、光学段 `(T,S)` 与显示历史 | 光照合成、各效果、`FogView`/`EnvironmentResolve`、`NativeTaaRuntime` | `PrevLitHistory`、透明、3-Pass `TSR v2`、Present、显式 Capture。读旧写新，成功提交才推进历史 |

**事务规则。** CPU 为本次发布准备候选版本并预留同时存活的空间。编码前核对 device epoch、World/View、资源世代、写域和能力键。提交中止恢复旧版本、ping 索引和本次消费的脏集合；提交成功后登记读写 fence。设备丢失使本代 handle、异步 PSO、map、IO 回调和计时证据失效。异步结果携带发起时的版本和租约，迟到结果只退休自己的资源。跨帧需保留信息的效果按事件决定拒绝范围（如 `SHaRC 2.0` 快慢双窗方差重置），禁止用清空整个世界为有效黑块掩盖局部更新。详见[Native Shading](../architecture/native-shading.md)与[运行时领域](../domains/frame-runtime.md)。

## 3. C1 · 可见性、几何身份与查询覆盖

### 3.1 唯一 Winner、`Hybrid 2B-Uber` 零分支主表面与 `MicroVisAttr` 微三角解耦前端

**现役源码四大实证病灶与两处旧报告误判澄清（`06d0431a` 逐行核查 + AST 内联实测）。**
1. **未清理的 `!usesVt` 过渡桥接（`GpuNativeMaterialScene.ts:1151-1156`）与 `24` 类硬断崖（`GpuNativeMaterialPublication.ts:123, 432-455`）导致大三角回退 Compute**：`:1151` 注释明确写着为等待 `W4A MaterialDepth` 临时禁止所有 VT 材质合并进 `Uber-PBR`（`const eligible = baseEligible && !usesVt`）。当 `W4A` 在实机证伪回滚（Bistro `+6.54 ms`、Sponza `+0.94 ms`，见[主链账本](../performance/main-chain.md)）后，`!usesVt` 却遗留在生产分支。复核 `UberStandardMaterialBindings.ts:713, 935-951` 可证：非 VT 常驻纹理才因尺寸各异分拆成 `5–8` 个 `texture_2d_array` bank 并生成 `switch(bank)`；**而所有虚拟纹理早已共享全局唯一 `vt_page_table`（`1024×1024 rgba16uint`）与 `2–3` 张同构 `144×144` 物理图集（`bc7` 颜色/ORM、`bc5` 法线、可选 `bc4`），纯 VT 角色 `atlasPairs.length === 1`（`:713`）天然生成 `0` 条 `switch` 分支！** 现役 `!usesVt` 迫使 50 材质 Bistro（或 160 材质大场景）每个 VT 材质各占 1 个 `mrtClass`，撞上 `NATIVE_MRT_MAX_CLASSES = 24`（`:123`）后，第 `24..N-1` 号材质（Bistro 约 `42%` 大三角面积、160 材质场景高达 **`76%` 大三角面积**）被置为 `mrtClass = 0xffff`（`NATIVE_MRT_CLASS_NONE`），连 `500 px` 巨型建筑墙面也被迫跌回 `VisBuffer -> NativeExecutionBins -> NativeSurface` 软件拉取 3 顶点重算重心导数，这正是 `NativeSurface` 在实景飙至 `4.51–6.42+ ms` 的第一元凶。
2. **两处先前研究误判的源码纠偏**：
   - `native_execution_bins.ts:161-177, 325-346` **早已对单一材质 `8×8` 瓦片保持连续 `64-px` 块排列与 `0x80000000 | u_prim | u_bin` `tile_broadcast` 广播头**（并非 1D 随机打散）；但在无硬件 Mesh Shader 的 Turing `TU117` 上，全屏纯 Compute（即便保留 2D 瓦片局部性，实算仍需 **`4.28 ms`**）依然显著慢于解除 `!usesVt` 后的 **`Hybrid 2B-Uber`（`2.18 ms`）**，因为 `86%` 大三角像素在 `2B-Uber` 下免费白拿硬件光栅器固定功能重心插值、`ddx/ddy` 与 ROP 合并写，免除了软件拉取 V5 压缩簇顶点与 `1.24×` 混合瓦片半空波派发开销。
   - `shaders/winner_interpolation.ts:16-58` **早已完整实现齐次裁剪空间精确透视重心差分**（DAIS Appendix A：$\mathbf{u}=\mathbf{A}/B,\;\partial\mathbf{u}=(\partial\mathbf{A}\cdot B-\mathbf{A}\cdot\partial B)/B^2$，并非屏幕仿射近似）。HW 与 SW 交界处贴图清晰度突变的真凶在 `native_packet_visibility.ts:1205-1207`：**`1/8 HW VT Feedback` 仅上报单层整数 `u32(floor(lambda))`**，漏报了 SW `virtual_texture.ts:762` 在 `two_levels = true` 三线性过滤时采样的 `level + 1` 伙伴页！
3. **三处主可见性几何完整性漏洞**：
   - **等深共面落败三角覆盖（`NativePacketPipelines.ts:119`、`native_packet_visibility.ts:912-985`）**：`Scheme 2B HW MRT` 设 `depthCompare: "equal"`、`depthReadOnly: true`，却未核对 `visibility` 缓冲中的唯一 winner 身份；当不同实例/簇（或等深 SW 微三角）发生共面重叠时，落败三角会覆写 `RT0–RT2` 材质，导致 `visibility/instance_id` 与 G-Buffer 材质归属撕裂。
   - **`hwIndices` 容量溢出静默丢面（`view_geometry_route.ts:461-489`）**：当 `total_mrt_raw > idx_tri_cap`（`2,621,440` 三角 = `30 MiB`）时，`:466` 按 `floor(raw_t * scale)` 比例截断直接丢弃超出三角（画面破洞），且未按实际存活三角或回退队列兜底。
   - **索引 MRT `local_primitive = 0u` 占位丢失（`native_packet_visibility.ts:416`、`view_geometry_route.ts:830`）**：现役 `hw_indices` 打包 `(hw_idx << 7u) | local_v`（高 5 位闲置），索引绘制在标准无扩展 WebGPU 下无法读取 `@builtin(primitive_index)`，只能填 `0u` 占位。

**Turing `TU117`（GTX 1650 Ti）与 `TU106`（RTX 2060S）主表面四架构定量推算比选（含 `-1.58` MIP 偏置与实测 AST 内联校准）：**

| 主表面着色架构 | `1080p` 50 材质 Bistro（晴 / 暴雨）1650 Ti | `1080p` 160 材质大场景 1650 Ti | `0.67×`（`1286×724`）生产档 Bistro 暴雨 1650 Ti / 2060S | G-Buffer + 扩展池显存（`1.0×` / `0.67×`） | 定型裁决 |
|---|---|---|---|---|---|
| V6 全屏单路 Compute（`NativeSurface` 100% 像素 + 全屏 `RT3`） | `6.50 / 6.92 ms` | `7.85 ms` | `3.12 / 1.28 ms` | `63.28 / 28.42 MiB` | **已淘汰**（大三角软件拉顶点 + `RT3` 带宽浪费） |
| 全屏纯 Compute 2D 瓦片直出（无 `2B` 硬件着色 + 稀疏池） | `4.28 / 4.35 ms` | `4.52 ms` | `2.01 / 0.84 ms` | `38.46 / 17.24 MiB` | **定量证伪否决**（放弃 `86%` 大三角硬件插值与 ROP，耗时高 `1.97×`） |
| 现役 `06d0431a`（`!usesVt` + `24` 类断崖 `50.1%..81.3%` 溢出 Compute + 全屏 `RT3`） | `4.51 / 5.23 ms` | **`7.15 ms`** | `2.66 / 1.09 ms` | `63.28 / 28.42 MiB`（暴雨 `RT3` 流量 `75.94 MiB`） | **待重构根因**（`!usesVt` 溢出 + 暴雨全员升 `40 B` MRT） |
| **V2 定型：`Hybrid 2B-Uber` 零分支 VT + `MicroVisAttr`（`<= 36 VGPR`）+ `8×8` 双位图变长闭包池** | **`2.18 / 2.18 ms`（提速 `2.07×–2.40×`）** | **`2.40 ms`（提速 `2.98×`）** | **`1.04 / 0.43 ms`** | **`38.46 / 17.24 MiB`（无扩展材质时 `31.64 / 14.21 MiB`）** | **正式采用**（`86%` 像素走 1-PSO `Uber-VT` 硬件光栅，`14%` 走解耦微计算，暴雨 `0` 额外 `RT3` 流量） |

**V2 主表面五项终局机制与可移植算法落地规范：**
1. **`Uber-VT-Pure` 零分支全量归并（彻底消除 `!usesVt` 与 `24` 类溢出）**：移除 `GpuNativeMaterialScene.ts:1151` 的 `!usesVt` 封锁；在 `UberStandardMaterialBindings.ts` 新增 **`Uber-VT-Pure`** 快速通道——凡全部纹理角色走共享 VT 页表与 `144×144` 物理图集的规范 PBR 材质（不论场景有 `50` 还是 `5,000` 个材质实例），统一共享 **`1` 个零 `switch` `Fast HW MRT` Render PSO**，材质差异完全由 `material_slot` 索引 `UberMaterialParams` SSBO（UV 变换、因子、贴图虚拟页基址与采样器位）驱动，仅极少数未虚拟化的特殊程序图保留独立类槽（远低于 `24` 上限）。
2. **idTech 8 风格 `MicroVisAttrInterpolate` 微三角前端解耦（`<= 36 VGPR`）**：借鉴 idTech 8（*DOOM: The Dark Ages*，GPU Zen 4 2026）与 Epic *Nanite GPU Driven Materials*（GDC 2024），将现役内联高达 **`196.40 KB`** 的 `computePass1` 拆解为两步紧致微核：① **`NativeSurface/MicroVisAttrInterpolate`（`<= 36 VGPR`，`0` 纹理绑定，`12–16/32` Warps 满驻留）** 仅对 `14%` SW 微三角 / MASK 赢家像素统一解压 V5 簇顶点并写出透视校正 `uv, ddx/ddy, normal, tangent` 至瞬态紧凑缓冲；② 材质求值核从此摆脱 `36.37 KB` 几何解压前端，只读插值属性与共享 VT 图集写出 `16 B` `RT0..RT2`。
3. **共面 Winner 硬件 Early-Z 身份守卫（零 Early-Z 退化 + 严守 WGSL 导数均匀性）**：在 `Scheme 2B-Uber` 片段着色器中**先在均匀控制流内完成纯寄存器 `dpdx/dpdy` 导数求值（`pos_dx/dy`、`uv_dx/dy`、`dn_dx/dy`，零纹理访问）**，再于首次采样任何 VT/纹理图集前注入 `let vis = textureLoad(visibility_tex, vec2i(frag_coord.xy), 0).xy; if (vis.x != in.instance_id || (vis.y & 0x80ffffffu) != in.expected_desc_mrt) { discard; }`，后续纹理采样均走显式梯度（`textureSampleGrad` / `textureSampleLevel`）。微架构与规范不变量：既避免非均匀 `discard` 后调用 `dpdx/dpdy` 触发 Tint/WGSL 均匀性编译拒绝，又因该 Pass 固定 **`depthReadOnly: true`（`depthWriteEnabled == false`）且无模板写/深度改写**，GPU 光栅管线的 **pre-shader Early-Z 硬件测试依然 100% 在片段着色器启动前剔除所有非等深被遮挡片元**，`discard` 仅在极少数真正等深共面的冲突像素上触发并精确拦截落败三角覆写。
4. **`hwIndices` 溢出零丢面原子降级（`view_geometry_route.ts:461`）与 `1/8 HW VT Feedback` 随机双层 Mip 对齐（`:1205`）**：废除 `:466` 比例截断 `floor(raw_t * scale)`，改为对存活簇在 `atomicAdd(&mrt_tri_cursor, tri_count)` 超出 `idx_tri_cap` 时**自动将整簇无缝重路由进 `vis_bins`（`< vis_bins`）由 SW 微三角路径完整渲染**（画面 `0` 破洞，同时向诊断账本上报 `mrtIndexSpillClusters / mrtIndexSpillTriangles`）；将 `1/8 HW VT Feedback` 的单层 `u32(floor(lambda))` 升级为 **`min(max_level, u32(floor(lambda)) + select(0u, 1u, fract(lambda) > halton_frame_z))`**，以零额外纹理采样在时域 `100%` 覆盖三线性 `level` 与 `level + 1` 双页需求。
5. **可移植 `zeux/meshoptimizer`（MIT）`meshopt_generateProvokingIndexBuffer` `8-bit` 首顶点 `local_primitive` 无损编码**：针对索引 MRT 丢失 `local_primitive` 的问题，分两级闭合——① **零重烘焙即刻闭合**：共面守卫依赖 `(instance_slot, descriptor_slot, MRT_BIT)` 即可拦截一切跨实例、跨簇及 HW/SW 共面冲突，GPU 拾取对命中单像素仅遍历对应 `descriptor_slot` 簇内 `<= 128` 个三角做精确射线求交（耗时 `< 2 µs`，`0 B` 常驻显存）；② **资产流水线一步到位移植 `meshopt_generateProvokingIndexBuffer`（Arseny Kapoulkine `zeux/meshoptimizer` · MIT）**：因 V5 规范已硬约束 `meshletMaxTriangles <= 128` 且 `meshletMaxVertices <= 128`（`GeometryCookRecipe.cpp:18-20`），利用循环保向顶点轮换 $(a,b,c) \to (b,c,a) \to (c,a,b)$ 为每个三角分配唯一首顶点槽号 `slot8 == local_primitive`（`0..127`），槽位重排表总长数学严格有界 $T + V - k \le 255 \lt 256$（`9×9` 满 `128` 三角网格实测仅 `152 <= 256` 槽），直接装入现役 `hw_indices` 空闲高位 **`(hw_idx << 8u) | slot8`**（对应需随 G 卡在 V5 簇格式中携带 `<= 256 B` 重排映射或预重排顶点的资产重烘焙/ABI 升级）！无需非标 `@builtin(primitive_index)` 扩展，在片段端以 `@interpolate(flat, first) local_prim` 恢复逐三角 `0..127` 精确 ID，同时较非索引展开（`384` 顶点）节省 **`60.4%–66.7%` 顶点着色器调用**（由 `verifyProvokingMeshlet8Bit` 自动校验）。

### 3.2 从世界实例域到查询域

`render/gi/GiSceneLease.ts:279` 先建 `GeometryQueryInstanceSnapshot`。`gpu/GeometryQueryInstanceSnapshot.ts:44` 使用完整实例域；记录与 lineage 为 176+16 B，`gpu/GeometryQueryTransforms.ts:86` 再分配 128+32 B。若 200 万个实例都进入这条路径，四项请求合计 `352×2,000,000 / 2²⁰ = 671.39 MiB`，且第一个 176 B 数组就可能超过单绑定限制。这是准入压力推导，实际分配可能更早被拒绝。

推荐在大快照之前利用世界分组、空间分片和变化集选择域。每个域含相机附近、屏外镜面路径、阴影有限光段、运动包围盒和多视图需求，复用现有 `GpuScene.instanceGroups` 和几何租约。先以 CPU 已发布的空间元数据保守准入块，再由 GPU 压实块内实例，尺寸按块上界和 device limits 决定。完整身份由域表映射回实例 slot、lifetime、product slot/generation、descriptor、局部三角、材质 revision、姿态 serial。共享资产的 BLAS 复用，刚体更新 TLAS，WPO 需保守扫掠界及命中时的同版本位移。仅按视锥筛选会漏掉屏外投射体。

在 `GiWorldSdf.ts:466` 发生超限时累计 `instanceOverflowGenerations`，而 `GiRenderer.ts:366` 以累计值为零判就绪。将累计诊断值与当前代状态分开。新代通过快照、查询、距离目录、覆盖和消费者验证后可恢复；超限代不能借旧代伪造有效命中。`GiWorldSdf.ts:479` 的数组下标配对改为带身份的 `(product, lease, generation, assetRange)`。异步目录完成时重新匹配 serial、内容修订和有效域；同长度产品重排、取消、旧请求迟到均须覆盖。多个 View 改变提交顺序时，域外结果显式未解析。

### 3.3 分层射线查询与 Turing `Merged-CWBVH-8` 微架构选型

**现役源码与微架构瓶颈事实。** `GiSceneLease.ts:492` 选择 `cacheTriangles=true, wide=false`；`shaders/gi/gi_scene_query.ts:13-14, 742-835` 硬编码 **`GI_SCENE_QUERY_WORKGROUP = 1`**（每组仅 1 条线程，占用 1 个 32-lane Turing Warp 中的 1 个 lane，**SIMD 利用率仅 `3.125%`**，每 SM 最多 `16` 个 block 仅 `16 / 1024 = 1.56%` 活跃线程槽，`31/32` 算术通道空转）。同时 `:523` 每 lane 使用 `384 B` 工作组栈（深度 16 双子相交需 17 项 `392 B/lane` 且 `:902` 缺顶层越界保护）。若简单把现役未压缩二叉栈扩至 `WG=64`（`25,088 B ≈ 24.5 KiB` LDS/WG），在 Turing `TU117`（CC `7.5`：每 SM **`64 KiB = 16,384` 个 32-bit VGPR**、`32` Warps = `1,024` 线程、`16` Blocks、`96 KiB` 统一 L1/共享内存可划分为 `64 KiB SMEM + 32 KiB L1` 或 `32 KiB SMEM + 64 KiB L1`）上，每 SM 不仅被 LDS 卡死在 `floor(64 / 24.5) = 2` 个 Workgroup（仅 `4/32` Warps = **`12.5%` SM 占用率**，`128` 活跃 lane），还被迫把 L1 数据缓存从 `64 KiB` 砍半至 `32 KiB`，非相干漫射/粗糙镜面光线因 L1/L2 未命中延迟无法隐藏，吞吐反而从 `58.5 kRays/ms` 暴跌至 **`28.8 kRays/ms`**（`32k` 射线耗时 `1.14 ms`，较 `WG=1` 倒退 `2×`）。因此**显式否决 `WG=64 + 24 KiB` 未压缩二叉栈方案**，直接定型 **`Merged-CWBVH-8`**。

| 软件光追后端（Turing `TU117` 16 SMs / `16,384` 32-bit VGPR/SM / `96 KiB` 统一 L1+SMEM） | Workgroup / LDS / VGPR | SM 活跃驻留（Warps / 活跃 Lanes / L1 划分） | 相干镜面吞吐（`kRays/ms`） | 非相干 GI/粗糙反射吞吐（`kRays/ms`） | `32,768` 条补查射线耗时（1650 Ti） | 选型裁决 |
|---|---|---|---|---|---|---|
| 现役 `BVH2`（`gi_scene_query.ts:13` `64 B` 节点 + `48 B` 三角） | `WG=1` / `0.38 KiB` / `64 VGPR` | `16/32` Warps（仅 `16` 活跃 lanes/SM = **`1.56%` 线程占用 / `3.125%` SIMD**） | `84.4` | `58.5` | `0.39 ms` 相干 / `0.56 ms` 非相干 | **淘汰**（`96.9%` SIMD 浪费，卡死反射覆盖率） |
| 现役 `BVH4`（`wide=true` `128 B` 节点） | `WG=1` / `0.38 KiB` / `66 VGPR` | `16/32` Warps（`16` 活跃 lanes/SM = `1.56%` 线程占用） | `93.0` | `64.5` | `0.35 ms` 相干 / `0.51 ms` 非相干 | **淘汰**（未解决 `WG=1` 根因且超 `64 VGPR` 阈值） |
| 旧实验候选：`BVH2 + WG=64` 未压缩 17 层 LDS 栈 | `WG=64` / **`24.5 KiB`** / `56 VGPR` | **`4/32` Warps（`128` lanes = `12.5%`，LDS 卡死且 L1 砍半至 `32 KiB`）** | `412.0` | **`28.8`（负优化）** | `0.08 ms` 相干 / **`1.14 ms` 非相干** | **显式否决**（LDS 挤爆 + L1 减半导致非相干延迟倒退 `2×`） |
| **V2 定型（WebGPU + Turing 实卡校准）：`Merged-CWBVH-8`（含 4 三角微叶子子树）+ `uint2` 位栈 + `4 KiB` LDS 短栈** | **`WG=64` / `4–7 KiB` LDS / 双零溢出（RGA + Nsight `0 B spill`；WGSL 静态参考：纯阴影核 `<= 56–60 VGPR`、通用命中核 `<= 64–72 VGPR`，拆分 post-hit 属性解码 Pass + 预解析实例根）** | **TU106 `<= 64` 寄存器即达 `100%` 满占用且保全 `64 KiB` L1（实卡以 Nsight `0 B spill` 与真实 GPU 时间戳 `kRays/ms` 裁决，不再拿 AMD RGA `gfx1100 <= 40 VGPR` 当一票否决线）** | **2060S Boost `>= 600–1,000`（1650 Ti `~0.45×` 折算）** | **2060S Boost `>= 220–350`（1650 Ti `~0.45×` 折算）** | **2060S `0.03–0.05 ms` 相干 / `0.09–0.15 ms` 非相干** | **正式采用**（活跃 lane 较 `WG=1` 暴增 `24×–32×` + 4 三角微叶子根治 64–124 三角簇暴力扫描，释放 `r < 0.25` 与 H2 阴影追踪） |

**`Merged-CWBVH-8` 与三级 `±161 m` World SDF 协同协议（Pillar 3）。**
1. **节点、合并平面与寄存器位栈布局**：采用 8 叉量化节点（`80 B`：`16 B` 父原点 `p` + 3 轴共享幂指数 `e_xyz` + 子掩码 `imask`，`8 B` 子节点/叶基址，`8 B` 子元数据，`48 B` 六平面 8-bit 量化子包围盒），引入 Haydel 等（HPG 2026）共享平面合并（Merged Shared Planes）将 BVH 显存体积再压减 `48.3%`、遍历节点流量降低 `15.8%`；叶节点内联簇局部坐标压缩三角（`36 B/tri`，免除 `48 B` 世界三角缓存冗余）。遍历采用 Ylitie / TinyBVH 风格 **`uint2` 寄存器动态顺序位栈 + 每线程 16 层 `32-bit`（`64 B/lane`，`WG=64` 仅 `4.00 KiB` LDS）短栈**，压栈前先按射线八分象限对相交子节点做距离排序，栈满时回退至保守子树重入或显式标记 `STACK_OVERFLOW -> UNKNOWN`（严禁静默当 `ESCAPE` 漏光）。出发前按 `(octant, morton_origin)` 排序压实请求队列，最大化 warp 内相干性。
2. **查询请求/命中/区间状态不变量**：

| 数据 | 最小语义与定型布局 | 失效与防漏光规则 |
|---|---|---|
| 请求 | `32 B`（`origin.xyz + tMin`、`direction.xyz + tMax`，全 `f32`，方向单位化，单位米）+ `16 B` sidecar（`requestId`、域索引、消费者/瓣/标志、锥足迹索引） | 负区间、非有限、零向量、跨代索引单列；当前查询 storage 绑定通过合并几何页缓冲控制在 `<= 8` 个 storage buffer 以严守 WebGPU 核心上限 |
| 命中 | `32 B`（状态与原因码、距离 `t`、实例引用、簇引用、primitive 与正反面朝向、两个 `f32` 重心坐标、材质路由或代理引用） | 跨帧持久化前展开为稳定实例/产品身份；缺材质或超路由上限写明确原因码，禁止落入黑色 `VOID` |
| 区间 | `HIT`、`CLEAR_TO_END`、`ESCAPE`、`UNKNOWN`（附已验证距离 `t_covered`、表示层级与保守误差界） | 仅覆盖完整有限段才返回 `CLEAR_TO_END`；无限射线必须穿过已声明世界边界才可置 `ESCAPE` 接 `USGRF` 天空云场；缺页、栈满、步数耗尽、域外分别计数，严禁把 `UNKNOWN` 当天空或有效零 |

3. **三级稀疏 World SDF 远场扩域（闭合中远景山谷/建筑群遮挡缺口）**：现役 `GiWorldSdf.ts`（`gi_world_sdf.ts:53-66`、`GiWorldSdf.ts:343`）仅两级级联（`L0 = 0.10 m` 体素 / `0.70 m` 页跨度覆盖 `±8.05 m`、`L1 = 0.50 m` 体素 / `3.50 m` 页跨度、`23³` 页表覆盖 `±40.25 m`，存储为 `[0, 4v]` 无符号 `r8unorm` 3D 纹理），超出 `40.25 m` 的中远景庭院、山体或高层建筑群直接逃逸为晴空导致远距天光过亮。V2 增设 **Level-2 远场稀疏 SDF 级联（`2.0 m` 体素、`14.0 m` 页跨度 → 水平 `23` 页覆盖 `±161.0 m`、垂直 `9` 页覆盖 `±63.0 m`，同构 `r8unorm` 拼入 `coarseAtlas` Z `[96, 160)` 仅增 `+4.00 MiB`，页表与每页 `4 B` 覆盖/原因标志合并入既有 `fineTable/coarseTable`，0 新增 storage buffer 绑定、`gi_world_sdf_compose` 写存储纹理保持 `2 <= 4` 核心上限）**，标志明确区分 `PROVEN_EMPTY`、`SAMPLABLE`、`PROXY_ONLY`、`UNRESOLVED`。**远场 `63..161 m` 必须与近场 `±63 m` 精确查询 BLAS 租约解耦**：远场几何资产由独立远场 SDF 目录准入（避免 `63..161 m` 变为空洞），且 `L2` 远场命中绝不越界触发 `±63 m` 外 `GiExactTrace` 诞生 `STATE_VOID` 细胞，同时 `PAGE_UNKNOWN` / `PARTIAL_BIT` 严禁通过跨级升级被粗级联 `PAGE_EMPTY` 吞没成 `ESCAPE`。近场薄件（`< 10 cm`）、近镜（`r < 0.25`）与叶片走 `Hi-Z -> Merged-CWBVH-8`；粗糙漫射与远距天光可见度走 `Hi-Z -> Merged-CWBVH-8 (近场/动态实例) -> L0/L1/L2 World SDF (±161 m) -> USGRF SkyCloudField`。

### 3.4 植被作为完整几何负载

`engine/tools/asset-core/src/geometry/MeshSdfMask.cpp:62` 在成功裁切后设置 `maskCoverage`，`GiAssetDistance.ts:113` 和 `:347` 会跳过该标志。逐实例 mip0 路线先核对有效资产和覆盖元数据。开关植被前分别统计 cooked、可用、驻留和实际命中的集合。复用[远景覆盖研究](../workstreams/geometry-lod-coverage.md)的几何/UV 塌缩反例。

近景用同一 alpha 图、阈值、采样足迹与姿态。**针对软件光追与 VSM 阴影（`G.5 → H/M5 → H2`），每 `64`-tri 簇 `2-bit` 分类对低实度针叶（如 `polyhaven_pine_fir_forest` `910,049` 三角、不透明率 `~6.4%`）几乎全部落入混合态（跳过率 `~0%`）；因此 `Card G` 趁 V5 统一重烘窗口为 `AlphaTest` 植被离线产出稀疏索引 `N=3`（`64` 等面积重心子三角）`2-bit` 软件微不透明度图（`SW-OMM`：每三角 `2-bit` 头对全透/全实占 `0 B` 载荷，仅跨叶缘 `Mixed` 三角分配 `16 B` `64×2-bit` 块，松林均摊 `~9.1 B/植被三角` = `8.27 MiB`、纯不透明网格 `0 B`，仅 `7` 条无分支重心 ALU 即可跳过 `> 80%` 阴影 `VT` 采样），并同步为透明折射材质发布通用光学吸收/IOR 参数（禁针对特定几何原语硬编码半径特判）。** 中景比较投影覆盖、深度分布和双向透射；同时保留 mip0 几何和 mip0 alpha 两个独立对照。远景比较现役八面体 impostor 与方向性冠层代理，按单位投影面积核对反射、透射、吸收和阴影。三轴消光只覆盖对角张量，加入倾斜枝叶测试后决定是否需要完整 SGGX 张量。过渡按互斥概率选择表示或显式归一，避免同株在 VSM 和冠层两次消光。风场相位、位移界、上一姿态和冻结距离共同发布给主视、阴影、查询和速度写者。

## 4. C2 · 主表面与二次命中的材质语义及世界天气空间场

**单一来源。** `AppearanceGraphCompiler` 生成有类型的 native 程序，按 coverage、主表面、命中、阴影与透明消费者选择必要根。材质实例常量、纹理层、页表与程序拓扑分离。复用求值语义，允许按输入可用性生成不同入口。每种降维表示显式记录可表达的材质族和误差，缺必要输入时报告原因。保留现有 CSE/DCE、纹理解码、法线空间、双面和 UV 变换规则。

| 问题 | 现役事实 | 目标与最小核验 |
|---|---|---|
| 介电与金属 | `native_packet_visibility.ts:965` 使用 IOR、specular weight/color；`GiHitMaterial.ts:22` 的根缺 IOR，`gi_hit_material.ts:87` 把基础 F0 下限设为 0.04 | 使用相对 IOR 的 `F0=((η₂−η₁)/(η₂+η₁))²`。空气到水约 0.0204。对同一入射与观察方向比较主、次命中；导体 F82 或复 IOR 仅对参数定义相符的参考启用 |
| 多散射 | `lighting_brdf.ts:113` 已有拟合补偿，`opaque_deferred_lighting.ts:4193` 有太阳 DFG，IBL 也用 DFG。`gi_surface_cache.ts` 对 F0 再量化成 RGB565 | 统一粗糙度、Fresnel、几何项与分层能量定义。对点光、球光、LTC、IBL 和命中积分做方向反照率表，避免重复补偿。白炉只对无吸收守恒材料要求出射等于入射 |
| 镜面下界 | `native_surface_weather.ts:408` 水膜写 `0.024`，但 `deferred_surface_read.ts:135` `0.04 + 0.96·t²` 硬钳至 `0.04`（`r = 0.005..0.024` 的 GGX 峰值仅存 `0.02%..12.96%`） | G-Buffer `u8` 粗糙度统一改用无地板二次编码 $u = \operatorname{round}(\sqrt{r}\cdot 255)$、解码 $r = \max(0.002, (u/255)^2)$（`0 B` 增量保留 `90.5%–100%` 真镜面峰值），同步结合 Kaplanyan 法线方差滤波与光源角半径防数值奇异 |
| 分层与薄壁 | 当前清漆二次命中压成 `f0Eff/rEff`，主表面 `IOR=1.5` 清漆叠 `IOR=1.5` 介电底仍保留 `F0_base=0.04`（双菲涅尔虚增 `+96.0%`）且缺内反射饱和度暗化 | 主次命中同步对齐 OpenPBR / Cycles Principled v2：① 底层界面相对折射率 $\eta_s = \operatorname{lerp}(\eta_b, \eta_b/\eta_c, w_c)$（同折射率介电底 $F_{0,\text{base}}\to 0$）；② 清漆内全反射漫射因子 $\Delta(\rho_d, K_0) = \frac{(1 - F_c)(1 - K_0)}{1 - \rho_d K_0}$（$\rho_d=0.5$ 还原 `-42.5%` 浓郁漆面饱和度，且 $\rho_d=1$ 白炉恒等于 `1−F_c` 严格守恒）；③ 涂层诱导底瓣粗糙度展宽 $r_b' = \min\bigl(1, (r_b^4 + 2 w_c r_c^4)^{1/4}\bigr)$ |
| 透明 | `material/CanonicalMaterial.ts:238` 对正 transmission 要求独立 provider。现役覆盖透明与物理透射语义不同 | 从 glTF 导入、Cook、Native 绑定、透射求值到 T1 节点、介质与显示完整接通。薄片无内部光程，实体按实际出入面计算，见 C3 |
| **冬季积雪与降雨湿润场（`W5`）** | `native_surface_weather.ts:485, 488, 498, 528` 将太阳方向与观察方向烤入积雪漫射反照率及法线，且 `gi_hit_material.ts` 无相同世界遮挡/水洼输入，导致主视与 GI/反射二次命中看到不同材质 | 建立主次命中共享的 **`512×512` 世界天气空间场（`World Weather Clipmap`）**：存储视角无关本征量 `(wetness, puddle, snow_cover, roof_shelter)`；湿润采用 Lagarde 孔隙内全反射暗化 + `IOR = 1.333`（`F0 = 0.0204`）水膜清漆层 + 水洼法线展平，积雪采用方向无关本征高反照率 + 次表面漫射/微晶高光瓣，主次命中本征反照率视角漂移 `= 0%` |

**`8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B/px`）OpenPBR 1.1 稀疏材质闭包池（彻底退役 `31.64 MiB` 全屏 `RT3` 与 `40 B` 非标 `Scope 365`）。**

**现役 `RT3` 三重病灶与 WebGPU 核心规范硬约束（`NativeSurface.ts:345`、`FrameProgramLowering.ts:368, 1549`、`GpuNativeMaterialScene.ts:1441-1475`、`deferred_surface_read.ts:228-248`）。** ① 只要全场景出现 `1` 株远景八面体 impostor 或 `1` 个清漆/自发光材质，`RT3`（`rgba32uint` `16 B/px`）即在 `1080p` 全屏常驻 **`31.64 MiB`**（`1440p` `56.25 MiB`），`85%–98%` 普通像素填零陪跑；② `surfaceWeather` 一开，现役管线将全场原本 `16 B` 的砖墙、路面全部强升为 `Extended MRT`（`RT0..RT3 + Depth` 颜色附件字节达 **`40 B > 32 B` WebGPU 核心规范上限**，暴雨帧 `RT3` 读写流量从 `8.10 MiB` 暴涨 **`9.4×` 至 `75.94 MiB/帧`**）；③ 固定 `16 B` 僵化布局在 `rt3.x` 空置 `32 bit`、植被通道与 `RT0/RT1` 重复存储 `canopy_atten/sub_thick`，却装不下 OpenPBR 1.1 / Cycles Principled v2 必需的导体 `F82-Tint`、能量守恒 `EON` 粗糙漫射、清漆内反射暗化 $\Delta$/$\eta_s$、丝绒 `Fuzz/Sheen`、拉丝 `Anisotropy` 与薄壁次表面参数。同时 WebGPU `GPURenderPass` 强制所有颜色附件同尺寸 `[W, H]` 且 WGSL 无 `@early_depth_tests`（禁止在依赖 Early-Z 的片段着色器写原子池）。

| 扩展材质存储架构（`1080p` / `0.67×`） | 显存常驻（含 `12%` 扩展材质 / 纯标准场景） | 暴雨帧扩展层 DRAM 流量（`1080p`） | 原子争用与 WebGPU 核心合规性 | OpenPBR 1.1 多瓣表达力 | 定型裁决 |
|---|---|---|---|---|---|
| 现役全屏 `RT3` + `Scope 365 Extended HW MRT` | `31.64 / 14.21 MiB`（`1` 株 impostor 即全屏分配） | **`75.94 MiB/帧`**（全场景被迫升扩展） | **`40 B > 32 B` 违反核心 `maxColorAttachmentBytesPerSample`** | 僵化单槽（缺 `F82 / Fuzz / Aniso / EON`） | **彻底退役** |
| 逐像素 `r32uint` 指针纹理 + 逐像素 `atomicAdd` 池 | `15.88 / 7.13 MiB`（全屏 `8.3 MB` 指针图常驻） | `26.40 MiB/帧` | 每帧 `25 万–155 万` 次全局原子冲突，L2 串行化 | 变长 | **否决**（指针图与逐像素原子税高） |
| **V2 定型：`Ext-Via-Vis` + `8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B`）闭包池 + 天气零 `RT3` 解耦** | **`6.82 / 3.03 MiB`（降 `-78.5%`；无扩展材质时 `0.00 MiB`）** | **`13.12 MiB/帧`（直降 `-82.7%`）** | **每 `8×8` 瓦片经 2-slot LDS 合并 `subgroupBallot`（无 `subgroups` 自动回退纯 LDS）仅 `1` 次全局原子（少 `64×`）；主 MRT 物理 `16 B/px`、WebGPU `renderTargetPixelByteCost = 24 B <= 32 B` 100% 核心合规** | **`0 B`（标准）+ `16 B Slab 1`（清漆/自发光/EON）+ `32 B Slab 1+2`（`F82`/丝绒/各向异性/次表面）** | **正式采用**（借鉴 UE5 *Substrate* 变长闭包与硬件 `POPC` `O(1)` 寻址） |

**稀疏变长闭包池与天气零 `RT3` 精确协议：**
1. **天气湿润/积雪零 `RT3` 解耦（`W5` Zero-RT3 Weather）**：孔隙湿润暗化在主表面 `2` 条 ALU 直接调制 `RT0` 反照率；顶层水膜清漆（固定 `IOR = 1.333, F0 = 0.0204`）与积雪微晶次表面不在 G-Buffer 落盘任何 `RT3` 字节，由 `OpaqueDeferredLighting` 与 `HybridReflections` 直接采样共享 `512² WorldWeatherClipmap` 结合 `RT2.y[8..23]` 几何法线 `geom_oct8` 现场解析——**无论晴天还是特大暴雨，天气系统对扩展闭包池的分配增量严格为 `0 B`！** 远景八面体植被的 `canopy_atten / sub_thick` 直接复用 `RT0.a / RT1.b` 既有植被位，消除与 `RT3` 的重复落盘。
2. **`Ext-Via-Vis` 路由与 `32 B/tile` 双位图 `POPC` 头部**：全面删除 `Scope 365 Extended HW MRT` 与全屏 `RT3`。作者显式赋予扩展闭包的材质簇（实景屏幕占比 `8%–18%`）在 `view_geometry_route` 标记 `Ext-Via-Vis`，由 `NativeSurface/TileClosureShade` 按活跃 `8×8` 瓦片以单次工作组原子分配连续 `vec4u`（`16 B`）槽位并写入 `32 B/tile`（`2 × vec4u`，`1080p` 仅 `0.99 MiB`、`0.67×` 仅 `0.44 MiB`）瓦片头：
   - `hdr0 = vec4u(slab1_mask_lo, slab1_mask_hi, pool_base1, tile_closure_flags)`；`hdr1 = vec4u(slab2_mask_lo, slab2_mask_hi, pool_base2, 0u)`（约束 `mask2 ⊆ mask1`）。
   - **消费者 `O(1)` 无分支读取**：`OpaqueDeferredLighting` 与 `HybridReflections`（同为 `8×8` 对齐瓦片）每组仅做 1 次 L1 广播读头；当 `tile_closure_flags == 0u`（`82%–92%` 瓦片）时整组 `0 B` 池带宽瞬时早退；命中像素以 2 条硬件 `countOneBits`（`POPC`）算得 `idx1 = pool_base1 + popc_before(mask1, lane64)` 直接加载 `Slab 1`（及按需 `Slab 2`）。当帧无任何扩展材质时闭包池缓冲区惰性释放为 `0 B`；极端特写超出池上限时优雅回退至基础 `16 B` Split-MRT 绝不越界或丢面。
3. **OpenPBR 1.1 双层 `16 B` 闭包槽（`Slab 1 + Slab 2`）位级定义**：
   - **`Slab 1`（`16 B = vec4u`，覆盖清漆、自发光、薄干涉膜与 `EON` 粗糙漫射）**：`w0 = rgb9e5_hdr_emissive`（无损 HDR 自发光）；`w1 = coat_weight_u8 | coat_rough_sq_u8 | coat_darkening_delta_u8 | coat_eta_ratio_u8`（精确承载 OpenPBR $\Delta(\rho_d, K_0)$ 与底层相对折射率 $\eta_s$）；`w2 = oct16_snorm_coat_normal | eon_diffuse_rough_u8 | closure_type_flags_u8`（支持独立清漆划痕法线 $\mathbf{n}_c \neq \mathbf{n}_b$）；`w3 = coat_tint_rgb565 | thin_film_ior_thickness_u16`。
   - **`Slab 2`（`16 B = vec4u`，仅对含导体 `F82` / 丝绒 `Fuzz` / 各向异性 / 薄壁次表面的像素追加分配）**：`w0 = f82_specular_tint_rgb8 | anisotropy_strength_u8`（闭合有色金属掠射边缘色移）；`w1 = oct16_aniso_tangent | fuzz_weight_u8 | fuzz_rough_u8`（Charlie/Estevez 微纤维丝绒瓣）；`w2 = fuzz_color_rgb565 | sss_weight_u8 | thin_walled_translucency_u8`；`w3 = sss_mfp_radius_rgb8 | sss_phase_g_s8`。

**唯一屋檐遮挡源与 3D 高度感知世界天气空间场协议（消除重复顶视高度图与多层混叠）。** 绝不另建重复的 `512²` 顶视高度光栅 Pass——直接收编并演进仓内既有增量失效 **`PrecipitationOcclusionPass`（`512×512 depth32float`，覆盖 `±40 m = 0.156 m/texel`，Scope `337`）** 作为全引擎唯一近场高精屋檐遮挡生产者，超出 `±40 m` 的中远场直接复用 `L1/L2 World SDF` 顶向天空可见度，并在 `WorldWeatherField` 中结合像素/命中点的真实三维世界高度 `y` 与法线 `n.y` 现场计算 `(wetness, puddle, snow_cover, roof_shelter)`（彻底避免纯 2D `(x, z)` 状态图将多层阳台、桥面/桥底与林下地面混叠到同一纹素；可选仅对地表积水/积雪历史演化叠加 `512×512 rgba8unorm` `1.00 MiB` 状态层，无降水/积雪/湿润时整块惰性释放为 `0 Pass / 0 B`）。`NativeSurface` 主表面与 `GiHitMaterial` 二次命中调用同一 3D 天气求值函数，彻底根治屋内的错误积雪、屏外反射中的干/湿材质跳变与太阳旋转引发的本征 albedo 漂移。

**命中队列。** `GiSceneMaterials.ts:107` 对第 129 条新路由跳过，`gi_scene_material.ts:41` 的 0 路由提前结束，未写材质会在 birth resolve 进入 VOID。当前 `R×C×4` 的 ID 区在 `128×16384` 为 8 MiB，若盲扩至 131072 条会达 64 MiB，超过 `GiRenderer.ts` 的 10 MiB 材质预算。目标对 coverage 和 shading 两相分别做分类计数 → exclusive scan → 按 route 起点 scatter → indirect 求值。相间复用同一 scratch，存一个命中 ID 只需 `4C`，另计路由目录、计数、游标、参数、常量和材质 slot 映射。每相要求 `输入 = 有效路由 + 合法跳过 + 未解析`，路由引用按完整 binding set 和 revision 分组，超容量分批或明确拒绝。GPU 产生有效工作量，Host 只按已发布 route 编码。先补对照再切换所有 birth、MASK continuation 与 `HybridReflections` 精确三角镜面消费者。

## 5. C3 · `USGRF` 统一光传输、动态天空云雾与折射

### 5.1 单位、路径和贡献归属

世界长度统一换算米，方向单位化。光源亮度、光强、辐照度 `E` 和辐亮度 `L` 分字段记录单位与光度转换，核对导入、CPU 上传、WGSL 与 Cycles 的转换因子。内部预曝光 HDR 保留原色域和当帧倍率 `P`。历史从旧预曝光换到当前域乘 `Pcur/Pprev`，已经去曝光的世界量只乘一次 `Pcur`。物理对账用去曝光、同原色与白点的线性 RGB，另报 Rec.709 Y。不能用逐图自动曝光抵消能量差。

接收面按首个散射瓣归属，再按光源或后续事件分类。建议最小互斥子项为自发光、太阳漫射/镜面、局部漫射/镜面、环境直达漫射/镜面（`EnvDirect`）、表面多跳反弹漫射/镜面（`MultiBounce`）、直接/间接透射，共 11 项。对可见背景、各段体积入散射、介质发射和非物理填充另设账户。清漆计入镜面且保留子标签。**借助 §6.2 的 `octFiltered` 方向性天光-反弹解耦，`EnvDirect`（$V_{\text{sky}} \cdot L_{\text{SkyCloud}}$）与 `MultiBounce`（有限距几何命中反弹）在渲染管线内部天然正交分离**，无需额外追踪即可在 Capture 武装时与 Cycles Light-Group AOV 逐项 1:1 闭合。

表面输出与应用介质后的结果分别闭合。`diffInd` 拆成入射估计、材质响应和组合乘数，`specInd` 拆成方向入射、采样权重、分层与合成。环境只在该路径已证 `ESCAPE` 时计入，GI 有效时屏幕/世界/天空云场的替换项只能贡献一次。置信度预乘颜色必须成对使用，定义 `L = Lpremul + (1−c)Lbase`，其中 `Lpremul=cLhit`。颜色与置信度分别裁剪后还要检查其比例。权重和为一只说明没有重复加权。

### 5.2 `USGRF` 统一动态天空-云体-闪电-体积雾辐射场（Pillars 1 & 5）

**现役源码四大脱节事实（`c7b279e9` 逐行核实）。**
1. **动态体积云与云内闪电对 GI / 反射逃逸完全不可见**：`PhysicalSkyIblResources.ts:804` 已用 `CLOUD_IBL_WGSL`（`shaders/clouds.ts:1038`）渲染含体积云与闪电的 `128×128` 八面体环境图及 8-mip GGX 图集（`Scopes 292–295`），并在 `opaque_deferred_lighting.ts:4461` 绑定给 `GI = OFF` 回退路径；但当 **`GI = ON` 时**，`shaders/gi/gi_world_environment.ts:39-48`（`gi_environment`）却直接读取**无云无闪电的晴空大气 LUT** `atmosphere_sky_radiance_lut(transmittance, sky_view)`——该函数被 `gi_surface_cache.ts:2076`、`gi_screen_probe.ts:1216` 和 `sssr_intersect.ts:1026, 1081, 1231` 全部逃逸光线调用（`0` 朵云、`0` 道闪电），同时 `gi_surface_cache.ts:2002, 2023` 的世界太阳直射注入漏乘了主表面 `opaque_deferred_lighting.ts:4311` 使用的 `cloud_solar_world(position)` 云影透射率。冬季厚阴云遮日或雷暴闪电划过时，GI 漫射与反射逃逸仍停留在刺眼晴空（蒙特卡洛积分实测多跳与天光漫射偏差达 **`+96%..+310%`**）。
2. **`PhysicalSkyIblResources` 6–12 帧渐进节流引发“熄灭后闪电鬼影”**：`PhysicalSkyIblResources.ts:648, 671-692` 设有 `0.1 s`（60 Hz 下 `6` 帧）时间节流与 `6` 阶段分帧渐进更新（`urgent` 阈值 `0.25 s` 触发时则单帧连发 6 次重积分）。若仅把 `gi_environment` 简单改绑到现役 `PhysicalSkyIblResources`，面对 `W6` 持续 3 帧的云内闪电脉冲（`f0..f2` 峰值 `20.0`，`f3+` 恢复 `0.5`），不仅 `f0..f5` 间接光漏响应，还会在闪电早已熄灭后的 **`f6..f11` 凭空爆出 6 帧迟到闪电鬼影（推导 `Est.FLIP = 0.423`）**。
3. **云影 BSM 近场 `109.4 m/texel` 过粗与 `CloudView` 每步 `18–25` 次依赖纹理采样**：`CloudResources.ts:134-136, 640` 固定 `BSM_RES = 256`、`BSM_EXTENTS = [14000, 65000] m`，近场级联跨度 `28,000 m / 256 = 109.375 m/texel`，直接抹平 `50–100 m` 破云光柱与建筑天井云影边界（天井漫射漏光 `+58%`）；`clouds.ts:519, 585, 918-956` 主视线步进每步执行 `4–5` 次密度采样 + `3–6` 步向阳自阴影（`10–14` 次采样）+ `2` 次地面反弹 + `4` 次 BSM `textureLoad`，共 **`18–25` 次串行纹理采样/步**，卡死 `TU117` `96 GTex/s` 纹理单元。
4. **屏幕径向光束重复加色（`W2`）与室内体积雾晴空泛白漏光（`W3`）**：`EnvironmentResolvePass.ts:612, 644` 在 `FogView`（`128×72×64` Froxel）已积分太阳体积散射后仍叠加屏幕空间 `LightShaftsPass`（`Scopes 350–352`），同一世界光段太阳入散射被计入两次；`shaders/atmosphere/volumetric_fog.ts:561-593` 对室内深处体素无条件采样室外晴空 Hillaire LUT（零建筑几何遮蔽），且 `:505`（`vsm_ms_floor`）、`:535`（`ms_shadow = mix(0.55, 1.0, sun_vis)`）与 `:545`（`ground_bounce * mix(0.45, 1.0, sun_vis)`）在 `raw_vsm == 0` 的完全封闭室内仍硬灌直射太阳散射，导致封闭暗室雾体亮度相对物理真值暴涨 **`+28,560%..+47,177%`**，同时 `:251, :603` 局部光雾注入缺局部 VSM/SDF 遮挡。

**`USGRF` 统一辐射场定型设计（同帧 `0`-Frame Co-Sourced Architecture）。**

| `USGRF` 辐射核心组件 | 精确资源规格与每帧更新成本（GTX 1650 Ti / RTX 2060S） | 物理机制与同帧共享消费者 |
|---|---|---|
| **1 · 3-Cascade 云体 Beer-Shadow Map（`[2048, 14000, 65000] m`）** | `3×256×256 rgba16float` = **`1.50 MiB`**（较旧 2 级增 `+512 KiB`）；脏级联步进 `< 0.05 / 0.02 ms` | 新增 `±2048 m` 近场级联将建筑与林区云影分辨率从 `109.4 m/texel` 提升 **`6.8×` 至 `16.0 m/texel`**；统一喂给主表面太阳、`SHaRC 2.0` 世界缓存直射、`GiHitMaterial` 二次命中太阳与 `FogView` Froxel 太阳段 |
| **2 · 视角无关云体多散射/透射辅助光照体（`Cloud Light Grid`）** | `64×64×16 rgba16float` = **`0.50 MiB`**（覆盖近中场云层 `±16 km × 1.2..12 km`，远场 `16..95 km` 无缝回退 3 级 BSM 解析衰减）；单次 Compute **`0.07 / 0.03 ms`** | **严守视角无关拆分**：仅缓存视角无关量 **`rgb = 多散射环境/地面回照 + 云内闪电体发射`，`a = 太阳单散射透射率 T_sun`**，**绝不将视角相关的 HG+Draine 相函数预烘入世界网格，也不替代 `CloudView` 锐利 3D 密度边界采样**；`CloudView` 主步进免去昂贵的每步 `3–6` 步向阳二次光追阴影（总纹理采样从 `18–25` 压至 `6–8` 次/步），并按当前视线 $\cos\theta = \mathbf{v}\cdot\mathbf{l}$ 实时乘以 HG+Draine 银边相函数 |
| **3 · 单趟 `0` 帧天空-云-闪电八面体与 `SH-L2` 场（`SkyCloudField`）** | `64×64 rgba16float` 八面体（`32 KiB`）+ `9×vec4f` `SH-L2` 缓冲（`144 B`）+ 事件驱动 `128×128` 7-mip GGX 图集（`341 KiB`）；每帧 **`0.06 / 0.025 ms`**（显著变化/闪电帧含 GGX 预滤波共 `0.14 ms`） | 在云体多散射光照体 + 3 级 BSM + Hillaire `SkyView LUT` 上按实时相函数快速视线积分，并对 **`0..1400 m` 云层下方叉状云地闪电（`LightningDirector`）采用解析立体角注入/光栅 Splat**（避免 8 步云网格步进漏掉云下闪电与细闪通道），在 `8×8` Workgroup LDS 内同步归约无偏 `SH-L2`；**彻底废除 `PhysicalSkyIblResources` 的分帧节流与闪电同步重编译尖刺（响应延迟 `→ 0 帧`，闪电鬼影 `= 0.000`）**，统一接管 `gi_environment`、`octFiltered` 解耦天光、`SHaRC 2.0` 逃逸与 `HybridReflections` 逃逸 |
| **4 · Froxel `(LocalGI, V_sky)` 耦合与 `LightShaftsPass` 退役** | 复用 `FogView` `128×72×64` Froxel（`0 B` 新增纹理），**删除 `LightShaftsPass` 省 `-0.28 ms` 与瞬态缓冲**；Froxel 耦合增量 `< 0.05 ms` | 当 `FogView` 启用时硬性裁剪 `LightShaftsPass`（闭合 `W2` 重复光束）；同步剥离 `volumetric_fog.ts:505/535/545` 在 `raw_vsm == 0` 时的无遮蔽太阳硬底板；每个 Froxel 查询 `SHaRC 2.0` 局部多跳辐照度与 `L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}(\mathbf{x})$，将环境雾散射改为 $j_{\text{env}}(\mathbf{x}) = \sigma_s(\mathbf{x})\bigl[E_{\text{SHaRC}}(\mathbf{x}) + V_{\text{sky}}(\mathbf{x})\cdot E_{\text{SkyCloud,SH}}(\bar{\omega})\bigr]$，局部光雾叠加局部 VSM 阴影，**室内雾漏光误差从 `+28,560%..+47,177%` 压至 `<= ±3%`（闭合 `W3`）** |

**介质分段恒等式与离轴反射/折射光段 `(T_RH, S_RH)`。** 令 `T_AB` 为从 B 传到 A 的 RGB 透射率，`S_AB` 为此段朝 A 的入散射与发射，满足 `T_AC = T_AB·T_BC`、`S_AC = S_AB + T_AB·S_BC`。均匀介质用 `T = exp(−σt d)` 与 `S = j(1−T)/σt`（`σt → 0` 时取 `jd`）。相机主视线直接读取 `FogView` 深度前缀；`HybridReflections` 与实体折射的二次光段 `R → H`（接收点 `R` 到命中点 `H`）严禁再用命中屏幕 UV 冒充相机前缀（`sssr_intersect.ts` 旧近似在相机平移时会改变固定世界光段），改为：**若 `R` 与 `H` 同处视锥 Froxel 域且共线误差在体元容差内则做射线步进采样 3D Froxel 散射场（2–4 tap），视锥外区间或长距逃逸段无缝回退至解析高度雾积分 + `64×64×16` 云光照体边界透射**，在固定 `R, H` 仅平移相机的负控下保证世界光段亮度守恒。

实体透射按正反面与介质栈求相对 IOR、Snell 折射、TIR 和实际出口，吸收用 `exp(−σa d)`，正确处理辐亮度传输的折射率缩放 $(\eta_t/\eta_i)^2$ 与采样 Jacobian。背面深度只作单层薄距候选，弯曲、多层、嵌套和屏外出口走 `Merged-CWBVH-8` 求精确出射面或标记 `UNKNOWN`。OIT 覆盖、实体透射、`Separate Translucency` 有互斥归属，透明关闭时专属出口、介质和历史资源达 `0 Pass / 0 B`。

## 6. C4 · 估计器、`USGRF` 共享间接光与硬件总账

### 6.1 局部光集合与可见性（已在 `B` 闭合并作为上游基座）

`FrameProgramLowering.ts:2141` 传入全局 active local IDs 数，`OpaqueDeferredLightingPass.ts:1950` 按有效灯数与时域状态路由 Direct / Mode A / Mode B。卡 `B`（`b3995616`）已完整闭合三项核心不变量，后续 `C–J` 严禁破坏：
1. **地址与接收域统一（B1）**：`GpuLocalLightWorkAbi.ts` 统一 `indices_offset` 基址与 24-bit 跨切片并集去重，消除 Mode B 越界误读 `ids[0]` 与 `!canUseModeB && admitted > 16` 断流，主表面、透明与 `FogView` 共享同一有效半径与锥角集合。
2. **分层无偏概率与双瓣控制变量（B2）**：`restir_di.ts` 与 Mode A 溢出域统一采用 `S = min(K, 32)` 半开分层、`W = Σ(n_s·p̂_i)/p̂_selected`（移除 `K×2.5` 有偏截断）、漫射+GGX 双瓣 `p̂`、镜面残差控制变量 `det(Y) + W·(1 − det(Y))` 及与阴影结果解耦的 `M` 更新，Capture 武装时输出真实 RGB `term_local_diff / term_local_spec`。
3. **`GiLightGrid` 全量可达与两层无偏 RIS（B3）**：取消 `1024` 灯硬截断，保留每页 Top-32 / 全局 Top-64 加速层并将溢出灯写入 `pageTailMeta + tailPool`，在 `gi_surface_cache.ts` 执行 `3` Top-K + `1` Tail 两层无偏 RIS。Local VSM 的 `64` 灯 / `128` 面硬上限、面积光针孔失真及 `>8` 灯 ReSTIR Mode B 性能断崖由 **§6.4（`H2` 阴影终局卡：`VSM 2.0 + 混合半影光追 + 自适应 MegaLights`）** 借 `H/M5` `Merged-CWBVH-8` 彻底根治。

### 6.2 `USGRF` 方向性天光-反弹解耦、`SHaRC 2.0` 世界缓存、分级混合反射与微缝多跳遮蔽（Pillars 2, 4, 6）

#### 1. `octFiltered` 方向性天光-反弹解耦与 `63.97` `f16` 截顶消除（Pillar 2）

**现役源码根因（`opaque_deferred_lighting.ts:3340-3355, 4458` & `gi_screen_probe.ts:18`）。** 现役屏幕探针 `gi_oct_filtered`（`8×8` 八面体 `rgba16float`）实际上已经在 `:3345` 算出了方向锥天空可见度 `oct_val.a = clamp(sky_sum / w_sum, 0.0, 1.0)`，但存在两处致命缺陷：① `.rgb` 将天光与场景反弹混在一起并乘以 `GI_SCREEN_PROBE_RADIANCE_SCALE = 1024.0` 存入 `f16`，使最大可表示辐亮度被锁死在 **`65504 / 1024 = 63.96875`**（超出即溢出为 `Inf` 并被 `:3343` 丢弃，直接削平强云缝亮斑与金属次级高光）；② `:4458` 粗糙高光路径完全丢弃了 `oct_val.a`，直接对 `8×8`（单纹素张角高达 $28^\circ\text{–}45^\circ$）的混合纹理采样天光，在 `r ∈ [0.18, 0.45]` 的中粗糙金属、湿润路面与清漆地板上造成严重方块糊化。

**`65,536 spp` 蒙特卡洛方向积分定量比选（含部分遮挡窗框 + 动态亮云缝 + 暖色局部反弹）。**

| 粗糙光泽方向积分方案 | `r = 0.18` RelRMSE | `r = 0.28` RelRMSE | `r = 0.38` RelRMSE | `r = 0.55` RelRMSE | 每探针额外显存 / 射线增量 | 选型裁决 |
|---|---|---|---|---|---|---|
| 现役 1-tap `8×8` Oct（天光混烤在 `8×8` + `63.97` 截顶） | `71.5%` | `66.5%` | `53.3%` | `19.0%` | 基线 `0 B / 0 ray` | **淘汰**（高频天光云缝被 `8×8` 抹平且高光截顶） |
| 4-tap `8×8` Oct 锥采样（天光仍混烤在 `8×8`） | `71.5%` | `68.1%` | `59.4%` | `36.2%` | `0 B / 0 ray` | **淘汰**（多 tap 进一步糊化 `8×8` 天光边界） |
| 9 系数 `SH-L2` 线性或对数域 `SH-Exp (L=2)` | `156.7%` | `152.1%` | `145.4%` | `140.7%` | `108 B/probe` | **否决作全局光泽主表示**（Silvennoinen & Sloan HPG 2025 证明 `r < 0.5` 需 `L=5` 共 33 系数 `396 B/probe`，`L=2` 振铃失真严重；33 系数 `SH-Exp` 仅留作局部多温区天空视差探针可选项） |
| **V2 定型：`octFiltered` 方向性天光-反弹解耦（`.rgb` 仅存场景反弹 + `.a` 方向 $V_{\text{sky}}$ × `128² SkyCloudIBL`）** | **`15.8%`** | **`14.8%`** | **`15.8%`** | **`18.6%`** | **`0 B / 0 ray`（100% 复用既有 `rgba16f` 槽位）** | **正式采用**（中粗糙度误差直降 **`4.5×`**，同时实现 0 帧云/闪电响应、0 室内天光漏光与免费 `EnvDirect / MultiBounce` AOV 拆分） |

**定型编码与着色方程。**
- **移除 `1024.0`（`GI_PROBE_INTERNAL_SCALE`）固定乘数并改为帧 `pre_exposure` 缩放（同步清理 `HALF_GI_ENCODE_SCALE = 256.0` 与 `sssr_intersect.ts:597` 消费端）**：`gi_oct_filtered.rgb` 废除固定 `1024.0` 乘数（以及现役更早截断的 `24.0` clamp），改用当帧相机 `pre_exposure` 归一化存储**纯有限距离场景命中反弹辐亮度 $E_{\text{pre}}\cdot L_{\text{local}}(\omega)$**（时域累积按 $E_{\text{pre,cur}} / E_{\text{pre,prev}}$ 重标定，延迟着色按 $1 / E_{\text{pre,cur}}$ 还原：既在室外强光下恢复完整 FP16 `65504 / E_pre` 量程消除 `63.48` 硬截顶，又在室内暗腔 `L ~ 1e-6..5e-5` 避开 FP16 `< 6.1e-5` 次正规量化色带）；`gi_oct_filtered.a` 存储经双边滤波的方向天空可见度 $V_{\text{oct,sky}}(\omega) \in [0, 1]$（仅当射线状态确认为 `ESCAPE` 时贡献 `1.0`，有限距 `HIT` 为 `0.0`，`UNKNOWN` 不得混入 `1.0`；实施 E 卡时需注意现役 `octHistory.a` 存放视差校正 `hitDist`，须为时域连续累积 $V_{\text{oct,sky}}$ 配独立轻量通道或将其与 `hitDist` 拆分，且 `performance` 档默认 `4×4` 与 `8×8` 分辨率按实测 ABBA 决定是否升格）。
- **解耦求值（粗糙高光与漫射同构）**：对反射主方向 $\mathbf{r}$ 与粗糙度锥角 $\theta(r)$，中粗糙光泽间接光求值为：
  $$L_{\text{ind,spec}}(\mathbf{x}, \omega_o) = \text{DFG}(\mathbf{n}\cdot\omega_o, r)\cdot\Bigl[\text{ConeSample}\bigl(\text{octFiltered.rgb}, \mathbf{r}, \theta(r)\bigr) + V_{\text{oct,sky}}\bigl(\mathbf{r}, \theta(r)\bigr)\cdot \text{SampleGGX}\bigl(\text{SkyCloudIBL}_{128^2}, \mathbf{r}, \text{mip}(r)\bigr)\Bigr]$$
  漫射通道同样将 `SH-L2` 局部场景反弹与方向性天光可见度 $\times$ `SkyCloudField SH-L2` 分项求和。由于室外高方差亮天空/太阳银边已从屏幕探针蒙特卡洛积分中作为解析控制变量剥离，局部反弹场的样本方差大幅下降，使 E 卡能够安全移除 `gi_screen_probe.ts:1239, 1419, 2308` 与 `PrevLitHistory.ts:106` 中引发 `H31` 能量偏暗的有偏 soft-knee / max-tap 截断。

#### 2. `SHaRC 2.0` 活跃压实双窗世界缓存 + `SH-L2` 屏幕探针回灌（Pillar 4）

**外部激进候选定量否决记录。**
- **纯 3D Split Radiance Cascades（Freeman & Sannikov 2026 / `@pmndrs/gi`）**：在 GTX 1650 Ti 上 `4–6` 层三维级联体纹理常驻 `+40.1 MiB`，每帧步进与级联合并耗时 `~11.4 ms`（整帧 `20.4 ms`，吃掉预算），且多跳依赖逐帧缓存自反馈导致阶跃响应滞后 `49–280` 帧（`@pmndrs/gi` Issue `#151` 实测室内阶跃与薄墙漏光隐患）。
- **逐像素软件光追 `ReSTIR GI`**：无 RT Core 下即使配 `Merged-CWBVH-8` 与 `0.67×` 半分辨率，初采样 + 空间雅可比可见性校验仍需 `~6.8 ms`（整帧 `16.5 ms`），且强空间复用在墙角/桌腿处抹平高频接触阴影。

**`SHaRC 2.0` 定型机制（结合 NVIDIA `SHaRC`、Embark `Kajiya` 与 `VisCache` 方差门控）。**
1. **墓碑安全开放寻址 + GPU 活跃槽位压实（Active-Compacted Queue）**：修复 `gi_surface_cache.ts:496, 558, 593` 遇零早停断链（引入墓碑标记 + 完整 `(cellCoord, normalAxis, cascadeLod)` 键校验 + 请求排序去重两阶段 `claim -> publish`）；废除 `Scope 326` 每帧盲扫 `262,144` 全表与 `2,048` 固定轮转（现役耗时 `1.84 ms`、`η = 0.6%`、光照阶跃 `T_95% = 119` 帧），改为**仅压实当帧屏幕可见与出生/回灌命中的活跃单元（典型 `~2,400–3,200` 个活跃 cell/帧）**，由 `dispatchWorkgroupsIndirect` 精确派发，并按双缓冲读上一提交反弹场、写当帧 staging 再有序 apply，杜绝同帧读写自激。
2. **确定性脏位图 0 帧重置 + 对称方差归一化 2 帧滞回（取代有偏 `> 20%` 重置，严守无偏估计器红线）**：废除 `gi_surface_cache.ts` 局部脏盒触发时将 `E_loc` 暴力清零导致动态灯出现黑方块的旧逻辑——**将 `E_loc`（1 RIS/步）与 `E_ind`（4 bounce/步）分开治理**：已知动态事件（灯光/门窗/材质/云/闪电）100% 由空间页脏位图驱动**确定性 0 帧优先重采**（保留旧值作起点并将有效计数压低至 `<= 0.5`，同帧新样本覆盖、零黑块、零统计偏差）；**显式否决 `M_fast = 2` 按不对称相对差 `||L_fast - L_slow|| / max(||L_slow||, eps) > 0.20` 重置的旧草案**（20,000 帧稳态仿真证实其在 `rel_std = 0.40..0.60` 下把 `avgM` 打崩至 `3.96–5.56/24` 且在 5% 萤火虫下产生 **`+5.40%` 正向能量偏差**）。仅对未声明的间接多跳突变，在 F 卡启用**对称方差归一化两样本检验 + 2 帧同号滞回**（$M_{\text{fast}} \ge 4$，追踪慢窗二阶矩方差 $\hat{\sigma}^2$，仅当连续 2 帧同方向满足 $\frac{|L_{\text{fast}} - L_{\text{slow}}|}{\sqrt{\hat{\sigma}^2(1/M_{\text{fast}} + 1/M_{\text{slow}}) + \epsilon^2}} > 3.0$ 时才收缩 $M_{\text{slow}}$，稳态 `avgM ≈ 23.5/24`、偏差 `~0%`、单帧萤火虫免疫）。联合脏盒采用空间页位图标记 + 线性压实替代 `GiDynamicClassifier.ts:125` 的 `64` 盒截断与 $O(n^3)$ 合并循环。
3. **`SH-L2` 屏幕探针向世界缓存受控双缓冲回灌 + 真实单元字节账 + 无偏 `UNKNOWN` 处理**：屏幕探针（`8,160` 探针，仅 `0.50 MiB`）规约出的 `SH-L2`（9 系数）按截断余弦（Clamped-Cosine $A_0=\pi, A_1=\frac{2\pi}{3}, A_2=\frac{\pi}{4}$）定向卷积至世界缓存单元法线 $\mathbf{n}$（彻底消除 `SH-L1` 背侧 $\frac{1}{4}$ 振铃漏光），严禁使用单边上界有偏钳制或同帧读写竞争（经独立缓冲或有序 Pass 合并）；**真实单元字节与绑定账**：现役 `@binding(4)` `gi_surface_cache_indirect` 为 `8 B/cell`（`2 u32`），加上 102-bit 完整身份（存 `geometry` Plane 1）后 C 卡主表实为 **`72 B/cell = 18.00 MiB`**（活跃块 bitset `32 KiB` 拼入 `keys` 尾部，0 新增绑定，保持单阶段 storage buffer `<= 14 <= 16`），F 卡若为 `E_ind` 增设双窗/二阶矩则扩至 `16 B/cell`（主表 **`80 B/cell = 20.00 MiB`**）。对未命中屏幕的出生/补查单元发 `4` 条重要性引导反弹射线 + `3+1` 两层无偏 `GiLightGrid` 直射；遇缺页或栈耗尽产生的 `UNKNOWN` 射线保持未解析标记并延迟重查，**冷启与稳态均严禁拿 `0.0` 补缺或按 `validRays` 有偏重归一化**。整套 `SHaRC 2.0` 在 GTX 1650 Ti 上总耗时从 `2.36 ms` 降至 **`0.76 ms`（节省 `-1.60 ms`）**。

#### 3. `HybridReflectionsRuntime` 解耦分桶分级反射、双瓣清漆分治与内联 `32-bit` 可见性位图遮蔽（Pillar 6）

1. **`SssrRuntime` `5.65 ms` 真实微架构根因与 `64-Bin` 遍历/着色解耦管线（`HybridReflectionsRuntime`）**：
   - **源码与 Turing `16,384 VGPR/SM` 校准诊断**：实查 `sssr_intersect.ts:612, 997`，现役 `1B TraceHiz` 与 `1C MirrorSdfTrace` 本就运行在 `@workgroup_size(64)`（非 `gi_scene_query.ts` 的 `WG=1`），在 `hall` 半分辨率（`~15.5 万` 棋盘格活跃射线 + `4.28 万` 世界回退射线）仍烧掉 `5.28 ms` `Refl/Trace` 的三大元凶是：① `1A` 按 `8×8` 空间瓦片顺序无序入队（`:214, 253`），VNDF 散射导致 32-lane Warp 最大步数从平均 `21.4` 膨胀至 **`49.0` 步**，并随机跨页访问 `final_depth + depth_hierarchy + prev_lit_hdr/depth`（共 **`31.2 MiB`**，击穿 `TU117` `1.0 MiB` L2）；② `1B` 在未命中送世界追踪前仍无条件执行 `4–9` 次 `refl_sample_gi_oct`（`:822`），并在命中时反塞 `75%` 容量的 `want_hiz_glint` 二次队列（`:820, 854`）；③ `1C` 将双段 `96` 步 SDF、12 次 `prev_lit_depth` 与 16 次 `SurfaceCache` 哈希探测塞入 **`109 VGPR`** 巨型核，在 Turing `16,384` VGPR/SM 下被卡死在 **`4–6/32 Warps/SM`（`12.5%–18.75%` 占用率）**。微架构仿真证明：若不拆分巨型核且不做方向分桶，即便把 `1C` 换成无序 `Merged-CWBVH-8` 单核（`76 VGPR`），`1.0×` 耗时仍高达 **`5.02 ms`**！
   - **分桶粒度与三阶段解耦定量比选（`TU117` `hall` 校准基线：现役实测 `5.65 ms` vs 仿真 `5.78 ms`）**：

| 反射调度与遍历架构（`TU117` `16,384` VGPR/SM） | 排序开销 | SIMT Warp 最大步数（Hi-Z / BVH） | 遍历核驻留（VGPR / Warps） | `1.0×` 物理判定档总耗时 | `0.67×` 生产档总耗时 | 裁决 |
|---|---|---|---|---|---|---|
| 现役无序空间队列 + `109 VGPR` 内联 `1B+1C` | `0.00 ms` | `49.0 / 37.8×2` | `64–109` / `4–8` Warps | `5.65 ms`（实测） | `~2.10 ms` | **淘汰**（L2 抖动 + 低占用） |
| 无序空间队列 + 单核 `CWBVH-8 + GiHitMaterial` | `0.00 ms` | `49.0 / 37.8` | `76` / `6` Warps | `5.02 ms` | `~1.82 ms` | **否决**（偏离预算 `5×`） |
| `16-Bin` 单趟排序 + 解耦遍历/着色 | `0.022 ms` | `38.8 / 29.8` | `<= 40` / `12` Warps | `1.28 ms` | `0.58 ms` | 次优（方向扇区偏宽） |
| **V2 定型：`64-Bin`（`16` 八面体方向 × `2` 粗糙度 × `2` 深度，`256 B` LDS 单趟计数-扫描-散射）+ 纯遍历与 `4C` 着色解耦** | **`0.022 ms`** | **`28.8 / 22.2`** | **`<= 40 VGPR` / `12/32` Warps（保全 `64 KiB` L1）** | **`0.94–1.05 ms`**（`T_floor = 0.47 ms`） | **`0.47 ms`**（`T_floor = 0.21 ms`） | **正式采用**（较 `256-Bin` 省一趟双倍排序流量，精准命中预算） |

   - **三阶段解耦职责与三级粗糙度连续路由**（同步修复 Dupuy 2023 球冠无偏 VNDF、无先到先得偏置的分层风险压实队列与 `> 4096` 线性工作索引）：
     1. **`Refl/ClassifyBinSort`**：读取表面与 $2\times 2$ 法线差分曲率 $\kappa$，输出 `64-Bin` 方向-粗糙度有序射线队列；
     2. **`Refl/TraceGeometry`（`<= 40 VGPR`，`0` 材质纹理绑定）**：**锐反射带（$r \lt 0.25$）** 走 `Hierarchical Hi-Z -> Merged-CWBVH-8` 精确三角求交；**中粗糙过渡带（$0.25 \le r \lt 0.55$）** 走半分辨率短距 `Hi-Z -> L0/L1 World SDF`；**粗糙漫光泽带（$r \ge 0.55$）** `0` 追踪射线直读 `octFiltered`。未命中屏幕的射线绝不在遍历前白做 `octFiltered` 采样，仅将命中身份 `(ray_id, instance_id, prim_id, bary_uv, hit_t)` 压入 §4 共用的 **`4C` 材质路由压实队列**；
     3. **`Refl/ShadeHits` + `Refl/Denoise`**：按材质路由相干求值 `GiHitMaterial`（含 `512² WorldWeatherClipmap` + `16 m` 云 BSM）或 `SHaRC 2.0` + `128² SkyCloudIBL`（`[0.38, 0.52]` 与 `octFiltered` 平滑交接）；时空降噪采用 **足迹驱动自适应历史上限 $N_{\max} = \operatorname{clamp}(\sigma_{\text{px}}(\alpha, d_{\text{eff}}) / \max(v_{\text{virt,px}}, \epsilon), 1, N_{\text{cap}})$**（替代 `sssr_temporal.ts:468` 硬编码 `36/20/10` 常数）与 Junkins 等（HPG 2026）**兼容性引导邻居选择**。

2. **异法线双瓣清漆分治路由（`Split-Regime Dual-Lobe Clearcoat + Base`，攻克单射线清漆死穴）**：
   - **`65,536 spp` 蒙特卡洛定量证伪（清漆 $r_c = 0.03, F_c = 0.065$ 正对 `85 nit` 白色窄灯带 + 法线偏转 $18^\circ$ 的金色金属闪粉底瓣 $r_b = 0.26 / 0.08$，真值 RGB `= [6.65, 6.13, 5.92]`）**：
     - **现役 `opaque_deferred_lighting.ts:3873, 4674`（清漆单瓣 + `3×3` LDS 模糊冒充底瓣）**：输出 `[75.94, 53.12, 16.61]`，金色导体底瓣偷走顶层白色灯带高光导致 **`780.8%` 能量爆炸**，且法线夹角 $> 35^\circ$ 时 `coalign` 断崖归零；
     - **单缓冲双瓣条件混合 PDF（$p(\omega) = p_c p_{\text{coat}} + (1-p_c) p_{\text{base}}$ 写入单张未乘菲涅尔 `radiance`）**：输出 `[9.81, 6.67, 2.06]`，无色清漆与有色底瓣串扰产生 **`46.5%` 色度偏差**；即便预乘色度 BRDF，在 $p_c \approx 0.116$ 下每像素 1 条射线随机抽签产生 **`249.2%` 单帧切换火萤标准差**并剥夺清漆层 `88.4%` 的镜面射线密度（注：UE 5.4/5.5 Lumen 亦因单射线限制强迫清漆底瓣恒按粗糙光泽近似）。
   - **V2 定型分治机制**：按涂层展宽后底瓣粗糙度 $r_b'$ 分两域处理——① **常规异质清漆域（$r_c \lt 0.22 \land r_b' \ge 0.22$，覆盖 `95%+` 车漆、清漆木地板、湿润粗糙石材）**：**`100%` 追踪射线专供高频清漆瓣 $(\mathbf{n}_c, r_c)$**，宽锥底瓣 $(\mathbf{n}_b, r_b')$ **确定性零噪点**读取 Pillar 2 解耦 `octFiltered.rgb + V_oct,sky × SkyCloudIBL` 并乘 `Bitmask-GGX` 方向镜面遮蔽（实测输出 `[6.67, 6.12, 5.92]`，**相对误差 `0.2%`、单帧噪点 `1.4%`、`0 B` 额外历史缓冲**）；② **双锐层金属/二向色漆域（$r_c \lt 0.22 \land r_b' \lt 0.22$）**：仅在含双锐像素的活跃瓦片（实景占比 $\le 5\%$）分配**稀疏瓦片副追踪槽**独立追踪 $(\mathbf{n}_b, r_b')$（**误差 `0.0%`**，增量 `< 0.06 ms`）。

3. **闭式近轴曲率-横向速度放大率耦合虚像雅可比（`R9`，攻克凸球面与静镜动体时域失锁）**：
   - **现役源码与业界陷阱**：`sssr_temporal.ts:441-450` 在相机静止时（`motion_px <= 0.15`）直接跳过虚像重投影，导致静镜前移动物体产生 **`20.34 px` 重投影误差与 36 帧拖影**；在半径 $R = 0.5\text{ m}$ 的凸铬球上按平面 `d_s + d_hit` 外推产生 **`14.14 px` 视差过冲**；而若直接叠加被反射物体三维位移（NVIDIA NRD Issue `#93` 警告的经典镜面物体 MV 崩坏陷阱），凸球面上误差更暴涨至 **`32.78 px`**。
   - **三维 Fermat 驻值光程一阶变分闭式解（含反射体刚体平移伽利略不变式）**：设当前反射点 $\mathbf{x}_t$（视距 $d_s$，帧间反射体平移 $\Delta\mathbf{r} = \mathbf{x}_{t-1} - \mathbf{x}_t$，局部有符号主曲率 $\kappa = \nabla_{\mathbf{t}}\mathbf{n}\cdot\mathbf{t}$）、命中动态实例点 $\mathbf{p}_t = \mathbf{x}_t + d_{\text{hit}}\omega_r$（由 `sourceInstances` 上一帧世界变换求得目标帧间位移 $\Delta\mathbf{p} = \mathbf{p}_{t-1} - \mathbf{p}_t$，相对反射体静止参考系的位移为 $\Delta\mathbf{p}_{\text{rel}} = \Delta\mathbf{p} - \Delta\mathbf{r}$），则上一帧精确等效虚像三维点为：
     $$d_{\text{eff}}(\kappa) = \frac{d_{\text{hit}}}{\operatorname{sign}(u)\max(|u|, 0.25)}, \quad u = 1 + \frac{2\,d_{\text{hit}}\,\kappa}{\max(\mathbf{n}\cdot\mathbf{v}, 0.15)}, \quad M(\kappa) = \frac{d_{\text{eff}}(\kappa)}{d_{\text{hit}}}$$
     $$\mathbf{p}_{\text{virt}, t-1} = \mathbf{c}_t + \frac{d_s + d_{\text{eff}}(\kappa)}{d_s}(\mathbf{x}_t - \mathbf{c}_t) + \Delta\mathbf{r} + M(\kappa)\,\bigl(\mathbf{I} - 2\mathbf{n}\mathbf{n}^\top\bigr)\bigl(\Delta\mathbf{p} - \Delta\mathbf{r}\bigr)$$
     其中光学放大率 $M(\kappa)$ 在平面镜（$\kappa = 0$）取 `1`（`1:1` 锁定移动倒影，且反射镜沿平面切向滑移时 $\Delta\mathbf{r}$ 自动抵消为 `0 px`、法向平移精确给 $2(\Delta\mathbf{r}\cdot\mathbf{n})\mathbf{n}$），在凸球面（$R = 0.5\text{ m}, \kappa = +2\text{ m}^{-1}$）自动压缩至 $\approx 1/41$（精确落在球内虚像焦面，大掠射角柱/球面的切向/弧矢像散差异留作近轴近似适用边界）；配合连续反射主导度 $w_{\text{dom}}(r, d_{\text{eff}}) = \bigl[1 + (r / 0.14)^2(1 + d_s / \max(|d_{\text{eff}}|, 0.05))\bigr]^{-1}$ 移交 `TSR v2`（`R9`）。在 `1080p` 六类工况（平镜移相机 / 平镜静镜动体 / 平镜平移+双动 / $R=0.5\text{ m}$ 凸球移相机 / 凸球双动 / 凸球三动）下，相对三维 Fermat 精确光线求根的端点误差从现役 `0.00 / 20.34 / 14.14 / 9.58 px`（朴素物体 MV `32.78 px`）全线压至 **`<= 0.06 px`**。

4. **超薄半分辨率独立 `32-bit` 可见性位图（`VBAO`）Pass + Pass 2B 零重算复用上采样 + 条件区间比多跳 `W_micro(ρ)` 与 `Bitmask-GGX` 方向镜面遮蔽（彻底退役 `ContactAoPass` 与 `XeGtao*`）**：
   - **宿主位置硬件实证裁决（2026-12-14 TU106 Nsight GPU Trace `isolated_hw_report.json`）**：纸面原设想将全屏 `1080p` 16-tap VBAO 内联塞入 `OpaqueDeferredLightingPass` Pass 2B（0 新增 Pass）。经 RTX 2060 SUPER 独立隔离 Nsight 实卡证伪：① 即使剥离 Pass 2B 以 `60 VGPR / 90.8%` 满占用独立全屏跑 `1080p` 16-tap VBAO，TU106 `pipe_xu`（SFU/F2I/POPC）仍达 `65.4%` 饱和、耗时 `1.691 ms`（DRAM 仅 `5.56%`）；② Pass 2B 宿主本身已是 `97 VGPR / 2,080 SASS / 56.4%` 占用，硬塞内联 VBAO 或 `2×2` Quad-Share 均引发 `+1.12–2.09 ms` 宿主持税与发散回退。因此 **正式废除“VBAO 必须 0 独立 Pass 硬塞进 97 VGPR Pass 2B”的教条，并立下硬禁令：后续 `H2` / `H/M7` 等卡片严禁再往 `97 VGPR` Pass 2B 硬塞重计算循环**。
   - **V2 正式定型契约**：AO 开启时运行 **`1` 个超薄半分辨率独立 Compute Pass（`Opaque deferred/VBAO half-res`，`<= 56 VGPR`、`0 B spill`、`1,024 B` `16×16` 线性深度 LDS、剥离 `closure_pool` 零清漆 VGPR 税、内循环 0 次 `inverseSqrt` 有理角映射 + 固定 4 步展开 + 帧间 `2×2` Checkerboard 抖动，RTX 2060 SUPER 正常 Boost `<= 0.18–0.20 ms`）**，输出 `8 B/px` `rg32uint`；Pass 2B 在既有 `6×6` LDS 预取块中仅加 `288 B` `wg_vbao_half`（`0` 新增屏障），并在 Phase 2 直接复用 `deferred_upsample_half_gi` 已经算好的半分辨率平面距离 + 法线双边权重（**Pass 2B 增量 `<= 0.03 ms`、`0` 额外 VGPR**）；**AO 关闭时严格释放半分辨率 Pass 与 `rg32uint` 工作缓存至 `0 Pass / 0 B`（`zero-tax` 核验 `"VBAO"` owner 归零）**。
     - **薄件透光区间置位**：每个近场深度样本（半径 `< 0.35 m`）同时计算前表面角与自适应厚度限制背表面角偏移（$\tau = \min(0.012 + 0.035 z, 0.08\text{ m})$），通过快速有理单调角映射直接置位 32-bit 扇区掩码，仅遮挡真实厚度角区间（`3 cm` 薄管无无限厚黑墙），由单周期 `countOneBits(~mask)` 导出 $V_{\text{bitmask},\lt 0.35}$ 与弯曲法线 $\mathbf{n}_{\text{bent}}$；
     - **零重叠条件区间分裂多跳比值估计器（消除 `[0.15, 0.35 m]` `-14.3%` 二次压暗）**：屏幕探针在 `half_gi` 顺带记录探针自身已解析的近距（$t \lt 0.35\text{ m}$）命中可见度均值 $\widetilde{V}_{\text{probe},\lt 0.35}$，令 Jimenez 多跳函数 $AO_{\text{mb}}(V, \rho) = \frac{V}{\mathbf{1} - \rho(1 - V)}$，延迟漫射间接光仅乘**亚探针未解析残差比**：
       $$W_{\text{micro}}(\rho) = \min\!\left(\mathbf{1.0},\; \frac{AO_{\text{mb}}\bigl(V_{\text{bitmask},\lt 0.35},\, \rho\bigr)}{\max\bigl(AO_{\text{mb}}(\widetilde{V}_{\text{probe},\lt 0.35},\, \rho),\, 0.15\bigr)}\right)$$
       对 `< 4 cm` 微接触缝（$\widetilde{V}_{\text{probe},\lt 0.35} = 1$）完整还原 $AO_{\text{mb}}$；对 `0.25 m` 探针已解析墙角分子分母抵消得 **`1.000`**；在 $\rho = 1$ 封闭白炉腔体内恒为 **`1.000`**；
     - **`Bitmask-GGX` 方向性镜面锥遮蔽（闭合第 9 项现象 `specular-occlusion`）**：废除 `opaque_deferred_lighting.ts:4708` 无方向标量 `Lagarde` 分支；直接将主/清漆反射向量与粗糙度锥角映射为 32 位扇区掩码 $B_{\text{ggx}}(\mathbf{r}, r)$，以 6 条位指令计算 `SO_bitmask = f32(countOneBits(~B_occ & B_ggx)) / f32(max(countOneBits(B_ggx), 1u))`。同批提交**彻底退役 `ContactAoPass` 并删除 7 个 `XeGtao*` 死 Pass 文件（保留并迁出 4 个共用 ABI/数学/噪声辅助文件）**。

### 6.3 `USGRF` + `3-Pass TSR v2` 双卡硬件 Roofline 与显存总账

以下账本基于 Turing 物理峰值（GTX 1650 Ti `192 GB/s`、`3.072 FP32 TFLOPS`、`96 GTex/s`；RTX 2060 SUPER `448 GB/s`、`7.181 FP32 TFLOPS`、`224 GTex/s`）与 `R0b/A3` 实测基线校准，对比现役 `c7b279e9`、两套被淘汰的外部激进架构与定型 **`USGRF`**（`1.0×` 物理判定模式及 `0.67× → 1.0×` 生产超分模式）：

| 子系统（`1920×1080` 输出） | 现役 `c7b279e9`（`1.0×`）1650 Ti / 2060S | 纯 `3D Split RC` 候选（`0.67×`，否决） | 逐像素软件 `ReSTIR GI` 候选（`0.67×`，否决） | **`USGRF` @ `1.0×` 物理判定档** 1650 Ti / 2060S | **`USGRF` @ `0.67× → 1.0×` 生产档** 1650 Ti / 2060S（物理 `T_floor`） |
|---|---|---|---|---|---|
| 动态天空 + 3 级云 BSM + `64×64×16` 云光照体 + `CloudView` + 0 帧 `SkyCloudField` + `FogView (LocalGI, V_sky)`（删 `LightShaftsPass`） | `2.62 / 1.01 ms`（`26.1 MiB`，无云 GI + 6–12 帧闪电鬼影 + 室内雾漏光） | `1.35 ms` | `1.35 ms` | **`1.42 / 0.55 ms`**（`26.5 MiB`） | **`0.92 / 0.36 ms`**（`T_floor = 0.27 ms`，`21.2 MiB`） |
| 世界缓存与远场 SDF（`SHaRC 2.0` 活跃压实双窗 + `L0/L1/L2 ±161 m` SDF + `512²` 天气空间场） | `2.36 / 0.91 ms`（`34.0 MiB`，`262k` 全表扫 `119` 帧滞后） | `11.40 ms`（`78.5 MiB`，`49–280` 帧滞后） | `1.10 ms`（`38.0 MiB`） | **`0.82 / 0.32 ms`**（`39.5 MiB`，`T_95% = 1` 帧） | **`0.76 / 0.30 ms`**（`T_floor = 0.21 ms`，`39.5 MiB`） |
| `Merged-CWBVH-8`（含 4 三角微叶子）+ 屏幕探针（`octFiltered` 解耦）+ 超薄半分辨率 `32-bit VBAO` Pass（退役 `ContactAoPass`） | `3.96 / 1.52 ms`（`22.1 MiB`，含 `ContactAO 0.48 ms`） | `0.45 ms` | `6.80 ms`（`42.0 MiB`，墙角空间腐蚀） | **`1.18 / 0.46 ms`**（`24.2 MiB`，含半屏 `VBAO <= 0.20 ms` + Pass 2B 复用 `<= 0.03 ms`） | **`0.66 / 0.26 ms`**（`T_floor = 0.19 ms`，`13.6 MiB`，含 BVH `0.22` + 探针/半屏 `VBAO <= 0.10 ms`） |
| `HybridReflectionsRuntime`（`64-Bin` 解耦遍历/`4C` 着色 + 双瓣清漆分治 + `κ` 曲率速度 `R9`） | `5.65 / 2.16 ms`（`38.0 MiB`，无序 SIMT 发散 + `109 VGPR` 卡 `5.28 ms`） | `1.90 ms` | `1.95 ms` | **`0.94 / 0.36 ms`**（`17.8 MiB`） | **`0.47 / 0.19 ms`**（`T_floor = 0.14 ms`，`9.4 MiB`） |
| 时域重建（`1.0×` `NativeTaa` v2 / `0.67×` 3-Pass `Native TSR v2`） | `0.80 / 0.30 ms`（`35.2 MiB`，`Q12 -4.3%` 暗化） | `1.55 ms` | `1.55 ms` | **`1.28 / 0.50 ms`**（`27.6 MiB`，无偏线性膝点） | **`1.45 / 0.56 ms`**（`T_floor = 0.42 ms` 热 / `0.50 ms` 冷，`31.6 MiB` 净关联增量） |
| **天空+云雾+GI+反射+AO+超分子系统合计** | **`15.39 / 5.90 ms`**（`155.4 MiB`，`η = 15.8%`） | `16.65 ms`（`195.5 MiB`） | `12.75 ms`（`163.5 MiB`） | **`5.64 / 2.19 ms`**（`131.6 MiB`，`η = 28.4%`） | **`4.27 / 1.67 ms`**（`T_floor = 1.23 ms`，**`113.5 MiB`，省 `-41.9 MiB`，`η = 28.9%`**） |
| **加上主可见性 + VSM + ReSTIR DI + Present 整帧总耗时（等效吞吐）** | **`22.25 ms`（`44.9 FPS`）/ `8.84 ms`（`113.1 FPS`）** | `20.40 ms`（`49.0 FPS`） | `16.50 ms`（`60.6 FPS`） | **`11.84 ms`（`84.5 FPS`）/ `4.85 ms`（`206.1 FPS`）** | **`7.72 ms`（`129.5 FPS`）/ `3.15 ms`（`317.3 FPS`）** |

> **叠加校准版 `V2-H2-Ultra`（§6.4）后的整帧与显存增量净收益**：按诚实 Turing 实卡 Roofline 效率（`η ≈ 35%–52%`）口径，在 `1080p` 输出（`0.67×` 内部 `1286×724`）下，太阳三段混合追踪 + 后验方差椭圆 `SIGMA-Pyramid` 在 1650 Ti 实估 **`~0.48–0.62 ms`**（2060S `~0.21–0.28 ms`，替换现役 `PCSS + BendSSS ≈ 0.75 ms` 且彻底消除草海失影、代理凹槽自遮挡与 `N=2` 切帧崩塌）；`16–128` 混合阴影/矩形面光由 `15–17 ms` ReSTIR Mode B 断崖压至 **`~0.75–1.15 ms`**（2060S `~0.32–0.50 ms`）；`91 万` 面风动松林 VSM 光栅由 `8.454 ms` 压至 **`~1.4–1.8 ms`**（稳态静态帧 `0.00 ms`）；全阴影与多光解调显存在 `4 GiB` 默认 `4096²` 单池下由 `179.12 MiB` 压至 **`99.91–111.73 MiB`**（实打实净省 **`-67.4 ~ -79.2 MiB`**，`-38%..-44%`，`GpuVramGovernor` 应急 `2048×4096` 档再省 `-32 MiB`），在 `8 GiB` 下由 `615.42 MiB` 压至 **`145.50 MiB`**（净省 **`-469.9 MiB` / `-76.4%`**）。

### 6.4 `VSM 2.0` 底层光栅、混合半影光追阴影与自适应 MegaLights（`H2` 阴影终局设计）

**校准版 `V2-H2-Ultra` 插入边界与校准说明。** 本节在初版 `H2` 草案基础上，结合现役阴影/光照/植被/透明全量源码逐行复核，吸收了独立 Dawn WebGPU 离线原型预研暴露的 5 项真实物理与工程缺口（简化 BVH/WPO/无实例草海断链、每簇 `2-bit` 对松针跳过率 `0%`、`SMRT` 未膨胀 `ReceiverMask` 切影、太阳 `1-SPP` 二次卷积与 `N=2` 失遮挡、UE 5.8 `LTC × 标量影` 柱后高光穿透与嵌顶灯壳 `ray_end_bias`），同时**严格剔除了不符合 `AGENTS.md` 物理通用性与诚实立账铁律的项**（严禁在 `CWBVH-8` 内为特定圆柱玻璃测试夹具硬编码解析半径焦散特判；修正原草案漏算 `4×–6×` 的历史/解调显存与虚高 `η = 0.78` Roofline；修补 `FrameProgramLowering.ts:2033, 2056` `groundCoverDepth` 与 `currentHzb` 脱离的 FrameGraph 依赖坑；`4 GiB` 默认保住 `4096²` 单池防 Local VSM 槽位饥饿）。**`H2` 精准排入 `H/M5`（`Merged-CWBVH-8`）之后、`I/M6`（Froxel 体积雾与透明玻璃消费）之前一次切换落地。**

#### 1. 现役源码与初代 `H2` 草案的七大实证缺口（逐行代码真相）
1. **`72×72` 非 2 的幂物理槽失配 Turing Z-Cull + 双倍整张静态 Atlas 与 `32 B/px` ReSTIR 水库吞噬显存**（`gpu/GpuVsmProjectionAbi.ts:3-4`、`render/vsm/VsmResources.ts:300-324`、`render/lighting/OpaqueDeferredLightingPass.ts:1262-1366`）：`VSM_PAGE_SIZE = 64, VSM_BORDER = 4` 使单槽 `72×72`（`4096²` 仅容 `3,136` 槽 = `76.6%` 利用率）横跨 Turing `16×16/32×32` Z-Cull 瓦片并抬升 `1.266×` 跨页三角发生量；`ensureStaticAtlas()` 遇风动 WPO 植被即克隆第二张整尺寸 `depth32float`（`+64 / +256 MiB`），叠加 ReSTIR Mode B `48 B/px`（`32 B/px` 双水库 + `16 B/px` `megaDiff/megaSpec` 解调纹理 = `42.62 MiB @ 0.67× / 94.92 MiB @ 1.0×`），使阴影+多光常驻高达 **`179.12 MiB`（`4 GiB` `0.67×`）** / **`615.42 MiB`（`8 GiB` `1.0×`）**。
2. **`GiSceneLease` 简化刚体 BVH 与主视微网格失配、WPO 风影冻结、`21.5 万` 无实例草海失影及 `groundCoverDepth` 脱离 `currentHzb`**（`render/gi/GiSceneLease.ts:60`、`render/foliage/GroundCoverPass.ts:145-157`、`shaders/vsm/vsm_receiver_demand.ts:177`、`render/program/FrameProgramLowering.ts:2033, 2056, 3644`）：`FINE_ERROR_LADDER = [0, 0.01, 0.03, 0.08, 0.25]` 使 `CWBVH` 承载静息简化代理网格（无 `foliage_wind.ts` WPO 位移），且通道 B 程序化草叶不进 `GpuScene/BVH/VSM`（`:177` 跳过 `raw_id >= NATIVE_TEMPORAL_GROUND_COVER_SENTINEL`）；同时 **`FrameProgramLowering.ts:3644` 的 `currentHzb` 仅从不含草叶的主表面 `result.frame.depth` 构建，草叶深度单独写入 `:2033` `groundCoverDepth`（这正是 `:2056` `BendSSS` 读取 `groundCoverDepth ?? result.frame.depth` 的原因）**。若直接退役 `BendSSS` 且只读 `CWBVH` 或 pre-GroundCover `currentHzb`，近场必现代理凹槽自遮挡黑斑、WPO 风影冻结与草海接触影全失。
3. **每簇 `2-bit` 对稀疏针叶失效、`receiver_minimum_depth` 槽冲突与未膨胀 `8×4 ReceiverMask` 裁切 `SMRT` 斜射树冠**（`shaders/vsm/vsm_geometry.ts:174-187, 239-255`、`shaders/vsm/vsm_receiver_demand.ts:141, 200, 317`、`shaders/shadow_meshlet_bounds.ts:92`）：`polyhaven_pine_fir_forest`（`910,049` 三角、针叶实度 `~6.4%`、`needle-backlight` VSM 耗 `8.454 ms`）每个 `64`-tri 簇均跨针叶与空隙，每簇 `2-bit` 跳过率趋近 `0%`；`vsm_receiver_demand.ts:141, 200` 与 `:317` 均将 `bitcast<u32>(blur)` 覆写入 `receiver_minimum_depth`；`shadow_meshlet_bounds.ts:92` 的 `vec2u(0u)` 未存 `light_z` AABB；且未按 `SMRT` 逆光搜索半径膨胀 `8×4 ReceiverMask` 会把位于屏幕接收面邻侧的斜射投射树冠页误剔空。
4. **太阳默认非接触硬化、PCSS `6 px` 硬锁、`1-SPP` 二次卷积过糊与 `N=2` 切帧失遮挡崩塌**（`render/vsm/VsmSettings.ts:66`、`shaders/vsm/vsm_sampling.ts:75, 498, 570`）：现役默认 `stable-pcf` 零接触硬化，`soft-pcss` 对 `level >= 2` 退回 PCF 且滤波核锁死 `<= 6` 纹素；改用 `1-SPP STBN` 太阳盘射线后，输入已含完整物理半影方差 $\Sigma_{\text{sun}}$，无后验方差/样本数门控的宽核会二次卷积成 $2\Sigma_{\text{sun}}$，而未做同平面最小 `hitDist` 膨胀的传统 `2-Pass 3×3 FFX_DNSR` 在 `5°` 太阳 `N=2` 切镜/强风失遮挡窗下外缘噪点骤增无法过 `FLIP <= 0.05` 红线。
5. **矩形面积光单面 `158°` 针孔冒充、嵌顶灯罩 `ray_end_bias` 撞黑、UE 5.8 预积分高光柱后穿透与 `9+` 灯 `15–17 ms` ReSTIR 悬崖**（`render/vsm/LocalVsmDirector.ts:185, 209-217`、`render/lighting/OpaqueDeferredLightingPass.ts:2401-2411`、`shaders/restir_di.ts:34-43`）：现役跳过所有双面 `RectAreaLight`，单面仅用 `158°` 针孔 Spot + 伪半径近似；`CWBVH` 射线若漏掉 `ray_end_bias`（对应旧 `LocalVsmDirector.ts:209` `near = 0.08 m`）会撞嵌顶灯罩死黑；若直接照搬 UE 5.8 `MegaLights` 的 `LTC_spec × 标量可见度`，高光泽地面被实心方柱挡住镜面带而漫射灯翼仍可见时会穿透方柱漏出高光；且 `admitted > 8` 强切全分 ReSTIR Mode B 导致 1650 Ti 飙至 `15–17 ms`（`castShadow=false` 亦达 `12.23 ms`）。
6. **阴影管线全跳 `Transparent` 致 `glass` 透明体零阴影，且局部/面积光迁入屏幕空间后 `FogView` 与 `NativeTransparency` 失影**（`shaders/shadow_meshlet_bounds.ts:54`、`shaders/vsm/vsm_geometry.ts:275`、`shaders/atmosphere/volumetric_fog.ts:167, 503`、`render/surface/NativeTransparency.ts`）：现役无条件跳过 `GPU_INSTANCE_FLAGS.Transparent`（`glass` 机位全漏光），且屏幕空间随机阴影无法驱动 `shafts` 三维体素雾与前向透明玻璃直接光遮挡。
7. **极端风场/切镜脏页突发缺单帧页数软上限**：除三角发生量预算外，缺少类似 UE 5.7 `DeferredInvalidationBudget` 的按距离优先单帧重光栅页数上限（`<= 48` 页/帧）以锁死 `P2` 尾延迟。

#### 2. 校准版 `V2-H2-Ultra` 四大核心支柱与精确物理方程

1. **支柱 1 · `0–25 cm` 屏幕深度预步进（读 `groundCoverDepth`）+ 动态 WPO 并集 + 后验方差椭圆 `SIGMA-Pyramid`**：
   - **三段无死角太阳可见性求值**：
     - ① **前 `0–25 cm`（`6` 步全分辨率 `groundCoverDepth ?? result.frame.depth` 线性深度预步进）**：**直接绑定包含 `21.5 万` 根程序化草叶的 `groundCoverDepth`（绕开不含草叶的 pre-GroundCover `currentHzb`）**，原生捕获草海接触影与主视微网格精细接触缝，并在射线进入 `CWBVH` 前将起点抬离表面以跨过 `GiSceneLease` `3–8 cm` 简化代理凹槽自遮挡；同步让 `GroundCoverShade`（`FrameProgramLowering.ts:2366`）消费新太阳阴影结果，**安全彻底退役 `BendScreenSpaceShadowsPass`（Scope `334`）**。
     - ② **近中场 `0.25–45 m`**：先由 `8×4` 瓦片分类器读 VSM `8×8 Min/Max` 块（叠 `< 15 cm` `HAS_THIN_CASTER` 强制保底）短路 `70%–80%` 纯亮/纯黑像素；活跃瓦片按 `STBN` 蓝噪发射 `1-SPP` 太阳盘相干射线进 `Merged-CWBVH-8`（对 `AlphaTest` 走稀疏 `N=3 SW-OMM`，背向面沿 $-\mathbf{N}_g$ 偏置防薄叶自咬，对 `Transparent` 网格按真实入/出射法线累乘双界面菲涅尔+Beer-Lambert 有色透射 $\mathbf{T}_{\text{rgb}}$），并与活跃 WPO 树冠的 `VSM 2.0` 动态槽 `6` 步 `SMRT` 取遮挡并集（保持树影随风实时摆动）。
     - ③ **远场 `45 m–2 km`**：`[39 m, 45 m]` 蓝噪混切至 `VSM 2.0` `6` 步 `SMRT`（统一输出米制 `blocker_dist_m`）并叠乘 `16 m` 云 BSM。
   - **后验伯努利方差门控地表椭圆 `SIGMA-Pyramid` + `1080p` 接触直通（零闭源 NRD 代码）**：
     - 先做 `9×9` 同平面最小遮挡距 $d_{\text{hit}}$ 膨胀（补齐半影外缘亮像素 `hitDist = +inf` 断崖）与 `5×5` 半影跨度 $\Delta v_{5\times 5} = v_{\max} - v_{\min}$ 检测。全亮/全黑区（$\Delta v_{5\times 5} < 10^{-3}$）与极窄接触缝（地表长轴 $r_\parallel \le 1.35\text{ px}$）**`0` 空间抽头直通 `1080p` `TSR v2`**；
     - 活跃半影区构建 `3` 级主平面主导双边下采样金字塔（防止立柱亮顶污染地面粗 Mip），沿投影太阳方位轴 $\mathbf{e}_\parallel$ 拉伸 $r_\parallel = r_\perp / \max(\mathbf{n}\cdot\mathbf{l}_0, 0.18)$（$r_\perp = d_{\text{hit}}\tan\theta_{\text{sun}} / \text{pxSize}$），并将椭圆高斯核约束为仅弥合 $N_{\text{eff}}$ 帧 `STBN` 采样间距的后验带宽：
       $$\sigma_{\parallel,\perp} = \operatorname{clamp}\!\left(r_{\parallel,\perp} \cdot \frac{0.62}{N_{\text{eff}}^{0.58}} \sqrt{\operatorname{clamp}\big(4\bar{v}(1-\bar{v}) + 0.12\,\Delta v_{5\times 5},\; 0.04,\; 1.0\big)},\; 0.50,\; 48.0\right)$$
       当 $N_{\text{eff}} = 1..2$（切镜/强风失遮挡）自动启用多级椭圆金字塔平滑宽半影噪点；稳态 $N_{\text{eff}} = 8$ 时按伯努利标准差 $\sqrt{\bar{v}(1-\bar{v})}$ 自动收敛归零，杜绝二次卷积过糊。

2. **支柱 2 · Heitz `GGX VNDF` 分瓣比值估计器 + 瓦片加权 CDF 多光解调（攻克 UE 5.8 高光漏光并退役 `32 B/px` ReSTIR 水库）**：
   - **三路物理分流**：① `castShadow == false` 局部光剥离走分簇解析直算（`32` 盏 `< 0.10 ms`，零阴影与降噪税）；② 静态配额内点/聚光保留 **Selected-Light 缓存 Local VSM**（稳态光栅 `0.00 ms`，零噪点）；③ **单/双面 `RectAreaLight`、球/管面光、高频动灯与 `>64` 溢出阴影灯** 彻底废除 `LocalVsmDirector` `158°` 针孔假面光与 `32 B/px` ReSTIR Mode B 全屏水库（省 `-28.41 MiB @ 0.67× / -63.28 MiB @ 1.0×`），改用 **`8×8` 瓦片重要度加权光源 CDF + `4×1` 灯面子区可见掩码 + Heitz, Hill & McGuire（i3D 2018 / JCGT 2018）分瓣无偏比值估计器**：
     $$L_{\text{area}}(\mathbf{x}, \omega_o) = L_{\text{unocc,diff}}^{\text{exact}}(\mathbf{x}) \cdot \frac{\sum w_{d,i} V_i}{\sum w_{d,i}} + L_{\text{unocc,spec}}^{\text{exact}}(\mathbf{x}, \omega_o) \cdot \frac{\sum w_{s,j} V_j}{\sum w_{s,j}}$$
   - **零废射线 `<= 0.5 ray/px/frame` 预算、嵌顶防撞与百灯可扩展性**：所有局部阴影射线强制带 `t_max = dist - ray_end_bias`（默认 `0.08 m`，对齐 `LocalVsmDirector.ts:209` 避开嵌顶灯壳）。在 `0.5 ray/px/frame` 棋盘格激活像素上：
     - **单/少盏重叠面光**：奇偶帧交替尝试 **精确 `GGX VNDF` 反射射线**（$\mathbf{H} \sim \text{VNDF}(\mathbf{V}, \alpha),\; \mathbf{L}_s = \operatorname{reflect}(-\mathbf{V}, \mathbf{H})$）与 **`4×1` 子掩码漫反射射线**；因 `VNDF` 立体角 PDF 与微表面分子中的 $D(\mathbf{H})$ 解析相消，高光比值权重严格有界于 $w_s = F(\mathbf{V}\cdot\mathbf{H})\frac{G_2(\mathbf{V},\mathbf{L}_s)}{G_1(\mathbf{V})} \in [0, 1]$，彻底压零柱后镜面穿透；若 $\mathbf{L}_s$ 未命中灯面则零废射线回退采样漫反射；
     - **多灯叠加（`16–256` 盏混合动/面光）**：由 `8×8` 瓦片能量加权 CDF 抽样候选灯并保留 **`16 B/px` 解调漫射 + 镜面双通道（`2 × rgba16float`）时空降噪（`ReBLUR-lite`）**，既免除 `32 B/px` ReSTIR 水库与 `15–17 ms` 悬崖，又保证百灯多色重叠边界不炸选灯方差。

3. **支柱 3 · `VSM 2.0` 无边距单池 + `SMRT` 包络膨胀三级剔除 + 稀疏索引 `N=3` `SW-OMM` + `DeferredInvalidationBudget`**：
   - **`64×64` 无边距单池（默认 `4096²` 保足额 Local VSM 槽 + `GpuVramGovernor` 应急降档）**：`VSM_BORDER: 4 → 0` 对齐 Turing `16×16/32×32` Z-Cull 瓦片（`4096²` `3,136 → 4,096` 槽 `+30.6%`）；废除 `VsmResources.ts:300` 第二张整尺寸 `_staticAtlasDepth`，纯静态页仅占 1 槽、活跃风动叠加页按需在同池配对 `composite_slot`（拷贝 `<= 0.044 ms`）。**为避免在 `-1.58` MIP 偏置 + `SMRT` 膨胀 + 室内多灯下触发 Local VSM 槽位饥饿（`GpuLocalVsmAbi.ts:143` `< 3000` 槽会将 Local 槽从 `1,024` 砍至 `256`），`4 GiB` 与 `8 GiB` 标准档均默认采用正方形 `4096²` 单池（`4,096` 槽 = `64 MiB`，零非正方形 ABI 破坏；`8 GiB` 超远距场景可选显式 `8192² = 256 MiB` 单池，`4 GiB` 仅在 `GpuVramGovernor` 高压应急档允许降为 `2048×4096 = 32 MiB`）**。同步新增 **`DeferredInvalidationBudget <= 48` 页/帧**（按相机距离排序优先重绘近场脏页，超限静态页保活旧槽 1–2 帧）联合 D 卡三角发生量预算锁死 `P2` 尾延迟。
   - **零切影 `SMRT` 包络膨胀 `8×4 ReceiverMask` 与 `ShadowMeshletBounds` 前置三级剔除（`5 <= 15` 绑定）**：拆分 `vsm_receiver_demand.ts:200, 317` 槽冲突（独立存真实逆光深度 `receiver_min_rz` 与 `pcss_blur`）并补齐 `shadow_meshlet_bounds.ts:92` `light_z` AABB；栅格化前以 `1`-WG 跨页位运算按 `SMRT` 最大逆光搜索包络膨胀 `8×4 ReceiverMask`；合包单一 `vsm_cull_aux`（Timberdoodle 6 级 `2-bit` `HPB` `13.36 KiB` + 膨胀 `8×4 ReceiverMask` `160 KiB` + `8×8` 保守 `Min/Max` `PageHZB` `1.00 MiB`）前置进仅占 `4` storage 绑定的 `ShadowMeshletBounds`（总 `5 <= 15` 绑定，零越界），一次性执行 `HPB + 膨胀掩码 + caster_max_rz >= page_receiver_min_rz + 静态槽 PageHZB` 三级剔除。
   - **稀疏索引 `N=3`（`64` 等面积重心子三角）`SW-OMM`**：以 `7` 条无分支重心 ALU 映射 `64` 微三角（`2-bit/tri` 头 + 仅 `Mixed` 三角 `16 B` 载荷，松林均摊 `~9.1 B/tri = 8.27 MiB`，纯不透明场景 `0 B`）；纯实子块在 VSM 直通 `24.8` SW `atomicMax` 软光栅，在 `CWBVH` 阴影射线中跳过 `> 80%` `VT` Alpha 采样，将 `needle-backlight` 风动密林 VSM 光栅由 `8.454 ms` 压至 **`<= 1.8 ms`**。

4. **支柱 4 · 通用网格有色透明透射阴影 + `64×36×32` 共享体素/透明阴影体 + 屏外 GI 对齐（严禁几何原语特判）**：
   - **通用 `Transparent` 网格有色透射阴影（零原语特判）**：解除 `shadow_meshlet_bounds.ts:54` 对携带光学吸收材质的透明实例盲跳过；在 `Merged-CWBVH-8` 阴影射线穿过任意 `Transparent` 三角网格时，按**真实命中几何法线**与材质通用 `(ior, sigma_a)` 计算双界面菲涅尔与 Beer-Lambert RGB 有色吸收透射 $\mathbf{T}_{\text{rgb}} = (1-F_1)(1-F_2)\exp(-\boldsymbol{\sigma}_a d_{\text{seg}})$（其中 $d_{\text{seg}}$ 来自真实入/出射三角交点间距或薄板厚度，**严禁在 `CWBVH-8` 热循环内硬编码竖直圆柱半径 $R$ 解析求根等特定测试夹具特判**，守住遍历核 `<= 44 VGPR` 与任意网格通用性；面向任意弯曲实体玻璃的折射焦散统一由 **Card I/M6** 独立按需焦散通道负责，无折射投射体时严格 `0 Pass / 0 B`）。
   - **`64×36×32`（双缓冲 `1.13 MiB`）共享体素雾与前向透明阴影体**：以 `0.5 ray/froxel` 时域复用综合短程 `CWBVH`（含通用玻璃有色透射 $\mathbf{T}_{\text{rgb}}$）+ `VSM 2.0` + `16 m` 云 BSM 填入 `64×36×32 rgba16float` 视锥网格（`0 B` 关态），直接移交 `I/M6` `FogView`（驱动 `shafts` 有色透射光柱与动/面光体积遮挡）和 `NativeTransparency`（驱动 `glass` 前向透明直接光阴影）三线性采样。
   - **屏外阴影一致性**：`SHaRC 2.0` 世界缓存与 `HybridReflections` 二次命中太阳可见性优先 1-tap 查 `VSM 2.0`，未覆盖或薄件区补发 `Merged-CWBVH-8` 短射线，再远退 `L2 ±161 m` SDF。

#### 3. 独立离线原型预研参考（设计证伪依据，非仓内 L2 引擎收据）

以下为架构定型前在仓外独立 Dawn WebGPU 合成原型（单面光柱遮挡、单松针镂空卡、单斜射庭院、`37.84 ppd LDR-FLIP` 对标 `2048–4096 spp` 蒙特卡洛参考）取得的定量证伪结论，用于淘汰次优候选并设定 H2 实机退出目标；**正式引擎收据须待 H2 落地后在仓内 `pg-lighting-parity`、`polyhaven_pine_fir_forest` 与 `60 FPS` Cycles 序列上实机签收**：

| 离线原型证伪项（独立合成测试） | 被证伪的旧路线 / 行业近似 | 定型升级机制（原型实测参考） | 对 H2 实产设计的定型意义 |
|---|---|---|---|
| **太阳 `0.53°/3°/5°` 稳态与 `5° N=2` 切帧** | 现役 `6 px` PCSS（`5° FLIP 0.27`）；无 `hitDist` 膨胀 `FFX_DNSR`（`N=2 FLIP 0.0613` 失败） | `9×9` 同平面 `min-hitDist` 膨胀 + 后验方差椭圆 `SIGMA-Pyramid` + `1080p` 接触直通（原型 `0.53°/3°/5°/N=2` `FLIP 0.0056 / 0.0189 / 0.0174 / 0.0310`） | 确立后验伯努利方差门控与 `1080p` 接触直通，根治二次卷积过糊与切帧噪点 |
| **嵌顶 `3.6×0.32 m` 面光 + `r=0.085` 柱后高光** | 单面针孔（`0.2017`）；无 `end_bias` 撞灯壳（`0.1706`）；UE 5.8 `LTC × 标量影`（柱后高光漏光 `0.0994` 失败） | `ray_end_bias = 0.08 m` + Heitz `GGX VNDF` 反射 / `4×1` 漫射分瓣比值估计（`0.5 ray/px` 原型 `FLIP 0.0449`） | 确立分瓣比值估计消除高光穿透，并补充瓦片 CDF + 解调降噪支撑 `16–256` 多灯 |
| **松针镂空微掩码（`6.37%` 实度）** | 每 `64`-tri 簇 `2-bit`（跳过率 **`0.00%`**） | 稀疏索引 `N=3`（`64` 重心子三角）`SW-OMM`（原型跳过率 **`86.58%`**，均摊 `9.09 B/tri`） | 取代初版 H2 的每簇 `2-bit`，正式纳入 G.5 V5 统一重烘 |
| **近场代理凹槽 / WPO 风影 / 无实例草海** | 直接退役 `BendSSS` 仅跑静态简化 `CWBVH`（黑斑/风影冻结/丢草影） | `0–25 cm` `groundCoverDepth` 屏幕深度预步进 + 动态 WPO `VSM SMRT` 并集（原型伪影归零） | 堵死退役 `BendSSS` 前置漏洞，并按 `FrameProgramLowering.ts:2033` 显式绑定 `groundCoverDepth` |
| **`8×4 ReceiverMask` × `SMRT` 斜射树冠** | 未膨胀掩码（斜射树冠漏影 `2.97%`） | `1`-WG `SMRT` 搜索包络位膨胀（原型 `0 px` 切影 + `72.85%` 动态簇剔除） | 纳入 H2.2 `ShadowMeshletBounds` 前置三级剔除 |

#### 4. 跨卡接口契约（`G → H/M5 → H2 → I/M6`）、诚实 Turing Roofline 成本卡与精确显存立账

1. **零返工跨卡 ABI 移交契约（严守 `maxStorageBuffersPerShaderStage <= 15` 与 `0 B` spill）**：
   - **`Card G`（`G.5` 随 V5 统一重烘移交）**：`MeshSdfMask.cpp` / V5 资产烘焙器对 `AlphaTest` 植被输出 `ommTriHeader2Bit`（`0.25 B/tri`）与紧凑 `ommMixedBlocksN3`（`16 B × N_mixed`，不透明网格 `0 B`）；`CanonicalMaterial` 统一暴露透明材质通用 `(ior, sigma_a)` 供双界面有色阴影复用。
   - **`Card H / M5` 移交**：`Merged-CWBVH-8` 实例掩码区分 `OPAQUE | ALPHA_OMM | TRANSPARENT_TINT`，向 `H2` 暴露支持 `[t_min, dist - ray_end_bias]` 区间裁剪、背向面 $-\mathbf{N}_g$ 偏置、稀疏 `N=3 SW-OMM` 重心查表及通用双界面菲涅尔/Beer RGB 透射累乘的短程阴影入口（`<= 44 VGPR`、`<= 2.0 KiB` LDS、`0 B` spill）。
   - **`Card H2 → Card I / M6` 移交**：`H2` 每帧输出无边距单池 `VSM 2.0` 与 `64×36×32 rgba16float`（`1.13 MiB`）共享有色阴影体，交 `FogView` 与 `NativeTransparency` 三线性直采；**任意弯曲实体玻璃的通用折射焦散归 `I/M6` 独立按需通道实现（无折射玻璃时 `0 Pass / 0 B`）**。

2. **诚实 Turing 双卡硬件 Roofline 预算卡（`1920×1080` 输出，`0.67×` 内部 `1286×724`，按实卡合理效率 `η ≈ 35%–52%` 口径，与 H2 退出门禁严格一致）**：

| `V2-H2-Ultra` 生产管线阶段（`@workgroup_size(64)`，`lmem spill == 0`） | 受限域与规模 | `1650 Ti` `T_floor` / 实估目标（`η`） | `2060S` 实估目标 | 峰值寄存器 / LDS |
|---|---|---|---|---|
| **1 · `VSM 2.0` `8×4 ReceiverMask` + `receiver_min_rz` + `1`-WG `SMRT` 膨胀** | `BW`（`~8 MB`） | `0.042 ms` / **`0.08–0.10 ms`**（`42%–52%`） | **`0.04 ms`** | `<= 28 VGPR` / `2.0 KiB` |
| **2 · `VSM 2.0` `ShadowMeshletBounds` 三级剔除 + 动态槽光栅（`<= 48` 页/帧）** | 稳态静态 / 中等动态 / `910k` 风动松林 | 静态 **`0.00 ms`** / 中等 **`0.35–0.65 ms`** / 松林 **`1.40–1.80 ms`**（现役 `8.454 ms`） | `0.00 / 0.15–0.28 / 0.60–0.80 ms` | `<= 36 VGPR` / `0 B` spill |
| **3 · 太阳三段追踪（`25cm groundCoverDepth` + `CWBVH/SW-OMM` ∪ WPO `SMRT`）** | `BW/RT`（`~22%–30%` 活跃半影 + 深度预步进） | `0.140 ms` / **`0.30–0.38 ms`**（`37%–47%`） | **`0.13–0.17 ms`** | `<= 44 VGPR` / `2.0 KiB` |
| **4 · 后验方差椭圆 `SIGMA-Pyramid`（`9×9` 膨胀 + 3 级主面 Mip + 接触直通）** | `BW`（`~18 MB` 摊销） | `0.094 ms` / **`0.18–0.24 ms`**（`39%–52%`） | **`0.08–0.11 ms`** | `<= 36 VGPR` / `3.0 KiB` |
| **5 · Heitz `VNDF` 分瓣比值面光/多光 + 瓦片 CDF + 解调漫/镜时空降噪** | `16–128` 混合动/面光（`0.5 ray/px`） | `0.320 ms` / **`0.75–1.15 ms`**（`35%–43%`，现役 `15–17 ms`） | **`0.32–0.50 ms`** | `<= 46 VGPR` / `2.5 KiB` |
| **6 · 共享 `64×36×32` Froxel/OIT 阴影体（`0.5 ray/froxel` 时域复用）** | `BW`（`~4.2 MB`） | `0.022 ms` / **`0.05–0.07 ms`**（`35%–44%`） | **`0.02–0.03 ms`** | `<= 38 VGPR` / `1.5 KiB` |
| **阴影与多光直接照明合计（稳态建筑多光 / 极端 `910k` 风动密林）** | 诚实 Turing `η ≈ 38%–45%` | **稳态 `1.4–2.1 ms` / 密林 `+1.4–1.8 ms` VSM**（对比现役 `8.45 + 15.8 ms` 净胜 `>= 8×`） | **稳态 `0.6–0.9 ms` / 密林 `+0.6–0.8 ms`** | **`<= 46 VGPR` / `<= 3.0 KiB`**（保 `64 KiB` L1） |

3. **精确字节显存立账（按真实像素字节求和，零漏算；关闭态最后 fence 后严格 `0 Pass / 0 B`）**：
   - **`4 GiB` 档（`0.67× = 1286×724`，现役 `179.12 MiB` → 校准版 `99.91–111.73 MiB`，净省 `-67.4 ~ -79.2 MiB` = `-37.6% ~ -44.2%`）**：
     - 现役：双 `4096²` Atlas `128.00` + 元数据 `8.50` + ReSTIR Mode B `42.62`（`32 B/px` 水库 `28.41` + `16 B/px` 解调 `14.21`）= **`179.12 MiB`**。
     - 升级后（默认保 `4096²` 正方形单池防 Local VSM 槽饥饿）：**`4096²` 无边距单池 `64.00` + 元数据与 `vsm_cull_aux` `9.70` + 太阳 `SIGMA-Pyramid`（`r32uint` 双缓冲 + 3 级 Mip `~11 B/px`）`9.77`（有色透明投射体激活时惰性 `+3.55`）+ 多光 `8×8` 瓦片表与 `16 B/px` 解调漫/镜缓冲 `15.31`（退役 `28.41 MiB` ReSTIR 水库）+ `64×36×32` 双缓冲共享阴影体 `1.13` = 纯建筑场景 `99.91 MiB` / 叠加 `910k` 松林稀疏 `N=3 SW-OMM`（`8.27`）与玻璃色槽（`3.55`）= `111.73 MiB`**。当 `GpuVramGovernor` 触发 `4 GiB` 应急高压时可进一步降池至 `2048×4096`（`-32.0 MiB` → **`~68–80 MiB`**）。
   - **`8 GiB` 档（`1.0× = 1920×1080`，现役 `615.42 MiB` → 校准版 `145.50 MiB`，净省 `-469.92 MiB` = `-76.4%`）**：
     - 现役：双 `8192²` Atlas `512.00` + 元数据 `8.50` + ReSTIR Mode B `94.92` = **`615.42 MiB`**。
     - 升级后（标准 `4096²` 单池全场景含松林 OMM 与玻璃色槽）：**`64.00 + 9.70 + 8.27 + 29.66（SIGMA + 色槽）+ 32.74（多光解调 + 瓦片表，退役 63.28 MiB 水库）+ 1.13 = 145.50 MiB`**（显式启用 `8192²` 超远距单池时约 `~341 MiB`，仍净省 `-274 MiB`）。

4. **四项可证伪风险与硬护栏**：
   1. **密林 `CWBVH-8` `any-hit` 发散护栏**：若极端松林使 1650 Ti 太阳追踪超 `0.45 ms`，除稀疏 `N=3 SW-OMM` 外，将高密树冠 `CWBVH` 太阳切分半径收紧至 `25 m` 平滑交回 `VSM 2.0 SMRT`。
   2. **`[39 m, 45 m]` 交接与 `groundCoverDepth` 同步护栏**：`CWBVH` 与 `SMRT` 输出统一米制 `blocker_dist_m` 进同一椭圆 `SIGMA-Pyramid`；巡航视频检验零移动接缝，且 `GroundCover` 场景断言 `0–25 cm` 预步进绑定 `groundCoverDepth`（非 pre-GroundCover `currentHzb`）。
   3. **多灯方差护栏**：`16–128` 盏重叠动态/面积光下若纯 `0.5 ray/px` 瓦片 CDF 出现可见选灯闪烁，仅对前 2 盏主导面光保留分瓣 `VNDF`，其余尾灯走瓦片加权解调 `ReBLUR-lite` 复用，不回退 `32 B/px` ReSTIR 水库。
   4. **对 `H/M5` 独立解耦护栏**：支柱 3（`VSM 2.0` 无边距单池 + `SMRT` 膨胀三级剔除 + `SW-OMM` 软光栅）与 `VSM SMRT + 椭圆 SIGMA` 零依赖 `CWBVH-8`，受限回退时仍可独立交付显存与密林光栅红利。

## 7. C5 · 时域、事件与重建

### 7.1 现役生产路径与源码根因

**生产路由事实。** `FrameProgramLowering.ts:2906` 将 `temporalPolicy === "native"`（`1.0×` 单趟 `NATIVE_TAA_WGSL`）与 `"upscale"`（`<1.0×` 两遍 `NATIVE_TSR_PREPARE_WGSL` `:703` + `NATIVE_TSR_ACCUMULATE_WGSL` `:1004`）统一路由至 `NativeTaaRuntime.ts`；`render/passes/fsr3/Fsr3UpscalerRuntime.ts`（14-Pass AMD FSR 3.1.4 MIT 移植）在生产代码零实例化，仅作验证侧独立对照（`T-SR2`）。`TemporalFabric` 发布抖动和代际，所有 consumer 以实际像素域、jitter、pre-exposure、view ID 和提交 serial 匹配；静态、刚体、WPO、天空、地被、impostor、OIT 与独立透明分别维护 validity。统一速度约定为 `m_j=uv_cur−uv_prev`，`m=m_j−(Jcur/Scur−Jprev/Sprev)`，`uv_history=uv_cur_unjittered−m`，输出网格像素速度为 `m·Sout`；分辨率切换无有效映射时清空对应历史，空图、越界与零速度编码分开。

| 代号 | 定位源码（`c7b279e9`） | 物理与画面后果 |
|---|---|---|
| R1/R2/R3 运动锁崩塌与邻域硬截顶 | `NativeTaaRuntime.ts:649-694, 1251-1287, 1299` | `static_lock` 用 `1 − smoothstep(0.02, 0.25, motion_speed_px)`，速度一过 `0.25` 输出 px/帧即归零：历史被拉回 `3×3` 低分 `box9`（`0.67×` 下跨 `~4.5×4.5` 输出 px），累积上限从 `64` 砍至 `14→4.5→3.5`，且输出 RGB 被 `rgb9_max` 硬截顶，当帧抖动未踩中的 `1 px` 细线与亚像素高光在慢移中周期性断裂闪烁 |
| R12 极端 HDR 高光 `0.9990` 提前截顶 | `NativeTaaRuntime.ts:117, 618, 694, 1226, 1299` | `karis_untonemap`（`:117`）原本支持完整 FP16 上限 `65503.0 / 65504.0`，但 `1.0×` 与 `<1.0×` 出口硬写 `vec3f(0.9990)`（逆映射上限仅 `999.0`），在 `pre_exposure = 1.0` 或强太阳镜面反射（如 `family 4` `4096..8192` 峰值）下直接削掉 `75%–88%` 峰值能量 |
| R10 同实例自遮挡失明 | `NativeTaaRuntime.ts:830, 913-969`；`FinalPixelAbi.ts:348, 353`；`RenderTargets.ts:70` | `inline_classify` 只比对 `previous_identity == curr_id`（`r32uint` 实例 ID），未绑上一帧深度；同一合并网格实例的前景柱遮挡/暴露后墙时 `curr_id == prev_id`，`disocclusion_activity == 0`。同时寄存器中已算出的 `result.expected_depth`（`-prev_view.z`）被丢弃，零拷贝 ping-pong `depthPrevious` 未启用 |
| R11 亚像素距离权重被地板覆盖 | `NativeTaaRuntime.ts:1276-1277` | `sample_contrib = max(raw_contrib, mix(mix(0.20, 0.38, vel_pan), 0.48, vel_decay))` 在运动中强行抬高远离输出像素中心（偏移达 `1.06` 输出 px）的低分插值权重，破坏亚像素相位选择性并导致运动糊化 |
| Q12 凹映射终端暗化与外圈振铃钳制 | `NativeTaaRuntime.ts:111-119, 1024, 1063-1078, 1298-1301` | 空间 `3×3` Lanczos2、5-tap Catmull-Rom 与时域 `mix` 全程在全局凹函数 `clean / (1 + max3(clean))` 域求值（Jensen 不等式 `E[f(X)] < f(E[X])` 叠加非对称裁剪，A2 实测同一静止帧 `taa.input` 比输出亮 `4.3%`）；`:1072-1077` 用跨越 `4×4` 的全部 5 个 tap 钳制 Catmull-Rom，未收紧到中心 `2×2` 纹素，保留负瓣暗边 |
| R6/R8 负偏置不足、相数截断与预设耦合 | `FrameProgramLowering.ts:351, 1536, 3352-3359`；`TemporalJitterController.ts:53`；`RendererConfig.ts:65-72` | `0.67×` 下 `mipBias = log2(0.67) = -0.58`（缺超采样 `-1.0` 偏置，收敛态应至 `-1.58`）；Halton 相数已由 `TSR-a0` 改为 `Math.ceil` 取 `18`；`"balanced"` 将 `renderScale: 0.67` 与粗糙几何 LOD（`sseThreshold: 1.5, motionSseScale: 2`）绑死；Present 单次色调域 RCAS（`0.55`，`SurfacePresentPass.ts:169`）默认仅在超分开启 |
| R4/R9/R5 上游反应度、虚像与独立透明耦合 | `NativeTaaRuntime.ts:870, 1286`；`sssr_temporal.ts:441`；`NativeTransparency.ts:726` | 光泽表面固定高 `reactive` 抬高 `alpha` 下限（R4）；`HybridReflectionsRuntime` 在 H/M7 向 TSR 交付精确几何命中引导的虚像运动候选与反射主导度（R9）；OIT 已通过 `transparentReceiver` 进 TSR，而 `Separate Translucency` 在 TSR 后做去抖动双线性合成（Scope `370`），`<1.0×` 下缺时域超采样（R5） |

**Q12 与 H31 分离归因。** 灰度 `T(x)=x/(1+x)` 下样本以概率 `p` 取 `L`、否则为 `0` 时逆变换为 `pL/(1+L(1−p)) < pL`。除 TSR 自身的全局凹映射与 `0.9990` 截顶外，`PrevLitHistory.ts:106` 的 mip 重加权、`gi_screen_probe.ts:1239` 的 soft knee（渐近 `24`）、`:1419` 亮度上限、`:2308` 最大 tap 处理与 `GiSurfaceCache.ts:781` 在 §6.2 `octFiltered` 天光控制变量解耦剥离高方差天空后，按固定同一输入的单变量实验逐级无偏化。

### 7.2 3-Pass 有状态 Native TSR v2 架构与否决边界

**架构否决边界。**
1. **否决神经 UNet 与重型逐像素 MLP 作为双卡生产主路径**：GTX 1650 Ti（Turing `TU117`，`6.14 FP16 TFLOPS`、`~12.3 INT8 DP4a TOPS`，**无 Tensor Core**）无硬件矩阵单元，且 WebGPU `chromium_experimental_subgroup_matrix` 非标准可移植能力；`0.67×` 下 `~18 GOPs` 级 UNet（如 Arm NSS 4 层网络）或 `1600 MACs/px`（`6.64 GOPs`）内联 MLP 在 `TU117` 上受 `DP4A` 打包与 `>72 VGPR` 寄存器溢出限制，单超分耗时达 `1.2–8+ ms`，直接抵消 `0.67×` 整帧收益。动态分辨率因破坏固定视口清晰度合同被排除。
2. **否决将 `Prepare` 前移至 `NativeSurface` 之后以及雾后 `RT0` 反照率解调**：`GroundCover`、`OpaqueDeferredLightingPass`、`OctahedralImpostorPass` 与 `OIT` 在 `NativeSurface` 之后继续写入深度、seed、reactive、identity 与 `transparentReceiver`，且 `FinalPixelAbi.ts` 已为 GI/`HybridReflections` 提供 4-FMA 内联重投影；同时 `RT0` 本身处于 `0.67×` 抖动网格（无 `1080p` 零帧引导），用雾与高光混合后的 `EnvironmentResolve` 输出除以漫射反照率会在暗反照率高光与浓雾边缘产生严重除法光晕。

**生产目标流水线（保持 `FrameProgramLowering.ts:2908` 编排位置不变）。**
- **Pass 1 · `TSR Prepare + DepthDisocclusion + LumaInstability + ThinRidge`（内部分辨率，`0.67×` 为 `1286×724`，`8×8` WG + `10×10` LDS）**：启用 `RenderTargets.setDepthHistoryEnabled(true)` 绑定零拷贝 `depthPrevious`，直接消费 `temporal_reproject_pixel` 已算出的 `expected_depth` 与上一帧 4-tap 视角自适应分离度阈值完成物理深度去遮挡（根治 `R10`，无需独立原子深度散射 Pass）；内联 4 帧同向振荡检测更新 `lumaHistory`（`rgba16float` ping-pong）；内联 9-tap 四象限团块排除的 `thin_feature_confidence` 直接写入 `prepared_masks.a`（省掉 `1080p` `new_locks` 纹理与清零 RenderPass）；在 `H/M7` 就绪后按反射主导度择优消费虚像运动引导（`R9`）。
- **Pass 2 · `BlockShadingChange`（`ceil(W_in/8)×ceil(H_in/8)` WG，`0.67×` 下 `161×91` WG 写出 `322×181` `4×4` 块网格）**：聚合 `4×4` 预曝光归一化的对数亮度，写入 `rgba32uint` 打包的 8 帧 `f16` 环形块历史 `blockMemory`，输出平滑块级光照/阴影变化率 `shading_change`（`r8unorm`）。以单个微 Pass 替代 FSR 3.1 的 4-Pass SPD 金字塔，并严格执行**阴影变化与几何薄线锁解耦**（移动云影/灯光阴影扫过铁丝网或栅栏时仅放宽颜色椭球与混合率，不击碎几何锁）。
- **Pass 3 · `Subpixel Lanczos2 + Variance-Ellipsoid Accumulate`（输出分辨率 `1920×1080`，`8×8` WG + `10×10` LDS）**：移除 `static_lock`、运动 `box9` 硬裁剪、`rgb9_max / 0.9990` 截顶与 `0.20..0.48` 距离权重地板（闭合 `R1/R2/R3/R11/R12`）；采用 YCoCg 方差椭球 `scaled_box = max(variance * vec3f(1.7, 1.0, 1.0) * box_scale, eps)` 配合 `max(instability, lock_contribution, foliage)` 连续逃逸；5-tap Catmull-Rom 历史重采样收紧至**中心 `2×2` 纹素包络**防负瓣振铃；空间核与时域 `mix` 改为**分段膝点线性域**（常规亮度 `L <= K` 纯线性无偏保均值以根治 `Q12`，仅在膝点 `K >= 1.0` 以上做软压缩抑制极端 HDR 火萤）。`1.0×` `NATIVE_TAA_WGSL` 同步共享 `depthPrevious` 深度去遮挡、膝点线性域与去 `static_lock/rgb9_max` 修正，保证 `1.0×` 与 `0.67×` 物理均值一致。

### 7.3 优先移植来源映射与双线性通道隔离

按机制吻合度优先从仓内已验证 MIT 源码与成熟 WebGPU 实现点对点移植，避免手搓经验常数：

| 机制 | 上游供体、固定版本与许可 | 本地落点与裁剪边界 |
|---|---|---|
| 4 帧同向振荡 `compute_instability` | 仓内 `render/passes/fsr3/Fsr3LumaInstabilityPass.ts:43-72, 98-108`（FidelityFX SDK v1.1.4 `c6efa6bf` · MIT） | 内联至 Pass 1 `NativeTaaRuntime.ts`；将原 `:106` 硬编码 `vec2f(3840, 2160)` 改为动态 `vec2f(params.output_resolution)` |
| 亚像素薄脊线锁 `thin_feature_confidence` 与椭球逃逸 | 仓内 `Fsr3PrepareReactivityPass.ts:127-163`、`Fsr3AccumulateShader.ts:224-256`（FidelityFX SDK v1.1.4 · MIT） | 脊线置信度在 Pass 1 直写低分 `prepared_masks.a`，Pass 3 中心对齐采样并执行锁累积与 YCoCg 椭球逃逸，删去 `new_locks` 全屏清零与散射写 |
| 视角自适应深度去遮挡 `compute_disocclusion` | 仓内 `Fsr3PrepareReactivityPass.ts:60-98` + 本地 `RenderTargets.ts:70` + `FinalPixelAbi.ts:348` | 以寄存器现成线性 view-Z `expected_depth` 对 Reverse-Z `depthPrevious` 做 **4 次 `textureLoad` 手工插值**（`depth32float` 不可硬件双线性过滤）分离度判定（`1.37e-5 * half_viewport_width * depth_threshold`），0 原子深度重构缓冲；启用 `RenderTargets.setDepthHistoryEnabled(true)` 前须先补齐 `TSR-a1` 预言机 `previous_projection` 与深度 ping-pong 并审计下游 15+ 消费者 BindGroup 缓存键 |
| 8 帧 `f16` 环形块阴影变化与 `2×2` 防振铃 | `@pmndrs/upscaler`（MIT，`shadingChange.ts` 8 帧 `rgba32uint` 环形块记忆、中心 `2×2` Catmull-Rom 过冲钳制、平坦区零体积 `eps`） | 落为 Pass 2 `BlockShadingChange` 与 Pass 3 历史采样；纠正仓内 `Fsr3AccumulateShader.ts:225` 将 `shading_change` 混入 `lifetime_factor` 误杀静态几何锁的缺陷 |
| 归一化亚像素样本质量累加器 `M_t` | *Frozen History*（`arXiv:2610.15752`）亚像素距离加权收敛记忆 + 现役 `SurfacePresentPass.ts:169` 单次色调域 RCAS | `M_t` 仅累积真实 Lanczos 亚像素中心核贡献 `raw_contrib`，收敛至 `>=16` 有效相后驱动渐进负 MIP 偏置（`0.67×` 达 `-1.58`） |

**硬件双线性滤波通道隔离约束（禁止基数打包进 `histories.color.a`）。** `histories.color` 为 `rgba16float`，其 `.a` 通道仅 `16-bit f16`（10 位尾数）且在 `sample_history_catmull_rom` 中经 `textureSampleLevel(..., linear_clamp, ...)` 硬件双线性插值。若将 `lock ∈ [0, 2]` 与样本累加器 `M_t ∈ [0, 16]` 基数打包进同一 `.a` 通道，相邻像素 `lock` 跳变时双线性插值会产生高位向低位的进位串扰，直接污染薄线边缘的 `M_t`。因此规定：`histories.color.a`（`f16`）**专存连续 `lock`**（精确支持 `0.1 / jitter_phase_count` 逐帧微衰减）；另配一对 `1920×1080 r8unorm` ping-pong `convergenceHistory` **专存归一化 `M_t / 16.0 ∈ [0, 1]`**（256 级步长 `0.0627`，硬件双线性采样天然无串扰）。

### 7.4 GPU 绑定预算、Cost Card 与资源生命周期

**单历史直出架构事实（`NativeTaaRuntime.ts:1484, 2242` & `FrameProgramLowering.ts:2908-2946`）。** 生产 `NativeTaaRuntime` 仅向 `histories.color[writeIndex]` 写入**唯一一张** `16.59 MB` `rgba16float`，下游 `SeparateTranslucency`（在 `preserveTaaHistory` 下另建目标缓冲，不覆盖历史）、`Bloom` 与 `SurfacePresentPass` 直接只读消费该历史槽。因此 Pass 3 增加 `next_convergence`（`r8unorm`，`2.07 MB`）后仅需 **`2` 张 write-only 存储纹理（`<= 4`）**，写带宽仅 `18.66 MB`。以 `1080p` 输出、`0.67×` 内部分辨率（`1286×724 = 931,064` 内部像素 → `1920×1080 = 2,073,600` 输出像素）核算：

| Pipeline / Scope | 精确绑定布局与 WebGPU 核心上限校验 | 冷 DRAM 读写与物理下限 `T_floor`（1650 Ti `192 GB/s` / 2060S `448 GB/s`） | 寄存器与 LDS 边界 |
|---|---|---|---|
| Pass 1 `Temporal/NativeTSR prepare`（Scope `360`，`1286×724`） | 只读纹理 `10 <= 16`（`depth`、`depthPrevious`、`input_color`、`seed`、`response`、`curr_id`、`prev_id`、`receiver`、`transparency_mask`、`prev_luma_history`），uniform `2 <= 12`，storage `4 <= 8`，**write-only 存储纹理 `3 <= 4`**（`dilated_velocity rg16f`、`tsr_meta rgba8`、`next_luma_history rgba16f`；向 `.r` 写去曝光物理亮度防曝光变动误触发 `shading_change`，振荡门控后移至 Pass 3 消除 Pass 1/2/3 循环依赖） | 读 `33.52 MB` + 写 `14.90 MB` = **`48.42 MB`**；`T_floor = 0.252 / 0.108 ms` | `10×10` 深度 + 亮度 LDS `~1.2 KiB`，目标 `<=56 VGPR`（0 spill） |
| Pass 2 `Temporal/NativeTSR block shading`（Scope `375`，`322×181` 块网格） | 只读纹理 `2 <= 16`（读 Pass 1 写出的去曝光 `next_luma_history.r` + `prev_block_memory rgba32uint`），uniform `1 <= 12`，**write-only 存储纹理 `2 <= 4`**（`next_block_memory rgba32uint`、`shading_change r8unorm`） | TU117 `1.0 MiB` L2 下 Pass 1 写出 `7.10 MiB` 后整张冷读 `8.38 MB` + 写 `0.99 MB` = **`9.37 MB`**；`T_floor = 0.049 / 0.021 ms` | `4×4` 归约 LDS `0.25 KiB`，`<=32 VGPR` |
| Pass 3 `Temporal/NativeTSR accumulate`（Scope `361`，`1920×1080`） | 只读纹理 `6 <= 16`（`input_color`、`previous_history`、`dilated_velocity`、`tsr_meta`、`shading_change`、`prev_convergence`），uniform `1 <= 12`，storage `2 <= 8`（`pre/prior_exposure`），**write-only 存储纹理 `2 <= 4`**（`output_history rgba16f`、`next_convergence r8unorm`） | 读 `33.61 MB` + 写 `18.66 MB` = **`52.27 MB`**；`T_floor = 0.272 / 0.117 ms` | `10×10` YCoCg LDS `1.6 KiB`，目标 `<=64 VGPR`（0 spill） |
| **3-Pass 闭环合计（对比现役 2-Pass `70.42–77.86 MB` / 实测 `1.16 ms`）** | 零非标实验扩展（仅依赖已标准化可选特性 `texture-formats-tier1` 支持 `rg16float / r8unorm` 存储纹理，`RendererCore.ts:3415` 已协商），每阶段 `storageTextures <= 3 <= 4`；`NativeTaaUniforms` 扩至 `112 B`（保留槽 `0..22` 兼容，新增 `half_viewport_width`、`knee_k`、`frame_ring_slot`） | 总冷流量 **`110.06 MB`**（**`T_floor = 0.573 ms`（1650 Ti）/ `0.246 ms`（2060S）**） | 推算 1650 Ti 实测 **`~1.45–1.70 ms`**（较 14-Pass FSR3 省一半以上，驱动整帧 `22.25 → 7.72 ms` 净胜） |

**工作集与生命周期合同。** 相对现役 2-Pass（常驻双缓冲 `histories.color` `31.64 MiB` + `previousIdentity` `3.55 MiB`），3-Pass 超分激活态新增常驻历史共 **`+23.50 MiB`**：`depthPrevious`（`1286×724 depth32float`，`3.55 MiB`，复用 `RenderTargets` 既有槽位）、`lumaHistory×2`（`1286×724 rgba16float`，**`14.21 MiB`**）、`blockMemory×2`（`322×181 rgba32uint`，`1.78 MiB`）、`convergenceHistory×2`（`1920×1080 r8unorm`，`3.96 MiB`）。当 `temporalPolicy === "bypass"` 时惰性释放全部专属历史并关闭 `depthPrevious`，最后 reader fence 后 **`0 Pass / 0 B`**；`"native"` `1.0×` 模式不分配 `blockMemory / lumaHistory / convergenceHistory`。帧编码中止（abort）不推进 ping-pong 索引与抖动计数；切镜（cut）、设备丢失恢复或内外分辨率变化在当帧将 `history_valid` 置零，由首帧空间核安全初始化全部四组历史。

### 7.5 四级时域真值与 Roofline 双轨判定合同

时域超分禁止仅凭静态单帧或经后处理锐化后的观感放行，统一采用四级正交真值与硬件 Roofline 双轨死卡：
1. **`T-SR0` 解析刺激矩阵预言机（`engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs`，已于 `c7b279e9` 落地 `final-pixel-tsr-baseline-matrix` 与 `final-pixel-tsr-v2-parity-matrix`）**：支持 `1.0 / 0.77 / 0.67 / 0.58` 内部分辨率输入与 `1080p` 解析盒积分真值对比，生产 `NativeTaaRuntime` 与仓内 14-Pass `Fsr3UpscalerRuntime`（直读 `"FSR3/current color"` 未锐化层同口径）同场运行；`family 6` 同时考核同实例 ID（`owner == 1u`）前景柱横移去遮挡（`R10`）、`0.35 px/frame` 慢移蠕动、`0.5/1.0/1.5 px` 亚像素细线及 `5°` 斜刃刀口（`measureSlantedEdgeIso12233` 计算 ISO 12233 斜刃 `MTF50` 与 `Overshoot <= 3%`），有符号能量偏差须 `<= 0.5%`（检验 `R12` `8192` 峰值保留）。
2. **`T-SR1` 同仿真零历史超采样序列真值（`video-parity.mjs --domain taa-output` + `video-metrics.py`）**：同时采集 `taa.input`（`pre_taa_hdr`）与 `taa.output`（`post_taa_hdr`，独立透明与 Present RCAS 之前），在冻结世界（`dt = 0`）、`setT2` 下按 Halton 周期整数倍（L1 `16` 帧、L2 `32/64` 帧）累积 `1.0×` `pre_taa_hdr`，纯粹审判 TSR 重建器（`E − U`）。送入 `ColorVideoVDP` 真视频模式（`FHWC @ 60 FPS`, `37.84 ppd`），要求 `videoJod >= 9.40`、`temporalPenaltyJod <= 0.25 JOD`、动态清晰度中位数 `>= 0.90`（`P10 >= 0.78`）、`excessLog2Rms <= 0.03`。
3. **`G-SR1` 超分非劣效采用门与 `T1 Cycles 60 Hz` 连续物理视频（扩展 `dynamic-t1.mjs`）**：同轨迹执行 `E(0.67) − U` 对 `E(1.0) − U` 单侧非劣效判定（`ΔvideoJod <= 0.15 JOD` 且整帧 GPU 时间净省 `>= 30%`）。终局 `dynamic-t1.mjs` 导出样条连续相机轨迹至 Blender Cycles（强制瞬时快门 `use_motion_blur = False`，固定采样序列并结合多子线性集成确保参考序列双跑自噪声 `videoJod >= 9.7` 后，按全局 `JOD >= 9.5 / FLIP 均值与中位数 <= 0.05` 判定 `live/Cycles`）。
4. **硬件 Roofline 与零溢出门禁**：GTX 1650 Ti 3-Pass 合计 P50 `<= 1.75 ms`、`η >= 32%`、**`0 B` 寄存器溢出（`lmem spill == 0`）**、`bypass` 关闭态 `0 Pass / 0 B`。

## 8. C6 · 物理工作集、流送与执行

### 8.1 预算与寿命

按设备建立物理 allocation ID，逻辑 view、alias、lease 和池内子分配引用同一 ID。`ResourceAccounting` 记录归属，`FrameCoordinator` 保留在途准入，资产和效果 owner 提供最低正确工作集、目标增量、最早可回收 fence 和可释放物理块。禁止用纹理 layer 释放量冒充整张 atlas 已归还。候选替换先预留新分配，旧分配在最后读者完成后才减账。

`Bpeak = max_t Σ uniqueAllocationBytes(t)`。互斥状态包括准备中、已发布、瞬态活跃、可复用缓存、上传/回读、等待退休；替换是事务标签，避免再次求和。按帧还原最大重叠时刻，另报浏览器和驱动外部开销、逻辑量、估计物理量及实测迁移。`TextureResidency` 的 promotion 属于既有分配，事务 upload limit 也不可照抄为常驻。`FrameCoordinator.ts:151` 已有局部反压。WebGPU limits 描述资源能力，真实可用显存和零换页需独立证据。

| 尺寸与子系统逻辑量 | 定型组成与公式 | 结果与生命周期边界 |
|---|---|---|
| 可见性、深度、基础 Split-MRT（`RT0..RT2`）、`8×8` 稀疏闭包池、HDR（`1.0×` / `0.67×`） | 分别为 `8, 4, 16 B/px` + `32 B/tile + 16..32 B/ext_px`（退役全屏 `16 B/px RT3`）+ `8 B/px` | `1.0×` 为 `15.82 / 7.91 / 31.64 / 6.82（纯标准材质 0.00）/ 15.82 MiB`（较全屏 `RT3` 净省 **`-24.82..31.64 MiB`**）；`0.67×`（`1286×724`）缩减至 **`7.10 / 3.55 / 14.21 / 3.03（纯标准 0.00）/ 7.10 MiB`** |
| 三级 World SDF + `SHaRC 2.0` + `Merged-CWBVH-8` + 天气遮挡 | `L0+L1 (12 MiB) + L2 ±161m (4 MiB)`；`SHaRC` 哈希主表 `18 MiB`（C 卡 `72 B/cell`；F 卡双窗/方差 `20 MiB` `80 B/cell`）；`Merged-CWBVH-8` 较二叉省 `48.3%`；唯一屋檐遮挡复用 `PrecipitationOcclusionPass`（`1.0 MiB`）+ 可选状态层 `1.0 MiB` | 核心常驻约 **`41.5–43.5 MiB`**（含页表、活跃压实队列与两层光表）；天气关闭时天气专属资源 `0 B`，GI 关闭时整块 `0 Pass / 0 B` |
| 每 View Screen Probes（含 `octFiltered` 解耦与内联微缝 `AO_mb`） | `P(24o²+128+76s)+80Q+896`（`1.0×` `P=8160`，`0.67×` `P=81×46=3726`），**省掉独立 `ContactAO` 缓冲** | `1.0×` performance 约 `18.60 MiB`，**`0.67×` 降至 `8.55 MiB`** |
| `HybridReflectionsRuntime`（原 `SssrRuntime`） | 分级风险压实队列 + 半分时空历史 + `R9` 虚像运动引导 | `1.0×` 半分约 `17.8 MiB`，**`0.67×` 半分（`643×362`）降至 `9.4 MiB`**；关闭态最后 fence 后 `0 Pass / 0 B` |
| `USGRF` 天空、3 级云 BSM、`64×64×16` 云光照体与 Froxel | `3×256²` BSM（**`1.50 MiB`**）+ `64×64×16` 视角无关光照体（`0.50 MiB`）+ `64² Oct + 128² GGX`（`0.37 MiB`）+ Froxel `128×72×64`（`21.09 MiB` balanced） | 云体/闪电辐射核心 **`2.37 MiB`**，**删除 `LightShaftsPass` 瞬态纹理**；云关闭时体纹理与 BSM 释放为 `0 B` |
| `V2-H2-Ultra` 阴影与分瓣多光解调（退役双倍静态 Atlas 与 `32 B/px` ReSTIR 水库） | **默认 `4096²` 无边距 `64×64` 单池 `64.00 MiB`（保 `1,024` Local VSM 槽；`4 GiB` `GpuVramGovernor` 应急档可降 `2048×4096 = 32 MiB`）+ 元数据/`vsm_cull_aux` `9.70 MiB` + 稀疏 `N=3 SW-OMM`（`910k` 松林 `8.27 MiB`，纯不透明 `0 B`）+ 太阳 `SIGMA-Pyramid` `9.77 / 21.75 MiB`（玻璃色槽按需 `+3.55 / +7.91`）+ 多光瓦片表与 `16 B/px` 解调漫/镜缓冲 `15.31 / 32.74 MiB`（退役 `28.41 / 63.28 MiB` ReSTIR 水库）+ `64×36×32` 共享阴影体 `1.13 MiB`** | **`4 GiB`（`0.67×`）总计 `99.91–111.73 MiB`（较现役 `179.12 MiB` 实打实净省 `-67.4 ~ -79.2 MiB`；高压降池 `~68–80 MiB`）；`8 GiB`（`1.0×`）总计 `145.50 MiB`（较现役 `615.42 MiB` 净省 `-469.9 MiB / -76.4%`）**；关闭态最后 fence 后严格 `0 Pass / 0 B` |
| 时域重建（Native TAA / 3-Pass TSR v2） | `1080p` 单输出历史双槽 `31.64 MiB` + `r8` 收敛历史 `3.96 MiB` + `0.67×` `prevId + prevDepth + 2×lumaHist (14.21 MiB) + blockMem`（`23.09 MiB`） | 3-Pass TSR v2 总计 **`58.69 MiB`**（较现役 **`+23.50 MiB`**，被上游 `0.67×` 缩减超额抵消）；`bypass` `0 B` |
| 虚拟纹理物理图集、小贴图提升池与 GPU 转码暂存（`VirtualTextureAbi` + `ImageTextureTranscoder`） | 矫正 `:48-61` 将 `4 GiB` 卡误判为 `desktopProfile`（原 `144 物理池 + 32 元数据 + 16 上传 = 192` + `256` 小贴图提升 + `48+24 = 72` 暂存 = **`520 MiB`** 峰值）；`4 GiB` 档**优先保住物理图集 `128–144 MiB`（防 `-1.58` MIP 偏置槽抖动）**，主砍虚高小贴图提升池至 `<= 32–48 MiB`、`uploadBytes 4–8 MiB`，并以单核 `FusedMicroNtcGuidedBc7Bc5CS` 环形缓冲替代 `72 MiB` `ImageBitmap/bc7Scratch` 暂存 | **`4 GiB` 档纹理子系统上限压至 `<= 194–208 MiB`（较现役 `520 MiB` 释放 `~312–326 MiB` 物理余量，其中转码暂存 `72 → <= 2 MiB`）**；`8 GiB` 档 `192 + 256 + 2 = 450 MiB` |

两档统一执行 `可准入增量 = 经设备校准的可用工作集 − 已承诺的唯一物理量 − 本次不可复用峰值 − 已验证外部余量`。4 GiB 优先测单 View、精确域分片、簇内联压缩三角与最紧 replacement；8 GiB 加测更大域、并行驻留代数和可选缓存。申请失败时先取消预取、回收无读者缓存、复用同形空闲块、分批上传或推迟整代发布。最低正确集仍无法容纳时返回明确的工作集限制和欠缺字节。

### 8.2 冷启动 PSO 编译墙根治、VSM 三角发生量预算与流送长尾（D / M8 终局设计）

从 `manifest → locator → Range → 完整性 → 解码/转码 → 页发布 → 异步 PSO 预热 → GPU 首次消费` 全链路记录最长因果链与吞吐下界（保留 OegPackV6/V7 BC 直传与 KTX2/Zstd/AVIF 解码记账；`SceneRefinement.ts:127` 的 `view-settled` 保持资产收敛语义，另分列 `pso-ready`、`lighting-settled` 与用户可见收敛，严禁阻塞首帧渲染）。针对现役 `06d0431a` 实测暴露的 **`38–47.6 s`（160 材质达 `110.1 s`）冷 PSO 编译墙** 与 **`78–106.56 ms` 流送/VSM 长尾尖刺**，经编译产物 AST 内联实测与源码逐行核查，定位并根治四大病灶：

#### 1. 实测内联 WGSL 膨胀根因与单模块 `override` 冷编译破壁（`47.6–110.1 s → 2.9–4.0 s`）
对 `engine/.test-dist/` 现役生成的 WGSL 执行完整函数调用树内联实测（复现 Windows WebGPU -> Dawn -> Tint -> D3D12 **DXC 全内联优化**负载，`visgl/luma.gl` `#3425` & Chromium Dawn `#592718538`）：
- **`NativeSurface` `computePass1_WeatherFoliage`**：剥离死函数后 `124.72 KB` -> **调用树展开后高达 `196.40 KB` / 变体**（`96` 个可达函数、`22` 处 `textureSample*`、`32` 个循环），其中 `virtual_texture` 双层各向异性页表查找占 **`84.58 KB`（`43.1%`）**、V5 簇几何解压前端占 **`36.37 KB`（`18.5%`）**、天气与叶片光学占 **`45.96 KB`（`23.4%`）**；`computePass1_LeanDry` 与 `hwMrt_ExtendedWeather` 内联后亦分别达 **`147.66 KB`** 与 **`146.41 KB`**。现役字符串拼接为每个材质类与特性组合独立调用 `device.createShaderModule`，迫使 Tint 与 DXC 对同一 `84.58 KB` VT 核心重复执行 `50–160` 次完整 AST 解析与寄存器分配！
- **`1/8 HW VT Feedback` 模板展开冗余（`NativePacketPipelines.ts:201-215`）**：内联仅 `23.87 KB` 且 **`0` 次材质纹理采样、`0` 个 Group 3 绑定**，仅因 `slot` 常量偏移写死在 WGSL 模板中，无端编译 **`24–32` 个独立 Render PSO**。
- **主渲染循环同步编译卡顿（`+2.01–2.79 s` 主线程硬冻结）**：`OpaqueDeferredLightingPass.ts:887-1797`（`12` 处同步 `device.createComputePipeline`）、`GroundCoverPass.ts:307-1138`、`OctahedralImpostorPass.ts:510-822`、`BendScreenSpaceShadowsPass.ts:356`、`LocalVsmPass.ts:823` 与 `NativeTransparency.ts:239` 绕过 `PipelineCompilationQueue` 直接在 `execute()` 同步阻塞浏览器 GPU 进程。

| 冷启动（无磁盘缓存 Fresh Profile）PSO 编译架构 | 50 材质 Bistro（唯一 PSO / 累计内联 IR / 主线程同步卡顿） | 50 材质冷编译窗（1650 Ti+10750H / 2060S+11700） | 160 材质大场景（唯一 PSO / 冷编译窗 1650 Ti / 2060S） | 定型裁决 |
|---|---|---|---|---|
| 现役 `06d0431a`（`!usesVt` 字符串重编 + `24` 路 VT FB + `12+` 同步 PSO） | `135` PSOs / `12.93 MB` / **`2,791 / 2,008 ms` 冻结** | **`47.61 s` / `25.16 s`** | `281` PSOs / **`110.10 s` / `57.45 s`** | **淘汰**（DXC 重复内联灾难） |
| 按材质拆分 Tile-Compute 独立 ShaderModule 候选 | `72` PSOs / `2.68 MB` / `0 ms` | `8.51 s` / `4.40 s` | `182` PSOs / `21.65 s` / `11.18 s` | **否决**（随材质数 $O(M)$ 线性恶化） |
| **V2 定型：`Uber-VT-Pure` + 单 `GPUShaderModule` WGSL `override` 特化 + 2-PSO 数据驱动 `1/8 VT FB` + `0` 同步编译** | **`21` PSOs / `0.90 MB`（`-93.0%`）/ `0.0 ms` 冻结** | **`2.92 s`（快 `16.3×`）/ `1.51 s`（快 `16.7×`）**（热缓存 `< 0.15 s`） | **`29` PSOs / `3.97 s`（快 `27.7×`）/ `2.05 s`** | **正式采用**（PSO 数关于材质数 $O(1)$ 封顶） |

**四步冷编译根治铁律**：① **单模块 `override` 特化（借鉴 Dawn `#592718538` 实证 `110 s → 7.5 s` 机制）**：`NativeSurface`、`OpaqueDeferredLighting` 与 `HybridReflections` 每个阶段仅创建 **`1` 个共享 `GPUShaderModule`**，特性开关（天气、双面、MASK、闭包层、调试捕获）一律声明为 WGSL `override` 管线常量并通过 `createComputePipelineAsync({ compute: { module, constants } })` 后台并发特化，使 Tint 前端解析只跑 1 次且 DXC 死分支消除仅处理精简后端；② **通用 2-PSO `1/8 HW VT Feedback`**：将 UV 与虚拟图集描述符偏移改为从 `native_constants[material_slot]` 动态读取，全场景 `24–32` 个反馈 PSO 坍缩为 **`2` 个永久常驻 PSO**（Opaque + Alpha-Mask）；③ **全引擎零同步管线创建门禁**：上述 6 个 Pass 全部迁入 `PipelineCompilationQueue` 后台并发预热，未就绪帧走已预热的保守基础 Uber/环境回退（`syncPipelineCreations === 0`）；④ **`noinline` 边界**：将 `virtual_texture` 慢速缺页降级循环从热采样主路径拆分为独立小函数，遏制 DXC 循环体指数级复制。

#### 2. VSM 簇页三角发生量预算（修复 `vsm_foliage_wpo.ts:34` `<= 4096` 整段旁路）
**现役实码漏洞**：`shaders/vsm/vsm_foliage_wpo.ts:34` 写有 `if (casters <= 4096) { return safeBase; }`——在 Bistro 等建筑场景中，实例总数 `< 4,096`（但单个建筑实例包含数十个高模簇、数十万三角），该分支**100% 旁路了自适应页预算**，流送批量到达时单帧放行 `128–256` 张静态阴影页重绘，直接炸出 **`78.1–106.56 ms` P95/Max 尖刺**；而在 `N = 200,000` 密林实例下，`max(8, floor(262144 / N)) = 8` 张粗级联页又可重叠数万株树冠（`> 800,000` 次 SAT 对），实例数根本无法表征真实光栅负载。
**可移植终局方案（融合 `Sunset-Flock/Timberdoodle` Apache-2.0 逐页需求调度与 UE 5.4 接收面掩码发生量预算）**：彻底删除 `:34` `casters <= 4096` 旁路，在 `VsmAllocatePagesPass` / `ShadowGeometryWork` 按 **GPU 实测簇-页重叠三角发生量** $\sum_{p \in \text{frame}} W_{\text{tris}}(p) \le W_{\max}$（GTX 1650 Ti 设为 **`384,000` 三角/帧** `≈ 0.85 ms`，RTX 2060S 设为 **`768,000` 三角/帧**）执行三级优先级前缀截断：**① HZB 屏幕接收面实际踩中的可见阴影页 > ② 粗级联保底遮挡页 > ③ 按延期帧龄加权的静态缓存脏页 FIFO**（超预算静态页顺延 1–3 帧渐进刷新并保持旧物理页保活，零阴影闪断）。

#### 3. 静默基线边际流送控制器、单帧重事件互斥与 `4 GiB` 主动驱逐水位
- **废除 `18.33 ms` 60 Hz 硬编码常数**：`gpu/GeometryPageStreamingRuntime.ts:50` 硬写 `PUBLICATION_GPU_TARGET_MS = (1000 / 60) * 1.1`（`18.33 ms`），既违背项目“无固定 60 FPS 上限”的 Roofline 铁律，又在 `4.5 ms` 基线的 RTX 2060S 上允许单帧暴涨 `4.1×` 击穿 `P2`（`Max/P50 <= 2.50`），而在 `25.8 ms` 重载 1650 Ti 场景上又把流送永久饿死在 `1/8` 最小批量！V2 改为跟踪近期**无流送静默帧 EMA 基线 $\hat{T}_{\text{base}}$**，将每帧流送与失效重绘的**边际 GPU 增量预算**锁定为 $\Delta T_{\text{budget}} = \min\bigl(0.45\,\hat{T}_{\text{base}},\, 12.0\text{ ms}\bigr)$（自动天然满足 `P99/P50 <= 1.85` 与 `Max - P50 <= 25 ms`），同时保证最低前进速率 `>= 2` 簇页/帧绝不饥饿死锁。
- **单帧重事件互斥（Single-Heavy-Event Frame Exclusivity）与未记账缓冲封口**：严禁在同一帧叠加执行 ① 几何/材质 Storage Bank 2 倍扩容拷贝、② 新材质 PSO 快照切换、③ VG+VT 大批量页上传 + VSM 失效（分摊至相邻 2–3 帧串行交错）；同时将 `OpaqueDeferredLightingPass.ts:965-973` 直接调用 `device.createBuffer` 创建的 `4.15 MiB` Mode A VRS 缓冲等全部裸分配收归 `ResourceAccounting`，并在 `4 GiB` 设备建立 **`~3.35 GiB` 物理预驱逐安全水位（`GpuVramGovernor`）**，在触碰 Windows WDDM 系统内存换页悬崖（`> 800 ms` 卡死）前主动按帧龄驱逐屏外冷 LOD 页与闲置瞬态池。

#### 4. RDO 双门禁自适应 `TV-MicroNTC + u16 Guided-BC7` 单核直出虚拟纹理流送（`G.6a` 零重烘止血 → `G.6b` 随 V5 重烘投产）
针对 `Uber-VT-Pure`（§3.1）将全场景标准 OpenPBR 材质 `100%` 归并入虚拟纹理后带来的**百兆级 Web 场景包体压力**与**现役运行时 `AVIF -> DirectXTex BC7` 转码长尾**，结合源码逐行复核与 Chrome Dawn WebGPU + `libzstd`（Level 9）+ D3D11 比特精确解码 + `37.84 ppd` `LDR-FLIP` 闭环实测，定位四大现役瓶颈并定型四项校准机制与五项工程护栏：

**现役源码四大实证瓶颈：**
1. **`ImageTextureTranscoder.ts:222, 359-364, 948-1000` `"fast"` 档隐藏的 `TryMode137CS` 算力陷阱（`3.044 ms` / 24 物理页）**：`:359-364` 在 `bc7Quality === "fast"` 下仅跳过 `TryMode02CS`，仍无条件执行 `TryMode137CS`（每个 `4×4` 块独占 `64` 线程穷举全部 `64` 种双子集分区，`bc7-rgb` 达 `148,448 ops/block`、`bc7-rgba` 达 `243,680 ops/block`，在 `bc7ScratchA/B` 间串行乒乓 4–5 个 Pass，真正打包的 `EncodeBlockCS` 仅占 `< 0.3%` 算力）。在 `GTX 1650 Ti` 上单批转码 `8` 个逻辑 8 通道瓦片（`16` 页 `BC7` + `8` 页 `BC5`）耗时高达 **`3.044 ms`**（若直接把朴素 NTC `RGBA8` 喂给无引导 `Try137` 更会恶化至 **`3.607 ms`**）；同时 AV1 `YCbCr` 变换有损量化易污染切线法线与 `r <= 0.02` 镜面粗糙度。
2. **`VirtualTextureResidency.ts:1173-1181` 两极化节流死结（稳态 `600 ms` 糊贴图滞后 vs 冷启动 `+10–12 ms` 尖刺）**：为躲避 `Try137` 开销，现役稳态被限死在每 `3` 帧仅转码 `1` 个 Super-Tile / `2` 张单平面页（仅 `13.3` 个三平面 PBR 瓦片/秒，快速甩头出现 `24` 张新页需排 **`36` 帧 = `600 ms`** 才收敛）；而在前 `90` 帧、`resident.size < 128` 或 `captureAmortizationOff("vt.bc7-transcode-rate")` 评测态瞬间放行 `64` 页/帧，直接砸出 **`~10–12 ms`** GPU 尾延迟尖刺。
3. **`VirtualTextureAbi.ts:48-61` `4 GiB` 设备桌面池误判与 `72 MiB` `ImageBitmap` 暂存膨胀**：`:48-50` 仅凭 `limits === undefined || maxStorageBufferBindingSize >= 512 MiB`（`GTX 1650 Ti` 在 Dawn 下报告 `>= 1 GiB`）将 `4 GiB` 独显判为 `desktopProfile = true`（划出 `64+64+16 物理池 + 32 元数据 + 16 上传 = 192 MiB` 与 `256 MiB` `<= 1K` 小贴图提升池），叠加 `ImageTextureTranscoder.ts:217-218, 424` 依赖 `ImageBitmap -> copyExternalImageToTexture` 预留的 `48 + 24 = 72 MiB` 暂存，总上限高达 **`520 MiB`**（注：该项与第 2 项在已闭合的 Card D 中尚未修改，诚实归入 **Card `G.6a` 零重烘前置止血**）；且 `bc-page` 单页 `144²` 独立打包承受 $144^2/128^2 = 1.2656\times$（`+26.56%`）裙边重复税（`528²` `4×4` Super-Tile 仅 $+6.35\%$）。
4. **`SharedTableGroup` 单平面拆散调度（`VirtualTextureResidency.ts:46-52, 491-526, 1184-1225`）**：虽已在 `vt_page_table`（`rgba16uint`）将同材质三平面合绑于 `.r/.g/.b`，但物理页槽准入与 LRU 淘汰仍按单平面独立执行，不适配跨通道联合解码。

**经真机 WebGPU + `37.84 ppd` `FLIP` 实测校准的四项终局机制（禁止未调整的 `1/2` 网格一刀切原案）：**
1. **调整一 · 扩展 `1/1` 全分辨率稀疏细节层 `G_hi` + 全变分正则（TV）+ 镜面感知损失（零额外 MLP FLOPs 破奈奎斯特墙）**：
   - 实测证明纯 `1/2` 分辨率（`72×72`）顶层网格在 `1 px` 锐利字模贴花（`28.59 dB`、`FLIP 0.0687–0.0892`）与高频湿碎石水洼（`r = 0.022`）上无法穿过 Cycles `FLIP <= 0.05` 门禁。定型金字塔采用 **`1/1` 直接纹素索引稀疏细节层 `G_hi`（`2` 或 `4` 通道，零双线性模糊）+ `1/2 L_0`（`4` 通道双线性）+ `1/4 L_1`（`4` 通道双线性）+ 可选 `1/8 L_2` + `4` 维精确整数子格相位**，保持 MLP 输入严格恒为 **`16` 维（`0` 额外 MACs，且减少双线性 tap 数）**。
   - 离线训练引入 Huber 平滑 L1 全变分正则 $\lambda_{\text{TV}}$（吸收 `arXiv:2612.12666` 字节可压缩网格原理，使平坦区 `G_hi` 坍缩为零游程被 `Zstd-9` 压空，实测无 TV 时潜网格体积暴涨 `3.5×–7.4×`）与粗糙度反比加权 $\propto 1/(r + 0.03)$ 法线/粗糙度感知损失。
2. **调整二 · 对齐 `EncodeBlockCS` 全 8 模式的 `16-bit (u16)` 引导头 + 核内局部 P-bit 重拟合**：
   - 核对 `directxtex_bc7.ts:1216-1316` 确立每 `4×4` 块精确 **`u16` 引导头**（每 `u32` 打包 2 块，零跨字位拼接）：`mode[2:0]`（全 `0..7` 模式）| `index_selector[3]` | `part_local[9:4]`（核内对 `Mode 0/2` 自动 `+64u` 索引 `candidateSectionBit2`）| `aux[15:10]`（`Mode 4/5` 为 `rotation`，其余为参考 `p_bits`，其中 Mode 0 6-bit 满载）；双 `BC7` 平面引导头经 `Zstd-9` 压缩后仅占 **`0.067–0.149 B/texel`**。
   - 核内在 `threadInBlock < 3u` 针对 NTC 解码纹素的实际子集包围盒对 `2` 或 `4` 组 `p_bits` 执行局部重拟合（仅 `< 40 ops/block`），实测在 `r = 0.012..0.06` 拉丝金属接缝页上较无引导 `Mode 6` 将三光源 GGX 着色 PSNR 从 **`17.53 dB` 拉升至 `41.60–48.51 dB`（`+24.07 ~ +30.98 dB`），`FLIP Mean` 从 `0.0942` 压至 `0.0144–0.0254`**。
3. **调整三 · 单核融合 `FusedMicroNtcGuidedBc7Bc5CS`（外积流式累加锁死 `<= 28 VGPR` 零溢出 + 零中间 `RGBA8` 直出三平面）**：
   - 仅在 VT 新瓦片流送入驻帧异步派发 `@workgroup_size(64, 1, 1)`（每 `144²` 瓦片 `1,296 / 4 = 324` WGs = `9 × 36`），**稳态渲染帧 `0.00 ms / 0 额外 VGPR`（100% 走免费硬件 `BC7/BC5` TMU）**。
   - `16 -> 32 -> 32 -> 8` `f16` 权重（`16×32+32 + 32×32+32 + 32×8+8 = 1,864` 参数 = **`3,728 B`** = `233 × vec4<u32>`）置于 `var<uniform>` 常数缓冲（100% 驻留 Turing 每 SM `64 KiB` Constant Cache 经 `LDC` 广播）；激活函数采用零 `exp()` 的 `LeakyReLU(0.125)` 与线性截断输出，100% 避开 Turing SFU `1/4` 吞吐瓶颈。
   - **消除 `h1[32]` 寄存器数组**：第 2 隐藏层神经元 `h1_o` 算出即向 `acc_out: array<f32, 8>`（或 `array<vec4<f16>, 2>`）做流式外积 FMA 累加，使 `enable f16` 路径峰值寄存器锁死在 **`~24–28 VGPR`**（纯 `f32` 回退路径 `~40–44 VGPR`，`lmem spill == 0`）。
   - 寄存器内一次产出 8 通道纹素后，时分复用同一份 `5,632 B`（`5.5 KiB`）`var<workgroup> shared_temp`（`TU117` 单 SM 可驻 `11` WGs，保住 `64 KiB` L1）依次调用仓内 MIT `EncodeBlockCS` 直出 Plane 0/Plane 2 `BC7`，并以去工作组原子归并版的仓内 MIT `betsy_pack_bc4_indices`（原 `betsy_bc4_bc5.ts:90-91` 使用 `atomic<u32>`）直出 Plane 1 `BC5`，接 `copyBufferToTexture` 刷入物理图集；Worker 端复用 `GeometryZstd.ts` 解压字节流，GPU 暂存从 `72 MiB` 缩至 **`<= 2 MiB` 环形缓冲**，`SharedTableGroup.pagesByOffset[localOffset]` 对材质独占 8 通道资产升级为 `(r, g, b)` 三平面成组准入/驱逐。
4. **调整四 · 离线 RDO 双门禁自动择优器（数学锁死全场景 Cycles `FLIP <= 0.05` 零退化）**：
   - 真机实测复现了 `arXiv:2612.12666` 交叉律：在大片纯色+锐利几何贴花（如工业喷漆字模）上，离线 `bc-page + Zstd-9`（`0.574 B/tx`，`FLIP = 0.0090`）比达标 NTC（`0.854 B/tx`，`FLIP = 0.0375`）更小且更准；而在极高熵碎石+`r = 0.022` 镜面水洼上 NTC 处于 `FLIP = 0.0543` 临界边沿。
   - 因此 `ImageTextureCook / asset-core` 对每个 `528×528` Super-Tile 执行**离线双门禁判定**：**仅当 `NTC_zstd_bytes <= 0.85 * BC_zstd_bytes` 且三光源 OpenPBR 校验 `tile_FLIP_mean <= 0.045`（`@ 37.84 ppd`）时发射 `kind: "ntc-guided-bc"`；否则无损自动回退至 `kind: "bc-page"`（或可选接入 Apache-2.0 `Basis Universal v2.5 XUBC7` `3.5–5.6 bpp` 比特级无损 `BC7` 超压缩块）**。

**五项强制工程护栏（堵死实产边界漏洞）：**
1. **`exact-r` 无损直通与色彩空间隔离**：`ImageTextureProduct.ts:40, 56-64` 中面向 `MASK` 植被/铁网的 `exact-r`（`nvtt-bilinear-coverage-v1`）精确 Alpha 覆盖平面**严禁进入神经网络拟合**，保持无损直通以守住 G.5 植被覆盖率不漂移；`Plane 0`（sRGB 编码）与 `Plane 1/2`（线性法线/ORM）训练与输出解码空间严格区分，禁止线性截断引入暗部量化或法线长度畸变。
2. **非 8 通道、HDR Emissive 与跨材质共享贴图分流**：仅**材质独占的标准 8 通道三平面 PBR 资产**启用 `ntc-guided-bc` 与 `SharedTableGroup` 成组驻留；跨多材质复用的单平面共享贴图、`1/2` 平面资产、`BC4` 标量图及 `> 1.0` HDR 自发光贴图一律自动路由至单平面 `bc-page / XUBC7`，避免共享引用计数与成组淘汰冲突。
3. **离线烘焙快/慢双档与内容哈希增量缓存**：`ImageTextureCook` 强制拆分 **`cook:dev`（零神经训练，秒级直出 `bc-page + Zstd`，不阻塞日常迭代）** 与 **`cook:release`（GPU 批量训练 + RDO 双门禁，按源码贴图内容哈希增量缓存，只重训变更 Super-Tile）**。
4. **跨 `528×528` Super-Tile `8 px` 重叠裙边一致性门禁**：不同 `528×528` Super-Tile 各自拥有独立 MLP 权重，离线训练需对 `8 px` 裙边区域加权约束，并在 G.6 验收加入跨 Super-Tile 边界 `8 px` 重叠区误差检测，杜绝 `-1.58` MIP + 16× 各向异性采样下的 `512 px` 方格接缝。
5. **`4 GiB` 显存削减优先级**：在 `Uber-VT-Pure` 全员进 VT + `-1.58` MIP 偏置下，**优先保住 `128–144 MiB` 物理图集槽容量防页抖动**，主要裁减虚高的 `smallPromotionBudgetBytes`（`256 → <= 32–48 MiB`）与 `ImageTextureTranscoder` 暂存（`72 → <= 2 MiB`）。

**Chrome Dawn WebGPU + `libzstd` (Level 9) + D3D11 硬件解码 + `37.84 ppd` OpenPBR 三光源 GGX 原型验证基准（单瓦片 `144² × 8 ch`，裸 `2×BC7 + 1×BC5 = 62,208 B = 3.000 B/tx`）：**

| 测试材质原型 / 流送架构 | Zstd-9 载荷 (`B/tx`) | 1650 Ti / 2060S 24 物理页 GPU 耗时 | P0 `BC7` PSNR / `BC5` 法线角误差 | 三光源 GGX `FLIP Mean` (`< 0.10` 占比) | RDO 双门禁裁决 |
|---|---|---|---|---|---|
| 现役独立 `AVIF` + `DirectXTex Try456+Try137` + `Betsy BC5` | `~1.170`（100×2K 约 `624 MiB`） | `3.044 ms` / `1.321 ms`（稳态限流 2 页/3 帧） | YCbCr 易损光滑法线/粗糙度 | 高光边缘振铃风险 | **由 G.6 替代** |
| 朴素 `NTC` + 现役无引导 `Try137` / 或强制单子集 `Mode 6` | `~0.340–0.693` | `Try137` `3.607 ms` / `Mode 6` `0.21 ms` | 拉丝金属接缝 `Mode 6` 着色崩至 `17.53 dB` | `0.0942`（`86.6%` **失败**） | **显式否决** |
| **`brushed_metal_r002`** · 单核融合 `TV-MicroNTC + u16 Guided-BC7` | **`0.302–0.693`**（省 **`4.3×–10.0×`**，较 Zstd-BC 省 **`2.1×–4.7×`**） | **`0.208 ms` / `0.095 ms`**（快 **`14.6×`**） | `37.70–45.05 dB` / `1.23°–2.56°` | **`0.0144–0.0254`（`99.6%–100%` PASS）** | **选中 `ntc-guided-bc`** |
| **`foliage_leaf_cutout`** · 单核融合 `TV-MicroNTC + u16 Guided-BC7` | **`0.683–1.097`**（`V1` 远景档 `0.193` 省 `15.5×`） | **`0.208 ms` / `0.095 ms`** | `38.41–43.44 dB` / `1.12°–2.76°` | **`0.0192–0.0348`（`94.6%–96.9%` PASS）** | **选中 `ntc-guided-bc`** |
| **`hazard_stencil_decal`** · 双门禁对比（NTC `0.854` vs `bc-page` `0.574`） | **`0.574`**（自动选 `bc-page` Zstd，省 `5.23×`） | **`0.017 ms` / `0.013 ms`** | `55.71 dB` / `0.010°`（NTC V3 达 `43.16 dB`） | **`0.0090`（`99.9%` PASS；NTC V3 `0.0375`）** | **门禁择优 `bc-page`** |
| **`cobblestone_wet` (`r=0.022`)** · 双门禁对比（NTC `FLIP 0.0543` vs `bc-page`） | `2.547`（或 `XUBC7` 无损 `~1.72`；NTC V3 `1.79`） | `0.017–0.037 ms` | `46.32 dB` / `1.824°`（NTC V3 `39.51 dB`） | **`0.0289`（`97.1%` PASS；拦下 `0.0543` 临界块）** | **门禁兜底保真** |

## 9. C7 · 真值、Roofline 与 `Ruler-v2` 证据资格

### 9.1 第一项可实施设计：测量闭环

沿用 `EcpAuditReadback`、`AgentBridge`、`tools/diagnostics`、已有 oracle 与 validation lab。Capture 开启时，在每个产品最后一次有效写入之后、alias 或退休之前插入明确的图内读取。读回异步完成后才解析。时间测量与重型 AOV 捕获分开运行，按输入轨迹、构建和提交身份关联。关闭 Capture 时专属图节点、分配、清零和读回均归零。

| 采集点 | 生产者与目标字段 | 消费者及自检 |
|---|---|---|
| 可见性与速度 | `FinalPixelAbi.ts` 的 21+21+22 bit seed，按 `temporal_reproject_pixel` 的静态、刚体、WPO、天空分支取 motion、expected depth、valid、身份和 jitter | A2 的 `EcpAuditReadback.ts` 复用生产重投影，输出当前减上一帧的无抖动像素速度。静态相机平移已有解析对照，刚体、风场、虚像运动（`R9`）与天空按动态矩阵分别核验 |
| 物理合成与天光解耦分项 | `opaque_deferred_lighting.ts` 的 11+ 子项（B 已闭合 `term_local_diff / term_local_spec`；E 借 `octFiltered.a` 闭合 `EnvDirect` vs `MultiBounce` 漫射与镜面拆分） | `component-ledger`、`physical-stage`、`terms-check`。内部闭合 `abs(Σterms−total) <= 0.1%` 与外部对 Cycles 逐子项 RGB 有符号/绝对残差双检 |
| 环境、介质与重建 | 分别读雾前 HDR、环境/OIT 后真实重建输入（`taa.input`）、TSR 直接输出（`taa.output / post_taa_hdr`，独立透明与 RCAS 前）、独立透明后与 Present 显示后 | 隔离介质段 `(T,S)`、TSR 重建、独立透明与 Present RCAS 对能量与清晰度的各自影响；按 `ownerFrame === jitterDelta.frameIndex` 与 `commitSerial` 强校验帧同步 |
| 分级混合反射 | 区分 `HybridReflectionsRuntime` 追踪（屏幕 Hi-Z vs `Merged-CWBVH-8` 世界三角命中率）、降噪后 `refl_raw`、解耦天光锥与乘 BSDF 后的 `specInd`，含 `R9` 虚像速度 | 按工作分辨率映射到同域掩码；在 `H/M5–M7` 增加 in-pass 命中层级计数器拆分屏幕命中、精确三角命中、SDF/SHaRC 命中与天空逃逸 |
| 计时、完备覆盖率与内存 | 记录 `scopeId + occurrence + passId + variant + active counts`、生产 union/span、`modeledTimeCoverage`、唯一物理分配字节、峰值与退休 | `roofline-ledger`、`roofline-model`（`Ruler-v2` 完备规则）、资源审计与四腿 ABBA。未建模热点占比超限、丢样本或不支持未量化时间戳一律拒绝放行 |

### 9.2 真值判定与 `Ruler-v2` 九大标尺漏洞闭环

深度审计 `tools/diagnostics/` 发现原校验与 Roofline 标尺存在 **9 处会误放行缺陷或锁死终局门禁的漏洞**。V2 通过 **`Ruler-v2` 标尺升级**逐一锁死，确保后续 `C → J` 每张卡的物理与性能裁决 100% 严丝合缝：

| 标尺漏洞定位（原状态） | 后果与失真量级 | `Ruler-v2` 闭环机制与执行状态 |
|---|---|---|
| **1 · `parity.mjs` 默认 `128 spp + OIDN` 且 `1024 spp` 单种子 `JOD 7.03` 蒙特卡洛封顶**（`parity.mjs:27`, `oracles/t1-cycles/index.mjs:40`） | 漏传 `--reference` 会拿 `128 spp + OIDN` 糊化参考判分；传 `--reference`（`1024 spp` 不降噪开焦散）时双种子自评 `JOD = 7.025/7.069`、`FLIP = 0.1014`，永远无法分辨 `JOD >= 9.5 / FLIP <= 0.05` | **已落地代码与单测**：`oracles/t1-cycles/index.mjs` 新增 **`combineT1SeedEnsemble`**（`K >= 2` 独立种子线性 `.f32` 无偏均值，方差按 $1/K$ 衰减且附分半自噪声 MAD，零 OIDN 幻觉）；`compare-renderers.mjs` / `parity.mjs` 支持 **`--seed-count <K>`**（终局判定取 `K = 8..16` 即 `8192–16384 spp`）与 **`--require-judge`**（硬拦 `128 spp + OIDN` 为 `INVALID`），`t1-judge-floor.py` v2 同步校验不重叠种子集成对可分辨性 |
| **2 · `roofline-model.mjs` `148/204` Scope 未建模豁免 + `ContactAO` `4×` / `Scope 241` `4×–8×` 下限虚高**（`lib/roofline-model.mjs:250, 412, 445, 604`） | `ReSTIR DI`、`Cloud/CloudIBL`、`FogView`、`VSM` 等未建模 Scope 被静默跳过；`ContactAO` 按全屏计 `0.216 ms`（实为半屏 `0.054 ms`）；`Scope 241` 硬写 `261,120` 条 SDF 射线与 11 遍全纹素读写虚抬至 `0.541 ms`，将 `3.48 ms` 屏幕探针债务伪装成 `15.6% >= 15%` 放行 | **已落地代码与单测**：修正 `ContactAO` 默认 `quarterPixels`（`0.054 ms`）；精细拆分 `GI/screen *` 13 阶段真实每探针/每射线/50% 离屏 SDF 下限（`3.48 ms` 现如实触发 `roofline-debt`）；补齐 `ReSTIR DI (367,368,374)`、`GI/rough specular (348)`、`GI/LBVH (357)`、`Cloud/CloudIBL (256–264,288–295,302–303)`、`Fog/FogView/LightShafts (265–267,301,346–347,350–352)`、`VSM/LocalVSM (198–210,300,336,341–343)`、`Transparency/Bloom` 与 `HybridReflectionsRuntime` 规则；`evaluateSteadyRoofline` 新增 **`modeledTimeCoverage` 与 `minModeledTimeCoverage` 防豁免门禁** |
| **3 · `compare-metrics.py` 与 `parity.mjs` 漏判产品合同要求的 `FLIP 中位数 <= 0.05` 及局部最差 ROI / HDR 门禁** | 仅检 `flipMean <= 0.05`，无法执行 `PRODUCT.md` / `P5` 的中位数硬门槛，也无法在标定后启用 `worstRoiMeanMax / hdrFlipMeanMax` | **已落地代码与单测**：`compare-metrics.py` 输出 `flipMedian` 与 `hdrFlipMedian` 并展示于 `ab.html`；`parity.mjs` `gate()` 自动执行 `flipMedian <= flipMedianMax` 门禁及可选 `worstRoiMeanMax / hdrFlipMeanMax` 门禁 |
| **4 · `T2` 超采样参考保留上游 GI/反射有偏历史与 `BS-1` 钳制**（`oracles/t2-reference.mjs`、`knobs/registry.json`） | `setT2` 冻结世界累积 `pre_taa_hdr`，但上游 `SHaRC` / `ScreenProbes` / `HybridReflections` 自身的截断、缺页或漏光完全留在 `U` 中，导致 `E − U → 0` 时 `U − C` 仍大错 | **写入硬性适用域铁律**：**`T2 (U)` 仅允许审判 `TSR` 时域重建层（`E − U`），绝对禁止用作 GI、反射、AO、云雾或材质的物理无偏真值**；上游光传输必须直接对 `T0` 解析解、`T1` 多子线性集成 Cycles 与 `T3` 封闭腔体多跳白炉判定（`U − C`） |
| **5 · 室外动态体积云、破云光柱与冬季天空缺专属 Proving-Ground 选例与真值**（`source-map.json:108`） | 修改 `clouds.ts`、`atmosphere/` 或 `native_surface_weather.ts` 原先未联动 `pg-lighting-parity` 天井/光束位姿，且缺固定三维云密度场对 Cycles OpenVDB / `sebh` 路径追踪的 `W-T0 / W-T1` 用例 | **`source-map.json` 已更新并单测**（天气/大气/云 shader 自动选中 `pg-lighting-parity` + `pg-seed-gi-lab` + `pg-t3-white-furnace`）；E 与 I 卡按[计划 V2](#52-usgrf-统一动态天空-云体-闪电-体积雾辐射场pillars-1--5)落地同密度场 OpenVDB Cycles 体积对标与 `W6` 3 帧闪电脉冲零鬼影负控 |
| **6 · `term-attribution.mjs` 中 `EnvDirect` 与 `MultiBounce` 长期 `PENDING`**（`lib/term-attribution.mjs:35, 37`） | 天光直达与室内表面多跳混在同一 `term_gi_diff / term_spec_ind` 内，阴天云光偏亮与多跳偏暗互相抵消无法定位 | **由 Pillar 2 架构自然闭合**：E 卡实装 `octFiltered` 天光-反弹解耦后，`V_sky * SkyCloud` 直写 `EnvDirect`、`octFiltered.rgb / SHaRC` 直写 `MultiBounce`，与 Cycles Light-Group 逐通道闭合 |
| **7 · `pg-t3-white-furnace` 仅测全关次级效果的单跳白炉，缺多跳 `GI + 反射 + AO` 封闭腔体守恒检测**（`detectors/furnace.mjs`） | 一开 `GI + SSSR + ContactAO` 就会暴露 `AO * GI` 二次压暗或 `r ∈ [0.18, 0.45]` 反射/探针双重计入增亮，旧单跳白炉完全盲视 | **已落地代码与单测**：`detectors/furnace.mjs` 新增 **`detectClosedCavityFurnace`**，按 `mirror [0,0.15)`、`glossy [0.15,0.45)`、`rough [0.45,1.0]` 三档粗糙度同步卡死腔体能量增益、AO 损失与跨档接缝跳变（`<= 2.5%`） |
| **8 · `component-ledger.py:316` `3×3` 轮廓腐蚀挖空接触缝/均值抵消/色度盲视，且微遮蔽、镜面遮蔽、双瓣清漆与曲面 `R9` 缺自动物理检测器** | `:316` 膨胀剔除物体交界 `3 px` 恰好隐身桌腿接触漏光与凹槽镜面漏光；全图均值比与纯亮度漏检空间正负抵消及清漆双瓣色度串扰；`ContactAO_1m2` 纯吸收 `1.2 m` 口径与 `< 0.35 m` 多跳域错配 | **已落地代码与单测**：① `component-ledger.py` 新增未腐蚀 **`contactRim` 交界接触环带独立账本**、`p95AbsLog2` 反抵消分位数、`p95ChromaErr` 归一化色度误差及 `clearcoat_rough_base / clearcoat_glossy_base` 分层（`--self-test` 含负控）；② 新增 **`detectors/occlusion-reflection.mjs`** 四大自动检测器（`detectThinBlockerOcclusion` 薄件透光与重叠带零双乘、`detectDirectionalSpecularOcclusion` 掠射向缝抑制/向窗保亮、`detectDualLobeClearcoatSeparation` 双瓣色度能量分离、`evaluateCurvedVirtualMotion` 三维 Fermat 平面/凸球动体虚像 `EPE <= 0.25 px`） |
| **9 · `roofline-model.mjs:490` 将 `1/8 VT 反馈` 虚抬 `116×`、表面 4 Pass 重复计入 `400%` 像素掩盖 `!usesVt` 溢出债务，且共面 Winner、双 Mip 接缝、稀疏闭包池与冷 PSO/VSM 长尾缺自动门禁** | `:490` 把 `1/64` 分辨率 `Geometry/HW 1/8 VT Feedback` 按全屏 `58 MB` 计下限，且对 `Fast MRT / Ext MRT / NativeSurface / VT FB` 各计 `100%` 像素，使 `4.51–6.42 ms` Compute 溢出逃过 `roofline-debt`；共面覆写、`:461` 索引截断丢面、暴雨 `RT3` 膨胀与 `:34` `<= 4096` VSM 旁路无 L0 拦截 | **已落地代码与单测**：① `roofline-model.mjs` 将 `HW 1/8 VT Feedback` 修正为 `1/64` 屏 `eighthPixels`（`< 0.005 ms`），按真实像素分摊 `2B-Uber / MicroVisAttr / TileClosureShade / NativeSurface` 下限（`4.51 ms` 溢出即刻触发 `roofline-debt`）并补齐 `weather` P4 零驻留规则；② 新增 **`detectors/surface-closure-pso.mjs`** 五大自动检测器（`detectCoplanarWinnerCorruption`、`detectVtMipSeamAndIndexSpill`、`verifyProvokingMeshlet8Bit`、`auditSparseTileClosurePool`、`auditPsoColdCompileAndStreamingTail`） |

| 参考 | 证明对象 | 限制与负例 |
|---|---|---|
| T0 | 原始三角/解析光源与光段、速度、均匀体积、细线与频响 | 近裁面必须裁切，位置/单位/法线独立验证；分段遮挡不能仅靠中点步进宣称解析精确 |
| T1 | 与 Cycles 同材质、同相机、同光源、同 VDB 云雾密度场及同一引擎显示变换的物理和视觉对照 | 迭代定位可用 `128 spp`，正式签认强制 `--require-judge` + 多子线性集成（`--seed-count 8..16`，不降噪、`Filter Glossy 0`、焦散开，辅以 `--no-caustics` 分解）；禁止给参考添加引擎同款截断 |
| T2 | 同一仿真时刻的引擎重建输入超采样参考，**仅用于隔离 `TSR` 时域重建损失（`E − U`）** | **严禁把 `T2` 当作 GI / 反射 / 云雾的物理真值**；切镜与重访由 C 闭合确定性冷态复位 |
| T3 | 单跳 BRDF/BTDF 白炉 + **封闭腔体多跳（`GI + HybridReflections + AO_mb` 全开）白炉**、互易性、`R+T+A`、介质分段恒等式 | 吸收材料允许 `R+T<1`；单位反照率或解析稳态辐射腔体内三档粗糙度均须守恒且接缝步差 `<= 2.5%` |

### 9.3 从 Blender 参考到可判定的画质差距

**设计目标。** 先回答引擎上限能否再现离线路径（`U − C`），再回答实时摊销与超分重建损失（`E − U`）。为每次比较固定同一世界时刻和像素支持域。在线性、同域并且三者都有效时，逐像素保存 `E−C=(E−U)+(U−C)`。三项互相抵消时保留各自绝对误差。JOD、FLIP 均值/中位数和百分位是非线性指标，三组图各自打分。

| 可见结果 | 优先查的证据 | 回到哪个 owner |
|---|---|---|
| C 的两次独立种子集成彼此不稳定，或增加路径深度后能量变化 | 增加 `--seed-count K` 检查 `t1-judge-floor.py` `gateResolvable`、反弹深度、像素滤波与导出身份 | 诊断参考层先达到 `gateResolvable: true`，保留引擎候选 |
| U 与 C 都在同一表面稳定，方向或能量仍不符 | 首交身份、`EnvDirect / MultiBounce` 分项、`octFiltered.a` 天光可见度、`WorldWeatherClipmap`、灯源集合与介质段 | B/C/E/F/G/H/I 中最先产生差异的产品 |
| U 与 C 接近，E 在运动、闪电脉冲、失效或去遮挡后偏离 | 冻结当前几何，分别检查 `SkyCloudField` 0 帧更新、`SHaRC 2.0` 快慢双窗重置、`R9` 虚像速度与 `TSR` 深度去遮挡 | F/H 的动态光传输与 `TSR-a / TSR-b` 分别核账 |
| E 和 C 的线性结果接近，显示或细节仍不符 | 曝光、色域、RCAS 过冲、透明合成、视距、斜刃 `MTF50` 和显示自检 | 显示及对应后处理 owner，保留原始 HDR |
| E 与 C 看似匹配，U 显著偏离 C | 检查 `EnvDirect` 过亮与 `MultiBounce / AO` 过暗的正负抵消，或封闭腔体白炉跨粗糙度接缝 | 保留失败的物理分项与白炉对照，禁止用总分抵扣 |

### 9.4 硬件成本与证伪

对每个真实生产范围先给最小有效工作 `Wmin`，另列实际执行工作 `Wexec`。`Tfloor=max(Bdram/BWdram, BL2/BWL2, Ffp32/Pfp32, Ffp16/Pfp16, Ntex/Ptex, Nspecial/Pspecial, …)`，单位统一为秒。`η=Tfloor/Tmeasured`。正式审计要求 `modeledTimeCoverage >= 0.85`（防止新增重型 Pass 因未写成本规则被静默豁免）。

对减少工作的候选，用 `ΔT(h)=F+N[Cprobe+h·Chit+(1−h)·Cmiss−Cbase]`，按 0/50/100% 命中率列时间和字节。Turing（CC `7.5`）以每 SM **`64 KiB = 16,384` 个 32-bit 寄存器**（4 个 sub-partition × `4,096` regs，粒度 `256` regs/warp；`<= 64` regs/thread 即达 `32` Warps = `100%` 理论满占用）、`32` warp（`1,024` 线程）、`16` block、`96 KiB` 统一 L1/共享内存（`32 KiB SMEM + 64 KiB L1` 或 `64 KiB SMEM + 32 KiB L1`）以及每 SM `16` 条/周期 `pipe_xu`（SFU/F2I/POPC，为 FP32 FMA 吞吐的 `1/4`）为硬物理边界：Compute 热核须将 `WG=64` 共享内存控制在 `<= 7 KiB`（理想 `<= 4 KiB` 以保住 `64 KiB` L1）。**WebGPU WGSL 寄存器与溢出双轨裁决口径（2026-12-14 硬件校准）**：① **强制双零溢出红线**：`tools/audit/shader-isa-audit.mjs`（AMD RGA `gfx1100`）与本机 Nsight Graphics（Turing 实卡）均严格 **`0 B` spill（`lmem spill == 0`）**；② **废除拿 RGA `gfx1100 <= 40–44 VGPR` 当一票否决线**（该数字源于无 TLAS/无越界检查的手写 CUDA PTX 论文，且 RDNA3 `106` SGPR 限制与 Turing 独立寄存器文件不可等同），改为 WebGPU 静态参考线（`vbao_half_res <= 56 VGPR`、纯阴影遍历核 `<= 56–60 VGPR`、通用命中核 `<= 64–72 VGPR`），并**以正常 Boost 频率下的真实 GPU 时间戳 `kRays/ms` 与 Roofline（含 `pipe_xu` 算力下限）作为最终性能裁决**，严禁锁频跨频折算。硬件约束见 [Turing 指南](https://docs.nvidia.com/cuda/turing-tuning-guide/index.html)、[Khronos SIGGRAPH 2026 WebGPU 路线图](https://www.khronos.org/assets/uploads/developers/presentations/WebGL%2BWebGPU_-_SIGGRAPH_Jul26.pdf)、[WebGPU](https://gpuweb.github.io/gpuweb/) 与 [WGSL](https://gpuweb.github.io/gpuweb/wgsl/)。

## 10. 选型依据与迁移边界

| 参考（2017–2026 工业界与学术前沿） | 借鉴机制与 EEngine `USGRF` / `TSR v2` 落地边界 |
|---|---|
| [Haydel 等，HPG 2026 *Memory-Efficient BVHs with Merged Nodes*](https://graphics.cs.utah.edu/research/projects/bvh-merged-nodes/)、[Ylitie 等，HPG 2017](https://research.nvidia.com/sites/default/files/publications/ylitie2017hpg-paper.pdf)、[TinyBVH](https://github.com/jbikker/tinybvh)（MIT） | 定型 `Merged-CWBVH-8`：80 B 八叉量化节点 + 共享平面合并（省 `48.3%` 体积 / `-15.8%` 流量）+ `36 B` 内联三角 + `uint2` 位栈 + `4 KiB` LDS 短栈，Turing `WG=64` 达 `10/32–16/32` Warps（活跃 lane 较 `WG=1` 提升 `20×–32×`）且保住 `64 KiB` L1（`21.8× / 4.4×` 提速） |
| [Silvennoinen, Sloan 等，HPG 2025 Best Paper *Spherical Harmonic Exponentials*](https://cim.mcgill.ca/~derek/files/publication-files/silvennoinen-sloan-iwanicki-nowrouzezahrai-spherical-harmonic-exponentials-for-efficient-glossy-reflections-untitled-2025.pdf) | 吸取其方向分解思想并针对屏幕探针定量验证：证明 9 系数 `L=2` 不足以表达 `r < 0.5` 光泽（需 `L=5` 33 系数），故屏幕探针主路径采用 **`0 B` 增量 `octFiltered` 天光-反弹方向解耦**（误差降 `4.5×`），33 系数 `SH-Exp` 仅留作局部多温区天空视差探针可选扩展 |
| [Sousa，SIGGRAPH 2025 *FAST AS HELL: idTech 8 GI*](https://advances.realtimerendering.com/s2025/content/SOUSA_SIGGRAPH_2025_Final.pdf)、[Ubisoft *AC Shadows / Snowdrop* SIGGRAPH 2025](https://advances.realtimerendering.com/s2025/content/Advances%202025%20-%20Raytracing%20the%20world%20of%20Assassin's%20Creed%20Shadows.pdf)、[IO Interactive *Smolder* SIGGRAPH 2026](https://advances.realtimerendering.com/s2026/index.html) | 借鉴无硬件 RT 下的紧致八面体天光可见度解耦、动态天气空间场驱动干湿积雪材质一致性及主机级 60/120 Hz 严格带宽裁剪 |
| [AMD FidelityFX *Brixelizer GI*](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)、[Capsaicin GI-1.2](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/tree/914b91596cd119eda85fbc1d3c7ee6ac391b1452/src/core/src/render_techniques/gi1)、[Kajiya](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)、[VisCache](https://github.com/ManuelKugelmann/VisCache) | 稀疏距离场级联扩至 `L2 ±161 m`；`SHaRC 2.0` 活跃槽位压实 + `SH-L2` 屏幕探针回灌 + 快慢双窗（`M=2 / M=24`）方差触发同帧历史重置（`T_95% = 1` 帧，0 黑块） |
| [Freeman & Sannikov 等，2026 *Split Radiance Cascades*](https://arxiv.org/abs/2607.20384)、[`@pmndrs/gi` Split-RC](https://github.com/pmndrs/gi/blob/main/docs/radiance-cascades/PLAN.md) | 实算对比后**否决纯 3D Split-RC 作为主路径**（1650 Ti 上 `11.4 ms` + `+40.1 MiB` + `49–280` 帧多跳延迟），仅保留其近远场辐射频率拆分思想于 `octFiltered` 解耦中 |
| [Junkins, Kettunen, Lin, Ramamoorthi, Wyman，HPG 2026 Best Paper *Compatibility-Guided Neighbor Selection for ReSTIR*](https://research.nvidia.com/labs/rtr/publication/junkins2026compatibility/)、[GRIS](https://research.nvidia.com/publication/2022-07_generalized-resampled-importance-sampling-foundations-restir)、[NVIDIA NRD REBLUR/PSR](https://github.com/NVIDIA-RTX/NRD) | 用于 `HybridReflectionsRuntime` 兼容性引导时空复用，并推导近轴曲率-横向速度放大率耦合虚像雅可比 $M(\kappa)$ 解决 NRD Issue `#93` 曲面运动物体追踪失锁（`1080p EPE <= 0.05 px`） |
| [Therrien, Levesque, Gilet，2023 *Screen Space Indirect Lighting with Visibility Bitmask*](https://arxiv.org/abs/2301.11376)、[Jimenez 等，SIGGRAPH 2016 *GTAO & GTSO*](https://www.activision.com/cdn/research/Practical_Real_Time_Strategies_for_Accurate_Indirect_Occlusion_NEW%20VERSION_COLOR.pdf) | 定型延迟着色内联 `16×16` 复用 LDS **`32-bit` 可见性位图（`VBAO`）+ 探针条件区间分裂多跳比 $W_{\text{micro}}(\rho)$ + `Bitmask-GGX` 方向镜面锥按位求交**，消除薄件无限厚黑墙（`-19.2% → +1.4%`）、重叠带二次压暗与掠射镜面漏光 |
| [Guerrilla *Nubis³* SIGGRAPH 2023/2024](https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis%20Cubed.pdf)、[Hillaire EGSR 2020](https://sebh.github.io/publications/egsr2020.pdf)、[Wicked Engine](https://github.com/turanszkij/WickedEngine/blob/42f03d3b89adf2afe6087555b8d96e6399a24dd2/WickedEngine/shaders/volumetricCloud_shadow_renderCS.hlsl) | 定型 `USGRF` 3 级 `[2048,14000,65000] m`（近场 `16 m/texel`）云 BSM + `64×64×16` 三维云双散射光照体（含闪电体发射，主步进降至 3 tap/步）+ `0.06 ms` 零帧 `SkyCloudField` + Froxel `(LocalGI, V_sky)` 耦合 |
| [FidelityFX FSR 3.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)（仓内 `passes/fsr3/` · MIT）、[`@pmndrs/upscaler`](https://github.com/pmndrs/upscaler)（MIT）、[Frozen History](https://arxiv.org/abs/2610.15752) | 移植 3-Pass `Native TSR v2`：4 帧同向振荡、9-tap 薄脊线锁、视角自适应深度去遮挡、8 帧 `rgba32uint` 块阴影变化（与几何锁解耦）、`2×2` 防振铃与独立 `r8unorm` 归一化收敛历史 |
| [Lazarek 等，GPU Zen 4 (2026) *Visibility Buffer & Deferred Rendering in DOOM: The Dark Ages*](https://dokumen.pub/gpu-zen-4-advanced-rendering-techniques.html)、[Wihlidal，GDC 2024 *Nanite GPU Driven Materials*](https://media.gdcvault.com/gdc2024/Slides/GDC+slide+presentations/Nanite+GPU+Driven+Materials.pdf)、[Olejnik，SIGGRAPH 2026 *COD MW4 Hybrid F+/V+*](https://advances.realtimerendering.com/s2026/content/SIGGRAPH2026%20-%20Micha%C5%82%20Olejnik%20-%20Variable%20Rate%20Ray%20Tracing%20in%20COD%20MW4.pdf) | 定型 `Hybrid 2B-Uber`（`86%` 大三角零分支纯 VT 硬件光栅）+ `MicroVisAttrInterpolate`（`<= 36 VGPR` 解耦 `14%` 微三角透视重心插值），兼得硬件固定功能插值吞吐与微三角零 quad 浪费 |
| [Hillaire & de Rousiers，SIGGRAPH 2023 *Unreal Engine Substrate*](https://advances.realtimerendering.com/s2023/2023%20Siggraph%20-%20Substrate.pdf)、[OpenPBR 1.1](https://academysoftwarefoundation.github.io/OpenPBR/)、[Cycles 微表面](https://github.com/blender/blender/blob/353a351c3e3f6f25e3f13efb9609c75a44f23aa5/intern/cycles/kernel/closure/bsdf_microfacet.h) | 定型 `8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B/px`）稀疏材质闭包池与天气零 `RT3` 解耦，退役 `31.64 MiB` 全屏 `RT3` 与 `40 B` 非标 MRT，完整承载 OpenPBR `F82-Tint / EON / Coat Δ & η_s / Fuzz / Anisotropy / Thin-Walled` |
| [Kapoulkine `zeux/meshoptimizer` (`meshopt_generateProvokingIndexBuffer` · MIT)](https://github.com/zeux/meshoptimizer/blob/master/src/meshoptimizer.h)、[`Sunset-Flock/Timberdoodle` (Apache-2.0 · *GPU Zen 3* VSM)](https://graphics-programming.org/blog/virtual-shadow-maps)、[Chromium Dawn `#592718538`](https://issuetracker.google.com/issues/592718538)、[`luma.gl` `#3425`](https://github.com/visgl/luma.gl/issues/3425) | 可移植 `8-bit` 循环保向首顶点编码无损恢复索引 MRT `local_primitive`（省 `66.7%` VS 调用，零非标扩展）；VSM 簇页三角发生量预算与 **6 级 `2-bit` `HPB` 脏页金字塔（`13.36 KiB`）**将 `O(簇×脏页)` 降为 `O(1)`；单 `GPUShaderModule` + WGSL `override` 特化将冷起 PSO 编译窗从 `47.6–110.1 s` 压至 `2.9–4.0 s` |
| [Heitz, Hill & McGuire，i3D 2018 *Combining Analytic Direct Illumination and Stochastic Shadows*](https://www.researchgate.net/publication/390921895_Linearly_Transformed_Spherical_Distributions_for_Interactive_Single_Scattering_with_Area_Lights)、[Heitz，JCGT 2018 *Sampling the GGX Distribution of Visible Normals*](https://jcgt.org/published/0007/04/01/)、[Narkowicz & Costa，SIGGRAPH 2025 *MegaLights*](https://advances.realtimerendering.com/s2025/content/MegaLights_Stochastic_Direct_Lighting_2025.pdf)、[AMD FidelityFX *Hybrid Shadows / Classifier / `FFX_DNSR`* · MIT](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK)、[Epic *UE 5.0–5.7 Virtual Shadow Maps & SMRT / Receiver Mask*](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-shadow-maps-in-unreal-engine)、[Arm Mali G2 *Foliage OMM* (2026-10)](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/reducing-ray-traced-shadow-costs-for-foliage-with-omm-moku-results-on-arm-mali-g2) | 定型校准版 **`V2-H2-Ultra`** 阴影终局：① 结合 MIT `FFX` 半影分类与公开半影方程构筑后验伯努利方差门控椭圆 `SIGMA-Pyramid` + `1080p` 接触直通（零闭源 NRD 代码）及 `0–25 cm groundCoverDepth` 屏幕预步进 + 动态 WPO `SMRT` 并集；② Heitz `GGX VNDF` 反射与 `4×1` 漫射分瓣比值估计器 + 瓦片加权 CDF + `16 B/px` 解调时空降噪（攻克 UE 5.8 `LTC × 标量影` 柱后高光穿透并退役 `32 B/px` ReSTIR 水库）；③ 稀疏索引 `N=3`（`64` 子三角）重心 `SW-OMM` + `SMRT` 包络膨胀 `8×4 ReceiverMask` + `DeferredInvalidationBudget <= 48` 页/帧；④ 通用网格双界面菲涅尔/Beer 有色阴影与 `64×36×32` 共享体素/透明阴影体（显式否决 `CWBVH` 内硬编码圆柱原语焦散特判，通用弯曲焦散归 `I/M6`） |
| [Ye 等，2026-12 *Byte-Compressible Feature Grids for Neural Texture Compression* (`arXiv:2612.12666`)](https://arxiv.org/html/2612.12666v1)、[Vaidyanathan 等，SIGGRAPH 2023 *NTC*](https://research.nvidia.com/labs/rtr/neural_texture_compression/)、[`Basis Universal v2.5 XUBC7` (Apache-2.0)](https://binomialllc.github.io/basis_universal/)、仓内 `DirectXTex BC7` + `Godot Betsy BC5`（MIT） | 定型 RDO 双门禁自适应 `TV-MicroNTC + u16 Guided-BC7` 单核融合转码（严格洁净室自研绕开 `RTXNTC` 专有许可与 `MetalNTC` 非商用限制）：`1/1` 稀疏细节层 + TV 正则 + `3.64 KiB` Constant-Cache `f16` MLP + 仓内 MIT `EncodeBlockCS/Betsy` 单核直出三平面，1650 Ti 24 页转码 `3.04 → 0.21 ms`、暂存池 `72 → <= 2 MiB`，离线 `FLIP <= 0.045` 与字节交叉门禁自动回退 `bc-page / XUBC7` 无损块，并约束 `exact-r` 无损直通、跨 Super-Tile `8 px` 裙边一致性与 `cook:dev / cook:release` 分层 |

上述引用用于算法比较与独立对照。实际移植前按[来源账本](../porting/README.md)核对版本、许可、必要阶段及本地变换。验证侧保留对照，生产侧一次切换完整 producer、消费者、缓存键、清空、失败恢复及退休责任。迁移现有语义断言，删除被替代的生产依赖。选择与证据状态见[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)。
