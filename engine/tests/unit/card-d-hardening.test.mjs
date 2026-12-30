import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (globalThis.GPUShaderStage === undefined) {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
}
if (globalThis.GPUBufferUsage === undefined) {
  globalThis.GPUBufferUsage = {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
    QUERY_RESOLVE: 512
  };
}

import {
  ResourceAccounting,
  RESOURCE_LIFECYCLE_STATES
} from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  GpuVramGovernor
} from "../../.test-dist/gpu/GpuVramGovernor.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import {
  VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE,
  VSM_TRIANGLE_INCIDENCE_BUDGET_BOUNDED,
  VSM_TRIANGLE_INCIDENCE_BUDGET_HIGH,
  resolveVsmCasterComplexityPageBudget,
  resolveVsmTriangleIncidenceBudget
} from "../../.test-dist/shaders/vsm/vsm_foliage_wpo.js";
import { VSM_ALLOCATE_PAGES_WGSL } from "../../.test-dist/shaders/vsm/vsm_allocate_pages.js";
import { VSM_RESIDENCY_CONSTANT_BYTES } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import { storeAllocationBytes } from "../../.test-dist/devtools/FrameStore.js";
import {
  DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  RendererInstrumentation,
  prepareRendererProfile
} from "../../.test-dist/devtools/RendererInstrumentation.js";
import { DevToolsRuntime } from "../../.test-dist/devtools/DevToolsRuntime.js";
import { MetricCatalog } from "../../.test-dist/devtools/MetricCatalog.js";

test("Card D1: ResourceAccounting tracks 6 lifecycle states with unique physical count and retiring bytes", () => {
  const accounting = new ResourceAccounting();
  const h1 = accounting.created({
    kind: "texture",
    owner: "Cloud/View",
    category: "work-cache",
    bytes: 4 * 1024 * 1024
  });
  const h2 = accounting.created({
    kind: "buffer",
    owner: "OpaqueDeferredLighting",
    category: "transient",
    bytes: 2 * 1024 * 1024
  });
  const h3 = accounting.created({
    kind: "texture",
    owner: "GI/half-res resolve",
    category: "history",
    bytes: 8 * 1024 * 1024
  });

  accounting.setState(h1, "preparing");
  accounting.setState(h3, "retiring");

  const snap = accounting.snapshot(true);
  assert.equal(snap.uniquePhysicalCount, 3);
  assert.equal(snap.totalBytes, 14 * 1024 * 1024);
  assert.equal(snap.liveBytes, 6 * 1024 * 1024);
  assert.equal(snap.retiredBytes, 8 * 1024 * 1024);
  assert.deepEqual(Object.keys(snap.byState), [...RESOURCE_LIFECYCLE_STATES]);
  assert.equal(snap.byState.preparing.bytes, 4 * 1024 * 1024);
  assert.equal(snap.byState["transient-active"].bytes, 2 * 1024 * 1024);
  assert.equal(snap.byState.retiring.bytes, 8 * 1024 * 1024);

  accounting.destroyed(h3);
  const after = accounting.snapshot(false);
  assert.equal(after.uniquePhysicalCount, 2);
  assert.equal(after.retiredBytes, 0);
  assert.equal(after.byState.retiring.count, 0);
});

test("Card D1: GpuVramGovernor enforces explicit accounting watermark with hysteresis", () => {
  const accounting = new ResourceAccounting();
  assert.equal(new GpuVramGovernor(accounting).budgetBytes, null);
  const governor = new GpuVramGovernor(accounting, { budgetBytes: 4096 * 1024 ** 2 });
  assert.equal(governor.softWatermarkBytes, Math.floor(governor.budgetBytes * 0.8375));
  const small = new GpuVramGovernor(accounting, { budgetBytes: 13 * 1024 ** 2 + 3 });
  assert.equal(small.budgetBytes, 13 * 1024 ** 2 + 3);
  assert.ok(small.normalTransientOverlapBytes <= small.budgetBytes);
  assert.throws(() => new GpuVramGovernor(accounting, { budgetBytes: 10, softWatermarkBytes: 11 }), /exceeds/);

  let trimmedTextures = 0;
  let trimmedBuffers = 0;
  let vtPressure = false;
  let transientBudget = 256 * 1024 * 1024;
  let vgRetired = 0;

  const hBig = accounting.created({
    kind: "buffer",
    owner: "Scene/BigTest",
    category: "resident",
    bytes: Math.floor(3.5 * 1024 ** 3)
  });

  const targets = {
    textureAllocator: {
      trimTo: () => {
        trimmedTextures += 64 * 1024 * 1024;
        return 64 * 1024 * 1024;
      }
    },
    bufferAllocator: {
      trimTo: () => {
        trimmedBuffers += 32 * 1024 * 1024;
        return 32 * 1024 * 1024;
      }
    },
    virtualTextures: {
      setMemoryPressure: (high) => {
        vtPressure = high;
      }
    },
    frameCoordinator: {
      setTransientOverlapBudget: (bytes) => {
        transientBudget = bytes;
      }
    },
    evictColdGeometryPages: () => {
      vgRetired += 4;
      return 4;
    }
  };

  assert.equal(governor.tick(1, targets), true);
  assert.equal(governor.underPressure, true);
  assert.equal(vtPressure, true);
  assert.equal(transientBudget, 128 * 1024 * 1024);
  assert.equal(trimmedTextures, 64 * 1024 * 1024);
  assert.equal(trimmedBuffers, 32 * 1024 * 1024);
  assert.equal(vgRetired, 4);

  accounting.destroyed(hBig);
  assert.equal(governor.tick(2, targets), false);
  assert.equal(governor.underPressure, false);
  assert.equal(vtPressure, false);
  assert.equal(transientBudget, 256 * 1024 * 1024);
});

test("Card D3: zero synchronous pipeline creations in main-loop renderer passes, 2-PSO VT feedback & override specialization", async () => {
  const mainLoopFiles = [
    "src/render/lighting/OpaqueDeferredLightingPass.ts",
    "src/render/lighting/SunShadowPass.ts",
    "src/render/lighting/SharedShadowVolumePass.ts",
    "src/render/foliage/GlobalWindField.ts",
    "src/render/foliage/GroundCoverPass.ts",
    "src/render/foliage/OctahedralImpostorPass.ts",
    "src/render/surface/NativeTransparency.ts",
    "src/render/vsm/LocalVsmPass.ts"
  ];
  for (const rel of mainLoopFiles) {
    const src = readFileSync(resolve(ENGINE_ROOT, rel), "utf8");
    assert.equal(
      /\.create(?:Compute|Render)Pipeline\(/.test(src),
      false,
      `${rel} must contain 0 synchronous createComputePipeline/createRenderPipeline calls`
    );
  }

  // Universal 2-PSO data-driven VT feedback shader binds vt_fb_table at @group(2) @binding(1)
  const { nativePacketUniversalVtFeedbackShader } = await import(
    "../../.test-dist/shaders/native/native_packet_visibility.js"
  );
  const vtShader = nativePacketUniversalVtFeedbackShader(4, { indexedMrt: true });
  assert.ok(vtShader.source.includes("@group(2) @binding(1) var<storage, read> vt_fb_table: array<u32>;"));
  assert.equal(vtShader.groups[2].length, 2);

  // WGSL override specialization: coat / translucency / base-coat reflections share ONE byte-identical GPUShaderModule
  const baseProfile = {
    physicalSun: true,
    sunShadows: true,
    clouds: false,
    bendSss: false,
    globalIllumination: true,
    localLights: true,
    localShadows: false,
    localContactShadows: false,
    ambientOcclusion: "scalar",
    reflections: "base",
    hasCoat: true,
    hasTranslucency: true
  };
  const wgslA = opaqueDeferredEnvGiWgsl(baseProfile, "", false);
  const wgslB = opaqueDeferredEnvGiWgsl(
    { ...baseProfile, hasCoat: false, hasTranslucency: false, reflections: "base-coat" },
    "",
    false
  );
  assert.equal(wgslA, wgslB, "Coat/translucency/coat-SSSR variants must share a single WGSL ShaderModule via override");
  assert.ok(wgslA.includes("override HAS_COAT: bool = true;"));
  assert.ok(wgslA.includes("override HAS_TRANSLUCENCY: bool = true;"));
  assert.ok(wgslA.includes("override HAS_COAT_SSSR: bool = false;"));
});

test("Card D4: VSM triangle-incidence budget removes <=4096 bypass and streaming abolishes fixed 60 Hz target", () => {
  assert.equal(VSM_RESIDENCY_CONSTANT_BYTES, 320);
  assert.equal(VSM_TRIANGLE_INCIDENCE_BUDGET_BOUNDED, 4_000_000);
  assert.equal(VSM_TRIANGLE_INCIDENCE_BUDGET_HIGH, 8_000_000);
  assert.equal(VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE, 6_000);
  assert.equal(resolveVsmTriangleIncidenceBudget("vsm-directional-bounded", true), 4_000_000);
  assert.equal(resolveVsmTriangleIncidenceBudget("vsm-directional-high", true), 8_000_000);
  assert.equal(resolveVsmTriangleIncidenceBudget("vsm-directional-high", false), 0);
  assert.ok(VSM_ALLOCATE_PAGES_WGSL.includes("raster_status: VsmRasterStatus"));
  assert.ok(VSM_ALLOCATE_PAGES_WGSL.includes("constants.budget.x"));

  // Continuous caster budget without <= 4096 bypass
  const wpoSrc = readFileSync(resolve(ENGINE_ROOT, "src/shaders/vsm/vsm_foliage_wpo.ts"), "utf8");
  assert.equal(wpoSrc.includes("activeCasterCount <= 4096"), false);
  assert.equal(resolveVsmCasterComplexityPageBudget(64, 200, true), 64);

  // Streaming runtime abolishes PUBLICATION_GPU_TARGET_MS (16.67 ms / 60 Hz)
  const streamSrc = readFileSync(resolve(ENGINE_ROOT, "src/gpu/GeometryPageStreamingRuntime.ts"), "utf8");
  assert.equal(streamSrc.includes("PUBLICATION_GPU_TARGET_MS"), false);
  assert.ok(streamSrc.includes("PUBLICATION_MARGINAL_RATIO = 0.45"));
  assert.ok(streamSrc.includes("PUBLICATION_MARGINAL_CAP_MS = 12.0"));
});

test("Card D5: compact FrameStore and DevToolsRuntime admit >= 300 (512) continuous capture frames inside 128 MiB", () => {
  assert.ok(DEFAULT_RENDERER_DEVTOOLS_BUDGET.captureFrames >= 300);
  assert.equal(DEFAULT_RENDERER_DEVTOOLS_BUDGET.captureFrames, 512);
  const reserved = storeAllocationBytes(DEFAULT_RENDERER_DEVTOOLS_BUDGET);
  assert.ok(
    reserved <= DEFAULT_RENDERER_DEVTOOLS_BUDGET.maxBytes,
    `Reserved ${reserved} B must fit inside 128 MiB`
  );

  const owner = new RendererInstrumentation();
  const runtime = new DevToolsRuntime({
    catalog: owner.runtime.catalog,
    budget: DEFAULT_RENDERER_DEVTOOLS_BUDGET,
    sessionId: "card-d5-test"
  });
  try {
    const cap = runtime.capacities;
    assert.ok(cap.captureFrameSlots >= 300);
    assert.equal(cap.budgetBytes, DEFAULT_RENDERER_DEVTOOLS_BUDGET.maxBytes);
    runtime.registerProfile(
      {
        id: "capture-300",
        mode: "capture",
        groups: [],
        timestampScopes: [],
        maxGpuIntervals: 16,
        maxReadbackBytesPerSample: 0,
        experimentId: null
      },
      []
    );
    runtime.startCapture({
      profileId: "capture-300",
      warmupSuccessfulFrames: 0,
      conditions: { scene: "d5-test", camera: "static", residency: "settled", thermal: "controlled" },
      limits: {
        maxFrames: 300,
        maxBytes: cap.budgetBytes,
        maxSpansPerFrame: cap.spansPerFrame,
        maxMetricSamplesPerFrame: cap.metricsPerFrame,
        maxJobs: cap.maxJobs,
        maxTopologyVersions: cap.maxTopologies,
        prepareTimeoutMs: 5000,
        warmupTimeoutMs: 5000,
        maxRecordDurationMs: 5000,
        drainTimeoutMs: 5000
      }
    });
    assert.equal(runtime.captureState, "preparing");
    runtime.stopCapture("test-done");
  } finally {
    runtime.dispose();
    owner.destroy();
  }
});

test("Card D1/D4: ResourceAccounting physical helpers, 8 GiB VRAM governor tier, and vsm-invalidation mutex", async () => {
  const { mergeRendererConfig, DEFAULT_RENDERER_CONFIG } = await import(
    "../../.test-dist/render/RendererConfig.js"
  );
  const { arbitrateVsmInvalidationMutex } = await import(
    "../../.test-dist/render/pipeline/RendererCore.js"
  );

  // 1. ResourceAccounting trackBuffer / trackTexture / retirePhysical / destroyedPhysical
  const accounting = new ResourceAccounting();
  const fakeBuf = { size: 4096, label: "VSM/test", destroy() {} };
  const fakeTex = { label: "VSM/atlas", destroy() {} };
  accounting.trackBuffer(fakeBuf, "VsmResources", "resident");
  accounting.trackTexture(fakeTex, 16 * 1024 * 1024, "VsmResources", "atlas");
  assert.equal(accounting.snapshot(false).uniquePhysicalCount, 2);
  accounting.retirePhysical(fakeBuf);
  assert.equal(accounting.snapshot(true).retiredBytes, 4096);
  accounting.destroyedPhysical(fakeBuf);
  accounting.destroyedPhysical(fakeBuf); // idempotent
  accounting.destroyedPhysical(fakeTex);
  assert.equal(accounting.snapshot(false).totalBytes, 0);
  assert.equal(accounting.snapshot(false).uniquePhysicalCount, 0);

  // 2. GpuVramGovernor arbitrary ceiling parameterization via RendererConfig
  const GIB = 1024 ** 3;
  const merged8g = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {
    vramGovernor: { budgetBytes: 8 * GIB }
  });
  assert.equal(merged8g.vramGovernor?.budgetBytes, 8 * GIB);
  const gov8g = new GpuVramGovernor(accounting, merged8g.vramGovernor);
  assert.equal(gov8g.budgetBytes, 8 * GIB);
  assert.ok(
    gov8g.softWatermarkBytes >= Math.floor(6.6 * GIB) && gov8g.softWatermarkBytes <= Math.ceil(6.8 * GIB),
    `Expected ~6.7 GiB watermark on 8 GiB tier, got ${gov8g.softWatermarkBytes}`
  );

  // 3. Card D4 single-heavy-event mutex for "vsm-invalidation"
  assert.deepEqual(arbitrateVsmInvalidationMutex(null, true, true), {
    nextHeavyEvent: "vsm-invalidation",
    deferInvalidation: false
  });
  assert.deepEqual(arbitrateVsmInvalidationMutex("vg-vt-upload", true, true), {
    nextHeavyEvent: "vg-vt-upload",
    deferInvalidation: true
  });
  assert.deepEqual(arbitrateVsmInvalidationMutex("bank-growth", true, false), {
    nextHeavyEvent: "bank-growth",
    deferInvalidation: false
  });
  assert.deepEqual(arbitrateVsmInvalidationMutex("pso-switch", false, true), {
    nextHeavyEvent: "pso-switch",
    deferInvalidation: false
  });
});
