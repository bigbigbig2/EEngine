import { ScgiReceiverSnapshot } from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { scgiReceiverFixture } from "./scgi-fixture.mjs";
import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiCache } from "../../.test-dist/render/gi/ScgiCache.js";
import { ScgiInvalidation } from "../../.test-dist/render/gi/ScgiInvalidation.js";
import { packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { ScgiFilter } from "../../.test-dist/render/gi/ScgiFilter.js";
import { packScgiRecord } from "../../.test-dist/render/gi/ScgiAbi.js";
import { scgiGraphics, scgiCommand } from "./scgi-fixture.mjs";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const settings = {
  originEpoch: 1,
  camera: [0, 0, 0],
  voxelSize: 1,
  bounceEnabled: true,
  evictionAge: 3,
  normalCosine: 0.9,
  planeDistanceScale: 0.02,
  updateAge: 1,
  varianceThreshold: 1
};
const filterSettings = {
  geometryEpoch: 1,
  filterEpoch: 1,
  spatial: false,
  post: false,
  spatialRadius: 1,
  normalCosine: 0.9,
  planeDistanceScale: 0.02,
  shortHysteresis: 0.5,
  longHysteresis: 0.98,
  driftScale: 0.25,
  maximumAge: 120,
  invalidDecay: 0.8,
  revisionDecay: 0.5
};
function request(x = 0.25, revision = 1, primitive = 0, z = 0.25, instance = 1) {
  return packScgiRecord("request", {
    positionRadius: [x, 0.25, z, 0],
    normal: [0, 0, 1],
    source: 0,
    identity: [instance, 1, 0, 1, 1, 1, 1, 1, 0, 0, revision, 0],
    cellRankPixelStatus: [0, 0, 0, 1],
    identityTail: [primitive, 0, 0, 0]
  });
}
// Independent f64 cell model, literal rotation/profile rules, no production helper.
function cellFor(position, profile, camera = [0, 0, 0], voxel = 1) {
  const n = [0.888, 0.41629, 0.19536];
  const d = n.reduce((sum, v) => sum + Math.abs(v), 0);
  const bin =
    Math.min(3, Math.floor(((n[1] / d) * 0.5 + 0.5) * 4)) * 4 +
    Math.min(3, Math.floor(((n[0] / d) * 0.5 + 0.5) * 4));
  for (let c = 0; c < profile.cascades; c++) {
    const size = voxel * 2 ** c,
      radius = size * (profile.resolution * 0.5 - 0.5);
    if (position.reduce((sum, v, i) => sum + (v - camera[i]) ** 2, 0) >= radius ** 2) continue;
    const coord = position.map((v) => Math.floor(v / size));
    const mod = coord.map((v) => ((v % profile.resolution) + profile.resolution) % profile.resolution);
    return (
      (c * profile.resolution ** 3 + (mod[0] * profile.resolution + mod[1]) * profile.resolution + mod[2]) *
        16 +
      bin
    );
  }
  return 0xffffffff;
}

export async function runScgiCacheGpuOracle(device) {
  const graphics = scgiGraphics(device),
    owners = [],
    invalidators = [],
    resources = [],
    results = [];
  let submissions = 0;
  async function create(overrides = {}) {
    const profile = {
      width: 7,
      height: 5,
      resolution: 8,
      cascades: 2,
      patches: 8,
      requests: 16,
      bounceRequests: 4,
      updates: 4,
      rayBatch: 8,
      ...overrides
    };
    const runtime = new ScgiRuntime(device, owners.length + 1);
    owners.push(runtime);
    const plan = await runtime.configure(
      { enabled: true, hasGeometry: true, hasLitMaterials: true },
      profile
    );
    return {
      runtime,
      plan,
      profile,
      cache: await ScgiCache.create(device, plan),
      filter: await ScgiFilter.create(device, plan)
    };
  }
  async function step(owner, frame, requests = [], options = {}) {
    const command = scgiCommand(graphics);
    const tx = owner.runtime.prepare(command, { scene: options.scene ?? 1, view: 1 });
    owner.runtime.encode(tx);
    if (!options.anchor && !options.representatives) {
      await scgiReceiverFixture(tx);
    }
    const { world, privateScratch: scratch } = tx.publication;
    const upload = [];
    function put(buffer, offset, values, Type = Uint32Array) {
      upload.push({
        destination: buffer,
        destinationOffset: offset,
        bytes: new Uint8Array(new Type(values).buffer)
      });
    }
    requests.forEach((bytes, i) =>
      upload.push({
        destination: scratch.buffer,
        destinationOffset: scratch.plan.ranges.requests.offset + i * 112,
        bytes
      })
    );
    put(scratch.buffer, scratch.plan.ranges.cacheControl.offset, [requests.length]);
    options.write?.({ world, scratch, put });
    command.uploadRegions(upload);
    if (options.representatives) {
      const { invalidator, source, material } = options.representatives;
      const snapshot = await ScgiReceiverSnapshot.create(
        device,
        source.count,
        undefined,
        source.physicalSlots
      );
      snapshot.encode(command, source.sourceSnapshot, source.identitySnapshot, material);
      owner.runtime.attachReceiverSnapshot(tx, snapshot);
      command.observeSubmission({
        submitted: (fence) => snapshot.release(fence),
        aborted: () => snapshot.release(),
        failed: () => {}
      });
      if (options.representatives.track) {
        invalidator.encode(tx, source, options.representatives.materialEpoch ?? 1, 0.25);
      }
      invalidator.encodeRepresentatives(tx, source, material);
    }
    owner.cache.encode(tx, { ...settings, ...options.settings, frame });
    if (options.bounces) {
      const bytes = new Uint8Array(options.bounces.length * 112);
      options.bounces.forEach((record, i) => bytes.set(record, i * 112));
      command.uploadRegions([
        { destination: scratch.buffer, destinationOffset: scratch.plan.ranges.bounceRequests.offset, bytes },
        {
          destination: world.buffer,
          destinationOffset: 80,
          bytes: new Uint8Array(new Uint32Array([options.bounces.length]).buffer)
        }
      ]);
    }
    // Synthetic complete raw streams isolate cache/filter/version contracts.
    // They do not replace production geometry or transport in the Renderer.
    tx.publication.estimateComplete = true;
    owner.cache.encodeBounce(tx);
    if (options.raw) {
      const words = new Uint32Array(owner.profile.updates * 16);
      for (let i = 0; i < owner.profile.updates; i++) {
        new Float32Array(words.buffer).set([1, 2, 3], i * 16);
        words.set([16, 2, 1, 0], i * 16 + 12);
      }
      command.uploadRegions([
        {
          destination: scratch.buffer,
          destinationOffset: scratch.plan.ranges.raw.offset,
          bytes: new Uint8Array(words.buffer)
        }
      ]);
    }
    if (options.anchor) {
      const identity = [1, 1, 0, 1, 1, 1, 1, 1, 0, 0, options.anchor.revision, 0, 0, 0, 0, 0];
      if (!tx.publication.receiverSnapshot) {
        await scgiReceiverFixture(tx, [identity]);
      }
      const anchor = packScgiRecord("anchor", {
        positionValid: [0.75, 0.25, 0.25, 1],
        normal: [0, 0, 1],
        sourcePixel: 0,
        depth: 1,
        reserved: [0, 0, 0],
        receiverReference: [0, 1, 0, 0]
      });
      command.uploadRegions([
        { destination: tx.publication.anchors[0].buffer, destinationOffset: 0, bytes: anchor }
      ]);
    }
    owner.filter.encode(tx, { ...filterSettings, frame });
    if (options.abort) {
      command.abort();
      return null;
    }
    const total = world.buffer.size + scratch.buffer.size + tx.publication.candidateNumeric.buffer.size + 64;
    const read = device.createBuffer({
      size: total,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    command.copyBufferToBuffer(world.buffer, 0, read, 0, world.buffer.size);
    command.copyBufferToBuffer(scratch.buffer, 0, read, world.buffer.size, scratch.buffer.size);
    command.copyBufferToBuffer(
      tx.publication.candidateNumeric.buffer,
      0,
      read,
      world.buffer.size + scratch.buffer.size,
      tx.publication.candidateNumeric.buffer.size
    );
    command.copyBufferToBuffer(
      tx.publication.candidateWorldField.segments[0].buffer,
      0,
      read,
      total - 64,
      64
    );
    command.finish();
    submissions++;
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const bytes = read.getMappedRange().slice(0);
    read.unmap();
    read.destroy();
    const u = new Uint32Array(bytes),
      f = new Float32Array(bytes);
    const control = Array.from(
      u.slice(
        (world.buffer.size + scratch.plan.ranges.cacheControl.offset) / 4,
        (world.buffer.size + scratch.plan.ranges.cacheControl.offset) / 4 + 64
      )
    );
    const live = [];
    const map = owner.plan.world.ranges.map.offset / 4;
    for (let slot = 0; slot < owner.profile.patches; slot++) {
      const at = owner.plan.world.ranges.patches.offset / 4 + slot * 76;
      if (u[owner.plan.world.ranges.cacheState.offset / 4 + slot * 4 + 3] === 0) continue;
      const cell = u[at + 20];
      check(
        u[map + cell * 2] === slot && u[map + cell * 2 + 1] === u[at + 23],
        "cell/slot/generation bijection"
      );
      check(
        Math.floor(cell / 4) ===
          cellFor(
            Array.from(f.slice(at, at + 3)),
            owner.profile,
            options.settings?.camera,
            options.settings?.voxelSize
          ),
        "independent spatial address"
      );
      live.push({
        slot,
        at,
        cell,
        generation: u[at + 23],
        version: u[at + 31],
        revision: u[at + 18],
        primitive: u[at + 72],
        rank: u[at + 68],
        x: f[at],
        z: f[at + 2],
        count: u[at + 24],
        effective: u[at + 39],
        serial: [u[at + 25], u[at + 26]],
        access: u[at + 28]
      });
    }
    check(control[2] === live.length && u[18] === live.length, "exact live count");
    if (!options.allowFault) {
      check(control[9] === 0 && u[15] === 0, "no cache/numeric fault");
    }
    const updates = Array.from(
      u.slice(
        (world.buffer.size + scratch.plan.ranges.updateList.offset) / 4,
        (world.buffer.size + scratch.plan.ranges.updateList.offset) / 4 + control[28]
      )
    );
    check(
      new Set(updates).size === updates.length && updates.every((slot) => live.some((p) => p.slot === slot)),
      "unique live update list"
    );
    return {
      u,
      f,
      live,
      control,
      updates,
      world: world.buffer,
      numeric: tx.publication.candidateNumeric.buffer,
      fieldValid: (u[total / 4 - 17] & 3) === 3
    };
  }
  try {
    let owner = await create();
    let state = await step(owner, 1, [request()], { raw: true });
    check(
      state.live.length === 1 && state.live[0].count === 1,
      "real filter consumes allocated representative"
    );
    const slot = state.live[0].slot,
      generation = state.live[0].generation,
      version = state.live[0].version,
      world = state.world;
    state = await step(owner, 2, [request(0.75, 1, 1)], { raw: true });
    check(
      state.world === world &&
        state.live[0].slot === slot &&
        state.live[0].generation === generation &&
        state.live[0].version === version,
      "stable slot/world and compatible triangle history"
    );
    check(
      state.live[0].x === 0.25 && state.live[0].primitive === 0 && state.live[0].count === 2,
      "compatible demand keeps the exact numerical representative and history"
    );
    state = await step(owner, 3, [request(0.75, 2)], { anchor: { revision: 1 } });
    check(
      state.live[0].revision === 2 && state.live[0].version === version + 1 && state.live[0].count === 0,
      "material revision replaces and invalidates transport"
    );
    check(!state.fieldValid, "old-revision lookup cannot borrow/touch replacement");
    const committed = owner.runtime.activeGeneration;
    await step(owner, 4, [request(0.5, 3)], { abort: true });
    check(owner.runtime.activeGeneration === committed, "abort does not advance publication");
    state = await step(owner, 4, [request(0.75, 2)]);
    check(
      state.live[0].revision === 2 && state.live[0].version === version + 1,
      "retry does not expose aborted in-place writes"
    );
    state = await step(owner, 5, [request(0.75, 2, 0, 0.5)]);
    check(
      state.live.length === 2 &&
        state.live.some((patch) => patch.z === 0.25 && patch.version === version + 1) &&
        state.live.some((patch) => patch.z === 0.5 && patch.count === 0) &&
        new Set(state.live.map((patch) => patch.cell)).size === 2,
      "parallel planes coexist in separate exact owner layers without borrowing history"
    );
    results.push(
      "stable world/slot, cross-triangle refresh, revision replacement, thin-plane rejection, actual filter and abort/retry"
    );

    owner = await create();
    state = await step(owner, 1, [request(0.01)], { raw: true });
    const original = state.live[0];
    state = await step(owner, 2, [request(0.5, 1, 1)], { raw: true });
    check(
      state.live[0].x === Math.fround(0.01) &&
        state.live[0].primitive === 0 &&
        state.live[0].version === original.version &&
        state.live[0].generation === original.generation &&
        state.live[0].count === 2 &&
        state.live[0].effective === 2,
      "healthy representative retains its exact spatial history despite center improvement"
    );
    const centeredVersion = state.live[0].version;
    state = await step(owner, 3, [request(0.75, 1, 2)], { raw: true });
    check(
      state.live[0].x === Math.fround(0.01) &&
        state.live[0].primitive === 0 &&
        state.live[0].count === 3 &&
        state.live[0].version === centeredVersion,
      "worse winner only touches the stable representative"
    );
    owner = await create();
    const cornerRequest = request(0.99);
    new Float32Array(cornerRequest.buffer, cornerRequest.byteOffset)[1] = 0.99;
    const startRequest = request(0.01);
    new Float32Array(startRequest.buffer, startRequest.byteOffset)[1] = 0.01;
    state = await step(owner, 1, [startRequest], { raw: true });
    const cornerVersion = state.live[0].version;
    state = await step(owner, 2, [cornerRequest], { raw: true });
    check(
      state.live[0].x === Math.fround(0.01) &&
        state.live[0].version === cornerVersion &&
        state.live[0].count === 2,
      "same-cell tangent distance beyond reconstruction footprint does not evict healthy same-surface owner"
    );
    owner = await create();
    state = await step(owner, 1, [request(0.5)]);
    const failedAt = state.live[0].at;
    // Explicit real failed-cohort input; no filter history is fabricated.
    state = await step(owner, 2, [request(0.75)], {
      write: ({ world, put }) => {
        put(world.buffer, failedAt * 4 + 70 * 4, [8]);
        put(world.buffer, failedAt * 4 + 25 * 4, [123, 7]);
      }
    });
    check(state.live[0].x === 0.5, "failed representative cannot churn before retry age");
    state = await step(owner, 9, [request(0.75)]);
    check(
      state.live[0].x === 0.75 &&
        state.live[0].count === 0 &&
        state.live[0].effective === 0 &&
        state.live[0].serial[0] === 123 &&
        state.live[0].serial[1] === 7,
      "age-bounded failed representative may relocate without advancing or resetting attempt serial"
    );
    results.push(
      "healthy spatial history retention, stable compatible touch and bounded failed-origin retry"
    );

    owner = await create();
    state = await step(owner, 1, [request()], { bounces: [request(1.25)] });
    check(
      state.live.length === 2 && state.live.some((p) => p.rank === 1 && p.count === 0),
      "same-submit rank1 allocation without fake numeric"
    );
    const bounce = state.live.find((p) => p.rank === 1);
    check(!state.updates.includes(bounce.slot), "new rank1 waits until next update plan");
    state = await step(owner, 2, [request()], { raw: true });
    check(
      state.updates.includes(bounce.slot) && state.live.find((p) => p.slot === bounce.slot).count === 1,
      "rank1 estimable next frame"
    );
    for (let frame = 3; frame <= 10; frame++)
      state = await step(owner, frame, [request()], { bounces: [request(1.25)], raw: true });
    check(
      state.live.some((p) => p.slot === bounce.slot && p.access === 10),
      "rank1 compatible demand keeps alive beyond eviction age"
    );
    state = await step(owner, 11, [request()], { bounces: [request(0.75, 99)] });
    check(
      state.live.find((p) => p.slot === 0).revision === 1,
      "post estimator cannot replace selected rank0"
    );
    results.push(
      "same-submit rank1, next-frame estimation, keepalive and selected representative protection"
    );

    owner = await create({ patches: 2, updates: 1 });
    state = await step(owner, 1, [request(), request(1.25), request(2.25)]);
    check(
      state.live.length === 2 && state.control[5] === 1,
      "capacity overflow explicit, no truncation of valid slots"
    );
    const visited = new Set(state.updates);
    for (let frame = 2; frame <= 8; frame++) {
      state = await step(owner, frame, [request(), request(1.25)]);
      state.updates.forEach((s) => visited.add(s));
    }
    check(visited.size === 2, "bounded U1 scheduling fairness");
    const oldGeneration = state.live[0].generation;
    state = await step(owner, 9, [], { settings: { camera: [100, 0, 0] } });
    check(state.live.length === 0, "camera jump releases old cells");
    state = await step(owner, 10, [request()]);
    check(
      state.live.length === 1 && state.live[0].generation > oldGeneration,
      "slot reuse advances lifetime"
    );
    results.push("capacity overflow, U1 fairness, scroll eviction and slot ABA protection");

    owner = await create();
    for (let frame = 1; frame <= 4; frame++) {
      state = await step(owner, frame, [request(0.25, 1, 0, 0.25, frame)]);
      check(state.live.length === frame, "all four exact owner layers remain live");
      check(
        new Set(state.live.map((patch) => patch.cell)).size === frame,
        "owner layer addresses are unique"
      );
    }
    const preserved = state.live.map((patch) => [patch.slot, patch.version, patch.generation]);
    state = await step(owner, 5, [request(0.25, 1, 0, 0.25, 5)]);
    check(
      state.live.length === 4 && state.control[6] === 1,
      "full owner set explicitly replaces one incompatible representative"
    );
    check(
      state.live.filter((patch) =>
        preserved.some(
          ([slot, version, generation]) =>
            patch.slot === slot && patch.version === version && patch.generation === generation
        )
      ).length === 3,
      "layer replacement does not mutate the other three exact histories"
    );
    results.push("four same-cell owners, complete exact layer addresses and bounded fifth-owner replacement");

    owner = await create();
    const invalidator = await ScgiInvalidation.create(device, 1);
    invalidators.push(invalidator);
    await invalidator.prepareRepresentatives(owner.plan);
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const buffer = (data) => {
      const resource = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(resource, 0, data);
      resources.push(resource);
      return resource;
    };
    const sourceBuffer = buffer(
      packGpuInstanceRecord({
        geometryRecordIndex: 1,
        geometryGeneration: 1,
        materialHandle: 0,
        flags: 1,
        debugId: 0,
        boundsSphere: [0, 0, 0, 1],
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        currentObjectToWorld: matrix,
        previousObjectToWorld: matrix,
        instanceLifetimeGeneration: 1
      })
    );
    const lineageBuffer = buffer(new Uint32Array([1, 1, 0, 1]));
    const nativeWords = new Uint32Array(12);
    nativeWords.set([4, 1, 12, 0]);
    nativeWords[9] = 2;
    const materialBuffer = buffer(nativeWords);
    const source = {
      count: 1,
      physicalSlots: new Uint32Array([17]),
      sourceSnapshot: sourceBuffer,
      identitySnapshot: lineageBuffer,
      assertCurrent() {}
    };
    const exact = request();
    const exactWords = new Uint32Array(exact.buffer, exact.byteOffset, exact.byteLength / 4);
    exactWords[7] = 17;
    exactWords[12] = 0;
    exactWords[13] = 0;
    nativeWords[9] = 1;
    device.queue.writeBuffer(materialBuffer, 0, nativeWords);
    state = await step(owner, 1, [exact], {
      raw: true,
      representatives: { invalidator, source, material: materialBuffer, track: true }
    });
    state = await step(owner, 2, [exact], {
      raw: true,
      representatives: { invalidator, source, material: materialBuffer, track: true }
    });
    check(
      state.live.length === 1 && state.live[0].count === 2,
      "current exact physical-slot17 representative survives compact-ordinal0 validation"
    );
    const movedMatrix = [...matrix];
    movedMatrix[12] = 0.5;
    const movedSource = packGpuInstanceRecord({
      geometryRecordIndex: 1,
      geometryGeneration: 1,
      materialHandle: 0,
      flags: 1,
      debugId: 0,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-1, -1, -1],
      boundsMax: [1, 1, 1],
      currentObjectToWorld: movedMatrix,
      previousObjectToWorld: matrix,
      instanceLifetimeGeneration: 1
    });
    device.queue.writeBuffer(sourceBuffer, 0, movedSource);
    state = await step(owner, 3, [], {
      representatives: { invalidator, source, material: materialBuffer, track: true }
    });
    check(state.live.length === 0, "rigid edit retires frozen world representative before any lookup");
    state = await step(owner, 4, [exact], {
      raw: true,
      representatives: { invalidator, source, material: materialBuffer, track: true }
    });
    nativeWords[9] = 2;
    device.queue.writeBuffer(materialBuffer, 0, nativeWords);
    state = await step(owner, 5, [], {
      anchor: { revision: 1 },
      representatives: { invalidator, source, material: materialBuffer, track: true }
    });
    check(
      state.live.length === 0 && !state.fieldValid,
      "current material revision retires old owner even without new demand"
    );
    results.push(
      "actual representative validator accepts current owner and retires rigid/material edits before lookup keepalive"
    );

    owner = await create();
    state = await step(owner, 1, [request()]);
    state = await step(owner, 5);
    check(state.live.length === 1 && state.live[0].rank === 1, "unused rank0 demotes before eviction");
    state = await step(owner, 6, [request()]);
    check(state.live[0].rank === 0, "visible demand promotes rank1");
    state = await step(owner, 10);
    state = await step(owner, 14);
    check(state.live.length === 0, "second age window retires rank1 without keepalive");
    owner = await create();
    state = await step(owner, 1, [request()], {
      allowFault: true,
      write: ({ world, put }) => {
        put(world.buffer, owner.plan.world.ranges.patches.offset + 23 * 4, [0xfffffffe]);
      }
    });
    check(
      state.u[15] !== 0 && state.live.length === 0,
      "exhausted generation faults rather than wrapping slot ABA"
    );
    state = await step(owner, 2, [], { allowFault: true });
    check(state.u[15] !== 0, "generation fault stays sticky until fresh scene/world");
    results.push("rank promotion/two-age eviction and sticky generation-exhaustion rejection");

    owner = await create({ patches: 257, requests: 16385, updates: 257 });
    state = await step(
      owner,
      1,
      Array.from({ length: 16385 }, () => request())
    );
    check(
      state.live.length === 1 && state.control[11] === 1,
      "three-level request and vector slot scan with tails"
    );
    results.push("16385-request contention, multilevel vector/scalar prefix and partial workgroup");
    return {
      passed: true,
      submissions,
      checks: results,
      scope:
        "R4 production Runtime/Cache/Filter with independent spatial and synthetic raw input; not full Renderer or performance qualification"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const owner of owners) owner.destroy();
    for (const owner of invalidators) owner.destroy();
    for (const resource of resources) resource.destroy();
  }
}
