// GI P2 sizing (docs/design/eengine-gi-p2-sdf-2026-11.md): offline per-mesh sparse SDF
// bricks for a glTF, without building them. Per voxel size h: the 8^3 bricks (7 h of unique
// coverage plus a 1-brixel border) that the surface passes through or comes within one
// brixel of; then, for up to 300 sampled bricks, exact unsigned point-triangle distances
// for all 512 brixels against the triangles bucketed into that brick (+1 brixel),
// single-threaded JavaScript, to time the CPU cost per brick; the sampled bricks are
// quantised to r8 over [0, 4 h] and compressed (zstd 19, deflate 9) for the stored size.
//
//   node --max-old-space-size=12288 validation/labs/gi-visual/p2-sdf-sizing.mjs <scene.gltf>
//
// Prints one JSON line per voxel size. An estimate tool: the cook implementation will use
// a BVH and threads, so its time per brick is lower; the brick counts are the real input.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const gltfPath = resolve(process.argv[2]);
const gltf = JSON.parse(readFileSync(gltfPath, "utf8"));
const bin = readFileSync(resolve(dirname(gltfPath), gltf.buffers[0].uri));
const view = (index) => {
  const accessor = gltf.accessors[index];
  const bufferView = gltf.bufferViews[accessor.bufferView];
  const offset = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  return { accessor, bufferView, offset };
};
const readPositions = (index) => {
  const { accessor, bufferView, offset } = view(index);
  const stride = bufferView.byteStride ?? 12;
  const out = new Float32Array(accessor.count * 3);
  for (let i = 0; i < accessor.count; i++) {
    for (let c = 0; c < 3; c++) out[i * 3 + c] = bin.readFloatLE(offset + i * stride + c * 4);
  }
  return out;
};
const readIndices = (index) => {
  const { accessor, offset } = view(index);
  const out = new Uint32Array(accessor.count);
  const size = accessor.componentType === 5125 ? 4 : accessor.componentType === 5123 ? 2 : 1;
  for (let i = 0; i < accessor.count; i++) {
    out[i] = size === 4 ? bin.readUInt32LE(offset + i * 4) : size === 2 ? bin.readUInt16LE(offset + i * 2) : bin[offset + i];
  }
  return out;
};
// Node world scale (Sponza is a flat hierarchy; only uniform scale matters for sizing).
const mul = (a, b) => {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};
const local = (node) => {
  if (node.matrix) return node.matrix;
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1
  ];
};
const meshScale = new Map();
const visit = (index, parent) => {
  const node = gltf.nodes[index];
  const world = mul(parent, local(node));
  if (node.mesh !== undefined) {
    const s = Math.cbrt(Math.abs(world[0] * (world[5] * world[10] - world[9] * world[6]) - world[4] * (world[1] * world[10] - world[9] * world[2]) + world[8] * (world[1] * world[6] - world[5] * world[2])));
    meshScale.set(node.mesh, s);
  }
  for (const child of node.children ?? []) visit(child, world);
};
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
for (const root of gltf.scenes[gltf.scene ?? 0].nodes) visit(root, identity);

// Triangles per mesh in world-scale units (mesh space x uniform scale).
const meshes = gltf.meshes.map((mesh, m) => {
  const scale = meshScale.get(m) ?? 1;
  const tris = [];
  for (const primitive of mesh.primitives) {
    const p = readPositions(primitive.attributes.POSITION);
    const idx = primitive.indices !== undefined ? readIndices(primitive.indices) : Uint32Array.from({ length: p.length / 3 }, (_, i) => i);
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const tri = new Float64Array(9);
      for (let v = 0; v < 3; v++) for (let c = 0; c < 3; c++) tri[v * 3 + c] = p[idx[t + v] * 3 + c] * scale;
      tris.push(tri);
    }
  }
  return tris;
});
let triangles = 0, area = 0;
const triArea = (t) => {
  const ax = t[3] - t[0], ay = t[4] - t[1], az = t[5] - t[2], bx = t[6] - t[0], by = t[7] - t[1], bz = t[8] - t[2];
  return 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
};
for (const tris of meshes) { triangles += tris.length; for (const t of tris) area += triArea(t); }
console.log(JSON.stringify({ meshes: meshes.length, triangles, areaM2: +area.toFixed(1) }));

// Occupied bricks: sample each triangle at spacing h/2 and mark the brick cell of every
// sample and of its +-1 brixel neighbourhood (the band a brick must store).
function occupied(tris, h) {
  const cover = 7 * h;
  const set = new Set();
  const spacing = h / 2;
  for (const t of tris) {
    const a = [t[0], t[1], t[2]], b = [t[3], t[4], t[5]], c = [t[6], t[7], t[8]];
    const lab = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const lac = Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
    const n = Math.max(1, Math.ceil(Math.max(lab, lac) / spacing));
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n - i; j++) {
        const u = i / n, v = j / n, w = 1 - u - v;
        for (const d of [-h, 0, h]) {
          const x = w * a[0] + u * b[0] + v * c[0] + d, y = w * a[1] + u * b[1] + v * c[1] + d, z = w * a[2] + u * b[2] + v * c[2] + d;
          set.add(`${Math.floor(x / cover)},${Math.floor(y / cover)},${Math.floor(z / cover)}`);
        }
      }
    }
  }
  return set;
}

// Exact unsigned point-triangle distance (Ericson, Real-Time Collision Detection 5.1.5).
function pointTriangle(px, py, pz, t) {
  const ax = t[0], ay = t[1], az = t[2];
  const abx = t[3] - ax, aby = t[4] - ay, abz = t[5] - az;
  const acx = t[6] - ax, acy = t[7] - ay, acz = t[8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  const sq = (x, y, z) => x * x + y * y + z * z;
  if (d1 <= 0 && d2 <= 0) return sq(apx, apy, apz);
  const bpx = px - t[3], bpy = py - t[4], bpz = pz - t[5];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return sq(bpx, bpy, bpz);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return sq(apx - v * abx, apy - v * aby, apz - v * abz); }
  const cpx = px - t[6], cpy = py - t[7], cpz = pz - t[8];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return sq(cpx, cpy, cpz);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return sq(apx - w * acx, apy - w * acy, apz - w * acz); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return sq(bpx - w * (t[6] - t[3]), bpy - w * (t[7] - t[4]), bpz - w * (t[8] - t[5]));
  }
  const denom = 1 / (va + vb + vc), v = vb * denom, w = vc * denom;
  return sq(apx - abx * v - acx * w, apy - aby * v - acy * w, apz - abz * v - acz * w);
}

const result = { triangles, areaM2: area, levels: [] };
for (const h of [0.05, 0.1, 0.2, 0.4]) {
  const started = performance.now();
  let bricks = 0;
  const perMesh = meshes.map((tris) => occupied(tris, h));
  for (const set of perMesh) bricks += set.size;
  const occupancyMs = performance.now() - started;
  // Timing sample: up to 300 bricks across meshes, triangles bucketed by AABB overlap.
  const cover = 7 * h;
  let sampled = 0, brickMs = 0, trianglesPerBrick = 0;
  const sampledBytes = [];
  const bucketStarted = performance.now();
  const buckets = meshes.map((tris) => {
    const map = new Map();
    for (const t of tris) {
      const lo = [0, 1, 2].map((c) => Math.floor((Math.min(t[c], t[3 + c], t[6 + c]) - h) / cover));
      const hi = [0, 1, 2].map((c) => Math.floor((Math.max(t[c], t[3 + c], t[6 + c]) + h) / cover));
      for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
        const k = x + "," + y + "," + z;
        let list = map.get(k);
        if (!list) { list = []; map.set(k, list); }
        list.push(t);
      }
    }
    return map;
  });
  const bucketMs = performance.now() - bucketStarted;
  const all = [];
  perMesh.forEach((set, m) => { for (const key of set) all.push([m, key]); });
  for (let s = 0; s < Math.min(300, all.length); s++) {
    const [m, key] = all[Math.floor((s * 2654435761) % all.length)];
    const [bx, by, bz] = key.split(",").map(Number);
    const lo = [bx * cover - h, by * cover - h, bz * cover - h], hi = [lo[0] + cover + 2 * h, lo[1] + cover + 2 * h, lo[2] + cover + 2 * h];
    const near = buckets[m].get(key) ?? [];
    const t0 = performance.now();
    let sink = 0;
    const brick = new Uint8Array(512);
    let brixel = 0;
    for (let z = 0; z < 8; z++) for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const px = bx * cover + x * h, py = by * cover + y * h, pz = bz * cover + z * h;
      let best = Infinity;
      for (const t of near) { const d = pointTriangle(px, py, pz, t); if (d < best) best = d; }
      sink += best;
      brick[brixel++] = Math.min(255, Math.round((Math.sqrt(best) / (4 * h)) * 255));
    }
    brickMs += performance.now() - t0;
    trianglesPerBrick += near.length;
    sampledBytes.push(brick);
    sampled++;
    if (sink < 0) console.log("");
  }
  const level = {
    voxel: h, bricks, rawMiB: +((bricks * 512) / 1048576).toFixed(2), occupancyMs: Math.round(occupancyMs), bucketMs: Math.round(bucketMs),
    sampledBricks: sampled, msPerBrick: +(brickMs / sampled).toFixed(3), trianglesPerBrick: +(trianglesPerBrick / sampled).toFixed(1),
    estimatedSdfSeconds: +((bricks * brickMs) / sampled / 1000).toFixed(1)
  };
  const zlib = await import("node:zlib");
  const raw = Buffer.concat(sampledBytes.map((b) => Buffer.from(b)));
  level.zstdRatio = zlib.zstdCompressSync ? +(raw.length / zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } }).length).toFixed(2) : null;
  level.deflateRatio = +(raw.length / zlib.deflateSync(raw, { level: 9 }).length).toFixed(2);
  result.levels.push(level);
  console.log(JSON.stringify(level));
}
