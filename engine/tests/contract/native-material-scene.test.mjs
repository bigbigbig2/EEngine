import assert from "node:assert/strict";
import test from "node:test";
import { AppearanceProgramRegistry } from "../../.test-dist/gpu/AppearanceProgramRegistry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { lowerStandardAppearanceGraph } from "../../.test-dist/material/StandardAppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { encodeGpuTextureRef } from "../../.test-dist/gpu/GpuTextureRefAbi.js";
import { ChangeSignal, Signal } from "../../.test-dist/core/Signal.js";
import { Color } from "../../.test-dist/core/Color.js";
import { LinearModifier } from "../../.test-dist/material/LinearModifier.js";
import { fixtureImageSource } from "../oracle/texture-fixture.mjs";

globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2, VERTEX: 1 };
globalThis.GPUBufferUsage = { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4 };
const { GpuNativeMaterialScene } = await import("../../.test-dist/gpu/GpuNativeMaterialScene.js");
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("native scene query snapshot survives scene retirement until its final fence", async () => {
  const f = fixture();
  let textureReferences = 0;
  f.graphics.texture_residency.retainQuery = () => {
    textureReferences++;
    let valid = true;
    return {
      get valid() { return valid; },
      release() { if (valid) { valid = false; textureReferences--; } },
    };
  };
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(f.graphics, [{ materialSlot: 0, material,
    graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
    textureBindingSetId: 0, textureRefs: new Map(),
  }], () => [{ id: 0, generation: 1, textureBanks: [] }],
  new Map(), new Map(), upload, true, false);
  await scene.ready;
  assert.throws(() => scene.retainQuery(), /prepared or committed/);
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  const query = scene.retainQuery();
  assert.equal(query.isCurrent(f.command()), true);
  assert.equal(textureReferences, 1);
  const retired = f.command();
  scene.release(retired);
  retired.onFinished.send1(retired);
  await tick();
  assert.equal(query.valid, true);
  assert.equal(query.isCurrent(f.command()), false, "retention does not mean current scene truth");
  assert.ok(f.buffers.every((buffer) => !buffer.destroyed));
  assert.throws(() => scene.retainQuery(), /live scene/);
  await query.releaseAfter(Promise.resolve());
  assert.equal(textureReferences, 0);
  assert.equal(query.valid, false);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("query projection demand follows native candidate commit/abort and preserves custom numeric inputs", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  material.appearance_inputs.set("queryEmission", [2, 3, 4]);
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  graph.output("emissive", graph.input("queryEmission", 3, "dynamic"));
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(f.graphics, [{ materialSlot: 0, material,
    graph: compileAppearanceGraph(graph.build()), textureBindingSetId: 0, textureRefs: new Map(),
  }], () => [{ id: 0, generation: 1, textureBanks: [] }],
  new Map(), new Map(), upload, true, false);
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  assert.equal(scene.active.queryMaterials.length, 0);
  scene.setQueryProjectionEnabled(true);
  assert.equal(scene.canPrepareFrame(), false);
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const candidate = scene.candidate;
  const projected = candidate.queryMaterials[0];
  assert.deepEqual(Object.keys(projected.binding.program.outputs), ["baseColor", "emissive"]);
  const slot = projected.binding.program.inputs.findIndex((input) => input.name === "queryEmission");
  const offset = projected.binding.program.constants.length + 2 + slot * 4;
  assert.deepEqual([...projected.constants.subarray(offset, offset + 3)], [2, 3, 4]);
  const aborted = f.command();
  scene.prepareFrame(aborted);
  f.graphics.texture_residency.retainQuery = () => ({ valid: true, release() {} });
  assert.throws(() => scene.retainQuery(), /native frame command/);
  assert.throws(() => scene.retainQuery(f.command()), /native frame command/);
  const candidateLease = scene.retainQuery(aborted);
  assert.equal(candidateLease.revision, candidate.revision);
  assert.equal(candidateLease.isCurrent(aborted), true);
  assert.equal(candidateLease.isCurrent(f.command()), false);
  candidateLease.release();
  aborted.onAborted.send1(aborted);
  assert.equal(scene.active.queryMaterials.length, 0);
  assert.equal(scene.candidate, candidate);
  const commit = f.command();
  scene.prepareFrame(commit);
  commit.onFinished.send1(commit);
  assert.equal(scene.active.queryMaterials[0], projected);
  material.appearance_inputs.set("queryEmission", [7, 8, 9]);
  scene.canPrepareFrame();
  await tick();
  assert.deepEqual([...projected.constants.subarray(offset, offset + 3)], [2, 3, 4],
    "old query numeric data remains immutable");
  assert.deepEqual([...scene.candidate.queryMaterials[0].constants.subarray(offset, offset + 3)], [7, 8, 9]);
  scene.destroy();
  f.registry.destroy();
});

test("query camera semantics remain view dependent even under a geometry input domain", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  const graph = new AppearanceGraphBuilder();
  const camera = graph.input("cameraPosition", 3, "geometry");
  graph.output("baseColor", camera);
  graph.output("alpha", graph.swizzle(camera, [0]));
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(f.graphics, [{ materialSlot: 0, material,
    graph: compileAppearanceGraph(graph.build()), textureBindingSetId: 0, textureRefs: new Map(),
  }], () => [{ id: 0, generation: 1, textureBanks: [] }],
  new Map(), new Map(), upload, true, false);
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  scene.setQueryProjectionEnabled(true);
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.candidate.queryMaterials[0].viewDependent, true);
  assert.equal(scene.candidate.viewDependentCoverage, true);
  scene.destroy();
  f.registry.destroy();
});

test("initial native reflection output is ready without an off-to-on candidate rebuild", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [{
      materialSlot: 0, material,
      graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
      textureBindingSetId: 0, textureRefs: new Map(),
    }],
    () => [{ id: 0, generation: 1, textureBanks: [] }],
    new Map(), new Map(), upload, true, false, "base-coat",
  );
  try {
    await scene.ready;
    assert.equal(scene.reflectionProfile, "base-coat");
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    const active = scene.active;
    scene.setReflectionProfile("base-coat");
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.active, active);
    assert.equal(scene.candidate, null);
  } finally {
    scene.destroy();
    f.registry.destroy();
  }
});

test("Surface has no alpha evaluator while coverage-only edits remain atomic and versioned", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  material.appearance_inputs.set("opacity", [0.8]);
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  graph.output("alpha", graph.input("opacity", 1, "dynamic", { low: 0, high: 1 }));
  const set = { id: 0, generation: 1, textureBanks: [] };
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(graph.build()),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [set],
    new Map(),
    new Map(),
    upload,
    false,
    false
  );
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  let active = scene.active;
  assert.equal(scene.hasLit, true);
  const bound = scene.bindings[0];
  scene.setReflectionProfile("base-coat");
  assert.equal(scene.canPrepareFrame(), false);
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const reflectionCandidate = scene.candidate;
  assert.equal(scene.reflectionProfile, "base");
  assert.equal(reflectionCandidate.bindings[0], bound);
  assert.equal(reflectionCandidate.publication.entries[0].signature, active.publication.entries[0].signature);
  assert.equal(
    reflectionCandidate.publication.entries[0].valueRevision,
    active.publication.entries[0].valueRevision
  );
  const reflectionAbort = f.command();
  assert.equal(scene.prepareFrame(reflectionAbort), false, "profile alone cannot invalidate MASK/VSM");
  reflectionAbort.onAborted.send1(reflectionAbort);
  assert.equal(scene.active, active);
  scene.setReflectionProfile("off");
  scene.canPrepareFrame();
  await tick();
  const reflectionOff = f.command();
  scene.prepareFrame(reflectionOff);
  reflectionOff.onFinished.send1(reflectionOff);
  active = scene.active;
  assert.equal(bound.program.outputs.alpha, undefined);
  assert.equal(
    bound.program.inputs.some((input) => input.name === "opacity"),
    false
  );
  assert.deepEqual(Object.keys(bound.coverage.program.outputs), ["alpha"]);
  material.appearance_inputs.set("opacity", [0.2]);
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const changed = scene.candidate;
  assert.equal(changed.bindings[0], bound);
  assert.equal(changed.publication.entries[0].signature, active.publication.entries[0].signature);
  assert.notEqual(changed.publication.entries[0].valueRevision, active.publication.entries[0].valueRevision);
  const at = bound.coverage.program.constants.length + 2;
  assert.equal(new Float32Array(changed.publication.rasterConstants.bytes)[at], Math.fround(0.2));
  assert.equal(new Float32Array(active.publication.rasterConstants.bytes)[at], Math.fround(0.8));
  const aborted = f.command();
  scene.prepareFrame(aborted);
  aborted.onAborted.send1(aborted);
  assert.equal(scene.active, active);
  const retried = f.command();
  scene.prepareFrame(retried);
  retried.onFinished.send1(retried);
  assert.equal(scene.active, changed);
  scene.destroy();
  await tick();
  f.registry.destroy();
});
function fixture() {
  const buffers = [];
  const device = {
    lost: new Promise(() => {}),
    limits: {
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupStorageSize: 16384,
      maxBindGroups: 4,
      maxBindingsPerBindGroup: 1000,
      maxBufferSize: 1e8,
      maxStorageBufferBindingSize: 1e8,
      maxUniformBufferBindingSize: 65536,
      maxStorageBuffersPerShaderStage: 16,
      maxUniformBuffersPerShaderStage: 12,
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 4
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (value) => value,
    createPipelineLayout: (value) => value,
    createComputePipelineAsync: async () => ({}),
    createBuffer({ size }) {
      const buffer = {
        size,
        bytes: new ArrayBuffer(size),
        destroyed: false,
        getMappedRange() {
          return this.bytes;
        },
        unmap() {},
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(buffer);
      return buffer;
    }
  };
  const registry = new AppearanceProgramRegistry(device);
  const samplers = new Map();
  const graphics = {
    diagnosticExperiment: { nativeCostSlice: "G" },
    texture_residency: { onPublicationChanged: new Signal() },
    device,
    texture_residency_if_created: { publicationRevision: 1 },
    appearance_programs: registry,
    samplers: {
      obtain(descriptor) {
        const key = JSON.stringify(descriptor);
        if (!samplers.has(key)) samplers.set(key, { descriptor });
        return samplers.get(key);
      }
    },
    render_pipelines: { prepare: async () => ({}) }
  };
  const command = () => ({
    device,
    closed: false,
    gpuDone: Promise.resolve(),
    onBeforeFinish: new ChangeSignal(),
    onFinished: new ChangeSignal(),
    onAborted: new ChangeSignal()
  });
  return { device, registry, graphics, buffers, command };
}

test("stable native Scene keeps code/bindings; numeric edits remain atomic across abort and retry", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const graph = compileAppearanceGraph(lowerStandardAppearanceGraph(material, []));
  const upload = f.command();
  const set = { id: 0, generation: 1, textureBanks: [] };
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [{ materialSlot: 3, material, graph, textureBindingSetId: 0, textureRefs: new Map() }],
    () => [set],
    new Map(),
    new Map(),
    upload,
    false,
    false
  );
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  const active = scene.active;
  const bindings = scene.bindings[0];
  const initialAllocations = f.buffers.length;
  let snapshotCount = 0;
  const snapshot = scene.snapshot.bind(scene);
  scene.snapshot = (...args) => {
    snapshotCount++;
    return snapshot(...args);
  };
  for (let i = 0; i < 8; i++) {
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.bindings[0], bindings);
    assert.equal(scene.active, active);
  }
  assert.equal(f.buffers.length, initialAllocations);
  assert.equal(snapshotCount, 0, "stable admission must not walk materials or residency");
  material.diffuse_color.r = 0.25; // Direct field edit remains supported.
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const candidate = scene.candidate;
  assert.ok(candidate);
  assert.equal(snapshotCount, 1, "one direct edit builds one candidate; readiness polling is O(1)");
  assert.equal(candidate.bindings[0], bindings);
  assert.notDeepEqual(candidate.values[0], active.values[0]);
  assert.equal(scene.active, active);
  const abort = f.command();
  scene.prepareFrame(abort);
  abort.onAborted.send1(abort);
  assert.equal(scene.active, active);
  assert.equal(scene.canPrepareFrame(), true);
  assert.equal(scene.candidate, candidate);
  const retry = f.command();
  scene.prepareFrame(retry);
  retry.onFinished.send1(retry);
  assert.equal(scene.active, candidate);
  await tick();
  assert.ok(active.publication.data.destroyed);
  assert.equal(scene.canPrepareFrame(), true);
  assert.equal(scene.candidate, null);
  material.is_unlit = true;
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  assert.notEqual(scene.candidate.bindings[0], bindings);
  assert.deepEqual(Object.keys(scene.candidate.bindings[0].program.outputs), ["baseColor"]);
  assert.ok(scene.candidate.routes.every((route) => route.unlit));
  assert.equal(scene.hasLit, false, "lighting follows the candidate native code");
  const unlitAbort = f.command();
  scene.prepareFrame(unlitAbort);
  unlitAbort.onAborted.send1(unlitAbort);
  assert.equal(scene.active.hasLit, true, "abort preserves committed lighting demand");
  assert.equal(scene.hasLit, false, "retry still sees the pending candidate");
  const unlit = f.command();
  scene.prepareFrame(unlit);
  unlit.onFinished.send1(unlit);
  await tick();
  assert.equal(scene.active.hasLit, false);
  const previousResourceRevision = scene.active.publication.entries[0].valueRevision;
  set.generation++;
  f.graphics.texture_residency.onPublicationChanged.emit();
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  assert.notEqual(scene.candidate.bindings[0], bindings);
  assert.notEqual(scene.candidate.publication.entries[0].valueRevision, previousResourceRevision,
    "exact resource publication changes invalidate GI/history identity even with equal numeric values");
  const resources = f.command();
  scene.prepareFrame(resources);
  resources.onFinished.send1(resources);
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  assert.equal(scene.candidate, null);
  material.diffuse_color.r = NaN;
  assert.throws(() => scene.canPrepareFrame(), /finite|range/i);
  scene.destroy();
  assert.equal(scene.materialBindings.length, 0);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("binding reuse observes route values, physical bank identity, generation and live mip publication", async (t) => {
  const f = fixture();
  t.after(() => f.registry.destroy());
  const image = async (size) => {
    const inputs = [];
    for (let mip = size; mip >= 1; mip /= 2) {
      inputs.push({ width: mip, height: mip, rgba: new Uint8Array(mip * mip * 4).fill(255) });
    }
    const cold = await fixtureImageSource("color-rgba", inputs);
    t.after(() => { cold.source.close(); cold.preparation.dispose(); });
    return Texture.fromImageSource(cold.source);
  };
  const compile = (texture) => {
    const g = new AppearanceGraphBuilder();
    const uv = g.input("uv0", 2, "surface", undefined, "uv0");
    const sample = g.texture(snapshotAppearanceTexture(texture, "linear-rgb"), uv);
    g.output("baseColor", g.swizzle(sample, [0, 1, 2]));
    g.output("alpha", g.swizzle(sample, [3]));
    return compileAppearanceGraph(g.build());
  };
  const texture = await image(16);
  const graph = compile(texture);
  const refs = new Map([[texture, encodeGpuTextureRef(0, 1)]]);
  const publication = { slot: 2, generation: 1, revision: 1, currentRevision: 1, currentMinimumMip: 0 };
  const set = { id: 0, generation: 1, textureBanks: [{}], bankDescriptors: [{ segment: 1 }] };
  // Exercise the actual Scene binding owner without GPU publication: compare
  // independently changed inputs and generated route constants/resources.
  const scene = Object.assign(Object.create(GpuNativeMaterialScene.prototype), {
    graphics: f.graphics,
    products: null,
    materialBindings: [],
    mipRanges: new Map([[texture, [0, 4]]]),
    texturePublications: new Map([[texture, publication]])
  });
  const source = { graph, textureRefs: refs, material: new StandardMaterial() };
  const obtain = () => scene.obtainMaterialBindings(0, source, set);
  const first = obtain();
  assert.equal(obtain(), first);
  refs.set(texture, encodeGpuTextureRef(0, 2));
  const routed = obtain();
  assert.notEqual(routed, first);
  assert.notDeepEqual(routed.program.constants, first.program.constants);
  assert.equal(routed.program.key, first.program.key);
  set.textureBanks[0] = {};
  const bank = obtain();
  assert.equal(bank.entries[0].resource, set.textureBanks[0]);
  assert.notEqual(bank, routed);
  set.generation++;
  const generation = obtain();
  assert.notEqual(generation, bank);
  assert.notEqual(generation.program.resourceRevision, bank.program.resourceRevision);
  publication.currentRevision++;
  const revision = obtain();
  assert.notEqual(revision.program.resourceRevision, generation.program.resourceRevision);
  publication.currentMinimumMip = 2;
  assert.notEqual(obtain(), revision);
  scene.mipRanges.set(texture, [1, 4]);
  const mip = obtain();
  assert.equal(obtain(), mip);
  // Image sources are immutable. Resource edits publish a new texture/graph,
  // not a mutation of metadata on an already compiled source.
  const replacement = await image(32);
  source.graph = compile(replacement);
  source.textureRefs = new Map([[replacement, refs.get(texture)]]);
  scene.mipRanges.set(replacement, [1, 4]);
  scene.texturePublications.set(replacement, publication);
  const mipAsset = obtain();
  assert.equal(mipAsset.program.key, mip.program.key);
  assert.notDeepEqual(mipAsset.program.constants, mip.program.constants);
  assert.deepEqual(mipAsset.program.constants.slice(-2), [32, 32]);
  assert.deepEqual(mip.program.constants.slice(-2), [16, 16]);
  assert.equal(obtain(), mipAsset);
});

test("authored numeric edits publish changes, detach replaced values and preserve JSON", () => {
  const material = new StandardMaterial();
  let changes = 0;
  material.onChanged.add(() => {
    changes++;
  });
  material.roughness_factor = 0.3;
  material.roughness_factor = 0.3;
  assert.equal(changes, 1);
  material.diffuse_color.set(0.2, 0.3, 0.4, 0.8);
  assert.equal(changes, 2, "a vector edit publishes once");
  material.diffuse_color.r = 0.4;
  assert.equal(changes, 3);
  const old = material.diffuse_color;
  material.diffuse_color = new Color(0.5, 0.6, 0.7, 1);
  const afterReplace = changes;
  old.r = 0.1;
  assert.equal(changes, afterReplace);
  material.diffuse_color.g = 0.1;
  assert.equal(changes, afterReplace + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(material.diffuse_color)), { r: 0.5, g: 0.1, b: 0.7, a: 1 });
  material.ambient_factors = new LinearModifier(0.8, 0);
  const afterModifier = changes;
  material.ambient_factors.a = 0.5;
  assert.equal(changes, afterModifier + 1);
  material.appearance_inputs.set("phase", [0.25]);
  const afterInput = changes;
  material.appearance_inputs.get("phase")[0] = 0.75;
  assert.equal(material.appearance_inputs.get("phase")[0], 0.25);
  assert.equal(changes, afterInput, "returned copy cannot silently mutate a publication");
  material.appearance_inputs.set("phase", [0.75]);
  assert.equal(changes, afterInput + 1);
});
