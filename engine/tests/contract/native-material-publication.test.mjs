import assert from "node:assert/strict";
import test from "node:test";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial, nativeMaterialParameters } from "../../.test-dist/shaders/native/native_material.js";
import { AppearanceProgramRegistry, immutableAppearanceProgramDescriptor } from "../../.test-dist/gpu/AppearanceProgramRegistry.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";

globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUBufferUsage = { STORAGE: 128 };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const publicationConstants = (p) => {
  const w = new Uint32Array(p.data.bytes);
  return new Float32Array(p.data.bytes, w[2] * 4, w[3]);
};
const publicationDirectory = (p) => {
  const w = new Uint32Array(p.data.bytes);
  return w.subarray(w[0], w[2]);
};

test("unique native programs publish atomically and retire every code/resource lease", async () => {
  const f = fixture();
  let acquisitions = 0, preflights = 0;
  const acquire = f.registry.acquire.bind(f.registry);
  const preflight = f.registry.preflight.bind(f.registry);
  f.registry.acquire = (descriptor) => { acquisitions++; return acquire(descriptor); };
  f.registry.preflight = (descriptor) => { preflights++; return preflight(descriptor); };
  const a = f.source();
  const b = {
    ...a,
    materialSlot: 1,
    descriptor: { ...a.descriptor, source: `${a.descriptor.source}\n// second program` },
  };
  const publication = new GpuNativeMaterialPublication(f.device, f.registry, [
    a,
    b,
    { ...a, materialSlot: 2 },
  ]);
  assert.deepEqual(
    publication.entries.map((entry) => entry.programIndex),
    [0, 1, 0],
  );
  assert.equal(acquisitions, 2, "shared exact descriptors acquire code once, independent material slots remain complete");
  assert.equal(preflights, 2, "the same immutable candidate descriptor is validated once");
  await tick();
  assert.equal(f.compiles.length, 2);
  f.compiles[0].resolve({ primary: true });
  await tick();
  assert.throws(() => publication.commit(), /complete/);
  f.compiles[1].resolve({ second: true });
  await publication.ready;
  publication.commit();
  assert.equal(publication.pipeline(0).pipeline.primary, true);
  assert.equal(publication.pipeline(1).pipeline.second, true);
  await publication.retire(Promise.resolve());
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("immutable program identities share exact code without bypassing device validation or mutable edits", async () => {
  const f = fixture();
  const mutable = f.source().descriptor;
  const immutable = immutableAppearanceProgramDescriptor(mutable);
  assert(Object.isFrozen(immutable.groups));
  const groups = immutable.groups;
  assert(groups.every((group) => Object.isFrozen(group) && group.every(Object.isFrozen)));
  const first = f.registry.acquire(immutable);
  const second = f.registry.acquire(immutableAppearanceProgramDescriptor(mutable));
  const third = f.registry.acquire(mutable);
  assert.equal(first.key, second.key);
  assert.equal(first.key, third.key);
  assert.equal(first.ready, third.ready);
  const edited = f.registry.acquire({ ...mutable, source: `${mutable.source}\n// new revision` });
  assert.notEqual(first.key, edited.key);
  const narrow = new AppearanceProgramRegistry({ ...f.device, limits: { ...f.device.limits, maxComputeWorkgroupSizeX: 0 } });
  assert.throws(() => narrow.acquire(immutable), /workgroup/);
  narrow.destroy();
  await tick();
  assert.equal(f.compiles.length, 2);
  for (const compile of f.compiles) compile.resolve({});
  await Promise.all([first.ready, second.ready, third.ready, edited.ready]);
  for (const lease of [first, second, third, edited]) lease.release();
  f.registry.destroy();
});

test("query lease keeps immutable material constants alive after raster retirement", async () => {
  const f = fixture();
  const publication = new GpuNativeMaterialPublication(f.device, f.registry, [f.source()]);
  await tick();
  f.compiles[0].resolve({});
  await publication.ready;
  publication.commit();
  const query = publication.retainQuery();
  const before = publicationConstants(publication).slice();
  await publication.retire(Promise.resolve());
  assert.equal(query.valid, true);
  assert.ok(f.buffers.every((buffer) => !buffer.destroyed));
  assert.deepEqual(publicationConstants(query.publication), before);
  assert.throws(() => publication.retainQuery(), /live publication/);
  await query.releaseAfter(Promise.resolve());
  assert.equal(query.valid, false);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("query rejected completion poisons but never frees still referenced material resources", async () => {
  const f = fixture();
  const publication = new GpuNativeMaterialPublication(f.device, f.registry, [f.source()]);
  await tick();
  f.compiles[0].resolve({});
  await publication.ready;
  publication.commit();
  const query = publication.retainQuery();
  await publication.retire(Promise.resolve());
  await assert.rejects(query.releaseAfter(Promise.reject(new Error("query fence failure"))), /query fence failure/);
  assert.equal(query.valid, false);
  query.release();
  assert.ok(f.buffers.every((buffer) => !buffer.destroyed));
  f.registry.destroy();
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
});
function graph(gain = 0.3) {
  const g = new AppearanceGraphBuilder();
  g.output("alpha", g.parameter("gain", gain, { low: 0, high: 1 }));
  return lowerNativeMaterial(compileAppearanceGraph(g.build()));
}
function fixture() {
  const loss = deferred();
  const compiles = [],
    buffers = [];
  const device = {
    limits: {
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupStorageSize: 16384,
      maxBindGroups: 4,
      maxBindingsPerBindGroup: 1000,
      maxBufferSize: 1e6,
      maxStorageBufferBindingSize: 1e6,
      maxUniformBufferBindingSize: 65536,
      maxStorageBuffersPerShaderStage: 8,
      maxUniformBuffersPerShaderStage: 12,
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 4,
    },
    lost: loss.promise,
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: ({ code }) => ({ code, getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (layout) => layout,
    createPipelineLayout: (layout) => layout,
    createComputePipelineAsync() {
      const d = deferred();
      compiles.push(d);
      return d.promise;
    },
    createBuffer({ size }) {
      const buffer = {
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
      buffers.push(buffer);
      return buffer;
    },
  };
  const registry = new AppearanceProgramRegistry(device);
  const program = graph();
  const descriptor = { source: program.source, entryPoint: "main", workgroupSize: 64, groups: [] };
  const source = (gain = 0.3, slot = 0) => ({
    materialSlot: slot,
    bindingSet: 7,
    program,
    descriptor,
    parameters: { gain: [gain] },
  });
  return { loss, compiles, buffers, device, registry, source };
}

test("instance numeric changes share a program; edits preserve the original snapshot and range", () => {
  const a = graph(0.3),
    b = graph(0.8);
  assert.equal(a.key, b.key);
  assert.equal(a.source, b.source);
  assert.notDeepEqual(a.constants, b.constants);
  assert.equal(nativeMaterialParameters(a, { gain: [0.7] })[0], Math.fround(0.7));
  assert.equal(a.constants[0], Math.fround(0.3));
  assert.throws(() => nativeMaterialParameters(a, { gain: [1.1] }), /range/);
  assert.throws(() => nativeMaterialParameters(a, { gain: [] }), /range/);
  assert.throws(() => nativeMaterialParameters(a, { missing: [0] }), /Unknown/);
});

test("raster cutoff and flags are instance constants and invalidate values without changing program identity", async () => {
  const f = fixture();
  const base = f.source();
  const first = new GpuNativeMaterialPublication(f.device, f.registry, [base]);
  const changed = new GpuNativeMaterialPublication(f.device, f.registry, [
    {
      ...base,
      coverage: { program: base.program, layoutEntries: [], materialEntries: [] },
      raster: { alphaCutoff: 0.75, alphaMask: true, hasEmissiveTexture: true },
    },
  ]);
  const at = base.program.constants.length;
  assert.deepEqual([...publicationConstants(first).subarray(at, at + 2)], [0.5, 0]);
  assert.deepEqual([...publicationConstants(changed).subarray(at, at + 2)], [0.75, 3]);
  assert.equal(first.entries[0].signature, changed.entries[0].signature);
  assert.notEqual(first.entries[0].valueRevision, changed.entries[0].valueRevision);
  assert.equal(first.allocatedBytes, 16 + base.program.constants.length * 4 + 8 + 32 + 16 + 4);
  assert.throws(
    () =>
      new GpuNativeMaterialPublication(f.device, f.registry, [
        { ...base, raster: { alphaCutoff: NaN, alphaMask: false } },
      ]),
    /finite cutoff/,
  );
  first.abort();
  changed.abort();
  await tick();
  f.compiles[0].resolve({});
  await Promise.allSettled([first.ready, changed.ready]);
  f.registry.destroy();
});
test("cancellation while compiling releases candidate resources; retry shares the in-flight program", async () => {
  const f = fixture();
  const first = new GpuNativeMaterialPublication(f.device, f.registry, [f.source()]);
  assert.throws(() => first.descriptor(0), /encoding/);
  assert.throws(() => first.commit(), /complete/);
  first.abort();
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  const abortedBufferCount = f.buffers.length;
  const retry = new GpuNativeMaterialPublication(f.device, f.registry, [f.source(0.8)]);
  await tick();
  assert.equal(f.compiles.length, 1);
  f.compiles[0].resolve({ label: "pipeline" });
  await assert.rejects(first.ready, /cancelled/);
  await retry.ready;
  retry.commit();
  assert.equal(retry.descriptor(0).source, f.source().descriptor.source);
  assert.ok(Object.isFrozen(retry.descriptor(0)));
  assert.ok(Object.isFrozen(retry.descriptor(0).groups));
  assert.throws(() => retry.descriptor(100), /Unknown/);
  assert.equal(retry.pipeline(0).pipeline.label, "pipeline");
  const fence = deferred();
  const retired = retry.retire(fence.promise);
  assert.ok(f.buffers.slice(abortedBufferCount).every((buffer) => !buffer.destroyed));
  assert.throws(() => retry.pipeline(0), /encoding/);
  fence.resolve();
  await retired;
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.registry.destroy();
});

test("execution bins share program and binding set; temporal versions are immutable change detectors", async () => {
  const f = fixture();
  const sources = [f.source(0.3, 0), f.source(0.3, 2), { ...f.source(0.8, 3), bindingSet: 8 }];
  const first = new GpuNativeMaterialPublication(f.device, f.registry, sources);
  const retry = new GpuNativeMaterialPublication(f.device, f.registry, sources);
  assert.equal(first.materialSlotCount, 4);
  assert.deepEqual(first.bins, [
    { programIndex: 0, bindingSet: 7 },
    { programIndex: 0, bindingSet: 8 },
  ]);
  assert.deepEqual(
    first.entries.map((entry) => entry.executionBin),
    [0, 0, 1],
  );
  const directory = publicationDirectory(first);
  assert.equal(directory[11], 0xffffffff);
  assert.equal(directory[27], 1);
  assert.equal(Object.hasOwn(first, "versionBuffer"), false);
  assert.deepEqual([...directory.subarray(12, 14)], [0, 0]);
  assert.equal(directory[5], directory[21]);
  assert.notEqual(directory[5], directory[29]);
  assert.deepEqual(directory, publicationDirectory(retry));
  first.abort();
  retry.abort();
  await tick();
  f.compiles[0].resolve({});
  await Promise.allSettled([first.ready, retry.ready]);
  assert.throws(
    () => new GpuNativeMaterialPublication(f.device, f.registry, [{ ...f.source(), valueRevision: 0 }]),
    /nonzero/,
  );
  f.registry.destroy();
});

test("pipeline rejection and device loss release native ownership without publishing a partial candidate", async () => {
  const f = fixture();
  const failed = new GpuNativeMaterialPublication(f.device, f.registry, [f.source()]);
  await tick();
  f.compiles[0].reject(new Error("compile failure"));
  await assert.rejects(failed.ready, /compile failure/);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  assert.throws(() => failed.commit(), /complete/);
  const candidate = new GpuNativeMaterialPublication(f.device, f.registry, [f.source(0.7)]);
  await tick();
  f.loss.resolve({ reason: "destroyed", message: "controlled mock loss" });
  await assert.rejects(candidate.ready, /lost/);
  assert.ok(f.buffers.every((buffer) => buffer.destroyed));
  f.compiles[1].resolve({});
  await tick();
  assert.throws(() => candidate.pipeline(0), /encoding/);
});

test("duplicate slots, invalid parameter and sparse directory overflow are rejected before GPU allocation", () => {
  const f = fixture();
  assert.throws(
    () => new GpuNativeMaterialPublication(f.device, f.registry, [f.source(), f.source()]),
    /unique/,
  );
  assert.throws(() => new GpuNativeMaterialPublication(f.device, f.registry, [f.source(1.5)]), /range/);
  assert.throws(
    () => new GpuNativeMaterialPublication(f.device, f.registry, [f.source(0.3, 100000)]),
    /limits/,
  );
  assert.equal(f.buffers.length, 0);
  assert.equal(f.registry.evidence().programs, 0);
  f.registry.destroy();
});

test("Appearance rejects oversized shared storage before creating any program resources", () => {
  const f = fixture();
  const descriptor = {
    source: "@compute @workgroup_size(1) fn main() {}",
    entryPoint: "main",
    workgroupSize: 1,
    workgroupStorageBytes: 16385,
    groups: [],
  };
  assert.throws(() => f.registry.acquire(descriptor), /workgroup storage/);
  assert.equal(f.registry.evidence().programs, 0);
  assert.equal(f.compiles.length, 0);
  f.registry.destroy();
});

test("capture routes merge identical complete programs, keep MASK apart and index the slot directory", () => {
  const f = fixture();
  const texture = {};
  const capture = { layoutEntries: [{ binding: 0 }], materialEntries: [{ binding: 0, resource: texture }] };
  const base = f.source();
  const mask = {
    coverage: { program: base.program, layoutEntries: [], materialEntries: [] },
    raster: { alphaCutoff: 0.5, alphaMask: true, alphaHash: undefined },
  };
  const p = new GpuNativeMaterialPublication(f.device, f.registry, [
    { ...f.source(0.3, 0), sides: 1, capture },
    { ...f.source(0.4, 2), sides: 2, capture },
    { ...f.source(0.5, 3), ...mask, capture },
    f.source(0.6, 4),
  ]);
  assert.equal(p.captureRoutes.length, 2, "same program/resources merge; MASK does not merge with opaque");
  assert.equal(p.captureRoutes[0].sides, 3, "merged sides are bitwise OR");
  assert.equal(p.captureRoutes[0].alphaMask, false);
  assert.equal(p.captureRoutes[1].alphaMask, true);
  assert.equal(p.captureRoutes[0].materialEntries[0].resource, texture);
  const words = new Uint32Array(p.captureDirectory.bytes);
  assert.equal(words.length, 5 * 4);
  const bases = p.entries.map((entry) => entry.constantBase);
  assert.deepEqual([...words.subarray(0, 4)], [bases[0], 0, 0, 1]);
  assert.deepEqual([...words.subarray(4, 8)], [0, 0, 0, 0], "unused slot stays invalid");
  assert.deepEqual([...words.subarray(8, 12)], [bases[1], 0, 0, 1]);
  assert.deepEqual([...words.subarray(12, 16)], [bases[2], 1, 1, 1]);
  assert.equal(words[16 + 3], 0, "source without capture stays invalid");
  p.destroy();
  assert.ok(p.captureDirectory.destroyed);
  const none = new GpuNativeMaterialPublication(f.device, f.registry, [f.source()]);
  assert.equal(none.captureDirectory, null, "no capture route never borrows rasterDirectory");
  assert.equal(none.captureRoutes.length, 0);
  none.destroy();
  const many = Array.from({ length: 129 }, (_, slot) => ({
    ...f.source(0.3, slot),
    capture: { layoutEntries: [], materialEntries: [{ binding: 0, resource: {} }] },
  }));
  assert.throws(() => new GpuNativeMaterialPublication(f.device, f.registry, many), /at most 128/);
  f.registry.destroy();
});
