import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { ComputePipelineCache, RenderPipelineCache } from "../../.test-dist/gpu/GPUDescriptorCaches.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  pipelineCompilationConcurrency
} from "../../.test-dist/gpu/PipelineCompilationQueue.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../.test-dist/gpu/PreparedPipeline.js";
import { GiSurfaceCache } from "../../.test-dist/render/gi/GiSurfaceCache.js";
import { SrcGiRuntime } from "../../.test-dist/render/gi/SrcGiRuntime.js";
import { OpaqueDeferredLightingPass } from "../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js";
import { BloomPass } from "../../.test-dist/render/passes/BloomPass.js";
import {
  buildFrameProgram,
  deriveFrameProgramPipelineDemand
} from "../../.test-dist/render/program/FrameProgram.js";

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
  QUERY_RESOLVE: 512
});

// Device compile credits follow the host CPU; every bound below uses the same policy.
const credits = pipelineCompilationConcurrency();

const descriptor = (entryPoint = "main") => ({
  label: entryPoint,
  layout: { bindGroupLayouts: [] },
  compute: { module: { code: "compute" }, entryPoint }
});
function fixture() {
  const jobs = [];
  let lose;
  const device = {
    lost: new Promise((resolve) => {
      lose = resolve;
    }),
    createComputePipeline() {
      throw new Error("Synchronous compile");
    },
    createComputePipelineAsync(d) {
      return enqueue(d);
    },
    createRenderPipelineAsync(d) {
      return enqueue(d);
    }
  };
  function enqueue(d) {
    return new Promise((resolve, reject) => jobs.push({ d, resolve, reject }));
  }
  const layouts = { obtainPipelineLayout: (d) => d },
    shaders = { obtain: (d) => d };
  return {
    device,
    jobs,
    lose,
    cache: new ComputePipelineCache(device, layouts, shaders),
    render: new RenderPipelineCache(device, layouts, shaders)
  };
}
test("compute exact preparation deduplicates, propagates failures and revokes old epochs", async () => {
  const f = fixture(),
    d = descriptor();
  const old = f.cache.prepare(d);
  assert.equal(f.cache.prepare(descriptor()), old);
  assert.equal(f.jobs.length, 1);
  assert.throws(() => f.cache.requirePrepared(d), /completed scene preparation/);
  f.cache.clear();
  const next = f.cache.prepare(d);
  f.jobs[0].resolve({});
  await assert.rejects(old, /revoked/);
  assert.equal(f.cache.prepare(d), next);
  await new Promise((resolve) => setImmediate(resolve));
  f.jobs[1].reject(new Error("compiler failure"));
  await assert.rejects(next, /compiler failure/);
  const retry = f.cache.prepare(d),
    pipeline = {};
  await new Promise((resolve) => setImmediate(resolve));
  f.jobs[2].resolve(pipeline);
  await retry;
  assert.equal(f.cache.requirePrepared(d), pipeline);
  assert.throws(() => f.cache.requirePrepared(descriptor("other")), /other/);
});
test("render, compute and material jobs share one bounded device compilation pool", async () => {
  const f = fixture(),
    queue = PipelineCompilationQueue.forDevice(f.device);
  const promises = Array.from({ length: 20 }, (_, i) => f.cache.prepare(descriptor(`stage${i}`)));
  promises.push(
    f.render.prepare({
      layout: { bindGroupLayouts: [] },
      vertex: { module: { code: "vs" }, entryPoint: "main" }
    })
  );
  promises.push(queue.run(() => f.device.createComputePipelineAsync({ label: "material" })));
  assert.equal(f.jobs.length, credits);
  assert.equal(queue.evidence().active, credits);
  assert.equal(queue.evidence().queued, 22 - credits);
  for (let i = 0; i < 22; i++) {
    f.jobs[i].resolve({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(queue.evidence().active <= credits);
  }
  await Promise.all(promises);
  assert.equal(queue.evidence().completed, 22);
});
test("material programs take priority over queued fixed-function work", async () => {
  const f = fixture(),
    queue = PipelineCompilationQueue.forDevice(f.device);
  const normal = Array.from({ length: credits + 2 }, (_, index) =>
    queue.run(
      () => f.device.createComputePipelineAsync({ label: `normal${index}` }),
      `normal${index}`
    )
  );
  const material = queue.run(
    () => f.device.createComputePipelineAsync({ label: "material" }),
    "material",
    PipelineCompilationPriority.Material
  );
  assert.equal(f.jobs.length, credits);
  f.jobs[0].resolve({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.jobs[credits].d.label, "material");
  for (let index = 0; index < credits + 3; index++) {
    f.jobs[index].resolve({});
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all([...normal, material]);
});
test("device loss rejects waiting work and late completed pipelines cannot republish", async () => {
  const f = fixture();
  const promises = Array.from({ length: 18 }, (_, i) => f.cache.prepare(descriptor(`lost${i}`)));
  const all = Promise.allSettled(promises);
  f.lose({ reason: "destroyed", message: "test" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.jobs.length, credits);
  const results = await all;
  assert.ok(results.every((result) => result.status === "rejected"));
  f.jobs.forEach((job) => job.resolve({}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => f.cache.requirePrepared(descriptor("lost0")), /completed scene preparation/);
});

test("owner preparation keeps the exact descriptor, retries failure and rejects a lost device", async () => {
  const f = fixture();
  const computeDescriptor = {
    label: "owner compute",
    layout: {},
    compute: { module: { getCompilationInfo: async () => ({ messages: [] }) }, entryPoint: "main" }
  };
  const renderDescriptor = { label: "owner render", layout: {}, vertex: { module: {}, entryPoint: "main" } };
  const preparedOwners = [];
  for (const [owner, d] of [
    [new PreparedComputePipeline(f.device, computeDescriptor), computeDescriptor],
    [new PreparedRenderPipeline(f.device, renderDescriptor), renderDescriptor]
  ]) {
    assert.throws(() => owner.requirePrepared(), /completed owner preparation/);
    await new Promise((resolve) => setImmediate(resolve));
    let index = f.jobs.length;
    const failed = owner.prepare();
    assert.equal(owner.prepare(), failed);
    assert.equal(f.jobs[index].d, d);
    f.jobs[index].reject(new Error("owner compile failure"));
    await assert.rejects(failed, /owner compile failure/);
    index = f.jobs.length;
    const ready = owner.prepare();
    await new Promise((resolve) => setImmediate(resolve));
    const pipeline = {};
    f.jobs[index].resolve(pipeline);
    await ready;
    assert.equal(owner.requirePrepared(), pipeline);
    await owner.prepare();
    assert.equal(f.jobs.length, index + 1);
    preparedOwners.push(owner);
  }
  const owner = new PreparedComputePipeline(f.device, computeDescriptor);
  f.lose({ reason: "destroyed", message: "owner test" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => owner.prepare(), /device lost/);
  assert.throws(() => owner.requirePrepared(), /device lost/);
  for (const prepared of preparedOwners) {
    assert.throws(() => prepared.prepare(), /device lost/);
    assert.throws(() => prepared.requirePrepared(), /device lost/);
  }
});

function createRecordingDevice(maxStorage = 16) {
  const labels = [];
  const noopBuf = { size: 65536, destroy() {} };
  const noopTex = { createView: () => ({}), destroy() {} };
  const device = {
    lost: new Promise(() => {}),
    features: new Set(),
    limits: {
      maxStorageBuffersPerShaderStage: maxStorage,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
      maxComputeWorkgroupsPerDimension: 65535,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupStorageSize: 16384
    },
    queue: { writeBuffer() {}, writeTexture() {}, onSubmittedWorkDone: async () => {} },
    createBuffer: (desc) => ({ label: desc?.label ?? "", size: desc?.size ?? 16, destroy() {} }),
    createTexture: (desc) => ({ label: desc?.label ?? "", createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createShaderModule: (desc) => ({ label: desc?.label ?? "", code: desc?.code ?? "" }),
    createComputePipeline() {
      throw new Error("Synchronous compile prohibited");
    },
    async createComputePipelineAsync(desc) {
      labels.push(desc.label ?? "");
      return {
        label: desc.label ?? "",
        getBindGroupLayout: () => ({})
      };
    }
  };
  return { device, labels, noopBuf, noopTex };
}

async function drainDeviceQueue(device) {
  const queue = PipelineCompilationQueue.forDevice(device);
  for (let i = 0; i < 64; i++) {
    await new Promise((r) => setImmediate(r));
    const ev = queue.evidence();
    if (ev.active === 0 && ev.queued === 0) {
      await new Promise((r) => setImmediate(r));
      const ev2 = queue.evidence();
      if (ev2.active === 0 && ev2.queued === 0) return;
    }
  }
}

test("R1.02: GiSurfaceCache compiles strictly the active world mode with zero legacy background twin and zero duplicate step_burst", async () => {
  // 1) CWBVH-8 split mode: zero update_trace, zero step_burst during cold start
  {
    const { device, labels } = createRecordingDevice(16);
    const cache = await GiSurfaceCache.create(device, undefined, true, { worldMode: "cwbvh8", sunVsm: true });
    await drainDeviceQueue(device);
    assert.ok(labels.some((l) => l.includes("gi_sc_split_shade")), "CWBVH-8 split shade must compile");
    assert.ok(!labels.some((l) => l.includes("gi_surface_cache_update_trace")), "Unreachable legacy SDF update_trace must not compile");
    assert.ok(!labels.some((l) => l.includes("step_burst")), "Discrete step_burst must not compile during cold start");
    assert.equal(cache.isReadyFor(true, true, true), true);
    // SDF ordinary mode shares core; no legacy update or burst PSO is compiled.
    assert.equal(cache.isReadyFor(true, false, true), true);
    await drainDeviceQueue(device);
    assert.equal(cache.isReadyFor(true, false, true), true);
    assert.equal(labels.filter((l) => l.includes("gi_surface_cache_update_trace")).length, 0);
    assert.equal(labels.filter((l) => l.includes("step_burst")).length, 0);
    await cache.retire();
  }
  // 2) Deferred mode (mega-scene): compiles only core/clamp/exactTrace until fine cut confirms SDF
  {
    const { device, labels } = createRecordingDevice(16);
    const cache = await GiSurfaceCache.create(device, undefined, true, { worldMode: "deferred", sunVsm: true });
    await drainDeviceQueue(device);
    assert.ok(!labels.some((l) => l.includes("gi_sc_split")), "Deferred mega-scene must not pre-compile split");
    assert.ok(!labels.some((l) => l.includes("gi_surface_cache_update_trace")), "Deferred mega-scene must not pre-compile legacy");
    cache.ensureWorldMode(true, false, true);
    await drainDeviceQueue(device);
    assert.equal(labels.filter((l) => l.includes("gi_surface_cache_update_trace")).length, 0);
    assert.ok(!labels.some((l) => l.includes("gi_sc_split")), "Confirmed SDF mega-scene must have zero unreachable split jobs");
    assert.equal(cache.isReadyFor(true, false, true), true);
    await cache.retire();
  }
});

test("R1.02: SrcGiRuntime compiles strictly the active environment mode and hot-switches cleanly without missing PSOs", async () => {
  const { device, labels } = createRecordingDevice(16);
  const probes = await SrcGiRuntime.create(device, undefined, { physical: true });
  await drainDeviceQueue(device);
  assert.ok(labels.includes("SRC-GI/placeProbes"), "SRC-GI placeProbes must compile");
  assert.ok(labels.includes("SRC-GI/traceC1") && labels.includes("SRC-GI/traceC2") && labels.includes("SRC-GI/traceC3"), "SRC-GI cascade trace PSOs must compile");
  assert.ok(labels.includes("SRC-GI/spatialProjectSh/phys"), "Active physical SH projection must compile");
  assert.ok(!labels.includes("SRC-GI/spatialProjectSh/auth"), "Inactive authored SH projection must not compile in cold start");
  assert.equal(probes.isReadyFor(true), true);
  // Hot-toggle to authored mode: isReadyFor returns false until authored SH compiles, then true
  assert.equal(probes.isReadyFor(false), false);
  await drainDeviceQueue(device);
  assert.equal(probes.isReadyFor(false), true);
  assert.equal(labels.filter((l) => l === "SRC-GI/spatialProjectSh/auth").length, 1);
  await probes.retire();
});

test("R1.02: BloomPass omits lens flare shaders while disabled and compiles them on hot-toggle", async () => {
  const { device, labels } = createRecordingDevice(16);
  const bloom = new BloomPass(device);
  await bloom.preparePipelines(false);
  assert.ok(!labels.some((l) => l.includes("lens feature") || l.includes("lens flare")), "Disabled lens flare must not compile");
  bloom.setLensFlare({ enabled: true });
  await drainDeviceQueue(device);
  assert.ok(labels.some((l) => l.includes("lens feature")), "Hot-toggling lens flare must compile lens feature");
  assert.ok(labels.some((l) => l.includes("lens flare")), "Hot-toggling lens flare must compile lens flare");
  bloom.destroy();
});

test("R1.02: OpaqueDeferredLightingPass compiles zero speculative opposite-flag Background env variants and exact MegaLightsV2/VBAO variants", async () => {
  const { device, labels } = createRecordingDevice(16);
  const pass = new OpaqueDeferredLightingPass(device);
  await pass.prepare(
    {
      physicalSun: true,
      sunShadows: true,
      clouds: false,
      globalIllumination: true,
      ambientOcclusion: "directional",
      reflections: "base-coat",
      localLights: true,
      localShadows: true,
      localContactShadows: false,
      hasCoat: true,
      hasTranslucency: false
    },
    {
      localLightCount: 1,
      localShadowCasters: false,
      hasShadowedRectAreaLights: true,
      hasUnshadowedRectAreaLights: false,
      hasPunctualLocalLights: false,
      activeShadowedRectAreaLightCount: 1,
      hasDirectionalLights: false,
      hasAmbientFill: true,
      aoMode: "directional"
    }
  );
  // Only the two needed env variants (GI=1 and GI=0 warmup) with active ambientFill=1 and sunShadows=1:
  const envLabels = labels.filter((l) => l.startsWith("Opaque deferred env-gi/"));
  assert.equal(envLabels.length, 4, `Expected exactly 2 env profiles x (main + wave spill), got: ${envLabels.join(", ")}`);
  assert.ok(envLabels.every((l) => l.includes("/1/1/0/") && l.includes("/1/0/0/0/0")), "No opposite sunShadows=0 background twins");
  // Exact VBAO 3:4:0 (directional), never 2:4:0
  assert.ok(labels.some((l) => l.includes("VBAO half-res (3:4:0)")));
  assert.ok(!labels.some((l) => l.includes("VBAO half-res (2:4:0)")));
  // Exact MegaLightsV2: ShadeLitStoch/1/1/0 (no punctual), ZERO DetDirect, ZERO LocalVsmStoch
  assert.ok(labels.some((l) => l.startsWith("Opaque deferred MegaLightsV2 ShadeLitStoch/1/1/0")));
  assert.ok(!labels.some((l) => l.includes("ShadeLitStoch/1/1/1")));
  assert.ok(!labels.some((l) => l.includes("MegaLightsV2 DetDirect")));
  assert.ok(!labels.some((l) => l.includes("LocalVsmStoch")));
  // Direct shadowed punctual lights with hasLocalContactShadows=false: zero local/1/1 and zero local/0/0 speculative fallback
  const directLabelsStart = labels.length;
  await pass.prepare(
    {
      physicalSun: true,
      sunShadows: true,
      clouds: false,
      globalIllumination: false,
      ambientOcclusion: "off",
      reflections: "off",
      localLights: true,
      localShadows: true,
      localContactShadows: true,
      hasCoat: false,
      hasTranslucency: false
    },
    {
      localLightCount: 2,
      localShadowCasters: true,
      hasLocalContactShadows: false,
      hasShadowedRectAreaLights: false,
      hasUnshadowedRectAreaLights: false,
      hasPunctualLocalLights: true,
      hasDirectionalLights: false,
      hasAmbientFill: false
    }
  );
  const directLabels = labels.slice(directLabelsStart);
  assert.ok(!directLabels.some((l) => l.startsWith("Opaque deferred local/1/1/")), "Disabled localContactShadows must not compile");
  assert.ok(!directLabels.some((l) => l.startsWith("Opaque deferred local/0/0/")), "Unshadowed fallback must not compile when localShadows=true");
  pass.destroy();
});

test("R1.02: FrameProgram deriveFrameProgramPipelineDemand matches active consumed stages", () => {
  const empty = buildFrameProgram({
    kind: "empty",
    intent: "present",
    viewFamily: "main",
    outputWidth: 1280,
    outputHeight: 720,
    outputFormat: "bgra8unorm",
    capabilityProfile: "core"
  });
  const emptyDemand = deriveFrameProgramPipelineDemand(empty);
  assert.equal(emptyDemand.globalIllumination, false);
  assert.equal(emptyDemand.reflections, false);
  assert.equal(emptyDemand.bloom, false);

  const scene = buildFrameProgram({
    kind: "scene",
    intent: "present",
    viewFamily: "main",
    outputWidth: 1920,
    outputHeight: 1080,
    internalWidth: 1286,
    internalHeight: 724,
    outputFormat: "bgra8unorm",
    capabilityProfile: "core",
    virtualGeometry: true,
    virtualBankCount: 1,
    previousHzb: true,
    currentHzbLateRecheck: false,
    activeSets: [0],
    hasLit: true,
    hasOpaqueLit: true,
    hasSunShadow: true,
    localShadows: false,
    globalIllumination: "performance",
    reflectionProfile: "base-coat",
    aoProfile: "directional",
    shadowProfile: "vsm-directional-high",
    physicalEnvironment: true,
    environmentSource: "physical",
    fog: true,
    clouds: false,
    bloomEnabled: true,
    lensFlareEnabled: false
  });
  const sceneDemand = deriveFrameProgramPipelineDemand(scene);
  assert.equal(sceneDemand.globalIllumination, true);
  assert.equal(sceneDemand.reflections, true);
  assert.equal(sceneDemand.sunShadow, true);
  assert.equal(sceneDemand.localVsm, false);
  assert.equal(sceneDemand.froxelFog, true);
  assert.equal(sceneDemand.clouds, false);
  assert.equal(sceneDemand.bloom, true);
  assert.equal(sceneDemand.lensFlare, false);
});
