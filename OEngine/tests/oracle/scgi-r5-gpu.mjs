import { scgiReceiverFixture } from "./scgi-fixture.mjs";
import assert from "node:assert/strict";
import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiCache } from "../../.test-dist/render/gi/ScgiCache.js";
import { ScgiFilter } from "../../.test-dist/render/gi/ScgiFilter.js";
import { packScgiRecord } from "../../.test-dist/render/gi/ScgiAbi.js";
import { SCGI_SAMPLING_WGSL } from "../../.test-dist/render/gi/ScgiSampling.js";
import {
  surfaceCacheGiSettings,
  surfaceCacheGiFilter
} from "../../.test-dist/render/gi/SurfaceCacheGiSettings.js";
import { scgiGraphics, scgiCommand } from "./scgi-fixture.mjs";

// f64 reference, independent from production shader helpers and stored relative
// variance. A physical variance is representable in f64 for all these inputs.
function weight(count, mean, variance, old) {
  if (!count) return 1;
  if (count < 32) return 1 - 1 / count;
  const deviation = Math.sqrt(Math.max(0, variance));
  const drift = Math.abs(mean - old);
  const t = deviation === 0 ? Number(drift !== 0) : Math.min(1, (drift / deviation) * 0.25);
  const response = t * t * (3 - 2 * t);
  return 0.995 * (1 - response) + 0.91 * response;
}
function integrate(state, value, post, reset = false, failed = false, resetPost = false) {
  if (failed) return state;
  const oldCount = reset ? 0 : state.effective;
  const count = Math.min(oldCount + 1, 32);
  const result = {
    ...state,
    count: state.count + 1,
    effective: count,
    mean: [],
    variance: [],
    a0: [],
    a2: []
  };
  for (let c = 0; c < 3; c++) {
    const oldMean = reset ? 0 : state.mean[c];
    const oldVariance = reset ? 0 : state.variance[c];
    const h = oldCount === 0 ? 0 : Math.min(1 - 1 / oldCount, 0.91);
    const mean = value[c] * (1 - h) + oldMean * h;
    const variance = Math.max(0, (value[c] - mean) * (value[c] - oldMean) * 0.09 + oldVariance * 0.91);
    result.mean[c] = mean;
    result.variance[c] = variance;
    const w0 = weight(count, mean, variance, state.a0[c]);
    for (let term = 0; term < 4; term++) {
      const i = term * 3 + c;
      result.a0[i] = value[i] * (1 - w0) + state.a0[i] * w0;
    }
    const w2 = !post || reset || resetPost || count <= 1 ? 0 : weight(count, mean, variance, state.a2[c]);
    for (let term = 0; term < 4; term++) {
      const i = term * 3 + c;
      result.a2[i] = result.a0[i] * (1 - w2) + state.a2[i] * w2;
    }
  }
  return result;
}
function valueAt(frame, magnitude) {
  const base = frame < 5 ? 0 : frame < 38 ? 0.25 + ((frame * 17) % 13) / 7 : frame < 70 ? 6 : 0;
  const rgb = [base, base * 0.4, base * 1.5].map((v) => v * magnitude);
  return [
    ...rgb,
    ...rgb.map((v) => v * (frame % 2 ? 0.3 : -0.2)),
    ...rgb.map((v) => v * 0.1),
    ...rgb.map((v) => v * 0.45)
  ];
}
const initial = () => ({
  count: 0,
  effective: 0,
  mean: [0, 0, 0],
  variance: [0, 0, 0],
  a0: new Array(12).fill(0),
  a2: new Array(12).fill(0)
});

export async function runScgiR5GpuOracle(device) {
  const graphics = scgiGraphics(device),
    runtimes = [],
    resources = [];
  const summaries = [];
  let maximumRelativeError = 0;
  const profile = {
    width: 1,
    height: 1,
    resolution: 4,
    cascades: 1,
    patches: 4,
    requests: 4,
    bounceRequests: 2,
    updates: 4,
    rayBatch: 8
  };
  try {
    for (const magnitude of [1, 1e30])
      for (const spatial of [false, true])
        for (const post of [false, true])
          for (const seeded of [false, true]) {
            const runtime = new ScgiRuntime(device, runtimes.length + 1);
            runtimes.push(runtime);
            const plan = await runtime.configure(
              { enabled: true, hasGeometry: true, hasLitMaterials: true },
              profile
            );
            const cache = await ScgiCache.create(device, plan),
              filter = await ScgiFilter.create(device, plan);
            const frameBytes = 76 * 4;
            const read = device.createBuffer({
              size: 90 * frameBytes,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
            });
            resources.push(read);
            let expected = initial();
            const references = [];
            if (seeded) {
              expected.effective = 16;
              expected.mean = [3, 1.2, 4.5].map((v) => v * magnitude);
              expected.a0 = [
                ...expected.mean,
                ...expected.mean.map((v) => v * 0.3),
                ...expected.mean.map((v) => v * 0.1),
                ...expected.mean.map((v) => v * 0.45)
              ];
              expected.a2 = [...expected.a0];
            }
            for (let frame = 1; frame <= 90; frame++) {
              if (frame === 20) {
                const aborted = scgiCommand(graphics);
                const attempt = runtime.prepare(aborted, { scene: 1, view: 1 });
                const serial = runtime.sampleSerial;
                runtime.encode(attempt);
                aborted.uploadRegions([
                  {
                    destination: attempt.publication.world.buffer,
                    destinationOffset: plan.world.ranges.patches.offset + 40 * 4,
                    bytes: new Uint8Array(new Float32Array(12).fill(99).buffer)
                  }
                ]);
                aborted.abort(new Error("R5 numeric attempt before submit"));
                await aborted.gpuDone.catch(() => {});
                assert.equal(runtime.sampleSerial, serial, "abort preserves sampler/publication phase");
              }
              const command = scgiCommand(graphics),
                tx = runtime.prepare(command, { scene: 1, view: 1 });
              runtime.encode(tx);
    await scgiReceiverFixture(tx);
              const scratch = tx.publication.privateScratch;
              const request = packScgiRecord("request", {
                positionRadius: [0.2, 0.2, 0, 0],
                normal: [0, 0, 1],
                source: 0,
                identity: [1, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
                cellRankPixelStatus: [0, 0, 0, 1],
                identityTail: [0, 0, 0, 0]
              });
              command.uploadRegions([
                {
                  destination: scratch.buffer,
                  destinationOffset: plan.scratch.ranges.requests.offset,
                  bytes: request
                },
                {
                  destination: scratch.buffer,
                  destinationOffset: plan.scratch.ranges.cacheControl.offset,
                  bytes: new Uint8Array(new Uint32Array([1]).buffer)
                }
              ]);
              cache.encode(tx, {
                frame,
                originEpoch: 1,
                camera: [0, 0, 0],
                voxelSize: 1,
                bounceEnabled: true,
                evictionAge: 120,
                normalCosine: 0.9,
                planeDistanceScale: 0.02,
                updateAge: 1,
                varianceThreshold: 1
              });
              if (seeded && frame === 1) {
                const words = new Uint32Array(76),
                  floats = new Float32Array(words.buffer);
                floats.set(expected.mean, 32);
                floats.set(expected.a0, 40);
                floats.set(expected.a2, 52);
                words[39] = 16;
                words[69] = 1;
                words.set([1, 1, 1, 0], 64);
                command.uploadRegions([
                  {
                    destination: tx.publication.world.buffer,
                    destinationOffset: plan.world.ranges.patches.offset + 32 * 4,
                    bytes: new Uint8Array(words.buffer, 32 * 4, 44 * 4)
                  },
                  {
                    destination: tx.publication.world.buffer,
                    destinationOffset: plan.world.ranges.cacheState.offset + 4,
                    bytes: new Uint8Array(4)
                  },
                  {
                    destination: tx.publication.world.buffer,
                    destinationOffset: 88,
                    bytes: new Uint8Array(new Uint32Array([1]).buffer)
                  }
                ]);
              }
              const reset = frame === 55;
              const epoch = frame < 55 ? 1 : 2;
              command.uploadRegions([
                {
                  destination: tx.publication.world.buffer,
                  destinationOffset: 16,
                  bytes: new Uint8Array(new Uint32Array([epoch, 1, 1, 0]).buffer)
                }
              ]);
              const failed = frame === 34 || frame === 56;
              const value = valueAt(frame, magnitude);
              const raw = new Uint32Array(16);
              new Float32Array(raw.buffer).set(value);
              raw.set([2, 2, Number(!failed), failed ? 4 : 0], 12);
              command.uploadRegions([
                {
                  destination: scratch.buffer,
                  destinationOffset: plan.scratch.ranges.raw.offset,
                  bytes: new Uint8Array(raw.buffer)
                }
              ]);
              tx.publication.estimateComplete = true;
              cache.encodeBounce(tx);
              filter.encode(tx, {
                ...surfaceCacheGiFilter(surfaceCacheGiSettings({}), frame, 1),
                spatial,
                post
              });
              command.copyBufferToBuffer(
                tx.publication.world.buffer,
                plan.world.ranges.patches.offset,
                read,
                (frame - 1) * frameBytes,
                frameBytes
              );
              command.finish();
              await command.gpuDone;
              expected = integrate(expected, value, post, reset, failed, frame === 1);
              references.push(expected);
            }
            await read.mapAsync(GPUMapMode.READ);
            const mapped = read.getMappedRange(),
              u = new Uint32Array(mapped),
              f = new Float32Array(mapped);
            for (let frame = 0; frame < 90; frame++) {
              const at = frame * 76,
                reference = references[frame];
              assert.equal(u[at + 24], reference.count, `real cohort ${frame}`);
              assert.equal(u[at + 39], reference.effective, `effective count ${frame}`);
              const scale = Math.max(magnitude, 1e-30);
              for (let i = 0; i < 12; i++)
                for (const [offset, key] of [
                  [40, "a0"],
                  [52, "a2"]
                ]) {
                  const error = Math.abs(f[at + offset + i] - reference[key][i]) / scale;
                  maximumRelativeError = Math.max(maximumRelativeError, error);
                  assert.ok(
                    error <= 2e-4,
                    `independent temporal ${magnitude}/${spatial}/${post}/${frame}/${key}/${i}: ${f[at + offset + i]} vs ${reference[key][i]}`
                  );
                }
              for (let c = 0; c < 3; c++) {
                assert.ok(
                  Math.abs(f[at + 32 + c] - reference.mean[c]) / scale <= 2e-4,
                  `short mean ${frame}/${c}`
                );
                const denom = Math.max(Math.abs(reference.mean[c]), 1.17549435e-38);
                const relative = reference.variance[c] / denom / denom;
                assert.ok(
                  Math.abs(f[at + 36 + c] - relative) <= 2e-3 * Math.max(1, relative),
                  `short variance ${frame}/${c}`
                );
              }
            }
            read.unmap();
            summaries.push({ magnitude, spatial, post, seeded, frames: 90 });
          }
    // Transport-version resets preserve logical sample attempts within the
    // same slot lifetime; abort retries cannot restart a rejected sequence.
    const serialRuntime = new ScgiRuntime(device, runtimes.length + 1);
    runtimes.push(serialRuntime);
    const serialPlan = await serialRuntime.configure(
      { enabled: true, hasGeometry: true, hasLitMaterials: true },
      profile
    );
    const serialCache = await ScgiCache.create(device, serialPlan);
    const serialRead = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    resources.push(serialRead);
    for (let revision = 1; revision <= 2; revision++) {
      const command = scgiCommand(graphics),
        tx = serialRuntime.prepare(command, { scene: 1, view: 1 });
      serialRuntime.encode(tx);
      const record = packScgiRecord("request", {
        positionRadius: [0.2, 0.2, 0, 0],
        normal: [0, 0, 1],
        source: 0,
        identity: [1, 1, 0, 1, 0, 0, 1, 1, 0, 0, revision, 0],
        cellRankPixelStatus: [0, 0, 0, 1],
        identityTail: [0, 0, 0, 0]
      });
      command.uploadRegions([
        {
          destination: tx.publication.privateScratch.buffer,
          destinationOffset: serialPlan.scratch.ranges.requests.offset,
          bytes: record
        },
        {
          destination: tx.publication.privateScratch.buffer,
          destinationOffset: serialPlan.scratch.ranges.cacheControl.offset,
          bytes: new Uint8Array(new Uint32Array([1]).buffer)
        }
      ]);
      serialCache.encode(tx, {
        frame: revision,
        originEpoch: 1,
        camera: [0, 0, 0],
        voxelSize: 1,
        bounceEnabled: true,
        evictionAge: 120,
        normalCosine: 0.9,
        planeDistanceScale: 0.02,
        updateAge: 1,
        varianceThreshold: 1
      });
      if (revision === 1)
        command.uploadRegions([
          {
            destination: tx.publication.world.buffer,
            destinationOffset: serialPlan.world.ranges.patches.offset + 25 * 4,
            bytes: new Uint8Array(new Uint32Array([0xfffffffd, 7]).buffer)
          }
        ]);
      else
        command.copyBufferToBuffer(
          tx.publication.world.buffer,
          serialPlan.world.ranges.patches.offset + 24 * 4,
          serialRead,
          0,
          16
        );
      command.finish();
      await command.gpuDone;
    }
    await serialRead.mapAsync(GPUMapMode.READ);
    const preserved = new Uint32Array(serialRead.getMappedRange());
    assert.equal(preserved[1], 0xfffffffd);
    assert.equal(preserved[2], 7);
    serialRead.unmap();
    const spatialChecks = await checkSpatial(device, graphics, runtimes, resources);
    // Independent bigint integer recurrence and per-dimension/epoch separation.
    const sampleCount = 8192,
      sampleBytes = sampleCount * 16;
    const samples = device.createBuffer({
      size: sampleBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    resources.push(samples);
    const read = device.createBuffer({
      size: sampleBytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    resources.push(read);
    const module = device.createShaderModule({
      code: `${SCGI_SAMPLING_WGSL}
@group(0) @binding(0) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
 if(id.x>=${sampleCount}u){return;}
 let regular = id.x >= 4096u;
 let seed = select(scgi_patch_seed(id.x%8u,id.x/8u+1u), scgi_patch_seed(0u,1u), regular);
 let index = select(id.x*12345u,id.x-4096u,regular);
 let epoch = select(id.x%3u,0u,regular);
 let a=scgi_kronecker2(seed,index,epoch,0u);
 let b=scgi_kronecker2(seed,index,epoch,4u);
 output[id.x]=vec4f(a,b);
}`
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: samples } }]
      })
    );
    pass.dispatchWorkgroups(sampleCount / 64);
    pass.end();
    encoder.copyBufferToBuffer(samples, 0, read, 0, sampleBytes);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    const hash = (n) => {
      let x = n >>> 0;
      x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
      x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
      return (x ^ (x >>> 16)) >>> 0;
    };
    const alpha = [3242174889n, 2447445414n, 3316612456n, 1538627358n];
    const unique = new Set();
    for (let i = 0; i < sampleCount; i++) {
      const regular = i >= 4096;
      const seed = regular ? hash(hash(1)) : hash((i % 8) ^ hash(Math.floor(i / 8) + 1));
      unique.add(values[i * 4]);
      for (let lane = 0; lane < 4; lane++) {
        const d = lane < 2 ? lane : lane + 6;
        const shuffled = BigInt((regular ? i - 4096 : (i * 12345) >>> 0) + seed) & 1048575n;
        const bits = BigInt.asUintN(
          32,
          BigInt(seed) +
            3646589397n * BigInt(Math.floor(d / 4)) +
            BigInt(hash(regular ? 0 : i % 3)) +
            alpha[d % 4] * shuffled
        );
        const expected = Number(bits >> 8n) / 16777216;
        assert.equal(values[i * 4 + lane], expected, `integer QRNG ${i}/${lane}`);
      }
    }
    assert.ok(unique.size > sampleCount * 0.99, "logical patches/lifetimes decorrelate seeds");
    const occupancy = new Uint32Array(256);
    let meanX = 0,
      meanY = 0;
    for (let i = 4096; i < sampleCount; i++) {
      const x = values[i * 4],
        y = values[i * 4 + 1];
      meanX += x / 4096;
      meanY += y / 4096;
      occupancy[Math.floor(y * 16) * 16 + Math.floor(x * 16)]++;
    }
    assert.ok(
      Math.abs(meanX - 0.5) < 0.002 && Math.abs(meanY - 0.5) < 0.002,
      "Kronecker sequence covers the unit square"
    );
    assert.ok(Math.max(...occupancy) - Math.min(...occupancy) <= 12, "bounded fixed-seed 2D discrepancy");
    read.unmap();
    return {
      passed: true,
      temporal: summaries,
      maximumRelativeError,
      spatialChecks,
      qrngCases: sampleCount,
      scope:
        "independent f64 raw stream vs real Runtime/Cache/Filter; independent bigint sampler vs real WGSL, not Renderer quality/performance"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const runtime of runtimes) runtime.destroy();
    for (const resource of resources) resource.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.buffer_allocator_staging.destroy();
  }
}

async function checkSpatial(device, graphics, runtimes, resources) {
  const runtime = new ScgiRuntime(device, runtimes.length + 1);
  runtimes.push(runtime);
  const profile = {
    width: 1,
    height: 1,
    resolution: 8,
    cascades: 1,
    patches: 4,
    requests: 4,
    bounceRequests: 1,
    updates: 4,
    rayBatch: 8
  };
  const plan = await runtime.configure({ enabled: true, hasGeometry: true, hasLitMaterials: true }, profile);
  const cache = await ScgiCache.create(device, plan),
    filter = await ScgiFilter.create(device, plan);
  const positions = [
    [-0.6, -0.2, 0],
    [0.4, -0.2, 0],
    [-0.6, 0.8, 0],
    [0.4, 0.8, 0]
  ];
  const read = device.createBuffer({
    size: 32 * 4 * 48,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  resources.push(read);
  const producer = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `
@group(0) @binding(0) var<storage,read_write> scratch:array<u32>;
@compute @workgroup_size(4) fn main(@builtin(global_invocation_id) id:vec3u) {
 let slot=scratch[${plan.scratch.ranges.updateList.offset / 4}u+id.x];
 let at=${plan.scratch.ranges.raw.offset / 4}u+id.x*16u;
 for(var term=0u;term<4u;term++){for(var c=0u;c<3u;c++){
  let factor=array<f32,4>(1.0,.3,.1,.45)[term];
  scratch[at+term*3u+c]=bitcast<u32>(f32(slot+1u)*factor*f32(c+1u));
 }}
 scratch[at+12u]=2u;scratch[at+13u]=2u;scratch[at+14u]=1u;scratch[at+15u]=0u;
}`
      })
    }
  });
  for (let frame = 1; frame <= 32; frame++) {
    const command = scgiCommand(graphics),
      tx = runtime.prepare(command, { scene: 1, view: 1 });
    runtime.encode(tx);
    await scgiReceiverFixture(tx);
    const scratch = tx.publication.privateScratch;
    const bytes = new Uint8Array(4 * 112);
    positions.forEach((position, i) =>
      bytes.set(
        packScgiRecord("request", {
          positionRadius: [...position, 0],
          normal: [0, 0, 1],
          source: 0,
          identity: [1, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
          cellRankPixelStatus: [0, 0, 0, 1],
          identityTail: [i, 0, 0, 0]
        }),
        i * 112
      )
    );
    command.uploadRegions([
      { destination: scratch.buffer, destinationOffset: plan.scratch.ranges.requests.offset, bytes },
      {
        destination: scratch.buffer,
        destinationOffset: plan.scratch.ranges.cacheControl.offset,
        bytes: new Uint8Array(new Uint32Array([4]).buffer)
      }
    ]);
    cache.encode(tx, {
      frame,
      originEpoch: 1,
      camera: [0, 0, 0],
      voxelSize: 1,
      bounceEnabled: true,
      evictionAge: 120,
      normalCosine: 0.9,
      planeDistanceScale: 0.02,
      updateAge: 1,
      varianceThreshold: 1
    });
    command.uploadRegions([
      {
        destination: tx.publication.world.buffer,
        destinationOffset: 16,
        bytes: new Uint8Array(new Uint32Array([1, 1, 1, 0]).buffer)
      }
    ]);
    const pass = command.beginComputePass();
    pass.setPipeline(producer);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: producer.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: scratch.buffer } }]
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    tx.publication.estimateComplete = true;
    cache.encodeBounce(tx);
    filter.encode(tx, surfaceCacheGiFilter(surfaceCacheGiSettings({}), frame, 1));
    command.copyBufferToBuffer(
      scratch.buffer,
      plan.scratch.ranges.a1.offset,
      read,
      (frame - 1) * 4 * 48,
      4 * 48
    );
    command.finish();
    await command.gpuDone;
  }
  await read.mapAsync(GPUMapMode.READ);
  const actual = new Float32Array(read.getMappedRange());
  const hash = (n) => {
    let x = n >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
    x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
    return (x ^ (x >>> 16)) >>> 0;
  };
  const random = (seed, index, dimension) => {
    const a = [3242174889n, 2447445414n, 3316612456n, 1538627358n];
    const bits = BigInt.asUintN(
      32,
      BigInt(seed) +
        3646589397n * BigInt(Math.floor(dimension / 4)) +
        a[dimension % 4] * BigInt((index + seed) & 1048575)
    );
    return Number(bits >> 8n) / 16777216;
  };
  // Rotating request winner order at frame1 gives primitive1,2,3,0 slots.
  const slotPositions = [positions[1], positions[2], positions[3], positions[0]];
  for (let frame = 1; frame <= 32; frame++)
    for (let slot = 0; slot < 4; slot++) {
      const seed = hash(slot ^ hash(1)),
        p = slotPositions[slot];
      let total = 1,
        sum = slot + 1;
      for (let tap = 0; tap < 4; tap++) {
        const x = random(seed, frame * 4 + tap, 8) * 2 - 1,
          y = random(seed, frame * 4 + tap, 9) * 2 - 1;
        const q = [p[0] + x, p[1] + y, 0];
        const other = slotPositions.findIndex(
          (o) =>
            Math.floor(o[0]) === Math.floor(q[0]) &&
            Math.floor(o[1]) === Math.floor(q[1]) &&
            Math.hypot(o[0] - p[0], o[1] - p[1]) <= 1
        );
        if (other < 0) continue;
        const weight = 1 - Math.hypot(x, y) / Math.sqrt(2);
        total += weight;
        sum += (other + 1) * weight;
      }
      const expected = sum / total;
      for (let term = 0; term < 4; term++)
        for (let c = 0; c < 3; c++) {
          const value = expected * [1, 0.3, 0.1, 0.45][term] * (c + 1),
            a = actual[(frame - 1) * 48 + slot * 12 + term * 3 + c];
          assert.ok(
            Math.abs(a - value) < 5e-6,
            `nonconstant A1 ${frame}/${slot}/${term}/${c}: ${a} vs ${value}`
          );
        }
    }
  read.unmap();
  return 32 * 4 * 12;
}
