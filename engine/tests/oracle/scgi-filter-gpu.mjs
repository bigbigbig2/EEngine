import {
  scgiSupportOccupancyWgsl,
  SCGI_SUPPORT_CANDIDATE_WGSL
} from "../../.test-dist/shaders/scgi_support.js";
import { planScgiAllocation } from "../../.test-dist/render/gi/ScgiCapacity.js";
import { scgiReceiverFixture } from "./scgi-fixture.mjs";
import assert from "node:assert/strict";
import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiCache } from "../../.test-dist/render/gi/ScgiCache.js";
import { ScgiFilter } from "../../.test-dist/render/gi/ScgiFilter.js";
import { ScgiInvalidation } from "../../.test-dist/render/gi/ScgiInvalidation.js";
import { GpuScene } from "../../.test-dist/gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { packScgiRecord, unpackScgiIrradiance } from "../../.test-dist/render/gi/ScgiAbi.js";
import { scgiGraphics, scgiCommand, scgiProfile } from "./scgi-fixture.mjs";

export const filterSettings = {
  geometryEpoch: 1,
  filterEpoch: 1,
  spatial: false,
  post: false,
  spatialRadius: 1.5,
  normalCosine: 0.95,
  planeDistanceScale: 0.02,
  shortHysteresis: 0.5,
  longHysteresis: 0.98,
  driftScale: 0.25,
  maximumAge: 8,
  invalidDecay: 0.5,
  revisionDecay: 0.25
};
const cacheSettings = {
  originEpoch: 1,
  camera: [0, 0, 0],
  voxelSize: 1,
  bounceEnabled: true,
  evictionAge: 1000,
  normalCosine: 0.95,
  planeDistanceScale: 0.02,
  updateAge: 2,
  varianceThreshold: 1
};
const identity = new Uint32Array(16).fill(7);
const coeff = (v) => [v, 2 * v, 4 * v, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const request = (position, normal = [0, 0, 1], id = identity) =>
  packScgiRecord("request", {
    positionRadius: [...position, 0],
    normal,
    source: 0,
    identity: id.slice(0, 12),
    cellRankPixelStatus: [0, 0, 0, 1],
    identityTail: id.slice(12)
  });

async function verifySupportOccupancy(device) {
  const foldOutput = device.createBuffer({
    size: 16 * 9 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const foldRead = device.createBuffer({
    size: foldOutput.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
${SCGI_SUPPORT_CANDIDATE_WGSL}
@group(0) @binding(0) var<storage,read_write> output:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
 if(id.x<144u){let bin=id.x/9u;output[id.x]=scgi_support_bin(vec2i(i32(bin%4u),i32(bin/4u)),id.x%9u);}
}`
        })
      }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: foldOutput } }]
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(3);
    pass.end();
    encoder.copyBufferToBuffer(foldOutput, 0, foldRead, 0, foldRead.size);
    device.queue.submit([encoder.finish()]);
    await foldRead.mapAsync(GPUMapMode.READ);
    const actual = new Uint32Array(foldRead.getMappedRange());
    for (let bin = 0; bin < 16; bin++)
      for (let direction = 0; direction < 9; direction++) {
        const step = (direction + 4) % 9;
        let x = (bin % 4) + (step % 3) - 1,
          y = Math.floor(bin / 4) + Math.floor(step / 3) - 1;
        if (x < 0 || x > 3) {
          x = x > 3 ? 7 - x : -1 - x;
          y = 3 - y;
        }
        if (y < 0 || y > 3) {
          y = y > 3 ? 7 - y : -1 - y;
          x = 3 - x;
        }
        assert.equal(
          actual[bin * 9 + direction],
          y * 4 + x,
          "all oct edge/corner folds retain original direction order"
        );
      }
    foldRead.unmap();
  } finally {
    foldOutput.destroy();
    foldRead.destroy();
  }
  const plan = planScgiAllocation(device.limits, { ...scgiProfile, patches: 32, resolution: 2, cascades: 1 });
  const data = new Uint32Array(plan.world.bytes / 4);
  const map = plan.world.ranges.map.offset / 4,
    patch = plan.world.ranges.patches.offset / 4,
    cache = plan.world.ranges.cacheState.offset / 4;
  data.fill(0xffffffff, map, map + plan.cells * 2);
  const expected = [];
  for (let cell = 0; cell < 8; cell++) {
    let mask = 0;
    for (let bin = 0; bin < 16; bin++) {
      const slot = cell * 3 + (bin % 3);
      const generation = 0xfffffffe - (bin % 3);
      data[patch + slot * 76 + 23] = generation;
      data[cache + slot * 4 + 3] = 1;
      const at = map + (cell * 16 + bin) * 2;
      if (cell === 0 || (cell === 1 && bin % 2 === 0)) {
        continue;
      }
      data[at] = slot;
      data[at + 1] = generation;
      if (cell === 3) {
        data[at + 1] = 1;
        continue;
      }
      if (cell === 4) {
        data[at] = 0xfffffffe;
        continue;
      }
      if (cell === 5) {
        data[cache + slot * 4 + 3] = 0;
        continue;
      }
      mask |= 1 << bin;
    }
    expected.push(mask);
  }
  const world = device.createBuffer({
    size: plan.world.bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const occupancy = device.createBuffer({
    size: plan.support.bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({
    size: plan.support.bytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  try {
    device.queue.writeBuffer(world, 0, data);
    device.queue.writeBuffer(occupancy, 0, new Uint32Array(plan.support.bytes / 4).fill(0xdeadbeef));
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({ code: scgiSupportOccupancyWgsl(plan) })
      }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [world, occupancy].map((buffer, binding) => ({ binding, resource: { buffer } }))
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(occupancy, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    assert.deepEqual(
      [...new Uint32Array(read.getMappedRange(), 0, 8)],
      expected,
      "full write incl empty, all bins, stale, inactive and high u32 IDs"
    );
    read.unmap();
  } finally {
    world.destroy();
    occupancy.destroy();
    read.destroy();
  }
}

/** Isolated real cache/filter owners. Raw cohorts are explicit estimator inputs,
 * not a replacement transport implementation. An additional oracle exercises
 * the real estimator->filter chain. CPU expected values use closed form means. */
export async function runScgiFilterGpuOracle(device) {
  await verifySupportOccupancy(device);
  const graphics = scgiGraphics(device),
    runtime = new ScgiRuntime(device, 1);
  const profile = {
    ...scgiProfile,
    width: 7,
    height: 5,
    resolution: 8,
    cascades: 2,
    patches: 16,
    updates: 16,
    requests: 16
  };
  const plan = await runtime.configure({ enabled: true, hasGeometry: true, hasLitMaterials: true }, profile);
  const cache = await ScgiCache.create(device, plan),
    filter = await ScgiFilter.create(device, plan);
  const patchBase = plan.world.ranges.patches.offset / 4,
    stateBase = plan.world.ranges.cacheState.offset / 4;
  const observerView = {};
  // Admit the observer before opening a command shared with the default writer scope.
  runtime.selectView(observerView);
  const observerPlan = await runtime.configure(
    { enabled: true, hasGeometry: true, hasLitMaterials: true },
    profile
  );
  const observerFilter = filter.forPlan(observerPlan);
  runtime.selectView(runtime);
  let frame = 0,
    scene = 1,
    pending;
  const timers = [];
  const invalidator = await ScgiInvalidation.create(device, 80);
  const sceneOwner = new GpuScene(device, { publicationIdentity: () => ({ slot: 1, generation: 1 }) });
  const snapshots = [];
  const run = async ({
    value = coeff(1),
    valid = true,
    spatial = false,
    post = false,
    abort = false,
    positions = [[0.1, 0.1, 0]],
    normals,
    identities,
    dirtyRegions,
    epoch = 1,
    geometryEpoch = 1,
    filterEpoch = 1,
    radius = 1.5,
    missing = 0,
    camera = [0, 0, 0],
    before,
    after,
    rawBySlot,
    evictionAge = 1000,
    bounceEnabled = true,
    frameStep = 1,
    observe = false,
    measure = false
  } = {}) => {
    runtime.selectView(runtime);
    const command = scgiCommand(graphics);
    pending = command;
    const tx = runtime.prepare(command, { scene, view: 1 });
    runtime.encode(tx);
    await scgiReceiverFixture(tx, typeof identities === "undefined" ? [identity] : identities);
    const requests = positions.map((p, i) =>
      request(p, normals?.[i] ?? [0, 0, 1], identities?.[i] ?? identity)
    );
    const all = new Uint8Array(requests.length * 112);
    requests.forEach((r, i) => all.set(r, i * 112));
    command.uploadRegions([
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.requests.offset,
        bytes: all
      },
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.cacheControl.offset,
        bytes: new Uint8Array(new Uint32Array([requests.length]).buffer)
      }
    ]);
    const nextFrame = frame + frameStep;
    cache.encode(tx, {
      ...cacheSettings,
      frame: nextFrame,
      camera,
      dirtyRegions,
      evictionAge,
      bounceEnabled
    });
    const header = new Uint32Array([epoch, 1, 1, 0]);
    command.uploadRegions([
      {
        destination: tx.publication.world.buffer,
        destinationOffset: 16,
        bytes: new Uint8Array(header.buffer)
      }
    ]);
    const data = new ArrayBuffer(profile.updates * 64),
      f = new Float32Array(data),
      u = new Uint32Array(data);
    // GPU update list can reorder. A tiny test input producer maps raw values to
    // selected slot; production filtering still consumes the unchanged raw ABI.
    for (let i = 0; i < profile.updates; i++) {
      f.set(value, i * 16);
      u.set([8, 8, Number(valid), valid ? 0 : 4], i * 16 + 12);
    }
    command.uploadRegions([
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.raw.offset,
        bytes: new Uint8Array(data)
      }
    ]);
    const anchors = new ArrayBuffer(plan.halfPixels * 64),
      af = new Float32Array(anchors),
      au = new Uint32Array(anchors);
    for (let i = 0; i < plan.halfPixels; i++) {
      af.set([...positions[0], i === plan.halfPixels - 1 ? 0 : 1], i * 16);
      af.set(normals?.[0] ?? [0, 0, 1], i * 16 + 4);
      au[i * 16 + 7] = Math.floor(i / plan.halfWidth) * 2 * profile.width + (i % plan.halfWidth) * 2;
      af[i * 16 + 8] = 2;
      const receiver = identities?.[0] ?? identity;
      au.set([0, receiver[6], receiver[8], receiver[12]], i * 16 + 12);
    }
    command.uploadRegions([
      { destination: tx.publication.anchors[0].buffer, destinationOffset: 0, bytes: new Uint8Array(anchors) }
    ]);
    if (rawBySlot) {
      const module = device.createShaderModule({
        code: `
@group(0) @binding(0) var<storage,read_write> scratch:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
 if(id.x>=scratch[${plan.scratch.ranges.cacheControl.offset / 4 + 28}u]) {return;}
 let slot=scratch[${plan.scratch.ranges.updateList.offset / 4}u+id.x];
 let v=select(1.0,8.0,slot==1u);
 for(var c=0u;c<3u;c++) {scratch[${plan.scratch.ranges.raw.offset / 4}u+id.x*16u+c]=bitcast<u32>(v);}
}`
      });
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      const pass = command.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: tx.publication.privateScratch.buffer } }]
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    if (missing)
      for (let slot = 0; slot < profile.patches; slot++)
        command.uploadRegions([
          {
            destination: tx.publication.world.buffer,
            destinationOffset: plan.world.ranges.patches.offset + slot * 304 + 284,
            bytes: new Uint8Array(new Uint32Array([missing]).buffer)
          }
        ]);
    before?.(tx);
    tx.publication.estimateComplete = true;
    let timing, resolve;
    if (measure && device.features.has("timestamp-query")) {
      timing = device.createQuerySet({ type: "timestamp", count: 2 });
      resolve = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      });
      const pass = command.gpu_encoder.beginComputePass({
        timestampWrites: { querySet: timing, beginningOfPassWriteIndex: 0 }
      });
      pass.end();
    }
    filter.encode(tx, {
      ...filterSettings,
      frame: nextFrame,
      spatial,
      post,
      geometryEpoch,
      filterEpoch,
      spatialRadius: radius
    });
    let observerRead;
    if (observe) {
      const worldBefore = device.createBuffer({
        size: plan.world.bytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      command.copyBufferToBuffer(tx.publication.world.buffer, 0, worldBefore, 0, plan.world.bytes);
      runtime.selectView(observerView);
      const observer = runtime.prepare(command, { scene, view: 2 });
      runtime.encode(observer);
      await scgiReceiverFixture(observer, [identity]);
      command.uploadRegions([
        {
          destination: observer.publication.anchors[0].buffer,
          destinationOffset: 0,
          bytes: new Uint8Array(anchors)
        }
      ]);
      observer.publication.cacheComplete = true;
      observer.publication.estimateComplete = true;
      observerFilter.encode(observer, {
        ...filterSettings,
        frame: nextFrame,
        spatial,
        post,
        geometryEpoch,
        filterEpoch,
        spatialRadius: radius
      });
      const fieldRead = device.createBuffer({
        size: plan.screenRoleBytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      command.copyBufferToBuffer(
        observer.publication.candidateWorldField.segments[0].buffer,
        0,
        fieldRead,
        0,
        plan.screenRoleBytes
      );
      observerRead = { worldBefore, fieldRead };
      runtime.selectView(runtime);
    }
    after?.(tx);
    if (timing) {
      const pass = command.gpu_encoder.beginComputePass({
        timestampWrites: { querySet: timing, endOfPassWriteIndex: 1 }
      });
      pass.end();
      command.gpu_encoder.resolveQuerySet(timing, 0, 2, resolve, 0);
    }
    const total = plan.world.bytes + plan.scratch.bytes + plan.screenRoleBytes;
    const read = device.createBuffer({
      size: total + 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    command.copyBufferToBuffer(tx.publication.world.buffer, 0, read, 0, plan.world.bytes);
    command.copyBufferToBuffer(
      tx.publication.privateScratch.buffer,
      0,
      read,
      plan.world.bytes,
      plan.scratch.bytes
    );
    command.copyBufferToBuffer(
      tx.publication.candidateWorldField.segments[0].buffer,
      0,
      read,
      plan.world.bytes + plan.scratch.bytes,
      plan.screenRoleBytes
    );
    if (resolve) command.copyBufferToBuffer(resolve, 0, read, total, 16);
    try {
      if (abort) {
        const serial = runtime.sampleSerial;
        command.abort(new Error("filter abort retry"));
        await command.gpuDone.catch(() => {});
        assert.equal(runtime.sampleSerial, serial);
        return;
      }
      command.finish();
      await command.gpuDone;
      frame = nextFrame;
      pending = null;
      await read.mapAsync(GPUMapMode.READ);
      const bytes = read.getMappedRange().slice(0);
      read.unmap();
      if (timing) {
        const t = new BigUint64Array(bytes, total, 2);
        timers.push(Number(t[1] - t[0]) / 1e6);
      }
      const world = new Uint32Array(bytes, 0, plan.world.bytes / 4),
        wf = new Float32Array(bytes, 0, plan.world.bytes / 4);
      const patches = [];
      for (let slot = 0; slot < profile.patches; slot++)
        if (world[stateBase + slot * 4 + 3]) {
          const at = patchBase + slot * 76;
          patches.push({
            slot,
            at,
            count: world[at + 24],
            effective: world[at + 39],
            confidence: wf[at + 35],
            a0: Array.from(wf.slice(at + 40, at + 52)),
            a2: Array.from(wf.slice(at + 52, at + 64)),
            position: Array.from(wf.slice(at, at + 3)),
            cascade: world[at + 21],
            rank: world[at + 68],
            post: world[at + 69]
          });
        }
      if (observerRead) {
        for (const buffer of Object.values(observerRead)) await buffer.mapAsync(GPUMapMode.READ);
        assert.deepEqual(
          new Uint32Array(observerRead.worldBefore.getMappedRange()),
          world,
          "observer View must not mutate shared world history or numeric state"
        );
        assert.deepEqual(
          new Uint32Array(observerRead.fieldRead.getMappedRange()),
          new Uint32Array(bytes, plan.world.bytes + plan.scratch.bytes, plan.screenRoleBytes / 4),
          "observer field must match writer field bit-exactly for every A1/A2 combination"
        );
        for (const buffer of Object.values(observerRead)) {
          buffer.unmap();
          buffer.destroy();
        }
      }
      return {
        world,
        wf,
        bytes,
        patches,
        field: new Uint32Array(bytes, plan.world.bytes + plan.scratch.bytes, plan.screenRoleBytes / 4),
        fault: world[15]
      };
    } finally {
      read.destroy();
      timing?.destroy();
      resolve?.destroy();
    }
  };
  try {
    const combinations = [];
    for (const spatial of [false, true])
      for (const post of [false, true]) {
        scene++;
        const first = await run({ spatial, post, measure: true, observe: true });
        assert.equal(first.fault, 0);
        assert.equal(first.patches[0].count, 1);
        for (let i = 0; i < 12; i++) assert.ok(Math.abs(first.patches[0].a0[i] - coeff(1)[i]) < 1e-6);
        let settled = first;
        for (let i = 0; i < 8; i++) settled = await run({ spatial, post });
        assert.equal(settled.patches[0].count, 9);
        assert.equal(settled.patches[0].effective, 9);
        assert.equal(settled.patches[0].post, post ? 2 : 0);
        const decoded = unpackScgiIrradiance(
          settled.field.slice(0, 8),
          2 ** (((settled.field[11] >>> 2) & 255) - 126)
        );
        assert.ok(Math.abs(decoded[0] - 1) < 0.002 && Math.abs(decoded[2] - 4) < 0.004);
        for (let i = (plan.halfPixels - 1) * 16; i < plan.halfPixels * 16; i++)
          assert.equal(settled.field[i], 0, "background full write");
        const failed = await run({ spatial, post, valid: false });
        assert.equal(failed.patches[0].count, 9);
        assert.equal(failed.patches[0].a0[0], 1);
        assert.ok(failed.patches[0].confidence < settled.patches[0].confidence);
        const before = runtime.sampleSerial;
        await run({ spatial, post, abort: true, value: coeff(99) });
        assert.equal(runtime.sampleSerial, before);
        const retry = await run({ spatial, post });
        assert.equal(retry.patches[0].a0[0], 1);
        let step;
        for (let i = 0; i < 24; i++) step = await run({ spatial, post, value: coeff(0), epoch: 2 });
        assert.ok(
          step.patches[0].a0[0] < 0.001 && step.patches[0].a2[0] < 0.01,
          "off step response settles without stale light"
        );
        assert.equal(step.patches[0].count, 34, "real cohorts are separate from saturated effective count");
        assert.equal(step.patches[0].effective, 24, "lighting revision restarts effective count");
        combinations.push({ spatial, post, count: step.patches[0].count, end: step.patches[0].a2[0] });
      }
    scene++;
    const hdr = await run({ value: coeff(1e30), post: true });
    assert.equal(hdr.fault, 0);
    assert.ok(Number.isFinite(hdr.wf[58]) && hdr.wf[58] > 1);
    const hdrDecode = unpackScgiIrradiance(hdr.field.slice(0, 8), hdr.wf[58]);
    assert.ok(Math.abs(hdrDecode[0] / 1e30 - 1) < 0.002, "HDR scale independent of exposure");
    scene++;
    const noSupport = await run({ missing: 8 });
    assert.equal(noSupport.patches[0].confidence, 0.5);
    assert.equal(noSupport.field[11] & 1, 1, "missing continuation cannot suppress a legal raw cohort");
    scene++;
    const thin = await run({
      positions: [
        [0.1, 0.1, 0],
        [1.1, 0.1, 0.1]
      ],
      spatial: true,
      post: true,
      rawBySlot: true
    });
    assert.equal(thin.fault, 0);
    assert.equal(thin.patches[0].a2[0], 1, "parallel displaced thin surface rejected");
    scene++;
    for (const mode of ["normal", "thin", "wide"]) {
      scene++;
      const reject = await run({
        positions: [
          [0.1, 0.1, 0],
          [1.1, 0.1, mode === "thin" ? 0.03 : 0]
        ],
        normals:
          mode === "normal"
            ? [
                [0, 0, 1],
                [1, 0, 0]
              ]
            : undefined,
        spatial: true,
        radius: 2,
        rawBySlot: true
      });
      if (mode !== "wide")
        assert.equal(
          reject.patches[0].a2[0],
          1,
          `wide A1 ${mode} retains original normal/scale-plane rejection`
        );
      else assert.ok(reject.patches[0].a2[0] > 1, "wide A1 includes qualified tangent support");
    }
    for (const lane of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11]) {
      scene++;
      const other = new Uint32Array(identity);
      other[lane]++;
      const exact = await run({
        positions: [
          [0.1, 0.1, 0],
          [1.1, 0.1, 0]
        ],
        identities: [identity, other],
        spatial: true,
        radius: 2,
        rawBySlot: true
      });
      assert.equal(exact.patches[0].a2[0], 1, `A1 radius2 exact dependency lane ${lane}`);
    }
    scene++;
    const otherIdentity = new Uint32Array(identity);
    otherIdentity[2]++;
    const separate = await run({
      positions: [
        [0.1, 0.1, 0],
        [1.1, 0.1, 0]
      ],
      identities: [identity, otherIdentity],
      spatial: true,
      rawBySlot: true
    });
    assert.equal(separate.patches[0].a2[0], 1, "same-facing different instance rejected");
    scene++;
    let mixed;
    for (let i = 0; i < 4; i++)
      mixed = await run({
        positions: [
          [0.1, 0.1, 0],
          [1.1, 0.1, 0]
        ],
        spatial: true,
        rawBySlot: true
      });
    assert.ok(
      mixed.patches[0].a2[0] > 1 && mixed.patches[0].a2[0] < 8,
      "spatial really consumes compatible neighbor"
    );
    scene++;
    const directional = coeff(1);
    directional[3] = 0.4;
    directional[9] = 0.8;
    const directionalField = await run({ value: directional });
    const decodedDirection = unpackScgiIrradiance(
      directionalField.field.slice(0, 8),
      directionalField.wf[58]
    );
    const evalSh = (n) =>
      decodedDirection[0] * 0.28209479177 +
      (decodedDirection[3] * n[0] + decodedDirection[9] * n[2]) * 0.4886025119;
    assert.ok(evalSh([0, 0, 1]) > evalSh([1, 0, 0]), "field retains normal-map evaluation directionality");
    const stats1 = await run({ value: coeff(3) });
    const mean = stats1.wf[stats1.patches[0].at + 32],
      relativeVariance = stats1.wf[stats1.patches[0].at + 36];
    assert.ok(
      Math.abs(mean - 3) < 1e-6 && relativeVariance === 0,
      "oldCount1 startup: new short mean replaces first sample, variance stays zero"
    );
    const localDirty = await run({
      value: coeff(3),
      dirtyRegions: [{ min: [0, 0, -0.1], max: [0.2, 0.2, 0.1] }]
    });
    assert.equal(
      localDirty.patches[0].count,
      1,
      "dirty dependency starts a new transport version with one real cohort"
    );
    scene++;
    const cascade = await run({
      positions: [
        [3.8, 0.1, 0],
        [4.1, 0.1, 0]
      ],
      spatial: true,
      post: true,
      value: coeff(2)
    });
    assert.equal(cascade.fault, 0);
    assert.ok(
      cascade.patches.length === 2 && cascade.patches.every((p) => p.a2[0] === 2),
      "cascade boundary constant"
    );
    const scroll = await run({
      positions: [
        [3.8, 0.1, 0],
        [4.1, 0.1, 0]
      ],
      camera: [1, 0, 0],
      spatial: true,
      post: true,
      value: coeff(2)
    });
    assert.equal(scroll.fault, 0);
    assert.ok(
      scroll.patches.every((p) => p.a2[0] === 2),
      "scroll preserves constant histories"
    );
    scene++;
    await run({ post: true, value: coeff(2) });
    const disabled = await run({ post: false, value: coeff(2) });
    assert.equal(disabled.patches[0].post, 0);
    const enabled = await run({ post: true, value: coeff(4) });
    assert.equal(enabled.patches[0].a0[0], enabled.patches[0].a2[0], "post reenable seeds current input");
    const radiusReset = await run({ post: true, spatial: true, radius: 2, value: coeff(8) });
    assert.equal(radiusReset.patches[0].a0[0], radiusReset.patches[0].a2[0]);
    // A seed has effective16 for filtering but no fabricated real cohort.
    scene++;
    const seed = await run({
      valid: false,
      before: (tx) => {
        const values = new Float32Array(76);
        values[35] = 0.25;
        new Uint32Array(values.buffer)[39] = 16;
        new Uint32Array(values.buffer).set([1, 1, 1, 0], 64);
        tx.command.uploadRegions([
          {
            destination: tx.publication.world.buffer,
            destinationOffset: 88,
            bytes: new Uint8Array(new Uint32Array([1]).buffer)
          }
        ]);
        tx.command.uploadRegions([
          {
            destination: tx.publication.world.buffer,
            destinationOffset: plan.world.ranges.cacheState.offset + 4,
            bytes: new Uint8Array(new Uint32Array([0]).buffer)
          }
        ]);
        values.set(coeff(10), 40);
        values.set(coeff(10), 52);
        for (const [offset, count] of [
          [35, 1],
          [39, 1],
          [40, 12],
          [52, 12],
          [64, 4]
        ])
          tx.command.uploadRegions([
            {
              destination: tx.publication.world.buffer,
              destinationOffset: (patchBase + offset) * 4,
              bytes: new Uint8Array(values.buffer, offset * 4, count * 4)
            }
          ]);
      }
    });
    assert.equal(seed.patches[0].count, 0);
    assert.equal(seed.patches[0].a0[0], 10);
    const real = await run({ value: coeff(1) });
    assert.equal(real.patches[0].count, 1);
    assert.equal(real.patches[0].effective, 17);
    assert.ok(Math.abs(real.patches[0].a0[0] - (10 * 16 + 1) / 17) < 2e-6);
    scene++;
    const nearbyOnly = await run({
      positions: [[0.95, 0.4, 0]],
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 0,
            bytes: new Uint8Array(new Float32Array([1.01]).buffer)
          }
        ]);
      }
    });
    assert.equal(
      nearbyOnly.field[11] & 3,
      3,
      `continuous neighborhood supports field even without center patch ${JSON.stringify({ fault: nearbyOnly.fault, patches: nearbyOnly.patches, header: Array.from(nearbyOnly.wf.slice(24, 40)) })}`
    );
    scene++;
    const receiverPosition = [0.9, 0.9, 0];
    const nonconstant = await run({
      positions: [
        [0.2, 0.2, 0],
        [1.2, 0.2, 0],
        [0.2, 1.2, 0],
        [1.2, 1.2, 0]
      ],
      radius: 1,
      rawBySlot: true,
      before: (tx) =>
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 0,
            bytes: new Uint8Array(new Float32Array(receiverPosition).buffer)
          }
        ])
    });
    // Independent f64 compact radial reconstruction. Fixture lies on one
    // plane in the fine cascade; exact support radius is one world unit.
    const accepted = nonconstant.patches.flatMap((p) => {
      const d2 = (p.position[0] - receiverPosition[0]) ** 2 + (p.position[1] - receiverPosition[1]) ** 2;
      return d2 < 1 ? [[p, (1 - d2) ** 2]] : [];
    });
    assert.ok(accepted.length > 1, "nonconstant field mixes distinct geometric support");
    const reference =
      accepted.reduce((sum, [p, weight]) => sum + p.a0[0] * weight, 0) /
      accepted.reduce((sum, [, weight]) => sum + weight, 0);
    const decodedNonconstant = unpackScgiIrradiance(
      nonconstant.field.slice(0, 8),
      2 ** (((nonconstant.field[11] >>> 2) & 255) - 126)
    );
    assert.ok(
      Math.abs(decodedNonconstant[0] - reference) < 0.0025 * reference,
      `continuous compact radial normalized nonconstant lookup ${JSON.stringify({ reference, actual: decodedNonconstant[0], accepted: accepted.map(([p, w]) => [p.slot, w]), patches: nonconstant.patches })}`
    );
    // Identical physical receivers at different screen addresses must receive
    // identical coefficients, including every packed directional lane.
    assert.deepEqual(
      nonconstant.field.slice(16, 24),
      nonconstant.field.slice(32, 40),
      "screen address does not choose another stochastic support set"
    );
    scene++;
    const transitionPosition = [3.4, 0.1, 0.1];
    const transition = await run({
      positions: [
        [3.3, 0.1, 0.1],
        [4.1, 0.1, 0.1]
      ],
      rawBySlot: true,
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 0,
            bytes: new Uint8Array(new Float32Array([...transitionPosition, 1]).buffer)
          }
        ]);
      }
    });
    const fine = transition.patches.find((p) => p.cascade === 0),
      coarse = transition.patches.find((p) => p.cascade === 1);
    assert.ok(fine && coarse, "fine/coarse support fixture");
    const radialMass = (patch, scale) => {
      const d2 =
        patch.position.reduce((sum, p, i) => sum + (p - transitionPosition[i]) ** 2, 0) / (scale * scale);
      return Math.max(0, 1 - d2) ** 2;
    };
    const fineWeight = Math.min(1, radialMass(fine, 1)) * 0.125;
    const coarseWeight = (1 - fineWeight) * Math.min(1, radialMass(coarse, 2)) * 0.125;
    const expectedTransition =
      (fine.a0[0] * fineWeight + coarse.a0[0] * coarseWeight) / (fineWeight + coarseWeight);
    const transitionValue = unpackScgiIrradiance(
      transition.field.slice(0, 8),
      2 ** (((transition.field[11] >>> 2) & 255) - 126)
    );
    assert.ok(
      Math.abs(transitionValue[0] - expectedTransition) < 0.0025 * expectedTransition,
      "immature fine/coarse mixture normalizes full irradiance instead of multiplying energy by maturity"
    );
    scene++;
    const outsideReceiver = await run({
      positions: [[3.3, 0.1, 0.1]],
      camera: [0, 0, 0],
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 0,
            bytes: new Uint8Array(new Float32Array([3.7, 0.1, 0.1, 1]).buffer)
          }
        ]);
      }
    });
    assert.equal(
      outsideReceiver.field[11] & 3,
      3,
      "receiver outside fine allocation sphere retains qualified nearby stored support"
    );
    const remote = await run({ positions: [[0.95, 0.4, 0]], valid: false, geometryEpoch: 2 });
    assert.ok(
      remote.patches[0].confidence < nearbyOnly.patches[0].confidence,
      "global geometry revision decays receiver outside local bounds"
    );
    assert.equal(remote.patches[0].count, nearbyOnly.patches[0].count);
    scene++;
    const seamPositions = [
      [3.7, 0.1, 0.1],
      [3.8, 0.1, 0.1]
    ];
    let seam;
    // Both levels are mature and deliberately nonconstant. The receiver is
    // outside fine allocation, not outside the fine representatives' support.
    for (let i = 0; i < 8; i++) {
      seam = await run({
        positions: [
          [3.3, 0.1, 0.1],
          [4.1, 0.1, 0.1]
        ],
        rawBySlot: true,
        before: (tx) =>
          tx.command.uploadRegions(
            seamPositions.map((position, index) => ({
              destination: tx.publication.anchors[0].buffer,
              destinationOffset: index * 64,
              bytes: new Uint8Array(new Float32Array([...position, 1]).buffer)
            }))
          )
      });
    }
    for (const [index, position] of seamPositions.entries()) {
      const levels = seam.patches
        .map((patch) => {
          assert.ok(patch.count >= 8, "allocation seam requires mature transport, not seed maturity");
          const scale = 2 ** patch.cascade;
          const d2 = patch.position.reduce((sum, v, axis) => sum + (v - position[axis]) ** 2, 0) / scale ** 2;
          return { patch, mass: Math.min(1, Math.max(0, 1 - d2) ** 2) };
        })
        .sort((a, b) => a.patch.cascade - b.patch.cascade);
      let remaining = 1,
        total = 0,
        numerator = 0;
      for (const { patch, mass } of levels) {
        const weight = remaining * mass;
        numerator += patch.a0[0] * weight;
        total += weight;
        remaining *= 1 - mass;
      }
      const flags = seam.field[index * 16 + 11];
      const actual = unpackScgiIrradiance(
        seam.field.slice(index * 16, index * 16 + 8),
        2 ** (((flags >>> 2) & 255) - 126)
      );
      const expected = numerator / total;
      assert.ok(
        Math.abs(actual[0] - expected) < 0.0025 * expected,
        "mature allocation seam weights actual support mass, not the receiver focus sphere"
      );
    }
    scene++;
    const boundary = await run({
      positions: [[0.2, 0.2, 1e-7]],
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 8,
            bytes: new Uint8Array(new Float32Array([-1e-7]).buffer)
          }
        ]);
      }
    });
    assert.equal(boundary.field[11] & 3, 3, "grid-plane rounding retains compatible support");
    scene++;
    const southSeam = await run({
      positions: [[0.2, 0.2, 0.1]],
      normals: [[0.0001, 0.0001, -Math.sqrt(1 - 2e-8)]],
      before: (tx) =>
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 16,
            bytes: new Uint8Array(new Float32Array([-0.0001, -0.0001, -Math.sqrt(1 - 2e-8)]).buffer)
          }
        ])
    });
    assert.equal(southSeam.field[11] & 3, 3, "octahedral south-pole seam retains almost identical normals");
    scene++;
    const identitySearch = await run({
      positions: [
        [0.99, 0.2, 0.1],
        [1.01, 0.2, 0.1]
      ],
      normals: [
        [0, 0, 1],
        [0, 0, 1]
      ],
      identities: [otherIdentity, identity],
      before: (tx) =>
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 48,
            bytes: new Uint8Array(new Uint32Array([1, identity[6], identity[8], identity[12]]).buffer)
          }
        ])
    });
    assert.equal(
      identitySearch.field[11] & 3,
      3,
      "lookup rejects wrong-instance center and finds compatible neighboring-cell support"
    );
    for (const mode of ["valid", "thin", "instance", "normal"]) {
      scene++;
      const recovery = await run({
        positions: [[1.01, 0.2, 0.1]],
        before: (tx) => {
          const regions = [
            {
              destination: tx.publication.anchors[0].buffer,
              destinationOffset: 0,
              bytes: new Uint8Array(new Float32Array([0.99, 0.2, mode === "thin" ? 0.2 : 0.1, 1]).buffer)
            }
          ];
          if (mode === "instance")
            regions.push({
              destination: tx.publication.receiverSnapshot.buffer,
              destinationOffset: 16,
              bytes: new Uint8Array(new Uint32Array([12345]).buffer)
            });
          if (mode === "normal")
            regions.push({
              destination: tx.publication.anchors[0].buffer,
              destinationOffset: 16,
              bytes: new Uint8Array(new Float32Array([1, 0, 0]).buffer)
            });
          tx.command.uploadRegions(regions);
        }
      });
      assert.equal(
        recovery.field[11] & 3,
        mode === "valid" ? 3 : 0,
        `bounded adjacent-cell recovery ${mode}, unchanged surface acceptance`
      );
    }
    for (const lane of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11]) {
      scene++;
      const mismatch = await run({
        positions: [[0.2, 0.2, 0.1]],
        before: (tx) =>
          tx.command.uploadRegions([
            {
              destination:
                lane === 6 ? tx.publication.anchors[0].buffer : tx.publication.receiverSnapshot.buffer,
              destinationOffset: lane === 6 ? 52 : 16 + lane * 4,
              bytes: new Uint8Array(new Uint32Array([0xffffffff]).buffer)
            }
          ])
      });
      assert.equal(mismatch.field[11], 0, `preloaded support preserves exact dependency lane ${lane}`);
    }
    scene++;
    const orientationBoundary = await run({
      positions: [[0.2, 0.2, 0.1]],
      normals: [[1e-7, 0, 1]],
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 16,
            bytes: new Uint8Array(new Float32Array([-1e-7, 0, 1]).buffer)
          }
        ]);
      }
    });
    assert.equal(orientationBoundary.field[11] & 3, 3, "octahedral bin rounding retains compatible support");
    scene++;
    const curved = await run({
      positions: [[0.2, 0.2, 0.1]],
      before: (tx) => {
        tx.command.uploadRegions([
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 0,
            bytes: new Uint8Array(new Float32Array([0.3, 0.2, 0.09]).buffer)
          },
          {
            destination: tx.publication.anchors[0].buffer,
            destinationOffset: 16,
            bytes: new Uint8Array(new Float32Array([0.1980198, 0, 0.980198]).buffer)
          }
        ]);
      }
    });
    assert.equal(curved.field[11] & 3, 3, "compatible smooth chord passes both endpoint plane bounds");
    // Stable slots keep A2/statistics in place when unrelated entries retire.
    scene++;
    const locations = [
      [-2.1, 0.1, 0],
      [-0.9, 0.1, 0],
      [1.1, 0.1, 0],
      [2.1, 0.1, 0]
    ];
    const allocated = await run({ positions: locations, post: true, value: coeff(2) });
    const survivor = allocated.patches[3];
    const survivorPosition = Array.from(allocated.wf.slice(survivor.at, survivor.at + 3));
    const moved = await run({
      positions: [survivorPosition],
      post: true,
      value: coeff(2),
      evictionAge: 1,
      bounceEnabled: false,
      frameStep: 3
    });
    assert.equal(moved.patches.length, 1);
    assert.equal(
      moved.patches[0].slot,
      survivor.slot,
      "stable slot retains filter history without physical relocation"
    );
    assert.equal(moved.patches[0].post, 2);
    assert.equal(moved.patches[0].a2[0], 2);
    assert.equal(moved.patches[0].count, survivor.count + 1);
    const reused = await run({ positions: [survivorPosition, [-2.1, 0.1, 0]], post: true, value: coeff(5) });
    assert.ok(
      reused.patches.some((p) => p.count === 1 && p.a2[0] === 5),
      "slot reuse resets A2 and count"
    );
    scene++;
    const invalidNumeric = await run({ value: [NaN, ...coeff(1).slice(1)] });
    assert.ok((invalidNumeric.fault & 0x100) !== 0);
    assert.equal(invalidNumeric.patches[0].count, 0);
    assert.ok(
      invalidNumeric.field.every((v) => v === 0),
      "nonfinite input faults, never valid black"
    );
    scene++;
    // Actual GpuScene mutation -> immutable snapshot -> GPU dirty product ->
    // cache scheduling/filter confidence. Observe bounds, deletion, abort and
    // overflow without a current-frame readback controlling production work.
    const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    let handle;
    const dirtyFrame = async ({ x = 0, count = 1, abort = false, remove = false, material = 1 } = {}) => {
      const command = scgiCommand(graphics);
      pending = command;
      const previousHandle = handle;
      if (handle) sceneOwner.release(handle, command);
      handle = null;
      if (!remove) {
        const transforms = new Float32Array(count * 16);
        for (let i = 0; i < count; i++) {
          transforms.set(transform, i * 16);
          transforms[i * 16 + 12] = x + i * 3;
        }
        handle = sceneOwner.instantiate(
          {
            count,
            geometryHandles: [{}],
            geometryIndices: new Uint32Array(count),
            materialHandles: new Uint32Array(count),
            currentTransforms: transforms,
            flags: new Uint32Array(count).fill(1),
            boundsSpheres: new Float32Array(count * 4).fill(1),
            boundsMin: new Float32Array(count * 3).fill(-0.5),
            boundsMax: new Float32Array(count * 3).fill(0.5)
          },
          command
        );
      }
      if (remove) {
        handle = sceneOwner.instantiate(
          {
            count: 0,
            geometryHandles: [],
            geometryIndices: new Uint32Array(0),
            materialHandles: new Uint32Array(0),
            currentTransforms: new Float32Array(0),
            boundsSpheres: new Float32Array(0)
          },
          command
        );
      }
      const snapshot = new GeometryQueryInstanceSnapshot(device, sceneOwner, handle, undefined, command);
      snapshots.push(snapshot);
      snapshot.encode(command);
      const tx = runtime.prepare(command, { scene, view: 1 });
      runtime.encode(tx);
      await scgiReceiverFixture(tx, typeof identities === "undefined" ? [identity] : identities);
      const gpuDirty = invalidator.encode(tx, snapshot, material, 0.25);
      cache.encode(tx, { ...cacheSettings, frame: frame + 1, gpuDirty });
      const read = device.createBuffer({
        size: 1040,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      command.copyBufferToBuffer(gpuDirty, 0, read, 0, 1040);
      try {
        if (abort) {
          command.abort(new Error("dirty abort"));
          await command.gpuDone.catch(() => {});
          handle = previousHandle;
          pending = null;
          return;
        }
        command.finish();
        await command.gpuDone;
        pending = null;
        frame++;
        await read.mapAsync(GPUMapMode.READ);
        const bytes = read.getMappedRange().slice(0);
        read.unmap();
        return { u: new Uint32Array(bytes), f: new Float32Array(bytes) };
      } finally {
        read.destroy();
      }
    };
    const initialDirty = await dirtyFrame();
    assert.ok(initialDirty.u[0] > 0);
    await dirtyFrame({ x: 3, abort: true });
    // Abort leaves the last committed derived facts at x0; the retry's union
    // must still include both x0 and x3 (not the aborted candidate alone).
    const dirtyRetry = await dirtyFrame({ x: 3 });
    assert.ok(dirtyRetry.u[0] > 0);
    assert.equal(dirtyRetry.u[1], 0);
    assert.ok(dirtyRetry.f[4] <= -0.75 && dirtyRetry.f[8] >= 3.75, "old/new union plus influence guard");
    const removed = await dirtyFrame({ remove: true });
    assert.ok(removed.u[0] > 0, "removed geometry retains old bounds dirty");
    const overflow = await dirtyFrame({ count: 40 });
    assert.ok(overflow.u[0] > 32 && overflow.u[1] === 1, "overflow upgrades full dirty");
    const segmented = await checkSegmentedFilter(device);
    return {
      segmented,
      combinations,
      hdrScale: hdr.wf[58],
      hdr: Array.from(hdrDecode),
      cost: filter.estimateCost({ ...filterSettings, frame: 1 }),
      gpuMs: timers,
      dirty: {
        initial: initialDirty.u[0],
        retry: dirtyRetry.u[0],
        removed: removed.u[0],
        overflow: overflow.u[0],
        cost: invalidator.cost
      },
      scope: "actual filter/cache, explicit raw input; transport is independently covered by estimator oracle"
    };
  } catch (error) {
    if (pending && !pending.closed) pending.abort(error);
    throw error;
  } finally {
    await device.queue.onSubmittedWorkDone();
    invalidator.destroy();
    for (const snapshot of snapshots) snapshot.destroy();
    sceneOwner.destroy();
    runtime.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.buffer_allocator_staging.destroy();
  }
}

async function checkSegmentedFilter(device) {
  const limited = new Proxy(device, {
    get(target, key) {
      if (key === "limits")
        return new Proxy(target.limits, {
          get(limits, name) {
            return name === "maxStorageBufferBindingSize" ? 65536 : Reflect.get(limits, name, limits);
          }
        });
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const graphics = scgiGraphics(limited),
    runtime = new ScgiRuntime(limited, 1);
  const reads = [];
  let command;
  try {
    const plan = await runtime.configure(
      { enabled: true, hasGeometry: true, hasLitMaterials: true },
      { ...scgiProfile, width: 65, height: 65 }
    );
    assert.equal(plan.screen.length, 2);
    const cache = await ScgiCache.create(limited, plan),
      filter = await ScgiFilter.create(limited, plan);
    command = scgiCommand(graphics);
    const tx = runtime.prepare(command, { scene: 1, view: 1 });
    runtime.encode(tx);
    await scgiReceiverFixture(tx, typeof identities === "undefined" ? [identity] : identities);
    command.uploadRegions([
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.requests.offset,
        bytes: request([0.1, 0.1, 0])
      },
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.cacheControl.offset,
        bytes: new Uint8Array(new Uint32Array([1]).buffer)
      }
    ]);
    cache.encode(tx, { ...cacheSettings, frame: 1 });
    const raw = new ArrayBuffer(plan.profile.updates * 64),
      rf = new Float32Array(raw),
      ru = new Uint32Array(raw);
    for (let i = 0; i < plan.profile.updates; i++) {
      rf.set(coeff(2), i * 16);
      ru.set([8, 8, 1, 0], i * 16 + 12);
    }
    command.uploadRegions([
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.raw.offset,
        bytes: new Uint8Array(raw)
      }
    ]);
    for (let segment = 0; segment < plan.anchors.length; segment++) {
      const count = plan.anchors[segment].ranges.anchors.count;
      const bytes = new ArrayBuffer(count * 64),
        f = new Float32Array(bytes),
        u = new Uint32Array(bytes);
      for (let i = 0; i < count; i++) {
        const pixel = segment * plan.pixelsPerSegment + i;
        f.set([0.1, 0.1, 0, pixel === plan.halfPixels - 1 ? 0 : 1], i * 16);
        f[i * 16 + 6] = 1;
        f[i * 16 + 8] = 2;
        u[i * 16 + 7] = Math.floor(pixel / plan.halfWidth) * 130 + (pixel % plan.halfWidth) * 2;
        u.set([0, identity[6], identity[8], identity[12]], i * 16 + 12);
      }
      command.uploadRegions([
        {
          destination: tx.publication.anchors[segment].buffer,
          destinationOffset: 0,
          bytes: new Uint8Array(bytes)
        }
      ]);
    }
    tx.publication.estimateComplete = true;
    filter.encode(tx, { ...filterSettings, frame: 1, spatial: true, post: true });
    for (const segment of tx.publication.candidateWorldField.segments) {
      const buffer = device.createBuffer({
        size: segment.buffer.size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      reads.push(buffer);
      command.copyBufferToBuffer(segment.buffer, 0, buffer, 0, buffer.size);
    }
    command.finish();
    await command.gpuDone;
    let visited = 0;
    for (const buffer of reads) {
      await buffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(buffer.getMappedRange());
      for (let i = 0; i < words.length / 16; i++, visited++) {
        if (visited === plan.halfPixels - 1) {
          assert.ok(words.subarray(i * 16, (i + 1) * 16).every((v) => v === 0));
        } else {
          assert.equal(words[i * 16 + 11] & 3, 3, "complete field across physical segments");
          assert.equal(words[i * 16 + 10], Math.floor(visited / 33) * 130 + (visited % 33) * 2);
        }
      }
      buffer.unmap();
    }
    assert.equal(visited, 1089);
    return { segments: reads.length, halfPixels: visited };
  } catch (error) {
    if (command && !command.closed) command.abort(error);
    throw error;
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const buffer of reads) buffer.destroy();
    runtime.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.buffer_allocator_staging.destroy();
  }
}
