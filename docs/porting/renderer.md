---
id: porting/renderer
state: current
verifies:
  files:
    - engine/src/render/gi/v3/GiScreenAbi.ts
    - engine/src/render/gi/v3/GiScreenGuide.ts
    - engine/src/render/gi/v3/GiView.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_material.ts
    - engine/tests/oracle/gi-v3-screen-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-screen-fixture.mjs
    - engine/tests/oracle/reference/gi-v3-screen-math.mjs
    - engine/src/render/gi/v3/GiRadianceSolver.ts
    - engine/src/render/gi/v3/GiRadianceAbi.ts
    - engine/src/shaders/gi_radiance.ts
    - engine/tests/oracle/gi-v3-radiance-gpu.mjs
    - engine/src/render/gi/v3/GiHybridQuery.ts
    - engine/src/render/gi/v3/GiQueryAbi.ts
    - engine/src/shaders/gi_hybrid_query.ts
    - engine/tests/oracle/gi-v3-query-gpu.mjs
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelStore.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_voxel-LICENSE.txt
    - engine/tests/oracle/gi-v3-voxel-gpu.mjs
    - engine/src/render/gi/v3/GiBrickPool.ts
    - engine/src/shaders/gi_world_coverage.ts
    - engine/tests/oracle/gi-v3-world-gpu.mjs
    - engine/src/render/gi/v3/GiV3Abi.ts
    - engine/src/render/gi/v3/GiV3Math.ts
    - engine/tests/oracle/gi-v3-planning-gpu.mjs
    - tools/gi-v3/sponza-census.py
    - docs/design/eengine-gi-v3-surface-radiance-2026-11.md
    - docs/implementation/eengine-gi-v3-execution-2026-11.md
    - engine/tests/oracle/view-geometry-group-extent-gpu.mjs
    - tools/pine-forest-pipeline/results-2026-11-16/gpu-geometry-cost.json
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/tests/contract/geometry-traversal-plan-pages.test.mjs
    - tools/pine-forest-pipeline/bark-normal-pilot.py
    - tools/pine-forest-pipeline/finalize-bark-normal.py
    - tools/pine-forest-pipeline/results-2026-11-14/bark-normal-selection-v1.json
    - tools/pine-forest-pipeline/material-prototype-pilot.py
    - tools/pine-forest-pipeline/needle-material.mjs
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/AppearanceRuntimeInputs.ts
    - engine/tools/offline-placement-store.mjs
    - engine/tools/offline-instance-spool.mjs
    - engine/tools/offline-source-image.mjs
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/devtools/SurfaceAuditMetrics.ts
    - engine/src/framegraph/BufferUploadPlan.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GeometryResidencyPolicy.ts
    - engine/src/gpu/GeometryPageDemandAbiV1.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/OffsetAllocator.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/view_geometry_window.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/tests/contract/m3-virtual-geometry-culling.test.mjs
    - engine/tests/oracle/m3-virtual-geometry-culling-gpu.mjs
    - engine/tools/image-payloads.mjs
    - engine/tools/offline-cook-budget.mjs
    - engine/tools/texture-codec/CanonicalResampleNative.cpp
    - engine/src/shaders/alpha_hash.ts
    - engine/src/shaders/alpha_hash-LICENSE.txt
    - engine/tests/oracle/reference/foliage/godot/source.json
    - engine/tools/replace-foliage-image.mjs
    - engine/tools/texture-codec/AlphaCoverage.cpp
    - engine/tools/texture-codec/nvtt-alpha-source.json
    - engine/tools/offline-alpha-coverage.mjs
    - examples/modules/virtual-texture/prepare-tree.mjs
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/ImageTextureSource.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/assets/codec/ImageTextureDelivery.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/tools/asset-core/src/geometry/GeometryCoverageError.h
    - engine/src/devtools/WeatherMetrics.ts
    - engine/src/devtools/FrameQueries.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/shaders/native_surface_frontend.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/shaders/transparent_receiver_bounds.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/WeatherEndpoints.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/shaders/fog.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/weather_endpoints.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/render/program/ZeroGeometryEnvironment.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/OctahedralAtlas.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/sssr_work_prepare.ts
    - engine/src/render/passes/fsr3/Fsr3ShadingChangePyramidPass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/shaders/vsm_admission.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/shaders/vsm_demand_scan.ts
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/tools/offline-geometry-checkpoint.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/src/assets/codec/ImageTextureDelivery.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/tools/repack-asset-release.mjs
    - engine/tools/offline-package-io.mjs
    - docs/design/eengine-surfel-gi-v2-2026-11.md
    - docs/implementation/eengine-surfel-gi-v2-execution-2026-11.md
    - engine/src/render/assets/surfel-gi/source.json
    - docs/design/eengine-user-world-runtime-boundaries-2026-10.md
    - docs/implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md
    - docs/design/eengine-offline-asset-compiler-2026-11.md
    - docs/implementation/eengine-offline-asset-compiler-execution-2026-11.md
    - docs/design/eengine-sssr-reconstruction-2026-10.md
    - docs/implementation/eengine-sssr-reconstruction-execution-2026-10.md
    - docs/design/EEngine-DevTools-System-Spec.md
    - docs/implementation/EEngine-DevTools-Execution-Plan.md
    - docs/design/eengine-vsm-quality-2026-10.md
    - docs/implementation/eengine-vsm-quality-execution-2026-10.md
    - docs/design/eengine-extreme-web-asset-compression-2026-10.md
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/assets/codec/ImageTextureImport.ts
    - engine/src/assets/codec/ImageTextureKtxImport.ts
    - engine/src/assets/PcMaterialTextures.ts
    - engine/src/loaders/gltf/GltfTextureSource.ts
    - engine/tools/offline-asset-catalog.mjs
    - engine/tests/contract/offline-cook-semantics.test.mjs
    - engine/tests/contract/geometry-query-necessity.test.mjs
    - engine/tests/oracle/offline-material-alpha-gpu.mjs
    - engine/src/assets/geometry-product/GeometryProductResidentAttributes.ts
    - engine/tools/asset-core/vendor/meshoptimizer/source.json
    - tools
    - engine/src/gpu/GpuVsmProjectionAbi.ts
    - engine/src/render/assets/vsm
    - engine/src/gpu/GpuVsmAdmissionAbi.ts
    - engine/src/shaders/vsm_admission.ts
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/gpu/GpuShadowBoundsAbi.ts
    - engine/src/render/ShadowMeshletBounds.ts
    - engine/src/shaders/shadow_meshlet_bounds.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GeometryProductBytePool.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GeometryQueryCoverage.ts
    - examples/modules/scgi-cornell-box
    - engine/src/gpu/GPUDescriptorCaches.ts
    - engine/src/render/surface
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/shaders/surface_geometry_completion.ts
    - engine/src/shaders/native_material.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/tests/contract/m1-temporal-seed-codec.test.mjs
    - engine/tests/oracle/m1-native-taa-post-sky-gpu.mjs
    - docs/design/eengine-v6-m1-native-temporal-post-sky-2026-11.md
    - docs/implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md
    - engine/src/gpu/GpuVsmFilterAbi.ts
    - engine/src/render/vsm/VsmFilterNoise.ts
    - engine/src/shaders/atmosphere/runtime.ts
    - engine/src/shaders/atmosphere/sun.ts
    - engine/tests/oracle/physical-sun-disk-gpu.mjs
    - engine/tests/oracle/final-pixel-solar-gpu.mjs
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/NativeMaterialProducts.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareInputsPass.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/tests/oracle/final-pixel-temporal-pull-gpu.mjs
    - engine/tests/oracle/final-pixel-temporal-pull-semantics-gpu.mjs
    - engine/src/shaders/native_execution_bins.ts
    - engine/src/shaders/native_material_products.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/tests/oracle/final-pixel-sun-response-gpu.mjs
    - engine/src/shaders/native_environment_brdf.ts
    - engine/src/render/temporal/GpuRadiometryPass.ts
    - engine/src/render/temporal/ExposureSettings.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/tests/oracle/sky-ibl-dfg-gpu.mjs
    - engine/tests/oracle/sky-radiometry-gpu.mjs
    - engine/tests/oracle/native-material-gpu.mjs
    - engine/tests/oracle/native-surface-integration-gpu.mjs
    - engine/tests/oracle/vsm-shadow-resolve-gpu.mjs
    - engine/tests/oracle/reference/s3
    - engine/src/shaders/native_resolved_position.ts
    - engine/src/render/lighting/FinalPixelLightingPublication.ts
    - engine/tests/oracle/vsm-shadow-receiver-gpu.mjs
    - engine/tests/oracle/native-surface-production-gpu.mjs
    - engine/src/render/ao
    - engine/tests/oracle/ao-functionality-gpu.mjs
    - engine/src/render/reflections
    - engine/src/render/assets/sssr
    - engine/src/shaders/sssr_common.ts
    - engine/src/shaders/sssr_prepare.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/tests/oracle/sssr-algorithm-gpu.mjs
    - engine/tests/oracle/sssr-production-gpu.mjs
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryPageDemandAbiV1.ts
    - engine/src/gpu/GeometryPageScheduler.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GeometryProductGpuAbiV1.ts
    - engine/src/gpu/GeometryProductMultiRuntime.ts
    - engine/src/shaders/environment_ibl.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/gpu/GpuAuthoredEnvironment.ts
    - engine/src/render/vsm/VsmGeneration.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/shaders/vsm_depth_bounds.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - docs/design/eengine-v4-performance-optimization-2026-10.md
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/assets/geometry-product/GeometryProductWorkload.ts
    - engine/tests/oracle/geometry-product-scale-gpu.mjs
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tests/contract/range-offline-cook.test.mjs
    - docs/porting/geometry-function-map.json
    - examples/shared/sun-calendar.ts
    - examples/package.json
    - examples/yarn.lock
    - examples/shared/debug-panel.ts
    - examples/shared/debug-panel.css
    - examples/shared/example-controls.ts
    - examples/shared/example-control-definitions.ts
    - examples/shared/example-control-choices.ts
    - examples/shared/renderer-control-observation.ts
    - examples/shared/physical-sky-controls.ts
    - examples/shared/surfel-gi-controls.ts
    - examples/integrated/bistro-texture-compression/main.ts
    - examples/tests/sun-calendar.test.mjs
    - docs/design/eengine-v4-vt-transport-transcode-2026-10.md
    - docs/implementation/eengine-v4-vt-transport-transcode-execution-2026-10.md
    - engine/tools/asset-package-planner.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-release-accounting.mjs
    - engine/tools/asset-size-accounting.mjs
    - engine/tools/verify-offline-scene.mjs
    - engine/tools/offline-work.mjs
    - engine/tools/offline-release-verifier.mjs
    - engine/tools/offline-release-reader.mjs
    - engine/tools/offline-geometry-verifier.mjs
    - engine/tools/offline-geometry-inspector.mjs
    - engine/tools/offline-geometry-worker-pool.mjs
    - engine/tools/offline-geometry-verify-worker.mjs
    - engine/tools/offline-geometry-products.mjs
    - engine/tools/offline-assembled-geometry.mjs
    - engine/tests/contract/offline-publication-concurrency.test.mjs
---

# EEngine Next：开源迁移来源与采用边界

步骤二清理追加（2026-11-14试验，后续授权清理）：Tile bitonic共享setup与resident物体空间basis/逆投影均为已否决Local试验，生产源码/ABI/Worker尾部已撤出，不提升Wicked或Forge/DAIS的adoption。失败、恢复基线与新讨论边界见[原生性能执行第12节](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md#12-步骤二n1失败记录清理与重设计)；原有正向homogeneous/CXY、Bevy PCF/PCSS与Takram太阳来源保持。

新低tap候选仅Research：核读Unity Graphics `0efc28ea742b1966b9dd9cc4489e58b986a13faf` `Packages/com.unity.render-pipelines.core/ShaderLibrary/Shadow/ShadowSamplingTent.hlsl::{SampleShadow_GetTexelAreas_Tent_3x3,SampleShadow_GetTexelWeights_Tent_3x3,SampleShadow_ComputeSamples_Tent_3x3}`，完整4双线性fetch配重/offset不是截短现有9tap。该revision根`LICENSE.md`是Unity Companion License（Unity-dependent projects），不满足本地直接移植前提，**不复制源码、不宣称port**。若讨论采纳3×3 tent，实施前固定许可兼容实现或由三角核面积积分独立推导并验证全部权重/offset，再适配既有逐角receiver bias、页边/coarse/missing/transition。当前没有新算法接入或收益声明；设计入口[4.1](../design/eengine-native-scale1-performance-reconstruction-2026-11.md#41-步骤二重设计讨论先减执行工作不再默认建setup缓存)。

<a id="geometry-execution-c-20261112"></a>

## Geometry Execution C：同 pass 逐层间接执行参考（2026-11-12）

Reference / Local：Solstice MIT `c6338e110ad08c8287496fc00428355b224b02fa`，本地 HEAD/LICENSE 与实际文件已核对。[`culling.rs::CullPipelines::record`](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/src/vg/culling.rs) 的单 compute pass、有限深度 seed/advance/process indirect/finish → 本地 `ViewGeometryExecution.selectBatches` 的 seed/select_nodes/advance_wave/finish/select_groups indirect；[`cull_control.wgsl::advance`](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/shaders/vg/cull_control.wgsl) 与独立 `Args` binding → 本地 `view_geometry_selection.ts::selection_dispatch` 和 producer 专用 group 2。保留完整有限迭代和每次 dispatch 的数据依赖；indirect consumer layout 排除 writable args，同 pass 的合法性依据 [WebGPU usage scopes](https://www.w3.org/TR/webgpu/#resource-usages)。未复制其框架或 shader 内核，不声明完整移植/adoption。

Adapt / 本地差异：EEngine 继续采用双队列 phase、原 64-lane prefix、每 8 lane 一个 Group、二维间接网格、完整 frame/generation/demand、HZB 拒绝 mask/恢复及 arena 压力 fail-open；上游 32-lane process、单 append 队列、SW/HW/speck 分流不进入本地。只写 node/group 两条参数，复用原 48B scratch；没有删必要节点测试或以 dispatch 融合改变算法。packet 全阶段与独立 pass 保留。研究 `cull.wgsl` 的 per-cluster atomic 后，Group lane/聚合/私有 mask 及 packet hash/packed loads 作为 Local 测试候选，因完整组回退或整链小收益未进生产；不是移植失败后的近似替代。

来源闭包核对：producer 参数、真实 indirect consumer、完整输出/计数、二维与空网格/未完成遍历、当前 HZB 和拒绝压力、透明/light-view、abort/retry/device loss/Query/fence 均有本轮直接验证。局部 GPU timestamp 及 CPU 编码结果归[执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md#geometry-c-20261112)，[设计与 Cost Card](../design/eengine-virtual-geometry-reconstruction-2026-11.md#geometry-c-20261112)；不是整 Zorah/Bistro FPS 或完整画质资格。

<a id="geometry-residency-a-20261112"></a>

## Geometry Residency A：需求与竞价替换参考（2026-11-12）

Reference / Local，Solstice MIT `c6338e110ad08c8287496fc00428355b224b02fa`（本地HEAD和LICENSE核对）：[`shaders/vg/cull.wgsl`](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/shaders/vg/cull.wgsl)的parent_pixels线性request与atomicMax→EEngine `view_geometry_selection.ts::selection_demand`及`GeometryPageDemandAbiV1`投影比例/packed max+flags；[`streaming/residency.rs`](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/src/streaming/residency.rs)的`ask/asked`双span峰值、`find_outbid`2倍迟滞及predictive不得竞价、`find_victims`不再使用优先→`GeometryResidencyPolicy`与`VirtualGeometryResidency`；`streaming/mod.rs::update`60Hz elapsed→`advanceStreamingTime`，保留帧身份用于反馈与fence。

未宣称忠实移植整个Residency：上游固定slot与LOD band/借用、kept-view redrawn/held/awaited profile不适配本地多View、变长Lease和Query租约。EEngine保留完整依赖/根/Query保护、冻结快照和延迟提交/abort/fence；本地额外计算全部牺牲页同类别bid之和与allocator真实fit，避免按一页换一页。对OffsetAllocator新增只读压力预检是Local adaptation，不修改其固定MIT donor revision及正常allocate/free路径；descriptor/topology全部纳入。生产接线与验证资格分别见[设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md#residency-a-20261112)和[执行](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)，不由本条提升为完整上游adoption。

2026-11-13完整Zorah纠正：同revision `residency.rs::install_ready(frame, limit)`一轮处理多个可安装到达页，`find_outbid/find_victims`不要求所有不用的slot逐帧释放。本地此前“单exact plan/延迟pump”过度串行化unused回收，补充`GeometryResidencyPolicy.extendGeometryUnusedReclamation`→StreamingRuntime普通publication→原fence→原Stage。它是Local bounded reclaim组织，不是上游fixed-slot即时覆盖移植；只追加已通过root/Query/DAG/cooldown筛选且category0/priority0的stale页，限定真实blocked raw payload和原8MiB/128页目标，没有pending retirement才扩展，活跃/预测bid不额外消费。上游许可/内核不新增复制，独立多Product abort/fence合同、真实production Zorah计数与成本见执行记录；不以这项修正升级为完整residency adoption。

<a id="geometry-publication-b-20261112"></a>

## Geometry Publication B：连续 metadata 更新参考（2026-11-12）

Reference / Local：Solstice `c6338e110ad08c8287496fc00428355b224b02fa`，MIT，[streaming/mod.rs](https://github.com/SamG-Coder/solstice/blob/c6338e110ad08c8287496fc00428355b224b02fa/crates/solstice-render/src/streaming/mod.rs)的`merged_runs`及安装后dirty record上传 → 本地`framegraph/BufferUploadPlan.ts::planBufferUpload`和`GPUCommandContext.uploadRegions` → `GeometryPageStreamingRuntime.preparePublication`收集Product patch → 同一普通帧GPU metadata消费者。研究其排序、连续范围合并和无工作不写的组织；非代码内核移植，不声明完整Solstice算法adoption。

适配：EEngine无可覆盖全部间隙的CPU shadow，因此只合并准确相邻字节；有重叠时保留caller原写序，稀疏4B Effective flags不扩成96B整记录。保留EEngine staging、Readiness、observer提交/回滚、Query与fence生命周期；不采用Solstice直接queue写地址、192页阈值、OUTBID、反馈或软光栅。联合预算、hidden Stage credit、实际Readiness缩批与统计属于Local普通工程集成。Cost Card和实际验证见[设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md#publication-b-20261112)与[执行](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。

<a id="foliage-research-20261111"></a>

## 2026-11-11 植被覆盖来源与适配

对应[专项方案](../design/eengine-foliage-coverage-2026-11.md)及[执行入口](../implementation/transparency-environment-execution-plan.md#foliage-research-20261111)。用户提供源模型后授权实施MASK资产；以下区分已适配内核、仅参考与既有复用，实际GPU/画面范围见执行记录。

- **Adapted scoped kernel**：[NVTT `aeddd65f81d36d8cb7b169b469ef25156666077e`](https://github.com/castano/nvidia-texture-tools/tree/aeddd65f81d36d8cb7b169b469ef25156666077e)，[MIT](https://github.com/castano/nvidia-texture-tools/blob/aeddd65f81d36d8cb7b169b469ef25156666077e/LICENSE)，`src/nvimage/FloatImage.cpp::alphaTestCoverage/scaleAlphaToCoverage` → `AlphaCoverage.cpp::{coverage,scaleAlphaToCoverage}` / `offline-alpha-coverage.mjs` → `cook-offline-scene` exact-R8 → 既有native coverage/VSM/query。保留有效4×4双线性子采样、逐角clamp、0..4/10步搜索、best-error及最终scale/clamp；适配完整sampler地址域/半texel边界、1×N/1×1、>=比较、u64计数和R8量化。追加16×16量化精化保留全部donor搜索之后执行；min/max确定格子精确早退。固定原文件与许可/映射分别留在`engine/tests/oracle/reference/foliage/nvtt/FloatImage.cpp`、`engine/tools/texture-codec/nvtt-alpha-LICENSE.txt`和`nvtt-alpha-source.json`。独立密采样与真实writer检查通过，GPU字节与画面结果归执行记录；不称完整NVTT框架移植、任意trilinear覆盖精确保持或任意自定义alpha拟合。
- **Reference / hash候选**：[Godot 4.5-stable `876b290332ec6f2e6d173d08162a02aa7e6ca46d`](https://github.com/godotengine/godot/tree/876b290332ec6f2e6d173d08162a02aa7e6ca46d)，[MIT](https://github.com/godotengine/godot/blob/876b290332ec6f2e6d173d08162a02aa7e6ca46d/LICENSE.txt)，`servers/rendering/renderer_rd/shaders/scene_forward_aa_inc.glsl::{hash_2d,hash_3d,compute_alpha_hash_threshold}`、`forward_clustered/scene_forward_clustered.glsl`的scissor/hash调用。保object anchor、导数尺度、双尺度hash、分布校正与clamp；零导数/整数尺度及WGSL精度须验证。尚未选择默认；不和fixed-cutoff校正mip叠加，不以无屏幕导数的ray/query假冒相同footprint。
- **Reference only / 不作移植donor**：[Unity Graphics `0efc28ea742b1966b9dd9cc4489e58b986a13faf`](https://github.com/Unity-Technologies/Graphics/tree/0efc28ea742b1966b9dd9cc4489e58b986a13faf)，[Unity Companion License](https://github.com/Unity-Technologies/Graphics/blob/0efc28ea742b1966b9dd9cc4489e58b986a13faf/LICENSE.md)，URP `Shaders/Nature/SpeedTree8.shader/SpeedTree8Passes.hlsl` → 核查AlphaTest、双面、A2C、PBR前AlphaDiscard及Depth/Shadow行为，不复制受Unity-dependent许可约束的代码。
- **Reuse / 已有内核，不新增adoption**：meshoptimizer MIT `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，`clusterlod.h::boundaryArea/dilateBorders/clodBuild` → 已有 `GeometryCooker::CookDomain` / G5 bounds/error。保原边界面积接受拒绝、锁边、miter、wedge与bounds更新；本轮MASK源重cook使用当前G5，不改简化参数。
- **文档/数学Reference**：UE5.6 Preserve Area、当前实验Nanite Foliage、Unity6000.0 coverage mip、NVIDIA2017 Hashed Alpha Testing与SpeedTree章节、AMD FSR3.1.4指南，URL见专项方案。用于选择算法与核对consumer，不证明本项目性能，不复制闭源引擎实现，不迁移既有FSR SDK。

Local integration为显式资产制作、coverage派生产物身份与publication校验、既有资源/材质和consumer接线。Poly Haven官方alpha为CC0，固定URL/MD5/源文件hash进入制作记录；薄叶透光.35/白色为本地制作参数，复用既有Standard图/BRDF，不称UE完整Two Sided Foliage移植。其他连续BLEND仍遵循原OIT语义。固定阈值1×1残差、全atlas与局部分区覆盖差异及任意远距离/长时动态仍受方案边界约束，不因内核采用宣称AAA或正式Performance Improved。

本轮具名离线kernel适配已由独立CPU采样/真实writer、生产R8全部14级GPU字节读回和实际MASK示例消费验证；new release与生命周期归执行记录。采用声明限定为该cutoff/address/Standard-alpha-one离线派生profile及现有GPU资源消费，不包含任意三线性覆盖保持、完整NVTT或Godot hash。远景截图仍有子像素稀疏，未晋升“远景完全修复”。显式release后资源账本归零、重载成功；本轮未注入device loss或验证全部Query/VSM独立footprint，不借既有consumer源码补称已测。

同日远景续查为**Local diagnostic + Reference only**：生产粗mip读回后的独立三线性采样发现LOD12.25覆盖塌陷、12.5全UV拒绝；material-id分辨率/最细几何对照与源UV足迹估算见专项方案§9及执行记录。参考NVIDIA Hashed Alpha Testing 2017原论文、GPU Gems3 SpeedTree §4.6、Unity树LOD官方说明、Epic当前Nanite植被/实验voxels说明、AMD当前FSR mipmap-biasing说明；只作问题与候选行为证据，没有新代码复制、hash/A2C/voxel采用或FSR SDK版本切换。既有Godot固定revision/MIT候选内核及必要步骤不变，未来若实施须覆盖全部consumer并使用匹配的未校正平均alpha链；不能把这些诊断称为已修复远景。

同日hashed设计轮仍为**Proposal / 未实施未Adopt**，详见[专项方案§10](../design/eengine-foliage-coverage-2026-11.md#10-hashed-alpha-testing-设计提案未授权实施)：Godot `876b290332ec6f2e6d173d08162a02aa7e6ca46d` / MIT的`scene_forward_aa_inc.glsl::{hash_2d,hash_3d,compute_alpha_hash_threshold}`拟映射到共享native coverage helper→主可见性/VSM，保双尺度、插值/CDF/clamp和原sin hash；本地对象域/instance phase、f32/端点、point Query有限格为显式Adapt，不称其与raster导数profile逐位相同。three.js `011d3c8d632cbe7c61f094f8daf35af4761521ae` / MIT的`src/nodes/functions/material/getAlphaHashThreshold.js`、`src/materials/nodes/NodeMaterial.js`及`src/nodes/accessors/Position.js`为Reference only；核对相同数学、.05经验尺度及坐标接线，不移植TSL框架。Wyman/McGuire 2017 §5.5.2为premultiplied过滤数学参考，拟本地接入leaf offline image→VT同sample归一化；论文不替代代码许可。所贴Shade论坛只有效果/作者说明，不是可直接复制的源代码donor。源码/许可核读完成不代表GPU验证、性能或来源采用晋级。

> 当前SCGI来源决定只读[2026-10-17记录](#surface-cache-gi-2026-10-17)。本文较早的Atlas DDGI、独立Screen GI、Surface C缓存研究保留原始来源与采用身份，不再作为当前GI施工顺序。研究记录与生产adoption分开，不能据历史候选恢复旧owner。

## 示例参数 GUI：Tweakpane（2026-11-03）

- Adoption：direct dependency；examples 固定 tweakpane 4.0.5，类型依赖 @tweakpane/core 2.0.5。不是渲染算法移植，不引入 engine runtime 依赖或第二状态管理器。
- Upstream：[cocopon/tweakpane](https://github.com/cocopon/tweakpane/tree/f3312dd5c61905611cce79d0bffa36b2e7340daa)，revision f3312dd5c61905611cce79d0bffa36b2e7340daa，MIT；完整许可保留在 examples/shared/TWEAKPANE-LICENSE.txt 和共享 CSS legal comment，随构建保留。
- Source → local：packages/core/src/blade/binding/api/binding.ts、common/binding/value/input-binding.ts → debug-panel.ts 的只绑定 draft、refresh 来源保护和 gesture-end 提交；blade/folder/api/folder.ts / packages/tweakpane/src/main/ts/pane/pane.ts → 公共 Folder/Pane 与 dispose；packages/core/lib/sass/view/placeholder/_theme.scss → debug-panel.css 公开主题变量。
- Retained invariants：直接使用完整上游控件/约束/事件/fold/dispose，不复制或简化内部算法。程序刷新可能触发 change，必须防止 setter 回写；不启用 listen 或默认 monitor timer。不使用插件、第二 GPU device 或当前帧 readback 控制工作。
- Local integration/lifecycle：11 个运行时示例共用 host/theme；Surfel GI 直接组合，其他10页以本地 panel.ts 声明，ExampleControls 管理每次挂载的 metadata/draft、同步预设批次与真实 owner 回读。无隐藏旧表单；Renderer/PhysicalEnvironmentInput 仍拥有实际参数。可见时一个500ms timer核对有限标量；隐藏/后台停新刷新，销毁解绑 timer/events/DOM 与 owner callback，单个 cleanup 失败不阻断其余清理。完整 CPU 报告仅展开 Diagnostics 时按1–2秒刷新；GPU counters/exposure/capture 仍由明确动作触发。晚到结果核对 scene 与 panel 生命周期。
- Cost card：被动参数面板 GPU ADD 0 resources/query/readback/dispatch/submit；CPU/DOM O(控件数)，每次只刷新变化且未编辑的可见分组；隐藏仍保留有界 DOM，dispose 释放。删除逐帧 DOM 查询与每1500ms自动详细诊断/JSON；依赖下载/解析和 DOM/layout 成本仍存在，无净FPS资格声明。
- Local validation：Surfel 原接入证据见 .local/gui-research-2026-11-03；其他页面迁移的类型检查、16个定向语义用例、真实开关/数值/恢复及独立 UI 同步/折叠/销毁检查见 .local/all-example-panels。客厅 AO 缺本地 cook release，整库 build 因该资源校验失败，未绕过；完整场景运行不冒称通过。完整同条件 UI 自耗时、GC、FPS P50/P95 未评估，不因库采用或功能测试通过宣称性能提升。

## 用户世界与运行时边界参考（2026-10-31）

本地基线 `7c9d552ae166be97e7f2ee37b134fed92621ce4c`；目标 owner 为 Scene/Node/Geometry、ModelAsset/ModelInstance/InstanceSet、现有 GpuRenderWorld 与 View。完整决定及源码链接只读[设计第18节](../design/eengine-user-world-runtime-boundaries-2026-10.md#18-参考实现与本地采用边界)，实施与验证只读[执行计划](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md)。

| Upstream / revision / license                                      | Source → 本地参考边界                                                                          |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| three.js `cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168`，MIT           | Object3D、InstancedMesh、BatchedMesh → 节点编辑与批量体验，不复制对象树/draw ownership         |
| Filament `fd9ec7ff9510df148011c5326bcb50d4bfb811ca`，Apache-2.0    | View.h 的 scene/camera/target/viewport/TAA settings → 显式观察与 per-view 状态                 |
| Bevy `ae6152152d6fb8308ad6038314b48ef295e80fbc`，MIT OR Apache-2.0 | crates/bevy_extract 的 Extract / sync_world → 只读提取、身份映射，不引入 ECS/sub-app           |
| Babylon.js `1b26881f8120797f5726b4aa23eaa16e62c479fe`，Apache-2.0  | assetContainer::instantiateModelsToScene → 内容与多次使用分离，不照搬节点 clone/Scene 生命周期 |

**Reference only / not adopted as code**：已核固定源码与 license，无外部代码移植、依赖或新 shader 算法。source lease、局部 publication、active-slot 寻址、WebGPU frame/fence 集成为本地设计，U3/U4已本地集成、U5未实施；继续保留唯一 writer、独占 bytes hand-off、abort/retry、最后 fence 与多 View history。不提升外部 adoption 或性能状态。未来引入表达性代码时另补实际函数映射和 notice。

**U1 Local integration / direct reuse**：复用上述本地基线的 `mat4FromTRS/mat4Multiply/mat4Invert`、`Quat.__setFromRotationMatrix/_lookRotation`；现有 Geometry 的 normal/tangent/attribute kernel 移至内部 GeometryBuilder → owned SourceGeometry/Geometry → SceneGeometryCanonicalizerV1 → 原有 Product/WASM producer。Node/Scene 的受控修改、dirty/journal 和 Camera 完整 world inverse 为本地集成；normalized source bounds 复用原 `decodeGeometryVertexComponent`。保留 affine/reflection、reverse-Z、appearance metric、实际 cook/驻留/publication 与 frame/fence 语义；删除的是无 consumer 的旧 authoring meshlet packer，不是当前 meshoptimizer/native/WASM 算法或其来源。独立 gl-matrix 3.4.4（现有 MIT 依赖）核对变换/逆数值；集中 host 与真实 Native Surface 接线验证结果见执行计划第11节，不据此宣称外部框架完整采用或性能改善。

格式 reference：**U4 Local integration（基线 c29ffeb6）**：View/ViewRenderState/WorldRenderState、family事务和默认观察原子切换是本地所有权集成，不是新增或简化渲染算法。Filament `fd9ec7ff9510df148011c5326bcb50d4bfb811ca`（Apache-2.0）View.h只参考观察与target边界，不复制其runtime框架；继续直接复用现有Native、FSR3、SSSR、XeGTAO、曝光、VSM与SCGI内核及其固定来源。只拆共享program与可变uniform/history、合并VSM/VT观察需求、world cache与screen field作用域；完整stage/接受拒绝/数值容差和许可证不变。SCGI世界cache/transport每逻辑帧一次，多个View各自screen lookup/gather，不为多视图删掉原transport/filter阶段。实际验证及不覆盖项只读执行第14节，不提升新的外部adoption/性能资格。

Khronos glTF `59ecbdba704206bb656965ab4e202881806066f1` 的 EXT_mesh_gpu_instancing README 与 Specification Appendix C，核对 accessor count、TRS 组合、quaternion LINEAR/CUBICSPLINE。仅引用规范，不复制文本/代码；U2 已实现该静态 GLB 子集与 NodeId sampler，完整 glTF 扩展/蒙皮不在采用范围。

**U2 Local integration / direct reuse（基线 a26f28e9）**：ModelAsset/ModelDefinition/ModelInstance、独立 content lease、SharedRead 和 task→artifact store 为本地工程集成，不是 three.js/Babylon 框架移植。复用现有 GlbRangeSource、accessorInfo/readAccessorValues（现在显式导出 glbAccessorInfo/readGlbAccessorValues）、WebCookCoordinator/WebGeometryRuntimeCooker、真实 ABI7 WASM 与 WebGeometryPageSpillStoreV1；Product/recipe/页布局不变，变体只按真实 baked material compatibility 在同一 fixed source/recipe owner 内分开生产。原 math kernel 的原子 TRS 写入保留 affine/零缩放边界。

**U3 Local integration（基线 a2de61e9）**：ScenePublication、GpuModelResidency、InstanceSlotTable/active-slot 与独立world query capture为本地所有权集成；不是新donor算法。普通Mesh、GLB Worker、offline Product、compact ModelInstance与InstanceSet/external统一接到现有GpuRenderWorld/GpuScene，删除ordinary package/显式upload/resync旧owner。直接复用原instance affine/motion、hierarchy/LOD、VSM、query/SCGI、GPUCommandContext和真实ABI7 cooker，保留数值/接受拒绝/提交语义与原provenance；不改cook/页格式或曲面/照明算法。十万森林、真实GPU事务/恢复、Native多Product和query/SCGI验证与冷结构成本边界只读执行第13节；不提升外部adoption或正式性能资格。显式View及真实同帧多观察闭包见执行第14节。

**U5 Local integration（基线 49e7b865）**：同包四入口/共享 Rollup chunks、严格声明消费者、原有 Vite Worker/资产 URL 插件与真实 ABI7 portable/pool/pthread 的分发接线。没有移植新算法、改写 shader 或更改第三方来源；dist 保留 meshoptimizer、zstd、Nyx-derived cooker、KTX/decoder/resampler、FSR3、XeGTAO、SSSR、VSM、Takram 的实际现存 notices/receipts。Spark 评估源码只由验证调用者显式提供并核对固定 revision/hash/scope，不放入库或公开示例分发，也不提升许可/adoption 声明。OPFS retire 合并和独立 Worker namespace 为本地生命周期修复，不修改 Product identity/recipe。实际验证与限制见执行第15节。

Khronos glTF `59ecbdba704206bb656965ab4e202881806066f1` 的 Appendix C 与 EXT_mesh_gpu_instancing 表格/组合式 → AnimationChannel.sample、GlbSceneCatalog.expandInstances；STEP 边界、LINEAR quaternion shortest-path、CUBICSPLINE 区间长度/原切线与归一化、扩展默认 TRS/normalized rotation/count 全部按规范实现，cubic 不做 hemisphere 翻转。LINEAR rotation **直接复用已依赖的 gl-matrix 3.4.4（MIT）quat.slerp**；固定 three.js `cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168` 的 GLTFLoader::GLTFCubicSplineInterpolant/interpolate_/GLTFCubicSplineQuaternionInterpolant 仅用于交叉核读公式与边界，无源代码复制。完整选定语义由独立数值、真实 Worker/WASM 与浏览器 OPFS 验证；不能据此称 GPU ModelInstance 已接通，结果只读执行第12节。既有 meshoptimizer/Nyx provenance、license 与 WASM receipts 不修改。

## Sky IBL / HDR 自动曝光局部修复（2026-10-10）

用户授权范围是当前天空环境镜面异常灰蓝/泛白、自动曝光爆亮和历史跳变，以及轻量分项诊断。当前生产源码为依据；没有开展 VSM R4、GI/AO、Atmosphere 或 Tone Mapping 重构。

**Reference / Adapt**：沿用 Filament revision `41f996de8fcc2d6b60b73159aa1bc44a05a40700`、Apache-2.0；`shaders/src/surface_light_indirect.fs::specularDFG/evaluateClearCoatIBL`。当前 PhysicalSky 与 authored environment 的共同 `PHYSICAL_SKY_DFG_WGSL` 生产 R=Fc、G=total visibility，坐标为 texel-centred NoV/perceptual roughness；生产 native Surface 却用 F0*R+G。`native_environment_brdf.ts` 修为 Fc*(1-F0)+Total*F0，并做 clamp-to-edge 双线性采样；clearcoat 用 NoV Schlick Fresnel 加 coat lobe，同时衰减 base diffuse/specular。没有添加多次散射补偿，direct/environment 均保持现有 single-scatter profile。另查出 native Surface 把 GPU P 下限限制为 1e-4，而 Sky/测光没有这一限制；已删除该限制，材质使用实际正值 P。HDR 扩展后这避免亮度大于约1800时各路径倍率不一致。未用的旧 `environment_brdf.ts` 不是生产消费者，本次没有覆盖其 split-sum reference。

**Reference / Original**：Timberdoodle revision `1987cf3b8ddda42585d2470bb5806efbc96c6cae`、Apache-2.0，`src/rendering/tasks/autoexposure.glsl` 的 percentile 思路是参考；加权 CDF、独立曝光 history 与以下高亮策略为本地实现，未宣称完整移植。既有 Wicked Games `LuminancePass1CS/LuminancePass2CS` 两段 histogram 思路、2×2 subsampling、1024 bins 和 GPU P/E 主链保留；旧归约平均与线性 luminance 适应不再是当前实现。

当前单位为去除 GPU pre-exposure 后的 working-linear Rec.2020 场景亮度，沿用引擎的大气光度归一化，不把这些数值称为原始 cd/m²。范围 log2 L=[−12,16]（约 0.000244–65536），0/nonpositive bin 排除；正亮度范围外进入边缘 bin。默认取非零样本 CDF 的 60–95% 区间，以 fractional bin overlap 算 log mean；98% 亮度分位保留两档 headroom，`targetLog=max(trimmedLog,highlightLog−2)`，不是 global max 或 exposure clamp。最亮约 2% 不主导保护；小于此覆盖的高亮仍可 tone-map 到白。配置允许改变 range/percentiles/key/rates；现有 Sky/Aerial/Present 的数值保护及 FSR 有效性要求 P 在 [1e-6,1e6) 内，配置及固定曝光在创建资源前检查完整端点范围，不兼容则拒绝而不截断实际曝光。Bistro 面板暴露 low/high/headroom；key=0.18，暗→亮 speedUp=3/s、亮→暗 speedDown=1/s，按 `1−exp(−dt*speed)` 在 log L 适应。黑帧保留已提交曝光；首个提交有有效测光时直接初始化 target；黑帧只保留种子/已提交曝光，随后正常适应。

曝光 owner 自己管理双槽 read/write 与有效性；只有成功 submit 的 commit 换槽，abort 不发布。TAA/jitter/颜色 reset、resize、Sun/Sky edit 与 camera cut 保留曝光历史；cut 使用正常适应。首次 renderer/device epoch、不可变配置或 fixed/auto 模式通过重新创建 Renderer 初始化；`resetExposure()` 是显式入口。FSR 在 adaptation writer 前读 P(n−1)/P(n−2)，Presentation 读 E(n)/P(n−1)，保持原 pre-exposure 时序。32B exposure buffer 的首 float ABI 保留，其余为 metered/adapted/log/target/highlight/sample diagnostics；按需 `readExposureDiagnostics()` 只做一次 32B staging copy/map，不参与 frame work control。固定曝光不测光，UI 明确显示 meter disabled。

天空背景仍只绘制无几何的 depth 区；aerial 保留 scene*transmittance+in-scattering。诊断 mode 使用既有 64B environment 参数中未使用的两个 words；background/diffuse/specular/direct/aerial-only 和 aerial 开关不改变 sky/IBL cache key、不重建 LUT/IBL。分项视图针对 lit material，Unlit 保持自身颜色；direct 包含 local lights 与 Sun。主 Sky energy 滑块继续缩放 background/IBL/aerial scattering，Sun intensity 只控制 direct Sun。没有通过减小 Sky intensity、蓝通道或材质 compensation 来遮掩错误。

**Cost Card**：DFG nearest 1 load → bilinear 4 loads（+3，实际纹理仍为 64² rgba16float=32KiB，无新 binding/sampler/resource/pass，不能把逻辑 sample bytes 当 DRAM traffic）；clearcoat 增加 Fresnel/base attenuation ALU，仅 coat>0 读既有 coat radiance。正常诊断模式增加 uniform 分支，无新产品。曝光仍为一 histogram+一 reduce、4KiB histogram、相同采样域/atomics；reduce workgroup scratch 2→5KiB，settings 上传逻辑 payload 32→128B/帧（+96B，allocator 对齐另计），曝光双 buffer 的总 64B 不变，无正常帧 submit/readback 增量。保护策略在黑帧、均匀帧也有 bounded CDF 税；范围 0/50/100% 的画面修复收益无法等价为 GPU 省时，此处是正确性成本，不宣称性能优化。

同机 RTX 2060 SUPER 8GB / NVIDIA Turing / Chrome 154 timestamp-query，1920×1080，同纹理/固定 P、交替 old/new 顺序，8 warmup+32 samples，单独 meter/reduce：uniform1、HDR1000、80% .01+20% 1 三分布。旧 total P50 0.0977–0.0983ms / P95 0.0987–0.1085ms；新 P50 0.1563–0.1577ms / P95 0.1610–0.1638ms；主要为 reduce 约 +0.059ms，histogram 约 0.088–0.090ms 不变。未测完整 Renderer 同条件 P50/P95、DFG 单独 hot-path 时间或 GTX1650Ti，不能据此声明整帧更快。原件与脚本在 `.local/validation/sky-analysis/cost-result.json` / `cost.mjs`。

**针对性验证**：engine build/typecheck、Bistro typecheck/build、新鲜 build:test；15 项 CPU（曝光 policy/roles/abort/reset、环境 publication/退休、颜色显示语义）；real GPU `sky-ibl-dfg` 真实 producer→生产 helper 对独立 double full-BRDF integral，31 cases 覆盖 F0=.04/1/0、粗糙度、NoV、双线性和边界；`sky-radiometry` 覆盖 HDR1/4/16/100/1000、第二帧 GPU P 除回、dark majority/bright sky/firefly/black、30/60/120FPS 双向单调适应与 abort/retry/reset；`native-surface-integration`、`native-surface-perspective`、`native-surface-production` 保留真实 Standard/Coat/Unlit/custom、HDR、FSR、resize/Scene/abort/retry/device epoch 消费。原有 normal-P 容差保持不变；新增 P=2e-5 的实际 native lit/unlit/FSR 消费验证使用物理域误差与 rgba16float subnormal 的存储步长 2^-24。首次新增 fixture 误认为半步长舍入而失败；独立 f32→rgba16float→f32 probe 确认本机 textureStore 可向零舍入（1.24447456e-6→1.19209290e-6），因此新数值域按一个存储 ULP 的数学预算核对，未以容差覆盖曝光倍率错误。原件 fp16-store-result.json/native-low-p-result.json 保留。中间 CPU fixture 缺 GPUBufferUsage 和 shader 使用 WGSL 保留字 diagnostic 的失败已分类并修正，失败原件保留；未追认为之前成功。

**完整 Bistro**：1591 instances、完整 cooked geometry/material/texture/mips，1280×720；同一 camera/Sun1/Sky1、固定曝光1、GT7、FSR/jitter/calendar off、VSM on。固定曝光截图显示原灰蓝覆盖减少、砖墙/屋顶/石材底色更明显，背光区也变暗；天空背景保留原算法，固定曝光 sky 截图顶部 217600 个背景像素逐字节一致（pixel-comparison 原件保留）。新 auto street/sky/return-street 的 E≈4.804/2.017/4.475（连续适应，不是相同图像的曝光单因素基准），相应 metered L≈.03757/.08938/.03954。实际 cached FrameGraph 的 color/Sun/Sky edit 在 dt=0 后 E 精确保留4.474567，history有效；所有六 modes/AP toggle 发布正确且借用同一 IBL views，一次 UI diagnostics 可用，生产错误为空。固定与 auto 原件在 `.local/validation/sky-analysis/before-street-{fixed,auto}`、`dfg-fixed-fixed`、`after-{fixed,auto}`，失败文件未删除。

残余：天空 diffuse 仅有现有 AO/material occlusion，环境 specular 缺完整 scene visibility，没有 multi-bounce GI；遮阳棚、室内、墙角仍可能偏亮/偏冷，背光区可能缺 bounced fill。Bistro 截图中原有几何/窗户异常在修复前后都存在，不计本次修复。这些需要独立 sky occlusion/GI 的场景遮挡合同、预算和同条件成本验证；此次没有新增 AO/GI、改 VSM 或更换大气/GT7。

## Bistro 日期 / 太阳时间控制（2026-10-10）

Reference：Takram [three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)，revision `b012ad06d858fc035d88aacfd73f092f93c994e4`，MIT；`storybook-webgpu/src/controls/localDateControls.ts::getLocalDate`（1–365日、0–24h、longitude/15时间偏移）、`locationControls.ts::useLocationControls`（North-Up-East本地坐标），及已归档 `packages/atmosphere/src/celestialDirections.ts::getSunDirectionECI/getECIToECEFRotationMatrix`。沿用同一 Astronomy Engine，demo dependency精确固定 `2.1.19`（MIT；examples/yarn.lock保留包完整性）；直接调用 `GeoVector(Body.Sun, ..., false)`、`Rotation_EQJ_EQD`、`SiderealTime`、`Pivot`、`RotateVector`，不重写天文历表。

Local / Adapt：`sun-calendar.ts::calendarSunDirection`将上述地心太阳向量转为普通场景的+X北/+Y上/+Z东单位向量；年份明确固定2026（365日），24:00表示次日00:00，与宿主时区/DST无关；时间为参考项目的当地太阳时，并非民用时区时间。`main.ts::applySunControls`只在用户提交日期/时间/位置或强度修改时更新既有 `PhysicalEnvironmentInput.setSun`；原有Surface/Sky/IBL/Aerial/VSM consumer与环境publication不改变owner。默认由开关保留场景方向，开启日期控制后强度修改保留日期生成方向；报告包含参数，便于复现。

Cost Card：该控制本身新增GPU资源、bytes、samples、ALU、atomics/barriers、dispatch与submit均0；CPU天文计算只在UI change，逐帧增量0。太阳方向改变仍触发现有IBL重生成与启用VSM的既有失效成本，因此拖动只更新读数，松开滑块才提交；没有自动推进时间、shader日历或额外GPU调度。独立Horizon/topocentric参考覆盖80组日期/时间/纬度，允许地心与地表太阳视差上限5e-5向量距离；该控制验证不提升整体Atmosphere来源adoption或性能等级。

## Zorah range offline producer（2026-10-09）

Local：`cook-range-gltf-scene.mjs` 将原始 Mesh 的完整 Primitive 和默认场景实例映射为有独立进程内存上限的串行任务，输出既有 OEGPACK V3 / `eengine-offline-scene-materials-v1`。不切三角形、不改 SSE、simplification recipe 或 Renderer ownership。每个任务落盘、验证并退出后才处理下一个；源/producer hash、包 checksum 和 receipt 支持恢复。完整场景 manifest 仅在全部目录、实例及包内 `sourceTriangleCount` 核对后发布；单网格试验使用 `probe.*`，不声明完整场景通过。此入口明确为静态、无贴图的 external glTF profile。

Reference / Local Calls：沿用本地 vendored meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT，`vertexcodec.cpp::meshopt_decodeVertexBuffer`、`indexcodec.cpp::meshopt_decodeIndexBuffer/meshopt_decodeIndexSequence`、`vertexfilter.cpp::meshopt_decodeFilterOct/Quat/Exp`。`GltfImporter.cpp::LoadView` 直接调用这些 decoder，检查 count/stride/range 和失败结果；不重写 codec。cgltf 沿用 Nyx pin 的 `MiniEngine/ThirdParty/cgltf/cgltf.h`（SHA256 `123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7`，MIT），用其结构解析、allocator、accessor 和 node transform；本地 `ReadBufferRange` 用64位文件偏移提供实际引用的 view，避免分配 meshopt virtual buffer。

Adapt：`BuildSourceSurfaceDomains` 可按真实 consumer 省略 per-vertex lineage 输出；`CookDomain` 和 `SimplifyGroup` 两处仅使用 triangle metadata，局部继承 lineage 仍保留。独立 native oracle 比对完整64B三角形记录逐字节相同；没有删材质连续性、normal/UV/error 语义，也没有恢复退休的 runtime Surface contracts。完整压缩/未压缩 fixture 经独立 JS decoder 核对 oriented triangle 的循环旋转语义后，native 包与实例逐字节/逐字段一致。

Cost Card（offline CPU）：GPU bytes、ALU、samples、atomics/barriers、dispatch/pipeline 和 runtime hot-path 增量均0。读取是单 Mesh 引用范围，codec 工作仍覆盖全部源几何；CPU 常驻从整场景 canonical/cooked 集合改为一个 Mesh 的任务，文件落盘后进程退出。任务进程 commit 硬上限默认24GiB，父进程另持 glTF/catalog/receipt；无消费者 lineage 省去每顶点六个 set 对象及节点分配。没有收益开关的固定 runtime 管理税；共享 view 单任务内只解码一次，跨 Mesh 的重复引用可能重复解码。理想/expected/worst 分别为小 Mesh、普通 Mesh、最大单 Mesh 的临时工作集；超过上限明确失败，不降低质量或截断工作。实际最大网格、全目录、总 bootstrap/metadata 容量和 GPU performance 必须分别实测，源码接线不提升 Zorah runtime/adoption/performance claim。

实际试验：RTX 2060 SUPER 8GB / i7-11700 / 64GB RAM 主机，mesh 2018 的32,054,609源三角形、16,005,261顶点，以一个 native 进程、一个线程、24GiB commit 上限完成。Native cook 1,134,640ms，工作集峰值16,097,185,792B；包804,711,682B，4111页、22947组、26254层次节点。全部源三角形及该网格唯一实例保留；bootstrap 81页、物理21,233,664B、有效payload 5,074,944B，包元数据1,891,328B。计入当前`prepareProductResidentAttributes`的目录和展开属性后，启动物理驻留为131槽、34,340,864B，不能用raw page容量代替这一占用。原生全包验证，以及现有 CPU `openOegPackV3` / Product descriptor 校验、全部启动页 checksum/layout、当前 resident attribute preparation 均通过；receipt 重用通过。初次24GiB上限下的`bad allocation`原始日志保留在本地验证目录；省略未消费 lineage 输出后重新运行通过，不追认原失败。

复现入口：`node engine/tools/cook-range-gltf-scene.mjs .local/validation/zorah/extracted/zorah_main_public.v2.gltf .local/validation/zorah/cooked --mesh largest --memory-gib 24`。去掉`--mesh largest`才是全目录串行任务，会核验并复用该网格产物；完整 manifest 仅全部任务完成后发布。本轮最大网格试验不是全场景验收，2068网格/19144 primitive实例的全量 cook、合计启动容量、真实 GPU 加载与 Surface V4 性能尚未验证；Zorah无纹理/UV，不能提供纹理压缩压测结论。

## Bistro 几何驻留修复（2026-10-09）

Reference：沿用已记录 Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`、MiniEngine MIT；本轮重新核读本地 `MiniEngine/Model/Shaders/DAGCull.slang::ProcessNodeBatch` 的 accepted group request mask 写入（在 resident 判断之前），以及 `GeometryStreaming.cpp::Update` 的 LastUsedFrame 更新与仅 missing page 入 IO。

Adapt：`hierarchical_work_generation` 的主视图/VSM resident usage 与 missing request 共享原 delayed queue；scheduler 忽略 usage IO，residency 更新 last-used；complete feedback watermark 才授权 age-based eviction，shared pool 每轮共用一个驱逐预算。保留原 GPU fence、Product slot/generation、coarse cut 与完整 overflow 合同，不引入当前帧 CPU visible/work 控制。

Original：runtime Geometry GPU ABI 4 的 page location word 3 在低两位 lifecycle flags 之外编码 16-byte aligned directory offset；CPU publication 与两个 WGSL lookup reader 一起切换。`GeometryProductResidentAttributes`/`VirtualGeometryResidency` 把目录/展开属性放进 raw page padding，必要时继续预约原 bounded pool 的额外 slots；payload→tail→location 顺序发布，所有 slots 同 fence 退休。OEGPACK/Texture Product 不变。成本卡与 Bistro 验证记录位于 demo README；不宣称新 donor 移植或全 Renderer 性能验收。

> V4 全局不变量见 [V4 母稿](../architecture/native-shading.md)，当前模块设计/执行读取 [文档导航](../README.md)，生产事实查源码和 domains。下文日期化来源条目的阶段、当前、§编号与旧设计链接都属于记录当时的快照，仅供追溯；不改变 adoption，也不定义第二套 current 架构。

<a id="m3-lighting-source-map"></a>

## M3 Lighting Source Map（2026-10-08，reference-only）

Local：`ae140163` 的 LightDatabase publication、LightClusterPass/light_cluster、lighting_direct/native_surface、Sun/VSM/IBL/AO；[M3 Design](../design/eengine-v4-lighting-2026-10.md)记录真实生产调用/成本和KEEP边界。本轮只读源码，没有production移植或GPU adoption证据。

| Reference | 已读真实入口 / 本地设计映射 |
| --- | --- |
| [Bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31/crates/bevy_pbr/src)，`fd98063564218bd210308675602a3e9643014c31`，MIT OR Apache-2.0（根LICENSE-MIT/ LICENSE-APACHE） | `cluster/gpu.rs` prepare/metadata/五pass；`cluster_z_slice.wesl:z_slice_main/try_write_z_slice`→bounded影响区域；`cluster_raster.wesl:vertex_main/fragment_main/compute_aabb_for_cluster/cull_spot_light/allocate_list_entry`→同predicate count/scatter；`cluster_allocate.wesl:allocate_local_main/allocate_global_main`→range prefix；`render/clustered_forward.wesl:unpack_clusterable_object_index_ranges/get_clusterable_object_id`→Surface compact reader |
| [Wicked Engine](https://github.com/turanszkij/WickedEngine/tree/7f776d02094571dd2c8166c7e5879d5e93d2b642/WickedEngine/shaders)，`7f776d02094571dd2c8166c7e5879d5e93d2b642`，MIT（根LICENSE.txt） | `lightCullingCS.hlsl:main`→tile depth occupancy/协作cull；`ShaderInterop_Renderer.h`256 entity/8bucket布局与`shadingHF.hlsli`Point/Spot bitset consumer→比较tile候选/深度精细化和读取税，不采用通用entity product |

Adopt（设计选择，未实施）：light-centric bounded区域、compact range/ID consumer、count与scatter同predicate、Surface depth occupancy避免空域精细tests。

Adapt：EEngine reverse-Z/jitter/log24 slices、Point cutoff `distance+radius`、Point/Spot packed DB slots、portable WGSL workgroup scan/reduction、compute64-region tasks+2D indirect代替z-quad raster、Surface已有storage/sampled limits、one frame submit和fenced lifetime。

Reject：Bevy `try_write_z_slice`容量不足跳项+delayed resize（gpu.rs承认可能几帧lighting corrupted），其串行跨block global scan；Wicked bindless/wave scalarization/universal256实体上限。不能为WebGPU模拟兼容层或静默漏灯。

Original：128B LocalLightWork header、完整admitted IDs支持GPU DIRECT fallback、frame/epoch/publication合同、task前缀binarysearch工作组织、有界6MiBprofile、DIRECT/SPARSE校准和原子ownership切换。未来若复制具体源码，保相应license/notice并补CPU/GPU/真实production证据后才升级adoption；开源reference不证明EEngine更快。

<a id="m2-geometry-source-map"></a>

## 2026-10-08：M2 Geometry 参考核读（仅设计，不提升采用）

Local：审查 `a66667e04222481ca130c4c6d878118bf649bb9f` 的 Product cook/admission、shared four-bank residency、multi metadata、wavefront/refine、Arena/native winner、延迟 streaming 及 VSM/Temporal direct consumers。现有 meshoptimizer/Nyx 基础可保留，本次未实现新算法、未运行上游或新GPU验证。

| Reference（固定 revision / 许可 / 本次实际源码入口） | Adopt / Adapt / Reject / Original 与本地单元 |
|---|---|
| [Nyx](https://github.com/moonlovelj/Nyx/tree/bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b)；`bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`；[MiniEngine MIT许可](https://github.com/moonlovelj/Nyx/blob/bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b/MiniEngine/License.txt)。`MiniEngine/Model/Shaders/DAGCull.slang::ProcessNodeBatch/ProcessMeshletBatch/computeMain`；`GeometryStreaming.cpp::Update/SyncMemoryAndAddressTable/ImmediateEvict` 与 root pins；`MeshletBuilder.cpp::BuildVertexLocksByGroups/SimplifyGroup` | **Adopt（设计参考）** refine父子互补、missing-page完整coarse cut、所有DAGrootpins、page/group连续范围和反馈后地址发布。**Adapt** G2.0/1/3使用WebGPU多dispatch、exactProduct slot/gen、frame fence与delayed ring；G2.2保cook边界锁/误差。**Reject** wave/persistent全局poll、meshshader/bindless、独立streamsubmit、固定512帧grace、单Model全局状态、clamp输出掩盖overflow。Nyx two-pass HZB恢复是完整算法条件，不移植earlycull后省掉recovery |
| [meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)；`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`；[MIT](https://github.com/zeux/meshoptimizer/blob/9e1f07b159d3cb777f1c67ed31fc11fd117986f4/LICENSE.md)，Arseny Kapoulkine。`src/clusterizer.cpp::meshopt_buildMeshletsFlex`；`partition.cpp::meshopt_partitionClusters`；`simplifier.cpp` 的 edge-collapse/error/attribute-lock 与 `meshopt_simplifyWithUpdate`/Sloppy区别；`meshletcodec.cpp::meshopt_encodeMeshlet/meshopt_decodeMeshlet` | **Adopt（已有本地基础）** CPU/WASM cluster locality、shared-vertex partition、边界/属性锁与误差尺度，G2.2保vendoredkernels，不重新实现。**Adapt** EEngine有界canonicalwindows、refineDAG/float32pages/recipe与payload acceptance。**Reject** 把CPU SIMD codec无成本翻成per-pixelWGSL、用Sloppy/precision缩减替代质量证明。**Original** GPU resident/Arena布局及bank预算由EEngine consumers/cost决定；codec仅候选，不宣称新增compressionport |

本次从显式配置的固定源码快照核读所列函数/相关分支与许可，`validate-geometry-function-map` 核对固定map的7个文件hash；vendored meshoptimizer `source.json` 的22个文件SHA256全部匹配。核对范围不是完整Nyx engine audit，未读函数不列为新来源采用。既有来源账本/NOTICE不变；G2.2 Nyx differential的3/6 groups失败尚未判定，必须以完整coverage/error/attribute语义说明偏差，不能因“参考成熟”跳过。

Original：较小但固定四bank、authoritative multi metadata可回收ranges、exactslot/gen streaming、同精度96B frameattributes、合法actual-depth/count组织、Geometry-owned shadowcoverage都是拟本地适配设计；对应 [M2母稿 §11](../archive/eengine-v4-native-shading-design-record-2026-10.md#11-m2--geometry--virtual-geometry-alignment--scale-optimization) 与 [执行 §8](../implementation/eengine-v4-native-shading-execution-2026-10.md#m2-execution)。不存在合适portable donor完整替代这些WebGPU ownership约束，故保原基础并局部设计，不模仿nativeAPI框架。实施时重新核对真正修改的完整上游阶段及许可，补实际映射与独立oracle/production GPU证据；本轮不提升adoption或性能claim。

## 2026-10-08：G2.0 本地规模合同实现（不新增来源采用）

Local：`GeometryProductWorkload` 读取现有V3/冻结Product forest，mapper/RenderWorld发布实际depth与instance-aware上界；resident页校验计数，现有wavefront/Work header传播故障。Reference：上节已核读Nyx `DAGCull.slang` 的spatial traversal与refine父子互补，只作为既有语义参考；本轮没有搬入新上游函数。Adopt：保spatial parent不能冒作renderable coarse和完整cut条件。Adapt：WebGPU有限队列/多dispatch、协商binding/grid、r32 work namespace、submit/discard→retry。Reject：overflow clamp/partial成功与persistentpoll。Original：静态forest最大层宽/全leaf计数、按实例保守求和及已用header的fail-closed，属于本地合同扩展，不伪称Nyx移植。CPU完整集合/边界与真实Product→hierarchy→Work、native winner生产验证及限制见[执行§8.2.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#821-g20-实施结果与停止边界)；没有性能或来源adoption升级。

<a id="v4-planning-source-map"></a>

## 2026-10-08：G2.1 budgeted residency / streaming 本地闭包

Local：`GeometryProductResidencyProfile/SlotPool/GpuAbi/MultiRuntime`、`VirtualGeometryResidency`、scheduler/readback/streaming和Renderer恢复。Reference：沿用Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`、MiniEngine MIT，重新读取本地 `MiniEngine/Model/GeometryStreaming.cpp::Update/SyncMemoryAndAddressTable/ImmediateEvict`，文件SHA256=`acb3aa4786eb6367e92b99e9e295c83e0aade516d59578f23ff38496f838a072`；固定来源与许可沿用本页M2表及geometry ledger，不将本地快照hash冒称新upstream revision。Adopt：保root pin、payload先于location、撤销映射后安全退休的必要语义。Adapt：WebGPU四个boundedstoragebank、queue fence/device epoch、exactslot/generation/revision和单frame submit。Reject：上游D3D封装、独立submit与固定512-frame退休宽限。Original：128MiB auto预算、ABI3实际容量、单GPU目录的CPU free ranges、公平boundedverified与全source replay属于本地ownership修正，不新增完整Nyx移植声明。

CPU边界/lateIO/100次metadata回收/1–66Product恢复、真实GPU bank边界及两Productpressure、真实Renderer双Productwinner/HDR/abort→retry/recovery结果见[执行§8.3.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#831-g21-实施结果与停止边界2026-10-08)。超预算fixture仍观测reload/thrash；未做large-scene磁盘/网络与GPU帧P50/P95，不以预留容量减少提升性能或来源adoption。

<a id="g22-lean-geometry-source-map"></a>

## 2026-10-08：G2.2 lean Geometry / native consumers 本地闭包

Local：`GeometryCooker.cpp` 的 GroupMeshlets/SimplifyGroup/SerializeGroup、recipe/Product/OEGPACK校验与WASM ABI、FrameGeometryArena及frame writer/native raster/winner readers。Reference：重新核读本地Nyx `MiniEngine/Model/MeshletBuilder.cpp::BuildVertexLocksByGroups/SimplifyGroup/SerializeGroup`，声明revision `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`、MiniEngine MIT，快照文件SHA256=`b749346382b0f9a1574f0c0566a2860bff2acfbc6521df6f153a42653c81e84a`；沿用上表本地snapshot与revision核验边界。vendored meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`、MIT、1.3，实际核读partition与simplifyWithUpdate/属性锁；donor内0.25与本地不同，不冒称输出一致。

Adopt：保已有seam/domain/lineage/attribute locks、bounds/error/refine/bootstrap数学与完整source finest cut；本轮不移植新的复杂算法。Adapt：payload acceptance按真实lean bytes、WebGPU同精度六vec4 prepared产品、CPU admission需求预留和fenced retirement。Reject：Sloppy/packed精度缩减、D3D meshshader/wave/框架假设及为donor数量恢复旧layout。Original：删除无reader序列化payload、v7/ABI4 recook边界、reader偏移裁剪与有界Arena容量为本地责任。独立donor corpus自身语义保留；数量equal测试迁移依据、Native/WASM质量与实际production GPU/hit-miss/近裁面结果及限制见[执行§8.4.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#841-g22-实施结果与停止边界2026-10-08)。没有新增来源adoption等级、compression算法或性能改善声明。

<a id="g23-view-work-source-map"></a>

## 2026-10-08：G2.3 view work / shadow Geometry 本地闭包

Local：现有 hierarchy wavefront/fused leaf、Product/ordinary MeshletWork、FrameInstanceTransforms、FrameGraph与delayed shadow-demand ring。Reference：重新读取本地 Nyx `MiniEngine/Model/Shaders/DAGCull.slang::ProcessNodeBatch/ProcessMeshletBatch` 的 parent/refine互补、resident地址与缺页 coarse 分支，声明 revision `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`、MiniEngine MIT，文件SHA256=`6534dd8794248d693acd07488653a625df3b4fac11117f96537a43857dcfee7e`。本地无Git身份，hash核对不等于已核实upstream commit。

Adopt：保已有 resident refine cut、missing coarse与GPU完整work语义，不新增上游算法移植。Adapt：WebGPU prepare写actual-count二维indirect、独立shadow work/instance与同帧宏依赖、Product slot/generation和延迟反馈/fence。Reject：wave/persistent polling/mesh shader假设、未完整实现的two-pass HZB和为了共享work建立persistent cache。Original：directional clipmaps XY prism、Geometry owner/lifetime、每帧VSM参数binding与sampling constants真实writer均为本地接线/数学修正；不提升完整Nyx、VSM或性能adoption。真实生产off-camera/occluded/alpha/HDR、八类header、二维完整集合、pressure/abort/recovery及成本限制见[执行§8.5.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#851-g23-实施记录2026-10-08)。

## 2026-10-08：G2.4 conservative sphere 修正（本地数值责任）

Local：`GeometryCooker.cpp::MergeSphere`/refine与hierarchy验证、Native/Web共同recipe、`WebGeometryCookerAbiTest.cpp::AssertConservativeTranslatedHierarchy`。Reference：重新核读上述固定Nyx快照 `MeshletBuilder.cpp::MergeSphere`、simplification parent bounds与`Validate`（revision声明、MIT、文件hash沿用G2.2），以及vendored meshoptimizer固定`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`、MIT的`meshletutils.cpp::computeBoundingSphere`完整center/radius更新分支（hash见source.json）。没有新增upstream算法采用。

Adopt：保两球包含判断/最小合并中心及refine descendant conservative bounds。Adapt/Original：对象坐标约87651时float32 center舍入可欠包围约毫米，不能沿用源float算出的未修正radius；本地用double选择center，按实际存储float32 center重算两球所需radius再向外舍入，支持out与任一输入alias。Reject：扩大验证epsilon、复制源group sphere覆盖WithUpdate移动后顶点、降低坐标/顶点精度。新hierarchy recipe `eengine-geometry-hierarchy-v4.1-conservative-spheres`参与identity，vertex/page ABI不变；Native与两种WASM producer同切，旧内容需按新recipe重cook，Git保留历史golden。

原独立translated hierarchy oracle严格double containment失败，修后通过；Native/Web/Nyx corpus语义、thread determinism另核。此修正只增加cook的double distance/rounding，不增加GPU产品/记录/dispatch/每帧ALU，不声称GPU性能提升或完整大场景acceptance。实施结果与开放项只在V4执行§8.6.1维护。

## 2026-10-07：V4 planning source map（未实施、未提升采用）

本次复用两份 V4 提案和既有 SF 来源核读记录，核对本地 `b69a0a60b13930212fdc98f988443186fad024e4` 的实际 producer/consumer；不宣称本轮重新审计完整上游引擎，也没有运行上游或新的 GPU 验证。主/辅提案已为 history；唯一目标与详细单元分别见 V4 authority。复杂算法实施前仍须重新读取选定 revision 的完整相关阶段、license/关键分支，并补逐函数映射与缺口；本表是拟实施映射，不是 adopted。

| 固定来源 / license / 入口 | 拟本地单元与输入→产品→consumer | 必保条件 / 本地适配 / 未覆盖 |
|---|---|---|
| SF01 Wicked `df44c3db4c4927492bc9c791eac715d98d7ed091`，MIT；`visibility_analyzeCS.hlsl::main`、`visibility_resolveCS.hlsl::main`、`visibility_shadeCS.hlsl::main`、`wiRenderer.cpp::Visibility_Shade` | S0 native shade 参考，S1 非生产构建 Visibility/material route→counts/compact indices/indirect→native pipeline/HDR | 保 winner/背景、uniform/divergent 分类、完整 work 与 host dispatch 物理边界；Wicked tile masks不能冒称本地 CompactPixelBins 原样移植。sharded histogram/two-pass scatter 为具名本地方案；不照搬 bindless、Wave/push constants或硬件 pipeline 切换 |
| SF03 Forge `cd5046893faba2dc7869243873bf01f02a6f0df9`，Apache-2.0；`VisibilityBufferShadingUtilities.h.fsl::CalcFullBary/Interpolate2DWithDeriv`、`VisibilityBufferShade.frag.fsl::PS_MAIN` | S0/S1 winner+corners→bary/derivatives/material→HDR；S1 graph coordinate/Grad 数学核对 | 近裁剪/退化/透视/导数/normal/filter条件保留；其 consumer是fragment、使用nonuniform资源索引，不是portable compute bin donor |
| SF04 Filament `bb360e80259167c986e94db7b70153bcdb92c0e1`，Apache-2.0；`filament/src/fg/FrameGraph.cpp::compile/execute`及资源节点；同revision `libs/gltfio/src/UbershaderProvider.cpp` | S1 Program/Instance 与 publication lifecycle；S2 原子切换现有 FrameGraph product→consumer/lifetime 并立即退休，S3 验收 | 已有本地 FrameGraph KEEP；WebGPU queue fence/abort/late binding是本地集成，不移植nativeallocator；不据rasterprovider认定compute成本 |
| MaterialX `2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7`，Apache-2.0；`source/MaterialXGenGlsl/WgslShaderGenerator.cpp`；既有SF07图分析另有固定revision，不能混用 | S1 graph→validated typed IR/CSE/DCE/frequency/CXY→native source→registry | 只参考compiler/resourcebackend边界；该文件继承Vk generator，不能当完整可运行EEngineWGSLdonor。EEngine native lowering为本地实现，保现有合法graph/采样语义，不宣称MaterialX全节点支持 |
| GPUPrefixSums `98d93a4e9ed2f3c8353119515bf9be90a2e137ad`，MIT；`GPUPrefixSumsWebGPUapis/SharedShaders/rts.wgsl`（继承下文SF账本范围） | S1 非生产 bins counts→small prefix/offsets→scatter/indirect | 源版本有subgroups，portable共享内存scan不能只删subgroup调用；首版小表可用具名本地scan，多层/进度/overflow输入边界独立验证，不建大型scan框架 |
| 已有 R05 XeGTAO、VSM/IBL/BRDF、R12/R24/R25 FSR/Temporal/曝光固定来源，revision/license见对应日期条目 | S0/S1 native Lighting/AO/VSM query→HDR；S1 HDR/motion/reactive/exposure→实际 FSR stages→输出，S2 一次切换所有生产读者 | 保既有完整算法条件/颜色域/资源缺页/overflow/reset；本次只规划 consumer接线，不更新这些算法adoption。ReSTIR/GI/SSR完整donor留对应模块设计 |

固定链接与许可依据沿用 SF01/SF03/SF04 的下表；新增 compiler 参考：[MaterialX source](https://github.com/AcademySoftwareFoundation/MaterialX/blob/2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7/source/MaterialXGenGlsl/WgslShaderGenerator.cpp)、[Apache-2.0 license](https://github.com/AcademySoftwareFoundation/MaterialX/blob/2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7/LICENSE)。scan参考：[WGSL source](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/GPUPrefixSumsWebGPUapis/SharedShaders/rts.wgsl)、[MIT license](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/LICENSE)。作者论文/资料边界见主提案固定来源章节；DOOM coarse/VRS不列为M1必需移植，ReSTIR论文不替代完整开源实现。

测试映射见 [V4 execution §5](../implementation/eengine-v4-native-shading-execution-2026-10.md#5-source-mapping与测试迁移)。阶段内来源/本地差异按实际实现补齐；只有source核对、独立WGSL/CPU oracle、真实新production consumer证据齐全才调整采用状态。后面的R3/R4历史记录与失败结果不重写。

### 2026-10-07：S0 本地 native useful-work 实验（非生产采用）

沿用 SF03 固定 revision/Apache-2.0，重新核读 `VisibilityBufferShadingUtilities.h.fsl` 的完整 `CalcFullBary`、插值/derivative 与动态数组索引注释；本轮复用已有本地齐次 winner 扩展与生产数学，不复制 Forge 的 fragment/bindless renderer。没有移植新的完整效果或程序分类算法；S0 runner、fixture 与 calibration 是具名本地集成，不是外部算法采用。

| 核读/复用入口 | 本轮实际输入→产品→consumer | 差异 / 未覆盖 |
|---|---|---|
| SF03 `CalcFullBary/Interpolate2DWithDeriv`，已有 `winner_interpolation` / `surface_geometry_completion` | 真正 raster winner、arena/source corners→齐次 barycentric/CXY→native textureSampleGrad/HDR | 本地 W=0/负 W 数学保持；本轮实际 fixture 是 orthographic identity，透视/负 determinant 的新生产 oracle 尚未交付 |
| 现有 StandardAppearanceGraph 与 production `lighting_direct` / `environment_ibl` | 原 native Standard 数学、LightDatabase/cluster、resident VSM/非零 IBL→HDR | CPU oracle 独立 double algebra；旧 DirectLightingReference 的 diffuse-energy convention 不同，不冒充同语义 oracle；不提升 Filament/IBL/VSM 完整 adoption |
| FrameGeometryArena/FrameGeometryVertices 与 GPU timing/oracle infrastructure | actual ABI producer→prepared arena / resident fallback→isolated native shader；timestamps/readback→Cost Card | Scene、TextureResidency/routes、cluster/VSM producer 为简化 fixture，未切 production ownership；完整限制和结果只在 execution §3.1 |

来源 review、隔离 GPU 数值与物理成本本轮已记录，但 **新 production 消费证据不存在**；不提升来源 adoption、性能 claim 或 domains 的 Surface 生产状态。S1 完整 native compiler/publication 与 S2 唯一原子切换仍未实施。

### 2026-10-07：S1 native compiler/publication 首批本地构建（未闭合、未生产采用）

重新读取 MaterialX 固定 `2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7` 的完整 `WgslShaderGenerator.cpp` 与 `VkShaderGenerator.cpp`（Apache-2.0）：分离 graph code emission、资源 binding context 与 host pipeline；Wgsl generator 仍调用 Vk/Glsl emitter，不作为可直接编译的本地 WGSL donor。既有 SF07 图分析来源不换 revision；本地复用当前 AppearanceGraphCompiler 的合法 scalar IR/CSE/DCE/dependencies，未重新实现 MaterialX graph authoring。

| 来源 / 本地性质 | 本地实际入口 / 输入→输出 | 条件与缺口 |
|---|---|---|
| MaterialX emission/backend 分界；具名本地 `NativeMaterialStraightLineCxy` | `lowerNativeMaterial`：validated scalar IR→native named values/CXY/显式 query callbacks→WGSL | 无 node interpreter、field masks 或 cache；只有坐标祖先三点，nested texture 真实三次 query。既有 sampling finite-difference 语义保留，非 MaterialX 全节点移植；Product 分支已编码但 GPU 验证未闭合 |
| [W3C WGSL SampleGrad](https://www.w3.org/TR/2026/CRD-WGSL-20260921/#texturesamplegrad)，规范依据而非算法 donor | 显式 UV/dx/dy→compute native texture sampling | 不依赖 fragment derivatives/subgroups/bindless；纹理 transform 在实例数据中，完整 TextureResidency bank/sampler/min-mip 接线仍待构建 |
| 本地 WebGPU publication/lifecycle 集成，沿用既有 Registry | `GpuNativeMaterialPublication`：native source/layout +实例参数→immutable buffers/async leases→isolated native oracle | preflight、commit/abort/retry/fence、mock loss/compile rejection 有组件验证；不调用旧 Tape/cache/field publication，不提交 GPU frame，不声称 scene/production 或真实 recovery 闭合 |
| 本地独立 reference / test integration | `native-material-gpu.mjs` 原始 authored VECTOR graph→独立 reference WGSL，与 native output 比较 | 5类 graph×32 invocations，实际两个 texture binding sets、参数更新/abort/stable/retry；缺 gradient 负向控制能失败。CPU ideal filtering偏差仍诊断未完全解释，非真实 winner、非完整 S1/生产性能结果 |

源码与测试状态只见 execution §3.2；本轮没有新 production consumer 证据，**不提升 adoption**。

### 2026-10-08：S1完整非生产构建的Source Map（不提升production采用）

沿用上面S1 compiler核读和既有固定来源；本条记录最终本地实现映射，不声称收尾时又审计了完整上游仓库。详细实现、七项真实GPU结果、Cost Card及原失败见[执行计划§3.2.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#v4-s1-construction-record)。生产仍旧Surface，新production消费证据不存在，**不提升完整donor adoption或性能claim**。

| Source Map | 具体来源 / 本地映射 / 差异 |
|---|---|
| Local | AppearanceGraphCompiler scalar IR/CSE/DCE/dependency、现有winner interpolation/source decode、TextureResidency及cooked fields、Registry异步lease/preflight、FrameGraph/CommandContext、VSM/BRDF/IBL/AO/FSR原数学和owner |
| Reference | MaterialX `2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7` Apache-2.0：`WgslShaderGenerator.cpp/VkShaderGenerator.cpp` emission/resource分界；Wicked `df44c3db4c4927492bc9c791eac715d98d7ed091` MIT：`visibility_resolveCS.hlsl::main`、`Visibility_Shade`分类/native间接消费；Forge `cd5046893faba2dc7869243873bf01f02a6f0df9` Apache-2.0：`CalcFullBary/Interpolate2DWithDeriv`。FidelityFX ParallelSort `0c539948c8d196ae338d91efbc8ca495f1ea0d1d` MIT：`FFX_ParallelSort.h` count/reduce/scan/scatter，链接/许可沿用SF12，不采用radix sort |
| Adopt | 复用本地已存在的数学/基础设施，native代码调用纯Geometry/VSM/BRDF/IBL helpers；physical sun沿用Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` 的已有 `atmosphere_sun_irradiance`（MIT/Bruneton BSD及既有notices），保世界尺度、高度、LUT、有限太阳盘/地平线与photometry。这里只表示实际复用机制，不是整引擎/算法来源adopted状态 |
| Adapt | 原graph→straight-line scalar/CXY native emission及TextureResidency bank/sampler/minMip；portable小表prefix/32shards/tile-local aggregation，不搬Wicked bindless/wave或ParallelSort wave lane假设；regular/VSM实际GPU queue/atlas/page ABI与native alpha连接。Temporal scene stride、motion精度与FSR事务/fence按本地合同接线，不移植C++框架或私有submit |
| Original | 具名本地`NativeMaterialStraightLineCxy`、CompactPixelBins、finite raster count/prefix/scatter及immutable native publication；cooked half exact packed物理表示/显式原field采样；binding-limit所需的有限sun continuation（重算native inputs+HDR版本）；effect-owned Aux/Temporal生命周期与独立GPU/CPU oracles。没有合适的完整portable donor覆盖这些组合合同，因此本地适配设计，未伪称MaterialX/Wicked/Forge整套移植 |

早期条目的Product/资源接线/真实device测试缺口是当时快照，不改写为首轮已通过。最终独立GPU authored graph与CPU cooked-field/HDR测试覆盖见execution；CPU ideal SampleGrad偏差、真实VG streaming/driver-fault恢复和production性能限制继续保留。开源参考不证明本地更快，native bins与资源限制拆分的全成本仍由本项目测量。

### 2026-10-11：V5 Phase1非生产Final Pixel闭包

Local复用上述Geometry/VSM/BRDF/IBL/Scene数学和原Temporal identity语义。Adapt仅把既有Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` 的本地 `atmosphere_sun_irradiance` Sun LUT读取改为固定half-buffer normalized linear/clamp：`atmosphere/runtime.ts::atmosphereRuntimeWgsl(true)` → `FinalPixelAbi::final_pixel_solar_transmittance`，坐标/地平线/photometry仍共用原函数，MIT/Bruneton BSD及既有notices不变。本次未复制新的donor源码。Original是当帧分区publication、invocation内Sun/Seed与effect-owned submit事务；不伪称donor移植或native Temporal V2算法已实现。独立CPU插值/真实GPU filtered LUT、Native producer/Seed classifier和两个deviceepochs证据见[V5 Phase1报告](../performance/2026-10-11-final-pixel-phase1-closure.md)，仅非生产闭包，无性能/adoption提升。

### 2026-10-08：S2原子生产切换与来源证据边界

本轮是已构建 native subsystem 与真实 renderer foundation 的 ownership/生命周期接线和旧协议删除，没有新增外部 GPU 算法移植。Local 沿用 S1 的 compiler/Geometry/TextureResidency/BRDF/providers/FrameGraph/Registry；Reference 的 revision/license/具体入口仍是上表，不声称重新核读完整 donor。Adopt/Adapt 是这些既有数学和 owner 接入真实 Scene/material publication、主/VSM alpha、唯一 HDR 与 Temporal/FSR；Original 是 `GpuNativeMaterialScene` 的 immutable candidate/成功提交切换、完整物理 BindingSet、原子 cutover 的资源账/失败退休及实际 Renderer 双输入 oracle。

`native-surface-production` 和 `native-surface-product-production` 分别通过 cooked resident 与普通 Scene→真实 WASM cook→Geometry Product→实际 Renderer 的唯一 production 链；两者包含更新、abort/retry、alpha、resize/motion、受控 device loss 后实际 Renderer recovery 和资源账。完整 source/build 身份、独立数值范围、28个S1已存在测试失败和未运行的S3成本/画质项只见[执行计划§3.3.1](../implementation/eengine-v4-native-shading-execution-2026-10.md#v4-s2-cutover-record)。这是新 production 接线证据，不是整套来源采用或性能证明。

`geometry-function-map.json` 中三个 VisibilityBuffer/raster/material 映射保留固定来源 hash/token 核对，但改为 **pending-native-adoption** 并列出新 native 独立逐函数验证责任；旧 Tape/raster consumer 已删除，不能沿用历史 consumer 名称自动宣称 adopted。下文 R3 原采用/实验结果及数值失败不重写。

## 2026-10-05：Surface 集中重建的固定来源与阶段映射

### 状态与检索边界

本条目服务于[当前设计](../design/eengine-extreme-performance-rebuild-2026-10.md)和[执行文档](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md)。本轮先核可复制具体算法，再对照作者资料；下表是已调查/拟移植及参考选择，**没有实施新生产链，没有运行上游或GPU，不提升adoption或性能状态**。下文早期Phase/未提交文字属于当时调查记录，当前实现须查源码，当前进度须查workstream/执行文档。

2026-10-06 补充：A1 已核读 SF04 固定 revision 的 `FrameGraph.cpp::compile/execute`、`PassNode::registerResource` 和 `ResourceNode::resolveResourceUsage`：active first/last→各 node devirtualize/destroy list，对应本地 `FrameGraph.compile` 的 `acquire_before/release_after/resource_slots`→`executeCompiled` 自身事件。保留 import/version/dead culling/ordering；本地新增完整 old-reader-before-overwrite 依赖，未把上游 TODO 当作合法输入。WebGPU queue fence、abort/native fallback、late-bound history/scratch 是本地集成，未照搬 native backend 或销毁时机。CPU 结构/版本测试和当前真实 GPU executor→buffer→readback 均有结果，范围见执行文档 §5.1；这是选定生命周期事件策略的实现核对，不宣称完整 Filament FrameGraph 移植或其他 SF 项已采用。本文下面的“拟议/未实现”文字属于 2026-10-05 来源设计时点，此补充仅覆盖 A1。

Wicked、Intel CPS、Forge、OSS的所列本地冻结源码与固定revision网络原文已核对相同；Filament、GPUPrefixSums、Twinklebear所列源码直接读取固定原文。DOOM以冻结完整PDF/text核对，网络解析超过工具大小上限；SHA256与账本一致。来源repo存在完整工程不表示本轮已经逐文件审完整套引擎；下面限定到明确算法profile。

### 固定revision、许可与入口

早期 B1 复审记录见[执行文档历史附录H.2](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md#64-实施与复审核对2026-10-06)，只供追溯返工理由；当前实现与缺口由该文§6.11维护。本账本登记来源/差异/采用，不复制阶段状态。`ExactAppearanceDag`/产品打包与手工采样属于本地实现；SF07 不提供该解释器或 sampler donor。旧 `GpuSurfaceDomainAbi` 的测试使用不登记为 production domain adoption；不因 reader 计数或 shader 编译通过提升 SF01/02/07 的采用状态。

| ID | 固定revision / 许可依据 | 具体完整源入口 | 选定范围与未覆盖项 |
|---|---|---|---|
| SF01 | Wicked df44c3db4c4927492bc9c791eac715d98d7ed091；[MIT](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/LICENSE.txt) | [analyze](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/visibility_analyzeCS.hlsl)、[resolve](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/visibility_resolveCS.hlsl)、[shade](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/visibility_shadeCS.hlsl)、[surface helpers](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/surfaceHF.hlsli)、[host](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/wiRenderer.cpp) | non-MSAA tile分类/bin/indirect/masked消费的结构；不称完整Wicked材质/RT、跨primitive sparse donor |
| SF02 | Intel CPS 63ad5c1adafbfcc2869a200f50a5ea11f28b4887；所列shader头Apache-2.0 | [ComputeShaderTile](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl)、[GBuffer](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/GBuffer.hlsl)、[ShaderDefines](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ShaderDefines.h) | 原GBuffer-first、rate2 coarse/full覆盖用于对照；加入normal/roughness/shadow风险或改阈值后为本地Signal Footprint Admission |
| SF03 | Forge cd5046893faba2dc7869243873bf01f02a6f0df9；[Apache-2.0](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/LICENSE) | [VisibilityBufferShadingUtilities](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)、[shade consumer](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Examples_3/Visibility_Buffer2/src/Shaders/FSL/VisibilityBufferShade.frag.fsl) | CalcFullBary＋Interpolate*WithDeriv的完整数学profile；不选CalcRayBary、64-bit visibility、软件raster全工程 |
| SF04 | Filament bb360e80259167c986e94db7b70153bcdb92c0e1；[Apache-2.0](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/LICENSE) | [FrameGraph](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/filament/src/fg/FrameGraph.cpp)、[PassNode](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/filament/src/fg/PassNode.cpp)、[ResourceNode](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/filament/src/fg/ResourceNode.cpp) | compile资源首末事件→execute事件列表；native backend枚举/资源销毁语义不照搬 |
| SF05 | GPUPrefixSums 98d93a4e9ed2f3c8353119515bf9be90a2e137ad；[MIT及根CUB BSD notice](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/LICENSE) | [RTS WGSL](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/GPUPrefixSumsWebGPUapis/SharedShaders/rts.wgsl)、[Dawn host](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/GPUPrefixSumsWebGPUapis/Dawn/main.cpp) | reduce/spine_scan/downsweep inclusive u32完整算法；该版本要求subgroups，作为协商特化；不选look-back或fallback spin算法 |
| SF06 | OSS 473a59bbcdd30e3366cc567d66a5a97353620d48；[Apache-2.0](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/License) | [RenderTaskProcessing](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/RenderTaskProcessing.compute)、[ShadelAllocator](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/ShadelAllocator.cginc)、[VirtualRenderTexture](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/VirtualRenderTexture.cginc)、[host](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Scripts/ObjectSpaceShadingPipeline.cs) | occupancy/task/虚拟地址与filtering对照；不直接采用其后验overflow、逐instance host、Htex/RT/GI全工程 |
| SF07 | Filament同SF04 / Apache-2.0 | [UbershaderProvider](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/libs/gltfio/src/UbershaderProvider.cpp)、[MaterialProvider](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/libs/gltfio/include/gltfio/MaterialProvider.h) | 有限预构建程序与material instance参数/route的架构参考；无完整AppearanceGraph generic执行donor |
| SF08 | [DOOM GPC2025完整PDF](https://static.graphicsprogrammingconference.com/public/2025/talks/variable-rate-compute-shaders-in-doom-the-dark-ages/Fuller-Hammer-variable-rate-compute-shaders-in-doom-the-dark-ages.pdf)；SHA256 e5fe7cf223006bf95089eb2890c878a47aecccd612eb9e5398c1fe43273d0fad | p11–24 compact/remap，p27–38质量，p48撤回composite/fog VRCS，p58/62 future | 第一方技术参考，无本轮已核完整可复制源码许可；未来建议不称已实现 |
| SF09 | Twinklebear webgpu-marching-cubes 1d550a3de65ef2f8c10a89069526c5d2b8b0413b；[MIT](https://github.com/Twinklebear/webgpu-marching-cubes/blob/1d550a3de65ef2f8c10a89069526c5d2b8b0413b/LICENSE.md) | [block exclusive scan](https://github.com/Twinklebear/webgpu-marching-cubes/blob/1d550a3de65ef2f8c10a89069526c5d2b8b0413b/src/exclusive_scan_prefix_sum.wgsl)、[block sums scan](https://github.com/Twinklebear/webgpu-marching-cubes/blob/1d550a3de65ef2f8c10a89069526c5d2b8b0413b/src/exclusive_scan_prefix_sum_blocks.wgsl)、[add sums](https://github.com/Twinklebear/webgpu-marching-cubes/blob/1d550a3de65ef2f8c10a89069526c5d2b8b0413b/src/exclusive_scan_add_block_sums.wgsl)、[host](https://github.com/Twinklebear/webgpu-marching-cubes/blob/1d550a3de65ef2f8c10a89069526c5d2b8b0413b/src/exclusive_scan.ts) | 无subgroup Blelloch up/down sweep及block offsets完整GPU profile；host chunk循环/private submit/readback不采用，多层有界发布是具名本地调度适配 |

### 源阶段 → 本地产品 / 分支映射

| 原始阶段 | 输入 → 输出 | 保留关键条件与不变量 | 本地拟议阶段与差异 |
|---|---|---|---|
| SF01 analyze main | primitive IDs/extent → uniform/divergent tile列表及counts | 背景、合法尾部、同primitive uniform；原MSAA sample0分支需明确profile | S1 Coverage/TileWork；non-MSAA选定范围，Wave判定协商subgroup或workgroup reduction |
| SF01 resolve bin publication | tile/primitive shaderType → tile/type mask和indirect | 每tile每type只append一次；uniform/divergent列表；背景独立 | S4有限family bins；family是本地ABI，不恢复逐材质全屏扫描 |
| SF01 shade main | bin tile/primitive/Surface → radiance | 匹配shaderType lane、合法extent、背景/Surface load失败 | S5/S7 worker覆盖参考；load失败本地仍必须有合法结果/明确失败，不把退出不写当成功 |
| SF02 ComputeSurfaceDataFromGBufferAllSamplesCPS | 四个真实surface → depth/normal/导数facts | 原来已经支付完整GBuffer成本 | S6 Lighting facts；不证明pre-material省算 |
| SF02 RequiresPerPixelShading | depth/positionViewDX,DY/normal → coarse/full | CPS_RATE×sqrt(2)×深度梯度阈值；原逐分量normal常量 | 原profile保留对照；新风险/阈值为本地Signal Footprint Admission |
| SF02 ComputeShaderTileCS | facts/light list → 完整lighting | top-left先算；coarse splat；DEFER_PER_PIXEL拒绝cell补做；零灯写零；32×32/rate2为256 invocations | S6/S7完整coarse/full覆盖；不将rate1当1024 invocations可用，不移植静态容量截灯 |
| SF03 CalcFullBary | clip三顶点/NDC/pixel比例 → λ、相邻像素差分 | determinant、透视分母、Y方向、邻点重新归一化 | S2/S5唯一Geometry；不改affine gradient或clampW；既有齐次W=0/负W扩展独立oracle |
| SF03 Interpolate*WithDeriv | 实际属性/权重 → 值及梯度 | 布局、坐标变换、两轴footprint；值与导数合法性分开 | GeometryRecord→Appearance textureGrad；粗率足迹另声明，不隐式mip bias |
| SF04 compile/registerResource | edges/side effects → 活跃pass、first/last、各node事件 | dead culling、import ownership/version/subresource、执行顺序 | A1 acquireBefore/releaseAfter；不采上游read-before-write TODO为合法输入 |
| SF04 execute | 已编译列表 → acquire/execute/release | node仅消费自己事件 | A1 execute不扫全表；GPU真正销毁/retire、abort/commit仍本地 |
| SF05 reduce | vec4 counts → 每4096 scalar partition total | tail补零、subgroup-size agnostic、uniform barriers | S4 counts/reduction scratch；requires subgroups |
| SF05 spine_scan | partition totals → inclusive partition prefixes | 单workgroup分段carry与barriers | S4 prefix；无“最后workgroup”自旋 |
| SF05 downsweep | input/prefix → inclusive offsets | 局部和、前partition offset、尾部写域 | exclusive=inclusive−input、scatter/args/overflow是本地集成 |
| SF09 block main | 512个padding合法u32 → exclusive局部offset＋block total | 256 lanes，每lane两项；upsweep→root置零→downsweep及完整barriers | 无subgroup基线scan；padding必须初始化，不能越界或读旧尾部 |
| SF09 blocks main/add sums | block totals/carry → exclusive block offsets → 全局offset | carry语义、block顺序和加offset | 对tile counts使用有界多级GPU发布；调用者encoder，无private submit/等待/readback |
| SF06 allocation/allocator | occupancy popcount → size-class remap | 8/16…64 class、零需求不分配；原overflow后验检查 | cache/task结构参考；本地必须先预留/commit并提供无损full-rate，不能直接照搬后验overflow |
| SF06 RenderTaskPrepare/IndirectDispatch | occupancy → actual task/offset/count/args | 枚举完整bitfield，actual counts | S4/S8；原逐instance CPU编码不进入本地有限命令 |
| SF06 VRT_ReadTexture/SampleHtexture | chart/mip/remap → filtered result | unmapped、occupancy rank、边缘clamp、Htex权重与mip filtering | C贵closure对照；未选Htex不能称seamless OSS已port，point cache另有本地合同 |
| SF07 getMaterial/createMaterialInstance | material key/UV map/archive → 程序与参数实例 | 有限archive与显式支持分支、dummy资源和lifetime | C有限family参考；完整任意DAG、3UV、动态输入由本地Exact Appearance DAG Execution承接 |

所有本地产物均是拟议接口，尚未实现。选定源算法的normal/finite/采样分支必须在源到本地oracle中逐项核；WebGPU绑定与生命周期适配不能暗改算法。

### 论文与详细技术资料

- [Filament FrameGraph作者说明](https://google.github.io/filament/notes/framegraph.html)：资源首末/usage及import/history边界。
- [Intel CPS README/GPU Pro 7入口](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/README.md)：GBuffer-first算法范围。
- [DAIS论文](https://cg.ivd.kit.edu/publications/2015/dais/DAIS.pdf)：插值依据；本轮网络访问超时，沿用固定源码和已有冻结研究，不宣称本轮在线全文重读。
- [DOOM Microsoft第一方说明](https://developer.microsoft.com/en-us/games/articles/2026/04/variable-rate-compute-shaders-doom-the-dark-ages/)与SF08完整PDF：texturing compact与Lighting tile locality、去块/轮廓/噪声、算法撤回成本。
- [OSS作者preprint](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/object_space_shading_preprint.pdf)：对象空间地址、需求/过滤；不据此宣称本地完整移植。
- [RTS算法图/bibliography](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/README.md)及[NVIDIA GPU Gems scan](https://developer.nvidia.com/gpugems/gpugems3/part-vi-gpu-computing/chapter-39-parallel-prefix-sum-scan-cuda)：prefix独立数学参考；CUDA执行模型不照搬。
- [WebGPU作用域](https://gpuweb.github.io/gpuweb/#synchronization)、[WGSL同步](https://www.w3.org/TR/WGSL/#synchronization-builtin-functions)：dispatch发布、relaxed atomics、workgroup barriers范围；spec不等于目标browser实测支持。

### 本地算法缺口、来源检索与采用门槛

检索覆盖以上完整源码，以及DACS、Decoupled Sampling、Filament材质provider、OSS/FastAtlas路线和WebGPU材质图/scan公开项目。没有得到能够完整替代本地AppearanceInstruction DAG、连续域/LOD身份、全closure dirty union、缓存/历史、WebGPU无损overflow的单一donor。

1. **EEngine Domain-Scheduled Surface**：publication domain＋有限family work＋完整indexed异常＋分信号采样与immutable合成。SF01/02/08提供局部阶段参考，完整组合本地。
2. **Exact Appearance DAG Execution**：复用现有scalar IR/操作数学/采样，publication liveness＋有限generic kernel；SF07只提供family架构参考。必须对constant/parameter/input/texture/operation/product/normal-product、坐标DAG及finite语义逐项验证，无节点截断。
3. **Signal Footprint Admission**：共同合法域/当前guide/provider风险→独立signal率。SF02原profile用于对照，新判据与质量预算本地，不能仍叫原CPS完整port。
4. **Field Cache Publication**：完整intern描述/动态witness、唯一writer、pin/generation/retire与miss-only需求；SF06提供occupancy/task参考，不保证本地完整identity与overflow。
5. **Bounded Tile Count Scan**：SF09 block scan数学、有限层级GPU counts/offset/scatter/args；padding/checked-u32/容量/调用者command集成本地。SF05特化不能成为无subgroup正确性前提。

采用状态继续为not adopted/拟移植/参考。只有源映射、许可证notice、独立CPU/WGSL对照和新生产GPU producer→真实consumer齐备，才按实际覆盖更新。typecheck/build/小fixture或原论文性能数字不能提升整链正确性、性能和功能完成状态。

---

## 初始化调度研究（2026-10-15）

对应[初始化调度设计](../design/eengine-initialization-scheduling-2026-10.md) / [执行](../implementation/eengine-initialization-scheduling-execution-2026-10.md)。研究起点`30292e0e`；下表维持Reference级。INIT-1/INIT-2使用本地实现，不声称移植three.js/The-Forge或提升donor adoption/正式性能claim。`CookedAssetPreparation`/`CookedAssetProtocol`/`cooked-asset-worker`落实session/task/epoch、每Worker descriptor注册、唯一buffer transfer、信用和主线程receipt；`GeometryProductResidentAttributes`迁到assets复用原验证数学，`TextureProduct`沿用原完整容器校验。实现与实测限制只读执行文档。

| 固定来源 | 实际阅读入口 | 参考与本地目标 | 不采用的执行假设 |
|---|---|---|---|
| three.js r180，commit `0af9729d0c143a86a1d725d6e2c3ad83301f3f34`，MIT | [DRACOLoader.js](https://github.com/mrdoob/three.js/blob/0af9729d0c143a86a1d725d6e2c3ad83301f3f34/examples/jsm/loaders/DRACOLoader.js) 全文件，`decodeGeometry`/`_getWorker`/`_releaseTask`/`DRACOWorker`；[WorkerPool.js](https://github.com/mrdoob/three.js/blob/0af9729d0c143a86a1d725d6e2c3ad83301f3f34/examples/jsm/utils/WorkerPool.js) 全文件 | Reference：按task cost选择worker、传入/返回ArrayBuffer ownership；本地复用已有`AssetWorkerPool`，Cooked协议+credit+epoch+本地验证品牌 | 不引入DRACO、THREE对象、无界queue或缺少cancel/generation的简单pool；不照搬buffer identity缓存作为asset验证 |
| The-Forge，commit `cd5046893faba2dc7869243873bf01f02a6f0df9`，Apache-2.0 | 下载固定完整源文件[ResourceLoader.cpp](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Resources/ResourceLoader/ResourceLoader.cpp)，研究`streamerThreadFunc`/`allocateStagingMemory`/`flushResourceUpdates`/`waitForToken`相关调用链 | Reference：准备、staging、submitted/completed token区分与有界资源set；本地映射hidden payload→frame candidate→commit/fence retirement | 不带入native copy queue/semaphore、多GPU、专用提交与阻塞wait；WebGPU使用现有单frame submit |
| HTML Living Standard（2026-10-15读取）、WebGPU规范、Worker API文档 | [transferable objects](https://html.spec.whatwg.org/multipage/structured-data.html#transferable-objects)、[WebGPU](https://www.w3.org/TR/webgpu/)、[Worker fetch](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope/fetch) | Platform：buffer transfer会detach，品牌/WeakMap不跨realm；worker可fetch不要求让GPU owner迁移 | 不假定GPUDevice/pipeline可transfer，不要求SAB/COOP/COEP，不把transfer称为CPU到GPU零拷贝 |
| Epic VSM文档（2026-10-15读取，无源码pin） | [Caching / Managing Cache Invalidations](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-shadow-maps-in-unreal-engine) | Reference概念：bounds扩大失效、streaming LOD与动态变化不同、cache有效性；本地设计来自当前VSM源码 | 非源码移植，不采用experimental LOD invalidation开关或静态/动态双atlas；不据此宣称等同Unreal算法 |

Local / Original：frame事务地址发布、coarse predecessor影响集合、requested与selected-dirty双域、有界完整页重建和view-settled协议由本地源码约束设计；不声称存在覆盖全链的单一donor。既有Nyx coarse/fine互补、VSM算法与材质coverage来源合同保持。实施若实际复制代码须保留对应notice并补精确本地函数映射；阅读记录不等于算法采用。


## 2026-10-03：Surface V3 第一版优化设计映射（待实施）

### Phase 2 实施中：组件代码与完整接线分开记录

### Phase 3 预备实现：FieldStore owner（未提交）

按用户新增的来源优先规则，Phase 3 的有界分配、request/dedup/admit/publish 阶段继续对照固定 OSS `473a59bbcdd30e3366cc567d66a5a97353620d48` 的 `RenderTaskProcessing.compute`、`ShadelAllocator.cginc` 和 `VirtualRenderTexture.cginc`。本地只移植阶段边界和有限 allocator 约束，不复制 Unity/RT 绑定或作者工程的 chart/GI 语义；完整 Field key、generation、field version、sampler、texture/geometry domain 仍来自 EEngine publication。

当前未提交代码：`GpuSurfaceFieldStoreAbi.ts` 定义 12-word 完整 identity、4-way bounded sets、128 MiB 默认预算及 negotiated segment；`GpuSurfaceFieldStore.ts` 是唯一长期 owner，支持同一 command 的 reset、GPU producer 统计、generation 和销毁。`SURFACE_FIELD_STORE_COMPUTE_WGSL` 已加入真实 lookup/publish：完整 key compare、有限四路 probe、CAS owner、hit/miss/full counters；`.local/validation/surface-optimization-v1/surface-field-store-gpu-oracle.json` 的 D3D12 fixture 验证 3 requests/3 hits/2 publishes/0 overflow。它尚未接入 `SurfaceMaterialCachePass` 的生产 lookup/evaluate/consume，也没有把旧 dense cache 物理删除，因此不能标 Phase 3 完成。Contract tests 已覆盖 identity-vs-hash、四路容量和 WGSL key comparison。

### Phase 4 预备实现：SignalStore owner（未提交）

SignalStore 的 packet/spill ABI 对照 Intel CPS 的 coarse/fine/overflow 分支和 OSS 的 bounded allocator/task publication 边界；不复制其 GBuffer 或 Unity/RT 绑定。`GpuSurfaceSignalStoreAbi.ts` 保留六种 direct/env/coat signal、provider revision、shadow/AO/footprint key；`GpuSurfaceSignalStore.ts` 提供 64 MiB 分段 owner、generation、reset 和生命周期。它尚未替换 `SurfaceLightingWorkPass` 的四个 dense packet/history 平面，Contract tests 覆盖 lobe identity、packet/spill容量和完整 key compare。

此项尚未完成、尚未提交，不改变 Phase 0–1 的完成身份，也不提升采用或性能状态。继续沿用下表已固定的 Forge、Wicked、Intel CPS 与 OSS 源入口和许可证；跨 primitive 的字段 partition、区间传播及有界 primitive setup 是具名本地 **Continuity-Domain Signal Sampling**，不是这些 donor 已交付的完整组合算法。

| 来源/本地规则 | 目前的本地代码 | 保留的输入、分支、发布与限制 |
|---|---|---|
| Wicked 完整 tile coverage、合法 lane 与 bin publication 阶段参考；跨 winner partition 是本地扩展 | `surface_cell_classify.ts`、`GpuSurfaceCellPlanAbi.ts` | 64 invocations；字段/信号各独立 workgroup；2×1/1×2/2×2/4×4，diffuse 可到 8×8。完整几何/字段兼容由必须提供的事实库判断，没有默认 stub。fine/grid 使用公式地址；mixed 6-bit owner 与 representative；每平面自己的覆盖 mask；常量不分配结果 slot。当前 D3D12/FXC 不接受旧串行 plane 循环的同步流，已调整为 dispatch Y=21，未降低共享语义 |
| Forge/DAIS 既有 HomogeneousWinnerInterpolation；矩形有理仿射极值与 finite-pixel 差分界为本地扩展 | `surface_cell_address_math.ts` | 原始 W 为零/负值继续有效；矩形分母穿零只拒绝对应 footprint；包含实际 consumer 运算重排、消减与有限差分的误差余量。normal box 用包围球证明整个内部方向界，不能只采盒角就宣称完整 cone |
| 既有 Geometry source/resident attribute decode 与 Phase 1 continuity publication；去重/容量是本地集成 | `SurfaceGeometryPass::addCellSetupsToGraph` → `SurfaceCellGeometrySetup` → `surface_cell_geometry_setup.ts` | reset/request-admit/finalize-indirect/build/consume；严格 winner 只用于本帧 setup 去重，不作共享判据。弱 CAS 重试/探测有限；request 不读取其他组尚未发布的 slot；容量/碰撞失败保留同 Geometry owner 的 direct math 入口。普通 metadata 读实际 payload offset；Product 读其 aligned triangle bytes 后的 v2 metadata。没有恢复旧 Winner coordinator，也没有生成全屏 GeometryRecord |
| Phase 1 实际 decoded texture hierarchy；局部查询为本地算法 | `texture_local_variation_query.ts` | generation/revision/resident mip、repeat/mirror/clamp、bilinear halo、所交叠 mip 和有界节点查询；consumer 不读取材质 texel。缺摘要或未知 footprint 只拒绝依赖字段，不以 whole-texture min/max 代替局部 bounds |
| 既有 Appearance scalar graph 与有限程序 lowering；区间传播为本地算法 | `appearance_field_bounds.ts`、`GpuSurfaceAppearanceBoundsAbi.ts`、`GpuAppearancePublication` | 同一 graph 根、同一 constant slot；逐输出 seam/dependency 闭包。乘加、除法、clamp、ORM、normal decode、normal moment 等的值界；UV 仿射坐标传播 finite-pixel gradient。奇点/未支持坐标导数只使相关输出 unknown。整数指数使用有界算术证书；其余 pow 不冒称拥有跨驱动严格误差界。sin/cos 使用适用区间内的绝对精度余量。publication 的 compact metadata 中实际上传 bounds/常量/routes，并同步数值编辑；独立旧 evaluator 资源仍待 Phase 3 切断 |

已取得组件诊断：8 个 synthetic-fact GPU partition 场景；7 个真实 decoded texture pool + 生成字段 bounds 场景；1,445 个独立高斯消元参考位置与分母穿零；普通/Product setup shader profiles 编译；普通几何真实 FrameGraph/allocator/indirect 的 64 pixel / 2 winner / 2 setup 执行。artifact 位于 `.local/validation/surface-optimization-v1/`，均为 diagnostic，不是 accepted evidence。Dawn adapter/cache blob stderr 警告仍存在；不能称驱动问题已修复。

**尚缺**完整 production fact library、Product 实际数据 GPU 执行、溢出 direct 消费、旧 classifier/pixel-task ABI 的生产切断及固定 batch 真实调度；旧 `SurfaceWorkRuntime` 仍运行旧 classifier。上述组件结果不证明本轮跨 primitive 共享已在 Showcase 生效，更不证明 Surface 总时间/画质收益。Phase 2 完整结束前不提交其局部实现。

### Phase 1 实施与来源边界

实际代码与检查范围见[Phase 1 发布记录](../archive/surface-work-v3-optimization-v1-phase1-implementation-2026-10.md)。连续域与角点lineage为具名本地Continuity-Domain Signal Sampling的publication部分；六种域、独立risk、LOD-local继承、位置/属性误差及上取整tangent角锥不是OSS或DOOM已交付的完整算法。

既有meshoptimizer donor固定`9e1f07b159d3cb777f1c67ed31fc11fd117986f4` / MIT，使用已归档`indexgenerator.cpp`的完整记录remap与`simplifier.cpp`的attribute/update路径；不改vendor算法，hash仍严格核对。source lineage随实际weld/split/update/compact保留到`GeometryCooker.cpp::BuildMeshlets/SimplifyGroup/SerializeGroup`；source角点未能精确字节回查不再导致整个几何域清零。普通资产对应`SurfaceContinuity.ts` → `GeometrySurfacePublication.ts` → GpuAssetStore的真实metadata upload，Product对应同一64 B metadata → group/page publication。Native和两个WASM版本同步profile/flags。

局部纹理min/max hierarchy、wrap/footprint、normal cone与binary codec为本地方案，复用既有TextureResidency/TextureAssetPackage ownership；不是Intel CPS或OSS filtering的完整port。Cooker对实际RGBA8 variant产生离线摘要；压缩格式未引入不完整CPU decoder，使用`TextureVariationResidency`完整GPU逐mip/level reduction，消费真实resident格式解码值。保留generation/revision、resident mip准入、有限32 MiB池、准入失败局部unknown、单producer、abort/retire和无额外production submit。

重新取得并核读固定OSS`473a59bbcdd30e3366cc567d66a5a97353620d48` / Apache-2.0的`Resources/VirtualRenderTexture.cginc`、`ShadelAllocator.cginc`与`RenderTaskProcessing.compute`：沿用occupancy/address/filter与task发布阶段边界的参考，不声称本地已采用其Htex/RT/GI或完整allocator。GPU物理sRGB转换以实际textureLoad输入为oracle，不能把理想CPU pow当硬件精确值。

生产GPU纹理摘要组件的五个真实case已通过，仍不提升Surface整体adoption/性能claim。新classifier、FieldStore、SignalStore、reconstruct尚待后续Phase；局部组件GPU证据不冒称整帧链路已通过。

执行更新：用户已要求逐 Phase 完整实现、检查、每阶段一次提交。Phase 0 已完成身份冻结、资源删除/依赖清单和独立容量政策检查，详见[Phase 0 清单](../archive/surface-work-v3-optimization-v1-phase0-inventory-2026-10.md)；尚未实施/验证下表复杂算法，采用状态不变。以下“本次只形成设计”指此前设计编写阶段。

对应[第一版优化设计](../design/eengine-extreme-performance-rebuild-2026-10.md)与[执行文档](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md)。本次只形成设计，不修改生产源码、不运行测试、不提升任何 adoption 或性能 claim。下文历史主链名称和验证记录不能当作本方案已接入。

沿用本账本固定的 Forge `cd5046893faba2dc7869243873bf01f02a6f0df9` / Apache-2.0、Wicked `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT、Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887` / shader Apache-2.0、OSS `473a59bbcdd30e3366cc567d66a5a97353620d48` / Apache-2.0，以及 DOOM GPC2025 PDF（SHA256 `e5fe7cf223006bf95089eb2890c878a47aecccd612eb9e5398c1fe43273d0fad`）。固定 URL、许可和源文件详见下文“选定来源到本地阶段的映射”及 10-01 `DependencySamplePages` 条目。早期“仅审部分 OSS”的范围与 10-01 追加源文件映射是不同时间记录，本轮不宣称重新审完上游全仓。

具名本地方案为 **Continuity-Domain Signal Sampling（连续表面域分信号采样）**，配合稳定 FieldStore、有界 SignalStore 和固定 batch 工作区。检索范围包含上述完整 shader/已列 host 源阶段、DACS/OSS 与对象空间着色、Decoupled Sampling、Visibility Buffer、DAIS 和 DOOM 技术说明；没有完整覆盖本地连续域、前置字段缓存、变率照明、LOD publication 与 WebGPU 生命周期的单一 donor。DACS 许可未明确的源码不复制，DOOM 演讲没有完整可复制源码许可。

| 固定源阶段与入口 | 输入 → 本地拟实施产物 → consumer | 保留条件、本地扩展与失败分支 |
|---|---|---|
| Forge `VisibilityBufferShadingUtilities.h.fsl::CalcFullBary/Interpolate2DWithDeriv`，既有 HomogeneousWinnerInterpolation 数学 | clip/属性与合法 winner → FrameGeometry primitive setup + SurfaceGeometry address/hot/cold → Appearance/Lighting | 透视/梯度、近裁剪、退化与合法 footprint；不新建第二几何 producer。setup 容量不足由同一 owner 直接计算；不是完整 DAIS/Forge port |
| Wicked `visibility_resolveCS.hlsl::main`、`visibility_shadeCS.hlsl::main` | coverage/profile → SurfaceWork tile masks、compact/indirect → 有界字段/信号 workers | 保留空背景、合法 lane、完整覆盖；去掉相同 primitive 才可共享的本地门槛。上游仍逐像素 Surface，跨 primitive/field rate 是本地设计 |
| Intel `ComputeShaderTile.hlsl::ComputeSurfaceDataFromGBufferAllSamplesCPS/RequiresPerPixelShading/ComputeShaderTileCS` | depth/normal/light-list 风险 → 局部 signal coarse/fine → 完整 lighting 输出 | 保留边界拒绝、零灯覆盖和补做语义；本地不用已生成 GBuffer 冒充免费前置输入，不直接复制阈值。未知风险只细化关联信号 |
| DOOM PDF 11–15、23–25、27–38、55–58 页 | rate/primaries/coverage → cell templates/remap → immutable packet reconstruct | 位置/边缘/去块问题保留；surfaceID 属未来构想。连续域/字段误差/LOD 为本地算法；不复制第35页同UAV读写race |
| OSS `ObjectSpaceShading/Assets/Shaders/Resources/ShadelMemoryProcessing.compute`、`RenderTaskProcessing.compute`、`VirtualRenderTexture.cginc`、`ShadelAllocator.cginc`；host `ObjectSpaceShadingPipeline.cs`（具体相对目录沿用10-01条目） | chart/footprint 与需求 → FieldStore lookup/dedup/admit/evaluate/publish → 命中或本批 transient | 保留有界容量、有效内容/版本、单producer与完整miss覆盖；本地 canonical-cell anchor/误差有效域是近似重采样，替换历史 exact-input 物理选择，不声称 donor Htex/GI/RT 完整移植 |
| 现有 Filament BRDF/DFG 与 production atmosphere/environment 数学，沿用原 pins | 字段/几何/provider → Ddirect/Denv/Sdirect/Senv/coat/E → 稀疏 SignalStore/reconstruct | 原能量、太阳透射、clearcoat、spec env不缩减；分离条件不成立的BRDF部分保留worker残差/细率。signal存储与跨视角有效域为本地设计 |
| 本地 Cooker `BuildSourceSurfaceDomains`、GeometryCooker metadata publication | 源连通、seams、LOD lineage、纹理局部 bounds → 分离域/字段风险 → Work classifier/FieldStore | 替换完整顶点相等和any-risk→domain0约束；不能以同材质跨不连通表面。复杂误差传播需独立数值与生产消费验证，不归类为简单ABI胶水 |

资源分批、indirect参数发布、ref编解码与生命周期绑定是本地集成；域构建、footprint近似、字段误差传播、信号history和边界重建仍是复杂算法。实施前补齐实际采用源分支与本地产物映射，整链完成后统一运行数值/覆盖/生命周期/浏览器/画质/性能验收。没有完成这些步骤之前保持设计或未采用状态，不引用上游耗时预测 GTX1650Ti 收益。

初始调查日期：2026-09-25；Module A/B 追加核对：2026-09-27。当前采用边界对应 [ADR-0020](../adr/0020-clean-cut-renderer.md) 和 [单路径重建路线](../implementation/eengine-next-architecture-layer-plan-2026.md)。这是影响当前选型的来源账本，不是已移植清单；表中的模块是目标 owner，不表示迁移顺序。

本轮通过 GitHub 固定 revision 的目录、许可证原文和下列标明的实现文件进行核查；未构建这些上游工程，未跑其 benchmark，也未证明移植后的 WebGPU 性能。**固定 commit 是复现调查的版本，不是自动引入依赖或升级现有来源的指令。** 本地已有 port 继续以 [geometry](./geometry.md)、[visibility](./visibility.md)、[shading](./shading.md)、[platform](./platform.md) 的既有 revision 为准。

下表的“优先/候选/参考”只表示实施推荐；实际采用状态以各来源条目的本地映射和验证为准，不能从固定 revision 或编译通过推断已完成移植。

复杂算法与渲染效果实施前必须先搜完整 GitHub 源码及可核验论文/详细技术文章，优先跨语言忠实移植固定版本。每项 ledger 需写清源 entry point、完整阶段与关键条件、本地对应入口、WebGPU 必须差异、fallback、oracle/GPU 验证；找不到完整 donor 时记录检索范围与缺口，选择具名本地方案，不得以缩减算法冒充迁移完成。简单确定性工具、ABI 编解码、绑定、队列及资源生命周期接线不强制外部调研，但属本地集成，须与来源算法分别标识；不能将一个复杂效果拆分后按简单任务豁免。

## 2026-10-02：SurfaceWork V3 ABI 与 GeometryRecord 本地接线

### 2026-10-02 Showcase 着色诊断修复

- 重新核读已归档固定 Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` 的 `AtmosphereLightNode.ts::setupDirect`、`common.ts::getTransmittanceToSun`、`AtmosphereParameters.ts` 与 `WEBGPU.md`；许可保留于 `tools/atmosphere-port/upstream/atmosphere/LICENSE`（MIT、Bruneton BSD 及既有 notices）。直射阶段映射为 `atmosphere/runtime.ts::atmosphere_sun_irradiance` → `SurfaceLightingWorkPass::direct_surface` → diffuse/specular/coat packets。保留位置/行星半径、LUT UV、太阳有限角半径的地平线 smoothstep、solar irradiance 和 luminance conversion；复用现有 BRDF 与启用时的 VSM，未用白光替代大气透射。IBL 保持已有独立 producer；不将本次接线称作完整 AtmosphereLight 间接 irradiance 移植。
- 当前 packet 有效性与 TemporalFacts 的 motion/history mismatch 分离、已有 UV motion 接入 nearest history lookup、FrameGraph 历史纹理逐帧绑定、部分覆盖 uniform tile 选取覆盖内代表点，均为 V3 数据契约及生命周期修复。不是新 TAA/denoiser 移植；完整 plane/normal/view history 预算仍属于 V3 最终验收范围。
- Surface packet 的线性 Rec.709 在 reconstruct 写 HDR 时转换到现有 Rec.2020 working space；history 保持曝光无关的 packet 色域。此项复用 `working_color.ts`，与 Sky/aerial/Present 的既有合同一致。
- 本轮按用户明确要求执行浏览器截图与 GPU profiling。仅记录本次实际验证，不提升 R03/R10 或整个 V3 的正式 adoption、画质及性能 claims。

`GpuSurfaceWorkAbi.ts` 的固定前缀、分区布局、容量校验和 `SurfaceWorkRuntime`/`SurfaceGeometryPass` 的 FrameGraph 绑定属于本地 ABI、资源生命周期与 WebGPU 接线，不声称来自外部 donor。唯一几何数学继续复用本账本已固定的 `HomogeneousWinnerInterpolation` profile：`WinnerPrimitiveInterpolation` 负责 dictionary/coefficient/arena producer，`SurfaceGeometryPass` 只通过 arena consumer 读取并发布 GeometryRecord。当前已接通 publication miss evaluator、属性解码、GeometryRecord hit-mask geometry cache bypass、独立 geometry miss queue/indirect compaction、cluster/VSM/AO/authored+physical IBL、分信号 lighting packets、双缓冲 history 和真实 FrameGraph 边；这属于本地实现接线，不提升任何上游 adoption 或最终性能/画质 claim。完整 sampler/UV/filtered-footprint、材质 view/nonlocal identity、Product/形变、按 signal 的 selective revision invalidation、数值 oracle、整帧画质和性能 adoption 仍未完成。

## 2026-09-29：Virtual Geometry 正确性修复

- **固定来源**：Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b`，MIT；本地只读 checkout 与原账本的七个源文件 hash 对齐。参考 `DAGCull.slang::ProcessNodeBatch/ProcessMeshletBatch`、`CullCommon.slang::TestForLod`、`VBufferMesh.slang::GetClipPosition/BuildVertexOutput`。
- **Meshlet handoff 映射**：`hierarchy_lod.ts` 共享 view ABI/SSE 数学；hierarchy 选择 fine 的 `error > threshold` 与 `virtual_geometry_work.ts` 保留 coarse 的 `error <= threshold` 互补。只有真实 refine target resident 才切换；缺页发 demand 并保留 coarse meshlet，删除 spatial BVH ancestor replacement。`refineGroupId` 按 Product group base 重定位，不误用 asset group base。
- **有界执行适配**：64 lanes 分两轮处理至多 128 meshlets，逐 meshlet gate 后统一 compaction/reservation。修正原先仅写 0–63 却发布 128 个 work 的错误。保留 overflow/invalid 的 fail-closed indirect 发布规则。无本帧 GPU→CPU→GPU visible control、无额外 production submit。
- **HZB 边界**：本地 `hzb_footprint.ts` 遍历实际 mip 的完整有界 texel footprint，异常大范围 fail open；`hzb_reduce.ts` 在 RG16F 存储前向外舍入 min/max，含 subnormal 处理。原 ceil-mip 四角方案在 footprint 至多 2×2 时本可保守，不能把“四角”本身当作已证实根因。**Virtual Geometry 的 previous-HZB early rejection 暂停**，直到接通 Nyx two-pass disocclusion recovery；current-HZB recheck 保留，不宣称完整 two-pass 移植。
- **位置与 cooker**：恢复 Nyx 的 Float32 xyz，统一 Native/WASM producer、Visibility raster、Surface 和 VSM 位置消费者；VSM 不启用。VertexFormat byte 10 为 `positionEncoding=1`，旧 U16 Product/pack 必须 recook，无双解码路径。recipe identity 升至 `historical hierarchy v3.1 (retired identity)` / `static-pbr-page-local-f32-v4`。简化因 minimumLodReduction 提前停止时，将丢弃替代物对应的 terminal group parentError 恢复为 FLT_MAX，避免远处无替代物却被 SSE 剔除。
- **追加根因：Instance bounds 坐标空间**：`VirtualGeometrySceneSourceV1` 原先发布 fitted world-space sphere/AABB，`GpuScene` 原样入表，`r3_fused_root_cull` 又应用 object-to-world，造成包围体重复缩放/平移，而 hierarchy 与 raster 顶点只变换一次。改为发布 Product 的 object-space bounds，fit 仅写入实例矩阵；WebCook、Offline 与 runtime Scene 共同使用该 mapper。此项属于本地 ABI 接线修复，与 Nyx `CullCommon.slang`/`VBufferMesh.slang` 的局部 bounds/position 经 world matrix 一次变换对齐，不改变相机、SSE 或几何质量。
- **追加 LOD 回归修正**：工作区曾把 coarse handoff 从 `<= SSE` 改为 `> SSE`，与 hierarchy 的 fine gate 同向；已恢复互补关系。目录中的非法 refine ID 继续计 invalid 并 fail closed，不能当作普通缺页。Nyx 的 two-sided PSO 仍在 `VBufferMesh` 内按 material sidedness / mirrored transform 做 primitive culling，不能只凭 PSO 推断无背面剔除。
- **2026-09-29 接缝拦截方案已否决；2026-09-30 当前为 v3.3 实验**：v3.2 对含受保护接缝的组拒绝 sloppy，保留过多细级，不满足性能优先要求，已从实现移除。当前 `historical hierarchy v3.3 (retired identity)` 在固定 Nyx meshoptimizer 0.25 上实验保留 source triangle corners 属性、替换聚类位置并重新去重，不是 v1.3 移植。六个 Dungeon primitive 恢复多级减面且反向角点检查通过，但同近景桶体仍异常；不能宣称 UV/拓扑/切线或稳定 GPU 性能通过。此前 Native、两套 WASM、18 项 targeted tests、typecheck/build 通过只证明已测试范围。旧修复完成措辞作废，候选设计见 `docs/design/virtual-geometry-attribute-simplification-2026.md`。
- **本轮追加验证**：先用旧 mapper 复现 CPU 近距离误剔除，再在 RTX 2060 SUPER 上执行生产 `HierarchicalWorkGenerator` root + traversal kernels；20 个近远距离/旋转/俯视位置中，旧 world-space bounds 负对照误剔除 8 个，修正后 20 个全部保留，覆盖 FLT_MAX terminal error。40 组 handoff、16,384 个 RG16F 边界、1,296 个 footprint GPU 查询再次通过。EEngine typecheck/build/build:test 与 20 项局部 Node 测试通过。仅验证受控 GPU kernel 与 CPU 接线，Showcase 整帧视觉结果待用户手动确认。
- **实际验证**：RTX 2060 SUPER、D3D12 driver 32.0.15.9186，Dawn Node 0.6.1；production candidate owner 跑通 40 组 GPU readback（1/63/64/65/128 × leaf/missing/near/far/equal/mixed/overflow/invalid），16,384 个 RG16F 深度边界与 1,296 个 NPOT/clear-hole footprint 查询通过，8 个涉及的 production WGSL modules 编译通过。Native cooker ABI oracle 覆盖公共顶点逐 bit 相等与 terminal LOD；Native/WASM 同 GLB 对照通过。工具只安装于 `.tmp/gpu-check`，不加入 production 依赖。
- **构建与局部回归**：EEngine typecheck/build、examples build:examples、单线程及 pthread WASM 构建、Native cooker 构建通过；56 项 contract/oracle/scheduler 测试通过，另有 Native/WASM 同 GLB 对照与 validation overflow-source 检查通过。examples 构建仍有已有的 large.glb 缺失及大 chunk 警告。
- **未完成验证及成本**：前轮 Chrome 插件缺少 `scripts/browser-client.mjs`；本轮按用户要求不启动浏览器，Showcase 近距离/旋转截图与整帧视觉验收由用户手动完成。Dawn GPU oracle 不替代浏览器整链画面验证。位置从 6 B 增加到 12 B/vertex，最终 stride 按 4 B 对齐；关闭 previous-HZB 可能增加 work。本轮不作性能提升或完整 Nyx runtime parity 声明。

## 2026-10-01 S2：真实选中顶点与最终目录接线

此项复用现有固定 Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b` / MIT 的 `VBufferMesh.slang::GetClipPosition/BuildVertexOutput` 与当前普通 Geometry ABI 解码。绑定、变换提升、目录重排和生命周期属本地集成，不宣称完整 Nyx Mesh Shader/primitive culling、resident 属性或形变移植。winner 继续下面具名本地 `HomogeneousWinnerInterpolation` profile；未新增同名近似算法。

| 固定来源/既有输入与阶段 | 本地 producer → consumer | 保留的条件/边界 |
| --- | --- | --- |
| 普通 `GpuGeometryAbi` position decoder；meshlet vertex/index ranges | `frame_geometry_vertices.ts::frame_vertex_load_source/frame_vertex_position/frame_triangle_corner` → arena clips/packed triangles → `meshlet_bucket_visibility.ts` | 每选中 meshlet-local 顶点一次；普通压缩/offset decoder 原样复用；原始三角形顺序，Raster保留镜像corner交换 |
| Nyx Float32 Product页、group/meshlet/header/profile；generation-tagged地址 | 同名Product producer helpers → Product Raster、winner shader | 沿用原页/代际/format准入与Float32 xyz，不恢复已废弃U16路径；不宣称Nyx完整剔除/LOD接缝对齐 |
| 已选中实例 clip matrix | `FrameInstanceTransforms` → `FrameGeometryVertices` → ordinary/Product Raster | GPU actual written count → 2D indirect；128 lanes、一次workgroupBarrier，thread-0 helper可以return但所有entry lanes先到barrier；bounded CAS32次，顶点/三角形预算独立 |
| 当前已有保守 Product HZB判据与原work queue | `ViewGeometryExecution` selection/recovery、`view_geometry_selection.ts` cluster masks与current-HZB → 同一refs/slot geometry directory → filtered Raster/winner | 不打包原index进LOD/profile/flags；dispatch按GPU实际written count；indirect write/read不同scope；目录generation不匹配时写零，Raster同shader源解码保覆盖 |
| arena不可变metadata与owner生命周期 | `PackedVisibilityPass` → 唯一frame encoder/FrameGraph → Raster，GraphicsContext内存账本 | submit才commit，abort重试；全帧资源复用；新增/退休重叠计累计bytes；production draw不编译PSO，Scene发布先await异步vertex/HZB及有限Raster族 |

真实Native与安装的有界面Chrome154.0.8037.92各执行18组、9,670覆盖像素：ordinary/Product的源position在build后改写而Raster/winner输出不变，证明真实共享clip消费；保守HZB淘汰与最终slot重排、stale目录、独立容量miss、空帧、镜像/非均匀/剪切、motion/camera、65,537项二维网格通过。clip最大误差5.96046448e-8、Gaussian权重1.58964244e-7、footprint2.17837548e-7；诊断API errors/device loss零、各case释放后owner accounting零。Chrome另13族真实PSO编译通过，包括MASK与16-storage Product/scalar-AO旧consumer。Native仍输出其他adapter/cache blob诊断。

**边界**：CPU合同覆盖生产PackedVisibility编排和rollback，独立GPU宿主消费真实owners/shaders，但尚未运行Showcase整帧或新Surface生产winner；预算miss时Raster仍覆盖，而winner缺几何返回invalid，下一模块必须补足同帧几何供给。共享的是meshlet-local clip/triangles，尚非resident属性/形变/跨meshlet唯一vertex或稳定source/LOD地址。旧FrameInstance+Surface Native宿主加新绑定后两次异常退出；fresh pending记录定位到`frame/shear-raster`。单独shear及关闭并行Chrome后的串行10帧/3,533像素均通过，snapshot逐byte一致，normal误差7.17062618e-8，API errors/device loss零；失败发生时存在其他GPU编译工作，但未建立因果，不把串行成功冒称已修复Native/driver根因。保留失败日志，最终GPU采集串行。S2保持未完成，未提升上游采用或性能/画质状态。

## 2026-10-01 S2：HomogeneousWinnerInterpolation 来源 profile

固定完整实现：[The Forge VisibilityBufferShadingUtilities.h.fsl](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)，revision `cd5046893faba2dc7869243873bf01f02a6f0df9`，Apache-2.0；本轮核读全部文件及根 LICENSE。参考 [DAIS](https://cg.ivd.kit.edu/publications/2015/dais/DAIS.pdf) §3–6、Appendix A 和 [Visibility Buffer](https://jcgt.org/published/0002/02/04/paper.pdf) §2–4：前者将属性分子与齐次分母的线性系数按 triangle 保存，后者确认逐像素重新变换/插值的代价与微三角形的收益限制。未运行 donor 工程或其 benchmark。

选定具名本地 `HomogeneousWinnerInterpolation`，**不是完整 DAIS/The Forge 移植**。检索过固定 Forge utilities、关联 VisibilityBuffer2 和现有 Nyx/Wicked 来源；未取得完整覆盖本地 GPU winner 去重、共享帧几何、WebGPU 有界容量和 W=0 近裁剪的 donor。DAIS 的 geometry shader、第二次几何光栅和 fragment 自旋均不移植；不引入它的 uber-shader、MSAA linked list 或全算法完成声明。

| 来源阶段/入口与输入输出 | 本地阶段与保留条件 | 本地变化/失败行为 |
| --- | --- | --- |
| Forge `CalcFullBary` / DAIS Appendix A：三个 clip 顶点、pixel、viewport → 透视权重、梯度 | 紧凑三行齐次余子式系数，消费时归一化分子；不逐顶点除 W | 使用共同尺度的 `(clip.x,clip.y,clip.w)`，允许 W=0/负 W 的原始顶点；这是本地数学扩展。零投影面积、非有限系数明确无效 |
| Forge 最后的 projected derivative 修正 | 当前位置和 +1 pixel 的透视权重差，分别判断两个 footprint 轴 | 当前值与邻居 footprint 有效性分开；邻居落到投影奇点不丢弃合法当前像素，不把无效 footprint 当零梯度有效 |
| Forge `InterpolateWithDeriv` / `Interpolate2DWithDeriv` | 后续活跃属性消费者用当前 representation 共享属性做权重点积，UV 梯度同样点积；本轮只完成供其使用的权重/梯度 | 属性消费者尚未实现；法线/切线变换在最终插值后归一化，不能先归一化各顶点；本模块不宣称已完成 residency 属性与 LOD 地址 |
| DAIS §3.1 winner triangle memoization / §4 derivatives compute | Visibility 后 GPU 唯一 key 需求 → 有界 dictionary/work → 单次 primitive coefficients → GPU consumer | 有限 probe、有限弱 CAS 重试；不跨 workgroup 自旋。request/build/consume 的发布由 dispatch 边界保证；容量/冲突失败在同一新几何输入上直接计算，不访问旧 Setup |
| DAIS §6 的 triangle/attribute 成本 | 48 B/获胜 primitive、8 B/dictionary slot、4 B/compact work，加控制数据；观察唯一需求/overflow | bytes 和全部生成成本纳入预算；微三角形可能走同一消费函数的直接模式。不预先声称净收益 |

本地对应为 `GpuWinnerInterpolationAbi`、`winner_interpolation::winner_build_coefficients/winner_interpolate`、`winner_primitive_work::winner_reset/winner_request/winner_finalize/winner_build`、`WinnerPrimitiveInterpolation` 和 `winnerPrimitiveConsumerWgsl::winner_interpolate_key`。独立 double Gaussian solve、真实 hardware raster basis（近/侧裁剪、负/零 W、非均匀变换）、shifted solve 梯度、collision/full/overflow/zero-work 与连续帧组件对照已通过26个case/frame和19,874覆盖像素；owner preflight/复用/回滚/失效 tests通过。控制/间接发布使用单一caller encoder；独立indirect buffer避免同pass writable-storage/indirect usage冲突，末端bind envelope为8个storage buffers。GPU clip transform producer当前是独立fixture，未接真实geometry residency/Scene；尚无新Surface主链消费，采用状态保持 `not adopted`，不升级性能/画质声明。原生Dawn诊断与fixture误差预算见 Git 中原 `validation/labs/surface-geometry/README.md`；该旧宿主只引用已退休的实现，本轮随旧路径删除，原验证结论不提升为当前生产证据。

### S2 共享实例变换：本地集成

`FrameInstanceTransforms` 将现有 Scene affine ABI 的 object-to-world、camera projection 和逆转置余子式从各消费者移至一个 GPU producer。此项为本地绑定/生命周期与确定性线性代数集成，不声明新增完整上游效果或已完成 S2。

| 输入/阶段 | 本地产物/消费 | 不变量与边界 |
| --- | --- | --- |
| 当前 MeshletWork → dense marker atomicExchange → compact instance slots | `frame_instance_select/finalize`，GPU indirect build | 每实例一次；distinct slots 不超过 Scene buffer capacity，零 generation/越界不发布；没有 CPU visible control |
| Scene snapshot + current camera → clip matrix / normal cofactors | `frame_instance_build`，288 B frame record | 完整保留 176 B Scene identity/motion；法线最终插值后 normalize，determinant 保留镜像符号 |
| 同一 frame record → ordinary/Product raster 与 Surface | `PackedVisibilityPass` → `MeshletBucketRaster` / `VisibilityFrame` → `FrameProgramLowering` | 替换消费者原 instance binding，不新增第17个 Surface storage；Temporal/culling/HZB仍用权威Scene；late recheck复用原需求的子集 |
| prepare/abort/retire/device epoch | GraphicsContext device owner、VisibilityWorkSet allocation | 场景发布等待异步 PSO；统一 caller encoder，无独立submit；物理字节全计入，旧GPU完成后退休 |

这不替代 resident attribute decode、共享顶点形变、winner coefficients 的真实生产接通和稳定 LOD 地址；这些仍须继续实施。

### S2 单 binding 帧几何 arena：本地资源集成

此模块是现有 `HomogeneousWinnerInterpolation` profile 的资源布局与生命周期集成，数学、GPU demand/dedup、coefficients、容量 miss 的算法不变；没有新增 donor 移植完成声明。`GpuFrameGeometryArenaAbi` / `FrameGeometryArena` 保留原始 metadata prefix 的 word offsets，之后按实际 negotiated alignment 分配目录、clip、packed triangles、dictionary、coefficients、work/control。顶点和三角形预算明确独立给定，不用 `workCapacity × 128` 隐式制造容量；按 whole-buffer storage limit 与累计256 MiB owner budget预查，alignment gaps全计物理bytes。不开late HZB不分配第二目录；开启时为最终队列独立预留namespace，这只是布局，**尚未实现production HZB目录重排**。

| 输入/阶段 | 本地 consumer/owner | 不变量与边界 |
| --- | --- | --- |
| 不可变asset metadata → arena prefix | `FrameGeometryArena.encodeMetadataPublication` | caller encoder一次copy；成功submit才commit，abort后重新copy；无独立submit，稳定帧零copy |
| 同一arena的几何与winner typed ranges | `WinnerPrimitiveInterpolation.prepare/encode` | 所有range明确offset/size，写域互斥；borrowed storage只由arena owner计物理bytes/销毁；winner单独保留64 B settings/indirect，不能把这64 B冒称总成本 |
| dictionary/coefficients或miss → pixel权重/有限一像素差分 | `winnerPrimitiveArenaConsumerWgsl::winner_arena_interpolate_key` | 在后续usage scope通过一份既有raw metadata binding消费；miss仍用同一shared clips，未恢复旧Setup；不增加第17个Surface storage输入 |
| owner切换/retirement/loss | arena与winner allocation | 工作预算和物理owner累计预算分开；rollback和late retirement不会双销毁或复活借用资源 |

规范核对为 [WebGPU §3.4.3 Resource Usages](https://gpuweb.github.io/gpuweb/#resource-usages)、[§8.2.1 Bind Group Creation](https://gpuweb.github.io/gpuweb/#bind-group-creation) 和 [§14.1 Bind Groups](https://gpuweb.github.io/gpuweb/#bind-groups)，2026-10-01 living spec。**不相交range只解决binding aliasing，不能规避whole-buffer usage scope规则。** 实测混用同一buffer的Storage(read-only)/Storage(read-write)即使range不相交也会拒绝整个encoder；修正为producer所有arena typed bindings统一storage/read_write且保持range不相交，输入在算法上仍不修改，不添加输入写入/原子；后续raw consumer独立scope统一read-only。与storage的多重usage exception一致。不得改回whole-arena read + dictionary write同dispatch的重叠绑定。

GTX1650Ti/Dawn-D3D12 actual owner→hardware raster→typed及single-binding consumer：26个case/frame、19,874覆盖像素通过，含容量/冲突direct miss，两个消费者逐值在2e-6诊断容差内，metadata prefix逐u32未变。本地有界面Chrome154.0.8037.92硬件adapter：6帧、2,717覆盖像素，透视/近裁剪/W=0/负W、两个新建extent与abort后publication通过；API errors/device loss零，owner release后accounting零。以上均为组件diagnostic；Chrome几何输入为fixture，native变换producer也仍为fixture。**尚未接真实resident属性/共享顶点producer、HZB目录remap与新Surface主链，S2/R02/R03/R08仍未完成，无整帧性能/画质采用声明。** 原生Dawn其他adapter/cache blob诊断仍在。

## 2026-09-30 Surface 历史设计：Signal-Rate Surface（已被 V3 取代）

该段历史方案现已由[用户指定第三版最终设计](../design/eengine-extreme-performance-rebuild-2026-10.md)和[SurfaceWork V3 执行计划](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md)取代。这里保留 2026-09-30 的来源核对记录；**历史设计不等于采用完成**，R02/R03/R20/R23 的上游采用状态与正式画质/性能 claims 不因本地接线自动改变。

### 来源检索范围与核对记录

先查固定 GitHub 版本的完整实现文件，再对照论文/第一方详细说明。前期已查 The Forge、Wicked Engine、Intel DeferredCoarsePixelShading、WeakKnight DACS、WeakKnight OSS，以及 DACS/FastAtlas 作者资料；后续核对 NVIDIA Decoupled Sampling、JCGT Visibility Buffer、Lighthugger README 与 DOOM GPC 2025 原始幻灯片。没有发现一个完整 donor 可以直接提供本地完整 profile；Ilum 未固定并审计具体版本，不列入可移植来源。

本轮重新取得 The Forge utilities、Wicked 两个 shaders、Intel `ComputeShaderTile.hlsl` 的固定 revision 源文件和许可证信息，核对实际 primitive/material 判据与消费；The Forge/Wicked/OSS 仓库许可及 Intel 源文件头分别明确 Apache-2.0/MIT/Apache-2.0/Apache-2.0。Intel 根路径 `LICENSE` 返回 404，许可依据采用固定 shader 自带完整 Apache-2.0 声明，后续若移植其其他文件要继续核对各文件许可，不假定已查遍全仓。

源码留存 `.tmp/surface-shading-oss-study/pinned-sources/` 仅作本地调查方便；正式依据是下表固定 SHA/URL 与源符号，不依赖 `.tmp` 进入版本控制。本轮没有运行外部工程或 GPU benchmark。

### 选定来源到本地阶段的映射

| 固定来源 / 许可 / 源入口 | 源输入 → 阶段 → 输出与关键分支 | 对应最终本地阶段 | 移植边界 / 验证需求 |
| --- | --- | --- | --- |
| [The Forge utilities](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)，`cd5046893faba2dc7869243873bf01f02a6f0df9`，Apache-2.0；`CalcFullBary/Interpolate2DWithDeriv` | clip 三顶点 + NDC/pixel scale → reciprocal W、透视权重、一像素投影差分 → 插值 UV 与梯度 | `surface_material_kernel` 拆分后的 Geometry/Material sample worker；必要 setup 共享 | 继续原 R02 数学来源，不宣称新完整 port；本地退化/近裁剪/非法 generation 分支保留；CPU/WGSL 对照 perspective、UV transform、coarse footprint |
| [Wicked resolve](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/visibility_resolveCS.hlsl)、[shade](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/visibility_shadeCS.hlsl)，`df44c3db4c4927492bc9c791eac715d98d7ed091`，MIT；两文件 `main` | primitive tile 的 uniform/divergent 分支 → shaderType mask、tile bin/indirect → masked per-pixel Surface load/TiledLighting/output；背景/失败 load 退出 | Work Builder 的 profile/tile masks、bounded indirect、full-rate worker 的写域参考 | 原消费者仍每像素求值，不作为 sparse shading donor；bindless/Wave/quad 改为已协商 WebGPU 路线；新 rate 与溢出合同本地设计。此 pin 与 R23 原 pin 分立 |
| [Intel CPS](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl)，`63ad5c1adafbfcc2869a200f50a5ea11f28b4887`，源文件 Apache-2.0；`ComputeSurfaceDataFromGBufferAllSamplesCPS/RequiresPerPixelShading/ComputeShaderTileCS` | 已有四份 GBuffer surface → position derivative/depth/normal 判断、tile light list → coarse splat 或 full；`DEFER_PER_PIXEL` 控制补做，零灯也完整写回 | Lighting signal 的 coarse/full、光源集合与覆盖 oracle 参考 | 不照搬原角度/深度常量；不把 GBuffer 读取算成免费，也不称它是 pre-material classifier；R20 不提升 |
| [DOOM GPC 2025 PDF](https://static.graphicsprogrammingconference.com/public/2025/talks/variable-rate-compute-shaders-in-doom-the-dark-ages/Fuller-Hammer-variable-rate-compute-shaders-in-doom-the-dark-ages.pdf)，71 页；SHA256 `e5fe7cf223006bf95089eb2890c878a47aecccd612eb9e5398c1fe43273d0fad`；无完整可复制源码许可 | 11–15 页 SRI+coverage → primaries/duplicates；23–25 页 tiled remap/compact commands；27–38 页位置/去块/噪声；42/51–58 页低分辨率/内部边界；62 页 normal consumer | rate/代表位置、sample packets、重建、continuity 与按 signal 精度的技术参考 | surfaceID 为 future potential；不复制第35页同UAV原地 race；不能把其融合 shader 未完成尝试当已验证最优；未运行原 shader，不宣称 port |
| [Decoupled Sampling](https://research.nvidia.com/publication/decoupled-sampling-graphics-pipelines)，Ragan-Kelley 等，2011，作者论文页 | visibility 到 shading 的 many-to-one 映射、memoization、可变/自适应率 | `SurfaceSamplePlan` 的采样/覆盖解耦概念 | 论文架构/仿真结果，不是可直接集成的现代 WebGPU 源码；本地阈值/variation 不是论文已给的完整 profile |
| [Visibility Buffer](https://jcgt.org/published/0002/02/04/paper.pdf)，Burns/Hunt，JCGT 2013 | 紧凑 triangle/instance 标识 → 延后恢复 barycentric/vertex data → shading | 保留当前 Visibility 底座与按需字段原则 | 原论文不自动提供自适应压缩；本轮核对 abstract/开头方法边界，不宣称通读/重跑全文 |
| [OSS 工程](https://github.com/WeakKnight/real-time-seamless-object-space-shading/tree/473a59bbcdd30e3366cc567d66a5a97353620d48)，`473a59bbcdd30e3366cc567d66a5a97353620d48`，Apache-2.0；`ObjectSpaceShadingPipeline.cs/RenderTaskProcessing.compute` | virtualized halfedge/chart 与 shadel demand → allocation/tasks/indirect → surface storage | 主线之后的 selected object-/texture-space cache 候选 | 仅部分 host/task 文件、README/许可已审；完整 filtering/eviction/history/GI/LOD 与 Unity/RT 适配未审，不加入首版采用范围 |

### 具名本地算法：不是简单接线，也不是完整上游 port

阶段二实施映射（2026-09-30）：重新核对上述固定 Wicked main 的 uniform/divergent tile bins 与 masked shader consumer、Intel CPS 的 RequiresPerPixelShading/DEFER_PER_PIXEL/零灯完整覆盖，以及 VRCS 23–38 页 compact/remap/coverage/race 边界。未找到包含本地 pre-material variation、WebGPU 多池整 tile commit 和 immutable Resolve 的完整 donor；采用具名本地 **Committed Tile Samples** 与 **Owner-Sample Resolve**，不是将 R20/R23 升级为完整 port。

| 来源阶段/关键不变量 | 阶段二本地产物/消费者 | 保留或明确调整的边界 |
| --- | --- | --- |
| Wicked uniform/divergent tile 与固定 bins/indirect | SurfaceSampleAbi、surface_sample_work 的 build/finalize；SurfaceMaterialPass FrameGraph coordinator | 四个 resident-set profiles；纯同率 tile 用 descriptor，mixed 才 compact；不使用 bindless/wave/quad 或每材质全屏常态扫描 |
| Intel CPS coarse/full 判定、当前光源集合和 DEFER_PER_PIXEL 覆盖 | surface_probe 当前 position/view/roughness；Builder 当前 active light list/VSM/environment/AO 风险；固定 tile fallback | 初始同率只放行具名方向光无阴影 profile；punctual/VSM/物理天空未知项全率，不复制代表 pixel 的 cluster list；不照搬 GBuffer 或原阈值 |
| Forge CalcFullBary/Interpolate2DWithDeriv；既有 Filament Standard/Coated/lighting | surface_geometry、surface_material_evaluation、surface_lighting；surface_sample_worker full/implicit/compact | 按代表 winner 的解析一像素导数调用原数学，未增加 mip bias、廉价 BRDF 或 motion demand；Coated 完整保留但全率 |
| VRCS compact remap 与覆盖，避免同 UAV 原地读取竞态 | 24-byte sample records/64-bit masks、160-byte 固定 tile state、128-byte rgba32uint sample results；surface_sample_resolve.resolve | owner 加最多三邻居的受限双线性重建；身份/domain/layout/footprint/depth/normal 拒绝后归一化；HDR 只写不读，full/coarse/fallback 互斥。独立 closure split 是本地集成，不冒称完整 VRCS port |
| 无完整 donor 的 multi-pool commit | record/result 同 tile 预约 → 最终状态 → 独立 finalize → worker/Resolve | partial reservation 只浪费槽、不部分提交；错误 tile 从固定状态定位，不使用可溢出 repair queue；无跨组自旋/本帧 readback/独立 submit |

CPU coverage/reservation/二维 indirect/lighting-risk oracle、原透视梯度 oracle 与生产 FrameGraph 的 Dawn D3D12 material+lighting→results→Resolve→HDR 已执行。默认预算严格，受控真实纹理 PBR/非零方向光减少重样本；结果不提升正式采用/画质/性能 claims。诊断驱动关闭 shader 优化以缩短编译，不据此测量性能。

阶段三实施映射（2026-09-30）：阶段二的 owner-sample 生产链保留唯一写域，新增本地 **Signal-Rate Cell Layout**。一个 cell record 的四个 2-bit 字段分别表示 lighting/material/emissive/normal 的方向率；CPU `SurfaceSignalPlan.ts` 与 WGSL `SURFACE_SIGNAL_WGSL` 共享 pack/unpack/effective-rate 事实源。Probe 将已通过 continuity、generation、residency、UV footprint 和 variation 检查的候选发布为 packed rates；normal-map、ORM、Coated/未知 closure 的相关字段回退 full。Builder 在 lighting/VSM/AO 风险时只清除 lighting 字段，实际 coverage 取各信号交集，tail 仍由固定 cell 状态定位。worker 读取相同 packed record 并记录 material/lighting coarse counters，Resolve 读取 immutable sample results 并验证 VisibilityKey、depth 资源和 result capacity，不读取正在写入的 HDR。`surfaceResolveReference` 覆盖同 sharing domain、深度/法线容差与 owner fallback 的 CPU 规则。

该阶段采用的分信号布局、边界重建和 tail 处理是 EEngine 本地算法；没有把 Wicked/Intel/DOOM 的局部阶段冒称完整移植，也没有引入全屏 GBuffer、同 UAV 原地滤波、额外 submit 或本帧 readback。CPU signal/Resolve oracle、typecheck、build、build:test 与 Surface 定向检查通过；Dawn D3D12 生产 oracle 尝试时宿主返回 `DXGI_ERROR_DRIVER_INTERNAL_ERROR`，未取得有效 GPU 结果。browser 的完整 signal 组合、画质矩阵和 P50/P95 尚未运行，故不提升正式性能或画质状态。阶段四需继续清理旧合同/owner 并集中做模块收口验证。

阶段一实施映射（2026-09-30）：Continuity Publication 采用本地 **Source-Corner Edge Domains**，源完整属性角点焊接、双向流形边连通、各 LOD 实际角点回查、歧义/更新角点/退化/UV 翻转拒绝，发布到 page 内 primitive metadata；Native 与 WASM 共用 GeometryCooker.cpp。SurfaceProbe 采用本地 **Bounded Four-Corner Probe**：8×8 workgroup 的 64 invocations 各恢复一个 winner，使用 9216-byte workgroup facts 与无条件 barrier，16 个对齐 cell 各读取四角的透视 UV/法线/顶点色，读取同 publication 的各 role 采样签名、全 mip 保守 decoded 区间与实际 residency revision，输出候选方向率及拒绝计数。阶段一候选不是重着色 rate，PBR 保持全率消费，阶段二才切换 sample workers。默认具名预算全零；非恒定纹理 PBR 的 GPU oracle 使用显式受控预算，不将这些测试值冒充收敛后的画质阈值。压缩纹理/不可读来源 variation unknown、normal-map 尚无切线变化证明、Coated/mask/非法身份/版本不符均 full-rate。检索范围是本节冻结的 Forge/Wicked/Intel 完整源码、Decoupled Sampling 论文及 VRCS 原始技术资料；未发现可直接移植的 source-corner metadata 或 pre-material texture variation 全链 donor，以上明确为本地算法，不提升上游采用状态。

以下需按复杂算法实施，而不能通过拆成 helper 规避来源/数学/消费核查：

- **Continuity Publication**：源属性接缝与输出 LOD 属性 → 可共享 domain/risk；跨 primitive/UV/tangent/非均匀缩放/代际规则 → Work Builder/probe。
- **Material Variation / SurfaceProbe**：实际采样路由与驻留 footprint → 必要几何 probe + 有限 variation 查询 → signal rate；未知/越界/不支持过滤模式全率。无现成全链 donor，明确本地设计；CPU/WGSL oracle 检查保守区间与误差预算。
- **Tile Sample Scheduling**：visibility/rate/profile → 隐式 tile 或 compact packets → 多池 tile 级提交/finalize → worker/Resolve；partial reservation 不部分提交，fallback 不依赖第二个可溢出 queue。
- **Signal Resolve**：不可变 sample results + 当前身份/深度/footprint → 有界重建/高频组合 → HDR；无邻居时用 owner sample、互斥写域、颜色/pre-exposure 一次转换、全率不二次滤波。

motion 权威重接、Frame Program resource edges、ABI 编解码和生命周期接线属于本地集成；它们支持上述算法，不因此将整体算法归为“简单工具”。

### 不选为当前 donor 的来源

DACS 独立工程 `da514fe9f6b1a2c5a732b0b9f2e20c25227960e3` 的 license 未明确，不复制；其 wave32/多轮简化光照不作为完整 PBR。DACS 作者 2020 后续说明关于驱动改变导致旧软件实现失去净收益，是评价调度合计成本的提醒，不是反对所有分频着色。FastAtlas 未审完整 supplement/consumer/许可，仍研究参考。Lighthugger README 描述全屏 compute lighting resolve，只能作为 Visibility 组织参考，未审计固定 shader/完整 license，不列入可复制 donor。

### 规范与当前能力依据

核对日期 2026-09-30：[WGSL 2026-09-21 CRD](https://www.w3.org/TR/2026/CRD-WGSL-20260921/)，重点 §14.5 memory model、§17.11 synchronization、§17.12 subgroups 以及纹理采样；[WebGPU living specification](https://gpuweb.github.io/gpuweb/) 用于 device limits/features 与 indirect/resource usage 实现时核对。规范条目不是浏览器支持矩阵，core 路线不依赖固定 subgroup 宽度或 native bindless；optional feature 在资源创建前协商。

正式采用仍要求所选 profile 的源/本地阶段映射、必要 CPU/WGSL oracle 和新生产 GPU 真实消费证据；开发按完整模块运行 typecheck/build/targeted checks，正式平台/画质/性能矩阵遵循根开发节奏，不引入逐批晋级门槛。

## 2026-09-30 Surface 极致性能调查补充（历史调查，未实施）

设计分析见历史记录（原文件已移出活动树），本地代码基线 `f4c2127a`。当前方向已切换至[第三版最终设计](../design/eengine-extreme-performance-rebuild-2026-10.md)，这次只修改设计/来源记录，不提升 R02/R03/R20/R23 的采用状态，不切换 currentSlice。旧账本关于 ShadingWork/classify/scatter 的阶段历史不作为当前事实。

**检索与核对顺序**：先检查完整 GitHub 源文件/目录/许可证，再核对 DACS/对象空间着色/FastAtlas 作者资料及 Microsoft 的 DOOM VRCS 第一方说明。The Forge 的 pin 与 R02 相同；Wicked 此次新调查 pin 与 R23 原 pin 分立。未运行任何上游工程。

| 固定来源 / 许可 / 入口 | 源输入 → 阶段 → 输出 | 对应本地候选与必须保留的条件 | 采用边界 |
| --- | --- | --- | --- |
| The Forge `cd5046893faba2dc7869243873bf01f02a6f0df9` / Apache-2.0 / `VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl::CalcFullBary, Interpolate2DWithDeriv` | clip vertices + pixel → 透视权重/一像素投影差分 → UV/梯度 | `surface_material_kernel` 的几何 context/setup 复用仍保留 perspective、近裁剪/退化、UV transform 和 LOD 语义；只共享不变输入 | R02 原边界不变；setup 复用为本地设计，不是新的 Forge 整套 port |
| Wicked Engine `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT (`LICENSE.txt`) / `WickedEngine/shaders/visibility_resolveCS.hlsl, visibility_shadeCS.hlsl` | primitive tile → uniform/divergent 读取、bin mask、原子 append/indirect → 每 tile/pixel Surface 与 light | 候选 tile/profile/family work 对照；保持 shader type/mask 一致与唯一写域；源 bindless/Wave/quad 不直接带入 WebGPU | 本次读两个完整 shader，未审整套 native host；reference only，不覆盖 R23 原 pin |
| Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887` / Apache-2.0 / `ComputeShaderTile.hlsl` | 四份 GBuffer surface → depth/normal 判据与 tile light list → 首 sample lighting、其余 full 或 splat；可选 DEFER_PER_PIXEL 队列补算 | 对应 signal-rate lighting 的完整闭环参考；需保留 threshold 单位、所有 full/coarse/无光分支与完整覆盖；本地 high-frequency albedo/AO、motion 和 VG identity 约束另行定义 | R20 仍未采用；不能把其 GBuffer 后判据叫作 pre-material 降频 |
| WeakKnight DACS `da514fe9f6b1a2c5a732b0b9f2e20c25227960e3` / 固定树未发现明确 license / `AdaptiveLightingPass.slang::pass0–pass4, shouldShade, DistributeWork`；`EntryPoint.py`；`Shading.slang` | GBuffer → 稀疏 seed → 四轮邻域方差/插值或重算 → full image；wave 内连续任务重分配 | 供研究执行利用率。此实现与原 DACS 论文的执行组织有差异，不混称作者源码；固定 wave32、RGB 方差 5e-4（以源函数为准）、gamma sqrt 和简化照明均不是本地标准 | 未明确授权前不复制；不选为完整 PBR donor；本轮未做 GPU/边界 oracle |
| WeakKnight OSS `473a59bbcdd30e3366cc567d66a5a97353620d48` / Apache-2.0 (`License`) / `ObjectSpaceShading/Assets/Scripts/ObjectSpaceShadingPipeline.cs`；`Assets/Shaders/Resources/RenderTaskProcessing.compute::RenderTaskPrepare, RenderTaskIndirectDispatch`（均相对工程目录） | 对象 chart/remap/occupancy → shadel 需求/分配 → task/indirect → shading storage/屏幕消费的工程组织 | 长期 view-independent cache 候选；必须继续核读 IDMap、ShadelMemoryProcessing、GI、seam filtering、eviction/history。保持 atlas 映射、失效与完整消费；VG LOD chart 转换是本地未决问题 | 作者工程可获取；本次仅核对部分主链文件与 README/许可，不宣称完整可移植 profile；Unity/RT 依赖不得直搬 |

相关固定链接：

- [The Forge](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)；[Wicked](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders)。
- [Intel CPS](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl)；[DACS 独立工程](https://github.com/WeakKnight/DeferredAdaptiveComputeShading/tree/da514fe9f6b1a2c5a732b0b9f2e20c25227960e3)；[OSS 作者工程](https://github.com/WeakKnight/real-time-seamless-object-space-shading/tree/473a59bbcdd30e3366cc567d66a5a97353620d48)。
- [DACS 作者方法说明](https://graphics.geometrian.com/research/dacs.html)，HPG 2018；[Microsoft DOOM VRCS 第一方文章](https://developer.microsoft.com/en-us/games/articles/2026/04/variable-rate-compute-shaders-doom-the-dark-ages/)，2026-04-09；[FastAtlas 作者页](https://www.cs.ubc.ca/labs/imager/tr/2025/fastatlas/)，EG 2025。后三者不提供本次已审计的完整 EEngine donor；VRCS 只确认减少 unique compute pixels/整 wave 提前结束的生产方向，不照搬报道收益。

**具名本地方案与缺口**：建议 *EEngine Signal-Rate Surface*，包括 full-rate coverage/motion/identity、保持语义的 VG context/UV/采样复用、bounded tile/profile/family/rate work、分信号 coarse/full 消费和重建。没有核实一个完整 donor 同时覆盖 EEngine 的前置 VisibilityKey 判据、VG Product、有限纹理 profile、PBR/coat/IBL、运动、GPU overflow 和 WebGPU 绑定。不要把这个组合登记为完整 CPS、DACS、VRCS 或 OSS 移植。

**2026-09-30 激进重构排序追加核对**：用户要求主瓶颈优先后，将材质/光照分频及跨 primitive 表面连续性（本地 F+）提为首要目标；不再先做 A/B 小优化。补读 GPC 2025 原始演讲 [Variable-Rate Compute Shaders in DOOM: The Dark Ages](https://static.graphicsprogrammingconference.com/public/2025/talks/variable-rate-compute-shaders-in-doom-the-dark-ages/Fuller-Hammer-variable-rate-compute-shaders-in-doom-the-dark-ages.pdf)，71 页，SHA256 `e5fe7cf223006bf95089eb2890c878a47aecccd612eb9e5398c1fe43273d0fad`。仅技术参考，未找到可据此直接复制的完整许可源码；本轮读取提取文本和阶段说明，不声称运行或完整移植。前述“未核读演讲”的调查范围更新为以下具体范围：

| 演讲阶段/页码 | 本地 F+ 对应 | 分支、不变量和缺口 |
| --- | --- | --- |
| SRI 与 primary/duplicate，11–15 页 | 当前帧风险分析 → 少量采样率/代表位置映射 | 1×1/2×1/1×2/2×2；屏幕覆盖保持精确，历史 luma 不能证明当前新细节安全；新分类规则属本地设计 |
| tiled remap、pixel commands，23–25 页 | 材质代表样本压紧；照明保留 tile/cluster 局部性 | 不能在 wave 内散落少量活跃 lane 后仍跑完整重 shader；无需强制所有阶段同一全局队列。源融合尝试出现 VGPR/长程序困难，本地不预承诺融合必胜 |
| 代表位置/去块/噪声，27–38 页 | identity/depth/信号边界约束的重建 | 必须处理半像素偏移与低率噪声。第 35 页源描述存在同 UAV 原地读写 race，本地明确不复制，采用无竞争读写；这项算法改变不是忠实 port |
| 三角形边缘与低分辨率，42、51–52 页 | 记录边界拒绝率，评估真实可降频覆盖 | foliage、小三角形、低内部分辨率可能降低收益；不引用其原平台耗时作为本地预测 |
| surfaceID 提议，55–58 页 | Product/Cooker 连续性元数据，区分 winner identity 与 shading sharing identity | 属演讲未来方向而非已出货功能；UV/材料/normal/tangent/LOD 等边界由本地定义。同材质或单一 ID 不足以决定整个 PBR 可共享 |
| normal 与反射消费者，62 页 | 材质/光照可采用不同采样率，按需求全率输出关键字段 | full-rate normal 有实际重建/纹理成本，必须计入总时间；不得用隐含全率 PBR 掩盖主线未省工作 |

以上仍为候选设计，不改采用状态、currentSlice 或生产源码。设计文件已明确旧“先 A/B”排序被 F+ 主线替代。

**性能证据反例**：[DACS 作者 HPG 2020 后续说明](https://graphics.geometrian.com/research/dacs_in_hw.html) 记载 GPU driver 改变曾使原样 2018 软件实现失去净性能收益。这里只把它作为不可照搬原调度/收益的证据，不推出所有现代软件自适应 shading 无效。

**WebGPU 不变量**：GPU 生成实际 work 与 indirect，固定少量合法 dispatch，禁止同帧 readback 控制；不依赖未协商 subgroup size、bindless 或跨组自旋；所有 workgroupBarrier 保持 uniform control flow。容量创建前协商；失败 lane 取消不完整 work 并由同帧 full-rate 分支完整覆盖，粗率/全率和不同 profile 写域互斥。

**验证与采用**：此次只做来源/源码分析。后续选定完整 profile 后保留源关键分支、补独立 WGSL/CPU oracle 与真实主链 GPU producer→consumer，之后才提升 adoption。coarse coverage/画质/时域稳定与分类+队列+求值+重建总成本必须同时评价。没有运行 typecheck/build、browser 或 benchmark；依据仓库节奏不为纯设计修改启动这些检查。

## Surface 缓存与稀疏照明重构：2026-10-01 执行来源

用户已选择[第三版最终设计](../design/eengine-extreme-performance-rebuild-2026-10.md)，执行边界及完整要求见[SurfaceWork V3 计划](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md)。本节不把旧 Surface oracle 或已审读局部来源升级为新算法完成。

### 材质图编译与烘焙

- Owner：materials-textures；shader lowering由shading消费。
- Upstream：[MaterialX](https://github.com/AcademySoftwareFoundation/MaterialX/tree/7d0baeeb0b88b24394cbb4cb73aa0794d641af0a)，revision `7d0baeeb0b88b24394cbb4cb73aa0794d641af0a`，根`LICENSE`为Apache-2.0。
- 核读入口：`source/MaterialXGenShader/ShaderGraph.cpp::finalize/removeUnusedNodes/bypass/topologicalSort`、`ShaderGraphRefactor.cpp::NodeElisionRefactor::execute`及其他closure重构函数；`ShaderNode.cpp/.h`输入/输出连接；`source/MaterialXRender/TextureBaker.h/.inl`的烘焙和常量输出处理。
- Algorithm profile：设备无关appearance表达式图的输出活性、常量/恒等式、等价采样、依赖域分离和烘焙合同；保留现有Standard/Coated/glTF规范语义。不是整个MaterialX文件格式/所有节点/BSDF图移植。
- Adoption：`not adopted`。下表是源阶段到本地计划的映射，不是GPU采用证据。

| 源阶段/分支与输入输出 | 本地产物与consumer | 不变量、适配与未完成 |
| --- | --- | --- |
| `ShaderGraph::finalize`在refactor后整理图并拓扑排序；颜色/单位变换与图接口不丢失 | 具名本地`AppearanceGraphCompiler`输出typed instructions、outputs、sample计划、每字段dependency；`CanonicalMaterial`lower固定材质图 | 不把色域/UV变换当成可任意交换的运算；当前材质没有通用MaterialX authoring接口，不能声称完整格式兼容 |
| `NodeElisionRefactor::execute`区分合法constant节点/filename-dot，`bypass`重连上游或传递常量值及unit/color-space | 常量/恒等运算折叠、等价叶合并，publication前生成活跃采样合同 | 本地支持的typed算子及浮点语义逐项定义，不声称复制上游全部BSDF mix/layer refactors；动态参数不能当常量折叠 |
| `removeUnusedNodes`从全部输出反向遍历、disconnect并删除未使用节点 | 输出/通道需求与活跃input/sample列表；材质发布和专用shader真实消费 | 不只看原材质feature flag；dead纹理role不应导致无关资源/采样；全部实际输出必须保持 |
| `topologicalSort`使用Kahn算法、连接indegree与队列，避免递归排序 | 本地typed DAG合法拓扑与循环拒绝，迭代编译 | 每个输入必须先生产；错误图在publication前失败，不在每pixel校验 |
| `TextureBaker`的shader生成、纹理输出、constant判断及baked material构造 | 后续Appearance静态产品与过滤合同、CPU/WGSL执行、发布/驻留 | GL renderer/文件导出不搬进frame；filter-before-expression与expression-before-filter不等价，烘焙不是简单降分辨率或只剩一个颜色常量 |

具名本地部分：typed数据图、通道活性/CSE、完整当前材质lowering、source/static/dynamic/view/geometry域与WebGPU程序/页合同。来源检索包含MaterialX官方完整仓库、已有Khronos glTF规范renderer和Filament材质实现；尚未找到完整实现同时覆盖本地fixed texture banks、VG LOD mapping与多域缓存。保留本地表达，不冒称这些组合是MaterialX的完整上游移植。

静态产品的选定本地profile为`ReevaluatedMipAppearanceCooker`：固定单一UV域、直接该域的纹理坐标加各叶独立仿射采样变换，所有输出来自已编译的静态字段子图；逐mip使用该mip对应源footprint重新求值，再以显式trilinear合同与源表达式做空间/LOD探针误差比较。Cook前验证域、采样合同、尺寸/字节预算；超出误差预算拒绝产物，不伪称滤波交换律成立。动态/几何/视向/非局部、多UV或纹理驱动UV不进入这个cook profile，保持其真实程序执行。MaterialX完整`TextureBaker`提供纹理空间求值、输出去重、color encoding、uniform与重连参考；没有在已核读MaterialX/OSS/FastAtlas中找到完整donor提供本地所需的“先过滤输入再求值”的逐mip输出与预算验证，故此部分明确为本地算法。非线性同一mip的亚texel插值以及不同mip之间仍可能不等价；有限探针只界定已测合同，不是全连续域无损证明。Normal TS与其variance/roughness过滤仍需独立字段合同，不能以本cook存在宣布R10完成。

2026-10-01 本地实现映射：`material/AppearanceGraph.ts`定义有类型字段图与采样快照；`AppearanceGraphCompiler.ts::compileAppearanceGraph/validateAndSort`执行Kahn排序、逐通道lowering、f32常量折叠、保序CSE、输出可达性与依赖域分析；`StandardAppearanceGraph.ts::lowerStandardAppearanceGraph`保留当前Standard/glTF全部字段，物理零字段按其语义消去，不对任意IR套用`0*x=0`。`CanonicalMaterial`生产编译产物，`GpuMaterialStore::preflight/stage`每发布一次编译并保留与association slot对齐的不可变产品。旧Surface仍消费旧ABI；新增产品尚无生产WGSLconsumer，不构成GPU采用。

Local validation：编译基础提交`23d0110`的`tests/oracle/appearance-graph.test.mjs`包含独立未优化vector解释器对照（512组、全部当前算子）、完整Standard/Coated字段数值、ORM/AO通道合并、alpha/零normal scale/零coat、采样签名负例、非线性过滤负例、依赖域/多UV、快照变更、错误图和12000层迭代编译。build/build:test与材质相关targeted tests通过。当时烘焙、动态页、GPUlowering及实际新主链消费未完成；后续实现见下一段，来源采用仍为`not adopted`。`TextureBaker::bakeShaderInputs/bakeGraphOutput/optimizeBakedTextures/generateNewDocumentFromShader`已继续核读world-space排除、纹理空间输出、color encoding、精确uniform判定及产物重连；其渲染采样不能自动证明本地非线性mip等价。cache allocation/history/seam filtering、稀疏照明和temporal完整profile在对应模块开工前继续核对；不能把它们拆成绑定胶水以免除算法调研。

后续本地映射：`AppearanceGraphCompiler::selectAppearanceProductProgram`完成字段root→独立program/input/sample；`shaders/appearance_program::lowerAppearanceWgsl`将合法IR展开为straight-line WGSL，参数不直接写入shader模板，fetch按实际采样计划展开；pipeline族预算/异步准入由后续发布owner实现，lowerer不私自创建PSO。`AppearanceMipCooker::cookAppearanceMipProduct`实施上述单UVprofile与独立逐mip求值、容量预留、空间/LOD质量拒绝；输出f32中间字段，尚未当成GPU页或完整打包产品。Oracle新增抽取/逐mip、非线性质量拒绝、常量零存储、容量、NPOT/仿射footprint、不合profile和clamp signed-zero负例。32项targeted tests与build/build:test通过。独立D3D12组件GPU诊断5组/32,000值通过，但原生Dawn报告adapter/cache blob诊断；没有新生产Surfaceconsumer、没有完整烘焙资产/驻留/normal-variance证明、没有Chrome画面或性能证据，来源采用状态不变。

2026-10-01 发布基础映射：`AppearanceGraphBuilder::parameter`与compiler的parameter-name/channel CSE保留参数来源，固定材质实例数值不进入PSO key；root增加parameters/dynamicInputs/sourceSamples精确依赖，material-only cooker只执行自身uniform子图。`AppearanceProgramRegistry`是本地WebGPU异步PSO/显式layout/有界缓存/取消和device-loss生命周期集成，不冒称MaterialX提供该GPU owner。`GpuAppearancePublication`将每association的参数、采样快照、语义fallback、TextureResidency routing与revision发布为实际大小GPU buffer；`GpuRenderWorld::prepareAppearance`及Renderer四条发布入口生产和保留它们。`appearance_resident_kernel`是numeric IR到现有resident-bank资源ABI的确定性适配，逐sample固定bank/sampler展开，与旧共享clamped-mip WGSL同一事实源；所有task可混合相同资源profile的实例offset，采样字段维持显式UV footprint。TextureResidency已完成source解码，consumer不二次解码RGB、不转换alpha。

发布组件的D3D12实际GPU消费者是独立`appearance-resident-gpu-oracle.mjs`，并非画面中的Surface；5组/14,592值、最大误差`5.96046448e-8`通过，原numeric宿主32,000值重跑通过。曾中断全bank×全sampler原型的长时间编译，未登记通过；最终resource-profile采样不保留该原型。模块build/build:test及79项targeted tests通过。精确逐字段失效版本、动态图输入、normal variance与roughness过滤、完整cook资产打包驻留及Surface生产consumer仍未完成；来源采用状态保持not adopted，未提升R04–R07或性能/画质等级。

静态产品后续映射：`AppearanceMipCooker`的float16 profile在Texel存储前按IEEE ties-to-even量化，原有源表达式→packed-field空间/LOD probes包含量化误差；既有MaterialX字段烘焙参考和具名本地ReevaluatedMip profile不变。`core/Float16`是确定性IEEE编解码工具，`assets/AppearanceAssetPackage`是本地RuntimeAsset V2 schema/half-field打包集成，`gpu/AppearanceAssetUpload`及frame command的buffer→texture/pooled upload seam是本地绑定和事务胶水，不是新增复杂渲染算法或MaterialX文件格式port。输入是经最终precision质量验证的独立字段，输出是r16float/rg16float/rgba16float mip payload与精确f32常量；保持source/dependency identity、单UV域、linear颜色/alpha、完整mip和显式误差预算。packed texel超出half有限域或任何预算失败时拒绝，保持实际source程序需求，不以截断精度掩盖失败。

该profile的CPU/ABI/生命周期与完整RuntimeAsset回归十组98项通过，build/build:test通过。`appearance-asset-gpu-oracle`同一诊断command上传12个mip并读实际GPU过滤结果，3,328值通过；GPU→packed参考误差`0.000162751`、GPU→该fixture源表达式误差`0.018849826`，fixture预算0.025单独声明，不能借用为生产画质门槛。没有移植采纳提升：包/upload helper没有长期纹理owner，没有真实Surface chart/asset程序替换consumer，normal variance/roughness及动态缓存/历史仍缺。

### 联合法线 / roughness 过滤（2026-10-01，实施 profile）

先核读完整开源阶段，再核对文章与论文：

- [The Forge](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Tools/AssetPipeline/src/AssetPipeline_Textures.cpp)，固定 `cd5046893faba2dc7869243873bf01f02a6f0df9`，根 LICENSE Apache-2.0、源文件版权头已读。根 NOTICE URL 为404；不虚构已取得该文件。完整核读 `GenerateVMFLayer`、`GenerateVMFFilteredMipmaps` 与 `ProcessTextures` 的输入准入、callback/mip/compression/释放调用链。
- [Filament roughness-prefilter](https://github.com/google/filament/blob/1230b0b854b13406ccea38fe25bc16b8573f487e/tools/roughness-prefilter/src/main.cpp)，固定 `1230b0b854b13406ccea38fe25bc16b8573f487e`，Apache-2.0；完整 main、`solveVMF`、两种 `prefilter`、`normalFiltering`，以及 `ImageSampler.cpp::generateMipmaps/resampleImage` BOX 阶段已读。它独立生成 roughness、限制正方形POT与同尺寸输入，以0.2阈值截断方差，不作为联合矩的最终 donor。
- [Karis 2018，Normal map filtering using vMF (part 3)](https://graphicrants.blogspot.com/2018/05/normal-map-filtering-using-vmf-part-3.html)全文核读：`alpha` 为微表面斜率参数，vMF r-form 同时编码法线与roughness；先过滤r，再解码。文章明确指出只加normal variance、不让roughness影响法线过滤的缺口。并对照 [Toksvig 2004，Mipmapping Normal Maps](https://developer.download.nvidia.com/whitepapers/2006/Mipmapping_Normal_Maps.pdf) 全文的平均法线长度/指数过滤与实时插值限制。论文不是源代码许可。

选定具名本地 `CoupledVmfAppearanceFilter`，不是 The Forge 完整移植：其源pipeline只写归一化normal、丢弃矩长度且未生成对应filtered roughness；末端1×N插值分母为零。不能复制这些缺口再宣称R10完成。

| 完整参考阶段 / 分支 | 本地阶段、输入输出与不变量 | 明确差异与拒绝 / 降级 |
| --- | --- | --- |
| `GenerateVMFLayer`：normal/roughness准入、linear decode、r-form转换 | `AppearanceNormalFilter` 将编译字段的signed TS normal归一化，当前perceptual roughness先平方成GGX alpha，再以Karis的coth/InvLambda转换为三通道联合矩；scale已由材质图求值 | 不把glTF perceptual roughness直接当alpha；无方向/非有限normal拒绝cook。参数/源版本仍是字段依赖 |
| `GenerateVMFFilteredMipmaps`：过滤r、保留内部rData然后归一化输出 | `AppearanceNormalCooker` 从base lattice以面积box生成独立mip，保留未归一化r；GPU在bilinear/trilinear采样之后解码 | NPOT与1×N面积权重不丢末行列、不除零；不先decode再插值；不是与旧filter-before-expression逐位等价的声称 |
| Karis解码：clamp r²、逆浓度、alpha与方向 | CPU/WGSL共用具名数学profile，alpha转回perceptual roughness，base/coat各自配对 | 近零矩表示方向不确定、最大roughness，返回显式validity；不伪造可共享尖锐高光。该vMF→GGX拟合有误差，并非精确混合GGX |
| Filament/source tool mip与输出准入 | Cook前预留完整output+reference scratch；half量化后空间/分数LOD probes；独立double数值逆coth oracle检查方向与perceptual roughness误差，包保留配对语义和预算 | 低roughness half矩可能损失精度；任何显式质量预算失败拒绝此产品，保持source程序需求。多UV/动态/几何/视向/非局部不进入该静态profile |

该profile的过滤组件已实现：`AppearanceBakeProfile`统一静态域准入；`AppearanceNormalFilter`实施r-form/消费解码/double逆coth参考；`AppearanceNormalCooker`实施独立pair、NPOT面积mip与量化后滤波/方向/roughness质量拒绝；`appearance_normal_filter`是生产WGSL事实源；`AppearanceAssetPackage` schema v2保留typed pair合同。11组108项targeted tests及build/build:test通过。真实D3D12 diagnostic 256 lanes/2,048值覆盖half矩上传/空间/分数LOD、方向退化和负Z；decode数值误差`1.1920929e-7`。

第一次GPU滤波断言失败并保留：旧颜色fixture的0.0003容差不足，本fixture硬件滤波对packed高精度trilinear最大误差`0.003502712`。最终fixture显式矩0.005、方向0.01rad、perceptual roughness0.025预算，GPU方向`0.004642322`rad/roughness`0.010636690`通过；不是生产默认。CPU probes不含硬件滤波误差，shader→GPU解码数值准确与最终滤波画质预算分别报告。API errors/device loss零，原生adapter/cache HRESULT诊断仍在。normal资产替换程序与新Surface主链消费尚未完成；采用保持 `not adopted`，不提高R10或性能/画质状态。有限probe验证定义base lattice与声明滤波域，不证明未采样的连续材质、所有设备或最终视频无误差。

### Static Appearance reconnection / residency local integration

`AppearanceProductBinding::bindAppearanceProducts` maps cooked field roots back into the immutable source IR, prunes dead leaves, preserves remaining dynamic/geometry/view work and independently reconnects named base/coat normal pairs. Source/root provenance is retained, but portable field fingerprint/content-version invalidation and scene authoring are not yet implemented. The existing MaterialX reconnection reference and named local mip/vMF profiles remain the algorithm sources; substitution/topological remapping is local compiler integration.

`AppearanceStaticResidency` is local physical resource/lifecycle integration: same immutable asset shares textures, equal format/extent/mip fields occupy distinct array layers, admission precedes allocation, one caller transaction owns copies, abort disposes staged resources and GPU completion retires committed resources. Staging, resident and retiring allocations count against budgets. This is not the S3 GPU demand/dedup/eviction algorithm and uploads whole referenced assets. `GpuAppearancePublication` directly lowers product sampling with explicit gradients/domain mapping and leases; tasks carry physical resource-set identity independently of PSO identity.

Build/typecheck and 119 targeted tests pass. A five-case D3D12 diagnostic consumes 4,864 values through real static residency/publication/PSOs, covering internal static roots with dynamic targets, retained source fallback, independent base/coat array layers, exact HDR constants and nonunit NPOT domains. Explicit fixture tolerances apply; native adapter/cache HRESULT diagnostics remain. Original 32,000-value numeric and 14,592-value resident diagnostics are rerun. No new production Surface consumer, final Chrome/video quality or performance evidence exists; adoption and requirement-completion states are unchanged.

### Exact field provenance / material publication local integration

`AppearanceFieldIdentity` canonicalizes the reachable scalar f32 DAG with parameter values, signed-zero bits, sampling/decode/UV semantics and immutable source content versions. It is exact deterministic serialization and publication glue, not a new shading algorithm. Cooked texture assets supply their content identity; raw portable products require an explicitly immutable source version, while unversioned raw images produce session-local identities. Raw pixel changes replace both image and Texture; in-place edits are not a supported residency publication contract.

Schema v3 retains scalar selectors and full field source keys; each filtered field has an independent SHA-256 identity derived from validated source/data/filter/domain, so an unrelated field changing the enclosing assetId does not invalidate it. `AppearanceMaterialDefinition` uses the existing MaterialX reconnection reference and local bake profiles to reconnect exact internal roots after compilation, preserve live dynamic work and restore stale fields. Normal and roughness invalidate as one lobe; base/coat remain independent. Contracted output width/liveness and closure family are publication facts. `GpuMaterialStore` stages per-output versions atomically; `GpuAppearancePublication` encodes 16-byte output field records and directory base/count. No additional production submit or per-pixel validation is introduced.

127 targeted tests and build/typecheck pass. Seven D3D12 component cases consume 6,912 float values plus 19 directory-selected GPU field records; two cases exercise actual scene material staging/republication (baseColor 1→2, alpha remains 1) and zero live source samples after static reconnection. Asset and normal GPU diagnostics are rerun. Existing native adapter/cache HRESULT diagnostics remain. Frame dynamic input invalidation, GPU demand/cache, custom masked coverage and the new Surface consumer are unfinished; mutable material edits currently require explicit resyncScene, and the old source-bank consumer retains input resources. No new source adoption, final Chrome/video-quality or performance claim is made.

## 1. 推荐总表

| 用途 / owner | 优先来源 | 应迁移的范围 | 仍由本地完成的部分 |
| --- | --- | --- | --- |
| Renderer Core / frame-runtime | 现有 FrameGraph；Filament 参考 | 参考图生命周期与裁剪，不替换本地整套图 | 产品语义、有限物理计划、跨 Provider 成本选择 |
| Renderer Core / visibility | GPUPrefixSums | 完整 Reduce-Then-Scan WGSL 算法 | 队列协议、容量、间接执行和生命周期 |
| Scene & Virtual Resources / virtual-assets | 现有 Nyx、meshoptimizer ledger | 继续现有忠实迁移 | 不因 Next 重写正确的 geometry 基础 |
| Visibility & Surface / shading | The Forge VisibilityBuffer2 | 插值、解析梯度及依赖数学 | EEngine identity、资源布局、显式纹理梯度 |
| Surface / Material / Lighting v2 / shading、materials-textures | Filament R03 Standard/Coated/IBL；Khronos Sample Renderer R22 glTF 扩展语义；The Forge R02 属性重建；Wicked R23 为 tile 调度参考；MaterialX R04 可选 authoring 参考 | 固定 Standard/clearcoat 的参数、直接/间接光、环境预过滤；透视插值/梯度与 glTF specular/IOR/coat 语义 | 有界 binding/kernel family、Dense/exception queue 和溢出覆盖、物理天空生产与生命周期；R23 不冒称整套 port |
| Light Transport / shading | XeGTAO | 深度预处理、求值、边缘感知降噪 | 产品空间适配、输出/Temporal 接口 |
| Light Transport / shading、visibility | FidelityFX SDK v1.1.4 SSSR + Denoiser | 分类、工作列表、追踪、验证、完整信号重建 | WebGPU wave/绑定适配和镜面能量组合 |
| Light Transport / shading、virtual-assets、visibility | Timberdoodle（需原型） | 页面需求、分配、失效、缓存、采样 | 无 mesh shader 的硬件 indirect 页执行 |
| Light Transport / shading、virtual-assets | Atlas DDGI（候选）；Speedball（补充） | probe 更新/遮挡/状态/查询；评估软件 ray producer | 动态需求、VG 代理、非 bindless 资源与预算 |
| Light Transport / Screen GI | **UnitySSGIURP 优先算法候选**；Wicked Engine compute 链作执行对照 | 对照完整追踪、fallback、时域、降噪、上采样；实施前固定一个完整 profile | 改写 fullscreen/URP 依赖、GPU ray work、与 World Field/Sky 的能量边界及求值预算 |
| Environment & Media / shading | Takram atmosphere WebGPU | LUT、太阳/天光、shadow-aware aerial transport | 去 Three/TSL 宿主、单位与环境权威 owner |
| Environment & Media / shading | Adria VolumetricFog（候选） | 注入、历史、积分与合成 | bounded binding、介质输入和大气区间合成 |
| Temporal & Presentation / frame-runtime、shading | FidelityFX SDK v1.1.4 FSR3 Upscaler R12；Wicked Engine histogram R24；Filament Bloom/ColorGrading/GT7 R25 | 固定 FSR3 全阶段、两段 histogram/适应、选定 Bloom/grade/tone 阶段 | WebGPU 后端、共享事实/事务、Rec.2020 与 GPU P/E、SDR/HDR canvas 适配；R24/R25 的选定范围已接入，正式画质与性能声明待整链验收 |
| Visibility & Surface / 频率分类 | Intel DeferredCoarsePixelShading（R20）为完整 2×2 coarse/fallback 候选；FidelityFX VRS 仅供另一种分类数学对照 | `RequiresPerPixelShading`、coarse/full 消费与全样本写回须按数据依赖对照 | 当前 VisibilityKey 前置决策、三层频带和 4×4 策略不是上游实现，不得冠以其完成移植 |
| VT / materials-textures | **Wicked Engine 地形 VT + LibVT 通用 VT 双来源候选** | 前者取 GPU 请求/分配/驻留，后者对照页表/过滤/离线切页完整性；先保留 Texture Residency | 两者均不能整套直搬；通用资产布局、WebGPU 有界绑定、异步反馈/上传闭环需原型 |
| Adaptive Compute Shading / shading | R20 有可核实的 2×2 coarse/fallback 完整源码，但没有吻合本地前置 VisibilityKey 决策和三层频率合同的整套 donor | 若选 R20 必须保留其所有决策、执行、写回条件，并明确扩展部分 | 产品身份、材质/光照风险、4×4、WebGPU 有界队列和重建验证 |

## 2. 公共基础与材质来源

### R01 · GPUPrefixSums：优先采用已有 WGSL scan

- **Upstream / Revision**：[b0nes164/GPUPrefixSums](https://github.com/b0nes164/GPUPrefixSums/tree/98d93a4e9ed2f3c8353119515bf9be90a2e137ad)，`98d93a4e9ed2f3c8353119515bf9be90a2e137ad`。
- **Source**：[rts.wgsl](https://github.com/b0nes164/GPUPrefixSums/blob/98d93a4e9ed2f3c8353119515bf9be90a2e137ad/GPUPrefixSumsWebGPUapis/SharedShaders/rts.wgsl)；同目录 `csdl.wgsl`、`csdldf.wgsl`、`csdldf_struct.wgsl` 仅为备选。已读 README、LICENSE 和 RTS 实现。
- **License**：本体 MIT；仓库 LICENSE 另含第三方 BSD notices。所读 `rts.wgsl` 标注 SPDX MIT；实际复制子集保留对应 notice。
- **Local owner / Adoption**：visibility 的工作基础算子；not adopted，首选完整 Reduce-Then-Scan 路线。
- **Retained invariants**：归约、扫描和最终分发阶段完整；分区边界、非整组长度、全零/稀疏计数正确；由 GPU 输出 offset/count 供 GPU 消费。
- **WebGPU differences**：接入本地 queue 生命周期、容量和 dispatch。RTS 选型是选择一个完整上游算法，不是删减 decoupled-lookback；后者需要单独证明设备上的前进保证与内存模型，不依赖跨 workgroup 自旋“碰巧成功”。
- **Fallback / lifecycle**：能力适配保留相同 scan 结果语义；不能借 fallback 将本帧有效工作读回 CPU。队列失败/溢出采用显式界限政策。
- **Local validation**：小型 CPU reference 比较 prefix/total，包括边界长度和容量极限；一个真实 Meshlet/Shading/Ray consumer 检查间接消费。尚未执行该 port 的验证。

### R02 · The Forge：Visibility 后的属性重建

- **Upstream / Revision**：[ConfettiFX/The-Forge](https://github.com/ConfettiFX/The-Forge/tree/cd5046893faba2dc7869243873bf01f02a6f0df9)，`cd5046893faba2dc7869243873bf01f02a6f0df9`。
- **Source**：[VisibilityBufferShadingUtilities.h.fsl](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer2/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)（已读）；同子系统 `TriangleFiltering.h.fsl`、`VisibilityBuffer2.cpp` 为关联入口。
- **License**：根 LICENSE Apache-2.0，已读；依赖和第三方资产单独核对。
- **Local owner / Adoption**：shading/visibility；not adopted（本轮新调查，不重置旧 visibility ledger）。
- **Retained invariants**：透视正确属性插值、解析梯度与纹理采样 LOD 关系；退化与裁剪场景不能因换语言而省略必要处理。
- **WebGPU differences**：FSL → WGSL；绑定和 visibility identity 使用 EEngine 合同，不能照搬 native descriptor/indirect。Visibility Buffer 2.0 是数学与组织参考，不搬整套 renderer。
- **Fallback / lifecycle**：已有 Surface/visibility 作为迁移对照；必要 unsupported material 仍经统一主管线的合法 provider 处理，不能静默错误着色。
- **Local validation**：透视平面、高 UV 梯度、退化/近裁剪案例，与参考插值/梯度对照；复用现有 sparse-shading validation。未运行上游工程。
- **Phase 2 extraction and new consumer**：旧 `sparse_shading_resolve.ts` 的 `geometryWgsl`（普通/VG 顶点解码、透视权重和梯度）、`textureWgsl`（bank、UV/采样器与显式梯度）、`materialEvaluationWgsl`（材质、法线、AO 和运动）及 `lightingWgsl`（现有 direct/IBL 数学）提取到 `surface_material_kernel.ts`，新 `surface_material_program.ts` 将其组合为按材质类间接执行的 Surface 程序；旧程序生成器、SurfaceFeature、Sparse Resolve/candidate/revision owner 已删除；提取数学由新 Surface 程序直接消费。共享场景记录另行提取到 `GpuShadingPublication.ts`，旧发布 store 与 pipeline descriptor 已删除。程序特化的 16 类依赖表已从旧 oracle 提到 `GpuSurfaceProgramSpecialization.ts`。`SurfaceProducts.ts` 声明逻辑 Product 与语义资源闭包，`SurfaceKernelBindingPlan.ts` 将其降低为独立的新 WebGPU 物理布局。**来源对照**：固定源 `CalcFullBary` 的透视权重对应本地 `sparse_barycentric`；其 `m_ddx/m_ddy` 为相邻一像素的投影差分，原本地实现是无穷小商法则导数，二者在强透视下不同；新 owner 改用 `(w+wx)/(sum+ix)-w/sum` 与 y 对应式，并保留退化面积、近零齐次 w 与投影分母守卫。`Interpolate2DWithDeriv` 对应本地 UV 顶点值与上述权重/差分的点积；UV transform 的梯度只旋转/缩放、不加 offset，供 `textureSampleGrad`；无效梯度沿本地显式 LOD fallback。普通/VG 顶点解码、材质 bank、Filament-derived direct/IBL 不来自该 The Forge 文件，分别保持 EEngine/Filament 来源，不冒称 The Forge 移植。`SurfaceReconstructionOracle` 已对照相邻像素差分。新 Renderer 的 ShadingWork 经 GPU 分类、压紧和每类间接 dispatch 执行新材质消费者；Virtual Geometry Product V3 的 q16 位置、oct 法线、半精度 UV、切线和顶点色由该 consumer 直接读取，不再从普通稀疏堆取材质属性。独立 browser diagnostic 已实画四象限纹理 VG PBR、非零方向光和 device-loss 恢复；直接光记录按 lit class 需求上传，不启动无消费者的 IBL 预滤。纹理 footprint/梯度、非零光照已有诊断数值对照，混合材质和身份故障已有 GPU 对照；混合符号 w 的近裁剪另有独立投影重建/PBR 数值采样与共同覆盖像素稳定性对照，非共面多三角形的顶点色/法线及 UV 高梯度已有诊断对照；法线贴图切线空间与更多材质组合仍未覆盖；R02 保持 `not adopted`，该诊断不晋级正式画质声明。

R02 的当前边界：[Surface Kernel Binding V1](../specs/surface-kernel-binding-v1.md) 对最宽特化的 16 个 read-only storage buffer 与设备限额作核算；绑定和 ShadingWork 队列是 EEngine 本地集成，不是 The Forge 或 Filament 算法移植。完整 WGSL consumer 已接主图，纹理梯度与非零受光已有独立数值参考的浏览器诊断；近裁剪场景验证混合符号 w、独立投影/PBR 数值采样，以及改变 near plane 后的共同覆盖与裁掉像素；非共面多三角形顶点属性和高梯度已有诊断数值画面对照，法线贴图与更广泛材质组合仍缺，因此 R02 保持 `not adopted`。

复杂几何追加对照：验证宿主的 Product V3 包含两个非共面三角形、逐顶点 oct 法线/颜色、半精度 UV，并对实例施加非均匀缩放。CPU `projectedSurfaceBarycentricReference` 给出每个 primitive 的透视权重及一像素 UV 差分，`evaluateGpuShadingProgramReference` 给出 Filament-derived direct PBR 期望值；两组三角形分别有 71/59 个内部像素在 4/255 内一致，最小物理纹理 footprint 约为 847 texel，确认此场景应采末级 mip。该对照暴露原新 Surface 用模型线性部分直接变换法线的错误；本地以余子式/行列式实现逆转置法线变换，奇异矩阵退回几何法线，切线重新正交化。法线变换是本地几何数学修正，不归为 The Forge 算法移植。浏览器运行仍为 dirty-tree diagnostic，未运行上游工程，也不升级 R02 采纳状态或画质 claim。

### R03 · Filament：沿用 PBR，参考图与照明组织

**Module B 历史快照（2026-10-01，已被 V3 切断）**：当时的本地工作树曾将 `SurfaceMaterialPass` 组织为 Probe → tile Work Builder → GPU finalize → 有限 full/coarse worker → immutable result Resolve，并补充 packed signal-rate layout、有效覆盖和 key/depth/result 边界。该执行模型随后随 V3 方向切换从生产源码删除；以下验证只证明当时的组件，不是当前生产路径。Surface 不再发布 motion、TemporalFacts 独立生成 motion/identity 等记录仍可作为迁移背景；它们不代表 V3 的最终 ABI。该实现是 EEngine 本地 WebGPU 调度/重建方案，不是 Intel CPS 或 Filament 整体 renderer 的完整 port。R03、R20、R22、R23 均维持 `not adopted` / reference-only，不晋级来源状态。

- **Upstream / Revision**：[google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700)，调查 pin `41f996de8fcc2d6b60b73159aa1bc44a05a40700`。现有 PBR 使用 [shading ledger](./shading.md) 的既有 pin，**不自动升级**。
- **Source**：[FrameGraph.cpp](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/fg/FrameGraph.cpp)；Module B 固定入口为 [`surface_brdf.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_brdf.fs)、[`surface_shading_lit.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_shading_lit.fs)、[`surface_shading_model_standard.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_shading_model_standard.fs)、[`surface_light_directional.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_light_directional.fs)、[`surface_light_punctual.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_light_punctual.fs)、[`surface_light_indirect.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_light_indirect.fs)、[`CubemapIBL.cpp`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/libs/ibl/src/CubemapIBL.cpp)；`libs/filamat/src/shaders/ShaderGenerator.cpp` 和 `filament/src/Froxelizer.cpp` 仅作材质变体/cluster 组织对照。上述具体文件已通过固定 URL 读取，未遍历或运行完整上游工程。
- **License**：根 LICENSE Apache-2.0，已读。
- **Local owner / Adoption**：frame-runtime/shading；新 pin not adopted，既有 port 状态不变。
- **Retained invariants**：图的资源依赖/生命周期和现有 BRDF/能量语义；不要把改组织结构变成重写材质数学。
- **WebGPU differences**：复用本地 FrameGraph 和 compiler；Filament 并不直接提供本设计的 semantic product compiler。Froxelizer 是光源分簇，不是完整 Froxel fog integrator。
- **Fallback / lifecycle**：稳定程序缓存与 revision-local 绑定分离；device loss/resize 按本地 owner 管理。
- **Local validation**：图裁剪/feature-off 与现有材质参考检查；只迁移实际选择的数学/功能，不追求 API 同构。

**Module B 选中的算法 profile**：Standard metallic-roughness + specular/IOR + clearcoat 的参数、直接光、环境间接光，以及预过滤环境 radiance/DFG；不包含 Filament 的整套 Renderer、SSR、SSAO、refraction、cloth、subsurface 或其 native 资源管理。选中 profile 是实现计划，**not adopted**，不自动继承旧 `docs/porting/shading.md` 的数学 authority/验证状态。输入为 canonical 材质/纹理采样、Surface 几何、cluster light、PhysicalSun、环境辐亮度；输出为分项 direct diffuse/specular、indirect diffuse/specular 与 clearcoat 第二 lobe。`Filament.md` 的 [PBR 技术说明](https://google.github.io/filament/Filament.md.html)用于核对物理含义，不替代下表源码。

| 固定源函数/阶段 | 本地拟实现阶段/真实产物 | 必须保留的条件与 WebGPU 差异 |
| --- | --- | --- |
| `surface_brdf.fs` 的 `D_GGX`、`V_SmithGGXCorrelated`、`F_Schlick`、clearcoat D/V | Standard/Coated WGSL closure 函数 | 粗糙度域、NoV/NoL/NoH、F0/F90 与退化守卫；WGSL 数值改写需 CPU/WGSL oracle，不复制 GLSL 宏组合 |
| `surface_shading_lit.fs::getCommonPixelParams/getClearCoatPixelParams` | Material canonical params → GPU PixelParams | dielectric/metal/specular/IOR、coat roughness/normal 与基础层 F0 改写；glTF 属性通道同时对照 R22 |
| `surface_shading_model_standard.fs::clearCoatLobe/surfaceShading`、`surface_light_directional.fs::getDirectionalLight/evaluateDirectionalLight`、`surface_light_punctual.fs::getLight/evaluatePunctualLights` | Standard/Coated direct-light consumer | local/directional incident、距离/角衰减、base/coat lobe、coat attenuation；本地 GPU cluster 和未来 VSM visibility 不来自 Filament 物理布局。B 的 shadow/SSAO-disabled profile 以 direct visibility=1，Filament directional shadow/micro-shadow 分支不宣称已 port |
| `surface_light_indirect.fs::prefilteredDFG/diffuseIrradiance/evaluateClearCoatIBL` | Env diffuse 与唯一 Env specular fallback consumer | roughness→LOD、DFG/Fresnel/energy、coat 直接与 IBL 均存在；AO-disabled 输入 visibility=1，源文件的 SSR/AO/refraction 分支不冒称本模块已移植，未来 provider 按独立模块接入 |
| `CubemapIBL.cpp::roughnessFilter/DFG` | PhysicalSky/Environment radiance → prefilter mips/DFG | GGX 重要性采样/pdf、mip/filter/归一化；源为 CPU cubemap 实现，本地 GPU compute、sky generation/双缓冲/单提交是适配，动态天空性能尚未验证 |

**Fallback / lifecycle**：环境预过滤缺失时明确标注环境镜面未就绪，不以常数高光冒充完整 IBL；上一个完整 sky generation 可在新预过滤完成前继续使用，不能混用半成品。材质/贴图/sky generation 与 GPU 资源按当前提交完成边界退役。**升级条件**：源分支逐项核对、Standard/Coated 的 WGSL/CPU 数值 oracle、glTF 参数一致性、环境 prefilter producer→生产 Surface GPU consumer 全部成立后，才按实际覆盖范围晋级；typecheck/build/targeted tests 在 Module B 连通后集中运行。

### R21 · Granite / Filament FrameGraph：模块 A 的架构对照，非算法移植

- **检索范围与日期**：2026-09-27 核查 Granite 的完整 render graph 实现与许可证、R03 已固定的 Filament FrameGraph 源，以及 GDC 2017 [FrameGraph: Extensible Rendering Architecture in Frostbite](https://www.gdcvault.com/play/1024612/FrameGraph-Extensible-Rendering-Architecture-in) 的公开技术讲解。比较的是资源依赖、编译、裁剪、物理资源与执行边界；没有找到可直接承担 EEngine `Visibility Fact → Surface Field Demand → Temporal/Presentation` 语义规划的完整 donor。这个结论仅覆盖上述来源，不声称穷尽所有仓库。
- **Upstream / Revision / License**：[Themaister/Granite](https://github.com/Themaister/Granite/tree/1b2d1801d2910fb09ebcded2f0bb3a3a781103b5) 固定 `1b2d1801d2910fb09ebcded2f0bb3a3a781103b5`，根 `LICENSE` 为 MIT（已读）；Filament 沿用 R03 的 `41f996de8fcc2d6b60b73159aa1bc44a05a40700`、根 Apache-2.0。GDC 讲解是架构资料，非可复制源码或许可证来源。
- **具体源入口**：Granite [`renderer/render_graph.cpp`](https://github.com/Themaister/Granite/blob/1b2d1801d2910fb09ebcded2f0bb3a3a781103b5/renderer/render_graph.cpp) / `render_graph.hpp` 的 `RenderGraph::add_pass`、`traverse_dependencies`、`bake`、`build_aliases`、`build_physical_resources`、`enqueue_render_passes`；Filament R03 [`filament/src/fg/FrameGraph.cpp`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/fg/FrameGraph.cpp) 的 `FrameGraph::addPassInternal`、`compile`、`execute`、`import`，并对照同目录 `ResourceNode.cpp`、`PassNode.cpp`。本轮读取了 Granite 源文件的上述入口与许可证、Filament 的 `FrameGraph.cpp` 入口和许可证；未构建或运行上游工程。
- **源职责 → 本地对应**：Granite/Filament 的 pass 注册和资源读写声明 → 已存在的 `FrameGraph.add` / `import_resource`；依赖遍历、裁剪与执行排序 → 已存在的 `FrameGraph.compile`；物理资源生命周期和导入 → `FrameGraphResourceManager` 与 `FrameGraphBindingLayout`。这些只是架构对照，**没有复制上游函数或把它们登记为本地 port**。两者均不提供模块 A 所需的语义产品需求闭包、Topology Identity/Physical Resource Identity 切分和 WebGPU 单提交生命周期；具名本地方案为 **EEngine Semantic Frame Program**，负责这层薄编排并 lower 到现有 FrameGraph。
- **保留与拒绝**：保留显式资源边、无消费者节点裁剪、可复用图编译、imported/persistent/transient 分离；拒绝直接搬 Granite 的 Vulkan barrier、跨队列同步、物理 render pass 和 native descriptor 结构，也不把 Filament FrameGraph 称作 semantic product compiler。GPU 动态工作数仍由本地 Visibility/ShadingWork 产生、GPU 消费，不能通过本帧读回变更拓扑。
- **Adoption / 验证**：`reference only, not adopted`；模块 A 是本地架构集成，不存在可晋级的“Granite/Filament 完整算法移植”。本地检查点为 topology key 稳定性、late binding 正确性、producer→consumer 边、单 submit、feature-off 裁剪，以及模块收口 typecheck/build/必要 targeted tests。浏览器、性能和 formal evidence 留到整体 Next 验收。

### R22 · Khronos glTF Sample Renderer：Module B 材质扩展语义

- **检索范围与日期**：2026-09-27 核查 Khronos glTF Sample Renderer 的材质参数 shader、PBR 主函数与根许可证；比较当前 `gltfMaterials.ts` 的 specular→metallic-roughness 近似及 IOR/transmission 处理。这里只选材质语义与选定 closure 分支，不迁入其 fragment-per-material 宏变体 Renderer。
- **Upstream / Revision / License**：[KhronosGroup/glTF-Sample-Renderer](https://github.com/KhronosGroup/glTF-Sample-Renderer/tree/cc27919cacbb235d2f58a0c0203387efce9375f8f7)，`cc27919cacbb235d2f58a0c0203387efce9375f8f7`；根 [`LICENSE.md`](https://github.com/KhronosGroup/glTF-Sample-Renderer/blob/cc27919cacbb235d2f58a0c0203387efce9375f8f7/LICENSE.md) 为 Apache-2.0，已读。`THIRDPARTY.md` 与所选 shader 的进一步派生 notice 在复制具体表达性代码前逐项复核。
- **具体入口**：[`source/Renderer/shaders/material_info.glsl`](https://github.com/KhronosGroup/glTF-Sample-Renderer/blob/cc27919cacbb235d2f58a0c0203387efce9375f8f7/source/Renderer/shaders/material_info.glsl) 的 `getBaseColor/getSpecularInfo/getClearCoatInfo/getIorInfo` 及各纹理 role；[`source/Renderer/shaders/pbr.frag`](https://github.com/KhronosGroup/glTF-Sample-Renderer/blob/cc27919cacbb235d2f58a0c0203387efce9375f8f7/source/Renderer/shaders/pbr.frag) 的 `MATERIAL_IOR/SPECULAR/CLEARCOAT`、直接光/IBL 分支；`source/gltf/material.js` 为参数装配关联入口。已读固定 shader，未运行上游工程。
- **Source → local**：glTF factor/texture/UV/sampler/通道/default → `gltfMaterials.ts` 规范化 canonical facts；dielectric F0/specular weight/IOR 与 clearcoat factor/roughness/normal → Material v2 参数 record/Coated closure；`pbr.frag` 的基础层与 coat 光照组合 → 本地 Filament profile 的语义交叉核对。输入为 authored glTF 材质和纹理，输出为无信息损失的 canonical material；WebGPU 的 TextureHandle、bounded bank、GPU queue 和 compute shader 是 EEngine lowering。
- **关键分支/缺口**：保留默认值、色彩空间、各 texture channel 与 coat/base 能量关系；不得继续将 KHR specular 只压成 MR 后宣称扩展完整支持。`transmission/diffuseTransmission/volume`、anisotropy、iridescence、sheen 等源文件中存在，但不属于 B 完整 opaque closure profile，必须明确未支持或路由后续具名 composition/closure 模块；不能把透明模式开关当成完整 transmission port。
- **Owner / Adoption / fallback / validation**：materials-textures/shading，**not adopted**。不支持的 authored 特性在发布前显式拒绝或按产品明确的独立 provider 路由；不静默丢字段。B 收口时用 selected extension 参数/default/纹理通道 oracle、WGSL/CPU Standard/Coated 比较及生产 GPU 消费确认，再只晋级选中范围；正式跨浏览器画质比较留最终集成。

### R23 · Wicked Engine：Module B GPU tile 分流参考与本地队列缺口

- **检索范围与日期**：2026-09-27 核查当前固定源码的 analyze→resolve/bin→shade shader 及许可。它展示完整 native visibility tile 着色的关键 shader 阶段，但其 bindless HLSL/host 执行链、WebGPU 队列容量/溢出并未在本次逐项证明可直接移植；本条定位为**架构/阶段参考**，不登记整套算法 port。
- **Upstream / Revision / License**：[turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264)，`0c97cfcdc2a146e12e31ef9464a7aece71706264`；根 [`LICENSE.txt`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/LICENSE.txt) 为 MIT，已读。与既有 R16 的 SSGI/VT pin 分立，不自动升级 R16。
- **具体入口**：[`visibility_analyzeCS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/visibility_analyzeCS.hlsl)、[`visibility_resolveCS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/visibility_resolveCS.hlsl)、[`visibility_shadeCS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/visibility_shadeCS.hlsl)；`lightCullingCS.hlsl` 仅对照 local light workload，本地 `LightClusterPass` 已是生产 owner。
- **Source → local**：analyze 的 uniform primitive/divergent tile 与计数 → 本地 Dense 命中/异常 tile 统计候选；resolve 的 bin mask/原子 append/indirect 与深度层次 → 本地有限 profile×family queue 和 GPU indirect 的调度参考；shade 的 tile 读取、material/Surface、tiled light → Binned Surface consumer 的数据流参考。输入为 visibility/primitive identity，输出为 tile list、indirect counts、radiance；本地以现有 VisibilityKey/Material publication/FrameGraph 降低，不复制其 native resource index。
- **关键分支/不变量/缺口**：保留 uniform 与 divergent 的判别、跨 wave/group 的计数和 bin 与真实 shader type 对应；源使用 `WaveActiveAllTrue/WaveActiveBitOr/QuadReadAcross*`、`TEXTURE_SLOT_NONUNIFORM` 和 bindless texture table。WebGPU 的 subgroup 能力和尺寸需协商，通用 bindless 不是生产前提。**没有找到该固定源直接提供 EEngine 所需“hot resident profile Dense 求值同时产 exception、bounded queue 溢出时取消半队列并全屏条件 fallback”的完整 donor**。具名本地方案为 *EEngine Dense/Exception Surface Work v2*，必须如实标本地调度，不冒充 Wicked 完整 port。
- **Owner / Adoption / fallback / validation**：shading/frame-runtime，**reference only, not adopted**。容量溢出以 GPU 抑制该 lane binned indirect、启用同 lane 全屏条件 fallback；不借当前帧 CPU readback。B 收口核对 lane 写域、容量/indirect 边界、WGSL/CPU 分类 oracle 和生产 GPU consumer；比较 dense/exception 与现有全员队列局部成本，正式 P50/P95 留最终集成。

### R04 · MaterialX：可选的离线图与 WGSL lowering 参考

- **Upstream / Revision**：[AcademySoftwareFoundation/MaterialX](https://github.com/AcademySoftwareFoundation/MaterialX/tree/2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7)，`2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7`。
- **Source**：[ShaderGraph.cpp](https://github.com/AcademySoftwareFoundation/MaterialX/blob/2d516f56752abbb8bc5d6d438bfb7970d1b6f8f7/source/MaterialXGenShader/ShaderGraph.cpp)、`source/MaterialXGenGlsl/WgslShaderGenerator.cpp`（均已读）。包含拓扑排序、未使用节点处理与 WGSL 生成入口。
- **License**：Apache-2.0，根 LICENSE 已读。
- **Local owner / Adoption**：shading/materials-textures；not adopted，可选，不要求引入完整用户材质语言。
- **Retained invariants**：选中节点图的类型/依赖/输出语义，不将复杂节点悄悄换成常数或简化 BRDF。
- **WebGPU differences**：其 WGSL generator 不等于本引擎 compute material、显式导数与绑定闭包已完成；本轮没有证明它提供目标所需的采样等价去重。先整理已有有限材质编译路径，按实际收益决定采用范围。
- **Fallback / lifecycle**：不支持的 node 显式拒绝或采用已声明 provider；shader cache key 需包含真实图/绑定/能力差异。
- **Local validation**：若采用，用少量代表材质与源生成结果比较输出/依赖；无需为本轮先建设 MaterialX 编辑器。

## 3. 屏幕空间光传输

### R05 · XeGTAO：首选 AO 来源

2026-10-25 AO-4来源核对：相同XeGTAO revision/MIT，重读空间 `XeGTAO_Denoise` 与README的外部TAA依赖，
另取该revision的 `Source/Rendering/Shaders/IntelTAA.hlsli`、`IntelTAA.h`、`vaTAA.hlsl` 和
`Source/Rendering/Effects/vaTAA.cpp/.h`，版权/MIT notice已核对；没有引入生产源码或新运行依赖。
`IntelTAA::GetFinalColour/LerpFactor/ClipHistoryColour` → **Reference only**，
用于解释演示的history confidence、bicubic/YCoCg方差裁剪与host参数；不是本地新owner或已adopt的移植。
host默认FP16=false、LerpMul0.99、LerpPow1、variance gamma0.75–6（不能误用shader单独默认max12）。
本地消费者仍是AMD SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` / MIT的
`NativeTemporalV2`、`native_temporal_amd`，对照原 `ffx_fsr3upscaler_accumulate.h` 的
`ComputeBaseAccumulationWeight/RectifyHistory/Accumulate` 与 `ffx_fsr3upscaler_upsample.h` 完整重建链。
没有把Intel权重、gamma或更弱拒绝拼进AMD profile；也没有把XeGTAO的空间filter称为内置时域降噪。
本轮诊断是Local validation integration：实际Raw/Final AO→Native输入/Analyze→pre/post RCAS，
同帧bindings的只读Resolve ROI重放与独立源CPU降噪对照；结果及范围只读[AO执行 AO-4](../implementation/eengine-xegtao-quality-execution-2026-10.md#ao-4残余颗粒与真实时域诊断)。

2026-10-25 AO-3续记：相同revision/MIT，继续忠实移植scalar FP32的Main执行，
详见[AO执行 AO-3](../implementation/eengine-xegtao-quality-execution-2026-10.md#ao-3main源执行与实际瓶颈)。
`XeGTAO_MainPass::valuesUL/valuesBR` 的两次 `GatherRed` → `xegtao_main` 的edge_ul/edge_br；
双侧 `sourceViewspaceDepth.SampleLevel` → Main device期nearest sampler/binding7。
对齐域source UV直接采样；非对齐域仅把floor-halved逻辑footprint映射到既有padded mip，
夹到逻辑最后texel中心，保留原UV用于位置重建。删除旧整数textureLoad取址helper。
默认thin=0复用source的distance weight，非零thin以frame-uniform if保留完整公式；
这是避免WGSL select双侧预先求值的Local执行适配，没有新质量档/PSO或丢弃动态tuning。
source默认常量平方特化、step/全展开及workgroup候选经实测没有进入生产；
pow保持动态原操作，避免本轮4个像素的采样位置舍入变化。
source slices/steps/双侧、falloff/horizon/arc integral、FP32与量化保持。
108条小型独立CPU source↔production GPU对照（含动态参数）、真实Renderer生命周期，
以及完整Bistro同输入旧shader↔新production逐像素一致已验证；GPU成本见执行，
没有运行上游D3D或提升整个donor/跨GPU/移动时域画质adoption。
以下AO-2的textureLoad描述保留当时执行身份，当前Main取样以本段为准。

2026-10-25 AO-2续记：仍固定 `a5b1686c7ea37788eeb3576b5be47f7c03db532c`、MIT，
notice保留在 `engine/src/render/ao/LICENSE-XeGTAO.txt`。本次是选定scalar FP32内核的
忠实移植修正与WebGPU执行适配，完整结果只读[AO执行 AO-2](../implementation/eengine-xegtao-quality-execution-2026-10.md#ao-2后续源内核质量与成本修正)。

| 固定源具体阶段 | 当前本地owner / 产品 / consumer | 保留与适配 |
| --- | --- | --- |
| `XeGTAO_PrefilterDepths16x16`、`XeGTAO_DepthMIPFilter` | `XeGtaoPreparationPass` + `xegtao_preparation` → 一张五级r32float → Main/debug | max-depth/falloff权重与完整tile gutter保留；2/4 storage档分拆dispatch，非重叠mip view、同physical resource的Graph version；替换五张独立纹理 |
| `XeGTAO_MainPass`、`SpatioTemporalNoise` | `XeGtaoMainPass` + `xegtao_main` → raw r8/edges r8 → Denoise/debug | Medium2×2×双边、High3×3×双边与FP32积分不变；动态mip `textureLoad`取代五路switch，按逻辑floor-halved extent定位/clamp；源point sampler布局作整数坐标适配 |
| `XeGTAO_Denoise`、`XeGTAO_Output` | `XeGtaoDenoisePass` + `xegtao_denoise` → final scalar r8 → Native/debug；无消费者的pack裁掉 | 源一lane两像素、3 edge+4 AO gather、对称边缘/四对角/受限leak/逐遍量化与1.5恢复保留；修正saturate顺序，odd最后store guard；strength是完整源输出之后的Local policy |
| `XeGTAO.h::GTAOUpdateConstants` NoiseIndex、`vaGTAO.hlsl::SpatioTemporalNoise` | `XeGtaoNoise` + `FrameProgramLowering` → 既有96B常量 → Main → Native Temporal/FSR | 只有实际color temporal consumer且denoise>0时submitted frameIndex%64；debug/bypass/denoise0固定0；提交/中止/重试复用既有事务，无AO history |

新增 `tests/oracle/xegtao-reference.mjs` 是固定源的独立scalar CPU表达，
`xegtao-sampling-gpu.mjs` 运行production WGSL；92条结果覆盖Main/edges/weighted mip、
denoise边界与phase，最多1LSB、edges一致。实际Renderer验证temporal/debug/abort-retry、
容量与生命周期，完整Bistro无减样/降分辨率对比。仅提升这些具名阶段/输入的验证覆盖；
未运行上游D3D、完整normal逐像素oracle、移动时域画质或跨GPU资格，
不提升整个donor工程的完整adoption。High Main未测出提速，gather降噪实测收益见执行计划。
以下2026-10-24和C阶段保留各自历史实现/环境身份，五纹理、单像素denoise和固定phase已由本段替代。

2026-10-24 真实场景诊断续记：重新 fetch 相同 revision 的 `XeGTAO.hlsli`、`XeGTAO.h`、
`vaGTAO.hlsl`、`vaGTAO.cpp`，与本地参考规范换行后完全一致，许可仍为 MIT。
本轮是 Local diagnostic integration：`FrameProgramLowering` 保留实际 prepared/main 产品供
`RenderDebugViewPass` 显示 raw、LRTB、view normal 与 weighted depth mip 0–4；未改写算法。
保持源 profile 的所有 horizon、边缘拒绝/泄漏与最终量化阶段。
执行差异重核：五张独立 FP32 mip/switch；storage-limit 分拆 prefilter；denoise 一 lane 一像素
取代源两像素/gather 复用。没有据此证明瓶颈、优化收益或完整数值 adoption。
详细结果只读[AO 执行](../implementation/eengine-xegtao-quality-execution-2026-10.md)。
本轮 Chrome 已取得真实 NVIDIA/Turing adapter 并完成场景诊断，下面 C 阶段“未取得 adapter”
保留其原历史环境身份；完整 donor 逐阶段数值差分仍未闭合，当前不提升完整 port adoption。

2026-10-14 AO参数化续记：设计重核相同固定revision的settings/constants、Medium/High、noise、prefilter及host denoise调度后，已扩展现有三个owner的有限变体、96B常量与逐帧设置。Reference/Adapt继续是下述原scalar算法；Local是末遍量化后的艺术strength混合、设置/图/颜色reset/debug/recovery接线。当前生产Native读取最终scalar，未消费pack裁掉；下述C阶段packed/旧Surface措辞保留原记录身份。新增小型真实Renderer GPU用例已验证当前设置/输出/生命周期，范围见[AO执行](../implementation/eengine-ao-functionality-execution-2026-10.md#5-ao-1-实施与核对2026-10-14)；不是完整Main/normal/weighted-depth对上游逐阶段数值差分，不把旧缺项追认为修复，不提升完整port adoption。

- **Upstream / Revision**：[GameTechDev/XeGTAO](https://github.com/GameTechDev/XeGTAO/tree/a5b1686c7ea37788eeb3576b5be47f7c03db532c)，`a5b1686c7ea37788eeb3576b5be47f7c03db532c`；项目已 archived，不能假设上游继续维护。
- **Source / host entry**：[XeGTAO.hlsli](https://github.com/GameTechDev/XeGTAO/blob/a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Shaders/XeGTAO.hlsli)、[`XeGTAO.h`](https://github.com/GameTechDev/XeGTAO/blob/a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Shaders/XeGTAO.h)、[`vaGTAO.hlsl`](https://github.com/GameTechDev/XeGTAO/blob/a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Shaders/vaGTAO.hlsl)、[`vaGTAO.cpp`](https://github.com/GameTechDev/XeGTAO/blob/a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Effects/vaGTAO.cpp) 和该 revision 的 README。已核对三个核心 compute 阶段、可选 depth-normal 生成、格式与 host 顺序；尚未运行上游工程。
- **License**：固定仓库根 `LICENSE` 为 MIT，已读；移植时保留 copyright/license 文本与所复制片段的 notice。
- **论文/详细说明**：[Jimenez 等 GTAO 论文](https://www.activision.com/cdn/research/Practical_Real_Time_Strategies_for_Accurate_Indirect_Occlusion_NEW%20VERSION_COLOR.pdf)核对间接遮蔽积分；上游 README 解释 tuned heuristic、thin occluder、weighted depth MIP、Hilbert/R2、空间降噪和 bent normal；[SAO depth-mip 论文](https://research.nvidia.com/sites/default/files/pubs/2012-06_Scalable-Ambient-Obscurance/McGuire12SAO.pdf)只作深度层次背景。具体移植数值以此固定 XeGTAO 源码为准。
- **Local owner / Adoption**：shading 的 `render/ao/XeGtaoPreparationAbi.ts`、`XeGtaoPreparationPass.ts`、`XeGtaoNoise.ts`、`XeGtaoMainPass.ts`、`XeGtaoDenoisePass.ts`、`shaders/xegtao_preparation.ts`、`shaders/xegtao_main.ts`、`shaders/xegtao_denoise.ts`；许可证副本见 `engine/src/render/ao/LICENSE-XeGTAO.txt`。C0–C8 的选定 High scalar 工程链已接入：有 lit consumer 时请求 AO，空场景/无 consumer 时 off，Dense/Binned/overflow 共用当前帧 packed buffer；旧 GTAO/SSGI shader、公开配置和虚假 AO debug 已从运行代码移除。**not adopted**：当前机器未取得 WebGPU adapter，真实 GPU 数值与 producer→consumer 核对仍缺失；directional/bent 未实现。
- **C0–C3 已落实的映射**：`GTAOUpdateConstants`/`ScreenSpaceToViewSpaceDepth` → `packXeGtaoPreparation` 与共享 WGSL uniform；EEngine reverse-Z 的 `projection[10]/[14]` 和 jittered `projection[8]/[9]` 显式换算。`CSGenerateNormals`/`ComputeViewspaceNormal` → `generate_normals`（8×8、四邻斜率边缘选择、R11G11B10 UNORM→`r32uint`）。`PrefilterDepths16x16`/`DepthMIPFilter` → `prefilter`（8×8 线程覆盖 16×16）与 `reduce_mip`（同一 max-depth/falloff 权重）。五级 `r32float` 使用独立瞬态工作纹理；四个 storage 输出的设备用首轮 0–3 加后续 4，只有两个输出的设备用首轮 0–1 加逐级过滤 2–4，均在同一 FrameGraph 命令流中。奇数尺寸的工作纹理保留完整 16×16 tile 的 clamped 填充区，后续级别不提前裁掉组内边缘值；有效像素仍由原 viewport 决定。这是 WebGPU 调度/布局改写。四个 WGSL 入口已通过本仓库 Naga 校验器，局部 CPU oracle 已核对 reverse-Z/法线/奇数尺寸两种拆分；真实 GPU 执行仍未核对，不能据此宣称完整 port。
- **C4 已落实的映射**：`XeGTAO.h::HilbertIndex`/`vaGTAO.hlsl::SpatioTemporalNoise` → 设备期 64×64 `r32uint` LUT 与 WGSL R2/`288×NoiseIndex`（无可靠时间累计默认 0）；`LoadNormal` → 私有 R11G11B10 解码；`XeGTAO_MainPass` → 独立五级点取样、FP32 深度偏置、source horizon 双侧积分、falloff/薄遮挡条件、角度近似和 visibility floor；`XeGTAO_PackEdges`/`XeGTAO_OutputWorkingTerm` → 独立 `r8unorm` packed edge 与 8-bit scalar working term，写入前按源 `+0.5` 量化，C5 用 `round(load×255)` 还原字节。High=3×双向3步，Medium=2×双向2步；尚无 bent/directional。当前选中 FP32 working depth + 独立法线，未启用 FP16 偏置/就地法线；默认 tuned 值和合法动态 override 不额外生成 PSO。五级独立纹理、source point-clamp mip footprint 与两张 `r8unorm` working surfaces 是 WebGPU 物理布局改写。C8 发现并修正奇数 viewport 原先用 ceil mip extent 取样的偏差：只让 padded tile scratch 参与 reduction，Main 按上游纹理的 floor-halved 真实 mip 尺寸定位点取样。两档 WGSL 的先前版本已通过 Naga；局部 CPU oracle 覆盖 Hilbert/R2、平面、接触墙角、薄遮挡、边缘与编码；真实 GPU 数值核对待可用 adapter，采用状态不变。

| 固定源函数/阶段 | 拟本地产物/阶段 | 输入→输出、关键不变量及条件 |
| --- | --- | --- |
| `XeGTAO.h::GTAOUpdateConstants`、`XeGTAO_ScreenSpaceToViewSpaceDepth` | reverse-Z Xe 常量和投影 oracle | reverse-Z raw depth + projection + internal size + world radius → view-depth/NDCToView 常量；finite/infinite far、单位、背景/Y 方向核对 |
| `XeGTAO_ComputeViewspaceNormal`、`vaGTAO.hlsl::CSGenerateNormals` | AO 私有 view-space normal | raw depth 四邻/edge → 几何尺度 normal；外部 screen normal 是源可选输入，depth-normal 默认可独立 pass；不要求 Surface materialized normal |
| `XeGTAO_PrefilterDepths16x16`、`XeGTAO_DepthMIPFilter` | 五级 weighted view-depth mip | raw depth → mip0–4；最远深度参考、半径/falloff 权重、16×16/8×8 workgroup；不能用 EEngine min/max HZB 冒充 |
| `SpatioTemporalNoise`、`XeGTAO_MainPass` | horizon MainPass → raw AO/edges | view depth + normal + Hilbert/R2 + source tuned constants → 双侧 horizon 积分、mip LOD、near-field/thin occluder、2-bit/edge；High 3×双向 3 steps，Medium 2×双向 2 steps；没有可靠时间累计时 NoiseIndex=0 |
| `XE_GTAO_COMPUTE_BENT_NORMALS`、`XeGTAO_EncodeVisibilityBentNormal` | directional quality profile | 同一积分的 bent direction + scalar visibility → packed directional term；不开启时只宣称 scalar profile，不能把 BSDF normal 当源 bent 输出 |
| `XeGTAO_Denoise`、`XeGTAO_Output`、`vaGTAO.cpp::Compute` | `shaders/xegtao_denoise.ts`、`render/ao/XeGtaoDenoisePass.ts` → packed `indirect-visibility` | raw AO/edges → point clamp 的中心/四邻/四对角、对称边缘和 leak、`DenoiseBlurBeta`（非末遍 beta/5）、独立 ping-pong、末遍 1.5 scale → GPU 连续四像素/u32 打包；剩余字节为 255；`max(1,DenoisePasses)`，默认 1 |
| 同帧 AO 间接消费（本地组合政策） | `FrameProgramLowering.ts` → `SurfaceMaterialPass.ts` → `surface_material_kernel.ts` | lit consumer 触发 High scalar；Dense/Binned/overflow 共用 read-only AO storage；`min(materialAO, Xe scalar)` 仅作用于 sky diffuse、Filament cone/cap env specular 与 coat base/lobe；direct/Sun/emissive 不乘 AO；off 无绑定 |

- **Retained defaults and branches**：固定源 `XeGTAO.h` tuned 默认值 radius multiplier `1.457`、falloff `0.615`、distribution power `2`、thin occluder compensation `0`、final value power `2.2`、MIP offset `3.30`、working term scale `1.5`。`XE_GTAO_FP32_DEPTHS`/FP16 偏置、独立法线/`GENERATE_NORMALS_INPLACE`、scalar/bent、denoise pass count 与 temporal noise 条件要按选中 profile 明示。上游 README 的 4K/1080p 毫秒数及 bent 增量只是原生 GPU 测量，不是 WebGPU/EEngine 预算。
- **WebGPU differences**：HLSL→WGSL，reverse-Z 常量、point-clamp gather/LOD、纹理格式和有限 binding 按设备核对；原生单 dispatch 五 storage mip 若不能合法绑定，按可用 storage texture 数分批用相同 filter 产后续 mip，并核对中间量化。最宽 Surface 已有 16 sampled/15 storage，最终 AO 可打包进第 16 个 read-only storage buffer；这是 EEngine 物理编码，不改 Xe 积分。既不预设 float32-filterable、subgroup、bindless，也不引入当前帧 CPU 回读或第二 submit。
- **能量/降级/lifecycle**：XeGTAO 本身输出 near-field indirect visibility，glTF 材质 AO 与之合成是明确标为本地的 policy；VSM direct、未来 GI/SSSR 已遮蔽 radiance 不重复计能。关闭 AO/无 lit consumer/空场景时 Graph 裁剪工作链并使用中性 visibility。Resize/device loss 重建同帧 scratch 与 device-local LUT/pipeline；未能合法保留完整选中 profile 时明确具名缺口/方案，不把近似算法登记为 XeGTAO adopted。
- **C8 模块检查（2026-09-27）**：typecheck、正式 build、test 构建、15 个 Frame Program/Surface/frequency targeted tests、reverse-Z/法线/weighted mip 与 split schedule、High/Medium horizon 和 donor gather/denoise/跨行 pack 的局部 CPU oracle 已通过；最宽绑定核为 16 sampled/16 storage。原有 Surface contract test 的五字段假设更新为七字段及 AO 中性缺省。旧 Naga WASI 不支持 Surface 所需 `unrestricted_pointer_parameters`，headless 浏览器未取得 WebGPU adapter，故没有真实 GPU 数值和画质结论。
- **来源状态提升条件**：固定源函数/阶段逐项核对、WGSL/CPU oracle（投影、法线、mip、horizon、denoise/packing）与新主链真实 GPU producer→Surface 间接 consumer 证据全部齐备，才对**实际完成的 profile**改变 `not adopted`；typecheck/build 或旧 GTAO 记录本身不能晋级。正式 browser matrix、画质和 P50/P95 留整链阶段。

### R06 · FidelityFX SSSR + Reflections Denoiser：首选反射链

- **Upstream / Revision**：[GPUOpen-LibrariesAndSDKs/FidelityFX-SDK v1.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`。
- **Source**：[SSSR GPU 目录](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr)：`ffx_sssr_classify_tiles.h`、`ffx_sssr_intersect.h`、depth downsample、prepare blue noise/indirect args、common/callbacks；[Denoiser 目录](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser) 中 `ffx_denoiser_reflections_{reproject,prefilter,resolve_temporal,common,config}.h`。
- **Host 入口**：`sdk/src/components/sssr/ffx_sssr.cpp`、`samples/sssr/sssrrendermodule.cpp`。实施时连同常量、noise 资源、callbacks 和 host 排序对照，不能只抓两段 shader。
- **检查深度 / License**：已读所选 classify/intersect、反射降噪文件及 `sdk/LICENSE.txt`；该固定版本所选源 MIT。未构建上游样例。
- **Local owner / Adoption**：shading/reflections；所选SSSR1.5+Denoiser1.3 FP32 profile已完成生产Adapt，源码/独立数值和真实Native consumer证据见下文；不宣称整SDK框架或性能adoption。
- **Retained invariants**：基于 roughness/variance 的分类、samples-per-quad/copy flags、ray 与 denoiser tile 两类需求、noise 序列、层次遍历、hit validation、重投影/预滤波/时域 resolve。不得退化成全屏 ray march + 简单 mix 历史后称为 SSSR 移植完成。
- **WebGPU differences**：wave lane/quad 分组和 subgroup 大小显式适配；ray reservation/count 与 indirect 仍由 GPU 闭环。保持深度/法线/roughness/运动输入约定和 specular baseline replacement，资源绑定换成有界 WebGPU bindings。
- **Fallback / lifecycle**：屏幕外/无效 hit 回到环境或 probe；history 随曝光、尺寸、身份和相机切换失效；空 ray list 不执行昂贵 trace。
- **Local validation**：高/低粗糙度、屏幕边界、薄遮挡、揭露/运动下的分类和 hit/temporal 对照；看 ray count、denoiser count 与总成本，不仅 trace 耗时。
- **备用来源**：[旧独立 FidelityFX-SSSR](https://github.com/GPUOpen-Effects/FidelityFX-SSSR/tree/34dcacd1feefcfab2855b82e76c7d711f2020a75)，`34dcacd1feefcfab2855b82e76c7d711f2020a75`，MIT，已读 license/classify/intersect；不作为默认与 SDK 混合拼接。

#### SSSR 模块 Source Map（2026-10-15）

为[本模块设计](../design/eengine-sssr-2026-10.md)重取同一SDK commit，连读SSSR/Denoiser GPU主体、FP32分支及half packing、HLSL/GLSL callbacks、两组件host资源创建/派发排序、sample的IBL抑制与最终apply。选择SSSR1.5+Reflections Denoiser1.3 FP32 profile；未构建上游D3D工程。源根LICENSE.txt为MIT，`ffx_denoiser_reflections_common.h::ClipAABB`另含Playdead MIT notice，后续复制须一并保留。原件位于忽略的`.local/sssr-reference`，正式移植时保存实际引入文件与noise资产的来源/hash，不依赖此临时目录作为构建输入。

| 固定源入口（相对SDK根） | 本地映射合同 / 必要保留与差异 |
|---|---|
| `gpu/sssr/ffx_sssr_depth_downsample.h`、`src/components/sssr/ffx_sssr.cpp`（GPU路径均在`sdk/include/FidelityFX/`下，host路径在`sdk/`下） | SSR私有R32F全尺寸mip0..6；nearest reverse-Z max不变，SPD换逐mip dispatch，NPOT按实际mip网格保守覆盖；不使用几何RG16F min/max |
| `gpu/sssr/ffx_sssr_classify_tiles.h::ClassifyTiles`、core `ffxRemapForWaveReduction` | 保roughness/variance/mirror、sample/copy、ray和tile需求；portable64lane prefix与逻辑quad，8B完整linear pixel ray记录；统一half α替代classify float/trace R8不一致；非选lobe最终由Native原IBL保留，但non-glossy环境仍完整写raw给denoiser halo，按本地oct环境LOD映射；指定base无效时提升无人覆盖的eligible像素 |
| `gpu/sssr/ffx_sssr_prepare_blue_noise_texture.h`、`src/components/sssr/samplerBlueNoiseErrorDistribution_128x128_OptimizedFor_2d2d2d2d_1spp.cpp` | 原Sobol/scrambling与golden-ratio相位，128²RG8输出；不上传该profile未读取的ranking表，不hash替代 |
| `gpu/sssr/ffx_sssr_prepare_indirect_args.h`、`ffx_sssr_intersect.h::{SampleGGXVNDF,FFX_SSSR_HierarchicalRaymarch,FFX_SSSR_ValidateHit,Intersect}` | 保完整VNDF/层次/validation/环境混合/copy；2D indirect与完整capacity，minTraversalOccupancy=0，预算退出不假造hit；source输出A为world ray length，本地分离R32F以保大场景单位范围，invalid miss为finite0 |
| `gpu/denoiser/ffx_denoiser_reflections_reproject.h` | 保surface+virtual-hit、9×9统计、候选选择/disocclusion、3×3搜索/2×2修复、样本/variance和tile average；实际Seed候选为uv-Seed.xy、前后帧各自inverse projection、SSR自己历史及GPU曝光；不完整候选进入per-tap repair，共享halo复用前统一barrier |
| `gpu/denoiser/ffx_denoiser_reflections_{prefilter,resolve_temporal}.h` | 保中心+15 Halton邻域与全部权重，完整temporal统计/clip/outlier/样本数/variance/dark；FP32计算，共享内存由源half pack改F32以保HDR中间累加范围，明确增加shared工作集；非简单blur+mix |
| `gpu/denoiser/ffx_denoiser_reflections_{common,config,callbacks_hlsl,callbacks_glsl}.h`、`src/components/denoiser/ffx_denoiser.cpp` | 明确quantization/filter/resource roles；RG16F合并variance/samplecount且dark仍保samplecount，RGBA16F average替源R11G11B10；radiance纹理工作域Rec2020 half、load/store callback转709 F32供原统计/clip，避免709 half缩窄HDR范围；GPU P与场景线性brightness阈值适配。inactive初始化/alias-after-history-read copy当前raw保halo，R32F bilinear手动4tap，不增float32-filterable依赖；prefilter depth sigma按metersPerWorldUnit换算 |
| `samples/sssr/shaders/sssr_apply_reflections.hlsl`、`samples/sssr/sssrrendermodule.cpp` | 参考incident radiance乘材质响应与关闭重复IBL的边界；本地用已有Native两lobe真实W/B作replacement，Rec709乘响应后转工作色域，不照抄sample的材质/IBL禁用方式 |

Local / Original：Native唯一winner/material求值、GPU radiometry、Seed、FrameGraph及队列事务是现有本地事实。32B条件sidecar、base/coat顺序工作与独立历史、baseline修正、有限物理profile发布及预算由EEngine定义，不冒称AMD提供。设计轮没有代码移植证据；后续SSR-1/SSR-2实施与验证记录如下。

SSR-1实施映射：`sssr_prepare`对应depth/noise/args，`sssr_classify`对应ClassifyTiles/remap/prefix，`sssr_intersect`对应VNDF/HierarchicalRaymarch/ValidateHit/Intersect，`sssr_reproject`、`sssr_prefilter`、`sssr_resolve_temporal`对应完整三阶段，`sssr_denoiser_common`保Gaussian、luminance/variance、Playdead ClipAABB，`sssr_common`适配颜色/曝光/receiver callback。共享statistics在本lobe未派发tile没有writer，prefilter对非eligible halo邻居按源语义用variance0，避免串入另一lobe/旧帧scratch；其颜色/几何仍保留。`SssrRuntime`是本地队列/资源/历史owner；`SssrAbi`与`sssr_composite`定义本地32B record和两lobe响应替换。未移植D3D/Vulkan框架、SPD跨组锁、wave occupancy或源15/14bit坐标packing，改为完整有界WebGPU执行，不删必要算法分支。

正式source manifest位于`render/assets/sssr/source.json`，记录同一revision的具体文件/完整SHA256。固定noise为小端u32 Sobol65536项+scrambling131072项，786432B，SHA256 `11b613c467f85e4ad558dc7d3e5b046f0fc3207c607dbb289623fdff922cf612`；源CPP SHA256 `0fd62a8f00e6e59b8c9aa8c2b4236eb361fdd2deda6f3ddf4be74c5de59623bc`。AMD LICENSE与Playdead NOTICE入库，完整许可也保在生成WGSL字符串内。临时donor目录不参与build。

Adapt验证：`sssr-algorithm`真实GPU闭包与独立CPU期望覆盖VNDF/NPOT/hit validation、三阶段数值/历史修复、双lobe/HDR/曝光、二维容量及submit/abort/退休，结果见[SSR-1记录](../implementation/eengine-sssr-execution-2026-10.md#4-ssr-1-实施与逐项复核2026-10-15)。SSR-2再用`sssr-production`接真实Renderer Native dense/compact、ordinary/Product/MASK、authored/physical IBL、Seed/GPU曝光及Sky/Aerial/Native/FSR/bypass完整消费者；独立核对两lobe baseline replacement、四debug、移动亮物体及abort/resize/recovery，1080p实际分配和工作有界，结果/原失败只读[SSR-2记录](../implementation/eengine-sssr-execution-2026-10.md#5-ssr-2-生产接入与逐项复核2026-10-15)。据此仅提升所选profile的生产Adapt；没有构建上游D3D样例、GTX1650Ti资格或速度优于原路径的结论。


2026-10-30 观察扩展（Local integration，不提升 source adoption）：固定 R06 的 10 个 core 文件重新取回并逐项核对 manifest SHA；另核 sample .cpp/.h 默认值。`SssrDebug` 增加既有 statistics/receiver 的 samples、variance、normal/roughness；`sssr_classify` / `sssr_reproject` 向按需 4P buffer 写真实分类及最终拒绝/接受原因。只观察现有分支，不改 ray/候选/clip 数学。显示辐射时反曝光、Rec2020→Rec709 和 c/(1+c) 为本地诊断映射，不是 AMD production 算法；正常 radiance/history 不变。Classify 最大 storage buffers 从 6 到 7，创建前 capability 检查同步。参考、结果和尚未执行的候选重构只见[画质/成本评审](../performance/2026-10-30-sssr-quality-cost-review.md)，不是新的 authority。固定源默认 varianceThreshold=0、local 对 miss length=0 和 distance>0 候选门槛的差异均在评审内明确，不据旧 oracle 通过外推整场景质量。

### R06 后续重构映射（2026-10-30，SR1/SR2/SR3已实施）

当前目标转至[SSSR重构设计](../design/eengine-sssr-reconstruction-2026-10.md)与[执行](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。固定donor与MIT/Playdead许可证不变；原移植、失败与数值记录不追认为新闭包通过。与附件分析结合的事实及新鲜诊断见[质量/成本评审](../performance/2026-10-30-sssr-quality-cost-review.md)。

| Original source | 本地owner/产品/consumer | 保留 / 明确变更 |
|---|---|---|
| `ffx_sssr_intersect.h::Intersect` → `ffx_denoiser_reflections_reproject.h::PickReprojection` | Intersect的R32F endpoint length → Reproject候选 | 拆confidence与finite length；替换旧finite0/positive-distance防护适配，有限endpoint独立于命中radiance资格，invalid=-1；保源两候选与全部几何/辐射拒绝/repair，不假造hit |
| reflections Reproject / Resolve的9×9 Gaussian及history callbacks | invocation-local candidate资格/值获取、workgroup协作moments → 三阶段历史 | 保81权重、F32、一/二阶矩、3×3/2×2、15邻居和clip；优化获取时机与shared生命周期，不减footprint或新增history |
| SSSR Classify的variance/wave prefix、sample的可调VarianceThreshold | settings → Classify → bounded queues/indirect | 新Balanced初始threshold=.0016是Local profile选择，源sample默认0；保mirror/边界/copy。subgroup压缩不假设quad映射或wave64；portable同owner保相同工作 |
| EEngine Native publication / energy / GPU frame transaction | capability → partitioned receiver → demanded lobes → fused finish | Local集成：24/32B按需receiver、独立base/coat、CompositeAndSnapshot；不是AMD框架源码移植。不增材质求值/GBuffer/submit/CPU visible loop |

本轮明确不默认移植occupancy4提前退出、half-packed shared或跨组spin SPD：前者改变采样结果，后两者分别受现有宽HDR与WebGPU调度语义约束；保occupancy0、F32 shared及逐mip深度。source-supported profile变化、数学执行重排和本地集成分别验证。

SR1实际切换：Intersect/R32F length的confidence独立资格、invalid=-1/zero有效；Reproject拆geometry/radiance/statistics并缓存逐tap repair mask；Reproject/Resolve按N做完整协作或稀疏标量矩，4KiB halo复用、256B demand、uniform barriers。固定donor的候选/search/repair/15-neighbor/双clip及Rec709 F32数学保留。32项algorithm和25项production GPU闭包支持本单元生产Adapt；6帧离开旧断言原失败、独立源Resolve核对及11帧原界收敛见[SR1执行记录](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)。不提升后续profile/receiver/subgroup/finish的adoption，不宣称稳态画质或性能目标已完成。

SR2实际映射：SDK Classify的VarianceThreshold常量由`ScreenSpaceReflectionsSettings`→physical.y→Classify消费；.0016默认是Local profile取舍，源sample仍0，High4 samples与全部增发/copy条件保留。NativeScene的immutable coat证明→off/base/base-coat→Native平面writer→SSSR按需L历史/正常能量与debug为Local integration，非AMD框架移植；normal/alpha/响应/基线精度未降。33项algorithm、26项production及真实ordinary/Product base-only→dual abort/retry支持该闭包生产Adapt。实际源差异、池容量与产品范围、原失败只读同一执行记录，不从小夹具ray下降外推整体净提速。

SR3实际映射：`ffx_sssr_classify_tiles.h::ClassifyTiles`的wave prefix/count/reservation→`sssrClassifyWgsl(device.features.has("subgroups"))`，以WGSL subgroupExclusiveAdd/Add/Elect/BroadcastFirst忠实保留bounded compaction数学；quad交换仍显式屏幕坐标/workgroup memory，不继承wave lane xor布局假设。Portable同owner保等语义。`SSSR_FINISH_WGSL`在两个lobe完成旧geometry读取后融合本地baseline replacement与normal/depth快照，不归为AMD内核。`SssrDebug`三种按需capture/长度视图为Local观察，没有新算法或history。

SR3真实展厅拒绝了SR1的全候选repair-mask预计算与大candidate坐标/权重缓存；现在仅保存普通mask/插值guide，最终选中候选才计算四tap repair统计资格，坐标/权重从UV重建。完整9×9协作矩的两组水平累计使用显式vec3，数学/求和顺序不变。34项algorithm与28项真实production GPU（含subgroup准确ray/copy/tile单writer、全部三种新debug、fused HDR/geometry、base-only、事务及真实SCGI/VSM/AO/FSR3组合）支持这个新执行Adapt。未取得ISA，不宣称测得spill数量。最终画质、热降频背景与真实成本只读重构执行，不把源名称或测试通过当作性能证明。

### SSSR V4 Fixed-Rate（2026-11-05，替换上面的历史三阶段生产合同）

当前authority：[设计](../design/eengine-sssr-v4-fixed-rate-2026-11.md) / [执行](../implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md)。AMD固定revision `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` / MIT不变，本轮重新取回核对`ffx_sssr_intersect.h`与`ffx_denoiser_reflections_reproject.h`真实源码；manifest保留原始文件hash用于追溯。

| Original Source / 分类 | 本地 owner → 产品 → consumer | 保留与变化 |
| --- | --- | --- |
| AMD `ffx_sssr_intersect.h::{SampleGGXVNDF, FFX_SSSR_HierarchicalRaymarch, FFX_SSSR_ValidateHit, Intersect}`，保留移植内核 | `sssr_intersect.ts` → rate raw/confidence + R32F endpoint → V4 temporal | VNDF、Hi-Z推进、自命中/背面/边缘/thickness、NPOT depth、miss环境、confidence/endpoint独立资格不删；输入由精确全率WorkSurface pixel取得，输出改工作域，旧quad copy已退休 |
| AMD `ffx_sssr_prepare_blue_noise_texture.h`与固定noise资产，保留移植 | `sssr_prepare.ts` / noise table → Intersect | Sobol/scrambling、golden-ratio phase、128²RG8不变；indirect改为实际work rays的12B二维dispatch |
| AMD Classify prefix/reservation，保留压缩primitive；完整Classify profile退休 | `sssr_classify.ts` → bounded ray queue → Intersect | 可选subgroups与portable64lane前缀保留；移除variance增发、mirror/balanced四像素copy，固定每eligible工作像素一ray，无adaptive/例外队列 |
| AMD reflections Reproject/Prefilter/Resolve，生产profile退休 | 文件直接删除 | 不继续宣称完整denoiser Adapt；旧source/oracle数值只供Git/历史记录，不把新小核称为旧算法同值 |
| Wicked Engine `d2fa9019e315ba69f20a3330a59036ddb45d0120` / MIT，Source-reviewed reference only | 实际研究 `shaders/ssr_raytraceCS.hlsl`、`ssr_temporalCS.hlsl`、`ssr_upsampleCS.hlsl` | 比较half domain、motion/virtual候选和重建数据流；cheap/expensive ray分类、variance驱动半径违反本轮固定预算，未复制/移植其完整profile |
| Local V4 | `sssr_work_prepare` →24B双缓冲几何映射；`sssr_temporal` →rate temporal/statistics；`sssr_spatial` →rate history；`sssr_composite` →full HDR | 精确Native Identity借读、Seed.xy方向/Seed.z预期深度、GPU exposure、固定9tap/4tap重建、Native baseline once；全部为本地算法与接线，不归为AMD/Wicked完整降噪adoption |

独立GPU oracle保留VNDF/Hi-Z/ValidateHit/endpoint旧语义，新增奇数工作域、固定SPP、非恒定信号重建能量、身份拒绝、曝光与切档abort；生产Oracle覆盖Native普通/Product/MASK与多lobe、motion/departure、device loss和组合。最终结果、失败分类和全Dungeon净成本只读V4执行记录；通过不代表源denoiser数值等价或无热降频的普适速度资格。

## 4. Virtual Shadow 与世界 GI

### VSM V4 Design Source Map（2026-10-10，reference only）

R0为[VSM V4 设计](../design/eengine-v4-vsm-2026-10.md)重新核对固定源码，没有实施生产或提升R07 adoption。后续用户授权R1的本地实现记录如下；旧Module E只用于追溯，目标和状态分别见设计和[执行计划](../implementation/eengine-v4-vsm-execution-2026-10.md)。Minimal GPU Work仍暂停。

Reference：Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae`，Apache-2.0；从GitHub重取 `src/rendering/virtual_shadow_maps` 的页面标记、free/allocate、wrapped/invalidate、dirty commit、directional/shared caster、dirty HIZ、`vsm.inl`/`vsm_state.hpp`，并核对 `src/shader_lib/vsm_util.glsl`、`vsm_sampling.hlsl`、`src/shader_shared/vsm_shared.inl` 和根LICENSE。忽略目录 `.local/validation/vsm-v4-design/reference` 保存原件与SHA256 manifest。`allocate_pages.hlsl` SHA256为 `e135e9a9afe29a9cb71bb26811d7cb63b7d888f3a318b0fc595f52e3d1fdccad`，`find_free_pages.glsl`为 `9100fe0320a70154c98550ac222e81c4a7d95a685ad580ec7750747458adb2d4`。

| 固定源hot path | 本地设计决策 / 差异 |
|---|---|
| `mark_required_pages.hlsl::main`先atomic标记页，first request才append；`vsm_util.glsl::clip_info_from_uvs`与wrapped coordinates | 参考预去重与共同页寻址；本地完整bitset+prefix消除receiver前缀截断，不复制wave-first-lane或footprint输入假设 |
| `find_free_pages.glsl::main`扫描physical slots，`allocate_pages.hlsl::main`使用free/not-visited列表维护正反映射 | 参考分阶段slot选择；本地分离frame serial/content epoch并先touch全部需求，不复制64-bit meta、wave32或容量截断 |
| `free_wrapped_pages.hlsl::main`、`invalidate_pages.hlsl::main`及`vsm.inl::get_vsm_projections` | 参考世界页网格滚动与边缘撤销；本地固定epoch内depth anchor/range，cast/coverage/resident-cut与abort事务另有真实owner |
| `clear_dirty_bit.glsl::main`按page request清dirty | 参考逐页完成；本地还核验Geometry/pair/native partition成功，0caster空页可以ready，partial不能发布 |
| `cull_and_draw_directional_pages.hlsl` task/mesh entry、shared `generic_vsm_mesh`、fragment atomicMin和dirty HIZ | 拒绝直接搬DispatchMesh/Daxa/virtual-screen atomic depth；复用本地native hardware atlas、exact R8 coverage/cutoff，compact explicit/implicit pairing为Original |
| `src/rendering/tasks/shade_opaque.hlsl::get_vsm_shadow/vsm_shadow_test`、`vsm_util.glsl` | 固定revision的directional consumer实际在shade_opaque，按每页camera position row重建深度；`vsm_sampling.hlsl`主要Point/Spot，不能冒称Sun入口。参考保存投影身份的必要性；本地固定epoch depth/gutter/ready/coarse合同独立验证，不复制forward min-depth或mask mip2/cutoff0.5 |

Local：既有ShadowGeometryWork、Scene/source ABI、native OPAQUE/MASK与Physical Sun。R1本地实现完整world key、稳定reverse-Z、affine AABB support、GPU两级归约与submit事务；完整Bistro源已恢复并真实重cook，结果只读VSM执行计划。R2再次核读上述固定revision的mark_required_pages、find_free_pages、allocate_pages、clear_dirty_bit与Apache-2.0 LICENSE，参考标记→slot列表→正反映射→逐页清dirty的责任拆分，未复制源代码。

Adapt / Original：本地 `vsm_receiver_demand`/`vsm_demand_scan` 用完整bitset+portable64lane两级prefix；`vsm_allocate_pages`先touch全部requested，以submitted frame serial回收无人需求dirty/clean slot，coarse/fine各自free优先；`vsm_page_commit`消费真实native partition诊断与caster失败并核full key/reverse owner。原子切换VsmResources、FrameGraph、Surface query和诊断，删除锁与无consumer的dirty bitset。本地coarse保留/guard方案独立于donor：fine128窗口滚动最多5×5交集、8×8 coarse地址环、high最多150/bounded100预留；拒绝4×4别名，不修改fine投影。R2出口时Bistro仍被旧global caster容量阻断。R3再次核读directional/shared task/mesh/fragment hot path：参考meshlet页裁剪和阶段责任，不复制wave32/DispatchMesh/Daxa指针/dirty-HIZ后端。Original：GpuVsmPairAbi、ShadowMeshletBounds、实际dirty列表扫描/16B紧致pair、GPU explicit/implicit选择、native W_partition×D draw、unique page completion和gutter/clear0规则；ordinary/Product真实source、失败/abort/退休全部同步切换。显式/隐式MASK/depth同数学、独立affine边界、partial poison、真实Renderer链与完整Bistro895ready已有GPU证据，原C65536也能恢复页面；成本范围与未验收项只读执行计划。没有Timberdoodle完整port/adoption或性能提升声明，R07保持not adopted。

Reference reuse：Native `GltfImporter.cpp::InstanceShadowFlags`复用项目已固定的cgltf `jsmn_parse`/`cgltf_decode_string`/`cgltf_skip_json`读取root extras，没有新增JSON parser donor或复制VSM算法。来源文件`<upstream-source-root>/MiniEngine/ThirdParty/cgltf/cgltf.h`，SHA256 `123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7`；沿用既有cgltf MIT许可和native CMake来源，node默认/显式关闭policy由本地`InstanceShadowSemantics`定义，fresh Native cook与TS解析合同核对。

### R07 · Timberdoodle：VSM 页面算法候选，执行后端必须重做

- **Upstream / Revision**：[Ipotrick/Timberdoodle](https://github.com/Ipotrick/Timberdoodle/tree/1987cf3b8ddda42585d2470bb5806efbc96c6cae)，`1987cf3b8ddda42585d2470bb5806efbc96c6cae`。
- **Source**：[virtual_shadow_maps](https://github.com/Ipotrick/Timberdoodle/tree/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/rendering/virtual_shadow_maps)：`mark_required_pages.hlsl`、`allocate_pages.hlsl`、`invalidate_pages.hlsl`、`free_wrapped_pages.hlsl`、`force_always_resident_pages.hlsl`、`find_free_pages.glsl`、`clear_pages.hlsl`、`clear_dirty_bit.glsl`、`gen_dirty_bit_hiz.hlsl`、`vsm_state.hpp`、`vsm.inl`；采样入口 `src/shader_lib/vsm_sampling.hlsl`。
- **已读关键链**：`vsm.inl`、需求标记/分配、`cull_and_draw_directional_pages.hlsl`。后者实际使用 amplification shader、`DispatchMesh`/mesh shader 与 Daxa 指针风格资源访问。不是拿到 WGSL 翻译即可运行。
- **License**：Apache-2.0，根 LICENSE 已读。
- **Local owner / Adoption**：shading/visibility/virtual-assets；not adopted，需先证明页执行模型。
- **Retained invariants**：完整的 receiver demand → residency/allocation → dirty/invalidation → rendering → sampling 闭环；缓存重用和移动 clipmap/页失效；缺页处理必须与采样保持一致。不能只移植 page table 却宣称 VSM 完成。
- **WebGPU differences**：选中的页面管理算法保持语义；几何发射后端替换为现有 GPU hierarchy + 有界 hardware indirect raster。页批次、viewport/atlas 映射和绑定成本需实测；不用 CPU 获取当前活跃页数后逐页扫描 caster。
- **Fallback / lifecycle**：旧 CSM 仅供离线对照，不进入 Next production fallback；VSM 未完成时允许暂时无影。物理页更新、sun/geometry 变化与 history 的失效范围需连通，缺页采样有明确行为。
- **Local validation**：移动相机/光源、屏幕外 caster、页溢出/回收；同时看 dirty-page 数、caster work 和实际命令开销。本轮未证明可在目标设备上高效执行。

### R08 · Atlas：DDGI 与软件 BVH 主候选

本节标题与选型是历史研究记录。2026-10-17世界GI已选SCGI，Atlas不再是主候选或待施工方向；保留原source pin/研究深度，不追认为adoption。

- **Upstream / Revision**：[tippesi/Atlas-Engine](https://github.com/tippesi/Atlas-Engine/tree/76e4916e55706c0f6eac971d17d65bd8feacf70e)，`76e4916e55706c0f6eac971d17d65bd8feacf70e`。
- **Source**：[DDGI shaders](https://github.com/tippesi/Atlas-Engine/tree/76e4916e55706c0f6eac971d17d65bd8feacf70e/data/shader/ddgi)：`rayGen.csh`、`rayHit.csh`、`probeUpdate.csh`、`probeState.csh`、`copyEdge.csh`、`ddgi.hsh`；host `src/engine/renderer/DDGIRenderer.cpp` 的 `TraceAndUpdateProbes`；`data/shader/raytracer/bvh.hsh` 的软件 `HitClosest` 路径。
- **检查深度**：已读上述 host、probe update/state/query 和 BVH；BVH 源确有 `#ifndef AE_HARDWARE_RAYTRACING` 软件分支，不是只有硬件 ray query 的包装。
- **License**：根 `LICENSE.md` MIT，已读。DDGI 源引用论文并注明 WickedEngine inspiration；正式复制前追溯具体派生函数/第三方 notice，根许可证不是全部来源已经核清的证明。
- **Local owner / Adoption**：shading/virtual-assets；not adopted，优先做世界场切片调查。
- **Retained invariants**：radiance 与 distance 样本、hysteresis、距离统计与 Chebyshev 遮挡权重、backface/状态、边缘复制、级联/空间查询的相互关系；若选择 relocation/classification profile，必须逐项对照其完整实现，不以名词替代源码。
- **WebGPU differences**：GLSL → WGSL；非一致纹理访问和 native 绑定不能直接搬。用户已选择首版动态几何与动态光源：必须对照动态结构 refit/rebuild、实例增删/变形、光源变化与 Probe 失效的完整链。ray producer 可以基于声明过的世界代理，不要求追踪所有 VG 微三角形，但代理生产/误差/动态更新是显式设计取舍，不能悄悄用 sky color 或静态烘焙填所有 probe 冒充动态 DDGI。
- **Fallback / lifecycle**：无有效 field 或低置信度时回到声明的 Sky/烘焙边界；相机移动、几何更新与 probe 状态按范围失效；GPU 时间预算限制更新速度。
- **Local validation**：角落漏光、墙后遮挡、移动光源、场边界与历史收敛；首先证明样本确实来自合法 producer，再评估规模和吞吐。

### R09 · Speedball：WebGPU DDGI 补充来源

以下为旧DDGI路线的研究背景，不替换当前SCGI authority，也不创建并行probe owner。

- **Upstream / Revision**：[cl0nazepamm/speedball](https://github.com/cl0nazepamm/speedball/tree/a997aee5b0791be61b49719377e811c41720df59)，`a997aee5b0791be61b49719377e811c41720df59`。不是演示站的 `norio/speedball-gi`。
- **Source**：[js/gi_probes.js](https://github.com/cl0nazepamm/speedball/blob/a997aee5b0791be61b49719377e811c41720df59/js/gi_probes.js)、`js/spectral_traverse.js`、`js/gi_budget.js`、`js/gi_oct.js`。已读 README/LICENSE 和大文件中 probe update、classification、variance/query、BVH 生命周期相关段落；**未逐行审计整份约 292k 字符实现**。
- **License**：根 MIT 已读；Three/three-mesh-bvh 等依赖按对应许可证追踪。
- **Local owner / Adoption**：shading/virtual-assets；not adopted，WebGPU 可行性补充，不替换 Atlas 调查或本地 Scene。
- **Retained invariants**：选中 probe 更新、距离可见性、backface 分类、预算与历史必须成链。文件开头 phase 注释和实现不完全同步：正文已有 `classifyKernel` 等逻辑，不能凭旧注释断言它缺 classification。
- **WebGPU differences**：支持 Three WebGPU/TSL 及另一后端不意味着可零成本移植到 EEngine。源码含依赖主线程/idle 的同步 BVH rebuild 路径，需要与 GPU-ready 资产/Worker 流程适配；先确认真正 GI traversal 的完整调用链，不能误用 `caustic_bvh.js` 当 GI 主 producer。
- **Fallback / lifecycle**：迁移候选必须保持更新预算与重建期间 field 有效性；禁止把闲时 rebuild 的暂停/卡顿悄悄带入场景 publication。首版动态 GI 已确认，仅能等待场景静止再更新的路径不足以满足该要求；保留其算法参考，执行与更新后端必须另行验证。
- **Local validation**：补完整 producer→probe update→shading consumer 映射后再做同一 GI 场景对照。本轮仅证明存在相关源实现，不宣称成熟度或大场景性能。

## 5. 物理环境与介质

### R10 · Takram：Physical Environment 的主要来源

- **Upstream / Revision**：[takram-design-engineering/three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)，`b012ad06d858fc035d88aacfd73f092f93c994e4`。用户展示链接是效果入口，真正主要代码在该仓库 atmosphere package。
- **Source**：[packages/atmosphere/src/webgpu](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4/packages/atmosphere/src/webgpu)：`AtmosphereLUTTexturesWebGPU.ts`、`AtmosphereLightNode.ts`、`multiscattering.ts`、`runtime.ts`、`AerialPerspectiveNode.ts`、`precompute.ts`、`common.ts`；`packages/atmosphere/WEBGPU.md`。
- **检查深度**：本轮读 WebGPU 说明、multiscattering 实现与 package LICENSE，核对关联入口。说明明确为 Bruneton 4D LUT 配合 Hillaire 高阶多重散射 LUT，以及避免精度问题的散射积分路径；实施时仍需完成各入口逐项映射。
- **License**：package LICENSE 包含 MIT 主体、Bruneton BSD 条件和 Hillaire notices。不能只写“整个算法 MIT”；复制所选代码时保留派生来源及相应条款。
- **Local owner / Adoption**：Environment & Media（路由 shading）；选定的无影 Non-Geospatial production profile 已接入 Sun、Sky、aerial 与单一 Renderer 路径。`tools/atmosphere-port/` 固定原始源码、SHA-256 和离线 TSL 依赖；四个 LUT 阶段生成于 `engine/src/shaders/atmosphere/lut.ts`，运行时由 `AtmosphereLutResources.ts` 拥有。场景原点映射至地表 6360 km，局部 Y 向上；Sun/Sky/aerial 共用环境参数和版本。正式 GPU 画质与 adoption 留到最终验收。
- **Non-Geospatial 强制范围**：以固定版本 `storybook-webgpu/src/atmosphere/NonGeospatial-Story.tsx` 为局部场景光照接入依据，原文件已归档到 `tools/atmosphere-port/upstream/`。不得在 EEngine 或迁移工具直接依赖 `@takram/*` npm 包；只移植核对后的源码和资源，Three 仅作离线 TSL 编译器。该示例实际接入 AtmosphereLight，并未接入 SkyNode/aerial；Phase 3 的 Sky/aerial 仍需独立闭环。逐入口映射与重现命令见 `tools/atmosphere-port/README.md`。
- **Retained invariants**：预计算/运行时参数一致，太阳透射、直射/间接散射和 aerial transport 在同一单位与空间下组合；所选 shadow-aware transport 不能省成单纯距离雾。光照与天空消费同一个环境状态。
- **WebGPU differences**：TSL → WGSL 或本地生成器；不引入 Three/R3F runtime。去地理接口不等于删除行星尺度、观察高度和大气几何模型；由 EEngine 约定世界长度与局部原点映射。
- **Fallback / lifecycle**：固定 Earth LUT 不因太阳或天空参数更新而重算；LUT profile 版本变更时整组替换，并在最后一次 frame 使用完成后退役旧组。Phase 3 使用显式零 shadow length，非零输入在 VSM 生产者接入前拒绝；不将未实现的阴影散射分支冒充完成。
- **Local validation**：固定太阳高度和观察高度下对照透射、天光与 aerial perspective；检查太阳方向/曝光/长度转换，而不只比较天空截图。
- **2026-10-28 太阳盘修复 / faithful port**：补齐同一 pin 的 `webgpu/SunNode.ts::setup`（平方弦长、0.004675 rad 半径、内侧 fwidth 抗锯齿）、`runtime.ts::getSolarLuminance`（太阳辐照度 / πr² 与太阳光度转换）、`SkyNode.ts::setup`（盘面 × 视线透射率 + 散射）→ `shaders/atmosphere/sun.ts`、`runtime.ts::atmosphere_sky_transport` → `PhysicalSkyPass` HDR → 既有 Rec.2020 / pre-exposure / temporal / display。原天空只返回散射并将 `t` 乘零，盘面贡献遗漏；现在背景消费同一环境太阳方向/辐照度。保留地球遮挡与大气外透射率 1。Adapt：TSL 反向 smoothstep 改成等价的正向补值以满足 WGSL；弦长阈值用离线 double 求值后存 f32，避免小角度 cos 相减精度损失；fwidth 在 discard 前求值。既有 sky scale 仅控制散射，太阳盘沿用直射辐照度。上游 `SkyEnvironmentNode` 显式 `showSun=false`，本地 IBL 同样只取间接天空，避免重复太阳能量。未加入月亮、星空或非零 shadow-length profile。
- **修复 Cost Card / focused GPU**：不增加资源、绑定、GPU working set、pass、dispatch、submit、atomics/barriers；恢复原本被零乘消除的视线透射 LUT sample（保守计每个天空片元新增 1 次双线性 2D 读取；硬件 cache 命中不作保证），新增平方弦长/导数/阈值与盘面乘加，工作域限现有天空 pass；ideal/expected/worst 分别为少量天空/常规可见天空/全天空同一有界逐像素工作，不声明净提速。`physical-sun-disk` 使用实际 production Pass/descriptor 与独立 CPU 角度/光度 oracle，在 NVIDIA Turing / Chrome 156 硬件通过角尺寸、彩色透射、抗锯齿、HDR/pre-exposure、零辐照度、sky scale、视线外、地球/场景遮挡、诊断隔离及大气外共 11 类检查；128² 窄视角 708 个盘面像素、108 个边缘像素，最大归一化误差 0.000726。`physical-sky-motion` 实际 LUT/IBL 路径与 11 项资源生命周期合同通过。完整 Bistro cooked 场景沿用 native temporal、固定曝光 5 与实际环境参数，朝向发布太阳方向可见盘面及光晕；设备监控未捕获错误/丢失计数均 0。此处仅证明修复局部正确性，不提升整体来源 adoption 或正式画质/性能等级。

### R11 · Adria：Froxel 局部介质候选

- **Upstream / Revision**：[mateeeeeee/Adria](https://github.com/mateeeeeee/Adria/tree/8b8b365e1307030481085dc3504ca8973ef79af2)，`8b8b365e1307030481085dc3504ca8973ef79af2`。
- **Source**：[VolumetricFog.hlsl](https://github.com/mateeeeeee/Adria/blob/8b8b365e1307030481085dc3504ca8973ef79af2/Assets/Shaders/Lighting/VolumetricFog.hlsl)，`LightInjectionCS`、`ScatteringIntegrationCS`；host `Source/Rendering/FogVolumesPass.cpp`。已读两份实现，包含 Texture3D history、注入/积分/合成生命周期。
- **License**：根 MIT 已读，选取代码时仍保留文件/依赖 notice。
- **Local owner / Adoption**：shading；not adopted，局部介质迁移候选。
- **Retained invariants**：密度/散射输入、光注入、时域重投影与路径积分的前后依赖；不能把体积介质简化成后处理颜色 lerp 仍保留原算法名称。
- **WebGPU differences**：HLSL 和 `ResourceDescriptorHeap` 换成明确有界 bindings；Froxel history 接 Temporal & Presentation，Local Volume/Particles 数据接本地场景。将输入扩成统一消光/散射系数属于明确扩展，不能宣称已完整复刻 Frostbite。
- **Fallback / lifecycle**：无介质返回零散射/单位透射；resize、相机与光源变化参与 history 失效。与大气分配路径区间，透明合成按实际深度处理。
- **Local validation**：均匀介质可解析积分对照、局部体积边界、运动历史和阴影中的光散射；验证关闭后的零成本产品裁剪。

## 6. Temporal 与频率分类

### R12 · FSR3 Upscaler：默认非神经重建候选

- **Upstream / Revision**：与 R06 相同的 [FidelityFX SDK v1.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`。
- **Source**：[fsr3upscaler GPU 目录](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/fsr3upscaler)，`ffx_fsr3upscaler_{prepare_inputs,prepare_reactivity,luma_pyramid,shading_change,shading_change_pyramid,accumulate,reproject,upsample,luma_instability,rcas}.h` 及其 common/callback 依赖；host `sdk/src/components/fsr3upscaler/ffx_fsr3upscaler.cpp`。
- **检查深度 / License**：固定 SDK v1.1.4 源子集、MIT `sdk/LICENSE.txt`、host 时序与资源 ABI 于 `tools/fsr3-port`。本地 `engine/src/render/passes/fsr3/` 实现所选 Upscaler 的 Prepare Inputs、Luma/Shading SPD、Shading Change、Prepare Reactivity、Luma Instability、Accumulate/Reproject/Upsample 与 RCAS，统一 FrameGraph 内执行。
- **Local owner / Adoption**：frame-runtime/shading；production implementation integrated。源码完整性、typecheck/build 和针对性测试完成；GPU 运行、视觉质量和正式 adoption 留到 Next Renderer 总体验收，不从编译结果推断。
- **Retained invariants**：所选版本的 motion/depth/exposure/jitter 约定、输入准备、reactivity/shading-change、重投影/累积/重建与稳定性处理。保留合法 profile 内全部必要阶段；可选 sharpening 等范围预先写清。不能替换成历史 mix + sharpen 仍称 FSR3。
- **WebGPU differences**：HLSL/GLSL callbacks 和 wave 操作改成 WGSL；资源/格式 limits 协商；Temporal Fabric 提供公共状态而不强行替换算法内部历史语义。这里选的是 **Upscaler，不包含 Frame Generation**。
- **Fallback / lifecycle**：当前生产路径只运行 FSR3；旧 analytic baseline 不再作为并行运行时后端。相机切换/明显 cut、分辨率与曝光变化使用 Temporal Fabric 有效性和 FSR3 自有 history 重置。FSR 不是 sparse/coarse shading 自动正确的保证，Visibility & Surface 必须提供合法输入与置信度。
- **Local validation**：静态细节、运动细边、遮挡揭露、透明/高亮、曝光和动态分辨率；用固定源输入/输出作对照，连同完整重建成本评估。

### R24 · Wicked Engine：Module D GPU histogram 自动曝光

- **检索与选择（2026-09-27）**：核对 Wicked 的完整 GPU histogram 主链、Godot `servers/rendering/renderer_rd/effects/luminance.cpp` / `shaders/effects/luminance_reduce.glsl`、Falcor `Source/RenderPasses/ToneMapper/*`，并用 [Alex Tardif histogram 文章](https://www.alextardif.com/HistogramLuminance.html)核对分箱、黑像素和时间适应。Godot/Falcor 的平均亮度或最高 mip log 平均易受极端构图影响，不选作 D 的完整 donor；文章是解释资料，不替代代码。以上仅是已核范围，不声称穷尽来源。
- **Upstream / Revision / License**：[turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264)，`0c97cfcdc2a146e12e31ef9464a7aece71706264`，根 `LICENSE.txt` 为 MIT（已读）。与 R23 共享同一 pin，但采用状态独立。已读以下固定源码入口；未构建/运行上游工程。
- **具体入口**：[`WickedEngine/shaders/luminancePass1CS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/luminancePass1CS.hlsl) `main`；[`luminancePass2CS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/luminancePass2CS.hlsl) `main`；[`WickedEngine/wiRenderer.cpp`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/wiRenderer.cpp) `CreateLuminanceResources`、`ComputeLuminance`，以及常量/offset 定义的 `ShaderInterop_Postprocess.h`。本地入口：`GpuRadiometryPass.ts` 的 histogram/adapt WGSL、`RadiometryContract.ts` 的 GPU 状态、`FrameProgramLowering.ts` 的生产边、`SurfacePresentPass.ts` 的显示消费。

| 固定源阶段/决策 | Module D 本地拟产物 | 保留条件与明确差异 |
| --- | --- | --- |
| `CreateLuminanceResources/ComputeLuminance` | `GpuRadiometryPass.ts` 双槽 adapted-exposure、Frame Program radiometry stage | 半分辨率采样、Pass1→Pass2→下帧资源生命周期；GPU work 同一 frame submit，无 CPU 曝光读回 |
| `luminancePass1CS::main` | `GpuRadiometryPass.ts` scene-linear HDR/`P_t` → 分组 histogram → 全局 bins | 低亮 bin 0、log2 区间截取、bin index `[1,N-1]`、组共享计数与全局 atomic 累计；WebGPU workgroup size/storage 限额调整 |
| `luminancePass2CS::main` | `GpuRadiometryPass.ts` bins + 上帧 adapted luminance → `E_t`；`GpuRadiometryOracle.ts` CPU 对照 | weighted bin-index reduction、排除 bin 0 的像素数、反 log、真实 delta-time 指数适应、key/adapted luminance、末尾清全部 bins；空图/NaN 正值守卫为本地 WebGPU 合同 |
| source Rec.709 `dot(color, 0.2127/0.7152/0.0722)` | linear Rec.2020 的 scene luminance meter | 源系数**不能**直接用于目标 Rec.2020 RGB；改为目标工作空间亮度系数或显式转换回源基底，是具名色彩空间适配。不能一面改系数一面称字节级原样移植 |

- **边界、fallback、adoption**：Wicked 返回 exposure 是 `eyeAdaptationKey/max(adaptedLuminance,epsilon)`；EEngine 将其作为 GPU `E_t`，并以已提交 `P_t` 预曝光，不照搬 Wicked 的 host 渲染架构。该条目最初未选入中心加权/percentile/高亮保护；2026-10-10 局部修复已用上文记录的本地 percentile/highlight/log-adaptation 替代旧归约。原两段 histogram/适应为 `traceable local port`：固定源分支已核对，CPU oracle 和独立 Chrome GPU 数值比对已通过，生产 FrameGraph 的 radiometry→Present 消费已在最小示例与 Dungeon 运行。正式曝光画质/性能矩阵后置。

### R25 · Filament：Module D Bloom、ColorGrading 与 GT7 显示映射

- **Upstream / Revision / License**：沿用 R03 [google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700) 固定 `41f996de8fcc2d6b60b73159aa1bc44a05a40700`，根 `LICENSE` Apache-2.0（已读）；本条的算法采用状态不继承 R03 PBR。已读所列具体源文件，未构建或运行上游工程。Godot fixed `6210a2fd88ed3f512b3093d0be74e2541f463b84`（MIT）tonemap shader 声明简化 AgX 近似，不作为完整 AgX 来源；Falcor fixed `759aad033ff610fb0d82c74f7e0a508d0096d5f2`（BSD）tone pass 仅作对照。
- **具体入口**：[`filament/src/PostProcessManager.cpp::bloom`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/PostProcessManager.cpp) 与 [`filament/src/materials/bloom/`](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/materials/bloom) 的 `bloomDownsample.mat`、`bloomDownsample2x.mat`、`bloomDownsample9.mat`、`bloomUpsample.mat`；[`filament/src/details/ColorGrading.cpp`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/details/ColorGrading.cpp) `hdrColorAt`/LUT 生成；[`filament/src/materials/colorGrading/colorGrading.fs`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/materials/colorGrading/colorGrading.fs) LUT sampling；[`filament/src/ToneMapper.cpp::GT7ToneMapper`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/ToneMapper.cpp)。源注释引用 SIGGRAPH 2025 *Driving Toward Reality: Physically Based Tone Mapping and Perceptual Fidelity in Gran Turismo 7*；论文全文本轮未独立取得，不记为已读论文。

| 固定源阶段/分支 | Module D 本地拟产物 | 保留的条件、输入输出及差异 |
| --- | --- | --- |
| `PostProcessManager::bloom` + 2×/9×/常规 downsample、upsample materials | `BloomPass.ts` output HDR → Bloom mip 链 → HDR 合成 | 选 High core、threshold on、flare/dirt off；保留奇偶尺寸 9/13 tap、kernel 权重、边界采样、层级合成；WebGPU physical pass 和纹理 usage 适配，关闭的可选效果不宣称已 port |
| `ColorGrading.cpp::hdrColorAt` 的 LogC、white balance、ASC CDL、contrast、vibrance、saturation、GT7 tone、gamut/OETF 与 LUT 生成 | `DisplayColorGrading.ts` 静态 SDR grade+tone+display LUT；`SurfacePresentPass.ts` 采样 | 源顺序保留；动态曝光在 LUT 采样前应用，不每帧重建 LUT。未选中的调整参数和自定义 LUT 不冒称已 port |
| `ToneMapper.cpp::GT7ToneMapper` | `DisplayColorGrading.ts` Rec.2020 工作 HDR → GT7 tone 数学 → SDR 与 extended HDR LUT | `Rec2020_to_ICtCp`、toe/shoulder、chroma scale、blend、SDR correction 与亮度上限；HDR 目标峰值为本地 1000-nit profile |
| `colorGrading.fs` LUT sampling 与 `ColorGrading.cpp::hdrColorAt` | `SurfacePresentPass.ts` SDR/HDR LUT consumer、opt-in HDR 宽范围输出适配 | 源 `hdrColorAt` 在 OETF 前 `saturate(v)` 到 `[0,1]`；它**不能原样用于 extended HDR**。HDR 采用 `DisplayColorGrading.ts` 具名本地 `rgba16float` LUT 和 linear Display-P3 输出，不声称 Filament 当前 SDR LUT 原样提供 HDR |

- **WebGPU / lifecycle / adoption**：静态 LUT 在 device 期建立，静态 grade 变化时更新；Bloom 是暂存 mip 链；SDR baseline 写 preferred canvas 格式；HDR opt-in 探测 `rgba16float`、`toneMapping: extended` 与 colorSpace，失败回退 SDR。选定 Bloom/grade/GT7 阶段已按固定源映射实现，并在 Chrome 的生产 Bloom→Present 链截图运行，CPU LogC/GT7/SDR-HDR LUT oracle 已通过；**当前仍为 provisional local integration**，待补更完整的源数值对照和 GPU 读回再提升为 `traceable local port`。HDR 分支未经 HDR 显示器验证，画质与显示性能声明留最终系统验收。

### R13 · FSR2：备选，不与 FSR3 内部阶段拼装

- **Upstream / Revision**：[GPUOpen-Effects/FidelityFX-FSR2](https://github.com/GPUOpen-Effects/FidelityFX-FSR2/tree/1680d1edd5c034f88ebbbb793d8b88f8842cf804)，`1680d1edd5c034f88ebbbb793d8b88f8842cf804`（2.2 来源）。
- **Source**：`src/ffx-fsr2-api/shaders/ffx_fsr2_{reconstruct_dilated_velocity_and_previous_depth,depth_clip,lock,accumulate,reproject,upsample,compute_luminance_pyramid,rcas}.h`。
- **License / 检查深度**：已读 LICENSE.txt，MIT 文本；GitHub 检测显示 NOASSERTION 不等于无许可。目录核对，不声称本轮读完所有 shader。
- **Local owner / Adoption**：frame-runtime/shading；not adopted，备选。若改选，完整采用该版本时序、锁与历史语义；不把 FSR2 的 lock 阶段机械套进 FSR3。
- **WebGPU / lifecycle / validation**：与 R12 相同的能力协商与重建输入要求；切换为独立 backend，做该版本自己的对照，不能继承另一版本的证据。

### R14 · FidelityFX VRS：仅作为频率分类来源

- **Upstream / Revision**：FidelityFX SDK v1.1.4，`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`。
- **Source**：[ffx_variable_shading.h](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/vrs/ffx_variable_shading.h)，已读；所选 SDK MIT 条款同 R06。
- **Local owner / Adoption**：shading；not adopted，有限算法参考。
- **Retained invariants**：如移植其对比度/运动分类，保留对应输入、阈值含义和输出区域语义；不等于所有材质可由 roughness 降频。
- **WebGPU differences**：上游输出 hardware VRS image，WebGPU 默认没有对应 shading-rate attachment。可采用分类数学，之后的 compute-work 生成与质量重建必须明确为本地新集成，不能标记为“完整 VRS 已迁移”。
- **Fallback / lifecycle**：full-rate 可作为合法计划；history 无效或高频边界不能只复制低频结果。
- **Local validation**：同时比较分类开销、总工作量与重建误差。该 donor 没有解决本引擎 adaptive compute shading 的完整正确性问题。

### R20 · Intel DeferredCoarsePixelShading：2×2 coarse/full 闭环候选，未采用

- **Upstream / Revision**：[GameTechDev/DeferredCoarsePixelShading](https://github.com/GameTechDev/DeferredCoarsePixelShading/tree/63ad5c1adafbfcc2869a200f50a5ea11f28b4887)，`63ad5c1adafbfcc2869a200f50a5ea11f28b4887`；仓库 `licence.txt` 为 Apache-2.0，`ComputeShaderTile.hlsl` 文件头保留 Intel 2017 版权/许可文字。本地仅在 ignored `.local/references/` 核读，不把下载文件当设计权威。
- **Source / entry points**：[ComputeShaderTile.hlsl](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl) 的 `ComputeSurfaceDataFromGBufferAllSamplesCPS`、`RequiresPerPixelShading`、`ComputeShaderTileCS`；`GBuffer.hlsl` 的 GBuffer surface 构造；`App.cpp` 的 host 调度。已读 shader 主链和 README，未运行 DX11 样例，也未逐项审完 host 状态生命周期。
- **源决策与阶段**：每个 2×2 block **先**取四个 GBuffer surface，再以首样本的 view-space 深度导数乘 `CPS_RATE * sqrt(2)` 比较其余深度差、以各通道法线差阈值 `sqrt(1/2) * π/180` 判定 full-rate；tile min/max 深度与 frustum 建局部光表；首样本总是着色，有风险时余下三样本各自着色（或组共享列表延迟补做），否则将首结果 splat 到其余样本；无光/无效样本有显式清零分支。不能只移植 `RequiresPerPixelShading` 而宣称完整 CPS。
- **历史本地映射 / 缺口**：上游的 GBuffer-first CPS 判据与 tile light-list 分支没有被冒称为 WebGPU port。2026-09-30 的本地快照曾采用具名的 **EEngine Signal-Rate Surface**：`SurfaceProbe` 在材质求值前发布 continuity/variation/risk，`SurfaceSampleAbi`/`SurfaceSignalPlan` 打包方向 signal rate，`SurfaceMaterialPass` 的 Work Builder/finalize/worker/Resolve 消费同一布局。该路径已由 V3 切断；它只保留 R20 所需的代表样本/覆盖不变量作为历史研究，producer、绑定和重建不构成当前目标；R20 仍 **not adopted**。
- **WebGPU 差异 / fallback**：上游是 DX11 flat MSAA UAV + group-shared 光表和 16-bit 坐标打包；本地只有 WebGPU 核心可用，VisibilityKey、GPU compact/indirect、LightCluster 与 radiance texture 需分别建立有界 ABI、overflow 与消费者。不能把 2×2 输出复制到不同 identity、alpha/遮挡揭露或高频区域；历史复用仍禁用至 Phase 3。
- **历史 WebGPU 集成修正（2026-10-01）**：当时的 `surface_material_evaluation`、`SurfaceSampleAbi`、`surface_sample_worker`、`SurfaceMaterialPass` 和 Resolve 组成了一个本地编译/绑定/调度快照。该快照已随 V3 删除，不是当前入口，也没有新增上游算法或改变 R20 源映射。
- **实际验证与缺口**：Surface signal/sample/投影梯度、容量 overflow、材质/Product ABI、Temporal 与 source-cleanup checks 已通过。用户硬件 Chrome 执行现有生产 GPU oracle，374 assertions 通过（full/quad/directional/mixed、各池 overflow、Coated/驻留/灯表/非法 key、奇数尾部/二维 indirect、独立 motion）；showcase 四组尺寸/相机采样取得有效 GPU timestamps，未出现 validation error 或 device loss。Node Dawn 复跑仍受宿主 `DXGI_ERROR_DRIVER_INTERNAL_ERROR` 阻断。完整跨设备 browser、normal/emissive/Coated 画质矩阵和固定条件 adaptive 对比仍缺；本地严格预算的 showcase 采样不证明减样本净收益，R20 继续 **not adopted**，不提升 adaptive performance claim。

### EEngine 本地条件 · 发布证明的单 texel unlit 纹理

- **检索范围与 donor 缺口**：R20 的分类发生在四份已重建 GBuffer 之后，不能在昂贵材质求值之前证明纹理常量；R14 读取上一帧亮度和 motion，输出硬件 VRS image，不提供 WebGPU compute shading 的同帧材质发布证明。两份固定 revision 的完整源入口如上，均未实现本条件。因此它是 **EEngine 本地精确条件**，不是 R20/R14 的完整或部分算法移植，也未以同名效果冒充。
- **历史入口、决策与依赖**：V3 切换前的 Surface 入口曾为 `SurfaceMaterialPass`、`surface_sample_work.ts`、`surface_sample_worker.ts` 和 `SurfaceSignalPlan.ts`；材质/纹理 publication 通过 ABI v7、residency revision 和 variation 区间进入 Probe。上述文件已从当前生产链删除，不能以该历史快照证明普通 PBR 的普遍收益。
- **fallback / 差异 / 验证**：缺 publication、normal/ORM/emissive/Coated 风险、shadow/AO/sky/IBL 或边界不满足预算时保持同架构 full-rate；tile pool 不足时整 tile fallback。正式画质、跨设备全帧性能和动态纹理源变更矩阵仍开放。

### EEngine 本地历史方案 · 独立 closure rate 与受限 sample 重建（2026-10-01，已从生产链删除）

本轮先重新核读 R20 固定 revision 的完整 `ComputeShaderTile.hlsl`，以及 Wicked `df44c3db4c4927492bc9c791eac715d98d7ed091`（MIT）的完整 `visibility_shadeCS.hlsl`、Forge `cd5046893faba2dc7869243873bf01f02a6f0df9`（Apache-2.0）的 `VisibilityBufferShadingUtilities.h.fsl`；GitHub 搜索上述三仓库的 material/shading/decoupled/reconstruction 未取得完整的前置材质分率 donor。DACS 作者方法页本轮请求遇到访问挑战，未读取其内容；DOOM VRCS 数据流沿用此前已核读并固定 SHA256 的演讲记录。CPS 为 GBuffer-first，Wicked 为逐像素完整 Surface，Forge 仅提供透视插值数学；没有任一来源完整覆盖本地 VG/publication/texture-risk/overflow/profile 的分率链，因此以下是具名本地方案，保持来源 `not adopted`。

| 参考阶段 / 不变量 | 本地生产阶段 | 输入输出、关键分支与 fallback |
| --- | --- | --- |
| CPS coarse/full 完整覆盖；不同像素必须消费正确灯表 | Probe 独立 material/lighting rate → Builder → closure worker → full-rate lighting consumer | material/emissive 与确有复用的法线决定 closure rate；full lighting 恢复目标法线/position，因此几何法线与深度差不取消材质证明。light-list/VSM/environment/AO 风险仅清 lighting，材质允许粗率时不重新采纹理；同率保持融合。未知材质/Coated/非法身份与任一池 overflow 全率。 |
| Forge CalcFullBary/Interpolate2DWithDeriv | demand-driven triangle context 与 target geometry | 固定 winner 的实际代表位置、三顶点 clip 和一像素差分；16-slot workgroup cache 真实供 material/lighting 求值读取，三次统一 barrier；近裁剪/退化/哈希冲突直接恢复。无跨帧 key 重用。 |
| DACS 插值接受/拒绝；VRCS 去块不得读取正在写的 UAV | immutable sample Resolve | owner 为底，候选必须同 instance/material/geometry/representation/domain/layout 且 depth/normal/footprint 兼容；无候选/非有限值使用 owner，full-rate 不滤波。不称完整 DACS/DOOM port。 |
| 本地可观测调度胶水 | Surface counters → 既有异步 profiler readback | 只复制采样帧的计数，使用原 frame encoder/submit；GPU→CPU 数据不控制本帧 work。 |

容量在创建前协商，closure 只为真实粗率样本物化紧凑字段，full-rate 直接 HDR；中间材质字段不乘曝光，最终 radiance 转色域/乘曝光一次。用户 Chrome 的 CPU/WGSL/生产 GPU oracle 已覆盖独立分率、完整 IBL/AO 和重建/overflow 数值。sample results 为精确 128-byte 私有布局；header/profile 仅在 finalize 后由 workgroup 缓存，未修改决策。Chrome 曾复现 42 套在途瞬态帧积压；FrameCoordinator 在分配前限制两帧，完成/失败/销毁回调均释放 admission。此为本地绑定/生命周期集成，不要求复杂算法 donor；不据本段提升正式采用或性能等级。

## 7. 补充核查：可替换原空白选型的源码

### R15 · UnitySSGIURP：Screen GI 完整信号链优先候选

以下“优先候选”仅指当时研究顺序；2026-10-17已撤下独立Screen GI模块。当前near-field是SCGI内的配对残差，来源与本地差异见本文件SCGI专节，不继续按R15启动SSGI。

- **Upstream / Revision**：[jiaozi158/UnitySSGIURP](https://github.com/jiaozi158/UnitySSGIURP/tree/8450297537b658218be1abbc973e9240a2aab71c)，`8450297537b658218be1abbc973e9240a2aab71c`；根 `LICENSE.md` 为 MIT。
- **Source**：[ScreenSpaceGlobalIllumination.shader](https://github.com/jiaozi158/UnitySSGIURP/blob/8450297537b658218be1abbc973e9240a2aab71c/Shaders/ScreenSpaceGlobalIllumination.shader)、`Shaders/SSGI.hlsl`、`Shaders/SSGIDenoise.hlsl`、[ScreenSpaceGlobalIlluminationURP.cs](https://github.com/jiaozi158/UnitySSGIURP/blob/8450297537b658218be1abbc973e9240a2aab71c/Runtime/ScreenSpaceGlobalIlluminationURP.cs)。已核实 host 的 history/fallback 调度和 shader 声明的 direct-light copy、trace、temporal reprojection、spatial denoise、stabilization、history depth、GI combine/upscale 阶段；未逐函数审计所有质量分支。
- **Local owner / Adoption**：shading/temporal；**not adopted**。替换此前“完全无 Screen GI donor”的判断，作为实施前首个完整算法 profile 候选；不是已经选定的生产移植。
- **必须保留**：直接光与间接光拆分、防止重复计能；screen hit/miss 与 Sky/Probe fallback；运动/深度历史有效性、拒绝、降噪、上采样。URP 的 ambient/APV 输入语义须与本地 World Field/Sky 显式对照，不能只搬 raymarch 函数。
- **WebGPU 差异 / 风险**：原实现是 Unity URP fullscreen blit + GBuffer + camera history，不是 GPU ray queue，也不自动满足 EEngine 的 workload reduction。候选迁移应把昂贵 trace 变成分类后 GPU consumer，比较分类/压缩/dispatch 成本；保留信号处理语义，不能宣称上游已有该 queue。历史所有权接本地 Temporal，透明/缺屏幕数据需具名 fallback。
- **验证映射**：固定场景比较静态/运动、遮挡揭露、屏外 hit、强 emissive、Sky/Probe 边界与能量；先证明完整阶段对照，再决定队列化是否有净收益。上游工程未运行。

### R16 · Wicked Engine：compute SSGI 与地形 VT 闭环

- **Upstream / Revision**：[turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/2ff1d9e7b36091d6edf9f823af77e6bc9af20e3b)，`2ff1d9e7b36091d6edf9f823af77e6bc9af20e3b`；根 `LICENSE.txt` 为 MIT。
- **SSGI source**：[wiRenderer.cpp](https://github.com/turanszkij/WickedEngine/blob/2ff1d9e7b36091d6edf9f823af77e6bc9af20e3b/WickedEngine/wiRenderer.cpp) 的 `Postprocess_SSGI`、`shaders/ssgi_deinterleaveCS.hlsl`、`ssgiCS.hlsl`、`ssgi_upsampleCS.hlsl`。已核实 depth/color/normal atlas、deinterleave、compute GI 和 upsample 的调用链；本次未证明它含有与 R15 等价的独立时域链，因此作为 compute 组织对照，不混称 R15 的完整替代。
- **VT source**：[wiTerrain.cpp](https://github.com/turanszkij/WickedEngine/blob/2ff1d9e7b36091d6edf9f823af77e6bc9af20e3b/WickedEngine/wiTerrain.cpp) 的 `UpdateVirtualTexturesCPU`、`virtualTextureTileRequestsCS.hlsl`、`virtualTextureTileAllocateCS.hlsl`、`virtualTextureResidencyUpdateCS.hlsl`、`terrainVirtualTextureUpdateCS.hlsl`。已核实 GPU 反馈/请求/分配、异步 readback、CPU 页决策、atlas 页生成、驻留映射及消费；当前源码定义 `NOSPARSE`，可研究不依赖硬件 sparse 的 atlas 路线。
- **Local owner / Adoption**：shading、materials-textures/virtual-assets；**not adopted**。VT 是**地形专用**实现，不自动满足通用材质/资产 VT。
- **WebGPU 差异 / 风险**：SSGI deinterleave 的多 UAV 输出与 WebGPU 有界 storage texture 布局冲突，需重新分段/打包并计入带宽；VT shader 使用 native bindless descriptor index，须改为有界资源表。CPU readback 仅用于异步页调度，不能变成本帧 shading 的同步依赖；页命中、缺页、mip 祖先与 eviction 时序须保留。
- **验证映射**：SSGI 与 R15 只比较可对齐的 trace/重建阶段；VT 比较页请求、延迟上传、淘汰、缺页 fallback、跨 mip 过滤、地形外资产适用性和 4 GiB 预算。未运行上游工程。

### R17 · LibVT：通用 VT 页表/过滤的第二来源

- **Upstream / Revision**：[core-code/LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a)，`464397d9e2c655f72ad59cd1166b14e29e1bad3a`。根 `LICENSE` 原文声明 LibVT 本体 MIT，`Dependencies/*` 各有独立许可；复制子集前按文件核对。
- **Source**：[LibVT_PageTable.cpp](https://github.com/core-code/LibVT/blob/464397d9e2c655f72ad59cd1166b14e29e1bad3a/LibVT/LibVT_PageTable.cpp)、`LibVT_Cache.cpp`、`LibVT_Readback.cpp`、`LibVT_PageLoadingThread.cpp`、[renderVT.frag](https://github.com/core-code/LibVT/blob/464397d9e2c655f72ad59cd1166b14e29e1bad3a/LibVT/renderVT.frag)、`readback.frag`、`LibVT-Scripts/generateVirtualTextureTiles.py`。README 说明页检测、异步 stream、fallback 页表、双/三线性与各向异性过滤；已读 README、根许可和采样 shader，尚未逐函数审计所有 C++/依赖。
- **Local owner / Adoption**：materials-textures；**not adopted**。比 R16 更适合作为通用 VT 语义和离线切页参考，但实现停留在旧 OpenGL/GLSL/PBO 架构；**不推荐整套替换**现代 WebGPU residency runtime。
- **WebGPU 差异 / 验证**：页表坐标、tile border、显式梯度/LOD 和跨 mip fallback 可移植；GL readback/PBO、纹理格式和 CPU cache 所有权必须重建。把 R16 的 GPU demand 与 LibVT 的通用采样契约组合是**新设计**，不是任何单一上游已实现的完整 port；需测高频 UV、三线性边界、缺页与热缓存抖动。

### R18 · Bevy meshlet：强对照，但不替换 WebGPU 主链

- **Upstream / Revision**：[bevyengine/bevy](https://github.com/bevyengine/bevy/tree/dd66a3959725df860bb7c7217a6769d3deb661ef)，`dd66a3959725df860bb7c7217a6769d3deb661ef`；仓库标记 Apache-2.0，具体复制仍核对文件 notice。
- **Source**：[meshlet/mod.rs](https://github.com/bevyengine/bevy/blob/dd66a3959725df860bb7c7217a6769d3deb661ef/crates/bevy_pbr/src/meshlet/mod.rs) 明确宣称高密几何 GPU-driven、预处理、meshlet culling 和单 draw；同目录 `cull_instances.wesl`、`cull_bvh.wesl`、`cull_clusters.wesl`、`visibility_buffer_hardware_raster.wesl`、`visibility_buffer_software_raster.wesl`、`visibility_buffer_resolve.wesl` 是后续源码入口。
- **Local owner / Adoption**：virtual-assets/visibility；**reference only, not adopted**。当前 `MeshletPlugin` 明确要求 `WgpuFeatures::TEXTURE_INT64_ATOMIC`，且仅支持 Vulkan/Metal；不能因使用 WESL/wgpu 就宣称浏览器 WebGPU 可移植。用它比较层次剔除和 visibility 组织，不能替换已工作的 Nyx/VG/VisibilityKey 链。未逐 shader 审计或运行样例。

### R19 · voidin：WGSL work/visibility 轻量对照

- **Upstream / Revision**：[pannapudi/voidin](https://github.com/pannapudi/voidin/tree/36e84bb4e6c1bf4619df076cd2acdbeba1e63306)，`36e84bb4e6c1bf4619df076cd2acdbeba1e63306`；根 `LICENSE` MIT。
- **Source**：[emit_draws.wgsl](https://github.com/pannapudi/voidin/blob/36e84bb4e6c1bf4619df076cd2acdbeba1e63306/shaders/emit_draws.wgsl)、`visibility.wgsl`、`shading.wgsl`、`utils/bvh.wgsl`。可对照 WGSL 生成 indirect draws、visibility 消费和软件 BVH 查询；尚未核实其所有 host-side feature/limit 与浏览器运行路径。
- **Local owner / Adoption**：visibility/shading；**reference only, not adopted**。`shading.wgsl` 使用 `binding_array<texture_2d<f32>>`；该资源模型不能直接当作 EEngine 标准浏览器 WebGPU 的自由 bindless。这个项目也不证明本地 Work Runtime、VT 或完整 GI 已有现成替代。

本轮对既有优先来源的替换判定：

| 原选型 | 新候选 | 判定与理由 |
| --- | --- | --- |
| “Screen GI 无 donor” | R15 + R16 | **改判**：R15 已有完整信号链候选；R16 的 compute 组织另作对照。具体 WebGPU profile 尚须实施前定案。 |
| “VT 无合格整套 donor” | R16 + R17 | **改判**：已有互补源码可设计完整通用 VT，但没有单一可直搬的 WebGPU 生产实现。先做页反馈/采样闭环原型。 |
| 现有 Nyx/VG + The Forge visibility | R18 + R19 | **不替换**：Bevy 要求非目标原子能力；voidin 的 texture binding 假设尚未证明目标浏览器可用。只吸收可核实的算法差异。 |
| FidelityFX SSSR、FSR3 Upscaler、XeGTAO | 本轮检索到的 Screen GI/VT/meshlet 仓库 | **不替换**：这些候选没有提供同功能、更完整且更接近 WebGPU 的整套算法证据；保持已固定来源。 |
| Adaptive Compute Shading 本地设计 | R20、FidelityFX VRS | **改判但不冒名替换**：R20 有完整 2×2 coarse/full/覆盖实现，然而其先读四份 GBuffer，缺本地前置决策、材质/光照频带及 4×4；VRS image 也不能当 WebGPU compute shading。 |

## 8. 不默认采用的来源与技术

| 来源 | 本轮核查结果 | 本项目处理 |
| --- | --- | --- |
| FidelityFX SDK 最新 v2.3.0，`60f4ea81909200d8542eca14dccb2628b763a9a3` | `Kits/FidelityFX/docs/license.md` 已读，存在默认 binary redistribution 条款与文件级例外；部分 FSR3 header 为 MIT | 不把整个最新 SDK 标成 MIT；本轮采用固定 v1.1.4 的已核查源子集 |
| [RTXGI-DDGI](https://github.com/NVIDIAGameWorks/RTXGI-DDGI/tree/f33e496ca31b3f0eec1c4e2cbaa8bb620e337fa6)，`f33e496ca31b3f0eec1c4e2cbaa8bb620e337fa6` | 根 `License.txt` 为 NVIDIA RTX SDK LICENSE；已读 `ProbeBlendingCS.hlsl`、`ProbeRelocationCS.hlsl`、`Irradiance.hlsl` | 保留算法对照/条件候选，不作为已批准的 MIT donor；当时优先评估Atlas的决定已由2026-10-17 SCGI取代；不能将license风险藏在migration里 |
| [NRD](https://github.com/NVIDIA-RTX/NRD/tree/7033ffbc48dbd74713194555abc13da8d7de4bcb)，`7033ffbc48dbd74713194555abc13da8d7de4bcb` | 根 LICENSE.txt 为 NVIDIA RTX SDK LICENSE；目录有 REBLUR/RELAX，不等于完成全文算法核查 | 信号语义参考，当前反射优先 MIT FidelityFX Denoiser；未来按实际文件/条款再选 |
| [Unity Graphics](https://github.com/Unity-Technologies/Graphics/tree/a7e4c051d256a781ab362c64316b125a1e104694)，`a7e4c051d256a781ab362c64316b125a1e104694` | 根 Unity Companion License 已读；有 HDRP fog/VBuffer 源 | 不作为本外部引擎的默认代码移植来源；局部介质选 Adria 候选 |
| Unreal Nanite / GPU-Driven Materials / VSM | 技术资料与受 Epic 条款约束的引擎来源，不是普通宽松许可 donor | 借鉴管线思想；不宣称找到可直接移植的开放 Nanite 实现 |
| Frostbite、Decima/Nubis | 有有价值的论文/演讲，未在本轮找到可直接采用的完整公开生产源码 | 用于空间、光传输和缓存设计比较；不虚构开源仓库，不阻塞云后置 |
| ReSTIR DI/GI、NRC、DLSS SR/RR、FSR4 类神经后端 | 其研究/SDK 输入和执行依赖不等于当前 WebGPU 能力 | 留信号/后端接口；当前不把硬件 RT、专有推理或零复制 WebNN 当成立条件 |
| [FidelityFX CACAO](https://github.com/GPUOpen-Effects/FidelityFX-CACAO/tree/0ddca95e6714727a252ead345591ca8f2598f261)，`0ddca95e6714727a252ead345591ca8f2598f261` | 根 `license.txt` MIT 已读；`ffx-cacao/src/ffx_cacao.hlsl` 与 `ffx_cacao_impl.cpp` 已核对 depth/normal、adaptive importance、deinterleaved blur 和 apply/upsample 阶段 | 是完整 AO 替代候选，不引入第二套生产后端，不把 CACAO 阶段拼入 XeGTAO 后宣称完整移植；改选时须重做完整 source→local mapping |

许可记录用于工程选源，不等于法律意见；关键是准确保留上游文本、版权/NOTICE 和派生来源，不把根仓库标签当作所有文件的授权证明。无需等待所有备选许可调查结束才开始已核实的宽松许可迁移。

## 9. 实施时必须补齐的最小映射

每个选定切片在本账本或其所属领域 ledger 中补一张表即可，不新增一套审批系统：

| 源阶段 / entry | 条件、输入输出、必要不变量 | 本地生产 owner / entry | 差异 / fallback / 未覆盖项 | 对照入口 |
| --- | --- | --- | --- | --- |
| 具体固定 revision 的函数或 shader | 写实际语义，不写“沿用某某思想” | 真实生产文件，不能仅指 demo | 平台转换、选定 profile、明确行为差异 | 现有或新增的聚焦 case/oracle |

**不得偷懒简化算法**意味着：迁移选中 profile 的完整算法链，保留关键接受/拒绝分支、数据依赖、历史更新与失效、缺页/越界/溢出行为；不能删掉难移植的阶段后改称“等价优化”。不要求搬走上游所有模式、编辑器、资产或整套引擎；排除范围必须在实施前写清，不能完成后才补理由。

语言、布局、bindings、dispatch 和缓存 owner 可以改变，只要语义保留且差异可对照。遇到 WebGPU 无法保持的核心语义，明确记录缺口并确认算法/profile 调整；未确认、未对照的部分保持未完成。源算法本身不适合目标时可以换一个完整算法，但必须具名改变采用决定，不能在同一个名称下悄悄换成简化近似。

本轮没有复制任何候选进入 production，也没有引入新的 runtime dependency。下一批按 [文档导航](../README.md) 直接切断旧 composition，建立最小 GPU Scene → Visibility → Present 主链；之后在新 owner 上逐项完整移植。旧 A 批次合同不再是开工前门禁。

## 10. 文章/论文：用于判定语义与边界，不冒充移植源码

| 原始资料 | 对 EEngine 的具体用途 | 与开源实现的关系 |
| --- | --- | --- |
| [Mayer, *Virtual Texturing*（TU Wien, 2010）](https://www.cg.tuwien.ac.at/research/publications/2010/Mayer-2010-VT/) | 页表、缓存、mip/filter 与反馈链的语义对照；尤其核查 page border 和 miss fallback | R17 README 明确链接该论文；论文不替代 R16/R17 的源码许可与 WebGPU 原型 |
| [McGuire 与 Mara, *Efficient GPU Screen-Space Ray Tracing*（JCGT, 2014）](https://jcgt.org/published/0003/04/04/) | SSR/Screen GI 的层次深度遍历、步进/命中和屏幕缺失条件；区分 ray work 减量和每 ray 成本 | R06/R15/R16 的 trace 对照；不能据此宣称 SSSR 或 SSGI port 完成 |
| [Karis 等, *Nanite: A Deep Dive*（SIGGRAPH Advances, 2021）](https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf) | VG 层次、可见性和流送的性能边界；审视 EEngine 自己的 hardware-first raster 选择 | 技术演讲，不是宽松许可源码；不替换现有 Nyx 来源映射 |
| [Hillaire, *A Scalable and Production Ready Sky and Atmosphere Rendering Technique*（EGSR, 2020）](https://sebh.github.io/publications/egsr2020.pdf) | 多重散射 LUT、太阳/天空能量与 aerial perspective 的物理接口 | 与 R10 Takram WebGPU 实现交叉核对，不能把论文中的全部配置等同于该仓库已有功能 |
| [GPUOpen, *FidelityFX SSSR* 技术页](https://gpuopen.com/fidelityfx-sssr/) | 对照分类、追踪、降噪的官方功能边界及适用条件 | R06 的固定源码 revision 仍是实际迁移基准 |
| [Bitterli 等, *Spatiotemporal Reservoir Resampling for Real-Time Ray Tracing with Dynamic Direct Lighting*（2020）](https://research.nvidia.com/publication/2020-07_spatiotemporal-reservoir-resampling-real-time-ray-tracing-dynamic-direct) | 判断未来 ReSTIR DI 需要的候选生成、重用、可见性与历史语义 | 研究路线储备；当前浏览器 WebGPU 无成熟硬件 RT 管线，不把论文列为 Phase 4 默认 donor |

历史检索取舍（当前GI已由SCGI取代）：**Screen GI 当时优先评估 R15 的完整信号链，R16 仅补 compute 执行对照；VT 以 R16 的 GPU 需求链和 R17 的通用采样/资产链共同指导原型。** 两处都还没有可不改写地整套移入 WebGPU 的单一项目。R18/R19 说明“wgpu/WGSL”标签不等于目标设备能力已经成立。Adaptive Compute Shading 仍缺一个经源码核实的完整、WebGPU 可移植 donor；保持本地架构问题，不用 VRS 分类算法冒充解答。
R12 的固定源码、60 个文件 digest、十阶段映射、资源/常量 ABI 和 host 时序由 `node tools/fsr3-port/validate.mjs` 检查。对应 WGSL 阶段已进入唯一 Renderer FrameGraph；低频 Surface 先物化颜色与 motion，移动相机使用 full-rate Surface。这里记录的是 production integration，GPU 运行、视觉质量和正式 adoption 仍留给 Next Renderer 最终验收。
### R07 Supplement: WebGPU comparison and backend boundary (2026-09-27)

- `pasquelin/Render-Tech-Lab` revision `f7557b7d4af6846a5378525820211a213eb64a74` (MIT) was checked for GPU-driven, Hi-Z, compaction and virtualized integration. It does not contain a complete VSM page-demand/allocation/atlas/sampling producer, so it is a bounded WebGPU work reference only.
- `huming971336/VirtualShadowMaps` revision `9dbdbcce022c033405e1ebaf189e25a1e58c99fb` and `HTMA2024/VirtualShadowMap_VSM` revision `cb00535dbc1beddb1087954cce22978d70d5ffa7` were checked as Unity implementations. They are useful for indirection texture, tile pool, LRU, PCF/PCSS and async-loading terminology, but the current audit did not establish a production donor with a complete portable license and WebGPU backend; keep them reference-only.
- `MatejSakmary/VSM_masters_thesis` revision `863693ab6ef6338819d2b370c4a9a705add9ae1e` was checked for the thesis PDF and VSM analysis material. A redistributable software license was not established; treat it as research/reference material only.
- VSM paper references used for decision context: Giegl/Wimmer, [Fitted Virtual Shadow Maps](https://doi.org/10.1145/1268517.1268545); Giegl/Wimmer, [Queried Virtual Shadow Maps](https://doi.org/10.1145/1230100.1230112); Olsson et al., [More Efficient Virtual Shadow Maps for Many Lights](https://doi.org/10.1109/TVCG.2015.2418772). These are research references, not redistributable code donors.
- `turanszkij/WickedEngine` revision `4323a33c94d021d45404adaf863e9b01673ab365` (MIT) was checked for shadow, ray-shadow and denoiser stages. No Timberdoodle-equivalent page-management loop was found, so it cannot replace R07.
- `NVIDIAGameWorks/Falcor` revision `759aad033ff610fb0d82c74f7e0a508d0096d5f2` was checked for shadow-related passes and resource organization. Its license and component scope must not be assumed to be a single redistributable donor; retain it as architecture reference.
- The local WebGPU caster backend is fixed page batches plus GPU caster records. Timberdoodle amplification/mesh shaders, `DispatchMesh`, and Daxa pointer-style access are not direct WGSL ports. Software shadow raster is only a named capability profile, not the default path.
- E6 local mapping is now explicit: VSM allocation `VsmPageWork` -> `VsmCasterRecordPass` GPU expansion -> `VsmAtlasRasterPass` fixed indirect depth batches -> GPU dirty-page commit. Ordinary meshlet decode follows the published Geometry/Meshlet ABI; Product records follow `VIRTUAL_GEOMETRY_PRODUCT_WGSL`; alpha-mask discard consumes the published material visibility payload and cutoff. The bounded source is the frame MeshletWork queue, so off-camera geometry not present in that queue remains deferred until the later caster coverage expansion; overflow preserves dirty pages and never performs CPU readback.
- E7 local mapping is now explicit: VSM clipmap constants -> `vsm_sampling.ts` virtual UV/mip lookup -> generation/dirty validation -> atlas border texel loads with bounded PCF -> one directional visibility factor in Surface Standard/Coated direct lighting. Missing, stale or dirty pages fail open to neutral visibility; point/spot VSM remains out of this profile. `ShadowVisibilityFrame` carries the page-table/atlas/constants resource IDs so FrameGraph preserves allocation/raster -> Surface ordering. The historical packed CSM shader has been deleted from production source; no CSM/VSM comparison bridge remains.
- Detailed mapping is in [`docs/design/vsm.md`](../design/vsm.md) and [`docs/implementation/vsm.md`](../implementation/vsm.md). R07 remains `not adopted` until source mapping, WGSL/CPU oracles, and real GPU producer-to-consumer evidence all exist.
### R07 E8 local lifecycle integration

E8 adds no new complex upstream algorithm or runtime dependency. The local mapping is:

| Lifecycle fact | Local producer | GPU consumer / invariant |
| --- | --- | --- |
| device epoch | `RendererCore.recoverAfterDeviceLoss` and `VsmGeneration` | replacement `VsmResources`, passes and bindings are created for the new epoch |
| camera cut / scene / sun / caster publication | `VsmGeneration.begin` | non-zero generation and bounded full invalidation in `VsmInvalidationPass`; stale pages fail generation validation |
| page quantum / resize | `VsmGeneration.begin` and `buildVsmDirectionalFrameConstants` | new clipmap demand and footprint without CPU page iteration or forced atlas destruction |
| diagnostics | `VsmResources.diagnostics` | GPU buffer locations only; no `mapAsync` result controls current-frame work |

This is marked local integration. The E7 Timberdoodle mapping and its `not adopted` status remain unchanged until E9 or renderer-wide acceptance supplies the deferred CPU/WGSL/GPU evidence.

### R07 E9 module checks (2026-09-28)

The local page-table ABI now allocates 32 bytes per entry across disjoint mip planes. `VsmCasterRecordPass` uses the entry's mip for page overlap; `VsmAtlasRasterPass` clears GPU-selected dirty slots before raster and keeps dirty pages uncommitted on caster overflow. CPU oracles cover indexing, profile limits, allocation reuse/eviction/overflow and device epoch; Chrome WebGPU compiled the seven VSM modules, validated ordinary/Product/clear render pipelines, read back a dirty slot cleared to zero while its clean neighbor stayed at one, and observed sampling visibility 1/1/0/1 for missing/dirty/occluded-clean/stale pages. These checks do not establish complete off-camera caster coverage or a full production GPU producer-to-consumer capture. The Surface sampling fallback and overflow-mask diagnostic slots are reserved rather than measured. R07 remains **not adopted**; source mapping, WGSL/CPU checks and real production GPU evidence must all be present before promotion.
# Surface 第一步：DependencySamplePages 本地缓存 profile（2026-10-01）

新动态 Appearance 缓存采用具名本地 `DependencySamplePages`，状态为实现中/未采用验证。审读完整源码来源为 [WeakKnight/real-time-seamless-object-space-shading](https://github.com/WeakKnight/real-time-seamless-object-space-shading/tree/473a59bbcdd30e3366cc567d66a5a97353620d48)，固定 revision `473a59bbcdd30e3366cc567d66a5a97353620d48`，Apache-2.0 (`License`)；完整源码的本地副本已与该 revision 的 raw 文件逐字节比对。论文为 *Real-Time Seamless Object Space Shading*，技术文章为 NVIDIA Texture Space Shading。不是 Unity/RT/GI/Htex 完整移植。

| 来源完整阶段/入口 | 本地对应阶段与决策 |
| --- | --- |
| `ObjectSpaceShading/Assets/Shaders/Resources/ShadelMemoryProcessing.compute`：页需求、占用、allocation、remap、历史有效性 | Appearance cache 的 request/elect/publish/update/consume 独立 dispatch；固定预算物理页。没有跨 workgroup 等待，失效版本禁止旧内容被消费 |
| `Resources/RenderTaskProcessing.compute`：占用到连续任务、count 与 indirect args | GPU bucket count/prefix/scatter → 实际数量二维 indirect，按程序 topology 与真实 resource set 调度，不逐材质扫描全屏 |
| `VirtualRenderTexture.cginc`：地址、mip/footprint、seam 与有效内容查询 | 本地完整依赖签名包含 source domain、数值输入、所有相关源采样坐标/显式 footprint；hash 只选物理 set，完整签名比较确认命中 |
| `ShadelAllocator.cginc`：有界物理容量、free/occupied 索引 | 固定四路 set 的竞争用独立候选 election；内容在下一 dispatch 发布，当前帧被引用的已提交内容不淘汰；年龄淘汰，miss 走同一编译字段程序直接求值 |
| `Assets/Scripts/ObjectSpaceShadingPipeline.cs`：阶段顺序、history/frame 生命周期 | 同一 frame encoder；publication 定义 scene/resource epoch，resize/cut 不清跨帧 Appearance，销毁/退休由实际 GPU owner 管理 |

算法差异明确：Unity donor 的固定 spatial shadel/八种 occupancy size、Htex halfedge 插值和 RT/GI 不被同名简化替代。本地按编译字段的完整**已过滤输入签名**保存实际宽度 scalar/vec3；不同 UV/梯度不被未验证地量化为同一 texel，不对非线性图结果再做双线性插值。常量/便宜源程序和离线静态页不进入动态样本缓存；昂贵 view/nonlocal 项按目标执行。它保留字段版本、完整输入输出、过滤条件、需求/去重、分配/更新/淘汰/同帧 miss 全覆盖，实际净收益与移动相机命中率仍需第三步证明，不能宣称继承 donor 性能或完成上游移植。

## Surface 第三步返工：ClusterLocalSignalPackets（2026-10-01）

本轮沿用已核读固定来源：Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887`，Apache-2.0，`ComputeShaderTile.hlsl::ComputeSurfaceDataFromGBufferAllSamplesCPS/RequiresPerPixelShading/ComputeShaderTileCS`；DOOM VRCS 原始技术演讲的 primary/duplicate、tile remap、compact lists 和 cluster locality 阶段；Filament `41f996de8fcc2d6b60b73159aa1bc44a05a40700`，Apache-2.0 的已有 BRDF、DFG 和环境卷积映射。VRCS 演讲是研究资料，不作为可复制源码许可。本地解码复用 Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b` / MIT 的现有 Product 数学，以及本地 Geometry ABI 和 HomogeneousWinnerInterpolation。

下表中的 `surface_sparse_lighting.ts`、`prepare_surface`、`evaluate_packets` 等名称属于来源核读和历史实现阶段，不是当前 TypeScript 生产入口。所列本地入口也属于当时快照；当前生产事实读 [Shading domain](../domains/shading.md) 与源码，未来接线服从 V4 authority。

| 完整来源阶段 / 本地决定 | 本地真实入口与分支 | 差异与当前状态 |
| --- | --- | --- |
| CPS surface/depth/normal 判定；VRCS tile primary/duplicate 和 cluster 局部性 | `SurfaceWorkRuntime.ts` 的 classify 与 `SurfaceLightingWorkPass.ts` 的 packet 分类；真实 winner/属性/实例输入由 `SurfaceGeometryPass.ts` 提供 | 具名本地 **ClusterLocalSignalPackets**，不是完整 CPS/VRCS 移植。没有找到涵盖本地 VisibilityKey、Product、材质编译、Temporal 和 WebGPU dispatch 全链的单一 donor；误差容限仍待连续画质校准 |
| VRCS compact lists 与完整输出覆盖；CPS full/零灯分支 | `SurfaceLightingWorkPass.ts` 的 bounded packet buffers、counter/indirect 边界与 `SurfaceReconstructionPass.ts` 的输出映射；当前代码保留唯一新程序边界，完整历史选择仍待接入 | 固定 pixel capacity 是准确上界；无本帧 CPU work control，无跨 workgroup 自旋，无旧 full-rate worker。所有必要 direct/IBL 消费仍须在唯一新程序内完成 |
| Filament BRDF/DFG/irradiance 数学与现有完整 provider 产品 | `SurfaceLightingWorkPass.ts` 消费 `LightClusterFrame`、`ShadowVisibilityFrame`、XeGTAO packed visibility 和 authored/physical IBL；复用生产 clustered BRDF、clearcoat 和 VSM 分支 | 具名本地 **ClusterLocalSignalPackets**，不是完整 CPS/VRCS 移植。point/spot 阴影、GI/reflection provider 和连续画质仍按后续模块/Phase 7 验收；不宣称上游移植或性能完成 |
| 已有 TemporalFabric 的唯一历史 authority；本地有界年龄决策 | `SurfaceReconstructionPass.ts` 已读取 TemporalFacts mask、pre-exposure 和四路 signal history；GPU completion 后由 SurfaceWork owner 交换资源 | environment 全局和 light/shadow 按 signal revision mask 已接入；guide/signature/signals 的完整物理资源和 age reject 仍待接入与验收；TemporalFabric 管角色、有效性与 cut，不产生第二套 motion |
| 本地 ABI/编译器集成，不新增复杂 donor | `SurfaceMaterialCachePass.ts`、`GpuAppearancePublication.encodeSurfaceMissEvaluation` 与 `SurfaceGeometryPass.ts` 共同承载 bounded miss、真实属性和材质字段发布；旧 `appearance_geometry_inputs.ts` 名称只保留为历史来源阶段 | 未恢复 Probe/旧 Setup；shared/frame/source 三者使用相同数学。输出逻辑字段与版本不变，物理字段打包为六 RGBA 层。坐标采样、容量 miss 和 mixed ordinary/Product 当前只完成代码写入 |

状态为**实现接线完成、集中验收未通过**。这里的 typecheck/build/build:test/shader audit 记录属于此前 revision 的历史检查，不作为当前 Surface revision 的验证证据；当前 Phase 7 尚未开始。尚未完成数值 oracle、覆盖/生命周期、浏览器、连续画质或四版本性能验证；signal 历史与 guide 的物理字节、字段发布、分类和 miss 全成本都须纳入最终比较，不能用 primary 数量下降代替净收益。resident 属性、实际形变、稳定 source/LOD/seam 地址、命中 geometry 绕过和按 signal 的完整 invalidation 仍不标完成。

### 同轮新增本地集成事实（尚未验证）

- 普通 Geometry 驻留使用 `GeometryResidentAttributes::prepareGeometryResidentAttributes`，复用 GeometryAssetPackage 的权威 position/normal/tangent/multi-UV/color decoder。`GpuAssetStore::buildResidencyPlan` 在同一资产事务写入 96 B/vertex 展开记录，Geometry ABI v7 的 word offset 指向实际 vertex payload；帧生产与 miss 消费共读。展开 bytes 进入实际上传/显存准入、增长、abort 与 GPU 退休，不被记为免费源数据。Product 的持久驻留属性准备仍未完成。
- View 域输入在发布边界按具名 GPU 语义解析，由 `appearance_geometry_inputs.ts` 读取本帧真实 camera/instance/geometry，为 center/X/Y 生成 view direction、camera/world/view position 和 normal/tangent。不能再用 CPU 材质常量冒充当前 target 的 view 值；一般 nonlocal provider 输入仍待实际供给。
- Diffuse 的 direct 入射项与环境 irradiance 是同一 diffuse reference 管理的两个独立 RGB plane；高频底色、金属度、AO、DFG 能量及环境 coat 衰减在最终 target 合成。空间位置判定使用局部表面平面残差，避免固定欧氏间距阈值使正常 FOV 下的所有相邻像素被拒绝。仍未确立画质误差界。
- Counter schema v28 发布 packet 总量及各 lobe current primaries，分 lobe 观测仅采样帧统计，不参与 work control。新代码、字节布局和算法结果均尚未运行验收。

- 实际 light-list 发布的生命周期继续由 GPUDatabase/GPULightCollection 权威边界处理：CPU 行输入在 abort 时恢复待编码记录，row upload 先取同 index 的最后 authored 值再发布，避免多 invocation 写同一 GPU 行；lookup/header 重试与 GPU version 的成功提交分开。增长旧 buffer 按 `command.gpuDone` 退休，等待期间进入实际 GPU memory usage。此项是本地事务/绑定集成；本轮尚未运行生命周期验收。

### 继续返工的生产接线（2026-10-01，尚未验证）

| 来源/集成范围 | 实际生产者与消费者 | 尚未完成的边界 |
| --- | --- | --- |
| 本地确定性 source index 地址映射，不是 chart/参数化算法 | `SurfacePrimitiveMapping::prepareSurfacePrimitiveMapping` 以三角形有向源顶点 tuple 建立无 hash 碰撞的 ID 目录；Geometry ABI v8 的 Meshlet word offset 随 AssetStore 同事务写入；`TemporalFactsPass/temporal_facts::geometry_signature` 读取真实映射 | cyclic corner rotation、meshlet 重排与保持原三角形的 LOD 可对应；反向绕序、seam 顶点与无 source correspondence 的简化三角形获得不同地址。Product source map、跨拓扑 source 坐标投影与 Cook 序列化仍未完成；Temporal signature 本身仍是 change detector，不冒称精确完整身份 |
| 已有 `environment_ibl::oct_encode/oct_decode` 数学，本地 guide ABI/绑定集成 | SparseLighting guide 改为两层 rgba32float：位置/带 sign 的深度及两个 f32 oct 法线。current roughness 来自当前字段，previous view 从上一帧真实 camera/position 重建；`FrameProgramLowering` 绑定 previous camera | 原信号未预曝光编码、年龄与独立签名继续保留。物理历史由 224 B/pixel 降至 160 B/pixel；这是布局字节变化，尚无数值/画质或 GPU 收益通过结论 |
| 沿用 Filament `41f996de8fcc2d6b60b73159aa1bc44a05a40700` / Apache-2.0，`CubemapIBL.cpp` 的已有 GGX/DFV/convolution 映射；不重新简化 provider | `GpuAuthoredEnvironment::record` 消费 Loader 的实际 octahedral radiance，线性 source mip → 既有 `PHYSICAL_SKY_PREFILTER_WGSL` 完整 GGX/PDF/source LOD → 既有 diffuse cosine convolution/DFG；`GraphicsContext.initialize` 异步预建四 PSO；LightCollection/frame graph 选择真实 authored IBL | authored oct 图明确覆盖 IBL，physical sky/aerial 保留其已有作用。只采用已有完整数学，上传/格式/source mip/资源事务为本地集成；NPOT mip 使用确定性面积 box 积分。资源无私有 submit，pending 可同帧消费，abort 不提升 source/revision，成功提交后等待 gpuDone 退休。尚未验收格式、连续编辑、abort/device/scene 与 cold generation 成本 |
| GPUDatabase 本地事务补齐 | grow abort 根据当前 live CPU pages 重建旧 buffer 的 lookup/slot；去掉对已删除页的恢复，新页重标待分配，重传 lookup/header 与待编码行 | 同 encoder 多次 update、grow+删除/新增/abort 的最终生命周期检查未运行 |

以上均为代码写入，继续保持第三步返工 active；不提升 R01–R24、adoption 或性能完成状态。

Directional VSM 的真实 PCF 接收点比较没有删除或换成 page-version 相等。`classify` 的一个 invocation 拥有一个 aligned 2×2 quad；相同 receiver pair 的判断在 diffuse/specular 及法线相同的 coat 间按完整 pair/lobe 缓存，拒绝结果也保存。它仅消除同一 invocation 内的重复数学/atlas 查询，保持原接受条件；未证明分类总成本已足够低或最终阴影 query 减量目标已达到。
### Product resident attributes：页级本地集成，2026-10-01

继续复用已固定的 Nyx decoded Product V3 顶点格式和现有 `geometry_source_decode.ts` / `meshlet_bucket_visibility.ts` 的 Float32 position、oct snorm16 normal/tangent、binary16 UV 与 unorm8 color 解码数学；这次是驻留、ABI 和生命周期集成，不宣称新的简化/参数化算法移植。映射：`VirtualGeometryResidency` 页完成 → `GeometryProductResidentAttributes` CPU 一次展开 → 同一 `GeometryProductSlotPool` 的有界目录/属性 slots → frame geometry、Raster 容量 miss 与 Surface 直接 miss 共读。原压缩/打包页和展开页均计入原物理预算，随同一页完成 GPU retirement 后一起释放；无新增 binding 或 submit。正在实现，未编译或数值/GPU/性能验收；Product LOD source correspondence 与形变仍为独立未完成项。
### Product 属性消费者与普通几何 Cook 地址：继续返工，2026-10-01

- Product 页完成时保留原 V3 transport bytes，另将实际 normal/tangent/sign/UV0/UV1/color/position 一次展开为 96 B resident records。目录与数据打包在同一共享 slot pool 中，目录尾部空域复用给属性，完整每页 slot footprint 在分配前确定；GPU ABI 版本 2 的 16 B page-location 中，slot lane 低 16 位为 raw slot，高 16 位为 resident directory 的 fixed-bank linear slot 加一。CPU pack/validate 与 typed/raw WGSL lookup 同步；source bank、resident bank 可以不同。
- `frameGeometrySourceWgsl` → frame vertex producer / `surfaceGeometrySourceReaderWgsl` → Appearance / SparseLighting 已读取 resident 属性；Product Raster position miss 与 UV 读取同一属性。删除 Product hot attribute unpack helpers。原 transport 页继续承载 hierarchy/header/triangle/VSM 必要信息，没有声称其已释放；原始与展开成本共同受四 bank 总容量限制。
- `GeometryPageScheduler` 的生产 sink 提供实际 raw+directory+attributes 上传成本；未完成的物理预约保留 verified completion；成功驻留后丢弃 scheduler 的 CPU page 引用。resident/retiring bytes 和 eviction budget 按完整 slots 计算；一页全部 slots 在 GPU completion 后一起释放，device loss/destroy 一起撤销。
- 普通几何的 exact oriented source-index correspondence 改由 `GeometryCooker` 生成必需 `SurfacePrimitiveIds` section，普通资产 schema 3 / cooker v3.0.0，`GpuAssetStore` 只上传已烘焙目录并接 Temporal 消费，不在 residency 重新推导跨 LOD identity。原拓扑、cyclic rotation、seam 与逆绕序边界保持；缺少真实对应的简化三角形用独立 namespace identity。此项没有完成 Product cooker correspondence、非精确投影或参数化。
- 删除未调用的 `SurfaceAddressMap`、将 work-slot 当长期地址的 `GpuSurfaceAddressAbi` 注入，以及 stride/struct 不一致且没有 producer/consumer 的形变 ABI 占位文件。真实 skin/morph 生产仍未完成，删除占位不计完成度。
- Authored IBL 的 raw/source mip resources 改为 filtering scratch，成功提交并完成 GPU work 后释放；输出、scratch 和 retiring generation 均计入 256 MiB 累计 texture budget，分配前拒绝超额。销毁与 delayed callback 通过 allocation ownership 避免重复退休。DFG 仍为每份 environment allocation，尚未改为 device 共享。

以上都是源码集成与清理，当前树未运行 typecheck/build、数值、GPU、browser 或 benchmark；不得借用旧诊断声明通过，R01–R24 与最终性能采用状态不提升。

### 编译 Coverage、光栅工作分组与法线有效性：本地集成，2026-10-02

本批复用已有 `AppearanceGraphCompiler::selectAppearanceProductProgram` 的活性图裁剪、`appearanceResidentKernel` 的完整有限程序采样与坐标 DAG、GPU count/prefix/scatter 调度，以及已固定来源的普通/Product 解码和 VSM atlas 投影数学。此次改变是编译阶段、绑定、索引分组与发布协议的本地集成，不宣称新的 Coverage/阴影算法移植或上游采用完成。

| 原有阶段 / 本地约束 | 本批生产映射 | 状态与边界 |
| --- | --- | --- |
| 编译标量 alpha 根；源采样、静态产品、动态参数及坐标 DAG 不缩成固定 texel | `GpuAppearancePublication` 发布独立 Coverage directory，常量/routes/inputs 与 Surface 共用发布权威；`appearance_coverage::appearance_fragment_alpha` 在 fragment 展开 center/X/Y 和实际属性、world/view 输入；主光栅与 VSM 共读 | 仅 MASK 建立 Alpha 光栅程序；opaque 共用 program 0。view-dependent coverage 每帧刷新 VSM，参数/cutoff 编辑在本帧光栅前更新并推进 shadow revision。尚未验证数值、derivative uniformity、动态编辑与画质 |
| 既有 GPU count/prefix/scatter，有限程序调度，无 CPU 可见工作控制 | `RasterWorkPartitions` 的 begin/count/prefix/scatter，64 lanes，按 program × 四尺寸 × sidedness 生成原 work 索引与 16 B drawIndirect；`MeshletBucketRaster` 只消费所属分组 | 原 MeshletWork、frame geometry directory 与 VisibilityKey 不重排；indices 上界为已准入源容量，累计 owner budget 64 MiB，buffer/dispatch/绑定 limits 在分配前检查，同一 encoder/submit。资源计费包含退休版本；生命周期未验收 |
| 原 VSM page clear、页投影与真实 resident 属性 | `vsmAtlasRasterWgsl` 用 instance_index 选 caster，vertex_index 只选该 meshlet 的三角形/角点；普通/Product 的镜像绕序与 sided PSO 共用 compiled Coverage，fragment 限制写入目标 physical page | 解决旧 caster/triangle 索引混用的源码问题；有限 PSO 在 scene preparation 异步准备。屏外 caster 供给与无 caster dirty page 完成发布仍待收口，不能标 VSM 全范围完成 |
| 已有联合法线/粗糙度过滤的有效方向输入输出 | `GpuAppearanceCacheAbi` 发布独立 base/coat normal validity，两位打包在第六 rgba16f 层的空 lane；`GpuAppearancePublication` 第七 slot-map record 指向独立 scalar 输出；`surface_sparse_lighting::prepare_surface` 与信号签名消费有效位 | 物理字段仍六层，逻辑字段增至十五；无有效过滤方向时使用实际几何法线并保留过滤粗糙度。完整过滤负例、CSE/alias 与数值结果尚未验证 |
| 发布事务与资源共享，本地生命周期胶水 | `CoverageRasterBindings` 缓存 publication 级 texture views/samplers/bindgroups；主光栅和 VSM 同资源组；Renderer 在 instance patch 后、shadow generation 判定前同步 Coverage | 无新私有 submit，无旧 sample/closure/Resolve 恢复。scene rollback、GPU retirement、device loss、resize/cut 全矩阵仍待最终验收 |

当前工作树本批没有运行 typecheck、build、targeted tests、GPU oracle、浏览器或 benchmark，按 Surface 连续重构规则推迟到完整目标生产链实现后集中执行。现有部分测试 fixture 已随 ABI 修改，但未运行，其他旧 fixture 尚待统一调整。透明完整材质/照明链、skin/morph 与 previous 形变、Product source-domain/跨 LOD/seam、一般 nonlocal GPU provider 仍未完成；R01–R24、来源采用状态和性能目标均不提升。

### 用户请求的 Showcase 白蒙感与缓存性能修复（2026-10-03）

本次为用户明确请求的诊断和优化，不是 V3 四版本 Phase 7 验收。新增方案名 **ExactPixelInputWitness**：以同一像素的精确 producer 输入见证证明相同几何/采样输入，复用已有材质编译器的按字段 masked evaluation；不宣称跨相机移动的 object-space cache、完整 CPS/VRCS 或其他上游算法移植。

来源核读：Wicked Engine 固定 revision [`df44c3db4c4927492bc9c791eac715d98d7ed091`](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091)，MIT；具体入口 `WickedEngine/shaders/visibility_resolveCS.hlsl::main`、`visibility_shadeCS.hlsl::main`。前者的 primitive uniform/divergent 分支、`local_bin_mask`、组同步和材质 bin publication，后者的 tile/pixel bounds、Surface load、逐像素 shading 已核读。只作调度参考，**没有复制其完整 shading 算法**；uniform primitive 不等于材质或光照空间恒定。此前账本的 CPS/VRCS 论文与 Filament BRDF/irradiance 来源继续适用。没有找到涵盖本地 V3 ABI/精确字段版本/出版事务的单一完整 donor，差距保留，不提升 adoption。

| 来源阶段或本地集成 | 唯一生产入口与数据流 | 保留条件和限制 |
| --- | --- | --- |
| Wicked tile group reservation 参考；本地确定性 prefix/地址分配 | `SurfaceWorkRuntime`：mixed tile 组内 prefix，一次全局原子预约连续区间，再逐 lane 写样本 | 无 subgroup 依赖，无本帧 CPU control；原覆盖 mask 和容量判断保留。未增加近似空间共享 |
| 本地精确 ABI/生命周期集成 | `SurfaceCacheIdentityPass`：逐 word GPU camera snapshot → view epoch；representative pixel + scene/primitive/LOD/geometry/instance/product generations、dynamic revision 和 flags → 唯一 GeometryRecord witness；Geometry classify/miss 使用同一 shader 数学的编译期 specialization | 无 hash 碰撞。epoch 饱和后永久 miss，resize 重置。相机改变使 geometry/UV/view 字段 miss；不宣称跨 LOD 对应或尚未实现的形变正确性 |
| 已有 Appearance compiler 字段依赖与 masked WGSL lowering | `SurfaceDependencyEpochPass` 一次比较 residency table；`SurfaceMaterialCachePass` 按字段版本/依赖比较 → GPU program compact → `GpuAppearancePublication` 只求 missing roots | sampler/routes/static products 由不可变 publication generation 隔离；Dynamic/Nonlocal 始终 miss；纹理版本全局保守失效。publication 替换清除新程序不存在的旧字段。packed normal-validity 以数值整数存 rgba16f |
| 本地资源 ownership 与 publication 集成 | `SurfaceFrameResources` 持有一份 extent-sized GeometryRecord/work/cache/fields/packets；FrameGraph late binding，队列顺序消费，resize 在最后提交完成后退休 | 无额外 submit；仍保持两帧 CPU in-flight。完整键和值计入 accounting，不把缓存容量当免费。命中 fields 已在持久纹理内，不再复制六层 |
| 已有 BRDF/IBL 数学；本地 exact signal reuse 与确定性 prefix/compact | `SurfaceLightingWorkPass` 对 geometry/material witness、light/environment revision 和 AO 精确匹配；轻量 classify → 组内 prefix/一次全局预约 → bounded dirty signal 队列 → finalize indirect → 原 BRDF heavy worker，持久 pixel-addressed packet 供 reconstruct | AO 变化仅刷新 IBL；coat 的混合 direct/IBL 合并失效；VSM 开启时 direct 保守重算。hit 不进 heavy shader，dirty queue 上界为 accepted sample capacity；每条记录携带独立 lobe mask。未实现移动时近似复用 |
| 已有 cosine convolution 与 Lambert BRDF 单位修正 | diffuse environment 产品是 irradiance，Surface 消费补 `RECIPROCAL_PI`；示例固定曝光 8→4 | 没有更换 tone mapper、用阴影掩盖问题或改黑色背景；不是新增光照算法 |

本次实际检查记录见 `.local/validation/surface-p0p5-report.md`。仅声明该 fixture 上的检查与测量；真实 GPU oracle 覆盖输入见证/字段失效，Chrome 截图与两档覆盖诊断覆盖生产链。完整 device loss 浏览器矩阵、连续画质与 V3 四版本验收仍待完成，R01–R24 与来源采用等级保持原状。
# 2026-10-04：Surface 分类搜索与独立需求修复

本轮重新核读现有固定源码 Intel DeferredCoarsePixelShading `63ad5c1adafbfcc2869a200f50a5ea11f28b4887`（shader Apache-2.0）的 `ComputeShaderTile.hlsl::RequiresPerPixelShading/ComputeShaderTileCS`，以及现有 OSS `RenderTaskProcessing.compute::RenderTaskPrepare/RenderTaskIndirectDispatch`（revision/许可证沿用下文已有 OSS pin）。技术依据沿用该仓库 GPU Pro 7 说明和下文已核读的 VRCS/DAIS 资料。CPS 的 GBuffer-first 检测不能直接作为本地材质前置误差证明；没有发现覆盖本地 21-plane bounds 和 WebGPU publication 的完整 donor，不提升任何采用状态。

| 核读阶段 | 本地修复 | 保留条件及差异 |
| --- | --- | --- |
| CPS 固定 coarse candidate、精细需求列表、组同步和完整写回 | `surface_cell_classify.ts` 固定 2×2→4×4→diffuse 8×8；失败子组禁止反复尝试同一父组 | 本地连续域与几何/字段/信号区间判据全部保留；不是移植 GBuffer probe，分类证书搜索仍为本地算法 |
| CPS 独立 coarse/fine 写域；OSS occupancy→实际 task→indirect | `SurfaceCellClassifierPass` 并行代表需求并集、字段 mask 和 signal mask；Lighting/Reconstruct 按各自 plane 映射消费 | 不再按代表编号取最小值；容量仍受每 tile 最多64个代表约束，CPU不读取本帧需求 |
| 现有完整身份/单producer publication 合同 | FieldStore 仅打包实际 miss 队列，独立 owner state、完整 key 比较、只读已发布 entry | 本地 ABI/并发修复，无全局自旋，无同一首 word 即可覆盖的分支 |

同一候选/primitive 内的纹理区间按编译器 sample ID 复用，切换 context 必须清空；区间并集超预算立即拒绝，纹理节点计数按 tile 聚合并受诊断开关控制。数值、GPU链路、截图与性能结果待本轮实际检查后记录，不将源码修改称作验收通过。

## 2026-10-04：分类、证书与 Store 五步修复设计（尚未实施）

执行入口：[Surface V3 分类与 Store 五步修复计划](../implementation/eengine-extreme-performance-rebuild-execution-2026-10.md)。本次仅创建计划与来源映射，不修改生产源码、不运行组件或整帧检查，不提升采用状态。核对基点为 `0bc4e68752ab187a1b508f7a1952e6ebe18bec02` 加创建文档时 dirty 工作树；8 秒报告是另一个 `c28d0292 + 当时 dirty` 身份。

重新访问固定 Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887` 的 `ComputeShaderTile.hlsl`（文件头 Apache-2.0）及 GPU Pro 7 配套 README，固定 OSS `473a59bbcdd30e3366cc567d66a5a97353620d48` 的 `RenderTaskProcessing.compute`、README 和 `License`（Apache-2.0）。OSS 固定 revision preprint 本次 web 提取失败，未声称重读论文全文；既有论文与详细资料研究边界沿用本账本。API 约束核对 [WGSL 2026-09-21 atomic 规范](https://www.w3.org/TR/2026/CRD-WGSL-20260921/#atomic-builtin-functions)。

| 固定源入口/本地依据 | 拟实施阶段 | 必须保留的输入输出、不变量与降级 |
|---|---|---|
| CPS `RequiresPerPixelShading/ComputeShaderTileCS` | 步骤 1 独立 source/packet；步骤 2 固定层级 | coverage、coarse/full、无光与边界完整写回；上游 GBuffer-first 不等于本地前置证书。保持原 PBR，未知只细化关联 plane |
| 本地 `appearance_field_bounds.ts`、Geometry address math 与局部 texture hierarchy；没有完整 donor 覆盖该组合 | 步骤 2 共享 geometry/texture/field/direction certificate；步骤 3 前置 certificate/value lookup | parent 合并支持域后重判预算，不只合并 safe boolean；完整版本、seam/filter/footprint 与 anchor 有效域；未覆盖/dirty 进入实际验证或本批 transient |
| OSS `RenderTaskPrepare/RenderTaskIndirectDispatch` | 步骤 4 实际 field miss / dirty signal / unique producer 与 indirect | occupancy→实际 task/count→GPU indirect 的阶段参考；本地 full-key dedup、单 slot writer、publish 后消费、有限容量与满表正确求值；不移植 Unity/RT/Htex/GI |
| WGSL relaxed atomics 与 workgroup barrier scope；既有 FrameGraph/Store owner | 步骤 1/3/4 准入、评估、发布、消费与退休 | atomic state 不代替跨 word publication；dispatch 边界、uniform barriers、无全局自旋、无本帧 CPU work 回读、无独立 submit |

证书合并与跨帧有效域仍是具名本地 Continuity-Domain Signal Sampling 扩展，尚未实施、尚无数值/GPU 消费证据。复杂实现开工前继续补核读具体相关完整源码、论文和技术资料，并更新实际函数映射；不把上述阶段参考宣称为完整上游移植。步骤 1–4 的定向检查不设性能门槛，步骤 5 同场景实测也不自动等于全 Phase 7 或 claims 通过。

## 2026-10-04：五步修复的共享证书实施来源

此次重新下载并核读固定完整文件：Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl`（Apache-2.0，完整 coarse/full、零灯写回、组同步）；OSS `473a59bbcdd30e3366cc567d66a5a97353620d48/RenderTaskProcessing.compute`（Apache-2.0，完整 `RenderTaskPrepare/RenderTaskIndirectDispatch`）与 README；Forge `cd5046893faba2dc7869243873bf01f02a6f0df9/VisibilityBufferShadingUtilities.h.fsl`（Apache-2.0，`CalcFullBary/Interpolate2DWithDeriv` 及完整文件）。实际缓存副本在本机 `.local/surface-repair/sources/`，不作为生产依赖。

论文/技术资料：已读 OSS 同 pin 的 [`object_space_shading_preprint.pdf`](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/object_space_shading_preprint.pdf) 四页全文，关注 §3.2 gradients→occupancy、§3.3 有限 allocator、§3.4 actual task→shade、§4.2 object-space 地址及 §4.3 persistent layer；PDF 自身声明 Creative Commons Attribution，不混用其论文许可与 Apache-2.0 源码许可。重新读 [DAIS](https://cg.ivd.kit.edu/publications/2015/dais/DAIS.pdf) §3–4、§6 和 Appendix A，保留分母/gradient、近裁剪和高属性数量/uber-shader 的限制；上游 spinlock、第二几何 pass、bindless 与低频假设不带入本地执行模型。核读 CPS 的 GPU Pro 7 README 与 [Microsoft 2026-04-09 VRCS 说明](https://developer.microsoft.com/en-us/games/articles/2026/04/variable-rate-compute-shaders-doom-the-dark-ages/)，后者是概述，具体阶段继续依据既有冻结 GPC 幻灯片，不借用其收益数字。

未找到能覆盖本地完整 21-plane/WebGPU 前置 certificate/value lookup 的 donor。以下明确为具名本地 **Continuity-Domain Signal Sampling — Shared Leaf Certificates**，不登记为 CPS/OSS/Forge 完整移植，不提升 R01–R24 或 adoption。

| 核对入口/依据 | 本地产物与阶段 | 输入、输出、不变量与拒绝条件 |
|---|---|---|
| CPS fixed coarse candidate/full list；OSS occupancy/tasks；DAIS triangle memoization | `publish_cell_facts` 一次 tile primitive 表；`surface_cell_classify` 固定 16 quad/4 parent/eligible root + bounded domain masks | Visibility/Geometry setup→cheap facts/domain membership；parent 不重新 member×previous 去重，没有 arbitrary shrinking 搜索。未知/混合域仅细化相关需求，无全局 spin |
| Forge `CalcFullBary/Interpolate2DWithDeriv`、DAIS §3.2/§4.2/Appendix A；既有本地 `cell_scalar_footprint` | `publish_cell_geometry_certificates`、`cell_certificate_box` | 原 Geometry owner 的 coefficients/corners→quad world/normal/tangent/view box、own-plane residual 和 pixel scale；W=0/负 W 数学沿用已实现 helper，分母穿零和原 f32 cancellation/差分余量不删除 |
| 实际 compiled graph closure/CSE 与本地 interval engine/TextureVariation | `AppearanceFieldDependencyProfile`→紧凑 lazy attribute slots；`publish_cell_field_certificates`→15 logical fields 的窄 f32区间/known bits | profile 来自 DAG live inputs/samples/products/domain，不从 WGSL 正则推合同；同 compiler sample ID 具有完整 binding/sampler/transform/UV DAG/filter 身份，同上下文复用 RGBA query。不同身份不合并，dynamic/nonlocal/缺摘要保持 unknown |
| 本地支持域与区间合并数学，无完整 donor | `cell_certificate_members/cell_candidate_field` 与 `surface_cell_group_valid_stage` | 至多64份 primitive/quad leaf proof 同时服务所有 field/signal/parent。field 值域和方向盒合并后重新判 parent budget；残差显式加 `(parentPlane-childPlane)·world`，不能直接使用 child-relative residual或 safe boolean |
| 实际 fine-anchor 与 GeometryRecord gradient 合同 | fixed hierarchy 的 accepted first-covered source | parent source 始终是已覆盖 fine location，material 保持原 fine gradients；quad证书包含其完整 analytic/filter support。因此 parent union 不偷偷扩大发生采样的 footprint；新 anchor/filter 不被覆盖时不能命中（持久有效域由步骤3补全） |
| 本地资源/ABI集成与 WGSL dispatch/barrier scope | `GpuSurfaceCellPlanAbi` 紧凑 certificate sections、`SurfaceOptimizationCapacity`、FrameGraph geometry/field certificate→classify | 不分配 node×domain×plane 大表；每目标128 B geometry、208 B field 与4 B primitive映射，最大64 leaf/tile；scratch在消费后按batch复用，创建前协商总绑定与512 MiB envelope。跨producer使用 dispatch，组内协作是 uniform barrier；diagnostic按workgroup聚合，timing关闭计数 |

组件检查：真实 production publication/setup→geometry/field certificate→classifier fixture、ORM复用、parent颜色/残差/方向/unknown/roughness小用例已执行；细节见[执行记录](../archive/surface-work-v3-classifier-store-repair-progress-2026-10.md)。这些组件结果不证明完整 Showcase、移动视角有效域、连续画质或整帧性能完成。signed normalTS与world coat basis是对既有 Appearance/BRDF 单位的接线修正，未改写原 BRDF公式。

### 同一来源范围下的步骤 3：有效域与精确 publication proof

仍依据上述已经核读的 Forge/DAIS 插值、OSS persistent layer/task、CPS coarse/full 与 WGSL dispatch 边界；未发现完整 donor，实现继续具名为本地 Continuity-Domain Signal Sampling。`cell_parameter_scalar_footprint` 将已有 homogeneous Winner 系数用于 W=1 的 UV 三角形，保留分母穿零、f32 cancellation/差分余量与 unknown；其 attribute 梯度由参数平面的导数与实际 UV finite-difference 支持域运输，不把 screen quad 的范围冒充完整 UV 矩形证明。`publish_cell_parameter_certificates` 与 `publish_cell_field_certificates` 分别生产持久 canonical 和当前 screen proof，未知/域外请求仍进入当前新链。

`publishSurfaceFieldIdentities` 是 compiler/ABI 本地集成：完整 per-output immutable witness 精确 intern；`surface_field_dependency_epoch` 的 lookup→reserve→publish→resolve 比较实际 texture revision 列表，ID 不 wrap/reuse。`surface_field_request/lookup` 比较完整 identity/point/domain/gradient，分别发布 ValueHit/CertificateHit。`surface_signal_request/lookup` 根据实际被 plan 选择的 FieldRef 构造每 kind 的精确 key，Store slot/generation 是不可变 payload 的发布证明，不是 dependency hash；AO/E 在 compose 的 kind 不绑定它们。未准入/未知为 transient，不等待另一个 workgroup。

VSM content version/namespace 是原 owner 的发布胶水：实际 allocation/table/depth mutation 标记 dirty；后续 dispatch 发布单调版本，Surface 读取真实 FrameGraph product；无变化不推进，耗尽返回 unknown，namespace 不复用。未将此集成宣称为新的 VSM 算法移植。实际组件检查和消费者断点见执行记录；完整新链消费证据与同场景计量仍归步骤 4/5，不提升 adoption/claims。

### 2026-10-04 五步修复第四步生产接线

延续上述 CPS/OSS/DAIS 固定来源核读和本地 Continuity-Domain Signal Sampling 方案，不新增完整 donor adoption。GpuSurfaceDemandAbi/surface_demand 是本地 full-key request interning 和 GPU 队列胶水；输入共享地址/独立 refs，输出唯一 producer/mask/实际 indirect。nomination 的弱 CAS 空位不跨位置继续，后续 dispatch 精确恢复 owner，hash 用尽精确检查实际请求流，保持完整覆盖/唯一写入。Store glue 不将 distinct producer 合并为同 immutable slot；generation 与 publication version 分域。独立 indirect buffer 的 GPU copy 是 WebGPU usage-scope 适配，不改变调度数学。

唯一 GeometryRecord 使用既有 Geometry 地址/setup/Winner 数学；Appearance 继续实际 compiler/resident sampler/Product 闭包，不保留另一 decode/cache owner。Filament/Forge 映射中的 re_direct_physical 原公式、每灯分支和 attenuation 保留；只将原先计算出的 coat_radiance 分别累计到 coat signal，base specular/diffuse 不再重复 attenuation 或按总 specular 人工分配 coat。环境 Denv 保持 irradiance，compose 的 reflectance/occlusion/AO/1pi 各一次，specular 与 coat IBL 仍使用原算法。

实际 Chrome GPU 独立新链 cold/warm/provider-update、full-key dedup、Store满表/70000精度、六组 compose已通过，报告在 .local/validation/surface-repair-step-four-*。该小链不证明完整材质/Product/形变矩阵、1080p性能或完整来源采用；采用等级未提升。

## 2026-10-04：有界 Surface 前端最终性能重构设计（未实施）

设计入口：[Surface V3 最终性能重构设计](../design/eengine-extreme-performance-rebuild-2026-10.md)。基于 daaed9c7303a90e1658265e77e5cda02d63921b4 加已有 dirty 工作树及 Showcase run06；本次仅写文档，没有修改生产代码、运行新测试/benchmark 或提升 claims/adoption。前述五步记录中的完整 key 全请求去重、满表全流扫描和 dense leaf certificates 是历史实现事实，不是新方案保留要求。

本地方案为 **Bounded Surface Frontend（有界 Surface 前端）**，修订 Continuity-Domain Signal Sampling 的工作生成与成本约束。没有一个完整 donor 同时覆盖本地前置 field/value/certificate 协议、21-plane 分解、WebGPU 容量/生命周期及 Product/LOD。

### 核读范围与固定来源

- 重新访问固定 [Intel CPS ComputeShaderTile.hlsl](https://github.com/GameTechDev/DeferredCoarsePixelShading/blob/63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl)，核对 Apache-2.0 文件头及 RequiresPerPixelShading、完整 coarse/full、零灯写回、DEFER_PER_PIXEL 阶段；README 沿用本机固定副本。
- 核读既有固定 Forge cd5046893faba2dc7869243873bf01f02a6f0df9 的 VisibilityBufferShadingUtilities.h.fsl 中 CalcFullBary/有限差分阶段，和 OSS 473a59bbcdd30e3366cc567d66a5a97353620d48 的 RenderTaskProcessing.compute 完整 task/indirect 文件及 README；原路径、Apache-2.0 与 source mapping 见本账本前文。不声称重新审完上游全仓。
- 新增排序参考：[Microsoft ComputeShaderSort11.hlsl](https://github.com/walbourn/directx-sdk-samples/blob/1ad8f0f6a3e4d9be7e54ca52640ac12b6565ab0c/ComputeShaderSort11/ComputeShaderSort11.hlsl)，固定 revision **1ad8f0f6a3e4d9be7e54ca52640ac12b6565ab0c**；已读完整 shader、[host GPUSort](https://github.com/walbourn/directx-sdk-samples/blob/1ad8f0f6a3e4d9be7e54ca52640ac12b6565ab0c/ComputeShaderSort11/ComputeShaderSort11.cpp) 的 level/transpose 调度和[根 MIT 许可](https://github.com/walbourn/directx-sdk-samples/blob/1ad8f0f6a3e4d9be7e54ca52640ac12b6565ab0c/LICENSE)。未构建或运行 donor。
- 另检索既有 Wicked pin 的排序相关文件；bitonicSortHF.hlsli 只有资源声明，不将它冒充完整排序实现。
- 论文/技术资料沿用本账本已读 DAIS §3–4、§6、Appendix A、OSS preprint 及 CPS GPU Pro 7 README。此次未重新提取 PDF 全文，不新增论文实验结论。
- 重新核对 [WebGPU Resource Usages](https://gpuweb.github.io/gpuweb/#resource-usages) 与 compute timestamp 描述：compute 每个 dispatch 是 usage scope；copy/clear 在 pass 外。规范为读取时 living spec，不是 GTX1650Ti 浏览器能力证明。WGSL relaxed atomics/组同步边界沿用前文规范记录。

### 源阶段到拟实施阶段

| 源入口/依据 | 本地产物与消费者 | 保留条件与本地差异 |
|---|---|---|
| Forge CalcFullBary/Interpolate2DWithDeriv，原本地 Winner 数学 | Geometry owner 的 setup、lazy witness、hot/cold record → Appearance/Lighting | 保留透视、近裁剪、退化、finite-difference；只改变物化/复用，不新增独立 decoder |
| Microsoft BitonicSort + host level=2..block 循环 | 64-key tile primitive runs → guaranteed local setup requests | 保留完整比较/交换/组同步；64元素全部在一个workgroup，将host level循环移入shader；key/lane成对移动、相等按lane定序、valid独立；不移植全帧transpose及CPU回读 |
| CPS RequiresPerPixelShading/ComputeShaderTileCS | 固定空间层级与局部fine模板 → 独立signal work | 保留coverage、边界拒绝、零灯完整输出；其GBuffer事实不能当本地免费；DomainKey/有界proof是本地扩展 |
| OSS RenderTaskPrepare/RenderTaskIndirectDispatch | active/proof/admitted request counts → GPU indirect | occupancy/count/payload后消费的组织参考；不移植Unity/RT/Htex/GI，不以稀疏任务名义隐藏全容量工作 |
| 实际 Appearance DAG / field identity / interval / TextureVariation | publication profiles、候选/数值/共享三合同 → FieldStore/固定树 | 完整版本、seam/filter/support/anchor；Unknown局部fine，operation budget不截断后accept；无完整单一donor |
| 现有 lighting_direct::re_direct_physical / SurfaceLightingWorkPass | Ddirect transport及异常ColoredResidual → packet/reconstruct | 正常Lambert因子分离，保留coat/view/shadow/π及finite guard语义；specular/coat/IBL不简化，不提升Filament采用等级 |
| WebGPU usage scopes / WGSL atomics / 现有资源owner | reserve/produce/commit、独立indirect、兼容pass编码、pin/retire | 无全局自旋、无当前帧CPUwork回读、无私有submit；state原子不替代多word payload发布 |

缓存近似误差与空间误差合成、固定树证明、成本准入为具名本地复杂方案，仍须在实际实现前对修改部分核读完整依赖；各实施阶段完成相关数值/覆盖/真实GPU消费检查，通过后推进；完整新链再作生命周期/质量/同条件性能正式验收。仅记录设计来源，不登记为完整 CPS/OSS/Forge/Microsoft 迁移完成。

### 2026-10-04 Phase 0：静态核读完成，未实施

完整清单：[Phase 0身份/消费者/容量审计](../archive/surface-work-v3-cost-bounded-final-refactor-phase0-inventory-2026-10.md)。固定production代码14c17078，Phase0开始HEAD bc274708；没有生产改动、项目build/tests或新GPU采样。

再次读完整固定Forge/CPS/OSS源码并在线核对本机副本逐字符一致（9406/13298/3453字符）；本机SHA256分别9b567bf3dc106398b6462418c6457a953d2f5dc4fd797d388c50d4aec4af1d1c、bf8d9ff071965457779184bca8dc1d67c0381d0183e2f97283ea0a2142c6d2c9、523ab05a538f6366d88e83e94fd022ea70c206751f2470a00a93549f54d6cdab。Forge/CPS许可头、OSS固定根License重新核对；Microsoft固定完整shader、GPUSort阶段和MIT根许可按前文pin复核，未运行donor。

本次补明确：OSS AllocateTask本身没有本地完整capacity/overflow检查，不能把有界reservation说成已忠实移植；CPS前置GBuffer不是免费输入；Forge直接reciprocal W不覆盖本地现有齐次零/负W扩展。排序只作64-key局部分组参考，完整比对/交换/同步保留。

本地数学复用核对Winner value/DX/DY独立有效性、interval Unknown/除零/pow/坐标导数分支、texture wrap/mip/filter/halo与sample CSE、完整DAG身份、原lighting有限性/颜色合同。当前texture query尚无最终operation/visit总预算；普通UV2无独立chart、Product无authored UV2格式、deformation revision不证明当前/previous属性producer已完成。IOR、coatValidity、packet semantic消费缺口在Phase0清单登记，不通过删除材质功能掩盖。

论文资料沿用账本既有DAIS/OSS/CPS详细资料核读，本次未重新读PDF全文。复杂实现前继续核读实际修改的完整依赖，相应阶段GPU/数值检查与最终正式性能分别记录；本条仅标静态调查完成，不提高任何port/adoption/claims。
### 2026-10-04 Phase 2：Geometry owner 与 bounded setup 已实施

Phase 2 实际实现位于 `SurfaceCellGeometrySetup`、`GpuSurfaceCellGeometryAbi`、`SurfaceGeometryPass`、`SurfaceFrameResources` 与 `SurfaceOptimizationCapacity`。Microsoft `ComputeShaderSort11` 只作为固定比较/交换网络的阶段参考；本地 64-key tile run leader、prefix、SetupRef、memo generation、capacity reservation 和 WebGPU bindings 是本地集成，不宣称完整上游排序算法移植或 adoption 完成。

生产链已删除 `cell_ensure_direct_geometry` / `cell_direct_setup` 及容量不足后的 consumer 解码；setup producer 统一写 local arena，Geometry/Appearance/Lighting 继续消费唯一 GeometryRecord。Phase 2 真实 GPU 小链已验证固定 sort、local/memo 独立容量、overflow 局部正确性、mixed map、空帧与移动覆盖；未提升正式 claim/adoption 或性能结论。

### 2026-10-04 Phase 3：前置更正与 Field/证明预算实际切换

实查 2ae78f33 的 Phase 2 记录不能证明 local 满表/同步/memo/hot-cold 完成，本轮更正生产链及记录。重新核读固定 Microsoft MIT 的 [完整 ComputeShaderSort11.hlsl](https://github.com/walbourn/directx-sdk-samples/blob/1ad8f0f6a3e4d9be7e54ca52640ac12b6565ab0c/ComputeShaderSort11/ComputeShaderSort11.hlsl)：保留比较结果先读、同步后写、再同步。64-key/run/prefix 与 guaranteed local refs 为本地集成；不移植全帧 transpose。

完整核读既有 Apache-2.0 OSS pin 473a59bbcdd30e3366cc567d66a5a97353620d48 的 [ShadelAllocator.cginc](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/ShadelAllocator.cginc) 与 [VirtualRenderTexture.cginc](https://github.com/WeakKnight/real-time-seamless-object-space-shading/blob/473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/VirtualRenderTexture.cginc)。参考阶段/occupancy/filter/有限容量；不照搬后验overflow或Unity/Htex绑定，不宣称上游完整adoption。

| 来源/本地依据 | 本轮真实实现 | 分支/检查 |
|---|---|---|
| Microsoft BitonicSort读/写双同步 | uniform直分组、mixed64网络及run prefix | 空lane/相等key/64 distinct真实GPU |
| OSS mapped/occupancy/filter与原Store发布分派边界 | local保证、optional frame memo；bounded Field reserve/publish/commit | memo满/Reserved拒绝/完整miss输出 |
| 本地原DAG/interval/TextureVariation及既有DAIS/Forge数学 | 8-word候选、完整32-word profile、UV canonical/support/anchor、获准support | complete identity/Point≠domain/版本/side/Unknown |
| 具名本地SharedProofBudget | 所有family共用R/2、64 SSA nodes/4 queries/32实际hierarchy visits/8 lights | 超限Unknown，RGBA reuse，保留舍入与wrap/LOD |
| 本地单Geometry产品ABI | hot128B+按union cold，14语义C/X/Y，物理alias | 实际producer→reader最大误差9.56e-8 |

WGSL workgroupUniformLoad 按 [WGSL规范](https://www.w3.org/TR/WGSL/#workgroupUniformLoad-builtin) 使用，uniform路径不会在不一致控制流中执行barrier。API绑定/indirect copy/生命周期为本地集成。

完整实现与实际检查见 Phase 3实施记录；45 targeted tests、GPU组件、production完整小链和Showcase短诊断通过。未运行donor工程，未提升claims/完整来源采用、跨浏览器/连续质量或历史性能验收。Phase 2旧“已验证memo”等完成声明已更正，不以源码正则或虚假consumer充当证据。

## 2026-10-05：Phase 4 固定树/source/provider 实施核读与映射

实施前重新完整核读并在线核对既有 Apache-2.0 pin：Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl`（RequiresPerPixelShading、coarse/full、DEFER_PER_PIXEL、零灯与完整写回），OSS `473a59bbcdd30e3366cc567d66a5a97353620d48/ObjectSpaceShading/Assets/Shaders/Resources/RenderTaskProcessing.compute`（occupancy→task、actual offset/count→indirect）及根 `License`。同时复读两份固定 README、OSS preprint 的 pipeline/gradient/occupancy/task 与 DAIS 的 triangle memo/interpolation 相关部分；具体 URL/许可证与完整源映射沿用前文。

检索/来源边界：这些既有完整实现覆盖固定区域 eligibility/fine 与占用任务调度；没有单一 donor 覆盖本项目三合同、全 closure bounds、完整DomainKey及独立 Field/Signal 四child树。因此本轮具名为本地 FixedDomainTree/SharedProviderProof 方案，沿用原 interval、Geometry/TextureVariation 与实际Lighting数学，不宣称完整 CPS/OSS 算法移植或 adoption。

| 来源阶段/本地依据 | 实际生产实现 | 不变量/失败覆盖 |
|---|---|---|
| CPS RequiresPerPixelShading→coarse/full 写域 | 16 quad/4 parent/1 root，四child归并与parent重判 | rejected parent保留child；不枚举任意member子集，空/constant/逐点hit退出 |
| OSS occupancy/task + actual counts | 覆盖内真实source→并行rank→直接slot/packed maps→Field/Signal consumers | 每map word唯一writer；完整map reservation后发布，满额implicit fine不漏工作 |
| 原DAIS/Forge/本地Geometry interval与字段证书 | world/support范围归并，child residual转换到parent anchor plane | outward rounding、normal/roughness/coat/view原规则保留；parent不能只AND child safe |
| publication完整 interning及连续域 | 实际DomainKey、dependency-group相等复用、Field source先于Signal identity | side/generation/deformation/必要seam；保留合法跨meshlet连续性；仅UV2限制local表示 |
| 实际Cluster/LightDatabase/Lighting provider | 同完整cluster充分条件、同node/coverage provider复用、8 punctual风险上限 | 不比较不同cluster完整列表，不缩减heavy合法光源集合；无receiver证明direct fine |
| 本地有界reservation/prefix协议 | provider typed kind4并入原R/2总账，workgroup一次预留，root/parent优先 | 八次有限CAS；满额/竞争Unknown，不自旋、不部分接受proof；修复实测有空位却只接纳8/21的问题 |

实际验证：52 targeted tests；17 tree/domain/provider、8 parent、10 Field与12 selected Field→Signal GPU用例；26 module两个Store生产链完整HDR；Showcase短smoke可用。累计generic counter drop=1，采样帧计数/Surface coverage完整，未用短采样作性能或完整质量判定。详细命令/身份/边界见[Phase 4实施记录](../archive/surface-work-v3-cost-bounded-final-refactor-phase4-implementation-2026-10.md)。未运行donor工程，未提升正式claims或完整来源采用。

### 2026-10-05 Phase 5：mask demand / factorized direct diffuse

2026-10-05继续实施核对：再次完整读取固定Filament `41f996de8fcc2d6b60b73159aa1bc44a05a40700` 的 `surface_brdf.fs`、`surface_shading_model_standard.fs`，并在线核读完整 [surface_material.fs](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_material.fs)。该revision的`common_material.fs`路径不存在（404），没有以不存在文件作为来源。`surface_material::iorToF0(transmittedIor,incidentIor)` 的完整公式 `((etaT-etaI)/(etaT+etaI))^2`、`computeF0` 的dielectric/metal混合映射到Surface唯一worker的field7→dielectric F0→原GGX/IBL；coat仍固定IOR1.5，未扩展到Filament更多模型。field14方向validity为本地normal-product消费协议，与field13相同：无有效mapped方向使用当前Geometry的合法默认方向。NumericGuardTransport加入实际IOR DAG envelope；正常transport仍不绑定IOR，但完整guard不能漏掉它。来源核读和新增数值/真实GPU消费检查分别记录，不提升完整adoption。

实施前完整复读既有 Apache-2.0 固定 Intel CPS `63ad5c1adafbfcc2869a200f50a5ea11f28b4887/ComputeShaderTile.hlsl`、README及 OSS `473a59bbcdd30e3366cc567d66a5a97353620d48/RenderTaskProcessing.compute`、README、根`License`。重新下载并核读 Filament `41f996de8fcc2d6b60b73159aa1bc44a05a40700` 的完整 `shaders/src/surface_brdf.fs`、`surface_shading_model_standard.fs`、`surface_light_directional.fs`、`surface_light_punctual.fs` 和 Apache-2.0 `LICENSE`；URL沿用R03 pin，本机副本在`.local/surface-repair/sources/Filament-*`。复读OSS preprint的occupancy/task pipeline，DAIS既有详细插值资料作为几何依据，不引用上游实验收益。

| 源函数/阶段 | 本地生产阶段/产物 | 保留条件与本地扩展 |
|---|---|---|
| CPS coarse/full独立写域与完整零灯覆盖；OSS occupancy→actual task/indirect | mask→formula transient value；仅StableCache narrow admission；unique target queues→indirect | mandatory容量独立于cache队列；满额仍完整求值；无全请求恢复或CPU控制 |
| Filament `Fd_Lambert/isotropicLobe/clearCoatLobe/surfaceShading`；原本地 `re_direct_physical` | current numeric proof→Ddirect transport/ColoredResidual→packet→Store→cheap compose | 原GGX/Schlick/Kelemen/coat attenuation、provider/visibility/π完整保留；异常combined finite guard仍原计算；不把Filament的更多模型/效果宣称已port |
| Filament directional/punctual incident与完整灯循环 | dirty Lighting actual field reads；原sun/cluster/fallback/VSM→独立signal | 不缩减真实光源列表；transport-only跳过不影响其值的BRDF；其他dirty lobe保留完整原算法 |
| 本地 publication/asset格式与WGSL dispatch边界 | 当前GPU参数DAG envelope、实际provider/LUT envelope、address semantic、complete key/proof/source合同 | 本地 NumericGuardTransport；不依赖过期CPU值/author range；unsafe保留显式residual；先发布后lookup，无额外submit/readback |
| 本地Store状态与queue/fence生命周期 | reserve→Produced→后续commit→ref；完整namespace协同重建 | 弱CAS有界、pin、generation/version分域、abort不推进有效身份，普通帧不清persistent池 |

未找到覆盖本地pre-material三合同、cost admission、完整guard证明与WebGPU Store消费的单一donor。组合方案明确为本地实现，来源核读、实现、GPU诊断与正式采用分别记录；不提升R01–R24、adoption或claims。实际检查与剩余边界见[Phase 5记录](../archive/surface-work-v3-cost-bounded-final-refactor-phase5-implementation-2026-10.md)。

2026-10-05 canonical→screen 包含性修复仍属上述本地数学集成：`cell_scalar_footprint`的既有透视/一像素差分区间→`cell_parameter_support_covers`的完整quad value/DX/DY包含判断→证书producer按UV family复用→screen tree/Store消费。不另移植新interval算法；保留既有向外舍入、分母穿零Unknown及局部screen proof/fine路线。原address46/48没有producer，不能作为证明；本次删除该读取。10个真实GPU数学用例包含正常成功、三个UV越域、负cell、梯度越包络/W穿零/Unknown，隔离原函数确实错误接受三个越域和梯度用例；27-module六帧与1080p smoke完成，不提升正式adoption/画质/性能状态。

Phase5.5实施前再次核读上述固定Forge/CPS/OSS完整shader及Apache许可，复核DAIS triangle/reference与低频分离说明。阶段映射：Forge `CalcFullBary/Interpolate2DWithDeriv`→Geometry-owned必要point/CXY witness；OSS `AllocateTask/RenderTaskIndirectDispatch`→GPU实际受理typed slot及indirect count；CPS `RequiresPerPixelShading/DEFER_PER_PIXEL`→固定局部拒绝/完整fine覆盖；DAIS triangle buffer→共享setup与唯一record。donor不含本地typed interval pool/三合同/完整Store规则，本次physical lowering具名为本地Bounded Surface Frontend方案。typed请求kind/state+结果slot→Field support/tree/Store，以及lazy witness/formula refs/预算的直接consumer映射与验证状态见[Phase5.5记录](../archive/surface-work-v3-cost-bounded-final-refactor-phase55-implementation-2026-10.md)。该阶段已完成记录中的GPU/成本检查，不提升完整来源采用。

Phase6的选择性reset、stable settings/BG/view、resource tuple fast path、label分类缓存、setup scratch owner及queue-fence resize admission均为本地确定性ABI/绑定/生命周期集成；没有另改interval、树、BRDF或donor算法。背景与Surface重建合并只合并compute pass，保持coverage反集/集合的互斥写域及独立dispatch，不依赖彼此payload；copy/clear/staging在pass外，Store Produced→Published→ref和其他真实发布依赖保留独立pass。真实8帧poison链、10项Renderer生命周期与CPU热点诊断见[Phase6记录](../archive/surface-work-v3-cost-bounded-final-refactor-phase6-implementation-2026-10.md)，正式质量/性能/adoption仍待Phase7，不以capacity/创建量下降冒充正式收益。

## 2026-10-06：B1 固定公式重新设计与本地集成

沿用SF07固定revision与Apache-2.0许可，完整UbershaderProvider/MaterialProvider先核读，随后复核SF03/The Forge插值、DAIS和NVIDIA shader profiler动态private-array资料。SF07的getMaterial/createMaterialInstance只作为预构建家族/参数实例参考；其中constrainMaterial、UV数量限制及default material替代不移植。

具名本地Exact Fixed Surface Formulas：FixedSurfaceFormulas的完整root/coordinate结构匹配→GpuAppearanceDagAbi发布leaf/factor/sample descriptors→surface_fixed_formulas固定颜色/scale/clamp/occlusion/signed-normal公式→真实Surface fields/guides/Lighting/Reconstruct。共享采样按原compiled sample/product identity；Product raw/moment解码保持独立语义；未匹配完整graph进入ExactAppearanceDag而不截断。数值参数不改变家族，zero→nonzero保留动态依赖。source sampler/UV0-2/normal validity/IOR/coat与原接口一致。

来源不含本地matcher/ABI/Generic/packed Product sampler，此组合是本地方案。实施与验证状态只见执行计划§6.6及后续核对；未提升完整donor adoption、正式质量或性能claims。

## 2026-10-06：Surface R2来源核读与拟实施映射

本条目保存`SURFACE-2026-10-06-R2`的固定来源与原R2-00–05映射；旧任务现在只在执行文档附录H.5追溯，不能作为R3推进路线。**来源边界：指定源入口已核读，未运行完整donor工程；下列来源不提供本地完整CXY/频率/packet/arena/六RGB合同，不提升完整采用。** 实际源码与检查只看执行文档§6.11；移除此前互相矛盾的“R2代码未实施/已有实现”阶段副本。

检索先覆盖完整可核验实现：Blender Cycles SVM编译/执行与GPU shader排序、Filament预构建材质实例、The Forge visibility shading、FidelityFX ParallelSort；再核作者论文与WGSL规则。Falcor的MaterialType/instance分离有参考价值，但DXR/SER/interface/descriptor arrays不提供可直接使用的WebGPU Appearance VM，未选为算法donor。没有找到同时覆盖本地完整scalar IR→CXY、内部uniform提取、有限PSO、无CPU控制packet、arena融合与六信号合同的单一实现。组合方案是本地设计，不冒称完整Cycles/Filament/Forge移植。

### 固定源、许可和明确选用边界

| 来源 | 固定revision / 具体源入口 | 许可与选用范围 | 不采用的行为 |
|---|---|---|---|
| SF10 Cycles SVM | `67807e1800cc48cc7bff3c793525e1179a4d64ca`（v4.5.3）；[scene/svm.cpp](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/scene/svm.cpp)、[kernel/svm/svm.h](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/kernel/svm/svm.h)、[util.h](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/kernel/svm/util.h)、[math.h](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/kernel/svm/math.h)、[image.h](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/kernel/svm/image.h)、[shader_graph.cpp](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/scene/shader_graph.cpp)、[shader_nodes.cpp](https://github.com/blender/blender/blob/67807e1800cc48cc7bff3c793525e1179a4d64ca/intern/cycles/scene/shader_nodes.cpp) | 所列Cycles源文件头Apache-2.0；不将整个Blender仓库许可概括成Apache。选semantic nodes、连续float words、last-user生命周期、一次query多分量输出 | 私有`float[255]`驻留假设、无CXY的node ABI、compile overflow后清空shader、CPU超越函数fold与可能改变异常/舍入的化简 |
| SF11 Cycles GPU shader work | `351e555acfd3be40d2702bf36cad50b02505d831`；[intersect_closest.h](https://github.com/blender/blender/blob/351e555acfd3be40d2702bf36cad50b02505d831/intern/cycles/kernel/integrator/intersect_closest.h)、[state_flow.h](https://github.com/blender/blender/blob/351e555acfd3be40d2702bf36cad50b02505d831/intern/cycles/kernel/integrator/state_flow.h)、[parallel_sorted_index.h](https://github.com/blender/blender/blob/351e555acfd3be40d2702bf36cad50b02505d831/intern/cycles/kernel/device/gpu/parallel_sorted_index.h)、[path_trace_work_gpu.cpp](https://github.com/blender/blender/blob/351e555acfd3be40d2702bf36cad50b02505d831/intern/cycles/integrator/path_trace_work_gpu.cpp) | 所列Cycles文件头Apache-2.0；选shaderKey/有限partition、count/prefix/scatter或local bucket、统一shade kernel | host回读queue counter、选择下一kernel/排空队列循环；上游全局排序不自动保证workgroup/run一致，不能漏本地packet阶段 |
| SF12 FidelityFX ParallelSort | `0c539948c8d196ae338d91efbc8ca495f1ea0d1d`；[FFX_ParallelSort.h](https://github.com/GPUOpen-Effects/FidelityFX-ParallelSort/blob/0c539948c8d196ae338d91efbc8ca495f1ea0d1d/ffx-parallelsort/FFX_ParallelSort.h)、[VK/ParallelSort.cpp](https://github.com/GPUOpen-Effects/FidelityFX-ParallelSort/blob/0c539948c8d196ae338d91efbc8ca495f1ea0d1d/sample/src/VK/ParallelSort.cpp)、[LICENSE](https://github.com/GPUOpen-Effects/FidelityFX-ParallelSort/blob/0c539948c8d196ae338d91efbc8ca495f1ea0d1d/LICENSE) | MIT；完整radix阶段可复核。仅候选，未选为默认R2生产算法 | 默认4-bit radix的32-bit key需8轮×5dispatch，不能给常量/轻材质强加40dispatch；不搬Wave lane映射/zero setup除零，不将sort认为有完整业务overflow恢复 |
| SF07 Filament有限材质 | 沿用`bb360e80259167c986e94db7b70153bcdb92c0e1`；[UbershaderProvider.cpp](https://github.com/google/filament/blob/bb360e80259167c986e94db7b70153bcdb92c0e1/libs/gltfio/src/UbershaderProvider.cpp) `getMaterial/createMaterialInstance` | Apache-2.0；有限预构建家族与实例参数分离的结构参考 | unsupported组合裁剪、UV数量限制与default材质替换，不当作完整General VM donor |
| SF03 Forge局部Geometry→shade | 沿用`cd5046893faba2dc7869243873bf01f02a6f0df9`；前文固定VisibilityBuffer2 utilities与shade consumer | Apache-2.0；插值→局部纹理/材质读取组织与透视数学 | native bindless、完整Forge BRDF、不同facing/clip/guard不搬；本地完整CXY/Winner数学为权威 |

引用或复制选定源码时保留相应license/notice与source function provenance；只有写入账本不证明已经复制或遵守完成实现的全部采用要求。SF10和SF11是不同pin，不能混成一个未核验的“最新版Cycles”。

### 源函数/阶段 → 本地目标 → consumer与必要分支

| 源函数 / 阶段 | 原始输入 → 输出 | 本地目标 / 任务 | consumer、保持分支与本地扩展 |
|---|---|---|---|
| SF07 `getMaterial/createMaterialInstance` | material功能结构→已构建程序与参数实例 | ProgramTemplate/MaterialSnapshot/ExportPlan，R2-01 | publication→完整fixed家族/General；数值和texture handle不制造新PSO，结构完整比较，非匹配不替换材质 |
| SF10 `svm_eval_nodes`及vector/image node | node stream/float stack→完整shade数据 | Typed Appearance Tape interpreter，R2-02 | S5→ExportPlan sinks；保留operation全语义，本地增加类型/点域、完整u32引用、CXY/nested queries/raw/moment、f32 word SoA，不照抄private stack |
| SF10 `stack_load_float3/stack_store_float3`、`svm_node_vector_math` | 连续3 float words→向量operation结果 | 真实宽度与可证明vector融合，R2-02 | 完整General所有field/guide；未匹配融合仍在同VM执行完整scalar，不用RGB/CXY混槽 |
| SF10 `svm_node_tex_image` | 坐标/资源→color及alpha | 一query完整多输出语义，R2-02 | early RGB/late coord共享liveness；保留sRGB RGB/linear alpha、LOD/wrap/filter/normal validity；sampler/产品moment为本地完整集成 |
| SF10 `stack_size/stack_find_offset/stack_clear_users/find_dependencies/generate_svm_nodes/compile_type` | 完整graph/消费者→连续栈槽与node顺序 | Typed word分配/last-use/sinks，R2-02 | 分配与内部最后读者＋tuple sink共同定义释放；上游first-fit不代表压力最优调度，超限必须完整执行策略，不清图当成功 |
| SF10 `ShaderGraph::clean/constant_fold` | graph→裁剪/公共表达式/常量优化 | Uniform Publication独立本地算法，R2-02 | 内部uniform子图→GPU update→matching-version varying输入；依赖和事务全保留，不机械移植JS/CPU folding、`x*0`或非线性过滤交换 |
| SF11 closest intersection及`integrator_path_next_sorted` | intersection shader ID/partition→sort key | dense template×有限resource partition，R2-03 | S4 count/prefix/scatter；template不同于material实例/缓存身份，不用dirty mask指数扩bucket |
| SF11 parallel sorted index及`compute_sorted_queued_paths` | queued states/counters→同类有序indices→统一shade | Program-Coherent WorkRun/Packet/indirect，R2-03 | S5固定worker；本地增加同template packet、run tail/valid lane、原destination/mask、zero/tiny完整indexed和互斥写域；原队列未处理项不能丢 |
| SF12 setup/count/reduce/scan/scanadd/scatter | 32-bit key/payload→radix sorted key/payload | 仅后续有净收益的R2-03物理候选 | count/bin基线不依赖radix；portable WGSL/subgroup按真实规则重写，N=0显式分支，业务overflow与capacity由本地owner保证 |
| SF03 `CalcFullBary/Interpolate2DWithDeriv`→shade | visibility/triangle→插值及局部材质输入 | Local Surface Completion，R2-04 | 同owner arena frame/resident来源→Appearance；完整/partial/zero prepared，各reader同代；Product 16 bindings和live/retired/arena目录是本地接口设计 |
| 当前生产Lighting/Reconstruct原数学 | material/Geometry/providers→六信号→HDR | Six RGB Signals，B2-02/04/05 | 原六路、加法分组/guard/AO scope/preExposure/color保留；格式/state/rate/version为本地合同，不提升Filament BRDF完整adoption |

所列本地新增CXY/频率/sinks/packet/arena/RGB算法不能拆成小胶水来豁免完整分析。可复用现有数学与资源owner；无完整donor处有具名方案、输入输出和失败条件，验收责任见执行文档V01–V12。

### 论文、WebGPU约束及采用退出条件

[Laine/Karras/Aila，Megakernels Considered Harmful，HPG 2013](https://research.nvidia.com/publication/2013-07_megakernels-considered-harmful-wavefront-path-tracing-gpus)是第一方论文入口：wavefront一致工作可减divergence/private压力，同时存在queue/调度成本。它不提供EEngine性能保证，也不能泛化为禁止局部Geometry→Appearance融合。

[WGSL subgroup execution](https://www.w3.org/TR/WGSL/#subgroup-execution)为living spec参考（本轮核读2026-10-06），local invocation index与subgroup lane/划分不能机械等同；[WebGPU limits](https://www.w3.org/TR/webgpu/#limits)及whole-buffer usage约束由实际adapter/device协商决定。不能因为HLSL可WaveSum/Prefix就宣称WGSL portable版已完成；16 storage bindings是本地首要profile规划，需要真实设备与生产pipeline验证。

来源采用必须依次补齐：固定源分支逐项核对 → 本地实际实现/差异 → 独立CPU/WGSL数学和完整合法General → 新主链真实GPU消费/失败/结构 → 同质量全成本。本条目不提升完整上游 adoption；实际覆盖由执行文档维护。SF10是typed VM/liveness参考，SF11是程序一致工作参考，SF09是portable scan参考；本地频率、packet、arena、六RGB协议分别承担责任，SF12仍仅候选。旧Phase/Store/Winner owner映射只用于追溯，不能转授当前生产链。不得从source table、文档校验或旧固定公式测试推导阶段通过。

## 2026-10-07：R3 Appearance 工作域的来源边界

本次只重构母稿与执行计划，复用前文固定pin/许可/已登记函数，不新增来源核读、实现或adoption声明。具名本地方案为 **Resource-aware Appearance WorkPlan**：完整IR/坐标CXY/资源版本/consumer依赖输入→频率/计算域/值引用/实际miss-dirty工作输出；未知依赖完整direct，不把filter与nonlinear任意交换。

| 已登记来源/阶段 | R3复用目标 | donor未覆盖的本地责任 |
|---|---|---|
| SF10 `ShaderGraph::clean/find_dependencies`、SVM compile/liveness | 现有IR依赖/typed执行基础，B1-01/02 | 资源查询uniform频率、GPU更新版本/dirty事务、原CXY与全部consumer；实施前核完整源/本地分支映射 |
| SF03 `CalcFullBary/Interpolate2DWithDeriv`及既有本地扩展 | 唯一Geometry/mapping→Appearance输入，B1-03/04 | 零负W、实际address需求与miss/dirty union，不构造第二owner |
| SF06域任务/virtual sample机制、SF11 count/prefix/scatter | 实际域值/独立需求及有限工作组织参考，B1/B2/C | 不提供通用材质DAG精确bake、完整cache identity/容量/唯一writer/失败恢复；不复制旧协调链 |

R3完整新算法实施前仍须核具体固定源函数/关键分支/输入输出/失效与降级，缺完整donor时按根AGENTS补检索范围与本地决策。此条是来源覆盖边界与实施责任，不假称本轮又搜到了完整donor或已有GPU消费证据。

### R3 B1 资源依赖频率实施边界（2026-10-07）

实施前重新打开SF10固定`shader_graph.cpp`（完整`find_dependencies`的链接遍历/去重）与`svm.cpp`（dependency/stack生命周期入口），复核Apache-2.0头；沿用既有完整IR、GPU sampler/moment/CXY数学，不移植上游CPU folding或私有stack。Cycles没有本地GPU查询uniform发布/TextureResidency事务的完整donor，具名本地Resource-aware Appearance WorkPlan继续承担此职责，不声明完整上游采用。

本地映射：完整ancestor/UV依赖→`compileAppearanceExecutionPlan`的frequency/workPlan与boundary refs；原resident/Product query→GPU更新producer同数学；matching-version uniform→fixed/General读取；constant mask→真正sample需求/Geometry闭包；`TextureSurfacePublication`实际每资源revision→仅相关更新域dirty；publication submit/abort及immutable源republish→版本发布/退休。保留未知/空间输入完整sample-dependent、normal/moment validity、原footprint/过滤、资源profile与16 Surface storage限制。编译预期与真实Surface更新值消费已在执行文档§6.11登记；支持过的Surface Product过滤仍按既有SF07合同，不能把测试人工构造的uniform查询外推为任意DAG精确bake。来源仍是本地集成与参考，不提升完整上游算法adoption或历史性能claim。

### R3 B2 值版本与Temporal直接消费边界（2026-10-07）

本地确定性集成 **AppearanceValueRevision**：完整numeric/资源dirty与GPU更新值变化→唯一publication边界的scene generation/value revision→TemporalFacts的既有变化检测及reactive→原FSR消费者。保留原hash作为变化检测而非cache equality proof；版本耗尽的0状态拒绝history，scene republish恢复。GPU值比较、提交/abort、FrameGraph读写顺序和binding容量随边界同迁；删除无reader的CPU fieldWords/directory，不把其副本当版本owner。没有新增Temporal重投影/降噪算法，沿用已登记的本地TemporalFacts与原FSR数学，不声明新增上游采用。

驻留更新的本地胶水同步Surface与Coverage的sampler minimum mip和route revision，保留编译时sampler/UV快照；abort保留上传与caster失效重试，submit后才承认owner变更。此处不增加过滤算法或LOD近似。非恒定普通Product与base/coat moment沿用SF07已规定产品语义并补真实Surface消费；不把alpha fragment仍保留原求值路径称为新的uniform-folding完成。阶段核对与原始未关闭失败见执行文档§6.11，本账本不提升adoption。

本地验证映射：`surface-coverage-value-gpu.mjs`把实际TextureResidency stage/promote与GpuAppearancePublication syncRuntime/encodeWorkPublication接到既有resident查询和生产rasterCoverageFragmentWgsl；其平面顶点与独立 authored mip阶跃只是夹具。测试不替代完整meshlet/VSM owner验证，不新增或宣称上游算法采用。

### C启动来源核对与本地精确缓存边界（2026-10-07）

先检索完整GitHub实现，再核论文：继续检查SF06固定OSS `473a59bbcdd30e3366cc567d66a5a97353620d48`（根`License` Apache-2.0），完整`RenderTaskProcessing.compute`、`ShadelAllocator.cginc`、`VirtualRenderTexture.cginc`；核host的allocation/task/history绑定与逐instance编码，以及`VirtualRenderTexture.cs::SwapBuffers`。三份shader本地冻结文件与固定revision的raw原文规范化换行后相同。raw SHA256依次为`523ab05a538f6366d88e83e94fd022ea70c206751f2470a00a93549f54d6cdab`、`7e805dda6ae8eb3c053b7fa25394c26fe9717f3503d9922ac9ed04c2abb59b79`、`3e6ed3b9e4de27443d9cc206045b3f849f466423748b1d1f5da7baa219218829`。只核所列profile，未构建上游、未核全部GI/ReSTIR/Htex工程。

| 完整源入口/阶段 | 本地C中的对应责任 | 保留语义及明确差异 |
|---|---|---|
| SF06 `RenderTaskPrepare/RenderTaskIndirectDispatch` | 当前request→actual miss/unique work→finite family args | 实际需求形成GPU工作；不采用源逐instance CPU dispatch，也不把task count冒充heavy执行次数 |
| SF06 `ShadelAllocator::Allocate/ResolveAddress/IsOverflow` | optional容量、slot admission与complete direct恢复 | 零需求不分配、地址/容量明确；源后验overflow不是本地准入证明，不搬默认size classes作为key/value ABI |
| SF06 `VRT_ReadRemapInfo/VRT_ReadTexture/VRT_SampleHtexture` | ValueRef/SampleMap与原结果reader | 未映射状态明确；源chart/Htex邻域过滤未选为精确point cache，不用缺页debug色代替原值，不宣称seamless OSS port |
| SF06 host/history binding、`SwapBuffers` | 同帧producer→reader与submit/abort/retire | 只参考读写角色；本地必须提交才推进，不照搬Unity执行/销毁或GI状态 |

进一步检索“Progressive Material Caching github implementation”、GPU material cache与SHARC公开工程；SHARC仓库/readme仅作radiance-cache候选识别，未选择其空间量化算法，未宣称核读/移植该完整库。本轮未找到同时满足完整AppearanceInstruction、原CXY、full equality、多word发布与WebGPU无损回退的完整donor。

已读作者论文[Progressive Material Caching，arXiv 2305.07238v1](https://arxiv.org/html/2305.07238v1) §2–3及结果/限制，DOI `10.1145/3550340.3564223`，与GPUOpen公开稿对应。它提供高层昂贵子图、lookup命中跳过子图、miss原求值的决策参考；其UV虚拟texel量化、双hash作为相等、32-bit压缩值/64-bit CAS和OpenCL执行不适用本地精确合同。论文公开许可不等于可移植源码许可，未找到可核验的完整该论文GitHub实现，不宣称PMC port或其性能数字适用于EEngine。

选定具名本地方案为母稿§10.4的 **Exact Closure Cache Publication**：完整immutable closure→真实输入key→已发布request-index nomination→唯一miss→值发布/pin/generation→原consumer；弱CAS/碰撞/满/abort进入完整direct。首个生产准入已接通 `GpuAppearanceDagAbi`、`SurfaceWorkRuntime` 与现有 Geometry→Appearance→Lighting/Reconstruct 链，范围限定为一个实际 lit surface 的 exact closure；一个 cache record 只发布一个昂贵 varying closure，同像素其他 varying 字段保留 residual direct mask，不共享第二 owner。请求表、完整 key、nomination、value store 和 optional OFF 都位于既有 Surface control allocation，未增加 Product 第17个 storage binding。真实 GPU 用例覆盖普通冷 miss、持久 hit、局部容量拒绝、uniform/route revision、abort、resize、cached FrameGraph 重放与 namespace generation 边界；CPU 合同另核多 varying candidate 与 residual 结构。

2026-10-07跨dispatch修复属于同一具名本地方案的ABI/生命周期集成，不新增算法来源：request在唯一Geometry局部值存活时完成residual；hit/overflow直接完成guide，bounded miss请求保留12-word tangent/TS/validity供最终guide消费。resolve只计算被拒绝的cached field或读取唯一writer值，不从局部field key重建其他字段输入。扩展GPU回归覆盖Generic多varying、local normal缓存与tiny overflow，不改变原数学/支持范围。当前history物理预算、OFF工作与净收益缺口见执行文档§8，仍不提升完整采用或阶段状态。

Appearance 切片之后已接通独立六路 signal history：`SurfaceWorkRuntime` 维护两份六层 `rgba32float` 屏幕历史，Lighting 读取上一提交槽并按 Temporal Facts motion/identity 做重投影与逐像素拒绝，所有失效、首帧和版本变化回到原 Lighting；单一全屏 history writer 在 Lighting 后写下一槽，commit 才交换读写索引，abort/resize 按 GPU fence 退休。历史复用同时携带 environment/light/shadow/sun/AO、view/scene 与 publication revision，未引入通用72-word SignalStore或第二 owner。现有 `surface-work` GPU oracle 已把真实 Temporal Facts motion 产品接入同一 production graph，并覆盖首帧/稳定帧/值变更/abort 的 identity 结果；它仍不是独立六路 signal history 数值或成本矩阵，B2-NUM-001/002 也未关闭，不能提升 C 阶段或性能 claim。

2026-10-07 C修复切换替换了上一段的全屏历史纹理及writer，不再把该段的布局当当前源码。实施前重新核读固定SF06 `RenderTaskProcessing.compute`全部task prepare/args阶段及`VirtualRenderTexture.cs`资源创建、`SwapBuffers`、释放；再核PMC §2–3的昂贵子图选择/miss原求值/性能限制。revision、许可证和入口沿用本节上表，不新增或宣称PMC完整移植。本地source映射如下，检查与成本结果只维护于执行文档§8：

| 来源阶段 / 本地集成决策 | 本地producer→产品→reader | 保留边界与差异 |
|---|---|---|
| SF06 `SwapBuffers`：交换实际存储与remap，而非复制全部值 | Lighting→六RGB f32/state原signal buffer→当前Reconstruct与下一提交帧Lighting；小型quad owner recipe随角色保留 | commit才交换，abort不推进；保留原过滤/精度，删除全屏history writer/texture副本，不采用上游half/Unity生命周期 |
| SF06 task prepare/actual args；PMC昂贵子图/miss边界 | WorkPlan扣除其他字段祖先→候选→完整key lookup→唯一miss/direct | 编译权重不是GPU收益；共享query仍有consumer时不能计作被缓存删除；完整key不截断，source数学不变 |
| 本地Exact Closure Cache Publication的pin/generation延续 | request消费全部旧hit→不可变request-index nomination→miss/resolve→最后reader之后publish替换旧slot | 有界四probe替换，不等待跨workgroup；旧payload到publish才覆盖，同key唯一writer，generation不回绕；不称移植了上游eviction算法 |
| 本地容量与ABI接线 | Surface完整容量计划→现有control/request/slot与双角色signal owner→有限GPU命令 | 默认每有限bank/family预留一屏幕行request，仍受原binding/物理预算；不是输入重复或性能证明，overflow完整direct；所有active/retired计入原768MiB合同 |

### C成本方案来源复核（2026-10-07）

本轮为停止微调后的设计审查，只更新母稿§10.5与执行文档§8，不实施算法、不运行上游或本地GPU、不提升adoption。先复读SF06固定revision的完整`RenderTaskProcessing.compute`、`ShadelAllocator.cginc`、`VirtualRenderTexture.cginc`及host `VirtualRenderTexture.cs`的创建/role swap/释放；在线再次核对同pin的task源，再查完整GitHub PMC实现与作者论文。检索词为`"Progressive Material Caching" github implementation`、`"2305.07238" material caching`，作者[项目页](https://shinfj.github.io/publication/progressive-material-caching/)与[arXiv v1](https://arxiv.org/html/2305.07238v1)可定位论文；本次检索未得到满足本地精确多word合同的完整PMC donor，不声称“证明不存在”。许可证与SF06 pin沿用前节Apache-2.0；论文不是可移植源码许可。

| 核读入口/阶段 | 对母稿§10.5的约束 | 不可从来源推出的结论 |
|---|---|---|
| SF06 `RenderTaskPrepare/RenderTaskIndirectDispatch` | 实际occupancy形成任务、count/offset和indirect工作；本地仍按有限family，不按instance复制host命令 | 上游task组织不证明本地raw CXY exact keys重复，也不提供本地请求在dedup前配额的收益证明 |
| SF06 `Allocate/ResolveAddress/IsOverflow` | 容量、实际地址与历史地址需有明确owner；本地选择域进入可选协议前完整预留，失败完整direct | 上游后验overflow不是本地发布前完整容量保证；不照搬size classes或以槽数当收益 |
| SF06 `VRT_ReadRemapInfo/VRT_ReadTexture/VRT_SampleHtexture` | remap/数据reader及真实过滤分开；本地完整原值reader依赖实际producer | 上游离散chart/mip/Htex地址不能替代本地f32 C/X/Y相等，不擅自量化或采用缺页debug值 |
| SF06 host `SwapBuffers` | 同一数据产品的读写角色与remap共同推进；本地只在提交成功后推进，fence退休 | role交换不自动证明六signal失效/quality或物理预算正确 |
| PMC §2–3与§4–5 | 缓存可选昂贵子图；miss继续原计算；需结合真实材质与reuse窗口评估 | 论文的UV虚拟texel、双hash判等、32-bit压缩值/64-bit CAS与路径追踪收益不能移作WebGPU精确缓存保证 |

全成本准入、沿用已有工作域的完整请求预留、address/remaining Geometry需求拆分及跨dispatch发布为本地 **Exact Closure Cache Publication** 的设计细化，不新增同名近似效果或第二算法owner。本轮没有固定新的identity编码/record stride/槽数，不把旧实验的表示变化当完整算法移植。

来源只支撑上述责任和差异，不提供本地准入类别的实测收益。首个普通合法有收益类别、真实closure清单与集中生产证据未成立前，不提升采用状态；源码事实和当前缺口统一在执行文档§8。

## 性能模块研究映射（2026-10-11）

S2 Shadow Projection 实验来源（当时未生产采纳）：实际读取 WickedEngine MIT pin `7f776d02094571dd2c8166c7e5879d5e93d2b642` 的 `screenspaceshadowCS.hlsl`、`wiRenderer.cpp::Postprocess_ScreenSpaceShadow` 和 `lightingHF.hlsli` mask consumer，只参考独立产品/lighting消费者的架构。其half-resolution、upsample、wave/RT假设不移植。原创精确receiver reconstruction、fine descriptor leader broadcast、原16点PCF、packed count mask与owner曾冻结于 `tests/oracle/fixtures/vsm-shadow-*-v2*.mjs`（Git `7b6e6db1`可追溯）；候选曾临时接入完整Renderer并通过numeric/lifecycle，整帧A/B不支持采纳，该提交未切生产。S3已将测试转向真实生产owner，删除无人使用的三份v2 fixture，冻结旧sampling oracle仍保留。未移植donor算法，也不声明source adoption或性能收益；Cost Card、原失败/热状态与拒绝见[性能执行§3.7](../implementation/eengine-v4-performance-optimization-execution-2026-10.md#37-s2出口独立-projection-完整实验未采纳生产)。

S3实际Local/Reference映射（2026-10-11）：同一WickedEngine MIT pin的 `normalsfromdepthCS.hlsl::main` 已核读完整hot path：共享Depth halo、三点world normal与按depth discontinuity选邻居，以及边界风险。本地 `vsm_shadow_resolve.ts::shadow_receiver` 只参考Depth反投影求几何面法线的执行方向，改为完整VisibilityKey一致的两轴邻居，退化/数值风险/单pixel/缓存miss全部走现有immutable geometry；不复制halo、normal compression或近似跨surface邻居。Shadow bias有意改为camera-facing几何面，BRDF法线不改，不宣称与旧mapped bias逐bit等价。

实际读取Filament Apache-2.0 pin `764fe6cac9bdb4ba24d3d852344dfa04a5f70f75` 的 `shaders/src/surface_shadowing.fs::ShadowSample_PCF_Low` 和LICENSE，其Gaussian/comparison filtering不等于当前point box，拒绝直接移植。原创 `vsm_sampling.ts::vsm_sample_page` 从原四轴f32 offset/floor/clamp计数推导整数重复权重；二幂atlas采用 [WGSL textureGather](https://gpuweb.github.io/gpuweb/wgsl/#texturegather) 返回raw depth并重排，保留原clear0/负reference比较，非二幂或其它tap/radius在同一helper保留完整支持域。没有硬件compare、Gaussian、half-res、history或新submit。实际producer/consumer/数值/生命周期与性能资格分别记录于性能执行§3.8；这些是本地原创实现，不声明donor算法port、occupancy收益或净性能已达标。

对应[性能设计](../design/eengine-v4-performance-optimization-2026-10.md)与[执行计划](../implementation/eengine-v4-performance-optimization-execution-2026-10.md)。本节为源码研究与拟议Local/Adapt映射，**不是新方案已移植、已采用或已有GPU收益的声明**。已有native DFG与receiver聚合的来源/验证继续由原实施记录负责；不把本节候选追认为已有adoption。

| Reference / license / pinned revision | 具体执行入口 | 拟议本地映射与适配边界 |
|---|---|---|
| [Filament](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/shaders/src/surface_light_indirect.fs)，Apache-2.0，`41f996de8fcc2d6b60b73159aa1bc44a05a40700` | `PrefilteredDFG_LUT/prefilteredRadiance/specularDFG/evaluateClearCoatIBL`；硬件filtered textureLod与DFG/coat读取 | `PhysicalSkyIblResources/GpuAuthoredEnvironment`→完整seam-aware产品→`native_environment`；原oct wrap/roughness/DFG Fc-totalvisibility/single-scatter保留，不能直接把cubemap采样坐标套到octatlas。新filtering尚未采用 |
| [Filament shadow](https://github.com/google/filament/blob/f840f1e6aa65ec915f6bc8a2c67869f5ad631e35/shaders/src/surface_shadowing.fs)，Apache-2.0，`f840f1e6aa65ec915f6bc8a2c67869f5ad631e35` | `ShadowSample_PCF_Low`：4次comparison-filter fetch构造Gaussian3×3 | 仅PCF V2算法研究；当前box4×4/reverse-depth/gutter/zero必须独立数学与质量验收，不声称同核等价，不恢复已拒绝的整数tap去重 |
| [Blender EEVEE](https://github.com/blender/blender/blob/aed2b5972fc25ca8448ceaf8d98957e0065deb2a/source/blender/draw/engines/eevee/shaders/eevee_shadow_tilemap_finalize.bsl.hh)，GPL-2.0-or-later，`aed2b5972fc25ca8448ceaf8d98957e0065deb2a` | `tilemap_finalize_main`先选择已allocated/valid LOD并写最终采样产品；同目录`eevee_shadow.bsl.hh::ShadowRenderData.read_depth`消费compact地址 | Architecture reference only；自主WGSL Q publication→Native原PCF，保留完整身份与post-content-commit；不复制GPL实现，不移植task/mesh/bindless框架，不推断必然更快 |
| [AMD FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/fsr3upscaler/ffx_fsr3upscaler_accumulate.h)，MIT，`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` | Accumulate sharpening permutation只在非sharpen时另写upscaled；`sdk/src/components/fsr3upscaler/ffx_fsr3upscaler.cpp`把current history作为RCAS输入 | T1已实施`Fsr3AccumulatePass`写后history ResourceId→RCAS，删除重复RGB输出；EEngine alpha是lock，RCAS仅RGB；wave64/fp16/原生SPD能力不盲目搬。未替换算法或宣称完整FSR质量adoption |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/temporalaaCS.hlsl)，[MIT](https://github.com/turanszkij/WickedEngine/blob/df44c3db4c4927492bc9c791eac715d98d7ed091/LICENSE.txt)，`df44c3db4c4927492bc9c791eac715d98d7ed091` | current color/depth shared halo→uniform barrier→3×3邻域→history rejection/blend→output | EEngine f32 current-neighborhood协作读取与Native Temporal研究；不复制packedhalf/Gather或删完整identity/reactivity，不能以其简单TAA证明FSR同质量 |
| [pmndrs/upscaler](https://github.com/pmndrs/upscaler/tree/5821d915c4e3a595c913d399e832155d8dade338)，[MIT](https://github.com/pmndrs/upscaler/blob/5821d915c4e3a595c913d399e832155d8dade338/LICENSE)，`5821d915c4e3a595c913d399e832155d8dade338` | `src/Upscaler.ts::_encodeGuides/_encodeLate`；`src/shaders/reconstruct.ts::RECONSTRUCT_SHADER/DEPTH_CLIP_SHADER`分别scatter与读取、下一bufferclear；`shadingChange.ts::main/lumaPair/scaleResponse/memoryUpdate`共享4×4/8×8均值、history-range；`accumulate.ts`重投影/rectification/locks | Native Temporal V2候选。保持EEngine同一FrameGraph/submit、prepare/commit/abort与全identity；其正linear-depth atomicMin/prevUV符号/relief/best-tap/8帧f16blockmemory不是本地当前reverse-depth weighted语义。算法重新验收，不照搬上游独立encoder/submit或bench overrides |

pmndrs的[PARITY](https://github.com/pmndrs/upscaler/blob/5821d915c4e3a595c913d399e832155d8dade338/docs/research/PARITY.md)报告ratio2、1920×1080输出、Apple Metal、ABBA实验source-style +36%/+76%；shading detector .044ms vs .231ms是旧测量，后续修改未全部复测。该文同时记录cross-frame depth在dolly错误失效和8bitRCAS画面验收漏掉linear HDR fireflies的失败/修正。数字只作来源实验，**不作为GTX1650Ti/native1:1的时间预测或质量保证**；吸收同帧scatter边界、HDR读回与动态质量失败教训。其production仍为多dispatch，不能引用成两kernel完整Temporal事实。

上述来源研究不需要新的技能/通用架构层。除下述本地P1与T1实施外，其余新Adapt仍保持proposed；算法移植不得因来源相似而晋级adoption。

P1实际Local映射（2026-10-11）：重新核对上述Blender固定revision的`tilemap_finalize_main`真实源码，仅采用management→sampling product的架构方向，**没有复制GPL代码**。本地原创`vsm_sampling_publication.ts::main`/`VsmSamplingPublicationPass`在atlas content commit后完整验证fine/coarse plane，发布16B descriptor；`vsm_sampling.ts::vsm_lookup`、Native/debug/Sun continuation消费。与Blender最终LOD预选不同，本地保留pixel精确f32 world寻址与coarse fallback，避免fine代表点推断。74,032个独立GPU原query/PCF逐位比较、真实Renderer接线及限定Dungeon净成本记录见[性能执行§3.6](../implementation/eengine-v4-performance-optimization-execution-2026-10.md#36-p1出口q-exact采用与实际验证)。这是原创实现的局部验证，**不是Blender源码port/adoption或无条件性能证明**。

P2-T1实际映射（2026-10-11）：重新读取上述SDK固定revision的`accumulate.h::Accumulate`（内部color/lock始终写入、额外output受sharpen permutation控制）和host的`RCAS_INPUT = upscaledColorUavResourceIndex`。本地只采用同帧history作为RCAS产品的接线，原有WGSL数学不变，删除第二store/texture/binding。真实生产pass与冻结本地旧shader的16组全history RGBA/输出RGB/RCAS RGBA逐位一致；Native integration和双device epoch重建通过。限定Dungeon成本见性能执行§4.2，未证明稳定帧时改善；不提升T2/T3或完整FSR算法adoption声明。

P2-T2实验映射（2026-10-11）：实际核读上述WickedEngine MIT固定revision的`temporalaaCS.hlsl::main` cooperative halo → GroupMemoryBarrierWithGroupSync → current邻域，只参考执行方式。原创f32 10×10候选未复制packed half/Gather或算法；209,440 words逐位一致但1080p配对计时P50更慢，拒绝生产采用、撤回生产改动，test-only snapshot保留拒绝复现。结果见性能执行§4.4，T3仍未实施。

P2-T3实际Local/Adapt映射（2026-10-11）：重新核读上述AMD MIT pin的`ffx_fsr3upscaler_prepare_reactivity.h / luma_instability.h / accumulate.h`及现有EEngine WGSL。新`native_temporal.ts`保留SDK confidence、四帧亮度响应、thin lock、current/history filtering、rectification、pre-exposure与RCAS合同；本地原创1:1 execution特化（classification→融合resolve、每帧96B权重、静态tap、历史流式累计与精确整数支持删除）由`NativeTemporalPasses`接入同一history事务。完整Facts身份不再压缩，原ShadingSPD保留真实质量consumer。pmndrs整体TAA/local detector与shared候选质量/成本失败，未采用其aging/block-history/压缩history，也不移植three框架；其来源只作研究，不伪称port。独立analytic/冻结旧runtime GPU oracle16序列及真实Renderer生命周期通过，两次局部完整链有正收益，Dungeon整帧热状态/尾帧资格仍未通过，见执行§4.5；不晋级完整FSR/pmndrs算法adoption或稳定60FPS声明。

P3实际Local/Reference映射（2026-10-11）：重新核读上述Filament Apache-2.0 pin的完整`surface_light_indirect.fs`，`PrefilteredDFG_LUT`为hardware textureLod，`prefilteredRadiance`为cubemap filtered fetch，`specularDFG/evaluateClearCoatIBL`保留Fc/totalvisibility与coat attenuation语义。不能把cubemap无缝过滤直接套到oct。原padded atlas容量不能闭合；本地interior hardware候选在NPOT HDR失败，原失败保留。原创`native_environment_sample.ts`采用有界neighbor fold、原f32四点权重与整数mip blend；`native_environment_brdf.ts`只将DFG改hardware clamp，physical/authored稳定sampler由同FrameProgram绑定。42,705个GPU对照含radiance逐bit、真实发布与Native/Renderer/device recovery证据和成本见性能执行§5；没有移植Filament框架或声明完整IBL算法adoption。

P5实际Local/Reference映射（2026-10-11）：核读同一Blender GPL-2.0-or-later pin `aed2b5972fc25ca8448ceaf8d98957e0065deb2a` 的[`eevee_shadow.cc::ShadowModule::sync_object/end_sync`](https://github.com/blender/blender/blob/aed2b5972fc25ca8448ceaf8d98957e0065deb2a/source/blender/draw/engines/eevee/eevee_shadow.cc)、[`eevee_shadow_tag_update.bsl.hh::tag_update_vert/frag/tag_propagate`](https://github.com/blender/blender/blob/aed2b5972fc25ca8448ceaf8d98957e0065deb2a/source/blender/draw/engines/eevee/shaders/eevee_shadow_tag_update.bsl.hh)和`eevee_shadow_tilemap_lib.bsl.hh`。上游past/current caster bounds、删除/更新、directional tile coverage及LOD传播只作架构参考，**没有复制GPL代码**。本地原创`VirtualGeometryResidency` page→asset CSR/stamps→`vsm_depth_bounds`完整提交快照/old+new损伤与稳定depth域→`vsm_caster_invalidation`物理slot单writer/保留完整identity→原allocation/raster/commit；不移植mesh/bindless、截位resource id、独立submit或上游overflow漏shadow行为。5,184项独立八角/slot交测试及真实Renderer direct patch/MASK/recovery、限定Dungeon更新成本和热状态限制见性能执行§6.2；不是Blender源码port/adoption或全VSM性能保证。


## V5 Phase2 Final Pixel physical cutover — Local source map

VSM atlas/residency、receiver aggregation、compact descriptor、local invalidation与point-PCF均复用本地已实现资产；逻辑owner仍归VSM，采样物理执行移入Native Sun。`FinalPixelLightingPublication`是独立三fence frame scratch owner，VSM/Local直接写各自区间，PhysicalEnvironment发布固定128KiB原half LUT，无新submit或GPU→CPU work control。

`native_resolved_position.ts`是本地原创齐次triangle-plane与jittered inverse-VP求交，不移植WickedEngine depth-neighbor normal。face来自同一次Geometry completion；原point tap、bias/radius/footprint语义保留。原homogeneous interpolation和有限一像素导数保持，计算移到PCF后缩短存活范围，没有重构Geometry frontend。

旧S3从`9f305c4128b0355614ececbe2be890582d6e8f2d`编译JS冻结到`engine/tests/oracle/reference/s3/`，只作numeric/quality reference，production不import或设置selector。Geometry completion独立冻结，避免新Native generator污染旧reference；Solar CPU/filtered oracle、receiver解析plane和实际production GPU结果见[V5 Phase2报告](../performance/2026-10-12-final-pixel-phase2-cutover.md)。这些是Local接线与组件验证，成本未资格，不提升source adoption或Performance Improved。

2026-10-12 live-scope返工沿用已固定Filament Apache-2.0 `41f996de8fcc2d6b60b73159aa1bc44a05a40700` 的 `surface_shading_model_standard.fs::surfaceShading/isotropicLobe/clearCoatLobe`；本轮复读本机固定源，数学仍是本地原`lighting_brdf.ts::re_direct_physical`。Original：将原数学拆成invocation-private `prepare_direct_physical/apply_direct_physical`，Native结束material/local/IBL后采PCF，visibility先作用irradiance再走原combined finite guard；不是新BRDF、Filament框架移植或跨pass lighting packet。冻结本地8db2c82b旧公式与2880组GPU exact/overflow负对照、真实consumer和有限ABBA见[返工报告](../performance/2026-10-12-final-pixel-phase2-live-scope-rework.md)。候选净性能未资格，不提升adoption；上段PCF后算interpolation是此前early候选的记录，当前late次序只在execution记录事实。

## V5 Phase3 Native Temporal Seed 物理切换（2026-10-12）

Local：c71c6d31生产Facts的jittered motion、四字段identity/signature、hard/soft replacement及MASK边界语义，迁到`native_temporal_seed.ts`与`NativeTemporalMath.ts`；directory32B直接承载publication版本，raster16B保持。Adapt：Native已有position/instance/material时写最小Seed，Temporal-owned identity提交事务与轻量跨像素classification；删Facts/Aux/separate versions。未移植新外部算法，T3/FSR来源状态不变。test-only `reference/s3/native_surface_aux.mjs`冻结旧Facts源码；1080p子矩阵另用独立解析平面/相机motion核对数值放大，不将它冒称8×8积分AA golden或整Renderer质量。

## V5 Phase4 previous-depth pull 原候选映射（2026-10-12，历史检查点）

选定Reference/Adapt：AMD FidelityFX SDK1.1.4，MIT，revision `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，固定源码 `tools/fsr3-port/upstream/sdk/include/FidelityFX/gpu/fsr3upscaler/` 与 `sdk/src/components/fsr3upscaler/ffx_fsr3upscaler.cpp`。本轮核读完整prepare_inputs、luma_pyramid、shading_change_pyramid、shading_change、prepare_reactivity、luma_instability、upsample、sample、reproject、accumulate及host reset；原Native T3 test fixture也是明确的本地参考，而非伪称未改写AMD源码。

| 来源函数 / 必要行为 | 本地当前映射 |
|---|---|
| PrepareInputs/GetCurrentFrameLuma、FindDepthExtents所选inverted permutation | native_temporal_amd::Measure，raw luma/恒等center farthest；删search/dilation/scatter |
| LumaPyramid/SPD reduction、host reset[-1,1,0,0] | Measure64tile log归约→Exposure全局合作归约与adaptation，保必要half层边界，无SPD全图 |
| ShadingChangePyramid五样本差异/sort/三个尺度、ShadingChange | Analyze local32tile及16/8/4归约；无全屏shading products |
| PrepareReactivity/UpdateAccumulation/MotionDivergence | Analyze参考confidence1/3及reactivity；关联Seed替dilated field |
| PrepareReactivity/ComputeDisocclusions | Analyze::depth_history_confidence，四point权重与Ksep/halfViewport单侧分离置信度；Seed.z与actual previous-view depth比较，删本地对称slope规则；不使用属于same-frame scatter的small-motion snapping，sky0按独立资格处理 |
| ComputeThinFeatureConfidence、LumaInstability | Resolve保thin detection/lock与四帧luma response |
| UpsampleLanczos、Gaussian box、Sample/Reproject/Accumulate/RectifyHistory | Resolve保current radial reconstruction、16point history/base clamp/center range、elliptic clip/lock/instability、tone-domain blend |
| RCAS | 共用未变Fsr3RcasPass，原参数/alpha合同 |

Local physical integration：NativeTemporalV2 histories/Measure→Exposure→Analyze→Resolve→RCAS graph、Seed current/previous identity与expected previous-view z pull、自己的motion、单command成功提交/abort/3inflight/fence。**geometry eligibility是改变参考scatter/dilation关联的本地适配，不宣称它已达到质量。** 不移植D3D/Vulkan框架、bindless/wave假设，不用固定曝光删全局依赖，不把SDK confidence称radiance mass。保AMD MIT notice。

NVIDIA Donut revision `e50042f4bbd762971cc90431261e967404855b81`（MIT），`shaders/passes/taa_cs.hlsl::main`完整single-sample/Catmull-Rom/PQ feedback profile已移出renderer，位于test-only `tests/oracle/reference/donut/`，数值通过但质量不合格，不能作为production第二path。之前自主gain/innovation/mass estimator源码退休，其数学/失败记录只留[Phase4报告](../performance/2026-10-12-final-pixel-phase4-pull-candidates.md)；旧证明不能证明当前算法。

Frozen `tests/oracle/reference/phase4/`为旧production质量reference；必要shared FSR helpers/RCAS/constants仍来自未改动test build，改它们时必须维持Before冻结。8场景complete Resolve differential及提交生命周期通过；完整Measure/Analyze数值与small质量、1080p动态、real writer、Renderer policy/cutover和成本尚未全闭合。候选只由oracle消费，**不声明完整SDK移植adoption、production Runtime Validated或performance改善**。

2026-10-12后续来源核对：AMD `prepare_inputs.h::FindDepthExtents`、已有Wicked MIT pin的`temporalaaCS.hlsl::main`均为颜色历史选择邻近前景motion。Unity Graphics [`6c031c7fd8cdc77b5879da5e823a159cda8c6f64::TemporalAntialiasing.hlsl`](https://github.com/Unity-Technologies/Graphics/blob/6c031c7fd8cdc77b5879da5e823a159cda8c6f64/Packages/com.unity.render-pipelines.high-definition/Runtime/PostProcessing/Shaders/TemporalAntialiasing.hlsl)的`GetClosestFragmentOffset/GetMotionVector`同样采用前景/最大motion；该仓库为Unity Companion License，仅研究算法边界，**不复制其源码到EEngine**。这些源码不证明必须恢复独立Prepare pass/scatter，也不证明own-motion方案数学上不可能；它们证明当前AMD profile的输入合同包含轮廓motion选择。该历史检查点请求的消费合同已获用户明确批准，当前映射见下节。

### V5 Phase4 receiver / Native生产cutover映射（2026-10-12）

Reference仍为AMD SDK1.1.4 MIT pin `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`。`prepare_inputs.h::FindDepthExtents/DilateMotionVector`→Measure receiver index与显式RG16 motion边界；`shading_change_pyramid.h::ComputeMinimumDifference/SpdLoadSourceImage`→Native Shading Pyramid的五样本排序/source difference与2/4/8合作box；`prepare_reactivity.h::ComputeDisocclusions`→Analyze的Ksep响应，Adapt为previous raw depth pull、颜色域资格与nearest footprint贡献者；`accumulate.h / reproject.h / luma_instability.h`→Resolve完整profile；host reset与Exposure→Native owner。没有D3D/Vulkan/wave/global SPD tail/scatter实现进入Native hot path。数据域适配改变depth资格，不称bit-exact源算法。

用户已明确批准foreground color receiver消费。Unity只研究（Companion License，不复制），Wicked只作MIT行为交叉参考；不在AMD profile中拼接它们的clamp/aging算法。旧T3被冻结在tests/oracle/reference/phase4；production NativeTemporalPasses/native_temporal已删除，FSR3UpscalerRuntime只拥有true upscale。新增全分辨率产品仅receiver4B，Shading三个缩率产品合计1.3125B/pixel、真实Analyze consumer；不发布SurfaceRecord/GBuffer，不重载Geometry。

完整Resolve独立GPU差分、actual Seed/Analyze/Native writer、生命周期、17小动态序列、1080p六类×256帧×8ROI矩阵、最终ordinary/Product真实Renderer主链与有限整Temporal成本检查已通过，build身份、范围及保留失败见Phase4 performance report。数值检查保留参考格式/硬件采样边界；Native depth资格为明确本地数据域适配。生产消费已验证，但不称完整SDK bit-exact移植；合成unit break-even不晋级whole-renderer quality/performance claim，正式资格留Phase5/6。

## Streaming VT 2026-10-16：VT-1来源选择检查点

本节保留VT-1结束时的来源选择与尚未实现范围；后续实际适配见本文末尾“Streaming VT生产算法适配”，完成状态只读[VT执行](../implementation/eengine-streaming-vt-execution-2026-10.md)。VT-1当时仅实现本地冷产品/Worker准备链，下表GPU位置为当时拟实施责任位置，不代表当前仍未接线。不得把各donor拼成未经说明的“原样完整移植”。

| 来源 / revision / license | 实际源码与拟映射 | 适配边界 |
|---|---|---|
| [LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a)，`464397d9e2c655f72ad59cd1166b14e29e1bad3a`，MIT；保留文件A. Julian Mayer2010与仓库notice | `LibVT/renderVT.frag::mipmapLevel/samplePagetableMultiple/calulateVirtualTextureCoordinates/calulateCoordinatesFromSample/sampleVirtualTexture` → 拟新增Native VT WGSL与独立reference fixture | 选择显式梯度、非fallback-entry的向粗级查找；适配矩形/NPOT、真实mip目录与完整tail，替换上游固定10次后非法坐标兜底。采样由EEngine显式dx/dy驱动，不带GL/旧兼容分支 |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/tree/54518f2ca9a4c37716f6e2fe5b96a3b276944b0a)，`54518f2ca9a4c37716f6e2fe5b96a3b276944b0a`，MIT | `WickedEngine/shaders/ShaderInterop_Renderer.h::ShaderTextureSlot::SampleVirtual`；`virtualTextureTileRequestsCS.hlsl` → 双虚拟mip/lerp、protected packed tail概念与scheduler粗层闭包 | 保留双mip和所需粗层；物理访问组合LibVT gradient以保8×RGB。不上bindless/DX sparse/runtime terrain生成，不照搬固定mip数量、8bit坐标、全容量scan或低分辨率反馈遗漏 |
| [Intel SamplerFeedbackStreaming](https://github.com/GameTechDev/SamplerFeedbackStreaming/tree/714e144df957336fa36022acabaa19e826f9850c)，`714e144df957336fa36022acabaa19e826f9850c`，MIT | `TileUpdateManager/StreamingResourceBase.cpp::SetMinMip/AddTileRef/DecTileRef/ProcessFeedback/AbandonPendingLoads/QueuePendingTileEvictions` → VT CPU scheduler的desired/refcount/pending/resident/eviction/rescue | 移植决策与状态算法，非公共wrapper `StreamingResource.cpp`；适配软件反馈、真实NPOT覆盖、Worker和单GPUqueue，不移植DirectStorage/独立copyqueue/硬件feedback调用。README cracks/latency经验保留风险，不挪用源性能数 |
| [Hork](https://github.com/Hork-Engine/Hork-Source/tree/7aafa023cb19ab63ef528c888a3e59bea6982da9)，`7aafa023cb19ab63ef528c888a3e59bea6982da9`，MIT，仅交叉参考 | `Hork/VirtualTexture/VirtualTexture.cpp::MakePageResident/MakePageNonResident/UpdateBranch_r/UpdateChildsBranch_r/CommitPageResidency`；`VirtualTextureFile.cpp::GetPhysAddress/ReadPage`；`Hork/Embedded/Shaders/virtualtexture.frag::VT_CalcPhysicalUV` | 不采用POT/quadtree直接祖先传播、12bit槽/4bitLOD及整dirty mip上传，也不搬GL反馈重绘/PBO/CPU全图decode；不在adoption列表伪称已移植 |
| EEngine Local / Reuse | `GeometryPageDemandAbiV1` atomicOr去重、`GeometryDemandReadbackRingV1`延迟状态；现有BC cooker、CookedAssetPreparation、NativeMaterialBindings/Publication、FrameGraph | 独立VT owner/ABI/预算和全部消费者；Native constants+directory冷合并解决16SSBO限制。gutter/tail冷布局、目录认证、range、资源/绑定/事务是本地工程，不伪造donor |

论文/文章参考：[J.M.P. van Waveren, Software Virtual Textures, 2012-02-25](https://www.mrelusive.com/publications/papers/Software-Virtual-Textures.pdf)，§3 filtering/feedback、§4.4 storage、§5 updates/eviction/async；[Albert Julian Mayer, Virtual Texturing, TU Wien, 2010](https://www.cg.tuwien.ac.at/research/publications/2010/Mayer-2010-VT/)，硕士论文§4，不冒称同行评审期刊。论文版权不是MIT代码许可。[Epic SVT](https://dev.epicgames.com/documentation/en-us/unreal-engine/streaming-virtual-texturing-in-unreal-engine)只作功能/成本参考，不复制Unreal受限源码。[WebGPU规范](https://www.w3.org/TR/webgpu/)用于创建前limits/BC/copy/storage合法性；不依赖非标准sparse、硬件sampler feedback或wave执行。

VT-1已在`engine/tests/oracle/reference/vt/`保存上述LibVT/Wicked/Intel的原文件、MIT notices及`sources.json`逐文件SHA，测试校验文件与pin记录一致。本地`TiledTextureCook`复用现有`PcTextureCook`/Basis固定编码器与resampler生成的同一mip，不实现新压缩/过滤算法；`TiledTextureProduct`、`TiledTextureTransport`、`TiledTextureCache`及Cooked协议/租约属于Local工程。后续VT-2/3须从原文件建立可独立运行的算法reference并补实际GPU函数映射；来源核对、独立CPU/WGSL差分与新production GPU消费证据三者齐备后，仅对实际移植范围提升adoption。文件SHA通过不是算法移植或GPU正确性证明。

## 2026-10-13 VSM 滤波局部替换

Local：`GpuVsmFilterAbi`、`VsmFilterNoise`/Settings、`FinalPixelLightingPublication` 与 `vsm_sampling`/Native 完成 producer→不可变噪声段→采样、Bias、提交/abort/fence/退休。四点 Vogel 使用明确等面积公式，复用完整既有 STBN 字节；没有新的完整 donor 移植或资产来源 adoption 声明。

Reference：Bevy `fd98063564218bd210308675602a3e9643014c31`（MIT/Apache-2.0，`crates/bevy_pbr/src/render/shadow_sampling.wesl` 的 PCF/旋转）；Wicked `7f776d02094571dd2c8166c7e5879d5e93d2b642`（MIT，`WickedEngine/shaders/shadowHF.hlsli` 的 disk/dither、保留 f32 compare）；MJP Shadows `a83ce99377c7b46f2faecfbd7769726004f4db81`（MIT，`Shadows/Mesh.hlsl::ComputeReceiverPlaneDepthBias/SampleShadowMapRandomDiscPCF/SampleShadowMapGridPCF`）。本地 Adapt 是 compute 中从已有几何平面求梯度并在实际 texel 中心修正反向深度；raw gather 分别比较四个深度，保留空零/负 reference，不照搬硬件单 reference 的 PCF 或 fragment 导数。Original 是四点 host 常量、256-entry rotation table、lighting tail 与相位/容量/退休接线。实际独立 CPU/GPU、主链接线与局部成本结果见[实施记录](../performance/2026-10-13-vsm-filter-optimization.md)，不能提升为完整 VSM/Renderer 性能资格。

## Streaming VT生产算法适配（2026-10-16）

固定revision及MIT原文/notice见`engine/tests/oracle/reference/vt/sources.json`，保留文件SHA不改。以下仅声明实际适配范围，不声明整个donor性能或bit-exact移植。

| Reference | Adapt / 本地映射 | 必要平台差异与证明范围 |
|---|---|---|
| LibVT `464397d9e2c655f72ad59cd1166b14e29e1bad3a`，`renderVT.frag::mipmapLevel/samplePagetableMultiple/calulateCoordinatesFromSample` | `shaders/virtual_texture.ts::native_vt_sample/native_vt_lookup/native_vt_physical` | 保留Pmax/Pmin、ceil比例与8²上限、显式物理梯度、缺页逐级查找；GL隐式导数→Native实际X/Y，POT浮点页编码→真实NPOT整数mip记录，完整tail到1×1。独立CPU f32 LOD+冷页重建GPU过滤对照；不声称与任意driver的完整resident anisotropic kernel逐bit相同 |
| Wicked `54518f2ca9a4c37716f6e2fe5b96a3b276944b0a`，`ShaderInterop_Renderer.h::ShaderTextureSlot::SampleVirtual`，`virtualTextureTileRequestsCS.hlsl` | `native_vt_sample`双mip与`VirtualTextureResidency`粗层依赖 | 两个mip分别lookup/反馈/采样再插值；LibVT保留显式梯度，不采用donor固定SampleLevel的过滤。真实NPOT父级按归一覆盖求全部交集，不照搬右移；packed tail覆盖至1×1。无bindless或硬件sparse依赖 |
| Intel `714e144df957336fa36022acabaa19e826f9850c`，`StreamingResourceBase::{SetMinMip,AddTileRef,DecTileRef,ProcessFeedback,AbandonPendingLoads,QueuePendingTileLoads,QueuePendingTileEvictions}`、`EvictionDelay::Rescue` | `gpu/VirtualTextureResidency.ts::observe/pump/encodeUploads/discard/publish/remove` | 保留desired refs/pending/resident分离、粗层闭包、冷页延迟淘汰、取消与rescue；D3D12 uploader多线程及sparse mapping改为Worker独占lease+普通帧单queue有序copy/mapping/Surface。CPU压力测试实际产生eviction/reload；真实GPU有abort/epoch/release和完整场景consumer |

Local：metadata认证、128+8冷布局、range/shards/hash/credit、page generation、GPU三bitset首次union append/overflow恢复、Native publication合并、coverage提取、FrameGraph/SceneRefinement接线。不是移植Intel硬件feedback格式，也没有移植其C++线程框架。完整resident BC编码器及resampler沿原pin；冷升级复用认证BC块，边界只编码必要条带；小样本完整tile和mip replay逐byte核对。

本轮GPU过滤参考从不可变冷payload独立重建完整mip与实际压缩gutter，不读production atlas/page table，验证routing/filter/fallback；它不单独证明冷BC encoder质量。跨不同texture extent/mip-view的driver anisotropic kernel及重新编码边界块可产生差异，原失败保留在VT执行记录。来源adoption范围与验收结论只读当前VT执行，不能由这些映射直接推导初始化或GPU净提速。

2026-10-16后续复审的Original/Local扩展：`virtual_texture::native_vt_record`完整键workgroup mailbox+全局单调首写；`NativeMaterialBindings`固定mip route与Appearance有界异步编译；`VirtualTextureResidency`按可回收物理槽和活跃lease实施IO背压；`VsmCasterRecordPass/vsm_caster_records`沿既有保守相交执行count→完整页选择→per-page prefix/write；`vsm_allocate_pages::collect_slots`在既有候选分类内按已有last_visited优先回收冷槽。同一精确相交/gutter与单页完整implicit保留，没有新增donor或改变LibVT/Wicked/Intel来源范围。GPU oracle独立对照完整pair集合、预算多帧深度/MASK逐像素、单页implicit、冷槽回收、碰撞/overflow、真实生产/生命周期；成本与剩余约束只读VT执行§9。

## Geometry residency startup来源计划（2026-10-16）

本轮对应[几何驻留与首帧准备设计](../design/eengine-geometry-residency-startup-2026-10.md)。GRS-1已完成CPU完整移植与新production消费小型检查；GRS-2已完成本地异步准备工程与生产小型检查，完整场景性能未资格化。

| 来源 / 固定revision / license | 已研究入口与拟本地映射 | 保留算法与适配 |
|---|---|---|
| [sebbbi/OffsetAllocator](https://github.com/sebbbi/OffsetAllocator/tree/3610a7377088b1e8c8f1525f458c96038a4e6fc0)，`3610a7377088b1e8c8f1525f458c96038a4e6fc0`，MIT，Copyright 2023 Sebastian Aaltonen | 完整`offsetAllocator.hpp`、[`offsetAllocator.cpp`](https://github.com/sebbbi/OffsetAllocator/blob/3610a7377088b1e8c8f1525f458c96038a4e6fc0/offsetAllocator.cpp)、`offsetAllocatorTests.cpp`、README与LICENSE；`SmallFloat::{uintToFloatRoundUp,uintToFloatRoundDown,floatToUint}`、`Allocator::{allocate,free,insertNodeIntoBin,removeNodeFromBin,storageReport}` → `gpu/OffsetAllocator.ts`、`GeometryProductBytePool.ts`与独立interval/native trace oracle | 完整32×8两级bins/bitmask、精确长度split、双物理邻居合并、node freelist；TS TypedArrays/u32/16B unit为本地适配，拒绝零长度并新增受控扩尾grow，不复制C++框架。bin报告为近似值，不把12.5%解释为heap碎片保证 |
| [gpuweb/gpuweb](https://github.com/gpuweb/gpuweb/blob/25a5dc4537074c9b3844dd95891f5cfd193f4407/spec/index.bs)，`25a5dc4537074c9b3844dd95891f5cfd193f4407`，规范参考，不复制实现 | `GPUDevice.createRenderPipeline[Async]` / `createComputePipeline[Async]`、pipeline creation、buffer copy/write与limits章节 → `GPUDescriptorCaches`准备语义和bank候选复制合法性 | 同步返回不代表后台编译完成；async promise代表创建完成，真实首次编码/执行成本仍需测量。不假设跨device共享pipeline、可移植binary cache或硬件sparse |

Local / Original：目录前缀容量计划、ABI6四word布局、四bank/metadata增长publication、generation/range检查、pending上传顺序、budget/fence、exact profile readiness与首帧分段诊断。复用现有Worker hash/LZ4、材质async准备、正常帧提交与VSM完整页调度；没有新增VT/VSM donor，也不改变此前LibVT/Wicked/Intel的来源范围。实现时保存固定源文件/license/逐文件hash，完成独立数值/区间oracle与新production GPU消费后才逐项提升来源状态。

GRS-1实际映射：SmallFloat三函数→offsetSizeClass/offsetClassSize；allocate/free/insertNodeIntoBin/removeNodeFromBin→OffsetAllocator.allocate/free/#insert/#remove，storageReport的最大块保持bin下界。固定源与MIT逐文件SHA在tests/oracle/reference/offset-allocator/sources.json；native-trace.cpp以clang++对照12000步，全部分配地址/失败一致，规范化trace SHA256=a0593cdaf7d7eb59960867a6c77e8c01d22e8df930fdea46f163f548cbe0de84。另有12000步独立interval+grow检查。新增generation lease、16B单位、grow、目录计划与帧事务为Local；不是donor原有GPU/JS框架。小型真实主链Geometry pressure + multi-Product Native Renderer检查通过；不据此声明Bistro/Dungeon启动速度或正式性能改进。

GRS-2的Local / Reuse：`PipelineCompilationQueue`、`PreparedPipeline`、Compute/Render cache的epoch/in-flight/requirePrepared、各pass准确descriptor准备、Renderer前置gate与初始化诊断，复用固定WebGPU规范语义与既有Appearance/native/SSSR异步实现。没有新增复杂渲染算法或donor移植，不改变AO/FSR3/SSSR/VT的完整算法来源范围；原有shader阶段及数值容差保持。真实Renderer同步创建拦截、失败保留/显式retry、loss恢复及串行GPU结果见GRS执行§7，不能提升为完整场景启动提速声明。

GRS-3集中复核补齐原始完整Page→真实Residency→production WGSL的独立CPU数值对照，以及真Renderer bank/metadata增长的opaque/MASK/Surface/VSM、abort/retry与双代峰值；完整Bistro/Dungeon每种HTTP条件三次启动、精化与release检查也已运行。OffsetAllocator在上述范围内具备固定来源核对、独立native/interval算法oracle和真实新production消费，声明为完整分配核心的TS适配采用；grow/lease/目录与帧事务仍属Local，不把GPU集成归给donor。Native初始reflection profile与实际设置一致是本地准备修复，不是新的SSSR算法移植。实测原始记录与限制只读GRS执行§8，不提升为正式性能、4GB或整Renderer画质资格。


## Surface Cache GI 2026-10-17

**2026-10-31 Cornell场景复用 / 非算法adoption。** three.js `0.187.0`，npm gitHead [`7e89746a687bb88271253698fa108b1dd59825d0`](https://github.com/mrdoob/three.js/tree/7e89746a687bb88271253698fa108b1dd59825d0)，MIT，notice随示例`THREE-LICENSE.txt`保留。`examples/webgpu_postprocessing_ssgi.html`的Cornell construction → `examples/modules/scgi-cornell-box/prepare.mjs::buildReferenceScene`执行固定源码 → 同版`examples/jsm/exporters/GLTFExporter.js::parseAsync`直接复用 → 本地GLB → 既有offline cooker / GeometryProduct → `loadCookedScene` / 当前Native和SCGI；保留几何、normal/UV/index、材质/Unlit、实例变换与cast/receive，shadow flags通过既有node extras适配，灯/相机由示例按源值配置。`SSGINode.js::setup/horizonSampling`、`TRAANode.js::setup/updateBefore`仅研究屏幕visibility-bitmask、合成与颜色history，不复制/移植为SCGI。无three runtime生产依赖。逐源数组/材质/flags校验与真实production页面smoke通过，仅支持场景复用；point shadow、独立background/Ambient、NoToneMapping/TRAA未覆盖，常量IBL只作为显式近似，不称完整效果采用。固定文件SHA、GLB身份与未覆盖项记`assets/scene-info.json`；保留的场景说明见[示例来源](../../examples/modules/scgi-cornell-box/README.md#原例到底是什么)，原始检查范围见[示例验证记录](../../examples/modules/scgi-cornell-box/README.md#验证与后续)，当前算法实施与资格见[SCGI重构执行](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。

本节沿用2026-10-17来源记录；原[设计](../design/eengine-surface-cache-gi-2026-10.md)与[执行](../implementation/eengine-surface-cache-gi-execution-2026-10.md)已为历史，后续唯一目标/步骤转[重构设计](../design/eengine-scgi-reconstruction-2026-10.md)与[执行](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。下文早期阶段的“待实施/未production adopt”按当时范围读取，后续具体采用以对应实际记录为准，不合并成整个Unity/Brixelizer已采用声明。已核固定源码算法入口、关键分支、数据布局和宿主调度，未构建第三方工程，不声称审计其全部框架；来源、旧结果或论文不能证明新重构已完成。

### 2026-10-31 重构映射（Reference / Local，按实际单元落地）

Unity前缀：core=`Packages/com.unity.render-pipelines.core/Runtime/Lighting/SurfaceCache/`，URP=`Packages/com.unity.render-pipelines.universal/Runtime/RendererFeatures/SurfaceCacheGIRendererFeature/`；revision仍为`a7e4c051d256a781ab362c64316b125a1e104694`、UCL行为参考。下表只导航新设计§3～§8和执行R4～R7，不把目标升为adoption，也不建立第二份执行状态。

| 源函数/机制 | 目标owner → 产品 → consumer | 保留、适配与未覆盖 |
|---|---|---|
| core `PatchUtil::GetDirectionIndex/ResolveVolumePosition`、URP `PatchAllocation::Allocate` | cache/address、receiver与winner → current空间代表/版本 → seed/estimator/filter | 保旋转oct、cascade和代表刷新；唯一winner、exact owner/空间资格与替换为Local；不复制源多writer geometry写 |
| core `RingBuffer/Scrolling/Eviction/Defrag`、`PathTracing`的rank1访问及allocation request | Runtime/Cache → stable slot/live/free/touched与同提交rank1分配 → 全部世界reader | 保有限分配/淘汰/scroll/rank、unknown/overflow；删除物理defrag、改稳定slot/单拓扑/必要数值双角色属于明确Local重设计，不称移植source allocator |
| `Sampling/QuasiRandom::QrngKronecker2D`、core `Estimation/TemporalFiltering/SpatialFiltering` | sampler/estimator/filter → raw/A0/A1/A2/effective32/real cohorts → lookup/previous-only continuation | 独立表达低差异机制、count32/seed16/variance/drift/三角色；保完整light-origin/reconnect/PDF。fixed-N/unknown整cohort、HDR安全、只读previous数值是Local差异；不能把hash替代序列或无限running mean冒称source |
| URP `ScreenResolveLookup/Upsampling`、core `IrradianceCompression`、URP `GlobalIllumination::SampleScreenSpaceGI` | compact field/snapshot lease → directional SH/guide/reference → Native shaded-normal reconstruction/seed/Gather/debug | 保位置方向采样/权重/SH；default half不暗降quarter，精确引用/目录合并/Native求值/availability非能量confidence是Local；全部route与身份寿命需新GPU证据 |
| FidelityFX SDK1.1.4 `c6efa6bf...`、MIT，`ffx_brixelizergi_main.h::ProjectScreenProbes`及reproject/fill/interpolate分解 | Gather → compact work/协作signed residual → 下一提交Native | 仅协作执行/stage参考；保本地fixed-N/PDF/Gram/signed/history/visibility完整闭包，paired residual不是AMD完整算法；不自动增加checkerboard或删有效方向 |

2026-10-31 R4实现：`ScgiSpatial`对齐固定旋转oct与球形cascade数学参数；`ScgiCache/Runtime/Invalidation`为Local稳定slot、唯一winner、vector prefix、touched claims、完整代表验证与同提交rank1。previous numeric只有A0真实consumer，保64B/slot双角色，A2/stats按单queue原位先读后写，不复制源同UAV race。source刷新/rank1/scroll/age机制保留，物理ring/defrag明确替换；GPU cache/estimator/filter/seed/transaction与原Cornell有限接线见重构执行§9，不晋级整Unity/Brixelizer adoption或源性能等价。

2026-10-31 R5实现：同一Unity pin/UCL仍仅Reference。`QrngKronecker2D`→`ScgiSampling`整数数学/独立logical seed/具名维度；`ProcessAndStoreRadianceSample`及`TemporalFiltering`→`ScgiFiltering`short moments/effective32/A0/A2，`PatchAllocation`seed→typed effective16且real0；`SpatialFiltering`→A1 patch/frame tangent-square QRNG与源权重。Local保fixed-N/unknown/inside整cohort/attempt serial、HDR relative表示/零variance定义、依赖reset、previous-only A0；source adaptive短0.91/长0.995和startup步骤保留。Native availability与统计confidence分开、all-active显式admission、参数复用为Local集成。独立f64/BigInt oracle、真实query/filter与Cornell接线范围见执行§10，不晋级为Unity代码port、完整source adoption或源性能等价；ScreenResolve/Native重建仍待R6。

2026-10-31 R8画质修复：同Unity `a7e4c051d256a781ab362c64316b125a1e104694`/UCL再次核读URP `PatchAllocation.compute::RandomPermute/Allocate`（空间shuffle与motion seed）、core `PatchUtil::FindPatchIndex/ReadHemisphericalIrradiance`、URP `ScreenResolveUpsampling`，仅 **Reference**。本地`ScgiDemand`有界u32互质仿射双射不是UCL hash循环移植；`scgi_cache`稳定数值代表/显著中心改进reset/8frame failed-origin retry、`scgi_filter`仅miss邻接搜索、`scgi_native`仅disk miss center/邻域恢复为用户授权 **Local** 行为修正。保原position/cone所有tap、rank0、精确依赖、normal/双plane/距离、current Visibility、shaded-normal/HDR、稀疏seed/attempt/abort，不导入无资格fallback或删原算法阶段。独立数学、真实满绑定/route、原场景冷启动/运动/静止与明确ADD成本见SCGI执行§13；不称完整Unity行为原样port或上游质量/速度等价。

2026-11-01 R12：再次固定读取[pbrt-v4 `b4ce9687e6c695f5582997c61b0c66cf064bdb4a`](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a)/Apache2.0 `src/pbrt/cpu/integrators.cpp::PathIntegrator::SampleLd`与LICENSE：hit→完整light selection PDF→delta incident→BRDF/cos→visibility→PDF完整权重，仅 **Reference**。本地`scgi_estimator::selected_punctual/directional_incident/shadow_rays/shadow_hits`复用原CDF、Gather已存在点/聚光入射与exact query阴影，整体替换Unity-reference的light-origin pool/reconnect；不是pbrt完整integrator port或UCL翻译。Native hit/mat/normal/HDR、fixedN/unknown/abort/previous-A0完整保留，公开pool参数退休，无A/B。`ScgiFiltering::scgi_post_temporal_weight`均值差协方差为 **Local数学**，只输出A2、A0仍原数学，s/l/drift常数不变；激进A0响应被独立truth否决。搜索geometry-before-identity是 **Local等价执行**，冻结真实输入交替GPU逐bit核对，未少查cell/bin。完整结果/成本/未达目标见[执行§18](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#18-scgi-r12-固定点估计器与配对搜索2026-11-01)。

2026-11-01 R11：固定Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694`/UCL 的core `PathTracing::OutgoingDirectionalBounceAndMultiBounceRadiance`、`PatchUtil::FindPatchIndex`与URP `ScreenResolveLookup`重核，仍仅 **Reference**。`scgi_estimator::previous_irradiance`对immutable previous A0的27cell×9邻bin compact radial support与`scgi_filter::lookup`实际质量跨层归一均为 **Local**，沿R9/R10本地有限支持，不伪称Unity原算法移植；身份反向目录是远程compact-query集成修错，无第三方代码。完整11lane/plane/rank/失败Le保留，source temporal未改；独立A2 moments候选因运动指标恶化撤回。非恒定/HDR/身份GPU与原场景runtime证据、必要搜索ADD成本和未解决噪声/块感只读[执行§17](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#17-scgi-r11-合并后身份与支持修复2026-11-01)。

2026-11-01 R10：复核Unity同pin/UCL `SurfaceCacheGIRendererFeature` camera中心和`PatchUtil::ResolveVolumePosition/IsInsideCascade`有界覆盖，source自身不保证任意zoom。`SurfaceCacheGiSettings::cacheFocus`→`ScgiRendererFrame`→单cache header/allocate/scroll，Cornell orbit target显式配置是 **Local integration**，不把着色/VT/query footprint/Gather/motion camera替换为target，不称源能力。再读Wicked同MIT `df44c3db...`的`surfel_denoiseCS`完整5×5B3/normal-depth edge stop/输出不反馈原则，仅 **Reference**：本地`scgi_filter::spatial/reconstruct_cascade`在既有patch A1域5³cell/近oct bin、radius2 compact radial SH、完整identity/normal/原scale-plane拒绝，退休Unity-derived随机4tap A1与spatialTaps；不是逐行port、不是Wicked a-trous或其moments，也未改A0/continuation/样本预算。明确output切向滤波范围扩大、无新像素产品；独立f64 A1/精确lane/薄面/HDR和83实际相同A0点高采样积分、完整consumer/zoom/成本只读执行§15，不能从局部参考提升全场truth/adoption。

2026-10-31 R9用户追加连续运动画质修复：复读Unity同pin/UCL `ScreenResolveLookup/ScreenResolveUpsampling/TemporalFiltering/SpatialFiltering`，保A0/A1/A2统计/transport身份与许可边界，但明确退休screen-index随机lookup与Native两点正常重建。另核读[WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091`](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091)/MIT `shaders/surfel_coverageCS.hlsl::gather_surfel`、`ShaderInterop_SurfelGI.h::surfel_geometry_weight`、`surfel_denoiseCS.hlsl`及根LICENSE：仅 **Reference** compact radial normalized support与输出几何引导，不移植其surfels/moments/temporal/fade框架。`scgi_filter::reconstruct_cascade`连续径向SH、细粗成熟交接、`scgi_native`安全bilinear、`scgi_cache`健康代表不center-churn、`scgiWorldSeedWgsl` sparse previous-A0初始化均 **Local/Original**。未复制UCL代码/逐行翻译，未称完整Wicked移植；没有添加全屏denoiser/history或confidence能量衰减。实际精确身份/薄面/HDR、全部route与连续运动证据只读SCGI执行§14，未获得源Compute等价/更快或AAA资格。

2026-10-31 R7实现：再次核读FidelityFX SDK1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`/MIT的`ffx_brixelizergi_main.h::FfxBrixelizerGISpawnScreenProbes/FfxBrixelizerGIReprojectScreenProbes/FfxBrixelizerGIProjectScreenProbes`，仅stage和组协作归约 **Reference**。本地`ScgiGather`/`scgi_gather` GPU valid-prefix→indirect完整D query→exact source请求→Native本次真实材质/合格visibility→paired signed fill→协作project→edge-aware history/interpolate仍为 **Local/Original**，不是AMD shader移植。stable view/projection提交快照、8B方向mapping、4B active ID、按D收窄workgroup、HDR scaled second moments、frame参数/group复用为WebGPU本地执行；不引入SDF/checkerboard/packed-f16、不改变Gram/PDF/fixedN/missing-zero，也不读current final HDR。原Unity lookup来源/许可边界不变，R7只预取完整支持身份、删等价重复校验；独立数学、真实Native消费、满绑定/生命周期和成本证据在执行§12，协作project低D存在ADD，未宣称源实现性能等价或整个SDK adoption。

2026-10-31 R6实现：同一Unity pin/UCL仅Reference，不含代码复制/逐行翻译。`ScreenResolveLookup.compute::Lookup`→`scgi_filter::lookup`：receiver固定phase、独立位置/0.9 cone维度、中心0.01、rank0、有效权归一；删除fixed disk与额外coarse混合，Local精确身份/双plane/有限bin/cascade边界安全保留，cone仅选address不冒充几何plane。`ScreenResolveUpsampling.compute::Upsample`（源feature设置两tap/radius5）→`scgi_native::scgi_native_irradiance`：固定receiver盘状两tap、normal×clamped reciprocal plane+0.01、shaded-normal L1评价；融合真实Native并采用half域、实际sourcePixel和保守薄面拒绝、HDR增量归一是Local适配，弱fallback不跨不相容surface。`PatchAllocation.compute`的history seed资格→compact reference＋immutable112B/instance publication＋稀疏代表GPU indirect seed；身份、motion、abort/lease均为EEngine owner集成，不照搬Unity资源框架。`IrradianceCompression`沿R5数学表示保留；所有Native full/stripe/remap、Gather/source/debug与FrameProgram一起切64B产品，既有lighting binding不扩充。新非恒定独立CPU/WGSL、真实query/Native/full saturated routes及局部生命周期证据见执行§11；不提升为完整Unity/Brixelizer算法port、source Compute同条件验证或性能等价声明。

RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a`/MIT-Bullet选定query Adapt沿既有记录保留，Native graph/VT与GpuScene直接复用本仓库owner，不新移植Unity MaterialPool/WorldAdapter。source Compute真实运行和新profile整链画质/成本未完成，按新执行文记录，不以本表替代验证。

**SCGI-6来源核对补充。** 重新核读下表固定Unity revision的`Estimation.hlsl::Estimate`、`PunctualLightSampling.hlsl::SamplePunctualLights`、`PathTracing.hlsl::SamplePunctualLightBounceRadiance`及其环境/方向光/cache continuation。它们保持UCL Reference身份；本地`ScgiEstimator.ts`、`ScgiEstimatorLayout.ts`与`shaders/scgi_estimator.ts`依据传输积分独立编写，不复制或逐行翻译Unity。保留完整light-origin池、no-hit、reconnect、Jacobian、Le/方向光/previous cache机制；明确改用预定分母、失败推进序列、整cohort invalid、EEngine既有range/spot衰减、normal-map shading/geometric比、publication事务。标准SH用上表论文；面积积分和两阶段抽样方差在本地oracle独立推导。query继续沿用已记录RadeonRays Adapt与Native/VT本地owner，不引入新的库依赖。真实GPU估计器/独立面积参考/多跳输入验证已完成，结果只读执行§7.12；Renderer尚未切换，不提升为完整production adoption。

### 固定来源与许可证

| 来源 | 固定版本与许可 | 已核范围 / 本地边界 |
|---|---|---|
| [Unity Graphics](https://github.com/Unity-Technologies/Graphics/tree/a7e4c051d256a781ab362c64316b125a1e104694) | revision a7e4c051d256a781ab362c64316b125a1e104694；根LICENSE.md明确Unity Companion License for Unity-dependent projects | core SurfaceCache、URP SCGI的cache/estimate/filter/resolve行为参考；不复制Unity代码、宿主adapter或MaterialPool，也不将逐行HLSL→WGSL翻译伪称独立实现 |
| [RadeonRays SDK](https://github.com/GPUOpen-LibrariesAndSDKs/RadeonRays_SDK/tree/c8890b96b1f976bedd2cd280cc170dff5d655e0a) | revision c8890b96b1f976bedd2cd280cc170dff5d655e0a；根LICENSE为AMD 2021 MIT；build_hlbvh_fallback.hlsl另含Bullet zlib、Erwin Coumans 2003–2011 notice | 原始DX C++/HLSL compute build/update/restructure/traverse为代码移植donor；WGSL保留MIT及对应Bullet全文notice；不移植D3D/Vulkan设备/描述符/queue抽象 |
| [FidelityFX SDK v1.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55) | revision c6efa6bf7f2027b3ec94f28578bb5965eabb9e55；根LICENSE.txt MIT（具体文件notice保留） | brixelizergi的screen probe阶段参考/选定子算法适配；不是完整Brixelizer GI port，不引入SDF/brick/specular管线 |
| [PBRT-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a) | revision b4ce9687e6c695f5582997c61b0c66cf064bdb4a；LICENSE.txt Apache-2.0 | `src/pbrt/wavefront/aggregate.h/.cpp`、`workitems.h`与`cpu/primitive.h/.cpp`的工作分类、closest/shadow、alpha拒绝后继续相交；Reference，不是WebGPU scheduler或本地完整alpha tail的现成移植 |
| [GPUWeb](https://gpuweb.github.io/gpuweb/) / [WGSL](https://gpuweb.github.io/gpuweb/wgsl/) | 2026-10-17访问的living specification；规范参考，不复制实现 | relaxed atomics、workgroup同步边界、subgroups/size control、immediate API和语言feature/limits分类。实际设备仍需probe，不能由规范存在推导当前浏览器支持 |
| [Ramamoorthi/Hanrahan irradiance environment maps](https://cseweb.ucsd.edu/~ravir/papers/envmap/envmap.pdf) | SIGGRAPH 2001论文；数学参考 | SH radiance→irradiance convolution与L1 basis/系数归一化，CPU oracle独立推导 |

### Unity机制到本地完整行为映射

下表U-core路径前缀为 Packages/com.unity.render-pipelines.core/Runtime/Lighting/SurfaceCache/；U-URP为 Packages/com.unity.render-pipelines.universal/Runtime/RendererFeatures/SurfaceCacheGIRendererFeature/。所有文件均对应上表固定revision。

| source entry / stage | 输入→输出与关键分支 | 目标本地落点与差异 |
|---|---|---|
| U-core SurfaceCache.cs、SurfaceCacheWorld.cs | 设置/volume/资源→cache调度、内部工作表示 | SCGI runtime；复用GpuRenderWorld，不复制Unity world adapter、RenderGraph、MaterialPool |
| PatchUtil.hlsl::ResolveVolumePosition / GetDirectionIndex / ResolvePatchIndex、RingBuffer.hlsl | position+normal→cascade/16方向cell→sparse patch；环绕/empty/full/rank | SCGI-3 addressing/ring；GPU claim→initialize→publish分dispatch，避免读未初始化patch |
| Scrolling.compute::Scroll | old/new offsets→退出volume的cell unmap | SCGI-3 signed modulo、slab/整cascade失效；world origin epoch本地扩展 |
| Eviction.compute::Evict | age→rank0降1→后续evict；关闭bounce可直接evict | SCGI-3保留demotion分支，access与update age独立 |
| Defrag.compute::Defrag | wave prefix与环边界hazard→move/backreference修补 | SCGI-3两阶段scratch搬迁；不照搬512-thread与固定wave宏及跨invocation原地数据依赖 |
| U-URP PatchAllocation.compute::Allocate | shuffle screen sample、depth/normal、motion与prev L1→rank0、history seed、rank1提升 | SCGI-4由Visibility重建half anchor；共享Native identity；修正单边plane比较、检查随机映射/所有边界；不恢复full normal GBuffer |
| U-core PatchAllocation.compute、PatchAllocationRequest.hlsl | bounce请求→rank1，cell dedup/容量 | SCGI-3/6下一代请求消费，严格容量/公平/abort |
| Estimation.hlsl::Estimate / SampleEnvironmentAndDirectionalBounceAndMultiBounceRadiance | hemisphere/PDF→SH；源invalid分支跳过count与rng.NextSample，最后除validSampleCount | SCGI-6保留光源/SH机制，明确修正归一化：固定cohort N，合法物理零保留，unknown/fault不发布整cohort；每尝试推进序号、pre-submit abort例外；不冒称逐分支同源 |
| PathTracing.hlsl::OutgoingDirectionalBounceAndMultiBounceRadiance / IsValidSample | hit geometry/material、sun visibility、emission、cache→Lo；inside/backface invalid | SCGI-5/6 Native material projection、真实双面语义；Le不再乘albedo；unknown不当sky |
| PunctualLightSampling.hlsl::SamplePunctualLights；PathTracing.hlsl::SamplePunctualLightBounceRadiance | light-origin ray→hit sample(PDF/albedo/normal/IDs)→patch reconnection/Jacobian/visibility | SCGI-6独立实现该传输分解，不是逐行为等价port；LightDatabase为唯一真值；stable instance/primitive/generation+t验证；pool规模、sampler、fixed-N/整cohort失败与Native材质范围不同，见2026-10-31复核 |
| SurfaceCache.cs::RecordFiltering、TemporalFiltering.hlsl::FilterTemporallyVarianceGuided、Estimation统计、TemporalFiltering.compute | A0估计累计→可选A1空间→独立A2时域后滤波；short mean/variance/count驱动adaptive hysteresis | SCGI-7完整三角色，A0/A2持久、A1 scratch；开关四组合/seed/defrag/reset；仅A0真实cohort增长count；本地dirty/事务 |
| SpatialFiltering.compute | tangent-plane jitter、voxel尺度、cache lookup→空间滤波L1 | SCGI-7读写分离、plane/normal/cascade rejection，不当全3D平均 |
| IrradianceCompression.hlsl::Compress / Decompress | 正交SH、L0→逐颜色L1相对归一化 | SCGI-7数学实现；母稿oct压缩描述不成立；零L0/invalid/HDR独立处理 |
| Common.hlsl::SphericalHarmonics::CosineConvolve / Eval | Y00、Y1与A0=π/A1=2π/3，源y/z/x次序 | 本地显式重排0/x/y/z，保持标准卷积；半球常量ng方向πL，撤销设计中间过程的5πL/4误算及自定义核。signed residual不使用L1/L0压缩 |
| U-URP ScreenResolveLookup.compute::Lookup | 当前depth/flat normal、cache、rank0邻域→quarter-width/height L1+depth | SCGI-7为half-width/height anchor guide、full写域与confidence；本地fixed disk/无方向扰动/邻bin搜索不是同source filter，screen touched stats仅candidate |
| U-URP ScreenResolveUpsampling.compute::Upsample | 盘状多tap、plane/normal权重、shaded normal→full irradiance | SCGI-8融合Native且各capacity route保持本地等价；本地2×2 bilinear/严格guide资格不等价source kernel；逐tap解压后混合，差异见2026-10-31复核 |

本地差异包括：两bank事务、query Product/residency leases、native材质分桶与同提交完整alpha tail、固定cohort、coverage/unknown、AO去重、lighting reactivity、共享变形、origin重基、packed lighting-directory容量route与近场residual。这些不是Unity/PBRT既有WebGPU能力的adoption声明。Unity公开性能/稳定性描述不作为EEngine帧时或质量依据。

### RadeonRays原始算法到WGSL映射

R-DX前缀 src/core/src/dx/。已核下列host/kernel的关键执行与数据依赖；实施须保存实际移植文件/notice与本地对应函数，而不是只有本表项目级映射。

| source entry | 本地stage / 保留内容 | 必需平台适配与验证 |
|---|---|---|
| hlbvh_builder.cpp；kernels/build_hlbvh_fallback.hlsl::Init / CalculateAabb / CalculateMortonCodes | bounds、Morton、primitive refs | shared Product payload decode；signed float bound reduction/退化轴；CPU brute-force bounds |
| algorithm/radix_sort.cpp、scan.cpp、kernels/block_scan.hlsl | histogram→exclusive scan→scatter，32bit key的完整digit链 | workgroup/subgroup路径；不固定wave，不用跨组轮询；相同keys stable tie-break |
| build_hlbvh_fallback.hlsl::EmitTopology | ranges/split/children/parent/leaf | GPU integer addressing、分段arena；0/1/repeated Morton与极端深度 |
| update_hlbvh.cpp；build_hlbvh_fallback.hlsl::InitUpdateFlags / Refit | leaf更新→完整parent bounds | donor原子flag发布不能逐字译到WGSL；改level-list多dispatch，证明无跨组普通写读竞争 |
| restructure_hlbvh.cpp；kernels/restructure_bvh.hlsl::InitPrimitiveCounts / FindTreeletRoots / Restructure | treelet cost/reordering、改善tree quality | workgroup内独立treelets，上层另refit；保留完整SAH决策，不省略restructure后宣称全profile |
| hlbvh_top_level_builder.cpp；kernels/top_level_intersector.hlsl | instances bounds/transform/mask与BLAS directory→TLAS查询 | 共享GpuScene instance identity，非均匀变换保持t意义；page leases与dynamic revision |
| kernels/intersector.hlsl::TraceRays；intersector_common.hlsl；intersect_structures.hlsl | ray-box/triangle、near-first、closest/any、barycentric、stack | shader调用改GPU work→native coverage/material bins→continuation；batch spill/深alpha不能变成miss |
| fallback_intersector.cpp / intersector_dispatch.cpp | kernel selection、scratch尺寸/输入输出调度 | TypeScript/EEngine GPU资源与FrameProgram绑定；无第二queue/context/renderer |

WebGPU适配不是“RadeonRays可直接接入浏览器”；它是保留算法闭包、换执行与资源表达。CPU独立oracle→WGSL真实kernel→EEngine production consumer三层齐备后才提升对应算法采用状态。硬件RT未来可替换AS/traverse，但本模块不预建空native backend。

### Near-field screen gather的有限donor范围

SCGI-9源码复核固定为GPUOpen FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，MIT，Copyright (C) 2024 Advanced Micro Devices, Inc.；本地`.local/fsr3-source2`为研究副本。`ffx_brixelizergi_main.h` 的 SpawnScreenProbes（444）、Reproject（607）、Fill（894）、Project（1067）、Interpolate（1446）与`ffx_brixelizergi_probe_shading.h`的SH关系是 **Reference / stage-decomposition Adapt**，本地对应`ScgiGather::encodePrevious/encode`及`scgi_gather`同名kernels。没有复制其SDF/brick查询、压缩RGB、wave操作或完整shader；不是逐行shader port。半球Gram、hemioctahedral PDF、exact triangle/screen配对、Native diffuse source、signed history与事务为 **Original/Local**。独立CPU积分、实际WGSL kernel和公开Renderer消费记录在执行§7.15；这些只支持所列机制，不能将它写成整套Brixelizer GI移植或性能adoption。

FidelityFX路径 sdk/include/FidelityFX/gpu/brixelizergi/ffx_brixelizergi_main.h、ffx_brixelizergi_probe_shading.h 与 docs/techniques/brixelizer-gi.md。已核FfxBrixelizerGISpawnScreenProbes、screen reprojection/fill、SH projection/blend、FfxBrixelizerGIInterpolateScreenProbes的阶段关系，以及其中SDF/brick查询依赖。

本地SCGI-9保留spawn→reproject→directional sampling→project→interpolate的完整选定screen子算法；SDF距离查询改当前世界triangle query/精确screen validation；brick radiance/irradiance改SCGI world prediction；specular分支不属于本模块。diffuse-only无residual反馈源、配对world prediction、δL投影和下一帧field消费是 **Local/Original integration**，不是AMD已有功能。数学需要独立能量/时序oracle与production画面，不以“源于Brixelizer”证明残差正确或更快。

追加核对明确：逆cosine卷积仅恢复moments，半球上的radiance预测还需要`G(ng)=∫YYᵀ`的Gram解；该解析inverse及配对残差是本地推导，非FidelityFX源码移植。常量零残差证明限同支持半球，法线混合/窄亮源须独立画质验证。probe持久history选SH/guide/moments，directional radiance仅临时；world-only field/seed与signed residual严格分开。具体公式和本轮CPU数值核对只在设计§11/13与执行复核记录维护，不复制成另一数学authority。

SCGI-1（2026-10-17）来源映射：`render/gi/ScgiAbi.ts`、`ScgiCapacity.ts`、`ScgiPublication.ts`、`ScgiRuntime.ts`及command checked通知接线均为 **Local**；复用本仓库Float16、ResourceAccounting、FrameGraphBindingLayout、Native descriptor generator与GPUCommandContext，不宣称移植Unity/RadeonRays算法。本轮真实GPU证据仅覆盖ABI/资源事务/实际descriptor；前述cache/query/estimation/gather来源仍为后续单元Planned Adapt/Reference，不能晋级production adoption。

SCGI-3（2026-10-17）Local实现映射：固定Unity revision/license同上，已复查U-core `PatchUtil.hlsl`的ResolveVolumePosition/GetDirectionIndex/ResolvePatchIndex、`RingBuffer.hlsl`的LoadConfig/IsPositionInUse、`Scrolling.compute::Scroll`、`Eviction.compute::Evict`、`Defrag.compute::Defrag`、`PatchAllocation.compute::Allocate`和`PatchAllocationRequest.hlsl`；研究cell→slot、两段rank age、bounce请求、wave原地搬迁与ring full/empty边界，不复制UCL源码或任意rotation矩阵。`ScgiCache.ts`/`scgi_cache.ts`本地用普通oct+signed modulo、atomicMin独立claim、下一dispatch初始化、portable hierarchical prefix、free-list+logical active ring、source/destination不交叠snapshot/apply、四类配额轮转、两bank事务与完整identity/plane验证。`ScgiAbi.ts::cacheState`16B及368B move ABI为Local，不改变patch288B的post/cohort状态。与donor差异明确：无固定wave假设、无跨组原地依赖，不要求部分budget完成全部压紧；request经cell解析并拒绝不相容surface，不保留旧slot指针。真实GPU oracle50帧覆盖同格竞争、R24、scroll/eviction/rank、部分defrag、U=1工作、bounce producer/consumer、ABA、abort和64K容量；完整来源/成本/失败记录见执行§7.5。仍未生产GI接线、不宣称Unity代码移植adoption，也未把RadeonRays/estimate/filter/gather提前标完成。

SCGI-4（2026-10-17）来源映射沿用上述固定Unity revision的U-URP `PatchAllocation.compute::Allocate`：检查screen shuffle permutation、motion/prev SH seed、单边plane比较及seed更新count。它仅为 **Reference**，Unity Companion License源码未复制/逐行翻译。本地`ScgiAnchors.ts`、`scgi_anchor.ts`及`primary_surface_identity/motion.ts`为 **Local**：借本仓库resident geometry decoder与Native主表面数学，全域half anchor、commit-only循环需求窗口、精确64B身份、双向绝对plane/完整guide/scale/epoch验证，seed只初始化A0/A2而真实count0；不沿用donor伪样本count。`GpuScene`16B lineage与Native material真实内容revision、304B patch/112B request与field/384B move为本地配套。当前场景入口`encodeSceneAnchors`与`FrameInstanceTransforms.assertSource`同为 **Local/Original integration**，将已有GpuScene/frame/Product/Native publication接到同command，补编码/提交前current检查与GPU geometry/material/group拒绝；不新增第三方算法或独立scene。最早实施快照见执行§7.6，当前范围、GPU接线结果与延期动画边界见执行§7.10；不提升为Unity算法port或完整GI production adoption，RadeonRays完整机制仍按SCGI-5推进。

SCGI-2/5阶段保存（2026-10-17，未关单）：上述RadeonRays revision的build_hlbvh_fallback.hlsl/scan/sort/update/restructure和intersector_common.hlsl算法适配对应本地`scgi_bvh_build.ts`、`ScgiBvhBuild.ts`、`scgi_query_geometry.ts`；portable hierarchical scan、dispatch间依赖、深度balanced rescue、parent continuation、native coverage bin/tail调度为本地WebGPU表达。GPU局部验证不提升production adoption，完整缺项见执行§7.7。共享skin/morph研究另查WickedEngine revision `cb4a81c853cbdf3b792ba539888a3353512ce52c`的`WickedEngine/shaders/skinningCS.hlsl::main`、`ShaderInterop_Renderer.h`（MIT，Turánszki János 2026）：morph先于skin、共享palette与输出、normal/tangent处理为Reference，尚未采用代码；其bindless/root constants不直接移入WebGPU，不能据此声明共享变形已实现。

SCGI-2统一返工（2026-10-17）：`GeometryProductQuerySection` v3、`GeometryQueryDirectory`分段地址索引、`GeometryQueryDomain`及streaming glue为Local；cook source correspondence保留既有meshoptimizer/Nyx分组结果并附加source triangle/vertex remap，不移植另一套scene。query GPU group/meshlet校验及属性访问复用本仓库`geometry_source_decode`/`virtual_geometry_product`，不另造一套页解码ABI。用户本轮明确暂不实现skin/morph，WickedEngine skinning条目继续为后续动画模块的Reference，不作为SCGI-2完成前置；具体范围与未闭合项以执行§7.8为准，不提升production adoption。

SCGI-2 query工作集（2026-10-17）：`GeometryQueryWorkingSet` 的GPU asset局部域归并、延迟反馈和容量窗口，`GeometryQueryCut` 的DAG replacement cohort/ancestor closure，directory v2 source remap、coverage包络复核及`ScgiQueryScenePublication`均为 **Local/Original integration**。逆矩阵归一化沿用本仓库`geometry_query_instances`的现行刚体数学，读取同一GpuScene/GeometryProduct；流送、三槽ring、页pin与最后consumer退休复用原owner。不宣称移植新的meshoptimizer简化/拓扑证明，不把Nyx raster coarse误差当薄墙/alpha保真证明；当前critical几何保持精确。既有Nyx/meshoptimizer与RadeonRays固定revision、license、阶段映射保持原记录，新的局部GPU验证不提升完整第三方算法adoption或默认生产GI状态。

SCGI-5（2026-10-17）延续固定 RadeonRays revision `c8890b96b1f976bedd2cd280cc170dff5d655e0a` 与现有 MIT/Bullet notice，不新增独立第三方依赖。函数映射为：`build_hlbvh_fallback.hlsl::ExpandBits/CalculateMortonCode/delta/FindSpan/FindSplit/EmitTopology`→`scgiBvhBuildWgsl` 的 Morton/拓扑；`algorithm/radix_sort.cpp`、`scan.cpp`与`kernels/block_scan.hlsl` 的 histogram/prefix/scatter→`scgiBvhRadixWgsl/scgiBvhScanWgsl`；`update_hlbvh` 的 leaf 更新/refit职责→`update_leaves`及dispatch分层refit；`restructure_bvh.hlsl::Restructure`→`scgiBvhTreeletWgsl`七frontier subset-DP；`intersector_common.hlsl`与TLAS/BLAS intersector的box/triangle/instance职责→`scgi_query_geometry`的affine t-preserving query与parent continuation。保持 **Adapt/Reference，尚非完整Renderer production adoption**：WGSL不同物理布局、GPU dirty/quality策略、shared affine/source-slot compaction、静态BLAS引用计数、候选复制事务、GPU count/compact tail、Native coverage/diffuse/VT接线均为本地实现或本仓库owner扩展，不能宣称这些策略逐行来自AMD。当前真实owner数值、生命周期与GPU接线结果见执行§7.11；SCGI-8默认生产消费和SCGI-10整链成本/画质仍需各自验收。

SCGI-7（2026-10-17）：再次核对Unity Graphics a7e4c051d256a781ab362c64316b125a1e104694（Unity Companion License），core Runtime/Lighting/SurfaceCache/SurfaceCache.cs::RecordFiltering、TemporalFiltering.hlsl::FilterTemporallyVarianceGuided、TemporalFiltering.compute、SpatialFiltering.compute::FilterSpatially、IrradianceCompression.hlsl::Compress/Decompress，以及URP Runtime/RendererFeatures/SurfaceCacheGIRendererFeature/ScreenResolveLookup.compute::Lookup。研究A0/A1/A2、adaptive drift、tangent jitter/voxel、中心小权重、rank0、独立位置/方向随机维度与L1/L0归一。全部为Reference，UCL源码不复制/逐行翻译。本地ScgiFilter/scgi_filter为Local：relative variance防HDR溢出、cohort/count/seed语义、双边plane/身份、coarse权重、GPU scale/flags、分段完整写、touch归并、commit-only配置reset。ScgiInvalidation/scgi_invalidation的source facts双bank/old-new GPU dirty亦为Local，复用GpuScene snapshot和原command。raw→filter与field→seed局部GPU消费不提升Unity代码port或完整Renderer production adoption；Native切换归8，整链资格归10。

SCGI-8（2026-10-17）：`ScgiRenderer`、`ScgiLightingWindow`、`ScgiNativeWindow`、`scgi_native`、`scgi_lighting_gather`及FrameProgram/Native/事务接线为 **Local/Original integration**，复用EEngine GeometryProduct、Native材质/VT、lighting directory、VSM数学、原Temporal与同command提交；没有新增第三方renderer。上述RadeonRays固定revision `c8890b96b1f976bedd2cd280cc170dff5d655e0a`（MIT/Bullet）的Morton/radix/scan/拓扑/refit/treelet/intersection选定算法，经前述独立oracle、本地WGSL和本轮公开Renderer实际GI→field→Native GPU消费，记录为**所列机制的生产Adapt**；不是整套RadeonRays SDK移植/兼容资格，也不证明整链性能。Unity固定revision `a7e4c051d256a781ab362c64316b125a1e104694`仍为UCL **Reference**，未复制/逐行翻译；本轮不改变其许可或伪称Unity port。Brixelizer的SCGI-9子算法未实施。生产证据、受测能力及未验证范围见执行§7.14。

### SCGI执行重构来源复核（2026-10-18，R1/R2/R3已实施）

下表记录研究与实际采用边界，唯一目标/步骤仍在SCGI设计§4/5/13/15/19及执行R1～R3，不构成第二authority。§7/SCGI-8/9既有adoption仅限当时所列机制。R1已有独立query GPU oracle与公开1080p实验屋消费，见执行§8.4；R2批处理与独立GPU/公开场景检查见执行§8.5；R3的Native请求/源共享与局部GPU证据见执行§8.6。

| 固定来源与许可 | 真实入口 / 研究内容 | 本地映射与适配边界 |
|---|---|---|
| [TinyBVH](https://github.com/jbikker/tinybvh/tree/c9be3103cc9693b456b0a0353927c11cac7d710f)，`c9be3103cc9693b456b0a0353927c11cac7d710f`；MIT，Copyright 2024 Jacco Bikker | `kernels/traverse_tlas.cl::traverse_tlas/isoccluded_tlas`：scene TLAS→instance inverse transform→BLAS descriptor offset/root；`kernels/traverse_bvh4.cl`：v0/edge1/edge2直接求交；`kernels/traverse_cwbvh.cl`：wide traversal比较 | **Reference** 用于R1 scene TLAS/descriptor offset分离的组织；本地为`ScgiQueryArena`和`scgi_query_scene`，未复制其stack或节点编码，不宣称代码移植/官方WGSL port。WGSL采用有限arena offsets、完整parent回退与GPU空间路由；p0/p1/p2精确位置及source ref为Local。BVH4/CWBVH未移植 |
| [RadeonRays](https://github.com/GPUOpen-LibrariesAndSDKs/RadeonRays_SDK/tree/c8890b96b1f976bedd2cd280cc170dff5d655e0a)，沿用固定revision及MIT/Bullet notices | `src/core/src/dx/kernels/top_level_intersector.hlsl::TraceRays`：TLAS/BLAS完整遍历与instance切换；`intersector_common.hlsl::IntersectLeafNode/fast_intersect_triangle`：leaf/triangle路径 | 既有build/refit/treelet与triangle/slab Adapt继续使用，许可证保留；R1 parent遍历、源descriptor、GPU空间路由为 **Local integration**。`NonUniformResourceIndex`资源数组改为共享arena offsets及有限域路由；不复制C++/DX/Vulkan封装，不将旧quantum尾巴说成donor要求 |
| [FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`；MIT/AMD 2024 | `sdk/include/FidelityFX/gpu/brixelizergi/ffx_brixelizergi_main.h::FfxBrixelizerGIFillScreenProbes`及spawn/reproject/project/interpolate；其世界transport依赖SDF/brick radiance cache | 既有screen阶段参考保留。其query不是EEngine exact triangle+Native diffuse source的同成本donor，不能按AMD性能倒推本地速度。R3先需求后Native复用、sourcePixel身份配对、visibility资格/补缺是 **Local/Original design**，不宣称AMD已有相同实现 |

R2实施前核读[pbrt-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a)，固定revision `b4ce9687e6c695f5582997c61b0c66cf064bdb4a`、Apache-2.0；具体`src/pbrt/wavefront/workitems.h::RaySamples/PixelSampleState/ShadowRayWorkItem`和`integrator.cpp::WavefrontPathIntegrator::Render`的finite queue reset→closest→material→shadow/样本state。作为 **Reference**：本地`ScgiEstimator`/layout与`scgi_estimator`按固定样本身份、独占path radiance、compact shadow、确定性reduce重组既有积分，不复制CUDA/OptiX、SOA模板、场景/film或C++队列，也不声称完整pbrt移植。稳定light page/slot CDF、WebGPU跨dispatch同步/indirect、固定pool与cohort、同publication事务均为 **Local integration**。真实GPU窗口独立性、独立积分与公开1080p消费见执行§8.5；这些结果不提升pbrt adoption。Unity仍是UCL Reference，未复制/逐行翻译。R1既有Adapt与TinyBVH Reference范围不变。

R3实施复核固定FidelityFX 1.1.4同revision的`FfxBrixelizerGISpawnScreenProbes`、`FfxBrixelizerGIFillScreenProbes`及project/interpolate阶段，维持 **Reference**。`ScgiGatherWork`/`ScgiNativeWindow`/`scgi_gather_source`/`scgi_native`和Native/FrameProgram接线属于 **Local/Original integration**：GPU exact source请求、Native本次求值共享、窗口drain、VSM invocation资格与补ray不是AMD源码的逐行移植。本地固定N/PDF/Gram/signed residual及世界隔离不变。真实GPU exact 2×2/material/VT/满绑定/缺页和公开1080p消费见执行§8.6，不提升整个Brixelizer或第三方SDK adoption。

**2026-10-31 源码架构复核，非adoption晋级。** 用户明确three.js仅为场景来源，不是GI算法/性能基准。重新核读同Unity revision的core/URP完整SCGI阶段，并扩至`Runtime/Sampling/QuasiRandom.hlsl::QrngKronecker2D`、`Runtime/UnifiedRayTracing/TraceRayAndQueryHit.hlsl::TraceRayClosestHit`、Compute `RayQuerySoftware.hlsl::RayTraversalStack/Proceed`及URP `ShaderLibrary/GlobalIllumination.hlsl::SampleScreenSpaceGI`。保持UCL Reference；不复制/逐行翻译为生产代码。新增事实：`PatchUtil.updateMax=32`，饱和后adaptive，fallback short=0.91/long=0.995；GetDirectionIndex在oct前固定旋转；screen allocation刷新已有patch geometry且seed count=16；screen lookup逐pixel固定QRNG并扰动位置/方向，A1/estimation才随frame推进；continuation读写同一A0 UAV；UnifiedRT存在Compute后端且SCGI helper强制opaque。上述不能被现有“完整三角色/半分辨率/融合Native”映射解释成行为相同。本地fixed representative、strict identity allocator却宽screen support、hash sampler、filter/reset、previous-only/budgeted传播、112B half-field/窗口搬运及paired residual均是需重新裁决的Local行为。最小GPU cache→filter实验确认revision替换被拒且lookup持续touch、代表不刷新；不是完整Renderer动态材质验证。完整对照/原始证据边界见[诊断§9～§12](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md#9-逐阶段源码架构对照用户澄清后追加)。不据来源成熟或局部编译/数值结果宣称已达到源画质、速度或完整port。

## VT 无损传输压缩研究（2026-10-20）

目标与执行只读 [VT 传输设计](../design/eengine-v4-vt-transport-transcode-2026-10.md)及[执行文档](../implementation/eengine-v4-vt-transport-transcode-execution-2026-10.md)。设计阶段只有研究与独立字节调查；随后用户授权的实现已完成固定 WASM、真实 Worker 与新生产 VT GPU 消费，精确证据和限制见执行 §7。采用的是 CPU 解压内核，不是 GPU Zstd，也不是全 Renderer 性能资格。

| 固定来源与许可 | 核读的真实入口及物理行为 | 本地目标映射与当前边界 |
| --- | --- | --- |
| [Basis 内的 Zstd](https://github.com/BinomialLLC/basis_universal/tree/99f52d63aa6799cbdaecfe977111dc5ec3b31d47/zstd)，revision `99f52d63aa6799cbdaecfe977111dc5ec3b31d47`，版本宏 1.5.7；选择 `zstd/LICENSE` 的 BSD 许可 | `zstd.h` 的长度/边界/上下文合同；`zstddeclib.c::ZSTD_getFrameHeader/ZSTD_findFrameCompressedSize/ZSTD_initStaticDCtx/ZSTD_decompressDCtx` 及其帧解码/多帧循环。上游允许多帧、skippable 和可选内容长度，不能直接当作受限单页协议 | **已复用 CPU 解压内核并接入新生产细页。** 原版解压算法完整编成独立轻量 WASM；本地包装限制单帧、无字典、已知原生长度、窗口、校验和与固定输出容量，接入现有 `TiledTextureTransport`/Cooked Worker。不是接入整个 Basis 编码器或 libktx，不改上游熵解码/LZ 重建算法 |
| [Ludicon/spark.js](https://github.com/Ludicon/spark.js/tree/b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf)，revision `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf`；JS 为 MIT，WGSL 另受 Spark EULA | `src/spark.js::encodeTexture/#loadPipeline`；`spark_bc7_rgb.wgsl`、`spark_bc7_rgba.wgsl`、`spark_bc4_r.wgsl` 的输入、块写入和入口。16×8 工作组、逐 invocation 编块；144 页的 BC7/BC4 输出 pitch 分别为 768/512 B；公开 JS 私有 submit、复制默认 layer 0 | **仅参考，本模块不采用。** GPU 图片重编码增加 RGBA 展开/上传、编码工作和质量闭包；本轮选择最终 BC 的无损传输压缩，不复制 proprietary shader，也不以许可阻止学习研究。既有大纹理探索与 DEFER 记录不提升成 144 页生产资格 |

Local / Reuse：继续复用 `TiledTextureCook.#region` 的原始 BC 内区块与必要边界条带、现有目录/范围/shard 认证、Cooked Worker 池/信用/独占租约/缓存，以及唯一 `VirtualTextureResidency` 上传事务。schema 2、两种长度、受限帧包装与统计是本地工程；不改变现有 VT 的 LibVT/Wicked/Intel 来源范围。本地 `TiledZstd.c` → 静态 DCtx/帧头/帧长/精确解压；`TiledTextureDecoder` → 固定4 MiB与二进制hash；`TiledTextureTransport`/Cooked Worker → 范围认证后原生独占BC；`VirtualTextureResidency.copyTile` → 原有atlas/页表/Native/query。构建清单 `vendor/tiled-zstd/source.json` 固定源、glue、compiler与binary hashes。独立Node/WASM恶意帧及全8,550页新旧最终BC逐字节检查、真实GPU非零layer/abort/victim/query消费齐备；有界C合同/产品/记账为Local，上游帧解析/熵解码/LZ重建/checksum完整保留。合成页受限网络测量有收益，高速冷读有初始化税；不把来源复用自动提升为全场景提速。

<a id="extreme-web-asset-compression-2026-10-20"></a>

## 极致 Web 资产压缩：移植来源与本地映射（2026-10-20）

唯一目标/步骤见[新设计](../design/eengine-extreme-web-asset-compression-2026-10.md)与[新执行](../implementation/eengine-extreme-web-asset-compression-execution-2026-10.md)。上一节BC/Zstd是已完成旧模块的来源历史，不再限制当前图片传输路线。本节是 **Reference / Planned Adapt**，不是已取得分发权、已移植或production adoption声明；后续在同一映射补真实函数、patch/build身份与必要消费结果，不另建进度文件。

### 固定来源与可移植边界

| 来源 / revision / 许可 | 核对入口与实际行为 | 当前选定范围 |
| --- | --- | --- |
| [Spark.js](https://github.com/Ludicon/spark.js/tree/b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf) `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf`；JS MIT，WGSL另受[Spark EULA](https://ludicon.com/sparkjs/eula.html) | `src/three-gltf.js`用途分类；`src/spark.js::encodeTexture/#loadPipeline`按RGB/RGBA/RG/R选择BC7 RGB/RGBA、BC5、BC4；`src/utils.js`图片解码与`src/shaders/utils.wgsl` mip；编码正常路径submit但不逐图等待，计时另读回 | 全套常规LDR PBR图片→GPU BC路线。保留所选完整内核；宿主submit、auto readback、renderer与生命周期不照搬。生产复制/分发前解决适用授权，不把JS MIT说成shader MIT |
| [gltf-tex](https://github.com/Ludicon/gltf-tex/tree/a05bd5950fb46fdffb813542f4258192ce6aa889) `a05bd5950fb46fdffb813542f4258192ce6aa889`；README/package声明MIT，具体notice在引入前取得 | `src/processors/avif.js::avifArgsForTexture/processTextureAVIF`：原生avifenc、10-bit、颜色IQ、normal/MR SSIM与Identity；单AO使用YUV400。颜色注释提444但argv未显式传444；灰度提取分支被禁用 | 忠实复现有效配置，再显式固定颜色444/数据无降采样与所用标量提取。不能把Sharp替代native路径或照搬禁用分支后仍称等价。normal XY只适用声明单位法线，不抹掉特殊XYZ/moment |
| [Spark实际PBR示例](https://github.com/Ludicon/webgpu-clustered-shading/tree/42ba9b8e0db0707207c38a1c2d0bd5bc09bce37d) `42ba9b8e0db0707207c38a1c2d0bd5bc09bce37d`；复制具体文件前核notice | `mini-gltf2.js`用途、`js/webgpu-renderer/webgpu-renderer.js::initImage` channelMask、`shaders/pbr.js`法线Z重建 | Reference：证明上游PBR语义/目标格式接线实际存在；不复制整个renderer，不声称示例证明EEngine任意Material Graph、精确coverage或VT已正确 |
| [libavif v1.3.0](https://github.com/AOMediaCodec/libavif/tree/1aadfad932c98c069a1204261b1856f81f3bc199) `1aadfad932c98c069a1204261b1856f81f3bc199`，BSD-2-Clause及依赖notice；[libaom v3.12.0](https://aomedia.googlesource.com/aom/+/3b624af45b86646a20b11a9ff803aeae588cdee6) `3b624af45b86646a20b11a9ff803aeae588cdee6`，BSD-2-Clause+PATENTS | avifenc完整encoder、codec option/bit depth/identity/range/quality；固定tag实际commit而非可变分支 | native离线工具。E0锁flags、依赖、binary hash/完整argv并确认tune可用；保留完整编码器，不生产自制AV1/WASM图片decoder |
| 当前vendor [meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4) `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT；本地`vendor/meshoptimizer/source.json` | 既有meshlet/LOD/重排、`meshopt_computePositionExponent`与vertex/index codecs参考；三角形codec可能变corner顺序 | 继续复用已有成熟几何生成，不无关升级；新主线F32-exact SoA+Zstd/raw，不把旧选组结果扩成全家族否决，不默许有损位置或corner变化 |
| [Zstd v1.5.7](https://github.com/facebook/zstd/tree/f8745da6ff1ad1e7bab384bd1f9d742439278e99) `f8745da6ff1ad1e7bab384bd1f9d742439278e99`，选择BSD-3-Clause许可路径 | 完整native encoder；`ZSTD_getFrameHeader/findFrameCompressedSize/initStaticDCtx/decompressDCtx`及完整熵/LZ/checksum内核 | 几何/精确通道。受限单frame、无字典、已知输出/窗口上界；可复用既有内核，但新source/build/binary manifest必须指明实际来源，不能把Basis vendor误标为独立Zstd树构建 |
| [WebGPU](https://gpuweb.github.io/gpuweb/) / [WGSL](https://gpuweb.github.io/gpuweb/wgsl/) living规范，2026-10-20核对 | BC feature、压缩块copy与256B pitch、external image queue顺序、WGSL精度/可选shader-f16；压缩格式不是通用storage texture | Local platform integration：先协商后创建；storage block buffer→texture，按真实layer/mip/origin；没有每图GPU→CPU控制，不假定draft能力或所有设备支持BC |

### 阶段到本地owner的映射与不可简化点

| 阶段 | 优先复用/移植的入口 | 本地owner、完整性与适配 |
| --- | --- | --- |
| 依赖/语义/通道 | Spark `three-gltf.js`、gltf-tex用途处理；既有EEngine依赖分析 | Cooker新recipe；真实Material Graph决定通道，不盲套glTF固定用途。常量/去alpha/去重、有限码率搜索为本地工程，不能删仍有consumer的通道 |
| 原生AVIF | gltf-tex `avifArgsForTexture/processTextureAVIF`→完整libavif/libaom | 新离线producer；High/Extreme保留donor锚点再搜。XYZ/moment、精确coverage与HDR边界按新设计，不能用单一RGB PSNR替代全部语义 |
| 浏览器解码 | Spark `utils.js::loadImageDecoder/loadImageFromBlob`及`encodeTexture`必要VideoFrame→ImageBitmap适配 | 同一准备体系/AssetWorkerPool内的image lease；decoder no color conversion不等于external copy无转换，数据通道按新设计§8分别控制与验证。保留orientation/premultiply语义，适配复制计账，取消/迟到close和信用为Local。不复制第二个网络池，不默认JS整图RGBA copy |
| GPU mip | Spark `utils.wgsl`及对应JS配置：sRGB、alpha权重/scale、normal处理 | 新GPU recorder；完整保留选中数学与精度，扩展到合法完整1×1/NPOT链。provided XYZ/moment不normalize；专用mip沿canonical producer，不独立cell生成边缘错误mip |
| BC7 RGB / RGBA | `spark_bc7_rgb.wgsl`、`spark_bc7_rgba.wgsl`对应完整选定variant | recorder→block scratch→Residency；保留候选/搜索/误差/端点/索引/打包、原执行组织。宿主重排不是mode6简化；sRGB/linear按真实语义 |
| BC5 / BC4 | `spark_bc5_rg.wgsl`、`spark_bc4_r.wgsl`对应完整variant | BC5 normal XY及BC4标量bank；Native/coverage/shadow/query和任意通道读取同切。不能全用RGBA内核后声称验证了上游全部格式 |
| command / copy / fence | Spark `encodeTexture`低层输入/dispatch/copy顺序；本仓GPU事务机制 | 删除上游私有submit/auto readback，record进现有command；外部queue copy不得覆盖未提交读，输入/scratch按fence复用；CPU对象close、GPU临时退休与最终资源发布分开 |
| VT owner/cell/assembly | **Local / Original integration，Spark没有本地VT闭包可直接移植**；既有VT采样/映射规则复用 | 唯一decoded texel owner→有界邻域→完整144²页→原Spark kernel；包含地址模式/NPOT/重叠块/AVIF cell边界/fine-tail。不能声称gutter自动解决一切或原BC/Zstd路径仍是fallback |
| 精确字节/几何传输 | 完整Zstd encoder/decoder；已有CPU WASM受限包装可直接复用必要机制 | exact-bytes/compact-geometry结果；单frame/长度/窗口/hash先检。不能删错误/熵解码步骤，不为raw例外保留旧几何ABI |
| 几何生产与reader | 既有meshoptimizer/Nyx生成与EEngine共享source decoder | 新紧凑F32 SoA→全部CPU/GPU reader一次切换，保留source/corner/remap与现有属性精度。不另存query精确副本，不重复宣称已存在oct/half收益 |
| 身份/信用/发布 | EEngine现有准备与Residency机制，按新产品重新闭合 | Local：有限tagged receipt、source/task/epoch、能力/容量、hidden/publication/abort/retry/loss、scene unload/growth。职责可复用，不通过旧schema adapter保留旧owner |

保留完整选定profile不等于复制上游所有可选功能/renderer/线程池；合法删除的是未选定宿主职责，不是算法必要阶段。新移植的具体函数/patch和源码身份在实施时补，独立数值、生命周期与真实新production消费齐备后才提升adoption。

### 旧U0实验的可引用范围

旧 U0 的 `results.json`、剩余 geometry probes 和构建/hash记录已随开源前清理从工作树退休，原始字节、失败和来源由 Git 追溯，不再提供失效的本地二进制入口。Basis `1706f948a2f0992d7a6dc2a909f35690b508571c` Apache-2.0、Zstd及vendor meshoptimizer的历史来源结论不变；现行压缩与几何验证使用当前 producer、准备器、Residency 和 oracle，不保留第二套可执行实验链。

其有限样本的字节、往返、精确资格/SoA模型仍是历史事实；“Normal/ORM只能lossless WebP”“单RGBA kernel代表完整Spark”“submit完成等待就是shader成本”“默认XUBC7 Q100且否决图片路线”等推论已撤销，详见新执行§10。原失败、错误fixture/初始化/身份与baseRevision笔误不静默改写；它们不是新内核bug或新路线资格。本节不声称新全资产压缩比、许可授权、GPU性能或生产采用已完成。

### E0取回与阶段映射细化

本轮使用`engine/tools/extreme-web-asset/sources.json`固定8个真实checkout，完整tracked tree hash及选中文件hash由`prepare.mjs`写入`.local/extreme-web-asset/sources.json`；有限机器快照`e0-baseline.json`锁原生工具/源码/许可页面身份，不是进度或adoption记录。工具直接构建libavif1.3.0+libaom3.12.0，另锁zlib1.3.1 `51b7f2abdade71cd9bb0e7a373ef2610ec6f9daf`（Zlib）、libpng1.6.47 `872555f4ba910252783af1507f9e7fe1653be252`（libpng-2.0）、libjpeg-turbo3.1.0 `20ade4dea9589515a69793e447a6c6220b464535`（IJG/BSD/Zlib）、NASM2.16.03 archive SHA256。完整license/third-party/PATENTS副本只随本地工具保存，公开分发时仍须随实际依赖交付，不由账本替代。

Spark LICENSE明确JS MIT、shader另受EULA；2026-10-20取回EULA/Commercial页面hash在快照。EULA的引擎/工具分发例外为evaluation且附下游/attribution等条件，不是通用生产授权；Commercial还有项目/下游条件，本轮没有购买/联系/确认授权，不复制shader到生产。gltf-tex所选pin只提供MIT声明、未找到独立版权notice，因此复现argv/研究处理阶段，但不将其源码直接vendor为MIT完整交付。不能以这些具名事项技术否决路线，也不称已获得权利。

| donor阶段 / 关键条件 | 已核清的本地适配决定 | E1须保持及对照 |
| --- | --- | --- |
| Spark `#loadPipeline`：无shader-f16时移除enable、f16/half向量/矩阵/字面量，五类机械替换 | 两个precision profile，cache键区分；不是自写另一个低质量encoder | 每个BC7 RGB/RGBA/BC5/BC4原完整kernel，分别同能力donor对照；不删搜索或改mode |
| `#generateMipmaps`：默认magic；alpha选box、权重和每层alphaScale；fragment browser profile另有行为差异 | 先按真实浏览器/语义选择compute或fragment；不能把fragment未做的alpha权重/scale称已有 | 完整1×1/tiny/NPOT；必要provided chain保特殊语义。B=0必须在有损AVIF解码后由recipe恢复再触发XY分支，不能依赖AVIF恰好还原0 |
| gltf-tex native normal/MR SSIM Identity、AO400、colorIQ；normal预处理逐通道`-fx` | EEngine canonical normal一次读取原XYZ计算，避免R修改后G再使用已修改R；这是具名修正而非原样移植声明。scalar精确提R，XYZ/moment不归一化 | `native-profiles.mjs`固定显式CICP/444/400/full与alpha参数；工具smoke只证明参数有效，不证明材质画质 |
| `utils.js::loadImageFromBlob`→VideoFrame/ImageBitmap；`encodeTexture`Firefox VideoFrame适配；external copy | decoder/上传颜色处理分别控制，双backing计账，data ramp/alpha在解码后和上传后检查 | 不因no-conversion参数就假定queue copy无转换；保持关闭/transfer/cancel与orientation |
| `encodeTexture` exact-size input cache、block布局/256B pitch、非默认mip | 本地input池必须按真实尺寸/格式/mip隔离，不能用大纹理旧数据污染边块；target由唯一Residency传入 | layer/origin、tiny边块、跨mip和abort，不能沿用上游默认layer0或自动resize |
| stock私有submit与全局临时缓存 | 低层record挂当前command；`observeSubmission`回收input/scratch | 正常帧唯一submit；scene大准备按原scene owner隐藏批次drain，最后一次原子发布。不能保持整场景未提交command又等待自己的fence |

VT assembly、schema4目录/receipt、有限依赖reservation与scene隐藏批次属于Local，不假称上游实现。固定上游已经取回与配置smoke通过不提升GPU/生产采用；实际结果及未运行/具名依赖仅在新执行§12记录。

### E1隔离接线映射（非production adoption）

| 固定源入口 | 本地对应 | 保留与适配边界 |
| --- | --- | --- |
| Spark `src/shaders/spark_bc7_rgb.wgsl`、`spark_bc7_rgba.wgsl`、`spark_bc5_rg.wgsl`、`spark_bc4_r.wgsl` | `gpu/ImageTextureTranscoder.ts::create/record`；oracle从E0本地checkout按SHA读取 | 原完整内核，16×8、纹理gather、256B block pitch；f16不改，f32沿`#loadPipeline`五种机械替换。没有shader进入production vendor/dist；scope为local-evaluation |
| `utils.wgsl::magic_mipmap/mipmap/fullscreen_vs/mipmap_fs`、`spark.js::#generateMipmaps/#generateMipLevel` | 相同recorder逐logical level、每task独占uniform | compute magic/alpha box权重及alphaScale保留；fragment实际差异保留，alpha不足要求provided chain。逻辑层分离纹理避免NPOT物理padding改变滤波源，不采用donor resize当语义等价 |
| `utils.js::loadImageFromBlob/loadImageDecoder`、Firefox VideoFrame适配 | `codec/ImageTexturePreparation.ts::prepareImageTextureTask` | 先做有限profile/来源admission，再ImageDecoder或同表示ImageBitmap，独立控制no-conversion/straight-alpha；VideoFrame适配双backing收费/关闭，不复制donor网络owner |
| gltf-tex `src/processors/avif.js::avifArgsForTexture/normal预处理` | `codec/ImageTextureCook.ts`、`tools/extreme-web-asset/native-profiles.mjs/cook.mjs` | Reference/Local，不vendor无notice代码；用真实native IQ/SSIM/10-bit/Identity，normal从原XYZ同时计算；provided XY/XYZ不再normalize、scalar真实提取、exact coverage raw |
| `spark.js::encodeTexture`绑定/dispatch/block copy | `ImageTextureTranscoder::record/recordExact` | 私有submit/cache/runtime结构不移植；原EEngine command observer接收fence，输入/blocks保留至settlement。source/session/receipt/global credit仍为既有统一准备owner，不引入第二pool |

schema4目录/rect sweep/AVIF固定profile admission/constant restore/lease/有界pool/metadata与原子manifest为Local工程。`tests/oracle/image-texture-transcode-gpu.mjs`以stock Spark宿主独立生成对应precision的expected BC，另作数据上传、straight-alpha、exact coverage和lifecycle检查；实际计数/原失败/未覆盖宿主见执行§12。原始source/hash、EULA与evaluation归因保留不等于取得生产分发权；E1真实隔离producer→consumer证据也不冒称E2 production消费已存在。

### E2生产接线与保留依赖归属

Local / Adapt：`ImageTextureSource/Pages`→统一准备/lease→`ImageTexturePageAssembly`→同一Spark recorder→普通/VT长期owner→Native、coverage、Surface/query。图片/精确段身份、NPOT owner邻域、隐藏初始化与最终原子publication、主/query调度及fence退休为本地工程；没有新增第二pool、最终BC网络parser或旧schema兼容入口。Spark内核仍只接显式local-evaluation来源，生产shader分发权未记录，不提升正式production adoption。

Retained / Adapt：libktx `4d6fc70eaf62ad0558e63e8d97eb9766118327a6`的只读`KtxRead.cpp`桥及原JS/WASM逐字节移至`codec/vendor/image-ktx`；source.json区分原构建recipe和新`build-image-ktx-import.mjs`，保留license树。Basis `99f52d63aa6799cbdaecfe977111dc5ec3b31d47`的`basisu_resampler.cpp/basisu_resample_filters.cpp`及既有`CanonicalResample.cpp`继续用于完整canonical mip，独立native入口`CanonicalResampleNative.cpp`只做文件IO，不含BC编码；小输入linear/sRGB/normal三组native/WASM逐字节比较，不冒称全部尺寸/CPU架构资格。

Reference / Original：重新核对上文固定LibVT `464397d9e2c655f72ad59cd1166b14e29e1bad3a` MIT `renderVT.frag::mipmapLevel`的梯度/各向异性LOD和物理过滤边界。新的`image_texture_sampling.ts`为本地数学实现，不称LibVT移植：padded BC无法沿每层真实NPOT域直接硬件采样，故使用J·Jᵀ特征轴、最多8个主轴tap及逐逻辑层双线性/三线性；aligned走原硬件路径。不是复制上游Pmax/Pmin近似，也不承诺与driver各向异性核逐bit一致。代价明确为nearest一次load或最坏8×2×4=64次load，完整斜足迹/接缝/LOD与成本矩阵归E5，不能把有限小检查升级为最终画质/性能。


### E3离线评价与交付来源映射

- **Reference / External tool**：FFmpeg n8.1.2，tag object `1c2c67c0b9f7f66ab32c19dcf7f227bcd290aa4c`，peeled commit `38b88335f99e76ed89ff3c93f877fdefce736c13`，已读取真实 `libavfilter/vf_ssim.c::ssim_4x4xn_8bit/ssim_end1/ssim_endn_8bit` 与filter数据流。原文件LGPL-2.1-or-later；本机Gyan full binary启用GPL/version3，运行时记录完整binary SHA256及`-version`，不将该可执行文件或SSIM源码打入Web runtime。`metrics.mjs::nativeSsim`实际调用native filter，不是自己重写SSIM。32行窗口/极小窗口扩展/原像素权重是显式本地评价协议，不冒称原工具默认整图指标；更换binary则缓存失效。
- **Retained / Adapt**：Spark/glTF-tex/libavif/libaom继续使用既有pin与许可边界；新增`gpu-evaluate`调用完整原recorder而不重实现BC。六照明探针直接拼接EEngine `lighting_brdf`与`appearance_normal_filter`原完整函数；包装与采样域是Local，不是全部材质画质证明。
- **Local**：有限非单调候选枚举、donor-relative质量向量、immutable缓存/报告、HTTP Range合并、decoded邻域LRU和引用计数lease均为本地普通工程/生命周期代码，不包装为算法移植。Range≤256KiB/gap≤4096B/过取≤12.5%、LRU双backing≤8MiB与5秒idle为显式有界参数；不是引入新codec、第二pool或旧ABI桥。


## 2026-10-23 Directional VSM Q1 Quality Contract

**Reference, not a new complete donor port**: Timberdoodle Apache-2.0 commit
`1987cf3b8ddda42585d2470bb5806efbc96c6cae`,
[`src/rendering/virtual_shadow_maps`](https://github.com/Ipotrick/Timberdoodle/tree/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/rendering/virtual_shadow_maps),
[`src/shader_lib/vsm_util.glsl`](https://github.com/Ipotrick/Timberdoodle/blob/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/shader_lib/vsm_util.glsl),
[`src/rendering/tasks/shade_opaque.hlsl`](https://github.com/Ipotrick/Timberdoodle/blob/1987cf3b8ddda42585d2470bb5806efbc96c6cae/src/rendering/tasks/shade_opaque.hlsl)
and `src/shader_shared/vsm_shared.inl`. Re-read the actual cached source and
matched 17 source files byte-for-byte to the pinned remote revision.

| Source stage | Local mapping | Adoption boundary |
|---|---|---|
| `mark_required_pages.hlsl::main`: nonzero valid depth, shared clip selection and grouped request publication | `vsm_receiver_demand`: accept `0 < depth <= 1`; shared `vsm_fine_page_pair`, portable workgroup page-key aggregation, exact weights and bounded-probe fallback | Local integration. Donor distance selection differs from local containing-clip selection; local two-endpoint demand/weights are explicit redesign, not a faithful donor selection port. |
| `find_free_pages.glsl`, `allocate_pages.hlsl`: free/unvisited queues | `vsm_admission`/`GpuVsmAdmissionAbi` -> `VsmAllocatePagesPass` -> admitted protection/allocation/ShadowGeometry | Local complete raw demand plus deterministic log2 benefit tiers and page-key ties, all coarse admitted, explicit capacity pressure. No matching donor quality allocator is claimed. |
| `shade_opaque.hlsl::get_vsm_shadow`, `vsm_sampling.hlsl` and `force_always_resident_pages.hlsl` | `vsm_sampling`: primary fine -> containing adjacent fine -> emergency coarse; primary blends only into the requested fine endpoint | Local directional coarse pool/transition redesign. Donor force-resident mainly handles point/spot mip policy and donor four random raw taps do not validate the local Vogel profile. |
| `cull_and_draw_directional_pages.hlsl`, `cull_and_draw_pages_shared.hlsl::generic_vsm_mesh`, `gen_dirty_bit_hiz.hlsl` | Q2 candidate review only: shared source setup, triangle dirty rejection, page-confined depth raster versus virtual-clip atomic writes | Reference only. No mesh/task/Vulkan API port or completed work-avoidance adoption is claimed in Q1. |

Preserved local contracts: per-actual-texel receiver plane, reverse-Z zero-empty,
full gutter raster, full identity and reverse ownership, complete-page commit,
empty-page readiness, abort/retry and device-local resource retirement. Old
prior-frame failed in-flight bits no longer pin nonadmitted slots; queue ordering
and current-frame allocation-before-work-publication define that lifetime.

Independent CPU/GPU ranking and weighted aggregation, real production
FrameGraph/allocator with wrong old residents, actual high/bounded layouts,
compact-vs-management identity, paired receiver requests, full-page lifecycle
and eleven real atlas transition samples are recorded in the
[current VSM execution](../implementation/eengine-vsm-quality-execution-2026-10.md).
No full Renderer visual/performance qualification or completed Q2-Q4 adoption is
implied. Q1 is necessary bounded correctness/quality work, not a net-speed claim.


## 2026-10-23 VSM 重构来源选择

本节记录用户选择的完整模块目标及后续授权步骤1的实际适配，不改写旧Q1的实际来源或通过结果，
不提升R07/任何新机制为adopted。执行只读[当前三步计划](../implementation/eengine-vsm-quality-execution-2026-10.md)。
已核读下列固定revision实际源码；来源、license、具体保留/排除阶段如下。

| 固定source | 目标owner / producer → consumer | 必须保留 / 适配 / 未覆盖 |
|---|---|---|
| Timberdoodle Apache-2.0 `1987cf3b8ddda42585d2470bb5806efbc96c6cae`；`src/shader_lib/vsm_util.glsl::clip_info_from_uvs`、`src/shader_shared/vsm_shared.inl`；`src/rendering/virtual_shadow_maps/{mark_required_pages.hlsl,find_free_pages.glsl,allocate_pages.hlsl,free_wrapped_pages.hlsl,invalidate_pages.hlsl,gen_dirty_bit_hiz.hlsl,cull_and_draw_directional_pages.hlsl,cull_and_draw_pages_shared.hlsl}` | VSM projection/receiver/residency/dirty → Geometry selected-domain/setup → native atlas → commit/Native sun | Planned port active distance分支、64texel/64page virtual clip、roll、free/unvisited、meshlet/triangle dirty/backface语义。API适配compute/indirect与32位分阶段写者，不复制wave32/DispatchMesh/地址/64位原子。donor point/spot常驻与四rawtap不纳入本轮profile。实际最低distance level1必须保留并正确换算有效精度。 |
| Sundial MIT `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d`；`src/core/raster.ts::rasterWGSL/casterVertex`、`kernels.ts::cullClusters/finalizeDraws`、`PagedShadowCore.ts`实际beginRenderPass/drawIndirect编码段 | VSM triangle/page bins → clip-distance vertex stage → depth atlas | Planned adapt四clip planes、批量indirect atlas绘制及selected rect拒绝；本地gutter扩展、native coverage和无feature polygon clip。不是复制整套Sundial：不纳入稀疏需求、fragment discard fallback、cluster/page重复transform、邻页clamp、固定alpha、双池/预算政策。 |
| Colossus MIT `7e8855f3bd0d2e1c45b7f8012c8719876f422b40`；`web/vsm.wgsl::vsm_raster/setup/walk/rendering`、`vsm_common.wgsl::vsm_sortable/vsm_atlas_index`、`web/renderer.js`调用链 | Reference共享唯一顶点/dirty page span → 本地shared source setup | Reference only，不移植软件depth raster/原子atlas。>1023跨度triangle拒绝、队列min截断、固定太阳、无任意MASK使其不能完整替代本轮后端；不取它的PCSS为过滤donor。 |
| Bevy MIT OR Apache-2.0 `fd98063564218bd210308675602a3e9643014c31`；`crates/bevy_pbr/src/render/shadow_sampling.wesl::{sample_shadow_map_castano_thirteen,search_for_blockers_in_shadow_map,search_for_blockers_in_shadow_map_hardware,sample_shadow_map_pcss,sample_shadow_map_jimenez_fourteen,calculate_uv_offset_scale_jimenez_fourteen,random_rotation_matrix}`，配套`utils.wesl` spiral常量与`shadows.wesl::{world_to_directional_light_local,sample_directional_cascade}`调用链 | VSM stable/soft sampler → Native sun → 现有HDR Temporal | Adopted / Adapted (2026-10-23 步骤3) 全部核/权重/八blocker/无blocker/blur公式/八spiral/空间-时变旋转；深度域显式映射，实际texel plane和零空深度为本地能力保留。raw四比较重建HW tap；page footprint、跨页和最终Temporal为本地集成。退休disk4/gather2x2与STBN噪声段。cubemap/point/spot不在本轮范围。 |

可点击固定source：[Timberdoodle](https://github.com/Ipotrick/Timberdoodle/tree/1987cf3b8ddda42585d2470bb5806efbc96c6cae)、
[Sundial](https://github.com/increasinglyHuman/poqpoq-sundial/tree/c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d)、
[Colossus](https://github.com/apollo-2006/colossus/tree/7e8855f3bd0d2e1c45b7f8012c8719876f422b40)、
[Bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31)。

Local / Original integration明确保留：Q1完整raw/admitted需求、2:1/log2/page-key容量政策；directional emergency coarse；
namespace/epoch/reverse-owner/完整页commit/abort；compiled任意MASK；显式polygon clipping与transient共享几何流；
mutation descriptor与现有Temporal接线。它们不归因于donor，也不是所有平台必须如此。

Native平台事实：[wgpu experimental mesh shading](https://wgpu.rs/doc/wgpu/documentation/extensions/mesh_shading/index.html)
及[Bevy 0.20 mesh shaders](https://bevy.org/news/bevy-0-20/#mesh-shaders)于2026-10-23核对。
wgpu native有mesh/task扩展，浏览器没有此API；当前engine使用navigator.gpu，不因Bevy/wgpu原生支持而具备该能力。
此项是平台研究，不复制wgpu/Bevy native backend，不把尚未实施的native backend计为本轮移植。
Kooch当前All Rights Reserved不可直接移植；Quasar/NullGraph/Render-Tech-Lab本轮未建立完整可用VSM donor。

未来提升planned为production adapt前，保留来源对照、少量独立语义与真实新consumer证据；
全部安排在三步出口与最终集中检查，不为每个小patch新建oracle、benchmark/evidence平台。

### 步骤1实际映射与证据边界

- **Port / active selector**：同pin `vsm_util.glsl::clip_info_from_uvs` 的distance/`62/64`页对齐guard、
  乘法bias、ceil/log2、最低level1与上限clamp → `vsm_page_table.ts::vsm_select_clip` →
  `vsm_receiver_demand`、`vsm_sampling`、`scgi_lighting_gather`。donor `vsm.inl::calculate_clip_projection`
  使用±half scale，本地`clip.z`是full extent，因此公式显式乘0.5，未漏这一倍。
- **Adapt / physical queue semantics**：`find_free_pages.glsl::count_pages_and_reserve_buffer_slots`、
  `allocate_pages.hlsl::main` 的free-first/unvisited-next与reverse ownership →
  `vsm_allocate_pages::{touch,slot_class,collect_slots,allocate}`。64-lane prefix代替subgroup32 ballots，
  32位record在独立dispatch间交接，旧entry撤销与新page/meta有唯一writer；不拆64位并发原子。
  本地cold排序、raw/admitted前置、coarse独立分区及dirty budget完整保留，不称同一allocator profile。
- **Local integration**：`GpuVsmProjectionAbi`统一16层容量与全部消费者；64texel/64page、mip0/5、
  cameraPosition/distance transition、future bounded footprint、默认10层最远边缘保护、资源预算、SCGI remap完整链。
  donor按其NDC ceil snap，本地保留world-grid floor snap；guard保留一页偏差。
  donor含height/near-far clip camera，本地继续共享稳定caster depth range/reverse-Z，这是已有深度架构适配，非整相机逐行移植。
- **License**：新增`engine/src/render/assets/vsm/{NOTICE.txt,Timberdoodle-LICENSE.txt}`，构建带入发行资源。
- **Not yet**：dirty hierarchy、source setup、triangle拒绝/页裁剪、Bevy stable/PCSS与精确增量失效仍是步骤2/3目标。
  本步不提升整个VSM/R07为adopted，不把selector/queue检查扩大为光栅或过滤移植证据。
- 当前WGSL/独立CPU/生产GPU证据见执行计划的单一出口记录；源码pin与half/full extent已再次直接核读。
  世界texel质量差异如实记录，不以“源移植”字样暗示比旧XY所有距离都细。


### 步骤2实际映射与证据边界（2026-10-23）

- **Reference / Adapt，Timberdoodle**（同上Apache-2.0 pin）：
  `gen_dirty_bit_hiz.hlsl`的dirty层次与shadow-texel LOD思想→`shadow_tile_domain`、`hierarchyShadowLodWgsl`及ordinary/Product shadow traversal/handoff；
  `cull_and_draw_directional_pages.hlsl::{directional_vsm_task_shader,directional_vsm_mesh_cull_draw}`和
  `cull_and_draw_pages_shared.hlsl`的bounds/triangle dirty与opaque非双面提前backface拒绝→`vsmSourcePrepareWgsl`/`vsmTriangleStreamWgsl`。
  这里不是逐行mesh shader移植：packed selected-only fine/coarse树、保守SAT、CSR page位集、native bins/chunks是Local平台适配；
  深度near/far由硬件primitive clip保留，micro-poly拒绝未启用，巨triangle不丢弃。
  native MASK单/双面保留本地既有材质合同，不冒称donor alpha强制不cull的完整material profile。
- **Adapt / Sundial四planes内核**（同上MIT pin）：`src/core/raster.ts::rasterWGSL/casterVertex`→
  `vsmPreparedRasterShader` feature顶点入口→`VsmGeometryRaster`实际indirect draw→depth atlas。
  保留四页边界clip planes、vertex pulling及opaque无FS；Local适配gutter、reverse-Z、共享准备、native compiled MASK及完整页commit。
  无feature使用Local四边polygon clipping、barycentric lineage与原triangle plane恢复coverage CXY，未复制源fragment-discard fallback。
- **Reference only / Colossus**（同上MIT pin）：`web/vsm.wgsl::vsm_raster`唯一顶点workgroup准备/dirty跳过思想；
  本地实际解码来自EEngine ordinary/Product production decoder，未复制软件raster、>1023 texel reject或固定太阳/无MASK限制。
- **Local / Integration**：`GpuVsmGeometryAbi` CSR与容量规划、`VsmGeometryRaster`有限bin及source chunks，
  `VsmAtlasRasterPass` clear/commit、descriptor mutation/epoch增量维护、source/influence changed-run uploads、精确lowered-alpha view invalidation、fenced共享scratch。
  不是donor allocator/admission政策，也不是上游整个框架port；不能凭源项目名称宣称性能采用或完整算法资格。
- **License**：`assets/vsm/NOTICE.txt`补全实际映射，随包带入Timberdoodle Apache-2.0及Sundial MIT完整license。
- **证据**：当前execution步骤2记录的同一个GPU fixture，真实ordinary/Product source→新raster→depth、独立CPU coverage、两feature和生命周期通过；
  过滤、VT/full Renderer/Temporal最终集成与同条件性能资格留步骤3。以上仅提升列出的内核适配，不提升整个VSM/R07为adopted或Performance Improved。

### 2026-11-03 chunk 调度参考与本地集成

2026-11-03 chunk 调度补充（**Reference / Local integration，不新增 VSM donor adoption**）：
核读 [WebGPU Samples BSD-3-Clause `e040ec1a20dbbe01afed30c812e825b2639cfe5b`](https://github.com/webgpu/webgpu-samples/blob/e040ec1a20dbbe01afed30c812e825b2639cfe5b/sample/renderBundles/main.ts)
`renderScene/updateRenderBundle/frame`，参考命令一次录制、动态buffer内容及资源身份变化重建的完整机制，映射到 `VsmGeometryRaster` native bin bundle→每chunk executeBundles→原 depth atlas。
未复制样例代码，不引入样例场景、instancing替代或新GPU缓存；[GPUWeb spec pin `4e829b310ba7381034b93b974eb1a6aabfb464f7`](https://github.com/gpuweb/gpuweb/blob/4e829b310ba7381034b93b974eb1a6aabfb464f7/spec/index.bs)
核对 pass layout/usage scope/绑定清空语义。`GpuVsmGeometryAbi` bin区间、`vsmTriangleStreamWgsl::build_bins`沿用本地完整稳定scan、args分离和completion合并均属Local。
保留全部triangle/page、MASK/梯度、clip/gutter、失败与提交合同；真实两裁剪profile GPU数值/生命周期和完整Bistro局部成本见[执行记录](../implementation/eengine-vsm-quality-execution-2026-10.md#2026-11-03bistro-chunk-调度局部优化)。
本轮不提升Timberdoodle/Sundial/Colossus的既有来源范围，不将局部GPU改善冒称全Renderer或整体CPU提速。

### 步骤3实际映射与证据边界（2026-10-23）

- **Adopt / Bevy 过滤与软阴影链**（同上MIT/Apache-2.0 pin）：
  `sample_shadow_map_castano_thirteen` 完整 9-tap 5x5 separable Gaussian 权重与相位归一化→`vsm_sample_castano_thirteen`；
  每个 bilinear tap 通过 `vsm_bilinear_tap` 用 raw 四深度独立比较与 receiver-plane 梯度校正重建，保留 reverse-Z 零空语义。
  `search_for_blockers_in_shadow_map` 8 D3D MSAA 采样点分布与 blocker 检索→`vsm_search_for_blockers`，保留无 blocker 分支直接完全透光。
  `sample_shadow_map_pcss` 与 `sample_shadow_map_jimenez_fourteen` 8 点 Jimenez 螺旋分布、`interleaved_gradient_noise` 与 `random_rotation_matrix` 解析旋转→`vsm_sample_jimenez_fourteen` 与 `vsm_sample_pcss`。
  Temporal 开启时传入真实 frameIndex 驱动每帧时变旋转并由已有 HDR Temporal 重建；关闭时固定传入 1u 保持静态空间低差异序列。
- **Local / Integration**：
  退休旧 `disk4`、`gather2x2` 及 1MB STBN 纹理资产，彻底消除噪声段内存占用与运行时纹理采样；
  跨虚拟页越界采样通过 `vsm_sample_depth_offset` 回退解析，超出受控 footprint 上限时平滑降级至 stable-pcf；
  `RendererCore.vsmTimingDiagnostics()` 接入硬件 `timestamp-query` 分项计时（Geometry/Setup/Raster/Filter），无 feature 时返回 null，拒绝 CPU wall time 冒充。
- **证据**：
  `vsm-quality-contract` 真实 GPU fixture 在 Turing/Chrome155 顺利通过（包含 directConsumerShaderCompile、生产 FrameGraph、全描述符发布、管线编译）；
  `vsm-settings.test.mjs`、`vsm-e9.test.mjs`、`vsm-v4-r1.test.mjs` 等 20 项 CPU 测试通过。

### 2026-10-26 DevTools 源码复审核注

以上步骤3的历史实现/验证记录保留。当前 `vsmTimingDiagnostics()` 虽读取 GPU timestamp，
但以 label 包含关系将整个 Native Surface 归为 filter，其 Geometry/Setup 分类也不是完整 scope 合同。
硬件计时来源不证明该分项归因准确；不得把这段记录当作独立 VSM filter GPU 时间已受验证的依据。
新 DevTools 将在原子切换时退休该 API，以真实 native scope 与工作指标替代，未声称已完成代码修复。

## R08 — DevTools / Profiling：本地机制复用与工具参考

2026-10-28 Q4：**Local observation integration / direct reuse**，固定本地基线`5add8768`，沿现有仓库许可。`RendererCore::renderFrame`原两处SCGI yield→既有`CommandDiagnostics/DevToolsRuntime::beginCpuScope/endCpuScope`→唯一FrameStore→query/UI/Capture/Compare/Trace；View prepare按同步段拆分、yield悬挂单独声明async wall，不移植新算法、不改变GI profile或GPU提交。Dungeon直接复用`onFrameFinished`真实提交事件→原FramePacing/有界interval采样，CPU调用样本明确排除异步恢复，不根据FPS推算GPU或CPU busy。没有第三方新代码、依赖或adoption提升；覆盖/成本与集中结果只见DevTools执行Q4。

2026-10-28 资格补全Q3：**Local integration / direct reuse**，固定本地基线`2abd58f8`，沿本仓库现有许可，无第三方代码、算法port或新依赖。既有完整Dungeon/Bistro/hello-hdr、`launchChrome`、`createDevToolsHost`→`sustained.mjs`的真实场景/相机/效果组合/Capture/有界retention/原资源账本与截图；HDR沿原`Renderer::recoverAfterDeviceLoss`重建单Product及新port，不移植/简化恢复算法。Bistro相机glue改用原`FirstPersonControls::stop/lookAt`，不再reset回旧位置；Dungeon完成观测沿原`onFrameFinished`→原queue fence，不用同步render前后frame_count差漏掉SCGI异步submit，startup clock收齐后移除listener。正式Shader/GPU生产算法、ring/Store/FrameKey/submit ownership均保留。截图/metadata、持续时长、设备和恢复覆盖只按执行计划Q3授予，不提升AAA画质、长期热稳态、跨设备或净性能claim；Q2原生保存阻塞仍未验证。

Q3实景释放失败返工仍为**Local lifecycle integration**：原`ScgiQueryScene::releaseAfter`已经具备consumer/feedback fence与NativeMaterial/Texture/Product lease释放语义；只将该真实完成promise经`ScgiQueryScenePublication/ScgiRenderer.releaseWorld`接回`Renderer.releasePackedScene`原withdrawal completion。保留失败quarantine、abort/retry和其他world publication，不改query/渲染算法、不加submit、无新外部算法adoption；失败与受影响复跑按执行计划Q3记录。

Q3回归返工：`PcMaterialTextures::materialTextureLeaves`直接复用原`compileCanonicalMaterial().appearance.samples`，使原准备/`TextureResidency::stage`两个consumer取得同一真实活跃图叶子；不再读取仅描述Standard槽位的legacy samples，不新增资源owner或图算法。SCGI fixture按现有`data-rgb`语义和`GpuVsmProjectionAbi`完整常量范围/控制偏移接回原oracle，不降低断言、不改Shader或算法profile。属于本地接线/旧测试合同修复，不声明外部来源adoption。

Q3 HDR恢复时序返工：原`FinalPixelLightingPublication`在device loss释放allocation后，晚到fence callback可能复活state并重复释放账本；原owner内对destroyed终态停止成功/失败callback，不改ResourceAccounting严格性、不加新生命周期框架。沿现有device.lost/fence，不新增GPU工作；独立CPU时序及真实HDR恢复复跑范围见执行计划。

2026-10-28 资格补全Q2：**Local integration / direct reuse**，固定本地基线`32b91e51`，沿本仓库现有许可，无第三方代码/依赖或算法port。原`DevToolsRuntime::exportJsonChunks`预算预检/FrameStore快照→`devtools-ui/ExportDownload::streamExport`→浏览器原生`FileSystemWritableFileStream`顺序write/close/abort；`DevToolsPanel`只记录单次attempt与累计query+DOM wall，不增history/GPU工作。既有`launchChrome`、完整Dungeon公共host→`export-cost.mjs`，实际OPFS/Blob同artifact核对；原`validateCaptureDocument/compareCaptures/exportCaptureTraces`直接页内调用与UI文件导入分列。保留完整校验、drop、错误及资源释放，不引入trusted旁路/第二采集链。OPFS不等于Windows Save picker，原生人工交互、OS失败与总内存峰值的实际状态只按执行计划Q2记录；CDP采样不升级为净开销或正式性能资格。

2026-10-28 资格补全Q1：**Local integration / direct reuse**，固定本地基线`0c0cff17`，沿本仓库现有许可，无新增第三方代码、依赖或算法adoption。`scene-package.mjs::scenePackageFiles/publishScenePackage`完整hash/receipt/payload闭包→Dungeon组合资产原子恢复；`tools/gpu-oracle/browser.mjs::launchChrome`、既有demo draw的有界CPU/interval采样和公共host→`validation/labs/devtools-integration/cost.mjs`交错窗口→原样本/条件筛查/配对差值。nearest-rank与四模式固定交错表是本地统计glue，不声称移植benchmark框架。保留原容量拒绝、partial/drop、释放与source fingerprint；不改正式GPU算法、timestamp/ring/submit或Runtime ownership，不补造Off GPU时间/物理VRAM/硬件counter。单机数据及跨设备/热稳定/画质未覆盖项只按执行计划Q1–Q4记录，不提升正式性能资格。

2026-10-28 Stage E：**Local integration / format compatibility reference**，本地基线`af424f68`。原`CaptureSession.range`/Runtime handles→严格schema1 JSON→`CaptureCompare`复用`Statistics.summarizeSeries`；新增有界宿主conditions，精确u64 nearest-rank/delta为本地BigInt glue，不宣称移植统计框架。固定Perfetto v50.1 `2c4d2ffa7ff300e0b0feb8b8553e42afc7945870`、Apache-2.0，重新读取下表`json_trace_parser_impl.cc::ParseJsonPacket`的pid/tid、X/dur、M语义→`TraceExport`，只实现格式兼容，不拷贝parser/trace processor或引入依赖。CPU与GPU(epoch,clock)独立文件，保留原始ticks/身份、不移植同步校准。官方同revision Windows trace_processor实际导入复杂Bistro导出，slice完整且无解析/data-loss stats；二进制仅在.local（zip SHA256 `fc8da574993c52a2615c727ca779bce4a0bf0b49bd07743be627c034a0aa3ee3`），不进入产品/构建。UI A/B导入/Compare/Trace继续消费同一artifact，无第二Live Store。实际成本、Dungeon缺输入与未授予的正式资格仅见执行计划E，不升级外部adoption或渲染算法性能声明。

2026-10-27 Stage D：**Local integration**，基线`bb5f4792`。复用FrameStore typed headers/timing columns→frameOverviews、Runtime snapshot/catalog/topology/config/observation/Capture chunk export→DevToolsReadPort→可选devtools-ui DOM/Canvas；已有Renderer typed setters和GPUCommandContext.observeSubmission→Runtime controls目录。保留submit/abort/retry/epoch/freeze/容量语义，不创建第二Store/ring/GPU device/提交。Dear ImGui仅沿下表固定revision的交互参考，没有拷贝算法/框架、无新增第三方依赖或adoption声明。旧Inspector不复活；新UI不管理GPU资源，实际覆盖和未运行资格只见执行计划D。

2026-10-27 B3：Local integration，直接复用本仓库VsmDepthBoundsPass damages[3]、VsmAtlasRasterPass allocation[0/1]/overflowCounters[7] → CommandDiagnostics → 既有GPU counter readback → Store。NativeSurface、LocalLightWorkGenerator、ScgiRenderer、NativeTemporalSeed真实encode事实 → NativeScopes/hostFact → Store/Capture；无外部算法移植，无新增GPU工作。稳定caster显式跳过不读陈旧header。覆盖与验证仅按执行计划B3。

2026-10-27 Stage C（**Local integration / direct reuse**）：固定本地基线`b867b707`，沿本仓库现有许可，不引入新外部代码或adoption。`gpu/ResourceAccounting::created/setRetired/destroyed/snapshot` → 显式分组checkpoint；`GeometryPageStreamingRuntime::consumeAfterCompletion/evidence`、`VirtualTextureResidency::observe/reconcileDemand`、`TextureResidency::evidence`及纹理准备completed callback → `devtools/RendererObservations` → 原`DevToolsRuntime`目录 → cold query/Capture/JSON。`PipelineCompilationQueue::run/pump/stop`与`RendererCore`真实prepare/admission/hidden-image/first-scene-submit/feedback边界 → 同目录job records。保留原16-credit编译、串行image batch、既有生产feedback identity/view校验、submit/fence/retire、缺页/失败/恢复语义；无新ring、readback、shader或submit。旧feedback未暴露exact FrameKey/issued serial时如实保留null和producer index/view，不迁出或简化生产算法。真实Renderer和VT primary/query接线局部验证已通过，cost、未覆盖的多Product/eviction/故障压力与正式性能责任只见执行计划Stage C；独立VSM工作证据仍属B3，UI/Compare/正式资格仍属D/E。

2026-10-27，源码审评与目标设计后，已按授权完成Stage 0–2本地重构与生产切换；未提升外部adoption/性能资格。
唯一设计与阶段责任见[System Spec](../design/EEngine-DevTools-System-Spec.md)和[Execution Plan](../implementation/EEngine-DevTools-Execution-Plan.md)。

| 来源 / 固定 revision / license | 已检查入口 | 计划本地映射、保留与排除 |
|---|---|---|
| GPUWeb `0ba4e22611c995abd3077e422cb82e5ad203974b`，W3C Software and Document License | [spec/index.bs](https://github.com/gpuweb/gpuweb/blob/0ba4e22611c995abd3077e422cb82e5ad203974b/spec/index.bs)：Timestamp Query、query creation/resolve、mapping、GPUQueue.writeBuffer | **Specification reference** → timing/readback/upload 约束；保留feature协商、4096-query上限、256B resolve对齐、u64 ns/任意timestamp处理、TypedArray元素单位；不假定CPU/GPU校准或per-dispatch API |
| Tracy v0.14.1 `30997d5ca6bb632cc10807a1da8a6d3de0aeeb3c`，BSD-3-Clause | [TracyOpenGL.hpp](https://github.com/wolfpld/tracy/blob/30997d5ca6bb632cc10807a1da8a6d3de0aeeb3c/public/tracy/TracyOpenGL.hpp)：GpuCtx::Collect / NextQueryId | **Reference** → 显式异步查询/有界池与结果身份思路；不移植GL查询API、64k容量、同步校准、native线程/socket或整个框架 |
| Perfetto v50.1 `2c4d2ffa7ff300e0b0feb8b8553e42afc7945870`，Apache-2.0 | [json_trace_parser_impl.cc](https://github.com/google/perfetto/blob/2c4d2ffa7ff300e0b0feb8b8553e42afc7945870/src/trace_processor/importers/json/json_trace_parser_impl.cc)：ParseJsonPacket X/C/M；同目录json_trace_tokenizer.cc读取ts/dur | **Format compatibility reference** → 离线TraceExport；numeric pid/tid、numeric counters、microseconds、分离CPU/GPU未校准clock文件；不移植trace processor，不凭tid制造时钟对齐 |
| Dear ImGui v1.92.0 `85b2fe8486190fa9326565a2fb5fccb6caea4396`，MIT | [imgui.h](https://github.com/ocornut/imgui/blob/85b2fe8486190fa9326565a2fb5fccb6caea4396/imgui.h)：BeginTable、TreeNode、CollapsingHeader、PlotLines | **Interaction reference** → DOM+Canvas2D表格/树/折叠/图表；不引入ImGui WASM、GPU backend或拷贝框架 |

**Local / direct refactor**：`debug/GpuReadbackRing` 的 encoded/mapping/idle、slot generation、full drop、unmap/destroy；
`framegraph/GPUFrameTiming/GPUTimer` 的分页query/resolve/map/BigInt duration；`profiling/ResourceAccounting` 的物理生命周期账本；
现有geometry/VSM/Surface/SSSR真实header与Geometry/VT生产feedback。新Runtime/Store消费这些事实，不新增平行机制。
移除frameIndex-only关联、活跃encode扩池、label regex与多份history，保留所有正式fence/abort/retire语义。

**Local / experimental diagnostics**：保留`native_surface.ts`已有costSlice防DCE语义和`vsm_receiver_demand.ts`完整predicate/publication实验统计；
由统一显式实验profile准备/预算，不冒充production分项时间，不迁入dungeon-gpu-audit的原型修改/私有账本。
普通G shader、正式VSM/streaming算法不为诊断降质或省步骤。

没有完整外部算法port，故不把Reference称为Adopt/忠实移植；未来若直接引入代码，须再补具体函数、license notice和实际验证。
Stage 1实际映射：本地基线`29ee355263d0cd92a2b9a7c454d60d359ea9b539`的`GpuReadbackRing`原位补full source receipt/issued serial与retired map清理，`GpuFrameCounters`传递完整identity且保持848B v30布局；`GPUFrameTiming/GPUTimer`原位补固定页prepare/native scope模式，保留resolve/map/BigInt duration与query上限。`devtools/GpuMetricReadback`和`GpuTimingRuntime`只适配这两套原有底层，不复制ring或timer。
新`DevToolsRuntime/FrameStore/Capture`是本地集成，不是Tracy/Perfetto/ImGui算法移植；静态catalog、H+C列存与capture handles遵守唯一writer/store。
实际GPU fixture `tests/oracle/devtools-core-gpu.mjs`验证完整source→u32/u64 header/timestamp→原ring→Store→Capture，包含满槽、无feature与真实device destruction/map reject；账本释放0B。27项定向检查通过，详细命令、hash与原失败保留于执行计划Stage 0–1。
Stage 1 当时未运行 production Renderer 闭包；Stage 2 已以 `RendererInstrumentation/CommandDiagnostics/NativeScopes` 接现有 production encoder/fence，原账本迁至 `gpu/ResourceAccounting`，删除旧 profiler/history/Inspector。真实 Renderer oracle 覆盖普通/empty/abort/retry/submitted error、capture期限/物理退役与device恢复；Dungeon/AO/SCGI及Bistro宿主外部输入smoke边界详见执行计划第8节。原生 scope sum 不冒称 elapsed GPU Frame，既有 Geometry/VT feedback 保持原owner；没有移植新上游算法或改变正式shader工作。Controls/UI/trace及正式实景overhead仍属后续阶段。

2026-10-27 B1 Geometry（**Local integration / direct reuse**）：本地基线 `7a3589a4191a5c5e68d5f0428f8634374defefc1` 的 `HierarchicalWorkGenerator.encode`、`MeshletWorkCandidate.encode`、`virtual_geometry_work::generate/finalize_virtual_geometry_work` 与 `ShadowGeometryWork.encode` → 原 counter ABI / final work header → `CommandDiagnostics.geometryHierarchyProduced/geometryWorkProduced` → 原 `GpuMetricReadback/GpuReadbackRing` → `FrameStore/FrameQueries/Capture`。保留完整 selection/LOD、all-or-nothing queue、StickyFailure、clear/reset、submit/abort/retry、map settlement 与退休语义；只补实际 producer receipt、选中 meshlet 计数和同 buffer 尾部20B shadow header observation。没有新的外部算法 port 或 license/adoption 变化；Nyx/meshoptimizer 的既有固定 revision、许可和 coverage 仍沿本账本，不将本地诊断接线称为新的 Nyx 移植。
真实 `devtools-geometry` oracle 已验证 ordinary/Product main/shadow → query/Capture/JSON、overflow/invalid/reset/abort/sticky、缺 producer/u32 bound/满槽；未覆盖的 shadow hierarchy/triangle/hardware raster counts 和 Product consumed 明确未埋点，成本、原失败及结果只记于执行计划 B1。未宣称整 Renderer 性能、跨设备资格或 B2 Visibility 完成。

2026-10-27 B2 Visibility（**Local integration / direct reuse**）：复用同一基线 `7a3589a4191a5c5e68d5f0428f8634374defefc1` 的 `VisibilityCounterPass::classify_visibility/count_visibility/count_visibility_keys` 与 `GpuVisibilityKeyAbi` sentinel/primitive分类；保留完整8×8树归约、越界lane零贡献、全部barrier和三个atomic，不重写或引入外部算法。`FrameProgramLowering.lowerVisibility` 的最终ordinary/Product native/current-HZB recovery纹理 → 原三个counter offset → 同一868B `GpuMetricReadback/GpuReadbackRing` → Store/query/Capture；补冻结profile/cache、完整写域/容量检查和实际producer receipt，scope225改为instrumentation。真实 `devtools-visibility` GPU fixture与独立CPU分类覆盖三类像素、采样/reset、最终纹理、resize/profile、缺producer和ordinary设备恢复；无queue generation/triangle引用验证、未接线SW raster与完整性能资格。没有新外部port/license/adoption变化；成本、结果与原失败见执行计划B2。


## 2026-10-29 统一 Native AA / Upscaling

用户批准以现存 FidelityFX SDK 1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`（MIT）完整 FSR3 chain 扩展1:1并替代 Native V2；实际 source/local 映射沿用 PrepareInputs/各SPD/Reactivity/Instability/Accumulate/RCAS 对应 passes/fsr3。前景motion、scatter+clear、accept/reject、half/unorm、锁与曝光保留；本地 validity/hard-identity 是集成扩展。Native V2 的 previous-depth pull 不再属于生产，旧数学归档到 tests/oracle/reference/native-v2。当前 source/验证边界以统一重建执行记录为准，不升级为 AMD 官方实现或净性能改善。

XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`（MIT），`ambient_occlusion.va.fs::gtaoMultiBounce` → `shaders/ambient_occlusion_composition.ts` → `native_surface` 的环境 diffuse；`vaMaterialInteraction.hlsl` 的材质/屏幕AO min策略采用。多项式只应用一次，SCGI覆盖分支、镜面和直接光不拼接屏幕AO。XeGTAO README/vaGTAO.cpp/IntelTAA 作为外部TAA合同参考，没有复制 Intel TAA 或新增独立 AO temporal algorithm。源函数核对、24组实际WGSL/独立CPU多项式、实际Renderer AO功能组合及完整Dungeon/客厅消费已验证，采用边界仅限此合成函数与min策略；没有上升为整XeGTAO效果/性能资格。结果与原失败见 [统一重建执行](../implementation/temporal-fsr3-unification.md)。

2026-10-29 AO 镜面消费实施（Filament `d45158c6f175726a33b1236858fa3948c5d8dbb5`, Apache-2.0）：`surface_ambient_occlusion.fs::SpecularAO_Lagarde` 的 clamp(NoV, scalar visibility, linear roughness)（`surface_shading_lit.fs` 将 perceptual roughness 平方） → `shaders/specular_ambient_occlusion.ts::eengine_specular_ao_lagarde` → Native Surface base environment specular 与独立 coat normal/roughness environment lobe；同一 base/coat 因子写入既有 SSSR receiver response 与 baseline，保留 delta-replacement ABI。Lagarde scalar kernel 忠实移植；opaque IBL/SSSR-lobe 消费为参考后的本地集成，保持既有 diffuse multi-bounce + single-scatter specular profile；不引入上游可选 specular multi-bounce/其它 lobes 或框架。无 bent-normal，故不接本地 spherical-cap cone helper；不把 screen GTAO 施加于 direct/emissive/sky/SCGI 覆盖结果。AO committed key 变化使有效 SSSR history reset；帧提交边界未改。Lagarde 168-case 实际 WGSL GPU oracle、Native Surface生产与AO中性/材质分量及SSSR reset/receiver组合仍以执行记录为准；该条不代表 donor 完整 adoption、整场景画质/性能资格。


### 2026-10-29 · XeGTAO directional 第一单元

本条取代 R05 早期 scalar-only / bent 未实现的当前适用范围；旧记录保留原验证时点。固定 `GameTechDev/XeGTAO@a5b1686c7ea37788eeb3576b5be47f7c03db532c` (MIT)，本轮重新获取 `Source/Rendering/Shaders/XeGTAO.hlsli`，SHA256 `30faf4f5013916c14694db20fe9ec7f0c786f2edac7610968f9391987115064e`；notice 仍在 `render/ao/LICENSE-XeGTAO.txt`。

| Original | Local owner/product/consumer | Adopt / Adapt |
| --- | --- | --- |
| `XeGTAO_MainPass` 的 `XE_GTAO_COMPUTE_BENT_NORMALS`、Algorithm 2 t0/t1、`XeGTAO_RotFromToMatrix` | `xegtao_main` / `XeGtaoMainPass` → r32uint raw direction+visibility → joint denoise | 忠实移植两侧同 horizon 的方向积分、projected-length 权重、旋转近共线分支与 normalize；旋转矩阵改写等价向量乘法，FP32/Medium(2×2)、High(3×3)、Ultra(9×3) profile及所有 scalar 核心条件保留 |
| `XeGTAO_EncodeVisibilityBentNormal` / Decode、RGBA8 uint codec | `XeGtaoDirectionalAbi` → Main/Denoise/Surface/debug | 一个 uint 一个像素，RGB bent、A visibility；保留 +.5 后截断；不在 decode 时 normalize，不使用 oct 或 RGBA half 替代 donor 编码 |
| `XeGTAO_Denoise` / Output | `xegtao_denoise` / `XeGtaoDenoisePass` → r32uint ping-pong / final → Native/debug | 保留 3 edges+4 AO gathers、每lane2px、对称/diagonal/leak、beta、逐遍归一化和编码、最终1.5恢复，odd store guard 为边界适配；完整输出量化后 strength 是 Local extension，方向同步向 depth normal 混合 |
| `vaLighting.hlsl::SampleSSAO`、`vaMaterialInteraction.hlsl`、`Filament/light_indirect.va.fs::evaluateIBL` | `native_surface::NativeSurfaceOcclusion` → directional diffuse / base / coat / SSSR | 参考后的本地材质集成：一次读取、min、+Z Xe→-Z camera→world、normalize(normal+bent) diffuse steering；screen-neutral恢复shading方向；SCGI仍保留原求值 |
| Filament `d45158c6f175726a33b1236858fa3948c5d8dbb5` (Apache-2.0) `surface_ambient_occlusion.fs::SpecularAO_Cones` | `specular_ambient_occlusion` → base/coat GTSO → environment 与 receiver response/baseline | 采用同源 cap/cone 数学，perceptual先平方成alpha、再按 donor smoothstep(.01,.09,alpha)；各lobe使用自己的reflection/roughness；中性1严格返回1；保留本地single-scatter DFG，不称整套Filament或XeGTAO示例BRDF移植 |

范围：不移植 donor 的 direct micro-shadow/point shadow host、probe系统、整套能量补偿/specular multi-bounce 或 raytracing；第一单元不改 SCGI 近场语义。生产 scalar pack/profile 已退休，没有双路径 bridge、AO history 或新 submit。source CPU expression + 真实 GPU raw/联合filter字节和正常 Renderer receiver/颜色消费的实际结果归 AO 执行计划，不由本账本替代验证。


2026-11-01 SCGI开源运行时合并：**Local integration**，本地基线`d9223502`与远程U4`49e7b865`；无新第三方算法/依赖/adoption。原R4-R10算法闭包保留，`ScgiReceiverSnapshot`精确physical→compact目录对齐远程统一Scene发布；`ScgiRuntime/ScgiFilter`将单world/numeric producer与各View私有field/Gather consumer接合，observer不推进A0/A2。Unity UCL仍仅行为Reference、three.js仍仅场景，未获得源同条件质量/性能资格。验证与原失败只见[重构执行§16](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#16-远程开源重构合并2026-11-01)。

### 2026-11-01 · Web canonical PNG 的有界无损包装

Reference：W3C [PNG Second Edition, 2003-11-10](https://www.w3.org/TR/2003/REC-PNG-20031110/)，§9.2 Table 9.1的filter2/Up：编码为当前原始byte减上一行原始byte，解码为filtered byte加上一行已解码byte，均mod256，首行预测0。`ImageTextureImport::encodeCanonicalPng`是此简单规范公式的本地表达，不复制第三方encoder源码；DEFLATE继续直接复用平台`CompressionStream`。保留straight RGBA、全部通道/尺寸/mip、原PNG framing与CRC，不借canvas或有损编码改变像素。PNG tool identity更新为`web-canonical-png-up-v2`，源像素identity不变，recipe/payload identity正常失效，不做旧缓存兼容映射。

该冷导入改变不涉及AVIF质量/原生encoder、Basis canonical resampler、Spark BC内核或GPU所有权。已有4MiB/item、2048²/item、encoded/temporary/replay准入保持不变，不承诺任意不可压缩输入都能装入。NPOT/straight-alpha/byte-wrap独立逆变换、2K容量回归及超界拒绝由`canonical-png.test.mjs`保护；完整Dungeon与真实BC/精确coverage的本次结果读资产压缩执行文档，不从无损包装推导BC画质或性能提升。


### 2026-11-01 · Sponza integrated 场景集成

**Asset reuse / Local integration，非新GI移植。** KhronosGroup/glTF-Sample-Assets
`8f492390ddc7a2ae221a1369ef560589cf8c70fb` 的 `Models/Sponza/glTF/` →
`examples/integrated/sponza/source-lock.json`/`prepare.mjs` → 无损embedded GLB →
既有Native geometry与fixed High/VT cooker → schema4/exact产品 →
`examples/lib/cooked-scene.ts`/统一Scene publication → 既有Native/VSM/SCGI/SSSR/FSR3。
所有原103primitive/262267triangle/25material/69image、0.008节点缩放、切线、sampler、
MASK cutoff保留；不新增补光或材质覆盖。模型许可按上游CryEngine Limited License
Agreement及原署名，不继承three.js MIT。原文件/派生产物仅本地，逐文件SHA和
具体URL见lock，工具差异/实际输出见示例assets/SOURCE与scene-info。

three.js `ea074ee9d4118fd31d3ab3ec6bfecf1d39e6ed98` 的
`examples/webgl_lightprobes_sponza.html::init/getSponzaModelURL`仅用于确定模型和
初始相机；不复制LightProbeGrid、烘焙、多跳或three运行时。SCGI保留现有Local/Reference
来源和R12限制，不称LightProbe算法adoption，也不称three示例画质等价。
Bistro共享VSM/XeGTAO/SSSR默认值直接复用；SCGI balanced transport配完整模型有界工作域，
Gather默认关。现有Spark固定revision与local-evaluation许可不变，静态build不暗带评估shader。

集成中修复ReusableGeometryProducts存储后的producer ready lease遗漏，保持成功/失败/取消
闭包；staging上传按size class及完成缓存上界管理，不删GPU工作。Scene withdrawal仅提交
时丢弃未提交patch，abort保持重试。实际运行失败、容量/成本、画面和生命周期结果只读
[示例记录](../../examples/integrated/sponza/README.md#validation)，不由本账本提升性能或
全场物理画质声明。


### 2026-11-01 SCGI R13 执行架构复审提案

用户本轮只授权设计；新kernel/ownership尚未实施。唯一提案为[SCGI设计§18](../design/eengine-scgi-reconstruction-2026-10.md#18-r13-提案scgi执行架构复审与重构2026-11-01)，实施单元及新鲜研究只读[执行§19](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#19-r13-执行架构重构提案2026-11-01)。旧parent-return为Local，不可因早期“RadeonRays Adapt”措辞认定源执行结构/成本已保留。此次读取的源文件及SHA256在`.local/research/scgi-execution-review-2026-11-01/manifest.json`，不是产品依赖；Unity旧pin文件重新SHA核对。

| 源码 / revision / license | 具体输入→阶段→输出 | 本地owner/拟消费、保留与差异 / 状态 |
| --- | --- | --- |
| [RadeonRays](https://github.com/GPUOpen-LibrariesAndSDKs/RadeonRays_SDK/tree/c8890b96b1f976bedd2cd280cc170dff5d655e0a) `c8890b96b1f976bedd2cd280cc170dff5d655e0a` / MIT，既有builder Bullet notice不变 | `src/core/src/dx/kernels/top_level_intersector.hlsl::TraceRays/PushStack/PopStack`、`intersector.hlsl::TraceRays`、`intersector_common.hlsl::IntersectInternalNode`：rays+child-pair BVH→near-first/LDS热栈/storage spill/TLAS sentinel/closest或any→hit；`fallback_intersector.cpp` dispatch与scratch核对 | **Planned Adapt**→新`ScgiQueryExecution`内部栈kernel→Estimator/Gather。保完整far-child continuation和checked spill；arena offsets替代NonUniformResourceIndex，WG64/16热槽、按TLAS+BLAS各64深度总上界分配，不照搬64全局槽。完整MASK/finite/unknown/stable tie和严格0-direction为本地能力/数值约束；不复制safe_invdir小方向epsilon或D3D封装。新实现/CPU-WGSL/新production验证未发生，不提升adoption |
| Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694` / UCL，沿既有链接 | `SurfaceCache.cs::Estimate`一次PatchCapacity dispatch，`Estimation.hlsl::Estimate`只跳未使用slot；`PathTracing`closest/sun/previous patch；`Compute/RayQuerySoftware`shared stack+spill；`TraceRayAndQueryHit`ForceOpaque | **Reference only**→真实all-active工作域与source核对。不可把上游compute路径说成必须硬件RT，也不可移植专用MaterialPool/ForceOpaque删本地MASK。UCL不复制/逐行翻译；当前Local完整候选/identity/NEE/previous-only差异明列设计 |
| [TinyBVH](https://github.com/jbikker/tinybvh/tree/c9be3103cc9693b456b0a0353927c11cac7d710f) `c9be3103cc9693b456b0a0353927c11cac7d710f` / MIT | `kernels/traverse_tlas.cl::traverse_tlas/isoccluded_tlas`：实例直接BLAS descriptor→object traversal；`traverse_bvh4.cl/traverse_cwbvh.cl`节点量化/宽遍历比较 | **Reference**→shard-aware leaf/ref与canonical AS页组织；不复制高位打包身份/CL指针/框架。BVH4/CWBVH不是已移植也不是本轮必选，完整量化/转换/边界闭包成本未知，先利用现有binary child bounds |
| [pbrt-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a) `b4ce9687e6c695f5582997c61b0c66cf064bdb4a` / Apache2.0 | `src/pbrt/wavefront/aggregate.{h,cpp}::IntersectClosest/IntersectShadow`、`workitems.h`、`gpu/optix/aggregate.cpp`：typed whole-domain ray queues→closest/material和shadow不同consumer | **Reference**→有限大slice的GPU实际数量、单次accepted binning、专用visibility输出。不能称PBRT WebGPU port，不移植OptiX/CUDA/medium/full pathtracer；保R12已选NEE/PDF而非恢复Unity pool重连 |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091) `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT | `WickedEngine/shaders/surfel_coverageCS.hlsl`共同base cell投票→shared候选cache→溢出tail完整读取，`ShaderInterop_SurfelGI.h`、`surfel_denoiseCS.hlsl` output-side隔离 | **Reference**→半场共同cell map协作/Native halo候选；本地96B support/cell occupancy是Local read-view，不是surfel port。原16bin/候选顺序/11lane/plane/SH不变；不带更新稀疏化、ray预算削减、HDR clamp、额外屏幕history/a-trous。收益需含producer/barrier的frozen验证；未采用 |
| [GPUWeb](https://github.com/gpuweb/gpuweb/blob/4e829b310ba7381034b93b974eb1a6aabfb464f7/spec/index.bs) `4e829b310ba7381034b93b974eb1a6aabfb464f7` / W3C Software and Document License | `GPUFeatureName`、`GPUComputePassEncoder.dispatchWorkgroupsIndirect`、supported limits/usage scope | **Specification reference**：所核规范不暴露hardware ray tracing或GPU可变command list；不同consumer的绑定/SSBO/INDIRECT互斥与barrier约束真实清点，不凭HLSL表达假设浏览器支持。不是API实现依赖 |

canonical AS pages（删除逐shard源buffer与arena重复常驻）、直接16B instance×shard leaf reference、descriptor sidecar、frame-only hot support/occupancy、immutable参数slab/role组与完整coarse timing均是 **Local integration / Planned**。源使用的显式栈及child-pair检验应优先忠实Adapt，不因本地更熟悉parent遍历而另写近似；任何算法/质量变化必须另获确认。实测只证明原链batch执行与同工作计数，未证明新stack、新AS页或新read-view盈利。


#### R13-Q 实际切换（2026-11-02）

Q已实现，完整验证/失败/成本只维护[执行§19.6](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#196-r13-q-实施收口2026-11-02)。RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a` / MIT的`top_level_intersector.hlsl::TraceRays/PushStack/PopStack`和`intersector_common.hlsl::IntersectInternalNode`→`shaders/scgi_query_scene.ts` child-pair near-first/sentinel、`scgi_query_stack.ts` checked hot block/spill→`ScgiQueryExecution`→Estimator/Gather。该内核现为**Adapt implemented / targeted real-GPU validated**，不是整个RadeonRays框架或正式性能资格；保留MIT notice。WG64、两树64-depth的136slot、严格零方向/finite/稳定tie/精确MASK是明确适配，未暗删donor必要continuation。生产同一stack函数的深度1..136/overflow/partial refill穷举与独立求交、全部consumer实链已运行。

canonical AS页/OffsetAllocator范围、16B instance×shard ref（同TLAS buffer尾表，不覆写bounds）、descriptor/page scratch、64B transport、phase shadow/immutable slab是**Local integration implemented**；TinyBVH/pbrt仍仅Reference，Unity仍UCL Reference only。support读布局/occupancy/合作重建尚未采用，不能由Q的数字提升S来源状态。


#### R13-S 实际采用与否决（2026-11-02）

来源仍为WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT `WickedEngine/shaders/surfel_coverageCS.hlsl`的group base-cell vote、完整shared fill＋global tail，**Reference / evaluated, not adopted**。本地隔离WGSL合作27-cell×16ref缓存保全部候选但producer/同步税实测亏，未移植其kernel或skip/history/temporal/blur/quality profile，不提升adoption。96B derived read-view为Local candidate，实测无净益而拒绝，生产不存在该range/owner。

生产Local为`scgi_support.ts::scgiSupportOccupancyWgsl/SCGI_SUPPORT_CANDIDATE_WGSL`→`ScgiSupport`→Cache rank0/Filter post-rank1完整mask→world-seed、Estimator continuation、A1/field/debug；Gather仍同field、Native仍原radius5窗口。原固定Unity/Local支持数学、11lane、顺序、previous-only/seed/temporal完整保留。直接GPU producer/consumer、独立mask/fold/f64/Native、冻结逐bit＋含producer成本见[执行§19.7](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#197-r13-s-支持搜索与重建执行2026-11-02)。本地完整mask不是Wicked surfel算法port；仅将有证据盈利的Local物理表达投入生产。

#### R13-I 本地集成边界（2026-11-02）

本单元不增加第三方算法port或adoption：RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a`/MIT的Q near-first栈、WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091`/MIT的S Reference-only边界及Unity UCL Reference-only均不变。`ScgiRenderer.prepareSteps`同步/异步单闭包、`ScgiGather.parameters/dispatch`完整368B不可变slab＋dynamic offset、GPU allocator extent epoch和View尺寸退休/末尾canvas呈现为 **Local integration**，直接复用已有FrameCoordinator/GPUCommandContext/fence/owner与ResourceAccounting；不是源算法简化。CPU没有据GPU计数控制当前工作，不变batch、方向、tap、采样和更新周期。

GPUWeb `4e829b310ba7381034b93b974eb1a6aabfb464f7` / W3C Software and Document License，`spec/index.bs`的`GPUQueue.writeBuffer`、queue timeline、dynamic uniform offsets、texture destroy与canvas current texture自动过期为 **Specification Reference**：Gather独占lease提交前上传、动态offset对齐且`offset+368<=buffer.size`；multi-View跨RAF必须延后取得canvas current texture；extent切换只清completed cache，不销毁未完成reader。两query完整command计时为隔离诊断，包含全部SCGI/Gather与copy/clear；不将逐pass子集叫总成本。实际验证/失败/性能范围只读执行§19.8。


<a id="offline-cook-research-2026-11-01"></a>
<a id="offline-asset-compiler-research-2026-11-01"></a>

### 2026-11-01 · 统一 Offline Asset Compiler 研究

本节合并原局部Cook来源，记录截至2026-11-01的 **Reference / Candidate / Proposed reuse / Proposed port**；已有依赖的既有采用状态不变，没有新production adoption。目标、Cost Cards、Exact合同见[统一设计](../design/eengine-offline-asset-compiler-2026-11.md)，实施及原始诊断限制见[执行计划](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#evidence)。固定revision是本次核读快照，不声称各上游在未来保持最新；下列未进入生产的解码成本、质量与本地收益均待验证。

**Geometry / Query / Instance**

| 固定来源、许可与具体入口 | 拟议本地映射 / 保留与适配 / 当前状态 |
| --- | --- |
| cgltf 1.15，现有Nyx snapshot `MiniEngine/ThirdParty/cgltf/cgltf.h` SHA256 `123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7`，MIT；另核读[upstream `85cd62382dfea638278962690cf515023f33ed00`](https://github.com/jkuhlmann/cgltf/blob/85cd62382dfea638278962690cf515023f33ed00/cgltf.h)的instancing结构、validate、accessor read/unpack和node transform | Proposed direct reuse：`GltfImporter.cpp`与两条offline工具的统一原型/placement catalog；保留同count、缺省TRS、normalized rotation、sparse/stride/offset和全部多primitive绑定。现有LoadView/meshopt decoder读取实例view，不照搬上游样例的未压缩view限制。既有parser pin不升级；尚未接通离线EXT消费。 |
| [Khronos EXT_mesh_gpu_instancing](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/extensions/2.0/Vendor/EXT_mesh_gpu_instancing/README.md)，`59ecbdba704206bb656965ab4e202881806066f1`；[许可分类](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/LICENSE.adoc)将vendor扩展标为LicenseRef-TBD，不称其为MIT源码 | 规范Reference，无规范文字/源码移植；nodeWorld×instanceTRS、同count和自定义属性范围为语义依据。不将EXT不存在的标准逐实例材质/动画机制当已支持。实际parser复用cgltf MIT实现。 |
| [meshoptimizer v1.3](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，2026-09-25，MIT；`vertexcodec.cpp::meshopt_encodeVertexBuffer/meshopt_decodeVertexBuffer`，`indexcodec.cpp::*IndexSequence`，`meshletcodec.cpp::*Meshlet` | 沿用既有vendored pin；本轮新用途仅为Proposed reuse到transport encode/Worker decode。原始F32/已编码属性位模式、角点顺序与source maps完整保留。meshlet/index-buffer codec的循环角点旋转不能暗中接受；需恢复sideband或用保序方案，完整u32/sentinel另验。没有升级simplify/remesh profile。 |
| [NVIDIA vk_lod_clusters `20352f04a5bce46938ca63871c1389b0fac921fa`](https://github.com/nvpro-samples/vk_lod_clusters/tree/20352f04a5bce46938ca63871c1389b0fac921fa)，2026-10-06，Apache-2.0；`src/scene_cluster_compression.cpp::ArithmeticCompressor/ArithmeticDeCompressor<uint32_t,DIM>`、`Scene::compressGroup/decompressGroup/compressGroupTriangles/decompressGroupTriangles`；`scene.hpp`配置与`docs/scenes.md` | Proposed port候选只包含dropBits=0的完整位模式编码/解码、raw盈利条件和必要边界，映射到现有pack transport/Worker preparation，重建原SoA4页；wrapper增加不可信extent校验。拒绝默认7尾数位丢弃、normal/tangent再量化、Vulkan/CLAS/meshshader/稀疏buffer框架。上游Zorah缓存数字不是本地无损体积资格。未复制到production、未运行本地该kernel，不声明采用或速度。 |
| [Zstd 1.5.7](https://github.com/facebook/zstd/tree/f8745da6ff1ad1e7bab384bd1f9d742439278e99)，既有pin `f8745da6ff1ad1e7bab384bd1f9d742439278e99`，选BSD-3-Clause；`GeometryZstd.h::EncodeGeometryZstd`及既有完整WASM decoder | 既有direct reuse保持；Proposed extension为Query/Exact独立有界frame，保留window/checksum/content-size/no-dictionary及raw不膨胀规则，显式认证expected decoded length。111个256KiB Query实验块原字节往返，不等于新reader/浏览器通过；不把该实验块长强制成全部产品常量。 |
| [AMD DGF SDK v1.2 `d97e46493b92d7b2e4445f740fc9dcc7ff53aff3`](https://github.com/GPUOpen-LibrariesAndSDKs/DGF-SDK/tree/d97e46493b92d7b2e4445f740fc9dcc7ff53aff3)，2026-05-06源码/05-07发布，核心文件MIT；`DGFBaker/source/{Quantization,DGFS}.cpp`、`include/DGFS.h`与README | Reference / 本轮不采用：DGFS精确恢复DGF块不代表原始F32/角点/属性无损；量化、重排和sideband及DX12/Vulkan/HLSL假设阻止直接替换本轮profile。 |

补充meshoptimizer核读快照[`f0a684f11ead064e176775c9b796f82a55910e92`](https://github.com/zeux/meshoptimizer/tree/f0a684f11ead064e176775c9b796f82a55910e92)（2026-10-14，MIT）：`src/simplifier.cpp`、`gltf/mesh.cpp::filterStreams/dedupMeshes`及`gltf/gltfpack.cpp`的实例、合并/裁剪边界。Reference用于material-aware活性/共享分析，不把默认量化、拓扑重排、merge/prune全部套进Exact，也不自动升级现存v1.3算法依赖。

| 补充来源、许可与入口 | 合同 / 访问与平台 / 拟议本地边界 |
| --- | --- |
| 本机Blender 5.2 exporter，`D:/blender/5.2/scripts/addons_core/io_scene_gltf2/blender/exp/exporter.py`，SHA256 `b6a4a3fd4bdf68713f7014b0ebe1cc4e3d106d26b3102fc5ee1406566864ee75`，文件SPDX Apache-2.0；[官方GPU Instances说明](https://docs.blender.org/manual/en/latest/addons/import_export/scene_gltf2.html#gpu-instances) | Source/behavior Reference；内置GPU Instances与GN选项、TRS及可选normalized SHORT rotation已核读，父子/共享mesh/材质限制由导出器决定。Exporter不是EEngine依赖，不把本机版本等同所有Blender版本；Offline catalog必须读取实际导出数据。 |
| VMV论文[Meshlet Compression for Cluster-Based Rendering，v2](https://arxiv.org/abs/2404.06359v2)；开源[compressed-meshlet-paper](https://github.com/Bloodwyn/compressed-meshlet-paper/tree/ee07fed60f91479bb4bd1d70cc550dba2e9e98bf) `ee07fed60f91479bb4bd1d70cc550dba2e9e98bf`，MIT；`src/OptimalStrips.cpp`、`src/hlsl/{GTS,GTS-Reuse,Quantization}.hlsl` | Reference，不直接采用。GTS条带/MILP预处理、拓扑旋转/重排和量化须计完整remap/corner恢复；按meshlet访问不等于原F32/primitive身份无损。SCIP/Gurobi求解器及HLSL mesh shader不是WebGPU可直接消费的闭包；不凭论文吞吐预测本地成本。 |
| [OctMesh v1](https://arxiv.org/abs/2610.04281v1)，2026-10-03；本轮未核得满足合同的固定开源decoder及代码许可 | 论文Reference / Reject当前生产依赖；学习式octree与无向面集合不能证明保持oriented corners、原F32及source identity，随机页独立与Web/WASM解码未资格化。无成熟可复用闭包，不用论文bits/face外推Zorah。 |

**Image / Texture / Material**

| 固定来源、许可与具体入口 | 合同 / 访问与平台 / 拟议本地映射与状态 |
| --- | --- |
| [Basis Universal](https://github.com/BinomialLLC/basis_universal/tree/073eb6a0a34a23d77e75e54f41dcd9653a52da83)，`073eb6a0a34a23d77e75e54f41dcd9653a52da83`（2026-10-30核读，v2.50发布2026-08-03），Apache-2.0及第三方；`encoder/basisu_xbc7_encode.{h,cpp}`、`transcoder/basisu_xbc7_decoder.inl`、`basisu_transcoder.{h,cpp}` | P2 Candidate → Image Compiler / 有界Worker codec。ETC1S偏码率、UASTC+Zstd需转码，均非源RGBA无损；XUBC7默认lossless是相对自己初始BC7 blocks，`pack_image`接原图并验证coded_log_blocks，不能称任意已有BC7透明导入。XUASTC自然ASTC，转BC另计质量/成本。stripe不是任意tile可独立Range；WASM/heap/module与实际BC5/4目标另验证，不照搬整个运行时。 |
| [KTX-Software](https://github.com/KhronosGroup/KTX-Software/tree/9f841b1670cb6f0088cd0e51db1301cbe603eefb)，`9f841b1670cb6f0088cd0e51db1301cbe603eefb`，主代码Apache-2.0及第三方；`lib/src/{texture2.c,basis_transcode.cpp}` | 容器/导入Reference与P2 Candidate。KTX2 level/supercompression不自动提供EEngine tile独立访问；`TranscodeBasis`接受模型集合不能推导已支持全部新X codec。既有本地导入pin `4d6fc70eaf62ad0558e63e8d97eb9766118327a6`只证明冷KTX→RGBA，不证明direct GPU blocks。若采用仅接新Image产品，不恢复旧schema。 |
| [bc7enc_rdo](https://github.com/richgel999/bc7enc_rdo/tree/b9438627eef73a1157e84201b6fa6eb2ffd6d9f0)，`b9438627eef73a1157e84201b6fa6eb2ffd6d9f0`，相关kernels MIT/Public Domain可选；`bc7enc*`、`rgbcx.{h,cpp}::encode_bc4_hq/encode_bc5_hq`、`ert.*` | P2 Candidate → Offline BC7/5/4编码后Zstd直传，cold只解frame/upload。初始BC编码为有损，须重获High/normal/data资格；RDO不是无损transport，不能自动启用。按独立tile编码适合Range，需正确mip/gutter与decoded length；不把本地encoder性能当GPU性能。 |
| [ARM astc-encoder](https://github.com/ARM-software/astc-encoder/tree/d0f91386350222fcbf6da533c0f7a3f9b5c6b783)，`d0f91386350222fcbf6da533c0f7a3f9b5c6b783`，Apache-2.0；`Source/astcenc_entry.cpp`及public API | 其它target Candidate，不是当前BC主线依赖；块压缩有损，按tile直接上传需要WebGPU实际ASTC能力与完整材质质量资格。保留上游完整selected profile，不自写近似encoder或假定所有mobile浏览器支持。 |
| [glTF-Transform](https://github.com/donmccurdy/glTF-Transform/tree/8e2a94a2616d293c4b503d0fb6a4b42e6ec7c62f)，`8e2a94a2616d293c4b503d0fb6a4b42e6ec7c62f`，MIT；`packages/functions/src/{list-texture-channels,dedup,prune,palette}.ts` | Reference / Proposed局部复用 → Usage IR、通道消费、常量/内容去重。保留extension/slot语义和实际字节比较；不把imageIndex或sampler当像素内容。大场hash索引替代无界两两比较，不盲搬palette额外UV/sample，不自动prune合法Application消费者。 |
| [Godot texture importer](https://github.com/godotengine/godot/blob/95c0fa5fe8a019adc29d074c16b64469b04571f7/editor/import/resource_importer_texture.cpp)，`95c0fa5fe8a019adc29d074c16b64469b04571f7`，MIT | Reference → semantic normal RG/mips/target选择。不能将EEngine moment-xyz或负Z自动缩RG，不搬Godot Runtime/资源宿主；high contract与sampler/address边界由当前消费者决定。 |
| [libavif v1.3.0](https://github.com/AOMediaCodec/libavif/tree/1aadfad932c98c069a1204261b1856f81f3bc199) `1aadfad932c98c069a1204261b1856f81f3bc199`，BSD-2-Clause及第三方；libaom v3.12.0 `3b624af45b86646a20b11a9ff803aeae588cdee6`，BSD-2-Clause/PATENTS及第三方；本地`sources.json`、`native/encoder`与search/evaluator | Existing reuse → 当前AVIF baseline；10-bit/444/High profile与颜色/标量/normal、候选搜索是当前实现，不代表最优。独立图片访问；browser AV1→RGBA→GPU BC/mip/VT成本完整计费。改变bit depth/subsampling/encoder必须重获High资格，不以RGB指标替代data/coverage。完整许可列表沿既有sources，不新增adoption。 |
| [Spark.js](https://github.com/Ludicon/spark.js/tree/b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf) `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf`；JS MIT，**shader EULA**；`src/spark.js`及所选BC7 RGB/RGBA、BC5/BC4、mip内核 | Existing integration范围/许可仍见本账本2026-10-20段；未记录production授权。保留当前完整内核、参数/normal/mip/错误语义及既有GPU owner，仅作为A路径基准，不重新声称许可或速度通过。新codec选择不授权暗中简化保留内核，也不因比较候选而恢复旧BC产品。 |
| [Blosc2](https://github.com/Blosc/c-blosc2/blob/e5086bf5b23cbffc409c55ba19df0bf46b978f06/blosc/bitshuffle-generic.c)，`e5086bf5b23cbffc409c55ba19df0bf46b978f06`，BSD-3-Clause | P2可逆bitshuffle Candidate → Exact plane/列预编码；完整bitplane还原、边界与tail保留。按本地独立块访问，cold CPU/WASM可行性待测；需胜过简单raw/Zstd并覆盖module/scratch，不引入Blosc框架或常规热帧处理。 |

**新检索候选的排除与实验边界**

| 固定来源、许可与具体入口 | 已知合同 / 本轮决定 |
| --- | --- |
| [bc_packed](https://github.com/Geolm/bc_packed/tree/7d7bfef176ada9aac2d4f1acfb25722f18fcd3b2)，`7d7bfef176ada9aac2d4f1acfb25722f18fcd3b2`，zlib；`src/bc_decompress.metal`及BC1/4/5编码 | BC1/4/5 block-bit-exact supercompression值得实验；当前无BC7且decoder为Metal，不是WebGPU已可直接用。Candidate/Reference，WASM移植或cold WGSL须完整核验位语义、块独立与成本，不抄上游吞吐。 |
| [NNTC](https://github.com/richgel999/nntc/tree/8e1864079ce4a768b3347b0580d7e5d4cbc5a5fe)，`8e1864079ce4a768b3347b0580d7e5d4cbc5a5fe`，Apache-2.0；`viewer/bin/nntc_view.hlsl::DecodeNNTC` | Reference / Reject默认路径：源RGB latent拟合/解码，alpha输入忽略；每次sample增加纹理访问/ALU，不满足本轮Exact coverage与稳定帧目标。无需引入模型/训练框架；不能将论文压缩率当BC7等价。 |
| [NVIDIA RTXNTC](https://github.com/NVIDIA-RTX/RTXNTC/tree/0ffc32685134c50d6bd09689112fa756052c1b8c)，`0ffc32685134c50d6bd09689112fa756052c1b8c`，**NVIDIA RTX SDK许可**；SDK README及on-load/on-feedback BC链 | Reference，不称宽松开源依赖。冷边界转成BC的思想符合本地目标；CUDA/CoopVec/native host与decoder可移植性/许可阻止直接采用，须计完整module/heap/transcode，不能借用RTX速度证明WebGPU收益。 |
| [NTBC v1](https://arxiv.org/abs/2407.09543v1)，2024-06-27；论文固定版本，无本轮选定源码及代码许可 | Reference：神经表示→BC1/BC4的on-load概念；未有满足当前BC7/5/4、High/Exact、Web/WASM及随机页合同的完整实现证据，不作生产依赖。 |

**Asset Compiler / CAS / Scene / Package**

| 固定来源、许可与具体入口 | 拟议本地映射 / 保留与适配 / 排除 |
| --- | --- |
| [O3DE](https://github.com/o3de/o3de/tree/703bbae65966a7f62f3449db986f9fcce493be33)，`703bbae65966a7f62f3449db986f9fcce493be33`，默认Apache-2.0/可选MIT及第三方；`Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp`、`native/resourcecompiler/rcjob.cpp`、`Gems/Atom/Asset/ImageProcessingAtom/Code/Source/Processing/ImageConvert.cpp` | Architecture Reference → source/job/intermediate/product、fingerprint/dependencies、semantic swizzle/mips/targets。EEngine只需有界Action DAG和少数typed compiler，不搬AP UI/daemon/Manager/整个Atom。重试、依赖变更、失败不发布语义保留，不能只有文件缓存无依赖合同。 |
| [Bazel remote-apis](https://github.com/bazelbuild/remote-apis/blob/c2c07e3d718d3d490a4958344d9c3e47de0bfaf3/build/bazel/remote/execution/v2/remote_execution.proto)，`c2c07e3d718d3d490a4958344d9c3e47de0bfaf3`，Apache-2.0；`Action/Command/Digest/ActionResult`；[AC/CAS官方说明](https://bazel.build/remote/caching) | Adopt设计思想，**无代码采用** → ActionKey/immutable BlobID/Action result分离。输入/recipe/tool/profile/dependency hash完整，determinism与损坏cache拒绝保留；先local CAS+index，不引入Bazel/protobuf/gRPC/remote execution平台。remote GET/PUT仅后续可选部署。 |
| [Stride](https://github.com/stride3d/stride/tree/36b8d14b259a2ffdc6329381b546ab2f5464c746)，`36b8d14b259a2ffdc6329381b546ab2f5464c746`，MIT；`sources/core/Stride.Core.Serialization/Storage/{ObjectDatabase,BundleOdbBackend}.cs` | Reference → 内容对象身份与bundle物理位置分离，支持repack without recook；不移植C#序列化/资源管理框架，不把磁盘内存映射假设搬到Web Range。EEngine ProductID/BlobID/ReleaseID与认证链自行明确定义。 |
| [Bevy Asset Processor](https://github.com/bevyengine/bevy/tree/ae6152152d6fb8308ad6038314b48ef295e80fbc)，`ae6152152d6fb8308ad6038314b48ef295e80fbc`，MIT/Apache-2.0；`crates/bevy_asset/src/processor/{mod,process,log}.rs` | Reference → processed dependency hashes与事务/失败恢复。日志/Action index最小化，不引入Bevy Runtime/ECS，也不以processed文件存在即授权cache hit。 |
| [3D Tiles Implicit Tiling](https://github.com/CesiumGS/3d-tiles/blob/b4eedf8fa441beb7360d25d30903a6672cff5f1e/specification/ImplicitTiling/README.adoc)，`b4eedf8fa441beb7360d25d30903a6672cff5f1e`，规范引用、未据此复制规范或宣称代码许可；[Cesium-native](https://github.com/CesiumGS/cesium-native/blob/d23e27e864280e551c16302490b04e20c08e29ba/Cesium3DTilesContent/src/SubtreeAvailability.cpp) `d23e27e864280e551c16302490b04e20c08e29ba`，Apache-2.0 | Reference → Morton/cell/subtree availability、paged scene目录；不导入3D Tiles Runtime格式/宿主。唯一placement、跨cell覆盖、query/shadow域、partial/pending与撤销生命周期由现有ScenePublication/InstanceSet保留，不按主相机省略阻挡物。 |

**Local / Original integration，尚未实施**：Material Usage IR、Geometry compatibility/slot/source identity拆分、Query关系范围/列式/例外、geometry/query联合校验、columnar instances、CAS GC与全局package affinity由EEngine现有边界集成；不声称外部项目已有本地完整语义。算法保留refinement cohort/ancestor闭包、完整primitive/vertex与corner身份、coverage、缺页pending、信用准入及原子发布/退役。正式新codec只选少数，Exact先闭合，Compact独立授权。

以上研究/设计整理阶段没有新vendor、port、Native/WASM build、production decoder或真实GPU采用证据。实施时按具体选择补完整source→local函数/阶段映射、许可证/NOTICE、CPU/Native/WASM oracle和真实production GPU消费/生命周期证据；不能以Candidate或“Adopt设计思想”升级算法adoption。既有图片模块失败、许可与验证边界仍在原账本/执行记录，不由本节追认为通过。

**2026-11-01 P0-1 Local integration / direct reuse**：以本地基线`bc50a6398d1328c959c13d8373aa3defaf910293`扩展现有Native `CookEvidenceV4/SerializeGroup/AddEvidence/CLI`计数；现有`scenePackageFiles`保持唯一发布闭包枚举/receipt/quality/hash owner，改为流式payload与range校验 → `asset-size-accounting.mjs`；`geometry-layout-v4.json`和当前OEGPACK4/Query3合同 → `asset-size-geometry.mjs`只读逐页计量，保留完整CRC、metadata/Group identity与源计数对账。Node24.1.0内置完整Zstd/CRC32、fs stream、crypto直接复用，不新增codec/vendor或改变上表采用状态；JSON spans/range union/计数是本地简单工程glue，不冒称算法移植。无新GPU shader/Runtime owner/ABI；新Native、独立fixture、真实两离线入口和小输入byte-exact结果及Dungeon既有身份失败均只按[执行§15](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#15-p0-1实施结果2026-11-01)记录，不授予新外部adoption、全场正确性或性能资格。

**2026-11-01 P0-2 Local integration / retained direct reuse**：本地基线仍为`bc50a6398d1328c959c13d8373aa3defaf910293`。结果/原失败/Cost Card及Query消费者必要性见[执行§16](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p0-2-results)；只修源语义与既有内核接线，不新增算法adoption或修改上表候选状态。

| 固定来源 / license / 具体阶段 | 本地producer→产品→consumer，保留与差异 |
| --- | --- |
| Khronos glTF `59ecbdba704206bb656965ab4e202881806066f1`；[KHR_materials_specular](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/extensions/2.0/Khronos/KHR_materials_specular/README.md)、[KHR_texture_basisu](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/extensions/2.0/Khronos/KHR_texture_basisu/README.md)，文件标识`LicenseRef-KhronosSpecCopyright`，规范Reference | specular强度取linear A、color取sRGB RGB；支持Basis时选extension source，GLB MIME为image/ktx2。映射`PcMaterialTextures/ImageTextureCook/data-rgba`→既有图与native材质，及`GltfTextureSource`→普通/Range/Offline。独立fixture验证A和真实source bytes；不是从规范移植压缩算法，未复制上游规范正文。 |
| libktx `4d6fc70eaf62ad0558e63e8d97eb9766118327a6`，Apache-2.0及原第三方；既有`KtxRead.cpp`/`vendor/image-ktx`；Basis decoder `99f52d63aa6799cbdaecfe977111dc5ec3b31d47`，Apache-2.0及原第三方，既有`vendor/image-import` | Retained direct reuse：同一`ImageTextureKtxImport`接Offline文件reader，不新写KTX/BC decoder。保留完整load/transcode/decode、transfer转换、alpha与所有提供mips、hash/format/capacity拒绝；资源/wrapper指纹进入canonical工具身份。限制仍是既有2D/≤2048受限profile，不输出直接BC网络产品。 |
| Spark `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf`，既有shader EULA/local evaluation；`spark_bc7_rgba.wgsl`及既有utils/mip内核 | Retained direct reuse：新linear semantic选择原完整RGBA kernel→TextureResidency→Standard native图，不改BC7算法或省必要阶段；linear data mip不变成color-alpha weighting。真实GPU小输入保留endpoints、有限codepoint误差与release；不代表获得公开shader分发许可、完整Renderer或High全资产资格。 |
| libavif `1aadfad932c98c069a1204261b1856f81f3bc199` / libaom `3b624af45b86646a20b11a9ff803aeae588cdee6`，BSD-2-Clause及PATENTS/第三方，沿用原native build | Retained direct reuse：native profile为data-rgba设置原encoder的444/10-bit/linear CICP与qalpha；既有resampler补缺尾mip；独立avifdec hash确认A参考，CPU/GPU评价新增A指标。不新增AV1近似编码器，不将qalpha等同普通shading alpha无损。 |
| Local，仓库自有简单glue与现有graph selector；未移植新算法 | `materialExactAlphaLeaves`复用`selectAppearanceProductProgram`→Offline/Runtime exact请求；`selectedSceneNodes`与Native reachability→当前manifest/default material。Query原合同与全部consumer保持，新增独立DAG/identity/bounds fixture。完整Catalog、实例扩展和Query新表示仍未进入生产，不将此项标为上游算法采用。 |


**2026-11-01 P1-1～P1-3 Local integration / direct reuse**：cgltf1.15（MIT，本地源SHA `123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7`）的JSON parser、TRS/world transform、base64与accessor定义 → `GltfImporter.cpp` bounded Catalog/EXT import。`EXT_mesh_gpu_instancing`规范固定[Khronos glTF 59ecbdba](https://github.com/KhronosGroup/glTF/tree/59ecbdba704206bb656965ab4e202881806066f1/extensions/2.0/Vendor/EXT_mesh_gpu_instancing)的nodeWorld×instanceTRS、默认TRS、FLOAT/normalized BYTE/SHORT rotation与同count条件完整保留；custom attributes当前无consumer，显式拒绝。meshoptimizer1.3 `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`（MIT）的decodeVertex/decodeIndex/decodeFilter与既有LOD/simplify内核完整复用，未引入近似新decimator。Nyx既有MeshletBuilder映射和许可证边界不变，仅material slot/属性发射及task生命周期作本地适配。

Zstd1.5.7 `f8745da6ff1ad1e7bab384bd1f9d742439278e99`（BSD选项）的完整encode/decode frame → G/Q独立block；保留checksum/content size/window/dict/单frame校验，扩展bounded Query上限512KiB，fixed4MiB WASM heap。不是新几何压缩算法或GPU解码移植。SHA增量state复用既有round内核，仅移除整输入副本，Node SHA交叉校验覆盖metadata/Product/blocks。

[Bazel8.4.0 cache文档](https://github.com/bazelbuild/bazel/blob/8.4.0/site/en/remote/caching.md)仅Reference：ActionCache/CAS分离思想 → `asset-compiler-store.mjs`；没有复用Bazel代码、daemon或remote execution。Canonical Primitive格式、Query4 graph/CSR/page columns、OEGPACK5语义identity、G/Q pair Range及Memory/OPFS artifact2为Local integration；成熟meshopt/Zstd内核不简化。来源状态不提升全Renderer性能或全场High资格；Native/Web/Worker/GPU消费的实际范围见[执行§17](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-results)。

**2026-11-02 P1-4～P1-7 Local integration / retained direct reuse**：详细合同见[Asset Release V1](../specs/offline-asset-release-v2.md)，实际GPU/全源检查与限制见[执行§18](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-release-results)。固定来源为本次核读快照，不新授予整场性能资格。

| 来源 / 固定revision / license / 核心文件与阶段 | 本地映射、保留步骤与适配边界 |
| --- | --- |
| Zstd1.5.7 `f8745da6ff1ad1e7bab384bd1f9d742439278e99`，BSD-3-Clause选项；`lib/decompress/zstd_decompress.c::ZSTD_getFrameHeader/ZSTD_findFrameCompressedSize/ZSTD_decompressDCtx`与完整熵/LZ/checksum；Node24.1.0内置同版本encoder | Direct reuse：`nativeCook.encodeExact`→Image5 exact Blob raw/Zstd选择→`ImageTexturePreparation`→既有`GeometryZstdDecoder.c`固定4MiB WASM→原resident R8/主VSM/SCGI。保留完整单帧/no-dictionary/known-size/window/checksum/trailing拒绝；只扩展新消费者，不新写压缩算法或GPU decoder。灰度exact逐字节、真实Worker/GPU和退休验证完成。 |
| glTF-Transform `8e2a94a2616d293c4b503d0fb6a4b42e6ec7c62f`，MIT；`packages/functions/src/list-texture-channels.ts` | Reference only：通道需求来自真实material consumer；EEngine既有Material Usage/Appearance IR→Image5 channelMask/map、冷图编译、原BC4/5/7。没有复制其源码、引入框架、默认量化或以角色名代替custom graph liveness。 |
| 既有Spark完整BC7/BC5/BC4 kernels与libavif/libaom，固定revision/license见前表 | Retained direct reuse：新physical scalar/RG、constant与logical remap不修改Spark编码内核；AVIF profile/CICP/normal/mip/High evaluator仍同owner。High小源、VT/exact/normal/SCGI和完整Dungeon实际生产消费已验证；shader仍显式local-evaluation，不声称公开再分发许可或全资产High资格。 |
| Bazel/O3DE/Stride/Bevy/Cesium，固定revision/license见本节研究表 | Architecture Reference，无新代码移植：`compileAssetRelease/composeAssetReleases` typed products→既有local CAS→`asset-package-planner`统一有界shard/locator/root。没有daemon/gRPC/UI/3D Tiles宿主，simple64单位空间桶与完整bounds由Local实现。 |
| Local / 原有EEngine math、AppearanceGraph、Model/InstanceSet、Range/Worker、ScenePublication/GpuModelResidency | Material intern/F32 bit参数、exact world-TRS candidate/matrix exceptions、稳定placement、cell lifecycle、产品/Blob/位置分离、共享Geometry admission、显式retained-root GC、accounting/remarks均为本地工程。保留完整主/VSM/query身份、独立取消、fence/失败隔离与设备退休；未声称采用上游新geometry/texture codec或替换Renderer。 |

**2026-11-02 P2 source mapping**：本轮起点`55be5fbe`；实际数据、拒绝、Cost Card和最终GPU范围见[执行§19](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p2-results)。没有Compact/RDO/DCT采纳。

| 固定来源 / 分类 | 完整源阶段 → 本地owner / consumer | 保留与适配 / 未覆盖 |
| --- | --- | --- |
| meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT；已有完整vendor，新增vertex transport直接复用 | `vertexcodec.cpp::meshopt_encodeVertexBufferLevel(level3,version1)`及完整`meshopt_decodeVertexBuffer` → `GeometryMeshTransport.h`/Native OegPackWriter；`GeometryMeshDecoder.cpp` → 原geometry-zstd WASM → AssetBlocks / 原Worker / GpuModelResidency / VG与Query | 原始每4B为一record，完整vertex encoder/decoder/SIMD portable fallback保留。无vertexfilter、quantize、remap、IndexSequence或meshlet corner rotation；Zstd二次封装和12B extent是本地集成。生产WASM只增加3773B，固定heap不扩张；实验和malformed见执行记录。 |
| NVIDIA vk_lod_clusters `20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0，**实验后拒绝生产** | `scene_cluster_compression.cpp`完整`compression` namespace（bitstream、uint32 compressor/decompressor） → test-only `build-transport-candidates.mjs`从固定raw源码提取 → `geometry-transport-candidates.cpp`/`geometry-candidate-decoder.cpp` | raw extent原条件保留，DIM1独立u32列；wrapper在不可信输入前校验bit域。源码SHA256 `4f3dae6f9537ec82b1ef269ed038603e782789f6273ea3b6b1603dda82f46c6c`。未移植Vulkan/CLAS、normal/tangent量化、triangle codec。全页方案本地体积更大；极小额外收益不足再注册codec。 |
| Basis Universal `073eb6a0a34a23d77e75e54f41dcd9653a52da83`，v2.50，Apache-2.0及原third-party，**Reference / rejected current production profile** | `basisu_dds_export.cpp::pack_slice`（BC7E scalar6、完整BC4/5）；`basisu_xbc7_encode.cpp::pack_image`与全部stripe/self_validate；`basisu_xbc7_decoder.inl`；完整UASTC/XUASTC encoder与`basisu_wasm_transcoder_api` → 本地构建官方CLI + 固定repo WASI module → `benchmark-image-transport.mjs`/`basis-candidate-wasm.mjs` → 原offline GPU evaluator的相同sample/BRDF | XUBC7 Q100/RDO0，self_validate保留；XUASTC无DCT/RDO，单独测BC转换。Native/WASM BC bytes逐字节核对。未把WASI adapter当浏览器部署实现；2.35MB module、High失败或额外负担不能藏掉。没有新Image Product codec或GPU shader移植，不增加生产adoption。 |
| Zstd `f8745da6ff1ad1e7bab384bd1f9d742439278e99`，BSD-3-Clause，既有直接复用 | 原frame/window/checksum/content-size/no-dictionary合同不变；`exact-mask-transport.mjs`与geometry native effort选择；同一Worker固定4MiB WASM | exact只改离线effort9/15/19，不增加运行时mask representation。bitplane/palette/RLE/binary+exceptions是本地实验数据packing，不冒称Blosc2移植；tiny收益未采纳decoder。 |
| Local integration | `ReleaseLocator.ts` → 全局planner/verification/AssetRelease；Release V2/OELC1 → 原Scene/Model/Image sources | 固定record/shared shard table、全hash/u64/kinds/priority验证；新旧JSON locator生产路径原子clean cut。冻结V1 receipts只在实验测试中读取。没有O3DE/Bazel框架移植或新runtime owner。 |

P2来源采用出口：完整vertex decoder已由生产Worker/固定heap→实际GPU逐u32消费、完整Venice/Dungeon与生命周期验证闭合；只提升该Exact transport内核的实际复用状态，不提升meshoptimizer全库/完整Renderer性能等级。图像候选仍为未采纳生产；全部最终数据和原失败只读执行§19。

### 2026-11-02 Whole-Asset Semantic Optimization 来源映射

本轮基线`7055dd163a68136bd3bbfb01c77444c37ec30ce5`。原CAS/ActionCache、OEGPACK5/Query4/Image5、Range与Renderer owner保留。Prototype兼容分组、compiler-only完整LOD序列化、Model V2 binding字典、deterministic access locality和exact-adjacent cold Range batching是Local integration，不冒称O3DE/Bazel/图优化算法移植。

| 固定来源与许可 | 完整内核/阶段 → 本地owner与消费者 | 保留/适配/资格边界 |
| --- | --- | --- |
| meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT，现有vendor | `simplifier.cpp`完整attribute-aware/WithUpdate/locks/error处理；`indexgenerator.cpp`full-record weld；`tangentspace.cpp` → 原GeometryCooker，Canonical cook-live mask先于这些消费者 | 不改simplify ratio、接受拒绝、fold protection、border、normal/UV metric、tangent regeneration或LOD error算法。只将已证明无消费者的authored字段默认化/清mask。Query源index不焊接、不重编号。OELOD保存完整group payload、全部source correspondence、hierarchy/roots/formats/bounds，不丢必要阶段来省Cook。 |
| cgltf 1.15，既有Nyx snapshot SHA256 `123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7`，MIT | accessor/sparse/stride/instance TRS与validate → GltfImporter/Catalog → bounded primitive import/placement | 只减少dead属性的LoadAccessor/ReadFloat，不修改仍活跃属性及instance读取。未实现的material variants显式拒绝，不静默删variant consumer。 |
| Basis Universal `073eb6a0a34a23d77e75e54f41dcd9653a52da83`，Apache-2.0及third-party | 官方CLI完整BC7E scalar6、BC4/5、UASTC level4、XUBC7 Q100/RDO0/self_validate/stripe、XUASTC effort6/no-DCT；官方WASI API → `benchmark-image-transport` → 原GPU sample/BRDF | 本轮重新核对remote HEAD等于该pin，构建CLI；Native/WASM目标BC字节逐项对照。候选cache认证binary+argv+input+output，不把中断旧文件当通过。新增Hybrid是BC tail+原AVIF refinement的完整不相交mip union，逐mip资格另列，未获生产资格不注册codec。 |
| Zstd `f8745da6ff1ad1e7bab384bd1f9d742439278e99`，BSD-3-Clause，既有fixed-4MiB decoder | Native/Node encode experiment → 浏览器原`decodeGeometryZstd`完整frame验证 → direct BC delivery实验 | window/checksum/decoded extent与bit identity保留。只实验cold decode/upload，非新production texture decoder；queue-fence wall不当GPU timestamp。 |
| 原Spark `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf` shader EULA/local-evaluation；libavif v1.3.0官方包（本机aom3.12.1） | 原AVIF→Worker bitmap→完整Spark BC kernels → 实际Renderer/VT | 保留channel DCE/normal/mip/gutter/exact与显式evaluation scope。不新增Spark公开分发许可；固定编码不是High全search资格。 |

实际测试/失败/Cost Card以[执行记录](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)本轮章节为准。来源研究不自动证明性能、生产codec采用或完整Renderer画质。


### 2026-11-02 Offline Compiler 收尾补充

基线9966204413be91930be840c3caf2e5f8044e9541。semantic accessor gather/full-source snapshot、logical placement清理、可选冷IO observer、trace候选与CLI/replay均为Local integration；不宣称外部planner算法移植。JS compressed-view semantic hashing直接复用仓库锁定meshoptimizer包的`meshopt_decoder.mjs::decodeGltfBuffer`（MIT，engine/package-lock.json固定1.0.0及sha512 integrity），Native仍为上述9e1f07b pin；raw/EXT压缩、sparse/stride契约保持。没有自行实现meshopt decoder或换简化算法。

PNG实验直接复用`evaluation-input.mjs`/既有PNG encoder、Image5/Worker/原Spark preparation/evaluator；BC4/5/7、UASTC/XUBC7/XUASTC继续使用上述Basis073eb6a完整官方CLI/WASI目标，Zstd继续原fixed-4MiB decoder。新增完整2048²数据图及131×67 NPOT/alpha对照不改变许可、profile或production codec adoption。官方WASI候选不是已可分发Web模块；拒绝原因与实际成本见执行§21。Parent验证新增的plane/mirrored-UV oracle不替代meshoptimizer步骤；真实全场所有LOD逐位对比及GPU near/far/equal/overflow使用当前ABI，未改生产阈值。

## 2026-11-02 SCGI R14 来源闭包

本轮不是完整 GIBS、WickedEngine 或 Unity SCGI 的移植。生产 profile 是本地精确 owner 缓存、L1 irradiance、预算更新、完整空间影响列表与方向距离矩的组合。世界 SH 仍有表示偏差，四层 owner、2/4 像素 screen stride、U×N 更新预算均为明确的本地质量取舍。不得用“成熟实现”替代整链画质或性能证据。

| 固定来源、许可、具体阶段 | 本地映射与保留 | 适配与未覆盖 |
| --- | --- | --- |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091)，`df44c3db4c4927492bc9c791eac715d98d7ed091`，根 `LICENSE.txt` 为 MIT；`surfel_updateCS.hlsl` / `surfel_gridoffsetsCS.hlsl` / `surfel_binningCS.hlsl` 的 count→atomic offset→完整 scatter | Adapt 算法组织 → `ScgiInfluenceLayout/ScgiSupport`、`scgi_influence.ts`；A1、world seed、Estimator continuation 和 screen lookup 共用完整列表，无固定 cell tail，无 overflow 截断，reset 后重建。实际 sphere/AABB memberships 有独立真实 GPU dense/empty/reset oracle。 | 两档固定 radius、cascade receiver halo、u32 atomics、三个独立 WebGPU dispatch；不搬 D3D12/bindless/wave/框架，不采用其完整 surfel 分配器或颜色表示。四 owner layer 是 Local，不称 Wicked 分配算法。 |
| 同一 Wicked revision，`globals.hlsli::{get_tangentspace,encode_hemioct,decode_hemioct}`、`surfel_integrateCS.hlsl` 距离/距离平方 4×4 半球图、`ShaderInterop_SurfelGI.h::surfel_moment_weight` | Adapt 数学内核 → `ScgiVisibility.ts`、`ScgiReconstruction.ts`、`scgi_estimator.ts` cohort moments、`scgi_filter.ts` integrate/export；保留 16 bins、directional weight、仅真实观测 bin 更新、新生 open、mature 0.02 当前观测、Chebyshev cubed 和双线性查询；continuation 只读 immutable previous moments，与 lifetime/version 同资格。 | 距离按本地 support diameter 归一化再平方，以 f32 保存；复用实际 transport 射线而非新增 visibility rays，未观测方向保持 open，不能宣称已证明无遮挡。保留 finite ray-distance 的本地 profile，不称源无限距离完全等价。方向/旋转/权重 f64 oracle 已运行，实际 cache/filter/Native 闭包另见执行记录。 |
| [pbrt-v4](https://github.com/mmp/pbrt-v4/blob/b4ce9687e6c695f5582997c61b0c66cf064bdb4a/src/pbrt/cpu/integrators.cpp)，`b4ce9687e6c695f5582997c61b0c66cf064bdb4a`，Apache-2.0，`PathIntegrator::{Li,SampleLd}` | Reference 算法、独立表达，不复制源码 → `validation/labs/scgi-cornell/path-reference.cpp`；NEE delta point light、Lambert cosine continuation、吞吐补偿的 Russian roulette，独立 f64 triangle/scene reference。 | 仅原 Cornell 无纹理材质、黑环境、单点光；不是 MASK/VT/任意 Native 图参考。首段同一条路径同时积分 true cosine 与 L1 投影；后续顶点是 physical cosine，不读取 GPU cache。depth0 为 RR；positive depth 明确截断，不把 depth8 当无限跳真值。 |
| [GIBS SIGGRAPH 2021](https://advances.realtimerendering.com/s2021/SIGGRAPH%20Advances%202021%20-%20Surfel%20GI.pdf) | Architecture Reference：表面代表、真实射线预算、支持/遮挡、更新年龄和响应；无源码移植声明。 | 未实现完整 guiding、可变每 surfel ray count、D/B 分离、自适应 surfel radius，不冒称完整 GIBS。 |
| Unity Graphics `a7e4c051d256a781ab362c64316b125a1e104694`，Unity Companion License；本轮核读 `SurfaceCache.cs`、Allocation/Estimation/Filtering/ScreenResolve、UnifiedRT software traversal | Reference only；已有本地 L1/QMC/历史结构的行为比较和误差拆分，无 UCL 代码复制或逐行翻译。 | 同时明确其 workload/platform/质量档，不凭项目名推断 WebGPU 性能。 |
| NVIDIA SHARC `4e21b585c33c83d723ca9a1e11bbb1090d145793`，NVIDIA RTX SDKs License | Reference / not adopted。核读 HashGrid/SharcCommon/Integration 的缓存与平台假设。 | **不是 MIT**；不是本轮唯一 writer、精确身份、表面空间 profile 的 drop-in，不引入 RTX 管线或 HashGrid owner。 |

原文件快照和 SHA256 位于 ignored `.local/research/scgi-architecture-2026-11-02/manifest.json`，永久定位使用表中固定 revision；其中递归树里的第三方 `LICENSE` 不能误当 Wicked 根许可，根文件快照为 `wicked-root-LICENSE.txt`。具体结果、原失败和未覆盖项只读 [SCGI 执行记录](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。

### WickedEngine MIT Notice

The MIT License (MIT)

Copyright (c) 2026 Turánszki János

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE
OR OTHER DEALINGS IN THE SOFTWARE.

## 2026-11-03 Surfel GI V2 来源移植（targeted验证，完整资格未完成）

本节登记已核对来源与实际新owner映射。生产入口已切换SurfelGI、旧行为已删除；不撤销其既有来源记录，也不将设计写入当成源码切换、画质/性能或adoption证据。唯一目标与实施入口：[设计评审](../design/eengine-surfel-gi-v2-2026-11.md) / [执行计划](../implementation/eengine-surfel-gi-v2-execution-2026-11.md)。正式hash与license见[source manifest](../../engine/src/render/assets/surfel-gi/source.json)及[MIT原文](../../engine/src/render/assets/surfel-gi/LICENSE.webgiya.txt)。

| 固定来源/资格 | 源文件、函数或阶段 → 本地owner/消费者 | 保留与明确差异 |
| --- | --- | --- |
| WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`，MIT，PORT implemented / math and Cornell production targeted validated | `surfelPool/Prepare/Age/Allocate/FindMissingPass.ts` → SurfelGiPool/Spawn → grid/integrator | 保留coverage/crowding/TTL/touched、parent guiding与GI seed；增加immutable seed snapshot、完整instance lifecycle、active lists，不保旧SCGI provenance |
| 同pin，PORT/ADAPT implemented / targeted validated | `surfelHashGrid.ts::{get_surfel_grid_box_min_max,surfel_radius_for_pos,createSurfelHashGrid}` → SurfelGiGrid → find/bounce/resolve | 保留32³ cascades、snap/hysteresis、连续radius、squish与完整membership；256线程scan适配、overflow完整拒绝；不是per-cell64硬截断 |
| 同pin，PORT implemented / targeted validated | `surfelIntegratePass.ts::{blueNoise4,sampleGuidedDirection,pdfSLG,slgUpdateFromSample,runMSME,compute}` → SurfelGiIntegrator → nextD/下一帧transport | 保留8×8/Jacobian/mixture/逐sample在线更新、4/16/32请求、startup/成熟MSME顺序、previous bounce；WorldRay/native GI-material/Physical Sun为ADAPT，不能预生成整帧ray后冻结guiding |
| 同pin，PORT/ADAPT implemented / targeted validated | `surfelRadialDepth.ts::{update_surfel_depth2,compute_surfel_depth_weight,linear_sample_radial_depth,point_sample_radial_depth}` → `shaders/surfel_radial_depth.ts`、`surfel_lookup.ts` → bounce/resolve | 保留MSM4及全部退化分支、近远EMA、point/bilinear；previous/next消除donor同dispatch跨surfel读写竞争；probe四bin行为按真实代码记录，未擅改算法 |
| 同pin，PORT/ADAPT implemented / targeted validated | `surfelGIResolvePass.ts::resolveIrradiance/run`、`main.ts` composite → SurfelGiScreen/`surfel_resolve.ts`/NativeSurface | full-res、first64、距离/法线/fade/confidence/radial权重；D=E/pi一次消费。Visibility代GBuffer，screen authored normal profile差异已确认 |
| 同pin，Reference only / not copied | `diffuseArray.ts`、`sceneBvh.ts`、vendored `bvh_ray_functions.wgsl.js`、`content.ts/ui.ts/debug` | 研究真实hit材质/静态world BVH/场景调试；不移植three-mesh-bvh，不复制每材质1024²数组；模型/HDR逐asset许可未完成，不视根MIT为总授权 |
| EA SEED GIBS 2021，Algorithm Reference | slides页19–20/35–40/53–57/75–78/90–108 → 设计对照 | GIBS动态附着、trapezoidal grid、二矩radial、6×6 guiding与total grant不等同WebGIYA；没有宣称完整Frostbite/GIBS移植 |
| Ray Tracing Gems ch25，Reference | PDF页26–27 MSME listing → 独立核对WebGIYA `runMSME`顺序 | 实际拟移植代码来源为WebGIYA MIT；不从书中推断额外复制许可 |
| Christoph Peters blue noise，CC0-1.0，Byte-verified | [官方来源](https://momentsingraphics.de/BlueNoise.html) ZIP `Data/1024_1024/LDR_RGBA_0.png` → Surfel GI采样资源 | 已与donor逐字节相同，SHA-256记manifest；已复制lossless RGBA8并hash-checked，保1024² raw/nearest与purpose索引，不拿SSSR序列替代 |
| 既有RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a`，MIT，existing ADAPT | 旧`scgi_query_scene/query_geometry/query_stack`提取至`world_ray_inline.ts`/`world_ray_intersection.ts`/`render/rayquery` → integrator | 保既有license与exact cut/coverage/unknown/fault/fence；inline有限资源view真实编译/绑定/命中与unknown/MASK/texture/VT/previous-bounce及Cornell生产通过；不因改名提升性能资格 |

已存在CPU/WGSL数学、tiny实际查询/材质链、Cornell新生产消费者与完整Dungeon/Sponza1080p短实链证据。后续parity修正后，完整场景旧成本report对应历史source hash，不冒称当前效果重新跑过完整场景。完整donor场景画面、thermal稳定及R14同条件性能对照仍未完成，既有性能未达目标；具体失败/范围仅见执行记录。`source.json.status`/NOTICE已同步为唯一production owner已接通、完整parity/性能资格仍开放。

2026-11-03正确性补齐：`tools/surfel-gi-reference.mjs`核验manifest源文件SHA-256，直接抽取`surfelIntegratePass.ts`和`surfelRadialDepth.ts`的33个WGSL block → `engine/tests/oracle/reference/webgiya-pinned-wgsl.mjs`。facade只替换资源/WorldRay接口、TSL void spelling和已批准radial时间域；全积分体与逐sample guiding/MSME数学来自pin。Screen原始TSL另做literal reference translation，不伪称上游WGSL。恢复screen tiny-weight normalization、radial tiny valid-weight sentinel、零indirectScale的importance副作用及原albedoBoost公式。环境绑定改为已有unfiltered radiance mip，非GGX specular mip；oct/equirect足迹与Physical Sun仍是ADAPT。直接GPU状态/线性Resolve图、跨WG历史、96帧灯光阶跃、grid overflow恢复、136stack与真实两页AS packed查询的结果见执行记录；这不等于完整独立donor renderer逐帧画面资格。


## Default startup batching integration (2026-11-04)

Local engineering integration, not a new external algorithm port. `assets/codec/ImageTextureDelivery.ts::imageRanges` is directly reused by `AssetRelease.readMany` for authenticated metadata ranges and by `workers/cooked-asset-worker.ts::prepareBatch` for adjacent geometry ranges. `loadAssetRelease.activateCell` and `repack-asset-release.mjs::assignActivationFrontiers` align bounded logical dependency frontiers with physical layout. `GpuModelResidency` separates initial metadata preparation from full activation; `GpuRenderWorld` defers geometry binding and instance ownership until finish, while `RendererCore` overlaps exact candidate compilers and batches existing image records. Existing meshoptimizer/Zstd, Spark, Image5 mip/tail, Geometry/Query kernels and their pinned licenses are unchanged; no new source adoption claim. Capacity, cancellation, validation and remaining compilation costs are recorded in [Offline execution section 23](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#startup-results).


## 2026-11-05 Queue-ordered scratch

**Local integration / direct reuse**：本地基线 `202e65698521b407006557eb80f07a1c516996b8`，
既有 `FrameGraphResourceManager.get/release/finish` → command-local aliases →
`GPUCommandContext.finish/abort` → `GPUBufferAllocator/GPUTextureAllocator.releaseSubmitted`
→ shared pool → 下一提交 GPU consumer；沿用原资源账本、compatible descriptor、clear/copy、
单submit与exact fence，不改变任何渲染算法。最后使用fence与编码租约分离；epoch/trim/destroy
按最后使用退休；mapped/readback/upload source仍隔离。FrameCoordinator读物理池，不累加租约。

**Specification Reference**：GPUWeb `4e829b310ba7381034b93b974eb1a6aabfb464f7`，W3C Software
and Document License，`spec/index.bs` queue timeline、`GPUQueue.submit/onSubmittedWorkDone`、
buffer/texture availability。**Reference only**：three.js r180
`0af9729d0c143a86a1d725d6e2c3ad83301f3f34` / MIT，
`src/renderers/common/Renderer.js` render flow、`common/Textures.js::updateRenderTarget`、
`webgpu/WebGPUBackend.js::finishRender/finishCompute/waitForGPU` 的顺序提交与target/query-resolve复用，
readback独立映射。不复制其框架或源码，不声称算法port/adoption。
本地适配是提交事务与abort隔离；未覆盖其他API多queue、跨device、driver heap驻留。
验证入口为 `queue-ordered-scratch`、`framegraph-lifecycle` 与 `native-surface-production` GPU oracle；
本次验证不授予整 Renderer FPS 或 OS VRAM 驻留结论。


## 2026-11-05 VSM Pipeline 优化

2026-11-11后续授权实现：`vsm_filter_support`显式转换缓存reverse-Z→world gap→独立view shadow
正距离域，保Bevy `fd98063564218bd210308675602a3e9643014c31`（MIT/Apache2）的
`shadow_sampling.wesl::sample_shadow_map_pcss/search_for_blockers_in_shadow_map`完整8+8、最小blur与IGN。
重新核对`crates/bevy_light/src/cascade.rs::calculate_cascade`及`bevy_pbr/src/render/shadows.wesl`
world_to_directional_light_local输入：源near-plane原点随cascade定义，本地不冒称相同projection。
本地统一`O=lightCameraZ+cameraFar,D=2cameraFar,epsilon=.001D`为此次授权的显式reference profile，
半影不再依赖缓存Z边界；独立三种编码GPU输入核对同一gap/receiver得到相同blur。
曾读取Filament固定`d45158c6f175726a33b1236858fa3948c5d8dbb5` Apache2
`shaders/src/surface_shadowing.fs` physical distance/projectionParam处理作为边界参考；
没有采用其PCSS样本、mip/penumbra cap或改成本地角半径算法。

`vsm_spatial_coverage`是Local VSM几何产品，不是上游port或Surface history：全部authored caster
affine AABB→每clip/mip0/5 depth/filter-support双位图→receiver非空需求、descriptor reserved资格→
opaque/transparent共享sampler。在缺驻留但可证明为空的页跳过完整采样，未知/错误保守执行；
新增/移除/移动/窗口/lightSize刷新、abort不发布、同submit顺序与原owner销毁。
双位图与原子行mask是本地WebGPU glue，保完整输入/容量，不声称大密集场景保证加速。
源许可证仍沿既有Bevy/Timberdoodle notice，当前执行记录明确独立oracle与生产结果范围。

2026-11-11勘误：Lab审计发现此前本地PCSS适配增加了上游没有的“无blocker直接全亮”分支，
且frame phase未送入IGN。重新核对下列固定Bevy revision的
`search_for_blockers_in_shadow_map/sample_shadow_map_pcss/random_rotation_matrix` 后，
本地 `vsm_sampling` 恢复 blocker depth0→最小blur→既有有界过滤，
`GpuVsmFilterAbi/FrameProgramLowering/VsmReceiverDemandPass`携带phase+1；静态仍phase1。
保8blocker+8spiral，未声称解决完整PCSS支持域；既有bounded Castano fallback仍是本地差异。
coarse mip跨页世界texel修正是Local地址集成。独立CPU/GPU核与生产Lab消费结果见
[修复执行](../implementation/eengine-vsm-quality-execution-2026-10.md#2026-11-11采样错误修复第一子单元)，
不晋级整PCSS移植完成或性能资格。

后续同日修复：固定Bevy上述revision的blocker `textureSampleLevel` 是linear depth，
本地改为gather四深度插值后按receiver-plane接受/拒绝，保8 blocker与8 Jimenez旋转样本、
min blur0.5和静态phase1；删除超过旧footprint改Castano的非donor分支。
`GpuVsmFilterAbi::VSM_BLOCKER_OFFSETS_WGSL` 单源到receiver seed support与采样。
Local WebGPU适配：receiver page记录最坏blur比例→8个blocker偏移矩形与全phase filter support
→完整raw bitset→原benefit admission/coarse保留→ready跨页采样；fine缺页取实际coarse，
没有把稀疏缺页当作有效空depth。coarse在原不同分辨率world texel上重建，非donor dense CSM数值等价声明。
NVIDIA/Turing CPU/GPU filter数值核、negative ring/non-word-aligned clip支持域与ready coarse读取已验证，
Lab生产接线及容量边界见当前VSM执行新增记录；不授予全场景PCSS画质/FPS资格。

深度滞后是Local policy，不冒称移植：已研究固定Timberdoodle revision的
`src/rendering/virtual_shadow_maps/vsm_state.hpp`、`vsm.inl`、`invalidate_pages.hlsl`与
`src/shader_lib/vsm_sampling.hlsl`：其page-height-offset/原生Vulkan资源模型不同，
未直接采用其camera/depth-offset ABI或照搬64位原子。当前保单一global reverse-Z编码与完整越界失效，
按2幂span量化/一quantum reserve减少连续扩张；source geometry/native深度精度规则不变。
需求复用、admission前五阶段省略、每endpoint地址复用与geometry plan chunk上界均Local工程集成，
不伪称Bevy/Timberdoodle算法移植，也不把它们的性能作为本机结果。

**Local integration / direct reuse**：固定本地基线`ca994897`。完整receiver raw bitset/score→
`demandWords`摘要/排序list→`vsm_admission` parallel stable ranking/direct request→
`vsm_allocate_pages::touch`融合miss counts→`vsm_demand_scan` actual admitted prefix/scatter→
原allocate/free-unvisited-cold分区→dirty membership→原tier/oldest/budget→selected indirect commit。
沿原FrameGraph/单submit/Native publication/registry/retire，非新算法port。

**Reference重读**：Timberdoodle Apache-2.0
`1987cf3b8ddda42585d2470bb5806efbc96c6cae`，
`src/rendering/virtual_shadow_maps/find_free_pages.glsl::count_pages_and_reserve_buffer_slots/main`、
`allocate_pages.hlsl::main`：保free-first/unvisited-next与实际work indirect思想；不照搬固定wave32、
64位原子和arrival-order。现有local收益tier/稳定page-key/coarse/oldest语义完整保留。
Bevy MIT/Apache-2.0 `fd98063564218bd210308675602a3e9643014c31`，
`crates/bevy_pbr/src/render/shadow_sampling.wesl::sample_shadow_map/sample_shadow_map_pcss`的
compile-time filter分支，以及Castano13、blocker8/Jimenez8完整kernel；映射为
`vsmSamplingWgsl(filterMode)`→nativeSurfaceDescriptor→GpuNativeMaterialScene snapshot→
AppearanceProgramRegistry精确source identity。uniform数值/PCSS fallback/跨页/plane/反向深度保留，
无采样数变化。不新增source adoption；旧Bevy/Timberdoodle许可与采用边界不变。

GPUWeb `4e829b310ba7381034b93b974eb1a6aabfb464f7` 既有规范引用：indirect参数只能和read-only
storage同dispatch使用；写producer与read consumer分阶段。所有queue-ordered scratch/abort与GPU
完成退休沿原owner，不按CPU读回选择页。验证和两个方向的独立成本见
[VSM既有执行记录](../implementation/eengine-vsm-quality-execution-2026-10.md#2026-11-05-vsm-pipeline-优化收口)。


### 2026-11-05 · XeGTAO V3 Fixed-Rate

本条取代 R05 与 2026-10-29 条目的当前执行组织；历史质量/性能数字不追认为本轮结果。Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`，MIT，重新核对 `XeGTAO.hlsli` SHA256 `30faf4f5013916c14694db20fe9ec7f0c786f2edac7610968f9391987115064e`，notice继续在 `engine/src/render/ao/LICENSE-XeGTAO.txt`。

| Source / 固定 revision | 本地 owner→产物→consumer | 采用与适配边界 |
| --- | --- | --- |
| Intel上述revision，`XeGTAO_PrefilterDepths16x16/DepthMIPFilter` | Preparation→五级weighted view depth→Main | 复用完整已移植FP32 reduction、权重与padded gutters；不与SSSR最近值HZB共享 |
| Intel `XeGTAO_MainPass`、`ComputeViewspaceNormal`、Algorithm2、RotFromTo、Hilbert/R2 | Main shader generator→rate raw+WorkGuide→Filter/Resolve | 核心horizon/falloff/near-field/双侧/曲线、Directional完整t0/t1及旋转/codec保留；Scalar编译掉Bent。固定8/12/18/54 taps为授权profile变化，不冒称Fast等同Ultra。2×2代表选择与全率坐标guide是Local；逻辑mip point-clamp改等效整数Load |
| Intel旧`XeGTAO_Denoise/Output` | **不再采用该执行阶段** | 旧gather/edge leak/beta/1.5 working scale明确退休，非忠实移植声明；新固定3×3 Filter/4邻Resolve是Local。Raw归一化与最后一次strength已独立GPU验证 |
| CACAO `0ddca95e6714727a252ead345591ca8f2598f261`，MIT，`ffx-cacao/src/ffx_cacao.hlsl`固定bilateral upsample/apply | 参考→Local Filter/Resolve | 研究固定低率几何重建；没有移植整CACAO，不引入adaptive importance/map/质量队列；本地plane/normal权重不声称源同数值 |
| Filament `d45158c6f175726a33b1236858fa3948c5d8dbb5`，Apache2，`surface_ambient_occlusion.fs` Lagarde与SpecularAO_Cones | Native scalar / directional→HDR与SSSR response/baseline | 复用既有单lobe数学：Scalar仅Lagarde，Directional保留GTSO；各自base/coat roughness、material min/neutral语义由实际生产GPU独立核对 |

Native静态布局、FrameProgram、debug、生命周期与设置删除是Local integration。未运行Intel/CACAO原生应用，不声称整框架移植或与上游全profile等价。实际完整生产GPU消费、CPU oracle与场景结果见[V3执行](../implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md)。


2026-11-06 Scalar时间稳定性修正：同一Intel固定revision重新检查`XeGTAO_Denoise` center beta1.2、轴权重1和两条同面路径对角总权重.85，V3 Fast固定3×3空间权重参考该平衡，仍以本地plane/normal资格为准，不恢复源Denoise/gather/leak/profile。Scalar相位固定0是经客厅GPU控制变量验证的Local policy；Directional的donor64帧相位保持。没有更改Main horizon/power/编码/Native消费，没有独立AO history，固定12tap/1filter及3200B LDS不变。线性域先filter再power实验改变暗部且无足够质量收益，已撤回。验证见V3执行“跳动修复”。


2026-11-06 空间画质修正：Intel horizon/Algorithm2/weighted mips不变；Scalar噪声改为本地固定work-grid正交Latin3×3，u=(x+y)%3、v=(x+2y)%3，九个组合在固定3×3窗口完整覆盖。此为明确Local sampling policy，不是Intel原R2或CACAO整个profile移植；已有Three.js固定revision的interleavedGradientNoise候选出现斜纹，未采纳。Fast固定Filter九个空间权重改1，plane/normal资格保留。Resolve以full_pixel/rate对齐preferred top-left代表表面，修正原cell-center映射的.25工作像素相位误差；invalid候选与fallback规则不变。CPU独立Main/Filter/Resolve oracle与生产GPU/SSSR/客厅时域已验证；不声称等同54tap参考档。


### 2026-11-06 · XeGTAO V3.1 Scalar temporal reconstruction

本条替代此前V3 Scalar Latin/no-history的当前适用范围，旧来源与结果保留原验证时点。

| 固定来源与许可 | Source→本地owner/consumer | 保留与适配边界 |
| --- | --- | --- |
| Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`，MIT | WeightedMip/Main horizon/normal→Preparation/Main→Temporal/Filter/Resolve | 复用完整weighted/falloff/双侧积分与Directional Algorithm2，不重写成SSAO；Scalar固定12tap仍保留。Scalar线性R16F、曲线后移/四相位代表/edge资格是明确Local profile变化，不再称原Intel完整Denoise |
| PBRT-v4 `b0bdf461ba5dd6504b70ebf0932acc0fe7aa744f`，Apache2，`src/pbrt/util/lowdiscrepancy.h::FastOwenScrambler` | `xegtao_main::xe_scramble`→Scalar二维Sobol序列→低率AO history | 直接算术移植reverseBits、三个multiply-xor、seed/odd multiply与最终reverseBits；未引入PBRT框架。两维方向向量/像素seed/64帧窗口是Local固定采样映射。版权与完整license在`engine/src/render/ao/LICENSE-PBRT.txt`及shader头 |
| Falcor `95b516307065216b67aa6700c27e3777b3ad3811`，BSD3，`Source/RenderPasses/SVGFPass/SVGFReproject.ps.slang::isReprjValid/loadPrevData/main`、`SVGFAtrous.ps.slang` | 研究→`xegtao_temporal`四邻qualified bilinear、count/moments、geometry rejection；Filter/Resolve | **Reference-only/Local reconstruction，不是完整SVGF移植**：不采用atrous多轮/illumination demodulation/3×3 history search。四邻逐tap资格/合法权重归一化/有限count思路保留；本地完整lineage、实例仿射motion、世界plane与3σ clamp是AO合同。没有拷贝Falcor源码表达，不提升整SVGF adoption |
| 现有EEngine `primary_surface_motion`、Instance ABI9、NativeSeed camera事务 | 复用Visibility→MeshletWork→Instance previous_from_current与camera→AO pre-Surface Temporal | 同帧NativeSeed Surface输出太晚，绝不循环读。不是相机-only动态支持；affine准确、无previous vertices形变拒绝。Native/SSSR/FSR3公式未改 |

PBRT真实源码与LICENSE、Falcor两个stage及许可均在本轮核对，下载原件/hash留`.local/xegtao-v31-sources`。CPU独立序列/Main和真实新生产GPU消费、history拒绝、生命周期已跑；物理真值/跨GPU资格未跑，不宣称这些完成。详细原失败/性能/质量限制只读[V3执行](../implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md)。


<a id="prepared-checkpoint-local"></a>
## 2026-11-05 Offline preparation checkpoint（Local工程修复）

`offline-geometry-checkpoint.mjs`、`compile-offline-geometry.mjs::{prepareOfflineGeometry,assembleOfflineGeometry}` 和 `AssetCompilerStore.actionMetadata` 是本地阶段衔接；直接复用现有source snapshot、内容寻址receipt及Native `CookedGeometryDomain.cpp::DomainReader`只读入口→`--domain-list`→prototype pack→`compileAssetRelease`→独立WASM/resident全页验证。Native canonical/LOD/Query/编码算法与现有固定revision/license保持原有边界；没有另选或简化几何算法，也没有新外部代码复制或adoption晋级。适配仅为完整source/tool/task绑定的checkpoint、按consumer验证LOD、同CAS只读hard link和分阶段进度；canonical payload无组装consumer。source失效、错recipe、缺任务、腐败LOD、capacity、abort/retry与最终leaf/placement覆盖保留。具体失败、20项targeted验证及后续全场阶段见[执行§25](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#prepared-assembly-repair)。

11:53续跑补充：独立prototype级并发是本地调度glue，仍直接调用同一个固定Native `WritePack`与全部校验，没有改其Zstd/pages/Query算法或内部worker语义。`offline-assembly-scheduler.mjs`拥有预留上限、取消排空和有界pilot；最终产品merge/publish仍在既有compiler owner。真实并发和串行pack字节一致通过；完整Zorah结论仅按[执行§25](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#prepared-assembly-repair)的实际阶段记录。


<a id="offline-parallel-publication-local"></a>
## 2026-11-05 Offline发布与校验并行（Local）

本轮直接复用固定Native OEGPACK5/Query4/Exact payload、原CAS SHA/receipt和现有Material/Instance/ReleaseLocator ABI；没有新增外部算法或更换其既有revision/license。改动属于本地I/O/调度glue。compile-asset-release::pack页范围→AssetCompilerStore::{admitPackedSource,registerSlice,blobSource}→asset-package-planner shard stream→offline-release-verifier；保留完整parent hash、实际slice length/SHA、shard所有权/整文件hash、全部typed依赖和root原子发布，只删除中间逐页文件往返及重复扫描。

2026-11-09分片容量纠正仍为Local工程集成：`package-access-units::packAssetAccessUnits`区分正常16MiB目标与原64MiB硬界，超目标unit独占shard，绝不重编码或修改产品身份；`offline-assembled-geometry::readAssembledOfflineGeometry`用既有source index、checkpoint认证、prototype merge与placement算法恢复完整pipeline，`cohortOfflineGeometry`与fresh producer共享同一分组。没有新增上游算法、revision/license或adoption声明；原完整pack/block/shard/Query/源覆盖验证保留，真实续跑状态见既有执行§26.2。

同日完整场景运行接线：`loadAssetRelease`将自身已有CPU描述准入预算经`ModelContentSource.geometryMetadataBytes`传给`ReusableGeometryProducts`，替换离线产品上错误叠加的固定32MiB检查；借用同一已捕获descriptor/analysis，不新增解码器、复制、GPU owner或降质路径。普通独立Model未配置时默认容量不变。属于Local生命周期/容量glue，meshoptimizer/NVIDIA算法及revision/license不变；真实Worker边界/失败退休检查与完整场景测量分开记录。

同轮 **Local容量/反馈集成**：`GeometryProductResidencyProfile`显式descriptor容量→唯一`GeometryProductBytePool`/`ResidentClusterHeap`→已有device metadata ledger，记录实际used/失败domain，失败创建回滚banks和reservation。完整场景的resident usage超过一窗时，`GeometryPageStreamingRuntime::consumeCompleted`只在`GeometryDemandSnapshot::acknowledge`确认整份冻结观察后推进certificate；中间usage窗保留旧完整证明，miss/epoch/error立即失效，`SceneRefinement`仍要求两份独立完整观察。没有改compaction WGSL或省略窗口/usage/最后consumer fence，不是NVIDIA新算法port。真实NVIDIA Turing三页/单record窗口GPU compaction→map→certificate/miss撤销验证及直接合同由本轮执行记录承接；不据此提升完整场景性能/画质资格。

原verify-offline-scene的WASM decode→Query verify→resident属性→source primitive唯一性/完整性→placement stable IDs与实例总量，分别映射到offline-geometry-verifier、offline-geometry-worker-pool和唯一主线程汇总；独立产品拥有独立leafCoverage，无共享coverage竞争。asset-size-geometry::inspectGeometryPack原算法直接复用，经offline-geometry-inspector的有界range reader并行执行，全部numeric统计/remarks按原产品顺序合并。没有省略分支、降精度或用便宜检查代替decode。test-only offline-verifier-oracle保留原串行完整检查作为调度回归oracle，不作为生产fallback；原单文件SHA256为 f381fb0fa439f9b46cb1adfce6a506a6f6d24567d72c3c686142cba0ac5bf432。

适配：最多13CPU workers、4路发布I/O、每worker最多128MiB/4MiB窗口、失效/异常时取消并排空；既有group/prototype/placement算法抽到offline-geometry-products供producer与发布恢复共同使用。格式/BlockID/逻辑产品与物理发布结果的小输入字节一致通过；完整Zorah发布与全页验证已于2026-11-06完成；没有同条件基线，不声明净提速。来源状态仍为Local集成，不晋级上游adoption，见[执行§26](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#offline-parallel-publication-execution)。

## 2026-11-06 Zorah 视角流式运行时修复（Local）

Local 工程集成：`loadAssetRelease.ts` 的离散块激活/逐块退休直接复用本仓库 AssetRelease.readMany、认证链、Model/InstanceSet 和引用计数；`ScenePublication.ts` / `RendererCore.ts` / `GpuRenderWorld.ts` 复用既有 staged publication、稀疏 reconcile 与提交/退休栅栏。新增的是有界目录 LRU、示例可见工作集/预取顺序及协作 CPU 构建，不复制外部算法，无新的 upstream revision/license 或 adoption 声明。原 Geometry/Query/LOD/压缩/页调度算法与其来源许可保持原账本。范围与未运行的 GPU/性能验证见[运行时执行第17节](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md#17-zorah-运行时流式流程修复2026-11-06)。

<a id="geometry-reconstruction-20261106"></a>

2026-11-07全链审查后的接线纠正：`offline-source-lease`/import索引/依赖cohort队列/跨阶段
Native commit ledger、持久`GeometryPending`实例行、独立appearance profile列、geometry scope、
G-only读取与Query升级、FrameCoordinator取消事务及root恢复工作组映射均为 **Local集成与
WebGPU执行组织**。保留上表/下表的固定meshoptimizer、NVIDIA和OffsetAllocator来源边界，
没有新移植简化器或照搬Vulkan设备地址/mesh shader。root恢复由单invocation改为每实例64
lane分担group，保留完整根和原子区间分配；候选/final、effective祖先闭包和最后fence后复用
没有算法降级。后续Store geometry producer租约/有界工作目录复用与sealed extent消费
不flush无关batch仍为Local事务组织，不是上游算法移植。集中GPU cut、生命周期、
main/shadow和exact Query/GI已通过；现有358M/11GB包五机位实际运行、卸载和独立
原始glTF深度对照完成，GPU光栅成本和覆盖差异明确保留在执行计划。未达到大场景
性能/参考画质资格，不据此提升完整renderer adoption或宣称同原生示例性能。

2026-11-07三样本修订：固定meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`（MIT）`demo/clusterlod.h`，本地已锁定副本`engine/tools/asset-core/vendor/meshoptimizer/clusterlod.h`。直接复用`boundaryArea/dilateBorders`完整阶段、接受拒绝区间、miter限制、position传播与bounds扩张，双面proxy来自[作者文章](https://zeux.io/2026/09/30/billions-of-triangles-redux/)。本地适配为`GeometryCooker.cpp::CookDomain/ClodOutput::Append/SerializeGroup`回调快照；Canonical/GLTF/WebABI10显式接触约束；exact叶不变、移动coarse的Query4源顶点对应无效。未移植sloppy替代、未给所有材质开启dilation、未重新计算法线。相较上游增加跨材质和空间切边硬约束，故不声称与demo输出完全相同。Store原位封存、计算/输出信用与内存账本为Local工程代码。新资格以本轮执行记录实际验证为准。
## 2026-11-06 Geometry 离线与运行时统一重构：来源研究与拟采用

历史阶段：2026-11-07已进入实施与集中小资产验证，尚无整模块性能/图像参考质量资格。当时目标与结果见[历史设计](../design/eengine-geometry-cook-runtime-reconstruction-2026-11.md) / [历史执行记录](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)；未来目标由本页后续“虚拟几何四项重构”条目指向新 authority。文章 [Billions of triangles redux](https://zeux.io/2026/09/30/billions-of-triangles-redux/)用于解释误差、属性、覆盖和压缩，作者机器的离线时间不作为本机承诺。

| 固定来源 / license / 具体源入口 | 本地映射与采用方式 | 保留、差异和未覆盖项 |
|---|---|---|
| [meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT；`demo/clusterlod.h::{clodBuild,clodBuildHierarchy,clodLocalIndices}`，内部 `partition/lockBoundary/simplify/boundsMerge` | **直接复用固定内核**，替换 native 本地 DAG 与 web-cook 的长期双内核；本地输入域/产品/Query 接入 | 保真 Lock、属性保护、累计 bounds/error、终止/空输出、完整 refine 与全部 terminal。显式光栅 profile：ErrorClamped/Permissive/PreserveFolds、merge1/add0、Sloppy与dilation关闭；不是上游全默认。存活的 leaf occurrence/source vertex/Query4 由本地紧凑产品接入；当前未输出且无消费者的六域/lineage退休，不为它扩 collapse 回调。 |
| [vk_lod_clusters](https://github.com/nvpro-samples/vk_lod_clusters/tree/20352f04a5bce46938ca63871c1389b0fac921fa)，`20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0（衍生 meshopt 文件保 MIT）；`scene_cluster_lod.cpp::buildGeometryLod/storeGroup`；`scene_streaming.cpp::cmdBeginFrame/handleCompletedRequest/cmdPreTraversal/cmdEndFrame`；`stream_update_scene.comp.glsl::main` | **参考组织与拟语义适配**：持久场景、bootstrap、request/storage/update/resident、局部地址补丁、完成后回收 | 不复制 Vulkan/CLAS/设备地址框架；用 u32 bank/offset/generation 和本地统一 submit；persistent 粗层纳入本地总预算。其主要 RAM→VRAM 边界不覆盖 HTTP/磁盘/Worker。NVIDIA clusterlod 副本增加人工 terminal group，拟采用上游原版多 roots 而非该增补。 |
| 同 NVIDIA pin；`traversal_init.comp.glsl` / `traversal_run.comp.glsl` / `traversal_run_groups.comp.glsl`、`streaming.glsl` / `stream_agefilter_groups.comp.glsl` | **参考并拟采用互补 predicate**：node/group 阶段、owner 与 generating group 反向条件、missing-page 保 coarse、request 去重/usage | WebGPU multi-pass；拒绝 persistent poll、u64 atomic 地址时间复用与固定 subgroup 假设。本地 physical/effective 分离、祖先 pins/叶端退休、实例候选事务与独立 root 恢复不是 donor 已证明能力；最终 cut 必须先于 raster，均需新生产 oracle。 |
| 同 NVIDIA pin；`scene_cluster_compression.cpp::{compressGroupTriangles,decompressGroupTriangles,compressGroup,decompressGroup}`；meshoptimizer 同 pin 的 meshlet codec | **参考** CPU 解码和上传分离、scratch 复用；本轮沿用 OEGPACK5/G4/Query4 现有 block decoder，默认新输出 Raw/Zstd9 | 不新增 meshlet codec 产品格式，不把现有 stride4 vertex codec 称 meshlet codec；不移植额外位置/UV量化。现有属性 oct16/half/unorm8 的精度仍独立验证；布局/压缩可 repack，简化/profile 改变需 recook。 |
| [nanite-webgpu](https://github.com/Scthe/nanite-webgpu/tree/b9cd33f65bb3cdba0464717e0fa621d330d2116f)，`b9cd33f65bb3cdba0464717e0fa621d330d2116f`，MIT；`cullMeshletsPass.wgsl.ts`、`drawnMeshletsBuffer.ts`、`rasterizeSwPass.wgsl.ts` | **仅对照研究** WebGPU cull/indirect/布局，不作完整替代 | 拒绝全 leaf meshlet×instance 预分配、16-bit depth/压缩normal软件光栅与 billboard 替代生产几何；重复实例三角形数量不代表本包独特几何驻留能力。 |

Local original：磁盘 Range/Worker 有界流水线、增量世界与材质事务、有效驻留依赖闭包、R/M/F 完整候选溢出处理、consumer epoch 合并、WebGPU映射/abort/fence/device 生命周期。保留既有 Zstd `f8745da6ff1ad1e7bab384bd1f9d742439278e99`（BSD-3-Clause）和 OffsetAllocator `3610a7377088b1e8c8f1525f458c96038a4e6fc0`（MIT）依赖/移植，原 notice 和既有采用边界不变。集中验证先用仓库小资产，不自动跑完整 Zorah；旧来源及原失败记录保持原状态。

2026-11-07实际映射：meshoptimizer原版头以SHA锁定在`asset-core/vendor/meshoptimizer/clusterlod.h`；`GeometryCooker.cpp::CookGeometryAssetV4/ClodOutput::Append/BuildHierarchy`调用`clodBuild/clodBuildHierarchy/clodLocalIndices`，共享`WebGeometryCookerAbi.cpp` Native/portable-single/isolated-pthreads生产内核。C++ ABI oracle已证明leaf数值、seam/terminal、two-phase、windowed字节一致；真实GPU普通Mesh已消费该producer。这里只确认具体内核直接复用与本地profile，不提升为完整meshoptimizer demo或NVIDIA renderer移植。

NVIDIA仍是Reference：本地`GeometryGroupReadiness/VirtualGeometryResidency`承担physical/effective祖先闭包与退休；`virtual_geometry_work.ts`承担candidate→失败实例→独立root恢复→final cut；`GeometryDemandSnapshot/GeometryPageScheduler`承担WebGPU多pass feedback与HTTP/Worker/ready/upload信用。`gpu-geometry-twelfth.json`通过主/阴影及两实例overflow完整root覆盖，`gpu-source-second.json`通过100k共享成员与多Scene/dirty transform/卸载重载，`gpu-cornell-third.json`通过新离线包自动加载与native HDR。并非NVIDIA分支忠实移植资格，不继承其Vulkan性能。

Local glue追加：独立asset材质域编号规范化保证分窗不影响产品ID；64独立domain/32MiB有界物理产品与每Model最多8域分离；LOD producer/assembler分开核工具身份；顺序publication spool为逐Blob SHA验证输入而非CAS回执。`gpu-cornell-query-first.json`已通过真实exact Query/GI，`gpu-lifecycle-sixth.json`通过abort/retry/late withdrawal/device loss/GLB Worker；device恢复使用CPU身份与当前成员重新准备，不重放GPU句柄。以上均不新增第三方算法或降低验证。必要固定税、未取得的HDR图像参考与大场景成本资格见唯一执行计划，不以小资产通过宣称十亿级性能。

2026-11-07消费者补全：冷图准备保持未变图身份；TextureResidency按publication incarnation释放精确tuple，native Query保留slot/generation对应分配。`gpu-native-production-tenth.json`与`gpu-native-multi-fifth.json`通过真实Mesh/Product的native材质/alpha/normal/near/HZB恢复、growth abort/commit、Temporal和device生命周期；这是本地集成正确性证据，不升级成NVIDIA完整算法移植。`gpu-dungeon-1080-third.json`仅为32帧小资产CPU编码/GPU scope成本，不是大场景性能或完整源图像质量资格。

2026-11-07实测后闭包追加：`virtual_geometry_work.ts::compact_virtual_geometry_transaction`的失败路径prefix忠实复用本仓库`meshlet_work_compaction.ts::PORTABLE_COMPACT`的64线程inclusive scan/barrier方式，正常帧改为indexed copy；没有依赖固定wave。零粗层/非零细层与两实例overflow由`.local/geometry-reconstruction-final-20261107-03/gpu-cut-final.json`真实hardware GPU验证。segment/commit/extent、`WorldModelDirectory.patch`、Scene/source稀疏undo与asset root引用/隐藏activation/退休等待均为Local工程集成，不声称来自NVIDIA。原meshoptimizer MIT pin、Zstd BSD-3-Clause pin和OffsetAllocator MIT pin保持上表版本，不新增第三方算法。

图像链继续直接调用既有固定libavif `1aadfad932c98c069a1204261b1856f81f3bc199`（BSD-2-Clause）`apps/avifenc.c`及AOM `3b624af45b86646a20b11a9ff803aeae588cdee6`（BSD-2-Clause与PATENTS）native encoder，保留PNG导入/RGB→YUV、配置/AddImage/Finish，未采用新raw RGBA glue。新持久image worker、无操作mips blob引用仅改变本地调度/存储；源ICC/orientation、normal/exact-alpha语义不变。实际完整cook、最终恢复与数据口径见唯一执行计划。`gpu-query-final.json`证明exact Query/GI；`gpu-lifecycle-closed.json`证明最终source的abort/retry/late withdrawal/多Scene/device恢复/GLB；之前原失败保留，不追认为通过，也不将小资产成本提升为十亿规模资格。


### 2026-11-07 Geometry GPU execution cost closure

Reference remains NVIDIA `vk_lod_clusters` revision
`20352f04a5bce46938ca63871c1389b0fac921fa` (Apache-2.0):
`shaders/traversal_run_groups.comp.glsl::main` and
`shaders/traversal.glsl::queryClusterWasVisible` supply the
cluster visibility + complementary generating-group LOD organization;
`shaders/render_raster_clusters.mesh.glsl::main` supplies the unique-vertex preparation
execution principle. EEngine implements conservative affine AABB plane tests and
portable workgroup prefix in `virtual_geometry_work.ts`, with a 40B frame work descriptor
(bank/address/format/counts) consumed by main/recovery/MASK/Surface/transparent/VSM through
`geometry_source_decode.ts`. Metadata validation stays at immutable page publication;
exact Query keeps its independent source directory and checked page decode.

Local engineering, not a faithful Vulkan mesh-shader port: bounded u32 atomicAdd ticket
+ atomicMax contiguous-prefix publication, successful-task-only vertex dispatch, scene
membership cache eligibility versus asset pins, and existing device-page LRU/fences.
No fixed subgroup, u64 atomic, device address, private frame submit, reduced depth/normal
precision or screen-size geometry rejection. meshoptimizer MIT pin and G4/Query4/OEGPACK5
products remain unchanged. Fresh correctness/performance results belong to the existing
[historical execution record](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md).

<a id="virtual-geometry-reconstruction-20261107"></a>
## 2026-11-08 虚拟几何四项重构：实际来源映射与证据边界

目标与实施分别见[新设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md)和[新执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md#7-2026-11-08-实施与集中验证记录)。新的 producer/产品/生产 consumers 已切换，小模型取得独立 CPU/GPU 与实际 Renderer 证据；358M离线及独立发布验证已完成，运行成本与画面对照尚未完成。上面的40B work/partial arena/root-overflow记录保留其历史时点，不代表仍存活的生产 owner；本节不声明完整NVIDIA移植或大场景性能、画质达标。

| 固定来源与 license | 具体阶段 → 新本地 owner/产品 | 方式与边界 |
| --- | --- | --- |
| meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT | `demo/clusterlod.h::{clodBuild,clodBuildHierarchy,clodLocalIndices,clusterize,partition,lockBoundary,simplify,boundsMerge,boundaryArea,dilateBorders}` → shared Native/WASM cooker → G5/Q5 | 继续直接复用固定内核。保 WithAttributes/ErrorClamped、必要边界锁、完整 terminal/empty/stuck、显式 foliage；本地 callback 分开 donor metric、实际 Render bbox、Query closure。属性来源/Protect/Lock 与128v/128t/group16/partition_sort 是明确本地 profile，不称上游全默认 |
| 同 meshoptimizer pin，MIT；同 NVIDIA pin 下 `scene_cluster_compression.cpp::{compressGroupTriangles,decompressGroupTriangles,decompressGroup}` | `src/meshletcodec.cpp::meshopt_encodeMeshlet/meshopt_decodeMeshlet` → OEGPACK6 transport → Worker解码/认证 → resident payload | 直接复用 codec，staging组织为参考；不把旧codec2当meshlet codec，不引入新有损position/UV量化。保Zstd固定依赖/notice；Native/Web共用页decoder |
| 同 meshoptimizer pin，MIT | `src/indexgenerator.cpp::meshopt_generateProvokingIndexBuffer` → 无 primitive-index 能力档 page-ready draw topology/reorder → 同一 indexed packet | 直接调用Native/WASM内核，保valence/rotation、唯一首角、非首角remap、V+T上界。GPU只按存活mask compact alias；`packet-gpu-02.log`与`dungeon-portable-gpu-02.log`覆盖实际flat-first消费。meshlet codec另有inverse cyclic rotation sideband，认证前恢复原角点，不伪称codec字节原样往返 |
| NVIDIA vk_lod_clusters `20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0（衍生 meshopt MIT） | `src/scene_cluster_lod.cpp::{storeGroup,buildGeometryLod}`、`scene_gltf.cpp` 属性 bits → 三范围和 authored/generated 输入合同 | Reference/语义适配；不采用其副本人工 terminal group 代替完整 roots，不抄 RT/CLAS profile |
| 同 NVIDIA pin | `traversal_run.comp.glsl::{processSubTask,processAllSubTasks}`、`traversal_run_groups.comp.glsl::main`、`traversal_reject_clusters.comp.glsl::main`、`traversal.glsl::{queryWasVisible,queryClusterWasVisible,rasterBinning,testForTraversal}` → `ViewGeometryExecution`与`view_geometry_selection.ts`的层次选择/ref/reject/recovery | Reference与本地WebGPU集成，保两遍预测/恢复、互补SSE、缺页粗层和冻结snapshot；有限工作域分批，不移植u64 atomic/设备地址/persistent poll/固定wave。独立source硬件光栅`coverage-gpu-06.log`含非零恢复；不称Vulkan调度内核的忠实逐指令移植 |
| 同 NVIDIA pin | `render_raster_clusters.mesh.glsl`、`renderer_raster_clusters_lod.cpp` → bounded compute/indexed packet | 参考 unique vertex/实际 count；packet、ABI5两u32key、容量证书与分批为 Local 原创集成，不继承 mesh shader 片上成本；SW shading/atomic64 路径未采用 |
| 同 NVIDIA pin | `docs/streaming.md`、`scene_streaming.cpp`、`stream_update_scene.comp.glsl`、`stream_agefilter_groups.comp.glsl` → device residency request/usage/map/fence | Reference；本地补 HTTP/HDD/Worker/lease/背压、group bundle 原子就绪，粗层纳入总账。Loader 仍无长期 GPU ownership |

文章 [Billions of triangles redux](https://zeux.io/2026/09/30/billions-of-triangles-redux/)沿用全文研究结论，区分源压缩、clustered LOD、属性误差/驻留、foliage覆盖、transport和解码消费；作者机器时间不是本机目标证据。nanite-webgpu `b9cd33f65bb3cdba0464717e0fa621d330d2116f`（MIT）仍仅作 WebGPU 对照，不采用其容量/精度/impostor 语义。

Local新机制：`ResidentClusterHeap`的80B descriptor、8B View ref、ABI5 `rg32uint` key、`GeometryTraversalBounds`增量容量证书、`ViewGeometryExecution`完整分批与两遍恢复、单owner packet、Native保留内存/输出信用和全部consumer事务。小模型对应真实证据见执行第7.3节；当前缓存提交长等待、358M成本与质量、通用BLEND缺口及未完成的退休oracle迁移仍明确保留，不能据已有通过提升未覆盖资格。

### 2026-11-08 发布 I/O 重构：Reference 与 Local 的边界

本轮重新阅读全文 [Billions of triangles redux](https://zeux.io/2026/09/30/billions-of-triangles-redux/)，并核读 NVIDIA `vk_lod_clusters` 固定 `20352f04a5bce46938ca63871c1389b0fac921fa`（Apache-2.0）：

- [`src/scene_cache.cpp::Scene::saveCache`](https://github.com/nvpro-samples/vk_lod_clusters/blob/20352f04a5bce46938ca63871c1389b0fac921fa/src/scene_cache.cpp#L300) 先计算geometry extents、创建一个映射文件，再`parallel_batches`调用`storeCached`写各几何区域；参考大块布局与预先确定extent，未移植内存映射或文件格式。
- 同文件[`Scene::saveProcessingOnly`](https://github.com/nvpro-samples/vk_lod_clusters/blob/20352f04a5bce46938ca63871c1389b0fac921fa/src/scene_cache.cpp#L466) 有明确single-threaded writing注释、互斥append和每几何`fflush`。不能把上游概括为所有写入都并行，也不能把`fflush`说成文件持久化sync。
- `src/scene_cluster_lod.cpp::storeGroup`直接组织运行时group，geometry维度并行，`buildGeometryLod`结束trim thread arena。沿用既有cooker来源映射；此次不改LOD/codec，不把源压缩或并行简化的收益计入发布搬运。

`offline-package-io.mjs::{prepare,write,close}` → `asset-package-planner` → compile/repack/compose统一production发布，是 **Local工程集成**：物理范围合并、16句柄LRU、4MiB scratch、两片staging、单writer、双有界durability cohort、失败排空；不是NVIDIA内核或原子发布算法的忠实移植。Node24内置fs/promises和crypto直接复用，无新依赖。完整blob/shard哈希、locator校验、独立verifier、唯一root提交保留，metadata/root文件sync补齐；Windows目录掉电持久性不作保证。已有产品发布验证不构成上游完整adoption、cook提速或runtime性能资格；结果归现有执行记录第7.5节。


### 2026-11-08 虚拟几何性能纠正的来源边界

沿用同一[设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md)与[执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。本轮重新读取[核心文章](https://zeux.io/2026/09/30/billions-of-triangles-redux/)全文、附录与脚注；原始glTF压缩、LOD/属性误差、foliage、meshlet transport和作者CPU时间分开解释。来源不证明本机性能。

| 来源与固定身份 | 本地映射 | 采用边界 |
| --- | --- | --- |
| meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT，`demo/clusterlod.h::{clodBuild,clodBuildHierarchy,clodLocalIndices,partition,lockBoundary,simplify,boundsMerge}` | `GeometryCooker.cpp`；Native与ABI11 portable/pthreads WASM；G5/Q5 → residency/Query | 继续直接依赖同一已验hash的vendor内核。普通开放轮廓交给donor边界collapse；本地SourceLocks保空间切边、真实contact、非流形、方向冲突与tangent handedness。保0.5 normal软权重、authored Protect、ErrorClamped/merge1/add0、PreserveFolds及关闭sloppy。不是降低属性权重的新算法。内部metric支持只修序列化后child包含的向外舍入，互补group metric相同。 |
| 同meshoptimizer，`boundaryArea/dilateBorders`；`src/indexgenerator.cpp::meshopt_generateProvokingIndexBuffer`；`src/meshletcodec.cpp` | clod callback快照、page-ready provoking topology、Worker meshlet codec | 继续直接复用完整阶段；dilation只对双面proxy，exact叶不移动。provoking的首T alias/rotation/reorder保留，runtime indexed pulling从resident alias恢复localVertex。codec和属性精度未改。 |
| NVIDIA `vk_lod_clusters` `20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0，`traversal_run.comp.glsl::{processSubTask,processAllSubTasks,main_multipass}`，`traversal_run_groups.comp.glsl::main`，`traversal_reject_clusters.comp.glsl::{queryIsVisible,main}` | `view_geometry_selection.ts`、`GeometryTraversalPlan`、`ViewGeometryExecution` | Reference/本地WebGPU执行适配。保互补metric、缺页保粗、previous拒绝frontier/mask、逐cluster current-HZB、冻结snapshot。节点64任务prefix reserve、8group/64lane cluster tile、有界ping-pong rounds是本地表达；不移植u64地址原子、persistent轮询或固定subgroup。额外reject容量不足时先保首遍，不沿用超capacity静默丢工作。未采用最小投影面积剔除，不宣称NVIDIA完整profile逐指令移植。 |
| 同NVIDIA，`render_raster_clusters.mesh.glsl::main` | resident indexed VS 与 indexed packet | 仅参考。mesh shader片上输出无法等价变成全局clip/owner后称免费。本地撤回全量顶点输出，保12B/T index及能力档4B/T primitive映射；硬件vertex cache/VS吞吐仍需本项目GPU实测。 |
| 同NVIDIA，`src/meshopt_clusterlod.h`人工terminal分支、`scene_cluster_lod.cpp::{storeGroup,buildGeometryLod}` | 多terminal根覆盖验证与producer身份 | Reference，不复制人工末级单cluster；其从最后stuck组取一个cluster以满足sample单cluster根约束，不能当EEngine完整bootstrap覆盖证明。本地所有真实terminal保留。 |
| 同NVIDIA，`scene_streaming.cpp::{cmdBeginFrame,handleCompletedRequest,cmdPreTraversal,cmdEndFrame}`、`docs/streaming.md`；`scene_cache.cpp::{saveCache,saveProcessingOnly}` | 既有publication/fence owner；`OfflinePackageIO`、NativeCookerPool、CAS/assembly | Reference。保先payload后地址/ready、最后reader完成后退休。本地还需HDD/HTTP→Worker→GPU、完整粗层总账与原子发布；不能照搬RAM→VRAM地址表。既有大块prepare/write/durability流水线继续使用，本轮修idle heap复用，增加真实Native user/kernel CPU收据；不复制Vulkan封装或mmap格式。 |

上述来源固定副本与license已核读。采用/验证状态只随本轮执行记录的实际CPU、GPU、发布和同场景结果更新；已有源覆盖失败、尚未运行项和60FPS目标不由此条提升为通过。

本轮后续基于实测固定税的 Local 修正：`GeometryTraversalBounds` 用 effective groups 与第一缺页 refine frontier 的空间祖先/兄弟证明同时队列峰值；初始32768任务/131072 refs档实测后，最终按immutable需求选择最多131072任务/1048576 refs，最坏新增11.5MiB控制容量，有界拆批与几何scratch预算保持。metric error/sphere逐边单调已证明时可用完整asset的互补DAG上界，否则保完整effective cluster和；这是容量证明选择，不是第二renderer路径。冻结bitset与activate/rollback同属当前readiness owner，不从CPU相机选择或本帧readback生成。`ViewGeometryExecution` 保留count/prefix/emit/finalize独立阶段，实测较慢的同pass合并候选已撤回；空包由完整零draw record与GPU非空gate表示，窗口拷贝按真实count作有界步进。这些是本地容量/编码适配，不冒称donor kernel移植；其新增bitset/检查与残余预编码空draw成本归现有设计和执行记录。

转向CPU采样发现的 `GpuNativeMaterialScene` candidate内Surface descriptor去重、`GpuNativeMaterialPublication` unique descriptor preflight/acquire、Canonical已有mutation generation与Texture独立witness复用、不可变graph output identity复用，均为Local工程修正。没有移植新的材质算法、改变native evaluator/属性数学或添加GPU closure history；来源adoption不因此提升。参数、binding、generation、abort/retry与query fence仍归既有publication owner，实测收益与保留的失败归当前执行记录。

2026-11-08 后续纠正继续直接使用同 revision/MIT 的 `demo/clusterlod.h::clodBuild/simplify/dilateBorders`，vendor 字节未修改。`simplify_error_merge_additive=1` 是现有 upstream profile 配置；`GeometryCooker.cpp` 对 output callback 在 dilation 前报告的 transition 补计实际源索引位移并恢复 DAG error 单调，是 Local 产品适配，不冒称 donor 已提供精确 silhouette/Hausdorff 保证。`hierarchy_lod.ts` 对实际投影 Jacobian 的像素界、`GeometryTraversalFrustum` 的完整 Render-envelope 零输出容量证书、Worker directory LRU/byte admission、跨 publication index allocation lease 都是 Local，保留现有唯一 producer/consumer 和最后 reader fence。来源算法步骤与边界未删除；新增 CPU/GPU 证据与未覆盖范围归当前执行记录，不以 source adoption 宣称性能或画质达标。

### 2026-11-08 后续容量证明的本地范围

`GeometryTraversalFrustum.ts` 的当前投影误差上界只给 CPU 预编码的容量证书减去已证明不可能输出的节点；全部正常 GPU root/LOD/demand/HZB 仍执行。该上界要覆盖 `hierarchy_lod.ts` 的实际保守表达式，不能只覆盖真实导数而忽略 shader 本身的保守余量。移动时有界广度优先、公平分摊；稳定视图后在普通帧继续细化容量证明，每帧最多16384节点、每实例4096，变化/abort后全部失效。此处属于 Local 编码优化，不称 NVIDIA traversal 移植，也不是 CPU visible/cut owner。独立有限 source 位移和真实 GPU shader 阈值对照验证其不低估；预编码空 indirect/render pass 的剩余固定税仍须实际测量。

2026-11-08 移动/残差续修：meshoptimizer pin、MIT、`clodBuild/simplify/dilateBorders` 字节不变；本地补计从“source净位移+单调max”改为实际 fine/coarse snapshot 的逐次位移及 DAG 累计。新增 `GeometryCoverageError.h::DistanceSquared` **Adapt** [three.js Triangle.js::closestPointToPoint](https://github.com/mrdoob/three.js/blob/0af9729d0c143a86a1d725d6e2c3ad83301f3f34/src/math/Triangle.js)（r180 commit `0af9729d0c143a86a1d725d6e2c3ad83301f3f34`，MIT，许可保留在 header）。保留七个 Voronoi region 分支；用 double 标量表达，退化/极细目标以边距离保守处理。median BVH、同一凸三角形的连续上界/有限细分、沿 clod DAG 的 directed coverage 累计是 **Local** 数学与产品集成，不声称 three.js 或 meshoptimizer 原生提供这个算法。只消费既有双面 snapshots；不改源叶、属性、拓扑编码、Exact Query、Render bounds 或必要简化步骤。Native/WASM 共用唯一 kernel，recipe v7；主/恢复/独立 light-view 的两端都消费同一序列化 metric。该界不是 symmetric Hausdorff 或完整材质画质资格。CPU proof scratch/view projection 复用、material upload slot-run 合并也是 Local 工程优化；GPU cut、readiness、ABI5 和 fence owner 不变。

同包实测否决 `clodConfig::simplify_regularize=true` 双面候选：实际盆栽placement的远缺失7→1，但total missing397→484、三角形117489→152619，不能提供离散coverage保证且成本明显，生产恢复原donor配置/v7，不提升为Adopt。剩余actual-triangle readback表明小于2px连续几何距离仍可能没有邻域像素中心命中；不再把光栅采样残差称HZB误拒或错误distance metric，亦未通过扩大容差/隐藏像素宣称画质通过。CPU移动容量证明零节点、稳定后细化、完整forest直接入队与bounded纯材质编码memo为Local成本纠正，证据/限制归执行记录。
Local original：磁盘 Range/Worker 有界流水线、增量世界与材质事务、完整候选溢出处理、consumer epoch 合并、WebGPU映射/abort/fence/device 生命周期。上述本地方案尚无新 oracle/真实生产 GPU 消费证据；实施后才逐项更新 Adopt/Adapt 与未覆盖列表。旧来源及原失败记录保持原状态。


## 2026-11-07 — Transparency × Environment M1 环境成像

本轮不是新增完整外部算法采用。固定来源/许可沿既有Takram `b012ad06d858fc035d88aacfd73f092f93c994e4`与仓库`tools/atmosphere-port/upstream/atmosphere/LICENSE`的MIT/Bruneton BSD；Filament GGX/DFG与AMD FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` MIT保留原NOTICE与采用范围。

| 来源阶段 | 本地owner→产品→消费者 | 模式/差异 |
| --- | --- | --- |
| 既有Takram/Bruneton LUT、`atmosphere_sky_transport/atmosphere_to_point` | `PhysicalEnvironmentRuntime`→LUT/scoped IBL；`EnvironmentResolvePass`→FinalHDR→FSR/Post；`sssr_intersect`→hit段辐射→原SSSR filtering | Reuse existing local kernels；无LUT/多散射简化。Rec.709 optical→Rec.2020正确传输是Local math integration；SSSR不复用camera光程 |
| Takram SunNode/getSolarLuminance，既有`sun.ts` | `atmosphereSunWgsl(true)`→唯一Resolve太阳盘 | Adapt：fragment fwidth改为同2×2pixel quad的显式chord差分；保angular radius、向内smoothstep、太阳photometry、sky transmission。原11case真实GPU pixel oracle沿原容差通过 |
| 既有Filament GGX/DFG和native oct采样 | `PhysicalSkyIblResources.record`→每View不可变selection；Surface/SSSR/可选GI | Reuse既有128²/8mip/diffuse/GGX采样；精确anchor与四scope同batch/LRU/DFG device共享是Local ownership，未降低卷积样本。authored保原owner |
| 既有AMD FSR/SSSR与native sky motion | Seed→final mask/独立T&C→FSR，真实hit空气段→SSSR | Reuse既有阶段；增加T&C参数与air specialization，M1无介质新增贡献T&C=0。未改VNDF/trace/history/filter/locks算法 |

source/time选择、immutable snapshot、多scope/admission、commit/abort/fence、zero-geometry FrameGraph specialization与一次Resolve是Local integration；没有从成熟项目虚称移植这些宿主结构。CPU合同、独立GPU光学/太阳oracle、IBL production消费与双View真实Renderer/recovery已执行；详细原失败、数值/画面范围和尚未运行的最终性能资格只读[执行计划M1](../implementation/transparency-environment-execution-plan.md#2026-11-07--m1-实施结果)。M2～M5的来源映射仍属未来设计，不在本账本提升adoption。


## 2026-11-07 — Transparency M2 局部移植与本地集成

**本轮画质复核修订**：纯WBOIT关键高alpha强色失败，生产切为四近层分层+加权远尾（联合设计§5）；下表原weighted来源现在只承担远尾数学与历史比对。

| 固定来源 / 原阶段 | 本地owner→产品→consumer | 保留与明确适配 |
| --- | --- | --- |
| DiligentSamples `41fdf49f7a11a2424794f47ae16281a3fef377b7` Apache-2.0；`Tutorial29_OIT/assets/update_oit_layers.psh::main` | `native_transparency` insertion fragment、`NativeTransparency`第一遍→四packed layer buffer→第二遍fragment/Resolve | 保atomicMin carry-chain、empty/exact duplicate停止、K有界；Reverse-Z IEEE高24bit代替linear depth24bit，T8取round；删除低alpha排除阈值，所有非零alpha插入。丢出的layer不输出donor tail count；原fragment下一遍仍全着色并更新Reveal，不漏溢出 |
| 同revision `oit.fxh::PackOITLayer/GetOITLayerTransmittance/GetOITLayerDataOffset` | `NATIVE_LAYERED_OIT_WGSL`→相同pixel-major K4 u32布局与读解码 | 保24+8 packed布局、T解码除255与offset；明确不同的Reverse-Z/round表示。正Reverse-Z保指数仍舍低8mantissa bit |
| 同revision `layered_oit_blend.psh::main` | native第二遍→Near RGBA16F / Tail RGBA32F / all Reveal R32F→统一Resolve | 保nearer transmission乘积、depth+1比较、premultiplied additive shading。替换donor尾层等权除count为已选论文weight；本地native PBR/air代替示例lighting；Near.a存贡献和，最终coverage归一化为Local adaptation |
| 同revision `attenuate_background.psh::main` 与Tutorial29 C++ blend/pass组织 | `EnvironmentResolvePass`一次合成→FinalHDR/FSR | 保背景透射+近层/远尾颜色关系；改用全fragment FP32 Reveal作最终背景透射与masks（不是量化T乘积）；合并到原唯一Resolve，没有单独背景attenuation全屏pass |

以上为**Adapted algorithm/kernel port**，不是完整donor的忠实复刻。原donor的OPACITY_THRESHOLD、8bit截断、等权tail、只靠量化T衰减均未采用，原因是低alpha总覆盖/重复层亮度与既有HDR要求；规范化公式和误差限制见[最终设计§5](../design/transparency-environment-final-design.md#5-最终选择四近层分层-oit-与加权远尾)。固定原文件及SHA256在`engine/tests/oracle/reference/wboit/sources.json`，Apache许可同目录。真实production FinalHDR vs独立解析source-over、交叉、HDR、低alpha/溢出/同色共面、FSR动态已验证；远尾异色/近共面异色依然近似，未提升精确OIT或全AAA资格。没有上游框架依赖、同帧readback控制或新增submit。

| 固定来源/revision/license、具体阶段 | 实际本地owner→产品→consumer | 保留/差异/验证范围 |
| --- | --- | --- |
| DiligentSamples `41fdf49f7a11a2424794f47ae16281a3fef377b7` Apache-2.0，`Tutorial29_OIT/assets/weighted_blend.psh`、`weighted_resolve.psh`、`src/Tutorial29_OIT.cpp::BS_WeightedBlend/BS_WeightedResolve` | `native_transparency.NATIVE_OIT_TARGETS`→FP32 Accum/Reveal；`EnvironmentResolvePass`→FinalHDR→FSR/Post | **Adapted scoped port**：保additive premultiplied estimator、reveal product、clear0/1、只读深度和一次resolve。Reveal输出R+one-minus-src等价于donor alpha因子；FP32替代FP16/compute合成，A>0零分支替代donor固定1e-5避免低alpha压暗。未采用donor颜色相关weight/ComputeLighting，也非完整Tutorial移植。原文件/Apache许可/哈希见`engine/tests/oracle/reference/wboit/sources.json` |
| McGuire/Bavoil JCGT2013，2014-05-23修订PDF SHA256 `3472477725e1f84e604f0c91e53c03e20b7158a07576aa26f38668189f858c32`，式(6)/(9) | `NATIVE_OIT_WEIGHT_WGSL`→native forward片元→Accumulator/Reveal→唯一Resolve | **Mathematical implementation**，保alpha乘法、camera-space绝对z、米制profile；全局1/3000归一化在比值抵消。论文文档CC BY-ND 3.0不作源码许可，无复制listing。真实GPU vs independent double含1000×1e-4，多层同时输出source-over误差 |
| 既有Filament BRDF/DFG、Takram/Bruneton空气与solar、Castano/Jimenez VSM、LibVT/Wicked采样等本仓库固定来源（见原账） | `nativeSurfaceShadingWgsl`共享纯数学→forward radiance/air；`nativeVisibilityShader`→CXY；VT global feedback→原residency；source AABB→原Local/VSM | **Reuse existing kernels + Local integration**，未减少PBR/Coat/normal-moment/VT tail/overflow/air阶段。fragment反馈仅移除compute mailbox；硬件derivative、发布/分流/fence、geometry activation和FSR coverage事实为本地适配，非虚称donor实现 |

模块对应production GPU消费、局部数值/生命周期通过范围和原失败读[执行记录M2](../implementation/transparency-environment-execution-plan.md#2026-11-07--m2-实施结果)。这不晋升完整AAA画质/Performance Improved。M3实际范围见后续日期化记录；M4～M5仍为未来设计。


### 2026-11-08 · M3 Weather / Cloud / Solar / IBL

固定donor为Takram [three-geospatial b012ad06d858fc035d88aacfd73f092f93c994e4](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)，MIT（Shota Matsuda）；原shader、quality/constants、许可及逐文件SHA256保存于`engine/tests/oracle/reference/clouds/sources.json`。实际noise按同revision的`constants.ts`指向asset revision `45a1c6c1bb9fd38b3680fd120795ff4c32df68ff`；原始shape/detail及decoded weather和hash在`engine/src/render/assets/clouds/sources.json`。该revision的MIT notice进入dist。weather PNG→RGBA为无颜色变换解码；未使用的turbulence资产不参与生产，不能称启用其算法。

| 固定源文件/函数/阶段 | 本地owner→产品→真实consumer | 保留与明确差异 |
| --- | --- | --- |
| `clouds.glsl::shapeAlteringFunction/sampleWeather/getLayerDensity/sampleMedia` | `shaders/clouds.ts::cloud_media`，World静态noise+field→View/solar/IBL/SSSR density | Scoped kernel Adapt：保高度bias/圆顶、coverage remap、shape/detail remap、profile、overlap sigma/weight；Y-up米制局部field替代globe UV，3层代替4通道，平移wind替代donor evolution，去turbulence；mip普通box在load生成。不是完整CloudsEffect/high preset移植 |
| `clouds.frag::phaseFunction/approximateMultipleScattering/marchOpticalDepth/approximateRadianceFromGround/marchClouds` | `cloud_phase/cloud_multiple/cloud_local_tau/cloud_source/cloud_integrate_span`→current optical/prefix、cloud IBL、SSSR hit | 保双HG(.7,-.2,.5)、8octave(.5)、sun2/ground3、100m二次起步及×2、powder(.8,150)、skygradient与解析step；固定midpoint与有界完整分层步长替代jitter/LOD iteration fudge；ground辐照复用当前点近似而非单独地表LUT查询，需列为画质近似；joint air等效系数为Local Original，非donor原样air blending |
| `structuredSampling.glsl`及`shadow.frag`光空间组织，`clouds.frag::readShadowOpticalDepth` | `CloudResources`→3cascade256²、3层×8tau节点→所有太阳consumer | Adapted representation：移植icosahedral方向/权重/固定相位思路；每层16sample完整覆盖；原front/mean/tau/tail和earlystop已删除，因薄云层内点误差失败。8knots替代原线性拟合，FP16、正确双线性tau与cascade transition；保local-offset，不称原BSM忠实采用 |
| `varianceClipping.glsl::clipAABB/varianceClipping`、`cloudsResolve.frag`基础重投影 | `CloudTemporal`→4history textures→唯一Resolve/current optical consumer | Scoped clip内核；完整half-grid current取代Bayer16帧upsample；camera+wind、endpoint/revision/cut/resize/time reversal拒绝；未曝光history无曝光比值；nearest history、gamma1、current权重.15，非Catmull-Rom全profile；demand hit/overflow不混history |
| 已有Takram/Bruneton atmosphere、Filament convolution/GGX/DFG、AMD SSSR/FSR（固定来源见原账） | `PhysicalEnvironmentRuntime/PhysicalSkyIblResources`→10Hz whole publication→Surface/Transparent/SSSR miss/启用GI | Reuse existing local kernels；不重复太阳盘，tick内View capture anchor保持，cut/source/sun/weather立即更新；SSSR hit用自己的反射段，不读FinalHDR；GI只迁移solar/environment bindings，不成为前置 |
| EEngine GPU bounds demand、complete ray pages、optical composition、snapshot/fence/FrameProgram | `CloudDemand/CloudView/PhysicalWeather`→同encoder产品→native fragment/Resolve | Local integration / Original；donor不提供任意透明z与有限页溢出协议。32checkpoint、显式miss完整query、opaque终点复用与GPU最远receiver筛选；无CPU当帧work读回，无独立submit |

通过范围为本次独立解析step/partial、同密度1024步solar/prefix reference、真实Renderer消费及生命周期，见[执行结果](../implementation/transparency-environment-execution-plan.md#2026-11-08--m3-实施与集中验证)。高步数reference共享production density，不是独立donor GLSL→WGSL全数值对照；phase/density尚缺完整独立CPU oracle、低太阳/cascade/全域误差矩阵，不能提升完整忠实算法adoption或AAA/Performance Improved资格。

2026-11-08性能修订仅为**拟适配/未实施**，不覆盖上表当前生产事实或提升adoption：同Takram revision/MIT的`clouds.frag::marchClouds/getCloudsSunSkyIrradiance/phaseFunction`→P1 footprint步长/辐照复用/phase常量；`cloudsResolve.frag::temporalUpscale`与`varianceClipping.glsl`→P2四相位、显式补算与当前透明需求。200m光线内joint-air来自既有Bruneton区间数学的本地Adapt，非donor现成内核；总tau地面查询、稳定太阳版本池、current快照供IBL分帧与原子发布为Local integration。保sun2/ground3/8octave/三层深度节点，未选新的散射拟合LUT或3D光照cache。详细保留项、成本和待验证项见[最终设计§14](../design/transparency-environment-final-design.md#14-m3性能最终修订减少积分工作与重复环境生产2026-11-08)与[执行计划§5.1](../implementation/transparency-environment-execution-plan.md#51-m3性能优化模块待单独授权实施)。


2026-11-08 P1～P3已实际切换：上段“拟适配/未实施”为方案阶段记录，由本条及[执行收口](../implementation/transparency-environment-execution-plan.md#2026-11-08--p1p3实施与集中验证结果)更新状态。固定Takram revision/license不变；`cloud_ray_state/cloud_advance`对应phase8/secondary/解析积分及透视采样，200m joint-air+endpoint carry为Bruneton本地Adapt；`CloudTemporal/CloudView`以四相位/age/queue/repair替换原全half-grid混合，非完整donor temporalUpscale；`CloudResources/PhysicalSkyIblResources`同快照太阳/总tau/有界版本池/六stage冻结generation为Local。独立double phase8、CPU固定纹理重叠density（误差1.071e-7）、air carry及真实prefix/Renderer消费已验证；未取得全域/跨GPU/长序列与正式性能资格，不将整体提升为忠实port或Performance Improved。保sun2/ground3/8octave/三层节点，prefix LOD0、macro子步上界与约4Hz IBL完成频率差异见实际profile，不隐藏为同质量10Hz实现。


2026-11-08诊断闭环为 **Local integration**：复用WebGPU timestamp query与既有DevTools QuerySet/ring/receipt、Capture/Trace，新增同钟区间并集、真实timeline、云阶段和workgroup统计；没有引入第三方性能框架或新渲染算法移植。诊断WGSL从原生产body插入计数，42帧真实GPU检查输出byte equal/守恒/生命周期；988B统计ABI仅work模式消费。FrameProgram四个cloud写版本和零几何reconstructed role修复为本地接线，不改变Takram/Bruneton算法adoption。原始数据、测试失败与最终范围见[详细诊断报告](../performance/weather-transparency-diagnostics-2026-11-08.md)；不提升Performance Improved或整体忠实port资格。

<a id="cloud-optimization-20261108"></a>
## 2026-11-08 准确诊断后的云积分/空气/repair优化研究（Q1/Q2，未实施）

状态：本轮只研究固定源码/许可与论文、修订[最终设计§15](../design/transparency-environment-final-design.md#15-准确诊断后的最终优化方案联合积分器与时域重建2026-11-08)和[执行计划§5.2](../implementation/transparency-environment-execution-plan.md#cloud-optimization-execution-20261108)。没有新生产移植、GPU结果、adoption或Performance Improved资格。既有P1～P3实现不撤销，原失败/验证保留；本轮不进入M4。

| 固定来源 / revision / license / 实际读取入口 | 拟本地owner→产物→consumer / 采用类型 | 必须保留与明确差异 / 否决项 |
| --- | --- | --- |
| [Takram three-geospatial](https://github.com/takram-design-engineering/three-geospatial/tree/b012ad06d858fc035d88aacfd73f092f93c994e4)，`b012ad06d858fc035d88aacfd73f092f93c994e4`，[MIT](https://github.com/takram-design-engineering/three-geospatial/blob/b012ad06d858fc035d88aacfd73f092f93c994e4/LICENSE)，`packages/clouds/src/shaders/clouds.frag::{marchClouds,getCloudsSunSkyIrradiance}`、`clouds.vert::sampleSunSkyIrradiance`与`qualityPresets.ts` | Q1 `shaders/clouds.ts`→View/prefix/direct/反射/IBL的唯一transport；**复用既有具名density/lighting内核，Reference采样组织** | 保三层overlap、shape/detail、sun2/ground3、phase8、powder、解析step。非accurate sun/sky层高两端插值与单代表深度aerial只研究，不选入生产；不将medium/low删除阶段冒充high |
| 同Takram pin/MIT，`packages/clouds/src/shaders/varianceClipping.glsl::{clipAABB,varianceClipping}`、`cloudsResolve.frag::{temporalUpscale,getClosestFragment,main}` | Q2 `CloudView`/`CloudTemporal`→当前reconstructed RGB L/T→普通/零几何Resolve与最终Temporal；**Pending scoped kernel port + Adapted profile** | 拟保一二阶moment、非负方差、mean±gamma·std、AABB ray clip、当前phase直出与projection有效性。稠密low-res输入适配到2×2四相位logical lattice，RGB T独立clip、opaque硬分离、age/wind/prefix/一次必要repair为Local；不称完整Bayer16/CloudsEffect移植。原本地源文件/逐文件hash在`engine/tests/oracle/reference/clouds/sources.json`；仍需新输入下独立oracle及真实GPU消费才能晋升采用 |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/tree/754848e403986314cf49a038793ae9b62aebb74a)，`754848e403986314cf49a038793ae9b62aebb74a`，[MIT](https://github.com/turanszkij/WickedEngine/blob/754848e403986314cf49a038793ae9b62aebb74a/LICENSE.txt)，`WickedEngine/shaders/volumetricCloud_renderCS.hlsl::{RenderClouds,main}`、`volumetricCloud_reprojectCS.hlsl::{main,cloudmap_fallback}`、`volumetricCloud_upsamplePS.hlsl`、`volumetricCloudsHF.hlsli` | Q2四相位与opaque终点校验的**Reference**，没有直接源码复制计划 | 当前sample/opaque depth/history/moment及四相位是实读依据；不移植bindless、cloudmap退路、灰度T、maxMarchingDistance截尾、代表深度aerial或整个宿主框架。源内第三方notice不能因顶层MIT遗漏，若未来复制须逐段保留 |
| 同Wicked pin，`skyAtmosphere_cameraVolumeLutCS.hlsl::main`、`skyAtmosphere.hlsli::{SampleMediumRGB,IntegrateScatteredLuminance}` | 空气volume成本/可适配性**对照研究** | camera volume生产每slice完整求积并带地面修正/平方depth与多散射近似；本轮不选新3D volume，不把已积分AP当局部q，不采用scalar空气T替代本地RGB |
| [UnrealEngineSkyAtmosphere](https://github.com/sebh/UnrealEngineSkyAtmosphere/tree/183ead5bdacc701b3b626347a680a2f3cd3d4fbd)，`183ead5bdacc701b3b626347a680a2f3cd3d4fbd`，[MIT / Epic Games 2020](https://github.com/sebh/UnrealEngineSkyAtmosphere/blob/183ead5bdacc701b3b626347a680a2f3cd3d4fbd/LICENSE)，`Resources/RenderSkyCommon.hlsl::sampleMediumRGB`、`RenderSkyRayMarching.hlsl::IntegrateScatteredLuminance`、`SkyAtmosphereCommon.hlsl` | Q1局部sigma/q与解析step组织的**Reference**；原本地Bruneton kernel继续直接复用 | 保留本地高阶散射/颜色/Mie/ground数学，不选择该donor另一套多散射拟合LUT与camera volume；没有“移植Hillaire大气完成”声明 |
| [Frostbite 2016 PBS](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf) §5.6.3/5.9.1；[Salvi GDC2016 Temporal Supersampling](https://developer.download.nvidia.com/gameworks/events/GDC2016/msalvi_temporal_supersampling.pdf)，variance clipping段 | **Paper Reference**：解析step、代表深度AP收益/局限、gamma与ghosting/薄特征闪烁取舍 | 论文不作为任意源码复制许可证。AP单深度不满足当前任意透明z/重叠联合光学；variance clip从已有许可Takram内核拟移植，非从PDF虚构源码port |

Local/Original：strict-zero连续格空气合并、density cell与air/checkpoint子段脱钩、ray-local误差检查Bruneton macro、phase格opaque硬分离与真实缺口repair、WebGPU队列/间接参数/版本/提交退休。没有现成donor同时提供任意透明深度、32prefix、完整miss、RGB联合空气、高阶Bruneton与反射自身方向语义，因此只局部复用成熟内核并明确组合差异，不复制C++/D3D12/Vulkan宿主或借论文名掩盖原创。

固定Wicked/Sky源与实际LICENSE、tree/revision JSON及论文原件留本地忽略目录`.local/research/cloud-optimization-2026-11-08/`；Takram原件已在既有reference目录。实施开始时依据上表固定commit逐段核对并保留notice，若实际复制新增源码，在已有reference清单补文件hash；本轮仅研究不增加一套未使用第三方production依赖。Q1/Q2的算法误差、动态画质、生产GPU消费与全部生命周期尚未运行，不能将候选参数/成本模型标成已采用/已加速。


2026-11-08 Q1/Q2用户授权后的实际切换：上表“未实施”保留为研究时点记录。`clouds.ts::{cloud_advance_limit,cloud_select_air,cloud_next_boundary}`为Local联合求积/采样适配；同内核已生成到View/prefix/transparent miss/SSSR/IBL capture。Takram density、secondary sun2/ground3、phase8/powder仍复用既有固定版本；未移植Hillaire另一套多散射LUT或Wicked cloudmap/宿主。

`CloudView::CLOUD_VARIANCE_CLIP_WGSL/cloud_clip_aabb`为固定Takram具名clip的RGB scoped port，独立double四case最大差约1e-7；一二阶moment按真实phase lattice统计，L/T独立。整体Temporal为Adapted profile：保四相位、age≤3、opaque端点/各tap资格、当前prefix，增加高对比空间权重/有界clip创新和真实运动视差repair。初版高密度最大T约.1003失败保留，未放宽.03/.01阈值；三组64帧（低密度、示例密度、低太阳）及真实Renderer/诊断GPU消费通过范围见执行收口。普通移动1m/.256°限制退休，单帧>5°为cut；投影jitter不能单独触发实体视差repair。

没有完整Takram temporalUpscale或完整联合云算法的忠实adoption声明；新的macro层级未缓存整棵二分树端点，采用小局部状态并计被拒候选/未收敛叶。无新第三方生产依赖，无空气volume/新增全屏纹理/额外submit。跨GPU、完整资产/极值长期画质及正式同条件净提速资格未完成，不能因上述局部正确性提升为AAA或Performance Improved。


Q1/Q2最终查漏补充：half-grid宽<128且有真实风/相机运动时采用同kernel全current，保原误差要求，不建立第二pipeline；65×49奇数格8帧L/T差0。最终source `96f209ada92e9a5b7b12cbd37e32008220ec2287134d278fbf1c354d96aa8a2a`的数值200帧/诊断42帧/Renderer97帧及68合同unit通过，采用边界仍为具名clip scoped port、整体Temporal/联合积分Local/Adapt。完整细化树端点复用、独立物理全域/长时质量/跨GPU不冒称覆盖。


## 2026-11-08 M4 Fog / Local Media 来源映射

固定 [Godot 4.5 stable](https://github.com/godotengine/godot/tree/876b290332ec6f2e6d173d08162a02aa7e6ca46d)，revision `876b290332ec6f2e6d173d08162a02aa7e6ca46d`，MIT（Godot Engine contributors、Juan Linietsky、Ariel Manzur）。读取 `servers/rendering/renderer_rd/shaders/environment/volumetric_fog_process.glsl::{henyey_greenstein,MODE_DENSITY,MODE_FOG}`、`volumetric_fog.glsl` 与 `fog.cpp`；原件/完整LICENSE留`.local/research/fog-m4/`，生产notice见`engine/src/render/assets/fog/LICENSE`。

| 上游阶段 | 本地owner/实际consumer | 保留与适配 |
| --- | --- | --- |
| `henyey_greenstein`（约248行） | `shaders/fog.ts::fog_phase` → 每个高度/盒介质太阳和Point/Spot source | Scoped mathematical port：保留归一化HG，不把不同g平均；两方向GPU检查 |
| `MODE_FOG`（约693～722行）Beer步与连续累积 | `fog_beer` / 现有`cloud_step,cloud_compose` → CloudView / transparent arbitrary depth / Resolve / SSSR | Scoped mathematical port：保留透射与前向source累积；RGB适配、sigma→0解析极限、实际ray ds。既有cloud_step相同数学直接复用，不再新增独立column prefix |
| `MODE_DENSITY`光照组织、local shape注入 | Reference → `FogView` density先于共享receiver、q后于lights/VSM | 本地集成，不称忠实移植Godot的cluster/RD布局、scalar extinction/view-Z、Halton/reprojection/history、local shadows/filter/fullscatter profile |
| 现有EEngine VSM point kernel | `fogShadowWgsl`命名隔离现有`vsmSamplingWgsl(false,"point")` → 相机注入和world/reflection solar | Direct reuse/adapt：固定生产数学与fine/coarse/missing/clip过渡；descriptor/常量打包在View同帧buffer、同atlas，无额外submit |
| 现有Takram/Bruneton和LightDatabase | 复用sun transmittance、irradiance/BSM、Point/Spot衰减和锥角 → Fog source | 不复制Godot光照宿主；天空半球近似、current coefficient+联合光学history是明确本地profile |

Local/Original：Scene media版本/快照、View三角色fence池、RGB盒边界和fade、有限球域、共享LocalLightWork/VSM占用扩展、world方向重求、多介质重叠、与Cloud深度前缀的单流联合积分。当前基础高度tau/Beer/RGB重叠与真实生产march有独立GPU解析对照；生产Renderer、动态和生命周期结果只以执行计划§6日期化收口为准，不凭源码或编译晋级完整AAA/Performance Improved。


### 2026-11-08 M4太阳体积光性能profile修订

用户授权A→B→C重构并明确太阳光柱与光晕必须保留。Godot固定876b2903/MIT不变，实读MODE_DENSITY的directional shadow attenuation→HG source、MODE_FOG Beer组织：本轮**Reference + Local Adapt**为`FogView`16×16×48近场FP32 incident生产，现有VSM point kernel与cloud BSM仅在注入求值，`fog_incident/fog_world_value`空间插值后逐介质太阳HG；局部灯选等方profile。删除`fogShadowWgsl`及consumer每步VSM/全灯/1%精确memoization退路。远域高度雾解析tau/低频incident，近域几何体积阴影1500m上界。没有移植Godot完整RD/temporal/filter，也不将相机q用于任意反射方向。

Takram b012ad06/MIT density、sun2/ground3、phase8与具名clip继续复用；joint support真实union、prefix实际请求/正代表深度/独立cloud wind标记、quarter尺寸与完整miss、RGB固定200..1600m空气宏段、opaque邻域重建和反射16步Fog为Local Adapt。明确改变前轮adaptive refinement质量profile；不称同质量或完整donor移植。光晕复用已存在大气前向散射和Filament来源Bloom，没有新增假光束mesh。示例石肋柱是普通VSM遮挡几何。

首次21项Fog GPU数值与32帧Renderer组合通过范围已记录本轮日志；最终修正后的新鲜结果归执行计划，不以旧结果覆盖后续修改。完整AAA、跨GPU与正式性能资格仍不声明。


本轮最终新GPU证据：Fog共享太阳incident/双方向HG等30项、云200帧原误差阈值、42帧diagnostic byte equal/零几何Fog无假prefix、32帧Renderer+太阳遮挡field min0/max1。stage/source限定的数学与既有内核复用声明成立，整体仍是本地适配profile；局部等方与1500m几何体积阴影范围不冒称Godot完整port。pre-cook仍未交付、启动几十秒/未达60FPS见执行计划，不晋升正式Performance Improved/AAA。

### 2026-11-08 M5接线及需求范围修订

Local integration：`SssrRuntime`共享stage preparation Promise；`fog_project/fog_incident`保留相机后方语义并在Cloud/SSSR consumer更新离屏incident；`CloudView`前缀覆盖最远透明需求并继续背景，fragment二分查同一节点区间，超范围完整direct。没有新增第三方算法或新donor归属。Takram b012ad06 / Godot876b2903 / Diligent既有pin/license和来源分类不变，不能把这些本地调度与lookup改动称为上游完整移植。

新增真实GPU回归：10km有效前缀元数据、12km端点完整direct及1024步参考、Fog前/后投影与后向查询不读前向网格。完整renderer宿主位于`validation/cases/transparency-environment`，组合图像、动态、prefix overflow、真实device loss与资源销毁证据归执行计划M5记录；未授予跨GPU/AAA总资格。

M5地平线数值修正：实读同一Takram pin `atmosphere/src/webgpu/common.ts::getTransmittance`、`runtime.ts::getScatteringParams`及`AtmosphereParameters.ts`默认剖面，保留LUT比值和整射线ground语义。本地原1e-5分母保护与半精度小值引发蓝色消光尖峰；`atmosphere_transmittance_ratio`低值通道改用同Earth消光剖面midpoint求积（8～128步），为**Local numeric adaptation**，没有冒称完整上游函数直接port。云球面因式分解、macro初始ground固定及planet终止无sky tail同属Local。`weather-m3`新增100条地平线读回/原蓝色spike回归、16条消光输入CPU4096对照；普通density/phase/散射阶数、Mie外推及来源notice不变。


## 2026-11-09 天气透明移植到当前驻留几何

直接来源为同仓库远端7327186c3a5b9b79f251a81f5becabd7f83b55df；原Diligent Tutorial29 OIT、Takram three-geospatial b012ad06d858fc035d88aacfd73f092f93c994e4 MIT、Fog Godot MIT及各自固定函数/notice继续归上面的来源映射。完整insertion/shading/tail、Cloud/BSM/IBL/prefix/repair、Fog介质及统一Resolve保留，不新增第三方算法或改换许可。

Adapt/Local：NativeTransparency/native_transparency的旧drawIndirect几何输入改为ViewGeometryExecution/native_packet_visibility的驻留indexed pulling；CloudDemand/LocalLight/VSM receiver读取当前resident bounds并逐窗口累积；BLEND在本地metadata-only后实际asset lease激活/idle恢复时完整pin，选择强制exact。必须全窗口near insertion后再全窗口shade。主/透明profile共享同一算法和产品owner，不恢复已退休arena/partition ABI，不使用兼容桥。forward常量复用NativePublicationAbi，MASK裸coverage常量保留；材质/实例分类沿本地alpha-one证明一致。

本次stage复用的WGSL/CPU参考及真实production消费者已由独立数值、14项GPU oracle和1080p联合宿主复核，具体profile、固定source身份和失败见[本地移植收口](../implementation/transparency-environment-execution-plan.md#g5-weather-port-20261109)。130层多窗口覆盖有/无primitive-index；24级exact source lease覆盖fence/idle/reload；真实device loss与最终显式GPU资源归零。整体仍是上述既有具名来源+本地适配，不将同仓库移植或diagnostic-only运行晋升成完整上游算法adoption、AAA或Performance Improved。

## 2026-11-09 完整Zorah交互停载与加载链对照

沿用[Geometry设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md)和[执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。再次核读NVIDIA固定`20352f04a5bce46938ca63871c1389b0fac921fa`（Apache-2.0）的`docs/streaming.md`、`src/scene_streaming.cpp::{initGeometries,handleCompletedRequest,cmdBeginFrame,cmdPreTraversal,cmdEndFrame}`及`src/scene_cache.cpp::{openCache,loadCached}`。初始化先上传所有geometry的最低组；`handleCompletedRequest`从`GeometryView.groupData`取缓存数据、解压/复制到transfer；完成后再patch地址、最后fence回收。`openCache`实际mmap，可能触发OS磁盘page fault，不能说所有输入总在物理RAM。上游persistent粗层不计dynamic字节预算（表项另计），不能照搬成免费显存、人工单terminal或WebGPU私有transfer queue。

本地额外边界：CPU完整模型成员→8个Model opening credit→HTTP定位/metadata→Worker分析→多terminal完整粗层长期租约→ScenePublication合并到达/稀疏构造→native材质准备→普通frame提交；细节页另经GPU demand→scheduler→host HTTP/Worker解码流水线→地址/effective更新。整模型未发布与已发布模型缺细节是两种等待域。`AssetRelease`的定位表认证缓存、`ScenePublicationSupersededError`冻结重试witness、Renderer真实错误传播和交互只读trace均为**Local工程实现**，不称NVIDIA算法移植。NVIDIA group/地址patch参考不自动证明本地完整model/native publication成本合理。

核心[文章](https://zeux.io/2026/09/30/billions-of-triangles-redux/)区分glTF源压缩、LOD/属性误差、meshlet transport和运行时工作集；作者解码吞吐不包含本地HTTP/structured clone/Worker生命周期/发布事务，3m45s为7950X处理而非本地初始流式目标。当前recipe已用ErrorClamped；本次没有用放大误差或删除属性处理加载问题。locator回放与完整交互证据、原失败和未证明的源画面对照均归上述执行记录，不提升整体来源adoption或画质资格。

2026-11-09加载管线续修：固定NVIDIA revision/Apache-2.0沿上述映射，**Reference → Local integration**。initGeometries的全geometry持久最低组思想映射到CPU WorldModelDirectory → 全成员Model租约 → 原多terminal retainAssets，不复制人工单terminal，也不将persistent排除总预算；细节仍用现有group/page demand。handleCompletedRequest的读取/解码/transfer/patch边界参考到CookedAssetPreparation协议13 host Range→Worker decode→原GPU事务，HTTP/字节准入/合并/cancel属于本地浏览器调度，不称DirectStorage或mmap完整移植。meshoptimizer/Zstd内核和源Query认证步骤未改；本次只改变供给与CPU准备复用。完整粗层输入41.4MB encoded、58.8MB raw与291.9MB最低GPU控制表成本见设计§15；实际交互结果/剩余tail只由执行记录报告。

当前本地发布策略按真实consumer取成本：仅主视图时不套VSM三角形×实例damage软目标，仍保物理32页/8MiB上传/64MiB在途背压与原提交；有shadow context时完整沿既有VSM cost feedback。此为Local cost correction，不是NVIDIA调度内核移植，也不删除任何LOD/HZB恢复、Query/材质步骤。

<a id="island-tree-temporal-vsm-20261111"></a>
### 2026-11-11 · Island Tree 连续透明时域 / VSM support 修正

- **Reuse / AMD**：FidelityFX SDK1.1.4，MIT子集，`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`；重读 `ffx_fsr3upscaler_prepare_inputs.h`、`prepare_reactivity.h`、`accumulate.h` 及[集成说明](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/)。本地 `Fsr3PrepareInputsPass/PrepareReactivityPass` 继续完整SDK dilation、depth reconstruction、jitter cancellation、accumulation/lock；新增receiver选择在其输入边界，不删算法阶段。没有采用FSR2、不拼接其autogen。
- **Reuse / Diligent**：Apache-2.0 `41fdf49f7a11a2424794f47ae16281a3fef377b7`，Tutorial29 `update_oit_layers.psh/layered_oit_blend.psh/oit.fxh`：保既有四近层atomicMin、Reveal和weighted tail。新增最近透明receiver不是donor OIT阶段，不把三遍receiver改造称完整Tutorial移植。
- **Reference / Timberdoodle**：Apache-2.0 `1987cf3b8ddda42585d2470bb5806efbc96c6cae`，`find_free_pages.glsl::count_pages_and_reserve_buffer_slots`、`allocate_pages.hlsl::main` 已复读free优先/未访问缓存回收原则；本地原 `vsm_admission` 的screen-benefit选择仍为Local，未改成源Vulkan/wave/64位原子实现。
- **Local**：`native_transparency` receiver specialization→独立RGBA32F/Depth32F→FSR inputs/validity；复用本地 `GpuInstanceAbi` previous-from-current 与 `NativeTemporalSeed` previous camera。`EnvironmentResolvePass` 的 C(1−C) 来自二成分Bernoulli混合方差，不伪称AMD推荐公式或物理透光。`VsmReceiverDemandPass/vsm_receiver_demand` 的完整phase union+max单帧贡献、精确依赖快照和submit/abort生命周期为Local；没有借上游名义改变原细页容量、粗层回退和完整当前请求。

真实18组既有透明颜色/HDR/跨窗口/运动语义扩展为19组（含93帧receiver接线、jitter和实际1080p64WH），新GPU support reset/peak/unsubmitted oracle与树场景静止/相机/强制重置证据归[执行记录](../implementation/transparency-environment-execution-plan.md#island-tree-temporal-vsm-20261111)。不提升任意多层独立运动精确性、透明阴影、跨GPU AAA或净性能adoption声明。


<a id="foliage-hash-20261111"></a>
## 2026-11-11 · Hashed foliage basic profile

- **忠实移植内核 / Local 数值边界**：Godot MIT `876b290332ec6f2e6d173d08162a02aa7e6ca46d`，`servers/rendering/renderer_rd/shaders/scene_forward_aa_inc.glsl::{hash_2d,hash_3d,compute_alpha_hash_threshold}` → `engine/src/shaders/alpha_hash.ts`。原文件、MIT notice、阶段映射在 `engine/tests/oracle/reference/foliage/godot/`，运行内核旁保留 `alpha_hash-LICENSE.txt`。保留嵌套 sin 3D hash、相邻二次幂两尺度、尺度插值、完整三段 CDF 与 1e-5 clamp。返回 half→FP32、端点显式分支、零导数有限最细格、[-20,20] exponent、root rest 域与稳定 slot/lifetime phase 均为明确 Local 适配，不称 donor 原有机制。
- **生产消费者**：`native_coverage.ts` 生成同一常量 ABI；`native_packet_visibility.ts` 在 key/depth 前测试；`vsm_geometry.ts` 携带原 object position/phase，`vsm_prepared_raster.ts` 在原三角形平面重建并取光域导数。`WorldRayMaterial.ts`/`world_ray_inline.ts` 只采用已批准的 finest-grid point profile，不伪装 raster footprint，也不改变拒绝后继续遍历。
- **论文参考、本地集成**：[Wyman/McGuire 2017 §5.5.2](https://research.nvidia.com/sites/default/files/pubs/2017-02_Hashed-Alpha-Testing/Wyman2017Hashed.pdf) → `offline-image-canonical.mjs` 在线性 RGB 中预乘后走既有 canonical resampler；未缩放 mean alpha → resident R8；`NativeMaterialBindings.ts` 用同一次 VT RGBA 样本的 alpha 还原颜色，再独立覆盖 exact R8 alpha。不是移植论文全部可选扩展。原 Basis resampler 来源/许可沿用，不改其内核。
- **Reference only**：three.js MIT `011d3c8d632cbe7c61f094f8daf35af4761521ae`，`src/nodes/functions/material/getAlphaHashThreshold.js` 作核心及 .05 经验值交叉核对；未移植其 NodeMaterial 框架。用户论坛的 Shade 截图不作为本地 adoption/画质证明。
- **Local glue**：`StandardMaterial`/MaterialProduct 的显式 method/scale/domain、native publication 的5个 coverage 参数、Query 的4个域参数、VSM bit64/8vec4容量、`replace-foliage-image.mjs` 的单图替换与已认证 shard slice 复用。几何 G5/Query 和其他图像保持原 hash，不重新声明 meshoptimizer adoption。
- **核对资格**：已读取固定 donor 全函数；独立卷积 CDF oracle 与真实 GPU 数值/统计通过，实际主视图和 VSM 消费 hashed publication，完整三层点射线拒绝/继续 GPU oracle通过。因此仅将上述 basic kernel 与明确适配后的消费者记为已采用。详细输出和限制见[执行记录](../implementation/transparency-environment-execution-plan.md#foliage-hash-20261111)。不覆盖近景 fade、ray cones、风/蒙皮 rest semantics、impostor/voxel，也不声明跨GPU bit-exact 或 AAA/正式 FPS 资格。

- **同日追加 / Reference + Local integration**：[Wyman/McGuire 2017固定发表版§3](https://research.nvidia.com/sites/default/files/pubs/2017-02_Hashed-Alpha-Testing/Wyman2017Hashed.pdf)的“maximum mipmap lod i_max”概念 → `StandardMaterial.alpha_hash_max_lod` / MaterialProduct `alphaHash.maxLod` → `NativeMaterialBindings` alpha-only sampler `lodMaxClamp`及`image_texture_sampling` capped逻辑域过滤。没有复制论文受版权保护的代码，不是Godot hash内核变更；硬件sampler采用WebGPU原生语义，本地padded路径保留地址/过滤/分数LOD步骤。选6是Island Tree实测的资产参数，非论文常数。原文关于cache压力和temporal细节稳定性警告仍适用；不修改RGB/VT/FSR，不改变point query既有LOD0。具体实施与GPU验证归上述执行记录。

<a id="foliage-temporal-noise-20261111"></a>
### 2026-11-11 · 远景植被时域噪声候选研究（未采用）

对应[设计§12](../design/eengine-foliage-coverage-2026-11.md#foliage-temporal-noise-design)。本轮只有源码核查、论文/许可阅读及独立标量推导，没有新WGSL实现或production GPU采用证据。

- **Reference / proposed Local extension**：[Wyman/McGuire扩展论文](https://cwyman.org/papers/tvcg17_hashedAlphaExtended.pdf)，所读PDF SHA256 `12cecefc4eb900e39ebbb47826c31f4d2e7fa86a62b192eba50721b2358f30cb`；完整§7.2.1～7.2.3的subpixel scale、独立hash与重排时间分层 → 候选`alpha_hash`输出阶段/View成功帧phase。保留既有Godot MIT内核，不复制论文代码或把论文当代码授权；论文公式独立表达，新的时间profile待授权实施。§6 anisotropy与§7.1 near fade仅为候选背景，不宣称已移植。
- **Existing donor review**：AMD FidelityFX SDK1.1.4 MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，`ffx_fsr3upscaler_prepare_reactivity.h::{DilateReactiveMasks,UpdateAccumulation}`、`ffx_fsr3upscaler_luma_instability.h::{ComputeLumaInstabilityFactor,LumaInstability}` → 既有`Fsr3PrepareReactivityPass/Fsr3LumaInstabilityPass`。完整读回衰减、返回/存储顺序、>.9接受与无效时写零history条件；本地NativeTemporalSeed固定MASK边缘.1与此接受条件存在可推导的条件冲突，未测实际影响比例，不提升修复/adoption声明。
- **Reference only**：[NVIDIA STBN](https://github.com/NVIDIA-RTX/STBN/tree/48b2839e4d8b7f0202ac72c6b0ae720d235a5b8b)，固定`48b2839e4d8b7f0202ac72c6b0ae720d235a5b8b`；`README.md`、`License.txt`、[Part 1](https://developer.nvidia.com/blog/rendering-in-real-time-with-spatiotemporal-blue-noise-textures-part-1/)/[Part 2](https://developer.nvidia.com/blog/rendering-in-real-time-with-spatiotemporal-blue-noise-textures-part-2/)的scalar阈值、screen/time寻址、运动限制与多样本偏移 → 主视图采样候选约束。许可为自定义非商用与RTX商用条款，并非MIT/CC0；本轮不新增其代码/纹理，也不从仓库中残存STBN文件推断授权或现有生产使用。
- **Candidate, not adopted**：[EA FastNoise](https://github.com/electronicarts/fastnoise/tree/2cf53e4bb510d07511fe63a312556d2a2e108c70)，固定`2cf53e4bb510d07511fe63a312556d2a2e108c70`，[BSD-3-Clause](https://github.com/electronicarts/fastnoise/blob/2cf53e4bb510d07511fe63a312556d2a2e108c70/LICENSE.txt)。已读`FastNoiseDesign.md`、`main.cpp`滤波构造（含WeightedExponential中断模型）与`fastnoise/shaders/loss.hlsl::{K2,combineFilter,doubledFilter,Loss}`、`fastnoise.hlsl`索引/随机工具；[论文](https://arxiv.org/abs/2310.15364)v1 PDF SHA256 `6a6215efa6ea1f1c7ea139af125912fb0e97a35cb4dd6f9087aba916aa7a81f4`。候选完整离线生成器→scalar noise产品→native主coverage的一次textureLoad；未选择纹理参数、未完整核对init/swap/输出闭包、未移植DX12生成框架。FSR非线性/运动/同树多层去相关是明确未覆盖项，不称已为FSR适配最优噪声。
- **Reference only**：[Epic Thin Geometry Detection](https://dev.epicgames.com/documentation/unreal-engine/thin-geometry-detection-with-temporal-super-resolution)，2026-11-11读取官方文档，无可移植revision/宽松源码授权；覆盖EMA、统计reset、门控扩散、边缘/线检测与透明保护 → 仅为后续历史裁剪残差设计参照，不删阶段冒称完整移植。页面明确新增compute及透明调度成本。
- **Reference only**：[Intel TAA](https://github.com/GameTechDev/TAA/tree/39786709cf70a1e0906196c600f6079571a33ceb)，固定`39786709cf70a1e0906196c600f6079571a33ceb`，MIT（Microsoft基础/Intel TAAResolve notice）；读取README、License与`MiniEngine/Core/Shaders/TAAResolve.hlsl`作为运动/深度confidence、variance clipping的对照材料。没有替换FSR，不声明其fp16、TGSM、DX12性能可直接适用WebGPU；本轮不复制代码。

<a id="foliage-temporal-noise-adoption-20261111"></a>
### 同日追加：四项接入的实际来源边界

上面的“未采用”是研究时状态；用户随后授权实施。最终profile见[§12.5](../design/eengine-foliage-coverage-2026-11.md#foliage-temporal-noise-design)，实际数据归[执行记录](../implementation/transparency-environment-execution-plan.md#foliage-temporal-noise-20261111)。

- **论文Reference → Local数学实现**：扩展论文§7.2.3 → `alpha_hash.ts::alpha_hash_temporal_threshold`，保完整两尺度χ与radical-inverse允许的16相位顺序；`NativePacketVisibility`仅主视图应用，`Fsr3UpscalerRuntime.preparedFrameIndex`/`ViewGeometryExecution.begin`提供commit时钟。未复制论文版权代码，原Godot MIT notice继续保留。独立固定χ全16相位覆盖误差≤1/16与真实65,536 GPU输入检查通过；主视图新production实际消费，VSM/Query保留原profile。
- **EA预生成数据直接复用，不是生成算法移植**：FastNoise `2cf53e4bb510d07511fe63a312556d2a2e108c70` / BSD-3-Clause，官方LFS archive SHA256 `35fe2ce496a837186931acc5afedcdf53ef22d1aaf6d01ad1dcd416c5ff68cea` → `render/assets/foliage/{fast-uniform-r8.bin,fast-source.json,LICENSE.txt}` → `FoliageNoise` → `foliage_sampling.ts::foliage_fast_threshold` → 主visibility。32个PNG解码无损取灰度通道，numeric帧序，binary SHA256 `f0625b9d869ac09e6f916ba54a56dfb94b0f717960251f55b62a994064f0f245`。完整读取init/loss/swap和host滤波阶段作语义核对，但没有移植DX12优化器，也没有以自写随机数生成冒称FAST。bin中心解码及surface偏移属于Local适配；GPU实际lookup与独立字节寻址65,536样本零差异，多层alpha.5 joint=.251404。真实树FAST publication/画面/资源/设备恢复已运行，较默认方案不优，保留显式可选profile而非默认性能改进声明。
- **Epic行为Reference + Local profile**：官方Thin Geometry Detection文档仅用于coverage历史/门控拒绝思路；`Fsr3FoliagePass`是公开源码的本地限定植被cluster实现，非UE shader或完整TSR移植。完整本地EMA、统计reset、depth/lighting/motion/material/透明保护、扩散与FSR rectification阶段见§12.5。无UE代码复制；对比线/hair/stochastic OR/完整透明调度明确未覆盖。生产consumer、独立EMA/保护条件GPU小输入、abort/resize/实际device loss/回收证据已取得；不能提升为完整TSR adoption。
- **AMD donor保持 + Local输入/可选consumer扩展**：继续固定SDK1.1.4 MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`；保留prepare/accumulation/luma/locks/rectification全部原步骤。输入修正属于`NativeTemporalSeed`；额外foliage confidence只进入已存在rectification escape贡献，保原disocclusion约束；普通Accumulate specialization不新增采样，24组RGB/lock/RCAS与冻结原数学零误差GPU对照通过。不称AMD官方提供了本地植被扩展。

<a id="vt-rdo-bc-streaming-20261112"></a>
## 2026-11-12 · 流式 VT RDO-BCn + Zstd 与 Baked Fallback Page Table

2026-11-13 调度补充：继续参考 Intel MIT `714e144df957336fa36022acabaa19e826f9850c` 的 `TileUpdateManagerBase::ProcessFeedbackThread` / `FileStreamerDS` 分阶段执行方式；本地 `ImageTextureSource.deliveryOrder/readPages` → `CookedAssetPreparation` 的 fetch credit / decode Worker / 独占逐页 lease → `VirtualTextureResidency.pump/encodeUploads`，不移植其 DirectStorage/多队列代码。已有 desired/ref、loading admission、尾页、abort/退休与延迟淘汰保留；本地新增 physical locator 排序、逐页 ready/failed、按 mip/y/x 发布，未声称移植屏幕优先级、预测预取或硬件反馈。成本和实际验证归 [V5 设计](../design/eengine-v5-vt-rdo-bc-streaming-2026-11.md)与[执行记录](../implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md)。

对应[V5 VT RDO-BC 设计](../design/eengine-v5-vt-rdo-bc-streaming-2026-11.md)与[执行记录](../implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md)。普通 `resident` 纹理保留既定 `AVIF + Spark` 来源与范围边界；以下仅记录流式 `virtual` (`bc-page`) 离线编码与页表查表路径：

- **Reuse / Direct Native Integration (`bc7enc_rdo` + `bc7e.ispc` + `rgbcx` + `ert`)**：[bc7enc_rdo `b9438627eef73a1157e84201b6fa6eb2ffd6d9f0`](https://github.com/richgel999/bc7enc_rdo/tree/b9438627eef73a1157e84201b6fa6eb2ffd6d9f0)，主体代码 MIT / Unlicense 双许可，`bc7e.ispc` Apache-2.0（Copyright 2018-2021 Binomial LLC）。`bc7e.ispc::bc7e_compress_blocks`、`bc7decomp::unpack_bc7`、`rgbcx::{encode_bc5_hq,encode_bc4_hq,unpack_bc4}`、`rdo_bc::compute_block_mse_scales` 及 `ert::reduce_entropy` 直接集成于 `engine/tools/texture-codec/BcPageEncoder.cpp`（由 `engine/tools/build-native-bc-encoder.mjs` 固定源哈希校验并构建为 `.local/bin/eengine-bc-encoder.exe`）。保留原块编码、平滑块加权与 LZ 率失真搜索，不使用 `lodepng`/`miniz`/OpenMP，改为按 `144×144` 页在 `std::thread` 间无锁确定性调度；`bc5-rg` 复用 `0.5×` 保守 lambda 以保护切线法线斜率。
- **Reuse / Zstd 1.5.7**：`facebook/zstd` 固定 `f8745da6ff1ad1e7bab384bd1f9d742439278e99`（BSD-3-Clause，`engine/tools/asset-core/vendor/zstd`）。离线页压缩复用既有 `IsGeometryZstdFrame` 合同（levels 9/15/19、`windowLog<=19`、`checksumFlag=1`、`contentSizeFlag=1`、`dictIDFlag=0`，无字典与多帧串联）；运行时 Worker 复用既有 `GeometryZstd.ts::decodeGeometryZstd`（4 MiB 固定 WASM 堆）。
- **Reference → Local Adaptation (`LibVT` Baked Fallback)**: 保留既有 [LibVT `464397d9e2c655f72ad59cd1166b14e29e1bad3a`](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a) MIT 固定源，将其 `FALLBACK_ENTRIES` 思路适配到本地 `VirtualTextureResidency` + `virtual_texture.ts`：`entry.rg` 在高 8 位编码 `effectiveLevel` 与 `0x80000000u` NPOT straddle 标志。POT 与单父 NPOT 回退在 shader 侧直接 O(1) 单次 `textureLoad` 命中并向反馈同时上报 `wanted(target)` 与 `used(fallback)`；仅跨多父 NPOT 非驻留页触发有界逐级下探，不照搬上游 POT-only 与 OpenGL 导数假设。
- **Local Glue**：`ImageTextureProduct` `OEIM` v6 二进制目录编解码、`VirtualTextureFeedback` 64B header 池化、`VirtualTextureResidency` `bc-page` 聚合上传与 `tableShadow` 脏区合并拷贝、`RendererCore` 稳定 `viewKey`、无 `var<private>` 缓存的 `native_vt_coord` + `NativeMaterialBindings` Normal/ORM `maxAnisotropy: 1`、`WorldRayMaterial` `var<private>` 命名空间化、`native_surface`/`native_transparency` `2×2` 帧旋转稀疏反馈，以及 `engine/tools/asset-core` Windows UTF-8 宽路径转换（`NativePath.h` / `GetCommandLineW`）。未迁移的 `resident` 路径、Spark EULA 边界与未测跨硬件矩阵如实保留不外推。


<a id="offline-packed-cook-20261112"></a>
## 2026-11-12 · 离线 packed 数据流与有界 CPU 调度

**Local integration，沿用既有内核**：bc7enc_rdo MIT/Unlicense（bc7e.ispc Apache-2.0）固定 b9438627eef73a1157e84201b6fa6eb2ffd6d9f0 的块编码/compute_block_mse_scales/ert::reduce_entropy → BcPageEncoder.cpp::EncodePageRaw；Zstd 1.5.7 BSD-3-Clause 固定 f8745da6ff1ad1e7bab384bd1f9d742439278e99 → 同文件 CompressBestZstd，保留全部 9/15/19 候选、原接受条件及帧参数；Basis resampler Apache-2.0 固定 99f52d63aa6799cbdaecfe977111dc5ec3b31d47 → CanonicalResampleNative.cpp 的 image_resample。许可证与原集成账本沿用[既有 VT 记录](#vt-rdo-bc-streaming-20261112)，不新增来源 adoption。

本轮只改变页级线程调度/计时、pages.bin + v2 offset 索引、image-payloads.mjs 自包含图片 packed handoff、最终 shard slice 消费与完整 mip 链单进程调用。全部页仍执行原编码/RDO/Zstd，全部 mip 仍逐级原滤波和量化；每页 SHA、最终 shard 内容校验与原子 root 发布保留。树木最终 profile 复用原 mean-alpha/premultiplied producer 与 MaterialProduct，通过真实完成的 ImageTextureSource 绑定，不先发布未满足产品约束的 hashed material。

独立冻结旧工具逐字节 oracle 覆盖15组BC和9组mip；真实GPU packed page/resident转码验证、直接foliage与targeted producer产品相同的完整cook验证通过。此为既有算法的I/O与调用边界验证，不扩大压缩内核/renderer画质或跨硬件性能资格。目标和成本见[设计追加](../design/eengine-offline-asset-compiler-2026-11.md)，完整场景结果见[执行追加](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#offline-packed-cook-20261112)。

<a id="native-scale1-performance-design-20261114"></a>
## 2026-11-14 · 原生比例 1.0 性能重构来源与实际适配（未新增 donor adoption）

目标与单元见[设计](../design/eengine-native-scale1-performance-reconstruction-2026-11.md#10-来源与复用安排) / [执行](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md)。本轮未复制新的上游算法，已经切换下列Local数据流与调度，保留既有算法内核与来源；实际GPU检查不提升整个donor算法adoption。研究快照/许可证/SHA-256保存在`.local/native-performance-design-2026-11-14/reference/manifest.json`。

- **Reference / Local**：Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091` 的`visibility_resolveCS.hlsl/main`、`visibility_shadeCS.hlsl/main` → Local `NativeExecutionTiles`提前产品、uniform/divergent组织与有限role复用。16槽代表扫描/直接hash试验经过完整key/溢出GPU检查，但完整着色负收益后移除，不声称Wicked移植完成。既有Forge/DAIS插值核不变，needs窄化只删无消费者属性；最终真实Renderer覆盖/HDR及绑定fence合同独立验证。
- **N1.3/N1.4 Local调度／既有内核Reuse**：Bevy `fd98063564218bd210308675602a3e9643014c31` / MIT OR Apache-2.0 原`vsm_sampling::vsm_sample_directional`及PCF/PCSS → `opaque_directional_light::main` A通道；保留descriptor/gutter、receiver面、phase、clip blend/缺页、bias与完整tap。Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` / MIT/BSD `common.getTransmittanceToSun`、`AtmosphereLightNode.setupDirect`与已采用cloud太阳采样 → 原`atmosphere_sun_irradiance`和`cloud_solar_world` → FP32 RGB。原太阳纹理硬件bilinear替代LUT buffer，保留世界尺度、有限太阳盘及光度乘法；材质consumer保留`min(shadow,micro)`和BRDF次序，透明原世界采样。Wicked同pin `visibility_shadeCS` shadow-mask消费为Reference，不复用光追、bindless或half。R32同帧、太阳独立对照与真实透明/天气验证见执行第3节；不扩大上游adoption声明。
- **Reference only**：本轮读取 Timberdoodle Apache-2.0 `1987cf3b8ddda42585d2470bb5806efbc96c6cae` 的 `virtual_shadow_maps/invalidate_pages.hlsl`，仅支持局部页影响域研究；没有据孤立函数声称 dirty hierarchy/stream 调度已完成移植。N3 开工须补完整 producer/raster/容量闭包。
- **N4 Scoped recurrence reuse / Local integration（2026-11-14）**：Godot MIT `876b290332ec6f2e6d173d08162a02aa7e6ca46d` `servers/rendering/renderer_rd/shaders/environment/volumetric_fog_process.glsl::MODE_FOG`前向Beer递推→`FogView::encodePrefix`相机列联合RGB L/T→`fog_camera_prefix`→opaque `WeatherEndpoints`、透明`cloud_to_depth`和无云近场`CloudView`。重新在线读取完整shader SHA256 `ce8ddb633fc3823836bcccbf486c3a8b6f518db484237bdca501f8351f63a196`与根MIT许可，生产既有`render/assets/fog/LICENSE`保留。Godot scalar/view-Z/opacity packing不照搬：使用既有Takram/Bruneton完整joint kernel、实际ray距离、FP32 RGB、sigma→0极限、ground/shell/height边界与48-node前缀；含有限box不走粗prefix，仍用原精确joint transport。均匀GPU解析7查询最大误差`5.58e-7`，真实fog/cloud/transparent/SSSR/multi-view/abort/disable消费通过；未完成复杂高度/云边界逐像素误差与同条件净收益，不晋升完整Godot port或Performance Improved。
- **N4 Existing Takram clip reuse / Local reprojection**：同MIT `b012ad06d858fc035d88aacfd73f092f93c994e4` `cloudsResolve.frag::{temporalUpscale,temporalAntialiasing}`完整复读SHA256 `ed36ccbf85ac017f3e220bd89ed65cfc73a74c40f2e2013439360eaf9421f67c`；保当前phase直出、投影拒绝、moment/variance/AABB clip。本地四相位age/wind/opaque逐tap资格及repair保持，5°全域cut替换为两次sphere代表深度迭代定位与逐像素资格；不是Takram Bayer16/closest-fragment宿主的整体port。200+12帧生产oracle未放宽原`.03 T/.01 L`阈值，新增快转仍低于阈值，实际新生域进入current/repair。SSSR和joint marcher投影→incident→各介质HG复用一次，反射保原16步和自身方向；不查询相机累计L/T。局部queue/Resolve拆分为Local，不新增来源adoption声明。
- **Proposed port / Reference**：读取 AMD MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` 的 FSR3 `reproject.h/sample.h`（Reference/LUT/Approx permutations）及 host LUT 创建代码、SSSR `classify_tiles.h` 的 base-ray/variance/copy/mirror/fallback 条件。FSR 拟选完整 LUT permutation；现有 trace 保留，SSSR 窄候选与 Base 分类融合为 Local。新的 variance-guided profile 单独设计完整 copy/denoiser/identity 适配，不冒称当前 fixed-rate 已采用。
- **Reference only**：Unity 官方 Screen Space Shadows 原理用于全率方向光产品的结构比较，不复制 Unity 源码或扩大许可声明。硬件 gutter oct 过滤采用当前 oct 边界数学的本地数据布局适配，不借外部引擎的性能结论代替 EEngine Cost Card。

<a id="pine-offline-thin-kernel-20261114"></a>
## 2026-11-14 · Pine Forest 离线 thinning 内核实验

**历史离线内核实验，未接入生产 Runtime/DAG，未纳入本次提交。** Solstice MIT，固定 `cf9b382e90d7da65563841f4b75203c228c2a499` 的 `crates/solstice-builder/src/thin.rs` 原文件（含全部6项上游测试）曾直接用于 `tools/pine-forest-pipeline/foliage-kernel/src/thin.rs`。2026-11-15 将整个实验与调用脚本移至 `.local/pine-forest/precommit-archive-2026-11-15/`，正式导出与 Cook 不依赖它。原始MIT通知随 `LICENSE-SOLSTICE` 在归档中保留；源文件经固定revision官方raw响应与本地SHA逐字节核对，身份见归档同目录source.json。Attribute/Corner/Triangle边界类型从同revision simplify.rs提取，字段和derive保持，未引入另写的简化内核。Cargo.lock冻结glam0.33.12、rustc-hash2.1.3及序列化依赖。下述调用和测试均指实验发生时的结果。

实际调用闭包：`foliage_candidates.py`提取精确位置weld、每corner normal/UV和材质边界锁→本地CLI→原find_pieces（锁/8片/1/8）→原set_aside_wide_pieces（中位宽度3倍与不足8片回退）→原thin（质心bit hash、目标面累计、平面16次主轴/先短轴放大、管半径/法线径向、source映射和存活顶点位移）→保留rest、保source corner属性的候选Mesh→原型Cycles透明film alpha八方向→Native Catalog几何验收。donor6测试实际全部通过，真实草/松twig/冷杉twig已生成五档；画质结论归[Pine执行记录](../implementation/pine-forest-eengine-execution-2026-11.md)。

本地适配仅序列化/容量/属性边界和源码原型工具。输入JSON限64MiB、Blender pilot顶点限262144；完整树不塞此JSON接口。rest原样保留，不执行Solstice simplify_skinned、DAG partition/quantization/0.9/0.75/target接受与累计LOD误差，因此**不是完整Solstice DAG profile或可直接发布的source优化**。target扣除保留rest且thinned目标至少1；达不到请求比例如实报告。donor error仅存活点位移，未当作删片双向距离或EEngine G5误差，也未接Exact Query。未作GPU adoption或性能提升声明；草实验不达画质门槛即否决，不凭总面积保留宣称覆盖等价。

Blender调用属于既有GPL软件的外部工具调用；未复制Blender C/C++算法代码进引擎。传统B候选使用Blender5.2.2 Decimate COLLAPSE，仅作可否决对照；尚未替代既有meshoptimizer生产简化路径。

## 2026-11-14 · Pine Offline输入与实例分页集成

**Local glue，复用既有内核，无新算法adoption。** `GltfImporter.cpp::VisitInstanceMatrices/InspectGltfCatalog`继续直接调用已固定Nyx `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b` 中MIT cgltf的accessor读取和world TRS/matrix组合；修改为逐行80B磁盘spool，不改稀疏/stride/meshopt视图、单位quat检查或F32矩阵规则。`offline-placement-store`→Model view→JSONL source-map→`offline-instance-spool`→既有Instance Product/Scene Release V2为本地有界I/O编排；没有引入新Runtime owner。

外部图像URI/bufferView描述、源hash/lease和Range入口编排共用既有Image6 producer；原meshoptimizer MIT `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`、Zstd BSD-3-Clause `f8745da6ff1ad1e7bab384bd1f9d742439278e99`、BC/RDO/coverage内核及profile保持。完整来源沿[离线数据流记录](#offline-packed-cook-20261112)与既有geometry账本，不以普通分页glue冒称算法移植。

实际验收：1,114,999单EXT放置发布273块，逐F32、ID、flags核对；多Model展开、页/摘要损坏拒绝、Windows源写拒绝、恢复/取消和旧root保留合计36项不同检查最终通过。结果、原失败分类与未覆盖项归[Pine执行§8](../implementation/pine-forest-eengine-execution-2026-11.md#8-offline实例分页闭包执行结果)；不作为完整森林Cook、GPU资源或性能资格。

**Pine材质试验，外部工具与现有内核复用。** Blender 5.2.2 LTS `d13f752e3b9c` / glTF I/O 5.2.40（GPL外部工具调用）的`export_ior`、`export_specular`行为由本机源码核对 → `normalize_materials.py`在JSON阶段保留明确IOR并验证镜面因子；未把其代码移植到引擎。树根数值分析参考同build Cycles `kernel/svm/hsv.h::svm_node_hsv`（Apache-2.0），只使用实测输入及简单线性增益，不移植shader。`pack-fern-material.mjs`为本地候选封装，使用既有`offline-image-resample.mjs` → Basis resampler `99f52d63aa6799cbdaecfe977111dc5ec3b31d47`（Apache-2.0）；NVTT coverage与mean-alpha、RDO BCn、Zstd均沿既有生产路径，没有新算法adoption。期望覆盖近似不等同于Cycles的完整BSDF或实际GPU hash分布，验证范围见[Pine执行§9](../implementation/pine-forest-eengine-execution-2026-11.md#9-真实材质转换与蕨类发布试验)。

**2026-11-14 Pine height/normal与独立透光：Reference + Local integration，未移植Cycles BRDF。** 固定本机对应完整revision [`d13f752e3b9c4f8c261cda552b1021f8bcc0382c`](https://github.com/blender/blender/tree/d13f752e3b9c4f8c261cda552b1021f8bcc0382c)，实际读取Apache-2.0的[`scene/shader_graph.cpp::ShaderGraph::bump_from_displacement`](https://github.com/blender/blender/blob/d13f752e3b9c4f8c261cda552b1021f8bcc0382c/intern/cycles/scene/shader_graph.cpp)、[`kernel/svm/tex_coord.h::svm_node_normal_map`](https://github.com/blender/blender/blob/d13f752e3b9c4f8c261cda552b1021f8bcc0382c/intern/cycles/kernel/svm/tex_coord.h)、[`kernel/closure/bsdf.h::bump_shadowing_term`](https://github.com/blender/blender/blob/d13f752e3b9c4f8c261cda552b1021f8bcc0382c/intern/cycles/kernel/closure/bsdf.h)及`bsdf_microfacet.h`。源码原件留数据pipeline的`material-source-reference/`，只用于解释三点bump基础normal、closure normal、半球拒绝和GGX遮蔽之间的区别；**没有复制或省略其中阶段后称为EEngine移植**。普通Bump串接与NORMAL bake已实际否决，后续profile仍需独立设计。

松针实际节点关系→`needle-material.mjs`的`0.4*m/max(a,1/255)`覆盖补偿候选→既有Material Product v1→原native evaluator/BRDF/VT/VSM，为本地代数转换与集成；sRGB mask、Non-Color Alpha、除法下限、clamp及6个零覆盖残差均公开。真实原型五条件Cycles对照、4,096原texel GPU数值与512²完整产品Renderer已验证，未覆盖全mip/运动、跨引擎同条件辐亮度或最终森林。源码遗漏透光demand、显式图被Standard默认参数覆盖两项属本地bugfix，不是新材质VM、Scene owner或新的图像编码器。现有native BC7/BC5、Exact Alpha、Basis、Zstd沿原固定来源；Renderer初始化使用既有明确限定的pinned Spark evaluation kernels，不改变授权边界。结果与失败归[Pine执行§10](../implementation/pine-forest-eengine-execution-2026-11.md#10-树皮与松针材质执行结果2026-11-14本模块尚未整体闭合)。

**2026-11-14 Pine树皮收敛：外部工具直接复用＋本地标定，不移植Cycles。** 后续用户明确允许适度视觉简化，取消完整Cycles遮蔽复现目标。仍固定上述Blender revision：实际调用现成Bump节点（`scene/shader_nodes.cpp::BumpNode::compile`）、NormalMap节点与`bpy.ops.object.bake(type='NORMAL', uv_layer='UVMap')`，以GPL Blender外部工具执行完整选定节点／烘焙功能；本地`bark-normal-pilot.py`只负责从真实UV导数计算面积加权标定尺度、选择温和Strength及调用、存储与原型比较。`finalize-bark-normal.py`只保单张普通tangent Normal，通过现有官方glTF exporter发布；没有拷贝Blender算法进引擎，也没有宣称其bump-shadow correction被采用。读取的Cycles内核源文件仍按文件内Apache-2.0标识留参考；不混淆外部程序许可证和源码文件许可证。

选定的是共享2K法线／Bump Strength=0.25的本地近似profile，接受不同枝条物理UV尺度和原Cycles亮暗响应差异；无atlas、无Runtime Height/双法线扩展。完整source-closure等价不是该profile目标。真实`pine_bark`近景／掠射／阴影及Native导入证据见[Pine执行§11](../implementation/pine-forest-eengine-execution-2026-11.md#11-树皮离线合成法线收敛结果)，不转授其它树皮、原生GPU或BC后全mip质量。BC5与VT后续仍走既有固定来源路径，本轮没有新增编码器或GPU adoption声明。

**2026-11-14 Pine无水源交付：本地转换/编排及既有依赖直接调用。** 外部Blender5.2.2固定`d13f752e3b9c4f8c261cda552b1021f8bcc0382c`和随附io_scene_gltf2 5.2.40，GPL程序直接执行Render组件提取、Bump/Normal bake、曲线/染色EMIT bake和glTF exporter；没有复制Cycles内核。`extract-forest-library.py`/`export-forest-geometry.py`/`bake-forest-material-aux.py`→共享几何、2K普通normal/lookup→`assemble-forest-source.mjs`与既有Native Catalog。meshoptimizer固定`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`、MIT，直接调用既有候选wrapper的`meshopt_simplifyWithAttributes`，保normal/UV权重、PreserveFolds|ErrorClamped，只选实测岩石50%；不称Solstice thinning移植。canonical filtering继续直接调用既有pinned Basis resampler（`99f52d63aa6799cbdaecfe977111dc5ec3b31d47`，Apache-2.0）完整mip链；BC/Zstd沿现有Image6 native owner。Blender图→Appearance为本地数值转换，层次BRDF单PBR混合、BOX有限UV、2D世界染色和温和normal是明确适配差异，未采用Cycles完整bump遮蔽；不会以“参考”掩盖这些质量差异。实际源输入、全部矩阵、三primitive产品→真Renderer结果及限制见[Pine执行§12](../implementation/pine-forest-eengine-execution-2026-11.md#12-无水森林cook输入交付)。VT池计数与RGB覆盖常驻修正均为本地集成缺口，不是新的来源算法adoption声明。
第一、二阶段实际Source Map：

- **Local / 既有内核Reuse**：`PhysicalSkyIblResources`/`GpuAuthoredEnvironment`原完整GGX与diffuse卷积 → `OctahedralAtlas`的折叠gutter布局；物理天空直接写atlas，authored过滤旧图只作fenced scratch。`native_environment_sample` → Surface、SSSR intersect、EnvironmentResolve的全部filtered consumer；SurfelGI仍消费真实raw radiance。原sample count、roughness→LOD、折叠边界保留，硬件bilinear数值差异单列。GPU验证覆盖NPOT/1×1、1024方向、0/0.4/1 roughness直接producer逐half一致，weather-m3完整publication/abort通过；未完成跨设备过滤资格。
- **Reference / Local**：AMD MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` `classify_tiles.h`的ray/tile压缩组织 → 本地`sssr_work_prepare`窄候选与Base分类合流，Coat仍由原分类owner消费；保留本地support/tie-break、完整write域、fixed-rate1spp、trace/hit/temporal/spatial，没有采用variance/copy donor profile。真实GPU CPU-independent packed output、精确队列、生产HDR、无Coat能力参数publication/abort/retry/resize通过。
- **N2.3 Reference / Local试验，已撤出**：同AMD pin `sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h::ClassifyTiles` denoiser queue与`denoiser/ffx_denoiser_reflections_reproject.h::Reproject/FFX_DNSR_Reflections_InitializeGroupSharedMemory` → 试验`sssr_denoise_work`角色mask/actual Tile与Temporal/Spatial的geometry halo；不移植AMD variance/copy/radiance-average profile，不省略本地history退出/曝光/身份，20帧完整GPU产品等值。复读快照`.local/sssr-v4-sources/ffx_denoiser_reflections_reproject.h` SHA256 `d24d53c17202099b4439e22a5175b9838207d769d2ca6974bba8c12b2a0359e5`，Classify快照见本节manifest。shared/queue两种组织真实密集/25%负收益后全部删除，源与patch仅研究追溯；未新增生产adoption或性能收益。原失败与成本见执行N2，不将仅全空域收益外推至本机Bistro。
- **N2粗糙度路由 Reference / Local（2026-11-14）**：复读同AMD MIT pin的`ClassifyTiles`完整glossy/reflective、mirror、base-ray、variance/copy、environment fallback与Tile计数；本地研究原件`.local/native-performance-design-2026-11-14/reference/amd-classify.h`，文件原manifest不变。仅参考“高粗糙度不生成trace、保留environment贡献”的分流原则；本地仍用既有fixed-rate trace/temporal/spatial，未移植AMD variance/copy/denoiser。`ScreenSpaceReflectionsSettings::screenSpaceReflectionsMaxAlpha`→FrameProgram Native receiver与`SssrRuntime`统一截止；`SssrAbi::SSSR_ROUGHNESS_ROUTING_WGSL`→`native_surface::native_environment`独立加权Base/Coat response及combined baseline→原finish能量替换。连续淡出、IBL delta与历史退出是Local集成，不提升为AMD完整算法adoption。新profile与验证/成本读原生性能重构执行第11节。
- **既有FSR Reuse / Local调度**：同revision已采用SDK1.1.4的`SpdReduce4`与精确Lanczos核 → `Fsr3ShadingChangePyramidPass`三层片上FP32归约、`Fsr3AccumulateShader`四横/四纵权重提取。保持求和顺序、NPOT clamp、deringing/pre-exposure/history资格，实际消费RG16的三个层级逐值一致；没有采用尚拟议LUT/polynomial/f16。GPU12组SPD/24组accumulate frozen products误差0；来源adoption范围不扩大。

P01＋P02联合单元追加：**Reference / Local**，在线读取Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091/WickedEngine/shaders/surfaceHF.hlsli::{preload_internal,load_internal,load}`完整文件，与同pin`visibility_shadeCS.hlsl/main`；SHA256 `a29e88a82b91e35337f49c976d4cf30decfffc98144389c14b47338ef847a3ab`。setup→attribute立即插值→shade组织映射到`native_surface_frontend::{native_geometry_setup,native_surface_attributes}`；不移植bindless/ray-bary/half/per-vertex normalize，沿用Forge/DAIS本地homogeneous coefficient/finite CXY、G5读者与原normal/tangent算术，因此不称Wicked算法port/adoption。既有Bevy PCF/PCSS、Takram太阳与Seed/BRDF原核不变，只把query和Seed消费前移；新增早查询的成本进入整核。24组4320个属性/位置GPU数值误差0，stable-PCF静止/移动与soft-PCSS同帧旧入口HDR/Seed/response/identity逐字节一致，真实透明/SSSR/abort/resize通过。本机scale1静态Surface13.404→10.857ms、整帧35.753→33.645ms；不外推跨设备或宣称P01/P02全量目标完成，详情见执行第9节。

### 2026-11-15 · 原生步骤三：轻scalar AO与真实共享消费者

**Existing Reuse / Reference / Local**：重读Intel XeGTAO MIT `a5b1686c7ea37788eeb3576b5be47f7c03db532c/Source/Rendering/Shaders/XeGTAO.hlsli`（本地`.local/xegtao-v3-sources/XeGTAO.hlsli` SHA256 `30faf4f5013916c14694db20fe9ec7f0c786f2edac7610968f9391987115064e`）的`MainPass`、`DepthMIPFilter/PrefilterDepths16x16`与`Denoise`。保留已有完整weighted/falloff/horizon及directional积分／codec；新`xegtao_filter` scalar中心depth＋已有Guide源plane／量化连接是已授权Q1 Local profile，不移植或冒称完整Intel bilateral/Denoise，旧三邻gather/leak算法不恢复。Falcor BSD3 `95b516307065216b67aa6700c27e3777b3ad3811`的SVGF参考范围仍沿V3.1：本地四tap接受、moments/count/clamp与独立lineage完整保留，不合并不同接受域history。

| 来源／性质 | 本地producer → 产品 → consumer | 保留／适配／未覆盖 |
| --- | --- | --- |
| Intel上述pin，Existing Reuse＋Local Q1 | Preparation/Main→weighted hierarchy与WorkGuide→scalar Filter/Resolve、Native/debug | scalar去全率目标normal，仍源plane/edges及strength；directional/reference不改；四相位斜面/薄层/无效/NPOT由独立CPU权重与实际GPU核验证，不提高为Intel新算法adoption |
| 既有实例affine数学，Local | `view_geometry_instances`→frame motion cofactor/determinant→AO temporal | 原cross/dot、奇异阈值与normal除法不变；48B/instance显式成本，真实producer消费核包含非均匀shear/镜像；独立motion/identity保留 |
| AMD SDK1.1.4 MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，Existing SSSR＋Local布局 | 最终visibility depth32→SSSR逻辑mip0；本地nearest reduction→owned mip1..6→traversal／work／finish | 原NPOT覆盖、最高7逻辑层、fixed-rate全trace/temporal/energy保留；不是移植SPD。mip0副本及copy dispatch退休，1×1合法占位4B；不把RG16或weighted值强并 |
| Native Seed，Local ownership integration | NativeTemporalSeed→唯一272B相机→Tiles/Surface/AO temporal/透明receiver | 像素Seed/response/identity不变；一次queue-order上传，abort不推进角色，fenced retirement与device recovery；不是通用SurfaceRecord或共享像素history |

真实四模式Renderer、HDR strength、运动/遮挡、abort/retry、resize/device recovery、多View，以及Surface对原正向reference的HDR/Seed/identity精确比较已集中通过；同条件scale1一轮Bistro结果与欠项只读[执行§13](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md#13-步骤三轻ao与真实深度seed消费者2026-11-15)。三种深度层联合归约及全场景资格仍未交付，不扩大P-10/Arch-04完成声明。

### 2026-11-15 · 步骤四VSM有界相位支持与chunk调度

**Reference / Local，不新增算法port/adoption**：Timberdoodle Apache-2.0 `1987cf3b8ddda42585d2470bb5806efbc96c6cae` `src/rendering/virtual_shadow_maps/{mark_required_pages.hlsl,invalidate_pages.hlsl,vsm.inl,gen_dirty_bit_hiz.hlsl,cull_and_draw_directional_pages.hlsl,cull_and_draw_pages_shared.hlsl}`，研究receiver支持／dirty失效／层次剪枝的分离；Sundial MIT `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d` `src/core/{PagedShadowCore.ts,raster.ts,kernels.ts}`，研究持久页与间接命令执行。固定源码及SHA256见`.local/step4-design-sources/manifest.json`；dirty shader原件另在`.local/n3-sources/`。不采用原生bindless、动态draw-count、静动双池或MAX_PAIRS截断，不移植其整个框架。

本地映射：`VsmReceiverDemandPass`→现有requested/peak/admitted→原allocation与sampling；`FrameProgramLowering`提供稳定域＋真实jittered VP／hashed相位，有限32相位并集与成功提交资格均为Local，非Timberdoodle原核。`vsm_geometry::begin_frame`一次生产所有chunk独立args，`build_bins`写各chunk draw／完成计数→`VsmGeometryRaster`逐chunk完整CSR光栅→原`vsm_page_commit`；退休begin_chunk／finish_chunk。原全部triangle/page关系、两种裁剪、MASK梯度、页clear与最终身份／failure／generation提交保留，原Bevy PCF/PCSS全部采样不改。容量与实际结果／欠项仅见[执行§14](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md#14-步骤四n3实施2026-11-15本轮结果与欠项)。少segment、运动／fog／透明／多View需求复用尚未交付，不升级为完整N3。

**同日续作 Reference / Local（替代上段triangle CSR表示）**：重读同Sundial MIT固定pin `raster.ts::rasterWGSL/casterVertex`的cluster-instance/page pulling与`kernels.ts::kernelsWGSL/finalizeDraws`，只参考source/page组织；不采用MAX_PAIRS截断、static/dynamic双池与fragment discard替代裁剪。本地`vsm_geometry::emit_triangles`沿原SAT构建每source support words，`build_bins`生产实际triangleCount×supportPageCount候选range→`vsm_prepared_raster::vsm_resolve_incidence/native_visibility_vertex`定位原triangle/page并再次原SAT→原clip／polygon及MASK平面导数→原完整commit。新增候选/真实incidence分列和原有failure／generation保留；不是逐incidence等价CSR、零额外VS或完整Sundial移植。两种真实profile的独立false-candidate/gradient/lifecycle、真实Renderer和同条件Bistro短配对通过，具体成本／剩余资格见执行§14.4。少segment本轮已实现，运动／fog／透明／多View复用及最坏128×候选性能仍欠，不扩大为完整N3。

### B++ M0 冻结与诊断（2026-11-16）

**以下B++条目为历史来源记录**：2026-11-16恢复分支撤销全部B++生产变更，`backup/bpp-e48c812f`保留原实现和研究；这些条目不表示当前采用Recipe、Indexed Receiver、Unlit Sun skip或GI Narrowing。稳定生产沿`ceb18015`既有算法与来源，未新移植或优化；实际恢复见[执行末尾](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#production-recovery)。

**Local integration，无新增算法adoption**：`SurfaceAuditMetrics`→独立`validation/labs/bistro-cost-map/{bpp-census,surface-audit}`→当前full-rate Visibility/Seed/Identity/HDR/SSSR Receiver观察→`GpuMetricReadback` issued-ticket异步读取。仅确定quad候选/拒绝和Route分布，未实现Software VRS或Proxy，不称Hable/UE/NRD移植。继承原Wicked `df44c3db4c4927492bc9c791eac715d98d7ed091` MIT的Bins/Surface Reference边界、AMD SDK1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` MIT/Playdead MIT的既有SSSR/FSR、WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb` MIT的既有Surfel完整profile；未修改这些内核/分支/历史语义，不扩大采纳状态。具体文件/阶段与未覆盖项见[B++执行M0](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m0-results)。未来M1/M3启动才固定新增donor与移植闭包，不能用本条代替源码研究。

### B++ M1 Recipe / Exact输入（2026-11-16，局部单元）

**Reference / Local integration**，未取得整体Software VRS adoption：复读Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`的`visibility_resolveCS.hlsl::main`、`visibility_shadeCS.hlsl::main`、`visibility_surfaceCS.hlsl::main`，保既有tile/material分层与真实winner/CXY方向，不复制Wave/bindless或新增全率GBuffer；本地`NativeMaterialRecipe`→既有32B publication word6/7→native_surface按需normal/tangent恢复。静态中性normal证明、Program key事实、publication数值版本为Local编译/接线。AMD同pin `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`/MIT `ffx_sssr_classify_tiles.h::ClassifyTiles`完整mirror/variance/copy/fallback已核对，Receiver与fixed-rate算法尚未切换，不能称完整移植。文件hash/阶段映射与实际验证见[B++ M1启动记录](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m1-start)。


B++ M1 Seed续作（Local ownership integration）：既有`native_surface_frontend::native_geometry_setup`、`native_resolved_position::primary_surface_position`、`primary_surface_motion`与`native_temporal_seed::{seed_surface,seed_unassigned}`原数学→`native_surface_seed`全像素唯一writer→Temporal/FSR3/SSSR身份消费者；没有新增外部算法或扩大Wicked/AMD adoption。保留全率精确winner、运动/identity、MASK/Hashed与非法/背景写域，非M2廉价重建。真实生产冻结Shader逐字节对照与未覆盖项见[B++执行M1](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m1-start)。


B++ M1首个低率域（Local执行组织，非上游Software VRS移植）：原Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`每route tile bank参考→本地Bins Exact mask＋low quad mask/四tile压组→native LowRateColor→Resolve。仅共享严格常量Unlit同primitive quad，未采用论文阈值/纹理近似、AMD variance/copy或改变SSSR算法；上游pin/原函数沿M1启动记录。完整Seed/异常全率边界保留，PBR/SSSR低率尚未采用；真实写域/样本计数和成本只读[B++执行](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m1-start)。


B++ M1 Receiver ABI v2（Local layout/ownership adaptation）：既有AMD MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`/Playdead profile内核保持；`SssrAbi` indexed sample池→WorkPrepare/Intersect hit+origin/Finish/Debug全部消费，normal/alpha/response/baseline half精度、fixed-rate trace/temporal/spatial、支持选择/退出/energy语义原样保留。不是AMD low-rate receiver算法port，也未完成PBR预选/quarter allocation。映射/异常同一池和全率最坏capacity是Local；真实异构映射GPU oracle与完整production验证见[B++ M1](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m1-start)。


B++ M1退出纠正（Local integration）：Exact工作已恢复的position/instance→原seed_surface→Temporal；仅有真实low route时保留独立全像素恢复。无low route背景stage只写未分配像素，非第二renderer或新history；原数学/精度/身份不变。真实Bistro零Low样本，按[执行退出裁决](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m1-exit)保留Exact，不扩大Wicked/AMD adoption或宣称完整Software VRS。


B++ M2启动（Reference / Local）：复读既有Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`两visibility shader的consumer分层，原Bevy Castano/Jimenez与本地solar核完整保留。Local Sun同primitive shared-setup候选数值正确但真实负收益已删除；保留native Recipe Unlit在resident recovery前拒绝的消费删工，主Graph/direct编码借用同publication。无新增算法port/adoption，低率Sun尚未交付；成本/否决原件见[B++ M2](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m2-start)。


B++ M2退出（Local candidate rejected / Existing VT reuse）：复读Bevy `fd98063564218bd210308675602a3e9643014c31` MIT/Apache-2.0 Castano13完整tap与本地plane/page/clip。合作8×8深度域证明＋quad共享原filter候选因Bistro约+1ms Sun负收益已删除，未扩大adoption；保Full-Rate Sun和Exact Seed。LibVT `464397d9` MIT及既有Wicked dual-mip profile原lookup/footprint不改，GPU验证冷/暖/返回的精确Wanted/Used双mip、真实terrain camera-return、lossless overflow。不是新增VT降频或新算法port；[M2完整裁决](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m2-exit)。

B++ M3 Screen单元（Local candidate rejected / existing donor reuse）：WebGIYA MIT `0cd7f96859adc34e181f34a5d804e53fa94799cb` `surfelGIResolvePass.ts::resolveIrradiance`与TSL64candidate/normalize/touched、`surfelFindMissingPass.ts`完整birth/keepalive→原surfel_lookup/find保留；LF/CRLF摘要已核对无漂移。Timberdoodle Apache-2.0 `4c5b0080cf847c51bc1fc26a9889f22329368dd8` `pgi_eval_screen_irradiance.hlsl::entry_upscale_screen_irradiance`实际主体禁用，只作Reference，不声称port。Local quad-layer复用原MSM4候选在真实冻结Renderer负收益后撤出；生产只保normal/position窄生成结构，数学/history不改。meshoptimizer MIT `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`既有clodBuild/CookDomain→实际WASM root/ExactHybrid离线孔洞真值比较，不新增生产Proxy adoption；动态/MASK/GPU travel/publication仍未覆盖，详见[B++ M3单元](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m3-start)。

B++ M3 Query研究单元（Existing kernels reuse / Local oracle）：meshoptimizer固定MIT pin的实际ABI11 Cooker→完整2cm孔洞Product→独立root/Exact研究cut→既有RadeonRays MIT `c8890b96b1f976bedd2cd280cc170dff5d655e0a` `intersector_common.hlsl`、near-first traversal的现`WorldRayScene/world_ray_inline`→`bpp-gi-query`closest/secondary any-hit；保原MASK hit evaluator和Unknown覆盖。新增斜射/解析plane真值、刚体patch/abort/retry/current-publication检查；没有新生产Proxy或RadeonRays adoption升级。仅constant-alpha、简单平面/孔洞，材质聚合/方向误差/独立代理发布仍未覆盖，成本/失败原件见[B++ M3](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m3-start)。

B++ Q1 PBR重设计（2026-11-16，仅Reference/诊断，无新production adoption）：重新读取AMD SDK MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` `sdk/include/FidelityFX/gpu/vrs/ffx_variable_shading.h::VrsGetLuminance/VrsGenerateVrsImage`非AdditionalShadingRates profile，保历史motion重投影、2×2 luma差值、neighbor min/max扩张与rate选择的来源认识；原件SHA256 `828f44e24846849b108222d4fc5d90a0f5690db9ccb8820c3adc6726f1e45cb3`。硬件tile/subgroup→本地软件quad queue只是设计适配，未声称完成移植或启用。Wicked原pin/tile-native shader组织继续Reference，不做精确共享缓存。冻结`ceb18015/f6a0ba9d`真实Bistro配对与原Receiver WGSL诊断没有改上游算法；当前昂贵Low=0，明确未完成。唯一设计/执行更新见[B++纠偏](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#q1-pbr-redesign)。


森林遍历计划存储（2026-11-16，Existing local algorithm reuse / Local storage integration）：以仓库 `90b19b3c` 的 `GeometryTraversalPlan::geometryTraversalPlan` 与 `GeometryTraversalCertificateBuilder::prove` 为语义基线，保留完整空间种子、互补DAG上界、缺页需求、保守frustum/metric、队列与u32溢出检查；本地 `GeometryTraversalPlanPages` 仅按实例分块重用该planner、typed seeds和脏页上传，`ViewGeometryExecution`同一owner消费。无新GPU算法、外部port或adoption升级；证明值相同不重复分配，abort后按原view revision失效。13合同与完整森林同机位/返回/释放结果见[森林计划修正](../implementation/pine-forest-eengine-execution-2026-11.md#pine-traversal-plan-pages)。

森林GPU实际group长度（2026-11-16，Existing local kernel reuse / Local loop bounds）：以仓库 `39a51597` 的 `viewGeometrySelectionWgsl::select_groups` 为完整语义来源，保留64-lane／8-task合作、原group/cluster选择、projective SSE、HZB拒绝／恢复、fail-open、原子发布、完整barrier及错误状态。仅将keep产生／消费、rank、恢复计数与ref输出的128槽容量扫描统一限制到已验证的真实group count，不改ABI、内存、packet预算或Exact消费者；不是新外部算法移植。另一个count阶段预留triangle offset的Local候选因全场收益不足已撤出，无production桥。独立身份／容量／源raster及完整森林配对证据见[森林GPU成本](../implementation/pine-forest-eengine-execution-2026-11.md#pine-gpu-packet-cost)。

<a id="gi-v3-source-map-20261117"></a>

## 2026-11-17 GI V3 来源研究与拟移植边界（not adopted）

目标与完整保留阶段见[GI V3设计](../design/eengine-gi-v3-surface-radiance-2026-11.md#3-成熟实现选型和来源边界)，实施/证据见[执行文档](../implementation/eengine-gi-v3-execution-2026-11.md)。当前生产仍Surfel V2；M0已有本地scalar lower-bound/ABI/workgroup最小GPU和CPU容量检查，但尚无任何Solstice拟移植闭包或V3生产GPU消费证据，不能提升adoption。完整场景只选锁定Sponza。

### Original Source Map

- **Solstice**：固定`7f12a9e7e22088c67099092ba39b46b3bca509d1`，仓库[链接](https://github.com/SamG-Coder/solstice/tree/7f12a9e7e22088c67099092ba39b46b3bca509d1)，[MIT](https://github.com/SamG-Coder/solstice/blob/7f12a9e7e22088c67099092ba39b46b3bca509d1/LICENSE)，copyright 2026 SamG-Coder。2026-11-17读取`crates/solstice-render/src/gi/{volume,screen,depth_pyramid}.rs`、`shaders/gi/`全部文件和所需`common/{environment,math,scene,frame,noise,pool}.wgsl`等入口。生产复制代码需保留MIT/NOTICE随包发布，ledger不能替代license。
- **AMD FidelityFX SDK/Brixelizer**：v1.1.4解析为`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，[固定仓库](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，[MIT](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/LICENSE.txt)。读取`docs/techniques/brixelizer.md`、`brixelizer-gi.md`和`sdk/include/FidelityFX/gpu/brixelizer/ffx_brixelizer_{cascade,context,trace}_ops.h`、`ffx_brixelizer_common.h`。仅候选/架构比较，未完整核对整个SDK依赖闭包，不称完整移植审计。
- **本地现有实现**：基线`f6c0678d286ceecda9b745af6ceb2ea105a3c440`，`GeometryQueryCut/WorkingSet/Coverage`、`WorldRayScene/Blas/Material`、`NativeGiMaterial`、`FrameProgramLowering`、`NativeTemporalSeed`、`native_surface`、HZB。复用本地代码不等于自动继承它们历史的性能/来源资格。

| 分类 | 源文件/函数/阶段 | 拟本地owner→产物→consumer | 保留/适配/未覆盖 |
| --- | --- | --- | --- |
| 拟内核移植 | Solstice `voxelize.wgsl::voxelize_triangle/clip_span` | GiVoxelBuilder→pending coverage→store/exact index | 保留主轴、边扩张、row span、plane spread、越界；替换原三次atomicStore为winner+resolve；不移植specks/随机MASK，必须独立coverage oracle |
| 架构参考/本地集成 | `volume.rs::prepare/record_slice/mark_stale` | GiWorld→geometry snapshot→solver/view | 保留分帧构建/延迟发布/不饥饿；dense level改sparse brick，追加EEngine事务/fence，不称完整runtime port |
| 数学/算法参考并显式改profile | `voxel_light.wgsl::main`、`common/environment.wgsl::trace_volume_levels/miss_radiance` | GiRadianceSolver/GiHybridQuery→B/status→world gather/probes | 保留Le+ρE/π、direct/local/cosine/sky/历史反弹；双代Jacobi、严格Unknown、区间exact、无512clamp、年龄调度，不复制近似miss/越界sky |
| 拟内核移植+明示适配 | `probe_common`、`screen_trace`、`screen_history` | GiScreenProbes/Trace→ray atlas→project | 16px/6×6等面积strata、near clip/thickness/front face/edge；HZB非POT/FP16适配；diffuse-only历史加身份/深度/法线/revision验证，失败world；不减4～8ray |
| 拟内核移植 | `probe_project::project/filter_spatial/filter_wide` | SH project/filter→SH9→reconstruct | 保留9basis、2π/N、下侧mean mirror、finite、step1/2、双plane/normal；加Unknown mask/硬边界拒绝 |
| 拟内核移植+明示改profile | `probe_integrate::sh_irradiance/depth_gradient/surface_weight/main` | GiView→full-rate D/history→NativeSurface | 保留cosine convolution、近4/外12、时域斜率/运动；除π一次，排除donor额外AO；硬拒绝后不做跨墙loose fallback，缺支撑补采样 |
| 对照参考，不采用安全内核 | `jump_flood::seed/flood`、`volume_write::main`、`radiance_codec` | source oracle/成本对照 | 原18pass与色带只供完整对照；JFA不是保守下界；sqrt UNORM512不满足任意HDR；均未采用 |
| 候选比较 | Brixelizer `FfxBrixelizerVoxelize/ScanReferences/CompactReferences/EmitSDF/CompressBrick/BuildTreeAABB/TraverseRaw` | sparse/reference compaction/hierarchical traversal研究 | 完整FFX资源/wave协作/Unknown/lease/材质映射尚未移植；不把部分源码研究称完整Brixelizer适配 |
| Local | conservative occupancy DDA、L1/√3下界+brick边界限制、exception attachment、partial cohort事务 | GiWorld/Query/Solver→geometry/B/D→Native | 本次候选没有完全匹配VG lease/Unknown/双面radiance的donor；需独立数学/CPU/GPU/生产消费证据，不伪称Solstice port |

### Adopt / Adapt 边界

首选已有MIT WGSL算法内核，因明确的稀疏owner、材质身份、coverage、HDR、管线时序和WebGPU资源限制而进行上述具名适配，不以偏好或省接线理由重写。Brixelizer具备成熟稀疏结构，但其FFX callbacks/资源数组与wave协作、SDF误差/命中合同和当前EEngine source publication不能直接等价；需要完整移植时必须重新固定其算法闭包，不将本地DDA命名为Brixelizer。

双面surface attachment和conservative traversal是新增完整闭包，不是免费glue；是否符合质量/容量目标由执行M0～M6验证。以上算法/profile变化须在实施前固定，不能参考后独立表达便绕过忠实度要求。所有新项当前**not adopted**；未来只对source核对、独立oracle及新production producer→consumer证据齐备的具名切片升级。

M0补记：本地`GiV3Math::gi_local_distance_lower_bound`及`GiV3Abi`的96B exception布局已通过具名`gi-v3-planning`硬件GPU最小检查；`tools/gi-v3/sponza-census.py`核对完整75源文件hash和五层AABB候选引用。它们均为Local规划/数学可行性，不是Solstice/Brixelizer算法移植或source adoption；完整距离变换、DDA、辐射与真实consumer仍未实现。

M1补记：Local `GiWorld/GiWorldDemand/GiBrickPool/GiSourceCatalog`→GPU `gi_world_coverage::{count,scan_blocks,scan_totals,allocate_slots,merge,scatter,publish}`→source-ready directory/assignment/control。复用本地`GeometryQueryWorkingSet/GeometryQueryDomain/GeometryQueryGeometryLease`生产source与生命周期，scan采用本地`vsm_demand_scan::scan_lanes/prefix_misses`同类barrier分段组织，未复制外部kernel。新增局部missing-group certificate、snapshot allocator/dirty queue与事务为Local，不称Solstice/Brixelizer port。具名`gi-v3-world`真实VG Product→snapshot→GPU assignment、abort/retry/容量/device loss验证记录在GI执行文档M1节；没有V3最终生产consumer，来源adoption不提升。

M2来源映射：Solstice MIT `7f12a9e7e22088c67099092ba39b46b3bca509d1`，`crates/solstice-render/shaders/gi/voxelize.wgsl::{voxelize_triangle,clip_span}`→`gi_voxel_build::{scan_triangle,clip_span}`，忠实保留主轴/edge widen/row clip/plane spread/column步骤；适配8³ bounded brick、VG Query lease和deterministic winner，原specks与stochastic MASK按已选profile排除，全部source triangle与native exact alpha保留。Local polygon barycentric clip、risk/admission、attachment/plane、publication/pin seal不冒称donor阶段。Exact 当前复用本地 Product decoder 的 `query_triangle` 与 `triangle_hit`→`gi_voxel_build::gi_local_exact_cell`→`GiVoxelStore::hybrid_exact`，VG decoder/native material/VT同源。GI 专属 BLAS owner、TLAS、position副本和ray×shard结果已删除，当前不称 RadeonRays 或 WorldRay BLAS 移植。真实oracle含独立SAT、VG/native/VT/MASK/side/bank/fence；V3仍无最终production consumer，因此不提升整体adoption。详见GI执行M2与设计第16节成本/差异。

M3来源映射（只对下列机制）：

| 类型/固定来源 | 具体源阶段→本地owner/consumer | 保留与差异/未覆盖 |
| --- | --- | --- |
| Reference，[PBRT-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a)，`b4ce9687e6c695f5582997c61b0c66cf064bdb4a`，Apache-2.0 | `src/pbrt/media.h::DDAMajorantIterator`构造/`Next`→`gi_hybrid_query::gi_entered_axis/gi_cell_exit/walk`；`src/pbrt/ray.h::OffsetRayOrigin`→`GiQueryAbi::gi_query_offset` | 源码实际核读；采用按axis crossing的DDA与误差沿normal偏移/向外round数学，独立表达；本地用绝对crossing二分防累计漂移、同时推进ties、半开ownership、保守Unknown、有限GPU队列。不是PBRT medium/majorant/full renderer移植，不照搬源单axis零长段调度。offset增加f32位置重建误差，零值用normal finite最小步避免flush-to-zero。 |
| 直接复用本仓库几何/材质 kernel | Product `query_triangle`、`world_ray_intersection.ts::triangle_hit`、native material coverage→`gi_voxel_build::gi_local_exact_cell`→`GiVoxelStore::hybrid_exact` | 既有 `triangle_hit` 沿用 RadeonRays `c8890b96b1f976bedd2cd280cc170dff5d655e0a`、MIT、`intersector_common.hlsl` 的求交适配及源文件许可。保留真实 triangle、side、native MASK 接受/拒绝与最近 hit。Segment/material 路由、完整 visited count、nearest VT Unknown 和完整身份 self 判定属于本地集成。GI 专属 BLAS 构建已退休。 |
| 核读但不采用，Solstice同M2 pin/MIT | `common/environment.wgsl::trace_volume_levels`及既有volume distance命中/层切换→设计对照 | 原hit threshold、有限步近似和越界sky不满足保守coverage；不能把本地exact DDA称其完整port。未复制该trace。 |
| 核读但不采用，FidelityFX SDK同前 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` / MIT | `ffx_brixelizer_trace_ops.h` raw traversal及cascade/context依赖→候选比较 | 压缩SDF命中合同、callback资源/wave假设与EEngine missing/lease/primitive-side locator不同，未获得本地所需严格lower-bound证明；不删必要阶段后称相同算法，不采用整FFX框架。 |
| Local | `GiHybridQuery`冷key树/资源事务→GPU classify/scene bounds/masks/reduce；六轴min-plus/L1下界；GPU队列与M4/M5查询ABI | 为实际VG/M2布局、Unknown与WebGPU限制实现。六轴field有独立occupied-box CPU→实际WGSL→point consumer验证，距离成本未稳定盈利，常规固定DDA，field只显式诊断；完整solver/probe和最终Native consumer尚未到本单元。 |

本轮独立GPU oracle验证真实VG→M2→M3 query闭包和生命周期，不能将其升级为V3最终production adoption或第三方性能等价。实际结果/原失败与范围见执行第15节；source研究缓存位于`.local/gi-v3-research/`，仅研究不随包分发。

M4来源映射（源码已核读，adoption边界不变）：

| 类型/固定来源 | 源文件/函数→本地owner/产品/consumer | 保留、适配与未覆盖 |
| --- | --- | --- |
| 内核移植+已声明profile适配，Solstice `7f12a9e7e22088c67099092ba39b46b3bca509d1` / MIT，SamG-Coder2026 | `crates/solstice-render/shaders/gi/voxel_light.wgsl::main`→`gi_radiance::{shadow_rays,shadow_resolve,gather_rays,clear_gather,gather_hits,update}`→GiRadianceSolver B；`common/math.wgsl::{pcg,hash_to_unit,r2_sequence,orthonormal_basis,cosine_sample}`→`gi_pcg/gi_unit/gi_cosine` | 保留3cosine ray、PCG/R2/Duff basis、Le+ρ(Edir/π+mean L)、Sun/local shadow与miss环境、0.22起点；本地严格previous/candidate替代源原地读写，完整M3 exact/Unknown替代体积近似miss，数值offset替代1.5voxel，实际nativeρ/Le/normal替代donor packed颜色/128emissive range。不得称完整Solstice GI port；MIT notice复用随包`gi_voxel-LICENSE.txt`。 |
| Reference，Solstice同pin/MIT | `common/environment.wgsl::{sky_radiance,sun_irradiance_at}`与`lighting/light_shadows_common.wgsl`→环境/solar比较 | 保留sun disc与sky分离、实际world位置、cloud transmission的语义；本地直接复用既有Takram/Bruneton atmosphere/cloud和LightDatabase物理衰减，未复制源shadow-map/夜光/horizon假几何/haze近似。环境无Surfel亮度压缩，不伪称源天气整体移植。 |
| 直接复用本仓库 | `LightDatabase::LIGHT_DATABASE_READ_WGSL`、`atmosphere/runtime::atmosphere_sun_irradiance/atmosphere_sky`、`clouds::cloud_solar_world/cloud_segment_footprint`、raw octahedral采样、M3 Hybrid Query/native VT | 源许可/固定revision沿既有各模块账本；保持完整输入/接受拒绝与数值，新增参数COPY_SRC与lease为Local集成，不重写近似函数。所有directional/point/spot完整slot列表，无camera cluster/VSM coverage假设。 |
| Local | direct/emissive seed、epoch coalesce、双bank+publication、Welford/age confidence、GPU三bucket公平schedule、HDR scale、M2代表点与完整fence | 已选设计的本地职责，不归名外部算法。独立f64离散输运→实际WGSL gather_hits/update，以及真实VG/M2/M3/B闭包已验证；M5/最终Native与Sponza仍未实施，不提升整体production adoption。 |

具体成本、原失败和验证身份见GI执行第16节，实际产品见设计第18节。没有因为相同数学或GPU oracle通过便宣称上游全部语义/性能等价。


M5来源映射：Solstice MIT `7f12a9e7e22088c67099092ba39b46b3bca509d1`，SamG-Coder2026；notice沿随包`gi_voxel-LICENSE.txt`。

| 分类/源文件与阶段 | 本地owner→产品→consumer | 保留/适配/未覆盖 |
| --- | --- | --- |
| 内核移植，`gi/probe_common::{probe_pixel,hemisphere_direction,probe_ray_direction}`、`common/math::{pcg,hash_to_unit,orthonormal_basis}` | `gi_screen::probe_pixel/probe_direction/gi_basis`→36方向→M3/project | 保留16spacing/PCG seeds/frame%16 jitter/strata旋转/等面积Duff，选定6×6覆盖override8，未换cosine。 |
| 内核移植+平台修正，`gi/screen_trace::{project_to_screen,advance_ray,trace_screen}` | `project_screen/screen_trace`→hit→previous/world | 保留near×2/32step/8m/thickness .15+2%/front/edge .08/反Z adaptive mip；R32 padded actual viewport，inverse VP修正world t；数值offset替代donor .03/1.5voxel。 |
| 已选profile适配，`gi/screen_history::screen_hit_radiance`、`probe_trace::main` | `previous_sample_at/generate/screen_history`→diffuse ray→SH | 保留motion/bilinear/finite/失败world/edge部分support；final color改Native单次Le+direct diffuse+D，追加完整身份/depth/双normal/revision；scene-linear，无HDR/specular/fog，world为M3真实query非donor近似volume。 |
| 内核移植+已选Unknown边界，`probe_project::{sh_basis,project,blend_with_neighbours,filter_spatial,filter_wide}` | `sh_basis/project/spatial_filter`→SH9→重建 | 9常量/2π/N/下侧mean mirror/finite/step1/2/normal^8/双plane保留；Unknown整36ray invalid，不以mean/black伪补，新增identity/hard plane拒绝。 |
| 内核移植+已选profile，`probe_integrate::{sh_irradiance,depth_gradient,surface_weight,main}`、`math::frame_rate_blend` | `irradiance/reconstruct/temporal`→全率D→Native | 保留卷积/近4外12/plane7000/match .05/1% slope/四tap/.08/.03 cap.5；除π一次，排除donor额外AO/loose跨墙，补receiver36ray，追加兼容history clamp。 |
| 仓库直接复用/Local | Native frontend/material/primary motion、M3、M4冻结environment/B；GiScreenGuide/GiView/FrameGraph | 不重写BRDF/物理sky/cloud，无submit；identity/admission/bank事务/projection为Local；实际HZB FP16/NPOT对照后选R32，非上游runtime直接复制。 |

已核读固定源码、独立f64/GPU及真实隔离Native producer→consumer；production/Sponza仍归M6，不提升整体adoption，不宣称完整Solstice GI或性能等价。结果/原失败见GI执行第17节，成本/ABI见设计第19节。

<a id="v6-m1-native-temporal-post-sky-20261118"></a>
### 2026-11-18 · V6 M1 Native 1.0 时域重建、Seed 压缩、终端融合与晴空分帧（Reference + Selected Kernel Adaptation / Existing Local Reuse）

目标、阶段映射与成本卡片见 [V6 M1 设计](../design/eengine-v6-m1-native-temporal-post-sky-2026-11.md#3-开源成熟算法核查与来源映射pinned-donors)，单元实施、63 项契约 + 6 项真实 GPU Oracle 及 1080p ABBA 实测证据见 [V6 M1 执行计划](../implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md)。本节严格区分**选定数学核适配**、**纯组织参考**与**既有本地核复用**，不宣称移植整个 Filament PostProcess 或 Wicked Engine 框架。

| 固定上游来源 / Revision / License | 已读具体源文件与函数 / 阶段 | 本地生产 Owner → 产品 → Consumer | 实际保留语义、WebGPU 适配与未覆盖边界 |
| --- | --- | --- | --- |
| [google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700)<br>`41f996de8fcc2d6b60b73159aa1bc44a05a40700`<br>`Apache-2.0`（既有 R03/R25 同 pin） | [`filament/src/materials/antiAliasing/taa/taa.mat`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/materials/antiAliasing/taa/taa.mat)：`sampleTextureCatmullRom`、`RGB_YCoCg`、`YCoCg_RGB`、`tonemap/untonemap`（`max3`）、`clipToBox`（`BOX_CLIPPING_ACCURATE` + `BOX_TYPE_AABB_VARIANCE`）、`preventFlickering`（Lottes） | **Reference + 选定数学核生产适配**：`NativeTaaRuntime` → `reconstructedRadiance`（`rgba16float`）→ `GpuRadiometryPass` / `BloomPass` / `SurfacePresentPass` | 完整保留去四角 5-tap 硬件双线性 Catmull-Rom + 5-tap min/max deringing、`max3` 保色域可逆 Karis 映射、`mix(box5, box9, 0.5) ∩ [mean - γσ, mean + γσ]` 精确线段求交裁剪与 Lottes 亮度对比阻尼；本地适配为 `@workgroup_size(8, 8, 1)` 单 Pass Compute、Rec.2020 + GPU `P_t / P_{t-1}` 预曝光缩放、3×3 逆向 Z 速度膨胀、OIT 接收面覆盖、内联 128-bit `previous_identity` 遮挡检测与前景保护 Hashed 植被 Bernoulli 方差放宽；未移植 Filament 整套材质/渲染图宿主 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/0c97cfcdc2a146e12e31ef9464a7aece71706264)<br>`0c97cfcdc2a146e12e31ef9464a7aece71706264`<br>`MIT`（既有 R23/R24 同 pin） | [`WickedEngine/shaders/temporalaaCS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/temporalaaCS.hlsl)：`TILE_BORDER = 1` `groupshared` 邻域预加载与 3×3 最近深度偏移搜索 | **Reference only（局部 Tile 组织参考）**：`NativeTaaRuntime` `10×10`（`2000 B`）Workgroup Shared Memory 邻域协作预取 | 仅吸收 `(8+2)×(8+2)` 共享内存消除 9× 全局重复读取的 Tile 预加载结构；明确否决其单次双线性历史采样、RGB 轴向 min/max clamp 与无身份线性深度差回退，不宣称 Wicked TAA 算法 adoption |
| AMD FidelityFX SDK v1.1.4<br>`c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`<br>`MIT`（既有 R12 同 pin） | 本地既有 `Fsr3RcasPass.ts`（`ffx_fsr3upscaler_rcas.h` / `FsrRcasF`）、`Fsr3AccumulateShader.ts` 有理 Lanczos-2 与 `Fsr3UpscalerRuntime.ts` 抖动消去约定 | **Existing local reuse / Local terminal fusion**：`SurfacePresentPass`（内联可选 5-tap RCAS + 半分辨率 `Bloom/up0` 叠加）+ `NativeTaaRuntime`（去抖动与 `unjittered_motion`）；`Fsr3UpscalerRuntime` 完整保留服务 `policy === "upscale"` | 保持 5-tap 十字负瓣限幅、噪声抑制与 `sharpness` 映射，消除独立 RCAS Pass、全屏 `Bloom/composite HDR` Pass 及对应瞬态纹理，且严禁锐化或辉光回写 TAA 历史 |
| 本地自主设计（Local ABI / Scheduling） | `FinalPixelAbi.ts`（`rg32uint` 21+21+22 `TemporalSeed` 编解码）、`NativeTemporalSeed.ts`（`"inline-taa"` 事务）、`PhysicalEnvironmentRuntime.ts`（`0.75 * step` Schmitt-Trigger 锚点）、`PhysicalSkyIblResources.ts`（晴空 `stage 0..5` 渐进分帧与静态 Uniform/View/BindGroup 缓存） | `NativeSurface` / `ZeroGeometryEnvironment` → `rg32uint` `temporal_seed` → `NativeTaaRuntime` / `Fsr3PrepareInputsPass` / `SssrRuntime` / `RenderDebugViewPass`；`PhysicalSkyIblResources` → `SkySet` → `NativeSurface` / `SssrRuntime` / `EnvironmentResolvePass` | CPU 与真实 GPU WGSL 逐位编解码一致（`m1-native-taa-post-sky` 通过），晴空首帧维持同步 `stage = -1` 完整构建，在线更新分 6 帧削平单帧尖峰；跨 GPU/跨浏览器及超长序列画质资格留最终集成 |

<a id="v6-m3-virtual-geometry-gpu-culling-20261118"></a>
### 2026-11-18 · V6 M3 Virtual Geometry GPU-Driven 锥体/微三角剔除与多域执行收敛（Faithful Kernel Port + Reference / Local Conservative WGSL / Existing Local Reuse）

目标、阶段映射与 Cost Cards 见 [V6 M3 设计](../design/eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md#2-开源成熟算法核查与来源映射pinned-donors)，61 项契约测试、16 项真实 GPU Tier-2 Oracle 与三套 1080p Scale 1.0 四腿 ABBA 实测证据唯一见 [V6 M3 执行计划](../implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md)。

| 固定上游来源 / Revision / License | 已读具体源文件与函数 / 阶段 | 本地生产 Owner → 产品 → Consumer | 实际保留语义、WebGPU 适配与未覆盖边界 |
| --- | --- | --- | --- |
| [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)<br>`9e1f07b159d3cb777f1c67ed31fc11fd117986f4`<br>`MIT`（仓库内置 `engine/tools/asset-core/vendor/meshoptimizer/source.json` 同 pin） | `meshletutils.cpp::{computeBoundingSphere,computeClusterBounds}`、`meshoptimizer.h::meshopt_Bounds` 球体无奇点透视背面判据 | **Faithful kernel port + Local affine adaptation**：`ResidentClusterAbi::computeResidentClusterCone` / `ResidentClusterPage::prepareResidentClusterPage` → `ResidentCluster` 字 18 `cone`（`80B` 零膨胀）→ `view_geometry_selection::selection_cone_occluded`（`select_groups`） | 完整保留有效三角形法线归一化、3 轴法线包围球最优轴、`mindp <= 0.1` 半球退化早退、`sin(alpha)` 阈值与 `|e0|+|e1|+|e2|+1/127` 量化向上补偿；本地通过 `EEngineFrameInstanceRecord` 余子式逆变换视点至局部空间适配任意非均匀缩放、斜切与负行列式镜像（5,000 组随机仿射 0 误杀，`m3-virtual-geometry-culling` NPOT 逐像素 `missing === 0`），零离线资产重 Cook |
| `zeux/niagara`（MIT，`src/shaders/meshlet.mesh.glsl`）与 Graham Wihlidal GDC 2016 *Optimizing the Graphics Pipeline with Compute* | 屏幕空间有向面积背面/零面积剔除与亚像素像素中心剔除组织 | **Reference + Local conservative WGSL implementation**：`view_geometry_packet::emit_indexed_packet`（`2,048 B` LDS 唯一顶点预投影 + 齐次 6 平面视锥 + WebGPU Y-down 帧缓冲有向面积 + `1/128 px + 4e-6 * coord_max` 扩张像素中心区间测试）→ `payload` / `packetControl` → `NativePacketVisibility` / `NativeTransparency` | 否决 `round()` 偶舍入边界偏差，改用精确区间判据 `ceil(bmin - 0.5) > floor(bmax - 0.5)` 与硬件子像素裕度，单簇单次全局 `atomicAdd` 紧凑写出，兼容 `provoking` 双路径，实测相对硬件直接光栅化零漏像素（`Q0`） |
| 仓库既有本地内核复用与执行收敛（Local scheduling / ABI reuse） | `GeometryTraversalBounds.ts` 互补切面递推、`GeometryTraversalPlan.ts`、`view_geometry_selection.ts`、`ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、`HierarchicalZBuffer.ts` | 静态互补切面紧容量、删除 `seed_tasks`（`tasks.header[4]` 波次直读）、单窗口 `#directRefs` 直写、预录制 `GPURenderBundle`、同视图 `Opaque/Transparent/Shadow` 共享 `FrameInstances`、`roleExcluded` 种子过滤、透明单次求值与条件 HZB 合流 | 无新增外部算法 adoption；保持既有 G5 页需求、HZB fail-open 恢复、NPOT 保守 HZB 与平坦 `336B` 像素消费合同不变；多 GPU/跨浏览器长期压测留最终集成 |

<a id="v6-m2-native-surface-directional-vt-20261118"></a>
### 2026-11-18 · V6 M2 NativeSurface 着色减压、紧凑方向光/VSM 快路径与 VT 采样优化（交接检查点，未完成验收）

目标、阶段映射与 Cost Cards 见 [V6 M2 设计](../design/eengine-v6-m2-native-surface-directional-vt-2026-11.md)；局部 GPU 验证、失败与整场缺项只读 [V6 M2 执行记录](../implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md)。下表记录实现中的复用、参考和本地适配，不将检查点提升为整套算法采纳或性能资格。

| 固定上游来源 / Revision / License | 已读具体源文件与函数 / 阶段 | 本地 Owner → 产品 → Consumer | 保留语义、WebGPU 适配与未覆盖边界 |
| --- | --- | --- | --- |
| [bevyengine/bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31) `fd98063564218bd210308675602a3e9643014c31`（MIT OR Apache-2.0，既有同 pin），以及 Ignacio Castano 2013 *Shadow Mapping Summary Part 1* | `crates/bevy_pbr/src/render/shadow_sampling.wesl::sample_shadow_map_castano_thirteen`；Castano 移位双线性 3×3 Tent / 5×5 Gaussian | 既有核复用 + 本地分级适配：`vsm_sampling.ts` → `OpaqueDirectionalLightPass`（`rgba16float`）→ `NativeSurface` | 保留接收面梯度、逆向深度比较与级联混合。页内门槛为 `border >= 4`；近景和混合端点用 5→9，非混合远景用 4-Gather Tent。Q1 不等于逐像素复刻原九点；整场验证边界见执行记录。 |
| [core-code/LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a) `464397d9e2c655f72ad59cd1166b14e29e1bad3a`（MIT）与 [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/54518f2ca9a4c37716f6e2fe5b96a3b276944b0a) `54518f2ca9a4c37716f6e2fe5b96a3b276944b0a`（MIT） | `LibVT/renderVT.frag::mipmapLevel`、`WickedEngine/shaders/ShaderInterop_Renderer.h::SampleVirtual` | Reference + Local：`VirtualTextureAbi.ts` / `NativeMaterialBindings.ts` / `virtual_texture.ts` → native material采样 → `NativeSurface` | 保留独立精确双 mip 入口、NPOT 回退与反馈语义；本地将每级 mip 从 7 字压至 4 字、同页命中合并 LDS 去重；Opaque Surface 的时域 IGN / 死区采样是本地 Q1，不称为上游移植。 |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091) `df44c3db4c4927492bc9c791eac715d98d7ed091`（MIT）与既有 Native 架构 | `visibility_resolveCS.hlsl::main`、`visibility_surfaceCS.hlsl::main` | Reference + Local：`NativeSurface` / `native_surface.ts` / `native_surface_frontend.ts` / `SssrAbi.ts` | 当前由 dense Surface 自行完整初始化未分配 HDR 像素；compact 仍有清理，不在 classify 中加全率 HDR 写。生成器按实际输出裁切属性/清漆分支，同图元共享簇描述，SSSR 保留 guide 与 flags，只跳过不需要的 12 B。 |

<a id="v6-m5-screen-space-weather-20261119"></a>
### 2026-11-19 · V6 M5 屏幕空间与介质减负

| 固定来源与阶段 | 本地映射及边界 |
| --- | --- |
| AMD FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`（MIT），`ffx_sssr_intersect.h::{SampleGGXVNDF,FFX_SSSR_HierarchicalRaymarch,FFX_SSSR_ValidateHit}`；`ffx_sssr_classify_tiles.h::ClassifyTiles` | Existing kernel reuse + Local policy。VNDF、Hi-Z、有界 miss、hit validation/环境色、独立 Base/Coat 历史与能量替换均保留；参考 donor 的 glossy/reflection 门控，不移植其 variance/copy/denoiser。`sssr_work_prepare` → ray/args → `SssrRuntime` → corrected HDR。4×4 最近合格代表和空派发为本地改动。 |
| Intel XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`（MIT），`XeGTAO.hlsli::{XeGTAO_MainPass,XeGTAO_DepthMIPFilter,XeGTAO_PrefilterDepths16x16}` | Existing reuse。weighted depth、horizon、视空间法线与方向积分不变。Bistro/Dungeon 选择既有 `performance` 本地档，Main→独立 Temporal→原 Resolve→Native Surface，不称 donor Denoise 或 Fast 的同值替代。 |
| Godot `876b290332ec6f2e6d173d08162a02aa7e6ca46d`（MIT）`volumetric_fog_process.glsl::MODE_FOG`；既有 Takram `b012ad06d858fc035d88aacfd73f092f93c994e4`（MIT）`clouds.frag::marchClouds` 与本地联合运算 | Existing optical kernel reuse，保持 `cloud_to_depth`、局部雾盒、完整边缘修复及 RGB Beer 数学。`WeatherEndpoints` → 16B 光学终点 → `EnvironmentResolvePass` 是本地产品布局/量化；不改变透明任意深度产品，不称完整 donor port。 |

对应 [M5 设计](../design/eengine-v6-m5-screen-space-weather-2026-11.md) / [执行](../implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md)；既有 notice 不变，不提升上游 adoption 等级。

<a id="v6-m4-vt-vsm-20261119"></a>
### 2026-11-19 · V6 M4 VT/VSM 执行组织

- **Existing reuse + Local**：Intel SamplerFeedbackStreaming `714e144df957336fa36022acabaa19e826f9850c`（MIT）的 `StreamingResourceBase::{ProcessFeedback,QueuePendingTileLoads,QueuePendingTileEvictions}` 及 LibVT `464397d9e2c655f72ad59cd1166b14e29e1bad3a`（MIT）的 `FALLBACK_ENTRIES` 已有映射不变。`VirtualTextureResidency::bootstrap/encodeUploads → encodeAtlasUploads → 原页表发布 → Native/query` 的同行连续复制是本地 WebGPU glue，不更改 donor 调度、fallback 或引入 sparse mapping/独立 copy queue。
- **Existing reuse + Local**：Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae`（Apache-2.0）`invalidate_pages.hlsl` 与 `gen_dirty_bit_hiz.hlsl` 仍只作既有局部失效/剪枝参考。保留本地 `vsm_depth_bounds::instance_bounds/publish_depth` → old/new damage → `vsm_caster_invalidation::main` → allocation/atlas/descriptor 全阶段，仅以发布的 GPU Scene 物理 slot 对齐旧快照。保留 gutter、深度扩展/异常全失效，不采用上游 bindless、波宽假设或新算法。结果见 [M4 执行](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。
- **复审 Reference / Local**：复读同 Timberdoodle pin 的 `cull_and_draw_directional_pages.hlsl::directional_vsm_entry_task` 与 `cull_and_draw_pages_shared.hlsl::generic_vsm_mesh`（dirty hi-z→mesh/task 组织不移植）；Sundial `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d`（MIT）`raster.ts::casterVertex/rasterWGSL` 的单角点拉取及 clip distances，`kernels.ts::finalizeDraws` 与 `PagedShadowCore` 调度。仅在本地 `vsm_prepared_raster` 的既有硬件裁剪路径采用同类执行组织；保留本地 compute SAT/完整候选、gutter、任意 Native MASK、软件多边形剪裁和 commit，未引入 MAX_PAIRS 截断、静动双池或 fragment-discard fallback。固定复读原件在 `.local/validation/v6-m4/review-sources/`，不提升上游 adoption。
- **VG 重画 Local / Existing reuse**：同 pin Timberdoodle `directional_vsm_entry_task` 的 meshlet dirty 支持为 Reference；Sundial `kernels.ts` 的 `pageRectLs` 与 caster-page 前置裁剪同属 Reference。复用本地 `ShadowMeshletBounds → prepare_source` 预先生成保守页位图，交给原 `emit_triangles` 的 SAT/精确 support→bins→原双裁剪与 commit。不是 donor mesh/task port，不引入绑定地址、wave 假设、新 atlas 或截断。另复读 Timberdoodle `invalidate_pages.hlsl`、`mark_required_pages.hlsl::request_out_of_range_page`（该深度分支未启用）；Sundial `invalidateRegions` 依赖独立静态池/保守失效，不提供这里跨帧跨 profile 的 receiver-depth 证明，未移植。
- **接收包络 Local / Existing sampling reuse**：沿上条两个固定 pin 的负面边界，不采用未启用深度分支。保留既有 Bevy `fd98063564218bd210308675602a3e9643014c31`（MIT/Apache-2.0）Castano/Jimenez 档；本地 `vsm_spatial_coverage` 归约接收包络、`vsm_depth_bounds` 发布旧新损伤 Z，`vsm_caster_invalidation` 在原页身份合并/复查债务。保持全部原 point/Castano 比较与 clip/gutter，不为实现证明修改 PCSS blocker 或其它消费者。GPU 反例证明不能把 PCF 判据搬到 PCSS；后者继续原失效。
- **页序号查询 Local**：复用已有 `vsm_geometry::emit_triangles → VsmSourcePages → vsm_prepared_raster::vsm_resolve_incidence` 接线，以原 count word 发布非空组索引，不改变精确 support、raster 及页提交。已读的 Timberdoodle mesh/task 与 Sundial CPU/GPU 配对不共享此 `drawIndirect` 的位图 rank 组织；跳过空组为本地执行布局，不是算法移植，未提升上游 adoption。

<a id="v6-m6-startup-frame-resources-20261119"></a>
V6 整合的 shadow page 投影属于 **Local**：`vsm_allocate_pages::publish_dirty` 复用已选中的页/clip，承担原 `vsm_geometry::vsm_page_rect` / `vsm_atlas_position` 的页级 cell 和 atlas 原点构建。Timberdoodle 的既有物理地址、clip/mip 和 gutter 语义未改变；无新 donor、近似或单独缓存。独立夹具验证实际 GPU producer 的 fine/coarse 原点，双裁剪和 Bistro 固定发布验证实际消费者。

### 2026-11-19 · V6 M6 首屏与帧资源

V6 整合的定向准入属于 **Existing Local Reuse**：设备无关的 `AssetRelease` 用当前 `CookedAssetCredit.acquire/#pump` 管四槽与 encoded 字节；`locations` 与 `location` 共用 `ReleaseLocatorPage` 的认证读取，冷 `readMany` 也用同一入口。不移植外部调度器、不改变 Cooked ABI、Cooked Worker credit 或 VT 反馈/发布。

- **Existing reuse + Local**：以 `e51a9113` 已有 `FrameGraphResourceManager::settle → GPUTextureAllocator::releaseSubmitted`、`ResourceAccounting::estimateTextureBytes`、`GraphicsContext::encodeFrameMaintenance` 为固定本地基线。M6 在已有缓存与扫描里加软字节水位，保留最近 submitted fence、严格描述符匹配及 resize epoch；不移植外部 allocator 或假设 WebGPU 可查询 heap budget。参考平台 [WebGPU queue](https://www.w3.org/TR/webgpu/#gpuqueue) 对同队列提交顺序与 `onSubmittedWorkDone` 的保证；不把应用可计算的纹理 footprint 当驱动 VRAM。来源采用状态不变。
- **Existing reuse + Local**：同一 `e51a9113` 的 `nativeSurfacePublicationDescriptors → AppearanceProgramRegistry::preflight/acquire → GpuNativeMaterialPublication` 保持完整 canonical WGSL/layout 相等和有界 lease，既有不可变描述复用该 key 和每设备验证。`GpuNativeMaterialScene` 快照的 VT 标志和 `ScenePublication` 的待发布计数沿已存在的生产数据与事务推进；不新增跨 owner 存储、shader 或外部实现。原固定 VSM/SSSR 异步编译保留；两种提早发起顺序的负结果见 [M6 执行](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md)。
- **Existing reuse + Local**：沿同基线的 `AssetReleaseScene` Model task → `AssetRelease::locations` → `CookedAssetPreparation::readGeometry` → `GpuModelResidency`，复用原目录、共享认证、读/codec admission 与 `mapProduct`。只重叠独立 metadata 链与同批 locator 解析，不采用新 codec、新包布局或额外运行时预取池；原 commit 仍等待完整粗层。实测与失败保留见 [M6 U4 执行](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md#u4--cooked-依赖准备重叠)。
