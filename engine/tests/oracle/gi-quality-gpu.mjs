import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode, DrawSide } from "../../.test-dist/material/enums.js";
import { Color } from "../../.test-dist/core/Color.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";
import { worldEvidence as clipmapEvidence, worldTransactionCounters } from "./reference/gi-b1-evidence.mjs";

/*
 * GI quality acceptance (design §7.9 item 3) through the production Renderer:
 * thin walls (contact occlusion + sealed-room leakage), MASK canopies and a
 * moving rigid body. Lighting is a uniform authored environment of radiance
 * L = 1 with the sun disabled, so D = E/pi of every surface is the indirect
 * diffuse answer of the whole GI. References come from an independent CPU
 * path tracer over the same analytic boxes (multi-bounce, stochastic MASK
 * transmission), evaluated at the exact world positions of the measured D
 * texels. Surfel V2 is not used as ground truth.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const FLOOR_ALBEDO = 0.5;
const WALL_ALBEDO = 0.5;
/** Debug switch: sections to run (all by default). */
const SECTIONS = new Set(globalThis.GI_QUALITY_SECTIONS ?? ["wall", "room", "mask", "motion"]);

// ---------------------------------------------------------------- reference
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intersect(box, o, d) {
  let t0 = -Infinity, t1 = Infinity, axis0 = -1;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) {
      if (o[a] < box.min[a] || o[a] > box.max[a]) return null;
      continue;
    }
    let near = (box.min[a] - o[a]) / d[a], far = (box.max[a] - o[a]) / d[a];
    if (near > far) [near, far] = [far, near];
    if (near > t0) { t0 = near; axis0 = a; }
    if (far < t1) t1 = far;
    if (t0 > t1) return null;
  }
  if (t1 <= 1e-6 || t0 <= 1e-6 || axis0 < 0) return null;
  const normal = [0, 0, 0];
  normal[axis0] = d[axis0] > 0 ? -1 : 1;
  return { t: t0, exit: t1, normal };
}

function cosineSample(n, random) {
  const u1 = random(), u2 = random();
  const r = Math.sqrt(u1), phi = 2 * Math.PI * u2;
  const x = r * Math.cos(phi), y = r * Math.sin(phi), z = Math.sqrt(Math.max(0, 1 - u1));
  const t = Math.abs(n[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0];
  const b1 = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
  const l = Math.hypot(...b1);
  const u = b1.map((v) => v / l);
  const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  return [0, 1, 2].map((a) => u[a] * x + v[a] * y + n[a] * z);
}

function incident(boxes, origin, direction, random) {
  let o = origin, d = direction, throughput = 1;
  for (let bounce = 0; bounce < 16; bounce++) {
    let best = null;
    for (const box of boxes) {
      const hit = intersect(box, o, d);
      if (hit && (!best || hit.t < best.hit.t)) best = { box, hit };
    }
    if (!best) return throughput;
    const p = o.map((v, a) => v + d[a] * best.hit.t);
    if ((best.box.coverage ?? 1) < 1 && random() >= best.box.coverage) {
      o = o.map((v, a) => v + d[a] * (best.hit.exit + 1e-4));
      continue;
    }
    throughput *= best.box.albedo;
    if (throughput < 1e-4) return 0;
    const n = best.hit.normal;
    o = p.map((v, a) => v + n[a] * 1e-4);
    d = cosineSample(n, random);
  }
  return 0;
}

/** Mean E/pi over the given surface points (normal +Y), samplesPerPoint each. */
function referenceAt(boxes, points, samples = 32768, seed = 1) {
  if (points.length === 0) return null;
  const random = rng(seed);
  const perPoint = Math.max(1, Math.ceil(samples / points.length));
  let sum = 0, count = 0;
  for (const p of points) {
    const o = [p[0], p[1] + 1e-4, p[2]];
    for (let s = 0; s < perPoint; s++) {
      sum += incident(boxes, o, cosineSample([0, 1, 0], random), random);
      count++;
    }
  }
  return sum / count;
}

// ---------------------------------------------------------------- scene I/O
function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

async function readD(device, texture) {
  const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const halves = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const rowHalves = bytesPerRow / 2;
  const lum = new Float32Array(texture.width * texture.height);
  const depth = new Float32Array(texture.width * texture.height);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      const a = decodeHalf(halves[at + 3]);
      depth[k] = a;
      lum[k] = a > 0 ? 0.2126 * decodeHalf(halves[at]) + 0.7152 * decodeHalf(halves[at + 1]) + 0.0722 * decodeHalf(halves[at + 2]) : NaN;
    }
  }
  return { width: texture.width, height: texture.height, lum, depth };
}

function multiply(a, b) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k];
    out[c * 4 + r] = v;
  }
  return out;
}

function invert(m) {
  const a = Array.from(m), inv = new Float64Array(16);
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
  const det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
  for (let i = 0; i < 16; i++) inv[i] /= det;
  return inv;
}

/** World position of every supported D texel. Mirrors gi_screen: pixel =
 * texel << shift, uv = (pixel + 0.5) / size, unprojected through the inverse
 * view-projection; D.a is dot(p - eye, forward). */
function texelPositions(d, camera) {
  const inverse = invert(multiply(camera.projectionMatrix, camera.viewMatrix));
  const unproject = (u, v, z) => {
    const c = [u * 2 - 1, 1 - v * 2, z, 1];
    const w = [0, 1, 2, 3].map((r) => inverse[r] * c[0] + inverse[4 + r] * c[1] + inverse[8 + r] * c[2] + inverse[12 + r] * c[3]);
    return [w[0] / w[3], w[1] / w[3], w[2] / w[3]];
  };
  const m = camera.worldMatrix;
  const eye = [m[12], m[13], m[14]];
  const centre = unproject(0.5, 0.5, 1);
  const f = centre.map((v, a) => v - eye[a]);
  const fl = Math.hypot(...f);
  const forward = f.map((v) => v / fl);
  const shift = Math.round(Math.log2(WIDTH / d.width));
  const out = new Float32Array(d.width * d.height * 3).fill(NaN);
  for (let y = 0; y < d.height; y++) {
    for (let x = 0; x < d.width; x++) {
      const k = y * d.width + x, a = d.depth[k];
      if (!(a > 0)) continue;
      const near = unproject(((x << shift) + 0.5) / WIDTH, ((y << shift) + 0.5) / HEIGHT, 1);
      const dir = near.map((v, c) => v - eye[c]);
      const along = dir[0] * forward[0] + dir[1] * forward[1] + dir[2] * forward[2];
      for (let c = 0; c < 3; c++) out[k * 3 + c] = eye[c] + (dir[c] * a) / along;
    }
  }
  return out;
}


/** World evidence (P2-3): composed / pending clipmap rows and the SDF world counters. */
async function worldEvidence(renderer, scene) {
  return clipmapEvidence(renderer, scene);
}

function boxMesh(geometry, material, min, max) {
  const s = [0, 1, 2].map((a) => max[a] - min[a]), c = [0, 1, 2].map((a) => (max[a] + min[a]) / 2);
  return Mesh.from(geometry, material, [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, c[0], c[1], c[2], 1]);
}

function matte(albedo) {
  const material = new StandardMaterial();
  material.roughness_factor = 1;
  material.metallic_factor = 0;
  material.diffuse_color = new Color(albedo, albedo, albedo, 1);
  return material;
}

function stats(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return { n: 0, mean: null, std: null };
  const mean = finite.reduce((s, v) => s + v, 0) / finite.length;
  const std = Math.sqrt(finite.reduce((s, v) => s + (v - mean) ** 2, 0) / finite.length);
  return { n: finite.length, mean, std };
}

const round = (v, digits = 4) => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(digits)));



export async function runGiQualityGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const context = new OffscreenCanvas(WIDTH, HEIGHT).getContext("webgpu");
  const errors = [];
  const textures = [];
  const geometry = new BoxGeometry();
  const envImage = new TextureImage();
  envImage.width = envImage.height = 7;
  envImage.depth = 1;
  envImage.data_type = "float32";
  envImage.color_space = 2;
  envImage.source = new Float32Array(7 * 7 * 4).fill(1).buffer;
  const environment = Texture.from(envImage);
  const camera = new PerspectiveCamera();
  let active = null;
  const timings = {};

  const frame = async (scene) => {
    const before = renderer.frame_count;
    for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
      if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
      renderer.render(scene, camera, 1 / 60);
      if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.ok(renderer.frame_count > before, "frame was never submitted");
    await renderer.device.queue.onSubmittedWorkDone();
  };
  const screenOf = (scene) => [...renderer.worldStates.get(scene).gi.views.values()][0].gather;
  const place = (position, target) => {
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(...position);
    camera.lookAt({ x: target[0], y: target[1], z: target[2] });
    camera.update();
  };
  /** New scene with the uniform environment; returns once GI is live + warmed. */
  const open = async (label, meshes, position, target, warm = 96) => {
    if (active) await renderer.releaseScene(active);
    const scene = new Scene();
    scene.lights.environment = environment;
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(false);
    for (const mesh of meshes) scene.add(mesh);
    active = scene;
    place(position, target);
    const started = performance.now();
    let liveFrames = 0;
    for (;;) {
      await frame(scene);
      const gi = renderer.globalIlluminationEvidence(scene);
      if (gi?.worldReady && gi.screens > 0) break;
      if (++liveFrames > 6000 || performance.now() - started > 120000) throw new Error(`${label}: GI never became live ${JSON.stringify(gi)}`);
    }
    const liveMs = performance.now() - started;
    // "Live" only means the first world publication: bricks whose material
    // textures are still streaming stay pending (traced one level coarser) and are
    // retried on later pumps. Measure the steady state, record how long it took.
    let knownFrames = 0, firstLookup = null, world = null;
    for (;;) {
      world = await worldEvidence(renderer, scene);
      firstLookup ??= world.lookup;
      if (world.lookup.pending === 0 || knownFrames >= 1800) break;
      for (let i = 0; i < 16; i++) await frame(scene);
      knownFrames += 16;
    }
    // Stability after the first fully built world: bricks that drop back to
    // pending (re-capture while textures/materials republish) lose their detail.
    const stability = { polls: 0, pendingPolls: 0, maxPending: 0 };
    for (let i = 0; i < warm; i += 8) {
      for (let j = 0; j < 8; j++) await frame(scene);
      const lookup = (await worldEvidence(renderer, scene)).lookup;
      stability.polls++;
      if (lookup.pending > 0) stability.pendingPolls++;
      stability.maxPending = Math.max(stability.maxPending, lookup.pending);
    }
    timings[label] = { liveMs: Math.round(liveMs), liveFrames, framesLiveToKnown: knownFrames, lookupAtLive: firstLookup,
      stability, world: await worldEvidence(renderer, scene) };
    return scene;
  };
  /** Mean of the last `count` frames of D (temporal noise averaged out). */
  /** Steady-state D: waits for a fully known world and rejects windows in
   * which any brick fell back to pending. */
  const sampleD = async (scene, count = 8) => {
    for (let attempt = 0; attempt < 12; attempt++) {
      for (let wait = 0; wait < 600 && (await worldEvidence(renderer, scene)).lookup.pending > 0; wait += 8) {
        for (let j = 0; j < 8; j++) await frame(scene);
      }
      const d = await sampleWindow(scene, count);
      if ((await worldEvidence(renderer, scene)).lookup.pending === 0) return { ...d, attempts: attempt + 1 };
    }
    throw new Error("GI world never stayed fully known for a sampling window");
  };
  const sampleWindow = async (scene, count) => {
    let acc = null, n = null, last = null;
    for (let i = 0; i < count; i++) {
      await frame(scene);
      last = await readD(renderer.device, screenOf(scene).diffuse);
      if (!acc) { acc = new Float64Array(last.lum.length); n = new Uint16Array(last.lum.length); }
      for (let k = 0; k < last.lum.length; k++) if (Number.isFinite(last.lum[k])) { acc[k] += last.lum[k]; n[k]++; }
    }
    const lum = new Float32Array(acc.length);
    for (let k = 0; k < acc.length; k++) lum[k] = n[k] === count ? acc[k] / count : NaN;
    return { ...last, lum, single: last.lum };
  };
  const select = (d, positions, predicate) => {
    const values = [], points = [], singles = [];
    for (let k = 0; k < d.lum.length; k++) {
      if (!Number.isFinite(d.lum[k])) continue;
      const p = [positions[k * 3], positions[k * 3 + 1], positions[k * 3 + 2]];
      if (!predicate(p)) continue;
      values.push(d.lum[k]);
      singles.push(d.single[k]);
      points.push(p);
    }
    return { values, points, singles };
  };
  const subsample = (points, maximum = 1024) => points.length <= maximum ? points : points.filter((_, i) => i % Math.ceil(points.length / maximum) === 0);

  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const floorMat = matte(FLOOR_ALBEDO), wallMat = matte(WALL_ALBEDO);
    const floorBox = { min: [-20, -0.2, -20], max: [20, 0, 20], albedo: FLOOR_ALBEDO };
    const onFloor = (p) => Math.abs(p[1]) < 0.03;

    // ---- 0. Calibration: open floor under the uniform sky (reference E/pi = 1).
    let scene = await open("calibration", [boxMesh(geometry, floorMat, floorBox.min, floorBox.max)], [0, 4, 4], [0, 0, 0]);
    let d = await sampleD(scene);
    let positions = texelPositions(d, camera);
    const calibrationSel = select(d, positions, (p) => onFloor(p) && Math.hypot(p[0], p[2]) < 4);
    const calibration = stats(calibrationSel.values);
    const floorDepthError = stats(select(d, positions, () => true).points.map((p) => Math.abs(p[1]))).mean;
    if (!(calibration.n > 10000)) {
      const sup = [];
      for (let q = 0; q < d.lum.length; q++) if (Number.isFinite(d.lum[q])) sup.push(q);
      const pick = [0, 0.25, 0.5, 0.75, 0.999].map((f) => sup[Math.floor(f * (sup.length - 1))]).filter((q) => q !== undefined);
      throw new Error(`calibration floor visible: supported ${sup.length}/${d.lum.length} size ${d.width}x${d.height}; samples ` +
        JSON.stringify(pick.map((q) => ({ q, lum: d.lum[q], depth: d.depth[q], p: Array.from(positions.slice(q * 3, q * 3 + 3)).map((v) => +v.toFixed(3)) }))) +
        ` cam ${JSON.stringify(Array.from(camera.worldMatrix).map((v) => +v.toFixed(3)))} fov ${camera.fovRadians}`);
    }
    assert.ok(floorDepthError < 0.05, `D depth reconstructs the floor plane (${floorDepthError})`);
    const k = calibration.mean;
    assert.ok(k > 0.7 && k < 1.3, `open sky E/pi close to L = 1 (${k})`);
    const result = {
      scope: "GI quality acceptance (design §7.9.3): production Renderer, performance profile, 1080p, uniform sky L = 1, sun off",
      reference: "independent CPU path tracer over the same analytic boxes at the measured texel positions; values are E/pi normalised by the measured open-sky calibration",
      calibration: { openSkyEoverPi: round(k), spatialCv: round(calibration.std / calibration.mean), texels: calibration.n, floorDepthError: round(floorDepthError) },
      thinWall: [],
      sealedRoom: [],
      mask: [],
      motion: null
    };

    // ---- 1. Thin wall in the open: floor contact occlusion on both sides.
    const bins = [[0, 0.1], [0.1, 0.2], [0.2, 0.4], [0.4, 0.8], [0.8, 1.6], [1.6, 3.2]];
    for (const t of SECTIONS.has("wall") ? [0.4, 0.2, 0.1, 0.05] : []) {
      const wall = { min: [-t / 2, 0, -3], max: [t / 2, 2.5, 3], albedo: WALL_ALBEDO };
      scene = await open(`wall-${t}`, [boxMesh(geometry, floorMat, floorBox.min, floorBox.max), boxMesh(geometry, wallMat, wall.min, wall.max)],
        [-2.6, 4.5, 2.2], [-0.8, 0, 0]);
      const rows = [];
      for (const side of [-1, 1]) {
        // Each side from its own elevated viewpoint so the wall base is visible.
        if (side > 0) {
          place([2.6, 4.5, 2.2], [0.8, 0, 0]);
          for (let i = 0; i < 64; i++) await frame(scene);
        }
        d = await sampleD(scene);
        positions = texelPositions(d, camera);
        for (const [lo, hi] of bins) {
          const sel = select(d, positions, (p) => {
            if (!onFloor(p) || Math.abs(p[2]) > 1.5) return false;
            const gap = side * p[0] - t / 2;
            return gap > lo && gap <= hi;
          });
          const measured = stats(sel.values);
          const reference = referenceAt([floorBox, wall], subsample(sel.points), 16384, 7 + rows.length);
          rows.push({ side: side < 0 ? "-x" : "+x", band: `${lo}-${hi} m`, texels: measured.n,
            measured: round(measured.mean / k), reference: round(reference),
            error: round(measured.mean / k - reference), relativeError: round((measured.mean / k - reference) / reference) });
        }
      }
      const near = rows.filter((r) => r.band === "0-0.1 m");
      result.thinWall.push({ thickness: t, rows,
        contactRatio: round(near.reduce((s, r) => s + r.measured, 0) / near.reduce((s, r) => s + r.reference, 0)),
        sideAsymmetry: round(Math.abs(near[0].measured - near[1].measured) / Math.max(1e-6, (near[0].measured + near[1].measured) / 2)),
        meanAbsRelativeError: round(rows.reduce((s, r) => s + Math.abs(r.relativeError ?? 0), 0) / rows.length) });
    }

    // ---- 2. Sealed room: any D inside is leakage (reference 0 exactly).
    for (const t of SECTIONS.has("room") ? [0.4, 0.2, 0.1, 0.05] : []) {
      const i = [1.5, 2.4, 1.5]; // interior half-extent x, height, half-extent z
      const parts = [
        [[-i[0] - t, -t, -i[2] - t], [i[0] + t, 0, i[2] + t]],
        [[-i[0] - t, i[1], -i[2] - t], [i[0] + t, i[1] + t, i[2] + t]],
        [[-i[0] - t, 0, -i[2] - t], [-i[0], i[1], i[2] + t]],
        [[i[0], 0, -i[2] - t], [i[0] + t, i[1], i[2] + t]],
        [[-i[0], 0, -i[2] - t], [i[0], i[1], -i[2]]],
        [[-i[0], 0, i[2]], [i[0], i[1], i[2] + t]]
      ];
      const meshes = [boxMesh(geometry, floorMat, [-20, -t - 0.2, -20], [20, -t, 20]), ...parts.map(([a, b]) => boxMesh(geometry, wallMat, a, b))];
      scene = await open(`room-${t}`, meshes, [-0.8, 1.3, -0.8], [1.2, 0.5, 1.4]);
      d = await sampleD(scene);
      positions = texelPositions(d, camera);
      const all = select(d, positions, () => true);
      const floorSel = select(d, positions, (p) => Math.abs(p[1]) < 0.03);
      const wallSel = select(d, positions, (p) => p[1] > 0.1 && p[1] < i[1] - 0.1);
      const sAll = stats(all.values), sFloor = stats(floorSel.values), sWall = stats(wallSel.values);
      const p99 = [...all.values].sort((a, b) => a - b)[Math.floor(all.values.length * 0.99)] ?? null;
      result.sealedRoom.push({ thickness: t, texels: sAll.n,
        leakMean: round(sAll.mean / k), leakFloor: round(sFloor.mean / k), leakWalls: round(sWall.mean / k), leakP99: round(p99 / k) });
    }

    // ---- 3. MASK canopy: stochastic alpha-tested plane over the floor.
    const maskCases = SECTIONS.has("mask")
      ? [
        { name: "opaque-front", coverage: 1, alpha: false, front: true },
        { name: "opaque-double", coverage: 1, alpha: false },
        { name: "mask-all-opaque", coverage: 1, alpha: true },
        { name: "mask-0.75", coverage: 0.75, alpha: true },
        { name: "mask-0.5", coverage: 0.5, alpha: true },
        { name: "mask-0.25", coverage: 0.25, alpha: true },
        { name: "mask-0.5-on-screen", coverage: 0.5, alpha: true, target: [0, 0.6, -1] },
        // Same canopy centred inside one voxel layer (y = 2.1) instead of on the 0.2 m boundary.
        { name: "mask-0.5-mid-voxel", coverage: 0.5, alpha: true, y: 2.1 },
        { name: "opaque-double-mid-voxel", coverage: 1, alpha: false, y: 2.1 }
      ]
      : [];
    for (const { name, coverage, alpha, target = [0, 0, 0], front = false, y = 2.0 } of maskCases) {
      const leaf = matte(0.3);
      if (!front) leaf.draw_side = DrawSide.Double;
      if (alpha) {
        const texture = await authoredTexture("base-color-srgb", (x, y, size) => {
          let h = Math.imul(x * 73856093 ^ y * 19349663 ^ size * 83492791, 0x9e3779b1) >>> 0;
          h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
          return [255, 255, 255, (h >>> 8) / 16777216 < coverage ? 255 : 0];
        }, 64);
        textures.push(texture);
        leaf.texture_albedo = texture;
        leaf.transparency_mode = TransparencyMode.AlphaTested;
        leaf.alpha_cutoff = 0.5;
      }
      const canopy = { min: [-3, y, -3], max: [3, y + 0.02, 3], albedo: 0.3, coverage };
      scene = await open(name, [boxMesh(geometry, floorMat, floorBox.min, floorBox.max), boxMesh(geometry, leaf, canopy.min, canopy.max)],
        [0, 1.6, 2.6], target);
      d = await sampleD(scene, 16);
      positions = texelPositions(d, camera);
      const sel = select(d, positions, (p) => onFloor(p) && Math.abs(p[0]) < 1 && Math.abs(p[2]) < 1);
      const measured = stats(sel.values), single = stats(sel.singles);
      const reference = referenceAt([floorBox, canopy], subsample(sel.points), 32768, 31);
      const world = await worldEvidence(renderer, scene);
      result.mask.push({ case: name, world, attempts: d.attempts, coverage, texels: measured.n, measured: round(measured.mean / k), reference: round(reference),
        relativeError: round((measured.mean / k - reference) / reference),
        spatialCvSingleFrame: round(single.std / single.mean), spatialCv16Frames: round(measured.std / measured.mean) });
    }

    // ---- 4. Rigid body: a 1 m cube moves 2 m along x; residue and recovery frames.
    if (SECTIONS.has("motion")) {
    const cube = (x) => ({ min: [x - 0.5, 0, -0.5], max: [x + 0.5, 1, 0.5], albedo: WALL_ALBEDO });
    const cubeMesh = boxMesh(geometry, wallMat, cube(-1).min, cube(-1).max);
    scene = await open("motion", [boxMesh(geometry, floorMat, floorBox.min, floorBox.max), cubeMesh], [0, 6, 3.5], [0, 0, 0], 160);
    const ring = (cx) => (p) => {
      if (!onFloor(p)) return false;
      const dx = Math.max(Math.abs(p[0] - cx) - 0.5, 0), dz = Math.max(Math.abs(p[2]) - 0.5, 0);
      return Math.hypot(dx, dz) <= 0.6;
    };
    const regionSeries = async (frames) => {
      const series = { vacated: [], occupied: [] };
      for (let f = 0; f < frames; f++) {
        await frame(scene);
        const single = await readD(renderer.device, screenOf(scene).diffuse);
        const pos = texelPositions(single, camera);
        const one = { ...single, single: single.lum };
        series.vacated.push(stats(select(one, pos, ring(-1)).values).mean / k);
        series.occupied.push(stats(select(one, pos, ring(1)).values).mean / k);
      }
      return series;
    };
    // B1: World transactions = committed World field updates (GiRenderer.updates) plus scene-lease generations.
    const transactionsBefore = worldTransactionCounters(renderer, scene);
    // Reference values of both rings before and after the move.
    d = await sampleD(scene);
    positions = texelPositions(d, camera);
    const ringA = subsample(select(d, positions, ring(-1)).points), ringB = subsample(select(d, positions, ring(1)).points);
    const refBefore = { vacated: referenceAt([floorBox, cube(-1)], ringA, 16384, 41), occupied: referenceAt([floorBox, cube(-1)], ringB, 16384, 42) };
    const refAfter = { vacated: referenceAt([floorBox, cube(1)], ringA, 16384, 43), occupied: referenceAt([floorBox, cube(1)], ringB, 16384, 44) };
    const before = { vacated: stats(select(d, positions, ring(-1)).values).mean / k, occupied: stats(select(d, positions, ring(1)).values).mean / k };
    cubeMesh.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0.5, 0, 1]);
    const series = await regionSeries(150);
    const transactionsAfter = worldTransactionCounters(renderer, scene);
    const analyse = (values, startValue, referenceAfterMove) => {
      const tail = values.slice(-24);
      const converged = tail.reduce((s, v) => s + v, 0) / tail.length;
      const noise = Math.sqrt(tail.reduce((s, v) => s + (v - converged) ** 2, 0) / tail.length);
      const band = Math.max(0.05 * Math.abs(converged), 2 * noise);
      let recovery = null;
      for (let f = values.length - 1; f >= 0; f--) {
        if (Math.abs(values[f] - converged) > band) { recovery = f + 1; break; }
        recovery = 0;
      }
      const step = converged - startValue;
      const half = values.findIndex((v) => Math.abs(v - startValue) >= 0.5 * Math.abs(step));
      const ninety = values.findIndex((v) => Math.abs(v - startValue) >= 0.9 * Math.abs(step));
      return { start: round(startValue), converged: round(converged), referenceAfterMove: round(referenceAfterMove),
        convergedRelativeError: round((converged - referenceAfterMove) / referenceAfterMove),
        frame1Residue: round((values[0] - converged) / step), noise: round(noise), band: round(band),
        framesTo50: half, framesTo90: ninety, recoveryFrames: recovery,
        series: values.filter((_, i) => i < 16 || i % 8 === 0).map((v) => round(v, 3)) };
    };
    result.motion = {
      move: "1 m cube at x = -1 moves to x = +1 in one frame; rings are floor within 0.6 m of each footprint",
      idleRefreshFrames: 30,
      worldTransactions: (transactionsAfter.worldUpdates - transactionsBefore.worldUpdates)
        + (transactionsAfter.leaseGeneration - transactionsBefore.leaseGeneration),
      worldUpdates: transactionsAfter.worldUpdates - transactionsBefore.worldUpdates,
      leaseGenerations: transactionsAfter.leaseGeneration - transactionsBefore.leaseGeneration,
      beforeMove: { vacated: round(before.vacated), vacatedReference: round(refBefore.vacated), occupied: round(before.occupied), occupiedReference: round(refBefore.occupied) },
      vacated: analyse(series.vacated, before.vacated, refAfter.vacated),
      occupied: analyse(series.occupied, before.occupied, refAfter.occupied)
    };
    }

    console.log("GI_QUALITY_RESULT " + JSON.stringify(result));
    assert.deepEqual(errors, []);
    for (const row of result.thinWall) assert.ok(row.rows.every((r) => r.texels > 50 && Number.isFinite(r.measured)), `wall ${row.thickness} bins measured`);
    for (const row of result.sealedRoom) assert.ok(row.texels > 10000 && Number.isFinite(row.leakMean), `room ${row.thickness} measured`);
    if (result.sealedRoom.length) assert.ok(result.sealedRoom[0].leakMean < 0.15, `0.4 m sealed room leaks < 15% of the open sky (${result.sealedRoom[0].leakMean})`);
    for (const row of result.mask) assert.ok(row.texels > 5000 && Number.isFinite(row.measured), `mask ${row.case} measured`);
    for (const row of result.mask.filter((r) => r.case.startsWith("opaque"))) {
      assert.ok(row.measured < 0.6, `off-screen opaque canopy occludes the sky through the GI world (${row.case}: ${row.measured})`);
    }
    // A GI that silently falls back to the environment reports live but builds nothing.
    for (const [label, entry] of Object.entries(timings)) {
      // B1: no SDF bricks; "built" = a published scene lease and committed World field updates.
      assert.ok(entry.world && entry.world.lookup.pending === 0
        && entry.world.prepare.leaseGeneration > 0 && entry.world.prepare.worldUpdates > 0,
        `${label}: GI world traced from a published scene lease (${JSON.stringify(entry.world?.prepare)})`);
    }
    // B1: a moved instance makes the scene lease stale (new generation, new epoch) and the World field re-traces.
    if (result.motion) {
      assert.ok(result.motion.leaseGenerations > 0 && result.motion.worldUpdates > 0,
        `moving the instance recomposes the GI world (${result.motion.leaseGenerations} lease generations, ${result.motion.worldUpdates} World updates)`);
    }
    for (const region of result.motion ? [result.motion.vacated, result.motion.occupied] : []) {
      assert.ok(region.recoveryFrames !== null && region.recoveryFrames < 120, `motion recovers within 120 frames (${region.recoveryFrames})`);
    }
    result.timings = timings;
    result.evidence = renderer.globalIlluminationEvidence(scene);
    return result;
  } finally {
    try {
      if (active) await renderer.releaseScene(active);
    } catch (error) {
      console.warn("GI quality teardown", String(error?.stack ?? error));
    }
    for (const texture of textures) releaseFixtureTexture(texture);
    renderer.destroy();
  }
}
