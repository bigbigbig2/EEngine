import { VSM_PARAMETERS_WORD, VSM_CONTROL_WORD, VSM_IDENTITY_BYTE_OFFSET, VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_PROJECTION_CONSTANT_BYTES, VSM_SELECTOR_WORD, VSM_PCSS_PROJECTION_WORD } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import test from "node:test";
import assert from "node:assert/strict";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings } from "../../.test-dist/render/vsm/VsmSettings.js";
import { buildVsmDirectionalFrameConstants } from "../../.test-dist/render/vsm/VsmProjection.js";
import { packVsmSamplingConstants } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { VsmGeneration } from "../../.test-dist/render/vsm/VsmGeneration.js";
import { packVsmTemporalControl } from "../../.test-dist/gpu/GpuVsmFilterAbi.js";

const resources = {
  profile: "vsm-directional-high",
  namespace: 19,
  capabilities: {
    clipLevels: 10,
    virtualPagesPerAxis: 64,
    pageSize: 64,
    border: 4,
    atlasPagesPerAxis: 56,
    atlasDimension: 4096,
  },
};
function frame(settings = VSM_DEFAULT_SETTINGS) {
  return buildVsmDirectionalFrameConstants([0, 1, 0], [0, 0, 0], 256, resources, 7, 43, settings);
}
function packed(settings, profile = resources) {
  return packVsmSamplingConstants({
    width: 16,
    height: 16,
    frame: frame(settings),
    resources: profile,
    generation: 7,
    filterNoiseWordOffset: 2048,
    filterPhase: 63,
  });
}

test("default stable-pcf has 9-tap Castano kernel, a bounded level transition and merged angular depth bias", () => {
  const bytes = packed(VSM_DEFAULT_SETTINGS);
  const floats = new Float32Array(bytes),
    words = new Uint32Array(bytes);
  assert.deepEqual(Array.from(floats.subarray(VSM_PARAMETERS_WORD, VSM_PARAMETERS_WORD + 4)), [1, 1, Math.fround(0.16), 1]);
  assert.equal(words[VSM_CONTROL_WORD + 2], 1);
  assert.equal(words[VSM_CONTROL_WORD + 3], 64);
  assert.deepEqual(Array.from(words.subarray(VSM_IDENTITY_BYTE_OFFSET / 4, VSM_IDENTITY_BYTE_OFFSET / 4 + 4)), [43, 19, 0, 2048]);
  assert.equal(bytes.byteLength, VSM_PROJECTION_CONSTANT_BYTES);
  assert.equal(frame().clipOriginExtent[0][2], 4);
});

test("distance profile is camera-centered and preserves effective finest texel", () => {
  const value = frame();
  assert.deepEqual(value.clipOriginExtent[0], [-2, -2, 4, 1/1024]);
  assert.equal(value.clipOriginExtent[1][3], 32/16384);
  assert.ok(value.clipOriginExtent.at(-1)[2] >= 32*32);
  assert.deepEqual(Array.from(new Float32Array(packed(VSM_DEFAULT_SETTINGS)).subarray(VSM_SELECTOR_WORD,VSM_SELECTOR_WORD+4)),[0,0,0,1]);
});

test("PCSS reference projection is explicit and independent of cache depth and clip extent scale", () => {
  const initial = new Float32Array(packed(VSM_DEFAULT_SETTINGS));
  const resized = new Float32Array(packed(resolveVsmSettings(VSM_DEFAULT_SETTINGS, { clipExtentScale: 2 })));
  assert.deepEqual(Array.from(initial.slice(VSM_PCSS_PROJECTION_WORD, VSM_PCSS_PROJECTION_WORD + 4)),
    [256, Math.fround(0.512), 512, 1]);
  assert.deepEqual(Array.from(initial.slice(VSM_PCSS_PROJECTION_WORD, VSM_PCSS_PROJECTION_WORD + 4)),
    Array.from(resized.slice(VSM_PCSS_PROJECTION_WORD, VSM_PCSS_PROJECTION_WORD + 4)));
});

test("all kernels retain projection/depth identity and disk offsets stay within rasterized gutter", () => {
  for (const [filterMode, code] of [
    ["point", 0],
    ["stable-pcf", 1],
    ["soft-pcss", 2],
  ]) {
    const settings = resolveVsmSettings(VSM_DEFAULT_SETTINGS, {
      angularBiasTexels: 0.75,
      depthBiasTexels: 4,
      lightSize: 2,
      filterMode,
      debugView: "page-state",
    });
    const bytes = packed(settings);
    assert.deepEqual(Array.from(new Float32Array(bytes).subarray(VSM_PARAMETERS_WORD, VSM_PARAMETERS_WORD + 4)), [0.75, 4, Math.fround(0.16), 2]);
    assert.equal(new Uint32Array(bytes)[VSM_CONTROL_WORD + 2], code);
    assert.deepEqual(Array.from(new Uint32Array(bytes).subarray(VSM_IDENTITY_BYTE_OFFSET / 4, VSM_IDENTITY_BYTE_OFFSET / 4 + 4)), [43, 19, 3, 2048]);
    assert.deepEqual(Array.from(new Float32Array(bytes).subarray(VSM_DEPTH_RANGE_BYTE_OFFSET / 4, VSM_DEPTH_RANGE_BYTE_OFFSET / 4 + 4)), [0, 0, 0, 0]);
  }
  for (const radius of [0, 0.75, 1.5, 3])
    for (let angle = 0; angle < 360; angle++)
      for (const uv of [0, 1 - 1e-7]) {
        const texel = Math.floor(uv * 64 + Math.cos((angle * Math.PI) / 180) * radius + 0.5);
        assert.ok(texel >= -4 && texel < 68);
      }
});

test("stable-pcf and soft-pcss operate without requiring an external noise publication", () => {
  const bytes = packVsmSamplingConstants({
    resources,
    frame: frame(),
    width: 16,
    height: 16,
    generation: 7,
  });
  assert.equal(new Uint32Array(bytes)[VSM_CONTROL_WORD + 2], 1);
  assert.equal(new Uint32Array(bytes)[VSM_IDENTITY_BYTE_OFFSET / 4 + 3], 0);
});

test("temporal phase zero stays temporal and wraps independently of generation and publication identity", () => {
  for (const phase of [0, 1, 63, 64, 127, 128]) {
    for (const temporal of [false, true]) {
      const data = packVsmSamplingConstants({
        resources, frame: frame(), width: 16, height: 16,
        generation: 7, filterPhase: phase, temporal,
      });
      const words = new Uint32Array(data);
      assert.equal(words[VSM_CONTROL_WORD + 3], temporal ? 1 + phase % 64 : 0);
      assert.equal(words[VSM_CONTROL_WORD + 1], 7);
      assert.deepEqual(Array.from(words.subarray(VSM_IDENTITY_BYTE_OFFSET / 4, VSM_IDENTITY_BYTE_OFFSET / 4 + 2)), [43, 19]);
    }
  }
  const data = packVsmSamplingConstants({ resources, frame: frame(), width: 16, height: 16, generation: 7, filterPhase: 0 });
  assert.equal(new Uint32Array(data)[VSM_CONTROL_WORD + 3], 1);
  for (const phase of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => packVsmTemporalControl(phase, true), RangeError);
  }
});

test("coverage changes rebuild transactionally while sampling changes do not redraw depth", () => {
  const owner = new VsmGeneration();
  const input = {
    deviceEpoch: 1,
    scene: {},
    sceneRevision: 1,
    casterRevision: 0,
    sourceRevision: 0,
    sunDirection: [0, 1, 0],
    cameraCut: false,
    width: 16,
    height: 16,
    clipOriginExtent: frame().clipOriginExtent,
  };
  const initial = owner.prepare(input);
  owner.commit(initial);
  const filtered = frame(
    resolveVsmSettings(VSM_DEFAULT_SETTINGS, { depthBiasTexels: 8, debugView: "visibility" }),
  );
  const sampling = owner.prepare({ ...input, clipOriginExtent: filtered.clipOriginExtent });
  assert.equal(sampling.fullInvalidate, false);
  assert.equal(sampling.rebuildDepth, false);
  owner.commit(sampling);
  const enlarged = frame(resolveVsmSettings(VSM_DEFAULT_SETTINGS, { clipExtentScale: 2 }));
  assert.equal(enlarged.clipOriginExtent[0][2], 8);
  const changed = owner.prepare({ ...input, clipOriginExtent: enlarged.clipOriginExtent });
  assert.equal(changed.fullInvalidate, true);
  assert.equal(changed.rebuildDepth, true);
  owner.abort();
  assert.equal(owner.currentProjectionEpoch, initial.projectionEpoch);
  const retry = owner.prepare({ ...input, clipOriginExtent: enlarged.clipOriginExtent });
  assert.deepEqual(retry, changed);
  owner.commit(retry);
  owner.invalidate();
  const rebuild = owner.prepare({ ...input, clipOriginExtent: enlarged.clipOriginExtent });
  assert.equal(rebuild.fullInvalidate, true);
  owner.abort();
});

test("invalid or nonfinite tuning cannot mutate the frozen live settings", () => {
  for (const patch of [
    { depthBiasTexels: -1 },
    { angularBiasTexels: NaN },
    { angularBiasTexels: 17 },
    { filterMode: "grid16" },
    { filterMode: "disk4" },
    { filterMode: "gather2x2" },
    { lightSize: -1 },
    { lightSize: 17 },
    { normalBiasTexels: 0.5 },
    { filterRadiusTexels: 3.01 },
    { clipSelectionBias: 0.5 },
    { clipSelectionBias: Infinity },
    { clipExtentScale: 0 },
    { clipExtentScale: Infinity },
    { clipTransitionRatio: -0.01 },
    { clipTransitionRatio: 0.36 },
    { debugView: "atlas" },
  ]) {
    assert.throws(() => resolveVsmSettings(VSM_DEFAULT_SETTINGS, patch), RangeError);
  }
  assert.ok(Object.isFrozen(VSM_DEFAULT_SETTINGS));
  assert.equal(VSM_DEFAULT_SETTINGS.depthBiasTexels, 1);
  assert.equal(VSM_DEFAULT_SETTINGS.clipTransitionRatio, 0.16);
  assert.equal(VSM_DEFAULT_SETTINGS.sunDirectionHysteresisRad, 0.002);
  assert.throws(() => resolveVsmSettings(VSM_DEFAULT_SETTINGS, { sunDirectionHysteresisRad: -0.01 }), RangeError);
  assert.throws(() => resolveVsmSettings(VSM_DEFAULT_SETTINGS, { sunDirectionHysteresisRad: 0.2 }), RangeError);
});

test("sunDirectionHysteresisRad snaps sub-threshold sun drift without invalidating VSM cache", () => {
  const owner = new VsmGeneration();
  const base = {
    deviceEpoch: 1,
    scene: {},
    sceneRevision: 1,
    casterRevision: 1,
    sunDirection: [0, 1, 0],
    sunDirectionHysteresisRad: 0.002,
    cameraCut: false,
    clipOriginExtent: frame().clipOriginExtent,
    width: 1280,
    height: 720,
  };
  const s0 = owner.prepare(base);
  owner.commit(s0);
  // 0.0005 rad drift (< 0.002 rad hysteresis): snaps to [0, 1, 0], no invalidation!
  const tinySun = [Math.sin(0.0005), Math.cos(0.0005), 0];
  assert.deepEqual(owner.resolveSunDirection(tinySun, 0.002), [0, 1, 0]);
  const s1 = owner.prepare({ ...base, sunDirection: tinySun });
  assert.equal(s1.fullInvalidate, false);
  owner.commit(s1);
  // 0.01 rad drift (> 0.002 rad hysteresis): invalidates and adopts new direction.
  const bigSun = [Math.sin(0.01), Math.cos(0.01), 0];
  assert.deepEqual(owner.resolveSunDirection(bigSun, 0.002), bigSun);
  const s2 = owner.prepare({ ...base, sunDirection: bigSun });
  assert.equal(s2.fullInvalidate, true);
  owner.commit(s2);
});

test("R2.07 VsmResources exposes per-serial debt ABI and enforces fence-safe retirement", async () => {
  const { VsmResources, VSM_DEBT_TELEMETRY_WORDS, VSM_DEBT_RESET_BYTES } = await import(
    "../../.test-dist/render/vsm/VsmResources.js"
  );
  assert.equal(VSM_DEBT_RESET_BYTES, 68);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.pending, 7);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.frameSerial, 8);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.demand, 9);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.issued, 10);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.aged, 11);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.maxAge, 12);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.continuation, 13);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.sampledMissing, 14);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.sampledUnresolved, 15);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.generation, 16);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.peakDemand, 17);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.peakPending, 18);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.peakAge, 19);
  assert.equal(VSM_DEBT_TELEMETRY_WORDS.peakSampledMissing, 20);

  // Fence-safe retirement test with a mock device: GPU resources must remain alive until fence settles.
  globalThis.GPUTextureUsage ??= { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 };
  globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64, INDIRECT: 256 };
  let destroyedCount = 0;
  const mockDevice = {
    createTexture: () => ({
      width: 512,
      height: 512,
      createView: () => ({}),
      destroy: () => { destroyedCount++; }
    }),
    createBuffer: ({ size }) => {
      const ab = new ArrayBuffer(size);
      return {
        size,
        getMappedRange: () => ab,
        unmap: () => {},
        destroy: () => { destroyedCount++; }
      };
    }
  };
  const caps = {
    profile: "vsm-directional-high",
    clipLevels: 2,
    virtualPagesPerAxis: 16,
    pageSize: 64,
    border: 4,
    atlasPagesPerAxis: 8,
    atlasWidth: 512,
    atlasHeight: 512,
    atlasDimension: 512,
    residentSlots: 64,
    coarseReservedSlots: 8,
    localReservedSlots: 0,
    sunSlotsWhenLocalActive: 64,
    dynamicCompositeReservedSlots: 0,
    virtualEntryCount: 520,
    pageTableBytes: 520 * 48,
    metaTableBytes: 64 * 32,
    demandCapacity: 64,
    demandBytes: 16 + 64 * 16,
    allocationBytes: 16 + 64 * 32,
    requestedPagesBytes: Math.ceil(520 / 32) * 4,
    receiverPriorityBytes: 520 * 4,
    demandWordsBytes: 256,
    demandScanBytes: 1024,
    slotCandidatesBytes: 16 + 64 * 4,
    cullAuxLayout: {
      hpbOffsetWords: 0,
      dilatedMaskOffsetWords: 64,
      dilatedDepthOffsetWords: 128,
      pageHzbOffsetWords: 192,
      totalBytes: 1024
    },
    limits: { maxStorageBufferBindingSize: 1 << 27, maxBufferSize: 1 << 28 }
  };
  const res = VsmResources.create(mockDevice, caps);
  const diag = res.diagnostics();
  assert.ok(diag && diag.debt);
  assert.equal(diag.debt.frameSerialByteOffset, 32);
  assert.equal(diag.debt.sampledMissingByteOffset, 56);
  assert.equal(diag.debt.peakSampledMissingByteOffset, 80);

  let releaseFence;
  const fence = new Promise((r) => { releaseFence = r; });
  const retired = res.retireAfterFence(fence);
  assert.equal(res.isRetired, true);
  assert.equal(res.isDestroyed, false);
  assert.equal(destroyedCount, 0, "old VSM pages/buffers must stay alive while GPU fence is pending");
  releaseFence();
  await retired;
  assert.equal(res.isDestroyed, true);
  assert.ok(destroyedCount > 10, "old VSM pages/buffers destroyed once GPU fence settles");
  const afterCount = destroyedCount;
  res.destroy();
  assert.equal(destroyedCount, afterCount, "double destroy is idempotent");
});
