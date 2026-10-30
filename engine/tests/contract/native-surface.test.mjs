import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage = {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
const { NativeSurface } = await import("../../.test-dist/render/surface/NativeSurface.js");
const { nativeSurfaceDescriptor } = await import("../../.test-dist/shaders/native_surface.js");
const { AppearanceGraphBuilder } = await import("../../.test-dist/material/AppearanceGraph.js");
const { compileAppearanceGraph } = await import("../../.test-dist/material/AppearanceGraphCompiler.js");
const { lowerNativeMaterial } = await import("../../.test-dist/shaders/native_material.js");
const { AppearanceProgramRegistry } = await import("../../.test-dist/gpu/AppearanceProgramRegistry.js");
const { GpuNativeMaterialPublication } = await import("../../.test-dist/gpu/GpuNativeMaterialPublication.js");
const { NativeRasterWorkPartitions } = await import(
  "../../.test-dist/render/surface/NativeRasterWorkPartitions.js"
);
const { NativeVisibilityPass } = await import("../../.test-dist/render/surface/NativeVisibilityPass.js");
const { FrameGraph } = await import("../../.test-dist/framegraph/FrameGraph.js");
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};
function fixture({ reactive = false, compact = false, costSlice = "G" } = {}) {
  const loss = deferred(),
    resources = [],
    calls = [];
  const device = {
    limits: {
      maxTextureDimension2D: 8192,
      maxStorageBufferBindingSize: 1 << 27,
      maxBufferSize: 1 << 28,
      maxUniformBufferBindingSize: 65536,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxBindingsPerBindGroup: 1000,
      maxBindGroups: 4,
      maxStorageBuffersPerShaderStage: 16,
      maxUniformBuffersPerShaderStage: 12,
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 8,
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupStorageSize: 32768,
      maxComputeWorkgroupsPerDimension: 65535,
    },
    lost: loss.promise,
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: (descriptor) => ({
      ...descriptor,
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createBindGroupLayout: (descriptor) => descriptor,
    createPipelineLayout: (descriptor) => descriptor,
    createBindGroup: (descriptor) => descriptor,
    createComputePipelineAsync: async (descriptor) => descriptor,
    createRenderPipelineAsync: async (descriptor) => descriptor,
    createBuffer({ size, usage }) {
      const buffer = {
        size,
        usage,
        bytes: new ArrayBuffer(size),
        destroyed: false,
        getMappedRange() {
          return this.bytes;
        },
        unmap() {},
        destroy() {
          this.destroyed = true;
        },
      };
      resources.push(buffer);
      return buffer;
    },
    createTexture({ size, format, usage }) {
      const texture = {
        width: size[0],
        height: size[1],
        depthOrArrayLayers: size[2] ?? 1,
        format,
        usage,
        destroyed: false,
        createView() {
          return { texture: this };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      resources.push(texture);
      return texture;
    },
    queue: {
      writeTexture() {},
      writeBuffer(buffer, offset, value) {
        const bytes =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        new Uint8Array(buffer.bytes, offset, bytes.length).set(bytes);
      },
    },
  };
  const builder = new AppearanceGraphBuilder();
  builder.output("baseColor", builder.constant([0.1, 0.2, 0.3]));
  builder.output("alpha", builder.constant(1));
  const program = lowerNativeMaterial(compileAppearanceGraph(builder.build()));
  const registry = new AppearanceProgramRegistry(device);
  const descriptor = nativeSurfaceDescriptor(program, [], {
    compact: Boolean(compact),
    productGeometry: false,
    unlit: true,
    reactive,
    costSlice,
  });
  const publication = new GpuNativeMaterialPublication(device, registry, [
    { materialSlot: 0, bindingSet: 0, program, descriptor },
    ...(compact === "two" ? [{ materialSlot: 1, bindingSet: 1, program, descriptor }] : []),
  ]);
  const buffer = (size) =>
    device.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
  const images = (width, height) => ({
    visibility: device.createTexture({ size: [width, height], format: "r32uint", usage: 20 }),
    depth: device.createTexture({ size: [width, height], format: "depth32float", usage: 20 }),
    background: device.createTexture({ size: [width, height], format: "rgba16float", usage: 5 }),
    ...(reactive
      ? { reactive: device.createTexture({ size: [width, height], format: "rgba8unorm", usage: 28 }) }
      : {}),
  });
  const frame = {
    width: 16,
    height: 8,
    generation: 7,
    frameIndex: 0,
    cameraPosition: [0, 0, 3],
    preExposure: buffer(16),
    viewMatrix: identity,
    camera: buffer(624),
    ...images(16, 8),
    geometry: {
      meshletWork: buffer(256),
      arena: buffer(256),
      vertexPayload: buffer(256),
      instances: buffer(512),
      source: [0, 0, 0, 0],
      sourcePayload: [0, 0, 0, 0],
    },
    publication,
    lightingEntries: [],
    routes: [
      { programIndex: 0, bindingSet: 0, materialEntries: [], frameInputs: new Float32Array(4), unlit: true },
      ...(compact === "two"
        ? [
            {
              programIndex: 0,
              bindingSet: 1,
              materialEntries: [],
              frameInputs: new Float32Array(4),
              unlit: true,
            },
          ]
        : []),
    ],
  };
  const pass = {
    setPipeline() {},
    setBindGroup(...args) {
      calls.push(["bind", ...args]);
    },
    dispatchWorkgroups(...args) {
      calls.push(["dispatch", ...args]);
    },
    dispatchWorkgroupsIndirect() {},
    drawIndirect(...args) {
      calls.push(["drawIndirect", ...args]);
    },
    end() {},
  };
  const encoder = {
    clearBuffer(...args) {
      calls.push(["clear", ...args]);
    },
    copyBufferToBuffer(...args) {
      calls.push(["copy", ...args]);
    },
    copyTextureToTexture(...args) {
      calls.push(["copyTexture", ...args]);
    },
    beginComputePass() {
      return pass;
    },
    beginRenderPass(descriptor) {
      calls.push(["renderPass", descriptor]);
      return pass;
    },
  };
  return { device, loss, resources, calls, frame, publication, registry, images, encoder };
}

test("NativeSurface dense frame reuses resources across generations, has one HDR writer and GPU exposure copy", async () => {
  const f = fixture(),
    surface = new NativeSurface(f.device);
  await f.publication.ready;
  f.publication.commit();
  await surface.prepareFrame(f.frame);
  const hdr = surface.hdr,
    bytes = surface.allocatedBytes;
  assert.equal(surface.executionBins.plan.mode, "dense");
  surface.encode(f.encoder);
  assert.equal(f.calls[0][1], f.frame.preExposure);
  assert.equal(f.calls[0][4], 60);
  assert.equal(f.calls[0][5], 4);
  assert.throws(() => surface.encode(f.encoder), /one encoding/);
  surface.commit(Promise.resolve());
  await surface.prepareFrame({ ...f.frame, generation: 8, frameIndex: 1 });
  assert.equal(surface.hdr, hdr);
  assert.equal(surface.allocatedBytes, bytes);
  surface.abort();
  await surface.prepareFrame(f.frame);
  assert.equal(surface.hdr, hdr);
  surface.abort();
  surface.destroy();
  await Promise.resolve();
  assert.equal(hdr.destroyed, true);
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("NativeSurface rotates borrowed frame products without reallocating execution storage and abort preserves it", async () => {
  const f = fixture({ reactive: true });
  const surface = new NativeSurface(f.device, true);
  await f.publication.ready;
  f.publication.commit();
  const output = () => f.device.createTexture({ size: [16, 8], format: "rgba16float", usage: 30 });
  const frames = [
    { ...f.frame, output: output() },
    {
      ...f.frame,
      ...f.images(16, 8),
      output: output(),
      preExposure: f.device.createBuffer({ size: 16, usage: 4 }),
    },
  ];
  const borrowed = new Set(f.resources);
  await surface.prepareFrame(frames[0]);
  const owned = f.resources.filter((resource) => !borrowed.has(resource));
  const bins = surface.executionBins;
  surface.encode(f.encoder);
  const first = deferred();
  surface.commit(first.promise);
  const buffers = f.resources.filter((resource) => resource.bytes);
  for (let frameIndex = 1; frameIndex < 8; frameIndex++) {
    const frame = { ...frames[frameIndex % 2], frameIndex, generation: frameIndex + 7 };
    await surface.prepareFrame(frame);
    assert.equal(surface.hdr, frame.output, "the current borrowed output must be bound");
    assert.equal(surface.executionBins, bins, "frame binding rotation must not replace the queue");
    assert.equal(
      f.resources.filter((resource) => resource.bytes).length,
      buffers.length,
      "steady frames must not allocate buffers",
    );
    if (frameIndex === 3) {
      surface.abort();
      assert.ok(
        buffers.every((buffer) => !buffer.destroyed),
        "abort must keep shared execution storage alive",
      );
      await surface.prepareFrame(frame);
    }
    surface.encode(f.encoder);
    surface.commit(Promise.resolve());
  }
  surface.destroy();
  await Promise.resolve();
  assert.ok(
    owned.some((resource) => !resource.destroyed),
    "the first pending fence still owns execution storage",
  );
  first.resolve();
  await first.promise;
  await Promise.resolve();
  assert.ok(
    owned.every((resource) => resource.destroyed),
    "all owned storage must retire after its last use",
  );
  assert.ok(
    frames.every((frame) => !frame.output.destroyed),
    "borrowed outputs must not be destroyed",
  );
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("NativeSurface resize abort keeps committed extent and resize commit retires only at its fence", async () => {
  const f = fixture(),
    surface = new NativeSurface(f.device);
  await f.publication.ready;
  f.publication.commit();
  const fence = deferred();
  await surface.prepareFrame(f.frame);
  const original = surface.hdr;
  surface.encode(f.encoder);
  surface.commit(fence.promise);
  const resized = { ...f.frame, width: 32, height: 16, ...f.images(32, 16) };
  await surface.prepareFrame(resized);
  const candidate = surface.hdr;
  surface.abort();
  assert.equal(candidate.destroyed, true);
  assert.equal(original.destroyed, false);
  await surface.prepareFrame(f.frame);
  assert.equal(surface.hdr, original);
  surface.abort();
  await surface.prepareFrame(resized);
  surface.encode(f.encoder);
  surface.commit(Promise.resolve());
  assert.equal(original.destroyed, false);
  fence.resolve();
  await fence.promise;
  await Promise.resolve();
  assert.equal(original.destroyed, true);
  surface.destroy();
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("empty replacement retires Surface working set at its last fence and returning scene rebuilds it", async () => {
  const f = fixture();
  const surface = new NativeSurface(f.device);
  await f.publication.ready;
  f.publication.commit();
  await surface.prepareFrame(f.frame);
  assert.throws(() => surface.releaseFrameResources(), /frame boundary/);
  const hdr = surface.hdr;
  surface.encode(f.encoder);
  const fence = deferred();
  surface.commit(fence.promise);
  surface.releaseFrameResources();
  surface.releaseFrameResources();
  assert.equal(hdr.destroyed, false);
  await surface.prepareFrame(f.frame);
  assert.notEqual(surface.hdr, hdr);
  surface.abort();
  fence.resolve();
  await fence.promise;
  await Promise.resolve();
  assert.equal(hdr.destroyed, true);
  surface.destroy();
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("Native K no longer owns shadow queries or a diagnostic full-screen allocation", async () => {
  const f = fixture({ costSlice: "K" }), surface = new NativeSurface(f.device);
  await f.publication.ready;
  f.publication.commit();
  await surface.prepareFrame(f.frame);
  assert.equal(surface.preparedState.allocation.queryKeys, undefined);
  surface.encode(f.encoder);
  assert.equal(f.calls.filter(([kind, descriptor]) => kind === "renderPass" &&
    descriptor.label === "Diagnostic/Native VSM query initialization").length, 0);
  surface.abort();
  surface.destroy();
  f.registry.destroy();
});

test("attachment rotation shares allocation storage and retires binding references at their exact fence", async () => {
  const f = fixture({ compact: "two" }),
    surface = new NativeSurface(f.device);
  await f.publication.ready;
  f.publication.commit();
  const a = deferred(),
    b = deferred();
  await surface.prepareFrame(f.frame);
  const bins = surface.executionBins;
  assert.ok(bins.queue);
  const original = surface.preparedState;
  surface.encode(f.encoder);
  surface.commit(a.promise);
  await surface.prepareFrame({ ...f.frame, ...f.images(16, 8), frameIndex: 1 });
  assert.equal(surface.executionBins, bins);
  const replacement = surface.preparedState;
  assert.equal(replacement.allocation, original.allocation);
  assert.equal(replacement.binBindings.settings, original.binBindings.settings);
  surface.encode(f.encoder);
  surface.commit(b.promise);
  assert.equal(original.binBindings.settings.destroyed, false);
  a.resolve();
  await a.promise;
  await Promise.resolve();
  assert.equal(bins.bindings.has(original.binBindings), false, "old binding retires at its fence");
  assert.equal(bins.bindings.has(replacement.binBindings), true);
  assert.equal(original.binBindings.settings.destroyed, false, "shared settings retain the live reference");
  assert.equal(bins.queue.destroyed, false, "old attachment must not destroy shared queue");
  await surface.prepareFrame({ ...f.frame, ...f.images(16, 8), frameIndex: 2 });
  const aborted = surface.preparedState;
  surface.abort();
  assert.equal(bins.bindings.has(aborted.binBindings), false, "abort releases only its binding reference");
  assert.equal(aborted.binBindings.settings.destroyed, false);
  assert.equal(bins.queue.destroyed, false);
  surface.destroy();
  assert.equal(bins.queue.destroyed, false);
  b.resolve();
  await b.promise;
  await Promise.resolve();
  assert.equal(replacement.binBindings.settings.destroyed, true);
  assert.equal(bins.queue.destroyed, true);
  assert.equal(surface.allocatedBytes, 0);
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("NativeSurface rejects concurrent prepare, profile mismatch and invalid inputs without extent allocation", async () => {
  const f = fixture();
  await f.publication.ready;
  f.publication.commit();
  const gate = deferred();
  const delayedPublication = Object.assign(Object.create(f.publication), { ready: gate.promise });
  const surface = new NativeSurface(f.device);
  const preparing = surface.prepareFrame({ ...f.frame, publication: delayedPublication });
  await assert.rejects(surface.prepareFrame(f.frame), /already prepared/);
  surface.abort();
  gate.resolve();
  await assert.rejects(preparing, /superseded|stopped during prepare/);
  assert.equal(surface.allocatedBytes, 0);
  await assert.rejects(
    surface.prepareFrame({ ...f.frame, preExposure: { size: 16, usage: 0 } }),
    /GPU pre-exposure/,
  );
  await assert.rejects(
    surface.prepareFrame({
      ...f.frame,
      routes: [{ ...f.frame.routes[0], frameInputs: new Float32Array([NaN, 0, 0, 0]) }],
    }),
    /finite/,
  );
  const wrong = fixture({ compact: true });
  await wrong.publication.ready;
  wrong.publication.commit();
  const count = wrong.resources.length;
  await assert.rejects(new NativeSurface(wrong.device).prepareFrame(wrong.frame), /incompatible/);
  assert.equal(wrong.resources.length, count);
  surface.destroy();
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
  await wrong.publication.retire(Promise.resolve());
  wrong.registry.destroy();
});

test("NativeSurface declares reactive new version and device loss destroys active ownership", async () => {
  const f = fixture({ reactive: true }),
    surface = new NativeSurface(f.device, true);
  await f.publication.ready;
  f.publication.commit();
  await surface.prepareFrame(f.frame);
  const graph = new FrameGraph("native products"),
    reactive = graph.import_resource(
      "reactive",
      { kind: "imported", domain: "internal-full" },
      f.frame.reactive,
    );
  assert.throws(() => surface.addToGraph(graph, []), /declare every/);
  const products = surface.addToGraph(graph, [], reactive);
  assert.equal(graph.getResourceNode(products.reactive).version, 1);
  const hdr = surface.hdr;
  surface.encode(f.encoder);
  surface.commit(Promise.resolve());
  f.loss.resolve({ reason: "destroyed", message: "controlled loss" });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hdr.destroyed, true);
  await assert.rejects(surface.prepareFrame(f.frame), /stopped/);
  f.registry.destroy();
});

test("native raster scheduling emits indirect commands per bin, aborts readiness safely and rejects capacity before resources", async () => {
  const f = fixture();
  await f.publication.ready;
  f.publication.commit();
  const input = {
    geometry: f.frame.geometry,
    publication: f.publication,
    capacity: 1,
    generation: 7,
    view: new Uint8Array(192),
  };
  new Uint32Array(input.view.buffer)[38] = 7;
  const owner = new NativeVisibilityPass(f.device, input);
  await owner.ready;
  owner.encode(f.encoder, { colorAttachments: [] });
  assert.equal(f.calls.filter((call) => call[0] === "drawIndirect").length, 8);
  f.calls.length = 0;
  owner.draw(f.encoder.beginRenderPass({ colorAttachments: [] }));
  const rasterBindings = f.calls.filter((call) => call[0] === "bind");
  for (const index of [1, 2, 3]) {
    assert.equal(rasterBindings.filter((call) => call[1] === index).length, 1);
  }
  const resources = f.resources.slice();
  const fence = deferred(),
    retirement = owner.retire(fence.promise);
  assert.throws(() => owner.encode(f.encoder, { colorAttachments: [] }), /not ready/);
  assert.throws(() => owner.update(input.view, 7), /ready/);
  assert.ok(resources.some((resource) => !resource.destroyed));
  fence.resolve();
  await retirement;
  assert.equal(owner.allocatedBytes, 0);
  const count = f.resources.length;
  assert.throws(
    () =>
      new NativeRasterWorkPartitions(f.device, {
        work: f.frame.geometry.meshletWork,
        metadata: f.frame.geometry.arena,
        publication: f.publication,
        capacity: 1e9,
        meshletWordBase: 0,
        generation: 7,
      }),
    /capacity/,
  );
  assert.equal(f.resources.length, count);
  const pending = new NativeVisibilityPass(f.device, input);
  pending.destroy();
  await assert.rejects(pending.ready, /stopped|cancelled/);
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("native visibility snapshots asynchronous descriptors and rejects invalid profiles before allocating", async () => {
  const f = fixture();
  await f.publication.ready;
  f.publication.commit();
  const view = new Uint8Array(192);
  new Uint32Array(view.buffer)[38] = 7;
  const input = {
    geometry: f.frame.geometry,
    publication: f.publication,
    capacity: 1,
    generation: 7,
    view,
  };
  const owner = new NativeVisibilityPass(f.device, input);
  input.geometry.source[0] = 100;
  new Float32Array(view.buffer)[0] = NaN;
  await owner.ready;
  assert.equal(owner.input.geometry.source[0], 0);
  assert.equal(owner.input.publication.rasterClasses[0].program, null);
  assert.equal(new Float32Array(owner.input.view.buffer)[0], 0);
  owner.destroy();
  const count = f.resources.length;
  assert.throws(() => new NativeVisibilityPass(f.device, input), /finite/);
  assert.equal(f.resources.length, count);
  new Float32Array(view.buffer)[0] = 0;
  f.device.limits.maxStorageBuffersPerShaderStage = 1;
  assert.throws(() => new NativeVisibilityPass(f.device, input), /stage resources/);
  assert.equal(f.resources.length, count);
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});

test("VSM complete Cartesian domain and borrowed source bounds are rejected before partition allocation", async () => {
  const f = fixture();
  await f.publication.ready;
  f.publication.commit();
  const pairs = f.device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE });
  const bounds = f.device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE });
  const input = {
    work: pairs,
    metadata: f.frame.geometry.arena,
    publication: f.publication,
    capacity: 1,
    meshletWordBase: 0,
    generation: 7,
    caster: {
      source: f.frame.geometry.meshletWork,
      bounds,
      sourceCapacity: 1,
      pairCapacity: 1,
      dirtyCapacity: 900,
    },
  };
  const count = f.resources.length;
  for (const caster of [
    { ...input.caster, sourceCapacity: 4772186 },
    { ...input.caster, sourceCapacity: 1.5 },
    { ...input.caster, pairCapacity: 0 },
    { ...input.caster, sourceCapacity: 2 },
    { ...input.caster, bounds: { size: 16, usage: GPUBufferUsage.STORAGE } },
  ]) {
    assert.throws(() => new NativeRasterWorkPartitions(f.device, { ...input, caster }), /u32|complete/);
    assert.equal(f.resources.length, count, "invalid full support domain allocated partition storage");
  }
  await f.publication.retire(Promise.resolve());
  f.registry.destroy();
});


test("Product native programs close only their geometry and enabled GI consumers", () => {
  const builder = new AppearanceGraphBuilder();
  builder.output("baseColor", builder.constant([0.2, 0.3, 0.4]));
  const program = lowerNativeMaterial(compileAppearanceGraph(builder.build()));
  const profile = { compact: true, productGeometry: true, unlit: false,
    reactive: true, finalPixel: true, physicalSun: false };
  const native = nativeSurfaceDescriptor(program, [], profile).source;
  assert.doesNotMatch(native, /source_geometry: GpuGeometryRecord/);
  assert.doesNotMatch(native, /fn scgi_native_irradiance/);
  assert.doesNotMatch(native, /fn native_geometry_input\(/);
  assert.equal((native.match(/geometry_complete_resolved\(decoded, work, instance\)/g) ?? []).length, 2);
  assert.match(native, /fn native_recover_winner/);
  assert.doesNotMatch(native, /fn geometry_complete_attributes/);
  const gi = nativeSurfaceDescriptor(program, [], { ...profile, surfaceCacheGi: true }).source;
  assert.match(gi, /fn scgi_native_irradiance/);
  assert.match(gi, /scgi_native_source\(pixel,/);
  const noLocal = nativeSurfaceDescriptor(program, [], { ...profile, localLights: false });
  assert.doesNotMatch(noLocal.source, /fn shade_standard_material_direct/);
  assert.match(noLocal.source, /struct GpuPrimitiveTypeTable/);
  assert.ok(noLocal.groups[1].some((entry) => entry.binding === 2));
});
