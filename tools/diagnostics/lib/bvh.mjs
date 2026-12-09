// Triangle BVH (binned SAH) with double-sided any-hit occlusion queries for T0 analytic oracles.
// Triangles: Float32Array of 9 floats per triangle (world-space v0, v1, v2).

const LEAF_SIZE = 4;
const BINS = 12;

export function buildBvh(tris) {
  const triCount = Math.floor(tris.length / 9);
  if (triCount === 0) return { triCount: 0, tris, order: new Uint32Array(0), nodes: new Float64Array(0), meta: new Int32Array(0), nodeCount: 0 };
  const cx = new Float64Array(triCount), cy = new Float64Array(triCount), cz = new Float64Array(triCount);
  const mn = new Float64Array(triCount * 3), mx = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    for (let a = 0; a < 3; a++) {
      const v0 = tris[o + a], v1 = tris[o + 3 + a], v2 = tris[o + 6 + a];
      mn[t * 3 + a] = Math.min(v0, v1, v2);
      mx[t * 3 + a] = Math.max(v0, v1, v2);
    }
    cx[t] = (mn[t * 3] + mx[t * 3]) * 0.5;
    cy[t] = (mn[t * 3 + 1] + mx[t * 3 + 1]) * 0.5;
    cz[t] = (mn[t * 3 + 2] + mx[t * 3 + 2]) * 0.5;
  }
  const cent = [cx, cy, cz];
  const order = new Uint32Array(triCount);
  for (let i = 0; i < triCount; i++) order[i] = i;
  const maxNodes = triCount * 2;
  const nodes = new Float64Array(maxNodes * 6); // bbox min xyz, max xyz
  const meta = new Int32Array(maxNodes * 3); // left child (or -1 for leaf), first, count
  let nodeCount = 0;

  const boundsOf = (first, count, node) => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = first; i < first + count; i++) {
      const t = order[i];
      x0 = Math.min(x0, mn[t * 3]); y0 = Math.min(y0, mn[t * 3 + 1]); z0 = Math.min(z0, mn[t * 3 + 2]);
      x1 = Math.max(x1, mx[t * 3]); y1 = Math.max(y1, mx[t * 3 + 1]); z1 = Math.max(z1, mx[t * 3 + 2]);
    }
    const b = node * 6;
    nodes[b] = x0; nodes[b + 1] = y0; nodes[b + 2] = z0; nodes[b + 3] = x1; nodes[b + 4] = y1; nodes[b + 5] = z1;
  };
  const area = (x0, y0, z0, x1, y1, z1) => {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    return dx < 0 ? 0 : 2 * (dx * dy + dy * dz + dz * dx);
  };

  const stack = [[0, triCount, nodeCount++]];
  while (stack.length > 0) {
    const [first, count, node] = stack.pop();
    boundsOf(first, count, node);
    meta[node * 3] = -1;
    meta[node * 3 + 1] = first;
    meta[node * 3 + 2] = count;
    if (count <= LEAF_SIZE) continue;

    let best = { cost: Infinity, axis: -1, split: 0 };
    for (let axis = 0; axis < 3; axis++) {
      const c = cent[axis];
      let lo = Infinity, hi = -Infinity;
      for (let i = first; i < first + count; i++) { const v = c[order[i]]; if (v < lo) lo = v; if (v > hi) hi = v; }
      if (!(hi > lo)) continue;
      const binCount = new Int32Array(BINS);
      const binB = new Float64Array(BINS * 6).fill(Infinity);
      for (let k = 0; k < BINS; k++) { binB[k * 6 + 3] = -Infinity; binB[k * 6 + 4] = -Infinity; binB[k * 6 + 5] = -Infinity; }
      const scale = BINS / (hi - lo);
      for (let i = first; i < first + count; i++) {
        const t = order[i];
        const k = Math.min(BINS - 1, Math.floor((c[t] - lo) * scale));
        binCount[k]++;
        for (let a = 0; a < 3; a++) {
          binB[k * 6 + a] = Math.min(binB[k * 6 + a], mn[t * 3 + a]);
          binB[k * 6 + 3 + a] = Math.max(binB[k * 6 + 3 + a], mx[t * 3 + a]);
        }
      }
      for (let s = 1; s < BINS; s++) {
        let nl = 0, nr = 0;
        const l = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        const r = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let k = 0; k < BINS; k++) {
          const tgt = k < s ? l : r;
          if (binCount[k] === 0) continue;
          if (k < s) nl += binCount[k]; else nr += binCount[k];
          for (let a = 0; a < 3; a++) {
            tgt[a] = Math.min(tgt[a], binB[k * 6 + a]);
            tgt[3 + a] = Math.max(tgt[3 + a], binB[k * 6 + 3 + a]);
          }
        }
        if (nl === 0 || nr === 0) continue;
        const cost = nl * area(...l) + nr * area(...r);
        if (cost < best.cost) best = { cost, axis, split: lo + s / scale };
      }
    }

    let mid;
    if (best.axis >= 0) {
      const c = cent[best.axis];
      let i = first, j = first + count - 1;
      while (i <= j) {
        if (c[order[i]] < best.split) i++;
        else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j--; }
      }
      mid = i;
    }
    if (mid === undefined || mid === first || mid === first + count) {
      // Degenerate split: median by index keeps the tree bounded.
      mid = first + (count >> 1);
    }
    const left = nodeCount++;
    const right = nodeCount++;
    meta[node * 3] = left;
    stack.push([first, mid - first, left], [mid, first + count - mid, right]);
  }
  return { triCount, tris, order, nodes, meta, nodeCount };
}

function slab(nodes, b, ox, oy, oz, idx, idy, idz, tMax) {
  let t0 = (nodes[b] - ox) * idx, t1 = (nodes[b + 3] - ox) * idx;
  let tmin = Math.min(t0, t1), tmax = Math.max(t0, t1);
  t0 = (nodes[b + 1] - oy) * idy; t1 = (nodes[b + 4] - oy) * idy;
  tmin = Math.max(tmin, Math.min(t0, t1)); tmax = Math.min(tmax, Math.max(t0, t1));
  t0 = (nodes[b + 2] - oz) * idz; t1 = (nodes[b + 5] - oz) * idz;
  tmin = Math.max(tmin, Math.min(t0, t1)); tmax = Math.min(tmax, Math.max(t0, t1));
  return tmax >= Math.max(tmin, 0) && tmin <= tMax;
}

/** Double-sided Moller-Trumbore any-hit. Returns true when the segment [tMin, tMax] is blocked. */
export function occluded(bvh, ox, oy, oz, dx, dy, dz, tMin = 0, tMax = Infinity, stack = new Int32Array(128)) {
  if (bvh.triCount === 0) return false;
  const { nodes, meta, order, tris } = bvh;
  const idx = 1 / dx, idy = 1 / dy, idz = 1 / dz;
  let sp = 0;
  stack[sp++] = 0;
  while (sp > 0) {
    const node = stack[--sp];
    if (!slab(nodes, node * 6, ox, oy, oz, idx, idy, idz, tMax)) continue;
    const left = meta[node * 3];
    if (left >= 0) {
      stack[sp++] = left;
      stack[sp++] = left + 1;
      continue;
    }
    const first = meta[node * 3 + 1], count = meta[node * 3 + 2];
    for (let i = first; i < first + count; i++) {
      const o = order[i] * 9;
      const e1x = tris[o + 3] - tris[o], e1y = tris[o + 4] - tris[o + 1], e1z = tris[o + 5] - tris[o + 2];
      const e2x = tris[o + 6] - tris[o], e2y = tris[o + 7] - tris[o + 1], e2z = tris[o + 8] - tris[o + 2];
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-14) continue;
      const inv = 1 / det;
      const tx = ox - tris[o], ty = oy - tris[o + 1], tz = oz - tris[o + 2];
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (t > tMin && t < tMax) return true;
    }
  }
  return false;
}
