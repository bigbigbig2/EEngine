import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  RESTIR_DI_MAX_SPATIAL_M,
  RESTIR_DI_MAX_TEMPORAL_M,
  RESTIR_DI_RESERVOIR_BYTES_PER_PIXEL,
  glossyGuardrailWeightCpu,
  grisPairwiseMisMergeCpu,
  packReservoir16BCpu,
  unpackReservoir16BCpu
} from "../../.test-dist/shaders/restir_di.js";
import {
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
  assert.match(modeA, /restir_ign_step_fast\(/);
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
});
