import test from "node:test";
import assert from "node:assert/strict";

import {
  CAPTURE_OVERRIDE_IDS,
  armCaptureOverrides,
  captureAmortizationOff,
  clearCaptureOverrides,
} from "../../.test-dist/devtools/CaptureOverrides.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_DUAL_FAST_CAP,
  GI_SURFACE_CACHE_DUAL_RESET_COUNT,
  GI_SURFACE_CACHE_DUAL_WINDOW_BIT,
  GI_SURFACE_CACHE_DUAL_Z_THRESHOLD,
  GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_RESET_LOCAL_WGSL,
  giSurfaceCacheDualWindowStep,
  giSurfaceCacheOwnerWgsl,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { giDiffLightSnapshots } from "../../.test-dist/render/gi/GiLightGrid.js";
import { VSM_LOCAL_DEMAND_WGSL } from "../../.test-dist/shaders/vsm/vsm_local_demand.js";
import { localVsmTerminatorTerms, vsmLocalSamplingWgsl } from "../../.test-dist/shaders/vsm/vsm_local_sampling.js";
import {
  GI_WORLD_FINE_TABLE_TOTAL_WORDS,
  GI_WORLD_LOCAL_INST_DATA_BASE,
  GI_WORLD_LOCAL_INST_HEADER_BASE,
  GI_WORLD_LOCAL_INST_MAX,
  GI_WORLD_LOCAL_INST_WORDS,
  GI_WORLD_SDF_TABLE_SLOTS,
  giWorldSdfComposeWgsl,
  giWorldSdfLocalInstancesWgsl,
} from "../../.test-dist/shaders/gi/gi_world_sdf.js";
import {
  GI_DYNAMIC_PATCH_THRESHOLD,
  GI_RECENT_TRANSFORM_TTL_SERIALS,
  GiDynamicClassifier,
} from "../../.test-dist/render/gi/GiDynamicClassifier.js";
import {
  GI_WORLD_HIT_FLAGS,
  GI_WORLD_TRACE_WGSL,
  giWorldTraceLocalObbCpu,
} from "../oracle/reference/gi-world-sdf-legacy-trace.mjs";
import {
  evaluateHalfGiPlaneBilateralWeight,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredHalfResGiWgsl,
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

function makePrng(seed = 0x517cc1b7) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormal(rand) {
  const u1 = Math.max(rand(), 1e-7);
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

test("Card F: all 5 single-variable revert switches are registered in CaptureOverrides", () => {
  const required = [
    "revert.gi-sharc-dual-window",
    "revert.local-vsm-dynamic-f2",
    "revert.local-vsm-terminator-f4",
    "revert.gi-local-obb-sdf-f5",
    "revert.half-gi-plane-upsample-f6",
  ];
  for (const name of required) {
    assert.ok(CAPTURE_OVERRIDE_IDS.includes(name), `missing override: ${name}`);
  }
  clearCaptureOverrides();
  for (const name of required) {
    assert.equal(captureAmortizationOff(name), false);
  }
  armCaptureOverrides(["revert.gi-sharc-dual-window"]);
  assert.equal(captureAmortizationOff("revert.gi-sharc-dual-window"), true);
  clearCaptureOverrides();
});

test("Card F1: SHaRC 2.0 dual-window estimator is unbiased in steady state, immune to 1-frame fireflies, and resets steps in <= 2 frames", () => {
  assert.equal(GI_SURFACE_CACHE_INDIRECT_WORDS, 4, "SHaRC 2.0 expands indirect slot from 8 B to 16 B (80 B/cell)");
  const totalBytesPerCell = 80;
  assert.equal(GI_SURFACE_CACHE_CAPACITY * totalBytesPerCell, 20 * 1024 * 1024, "262144 x 80 B = exact 20.00 MiB");
  assert.equal(GI_SURFACE_CACHE_DUAL_FAST_CAP, 4.0);
  assert.equal(GI_SURFACE_CACHE_DUAL_Z_THRESHOLD, 3.0);
  assert.equal(GI_SURFACE_CACHE_DUAL_RESET_COUNT, 0.2);

  const rand = makePrng(0x20261214);
  const trueMean = 1.8;
  const perRayStd = 0.65;
  const kValid = 4;
  const maxCount = 24;

  // 1) Steady-state 20,000-step Monte Carlo: zero bias, minimal false resets, high average M_slow.
  let st = { eSlow: [trueMean, trueMean, trueMean], mSlow: 24, sigmaSlow: perRayStd, hystState: 0, lFast: trueMean, mFast: 4 };
  let sumE = 0;
  let sumM = 0;
  let falseResets = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const noise = (makeNormal(rand) * perRayStd) / Math.sqrt(kValid);
    const sample = Math.max(0, trueMean + noise);
    const next = giSurfaceCacheDualWindowStep(st, [sample, sample, sample], kValid, maxCount, true);
    if (next.resetTriggered) {
      falseResets++;
    }
    st = next;
    sumE += st.eSlow[0];
    sumM += st.mSlow;
  }
  const relBias = Math.abs(sumE / N - trueMean) / trueMean;
  const avgM = sumM / N;
  const fpRate = falseResets / N;
  assert.ok(relBias < 0.005, `steady-state bias must stay < 0.5%, got ${(relBias * 100).toFixed(3)}%`);
  assert.ok(avgM >= 23.0, `steady-state avg M_slow must stay high (>= 23/24), got ${avgM.toFixed(2)}`);
  assert.ok(fpRate < 0.002, `false-positive reset rate must be < 0.2%, got ${(fpRate * 100).toFixed(3)}%`);

  // 2) Single-frame 5% firefly immunity & heavy-tailed unbiasedness (true mean = 0.95*1.8 + 0.05*14.4 = 2.43):
  //    isolated 1-frame 8x spikes must trigger 0 false resets AND preserve unbiased energy (< 1% error).
  let stHeavy = { eSlow: [2.43, 2.43, 2.43], mSlow: 24, sigmaSlow: 2.8, hystState: 0, lFast: 2.43, mFast: 8 };
  let fireflyResets = 0;
  let heavySum = 0;
  const heavyN = 4000;
  for (let i = 0; i < heavyN; i++) {
    const isFirefly = i % 20 === 10;
    const sample = isFirefly ? trueMean * 8.0 : trueMean;
    const next = giSurfaceCacheDualWindowStep(stHeavy, [sample, sample, sample], kValid, maxCount, true);
    if (next.resetTriggered) {
      fireflyResets++;
    }
    stHeavy = next;
    heavySum += stHeavy.eSlow[0];
  }
  assert.equal(fireflyResets, 0, "isolated 1-frame fireflies must never trigger 2-frame hysteresis reset");
  const heavyBias = Math.abs(heavySum / heavyN - 2.43) / 2.43;
  assert.ok(heavyBias < 0.01, `heavy-tailed 5% 8x firefly stream must remain unbiased (< 1%), got ${(heavyBias * 100).toFixed(3)}%`);

  // Also verify an isolated single-frame 8x spike on a smooth low-noise cell triggers 0 resets!
  let stIso = { eSlow: [trueMean, trueMean, trueMean], mSlow: 24, sigmaSlow: perRayStd, hystState: 0, lFast: trueMean, mFast: 8 };
  let isoResets = 0;
  for (let i = 0; i < 40; i++) {
    const sample = i === 10 ? trueMean * 8.0 : trueMean;
    const next = giSurfaceCacheDualWindowStep(stIso, [sample, sample, sample], kValid, maxCount, true);
    if (next.resetTriggered) {
      isoResets++;
    }
    stIso = next;
  }
  assert.equal(isoResets, 0, "isolated single-frame 8x spike on smooth cell must trigger 0 resets");

  // 3) Upward lighting step (0.15 -> 3.0, e.g. skylight opening / light turn-on / lightning): T_95% <= 2 frames!
  let stUp = { eSlow: [0.15, 0.15, 0.15], mSlow: 24, sigmaSlow: 0.05, hystState: 0, lFast: 0.15, mFast: 4 };
  let upFrames = 99;
  for (let f = 1; f <= 8; f++) {
    stUp = giSurfaceCacheDualWindowStep(stUp, [3.0, 3.0, 3.0], kValid, maxCount, true);
    const frac = (stUp.eSlow[0] - 0.15) / (3.0 - 0.15);
    if (frac >= 0.95 && upFrames === 99) {
      upFrames = f;
    }
  }
  assert.ok(upFrames <= 2, `upward step must reach T_95% within <= 2 frames, got frame ${upFrames}`);

  // 4) Downward lighting step (3.0 -> 0.15, e.g. shutter closing / light turn-off): symmetric sensitivity & T_95% <= 2!
  let stDown = { eSlow: [3.0, 3.0, 3.0], mSlow: 24, sigmaSlow: 0.25, hystState: 0, lFast: 3.0, mFast: 4 };
  let downResetFrame = 99;
  let downT95Frame = 99;
  for (let f = 1; f <= 8; f++) {
    const next = giSurfaceCacheDualWindowStep(stDown, [0.15, 0.15, 0.15], kValid, maxCount, true);
    if (next.resetTriggered && downResetFrame === 99) {
      downResetFrame = f;
    }
    stDown = next;
    const frac = (3.0 - stDown.eSlow[0]) / (3.0 - 0.15);
    if (frac >= 0.95 && downT95Frame === 99) {
      downT95Frame = f;
    }
  }
  assert.equal(downResetFrame, 2, `downward step must trigger hysteresis reset on frame 2, got ${downResetFrame}`);
  assert.ok(downT95Frame <= 2, `downward step must reach T_95% within <= 2 frames, got frame ${downT95Frame}`);

  // 5) WGSL contracts: dual-window flag, dynamic scene flag, Tier-0 dirty priority, non-zero local clamp.
  const ownerWgsl = giSurfaceCacheOwnerWgsl(true, true);
  assert.match(ownerWgsl, /GI_SURFACE_CACHE_DUAL_WINDOW_BIT|2048u/);
  assert.match(ownerWgsl, new RegExp(`${GI_SURFACE_CACHE_DUAL_WINDOW_BIT}u`));
  assert.match(ownerWgsl, new RegExp(`${GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT}u`));
  assert.match(ownerWgsl, /gi_surface_cache_indirect\[base \+ 2u\]/);
  assert.match(ownerWgsl, /gi_surface_cache_indirect\[base \+ 3u\]/);
  assert.match(GI_SURFACE_CACHE_RESET_LOCAL_WGSL, /gi_surface_cache_write_local\(i, localPrev\.xyz, 0\.0\)/, "local reset must preserve prior radiance while clamping count, never zero into black square");
});

test("Card F1: giDiffLightSnapshots separates smooth local-light orbit from discrete power/toggle steps", () => {
  const base = [{
    id: 1,
    type: 0,
    posOrDir: [0, 2, 0],
    colorIntensity: [10, 10, 10],
    range: 8,
    radius: 0.1,
    spotDir: [0, -1, 0],
    coneCos: 0.5,
    penumbraCos: 0.7,
  }];
  // Smooth orbit: small position delta, same luminance & range -> hadStep = false, dirtyBoxes emitted!
  const orbited = [{ ...base[0], posOrDir: [0.05, 2, 0.03] }];
  const diffOrbit = giDiffLightSnapshots(base, orbited);
  assert.equal(diffOrbit.fullReset, false);
  assert.equal(diffOrbit.hadStep, false, "smooth light orbit must not trigger global lighting step");
  assert.ok(diffOrbit.dirtyBoxes.length >= 1, "smooth orbit still emits local dirty boxes");

  // Discrete toggle / power jump -> hadStep = true!
  const stepped = [{ ...base[0], colorIntensity: [0, 0, 0] }];
  const diffStep = giDiffLightSnapshots(base, stepped);
  assert.equal(diffStep.hadStep, true, "discrete light toggle (> 25% power jump) must set hadStep = true");
});

test("Card F2/F3/F4: Local VSM demand 2x2 dynamic stride + 8-neighbor/cube-seam + cross-face re-select + terminator smooth horizon", () => {
  // F2 WGSL checks: dynamic 2x2 stride, full 8-neighbor loop (including 4 corners), mip+1 fallback, cube-face seam pre-marking.
  assert.match(VSM_LOCAL_DEMAND_WGSL, /let stride = select\(4u, 2u, use_half\);/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /for \(var py = lo_xy\.y; py <= hi_xy\.y; py\+\+\)/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /for \(var px = lo_xy\.x; px <= hi_xy\.x; px\+\+\)/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /let adj_offset = local_vsm_select_cube_face\(nudged\);/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /let next_mip = mip \+ 1u;/);

  // F3 & F4 WGSL checks: cross-face re-selection after bias, 1.25-texel min PCF floor, no backlit `ndl <= 0.005 -> return 1.0`.
  const samplingWgsl = vsmLocalSamplingWgsl(false);
  assert.match(samplingWgsl, /let biased_face_offset = local_vsm_select_cube_face\(biased_world - light_pos\);/);
  assert.match(samplingWgsl, /let min_pcss_texels = select\(1\.25, 0\.75, revert_f2\);/);
  assert.match(samplingWgsl, /ndl_g <= -max_back_tol/);
  assert.doesNotMatch(samplingWgsl, /if \(ndl <= 0\.005\)\s*\{\s*return 1\.0;/, "legacy backlit white-speckle return 1.0 must be removed");

  // F4 CPU exact mirror checks:
  // 1) Flat wall (N_g == N_s, dot = 1.0): zero terminator lift, zero backlit tolerance, exact 0 on back side.
  const flatFront = localVsmTerminatorTerms(0.5, 0.5, 1.0);
  assert.equal(flatFront.occluded, false);
  assert.equal(flatFront.horizonVis, 1.0);
  assert.equal(flatFront.termLiftScale, 0.0);
  const flatBack = localVsmTerminatorTerms(-0.01, -0.01, 1.0);
  assert.equal(flatBack.occluded, true);
  assert.equal(flatBack.horizonVis, 0.0);

  // 2) Low-poly curved sphere near terminator (N_s faces light ndl_s = 0.25, N_g slightly grazing ndl_g = 0.01, dot(N_g, N_s) = 0.94):
  //    smooth non-zero horizonVis and positive curvature chord lift -> eliminates polygonal shadow rings!
  const curvedTerm = localVsmTerminatorTerms(0.01, 0.25, 0.94);
  assert.equal(curvedTerm.occluded, false);
  assert.ok(curvedTerm.horizonVis > 0.5 && curvedTerm.horizonVis < 1.0, `smooth horizon rolloff: ${curvedTerm.horizonVis}`);
  assert.ok(curvedTerm.termLiftScale > 0.2, `curved chord lift active: ${curvedTerm.termLiftScale}`);

  // 3) Deep backlit side of low-poly sphere (ndl_g = -0.35, even if normal map tilts N_s forward): strictly occluded (0 white speckles!).
  const curvedBack = localVsmTerminatorTerms(-0.35, 0.12, 0.94);
  assert.equal(curvedBack.occluded, true);
  assert.equal(curvedBack.horizonVis, 0.0);
});

test("Card F5: Plane-2 local OBB/mip0 table layout and T0 analytic ray intersection on dynamic shutter and < 10 cm thin wall", () => {
  assert.equal(GI_WORLD_LOCAL_INST_HEADER_BASE, GI_WORLD_SDF_TABLE_SLOTS * 2);
  assert.equal(GI_WORLD_LOCAL_INST_DATA_BASE, GI_WORLD_LOCAL_INST_HEADER_BASE + 12);
  assert.equal(GI_WORLD_LOCAL_INST_WORDS, 32);
  assert.equal(GI_WORLD_LOCAL_INST_MAX, 128);
  assert.equal(
    GI_WORLD_FINE_TABLE_TOTAL_WORDS,
    GI_WORLD_LOCAL_INST_DATA_BASE + GI_WORLD_LOCAL_INST_MAX * GI_WORLD_LOCAL_INST_WORDS
  );

  // WGSL contract checks: unified single sdfBlob binding (keeps GiSurfaceCache <= 15 storage buffers),
  // local instance builder admits dynamic + < 10.5 cm thin static + global union AABB, trace integrates local OBB + mip0 brick trace.
  const composeWgsl = giWorldSdfComposeWgsl();
  assert.match(composeWgsl, /@binding\(2\) var<storage, read> gi_world_sdf_blob: array<u32>;/);
  const buildWgsl = giWorldSdfLocalInstancesWgsl();
  assert.match(buildWgsl, /fn gi_world_sdf_clear_local_instances/);
  assert.match(buildWgsl, /fn gi_world_sdf_build_local_instances/);
  assert.match(buildWgsl, /let isNearThin =/);
  assert.match(buildWgsl, /minAxis < 0\.095/);
  assert.match(GI_WORLD_TRACE_WGSL, /@group\(0\) @binding\(8\) var<storage, read> gi_world_sdf_blob: array<u32>;/);
  assert.match(GI_WORLD_TRACE_WGSL, /fn gi_world_trace_local_instances/);
  assert.equal(GI_WORLD_HIT_FLAGS.dynamic, 8);
  assert.equal(GI_WORLD_HIT_FLAGS.localThin, 16);

  // T0 analytic test 1: 4 cm thin vertical partition at x = 2.0 (minAxis = 0.04 m < 10 cm, invisible to 12.5 cm SDF voxels).
  const thinWall = {
    worldMin: [1.98, 0, -2],
    worldMax: [2.02, 3, 2],
    worldToObject: [1, 0, 0, -2.0, 0, 1, 0, -1.5, 0, 0, 1, 0],
    localMin: [-0.02, -1.5, -2.0],
    localMax: [0.02, 1.5, 2.0],
    minScale: 1.0,
    flags: GI_WORLD_HIT_FLAGS.localThin,
  };
  const hitThin = giWorldTraceLocalObbCpu([0, 1.5, 0], [1, 0, 0], 10, thinWall);
  assert.equal(hitThin.hit, true, "4 cm thin partition must be hit exactly");
  assert.ok(Math.abs(hitThin.t - 1.98) < 1e-3, `expected t = 1.98 m, got ${hitThin.t}`);
  assert.ok(hitThin.normal[0] < -0.99, `expected outward normal (-1,0,0), got ${hitThin.normal}`);

  // T0 analytic test 2: 45-degree rotated dynamic cobalt box at (0, 1, 3) with exact 0-frame transform.
  const c = Math.SQRT1_2;
  const s = Math.SQRT1_2;
  // R^T * (p - T), where T = (0, 1, 3) and R rotates +45 deg around Y.
  const tx = 0;
  const ty = 1;
  const tz = 3;
  // Row-major worldToObject = [c, 0, -s, -(c*tx - s*tz),  0, 1, 0, -ty,  s, 0, c, -(s*tx + c*tz)]
  // Wait: giWorldTraceLocalObbCpu uses col-based m[0,4,8]*p + m[3,7,11] (matching GeometryQueryInstance).
  const w2o = [
    c, 0, s, -(c * tx - s * tz),
    0, 1, 0, -ty,
    -s, 0, c, -(s * tx + c * tz),
  ];
  const rotBox = {
    worldMin: [-1, 0.5, 2],
    worldMax: [1, 1.5, 4],
    worldToObject: w2o,
    localMin: [-0.5, -0.5, -0.5],
    localMax: [0.5, 0.5, 0.5],
    minScale: 1.0,
    flags: GI_WORLD_HIT_FLAGS.dynamic,
  };
  const hitRot = giWorldTraceLocalObbCpu([0, 1, 0], [0, 0, 1], 10, rotBox);
  const expectedT = 3.0 - Math.SQRT1_2; // corner of rotated 1x1 box pointing toward -Z is at z = 3 - sqrt(2)/2
  assert.equal(hitRot.hit, true, "rotated dynamic box must be hit on frame 0");
  assert.ok(Math.abs(hitRot.t - expectedT) < 1e-3, `expected t = ${expectedT.toFixed(4)}, got ${hitRot.t.toFixed(4)}`);
});

test("Card F6: 3D point-to-plane bilateral upsample rejects dark-pillar vs bright-courtyard bleed while preserving grazing flat floors", () => {
  // Case 1: Foreground dark pillar (z = 5 m, N = (0,0,1)) vs parallel bright courtyard wall (z = 12 m, N = (0,0,1), nd = 1.0).
  // Legacy rel_z * 5.0 with nd > 0.95 blended bright courtyard onto the pillar edge; F6 must hard-reject (w === 0)!
  const pillarVsCourtyard = evaluateHalfGiPlaneBilateralWeight({
    viewDepth: 5.0,
    tapDepth: 12.0,
    dp: [0.005, 0.0, -7.0],
    geomNormal: [0, 0, 1],
    shadingNormal: [0, 0, 1],
    tapNormal: [0, 0, 1],
  });
  assert.equal(pillarVsCourtyard.accepted, false, "parallel background wall 7 m behind pillar must be hard-rejected");
  assert.equal(pillarVsCourtyard.weight, 0);

  // Case 2: Close silhouette step (pillar at 5.0 m, wall behind at 5.6 m — only 12% rel_z, legacy accepted it!).
  const closeStep = evaluateHalfGiPlaneBilateralWeight({
    viewDepth: 5.0,
    tapDepth: 5.6,
    dp: [0.004, 0.0, -0.6],
    geomNormal: [0, 0, 1],
    shadingNormal: [0, 0, 1],
    tapNormal: [0, 0, 1],
  });
  assert.equal(closeStep.accepted, false, "0.6 m plane jump (> planeHard = 0.225 m) must be hard-rejected");
  assert.equal(closeStep.weight, 0);

  // Case 3: Grazing flat floor at 82 deg (z = 4.0 m, tap z = 4.35 m -> 8.75% rel_z, but exact coplanar dPlane ~ 0.002 m!).
  const grazingFloor = evaluateHalfGiPlaneBilateralWeight({
    viewDepth: 4.0,
    tapDepth: 4.35,
    dp: [0.002, 0.002, -0.35],
    geomNormal: [0, 1, 0],
    shadingNormal: [0, 1, 0],
    tapNormal: [0, 1, 0],
  });
  assert.equal(grazingFloor.accepted, true, "coplanar grazing floor must stay accepted");
  assert.ok(grazingFloor.weight > 0.98, `coplanar grazing floor should keep smooth weight > 0.98, got ${grazingFloor.weight.toFixed(4)}`);

  // WGSL contract checks: closest foreground rep selection, 3D plane-distance rejection in both half-GI & reflections,
  // and unresolved fallback honoring NATIVE_GI_UNRESOLVED_SKY instead of 100% sky IBL flash.
  const profile = {
    physicalSun: true,
    sunShadows: true,
    localLights: true,
    localShadows: true,
    globalIllumination: true,
    reflections: "inline",
    ambientOcclusion: "ssao",
    clouds: false,
    bendSss: false,
    debugView: false,
    ambientFill: false,
    lightingTerms: false,
    hasCoat: true,
    hasTranslucency: false,
  };
  const halfGiWgsl = opaqueDeferredHalfResGiWgsl(profile);
  assert.match(halfGiWgsl, /plane_up_on && rz > rep_z \* 1\.04/, "half_gi must select closest foreground pixel on depth-discontinuity quads");

  const envGiWgsl = opaqueDeferredEnvGiWgsl(profile);
  assert.match(envGiWgsl, /if \(d_plane > plane_hard \|\| rel_z > 0\.30\)/, "4-tap upsample must hard-reject plane discontinuities");
  assert.match(envGiWgsl, /if \(s_d_plane > plane_hard \* 1\.5\)/, "6x6 LDS fallback must enforce 3D plane distance guard");
  assert.match(envGiWgsl, /select\(1\.0, gi_sky, gi_active && plane_up_on_p2\)/, "unresolved 1-px silhouette must honor NATIVE_GI_UNRESOLVED_SKY");
});

test("Card F5 frame-0 admission: stationary rigid body enters recentTransformMask on patch #1 and restores cleanly after TTL", () => {
  const clf = new GiDynamicClassifier();
  const s1 = clf.observe(10, {
    kind: "ok",
    fromRevision: 1,
    toRevision: 2,
    entries: [{
      revision: 2,
      physicalSlot: 19,
      kind: "transform",
      oldWorldAabb: [0, 0, 0, 1, 1, 1],
      newWorldAabb: [3, 0, 0, 4, 1, 1],
    }],
  });
  // Patch #1: immediately admitted to Plane-2 via recentTransformMask while preserving GI_DYNAMIC_PATCH_THRESHOLD=4 contract.
  assert.equal(clf.isDynamic(19), false);
  assert.equal(s1.dynamicCount, 0);
  assert.equal(clf.isRecentlyTransformed(19), true);
  assert.equal(s1.recentMaskDirty, true);
  assert.equal(s1.recentTransformCount, 1);

  // Stays in recentTransformMask for GI_RECENT_TRANSFORM_TTL_SERIALS - 1 silent serials.
  for (let serial = 11; serial < 10 + GI_RECENT_TRANSFORM_TTL_SERIALS; serial++) {
    const idle = clf.observe(serial, { kind: "ok", fromRevision: 2, toRevision: 2, entries: [] });
    assert.equal(clf.isRecentlyTransformed(19), true);
    assert.equal(idle.recentMaskDirty, false);
    assert.equal(idle.dirtyBoxes.length, 0);
  }

  // At TTL expiry: clears recentTransformMask and emits 1 restore box so static SDF bakes it back.
  const settled = clf.observe(10 + GI_RECENT_TRANSFORM_TTL_SERIALS, {
    kind: "ok",
    fromRevision: 2,
    toRevision: 2,
    entries: [],
  });
  assert.equal(clf.isRecentlyTransformed(19), false);
  assert.equal(settled.recentMaskDirty, true);
  assert.equal(settled.recentTransformCount, 0);
  assert.equal(settled.dirtyBoxes.length, 1);
  assert.ok(GI_DYNAMIC_PATCH_THRESHOLD === 4);
});
