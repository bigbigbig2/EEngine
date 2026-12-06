import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { AppearanceProgramRegistry } from "../../.test-dist/gpu/AppearanceProgramRegistry.js";
import { PipelineCompilationQueue } from "../../.test-dist/gpu/PipelineCompilationQueue.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativeSurfaceMaterialGraph } from "../../.test-dist/shaders/native/native_surface.js";
import { nativeTransparencyDescriptor } from "../../.test-dist/shaders/native/native_transparency.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { transparentActivationSource } from "../../.test-dist/gpu/GpuModelResidency.js";
import { buildFrameProgram } from "../../.test-dist/render/program/FrameProgram.js";
import { environmentResolveWgsl } from "../../.test-dist/render/passes/EnvironmentResolvePass.js";

globalThis.GPUBufferUsage = { STORAGE: 128 };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { resolve, reject, promise };
};
function fixture() {
  const loss = deferred(),
    compiles = [],
    buffers = [];
  const device = {
    features: new Set(["float32-blendable"]),
    lost: loss.promise,
    limits: {
      maxBufferSize: 1e7,
      maxStorageBufferBindingSize: 1e7,
      maxUniformBufferBindingSize: 65536,
      maxBindGroups: 4,
      maxBindingsPerBindGroup: 1000,
      maxStorageBuffersPerShaderStage: 16,
      maxSampledTexturesPerShaderStage: 19,
      maxSamplersPerShaderStage: 16,
      maxUniformBuffersPerShaderStage: 12,
      maxColorAttachments: 8,
      maxColorAttachmentBytesPerSample: 32,
    },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (d) => d,
    createPipelineLayout: (d) => d,
    createRenderPipelineAsync: () => {
      const job = deferred();
      compiles.push(job);
      return job.promise;
    },
    createBuffer({ size }) {
      const bytes = new ArrayBuffer(size);
      const buffer = {
        size,
        bytes,
        destroyed: false,
        getMappedRange: () => bytes,
        unmap() {},
        destroy() {
          this.destroyed = true;
        },
      };
      buffers.push(buffer);
      return buffer;
    },
  };
  const graph = new AppearanceGraphBuilder();
  graph.output("alpha", graph.parameter("alpha", 0.5));
  graph.output("baseColor", graph.constant([0.5, 0.2, 0.1]));
  const compiled = compileAppearanceGraph(graph.build());
  const program = lowerNativeMaterial(nativeSurfaceMaterialGraph(compiled, true, true));
  const descriptor = nativeTransparencyDescriptor(program, [], {
    unlit: true,
    physical: false,
    productGeometry: false,
    vsmFilter: "stable-pcf",
    layers: "shade",
  });
  const registry = new AppearanceProgramRegistry(device);
  const source = {
    materialSlot: 0,
    bindingSet: 0,
    program,
    forward: {
      descriptor,
      insertion: nativeTransparencyDescriptor(program, [], {
        unlit: true,
        physical: false,
        productGeometry: false,
        vsmFilter: "stable-pcf",
        layers: "insert",
      }),
      temporal: nativeTransparencyDescriptor(program, [], {
        unlit: true,
        physical: false,
        vsmFilter: "stable-pcf",
        layers: "temporal",
      }),
      materialEntries: [],
      unlit: true,
    },
  };
  return { device, compiles, buffers, registry, source, loss, compiled };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
// The device queue admits a bounded set of compile jobs. Complete every required
// variant while retaining the atomicity assertions between publication stages.
async function completeCompiles(f, start = 0, fail = -1, message = "compile failed") {
  for (let index = start; index < start + 6; index++) {
    for (let attempt = 0; f.compiles.length <= index && attempt < 100; attempt++) await tick();
    if (fail >= 0 && index > fail && !f.compiles[index]) return;
    assert.ok(f.compiles[index], `missing required pipeline variant ${index}`);
    if (index === fail) f.compiles[index].reject(new Error(message));
    else f.compiles[index].resolve({});
    await tick();
  }
}

test("forward publication is atomic, deduplicates material instances and retires after query fence", async () => {
  const f = fixture();
  const p = new GpuNativeMaterialPublication(f.device, f.registry, [
    f.source,
    { ...f.source, materialSlot: 1, parameters: { alpha: [0.2] } },
  ]);
  assert.equal(p.transparentRoutes.length, 1);
  assert.equal(p.bins.length, 0);
  assert.equal(p.entries[0].programIndex, 0xffffffff);
  assert.throws(() => p.commit(), /complete/);
  await tick();
  const queue = PipelineCompilationQueue.forDevice(f.device).evidence();
  assert.equal(f.compiles.length, queue.active);
  assert.ok(queue.active > 0 && queue.active <= queue.concurrency, "device compile queue is bounded");
  f.compiles[0].resolve({ cull: "back" });
  await tick();
  assert.throws(() => p.commit(), /complete/);
  for (let index = 1; index < 6; index++) {
    assert.ok(f.compiles[index]);
    f.compiles[index].resolve({});
    await tick();
  }
  await p.ready;
  p.commit();
  assert.ok(p.temporalPipeline(0));
  assert.equal(p.transparentRoutes[0].temporal.depthWrite, true);
  assert.equal(p.transparentRoutes[0].descriptor.depthWrite, false);
  assert.deepEqual(p.transparentRoutes[0].temporal.targets, [{ format: "rgba32float" }]);
  const q = p.retainQuery();
  await p.retire(Promise.resolve());
  assert.ok(f.buffers.every((b) => !b.destroyed));
  q.release();
  assert.ok(f.buffers.every((b) => b.destroyed));
  assert.equal(f.registry.renderEntries.size, 0);
  f.registry.destroy();
});

test("layer insertion and shading publish atomically and failed insertion retires both leases", async () => {
  const f = fixture();
  const source = {
    ...f.source,
    forward: {
      ...f.source.forward,
      descriptor: nativeTransparencyDescriptor(f.source.program, [], {
        unlit: true,
        physical: false,
        productGeometry: false,
        vsmFilter: "stable-pcf",
        layers: "shade",
      }),
      insertion: nativeTransparencyDescriptor(f.source.program, [], {
        unlit: true,
        physical: false,
        productGeometry: false,
        vsmFilter: "stable-pcf",
        layers: "insert",
      }),
    },
  };
  const p = new GpuNativeMaterialPublication(f.device, f.registry, [source]);
  await tick();
  const queue = PipelineCompilationQueue.forDevice(f.device).evidence();
  assert.equal(f.compiles.length, queue.active);
  assert.ok(queue.active > 0 && queue.active <= queue.concurrency, "device compile queue is bounded");
  const failed = assert.rejects(p.ready, /insertion failed/);
  assert.throws(() => p.commit(), /complete/);
  await completeCompiles(f, 0, 2, "insertion failed");
  await failed;
  await assert.rejects(p.ready, /insertion failed/);
  assert.equal(f.registry.renderEntries.size, 0);
  assert.ok(f.buffers.every((b) => b.destroyed));
  f.registry.destroy();
});

test("forward capability, capacity, compile failure and device loss reject a partial publication", async () => {
  const f = fixture();
  f.device.features.clear();
  assert.throws(() => new GpuNativeMaterialPublication(f.device, f.registry, [f.source]), /FP32/);
  assert.equal(f.buffers.length, 0);
  f.device.features.add("float32-blendable");
  const p = new GpuNativeMaterialPublication(f.device, f.registry, [f.source]);
  await tick();
  const failed = assert.rejects(p.ready, /driver compile failure/);
  await completeCompiles(f, 0, 0, "driver compile failure");
  await failed;
  await assert.rejects(p.ready, /driver compile failure/);
  assert.ok(f.buffers.every((b) => b.destroyed));
  assert.equal(f.registry.renderEntries.size, 0);
  const retryStart = f.compiles.length;
  const retry = new GpuNativeMaterialPublication(f.device, f.registry, [f.source]);
  await tick();
  await completeCompiles(f, retryStart);
  await retry.ready;
  retry.commit();
  f.loss.resolve({ reason: "destroyed", message: "oracle" });
  await tick();
  assert.ok(f.buffers.every((b) => b.destroyed));
  assert.throws(() => retry.forwardPipeline(0), /not ready/);
});

test("forward route capacity rejects before allocating another candidate", async () => {
  const f = fixture();
  const registry = new AppearanceProgramRegistry(f.device, {
    maxPrograms: 1,
    maxRenderPrograms: 3,
    maxConcurrentCompiles: 1,
    maxSourceBytes: 512 * 1024,
  });
  const first = new GpuNativeMaterialPublication(f.device, registry, [f.source]);
  const count = f.buffers.length;
  assert.throws(
    () =>
      new GpuNativeMaterialPublication(f.device, registry, [
        {
          ...f.source,
          forward: {
            ...f.source.forward,
            descriptor: {
              ...f.source.forward.descriptor,
              source: f.source.forward.descriptor.source + "\n// another program",
            },
          },
        },
      ]),
    /capacity/,
  );
  assert.equal(f.buffers.length, count);
  await tick();
  await completeCompiles(f);
  await first.ready;
  first.abort();
  assert.equal(registry.evidence().renderPrograms, 0);
  registry.destroy();
  f.registry.destroy();
});

test("BLEND selects alpha plus radiance, with exact source pages admitted through existing activation", () => {
  const f = fixture();
  assert.equal(nativeSurfaceMaterialGraph(f.compiled, true).outputs.alpha, undefined);
  assert.ok(nativeSurfaceMaterialGraph(f.compiled, true, true).outputs.alpha);
  let releases = 0;
  const directory = new Uint8Array(48),
    view = new DataView(directory.buffer);
  view.setUint32(0, 2, true);
  view.setUint32(16, 5, true);
  view.setUint32(32, 2, true);
  const source = {
    descriptor: { groupDirectory: directory, activationPageIds: new Uint32Array([1]) },
    readPage: (id) => id,
    release: () => releases++,
  };
  const exact = transparentActivationSource(source);
  assert.deepEqual([...exact.descriptor.activationPageIds], [1, 2, 5]);
  assert.deepEqual([...source.descriptor.activationPageIds], [1]);
  exact.release();
  assert.equal(releases, 1);
  f.registry.destroy();
});

test("FrameProgram has real OIT and final FSR products even without an environment", () => {
  const input = {
    kind: "scene",
    intent: "present",
    viewFamily: "main",
    outputWidth: 64,
    outputHeight: 64,
    internalWidth: 64,
    internalHeight: 64,
    outputFormat: "rgba8unorm",
    capabilityProfile: "1",
    virtualGeometry: false,
    virtualBankCount: 0,
    previousHzb: false,
    currentHzbLateRecheck: false,
    activeSets: [0],
    hasLit: false,
    hasTransparency: true,
    physicalEnvironment: false,
    environmentSource: "none",
    aoProfile: "off",
    shadowProfile: "off",
  };
  const program = buildFrameProgram(input);
  assert.ok(program.stages.indexOf("transparency") < program.stages.indexOf("environment-resolve"));
  for (const product of [
    "transparency-accum",
    "transparency-reveal",
    "transparency-near",
    "transparency-layers",
    "final-temporal-mask",
    "final-transparency-mask",
  ])
    assert.ok(program.products.includes(product));
  const opaque = buildFrameProgram({ ...input, hasTransparency: false });
  assert.ok(!opaque.products.includes("transparency-accum"));
  assert.notEqual(program.key, opaque.key);
});

test("OIT insert uses depth-only targets, temporal omits oit_layers, and Resolve early-outs opaque pixels", () => {
  const f = fixture();
  assert.deepEqual(f.source.forward.insertion.targets, []);
  assert.deepEqual(f.source.forward.temporal.targets, [{ format: "rgba32float" }]);
  assert.equal(
    f.source.forward.temporal.groups[0].some((entry) => entry.binding === 15),
    false,
    "temporal phase must not bind unused oit_layers",
  );
  assert.equal(f.source.forward.insertion.groups[3].length, 0, "constant-alpha insert drops material texture bindings");
  assert.equal(f.source.forward.temporal.groups[3].length, 0, "constant-alpha temporal drops material texture bindings");
  const physicalShade = nativeTransparencyDescriptor(f.source.program, [], {
    unlit: false,
    physical: true,
    vsmFilter: "stable-pcf",
    layers: "shade",
  });
  assert.match(physicalShade.source, /(?<!fn )atmosphere_aerial_lookup_offset\(/);
  assert.doesNotMatch(physicalShade.source, /(?<!fn )atmosphere_segment_transport\(/);
  assert.equal(
    physicalShade.groups[1].some((entry) => entry.binding === 18),
    false,
    "physical shade must drop unused skyView binding 18",
  );
  assert.equal(
    physicalShade.groups[1].find((entry) => entry.binding === 19)?.texture?.viewDimension,
    "3d",
    "physical shade must bind 3D aerial perspective LUT at binding 19",
  );
  const resolveWgsl = environmentResolveWgsl(false, true, true, false, false, false, false);
  const revealIdx = resolveWgsl.indexOf("textureLoad(oit_reveal");
  const guardIdx = resolveWgsl.indexOf("if (reveal < 1.0)");
  const accumIdx = resolveWgsl.indexOf("textureLoad(oit_accum");
  const layersIdx = resolveWgsl.indexOf("oit_layers[offset");
  assert.ok(revealIdx > 0 && guardIdx > revealIdx && accumIdx > guardIdx && layersIdx > guardIdx);
  f.registry.destroy();
});
