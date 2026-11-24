// Shared deterministic noise and small mesh-building helpers for the Sea Island
// offline generators (island.mjs, vegetation.mjs). Plain ESM, no dependencies.
export const TAU = Math.PI * 2;

export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
export const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a) => mul(a, 1 / (length(a) || 1));

export function hash(a, b) {
  let v = Math.imul(a + 113, 374761393) ^ Math.imul(b + 7, 668265263);
  v = Math.imul(v ^ (v >>> 13), 1274126177);
  return ((v ^ (v >>> 16)) >>> 0) / 4294967295;
}
/** Value noise in [0, 1]. A non-zero `period` wraps the x lattice. */
export function noise(x, z, period = 0) {
  const ix = Math.floor(x),
    iz = Math.floor(z);
  const fx = x - ix,
    fz = z - iz;
  const u = fx * fx * (3 - 2 * fx),
    v = fz * fz * (3 - 2 * fz);
  const wrap = (i) => (period ? ((i % period) + period) % period : i);
  const a = wrap(ix),
    b = wrap(ix + 1);
  return (
    (hash(a, iz) * (1 - u) + hash(b, iz) * u) * (1 - v) + (hash(a, iz + 1) * (1 - u) + hash(b, iz + 1) * u) * v
  );
}
/** mulberry32 stream in [0, 1). */
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- Mesh building ----
export function builder() {
  return { p: [], c: [], uv: [], idx: [] };
}
export function vert(m, pos, col, uv) {
  m.p.push(pos[0], pos[1], pos[2]);
  m.c.push(col[0], col[1], col[2]);
  m.uv.push(uv[0], uv[1]);
  return m.p.length / 3 - 1;
}
/** Emit a triangle whose face normal agrees with `hint(centroid)`. */
export function tri(m, a, b, c, hint) {
  const P = m.p;
  const ax = P[a * 3],
    ay = P[a * 3 + 1],
    az = P[a * 3 + 2];
  const e1 = [P[b * 3] - ax, P[b * 3 + 1] - ay, P[b * 3 + 2] - az];
  const e2 = [P[c * 3] - ax, P[c * 3 + 1] - ay, P[c * 3 + 2] - az];
  const n = cross(e1, e2);
  const centroid = [0, 1, 2].map((k) => (P[a * 3 + k] + P[b * 3 + k] + P[c * 3 + k]) / 3);
  const h = hint(centroid);
  if (n[0] * h[0] + n[1] * h[1] + n[2] * h[2] < 0) m.idx.push(a, c, b);
  else m.idx.push(a, b, c);
}
export function quad(m, a, b, c, d, hint) {
  tri(m, a, b, c, hint);
  tri(m, a, c, d, hint);
}
/** Thin sheet: separate front and back vertex sets so each side gets its own normal. */
export function doubleSided(m, points, colors, uvs, faces) {
  for (const back of [false, true]) {
    const base = m.p.length / 3;
    points.forEach((p, i) => vert(m, p, colors[i], uvs[i]));
    for (const [a, b, c] of faces) {
      if (back) m.idx.push(base + a, base + c, base + b);
      else m.idx.push(base + a, base + b, base + c);
    }
  }
}

/** Area-weighted vertex normals; `upBias` bends normals toward +Y (foliage). */
export function finish(m, upBias = 0) {
  const count = m.p.length / 3;
  const positions = new Float32Array(m.p),
    normals = new Float32Array(count * 3),
    tangents = new Float32Array(count * 4);
  for (let i = 0; i < m.idx.length; i += 3) {
    const [a, b, c] = [m.idx[i], m.idx[i + 1], m.idx[i + 2]];
    const e1 = [0, 1, 2].map((k) => positions[b * 3 + k] - positions[a * 3 + k]);
    const e2 = [0, 1, 2].map((k) => positions[c * 3 + k] - positions[a * 3 + k]);
    const n = cross(e1, e2);
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) normals[v * 3 + k] += n[k];
  }
  for (let v = 0; v < count; v++) {
    let n = normalize([normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]]);
    if (upBias) n = normalize(mix(n, [0, 1, 0], upBias));
    const [x, y, z] = n;
    normals.set(n, v * 3);
    // Tangent = normalize(axis x n), axis = +Y unless n is nearly vertical.
    const axis = Math.abs(y) < 0.99 ? [0, 1, 0] : [1, 0, 0];
    const t = normalize(cross(axis, [x, y, z]));
    tangents.set([t[0], t[1], t[2], 1], v * 4);
  }
  return {
    positions,
    normals,
    colors: new Float32Array(m.c),
    uv: new Float32Array(m.uv),
    tangents,
    indices: new Uint32Array(m.idx)
  };
}
