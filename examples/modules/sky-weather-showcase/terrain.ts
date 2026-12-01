import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { Texture } from "../../../engine/src/texture/Texture.ts";
import { TextureFilterType } from "../../../engine/src/texture/TextureFilterType.ts";
import { TextureImage } from "../../../engine/src/texture/TextureImage.ts";

/** Lookout promontory elevation in meters. */
export const LOOKOUT_ELEVATION = 148.0;
/** Calm glacial lake water surface elevation in meters. */
export const LAKE_ELEVATION = 24.0;

// Uniform world-space terrain footprint: 5.2 km (X) x 4.4 km (Z).
// At 320x320 vertices, cell spacing is ~16.2 m (X) x 13.7 m (Z) EVERYWHERE —
// completely eliminating distant PS1 polygon shards while keeping build time < 200 ms.
export const TERRAIN_MIN_X = -2600.0;
export const TERRAIN_MAX_X = 2600.0;
export const TERRAIN_MIN_Z = -3400.0;
export const TERRAIN_MAX_Z = 1000.0;

const GRID = 320;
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

/** Smooth 2D value noise returning [value, d/dx, d/dz] for analytical slope-weighted erosion. */
function noise2Deriv(x: number, z: number): readonly [number, number, number] {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const dux = 30 * fx * fx * (fx - 1) * (fx - 1);
  const duz = 30 * fz * fz * (fz - 1) * (fz - 1);

  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);

  const k0 = a;
  const k1 = b - a;
  const k2 = c - a;
  const k3 = a - b - c + d;

  const val = k0 + k1 * ux + k2 * uz + k3 * ux * uz;
  const dx = (k1 + k3 * uz) * dux;
  const dz = (k2 + k3 * ux) * duz;
  return [val, dx, dz];
}

/**
 * Inigo Quilez / Giliam de Carpentier derivative-weighted eroded alpine ridged multifractal.
 * Rotates each octave by 37 deg to eliminate axis-aligned grid artifacts and damps high-frequency
 * octaves on flat plains while carving sharp knife-edge alpine aretes on peaks.
 */
function alpineRidgedEroded(x: number, z: number, octaves = 6): number {
  let sum = 0;
  let amp = 0.55;
  let px = x;
  let pz = z;
  let dxAcc = 0;
  let dzAcc = 0;
  let norm = 0;
  const cosR = 0.7986355; // cos(37 deg)
  const sinR = 0.601815;  // sin(37 deg)

  for (let i = 0; i < octaves; i++) {
    const [n, dnx, dnz] = noise2Deriv(px, pz);
    const centered = n * 2 - 1;
    const ridge = 1 - Math.abs(centered);
    const sign = centered >= 0 ? -1 : 1;
    const sharp = ridge * ridge;
    const drx = 2 * ridge * sign * dnx * 2;
    const drz = 2 * ridge * sign * dnz * 2;
    dxAcc += drx * amp;
    dzAcc += drz * amp;
    const slopeDamp = 1 / (1 + 0.45 * (dxAcc * dxAcc + dzAcc * dzAcc));
    sum += sharp * amp * slopeDamp;
    norm += amp;

    const nx = (px * cosR - pz * sinR) * 2.04 + 13.7;
    const nz = (px * sinR + pz * cosR) * 2.04 - 9.3;
    px = nx;
    pz = nz;
    amp *= 0.49;
  }
  return sum / norm;
}

function fbm2(x: number, z: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let px = x;
  let pz = z;
  let norm = 0;
  const cosR = 0.8;
  const sinR = 0.6;
  for (let i = 0; i < octaves; i++) {
    sum += noise2Deriv(px, pz)[0] * amp;
    norm += amp;
    const nx = (px * cosR - pz * sinR) * 2.02 + 5.1;
    const nz = (px * sinR + pz * cosR) * 2.02 - 7.4;
    px = nx;
    pz = nz;
    amp *= 0.5;
  }
  return sum / norm;
}

/** Deterministic PRNG (Mulberry32) for reproducible hydraulic raindrop erosion. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ridgeEnvelope(x: number, z: number, cx: number, cz: number, rx: number, rz: number, angleRad: number, h: number): number {
  const dx = x - cx;
  const dz = z - cz;
  const ca = Math.cos(angleRad);
  const sa = Math.sin(angleRad);
  const lx = (dx * ca + dz * sa) / rx;
  const lz = (-dx * sa + dz * ca) / rz;
  const d2 = lx * lx + lz * lz;
  // Steeper peaked ridge profile (pow 0.75 falloff) rather than soft rounded dome
  const base = Math.exp(-d2 * 1.15);
  return h * base * Math.pow(base, 0.25);
}

/** Evaluates the initial tectonic alpine massif before hydraulic erosion. */
function rawAlpineElevation(x: number, z: number): number {
  // Subtle tectonic domain warp so ridge chains bend organically
  const wx = x + 220 * (fbm2(x / 1200 + 2.3, z / 1200 - 1.1, 3) - 0.5);
  const wz = z + 200 * (fbm2(x / 1100 - 3.7, z / 1100 + 4.2, 3) - 0.5);

  // Broad glacial U-shaped lake valley winding north from the lookout (z = -180..-2000 m)
  const valleyCenterX = 165 * Math.sin(z / 460) - 90 * Math.sin(z / 1150);
  const valleyDist = Math.abs(wx - valleyCenterX);
  const valleyOpen = smoothstep(-80, -340, z) * smoothstep(-2450, -1650, z);
  const uValleyWall = smoothstep(140, 820, valleyDist);

  // Valley floor below lake elevation (14 m underwater) rising gently into subalpine foothills
  let h = 14 + 135 * uValleyWall * (1 - 0.3 * valleyOpen);

  // Flanking western & eastern alpine mountain ranges framing the glacial lake (realistic 380..620 m ridges)
  h += ridgeEnvelope(wx, wz, -1240, -1080, 740, 960, 0.35, 360);
  h += ridgeEnvelope(wx, wz, 1220, -1160, 720, 940, -0.32, 390);
  h += ridgeEnvelope(wx, wz, -1720, -2050, 980, 1080, 0.2, 560);
  h += ridgeEnvelope(wx, wz, 1680, -2150, 1020, 1120, -0.25, 590);

  // Graceful forested shoreline promontories jutting into the glacial lake (smooth depth layering)
  h += ridgeEnvelope(wx, wz, -620, -760, 380, 320, 0.48, 125);
  h += ridgeEnvelope(wx, wz, 690, -980, 410, 340, -0.42, 145);
  h += ridgeEnvelope(wx, wz, -540, -1580, 440, 360, 0.32, 185);

  // Grand backwall cathedral alpine massif (z = -2350..-3300 m, peaks 720..940 m -> subtends 12..16 deg
  // so the majestic jagged snow skyline sits in the middle third with 45-55% wide open sky above!)
  h += ridgeEnvelope(wx, wz, -860, -2820, 860, 680, 0.22, 680);
  h += ridgeEnvelope(wx, wz, 880, -2900, 920, 700, -0.18, 720);
  h += ridgeEnvelope(wx, wz, 40, -3040, 780, 640, 0.08, 790); // Hero central alpine peak!
  h += ridgeEnvelope(wx, wz, -1760, -2950, 920, 760, 0.15, 640);
  h += ridgeEnvelope(wx, wz, 1820, -2980, 940, 760, -0.12, 660);

  // Open eastern dawn valley pass so low morning sunlight pours cleanly across the glacial lake & peaks
  const dawnNotch = Math.exp(-(((wx - 920) / 560) ** 2 + ((wz + 1280) / 580) ** 2));
  h -= dawnNotch * 145;

  // Rear highland hills behind the lookout (+Z) for natural 360-degree orbit
  h += ridgeEnvelope(wx, wz, -680, 580, 580, 480, -0.3, 210);
  h += ridgeEnvelope(wx, wz, 740, 640, 620, 500, 0.28, 240);

  // Multi-scale derivative-weighted eroded alpine ridge sculpting (kept well below grid Nyquist to avoid stair-stepping)
  const macroRidge = alpineRidgedEroded(wx / 760 + 4.2, wz / 760 - 2.7, 5);
  const subRidge = alpineRidgedEroded(wx / 320 - 1.5, wz / 320 + 6.1, 3);
  const gentleRelief = fbm2(x / 120, z / 120, 3) - 0.5;

  // Carve sharp pyramidal ridges on high peaks while keeping lower forested hills & shoreline smooth and natural
  const mountainWeight = smoothstep(140, 480, h);
  h =
    h * (0.72 + 0.44 * macroRidge * (0.2 + 0.8 * mountainWeight)) +
    subRidge * 44 * mountainWeight +
    gentleRelief * 14;

  // Carve the glacial lake basin cleanly below LAKE_ELEVATION so water wraps naturally around shoreline spurs
  const lakeMask = Math.exp(-((valleyDist / 290) ** 2)) * smoothstep(-140, -440, z) * smoothstep(-2200, -1550, z);
  h = h * (1 - lakeMask * 0.78) + (LAKE_ELEVATION - 10) * (lakeMask * 0.78);

  // Blend in the elevated Lookout Promontory Ridge around (0, 0) at LOOKOUT_ELEVATION (148 m)
  const rLookout = Math.hypot(x / 1.35, (z - 12) / 1.0);
  if (rLookout < 190) {
    const ridgeBlend = 1 - smoothstep(42, 185, rLookout);
    const slopeDrop = smoothstep(18, 175, rLookout) * 95;
    const targetProm = LOOKOUT_ELEVATION - 0.5 - slopeDrop + gentleRelief * 7 * smoothstep(22, 85, rLookout);
    h = h * (1 - ridgeBlend) + targetProm * ridgeBlend;
    // Exact flat foundation pad beneath the minimalist lookout deck (|x| <= 11, z in [-9, 10])
    const padBlend = 1 - smoothstep(11, 24, Math.max(Math.abs(x), Math.abs(z - 0.5)));
    h = h * (1 - padBlend) + (LOOKOUT_ELEVATION - 0.45) * padBlend;
  }

  return h;
}

/** Runs fast particle hydraulic erosion + thermal talus relaxation directly on the height grid. */
function runHydraulicAndThermalErosion(
  heights: Float32Array,
  erosionAccum: Float32Array,
  depositionAccum: Float32Array,
  n: number,
  droplets: number
): void {
  const stride = n + 1;
  const rng = makeRng(20261202);

  // Protect the flat lookout deck pad from being eroded
  const cellX = (TERRAIN_MAX_X - TERRAIN_MIN_X) / n;
  const cellZ = (TERRAIN_MAX_Z - TERRAIN_MIN_Z) / n;
  const padCol = (0 - TERRAIN_MIN_X) / cellX;
  const padRow = (0 - TERRAIN_MIN_Z) / cellZ;

  const inertia = 0.28;
  const sedimentCapacityFactor = 3.2;
  const minSedimentCapacity = 0.01;
  const erodeSpeed = 0.28;
  const depositSpeed = 0.25;
  const evaporateSpeed = 0.025;
  const gravity = 4.0;
  const maxLifetime = 42;

  for (let d = 0; d < droplets; d++) {
    let posX = 2 + rng() * (n - 4);
    let posY = 2 + rng() * (n - 4);
    let dirX = 0;
    let dirY = 0;
    let speed = 1.0;
    let water = 1.0;
    let sediment = 0.0;

    for (let step = 0; step < maxLifetime; step++) {
      const ix = Math.floor(posX);
      const iy = Math.floor(posY);
      if (ix < 1 || ix >= n - 1 || iy < 1 || iy >= n - 1) break;

      // Skip droplets near the lookout pad
      if (Math.abs(ix - padCol) < 4 && Math.abs(iy - padRow) < 4) break;

      const fx = posX - ix;
      const fy = posY - iy;
      const idx = iy * stride + ix;

      const h00 = heights[idx]!;
      const h10 = heights[idx + 1]!;
      const h01 = heights[idx + stride]!;
      const h11 = heights[idx + stride + 1]!;

      const gradX = (h10 - h00) * (1 - fy) + (h11 - h01) * fy;
      const gradY = (h01 - h00) * (1 - fx) + (h11 - h10) * fx;
      const height = h00 * (1 - fx) * (1 - fy) + h10 * fx * (1 - fy) + h01 * (1 - fx) * fy + h11 * fx * fy;

      if (height <= LAKE_ELEVATION + 2) break;

      dirX = dirX * inertia - gradX * (1 - inertia);
      dirY = dirY * inertia - gradY * (1 - inertia);
      const len = Math.hypot(dirX, dirY);
      if (len < 1e-5) break;
      dirX /= len;
      dirY /= len;

      posX += dirX;
      posY += dirY;
      if (posX < 1 || posX >= n - 1 || posY < 1 || posY >= n - 1) break;

      const nix = Math.floor(posX);
      const niy = Math.floor(posY);
      const nfx = posX - nix;
      const nfy = posY - niy;
      const nidx = niy * stride + nix;
      const newHeight =
        heights[nidx]! * (1 - nfx) * (1 - nfy) +
        heights[nidx + 1]! * nfx * (1 - nfy) +
        heights[nidx + stride]! * (1 - nfx) * nfy +
        heights[nidx + stride + 1]! * nfx * nfy;

      const deltaH = newHeight - height;
      const capacity = Math.max(-deltaH * speed * water * sedimentCapacityFactor, minSedimentCapacity);

      if (sediment > capacity || deltaH > 0) {
        const deposit = deltaH > 0 ? Math.min(deltaH, sediment) : (sediment - capacity) * depositSpeed;
        sediment -= deposit;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        heights[idx] = heights[idx]! + deposit * w00;
        heights[idx + 1] = heights[idx + 1]! + deposit * w10;
        heights[idx + stride] = heights[idx + stride]! + deposit * w01;
        heights[idx + stride + 1] = heights[idx + stride + 1]! + deposit * w11;
        depositionAccum[idx] = depositionAccum[idx]! + deposit;
      } else {
        const erode = Math.min((capacity - sediment) * erodeSpeed, -deltaH);
        sediment += erode;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        heights[idx] = heights[idx]! - erode * w00;
        heights[idx + 1] = heights[idx + 1]! - erode * w10;
        heights[idx + stride] = heights[idx + stride]! - erode * w01;
        heights[idx + stride + 1] = heights[idx + stride + 1]! - erode * w11;
        erosionAccum[idx] = erosionAccum[idx]! + erode;
      }

      speed = Math.sqrt(Math.max(speed * speed + Math.max(-deltaH, 0) * gravity, 0.05));
      water *= 1 - evaporateSpeed;
    }
  }

  // 2 passes of gentle thermal talus relaxation to smooth jagged pits while preserving high ridges,
  // plus 3 gentle smoothing passes on low valley/shoreline slopes (< 210 m) for silky-smooth lakeshore!
  const maxTalus = 16.0;
  for (let pass = 0; pass < 2; pass++) {
    for (let r = 1; r < n; r++) {
      for (let c = 1; c < n; c++) {
        if (Math.abs(c - padCol) < 4 && Math.abs(r - padRow) < 4) continue;
        const i = r * stride + c;
        const h = heights[i]!;
        const neighbors = [i - 1, i + 1, i - stride, i + stride];
        for (const ni of neighbors) {
          const diff = h - heights[ni]!;
          if (diff > maxTalus) {
            const transfer = (diff - maxTalus) * 0.18;
            heights[i] = heights[i]! - transfer;
            heights[ni] = heights[ni]! + transfer;
            depositionAccum[ni] = depositionAccum[ni]! + transfer * 0.4;
          }
        }
      }
    }
  }
  const tmp = new Float32Array(heights.length);
  for (let pass = 0; pass < 3; pass++) {
    tmp.set(heights);
    for (let r = 1; r < n; r++) {
      for (let c = 1; c < n; c++) {
        if (Math.abs(c - padCol) < 4 && Math.abs(r - padRow) < 4) continue;
        const i = r * stride + c;
        const h = tmp[i]!;
        const lowWeight = 1 - smoothstep(130, 290, h);
        if (lowWeight <= 0.01) continue;
        const avg = (tmp[i - 1]! + tmp[i + 1]! + tmp[i - stride]! + tmp[i + stride]!) * 0.25;
        heights[i] = h + (avg - h) * (0.45 * lowWeight);
      }
    }
  }
}

export interface BakedAlpineTerrain {
  readonly geometry: Geometry;
  readonly albedoMap: Texture;
  readonly normalMap: Texture;
  readonly ormMap: Texture;
  readonly sampleHeight: (x: number, z: number) => number;
}

function makeTerrainTexture(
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
  tex.wrapS = 0; // clamp-to-edge for world-space macro map
  tex.wrapT = 0;
  tex.minFilter = TextureFilterType.Linear;
  tex.magFilter = TextureFilterType.Linear;
  tex.mipmapFilter = TextureFilterType.Linear;
  return tex;
}

/**
 * Generates a hydraulically-eroded 320x320 alpine valley & cathedral snow massif
 * PLUS 1024x1024 world-space macro Albedo + Normal + ORM maps (rock strata, eroded snow couloirs,
 * glacial scree fans, subalpine evergreen forest, and cavity AO).
 */
export function buildErodedAlpineTerrain(): BakedAlpineTerrain {
  const stride = GRID + 1;
  const count = stride * stride;
  const heights = new Float32Array(count);
  const erosion = new Float32Array(count);
  const deposition = new Float32Array(count);

  const spanX = TERRAIN_MAX_X - TERRAIN_MIN_X;
  const spanZ = TERRAIN_MAX_Z - TERRAIN_MIN_Z;
  const dxGrid = spanX / GRID;
  const dzGrid = spanZ / GRID;

  for (let row = 0; row <= GRID; row++) {
    const z = TERRAIN_MIN_Z + (row / GRID) * spanZ;
    for (let col = 0; col <= GRID; col++) {
      const x = TERRAIN_MIN_X + (col / GRID) * spanX;
      heights[row * stride + col] = rawAlpineElevation(x, z);
    }
  }

  runHydraulicAndThermalErosion(heights, erosion, deposition, GRID, 36000);

  // Bilinear sampler on the eroded height/erosion/deposition fields
  const sampleField = (field: Float32Array, u: number, v: number): number => {
    const gx = clamp(u * GRID, 0, GRID - 1.0001);
    const gz = clamp(v * GRID, 0, GRID - 1.0001);
    const ix = Math.floor(gx);
    const iz = Math.floor(gz);
    const fx = gx - ix;
    const fz = gz - iz;
    const i = iz * stride + ix;
    const a = field[i]!;
    const b = field[i + 1]!;
    const c = field[i + stride]!;
    const d = field[i + stride + 1]!;
    return (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz;
  };

  const sampleHeight = (x: number, z: number): number => {
    const u = (x - TERRAIN_MIN_X) / spanX;
    const v = (z - TERRAIN_MIN_Z) / spanZ;
    return sampleField(heights, u, v);
  };

  // 1. Build 320x320 Geometry (uniform UV in [0, 1] matching the 1024x1024 baked macro maps!)
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const indices = new Uint32Array(GRID * GRID * 6);

  for (let row = 0; row <= GRID; row++) {
    const v = row / GRID;
    const z = TERRAIN_MIN_Z + v * spanZ;
    for (let col = 0; col <= GRID; col++) {
      const u = col / GRID;
      const x = TERRAIN_MIN_X + u * spanX;
      const at = row * stride + col;
      const y = heights[at]!;

      const hL = heights[row * stride + Math.max(col - 1, 0)]!;
      const hR = heights[row * stride + Math.min(col + 1, GRID)]!;
      const hD = heights[Math.max(row - 1, 0) * stride + col]!;
      const hU = heights[Math.min(row + 1, GRID) * stride + col]!;
      const dhdx = (hR - hL) / (2 * dxGrid);
      const dhdz = (hU - hD) / (2 * dzGrid);
      const len = Math.hypot(dhdx, 1, dhdz);

      positions[at * 3 + 0] = x;
      positions[at * 3 + 1] = y;
      positions[at * 3 + 2] = z;

      normals[at * 3 + 0] = -dhdx / len;
      normals[at * 3 + 1] = 1 / len;
      normals[at * 3 + 2] = -dhdz / len;

      uvs[at * 2 + 0] = u;
      uvs[at * 2 + 1] = v;

      if (row < GRID && col < GRID) {
        const b = at + stride;
        const i6 = (row * GRID + col) * 6;
        indices[i6 + 0] = at;
        indices[i6 + 1] = b;
        indices[i6 + 2] = at + 1;
        indices[i6 + 3] = at + 1;
        indices[i6 + 4] = b;
        indices[i6 + 5] = b + 1;
      }
    }
  }

  const builder = new GeometryBuilder();
  builder.name = "Alpine Eroded Terrain";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  const geometry = new Geometry(builder.toSourceGeometry({ sourceId: "alpine-eroded-terrain" }));

  // 2. Bake 1024x1024 World-Space Macro Albedo + Detail Normal + ORM Maps
  const texPixels = TEX_SIZE * TEX_SIZE;
  const microH = new Float32Array(texPixels);
  const albedoBytes = new Uint8Array(texPixels * 4);
  const normalBytes = new Uint8Array(texPixels * 4);
  const ormBytes = new Uint8Array(texPixels * 4);

  const dxTex = spanX / TEX_SIZE;
  const dzTex = spanZ / TEX_SIZE;

  // First pass: smooth upsampled height + natural fine rock relief (NO harsh vertical cliff sin-stripes!)
  for (let py = 0; py < TEX_SIZE; py++) {
    const v = (py + 0.5) / TEX_SIZE;
    const z = TERRAIN_MIN_Z + v * spanZ;
    for (let px = 0; px < TEX_SIZE; px++) {
      const u = (px + 0.5) / TEX_SIZE;
      const x = TERRAIN_MIN_X + u * spanX;
      const baseH = sampleField(heights, u, v);
      const microRock = (fbm2(x / 46, z / 46, 3) - 0.5) * 3.2;
      const detailWeight = smoothstep(45, 220, baseH);
      microH[py * TEX_SIZE + px] = baseH + microRock * detailWeight;
    }
  }

  // Second pass: shade realistic biomes, snow couloirs, dark granite strata, evergreen canopy & clean tangent normals
  for (let py = 0; py < TEX_SIZE; py++) {
    const v = (py + 0.5) / TEX_SIZE;
    const z = TERRAIN_MIN_Z + v * spanZ;
    const py0 = Math.max(py - 1, 0);
    const py1 = Math.min(py + 1, TEX_SIZE - 1);
    for (let px = 0; px < TEX_SIZE; px++) {
      const u = (px + 0.5) / TEX_SIZE;
      const x = TERRAIN_MIN_X + u * spanX;
      const px0 = Math.max(px - 1, 0);
      const px1 = Math.min(px + 1, TEX_SIZE - 1);

      const idx = py * TEX_SIZE + px;
      const y = microH[idx]!;
      const ero = sampleField(erosion, u, v);
      const dep = sampleField(deposition, u, v);

      const hL = microH[py * TEX_SIZE + px0]!;
      const hR = microH[py * TEX_SIZE + px1]!;
      const hD = microH[py0 * TEX_SIZE + px]!;
      const hU = microH[py1 * TEX_SIZE + px]!;

      const bL = sampleField(heights, Math.max(u - 1 / TEX_SIZE, 0), v);
      const bR = sampleField(heights, Math.min(u + 1 / TEX_SIZE, 1), v);
      const bD = sampleField(heights, u, Math.max(v - 1 / TEX_SIZE, 0));
      const bU = sampleField(heights, u, Math.min(v + 1 / TEX_SIZE, 1));

      const dhdx = (hR - hL) / (2 * dxTex);
      const dhdz = (hU - hD) / (2 * dzTex);
      const len = Math.hypot(dhdx, 1, dhdz);
      const ny = 1 / len;
      const slope = 1 - ny;

      // Clean bounded tangent-space micro-normal perturbation (prevents grazing specular glitches on steep cliffs)
      const ddx = clamp(((hR - hL) - (bR - bL)) / (2 * dxTex), -0.45, 0.45);
      const ddz = clamp(((hU - hD) - (bU - bD)) / (2 * dzTex), -0.45, 0.45);
      const dLen = Math.hypot(ddx * 0.85, ddz * 0.85, 1.0);
      const tnx = (-ddx * 0.85) / dLen;
      const tny = (-ddz * 0.85) / dLen;
      const tnz = 1.0 / dLen;

      // Local concavity (Laplacian) -> concave gullies collect snow & cavity AO
      const laplacian = (hL + hR + hD + hU) * 0.25 - y;
      const gullyMask = clamp01(ero * 0.16 + smoothstep(0.12, 1.8, laplacian) * 0.72);
      const screeMask = clamp01(dep * 0.2);

      const nMacro = fbm2(x / 240 + 7.1, z / 240 - 4.3, 3);
      const nCanopy = fbm2(x / 22 - 3.2, z / 22 + 5.7, 2);
      const strataBand = 0.88 + 0.12 * Math.sin(y * 0.14 + nMacro * 5.0);

      // 1. Subalpine dark evergreen conifer forest (below 340 m)
      const forestShade = 0.72 + 0.5 * nCanopy;
      const forestR = 0.022 * forestShade;
      const forestG = 0.056 * forestShade;
      const forestB = 0.024 * forestShade;

      // 2. Alpine tundra / sedge meadow (290..460 m)
      const meadowR = 0.068 + nMacro * 0.03;
      const meadowG = 0.082 + nMacro * 0.028;
      const meadowB = 0.042 + nMacro * 0.016;

      const treeLine = smoothstep(260 + (nMacro - 0.5) * 70, 415, y);
      let r = forestR * (1 - treeLine) + meadowR * treeLine;
      let g = forestG * (1 - treeLine) + meadowG * treeLine;
      let b = forestB * (1 - treeLine) + meadowB * treeLine;
      let rough = 0.94;

      // 3. Glacial shoreline pebble & scree talus fans (narrow strip right at water's edge)
      const shoreMask = smoothstep(LAKE_ELEVATION + 11, LAKE_ELEVATION + 2.0, y);
      const talusBlend = clamp01(screeMask * 0.32 + shoreMask * 0.8);
      const talusR = 0.082 + nCanopy * 0.028;
      const talusG = 0.084 + nCanopy * 0.026;
      const talusB = 0.082 + nCanopy * 0.026;
      r = r * (1 - talusBlend) + talusR * talusBlend;
      g = g * (1 - talusBlend) + talusG * talusBlend;
      b = b * (1 - talusBlend) + talusB * talusBlend;

      // 4. Stratified alpine granite / slate cliff rock on steeper faces & high peaks
      const rockMask = clamp01(
        smoothstep(0.24, 0.44, slope) + smoothstep(380, 560, y) * 0.85 + (nMacro - 0.5) * 0.12
      );
      const rockR = (0.088 + nCanopy * 0.044) * strataBand;
      const rockG = (0.093 + nCanopy * 0.044) * strataBand;
      const rockB = (0.102 + nCanopy * 0.048) * strataBand;
      r = r * (1 - rockMask) + rockR * rockMask;
      g = g * (1 - rockMask) + rockG * rockMask;
      b = b * (1 - rockMask) + rockB * rockMask;
      rough = rough * (1 - rockMask) + (0.86 + 0.08 * nCanopy) * rockMask;

      // 5. Realistic alpine snow: caps upper peaks & streaks DOWN dark eroded gullies/couloirs!
      const snowAlt = y + gullyMask * 175 + (nMacro - 0.5) * 110;
      const snowSlopeHold = smoothstep(0.42 + gullyMask * 0.18, 0.12, slope);
      const snowMask = clamp01(smoothstep(415, 610, snowAlt) * snowSlopeHold);
      const snowR = 0.8;
      const snowG = 0.83;
      const snowB = 0.88;
      r = r * (1 - snowMask) + snowR * snowMask;
      g = g * (1 - snowMask) + snowG * snowMask;
      b = b * (1 - snowMask) + snowB * snowMask;
      rough = rough * (1 - snowMask) + 0.68 * snowMask;

      // Wet dark shoreline darkening near the glacial lake
      const wetShore = smoothstep(LAKE_ELEVATION + 5.5, LAKE_ELEVATION + 0.4, y);
      r *= 1 - wetShore * 0.45;
      g *= 1 - wetShore * 0.45;
      b *= 1 - wetShore * 0.45;
      rough = rough * (1 - wetShore) + 0.24 * wetShore;

      const ao = clamp(1.0 - gullyMask * 0.22 - slope * 0.12, 0.55, 1.0);

      const o = idx * 4;
      albedoBytes[o + 0] = linearToSrgbByte(r);
      albedoBytes[o + 1] = linearToSrgbByte(g);
      albedoBytes[o + 2] = linearToSrgbByte(b);
      albedoBytes[o + 3] = 255;

      normalBytes[o + 0] = Math.round(clamp01(tnx * 0.5 + 0.5) * 255);
      normalBytes[o + 1] = Math.round(clamp01(tny * 0.5 + 0.5) * 255);
      normalBytes[o + 2] = Math.round(clamp01(tnz * 0.5 + 0.5) * 255);
      normalBytes[o + 3] = 255;

      ormBytes[o + 0] = Math.round(ao * 255);
      ormBytes[o + 1] = Math.round(clamp01(rough) * 255);
      ormBytes[o + 2] = 0;
      ormBytes[o + 3] = 255;
    }
  }

  return {
    geometry,
    albedoMap: makeTerrainTexture(albedoBytes, TEX_SIZE, 1, "Alpine Macro Albedo"),
    normalMap: makeTerrainTexture(normalBytes, TEX_SIZE, 2, "Alpine Macro Normal"),
    ormMap: makeTerrainTexture(ormBytes, TEX_SIZE, 2, "Alpine Macro ORM"),
    sampleHeight
  };
}
