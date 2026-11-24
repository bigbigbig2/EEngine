// Shared helpers for GI effect oracles: an independent RGB CPU path tracer over
// analytic boxes (sky + directional sun with next-event estimation), D/world/ray
// readbacks of the production GI, and small scene builders. The tracer shares no
// code with the engine; it only mirrors the lighting definitions:
//   D = E/pi of indirect light (sky + bounces), receiver direct sun excluded.
import { Mesh } from "../../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../../.test-dist/core/Color.js";
import { TextureImage, Texture } from "../../../.test-dist/texture/Texture.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../../.test-dist/render/gi/v3/GiV3Abi.js";
import { giRingCoord } from "../../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";
import { GI_SCREEN_RAY_CLASS } from "../../../.test-dist/shaders/gi_screen.js";
import { readWords } from "./gi-world-synthetic.mjs";

export const luminance = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const rgb = (v) => (Array.isArray(v) ? v : [v, v, v]);

// ------------------------------------------------------------ CPU reference
export function rng(seed) {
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
  return { t: t0, normal };
}

function closest(boxes, o, d) {
  let best = null;
  for (const box of boxes) {
    const hit = intersect(box, o, d);
    if (hit && (!best || hit.t < best.hit.t)) best = { box, hit };
  }
  return best;
}

export function cosineSample(n, random) {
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

/** Radiance arriving along (o, d): sky on miss; at every hit the sun term
 * rho/pi * E * cos * V plus a cosine-sampled continuation (16 bounces). */
function incident(boxes, o, d, random, light) {
  const out = [0, 0, 0];
  let throughput = [1, 1, 1];
  for (let bounce = 0; bounce < 16; bounce++) {
    const best = closest(boxes, o, d);
    if (!best) {
      for (let c = 0; c < 3; c++) out[c] += throughput[c] * light.sky[c];
      return out;
    }
    const p = o.map((v, a) => v + d[a] * best.hit.t);
    const n = best.hit.normal;
    const albedo = rgb(best.box.albedo);
    const lifted = p.map((v, a) => v + n[a] * 1e-4);
    if (light.sun) {
      const l = light.sun.direction;
      const cosine = n[0] * l[0] + n[1] * l[1] + n[2] * l[2];
      if (cosine > 0 && !closest(boxes, lifted, l)) {
        for (let c = 0; c < 3; c++) out[c] += throughput[c] * (albedo[c] / Math.PI) * light.sun.irradiance[c] * cosine;
      }
    }
    throughput = throughput.map((v, c) => v * albedo[c]);
    if (Math.max(...throughput) < 1e-4) return out;
    o = lifted;
    d = cosineSample(n, random);
  }
  return out;
}

/** Mean indirect E/pi (rgb) over receiver points with a common normal. */
export function referenceAt(boxes, points, normal, light, samples = 32768, seed = 1) {
  if (points.length === 0) return null;
  const random = rng(seed);
  const full = { sky: rgb(light.sky ?? 0), sun: light.sun ? { direction: light.sun.direction, irradiance: rgb(light.sun.irradiance) } : null };
  const perPoint = Math.max(1, Math.ceil(samples / points.length));
  const sum = [0, 0, 0];
  let count = 0;
  for (const p of points) {
    const o = p.map((v, a) => v + normal[a] * 1e-4);
    for (let s = 0; s < perPoint; s++) {
      const value = incident(boxes, o, cosineSample(normal, random), random, full);
      for (let c = 0; c < 3; c++) sum[c] += value[c];
      count++;
    }
  }
  return sum.map((v) => v / count);
}

// ------------------------------------------------------------ GPU readbacks
function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

/** D texture (rgba16float): rgb linear E/pi, a = view depth (0 = unsupported). */
export async function readD(device, texture) {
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
  const n = texture.width * texture.height;
  const color = new Float32Array(n * 3).fill(NaN);
  const depth = new Float32Array(n);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      const a = decodeHalf(halves[at + 3]);
      depth[k] = a;
      if (a > 0) for (let c = 0; c < 3; c++) color[k * 3 + c] = decodeHalf(halves[at + c]);
    }
  }
  return { width: texture.width, height: texture.height, color, depth };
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

/** World position of every supported D texel, mirroring gi_screen (pixel =
 * texel << shift, uv = (pixel + 0.5) / size, D.a = dot(p - eye, forward)). */
export function texelPositions(d, camera, width, height) {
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
  const shift = Math.round(Math.log2(width / d.width));
  const out = new Float32Array(d.width * d.height * 3).fill(NaN);
  for (let y = 0; y < d.height; y++) {
    for (let x = 0; x < d.width; x++) {
      const k = y * d.width + x, a = d.depth[k];
      if (!(a > 0)) continue;
      const near = unproject(((x << shift) + 0.5) / width, ((y << shift) + 0.5) / height, 1);
      const dir = near.map((v, c) => v - eye[c]);
      const along = dir[0] * forward[0] + dir[1] * forward[1] + dir[2] * forward[2];
      for (let c = 0; c < 3; c++) out[k * 3 + c] = eye[c] + (dir[c] * a) / along;
    }
  }
  return out;
}

/** Composed clipmap rows (P2-3): rows holding the brick their window holds (`composed`)
 * or not yet (`pending`, also reported as `unknown`), read back from the GPU rows. */
export async function worldEvidence(renderer, scene) {
  const world = renderer.worldStates.get(scene)?.gi?.worldOwner;
  const clipmap = world?.world;
  const origins = world?.origins;
  if (!clipmap || !origins) return null;
  const rows = new Int32Array((await readWords(renderer.device, clipmap.rows, 0, clipmap.rows.size)).buffer);
  const lookup = { composed: 0, pending: 0, unknown: 0 };
  for (let row = 0; row < clipmap.ringCount; row++) {
    const { coord } = giRingCoord(row, origins, clipmap.settings.logicalBricksPerAxis);
    const held = rows[row * 4 + 3] === STORE.rowState.composed &&
      rows[row * 4] === coord[0] && rows[row * 4 + 1] === coord[1] && rows[row * 4 + 2] === coord[2];
    lookup[held ? "composed" : "pending"]++;
  }
  lookup.unknown = lookup.pending;
  return { lookup, prepare: world.prepareEvidence, sdf: world.sdfWorld?.evidence() ?? null };
}

const RAY_NAMES = Object.fromEntries(Object.entries(GI_SCREEN_RAY_CLASS).map(([k, v]) => [v, k]));

/** Screen-probe rays of the last frame grouped by source class. */
export async function rayClasses(device, screen) {
  const buffer = screen.diagnosticResources.rays;
  const staging = device.createBuffer({ size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const f = new Float32Array(staging.getMappedRange().slice(0));
  staging.unmap();
  staging.destroy();
  const classes = {};
  let traced = 0;
  for (let i = 0; i < f.length / 4; i++) {
    const w = Math.round(f[i * 4 + 3]);
    if (w <= 0) continue;
    traced++;
    const name = RAY_NAMES[w] ?? `class${w}`;
    const entry = (classes[name] ??= { count: 0, rgb: [0, 0, 0] });
    entry.count++;
    for (let c = 0; c < 3; c++) entry.rgb[c] += f[i * 4 + c];
  }
  let energy = 0;
  for (const entry of Object.values(classes)) energy += luminance(entry.rgb);
  for (const entry of Object.values(classes)) {
    entry.fraction = entry.count / Math.max(1, traced);
    entry.energyShare = luminance(entry.rgb) / Math.max(1e-12, energy);
    entry.meanRgb = entry.rgb.map((v) => v / entry.count);
    delete entry.rgb;
  }
  return { traced, classes };
}

// ------------------------------------------------------------ scene helpers
export function boxMesh(geometry, material, min, max) {
  const s = [0, 1, 2].map((a) => max[a] - min[a]), c = [0, 1, 2].map((a) => (max[a] + min[a]) / 2);
  return Mesh.from(geometry, material, [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, c[0], c[1], c[2], 1]);
}

export function matte(albedo) {
  const [r, g, b] = rgb(albedo);
  const material = new StandardMaterial();
  material.roughness_factor = 1;
  material.metallic_factor = 0;
  material.diffuse_color = new Color(r, g, b, 1);
  return material;
}

/** Constant authored environment of linear radiance `value` (rgb). */
export function constantEnvironment(value) {
  const [r, g, b] = rgb(value);
  const image = new TextureImage();
  image.width = image.height = 7;
  image.depth = 1;
  image.data_type = "float32";
  image.color_space = 2;
  const data = new Float32Array(7 * 7 * 4);
  for (let i = 0; i < 49; i++) data.set([r, g, b, 1], i * 4);
  image.source = data.buffer;
  return Texture.from(image);
}

/** Mean rgb of D over the texels whose world position satisfies `predicate`. */
export function region(d, positions, predicate, maximumPoints = 768) {
  const sum = [0, 0, 0], points = [];
  let n = 0;
  for (let k = 0; k < d.depth.length; k++) {
    if (!(d.depth[k] > 0)) continue;
    const p = [positions[k * 3], positions[k * 3 + 1], positions[k * 3 + 2]];
    if (!predicate(p)) continue;
    for (let c = 0; c < 3; c++) sum[c] += d.color[k * 3 + c];
    points.push(p);
    n++;
  }
  const step = Math.max(1, Math.ceil(points.length / maximumPoints));
  return { texels: n, rgb: n ? sum.map((v) => v / n) : null, points: points.filter((_, i) => i % step === 0) };
}

/** Tone-mapped D as a PNG data URL (unsupported texels magenta). */
export async function dPreview(d, scale) {
  const canvas = new OffscreenCanvas(d.width, d.height);
  const context = canvas.getContext("2d");
  const image = context.createImageData(d.width, d.height);
  const encode = (v) => {
    const x = Math.max(0, v * scale);
    const t = x / (1 + x);
    const s = t <= 0.0031308 ? 12.92 * t : 1.055 * t ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, s) * 255);
  };
  for (let k = 0; k < d.depth.length; k++) {
    const supported = d.depth[k] > 0;
    image.data.set(supported ? [encode(d.color[k * 3]), encode(d.color[k * 3 + 1]), encode(d.color[k * 3 + 2]), 255] : [255, 0, 255, 255], k * 4);
  }
  context.putImageData(image, 0, 0);
  return blobToDataUrl(await canvas.convertToBlob({ type: "image/png" }));
}

/** Presented frame of a WebGPU OffscreenCanvas, downscaled, as a PNG data URL. */
export async function framePreview(canvas, width = 960, height = 540) {
  const bitmap = await createImageBitmap(await canvas.convertToBlob({ type: "image/png" }));
  const small = new OffscreenCanvas(width, height);
  small.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  return blobToDataUrl(await small.convertToBlob({ type: "image/png" }));
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}
