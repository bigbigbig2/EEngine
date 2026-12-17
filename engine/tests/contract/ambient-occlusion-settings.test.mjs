import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS as defaults,
  resolveAmbientOcclusionSettings as resolve,
  ambientOcclusionContentKey as key,
  AO_PROFILES
} from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";
import { mergeRendererConfig, validateRendererConfig } from "../../.test-dist/render/RendererConfig.js";
import {
  INLINE_VBAO_HALF_UNIFORM_BYTES,
  packVbaoHalfUniforms,
  vbaoNoiseIndex
} from "../../.test-dist/shaders/ao/inline_vbao.js";

globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256
};
const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");

test("AO defaults, immutable snapshots and atomic pre-initialization edits", () => {
  assert.deepEqual(defaults, {
    enabled: true,
    radiusMeters: 1,
    metersPerWorldUnit: 1,
    strength: 1,
    finalValuePower: 2.2,
    mode: "fast"
  });
  const renderer = new Renderer({ ambientOcclusion: { mode: "performance" } });
  renderer.setAmbientOcclusionSettings({ strength: 0.5 });
  const snapshot = renderer.ambientOcclusionSettings;
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(snapshot.mode, "performance");
  const ultra = resolve(defaults, { mode: "reference" });
  assert.equal(ultra.mode, "reference");
  assert.notEqual(key(ultra), key(defaults));
  renderer.setAmbientOcclusionSettings({ strength: 0.5 });
  assert.equal(renderer.ambientOcclusionSettings, snapshot);
  for (const invalid of [
    { enabled: 1 },
    { radiusMeters: 0 },
    { radiusMeters: Infinity },
    { metersPerWorldUnit: -1 },
    { radiusMeters: 1e-300 },
    { radiusMeters: 1e-40 },
    { radiusMeters: 3e38 },
    { strength: NaN },
    { strength: 1.01 },
    { finalValuePower: 0.49 },
    { finalValuePower: 5.1 },
    { radiusMultiplier: 0.29 },
    { radiusMultiplier: 3.01 },
    { falloffRange: 0 },
    { falloffRange: 1.01 },
    { falloffRange: 1e-40 },
    { sampleDistributionPower: 0.99 },
    { sampleDistributionPower: 3.01 },
    { thinOccluderCompensation: -0.01 },
    { thinOccluderCompensation: 0.71 },
    { depthMipSamplingOffset: 1.99 },
    { depthMipSamplingOffset: 6.01 },
    { radiusMultiplier: NaN },
    { falloffRange: Infinity },
    { sampleDistributionPower: undefined },
    { thinOccluderCompensation: NaN },
    { depthMipSamplingOffset: Infinity },
    { quality: "low" },
    { denoisePasses: 4 },
    { denoisePasses: 0.5 },
    { typo: true },
    { radiusMeters: undefined }
  ]) {
    assert.throws(() => renderer.setAmbientOcclusionSettings({ strength: 0.7, ...invalid }), RangeError);
    assert.equal(renderer.ambientOcclusionSettings, snapshot, JSON.stringify(invalid));
  }
  assert.equal(Object.hasOwn(renderer, "xe_gtao_enabled"), false);
  assert.equal(renderer._defaultViewState, undefined, "editing desired AO settings must not allocate view history before initialization");
  assert.equal(renderer.viewStates.size, 0);
});


test("AO physical content identity ignores inactive edits and equivalent unit conversions", () => {
  assert.equal(key(resolve(defaults, { radiusMeters: 10, metersPerWorldUnit: 10 })), key(defaults));
  assert.notEqual(key(resolve(defaults, { strength: 0.5 })), key(defaults));
  assert.notEqual(key(resolve(defaults, { finalValuePower: 1 })), key(defaults));
  assert.equal(key(resolve(defaults, { enabled: false, mode: "performance" })), null);
  assert.equal(key(resolve(defaults, { strength: 0, mode: "reference" })), null);
  const config = mergeRendererConfig(
    { ambientOcclusion: { strength: 0.4, mode: "performance" } },
    { ambientOcclusion: { radiusMeters: 2 } }
  );
  validateRendererConfig(config);
  assert.deepEqual(config.ambientOcclusion, { strength: 0.4, mode: "performance", radiusMeters: 2 });
  assert.throws(() => validateRendererConfig({ ambientOcclusion: { strength: -1 } }), RangeError);
});

test("32-bit VBAO modes differentiate slices/steps/radiusScale and pack 144-byte half-res uniforms", () => {
  const perf = AO_PROFILES.performance;
  const fast = AO_PROFILES.fast;
  const dir = AO_PROFILES.directional;
  const ref = AO_PROFILES.reference;
  assert.equal(perf.slices, 2);
  assert.equal(perf.steps, 3);
  assert.equal(fast.slices, 2);
  assert.equal(fast.steps, 4);
  assert.equal(dir.slices, 3);
  assert.equal(dir.steps, 4);
  assert.equal(ref.slices, 4);
  assert.equal(ref.steps, 5);
  assert.ok(perf.radiusScale < fast.radiusScale && fast.radiusScale < ref.radiusScale);
  assert.equal(vbaoNoiseIndex(5, true, "fast"), 5);
  assert.equal(vbaoNoiseIndex(5, false, "fast"), 0);

  const projection = new Float32Array(16);
  projection[0] = 1.5;
  projection[5] = 2;
  projection[14] = 0.1;
  const base = new Uint32Array(
    packVbaoHalfUniforms(
      { width: 193, height: 129, projection, radiusMeters: 1, metersPerWorldUnit: 1, strength: 1, finalValuePower: 2.2, noiseIndex: 3, giActive: false, mode: "fast" },
      97,
      65,
      193,
      129
    )
  );
  const refPacked = new Uint32Array(
    packVbaoHalfUniforms(
      { width: 193, height: 129, projection, radiusMeters: 1, metersPerWorldUnit: 1, strength: 0.375, finalValuePower: 2.2, noiseIndex: 3, giActive: false, mode: "reference" },
      97,
      65,
      193,
      129
    )
  );
  assert.equal(INLINE_VBAO_HALF_UNIFORM_BYTES, 144);
  assert.equal(base.byteLength, 144);
  assert.equal(base[32], 2);
  assert.equal(base[33], 4);
  assert.equal(refPacked[32], 4);
  assert.equal(refPacked[33], 5);
  assert.ok(Math.abs(new Float32Array(refPacked.buffer)[24] - 0.375) < 1e-6);
});
