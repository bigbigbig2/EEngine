import assert from "node:assert/strict";
import test from "node:test";
import {
  NATIVE_TEMPORAL_ALLOCATION_BYTES,
  NATIVE_TEMPORAL_SEED_BYTES,
  NATIVE_TEMPORAL_SEED_FORMAT,
  packTemporalSeedCpu,
  unpackTemporalSeedCpu,
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { NativeTemporalSeed } from "../../.test-dist/render/temporal/NativeTemporalSeed.js";
import { packPresentRcasStrength } from "../../.test-dist/render/surface/SurfacePresentPass.js";

test("NativeTemporalSeed rg32uint codec preserves zero, subpixel Halton motion, and expectedDepth", () => {
  assert.equal(NATIVE_TEMPORAL_SEED_FORMAT, "rg32uint");
  assert.equal(NATIVE_TEMPORAL_SEED_BYTES, 8);
  assert.equal(NATIVE_TEMPORAL_ALLOCATION_BYTES, 12);

  assert.deepEqual(packTemporalSeedCpu(0, 0, 0), [0, 0]);
  assert.deepEqual(unpackTemporalSeedCpu(0, 0), {
    motion: [0, 0],
    expectedDepth: 0,
  });

  // Subpixel Halton jitter offsets at 1080p (+/- 0.5 px -> +/- 2.6e-4 UV)
  for (const pxOffset of [-0.5, -0.375, -0.125, 0.125, 0.25, 0.4375]) {
    const uvX = pxOffset / 1920;
    const uvY = -pxOffset / 1080;
    const [lo, hi] = packTemporalSeedCpu(uvX, uvY, 12.75);
    const decoded = unpackTemporalSeedCpu(lo, hi);
    assert.ok(Math.abs(decoded.motion[0] - uvX) < 2e-6, `motionX error at ${pxOffset}px`);
    assert.ok(Math.abs(decoded.motion[1] - uvY) < 2e-6, `motionY error at ${pxOffset}px`);
    assert.ok(Math.abs(decoded.expectedDepth - 12.75) / 12.75 < 4e-5);
  }

  // Full dynamic range for velocity (-1.99..+1.99) and expected view depth (1e-4..1e6)
  for (const [mx, my, depth] of [
    [-1.95, 1.85, 1e-4],
    [0.42, -0.73, 0.25],
    [-0.001, 0.002, 128.5],
    [1.5, -1.5, 65536],
    [-1.999, 1.999, 1e6],
  ]) {
    const [lo, hi] = packTemporalSeedCpu(mx, my, depth);
    const decoded = unpackTemporalSeedCpu(lo, hi);
    assert.ok(Math.abs(decoded.motion[0] - mx) < 2.5e-6, `motionX ${mx}`);
    assert.ok(Math.abs(decoded.motion[1] - my) < 2.5e-6, `motionY ${my}`);
    assert.ok(Math.abs(decoded.expectedDepth - depth) / depth < 4e-5, `depth ${depth}`);
  }

  // Out-of-range motion saturates cleanly without sign wraparound
  const [satLo, satHi] = packTemporalSeedCpu(5.0, -5.0, -3.0);
  const sat = unpackTemporalSeedCpu(satLo, satHi);
  assert.ok(sat.motion[0] > 1.99 && sat.motion[0] <= 2.0);
  assert.ok(sat.motion[1] < -1.99 && sat.motion[1] >= -2.0);
  assert.equal(sat.expectedDepth, 0);
});

test("NativeTemporalSeed inline-taa transaction commits without standalone mask and guards incomplete frames", () => {
  const prevTextureUsage = globalThis.GPUTextureUsage;
  const prevBufferUsage = globalThis.GPUBufferUsage;
  const prevShaderStage = globalThis.GPUShaderStage;
  globalThis.GPUTextureUsage = { STORAGE_BINDING: 1, TEXTURE_BINDING: 2, COPY_SRC: 4, COPY_DST: 8 };
  globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 };
  globalThis.GPUShaderStage = { COMPUTE: 4 };
  try {
    const createdTextures = [];
    const device = {
      lost: new Promise(() => {}),
      queue: { writeBuffer() {} },
      limits: {
        maxTextureDimension2D: 4096,
        maxComputeWorkgroupsPerDimension: 65535,
        maxStorageTexturesPerShaderStage: 8,
        maxSampledTexturesPerShaderStage: 16,
      },
      createBuffer: (desc) => ({ label: desc.label, destroy() {} }),
      createTexture: (desc) => {
        const tex = {
          label: desc.label,
          width: desc.size[0],
          height: desc.size[1],
          format: desc.format,
          createView: () => ({ texture: tex }),
          destroy() {},
        };
        createdTextures.push(tex);
        return tex;
      },
      createShaderModule: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createComputePipeline: () => ({}),
    };
    const makeCommand = () => {
      const beforeFinish = [];
      const finished = [];
      const aborted = [];
      return {
        device,
        closed: false,
        gpuDone: Promise.resolve(),
        onBeforeFinish: { addOne: (fn) => beforeFinish.push(fn) },
        onFinished: { addOne: (fn) => finished.push(fn) },
        onAborted: { addOne: (fn) => aborted.push(fn) },
        finish() {
          this.closed = true;
          beforeFinish.splice(0).forEach((fn) => fn());
          finished.splice(0).forEach((fn) => fn());
        },
        abort() {
          if (this.closed) return;
          this.closed = true;
          aborted.splice(0).forEach((fn) => fn());
        },
      };
    };
    const mat4 = new Float32Array(16);
    mat4[0] = mat4[5] = mat4[10] = mat4[15] = 1;
    const camera = {
      view: mat4,
      projection: mat4,
      inverseView: mat4,
      inverseProjection: mat4,
      jitter: [0, 0],
      preExposure: 1,
    };

    const owner = new NativeTemporalSeed(device);
    const frame = owner.prepare(320, 180, "native", camera, false, { hasDynamicVelocity: true });
    assert.equal(
      createdTextures.find((t) => t.label === "Temporal Seed/dynamic velocity").format,
      "rg32uint",
    );

    const cmd1 = makeCommand();
    owner.attach(cmd1, "inline-taa");
    // Finishing before acceptInlineClassification throws on incomplete inline transaction
    assert.throws(() => owner.assertCompleteFrame(), /incomplete/);

    owner.acceptInlineClassification(cmd1, {
      seed: frame.seed,
      response: frame.response,
      identity: frame.identity,
      previousIdentity: frame.previousIdentity,
    });
    const readBefore = owner.readIndex;
    cmd1.finish();
    assert.notEqual(owner.readIndex, readBefore);

    // Abort rolls back prepared inline frame without flipping ping-pong role
    const committedRead = owner.readIndex;
    owner.prepare(320, 180, "native", camera, false);
    const cmd2 = makeCommand();
    owner.attach(cmd2, "inline-taa");
    cmd2.abort();
    assert.equal(owner.readIndex, committedRead);
    owner.destroy();
  } finally {
    globalThis.GPUTextureUsage = prevTextureUsage;
    globalThis.GPUBufferUsage = prevBufferUsage;
    globalThis.GPUShaderStage = prevShaderStage;
  }
});

test("SurfacePresentPass RCAS strength maps [0, 1] continuously and rejects invalid values", () => {
  assert.equal(packPresentRcasStrength(0), 0);
  assert.equal(packPresentRcasStrength(1), 1.0);
  const tiny = packPresentRcasStrength(0.001);
  assert.ok(tiny > 0 && tiny < 0.01, `expected continuous 0+ strength, got ${tiny}`);
  const mid = packPresentRcasStrength(0.2);
  assert.ok(mid > tiny && mid < 1.0);
  assert.throws(() => packPresentRcasStrength(-0.1), /\[0, 1\]/);
  assert.throws(() => packPresentRcasStrength(1.1), /\[0, 1\]/);
  assert.throws(() => packPresentRcasStrength(Number.NaN), /\[0, 1\]/);
});
