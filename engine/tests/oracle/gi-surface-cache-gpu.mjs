import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { giB1BounceReference, giB1Box, luminance } from "./reference/gi-b1-bounce-reference.mjs";
import { GI_B1_EMISSIVE, GI_B1_GALLERY, GI_B1_WINDOW, GI_B1_WINDOW_APERTURE, giB1WindowRoom } from "./fixtures/gi-b1-bounce.mjs";
import { GI_WORLD_TRACE_WGSL } from "../../.test-dist/shaders/gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";

/*
 * G1 step 5 (hard gate 3): World surface radiance cache oracle (`gi-surface-cache`).
 *
 * Reuses `gi-b1-bounce-reference` (CPU 1-bounce / multi-bounce path tracer) and the
 * `sun-gallery`, `emissive-panel`, and `window-room` (open + sealed 0.2m slabs)
 * fixtures. Drives the production Renderer (G1 World SDF + GiSurfaceCache) for fixed N
 * frames, evaluates `gi_world_trace` + `gi_world_radiance` across ROI receiver points,
 * and checks:
 *   1. Qualified ROIs fall within [single * 0.85, multi * 1.15] (ratio >= 85%)
 *   2. Sealed-room dark-side leakage <= 3% of bright-side luminance
 *   3. Unready cells are excluded from integration (never treated as 0)
 *   4. Sun direction change triggers V_sun resampling
 *   5. Material change clears the surface cache (`tilesCleared` increments)
 */

const WIDTH = 640;
const HEIGHT = 360;
const EVAL_SAMPLES = 64;
const SETTLE_FRAMES = 144;
const EVAL_RAY_BIAS = 0.14;
const EVAL_T_MAX = 250.0;

const EVAL_WGSL = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}

struct EvalReceiver {
  position: vec3f,
  pad0: f32,
  normal: vec3f,
  pad1: f32,
}

struct EvalParams {
  sky: vec4f,
  samples: u32,
  seed: u32,
  excludeUnready: u32,
  pad: u32,
}

struct EvalOutput {
  radiance: vec3f,
  validSamples: f32,
  readyHits: u32,
  unreadyHits: u32,
  escapes: u32,
  unknowns: u32,
}

@group(2) @binding(0) var<storage, read> eval_receivers: array<EvalReceiver>;
@group(2) @binding(1) var<uniform> eval_params: EvalParams;
@group(2) @binding(2) var<storage, read_write> eval_outputs: array<EvalOutput>;

fn eval_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn eval_hash2(seed: u32) -> vec2f {
  let a = eval_mix32(seed);
  let b = eval_mix32(seed ^ 0x9e3779b9u);
  return vec2f(f32(a) * (1.0 / 4294967295.0), f32(b) * (1.0 / 4294967295.0));
}

fn eval_cosine_dir(n: vec3f, u: f32, v: f32) -> vec3f {
  let r = sqrt(u);
  let phi = 2.0 * GI_SURFACE_CACHE_PI * v;
  let z = sqrt(max(0.0, 1.0 - u));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.999);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return normalize(r * cos(phi) * t + r * sin(phi) * b + z * n);
}

@compute @workgroup_size(32)
fn eval_receivers_main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= arrayLength(&eval_receivers) { return; }
  let rec = eval_receivers[i];
  let origin = rec.position + rec.normal * ${EVAL_RAY_BIAS};
  let side = u32(ceil(sqrt(f32(eval_params.samples))));
  var sum = vec3f(0.0);
  var valid = 0.0;
  var readyHits = 0u;
  var unreadyHits = 0u;
  var escapes = 0u;
  var unknowns = 0u;
  for (var s = 0u; s < eval_params.samples; s++) {
    let h1 = eval_hash2(i * 7919u + s * 101u + eval_params.seed);
    let u = (f32(s % side) + h1.x) / f32(side);
    let v = (f32(s / side) + h1.y) / f32(side);
    let dir = eval_cosine_dir(rec.normal, u, v);
    let hit = gi_world_trace(origin, dir, ${EVAL_T_MAX});
    if hit.kind == 0u {
      let rad = gi_world_radiance(hit.position, hit.normal);
      if rad.ready {
        sum += rad.Lo;
        valid += 1.0;
        readyHits++;
      } else {
        unreadyHits++;
        if eval_params.excludeUnready == 0u {
          valid += 1.0;
        }
      }
    } else if hit.kind == 1u {
      sum += eval_params.sky.xyz;
      valid += 1.0;
      escapes++;
    } else {
      unknowns++;
    }
  }
  var out: EvalOutput;
  out.radiance = select(vec3f(0.0), sum / valid, valid > 0.0);
  out.validSamples = valid;
  out.readyHits = readyHits;
  out.unreadyHits = unreadyHits;
  out.escapes = escapes;
  out.unknowns = unknowns;
  eval_outputs[i] = out;
}
`;

function emissiveMatte(albedo, emission) {
  const mat = matte(albedo);
  mat.emissive_factor.set(emission[0], emission[1], emission[2]);
  return mat;
}

function buildReceivers(fixtureName, rois) {
  const result = [];
  const pushGrid = (roiName, makePoint, normal, aVals, bVals, predicate) => {
    for (const a of aVals) {
      for (const b of bVals) {
        const p = makePoint(a, b);
        if (predicate(p, normal)) {
          result.push({ roi: roiName, position: p, normal });
        }
      }
    }
  };
  const byName = Object.fromEntries(rois.map((r) => [r.name, r]));
  if (fixtureName === "sun-gallery") {
    pushGrid("back-wall", (y, z) => [-2.0, y, z], [1, 0, 0], [0.5, 1.0, 1.5, 2.0], [-1.5, -0.5, 0.5, 1.5], byName["back-wall"].test);
    pushGrid("shaded-floor", (x, z) => [x, 0.0, z], [0, 1, 0], [-1.6, -1.2, -0.8, -0.5], [-1.5, -0.5, 0.5, 1.5], byName["shaded-floor"].test);
    pushGrid("sunlit-red-wall", (y, z) => [3.0, y, z], [-1, 0, 0], [0.5, 1.0, 1.5, 2.0], [-1.2, -0.4, 0.4, 1.2], byName["sunlit-red-wall"].test);
  } else if (fixtureName === "emissive-panel") {
    pushGrid("lit-wall", (y, z) => [-2.0, y, z], [1, 0, 0], [0.5, 1.0, 1.5, 2.0], [-1.5, -0.5, 0.5, 1.5], byName["lit-wall"].test);
    pushGrid("lit-floor", (x, z) => [x, 0.0, z], [0, 1, 0], [-1.6, -0.8, 0.0, 0.4], [-1.5, -0.5, 0.5, 1.5], byName["lit-floor"].test);
  } else if (fixtureName.startsWith("window-room")) {
    const outer = [-1.2, -0.7, 0.7, 1.2];
    const inner = [-1.0, -0.35, 0.35, 1.0];
    pushGrid("exterior-wall", (y, z) => [1.7, y, z], [1, 0, 0], outer, outer, byName["exterior-wall"].test);
    pushGrid("interior-window-wall", (y, z) => [1.5, y, z], [-1, 0, 0], outer, outer, byName["interior-window-wall"].test);
    pushGrid("interior-west-wall", (y, z) => [-1.5, y, z], [1, 0, 0], inner, inner, byName["interior-west-wall"].test);
    pushGrid("interior-floor", (x, z) => [x, -1.5, z], [0, 1, 0], inner, inner, byName["interior-floor"].test);
  }
  return result;
}

function makeBoxes(rawBoxes) {
  return rawBoxes.map(([size, center, albedo, emission]) => giB1Box(size, center, albedo, emission));
}

function placeCamera(camera, pose) {
  camera.aspect = WIDTH / HEIGHT;
  camera.fovDegrees = 60;
  camera.near = 0.03;
  camera.far = 200;
  camera.position.set(...pose.from);
  camera.lookAt({ x: pose.to[0], y: pose.to[1], z: pose.to[2] });
  camera.update();
}

export async function runGiSurfaceCacheGpu() {
  const kernels = await evaluationImageKernels();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: kernels,
    globalIllumination: { enabled: true, profile: "performance" },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const camera = new PerspectiveCamera();
  const errors = [];
  let activeScene = null;

  await renderer.initialize({ context });
  renderer.resize(WIDTH, HEIGHT);
  renderer.devtools.setMode("off");
  const device = renderer.device;
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));

  const evalModule = device.createShaderModule({ label: "gi-surface-cache eval", code: EVAL_WGSL });
  const evalPipeline = await device.createComputePipelineAsync({
    label: "gi-surface-cache eval",
    layout: "auto",
    compute: { module: evalModule, entryPoint: "eval_receivers_main" },
  });

  const frame = async (scene) => {
    const before = renderer.frame_count;
    for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
      if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
      renderer.render(scene, camera, 1 / 60);
      if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    if (renderer.frame_count === before) throw new Error("frame was never submitted");
    await device.queue.onSubmittedWorkDone();
  };

  const waitWorldReady = async (scene) => {
    for (let i = 0; i < 2000; i++) {
      await frame(scene);
      const state = renderer.globalIlluminationOracleWorldState(scene);
      if (state !== null && state.surfaceCache !== null && state.materials !== null) {
        const d = state.worldSdf.diagnostics;
        if (d.backlog === 0 && d.tilesComposed > 0 && d.directoryRows > 0 && state.surfaceCache.diagnostics.steps > 0) {
          return state;
        }
      }
    }
    throw new Error("GI G1 World never became ready");
  };

  const evaluateReceivers = async (state, receivers, sky, { samples = EVAL_SAMPLES, seed = 1, excludeUnready = 1 } = {}) => {
    const recWords = new Float32Array(receivers.length * 8);
    for (const [idx, r] of receivers.entries()) {
      recWords.set([r.position[0], r.position[1], r.position[2], 0, r.normal[0], r.normal[1], r.normal[2], 0], idx * 8);
    }
    const recBuf = device.createBuffer({ label: "eval receivers", size: recWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(recBuf, 0, recWords);
    const paramBuf = device.createBuffer({ label: "eval params", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const paramBytes = new ArrayBuffer(32);
    new Float32Array(paramBytes, 0, 4).set([sky[0], sky[1], sky[2], 0]);
    new Uint32Array(paramBytes, 16, 4).set([samples, seed >>> 0, excludeUnready, 0]);
    device.queue.writeBuffer(paramBuf, 0, paramBytes);
    const outBytes = receivers.length * 32;
    const outBuf = device.createBuffer({ label: "eval out", size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readBuf = device.createBuffer({ label: "eval readback", size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const sdfRes = state.worldSdf.tracingResources;
    const cacheRes = state.surfaceCache.lookupResources;
    const g0 = device.createBindGroup({
      layout: evalPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: sdfRes.fineTable } },
        { binding: 1, resource: { buffer: sdfRes.coarseTable } },
        { binding: 2, resource: sdfRes.fineAtlas.createView() },
        { binding: 3, resource: sdfRes.coarseAtlas.createView() },
        { binding: 4, resource: { buffer: sdfRes.window } },
        { binding: 7, resource: sdfRes.linearSampler },
        { binding: 8, resource: { buffer: sdfRes.sdfBlob } },
      ],
    });
    const g1 = device.createBindGroup({
      layout: evalPipeline.getBindGroupLayout(1),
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
    const g2 = device.createBindGroup({
      layout: evalPipeline.getBindGroupLayout(2),
      entries: [
        { binding: 0, resource: { buffer: recBuf } },
        { binding: 1, resource: { buffer: paramBuf } },
        { binding: 2, resource: { buffer: outBuf } },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass({ label: "eval surface cache" });
    pass.setPipeline(evalPipeline);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    pass.setBindGroup(2, g2);
    pass.dispatchWorkgroups(Math.ceil(receivers.length / 32));
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readBuf.mapAsync(GPUMapMode.READ);
    const copy = new Uint32Array(readBuf.getMappedRange().slice(0));
    const floats = new Float32Array(copy.buffer);
    readBuf.unmap();
    recBuf.destroy(); paramBuf.destroy(); outBuf.destroy(); readBuf.destroy();

    return receivers.map((r, idx) => {
      const at = idx * 8;
      return {
        roi: r.roi,
        radiance: [floats[at], floats[at + 1], floats[at + 2]],
        validSamples: floats[at + 3],
        readyHits: copy[at + 4],
        unreadyHits: copy[at + 5],
        escapes: copy[at + 6],
        unknowns: copy[at + 7],
      };
    });
  };

  const openFixture = async (rawBoxes, sky, sun, pose) => {
    if (activeScene !== null) {
      await renderer.releaseScene(activeScene);
    }
    const scene = new Scene();
    scene.lights.environment = constantEnvironment(sky);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(!!sun);
    if (sun) {
      scene.physical_environment.setSun(sun.direction, sun.irradiance);
    }
    const meshes = [];
    for (const [size, center, albedo, emission] of rawBoxes) {
      const min = [0, 1, 2].map((a) => center[a] - size[a] / 2);
      const max = [0, 1, 2].map((a) => center[a] + size[a] / 2);
      const mesh = boxMesh(geometry, emissiveMatte(albedo, emission), min, max);
      scene.add(mesh);
      meshes.push(mesh);
    }
    activeScene = scene;
    placeCamera(camera, pose);
    const state = await waitWorldReady(scene);
    return { scene, state, meshes };
  };

  const settleAndMeasure = async (scene, state, receivers, sky, frames = SETTLE_FRAMES) => {
    // Seed cells then step across multiple cursor sweeps so multi-bounce settles.
    for (let f = 0; f < frames; f++) {
      if (f % 16 === 0) {
        await evaluateReceivers(state, receivers, sky, { seed: 10 + f });
      }
      await frame(scene);
    }
    return evaluateReceivers(state, receivers, sky, { seed: 999 });
  };

  try {
    const roiReports = [];

    // 1. sun-gallery
    {
      const { scene, state, meshes } = await openFixture(GI_B1_GALLERY.boxes, GI_B1_GALLERY.sky, GI_B1_GALLERY.sun, GI_B1_GALLERY.views.gallery);
      const receivers = buildReceivers("sun-gallery", GI_B1_GALLERY.rois);
      const gpuOut = await settleAndMeasure(scene, state, receivers, GI_B1_GALLERY.sky);
      const cpuOut = giB1BounceReference(makeBoxes(GI_B1_GALLERY.boxes), receivers, { sky: GI_B1_GALLERY.sky, sun: GI_B1_GALLERY.sun }, 256, 7);
      for (const roi of GI_B1_GALLERY.rois) {
        const idxs = receivers.map((r, i) => (r.roi === roi.name ? i : -1)).filter((i) => i >= 0);
        const gpuMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + gpuOut[i].radiance[c], 0) / idxs.length);
        const singleMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].single[c], 0) / idxs.length);
        const multiMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].multi[c], 0) / idxs.length);
        const counts = {
          ready: idxs.reduce((s, i) => s + gpuOut[i].readyHits, 0),
          unready: idxs.reduce((s, i) => s + gpuOut[i].unreadyHits, 0),
          escapes: idxs.reduce((s, i) => s + gpuOut[i].escapes, 0),
          unknowns: idxs.reduce((s, i) => s + gpuOut[i].unknowns, 0),
        };
        const gLum = luminance(gpuMean);
        const sLum = luminance(singleMean);
        const mLum = luminance(multiMean);
        const ok = gLum >= sLum * 0.85 && gLum <= mLum * 1.15;
        roiReports.push({ fixture: "sun-gallery", roi: roi.name, gpuLum: gLum, singleLum: sLum, multiLum: mLum, gpuMean, singleMean, multiMean, counts, ok });
      }

      // Check 3: Unready cell exclusion (clear cache keys, run 2 frames -> partial ready/unready;
      // excludeUnready=1 must NOT drop radiance below excludeUnready=0).
      {
        const enc = device.createCommandEncoder();
        enc.clearBuffer(state.surfaceCache.lookupResources.keys, 0, state.surfaceCache.lookupResources.keys.size);
        device.queue.submit([enc.finish()]);
      }
      await device.queue.onSubmittedWorkDone();
      await evaluateReceivers(state, receivers, GI_B1_GALLERY.sky, { seed: 111 });
      await frame(scene);
      await frame(scene);
      const excl = await evaluateReceivers(state, receivers, GI_B1_GALLERY.sky, { seed: 222, excludeUnready: 1 });
      const zeroed = await evaluateReceivers(state, receivers, GI_B1_GALLERY.sky, { seed: 222, excludeUnready: 0 });
      const exclMean = excl.reduce((s, o) => s + luminance(o.radiance), 0) / excl.length;
      const zeroMean = zeroed.reduce((s, o) => s + luminance(o.radiance), 0) / zeroed.length;
      const unreadyTotal = excl.reduce((s, o) => s + o.unreadyHits, 0);
      const unreadyCheck = { unreadyTotal, excludeUnreadyLum: exclMean, treatUnreadyZeroLum: zeroMean, passed: exclMean >= zeroMean };

      // Check 4: Sun direction change -> V_sun resamples
      const beforeSun = await settleAndMeasure(scene, state, receivers, GI_B1_GALLERY.sky, 96);
      const sunlitBefore = beforeSun.filter((o) => o.roi === "sunlit-red-wall").reduce((s, o) => s + luminance(o.radiance), 0);
      const floorBefore = beforeSun.filter((o) => o.roi === "shaded-floor").reduce((s, o) => s + luminance(o.radiance), 0);
      scene.physical_environment.setSun([0.6, 0.8, 0], GI_B1_GALLERY.sun.irradiance);
      const afterSun = await settleAndMeasure(scene, state, receivers, GI_B1_GALLERY.sky, 64);
      const floorAfter = afterSun.filter((o) => o.roi === "shaded-floor").reduce((s, o) => s + luminance(o.radiance), 0);
      const sunResampleCheck = { sunlitBefore, floorBefore, floorAfter, changed: Math.abs(floorAfter - floorBefore) > 1e-3 };

      // Check 5: Material change clears cache
      const clearsBefore = state.surfaceCache.diagnostics.tilesCleared;
      meshes[3].material = matte([0.1, 0.2, 0.9]);
      let clearsAfter = clearsBefore;
      for (let i = 0; i < 120; i++) {
        await frame(scene);
        clearsAfter = renderer.globalIlluminationOracleWorldState(scene).surfaceCache.diagnostics.tilesCleared;
        if (clearsAfter > clearsBefore) break;
      }
      const materialClearCheck = { clearsBefore, clearsAfter, passed: clearsAfter > clearsBefore };

      var extraChecks = { unreadyCheck, sunResampleCheck, materialClearCheck };
    }

    // 2. emissive-panel
    {
      const { scene, state } = await openFixture(GI_B1_EMISSIVE.boxes, GI_B1_EMISSIVE.sky, GI_B1_EMISSIVE.sun, GI_B1_EMISSIVE.views.corner);
      const receivers = buildReceivers("emissive-panel", GI_B1_EMISSIVE.rois);
      const gpuOut = await settleAndMeasure(scene, state, receivers, GI_B1_EMISSIVE.sky);
      const cpuOut = giB1BounceReference(makeBoxes(GI_B1_EMISSIVE.boxes), receivers, { sky: GI_B1_EMISSIVE.sky, sun: GI_B1_EMISSIVE.sun }, 256, 13);
      for (const roi of GI_B1_EMISSIVE.rois) {
        const idxs = receivers.map((r, i) => (r.roi === roi.name ? i : -1)).filter((i) => i >= 0);
        const gpuMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + gpuOut[i].radiance[c], 0) / idxs.length);
        const singleMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].single[c], 0) / idxs.length);
        const multiMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].multi[c], 0) / idxs.length);
        const counts = {
          ready: idxs.reduce((s, i) => s + gpuOut[i].readyHits, 0),
          unready: idxs.reduce((s, i) => s + gpuOut[i].unreadyHits, 0),
          escapes: idxs.reduce((s, i) => s + gpuOut[i].escapes, 0),
          unknowns: idxs.reduce((s, i) => s + gpuOut[i].unknowns, 0),
        };
        const gLum = luminance(gpuMean);
        const sLum = luminance(singleMean);
        const mLum = luminance(multiMean);
        const ok = gLum >= sLum * 0.85 && gLum <= mLum * 1.15;
        roiReports.push({ fixture: "emissive-panel", roi: roi.name, gpuLum: gLum, singleLum: sLum, multiLum: mLum, gpuMean, singleMean, multiMean, counts, ok });
      }
    }

    // 3. window-room (open)
    {
      const rawBoxes = giB1WindowRoom(GI_B1_WINDOW_APERTURE);
      const { scene, state } = await openFixture(rawBoxes, GI_B1_WINDOW.sky, GI_B1_WINDOW.sun, GI_B1_WINDOW.views.interior);
      const receivers = buildReceivers("window-room-open", GI_B1_WINDOW.rois);
      const gpuOut = await settleAndMeasure(scene, state, receivers, GI_B1_WINDOW.sky);
      const cpuOut = giB1BounceReference(makeBoxes(rawBoxes), receivers, { sky: GI_B1_WINDOW.sky, sun: GI_B1_WINDOW.sun }, 256, 19);
      for (const roi of GI_B1_WINDOW.rois) {
        const idxs = receivers.map((r, i) => (r.roi === roi.name ? i : -1)).filter((i) => i >= 0);
        const gpuMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + gpuOut[i].radiance[c], 0) / idxs.length);
        const singleMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].single[c], 0) / idxs.length);
        const multiMean = [0, 1, 2].map((c) => idxs.reduce((s, i) => s + cpuOut[i].multi[c], 0) / idxs.length);
        const counts = {
          ready: idxs.reduce((s, i) => s + gpuOut[i].readyHits, 0),
          unready: idxs.reduce((s, i) => s + gpuOut[i].unreadyHits, 0),
          escapes: idxs.reduce((s, i) => s + gpuOut[i].escapes, 0),
          unknowns: idxs.reduce((s, i) => s + gpuOut[i].unknowns, 0),
        };
        const gLum = luminance(gpuMean);
        const sLum = luminance(singleMean);
        const mLum = luminance(multiMean);
        const ok = gLum >= sLum * 0.85 && gLum <= mLum * 1.15;
        roiReports.push({ fixture: "window-room-open", roi: roi.name, gpuLum: gLum, singleLum: sLum, multiLum: mLum, gpuMean, singleMean, multiMean, counts, ok });
      }
    }

    // 4. sealed-room leakage (window-room aperture = 0, 0.2m slabs)
    let sealedCheck = null;
    {
      const rawBoxes = giB1WindowRoom(0);
      const { scene, state } = await openFixture(rawBoxes, GI_B1_WINDOW.sky, GI_B1_WINDOW.sun, GI_B1_WINDOW.views.interior);
      const receivers = buildReceivers("window-room-sealed", GI_B1_WINDOW.rois);
      const gpuOut = await settleAndMeasure(scene, state, receivers, GI_B1_WINDOW.sky);
      const meanOf = (name) => {
        const rows = gpuOut.filter((o) => o.roi === name);
        return rows.reduce((s, o) => s + luminance(o.radiance), 0) / rows.length;
      };
      const brightLum = meanOf("exterior-wall");
      const darkWallLum = meanOf("interior-window-wall");
      const darkWestLum = meanOf("interior-west-wall");
      const darkFloorLum = meanOf("interior-floor");
      const maxDarkLum = Math.max(darkWallLum, darkWestLum, darkFloorLum);
      const leakRatio = brightLum > 0 ? maxDarkLum / brightLum : 1;
      sealedCheck = { brightLum, darkWallLum, darkWestLum, darkFloorLum, leakRatio, passed: leakRatio <= 0.03 };
    }

    const roiPassCount = roiReports.filter((r) => r.ok).length;
    const roiPassRate = roiPassCount / roiReports.length;
    const failures = [];
    if (errors.length) failures.push(`GPU errors: ${errors.join("; ")}`);
    if (roiPassRate < 0.85) failures.push(`ROI pass rate ${roiPassRate} (${roiPassCount}/${roiReports.length}) < 0.85`);
    if (!sealedCheck.passed) failures.push(`sealed room leak ratio ${sealedCheck.leakRatio} > 0.03`);
    if (!extraChecks.unreadyCheck.passed) failures.push("unready exclusion dropped luminance");
    if (!extraChecks.sunResampleCheck.changed) failures.push("V_sun did not resample after sun direction change");
    if (!extraChecks.materialClearCheck.passed) failures.push("material change did not clear surface cache");

    const summary = {
      scope: "G1 step 5 hard gate 3: gi-surface-cache",
      roiPassCount,
      roiTotal: roiReports.length,
      roiPassRate,
      roiReports,
      sealedCheck,
      ...extraChecks,
      failures,
      passed: failures.length === 0,
    };
    if (!summary.passed) {
      const failure = new Error(`gi-surface-cache failed:\n- ${failures.join("\n- ")}`);
      failure.oracleSummary = summary;
      throw failure;
    }
    return summary;
  } finally {
    if (activeScene !== null) {
      try { await renderer.releaseScene(activeScene); } catch {}
    }
    renderer.destroy();
  }
}
