import assert from "node:assert/strict";
import test from "node:test";
import { VSM_MAX_CLIP_LEVELS } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";

globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUBufferUsage = { STORAGE: 128, COPY_SRC: 4 };
const { VsmSamplingPublicationPass, vsmSamplingDescriptorCount } = await import(
  "../../.test-dist/render/vsm/VsmSamplingPublicationPass.js"
);

function fixture() {
  let lose;
  const device = {
    limits: {
      maxStorageBufferBindingSize: 1 << 27,
      maxBufferSize: 1 << 28,
      maxComputeWorkgroupsPerDimension: 65535,
      minStorageBufferOffsetAlignment: 256,
    },
    lost: new Promise((resolve) => {
      lose = resolve;
    }),
    createBindGroupLayout: (value) => value,
    createPipelineLayout: (value) => value,
    createShaderModule: (value) => value,
    createComputePipelineAsync: async (value) => value,
    createBindGroup: (value) => value,
  };
  const reads = [],
    writes = [],
    imports = [],
    callbacks = [];
  const descriptorBuffer = { size: 1579008 };
  const spatialBuffer = { size: 32768 };
  const buffers = new Map([
    [1, { size: 512 }],
    [2, { size: 1579008 }],
    [4, { size: 65536 }],
  ]);
  let nextId = 10;
  const graph = {
    import_resource(name, descriptor, buffer) {
      const id = nextId++;
      imports.push({ name, descriptor, buffer, id });
      buffers.set(id, buffer);
      return id;
    },
    add(name, data, encode) {
      callbacks.push({ name, data, encode });
      return {
        read(id) {
          reads.push(id);
        },
        write(id) {
          const version = nextId++;
          writes.push({ id, version });
          buffers.set(version, buffers.get(id));
          return version;
        },
      };
    },
  };
  const resources = {
    samplingDescriptorEpoch: 1,
    getBuffer(name) {
      assert.ok(["samplingDescriptors", "spatialCoverage"].includes(name));
      return name === "samplingDescriptors" ? descriptorBuffer : spatialBuffer;
    },
    spatialUpdated() { return false; },
  };
  const input = {
    resources,
    mutations: 4,
    pages: 128,
    levels: 6,
    constants: 1,
    pageTable: 2,
    contentVersion: 3,
  };
  const encode = () => {
    const dispatches = [],
      finished = [];
    callbacks[0].encode(
      callbacks[0].data,
      { get: (id) => buffers.get(id) },
      {
        encoder: {
          onFinished: { addOne: (fn) => finished.push(fn) },
          beginComputePass() {
            return {
              setPipeline() {},
              setBindGroup() {},
              dispatchWorkgroups(n) {
                dispatches.push(n);
              },
              end() {},
            };
          },
        },
      },
    );
    return { dispatches, submit: () => finished.forEach((fn) => fn()) };
  };
  return { device, graph, reads, writes, imports, callbacks, resources, input, encode, lose };
}

test("sampling publication updates the persistent descriptor owner after content commit", async () => {
  const f = fixture(),
    owner = new VsmSamplingPublicationPass(f.device);
  await owner.preparePipelines();
  assert.equal(vsmSamplingDescriptorCount(128, 6), 98688);
  assert.equal(vsmSamplingDescriptorCount(17, 2), 2 * (17 * 17 + 4));
  const result = owner.addToGraph(f.graph, f.input);
  assert.deepEqual(f.reads, [1, f.imports[1].id, 2, 3]);
  assert.equal(f.imports.length, 2);
  assert.equal(f.imports[0].buffer.size, 1579008);
  assert.deepEqual(
    f.writes.map((write) => write.id),
    [4, f.imports[0].id],
  );
  assert.equal(result, f.writes[1].version);
  assert.notEqual(result, f.imports[0].id, "consumer receives the post-publication resource version");

  const aborted = f.encode();
  assert.deepEqual(aborted.dispatches, [1542, 49, 1]);
  const retry = f.encode();
  assert.deepEqual(retry.dispatches, [1542, 49, 1], "an unsubmitted initialization must retry");
  retry.submit();
  assert.deepEqual(f.encode().dispatches, [49], "submitted descriptors only process mutations");
  f.resources.spatialUpdated = () => true;
  assert.deepEqual(f.encode().dispatches, [1542, 49], "spatial changes refresh descriptors even without depth mutations");
  f.resources.spatialUpdated = () => false;
  f.resources.samplingDescriptorEpoch++;
  assert.deepEqual(f.encode().dispatches, [1542, 49, 1], "a new resource epoch must initialize completely");
  owner.destroy();
  assert.throws(() => f.encode(), /destroyed before encoding/);
});

test("sampling capacity and device loss reject before importing graph products", async () => {
  const f = fixture(),
    owner = new VsmSamplingPublicationPass(f.device);
  assert.throws(() => vsmSamplingDescriptorCount(0, 6), RangeError);
  assert.throws(() => vsmSamplingDescriptorCount(128, VSM_MAX_CLIP_LEVELS + 1), RangeError);
  assert.equal(vsmSamplingDescriptorCount(128, VSM_MAX_CLIP_LEVELS), 16448 * VSM_MAX_CLIP_LEVELS);
  f.device.limits.maxStorageBufferBindingSize = 256;
  assert.throws(() => owner.addToGraph(f.graph, f.input), /capacity/);
  assert.equal(f.imports.length, 0);
  f.lose({ reason: "unknown" });
  await Promise.resolve();
  assert.throws(() => owner.addToGraph(f.graph, f.input), /destroyed/);
  assert.equal(f.imports.length, 0);
  owner.destroy();
});
