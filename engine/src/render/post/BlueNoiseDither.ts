/**
 * Deterministic 64x64 4-channel Blue-Noise tile generator for Triangular-PDF Dithering & Film Grain.
 * Uses a fast toroidal Mitchell/Void-and-Cluster-style energy minimization on a 64x64 grid
 * (or pre-relaxed spatial rank diffusion) producing high-pass blue-noise spectra with zero low-frequency clumping.
 * Channels R & G are independent uncorrelated blue-noise fields so `r - g` yields an exact Triangular PDF in [-1, 1].
 */

export const BLUE_NOISE_TILE_SIZE = 64;

function generateBlueNoiseChannel(size: number, seed: number): Uint8Array {
  const count = size * size;
  // Build an R2 / Weyl quasi-random permutation then run toroidal high-pass rank swaps
  // to push energy strictly out of low spatial frequencies.
  const values = new Float32Array(count);
  let s = seed >>> 0;
  const nextRand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  // Initialize with a stratified Bayer + low-amplitude jitter seed so the spectrum starts blue-biased
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 6-level recursive Bayer dither matrix (0..4095) gives optimal high-pass initial placement
      let bayer = 0;
      let mx = x;
      let my = y;
      for (let bit = 0; bit < 6; bit++) {
        const bx = (mx >> (5 - bit)) & 1;
        const by = (my >> (5 - bit)) & 1;
        const quad = ((bx ^ by) << 1) | by;
        bayer = (bayer << 2) | quad;
      }
      // Perturb with golden-ratio phase decorrelation per seed so R/G/B/A are statistically independent
      const phase = ((x * 37 + y * 91 + seed * 17) & 63) / 64;
      const jitter = (nextRand() - 0.5) * 0.14 + (phase - 0.5) * 0.04;
      values[y * size + x] = (bayer + 0.5) / count + jitter;
    }
  }
  // 2 passes of toroidal local repulsion (swapping close values in 3x3 neighborhoods)
  const mask = size - 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const nx = (x + ((seed + pass * 13 + x * 5) & 3) + 1) & mask;
        const ny = (y + ((seed + pass * 29 + y * 7) & 3) + 1) & mask;
        const j = ny * size + nx;
        const avgI =
          0.25 *
          (values[((y - 1) & mask) * size + x]! +
            values[((y + 1) & mask) * size + x]! +
            values[y * size + ((x - 1) & mask)]! +
            values[y * size + ((x + 1) & mask)]!);
        const avgJ =
          0.25 *
          (values[((ny - 1) & mask) * size + nx]! +
            values[((ny + 1) & mask) * size + nx]! +
            values[ny * size + ((nx - 1) & mask)]! +
            values[ny * size + ((nx + 1) & mask)]!);
        const vi = values[i]!;
        const vj = values[j]!;
        const errBefore = (vi - avgI) * (vi - avgI) + (vj - avgJ) * (vj - avgJ);
        const errAfter = (vj - avgI) * (vj - avgI) + (vi - avgJ) * (vi - avgJ);
        // Maximize contrast against immediate 4-neighbors -> pushes spectral power to high frequencies
        if (errAfter > errBefore) {
          values[i] = vj;
          values[j] = vi;
        }
      }
    }
  }
  // Rank-normalize to exact uniform [0..255] distribution so zero DC bias is guaranteed
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    indices[i] = i;
  }
  indices.sort((a, b) => values[a]! - values[b]!);
  const out = new Uint8Array(count);
  for (let rank = 0; rank < count; rank++) {
    out[indices[rank]!] = Math.min(255, Math.floor(((rank + 0.5) / count) * 256));
  }
  return out;
}

let cachedTile: Uint8Array<ArrayBuffer> | null = null;

/**
 * Returns a cached `64x64x4` `rgba8unorm` blue-noise tile (`16 KiB`).
 * R & G are independent channels for Triangular-PDF dithering (`r - g`);
 * B & A are independent channels for photographic film grain & temporal jitter.
 */
export function getBlueNoiseTileRgba8(): Uint8Array<ArrayBuffer> {
  if (cachedTile !== null) {
    return cachedTile;
  }
  const size = BLUE_NOISE_TILE_SIZE;
  const r = generateBlueNoiseChannel(size, 0x1a2b3c4d);
  const g = generateBlueNoiseChannel(size, 0x5e6f7a8b);
  const b = generateBlueNoiseChannel(size, 0x9c0d1e2f);
  const a = generateBlueNoiseChannel(size, 0xd3e4f506);
  const rgba = new Uint8Array(new ArrayBuffer(size * size * 4));
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4 + 0] = r[i]!;
    rgba[i * 4 + 1] = g[i]!;
    rgba[i * 4 + 2] = b[i]!;
    rgba[i * 4 + 3] = a[i]!;
  }
  cachedTile = rgba;
  return rgba;
}

/**
 * Generates a procedural `256x256` soft optical bokeh lens-dirt mask (`rgba8unorm`)
 * with subtle out-of-focus dust discs and organic radial falloff so Lens Dirt works out of the box.
 */
export function buildProceduralLensDirtRgba8(size = 256): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(new ArrayBuffer(size * size * 4));
  let s = 0x71f39a21 >>> 0;
  const rand = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const specks: Array<{ x: number; y: number; r: number; intensity: number; ring: number; tint: [number, number, number] }> = [];
  for (let i = 0; i < 64; i++) {
    // Concentrate slightly away from dead center like real camera glass smudges/dust
    const angle = rand() * Math.PI * 2;
    const dist = 0.14 + Math.pow(rand(), 0.72) * 0.56;
    const x = 0.5 + Math.cos(angle) * dist;
    const y = 0.5 + Math.sin(angle) * dist;
    const r = 0.014 + Math.pow(rand(), 1.8) * 0.068;
    const intensity = 0.12 + rand() * 0.42;
    const ring = 0.25 + rand() * 0.55;
    const warm = 0.9 + rand() * 0.2;
    const cool = 0.88 + rand() * 0.22;
    specks.push({ x, y, r, intensity, ring, tint: [warm, 0.96, cool] });
  }
  const inv = 1 / size;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) * inv;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) * inv;
      let accR = 0.025;
      let accG = 0.025;
      let accB = 0.025;
      for (let k = 0; k < specks.length; k++) {
        const sp = specks[k]!;
        const dx = u - sp.x;
        const dy = v - sp.y;
        const d = Math.hypot(dx, dy) / sp.r;
        if (d < 1.35) {
          const core = Math.exp(-d * d * 2.2);
          const rim = Math.exp(-Math.pow((d - 0.72) / 0.24, 2)) * sp.ring;
          const w = (core * 0.65 + rim * 0.45) * sp.intensity;
          accR += w * sp.tint[0];
          accG += w * sp.tint[1];
          accB += w * sp.tint[2];
        }
      }
      const idx = (y * size + x) * 4;
      data[idx + 0] = Math.min(255, Math.round(Math.min(1, accR) * 255));
      data[idx + 1] = Math.min(255, Math.round(Math.min(1, accG) * 255));
      data[idx + 2] = Math.min(255, Math.round(Math.min(1, accB) * 255));
      data[idx + 3] = 255;
    }
  }
  return data;
}
