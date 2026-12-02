import assert from "node:assert/strict";
import test from "node:test";
import { access } from "node:fs/promises";
import {
  PhysicalEnvironmentInput,
  PhysicalEnvironmentState,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import {
  CLOUD_PARAMETERS_BYTES,
  CLOUD_QUALITY_SPECS,
  packCloudParameters,
  resolveCloudGridSpec,
} from "../../.test-dist/render/environment/PhysicalWeather.js";
import { CloudResources } from "../../.test-dist/render/environment/CloudResources.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";

test("weather snapshots isolate authored bytes, profiles and abort/retry time", () => {
  const input = new PhysicalEnvironmentInput();
  const rgba = new Uint8Array([255, 128, 64, 255]);
  input.weather.setField({ width: 1, height: 1, rgba });
  input.weather.configure({ enabled: true, wind: [20, -3], quality: "quality", cirrusCoverage: 0.4 });
  input.timeSeconds = 9.75;
  const first = input.snapshot();
  rgba[0] = 0;
  first.weather.field.rgba[1] = 0;
  const next = input.snapshot();
  assert.equal(next.weather.field.rgba[0], 255);
  assert.equal(next.weather.field.rgba[1], 128);
  assert.equal(next.weather.quality, "quality");
  assert.equal(next.weather.cirrusCoverage, 0.4);
  assert.ok(Object.isFrozen(next.weather.layers[0].profile));
  const state = new PhysicalEnvironmentState();
  const generation = state.stage(next, true);
  state.abort(generation);
  assert.equal(state.stage(input.snapshot(), true), generation);
  const committed = state.commit(generation);
  assert.equal(committed.snapshot.timeSeconds, 9.75);
  input.weather.configure({ coverage: 0.9 });
  assert.notEqual(committed.snapshot.weather.revision, input.snapshot().weather.revision);
});

test("W3 cloud admission, quality specs, and 288 B ABI packing (incl. W6 lightning slot)", () => {
  const weather = new PhysicalEnvironmentInput().weather;
  const initial = weather.snapshot();
  for (const bad of [
    { prefixBudgetBytes: 511 },
    { coverage: NaN },
    { cloudType: -0.1 },
    { cirrusCoverage: 1.5 },
    { cloudBaseAltitude: 50 },
    { cloudThickness: 100 },
    { quality: "ultra" },
    { layers: [] },
    { wind: [NaN, 0] },
    { densityScale: -1 },
    { layers: initial.layers.map((layer, i) => (i === 0 ? { ...layer, thickness: 0 } : layer)) },
  ]) {
    assert.throws(() => weather.configure(bad), RangeError);
    assert.equal(weather.snapshot(), initial);
  }
  assert.throws(() => weather.setField({ width: 2, height: 2, rgba: new Uint8Array(15) }), RangeError);

  assert.deepEqual(CLOUD_QUALITY_SPECS.performance, {
    viewDivisor: 4,
    viewPhaseStride: 2,
    maxSteps: 32,
    sunLightSteps: 4,
  });
  assert.deepEqual(CLOUD_QUALITY_SPECS.balanced, {
    viewDivisor: 4,
    viewPhaseStride: 2,
    maxSteps: 48,
    sunLightSteps: 5,
  });
  assert.deepEqual(CLOUD_QUALITY_SPECS.quality, {
    viewDivisor: 2,
    viewPhaseStride: 2,
    maxSteps: 64,
    sunLightSteps: 6,
  });

  weather.configure({
    enabled: true,
    quality: "balanced",
    coverage: 0.52,
    cloudType: 0.65,
    cirrusCoverage: 0.35,
    cloudBaseAltitude: 1400,
    cloudThickness: 2400,
    lightningPosition: [100, 2200, -500],
    lightningRadius: 1200,
    lightningColor: [18, 22, 34],
    lightningIntensity: 0.8,
  });
  const snap = weather.snapshot();
  assert.deepEqual(resolveCloudGridSpec(snap), CLOUD_QUALITY_SPECS.balanced);

  const data = packCloudParameters(
    snap,
    12.5,
    0.001,
    [0, 1, 0],
    [1, 2, 3],
    [10, 20, 30],
    6360,
    [45, -18],
    [0.8, 0.6]
  );
  assert.equal(CLOUD_PARAMETERS_BYTES, 288);
  assert.equal(data.byteLength, 288);
  assert.equal(data[0], 1); // enabled
  assert.equal(data[1], Math.fround(0.52)); // coverage
  assert.equal(data[2], 12.5); // time
  assert.equal(data[12], 1400); // base_m
  assert.equal(data[13], 3800); // top_m = 1400 + 2400
  assert.equal(data[15], Math.fround(0.35)); // cirrus_coverage
  assert.equal(data[16], Math.fround(0.65)); // cloud_type
  // W6 lightning slots: vec4 #16 (floats 64..67) & vec4 #17 (floats 68..71)
  assert.deepEqual([...data.slice(64, 68)], [100, 2200, -500, 1200]);
  assert.deepEqual([...data.slice(68, 72)], [18, 22, 34, Math.fround(0.8)]);
});

test("W3 retired legacy Takram static binary cloud assets (zero disk dependency)", async () => {
  const retired = new URL("../../src/render/assets/clouds/shape.bin", import.meta.url);
  await assert.rejects(() => access(retired), /ENOENT/);
});

test("W3 CloudResources & CloudView start at 0 B VRAM and release strictly to 0 B (Anchor A5)", (t) => {
  const prevBuf = globalThis.GPUBufferUsage;
  const prevTex = globalThis.GPUTextureUsage;
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8, STORAGE: 128, COPY_SRC: 4 };
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_DST: 2, COPY_SRC: 1 };
  t.after(() => {
    if (prevBuf === undefined) delete globalThis.GPUBufferUsage;
    else globalThis.GPUBufferUsage = prevBuf;
    if (prevTex === undefined) delete globalThis.GPUTextureUsage;
    else globalThis.GPUTextureUsage = prevTex;
  });

  const createdTextures = [];
  const destroyedTextures = [];
  const mockDevice = {
    limits: { maxTextureDimension3D: 2048 },
    createBuffer: ({ size }) => ({
      size,
      destroy() {},
    }),
    createTexture: ({ size, format }) => {
      const tex = {
        width: size[0],
        height: size[1],
        depthOrArrayLayers: size[2] ?? 1,
        format,
        createView: () => ({}),
        destroy() {
          destroyedTextures.push(tex);
        },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler: () => ({}),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  };

  const resources = new CloudResources(mockDevice);
  assert.equal(resources.evidence.noiseBaked, false);
  assert.equal(resources.evidence.bytes, 0);

  const view = new CloudView(mockDevice);
  assert.equal(view.allocatedBytes, 0);
  assert.equal(view.evidence, null);

  resources.releaseIdle(Promise.resolve());
  view.release(Promise.resolve());
  assert.equal(resources.evidence.bytes, 0);
  assert.equal(view.allocatedBytes, 0);

  resources.destroy();
  view.destroy();
  assert.ok(destroyedTextures.length >= 1);
});
