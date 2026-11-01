import { scgiSupportOccupancyWgsl } from "../../.test-dist/shaders/scgi_support.js";
import assert from "node:assert/strict";
import { SCGI_NATIVE_WGSL } from "../../.test-dist/shaders/scgi_native.js";
import {
  ScgiReceiverSnapshot,
  SCGI_RECEIVER_SNAPSHOT_WGSL
} from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GPU_MESHLET_RASTER_WORK_WGSL } from "../../.test-dist/gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../.test-dist/gpu/GpuVisibilityKeyAbi.js";
import { FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { packScgiIrradiance, unpackScgiIrradiance } from "../../.test-dist/render/gi/ScgiAbi.js";
import { packScgiRecord } from "../../.test-dist/render/gi/ScgiAbi.js";
import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiCache } from "../../.test-dist/render/gi/ScgiCache.js";
import { scgiSeedWgsl, scgiWorldSeedWgsl } from "../../.test-dist/shaders/scgi_anchor.js";
import { scgiCommand, scgiGraphics, scgiProfile, scgiReceiverFixture } from "./scgi-fixture.mjs";

// Independent f64 bilinear/plane/SH oracle, using a real Native field and
// Visibility witness. No production shader is replaced by a test evaluator.
async function checkPhysicalDirectory(device) {
  const graphics = scgiGraphics(device);
  const command = scgiCommand(graphics);
  const snapshot = await ScgiReceiverSnapshot.create(device, 2, undefined, new Uint32Array([17, 3]));
  const records = new Uint32Array(88),
    floats = new Float32Array(records.buffer);
  for (let i = 0; i < 2; i++) {
    records.set([i + 1, i + 1, 1, 0], i * 44);
    floats.set([1, 0, 0, 2 + i, 0, 1, 0, 4, 0, 0, 1, 6], i * 44 + 16);
    floats.set([1, 0, 0, 8 + i, 0, 1, 0, 9, 0, 0, 1, 10], i * 44 + 28);
  }
  const buffer = (data) => {
    const b = device.createBuffer({
      size: data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const source = buffer(records),
    lineage = buffer(new Uint32Array([0xffffffff, 0xfffffffe, 77, 91, 5, 0xfffffffd, 88, 92]));
  const materials = new Uint32Array(36);
  materials.set([4, 4]);
  materials[4 + 1 * 8 + 5] = 0xfffffff1;
  materials[4 + 2 * 8 + 5] = 0xfffffff2;
  const material = buffer(materials);
  snapshot.encode(command, source, lineage, material);
  const output = device.createBuffer({
    size: 3 * 112,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({
    size: output.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `
${SCGI_RECEIVER_SNAPSHOT_WGSL}
@group(0) @binding(0) var<storage,read> publication: ScgiReceiverPublication;
@group(0) @binding(1) var<storage,read_write> output: array<ScgiReceiverSnapshotRecord>;
@compute @workgroup_size(1) fn main() {
  output[0] = scgi_receiver_load(&publication, 0u, 17u);
  output[1] = scgi_receiver_load(&publication, 0u, 3u);
  output[2] = scgi_receiver_load(&publication, 0u, 4u);
  output[0].identity[14] = scgi_receiver_physical(&publication, 0u);
  output[1].identity[14] = scgi_receiver_physical(&publication, 1u);
}`
      })
    }
  });
  const pass = command.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: snapshot.buffer } },
        { binding: 1, resource: { buffer: output } }
      ]
    })
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  command.copyBufferToBuffer(output, 0, read, 0, read.size);
  command.finish();
  await command.gpuDone;
  await read.mapAsync(GPUMapMode.READ);
  const actual = new Uint32Array(read.getMappedRange());
  assert.deepEqual([...actual.slice(0, 4)], [0xffffffff, 0xfffffffe, 77, 91]);
  assert.deepEqual([...actual.slice(28, 32)], [5, 0xfffffffd, 88, 92]);
  assert.equal(actual[14], 17, "compact query ordinal0 retains exact physical source slot17");
  assert.equal(actual[42], 3, "compact query ordinal1 retains exact physical source slot3");
  assert.equal(actual[10], 0xfffffff1);
  assert.equal(actual[38], 0xfffffff2);
  assert.ok(
    actual.slice(56).every((v) => v === 0),
    "physical hole cannot alias another compact instance"
  );
  assert.deepEqual([...new Float32Array(actual.buffer).slice(16, 20)], [1, 0, 0, 8]);
  read.unmap();
  snapshot.release();
  for (const b of [source, lineage, material, output, read]) b.destroy();
  graphics.buffer_allocator_main.destroy();
  graphics.buffer_allocator_staging.destroy();
  return { compactRecords: 2, physicalDomain: 18, holeRejected: true };
}

async function checkExactSnapshot(device) {
  const source = device.createBuffer({ size: 112, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const output = device.createBuffer({ size: 80, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 80, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const values = new Uint32Array(28);
  for (let i = 0; i < 16; i++) values[i] = 0xffffffff - i * 257;
  const floats = new Float32Array(values.buffer);
  floats.set([1, 2, 3, 10, 4, 5, 6, 20, 7, 8, 9, 30], 16);
  device.queue.writeBuffer(source, 0, values);
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `
${SCGI_RECEIVER_SNAPSHOT_WGSL}
@group(0) @binding(0) var<storage,read> input: ScgiReceiverSnapshotRecord;
@group(0) @binding(1) var<storage,read_write> output: array<u32>;
@compute @workgroup_size(1) fn main() {
  let reference = array<u32,4>(0u,0xffffffffu,0xfffffffeu,0xfffffffdu);
  let identity = scgi_receiver_identity(input,reference);
  for(var i=0u;i<16u;i++){output[i]=identity[i];}
  let previous = scgi_receiver_previous(input,vec3f(2.0,3.0,4.0));
  for(var i=0u;i<3u;i++){output[16u+i]=bitcast<u32>(previous[i]);}
}`
      })
    }
  });
  const encoder = device.createCommandEncoder(),
    pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: source } },
        { binding: 1, resource: { buffer: output } }
      ]
    })
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, read, 0, 80);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const actual = new Uint32Array(read.getMappedRange());
  const expected = values.slice(0, 16);
  expected[6] = 0xffffffff;
  expected[8] = 0xfffffffe;
  expected[12] = 0xfffffffd;
  expected.fill(0, 13);
  assert.deepEqual(
    actual.slice(0, 16),
    expected,
    "full u32 identity reconstruction without truncation or hash"
  );
  assert.deepEqual(
    [...new Float32Array(actual.buffer).slice(16, 19)],
    [52, 71, 90],
    "column affine motion including off diagonal and translation"
  );
  read.unmap();
  source.destroy();
  output.destroy();
  read.destroy();
  return true;
}

async function checkSegmentedSeed(device) {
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
  const plan = await runtime.configure(
    { enabled: true, hasGeometry: true, hasLitMaterials: true },
    {
      ...scgiProfile,
      width: 65,
      height: 65,
      resolution: 4,
      cascades: 1,
      patches: 4,
      requests: 4,
      updates: 4
    }
  );
  assert.equal(plan.screen.length, 2);
  const cache = await ScgiCache.create(limited, plan);
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({ code: scgiSeedWgsl(plan) })
    }
  });
  const source = 1040,
    pixel = [34, 62],
    position = [(34.5 / 65) * 2 - 1, 1 - (62.5 / 65) * 2, 0.5];
  const identity = new Uint32Array(16).fill(7);
  identity.fill(0, 13);
  const settings = {
    frame: 1,
    originEpoch: 1,
    camera: [0, 0, 0],
    voxelSize: 1,
    bounceEnabled: false,
    evictionAge: 100,
    normalCosine: 0.9,
    planeDistanceScale: 0.02,
    updateAge: 1,
    varianceThreshold: 1
  };
  const resources = [];
  try {
    const command = scgiCommand(graphics),
      history = runtime.prepare(command, { scene: 1, view: 1 });
    runtime.encode(history);
    await scgiReceiverFixture(history, [identity]);
    cache.encode(history, settings);
    let first = 0;
    for (const segment of history.publication.candidateWorldField.segments) {
      const count = segment.plan.ranges.worldField.count,
        bytes = new ArrayBuffer(count * 64),
        words = new Uint32Array(bytes),
        floats = new Float32Array(bytes);
      for (let i = 0; i < count; i++) {
        words.set(packScgiIrradiance([2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0], 1), i * 16);
        floats[i * 16 + 8] = 0.5;
        words[i * 16 + 10] = Math.floor((first + i) / 33) * 2 * 65 + ((first + i) % 33) * 2;
        words[i * 16 + 11] = 3 | (126 << 2) | (65535 << 10) | (1 << 26);
        words.set([0, 7, 7, 7], i * 16 + 12);
      }
      command.uploadRegions([
        { destination: segment.buffer, destinationOffset: 0, bytes: new Uint8Array(bytes) }
      ]);
      first += count;
    }
    command.copyBufferToBuffer(
      history.publication.world.buffer,
      0,
      history.publication.candidateNumeric.buffer,
      0,
      256
    );
    history.markFieldComplete();
    command.finish();
    await command.gpuDone;
    const seedCommand = scgiCommand(graphics),
      tx = runtime.prepare(seedCommand, { scene: 1, view: 1 });
    runtime.encode(tx);
    await scgiReceiverFixture(tx, [identity]);
    const request = packScgiRecord("request", {
      positionRadius: [...position, 0],
      normal: [0, 0, 1],
      source: 0,
      identity: identity.slice(0, 12),
      cellRankPixelStatus: [0, 0, source, 1],
      identityTail: identity.slice(12)
    });
    seedCommand.uploadRegions([
      {
        destination: tx.publication.receiverSnapshot.buffer,
        destinationOffset: 68,
        bytes: new Uint8Array(new Uint32Array([1]).buffer)
      },
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.requests.offset,
        bytes: request
      },
      {
        destination: tx.publication.privateScratch.buffer,
        destinationOffset: plan.scratch.ranges.cacheControl.offset,
        bytes: new Uint8Array(new Uint32Array([1]).buffer)
      }
    ]);
    cache.encode(tx, { ...settings, frame: 2 });
    const local = source - plan.pixelsPerSegment;
    seedCommand.uploadRegions([
      {
        destination: tx.publication.anchors[1].buffer,
        destinationOffset: local * 64,
        bytes: packScgiRecord("anchor", {
          positionValid: [...position, 1],
          normal: [0, 0, 1],
          sourcePixel: pixel[1] * 65 + pixel[0],
          depth: 0.5,
          reserved: [0, 0, 0],
          receiverReference: [0, 7, 7, 7]
        })
      }
    ]);
    let anchorFirst = 0;
    for (const anchor of tx.publication.anchors) {
      let historyFirst = 0;
      for (const old of tx.publication.previousWorldField.segments) {
        const data = new ArrayBuffer(320),
          u = new Uint32Array(data),
          f = new Float32Array(data);
        const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        for (let i = 0; i < 4; i++) f.set(matrix, i * 16);
        f[30] = -1;
        f[46] = 1;
        f[62] = -1;
        u.set([65, 65, anchorFirst, anchor.plan.ranges.anchors.count], 64);
        u.set([historyFirst, old.plan.ranges.worldField.count, 0, 0], 68);
        f.set([0.1, 0.9, 1, 1], 72);
        u[76] = 1;
        const uniform = seedCommand.allocateTransientBufferAndLoad(data);
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            uniform,
            tx.publication.world.buffer,
            tx.publication.privateScratch.buffer,
            anchor.buffer,
            old.buffer,
            tx.publication.previousNumeric.buffer,
            tx.publication.receiverSnapshot.buffer,
            tx.publication.previousReceiverSnapshot.buffer
          ].map((buffer, binding) => ({ binding, resource: { buffer } }))
        });
        const pass = seedCommand.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroupsIndirect(
          tx.publication.queryBatch.buffer,
          plan.batch.ranges.cacheIndirect.offset + 48
        );
        pass.end();
        historyFirst += old.plan.ranges.worldField.count;
      }
      anchorFirst += anchor.plan.ranges.anchors.count;
    }
    const read = device.createBuffer({
      size: plan.world.bytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    resources.push(read);
    seedCommand.copyBufferToBuffer(tx.publication.world.buffer, 0, read, 0, read.size);
    seedCommand.finish();
    await seedCommand.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(read.getMappedRange()),
      floats = new Float32Array(words.buffer);
    let seeded = 0;
    for (let slot = 0; slot < 4; slot++) {
      const at = plan.world.ranges.patches.offset / 4 + slot * 76;
      if (words[at + 69]) {
        seeded++;
        assert.equal(words[at + 39], 16);
        assert.equal(words[at + 24], 0);
        assert.equal(floats[at + 40], 2);
      }
    }
    assert.equal(
      seeded,
      1,
      "sparse indirect seed joins receiver and old history in nonzero physical segment exactly once"
    );
    read.unmap();
    return { segments: 2, source, seeded };
  } finally {
    await device.queue.onSubmittedWorkDone();
    runtime.destroy();
    for (const resource of resources) resource.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.buffer_allocator_staging.destroy();
  }
}

async function checkWorldSeed(device) {
  const runtime = new ScgiRuntime(device, 1);
  const plan = await runtime.configure(
    { enabled: true, hasGeometry: true, hasLitMaterials: true },
    {
      ...scgiProfile,
      resolution: 8,
      cascades: 2
    }
  );
  const build = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({ code: scgiSupportOccupancyWgsl(plan) })
    }
  });
  const module = device.createShaderModule({ code: scgiWorldSeedWgsl(plan) });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const buffers = [];
  function buffer(data, read = false) {
    const b = device.createBuffer({
      size: data.byteLength,
      usage:
        GPUBufferUsage.COPY_DST |
        (read ? GPUBufferUsage.MAP_READ : GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
    });
    if (!read) device.queue.writeBuffer(b, 0, data);
    buffers.push(b);
    return b;
  }
  const pb = plan.world.ranges.patches.offset / 4,
    cb = plan.world.ranges.cacheState.offset / 4,
    mb = plan.world.ranges.map.offset / 4;
  const nb = plan.numeric.ranges.irradiance.offset / 4;
  const sourceIdentity = [7, 11, 13, 17, 19, 23, 29, 31, 0, 37, 41, 43];
  let checked = 0;
  try {
    for (const mode of [
      "valid",
      "HDR",
      "thin",
      "normal",
      "dirty",
      "generation",
      "transport",
      "epoch",
      "immature",
      "target-already-seeded",
      ...Array.from({ length: 11 }, (_, i) => "identity" + [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11][i])
    ]) {
      const world = new Uint32Array(plan.world.bytes / 4),
        wf = new Float32Array(world.buffer),
        scratch = new Uint32Array(plan.scratch.bytes / 4),
        previous = new Uint32Array(plan.numeric.bytes / 4),
        pf = new Float32Array(previous.buffer);
      world.set([1, 1, 1, 1, 1, 1, 1, 0]);
      previous.set(world.subarray(0, 8));
      wf.set([0, 0, 0], 8);
      wf[27] = 1;
      wf[31] = 2;
      world.set([0xfffffffc, 0xfffffffc, 0xfffffffc], 40);
      world.set([0xfffffffc, 0xfffffffc, 0xfffffffc], 44);
      const n = [0.888, 0.41629, 0.19536],
        den = n.reduce((a, b) => a + Math.abs(b), 0);
      const direction =
        Math.floor(((n[1] / den) * 0.5 + 0.5) * 4) * 4 + Math.floor(((n[0] / den) * 0.5 + 0.5) * 4);
      const coefficients = [2, 3, 4, 0.2, 0.3, 0.4, -0.2, -0.3, -0.4, 0.5, 0.6, 0.7];
      const magnitude = mode === "HDR" ? 2 ** 90 : 1;
      for (let slot = 0; slot < 2; slot++) {
        const at = pb + slot * 76;
        wf.set([0.1 + slot * 0.3, 0.1, 0.1], at);
        wf.set([0, 0, 1], at + 4);
        world.set(sourceIdentity, at + 8);
        world[at + 23] = 1;
        world[at + 31] = 1;
        world[cb + slot * 4 + 3] = 1;
      }
      world[cb + 1] = 1;
      world[mb + direction * 2] = 1;
      world[mb + direction * 2 + 1] = 1;
      previous.set([1, 1, 8, 1], nb + 16);
      pf.set(
        coefficients.map((x) => x * magnitude),
        nb + 20
      );
      scratch[plan.scratch.ranges.seedList.offset / 4] = 0;
      scratch[plan.scratch.ranges.cacheControl.offset / 4 + 35] = 1;
      let accepted = mode === "valid" || mode === "HDR";
      if (mode === "thin") wf[pb + 76 + 2] = 0.2;
      if (mode === "normal") wf.set([1, 0, 0], pb + 76 + 4);
      if (mode === "dirty") world[cb + 5] = 1;
      if (mode === "generation") previous[nb + 16] = 2;
      if (mode === "transport") previous[nb + 17] = 2;
      if (mode === "epoch") previous[4] = 2;
      if (mode === "immature") previous[nb + 18] = 7;
      if (mode === "target-already-seeded") world[pb + 39] = 5;
      if (mode.startsWith("identity")) world[pb + 76 + 8 + Number(mode.slice(8))]++;
      const wb = buffer(world),
        sb = buffer(scratch),
        old = buffer(previous),
        read = buffer(world, true);
      const occupancy = buffer(new Uint32Array(plan.support.bytes / 4));
      const e = device.createCommandEncoder(),
        buildPass = e.beginComputePass();
      buildPass.setPipeline(build);
      buildPass.setBindGroup(
        0,
        device.createBindGroup({
          layout: build.getBindGroupLayout(0),
          entries: [wb, occupancy].map((buffer, binding) => ({ binding, resource: { buffer } }))
        })
      );
      buildPass.dispatchWorkgroups(Math.ceil(plan.cells / 1024));
      buildPass.end();
      const pass = e.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            [0, wb],
            [1, sb],
            [2, old],
            [3, occupancy]
          ].map(([binding, buffer]) => ({ binding, resource: { buffer } }))
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
      e.copyBufferToBuffer(wb, 0, read, 0, world.byteLength);
      device.queue.submit([e.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Uint32Array(read.getMappedRange()),
        af = new Float32Array(actual.buffer);
      assert.equal(
        actual[pb + 39],
        accepted ? 16 : mode === "target-already-seeded" ? 5 : 0,
        `world seed ${mode} count`
      );
      assert.equal(actual[pb + 24], 0, "world seed does not fabricate a real cohort");
      if (accepted)
        for (let i = 0; i < 12; i++)
          assert.ok(
            Math.abs(af[pb + 40 + i] / magnitude - coefficients[i]) < 1e-6,
            `world seed ${mode}/${i}`
          );
      read.unmap();
      checked++;
    }
    return {
      checked,
      scope: "committed A0 spatial initialization, exact dependencies, HDR and thin-surface rejection"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const b of buffers) b.destroy();
    runtime.destroy();
  }
}

export async function runScgiR6GpuOracle(device) {
  const physicalDirectory = await checkPhysicalDirectory(device);
  const worldSeed = await checkWorldSeed(device);
  const exactSnapshot = await checkExactSnapshot(device);
  const segmentedSeed = await checkSegmentedSeed(device);
  const width = 32,
    height = 32,
    half = 16,
    records = half * half;
  const resources = [];
  const buffer = (data, uniform = false) => {
    const value = device.createBuffer({
      size: data.byteLength,
      usage:
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(value, 0, data);
    resources.push(value);
    return value;
  };
  const module = device.createShaderModule({
    code: /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_MESHLET_RASTER_WORK_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL.replaceAll("@group(1)", "@group(0)").replace("storage, read", "storage, read_write")}
struct Settings {
  dimensions: vec4u,
  inverse_view_projection: mat4x4f,
  view_matrix: mat4x4f,
  camera_position_exposure: vec4f,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(3) var visibility: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> output: array<vec4f>;
${SCGI_NATIVE_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= 1024u) { return; }
  let pixel = vec2u(id.x % 32u, id.x / 32u);
  scgi_receiver_slot = 0u;
  scgi_receiver_position = vec3f((vec2f(pixel) + 0.5) / 32.0 * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0);
  scgi_receiver_normal = vec3f(0.0, 0.0, 1.0);
  let shaded = normalize(vec3f(0.25, -0.35, 1.0));
  output[id.x] = scgi_native_irradiance(shaded, pixel);
}`
  });
  const errors = (await module.getCompilationInfo()).messages.filter((x) => x.type === "error");
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const settings = new Float32Array(40);
  new Uint32Array(settings.buffer).set([width, height]);
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  settings.set(identity, 4);
  settings.set(identity, 20);
  settings[18] = -1;
  settings[34] = -1;
  settings[38] = 1;
  const ranges = new Uint32Array(32);
  ranges.set([0, 0, 0, records * 16], 4);
  ranges.set([half, half, 0, 1], 8);
  ranges.set([width, height, 0, 0], 16);
  ranges.set([0, 0, 0, half], 20);
  const field = new Uint32Array(records * 16);
  const fieldFloats = new Float32Array(field.buffer);
  const decoded = [];
  for (let i = 0; i < records; i++) {
    const x = i % half,
      y = Math.floor(i / half);
    const value = [1 + x / 16, 2 + y / 16, 3 + (x + y) / 16];
    const coefficients = [
      ...value,
      ...value.map((v) => v * 0.35),
      ...value.map((v) => -v * 0.2),
      ...value.map((v) => v * 0.45)
    ];
    const packed = packScgiIrradiance(coefficients, 1);
    field.set(packed, i * 16);
    fieldFloats[i * 16 + 8] = 1;
    field[i * 16 + 10] = y * 2 * width + x * 2;
    field[i * 16 + 11] = 3 | (126 << 2) | (32768 << 10) | (1 << 26);
    decoded.push([...unpackScgiIrradiance(packed, 1)]);
  }
  const work = new Uint32Array(14);
  work.set([1, 1, 0, 1, 0, 1]);
  const output = buffer(new Float32Array(1024 * 4));
  const directory = buffer(field);
  const uniform = buffer(settings, true),
    rangeBuffer = buffer(ranges, true),
    workBuffer = buffer(work);
  const visibility = device.createTexture({
    size: [width, height],
    format: "r32uint",
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
  });
  resources.push(visibility);
  device.queue.writeTexture(
    { texture: visibility },
    new Uint32Array(width * height),
    { bytesPerRow: width * 4 },
    [width, height]
  );
  const read = device.createBuffer({
    size: output.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  resources.push(read);
  let maximumError = 0,
    checked = 0;
  const shaded = [0.25, -0.35, 1],
    norm = Math.hypot(...shaded);
  shaded.forEach((v, i) => (shaded[i] = v / norm));
  try {
    for (const mode of [
      "nonconstant",
      "thin-plane",
      "normal",
      "instance",
      "HDR",
      "sparse",
      "invalid",
      "no-provenance"
    ]) {
      const scale = mode === "HDR" ? 2 ** 90 : 1;
      for (let i = 0; i < records; i++) {
        fieldFloats[i * 16 + 8] = mode === "thin-plane" ? 1.01 : 1;
        field[i * 16 + 9] = mode === "normal" ? 32767 : 0;
        field[i * 16 + 12] = mode === "instance" ? 1 : 0;
        field[i * 16 + 11] = 3 | ((126 + (mode === "HDR" ? 90 : 0)) << 2) | (32768 << 10) | (1 << 26);
        if (mode === "sparse" && i % 17 !== 0) field[i * 16 + 11] = 0;
        if (mode === "invalid") field[i * 16 + 11] = 0;
        if (mode === "no-provenance") field[i * 16 + 11] &= ~(1 << 26);
      }
      device.queue.writeBuffer(directory, 0, field);
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniform } },
            { binding: 1, resource: { buffer: workBuffer } },
            { binding: 2, resource: { buffer: directory } },
            { binding: 3, resource: visibility.createView() },
            { binding: 4, resource: { buffer: output } },
            { binding: 9, resource: { buffer: rangeBuffer } }
          ]
        })
      );
      pass.dispatchWorkgroups(16);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Float32Array(read.getMappedRange());
      for (let pixel = 0; pixel < 1024; pixel++) {
        const x = pixel % width,
          y = Math.floor(pixel / width),
          samples = [];
        if (mode === "nonconstant" || mode === "HDR" || mode === "sparse") {
          const append = (sx, sy, weight = 1) => {
            if (
              sx >= 0 &&
              sy >= 0 &&
              sx < half &&
              sy < half &&
              weight > 0 &&
              (field[(sy * half + sx) * 16 + 11] & 3) === 3
            ) {
              samples.push([decoded[sy * half + sx], weight]);
            }
          };
          const cx = (x - 0.5) / 2,
            cy = (y - 0.5) / 2,
            bx = Math.floor(cx),
            by = Math.floor(cy);
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              append(bx + dx, by + dy, (dx ? cx - bx : 1 - cx + bx) * (dy ? cy - by : 1 - cy + by));
            }
          if (!samples.length) {
            const bx = Math.floor(x / 2),
              by = Math.floor(y / 2);
            for (let tap = 0; tap < 2; tap++) {
              const angle = tap * 2.399963229728653,
                radius = Math.sqrt((tap + 1) / 2) * 5;
              append(bx + Math.trunc(Math.sin(angle) * radius), by + Math.trunc(Math.cos(angle) * radius));
              if (samples.length) break;
            }
            if (!samples.length)
              for (const [dx, dy] of [
                [0, 0],
                [-1, -1],
                [0, -1],
                [1, -1],
                [-1, 0],
                [1, 0],
                [-1, 1],
                [0, 1],
                [1, 1]
              ]) {
                append(bx + dx, by + dy);
                if (samples.length) break;
              }
          }
        }
        assert.equal(actual[pixel * 4 + 3], Number(samples.length > 0), `${mode} availability ${pixel}`);
        for (let c = 0; c < 3; c++) {
          const expected =
            samples.reduce(
              (sum, [sh, weight]) =>
                sum +
                weight *
                  (sh[c] / Math.sqrt(4 * Math.PI) +
                    Math.sqrt(3 / (4 * Math.PI)) *
                      (sh[3 + c] * shaded[0] + sh[6 + c] * shaded[1] + sh[9 + c] * shaded[2])),
              0
            ) /
            Math.max(
              1e-30,
              samples.reduce((sum, [, weight]) => sum + weight, 0)
            );
          const error = Math.abs(actual[pixel * 4 + c] / scale - expected);
          maximumError = Math.max(maximumError, error);
          assert.ok(error < 2e-6, `${mode} nonconstant shaded SH ${pixel}/${c}: ${error}`);
          checked++;
        }
      }
      read.unmap();
    }
    return {
      checked,
      physicalDirectory,
      exactSnapshot,
      worldSeed,
      segmentedSeed,
      maximumError,
      nativeTaps: 4,
      radius: 5,
      modes: ["nonconstant", "thin-plane", "normal", "instance", "HDR", "sparse", "invalid", "no-provenance"]
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
