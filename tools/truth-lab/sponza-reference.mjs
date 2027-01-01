// Sponza GI reference (W6 experiment 1, CPU half).
//
//   node tools/truth-lab/sponza-reference.mjs [--paths=512] [--bounces=6]
//
// Inputs: preserved historical .local/audit/sponza-ref/ source data; former GPU exporter retired.
//   materials.json  linear base colour x factor and MASK coverage (64x64 per material)
//   engine.json     sample points (world position, depth normal), engine D at 96 and
//                   400 frames, GI environment radiance table and sun irradiance
// Geometry is the source glTF (examples/integrated/sponza/assets/source), traced
// with a binned-SAH BVH in worker threads. The light inputs are the engine's own
// (same WGSL), so the comparison isolates transport: occlusion, bounces, albedo.
// Output: E/pi (the D convention: indirect + sky, no direct sun) per sample,
// split by bounce, and an engine / reference table per pose and region.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import os from "node:os";

const root = resolve(import.meta.dirname, "../..");
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const SCENE = option("scene", "sponza");
const MODELS = {
  sponza: "examples/integrated/sponza/assets/source/Sponza.gltf",
  dungeon: "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb"
};
const cache = resolve(root, `.local/audit/${SCENE}-ref`);
const PATHS = Number(option("paths", "512"));
const BOUNCES = Number(option("bounces", "6"));
const EPS = 0.002;
const LEAF = 4;

// ------------------------------------------------------------------ geometry
function trs(t, r, s) {
  const [x, y, z, w] = r;
  const m = [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0],
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1],
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2]
  ];
  return (p) => [
    m[0] * p[0] + m[3] * p[1] + m[6] * p[2] + t[0],
    m[1] * p[0] + m[4] * p[1] + m[7] * p[2] + t[1],
    m[2] * p[0] + m[5] * p[1] + m[8] * p[2] + t[2]
  ];
}

const mul = (a, b) => {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};
const trsMatrix = (t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) => {
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1
  ];
};

async function loadSponza() {
  const file = resolve(root, MODELS[SCENE]);
  let gltf, bin;
  if (file.toLowerCase().endsWith(".glb")) {
    const glb = await readFile(file);
    const jsonLength = glb.readUInt32LE(12);
    gltf = JSON.parse(glb.subarray(20, 20 + jsonLength).toString("utf8"));
    const binStart = 20 + jsonLength;
    bin = glb.subarray(binStart + 8, binStart + 8 + glb.readUInt32LE(binStart));
  } else {
    gltf = JSON.parse(await readFile(file, "utf8"));
    bin = await readFile(resolve(file, "..", gltf.buffers[0].uri));
  }
  const read = (index) => {
    const a = gltf.accessors[index];
    const view = gltf.bufferViews[a.bufferView];
    const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
    const size = { 5126: 4, 5125: 4, 5123: 2, 5121: 1 }[a.componentType];
    const stride = view.byteStride ?? components * size;
    const start = bin.byteOffset + (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const dv = new DataView(bin.buffer);
    const out = new Float64Array(a.count * components);
    for (let i = 0; i < a.count; i++) {
      for (let c = 0; c < components; c++) {
        const o = start + i * stride + c * size;
        out[i * components + c] = a.componentType === 5126 ? dv.getFloat32(o, true)
          : a.componentType === 5125 ? dv.getUint32(o, true) : a.componentType === 5123 ? dv.getUint16(o, true) : dv.getUint8(o);
      }
    }
    return out;
  };
  const tris = [];
  const visit = (index, parent) => {
    const node = gltf.nodes[index];
    const local = node.matrix ?? trsMatrix(node.translation, node.rotation, node.scale);
    const world = mul(parent, local);
    if (node.mesh !== undefined) {
      const apply = (p) => [0, 1, 2].map((r) => world[r] * p[0] + world[4 + r] * p[1] + world[8 + r] * p[2] + world[12 + r]);
      for (const primitive of gltf.meshes[node.mesh].primitives) {
        if ((primitive.mode ?? 4) !== 4) continue;
        const pos = read(primitive.attributes.POSITION);
        const uv = primitive.attributes.TEXCOORD_0 !== undefined ? read(primitive.attributes.TEXCOORD_0) : null;
        const idx = primitive.indices !== undefined ? read(primitive.indices) : Float64Array.from({ length: pos.length / 3 }, (_, i) => i);
        const v = [];
        for (let i = 0; i < pos.length / 3; i++) v.push(apply([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]));
        for (let k = 0; k < idx.length; k += 3) {
          const [a, b, c] = [idx[k], idx[k + 1], idx[k + 2]];
          tris.push({ v: [v[a], v[b], v[c]], uv: uv ? [[uv[a * 2], uv[a * 2 + 1]], [uv[b * 2], uv[b * 2 + 1]], [uv[c * 2], uv[c * 2 + 1]]] : null,
            material: primitive.material ?? 0 });
        }
      }
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const index of gltf.scenes[gltf.scene ?? 0].nodes) visit(index, identity);
  return tris;
}

// Binned SAH over centroids (16 bins, all three axes). Nodes: bounds[6], info[2]
// = (left child | first triangle, count); count > 0 marks a leaf.
function buildBvh(tris) {
  const n = tris.length;
  const cmin = new Float64Array(n * 3), cmax = new Float64Array(n * 3), cen = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) {
      const v = tris[i].v;
      const lo = Math.min(v[0][a], v[1][a], v[2][a]), hi = Math.max(v[0][a], v[1][a], v[2][a]);
      cmin[i * 3 + a] = lo; cmax[i * 3 + a] = hi; cen[i * 3 + a] = (lo + hi) / 2;
    }
  }
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const bounds = [], info = [];
  const area = (b) => { const x = b[3] - b[0], y = b[4] - b[1], z = b[5] - b[2]; return x > 0 ? 2 * (x * y + y * z + z * x) : 0; };
  const BINS = 16;
  const stack = [[0, n, 0]];
  bounds.push(0, 0, 0, 0, 0, 0); info.push(0, 0);
  while (stack.length) {
    const [start, end, node] = stack.pop();
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const cbox = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let k = start; k < end; k++) {
      const i = order[k];
      for (let a = 0; a < 3; a++) {
        box[a] = Math.min(box[a], cmin[i * 3 + a]); box[a + 3] = Math.max(box[a + 3], cmax[i * 3 + a]);
        cbox[a] = Math.min(cbox[a], cen[i * 3 + a]); cbox[a + 3] = Math.max(cbox[a + 3], cen[i * 3 + a]);
      }
    }
    for (let a = 0; a < 6; a++) bounds[node * 6 + a] = box[a];
    const count = end - start;
    let best = null;
    if (count > LEAF) {
      for (let axis = 0; axis < 3; axis++) {
        const lo = cbox[axis], extent = cbox[axis + 3] - lo;
        if (!(extent > 1e-9)) continue;
        const bc = new Int32Array(BINS), bb = Array.from({ length: BINS }, () => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
        for (let k = start; k < end; k++) {
          const i = order[k];
          const b = Math.min(BINS - 1, Math.floor(((cen[i * 3 + axis] - lo) / extent) * BINS));
          bc[b]++;
          for (let a = 0; a < 3; a++) { bb[b][a] = Math.min(bb[b][a], cmin[i * 3 + a]); bb[b][a + 3] = Math.max(bb[b][a + 3], cmax[i * 3 + a]); }
        }
        const leftArea = new Float64Array(BINS), leftCount = new Int32Array(BINS);
        let acc = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c = 0;
        for (let b = 0; b < BINS; b++) {
          for (let a = 0; a < 3; a++) { acc[a] = Math.min(acc[a], bb[b][a]); acc[a + 3] = Math.max(acc[a + 3], bb[b][a + 3]); }
          c += bc[b]; leftArea[b] = area(acc); leftCount[b] = c;
        }
        acc = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]; c = 0;
        for (let b = BINS - 1; b > 0; b--) {
          for (let a = 0; a < 3; a++) { acc[a] = Math.min(acc[a], bb[b][a]); acc[a + 3] = Math.max(acc[a + 3], bb[b][a + 3]); }
          c += bc[b];
          const cost = leftArea[b - 1] * leftCount[b - 1] + area(acc) * c;
          if (leftCount[b - 1] > 0 && c > 0 && (best === null || cost < best.cost)) best = { cost, axis, split: lo + (extent * b) / BINS };
        }
      }
    }
    if (best === null || best.cost >= area(box) * count) {
      info[node * 2] = start; info[node * 2 + 1] = count;
      continue;
    }
    let mid = start;
    for (let k = start; k < end; k++) {
      if (cen[order[k] * 3 + best.axis] < best.split) { const t = order[k]; order[k] = order[mid]; order[mid] = t; mid++; }
    }
    if (mid === start || mid === end) { info[node * 2] = start; info[node * 2 + 1] = count; continue; }
    const left = bounds.length / 6;
    bounds.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0); info.push(0, 0, 0, 0);
    info[node * 2] = left; info[node * 2 + 1] = 0;
    stack.push([start, mid, left], [mid, end, left + 1]);
  }
  return { bounds: Float32Array.from(bounds), info: Int32Array.from(info), order };
}

function shared(Type, length) {
  return new Type(new SharedArrayBuffer(length * Type.BYTES_PER_ELEMENT));
}

// ------------------------------------------------------------------ worker
function worker() {
  const { tri, uv, mat, bounds, info, matData, matMeta, sky, thetaBins, phiBins, sunE, sunDir, jobs, paths, bounces, seedBase } = workerData;
  const TEX = 64;
  let state = 1;
  const random = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
  const stack = new Int32Array(128);
  const hit = { t: 0, tri: -1, b1: 0, b2: 0 };
  const coverage = (m, u, v) => {
    const meta = matMeta[m];
    if (!meta.masked || meta.offset < 0) return 1;
    const x = Math.floor((u - Math.floor(u)) * TEX) % TEX, y = Math.floor((v - Math.floor(v)) * TEX) % TEX;
    return matData[meta.offset + (y * TEX + x) * 4 + 3];
  };
  const triUv = (t, b1, b2) => {
    const o = t * 6, b0 = 1 - b1 - b2;
    return [uv[o] * b0 + uv[o + 2] * b1 + uv[o + 4] * b2, uv[o + 1] * b0 + uv[o + 3] * b1 + uv[o + 5] * b2];
  };
  // Closest hit (any = true: first opaque hit). MASK triangles pass with 1 - coverage.
  function trace(ox, oy, oz, dx, dy, dz, tmax, any) {
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    let sp = 0;
    stack[sp++] = 0;
    hit.t = tmax; hit.tri = -1;
    while (sp > 0) {
      const node = stack[--sp];
      const b = node * 6;
      let t0 = (bounds[b] - ox) * ix, t1 = (bounds[b + 3] - ox) * ix;
      let tmin = Math.min(t0, t1), tfar = Math.max(t0, t1);
      t0 = (bounds[b + 1] - oy) * iy; t1 = (bounds[b + 4] - oy) * iy;
      tmin = Math.max(tmin, Math.min(t0, t1)); tfar = Math.min(tfar, Math.max(t0, t1));
      t0 = (bounds[b + 2] - oz) * iz; t1 = (bounds[b + 5] - oz) * iz;
      tmin = Math.max(tmin, Math.min(t0, t1)); tfar = Math.min(tfar, Math.max(t0, t1));
      if (tfar < Math.max(tmin, 0) || tmin > hit.t) continue;
      const count = info[node * 2 + 1];
      if (count === 0) {
        stack[sp++] = info[node * 2]; stack[sp++] = info[node * 2] + 1;
        continue;
      }
      const first = info[node * 2];
      for (let t = first; t < first + count; t++) {
        const o = t * 9;
        const e1x = tri[o + 3], e1y = tri[o + 4], e1z = tri[o + 5], e2x = tri[o + 6], e2y = tri[o + 7], e2z = tri[o + 8];
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-12) continue;
        const inv = 1 / det;
        const sx = ox - tri[o], sy = oy - tri[o + 1], sz = oz - tri[o + 2];
        const b1 = (sx * px + sy * py + sz * pz) * inv;
        if (b1 < 0 || b1 > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const b2 = (dx * qx + dy * qy + dz * qz) * inv;
        if (b2 < 0 || b1 + b2 > 1) continue;
        const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (d <= 1e-5 || d >= hit.t) continue;
        const m = mat[t];
        if (matMeta[m].masked) {
          const [u, v] = triUv(t, b1, b2);
          if (random() >= coverage(m, u, v)) continue;
        }
        hit.t = d; hit.tri = t; hit.b1 = b1; hit.b2 = b2;
        if (any) return true;
      }
    }
    return hit.tri >= 0;
  }
  const skyAt = (dx, dy, dz) => {
    const t = Math.min(thetaBins - 1, Math.max(0, Math.floor(((1 - dy) / 2) * thetaBins)));
    let phi = Math.atan2(dz, dx); if (phi < 0) phi += 2 * Math.PI;
    const p = Math.min(phiBins - 1, Math.floor((phi / (2 * Math.PI)) * phiBins));
    const k = (t * phiBins + p) * 3;
    return [sky[k], sky[k + 1], sky[k + 2]];
  };
  const albedoAt = (t) => {
    const m = mat[t], meta = matMeta[m];
    if (meta.offset < 0) return meta.factor;
    const [u, v] = triUv(t, hit.b1, hit.b2);
    const x = Math.floor((u - Math.floor(u)) * TEX) % TEX, y = Math.floor((v - Math.floor(v)) * TEX) % TEX;
    const o = meta.offset + (y * TEX + x) * 4;
    return [matData[o] * meta.factor[0], matData[o + 1] * meta.factor[1], matData[o + 2] * meta.factor[2]];
  };
  const cosine = (n) => {
    const u1 = random(), u2 = random();
    const r = Math.sqrt(u1), phi = 2 * Math.PI * u2;
    const s = n[2] >= 0 ? 1 : -1, a = -1 / (s + n[2]), b = n[0] * n[1] * a;
    const t = [1 + s * n[0] * n[0] * a, s * b, -s * n[0]], bt = [b, s + n[1] * n[1] * a, -n[1]];
    const x = r * Math.cos(phi), y = r * Math.sin(phi), z = Math.sqrt(Math.max(0, 1 - u1));
    return [t[0] * x + bt[0] * y + n[0] * z, t[1] * x + bt[1] * y + n[1] * z, t[2] * x + bt[2] * y + n[2] * z];
  };
  // --rays (GI world V4 M5): first-hit visibility of given rays (origin, direction),
  // MASK triangles passing with 1 - coverage like the paths above.
  if (workerData.rayList) {
    const r = workerData.rayList, h = workerData.hits;
    state = (0x2545f491 ^ workerData.rayFirst) >>> 0 || 1;
    for (let i = workerData.rayFirst; i < workerData.rayEnd; i++) {
      const o = i * 6;
      h[i] = trace(r[o], r[o + 1], r[o + 2], r[o + 3], r[o + 4], r[o + 5], 1e3, true) ? 1 : 0;
    }
    parentPort.postMessage(0);
    return;
  }
  const results = [];
  for (const job of jobs) {
    state = (seedBase + job.id * 2654435761) >>> 0 || 1;
    // buckets: [sky0, sun_1..sun_B, sky_1..sky_B] rgb
    const acc = new Float64Array(3 * (1 + 2 * bounces));
    const n0 = job.n;
    // Receiver sun visibility (classification only; D excludes direct sun).
    const sunVisible = n0[0] * sunDir[0] + n0[1] * sunDir[1] + n0[2] * sunDir[2] > 0 &&
      !trace(job.p[0] + n0[0] * EPS, job.p[1] + n0[1] * EPS, job.p[2] + n0[2] * EPS, sunDir[0], sunDir[1], sunDir[2], 1e3, true);
    // Alignment: camera ray to the sample must hit within a few cm of it.
    let alignment = null;
    if (job.camera) {
      const v = [job.p[0] - job.camera[0], job.p[1] - job.camera[1], job.p[2] - job.camera[2]];
      const l = Math.hypot(...v);
      alignment = trace(job.camera[0], job.camera[1], job.camera[2], v[0] / l, v[1] / l, v[2] / l, 1e3, false) ? hit.t - l : null;
    }
    for (let path = 0; path < paths; path++) {
      let o = [job.p[0] + n0[0] * EPS, job.p[1] + n0[1] * EPS, job.p[2] + n0[2] * EPS];
      let n = n0;
      let tr = [1, 1, 1];
      for (let b = 0; b < bounces; b++) {
        const d = cosine(n);
        if (!trace(o[0], o[1], o[2], d[0], d[1], d[2], 1e3, false)) {
          const s = skyAt(d[0], d[1], d[2]);
          const slot = b === 0 ? 0 : 1 + bounces + (b - 1);
          for (let c = 0; c < 3; c++) acc[slot * 3 + c] += tr[c] * s[c];
          break;
        }
        const t = hit.tri, ot = t * 9;
        let ng = [tri[ot + 4] * tri[ot + 8] - tri[ot + 5] * tri[ot + 7], tri[ot + 5] * tri[ot + 6] - tri[ot + 3] * tri[ot + 8], tri[ot + 3] * tri[ot + 7] - tri[ot + 4] * tri[ot + 6]];
        const l = Math.hypot(...ng);
        ng = ng.map((x) => x / l);
        if (ng[0] * d[0] + ng[1] * d[1] + ng[2] * d[2] > 0) ng = ng.map((x) => -x);
        const albedo = albedoAt(t);
        const y = [o[0] + d[0] * hit.t + ng[0] * EPS, o[1] + d[1] * hit.t + ng[1] * EPS, o[2] + d[2] * hit.t + ng[2] * EPS];
        const ns = ng[0] * sunDir[0] + ng[1] * sunDir[1] + ng[2] * sunDir[2];
        if (ns > 0 && !trace(y[0], y[1], y[2], sunDir[0], sunDir[1], sunDir[2], 1e3, true)) {
          for (let c = 0; c < 3; c++) acc[(1 + b) * 3 + c] += tr[c] * albedo[c] * sunE[c] * ns / Math.PI;
        }
        for (let c = 0; c < 3; c++) tr[c] *= albedo[c];
        if (b >= 2) {
          const q = Math.min(0.95, Math.max(tr[0], tr[1], tr[2]));
          if (random() >= q) break;
          for (let c = 0; c < 3; c++) tr[c] /= q;
        }
        o = y;
        n = ng;
      }
    }
    for (let k = 0; k < acc.length; k++) acc[k] /= paths;
    results.push({ id: job.id, acc: Array.from(acc), sunVisible, alignment });
  }
  parentPort.postMessage(results);
}

// ------------------------------------------------------------------ main
async function main() {
  const t0 = Date.now();
  const tris = await loadSponza();
  const t1 = Date.now();
  const bvh = buildBvh(tris);
  const t2 = Date.now();
  const T = tris.length;
  const tri = shared(Float32Array, T * 9), uvs = shared(Float32Array, T * 6), mat = shared(Uint16Array, T);
  for (let k = 0; k < T; k++) {
    const s = tris[bvh.order[k]];
    const [a, b, c] = s.v;
    tri.set([a[0], a[1], a[2], b[0] - a[0], b[1] - a[1], b[2] - a[2], c[0] - a[0], c[1] - a[1], c[2] - a[2]], k * 9);
    if (s.uv) uvs.set([s.uv[0][0], s.uv[0][1], s.uv[1][0], s.uv[1][1], s.uv[2][0], s.uv[2][1]], k * 6);
    mat[k] = s.material;
  }
  const bounds = shared(Float32Array, bvh.bounds.length); bounds.set(bvh.bounds);
  const info = shared(Int32Array, bvh.info.length); info.set(bvh.info);
  if (args.includes("--pick-poses")) {
    await pickPoses({ tri, info, bounds, T });
    return;
  }
  const materials = JSON.parse(await readFile(resolve(cache, "materials.json"), "utf8"));
  const matData = shared(Float32Array, materials.reduce((s, m) => s + (m.texture ? m.texture.length : 0), 0));
  let offset = 0;
  const matMeta = materials.map((m) => {
    const meta = { factor: m.factor.slice(0, 3), masked: m.alphaMode === "MASK", offset: m.texture ? offset : -1 };
    if (m.texture) { matData.set(m.texture, offset); offset += m.texture.length; }
    return meta;
  });
  // --rays=<file> (GI world V4 M5): Float32 (origin xyz, direction xyz) per ray; writes
  // <file>.hits, one byte per ray (1 = blocked by the source mesh within 1 km).
  const raysPath = option("rays", "");
  if (raysPath) {
    const bytes = await readFile(raysPath);
    const input = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const rayList = shared(Float32Array, input.length); rayList.set(input);
    const count = input.length / 6;
    const hits = shared(Uint8Array, count);
    const workers = Math.max(1, Math.min(16, os.cpus().length - 1));
    const started = Date.now();
    await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((ok, fail) => {
      const first = Math.floor((count * w) / workers), end = Math.floor((count * (w + 1)) / workers);
      const wk = new Worker(new URL(import.meta.url), { workerData: { tri, uv: uvs, mat, bounds, info, matData, matMeta,
        sky: new Float32Array(3), thetaBins: 1, phiBins: 1, sunE: [0, 0, 0], sunDir: [0, 1, 0], jobs: [], paths: 0, bounces: 0,
        seedBase: 1, rayList, hits, rayFirst: first, rayEnd: end } });
      wk.on("message", ok); wk.on("error", fail);
    })));
    const { writeFile: write } = await import("node:fs/promises");
    await write(raysPath + ".hits", Buffer.from(Uint8Array.from(hits)));
    console.log(JSON.stringify({ stage: "rays", count, blocked: hits.reduce((a, b) => a + b, 0), ms: Date.now() - started }));
    return;
  }
  const engine = JSON.parse(await readFile(resolve(cache, "engine.json"), "utf8"));
  const { existsSync } = await import("node:fs");
  const split = existsSync(resolve(cache, "engine-split.json"))
    ? JSON.parse(await readFile(resolve(cache, "engine-split.json"), "utf8")) : null;
  const L = engine.lighting;
  const sky = shared(Float32Array, L.sky.length); sky.set(L.sky);
  const jobs = [];
  for (const [name, pose] of Object.entries(engine.poses)) {
    pose.samples.forEach((s, index) => { if (s.valid) jobs.push({ id: jobs.length, pose: name, index, p: s.p, n: s.n, camera: pose.camera }); });
  }
  const workers = Math.max(1, Math.min(16, os.cpus().length - 1));
  console.log(JSON.stringify({ stage: "setup", triangles: T, bvhNodes: bvh.info.length / 2, loadMs: t1 - t0, bvhMs: t2 - t1,
    samples: jobs.length, paths: PATHS, bounces: BOUNCES, workers, sunE: L.sunIrradiance, sunDir: L.sunDirection }));
  const t3 = Date.now();
  const parts = await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((ok, fail) => {
    const mine = jobs.filter((j) => j.id % workers === w).map(({ id, p, n, camera }) => ({ id, p, n, camera }));
    const wk = new Worker(new URL(import.meta.url), { workerData: { tri, uv: uvs, mat, bounds, info, matData, matMeta, sky,
      thetaBins: L.thetaBins, phiBins: L.phiBins, sunE: L.sunIrradiance, sunDir: L.sunDirection, jobs: mine, paths: PATHS, bounces: BOUNCES, seedBase: 0x9e3779b9 } });
    wk.on("message", ok); wk.on("error", fail);
  })));
  const byId = new Map(parts.flat().map((r) => [r.id, r]));
  const traceMs = Date.now() - t3;
  // ---------------------------------------------------------------- compare
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const B = BOUNCES;
  const out = { paths: PATHS, bounces: B, traceMs, poses: {} };
  const alignments = [];
  for (const [name, pose] of Object.entries(engine.poses)) {
    const rows = [];
    for (const job of jobs.filter((j) => j.pose === name)) {
      const r = byId.get(job.id);
      const s = pose.samples[job.index];
      const part = (from, to) => { const v = [0, 0, 0]; for (let k = from; k < to; k++) for (let c = 0; c < 3; c++) v[c] += r.acc[k * 3 + c]; return v; };
      const sky0 = part(0, 1), sun1 = part(1, 2), sunMulti = part(2, 1 + B), sky1 = part(1 + B, 2 + B), skyMulti = part(2 + B, 1 + 2 * B);
      const ref = [0, 1, 2].map((c) => sky0[c] + sun1[c] + sunMulti[c] + sky1[c] + skyMulti[c]);
      if (r.alignment !== null) alignments.push(Math.abs(r.alignment));
      const n = s.n;
      const kind = n[1] > 0.8 ? "floor" : n[1] < -0.8 ? "ceiling" : "wall";
      const sp = split?.poses?.[name];
      const zero = [0, 0, 0];
      rows.push({ kind, lit: r.sunVisible, engine: s.D, engine96: s.D96, ref, sky0, sun1, sunMulti, sky1, skyMulti, supported: s.dSupported,
        engineSun: sp?.sun?.[job.index] ?? zero, engineSky: sp?.sky?.[job.index] ?? zero, engineAll2: sp?.all?.[job.index] ?? zero,
        refSun: [0, 1, 2].map((c) => sun1[c] + sunMulti[c]), refSky: [0, 1, 2].map((c) => sky0[c] + sky1[c] + skyMulti[c]) });
    }
    const groups = {};
    for (const row of rows) {
      for (const key of ["all", `${row.lit ? "sunlit" : "shadow"}-${row.kind}`, row.lit ? "sunlit" : "shadow"]) (groups[key] ??= []).push(row);
    }
    const summary = {};
    for (const [key, list] of Object.entries(groups)) {
      const mean = (f) => list.reduce((s, x) => s + lum(f(x)), 0) / list.length;
      const ref = mean((x) => x.ref), eng = mean((x) => x.engine), eng96 = mean((x) => x.engine96);
      const meanRgb = (f) => [0, 1, 2].map((c) => list.reduce((s, x) => s + f(x)[c], 0) / list.length);
      const er = meanRgb((x) => x.engine), rr = meanRgb((x) => x.ref);
      summary[key] = {
        n: list.length, ref: +ref.toPrecision(4), engine400: +eng.toPrecision(4), engine96: +eng96.toPrecision(4),
        ratio400: +(eng / ref).toFixed(3), ratio96: +(eng96 / ref).toFixed(3),
        refRB: +(rr[0] / rr[2]).toFixed(3), engineRB: +(er[0] / er[2]).toFixed(3),
        split: split ? (() => {
          const rs = mean((x) => x.refSun), rk = mean((x) => x.refSky), es = mean((x) => x.engineSun), ek = mean((x) => x.engineSky), ea = mean((x) => x.engineAll2);
          return { refSun: +rs.toPrecision(4), engSun: +es.toPrecision(4), sunRatio: +(es / rs).toFixed(3),
            refSky: +rk.toPrecision(4), engSky: +ek.toPrecision(4), skyRatio: +(ek / rk).toFixed(3),
            engAll: +ea.toPrecision(4), allRatio: +(ea / ref).toFixed(3), additivity: +(Math.abs(ea - es - ek) / Math.max(1e-12, ea)).toFixed(3),
            refSkyDirectShare: +(mean((x) => x.sky0) / rk).toFixed(3) };
        })() : null,
        refShare: { sky0: +(mean((x) => x.sky0) / ref).toFixed(3), sun1: +(mean((x) => x.sun1) / ref).toFixed(3),
          sunMulti: +(mean((x) => x.sunMulti) / ref).toFixed(3), sky1: +(mean((x) => x.sky1) / ref).toFixed(3), skyMulti: +(mean((x) => x.skyMulti) / ref).toFixed(3) }
      };
    }
    out.poses[name] = { summary, rows };
  }
  alignments.sort((a, b) => a - b);
  out.alignment = { n: alignments.length, p50: alignments[Math.floor(alignments.length * 0.5)], p90: alignments[Math.floor(alignments.length * 0.9)] };
  await writeFile(resolve(cache, "reference.json"), JSON.stringify(out));
  console.log(JSON.stringify({ stage: "trace", ms: traceMs, alignment: out.alignment }));
  for (const [name, pose] of Object.entries(out.poses)) {
    for (const [key, s] of Object.entries(pose.summary)) {
      console.log(JSON.stringify({ stage: "compare", pose: name, group: key, ...s }));
    }
  }
}

// Camera poses from geometry: eye points over floors, scored by how enclosed
// they are (fraction of 96 directions hitting geometry within 40 m, all front
// faces, i.e. not inside a solid), viewing the longest free horizontal direction.
async function pickPoses({ tri, info, bounds, T }) {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cache, { recursive: true });
  const box = [bounds[0], bounds[1], bounds[2], bounds[3], bounds[4], bounds[5]];
  const diag = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
  const stack = new Int32Array(128);
  const cast = (o, d, tmax) => {
    let best = tmax, bestTri = -1, sp = 0;
    const ix = 1 / d[0], iy = 1 / d[1], iz = 1 / d[2];
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp], b = node * 6;
      let t0 = (bounds[b] - o[0]) * ix, t1 = (bounds[b + 3] - o[0]) * ix;
      let lo = Math.min(t0, t1), hi = Math.max(t0, t1);
      t0 = (bounds[b + 1] - o[1]) * iy; t1 = (bounds[b + 4] - o[1]) * iy; lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      t0 = (bounds[b + 2] - o[2]) * iz; t1 = (bounds[b + 5] - o[2]) * iz; lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      if (hi < Math.max(lo, 0) || lo > best) continue;
      const count = info[node * 2 + 1];
      if (count === 0) { stack[sp++] = info[node * 2]; stack[sp++] = info[node * 2] + 1; continue; }
      for (let t = info[node * 2]; t < info[node * 2] + count; t++) {
        const q = t * 9;
        const e1 = [tri[q + 3], tri[q + 4], tri[q + 5]], e2 = [tri[q + 6], tri[q + 7], tri[q + 8]];
        const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
        const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
        if (Math.abs(det) < 1e-12) continue;
        const s = [o[0] - tri[q], o[1] - tri[q + 1], o[2] - tri[q + 2]];
        const b1 = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det;
        if (b1 < 0 || b1 > 1) continue;
        const qq = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
        const b2 = (d[0] * qq[0] + d[1] * qq[1] + d[2] * qq[2]) / det;
        if (b2 < 0 || b1 + b2 > 1) continue;
        const tt = (e2[0] * qq[0] + e2[1] * qq[1] + e2[2] * qq[2]) / det;
        if (tt > 1e-4 && tt < best) { best = tt; bestTri = t; }
      }
    }
    if (bestTri < 0) return null;
    const q = bestTri * 9;
    let n = [tri[q + 4] * tri[q + 8] - tri[q + 5] * tri[q + 7], tri[q + 5] * tri[q + 6] - tri[q + 3] * tri[q + 8], tri[q + 3] * tri[q + 7] - tri[q + 4] * tri[q + 6]];
    const l = Math.hypot(...n);
    return { t: best, n: n.map((x) => x / l) };
  };
  const dirs = [];
  for (let i = 0; i < 96; i++) {
    const z = 1 - (2 * (i + 0.5)) / 96, r = Math.sqrt(1 - z * z), phi = i * 2.399963229728653;
    dirs.push([r * Math.cos(phi), z, r * Math.sin(phi)]);
  }
  const eye = Math.min(1.7, Math.max(0.3, diag * 0.035));
  const candidates = [];
  const N = 28;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const x = box[0] + ((i + 0.5) / N) * (box[3] - box[0]), z = box[2] + ((j + 0.5) / N) * (box[5] - box[2]);
    let y = box[4] + 1;
    for (let layer = 0; layer < 6; layer++) {
      const h = cast([x, y, z], [0, -1, 0], y - box[1] + 1);
      if (!h) break;
      const floorY = y - h.t;
      y = floorY - 0.05;
      if (h.n[1] < 0.7 && h.n[1] > -0.7) continue;
      const p = [x, floorY + eye, z];
      let hits = 0, back = 0, free = 0;
      for (const d of dirs) {
        const r = cast(p, d, 40);
        if (r) { hits++; free += r.t; if (r.n[0] * d[0] + r.n[1] * d[1] + r.n[2] * d[2] > 0) back++; } else free += 40;
      }
      if (back > 2) continue;
      const up = cast(p, [0, 1, 0], 200);
      let bestDir = null, bestFree = 0;
      // Longest horizontal-ish view that still ends on geometry (no void views).
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * 2 * Math.PI, d = [Math.cos(a), -0.3, Math.sin(a)];
        const l = Math.hypot(...d), u = d.map((c) => c / l);
        const r = cast(p, u, 60);
        if (r && r.t > bestFree) { bestFree = r.t; bestDir = u; }
      }
      if (!bestDir) continue;
      candidates.push({ p, enclosure: hits / dirs.length, meanFree: free / dirs.length, roofed: !!up, view: bestDir, viewFree: bestFree });
    }
  }
  const pick = (filter, score) => candidates.filter(filter).sort((a, b) => score(b) - score(a));
  const chosen = [];
  const far = (c) => chosen.every((x) => Math.hypot(x.p[0] - c.p[0], x.p[2] - c.p[2]) > diag * 0.08);
  const take = (list) => { const c = list.find(far); if (c) chosen.push(c); return c; };
  take(pick((c) => c.roofed && c.enclosure > 0.85 && c.viewFree > 3, (c) => c.enclosure * 10 + c.viewFree));
  take(pick((c) => c.enclosure > 0.5 && c.enclosure < 0.8 && c.viewFree > 3, (c) => c.viewFree));
  take(pick((c) => c.enclosure > 0.8 && c.viewFree > 3, (c) => c.viewFree));
  const out = {};
  chosen.forEach((c, k) => {
    out[`auto-${k}`] = { position: c.p.map((v) => +v.toFixed(3)), target: c.p.map((v, a) => +(v + c.view[a] * 5).toFixed(3)),
      enclosure: +c.enclosure.toFixed(3), roofed: c.roofed, viewFree: +c.viewFree.toFixed(2) };
  });
  await writeFile(resolve(cache, "poses.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ stage: "poses", bounds: box.map((v) => +v.toFixed(2)), diag: +diag.toFixed(1), eye, candidates: candidates.length, poses: out }));
}

if (isMainThread) await main(); else worker();
