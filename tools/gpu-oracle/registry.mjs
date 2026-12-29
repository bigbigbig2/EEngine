// Registry of real-GPU oracles.
//
// Adding oracle #4 is one entry here plus its module; the CLI, the host page and
// the static server need no new code. Fields:
//   name         CLI selector
//   file         repository-relative path on disk (existence preflight + reports)
//   url          origin-relative URL the browser imports; defaults to "/" + file
//   entry        exported function called as entry(device)
//   allowPrefixes extra static-server prefixes this oracle additionally needs
//   note         provenance, or the exact observed blocker, shown in reports

const entries = [
  Object.freeze({name:"breakthrough-sah",file:"engine/tests/oracle/breakthrough-sah-gpu.mjs",entry:"runBreakthroughSahGpu",requiredFeatures:["timestamp-query"],requiredLimits:{maxStorageBuffersPerShaderStage:16},allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","examples/shared/breakthrough-sah-kernel.mjs","engine/tests/oracle/reference/gi-micro-build-fixed-1b.wgsl"],timeoutMs:180000,description:"Actual current VG old/new same-capacity micro hierarchy builder, source remap and quantized bounds, exact unchanged compact selected trace and true work/quality/timing."}),
  Object.freeze({name:"gi-light-support-proposal",file:"engine/tests/oracle/gi-light-support-proposal-gpu.mjs",entry:"runGiLightSupportProposalGpu",requiredLimits:{maxStorageBuffersPerShaderStage:16},timeoutMs:65000,description:"Current physical GiLightGrid candidate domain, exact rank/tail enumeration and actual finite-source samples, plus real secondary shader compilation."}),
  Object.freeze({
    name:"core-gv-native-current",
    file:"engine/tests/oracle/native-surface-production-gpu.mjs",
    entry:"runCoreGvNativeCurrentGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/","validation/tools/dungeon-gpu-audit.mjs",".local/extreme-web-asset/",".local/surface-p0102-2026-11-14/"],
    timeoutMs:120000,
    description:"Actual current Native geometric identities and covered radiance, exact current VSM, motion/near clip, abort retry and NPOT resize; retired optical counterfactual not re-signed."
  }),
  Object.freeze({
    name: "core-gv-native-far-wpo",
    file: "engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs",
    entry: "runGv002NativeFarWpoGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1","timestamp-query"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual Native view and directional shadow near/far source WPO including positive/reverse/stop, no historical distance culling or timing."
  }),
  Object.freeze({
    name: "core-gv-local-pending-probe",
    file: "engine/tests/oracle/local-vsm-gpu.mjs",
    entry: "runCoreGvLocalPendingProbeGpuOracle",
    requiredFeatures:["texture-formats-tier1","texture-compression-bc"],
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:[".local/extreme-web-asset/","engine/src/render/assets/","engine/.test-dist/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual local per-source receiver classification unresolved identities and tap branches; diagnostic only."
  }),
  Object.freeze({
    name: "core-gv-local-demand",
    file: "engine/tests/oracle/local-vsm-gpu.mjs",
    entry: "runCoreGvLocalDemandGpuOracle",
    requiredFeatures:["texture-formats-tier1","texture-compression-bc"],
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:[".local/extreme-web-asset/","engine/src/render/assets/","engine/.test-dist/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:240000,
    description:"Actual LocalVSM current receiver demand, capacity, exact or pending source visibility, movement and 0B idle; correctness only."
  }),
  Object.freeze({
    name: "core-gv-local-subgroup",
    file: "engine/tests/oracle/local-vsm-gpu.mjs",
    entry: "runCoreGvLocalSubgroupGpuOracle",
    requiredFeatures:["texture-formats-tier1","texture-compression-bc","subgroups"],
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:[".local/extreme-web-asset/","engine/src/render/assets/","engine/.test-dist/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:240000,
    description:"Actual subgroup LocalVSM demand vs same-command scalar scratch bits, receiver/seam/motion/cap+1; C-only."
  }),
  Object.freeze({
    name: "core-gv-solar-tile",
    file: "engine/tests/oracle/r216-solar-pixel-certificate-gpu.mjs",
    entry: "runCoreGvSolarTileGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Real fixed-phase current ray-domain candidate traversal vs exact current control and independent geometry; diagnostics only."
  }),
  Object.freeze({
    name: "core-gv-world-wpo",
    file: "engine/tests/oracle/gv002-world-wpo-gpu.mjs",
    entry: "runGv002WorldWpoGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Actual cooked authored WPO geometry through real standalone and inline world query with same-command wind and independent source reference."
  }),
  Object.freeze({
    name:"card-endpoint-current",
    file:"engine/tests/oracle/card-endpoint-current-gpu.mjs",
    entry:"runCardEndpointCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual Native texture capture and current card source endpoint; exact primitive, real angular footprint and retained unknown/unsupported controls.",
    timeoutMs:90000
  }),
  Object.freeze({
    name:"optical-card-renderer-narrow-smoke",
    file:"engine/tests/oracle/optical-card-renderer-smoke-gpu.mjs",
    entry:"runOpticalCardRendererNarrowSmokeGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/sssr/"],
    timeoutMs:180000,
    description:"Tiny real default narrow reflection activation, original exact geometry/material facts and current addressed source; correctness smoke only."
  }),
  Object.freeze({
    name:"optical-card-renderer-narrow-medium",
    file:"engine/tests/oracle/optical-card-renderer-smoke-gpu.mjs",
    entry:"runOpticalCardRendererNarrowMediumGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/sssr/"],
    timeoutMs:180000,
    description:"Real default narrow reflection with nonzero authored analytic gas; original raw exact geometry, old gas segment retained."
  }),
  Object.freeze({
    name:"optical-card-renderer-smoke",
    file:"engine/tests/oracle/optical-card-renderer-smoke-gpu.mjs",
    entry:"runOpticalCardRendererSmokeGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/sssr/"],
    timeoutMs:180000,
    description:"Tiny real Renderer activation of current optical card host scheduling; explicit wide reflection domain; correctness smoke only."
  }),
  Object.freeze({
    name:"optical-card-renderer-wide-rejection",
    file:"engine/tests/oracle/optical-card-renderer-smoke-gpu.mjs",
    entry:"runOpticalCardRendererWideRejectionGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/sssr/"],
    timeoutMs:180000,
    description:"One actual current wide optical input frame, read-only diagnostic of physical field rejection reasons; no quality or performance acceptance."
  }),
  Object.freeze({
    name:"optical-card-current",
    file:"engine/tests/oracle/optical-card-current-gpu.mjs",
    entry:"runOpticalCardCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:120000,
    description:"Real shared current geometry and radiance, physical wide optical primary and continuation, exact-only sharp/medium/source competition, direct world visibility."
  }),
  Object.freeze({
    name:"world-card-grid-current",
    file:"engine/tests/oracle/world-card-grid-current-gpu.mjs",
    entry:"runWorldCardGridCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual V5 geometry raster, addressed source birth, current Native material, direct radiance and original bounded/exact remainder, thin layers and unrepresented source isolation; independent mechanism only.",
    timeoutMs:120000
  }),
  Object.freeze({
    name:"precision-frontier-current",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runPrecisionFrontierGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:65000,
    description:"Actual compact precision frontier and original source fact prefill; untouched omitted original lane and bounded current range."
  }),
  Object.freeze({
    name:"current-field-front-end",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runCurrentPlaneOwner",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual ordinary source field terminal owner and exact residual frontier against the original physical shader.",
    timeoutMs:90000
  }),
  Object.freeze({
    name:"solid-interface-current",
    file:"engine/tests/oracle/solid-interface-current-gpu.mjs",
    entry:"runSolidInterfaceCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:90000,
    description:"Actual dedicated solid physical seed and same Native packed closure versus complete reference; certified straight exterior source exclusion."
  }),
  Object.freeze({
    name:"local-solid-full-chain-current",
    file:"engine/tests/oracle/local-solid-full-chain-current-gpu.mjs",
    entry:"runLocalSolidFullChainCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:280000,
    description:"Same-command real closed source: original exact Native versus bounded multi-interface prefix; actual per-path final depth/seed/medium/outgoing, real local source debt."
  }),
  Object.freeze({
    name:"current-screen-selection",
    file:"engine/tests/oracle/current-screen-selection-gpu.mjs",
    entry:"runCurrentScreenSelectionGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["subgroups"],
    timeoutMs:45000,
    description:"Actual production screen probe selection switches coherent groups while preserving every world ray and physical sample."
  }),
  Object.freeze({
    name:"product-zero-source-admission",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runProductZeroSourceAdmissionGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:90000,
    description:"Actual static surface and retained raw ray source admissions accept real zero-based ProductTableSlot, nonzero generation; stale transform rejected."
  }),
  Object.freeze({
    name:"current-source-pending-census",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runCurrentSourcePendingCensus",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:15000,
    description:"Actual current source apply and proof shader distinguishes physical pending causes, with ordinary field still enabled."
  }),
  Object.freeze({
    name:"coarse-atlas-current",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runCoarseAtlasCurrentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:120000,
    description:"Current actual canonical raw source PSOs, independent current D/I, internal dirty predictor, ordinary recurrence and singular support."
  }),
  Object.freeze({
    name:"joint-secondary-event",
    file:"engine/tests/oracle/joint-secondary-event-gpu.mjs",
    entry:"runJointSecondaryEventGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:45000,
    description:"Tiny actual physical seed equivalence: typed event partition, ordinary and solid path state, independent exact route, fused frontier reset; no scene/performance."
  }),
  Object.freeze({
    name:"joint-corrected-shaders",
    file:"engine/tests/oracle/joint-corrected-shaders-gpu.mjs",
    entry:"runJointCorrectedShadersGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["subgroups","float32-blendable","texture-formats-tier1"],
    timeoutMs:45000,
    description:"Actual Dawn corrected production shader grammar, compile-only; no scene or performance."
  }),
  Object.freeze({
    name:"core-transport-shaders",
    file:"engine/tests/oracle/core-transport-shaders-gpu.mjs",
    entry:"runCoreTransportShadersGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["subgroups","float32-blendable","texture-formats-tier1"],
    timeoutMs:180000,
    description:"Changed actual Transport shader factories and conditional source/RGB profiles, compilation only."
  }),
  Object.freeze({
    name:"core-transport-product-proof",
    file:"engine/tests/oracle/transport-product-proof-gpu.mjs",
    entry:"runCoreTransportProductProofGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/","tools/diagnostics/lib/"],
    timeoutMs:180000,
    description:"Complete multi-lobe producer->consumer Transport product proof, GPU-verified task/sample closure, caustics/GI provisional separation, 20um nested occupancy, memory-pressure preflight reclamation, and stochastic equivalence."
  }),
  Object.freeze({
    name:"transport-source-height-world",
    file:"engine/tests/oracle/transport-source-height-world-gpu.mjs",
    entry:"runTransportSourceHeightWorldGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual source geometry CXY height and independent physical lobe consumer, two true footprints."
  }),
  Object.freeze({
    name:"transport-source-height-point-texture",
    file:"engine/tests/oracle/transport-source-height-world-gpu.mjs",
    entry:"runTransportSourceHeightPointTextureGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual intrinsic point-height derivative of nonlinear texture through exact world source geometry."
  }),
  Object.freeze({
    name:"authored-noise-gradient",
    file:"engine/tests/oracle/authored-noise-gradient-gpu.mjs",
    entry:"runAuthoredNoiseGradientGpu",
    description:"Analytic current authored Noise FBM gradient versus independent CPU source."
  }),
  Object.freeze({
    name:"native-point-derivative",
    file:"engine/tests/oracle/native-point-derivative-gpu.mjs",
    entry:"runNativePointDerivativeGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    description:"Exact native point-sample value and derivative, actual decoded nonlinear source texels."
  }),
  Object.freeze({
    name:"transport-secondary-source",
    file:"engine/tests/oracle/transport-source-height-world-gpu.mjs",
    entry:"runTransportSecondarySourceGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual closed dielectric geometry/source profile, current rough/delta/unsupported dispersion plus real coat/aniso/F82 and no-extension control."
  }),
  Object.freeze({
    name:"transport-reflection-alpha",
    file:"engine/tests/oracle/transport-reflection-gpu.mjs",
    entry:"runSharedReflectionAlphaGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:150000,
    description:"Actual shared reflection Native alpha source and original red/green controls, same actual count clear old/full A/A/B."
  }),
  Object.freeze({
    name:"transport-reflection-directional",
    file:"engine/tests/oracle/transport-reflection-gpu.mjs",
    entry:"runSharedDirectionalReflectionGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:150000,
    description:"Actual original directional reflection source and same true shared outgoing, not legacy HitLight."
  }),
  Object.freeze({
    name:"transport-reflection-authored-environment",
    file:"engine/tests/oracle/transport-reflection-gpu.mjs",
    entry:"runSharedAuthoredEnvironmentReflectionGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:150000,
    description:"Actual shared authored environment escape and authored directional Sun independent physical oracle."
  }),
  Object.freeze({
    name:"transport-glass-authored-source",
    file:"engine/tests/oracle/transport-glass-shared-authored-source-gpu.mjs",
    entry:"runTransportGlassSharedAuthoredSourceGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:150000,
    description:"Actual shared Glass world-ray authored Le, full native identity/pre-post HDR, actual pending."
  }),
  Object.freeze({
    name:"transport-glass-ordered-solid",
    file:"engine/tests/oracle/transport-glass-ordered-solid-gpu.mjs",
    entry:"runTransportGlassOrderedSolidGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:150000,
    description:"Actual shared ordered closed solid dielectric, real boundary identity and Beer interval, independent Fresnel series."
  }),
  Object.freeze({
    name:"transport-gi-glass-source",
    file:"engine/tests/oracle/transport-gi-fractional-source-gpu.mjs",
    entry:"runTransportGiGlassSourceGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual closed dielectric first transparent boundary, same source in true world and screen GI outgoing."
  }),
  Object.freeze({
    name:"transport-gi-independent-source",
    file:"engine/tests/oracle/transport-gi-fractional-source-gpu.mjs",
    entry:"runTransportGiIndependentSourceGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual independent authored glossy/diffuse point closure through current world/cache and screen source solver with linked texture."
  }),
  Object.freeze({
    name:"transport-gi-fractional-source",
    file:"engine/tests/oracle/transport-gi-fractional-source-gpu.mjs",
    entry:"runTransportGiFractionalSourceGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual world and screen fractional Native exact outgoing, textured footprint Unknown and ordinary no allocation."
  }),
  Object.freeze({
    name:"transport-specular-fractional",
    file:"engine/tests/oracle/transport-specular-endpoint-gpu.mjs",
    entry:"runTransportSpecularFractionalGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual mixed fractional F90 source/closure and temporal publication, true spill."
  }),
  Object.freeze({
    name:"transport-specular-endpoint",
    file:"engine/tests/oracle/transport-specular-endpoint-gpu.mjs",
    entry:"runTransportSpecularEndpointGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual Native zero/positive grazing base lobe, ordinary and independent coat direct/IBL, current RT1 source marker."
  }),
  Object.freeze({
    name:"transport-exact-zero-alpha",
    file:"engine/tests/oracle/transport-exact-zero-alpha-gpu.mjs",
    entry:"runTransportExactZeroAlphaGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual current zero-alpha exact source and old/new MASK path, real positive/unknown controls."
  }),
  Object.freeze({
    name:"transport-cache-priority",
    file:"engine/tests/oracle/transport-cache-priority-gpu.mjs",
    entry:"runQueuePriorityControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:120000,
    description:"Actual dependency-first GI cache compaction, same total budget, full/overflow/underfill/cap+1."
  }),
  Object.freeze({
    name:"core-t-receiver-capacity",
    file:"engine/tests/oracle/gi-receiver-capacity-gpu.mjs",
    entry:"runGiReceiverCapacityGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual 241 selected receiver dense/sparse and exact 372 current-only spill, same immutable positive/black/unknown field."
  }),
  Object.freeze({
    name:"core-tc3-dynamic-local-shadow",
    file:"engine/tests/oracle/gi-dynamic-local-shadow-gpu.mjs",
    entry:"runGiDynamicLocalShadowGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/"],
    timeoutMs:120000,
    description:"Actual dynamic-primary receiver, full sampled local source and exact blocked/clear RGB visibility."
  }),
  Object.freeze({
    name:"transport-forward-incident",
    file:"engine/tests/oracle/transport-forward-incident-gpu.mjs",
    entry:"runTransportForwardIncidentGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/"],
    timeoutMs:120000,
    description:"Actual sampled forward receiver indirect, cooked source query, multiple material waves, real unresolved negative."
  }),
  Object.freeze({
    name:"transport-ao-ownership",
    file:"engine/tests/oracle/transport-ao-ownership-gpu.mjs",
    entry:"runTransportAoOwnershipGpuOracle",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/"],
    timeoutMs:120000,
    description:"Actual same-receiver sampled GI ownership and independent analytic contact AO control."
  }),
  Object.freeze({
    name: "transport-direct-demand",
    file: "engine/tests/oracle/transport-direct-demand-gpu.mjs",
    entry: "runTransportDirectDemandGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/"],
    timeoutMs: 120000,
    description:"Actual hybrid direct demand bitset, independent fixed-phase histories and bitwise old/full versus skip local product."
  }),
  Object.freeze({
    name: "transport-direct-partition",
    file: "engine/tests/oracle/transport-direct-partition-gpu.mjs",
    entry: "runTransportDirectPartitionGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:"Actual ordinary, VSM-mapped and exact-shadow source partition without duplicate energy or lost modes."
  }),
  Object.freeze({
    name: "transport-direct-estimator",
    file: "engine/tests/oracle/transport-direct-estimator-gpu.mjs",
    entry: "runTransportDirectEstimatorGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:"True positive-source estimator probability and extended dynamic range through actual direct GPU consumers."
  }),
  Object.freeze({
    name: "core-gv-shader-variants",
    file: "engine/tests/oracle/core-gv-shader-variants-gpu.mjs",
    entry: "runCoreGvShaderVariantsGpu",
    timeoutMs: 180000,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["subgroups"],
    description: "Geometry/visibility actual factory WGSL compilation across full/partial and WPO profiles, not physical or performance acceptance."
  }),
  Object.freeze({
    name: "gi-sdf-trace",
    file: "engine/tests/oracle/gi-sdf-trace-gpu.mjs",
    entry: "runGiSdfTraceGpu",
    timeoutMs: 60000,
    description: "G1 step 3: gi_world_trace (shared World SDF tracer) vs. exact analytic ray/box intersection on a synthetic field."
  }),
  Object.freeze({
    name: "gi-sdf-trace-sponza",
    file: "engine/tests/oracle/gi-sdf-trace-sponza-gpu.mjs",
    entry: "runGiSdfTraceSponzaGpu",
    timeoutMs: 180000,
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    description: "G1 step 5 hard gate 2 (Sponza half): gi_world_trace on real cooked-asset instances (incl. non-uniform scale and a mirrored transform) vs. the production exact-tier GiSceneQuery."
  }),
  Object.freeze({
    name: "gi-surface-cache",
    file: "engine/tests/oracle/gi-surface-cache-gpu.mjs",
    entry: "runGiSurfaceCacheGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 300000,
    description: "G1 step 5 hard gate 3: World surface radiance cache vs. CPU 1-bounce/multi-bounce reference, sealed-room leakage, unready exclusion, sun resampling, and material clear."
  }),
  Object.freeze({
    name: "gi-world-stats",
    file: "engine/tests/oracle/gi-world-stats-gpu.mjs",
    entry: "runGiWorldStatsGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 300000,
    description: "G1 step 5 item 5: Sponza World statistics lab (record-only, non-gating)."
  }),
  Object.freeze({
    name: "gi-g2-prep-bench",
    file: "engine/tests/oracle/gi-g2-prep-bench-gpu.mjs",
    entry: "runGiG2PrepBenchGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 360000,
    description: "G2 pre-work experiment A: Inline vs Compact screen->SDF trace & 1080p NativeSurface GI delta on Sponza."
  }),
  Object.freeze({
    name: "r501-grazing-control",
    file: "engine/tests/oracle/r501-grazing-control-gpu.mjs",
    entry: "runR501GrazingControlGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 180000,
    description: "R5.01 actual independent static grazing raw-hit rejection control."
  }),
  Object.freeze({
    name: "gi-screen-probe",
    file: "engine/tests/oracle/gi-screen-probe-gpu.mjs",
    entry: "runGiScreenProbeGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 300000,
    description: "G2 hard gate #3: full-renderer screen probe pipeline (placement, 3-stage Compact Indirect screen->SDF trace, SH-L1 temporal/spatial) vs GI-off & single/multi-bounce energy bounds.",
  }),
  Object.freeze({
    name: "gi-g2-sponza",
    file: "engine/tests/oracle/gi-g2-sponza-gpu.mjs",
    entry: "runGiG2SponzaGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 600000,
    description: "G2 hard gates #4-#7 & G3/G4 observations: 1080p Sponza single-load spatial coverage, temporal CV/flicker, light-change recovery, and off/on/on/off full-frame timestamp pairing.",
  }),
  Object.freeze({
    name: "gi-g3a-local-invalidation",
    file: "engine/tests/oracle/gi-g3a-local-invalidation-gpu.mjs",
    entry: "runGiG3aLocalInvalidationGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description: "G3a hard gate #2: rigid move local invalidation (zero full clears, in-place lease refresh), continuous motion dynamic promotion/demotion, and material patch local invalidation.",
  }),
  Object.freeze({
    name: "gi-g3b-local-lights",
    file: "engine/tests/oracle/gi-g3b-local-lights-gpu.mjs",
    entry: "runGiG3bLocalLightsGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description: "G3b hard gate #3: World local light grid (23^3 coarse pages, RIS shadow ray, 8B/cell local channel) and light-move local invalidation with zero full clears.",
  }),
  Object.freeze({
    name: "gi-g3c-instance-scale",
    file: "engine/tests/oracle/gi-g3c-instance-scale-gpu.mjs",
    entry: "runGiG3cInstanceScaleGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 300000,
    description: "G3c hard gate #4: >512 instance multi-dispatch LBVH (30-bit Morton + 4-pass 8-bit Radix Sort + bottom-up refit) and SDF composition at 600 & 2,048 instances.",
  }),
  Object.freeze({
    name: "gi-card-c-cache-recovery",
    file: "engine/tests/oracle/gi-card-c-cache-recovery-gpu.mjs",
    entry: "runGiCardCCacheRecoveryGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 180000,
    description: "Card C counterexample GPU oracle: C1 tombstone/claiming/128-bit identity across 4 lookup families, C4 65,536-overlap 17-deep stack + domain zero-dir + 6-layer MASK continuation, C5 MASK SDF + 257th occluder streaming + partial/empty/proxy flags, and C6 127/128/129 routes O(C) scatter + negative unresolved reason codes.",
  }),
  Object.freeze({
    name: "core8-alpha-trace",
    file: "engine/tests/oracle/gi-card-c-cache-recovery-gpu.mjs",
    entry: "runCore8AlphaTraceGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 40000,
    description: "Core8 masked-hit continuation through retained geometry and the Native coverage material routes.",
  }),
  Object.freeze({
    name: "secondary-exterior-vacuum",
    file: "engine/tests/oracle/gi-card-c-cache-recovery-gpu.mjs",
    entry: "runSecondaryExteriorVacuumGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 40000,
    description: "Actual transparent closed shell, exterior and open-boundary qualification with incomplete-source negative.",
  }),
  Object.freeze({
    name: "glass-alpha-wave-cost",
    file: "engine/tests/oracle/gi-card-c-cache-recovery-gpu.mjs",
    entry: "runGlassAlphaWaveCostGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 40000,
    description: "ABBA timing of padded glass alpha waves on the same resolved native coverage path.",
  }),
  Object.freeze({
    name: "glass-main-frame-alpha",
    file: "engine/tests/oracle/glass-main-frame-alpha-gpu.mjs",
    entry: "runGlassMainFrameAlphaGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 180000,
    description: "R0.18 production Glass main frame: GI on/off coverage ownership, capacity+1 deferred spill, budget exhaustion, closed state, publication switch, and ABBA multi-slice timing.",
  }),
  Object.freeze({
    name: "caustics-fog-alpha",
    file: "engine/tests/oracle/caustics-fog-alpha-gpu.mjs",
    entry: "runCausticsFogAlphaGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 180000,
    description: "R0.18 production Refractive Caustics & Volumetric Fog explicit alpha continuation: upstream/post-glass caustics Jacobian & energy parity, GI-off fog local-light & sky visibility alpha pairs, and 0 B closed-state retirement.",
  }),
  Object.freeze({
    name: "card-f-dynamic-m3b",
    file: "engine/tests/oracle/card-f-dynamic-m3b-gpu.mjs",
    entry: "runCardFDynamicM3bGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 360000,
    description: "Card F real-GPU T0/A-B oracle: F1 SHaRC 2.0 dual-window light-toggle & orbit, F2-F4 moving PointLight Local VSM pages/seams/low-poly terminator, F5 dynamic shutter & <10cm thin OBB/mip0 0-frame trace, and F6 dark-pillar 1-2px silhouette upsample.",
  }),
  Object.freeze({
    name: "card-g-surface-closure-vt",
    file: "engine/tests/oracle/card-g-surface-closure-vt-gpu.mjs",
    entry: "runCardGSurfaceClosureVtGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["timestamp-query", "texture-compression-bc", "texture-formats-tier1", "shader-f16", "subgroups"],
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "tools/diagnostics/detectors/"
    ],
    timeoutMs: 240000,
    description: "Card G real-GPU oracle: G.1 Uber-VT-Pure zero-switch merge, G.3 8x8 Dual-Bitmap POPC Sparse Closure Pool & zero-RT3 weather audit, G.4a coplanar winner Early-Z guard, G.5 Sparse N=3 SW-OMM GPU bit-exact parity, and G.6b FusedMicroNtcGuidedBc7Bc5CS 24-page single-kernel GPU transcode + hardware BC7/BC5 decode FLIP/PSNR & <= 2 MiB ring."
  }),
  Object.freeze({
    name: "t3-open-cavity-furnace",
    file: "engine/tests/oracle/t3-closed-cavity-furnace-gpu.mjs",
    entry: "runT3OpenCavityFurnaceGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/",
      "tools/diagnostics/detectors/", "tools/diagnostics/lib/"],
    timeoutMs: 240000,
    description: "Unit exterior aperture behind camera, same receiver masks and energy limits as closed cavity."
  }),
  Object.freeze({
    name: "t3-closed-cavity-furnace",
    file: "engine/tests/oracle/t3-closed-cavity-furnace-gpu.mjs",
    entry: "runT3ClosedCavityFurnaceGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "tools/diagnostics/detectors/",
      "tools/diagnostics/lib/"
    ],
    timeoutMs: 240000,
    description: "V3 / Card E deferred T3 real-GPU closed-cavity multi-bounce white furnace (GI + SSSR + AO ON) evaluated through detectClosedCavityFurnace across mirror/glossy/rough cohorts with AO-off and GI-only ablations.",
  }),
  Object.freeze({
    name: "gi-g2-prep-oracle",
    file: "engine/tests/oracle/gi-g2-prep-oracle-gpu.mjs",
    entry: "runGiG2PrepOracleGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 240000,
    description: "G2 pre-work experiment B: direction.z>0 screen->SDF handoff vs GiExactTrace & Sponza VT queryFeedback verification."
  }),
  Object.freeze({
    name:"transport-complete-current-receiver-diagnostic",
    file:"engine/tests/oracle/transport-complete-current-receiver-diag-gpu.mjs",
    entry:"runCompleteCurrentReceiverDiagnostic",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Diagnostic actual receiver qualification gate witnesses, not production acceptance."
  }),
  Object.freeze({
    name:"glass-source-raster-depth-proof",
    file:"engine/tests/oracle/glass-source-raster-depth-proof-gpu.mjs",
    entry:"runGlassSourceRasterDepthProofGpu",
    description:"Actual source triangle depth interval proof with wrong-depth and outside-pixel negative controls."
  }),
  Object.freeze({
    name:"transport-rect-endpoint",
    file:"engine/tests/oracle/transport-rect-endpoint-gpu.mjs",
    entry:"runTransportRectEndpointGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual packed Rect endpoint from true biased origin, same physical source and existing shortening, real Classroom geometry controls."
  }),
  Object.freeze({
    name:"transport-reflection-retained-frontier",
    file:"engine/tests/oracle/reflection-retained-frontier-gpu.mjs",
    entry:"runReflectionRetainedFrontierGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual retained reflection frontier across two overwrite chunks, full path/ray/source receiver identity and bounded cap+1 pending."
  }),
  Object.freeze({
    name:"transport-balanced-prior-mixture",
    file:"engine/tests/oracle/transport-balanced-positive-prior-mixture-gpu.mjs",
    entry:"runBalancedPriorMixtureControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual positive prior-dependent bounded convex angular mixture, true count4, exact age/identity and known/unknown distinction."
  }),
  Object.freeze({
    name:"transport-balanced-current-spatial",
    file:"engine/tests/oracle/transport-balanced-current-spatial-gpu.mjs",
    entry:"runBalancedCurrentSpatialControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual current/history complete spatial support preserves geometric weights; pure-current AND marker and black/unknown semantics."
  }),

  Object.freeze({
    name:"transport-complete-probe-spatial",
    file:"engine/tests/oracle/transport-complete-probe-spatial-gpu.mjs",
    entry:"runCompleteProbeSpatialControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual complete local SH center excludes physically incomplete taps; true complete peer and fallback are unchanged."
  }),
  Object.freeze({
    name:"transport-complete-current-receiver",
    file:"engine/tests/oracle/transport-complete-current-receiver-gpu.mjs",
    entry:"runCompleteCurrentReceiverControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual complete current receiver source, prior true identity, no redundant history; motion/dirty/incomplete fallback."
  }),
  Object.freeze({
    name:"transport-chosen-indirect-support",
    file:"engine/tests/oracle/transport-actual-chosen-indirect-support-gpu.mjs",
    entry:"runActualChosenIndirectSupportControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual only-final-selected indirect source LOD/tap demand; pure birth seed and rejected support unchanged."
  }),
  Object.freeze({
    name:"transport-compensated-solver",
    file:"engine/tests/oracle/transport-compensated-solver-gpu.mjs",
    entry:"runActualCompensatedSolverControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual cache low-part recurrence, prior half-stall negative, exact signed f32, replacement, dirty, and reset."
  }),
  Object.freeze({
    name:"transport-actual-service-debt",
    file:"engine/tests/oracle/transport-actual-service-debt-gpu.mjs",
    entry:"runActualServiceDebtControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual current GI service maturity/debt, cap+1, Unknown, true disocclusion and no-demand zero update."
  }),
  Object.freeze({
    name:"transport-analytic-medium-owner",
    file:"engine/tests/oracle/transport-analytic-medium-owner-gpu.mjs",
    entry:"runAnalyticMediumOwnerGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Current actual analytic Air/RGB medium owner, isolated Dirac edge; frozen generic same-ray physical control."
  }),
  Object.freeze({
    name:"fog-rgb-hero",
    file:"engine/tests/oracle/fog-rgb-hero-gpu.mjs",
    entry:"runFogRgbHeroGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual persistent RGB world medium hero, joint Air and two-segment analytic energy and phase support."
  }),
  Object.freeze({
    name:"transport-reflection-adaptive-args",
    file:"engine/tests/oracle/reflection-adaptive-args-gpu.mjs",
    entry:"runAdaptiveReflectionArgsControl",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    description:"Actual CWBVH reflection chunk arguments factors 1-4; cap/cap+1 and complete ray identity."
  }),
  Object.freeze({
    name:"transport-solid-spawn",
    file:"engine/tests/oracle/transport-solid-spawn-gpu.mjs",
    entry:"runTransportSolidSpawnGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual cached/uncached solid boundary spawn below old bias, exact diagonal and corner."
  }),
  Object.freeze({
    name:"transport-exact-fused-mask",
    file:"engine/tests/oracle/gi-card-c-cache-recovery-gpu.mjs",
    entry:"runTransportFusedExactGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual old/new exact fused multi-layer MASK, true zero request and bounded Unknown."
  }),
  Object.freeze({
    name:"transport-closest-structural",
    file:"engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry:"runTransportClosestStructuralGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:120000,
    description:"Actual structurally finite cached/uncached closest query beyond old artificial BLAS/TLAS/triangle limits, true nearest, miss and missing asset."
  }),
  Object.freeze({
    name:"transport-query-arena-budget",
    file:"engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry:"runGiB1ArenaBudgetGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual bounded query arena repeated/growth identity and fence retirement."
  }),
  Object.freeze({
    name: "gi-b1-scene-query",
    file: "engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry: "runGiB1SceneQueryGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Bounded cross-Product exact geometry query on retained cooked payload and shared affine transforms."
  }),
  Object.freeze({
    name: "r030-world-ray-context",
    file: "engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry: "runGiB1RayContextGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Bounded cross-Product exact geometry query on retained cooked payload and shared affine transforms."
  }),
  Object.freeze({
    name: "gi-b1-scene-query-wide",
    file: "engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry: "runGiB1SceneQueryWideGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Same cross-Product exact query judgments with BVH4 mesh trees (wide-BVH comparison)."
  }),
  Object.freeze({
    name: "r030-world-ray-context-wide",
    file: "engine/tests/oracle/gi-b1-scene-query-gpu.mjs",
    entry: "runGiB1RayContextWideGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Same cross-Product exact query judgments with BVH4 mesh trees (wide-BVH comparison)."
  }),
  Object.freeze({
    name: "gi-b1-product-budget",
    file: "engine/tests/oracle/gi-b1-product-budget-gpu.mjs",
    entry: "runGiB1ProductBudgetGpu",
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Component-only GI cold Product accounting on the unchanged Sponza Release: exact demand, MASK compatibility and SDF page footprints."
  }),
  Object.freeze({
    name: "gi-b1-exact-leaf",
    file: "engine/tests/oracle/gi-b1-exact-leaf-gpu.mjs",
    entry: "runGiB1ExactLeafGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc"],
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    description: "GI candidate over retained cooked Product banks: exact refinement, sparse skip, and native MASK/PBR/VT at the hit."
  }),
  Object.freeze({
    name: "gi-b0-world-field",
    file: "engine/tests/oracle/gi-b0-world-field-gpu.mjs",
    entry: "runGiB0WorldFieldGpu",
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "Validation-only GI B0 query, offscreen hit lighting, World snapshot, low-rate gather and surface-aware composition."
  }),
  Object.freeze({
    name: "gi-b0-sparse-trace",
    file: "engine/tests/oracle/gi-b0-sparse-trace-gpu.mjs",
    entry: "runGiB0SparseTraceGpu",
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:
      "Validation-only GI B0 sparse brick traversal: exact first crossings, thin edges, scoped clear vs escape, missing pages, and bounded refinement against independent triangle reference."
  }),
  Object.freeze({
    name: "gi-sun-bounce",
    file: "engine/tests/oracle/gi-sun-bounce-gpu.mjs",
    entry: "runGiSunBounceGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 1_200_000,
    description:
      "GI effect layer 1: sun bounce energy and colour (red-wall bleeding, shadowed gallery under a blue sky) in sun-only / sky-only / both cases against an RGB CPU path tracer; fails on energy, chroma or additivity errors."
  }),
  Object.freeze({
    name: "gi-screen-motion",
    file: "engine/tests/oracle/gi-screen-motion-gpu.mjs",
    entry: "runGiScreenMotionGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 600_000,
    description:
      "Module check, no real scene: screen-probe history reset fraction and D flicker on the synthetic room, static and while panning / dollying at the Sponza closure speeds (relative comparison between code versions)."
  }),
  Object.freeze({
    name: "gi-light-change",
    file: "engine/tests/oracle/gi-light-change-gpu.mjs",
    entry: "runGiLightChangeGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 600_000,
    description:
      "Module check, no real scene: frames for D to enter +-10 % of the new steady state after a 30 degree sun jump on the synthetic room (8x8 block means; target <= 30)."
  }),
  Object.freeze({
    name: "gi-toggle",
    file: "engine/tests/oracle/gi-toggle-gpu.mjs",
    entry: "runGiToggleGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 600_000,
    description:
      "Module check, no real scene: GI off for 90 frames and on again on the synthetic room; every frame submits and no Native Surface / material program is compiled by the toggle."
  }),
  Object.freeze({
    name: "gi-quality",
    file: "engine/tests/oracle/gi-quality-gpu.mjs",
    entry: "runGiQualityGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 1_200_000,
    description:
      "GI quality acceptance (design §7.9.3) through the production Renderer: thin-wall contact occlusion and sealed-room leakage, MASK canopy transmission and noise, rigid-body residue and recovery frames, against an independent CPU path-traced reference."
  }),
  Object.freeze({
    name: "gi-b1-lifecycle",
    file: "engine/tests/oracle/gi-b1-lifecycle-gpu.mjs",
    entry: "runGiB1LifecycleGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 900_000,
    description:
      "GI B1 GiRenderer lifecycle on the synthetic room (correctness only): NPOT resize fenced gather release, profile switch, GI off/on, device.destroy recovery; independent segments, skipped segments are listed."
  }),
  Object.freeze({
    name: "m2-surface-directional-vt",
    file: "engine/tests/oracle/m2-surface-directional-vt-gpu.mjs",
    entry: "runM2SurfaceDirectionalVtGpu",
    requiredFeatures: ["float32-blendable", "texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "V6 M2 rgba16float single-write directional + Unlit early-out + VSM 5-to-9/4-tap, NativeSurface tangent/coat DCE + wg_cache_cluster, VT 4-word mip + native_vt_record_hit + tiered sampling, and Transparency + XeGTAO coexistence."
  }),
  Object.freeze({
    name: "main-sw-raster-parity",
    file: "engine/tests/oracle/main-sw-raster-parity-gpu.mjs",
    entry: "runMainSwRasterParityGpu",
    requiredFeatures: ["atomic-vec2u-min-max", "subgroups", "primitive-index", "indirect-first-instance"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Wave 4 main-viewport Compute SW rasterizer parity: shared-diagonal 0 cracks, SW<->HW seam 0 cracks, Spec A 64-bit vs Spec B 2-pass 32-bit bit-exact parity (incl. coplanar ties), Recovery HW MRT overwrite clearing stale SW keys, and capacity=1 overflow fuse 0 dropped faces."
  }),
  Object.freeze({
    name: "m3-virtual-geometry-culling",
    file: "engine/tests/oracle/m3-virtual-geometry-culling-gpu.mjs",
    entry: "runM3VirtualGeometryCullingGpu",
    requiredFeatures: ["float32-blendable", "texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "V6 M3 object-space cluster normal cone culling, compute LDS triangle micro-culling, seedless indirect selection, single-window direct refs, shared FrameInstances across main/transparent/VSM, and fused HZB recovery."
  }),
  Object.freeze({
    name: "m1-native-taa-post-sky",
    file: "engine/tests/oracle/m1-native-taa-post-sky-gpu.mjs",
    entry: "runM1NativeTaaPostSkyGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "V6 M1 rg32uint Seed codec parity, NativeTaa 16-phase convergence/disocclusion/foliage, Present RCAS+Bloom fusion, mutual history retirement, and 6-stage progressive clear-sky IBL."
  }),
  Object.freeze({ name: "pine-forest-material-unshadowed", file: "engine/tests/oracle/pine-forest-material-release-gpu.mjs",
entry: "runPineForestMaterialReleaseUnshadowedGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: [".local/pine-forest/cooked-material-pilot-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "Existing Cooked bark, roots and fir materials through the native renderer; shadows and advanced effects disabled." }),
  Object.freeze({ name: "pine-forest-material-release", file: "engine/tests/oracle/pine-forest-material-release-gpu.mjs",
entry: "runPineForestMaterialReleaseGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: [".local/pine-forest/cooked-material-pilot-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "Three real forest prototypes from cooked Scene Release, custom material graphs and 11 Image6 products through native renderer." }),
  Object.freeze({ name: "pine-needle-renderer", file: "engine/tests/oracle/pine-needle-renderer-gpu.mjs",
entry: "runPineNeedleRendererGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: ["engine/tests/fixtures/", ".local/pine-needle-native-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "4312-triangle real pine twig + native 4K BC products through actual NativeVisibility/NativeSurface, near and backlit." }),
  Object.freeze({ name: "pine-material", file: "engine/tests/oracle/pine-material-gpu.mjs",
entry: "runPineMaterialGpu",
    allowPrefixes: ["engine/tests/fixtures/", ".local/pine-material-pilot/"],
    description: "Actual pine_twig image probes through native independent transmission and direct BRDF; separate exact coverage." }),
  Object.freeze({ name: "vsm-n3", file: "engine/tests/oracle/vsm-n3-gpu.mjs",entry: "runVsmN3GpuOracle", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Fused/standalone demand, bounded phase reuse/reset/abort, PCSS support and selected-dirty hierarchy." }),
  Object.freeze({ name: "vsm-resident-raster", file: "engine/tests/oracle/vsm-geometry-fixture.mjs",entry: "runVsmGeometryFixture", requiredFeatures: ["clip-distances"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Resident source/page raster on both clip profiles, candidate rejection, MASK gradients, complete chunks, zero dirty and abort/retry." }),
  Object.freeze({ name: "vsm-resident-raster-timing", file: "engine/tests/oracle/vsm-geometry-fixture.mjs",entry: "runVsmRasterTimingGpu", requiredFeatures: ["clip-distances", "timestamp-query"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Fixed source, MASK routes and atlas pages with raster-only timestamps and per-texel oracle." }),
  Object.freeze({ name: "native-surface-frontend-production", file: "engine/tests/oracle/native-surface-production-gpu.mjs",entry: "runNativeSurfaceFrontendProductionGpuOracle", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", "validation/tools/dungeon-gpu-audit.mjs", ".local/extreme-web-asset/", ".local/surface-p0102-2026-11-14/"], description: "Short physical Sun/VSM, textured native winners, early Seed abort/retry, view motion and NPOT resize." }),
  Object.freeze({ name: "native-surface-frontend", file: "engine/tests/oracle/native-surface-frontend-gpu.mjs",entry: "runNativeSurfaceFrontendGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Position setup and streaming attributes against complete original CXY geometry, mirrored and projective inputs." }),
  Object.freeze({ name: "sssr-phase12-production", file: "engine/tests/oracle/sssr-production-gpu.mjs",entry: "runSssrPhase12ProductionGpuOracle", allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"], requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Short real Renderer Wave 3 unified single-lobe reflection, Option A Pass 2B composite, and GI synergy." }),
  Object.freeze({
    name: "native-phase12",
    file: "engine/tests/oracle/native-phase12-gpu.mjs",
    entry: "runNativePhase12Gpu",
    description:
      "Exact SSSR preparation/classification and oct atlas producers/sampling."
  }),
  Object.freeze({
    name: "virtual-texture-terrain-debug",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTextureTerrainDebugGpu",
    requiredFeatures: [
      "texture-compression-bc",
      "float32-blendable",
      "texture-formats-tier1",
      "indirect-first-instance"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/",
      ".local/assets/virtual-texture-terrain/"
    ],
    timeoutMs: 240000,
    description:
      "Actual complete cooked terrain through Renderer, physical sky, temporal reconstruction and native VT/material diagnostic modes."
  }),
  Object.freeze({
    name: "virtual-texture-atlas-upload",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTextureAtlasUploadGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Production batched atlas upload byte parity across BC/R8, gaps, row/layer boundaries and abort/retry."
  }),
  Object.freeze({
    name: "virtual-texture-pressure",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTexturePressureGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Fixed fine-mip home/away/return requests through a real one-layer production BC atlas."
  }),
  Object.freeze({
    name: "virtual-texture-debug",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTextureDebugGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Real VT trilinear diagnostics, unchanged sampling/feedback, native shader profiles, heatmaps and preview abort/retry/retirement."
  }),
  Object.freeze({
    name: "authored-directional",
    file: "engine/tests/oracle/authored-directional-gpu.mjs",
    entry: "runAuthoredDirectionalGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    description:
      "Lit authored-directional-only HDR without physical environment, intensity edits and last-light removal."
  }),
  Object.freeze({
    name: "view-geometry-c",
    file: "engine/tests/oracle/view-geometry-c-gpu.mjs",
    entry: "runViewGeometryCGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 180000,
    description:
      "Pre-C baseline and complete Group/packet execution candidates with independent outputs and GPU timestamps."
  }),
  Object.freeze({
    name: "fog-m4-renderer",
    file: "engine/tests/oracle/fog-m4-renderer-gpu.mjs",
    entry: "runFogM4RendererGpu",
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/extreme-web-asset/"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 480000,
    description: "Fog M4 production Renderer closure"
  }),
  Object.freeze({
    name: "fog-m4",
    file: "engine/tests/oracle/fog-m4-gpu.mjs",
    entry: "runFogM4Gpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 240000,
    description: "Fog M4 production coefficient and transport closure"
  }),
  Object.freeze({
    name: "weather-diagnostics",
    file: "engine/tests/oracle/weather-diagnostics-gpu.mjs",
    entry: "runWeatherDiagnosticsGpu",
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/extreme-web-asset/"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: [
      "float32-blendable",
      "timestamp-query",
      "texture-formats-tier1",
      "texture-compression-bc"
    ],
    timeoutMs: 240000,
    description: "Weather diagnostic variants preserve output and reconcile real GPU work/lifecycle"
  }),
  Object.freeze({
    name: "weather-m3-renderer",
    file: "engine/tests/oracle/weather-m3-renderer-gpu.mjs",
    entry: "runWeatherM3RendererGpu",
    requiredFeatures: ["float32-blendable", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 300000,
    description: "M3 real Renderer cloud sky and native transparent consumption."
  }),
  Object.freeze({
    name: "transparency-working-set",
    file: "engine/tests/oracle/transparency-working-set-gpu.mjs",
    entry: "runTransparencyWorkingSetGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/tests/helpers/"],
    description: "Real 24-level Product opaque/BLEND payload admission, shared lease and fenced retirement."
  }),
  Object.freeze({
    name: "vsm-jitter-support",
    file: "engine/tests/oracle/vsm-jitter-support-gpu.mjs",
    entry: "runVsmJitterSupportGpu",
    description: "Production VSM receiver phase support peak, complete reset and unsubmitted-reset isolation."
  }),
  Object.freeze({
    name: "transparency-quality",
    file: "engine/tests/oracle/transparency-quality-gpu.mjs",
    entry: "runTransparencyQualityGpu",
    requiredFeatures: ["float32-blendable", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 300000,
    description:
      "Production 256x192 strong-color/high-alpha planes, intersections and moving BLEND over static opaque history."
  }),
  Object.freeze({
    name: "transparency-quality-portable",
    file: "engine/tests/oracle/transparency-quality-gpu.mjs",
    entry: "runTransparencyQualityPortableGpu",
    requiredFeatures: ["float32-blendable", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 300000,
    description: "The same independent source-over and 130-layer multi-window checks without primitive-index."
  }),
  Object.freeze({
    name: "transparency-fragment-feedback",
    file: "engine/tests/oracle/transparency-fragment-feedback-gpu.mjs",
    entry: "runTransparencyFragmentFeedbackGpu",
    description:
      "Actual fragment global VT wanted/used/union/append, 65537 pages and overflow with duplicate writes."
  }),
  Object.freeze({
    name: "transparency-wboit",
    file: "engine/tests/oracle/transparency-wboit-gpu.mjs",
    entry: "runTransparencyWboitGpu",
    requiredFeatures: ["float32-blendable", "texture-formats-tier1"],
    description:
      "Production paper weight and FP32 blend against double analytic, 1000 low-alpha layers, HDR and order error."
  }),
  Object.freeze({
    name: "transparency-m2-renderer",
    file: "engine/tests/oracle/transparency-m2-renderer-gpu.mjs",
    entry: "runTransparencyM2RendererGpu",
    requiredFeatures: ["float32-blendable", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 300000,
    description: "M2 native transparent Renderer publication, indirect raster, OIT, FSR and classification."
  }),
  Object.freeze({
    name: "environment-optical",
    file: "engine/tests/oracle/environment-optical-gpu.mjs",
    entry: "runEnvironmentOpticalGpu",
    description:
      "Production optical color transport against independent double matrix math and negative control."
  }),
  Object.freeze({
    name: "environment-m1-renderer",
    file: "engine/tests/oracle/environment-m1-renderer-gpu.mjs",
    entry: "runEnvironmentM1RendererGpu",
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 120000,
    description:
      "M1 real Renderer empty physical/authored/none, two Views, FSR/bypass, abort retry and resize."
  }),
  Object.freeze({
    name: "geometry-projection-error",
    file: "engine/tests/oracle/geometry-projection-error-gpu.mjs",
    entry: "runGeometryProjectionErrorGpuOracle",
    description:
      "Production projective SSE bounds against independent finite displacements, off-axis radial negative control and near/w crossing."
  }),
  Object.freeze({
    name: "view-geometry-group-extent",
    file: "engine/tests/oracle/view-geometry-group-extent-gpu.mjs",
    entry: "runViewGeometryGroupExtentGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Exact task x cluster identities for 1..128-cluster groups, inactive tails, malformed extents and retry."
  }),
  Object.freeze({
    name: "view-geometry-coverage",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryCoverageGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 120000,
    description:
      "Original source raster coverage, packet reuse, mirrored scale, final key and native HDR across view reversal."
  }),
  Object.freeze({
    name: "view-geometry-no-first-instance",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryNoFirstInstanceGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 85000,
    description: "Original-source coverage with device indirect-first-instance withheld."
  }),
  Object.freeze({
    name: "view-geometry-no-bc",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryNoBcGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 85000,
    description: "Production coverage on a device without BC for an untextured release."
  }),
  Object.freeze({
    name: "view-geometry-core-bindings",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryCoreBindingsGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 85000,
    description: "Original-source coverage with eight storage bindings and no subgroup feature."
  }),
  Object.freeze({
    name: "view-geometry-cluster-recovery",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryClusterRecoveryGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 120000,
    description: "Independent nonplanar source raster, real cluster reject masks and current-HZB recovery."
  }),
  Object.freeze({
    name: "view-geometry-reject-pressure",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryRejectPressureGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 120000,
    description:
      "Real first/recovery kernels under one-record rejection capacity, complete original-source coverage."
  }),
  ...["Cornell", "Venice", "Dungeon", "CornellQuery", "Dungeon1080", "DungeonEffects", "DungeonPortable"].map(
    (name) =>
      Object.freeze({
        name: `geometry-reconstruction-${name.toLowerCase()}`,
        file: "engine/tests/oracle/geometry-reconstruction-gpu.mjs",
        entry: `runGeometryReconstruction${name}`,
        allowPrefixes: [
          ".local/build/geometry-reconstruction/",
          ".local/virtual-geometry-rebuild-20261108-01/",
          ".local/extreme-web-asset/",
          "engine/src/render/assets/"
        ],
        requiredFeatures: ["texture-compression-bc"],
        requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
        timeoutMs: 240000,
        description: `${name} new offline release, complete authored membership, Range/Worker, native HDR, view turns and unload/reload.`
      })
  ),
  Object.freeze({
    name: "vsm-filter-performance",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runVsmFilterPerformanceGpuOracle",
    requiredFeatures: ["timestamp-query", "texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/",
      ".local/extreme-web-asset/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    timeoutMs: 240000,
    description:
      "1080p Native Surface dynamic/specialized VSM profiles, exact HDR and interleaved timestamps."
  }),
  Object.freeze({
    name: "queue-ordered-scratch",
    file: "engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
    entry: "runQueueOrderedScratchGpuOracle",
    description:
      "Three submitted frames share 144MiB scratch before fence settlement; exact upload/clear/compute/texture readbacks.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "offline-semantic",
    file: "engine/tests/oracle/offline-semantic-gpu.mjs",
    entry: "runOfflineSemanticGpu",
    allowPrefixes: [".local/validation/offline-semantic-final/", "engine/src/render/assets/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Aggregated prototype, 100 logical placements, three material/query domains, main/VSM and fenced reload."
  }),
  Object.freeze({
    name: "devtools-command-span",
    file: "engine/tests/oracle/devtools-core-gpu.mjs",
    entry: "runDevToolsCommandSpanGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description: "Complete command GPU timestamp survives saturated native scopes and covers copy/clear work."
  }),
  Object.freeze({
    name: "geometry-transport",
    file: "engine/tests/oracle/geometry-transport-gpu.mjs",
    entry: "runGeometryTransportGpu",
    allowPrefixes: [".local/validation/geometry-transport/"],
    timeoutMs: 120000,
    description:
      "Native Exact codec2 through shared Worker to GPU u32 readback and cold/cancel/reload/device replacement."
  }),
  Object.freeze({
    name: "asset-release-vt-gi",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    entry: "runAssetReleaseVtGpu",
    allowPrefixes: [
      ".local/validation/asset-release-gpu/",
      ".local/extreme-web-asset/",
      "engine/src/render/assets/"
    ],
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "Unified Image5 VT/exact/normal/material with main, VSM, GI world query and fenced cell lifecycle."
  }),
  Object.freeze({
    name: "asset-release-dungeon",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    entry: "runAssetReleaseDungeonGpu",
    allowPrefixes: [
      ".local/validation/asset-release-dungeon/",
      ".local/extreme-web-asset/",
      "engine/src/render/assets/"
    ],
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 300000,
    description:
      "Full Dungeon release, 798 models/placements, all materials, VT, main/VSM and complete unload."
  }),
  Object.freeze({
    name: "asset-release-sharing",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    entry: "runAssetReleaseSharingGpu",
    allowPrefixes: [".local/validation/offline-compiler-gpu/", "engine/src/render/assets/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Different concrete-material Models share one Geometry Product admission and preserve source placement identity."
  }),
  Object.freeze({
    name: "asset-release",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    entry: "runAssetReleaseGpu",
    allowPrefixes: [
      ".local/validation/asset-release-gpu/",
      ".local/extreme-web-asset/",
      "engine/src/render/assets/"
    ],
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "Unified release Range/Worker, Material/Image5, columnar cells, main/VSM/query and unload/reload."
  }),
  Object.freeze({
    name: "offline-compiler",
    file: "engine/tests/oracle/offline-compiler-gpu.mjs",
    entry: "runOfflineCompilerGpu",
    allowPrefixes: [".local/validation/offline-compiler-gpu/", "engine/src/render/assets/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "Native Catalog/CAS/OEGPACK5 through actual Worker, prepared Model, ScenePublication, main/VSM and retained Query page."
  }),
  Object.freeze({
    name: "multi-view",
    file: "engine/tests/oracle/multi-view-gpu.mjs",
    entry: "runMultiViewGpu",
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    requiredFeatures: ["texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "Production explicit View camera/target/history ownership, same-frame transaction and retirement."
  }),

  Object.freeze({
    name: "source-lifecycle",
    file: "engine/tests/oracle/source-lifecycle-gpu.mjs",
    entry: "runSourceLifecycleGpu",
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 180000,
    description:
      "Real source transaction abort/retry, late withdrawal, isolated query snapshot and same-facade device recovery over shared content."
  }),
  Object.freeze({
    name: "source-publication",
    file: "engine/tests/oracle/source-publication-gpu.mjs",
    entry: "runSourcePublicationGpu",
    allowPrefixes: ["engine/tests/helpers/", "engine/src/render/assets/", "examples/shared/forest.mjs"],
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "indirect-first-instance"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Formal 100k forest source publication, content admission, incremental motion, middle-region unload and real GPU retirement."
  }),
  Object.freeze({
    name: "model-content-browser",
    file: "engine/tests/oracle/model-content-browser.mjs",
    entry: "runModelContentBrowser",
    timeoutMs: 60000,
    allowPrefixes: ["engine/tests/helpers/", "engine/src/assets/web-cook/wasm/vendor/"],
    description:
      "Actual browser Worker/WASM and OPFS content leases, independent page transfer, image reread, compact model and final cancellation."
  }),
  Object.freeze({
    name: "ao-lighting-consumers",
    file: "engine/tests/oracle/ao-lighting-consumers-gpu.mjs",
    entry: "runAoLightingConsumersGpu",
    description:
      "Pinned XeGTAO bent micro visibility/min composition and GI transport appearance boundary vs independent f64."
  }),
  Object.freeze({
    name: "devtools-ui",
    file: "engine/tests/oracle/devtools-ui-gpu.mjs",
    entry: "runDevToolsUiGpu",
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Independent DOM/Canvas UI against real Renderer, bounded queries, typed control submit/abort, Capture, debug views and recovery."
  }),

  Object.freeze({
    name: "devtools-work",
    file: "engine/tests/oracle/devtools-work-gpu.mjs",
    entry: "runDevToolsWorkGpu",
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Actual VSM headers and Surface/LocalLight/GI/Temporal encode facts to query and Capture."
  }),
  Object.freeze({
    name: "devtools-resources",
    file: "engine/tests/oracle/devtools-resources-gpu.mjs",
    entry: "runDevToolsResourcesGpu",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Physical resource retirement and existing primary/query VT feedback to canonical observations and Capture."
  }),
  Object.freeze({
    name: "devtools-visibility",
    file: "engine/tests/oracle/devtools-visibility-gpu.mjs",
    entry: "runDevToolsVisibilityGpu",
    timeoutMs: 120000,
    description:
      "Actual VisibilityKey reduction and ordinary/Product final pixels, frozen Capture profiles, resize, missing producer and device recovery."
  }),
  Object.freeze({
    name: "devtools-cutover",
    file: "engine/tests/oracle/devtools-cutover-gpu.mjs",
    entry: "runDevToolsCutoverGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "Actual Renderer normal/empty/abort/retry/submitted error, topology reuse, capture deadline and physical retirement."
  }),
  Object.freeze({
    name: "devtools-core",
    file: "engine/tests/oracle/devtools-core-gpu.mjs",
    entry: "runDevToolsCoreGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 60000,
    description:
      "Canonical frame identity, actual GPU header/timestamps, saturated rings, capture drain and resource retirement."
  }),
  Object.freeze({
    name: "image-data-decode",
    file: "engine/tests/oracle/image-data-decode-gpu.mjs",
    entry: "runImageDataDecodeGpu",
    description:
      "Production identity-matrix AVIF decode/upload vs authored numeric RGB, in window and Worker."
  }),
  Object.freeze({
    name: "vsm-filter-loop",
    file: "engine/tests/oracle/vsm-filter-loop-gpu.mjs",
    entry: "runVsmFilterLoopGpuOracle",
    description: "Looped PCF/bilinear and PCSS against an independent scalar patterned-atlas sampler."
  }),
  Object.freeze({
    name: "card-h-m5-cwbvh8-vbao",
    file: "engine/tests/oracle/card-h-m5-cwbvh8-vbao-gpu.mjs",
    entry: "runCardHM5Cwbvh8VbaoGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 180000,
    description:
      "Card H/M5 GPU oracle: Merged-CWBVH-8 kRays/ms coherent/incoherent throughput, H2 dual-mode SW-OMM + Fresnel/Beer glass shadow entry, and inline 32-bit VBAO thin-blocker + zero-overlap W_micro + Bitmask-GGX."
  }),
  Object.freeze({
    name: "offline-material-alpha",
    file: "engine/tests/oracle/offline-material-alpha-gpu.mjs",
    entry: "runOfflineMaterialAlphaGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [".local/extreme-web-asset/"],
    timeoutMs: 90000,
    description:
      "Linear data alpha through shared preparation, BC7 RGBA, residency and the actual Standard specular graph."
  }),
  Object.freeze({
    name: "image-texture-residency",
    file: "engine/tests/oracle/image-texture-residency-gpu.mjs",
    entry: "runImageTextureResidencyGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"
    ],
    timeoutMs: 180000,
    description: "Packed offline products through actual resident/VT owners, native BC5 consumption and protected-tail publication.",
    note: "Local evaluation kernels only; GPU jobs run serially."
  }),
  Object.freeze({
    name: "image-texture-page-f16",
    file: "engine/tests/oracle/image-texture-page-gpu.mjs",
    entry: "runImageTexturePageGpuF16",
    requiredFeatures: ["texture-compression-bc", "shader-f16"],
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"
    ],
    timeoutMs: 180000,
    description: "E2 same complete unique-owner assembly and stock donor BC with original f16 kernels.",
    note: "Local evaluation only; run serially with other GPU jobs."
  }),
  Object.freeze({
    name: "image-texture-page",
    file: "engine/tests/oracle/image-texture-page-gpu.mjs",
    entry: "runImageTexturePageGpu",
    requiredFeatures: ["texture-compression-bc"],
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"
    ],
    timeoutMs: 180000,
    description:
      "E2 unique AVIF owners, complete reservation, NPOT/mirror/repeat GPU assembly and stock donor BC.",
    note: "Local evaluation only, no production cutover. Generate page-fixtures.mjs first."
  }),
  Object.freeze({
    name: "image-texture-transcode-f16",
    file: "engine/tests/oracle/image-texture-transcode-gpu.mjs",
    entry: "runImageTextureTranscodeGpuF16",
    requiredFeatures: ["texture-compression-bc", "shader-f16"],
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"
    ],
    timeoutMs: 180000,
    description: "E1 same complete local evaluation closure with faithful f16 upstream kernels.",
    note: "No production shader redistribution/adoption. Run serially with f32."
  }),
  Object.freeze({
    name: "image-texture-transcode",
    file: "engine/tests/oracle/image-texture-transcode-gpu.mjs",
    entry: "runImageTextureTranscodeGpu",
    requiredFeatures: ["texture-compression-bc"],
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"
    ],
    timeoutMs: 180000,
    description:
      "E1 schema4 native AVIF, real shared Worker leases, faithful Spark BC7/BC5/BC4 and mip/abort/fence.",
    note: "Pinned local evaluation shaders only, not production vendor/adoption. Generate E1 fixtures first."
  }),
  Object.freeze({
    name: "streaming-vt-feedback",
    file: "engine/tests/oracle/streaming-vt-feedback-gpu.mjs",
    entry: "runStreamingVtFeedbackGpuOracle",
    timeoutMs: 60000,
    description:
      "Real 65537-page overflow, lossless bitset recovery, wanted/used dedup and delayed full ring."
  }),
  Object.freeze({
    name: "sssr-production",
    file: "engine/tests/oracle/sssr-production-gpu.mjs",
    entry: "runSssrProductionGpuOracle",
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/textures/",
      "engine/src/render/assets/sssr/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description: "Native SSSR production profile, complete FrameProgram and bounded lifecycle."
  }),
  Object.freeze({
    name: "sssr-algorithm",
    file: "engine/tests/oracle/sssr-algorithm-gpu.mjs",
    entry: "runSssrAlgorithmGpuOracle",
    allowPrefixes: ["engine/src/render/assets/sssr/"],
    requiredFeatures: ["texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Wave 3 2-Pass unified single-lobe half-res reflections: MRT ingestion, clearcoat priority, HiZ hit, bilateral/temporal denoise, exposure & lifecycle.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "sssr-secondary-cliff",
    file: "engine/tests/oracle/sssr-algorithm-gpu.mjs",
    entry: "runSssrSecondaryCliffGpuOracle",
    allowPrefixes: ["engine/src/render/assets/sssr/"],
    requiredFeatures: ["texture-formats-tier1", "timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "R0.28 production classifier counts and independent ray coverage at 899/900/901 secondary tiles.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "ao-functionality",
    file: "engine/tests/oracle/ao-functionality-gpu.mjs",
    entry: "runAoFunctionalityGpuOracle",
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/textures/",
      "engine/src/render/assets/sssr/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description:
      "Real Renderer V3 scalar/directional AO, fixed filters, debug/HDR, abort/resize/recovery and memory closure."
  }),
  Object.freeze({
    name: "product-attribute-decode",
    file: "engine/tests/oracle/resident-attribute-decode-gpu.mjs",
    entry: "runProductAttributeDecodeGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production compact Page attributes vs independent CPU scalar math, all masks, banks and cross-word reads."
  }),
  Object.freeze({
    name: "geometry-source-decode-v5",
    file: "engine/tests/oracle/geometry-source-decode-v5-gpu.mjs",
    entry: "runGeometrySourceDecodeV5GpuOracle",
    description:
      "Unwired V5 WGSL meshlet decode vs CPU oracles: bit-exact positions (narrow/wide), uv, tangent sign 1/2; all optional streams."
  }),
  Object.freeze({
    name: "vsm-bias",
    file: "engine/tests/oracle/vsm-bias-gpu.mjs",
    entry: "runVsmBiasGpuOracle",
    description:
      "Actual rasterized inclined receiver/contact caster, plane correction and independent bias sweep with negative controls.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "final-pixel-sun-response",
    file: "engine/tests/oracle/final-pixel-sun-response-gpu.mjs",
    entry: "runFinalPixelSunResponseGpuOracle",
    timeoutMs: 120000,
    description:
      "Invocation-private Sun BRDF response against frozen math, exact HDR/coat/visibility and overflow finite guards."
  }),
  Object.freeze({
    name: "final-pixel-solar",
    file: "engine/tests/oracle/final-pixel-solar-gpu.mjs",
    entry: "runFinalPixelSolarGpuOracle",
    description:
      "Original half LUT with the production directional sampler against independent CPU linear clamp.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "final-pixel-temporal-matrix",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runFinalPixelTemporalMatrixGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 1800000,
    description:
      "Six frozen 1080p 256-frame dynamic families, bounded GPU metrics and 8phase history, HDR/display/peak/energy/trail/settling."
  }),
  Object.freeze({
    name: "final-pixel-tsr-baseline-matrix",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runFinalPixelTsrBaselineMatrixGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 1800000,
    description:
      "TSR-a1 multi-scale 3-arm baseline (1.0x NativeTaa, 0.67x NativeTSR, 0.67x 14-Pass FSR3 unsharpened) across 7 analytic families (same-owner disocclusion, 0.35 px/f creep, subpixel wires, ISO 12233 slanted-edge MTF50 + Overshoot) + 4 negative controls."
  }),
  Object.freeze({
    name: "final-pixel-tsr-v2-parity-matrix",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runFinalPixelTsrParityMatrixGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 2400000,
    description:
      "TSR-a2 strict parity gate: 1.0x/0.67x/0.58x/0.50x Native TSR v2 must match or beat 14-Pass FSR3 across all 7 analytic families with <=0.5% strict signed energy bias and <=3% slanted-edge overshoot."
  }),
  Object.freeze({
    name: "m6-temporal-l1-audit",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runM6TemporalL1AuditGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 300000,
    description:
      "M6 L1 T0 analytic signal field audit mode (1.0x/0.67x/0.58x/0.50x, production RCAS, 5/15/30 deg edges, NoiseGain, 0.25 px/f EdgeWobbleRMS, 3f disocclusion + Resurrection, optical virtual MV parallax, HDR energy)."
  }),
  Object.freeze({
    name: "m6-temporal-l1-signal-field",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runM6TemporalL1SignalFieldGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 300000,
    description:
      "M6 L1 T0 strict hard gate (1.0x/0.67x/0.58x/0.50x, production dual-gated RCAS, 5/15/30 deg MTF50 x ringing <=3% x NoiseGain <=1.05x, EdgeWobbleRMS <=0.012, 3f disocc <=1%, Resurrection frame-0 win, optical parallax >=70% reduction, HDR <=0.5%)."
  }),
  Object.freeze({
    name: "m6-tsr2-fsr3-compare",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runM6Tsr2Fsr3ParityGpuOracle",
    requiredFeatures: ["texture-formats-tier1", "timestamp-query"],
    timeoutMs: 300000,
    description:
      "M6 V6 T-SR2 same-input benchmark comparing NativeTaaRuntime vs 14-Pass Fsr3UpscalerRuntime via validation-only Rec.2020->709 + SeedView adapter with GPU timestamp ratio < 0.5x."
  }),
  Object.freeze({
    name: "native-temporal-identity",
    file: "engine/tests/oracle/native-temporal-identity-gpu.mjs",
    entry: "runNativeTemporalIdentityGpuOracle",
    description:
      "Full four-word production Seed identity and classifier, large instances/material slots and changed signatures.",
    timeoutMs: 60000
  }),
  Object.freeze({
    name: "ao-composition",
    file: "engine/tests/oracle/ao-composition-gpu.mjs",
    entry: "runAoCompositionGpuOracle",
    description:
      "Production diffuse multi-bounce WGSL against independent polynomial and neutral/energy bounds."
  }),
  Object.freeze({
    name: "specular-ao",
    file: "engine/tests/oracle/specular-ao-gpu.mjs",
    entry: "runSpecularAoGpuOracle",
    description: "Filament Lagarde scalar Specular AO production WGSL against an independent CPU grid oracle."
  }),
  Object.freeze({
    name: "fsr3-native-aa-quality",
    file: "engine/tests/oracle/native-temporal-v2-gpu.mjs",
    entry: "runFsr3NativeAaQualityGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 300000,
    description:
      "Production FSR3 Native AA versus frozen FSR and analytic HDR/motion sequences, per-frame ROI response and partial domains."
  }),
  Object.freeze({
    name: "vsm-v4-r1",
    file: "engine/tests/oracle/vsm-v4-r1-gpu.mjs",
    entry: "runVsmR1GpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Affine caster depth against eight corners, invalid/empty depth, signed world-window retention and selected page projection."
  }),
  Object.freeze({
    name: "vsm-local-invalidation",
    file: "engine/tests/oracle/vsm-local-invalidation-gpu.mjs",
    entry: "runVsmLocalInvalidationGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production complete caster old/new damage, stable/expanded depth, full identities, all clips/mips/gutters, MASK and abort/growth retry."
  }),
  Object.freeze({
    name: "native-authored-ibl-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runNativeSurfaceAuthoredIblProductionGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Real Renderer NPOT authored environment to lit Native winner, resize/abort/scene switch and controlled device recovery."
  }),
  Object.freeze({
    name: "ibl-publication",
    file: "engine/tests/oracle/ibl-publication-gpu.mjs",
    entry: "runIblPublicationGpuOracle",
    description:
      "Actual physical/authored IBL publication to Native sampling: NPOT/four formats, abort retry, scratch fence, probe/Sun updates and destroy."
  }),
  Object.freeze({
    name: "ibl-filtering",
    file: "engine/tests/oracle/ibl-filtering-gpu.mjs",
    entry: "runIblFilteringGpuOracle",
    description:
      "Native oct filtering vs frozen manual math: seams, NPOT, integer mips, HDR and DFG; unchanged tolerance."
  }),
  Object.freeze({
    name: "fsr3-accumulate-cost",
    file: "engine/tests/oracle/fsr3-accumulate-cost-gpu.mjs",
    entry: "runFsr3AccumulateCostGpuOracle",
    requiredFeatures: ["timestamp-query"],
    description:
      "ABBA same-input 1080p current tile versus general Accumulate execution; raw timestamps, no quality claim."
  }),
  Object.freeze({
    name: "fsr3-accumulate-products",
    file: "engine/tests/oracle/fsr3-accumulate-products-gpu.mjs",
    entry: "runFsr3AccumulateProductsGpuOracle",
    description:
      "Production history-write to RCAS against frozen duplicate-output math: full RGB, lock alpha, HDR, jitter, motion, partial extents and upscale ratios."
  }),
  Object.freeze({
    name: "vsm-receiver-aggregation",
    file: "engine/tests/oracle/vsm-receiver-aggregation-gpu.mjs",
    entry: "runVsmReceiverAggregationGpuOracle",
    description:
      "Exact production paired-page aggregation and weighted scores, 128-key collisions, partial/empty groups, bounded fallback and reset."
  }),
  Object.freeze({
    name: "performance-diagnostics",
    file: "engine/tests/oracle/performance-diagnostic-gpu.mjs",
    entry: "runPerformanceDiagnosticGpuOracle",
    description:
      "VSM diagnostic reduction against independent CPU sets, partial/empty groups and dispatch reset."
  }),
  Object.freeze({
    name: "physical-sun-disk",
    file: "engine/tests/oracle/physical-sun-disk-gpu.mjs",
    entry: "runPhysicalSunDiskGpuOracle",
    description:
      "Production sky pass against analytic SunNode radiance, coverage, transmittance, exposure and occlusion."
  }),
  Object.freeze({
    name: "sky-radiometry",
    file: "engine/tests/oracle/sky-radiometry-gpu.mjs",
    entry: "runSkyRadiometryGpuOracle",
    description:
      "Production pre-exposure, HDR percentile/highlight metering, elapsed-time EV adaptation and exposure-owned abort/retry."
  }),
  Object.freeze({
    name: "physical-sky-motion",
    file: "engine/tests/oracle/physical-sky-motion-gpu.mjs",
    entry: "runPhysicalSkyMotionGpuOracle",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description: "Actual moving sky probes: complete mip/diffuse revisit equality and producer GPU cost."
  }),
  Object.freeze({
    name: "sky-ibl-dfg",
    file: "engine/tests/oracle/sky-ibl-dfg-gpu.mjs",
    entry: "runSkyIblDfgGpuOracle",
    description:
      "Production Fc/Total LUT and environment consumer against independent Schlick/Smith BRDF integration."
  }),
  Object.freeze({
    name: "fsr3-shading-pyramid",
    file: "engine/tests/oracle/fsr3-shading-pyramid-gpu.mjs",
    entry: "runFsr3ShadingPyramidGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Production parallel source lanes against frozen serial SDK math: NPOT, jitter, motion, exposure and f32/f16 products."
  }),
  Object.freeze({
    name: "native-raster-triangle-count",
    file: "engine/tests/oracle/view-geometry-packet-gpu.mjs",
    entry: "runViewGeometryPacketGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 11 },
    description:
      "Production indexed packets, both topology profiles, exact counts, mirrored identity and stale-input rejection."
  }),
  Object.freeze({
    name: "fsr3-luma-pyramid",
    file: "engine/tests/oracle/fsr3-luma-pyramid-gpu.mjs",
    entry: "runFsr3LumaPyramidGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Production local multi-mip reduction against a CPU f32 NPOT reference and frozen per-mip GPU fp16/depth/exposure expectations."
  }),
  Object.freeze({
    name: "texture-renderer",
    file: "engine/tests/oracle/texture-renderer-gpu.mjs",
    entry: "runTextureRendererGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "examples/assets/three/rendering-lab/dungeon_warkarma.glb",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    description: "Complete small authored dungeon Renderer, original 25 textures, 1080p.",
    timeoutMs: 1800000
  }),
  Object.freeze({
    name: "texture-encoder-probe",
    file: "engine/tests/oracle/texture-encoder-probe-gpu.mjs",
    entry: "runTextureEncoderProbeGpuOracle",
    requiredFeatures: ["texture-compression-bc", "timestamp-query"],
    allowPrefixes: [".local/texture-design-spark/src/"],
    description:
      "T4.0 isolated pinned external Spark 1K/2K/4K encode cost/quality/output ownership probe; never a production owner.",
    timeoutMs: 300000
  }),
  Object.freeze({
    name: "lighting-product-inspection",
    file: "engine/tests/oracle/lighting-product-inspection-gpu.mjs",
    entry: "runLightingProductInspectionGpuOracle",
    allowPrefixes: ["engine/src/render/assets/"],
    requiredFeatures: ["timestamp-query"],
    description: "Untimed real GPU occupancy, compact ranges and list-length accounting for L3.3.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-dynamics",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingDynamicsGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description: "Targeted retained light parameter updates, add/remove/reorder and independent colored HDR.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-acceptance",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingAcceptanceGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "L3.3 same-workload production local light matrix, low coverage, dynamic publication and independent HDR.",
    timeoutMs: 1800000
  }),
  Object.freeze({
    name: "local-light-native",
    file: "engine/tests/oracle/local-light-native-gpu.mjs",
    entry: "runLocalLightNativeGpuOracle",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    description:
      "L3.2 sole production generator/product/native consumer on real winner/material/Sun/VSM/IBL/AO/Temporal providers.",
    timeoutMs: 240000
  }),
  Object.freeze({
    name: "local-light-cost",
    file: "engine/tests/oracle/local-light-native-gpu.mjs",
    entry: "runLocalLightCostGpuOracle",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    description: "L3.1 alternating same-work DIRECT/SPARSE generator+native Surface 1080p cost.",
    timeoutMs: 900000
  }),
  Object.freeze({
    name: "local-light-work",
    file: "engine/tests/oracle/local-light-work-gpu.mjs",
    entry: "runLocalLightWorkGpuOracle",
    description:
      "L3.1 isolated local-light count/scan/scatter, complete overflow, staged DB abort/retry and independent support coverage.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-support",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingSupportGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "L3.0 actual production HDR support at finite-radius, offscreen, unbounded, huge Spot and near crossings.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-low-coverage",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingLowCoverageGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "L3.0 same 1080p production scene/material/quality at far camera, 0/1/4/8/16/32 raw 120-frame baseline.",
    timeoutMs: 240000
  }),
  Object.freeze({
    name: "lighting-baseline",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingBaselineGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "L3.0 unchanged production Lighting, 1080p, 0..1024 Point/Spot/mixed sparse/overlap, independent HDR and raw timestamps.",
    timeoutMs: 900000
  }),
  Object.freeze({
    name: "lighting-boundaries",
    file: "engine/tests/oracle/lighting-boundaries-gpu.mjs",
    entry: "runLightingBoundariesGpuOracle",
    description: "L3.0 independent boundary expectations evaluated by actual LightDatabase WGSL helpers.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "r030-quadratic-smooth-samples",
    file: "engine/tests/oracle/lighting-boundaries-gpu.mjs",
    entry: "runQuadraticSmoothSampleGpuOracle",
    description: "R0.30 actual finite emitter sampler and exact distance-dependent factor.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "geometry-shadow-view",
    file: "engine/tests/oracle/geometry-shadow-resident-gpu.mjs",
    entry: "runGeometryShadowViewGpuOracle",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Actual Renderer off-camera caster, native alpha, visible receiver HDR and shadow abort/retry.",
    timeoutMs: 180_000
  }),
  Object.freeze({
    name: "native-surface-multi-product-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runNativeSurfaceMultiProductProductionGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    requiredFeatures: ["texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Actual Renderer with two same-revision Products, abort/retry, alpha/Temporal and all-source device recovery.",
    timeoutMs: 240_000
  }),
  Object.freeze({
    name: "native-surface-acceptance",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runNativeSurfaceAcceptanceGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "S3 actual Renderer 1080p high coverage Standard/coat/custom/Unlit, 4/8/32 lights and 1/8/32 native programs, HDR oracle and timings.",
    note: "Generated scene complements authored Showcase image acceptance; renderer negotiates its own complete device profile.",
    timeoutMs: 600000
  }),
  Object.freeze({
    name: "native-surface-product-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runNativeSurfaceProductProductionGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "S2 actual ordinary Scene WASM Product admission, native Visibility/VSM/Surface/Temporal/recovery closure.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "native-surface-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runNativeSurfaceProductionGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "S2 actual Renderer ownership, native instance publication, winner/HDR/Temporal/FSR, update/abort/retry/resize.",
    note: "Renderer negotiates its own device; oracle captures errors on that real production device. This is a correctness closure, not S3 performance acceptance.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "final-pixel-feature-demand",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    entry: "runFinalPixelFeatureDemandGpuOracle",
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      "validation/tools/dungeon-gpu-audit.mjs"
    ],
    description:
      "Actual no-Physical-Sun and capability-projected bounded Renderer demand/domain/retirement closure.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "native-execution-bins",
    file: "engine/tests/oracle/native-execution-bins-gpu.mjs",
    entry: "runNativeExecutionBinsGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "S1 native pixel execution bins, complete tails, capacity and unique-writer coverage.",
    timeoutMs: 60000
  }),
  Object.freeze({
    name: "framegraph-lifecycle",
    file: "engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
    entry: "runFrameGraphLifecycleGpuOracle",
    requiredFeatures: ["timestamp-query"],
    description:
      "A0/A1 production compiled executor, pooled/native lifetime, resize binding and diagnostics WGSL.",
    timeoutMs: 60000,
    note: "Real GPU component chain with independent buffer/diagnostic assertions."
  }),
  Object.freeze({
    name: "frame-timing",
    file: "engine/tests/oracle/frame-timing-gpu.mjs",
    entry: "runFrameTimingGpuOracle",
    requiredFeatures: ["timestamp-query"],
    description:
      "Prepared native timestamp slots, Off/native parity and actual GPU producer/readback assertions.",
    timeoutMs: 60000,
    note: "Production timer components, not a full-frame benchmark."
  }),
  Object.freeze({
    name: "environment-probe",
    file: "tools/gpu-oracle/self-test/environment-probe.mjs",
    url: "/__gpu-oracle/self-test/environment-probe.mjs",
    entry: "runEnvironmentProbe",
    description:
      "Minimal real-GPU smoke test: one compute dispatch, storage-buffer readback, asserted on the CPU.",
    timeoutMs: 60_000,
    note: "Run this first on a new machine or CI runner; it separates harness/driver availability from oracle logic."
  }),
  Object.freeze({
    name: "hzb-conservative",
    file: "engine/tests/oracle/hzb-conservative-gpu.mjs",
    entry: "runConservativeHzbGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Exhaustive rg16float half-boundary reduction plus all 1296 HZB footprint rectangles against buildHzbReference.",
    timeoutMs: 180_000,
    note: "Independent CPU reference; strongest numeric oracle in the repository."
  }),
  Object.freeze({
    name: "geometry-publication-batch",
    file: "engine/tests/oracle/geometry-publication-batch-gpu.mjs",
    entry: "runGeometryPublicationBatchGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Production bounded metadata publication, abort/retry and contiguous/sparse GPU copies."
  }),
  Object.freeze({
    name: "geometry-residency-priority",
    file: "engine/tests/oracle/geometry-residency-priority-gpu.mjs",
    entry: "runGeometryResidencyPriorityGpu",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Projected-error priorities, competing packed atomic updates and actual frozen feedback export."
  }),
  Object.freeze({
    name: "geometry-residency-replacement",
    file: "engine/tests/oracle/geometry-residency-replacement-gpu.mjs",
    entry: "runGeometryResidencyReplacementGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:
      "Real feedback to shared-pool outbid replacement, pending retirement, publication abort and fenced reuse."
  }),
  Object.freeze({
    name: "view-geometry-precull",
    file: "engine/tests/oracle/view-geometry-precull-gpu.mjs",
    entry: "runViewGeometryPrecullGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "Phase 1 pre-cull proof: off-screen VSM caster patch snapshot, 0-dirty-page O(0) shadow bypass, 16,384-instance >97% spatial pre-cull, and incremental GpuScene.patch() group updates."
  }),
  Object.freeze({
    name: "foliage-shading-wind",
    file: "engine/tests/oracle/foliage-shading-wind-gpu.mjs",
    entry: "runFoliageShadingWindGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 180000,
    description:
      "M1 foliage shared foundation proof: Filament 41f996de8f direct/IBL subsurface & zero cave glow, WickedEngine 0c97cfcd dual-frame wind field, 4-consumer displacement sync (including GI 0.0001 depth check), dynamic reversal motion vectors, uncolored root pinning, edge conservative culling, and live material patch."
  }),
  Object.freeze({
    name: "foliage-impostor",
    file: "engine/tests/oracle/foliage-impostor-gpu.mjs",
    entry: "runFoliageImpostorGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 180000,
    description:
      "M2 Octahedral Impostor proof: 360-deg + 45-deg + 80-deg top-down continuity, dynamic sun normal response, reverse-Z parallax frag_depth occlusion, VG <-> Impostor dual-track split & 0-oscillation hysteresis, TemporalSeed motion precision <= 0.25 px, identity sentinel 0xfffffffe, and Hillaire aerial perspective attenuation."
  }),
  Object.freeze({
    name: "foliage-ground-scatter",
    file: "engine/tests/oracle/foliage-ground-scatter-gpu.mjs",
    entry: "runFoliageGroundScatterGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 180000,
    description:
      "M3 Channel B procedural GPU ground-cover proof: V1 GpuScene isolation, world-grid zero-swimming scatter, density mask & steep-slope culling, Voronoi clumping, Filament backlit SSS gain, TemporalSeed dual-frame wind motion precision, and unified VG + Grass + Impostor depth occlusion."
  }),
  Object.freeze({
    name: "bend-sss-contact",
    file: "engine/tests/oracle/bend-sss-contact-gpu.mjs",
    entry: "runBendSssContactGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 180000,
    description:
      "M3 Bend Studio wavefront screen-space contact shadows proof: sub-VSM-texel crisp contact shadows on ground & grass, zero false striations on open sunlit surfaces, zero screen-border artifacts, and off-screen + on-screen sun stability."
  }),
  Object.freeze({
    name: "r219-real-wind-full-gi",
    file: "engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs",
    entry: "runR219WindFullGiGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1","timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 240000,
    description: "Real WPO same scene with soft production Sun/SIGMA and temporal view; GI off/on, real mask and separate ordinary/work capture."
  }),
  Object.freeze({
    name: "r208-real-wind-overlay",
    file: "engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs",
    entry: "runR208RealWindOverlayGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1","timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 240000,
    description: "Real WPO exact current dynamic overlay versus unified ordinary ABBA; independent locked-phase actual receiver/mask comparison."
  }),
  Object.freeze({
    name: "r219-real-wind-gi",
    file: "engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs",
    entry: "runR219WindGiGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1","timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 240000,
    description: "Same real WPO trees GI off/on with actual same-receiver deferred sun mask, original overlay gates, ordinary hardware timing and separate work receipts."
  }),
  Object.freeze({
    name: "vsm-foliage-static-dynamic",
    file: "engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs",
    entry: "runVsmFoliageStaticDynamicGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 180000,
    description:
      "M4 VSM static/dynamic page caching separation + WPO Disable Distance proof: near windy shadows sway while static geometry emits 0 triangles, far windy forest emits 0 dirty pages, and lifecycle transitions stay artifact-free."
  }),
  Object.freeze({
    name: "atmosphere-hillaire",
    file: "engine/tests/oracle/atmosphere-hillaire-gpu.mjs",
    entry: "runAtmosphereHillaireGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "W1 hard gate: Hillaire EGSR 2020 4-LUT vs CPU double-precision reference (4 optical cases), negative controls, day-night continuity, multi-View altitude isolation, and GPU timestamps."
  }),
  Object.freeze({
    name: "volumetric-fog-w2",
    file: "engine/tests/oracle/volumetric-fog-w2-gpu.mjs",
    entry: "runVolumetricFogW2GpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "W2 hard gate: Three-segment unified fog (Froxel Beer-Lambert <2%, 300m seam zero double-counting, VSM light shafts, dual-layer analytic + dy=0 stability, local volumes + local lights, GlobalWindField gust/advection, LightShafts + 0-VRAM idle, dual-View isolation, GPU timestamps)."
  }),
  Object.freeze({
    name: "volumetric-clouds-w3",
    file: "engine/tests/oracle/volumetric-clouds-w3-gpu.mjs",
    entry: "runVolumetricCloudsW3GpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/textures/", "engine/.test-dist/render/assets/textures/"],
    timeoutMs: 180000,
    description:
      "W3-R hard gate: real GPUQuerySet(timestamp) per-pass timing (Bake/BSM/Raymarch/TemporalResolve), 3-tier distinct VRAM + A5 0-B idle, WickedEngine+sebh noise tiling, 4-octave energy-conserving MS, 2-Cascade 3-channel BSM + FogView cloud-gap contrast, HZB early-out speedup, 12-frame rapid camera rotation Catmull-Rom + 3x3 variance clipping, Cirrus, moonlight, and W6 lightning slot."
  }),
  Object.freeze({
    name: "weather-cycle-w4",
    file: "engine/tests/oracle/weather-cycle-w4-gpu.mjs",
    entry: "runWeatherCycleW4GpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "W4 hard gate: combined Phase 1 1080p real GPUQuerySet(timestamp) benchmark (Atmosphere+Fog+Clouds+BSM+LightShafts <= 3.0 ms), Scene.weather + real GpuRadiometryPass 24h auto-exposure convergence, A1 steady-state 0 LUT rebuilds, and A5 0 B VRAM release."
  }),
  Object.freeze({
    name: "precipitation-w5",
    file: "engine/tests/oracle/precipitation-w5-gpu.mjs",
    entry: "runPrecipitationW5GpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      ".local/assets/sponza/",
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 300000,
    description:
      "W5 hard gate: 512x512 PrecipitationOcclusionMap on procedural Mesh pavilion + streamed VG Sponza (0% indoor particle survival rate), 100 m continuous camera travel, Post-FSR3 0.7x full-res rain/snow & soft depth occlusion, real GPUQuerySet(timestamp) budgets (steady 0.00 ms / redraw <= 0.25 ms / balanced 32k <= 0.55 ms), and A5 0 B VRAM release."
  }),
  Object.freeze({
    name: "surface-weather-w7",
    file: "engine/tests/oracle/surface-weather-w7-gpu.mjs",
    entry: "runSurfaceWeatherW7GpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 240000,
    description:
      "W7 hard gate: Zero-PSO Lagarde porous wetness darkening + SSSR real-time reflection jump, procedural 2-layer raindrop ripples with >30 m anti-aliasing fadeout, indoor roof dry/zero-snow isolation + vertical wall zero-snow + weatherResponse=false shield bit, real GPUQuerySet(timestamp) @ 1920x1080 (dry <= 0.03 ms, active <= 0.15 ms), and A5 0 B release."
  }),
  Object.freeze({
    name: "lightning-w6",
    file: "engine/tests/oracle/lightning-w6-gpu.mjs",
    entry: "runLightningW6GpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 240000,
    description:
      "W6 hard gate: 4-way thunderstorm lightning (CloudView intra-cloud point light + FogView/height_fog flash + sky/IBL flash + Post-FSR3 1.0x forked bolt with Reverse-Z foreground occlusion), Anchor A7 GpuRadiometryPass anti-blackout contrast (< 2% drop protected vs > 10% drop unprotected), 1080p real GPU timestamp budget (<= 0.15 ms), and A5 0 Pass / 0 B silent release."
  }),
  Object.freeze({
    name: "local-vsm",
    file: "engine/tests/oracle/local-vsm-gpu.mjs",
    entry: "runLocalVsmGpuOracle",
    requiredFeatures: ["timestamp-query", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      ".local/extreme-web-asset/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 240000,
    description:
      "LV1 hard gate: Scheme A Local Light VSM (PointLight 6-face cube + SpotLight 1-face perspective sharing VsmResources.atlasDepth), umbra darkening & +X/+Z cube seam continuity, 100% static page cache hit rate (0 dirty pages / 0 draw items), partial dynamic light invalidation, A5 0 B idle release, and 1080p real GPUQuerySet(timestamp) steady (<= 0.35 ms) & dynamic (<= 1.40 ms) budgets."
  }),
  Object.freeze({
    name: "post-process-l0-l1",
    file: "engine/tests/oracle/post-process-l0-l1-gpu.mjs",
    entry: "runPostProcessL0L1GpuOracle",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "PP1 hard gate: L0 Uber SurfacePresentPass (CA, anti-double-sharpening RCAS, Scatter Bloom + Lens Dirt, cos^4 Vignette, 32^3 LUT + AgX + .cube tetrahedral bake, Film Grain, Blue-Noise Triangular-PDF Dithering) and L1 Jimenez 2014 13-tap Karis-averaged anti-flicker Bloom + optical bokeh Lens Flare (default 0 starbursts), 1080p GPU timestamp budgets (Uber Present <= 0.35 ms, Bloom <= 0.32 ms, Bloom+Flare <= 0.48 ms), and A5 0 Pass / 0 B idle."
  }),
  Object.freeze({
    name: "post-process-l3",
    file: "engine/tests/oracle/post-process-l3-gpu.mjs",
    entry: "runPostProcessL3GpuOracle",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "PP2 hard gate: L3 Multi-Light BendSSS Contact Shadows (Directional Sun + Top 4 Hero Local Lights, smooth distance fade) and L3 UE5 64x36x32 3D Bilateral Grid Local Exposure & Clarity (400:1 doorway lift/compress, zero haloing, zero-copy Present fusion), A5 0 Pass / 0 B idle, and 1080p GPU timestamp budgets."
  }),
  Object.freeze({
    name: "post-process-l2",
    file: "engine/tests/oracle/post-process-l2-gpu.mjs",
    entry: "runPostProcessL2GpuOracle",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "PP3 hard gate: Post-FSR3 L2 UE5 Diaphragm DoF (thin-lens CoC, >=48 dB in-focus PSNR, <1% background bleed into sharp foreground, natural near bleed, 6-blade hexagonal bokeh) and L2 McGuire 2012/2014 Velocity Motion Blur (reusing NativeTemporalSeed, zero background bleed onto static pillar, static tile early-out), A5 0 Pass / 0 B idle, and 1080p GPU timestamp budgets."
  }),
  Object.freeze({
    name: "2b-depth-equal-parity",
    file: "engine/tests/oracle/2b-depth-equal-parity-gpu.mjs",
    entry: "runScheme2BDepthEqualParityGpu",
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/"
    ],
    timeoutMs: 120000,
    description:
      "Wave 2.5 hard gate: Scheme 2B hybrid HW Large-Tri MRT + Micro-Tri VisBuffer depth-equal parity (0 missing pixels across Fast/Extended/AlphaMask/DoubleSided/Wind/MicroTri/Unlit), <=24 MRT classes, and all-large-tri auto-skip."
  }),
  Object.freeze({
    name: "hw-vt-feedback-parity",
    file: "engine/tests/oracle/hw-vt-feedback-parity-gpu.mjs",
    entry: "runHwVtFeedbackParityGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc"],
    allowPrefixes: [
      "engine/src/assets/web-cook/wasm/vendor/",
      "engine/src/assets/codec/vendor/",
      "engine/src/render/assets/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "V2-W1 hard gate: 1/8-resolution UAV-free HW VT Feedback prim!=0 multi-triangle page/mip precision, fold_hw_feedback used fallback protection, 0-micro-tri auto-skip, and 60-frame steady-state 0 evictions / 0 ImageTextureTranscoder."
  }),
  Object.freeze({
    name: "reflection-hit-rank",
    file: "engine/tests/oracle/reflection-queue-addresses-gpu.mjs",
    entry: "runReflectionHitRankGpu",
    timeoutMs: 40000,
    description: "Production reflection DirectEval rank invariance for both lobes."
  }),
  Object.freeze({
    name: "reflection-queue-addresses",
    file: "engine/tests/oracle/reflection-queue-addresses-gpu.mjs",
    entry: "runReflectionQueueAddressesGpu",
    timeoutMs: 40000,
    description: "Real indirect batches, zero and partial tails, and full-width ray identity."
  }),
  Object.freeze({
    name: "glass-interface-sources",
    file: "engine/tests/oracle/glass-interface-sources-gpu.mjs",
    entry: "runGlassInterfaceSourcesGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 40000,
    description: "Zero source, uniform radiance and sun-only glass transport with a lossless sheet control."
  }),
  Object.freeze({
    name: "r030-glass-authored-source",
    file: "engine/tests/oracle/r030-glass-authored-source-gpu.mjs",
    entry: "runR030GlassAuthoredSourceGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 120000,
    description: "Actual Core8 glass true ray authored source handoff (R0 input, not full integral)."
  }),
  Object.freeze({
    name: "glass-hit-identity",
    file: "engine/tests/oracle/glass-hit-identity-gpu.mjs",
    entry: "runGlassHitIdentityGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 40000,
    description: "Core8 glass traversal, full hit identity, truncation and post-hit record validation."
  }),
  Object.freeze({
    name: "core8-frozen-meta",
    file: "engine/tests/oracle/core8-frozen-meta-gpu.mjs",
    entry: "runCore8FrozenMetaGpu",
    timeoutMs: 40000,
    description: "Three Core8 consumers sharing a submission, different buffer identities and orders."
  }),
  Object.freeze({
    name: "micro-ntc-tail",
    file: "engine/tests/oracle/card-g-surface-closure-vt-gpu.mjs",
    entry: "runMicroNtcTailGpuOracle",
    allowPrefixes: ["tools/diagnostics/detectors/", "engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 85000,
    description: "Single odd-width MicroNTC tile: portable and subgroup devices, decoded PBR planes."
  }),
  Object.freeze({
    name: "oprc-no-bc",
    file: "engine/tests/oracle/image-texture-residency-gpu.mjs",
    entry: "runOprcNoBcGpu",
    allowPrefixes: ["engine/tools/extreme-web-asset/packed-source.mjs", "engine/tools/image-payload-index.mjs"],
    timeoutMs: 50000,
    description: "Grouped procedural color, normal and data pages on BC and portable destinations."
  }),
  Object.freeze({
    name: "virtual-texture-no-bc",
    file: "engine/tests/oracle/image-texture-residency-gpu.mjs",
    entry: "runVirtualTextureNoBcGpu",
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/", "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"],
    timeoutMs: 70000,
    description: "BC and no-BC texture sampling through real VT tail, primary feedback and query feedback."
  }),
  Object.freeze({
    name: "resident-texture-no-bc",
    file: "engine/tests/oracle/image-texture-residency-gpu.mjs",
    entry: "runResidentTextureNoBcGpu",
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/", "engine/tools/extreme-web-asset/packed-source.mjs",
      "engine/tools/image-payload-index.mjs"],
    timeoutMs: 55000,
    description: "Identical color, normal and scalar resident mip products on BC and no-BC devices."
  }),
  Object.freeze({
    name: "portable-bc-decode",
    file: "engine/tests/oracle/portable-bc-decode-gpu.mjs",
    entry: "runPortableBcDecodeGpu",
    requiredFeatures: ["texture-compression-bc"],
    timeoutMs: 40000,
    description: "Portable BC4/5/7 decoding against hardware texture samples for identical blocks."
  }),
  Object.freeze({
    name: "mit-gpu-bc-encoder",
    file: "engine/tests/oracle/mit-gpu-bc-encoder-gpu.mjs",
    entry: "runMitGpuBcEncoderOracle",
    requiredFeatures: ["texture-compression-bc"],
    timeoutMs: 120000,
    description:
      "MIT WebGPU BC7 (DirectXTex all-8-mode) + BC5/BC4 (Godot Betsy) + Super-Tile recordRegions + NPOT runtime mips PSNR and validation oracle."
  }),
  Object.freeze({
    name: "composite-taps",
    file: "engine/tests/oracle/separate-translucency-gpu.mjs",
    entry: "runCompositeTapGpu",
    timeoutMs: 80000,
    allowPrefixes: ["engine/src/render/assets/"],
    description: "K13: separate blue marker follows TAA and precedes precipitation; no staged bytes after disarming."
  }),
  Object.freeze({
    name: "separate-translucency",
    file: "engine/tests/oracle/separate-translucency-gpu.mjs",
    entry: "runSeparateTranslucencyGpu",
    timeoutMs: 120000,
    description:
      "Wave 5.3 hard gate: Post-TSR Single-Pass Separate Translucency (0 B OIT, inline temporal classify unlocked, <=1/255 moving-glass vacated-background diff, 1.00x and 0.67x depth clipping & double-sided front->back self-sorting)."
  }),
  Object.freeze({
    name: "separate-translucency-vsm",
    file: "engine/tests/oracle/separate-translucency-vsm-gpu.mjs",
    entry: "runSeparateTranslucencyVsmGpu",
    timeoutMs: 120000,
    description:
      "Regression gate (2026-12-10 parity baseline P1-4): with the directional VSM active, the selection-only VSM transparent receiver demand must not leave Separate Translucency forward packets unrouted (alpha glass visible)."
  }),
  Object.freeze({
    name: "card-h2-v2-ultra-shadows",
    file: "engine/tests/oracle/card-h2-v2-ultra-shadows-gpu.mjs",
    entry: "runCardH2V2UltraShadowsGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description:
      "Card H2 (V2-H2-Ultra Shadow Endgame) hard gate: VSM 2.0 single pool, hybrid sun shadow + SIGMA-Pyramid (BendSSS retired), Heitz GGX VNDF split-lobe MegaLightsV2 (ReSTIR Mode B & 158 deg pinhole retired), generic transparent Beer-Lambert RGB tinted shadows, and 64x36x32 SharedShadowVolume (1.125 MiB / 0 B off)."
  }),
  Object.freeze({
    name: "card-i-m6-media-glass",
    file: "engine/tests/oracle/card-i-m6-media-glass-gpu.mjs",
    entry: "runCardIM6MediaGlassGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description:
      "Card I/M6 hard gate: W2 LightShafts retirement (0 B under Froxel), W3 sealed indoor Froxel GI/SDF coupling (0 outdoor sky leak + wall-blocked local light), arbitrary-triangle-mesh SolidGlass dual-interface refraction + Beer-Lambert (0 B off), arbitrary-triangle-mesh refractive caustics (0 B off), and capture-only term_media/term_transmission."
  }),
  Object.freeze({
    name: "card-h-m7-hybrid-reflections",
    file: "engine/tests/oracle/card-h-m7-hybrid-reflections-gpu.mjs",
    entry: "runCardHM7HybridReflectionsGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description:
      "Card H/M7 hard gate: 4-scope decoupled HybridReflectionsRuntime (64-Bin ClassifyBinSort -> TraceGeometry HiZ/CWBVH-8/SDF -> ShadeHits -> Denoise), Split-Regime Dual-Lobe Clearcoat (broad base octFiltered + sparse dual-sharp secondary base), static-camera moving reflected object R9 virtual motion & zero ghosting, convex chrome sphere off-screen CWBVH-8 reflection, and 0 Pass / 0 B off-state."
  }),
  Object.freeze({
    name: "k-cal0-stream",
    file: "engine/tests/oracle/k-cal0-stream-gpu.mjs",
    entry: "runKCal0StreamGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxBufferSize: 134_217_728, maxStorageBufferBindingSize: 134_217_728 },
    allowPrefixes: [],
    timeoutMs: 120000,
    description:
      "M0 K-CAL0 empirical hardware Roofline calibration: STREAM Copy (128 MiB) & Triad (144 MiB) sustained WebGPU DRAM bandwidth, FP32 FMA throughput, and SFU/pipe_xu throughput with unquantized timestamp verification."
  }),
  Object.freeze({
    name: "reflection-hit-material-smoke",
    file: "engine/tests/oracle/p1-refl-hit-light-gpu.mjs",
    entry: "runReflectionHitMaterialSmokeGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 65000,
    description: "Production reflection hit materials on textured and transformed off-screen geometry."
  }),
  Object.freeze({
    name: "transport-static-reflection-estimator",
    file: "engine/tests/oracle/p1-refl-hit-light-gpu.mjs",
    entry: "runStaticReflectionEstimatorGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 180000,
    description: "Current actual rough specular mixed endpoint own-sample estimates with real source qualification and motion invalidation."
  }),
  Object.freeze({
    name: "p1-refl-hit-light",
    file: "engine/tests/oracle/p1-refl-hit-light-gpu.mjs",
    entry: "runP1ReflHitLightGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", ".local/extreme-web-asset/"],
    timeoutMs: 240000,
    description:
      "V2 P1 Reflection Hit Lighting hard gate: (1) deterministic 52-ray analytical grid zero-wrong-primitive across textured checkerboard, Morton-subdivided rotated/scaled sphere, negatively-scaled box & dynamic moving box; (2) primary vs secondary linear HDR lobe parity across matte diffuse, glossy gold metal, dual-lobe OpenPBR clearcoat, unclamped HDR emissive & CWBVH-8 sun shadow; (3) sealed lightless dark-room dynamic hit strictly 0.0 radiance; (4) 3-bar window-frame 1D contour contrast & zero SHaRC cell-grid ripple."
  }),
  Object.freeze({
    name: "sparse-closure-k04",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04GpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/extreme-web-asset/"
    ],
    timeoutMs: 180000,
    description:
      "R0.19 K04 first-frame lossless sparse closure pool gate: closed 0 B tax, 0 B Slab 2 when absent, 100% Slab 1 + Slab 2 + multi-bin mixed + HW/SW merge dense per-pixel parity, >65,535 tile list 2D indirect dispatch bounds, and production Renderer Frame-1 full-screen extended coverage."
  }),
  Object.freeze({
    name: "sparse-closure-k04-reflection-input",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04ReflectionInputGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 90000,
    description: "R0.27 production first-frame SSSR input coverage for a full-screen authored coat."
  }),
  Object.freeze({
    name: "sparse-closure-k04-half-gi-input",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04HalfGiInputGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 90000,
    description: "R0.27 first-frame Half-GI and environment dispatch with complete production SSSR coat input."
  }),
  Object.freeze({
    name: "sparse-closure-k04-megalights-wave",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04MegaLightsWaveGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description: "R0.27 production MegaLights routing and same-frame sparse closure spill execution."
  }),
  Object.freeze({
    name: "sparse-closure-k04-megalights-dense-parity",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04MegaLightsDenseParityGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description: "R0.27 sparse MegaLights spill versus dense closure same-input pixel parity."
  }),
  Object.freeze({
    name: "sparse-closure-k04-closure-dense-parity",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04ClosureDenseParityGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description: "R0.27 Direct local light parity for sparse and dense anisotropic closures."
  }),
  Object.freeze({
    name: "sparse-closure-k04-megalights-aniso",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04MegaLightsAnisoGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description: "R0.27 MegaLights second-frame parity with anisotropic Slab 2 and spill."
  }),
  Object.freeze({
    name: "sparse-closure-k04-mixed-coat",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04MixedCoatGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description: "R0.27 sparse and dense parity for about 1% coat coverage in Direct and MegaLights."
  }),
  Object.freeze({
    name: "sparse-closure-k04-water-coat",
    file: "engine/tests/oracle/sparse-closure-k04-gpu.mjs",
    entry: "runSparseClosureK04WaterCoatGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "tools/diagnostics/detectors/",
      "engine/src/render/assets/",
      "engine/.test-dist/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description: "R0.27 RT2-only water film in both local light routes with no Slab allocation."
  }),
  Object.freeze({
    name:"r218-solar-first-exposure",
    file:"engine/tests/oracle/r218-solar-first-exposure-gpu.mjs",
    entry:"runR218SolarFirstExposureGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:180000,
    description:"Actual event F0 and same sampled reset F0 with raw RGB, ID/depth, N_eff and production deferred solar terms."
  }),
  Object.freeze({
    name:"r218-same-slot-optics-gi",
    file:"engine/tests/oracle/r218-solar-first-exposure-gpu.mjs",
    entry:"runR218SameSlotOpticsGiGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:180000,
    description:"Same-slot optical value publication on first accepted frame with actual GI and Native MASK coverage demands."
  }),
  Object.freeze({
    name:"r218-continuous-optics-gi",
    file:"engine/tests/oracle/r218-solar-first-exposure-gpu.mjs",
    entry:"runR218ContinuousOpticsGiGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:180000,
    description:"Continuous actual same-slot optical values at each proposed ordinary frame with actual GI and Native MASK coverage demands."
  }),
  Object.freeze({
    name:"r216-solar-pixel-certificate",
    file:"engine/tests/oracle/r216-solar-pixel-certificate-gpu.mjs",
    entry:"runR216SolarPixelCertificateGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:180000,
    description:"Real per-pixel solar certificate decisions, mixed UNKNOWN tiles, independent analytic geometry and fixed-phase forced differential."
  }),
  Object.freeze({
    name:"r215-real-vsm-taps",
    file:"engine/tests/oracle/r215-real-vsm-taps-gpu.mjs",
    entry:"runR215RealVsmTapsGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    requiredFeatures:["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:180000,
    description:"Real renderer page boundary thin caster, constrained dirty budget, last-caster removal and WPO atlas tap changes."
  }),
  Object.freeze({
    name: "r215-vsm-tap-qualification",
    file: "engine/tests/oracle/r215-vsm-tap-qualification-gpu.mjs",
    entry: "runR215VsmTapQualificationGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    timeoutMs:60000,
    description: "Actual published fine/coarse/adjacent atlas depth taps and lean/full SMRT qualification, including missing and empty-filter debt."
  }),
  Object.freeze({
    name: "r214-gi-alpha-replay",
    file: "engine/tests/oracle/r214-gi-alpha-replay-gpu.mjs",
    entry: "runR214GiAlphaReplayGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual GI world and screen probe sparse Native alpha replay through a perforated canopy."
  }),
  Object.freeze({
    name: "r030-directional-material",
    file: "engine/tests/oracle/r030-directional-material-gpu.mjs",
    entry: "runR030DirectionalMaterialGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual GI world and screen probe sparse Native alpha replay through a perforated canopy."
  }),
  Object.freeze({
    name: "r030-authored-sky-input",
    file: "engine/tests/oracle/r030-authored-sky-input-gpu.mjs",
    entry: "runR030AuthoredSkyInputGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual source Blender authored directional material, real Native/world hit and cache qualification; no direct-integral claim"
  }),
  Object.freeze({
    name: "r112-first-optical-gi-fade",
    file: "engine/tests/oracle/r214-gi-alpha-replay-gpu.mjs",
    entry: "runR112FirstOpticalGiFadeGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual GI world and screen probe sparse Native alpha replay through a perforated canopy."
  }),
  Object.freeze({
    name: "r214-secondary-alpha",
    file: "engine/tests/oracle/r214-secondary-alpha-gpu.mjs",
    entry: "runR214SecondaryAlphaGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual off-screen mirror L2/L3 Native alpha replay through two MASK layers."
  }),
  Object.freeze({
    name: "r214-reflection-alpha",
    file: "engine/tests/oracle/r214-reflection-alpha-gpu.mjs",
    entry: "runR214ReflectionAlphaGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual off-screen reflection MASK Native hit identity and paired direct visibility, GI off."
  }),
  Object.freeze({
    name:"fog-sparse-world-joint",
    file:"engine/tests/oracle/fog-sparse-world-joint-gpu.mjs",
    entry:"runFogSparseWorldJointGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    description:"Actual world fog gray event and joint physical Air source, conditional escape."
  }),
  Object.freeze({
    name: "fog-directional-incident",
    file: "engine/tests/oracle/fog-directional-incident-gpu.mjs",
    entry: "runFogDirectionalIncidentGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Actual fog source event and directional consumer, colored point, divider, HG and camera comparison."
  }),
  Object.freeze({
    name: "reflection-alpha-empty-gate",
    file: "engine/tests/oracle/r214-reflection-alpha-gpu.mjs",
    entry: "runReflectionAlphaGateGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual fixed-phase A/A/B reflection alpha, nonempty and empty chunks, precise raw route."
  }),
  Object.freeze({
    name: "r030-directional-reflection",
    file: "engine/tests/oracle/r030-directional-reflection-gpu.mjs",
    entry: "runR030DirectionalReflectionGpu",
    requiredLimits: {maxStorageBuffersPerShaderStage:16},
    requiredFeatures: ["texture-compression-bc","texture-formats-tier1"],
    allowPrefixes: ["engine/src/render/assets/","engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 150000,
    description: "Actual off-screen reflection MASK Native hit identity and paired direct visibility, GI off."
  }),
  Object.freeze({
    name: "r030-lone-monk-sky",
    file: "engine/tests/oracle/r030-lone-monk-sky-gpu.mjs",
    entry: "runR030LoneMonkSkyGpu",
    timeoutMs: 60000,
    description: "Lone Monk actual Hillaire LUT and GI sky radiance finite directional differential witness (not equivalence)."
  }),

  Object.freeze({
    name: "r209-overlay-quota",
    file: "engine/tests/oracle/r209-overlay-quota-gpu.mjs",
    entry: "runR209OverlayQuotaGpu",
    timeoutMs: 30000,
    description: "Local VSM production overlay prepare legal quota+1 qualification negative control."
  }),
  Object.freeze({
    name: "r107-omm-sidecar",
    file: "engine/tests/oracle/r107-omm-sidecar-gpu.mjs",
    entry: "runR107OmmSidecarGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/",
      ".local/validation/R1.07/"
    ],
    timeoutMs: 180000,
    description:
      "R1.07 K06 + cooked-release Lab oracle: real sw-omm-n3 sidecar Wave-0 transparent skip & Unknown exact Native coverage fallback across multi-meshlet CLOD, KHR_texture_transform, UV1, address modes, mirrored handedness, wrong-generation rejection, and browser V7-not-sidecar negative controls."
  }),
  Object.freeze({
    name: "r108-foliage-coverage",
    file: "engine/tests/oracle/r108-foliage-coverage-gpu.mjs",
    entry: "runR108FoliageCoverageGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description:
      "R1.08 foliage coverage & occlusion parity oracle: real BC7 GPU mip coverage calibration (1/0/0/0 single-leaf, sparse twigs, lacy/dense crowns, baked AlphaTested tree), receding mip_lod [0.4..3.25] crossing 2.5 with backlit transmission & occluded cave negative control, and main-view + Impostor VSM shadow cutoff synchronization (0.25/0.45/0.75)."
  }),
  Object.freeze({
    name: "r110-runtime-submissions",
    file: "engine/tests/oracle/r110-runtime-submissions-gpu.mjs",
    entry: "runR110RuntimeSubmissionsGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description:
      "R1.10 runtime submission unification Lab: same-frame atlas grow (4->8) + 8 distinct-color BC7 layers in 1 coordinator submit with delayed-fence retirement safety, zero cross-layer bleed, GpuRadiometryPass OFF (0 copy/map) vs frame-tail ring ON (0 extra submits) vs standalone debug-readback, and standalone 4-layer BC7 tool batch in 1 submit."
  }),
  Object.freeze({
    name: "r201-world-scene-query",
    file: "engine/tests/oracle/r201-world-scene-query-gpu.mjs",
    entry: "runR201WorldSceneQueryGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    allowPrefixes: [
      "engine/src/render/assets/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 120000,
    description:
      "R2.01 unified WorldSceneQuery Lab: zero-consumer 0 B negative control, same 64-ray dump bit-exact across GI ON -> GI OFF toggle with zero BVH rebuild, glass & reflections reachable with GI OFF, geometry/page swap epoch alignment, and missing-asset/unready query never forging escape across Core8/inline/shadow."
  }),
  Object.freeze({
    name:"r202-addressed-triangle",
    file:"engine/tests/oracle/r202-finite-stack-closest-hit-gpu.mjs",
    entry:"runR202AddressedTriangleGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:65000,
    description:"Actual merged source triangle addressed directly with canonical F32 watertight raw comparison; no BVH operation on qualified rays."
  }),
  Object.freeze({
    name:"r202-canonical-inline-source",
    file:"engine/tests/oracle/r202-finite-stack-closest-hit-gpu.mjs",
    entry:"runR202CanonicalInlineSourceGpu",
    requiredLimits:{maxStorageBuffersPerShaderStage:16},
    allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs:65000,
    description:"Single actual current watertight raw Core8 vs standalone source fact comparison; finite domain, source tie, F32 bary and invalid controls."
  }),
  Object.freeze({
    name: "r202-finite-stack-closest-hit",
    file: "engine/tests/oracle/r202-finite-stack-closest-hit-gpu.mjs",
    entry: "runR202FiniteStackClosestHitGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:
      "R2.02 K08 finite-stack closest-hit Lab: forced narrow stack (depth 1/2), near surface in later page behind overlapping decoys, multi-wave QueryHeader conservation, overflow negative controls, and inline :3139 / Core8 / shadow truncation checks."
  }),
  Object.freeze({
    name: "r203-cold-page-isolation",
    file: "engine/tests/oracle/r203-cold-page-isolation-gpu.mjs",
    entry: "runR203ColdPageIsolationGpu",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 180000,
    description:
      "R2.03 Gate X K08 Lab: same 16,384-ray dump across 0%/10%/50%/100% cold ratios comparing permanent hot 36 B/tri cache (H) vs unified V5 direct-bank (U) vs off-page cold batch decode + cold continuation (C) with hardware GPU timestamps, serial ABBA, A/A noise bound, and exact arena peak bytes."
  }),
  Object.freeze({
    name: "self-test-wrong-kernel",
    file: "tools/gpu-oracle/self-test/hzb-conservative-wrong-kernel.mjs",
    url: "/__gpu-oracle/self-test/hzb-conservative-wrong-kernel.mjs",
    entry: "runWrongKernelHzbOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Negative control: the HZB reduction oracle with a deliberately non-conservative GPU kernel.",
    timeoutMs: 180_000,
    negativeControl: true,
    note: "Must FAIL. Proves the harness propagates failures produced by real GPU output. Never a production oracle."
  })
];

export const oracles = Object.freeze(
  entries.map((entry) => Object.freeze({ url: `/${entry.file}`, ...entry }))
);

export function findOracle(name) {
  return oracles.find((oracle) => oracle.name === name) ?? null;
}
