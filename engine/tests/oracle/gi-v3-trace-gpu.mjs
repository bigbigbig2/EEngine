import assert from "node:assert/strict";
import { GiVoxelWorld } from "../../.test-dist/render/gi/v3/GiVoxelWorld.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { giWorldTraceBatchWgsl, GI_WORLD_TRACE_WGSL, giWorldBindingsWgsl } from "../../.test-dist/shaders/gi_trace.js";
import { writeSyntheticWorld, readWords, rgb9e5Unpack, rgb9e5Pack } from "./reference/gi-world-synthetic.mjs";

// Deterministic generator independent of the GPU PCG.
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const MISS = STORE.traceStatus.miss;
const HIT = STORE.traceStatus.hit;
const UNKNOWN = STORE.traceStatus.unknown;

/** Independent double-precision reference: finest owning window, no return to a
 * finer window, first entered occupied voxel box; unknown bricks stop as Unknown. */
function referenceTrace(world, origin, direction, tMax) {
  const { levels, base, half } = world;
  const windowSpan = (level) => half * 8 * base * 2 ** level;
  const inside = (p, level) => p.every((v) => v >= -windowSpan(level) && v < windowSpan(level));
  const levelOf = (p, first) => {
    for (let level = first; level < levels; level++) if (inside(p, level)) return level;
    return -1;
  };
  const slab = (low, high) => {
    let near = -Infinity;
    let far = Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const d = direction[axis];
      if (d === 0) {
        if (origin[axis] < low[axis] || origin[axis] >= high[axis]) return null;
      } else {
        const a = (low[axis] - origin[axis]) / d;
        const b = (high[axis] - origin[axis]) / d;
        near = Math.max(near, Math.min(a, b));
        far = Math.min(far, Math.max(a, b));
      }
    }
    return far > near ? [near, far] : null;
  };
  let level = levelOf(origin, 0);
  let t = 0;
  while (level >= 0) {
    const span = windowSpan(level);
    const exit = slab([-span, -span, -span], [span, span, span]);
    const end = Math.min(exit ? exit[1] : 0, tMax);
    let best = { t: Infinity };
    for (const box of world.boxes[level]) {
      const hit = slab(box.low, box.high);
      if (hit === null || hit[1] <= t) continue;
      const enter = Math.max(hit[0], t);
      if (enter < end && enter < best.t) best = { t: enter, box };
    }
    if (best.box) {
      return best.box.unknown ? { status: UNKNOWN, t: best.t } : { status: HIT, t: best.t, voxel: best.box.voxel, level };
    }
    if (end >= tMax) return { status: MISS, t: tMax };
    t = end;
    const p = origin.map((v, axis) => v + direction[axis] * (t + 1e-6));
    level = levelOf(p, level + 1);
  }
  return { status: MISS, t };
}

function buildRandomWorld(settings, density, unknownRate) {
  const random = lcg(0x5eed);
  const base = settings.baseVoxelSize;
  const D = settings.logicalBricksPerAxis;
  const half = D / 2;
  const bricks = [];
  const boxes = Array.from({ length: settings.levels }, () => []);
  for (let level = 0; level < settings.levels; level++) {
    const h = base * 2 ** level;
    for (let z = -half; z < half; z++) {
      for (let y = -half; y < half; y++) {
        for (let x = -half; x < half; x++) {
          const roll = random();
          const coord = [x, y, z];
          const low = coord.map((c) => c * 8 * h);
          if (roll < unknownRate) {
            bricks.push({ level, coord, status: "unknown" });
            boxes[level].push({ low, high: low.map((v) => v + 8 * h), unknown: true });
            continue;
          }
          if (roll < 0.35) {
            bricks.push({ level, coord, status: "empty" });
            continue;
          }
          const voxels = [];
          for (let cell = 0; cell < 512; cell++) {
            if (random() < density) voxels.push({ cell, coverage: 1, normal: [0, 1, 0] });
          }
          bricks.push({ level, coord, voxels });
        }
      }
    }
  }
  return { bricks, boxes, base, half, levels: settings.levels };
}

async function traceKernel(device, world) {
  const module = device.createShaderModule({ label: "GI trace oracle batch", code: giWorldTraceBatchWgsl() });
  const info = await module.getCompilationInfo();
  assert.deepEqual(info.messages.filter((m) => m.type === "error").map((m) => m.message), [], "gi_trace compiles");
  const layouts = [
    device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    }),
    device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    })
  ];
  const pipeline = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
    compute: { module, entryPoint: "gi_trace_batch" }
  });
  const worldGroup = device.createBindGroup({
    layout: layouts[0],
    entries: [
      { binding: 0, resource: { buffer: world.params } },
      { binding: 1, resource: { buffer: world.bricks } },
      { binding: 2, resource: { buffer: world.voxels } }
    ]
  });
  return async (rays, timing) => {
    const input = device.createBuffer({ size: rays.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = device.createBuffer({
      size: (rays.byteLength / 32) * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    try {
      device.queue.writeBuffer(input, 0, rays);
      const group = device.createBindGroup({
        layout: layouts[1],
        entries: [
          { binding: 0, resource: { buffer: input } },
          { binding: 1, resource: { buffer: output } }
        ]
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass(
        timing ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}
      );
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, worldGroup);
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(Math.ceil(rays.byteLength / 32 / 64));
      pass.end();
      if (timing) encoder.resolveQuerySet(timing.querySet, 0, 2, timing.resolve, 0);
      device.queue.submit([encoder.finish()]);
      return await readWords(device, output);
    } finally {
      input.destroy();
      output.destroy();
    }
  };
}

function packRays(rays) {
  const bytes = new ArrayBuffer(rays.length * 32);
  const f = new Float32Array(bytes);
  const u = new Uint32Array(bytes);
  rays.forEach((ray, i) => {
    f.set([...ray.origin, ray.tMax, ...ray.direction], i * 8);
    u[i * 8 + 7] = ray.seed >>> 0;
  });
  return bytes;
}

function randomDirection(random) {
  const z = random() * 2 - 1;
  const phi = random() * 2 * Math.PI;
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(phi), r * Math.sin(phi), z];
}

async function compareProfile(device, accounting, profile, timing) {
  const settings = giV3Settings({
    profile,
    levels: 2,
    logicalBricksPerAxis: 4,
    baseVoxelSize: 0.25,
    brickCapacity: 256,
    pendingBrickCapacity: 8,
    voxelCapacity: 262144,
    coldQueueCapacity: 1024,
    visibleQueueCapacity: 1024
  });
  const world = await GiVoxelWorld.create(device, settings, accounting);
  try {
    const synthetic = buildRandomWorld(settings, 0.02, 0.02);
    const indices = writeSyntheticWorld(device, world, synthetic.bricks);
    // Attach voxel record indices to the reference boxes in the same order.
    synthetic.bricks.forEach((brick, slot) => {
      if (!brick.voxels) return;
      const h = settings.baseVoxelSize * 2 ** brick.level;
      const sorted = [...brick.voxels].sort((a, b) => a.cell - b.cell);
      sorted.forEach((voxel, rank) => {
        const cell = [voxel.cell & 7, (voxel.cell >> 3) & 7, voxel.cell >> 6];
        const low = brick.coord.map((c, axis) => (c * 8 + cell[axis]) * h);
        synthetic.boxes[brick.level].push({ low, high: low.map((v) => v + h), voxel: indices[slot][rank] });
      });
    });
    world.publishFrame(1);
    const trace = await traceKernel(device, world);
    const random = lcg(0xabc);
    const rays = [];
    for (let i = 0; i < 4096; i++) {
      const span = i % 2 === 0 ? 3.5 : 7.5;
      rays.push({
        origin: [0, 1, 2].map(() => (random() * 2 - 1) * span),
        direction: randomDirection(random),
        tMax: 40,
        seed: i
      });
    }
    const results = await trace(packRays(rays), timing);
    let compared = 0;
    let agree = 0;
    let budget = 0;
    const statuses = [0, 0, 0];
    const mismatches = [];
    rays.forEach((ray, i) => {
      const status = results[i * 4] & 255;
      const steps = results[i * 4 + 3];
      statuses[status]++;
      if (status === UNKNOWN && steps >= world.capacity.profile.traceMaxSteps) {
        budget++;
        return;
      }
      const expected = referenceTrace(synthetic, ray.origin, ray.direction, ray.tMax);
      compared++;
      const t = new Float32Array(new Uint32Array([results[i * 4 + 2]]).buffer)[0];
      const same =
        status === expected.status &&
        (status !== HIT || results[i * 4 + 1] === expected.voxel) &&
        (status === MISS || Math.abs(t - expected.t) <= settings.baseVoxelSize * 2 ** (expected.level ?? 0) * 0.01 + 1e-4);
      if (same) agree++;
      else if (mismatches.length < 8) mismatches.push({ i, status, voxel: results[i * 4 + 1], t, expected });
    });
    assert.ok(compared > 2000, `${profile}: enough rays resolve within the step limit (${compared})`);
    assert.ok(agree / compared >= 0.995, `${profile}: trace agrees with the analytic reference ${agree}/${compared} ${JSON.stringify(mismatches)}`);
    assert.ok(statuses[HIT] > 200 && statuses[MISS] > 50, `${profile}: hit and miss both exercised ${statuses}`);
    let gpuMs = null;
    if (timing) {
      const stamps = await readWords(device, timing.resolve, 0, 16);
      gpuMs = Number(new BigUint64Array(stamps.buffer)[1] - new BigUint64Array(stamps.buffer)[0]) / 1e6;
    }
    return { profile, rays: rays.length, compared, agree, budgetExhausted: budget, statuses, mismatches, gpuMs };
  } finally {
    await world.retire();
  }
}

async function maskAndRadiance(device, accounting) {
  const settings = giV3Settings({
    levels: 1,
    logicalBricksPerAxis: 2,
    baseVoxelSize: 0.25,
    brickCapacity: 16,
    pendingBrickCapacity: 4,
    voxelCapacity: 65536,
    coldQueueCapacity: 1024,
    visibleQueueCapacity: 1024
  });
  const world = await GiVoxelWorld.create(device, settings, accounting);
  try {
    // Brick (0,0,0) spans [0,2)^3. A plane at local z = 4 with coverage 0.5 (x < 4),
    // coverage 0 (x = 4,5) and opaque (x >= 6).
    const voxels = [];
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const coverage = x < 4 ? 128 / 255 : x < 6 ? 0 : 1;
        voxels.push({
          cell: x + 8 * y + 64 * 4,
          coverage,
          albedo: [0.25, 0.5, 1],
          emissive: [0.5, 0.25, 0.125],
          normal: [0, 0, -1],
          faces: [[1, 2, 3], [4, 5, 6], [0.5, 0.75, 1.5]]
        });
      }
    }
    const bricks = [
      { level: 0, coord: [0, 0, 0], voxels },
      { level: 0, coord: [-1, 0, 0], status: "empty" },
      { level: 0, coord: [0, -1, 0], status: "empty" },
      { level: 0, coord: [-1, -1, 0], status: "empty" },
      { level: 0, coord: [0, 0, -1], status: "empty" },
      { level: 0, coord: [-1, 0, -1], status: "empty" },
      { level: 0, coord: [0, -1, -1], status: "empty" },
      { level: 0, coord: [-1, -1, -1], status: "unknown" }
    ];
    writeSyntheticWorld(device, world, bricks);
    world.publishFrame(1);
    const trace = await traceKernel(device, world);
    const rays = [];
    const n = 4096;
    for (const [x, label] of [[0.375, "half"], [1.125, "zero"], [1.625, "opaque"]]) {
      for (let i = 0; i < n; i++) {
        rays.push({ origin: [x, 1.0, 0.1], direction: [0, 0, 1], tMax: 10, seed: i * 7919 + 13, label });
      }
    }
    // Unknown brick, step-free brick skip and a single-sided back face.
    rays.push({ origin: [-0.5, -0.5, -0.5], direction: [0, 0, 1], tMax: 10, seed: 1, label: "unknown" });
    rays.push({ origin: [-1.5, 1.0, 0.6], direction: [1, 0, 0], tMax: 10, seed: 1, label: "skip" });
    const results = await trace(packRays(rays));
    const blocked = { half: 0, zero: 0, opaque: 0 };
    rays.forEach((ray, i) => {
      if (ray.label in blocked && (results[i * 4] & 255) === HIT) blocked[ray.label]++;
    });
    const half = blocked.half / n;
    assert.ok(Math.abs(half - 128 / 255) < 0.03, `MASK coverage 0.5 blocks with its probability (${half})`);
    assert.equal(blocked.zero, 0, "coverage 0 never blocks");
    assert.equal(blocked.opaque, n, "opaque coverage always blocks");
    const unknownIndex = rays.length - 2;
    assert.equal(results[unknownIndex * 4] & 255, UNKNOWN, "unknown brick returns Unknown, not empty");
    assert.equal(results[(unknownIndex + 1) * 4] & 255, MISS, "parallel ray skips known-empty and surface bricks");
    // Exitance and screen fallback sample on the library itself.
    const probe = await probeKernel(device, world, [
      { origin: [1.625, 1.0, 0.1], direction: [0, 0, 1] },
      { origin: [1.625, 1.0, 1.9], direction: [0, 0, -1] },
      { origin: [1.625, 1.0, 1.125], direction: [0, 0, -1] }
    ]);
    const faces = [[1, 2, 3], [4, 5, 6], [0.5, 0.75, 1.5]].map((f) => rgb9e5Unpack(rgb9e5Pack(f)));
    const front = [0.5, 0.25, 0.125].map((e, c) => rgb9e5Unpack(rgb9e5Pack([0.5, 0.25, 0.125]))[c] + [0.25, 0.5, 1][c] * faces[2][c]);
    probe.slice(0, 3).forEach((value, c) => assert.ok(Math.abs(value - front[c]) < 0.01 * Math.max(1, front[c]), `front exitance ${probe}`));
    probe.slice(4, 7).forEach((value) => assert.equal(value, 0, "single-sided back face is dark in the performance profile"));
    // Screen fallback inside the plane voxel with the plane normal: the -z face.
    const sample = probe.slice(8, 12);
    assert.ok(sample[3] > 0, "voxel sample finds the supporting surface");
    sample.slice(0, 3).forEach((value, c) => assert.ok(Math.abs(value - faces[2][c]) < 0.01 * faces[2][c] + 1e-4,
      `trilinear sample reproduces incident irradiance ${sample}`));
    return { maskHalf: half, maskZero: blocked.zero, maskOpaque: blocked.opaque, exitance: probe.slice(0, 3), sample };
  } finally {
    await world.retire();
  }
}

async function probeKernel(device, world, inputs) {
  const code = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ group: 0, params: 0, bricks: 1, voxels: 2 })}
@group(1) @binding(0) var<storage, read> probes: array<vec4f>;
@group(1) @binding(1) var<storage, read_write> values: array<vec4f>;
@compute @workgroup_size(1)
fn main() {
  // Front hit, back hit, then a direct world sample at the third origin.
  for (var i = 0u; i < 2u; i++) {
    let origin = probes[i * 2u].xyz;
    let direction = probes[i * 2u + 1u].xyz;
    let hit = gi_world_trace(origin, direction, 10.0, 0u);
    var value = vec4f(-1.0);
    if (hit.status == GI_TRACE_HIT) {
      value = vec4f(gi_world_voxel_outgoing(hit.voxel, direction), 1.0);
    }
    values[i] = value;
  }
  values[2] = gi_world_sample_irradiance(probes[4].xyz, probes[5].xyz);
}`;
  const module = device.createShaderModule({ code });
  const info = await module.getCompilationInfo();
  assert.deepEqual(info.messages.filter((m) => m.type === "error").map((m) => m.message), []);
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
  const data = new Float32Array(inputs.length * 8);
  inputs.forEach((input, i) => data.set([...input.origin, 0, ...input.direction, 0], i * 8));
  const probes = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const values = device.createBuffer({ size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  try {
    device.queue.writeBuffer(probes, 0, data);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: world.params } },
      { binding: 1, resource: { buffer: world.bricks } },
      { binding: 2, resource: { buffer: world.voxels } }
    ] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [
      { binding: 0, resource: { buffer: probes } },
      { binding: 1, resource: { buffer: values } }
    ] }));
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return Array.from(new Float32Array((await readWords(device, values)).buffer));
  } finally {
    probes.destroy();
    values.destroy();
  }
}

export async function runGiV3TraceGpu(device) {
  const accounting = new ResourceAccounting();
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = device.createBuffer({ size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  try {
    const performance = await compareProfile(device, accounting, "performance", { querySet, resolve });
    const quality = await compareProfile(device, accounting, "quality");
    const mask = await maskAndRadiance(device, accounting);
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(accounting.snapshot().totalBytes, 0, "world store accounting returns to zero after retire");
    return { scope: "W4a world trace: synthetic store vs independent analytic reference", performance, quality, mask };
  } finally {
    querySet.destroy();
    resolve.destroy();
  }
}
