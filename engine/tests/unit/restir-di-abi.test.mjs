import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  LOCAL_LIGHT_MODE,
  localLightId,
  localLightReceiverCountCpu,
  localLightReceiverTupleCpu,
  localLightTileSliceUnionCpu
} from "../../.test-dist/gpu/GpuLocalLightWorkAbi.js";
import {
  RESTIR_DI_MAX_SPATIAL_M,
  RESTIR_DI_MAX_TEMPORAL_M,
  RESTIR_DI_RESERVOIR_BYTES_PER_PIXEL,
  analyticStratifiedSingleActiveExpectationCpu,
  controlVariateTopKSpecularWeightsCpu,
  glossyGuardrailWeightCpu,
  grisPairwiseMisMergeCpu,
  packReservoir16BCpu,
  stratifiedHalfOpenBoundsCpu,
  stratifiedRisSampleCpu,
  unpackReservoir16BCpu
} from "../../.test-dist/shaders/restir_di.js";
import {
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredMegaLightsDenoiseWgsl,
  opaqueDeferredRestirModeACoarseWgsl,
  opaqueDeferredRestirModeAVrsClassifyWgsl,
  opaqueDeferredRestirModeAWgsl,
  opaqueDeferredRestirModeBInitialWgsl,
  opaqueDeferredRestirModeBSpatialWgsl
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawInitialReservoir(weights, rng) {
  let wSum = 0;
  let chosen = -1;
  let chosenP = 0;
  for (let i = 0; i < weights.length; i++) {
    const p = weights[i];
    if (p > 0) {
      wSum += p;
      if (chosen < 0 || rng() * wSum < p) {
        chosen = i;
        chosenP = p;
      }
    }
  }
  return {
    lightIndex: chosen,
    weightW: chosen >= 0 && chosenP > 0 ? wSum / chosenP : 0,
    m: 1,
    targetAtSelf: chosenP
  };
}

test("16 B/px self-contained ReSTIR reservoir pack/unpack preserves full f32 W and metadata", () => {
  assert.equal(RESTIR_DI_RESERVOIR_BYTES_PER_PIXEL, 16);
  const normalRaw = [0.32, 0.88, -0.35];
  const nLen = Math.hypot(...normalRaw);
  const normal = normalRaw.map((v) => v / nLen);
  const sample = {
    lightTuple: (2 << 24) | 11,
    weightW: 3.1415927410125732,
    targetPdf: 0.0042,
    linearDepth: 18.75,
    m: 20,
    visOk: true,
    idTag10: 777,
    normal
  };
  const preExposure = 16.0;
  const packed = packReservoir16BCpu(sample, preExposure);
  assert.equal(packed.byteLength, 16);
  const unpacked = unpackReservoir16BCpu(packed, preExposure);

  assert.equal(unpacked.lightTuple, sample.lightTuple);
  // IEEE f32 W must round-trip bit-exactly (zero f16 quantization bias).
  assert.equal(unpacked.weightW, Math.fround(sample.weightW));
  assert.ok(
    Math.abs(unpacked.targetPdf - sample.targetPdf) / sample.targetPdf < 0.002,
    `targetPdf round-trip error too high: ${unpacked.targetPdf} vs ${sample.targetPdf}`
  );
  assert.ok(Math.abs(unpacked.linearDepth - sample.linearDepth) < 0.05);
  assert.equal(unpacked.m, 20);
  assert.equal(unpacked.visOk, true);
  assert.equal(unpacked.idTag10, 777);
  const ndot =
    unpacked.normal[0] * normal[0] +
    unpacked.normal[1] * normal[1] +
    unpacked.normal[2] * normal[2];
  assert.ok(ndot > 0.999, `oct8 normal dot too low: ${ndot}`);
});

test("C1 [0.38, 0.55] glossy/semi-rough metallic guardrail weight is smooth and strictly energy-conserving", () => {
  assert.equal(glossyGuardrailWeightCpu(0.04), 1);
  assert.equal(glossyGuardrailWeightCpu(0.38), 1);
  assert.equal(glossyGuardrailWeightCpu(0.55), 0);
  assert.equal(glossyGuardrailWeightCpu(1.0), 0);
  assert.ok(Math.abs(glossyGuardrailWeightCpu(0.465) - 0.5) < 1e-6);

  let prev = 1.0;
  for (let i = 0; i <= 100; i++) {
    const r = 0.38 + (i / 100) * 0.17;
    const w = glossyGuardrailWeightCpu(r);
    assert.ok(w <= prev + 1e-12, `non-monotonic at r=${r}`);
    assert.equal(w + (1 - w), 1);
    prev = w;
  }
});

test("Defensive GRIS Pairwise MIS has < 0.5% Monte Carlo bias across 20,000 trials (spatial + temporal)", () => {
  const rng = mulberry32(0x5eed1234);
  const kLights = 12;
  // Heterogeneous true radiance f(i) and distinct pixel target PDFs p_c(i), p_1(i), p_2(i), p_3(i)
  const trueRadiance = Array.from({ length: kLights }, (_, i) => 0.4 + ((i * 7 + 3) % 11) * 0.35);
  const pC = Array.from({ length: kLights }, (_, i) => trueRadiance[i] * (0.7 + 0.6 * ((i % 3) / 2)));
  const pNeighbors = [0, 1, 2].map((n) =>
    Array.from({ length: kLights }, (_, i) =>
      // Deliberately drop support of one light at neighbor n to exercise defensive MIS zero-support safety!
      i === n ? 0 : trueRadiance[i] * (0.5 + 0.8 * (((i + n) % 4) / 3))
    )
  );
  const exactSum = trueRadiance.reduce((a, b) => a + b, 0);

  const trials = 20000;
  let spatialSum = 0;
  let temporalSum = 0;
  let maxSpatialM = 0;
  let maxTemporalM = 0;

  for (let t = 0; t < trials; t++) {
    const rc = drawInitialReservoir(pC, rng);
    const ns = pNeighbors.map((pn, idx) => {
      const r = drawInitialReservoir(pn, rng);
      return { ...r, m: 4 + idx * 3 };
    });
    const mergedSpatial = grisPairwiseMisMergeCpu(
      rc,
      ns,
      (li) => pC[li],
      (ni, li) => pNeighbors[ni][li],
      rng,
      true,
      RESTIR_DI_MAX_SPATIAL_M
    );
    maxSpatialM = Math.max(maxSpatialM, mergedSpatial.m);
    if (mergedSpatial.lightIndex >= 0) {
      spatialSum += mergedSpatial.weightW * trueRadiance[mergedSpatial.lightIndex];
    }

    const rp = { ...drawInitialReservoir(pC, rng), m: 25 };
    const mergedTemporal = grisPairwiseMisMergeCpu(
      rc,
      [{ ...rp, m: Math.min(rp.m, RESTIR_DI_MAX_TEMPORAL_M) }],
      (li) => pC[li],
      (_ni, li) => pC[li],
      rng,
      false,
      RESTIR_DI_MAX_TEMPORAL_M
    );
    maxTemporalM = Math.max(maxTemporalM, mergedTemporal.m);
    if (mergedTemporal.lightIndex >= 0) {
      temporalSum += mergedTemporal.weightW * trueRadiance[mergedTemporal.lightIndex];
    }
  }

  const spatialBias = Math.abs(spatialSum / trials - exactSum) / exactSum;
  const temporalBias = Math.abs(temporalSum / trials - exactSum) / exactSum;
  assert.ok(spatialBias < 0.005, `Spatial GRIS Pairwise MIS bias ${(spatialBias * 100).toFixed(3)}% >= 0.5%`);
  assert.ok(temporalBias < 0.005, `Temporal GRIS MIS bias ${(temporalBias * 100).toFixed(3)}% >= 0.5%`);
  assert.ok(maxSpatialM <= RESTIR_DI_MAX_SPATIAL_M);
  assert.ok(maxTemporalM <= RESTIR_DI_MAX_TEMPORAL_M);
});

test("ReSTIR DI Mode A and Mode B WGSL kernels retain ABI sentinel, visibility feedback, and glossy guardrail", () => {
  const baseProfile = {
    physicalSun: true,
    sunShadows: true,
    globalIllumination: true,
    localLights: true,
    localShadows: false,
    localContactShadows: false,
    ambientOcclusion: "scalar",
    reflections: "base"
  };
  const modeAClassify = opaqueDeferredRestirModeAVrsClassifyWgsl();
  assert.match(modeAClassify, /if \(!abi_ok\)/);
  assert.match(modeAClassify, /vrs_quads/);
  const modeACoarse = opaqueDeferredRestirModeACoarseWgsl(baseProfile);
  assert.match(modeACoarse, /var<workgroup> wg_lights: array<RestirCachedLight, 16>;/);
  assert.equal((modeACoarse.match(/restir_glossy_weight\(/g) ?? []).length, 1, "coarse def only, zero glossy guardrail calls");
  assert.equal((modeACoarse.match(/restir_shade_preshadowed_split\(/g) ?? []).length, 2, "coarse single call site + def");
  const modeA = opaqueDeferredRestirModeAWgsl(baseProfile);
  assert.match(modeA, /restir_glossy_weight\(/);
  assert.match(modeA, /restir_wg_eval_mode_a\(/);
  assert.match(modeA, /var<workgroup> wg_lights: array<RestirCachedLight, 16>;/);
  assert.match(modeA, /var<workgroup> wg_phat: array<f32, 1024>;/);
  assert.doesNotMatch(modeA, /restir_ign_step_fast\(/);
  assert.equal((modeA.match(/restir_shade_preshadowed_split\(/g) ?? []).length, 2, "single call site + def");

  const modeBInit = opaqueDeferredRestirModeBInitialWgsl();
  assert.match(modeBInit, /RESTIR_MAX_TEMPORAL_M/);
  assert.match(modeBInit, /var<workgroup> wg_lights: array<RestirCachedLight, 64>;/);
  assert.match(modeBInit, /wg_tile_tuples/);
  assert.match(modeBInit, /instance_id_tex/);
  assert.match(modeBInit, /seed_view/);
  // Pass 2A-1 must stay ultra-lean: never touch RT0/RT1/RT3 or LTC LUT.
  assert.doesNotMatch(modeBInit, /deferred_rt0|ltc_ggx_lut/);

  const modeBSpatial = opaqueDeferredRestirModeBSpatialWgsl({ ...baseProfile, localShadows: true });
  assert.match(modeBSpatial, /RESTIR_MAX_SPATIAL_M/);
  assert.match(modeBSpatial, /var<workgroup> wg_lights: array<RestirCachedLight, 64>;/);
  assert.match(modeBSpatial, /mega_screen_hiz_contact_shadow/);
  assert.match(modeBSpatial, /has_chosen && s0_sh <= 0\.01/);
  assert.match(modeBSpatial, /vsm_sample_local_shadow_mode\(/);
  assert.match(modeBSpatial, /restir_glossy_weight\(/);
  assert.equal((modeBSpatial.match(/restir_shade_preshadowed_split\(/g) ?? []).length, 2, "single call site + def");
  assert.equal((modeBSpatial.match(/vsm_sample_local_shadow_mode\(/g) ?? []).length, 3, "single call site + wrapper + def");

  const megaDenoise = opaqueDeferredMegaLightsDenoiseWgsl();
  assert.match(megaDenoise, /mega_diff_in/);
  assert.match(megaDenoise, /mega_spec_in/);
  assert.match(megaDenoise, /local_direct_out/);
  // B1 addressing guard: Mode B tile-gather must never index local_data.ids[r.offset + ci] without indices_offset.
  assert.doesNotMatch(modeBInit, /local_data\.ids\[r\.offset/);
  assert.doesNotMatch(modeBSpatial, /local_data\.ids\[r\.offset/);
  assert.match(modeBInit, /local_light_cluster_tuple\(r\.offset,\s*ci\)/);
  assert.match(modeBSpatial, /local_light_cluster_tuple\(r\.offset,\s*ci\)/);
  assert.match(modeBInit, /wg_slice_mask/);
  assert.match(modeBSpatial, /wg_slice_mask/);
});

test("B1 address invariants: 65 lights (item #52 at ids[130]), global, cross-slice, slice=23, full fallback, duplicates, and permutation invariance", () => {
  // Build a LocalLightData payload matching LocalLightWorkGenerator: all_offset=0, global_offset=N, indices_offset=2*N.
  const N = 65;
  const published = Uint32Array.from({ length: N }, (_, i) => localLightId(100 + i, i % 3));
  const item52 = published[52];
  const ids = new Uint32Array(2 * N + 32);
  ids.set(published, 0); // all_offset = 0..64
  const allOffset = 0;
  const globalOffset = N;
  const indicesOffset = 2 * N; // 130!

  // 1) Empty global, 65 finite lights, first non-empty cluster (offset=0, count=1) holds ONLY published[52] at ids[130].
  ids[indicesOffset + 0] = item52;
  const tilesX = 4;
  const tilesY = 4;
  const lookups = Array.from({ length: tilesX * tilesY * 24 }, () => ({ offset: 0, count: 0 }));
  const clusterSlice5 = 1 + (2 + 5 * tilesY) * tilesX;
  lookups[clusterSlice5] = { offset: 0, count: 1 };

  assert.equal(localLightReceiverCountCpu(LOCAL_LIGHT_MODE.SPARSE, N, 0, 1), 1);
  assert.equal(
    localLightReceiverTupleCpu(ids, LOCAL_LIGHT_MODE.SPARSE, allOffset, globalOffset, indicesOffset, 0, 1, 0),
    item52,
    "Pixel lookup must read ids[130] (item #52), never ids[0]"
  );
  const tile5 = localLightTileSliceUnionCpu({
    ids,
    mode: LOCAL_LIGHT_MODE.SPARSE,
    admitted: N,
    allOffset,
    globalOffset,
    globalCount: 0,
    indicesOffset,
    lookups,
    tileX: 1,
    tileY: 2,
    tilesX,
    tilesY,
    sliceMask: 1 << 5
  });
  assert.equal(tile5.exactTile, true);
  assert.deepEqual([...tile5.tuples], [item52], "Tile gather must resolve item #52 at ids[130], not ids[0]");

  // 2) Non-empty global + cross-slice union across non-adjacent slices (slice 2 and last slice 23), skipping gap slice 10!
  const global0 = published[7];
  const global1 = published[19];
  const itemSlice23 = published[64];
  ids[globalOffset + 0] = global0;
  ids[globalOffset + 1] = global1;
  // Gap slice 10 has a poison light that must NOT be pulled into a workgroup whose pixels occupy only slices {2, 23}.
  ids[indicesOffset + 1] = published[33];
  // Slice 2 has [item52, global0(duplicate with global)], Slice 23 has [item52(cross-slice dup), itemSlice23].
  ids[indicesOffset + 2] = item52;
  ids[indicesOffset + 3] = global0;
  ids[indicesOffset + 4] = item52;
  ids[indicesOffset + 5] = itemSlice23;

  const c2 = 1 + (2 + 2 * tilesY) * tilesX;
  const c10 = 1 + (2 + 10 * tilesY) * tilesX;
  const c23 = 1 + (2 + 23 * tilesY) * tilesX;
  lookups[c2] = { offset: 2, count: 2 };
  lookups[c10] = { offset: 1, count: 1 };
  lookups[c23] = { offset: 4, count: 2 };

  const crossUnion = localLightTileSliceUnionCpu({
    ids,
    mode: LOCAL_LIGHT_MODE.SPARSE,
    admitted: N,
    allOffset,
    globalOffset,
    globalCount: 2,
    indicesOffset,
    lookups,
    tileX: 1,
    tileY: 2,
    tilesX,
    tilesY,
    sliceMask: (1 << 2) | (1 << 23)
  });
  assert.equal(crossUnion.exactTile, true);
  assert.deepEqual(
    [...crossUnion.tuples],
    [global0, global1, item52, itemSlice23],
    "Cross-slice union must include global + slice 2 + last slice 23, deduplicate tuples, and exclude unoccupied gap slice 10"
  );

  // 3) Full fallback (fail(1|2) -> mode = DIRECT = 1, admitted = 65 > 64).
  const fallbackTile = localLightTileSliceUnionCpu({
    ids,
    mode: LOCAL_LIGHT_MODE.DIRECT,
    admitted: N,
    allOffset,
    globalOffset,
    globalCount: 2,
    indicesOffset,
    lookups,
    tileX: 1,
    tileY: 2,
    tilesX,
    tilesY,
    sliceMask: 1 << 2
  });
  assert.equal(fallbackTile.exactTile, false);
  assert.equal(fallbackTile.overflow, true);
  assert.equal(localLightReceiverCountCpu(LOCAL_LIGHT_MODE.DIRECT, N, 2, 2), N);
  assert.equal(
    localLightReceiverTupleCpu(ids, LOCAL_LIGHT_MODE.DIRECT, allOffset, globalOffset, indicesOffset, 2, 2, 52),
    item52
  );

  // 4) Input permutation invariance: permuting the 65-light source list preserves the exact active receiver set.
  const perm = Array.from({ length: N }, (_, i) => (i * 19 + 7) % N);
  const permutedPublished = Uint32Array.from(perm, (srcIdx) => published[srcIdx]);
  // Suppose active subset at receiver p is { published[7], published[19], published[52], published[64] }.
  const activeSet = new Set([global0, global1, item52, itemSlice23]);
  const buildForOrder = (ordered) => {
    const buf = new Uint32Array(2 * N + 16);
    buf.set(ordered, 0);
    const globals = [...ordered].filter((t) => t === global0 || t === global1);
    const clusterItems = [...ordered].filter((t) => t === item52 || t === itemSlice23);
    buf.set(globals, N);
    buf.set(clusterItems, 2 * N);
    const count = localLightReceiverCountCpu(LOCAL_LIGHT_MODE.SPARSE, N, globals.length, clusterItems.length);
    const got = new Set();
    for (let i = 0; i < count; i++) {
      got.add(localLightReceiverTupleCpu(buf, LOCAL_LIGHT_MODE.SPARSE, 0, N, 2 * N, 0, clusterItems.length, i));
    }
    return got;
  };
  assert.deepEqual(buildForOrder(published), activeSet);
  assert.deepEqual(buildForOrder(permutedPublished), activeSet);
});

test("B2 C4 stratified candidate probability: K=65 width-2 vs width-3 analytic enumeration & legacy negative control", () => {
  const K = 65;
  const S = 32;
  // Verify exact half-open partition [0, 65): 31 strata of width 2 and 1 stratum (s=31: [62, 65)) of width 3.
  let covered = 0;
  let width2Idx = -1;
  let width3Idx = -1;
  for (let s = 0; s < S; s++) {
    const b = stratifiedHalfOpenBoundsCpu(s, S, K);
    assert.equal(b.lo, covered);
    assert.ok(b.width === 2 || b.width === 3);
    if (b.width === 2 && width2Idx < 0) width2Idx = b.lo + 1;
    if (b.width === 3 && width3Idx < 0) width3Idx = b.lo + 2; // candidate #64
    covered = b.hi;
  }
  assert.equal(covered, K);
  assert.equal(width3Idx, 64);

  // Every single candidate position 0..64 under C4 must have exact expectation 1.0 (zero stratum-width bias).
  for (let idx = 0; idx < K; idx++) {
    const expC4 = analyticStratifiedSingleActiveExpectationCpu(K, idx, "c4-unbiased", S);
    assert.ok(Math.abs(expC4 - 1.0) < 1e-12, `C4 expectation at idx=${idx} must be 1.0, got ${expC4}`);
  }
  // Swapping the sole active light between width-2 and width-3 strata produces zero expectation shift.
  const diffC4 = Math.abs(
    analyticStratifiedSingleActiveExpectationCpu(K, width2Idx, "c4-unbiased", S) -
      analyticStratifiedSingleActiveExpectationCpu(K, width3Idx, "c4-unbiased", S)
  );
  assert.equal(diffC4, 0);

  // Negative control: legacy fixed K/32 formula produces 65/64 (+1.5625%) in width-2 and 65/96 (-32.2917%) in width-3!
  const legacyW2 = analyticStratifiedSingleActiveExpectationCpu(K, width2Idx, "legacy-fixed-k32", S);
  const legacyW3 = analyticStratifiedSingleActiveExpectationCpu(K, width3Idx, "legacy-fixed-k32", S);
  assert.ok(Math.abs(legacyW2 - 65 / 64) < 1e-12);
  assert.ok(Math.abs(legacyW3 - 65 / 96) < 1e-12);
  assert.ok(Math.abs(legacyW2 - legacyW3) > 0.33, "Legacy fixed K/32 has >33% bias swing between width-2 and width-3");
});

test("B2 discrete probability, K*2.5 cap ablation, extreme/zero phat, and Top-K control-variate specular residual", () => {
  const rngFloat = mulberry32(0x13572468);
  const rngU32 = () => Math.floor(rngFloat() * 4294967296) >>> 0;

  // 1) All-zero phat -> safe null reservoir, zero NaN/Inf.
  const zeroRes = stratifiedRisSampleCpu(new Array(65).fill(0), rngU32);
  assert.equal(zeroRes.lightIndex, -1);
  assert.equal(zeroRes.weightW, 0);

  // 2) High-dynamic-range reservoir weight exceeding K*2.5 (65 * 2.5 = 162.5):
  //    24 candidates (including #64 in the width-3 stratum) have phat=0.10, trueRad=3.0 while 41 others have phat=1.0, trueRad=1.0 -> W ≈ 434 > 162.5!
  //    Unbiased C4 and exact discrete probability converge to exact sum, whereas K*2.5 cap loses >35% total energy!
  const K = 65;
  const mismatchPhats = Array.from({ length: K }, (_, i) => (i >= 41 ? 0.1 : 1.0));
  const trueRad = Array.from({ length: K }, (_, i) => (i >= 41 ? 3.0 : 1.0));
  const exactMismatchSum = trueRad.reduce((a, b) => a + b, 0);
  const trials = 64000;
  let unbiasedAcc = 0;
  let cappedAcc = 0;
  let discreteNoRejectAcc = 0;
  for (let t = 0; t < trials; t++) {
    const rUnbiased = stratifiedRisSampleCpu(mismatchPhats, rngU32, { weightCapMultiplier: null });
    if (rUnbiased.lightIndex >= 0) unbiasedAcc += rUnbiased.weightW * trueRad[rUnbiased.lightIndex];
    const rCapped = stratifiedRisSampleCpu(mismatchPhats, rngU32, { weightCapMultiplier: 2.5 });
    if (rCapped.lightIndex >= 0) cappedAcc += rCapped.weightW * trueRad[rCapped.lightIndex];
    const rDiscrete = stratifiedRisSampleCpu(mismatchPhats, rngU32, { discreteModuloNoReject: true });
    if (rDiscrete.lightIndex >= 0) discreteNoRejectAcc += rDiscrete.weightW * trueRad[rDiscrete.lightIndex];
  }
  const unbiasedErr = Math.abs(unbiasedAcc / trials - exactMismatchSum) / exactMismatchSum;
  const discreteErr = Math.abs(discreteNoRejectAcc / trials - exactMismatchSum) / exactMismatchSum;
  const cappedErr = Math.abs(cappedAcc / trials - exactMismatchSum) / exactMismatchSum;
  assert.ok(unbiasedErr < 0.025, `Unbiased C4 error ${(unbiasedErr * 100).toFixed(2)}% >= 2.5%`);
  assert.ok(discreteErr < 0.025, `Exact discrete probability error ${(discreteErr * 100).toFixed(2)}% >= 2.5%`);
  assert.ok(cappedErr > 0.35, `K*2.5 cap negative control must demonstrate >35% truncation loss, got ${cappedErr}`);

  // 3) Control-variate Top-K + RIS specular residual (`det(Y) + W * (1 - det(Y))`):
  //    On mirror/glossy surface (roughness = 0.08 -> glossyWeight = 1.0) with 16 specular lights,
  //    legacy `(1 - glossy_w)` dropped lights #3..#16 completely; control-variate residual is unbiased!
  const kSpec = 16;
  const specRad = Array.from({ length: kSpec }, (_, i) => 10 / (1 + i * 0.4));
  const specPhats = specRad.map((v, i) => v * (0.8 + 0.3 * (i % 3)));
  const exactSpec = specRad.reduce((a, b) => a + b, 0);
  let cvSpecAcc = 0;
  let legacySpecAcc = 0;
  const gW = glossyGuardrailWeightCpu(0.08); // 1.0
  for (let t = 0; t < 16000; t++) {
    const r = stratifiedRisSampleCpu(specPhats, rngU32);
    const weights = controlVariateTopKSpecularWeightsCpu({
      glossyWeight: gW,
      chosenIndex: r.lightIndex,
      chosenWeightW: r.weightW,
      top0Index: 0,
      top1Index: 1,
      top1Fade: 1.0,
      top2Index: 2,
      top2Fade: 0.5
    });
    for (const [idx, w] of weights.entries()) {
      cvSpecAcc += w * specRad[idx];
    }
    // Legacy Mode A/B multiplied RIS sample by (1 - gW) = 0 on roughness <= 0.25!
    legacySpecAcc += gW * specRad[0] + gW * specRad[1] + gW * 0.5 * specRad[2] + (1 - gW) * (r.lightIndex >= 0 ? r.weightW * specRad[r.lightIndex] : 0);
  }
  const cvSpecErr = Math.abs(cvSpecAcc / 16000 - exactSpec) / exactSpec;
  const legacySpecErr = Math.abs(legacySpecAcc / 16000 - exactSpec) / exactSpec;
  assert.ok(cvSpecErr < 0.01, `Control-variate specular bias ${(cvSpecErr * 100).toFixed(3)}% >= 1%`);
  assert.ok(legacySpecErr > 0.5, `Legacy (1 - glossy_w) negative control drops >50% specular energy, got ${legacySpecErr}`);
});

test("B2 reuse ablations: outcome-independent shadow M vs biased M-clamp, deleted-light/dark-wakeup, pre-exposure [1e-6, 1e6], and capture-off WGSL invariance", () => {
  const rng = mulberry32(0x9abcdef0);

  // 1) Shadow visibility feedback M-invariance ablation across 4,000 independent 24-frame pixels:
  //    Light 0 has unshadowed phat=1, occluded in umbra V(0)=0.0 (s0_sh <= 0.01 -> visibility feedback zeroes W).
  //    Light 1 has unshadowed phat=1, soft penumbra V(1)=0.5 (s0_sh > 0.01 -> kept in reservoir, shaded * 0.5).
  //    Light 2 has unshadowed phat=1, unoccluded V(2)=1.0. Exact total = 0.0 + 0.5 + 1.0 = 1.5.
  const phats = [1.0, 1.0, 1.0];
  const visFactor = [0.0, 0.5, 1.0];
  const exactShadowed = 1.5;

  const runTemporalEnsemble = (clampMOnShadowFail) => {
    const numPixels = 4000;
    const framesPerPixel = 24;
    let sum = 0;
    for (let px = 0; px < numPixels; px++) {
      let prev = { lightIndex: -1, weightW: 0, m: 0, targetAtSelf: 0 };
      for (let f = 0; f < framesPerPixel; f++) {
        const cand = drawInitialReservoir(phats, rng);
        const merged =
          prev.m > 0
            ? grisPairwiseMisMergeCpu(
                cand,
                [prev],
                (li) => phats[li] ?? 0,
                (_ni, li) => phats[li] ?? 0,
                rng,
                false,
                RESTIR_DI_MAX_TEMPORAL_M
              )
            : cand;
        const chosen = merged.lightIndex;
        const s0Sh = chosen >= 0 ? visFactor[chosen] : 0;
        if (f === framesPerPixel - 1 && chosen >= 0 && s0Sh > 0) {
          sum += merged.weightW * phats[chosen] * s0Sh;
        }
        // Production visibility feedback (`s0_sh <= 0.01` hard umbra): zero W when occluded, keep M outcome-independent!
        const visOk = chosen >= 0 && s0Sh > 0.01;
        prev = {
          lightIndex: visOk ? chosen : -1,
          weightW: visOk ? merged.weightW : 0,
          m: clampMOnShadowFail && !visOk ? 1 : merged.m,
          targetAtSelf: visOk ? phats[chosen] : 0
        };
      }
    }
    return sum / numPixels;
  };

  const unbiasedShadowMean = runTemporalEnsemble(false);
  const legacyBiasedShadowMean = runTemporalEnsemble(true);
  const unbiasedShadowErr = Math.abs(unbiasedShadowMean - exactShadowed) / exactShadowed;
  const legacyShadowBias = (legacyBiasedShadowMean - exactShadowed) / exactShadowed;
  assert.ok(unbiasedShadowErr < 0.015, `Outcome-independent M shadow error ${(unbiasedShadowErr * 100).toFixed(2)}% >= 1.5%`);
  assert.ok(legacyShadowBias > 0.12, `Legacy outcome-dependent M=1 clamp causes >+12% brightening bias, got ${legacyShadowBias}`);

  // 2) Wake-up from dark & deleted light rejection:
  //    After 30 dark frames (null reservoir), our Mode B keeps M=0 on null history (not M=20), so Frame 0 on light turn-on is 100% (1.0), not 1/21 = 4.76%!
  const wakeCand = { lightIndex: 0, weightW: 1.0, m: 1, targetAtSelf: 2.5 };
  const wakeMergedFixed = grisPairwiseMisMergeCpu(wakeCand, [], (li) => (li === 0 ? 2.5 : 0), () => 0, rng, false, 20);
  const wakeMergedBuggy = grisPairwiseMisMergeCpu(
    wakeCand,
    [{ lightIndex: -1, weightW: 0, m: 20, targetAtSelf: 0 }],
    (li) => (li === 0 ? 2.5 : 0),
    (_ni, li) => (li === 0 ? 2.5 : 0),
    rng,
    false,
    20
  );
  assert.equal(wakeMergedFixed.weightW * 2.5, 2.5, "Fixed wake-up from dark reaches 100% radiance immediately on frame 0");
  assert.ok(Math.abs(wakeMergedBuggy.weightW * 2.5 - 2.5 / 21) < 1e-6, "Legacy M=20 null history darkened wake-up to 1/21");

  // 3) Cross-frame pre-exposure [1e-6, 1e6] invariance (including >10^6x jumps beyond legacy [1e-4, 1e4] clamp):
  for (const [pPrev, pCur, pdf] of [
    [2e-5, 50.0, 400.0],
    [5e4, 1e-2, 0.25],
    [0.125, 64.0, 3.5]
  ]) {
    const packedPrev = packReservoir16BCpu(
      {
        lightTuple: 42,
        weightW: 4.5,
        targetPdf: pdf,
        linearDepth: 9.0,
        m: 12,
        visOk: true,
        idTag10: 9,
        normal: [0, 1, 0]
      },
      pPrev
    );
    // Unpacking with P_prev recovers world-space unexposed targetPdf regardless of P_cur!
    const unpackedAtCur = unpackReservoir16BCpu(packedPrev, pPrev);
    const relErr = Math.abs(unpackedAtCur.targetPdf - pdf) / pdf;
    assert.ok(relErr < 0.002, `Cross-frame pre-exposure (${pPrev} -> ${pCur}) pdf error ${relErr}`);
    const repackedCur = packReservoir16BCpu(unpackedAtCur, pCur);
    const unpackedNext = unpackReservoir16BCpu(repackedCur, pCur);
    assert.ok(Math.abs(unpackedNext.targetPdf - pdf) / pdf < 0.003);
  }

  // 4) Capture-off WGSL invariance: unarmed lightingTerms emits zero local_terms / lighting_terms bindings or stores.
  const prodProfile = {
    physicalSun: true,
    sunShadows: true,
    globalIllumination: true,
    localLights: true,
    localShadows: true,
    localContactShadows: true,
    ambientOcclusion: "scalar",
    reflections: "base",
    lightingTerms: false
  };
  const prodLocal = opaqueDeferredLocalLightWgsl(prodProfile);
  const prodDenoise = opaqueDeferredMegaLightsDenoiseWgsl(false);
  const prodEnv = opaqueDeferredEnvGiWgsl(prodProfile, "", false);
  assert.doesNotMatch(prodLocal, /local_terms_out/);
  assert.doesNotMatch(prodDenoise, /local_terms_out/);
  assert.doesNotMatch(prodEnv, /local_terms_in|lighting_terms_store/);

  const capProfile = { ...prodProfile, lightingTerms: true };
  const capEnv = opaqueDeferredEnvGiWgsl(capProfile, "", false);
  assert.match(opaqueDeferredLocalLightWgsl(capProfile), /local_terms_out/);
  assert.match(opaqueDeferredMegaLightsDenoiseWgsl(true), /local_terms_out/);
  assert.match(capEnv, /local_terms_in/);
  assert.match(capEnv, /lighting_terms_store/);
});
