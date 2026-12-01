import { Texture, TextureImage } from "../../../engine/src/index.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";

export interface ProceduralPbrSet {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
}

export interface ShowcaseTextureLibrary {
  readonly flagstone: ProceduralPbrSet;
  readonly carvedStone: ProceduralPbrSet;
  readonly terrainDetail: ProceduralPbrSet;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const toByte = (v: number): number => Math.round(clamp01(v) * 255);

function hash2(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = Math.imul(x + seed * 37, 374761393) ^ Math.imul(y + seed * 91, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function tileValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, period, seed);
  const b = hash2(ix + 1, iy, period, seed);
  const c = hash2(ix, iy + 1, period, seed);
  const d = hash2(ix + 1, iy + 1, period, seed);
  return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
}

function tileFbm(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += tileValueNoise(u, v, freq, seed + i * 17) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

function makeTexture(data: Uint8Array, size: number, srgb: boolean): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  (sampler.data as Uint8Array).set(data);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = srgb ? 1 : 2;
  return Texture.from(image);
}

function bakeNormalFromHeight(height: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const hL = height[y * size + xm]!;
      const hR = height[y * size + xp]!;
      const hU = height[ym * size + x]!;
      const hD = height[yp * size + x]!;
      const dx = (hL - hR) * strength;
      const dy = (hU - hD) * strength;
      const len = Math.hypot(dx, dy, 1);
      const idx = (y * size + x) * 4;
      out[idx + 0] = toByte((dx / len) * 0.5 + 0.5);
      out[idx + 1] = toByte((dy / len) * 0.5 + 0.5);
      out[idx + 2] = toByte((1 / len) * 0.5 + 0.5);
      out[idx + 3] = 255;
    }
  }
  return out;
}

/** Weathered dark basalt ashlar flagstones with recessed mortar, bevels, and sheen variation. */
function buildFlagstoneSet(size = 512): ProceduralPbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const rows = 6;
  const cols = 4;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rowF = v * rows;
    const row = Math.floor(rowF);
    const rv = rowF - row;
    const stagger = (row & 1) * 0.5;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const colF = (u + stagger / cols) * cols;
      const col = Math.floor(colF);
      const cu = colF - col;

      const micro = tileFbm(u, v, 16, 4, 11);
      const macro = tileFbm(u, v, 4, 3, 29);
      const edgeWarp = (micro - 0.5) * 0.035;
      const du = Math.min(cu, 1 - cu) + edgeWarp;
      const dv = Math.min(rv, 1 - rv) + edgeWarp;
      const distEdge = Math.min(du * (rows / cols), dv);

      const groove = clamp01((distEdge - 0.025) / 0.045);
      const bevel = groove * groove * (3 - 2 * groove);
      const cellId = hash2(col, row, cols * rows, 53);
      const cellWarm = hash2(col + 7, row + 3, cols * rows, 71);

      const h = bevel * (0.68 + 0.14 * cellId + 0.18 * micro);
      height[y * size + x] = h;

      // Dark alpine slate/basalt tones with mossy dark mortar.
      const stoneBase = 0.22 + cellId * 0.11 + (macro - 0.5) * 0.08 + (micro - 0.5) * 0.06;
      const warmTint = (cellWarm - 0.5) * 0.03;
      const mortarR = 0.08 + micro * 0.04;
      const mortarG = 0.095 + micro * 0.045;
      const mortarB = 0.08 + micro * 0.03;

      const r = mortarR * (1 - bevel) + (stoneBase + warmTint) * bevel;
      const g = mortarG * (1 - bevel) + (stoneBase + 0.004) * bevel;
      const b = mortarB * (1 - bevel) + (stoneBase + 0.015 - warmTint * 0.5) * bevel;

      const idx = (y * size + x) * 4;
      albedo[idx + 0] = toByte(r);
      albedo[idx + 1] = toByte(g);
      albedo[idx + 2] = toByte(b);
      albedo[idx + 3] = 255;

      // Wet-sheen-ready roughness: smoother polished stone patches (0.34) vs rougher worn stone (0.78) + matte mortar (0.94).
      const ao = 0.35 + 0.65 * bevel * (0.85 + 0.15 * micro);
      const stoneRough = clamp01(0.36 + (1 - cellId) * 0.22 + (1 - micro) * 0.24);
      const rough = 0.94 * (1 - bevel) + stoneRough * bevel;
      orm[idx + 0] = toByte(ao);
      orm[idx + 1] = toByte(rough);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }
  const normal = bakeNormalFromHeight(height, size, 4.2);
  return {
    albedo: makeTexture(albedo, size, true),
    normal: makeTexture(normal, size, false),
    orm: makeTexture(orm, size, false)
  };
}

/** Carved weathered limestone/granite for pillars, lintels, retaining walls, and obelisks. */
function buildCarvedStoneSet(size = 512): ProceduralPbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const courseF = v * 8;
    const course = Math.floor(courseF);
    const cv = courseF - course;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const strata = tileFbm(u * 0.5, v * 2.0, 8, 4, 101);
      const grain = tileFbm(u, v, 24, 4, 137);
      const streak = tileValueNoise(u, v * 0.25, 16, 173);

      const seamDist = Math.min(cv, 1 - cv) + (grain - 0.5) * 0.025;
      const courseMask = clamp01((seamDist - 0.015) / 0.035);
      const smoothMask = courseMask * courseMask * (3 - 2 * courseMask);
      const courseTone = hash2(course, 1, 16, 191);

      const h = smoothMask * (0.55 + 0.25 * strata + 0.2 * grain);
      height[y * size + x] = h;

      // Warm weathered travertine / granite so golden sunlight glows richly on the pillars.
      const base = 0.48 + (courseTone - 0.5) * 0.09 + (strata - 0.5) * 0.14 + (grain - 0.5) * 0.08;
      const weatherDarken = 0.88 + 0.12 * streak;
      const r = base * 1.03 * weatherDarken * (0.45 + 0.55 * smoothMask);
      const g = base * 0.99 * weatherDarken * (0.45 + 0.55 * smoothMask);
      const b = base * 0.91 * weatherDarken * (0.45 + 0.55 * smoothMask);

      const idx = (y * size + x) * 4;
      albedo[idx + 0] = toByte(r);
      albedo[idx + 1] = toByte(g);
      albedo[idx + 2] = toByte(b);
      albedo[idx + 3] = 255;

      const ao = 0.45 + 0.55 * smoothMask * (0.82 + 0.18 * strata);
      const rough = clamp01(0.62 + (1 - grain) * 0.26 + (1 - smoothMask) * 0.12);
      orm[idx + 0] = toByte(ao);
      orm[idx + 1] = toByte(rough);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }
  const normal = bakeNormalFromHeight(height, size, 3.6);
  return {
    albedo: makeTexture(albedo, size, true),
    normal: makeTexture(normal, size, false),
    orm: makeTexture(orm, size, false)
  };
}

/** High-frequency rock/strata detail map layered over multi-biome alpine vertex colors. */
function buildTerrainDetailSet(size = 512): ProceduralPbrSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const coarse = tileFbm(u, v, 8, 4, 211);
      const ridge = 1 - Math.abs(tileFbm(u + coarse * 0.15, v - coarse * 0.15, 16, 4, 241) * 2 - 1);
      const fine = tileFbm(u, v, 32, 3, 277);
      const h = coarse * 0.45 + ridge * ridge * 0.35 + fine * 0.2;
      height[y * size + x] = h;

      // Subtle multiplicative modulation around ~0.88 so biome vertex colors stay vibrant & natural.
      const mod = clamp01(0.74 + h * 0.34);
      const idx = (y * size + x) * 4;
      albedo[idx + 0] = toByte(mod);
      albedo[idx + 1] = toByte(mod);
      albedo[idx + 2] = toByte(mod);
      albedo[idx + 3] = 255;

      const ao = clamp01(0.65 + h * 0.35);
      const rough = clamp01(0.74 + (1 - ridge) * 0.22);
      orm[idx + 0] = toByte(ao);
      orm[idx + 1] = toByte(rough);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }
  const normal = bakeNormalFromHeight(height, size, 5.0);
  return {
    albedo: makeTexture(albedo, size, true),
    normal: makeTexture(normal, size, false),
    orm: makeTexture(orm, size, false)
  };
}

export function createShowcaseTextures(): ShowcaseTextureLibrary {
  return {
    flagstone: buildFlagstoneSet(512),
    carvedStone: buildCarvedStoneSet(512),
    terrainDetail: buildTerrainDetailSet(512)
  };
}
