import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { Texture } from "../../../engine/src/texture/Texture.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";
import { TextureImage } from "../../../engine/src/texture/TextureImage.ts";

export interface MaterialTextureSet {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
}

export interface ShowcaseTextureLibrary {
  readonly basaltDeck: MaterialTextureSet;
  readonly graniteRock: MaterialTextureSet;
  readonly darkTimber: MaterialTextureSet;
  readonly oceanWater: MaterialTextureSet;
  readonly poolWater: MaterialTextureSet;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix + seed * 37, 374761393) ^ Math.imul(iy - seed * 19, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function tileNoise(x: number, y: number, period: number, seed: number): number {
  const gx = x * period;
  const gy = y * period;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const mod = (n: number) => ((n % period) + period) % period;
  const x0 = mod(ix);
  const x1 = mod(ix + 1);
  const y0 = mod(iy);
  const y1 = mod(iy + 1);
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
}

function fbmTile(u: number, v: number, basePeriod: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let period = basePeriod;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise(u, v, period, seed + i * 17) * amp;
    norm += amp;
    period *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}

function linearToSrgbByte(c: number): number {
  const v = clamp01(c);
  const s = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp01(s) * 255);
}

function createGpuTexture(
  data: Uint8Array,
  size: number,
  colorSpace: number,
  label: string
): Texture {
  const sampler = Sampler2D.uint8(4, size, size);
  (sampler.data as Uint8Array).set(data);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = colorSpace;
  const tex = Texture.from(image);
  tex.label = label;
  tex.wrapS = 1;
  tex.wrapT = 1;
  tex.minFilter = TextureFilterType.Linear;
  tex.magFilter = TextureFilterType.Linear;
  tex.mipmapFilter = TextureFilterType.Linear;
  return tex;
}

function buildNormalFromHeight(height: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (height[y * size + xp]! - height[y * size + xm]!) * strength;
      const dy = (height[yp * size + x]! - height[ym * size + x]!) * strength;
      const invLen = 1 / Math.hypot(dx, dy, 1);
      const nx = -dx * invLen;
      const ny = -dy * invLen;
      const nz = invLen;
      const idx = (y * size + x) * 4;
      out[idx + 0] = Math.round((nx * 0.5 + 0.5) * 255);
      out[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return out;
}

/** Smooth honed architectural basalt slate slabs (subtle hairline joints, natural mineral speckle). */
function buildBasaltDeckSet(size = 512): MaterialTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const rows = 4;
      const cols = 2;
      const row = Math.floor(v * rows);
      const uStagger = (u + (row & 1) * 0.5) % 1;
      const col = Math.floor(uStagger * cols);
      const fu = (uStagger * cols) % 1;
      const fv = (v * rows) % 1;

      const edge = Math.min(Math.min(fu, 1 - fu), Math.min(fv, 1 - fv));
      const joint = clamp01((edge - 0.004) / 0.012);
      const slabVar = hash2(col, row, 19);
      const grain = fbmTile(u, v, 8, 4, 29);
      const micro = fbmTile(u, v, 32, 3, 47);

      const h = (0.88 + 0.04 * grain + 0.03 * micro) * (0.72 + 0.28 * joint);
      height[y * size + x] = h;

      const base = (0.062 + 0.022 * slabVar + 0.026 * grain) * (0.45 + 0.55 * joint);
      const rough = clamp01(0.46 + 0.22 * (1 - grain) + (1 - joint) * 0.35);
      const ao = clamp01(0.65 + 0.35 * joint);

      const idx = (y * size + x) * 4;
      albedo[idx + 0] = linearToSrgbByte(base * 0.96);
      albedo[idx + 1] = linearToSrgbByte(base * 0.99);
      albedo[idx + 2] = linearToSrgbByte(base * 1.06);
      albedo[idx + 3] = 255;

      orm[idx + 0] = Math.round(ao * 255);
      orm[idx + 1] = Math.round(rough * 255);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }

  return {
    albedo: createGpuTexture(albedo, size, 1, "Basalt Deck Albedo"),
    normal: createGpuTexture(buildNormalFromHeight(height, size, 0.65), size, 2, "Basalt Deck Normal"),
    orm: createGpuTexture(orm, size, 2, "Basalt Deck ORM")
  };
}

/** Natural fractured alpine granite rock texture for sculpted foreground boulders & cliff outcrops. */
function buildGraniteRockSet(size = 512): MaterialTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const macro = fbmTile(u, v, 6, 4, 71);
      const ridge = 1 - Math.abs(fbmTile(u + 0.2, v - 0.1, 12, 3, 83) * 2 - 1);
      const fine = fbmTile(u, v, 32, 3, 97);
      const lichen = clamp01((macro - 0.58) * 3.5);

      const h = macro * 0.5 + ridge * ridge * 0.35 + fine * 0.15;
      height[y * size + x] = h;

      const base = 0.065 + macro * 0.048 + fine * 0.02;
      const r = base * (1 - lichen * 0.25) + 0.055 * lichen;
      const g = base * 1.02 * (1 - lichen * 0.15) + 0.072 * lichen;
      const b = base * 1.08 * (1 - lichen * 0.35) + 0.036 * lichen;
      const rough = clamp01(0.76 + (1 - ridge) * 0.18);
      const ao = clamp01(0.55 + 0.45 * h);

      const idx = (y * size + x) * 4;
      albedo[idx + 0] = linearToSrgbByte(r);
      albedo[idx + 1] = linearToSrgbByte(g);
      albedo[idx + 2] = linearToSrgbByte(b);
      albedo[idx + 3] = 255;

      orm[idx + 0] = Math.round(ao * 255);
      orm[idx + 1] = Math.round(rough * 255);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }

  return {
    albedo: createGpuTexture(albedo, size, 1, "Granite Rock Albedo"),
    normal: createGpuTexture(buildNormalFromHeight(height, size, 2.8), size, 2, "Granite Rock Normal"),
    orm: createGpuTexture(orm, size, 2, "Granite Rock ORM")
  };
}

/** Weathered alpine charred cedar timber for the minimalist lookout pergola slats. */
function buildDarkTimberSet(size = 512): MaterialTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const grain = fbmTile(u * 0.25, v * 2.0, 16, 4, 131);
      const streak = Math.sin((u * 34 + grain * 5.2) * Math.PI) * 0.5 + 0.5;
      const h = 0.4 + 0.35 * grain + 0.25 * streak;
      height[y * size + x] = h;

      const base = 0.055 + 0.035 * grain + 0.015 * streak;
      const rough = clamp01(0.62 + 0.24 * (1 - streak));
      const idx = (y * size + x) * 4;
      albedo[idx + 0] = linearToSrgbByte(base * 1.18);
      albedo[idx + 1] = linearToSrgbByte(base * 0.92);
      albedo[idx + 2] = linearToSrgbByte(base * 0.72);
      albedo[idx + 3] = 255;

      orm[idx + 0] = Math.round((0.7 + 0.3 * h) * 255);
      orm[idx + 1] = Math.round(rough * 255);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }

  return {
    albedo: createGpuTexture(albedo, size, 1, "Alpine Timber Albedo"),
    normal: createGpuTexture(buildNormalFromHeight(height, size, 1.3), size, 2, "Alpine Timber Normal"),
    orm: createGpuTexture(orm, size, 2, "Alpine Timber ORM")
  };
}

/** Multi-octave directional ocean swells + capillary wind ripples (eliminates flat mirror slab). */
function buildOceanWaterSet(size = 512, gentle = false): MaterialTextureSet {
  const albedo = new Uint8Array(size * size * 4);
  const orm = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  const waves: ReadonlyArray<readonly [number, number, number, number]> = gentle
    ? [
        [2, 1, 0.22, 0.3],
        [3, -2, 0.16, 1.7],
        [6, 4, 0.10, 2.9],
        [-8, 5, 0.06, 4.1]
      ]
    : [
        [2, 1, 0.34, 0.2],
        [3, -2, 0.26, 1.4],
        [5, 3, 0.20, 2.7],
        [-7, 4, 0.14, 0.9],
        [11, -6, 0.10, 3.8],
        [-13, -9, 0.07, 5.1],
        [19, 12, 0.045, 2.2]
      ];

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let h = 0;
      for (const [fx, fy, amp, phase] of waves) {
        const arg = (u * fx + v * fy) * Math.PI * 2 + phase;
        // Slightly peaked trochoidal wave crests (cos + 0.25*cos(2x))
        h += amp * (Math.sin(arg) + 0.22 * Math.cos(arg * 2.0));
      }
      const chop = fbmTile(u, v, gentle ? 8 : 16, 4, gentle ? 211 : 193) * (gentle ? 0.18 : 0.48);
      const micro = fbmTile(u, v, gentle ? 24 : 48, 3, gentle ? 241 : 229) * (gentle ? 0.08 : 0.22);
      const totalH = h * 0.35 + chop + micro;
      height[y * size + x] = totalH;

      const idx = (y * size + x) * 4;
      const depthTint = clamp01(0.5 + h * 0.22);
      const r = gentle ? 0.015 + depthTint * 0.006 : 0.008 + depthTint * 0.006;
      const g = gentle ? 0.022 + depthTint * 0.008 : 0.020 + depthTint * 0.012;
      const b = gentle ? 0.030 + depthTint * 0.010 : 0.036 + depthTint * 0.018;
      albedo[idx + 0] = linearToSrgbByte(r);
      albedo[idx + 1] = linearToSrgbByte(g);
      albedo[idx + 2] = linearToSrgbByte(b);
      albedo[idx + 3] = 255;

      // Physically plausible micro-wave roughness (eliminates blurry mirror artifacts while keeping sunlit sparkle)
      const rough = clamp01(gentle ? 0.075 + micro * 0.14 : 0.13 + chop * 0.12 + micro * 0.18);
      orm[idx + 0] = 255;
      orm[idx + 1] = Math.round(rough * 255);
      orm[idx + 2] = 0;
      orm[idx + 3] = 255;
    }
  }

  return {
    albedo: createGpuTexture(albedo, size, 1, gentle ? "Pool Water Albedo" : "Ocean Water Albedo"),
    normal: createGpuTexture(
      buildNormalFromHeight(height, size, gentle ? 0.65 : 2.6),
      size,
      2,
      gentle ? "Pool Water Normal" : "Ocean Water Normal"
    ),
    orm: createGpuTexture(orm, size, 2, gentle ? "Pool Water ORM" : "Ocean Water ORM")
  };
}

export function createShowcaseTextures(): ShowcaseTextureLibrary {
  return {
    basaltDeck: buildBasaltDeckSet(256),
    graniteRock: buildGraniteRockSet(256),
    darkTimber: buildDarkTimberSet(256),
    oceanWater: buildOceanWaterSet(512, false),
    poolWater: buildOceanWaterSet(256, true)
  };
}
