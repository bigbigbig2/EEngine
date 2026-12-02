import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { Texture } from "../../../engine/src/texture/Texture.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";
import { TextureImage } from "../../../engine/src/texture/TextureImage.ts";

/** Coastal observatory cliff elevation in meters above sea level. */
export const LOOKOUT_ELEVATION = 24.0;
/** Calm open sea level in meters. */
export const LAKE_ELEVATION = 0.0;

// Wide coastal basin: 6.4 km (X) x 5.2 km (Z) with a wide open central channel to the horizon.
export const TERRAIN_MIN_X = -3200.0;
export const TERRAIN_MAX_X = 3200.0;
export const TERRAIN_MIN_Z = -4400.0;
export const TERRAIN_MAX_Z = 800.0;

const GRID = 256;
const TEX_SIZE = 768;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function linearToSrgbByte(c: number): number {
  const v = clamp01(c);
  const s = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp01(s) * 255);
}

function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix + 374761, 668265263) ^ Math.imul(iz - 127412, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise2(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, octaves = 5): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += noise2(x * freq, z * freq) * amp;
    norm += amp;
    freq *= 2.05;
    amp *= 0.48;
  }
  return sum / norm;
}

function ridgedFbm(x: number, z: number, octaves = 5): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1.0 - Math.abs(noise2(x * freq, z * freq) * 2.0 - 1.0);
    sum += n * n * amp;
    norm += amp;
    freq *= 2.1;
    amp *= 0.5;
  }
  return sum / norm;
}

/**
 * Low, sweeping volcanic/basalt coastal headlands framing an open central ocean horizon.
 * Max ridge elevation is ~260–340 m at 2–3.5 km distance so 65–70% of the viewport remains open sky.
 */
export function sampleTerrainHeight(x: number, z: number): number {
  // Foreground cliff promontory supporting the observatory terrace at (0, 0)
  const cliffDist = Math.hypot(x * 0.72, (z - 18) * 1.15);
  const cliffMask = 1.0 - smoothstep(18, 95, cliffDist);
  const cliffH = cliffMask * (LOOKOUT_ELEVATION - 1.2);

  // Left coastal headland (west cape, ~2.2 km out, max ~290 m)
  const leftDx = (x + 1550) / 1050;
  const leftDz = (z + 1850) / 1150;
  const leftEnv = Math.exp(-(leftDx * leftDx + leftDz * leftDz));

  // Right distant island headland (east cape, ~2.8 km out, max ~340 m)
  const rightDx = (x - 1750) / 1150;
  const rightDz = (z + 2450) / 1250;
  const rightEnv = Math.exp(-(rightDx * rightDx + rightDz * rightDz));

  // Subtle far western sea stack / spit (~3.5 km out, max ~140 m)
  const spitDx = (x + 680) / 720;
  const spitDz = (z + 3200) / 620;
  const spitEnv = Math.exp(-(spitDx * spitDx + spitDz * spitDz));

  const ridge = ridgedFbm(x * 0.00085 + 3.1, z * 0.00085 - 1.7, 5);
  const detail = fbm(x * 0.0028 - 4.2, z * 0.0028 + 2.4, 4);
  const shape = 0.45 + 0.55 * ridge * (0.7 + 0.3 * detail);

  let h = -18.0;
  h = Math.max(h, -14.0 + leftEnv * 310.0 * shape);
  h = Math.max(h, -14.0 + rightEnv * 360.0 * shape);
  h = Math.max(h, -14.0 + spitEnv * 155.0 * shape);

  // Keep central horizon sea channel completely open (x in [-700, 700], z < -200)
  const channelClear = (1.0 - smoothstep(260, 820, Math.abs(x))) * smoothstep(-80, -320, z);
  h = h * (1.0 - channelClear) + -18.0 * channelClear;

  // Blend foreground promontory smoothly
  h = Math.max(h, cliffH - 18.0 * (1.0 - cliffMask));
  if (cliffDist < 26) {
    h = LOOKOUT_ELEVATION - 1.25;
  }
  return h;
}

export interface AlpineTerrainAsset {
  readonly geometry: Geometry;
  readonly albedoMap: Texture;
  readonly normalMap: Texture;
  readonly ormMap: Texture;
}

function makeTexture(width: number, height: number, data: Uint8Array, srgb: boolean): Texture {
  const sampler = Sampler2D.uint8(4, width, height);
  (sampler.data as Uint8Array).set(data);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = srgb ? 1 : 2;
  const texture = Texture.from(image);
  texture.minFilter = TextureFilterType.Linear;
  texture.magFilter = TextureFilterType.Linear;
  texture.mipmapFilter = TextureFilterType.Linear;
  texture.wrapS = 1;
  texture.wrapT = 1;
  return texture;
}

export function buildErodedAlpineTerrain(): AlpineTerrainAsset {
  const sizeX = TERRAIN_MAX_X - TERRAIN_MIN_X;
  const sizeZ = TERRAIN_MAX_Z - TERRAIN_MIN_Z;
  const dx = sizeX / (GRID - 1);
  const dz = sizeZ / (GRID - 1);

  const heights = new Float32Array(GRID * GRID);
  for (let iz = 0; iz < GRID; iz++) {
    const z = TERRAIN_MIN_Z + iz * dz;
    for (let ix = 0; ix < GRID; ix++) {
      const x = TERRAIN_MIN_X + ix * dx;
      heights[iz * GRID + ix] = sampleTerrainHeight(x, z);
    }
  }

  const positions = new Float32Array(GRID * GRID * 3);
  const normals = new Float32Array(GRID * GRID * 3);
  const uvs = new Float32Array(GRID * GRID * 2);

  for (let iz = 0; iz < GRID; iz++) {
    const z = TERRAIN_MIN_Z + iz * dz;
    const iz0 = Math.max(0, iz - 1);
    const iz1 = Math.min(GRID - 1, iz + 1);
    for (let ix = 0; ix < GRID; ix++) {
      const x = TERRAIN_MIN_X + ix * dx;
      const ix0 = Math.max(0, ix - 1);
      const ix1 = Math.min(GRID - 1, ix + 1);
      const idx = iz * GRID + ix;
      const h = heights[idx]!;
      positions[idx * 3] = x;
      positions[idx * 3 + 1] = h;
      positions[idx * 3 + 2] = z;

      const hx = (heights[iz * GRID + ix1]! - heights[iz * GRID + ix0]!) / Math.max((ix1 - ix0) * dx, 1e-4);
      const hz = (heights[iz1 * GRID + ix]! - heights[iz0 * GRID + ix]!) / Math.max((iz1 - iz0) * dz, 1e-4);
      const nx = -hx;
      const ny = 1.0;
      const nz = -hz;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);
      normals[idx * 3] = nx * invLen;
      normals[idx * 3 + 1] = ny * invLen;
      normals[idx * 3 + 2] = nz * invLen;

      uvs[idx * 2] = ix / (GRID - 1);
      uvs[idx * 2 + 1] = iz / (GRID - 1);
    }
  }

  const indices = new Uint32Array((GRID - 1) * (GRID - 1) * 6);
  let ptr = 0;
  for (let iz = 0; iz < GRID - 1; iz++) {
    for (let ix = 0; ix < GRID - 1; ix++) {
      const a = iz * GRID + ix;
      const b = a + 1;
      const c = a + GRID;
      const d = c + 1;
      indices[ptr++] = a;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "Coastal Headlands";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  const geometry = new Geometry(builder.toSourceGeometry({ sourceId: "coastal-headlands" }));

  // Clean basalt / coastal volcanic rock macro PBR maps (dark moody stone + subtle high-ridge scree)
  const albedo = new Uint8Array(TEX_SIZE * TEX_SIZE * 4);
  const normal = new Uint8Array(TEX_SIZE * TEX_SIZE * 4);
  const orm = new Uint8Array(TEX_SIZE * TEX_SIZE * 4);

  for (let ty = 0; ty < TEX_SIZE; ty++) {
    const v = ty / (TEX_SIZE - 1);
    const z = TERRAIN_MIN_Z + v * sizeZ;
    for (let tx = 0; tx < TEX_SIZE; tx++) {
      const u = tx / (TEX_SIZE - 1);
      const x = TERRAIN_MIN_X + u * sizeX;
      const h = sampleTerrainHeight(x, z);
      const hx = (sampleTerrainHeight(x + 8, z) - sampleTerrainHeight(x - 8, z)) / 16.0;
      const hz = (sampleTerrainHeight(x, z + 8) - sampleTerrainHeight(x, z - 8)) / 16.0;
      const slope = 1.0 - 1.0 / Math.hypot(hx, 1.0, hz);

      const n = fbm(x * 0.008 + 1.3, z * 0.008 - 2.1, 4);
      const moss = smoothstep(8, 70, h) * (1.0 - smoothstep(140, 230, h)) * (1.0 - smoothstep(0.18, 0.42, slope));
      const wetShore = 1.0 - smoothstep(0, 6, h);

      // Dark coastal basalt base
      let r = 0.065 + 0.03 * n;
      let g = 0.068 + 0.03 * n;
      let b = 0.074 + 0.03 * n;

      // Subtle muted lichen/coastal moss on gentler mid-slopes (desaturated, realistic)
      r = r * (1 - moss * 0.45) + 0.058 * (moss * 0.45);
      g = g * (1 - moss * 0.45) + 0.082 * (moss * 0.45);
      b = b * (1 - moss * 0.45) + 0.055 * (moss * 0.45);

      // Wet dark basalt near waterline
      const shoreDark = 1.0 - wetShore * 0.45;
      r *= shoreDark;
      g *= shoreDark;
      b *= shoreDark;

      const p = (ty * TEX_SIZE + tx) * 4;
      albedo[p] = linearToSrgbByte(r);
      albedo[p + 1] = linearToSrgbByte(g);
      albedo[p + 2] = linearToSrgbByte(b);
      albedo[p + 3] = 255;

      // Micro rock bump normal in tangent space
      const bnX = (fbm(x * 0.03 + 0.5, z * 0.03, 3) - 0.5) * 0.35;
      const bnY = (fbm(x * 0.03, z * 0.03 + 0.5, 3) - 0.5) * 0.35;
      const bnZ = Math.sqrt(Math.max(1.0 - bnX * bnX - bnY * bnY, 0.2));
      normal[p] = Math.round((bnX * 0.5 + 0.5) * 255);
      normal[p + 1] = Math.round((bnY * 0.5 + 0.5) * 255);
      normal[p + 2] = Math.round((bnZ * 0.5 + 0.5) * 255);
      normal[p + 3] = 255;

      const rough = clamp(0.88 - wetShore * 0.52 - n * 0.08, 0.25, 0.96);
      orm[p] = Math.round(clamp(0.75 + 0.25 * n, 0, 1) * 255);
      orm[p + 1] = Math.round(rough * 255);
      orm[p + 2] = 0;
      orm[p + 3] = 255;
    }
  }

  return {
    geometry,
    albedoMap: makeTexture(TEX_SIZE, TEX_SIZE, albedo, true),
    normalMap: makeTexture(TEX_SIZE, TEX_SIZE, normal, false),
    ormMap: makeTexture(TEX_SIZE, TEX_SIZE, orm, false)
  };
}
