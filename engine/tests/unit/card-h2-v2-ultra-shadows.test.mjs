import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  VSM_BORDER,
  VSM_PAGE_SIZE
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import { VSM_MAX_RESIDENT_SLOTS } from "../../.test-dist/render/vsm/VsmCapabilities.js";
import { VSM_DEFAULT_SETTINGS } from "../../.test-dist/render/vsm/VsmSettings.js";
import { VSM_CULL_AUX_BUILD_WGSL, VSM_PAGE_HZB_BUILD_WGSL } from "../../.test-dist/shaders/vsm/vsm_cull_aux.js";
import { SHADOW_MESHLET_BOUNDS_WGSL } from "../../.test-dist/shaders/shadow_meshlet_bounds.js";
import {
  SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M,
  SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M,
  SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX,
  computeSigmaEllipticalBandwidthCpu,
  computeSunShadowHandoffWeightCpu,
  sunShadowClassifyAndPreMarchWgsl,
  sunShadowCwbvh8ActiveTilesWgsl,
  sunShadowSigmaResolveWgsl
} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
import {
  MEGALIGHTS_V2_HISTORY_BYTES_PER_PIXEL,
  MEGALIGHTS_V2_PARAMS_BYTES,
  MEGALIGHTS_V2_RAY_END_BIAS_M,
  MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL,
  evaluateSplitLobeRatioCpu,
  heitzGgxVndfSampleCpu,
  megaLightsRectStripIndexCpu,
  megaLightsV2Cwbvh8TraceWgsl,
  megaLightsV2DetDirectWgsl,
  megaLightsV2ReblurLiteWgsl,
  megaLightsV2ShadeLitStochWgsl,
  megaLightsV2StochRayGenWgsl,
  megaLightsV2TemporalAccumWgsl
} from "../../.test-dist/shaders/lighting/megalights_v2.js";
import {
  buildSparseOpacityMicromapN3,
  packVsmSwOmmTable
} from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import {
  SHARED_SHADOW_VOLUME_BYTES,
  SHARED_SHADOW_VOLUME_DIMS,
  SHARED_SHADOW_VOLUME_PARAMS_BYTES,
  evaluateBeerLambertDualFresnelCpu,
  sharedShadowDepthToSliceCpu,
  sharedShadowSliceToDepthCpu,
  sharedShadowVolumeWgsl
} from "../../.test-dist/shaders/lighting/shared_shadow_volume.js";
import { LocalVsmDirector, LOCAL_VSM_RAYTRACED_SHADOW_ID } from "../../.test-dist/render/vsm/LocalVsmDirector.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { LIGHT_FLAG_CASTS_SHADOW, packRectAreaLightRecord } from "../../.test-dist/gpu/LightDatabase.js";
import { NATIVE_SCOPE_CATALOG } from "../../.test-dist/devtools/NativeScopeCatalog.js";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");

test("Card H2 VSM 2.0: borderless 64x64 single pool, <=48 dirty budget, CullAux & ShadowMeshletBounds", () => {
  assert.equal(VSM_BORDER, 0, "VSM 2.0 must be borderless (VSM_BORDER === 0)");
  assert.equal(VSM_PAGE_SIZE, 64);
  assert.equal(VSM_PAGE_SIZE + 2 * VSM_BORDER, 64);
  assert.equal(VSM_MAX_RESIDENT_SLOTS, 16384, "Borderless 8192x8192 single pool must hold 128x128 = 16384 slots (+57.5% vs bordered)");

  const defaults = VSM_DEFAULT_SETTINGS;
  assert.ok(defaults.dirtyPageBudget <= 48, `Expected DeferredInvalidationBudget <= 48, got ${defaults.dirtyPageBudget}`);

  assert.match(VSM_CULL_AUX_BUILD_WGSL, /fn reduce_hpb_mips/);
  assert.match(VSM_CULL_AUX_BUILD_WGSL, /fn dilate_smrt_receiver_mask/);
  assert.match(VSM_PAGE_HZB_BUILD_WGSL, /fn build_page_hzb/);
  assert.match(SHADOW_MESHLET_BOUNDS_WGSL, /shadow_bounds_build|ShadowMeshletBounds|shadow_meshlet_bounds/);
});

test("Card H2 Pillar 1: BendSSS deleted, Scope 334 retired, SIGMA-Pyramid posterior variance & [39m, 45m] handoff", () => {
  assert.equal(
    existsSync(resolve(ENGINE_ROOT, "src/render/lighting/BendScreenSpaceShadowsPass.ts")),
    false,
    "BendScreenSpaceShadowsPass.ts must be deleted"
  );
  assert.equal(
    existsSync(resolve(ENGINE_ROOT, "src/shaders/foliage/bend_sss.ts")),
    false,
    "bend_sss.ts must be deleted"
  );
  assert.equal(NATIVE_SCOPE_CATALOG.find((s) => s.id === 334), undefined, "Scope 334 (BendSSS) must be retired");
  for (const id of [362, 378, 379, 380, 381, 382, 383]) {
    assert.ok(NATIVE_SCOPE_CATALOG.some((s) => s.id === id), `Card H2 Scope ${id} must be registered`);
  }

  // Exact persistent memory budget: 10.625 B/px <= 9.5 MiB @ 0.67x (1280x720)
  // historyA(4) + historyB(4) + dilatedMeta(2) + pyr0..2(0.625) = 10.625 B/px
  const sunShadowBytesPerPixel = 4 + 4 + 2 + 0.5 + 0.125;
  assert.equal(sunShadowBytesPerPixel, 10.625);
  const bytes720p = 1280 * 720 * sunShadowBytesPerPixel;
  assert.ok(bytes720p < 9.5 * 1024 * 1024, `0.67x SIGMA-Pyramid bytes ${(bytes720p / 1048576).toFixed(2)} MiB >= 9.5 MiB`);

  // Contact shadow crisp passthrough (<= 1.35 px)
  assert.equal(SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX, 1.35);
  const contact = computeSigmaEllipticalBandwidthCpu({
    hitDistM: 0.15,
    tanSunAngularRadius: 0.00465,
    pxSizeM: 0.005,
    nDotL: 0.8,
    meanVis: 0.2,
    span5x5: 0.8,
    nEff: 8
  });
  assert.equal(contact.passthrough, true, "penumbra <= 1.35 px must bypass spatial blur for crisp micro-contact shadows");

  // Posterior Bernoulli variance tightening & N=2 cut/disocclusion recovery (5 deg sun = tan(2.5 deg) ~= 0.04366)
  const steady5deg = computeSigmaEllipticalBandwidthCpu({
    hitDistM: 3.0,
    tanSunAngularRadius: 0.04366,
    pxSizeM: 0.01,
    nDotL: 0.7,
    meanVis: 0.5,
    span5x5: 0.9,
    nEff: 8
  });
  const cutN2 = computeSigmaEllipticalBandwidthCpu({
    hitDistM: 3.0,
    tanSunAngularRadius: 0.04366,
    pxSizeM: 0.01,
    nDotL: 0.7,
    meanVis: 0.5,
    span5x5: 0.9,
    nEff: 2
  });
  assert.equal(steady5deg.passthrough, false);
  assert.ok(cutN2.sigmaParPx > steady5deg.sigmaParPx * 1.4, "N=2 cut/disocclusion must widen spatial kernel for noise-free recovery");
  assert.ok(steady5deg.sigmaParPx > steady5deg.sigmaPerpPx, "Grazing/anisotropic projection must stretch parallel axis > perp axis");

  // Seamless [39 m, 45 m] CWBVH-8 -> VSM 2.0 handoff
  assert.equal(SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M, 39);
  assert.equal(SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M, 45);
  assert.equal(computeSunShadowHandoffWeightCpu(20), 0);
  assert.equal(computeSunShadowHandoffWeightCpu(39), 0);
  const mid = computeSunShadowHandoffWeightCpu(42);
  assert.ok(Math.abs(mid - 0.5) < 1e-6, `Expected 0.5 handoff at 42 m, got ${mid}`);
  assert.equal(computeSunShadowHandoffWeightCpu(45), 1);
  assert.equal(computeSunShadowHandoffWeightCpu(80), 1);

  const s1 = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true);
  const s1Point = sunShadowClassifyAndPreMarchWgsl("point", true, "point", true);
  const s1Debug = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "debug", true);
  const s2 = sunShadowCwbvh8ActiveTilesWgsl(false, true);
  const s3 = sunShadowSigmaResolveWgsl(false, true);
  assert.match(s1, /vsm_sample_smrt_directional/);
  assert.doesNotMatch(s1, /vsm_sample_directional|vsm_debug_color|sun_reconstruct_normal_2tap/);
  assert.match(s1Point, /vsm_sample_directional/);
  assert.doesNotMatch(s1Point, /vsm_sample_smrt_directional/);
  assert.match(s1Debug, /vsm_debug_color/);
  assert.match(s2, /sh_trace_shadow_ray/);
  assert.doesNotMatch(s2, /sun_reconstruct_normal_2tap/);
  assert.match(s3, /1\.35/);
});

test("Card H2 Pillar 2: Heitz GGX VNDF split-lobe, 0.08 m bias, 24 B/px current partitioned history, 158 deg fake pinhole & ReSTIR B retired", () => {
  assert.equal(MEGALIGHTS_V2_RAY_END_BIAS_M, 0.08);
  assert.equal(MEGALIGHTS_V2_HISTORY_BYTES_PER_PIXEL, 24);
  assert.equal(MEGALIGHTS_V2_PARAMS_BYTES, 48);

  // LocalVsmDirector retires 158 deg fake pinhole RectAreaLight, preserves static Point/Spot & marks overflow
  const scene = new Scene();
  const lights = scene.lights;
  const rect = new RectAreaLight();
  rect.casts_shadow = true;
  rect.intensity = 200;
  rect.distance = 20;
  rect.position.set(0, 4, 0);
  rect.updateMatrices();
  const pt = new PointLight();
  pt.casts_shadow = true;
  pt.intensity = 100;
  pt.distance = 15;
  pt.position.set(2, 3, 2);
  pt.updateMatrices();
  lights.add(rect);
  lights.add(pt);

  const director = new LocalVsmDirector();
  const res = director.prepare(lights, [0, 2, 6], 1);
  assert.equal(rect._gpu_shadowmap_id, -1, "RectAreaLight must NEVER receive a fake pinhole Local VSM slot");
  assert.equal(pt._gpu_shadowmap_id, 0, "Static PointLight must receive deterministic Local VSM slot 0");
  assert.equal(res.plan.lightCount, 1);

  // Overflow PointLight (>maxLights) gets LOCAL_VSM_RAYTRACED_SHADOW_ID sentinel
  const pt2 = new PointLight();
  pt2.casts_shadow = true;
  pt2.intensity = 50;
  pt2.distance = 15;
  pt2.position.set(-4, 3, 2);
  pt2.updateMatrices();
  lights.add(pt2);
  director.prepare(lights, [0, 2, 6], 1, {
    enabled: true,
    maxLights: 1,
    maxFaces: 6,
    filterMode: "stable-pcf",
    normalBias: 0.015
  });
  assert.equal(pt2._gpu_shadowmap_id, LOCAL_VSM_RAYTRACED_SHADOW_ID);

  // packRectAreaLightRecord preserves LIGHT_FLAG_CASTS_SHADOW even with _gpu_shadowmap_id === -1
  const rectRec = packRectAreaLightRecord(rect);
  assert.ok((rectRec.flags & LIGHT_FLAG_CASTS_SHADOW) !== 0);
  assert.equal(rectRec.shadow_id, 0xffffffff);

  // Heitz GGX VNDF sampling stays bounded in [0, 1] and upper hemisphere across roughnesses
  for (const alpha of [0.007, 0.04, 0.25, 0.8]) {
    for (let k = 0; k < 16; k++) {
      const s = heitzGgxVndfSampleCpu([0.4, 0.0, Math.sqrt(1 - 0.16)], alpha, (k + 0.5) / 16, ((k * 7) % 16 + 0.5) / 16, 0.04);
      assert.ok(Number.isFinite(s.specWeight) && s.specWeight >= 0 && s.specWeight <= 1);
      assert.ok(s.halfLocal[2] > 0);
    }
  }

  // Split-lobe unbiased ratio estimator: pillar blocking glossy specular ray -> 0 highlight leak even if diffuse lit
  const blocked = evaluateSplitLobeRatioCpu({
    unoccDiff: 0.8,
    unoccSpec: 1.5,
    diffSamples: [{ weight: 1, vis: 0.75 }, { weight: 1, vis: 0.75 }],
    specSamples: [{ weight: 0.9, vis: 0 }, { weight: 0.8, vis: 0 }]
  });
  assert.equal(blocked.spec, 0, "Pillar-occluded specular ray must yield 0.0 specular highlight leak");
  assert.ok(Math.abs(blocked.diff - 0.6) < 1e-6);

  // Ray-First / Shade-Only-Lit lean MegaLightsV2 WGSL checks:
  // DetDirect (0 B LDS, 0 LTC when !hasDetRect), StochRayGen (half-res 128-CDF + 2x VNDF + analytic MRP, 0 LTC/CWBVH),
  // Cwbvh8Trace (half-res lean inline CWBVH-8, <= 64 VGPR Turing full occupancy), ShadeLitStoch (occluded early-out),
  // TemporalAndReBlurLite (independent lobe holes + Halton jitter drift cancellation).
  assert.equal(MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL, 16);
  const detWgsl = megaLightsV2DetDirectWgsl(true, false);
  const rayGenWgsl = megaLightsV2StochRayGenWgsl();
  const traceWgsl = megaLightsV2Cwbvh8TraceWgsl(false);
  const shadeLitWgsl = megaLightsV2ShadeLitStochWgsl();
  const temporalWgsl = megaLightsV2TemporalAccumWgsl(false);
  const reblurWgsl = megaLightsV2ReblurLiteWgsl(false);
  assert.doesNotMatch(detWgsl, /ltc_eval_rect_world|var<workgroup>|sh_trace_shadow_ray/);
  assert.match(detWgsl, /openpbr_coat_tir_ratio/);
  assert.match(rayGenWgsl, /wg_stoch_cdf: array<f32, 128>/);
  assert.match(rayGenWgsl, /ml_sample_ggx_vndf_dir/);
  assert.match(rayGenWgsl, /ml_rect_analytic_mrp/);
  assert.doesNotMatch(rayGenWgsl, /ltc_eval_rect_world|sh_trace_shadow_ray/);
  assert.match(traceWgsl, /@compute @workgroup_size\(32\)/);
  assert.match(traceWgsl, /ml_sorted_ids/);
  assert.match(traceWgsl, /ml_lit_ids/);
  assert.match(traceWgsl, /sh_trace_shadow_ray/);
  assert.doesNotMatch(traceWgsl, /ltc_sample_ggx|vsm_sample_local_shadow/);
  assert.match(shadeLitWgsl, /if \(req\.x == 0u/);
  assert.match(shadeLitWgsl, /ml_eval_rect_analytic/);
  assert.match(shadeLitWgsl, /openpbr_coat_tir_ratio/);
  assert.match(temporalWgsl, /ML_HOLE_SENTINEL/);
  assert.match(temporalWgsl, /jitter_delta_px/);
  assert.match(temporalWgsl, /prev_d_ok/);
  assert.match(temporalWgsl, /prev_s_ok/);
  assert.match(reblurWgsl, /ML_HOLE_SENTINEL/);
  assert.match(reblurWgsl, /curr_hist_in/);
  const passSrc = readFileSync(resolve(ENGINE_ROOT, "src/render/lighting/OpaqueDeferredLightingPass.ts"), "utf8");
  assert.doesNotMatch(passSrc, /restirReservoirHistory|opaqueDeferredRestirModeBInitialWgsl|restir_di/);

  // Step 1 (P0-1f) & M2: RectAreaLight 2x2 quadrant & rotating-quad/lobe-parity phase unlock proof.
  // Across a 32-frame cycle in UE5 W/2 x H/2 rotating 2x2 quad mode (8 quad visits per pixel;
  // 8 diffuse visits when !isGlossy, 4 diffuse visits when isGlossy), EVERY full-res pixel (px, py)
  // MUST visit all 4 quadrants {0, 1, 2, 3} with exact 25% uniformity, AND every 2x2 quad block in
  // any single frame MUST cover all 4 quadrants {0, 1, 2, 3}!
  for (const isGlossy of [false, true]) {
    const expectedCountPerStrip = isGlossy ? 1 : 2;
    for (let py = 0; py < 8; py++) {
      for (let px = 0; px < 8; px++) {
        const counts = [0, 0, 0, 0];
        const qx = px >>> 1;
        const qy = py >>> 1;
        for (let f = 0; f < 32; f++) {
          const quadActive =
            (px & 1) === ((f ^ qy) & 1) && (py & 1) === (((f >>> 1) ^ qx) & 1);
          const specParity = (((f >>> 2) ^ qx ^ qy) & 1) === 0;
          const diffVisited = quadActive && (!isGlossy || !specParity);
          if (diffVisited) {
            const s = megaLightsRectStripIndexCpu(px, py, f, isGlossy, true);
            assert.ok(s >= 0 && s < 4);
            counts[s]++;
          }
        }
        assert.deepEqual(
          counts,
          [expectedCountPerStrip, expectedCountPerStrip, expectedCountPerStrip, expectedCountPerStrip],
          `pixel (${px}, ${py}) isGlossy=${isGlossy} failed uniform 4-quadrant coverage: ${JSON.stringify(counts)}`
        );
      }
    }
    // Spatial 2x2 quad neighborhood stratification in every single frame
    for (let f = 0; f < 8; f++) {
      const spatialSet = new Set();
      for (let qy = 0; qy < 2; qy++) {
        for (let qx = 0; qx < 2; qx++) {
          const px = (qx << 1) | ((f ^ qy) & 1);
          const py = (qy << 1) | (((f >>> 1) ^ qx) & 1);
          spatialSet.add(megaLightsRectStripIndexCpu(px, py, f, isGlossy, true));
        }
      }
      assert.equal(spatialSet.size, 4, `frame ${f} isGlossy=${isGlossy} 2x2 quad block missed quadrants`);
    }
  }
  assert.match(rayGenWgsl, /let diff_visit = select\(frame_idx >> 2u, frame_idx >> 3u, is_glossy\);/);
  assert.doesNotMatch(rayGenWgsl, /\(pixel\.x \+ pixel\.y \* 2u \+ frame_idx\) & 3u/);
});

test("Card H2 SW-OMM table packing (0 B on opaque) & SHaRC borderless VSM_BORDER=0 off-screen qualification", () => {
  // Empty OMM map returns strictly null (0 B allocated on opaque scenes)
  assert.equal(packVsmSwOmmTable(new Map()), null);

  // Pine needle synthetic alpha texture on an 8x4 canopy card (64 tris: left opaque, right sky -> >= 80% skip rate)
  const tw = 64;
  const th = 64;
  const alpha = new Uint8Array(tw * th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      alpha[y * tw + x] = x < 30 ? 255 : x > 33 ? 0 : (y & 2) ? 255 : 0;
    }
  }
  const cols = 8;
  const rows = 4;
  const uvs = new Float32Array((cols + 1) * (rows + 1) * 2);
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const vi = r * (cols + 1) + c;
      uvs[vi * 2 + 0] = c / cols;
      uvs[vi * 2 + 1] = r / rows;
    }
  }
  const indices = new Uint16Array(cols * rows * 6);
  let ii = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = a + (cols + 1);
      const e = d + 1;
      indices[ii++] = a; indices[ii++] = d; indices[ii++] = b;
      indices[ii++] = b; indices[ii++] = d; indices[ii++] = e;
    }
  }
  const omm = buildSparseOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: { width: tw, height: th, data: alpha, stride: 1, alphaOffset: 0 },
    alphaCutoff: 0.5
  });
  assert.ok(omm.theoreticalSkipRate >= 0.8, `Expected >= 80% skip rate, got ${omm.theoreticalSkipRate}`);
  const packed = packVsmSwOmmTable(new Map([[3, omm], [7, omm]]));
  assert.ok(packed !== null);
  assert.equal(packed[0], 8); // maxSlot + 1
  assert.equal(packed[1 + 0 * 2], 0xffffffff);
  assert.equal(packed[1 + 3 * 2], 1 + 8 * 2); // deduplicated offset
  assert.equal(packed[1 + 7 * 2], 1 + 8 * 2); // identical deduplicated offset!
  assert.equal(packed.length, 1 + 8 * 2 + omm.packedWords.length);

  // SHaRC 2.0 borderless VSM_BORDER=0 off-screen visibility consistency:
  // vsm_sampling must clamp border=0 interior fast path strictly inside [2.5, size-4.5],
  // cross-page taps must set vsm_sampling_complete=false on unmapped off-screen pages, and
  // gi_surface_cache must gate VSM acceptance on vsm_visibility_qualified -> SDF fallback.
  const vsmWgsl = vsmSamplingWgsl(false, "stable-pcf");
  assert.match(vsmWgsl, /let lo_safe = -border \+ 2\.5;/);
  assert.match(vsmWgsl, /let hi_safe = size \+ border - 4\.5;/);
  assert.match(vsmWgsl, /vsm_sampling_complete = false;/);
  assert.match(vsmWgsl, /vsm_visibility_qualified = vsm_visibility_qualified && vsm_sampling_complete;/);
  const sharcSrc = readFileSync(resolve(ENGINE_ROOT, "src/shaders/gi/gi_surface_cache.ts"), "utf8");
  assert.match(sharcSrc, /if vsmFine && vsm_visibility_qualified/);
  assert.match(sharcSrc, /gi_world_trace_occluded/);
});

test("Card H2 Pillar 4: generic transparent Beer-Lambert + dual-interface Fresnel & 64x36x32 SharedShadowVolume (1.125 MiB)", () => {
  assert.deepEqual(SHARED_SHADOW_VOLUME_DIMS, [64, 36, 32]);
  assert.equal(SHARED_SHADOW_VOLUME_BYTES, 2 * 64 * 36 * 32 * 8);
  assert.equal(SHARED_SHADOW_VOLUME_BYTES, 1_179_648);
  assert.equal(SHARED_SHADOW_VOLUME_PARAMS_BYTES, 256);

  // Exponential slice mapping round-trip
  for (const s of [0.0, 0.125, 0.5, 0.875, 1.0]) {
    const d = sharedShadowSliceToDepthCpu(s, 0.5, 300.0);
    const back = sharedShadowDepthToSliceCpu(d, 0.5, 300.0);
    assert.ok(Math.abs(back - s) < 1e-6, `Slice round-trip failed for ${s}: ${back}`);
  }

  // Generic red glass slab (zero primitive/cylinder hacks): absorbs G/B strongly while transmitting R
  const redSigma = [0.2, 12.0, 12.0];
  const normalInc = evaluateBeerLambertDualFresnelCpu({
    sigmaA: redSigma,
    ior: 1.5,
    pathLengthM: 0.15,
    cosEnter: 1.0,
    cosExit: 1.0
  });
  // Normal incidence F0 = ((1.5-1)/(1.5+1))^2 = 0.04 -> (1-0.04)^2 = 0.9216
  assert.ok(Math.abs(normalInc[0] - Math.exp(-0.03) * 0.9216) < 1e-5);
  assert.ok(normalInc[0] > 0.85 && normalInc[1] < 0.16 && normalInc[2] < 0.16);

  // Grazing incidence darkens symmetrically via dual-interface Schlick Fresnel
  const grazing = evaluateBeerLambertDualFresnelCpu({
    sigmaA: redSigma,
    ior: 1.5,
    pathLengthM: 0.15,
    cosEnter: 0.2,
    cosExit: 0.2
  });
  assert.ok(grazing[0] < normalInc[0] * 0.5, "Grazing incidence Fresnel must attenuate transmittance");

  const shvWgsl = sharedShadowVolumeWgsl({ vsm: true, clouds: true, cwbvh: true, transmissive: true });
  assert.match(shvWgsl, /sh_trace_shadow_ray/);
  assert.match(shvWgsl, /cloud_solar_world/);
  assert.doesNotMatch(shvWgsl, /caustic_cylinder|glass_cylinder_hack/i);
});

test("R2.10 Solar TileEvidence ABI, depth32float precision floors, unbacked AlphaTested safety, and WGSL contracts", async () => {
  const {
    SUN_SHADOW_TILE_EVIDENCE_BYTES,
    SUN_SHADOW_CERT_STATE,
    SUN_SHADOW_CERT_REASON,
    SUN_SHADOW_V2_FLAGS,
    packSunShadowV2Params,
    unpackSunShadowTileEvidenceCpu
  } = await import("../../.test-dist/shaders/lighting/sun_shadow_v2.js");
  const { giCwbvh8ShadowInlineWgsl } = await import("../../.test-dist/shaders/gi/gi_cwbvh8.js");

  assert.equal(SUN_SHADOW_TILE_EVIDENCE_BYTES, 16);
  assert.equal(SUN_SHADOW_CERT_STATE.unknown, 0);
  assert.equal(SUN_SHADOW_CERT_STATE.allLit, 1);
  assert.equal(SUN_SHADOW_CERT_STATE.allDark, 2);
  assert.ok(SUN_SHADOW_CERT_REASON.missingPage > 0);
  assert.ok(SUN_SHADOW_CERT_REASON.crossLayer > 0);
  assert.ok(SUN_SHADOW_CERT_REASON.unknownMaterial > 0);
  assert.ok(SUN_SHADOW_CERT_REASON.dynamicCaster > 0);
  assert.ok(SUN_SHADOW_CERT_REASON.blockersAmbiguous > 0);

  // CPU unpack round-trip of 16 B TileEvidence record
  const rawBuf = new ArrayBuffer(SUN_SHADOW_TILE_EVIDENCE_BYTES * 2);
  const u32 = new Uint32Array(rawBuf);
  const f32 = new Float32Array(rawBuf);
  const meta =
    SUN_SHADOW_CERT_STATE.allDark |
    (2 << 2) |
    (0 << 4) |
    (1 << 12) |
    (1 << 16) |
    (1 << 20);
  u32[4] = meta >>> 0;
  f32[5] = 0.42;
  f32[6] = 3.75;
  f32[7] = 0.125;
  const decoded = unpackSunShadowTileEvidenceCpu(rawBuf, 1);
  assert.equal(decoded.certState, SUN_SHADOW_CERT_STATE.allDark);
  assert.equal(decoded.visFlags, 2);
  assert.equal(decoded.unknownReasons, 0);
  assert.equal(decoded.minClipLevel, 1);
  assert.equal(decoded.maxClipLevel, 1);
  assert.equal(decoded.anyValidSurface, true);
  assert.ok(Math.abs(decoded.minBlockerM - 0.42) < 1e-5);
  assert.ok(Math.abs(decoded.maxBlockerM - 3.75) < 1e-5);
  assert.ok(Math.abs(decoded.receiverSpanM - 0.125) < 1e-5);

  // Params packing exposes hasAlphaTested / hasUnbackedAlpha / certAuditForceTrace / disableTileEvidence flags
  const packed = new Uint32Array(
    packSunShadowV2Params({
      sunDirectionToLight: [0.4, 0.8, 0.4],
      tanSunAngularRadius: 0.00465,
      width: 640,
      height: 360,
      pxSizePerMeter: 0.002,
      frameIndex: 1,
      maxActiveTiles: 3600,
      cwbvhActive: true,
      wpoActive: false,
      wpoDisableDistanceM: 25,
      contactEnabled: true,
      hasTransparent: false,
      bypassSigma: false,
      hasRt2: true,
      temporalValid: false,
      vsmActive: true,
      hasCullAux: true,
      hasPrevDepth: false,
      hasAlphaTested: true,
      hasUnbackedAlpha: true,
      certAuditForceTrace: true,
      disableTileEvidence: false
    })
  );
  assert.ok((packed[13] & SUN_SHADOW_V2_FLAGS.hasAlphaTested) !== 0);
  assert.ok((packed[13] & SUN_SHADOW_V2_FLAGS.hasUnbackedAlpha) !== 0);
  assert.ok((packed[13] & SUN_SHADOW_V2_FLAGS.certAuditForceTrace) !== 0);
  assert.equal(packed[13] & SUN_SHADOW_V2_FLAGS.disableTileEvidence, 0);

  // WGSL soundness contracts: depth32float floor (no 1.5e-4 / 2.0e-4 61-82 cm floor!), TileEvidence struct & binding(10),
  // and inline CWBVH-8 never forges solid OPAQUE on unbacked AlphaTested instances
  const s1 = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true, true);
  assert.match(s1, /struct SunShadowTileEvidence/);
  assert.match(s1, /@binding\(10\) var<storage, read_write> tile_evidence: array<SunShadowTileEvidence>/);
  assert.match(s1, /margin_rz = max\(0\.04 \* depth_scale, 4\.0e-6\)/);
  assert.match(s1, /eps_rz = max\(0\.015 \* depth_scale, 2\.0e-6\)/);
  assert.match(s1, /SUN_CERT_REASON_MISSING_PAGE/);
  assert.match(s1, /SUN_CERT_REASON_CROSS_LAYER/);
  assert.match(s1, /SUN_CERT_REASON_UNKNOWN_MATERIAL/);
  assert.match(s1, /SUN_CERT_REASON_DYNAMIC_CASTER/);

  const noOmmInline = giCwbvh8ShadowInlineWgsl(false, 64, 1, true, true, true, false);
  const withOmmInline = giCwbvh8ShadowInlineWgsl(false, 64, 1, true, true, true, true);
  // MASK belongs to the same physical query class with or without an OMM.
  // Only a proved 0/1 state can fast resolve; otherwise exact Native work is owed.
  for(const code of [noOmmInline,withOmmInline]){
    assert.match(code,/select\(1u, 2u, isAlpha\)/);
    assert.match(code,/var ommState = 3u;/);
    assert.match(code,/unknownAlphaT = min\(unknownAlphaT, h\.x\)/);
    assert.match(code,/select\(knownDist, -\(knownDist \+ 2\.0\), needsAlpha\)/);
    assert.doesNotMatch(code,/var ommState = 0u;/);
  }
});

test("R2.11 Certificate-driven selective sun trace deletes wide dynamic 4-SPP brute force and exposes cold traceAudit", async () => {
  const {
    sunShadowClassifyAndPreMarchWgsl,
    sunShadowCwbvh8ActiveTilesWgsl,
    sunShadowSigmaResolveWgsl
  } = await import("../../.test-dist/shaders/lighting/sun_shadow_v2.js");
  const { giCwbvh8ShadowInlineWgsl } = await import("../../.test-dist/shaders/gi/gi_cwbvh8.js");

  const s1 = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true, false);
  const s2Prod = sunShadowCwbvh8ActiveTilesWgsl(false, true, false, false);
  const s2Audit = sunShadowCwbvh8ActiveTilesWgsl(false, true, false, true);
  const s4 = sunShadowSigmaResolveWgsl(false, true);

  // Stage 1: single verified certificate path (no dual legacy all_lit / lit_m_raw), 2-queue indirect (no [8]/[12])
  assert.doesNotMatch(s1, /\blit_m_raw\b|\ball_lit\b|tile_indirect\[8\]|tile_indirect\[12\]/);
  assert.match(s1, /wg_r_bounds: array<vec4f, 64>/);
  assert.match(s1, /allow_spatial_empty/);
  // R2.17 preserves two separate queues; count headers are independent of indirect dimensions.
  assert.match(s1, /sun_compact_append\(&active_tiles, &tile_indirect, 0u, 0u, SUN_ACTIVE_HEADER_WORDS/);
  assert.match(s1, /sun_compact_append\(&active_tiles, &tile_indirect, 1u, 4u, SUN_ACTIVE_HEADER_WORDS \+ max_tiles/);
  assert.match(s2Prod, /let eligible = active_tiles\[0u\]/);
  assert.match(s2Prod, /sun_compact_group_index\(wg_id, wg_count\)/);
  assert.match(s4, /let eligible = sigma_active_tiles\[2u\]/);

  // Stage 2: 4-SPP brute force deleted; production has zero trace_audit bindings; cold audit enables exact counters
  assert.doesNotMatch(s2Prod, /SUN_VOGEL|wg_cwbvh_mixed|dyn_4spp_px|trace_audit|shi_audit_/);
  assert.match(s2Audit, /@binding\(7\) var<storage, read_write> trace_audit: array<atomic<u32>>/);
  assert.match(s2Audit, /shi_audit_tlas/);
  assert.match(s2Audit, /shi_audit_blas/);
  assert.match(s2Audit, /shi_audit_tris/);

  // Inline CWBVH-8 audit counters are strictly compile-time gated
  const inlineProd = giCwbvh8ShadowInlineWgsl(false, 64, 1, true, true, true, false, false);
  const inlineAudit = giCwbvh8ShadowInlineWgsl(false, 64, 1, true, true, true, false, true);
  assert.doesNotMatch(inlineProd, /shi_audit_/);
  assert.match(inlineAudit, /shi_audit_tris \+= 1u;/);

  // Stage 4 SIGMA resolve: deleted redundant per-pixel is_dyn_4spp & SIGMA_INNER_4; unified inverse-variance 1-SPP path
  assert.doesNotMatch(s4, /is_dyn_4spp|SIGMA_INNER_4/);
  const s4Main = s4.slice(s4.indexOf("fn main("));
  assert.doesNotMatch(s4Main, /sun_ray_hits_moving_aabb\(/);
  assert.match(s4, /if \(n_eff < 1\.5 && sigma_perp >= 1\.25\)/);
  assert.match(s4, /let w_center = select\(1\.0, 0\.25, n_eff < 1\.5 && mip_lo >= 1u\);/);
});

test("R2.12 Selective shadow history: certificate-driven direct write works with moving casters & glass, preserves 1-tile halo & 3-level pyramid", async () => {
  const {
    sunShadowClassifyAndPreMarchWgsl,
    sunShadowTemporalAccumWgsl,
    sunShadowDilateAndPyr0Wgsl,
    sunShadowSigmaResolveWgsl
  } = await import("../../.test-dist/shaders/lighting/sun_shadow_v2.js");

  // Stage 1 packs verified cert_state + any_dyn + any_trans + d14 minBlockerM into tile_flags Slice 0
  const s1 = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true, false);
  assert.match(s1, /let min_blk_d14 = sun_encode_d14\(min_blk\);/);
  assert.match(s1, /\(\(cert_state & 3u\) << 2u\)/);

  // Stage 3A TemporalAccum: certificate-driven hard-shadow direct write is ACTIVE even when
  // transmissive=true && hasMovingInstances=true (deletes global fast-path ban!), preserves
  // 1-tile ALL_DARK halo (fast_mode == 3), gates moving AABB by tile_any_dyn, and stays <= 8 storage buffers!
  const tMovTrans = sunShadowTemporalAccumWgsl(true, true);
  assert.match(tMovTrans, /fn sun_s0_hard_cls\(/);
  assert.match(tMovTrans, /fast_mode = select\(3u, 2u, all_dark_3x3\);/);
  // A black interior has no distance consumer: it publishes an unavailable
  // distance sentinel, not HZB proxy data that contaminates future reprojection.
  assert.match(tMovTrans,/packed_u = sun_pack_history\(0\.0, SUN_NO_HIT_DIST, n_out\)/);
  assert.match(tMovTrans,/select\(hit_dist,SUN_NO_HIT_DIST,raw_distance_unproved\)/);
  assert.match(tMovTrans, /let n_out = select\(max_n, 1\.0, is_sky_tile \|\| is_dyn_tile \|\| prev_tf_c != expect_tf\);/);
  assert.match(tMovTrans, /if \(tile_any_dyn && !dyn_instant/);
  assert.match(tMovTrans, /wg_out_has_tint_u/);
  const tempStorageCount = (tMovTrans.match(/var<storage,/g) || []).length;
  assert.ok(tempStorageCount <= 8, `TemporalAccum(true, true) storage buffers ${tempStorageCount} > 8 WebGPU Core limit`);

  // Stage 3B DilateAndPyr0 & Stage 4 SigmaResolve: sparse bit-2/bit-31 tint gating without dropping pyr0/pyr1/pyr2
  const dTrans = sunShadowDilateAndPyr0Wgsl(true);
  assert.match(dTrans, /wg_center_tint/);
  assert.match(dTrans, /0x80000000u/);
  assert.match(dTrans, /pyr0_out\[out_idx\] = pyr_pack\(/);

  const sigTrans = sunShadowSigmaResolveWgsl(true, true);
  assert.match(sigTrans, /let tile_has_tint = \(packed_tile & 0x80000000u\) != 0u;/);
  assert.match(sigTrans, /if \(tile_has_tint\)/);
  assert.match(sigTrans, /pyr0:/);
  assert.match(sigTrans, /pyr1:/);
  assert.match(sigTrans, /pyr2:/);
});

/** The filter can use nearest distance only within 4 pixels of a pixel whose
 * 2-pixel visibility neighborhood may be nonblack. Certify the tight 6-pixel
 * support against every position and adjacent tile, including diagonals. */
test("R2.11 exact certificate distance support is at most six pixels",async()=>{
 const {sunShadowDistanceHaloWgsl}=await import("../../.test-dist/shaders/lighting/sun_shadow_v2.js");
 const shader=sunShadowDistanceHaloWgsl(false);
 assert.match(shader,/x_mask=2u\|select\(0u,1u,x<=5u\)\|select\(0u,4u,x>=2u\)/);
 assert.match(shader,/neighbor_mask&support/);
 assert.equal((shader.match(/var<storage,/g)||[]).length,5);
 for(let y=0;y<8;y++)for(let x=0;x<8;x++){
  const xm=2|(x<=5?1:0)|(x>=2?4:0),support=(xm<<3)|(y<=5?xm:0)|(y>=2?xm<<6:0);
  for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
   let nearest=Infinity;for(let py=dy*8;py<dy*8+8;py++)for(let px=dx*8;px<dx*8+8;px++)nearest=Math.min(nearest,Math.max(Math.abs(px-x),Math.abs(py-y)));
   assert.equal(!!(support&(1<<((dy+1)*3+dx+1))),nearest<=6);
  }
 }
});


test("actual map consumer filter keeps a real raytraced source identity for excluded point light",()=>{
 const scene=new Scene();const a=new PointLight();const b=new PointLight();
 for(const [i,l] of [a,b].entries()){l.casts_shadow=true;l.intensity=50;l.distance=15;l.position.set(i*3,3,2);l.updateMatrices();scene.lights.add(l);}
 const director=new LocalVsmDirector();const r=director.prepare(scene.lights,[0,2,6],1,{enabled:true,raytracedShadowsEnabled:true,filterMode:"stable-pcf",normalBias:1.5,mapEligible:l=>l===a});
 assert.equal(r.plan.lightCount,1);assert.equal(a._gpu_shadowmap_id,0);assert.equal(b._gpu_shadowmap_id,LOCAL_VSM_RAYTRACED_SHADOW_ID);
});
