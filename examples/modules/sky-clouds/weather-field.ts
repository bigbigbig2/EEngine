/**
 * Procedural, tileable cloud weather map (engine RGBA8 coverage field, one
 * repeat per 100 km). Replaces the uniform "popcorn" default map:
 *
 * - R (low cumulus): small puffs gated by a coarse cluster mask, so clouds
 *   come in loose groups with wide clear sky between them.
 * - G (mid layer): empty; the mid layer is off in these presets.
 * - B (cirrus): diagonal streaks — noise sampled on the (x+y, x−y) lattice
 *   with very different frequencies along and across the streak.
 *
 * Everything is built from periodic value noise, so the map tiles seamlessly.
 */
export interface WeatherFieldOptions {
  seed?: number;
  size?: number;
  /** Fraction of the map covered by cumulus clusters (0..1). */
  clusterCoverage?: number;
  /** Cirrus streak density (0..1). */
  cirrusAmount?: number;
  /** Puff lattice cells per 100 km tile (32 ≈ 3 km puffs, 96 ≈ 1 km). */
  puffCells?: number;
  /** Cluster lattice cells per tile (4 ≈ 25 km groups, 12 ≈ 8 km). */
  clusterCells?: number;
  /** 0..1: add sparse large cells over the small puffs. Small puffs then top
   * out below full coverage, so with cumulus layers they also stay lower. */
  bigClouds?: number;
}

function hash(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2246822519) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Periodic value noise; (u, v) in lattice units, wrapping at (pu, pv). */
function valueNoise(u: number, v: number, pu: number, pv: number, seed: number): number {
  const x0 = Math.floor(u),
    y0 = Math.floor(v);
  const fx = u - x0,
    fy = v - y0;
  const sx = fx * fx * (3 - 2 * fx),
    sy = fy * fy * (3 - 2 * fy);
  const wrap = (a: number, p: number) => ((a % p) + p) % p;
  const x1 = wrap(x0 + 1, pu),
    y1 = wrap(y0 + 1, pv),
    xa = wrap(x0, pu),
    ya = wrap(y0, pv);
  const a = hash(xa, ya, seed),
    b = hash(x1, ya, seed),
    c = hash(xa, y1, seed),
    d = hash(x1, y1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Periodic fBm over the unit square [0,1)², base lattice (cu, cv). */
function fbm(x: number, y: number, cu: number, cv: number, octaves: number, seed: number): number {
  let sum = 0,
    amplitude = 0.5,
    norm = 0;
  for (let o = 0; o < octaves; o++) {
    const f = 1 << o;
    sum += amplitude * valueNoise(x * cu * f, y * cv * f, cu * f, cv * f, seed + o * 101);
    norm += amplitude;
    amplitude *= 0.5;
  }
  return sum / norm;
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

export function createWeatherField(options: WeatherFieldOptions = {}) {
  const size = options.size ?? 512;
  const seed = options.seed ?? 7;
  const clusterCoverage = options.clusterCoverage ?? 0.3;
  const cirrus = options.cirrusAmount ?? 0.6;
  const puffCells = Math.max(4, Math.round(options.puffCells ?? 32));
  const clusterCells = Math.max(1, Math.round(options.clusterCells ?? 4));
  const bigClouds = Math.min(1, Math.max(0, options.bigClouds ?? 0));
  const bigCells = Math.max(2, Math.round(puffCells / 3));
  const rgba = new Uint8Array(size * size * 4);
  // Cluster threshold chosen so ~clusterCoverage of the map is inside a group.
  const clusterLow = 0.62 - 0.3 * clusterCoverage;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = i / size,
        y = j / size;
      // Coarse groups (~25 km) gate small puffs (~3 km lattice).
      const group = smooth(clusterLow, clusterLow + 0.16, fbm(x, y, clusterCells, clusterCells, 3, seed));
      const puffs = fbm(x, y, puffCells, puffCells, 4, seed + 17);
      let low = group * smooth(0.35, 0.75, puffs);
      if (bigClouds > 0) {
        // Few large cells (~3x puff size) reach full coverage; puffs cap lower.
        const big = smooth(0.62, 0.85, fbm(x, y, bigCells, bigCells, 3, seed + 29));
        low = Math.max(low * (1 - 0.3 * bigClouds), group * big * bigClouds);
      }
      // Cirrus: streaks along the (1,1) diagonal. u, v wrap with the tile.
      const u = (x + y) % 1,
        v = (((x - y) % 1) + 1) % 1;
      // Broad, soft streak bands broken up by a veil mask (not ruled lines).
      const streak = fbm(u, v, 2, 9, 5, seed + 41);
      const veil = fbm(x, y, 4, 4, 3, seed + 59);
      const high = cirrus * smooth(0.4, 0.85, streak) * smooth(0.3, 0.7, veil);
      const at = (j * size + i) * 4;
      rgba[at] = Math.round(255 * low);
      rgba[at + 1] = 0;
      rgba[at + 2] = Math.round(255 * Math.min(1, high));
      rgba[at + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}
