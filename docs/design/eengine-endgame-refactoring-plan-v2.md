---
id: design/eengine-endgame-refactoring-plan-v2
state: current
verifies:
  files:
    - docs/design/eengine-endgame-architecture-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - tools/tests/diagnostics-gate.test.mjs
    - tools/tests/diagnostics-usgrf-ruler-v2.test.mjs
    - docs/workstreams/geometry-lod-coverage.md
    - docs/workstreams/geometry-streaming-convergence.md
    - docs/research/2026-12-12-diagnostics-truth-and-roofline.md
    - docs/research/2026-12-12-weather-and-environment.md
    - tools/diagnostics/gate.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/t1-seed-noise.mjs
    - tools/diagnostics/dynamic-coverage.json
    - tools/tests/diagnostics-reference-cost.test.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/oracles/t1-cycles/index.mjs
    - tools/diagnostics/oracles/t2-reference.mjs
    - tools/diagnostics/detectors/furnace.mjs
    - tools/diagnostics/detectors/occlusion-reflection.mjs
    - tools/diagnostics/detectors/surface-closure-pso.mjs
    - tools/diagnostics/component-ledger.py
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/UberStandardMaterialBindings.ts
    - engine/src/gpu/NativePacketPipelines.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/shaders/gpu_bc_encoder/directxtex_bc7.ts
    - engine/src/shaders/gpu_bc_encoder/betsy_bc4_bc5.ts
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/assets/codec/GeometryZstd.ts
    - engine/src/gpu/ResourceAccounting.ts
    - engine/src/gpu/GpuVramGovernor.ts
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
    - engine/tests/unit/card-h2-v2-ultra-shadows.test.mjs
    - engine/tests/oracle/card-h2-v2-ultra-shadows-gpu.mjs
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
    - engine/tests/unit/card-d-hardening.test.mjs
    - engine/tests/unit/card-e-usgrf.test.mjs
    - engine/tests/unit/card-f-dynamic-sharc-m3b.test.mjs
    - engine/tests/oracle/card-f-dynamic-m3b-gpu.mjs
    - engine/tests/oracle/t3-closed-cavity-furnace-gpu.mjs
    - engine/src/render/gi/GiWorldTrace.ts
    - engine/src/shaders/gi/gi_world_trace.ts
    - engine/src/render/vsm/LocalVsmPass.ts
    - engine/src/shaders/vsm/vsm_local_demand.ts
    - docs/VALIDATION.md
    - docs/performance/README.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSceneMaterials.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/shaders/gi/gi_world_environment.ts
    - engine/src/shaders/gi/gi_scene_query.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/tests/unit/m8-roofline-tail.test.mjs
    - validation/labs/pso-compile-attribution/replay.mjs
    - tools/diagnostics/verdict.mjs
    - tools/diagnostics/run.mjs
    - tools/diagnostics/quick/run.mjs
    - tools/diagnostics/viewing-geometry.json
    - tools/diagnostics/t1-judge-floor.py
    - tools/diagnostics/t1-variant-delta.mjs
    - tools/diagnostics/lib/gpu-clock.mjs
    - tools/diagnostics/lib/warm-l1.mjs
    - tools/diagnostics/warm-l1-check.mjs
    - tools/tests/diagnostics-warm-l1.test.mjs
    - tools/ecp/daemon.mjs
    - tools/ecp/gpu-lock.mjs
    - tools/diagnostics/dynamic-t1.mjs
    - tools/audit/shader-isa-audit.mjs
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/CaptureTaps.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/RenderTargets.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/geometry/ProvokingMeshlet8Bit.ts
    - engine/src/geometry/SparseOpacityMicromap.ts
    - engine/src/shaders/foliage/sw_omm.ts
    - engine/src/shaders/native/micro_vis_attr.ts
    - engine/src/assets/codec/MicroNtcGuidedBc.ts
    - engine/src/shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.ts
    - engine/tests/unit/card-g-surface-closure-vt.test.mjs
    - engine/tests/oracle/card-g-surface-closure-vt-gpu.mjs
    - engine/tests/contract/tsr-v2-multiscale-oracle.test.mjs
    - tools/gpu-oracle/registry.mjs
  symbols:
    - tools/diagnostics/detectors/temporal.mjs#detectMotionShimmer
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
    - engine/src/shaders/gpu_bc_encoder/betsy_bc4_bc5.ts#BETSY_BC5_WGSL
    - engine/src/assets/ImageTextureProduct.ts#validateImageTextureDirectory
    - engine/src/assets/codec/ImageTextureCook.ts#cookImageTexture
    - engine/src/assets/codec/GeometryZstd.ts#decodeGeometryZstd
    - tools/diagnostics/oracles/t1-cycles/index.mjs#combineT1SeedEnsemble
    - tools/diagnostics/parity.mjs#parseParityArgs
    - tools/diagnostics/lib/roofline-model.mjs#evaluateSteadyRoofline
    - tools/diagnostics/lib/roofline-model.mjs#evaluateZeroWhenOff
    - tools/diagnostics/lib/roofline-model.mjs#evaluateAbba
    - engine/src/shaders/gi/gi_world_environment.ts#gi_environment
    - engine/src/shaders/gi/gi_scene_query.ts#GI_SCENE_QUERY_WORKGROUP
    - engine/src/render/environment/CloudResources.ts#BSM_EXTENTS
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_BLOCK_SHADING_WGSL
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_ACCUMULATE_WGSL
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/src/gpu/SparseTileClosurePoolAbi.ts#TILE_CLOSURE_PRE_ALLOC_WGSL
    - engine/src/gpu/SparseTileClosurePoolAbi.ts#SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL
    - engine/src/gpu/SparseTileClosurePoolAbi.ts#TILE_CLOSURE_COMPACT_MIXED_WGSL
    - engine/src/geometry/ProvokingMeshlet8Bit.ts#generateProvokingMeshlet8Bit
    - engine/src/geometry/SparseOpacityMicromap.ts#buildSparseOpacityMicromapN3
    - engine/src/assets/codec/MicroNtcGuidedBc.ts#evaluateMicroNtcRdoGate
    - engine/src/shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.ts#fusedMicroNtcGuidedBcWgsl
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
---

# EEngine 终局重构计划 V2 · 依赖、证伪与交付顺序

**本轮以[终局架构 V2](eengine-endgame-architecture-v2.md)的七个跨系统合同、六大支柱 `USGRF`（统一天空-云雾-GI 辐射场）与 `3-Pass Native TSR v2` 为设计依据。** 本文是全引擎重构的执行入口，统一维护 A–J 的状态、范围、依赖与退出条件。实测归[统一账本](../performance/README.md)。周次用于估算投入，节点以证据为准。

## 1. 当前状态与执行顺序

**`A / R0a / R0b / B / C / D / TSR-a（a0–a4）/ E / F / V3 / G / H/M5 / H2 / I/M6 / H/M7 / I/TSR-b（初版收口）`、`USGRF` 六大支柱与 `Ruler-v2` 九大标尺已全线合入 `master`；因人工目视实图审查否决 `H/M7` 反射画质（屏外 SHaRC 体素马赛克、半分辨清漆灯带虚线、半粗糙椒盐噪点与 `2.04–2.40 ms` 耗时），现按用户指令暂停推进 `J`，在干净工作树上优先执行专项返工卡 `H/M7-R（HybridReflections v2：光追 AAA 反射画质与 Roofline 终局修复）→ 复验 G-SR1 → J`。** 不拆并行工作树、不开并发 GPU 任务。接手只需读本节、对应施工卡和[验证入口](../VALIDATION.md)，旧实验按需查证。

| 进度 | 已有证据 | 下一责任与边界 |
|---|---|---|
| A 已按测量范围交付 | A1 `a7ad98eb` 集合与判定，A2 `c1cb4c06` 采集，A3 `bb1fd764` 参考与成本。见[适用域](#资格与适用域) | `T2` 重访已由 C 闭合，P4 归属与唯一物理峰值交 D。动态表的 PASS 表示有测量证据，画质另判 |
| R0a / R0b 已闭合 | `941c5e28` 统一观看条件 `37.84 ppd`（Q13）；`R0b` 完成 `--ready-only` 首帧清理、`Q14` `hall,floor` `1024 spp` 双种子基线、`t1-judge-floor.py` 参考地板与反弹上限无截断验证、`Q16` 热会话 L1 代码及 `Q17` `32 ns` tick GCD 与逐段时钟防掩盖（见[§2.9 闭合记录](#29-r0--b-前置对标补强)） | `1024 spp` 单种子不降噪开焦散双种子互评 JOD `7.025/7.069`、FLIP `0.1014/0.1022`（`gateResolvable: false`），已由下方 `Ruler-v2` 落地 `combineT1SeedEnsemble`（`--seed-count K` 多子线性 `.f32` 集成）解决 |
| **B 已闭合（`b3995616`）** | B1 局部光基址/24-bit 跨切片/全消费者接收集合统一、B2 `C4` 分层无偏概率与双瓣控制变量/存活校验/RGB 分瓣闭合（`terms-check` 3 机位 + 4 负控全绿，`wgsl-identity` 0 Pass / 0 B）、B3 `GiLightGrid` 动态扩容 + Top-32/64 与尾池两层无偏 RIS 全部实机通过；`hall,floor` FLIP 降至 `0.1892 / 0.1966` | 已闭合，无遗留 |
| **C 已闭合（`e954180a` + `e1ad68f0` + `32306f1c`）** | `SHaRC 2.0` 墓碑开放寻址 + Plane-1 128-bit 精确身份（`72 B/cell = 18.00 MiB` + `32 KiB` 活跃位图间接派发 + `decay` 原子守卫）、`SH-L2` 屏幕探针就地回灌（`0 B` 额外表）、空间页脏位图（去 64+64 截断）、三级 `±161 m` World SDF（L2 `2.0 m` 体素 + 4 B/页覆盖原因位 + 超限代恢复）、20 层查询栈越界保护与 `4C` 计数-扫描-散射命中材质队列全部落盘；7 个点名单测 43/43、6 项真机 GPU Oracle（`gi-sdf-trace`、`gi-surface-cache`、`gi-g3a-local-invalidation`、`gi-g3c-instance-scale`、`gi-card-c-cache-recovery`、`sssr-production`）全绿；GTX 1650 Ti 实测 `t2-check.mjs` `PASS`（Visit 1/2 提交帧严格一致 `362/362`、`halves = 0.72%`、`resetABA = 0.94%`、`resetAA = 0.87% <= 1.3%`）、`floor` 600 帧 `tailRise240 = -0.67% <= 1.5%`、`dynamic-coverage.json` `camera-cut-and-reentry` 翻绿；`Scope 326` 1650 Ti P50 由 `1.84 ms` 降至 `1.092 ms`（p95 `1.157 ms`，`-40.7%`；剩余 `~0.95 ms` 归因于 3,029 单元单体高 VGPR `update_trace` 与 `WG=1` 查询，已记入[GI 实测账本](../performance/gi.md)并排入 H/M5 拆核/`Merged-CWBVH-8`） | 已闭合，无遗留 |
| **D 已闭合（双卡收口闭合）** | ① `ResourceAccounting` 六态生命周期 + 物理去重、现役 `engine/src/render/` 全部 19 个裸分配文件与 `GPUNativeBufferAllocator` 100% 收编（仅留死代码 `XeGtao*`/离线烘焙/oracle 文件）、`GpuVramGovernor` 支持 `RendererConfig.vramGovernor` 4/8 GiB 档位参数化（默认 `4 GiB / ~3.35 GiB` 五阶回收）与 `AgentBridge.auditMemory()` 完整未截断 `byOwner/byState/peaks`；② `roofline-ledger.mjs zero-tax` GTX 1650 Ti 与 RTX 2060 SUPER 双卡实测 **7/7 全绿**（`ao,sssr,gi,bloom,clouds,precipitation,weather` 全项 `0 Pass / 0 B`）；③ 清零主循环同步管线编译（`syncPipelineCreations === 0`）、单 `GPUShaderModule` + WGSL `override` 与通用 2-PSO `1/8 HW VT Feedback`；RTX 2060 SUPER Fresh-Profile Bistro 冷起实测材质管线 `50 → 19`（`-62%`）、编译总时长 `70.9 → 40.97 s`（`-42.2%`）、去注释 WGSL `3.58 → 1.78 MB`（`-50.3%`）、`nativeMaterialsMs = 3.87 s`（编译窗 `20.15 s` 与首个完整材质 `24.68 s` 仍由剩余 19 个 `!usesVt` 材质核主导，明确归入 G `Uber-VT-Pure`）；④ 删除 `vsm_foliage_wpo.ts` `<= 4096` 旁路改用 `384k/768k` 簇页三角发生量预算，静默基线 EMA 边际流送 + `RendererCore.ts` 单帧重事件互斥仲裁已实接 `vsm-invalidation`（`arbitrateVsmInvalidationMutex`）；⑤ 512 帧稀疏 `FrameStore`（`40.4 MiB`）+ 双卡四腿 ABBA 标定落盘（GTX 1650 Ti `.local/validation/abba-null-gtx-1650-ti.json` 3 轮最差 `0.22241 ms`；RTX 2060 SUPER `.local/validation/abba-null-rtx-2060-super.json` `0.27257 ms`）+ 双卡 300 帧连续运动审计（1650 Ti `P99/P50 = 1.121`、`Max/P50 = 1.129`；2060S `P50 = 10.52 ms`、`P99 = 12.38 ms`、`P99/P50 = 1.177`、`Max/P50 = 1.195`、`historyStormCount = 0`、`modeledTimeCoverage = 1.00`、`tailStatus = PASS`）；点名单测 + GPU Oracle（`vsm-foliage-static-dynamic`、`hw-vt-feedback-parity`、`devtools-resources` 等）双卡全绿 | 已闭合（1650 Ti + 2060S 双卡收据齐备）；Bistro 剩余 19 个 `!usesVt` 材质的 `20.15 s` 编译窗（距 `<= 4.0 s`）由 **G**（`Uber-VT-Pure` + `MicroVisAttr`）根治 |
| **时域超分 `TSR-a（a0–a4）` 已闭合（2A 拍板）** | [架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建) **3-Pass 单历史直出 `Native TSR v2`** + `1.0×` TAA 对齐、`depthPrevious` ping-pong（含 `hasPreviousDepth` 真史传递与 GroundCover 同步）及 `-1.58` MIP 偏置已全量落盘，并在 2060S 上完成 7 项单变量真 Bug 收口（`ramp_shading` Halton 细线防误杀、Pass 1 `prev_convergence` 抖动对齐、半分辨率有符号 `shading_change_out` 滤波后再取模、`hard_invalid` 并入去遮挡、静态 `>=2×2` 实心遮挡体尾迹检出、四象限一致光照阶跃 `step_shading` + `smoothstep(0.15,0.45)` 锁释放、Pass 2→3 16 B `sceneLumaStatsBuffer` ISO 100 饱和键 `k` 保常景 `k=2.0` 逐比特不变且 `Fam 4` 线性至 `128`）；RTX 2060 SUPER 实测：① `T-SR0` 双缩放矩阵（`.local/validation/tsr-a-final-parity-matrix-rtx2060s.json`）缺口由 `251 → 98 → 33/672`（`-66.3%`，4/4 负控独立触发，4/14 单元 0 失败；剩余 33 项均属 Q12 线性无偏 vs FSR3 Reinhard `-2.34%` 暗化/RTZ 口径冲突，经用户 **2A 拍板**保 Q12 无偏与原门禁不放宽）；② 3-Pass Roofline **`0.7365 ms`**（`prepare 0.2308 ms / η=59.4%`、`block shading 0.1084 ms / η=27.3%`、`accumulate 0.3973 ms / η=32.6%`，聚合 **`η = 40.2% >= 32%`**，`1.0× 14.55 ms → 0.67× 9.51 ms` 净省 **`-5.04 ms (-34.7%)`**，`modeledTimeCoverage = 1.00`，稳态 `historyStormCount = 0`；1650 Ti ABBA 净胜 `-10.327 ms (-41.57%)`）；③ RGA ISA **8/8 `0 B spill`**（`maxVgprs = 82`）；④ `t2-check.mjs` **`PASS`**（`halves = 0.723%`、`resetABA = 1.056%`、`resetAA = 0.858%`、`taaHistoryResets = 0`）；⑤ 同源 `video-parity`（`pg-seed-gi-lab`, `taa-output`）：`0.67×` **`FLIP = 0.1366`**（优于 `1.0×` 的 `0.1697`）、清晰度 **`median = 0.990 / p10 = 0.977`**、`videoJod = 8.051`（`1.0× = 8.395`）；`zero-tax` 7/7 归零 | 已闭合；按用户 2A 拍板留存的 33 项 Q12/Reinhard 差异随 **`I/TSR-b`** 60 FPS Cycles 瞬时快门真值视频终局收口 |
| **E 已闭合（RTX 2060 SUPER 全栈实机收口）** | ① **Pillar 1（`USGRF` 零帧天空-云-闪电辐射场）**：3 级 `[2048, 14000, 65000] m` 云 BSM（近场 `16.0 m/texel`，`1.50 MiB`）+ `64×64×16`（`0.50 MiB`）视角无关 `CloudLightGrid` + 单趟 0 帧 `64²` `SkyCloudField` / LDS `SH-L2` / 解析云地闪电注入 + 同帧 `128²` GGX（退役 `PhysicalSkyIblResources` 0.1 s 节流与 6 阶段滞后），`gi_environment` 与 `GiSurfaceCache` `cloud_solar_world` 全接入 `USGRF`，修复 `FogView` 闪电边沿时域 EMA 冲洗；② **Pillar 2（`octFiltered` 解耦、`pre_exposure` 缩放与 RGB 分项闭合）**：废除 `1024/256` 固定乘数改为当帧 GPU `pre_exposure` 缩放（时域按 `E_cur/E_prev` 重标定），`octFiltered.rgb` 存纯有限距局部反弹、`.a` 存方向天空可见度 $V_{\text{oct,sky}}$，新增 0 帧空间 `outEnvSh0/1` 并经 `array<vec4u>` 严格守住 WebGPU Core `<= 4` storage textures，Capture 直写 `term_sun_diff/spec`、`term_env_diff/spec`、`term_gi_diff/spec`（生产 `0 B`），且复用 `wg_sh` 降 `octSpatialSh` LDS `-3,072 B`（`13,824 → 10,752 B`）+ 修 WGSL `select()` 惰性采样将 `GI/screen probes fused` 从 `2.7709 → 2.5556 ms`（`-0.215 ms`）；③ **`H31` 消偏**：去除 `PrevLitHistory` Karis `0.02` 亮度压权，将 soft-knee / `24.0` 上限 / 最大 tap 丢弃默认关闭并收入 `revert.gi-h31-bias`（bit 256）；④ **Pillar 4（`W5` 3D 天气 + `0.002` 粗糙度 + OpenPBR 1.1 清漆双界面）**：复用唯一 `PrecipitationOcclusionPass`（`512² ±40 m`）+ `L1/L2 World SDF` 顶向遮蔽供 `NativeSurface` 与 `GiSurfaceCache` 共用（`0 B` 关态），剥离积雪 albedo 太阳/视角依赖（`0%` 漂移），统一水膜 `IOR=1.333` + Lagarde 孔隙暗化，无地板二次粗糙度编解码解锁 `0.002`（水洼实测 `0.0235`），主次命中统一 OpenPBR 清漆相对折射率 $\eta_s$、底瓣展宽 $r_b'$ 与 TIR 漫射暗化 $\Delta(\rho_d, K_0=0.59635)$。2060S 实测：16 个点名单测 **97/97** + `check-quick` **5/5** + 6 项真 GPU Oracle（`sky-ibl-dfg`、`volumetric-clouds-w3`、`lightning-w6` `f0` 响应 `0.009→0.3535` 且 **`ghostDeltaF3 = ghostDeltaF15 = 0`**、`surface-weather-w7` **`snowSunSwapMaxDrift = 0` / `indoorWetAlbedoDiff = 0`**、`gi-screen-probe`、`gi-surface-cache`）全绿、`terms-check` **`PASS`（`pendingRows = 2`，RGB 闭合 `<= 0.034%`，4/4 负控触发）**、`component-ledger`（`.local/diagnostics/ledger-20261213-193602/`）外部对账确认零正负抵消（`atrium` `sunDiffuse=1.005 / sunSpecular=0.997 / diffEnvDirect=0.915`；`hall` `sunSpecular=0.980 / emit=1.006 / diffEnvDirect=0.845`，余项精准隔离在 `diffMultiBounce / specMultiBounce`）、Cycles 方案 A（[render.py](../../tools/diagnostics/oracles/t1-cycles/render.py) 同步落地 OpenPBR 1.1 完整三方程）完整 6 机位 × 8-seed（`8,192` 有效 spp，`.local/diagnostics/compare-20261213-195233/`）全盘净胜（6/6 机位 JOD / FLIP / hdrFLIP / `<0.1` 占比全线改善：均 JOD `7.949 → 7.986`、`atrium +0.144`，均 FLIP `0.2757 → 0.2522` `-0.0234`，`hall` FLIP `0.2866 → 0.2575`、`floor` `0.2931 → 0.2628`、`shafts` `0.2649 → 0.2357`、`atrium` `0.3143 → 0.2828`、`corridor` `0.2272 → 0.2158`、`glass` `0.2679 → 0.2588`，`hall` 阳光木地板 `E/C = 1.001..1.005`）、`pg-t3-white-furnace` & `white-furnace-audit` 13/13 球 **`PASS`（`maxAbsError = 0.001`、`maxEnergyGain = 0`）**、`shader-isa-audit` **51/51 `0 B spill`**、`zero-tax` **7/7 `0 Pass / 0 B`**、`roofline-ledger` `modeledTimeCoverage = 1.00 / historyStormCount = 0` | 已闭合（`53599d0b`）；明确挂账：① 真 GPU 封闭腔体多跳白炉实景（`detectClosedCavityFurnace`）→ **V3** 必过门禁；② `GI/HalfResGi` `+0.39 ms` ADD 成本与窄亮条 `r=0.18..0.45` 光泽 RelRMSE → **H/M5 + H/M7** 统一重构清偿；③ 完整 6 机位 × 8-seed 新 OpenPBR 1.1 Cycles 缓存已永久落盘（`059d25b7`），1650 Ti 双卡交叉收据归 **J** |
| **F 已闭合（RTX 2060 SUPER 全栈实机收口 + 用户目视与 F1 曲线签认）** | 5 项复审硬缺口全部实机清零：① F1 新增事件驱动 `stepBurstLocal / stepBurstBounceTrace / stepBurstBounceCommit`（`0 B` 显存、稳态/公转 `0.000 ms`）+ 3 帧探针冲洗，关灯 `offF1 = 94.9%–95.2%`（`T_95% = 1f`）/ `offF2 = 99.0%`、开灯 `SHaRC E_loc f0 = 100%` / 全房 `allIndF2 = 98.0%–98.2%` / 屏 GI `onF2 = 92.3%–95.4%` → `f30 = 98.3%–99.5%`；② F5 修复 `GpuScene` 同帧 `changesSince/effectiveContentRevision` + `recentTransformMask` 首动 0 帧即进 Plane-2 与同帧太阳 VSM，`gi-g3a-local-invalidation` `0` 全清，`rigid-body` `videoJod 6.621 → 6.840`；③ F6 `pg-seed-gi-lab / pillars` `pre_taa_hdr` `0.48%` 漏光零白边、1 px 奇列暗杆 `2.102× → 0.002×`；④ 静态 ADD 成本收回（全量 ISA 57/57 `0 B spill`，`84 / 129 / 112 VGPR`，同会话配对 ABBA `PASS +1.87% / +0.232 ms`，锁频 `hall P50 = 12.93 ms / P95 = 13.63 ms`、`modeledTimeCoverage = 1.00 / historyStormCount = 0`）；⑤ 固定相机 `moving-light` Cycles T1 序列 `PASS`（`videoJod = 8.138`、`oneFrameOffsetCaught 4/4`、`dynamic-coverage.json` 翻绿），11/11 GPU Oracle、`t2-check PASS (0.781%/0.882%)`、`zero-tax PASS` 与 8-seed Cycles 6 机位全线净胜（均 FLIP `0.2522 → 0.2512`、`hall 0.2575 → 0.2337`） | 已闭合（用户 2026-12-14 签认放行）；移动相机轨迹 `camera-sweep / combined` 归 `I/TSR-b`，现已进入 **V3 中期集成验收** |
| **V3 中期集成验收已闭合（方案 A 签认）** | 冻结基线 `27f40099`（RTX 2060 SUPER `8 GiB`，总收据 `.local/validation/v3-milestone-summary.json`）：① **8-seed Cycles 判定档与 `t1-judge-floor.py`**：6/6 机位 `displaySelfCheck` & `referenceTier` 全 `PASS`（`.local/diagnostics/compare-20261214-051329/gate.json`，均 `JOD = 7.987`、均 `FLIP = 0.2512`、中位 `0.2453`、`<0.1 = 11.5%`）；4-seed A (`0..3`) vs B (`4..7`) 互评证明引擎对两半样本漂移 `<= 0.0001 FLIP`，并如实标定 `corridor` 4-seed `gateResolvable = true`（`FLIP 0.0299 / JOD 9.726`），其余 5 个室内多跳机位 4-seed 噪声 `0.063–0.072`（V5 终局须扩样本）；② **物理闭合与 6 机位外部拆账**：`terms-check` **`PASS`**（RGB `<= 0.035%`，4/4 负控触发，`pendingRows = 2`）；6 机位 `component-ledger`（`.local/diagnostics/ledger-20261214-053747/`，闭合 `1.0001..1.0002`）精准归因剩余误差：`sun ~1.04×`、`localDiffuse 1.003–1.061×`、`diffEnvDirect 0.840–0.986×` 已基本对齐，~90% 误差集中于 `diffMultiBounce`（`0.588–0.801×`，`errShare -8.3%..-16.8%`）与 `specInd`（`0.505–0.778×`，`errShare -1.2%..-6.9%`），局部镜面 `localSpecular 0.595–0.761×` 归 **H2**；③ **单跳 T3 白炉与 S2–S5 种子回放**：`pg-t3-white-furnace` 13/13 **`PASS`**（`maxAbsError = 0.001 / maxEnergyGain = 0`）；`pg-seed-gi-lab` 6 机位 **`PASS`**（`leakPx = 0 / falseShadowPx = 0 / offsetAbsP95Px = 0`，S1–S5 零复现）；④ **全套 `Ruler-v2`、VRAM 与 4 合 1 动态组合**：`zero-tax` **7/7 `0 Pass / 0 B`**；`1.0× hall 12.93 ms / floor 13.32 ms`（`cov = 1.00 / η = 11.0%`）与 `0.67× TSR hall 8.12 ms / floor 8.21 ms`（`-37.2%` / `cov = 1.00 / η = 11.8%`），稳态 `historyStormCount = 0`；连续 300 帧 `70°` 甩头 `1.0×` **`tailStatus = PASS`**（`P50 = 14.09 ms / P99 = 15.70 ms / Max = 15.92 ms / P99/P50 = 1.114 / Max-P50 = 1.824 ms`）；真实唯一物理 VRAM 峰值 `pg-lighting-parity 1.0× = 505.70 MiB / 0.67× live = 247.06 MiB`；4 合 1 动态组合（天窗+动盒+绕行点光+体积云/降水/闪电 180 帧 `514.28 MiB`）**`PASS`**（`0` GPU 错 / `0` GI 全清 / `0` NaN）；承接 `27f40099` 冻结收据 `t2-check PASS`、`rigid-body` & `moving-light` T1 `PASS`、`57/57 ISA 0 B spill`；⑤ **真 GPU 封闭腔体多跳白炉（`t3-closed-cavity-furnace`）**：经 720 帧收敛曲线 + ABA 消融核验，确认**零能量增益（`maxEnergyGainRel = 0.0000`）与零 AO×GI 双压暗（AO 差 `0.0007`）**，并按原阈值如实暴露 3 处多跳亏损（`walls = 0.9325`、`allSpheres = 0.8302`、`dielectric = 0.7973`、`metal = 0.8631`、`metal seam = 4.09% > 2.5%`） | 已闭合（`17fdb701`）；3 处腔体多跳能量亏损与 `diffMultiBounce / specInd` 缺口正式挂账至 **H/M5 & H/M7** |
| **G 已闭合（`f4869570`，已签认）** | ① **G.1 `Uber-VT-Pure`**：解除 `GpuNativeMaterialScene.ts` `!usesVt` 封锁，60 个纯 VT 材质零 `switch` 单一 `Fast HW MRT` 归并（`g1VtPureMergedCount = 60`）；② **G.2 `MicroVisAttrInterpolate` 与方案 2 根因收口**：经 live WGSL + RGA + Nsight Graphics 实证将 `MicroVisAttr` 精准门控至 VT 核（`Boolean(program.virtualTextures)`）并将 `wind=true` 门控至含风场景，杜绝非 VT 场景 20 次空 `(0,0,0)` `ExecuteIndirect`（`-0.44 ms`）与 `64 B/px` 往返；③ **G.3 `8×8` 双位图 `POPC` 稀疏闭包池 + `Extended-Sparse HW MRT`（退役全屏 `RT3` 与 `Scope 365`）**：新增 Scope `376 Geometry/2B TileClosurePreAlloc`（`14 VGPR`、`0.0868 ms`、`η = 43.0%`）预分配无混合扩展瓦片 `Slab 1/2`，扩展大三角合入单趟 `Scope 364`（`RT0..RT2 = 16 B <= 32 B` Core WebGPU、`RT3 = 0 B`、`0.3294 ms / η = 33.8%`）零原子直写，混合边缘瓦片与 HZB Phase 2 经 `TileClosureCompactMixed`（`19 VGPR`）无损合并；`hall` `NativeSurface/compute-3` 从 `1.0023 → 0.0445 ms`（`-22.5×`）、`cmdP50` 从 `14.42 → 13.1534 ms`（`floor 13.4943 ms`）、`NativeSurface` 显存从 V3 `79.134 → 61.544 MiB`（整帧物理显存 `503.857 → 486.267 MiB`，净省 **`-17.59 MiB`**，非扩展场景全省 `31.64 MiB`）；④ **G.4 共面/溢出/双 Mip/`8-bit` 首顶点**：`g4aCoplanar = 0/2304` 污染、`hwIndices` 溢出零丢面、`1/8 VT Feedback` Halton 随机双 Mip、`zeux/meshoptimizer` `ProvokingMeshlet8Bit` `<= 256` 槽 100% 精确恢复；⑤ **G.5 全链路植被与稀疏 `N=3 SW-OMM`**：`SparseOpacityMicromapN3` 实测 `4096/4096` 逐比特零 Alpha 误差、`4.25 B/tri`、松针卡跳过率 **`96.44%`**；`foliage-shading-wind`（`backlitGain 2.23 / iblGain 1.272 / dynamicPatchReturnErrPx 0`）、`foliage-impostor`、`pine-needle-renderer` 全绿且零 `RT3` 依赖；⑥ **G.6a/G.6b 4 GiB VT 止血 + 单核 `TV-MicroNTC + u16 Guided-BC7`**：`4 GiB` 档守物理池主砍小贴图提升池 + 冷起突发并入 EMA；单核 `FusedMicroNtcGuidedBc7Bc5CS`（`<= 2 MiB` 环形暂存、`0 B` spill）24 物理页实测 **`0.5404 ms`**（`p0PsnrDb 42.57 dB`、`normalAngle 0.3894°`、`FLIP 0.0193`、`<0.10 = 99.98%`）。全套验收全绿 | 已闭合（用户签认放行 **H/M5**）；1650 Ti 跨卡 ABBA 与全量 V5 离线场景重烘后 Bistro Fresh-Profile 冷起复测归 **J** |
| **H/M5 已闭合（`804d8980`，已签认）** | ① **硬件对齐校准**：基于 Nsight GPU Trace + RGA 实证将 VBAO 正式定型为超薄半分辨率独立 Compute Pass + Pass 2B 复用 GI 双边权重（禁止再往 97 VGPR Pass 2B 硬塞重循环），校准 `Merged-CWBVH-8` 双零溢出与真实 GPU 时间戳 `kRays/ms` 门禁，补齐 `pipe_xu` 算力下限与严禁锁频跨频换算护栏；② **Track A（`Merged-CWBVH-8` + 4 三角 GPU Morton 微叶子 + `O(1)` 预解析根表 + 拆核 `opaque-omm` / `full` 双模 H2 阴影入口）**：`WG=64`、`80 B` 量化节点、`36 B/tri`、TLAS 预写 `gi_instance_cwbvh` 消除热循环二分、`6.00 KiB` LDS（Turing `5` blocks/SM）、`O(1)` 原子 64-Bin 排序；RTX 2060 SUPER 真实 `1935 MHz` Boost GPU 时间戳（262,144 射线 / 64 实例 / 73,728 三角）：`shadowOpaque (opaque-omm)` **`0.3505 ms`（`747.9 kRays/ms`）**、`coherent` `sort 0.1262 ms` + `pureTrace 0.7667 ms`（**`341.9 kRays/ms`**）+ `resolve 0.0586 ms`、`incoherent` `pureTrace 1.8371 ms`（**`142.7 kRays/ms`**），双界面玻璃菲涅尔/Beer 透射误差 **`0.00000`**、`SW-OMM 32/32/0`；③ **Track B（超薄半分辨率 `32-bit VBAO` + `Bitmask-GGX` + 条件区间比 `W_micro(ρ)`，彻底退役 `ContactAoPass` 与 7 个 `XeGtao*` 文件）**：0 `inverseSqrt` 有理地平线映射 + `2×2` Checkerboard 帧间抖动 + 100% `< 0.35 m` HZB 覆盖 + Pass 2B 单循环复用 GI 6×6 LDS 权重；`1935 MHz` ABBA 实测 **`VBAO half-res = 0.2233 ms` + Pass 2B 增量 `+0.0575 ms` = 合计 `0.2808 ms`**（较旧 `ContactAoPass 0.48 ms` 快 **41.5%**、较 `XeGTAO 1.396 ms` 快 **5.0×**）；④ **Track C**：`t3-closed-cavity-furnace` `allSpheres 0.8302 → 0.9074`；6/6 GPU Oracle、70/70 ISA `0 B spill`、8-seed Cycles 6 机位 6/6 全线净胜（均 `JOD 8.0578 / FLIP 0.2233`） | 已闭合（`804d8980`）；`gi_cwbvh8_trace` 完整 watertight 吞吐优化与 1650 Ti 交叉收据归 **J** |
| **H2 已闭合（`V2-H2-Ultra` 阴影终局，RTX 2060 SUPER `1920–1935 MHz` 解锁 Boost 全栈收口，待用户目视签认）** | ① **Pillar 0（`VSM 2.0` 无边距单池 + `vsm_cull_aux` 剔除 + `N=3 SW-OMM` 端到端接入）**：彻底退役 `VsmResources` 静态双池（`staticAtlasBytes = 0 B`），`VSM_BORDER = 0`（`4096²` 单池），新增 `vsm_cull_aux` 8×8 Min/Max PageHZB + `8×4` 膨胀 `ReceiverMask`，端到端将 `SparseOpacityMicromap` (`N=3 SW-OMM`) 接入 `VsmGeometryRaster` 与 `FrameProgramLowering.syncShadowOptics`（松针跳过率实测 **`94.14%`**，`SHaRC 2.0` 无边距太阳可见性自洽）；② **Pillar 1（3 阶段混合光追太阳阴影 `SunShadowPass` + 后验方差椭圆 `SIGMA-Pyramid`，彻底退役 `BendScreenSpaceShadowsPass` 与 `bend_sss.ts`）**：`ClassifyAndPreMarch`（编译期特化 `"smrt"\|"point"\|"debug"` + `hasRt2`，1-FMA Reverse-Z 0–25 cm `groundCoverDepth` 预步进 + 带日盘锥角余量 PageHZB 短路，**`52 VGPR / 512 B LDS / 0 B spill`**，`0.2326 ms / η = 39.8%`）→ `Cwbvh8ActiveTiles`（`WG=64` 8×8 满占用，双界面有色玻璃透射 `glassRgRatio = 3.69`、`0.6287 ms / η = 27.2%`）→ 融合单 Pass `SIGMA-Pyramid`（去 Halton 抖动漂移 + 深度感知 `2×2` 双线性时域重投影 + 均一晕圈快路 `DilateAndPyr0` + 椭圆解析，`0.5248 ms / η = 24.7%`）；③ **Pillar 2（无偏三核 `MegaLightsV2` 退役 `32 B/px` ReSTIR Mode B 与 `158°` 假针孔 `RectAreaLight`）**：确定性分瓣奇偶（严禁按命中跳过写 0）、最多 2 次纯 ALU Heitz `VNDF` + 解析 `MRP` 回退、`ML_HOLE_SENTINEL` 防失遮挡高光污染、完整 OpenPBR 1.1 清漆 + Karis 球光展宽直接光照、`16 B/px` RGB9E5 持久历史（`restirReservoirBytes = 0 B`），拆为 `PrepAndDirect` → `Cwbvh8Trace`（`WG=64` 仅派发活跃半像素）→ `TemporalAndReBlurLite`（`54 VGPR / η = 30.4%`）；④ **Pillar 3（`SharedShadowVolumePass` `64×36×32` 体积阴影体）**：按需启用（雾关闭时严格 **`0 Pass / 0 B`**，开启 `1.125 MiB`）；⑤ **全栈实测（RTX 2060 SUPER `1920–1935 MHz`）**：10 个点名单测 **`61/61`**、19/19 H2 核 RGA ISA **`0 B spill / 0 error`**、6/6 GPU Oracle 全绿（`card-h2-v2-ultra-shadows` 5/5 门禁 + `vsm-foliage-static-dynamic` + `local-vsm` + `fog-m4-renderer` + `post-process-l3` + `card-h-m5-cwbvh8-vbao`）、`terms-check 3/3 PASS (<= 0.035%)`、`pg-t3-white-furnace PASS`、`zero-tax 4/4 PASS (0 Pass / 0 B)`、`1.0×` 300 帧 `--motion` 双机位 **`tailStatus = PASS`**（`hall P99/P50 = 1.084 / Max/P50 = 1.145`、`historyStormCount = 0`）、**8-seed OpenPBR 1.1 Cycles 6 机位（`.local/diagnostics/compare-20261214-183106/`）6/6 JOD 全线净胜 Card H/M5（均值 `JOD 8.0578 → 8.1007 (+0.0429)`、均值 `FLIP 0.2233 → 0.2203 (-0.0030)`，首次突破 `8.10` JOD；`shafts +0.097 / hall +0.047 / corridor +0.043 FLIP -0.0088 / glass FLIP -0.0094`）** | 已闭合（待用户目视签认后放行 **I/M6**）；诚实记账：① `pg-lighting-parity` 因首次为 `Corridor light box` 开启真光追矩形面光阴影 + 混合光追太阳阴影，`1.0× hall` `cmdP50 13.52 → 18.29 ms`（`0.67× TSR 8.55 → 10.78 ms`），`MegaLights/PrepAndDirect (2.77 ms / η=6.7%)` 与 `Cwbvh8Trace (1.88 ms / η=9.9%)` 记入 Roofline 待压优项；② 既有 `restir-di-parity` Case 2（`TSR-a` Period-8 Halton 清漆 `2.2–2.9%` 抖动，Mode A 零 H2 代码介入）归 **I/TSR-b** |
| **I/M6 已闭合（`d32c6f00`，RTX 2060 SUPER `1920–1935 MHz` 解锁 Boost）** | ① Froxel 参与介质接通纯只读（`0` 原子）`L1/L2 World SDF` $V_{\text{sky}}$ / 墙体点光遮挡 + `SHaRC 2.0` + 0 帧 `SkyCloudField SH-L2` Funk-Hecke HG 卷积，Froxel 活跃时彻底退役 `LightShaftsPass`（`0 Pass / 0 B`）；② 新增面向任意三角网格的 `SolidGlassRefractionPass`（Scope 386/387，双界面 `CWBVH-8` Snell + 全内反射 + Beer-Lambert 色散）与 `RefractiveCausticsPass`（Scope 384/385，无折射材质 `0 Pass / 0 B`）；③ 补齐 `term_media / term_transmission` 捕获（`terms-check pendingRows: 2 → 0`）；④ 实测：`card-i-m6-media-glass` 5/5 PASS、Blender 5.3.1 OpenVDB `W-T1` PASS（`bounces 64 vs 128` 截断差 `6.42e-8`、银边比 `18.27×`）、4/4 ISA `0 B spill`、`1.0× hall/floor/atrium 16.89 / 17.16 / 17.22 ms` 零退化、`zero-tax 4/4 PASS`、8-seed Cycles 6 机位均 `JOD 8.0988 / FLIP 0.2224` | 已闭合（`d32c6f00`）；`Separate Translucency` `R5` `<1.0×` 时域稳定接力至 **I/TSR-b** |
| **H/M7 初版合入（`ab65894b`；人工目视审查否决反射画质，由 `H/M7-R` 返工）** | ① 彻底退役旧 `SssrRuntime`，一次切换为 4-Scope 解耦 `HybridReflectionsRuntime`（`388 ClassifyBinSort` 64-Bin + `2×2` LDS 曲率 $\kappa$ + 双瓣清漆 Regime 1/2 分治 → `184 TraceGeometry` `Hi-Z / CWBVH-8 (r<0.25) / World SDF (0.25..0.55)` → `389 ShadeHits` 互斥拆核 `ShadeScreen (70 VGPR)` + 紧缩 `ShadeWorld` → `185 Denoise` 12×12 LDS + `R9/R4`，关态 `0 Pass / 0 B`）；② 扩展 `GiCwbvh8ShadowOptics` 至 `48 B`（`surfaceMeta`）与 `GiSurfaceCache` Tier-1 冷启动让路（`hall` 天花零反弹 `44.3% → 2.4%`）；③ 实测 `mirrored-object-move` 翻绿、8-seed Cycles 均 `FLIP 0.2224 → 0.1362`；但实图目视暴露 4 项硬伤：① 静态屏外 CWBVH-8 命中走 `122 VGPR` `gi_world_radiance_cone_ex` 致铬球/条 2 地板满屏 `12.5–25 cm` SHaRC 体素色块；② 默认半分辨 `low-rate` + Pass 2B 2×2 双边上采样致清漆球灯带虚线、清漆木地板金球倒影撕裂；③ 条 3 半粗糙地板（`r>=0.25` 退回 `0.50 m` SDF + 单趟 `5×5` + `32×` 宽松帽）满屏椒盐噪点；④ 2060S `1.0×` 反射总耗时高达 `2.04–2.40 ms` | **待专项返工卡 `H/M7-R` 终局修复**（先拆 6 子 Pass 时间戳定根因，再实施命中点直光+单 LOD 纯间接解耦、全内部分辨率 `rate=1` + 三级自适应追踪 + `CWBVH-8` 扩至 `r<0.40`、真多级 Specular Denoiser、三档 Specular ROI 独立门禁、真 GPU 封闭白炉与 4 组 1:1 裁剪目视签认） |
| **I/TSR-b 初版收口（RTX 2060 SUPER 实测落盘；`G-SR1 ΔvideoJod` 挂账 `H/M7-R` 复验）** | ① **根治 `restir-di-parity` Case 2（`2.706% → 0.0376% <= 0.5%`，5/5 GPU Oracle 全 PASS）**：删除跨步相关 `restir_ign_step_fast` 改用无冲突 `4 KiB` LDS 单 `U` 逆 CDF + 24-bit Weyl 旋转；修 `SparseTileClosurePool` 小分辨（`<=300k px`）`1.0` 容量与高分辨异步水位扩容防静默丢瓦片；迁移 Mode B 断言至 `restirReservoirBytes === 0` + `megaLightsV2HistoryBytes = W*H*16`；② **接入 `R9/R4` 与升级 `R5` 独立透明**：`NativeTaaRuntime` 延迟解析 `reflectionState`（关态 `0 B`）、退场 Pass 2B 静态 `0.45` 盲反应度；`NativeTransparency` 升至 `@compute 8×8` 9-tap 去振铃 Lanczos2 + 曝光补偿时域稳定（`separate_translucency_composite_r5 82 VGPR / 0 B spill`，`separate-translucency` `0.67× == 1.0×` 逐像素一致，关态 `0 B`）；③ **解耦 `"balanced"` 几何 LOD**：`sseThreshold = 1 / peripherySseBoost = 0`；④ **60 FPS 连续样条视频与 `G-SR1` 标定**：`combineT1SeedEnsemble` 导出 `halfA/halfB`，2-seed 128 spp 瞬时快门 Cycles 自噪声 **`9.800 JOD >= 9.7` PASS**、`resolution-switch (1.0→0.67→1.0)` **`PASS`**（`dynamic-coverage.json` 翻绿）、Roofline `1.0× 16.839 → 0.67× 10.608 ms` 净省 **`37.0% >= 30%` PASS**（`cov=1.00, storm=0`）、静态清晰度几乎等价（`ΔstaticJod = 0.046`、`sharpness 0.9905 vs 0.9850`），但 `live/T2` `ΔvideoJod = 8.322 − 7.638 = +0.684 JOD > 0.15`（`temporalPenaltyJod -0.265 → +0.373`，源头为 `0.67×` 半分辨反射在光泽地板的时域闪烁） | 初版收口提交；`G-SR1` 随 **Card `H/M7-R`** 全分辨反射 + 多级降噪落成后复测，GTX 1650 Ti 实测留待第二设备在 **J** 补齐 |
| `USGRF` 六大支柱、`G + D/M8` 表面/闭包/冷 PSO、`G.6` 单核 VT 超压缩、`H/M5` `Merged-CWBVH-8` + 半分辨率 `VBAO`、`H2` `V2-H2-Ultra` 阴影终局、`I/M6` 介质/玻璃、`H/M7` 初版与 `I/TSR-b` 已合入 | [架构 V2 §3.1–§3.3、§4、§5.2、§6.2–§6.4、§8.1–§8.2、§9.2](eengine-endgame-architecture-v2.md#31-唯一-winnerhybrid-2b-uber-零分支主表面与-microvisattr-微三角解耦前端)已定型全链路架构与硬件总账；全量 ISA 审计 `0 B spill` | **当前开工：专项返工卡 `H/M7-R`（HybridReflections v2 画质与 Roofline 终局修复）** → 复验 `G-SR1` → **J** |

**交接规则。** 本节维护进度和下一步，[资格矩阵](#a-的三段提交与资格矩阵)限定测量能支持哪些结论。§2.6–2.8 是 A 的历史记录。新发现直接记到最先能修复它的生产模块，避免在 R0 前置范围内累计后续专项。实测与原始收据分别归[统一账本](../performance/README.md)和 `.local/`。

**物理判定分辨率与 `T2` 适用域铁律（2026-12-13 加固）。**
1. **`1.0×` 物理对标口径**：B–H 各卡的光传输物理对标一律在 `renderScale: 1.0` 下执行。默认 `0.67` 的工具（如 `video-parity`）在 B–H 物理卡中显式传 `1.0`，而 `0.67` 超分重建误差与整帧盈亏单列在 `E − U` 层由 `TSR-a / TSR-b` 专责考核。将 `TSR-a` 置于 `E/F/G` 之前是为了先消除 `1.0×` 与 `0.67×` 共有的 `Q12` 凹映射暗化（`-4.3%`）、`R10` 同实例自遮挡失明及确定 `-1.58` MIP 偏置下的真实 VT 页压力。
2. **`T2` 严禁冒充 GI/反射物理真值**：`T2 (U)` 冻结世界累积 `pre_taa_hdr`，但上游 `SHaRC 2.0`、`GiScreenProbes` 与 `HybridReflectionsRuntime` 的自身历史、缓存状态与任何残余有偏近似仍原样保留在 `U` 中。因此 **`T2` 只能审判 `TSR` 重建器（`E − U`）**；GI、反射、微缝 `AO_mb`、动态天空云体、闪电与体积雾的物理正确性必须直接对 **`T0` 解析解、`T1` 多子线性集成 Cycles（`--require-judge --seed-count 8..16`）与 `T3` 封闭腔体多跳白炉（`detectClosedCavityFurnace`）** 判定。

**接入基线。** 当前工作树基线已闭合 **Card C**（`32306f1c`）、**Card D**（双卡收口）、**`TSR-a（a0–a4）`**（用户 2A 拍板 + 双卡收据）、**Card E**（`53599d0b`）、**Card F**（`8a87f8bc` + `27f40099`）、**`V3 中期集成验收`**（`17fdb701`，方案 A 签认闭合）、**Card G**（`f4869570`）、**Card H/M5**（`804d8980`）、**Card H2**（`7232b5a0`）、**Card I/M6**（`d32c6f00`）与 **Card H/M7**（`HybridReflectionsRuntime` 64-Bin + `R9` + SHaRC 消噪，RTX 2060 SUPER `1920 MHz` 全栈收口），当前推进 **I/TSR-b** → **J**。接手时记录 HEAD、受影响文件实际内容、生成 WGSL 与产物指纹。缺少合格速度、亮度、计时或内存信号时，涉及该信号的决策保留待验证。文中 `文件:行` 落笔前按符号复核，失配的行号不作为证据。

| 次序 | 交付闭环 | 主要依赖 | 先做的理由 | 进入下游所需结果 |
|---|---|---|---|---|
| A / R0 / B | 可信对照、判定档校准与无偏光源集合 | 已于 `c7b279e9` 闭合 + `Ruler-v2` 就绪 | 建立无偏局部光集合、观看几何、`32 ns` 计时自证与完备 Roofline/多子集成标尺 | Q1–Q17 与 `Ruler-v2` 标尺已就绪 |
| C | `SHaRC 2.0` 压实缓存底座、`L2 ±161 m` SDF、4C 命中材质与 `T2` 复位 | B 已闭合光表、`Ruler-v2` | 先消除 `262,144` 全表盲扫（`1.84 ms`）、哈希断链、64 脏盒截断、`±40 m` 远场逃逸与 `T2` 重访漂移 | 活跃压实缓存、三级 SDF 覆盖标志、4C 材质队列与 `t2-check.mjs` 二次到访合格 |
| D | 唯一物理资源账、关闭态 `0 B`、冷 PSO `override` 破壁、VSM 三角发生量预算、静默基线流送与 ABBA 标定 | B/C 真实高水位、`Ruler-v2` `auditPsoColdCompileAndStreamingTail` | 消除 `12+` 主循环同步管线冻结、`47.6–110.1 s` 冷编译墙、`:34` `<= 4096` VSM 旁路与 `:50` `18.33 ms` 60 Hz 常数，锁死物理账与 ABBA 基线 | 唯一物理峰值、关闭态零残留、`0` 同步 PSO（冷起 `< 4.0 s`）、流送 `P2` 达标与 ABBA 标定落盘 |
| TSR-a | 3-Pass TSR v2 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP 冻结 | C 的可复现 `T2`、D 的资源账与 ABBA（`a0/a1` 已就绪） | 先消除重建侧 `4.3%` 暗化（`Q12`）、`0.9990` 高光截顶（`R12`）与同实例自遮挡失明（`R10`），杜绝跨模块归因污染 | 落盘 `a2` 基线，过 `G-SR0` 与 `T-SR1`，3-Pass 一次切换并冻结内部分辨率链 |
| E | `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 天光-反弹解耦、`512²` 天气空间场与 `H31` 消偏 | B、C、TSR-a、`Ruler-v2` 多子集成与封闭腔体白炉 | 一次性打通动态天空/体积云/闪电对 GI 与反射的 `0` 帧共源供给，消除 `63.97` `f16` 截顶并以 `0 B` 增量将中粗糙光泽误差降 `4.5×`、自然拆出 `EnvDirect/MultiBounce` | 0 帧云/闪电响应（0 鬼影）、主次命中干湿/积雪本征一致、11 项分项与多跳白炉闭合 |
| F | `M3b` 动态近场六类问题与 `SHaRC 2.0` 快慢双窗同帧重置 | B–E 及 TSR-a（已闭合 `R10`） | 激活 `SHaRC 2.0` 快慢双窗（`M=2/M=24`）方差触发重置（`T_95% = 1` 帧，0 黑块），闭合动态灯、薄件与阴影页跳变 | 六类动态判例与 `W6` 3 帧闪电脉冲全部 `0` 帧响应闭合，获 V3 资格 |
| V3 | 中期集成验收（多子集成 `T1` + 多跳白炉 + 完备 Roofline） | M4、E、F、TSR-a | 在进入主可见性与 `Merged-CWBVH-8` 大切换前冻结无偏物理基线与真实性能账 | 六机位（`--seed-count 8`）、S2–S5、动态组合与 Roofline（覆盖率 `>= 85%`）集中通过 |
| G | `Hybrid 2B-Uber`、`MicroVisAttr`、`8×8` 变长 OpenPBR 闭包池（退役 `RT3`）、全链路植被与 `G.6` 单核 VT 超压缩流送 | V3、D 的 `override` PSO 基础设施、TSR-a `-1.58` MIP 偏置 | 解除 `!usesVt` 与 `24` 类断崖，以 `8×8` 双位图 `POPC` 池退役 `31.64 MiB RT3` 与 `40 B Scope 365`，闭合共面/溢出/双 Mip/`8-bit` 首顶点与密林光学，并以 `G.6a` 零重烘显存/突发止血 + `G.6b` 单核 `TV-MicroNTC + u16 Guided-BC7` 消灭 `TryMode137CS` `3.04 ms` 转码长尾与 `600 ms` 糊贴图滞后 | 主表面提速 `2×–3×`、`RT3` 退役（`0 B` 全屏）、OpenPBR 多瓣与密林覆盖/透射全绿、`4 GiB` VT 显存 `<= 194–208 MiB`、24 物理页单核直出 `<= 0.50 ms` 且 `FLIP <= 0.045` |
| H | `Merged-CWBVH-8`（含稀疏 `N=3 SW-OMM` 与通用玻璃透射阴影入口）、内联微缝 `AO_mb`（退役 `ContactAoPass`/`XeGtao*`）与 `HybridReflectionsRuntime`（交付 `R9`） | M5 需 V3、F、G（稀疏 `N=3 SW-OMM`）；M7 另向 TSR 输出 `R9` | 以 `WG=64` 满占用 `Merged-CWBVH-8` 释放 `21.8×/4.4×` 软件光追吞吐，向下游 `H2` 暴露支持 `ray_end_bias`、稀疏 `N=3 SW-OMM` 与通用双界面菲涅尔/Beer 有色透射的短程阴影入口，消除独立 AO Pass 并扩镜面覆盖至 `r < 0.25` | `0 B` spill、`ContactAoPass` 与 7 个 `XeGtao*` 退役（`0 Pass / 0 B`）、双模阴影入口就绪、粗糙度连续无接缝、`R9` 虚像运动就绪 |
| H2 | **校准版 `V2-H2-Ultra` 阴影终局**：`VSM 2.0` 单池（默认 `4096² = 64 MiB`）+ `25cm groundCoverDepth` 预步进 + 后验方差椭圆 `SIGMA-Pyramid` + Heitz `GGX VNDF` 分瓣多光解调 + `64×36×32` 共享体素/透明阴影体 | G（稀疏索引 `N=3 SW-OMM`）、H/M5（`Merged-CWBVH-8` 双模阴影入口） | 根治 `72×72` Z-Cull 失配、双倍静态 Atlas 与 `32 B/px` ReSTIR Mode B 水库显存占用（净省 `-67~-79 / -470 MiB`）、草海/简化代理/WPO 风影断链、松针 `8.45 ms` 热点、`FFX_DNSR` `N=2` 切帧失真、UE 5.8 柱后高光穿透及透明/体积雾失影 | `0.53°..5°` 太阳（含 `N=2` 切帧）与柱后高光遮挡面光对齐 Cycles `T1`、`0 px` `SMRT` 斜射切影、松林 VSM `<= 1.8 ms`、`16–128` 混合灯 `<= 1.2 ms`、`0 B` spill，退役 `BendSSS` 与 `32 B/px` ReSTIR 水库并移交 `I/M6` |
| I | Froxel `(LocalGI, V_sky, 64×36×32 ShadowGrid)` 耦合（退役 `LightShaftsPass`）、实体玻璃折射/通用焦散与 `TSR-b` 终局闭环 | M6 需 E、G、H/M5、H2（`VSM 2.0` + `64×36×32` 共享有色阴影体）；TSR-b 消费 H/M7 `R9` 与 M6 `R5` | 闭合室内外体积雾分段恒等式（直接采样 `H2` `VSM 2.0` 与 `64×36×32` 有色透射阴影体，消除 `+28,560%` 室内雾漏光、重复光束与 `shafts/glass` 体积失影）与实体玻璃折射/独立按需通用焦散，最终以 60 FPS Cycles 瞬时快门视频与 `G-SR1` 锁死 `0.67×` 生产档 | 同密度 OpenVDB 体积 T1 闭合、`LightShaftsPass` 退役、`G-SR1` 与 60 FPS `live/Cycles` 双达标 |
| J | 双设备、跨场景发布资格总决算 | 全部生产变更 | 在 GTX 1650 Ti（`4 GiB`）与 RTX 2060 SUPER（`8 GiB`）共同工作集与极限准入集做总决算 | 正式证据、全生命周期 P1–P5 达标及用户实机目视签认 |

```mermaid
flowchart LR
    A["A1-A3 / R0a-R0b / B · 已闭合"] --> RV2["Ruler-v2 标尺加固 · 已就绪"]
    RV2 --> C["C · 已闭合：SHaRC 2.0 压实 + L2 ±161m SDF + T2 复位"]
    C --> D["D · 已闭合：物理资源账 + 关闭态 0B + 零同步 PSO + ABBA 标定"]
    D --> TSRa["TSR-a · 已闭合：3-Pass 核心移植、真 Bug 收口与 Q12/R12 消暗"]
    TSRa --> E["E · 已闭合：USGRF 零帧天空云闪电 + octFiltered 解耦 + W5 天气 + OpenPBR 清漆"]
    E --> F["F · 已闭合：SHaRC 双窗 1帧重置 + M3b 六类动态"]
    F --> V3["V3 · 已闭合（方案 A 签认）：中期集成验收"]
    V3 --> G["G · 已闭合：Hybrid 2B-Uber / Extended-Sparse HW MRT / 稀疏闭包池 / SW-OMM / MicroNTC"]
    G --> HM5["H/M5 · 下一串行卡：Merged-CWBVH-8 + 内联微缝 AO_mb（退役 ContactAO/XeGtao）"]
    HM5 --> H2["H2 · V2-H2-Ultra：VSM 2.0 单池 + 25cm 深度预步进/椭圆 SIGMA + Heitz VNDF 分瓣多光"]
    H2 --> IM6["I/M6 · Froxel (LocalGI,V_sky,64x36x32 阴影体) + 退役 LightShafts + 实体玻璃/通用焦散"]
    IM6 --> HM7["H/M7 · HybridReflections (r<0.25 精确三角) + R9 虚像运动"]
    HM7 --> TSRb["I/TSR-b · R5 透明 + 60FPS Cycles 瞬时快门视频 + G-SR1"]
    TSRb --> J["J · 双设备总验收与目视签认"]
```

整条主线在单一 `master` 工作树上逐卡串行合入与取证；仅只读源码分析、离线脚本准备或公式推导可在不占 GPU 锁的前提下预先梳理。G 的薄表面竞争方案被否决时，冻结经纠正的现役 2B++ 接口即可推进 H。

### 1.1 原路线与 V2 `USGRF` 的执行关系

按实际消费的产品承接[原光照路线](eengine-lighting-shading-architecture-2026-12.md)中 M4 → M3b → V3 → M5 → M6 → M7 的先后约束，并将原路线中割裂的天气（M6）、GI（M3b/M5）、反射（M4/M7）与 AO 统一收束进 **`USGRF` 六大支柱**。原计划 §4 中未压缩 `WG=64 + 24 KiB` 二叉栈、纯 `3D Split Radiance Cascades`、逐像素软件 `ReSTIR GI`、9 系数 `L=2` `SH-Exp` 全局光泽、全 Compute 直出与无 Tensor Core 神经重建均已按定量推算记录否决边界。

| 生产边界 | 必需输入 | 定型收束与后置边界 |
|---|---|---|
| M4 与 E（`USGRF` 辐射源 + 方向解耦） | B 的无偏光表、C 的 `SHaRC 2.0` 压实缓存、TSR-a 无暗化基座、`Ruler-v2` 多子集成与封闭腔体白炉 | 在 E 卡直接落成 3 级 `16 m` 云 BSM、`64×64×16` 云光照体、`0.06 ms` 零帧 `SkyCloudField`、`octFiltered` 方向天光解耦与 `512²` 天气空间场，不必拖到 I 卡才让 GI 看见动态云与闪电 |
| M3b = F | A–E 稳定产品与 TSR-a `R10` 深度去遮挡 | 在 F 卡激活 `SHaRC 2.0` 快慢双窗（`M=2/M=24`）方差重置（`T_95% = 1` 帧），一次性闭合动态灯、快门、云内闪电与近场阴影六类动态判例 |
| V3 | 原六机位（`--require-judge --seed-count 8`）、S2–S5、动态组合、封闭腔体白炉与完备 Roofline（`modeledTimeCoverage >= 0.85`） | 扩场景（Bistro / Sponza / 密林 / 暴风雪连续轨迹）在 G–J 验收 |
| M5、H2、M6、M7 | G 冻结表面与植被稀疏 `N=3 SW-OMM` 产品。H/M5 先落地 `Merged-CWBVH-8`（含双模阴影入口）与内联微缝 `AO_mb`（退役 `ContactAoPass` 与 `XeGtao*`）；**H2 紧接消费 `Merged-CWBVH-8` 与稀疏 `N=3 SW-OMM` 落地校准版 `V2-H2-Ultra`（`VSM 2.0` 默认 `4096²` 单池、`25cm groundCoverDepth` 预步进 + 后验方差椭圆 `SIGMA-Pyramid`、Heitz `GGX VNDF` 分瓣多光与 `16 B/px` 解调降噪、通用网格双界面菲涅尔/Beer 有色透射阴影与 `64×36×32` 共享体素阴影体，同批退役 `BendSSS`、`LocalVsm` 针孔假面光与 `32 B/px` ReSTIR Mode B 水库）**；I/M6 直接消费 `VSM 2.0` 与 `64×36×32` 共享阴影体落地 Froxel `(LocalGI, V_sky)` 耦合（退役 `LightShaftsPass`）与实体玻璃折射/通用焦散；H/M7 落地 `HybridReflectionsRuntime`（`r < 0.25` 精确三角 + `R9` 虚像运动）；I/TSR-b 完成最终视频闭环 | 生产侧一次切换并同步删除退役 Pass、双倍整张静态 Atlas 与死代码文件，不留双套冗余开关 |
| M8 与 J | D 对 M8 既有实现做增量复核，补唯一物理分配账、PSO 与长尾；J 在 1650 Ti 与 2060S 双卡总决算 | 缺场景、缺卡、缺光路一律如实标待验证，绝不降低门槛或用日历日期关闭 |

### 1.2 产品所有权边界与单树单卡串行排程

**单树单卡串行原则（2026-12-12 用户确定）。** 全引擎重构不再拆分多棵 `git worktree`，也不做多卡或多模块并行编码合入；全程在单一 `master` 工作树与单块目标 GPU 上按模块卡严格串行推进。下表三大产品域用于约束**单次改动的职责与文件所有权边界**（缩写路径相对 `engine/src/`）。

| 产品所有权域 | 长期负责的产品与主要写入范围 | 向下游串行卡移交的不变量与证据 |
|---|---|---|
| 1 · 辐射源、光照与材质域 | `render/environment/`（`CloudResources.ts`、零帧 `SkyCloudField`、`FogView.ts`、`WorldWeatherClipmap`）、`render/lighting/`（含 `OpaqueDeferredLightingPass`、太阳 `SunShadow / SIGMA-Pyramid`、Heitz `VNDF` 分瓣多光解调与 `64×36×32` 共享阴影体）、`GiLightGrid.ts`、`GiHitMaterial.ts`、`shaders/clouds.ts`、`shaders/atmosphere/`、`shaders/native/native_surface_weather.ts`、`shaders/opaque_deferred_lighting.ts`、`shaders/restir_di.ts`、`render/reflections/HybridReflectionsRuntime.ts`（原 `SssrRuntime.ts`）、`shaders/sssr/`、`NativeTransparency.ts` | 同帧共源的 3 级 `16 m` 云 BSM、`64×64×16` 云光照体、0 帧 `SkyCloudField`、`512²` 天气本征场、`octFiltered` 解耦 `EnvDirect / MultiBounce`、太阳 `25cm groundCoverDepth` + `CWBVH/SMRT` + 椭圆 `SIGMA`、Heitz `VNDF` 分瓣面光/多光、通用网格透明有色阴影、微缝 `AO_mb`、实体透射段 `(T,S)` 与 `R9` 虚像运动。退役 `PhysicalSkyIblResources` 分帧节流、`ContactAoPass`、`XeGtao*`、`LightShaftsPass`、全场景 `BendSSS` 与 `32 B/px` ReSTIR Mode B 水库 |
| 2 · 几何与分层查询域 | `render/gi/` 与 `shaders/gi/` 中 `Merged-CWBVH-8`、三级 `±161 m` `GiWorldSdf`、`SHaRC 2.0` 压实表面缓存、屏幕探针与 4C 材质路由队列，`ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、`ShadowMeshletBounds.ts`、`render/vsm/*`、`shaders/vsm/*`、可见性、植被与几何烘焙（含稀疏索引 `N=3 SW-OMM`） | 唯一 winner 表面与命中身份、`VSM 2.0` 无边距 `64×64` 单池（`HPB + SMRT 膨胀 8×4 ReceiverMask + receiver_min_rz + 8×8 PageHZB + DeferredInvalidationBudget <= 48` + Selected-Light Local VSM）、`WG=64` 满占用 `Merged-CWBVH-8`（含稀疏 `N=3 SW-OMM` 与通用透明透射阴影入口，`0 B` spill）、`HIT / CLEAR_TO_END / ESCAPE / UNKNOWN` 四态覆盖证明、`T_95% = 1` 帧双窗缓存及 `T2` 冷态可复现复位 |
| 3 · 执行、资源账与时域重建域 | `ResourceAccounting.ts`、VG/VT 驻留、流送、PSO、FrameGraph、`RenderTargets.ts`、`TemporalFabric.ts`、`FinalPixelAbi.ts`、`NativeTaaRuntime.ts`、`SurfacePresentPass.ts` | 唯一物理分配去重与最后 fence `0 Pass / 0 B`、设备准入、`Ruler-v2` 完备 Roofline（`modeledTimeCoverage >= 0.85`）、深度/收敛历史与 [3-Pass Native TSR v2](eengine-endgame-architecture-v2.md#72-3-pass-有状态-native-tsr-v2-架构与否决边界) |

#### 从 C 到 V3（单卡串行施工总表）

| 串行次序 | 核心改动范围（按产品域解耦验证） | 整卡闭合与进入下一卡的硬条件 |
|---|---|---|
| **1 · C `SHaRC 2.0` 压实底座、`L2 ±161 m` SDF 与 `T2` 复位（已闭合）** | ① 二分并修复 `t2-check.mjs` 同机位二次到访（`A→B→A` / `A→A`）漂移与 `floor` 尾窗漂移；② 将 `gi_surface_cache.ts` 升级为墓碑安全开放寻址 + **活跃单元 GPU 压实派发（`~2.4k–3.2k` 活跃 cell/帧，废除 `Scope 326` `262,144` 全表盲扫 `1.84 ms`）** + **`SH-L2` 屏幕探针就地回灌** + 无偏 `UNKNOWN` 保持（禁 `validRays` 有偏重归一化）；③ 空间页联合脏位图替代 `64+64` 脏盒截断；④ `GiWorldSdf.ts` 增设 **Level-2 远场级联（`2.0 m` 体素 → `±161 m`，`+4.0 MiB`）** + 每页 `4 B` 覆盖原因位 + 超限代恢复；⑤ `GiSceneMaterials.ts` 落地 `4C` 计数-扫描-散射命中材质队列（消除 128 路由 `VOID` 黑块）与 20 层安全查询边界 | **已闭合**：点名单测 43/43 + 6 项 GPU Oracle 全绿；`t2-check.mjs` `PASS`（`resetABA = 0.94%`、`resetAA = 0.87%`、`floor` `tailRise240 = -0.67%`）；1650 Ti `Scope 326` `1.84 → 1.092 ms`（单体 `update_trace` 与 `WG=1` 拆核归 H/M5） |
| **2 · D 唯一物理资源账、关闭态 `0 B`、冷 PSO/M8 长尾根治与 ABBA 标定（已闭合）** | ① `ResourceAccounting` 六态唯一物理账 + 现役 `engine/src/render/` 19/19 文件与 `GPUNativeBufferAllocator` 全量收编 + `4/8 GiB` `GpuVramGovernor` 参数化；② 全子系统（7 项）关闭态最后 fence `0 Pass / 0 B`；③ 清零主循环同步管线编译 + 单 `GPUShaderModule` WGSL `override` 特化 + 通用 2-PSO `1/8 HW VT Feedback`；④ 删除 `vsm_foliage_wpo.ts` `<= 4096` 旁路改用 `384k/768k` 簇页三角发生量预算，静默基线 EMA 边际流送 + `vsm-invalidation` 单帧重事件互斥；⑤ 稀疏流式 `FrameStore`（512 帧 / 40.4 MiB）并完成 1650 Ti + 2060S 双卡四腿 ABBA 标定与 Bistro Fresh-Profile 实测 | **已闭合（双卡齐备）**：双卡 `zero-tax` 7/7 `0 Pass / 0 B`；点名单测 + GPU Oracle 全绿；`abba-null-gtx-1650-ti.json`（最差 `0.22241 ms`）与 `abba-null-rtx-2060-super.json`（`0.27257 ms`）落盘；双卡 300 帧连续运动 `PASS`（1650 Ti `P99/P50 = 1.121`；2060S `P99/P50 = 1.177`、`Max/P50 = 1.195`、`historyStormCount = 0`、`modeledTimeCoverage = 1.00`）；2060S Bistro 冷起 `50 → 19` 管线（`-62%`）、WGSL `3.58 → 1.78 MB`（`-50.3%`），剩余 `20.15 s` 窗口归 **G** `Uber-VT-Pure` |
| **3 · TSR-a 3-Pass 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP（已闭合）** | 消费 `a0/a1` 底座完成 3-Pass `Native TSR v2` 移植与 7 项单变量真 Bug 收口（`depthPrevious + hasPreviousDepth` 深度去遮挡、静态 `>=2×2` 遮挡尾迹、去抖动 `lumaHistory` + `prev_convergence` 对齐、半分辨率有符号 `shading_change_out` 与四象限光照阶跃 `step_shading`、Halton 细线防误杀、独立 `r8unorm` `convergenceHistory`、Pass 2→3 `sceneLumaStatsBuffer` ISO 100 饱和键 `k` 分段线性对数膝部修 `Q12/R12`、收敛门控 `-1.58` MIP 偏置） | **已闭合（2A 拍板）**：2060S `T-SR0` 双缩放缺口 `251 → 98 → 33/672`（4/4 负控触发，4/14 单元 0 失败，余 33 项为 Q12 无偏 vs FSR3 Reinhard 口径冲突，经用户 **2A** 拍板留存）；ISA 8/8 `0 B spill`（`maxVgprs = 82`）；`t2-check PASS`（`halves = 0.723%`、`resetABA = 1.056%`）；2060S 3-Pass `0.7365 ms / η = 40.2%`（`14.55 → 9.51 ms -34.7%`、`historyStormCount = 0`），1650 Ti ABBA `-10.327 ms (-41.57%)`；`video-parity 0.67×` `FLIP = 0.1366`（优于 `1.0×` `0.1697`）、`p10 = 0.977`；`zero-tax` 7/7；冻结内部分辨率链交 **E** |
| **4 · E `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 解耦与天气空间场（已闭合）** | 全程 `renderScale: 1.0`：① **Pillar 1**：`CloudResources` 扩为 **3 级 `[2048,14000,65000] m` 云 BSM（近场 `16.0 m/texel`）** + **`64×64×16`（`0.50 MiB`）视角无关三维云双散射光照体**（含 `W6` 闪电体发射）+ **单趟 `0` 帧 `SkyCloudField`（`64² Oct + LDS SH-L2 + 同帧 128² GGX + 解析云地闪电注入`）**，退役 `PhysicalSkyIblResources` 0.1 s / 6 阶段节流，将 `gi_world_environment.ts` 与 `gi_surface_cache.ts` 太阳云影全切至 `USGRF`，并补齐 `FogView` 闪电边沿 EMA 冲洗；② **Pillar 2**：`pre_exposure` 动态缩放替代 `1024.0`（`63.97`）截顶，`.rgb` 纯有限距反弹 / `.a` 方向 $V_{\text{oct,sky}}$ + 0 帧 `outEnvSh0/1`（`<= 4` storage textures），Capture 直写 `EnvDirect/MultiBounce` 与 `Sun` RGB 分项，剥离 `H31` 偏差至 `revert.gi-h31-bias`；③ **Pillar 4**：复用唯一 `PrecipitationOcclusionPass`（`512² ±40 m`）+ `L1/L2 SDF` 共用无偏 3D 天气求值，剥离积雪视角/太阳依赖并统一 `IOR = 1.333` 湿润；无地板 `0.002` 二次粗糙度编码 + 主次命中 OpenPBR 1.1 清漆 $\eta_s / r_b' / \Delta(\rho_d, K_0)$ | **已闭合（RTX 2060 SUPER 全栈实测）**：`lightning-w6` `f0` 响应 `0.009→0.3535` 且 **`ghostDeltaF3 = ghostDeltaF15 = 0`**；`surface-weather-w7` **`snowSunSwapMaxDrift = 0` / `wetOutRoughness = 0.0235` / `indoorWetAlbedoDiff = 0`**；`pg-t3-white-furnace` & `white-furnace-audit` 13/13 **`maxAbsError = 0.001 / maxEnergyGain = 0`**；`terms-check` **`PASS`（`pendingRows = 2`，RGB 子闭合 `<= 0.034%`）**；`shader-isa-audit` **51/51 `0 B spill`**；`zero-tax` **7/7 `0 Pass / 0 B`**；8-seed `pg-lighting-parity`（`compare-20261213-185151`）6 机位均 JOD `7.949 → 7.953` |
| **5 · F `SHaRC 2.0` 确定性脏页/对称方差 1 帧重置与 `M3b` 六类动态（已闭合）** | 全部 6 项核心实现与 5 项复审缺口已收口并通过 11/11 真 GPU Oracle、57/57 ISA `0 B spill`、同会话 ABBA `PASS (+1.87% / +0.232 ms)`、固定相机 `moving-light`（`videoJod 8.138`）与 `rigid-body`（`videoJod 6.840`）Cycles T1 序列、`t2-check PASS (0.781%/0.882%)`、`zero-tax PASS` 及 8-seed Cycles 6 机位全盘净胜（均 FLIP `0.2522→0.2512`） | **已闭合**（2026-12-14 用户实机目视与 F1 曲线签认通过），现已推进 **V3 中期集成验收** |
| **6 · V3 中期集成验收（已闭合）** | 在冻结快照 `27f40099` 上完成 8-seed Cycles、6 机位 `component-ledger`、S2–S5、真 GPU 封闭腔体多跳白炉、4 合 1 动态组合与 Roofline 账本，用户选定方案 A 签认闭合（`17fdb701`） | 已闭合，3 处多跳亏损挂账至 **H/M5 & H/M7** |

#### 从 G 到 J（单卡串行施工总表）

**生产串行次序为 `G（主可见性 → 植被）→ H/M5（Merged-CWBVH-8 + 内联微缝 AO_mb）→ H2（VSM 2.0 + 太阳混合光追/SMRT + 自适应 MegaLights）→ I/M6（Froxel 耦合 + 实体玻璃）→ H/M7（HybridReflections + R9 虚像运动）→ I/TSR-b（R5 透明 + 60 FPS Cycles 瞬时快门视频 + G-SR1）→ J`。**

| 串行次序 | 核心改动与跨模块衔接 | 必须交给下一环的闭合证据 |
|---|---|---|
| **7 · G `Hybrid 2B-Uber`、`MicroVisAttr`、`8×8` 变长闭包池（退役 `RT3`）、全链路植被与 `G.6` 单核 VT 超压缩** | ① 解除 `GpuNativeMaterialScene.ts:1151` `!usesVt` 封锁落地零 `switch` **`Uber-VT-Pure`**（消除 `24` 类溢出 Compute 断崖）；② 拆出 `<= 36 VGPR` **`MicroVisAttrInterpolate`** 微三角插值前端；③ 落地 **`8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B`）OpenPBR 1.1 稀疏闭包池**，**同批退役 `31.64 MiB` 全屏 `RT3` 与 `40 B` 非标 `Scope 365 Extended HW MRT`**；④ 闭合 `depthReadOnly` 共面 Winner `visibility` 身份守卫、`:461` `hwIndices` 溢出原子降级 `vis_bins`、`:1205` `1/8 VT Feedback` 随机双 Mip 三线性对齐及 `zeux/meshoptimizer`（MIT）`meshopt_generateProvokingIndexBuffer` `8-bit` 首顶点 `local_primitive` 恢复；⑤ 打通 `MeshSdfMask.cpp → GiAssetDistance.ts → foliage_optics.ts → OctahedralImpostorBaker.ts` 密林覆盖、双向透射、挂雪、稀疏索引 `N=3`（`64` 子三角）`SW-OMM` 与风场速度；⑥ **`G.6a` 零重烘止血 + `G.6b` 随 V5 重烘投产单核 `TV-MicroNTC + u16 Guided-BC7`**：先修 `VirtualTextureAbi.ts:48-61` `4 GiB` 桌面池误判（保物理池 `128–144 MiB`、主砍 `256 MiB` 小贴图提升池至 `<= 32–48 MiB`）与 `VirtualTextureResidency.ts:1176-1180` `64` 页冷起突发并入静默 EMA，再随 V5 重烘落地单核 `FusedMicroNtcGuidedBc7Bc5CS`（`<= 28 VGPR` `0 B` spill、`5.5 KiB` 复用 LDS、`<= 2 MiB` 环形暂存）与离线 RDO 双门禁自动择优（守住 `exact-r` 无损、共享/HDR 贴图分流、`cook:dev/release` 增量缓存与跨 `528²` Super-Tile `8 px` 接缝） | 过 `detectCoplanarWinnerCorruption`、`detectVtMipSeamAndIndexSpill`、`verifyProvokingMeshlet8Bit` 与 `auditSparseTileClosurePool`；1650 Ti 主表面四腿 ABBA `netWin: PASS`（目标 `<= 2.40 ms @ 1.0×` / `<= 1.10 ms @ 0.67×`）、全屏 `RT3 = 0 B`、密林光学与时域闭合；`4 GiB` VT 显存 `<= 194–208 MiB`（暂存 `<= 2 MiB`）、1650 Ti 24 物理页单核直出 `<= 0.50 ms`（`0 B` spill）、稳态流送无 `600 ms` 滞后与冷起 `10 ms` 尖刺、单瓦片 `FLIP <= 0.045` 且跨 Super-Tile `8 px` 零接缝 |
| **8 · H / M5 `Merged-CWBVH-8`（含稀疏 `N=3 SW-OMM` 与通用透明透射阴影入口）与内联 `32-bit VBAO` 微遮蔽/方向镜面遮蔽** | ① **显式跳过 `WG=64 + 24 KiB` 未压缩二叉栈负优化**，直接落地 **`Merged-CWBVH-8`（`WG=64`，`80 B` 合并共享平面八叉量化节点 + `36 B` 簇内联压缩三角 + `uint2` 位栈 + `4.00 KiB` 16 层 LDS 短栈 + `64-Bin` 方向/Morton 射线排序，`<= 40–44 VGPR`、`0 B` spill，保住 `64 KiB` L1）**，并暴露支持 `[t_min, dist - ray_end_bias]` 区间裁剪、背向面 $-\mathbf{N}_g$ 偏置、Card G 稀疏索引 `N=3 SW-OMM` 重心查表及通用双界面菲涅尔/Beer 有色透射的短程阴影遍历核；② 在 `OpaqueDeferredLightingPass` Phase 2 **复用并扩展 Phase 3 空闲反射 LDS 至 `1.0 KiB`（`16×16`）深度光环（覆内圈 `±4 px` 高频接触缝 + 外圈 `< 0.35 m` 读 `HZB`/深度 Mip）内联 2 切片 Halton 旋转 `32-bit` 可见性位图（`VBAO`，`0` 独立 Pass / `0 B` AO 纹理）**，同步输出**条件区间分裂多跳比 $W_{\text{micro}}(\rho)$** 与 **`Bitmask-GGX` 方向镜面锥遮蔽**，移除 `:4433, 4693` 标量 `mat_occ` 二次乘算，**生产一次退役 `ContactAoPass`（`0 Pass / 0 B`）并删除仓内 7 个 `XeGtao*` 死代码文件** | 1650 Ti 相干/非相干查询吞吐达 `>= 1,500 / >= 220 kRays/ms`（`0 B` spill）；`SW-OMM` 与通用玻璃透射阴影遍历单测/Oracle 全绿；过 `detectThinBlockerOcclusion`、`detectDirectionalSpecularOcclusion`、`component-ledger` `contactRim` 及 `detectClosedCavityFurnace` 多跳白炉；AO 独立 Pass/显存严格归零 |
| **9 · H2 校准版 `V2-H2-Ultra` 阴影终局（`VSM 2.0` 单池 + `25cm` 深度预步进/椭圆 `SIGMA` + Heitz `VNDF` 分瓣多光）** | ① **`VSM 2.0` 无边距单池与 `SMRT` 膨胀三级剔除**：`VSM_BORDER: 4 → 0`（默认 `4096² = 64 MiB` 正方形单池保 `1,024` Local VSM 槽；`GpuVramGovernor` 应急高压降 `2048×4096 = 32 MiB`，退役 `_staticAtlasDepth`）+ `DeferredInvalidationBudget <= 48` 页/帧；拆槽修复 `vsm_receiver_demand.ts:200, 317` `receiver_min_rz` 冲突、补齐 `shadow_meshlet_bounds.ts:92` `light_z` AABB；`1`-WG 跨页按 `SMRT` 包络膨胀 `8×4 ReceiverMask` 并在 `ShadowMeshletBounds`（`5 <= 15` 绑定）前置执行 `HPB + 膨胀掩码 + receiver_min_rz + 静态槽 PageHZB` 剔除；联动 Card G 稀疏 `N=3 SW-OMM` 使纯实子块直通 SW 软光栅；② **太阳三段混合追踪与后验方差椭圆 `SIGMA-Pyramid`**：`0–25 cm` 读 `groundCoverDepth ?? result.frame.depth` 线性预步进（覆盖 `21.5 万` 草海并跨过简化 BVH 凹槽，**同批安全退役 `BendSSS` 并切换 `GroundCoverShade` 消费新阴影**）+ `0.25–45 m` `Merged-CWBVH-8`（含 `SW-OMM` 与通用玻璃双界面菲涅尔/Beer 透射）∪ 动态 WPO `VSM SMRT` + `45 m–2 km` `SMRT` → `9×9` `min-hitDist` 膨胀 + 后验伯努利方差门控椭圆 `SIGMA-Pyramid` + $r_\parallel \le 1.35\text{ px}$ `1080p` 接触直通；③ **Heitz `GGX VNDF` 分瓣多光与解调降噪**：无阴影灯分簇直算（`< 0.10 ms`），静态点/聚光走 Selected-Light Local VSM，单/双面 `RectAreaLight`/动灯/`>64` 溢出灯走 `ray_end_bias = 0.08 m` + `8×8` 瓦片加权 CDF + `4×1` 子掩码 + `<= 0.5 ray/px` Heitz `VNDF` 分瓣比值估计器（**消除 UE 5.8 柱后高光穿透并退役 `32 B/px` ReSTIR Mode B 水库，保留 `16 B/px` 解调漫/镜时空降噪**）；④ **共享体素阴影网格**：输出 `64×36×32 rgba16float`（双缓冲 `1.13 MiB`）共享有色透射阴影体交 `FogView` 与 `NativeTransparency` | `0.53°/3°/5°` 太阳（含 `5° N=2` 切帧）与柱后高光遮挡嵌顶面光对多子集成 Cycles `T1` 闭合；`2 cm` 细杆/草海/WPO 风影零伪影、`SMRT` 零斜射切影；1650 Ti `0.67×` 太阳求值 `<= 0.65 ms`（目标 `~0.50 ms`）、`16–128` 混合灯 `<= 1.2 ms`（较 `15–17 ms` 净胜 `>= 10×`）、密林 `needle-backlight` VSM 光栅 `<= 1.8 ms`（`<= 46 VGPR`、`0 B` spill）；阴影+多光总显存压至 `4 GiB <= 112 MiB`（净省 `>= 67 MiB`）/ `8 GiB <= 150 MiB`（净省 `>= 460 MiB`）；关闭态 `0 Pass / 0 B` |
| **10 · I / M6 Froxel `(LocalGI, V_sky, 64×36×32 ShadowGrid)` 耦合、退役 `LightShaftsPass` 与实体折射/通用焦散** | ① **当 `FogView` 启用时硬性退役屏幕空间 `LightShaftsPass`（闭合 `W2` 重复光束，`0 Pass / 0 B`）**；② 在 `volumetric_fog.ts` 接入 `SHaRC 2.0` 局部多跳 GI、`L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}$、3 级 `16 m` 云 BSM 与 **`H2` `VSM 2.0` + `64×36×32` 共享有色阴影体**（将室内暗房雾漏光从 `+28,560%..+47,177%` 压至 `<= ±3%`，闭合 `W3` 并原生驱动 `shafts` 有色透射光柱与动/面光体积遮挡）；③ 实现反射/折射离轴光段 `R → H` 的视锥 Froxel 步进 + 视锥外解析高度雾/云体回退；④ `CanonicalMaterial.ts` 与 `NativeTransparency.ts` 接通实体玻璃 Snell 折射、TIR、Beer-Lambert 吸收、`Merged-CWBVH-8` 双面出射、`64×36×32` 共享直接光阴影及**面向任意弯曲透明网格的独立按需折射焦散通道（无折射体时 `0 Pass / 0 B`，绝不采用圆柱原语特判）**；⑤ 导出同三维密度场 OpenVDB 至 Blender Cycles（HG+Draine Mix Shader、`volume bounces >= 64` 并以 `128` 核截断）执行体积 `W-T1` 对标 | 均匀介质 T0、异质云雾 OpenVDB T1 与实体玻璃（含任意形状折射与焦散）独立 T1 全部闭合；平移相机不改变固定世界光段 `R → H`；透明响应与前后景身份移交 H/M7 与 I/TSR-b |
| **11 · H / M7 `HybridReflectionsRuntime` 解耦分桶、双瓣分治与曲率速度虚像 (`R9`)** | **将 `SssrRuntime` 正式重命名为 `HybridReflectionsRuntime`** 并拆解 `109 VGPR` 单核瓶颈为 **`Refl/ClassifyBinSort`（`256 B` LDS 单趟 `64-Bin` 方向-粗糙度-深度排序）→ `Refl/TraceGeometry`（`<= 40 VGPR` 纯几何 `Hi-Z + Merged-CWBVH-8 / SDF` 遍历，`12/32` Warps）→ `Refl/ShadeHits`（复用 `4C` 材质路由压实着色与 `H2` `VSM 2.0` 二次太阳阴影）**；修复球冠无偏 VNDF、分层风险压实队列与 `> 4096` 工作索引；落地**双瓣清漆分治路由**（$r_b' \ge 0.22$ 清漆独占射线 + 底瓣确定性读解耦 `octFiltered + Bitmask-GGX SO`；$r_c \lt 0.22 \land r_b' \lt 0.22$ 启用 $\le 5\\%$ 稀疏瓦片副追踪槽）；降噪接入足迹自适应窗口 $N_{\max}(\alpha, d_{\text{eff}}, v_{\text{virt}})$ 与 HPG 2026 兼容性引导邻居选择；导出**近轴曲率 $\kappa$ + 横向速度放大率 $M(\kappa)$ 耦合虚像雅可比与反射主导度（`R9`，去 `:441` 静相机旁路）**及方差反应度（`R4`） | 1650 Ti 反射耗时从 `5.65 ms` 压至 `<= 1.05 ms`（`1.0×`）/ `<= 0.50 ms`（`0.67×`，`0 B` spill）；过 `detectDualLobeClearcoatSeparation`（色度偏差 `<= 0.035`）、`evaluateCurvedVirtualMotion`（平面/凸球×移相机/动体 `EPE <= 0.25 px`）、`detectClosedCavityFurnace`（接缝 `<= 2.5%`）及 `dynamic-coverage.json` `mirrored-object-move` T1 序列 |
| **12 · I / TSR-b 最终时域重建与 60 FPS 视频闭环** | 在 `NativeTaaRuntime.ts` 接通 `H/M7` 的 `R9` 虚像运动/`R4` 方差反应度与 `I/M6` 的 `R5` 透明时域稳定；解耦 `RendererConfig.ts` `"balanced"` 几何 LOD 与 `renderScale`；扩展 `dynamic-t1.mjs` 导出连续 60 FPS 样条相机轨迹（含动态破云/闪电天气轨迹）至 Cycles（强制瞬时快门 `use_motion_blur = False` + 多子线性集成确保参考双跑 `videoJod >= 9.7`），执行 `G-SR1` 拍板默认 `0.67×` | `1.0 / 0.77 / 0.67` 同时间轴分列 `live/T2`、`T2/Cycles`、`live/Cycles` 的 `ColorVideoVDP videoJod >= 9.5`、`temporalPenaltyJod <= 0.25`、斜刃 `MTF50`、`FLIP 均值与中位数 <= 0.05`；1650 Ti `0.67×` 整帧逼近 `~7.72 ms`（`~129.5 FPS`） |
| **13 · J 全引擎双设备发布验收** | 在 GTX 1650 Ti（`4 GiB`）与 RTX 2060 SUPER（`8 GiB`）共同工作集与各自极限准入集上，以 `--require-judge --seed-count 8..16` 集中复核静态、连续 60 FPS Cycles 视频、冬季动态天气/云雾/闪电/积雪湿润、`VSM 2.0` 混合光追与面积光软半影、11+ 光路、五类 BSDF、14 项现象卡及 P1–P5 全生命周期指标 | 按 §7.2–§7.4 逐项合并，交用户实机目视签认；任何修复触发候选变更时按 §2.4 使受影响收据失效并重验 |

#### 单树提交、回退与单卡 GPU 排程

1. **单卡一次切换与死代码即刻清理**：每张卡在单一 `master` 树上先跑通 L0 单测与验证侧负控，生产侧完整闭环一次切换并同批删除被替代的旧分支与死文件（如 E 删 `PhysicalSkyIblResources` 分帧节流状态机、H/M5 退役 `ContactAoPass` 并删 7 个 `XeGtao*` 文件、I/M6 退役 `LightShaftsPass`），禁止半套 ABI 落盘或长期保留双路径桥接。每卡闭合附单一意图中文提交。
2. **整机 GPU 互斥与防干扰**：Chrome WebGPU、Blender Cycles、PyTorch CUDA（`pycvvdp / flip_evaluator`）及热会话严格通过 `~/.eengine/gpu-lock.json` 串行互斥；四腿 ABBA 与冷启动计时期间暂停后台重编译与大文件 I/O。
3. **退化回退**：按 §2.4 只复用身份一致的独立参考；引入新机制若在 L1 违反门禁或出现不可接受跨消费者退化，立即在工作树回退该单变量改动并保留最小失败输入与否定证据，不带病进入下一张串行卡。

## 2. A 可信对照与证据身份

**查阅顺序。** 接手当前任务直接按 §1 单卡串行表继续 **Card F 严格收口**（C / D / TSR-a / E 已闭合）。复用 A、R0 与 `Ruler-v2` 的成果查[资格矩阵](#a-的三段提交与资格矩阵)、[快检规则](#24-小改动怎样快速得出可信结论)和[实测适用域](#资格与适用域)。

**整卡范围。** 按[架构 C7](eengine-endgame-architecture-v2.md#91-第一项可实施设计测量闭环)校准生产信号、独立参考与硬件成本。第一批样本来自 `pg-lighting-parity` 和 `pg-seed-gi-lab`，选例、证据身份、误差与计时归属适用于全引擎。

### A 与诊断专题的对应关系

[诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md)是 `a774b091` 的问题清单与推导。A、`R0a/R0b` 与本次 **`Ruler-v2`** 将全部指标与标尺漏洞彻底封口（详见[架构 V2 §9.2 九大标尺漏洞闭环表](eengine-endgame-architecture-v2.md#92-真值判定与-ruler-v2-九大标尺漏洞闭环)）。

### A 的三段提交与资格矩阵

**资格矩阵（含 `Ruler-v2` 加固要求）。** 本表列出各串行模块消费的测量能力。生产开工顺序以 §1 单树单卡串行次序为准。

| 下游 | 所需测量输入 | 退出所需（含 `Ruler-v2` 硬约束） |
|---|---|---|
| B 光源集合 | Q1–Q4、Q7、Q13、Q14 | 已于 `b3995616` 闭合 |
| C `SHaRC 2.0` 底座与 `T2` 复位 | Q1–Q6、Q13、`Ruler-v2` 非虚高 `Scope 241/326` 模型 | **已闭合**：`t2-check.mjs` `PASS`（Visit 1/2 提交帧 `362/362`、`halves=0.72%`、`resetABA=0.94%`、`resetAA=0.87%`），`floor` 600 帧 `tailRise240=-0.67%`；启用热会话提速前补 Q16 实机热冷等价收据 |
| D 资源账与 ABBA 标定 | Q1–Q4、Q9、Q10、`Ruler-v2` `minModeledTimeCoverage` | **已闭合（双卡收据）**：19/19 现役渲染文件与 `GPUNativeBufferAllocator` 入账、`zero-tax` 7/7 `0 Pass / 0 B`、512 帧 `FrameStore`、1650 Ti（`0.22241 ms`）+ 2060S（`0.27257 ms`）四腿 ABBA 与 300 帧运动 `modeledTimeCoverage = 1.00 / historyStormCount = 0` 全绿 |
| TSR-a 核心重建移植 | C 闭合后的可复现 `T2`、D 的资源账与 ABBA、`a0/a1`（已于 `c7b279e9` 合入） | **已闭合（2A 拍板）**：2060S 双缩放缺口 `251 → 33/672`（余 33 项为 Q12 无偏 vs FSR3 Reinhard 口径冲突）、`shader-isa-audit` 8/8 `0 B spill`（`maxVgprs = 82`）、`t2-check PASS`、3-Pass `0.7365 ms / η=40.2%`、`video-parity 0.67× FLIP = 0.1366`、`zero-tax` 7/7 |
| E `USGRF` 辐射源与天光解耦 | B、C、TSR-a、`Ruler-v2` `combineT1SeedEnsemble` 与 `detectClosedCavityFurnace` | 全程 `renderScale: 1.0`；正式对标强制 `parity.mjs --require-judge --seed-count 8`（先验 `t1-judge-floor.py` `gateResolvable: true`）；闭合 `EnvDirect/MultiBounce` 分项、`W6` 0 鬼影闪电与封闭腔体多跳白炉 |
| F / M3b 动态近场 | Q1–Q17、E 的 0 帧 `USGRF` 与 `SHaRC 2.0` 双窗 | **收口中**：待闭合 F1 真实稳态口径响应曲线、静态 `+0.80 ms` Roofline 回收、F5 0 帧晋升、F6 `pg-seed-gi-lab / pillars` 实景前后图与 `moving-light` T1 序列 |
| V3、G–J | A 整卡、R0 与 `Ruler-v2` 全套门禁 | 各卡负责的矩阵行退出 `UNCOVERED`；`parity.mjs --require-judge --seed-count 8..16` 同时卡死 `JOD >= 9.5`、`FLIP 均值 <= 0.05`、`FLIP 中位数 <= 0.05`、`< 0.1 >= 90%` 与 14 项现象 `"到位"` |

**判定状态合同（A1）。** 逐项状态只有五种：`PASS`；`FAIL`，证据有效而结果越界；`INVALID`，证据身份、完整性或自检失败（含 `--require-judge` 下误传 `128 spp + OIDN` 参考）；`UNCOVERED`，预期项未被选中、未实到或无规则覆盖；`PENDING`，缺外部宿主或参考。退出码按优先级取最高项：`FAIL`=1，`INVALID`=2，运行错误=3，`UNCOVERED`/`PENDING`=4，全部 `PASS`=0。

**动态覆盖矩阵（A3 交付，`USGRF` 增补天气与闪电行归属）。** 机读文件 `tools/diagnostics/dynamic-coverage.json` 维护全部动态事件；其中“太阳与天气阶跃”在 **E** 交付 `USGRF` 零帧 `SkyCloudField` + `W6` 3 帧云内闪电脉冲零鬼影 L1 对照，在 **F** 验证 `SHaRC 2.0` 双窗同帧多跳收敛，在 **I** 完成含动态破云/体积雾与连续样条相机轨迹的 60 FPS Cycles 瞬时快门视频对标。

### 2.1–2.5 交付范围、实施自检与快检规范

沿用 A1–A3 已验证的冷/热 L1（`<= 120 s` 单变量快速证伪）与整卡闭合 L2 集中取证纪律：

| 问题 | 现役入口（已含 `Ruler-v2` 升级） | 强制门禁与防作弊约束 |
|---|---|---|
| 静态对标 | `tools/diagnostics/parity.mjs`（`--require-judge --seed-count K`）、`compare-renderers.mjs`、`compare-metrics.py`、`t1-judge-floor.py` | 迭代定位可用 `128 spp`，**正式判定强制 `--require-judge` + `--seed-count 8..16` 多子线性 `.f32` 集成**；同时卡 `JOD >= 9.5`、`flipMean <= 0.05`、**`flipMedian <= 0.05`**、`< 0.1 >= 90%`、显示自检与 14 键现象卡 |
| 光传输与多跳白炉 | `tools/diagnostics/component-ledger.mjs`、`terms-check.mjs`、`detectors/furnace.mjs#detectClosedCavityFurnace` | 内部闭合 `abs(Σterms−total) <= 0.1%`；E 卡借 `octFiltered.a` 闭合 `EnvDirect` 与 `MultiBounce` 独立 RGB 分项；`GI + HybridReflections + AO_mb` 全开下过三档粗糙度封闭腔体多跳白炉（接缝步差 `<= 2.5%`） |
| 运动与重建 | `tools/diagnostics/video-parity.mjs --domain taa-output`、`video-metrics.py`、`oracles/t2-reference.mjs`、`dynamic-t1.mjs` | **`T2` 严禁用于判定 GI/反射/云雾物理无偏性（仅判 `TSR` `E − U`）**；物理动态真值统一用 `dynamic-t1.mjs` 瞬时快门（`use_motion_blur = False`）Cycles 序列 |
| P1/P2 Roofline | `tools/diagnostics/roofline-ledger.mjs`、`lib/roofline-model.mjs`、`tools/audit/shader-isa-audit.mjs` | 已去水分的 `ContactAO` 半屏下限（`0.054 ms`）与 `Scope 241` 13 阶段真实下限；全系 `ReSTIR DI / Cloud / Fog / VSM / GI` 已建模，正式审计强制 `minModeledTimeCoverage: 0.85` 与 Turing `0 B` 寄存器溢出 |
| P3/P4 生命周期 | `validation/labs/pso-compile-attribution/`、`pg-l0-runtime`、`ResourceAccounting`、`evaluateZeroWhenOff` | 唯一物理 allocation 去重峰值；AO、反射（含 `HybridReflectionsRuntime`）、GI、云、降水关闭后最后 fence 严格 `0 Pass / 0 B` |

<details>
<summary>§2.6–2.8 · A1 / A2 / A3 历史闭合记录（a7ad98eb / c1cb4c06 / bb1fd764）</summary>

### 2.6 A1 闭合记录（`a7ad98eb`）
判定状态合同（5 态 + 优先级退出码）、期望/实到集合、收据身份、全仓 `source-map.json` v2 选例、快检参数透传与 `~/.eengine/gpu-lock.json` 整机互斥锁全部落地，9 个单测文件 63 项全绿。

### 2.7 A2 闭合记录（`c1cb4c06`）
- **速度约定**：`EcpAuditReadback.ts` 直接复用 `FinalPixelAbi.temporal_reproject_pixel` 并减去当帧 `jitter_delta_uv`（`prev = cur − v`），`velocity-check.mjs` 实机 p95 误差 `0.0001 px`。
- **写域捕获**：`CaptureTaps.ts` 在 transient 复用前做图内拷贝，未武装时 `wgsl-identity.mjs` 证明 143 个 shader 模块、98 个纹理、531 个缓冲 `0 Pass / 0 B` 逐字节不变；实测发现旧 TAA/TSR 静止帧偏暗 `4.3%`（`Q12`）。
- **分项归属**：建立 `lib/term-attribution.mjs` 互斥表，`terms-check.mjs` 3 机位 + 负控全绿。

### 2.8 A3 闭合记录（`bb1fd764`）与资格适用域

#### 资格与适用域

| 资格 | 状态 | 适用域与 `Ruler-v2` 升级结论 |
|---|---|---|
| Q8 T1 静态 | **已由 `Ruler-v2` 解锁多子线性集成** | `128 spp + OIDN` 仅限快速定位且被 `--require-judge` 硬性拦截；`R0b` 单种子 `1024 spp` 因 `seedPair JOD = 7.03` 受限，现由 `combineT1SeedEnsemble` + `--seed-count 8..16`（`8192–16384 spp` 线性 `.f32` 无偏均值）解锁 `JOD >= 9.5 / FLIP <= 0.05` 终局分辨力 |
| Q8 T1 动态 | 开放（固定相机），I 扩连续轨迹 | `dynamic-t1.mjs` 已验 8 帧几何 sha256 身份绑定与错帧拦截；I 卡扩样条连续相机瞬时快门轨迹 |
| Q8 T2 | **已闭合重访复位（仅判 TSR `E − U`**） | C 卡实测（GTX 1650 Ti）：`t2-check.mjs` Visit 1/2 提交帧 `362/362`、`halves = 0.72%`、`resetABA = 0.94%`、`resetAA = 0.87% <= 1.3%` 全绿；**严禁将 T2 当作上游 GI/反射无偏真值** |
| Q9 / Q17 计时与 Roofline | **已由 `Ruler-v2` 加固开放** | GTX 1650 Ti 实测原始时间戳 `gcdNs = 32 ns`（未量化）与逐段 `<= 2%` 时钟门禁；`Ruler-v2` 已修正 `ContactAO` `4×` 与 `Scope 241` 下限虚高并补齐 `ReSTIR DI / Cloud / Fog / VSM / GI` 规则（`3.48 ms` 屏幕探针如实标为 `roofline-debt`） |
| Q10 资源寿命 | P4 筛查开放，唯一峰值归 D | A3 检出 AO（1 Pass）、SSSR（`44.0 MB`）、GI（`7.58 MB`）三处关闭态残留，由 **D**（及 H 退役 `ContactAO`）清零 |
| Q11 / Q16 L1 快检 | 冷起开放，热会话待 C/D 启用前认证 | 冷起 4 条 L1 均 `<= 120 s`；热会话 `warm-l1.mjs` 代码与污染降级单测已绿 |
| Q12 动态覆盖矩阵 | 开放 | `dynamic-coverage.json` 22 行均已绑定 owner |
| Q13 观看几何 | 开放 | `viewing-geometry.json` 固定 24 英寸 `1080p @ 0.6 m`、`200 nits`、**`37.84 ppd`** |
| Q15 局部与 HDR 统计 | 开放报告，可选门禁已接通 | `compare-metrics.py` 输出 `flipMedian`、64 px 最差 ROI、HDR-FLIP、PU21 与 EV 分带；`parity.mjs` 已支持 `flipMedianMax`、`worstRoiMeanMax`、`hdrFlipMeanMax` |

</details>

### 2.9 R0 · B 前置对标补强与 `Ruler-v2` 就绪记录

- **R0a / R0b 闭合摘要（2026-12-12）**：统一 `37.84 ppd` 观看几何、`T1_JUDGE`（`1024 spp`、`sunSamples: 64`、不降噪、关自适应、`Filter Glossy 0`、焦散开）、`hall` 合并反弹加深 `(10; 8,8,10)` 无截断验证（相对 MAD 仅为双种子地板的 `1.5%–4.6%`）、CDP 浏览器子进程树干净回收、热会话 L1 代码单测及 GTX 1650 Ti `32 ns` tick GCD 计时自证。
- **`Ruler-v2` 标尺加固落地（2026-12-12，0 生产 WGSL 改动）**：
  1. `tools/diagnostics/oracles/t1-cycles/index.mjs` 新增 `combineT1SeedEnsemble`（多独立种子线性 `.f32` 无偏均值 + 分半自噪声 MAD），`compare-renderers.mjs`、`parity.mjs` 与 `t1-judge-floor.py` 接通 `--seed-count <K>` 与 `--require-judge`。
  2. `tools/diagnostics/compare-metrics.py` 与 `parity.mjs` 补齐 `flipMedian` / `hdrFlipMedian` 输出与 `flipMedian <= 0.05` 门禁（及可选 `worstRoiMeanMax / hdrFlipMeanMax`）。
  3. `tools/diagnostics/lib/roofline-model.mjs` 修正 `ContactAO` 默认半分辨率 `quarterPixels` 下限（`0.216 → 0.054 ms`）与 `GI/screen *` 13 阶段真实每探针/每射线/50% 离屏 SDF 下限（消除 `Scope 241` `99.1 MiB` 水分，如实暴露 `3.48 ms` 债务），补齐 `ReSTIR DI`、`Cloud/CloudIBL`、`Fog/FogView/LightShafts`、`VSM/LocalVSM`、`GI/rough specular`、`GI/LBVH`、`Transparency/Bloom` 及 `HybridReflectionsRuntime` 物理下限规则，并新增 `modeledTimeCoverage` 与 `minModeledTimeCoverage` 防豁免检查。
  4. `tools/diagnostics/detectors/furnace.mjs` 新增 `detectClosedCavityFurnace` 封闭腔体三档粗糙度多跳白炉检测器；`tools/diagnostics/source-map.json` 将 `clouds.ts`、`atmosphere/`、`native_surface_weather.ts` 等天气/环境 shader 关联至 `pg-lighting-parity` 与 `diagnostics-usgrf-ruler-v2.test.mjs`。
  5. `tools/diagnostics/component-ledger.py` 新增未腐蚀 `contactRim` 接触环带独立账本、`p95AbsLog2` 反抵消分位数、`p95ChromaErr` 归一化色度误差与 `clearcoat_rough_base / clearcoat_glossy_base` 分层；新增 `tools/diagnostics/detectors/occlusion-reflection.mjs` 四大自动物理检测器（薄件 `VBAO` 与重叠带、方向性 `Bitmask-GGX` 镜面遮蔽、双瓣清漆色度分离、三维 Fermat 平面/凸球动体虚像 `R9`），点名单测与 `--self-test` 全绿。
  6. `tools/diagnostics/lib/roofline-model.mjs` 修复 `Geometry/HW 1/8 VT Feedback` `116×` 全屏下限虚高（改为 `1/64` 屏 `eighthPixels`）与表面 4 Pass `400%` 像素重复计入漏洞（使 `!usesVt` `4.51 ms` Compute 溢出如实触发 `roofline-debt`），补齐 `2B-Uber / MicroVisAttrInterpolate / TileClosureShade` 与 `weather` P4 零驻留规则；新增 `tools/diagnostics/detectors/surface-closure-pso.mjs` 五大自动检测器（共面 Winner 覆写、双 Mip VT 接缝与 `hwIndices` 溢出丢面、`meshopt` `8-bit` 首顶点 `local_primitive` 恢复、`8×8` 双位图变长闭包池、冷 PSO/VSM 三角发生量/静默基线流送长尾），42 项严格单测全绿。

## 3. 基线修复、`TSR-a` 与 `USGRF` 核心落地（B → V3）

### B · 让每个光源可达并可计量（已于 `b3995616` 闭合）

- **B1 地址不变量与跨消费者接收集合统一**：`GpuLocalLightWorkAbi.ts` 提取共享基址与切片 helper，修复 Mode B 漏加 `indices_offset` 越界与 `admitted > 16` 断流，统一主表面、透明与 `volumetric_fog.ts` 有效半径和聚光锥角。
- **B2 `C4` 分层概率、双瓣控制变量与 RGB 分瓣写者**：`restir_di.ts` 与 Mode A 溢出域实现 `S = min(K, 32)` 半开分层、无偏 `W`（去 `K×2.5` 截断）、双瓣 `p̂`、镜面残差控制变量与阴影无关 `M` 更新；Capture 武装时输出真实 RGB `term_local_diff / term_local_spec / term_ambient_fill`（未武装 `0 Pass / 0 B`）。
- **B3 `GiLightGrid` 动态扩容与两层无偏 RIS**：取消 `1024` 灯截断，落地每页 Top-32 / 全局 Top-64 + 尾池 `3+1` 两层无偏 RIS，`hall,floor` FLIP 分别降至 `0.1892 / 0.1966`。

### C · `SHaRC 2.0` 活跃压实缓存底座、三级 `±161 m` SDF、4C 材质队列与 `T2` 复位（已闭合）

| 施工顺序 | 源码落点与最小反例 | 已闭合的 `USGRF` 机制与实机证据 |
|---|---|---|
| 1 · `T2` 二次到访确定性复位 | `browser/adapters.mjs#resetPoseState`、`tools/diagnostics/t2-check.mjs`、`FrameProgramLowering.ts:724`、`SssrRuntime.ts:1476`、`GiRenderer.ts:832`、`GiSurfaceCache.ts`、`GiScreenProbes.ts` | `waitForT2Ready` 等待全部 T2 异步管线就绪并冻结 `dt = 0`，VSM `filterPhase` 改用可复位 `aoSampleIndex`，SSSR `invalidate()` 复位 `readIndex / lastCommittedTag` 与双缓冲清零。GTX 1650 Ti 实测 `t2-check.mjs` `PASS`（Visit 1/2 `committedFrames = 362/362`、`halves = 0.72%`、`resetABA = 0.94%`、`resetAA = 0.87% <= 1.3%`，`.local/validation/card-c-t2-check-v2.json`），`floor` 600 帧 `tailRise240 = -0.67% <= 1.5%`，`dynamic-coverage.json` `camera-cut-and-reentry` 翻绿 |
| 2 · 墓碑哈希 + **`SHaRC 2.0` 活跃压实队列** + **`SH-L2` 屏幕回灌** | `shaders/gi/gi_surface_cache.ts`、`GiSurfaceCache.ts`、`gi_screen_probe.ts`、`GiScreenProbes.ts` | 墓碑安全开放寻址（`EMPTY/CLAIMING/TOMBSTONE/live>=3`）+ Plane-1 128-bit `(cellCoord, axis, lod)` 校验（`72 B/cell = 18.00 MiB` + `keys` 尾部 `32 KiB` 活跃位图，`<= 14` storage 绑定）；128-WG 活跃位图 `decay`（含 `atomicLoad < cap` 与每工作组 `wg_t1_overflow` 归约消除 78k L2 原子争用）+ 1-WG 原地压实间接派发；`SH-L2` 截断余弦屏幕探针通过 `GI_SURFACE_CACHE_FEEDBACK_BIT` 就地回灌至 `indirect` 槽（`0 B` 额外表）。GTX 1650 Ti 实测 `Scope 326` P50 由 `1.84 ms` 降至 `1.092 ms`（p95 `1.157 ms`，`-40.7%`；剩余 `~0.95 ms` 为 3,029 单元单体高 VGPR `update_trace` 与 `WG=1` 查询，归入 H/M5 拆核与 `Merged-CWBVH-8`） |
| 3 · 联合空间页脏位图（去 `64+64` 截断） | `GiRenderer.ts:619`、`GiDynamicClassifier.ts`、`gi_surface_cache.ts` | $O(N)$ 线性压实 + 3.5 m 空间页 512 B 位图（保留 `transform / material / light / sky` 独立原因位，覆盖 `100%`），`gi-g3-dynamic-invalidation.test.mjs` 与 `gi-g3a-local-invalidation` 9/9 全绿 |
| 4 · 超限代恢复与 **Level-2 `±161 m` 远场稀疏 SDF** | `GiWorldSdf.ts`、`gi_world_sdf.ts`、`gi_world_trace.ts`、`GiAssetDistance.ts` | 分离 `currentInstanceOverflow` 与累计 `instanceOverflowGenerations`；新增 L2 远场级联（`2.0 m` 体素、`14.0 m` 页跨度 → 水平 `±161.0 m` / 垂直 `±63.0 m`，`+4.00 MiB` 拼入 `coarseAtlas` Z `[96, 160)`、`farWindowActive` 冷启动门禁与 `L2` 只读命中防越界 `VOID`），每页 `4 B` 覆盖与原因标志（`UNRESOLVED / PROVEN_EMPTY / SAMPLABLE / PROXY_ONLY`），保持 `UNKNOWN` 无偏不重归一化 |
| 5 · 20 层安全查询栈与 `4C` 命中材质压实队列 | `gi_scene_query.ts:521, 917`、`GiSceneMaterials.ts`、`gi_scene_material.ts` | `GI_TOP_STACK_CAPACITY = 20u` 越界保护（耗尽标 `UNKNOWN` 而非 `ESCAPE`）；`coverage / shading` 两相分类计数 → 工作组前缀和 → scatter → indirect 求值（`4C` scratch，取消 128 路由硬上限，消灭黑色 `VOID`） |

实机点名闭合记录：7 个点名单测 43/43 全绿（`gi-surface-cache-key`、`gi-g3-dynamic-invalidation`、`gi-scene-lease-recovery`、`gi-world-sdf-scroll`、`gi-scene-materials-routes`、`gi-scene-query-stack`、`vsm-settings`），6 项真机 GPU Oracle 全绿（`gi-sdf-trace`、`gi-surface-cache`、`gi-g3a-local-invalidation`、`gi-g3c-instance-scale`、`gi-card-c-cache-recovery`、`sssr-production`），GTX 1650 Ti 实测 `t2-check.mjs`、`floor` 600 帧收敛与 `roofline-ledger audit`（`modeledTimeCoverage = 100%`）见[GI 实测账本](../performance/gi.md)。

### D · 唯一物理资源账、关闭态 `0 Pass / 0 B`、冷 PSO `override` 破壁、M8 流送/VSM 长尾根治与 ABBA 标定（已闭合）

| 施工顺序 | 源码落点与实证病灶 | 已闭合的机制与 GTX 1650 Ti 实机证据 |
|---|---|---|
| **1 · 唯一物理分配账、裸缓冲全量收编与 `4/8 GiB` `GpuVramGovernor`** | `gpu/ResourceAccounting.ts`、`gpu/GPUBufferAllocator.ts`、`gpu/GraphicsContext.ts`、`gpu/GpuVramGovernor.ts`、`RendererConfig.ts`、`vsm/*.ts`、`environment/*.ts`、`post/*.ts`、`surface/SurfacePresentPass.ts`、`passes/{EnvironmentResolvePass,RenderDebugViewPass}.ts`、`temporal/GpuRadiometryPass.ts`、`GPUCameraState.ts`、`ViewContext.ts`、`ViewOutputPass.ts`、`AgentBridge.ts` | 六态生命周期（`preparing / published / transient-active / reusable-cache / upload-readback / retiring`）+ 物理去重（`trackBuffer/trackTexture/retirePhysical/destroyedPhysical`）+ `GPUNativeBufferAllocator` 与现役 `engine/src/render/` 全部 19 个裸分配文件 100% 收编（仅留死代码 `XeGtao*`/离线烘焙/oracle 文件）；`GpuVramGovernor` 支持 `RendererConfig.vramGovernor` 4/8 GiB 参数化（默认 `4 GiB / ~3.35 GiB` 五阶有序回收）；`auditMemory()` 输出完整未截断 `byOwner / byState / peaks`。1650 Ti 与 2060S 双卡 `devtools-resources` GPU Oracle `PASS`（`physicalDedup: true, retiredUntilFence: true, extraDiagnosticSubmits: 0`） |
| **2 · 全子系统关闭态 `0 Pass / 0 B` 清零** | `PrevLitHistory.ts`、`ContactAoPass.ts`、`BloomPass.ts`、`environment/GlobalWindField.ts`、`OpaqueDeferredLightingPass.ts`、`FrameProgramLowering.ts`、`WeatherController.ts`、`RendererCore.ts` | 补齐动态 `hasActiveGlobalIllumination` 门控（清零关闭态 `12.44 MB` 半分 GI 目标）与各子系统 fence-safe `release()`、`WeatherController.disableWeatherEffects()` 归零风场并解耦 `GlobalWind/` 与植被全局风。双卡实测 `roofline-ledger.mjs zero-tax --features ao,sssr,gi,bloom,clouds,precipitation,weather` **7/7 `PASS`（全项 `0 Pass / 0 B`）**（1650 Ti `.local/diagnostics/roofline-zero-tax-20261213-101758/`；2060S 全量 19 文件入账后 `.local/diagnostics/roofline-zero-tax-20261213-165212/`） |
| **3 · 零同步管线编译、单模块 `override` 特化与 2-PSO `1/8 VT 反馈`** | `OpaqueDeferredLightingPass.ts`、`GroundCoverPass.ts`、`OctahedralImpostorPass.ts`、`BendScreenSpaceShadowsPass.ts`、`foliage/GlobalWindField.ts`、`NativeTransparency.ts`、`LocalVsmPass.ts`、`GPUIndexedRecordTable.ts`、`MipmapGenerator.ts`、`NativePacketPipelines.ts`、`ViewGeometryExecution.ts`、`shaders/opaque_deferred_lighting.ts`、`shaders/native/native_packet_visibility.ts` | 主渲染循环同步管线创建清零（`syncPipelineCreations === 0`），`GroundCoverPass` / `OctahedralImpostorPass` / `OpaqueDeferredLightingPass` 全量接入异步 `preparePipelines` 与布局一致超集回退；单 `GPUShaderModule` + WGSL `override`（`HAS_COAT / HAS_TRANSLUCENCY / HAS_COAT_SSSR`）复用模块零拼接重编；数据驱动通用 2-PSO（`Opaque` + `Masked`）替代展开 `1/8 HW VT Feedback`。RTX 2060 SUPER Fresh-Profile Bistro 冷起实测（`.local/audit/pso-compile/2026-12-13T16-50-21.596Z-bistro-capture/`，见[pso.md](../performance/pso.md)）管线数 `50 → 19`（`-62%`）、编译总时长 `70.9 → 40.97 s`（`-42.2%`）、去注释 WGSL `3.58 → 1.78 MB`（`-50.3%`）、`nativeMaterialsMs = 3.87 s`（余 `20.15 s` 窗口归因 `!usesVt` 材质核，排入 G `Uber-VT-Pure`）；`hw-vt-feedback-parity` 等 GPU Oracle 双卡 `PASS` |
| **4 · VSM 簇页三角发生量预算与静默基线边际流送控制器** | `shaders/vsm/vsm_foliage_wpo.ts`、`shaders/vsm/vsm_allocate_pages.ts`、`VsmAllocatePagesPass.ts`、`GpuVsmProjectionAbi.ts`、`GeometryPageStreamingRuntime.ts`、`GeometryProductBytePool.ts`、`GpuNativeMaterialScene.ts`、`RendererCore.ts` | 删除 `vsm_foliage_wpo.ts` `<= 4096` 实例旁路，落地 GPU 簇页三角发生量预算（`384k` bounded / `768k` high，binding 13 读 `raster_status` 保底 `>= 1` 页前进）；废除 `PUBLICATION_GPU_TARGET_MS` 60 Hz 固定常数改为静默帧 EMA 边际预算（`>= 2` 页/帧最小进度）+ `RendererCore.ts` 单帧重事件互斥仲裁（`arbitrateVsmInvalidationMutex` 已正式接入 `vsm-invalidation`，在已有重事件帧且 `vsmInitialConverged === true` 时将非结构 `fullInvalidate` 顺延 1 帧）。双卡 `vsm-foliage-static-dynamic` GPU Oracle `PASS`（`failure: 0, errors: []`） |
| **5 · `perf.capture` 长窗突破（512 帧 `FrameStore`）与双卡四腿 ABBA 标定** | `devtools/FrameStore.ts`、`devtools/RendererInstrumentation.ts`、`devtools/DevToolsRuntime.ts`、`tools/diagnostics/roofline-ledger.mjs` | `FrameStore` 改为 1 B/span 驻留时钟 ID + 稀疏 `Map` reason（120 live + 512 capture 仅占 `40.4 MiB <= 128 MiB`）；双卡独占锁四腿同臂 ABBA 均已落盘：GTX 1650 Ti `.local/validation/abba-null-gtx-1650-ti.json`（3 轮最差 `0.22241 ms`）、RTX 2060 SUPER `.local/validation/abba-null-rtx-2060-super.json`（`eengine-abba-null-v2`，`nullResidualMs = 0.27257 ms`）；双卡 300 帧连续运动审计全过（1650 Ti `.local/diagnostics/roofline-audit-20261213-103437/` `P99/P50 = 1.121`、`Max/P50 = 1.129`；2060S `.local/diagnostics/roofline-audit-20261213-165130/` `P50 = 10.52 ms`、`P99 = 12.38 ms`、`Max = 12.56 ms`、`P99/P50 = 1.177`、`Max/P50 = 1.195`、`spikeExcess = 2.048 ms`、`historyStormCount = 0`、`modeledTimeCoverage = 1.00`、`tailStatus = PASS`） |

实机点名闭合记录：点名单测（含 `card-d-hardening.test.mjs` 新增 19 文件物理账、8 GiB `GpuVramGovernor` 与 `arbitrateVsmInvalidationMutex` 断言）+ `diagnostics-roofline.test.mjs` + `check-quick.mjs` 5/5 全绿；GTX 1650 Ti 与 RTX 2060 SUPER 双卡 GPU Oracle（`hw-vt-feedback-parity`、`devtools-resources`、`vsm-foliage-static-dynamic` 等）+ `zero-tax` 7/7 + 四腿 ABBA 标定 + 300 帧连续运动审计 + 2060S Bistro Fresh-Profile 冷起捕获取证全部落盘。诚实留存项：① Bistro 编译窗口仍为 `20.15 s`（距终局 `<= 4.0 s` 尚有差距），归因剩余 19 个 `!usesVt` 材质核内联展开（`inlinedBytes r = 0.88`、`virtual_texture r = 0.86`），已正式挂账至 **Card G**（`Uber-VT-Pure` + `MicroVisAttr`）；② `VirtualTextureAbi.ts:48-61` 将 `4 GiB` 卡按 `maxStorageBufferBindingSize >= 512 MiB` 误判为 `520 MiB` 桌面池，及 `VirtualTextureResidency.ts:1176-1180` 冷起/评测态 `64` 页转码突发尚未并入静默 EMA 预算，已诚实挂账至 **Card `G.6a`（零重烘前置止血）**。

### TSR-a · 3-Pass `Native TSR v2` 核心移植、`Q12/R12` 消暗解封与 `-1.58` MIP 冻结（已闭合）

**单树单卡串行次序：紧接 D 闭合后、E 开工前执行（`a0/a1` 代码与单测已合入 `c7b279e9`）。** 完整架构见[架构 V2 §7 C5](eengine-endgame-architecture-v2.md#7-c5--时域事件与重建)。

| 步骤 | 内容与优先移植落点 | 状态 | 退出证据与直接开工命令 |
|---|---|---|---|
| a0 标尺挂点与微修 | `Math.ceil` `18` 相、`CaptureTaps` `taa.output / post_taa_hdr`、Scope `375`、`roofline-model` 单历史写下界、`video-parity --domain taa-output` | **已合入 `c7b279e9`** | 实机跑 `node tools/diagnostics/wgsl-identity.mjs` 验证未武装 0 Pass / 0 B |
| a1 `T-SR0` 多尺度矩阵 | `final-pixel-temporal-matrix-gpu.mjs`（`1.0/0.77/0.67/0.58` + 14-Pass FSR3 未锐化同口径 + `family 6` 同实例柱遮挡/慢移/细线/斜刃 `MTF50 & Overshoot <= 3%`） | **已合入 `c7b279e9`** | 实机跑 `node tools/gpu-oracle.mjs final-pixel-tsr-baseline-matrix --json` 验证 4 项负控独立触发 |
| a2 现役基线取证 | 采集 7 族 × 8 ROI 三臂基线与 `video-parity.mjs --render-scale 0.67 --domain taa-output`，固化 2-Pass `R1–R3/R10/R11/R12/Q12` 数字 | **已实机落盘** | `.local/validation/tsr-a2-baseline-matrix.json`（251 项缺口，4/4 负控触发，`R12 -86.45%`、`Q12 -2.67%`）与 `.local/diagnostics/video-20261213-110428/`（`videoJod = 8.054`, `temporalPenaltyJod = 0.726`） |
| a3 3-Pass 单变量移植、7 项真 Bug 收口与 ABBA | ① `RenderTargets.setDepthHistoryEnabled(true)` + `hasPreviousDepth` 真史传递 + `expected_depth` 与静态 `>=2×2` 实心遮挡体尾迹检出（修 `R10` 与 `Fam 6 ROI4`，`hard_invalid` 并入去遮挡）；② Pass 1 内联去抖动 4 帧 `lumaHistory`、`prev_convergence` 抖动对齐与 9-tap `thin_feature_confidence`；③ Pass 2（Scope `375`）`rgba32uint` 8 帧块阴影变化（Halton 单帧细线防误杀、四象限一致光照阶跃 `step_shading`、`shading_change_out` 存有符号 `(q_diff, q_sign, block_shading)` 交 Pass 3 双线性滤波后再取模）；④ Pass 3 独立 `r8unorm` `convergenceHistory`、`smoothstep(0.15, 0.45)` 光照锁释放、Pass 2→3 16 B `sceneLumaStatsBuffer` ISO 100 饱和键 `k`（常景逐比特 `k=2.0`、`Fam 4` 线性至 `128`，修 `Q12` 暗化与 `R12` `65504` 高光）；⑤ 收敛门控 `-1.58` MIP 偏置 | **已闭合（2A 拍板）** | 2060S `shader-isa-audit.mjs` **8/8 `0 B spill`**（`maxVgprs = 82`）；`t2-check.mjs` **`PASS`**（`halves = 0.723%`、`resetABA = 1.056%`、`resetAA = 0.858%`、`taaHistoryResets = 0`）；`zero-tax` 7/7 归零；1650 Ti 校准 ABBA 净胜 `-10.327 ms (-41.57%)` `PASS`；2060S `T-SR0` 双缩放矩阵（`.local/validation/tsr-a-final-parity-matrix-rtx2060s.json`）缺口 `251 → 98 → 33/672`（4/4 负控触发，4/14 单元 0 失败；余 33 项均属 Q12 线性无偏 vs FSR3 Reinhard `-2.34%` 暗化/RTZ 口径冲突，经用户 **2A 拍板**保 Q12 无偏与原门禁不放宽） |
| a4 `T-SR1` 视频复验与双卡 Roofline 固化 | 在 `pg-seed-gi-lab` 跑同源 `video-parity.mjs --render-scale 0.67/1.0 --domain taa-output` 对 `1.0×` 16-spp `T2`（2060S `.local/diagnostics/video-20261213-161243/` 与 `video-20261213-162648/`），并在 `pg-lighting-parity hall` 固化双卡 3-Pass Roofline（2060S `0.67×` `.local/diagnostics/roofline-audit-20261213-161048/` & `165130/`、`1.0×` `161117/`；1650 Ti `131128/`），修复 `roofline-ledger.mjs` 稳态风暴窗口口径使 `historyStormCount === 0` | **已闭合（GI 静态残差归 E/F）** | 2060S 3-Pass 合计 **`0.7365 ms`**（`prepare 0.2308 ms / η=59.4%`、`block shading 0.1084 ms / η=27.3%`、`accumulate 0.3973 ms / η=32.6%`，聚合 **`η = 40.2% >= 32%`**，`1.0× 14.55 ms → 0.67× 9.51 ms` 省 **`-5.04 ms (-34.7%)`**，`historyStormCount = 0`；1650 Ti `1.25 ms / η≈36.5%`）；2060S `video-parity 0.67×` **`FLIP = 0.1366`**（较 `1f5fca07` `0.1658` 降 `-17.6%` 且优于同源 `1.0×` `0.1697`）、清晰度 **`median = 0.990 / p10 = 0.977`**、`videoJod = 8.051`（`1.0× = 8.395`，静止帧 0 静态残差确认归属上游实时 GI vs T2 零分摊 GI，随 **E/F** 闭环复验） |

### E · `USGRF` 零帧天空-云-闪电辐射场、`octFiltered` 天光-反弹解耦、`512²` 天气空间场与 `H31` 消偏（已闭合）

**全程以 `renderScale: 1.0` 及 `Ruler-v2` 多子线性集成参考（`--require-judge --seed-count 8`）在 RTX 2060 SUPER 上完成全栈实机收口。** 完整公式与蒙特卡洛推导见[架构 V2 §4、§5.2、§6.2](eengine-endgame-architecture-v2.md#62-usgrf-方向性天光-反弹解耦sharc-20-世界缓存分级混合反射与微缝多跳遮蔽pillars-2-4-6)。

| 施工子项 | 已闭合源码落点与关键架构决策 | RTX 2060 SUPER 实机闭合证据与否决记录 |
|---|---|---|
| **1 · `USGRF` Pillar 1：3 级 `16 m` 云 BSM + 视角无关 `CloudLightGrid` + 单趟 0 帧 `SkyCloudField`（含解析云地闪电注入）** | `CloudResources.ts`、`clouds.ts`、`PhysicalSkyIblResources.ts`、`physical_sky_ibl.ts`、`PhysicalEnvironmentRuntime.ts`、`PhysicalWeather.ts`、`WeatherController.ts`、`FogView.ts`、`gi_world_environment.ts`、`gi_surface_cache.ts`：3 级 `[2048, 14000, 65000] m` 云 BSM（`3×256² rgba16f = 1.50 MiB`，近场 `16.0 m/texel`）；`64×64×16`（`0.50 MiB`）视角无关云双散射+云内闪电网格；单趟 0 帧 `64²` `SkyCloudField` + LDS `SH-L2` + 同帧 `128²` GGX（退役 `PhysicalSkyIblResources` 0.1 s 节流与 6 阶段滞后）；`gi_environment` 与 `GiSurfaceCache` `cloud_solar_world` 全切 `USGRF`；实机排错捕获并修复 `FogView.ts` 0.90 Froxel 时域 EMA 在闪电边沿未冲洗导致的 15 帧残影 | `volumetric-clouds-w3` `PASS`（0 GPU 错，3 级 BSM 全量 `0.438 ms` / 交替 `0.1178 ms`，云隙对比 `211.97×`，`hzbEarlyOut = 10.65×`，`lightningBoostRatio = 221.84`，`idleZeroVramVerified = true`）；`sky-ibl-dfg` `PASS`；**`lightning-w6` `PASS`（`wallSilent = 0.0090 → wallDuringBolt = 0.3535` `f0` 响应且 `brightPixels = 0`，`wallPostF3/F15 = 0.0091`，`ghostDeltaF3 = 0`、`ghostDeltaF15 = 0`，`silentBoltBytes = postReleaseBytes = 0`）** |
| **2 · `USGRF` Pillar 2：`octFiltered` 方向性天光-反弹解耦、`pre_exposure` 缩放与 RGB 分项闭合** | `GiScreenProbes.ts`、`gi_screen_probe.ts`、`GiRenderer.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`FrameProgramLowering.ts`、`EcpAuditReadback.ts`、`lib/term-attribution.mjs`、`terms-check.mjs`、`component-ledger.mjs`：废除 `1024/256` 固定缩放改为 GPU `pre_exposure`（时域按 `E_cur/E_prev` 重标定）；`octFiltered.rgb` 存纯有限距反弹、`.a` 存 $V_{\text{oct,sky}}$（经紧凑 `octSkyHistory`），`octSpatialSh` 经 `array<vec4u>` 写 `probeEnvSh` 交 `probeEnvShSpatial` 输出 0 帧 `outEnvSh0/1`、Capture `out_half_env` 亦改 `array<vec4u>`（全阶段严守 WebGPU Core `<= 4` storage textures）；Roofline 二次精修复用 `wg_sh_r/g/b` 省 `3,072 B` LDS（`13,824 → 10,752 B`）+ 修 WGSL `select()` 惰性采样将 `GI/screen probes fused` 从 `2.7709 → 2.5556 ms`（`-0.215 ms`），并**实测否决并回退**将 `half_gi_sample_env_sh` 与 `half_gi_sample_oct_cone` 合并的循环融合（VGPR `88 → 94` 致 `HalfResGi` 反涨 `+0.041 ms`） | `terms-check.mjs` **`PASS`**（`.local/validation/a2-terms-20261213T185130.json`：`downgraded = false`，`pendingRows = 2` 仅余 Card I 透明/介质，6.19M 像素 0 错/0 非有限/0 负，RGB 子闭合 `sun <= 0.034%`、`diffInd <= 0.030%`、`specInd <= 0.028%` 全部 `<= 0.1%`，4/4 负控触发）；`gi-screen-probe` & `gi-surface-cache` GPU Oracle 全绿；`shader-isa-audit` **51/51 `0 B spill`**（`octSpatialSh 95 VGPR / 10,752 B LDS`） |
| **3 · `H31` 噪声依赖偏差剥离** | `PrevLitHistory.ts`、`gi_screen_probe.ts`、`CaptureOverrides.ts`：移除 `PrevLitHistory` Karis `0.02` 亮度压权；将 `gi_lumen_soft_knee`、Pass 3A `24.0` 射线截顶与 Pass 4 最大 tap 丢弃默认关闭并挂接 `revert.gi-h31-bias`（bit 256）单变量回退开关 | `pg-lighting-parity` 8-seed（`compare-20261213-185151`）下 0 非有限/0 火萤，`corridor` FLIP `0.2272 → 0.2164`（中位 `0.1857 → 0.1659`）、`atrium` JOD `7.789 → 7.881`（`+0.092`）、`glass` `worstRoi 0.5832 → 0.5122` |
| **4 · 复用唯一 `PrecipitationOcclusionPass` 的 3D 天气（`W5`）、`0.002` 真镜面解码与 OpenPBR 1.1 清漆双界面** | `PrecipitationOcclusionPass.ts`、`native_surface_weather.ts`、`GiSurfaceCache.ts`、`gi_surface_cache.ts`、`GiHitMaterial.ts`、`gi_hit_material.ts`、`deferred_surface_read.ts`、`lighting_brdf.ts`、`restir_di.ts`、`native_environment_brdf.ts`、`native_packet_visibility.ts`、`native_surface.ts`、`NativeSurface.ts`、`SssrRuntime.ts`、`sssr_intersect.ts`：复用既有 `512² ±40 m` `PrecipitationOcclusionPass` + `L1/L2 SDF` `+Y` 远场遮蔽与共享 `gi_apply_world_weather`（`birthApply` 12 storage buffers `<= 13`、关态 `0 B`），去除积雪 albedo 太阳/视角依赖，统一水膜 `IOR = 1.333` 与 Lagarde 孔隙暗化；无地板二次编码解锁 `0.002` 粗糙度 + 物理太阳盘方差展宽；主次命中统一 OpenPBR 1.1 清漆 $\eta_s$、$r_b'$ 与 TIR 暗化 $\Delta(\rho_d, K_0 = 0.59635)$ | `surface-weather-w7` **`PASS`**（`wetOutRoughness = 0.0235` 解锁旧 `0.04` 钳制、`sssrWetDelta = 0.427`、**`snowSunSwapMeanDrift = snowSunSwapMaxDrift = 0`**、`indoorWetAlbedoDiff = indoorSnowDiff = verticalWallSnowDiff = exemptSnowDiff = 0`、`occBytesAfter = 0`）；`pg-t3-white-furnace` & `white-furnace-audit` **13/13 球 `PASS`**（含 3 个清漆球，`maxAbsError = 0.001`、`maxEnergyGain = 0`）；`diagnostics-usgrf-ruler-v2` `detectClosedCavityFurnace` 单测全绿；`zero-tax` **7/7 `0 Pass / 0 B`** |

实机点名闭合记录：16 个点名单测 **97/97** + `check-quick.mjs` **5/5** 全绿；RTX 2060 SUPER 串行实测 6 项 GPU Oracle + `terms-check` + **`component-ledger`（`.local/diagnostics/ledger-20261213-193602/`，`atrium` `sunDiffuse = 1.005 / sunSpecular = 0.997 / diffEnvDirect = 0.915`、`hall` `sunSpecular = 0.980 / diffEnvDirect = 0.845`，零天光-反弹正负抵消）** + `pg-t3-white-furnace` + `white-furnace-audit` + `shader-isa-audit`（51/51 `0 B spill`）+ `zero-tax`（7/7）+ `roofline-ledger`（`.local/diagnostics/roofline-audit-20261213-184922/`，`modeledTimeCoverage = 1.00`、`historyStormCount = 0`）+ Cycles 方案 A OpenPBR 1.1 完整 6 机位 × 8-seed 缓存（[render.py](../../tools/diagnostics/oracles/t1-cycles/render.py) @ `059d25b7`，`.local/diagnostics/compare-20261213-195233/`，`8,192` 有效 spp 全盘缓存落盘，6/6 机位全线改善：均 JOD `7.949 → 7.986`、均 FLIP `0.2757 → 0.2522` `-0.0234`、均 hdrFLIP `0.5377 → 0.5099`，`hall (0,1024)/(256,960)` 阳光木地板 `E/C = 1.005 / 1.001`，详见[GI 实测账本](../performance/gi.md)与[体积云实测账本](../performance/clouds.md)）。明确挂账项：① 真 GPU 封闭腔体多跳白炉实景（`detectClosedCavityFurnace`）挂账 **V3 中期集成验收** 必过门禁；② `GI/HalfResGi` `+0.39 ms` ADD 成本与窄亮条 `r=0.18..0.45` 光泽 RelRMSE 挂账 **H/M5 + H/M7** 统一重构清偿；③ GTX 1650 Ti 双卡交叉收据归 **J** 决算。

### F · `SHaRC 2.0` 快慢双窗 1 帧重置与 `M3b` 动态近场六类问题（已闭合）

| 原问题与动态天气扩展 | 已闭合源码落点与关键架构决策 | RTX 2060 SUPER 实机终验退化与对账证据 |
|---|---|---|
| 1 · 动态灯 / 快门 / 闪电引发 GI 方块或百帧滞后 | `gi_surface_cache.ts`、`GiSurfaceCache.ts`、`GiRenderer.ts`、`GiScreenProbes.ts`、`gi_screen_probe.ts`：`80 B/cell`（`20.00 MiB`）对称方差归一化 2 帧同号滞回双窗 + 零灯态 $O(1)$ `E_loc = 0` + 事件驱动 `stepBurstLocal / stepBurstBounceTrace / stepBurstBounceCommit`（`0 B` 额外显存、稳态/公转 `0.000 ms`）+ 3 帧屏探针冲洗（`probeStepFlushFrames = 3`，`respAlpha = 0.85/0.70`） | `card-f-dynamic-m3b` F1 **`PASS`（9/9）**：关灯 `SHaRC E_loc f0 = 100%`、屏 GI `offF0 = 84.81%` → **`offF1 = 94.93%–95.24%`（`T_95% = 1f`）** → **`offF2 = 98.95%–99.02%`（`T_99% = 2f`）**；开灯 `SHaRC E_loc f0 = 100%`、全房 `allIndF2 = 97.96%–98.20%`（`T_95% <= 2f`、`allDebt 75782→0`）、屏 GI `onF0 = 74.18%–79.43% → onF1 = 87.60%–93.09% → onF2 = 92.26%–95.36% → onF30 = 98.34%–99.52%`；公转 `orbitMinBlock = 0.43074`（0 黑块）、`clears = 0`；`lightning-w6` `PASS`（`ghostDeltaF3/F15 = 0`） |
| 2 · 点光连续运动漏页 | `LocalVsmPass.ts`、`vsm_local_demand.ts`：英雄动灯 `2×2` 步幅 + `mip+1` 回退；全动帧 8 邻角扩张 + `mip 3` 兜底；`1.25`-texel Nyquist PCF 下限 | `card-f-dynamic-m3b` F2 **`PASS`**（`totalUmbraSamples = 1607`、`worstUmbraLeak = 0`）；`local-vsm` 8 灯 1080p 全动 **`0.6451 ms <= 1.40 ms`**、`steady = 0.2151 ms`、`idleAllocatedBytes = 0`；`vsm-local-invalidation` `PASS`；固定相机 `moving-light` Cycles T1 序列 **`PASS`**（`videoJod = 8.138`、`oneFrameOffsetCaught 4/4`） |
| 3 · 跨 cube 面与跨页近距偏移 | `vsm_local_demand.ts`、`vsm_local_sampling.ts`：邻面边界页预标 + 跨 90° cube 面重选（`max(|ndc|) > 0.90` 守卫）+ 无循环 2-probe 重查（`resolved_mip → mip 3`）+ 共享 `focal_scale` | `card-f-dynamic-m3b` F3 **`PASS`**（`seamVisCount = 6708`、`seamDiff = 0.0008`）；`local-vsm` **`seamDiffPct = 0.0004%`**；静态 `local lights & VSM` ADD 成本收回 `94.4%`（`+0.805 → +0.045 ms`） |
| 4 · 低模终结线 | `vsm_local_sampling.ts`、`native_local_lighting.ts`、`restir_di.ts`、`opaque_deferred_lighting.ts`：移除 `ndl <= 0.005 -> return 1.0` 白点 Bug，落实 Estevez & Chiang 2019 几何地平线衰减 + 曲率弦抬升与 `ndl_g < 0.06` 零误差快路径 | `card-f-dynamic-m3b` F4 **`PASS`**（`backlitSphereCount = 323`、**`maxBacklitSphereVis = 0.00000`**）；`deferred_local_direct = 84 VGPR / 0 B spill` |
| 5 · 动态大物与 `< 10 cm` 薄几何 | `GpuScene.ts`、`RendererCore.ts`、`GiDynamicClassifier.ts`、`GiRenderer.ts`、`GiWorldSdf.ts`、`gi_world_sdf.ts`、`gi_world_trace.ts`、`sssr_intersect.ts`：修复 `GpuScene` 同帧 `changesSince/effectiveContentRevision`（消除首动 1 帧滞后）+ `recentTransformMask` 首动 0 帧纳入 + SoA Plane-2（32 B 热 AABB / 96 B 冷 OBB，`< 9.5 cm` 薄件，全局联合 AABB 零循环早退，Plane-1 优先追踪，单候选 8 步 `mip0`，`< 6 cm` 精 OBB） | `card-f-dynamic-m3b` F5 **`PASS`（10/10）**：闭快门 `t = 1.91`、开快门 `ESCAPE`、`4 cm` 薄墙 `t = 1.98`、动细杆 `0.58 → 1.38`、**静止刚体首动 `f0` `t = 1.4999 (flags=8)` / 次帧 `ESCAPE`（0 残影 / 0 `PAGE_UNKNOWN`）**；`gi-g3a-local-invalidation` `PASS`（0 全清）；`gi-sdf-trace` `PASS`；`dynamic-t1 rigid-body` `videoJod 6.621 → 6.840`；ISA 57/57 `0 B spill`（`84 / 129 / 112 VGPR`） |
| 6 · 暗柱与亮庭院 1–2 px 白边 | `opaque_deferred_lighting.ts`、`OpaqueDeferredLightingPass.ts`：半分辨率 GI `2×2` 最近前景代表（`88 VGPR`）+ Cauchy-Schwarz `rel_z <= 0.015` 零误差快路径 3D 点到面双边上采样（守 `NATIVE_GI_UNRESOLVED_SKY = 0.002`）与 `localShadows: false` 变体预热 | `card-f-dynamic-m3b` F6 **`PASS`（5/5）**：`60.69×` 宽柱 `edgeToInnerRatio = 1.005 / leak = 0.008%`、**1 px 奇列暗杆 `x = 199` `prod = 0.00013` vs `revert = 0.13031`（`2.102×` 亮白边）**；实景 `pg-seed-gi-lab / pillars` `18.74×` `edge1ToInner = 1.0853 / leak = 0.48%`（零白边）；`GI & environment` ADD 成本收回 `85.8%`（`+0.195 → +0.028 ms`） |

> **2026-12-14 闭合结论（用户实机目视与 F1 曲线签认通过）**：上述全部技术缺口均已实机闭合（11/11 GPU Oracle、17 文件 121/121 单测、57/57 ISA `0 B spill`、同会话 ABBA `PASS +1.87% / +0.232 ms`、锁频 `hall P50 = 12.93 ms / P95 = 13.63 ms`、`t2-check PASS (0.781%/0.882%)`、`zero-tax PASS`、固定相机 `moving-light` & `rigid-body` T1 序列 `PASS`、8-seed Cycles 6 机位全盘净胜 `FLIP 0.2522 → 0.2512`），现已正式闭合并进入 **V3 中期集成验收**。

## 4. 高风险路线的最小证伪实验与已定型否决边界

每行设计为具备依赖后 1–2 个工程日内可给出第一项否决证据的独立实验。**凡已通过 Turing 微架构占用率模型或蒙特卡洛积分证伪的负优化路线，直接标明“已证伪跳过”，不在生产树上重复踩坑。**

| 实验与依赖 | 最小对照、直接测量与微架构约束 | 淘汰条件与当前定型裁决 |
|---|---|---|
| **查询栈与 `Merged-CWBVH-8`，H/M5（接 C/D）** | **已证伪跳过 `WG=64 + 24 KiB` 未压缩二叉栈**（Turing `64 KiB/SM` 下仅 `12.5%` 占用率，非相干吞吐跌至 `28.8 kRays/ms` 负优化 `2×`）。直接在同一 V5 cut 上对比现役 `BVH2 WG=1` 与 **`Merged-CWBVH-8`（`WG=64`、`80 B` 合并共享平面八叉量化节点 + GPU 4 三角微叶子子树、`36 B` 内联三角、`uint2` 位栈 + `4.00 KiB` 16 层 LDS 短栈 + 预解析实例根）**，先过薄板/共边 watertight T0，再测 200 株 MASK 实例与 262k 多层相干/非相干射线 | 任何 T0 漏命中、栈满变 `ESCAPE` 或 RGA/Nsight 检出 `> 0 B` spill 即停；双零溢出 + WebGPU 静态参考（阴影热核 `<= 56–60 VGPR`、通用命中核 `<= 64–72 VGPR`）；真实 GPU 时间戳门禁（RTX 2060 SUPER 正常 Boost 实测：相干 `>= 600–1,000 kRays/ms`、多层非相干 `>= 220–350 kRays/ms`，1650 Ti 按 `~0.45×` 算力比折算） |
| **世界缓存与级联，C/E/F** | **已证伪否决纯 `3D Split RC`**（1650 Ti `11.4 ms` + `+40.1 MiB` + `49–280` 帧滞后）与**逐像素软件 `ReSTIR GI`**（`16.5 ms` + 墙角空间腐蚀）。在封闭漫反射盒、拐角发光体、交错薄墙与 3 帧闪电脉冲上直接验证 **`SHaRC 2.0`（活跃压实 + `SH-L2` 回灌 + `M=2/M=24` 双窗重置）+ `octFiltered` 天光解耦** | 能量随方向有效率漂移、阶跃响应 `> 2` 帧、出现 `E_loc = 0` 黑块或封闭腔体白炉增益/损失 `> 3%` 即回查键校验与 `UNKNOWN` 分支 |
| **方向光泽表示，E/H** | **已证伪否决 9 系数 `L=2` `SH-Exp` 作全局光泽表示**（`r = 0.18..0.55` RelRMSE 达 `140%–156%`）。直接验证 **`0 B` 增量 `octFiltered` 天光-反弹解耦（`.rgb` 场景反弹 + `.a` $V_{\text{oct,sky}} \times 128^2$ `SkyCloudIBL`）** 与 H/M7 三级粗糙度交接（`r < 0.25` 精确三角、`0.25..0.55` 交叉过渡、`r >= 0.55` 方向锥） | 旋转窄亮条峰值/半高宽失真、室内漏天光或 `detectClosedCavityFurnace` 跨档接缝 `> 2.5%` 即停 |
| 查询域与多视图，C/D | 大量离屏实例加单个镜中可见物；依次增大总实例域保持实际需求域相同，交换双 View 顺序 | 查询快照仍线性复制全域、屏外投射体丢失或旧代迟到覆盖新代即退回空间块分片准入 |
| 命中材质 `4C` 队列，C/E | 固定有效 hit 数，扫真实 route 数（`1..256`）与 VT bank 数；分类计数-扫描-散射对照 `R×C` 预留 | 分配仍为 `R×C`、超 128 路由落入黑色 `VOID` 或未解析数不闭合即停 |
| **主可见性 `Hybrid 2B-Uber` 与 `8×8` 变长闭包池，G** | **已定量证伪跳过全屏纯 Compute 直出**（无 Mesh Shader `TU117` 上 `4.28 ms` 劣于 `2B-Uber 2.18 ms`）与 **`40 B` 非标全屏 `RT3`**（暴雨 `75.94 MiB` 流量）。在 `-1.58` MIP 偏置与 50..160 VT 材质压力下直接验证 **`Uber-VT-Pure` 零分支硬件着色 + `MicroVisAttr`（`<= 36 VGPR`）+ `8×8` 双位图 `POPC` 变长闭包池** | 共面覆写、`:461` 溢出丢面、双 Mip 缺页、`8-bit` 首顶点 `local_primitive` 失配、`RT3 > 0 B` 残留或 `shader-isa-audit` `> 0 B` spill 即停；四腿 ABBA 达 `netWin: PASS` 后一次删除 `RT3` 与 `Scope 365` |
| **VT 单核 `TV-MicroNTC + u16 Guided-BC7` 超压缩流送，G.6（接 D、G.1）** | **已实测否决纯 `1/2` 分辨率网格一刀切**（`1 px` 字模贴花 `FLIP 0.0687–0.0892` 越线）与 **朴素 NTC 喂无引导 `TryMode137CS`**（`3.607 ms` 劣化）。在砖墙/拉丝金属接缝（`r = 0.012..0.06`）/工业字模/高频碎石水洼与 `MASK` `exact-r` 植被上，验证 `1/1 G_hi + TV` 金字塔 + `u16` 引导头 + 核内局部 P-bit 重拟合 + `FusedMicroNtcGuidedBc7Bc5CS` + 离线 RDO 双门禁自动回退 + 跨 `528²` Super-Tile `8 px` 裙边一致性 | 任一选中 `ntc-guided-bc` 瓦片 `FLIP Mean > 0.045`、`exact-r` 覆盖率漂移、跨 `528²` Super-Tile `8 px` 边界在 `-1.58` MIP 下出现接缝、1650 Ti 24 物理页转码 `> 0.50 ms` 或 `shader-isa-audit > 0 B` spill 即收紧 RDO 门禁或自动回落 `bc-page / XUBC7` |
| 植被全链路光学，G | 单叶 → 单株 → 林段，独立切换几何 LOD、alpha mip、风场姿态、八面体 impostor 与冠层代理 | 可见跳变、正背光透射无法同时闭合或同株在 VSM 与冠层重复消光即否决该近似 |
| **校准版 `V2-H2-Ultra` 阴影终局与分瓣多光，H2（接 G、H/M5）** | **已证伪跳过六条次优或违背通用性路线**：全屏纯光追阴影（密林 `4–8 ms` 缺远场）、每簇 `2-bit` 微掩码（稀疏松针跳过率 `~0%`）、无后验方差门控宽核与无 `hitDist` 膨胀 `FFX_DNSR`（`5° N=2` 切帧越线）、UE 5.8 `MegaLights` `LTC × 标量影`（柱后高光穿透）、在 `CWBVH-8` 内硬编码竖直圆柱解析焦散特判（违背任意网格物理通用性且膨胀遍历核寄存器）、以及 `0–25 cm` 预步进错读不含草叶的 pre-GroundCover `currentHzb`。直接验证 **`25cm groundCoverDepth` 预步进 + 稀疏索引 `N=3 SW-OMM` + `SMRT` 包络膨胀 `8×4 ReceiverMask` + 后验方差椭圆 `SIGMA-Pyramid` + Heitz `GGX VNDF` 分瓣多光解调（`<= 0.5 ray/px`）+ 通用双界面菲涅尔/Beer 有色透射与 `64×36×32` 共享阴影体** | 任一太阳角（含 `5° N=2` 切帧）或柱后高光遮挡面光越 `T1` 红线、`SMRT` 膨胀掩码出现 `> 0 px` 斜射切影、草海/代理凹槽/WPO 出现伪影、1650 Ti 太阳超 `0.65 ms` 或 `16–128` 混合灯超 `1.2 ms` 或松林 VSM 超 `1.8 ms` 或 `> 0 B spill` 即停 |
| 体积介质、云光与实体折射，E/I | 均匀雾 T0 解析两段闭合 → 同三维密度场 OpenVDB Cycles `W-T1`（HG+Draine、`volume bounces >= 64/128`）→ 室内暗房雾 `W3` → 固定 `R, H` 平移相机离轴段 → 实体玻璃板/球 Snell+TIR+吸收 | 平移相机改变固定世界光段 `R → H`、屏幕光束与 Froxel 重复计入（`W2`）、室内雾漏晴空或实体玻璃出口错误即停 |
| 时域与 3-Pass 超分，TSR-a / TSR-b | `final-pixel-tsr-v2-parity-matrix`（`1.0/0.77/0.67/0.58`，`family 0..6` 含同实例柱遮挡 `R10`、慢移斜刃 `MTF50 & Overshoot <= 3%`、`8192` 高光 `R12`）+ `video-parity --domain taa-output` + 60 FPS Cycles 瞬时快门视频 `G-SR1` | 任一 `G-SR0` 指标劣于 `1.0×` TAA 或 14-Pass FSR3、能量偏差 `> 0.5%`、斜刃过冲 `> 3%` 或 Turing `> 0 B` spill 即否决 |

**六类射线单独记账。** 短程 opaque any-hit、短程 MASK any-hit、相干镜面 closest-hit（`r < 0.25`）、中粗糙镜面（`0.25 <= r < 0.55`）、非相干漫射（世界出生/补查）、动态 TLAS refit 后的混合查询。逐类记录请求数、真正进入 `Merged-CWBVH-8` 或三级 SDF 的条数、`HIT / CLEAR_TO_END / ESCAPE / UNKNOWN` 分布、平均步数、着色耗时与四腿 ABBA 净收益。

## 5. V3 后的生产切换与终局收口（G → I）

### G · `Hybrid 2B-Uber` 主表面、`MicroVisAttr` 解耦前端、`8×8` 变长 OpenPBR 闭包池（退役 `RT3`）、全链路植被与 `G.6` 单核 VT 超压缩流送（已闭合，待用户目视签认）

完整微架构推导、位级协议与可移植算法证明见[架构 V2 §3.1、§4 与 §8.2.4](eengine-endgame-architecture-v2.md#31-唯一-winnerhybrid-2b-uber-零分支主表面与-microvisattr-微三角解耦前端)。已按单树单卡一次切换闭合以下六项闭环，彻底退役全屏 `31.64 MiB RT3` 与 `40 B Scope 365 Extended HW MRT`，并在用户批准 **方案 2** 后经 Nsight/RGA 根因诊断收口硬件 Roofline：

- **方案 2 Roofline 收口实证（RTX 2060 SUPER，2026-12-14）**：初始将大三角清漆扩展材质踢出硬件光栅走 8-chunk `MicroVisAttr + Ext-Via-Vis` 时，`pg-lighting-parity / hall @ 1.0×` `NativeSurface/compute-3` 飙至 `0.9912–1.0023 ms`（`cmdP50 = 14.42 ms`）。实机 dump live WGSL + RGA（`69 VGPR / 0 B spill`）+ Nsight Graphics Trace 证伪寄存器溢出，定位两处硬件根因：① 20 次空 `(0,0,0)` `dispatchWorkgroupsIndirect` 触发 Dawn D3D12 `IndirectDispatchValidation` + `UAV↔SRV` 管线排空（`0.4408 ms`）；② 50.6 万清漆地板大三角脱离固定功能插值器并产生 `64 B/px` `MicroVisAttr` DRAM 往返（`0.5967 ms`）。按用户批准的 **方案 2** 收口：① 将 `MicroVisAttr` 精确门控至 `Boolean(program.virtualTextures)`（且 `wind=true` 门控至含风场景），消除非 VT 核与 `surface-weather-w7` 切换空派发税（`wetRippleDeltaMs = 0.0002 ms`）；② 新增 Scope `376 Geometry/2B TileClosurePreAlloc`（`14 VGPR`、`0.0868 ms`、`η = 43.0%`）并在单趟 `Scope 364` 合入 **`Extended-Sparse HW MRT`**（严格守住 `RT0..RT2 = 16 B <= 32 B` WebGPU Core、`RT3 = 0 B`，无混合瓦片零原子 `vec4u` POPC 直写 `Slab 1/2`，混合边瓦片与 HZB Phase 2 走 `TileClosureCompactMixed` `19 VGPR` 无损合并）。收口后 `NativeSurface/compute-3` 暴降至 `0.0445 ms`（`-22.5×`）、`2B Fast+ExtSparse HW MRT = 0.3294 ms (η = 33.8%)`、`hall cmdP50 = 13.1534 ms`（`-1.27 ms`）、`NativeSurface` VRAM `79.134 → 61.544 MiB`（整帧物理显存 `503.857 → 486.267 MiB`，净省 `-17.59 MiB`）；全量 63 核 RGA ISA `0 B spill`、`card-g-surface-closure-vt` / `surface-weather-w7` / `foliage-shading-wind` / `sssr-production` 全绿、`terms-check PASS (<=0.0347%)`、`pg-t3-white-furnace 13/13 PASS`、`zero-tax 7/7`、300 帧运动 `tailStatus PASS (P99/P50=1.130)`、8-seed Cycles 6 机位零回退（`.local/diagnostics/compare-20261214-094523/`，均 JOD `7.9865 → 7.9920`，`displaySelfCheck 6/6 PASS`）。1650 Ti 跨卡 ABBA 与全量 V5 离线场景重烘后 Bistro Fresh-Profile 冷起复测登记归 **J**。

| 施工子项 | 精确源码落点与可移植替换机制 | 自动化检测器与整卡退出硬指标 |
|---|---|---|
| **1 · `Uber-VT-Pure` 零 `switch` 全量归并（消除 `!usesVt` 与 `24` 类断崖）** | `gpu/GpuNativeMaterialScene.ts:1151-1156`、`gpu/UberStandardMaterialBindings.ts:713, 935`、`gpu/GpuNativeMaterialPublication.ts:123, 432`：删除遗留 `!usesVt` 门控；对共享唯一 `vt_page_table` 与 `144×144` 物理图集的纯 VT 标准材质启用零 `switch(bank)` **`Uber-VT-Pure`** 单一 `Fast HW MRT` Render PSO（由 `material_slot` SSBO 驱动参数与页基址），将 `86%` 大三角从软件 Compute 溢出重新收归硬件固定功能插值与 ROP | 50..160 VT 材质场景大三角硬件 MRT 覆盖率 `>= 82%`（`0` 因 `24` 类上限被动跌入 Compute 的纯 VT 标准材质）；1650 Ti 主表面总耗时压至 `<= 2.40 ms @ 1.0×` / `<= 1.10 ms @ 0.67×`，四腿 ABBA `netWin: PASS` |
| **2 · `MicroVisAttrInterpolate` 微三角前端解耦（`<= 36 VGPR`）** | `render/surface/NativeSurface.ts`、`shaders/native/native_surface_frontend.ts`、`shaders/winner_interpolation.ts`：借鉴 idTech 8（GPU Zen 4）从 `196.40 KB` 内联 `computePass1` 拆出独立 `<= 36 VGPR`（`0` 纹理绑定）微三角属性与精确透视重心导数插值核，材质求值核仅读取紧凑插值缓冲与共享 VT 图集（复用于 D 卡的单 `GPUShaderModule` `override` 特化） | `shader-isa-audit.mjs` 验证 `MicroVisAttrInterpolate <= 36 VGPR`、材质核 `<= 56 VGPR` 且全路径 **`0 B` spill**；HW 与 SW 微三角在近裁面、UV wrap 与掠射角导数逐像素一致 |
| **3 · `8×8` 双位图 `POPC` 变长（`0 / 16 / 32 B`）OpenPBR 1.1 闭包池（退役 `RT3` 与 `Scope 365`）** | `NativeSurface.ts:345`、`FrameProgramLowering.ts:368, 1549`、`GpuNativeMaterialScene.ts:1441-1475`、`shaders/deferred_surface_read.ts:228`：天气孔隙暗化（`RT0` 2 ALU）与水膜/积雪（光照/反射现场读 `512² WorldWeatherClipmap` + `geom_oct8`）实现**零 `RT3` 解耦**；作者扩展材质走 `Ext-Via-Vis -> NativeSurface/TileClosureShade`（每 `8×8` 瓦片 `subgroupBallot` 1 次原子分配 + `32 B` 双位图 `POPC` 头 + `16 B Slab 1` 清漆/自发光/`EON` + 按需 `16 B Slab 2` 导体 `F82`/丝绒 `Fuzz`/各向异性/薄壁次表面）；**彻底删除全屏 `31.64 MiB RT3` 与 `40 B` 非标 `Scope 365`** | `auditSparseTileClosurePool` 全绿：`fullScreenRt3Bytes === 0`、暴雨 `weatherAllocatedClosureSlabs === 0`（扩展层流量降 `>= 80%`）、无扩展材质场景池显存 `= 0 B`；全链路颜色附件 `16 B <= 32 B` 100% 符合 WebGPU 核心规范；OpenPBR 五类材质与有色金属 `F82` / 车漆 / 丝绒对多子集成 Cycles 闭合 |
| **4 · 共面 Early-Z 身份守卫、`hwIndices` 溢出零丢面、随机双 Mip VT 与 `8-bit` `meshopt` 首顶点编码** | `NativePacketPipelines.ts:119`、`native_packet_visibility.ts:416, 912, 1205`、`view_geometry_route.ts:461-489, 830`、资产 Cooker：① 在 `depthReadOnly: true`（保 100% pre-shader Early-Z）片段着色器中**先于均匀控制流求值纯寄存器 `dpdx/dpdy` 导数**，再核对 `textureLoad(visibility, px, 0).xy` 身份，不等即 `discard`，后续纹理采样走 `textureSampleGrad`（严守 WGSL 均匀性规则）；② `:461` 超 `2,621,440` 索引上限的存活簇原子降级至 `vis_bins` 走 SW 微三角（`0` 丢面）；③ `:1205` `1/8 VT Feedback` 升级为 `floor(lambda) + select(0u, 1u, fract(lambda) > halton_z)` 覆盖三线性双 Mip；④ 移植 **`zeux/meshoptimizer`（MIT）`meshopt_generateProvokingIndexBuffer`** 循环保向轮换将 `(hw_idx << 8u) | slot8` 首顶点槽（`@interpolate(flat, first)`）直映为 `local_primitive`（`0..127`，零非标扩展，省 `60%+` VS 调用；需于 G 卡随集群格式 V5 携带 `<= 256 B` 重排映射或预重排顶点重烘） | `detectCoplanarWinnerCorruption`（`corruptedPixels === 0`）、`detectVtMipSeamAndIndexSpill`（`missingTrilinearFraction <= 2%`、`droppedVisibleTriangles === 0`）与 `verifyProvokingMeshlet8Bit`（`<= 256` 槽位 `100%` 精确恢复）全部 `PASS` |
| **5 · 全链路植被几何、双向透射、稀疏索引 `N=3 SW-OMM` 与冬季冠层光学（向 `H/H2` 移交）** | `MeshSdfMask.cpp:62`、`GiAssetDistance.ts:113, 347`、`shaders/foliage/foliage_optics.ts`、`OctahedralImpostorBaker.ts`、`CanonicalMaterial.ts`：接通 `maskCoverage` 元数据；**趁 G 卡 V5 资产统一重烘窗口，为 `AlphaTest` 植被离线生成稀疏索引 `N=3`（`64` 等面积重心子三角）`2-bit` `SW-OMM`（`2-bit/tri` 头 + 仅 `Mixed` 三角 `16 B` 块，松林均摊 `~9.1 B/tri`、不透明几何 `0 B`，取代跳过率 `~0%` 的每簇 `2-bit`），并向透明材质暴露通用 `(ior, sigma_a)` 吸收参数（禁几何原语半径特判）**；远景八面体 `canopy_atten / sub_thick` 直读既有 `RT0.a / RT1.b` 植被位（零 `RT3` 依赖）；由单叶 → 单株 → 林段 → 代表性密林逐层对齐几何 LOD、alpha mip、正背光透射、冬季冠层挂雪（读 `WorldWeatherClipmap`）、风场速度与 VSM 互斥消光 | 稀疏 `N=3 SW-OMM` 在松针卡上 `VT` 阴影跳过率 `>= 80%` 且与原图 Alpha 误差 `< 0.1%`；同一株树在近景 MASK、中景 LOD 与远景八面体过渡无覆盖跳变或双重阴影消光；正背光透射对 Cycles 闭合且风场运动向量无时域闪烁 |
| **6 · `G.6a` 零重烘 VT 止血 + `G.6b` RDO 双门禁 `TV-MicroNTC + u16 Guided-BC7` 单核直出流送** | `gpu/VirtualTextureAbi.ts:48-61`、`gpu/VirtualTextureResidency.ts:46-52, 1173-1225`、`gpu/ImageTextureTranscoder.ts:217-222, 359-424`、`shaders/gpu_bc_encoder/directxtex_bc7.ts:1216-1316`、`shaders/gpu_bc_encoder/betsy_bc4_bc5.ts:27-92`、`assets/ImageTextureProduct.ts:40-64`、`assets/codec/ImageTextureCook.ts`、`assets/codec/GeometryZstd.ts`（详设计见[架构 V2 §8.2.4](eengine-endgame-architecture-v2.md#4-rdo-双门禁自适应-tv-microntc--u16-guided-bc7-单核直出虚拟纹理流送g6a-零重烘止血--g6b-随-v5-重烘投产)）：① **`G.6a`（零重烘前置止血）**：将 `VirtualTextureAbi.ts:48-61` 接入 `GpuVramGovernor` 真实显存档位，在 `4 GiB` 卡上**优先保住 `128–144 MiB` 物理图集防 `-1.58` MIP 页抖动**、主砍 `smallPromotionBudgetBytes`（`256 → <= 32–48 MiB`）与上传暂存；将 `VirtualTextureResidency.ts:1176-1180` 前 `90` 帧 / `resident < 128` / 评测态 `64` 页转码突发纳入静默基线 EMA 预算；② **`G.6b`（随 G.4 V5 统一重烘投产）**：落地单核融合 `FusedMicroNtcGuidedBc7Bc5CS`（`1/1 G_hi + TV` 金字塔 + `3,728 B` Constant Cache `f16` MLP + 外积流式累加 `<= 28 VGPR` + 时分复用 `5.5 KiB` LDS 直调 MIT `EncodeBlockCS` 与去原子版 `betsy_pack_bc4_indices` + `u16` 全 8 模式引导头核内局部 P-bit 重拟合），复用 `GeometryZstd.ts` 并以 `<= 2 MiB` 环形缓冲替代 `72 MiB` `ImageBitmap/bc7Scratch` 暂存；严格执行五项护栏（`exact-r` 无损直通 + sRGB/线性分离；跨材质共享/非 8 通道/HDR 自发光贴图自动路由单平面 `bc-page / XUBC7`；`cook:dev` 零训练快烘 vs `cook:release` 增量哈希缓存训练；跨 `528²` Super-Tile `8 px` 裙边加权与一致性检校；离线 RDO 双门禁 `NTC_zstd <= 0.85 * BC_zstd` 且 `FLIP Mean <= 0.045` 自动择优） | `4 GiB` VT 显存上限 `<= 194–208 MiB`（较现役 `520 MiB` 净释 `~312–326 MiB`，转码暂存 `72 → <= 2 MiB`）；`shader-isa-audit` 验证单核 `0 B` spill（`f16 <= 28 VGPR` / `f32 <= 44 VGPR`）；1650 Ti 24 物理页直出 `<= 0.50 ms`（稳态渲染帧 `0.00 ms`）、甩头 `24` 新页收敛由 `36` 帧（`600 ms`）压至 `<= 4` 帧且冷起无 `10 ms` 尖刺；全部选中 `ntc-guided-bc` 瓦片 `FLIP Mean <= 0.045`（`< 0.10 >= 98%`）、`exact-r` 植被零漂移、跨 `528²` Super-Tile `8 px` 边界 `-1.58` MIP + 16× 各向异性零接缝；场景 PBR 贴图载荷较纯 `bc-page + Zstd` 净减 `>= 40%` |

### H · `Merged-CWBVH-8`、内联微缝 `AO_mb`（退役 `ContactAoPass`/`XeGtao*`）与 `HybridReflectionsRuntime`

分步在单一 `master` 树串行闭合（`H/M5` → **`H2` 阴影终局卡** → `I/M6` → `H/M7`）：
1. **`H / M5` 统一高速查询、超薄半分辨率 `32-bit VBAO`（Pass 2B 零重算复用）与 `Bitmask-GGX` 方向镜面遮蔽**：
   - 将 `GiSceneQuery.ts`、`GiExactTrace.ts` 与 `gi_scene_query.ts` 一次切换至 **`Merged-CWBVH-8`（`WG=64` + 4 三角 GPU Morton 微叶子子树 + 预解析实例根零二分查找 + 纯寄存器 TLAS `uint2` 位栈 + `4.00 KiB` LDS 短栈 + `36 B` 内联三角 + $O(1)$ 原子 `64-Bin` 方向/Morton 排序 + 独立 post-hit 属性解码 Pass）**，经 RGA 与 Nsight Graphics 确认**双零溢出（`0 B spill`）** + 静态参考（解耦纯阴影热核 `<= 56–60 VGPR`、通用命中核 `<= 64–72 VGPR`）与正常 Boost 频率下真实 GPU 时间戳吞吐（2060S 相干 `>= 600–1,000 kRays/ms`、多层非相干 `>= 220–350 kRays/ms`，1650 Ti 按 `~0.45×` 折算），并向 `H2` 暴露解耦后的不透明/+OMM 热核与按需有色玻璃透射核（支持 `[t_min, dist - ray_end_bias]`、背向面 $-\mathbf{N}_g$ 偏置、稀疏 `N=3 SW-OMM` 与通用双界面菲涅尔/Beer 有色透射）。
   - **依据 TU106 Nsight 实卡证伪结果（2026-12-14 `isolated_hw_report.json`），正式定型超薄半分辨率独立 `32-bit VBAO` Compute Pass（`Opaque deferred/VBAO half-res`，`<= 56 VGPR`、`0 B spill`、`1,024 B` `16×16` 线性深度 LDS、剥离 `closure_pool` 零清漆税、内循环 `0` 次 `inverseSqrt` 有理角映射 + 固定 4 步展开 + 帧间 `2×2` Checkerboard 抖动，2060S Boost `<= 0.18–0.20 ms`）+ Pass 2B `288 B` `6×6` LDS 复用 `deferred_upsample_half_gi` 双边权重（增量 `<= 0.03 ms`、`0` 额外 VGPR、`0` 新增屏障）**，同步落地薄件区间置位、条件区间分裂多跳比 $W_{\text{micro}}(\rho)$ 与 `Bitmask-GGX` 方向镜面锥遮蔽；移除标量 `mat_occ` 二次乘算，**同批删除 `ContactAoPass.ts`、`shaders/ao/contact_ao.ts` 生产挂载及 7 个 `XeGtao*` 死文件**，**AO 关闭态严格 `0 Pass / 0 B`（`"VBAO"` owner 归零）**；同时立下架构禁令：**后续 `H2`、`H/M7` 严禁再往 `97 VGPR` Pass 2B 硬塞重计算循环**。由 `evaluateZeroWhenOff`、`detectThinBlockerOcclusion`、`detectDirectionalSpecularOcclusion`、`component-ledger` 与 `detectClosedCavityFurnace` 联合签收。
2. **`H / M7` `HybridReflectionsRuntime` `64-Bin` 解耦遍历/着色、双瓣清漆分治与曲率速度虚像 (`R9`)**（位于 `I/M6` 之后）：
   - 将 `render/reflections/SssrRuntime.ts` 正名为 **`HybridReflectionsRuntime`**，拆解原 `109 VGPR` 单核为 **`Refl/ClassifyBinSort`（`256 B` LDS 单趟 `64-Bin` 方向-粗糙度-深度分桶与 $2\times 2$ 法线曲率 $\kappa$ 估计）→ `Refl/TraceGeometry`（`<= 40 VGPR` 纯几何遍历，`12/32` Warps 满驻留，未命中屏内前绝不白做 `octFiltered` 采样，废除 `:820` `75%` `want_hiz_glint` 重复入队）→ `Refl/ShadeHits`（复用 §4 `4C` 材质压实队列相干求值 `GiHitMaterial + 512² 天气场 + 16 m 云 BSM + H2 VSM 2.0 太阳阴影`）**。
   - 落地球冠无偏 VNDF、分层风险压实队列、**异法线双瓣清漆分治路由**（$r_b' \ge 0.22$ 清漆独占追踪射线 + 底瓣确定性读解耦 `octFiltered + Bitmask-GGX SO`；$r_c \lt 0.22 \land r_b' \lt 0.22$ 启用 $\le 5\\%$ 稀疏瓦片副追踪槽，消除 `:4674` `+780%` 高光盗用与单缓冲色度串扰）、足迹驱动历史窗口 $N_{\max}(\alpha, d_{\text{eff}}, v_{\text{virt}})$ 及 HPG 2026 兼容性引导邻居时空降噪。
   - 废除 `sssr_temporal.ts:441` `motion_px <= 0.15` 静相机旁路，按三维 Fermat 近轴曲率-横向速度放大率耦合雅可比 $M(\kappa) = d_{\text{eff}}(\kappa)/d_{\text{hit}}$ 导出**曲面与动体耦合虚像运动向量、反射主导度（闭合 `R9`）与方差反应度（闭合 `R4`）**，通过 `detectDualLobeClearcoatSeparation`、`evaluateCurvedVirtualMotion` 及 `dynamic-t1.mjs`（静镜动体 `mirrored-object-move` + 环绕凸铬球动体序列）验收后移交 `I / TSR-b`。

### H2 · `V2-H2-Ultra` 阴影终局（`VSM 2.0` 单池 + `25cm` 深度预步进/椭圆 `SIGMA` + Heitz `VNDF` 分瓣多光）

**单树单卡串行次序：紧接 `H/M5`（`Merged-CWBVH-8` 双模阴影入口）落成后、`I/M6`（`FogView` 与 `NativeTransparency` 消费 `VSM 2.0` 及 `64×36×32` 共享阴影体）开工前执行。** 完整七大源码缺口审计、离线原型证伪参考、物理方程、诚实 Turing Roofline 成本卡与精确显存立账见[架构 V2 §6.4](eengine-endgame-architecture-v2.md#64-vsm-20-底层光栅混合半影光追阴影与自适应-megalightsh2-阴影终局设计)。

| 施工子项 | 精确源码落点与可移植替换机制 | 单变量证伪与整卡退出硬指标 |
|---|---|---|
| **1 · `VSM 2.0` 无边距单池（默认 `4096²`）与 `DeferredInvalidationBudget`** | `gpu/GpuVsmProjectionAbi.ts:3-4`、`render/vsm/VsmCapabilities.ts:90`、`render/vsm/VsmResources.ts:300-324`、`render/vsm/VsmAtlasRasterPass.ts`、`shaders/vsm/vsm_allocate_pages.ts`：`VSM_BORDER: 4 → 0` 切换为 `64×64` 2 的幂无边距槽（`4096²` `3,136 → 4,096` 槽 `+30.6%`，修齐 Turing Z-Cull 瓦片）；废除 `ensureStaticAtlas()` 第二张整图集，默认采用正方形 `4096²` 单池（`64.0 MiB` 保足额 `1,024` Local VSM 槽防槽抖动，`GpuVramGovernor` `4 GiB` 高压应急档允许降为 `2048×4096 = 32 MiB`），仅对动静重叠风场页按需配对 `composite_slot`；新增单帧脏页重光栅软上限 `DeferredInvalidationBudget <= 48` 页/帧（近场优先，余页保活旧槽 1–2 帧） | 联动子项 4 退役 `32 B/px` ReSTIR 水库后，阴影与多光解调常驻总显存在 `4 GiB`（`0.67×`）压至 `<= 112 MiB`（纯建筑 `~100 MiB`，较现役 `179.12 MiB` 净省 `>= 67 MiB`）、`8 GiB`（`1.0×`）压至 `<= 150 MiB`（净省 `>= 460 MiB`）；突发脏页流送 `P99/P50 <= 1.85`；关闭态最后 fence 后 `0 Pass / 0 B` |
| **2 · `SMRT` 包络膨胀 `8×4 ReceiverMask` 与 `ShadowMeshletBounds` 三级前置剔除** | `render/ShadowMeshletBounds.ts:15-22`、`shaders/shadow_meshlet_bounds.ts:18-22, 54, 92`、`shaders/vsm/vsm_receiver_demand.ts:141, 200, 317`、`shaders/vsm/vsm_geometry.ts:239-255, 705-708`：拆分 `:200` `receiver_min_rz` 与 `:317` `pcss_blur` 槽冲突，补齐 `shadow_meshlet_bounds.ts:92` 第三维 `light_z` AABB；新增 `1`-WG 跨页位运算按 `SMRT` 逆光搜索包络膨胀 `8×4 ReceiverMask`；打包单一 `vsm_cull_aux` 在仅占 `4` storage 绑定的 `ShadowMeshletBounds`（总 `5 <= 15`）前置执行 `HPB + 膨胀掩码 + caster_max_rz >= page_receiver_min_rz + 静态槽 8×8 PageHZB` 剔除；联动 Card G 稀疏 `N=3 SW-OMM` 使纯实子块直通 `24.8` SW `atomicMax` 软光栅 | `SMRT` 斜射树冠切影漏光像素严格 `= 0 px`；动态风场簇前置剔除率 `>= 70%`；1650 Ti `polyhaven_pine_fir_forest` `needle-backlight` VSM 光栅由 `8.454 ms` 压至 `<= 1.8 ms`（`<= 36 VGPR`、`0 B` spill）；与无剔除参考逐像素深度零漏裁 |
| **3 · 太阳三段追踪（`25cm groundCoverDepth` + WPO `VSM` ∪ `CWBVH/SW-OMM`）与后验方差椭圆 `SIGMA-Pyramid`** | `render/vsm/VsmSettings.ts:66`、`shaders/vsm/vsm_sampling.ts:75, 498, 570`、`render/lighting/BendScreenSpaceShadowsPass.ts`、`render/program/FrameProgramLowering.ts:2033, 2056, 2366`、`render/foliage/GroundCoverPass.ts`、新增 `SunShadow` 管线（登记至 `docs/porting/README.md`，零闭源 NRD 代码）：① 前 `0–25 cm` 走全分 **`groundCoverDepth ?? result.frame.depth`** `6` 步线性预步进（原生覆盖 `21.5 万` 无实例草海并跨过 `GiSceneLease` 简化 BVH 凹槽，**同步让 `GroundCoverShade` 消费新阴影并彻底退役删除 `BendScreenSpaceShadowsPass` Scope `334`**）；② `0.25–45 m` 经 `8×4` 分类器向活跃半影投 `1-SPP` `STBN` `Merged-CWBVH-8`（含稀疏 `N=3 SW-OMM`、背向面 $-\mathbf{N}_g$ 偏置与通用玻璃双界面透射）∪ 动态 WPO `VSM 2.0 SMRT`，`[39,45 m]` 蓝噪混切至远场 `SMRT`；③ `9×9` 同平面 `min-hitDist` 膨胀 + `3` 级主面主导双边金字塔 + 后验伯努利方差门控椭圆解析 + $r_\parallel \le 1.35\text{ px}$ `1080p` `TSR v2` 接触直通 | `2 cm` 细杆/草海/WPO 风影零漏光零冻结零凹槽黑斑；`0.53° / 3° / 5°` 太阳稳态与 **`5° N=2` 切镜/强风瞬时窗** 对多子集成 Cycles `T1` 达 `FLIP Mean & Med <= 0.05`；`[39,45 m]` 巡航零接缝；1650 Ti `0.67×` 太阳追踪+降噪 `<= 0.65 ms`（目标 `~0.50 ms`，`<= 44 VGPR`、`0 B` spill），较现役 `PCSS + BendSSS` 四腿 ABBA 净胜 |
| **4 · Heitz `GGX VNDF` 分瓣多光管线（退役 `32 B/px` ReSTIR 水库与针孔假面光）** | `render/lighting/OpaqueDeferredLightingPass.ts:1262-1366, 2401-2411`、`render/vsm/LocalVsmDirector.ts:185, 209-217`、`shaders/restir_di.ts`、`shaders/gi/gi_surface_cache.ts`：① `castShadow == false` 光源剥离走分簇直算（`< 0.10 ms`）；② 静态配额内点/聚光保留 Selected-Light 缓存 Local VSM（稳态 `0.00 ms`）；③ 单/双面 `RectAreaLight`、高频动灯与 `>64` 溢出阴影灯切换至 `8×8` 瓦片加权 CDF + `4×1` 灯面子区可见掩码 + **Heitz `GGX VNDF` 反射（未命中灯面零废射线回退漫反射）与子掩码漫反射分瓣无偏比值估计器**（`<= 0.5 ray/px/frame`，强制 `ray_end_bias = 0.08 m` 避嵌顶灯壳），**彻底退役 `32 B/px` ReSTIR Mode B 全屏水库与 `LocalVsmDirector` 矩形光 `158°` 针孔分支，保留 `16 B/px` 解调漫/镜时空降噪支撑百灯缩放**；④ `SHaRC 2.0` 屏外补发 `CWBVH` 太阳短射线 | 单/双面嵌顶 `RectAreaLight` 在 `r = 0.085` 高光泽柱后遮挡下消除 UE 5.8 预积分高光穿透，对多子集成 Cycles `T1` 达 `FLIP Mean & Med <= 0.05`；`16 / 64 / 128` 混合静/动/面光在 1650 Ti `0.67×` 稳定 `<= 1.2 ms`（消除 `15–17 ms` 悬崖，`<= 46 VGPR`、`0 B` spill）；`alcoveLightOrbit` 动灯零掉页零跨面撕裂 |
| **5 · 通用透明网格有色透射阴影与 `64×36×32` 共享体素/透明阴影体** | `shaders/shadow_meshlet_bounds.ts:54`、`shaders/gi/gi_scene_query.ts`、`shaders/atmosphere/volumetric_fog.ts:167, 503`、`render/surface/NativeTransparency.ts`：解除透明投射体盲跳过，在 `CWBVH-8` 阴影射线内按真实命中法线与材质 `(ior, sigma_a)` 计算通用双界面菲涅尔+Beer-Lambert 有色透射 $\mathbf{T}_{\text{rgb}}$（严禁硬编码特定几何原语解析焦散，通用弯曲焦散由 `I/M6` 独立通道负责）；每帧以 `0.5 ray/froxel` 时域复用填充 `64×36×32 rgba16float`（双缓冲 `1.13 MiB`）共享有色阴影网格移交 `FogView` 与 `NativeTransparency` | `pg-lighting-parity` `glass` 平板玻璃有色衰减阴影闭合；共享阴影体 1650 Ti 耗时 `<= 0.08 ms`，`shafts` 与 `glass` 体积/前向玻璃阴影零断链；无体积雾与透明几何时共享阴影体严格 `0 Pass / 0 B` |

### I · Froxel `(LocalGI, V_sky, 64×36×32 ShadowGrid)` 体积介质耦合（退役 `LightShaftsPass`）、实体折射/通用焦散与 `TSR-b` 最终重建

1. **`I / M6` 体积介质分段闭合与实体玻璃折射/通用焦散（已闭合，RTX 2060 SUPER `1920–1935 MHz` 实卡收据见 `main-chain.md §6`）**：
   - **退役重复光束（`W2`）与根治室内雾漏光（`W3`）**：当 `FogView` 活跃时硬性裁剪并退役屏幕空间 `LightShaftsPass`（`0 Pass / 0 B`）；在 `shaders/atmosphere/volumetric_fog.ts` 注入 `SHaRC 2.0` 局部多跳辐照度 + `L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}(\mathbf{x})$ × `SkyCloudField SH-L2` + 3 级 `16 m` 云 BSM + **`H2` `V2-H2-Ultra`（`VSM 2.0` 单池 + Selected-Light Local VSM + `64×36×32` 共享有色阴影体）**，消除室内 `+28,560%..+47,177%` 晴空泛白雾并原生还原面光/动灯体积遮挡与有色玻璃光束；为反射与折射实现 `R → H` 离轴介质段 `(T_RH, S_RH)`。
   - **同密度场 OpenVDB Cycles 体积对标（`W-T1`）**：将引擎当帧三维云/雾密度网格无损导出为 OpenVDB 送入 Blender Cycles（HG+Draine 双散射 Mix Shader、断言 null scattering、`volume bounces = 64` 并以 `128` 检验零截断），验证体积透射与银边内散射物理一致性。
   - **实体玻璃折射、独立按需通用焦散与多域核账**：接通 `CanonicalMaterial.ts` 与 `NativeTransparency.ts` 的正反面 Snell 折射、TIR、Beer-Lambert 体积吸收、`Merged-CWBVH-8` 双面出射与 `64×36×32` 共享阴影采样，并在存在弯曲折射玻璃投射体时按需启用**面向任意三角网格的通用折射焦散通道**（无折射投射体时 `0 Pass / 0 B`，绝不以圆柱原语特判替代）；在雾前（`:2542`）、OIT（`:2649`）、环境后（`:2794`）、TSR 输出（`taa.output`）与独立透明后（`:2949`）逐域核账，透明关闭时专属资源 `0 Pass / 0 B`。
2. **`I / TSR-b` 终局时域重建与 60 FPS 物理视频放行**：
   - 在 `NativeTaaRuntime.ts` 接通 `H/M7` 的 `R9` 虚像运动/`R4` 方差反应度与 `I/M6` 的 `R5` `Separate Translucency` 时域稳定；解耦 `RendererConfig.ts:65-72` `"balanced"` 几何 LOD 与 `renderScale`。
   - 扩展 `dynamic-t1.mjs` 导出连续 60 FPS 样条相机轨迹（覆盖室内外穿梭、镜中动体、动态破云光柱与冬季降雪湿润场景）至 Blender Cycles（**强制瞬时快门 `use_motion_blur = False`** + 多子线性集成确保参考双跑自噪声 `videoJod >= 9.7`），联合 `video-parity.mjs` 输出 `live/T2`、`T2/Cycles`、`live/Cycles` 全套 `ColorVideoVDP` 与逐帧 FLIP 分布。
   - 在两档设备执行采用门 `G-SR1`（`E(0.67)−U` 相对 `E(1.0)−U` 单侧非劣效：`ΔvideoJod <= 0.15 JOD`、整帧 GPU 时间净省 `>= 30%`），锁定默认 `0.67× → 1.0×` 生产超分档。

## 6. 半年资源安排与取舍

| 参考窗口 | 单树单卡串行关键路径 | 不占 GPU 时可提前准备的 CPU/静态工作 | 延误时优先保留 |
|---|---|---|---|
| 第 1–4 周 | `A1 → A2 → A3 → R0a → R0b → B` + `TSR-a0/a1` + `Ruler-v2`（**均已闭合/就绪**） | C 的墓碑哈希、空间脏位图与 17 层栈纯 CPU 反例 | 可信完备标尺与无偏光源集合优先，不预设固定帧率上限 |
| 第 4–8 周 | **C**（`SHaRC 2.0` 压实底座、`L2 ±161 m` SDF、4C 材质与 `T2` 复位）→ **D**（物理资源账、关闭态 0 B 与双卡 ABBA）→ **TSR-a**（`a2–a4` 3-Pass 移植与 `Q12/R12` 消暗，**均已闭合**） | `Merged-CWBVH-8` 离线/CPU 量化节点构建器与 watertight T0 自检 | 优先保住 `T2` 可复现性、活跃压实去全表扫、关闭态 0 B 与 3-Pass 零溢出能量无偏 |
| 第 8–13 周 | **E**（`USGRF` 零帧天空云闪电、`octFiltered` 解耦、`512²` 天气场、`H31`）→ **F**（`SHaRC 2.0` 双窗 1 帧重置 + M3b 六类动态）→ **V3** 中期集成 | OpenVDB 密度导出脚本、主可见性切片扫描与植被覆盖反例 | 优先完成 `0` 帧天空云闪电共源、`EnvDirect/MultiBounce` 闭合与 M3b 六类动态判例 |
| 第 13–21 周 | **G**（主可见性与植被）→ **H/M5**（`Merged-CWBVH-8` + 微缝 `AO_mb` 退役 `ContactAO/XeGtao`）→ **H2**（`VSM 2.0` 单池光栅 + 太阳 `CWBVH/SMRT + FFX_DNSR` + 自适应 MegaLights）→ **I/M6**（Froxel 耦合退役 `LightShafts` + 实体玻璃）→ **H/M7**（`HybridReflections` + `R9`） | 60 FPS 连续样条轨迹导出、MIT `FFX_DNSR` 核移植反例、`2 cm` 细杆/面光 `T0/T1` 对照与 Cycles 瞬时快门多子序列缓存身份校验 | 生产一次切换并彻底清理被退役 Pass、双倍静态 Atlas 与死代码；未净胜表面候选保留修正后 2B++ |
| 第 21–27 周 | **I/TSR-b**（`R5` 透明、Cycles 60 FPS 视频与 `G-SR1`）→ **J**（1650 Ti / 2060S 双设备总验收与目视签认） | 复用同身份多子 T1 参考与已通过收据 | 优先消除可见时域/阴影/光路/天气失效；缺第二设备实机时如实标待验证，绝不降门槛 |

日历只表达投入顺序。高投入非主线候选（无 Tensor Core 神经重建、纯 3D Split-RC、逐像素软件 ReSTIR GI、全 Compute 直出）已按定量推算排除或降为受限实验，任何正式验收参数变化按根规则由用户确认。

## 7. 证据、退出与回退

### 7.1 每个模块如何运行

1. **L0 先判确定性错误（`< 1 min`，纯 CPU）**：运行点名单测（`node tools/test-node.mjs --strict <named-files>`，严禁跑全库测试套件）、`node tools/check-docs.mjs`、`node tools/style-guard.mjs <modified-files>` 与 `npm --prefix engine run typecheck`。
2. **L1 单变量快速证伪（`<= 120 s`，独占 GPU 锁）**：单机位或单事件（如 `wgsl-identity`、`terms-check`、`velocity-check`、`final-pixel-tsr-v2-parity-matrix`、`W6` 3 帧闪电负控），连续两个假设被推翻立即回退查源码。
3. **L2 整卡闭合集中取证**：静态对标统一走 `parity.mjs --require-judge --seed-count 8`（先验 `t1-judge-floor.py` `gateResolvable: true`）；多跳守恒走 `detectClosedCavityFurnace`；性能走 `roofline-ledger.mjs audit`（`minModeledTimeCoverage: 0.85`）、`zero-tax` 与四腿串行 `abba`（`nullResidualMs` 已标定，`aDrift/bDrift <= 5%`，逐段时钟 `<= 2%`，`gcdNs < 1000 ns`）加 `shader-isa-audit.mjs` 零溢出验证。

### 7.2 J 的正式验收矩阵

| 维度 | 输入与必须交付的证据 | 无法判定时 |
|---|---|---|
| 物理与画质 | `T0`（含 `2 cm` 细杆薄件与草海接触影）、`T1`（`--require-judge --seed-count 8..16` 多子线性集成，含 `0.53°..5°` 太阳宽半影、单/双面 `RectAreaLight` 柱后高光遮挡分瓣软影与任意网格透明有色/焦散影）、`T2`（仅限 `E − U`）、`T3`（单跳 + `detectClosedCavityFurnace` 封闭腔体多跳白炉），11+ 子项（含 `EnvDirect / MultiBounce` 独立闭合）`<= 0.1%`、五类 BSDF、实体玻璃与同密度 OpenVDB 云雾、`JOD >= 9.5`、`FLIP 均值与中位数 <= 0.05`、`< 0.1 >= 90%`、14 项现象卡全 `"到位"` | 任一光路缺失、参考对 `gateResolvable: false` 或误差分母未冻结，保留待验证 |
| 动态与天气 | 60 FPS 同世界逐帧 Cycles 瞬时快门（`use_motion_blur = False`）对照：镜像物移动、运动灯（含 `16–128` 混合动/面光分瓣比值估计）、`5°` 太阳切镜/强风失遮挡瞬时窗与 `[39,45 m]` 太阳近远场交接巡航、动态破云光柱、云内闪电 3 帧脉冲（`0` 帧响应、`0` 迟到鬼影）、冬季积雪/降雨湿润空间场、急甩、风场 WPO、去遮挡、分辨率切换 | 只有 `T2` 或 Cycles 关键帧插值时，完整物理视频仍待验证 |
| P1 硬件屋顶 | GTX 1650 Ti 与 RTX 2060 SUPER 同域 P50/P95、真实唯一 Scope、`modeledTimeCoverage >= 0.85`、冷/热字节、ALU/TEX、`shader-isa-audit` / Nsight Turing `0 B` spill、整帧与增量四腿 ABBA `netWin`（`0.67×` 生产档参考目标：1650 Ti `~7.72 ms`、2060S `~3.15 ms`；含校准版 `V2-H2-Ultra` 太阳 `<= 0.65 ms`、`16–128` 混合灯 `<= 1.2 ms`、风动密林 VSM `<= 1.8 ms`、阴影+多光总显存 `4 GiB <= 112 MiB` / `8 GiB <= 150 MiB`） | 仅有理论推算或未锁住 `<= 2%` 时钟漂移时保留缺证，不给实测效率结论 |
| P2 动态长尾 | 运动、VG 批量发布、VSM 失效、VT 缺页、PSO 首次使用、雷暴天气阶跃复合窗口：`P99/P50 <= 1.85`、`Max/P50 <= 2.50`、`Max − P50 <= 25 ms`（无固定 `16.67 ms` 上限） | 样本不足、单次截断在 45 帧内或过滤掉尖刺帧时补测 |
| P3 冷启动 | 首帧 GPU 完成、完整着色、请求/有效字节（含 VT `ntc-guided-bc / bc-page` RDO 择优占比与压缩比）、Worker Zstd 解压、单核 GPU 转码耗时、PSO 编译窗口、资产与 `SHaRC 2.0` 光照分别收敛 | 缓存条件不明或仅有页面 ready 时间时不能证明冷启动改善 |
| P4 零驻留税 | 关闭 AO、反射、GI、Bloom、体积云、降水闪电、天气场、TSR（`bypass`）及退役 `ContactAoPass / XeGtao* / LightShaftsPass`：关闭当帧无专属新工作，最后 fence 后严格 `0 Pass / 0 B` | owner 截断或物理分配未去重时保留关闭态缺证 |
| 最终目视 | `1.0×` 原生与 `0.67×` `TSR v2` 超分、室内/室外、金属/清漆/实体玻璃、密林与冬季动态云雪天气，在两档准入工作集内复看 | 用户实机确认单列，自动打分无法替代 |

### 7.3 如何防止完成计划却没有达到画质或性能目标

**从 A 与 `Ruler-v2` 开始维护同一份硬差距表。** 每张生产卡退出时必须同时交代四件事：① 移动了哪一项物理真值（`U − C` 或 `E − U`），且没有靠 `EnvDirect` 过亮冲抵 `MultiBounce/AO` 过暗；② 封闭腔体多跳白炉三档粗糙度是否仍守恒；③ 四腿 ABBA 实测耗时与 `T_floor / η` 距硬件物理极限还有多少可回收余量（`wasteMs`）；④ 特性关闭后是否保持 `0 Pass / 0 B`。

| 对照范围 | 必测内容与起点 | 产品决策 |
|---|---|---|
| 已知静态 | `pg-lighting-parity` 的 `hall`、`floor`、`shafts`、`corridor`、`atrium`、`glass` 各自对多子集成 Cycles（`glass` 含 alpha 与实体折射双参考） | 每个机位逐项满足 `JOD >= 9.5`、`FLIP 均值与中位数 <= 0.05`、`< 0.1 >= 90%`，不跨机位平均 |
| 动态天空与冬季天气 | 室外厚阴云遮日、破云光柱扫过天井、3 帧云内闪电脉冲、屋檐内外积雪/降雨湿润切换、室内暗房与室外浓雾交界 | 固定三维密度场对 OpenVDB Cycles；闪电熄灭后 `0` 鬼影，室内雾 `0` 晴空泛白，主次命中 `0%` 本征 albedo 视角漂移 |
| 动态连续视频 | `1.0×` 与 `0.67×` 各跑相机运动、静镜移动物、动态灯、遮挡切换、WPO、动态天气、流送及组合事件 | `live/Cycles` 瞬时快门完整序列给 `ColorVideoVDP videoJod >= 9.5`，`live/T2` 与 `T2/Cycles` 严格分层归因 |
| 14 项现象覆盖 | `compare-metrics.py` `PHENOMENA` 14 键逐位姿完整填写 | 不适用只接受预先说明的物理原因，整组覆盖全部 14 键且达 `"到位"` |

### 7.4 结果与迁移规则

每项结论记录 `假设 → 版本与输入 → 同域参考 → 正负控制 → 实际结果 → 未覆盖边界 → 下一决策`。生产切换时在一个模块内同步变更 producer、产品、全部直接消费者、编译与资源键、失效、关闭、退休和诊断，并**立即删除原路径的退役 Pass 与死代码文件**。交接时更新本文 §1 当前状态，性能与画质实测收据归[统一账本](../performance/README.md)。
