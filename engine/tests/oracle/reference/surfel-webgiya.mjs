// Independent f64 oracle, expressed from WebGIYA 0cd7f968 MIT mathematics.
// Copyright (c) 2026 Jure Triglav; see render/assets/surfel-gi/LICENSE.webgiya.txt.
// Does not import the local WGSL generator or production CPU helpers.
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mix = (x, y, a) => x * (1 - a) + y * a;
const dot = (a, b) => a.reduce((v, x, i) => v + x * b[i], 0);
const normalize = a => a.map(x => x / Math.hypot(...a));

export function encode(direction) {
  const d = direction;
  const divisor = Math.abs(d[0]) + Math.abs(d[1]) + d[2];
  return [(d[0] + d[1]) / divisor * 0.5 + 0.5, (d[0] - d[1]) / divisor * 0.5 + 0.5];
}
export function decode(uv) {
  const q = uv.map(x => x * 2 - 1);
  const p = [(q[0] + q[1]) * 0.5, (q[0] - q[1]) * 0.5];
  return normalize([...p, Math.max(0, 1 - Math.abs(p[0]) - Math.abs(p[1]))]);
}
export function jacobian(uv) {
  const q = uv.map(x => x * 2 - 1);
  const p = [(q[0] + q[1]) * 0.5, (q[0] - q[1]) * 0.5];
  return 2 / Math.hypot(...p, 1 - Math.abs(p[0]) - Math.abs(p[1])) ** 3;
}
export function guidingMass(guiding) {
  return guiding.slice(64, 72).reduce((sum, x) => sum + Math.max(0, x), 0);
}
export function guidedSample(guiding, mass, probability, random) {
  const u = random.map(x => clamp(x, 1e-6, 1 - 1e-6));
  if (mass > 1e-6 && u[3] < probability) {
    let target = clamp(u[2] * mass, 0, mass), row = 0, column = 0;
    for (; row < 7; row++) {
      const weight = Math.max(0, guiding[64 + row]);
      if (target <= weight) break;
      target -= weight;
    }
    for (; column < 7; column++) {
      const weight = Math.max(0, guiding[row * 8 + column]);
      if (target <= weight) break;
      target -= weight;
    }
    const uv = [(column + u[0]) / 8, (row + u[1]) / 8];
    return { uv, direction: decode(uv) };
  }
  const radius = Math.sqrt(u[0]), angle = 2 * Math.PI * u[1];
  const direction = [radius * Math.cos(angle), radius * Math.sin(angle), Math.sqrt(1 - u[0])];
  return { uv: encode(direction), direction };
}
export function guidingPdf(guiding, mass, uv) {
  if (mass <= 1e-6) return 0;
  const x = Math.min(7, Math.floor(uv[0] * 8)), y = Math.min(7, Math.floor(uv[1] * 8));
  return Math.max(0, guiding[y * 8 + x]) / mass * 64 / jacobian(uv);
}
export function guidingUpdate(guiding, uv, luminance) {
  const grid = uv.map(x => x * 8 - 0.5), base = grid.map(Math.floor);
  const f = grid.map((x, i) => x - base[i]);
  let massChange = 0;
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 2; dx++) {
      const x = base[0] + dx, y = base[1] + dy;
      if (x < 0 || y < 0 || x >= 8 || y >= 8) continue;
      const target = luminance * (dx ? f[0] : 1 - f[0]) * (dy ? f[1] : 1 - f[1]);
      const index = y * 8 + x, old = guiding[index];
      guiding[index] = mix(old, target, 0.02);
      const change = guiding[index] - old;
      guiding[64 + y] += change;
      massChange += change;
    }
  }
  return massChange;
}

// Packed state: mean/count, shortMean/vbbr, variance/inconsistency.
export function msme(input, value, sampleCount) {
  const previous = [...input], mean = previous.slice(0, 3), short = previous.slice(4, 7);
  const variance = previous.slice(8, 11).map(x => Math.max(0, x));
  let vbbr = clamp(previous[7], 1 / 32, 1), inconsistency = clamp(previous[11], 0, 10);
  if (sampleCount <= 0) return [...mean, previous[3], ...short, vbbr, ...variance, inconsistency];
  if (previous[3] < 32) {
    const blend = 1 / (1 + previous[3]);
    return [...mean.map((x, i) => mix(x, value[i], blend)), Math.min(200, previous[3] + 1),
      ...short.map((x, i) => mix(x, value[i], blend)), Math.max(vbbr, 1),
      ...variance.map(x => mix(x, 1, blend)), Math.max(inconsistency, 1)];
  }
  const a = clamp(1 - Math.exp(-sampleCount / 12.5), 0.01, 0.1);
  const y = value.map((x, i) => Math.min(x, 0.1 + short[i] + 8 * Math.sqrt(Math.max(1e-5, variance[i]))));
  const nextShort = short.map((x, i) => mix(x, y[i], a));
  const nextVar = variance.map((x, i) => Math.max(0, mix(x, (y[i] - short[i]) * (y[i] - nextShort[i]), a * 0.5)));
  const deviation = nextVar.map(x => Math.sqrt(Math.max(1e-5, x)));
  const relative = dot([0.299, 0.587, 0.114], mean.map((x, i) => Math.abs(x - nextShort[i]) / Math.max(1e-5, deviation[i])));
  inconsistency = mix(inconsistency, relative, 0.08);
  const reduction = clamp(dot([0.299, 0.587, 0.114], nextShort.map((x, i) => 0.5 * x / Math.max(1e-5, deviation[i]))), 1 / 32, 1);
  const t = clamp(relative * Math.max(0.02, inconsistency - 0.2), 0, 1);
  const blend = clamp(clamp(t * t * (3 - 2 * t), 1 / 256, 1) * vbbr, 0, 1);
  vbbr = mix(vbbr, reduction, 0.1);
  return [...mean.map((x, i) => mix(x, y[i], blend)), Math.min(200, previous[3] + 1),
    ...nextShort, vbbr, ...nextVar, inconsistency];
}

export function radialUpdate(previous, distance) {
  const d = Math.max(distance, 1e-4), sample = [d, d * d, d ** 3, d ** 4];
  if (previous[3] === 0) return sample;
  const a = distance > previous[0] ? 0.01 : 0.05;
  const next = previous.map((x, i) => x + a * (sample[i] - x));
  next[1] = Math.max(next[1], next[0] ** 2);
  next[3] = Math.max(next[3], next[1] ** 2);
  return next;
}
export function radialVisibility(m, distance, cosine, params = [1.2, 0.2, 0.25, 0.15]) {
  if (m[3] === 0) return 1;
  const positive = m.map(x => Math.max(0, x)), scale = Math.max(1e-4, Math.sqrt(positive[1]));
  const z = Math.max(distance, 1e-4) / scale;
  const b = positive.map((x, i) => x / scale ** (i + 1) * (1 - 2e-6) + 1e-6);
  const [b1, b2, b3, b4] = b, eps = 1e-6;
  const variation = clamp(Math.sqrt(Math.max(0, b2 - b1 * b1)), 0, 1);
  const bleed = clamp(params[1] + params[3] * variation + params[2] * (1 - clamp(cosine, 0, 1)) * variation, 0, 0.99);
  const d1 = Math.max(eps, b2 - b1 * b1), l21 = (b3 - b2 * b1) / d1;
  const d2 = Math.max(eps, b4 - b2 * b2 - l21 * l21 * d1);
  const y1 = z - b1, y2 = z * z - b2 - l21 * y1;
  const c2 = y2 / d2, c1 = y1 / d1 - l21 * c2, c0 = 1 - b1 * c1 - b2 * c2;
  const fallback = () => z <= b1 ? 0 : 1 - d1 / (d1 + (z - b1) ** 2);
  let shadow;
  if (Math.abs(c2) < eps) shadow = fallback();
  else {
    const sd = Math.sqrt(Math.max(0, c1 * c1 - 4 * c2 * c0));
    const roots = [(-c1 - sd) / (2 * c2), (-c1 + sd) / (2 * c2)].sort((a, b) => a - b);
    const [a, b] = roots;
    if (Math.abs(b - a) < eps) shadow = fallback();
    else if (z <= a) shadow = 0;
    else if (z <= b) shadow = (z * b - b1 * (z + b) + b2) / ((b - a) * Math.max(eps, z - a));
    else shadow = 1 - (a * b - b1 * (a + b) + b2) / Math.max(eps, (z - a) * (z - b));
  }
  const visibility = 1 - clamp(clamp(shadow, 0, 1) * Math.max(0, params[0]), 0, 1);
  return clamp((visibility - bleed) / (1 - bleed), 0, 1);
}

export function signalCases() {
  let seed = 0x12345678;
  const noise = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
  const cases = [
    ["constant", i => [1, 0.5, 0]],
    ["white-noise", i => [noise() * 2, noise(), noise()]],
    ["luminance-jump", i => [i < 80 ? 0.1 : 8, i < 80 ? 0.2 : 4, 0]],
    ["alternating", i => [i % 2 ? 6 : 0, i % 2 ? 0 : 3, 0.25]],
    ["gradual", i => [i / 80, i / 160, i / 320]],
    ["high-variance", i => [noise() ** 12 * 10000, noise() * 500, noise()]],
    ["low-variance-step", i => [i < 80 ? 0.25 : 0.5, 0.25, 0]],
    ["hdr", i => [1e6 + i * 20, 10000, 0]]
  ];
  return cases.map(([name, signal]) => ({ name, values: Array.from({ length: 192 }, (_, i) => signal(i)) }));
}
