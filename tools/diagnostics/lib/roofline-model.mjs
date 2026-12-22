// Physical Hardware Roofline (T_floor, eta), P1-P4 lifecycle gates, Break-Even Cost Card, and Serial 4-Leg ABBA math.
// Codifies `docs/performance/README.md` into deterministic, unit-tested executable rules with zero fixed-FPS caps.
import { validCalibration } from "./device-calibration.mjs";
import { clockInvalidReason } from "./gpu-clock.mjs";

/** Raw GPU tick GCD at or above this is quantized (Chrome 100 µs, Dawn mask ≈ 65.5 µs); unquantized ticks reach 1 ns. */
export const TIMESTAMP_MAX_RESOLUTION_NS = 1000;
export const TIMESTAMP_MIN_SAMPLES = 16;

/**
 * Timing self-proof (refactoring plan V2 §2.9 R0-5): null when the capture proves unquantized timestamps and stable
 * clocks, else the INVALID reason. A capture without the evidence is not evidence.
 */
function singleTimingInvalidReason(capture) {
  const ts = capture?.timestampResolution;
  if (!ts || !(ts.samples >= TIMESTAMP_MIN_SAMPLES)) {
    return `no timestamp-resolution evidence (needs >= ${TIMESTAMP_MIN_SAMPLES} raw GPU ticks)`;
  }
  if (ts.quantized === true || !(Number(ts.gcdNs) < TIMESTAMP_MAX_RESOLUTION_NS)) {
    return `GPU timestamps are quantized (raw tick GCD ${ts.gcdNs} ns): run with chrome://flags/#enable-webgpu-developer-features`;
  }
  return clockInvalidReason(capture.clock);
}

export function timingInvalidReason(capture) {
  const top = singleTimingInvalidReason(capture);
  if (top) {
    return top;
  }
  if (Array.isArray(capture?.segments) && capture.segments.length > 0) {
    for (let i = 0; i < capture.segments.length; i++) {
      const segBad = singleTimingInvalidReason(capture.segments[i]);
      if (segBad) {
        return `segment ${i}: ${segBad}`;
      }
    }
    const allClockSamples = capture.segments.flatMap((s) => [s?.clock?.before, s?.clock?.after]).filter(Boolean);
    if (allClockSamples.length >= 2) {
      const spanBad = clockInvalidReason({ samples: allClockSamples });
      if (spanBad) {
        return spanBad;
      }
    }
  }
  return null;
}

/** Reference GPU physical peak specifications (`docs/performance/README.md` §2.2). */
export const GPU_PROFILES = Object.freeze({
  "gtx-1650-ti": Object.freeze({
    id: "gtx-1650-ti",
    name: "NVIDIA GeForce GTX 1650 Ti Mobile",
    arch: "Turing TU117 (16 SMs, 1024 CUDA Cores)",
    vramMiB: 4096,
    bandwidthGBps: 192.0, // 192.0 * 10^9 B/s -> 1080p rgba16float (16.5888 MB) single-trip = 0.0864 ms
    fp32Tflops: 3.072,
    fp16Tflops: 6.144,
    xuGopsPs: 384.0, // Turing TU117: 16 SMs x 16 pipe_xu ops/cyc (1/4 FP32 instruction rate)
    texGtexelsPs: 96.0
  }),
  "rtx-2060-super": Object.freeze({
    id: "rtx-2060-super",
    name: "NVIDIA GeForce RTX 2060 SUPER",
    arch: "Turing TU106 (34 SMs, 2176 CUDA Cores)",
    vramMiB: 8192,
    bandwidthGBps: 448.0, // 448.0 * 10^9 B/s -> 1080p rgba16float (16.5888 MB) single-trip = 0.03703 ms
    fp32Tflops: 7.181,
    fp16Tflops: 14.362,
    xuGopsPs: 897.6, // Turing TU106: 34 SMs x 16 pipe_xu ops/cyc (1/4 FP32 instruction rate)
    texGtexelsPs: 224.0
  })
});

export function resolveGpuProfile(hint = null, { kCal0 = null, deviceKey = null } = {}) {
  const name = typeof hint === "string" ? hint.trim().toLowerCase() : "";
  const legacy = Object.values(GPU_PROFILES).find((profile) =>
    [profile.id, profile.name.toLowerCase(), profile.name.toLowerCase().replace("nvidia geforce ", "").replace(" mobile", ""),
      profile.name.toLowerCase().replace(" mobile", "")].includes(name));
  const base = hint && typeof hint === "object" ? hint : legacy ?? { id: "unknown", name: "Uncalibrated device" };
  const rates = {};
  for (const field of ["bandwidthGBps", "fp32Tflops", "fp16Tflops", "xuGopsPs", "texGtexelsPs", "vramMiB"]) {
    rates[field] = Number.isFinite(base[field]) && base[field] > 0 ? base[field] : null;
  }
  const profile = { id: base.id ?? "custom", name: base.name ?? "Custom GPU", arch: base.arch ?? null, ...rates };
  const key = deviceKey ?? base.deviceKey;
  const calibration = kCal0 ?? base.kCal0;
  if (!validCalibration(calibration, key)) return profile;
  return {
    ...profile, calibrated: true, deviceKey: key, kCal0: calibration,
    theoreticalBandwidthGBps: rates.bandwidthGBps,
    effectiveBandwidthGBps: calibration.effectiveBandwidthGBps,
    effectiveFp32Tflops: calibration.effectiveFp32Tflops,
    effectiveXuGopsPs: calibration.effectiveXuGopsPs,
    kCal0VerifiedAt: calibration.verifiedAt ?? null
  };
}

/**
 * Physical minimum DRAM byte & ALU/TEX workload estimators for canonical EEngine GPU production scopes.
 * Each rule returns `{ readBytes, writeBytes, flops, texels, activeElements, unit, note }` given viewport context.
 * Notice: estimates represent the algorithmic *minimum necessary* cold DRAM/L2-miss traffic & arithmetic so `eta`
 * (`T_floor / T_measured`) genuinely measures proximity to the hardware ceiling (never inflated to hide waste).
 */
export function alignScaledDimension(outputDim, scale) {
  if (scale >= 1) {
    return Math.max(1, Math.floor(outputDim * scale));
  }
  const raw = Math.max(1, Math.floor(outputDim * scale));
  if (outputDim < 16) {
    return raw;
  }
  const aligned = Math.max(16, Math.round((outputDim * scale) / 16) * 16);
  return Math.min(outputDim, aligned);
}

export function buildViewportContext({
  outputWidth = 1920,
  outputHeight = 1080,
  renderScale = 1.0,
  activeCacheCells = 16384,
  skyPixelFraction = 0.15,
  // GI screen probes (gi_screen_probe.ts): GI_SCREEN_PROBE_TILE = 16 px per probe; performance traces 8 and quality
  // 32 rays per probe; the temporal checkerboard traces half of the probes per frame. Pass the live values
  // (GiRenderer.cost.probesPerUpdate / profile) when known; defaults are 1080p performance, full rate.
  probeTile = 16,
  raysPerProbe = 8,
  probeCheckerboard = false,
  probeWorldMissFraction = 0.5,
  // ContactAoPass defaults to half-resolution (`quarterPixels`); pass false only when full-resolution AO is forced.
  contactAoHalfRes = true,
  cloudQuarterResFraction = 0.25,
  froxelCount = 128 * 72 * 64,
  vsmActivePages = 64,
  activeBvhPrimitives = 16384,
  // Hybrid 2B-Uber + MicroVisAttr + Sparse 8x8 Tile-Bitmask Closure Pool active pixel fractions:
  // prevents 400% screen-pixel double-counting across Fast HW MRT / Extended MRT / NativeSurface / 1/8 VT Feedback.
  hwMrtFraction = 0.86,
  microComputeFraction = 0.14,
  extClosureFraction = 0.12,
  windClusterFraction = 0.08
} = {}) {
  const internalWidth = alignScaledDimension(outputWidth, renderScale);
  const internalHeight = alignScaledDimension(outputHeight, renderScale);
  const outputPixels = outputWidth * outputHeight;
  const internalPixels = internalWidth * internalHeight;
  const quarterPixels = Math.ceil(internalWidth / 2) * Math.ceil(internalHeight / 2); // 1/2 x 1/2 = 1/4 area
  const eighthPixels = Math.ceil(internalWidth / 8) * Math.ceil(internalHeight / 8); // 1/8 x 1/8 = 1/64 area (HW VT feedback & 8x8 tiles)
  const probeGridWidth = Math.ceil(internalWidth / probeTile);
  const probeGridHeight = Math.ceil(internalHeight / probeTile);
  const probeCount = probeGridWidth * probeGridHeight;
  const tracedProbes = probeCheckerboard === null ? null : probeCheckerboard ? Math.ceil(probeGridWidth / 2) * probeGridHeight : probeCount;
  const probeOctCells = 64; // M3 unified 8x8 hemisphere octahedral atlas across performance (8 spp) and quality (32 spp)
  const pixelDenoiseDiv = raysPerProbe >= 32 || internalPixels <= 1_100_000 ? 2 : 4;
  const pixelDenoiseCount = Math.ceil(internalWidth / pixelDenoiseDiv) * Math.ceil(internalHeight / pixelDenoiseDiv);
  return {
    outputWidth,
    outputHeight,
    renderScale,
    internalWidth,
    internalHeight,
    outputPixels,
    internalPixels,
    quarterPixels,
    eighthPixels,
    tile8x8Count: eighthPixels,
    probeCount,
    tracedProbes,
    raysPerProbe,
    probeOctCells,
    pixelDenoiseCount,
    probeWorldMissFraction,
    contactAoHalfRes,
    cloudQuarterResFraction,
    froxelCount,
    vsmActivePages,
    activeBvhPrimitives,
    activeCacheCells,
    skyPixelFraction,
    hwMrtFraction,
    microComputeFraction,
    extClosureFraction,
    windClusterFraction
  };
}

const RULES = [
  {
    match: (k) => k.includes("SurfacePresentPass/") || k.includes("View/viewport output"),
    eval: (c) => ({
      activeElements: c.outputPixels,
      unit: "output-px",
      readBytes: c.outputPixels * 8 + 32 * 32 * 32 * 4, // linear HDR rgba16float + 32^3 SDR LUT
      writeBytes: c.outputPixels * 4, // swapchain bgra8unorm
      flops: c.outputPixels * 56, // exposure + Rec.709->2020 + RCAS + LogC + trilinear LUT
      texels: c.outputPixels * 2,
      note: "HDR rgba16f read -> grade/RCAS/3D-LUT -> SDR bgra8 write"
    })
  },
  {
    match: (k) => k.includes("Temporal/mip disocclusion"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (4 + 4 + 4 + 4), // curr/prev depth32f + curr/prev r32uint identity
      writeBytes: c.internalPixels * 1, // r8unorm d_safe
      flops: c.internalPixels * 32,
      texels: c.internalPixels * 8,
      note: "M6 pre-GBuffer de-occlusion MIP safety factor d_safe (prev_id + prev_depth)"
    })
  },
  {
    match: (k) => k.includes("Temporal/NativeTSR edge rcas"),
    eval: (c) => ({
      activeElements: c.outputPixels,
      unit: "output-px",
      readBytes: c.outputPixels * (8 + 2), // post-TSR HDR rgba16f + convergence rg8unorm
      writeBytes: c.outputPixels * 8, // sharpened HDR rgba16f
      flops: c.outputPixels * 56,
      texels: c.outputPixels * 6,
      note: "M6 Post-R5/Pre-DoF dual-gated RCAS (C_t * snrConfidence)"
    })
  },
  {
    match: (k) => k.includes("Temporal/NativeTSR resurrection snapshot"),
    eval: (c) => {
      const halfPx = Math.ceil(c.outputWidth / 2) * Math.ceil(c.outputHeight / 2);
      return {
        activeElements: halfPx,
        unit: "half-output-px",
        readBytes: halfPx * (8 + 2 + 4 + 4), // history rgba16f + conv rg8 + depth32f + identity r32uint
        writeBytes: halfPx * 12, // compact 12 B/px RGB9E5 + id + meta storage buffer (5.93 MiB @ 1080p)
        flops: halfPx * 24,
        texels: halfPx * 4,
        note: "M6 rolling K=6 0.5x output-res History Resurrection snapshot (12 B/px)"
      };
    }
  },
  {
    match: (k) => k.includes("NativeTaa/reconstruct"),
    eval: (c) => ({
      activeElements: c.outputPixels,
      unit: "output-px",
      readBytes: c.internalPixels * (8 + 4 + 4 + 8 + 4 + 8) + c.outputPixels * (8 + 2), // cur HDR + depth + prevDepth + seed + resp + id + prev history + prev conv
      writeBytes: c.outputPixels * (8 + 2), // output_history rgba16f (8 B) + next_convergence rg8unorm (2 B)
      flops: c.outputPixels * 120,
      texels: c.outputPixels * 7,
      note: "M6 unified 1:1 2-pass fused Prepare+Accumulate (5-tap HW Catmull-Rom + rg8 convergence + structure tensor)"
    })
  },
  {
    match: (k) => k.includes("Temporal/NativeTSR prepare"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (4 + 4 + 8 + 8 + 4 + 8), // depth + prevDepth + color + seed + response + curr/prev identity
      writeBytes: c.internalPixels * (4 + 4 + 0.5), // dilatedVelocity rg16f (4 B) + tsrMeta rgba8 (4 B) + half-res curr_raw_luma r16f (0.5 B)
      flops: c.internalPixels * 96,
      texels: c.internalPixels * 5,
      note: "M6 NativeTSR internal-res depth dilation, disocclusion, optical virtual MV & half-res raw luma preparation"
    })
  },
  {
    match: (k) => k.includes("Temporal/NativeTSR block shading"),
    eval: (c) => {
      const blocks = Math.ceil(c.internalWidth / 4) * Math.ceil(c.internalHeight / 4);
      const is1x = c.internalWidth === c.outputWidth && c.internalHeight === c.outputHeight;
      return {
        activeElements: blocks,
        unit: "internal-4x4-blocks",
        readBytes: is1x
          ? c.internalPixels * 4 + blocks * (16 + 16 + 16 + 8) // 1:1 reads half-res point input_color + 1x block depth/id + prev block/luma/rawLuma
          : c.internalPixels * (0.5 + 0.5 + 1.0) + blocks * (16 + 16), // <1.0x reads half-res curr/prev raw luma + rg16f dilated_velocity + prev block/luma
        writeBytes: blocks * (16 + 16 + 16 + (is1x ? 8 : 0)), // next_block_memory (16 B) + 4x half-res shading_change (16 B) + 4x half-res luma_history (16 B) [+ 1:1 half rawLuma 8 B]
        flops: c.internalPixels * 48 + blocks * 96,
        texels: c.internalPixels * 3 + blocks,
        note: "M6 unified 1/4x1/4 raw 5-tap sorted-set + 8-frame straightness + 4-frame log-luma instability"
      };
    }
  },
  {
    match: (k) => k.includes("Temporal/NativeTSR accumulate"),
    eval: (c) => ({
      activeElements: c.outputPixels,
      unit: "output-px",
      readBytes: c.internalPixels * (8 + 4 + 4) + c.outputPixels * (8 + 2), // input HDR + dilatedVelocity rg16f (4 B) + tsrMeta rgba8 + prev_history rgba16f + prev_convergence rg8
      writeBytes: c.outputPixels * (8 + 2), // output_history rgba16f (8 B) + next_convergence rg8unorm (2 B)
      flops: c.outputPixels * 145,
      texels: c.outputPixels * 7,
      note: "M6 unified Zero-LDS subpixel Accumulate + 5-tap HW Catmull-Rom + Jacobian rg8 convergence + structure tensor"
    })
  },
  {
    match: (k) => k.includes("SunShadow/classify & pre-march") || k.includes("Opaque deferred/sun shadow mask") || k.includes("Opaque directional/position-only resolve"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (4 + 8 + 4), // contact/scene depth + RT2 + VSM page/texel footprint
      writeBytes: c.internalPixels * 4, // packed raw vis + penumbra + active-tile append
      flops: c.internalPixels * 88,
      texels: c.internalPixels * 6,
      note: "Card H2 SunShadow Stage 1: classify + near-field pre-march + VSM 2.0 far handoff"
    })
  },
  {
    match: (k) => k.includes("SunShadow/CWBVH-8 active tiles"),
    eval: (c) => {
      const activePx = Math.round(c.internalPixels * 0.25); // sparse active edge/near-field tiles only
      return {
        activeElements: activePx,
        unit: "active-px",
        readBytes: activePx * (16 + 128), // active tile coords + depth/RT2 + inline CWBVH-8 traversal nodes/tris
        writeBytes: activePx * 4, // packed raw vis + penumbra
        flops: activePx * 320,
        texels: activePx * 2,
        note: "Card H2 SunShadow Stage 2: indirect WG 32 inline Merged-CWBVH-8 active-tile shadow trace"
      };
    }
  },
  {
    match: (k) => k.includes("SunShadow/SIGMA-Pyramid"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 16, // temporal history + dilated meta + 3-level mip pyramid
      writeBytes: c.internalPixels * 12, // history write + rgba8unorm sun shadow mask
      flops: c.internalPixels * 140,
      texels: c.internalPixels * 4,
      note: "Card H2 SunShadow Stage 3: fused temporal accum + 16x16 LDS dilate + 3-level elliptical SIGMA-Pyramid resolve (10.625 B/px)"
    })
  },
  {
    match: (k) => k.includes("MegaLights/PrepAndDirect"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 24, // DetDirect Split-MRT (0 B LDS) + half-res StochRayGen tile 128-CDF
      writeBytes: c.internalPixels * 16, // ml_det_out (8 B/px) + half-res ml_ray_req_out (8 B/px)
      flops: c.internalPixels * 120,
      texels: c.internalPixels * 4,
      note: "Card H2 MegaLightsV2 Stage 1: DetDirect (0 B LDS, 0 LTC when !hasDetRect) + half-res StochRayGen (tile 128-CDF + VNDF/MRP)"
    })
  },
  {
    match: (k) => k.includes("MegaLights/Cwbvh8Trace") || k.includes("MegaLights/VNDF split-lobe"),
    eval: (c) => ({
      activeElements: Math.ceil(c.internalPixels * 0.5),
      unit: "active-half-px",
      readBytes: Math.ceil(c.internalPixels * 0.5) * (16 + 12 + 48), // ml_ray_req + depth/rt2 + inline CWBVH-8
      writeBytes: Math.ceil(c.internalPixels * 0.5) * 4, // in-place RGB9E5 vis_rgb overwrite in ml_ray_req.x
      flops: Math.ceil(c.internalPixels * 0.5) * 220,
      texels: Math.ceil(c.internalPixels * 0.5) * 2,
      note: "Card H2 MegaLightsV2 Stage 2A: 100% active half-pixel inline CWBVH-8 shadow trace (<=62 VGPR, 0 B spill, 0 B hit buf)"
    })
  },
  {
    match: (k) => k.includes("Caustics/RefractivePhotonSplat"),
    eval: () => ({
      activeElements: 128 * 128,
      unit: "photons",
      readBytes: 128 * 128 * 160, // Merged-CWBVH-8 entry + dual-interface exit/TIR + receiver trace + depth test
      writeBytes: 128 * 128 * 48, // 2x2 bilinear fixed-point atomicAdd into half-res accum
      flops: 128 * 128 * 420,
      texels: 128 * 128,
      note: "Card I/M6 arbitrary-triangle-mesh 128x128 refractive caustic photon splat (0 Pass / 0 B when no refractive casters)"
    })
  },
  {
    match: (k) => k.includes("Caustics/BilateralResolve"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (8 + 4 + 4 + 12), // hdr_in + scene_depth + rt0 + 3x3 half-res accum
      writeBytes: c.internalPixels * 8, // hdr_out rgba16float
      flops: c.internalPixels * 96,
      texels: c.internalPixels * 4,
      note: "Card I/M6 3x3 depth-bilateral refractive caustic resolve onto opaque HDR"
    })
  },
  {
    match: (k) => k.includes("Transparency/RefractiveFrontGbuf"),
    eval: (c) => {
      const px = Math.round(c.internalPixels * 0.12);
      return {
        activeElements: px,
        unit: "refractive-px",
        readBytes: px * 16,
        writeBytes: px * 20, // rgba32uint (16 B) + depth32float (4 B)
        flops: px * 64,
        texels: px * 2,
        note: "Card I/M6 solid glass front-face refractive G-Buffer raster (0 Pass / 0 B when no transmission_factor > 0)"
      };
    }
  },
  {
    match: (k) => k.includes("Transparency/SolidGlassRefract"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (8 + 4 + 4) + Math.round(c.internalPixels * 0.12) * 192, // pass-through + glass dual-interface CWBVH-8 + screen march + off-axis fog
      writeBytes: c.internalPixels * 8, // output_hdr rgba16float
      flops: c.internalPixels * 24 + Math.round(c.internalPixels * 0.12) * 380,
      texels: c.internalPixels * 3 + Math.round(c.internalPixels * 0.12) * 8,
      note: "Card I/M6 dual-interface solid glass refraction (Snell + TIR + Beer-Lambert + off-axis Froxel media)"
    })
  },
  {
    match: (k) => k.includes("MegaLights/ShadeLitStoch"),
    eval: (c) => ({
      activeElements: Math.ceil(c.internalPixels * 0.5),
      unit: "active-half-px",
      readBytes: Math.ceil(c.internalPixels * 0.5) * (16 + 8), // ml_ray_req + lit-only Split-MRT/LTC (~15-30% lit)
      writeBytes: Math.ceil(c.internalPixels * 0.5) * 8, // in-place packed (st_d, st_s) overwrite in ml_ray_req.zw
      flops: Math.ceil(c.internalPixels * 0.5) * 80,
      texels: Math.ceil(c.internalPixels * 0.5) * 2,
      note: "Card H2 MegaLightsV2 Stage 2B: half-res Shade-Only-Lit LTC/BRDF (occluded half-pixels skip G-Buffer & LTC)"
    })
  },
  {
    match: (k) =>
      k.includes("MegaLights/TemporalAndReBlurLite") ||
      k.includes("MegaLights/ReBLUR-lite") ||
      k.includes("Opaque deferred/ReSTIR DI ReBLUR-lite"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 32, // prev RGB9E5 + ml_ray_req + ml_det + RT0/1/2/depth (10x10 LDS halo)
      writeBytes: c.internalPixels * 16, // curr RGB9E5 history (8 B/px) + rgba16float local_direct_out (8 B/px)
      flops: c.internalPixels * 150,
      texels: c.internalPixels * 6,
      note: "Card H2 MegaLightsV2 Stage 3: fused deterministic split-lobe temporal + 10x10 LDS 3x3 ReBLUR-lite (<=38 VGPR, 2.0 KiB LDS)"
    })
  },
  {
    match: (k) => k.includes("SharedShadowVolume/froxel"),
    eval: (c) => {
      const froxels = 64 * 36 * 32;
      return {
        activeElements: froxels,
        unit: "froxel",
        readBytes: froxels * (8 + 32), // prev 64x36x32 rgba16float + 0.5 ray/froxel CWBVH-8/VSM/Cloud BSM
        writeBytes: froxels * 8, // curr 64x36x32 rgba16float
        flops: froxels * 180,
        texels: froxels * 3,
        note: "Card H2 Pillar 4: shared 64x36x32 rgba16float shadow volume (1.125 MiB, 0.5 ray/froxel)"
      };
    }
  },
  {
    match: (k) => k.includes("Opaque deferred/GI half-res resolve"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 24 + c.probeCount * 40, // depth/normal + screen-probe SH/meta
      writeBytes: c.quarterPixels * 12, // half-res diffuse irradiance + skyVis/AO
      flops: c.quarterPixels * 128,
      texels: c.quarterPixels * 5,
      note: "Half-res bilateral screen-probe SH interpolation"
    })
  },
  {
    match: (k) => k.includes("GI/rough specular"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 24 + c.probeCount * 64 * 8, // half-res normal/roughness/depth + 8x8 octFiltered
      writeBytes: c.quarterPixels * 8, // half-res glossy local bounce + directional sky visibility
      flops: c.quarterPixels * 144,
      texels: c.quarterPixels * 6,
      note: "Half-res directional glossy screen-probe cone + high-res Sky-Cloud IBL factorization"
    })
  },
  {
    match: (k) => k.includes("Opaque deferred/VBAO half-res"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.internalPixels * 4 + c.quarterPixels * 12, // 16x16 full-res depth tile preload + half-res RT1/RT2 + outer HZB taps
      writeBytes: c.quarterPixels * 8, // rg32uint (vis, so_base, so_coat, surf_oct4, bent_oct8, f16_z)
      flops: c.quarterPixels * 260, // unrolled 16-tap rational-horizon bitmask + HZB < 0.35 m + dual-lobe Bitmask-GGX
      xuOps: c.quarterPixels * 72, // TU106 pipe_xu (rcp/sin/cos/F2I/POPC) physical floor after 0-inverseSqrt refactor
      texels: c.quarterPixels * 14,
      note: "Ultra-lean half-res 32-bit VBAO + HZB < 0.35 m + Bitmask-GGX (pipe_xu + DRAM modeled)"
    })
  },
  {
    match: (k) => k.includes("Opaque deferred/GI & environment"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 24 + c.quarterPixels * 24, // Split-MRT G-Buffer + depth + shadow + half-res GI/SSSR/VBAO LDS tiles
      writeBytes: c.internalPixels * 8, // lit HDR rgba16float
      flops: c.internalPixels * 256, // BSDF sun + GI + zero-barrier 6x6 LDS VBAO upsample + SSSR/IBL
      texels: c.internalPixels * 12,
      note: "Full-screen deferred BSDF sun + GI + 6x6 LDS VBAO upsample + SSSR/IBL composition"
    })
  },
  {
    match: (k) => k.includes("Opaque deferred/local lights & VSM"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 24, // G-Buffer + depth + clustered/tiled light list + local VSM
      writeBytes: c.internalPixels * 8, // HDR additive RMW (read counted in readBytes)
      flops: c.internalPixels * 210,
      texels: c.internalPixels * 4,
      note: "Deferred local lights + local VSM shadow evaluation"
    })
  },
  {
    match: (k) => k.includes("ContactAO/horizon"),
    eval: (c) => {
      const aoPx = c.contactAoHalfRes === false ? c.internalPixels : c.quarterPixels;
      return {
        activeElements: aoPx,
        unit: c.contactAoHalfRes === false ? "internal-px" : "quarter-px",
        readBytes: aoPx * (4 + 4), // reverse-Z depth + packed G-Buffer normal
        writeBytes: aoPx * 1, // r8unorm contact AO
        flops: aoPx * 192,
        texels: aoPx * 10,
        note: "Single-pass horizon contact AO + LDS bilateral filter (default half-res quarter-px)"
      };
    }
  },
  {
    match: (k) => k.includes("XeGTAO/prefilter") || k.includes("XeGtaoPreparationPass"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 4,
      writeBytes: Math.round(c.internalPixels * 4 * 1.333),
      flops: c.internalPixels * 24,
      texels: c.internalPixels * 2,
      note: "XeGTAO view-depth mip pyramid build"
    })
  },
  {
    match: (k) => k.includes("XeGTAO/Main") || k.includes("XeGtaoMainPass"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 8,
      writeBytes: c.internalPixels * 2, // raw AO + edge guide
      flops: c.internalPixels * 240,
      texels: c.internalPixels * 14,
      note: "XeGTAO slice/horizon integral"
    })
  },
  {
    match: (k) => k.includes("XeGTAO/Filter") || k.includes("XeGTAO/Resolve") || k.includes("XeGtaoFilterPass"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 2,
      writeBytes: c.internalPixels * 1,
      flops: c.internalPixels * 48,
      texels: c.internalPixels * 5,
      note: "XeGTAO edge-preserving spatial denoise"
    })
  },
  {
    match: (k) => k.includes("XeGTAO/Temporal"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (1 + 4 + 4 + 2), // cur AO + depth + vel + prev AO/history
      writeBytes: c.internalPixels * 2,
      flops: c.internalPixels * 40,
      texels: c.internalPixels * 3,
      note: "XeGTAO temporal accumulation"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/ClassifyBinSort"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 16, // Split-MRT surface + depth + curvature quad
      writeBytes: c.quarterPixels * 12, // compact workSurface + 64-bin sorted ray queue
      flops: c.quarterPixels * 64,
      texels: c.quarterPixels * 4,
      note: "Hybrid reflections tile classify, curvature estimation & 1-pass 64-bin direction-roughness sort"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/TraceHiz"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 16,
      writeBytes: c.quarterPixels * 8,
      flops: c.quarterPixels * 160,
      texels: c.quarterPixels * 10,
      note: "Hybrid reflections Hi-Z screen-space traversal"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/TraceSdf"),
    eval: (c) => ({
      activeElements: Math.round(c.quarterPixels * 0.25),
      unit: "offscreen-rough-ray",
      readBytes: Math.round(c.quarterPixels * 0.25 * 32),
      writeBytes: Math.round(c.quarterPixels * 0.25 * 8),
      flops: Math.round(c.quarterPixels * 0.25 * 240),
      texels: Math.round(c.quarterPixels * 0.25 * 16),
      note: "Hybrid reflections off-screen L0/L1/L2 World SDF traversal"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/TraceGeometry"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 20,
      writeBytes: c.quarterPixels * 8,
      flops: c.quarterPixels * 240,
      texels: c.quarterPixels * 10,
      note: "Hybrid reflections <=40-VGPR direction-sorted Hi-Z & Merged-CWBVH-8 pure geometry traversal"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/ShadeWorld") || k.includes("HybridReflectionsRuntime/Refl/ShadeHits"),
    eval: (c) => ({
      activeElements: Math.round(c.quarterPixels * 0.4),
      unit: "offscreen-hit",
      readBytes: Math.round(c.quarterPixels * 0.4 * 24),
      writeBytes: Math.round(c.quarterPixels * 0.4 * 12),
      flops: Math.round(c.quarterPixels * 0.4 * 200),
      texels: Math.round(c.quarterPixels * 0.4 * 6),
      note: "Hybrid reflections compacted off-screen world-hit shading"
    })
  },
  {
    match: (k) => k.includes("SssrRuntime/Refl/Trace") || k.includes("HybridReflectionsRuntime/Refl/Trace"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * (12 + 16), // HZB mips + normal/roughness + prev lit HDR hits
      writeBytes: c.quarterPixels * 8, // raw specular hit radiance + hit mask
      flops: c.quarterPixels * 360,
      texels: c.quarterPixels * 18,
      note: "Hybrid reflections hierarchical screen-space & world fallback ray trace"
    })
  },
  {
    match: (k) => k.includes("SssrRuntime/Refl/Denoise") || k.includes("HybridReflectionsRuntime/Refl/Denoise"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 20, // raw hit + prev history + velocity + roughness
      writeBytes: c.quarterPixels * 16, // temporal history + resolved specular
      flops: c.quarterPixels * 140,
      texels: c.quarterPixels * 5,
      note: "Hybrid reflections temporal-spatial reuse & variance clamp"
    })
  },
  {
    match: (k) => k.includes("HybridReflectionsRuntime/Refl/SpatialPolish"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 20, // resolved radiance + workSurface + workCoords
      writeBytes: c.quarterPixels * 8, // polished rgba16float output
      flops: c.quarterPixels * 96,
      texels: c.quarterPixels * 5,
      note: "Hybrid reflections post-temporal spatial polish (Scope 394, isolated from Refl/Denoise)"
    })
  },
  {
    match: (k) => k.includes("HierarchicalZBuffer/build") || k.includes("NearestDepth/reverse-Z mip"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 4,
      writeBytes: Math.round(c.internalPixels * 4 * 0.334),
      flops: c.internalPixels * 8,
      texels: c.internalPixels,
      note: "Single-pass SPD reverse-Z depth mip pyramid"
    })
  },
  {
    match: (k) => k.includes("Geometry/2B Depth+ID prepass") || k.includes("NativeVisibilityPass"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 4, // vertex/index cluster stream lower bound
      writeBytes: c.internalPixels * (8 + 4), // rg32uint visibility + depth32float
      flops: c.internalPixels * 64,
      texels: 0,
      note: "Visibility buffer (rg32uint) + Reverse-Z depth raster"
    })
  },
  {
    match: (k) => k.includes("Geometry/2B TileClosurePreAlloc"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 8, // rg32uint visibility + L1-cached instance/raster directory
      writeBytes: Math.round((c.internalPixels / 64) * 32 * c.extClosureFraction), // 32 B/tile dual-bitmap POPC headers for active extended tiles
      flops: c.internalPixels * 16,
      texels: 0,
      note: "8x8 tile dual-bitmap POPC pre-allocation for lock-free 16 B Extended-Sparse HW MRT"
    })
  },
  {
    match: (k) => k.includes("NativeExecutionBins/") || k.includes("NativeRasterWorkPartitions/") || k.includes("NativeTemporalSeed/"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 8, // rg32uint visibility / temporal seed key
      writeBytes: Math.round(c.internalPixels * 4.25), // compact material tile lists + indirect args
      flops: c.internalPixels * 24,
      texels: 0,
      note: "Material/seed tile classification & bin compaction"
    })
  },
  {
    match: (k) => k.includes("Geometry/HW 1/8 VT Feedback"),
    eval: (c) => ({
      activeElements: c.eighthPixels,
      unit: "eighth-px",
      readBytes: c.eighthPixels * 12, // 1/8x1/8 depth/vis + cluster UV attributes (zero BCn texture samples)
      writeBytes: c.eighthPixels * 4, // 1/8x1/8 u32 vt_feedback page request
      flops: c.eighthPixels * 64,
      texels: 0,
      note: "1/8x1/8 resolution hardware stochastic dual-mip VT page feedback (1/64 internal pixels)"
    })
  },
  {
    match: (k) => k.includes("Geometry/2B Wind Velocity"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.windClusterFraction));
      return {
        activeElements: px,
        unit: "wind-px",
        readBytes: px * 16,
        writeBytes: px * 4,
        flops: px * 72,
        texels: 0,
        note: "WPO/foliage cluster motion-vector velocity sub-pass"
      };
    }
  },
  {
    match: (k) => k.includes("NativeSurface/MicroVisAttrInterpolate"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.microComputeFraction));
      return {
        activeElements: px,
        unit: "micro-px",
        readBytes: px * 16, // rg32uint vis + V5 compressed cluster vertex/index attributes
        writeBytes: px * 16, // compact perspective-correct UV + analytic ddx/ddy + oct normal/tangent
        flops: px * 96,
        texels: 0,
        note: "idTech-8-style <=36-VGPR decoupled micro-triangle attribute & analytic gradient interpolation"
      };
    }
  },
  {
    match: (k) => k.includes("NativeSurface/TileClosureShade"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.extClosureFraction));
      return {
        activeElements: px,
        unit: "closure-px",
        readBytes: c.tile8x8Count * 16 + px * 16, // active ext tile queue + interpolated attributes + BCn VT
        writeBytes: c.tile8x8Count * 32 + px * 20, // 32 B 8x8 dual-bitmask POPC header + 16-32 B variable OpenPBR closure slabs
        flops: px * 144,
        texels: px * 3,
        note: "8x8 Dual-Bitmask (POPC) Variable-Slab (0/16/32 B) sparse OpenPBR closure pool evaluation"
      };
    }
  },
  {
    match: (k) => k.includes("Geometry/2B Fast HW MRT") || k.includes("Geometry/2B-Uber Fast HW MRT"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.hwMrtFraction));
      return {
        activeElements: px,
        unit: "hw-mrt-px",
        readBytes: px * 12, // Early-Z equal depth + visibility winner identity guard + shared VT BCn atlases
        writeBytes: px * 16, // compact Split-MRT G-Buffer (RT0 + RT1 + RT2 = 16 B/px)
        flops: px * 120,
        texels: px * 4,
        note: "Scheme 2B-Uber zero-switch VT hardware Early-Z Split-MRT surface shading"
      };
    }
  },
  {
    match: (k) => k.includes("Geometry/2B Extended HW MRT"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.extClosureFraction));
      return {
        activeElements: px,
        unit: "ext-mrt-px",
        readBytes: px * 12,
        writeBytes: px * 32, // legacy RT0..RT3 (32 B color, 40 B total non-Core attachment bytes; retired in G)
        flops: px * 160,
        texels: px * 5,
        note: "Legacy Extended HW MRT (slated for retirement in favor of 8x8 Sparse Tile Closure Pool)"
      };
    }
  },
  {
    match: (k) => k.includes("NativeSurface/"),
    eval: (c) => {
      const px = Math.max(1, Math.round(c.internalPixels * c.microComputeFraction));
      return {
        activeElements: px,
        unit: "micro-px",
        readBytes: px * 16, // micro-triangle attributes + shared VT BCn atlases + 512^2 WorldWeatherClipmap
        writeBytes: px * 16, // compact Split-MRT G-Buffer (RT0 + RT1 + RT2 = 16 B/px)
        flops: px * 140,
        texels: px * 4,
        note: "Micro-triangle / MASK compute surface shading (exposes !usesVt / 24-class spill when p50Ms bloats)"
      };
    }
  },
  {
    match: (k) => k.includes("Environment/Sky-Only Early-Z"),
    eval: (c) => {
      const skyPx = Math.round(c.internalPixels * c.skyPixelFraction);
      return {
        activeElements: skyPx,
        unit: "sky-px",
        readBytes: c.internalPixels * 4 + skyPx * 4, // Early-Z depth check + SkyView LUT
        writeBytes: skyPx * 8,
        flops: skyPx * 48,
        texels: skyPx * 2,
        note: "Early-Z sky-only physical atmosphere resolve"
      };
    }
  },
  {
    match: (k) => k.includes("Environment/empty input clear"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: 0, // ZeroGeometryEnvironment.ts:61 loadOp: "clear" render pass (zero reads, zero draws)
      writeBytes: c.internalPixels * (8 + 4), // rgba16float empty opaque + depth32float clear store
      flops: 0,
      texels: 0,
      note: "Zero-geometry empty opaque rgba16float + depth32float clear render pass"
    })
  },
  {
    match: (k) => k.includes("EnvironmentResolvePass/"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * (8 + 4 + 8), // pre-fog HDR + depth + integrated cloud/fog
      writeBytes: c.internalPixels * 8, // resolved environment HDR
      flops: c.internalPixels * 48,
      texels: c.internalPixels * 4,
      note: "Unified sky, cloud & volumetric fog radiative segment composition"
    })
  },
  {
    match: (k) => k.includes("Foliage/bend screen-space shadows"),
    eval: (c) => ({
      activeElements: c.internalPixels,
      unit: "internal-px",
      readBytes: c.internalPixels * 4, // reverse-Z depth buffer wavefront march
      writeBytes: c.internalPixels * 1, // r8unorm contact shadow mask
      flops: c.internalPixels * 48,
      texels: c.internalPixels * 2,
      note: "Bend studio wavefront screen-space contact shadow compute pass"
    })
  },
  {
    match: (k) => k.includes("AtmosphereLutResources/"),
    eval: () => {
      const lutTexels = 256 * 64 + 192 * 108 + 32 * 32 * 32;
      return {
        activeElements: lutTexels,
        unit: "lut-texels",
        readBytes: lutTexels * 8,
        writeBytes: lutTexels * 8,
        flops: lutTexels * 192,
        texels: lutTexels * 8,
        note: "Physical atmosphere transmittance, multi-scatter, SkyView & AerialPerspective LUT update"
      };
    }
  },
  {
    match: (k) => k.includes("Cloud/solar BSM"),
    eval: () => {
      const bsmTexels = 3 * 256 * 256;
      return {
        activeElements: bsmTexels,
        unit: "bsm-texels",
        readBytes: bsmTexels * 8,
        writeBytes: bsmTexels * 8,
        flops: bsmTexels * 256,
        texels: bsmTexels * 16,
        note: "Multi-cascade volumetric cloud Beer-Shadow Map optical depth march"
      };
    }
  },
  {
    match: (k) => k.includes("Cloud/view integration") || k.includes("Cloud/initial integration") || k.includes("Cloud/repair integration"),
    eval: (c) => {
      const cloudRays = Math.max(1, Math.round(c.internalPixels * c.cloudQuarterResFraction));
      return {
        activeElements: cloudRays,
        unit: "cloud-rays",
        readBytes: cloudRays * 32,
        writeBytes: cloudRays * 16,
        flops: cloudRays * 640,
        texels: cloudRays * 48,
        note: "Volumetric cloud dual-scattering ray march"
      };
    }
  },
  {
    match: (k) => k.includes("Cloud/temporal resolve") || k.includes("Cloud/reconstruction") || k.includes("Cloud/history classify") || k.includes("Opaque endpoint ") || k.includes("Cloud/demand") || k.includes("Cloud/initial queue") || k.includes("Cloud/repair "),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 24,
      writeBytes: c.quarterPixels * 16,
      flops: c.quarterPixels * 96,
      texels: c.quarterPixels * 6,
      note: "Volumetric cloud temporal classification, endpoint repair & bilateral reconstruction"
    })
  },
  {
    match: (k) => k.includes("CloudIBL/") || k.includes("PhysicalSkyIblResources/"),
    eval: () => {
      const octTexels = 128 * 128;
      return {
        activeElements: octTexels,
        unit: "ibl-texels",
        readBytes: octTexels * 16,
        writeBytes: octTexels * 12,
        flops: octTexels * 320,
        texels: octTexels * 16,
        note: "Unified dynamic Sky-Cloud-Lightning octahedral IBL & SH-L2 field update"
      };
    }
  },
  {
    match: (k) => k.includes("FogView/inject") || k.includes("Fog/source injection") || k.includes("Fog/media coefficients") || k.includes("Fog/local light receiver union"),
    eval: (c) => ({
      activeElements: c.froxelCount,
      unit: "froxels",
      readBytes: c.froxelCount * 24,
      writeBytes: c.froxelCount * 16,
      flops: c.froxelCount * 192,
      texels: c.froxelCount * 6,
      note: "3D Froxel media coefficients, sun/cloud BSM, local light & GI multi-scatter injection"
    })
  },
  {
    match: (k) => k.includes("FogView/integrate") || k.includes("Camera joint transmission prefix"),
    eval: (c) => ({
      activeElements: c.froxelCount,
      unit: "froxels",
      readBytes: c.froxelCount * 8,
      writeBytes: c.froxelCount * 8,
      flops: c.froxelCount * 32,
      texels: c.froxelCount,
      note: "3D Froxel Beer-Lambert front-to-back segment prefix integration (T_AB, S_AB)"
    })
  },
  {
    match: (k) => k.includes("WorldWeatherClipmap/"),
    eval: () => {
      const cells = 512 * 512;
      return {
        activeElements: cells,
        unit: "clipmap-texels",
        readBytes: cells * 12,
        writeBytes: cells * 8,
        flops: cells * 72,
        texels: cells * 2,
        note: "M5 persistent 512x512 camera-anchored WorldWeatherClipmap spatial wetness/puddle/snow/eave integration"
      };
    }
  },
  {
    match: (k) => k.includes("VsmReceiverDemandPass/") || k.includes("LocalVSM/demand"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.internalPixels * 4, // depth buffer demand classification
      writeBytes: 16384 * 4, // virtual page request flags
      flops: c.quarterPixels * 32,
      texels: c.quarterPixels,
      note: "VSM receiver depth scan & virtual page demand marking"
    })
  },
  {
    match: (k) => k.includes("VsmAtlasRasterPass/") || k.includes("VsmGeometryRaster/") || k.includes("VSM/static-layer") || k.includes("LocalVSM/raster"),
    eval: (c) => {
      const shadowTexels = c.vsmActivePages * 128 * 128;
      return {
        activeElements: shadowTexels,
        unit: "vsm-texels",
        readBytes: shadowTexels * 4,
        writeBytes: shadowTexels * 4,
        flops: shadowTexels * 64,
        texels: 0,
        note: "VSM / LocalVSM physical page-confined depth rasterization"
      };
    }
  },
  {
    match: (k) => k.includes("VsmAllocatePagesPass/") || k.includes("VsmDepthBoundsPass/") || k.includes("VsmInvalidationPass/") || k.includes("VsmSamplingPublicationPass/") || k.includes("VSM/selected dirty hierarchy") || k.includes("LocalVSM/allocate"),
    eval: () => {
      const pages = 16384;
      return {
        activeElements: pages,
        unit: "vsm-pages",
        readBytes: pages * 16,
        writeBytes: pages * 16,
        flops: pages * 48,
        texels: 0,
        note: "VSM virtual page allocation, dirty invalidation & HZB bounds maintenance"
      };
    }
  },
  {
    match: (k) => k.includes("Transparency/"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 16,
      writeBytes: c.quarterPixels * 16,
      flops: c.quarterPixels * 128,
      texels: c.quarterPixels * 4,
      note: "Layered OIT / Separate Translucency shading & composite lower bound"
    })
  },
  {
    match: (k) => k.includes("BloomPass/") || k.includes("LocalExposure/"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "quarter-px",
      readBytes: c.quarterPixels * 8,
      writeBytes: c.quarterPixels * 8,
      flops: c.quarterPixels * 64,
      texels: c.quarterPixels * 5,
      note: "Post-process HDR bloom / local-exposure pyramid stage"
    })
  },
  {
    match: (k) => k.includes("ViewGeometryExecution/Geometry/first traversal") || k.includes("ViewGeometryExecution/Geometry/second traversal"),
    eval: () => {
      const workItems = 65536;
      return {
        activeElements: workItems,
        unit: "vg-clusters",
        readBytes: workItems * 64,
        writeBytes: workItems * 32,
        flops: workItems * 96,
        texels: 0,
        note: "Two-phase Virtual Geometry BVH/DAG traversal & HZB occlusion culling"
      };
    }
  },
  {
    match: (k) => k.includes("ViewGeometryExecution/Geometry/frozen instances"),
    eval: () => {
      const instances = 16384;
      return {
        activeElements: instances,
        unit: "instances",
        readBytes: instances * 128,
        writeBytes: instances * 32,
        flops: instances * 64,
        texels: 0,
        note: "Frozen instance transform/bounds & frustum visibility preparation"
      };
    }
  },
  {
    match: (k) => k.includes("HierarchicalWorkGenerator/") || k.includes("MeshletWorkCandidate/") || k.includes("ShadowMeshletBounds/") || k.includes("FrameGeometryVertices/") || k.includes("GeometryQueryWorkingSet/"),
    eval: () => {
      const workItems = 65536;
      return {
        activeElements: workItems,
        unit: "vg-clusters",
        readBytes: workItems * 64,
        writeBytes: workItems * 32,
        flops: workItems * 96,
        texels: 0,
        note: "Virtual Geometry hierarchical BVH/DAG culling, meshlet candidate compaction & query working set"
      };
    }
  },
  {
    match: (k) => k.includes("LocalLightWorkGenerator/"),
    eval: (c) => {
      const tiles = Math.ceil(c.internalWidth / 16) * Math.ceil(c.internalHeight / 16);
      return {
        activeElements: tiles,
        unit: "light-tiles",
        readBytes: tiles * 64,
        writeBytes: tiles * 32,
        flops: tiles * 128,
        texels: 0,
        note: "Local light tile-slice culling and active worklist generation"
      };
    }
  },
  {
    match: (k) => k.includes("VirtualTextureFeedback/"),
    eval: (c) => ({
      activeElements: c.eighthPixels,
      unit: "vt-feedback-px",
      readBytes: c.eighthPixels * 4,
      writeBytes: c.eighthPixels * 4,
      flops: c.eighthPixels * 16,
      texels: 0,
      note: "Virtual texture feedback buffer tile reduction & residency request packing"
    })
  },
  {
    match: (k) => k.includes("PrecipitationOcclusionPass/"),
    eval: () => {
      const texels = 512 * 512;
      return {
        activeElements: texels,
        unit: "occ-texels",
        readBytes: texels * 4,
        writeBytes: texels * 4,
        flops: texels * 16,
        texels: 0,
        note: "512x512 top-down orthographic roof shelter / precipitation occlusion depth map"
      };
    }
  },
  {
    match: (k) => k.includes("PrecipitationPass/") || k.includes("LightningBoltPass/"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "weather-fx",
      readBytes: c.quarterPixels * 8,
      writeBytes: c.quarterPixels * 8,
      flops: c.quarterPixels * 32,
      texels: c.quarterPixels,
      note: "3D precipitation simulation/render or forked lightning bolt pass"
    })
  },
  {
    match: (k) => k.includes("GroundCoverPass/") || k.includes("OctahedralImpostorPass/"),
    eval: (c) => ({
      activeElements: c.quarterPixels,
      unit: "foliage-px",
      readBytes: c.quarterPixels * 24,
      writeBytes: c.quarterPixels * 16,
      flops: c.quarterPixels * 96,
      texels: c.quarterPixels * 4,
      note: "Instanced ground-cover grass / distant octahedral tree impostor pass"
    })
  },
  {
    match: (k) => k.includes("GI/LBVH build & refit"),
    eval: (c) => ({
      activeElements: c.activeBvhPrimitives,
      unit: "bvh-primitives",
      readBytes: c.activeBvhPrimitives * 64,
      writeBytes: c.activeBvhPrimitives * 64,
      flops: c.activeBvhPrimitives * 192,
      texels: 0,
      note: "GPU Morton radix sort + BVH/CWBVH internal node refit"
    })
  },
  {
    match: (k) => k.includes("GI/screen march"),
    eval: (c) => {
      const rays = c.tracedProbes * c.raysPerProbe; // real traced probes x rays per probe
      return {
        activeElements: rays,
        unit: "probe-rays",
        readBytes: c.probeCount * 32 + rays * 12, // probe geometry + HZB/prevLit samples
        writeBytes: rays * 8,
        flops: rays * 160,
        texels: rays * 8,
        note: "Screen-probe 8x8 octahedral HiZ ray march"
      };
    }
  },
  {
    match: (k) => k.includes("GI/world trace") || k.includes("GI/screen world resolve"),
    eval: (c) => {
      const rays = Math.max(1, Math.round(c.tracedProbes * c.raysPerProbe * c.probeWorldMissFraction));
      return {
        activeElements: rays,
        unit: "sdf-rays",
        readBytes: rays * 32, // sparse SDF page table + 3D brick trilinear + surface cache hash lookup
        writeBytes: rays * 8,
        flops: rays * 260,
        texels: rays * 10,
        note: "Two-level sparse World SDF sphere-tracing & SurfaceCache lookup (off-screen miss subset)"
      };
    }
  },
  {
    match: (k) => k.includes("GI/screen hit resolve"),
    eval: (c) => {
      const rays = c.tracedProbes * c.raysPerProbe;
      return {
        activeElements: rays,
        unit: "probe-rays",
        readBytes: rays * 16, // hit coords + prevLit radiance / sky visibility
        writeBytes: rays * 8, // resolved probe ray radiance + distance
        flops: rays * 96,
        texels: rays * 2,
        note: "Screen-probe per-ray screen/world hit radiance & sky-visibility resolve"
      };
    }
  },
  {
    match: (k) => k.includes("GI/screen probe placement") || k.includes("GI/screen cache store") || k.includes("GI/screen probe reproject"),
    eval: (c) => ({
      activeElements: c.probeCount,
      unit: "probes",
      readBytes: c.probeCount * 64, // depth/normal tile + previous probe header
      writeBytes: c.probeCount * 32, // placed/reprojected probe header or world-cache feedback entry
      flops: c.probeCount * 128,
      texels: c.probeCount * 2,
      note: "Screen-probe per-tile placement, temporal reprojection & world-cache feedback"
    })
  },
  {
    match: (k) => k.includes("GI/screen miss sort"),
    eval: (c) => {
      const misses = Math.max(1, Math.round(c.tracedProbes * c.raysPerProbe * c.probeWorldMissFraction));
      return {
        activeElements: misses,
        unit: "miss-rays",
        readBytes: misses * 8,
        writeBytes: misses * 8,
        flops: misses * 24,
        texels: 0,
        note: "64-bin prefix sum + octahedral world-miss scatter"
      };
    }
  },
  {
    match: (k) => k.includes("GI/screen oct temporal"),
    eval: (c) => {
      const octCells = c.probeOctCells ?? 64;
      return {
        activeElements: c.probeCount * octCells,
        unit: "probe-texels",
        readBytes: c.probeCount * octCells * 16 + c.probeCount * 32,
        writeBytes: c.probeCount * octCells * 8,
        flops: c.probeCount * octCells * 72,
        texels: c.probeCount * octCells * 2,
        note: "Screen-probe octahedral directional temporal update"
      };
    }
  },
  {
    match: (k) => k.includes("GI/screen oct spatial") || k.includes("GI/screen project"),
    eval: (c) => {
      const octCells = c.probeOctCells ?? 64;
      return {
        activeElements: c.probeCount * octCells,
        unit: "probe-texels",
        readBytes: c.probeCount * octCells * (8 + 4) * 5 + c.probeCount * 32, // 5-tap axial (oct_cur 8B + oct_sky 4B)
        writeBytes: c.probeCount * (octCells * 8 + 64), // octFiltered + SH_local + SH_env + world-cache feedback
        flops: c.probeCount * octCells * 112,
        texels: c.probeCount * octCells * 5,
        note: "Screen-probe 5-tap axial 8x8 octahedral reuse + SH projection + world-cache feedback"
      };
    }
  },
  {
    match: (k) => k.includes("GI/screen probe SH spatial") || k.includes("GI/screen probe env SH spatial"),
    eval: (c) => ({
      activeElements: c.probeCount,
      unit: "probes",
      readBytes: c.probeCount * 64 * 5, // coplanar probe SH-L1 neighborhood
      writeBytes: c.probeCount * 48,
      flops: c.probeCount * 144,
      texels: 0,
      note: "Coplanar probe-space SH-L1 spatial à-trous pass"
    })
  },
  {
    match: (k) => k.includes("GI/screen edge stabilize"),
    eval: (c) => {
      const px = c.pixelDenoiseCount ?? c.quarterPixels;
      return {
        activeElements: px,
        unit: "gi-px",
        readBytes: px * (16 + 16 + 8) + c.probeCount * 96, // depth/normal + prev GI history + probe SH-L1
        writeBytes: px * 16, // decoupled local + sky half/quarter-res GI output
        flops: px * 160,
        texels: px * 4,
        note: "16x16 LDS edge-preserving probe SH reconstruction & temporal stabilizer"
      };
    }
  },
  {
    match: (k) => k.startsWith("GI/GI/screen") || k.includes("GI/screen "),
    eval: (c) => ({
      activeElements: c.probeCount * 64,
      unit: "probe-texels",
      readBytes: c.probeCount * 64 * 8,
      writeBytes: c.probeCount * 64 * 8,
      flops: c.probeCount * 64 * 64,
      texels: c.probeCount * 64 * 2,
      note: "Screen-probe 8x8 octahedral spatial/temporal filter & denoise"
    })
  },
  {
    match: (k) => k.includes("GI/world cache update"),
    eval: (c) => {
      // M0 calibrated workload: each updated SHaRC cell performs sun shadow (VSM 16-tap / SDF march),
      // up to 4 multi-bounce SDF rays + SHaRC hash lookup + 4-draw RIS local-light shadow rays.
      const cells = Math.max(1, c.activeCacheCells);
      return {
        activeElements: cells,
        unit: "updated-sharc-cells",
        readBytes: cells * 512, // 80 B cell + SDF page/bricks + VSM/local light records + neighbor hash probes
        writeBytes: cells * 80, // updated 80 B SHaRC cell writeback
        flops: cells * 3200,
        texels: cells * 64, // 16-tap VSM + multi-bounce 3D SDF trilinear steps
        note: "SHaRC 2.0 multi-bounce world cache update (sun VSM/SDF + 4-bounce SDF + RIS local lights)"
      };
    }
  },
  {
    match: (k) => k.includes("GI/world ") || k.includes("GI/World"),
    eval: (c) => ({
      activeElements: c.activeCacheCells,
      unit: "cache-cells",
      readBytes: c.activeCacheCells * 96,
      writeBytes: c.activeCacheCells * 32,
      flops: c.activeCacheCells * 640,
      texels: c.activeCacheCells * 12,
      note: "World SDF maintenance + SurfaceCache birth/decay/hash housekeeping"
    })
  }
];

function round(v, d = 4) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return null;
  }
  const k = 10 ** d;
  return Math.round(v * k) / k;
}

/**
 * Compute theoretical physical floor T_floor (ms) and Roofline efficiency eta = T_floor / T_measured
 * for a single GPU scope `{ owner, name, p50Ms, p95Ms, p99Ms, meanMs }`.
 */
export function computeScopeRoofline(scope, gpuProfile, viewportCtx) {
  const key = scope.owner && !scope.name.startsWith(`${scope.owner}/`) ? `${scope.owner}/${scope.name}` : scope.name;
  const variableWork = ["GI/screen probes fused", "Refl/HitLight", "Refl/HitLightOverflow", "Refl/TraceCwbvh8", "Refl/ShadeScreen"].some(name => key.endsWith(name)) ||
    (viewportCtx.activeCacheCells === null && key.includes("GI/world cache")) ||
    (viewportCtx.tracedProbes === null && /GI[/]screen (march|miss sort|world resolve|hit resolve)/.test(key));
  const rule = variableWork ? null : RULES.find((r) => r.match(key));
  const p50Ms = scope.p50Ms ?? scope.p50 ?? 0;
  const p95Ms = scope.p95Ms ?? scope.p95 ?? p50Ms;
  const p99Ms = scope.p99Ms ?? scope.p99 ?? p95Ms;

  if (!rule || !(gpuProfile.effectiveBandwidthGBps ?? gpuProfile.bandwidthGBps)) {
    return {
      key,
      owner: scope.owner ?? null,
      name: scope.name,
      modeled: false,
      p50Ms: round(p50Ms),
      p95Ms: round(p95Ms),
      p99Ms: round(p99Ms),
      tFloorMs: null,
      eta: null,
      wasteMs: null,
      bottleneck: "Unmodeled (Scene/Geometry-Dependent)",
      status: "UNCOVERED",
      note: variableWork ? "Missing same-submission variant work / cost evidence; no budget proxy" : "Missing traffic or device model"
    };
  }

  const w = rule.eval(viewportCtx);
  const dramBytes = w.readBytes + w.writeBytes;
  // M0 K-CAL0: use empirical STREAM-WGSL effective bandwidth when calibrated, else theoretical peak.
  const bwDenom = (gpuProfile.effectiveBandwidthGBps ?? gpuProfile.bandwidthGBps) * 1e9;
  const aluRate = gpuProfile.effectiveFp32Tflops ?? gpuProfile.fp32Tflops;
  const xuRate = gpuProfile.effectiveXuGopsPs ?? gpuProfile.xuGopsPs;
  const missingRates = [!aluRate && w.flops && "alu", !xuRate && w.xuOps && "xu", !gpuProfile.texGtexelsPs && w.texels && "texture"].filter(Boolean);
  const aluDenom = aluRate ? aluRate * 1e12 : Infinity;
  const xuDenom = xuRate ? xuRate * 1e9 : Infinity;
  const texDenom = gpuProfile.texGtexelsPs ? gpuProfile.texGtexelsPs * 1e9 : Infinity;
  const tBwMs = (dramBytes / bwDenom) * 1e3;
  const tAluMs = ((w.flops ?? 0) / aluDenom) * 1e3;
  const tXuMs = ((w.xuOps ?? 0) / xuDenom) * 1e3;
  const tTexMs = ((w.texels ?? 0) / texDenom) * 1e3;
  const tFloorMs =
    Array.isArray(w.serialParts) && w.serialParts.length > 0
      ? w.serialParts.reduce((acc, part) => {
          const pBw = (((part.readBytes ?? 0) + (part.writeBytes ?? 0)) / bwDenom) * 1e3;
          const pAlu = ((part.flops ?? 0) / aluDenom) * 1e3;
          const pXu = ((part.xuOps ?? 0) / xuDenom) * 1e3;
          const pTex = ((part.texels ?? 0) / texDenom) * 1e3;
          return acc + Math.max(pBw, pAlu, pXu, pTex);
        }, 0)
      : Math.max(tBwMs, tAluMs, tXuMs, tTexMs);

  let bottleneck = "Bandwidth-bound";
  if (tXuMs >= tBwMs && tXuMs >= tAluMs && tXuMs >= tTexMs && tXuMs > 0) {
    bottleneck = "XU/SFU-bound";
  } else if (tAluMs >= tBwMs && tAluMs >= tTexMs) {
    bottleneck = "Compute/SFU-bound";
  } else if (tTexMs >= tBwMs && tTexMs >= tAluMs) {
    bottleneck = "Texture-bound";
  }

  const rawEta = p50Ms > 1e-6 && !missingRates.length ? tFloorMs / p50Ms : null;
  const status =
    rawEta === null
      ? "idle"
      : rawEta > 1.05
        ? "sparse-early-out" // moved fewer bytes than full-screen dense lower bound (e.g., empty tiles skipped)
        : rawEta < 0.15 && p50Ms >= 0.25
          ? "roofline-debt"
          : "healthy";

  return {
    key,
    owner: scope.owner ?? null,
    name: scope.name,
    modeled: true,
    missingRates,
    activeElements: w.activeElements,
    unit: w.unit,
    readMiB: round(w.readBytes / 1048576, 3),
    writeMiB: round(w.writeBytes / 1048576, 3),
    dramMiB: round(dramBytes / 1048576, 3),
    gflops: round((w.flops ?? 0) / 1e9, 4),
    tBwMs: round(tBwMs, 4),
    tAluMs: aluRate ? round(tAluMs, 4) : null,
    tXuMs: xuRate ? round(tXuMs, 4) : null,
    tTexMs: gpuProfile.texGtexelsPs ? round(tTexMs, 4) : null,
    tFloorMs: round(tFloorMs, 4),
    p50Ms: round(p50Ms, 4),
    p95Ms: round(p95Ms, 4),
    p99Ms: round(p99Ms, 4),
    eta: rawEta !== null ? round(rawEta, 4) : null,
    etaPct: rawEta !== null ? round(rawEta * 100, 1) : null,
    wasteMs: missingRates.length ? null : round(Math.max(0, p50Ms - tFloorMs), 4),
    bottleneck: missingRates.length ? "partial lower bound" : bottleneck,
    status: missingRates.length ? "UNCOVERED" : status,
    note: w.note
  };
}

/**
 * P1 Steady-State Per-Pass Hardware Roofline + Single-Queue FrameGraph Audit (`docs/performance/README.md` §3 P1).
 * Strictly rejects captures lacking `hasTimestampQuery === true` (CPU wall time may never impersonate GPU time).
 */
export function evaluateSteadyRoofline({
  capture,
  frameGraph = null,
  frameGraphBeforeSteady = null,
  gpuProfile,
  viewport = [1920, 1080],
  renderScale = 1.0,
  viewportOptions = {},
  thresholds = {}
}) {
  const th = {
    minScopeEta: 0.15, // flag passes >= 0.25 ms whose efficiency falls below 15 % of theoretical physical peak
    minScopeMsForDebt: 0.25,
    maxUnattributedFraction: 0.20, // single-queue barrier/encoder gap share of total GPU command span
    maxDeadResources: 0,
    maxHistoryStorms: 0,
    maxLivePasses: null, // optional architecture fusion gate (e.g. M5 target <= 20)
    minModeledTimeCoverage: null, // optional anti-exemption gate (e.g. >= 0.85 prevents unmodeled scopes from hiding debt)
    ...thresholds
  };

  if (!capture || capture.hasTimestampQuery !== true) {
    return {
      status: "INVALID",
      reason: "Hardware GPU timestamp-query is unavailable; CPU time cannot substitute for GPU Roofline evidence (docs/performance/README.md §3 P1)."
    };
  }
  const timingBad = timingInvalidReason(capture);
  if (timingBad) {
    return { status: "INVALID", reason: timingBad };
  }
  const prodP50 = capture.gpuProductionUnionMs?.p50 ?? null;
  const cmdP50 = capture.gpuCommandMs?.p50;
  if (!(cmdP50 > 0) || prodP50 > cmdP50 + 0.0001 || capture.rowsInvalid) {
    return { status: "INVALID", reason: "Missing command or incomplete frame-aligned GPU scope coverage" };
  }
  if (!(typeof prodP50 === "number" && prodP50 > 0)) {
    return { status: "INVALID", reason: "Capture contains no valid GPU production frame timings." };
  }

  const profile = resolveGpuProfile(gpuProfile, { kCal0: thresholds.kCal0 ?? null });
  const ctx = buildViewportContext({
    outputWidth: viewport[0],
    outputHeight: viewport[1],
    renderScale,
    ...viewportOptions
  });

  const rawScopes = capture.allScopes ?? capture.topScopes ?? [];
  const repeated = new Set((capture.scopeFrames ?? []).flatMap(frame => (frame.scopes ?? []).filter(row => row.occurrences !== 1).map(row => row.key)));
  const scopes = rawScopes.map(scope => {
    const model = computeScopeRoofline(scope, profile, ctx);
    if (repeated.has(model.key)) return { ...model, modeled: false, status: "UNCOVERED", tFloorMs: null,
      eta: null, etaPct: null, wasteMs: null, note: "Repeated scope requires per-occurrence workload" };
    return model;
  });
  scopes.sort((a, b) => (b.wasteMs ?? b.p50Ms ?? 0) - (a.wasteMs ?? a.p50Ms ?? 0));

  let modeledFloorSumMs = 0;
  let modeledMeasuredSumMs = 0;
  let unmodeledMeasuredSumMs = 0;
  let unmodeledScopeCount = 0;
  let totalDramMiB = 0;
  const debtScopes = [];
  for (const s of scopes) {
    if (s.modeled && s.tFloorMs !== null) {
      modeledFloorSumMs += s.tFloorMs;
      modeledMeasuredSumMs += s.p50Ms;
      totalDramMiB += s.dramMiB;
      if (s.p50Ms >= th.minScopeMsForDebt && s.eta !== null && s.eta < th.minScopeEta) {
        debtScopes.push({ key: s.key, p50Ms: s.p50Ms, tFloorMs: s.tFloorMs, etaPct: s.etaPct, wasteMs: s.wasteMs, bottleneck: s.bottleneck });
      }
    } else {
      unmodeledMeasuredSumMs += s.p50Ms ?? 0;
      unmodeledScopeCount += 1;
    }
  }

  const timeline = capture.scopeFrames;
  const aligned = Array.isArray(timeline) && timeline.length > 0;
  const models = new Map(scopes.map(scope => [scope.key, scope]));
  let totalCommand = 0;
  if (aligned) {
    modeledFloorSumMs = modeledMeasuredSumMs = unmodeledMeasuredSumMs = totalDramMiB = 0;
    let lastSerial = -1;
    for (const frame of timeline) {
      if (!Number.isSafeInteger(frame.serial) || frame.serial <= lastSerial || !Number.isFinite(frame.commandMs) || frame.commandMs <= 0 ||
          !frame.scopes?.length || frame.scopes.some(row => !(row.ms >= 0) || !Number.isFinite(row.ms) || !Number.isInteger(row.occurrences) || row.occurrences <= 0) ||
          frame.scopes.reduce((sum, row) => sum + row.ms, 0) > frame.commandMs + 1e-6) {
        return { status: "INVALID", reason: "invalid or overlapping per-frame scope ledger" };
      }
      lastSerial = frame.serial;
      totalCommand += frame.commandMs;
      for (const row of frame.scopes) {
        const model = models.get(row.key);
        if (!model?.modeled || model.tFloorMs === null || row.occurrences !== 1) {
          unmodeledMeasuredSumMs += row.ms;
        } else {
          modeledMeasuredSumMs += row.ms;
          modeledFloorSumMs += model.tFloorMs;
          totalDramMiB += model.dramMiB;
        }
      }
    }
    modeledFloorSumMs /= timeline.length;
    modeledMeasuredSumMs /= timeline.length;
    unmodeledMeasuredSumMs /= timeline.length;
    totalDramMiB /= timeline.length;
  }
  const totalScopeSumMs = modeledMeasuredSumMs + unmodeledMeasuredSumMs;
  const modeledTimeCoverage = totalScopeSumMs > 0 ? modeledMeasuredSumMs / totalScopeSumMs : 0;
  const unattrP50 = capture.gpuUnattributedMs?.p50 ?? Math.max(0, cmdP50 - prodP50);
  const unattributedFraction = cmdP50 > 0 ? unattrP50 / cmdP50 : 0;
  const incompleteRates = scopes.some((scope) => scope.missingRates?.length) || !modeledMeasuredSumMs;
  const incompleteWork = scopes.some(scope => scope.status === "UNCOVERED") || (aligned && unmodeledMeasuredSumMs > 0);
  const modeledEta = aligned && !incompleteWork && !incompleteRates && totalCommand > 0
    ? modeledFloorSumMs * timeline.length / totalCommand : null;

  const fgSummary = frameGraph?.available ? frameGraph.summary : null;
  const deadResources = fgSummary?.deadOrSingleUseResourceCount ?? 0;
  // When both start-of-steady and end-of-steady snapshots are provided, detect ANY steady-window
  // invalidation (delta > 0 on an active history) rather than conflating intentional startup / multi-pose
  // reset_temporal_and_caches calls with runtime invalidation storms.
  let historyStorms = fgSummary?.historyStormCount ?? 0;
  if (frameGraph?.available && frameGraphBeforeSteady?.available) {
    const beforeCounts = new Map(
      (frameGraphBeforeSteady.temporal?.histories ?? []).map((h) => [h.name, Number(h.invalidationCount ?? 0)])
    );
    historyStorms = (frameGraph.temporal?.histories ?? []).filter((h) => {
      if (!h.active) return false;
      const before = beforeCounts.get(h.name) ?? 0;
      return Number(h.invalidationCount ?? 0) - before > 0;
    }).length;
  }
  const livePassCount = fgSummary?.livePassCount ?? null;

  const checks = {
    noUnattributedBarrierBloat: unattributedFraction <= th.maxUnattributedFraction,
    noDeadTransientResources: deadResources <= th.maxDeadResources,
    noTemporalHistoryStorms: historyStorms <= th.maxHistoryStorms,
    scopeRooflineFloorMet: debtScopes.length === 0,
    ...(th.maxLivePasses !== null && livePassCount !== null ? { passFusionCap: livePassCount <= th.maxLivePasses } : {}),
    ...(th.minModeledTimeCoverage !== null ? { modeledCoverageMet: modeledTimeCoverage >= th.minModeledTimeCoverage } : {})
  };

  return {
    status: !Object.values(checks).every(Boolean) ? "FAIL" : incompleteRates || incompleteWork || !aligned ? "UNCOVERED" : "PASS",
    gpu: profile,
    viewport: ctx,
    frame: {
      commandP50Ms: round(cmdP50),
      commandP95Ms: round(capture.gpuCommandMs?.p95),
      commandP99Ms: round(capture.gpuCommandMs?.p99),
      commandMaxMs: round(capture.gpuCommandMs?.max),
      productionUnionP50Ms: round(prodP50),
      unattributedP50Ms: round(unattrP50),
      unattributedFraction: round(unattributedFraction, 4),
      modeledFloorSumMs: aligned ? round(modeledFloorSumMs, 4) : null,
      modeledMeasuredSumMs: aligned ? round(modeledMeasuredSumMs, 4) : null,
      unmodeledMeasuredSumMs: aligned ? round(unmodeledMeasuredSumMs, 4) : null,
      unmodeledScopeCount,
      aggregation: aligned ? "same-frame command ratio" : "summary only; coverage estimate",
      modeledTimeCoverage: round(modeledTimeCoverage, 4),
      modeledAggregateEta: modeledEta !== null ? round(modeledEta, 4) : null,
      modeledAggregateEtaPct: modeledEta !== null ? round(modeledEta * 100, 1) : null,
      modeledDramTrafficMiB: aligned ? round(totalDramMiB, 2) : null,
      livePassCount,
      culledPassCount: fgSummary?.culledPassCount ?? null,
      deadOrSingleUseResourceCount: deadResources,
      deadOrSingleUseResources: frameGraph?.deadOrSingleUseResources ?? [],
      historyStormCount: historyStorms
    },
    checks,
    debtScopes,
    scopes
  };
}

/**
 * P2 Dynamic / Streaming / Invalidation Long-Tail Spike Gate (`docs/performance/README.md` §3 P2).
 * Evaluates frame distribution ratios (`P99 / P50`, `Max / P50`, `Max - P50`) without imposing a fixed FPS cap.
 */
export function evaluateTailSpikes(frameStats, hostStats = null, thresholds = {}) {
  const th = {
    maxP99OverP50: 1.85,
    maxMaxOverP50: 2.50,
    maxAbsoluteSpikeExcessMs: 25.0, // catches 75-824 ms VSM/streaming stalls regardless of baseline speed
    ...thresholds
  };
  if (!frameStats || !(frameStats.p50 > 0)) {
    return { status: "INVALID", reason: "Missing valid GPU frame timing distribution for P2 tail evaluation." };
  }
  const p50 = frameStats.p50;
  const p95 = frameStats.p95 ?? p50;
  const p99 = frameStats.p99 ?? p95;
  const max = frameStats.max ?? p99;
  const p99OverP50 = p99 / p50;
  const maxOverP50 = max / p50;
  const spikeExcessMs = max - p50;

  const checks = {
    p99RatioOk: p99OverP50 <= th.maxP99OverP50,
    maxRatioOk: maxOverP50 <= th.maxMaxOverP50,
    spikeExcessOk: spikeExcessMs <= th.maxAbsoluteSpikeExcessMs
  };
  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      count: frameStats.count ?? null,
      p50Ms: round(p50),
      p95Ms: round(p95),
      p99Ms: round(p99),
      maxMs: round(max),
      p99OverP50: round(p99OverP50, 3),
      maxOverP50: round(maxOverP50, 3),
      spikeExcessMs: round(spikeExcessMs, 3),
      hostMaxMs: round(hostStats?.max ?? null)
    },
    thresholds: th,
    checks
  };
}

/**
 * P4 Anchor A5 (`0 Pass / 0 B` when feature is disabled) Gate (`docs/performance/README.md` §3 P4).
 * Verifies that turning off a subsystem removes all its live FrameGraph passes and retains 0 B of active VRAM.
 */
const REFLECTION_OWNER_SPEC = Object.freeze({
  passPatterns: [/sssr/i, /hybridreflections/i, /^Refl\//i],
  memoryOwners: ["SSSR", "SssrRuntime", "SssrDebug", "HybridReflectionsRuntime", "HybridReflectionsDebug"]
});

export const FEATURE_OWNERS = Object.freeze({
  ao: {
    passPatterns: [/xegtao/i, /contactao/i, /vbao/i, /\bao\b/i],
    memoryOwners: ["VBAO", "ContactAO", "ContactAoPass", "XeGtaoPreparationPass", "XeGtaoMainPass", "XeGtaoFilterPass", "XeGtaoTemporal"]
  },
  sssr: REFLECTION_OWNER_SPEC,
  reflections: REFLECTION_OWNER_SPEC,
  gi: {
    passPatterns: [/^GI\//i, /screen probe/i, /surface cache/i, /world sdf/i, /gi half-res/i],
    memoryOwners: ["GI", "GiRenderer", "GiWorldSdf", "GiSurfaceCache", "GiScreenProbes", "GiSceneLease", "GiSceneMaterials", "GiLightGrid"]
  },
  bloom: {
    passPatterns: [/bloom/i],
    memoryOwners: ["Bloom", "BloomPass"]
  },
  shadows: {
    passPatterns: [/^SunShadow\//i, /^VSM\//i, /^LocalVSM\//i, /^SharedShadowVolume\//i],
    memoryOwners: ["VsmResources", "VsmGeometryRaster", "SunShadowPass", "LocalVsmResources", "ShadowAccel", "SharedShadowVolume"]
  },
  clouds: {
    passPatterns: [/^Cloud/i],
    memoryOwners: ["Cloud", "Cloud/Resources", "Cloud/View", "Cloud/Temporal", "CloudPass", "CloudIBL"]
  },
  fog: {
    passPatterns: [/^FogView\//i, /volumetricfog/i, /froxel.*fog/i],
    memoryOwners: ["FogView", "VolumetricFog", "HeightFog", "FogResources"]
  },
  glass: {
    passPatterns: [/SolidGlassRefract/i, /^Caustics\//i, /RefractiveCaustics/i],
    memoryOwners: ["SolidGlassRefractionPass", "RefractiveCausticsPass"]
  },
  precipitation: {
    passPatterns: [/precipitation/i, /lightning/i],
    memoryOwners: ["Precipitation", "PrecipitationPass", "PrecipitationOcclusion", "PrecipitationOcclusionPass", "LightningBolt", "LightningBoltPass"]
  },
  weather: {
    passPatterns: [/weatherclipmap/i, /worldweather/i, /^GlobalWind\//i, /SurfaceWeather/i, /precipitation/i, /lightning/i],
    memoryOwners: [
      "WorldWeatherClipmap",
      "WeatherClipmapResources",
      "GlobalWind",
      "SurfaceWeather",
      "Precipitation",
      "PrecipitationOcclusion",
      "LightningBolt"
    ]
  }
});

export function evaluateZeroWhenOff({ feature, frameGraph, memoryAudit, allowedResidualBytes = 0 }) {
  const spec = FEATURE_OWNERS[feature];
  if (!spec) {
    throw new Error(`Unknown feature '${feature}' (known: ${Object.keys(FEATURE_OWNERS).join(", ")})`);
  }
  if (!frameGraph?.available) {
    return { status: "INVALID", feature, reason: "FrameGraph audit unavailable" };
  }

  const residualPasses = (frameGraph.passes ?? [])
    .filter((p) => !p.culled && spec.passPatterns.some((re) => re.test(p.name) || (p.owner && re.test(p.owner))))
    .map((p) => p.name);

  const ownerSet = new Set(spec.memoryOwners.map((s) => s.toLowerCase()));
  let residualBytes = 0;
  const residualOwners = [];
  for (const row of memoryAudit?.byOwner ?? memoryAudit?.topOwners ?? []) {
    const ownerName = String(row.owner ?? "");
    const bytes = row.bytes ?? (row.logicalBytes ?? 0) + (row.estimatedBytes ?? 0);
    if (bytes > 0 && (ownerSet.has(ownerName.toLowerCase()) || spec.passPatterns.some((re) => re.test(ownerName)))) {
      residualBytes += bytes;
      residualOwners.push({ owner: ownerName, bytes });
    }
  }

  const checks = {
    zeroLivePasses: residualPasses.length === 0,
    zeroLiveBytes: residualBytes <= allowedResidualBytes
  };
  return {
    status: checks.zeroLivePasses && checks.zeroLiveBytes ? "PASS" : "FAIL",
    feature,
    residualPassCount: residualPasses.length,
    residualPasses,
    residualBytes,
    residualOwners,
    checks
  };
}

/**
 * Break-Even Cost Card Gate (`0% / 50% / 100%` hit-rate model, `docs/performance/README.md` §2.1 Rule 6).
 * Evaluates `DELETE vs ADD`: fixed setup/classification cost `addFixedMs` vs gross work eliminated at 100 % hit rate `deleteMaxMs`
 * (or explicit measured frame costs `{ baselineMs, at0Ms, at50Ms, at100Ms }`).
 */
export function evaluateBreakEvenCard({ addFixedMs, deleteMaxMs, measured = null, maxBreakEvenHitRate = 0.5 }) {
  if (measured) {
    const { baselineMs, at0Ms, at50Ms, at100Ms } = measured;
    const net0 = at0Ms - baselineMs; // > 0 means regression at 0% hit
    const net50 = at50Ms - baselineMs;
    const net100 = at100Ms - baselineMs;
    const gainSpan = at0Ms - at100Ms;
    const breakEvenHitRate = gainSpan > 1e-6 ? Math.max(0, net0 / gainSpan) : Infinity;
    const pass = net100 < 0 && net50 <= 0 && breakEvenHitRate <= maxBreakEvenHitRate;
    return {
      status: pass ? "PASS" : "REJECT",
      netDeltaMs: { hit0Pct: round(net0), hit50Pct: round(net50), hit100Pct: round(net100) },
      breakEvenHitRate: Number.isFinite(breakEvenHitRate) ? round(breakEvenHitRate, 4) : null,
      verdictReason: !Number.isFinite(breakEvenHitRate) || net100 >= 0
        ? "Does not pay back even at 100% ideal hit rate"
        : breakEvenHitRate > maxBreakEvenHitRate
          ? `Break-even hit rate ${(breakEvenHitRate * 100).toFixed(1)}% exceeds ${(maxBreakEvenHitRate * 100).toFixed(1)}% cap`
          : "Pays back within target hit-rate envelope"
    };
  }
  const net0 = addFixedMs;
  const net50 = addFixedMs - 0.5 * deleteMaxMs;
  const net100 = addFixedMs - deleteMaxMs;
  const breakEvenHitRate = deleteMaxMs > 1e-6 ? addFixedMs / deleteMaxMs : Infinity;
  const pass = net100 < 0 && breakEvenHitRate <= maxBreakEvenHitRate;
  return {
    status: pass ? "PASS" : "REJECT",
    addFixedMs: round(addFixedMs),
    deleteMaxMs: round(deleteMaxMs),
    netDeltaMs: { hit0Pct: round(net0), hit50Pct: round(net50), hit100Pct: round(net100) },
    breakEvenHitRate: Number.isFinite(breakEvenHitRate) ? round(breakEvenHitRate, 4) : null,
    verdictReason: !Number.isFinite(breakEvenHitRate) || net100 >= 0
      ? "Fixed tax >= max possible savings (unprofitable even at 100% hit rate)"
      : breakEvenHitRate > maxBreakEvenHitRate
        ? `Break-even hit rate ${(breakEvenHitRate * 100).toFixed(1)}% exceeds ${(maxBreakEvenHitRate * 100).toFixed(1)}% cap`
        : "Profitable within target hit-rate envelope"
  };
}

/**
 * Net-win judgement for an optimisation claim (plan V2 §7.1 rule 4).
 * Independent unit = LEG, not frame: every leg is reset, re-settled and runs at its own thermal point.
 */
export function abbaNetWin({ A1, B1, B2, A2 }, { blockFrames = 8, minBlocks = 6, tLeg = 4.303, tBlock = 2.0, nullResidualMs = null } = {}) {
  const series = [A1, A2, B1, B2].map((l) => (Array.isArray(l?.frameSamplesMs) ? l.frameSamplesMs : null));
  if (!series.every(Array.isArray)) {
    return { status: "UNCOVERED", reason: "legs carry no raw frameSamplesMs" };
  }
  const mean = (x) => x.reduce((p, q) => p + q, 0) / x.length;
  const blocks = (s) => {
    const out = [];
    for (let i = 0; i + blockFrames <= s.length; i += blockFrames) {
      out.push(mean(s.slice(i, i + blockFrames)));
    }
    return out;
  };
  const [ba1, ba2, bb1, bb2] = series.map(blocks);
  const A = [...ba1, ...ba2];
  const B = [...bb1, ...bb2];
  if (A.length < minBlocks || B.length < minBlocks) {
    return { status: "UNCOVERED", reason: `blocks A=${A.length} B=${B.length} < ${minBlocks}` };
  }
  const [a1, a2, b1, b2] = series.map(mean);
  const diff = 0.5 * (b1 + b2) - 0.5 * (a1 + a2);
  const legSe = Math.sqrt(((a1 - a2) ** 2 + (b1 - b2) ** 2) / 4);
  const varOf = (x, m) => x.reduce((p, q) => p + (q - m) ** 2, 0) / (x.length - 1);
  const mA = mean(A);
  const mB = mean(B);
  const blockSe = Math.sqrt(varOf(A, mA) / A.length + varOf(B, mB) / B.length);
  const calibrated = Number.isFinite(nullResidualMs);
  const half = Math.max(tLeg * legSe, tBlock * blockSe, calibrated ? 2 * Math.abs(nullResidualMs) : 0);
  const upper = diff + half;
  const lower = diff - half;
  const status = !calibrated ? "UNCOVERED" : upper < 0 ? "PASS" : lower > 0 ? "FAIL" : "UNCOVERED";
  return {
    status,
    claim: !calibrated ? "no identical-arms calibration on this host: no claim" : status === "PASS" ? "net win" : status === "FAIL" ? "regression" : "unresolved (inside the calibrated null band)",
    nullResidualMs: calibrated ? round(nullResidualMs, 5) : null,
    diffMs: round(diff, 5),
    upperMs: round(upper, 5),
    lowerMs: round(lower, 5),
    legSeMs: round(legSe, 5),
    blockSeMs: round(blockSe, 5),
    legMeansMs: [a1, b1, b2, a2].map((v) => round(v, 4)),
    blocks: { A: A.length, B: B.length, blockFrames }
  };
}

export function evaluateAbba({ A1, B1, B2, A2 }, options = {}) {
  const maxDriftPct = options.maxDriftPct ?? 5.0;
  for (const [label, leg] of [["A1", A1], ["B1", B1], ["B2", B2], ["A2", A2]]) {
    if (!leg || leg.hasTimestampQuery !== true) {
      return { status: "INVALID", reason: `Leg ${label} lacks hardware GPU timestamp-query.` };
    }
    const timingBad = timingInvalidReason(leg);
    if (timingBad) {
      return { status: "INVALID", reason: `Leg ${label}: ${timingBad}` };
    }
  }
  const valOf = (leg) => leg.gpuCommandMs?.p50 ?? leg.gpuProductionUnionMs?.p50 ?? null;
  const a1 = valOf(A1);
  const b1 = valOf(B1);
  const b2 = valOf(B2);
  const a2 = valOf(A2);
  if (![a1, b1, b2, a2].every((x) => typeof x === "number" && x > 0)) {
    return { status: "INVALID", reason: "One or more ABBA legs reported missing/zero GPU P50." };
  }

  const aDriftPct = (Math.abs(a2 - a1) / Math.min(a1, a2)) * 100;
  const bDriftPct = (Math.abs(b2 - b1) / Math.min(b1, b2)) * 100;
  if (aDriftPct > maxDriftPct || bDriftPct > maxDriftPct) {
    return {
      status: "INVALID",
      reason: `Thermal/clock drift exceeded ${maxDriftPct}% (aDrift=${aDriftPct.toFixed(2)}%, bDrift=${bDriftPct.toFixed(2)}%)`,
      aDriftPct: round(aDriftPct, 2),
      bDriftPct: round(bDriftPct, 2),
      legsMs: { a1: round(a1), b1: round(b1), b2: round(b2), a2: round(a2) }
    };
  }

  const meanA = 0.5 * (a1 + a2);
  const meanB = 0.5 * (b1 + b2);
  const deltaMs = meanB - meanA;
  const deltaPct = (deltaMs / meanA) * 100;

  // Per-scope interleaved ABBA deltas
  const collect = (leg) => {
    const m = new Map();
    for (const s of leg.allScopes ?? leg.topScopes ?? []) {
      const k = s.owner && !s.name.startsWith(`${s.owner}/`) ? `${s.owner}/${s.name}` : s.name;
      m.set(k, s.p50Ms ?? s.p50 ?? 0);
    }
    return m;
  };
  const mA1 = collect(A1);
  const mA2 = collect(A2);
  const mB1 = collect(B1);
  const mB2 = collect(B2);
  const keys = new Set([...mA1.keys(), ...mA2.keys(), ...mB1.keys(), ...mB2.keys()]);
  const scopeDeltas = [];
  for (const k of keys) {
    const sa = 0.5 * ((mA1.get(k) ?? 0) + (mA2.get(k) ?? 0));
    const sb = 0.5 * ((mB1.get(k) ?? 0) + (mB2.get(k) ?? 0));
    const d = sb - sa;
    if (Math.max(sa, sb) < 0.01) {
      continue;
    }
    scopeDeltas.push({
      scope: k,
      aMs: round(sa),
      bMs: round(sb),
      deltaMs: round(d),
      deltaPct: sa > 1e-4 ? round((d / sa) * 100, 2) : null
    });
  }
  scopeDeltas.sort((x, y) => Math.abs(y.deltaMs) - Math.abs(x.deltaMs));

  const maxRegressionPct = options.maxRegressionPct ?? 2.0;
  return {
    // Regression screen only (≤ +2 % by default): PASS here never means "faster". Optimisation claims use netWin.
    status: deltaPct <= maxRegressionPct ? "PASS" : "FAIL",
    netWin: abbaNetWin({ A1, B1, B2, A2 }, { nullResidualMs: options.nullResidualMs ?? null }),
    legsMs: { a1: round(a1), b1: round(b1), b2: round(b2), a2: round(a2) },
    aDriftPct: round(aDriftPct, 2),
    bDriftPct: round(bDriftPct, 2),
    aMeanMs: round(meanA),
    bMeanMs: round(meanB),
    deltaMs: round(deltaMs),
    deltaPct: round(deltaPct, 2),
    scopeDeltas: scopeDeltas.slice(0, 25)
  };
}
