import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
globalThis.GPUBufferUsage ??= Object.freeze({
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
});
import { fsr3JitterPhaseCount } from "../../.test-dist/render/TemporalJitterController.js";
import {
  nativeSurfaceMotion,
  nativeSurfaceTemporalMask,
  nativeSurfaceTemporalMaterialSignature,
} from "../../.test-dist/render/temporal/NativeTemporalMath.js";
import { RenderTargets } from "../../.test-dist/render/RenderTargets.js";
import { NativeTaaRuntime } from "../../.test-dist/render/temporal/NativeTaaRuntime.js";

test("fsr3JitterPhaseCount uses ceiling so non-integer upscale ratios never lose subpixel Halton coverage", () => {
  assert.equal(fsr3JitterPhaseCount(1920, 1920), 8);
  assert.equal(fsr3JitterPhaseCount(1478, 1920), 14); // 0.77x: 8 * (1920/1478)^2 = 13.504 -> 14
  assert.equal(fsr3JitterPhaseCount(1286, 1920), 18); // 0.67x: 8 * (1920/1286)^2 = 17.826 -> 18
  assert.equal(fsr3JitterPhaseCount(1114, 1920), 24); // 0.58x: 8 * (1920/1114)^2 = 23.776 -> 24
  assert.equal(fsr3JitterPhaseCount(960, 1920), 32); // 0.50x: 8 * 2^2 = 32
  for (const [rw, ow] of [
    [1920, 1920],
    [1478, 1920],
    [1286, 1920],
    [1114, 1920],
    [960, 1920],
  ]) {
    const phases = fsr3JitterPhaseCount(rw, ow);
    assert.ok(phases >= 8 * (ow / rw) ** 2, `phases ${phases} must cover >= 8 * (${ow}/${rw})^2`);
  }
});

test("motion uses jittered clip coordinates and rejects out-of-domain reprojection and camera cuts", () => {
  const result = nativeSurfaceMotion([0.2, -0.2, 0.5, 1], [0.1, 0.2, 0.5, 1], true);
  assert.equal(result.valid, true);
  assert.ok(Math.abs(result.motion[0] - 0.05) < 1e-7);
  assert.ok(Math.abs(result.motion[1] - 0.2) < 1e-7);
  for (const prior of [
    [2, 0, 0.5, 1],
    [0, 0, -0.1, 1],
    [0, 0, 0, 0],
    [NaN, 0, 0, 1],
  ]) {
    assert.deepEqual(nativeSurfaceMotion([0, 0, 0.5, 1], prior, true), { motion: [0, 0], valid: false });
  }
  assert.deepEqual(nativeSurfaceMotion([0, 0, 0.5, 1], [0, 0, 0.5, 1], false), {
    motion: [0, 0],
    valid: false,
  });
});

test("Temporal mask separates winner changes, same-slot replacement and invalid motion from reactive", () => {
  assert.deepEqual(nativeSurfaceTemporalMask([1, 2, 3, 4], [1, 2, 3, 5], true, true, 0, 0), [
    0,
    1,
    0,
    8 / 255,
  ]);
  assert.deepEqual(nativeSurfaceTemporalMask([1, 2, 3, 4], [1, 2, 9, 4], true, true, 0.25, 64), [
    0.25,
    1,
    1,
    68 / 255,
  ]);
  assert.deepEqual(nativeSurfaceTemporalMask([1, 2, 3, 4], [1, 2, 3, 4], false, false, 0, 0), [
    0,
    0,
    0,
    16 / 255,
  ]);
  assert.deepEqual(nativeSurfaceTemporalMask([1, 2, 3, 4], [1, 2, 3, 4], false, true, 0, 0), [
    0,
    0,
    0,
    16 / 255,
  ]);
});

test("native Temporal signatures change for material versions and conservatively distinguish equal-content slots", () => {
  const input = { materialHandle: 7, instanceFlags: 0, materialSlot: 1, signature: 23, valueRevision: 1 };
  const first = nativeSurfaceTemporalMaterialSignature(input);
  assert.equal(nativeSurfaceTemporalMaterialSignature(input), first);
  assert.notEqual(nativeSurfaceTemporalMaterialSignature({ ...input, materialSlot: 2 }), first);
  assert.notEqual(nativeSurfaceTemporalMaterialSignature({ ...input, valueRevision: 2 }), first);
  assert.notEqual(nativeSurfaceTemporalMaterialSignature({ ...input, signature: 24 }), first);
  assert.throws(() => nativeSurfaceTemporalMaterialSignature({ ...input, signature: -1 }), /u32/);
});

function createFakeGpuDevice() {
  const destroyed = [];
  const makeTexture = (desc) => ({
    label: desc?.label ?? "",
    width: Array.isArray(desc?.size) ? desc.size[0] : (desc?.size?.width ?? 1),
    height: Array.isArray(desc?.size) ? desc.size[1] : (desc?.size?.height ?? 1),
    format: desc?.format ?? "rgba8unorm",
    usage: desc?.usage ?? 0,
    createView: () => ({}),
    destroy() {
      destroyed.push(this);
    },
  });
  const makeBuffer = (desc) => ({
    label: desc?.label ?? "",
    size: desc?.size ?? 0,
    destroy() {
      destroyed.push(this);
    },
  });
  return {
    destroyed,
    features: new Set(["texture-formats-tier1"]),
    limits: {
      maxTextureDimension2D: 8192,
      maxComputeWorkgroupsPerDimension: 65535,
    },
    lost: new Promise(() => {}),
    queue: { writeBuffer() {} },
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipelineAsync: async () => ({}),
    createBindGroup: () => ({}),
    createTexture: makeTexture,
    createBuffer: makeBuffer,
  };
}

test("TSR-a lifecycle: RenderTargets depthPrevious and NativeTaaRuntime release 100% of histories in 1.0x and bypass", async () => {
  const device = createFakeGpuDevice();
  const fakeTextureManager = {
    contextFromDescriptor: (desc) => {
      const tex = device.createTexture(desc);
      const w = Array.isArray(desc.size) ? desc.size[0] : desc.size.width;
      const h = Array.isArray(desc.size) ? desc.size[1] : desc.size.height;
      return {
        gpu_texture: tex,
        gpu_memory_usage: w * h * 4,
        destroy() {
          tex.destroy();
        },
      };
    },
  };

  // 1. RenderTargets depthPrevious ping-pong enables/disables cleanly (0 B in bypass).
  const targets = new RenderTargets();
  targets.initializeDepth(fakeTextureManager, 1286, 724);
  assert.equal(targets.hasDepthHistory, false);
  assert.equal(targets.depthTextureCount, 1);
  assert.equal(targets.previousDepthBytes, 0);

  assert.equal(targets.setDepthHistoryEnabled(fakeTextureManager, true), null);
  assert.equal(targets.hasDepthHistory, true);
  assert.equal(targets.depthTextureCount, 2);
  assert.equal(targets.previousDepthBytes, 1286 * 724 * 4);
  assert.notEqual(targets.depth, targets.depthPrevious);
  const d0 = targets.depth;
  targets.setFrameIndex(1);
  assert.equal(targets.depthPrevious, d0);

  const retired = targets.setDepthHistoryEnabled(fakeTextureManager, false);
  assert.ok(retired !== null, "disabling depth history must return retired previousDepth for fence-safe destroy");
  assert.equal(targets.hasDepthHistory, false);
  assert.equal(targets.depthTextureCount, 1);
  assert.equal(targets.previousDepthBytes, 0);
  retired.destroy();

  // 2. NativeTaaRuntime allocates TSR histories only for <1.0x, releases them at 1.0x, and drops to 0 history B on bypass.
  const runtime = new NativeTaaRuntime(device);
  const baseDummyBytes = runtime.allocatedBytes;
  const cmd = { writeBuffer() {} };

  runtime.prepareFrame(cmd, {
    width: 1286,
    height: 724,
    outputWidth: 1920,
    outputHeight: 1080,
    jitter: [0, 0],
    reset: true,
    inlineClassify: true,
  });
  runtime.commit(Promise.resolve());
  await Promise.resolve();
  const upscaleBytes = runtime.allocatedBytes;
  assert.ok(upscaleBytes > baseDummyBytes + 1920 * 1080 * 16, "0.67x TSR must allocate color + TSR histories");

  runtime.prepareFrame(cmd, {
    width: 1920,
    height: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    jitter: [0, 0],
    reset: true,
    inlineClassify: true,
  });
  runtime.commit(Promise.resolve());
  await Promise.resolve();
  const native1xBytes = runtime.allocatedBytes;
  const native1xTsrExtra = runtime.tsrExclusiveHistoryBytes;
  assert.ok(
    native1xTsrExtra > 0 && native1xTsrExtra <= 24 * 1024 * 1024,
    `M6 unified 1.0x TSR-exclusive histories must stay within <= 24 MiB budget (got ${(native1xTsrExtra / 1048576).toFixed(2)} MiB)`
  );
  assert.equal(
    native1xBytes,
    baseDummyBytes + 1920 * 1080 * 8 * 2 + native1xTsrExtra,
    "1.0x unified mode must account exactly for color history + bounded <=24 MiB TSR auxiliary histories"
  );

  runtime.releaseHistory();
  await Promise.resolve();
  assert.equal(
    runtime.allocatedBytes,
    baseDummyBytes,
    "bypass releaseHistory() must free 100% of color and TSR histories"
  );
  runtime.destroy();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(runtime.allocatedBytes, 0);
});
