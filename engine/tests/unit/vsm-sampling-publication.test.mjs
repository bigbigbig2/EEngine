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

test("R2.06 VsmGeneration separates projection/coverage/content epochs and VsmSamplingPublicationPass drops legacy dirty PSOs", async () => {
  const { VsmGeneration } = await import("../../.test-dist/render/vsm/VsmGeneration.js");
  const gen = new VsmGeneration();
  const scene = {};
  const clips = [
    [-32, -32, 64, 64 / 8192],
    [-64, -64, 128, 128 / 8192]
  ];
  const baseInput = {
    deviceEpoch: 1,
    scene,
    sceneRevision: 1,
    casterRevision: 1,
    instanceRevision: 1,
    sourceRevision: 1,
    sunDirection: [0, 1, 0],
    cameraCut: false,
    clipOriginExtent: clips,
    width: 1280,
    height: 720,
    windWpoActive: true,
    windGeneration: 1
  };
  const s0 = gen.prepare(baseInput);
  gen.commit(s0);
  assert.equal(s0.fullInvalidate, true);

  // Static frame: none of projection/coverage/content epochs advance
  const sStatic = gen.prepare(baseInput);
  gen.commit(sStatic);
  assert.equal(sStatic.projectionEpoch, s0.projectionEpoch);
  assert.equal(sStatic.coverageEpoch, s0.coverageEpoch);
  assert.equal(sStatic.contentEpoch, s0.contentEpoch);
  assert.equal(sStatic.rebuildDepth, false);

  // Wind phase tick only: contentEpoch advances, projectionEpoch & coverageEpoch stay stable
  const sWind = gen.prepare({ ...baseInput, windGeneration: 2 });
  gen.commit(sWind);
  assert.equal(sWind.projectionEpoch, s0.projectionEpoch);
  assert.equal(sWind.coverageEpoch, s0.coverageEpoch);
  assert.equal(sWind.contentEpoch, s0.contentEpoch + 1);
  assert.equal(sWind.rebuildDepth, true);

  // Local caster motion: coverageEpoch & contentEpoch advance, projectionEpoch stays stable
  const sMove = gen.prepare({ ...baseInput, windGeneration: 2, instanceRevision: 2, casterRevision: 2 });
  gen.commit(sMove);
  assert.equal(sMove.projectionEpoch, s0.projectionEpoch);
  assert.equal(sMove.coverageEpoch, s0.coverageEpoch + 1);
  assert.equal(sMove.contentEpoch, sWind.contentEpoch + 1);
  assert.equal(sMove.fullInvalidate, false);

  // Clip remap: coverageEpoch advances, projectionEpoch stays stable
  const shiftedClips = clips.map(([x, y, e, t]) => [x + 1, y, e, t]);
  const sRemap = gen.prepare({
    ...baseInput,
    windGeneration: 2,
    instanceRevision: 2,
    casterRevision: 2,
    clipOriginExtent: shiftedClips
  });
  gen.commit(sRemap);
  assert.equal(sRemap.projectionEpoch, s0.projectionEpoch);
  assert.equal(sRemap.pageQuantumChanged, true);
  assert.equal(sRemap.coverageEpoch, sMove.coverageEpoch + 1);

  // VsmSamplingPublicationPass compiles 5 production PSOs (0 legacy dirty PSOs, +R2.07 audit_sampled_debt) and skips 1542-WG full refresh on incremental delta
  const createdLabels = [];
  const f = fixture();
  const origCreate = f.device.createComputePipelineAsync;
  f.device.createComputePipelineAsync = async (desc) => {
    createdLabels.push(desc.label);
    return origCreate(desc);
  };
  const owner = new VsmSamplingPublicationPass(f.device);
  await owner.preparePipelines();
  assert.equal(createdLabels.length, 5, "must compile only 5 production PSOs without legacy dirty variants");
  assert.equal(createdLabels.some((l) => /legacy/i.test(l)), false, "no legacy dirty PSOs remain");
  assert.equal(createdLabels.some((l) => /audit sampled debt/i.test(l)), true, "R2.07 sampled debt audit PSO prepared");
  owner.addToGraph(f.graph, f.input);
  f.encode().submit();
  assert.deepEqual(f.encode().dispatches, [49]);
  owner.destroy();
});

test("R2.07 sampling publication deletes stale dirty-valid reuse and audits sampled debt when requested/overflow buffers exist", async () => {
  const { VSM_SAMPLING_PUBLICATION_WGSL } = await import(
    "../../.test-dist/shaders/vsm/vsm_sampling_publication.js"
  );
  assert.doesNotMatch(VSM_SAMPLING_PUBLICATION_WGSL, /retain_committed_dirty/u, "unwritten dirty pages must never retain stale valid bits");
  assert.match(VSM_SAMPLING_PUBLICATION_WGSL, /entry\.reserved_0\s*==\s*0u/u);
  assert.match(VSM_SAMPLING_PUBLICATION_WGSL, /fn audit_sampled_debt/u);

  const f = fixture();
  f.resources.requestedPages = { size: 16384 };
  f.resources.overflowCounters = { size: 256 };
  const owner = new VsmSamplingPublicationPass(f.device);
  await owner.preparePipelines();
  owner.addToGraph(f.graph, f.input);
  assert.equal(f.imports.length, 4, "imports requestedPages and overflowCounters for post-commit debt audit");
  const initRun = f.encode();
  assert.deepEqual(initRun.dispatches, [1542, 49, 1, 49], "initialization publishes then runs audit_sampled_debt");
  initRun.submit();
  assert.deepEqual(f.encode().dispatches, [49, 49], "steady frame updates mutated descriptors then runs audit_sampled_debt");
  owner.destroy();
});
