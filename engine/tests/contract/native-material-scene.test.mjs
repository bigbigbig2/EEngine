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
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { fixtureImageSource } from "../oracle/texture-fixture.mjs";

globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2, VERTEX: 1 };
globalThis.GPUBufferUsage = { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4 };
const { GpuNativeMaterialScene } = await import("../../.test-dist/gpu/GpuNativeMaterialScene.js");
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("native GI snapshot survives scene retirement until its final fence", async () => {
  const f = fixture();
  let textureReferences = 0;
  f.graphics.texture_residency.retainQuery = () => {
    textureReferences++;
    let valid = true;
    return {
      get valid() {
        return valid;
      },
      release() {
        if (valid) {
          valid = false;
          textureReferences--;
        }
      }
    };
  };
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off",
    true
  );
  await scene.ready;
  assert.throws(() => scene.retainGi(f.command()), /prepared or committed/);
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  const query = scene.retainGi(f.command());
  assert.equal(query.isCurrent(f.command()), true);
  assert.equal(textureReferences, 1);
  const retired = f.command();
  scene.release(retired);
  retired.onFinished.send1(retired);
  await tick();
  assert.equal(query.valid, true);
  assert.equal(query.isCurrent(f.command()), false);
  assert.ok(f.buffers.every((buffer) => !buffer.destroyed));
  assert.throws(() => scene.retainGi(f.command()), /live scene/);
  await query.releaseAfter(Promise.resolve());
  assert.equal(textureReferences, 0);
  assert.equal(query.valid, false);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("GI projection uses exact prepared values across late edits, abort and retry", async () => {
  const f = fixture();
  f.graphics.texture_residency.retainQuery = () => ({ valid: true, release() {} });
  const material = new StandardMaterial();
  material.appearance_inputs.set("diffuse", [0.2, 0.3, 0.4]);
  material.appearance_inputs.set("ignoredEmission", [2, 3, 4]);
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("diffuse", 3, "dynamic"));
  graph.output("emissive", graph.input("ignoredEmission", 3, "dynamic"));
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
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off"
  );
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  assert.equal(scene.active.giMaterials.length, 0);
  scene.setSurfelGiEnabled(true);
  scene.setSurfaceGiEnabled(true);
  assert.equal(scene.canPrepareFrame(), false);
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const candidate = scene.candidate;
  const projected = candidate.giMaterials[0];
  const surfaceProjected = candidate.surfaceGiMaterials[0];
  assert.ok(surfaceProjected.binding.program.outputs.emissive !== undefined);
  assert.ok(surfaceProjected.binding.program.inputs.some(input=>input.name==="ignoredEmission"));
  assert.deepEqual(Object.keys(projected.binding.program.outputs), ["baseColor"]);
  assert.equal(
    projected.binding.program.inputs.some((input) => input.name === "ignoredEmission"),
    false
  );
  const slot = projected.binding.program.inputs.findIndex((input) => input.name === "diffuse");
  const offset = projected.binding.program.constants.length + slot * 4;
  const expected = [0.2, 0.3, 0.4].map(Math.fround);
  assert.deepEqual([...projected.constants.subarray(offset, offset + 3)], expected);
  const aborted = f.command();
  scene.prepareFrame(aborted);
  assert.throws(() => scene.retainGi(f.command()), /native frame command/);
  material.appearance_inputs.set("diffuse", [0.7, 0.8, 0.9]);
  const lease = scene.retainGi(aborted);
  const surfaceLease = scene.retainGi(aborted,true);
  assert.equal(surfaceLease.materials[0],surfaceProjected,"V3 captures emissive in the immutable native publication");
  surfaceLease.release();
  assert.equal(lease.materials[0], projected, "late authored edits cannot contaminate a selected snapshot");
  assert.equal(lease.isCurrent(aborted), true);
  assert.equal(lease.isCurrent(f.command()), false);
  lease.release();
  aborted.onAborted.send1(aborted);
  assert.equal(scene.active.giMaterials.length, 0);
  scene.canPrepareFrame();
  await tick();
  const replacement = scene.candidate;
  assert.deepEqual([...projected.constants.subarray(offset, offset + 3)], expected);
  assert.deepEqual(
    [...replacement.giMaterials[0].constants.subarray(offset, offset + 3)],
    [0.7, 0.8, 0.9].map(Math.fround)
  );
  const commit = f.command();
  scene.prepareFrame(commit);
  commit.onFinished.send1(commit);
  assert.equal(scene.active, replacement);
  const retained = scene.retainGi(f.command());
  const plan = planWorldRayMaterials(retained.materials);
  assert.match(plan.source, /native_material_constant\(base,/);
  retained.release();
  scene.destroy();
  f.registry.destroy();
});

test("view-dependent coverage remains raster truth but is explicitly rejected by world GI", async () => {
  const f = fixture();
  f.graphics.texture_residency.retainQuery = () => ({ valid: true, release() {} });
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  const graph = new AppearanceGraphBuilder();
  const camera = graph.input("cameraPosition", 3, "geometry");
  graph.output("baseColor", camera);
  graph.output("alpha", graph.swizzle(camera, [0]));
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
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off",
    true
  );
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  assert.equal(scene.viewDependentCoverage, true);
  const lease = scene.retainGi(f.command());
  assert.throws(() => planWorldRayMaterials(lease.materials), /cameraPosition.*explicit hit semantic/);
  lease.release();
  scene.destroy();
  f.registry.destroy();
});

test("initial native reflection output is ready without an off-to-on candidate rebuild", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  material.clearcoat_factor = 0.5;
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "base-coat"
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
  const set = { id: 0, generation: 1, textureBanks: [], bankDescriptors: [] };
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
    "off"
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
    features: new Set(),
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
    foliage: { sampling: "stratified", historyProtection: true },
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

test("bootstrap defers shadow dependencies and publishes full quality only after submit", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off",
    false,
    false,
    "stable-pcf",
    "off",
    false,
    undefined,
    true
  );
  try {
    await scene.ready;
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    const initial = scene.publication;
    assert.match(initial.descriptor(0).source, /native_physical_sun.sun_irradiance/);
    assert.equal(initial.descriptor(0).opaqueDirectional, undefined);
    assert.equal(scene.reflectionProfile, "off");
    const failedPreparation = new Error("raster pipeline preparation failed");
    const prepareRasterPrograms = scene.prepareRasterPrograms.bind(scene);
    scene.prepareRasterPrograms = async () => {
      throw failedPreparation;
    };
    await scene.beginFullUpgrade();
    assert.equal(scene.fullUpgradeError, failedPreparation);
    assert.equal(scene.evidence().stagingBytes, 0);
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.publication, initial);
    scene.prepareRasterPrograms = prepareRasterPrograms;
    scene.retryPreparation();
    const upgrade = scene.beginFullUpgrade();
    assert.ok(upgrade);
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.publication, initial);
    await upgrade;
    assert.equal(scene.canPrepareFrame(false), true);
    assert.equal(scene.publication, initial, "complete effects must admit before the full snapshot becomes visible");
    assert.equal(scene.canPrepareFrame(), true);
    assert.notEqual(scene.publication, initial);
    assert.doesNotMatch(scene.publication.descriptor(0).source, /BOOTSTRAP_RECIPROCAL_PI/);
    const aborted = f.command();
    scene.prepareFrame(aborted);
    aborted.onAborted.send1(aborted);
    assert.equal(scene.committedBootstrapShading, true);
    const submitted = f.command();
    scene.prepareFrame(submitted);
    submitted.onFinished.send1(submitted);
    assert.equal(scene.committedBootstrapShading, false);
    await tick();
    assert.equal(initial.allocatedBytes, 0);
  } finally {
    scene.destroy();
    f.registry.destroy();
  }
});

test("bootstrap upgrade discards edits during compilation and releases pending resources on destroy", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off",
    false,
    false,
    "stable-pcf",
    "off",
    false,
    undefined,
    true
  );
  try {
    await scene.ready;
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    for (const action of ["edit", "destroy"]) {
      let releaseCompile;
      const held = new Promise((resolve) => {
        releaseCompile = resolve;
      });
      let entered;
      const compiling = new Promise((resolve) => {
        entered = resolve;
      });
      scene.prepareRasterPrograms = async () => {
        entered();
        await held;
      };
      const pending = scene.beginFullUpgrade();
      await compiling;
      const candidate = scene.upgrade;
      assert.ok(candidate);
      assert.ok(scene.evidence().stagingBytes > 0);
      if (action === "edit") material.diffuse_color.r = 0.25;
      else scene.destroy();
      releaseCompile();
      await pending;
      assert.equal(candidate.publication.allocatedBytes, 0);
      assert.equal(scene.upgrade, null);
      if (action === "edit") {
        assert.equal(scene.canPrepareFrame(), true);
        assert.equal(scene.committedBootstrapShading, true);
      }
    }
    assert.equal(scene.evidence().allocatedBytes, 0);
  } finally {
    scene.destroy();
    f.registry.destroy();
  }
});

test("startup scene keeps post-upgrade material refresh asynchronous and atomic", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [
      {
        materialSlot: 0,
        material,
        graph: compileAppearanceGraph(lowerStandardAppearanceGraph(material, [])),
        textureBindingSetId: 0,
        textureRefs: new Map()
      }
    ],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    true,
    "off",
    false,
    false,
    "stable-pcf",
    "off",
    false,
    undefined,
    true
  );
  try {
    await scene.ready;
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    await scene.beginFullUpgrade();
    assert.equal(scene.canPrepareFrame(), true);
    const full = f.command();
    scene.prepareFrame(full);
    full.onFinished.send1(full);
    const active = scene.active;
    material.diffuse_color.r = 0.3;
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.candidate, null);
    const refresh = scene.refresh;
    assert.ok(refresh);
    assert.equal(scene.canPrepareFrame(), true);
    await refresh;
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.active, active);
    assert.notDeepEqual(scene.candidate.values[0], active.values[0]);
    const submitted = f.command();
    scene.prepareFrame(submitted);
    submitted.onFinished.send1(submitted);
    assert.notEqual(scene.active, active);
    const current = scene.active;
    material.diffuse_color.r = 0.5;
    scene.canPrepareFrame();
    const cancelled = scene.refresh;
    scene.destroy();
    await cancelled;
    assert.equal(scene.evidence().allocatedBytes, 0);
    assert.equal(current.publication.allocatedBytes, 0);
  } finally {
    scene.destroy();
    f.registry.destroy();
  }
});

test("stable native Scene keeps code/bindings; numeric edits remain atomic across abort and retry", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const graph = compileAppearanceGraph(lowerStandardAppearanceGraph(material, []));
  const upload = f.command();
  const set = { id: 0, generation: 1, textureBanks: [], bankDescriptors: [] };
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [{ materialSlot: 3, material, graph, textureBindingSetId: 0, textureRefs: new Map() }],
    () => [set],
    new Map(),
    new Map(),
    upload,
    false,
    "off"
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
  assert.equal(scene.candidate, null);
  assert.equal(scene.hasLit, true, "old world retains its captured structural material profile");
  const replacementUpload = f.command();
  const replacement = new GpuNativeMaterialScene(
    f.graphics,
    [{ materialSlot: 3, material, graph, textureBindingSetId: 0, textureRefs: new Map() }],
    () => [set],
    new Map(),
    new Map(),
    replacementUpload,
    false,
    "off"
  );
  await replacement.ready;
  replacementUpload.onBeforeFinish.send1(replacementUpload);
  replacementUpload.onFinished.send1(replacementUpload);
  assert.equal(replacement.hasLit, false, "new world owns the new unlit profile");
  assert.deepEqual(Object.keys(replacement.bindings[0].program.outputs), ["baseColor"]);
  assert.equal(scene.hasLit, true);
  replacement.destroy();
  const previousResourceRevision = scene.active.publication.entries[0].valueRevision;
  set.generation++;
  f.graphics.texture_residency.onPublicationChanged.emit();
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  assert.equal(
    scene.candidate,
    null,
    "texture-free materials have no dependency on unrelated bank publication"
  );
  assert.equal(scene.active.bindings[0], bindings);
  assert.equal(
    scene.active.publication.entries[0].valueRevision,
    previousResourceRevision,
    "unused texture-bank generations do not change the actual material resource identity"
  );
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
      const rgba = new Uint8Array(mip * mip * 4).fill(255);
      // White is folded to a constant by the cooker and cannot test routing.
      for (let pixel = 0; pixel < mip * mip; pixel++) rgba[pixel * 4] = pixel % 2 ? 63 : 127;
      inputs.push({ width: mip, height: mip, rgba });
    }
    const cold = await fixtureImageSource("color-rgba", inputs);
    t.after(() => {
      cold.source.close();
      cold.preparation.dispose();
    });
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
    materialProfiles: [{ unlit: false, masked: false, emissive: false }],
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

test("VSM filter profile publishes native code atomically and reuses cached mode programs", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  const graph = compileAppearanceGraph(lowerStandardAppearanceGraph(material, []));
  const upload = f.command();
  const scene = new GpuNativeMaterialScene(
    f.graphics,
    [{ materialSlot: 0, material, graph, textureBindingSetId: 0, textureRefs: new Map() }],
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    false,
    "off"
  );
  try {
    await scene.ready;
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    const initial = scene.active;
    const key = initial.publication.descriptor(0).source;
    checkMode(key, "stable-pcf");
    scene.setVsmFilterProfile("point");
    assert.equal(scene.canPrepareFrame(), false);
    await tick();
    assert.equal(scene.canPrepareFrame(), true);
    const candidate = scene.candidate;
    assert.notEqual(candidate.publication.descriptor(0).source, key);
    checkMode(candidate.publication.descriptor(0).source, "point");
    const abort = f.command();
    scene.prepareFrame(abort);
    abort.onAborted.send2(abort, new Error("abort"));
    assert.equal(scene.active, initial);
    assert.equal(scene.candidate, candidate);
    const retry = f.command();
    scene.prepareFrame(retry);
    retry.onFinished.send1(retry);
    assert.equal(scene.active, candidate);
    scene.setVsmFilterProfile("stable-pcf");
    assert.equal(scene.canPrepareFrame(), false);
    await tick();
    assert.equal(scene.canPrepareFrame(), true);
    assert.equal(scene.candidate.publication.descriptor(0).source, key);
    scene.setVsmFilterProfile("soft-pcss");
    assert.equal(scene.canPrepareFrame(), false);
    await tick();
    assert.equal(scene.canPrepareFrame(), true);
    checkMode(scene.candidate.publication.descriptor(0).source, "soft-pcss");
  } finally {
    scene.destroy();
    f.registry.destroy();
  }
  function checkMode(source, mode) {
    const begin = source.indexOf("fn vsm_sample_query("),
      end = source.indexOf("var<private> vsm_visibility_qualified", begin);
    const body = source.slice(begin, end);
    assert(!body.includes("vsm_constants.control.z"));
    assert.equal(body.includes("vsm_search_for_blockers"), mode === "soft-pcss");
    assert.equal(body.includes("vsm_sample_point("), mode === "point");
  }
});

test("new world reuses immutable material work but owns independent values and GPU lifetime", async () => {
  const f = fixture();
  const a = new StandardMaterial(),
    b = new StandardMaterial();
  const graph = compileAppearanceGraph(lowerStandardAppearanceGraph(a, []));
  const set = { id: 0, generation: 1, textureBanks: [], bankDescriptors: [] };
  const source = (material, materialSlot) => ({
    materialSlot,
    material,
    graph,
    textureBindingSetId: 0,
    textureRefs: new Map()
  });
  const create = async (sources, previous) => {
    const upload = f.command();
    const owner = new GpuNativeMaterialScene(
      f.graphics,
      sources,
      () => [set],
      new Map(),
      new Map(),
      upload,
      false,
      "off",
      false,
      true,
      "stable-pcf",
      "scalar",
      false,
      previous
    );
    await owner.ready;
    upload.onBeforeFinish.send1(upload);
    upload.onFinished.send1(upload);
    return owner;
  };
  const first = await create([source(a, 3)]);
  const before = first.active.values[0].slice();
  // Numeric changes and unrelated texture-directory generations must not erase
  // valid CPU code/resource work, or mutate the old consumer's frozen values.
  a.diffuse_color.r = 0.125;
  set.generation++;
  const second = await create([source(b, 7), source(a, 9)], first);
  assert.equal(second.bindings[1], first.bindings[0]);
  assert.equal(second.preparationEvidence().bindingReuses, 1);
  assert.ok(second.preparationEvidence().descriptorReuses >= 1);
  assert.deepEqual(first.active.values[0], before);
  assert.notDeepEqual(second.active.values[1], before);
  assert.notEqual(second.active.publication.data, first.active.publication.data);
  first.destroy();
  assert.equal(second.active.publication.data.destroyed, false);
  assert.equal(second.canPrepareFrame(), true);
  second.destroy();
});

test("hashed coverage parameters publish atomically across abort/retry and retain query domain", async () => {
  const f = fixture();
  const material = new StandardMaterial();
  material.transparency_mode = 1;
  material.alpha_method = "hashed";
  material.alpha_hash_domain = [1, 2, 3, 0.25];
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  graph.output("alpha", graph.constant(0.25));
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
    () => [{ id: 0, generation: 1, textureBanks: [], bankDescriptors: [] }],
    new Map(),
    new Map(),
    upload,
    false,
    "off",
    true
  );
  await scene.ready;
  upload.onBeforeFinish.send1(upload);
  upload.onFinished.send1(upload);
  const active = scene.active;
  assert.equal(active.publication.rasterClasses[1].hashed, true);
  assert.equal(
    active.values[0][active.bindings[0].program.constants.length + 1] & 4,
    4,
    "Surface receives hashed coverage classification through ordinary numeric publication"
  );
  const original = new Float32Array(active.publication.rasterConstants.bytes);
  assert.deepEqual([...original.slice(-5)], [Math.fround(0.3), 1, 2, 3, 0.25]);
  material.alpha_hash_scale = 0.5;
  material.alpha_hash_max_lod = 6;
  scene.canPrepareFrame();
  await tick();
  assert.equal(scene.canPrepareFrame(), true);
  const candidate = scene.candidate;
  assert.deepEqual(
    [...new Float32Array(candidate.publication.rasterConstants.bytes).slice(-5)],
    [0.5, 1, 2, 3, 0.25]
  );
  assert.notEqual(
    candidate.publication.entries[0].valueRevision,
    active.publication.entries[0].valueRevision
  );
  assert.equal(candidate.giMaterials[0].alphaHash.maxLod, 6);
  assert.equal(active.giMaterials[0].alphaHash.maxLod, 32, "old query snapshot keeps its sampling ceiling");
  const abort = f.command();
  assert.equal(scene.prepareFrame(abort), true, "scale change damages VSM coverage");
  abort.onAborted.send1(abort);
  assert.equal(scene.active, active);
  assert.deepEqual([...original.slice(-5)], [Math.fround(0.3), 1, 2, 3, 0.25]);
  const retry = f.command();
  scene.prepareFrame(retry);
  retry.onFinished.send1(retry);
  assert.equal(scene.active, candidate);
  const ray = planWorldRayMaterials(candidate.giMaterials);
  assert.equal(ray.directory[3], 7);
  assert.deepEqual([...ray.constants.slice(-4)], [1, 2, 3, 0.25]);
  scene.destroy();
  await tick();
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});
