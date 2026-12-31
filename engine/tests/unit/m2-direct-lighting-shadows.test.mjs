import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M,
  SUN_SHADOW_V2_DEFAULT_CWBVH_START_M,
  SUN_SHADOW_V2_FLAGS,
  SUN_SHADOW_V2_MAX_NEFF,
  SUN_SHADOW_DILATE_AND_PYR0_WGSL,
  packSunShadowV2Params,
  sunShadowClassifyAndPreMarchWgsl,
  sunShadowSigmaResolveWgsl,
  sunShadowTemporalAccumWgsl
} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
import {
  LOCAL_LIGHT_DIRECT_MAX_SHADOWED,
  LOCAL_LIGHT_DIRECT_MAX_TOTAL,
  MEGALIGHTS_V2_FLAGS,
  MEGALIGHTS_V2_REQ_FLAGS,
  megaLightsParallelPrefixSumCpu,
  megaLightsRectQuadrantCpu,
  megaLightsV2TraceIndirectFinalizeWgsl,
  megaLightsV2Cwbvh8TraceWgsl,
  megaLightsV2DetDirectWgsl,
  megaLightsV2LitIndirectFinalizeWgsl,
  megaLightsV2LocalVsmStochWgsl,
  megaLightsV2ReblurLiteWgsl,
  megaLightsV2ShadeLitStochWgsl,
  megaLightsV2StochRayGenWgsl,
  megaLightsV2TemporalAccumWgsl,
  packMegaLightsV2Params,
  selectLocalLightRouting
} from "../../.test-dist/shaders/lighting/megalights_v2.js";
import { LOCAL_VSM_CUBE_FACE_BASIS } from "../../.test-dist/gpu/GpuLocalVsmAbi.js";
import {
  localVsmRemapCubeUvCpu,
  vsmLocalSamplingWgsl
} from "../../.test-dist/shaders/vsm/vsm_local_sampling.js";
import { opaqueDeferredLocalLightWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");

function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function norm3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function cubeDirFromFaceUv(face, uv) {
  const [f, u] = LOCAL_VSM_CUBE_FACE_BASIS[face];
  const r = cross3(f, u);
  const nx = uv[0] * 2 - 1;
  const ny = 1 - uv[1] * 2;
  return norm3([
    f[0] + nx * r[0] + ny * u[0],
    f[1] + nx * r[1] + ny * u[1],
    f[2] + nx * r[2] + ny * u[2]
  ]);
}

test("M2-1 SunShadow: decoupled contact pre-march (0-25 cm) vs CWBVH-8 start (1.5 cm) + dynamic temporal reproj + SIGMA optimizations", () => {
  assert.equal(SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M, 0.25);
  assert.equal(SUN_SHADOW_V2_DEFAULT_CWBVH_START_M, 0.015);
  assert.equal(SUN_SHADOW_V2_MAX_NEFF, 8.0);

  const buf = packSunShadowV2Params({
    sunDirectionToLight: [0.4, 0.7, 0.5],
    tanSunAngularRadius: 0.00465,
    width: 1920,
    height: 1080,
    pxSizePerMeter: 0.001,
    frameIndex: 7,
    maxActiveTiles: 32400,
    cwbvhActive: true,
    wpoActive: false,
    wpoDisableDistanceM: 0,
    contactEnabled: true,
    contactMaxDistM: 0.25,
    cwbvhStartM: 0.015,
    maxNeff: 2.0,
    hasTransparent: false,
    bypassSigma: false,
    hasRt2: true,
    temporalValid: true,
    vsmActive: true,
    hasCullAux: true,
    hasPrevDepth: true,
    hasDynamicReproj: true,
    jitterDeltaPx: [0.25, -0.125]
  });
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  assert.ok(Math.abs(f32[4] - 0.015) < 1e-6, "range_params.x must hold CWBVH-8 start (1.5 cm)");
  assert.ok(Math.abs(f32[18] - 0.25) < 1e-6, "jitter_contact_params.z must hold independent 25 cm contact reach");
  assert.ok(Math.abs(f32[19] - 2.0) < 1e-6, "jitter_contact_params.w must hold dynamic max_neff");
  assert.notEqual(u32[13] & SUN_SHADOW_V2_FLAGS.hasDynamicReproj, 0);

  const classifyWgsl = sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true);
  assert.match(classifyWgsl, /jitter_contact_params\.z/, "Stage 1A must read independent contactMaxDistM");

  const tempWgsl = sunShadowTemporalAccumWgsl(false);
  assert.match(tempWgsl, /curr_identity/);
  assert.match(tempWgsl, /prev_identity/);
  assert.match(tempWgsl, /source_instances/);
  assert.match(tempWgsl, /eengine_instance_motion_identity/);
  assert.match(tempWgsl, /eengine_instance_previous_from_current/);
  assert.doesNotMatch(tempWgsl, /wg_raw_vis: array<f32, 100>/);
  const tempRevertWgsl = sunShadowTemporalAccumWgsl(false, true, true);
  assert.match(tempRevertWgsl, /wg_raw_vis: array<f32, 100>/);

  // Stage 3B must stay in integer d14/vis_q inside separable 9-tap passes (no exp2 inside loops).
  const mainStart = SUN_SHADOW_DILATE_AND_PYR0_WGSL.indexOf("fn main");
  const mainBody = SUN_SHADOW_DILATE_AND_PYR0_WGSL.slice(mainStart);
  assert.doesNotMatch(mainBody, /sun_unpack_history\(/, "Stage 3B main must decode d14 once, not 27x via sun_unpack_history");

  // Stage 4 must use rational depth weights + steady-state 4-tap fast path (zero inner exp() calls in code).
  const sigmaWgsl = sunShadowSigmaResolveWgsl(false, true);
  const sigmaMainNoComments = sigmaWgsl.slice(sigmaWgsl.indexOf("fn main")).replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(sigmaMainNoComments, /\bexp\(/, "Stage 4 main must avoid inner exp() SFU calls");
});

test("M2-2 Local VSM: exact 90-degree cube-face UV remapping across all 6 faces x 4 edges x 4 corners", () => {
  const offsets = [
    [-0.04, 0.25],
    [-0.04, 0.75],
    [1.04, 0.25],
    [1.04, 0.75],
    [0.25, -0.04],
    [0.75, -0.04],
    [0.25, 1.04],
    [0.75, 1.04],
    [-0.03, -0.03],
    [1.03, -0.03],
    [-0.03, 1.03],
    [1.03, 1.03]
  ];
  for (let face = 0; face < 6; face++) {
    for (const extUv of offsets) {
      const remapped = localVsmRemapCubeUvCpu(face, extUv);
      assert.notEqual(remapped.face, face, `face ${face} extUv ${extUv} must cross into an adjacent cube face`);
      assert.ok(remapped.uv[0] >= 0 && remapped.uv[0] <= 1);
      assert.ok(remapped.uv[1] >= 0 && remapped.uv[1] <= 1);
      const dOrig = cubeDirFromFaceUv(face, extUv);
      const dAdj = cubeDirFromFaceUv(remapped.face, remapped.uv);
      const dot = dOrig[0] * dAdj[0] + dOrig[1] * dAdj[1] + dOrig[2] * dAdj[2];
      assert.ok(dot > 1 - 1e-6, `3D ray mismatch on face ${face} -> ${remapped.face} (${extUv}): dot=${dot}`);
    }
  }

  const samplingWgsl = vsmLocalSamplingWgsl(false);
  assert.match(samplingWgsl, /fn local_vsm_cube_dir/);
  assert.match(samplingWgsl, /fn local_vsm_cube_project_uv/);
  assert.match(samplingWgsl, /fn local_vsm_cube_rz_depth/);
  assert.match(samplingWgsl, /fn local_vsm_resolve_cascade/);
  assert.match(samplingWgsl, /fn local_vsm_resolve_cross_tap/);
  assert.match(samplingWgsl, /target_local >= vec2f\(0\.5\)/);
  assert.match(samplingWgsl, /revert_m2_seam/);
});

test("M2-3 Unified physical local light routing & total retirement of restir_di.ts", () => {
  assert.equal(existsSync(resolve(ENGINE_ROOT, "src/shaders/restir_di.ts")), false, "restir_di.ts must be deleted");
  assert.equal(LOCAL_LIGHT_DIRECT_MAX_SHADOWED, 8);
  assert.equal(LOCAL_LIGHT_DIRECT_MAX_TOTAL, 16);

  assert.equal(
    selectLocalLightRouting({ localLightCount: 0, hasDirectionalLights: false, hasShadowedRectAreaLights: false, hasLocalShadows: false }),
    "none"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 0, hasDirectionalLights: true, hasShadowedRectAreaLights: false, hasLocalShadows: false }),
    "direct"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 8, hasDirectionalLights: false, hasShadowedRectAreaLights: false, hasLocalShadows: true }),
    "megaLightsV2"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 9, hasDirectionalLights: false, hasShadowedRectAreaLights: false, hasLocalShadows: true }),
    "megaLightsV2"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 16, hasDirectionalLights: false, hasShadowedRectAreaLights: false, hasLocalShadows: false }),
    "direct"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 17, hasDirectionalLights: false, hasShadowedRectAreaLights: false, hasLocalShadows: false }),
    "direct"
  );
  assert.equal(
    selectLocalLightRouting({ localLightCount: 1, hasDirectionalLights: false, hasShadowedRectAreaLights: true, hasLocalShadows: false }),
    "megaLightsV2"
  );

  // Direct punctual-only specialization must strip LTC LUT & rect light code completely.
  const punctualDirect = opaqueDeferredLocalLightWgsl({
    physicalSun: true,
    globalIllumination: false,
    localLights: true,
    localShadows: true,
    localContactShadows: false,
    hasRectAreaLights: false,
    ambientOcclusion: "off",
    reflections: "off"
  });
  assert.doesNotMatch(punctualDirect, /ltc_eval_rect_world|LtcPixelContext|ltc_mat_tex/);
  assert.match(punctualDirect, /re_direct_standard_fast/);
  assert.doesNotMatch(punctualDirect, /for \(var k = 0u; k < i; k\+\+\)/, "O(N^2) per-pixel dedup must be removed");
});

test("M2-4 MegaLightsV2 Roofline: parallel prefix-sum CDF, 2x2 2D quadrant stratification, compact indirect sort", () => {
  // Verify 64-lane parallel Hillis-Steele prefix sum matches exact serial prefix sum across lengths 0..128.
  for (const n of [0, 1, 2, 7, 16, 63, 64, 65, 97, 128]) {
    const weights = Array.from({ length: n }, (_, i) => ((i * 37 + 13) % 97) * 0.1 + 0.05);
    const par = megaLightsParallelPrefixSumCpu(weights);
    assert.equal(par.length, n);
    if (n > 0) {
      let sum = 0;
      const serial = weights.map((w) => (sum += w));
      const inv = 1 / sum;
      for (let i = 0; i < n; i++) {
        const expected = i + 1 === n ? 1.0 : serial[i] * inv;
        assert.ok(
          Math.abs(par[i] - expected) < 1e-5,
          `parallel prefix sum mismatch at n=${n}, i=${i}: got ${par[i]} vs ${expected}`
        );
        if (i > 0) {
          assert.ok(par[i] >= par[i - 1], `CDF must be non-decreasing at n=${n}, i=${i}`);
        }
      }
      assert.equal(par[n - 1], 1.0);
    }
  }

  // Verify 2x2 2D quadrant stratification covers all 4 quadrants uniformly & stays in [-1, 1]^2.
  for (const isGlossy of [false, true]) {
    const counts = [0, 0, 0, 0];
    for (let f = 0; f < 32; f++) {
      const quadActive = (0 & 1) === ((f ^ 0) & 1) && (0 & 1) === (((f >>> 1) ^ 0) & 1);
      const specParity = (((f >>> 2) ^ 0 ^ 0) & 1) === 0;
      if (quadActive && (!isGlossy || !specParity)) {
        const q = megaLightsRectQuadrantCpu(0, 0, f, isGlossy, 0.37, 0.61, true);
        counts[q.quadrant]++;
        assert.ok(q.su >= -1 && q.su <= 1 && q.sv >= -1 && q.sv <= 1);
      }
    }
    const exp = isGlossy ? 1 : 2;
    assert.deepEqual(counts, [exp, exp, exp, exp]);
  }

  // Flags & params packing
  const pBuf = packMegaLightsV2Params({
    preExposure: 1,
    prevPreExposure: 1,
    frameIndex: 3,
    cwbvhActive: true,
    localVsmActive: true,
    temporalValid: true,
    hasPrevDepth: true,
    hasTransparent: false,
    allStochastic: true,
    hasDet: false,
    compactSort: true,
    admittedLightCount: 64
  });
  const flags = new Uint32Array(pBuf)[5];
  assert.notEqual(flags & MEGALIGHTS_V2_FLAGS.allStochastic, 0);
  assert.equal(flags & MEGALIGHTS_V2_FLAGS.hasDet, 0);
  assert.notEqual(flags & MEGALIGHTS_V2_FLAGS.compactSort, 0);
  assert.notEqual(MEGALIGHTS_V2_REQ_FLAGS.localVsm, 0);

  // WGSL kernel checks
  const detWgsl = megaLightsV2DetDirectWgsl(true, true);
  assert.doesNotMatch(detWgsl, /for \(var k = 0u; k < i; k\+\+\)/);
  assert.match(detWgsl, /ml_load_pixel_closure/);
  const detMainAndHelpers = detWgsl.slice(detWgsl.indexOf("struct MlPixelClosure"));
  assert.equal((detMainAndHelpers.match(/closure_pool_load_slab1\(/g) ?? []).length, 1, "DetDirect must call closure_pool_load_slab1 once per pixel");

  const rayGenWgsl = megaLightsV2StochRayGenWgsl(true);
  assert.doesNotMatch(rayGenWgsl, /if \(lid == 0u && atomicLoad\(&wg_tile_valid\)/);
  assert.match(rayGenWgsl, /ml_sorted_ids/);
  assert.match(rayGenWgsl, /wg_bin_off/);
  assert.match(rayGenWgsl, /ml_lit_ids/);

  assert.match(megaLightsV2TraceIndirectFinalizeWgsl(), /ml_indirect\[0\]/);
  assert.match(megaLightsV2LitIndirectFinalizeWgsl(), /ml_indirect\[1\]/);
  assert.match(megaLightsV2Cwbvh8TraceWgsl(false, true), /ml_sorted_ids/);
  assert.match(megaLightsV2LocalVsmStochWgsl(), /ML_REQ_LOCAL_VSM/);
  assert.doesNotMatch(megaLightsV2ShadeLitStochWgsl(true, false, true), /ltc_eval_rect_world|vsm_sample_local_shadow/);
  assert.match(megaLightsV2ShadeLitStochWgsl(true, false, true), /ml_eval_brdf_standard_fast/);
  assert.doesNotMatch(megaLightsV2ShadeLitStochWgsl(true, true, false), /vsm_sample_local_shadow/);
  assert.match(megaLightsV2ShadeLitStochWgsl(true, true, false), /ml_eval_rect_mis_spec_fast/);
  assert.match(megaLightsV2ShadeLitStochWgsl(true, true, false), /ml_ggx_vndf_pdf/);
  assert.match(megaLightsV2TemporalAccumWgsl(false), /prev_hist_in/);
  assert.match(megaLightsV2TemporalAccumWgsl(true), /hist_io/);
  assert.match(megaLightsV2ReblurLiteWgsl(false), /curr_hist_in/);
  assert.match(megaLightsV2ReblurLiteWgsl(false), /if \(has_det\)/);
});

test("M2-5 SharedShadowVolume decoupled from fog switch & unified WorldSceneQuery CWBVH-8 ownership (R2.01)", () => {
  const lowerSrc = readFileSync(resolve(ENGINE_ROOT, "src/render/program/FrameProgramLowering.ts"), "utf8");
  assert.match(
    lowerSrc,
    /const hasForwardTransp = request\.hasOit \|\| request\.hasSeparateTranslucency;/,
    "SharedShadowVolume must activate on forward OIT/SeparateTranslucency even when fog is off (0 Pass / 0 B on glass-only scenes)"
  );
  assert.match(lowerSrc, /hasForwardTransp\)/);
  assert.match(lowerSrc, /revert\.m2-shv-decouple-fog/);
  assert.match(lowerSrc, /const resolveInlineQuery = \(f: SceneFrameBindings\) => f\.worldQuery\?\.inlineQuery \?\? null;/);
  assert.doesNotMatch(lowerSrc, /shadowAccel/, "Dual ShadowAccelerationOwner path must be retired");

  const worldQuerySrc = readFileSync(resolve(ENGINE_ROOT, "src/render/WorldSceneQuery.ts"), "utf8");
  assert.match(worldQuerySrc, /"WorldSceneQuery"/, "WorldSceneQuery must account under WorldSceneQuery (isolated from GI zero-tax)");
});
