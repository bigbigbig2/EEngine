// Image-space helpers shared by detectors: exact Euclidean distance transform, connected components,
// percentiles and tile statistics. All images are row-major Float32Array / Uint8Array of width*height.

const INF = 1e20;

function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    d[q] = dq * dq + f[v[k]];
  }
}

/** Euclidean distance (pixels) from every pixel to the nearest seed pixel (seed[i] != 0). Felzenszwalb-Huttenlocher. */
export function distanceTransform(seed, width, height) {
  const grid = new Float64Array(width * height);
  for (let i = 0; i < grid.length; i++) grid[i] = seed[i] ? 0 : INF;
  const n = Math.max(width, height);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x];
    edt1d(f, height, d, v, z);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y];
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) f[x] = grid[y * width + x];
    edt1d(f, width, d, v, z);
    for (let x = 0; x < width; x++) out[y * width + x] = Math.sqrt(d[x]);
  }
  return out;
}

/** 8-connected components of mask != 0. Returns components sorted by descending area (capped). */
export function connectedComponents(mask, width, height, { minArea = 1, maxComponents = 256, weight = null } = {}) {
  const label = new Int32Array(width * height).fill(-1);
  const comps = [];
  const queue = new Int32Array(width * height);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || label[start] >= 0) continue;
    const id = comps.length;
    let head = 0, tail = 0;
    queue[tail++] = start;
    label[start] = id;
    let area = 0, sumW = 0, maxW = 0, x0 = width, y0 = height, x1 = -1, y1 = -1, sx = 0, sy = 0;
    while (head < tail) {
      const p = queue[head++];
      const px = p % width, py = (p - px) / width;
      area++;
      sx += px; sy += py;
      if (weight) { const w = weight[p]; sumW += w; if (w > maxW) maxW = w; }
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
          const q = ny * width + nx;
          if (mask[q] && label[q] < 0) { label[q] = id; queue[tail++] = q; }
        }
      }
    }
    comps.push({ id, area, sumWeight: sumW, maxWeight: maxW, bbox: [x0, y0, x1, y1], centroid: [sx / area, sy / area] });
  }
  return comps.filter((c) => c.area >= minArea).sort((a, b) => b.area - a.area).slice(0, maxComponents);
}

export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}

export function mean(values) {
  if (values.length === 0) return 0;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

export function stddev(values) {
  if (values.length < 2) return 0;
  const m = mean(values);
  let s = 0;
  for (const v of values) s += (v - m) * (v - m);
  return Math.sqrt(s / (values.length - 1));
}
