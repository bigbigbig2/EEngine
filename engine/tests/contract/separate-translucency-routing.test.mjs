import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { AppearanceProgramRegistry } from "../../.test-dist/gpu/AppearanceProgramRegistry.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativeSurfaceMaterialGraph } from "../../.test-dist/shaders/native/native_surface.js";
import {
  NATIVE_SEPARATE_TRANSLUCENCY_TARGETS,
  nativeTransparencyDescriptor
} from "../../.test-dist/shaders/native/native_transparency.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";

globalThis.GPUBufferUsage = { STORAGE: 128 };

test("StandardMaterial.transparency_order defaults to separate and triggers structure change on toggle", () => {
  const m = new StandardMaterial();
  assert.equal(m.transparency_order, "separate");
  const m2 = new StandardMaterial();
  assert.equal(m.equals(m2), true);
  assert.equal(m.hash(), m2.hash());

  let structureChanges = 0;
  m.onStructureChanged.add(() => {
    structureChanges++;
  });
  m.transparency_order = "oit";
  assert.equal(structureChanges, 1);
  assert.equal(m.equals(m2), false);
  assert.notEqual(m.hash(), m2.hash());
});

test("Separate translucency compiles 1 Core rgba16float descriptor with front/back culling without float32-blendable", async () => {
  const cullModesCompiled = [];
  const device = {
    features: new Set(), // Deliberately NO float32-blendable!
    lost: new Promise(() => {}),
    limits: {
      maxBufferSize: 1e7,
      maxStorageBufferBindingSize: 1e7,
      maxUniformBufferBindingSize: 65536,
      maxBindGroups: 4,
      maxBindingsPerBindGroup: 1000,
      maxStorageBuffersPerShaderStage: 8,
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
      maxUniformBuffersPerShaderStage: 12,
      maxColorAttachments: 8,
      maxColorAttachmentBytesPerSample: 32
    },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (d) => d,
    createPipelineLayout: (d) => d,
    createRenderPipelineAsync: async (desc) => {
      cullModesCompiled.push(desc.primitive.cullMode);
      return { cullMode: desc.primitive.cullMode };
    },
    createBuffer({ size }) {
      const bytes = new ArrayBuffer(size);
      return {
        size,
        getMappedRange: () => bytes,
        unmap() {},
        destroy() {}
      };
    }
  };

  const graph = new AppearanceGraphBuilder();
  graph.output("alpha", graph.parameter("alpha", 0.35));
  graph.output("baseColor", graph.constant([0.7, 0.85, 0.95]));
  const compiled = compileAppearanceGraph(graph.build());
  const program = lowerNativeMaterial(nativeSurfaceMaterialGraph(compiled, false, true));

  const sepDesc = nativeTransparencyDescriptor(program, [], {
    unlit: false,
    physical: true,
    vsmFilter: "stable-pcf",
    layers: "separate",
    clouds: false,
    fog: false
  });
  assert.deepEqual(sepDesc.cullModes, ["back", "front"]);
  assert.deepEqual(sepDesc.targets, NATIVE_SEPARATE_TRANSLUCENCY_TARGETS);
  assert.match(sepDesc.source, /separate_translucency_direct\(/);
  // R3.01: every Rect is a real local-light tuple; the rank-dependent second
  // macro-fill integrator and its binding must not survive the transparent route.
  assert.doesNotMatch(sepDesc.source, /eval_ambient_fill_lighting\(|var<uniform> ambient_fill/);
  assert.match(sepDesc.source, /native_local_accumulate\(/);
  assert.match(sepDesc.source, /authored_rect_sample_incident\(/);

  // Core preflight must pass without float32-blendable for separate translucency.
  const registry = new AppearanceProgramRegistry(device);
  const pub = new GpuNativeMaterialPublication(device, registry, [
    {
      materialSlot: 0,
      bindingSet: 0,
      program,
      forward: {
        order: "separate",
        descriptor: sepDesc,
        materialEntries: [],
        unlit: false
      }
    }
  ]);
  await pub.ready;
  assert.equal(pub.hasOitRoutes, false);
  assert.equal(pub.hasSeparateTranslucencyRoutes, true);
  assert.equal(pub.transparentRoutes.length, 1);
  // Only 2 pipelines (back + front) compiled — zero OIT insert/temporal pipelines!
  assert.deepEqual(cullModesCompiled, ["back", "front"]);

  // Meanwhile FP32 OIT descriptor MUST still be rejected without float32-blendable!
  const oitDesc = nativeTransparencyDescriptor(program, [], {
    unlit: true,
    physical: false,
    vsmFilter: "stable-pcf",
    layers: "shade"
  });
  assert.throws(() => registry.preflightRender(oitDesc), /FP32/);
  pub.abort();
});
