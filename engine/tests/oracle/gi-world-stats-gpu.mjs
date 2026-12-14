import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { prepareRendererProfile, readDevToolsFrames } from "../../.test-dist/devtools.js";
import {
  GI_WORLD_TRACE_BATCH_WGSL, GI_WORLD_TRACE_RAY_BYTES, GI_WORLD_TRACE_HIT_BYTES,
  GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_world_trace.js";
import {
  GI_SURFACE_CACHE_LOOKUP_WGSL, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_STATE,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";

/*
 * G1 step 5 item 5: Sponza World statistics lab (record-only, non-gating).
 *
 * Single Sponza load at 1080p performance profile:
 *   1. Fixed arcade pose -> drain World SDF compose -> seed surface cache cells ->
 *      measure steady-state per-stage GPU timings (scopes 317..327), SDF ns/ray + step
 *      histogram + coarse-segment GPU cost share, cell occupancy/ready/void/collision
 *      rates, and GI memory ledger.
 *   2. Short arcade walk -> measure moving World GPU frame time, compose delta, and
 *      cache full-clear rate (/min).
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const ARCADE_START = [-9, 1.5, 3.5];
const ARCADE_END = [-3, 1.5, 3.5];
const ARCADE_LOOK = [8, 1.8, 3.5];
const GI_SCOPES = [317, 318, 319, 321, 325, 326, 327];
const FINE_RADIUS = (23 / 2) * 0.7; // 8.05 m

const SEED_WGSL = /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}

struct SeedPoint {
  position: vec3f,
  pad0: f32,
  normal: vec3f,
  pad1: f32,
}
@group(0) @binding(0) var<storage, read> seed_points: array<SeedPoint>;

@compute @workgroup_size(64)
fn seed_cells(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= arrayLength(&seed_points) { return; }
  let pt = seed_points[i];
  _ = gi_world_radiance(pt.position, pt.normal);
}
`;

function buildArcadeRays(count) {
  const rays = [];
  const origins = 64;
  const perOrigin = Math.ceil(count / origins);
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let o = 0; o < origins; o++) {
    const t = o / Math.max(1, origins - 1);
    const origin = [
      ARCADE_START[0] + (ARCADE_END[0] - ARCADE_START[0]) * t,
      ARCADE_START[1],
      ARCADE_START[2] + (rand() - 0.5) * 1.6,
    ];
    for (let r = 0; r < perOrigin && rays.length < count; r++) {
      const z = rand() * 2 - 1;
      const phi = rand() * Math.PI * 2;
      const s = Math.sqrt(Math.max(0, 1 - z * z));
      rays.push({ origin, direction: [s * Math.cos(phi), z, s * Math.sin(phi)], tMax: 32.0 });
    }
  }
  return rays;
}

function buildSeedPoints() {
  const points = [];
  for (let x = -11; x <= 6; x += 0.5) {
    for (let z = -3.5; z <= 4.5; z += 0.5) {
      points.push({ position: [x, 0.0, z], normal: [0, 1, 0] });
      points.push({ position: [x, 4.0, z], normal: [0, -1, 0] });
    }
    for (let y = 0.5; y <= 3.5; y += 0.5) {
      points.push({ position: [x, y, 4.5], normal: [0, 0, -1] });
      points.push({ position: [x, y, -4.5], normal: [0, 0, 1] });
    }
  }
  return points;
}

function summarizeScopes(rows, scopeIds) {
  const out = {};
  for (const id of scopeIds) {
    const vals = [];
    for (const row of rows) {
      if (row.outcome !== "submitted") continue;
      const hit = row.timings?.find((t) => t.scopeId === id && t.status === "available");
      if (hit && Number.isFinite(hit.durationMs)) {
        vals.push(hit.durationMs);
      }
    }
    if (vals.length > 0) {
      vals.sort((a, b) => a - b);
      const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
      const p95 = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.95))];
      out[id] = { samples: vals.length, meanMs: Number(mean.toFixed(4)), p95Ms: Number(p95.toFixed(4)) };
    }
  }
  const perFrameTotals = [];
  for (const row of rows) {
    if (row.outcome !== "submitted") continue;
    let sum = 0;
    let any = false;
    for (const id of scopeIds) {
      const hit = row.timings?.find((t) => t.scopeId === id && t.status === "available");
      if (hit && Number.isFinite(hit.durationMs)) {
        sum += hit.durationMs;
        any = true;
      }
    }
    if (any) perFrameTotals.push(sum);
  }
  perFrameTotals.sort((a, b) => a - b);
  return {
    scopes: out,
    worldTotalMeanMs: perFrameTotals.length ? Number((perFrameTotals.reduce((s, v) => s + v, 0) / perFrameTotals.length).toFixed(4)) : null,
    worldTotalP95Ms: perFrameTotals.length ? Number(perFrameTotals[Math.min(perFrameTotals.length - 1, Math.floor(perFrameTotals.length * 0.95))].toFixed(4)) : null,
  };
}

export async function runGiWorldStatsGpu() {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const errors = [];
  let attachment;

  try {
    attachment = await release.attach(scene);
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));

    const timestampAvailable = device.features.has("timestamp-query");
    if (timestampAvailable) {
      renderer.devtoolsPort.control.mode("live");
      const profile = prepareRendererProfile(renderer.devtools, {
        mode: "live", timestampEveryAttempts: 1, commandSpan: true, producerGroups: [],
      });
      renderer.devtools.registerProfile({
        ...renderer.devtools.profile(profile), id: "gi-world-stats", timestampScopes: GI_SCOPES,
      }, []);
      renderer.devtools.selectProfile("gi-world-stats");
    } else {
      renderer.devtools.setMode("off");
    }

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 65;
    camera.near = 0.05;
    camera.far = 200;
    const setPose = (pos) => {
      camera.position.set(...pos);
      camera.lookAt({ x: ARCADE_LOOK[0], y: ARCADE_LOOK[1], z: ARCADE_LOOK[2] });
      camera.update();
    };
    setPose(ARCADE_START);

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame was never submitted");
      await device.queue.onSubmittedWorkDone();
    };

    // Wait for World SDF to drain backlog at fixed arcade pose
    let state = null;
    for (let i = 0; i < 1500; i++) {
      await frame();
      state = renderer.globalIlluminationOracleWorldState(scene);
      if (state !== null && state.surfaceCache !== null) {
        const d = state.worldSdf.diagnostics;
        if (d.backlog === 0 && d.tilesComposed > 0 && d.directoryRows > 0 && state.surfaceCache.diagnostics.steps > 0) {
          break;
        }
      }
    }
    if (state === null || state.surfaceCache === null) {
      throw new Error("GI G1 World never became ready on Sponza");
    }

    // Seed cells along the arcade corridor so surface cache has realistic occupancy
    const seedPoints = buildSeedPoints();
    const seedWords = new Float32Array(seedPoints.length * 8);
    for (const [i, pt] of seedPoints.entries()) {
      seedWords.set([pt.position[0], pt.position[1], pt.position[2], 0, pt.normal[0], pt.normal[1], pt.normal[2], 0], i * 8);
    }
    const seedBuf = device.createBuffer({ label: "world stats seeds", size: seedWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(seedBuf, 0, seedWords);
    const seedModule = device.createShaderModule({ label: "gi-world-stats seed", code: SEED_WGSL });
    const seedPipe = await device.createComputePipelineAsync({ label: "gi-world-stats seed", layout: "auto", compute: { module: seedModule, entryPoint: "seed_cells" } });
    const cacheRes = state.surfaceCache.lookupResources;
    const seedGroup1 = device.createBindGroup({
      layout: seedPipe.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: cacheRes.keys } },
        { binding: 1, resource: { buffer: cacheRes.life } },
        { binding: 2, resource: { buffer: cacheRes.geometry } },
        { binding: 3, resource: { buffer: cacheRes.material } },
        { binding: 4, resource: { buffer: cacheRes.indirect } },
        { binding: 5, resource: { buffer: cacheRes.sun } },
        { binding: 6, resource: { buffer: cacheRes.worldUniform } },
        { binding: 7, resource: { buffer: cacheRes.local } },
      ],
    });
    const seedGroup0 = device.createBindGroup({
      layout: seedPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: seedBuf } }],
    });
    const seedEnc = device.createCommandEncoder();
    const seedPass = seedEnc.beginComputePass({ label: "seed surface cache" });
    seedPass.setPipeline(seedPipe);
    seedPass.setBindGroup(0, seedGroup0);
    seedPass.setBindGroup(1, seedGroup1);
    seedPass.dispatchWorkgroups(Math.ceil(seedPoints.length / 64));
    seedPass.end();
    device.queue.submit([seedEnc.finish()]);
    await device.queue.onSubmittedWorkDone();
    seedBuf.destroy();

    // Run 80 steady frames to populate & update cells, recording last 32 frames' scopes
    for (let i = 0; i < 48; i++) await frame();
    const steadyFirstFrame = renderer.frame_count + 1;
    const steadyClearsBefore = state.surfaceCache.diagnostics.tilesCleared;
    for (let i = 0; i < 32; i++) await frame();
    const steadyLastFrame = renderer.frame_count;
    const steadyClearsAfter = state.surfaceCache.diagnostics.tilesCleared;

    // Wait briefly for timestamp readback if available
    let steadyScopes = null;
    if (timestampAvailable) {
      for (let w = 0; w < 20; w++) {
        const rows = readDevToolsFrames(renderer.devtools, 120).filter(
          (r) => r.context.rendererFrameIndex >= steadyFirstFrame && r.context.rendererFrameIndex <= steadyLastFrame);
        if (rows.length >= 32 && !rows.some((r) => r.timings?.some((t) => t.status === "pending"))) {
          steadyScopes = summarizeScopes(rows, GI_SCOPES);
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      if (steadyScopes === null) {
        const rows = readDevToolsFrames(renderer.devtools, 120).filter(
          (r) => r.context.rendererFrameIndex >= steadyFirstFrame && r.context.rendererFrameIndex <= steadyLastFrame);
        steadyScopes = summarizeScopes(rows, GI_SCOPES);
      }
    }

    // SDF ns/ray, step histogram, and coarse-segment cost share
    const rayCount = 8192;
    const rays = buildArcadeRays(rayCount);
    const makeRayBuf = (tMaxOverride = null) => {
      const words = new Float32Array(rayCount * GI_WORLD_TRACE_RAY_BYTES / 4);
      for (const [i, r] of rays.entries()) {
        words.set([...r.origin, tMaxOverride ?? r.tMax, ...r.direction, 0], i * GI_WORLD_TRACE_RAY_BYTES / 4);
      }
      const buf = device.createBuffer({ label: "stats rays", size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buf, 0, words);
      return buf;
    };
    const fullRayBuf = makeRayBuf(null);
    const fineRayBuf = makeRayBuf(FINE_RADIUS);
    const hitBytes = rayCount * GI_WORLD_TRACE_HIT_BYTES;
    const hitBuf = device.createBuffer({ label: "stats hits", size: hitBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const hitRead = device.createBuffer({ label: "stats hits read", size: hitBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const sdfRes = state.worldSdf.tracingResources;
    const traceMod = device.createShaderModule({ label: "stats trace", code: GI_WORLD_TRACE_BATCH_WGSL });
    const tracePipe = await device.createComputePipelineAsync({ label: "stats trace", layout: "auto", compute: { module: traceMod, entryPoint: "gi_world_trace_batch" } });
    const mkGroup = (rb) => device.createBindGroup({
      layout: tracePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: sdfRes.fineTable } },
        { binding: 1, resource: { buffer: sdfRes.coarseTable } },
        { binding: 2, resource: sdfRes.fineAtlas.createView() },
        { binding: 3, resource: sdfRes.coarseAtlas.createView() },
        { binding: 4, resource: { buffer: sdfRes.window } },
        { binding: 5, resource: { buffer: rb } },
        { binding: 6, resource: { buffer: hitBuf } },
        { binding: 7, resource: sdfRes.linearSampler },
        { binding: 8, resource: { buffer: sdfRes.sdfBlob } },
      ],
    });
    const querySet = timestampAvailable ? device.createQuerySet({ type: "timestamp", count: 4 }) : null;
    const resolveBuf = timestampAvailable ? device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
    const timeRead = timestampAvailable ? device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }) : null;
    {
      const enc = device.createCommandEncoder();
      const p1 = enc.beginComputePass({
        label: "sdf stats full",
        ...(querySet ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}),
      });
      p1.setPipeline(tracePipe);
      p1.setBindGroup(0, mkGroup(fullRayBuf));
      p1.dispatchWorkgroups(Math.ceil(rayCount / GI_WORLD_TRACE_WORKGROUP));
      p1.end();
      enc.copyBufferToBuffer(hitBuf, 0, hitRead, 0, hitBytes);

      const p2 = enc.beginComputePass({
        label: "sdf stats fine-only",
        ...(querySet ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } } : {}),
      });
      p2.setPipeline(tracePipe);
      p2.setBindGroup(0, mkGroup(fineRayBuf));
      p2.dispatchWorkgroups(Math.ceil(rayCount / GI_WORLD_TRACE_WORKGROUP));
      p2.end();

      if (querySet) {
        enc.resolveQuerySet(querySet, 0, 4, resolveBuf, 0);
        enc.copyBufferToBuffer(resolveBuf, 0, timeRead, 0, 32);
      }
      device.queue.submit([enc.finish()]);
    }
    await device.queue.onSubmittedWorkDone();

    let sdfNsPerRay = null;
    let fineOnlyNsPerRay = null;
    let coarseGpuShare = null;
    if (timestampAvailable) {
      await timeRead.mapAsync(GPUMapMode.READ);
      const ts = new BigUint64Array(timeRead.getMappedRange().slice(0));
      timeRead.unmap();
      const fullNs = Number(ts[1] - ts[0]);
      const fineNs = Number(ts[3] - ts[2]);
      sdfNsPerRay = fullNs / rayCount;
      fineOnlyNsPerRay = fineNs / rayCount;
      coarseGpuShare = fullNs > 0 ? Math.max(0, fullNs - fineNs) / fullNs : null;
      querySet.destroy(); resolveBuf.destroy(); timeRead.destroy();
    }

    await hitRead.mapAsync(GPUMapMode.READ);
    const hitCopy = new Uint32Array(hitRead.getMappedRange().slice(0));
    const hitFloats = new Float32Array(hitCopy.buffer);
    hitRead.unmap();
    fullRayBuf.destroy(); fineRayBuf.destroy(); hitBuf.destroy(); hitRead.destroy();

    const kindCounts = { hit: 0, escape: 0, unknown: 0 };
    const stepHist = { "0-8": 0, "9-16": 0, "17-32": 0, "33-47": 0, "48(S_max)": 0 };
    const allSteps = [];
    let coarseRays = 0;
    for (let i = 0; i < rayCount; i++) {
      const at = i * GI_WORLD_TRACE_HIT_BYTES / 4;
      const k = hitCopy[at];
      const t = hitFloats[at + 1];
      const steps = hitCopy[at + 2];
      allSteps.push(steps);
      if (k === GI_WORLD_TRACE_KIND.hit) kindCounts.hit++;
      else if (k === GI_WORLD_TRACE_KIND.escape) kindCounts.escape++;
      else kindCounts.unknown++;
      if (t >= FINE_RADIUS) coarseRays++;
      if (steps <= 8) stepHist["0-8"]++;
      else if (steps <= 16) stepHist["9-16"]++;
      else if (steps <= 32) stepHist["17-32"]++;
      else if (steps <= 47) stepHist["33-47"]++;
      else stepHist["48(S_max)"]++;
    }
    allSteps.sort((a, b) => a - b);

    // Cell occupancy / ready / void / cluster collision rate
    const cellBytes = GI_SURFACE_CACHE_CAPACITY * 4;
    const keyRead = device.createBuffer({ size: cellBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const lifeRead = device.createBuffer({ size: cellBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    {
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(cacheRes.keys, 0, keyRead, 0, cellBytes);
      enc.copyBufferToBuffer(cacheRes.life, 0, lifeRead, 0, cellBytes);
      device.queue.submit([enc.finish()]);
    }
    await device.queue.onSubmittedWorkDone();
    await keyRead.mapAsync(GPUMapMode.READ);
    await lifeRead.mapAsync(GPUMapMode.READ);
    const keys = new Uint32Array(keyRead.getMappedRange().slice(0));
    const life = new Uint32Array(lifeRead.getMappedRange().slice(0));
    keyRead.unmap(); lifeRead.unmap();
    keyRead.destroy(); lifeRead.destroy();

    let occupied = 0, adjacentClusters = 0;
    const byState = { new: 0, pending: 0, ready: 0, void: 0 };
    for (let i = 0; i < GI_SURFACE_CACHE_CAPACITY; i++) {
      if (keys[i] >= 3) {
        occupied++;
        if (keys[(i + GI_SURFACE_CACHE_CAPACITY - 1) % GI_SURFACE_CACHE_CAPACITY] >= 3) adjacentClusters++;
        const st = (life[i] >> 16) & 3;
        if (st === GI_SURFACE_CACHE_STATE.new) byState.new++;
        else if (st === GI_SURFACE_CACHE_STATE.pending) byState.pending++;
        else if (st === GI_SURFACE_CACHE_STATE.ready) byState.ready++;
        else byState.void++;
      }
    }

    // Short arcade walk (90 frames)
    const walkFirstFrame = renderer.frame_count + 1;
    const walkComposedBefore = state.worldSdf.diagnostics.tilesComposed;
    const walkClearsBefore = state.surfaceCache.diagnostics.tilesCleared;
    for (let i = 0; i < 90; i++) {
      const f = i / 89;
      setPose([
        ARCADE_START[0] + (ARCADE_END[0] - ARCADE_START[0]) * f,
        ARCADE_START[1],
        ARCADE_START[2],
      ]);
      await frame();
    }
    const walkLastFrame = renderer.frame_count;
    const walkComposedAfter = state.worldSdf.diagnostics.tilesComposed;
    const walkClearsAfter = state.surfaceCache.diagnostics.tilesCleared;

    let walkScopes = null;
    if (timestampAvailable) {
      await new Promise((r) => setTimeout(r, 150));
      const rows = readDevToolsFrames(renderer.devtools, 120).filter(
        (r) => r.context.rendererFrameIndex >= walkFirstFrame && r.context.rendererFrameIndex <= walkLastFrame);
      walkScopes = summarizeScopes(rows, GI_SCOPES);
    }

    // GI memory ledger
    const owners = renderer.graphics.resource_accounting.snapshot().owners;
    const giLedger = {};
    let totalGiBytes = 0;
    for (const [owner, kinds] of Object.entries(owners)) {
      if (owner.startsWith("GI/") || owner.startsWith("Geometry/query")) {
        const sum = Object.values(kinds).reduce((s, v) => s + v, 0);
        giLedger[owner] = { bytes: sum, mib: Number((sum / (1024 * 1024)).toFixed(2)) };
        totalGiBytes += sum;
      }
    }
    const unlinkedSdfBytes = state.worldSdf.byteLength;

    return {
      scope: "G1 step 5 item 5: Sponza World statistics lab (record-only, non-gating)",
      timestampAvailable,
      sdf: {
        rays: rayCount,
        nsPerRay: sdfNsPerRay !== null ? Number(sdfNsPerRay.toFixed(2)) : null,
        fineOnlyNsPerRay: fineOnlyNsPerRay !== null ? Number(fineOnlyNsPerRay.toFixed(2)) : null,
        coarseGpuShare: coarseGpuShare !== null ? Number(coarseGpuShare.toFixed(4)) : null,
        coarseRayShare: Number((coarseRays / rayCount).toFixed(4)),
        kindCounts,
        stepsMean: Number((allSteps.reduce((s, v) => s + v, 0) / rayCount).toFixed(2)),
        stepsP50: allSteps[Math.floor(rayCount * 0.5)],
        stepsP95: allSteps[Math.floor(rayCount * 0.95)],
        stepsMax: allSteps[rayCount - 1],
        stepHistogram: stepHist,
      },
      surfaceCache: {
        capacity: GI_SURFACE_CACHE_CAPACITY,
        occupied,
        occupancyRate: Number((occupied / GI_SURFACE_CACHE_CAPACITY).toFixed(6)),
        byState,
        readyRate: occupied > 0 ? Number((byState.ready / occupied).toFixed(4)) : 0,
        adjacentClusterRate: occupied > 0 ? Number((adjacentClusters / occupied).toFixed(4)) : 0,
        clearsPerMinuteSteady: Number((((steadyClearsAfter - steadyClearsBefore) / 32) * 3600).toFixed(2)),
        clearsPerMinuteWalk: Number((((walkClearsAfter - walkClearsBefore) / 90) * 3600).toFixed(2)),
      },
      compose: {
        ...state.worldSdf.diagnostics,
        walkTilesComposedDelta: walkComposedAfter - walkComposedBefore,
      },
      gpuTimings: {
        steady: steadyScopes,
        walk: walkScopes,
      },
      memoryLedger: {
        accountedOwners: giLedger,
        accountedMiB: Number((totalGiBytes / (1024 * 1024)).toFixed(2)),
        worldSdfDirectoryAndTablesMiB: Number((unlinkedSdfBytes / (1024 * 1024)).toFixed(2)),
        // GiWorldSdf & GiAssetDistance buffers are now registered in ResourceAccounting, so
        // accountedMiB already includes worldSdfDirectoryAndTablesMiB (no double-counting).
        totalEstimatedMiB: Number((totalGiBytes / (1024 * 1024)).toFixed(2)),
      },
      errors,
      passed: errors.length === 0,
    };
  } finally {
    try { await renderer.releaseScene(scene); } catch {}
    await attachment?.detach();
    await release.close();
    renderer.destroy();
  }
}
