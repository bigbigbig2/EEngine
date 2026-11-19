// Registry of real-GPU oracles.
//
// Adding oracle #4 is one entry here plus its module; the CLI, the host page and
// the static server need no new code. Fields:
//   name         CLI selector
//   file         repository-relative path on disk (existence preflight + reports)
//   url          origin-relative URL the browser imports
//   entry        exported function called as entry(device)
//   allowPrefixes extra static-server prefixes this oracle additionally needs
//   note         provenance, or the exact observed blocker, shown in reports

export const oracles = Object.freeze([
  Object.freeze({
    name: "gi-v3-sponza",
    file: "engine/tests/oracle/gi-v3-sponza-gpu.mjs",
    url: "/engine/tests/oracle/gi-v3-sponza-gpu.mjs",
    entry: "runGiV3SponzaGpu",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: [".local/assets/sponza/", ".local/extreme-web-asset/", "engine/src/render/assets/"],
    timeoutMs: 900000,
    description: "Real Sponza visibility/depth, isolated GI V3 world and 1080p View replay with camera turn and return."
  }),
  Object.freeze({name:"gi-v3-screen",file:"engine/tests/oracle/gi-v3-screen-gpu.mjs",url:"/engine/tests/oracle/gi-v3-screen-gpu.mjs",entry:"runGiV3ScreenGpu",requiredFeatures:["texture-formats-tier1","timestamp-query"],requiredLimits:{maxStorageBuffersPerShaderStage:16},allowPrefixes:["engine/src/assets/web-cook/wasm/vendor/","engine/src/render/assets/"],description:"GI V3 M5 screen/Native isolated closure."}),
  Object.freeze({ name: "gi-v3-radiance", file: "engine/tests/oracle/gi-v3-radiance-gpu.mjs", url: "/engine/tests/oracle/gi-v3-radiance-gpu.mjs", entry: "runGiV3RadianceGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, requiredFeatures: ["timestamp-query"], allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"], description: "GI V3 M4 surface radiance, strict Jacobi and captured lighting lifecycle." }),
  Object.freeze({ name: "gi-v3-query", file: "engine/tests/oracle/gi-v3-query-gpu.mjs", url: "/engine/tests/oracle/gi-v3-query-gpu.mjs", entry: "runGiV3QueryGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, requiredFeatures: ["timestamp-query"], allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"], description: "GI V3 M3 occupancy, conservative distance and complete ordered GPU query." }),
  Object.freeze({ name: "gi-v3-voxel", file: "engine/tests/oracle/gi-v3-voxel-gpu.mjs", url: "/engine/tests/oracle/gi-v3-voxel-gpu.mjs", entry: "runGiV3VoxelGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"], description: "GI V3 M2 real VG coverage and surface attachment candidate." }),
  Object.freeze({ name: "gi-v3-world", file: "engine/tests/oracle/gi-v3-world-gpu.mjs",
    url: "/engine/tests/oracle/gi-v3-world-gpu.mjs", entry: "runGiV3WorldGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "GI V3 M1: real Product local coverage, complete assignment, capacity rejection and Scene transaction." }),
  Object.freeze({
    name: "gi-v3-planning",
    file: "engine/tests/oracle/gi-v3-planning-gpu.mjs",
    url: "/engine/tests/oracle/gi-v3-planning-gpu.mjs",
    entry: "runGiV3PlanningGpu",
    description: "GI V3 M0: conservative scalar distance bound, 128-lane workgroup and complete allocation admission; no production renderer claim."
  }),
  Object.freeze({
    name: "m2-surface-directional-vt",
    file: "engine/tests/oracle/m2-surface-directional-vt-gpu.mjs",
    url: "/engine/tests/oracle/m2-surface-directional-vt-gpu.mjs",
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
    name: "m3-virtual-geometry-culling",
    file: "engine/tests/oracle/m3-virtual-geometry-culling-gpu.mjs",
    url: "/engine/tests/oracle/m3-virtual-geometry-culling-gpu.mjs",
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
    url: "/engine/tests/oracle/m1-native-taa-post-sky-gpu.mjs",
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
    url: "/engine/tests/oracle/pine-forest-material-release-gpu.mjs", entry: "runPineForestMaterialReleaseUnshadowedGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: [".local/pine-forest/cooked-material-pilot-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "Existing Cooked bark, roots and fir materials through the native renderer; shadows and advanced effects disabled." }),
  Object.freeze({ name: "pine-forest-material-release", file: "engine/tests/oracle/pine-forest-material-release-gpu.mjs",
    url: "/engine/tests/oracle/pine-forest-material-release-gpu.mjs", entry: "runPineForestMaterialReleaseGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: [".local/pine-forest/cooked-material-pilot-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "Three real forest prototypes from cooked Scene Release, custom material graphs and 11 Image6 products through native renderer." }),
  Object.freeze({ name: "pine-needle-renderer", file: "engine/tests/oracle/pine-needle-renderer-gpu.mjs",
    url: "/engine/tests/oracle/pine-needle-renderer-gpu.mjs", entry: "runPineNeedleRendererGpu",
    requiredFeatures: ["texture-compression-bc", "float32-blendable", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, timeoutMs: 240000,
    allowPrefixes: ["tools/pine-forest-pipeline/", ".local/pine-needle-native-v2/", ".local/extreme-web-asset/", "engine/src/assets/web-cook/wasm/vendor/", "engine/src/render/assets/"],
    description: "4312-triangle real pine twig + native 4K BC products through actual NativeVisibility/NativeSurface, near and backlit." }),
  Object.freeze({ name: "pine-material", file: "engine/tests/oracle/pine-material-gpu.mjs",
    url: "/engine/tests/oracle/pine-material-gpu.mjs", entry: "runPineMaterialGpu",
    allowPrefixes: ["tools/pine-forest-pipeline/", ".local/pine-material-pilot/"],
    description: "Actual pine_twig image probes through native independent transmission and direct BRDF; separate exact coverage." }),
  Object.freeze({ name: "weather-n4", file: "engine/tests/oracle/weather-n4-gpu.mjs", url: "/engine/tests/oracle/weather-n4-gpu.mjs", entry: "runWeatherN4Gpu", requiredFeatures: ["texture-formats-tier1"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Camera joint RGB prefix against homogeneous analytic transport and no-heavy-Resolve ownership." }),
  Object.freeze({ name: "vsm-n3", file: "engine/tests/oracle/vsm-n3-gpu.mjs", url: "/engine/tests/oracle/vsm-n3-gpu.mjs", entry: "runVsmN3GpuOracle", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Fused/standalone demand, bounded phase reuse/reset/abort, PCSS support and selected-dirty hierarchy." }),
  Object.freeze({ name: "vsm-resident-raster", file: "engine/tests/oracle/vsm-geometry-fixture.mjs", url: "/engine/tests/oracle/vsm-geometry-fixture.mjs", entry: "runVsmGeometryFixture", requiredFeatures: ["clip-distances"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Resident source/page raster on both clip profiles, candidate rejection, MASK gradients, complete chunks, zero dirty and abort/retry." }),
  Object.freeze({ name: "vsm-resident-raster-timing", file: "engine/tests/oracle/vsm-geometry-fixture.mjs", url: "/engine/tests/oracle/vsm-geometry-fixture.mjs", entry: "runVsmRasterTimingGpu", requiredFeatures: ["clip-distances", "timestamp-query"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Fixed source, MASK routes and atlas pages with raster-only timestamps and per-texel oracle." }),
  Object.freeze({ name: "native-surface-frontend-production", file: "engine/tests/oracle/native-surface-production-gpu.mjs", url: "/engine/tests/oracle/native-surface-production-gpu.mjs", entry: "runNativeSurfaceFrontendProductionGpuOracle", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/", "validation/tools/dungeon-gpu-audit.mjs", ".local/extreme-web-asset/", ".local/surface-p0102-2026-11-14/"], description: "Short physical Sun/VSM, textured native winners, early Seed abort/retry, view motion and NPOT resize." }),
  Object.freeze({ name: "native-surface-frontend", file: "engine/tests/oracle/native-surface-frontend-gpu.mjs", url: "/engine/tests/oracle/native-surface-frontend-gpu.mjs", entry: "runNativeSurfaceFrontendGpu", requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Position setup and streaming attributes against complete original CXY geometry, mirrored and projective inputs." }),
  Object.freeze({ name: "sssr-phase12-production", file: "engine/tests/oracle/sssr-production-gpu.mjs", url: "/engine/tests/oracle/sssr-production-gpu.mjs", entry: "runSssrPhase12ProductionGpuOracle", allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"], requiredLimits: { maxStorageBuffersPerShaderStage: 16 }, description: "Short real Renderer Base/Coat queues, HDR replacement and zero-Coat publication/abort/retry/resize." }),
  Object.freeze({
    name: "native-phase12",
    file: "engine/tests/oracle/native-phase12-gpu.mjs",
    url: "/engine/tests/oracle/native-phase12-gpu.mjs",
    entry: "runNativePhase12Gpu",
    description:
      "Exact SSSR preparation/classification and oct atlas producers/sampling."
  }),
  Object.freeze({
    name: "virtual-texture-terrain-debug",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    url: "/engine/tests/oracle/virtual-texture-debug-gpu.mjs",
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
    url: "/engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTextureAtlasUploadGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Production batched atlas upload byte parity across BC/R8, gaps, row/layer boundaries and abort/retry."
  }),
  Object.freeze({
    name: "virtual-texture-pressure",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    url: "/engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTexturePressureGpu",
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    description: "Fixed fine-mip home/away/return requests through a real one-layer production BC atlas."
  }),
  Object.freeze({
    name: "virtual-texture-debug",
    file: "engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    url: "/engine/tests/oracle/virtual-texture-debug-gpu.mjs",
    entry: "runVirtualTextureDebugGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Real VT trilinear diagnostics, unchanged sampling/feedback, native shader profiles, heatmaps and preview abort/retry/retirement."
  }),
  Object.freeze({
    name: "authored-directional",
    file: "engine/tests/oracle/authored-directional-gpu.mjs",
    url: "/engine/tests/oracle/authored-directional-gpu.mjs",
    entry: "runAuthoredDirectionalGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    description:
      "Lit authored-directional-only HDR without physical environment, intensity edits and last-light removal."
  }),
  Object.freeze({
    name: "view-geometry-c",
    file: "engine/tests/oracle/view-geometry-c-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-c-gpu.mjs",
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
    url: "/engine/tests/oracle/fog-m4-renderer-gpu.mjs",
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
    url: "/engine/tests/oracle/fog-m4-gpu.mjs",
    entry: "runFogM4Gpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 240000,
    description: "Fog M4 production coefficient and transport closure"
  }),
  Object.freeze({
    name: "weather-diagnostics",
    file: "engine/tests/oracle/weather-diagnostics-gpu.mjs",
    url: "/engine/tests/oracle/weather-diagnostics-gpu.mjs",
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
    url: "/engine/tests/oracle/weather-m3-renderer-gpu.mjs",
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
    name: "weather-m3",
    file: "engine/tests/oracle/weather-m3-gpu.mjs",
    url: "/engine/tests/oracle/weather-m3-gpu.mjs",
    entry: "runWeatherM3Gpu",
    requiredFeatures: ["texture-formats-tier1", "timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/"],
    timeoutMs: 300000,
    description: "M3 cloud production kernels, solar and complete IBL publication."
  }),
  Object.freeze({
    name: "transparency-working-set",
    file: "engine/tests/oracle/transparency-working-set-gpu.mjs",
    url: "/engine/tests/oracle/transparency-working-set-gpu.mjs",
    entry: "runTransparencyWorkingSetGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/tests/helpers/"],
    description: "Real 24-level Product opaque/BLEND payload admission, shared lease and fenced retirement."
  }),
  Object.freeze({
    name: "vsm-jitter-support",
    file: "engine/tests/oracle/vsm-jitter-support-gpu.mjs",
    url: "/engine/tests/oracle/vsm-jitter-support-gpu.mjs",
    entry: "runVsmJitterSupportGpu",
    description: "Production VSM receiver phase support peak, complete reset and unsubmitted-reset isolation."
  }),
  Object.freeze({
    name: "transparency-quality",
    file: "engine/tests/oracle/transparency-quality-gpu.mjs",
    url: "/engine/tests/oracle/transparency-quality-gpu.mjs",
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
    url: "/engine/tests/oracle/transparency-quality-gpu.mjs",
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
    url: "/engine/tests/oracle/transparency-fragment-feedback-gpu.mjs",
    entry: "runTransparencyFragmentFeedbackGpu",
    description:
      "Actual fragment global VT wanted/used/union/append, 65537 pages and overflow with duplicate writes."
  }),
  Object.freeze({
    name: "transparency-wboit",
    file: "engine/tests/oracle/transparency-wboit-gpu.mjs",
    url: "/engine/tests/oracle/transparency-wboit-gpu.mjs",
    entry: "runTransparencyWboitGpu",
    requiredFeatures: ["float32-blendable", "texture-formats-tier1"],
    description:
      "Production paper weight and FP32 blend against double analytic, 1000 low-alpha layers, HDR and order error."
  }),
  Object.freeze({
    name: "transparency-m2-renderer",
    file: "engine/tests/oracle/transparency-m2-renderer-gpu.mjs",
    url: "/engine/tests/oracle/transparency-m2-renderer-gpu.mjs",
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
    url: "/engine/tests/oracle/environment-optical-gpu.mjs",
    entry: "runEnvironmentOpticalGpu",
    description:
      "Production optical color transport against independent double matrix math and negative control."
  }),
  Object.freeze({
    name: "environment-m1-renderer",
    file: "engine/tests/oracle/environment-m1-renderer-gpu.mjs",
    url: "/engine/tests/oracle/environment-m1-renderer-gpu.mjs",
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
    url: "/engine/tests/oracle/geometry-projection-error-gpu.mjs",
    entry: "runGeometryProjectionErrorGpuOracle",
    description:
      "Production projective SSE bounds against independent finite displacements, off-axis radial negative control and near/w crossing."
  }),
  Object.freeze({
    name: "view-geometry-window-capacity",
    file: "engine/tests/oracle/view-geometry-window-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-window-gpu.mjs",
    entry: "runViewGeometryWindowGpuOracle",
    description:
      "Independent full queue/packet patterned refs, empty windows and complete bounded-copy tails."
  }),
  Object.freeze({
    name: "view-geometry-group-extent",
    file: "engine/tests/oracle/view-geometry-group-extent-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-group-extent-gpu.mjs",
    entry: "runViewGeometryGroupExtentGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Exact task x cluster identities for 1..128-cluster groups, inactive tails, malformed extents and retry."
  }),
  Object.freeze({
    name: "view-geometry-coverage",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryCoverageGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 120000,
    description:
      "Original source raster coverage, packet reuse, mirrored scale, final key and native HDR across view reversal."
  }),
  Object.freeze({
    name: "view-geometry-cluster-recovery",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    entry: "runViewGeometryClusterRecoveryGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    timeoutMs: 120000,
    description: "Independent nonplanar source raster, real cluster reject masks and current-HZB recovery."
  }),
  Object.freeze({
    name: "view-geometry-reject-pressure",
    file: "engine/tests/oracle/view-geometry-coverage-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-coverage-gpu.mjs",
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
        url: "/engine/tests/oracle/geometry-reconstruction-gpu.mjs",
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
    name: "vsm-page-chain-performance",
    file: "engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    url: "/engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    entry: "runVsmPageChainPerformanceGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description: "1080p complete demand producer through residency command span, exact state and ABBA."
  }),
  Object.freeze({
    name: "vsm-demand-performance",
    file: "engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    url: "/engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    entry: "runVsmDemandPerformanceGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description: "1080p complete receiver/reset/coarse old/current command span and exact bits/scores."
  }),
  Object.freeze({
    name: "vsm-filter-performance",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    name: "vsm-allocation-performance",
    file: "engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    url: "/engine/tests/oracle/vsm-pipeline-performance-gpu.mjs",
    entry: "runVsmAllocationPerformanceGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description: "Frozen full residency versus current, exact states and interleaved ABBA timestamps."
  }),
  Object.freeze({
    name: "queue-ordered-scratch",
    file: "engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
    url: "/engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
    entry: "runQueueOrderedScratchGpuOracle",
    description:
      "Three submitted frames share 144MiB scratch before fence settlement; exact upload/clear/compute/texture readbacks.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "surfel-gi-sponza-replay",
    file: "engine/tests/oracle/surfel-gi-scenes-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-scenes-gpu.mjs",
    entry: "runSurfelGiSponzaReplayGpu",
    allowPrefixes: [".local/assets/", ".local/extreme-web-asset/", "engine/src/render/assets/"],
    timeoutMs: 600000,
    description:
      "One complete Sponza preparation then frozen Integrate replay only; no repeated full-scene benchmark."
  }),
  Object.freeze({
    name: "surfel-gi-integrate-replay",
    file: "engine/tests/oracle/surfel-gi-renderer-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-renderer-gpu.mjs",
    entry: "runSurfelGiIntegrateReplayGpu",
    allowPrefixes: [".local/assets/scgi-cornell-box/", "engine/src/render/assets/"],
    timeoutMs: 240000,
    description:
      "Frozen complete production Integrate with checked query/material tape and interleaved timestamp ablations."
  }),
  Object.freeze({
    name: "surfel-gi-packed",
    file: "engine/tests/oracle/surfel-gi-packed-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-packed-gpu.mjs",
    entry: "runSurfelGiPackedGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Real canonical AS page fragmentation and complete packed tracing view, actual ray identities."
  }),
  Object.freeze({
    name: "surfel-gi-parity",
    file: "engine/tests/oracle/surfel-gi-parity-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-parity-gpu.mjs",
    entry: "runSurfelGiParityGpu",
    timeoutMs: 120000,
    description:
      "Pinned upstream WGSL/TSL lookup reference: thin walls, corners, stacked planes, tiny weights and importance."
  }),
  Object.freeze({
    name: "surfel-gi-scenes",
    file: "engine/tests/oracle/surfel-gi-scenes-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-scenes-gpu.mjs",
    entry: "runSurfelGiScenesGpu",
    allowPrefixes: [".local/assets/", ".local/extreme-web-asset/", "engine/src/render/assets/"],
    timeoutMs: 900000,
    description:
      "Full Dungeon/Sponza releases, 1080p Balanced Surfel closure and bounded actual stage costs; not thermal qualification."
  }),
  Object.freeze({
    name: "surfel-gi-renderer",
    file: "engine/tests/oracle/surfel-gi-renderer-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-renderer-gpu.mjs",
    entry: "runSurfelGiRendererGpu",
    allowPrefixes: [".local/assets/scgi-cornell-box/", "engine/src/render/assets/"],
    timeoutMs: 240000,
    description:
      "First complete Cornell production Surfel owner -> full-rate indirect texture -> cheap Native Surface, off/reenable lifecycle."
  }),
  Object.freeze({
    name: "surfel-gi-pool-grid",
    file: "engine/tests/oracle/surfel-gi-pool-grid-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-pool-grid-gpu.mjs",
    entry: "runSurfelGiPoolGridGpu",
    timeoutMs: 120000,
    description:
      "Donor pool lifecycle/slot reuse and complete cascaded grid memberships against independent AABB enumeration."
  }),
  Object.freeze({
    name: "surfel-gi-inline",
    file: "engine/tests/oracle/surfel-gi-inline-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-inline-gpu.mjs",
    entry: "runSurfelGiInlineGpu",
    allowPrefixes: ["engine/src/render/assets/surfel-gi/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Tiny actual Product -> migrated BLAS/TLAS -> repeated inline WorldRay + lightweight native GI material; no old SCGI owner."
  }),
  Object.freeze({
    name: "surfel-gi-bindings",
    file: "engine/tests/oracle/surfel-gi-bindings-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-bindings-gpu.mjs",
    entry: "runSurfelGiBindingsGpu",
    allowPrefixes: [".local/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 180000,
    description:
      "C0 complete current Cornell/Dungeon/Sponza native GI material resource union admission and pipeline binding; no full scene render."
  }),
  Object.freeze({
    name: "surfel-gi-math",
    file: "engine/tests/oracle/surfel-gi-math-gpu.mjs",
    url: "/engine/tests/oracle/surfel-gi-math-gpu.mjs",
    entry: "runSurfelGiMathGpu",
    timeoutMs: 120000,
    description:
      "Pinned WebGIYA MSME intermediate states, guiding/PDF and full MSM4 radial math against independent f64 oracle."
  }),
  Object.freeze({
    name: "offline-semantic",
    file: "engine/tests/oracle/offline-semantic-gpu.mjs",
    url: "/engine/tests/oracle/offline-semantic-gpu.mjs",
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
    url: "/engine/tests/oracle/devtools-core-gpu.mjs",
    entry: "runDevToolsCommandSpanGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description: "Complete command GPU timestamp survives saturated native scopes and covers copy/clear work."
  }),
  Object.freeze({
    name: "geometry-transport",
    file: "engine/tests/oracle/geometry-transport-gpu.mjs",
    url: "/engine/tests/oracle/geometry-transport-gpu.mjs",
    entry: "runGeometryTransportGpu",
    allowPrefixes: [".local/validation/geometry-transport/"],
    timeoutMs: 120000,
    description:
      "Native Exact codec2 through shared Worker to GPU u32 readback and cold/cancel/reload/device replacement."
  }),
  Object.freeze({
    name: "asset-release-vt-surfel-gi",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    url: "/engine/tests/oracle/asset-release-gpu.mjs",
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
      "Unified Image5 VT/exact/normal/material with main, VSM, Surfel GI query and fenced cell lifecycle."
  }),
  Object.freeze({
    name: "asset-release-dungeon",
    file: "engine/tests/oracle/asset-release-gpu.mjs",
    url: "/engine/tests/oracle/asset-release-gpu.mjs",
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
    url: "/engine/tests/oracle/asset-release-gpu.mjs",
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
    url: "/engine/tests/oracle/asset-release-gpu.mjs",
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
    url: "/engine/tests/oracle/offline-compiler-gpu.mjs",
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
    url: "/engine/tests/oracle/multi-view-gpu.mjs",
    entry: "runMultiViewGpu",
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 180000,
    description:
      "Production explicit View camera/target/history ownership, same-frame transaction and retirement."
  }),

  Object.freeze({
    name: "source-lifecycle",
    file: "engine/tests/oracle/source-lifecycle-gpu.mjs",
    url: "/engine/tests/oracle/source-lifecycle-gpu.mjs",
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
    url: "/engine/tests/oracle/source-publication-gpu.mjs",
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
    url: "/engine/tests/oracle/model-content-browser.mjs",
    entry: "runModelContentBrowser",
    timeoutMs: 60000,
    allowPrefixes: ["engine/tests/helpers/", "engine/src/assets/web-cook/wasm/vendor/"],
    description:
      "Actual browser Worker/WASM and OPFS content leases, independent page transfer, image reread, compact model and final cancellation."
  }),
  Object.freeze({
    name: "ao-lighting-consumers",
    file: "engine/tests/oracle/ao-lighting-consumers-gpu.mjs",
    url: "/engine/tests/oracle/ao-lighting-consumers-gpu.mjs",
    entry: "runAoLightingConsumersGpu",
    description:
      "Pinned XeGTAO bent micro visibility/min composition and Surfel GI transport appearance boundary vs independent f64."
  }),
  Object.freeze({
    name: "devtools-ui",
    file: "engine/tests/oracle/devtools-ui-gpu.mjs",
    url: "/engine/tests/oracle/devtools-ui-gpu.mjs",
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
    url: "/engine/tests/oracle/devtools-work-gpu.mjs",
    entry: "runDevToolsWorkGpu",
    allowPrefixes: ["engine/src/render/assets/", "engine/src/assets/web-cook/wasm/vendor/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Actual VSM headers and Surface/LocalLight/SurfelGI/Temporal encode facts to query and Capture."
  }),
  Object.freeze({
    name: "devtools-resources",
    file: "engine/tests/oracle/devtools-resources-gpu.mjs",
    url: "/engine/tests/oracle/devtools-resources-gpu.mjs",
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
    url: "/engine/tests/oracle/devtools-visibility-gpu.mjs",
    entry: "runDevToolsVisibilityGpu",
    timeoutMs: 120000,
    description:
      "Actual VisibilityKey reduction and ordinary/Product final pixels, frozen Capture profiles, resize, missing producer and device recovery."
  }),
  Object.freeze({
    name: "devtools-geometry",
    file: "engine/tests/oracle/devtools-geometry-gpu.mjs",
    url: "/engine/tests/oracle/devtools-geometry-gpu.mjs",
    entry: "runDevToolsGeometryGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 120000,
    description:
      "Actual ordinary/Product main/shadow Geometry headers, selection, Live/Capture, abort/retry, empty frame and retirement."
  }),
  Object.freeze({
    name: "devtools-cutover",
    file: "engine/tests/oracle/devtools-cutover-gpu.mjs",
    url: "/engine/tests/oracle/devtools-cutover-gpu.mjs",
    entry: "runDevToolsCutoverGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description:
      "Actual Renderer normal/empty/abort/retry/submitted error, topology reuse, capture deadline and physical retirement."
  }),
  Object.freeze({
    name: "devtools-core",
    file: "engine/tests/oracle/devtools-core-gpu.mjs",
    url: "/engine/tests/oracle/devtools-core-gpu.mjs",
    entry: "runDevToolsCoreGpu",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 60000,
    description:
      "Canonical frame identity, actual GPU header/timestamps, saturated rings, capture drain and resource retirement."
  }),
  Object.freeze({
    name: "image-data-decode",
    file: "engine/tests/oracle/image-data-decode-gpu.mjs",
    url: "/engine/tests/oracle/image-data-decode-gpu.mjs",
    entry: "runImageDataDecodeGpu",
    description:
      "Production identity-matrix AVIF decode/upload vs authored numeric RGB, in window and Worker."
  }),
  Object.freeze({
    name: "vsm-filter-loop",
    file: "engine/tests/oracle/vsm-filter-loop-gpu.mjs",
    url: "/engine/tests/oracle/vsm-filter-loop-gpu.mjs",
    entry: "runVsmFilterLoopGpuOracle",
    description: "Looped PCF/bilinear and PCSS against an independent scalar patterned-atlas sampler."
  }),
  Object.freeze({
    name: "xegtao-temporal",
    file: "engine/tests/oracle/xegtao-temporal-gpu.mjs",
    url: "/engine/tests/oracle/xegtao-temporal-gpu.mjs",
    entry: "runXeGtaoTemporalGpu",
    requiredFeatures: ["texture-formats-tier1"],
    description: "Low-rate AO history geometry/identity/motion rejection, qualified reprojection and reset."
  }),
  Object.freeze({
    name: "xegtao-sampling",
    file: "engine/tests/oracle/xegtao-sampling-gpu.mjs",
    url: "/engine/tests/oracle/xegtao-sampling-gpu.mjs",
    entry: "runXeGtaoSamplingGpu",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 60000,
    description:
      "XeGTAO V3 four fixed profiles, weighted mips, rate Main and independent fixed filter/resolve fixtures."
  }),
  Object.freeze({
    name: "offline-material-alpha",
    file: "engine/tests/oracle/offline-material-alpha-gpu.mjs",
    url: "/engine/tests/oracle/offline-material-alpha-gpu.mjs",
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
    url: "/engine/tests/oracle/image-texture-residency-gpu.mjs",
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
    url: "/engine/tests/oracle/image-texture-page-gpu.mjs",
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
    url: "/engine/tests/oracle/image-texture-page-gpu.mjs",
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
    url: "/engine/tests/oracle/image-texture-transcode-gpu.mjs",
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
    url: "/engine/tests/oracle/image-texture-transcode-gpu.mjs",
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
    url: "/engine/tests/oracle/streaming-vt-feedback-gpu.mjs",
    entry: "runStreamingVtFeedbackGpuOracle",
    timeoutMs: 60000,
    description:
      "Real 65537-page overflow, lossless bitset recovery, wanted/used dedup and delayed full ring."
  }),
  Object.freeze({
    name: "sssr-production",
    file: "engine/tests/oracle/sssr-production-gpu.mjs",
    url: "/engine/tests/oracle/sssr-production-gpu.mjs",
    entry: "runSssrProductionGpuOracle",
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: [
      "engine/src/render/assets/textures/",
      "engine/src/render/assets/sssr/",
      "engine/src/render/assets/surfel-gi/",
      "engine/src/assets/web-cook/wasm/vendor/"
    ],
    timeoutMs: 180000,
    description: "Native SSSR production profile, complete FrameProgram and bounded lifecycle."
  }),
  Object.freeze({
    name: "sssr-algorithm",
    file: "engine/tests/oracle/sssr-algorithm-gpu.mjs",
    url: "/engine/tests/oracle/sssr-algorithm-gpu.mjs",
    entry: "runSssrAlgorithmGpuOracle",
    allowPrefixes: ["engine/src/render/assets/sssr/"],
    requiredFeatures: ["texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 8 },
    description: "Fixed-rate SSSR V4, dual-lobe energy, identity, exposure and transactional rate history.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "ao-functionality",
    file: "engine/tests/oracle/ao-functionality-gpu.mjs",
    url: "/engine/tests/oracle/ao-functionality-gpu.mjs",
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
    url: "/engine/tests/oracle/resident-attribute-decode-gpu.mjs",
    entry: "runProductAttributeDecodeGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production compact Page attributes vs independent CPU scalar math, all masks, banks and cross-word reads."
  }),
  Object.freeze({
    name: "vsm-bias",
    file: "engine/tests/oracle/vsm-bias-gpu.mjs",
    url: "/engine/tests/oracle/vsm-bias-gpu.mjs",
    entry: "runVsmBiasGpuOracle",
    description:
      "Actual rasterized inclined receiver/contact caster, plane correction and independent bias sweep with negative controls.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "final-pixel-seed-quality",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runFinalPixelSeedQualityGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    description:
      "Phase3 actual Native Seed vs frozen Facts and current T3, four 1080p dynamic 256-frame sequences.",
    timeoutMs: 600000
  }),
  Object.freeze({
    name: "final-pixel-sun-response",
    file: "engine/tests/oracle/final-pixel-sun-response-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-sun-response-gpu.mjs",
    entry: "runFinalPixelSunResponseGpuOracle",
    timeoutMs: 120000,
    description:
      "Invocation-private Sun BRDF response against frozen math, exact HDR/coat/visibility and overflow finite guards."
  }),
  Object.freeze({
    name: "final-pixel-shadow-quality",
    file: "engine/tests/oracle/final-pixel-shadow-quality-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-shadow-quality-gpu.mjs",
    entry: "runFinalPixelShadowQualityGpuOracle",
    allowPrefixes: ["engine/src/render/assets/textures/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    timeoutMs: 600000,
    description:
      "Full 1080p 256-frame Native receiver/Sun visibility against analytic planes, all page boundaries and frozen S3 quality envelope."
  }),
  Object.freeze({
    name: "final-pixel-seed-epoch",
    file: "engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    entry: "runFinalPixelSeedEpochGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    description:
      "Real Seed producer/consumer and pending resize released on controlled device destruction, fresh invalid histories on two epochs.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "final-pixel-solar",
    file: "engine/tests/oracle/final-pixel-solar-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-solar-gpu.mjs",
    entry: "runFinalPixelSolarGpuOracle",
    description:
      "Original half LUT with the production directional sampler against independent CPU linear clamp.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "final-pixel-phase1-minimum",
    file: "engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    entry: "runFinalPixelPhase1GpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1", "texture-compression-bc"],
    timeoutMs: 300000,
    description:
      "Complete nonproduction V5 closure on 16 sampled / 16 storage binding limits, including real maximum material consumers."
  }),
  Object.freeze({
    name: "final-pixel-phase1",
    file: "engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    entry: "runFinalPixelPhase1GpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16, maxSampledTexturesPerShaderStage: 19 },
    requiredFeatures: ["texture-formats-tier1", "texture-compression-bc"],
    timeoutMs: 300000,
    description:
      "Nonproduction V5 single reconstruction/Sun/Seed to real Temporal consumer; full writer domains, direct directory producers and submit lifecycle."
  }),
  Object.freeze({
    name: "final-pixel-binding-boundary",
    file: "engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-phase1-gpu.mjs",
    entry: "runFinalPixelBindingBoundaryGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "The old sampled-limit counterexample compiles with fused Sun at the negotiated minimum limit, without continuation.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "final-pixel-temporal-matrix",
    file: "engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    url: "/engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs",
    entry: "runFinalPixelTemporalMatrixGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 1800000,
    description:
      "Six frozen 1080p 256-frame dynamic families, bounded GPU metrics and 8phase history, HDR/display/peak/energy/trail/settling."
  }),
  Object.freeze({
    name: "native-temporal-identity",
    file: "engine/tests/oracle/native-temporal-identity-gpu.mjs",
    url: "/engine/tests/oracle/native-temporal-identity-gpu.mjs",
    entry: "runNativeTemporalIdentityGpuOracle",
    description:
      "Full four-word production Seed identity and classifier, large instances/material slots and changed signatures.",
    timeoutMs: 60000
  }),
  Object.freeze({
    name: "ao-composition",
    file: "engine/tests/oracle/ao-composition-gpu.mjs",
    url: "/engine/tests/oracle/ao-composition-gpu.mjs",
    entry: "runAoCompositionGpuOracle",
    description:
      "Production diffuse multi-bounce WGSL against independent polynomial and neutral/energy bounds."
  }),
  Object.freeze({
    name: "specular-ao",
    file: "engine/tests/oracle/specular-ao-gpu.mjs",
    url: "/engine/tests/oracle/specular-ao-gpu.mjs",
    entry: "runSpecularAoGpuOracle",
    description: "Filament Lagarde scalar Specular AO production WGSL against an independent CPU grid oracle."
  }),
  Object.freeze({
    name: "fsr3-native-aa-quality",
    file: "engine/tests/oracle/native-temporal-v2-gpu.mjs",
    url: "/engine/tests/oracle/native-temporal-v2-gpu.mjs",
    entry: "runFsr3NativeAaQualityGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    timeoutMs: 300000,
    description:
      "Production FSR3 Native AA versus frozen FSR and analytic HDR/motion sequences, per-frame ROI response and partial domains."
  }),
  Object.freeze({
    name: "vsm-shadow-receiver",
    file: "engine/tests/oracle/vsm-shadow-receiver-gpu.mjs",
    url: "/engine/tests/oracle/vsm-shadow-receiver-gpu.mjs",
    entry: "runVsmShadowReceiverGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production depth/geometry receiver against analytic flat/sloped/perspective/mirrored planes and isolated winners."
  }),
  Object.freeze({
    name: "vsm-shadow-resolve",
    file: "engine/tests/oracle/vsm-shadow-resolve-gpu.mjs",
    url: "/engine/tests/oracle/vsm-shadow-resolve-gpu.mjs",
    entry: "runVsmShadowResolveGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production packed Shadow Resolve/decoder against analytic receiver and per-pixel PCF; partial/neutral/stale/abort/resize."
  }),
  Object.freeze({
    name: "vsm-v4-r1",
    file: "engine/tests/oracle/vsm-v4-r1-gpu.mjs",
    url: "/engine/tests/oracle/vsm-v4-r1-gpu.mjs",
    entry: "runVsmR1GpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Affine caster depth against eight corners, invalid/empty depth, signed world-window retention and selected page projection."
  }),
  Object.freeze({
    name: "vsm-local-invalidation",
    file: "engine/tests/oracle/vsm-local-invalidation-gpu.mjs",
    url: "/engine/tests/oracle/vsm-local-invalidation-gpu.mjs",
    entry: "runVsmLocalInvalidationGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Production complete caster old/new damage, stable/expanded depth, full identities, all clips/mips/gutters, MASK and abort/growth retry."
  }),
  Object.freeze({
    name: "native-authored-ibl-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    url: "/engine/tests/oracle/ibl-publication-gpu.mjs",
    entry: "runIblPublicationGpuOracle",
    description:
      "Actual physical/authored IBL publication to Native sampling: NPOT/four formats, abort retry, scratch fence, probe/Sun updates and destroy."
  }),
  Object.freeze({
    name: "ibl-filtering",
    file: "engine/tests/oracle/ibl-filtering-gpu.mjs",
    url: "/engine/tests/oracle/ibl-filtering-gpu.mjs",
    entry: "runIblFilteringGpuOracle",
    description:
      "Native oct filtering vs frozen manual math: seams, NPOT, integer mips, HDR and DFG; unchanged tolerance."
  }),
  Object.freeze({
    name: "fsr3-accumulate-cost",
    file: "engine/tests/oracle/fsr3-accumulate-cost-gpu.mjs",
    url: "/engine/tests/oracle/fsr3-accumulate-cost-gpu.mjs",
    entry: "runFsr3AccumulateCostGpuOracle",
    requiredFeatures: ["timestamp-query"],
    description:
      "ABBA same-input 1080p current tile versus general Accumulate execution; raw timestamps, no quality claim."
  }),
  Object.freeze({
    name: "fsr3-accumulate-products",
    file: "engine/tests/oracle/fsr3-accumulate-products-gpu.mjs",
    url: "/engine/tests/oracle/fsr3-accumulate-products-gpu.mjs",
    entry: "runFsr3AccumulateProductsGpuOracle",
    description:
      "Production history-write to RCAS against frozen duplicate-output math: full RGB, lock alpha, HDR, jitter, motion, partial extents and upscale ratios."
  }),
  Object.freeze({
    name: "vsm-quality-contract",
    requiredFeatures: ["clip-distances"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    file: "engine/tests/oracle/vsm-quality-contract-gpu.mjs",
    url: "/engine/tests/oracle/vsm-quality-contract-gpu.mjs",
    entry: "runVsmQualityContractGpuOracle",
    timeoutMs: 120000,
    description:
      "Production page/selection contract plus shared ordinary/Product geometry, lossless CSR, both clipping profiles, MASK gradients and abort/reset/retry."
  }),
  Object.freeze({
    name: "vsm-receiver-aggregation",
    file: "engine/tests/oracle/vsm-receiver-aggregation-gpu.mjs",
    url: "/engine/tests/oracle/vsm-receiver-aggregation-gpu.mjs",
    entry: "runVsmReceiverAggregationGpuOracle",
    description:
      "Exact production paired-page aggregation and weighted scores, 128-key collisions, partial/empty groups, bounded fallback and reset."
  }),
  Object.freeze({
    name: "performance-diagnostics",
    file: "engine/tests/oracle/performance-diagnostic-gpu.mjs",
    url: "/engine/tests/oracle/performance-diagnostic-gpu.mjs",
    entry: "runPerformanceDiagnosticGpuOracle",
    description:
      "VSM diagnostic reduction against independent CPU sets, partial/empty groups and dispatch reset."
  }),
  Object.freeze({
    name: "physical-sun-disk",
    file: "engine/tests/oracle/physical-sun-disk-gpu.mjs",
    url: "/engine/tests/oracle/physical-sun-disk-gpu.mjs",
    entry: "runPhysicalSunDiskGpuOracle",
    description:
      "Production sky pass against analytic SunNode radiance, coverage, transmittance, exposure and occlusion."
  }),
  Object.freeze({
    name: "sky-radiometry",
    file: "engine/tests/oracle/sky-radiometry-gpu.mjs",
    url: "/engine/tests/oracle/sky-radiometry-gpu.mjs",
    entry: "runSkyRadiometryGpuOracle",
    description:
      "Production pre-exposure, HDR percentile/highlight metering, elapsed-time EV adaptation and exposure-owned abort/retry."
  }),
  Object.freeze({
    name: "physical-sky-motion",
    file: "engine/tests/oracle/physical-sky-motion-gpu.mjs",
    url: "/engine/tests/oracle/physical-sky-motion-gpu.mjs",
    entry: "runPhysicalSkyMotionGpuOracle",
    requiredFeatures: ["timestamp-query"],
    timeoutMs: 120000,
    description: "Actual moving sky probes: complete mip/diffuse revisit equality and producer GPU cost."
  }),
  Object.freeze({
    name: "sky-ibl-dfg",
    file: "engine/tests/oracle/sky-ibl-dfg-gpu.mjs",
    url: "/engine/tests/oracle/sky-ibl-dfg-gpu.mjs",
    entry: "runSkyIblDfgGpuOracle",
    description:
      "Production Fc/Total LUT and environment consumer against independent Schlick/Smith BRDF integration."
  }),
  Object.freeze({
    name: "fsr3-shading-pyramid",
    file: "engine/tests/oracle/fsr3-shading-pyramid-gpu.mjs",
    url: "/engine/tests/oracle/fsr3-shading-pyramid-gpu.mjs",
    entry: "runFsr3ShadingPyramidGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Production parallel source lanes against frozen serial SDK math: NPOT, jitter, motion, exposure and f32/f16 products."
  }),
  Object.freeze({
    name: "native-raster-triangle-count",
    file: "engine/tests/oracle/view-geometry-packet-gpu.mjs",
    url: "/engine/tests/oracle/view-geometry-packet-gpu.mjs",
    entry: "runViewGeometryPacketGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 11 },
    description:
      "Production indexed packets, both topology profiles, exact counts, mirrored identity and stale-input rejection."
  }),
  Object.freeze({
    name: "fsr3-luma-pyramid",
    file: "engine/tests/oracle/fsr3-luma-pyramid-gpu.mjs",
    url: "/engine/tests/oracle/fsr3-luma-pyramid-gpu.mjs",
    entry: "runFsr3LumaPyramidGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Production local multi-mip reduction against a CPU f32 NPOT reference and frozen per-mip GPU fp16/depth/exposure expectations."
  }),
  Object.freeze({
    name: "temporal-input-contract",
    file: "engine/tests/oracle/temporal-input-contract-gpu.mjs",
    url: "/engine/tests/oracle/temporal-input-contract-gpu.mjs",
    entry: "runTemporalInputContractGpuOracle",
    requiredLimits: { maxStorageTexturesPerShaderStage: 3 },
    description:
      "Production identity/coverage/jittered motion and shared conservative LOD anchor numeric contract."
  }),
  Object.freeze({
    name: "texture-renderer",
    file: "engine/tests/oracle/texture-renderer-gpu.mjs",
    url: "/engine/tests/oracle/texture-renderer-gpu.mjs",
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
    url: "/engine/tests/oracle/texture-encoder-probe-gpu.mjs",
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
    url: "/engine/tests/oracle/lighting-product-inspection-gpu.mjs",
    entry: "runLightingProductInspectionGpuOracle",
    allowPrefixes: ["engine/src/render/assets/"],
    requiredFeatures: ["timestamp-query"],
    description: "Untimed real GPU occupancy, compact ranges and list-length accounting for L3.3.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-dynamics",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingDynamicsGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description: "Targeted retained light parameter updates, add/remove/reorder and independent colored HDR.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-acceptance",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    entry: "runLightingAcceptanceGpuOracle",
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredFeatures: ["timestamp-query"],
    description:
      "L3.3 same-workload production local light matrix, low coverage, dynamic publication and independent HDR.",
    timeoutMs: 1800000
  }),
  Object.freeze({
    name: "local-light-integration",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runLocalLightIntegrationGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Native light ABI with all material routes/two binding sets/alpha/Sun/VSM/AO/Temporal/FSR and resource-limit continuation.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "local-light-epochs",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runLocalLightEpochGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "Local-light old epoch teardown, rejection and complete new device reconstruction.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "local-light-native",
    file: "engine/tests/oracle/local-light-native-gpu.mjs",
    url: "/engine/tests/oracle/local-light-native-gpu.mjs",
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
    url: "/engine/tests/oracle/local-light-native-gpu.mjs",
    entry: "runLocalLightCostGpuOracle",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    description: "L3.1 alternating same-work DIRECT/SPARSE generator+native Surface 1080p cost.",
    timeoutMs: 900000
  }),
  Object.freeze({
    name: "local-light-work",
    file: "engine/tests/oracle/local-light-work-gpu.mjs",
    url: "/engine/tests/oracle/local-light-work-gpu.mjs",
    entry: "runLocalLightWorkGpuOracle",
    description:
      "L3.1 isolated local-light count/scan/scatter, complete overflow, staged DB abort/retry and independent support coverage.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "lighting-support",
    file: "engine/tests/oracle/native-surface-acceptance-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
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
    url: "/engine/tests/oracle/lighting-boundaries-gpu.mjs",
    entry: "runLightingBoundariesGpuOracle",
    description: "L3.0 independent boundary expectations evaluated by actual LightDatabase WGSL helpers.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "geometry-shadow-view",
    file: "engine/tests/oracle/geometry-shadow-resident-gpu.mjs",
    url: "/engine/tests/oracle/geometry-shadow-resident-gpu.mjs",
    entry: "runGeometryShadowViewGpuOracle",
    requiredFeatures: ["timestamp-query"],
    allowPrefixes: ["engine/src/render/assets/", ".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Actual Renderer off-camera caster, native alpha, visible receiver HDR and shadow abort/retry.",
    timeoutMs: 180_000
  }),
  Object.freeze({
    name: "geometry-budgeted-residency",
    file: "engine/tests/oracle/geometry-budgeted-residency-gpu.mjs",
    url: "/engine/tests/oracle/geometry-budgeted-residency-gpu.mjs",
    entry: "runGeometryBudgetedResidencyGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 268435456 },
    description:
      "Budget/profile boundary bank accesses, true pressure, pinned coarse coverage and fair delayed uploads.",
    timeoutMs: 180_000
  }),
  Object.freeze({
    name: "native-surface-multi-product-production",
    file: "engine/tests/oracle/native-surface-production-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-acceptance-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    url: "/engine/tests/oracle/native-surface-production-gpu.mjs",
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
    name: "native-surface-resource-profile",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runNativeSurfaceResourceProfileGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    description:
      "S1 complete Product-geometry resource profile, native sunlight and resident winner input; not VG scene acceptance.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "native-surface-device-epoch",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runNativeSurfaceDeviceEpochGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    description:
      "S1 controlled device destruction and native subsystem reconstruction on two independent device epochs.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "surface-workgroup-cost",
    file: "engine/tests/oracle/surface-workgroup-cost-gpu.mjs",
    url: "/engine/tests/oracle/surface-workgroup-cost-gpu.mjs",
    entry: "runSurfaceWorkgroupCostGpuOracle",
    allowPrefixes: ["engine/src/render/assets/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    description:
      "Local exact native-chain ABBA for no/intermediate/high triangle reuse; no final-scene performance claim.",
    timeoutMs: 300000
  }),
  Object.freeze({
    name: "native-surface-cost",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runNativeSurfaceCostGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1", "timestamp-query"],
    description: "S1 isolated 1080p native multi-route/Temporal/FSR cost; not production acceptance.",
    timeoutMs: 180000
  }),
  Object.freeze({
    name: "native-surface-perspective",
    file: "engine/tests/oracle/native-surface-integration-gpu.mjs",
    url: "/engine/tests/oracle/native-surface-integration-gpu.mjs",
    entry: "runNativeSurfacePerspectiveGpuOracle",
    allowPrefixes: [".local/extreme-web-asset/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-compression-bc", "texture-formats-tier1"],
    description: "S1 perspective reconstruction, physical sun math and real GPU exposure update.",
    timeoutMs: 120000
  }),
  Object.freeze({
    name: "native-execution-bins",
    file: "engine/tests/oracle/native-execution-bins-gpu.mjs",
    url: "/engine/tests/oracle/native-execution-bins-gpu.mjs",
    entry: "runNativeExecutionBinsGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description: "S1 native pixel execution bins, complete tails, capacity and unique-writer coverage.",
    timeoutMs: 60000
  }),
  Object.freeze({
    name: "native-material",
    file: "engine/tests/oracle/native-material-gpu.mjs",
    url: "/engine/tests/oracle/native-material-gpu.mjs",
    entry: "runNativeMaterialGpuOracle",
    requiredFeatures: ["texture-compression-bc"],
    description:
      "S1 native Standard/Coat/Unlit/custom graph, explicit gradients and immutable publication transactions.",
    timeoutMs: 60000,
    note: "Component only: fixture geometry inputs and linear textures; no production cutover or S1 closure claim."
  }),
  Object.freeze({
    name: "framegraph-lifecycle",
    file: "engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
    url: "/engine/tests/oracle/framegraph-lifecycle-gpu.mjs",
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
    url: "/engine/tests/oracle/frame-timing-gpu.mjs",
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
    url: "/engine/tests/oracle/hzb-conservative-gpu.mjs",
    entry: "runConservativeHzbGpuOracle",
    requiredFeatures: ["texture-formats-tier1"],
    description:
      "Exhaustive rg16float half-boundary reduction plus all 1296 HZB footprint rectangles against buildHzbReference.",
    timeoutMs: 180_000,
    note: "Independent CPU reference; strongest numeric oracle in the repository."
  }),
  Object.freeze({
    name: "virtual-geometry-handoff",
    file: "engine/tests/oracle/virtual-geometry-handoff-gpu.mjs",
    url: "/engine/tests/oracle/virtual-geometry-handoff-gpu.mjs",
    entry: "runVirtualGeometryHandoffGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "VirtualGeometryMeshletWorkCandidate queue/draw-indirect handoff with exact compacted cluster IDs.",
    timeoutMs: 180_000,
    note: "Drives the production owner VirtualGeometryMeshletWorkCandidate from engine/.test-dist."
  }),
  Object.freeze({
    name: "geometry-product-scale",
    file: "engine/tests/oracle/geometry-product-scale-gpu.mjs",
    url: "/engine/tests/oracle/geometry-product-scale-gpu.mjs",
    entry: "runGeometryProductScaleGpuOracle",
    requiredFeatures: ["timestamp-query"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "Product publication, depth-0/deep forests, instance multiplicity, multi-Product and fail-closed work/abort controls.",
    timeoutMs: 180_000,
    note: "Uses production MultiRuntime, HierarchicalWorkGenerator and MeshletWorkCandidate; no alternative renderer."
  }),
  Object.freeze({
    name: "geometry-scale-production",
    file: "engine/tests/oracle/geometry-scale-production-gpu.mjs",
    url: "/engine/tests/oracle/geometry-scale-production-gpu.mjs",
    entry: "runGeometryScaleProductionGpuOracle",
    allowPrefixes: ["engine/src/render/assets/"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    requiredFeatures: ["texture-formats-tier1", "timestamp-query"],
    timeoutMs: 300000,
    description:
      "Actual Renderer 1080p exhaustive raster/winner coverage for 10k/100k procedural instances and 8/66 Products.",
    note: "Resident position-only Unlit scale fixture, not authored material/streaming quality or historical speedup."
  }),
  Object.freeze({
    name: "virtual-geometry-instance-culling",
    file: "engine/tests/oracle/virtual-geometry-instance-culling-gpu.mjs",
    url: "/engine/tests/oracle/virtual-geometry-instance-culling-gpu.mjs",
    entry: "runVirtualGeometryInstanceCullingGpuOracle",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    description:
      "HierarchicalWorkGenerator root/hierarchy kernels over 20 camera frames, with the old double-transform false rejection as negative control.",
    timeoutMs: 180_000,
    note: "Drives the production owner HierarchicalWorkGenerator from engine/.test-dist."
  }),
  Object.freeze({
    name: "geometry-publication-batch",
    file: "engine/tests/oracle/geometry-publication-batch-gpu.mjs",
    url: "/engine/tests/oracle/geometry-publication-batch-gpu.mjs",
    entry: "runGeometryPublicationBatchGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description: "Production bounded metadata publication, abort/retry and contiguous/sparse GPU copies."
  }),
  Object.freeze({
    name: "geometry-residency-priority",
    file: "engine/tests/oracle/geometry-residency-priority-gpu.mjs",
    url: "/engine/tests/oracle/geometry-residency-priority-gpu.mjs",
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
    url: "/engine/tests/oracle/geometry-residency-replacement-gpu.mjs",
    entry: "runGeometryResidencyReplacementGpu",
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    allowPrefixes: ["engine/src/assets/web-cook/wasm/vendor/"],
    timeoutMs: 120000,
    description:
      "Real feedback to shared-pool outbid replacement, pending retirement, publication abort and fenced reuse."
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
]);

export function findOracle(name) {
  return oracles.find((oracle) => oracle.name === name) ?? null;
}
