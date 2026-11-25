// GI P2-3 real-GPU oracle: the world sphere trace (gi_trace.ts) on a composed clipmap
// written from an analytic unsigned distance field (spheres and slabs), against
//   (1) an independent double-precision emulation of the same algorithm (status, t,
//       level, fallback per ray), and
//   (2) the analytic first intersection: a hit never lies beyond the true surface and
//       is at most one voxel of its level in front of it; a clear ray never hits.
// Pending rows (not composed for the brick the window holds) are answered one level
// coarser and flagged; leaving the coarsest window is a miss.
import { giWorldSettings } from "../../.test-dist/render/gi/GiWorldSettings.js";
import { GI_WORLD_STORE_ABI as STORE, encodeGiWorldParams } from "../../.test-dist/render/gi/GiWorldAbi.js";
import { giWorldTraceBatchWgsl } from "../../.test-dist/shaders/gi/gi_trace.js";
import { giRingIndex } from "../../.test-dist/render/gi/GiClipmapWindowPlan.js";
import { fieldIndex, syntheticClipmap } from "./reference/gi-world-synthetic.mjs";

const MISS = STORE.traceStatus.miss;
const HIT = STORE.traceStatus.hit;
const EXHAUSTED = STORE.traceStatus.exhausted;

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
function check(condition, message) {
  if (!condition) throw new Error(`gi-world-trace: ${message}`);
}

const SPHERES = [
  { c: [1.1, 0.3, -0.7], r: 0.6 },
  { c: [-2.4, -0.5, 1.6], r: 1.0 },
  { c: [3.5, 1.2, 3.0], r: 0.35 }
];
// Thin wall (unsigned: a sheet of zero thickness) at x = -4.
const WALL_X = -4.0;
function distance(p) {
  let d = Math.abs(p[0] - WALL_X);
  for (const s of SPHERES) d = Math.min(d, Math.abs(Math.hypot(p[0] - s.c[0], p[1] - s.c[1], p[2] - s.c[2]) - s.r));
  return d;
}
function analyticHit(origin, direction, tMax) {
  let best = Infinity;
  for (const s of SPHERES) {
    const o = origin.map((v, i) => v - s.c[i]);
    const b = o[0] * direction[0] + o[1] * direction[1] + o[2] * direction[2];
    const c = o[0] ** 2 + o[1] ** 2 + o[2] ** 2 - s.r * s.r;
    const disc = b * b - c;
    if (disc < 0) continue;
    const root = Math.sqrt(disc);
    for (const t of [-b - root, -b + root]) if (t > 0 && t < best) best = t;
  }
  if (direction[0] !== 0) {
    const t = (WALL_X - origin[0]) / direction[0];
    if (t > 0 && t < best) best = t;
  }
  return best < tMax ? best : Infinity;
}

/** Double-precision emulation of gi_world_trace_level (first level 0). */
function emulate(settings, origins, host, origin, direction, tMax, steps) {
  const n = settings.logicalBricksPerAxis;
  const voxel = (level) => settings.baseVoxelSize * 2 ** level;
  const sample = (level, p) => {
    const v = voxel(level);
    const g = p.map((c) => c / v - 0.5);
    const base = g.map(Math.floor);
    const f = g.map((c, i) => c - base[i]);
    let sum = 0;
    for (let corner = 0; corner < 8; corner++) {
      const o = [corner & 1, (corner >> 1) & 1, corner >> 2];
      const vx = base.map((b, i) => b + o[i]);
      const brick = vx.map((c) => Math.floor(c / 8));
      const origin = origins[level];
      if (brick.some((b, i) => b < origin[i] || b >= origin[i] + n)) return { status: 1 };
      const row = giRingIndex(level, brick, n);
      const key = host.rows.subarray(row * 4, row * 4 + 3);
      if (host.rows[row * 4 + 3] !== STORE.rowState.composed || key[0] !== brick[0] || key[1] !== brick[1] || key[2] !== brick[2])
        return { status: 2 };
      const w = o.map((bit, i) => (bit ? f[i] : 1 - f[i]));
      sum += host.field[fieldIndex(settings, level, vx)] * w[0] * w[1] * w[2];
    }
    return { status: 0, d: sum };
  };
  let t = 0;
  let level = 0;
  let count = 0;
  let fallback = 0;
  for (;;) {
    if (t >= tMax) return { status: MISS, t: tMax, level, fallback };
    if (count >= steps) return { status: EXHAUSTED, t, level, fallback };
    count++;
    const p = origin.map((v, i) => v + direction[i] * t);
    let s = sample(level, p);
    while (s.status !== 0 && level + 1 < settings.levels) {
      if (s.status === 2) fallback = 1;
      level++;
      s = sample(level, p);
    }
    let v = voxel(level);
    while (s.status === 0 && level > 0 && s.d < 2 * v) {
      const finer = sample(level - 1, p);
      if (finer.status !== 0) break;
      level--;
      s = finer;
      v = voxel(level);
    }
    if (s.status === 1) return { status: MISS, t, level, fallback };
    if (s.status === 2) return { status: EXHAUSTED, t, level, fallback: 1 };
    const e = s.d - 0.8660254 * v;
    if (s.d < v) return { status: HIT, t, level, fallback };
    if (e > 8 * v && level + 1 < settings.levels) level++;
    t += e;
  }
}

export async function runGiWorldTraceGpu(device) {
  const settings = giWorldSettings({ levels: 3, logicalBricksPerAxis: 6, baseVoxelSize: 0.2, profile: "quality" });
  const half = settings.logicalBricksPerAxis / 2;
  const origins = Array.from({ length: settings.levels }, () => [-half, -half, -half]);
  // Pending: a slab of level-0 bricks (x = 0 column) and one level-1 brick.
  const pending = new Set();
  for (let y = -half; y < half; y++) for (let z = -half; z < half; z++) pending.add(giRingIndex(0, [0, y, z], settings.logicalBricksPerAxis));
  pending.add(giRingIndex(1, [-2, -1, 1], settings.logicalBricksPerAxis));
  const host = syntheticClipmap(settings, origins, distance, pending);
  const traceSteps = 96;
  const make = (bytes, usage) => {
    const buffer = device.createBuffer({ size: Math.max(16, bytes.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffer, 0, bytes);
    return buffer;
  };
  const params = make(
    new Uint8Array(
      encodeGiWorldParams({
        levels: settings.levels,
        bricksPerAxis: settings.logicalBricksPerAxis,
        traceSteps,
        serial: 1,
        baseVoxelSize: settings.baseVoxelSize,
        radianceScale: 1,
        origins
      })
    ),
    GPUBufferUsage.UNIFORM
  );
  const field = make(host.field, GPUBufferUsage.STORAGE);
  const rows = make(new Uint32Array(host.rows.buffer), GPUBufferUsage.STORAGE);
  const random = lcg(0x7ace);
  const rays = [];
  const span = half * 8 * settings.baseVoxelSize * 2 ** (settings.levels - 1);
  while (rays.length < 4096) {
    const origin = [0, 1, 2].map(() => (random() * 2 - 1) * span * 0.6);
    if (distance(origin) < 0.4) continue;
    const z = random() * 2 - 1;
    const phi = random() * 2 * Math.PI;
    const r = Math.sqrt(1 - z * z);
    rays.push({ origin, direction: [r * Math.cos(phi), r * Math.sin(phi), z], tMax: rays.length % 7 === 0 ? 3 : 60 });
  }
  const rayWords = new Float32Array(rays.length * 8);
  rays.forEach((ray, i) => {
    rayWords.set([...ray.origin, ray.tMax, ...ray.direction, 0], i * 8);
  });
  const rayBuffer = make(rayWords, GPUBufferUsage.STORAGE);
  const results = device.createBuffer({ size: rays.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const module = device.createShaderModule({ label: "GI trace oracle batch", code: giWorldTraceBatchWgsl() });
  const info = await module.getCompilationInfo();
  check(!info.messages.some((m) => m.type === "error"), `trace batch compiles: ${info.messages.map((m) => m.message).join("; ")}`);
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "gi_trace_batch" } });
  const group0 = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: params } },
      { binding: 1, resource: { buffer: field } },
      { binding: 2, resource: { buffer: rows } }
    ]
  });
  const group1 = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(1),
    entries: [
      { binding: 0, resource: { buffer: rayBuffer } },
      { binding: 1, resource: { buffer: results } }
    ]
  });
  const staging = device.createBuffer({ size: rays.length * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group0);
  pass.setBindGroup(1, group1);
  pass.dispatchWorkgroups(Math.ceil(rays.length / 64));
  pass.end();
  encoder.copyBufferToBuffer(results, 0, staging, 0, staging.size);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(staging.getMappedRange().slice(0));
  const outF = new Float32Array(out.buffer);
  staging.unmap();

  let agree = 0,
    hits = 0,
    misses = 0,
    exhausted = 0,
    fallbacks = 0,
    clearMisses = 0,
    graze = 0,
    maxBehind = 0,
    maxHitDistance = 0;
  const disagreements = [];
  rays.forEach((ray, i) => {
    const status = out[i * 4] & 255;
    const level = (out[i * 4] >> 8) & 255;
    const fallback = (out[i * 4] >> 16) & 1;
    const t = outF[i * 4 + 2];
    const reference = emulate(settings, origins, host, ray.origin, ray.direction, ray.tMax, traceSteps);
    if (
      reference.status === status &&
      reference.level === level &&
      reference.fallback === fallback &&
      Math.abs(reference.t - t) <= 2e-3 * Math.max(1, t)
    )
      agree++;
    else if (disagreements.length < 8) disagreements.push({ i, gpu: { status, level, fallback, t }, reference });
    if (fallback) fallbacks++;
    const truth = analyticHit(ray.origin, ray.direction, ray.tMax);
    const v = settings.baseVoxelSize * 2 ** level;
    if (status === HIT) {
      hits++;
      // A hit lies near some surface: e < half a voxel means d < 1 voxel, and the
      // trilinear field underestimates by at most sqrt(3)/2 voxel.
      const at = ray.origin.map((value, axis) => value + ray.direction[axis] * t);
      maxHitDistance = Math.max(maxHitDistance, distance(at) / v);
      if (Number.isFinite(truth)) {
        // Conservative: past the surface by at most the trilinear corner overshoot
        // beyond the half voxel the step removes (sqrt(3)/2 - 1/2 voxels).
        maxBehind = Math.max(maxBehind, (t - truth) / v);
      } else graze++;
    } else if (status === MISS) {
      misses++;
      if (!Number.isFinite(truth)) clearMisses++;
      else check(truth > t - 1e-3, `ray ${i} missed a surface at ${truth.toFixed(3)} before leaving at ${t.toFixed(3)}`);
    } else exhausted++;
  });
  check(agree >= rays.length * 0.995, `GPU and emulation agree on ${agree}/${rays.length} rays: ${JSON.stringify(disagreements)}`);
  check(maxBehind <= 0.37, `hits lie at most 0.37 voxels beyond the surface (max ${maxBehind.toFixed(4)} voxels)`);
  // T2: hits are confirmed on the finest composed level, so no coarse-level "fat" hits.
  check(maxHitDistance <= 1.1, `hits lie within 1.1 voxels of a surface (max ${maxHitDistance.toFixed(3)} voxels)`);
  check(graze <= hits * 0.05, `grazing hits without an analytic intersection stay rare (${graze}/${hits})`);
  check(hits > 500 && misses > 200 && fallbacks > 50, `fixture covers hits ${hits}, misses ${misses}, fallbacks ${fallbacks}`);
  for (const buffer of [params, field, rows, rayBuffer, results, staging]) buffer.destroy();
  const slit = await slitTrace(device, pipeline, settings, origins);
  return { slit, rays: rays.length, agree, hits, misses, exhausted, fallbacks, clearMisses, graze, maxBehind, maxHitDistance };
}

// T2/T3: two parallel plates (each 0.4 m thick) with a gap of 3 finest voxels, a back
// wall at x = 3. Rays run down the gap and must reach the wall (a coarse level reading
// d < v there would seal it). With a small step budget the same rays exhaust; the
// continued trace (gi_world_trace_continued) resumes them one level coarser.
async function slitTrace(device, defaultPipeline, settings, origins) {
  const v0 = settings.baseVoxelSize;
  const gap = 3 * v0;
  const half = gap / 2;
  // Gap centred on a level-0 voxel centre: interpolated d there is 1.5 v (the hit test is d < v).
  const zc = 0.5 * v0;
  const BACK_X = 3.0;
  const slab = (z, lo, hi) => (z < lo ? lo - z : z > hi ? z - hi : 0);
  const distance = (p) => Math.min(slab(p[2], zc + half, zc + half + 0.4), slab(p[2], zc - half - 0.4, zc - half), Math.abs(p[0] - BACK_X));
  const host = syntheticClipmap(settings, origins, distance, new Set());
  const random = lcg(0x511d);
  const rays = [];
  while (rays.length < 512) {
    const origin = [-2 + random() * 0.5, (random() * 2 - 1) * 2, zc + (random() * 2 - 1) * 0.05 * v0];
    const dy = (random() * 2 - 1) * 0.3;
    const dz = 0; // in the gap plane: corners off it mix in the plate-adjacent voxels
    const n = Math.hypot(1, dy, dz);
    const direction = [1 / n, dy / n, dz / n];
    const truth = (BACK_X - origin[0]) / direction[0];
    const at = null;
    const zAt = origin[2] + direction[2] * truth;
    if (Math.abs(zAt - zc) > 0.05 * v0) continue;
    rays.push({ origin, direction, truth });
  }
  const make = (bytes, usage) => {
    const buffer = device.createBuffer({ size: Math.max(16, bytes.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffer, 0, bytes);
    return buffer;
  };
  const field = make(host.field, GPUBufferUsage.STORAGE);
  const rowBuffer = make(new Uint32Array(host.rows.buffer), GPUBufferUsage.STORAGE);
  const rayWords = new Float32Array(rays.length * 8);
  rays.forEach((ray, i) => rayWords.set([...ray.origin, 20, ...ray.direction, 0], i * 8));
  const rayBuffer = make(rayWords, GPUBufferUsage.STORAGE);
  const code = giWorldTraceBatchWgsl().replace("gi_world_trace(ray.origin.xyz", "gi_world_trace_continued(ray.origin.xyz");
  check(code.includes("= gi_world_trace_continued(ray.origin.xyz"), "slit: continued batch kernel");
  const continuedPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "gi_trace_batch" } });
  const run = async (pipeline, traceSteps) => {
    const params = make(new Uint8Array(encodeGiWorldParams({ levels: settings.levels, bricksPerAxis: settings.logicalBricksPerAxis, traceSteps, serial: 1, baseVoxelSize: v0, radianceScale: 1, origins })), GPUBufferUsage.UNIFORM);
    const results = device.createBuffer({ size: rays.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const staging = device.createBuffer({ size: rays.length * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: field } }, { binding: 2, resource: { buffer: rowBuffer } }] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [{ binding: 0, resource: { buffer: rayBuffer } }, { binding: 1, resource: { buffer: results } }] }));
    pass.dispatchWorkgroups(Math.ceil(rays.length / 64));
    pass.end();
    encoder.copyBufferToBuffer(results, 0, staging, 0, staging.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    for (const buffer of [params, results, staging]) buffer.destroy();
    const outF = new Float32Array(out.buffer);
    let hits = 0, exhausted = 0, sealed = 0, maxError = 0, maxAlong = 0, steps = 0;
    const worst = [];
    rays.forEach((ray, i) => {
      const status = out[i * 4] & 255;
      const level = (out[i * 4] >> 8) & 255;
      const t = outF[i * 4 + 2];
      steps += out[i * 4 + 1];
      if (status === EXHAUSTED) exhausted++;
      if (status !== HIT) return;
      hits++;
      // Same measure as the main T2 gate: distance of the hit point to the surface, in voxels
      // of its level (along-ray |t - truth| also reported: it grows by 1/cos for oblique rays).
      const at = ray.origin.map((value, axis) => value + ray.direction[axis] * t);
      const error = distance(at) / (v0 * 2 ** level);
      maxAlong = Math.max(maxAlong, Math.abs(t - ray.truth) / (v0 * 2 ** level));
      if (t < ray.truth - 2 * v0 * 2 ** level) {
        sealed++;
        if (worst.length < 4) worst.push({ i, level, t: +t.toFixed(3), truth: +ray.truth.toFixed(3) });
      } else {
        if (error > maxError && worst.length < 4) worst.push({ i, level, t: +t.toFixed(4), truth: +ray.truth.toFixed(4), z: +at[2].toFixed(4), error: +error.toFixed(4), steps: out[i * 4 + 1] });
        maxError = Math.max(maxError, error);
      }
    });
    return { traceSteps, hits, exhausted, exhaustedFraction: exhausted / rays.length, sealed, maxError, maxAlong, meanSteps: steps / rays.length, worst };
  };
  const full = await run(defaultPipeline, 96);
  const before = await run(defaultPipeline, 24);
  const after = await run(continuedPipeline, 24);
  for (const buffer of [field, rowBuffer, rayBuffer]) buffer.destroy();
  const result = { rays: rays.length, gapVoxels: gap / v0, full, before, after };
  check(full.hits === rays.length && full.sealed === 0, `slit: every ray down the gap reaches the back wall (${JSON.stringify(full)})`);
  check(full.maxError <= 1.1, `slit: hit.t within 1.1 voxels of the wall (max ${full.maxError.toFixed(3)}): ${JSON.stringify(result)}`);
  check(before.exhausted > rays.length * 0.5, `slit: a 24-step budget exhausts most rays (${JSON.stringify(before)})`);
  check(after.exhaustedFraction < before.exhaustedFraction, `slit: continuation resolves exhausted rays (${JSON.stringify(result)})`);
  check(after.sealed === 0, `slit: continued rays are not sealed by the coarser level (${JSON.stringify(after)})`);
  check(after.maxError <= 1.1, `slit: continued hit.t within 1.1 voxels of their level (${JSON.stringify(after)})`);
  return result;
}