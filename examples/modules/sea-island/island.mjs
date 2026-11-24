// Sea Island procedural terrain, seed 113. Authored shapes only (polar
// coastline, dome + noise plateau, bedded limestone cliff band, shelf seabed,
// boulders and stratified sea stacks); not an erosion simulation. Shared by the
// offline cook (prepare.mjs), vegetation placement and the runtime camera clamp.
import { TAU, smooth, mix, hash, noise, rng, normalize, builder, vert, tri, quad, finish } from "./mesh.mjs";

export const ISLAND_REVISION = "sea-island-terrain-2";
export const SEA_LEVEL = 0;
/** Cliff foot depth; the seabed shelf starts just above it. */
export const CLIFF_FOOT = -9;

const SEGMENTS = 720,
  TOP_RINGS = 96,
  CLIFF_ROWS = 84,
  SEABED_SEGMENTS = 360,
  SEABED_RINGS = 72;
/** Noise cells around the coast; the x lattice wraps so the ring has no seam. */
const ARC_PERIOD = 160;
/** Mean limestone bed thickness in metres. */
const STRATUM = 1.7;

const ring = (theta, scale, seed) => noise(Math.cos(theta) * scale + seed, Math.sin(theta) * scale + seed * 1.7);
const angleDelta = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const UP = () => [0, 1, 0];

/** Coast radius in metres for direction theta (x = cos, z = sin). ~195 m E-W, ~138 m N-S. */
export function coastRadius(theta) {
  const c = Math.cos(theta),
    s = Math.sin(theta);
  const ellipse = 1 / Math.hypot(c / 1.3, s / 0.92);
  const n =
    0.22 * (ring(theta, 1.6, 3) - 0.5) + 0.12 * (ring(theta, 4.5, 11) - 0.5) + 0.05 * (ring(theta, 12, 29) - 0.5);
  // South-west cove.
  const cove = 0.2 * Math.exp(-((angleDelta(theta, -2.3) / 0.26) ** 2));
  return 150 * ellipse * (1 + n - cove);
}

/** Cliff-top height along the coast, 13–25 m. */
function rimHeight(theta) {
  return 13 + 9 * ring(theta, 2.2, 41) + 3 * ring(theta, 7, 53);
}

/** Plateau height; t = radius / coastRadius in [0, 1]. Independent of theta at t = 0. */
function topHeight(x, z, t, theta) {
  const base = 18 + (rimHeight(theta) - 18) * smooth(0.25, 1, t);
  const dome = (16 + 10 * noise(x / 160 + 5, z / 150)) * (1 - t * t) ** 1.6;
  // Low-amplitude short detail so rigid 10 m meadow tiles stay seated on the ground.
  const detail =
    (2.6 * noise(x / 38, z / 42) + 0.45 * noise(x / 11, z / 13)) * (0.35 + 0.65 * (1 - smooth(0.85, 1, t)));
  const lip = 2.2 * smooth(0.9, 1, t);
  return base + dome + detail - lip;
}

export function islandRadialFraction(x, z) {
  return Math.hypot(x, z) / coastRadius(Math.atan2(z, x));
}

/** Island top surface height at (x, z), or -Infinity outside the coastline. */
export function islandSurfaceHeight(x, z) {
  const theta = Math.atan2(z, x),
    r = Math.hypot(x, z),
    R = coastRadius(theta);
  return r > R ? -Infinity : topHeight(x, z, r / R, theta);
}

export function islandSurfaceNormal(x, z) {
  const h = 0.75;
  const dx = (islandSurfaceHeight(x + h, z) - islandSurfaceHeight(x - h, z)) / (2 * h);
  const dz = (islandSurfaceHeight(x, z + h) - islandSurfaceHeight(x, z - h)) / (2 * h);
  return Number.isFinite(dx) && Number.isFinite(dz) ? normalize([-dx, 1, -dz]) : [0, 1, 0];
}

/** Bedding plane: bed index and position inside it (0 bottom, 1 top). Beds dip gently south-east. */
function stratum(x, y, z) {
  const q = (y + 0.012 * x - 0.008 * z + 0.6 * noise(x / 60 + 3, z / 60)) / STRATUM;
  const id = Math.floor(q);
  return { id, f: q - id };
}
/** 0 = hard bed that stands proud, 1 = soft bed that weathers back. */
const softness = (id) => (1 - hash(id + 1000, 17)) ** 2;

function seabedDepth(x, z, dist) {
  return (
    -8 -
    5 * smooth(0, 90, dist) -
    24 * smooth(70, 700, dist) -
    30 * smooth(700, 4000, dist) +
    1.2 * (noise(x / 16, z / 16) - 0.5) +
    0.4 * (noise(x / 4, z / 5) - 0.5) * (1 - smooth(0, 300, dist))
  );
}

// Linear albedo.
const GRASS_A = [0.05, 0.1, 0.03],
  GRASS_B = [0.09, 0.14, 0.04],
  SOIL = [0.13, 0.1, 0.065],
  LIME = [0.62, 0.6, 0.55],
  OCHRE = [0.6, 0.5, 0.36],
  WET = [0.15, 0.16, 0.14],
  ALGAE = [0.09, 0.13, 0.06],
  SAND = [0.62, 0.57, 0.44],
  DEEP = [0.22, 0.27, 0.25];

function groundColor(x, z, t) {
  let c = mix(GRASS_A, GRASS_B, noise(x / 45 + 2, z / 40));
  c = mix(c, SOIL, 0.7 * smooth(0.72, 0.86, noise(x / 23 + 7, z / 27)));
  c = mix(c, LIME, smooth(0.975, 1, t));
  const v = 0.85 + 0.3 * noise(x / 9, z / 11);
  return c.map((value) => value * v);
}

/** Bedded limestone: per-bed tone and ochre beds, dark bedding lines, rain stains, wet/algae tidal zone. */
function limestoneColor(x, y, z, stain) {
  const { id, f } = stratum(x, y, z);
  const tone = 0.68 + 0.4 * hash(id + 2000, 5);
  let c = (hash(id + 3000, 11) < 0.22 ? OCHRE : LIME).map((v) => v * tone);
  c = c.map((v) => v * (1 - 0.4 * smooth(0.1, 0, f)) * (1 - 0.45 * stain));
  c = mix(c, WET, 0.85 * smooth(2.2, -0.3, y));
  c = mix(c, ALGAE, 0.65 * Math.exp(-(((y - 0.2) / 0.7) ** 2)));
  return c;
}

/** Radial relief of a limestone face: recessed soft beds, bedding notches, flutes, wave notch, talus. */
function faceRelief(x, y, z, flute) {
  const { id, f } = stratum(x, y, z);
  const bed = -1.7 * softness(id) - 0.5 * smooth(0.12, 0, f);
  const notch = -2.4 * Math.exp(-(((y - 0.6) / 1.2) ** 2));
  const talus = 7 * smooth(-1.5, CLIFF_FOOT, y) ** 1.4;
  return bed + flute + notch + talus;
}

function buildTop(coast) {
  const m = builder();
  const center = vert(m, [0, topHeight(0, 0, 0, 0), 0], groundColor(0, 0, 0), [0, 0]);
  const starts = [];
  for (let i = 1; i <= TOP_RINGS; i++) {
    const t = 1 - (1 - i / TOP_RINGS) ** 1.35;
    starts.push(m.p.length / 3);
    for (let j = 0; j < SEGMENTS; j++) {
      const theta = (j / SEGMENTS) * TAU,
        r = coast[j] * t;
      const x = Math.cos(theta) * r,
        z = Math.sin(theta) * r;
      vert(m, [x, topHeight(x, z, t, theta), z], groundColor(x, z, t), [x / 8, z / 8]);
    }
  }
  for (let j = 0; j < SEGMENTS; j++) tri(m, center, starts[0] + j, starts[0] + ((j + 1) % SEGMENTS), UP);
  for (let i = 0; i + 1 < starts.length; i++)
    for (let j = 0; j < SEGMENTS; j++) {
      const j1 = (j + 1) % SEGMENTS;
      quad(m, starts[i] + j, starts[i] + j1, starts[i + 1] + j1, starts[i + 1] + j, UP);
    }
  return m;
}

function buildCliff(coast) {
  const m = builder();
  for (let k = 0; k <= CLIFF_ROWS; k++) {
    const s = k / CLIFF_ROWS;
    for (let j = 0; j < SEGMENTS; j++) {
      const theta = (j / SEGMENTS) * TAU,
        R = coast[j];
      const c = Math.cos(theta),
        sn = Math.sin(theta);
      const rimY = topHeight(c * R, sn * R, 1, theta);
      const y = rimY + (CLIFF_FOOT - rimY) * s;
      const x0 = c * R,
        z0 = sn * R,
        arc = (j / SEGMENTS) * ARC_PERIOD;
      const flute =
        1.4 * (noise(arc * 2, y / 9, ARC_PERIOD * 2) - 0.5) +
        0.5 * (noise(arc * 6, y / 3, ARC_PERIOD * 6) - 0.5) +
        3.2 * (noise(arc / 2, y / 50 + 4, ARC_PERIOD / 2) - 0.5);
      // The top row stays on the coastline so the plateau edge closes the shell.
      const r = R + faceRelief(x0, y, z0, flute) * smooth(0, 0.035, s) + 1.2 * s;
      const stain = smooth(0.55, 0.85, noise(arc * 3, y / 30, ARC_PERIOD * 3));
      const color = mix(limestoneColor(x0, y, z0, stain), GRASS_A, 0.7 * smooth(0.03, 0, s));
      vert(m, [c * r, y, sn * r], color, [(arc * 6.7) / 8, y / 8]);
    }
  }
  const radial = (p) => [p[0], 0, p[2]];
  for (let k = 0; k < CLIFF_ROWS; k++)
    for (let j = 0; j < SEGMENTS; j++) {
      const j1 = (j + 1) % SEGMENTS,
        a = k * SEGMENTS;
      quad(m, a + j, a + j1, a + SEGMENTS + j1, a + SEGMENTS + j, radial);
    }
  return m;
}

function buildSeabed() {
  const m = builder();
  for (let i = 0; i <= SEABED_RINGS; i++) {
    const f = i / SEABED_RINGS;
    const dist = 1 + 300 * f + 3700 * f ** 3;
    for (let j = 0; j < SEABED_SEGMENTS; j++) {
      const theta = (j / SEABED_SEGMENTS) * TAU,
        r = coastRadius(theta) + dist;
      const x = Math.cos(theta) * r,
        z = Math.sin(theta) * r;
      let color = mix(SAND, DEEP, smooth(20, 600, dist));
      color = mix(color, ALGAE, 0.45 * smooth(0.65, 0.8, noise(x / 30 + 3, z / 26)) * (1 - smooth(100, 500, dist)));
      vert(m, [x, seabedDepth(x, z, dist), z], color, [x / 8, z / 8]);
    }
  }
  for (let i = 0; i < SEABED_RINGS; i++)
    for (let j = 0; j < SEABED_SEGMENTS; j++) {
      const j1 = (j + 1) % SEABED_SEGMENTS,
        a = i * SEABED_SEGMENTS;
      quad(m, a + j, a + j1, a + SEABED_SEGMENTS + j1, a + SEABED_SEGMENTS + j, UP);
    }
  return m;
}

/** Rounded lat-long boulder. */
function addBoulder(m, center, size, seed) {
  const LON = 20,
    LAT = 12,
    base = m.p.length / 3;
  for (let la = 0; la <= LAT; la++) {
    const phi = -Math.PI / 2 + (Math.PI * la) / LAT;
    for (let lo = 0; lo < LON; lo++) {
      const lambda = (TAU * lo) / LON;
      const u = [Math.cos(phi) * Math.cos(lambda), Math.sin(phi), Math.cos(phi) * Math.sin(lambda)];
      const bump = 1 + 0.3 * (noise((lo * 6) / LON, la * 0.6 + seed * 13.7, 6) - 0.5);
      // Flatten the top a little: beach boulders weather into cushions.
      const p = [0, 1, 2].map((k) => center[k] + u[k] * size[k] * bump * (k === 1 && u[1] > 0 ? 0.8 : 1));
      vert(m, p, limestoneColor(p[0], p[1], p[2], 0.3), [lo / 4, la / 4]);
    }
  }
  const outward = (p) => [p[0] - center[0], p[1] - center[1], p[2] - center[2]];
  for (let la = 0; la < LAT; la++)
    for (let lo = 0; lo < LON; lo++) {
      const lo1 = (lo + 1) % LON,
        a = base + la * LON;
      quad(m, a + lo, a + lo1, a + LON + lo1, a + LON + lo, outward);
    }
}

/** Stratified sea stack: irregular outline, stepped soft beds, wave notch, talus and a grassy cap. */
function addStack(m, cx, cz, radius, top, seed) {
  const SIDES = 32,
    start = m.p.length / 3,
    rows = [];
  for (let y = CLIFF_FOOT - 1; y < top - 0.2; y += 0.42) rows.push(y);
  rows.push(top);
  for (const y of rows) {
    const s = (y - CLIFF_FOOT) / (top - CLIFF_FOOT);
    for (let j = 0; j < SIDES; j++) {
      const a = (j / SIDES) * TAU,
        c = Math.cos(a),
        sn = Math.sin(a);
      const x0 = cx + c * radius,
        z0 = cz + sn * radius;
      const outline = 0.7 + 0.6 * noise(c * 1.3 + seed, sn * 1.3 + seed * 2.3);
      const flute = 0.8 * (noise(c * 3 + seed * 5, y / 6 + sn * 3) - 0.5);
      const relief = faceRelief(x0, y, z0, flute) * 0.55;
      const r = Math.max(radius * 0.3, radius * outline * (1 - 0.28 * s) + relief);
      const stain = smooth(0.55, 0.85, noise(c * 2 + seed, y / 25 + sn * 2));
      const color = mix(limestoneColor(x0, y, z0, stain), GRASS_A, 0.8 * smooth(top - 0.9, top, y));
      vert(m, [cx + c * r, y, cz + sn * r], color, [(j / SIDES) * radius, y / 8]);
    }
  }
  const outward = (p) => [p[0] - cx, 0, p[2] - cz];
  for (let k = 0; k + 1 < rows.length; k++)
    for (let j = 0; j < SIDES; j++) {
      const j1 = (j + 1) % SIDES,
        a = start + k * SIDES;
      quad(m, a + j, a + j1, a + SIDES + j1, a + SIDES + j, outward);
    }
  const last = start + (rows.length - 1) * SIDES;
  const cap = vert(m, [cx, top + 0.35, cz], GRASS_B, [0, 0]);
  for (let j = 0; j < SIDES; j++) tri(m, last + j, last + ((j + 1) % SIDES), cap, UP);
}

function buildRocks() {
  const m = builder(),
    r = rng(905);
  for (let i = 0; i < 22; i++) {
    const theta = r() * TAU,
      dist = 3 + 55 * r() ** 2;
    const R = coastRadius(theta) + dist;
    const size = 1.4 + 6 * r() ** 2;
    const center = [Math.cos(theta) * R, -2 + size * 0.35 * r(), Math.sin(theta) * R];
    addBoulder(m, center, [size * (0.8 + 0.5 * r()), size * (0.55 + 0.4 * r()), size * (0.8 + 0.5 * r())], i);
  }
  // [theta, distance beyond the coast, base radius, top height]
  for (const [theta, dist, radius, top, seed] of [
    [-2.1, 40, 6.5, 24, 1],
    [-1.85, 85, 4.2, 16, 2],
    [0.55, 48, 5.5, 21, 3],
    [2.6, 32, 3.6, 12, 4]
  ]) {
    const R = coastRadius(theta) + dist;
    addStack(m, Math.cos(theta) * R, Math.sin(theta) * R, radius, top, seed * 7.3);
  }
  return m;
}

/** Offline cook input: one primitive per material. */
export function createIslandPrimitives() {
  const coast = Array.from({ length: SEGMENTS }, (_, j) => coastRadius((j / SEGMENTS) * TAU));
  return [
    { name: "Island ground", roughness: 0.95, ...finish(buildTop(coast)) },
    { name: "Limestone cliffs", roughness: 0.82, ...finish(buildCliff(coast)) },
    { name: "Seabed", roughness: 0.9, ...finish(buildSeabed()) },
    { name: "Sea rocks", roughness: 0.8, ...finish(buildRocks()) }
  ];
}
