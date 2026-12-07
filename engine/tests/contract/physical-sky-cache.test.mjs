import assert from "node:assert/strict";
import test from "node:test";
import { PhysicalSkyIblResources } from "../../.test-dist/render/environment/PhysicalSkyIblResources.js";
import { stableClearSkyProbeAnchor } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";

globalThis.GPUTextureUsage = { STORAGE_BINDING: 1, TEXTURE_BINDING: 2 };
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 8 };
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };

test("clear-sky probe anchor absorbs sub-cell camera jitter without hiding real movement", () => {
  const a = stableClearSkyProbeAnchor([72.000001, 50.000002, 92.000003], 0.001);
  const b = stableClearSkyProbeAnchor([72.000004, 50.000005, 92.000006], 0.001);
  assert.deepEqual(a, b);
  assert.deepEqual(a, [100, 50, 100]);
  assert.notDeepEqual(stableClearSkyProbeAnchor([151, 50, 92], 0.001), a);
  assert.notDeepEqual(stableClearSkyProbeAnchor([72, 55, 92], 0.001), a);
  assert.deepEqual(stableClearSkyProbeAnchor([72, 50, 120], 0.0005), [0, 50, 200]);
  assert.deepEqual(stableClearSkyProbeAnchor([210, 13, 0], 0.001, 400, 20), [400, 20, 0]);
  assert.throws(() => stableClearSkyProbeAnchor([0, 0, 0], 0), /positive world scale/);
  assert.throws(() => stableClearSkyProbeAnchor([Infinity, 0, 0], 0.001), /finite/);
  assert.throws(() => stableClearSkyProbeAnchor([0, 0, 0], 0.001, 0, 5), /positive/);
  assert.throws(() => stableClearSkyProbeAnchor([0, 0, 0], 0.001, 100, 0), /positive/);
});

async function fixture() {
  const textures = [];
  const passes = [];
  let failTexture = null;
  const device = {
    limits: { maxTextureDimension2D: 4096, maxComputeWorkgroupsPerDimension: 65535 },
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule: (descriptor) => descriptor,
    createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: (descriptor) => descriptor,
    createBuffer(descriptor) {
      const data = new ArrayBuffer(descriptor.size);
      return { getMappedRange: () => data, unmap() {}, destroy() {} };
    },
    createTexture(descriptor) {
      if (failTexture === descriptor.label) throw new Error("injected allocation failure");
      const texture = {
        label: descriptor.label,
        destroyed: false,
        destroyCalls: 0,
        createView: () => ({ texture }),
        destroy() {
          this.destroyed = true;
          this.destroyCalls++;
        },
      };
      textures.push(texture);
      return texture;
    },
  };
  const encoder = {
    beginComputePass(descriptor) {
      passes.push(descriptor.label);
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
  };
  const luts = { transmittance: {}, multiScattering: {}, worldSkyView: {} };
  const parameters = { size: 208 };
  const sampler = {};
  const snapshot = {
    lutGeneration: 1,
    worldToUnit: 0.001,
    sunDirectionWorld: [0, 1, 0],
    skyLuminanceScale: 1,
  };
  const owner = new PhysicalSkyIblResources(device);
  await owner.preparePipelines();
  return {
    owner,
    textures,
    passes,
    parameters,
    luts,
    sampler,
    snapshot,
    record(position, input = snapshot, sources = luts, sampling = sampler) {
      const before = passes.length;
      owner.record(encoder, parameters, sources, sampling, input, position);
      return passes.length - before;
    },
    encoder,
    fail(label) {
      failTexture = label;
    },
  };
}

test("sky revisit publishes immutable output without re-encoding; aborted hits preserve the active probe", async () => {
  const f = await fixture();
  assert.equal(f.record([0, 0, 0]), 18);
  const a = f.owner.views;
  assert.equal(a.radiance.texture.label, "PhysicalSkyIBL/source radiance");
  assert.notEqual(a.radiance.texture, a.specular.texture, "GI radiance is not GGX prefiltered");
  f.owner.commit(Promise.resolve());
  assert.equal(f.record([25, 0, 0]), 17);
  const b = f.owner.views;
  f.owner.commit(Promise.resolve());
  assert.equal(f.record([0, 0, 0]), 0);
  assert.equal(f.owner.views.specular, a.specular);
  assert.equal(f.owner.views.radiance, a.radiance);
  f.owner.abort();
  assert.equal(f.owner.views.specular, b.specular);
  assert.equal(a.specular.texture.destroyed, false);
  assert.equal(f.record([0, 0, 0]), 0);
  f.owner.commit(Promise.resolve());
  assert.equal(f.owner.views.diffuse, a.diffuse);
  f.owner.destroy();
  await Promise.resolve();
  assert.ok(f.textures.every((texture) => texture.destroyCalls === 1));
});

test("clear-sky IBL freeze reuses the last committed probe until updates resume", async () => {
  const f = await fixture();
  f.owner.clearSkyUpdatesEnabled = false;
  assert.equal(f.record([0, 0, 0]), 18, "the first probe still initializes the frozen path");
  const active = f.owner.views;
  f.owner.commit(Promise.resolve());

  assert.equal(
    f.record([100, 0, 0], { ...f.snapshot, skyLuminanceScale: 2 }),
    0,
  );
  assert.equal(f.owner.views.specular, active.specular);
  assert.equal(f.owner.views.diffuse, active.diffuse);
  f.owner.commit(Promise.resolve());

  f.owner.clearSkyUpdatesEnabled = true;
  assert.equal(f.record([100, 0, 0]), 17);
  assert.notEqual(f.owner.views.specular, active.specular);
  f.owner.abort();
  f.owner.destroy();
});

test("sky cache is four-entry LRU; eviction waits for the covering submission fence", async () => {
  const f = await fixture();
  const outputs = [];
  for (const x of [0, 25, 50, 75]) {
    f.record([x, 0, 0]);
    outputs.push(f.owner.views.specular.texture);
    f.owner.commit(Promise.resolve());
  }
  f.record([0, 0, 0]);
  f.owner.commit(Promise.resolve());
  assert.equal(f.record([100, 0, 0]), 17);
  let complete;
  f.owner.commit(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  assert.ok(outputs.every((texture) => !texture.destroyed));
  complete();
  await Promise.resolve();
  assert.equal(outputs[1].destroyed, true);
  assert.equal(outputs[0].destroyed, false);
  assert.equal(f.record([0, 0, 0]), 0);
  f.owner.abort();
  assert.equal(f.record([25, 0, 0]), 17);
  f.owner.abort();
  f.owner.destroy();
});

test("sky cache key includes exact producer values, LUT identity and sampler", async () => {
  const f = await fixture();
  f.record([0, 0, 0]);
  f.owner.commit(Promise.resolve());
  for (const [position, snapshot, luts, sampler] of [
    [[0, 0, 0], { ...f.snapshot, skyLuminanceScale: 1.0001 }, f.luts, f.sampler],
    [[0, 0, 0], { ...f.snapshot, sunDirectionWorld: [0.0001, 1, 0] }, f.luts, f.sampler],
    [[0, 0, 0], { ...f.snapshot, worldToUnit: 0.002 }, f.luts, f.sampler],
    [[0, 0, 0], { ...f.snapshot, lutGeneration: 2 }, f.luts, f.sampler],
    [[0, 0, 0], f.snapshot, { ...f.luts, worldSkyView: {} }, f.sampler],
    [[0, 0, 0], f.snapshot, f.luts, {}],
    [[-0, 0, 0], f.snapshot, f.luts, f.sampler],
  ]) {
    assert.equal(f.record(position, snapshot, luts, sampler), 17);
    f.owner.abort();
  }
  assert.equal(f.record([0, 0, 0]), 0);
  f.owner.abort();
  f.owner.destroy();
});

test("failed sky allocation rolls back partial resources and allows retry", async () => {
  const f = await fixture();
  f.record([0, 0, 0]);
  f.owner.commit(Promise.resolve());
  const active = f.owner.views.specular;
  f.fail("PhysicalSkyIBL/diffuse atlas");
  assert.throws(() => f.record([25, 0, 0]), /allocation failure/);
  assert.equal(f.owner.hasPending, false);
  assert.equal(f.owner.views.specular, active);
  assert.ok(f.textures.slice(-2).every((texture) => texture.destroyed));
  f.fail(null);
  assert.equal(f.record([25, 0, 0]), 17);
  f.owner.abort();
  f.owner.destroy();
});

test("destroy includes cached, pending and fence-retired probes exactly once", async () => {
  const f = await fixture();
  let complete;
  const done = new Promise((resolve) => {
    complete = resolve;
  });
  for (const x of [0, 25, 50, 75, 100]) {
    f.record([x, 0, 0]);
    f.owner.commit(done);
  }
  f.record([125, 0, 0]);
  f.owner.destroy();
  f.owner.destroy();
  complete();
  await Promise.resolve();
  assert.ok(f.textures.every((texture) => texture.destroyCalls === 1));
  assert.throws(() => f.record([0, 0, 0]), /destroyed/);
});

test("same-command probes retain independent immutable products and capacity rejects before allocation", async () => {
  const f = await fixture();
  f.record([0, 0, 0]);
  const first = f.owner.views;
  f.record([1, 0, 0]);
  const second = f.owner.views;
  assert.notEqual(first.specular, second.specular);
  assert.notEqual(first.diffuse, second.diffuse);
  f.record([2, 0, 0]);
  f.record([3, 0, 0]);
  const allocated = f.textures.length;
  assert.throws(() => f.record([4, 0, 0]), /four admitted/);
  assert.equal(f.textures.length, allocated);
  f.owner.abort();
  assert.equal(f.owner.ready, false);
  for (const x of [0, 1, 2, 3]) f.record([x, 0, 0]);
  f.owner.commit(Promise.resolve());
  const passes = f.passes.length;
  for (const x of [0, 1, 2, 3]) f.record([x, 0, 0]);
  assert.equal(f.passes.length, passes);
  f.owner.commit(Promise.resolve());
  f.owner.destroy();
});

test("DFG is shared per device and remains alive while another world owns it", async () => {
  const f = await fixture();
  const second = new PhysicalSkyIblResources(f.owner.device);
  await second.preparePipelines();
  f.record([0, 0, 0]);
  f.owner.commit(Promise.resolve());
  const dfg = f.owner.views.dfg.texture;
  f.owner.destroy();
  assert.equal(dfg.destroyed, false);
  second.destroy();
  assert.equal(dfg.destroyCalls, 1);
});

test("cloud IBL freezes solar, publishes only complete generations and retries aborted stages", async () => {
  const f = await fixture();
  await f.owner.prepareCloudPipelines();
  const scope = {};
  const cloud = (key, time) => ({
    key,
    sampledTime: time,
    parameters: {},
    shadow: {},
    totalTau: {},
    weather: {},
    shape: {},
    detail: {},
    sampler: {},
    irradiance: {},
  });
  const holds = new Set();
  const solar = {
    retain(value) {
      assert.ok(!holds.has(value));
      holds.add(value);
    },
    releaseSelection(value) {
      assert.ok(holds.delete(value));
    },
  };
  const snap = {
    ...f.snapshot,
    source: "physical",
    weather: { revision: 1 },
    sunIrradiance: [1, 1, 1],
    solarEnabled: true,
    timeSeconds: 0,
  };
  const record = (time, c) =>
    f.owner.record(f.encoder, f.parameters, f.luts, f.sampler, { ...snap, timeSeconds: time }, [0, 0, 0], c, scope, solar);
  const first = record(0, cloud("initial", 0));
  f.owner.commit(Promise.resolve());
  assert.equal(holds.size, 0);
  const frozen = cloud("frozen", 0.1);
  const before = f.passes.length;
  assert.equal(record(0.1, frozen).specularTexture, first.specularTexture);
  f.owner.abort();
  assert.equal(holds.size, 0);
  assert.equal(record(0.1, frozen).specularTexture, first.specularTexture);
  f.owner.commit(Promise.resolve());
  assert.equal(holds.size, 1);
  record(0.11, cloud("ignored-current", 0.11));
  f.owner.abort();
  assert.equal(holds.size, 1, "aborted continuation preserves frozen generation");
  for (const time of [0.11, 0.12, 0.13, 0.14, 0.15]) {
    assert.equal(record(time, cloud(String(time), time)).specularTexture, first.specularTexture);
    f.owner.commit(Promise.resolve());
  }
  assert.equal(holds.size, 0);
  const complete = record(0.16, cloud("latest", 0.16));
  assert.notEqual(complete.specularTexture, first.specularTexture);
  assert.equal(
    f.passes.slice(before).filter((label) => label.includes("sky radiance")).length,
    6,
    "two aborted capture attempts plus four committed tiles",
  );
  f.owner.commit(Promise.resolve());
  f.owner.destroy();
});

test("removed cloud View releases a frozen pending solar snapshot after the frame boundary", async () => {
  const f = await fixture();
  await f.owner.prepareCloudPipelines();
  const scope = {},
    holds = new Set();
  const solar = {
    retain(value) {
      holds.add(value);
    },
    releaseSelection(value) {
      assert.ok(holds.delete(value));
    },
  };
  const clouds = (time) => ({
    key: String(time),
    sampledTime: time,
    parameters: {},
    shadow: {},
    totalTau: {},
    weather: {},
    shape: {},
    detail: {},
    sampler: {},
    irradiance: {},
  });
  const record = (time) =>
    f.owner.record(
      f.encoder,
      f.parameters,
      f.luts,
      f.sampler,
      { ...f.snapshot, timeSeconds: time, weather: { revision: 1 } },
      [0, 0, 0],
      clouds(time),
      scope,
      solar,
    );
  record(0);
  f.owner.commit(Promise.resolve());
  record(0.1);
  f.owner.commit(Promise.resolve());
  assert.equal(holds.size, 1);
  f.owner.retireUnusedScopes(Promise.resolve());
  assert.equal(holds.size, 0);
  assert.equal(f.owner.evidence.scopes, 0);
  f.owner.destroy();
});

test("Schmitt-trigger clear-sky anchor suppresses boundary hover chatter until 0.75 * step", () => {
  const prior = stableClearSkyProbeAnchor([49, 2, 0], 0.001);
  assert.deepEqual(prior, [0, 0, 0]);
  // Hovering at 51m..75m stays pinned to [0, 0, 0] instead of flipping back and forth to 100m.
  assert.deepEqual(stableClearSkyProbeAnchor([51, 2, 0], 0.001, 100, 5, prior), [0, 0, 0]);
  assert.deepEqual(stableClearSkyProbeAnchor([74.9, 3.74, 0], 0.001, 100, 5, prior), [0, 0, 0]);
  // Crossing > 75m horizontal or > 3.75m vertical commits the new cell cleanly.
  const shifted = stableClearSkyProbeAnchor([75.1, 3.8, 0], 0.001, 100, 5, prior);
  assert.deepEqual(shifted, [100, 5, 0]);
  // Hovering back down to 51m now stays pinned to [100, 5, 0] (zero oscillation!).
  assert.deepEqual(stableClearSkyProbeAnchor([51, 2.5, 0], 0.001, 100, 5, shifted), [100, 5, 0]);
});

test("scoped clear-sky builds synchronously on frame 0 and slices live updates across 6 balanced stages", async () => {
  const f = await fixture();
  const scope = {};
  const recordScoped = (pos, snap = f.snapshot, reset = false) => {
    const before = f.passes.length;
    const selection = f.owner.record(f.encoder, f.parameters, f.luts, f.sampler, snap, pos, null, scope, undefined, reset);
    return { selection, count: f.passes.length - before, labels: f.passes.slice(before) };
  };

  // Frame 0: synchronous full build (DFG + radiance + 7 source mips + diffuse + 8 GGX mips = 18 passes).
  const initial = recordScoped([0, 0, 0]);
  assert.equal(initial.count, 18);
  f.owner.commit(Promise.resolve());
  const initialSpecular = initial.selection.specularTexture;

  // Cache hit at same anchor/sun: 0 passes.
  const hit = recordScoped([0, 0, 0]);
  assert.equal(hit.count, 0);
  assert.equal(hit.selection.specularTexture, initialSpecular);
  f.owner.commit(Promise.resolve());

  // Live anchor shift to [100, 0, 0]: 6 progressive stages (0..5), serving initialSpecular until stage 5 commits.
  const expectedStagePassCounts = [1, 8, 2, 1, 1, 5];
  for (let stage = 0; stage < 6; stage++) {
    const step = recordScoped([100, 0, 0]);
    assert.equal(step.count, expectedStagePassCounts[stage], `stage ${stage} pass count`);
    assert.equal(step.selection.specularTexture, initialSpecular, `stage ${stage} keeps prior active probe`);
    if (stage === 2) {
      // Inject mid-flight abort at stage 2 and confirm rollback replays stage 2 cleanly.
      f.owner.abort();
      const retry = recordScoped([100, 0, 0]);
      assert.equal(retry.count, expectedStagePassCounts[stage], "aborted stage 2 replays cleanly");
      assert.equal(retry.selection.specularTexture, initialSpecular);
    }
    f.owner.commit(Promise.resolve());
  }

  // Frame after stage 5 commits: new probe is active and hits cache with 0 passes!
  const updated = recordScoped([100, 0, 0]);
  assert.equal(updated.count, 0);
  assert.notEqual(updated.selection.specularTexture, initialSpecular);
  f.owner.commit(Promise.resolve());

  // Admitting 5 distinct scopes in one batch throws before allocating a 5th scope.
  const batchScopes = [scope, {}, {}, {}, {}];
  assert.throws(() => {
    for (const item of batchScopes) {
      f.owner.record(f.encoder, f.parameters, f.luts, f.sampler, f.snapshot, [100, 0, 0], null, item);
    }
  }, /four admitted/);
  f.owner.abortIfPending();
  f.owner.destroy();
});
