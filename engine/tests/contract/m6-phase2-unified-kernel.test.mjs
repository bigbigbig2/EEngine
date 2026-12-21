import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200
};
import * as NativeTaaMod from "../../.test-dist/render/temporal/NativeTaaRuntime.js";
import {
  NATIVE_TSR_1X_BLOCK_SHADING_WGSL,
  NATIVE_TSR_1X_FUSED_WGSL,
  NATIVE_TSR_ACCUMULATE_WGSL,
  NATIVE_TSR_BLOCK_SHADING_WGSL,
  NATIVE_TSR_EDGE_RCAS_WGSL,
  NATIVE_TSR_PREPARE_WGSL,
  NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL,
  NativeTaaRuntime
} from "../../.test-dist/render/temporal/NativeTaaRuntime.js";
import { SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL } from "../../.test-dist/shaders/native/native_transparency.js";
import {
  solidGlassClassifyTilesWgsl,
  solidGlassRefractionWgsl
} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import { DEFAULT_FILM_FINISH_SETTINGS } from "../../.test-dist/render/post/PostProcessSettings.js";
import { CAPTURE_OVERRIDE_IDS } from "../../.test-dist/devtools/CaptureOverrides.js";

function countWgslBindings(code) {
  const bindingLines = [...code.matchAll(/@group\(\d+\)\s*@binding\(\d+\)\s*var([^\n;]+)/g)].map((m) => m[1]);
  const storageBuffers = bindingLines.filter((s) => s.includes("<storage")).length;
  const writeStorageTextures = bindingLines.filter((s) => /texture_storage_2d<[^>]+,\s*write>/.test(s)).length;
  const sampledTextures = bindingLines.filter((s) => /:\s*texture_(?:2d|depth_2d|3d|cube)\b/.test(s)).length;
  return { storageBuffers, writeStorageTextures, sampledTextures };
}

function createFakeGpuDevice() {
  return {
    limits: {
      maxTextureDimension2D: 8192,
      maxComputeWorkgroupsPerDimension: 65535,
      maxStorageBuffersPerShaderStage: 8
    },
    lost: new Promise(() => {}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule: () => ({}),
    createComputePipelineAsync: async () => ({}),
    createSampler: () => ({}),
    createTexture: (desc) => ({
      label: desc.label ?? "",
      width: Array.isArray(desc.size) ? desc.size[0] : desc.size.width,
      height: Array.isArray(desc.size) ? desc.size[1] : desc.size.height,
      format: desc.format,
      createView: () => ({}),
      destroy: () => {}
    }),
    createBuffer: (desc) => ({
      label: desc.label ?? "",
      size: desc.size,
      destroy: () => {}
    })
  };
}

test("M6 Phase 2: NATIVE_TAA_WGSL divergence removed; all unified shaders obey WebGPU Core limits", () => {
  assert.equal("NATIVE_TAA_WGSL" in NativeTaaMod, false, "divergent NATIVE_TAA_WGSL branch must be deleted");

  const shaders = [
    ["NATIVE_TSR_PREPARE_WGSL", NATIVE_TSR_PREPARE_WGSL],
    ["NATIVE_TSR_BLOCK_SHADING_WGSL", NATIVE_TSR_BLOCK_SHADING_WGSL],
    ["NATIVE_TSR_1X_BLOCK_SHADING_WGSL", NATIVE_TSR_1X_BLOCK_SHADING_WGSL],
    ["NATIVE_TSR_ACCUMULATE_WGSL", NATIVE_TSR_ACCUMULATE_WGSL],
    ["NATIVE_TSR_1X_FUSED_WGSL", NATIVE_TSR_1X_FUSED_WGSL],
    ["NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL", NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL],
    ["NATIVE_TSR_EDGE_RCAS_WGSL", NATIVE_TSR_EDGE_RCAS_WGSL],
    ["SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL", SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL],
    ["solidGlassClassifyTilesWgsl(false)", solidGlassClassifyTilesWgsl(false)],
    ["solidGlassClassifyTilesWgsl(true)", solidGlassClassifyTilesWgsl(true)],
    ["solidGlassRefractionWgsl(cwbvh+fog+sharc)", solidGlassRefractionWgsl(true, true, false, true)]
  ];

  for (const [name, wgsl] of shaders) {
    const counts = countWgslBindings(wgsl);
    assert.ok(counts.storageBuffers <= 8, `${name}: storage buffers ${counts.storageBuffers} > 8`);
    assert.ok(counts.sampledTextures <= 16, `${name}: sampled textures ${counts.sampledTextures} > 16`);
    assert.ok(counts.writeStorageTextures <= 4, `${name}: write storage textures ${counts.writeStorageTextures} > 4`);
  }

  // Verify shared unified mechanisms are present in BOTH <1.0x and 1:1 shaders.
  for (const wgsl of [NATIVE_TSR_ACCUMULATE_WGSL, NATIVE_TSR_1X_FUSED_WGSL]) {
    assert.match(wgsl, /sample_history_catmull_rom_5tap/);
    assert.match(wgsl, /lookup_resurrection_history/);
    assert.match(wgsl, /tsr_accumulate_core/);
    assert.match(wgsl, /texture_storage_2d<rg8unorm,\s*write>/);
    assert.match(wgsl, /anisotropy/);
    assert.match(wgsl, /det_j/);
    assert.match(wgsl, /frozen_history/);
  }
  assert.match(NATIVE_TSR_EDGE_RCAS_WGSL, /m6_apply_dual_gated_rcas/);
  assert.equal(DEFAULT_FILM_FINISH_SETTINGS.rcasAtNative, false);
});

test("M6 Phase 2: TSR-exclusive VRAM <= 24 MiB @ 1080p for BOTH 0.67x and 1.0x, and 0 B on bypass", async () => {
  const device = createFakeGpuDevice();
  const runtime = new NativeTaaRuntime(device);
  const baseBytes = runtime.allocatedBytes;
  const cmd = { writeBuffer() {} };
  const MAX_TSR_EXCLUSIVE_BYTES = 24 * 1024 * 1024;

  // 0.67x (1288x724 -> 1920x1080)
  runtime.prepareFrame(cmd, {
    width: 1288,
    height: 724,
    outputWidth: 1920,
    outputHeight: 1080,
    jitter: [0, 0],
    reset: true,
    inlineClassify: true
  });
  runtime.commit(Promise.resolve());
  await Promise.resolve();
  const extra067 = runtime.tsrExclusiveHistoryBytes;
  assert.ok(
    extra067 > 0 && extra067 <= MAX_TSR_EXCLUSIVE_BYTES,
    `0.67x TSR-exclusive histories ${(extra067 / 1048576).toFixed(2)} MiB exceeded 24 MiB ceiling`
  );

  // 1.0x (1920x1080 -> 1920x1080, 2-Pass fused)
  runtime.prepareFrame(cmd, {
    width: 1920,
    height: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    jitter: [0, 0],
    reset: true,
    inlineClassify: true
  });
  runtime.commit(Promise.resolve());
  await Promise.resolve();
  const extra1x = runtime.tsrExclusiveHistoryBytes;
  assert.ok(
    extra1x > 0 && extra1x <= MAX_TSR_EXCLUSIVE_BYTES,
    `1.0x unified TSR-exclusive histories ${(extra1x / 1048576).toFixed(2)} MiB exceeded 24 MiB ceiling`
  );

  // Bypass releases 100% of color + TSR + resurrection histories back to baseBytes.
  runtime.releaseHistory();
  await Promise.resolve();
  assert.equal(runtime.tsrExclusiveHistoryBytes, 0);
  assert.equal(runtime.allocatedBytes, baseBytes);

  runtime.destroy();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(runtime.allocatedBytes, 0);
});

test("M6 Phase 2: All 5 revert.m6-* switches are registered in CaptureOverrides", () => {
  const required = [
    "revert.m6-unified-tsr",
    "revert.m6-resurrection-history",
    "revert.m6-optical-vmotion",
    "revert.m6-edge-rcas",
    "revert.m6-r5-motion-reproj"
  ];
  for (const id of required) {
    assert.ok(CAPTURE_OVERRIDE_IDS.includes(id), `Missing CaptureOverride ${id}`);
  }
});

test("M6 L1 tool self-check: measureEdgeWobbleRms passes ideal shift-invariant AA and catches stairstep & 0.05px wobble", async () => {
  const { measureEdgeWobbleRms } = await import("../oracle/lib/tsr-slanted-edge-metrics.mjs");
  const W = 144;
  const H = 192;
  const slope = Math.tan((5 * Math.PI) / 180);
  const erf = (x) => {
    const s = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    return s * (1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax));
  };
  const makeSeq = (mode) => {
    const seq = [];
    for (let t = 0; t < 16; t++) {
      const p = new Float32Array(W * H);
      const cx = 60 + t * 0.25;
      const cy = H * 0.5;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const ex = cx + (y + 0.5 - cy) * slope;
          if (mode === "smooth") p[y * W + x] = 0.15 + 1.2 * 0.5 * (1 + erf((x + 0.5 - ex) / (0.55 * Math.SQRT2)));
          else if (mode === "stairstep") p[y * W + x] = x + 0.5 >= ex ? 1.35 : 0.15;
          else p[y * W + x] = 0.15 + 1.2 * 0.5 * (1 + erf((x + 0.5 - (ex + 0.05 * Math.sin(t * 1.7))) / (0.55 * Math.SQRT2)));
        }
      }
      seq.push(p);
    }
    return seq;
  };
  const smooth = measureEdgeWobbleRms(makeSeq("smooth"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  const stair = measureEdgeWobbleRms(makeSeq("stairstep"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  const wobble05 = measureEdgeWobbleRms(makeSeq("wobble05"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  assert.equal(smooth.wobblePass, true, `shift-invariant smooth AA must pass (got ${smooth.edgeWobbleRms})`);
  assert.equal(stair.wobblePass, false, `deterministic stairstep crawl must fail (got ${stair.edgeWobbleRms})`);
  assert.equal(wobble05.wobblePass, false, `0.05px periodic wobble must fail (got ${wobble05.edgeWobbleRms})`);
});
