/** Independent CPU expression of GameTechDev/XeGTAO a5b1686c (MIT).
 * Source: XeGTAO.hlsli MainPass, CalculateEdges, directional codec and Filament cone math.
 * This is a CPU reference, not an execution of the upstream D3D binary.
 */
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const f = Math.fround;
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, k) => a.map((v) => v * k);
const normalize = (a) => mul(a, 1 / Math.hypot(...a));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const quantize = (v) => Math.floor(clamp(v) * 255 + 0.5);
const roundEven = (v) => {
  const lo = Math.floor(v);
  return v - lo === 0.5 ? lo + (lo & 1) : Math.round(v);
};
const bits = new DataView(new ArrayBuffer(4));
function fastAcos(v) {
  const x = Math.abs(clamp(v, -1, 1));
  bits.setFloat32(0, 1 - x, true);
  bits.setUint32(0, 0x1fbd1df5 + (bits.getUint32(0, true) >>> 1), true);
  const r = (-0.156583 * x + 1.570796) * bits.getFloat32(0, true);
  return v >= 0 ? r : 3.141593 - r;
}
export function hilbertIndex(x, y) {
  let index = 0;
  for (let level = 32; level > 0; level >>= 1) {
    const rx = (x & level) > 0 ? 1 : 0,
      ry = (y & level) > 0 ? 1 : 0;
    index += level * level * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        x = 63 - x;
        y = 63 - y;
      }
      [x, y] = [y, x];
    }
  }
  return index;
}
export function sourceNoise(x, y, noiseIndex = 0) {
  const index = hilbertIndex(x & 63, y & 63) + 288 * (noiseIndex % 64);
  return [0.7548776662466928, 0.5698402909980533].map((c) => {
    const value = f(f(0.5) + f(f(index) * f(c)));
    return value - Math.floor(value);
  });
}
function reverse32(v) {
  v = ((v >>> 1) & 0x55555555) | ((v & 0x55555555) << 1);
  v = ((v >>> 2) & 0x33333333) | ((v & 0x33333333) << 2);
  v = ((v >>> 4) & 0x0f0f0f0f) | ((v & 0x0f0f0f0f) << 4);
  v = ((v >>> 8) & 0x00ff00ff) | ((v & 0x00ff00ff) << 8);
  return ((v >>> 16) | (v << 16)) >>> 0;
}
export function scalarSampleSequence(x, y, frame) {
  const seed = (Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801) ^ 0x68bc21eb) >>> 0;
  const scramble = (v, s) => {
    v = reverse32(v);
    v ^= Math.imul(v, 0x3d20adea);
    v = (v + s) >>> 0;
    v = Math.imul(v, (s >>> 16) | 1);
    v ^= Math.imul(v, 0x05526c56);
    v ^= Math.imul(v, 0x53a22864);
    return reverse32(v);
  };
  let sobol = 0,
    direction = 0x80000000;
  for (let bit = 0; bit < 6; bit++) {
    if (frame & (1 << bit)) sobol ^= direction;
    direction ^= direction >>> 1;
  }
  return [scramble(reverse32(frame), seed), scramble(sobol, seed ^ 0x02e5be93)].map((v) =>
    f(f((v >>> 8) + 0.5) / 16777216)
  );
}
export function sourceEdges(z, neighbours) {
  const delta = neighbours.map((v) => v - z);
  const slope = [(delta[1] - delta[0]) / 2, (delta[3] - delta[2]) / 2];
  const adjusted = [delta[0] + slope[0], delta[1] - slope[0], delta[2] + slope[1], delta[3] - slope[1]];
  return delta.map((v, i) => clamp(1.25 - Math.min(Math.abs(v), Math.abs(adjusted[i])) / (z * 0.011)));
}
export function sourceMain({
  width,
  height,
  constants,
  mips,
  normals,
  rawDepth,
  mode = "reference",
  noiseIndex = 0
}) {
  const c = constants;
  const position = (uv, z) => [(c[8] * uv[0] + c[10]) * z, (c[9] * uv[1] + c[11]) * z, z];
  const load = (x, y, mip = 0) => {
    const w = Math.max(1, width >> mip),
      h = Math.max(1, height >> mip);
    return mips[mip].data[clamp(y, 0, h - 1) * mips[mip].width + clamp(x, 0, w - 1)];
  };
  const sample = (uv, mip) =>
    load(
      Math.floor(f(uv[0] * Math.max(1, width >> mip))),
      Math.floor(f(uv[1] * Math.max(1, height >> mip))),
      mip
    );
  const slices = mode === "reference" ? 9 : mode === "performance" ? 2 : 3,
    steps = mode === "performance" || mode === "fast" ? 2 : 3;
  const out = new Float32Array(width * height),
    edges = new Uint8Array(out.length),
    directional = new Uint32Array(out.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (rawDepth[index] <= 0) {
        out[index] = mode === "fast" || mode === "performance" ? 1 : 255;
        edges[index] = 255;
        directional[index] = encodeDirectional(1, [0, 0, -1]);
        continue;
      }
      const z = load(x, y);
      const e = sourceEdges(z, [load(x - 1, y), load(x + 1, y), load(x, y - 1), load(x, y + 1)]);
      edges[index] = e.reduce((word, v, i) => word | (roundEven(v * 2.9) << (6 - 2 * i)), 0);
      const uv = [f(f(x + 0.5) * c[2]), f(f(y + 0.5) * c[3])];
      const centre = position(uv, f(z * f(0.99999))),
        view = normalize(mul(centre, -1));
      const packed = normals[index];
      const normal = Array.isArray(packed)
        ? packed
        : normalize([
            ((packed & 2047) / 2047) * 2 - 1,
            (((packed >>> 11) & 2047) / 2047) * 2 - 1,
            ((packed >>> 22) / 1023) * 2 - 1
          ]);
      const radius = c[12] * c[14],
        range = c[13] * radius;
      const falloffMul = -1 / range,
        falloffAdd = (radius * (1 - c[13])) / range + 1;
      const screenRadius = radius / (centre[2] * c[8] * c[2]);
      const noise =
        mode === "fast" || mode === "performance"
          ? scalarSampleSequence(Math.floor(x / 2), Math.floor(y / 2), noiseIndex)
          : sourceNoise(x, y, noiseIndex);
      let visibility = clamp((10 - screenRadius) / 100) * 0.5;
      let bent = [0, 0, 0];
      for (let slice = 0; slice < slices; slice++) {
        const phi = ((slice + noise[0]) / slices) * Math.PI;
        const direction = [Math.cos(phi), Math.sin(phi), 0];
        const omega = [direction[0] * screenRadius, -direction[1] * screenRadius];
        const ortho = sub(direction, mul(view, dot(direction, view)));
        const axis = normalize(cross(ortho, view));
        const projected = sub(normal, mul(axis, dot(normal, axis)));
        let projectedLength = Math.hypot(...projected);
        const cosNorm = clamp(dot(projected, view) / projectedLength);
        const n = Math.sign(dot(ortho, projected)) * fastAcos(cosNorm);
        const low = [Math.cos(n + Math.PI / 2), Math.cos(n - Math.PI / 2)];
        const horizon = [...low];
        for (let step = 0; step < steps; step++) {
          const stepBase = f(f(slice + step * steps) * f(0.6180339887498948));
          const noisyStep = f(noise[1] + stepBase) - Math.floor(f(noise[1] + stepBase));
          const s = Math.pow((step + noisyStep) / steps, c[16]) + 1.3 / screenRadius;
          const offset = omega.map((v) => v * s);
          const mip = Math.min(4, Math.floor(clamp(Math.log2(Math.hypot(...offset)) - c[19], 0, 5) + 0.5));
          const snapped = offset.map((v, i) => f(roundEven(v) * c[2 + i]));
          for (let side = 0; side < 2; side++) {
            const sampleUv = uv.map((v, i) => f(v + snapped[i] * (side === 0 ? 1 : -1)));
            const delta = sub(position(sampleUv, sample(sampleUv, mip)), centre);
            const distance = Math.hypot(...delta);
            const weightDistance = Math.hypot(delta[0], delta[1], delta[2] * (1 + c[17]));
            const weight = clamp(weightDistance * falloffMul + falloffAdd);
            const sampleCos = low[side] * (1 - weight) + dot(mul(delta, 1 / distance), view) * weight;
            horizon[side] = Math.max(horizon[side], sampleCos);
          }
        }
        projectedLength = projectedLength * 0.95 + 0.05;
        const h0 = -fastAcos(horizon[1]),
          h1 = fastAcos(horizon[0]);
        visibility +=
          projectedLength *
          ((cosNorm + 2 * h0 * Math.sin(n) - Math.cos(2 * h0 - n)) * 0.25 +
            (cosNorm + 2 * h1 * Math.sin(n) - Math.cos(2 * h1 - n)) * 0.25);
        const t0 =
          (6 * Math.sin(h0 - n) -
            Math.sin(3 * h0 - n) +
            6 * Math.sin(h1 - n) -
            Math.sin(3 * h1 - n) +
            16 * Math.sin(n) -
            3 * (Math.sin(h0 + n) + Math.sin(h1 + n))) /
          12;
        const t1 =
          (-Math.cos(3 * h0 - n) -
            Math.cos(3 * h1 - n) +
            8 * Math.cos(n) -
            3 * (Math.cos(h0 + n) + Math.cos(h1 + n))) /
          12;
        const local = [direction[0] * t0, direction[1] * t0, -t1];
        // Independently express the donor's full row-major rotation matrix.
        const e = -view[2],
          v = cross([0, 0, -1], view),
          h = 1 / (1 + e);
        const matrix = [
          [e + h * v[0] * v[0], h * v[0] * v[1] - v[2], h * v[0] * v[2] + v[1]],
          [h * v[0] * v[1] + v[2], e + h * v[1] * v[1], h * v[1] * v[2] - v[0]],
          [h * v[0] * v[2] - v[1], h * v[1] * v[2] + v[0], e + h * v[2] * v[2]]
        ];
        const rotated = Math.abs(e) > 1 - 0.0003 ? local : matrix.map((row) => dot(row, local));
        bent = add(bent, mul(rotated, projectedLength));
      }
      out[index] =
        mode === "fast" || mode === "performance"
          ? clamp(visibility / slices)
          : quantize(Math.max(0.03, Math.pow(Math.max(visibility / slices, 0), c[18])));
      directional[index] = encodeDirectional(out[index] / 255, normalize(bent));
    }
  const rate = mode === "reference" ? 1 : 2;
  const workWidth = Math.ceil(width / rate),
    workHeight = Math.ceil(height / rate);
  const raw =
      mode === "fast" || mode === "performance"
        ? new Float32Array(workWidth * workHeight)
        : new Uint8Array(workWidth * workHeight),
    workDirectional = new Uint32Array(raw.length);
  for (let wy = 0; wy < workHeight; wy++)
    for (let wx = 0; wx < workWidth; wx++) {
      let px = Math.min(
          width - 1,
          wx * rate + (mode === "fast" || mode === "performance" ? noiseIndex & 1 : 0)
        ),
        py = Math.min(
          height - 1,
          wy * rate + (mode === "fast" || mode === "performance" ? (noiseIndex >> 1) & 1 : 0)
        );
      let selected = py * width + px;
      for (let y = 0; y < rate; y++)
        for (let x = 0; x < rate; x++) {
          const sx = wx * rate + x,
            sy = wy * rate + y;
          if (sx < width && sy < height && rawDepth[selected] <= 0 && rawDepth[sy * width + sx] > 0)
            selected = sy * width + sx;
        }
      raw[wy * workWidth + wx] = out[selected];
      workDirectional[wy * workWidth + wx] = directional[selected];
    }
  return { raw, edges, directional: workDirectional };
}

export function byteDifference(a, b) {
  let max = 0,
    mismatches = 0,
    sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    max = Math.max(max, d);
    sum += d;
    if (d > 0) mismatches++;
  }
  return { max, mean: sum / a.length, mismatches, pixels: a.length };
}

// Donor RGBA8 conversion uses truncation after +0.5, not ties-to-even.
export function encodeDirectional(visibility, normal) {
  const q = [...normal.map((v) => v * 0.5 + 0.5), visibility].map(quantize);
  return (q[0] | (q[1] << 8) | (q[2] << 16) | (q[3] << 24)) >>> 0;
}
export function decodeDirectional(word) {
  const q = [0, 8, 16, 24].map((s) => ((word >>> s) & 255) / 255);
  return [...q.slice(0, 3).map((v) => v * 2 - 1), q[3]];
}
export function directionalBytes(words) {
  return Uint8Array.from({ length: words.length * 4 }, (_, i) => (words[i >>> 2] >>> ((i & 3) * 8)) & 255);
}
export function sourceSpecularCone(reflection, bent, visibility, perceptual) {
  const ao = clamp(visibility),
    roughness = clamp(perceptual) ** 2;
  if (ao === 1) return 1;
  const cv = Math.sqrt(1 - ao),
    cs = 2 ** (-3.321928 * roughness ** 2);
  const r1 = Math.acos(cv),
    r2 = Math.acos(cs),
    d = Math.acos(clamp(dot(normalize(reflection), normalize(bent)), -1, 1));
  let area;
  if (Math.min(r1, r2) <= Math.max(r1, r2) - d) area = 1 - Math.max(cv, cs);
  else if (r1 + r2 <= d) area = 0;
  else {
    const delta = Math.abs(r1 - r2),
      x = 1 - clamp((d - delta) / Math.max(r1 + r2 - delta, 1e-4));
    area = x * x * (3 - 2 * x) * (1 - Math.max(cv, cs));
  }
  const v = clamp(area / Math.max(1 - cs, 1e-4));
  const t = clamp((roughness - 0.01) / (0.09 - 0.01));
  return 1 + (v - 1) * t * t * (3 - 2 * t);
}
