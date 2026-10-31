import assert from "node:assert/strict";
import { SCGI_NATIVE_WGSL } from "../../.test-dist/shaders/scgi_native.js";
import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GPU_MESHLET_RASTER_WORK_WGSL } from "../../.test-dist/gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../.test-dist/gpu/GpuVisibilityKeyAbi.js";
import { FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { packScgiIrradiance, unpackScgiIrradiance } from "../../.test-dist/render/gi/ScgiAbi.js";
import { packScgiRecord } from "../../.test-dist/render/gi/ScgiAbi.js";
import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiCache } from "../../.test-dist/render/gi/ScgiCache.js";
import { scgiSeedWgsl } from "../../.test-dist/shaders/scgi_anchor.js";
import { scgiCommand, scgiGraphics, scgiProfile, scgiReceiverFixture } from "./scgi-fixture.mjs";

// Independent BigInt recurrence, double precision disk/plane/SH oracle. The
// actual Native implementation reads a nonconstant field and a real Visibility
// witness; no production shader is replaced by a test evaluator.
const u32 = (x) => BigInt.asUintN(32, x);
const hash = (input) => {
  let x = u32(input);
  x = u32((x ^ (x >> 16n)) * 0x7feb352dn);
  x = u32((x ^ (x >> 15n)) * 0x846ca68bn);
  return u32(x ^ (x >> 16n));
};
function phase(index) {
  const seed = hash(BigInt(index) ^ hash(0n));
  const value = u32(seed + 3646589397n * 3n + hash(0n) + 3316612456n * (seed & 1048575n));
  return (Number(value >> 8n) / 16777216) * 2 * Math.PI;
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
        destinationOffset: 52,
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

export async function runScgiR6GpuOracle(device) {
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
@group(0) @binding(1) var<storage, read> meshlet_work: OEngineMeshletWorkQueueRead;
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
          const append = (sx, sy) => {
            if (
              sx >= 0 &&
              sy >= 0 &&
              sx < half &&
              sy < half &&
              (field[(sy * half + sx) * 16 + 11] & 3) === 3
            ) {
              samples.push(decoded[sy * half + sx]);
            }
          };
          for (let tap = 0; tap < 2; tap++) {
            const angle = phase(pixel) + tap * 2.399963229728653;
            const radius = Math.sqrt((tap + 1) / 2) * 5;
            const sx = Math.floor(x / 2) + Math.trunc(Math.sin(angle) * radius);
            const sy = Math.floor(y / 2) + Math.trunc(Math.cos(angle) * radius);
            append(sx, sy);
          }
          if (samples.length === 0) {
            const bx = Math.floor(x / 2),
              by = Math.floor(y / 2);
            // Independent literal neighborhood. No widening of the three
            // rejected geometry/identity modes is permitted for recovery.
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
              (sum, sh) =>
                sum +
                (sh[c] / Math.sqrt(4 * Math.PI) +
                  Math.sqrt(3 / (4 * Math.PI)) *
                    (sh[3 + c] * shaded[0] + sh[6 + c] * shaded[1] + sh[9 + c] * shaded[2])),
              0
            ) / Math.max(1, samples.length);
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
      exactSnapshot,
      segmentedSeed,
      maximumError,
      nativeTaps: 2,
      radius: 5,
      modes: ["nonconstant", "thin-plane", "normal", "instance", "HDR", "sparse", "invalid", "no-provenance"]
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
