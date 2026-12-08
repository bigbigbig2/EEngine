/**
 * EEngine Foliage Lab v3 — AAA Hydraulic-Eroded Alpine Mountain-Valley Cooker.
 *
 * Builds a complete, cinematic 2.4 km x 2.4 km WebGPU AAA vegetation & alpine wilderness
 * showcase with zero artificial cut-slopes in scenic views:
 *   - 512x512 Tectonic Ridged Multifractal + 80,000-droplet Particle Hydraulic Erosion +
 *     Thermal Talus Erosion alpine mountain massif (up to ~475 m peaks, V-shaped gullies,
 *     exposed granite crags above timberline, sinuous mountain creek).
 *   - 4K Macro Albedo + 2K Macro Normal + 1K Linear Splat Map + 3x 1K PolyHaven Photogrammetry
 *     Detail PBR carrier layers (leafy_grass, forrest_ground_03, aerial_rocks_04) for ~0.8 cm/texel
 *     near ground relief via native AppearanceGraphBuilder.
 *   - Shimmering PBR Alpine Mountain Creek water ribbon + 3 clustered PolyHaven alpine granite
 *     boulder species + fallen mossy oak logs.
 *   - 12 curated un-decimated AAA botanical species harmonized to a deep filmic Pacific Northwest /
 *     Alpine National Park palette + 8x8 @ 256px (exact 2048x2048 power-of-2) 2x2 SSAA Volumetric
 *     Octahedral Impostors + NVTT Bilinear Mip Alpha Coverage Preservation.
 *   - 4 real PolyHaven 3D Photogrammetry GroundCover mesh prototypes (grass_tall_a/b, grass_seed_c,
 *     fern_woodland) packed into ground-cover-baked.bin.gz alongside feathered density maps.
 *   - Secluded Zone B (12-Species Museum, SW behind ridge) & Zone C (1.2 km LOD Runway, SE behind ridge)
 *     completely hidden from all natural scenic alpine viewpoints.
 *
 * Usage:
 *   node examples/modules/foliage-lab/prepare.mjs [--force] [--force-impostors]
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const rootRaw = resolve(here, "../../..");
const root = /^[a-z]:/.test(rootRaw) ? rootRaw[0].toUpperCase() + rootRaw.slice(1) : rootRaw;

const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");
const { MeshoptSimplifier } = createRequire(resolve(root, "engine/package.json"))("meshoptimizer");
await MeshoptSimplifier.ready;

const SOURCES_DIR = resolve(root, ".local/assets/foliage-lab-sources");
const BLENDER_CITY_MODELS = resolve(root, ".local/assets/blender-city/models");
const BLENDER_CITY_TEX = resolve(root, ".local/assets/blender-city/textures");
const WORK_DIR = resolve(root, ".local/assets/.cook-foliage-lab-v3");
const PREP_TEX = join(WORK_DIR, "prepared-textures");
const SUB_GLB_DIR = join(WORK_DIR, "sub-glbs");
const SUB_REL_DIR = join(WORK_DIR, "sub-releases");
const COMP_DIR = join(WORK_DIR, "composed-tiers");
const OUT_DIR = process.env.FOLIAGE_LAB_COOKED_DIR
  ? resolve(process.env.FOLIAGE_LAB_COOKED_DIR)
  : resolve(root, ".local/assets/foliage-lab-cooked");

const COMPILER_STORE = process.env.EENGINE_ASSET_COMPILER_STORE
  ? resolve(process.env.EENGINE_ASSET_COMPILER_STORE)
  : join(WORK_DIR, "compiler-store");
process.env.EENGINE_ASSET_COMPILER_STORE = COMPILER_STORE;
process.env.EENGINE_IMAGE_QUALITY ??= "high";

const [
  { cookOfflineScene },
  { composeAssetReleases },
  { publishScenePackage },
  { verifyAssetRelease },
  { readBlob },
] = await Promise.all([
  import(pathToFileURL(resolve(root, "engine/tools/cook-offline-scene.mjs")).href),
  import(pathToFileURL(resolve(root, "engine/tools/compose-asset-releases.mjs")).href),
  import(pathToFileURL(resolve(root, "engine/tools/extreme-web-asset/scene-package.mjs")).href),
  import(pathToFileURL(resolve(root, "engine/tools/offline-release-verifier.mjs")).href),
  import(pathToFileURL(resolve(root, "engine/tools/asset-release-accounting.mjs")).href),
]);

const flags = new Set(process.argv.slice(2));
const FORCE = flags.has("--force");
const FORCE_IMPOSTORS = FORCE || flags.has("--force-impostors");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// Restrained chlorophyll transmittance — keeps forest backlit glow lush without chalky washout
const FOLIAGE_SSS = Object.freeze({
  translucencyColor: [0.76, 0.94, 0.22],
  translucencyWeight: 0.50,
  subsurfacePower: 5.0,
  subsurfaceThickness: 0.26,
});

// =========================================================================
// 12 Curated Un-Decimated AAA Species — Unified Deep Filmic Alpine Palette
// =========================================================================
const SPECIES_CATALOG_SPEC = [
  // Stratum 1: Alpine & Valley Conifers (3)
  {
    name: "Spruce_Blue",
    file: "spruce_blue.glb",
    label: "高山冷杉 (Alpine Spruce)",
    category: "针叶乔木",
    targetHeight: 16.5,
    rootSink: 0.18,
    alphaCutoff: 0.30,
    leafRoughness: 0.76,
    leafTint: [0.68, 0.74, 0.42],
    museumCamDist: 38,
    museumCamY: 8.6,
    museumTargetY: 7.4,
  },
  {
    name: "Pine_Mountain",
    file: "pine_mountain.glb",
    label: "山地高松 (Mountain Pine)",
    category: "针叶乔木",
    targetHeight: 18.0,
    rootSink: 0.25,
    alphaCutoff: 0.30,
    leafRoughness: 0.76,
    leafTint: [0.74, 0.79, 0.56],
    museumCamDist: 40,
    museumCamY: 9.2,
    museumTargetY: 8.2,
  },
  {
    name: "Cypress_Valley",
    file: "cypress_valley.glb",
    label: "河谷冷柏 (Valley Cypress)",
    category: "针叶乔木",
    targetHeight: 15.8,
    rootSink: 0.16,
    alphaCutoff: 0.32,
    leafRoughness: 0.74,
    leafTint: [0.68, 0.75, 0.52],
    mergeBarkSubmeshes: true,
    museumCamDist: 36,
    museumCamY: 8.2,
    museumTargetY: 7.2,
  },
  // Stratum 2: Hero Broadleaf Canopy (4)
  {
    name: "Oak_White",
    file: "oak_white.glb",
    label: "北美白橡 (SpeedTree White Oak)",
    category: "主力阔叶",
    targetHeight: 15.8,
    rootSink: 1.42,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.74, 0.78, 0.56],
    dropCapMats: true,
    museumCamDist: 40,
    museumCamY: 8.2,
    museumTargetY: 7.2,
  },
  {
    name: "Linden_Euro",
    file: "linden_euro.glb",
    label: "欧洲椴树 (SpeedTree Linden)",
    category: "主力阔叶",
    targetHeight: 14.2,
    rootSink: 0.18,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.76, 0.80, 0.55],
    dropCapMats: true,
    museumCamDist: 36,
    museumCamY: 7.4,
    museumTargetY: 6.6,
  },
  {
    name: "Maple_Red",
    file: "maple_red.glb",
    label: "北美红枫 (SpeedTree Red Maple)",
    category: "主力阔叶",
    targetHeight: 13.8,
    rootSink: 1.95,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.76, 0.78, 0.54],
    dropCapMats: true,
    museumCamDist: 36,
    museumCamY: 7.2,
    museumTargetY: 6.4,
  },
  {
    name: "Birch_Silver",
    file: "birch_silver.glb",
    label: "垂枝白桦 (TheGrove Silver Birch)",
    category: "主力阔叶",
    targetHeight: 13.8,
    rootSink: 0.28,
    alphaCutoff: 0.48,
    leafRoughness: 0.74,
    leafTint: [0.80, 0.82, 0.52],
    theGroveBirchWoodSimplify: 10000,
    museumCamDist: 35,
    museumCamY: 7.2,
    museumTargetY: 6.4,
  },
  // Stratum 3: Accent & Mid-Canopy Deciduous (2)
  {
    name: "Maple_Airy",
    file: "maple_airy.glb",
    label: "舒枝浅枫 (Airy Forest Maple)",
    category: "中层阔叶",
    targetHeight: 12.6,
    rootSink: 0.16,
    alphaCutoff: 0.32,
    leafRoughness: 0.74,
    leafTint: [0.76, 0.79, 0.52],
    museumCamDist: 34,
    museumCamY: 6.8,
    museumTargetY: 6.0,
  },
  {
    name: "Maple_Japanese",
    file: "maple_japanese.glb",
    label: "溪畔秋枫 (Autumn Japanese Maple)",
    category: "中层阔叶",
    targetHeight: 8.4,
    rootSink: 0.68,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.92, 0.62, 0.44],
    dropCapMats: true,
    museumCamDist: 26,
    museumCamY: 4.8,
    museumTargetY: 4.0,
  },
  // Stratum 4: Understory Shrubs & Woodland Ferns (3)
  {
    name: "Azalea_Bloom",
    file: "azalea_bloom.glb",
    label: "野山杜鹃 (Wild Woodland Azalea)",
    category: "林下灌木",
    targetHeight: 1.85,
    rootSink: 0.08,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.72, 0.78, 0.64],
    dropCapMats: true,
    museumCamDist: 10.5,
    museumCamY: 1.5,
    museumTargetY: 0.95,
  },
  {
    name: "Fern_Boston",
    file: "fern_boston.glb",
    label: "林下波士顿蕨 (Boston Fern)",
    category: "林下灌木",
    targetHeight: 1.15,
    rootSink: 0.06,
    alphaCutoff: 0.30,
    leafRoughness: 0.70,
    leafTint: [0.70, 0.78, 0.52],
    museumCamDist: 8.5,
    museumCamY: 1.1,
    museumTargetY: 0.55,
  },
  {
    name: "Hedge_Woodland",
    file: "hedge_woodland.glb",
    label: "林缘野灌丛 (Wild Woodland Shrub)",
    category: "林下灌木",
    targetHeight: 1.65,
    rootSink: 0.10,
    alphaCutoff: 0.32,
    leafRoughness: 0.72,
    leafTint: [0.70, 0.77, 0.52],
    dropCapMats: true,
    dropDefaultMat: true,
    organicShrubSculpt: true,
    museumCamDist: 10.0,
    museumCamY: 1.4,
    museumTargetY: 0.85,
  },
];

// =========================================================================
// Deterministic PRNG & Multi-Octave Geological Noise
// =========================================================================
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let t = Math.imul(s ^ (s >>> 16), 0x21f0aaad);
    t = Math.imul(t ^ (t >>> 15), 0x735a2d97);
    return ((t ^ (t >>> 15)) >>> 0) / 4294967296;
  };
}

function hash2i(ix, iz, salt = 0) {
  let h = (Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(salt | 0, 1442695041)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function valueNoise2D(x, z, scale, salt = 0) {
  const px = x / scale;
  const pz = z / scale;
  const ix = Math.floor(px);
  const iz = Math.floor(pz);
  const fx = px - ix;
  const fz = pz - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2i(ix, iz, salt);
  const b = hash2i(ix + 1, iz, salt);
  const c = hash2i(ix, iz + 1, salt);
  const d = hash2i(ix + 1, iz + 1, salt);
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz;
}

function fbm2D(x, z, baseScale, octaves = 4, salt = 0) {
  let sum = 0, amp = 0.5, norm = 0, sc = baseScale;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise2D(x, z, sc, salt + o * 97) * amp;
    norm += amp;
    sc *= 0.5;
    amp *= 0.5;
  }
  return sum / norm;
}

/** Sharp alpine ridged multifractal noise (Musgrave / Kenton) with domain warping. */
function ridgedMultifractal2D(x, z, baseScale, octaves = 6, salt = 0) {
  const wx = (fbm2D(x + 190, z - 310, baseScale * 0.9, 3, salt + 501) - 0.5) * baseScale * 0.55;
  const wz = (fbm2D(x - 270, z + 140, baseScale * 0.9, 3, salt + 709) - 0.5) * baseScale * 0.55;
  let sum = 0;
  let amp = 0.52;
  let weight = 1.0;
  let norm = 0;
  let sc = baseScale;
  let px = x + wx;
  let pz = z + wz;
  for (let o = 0; o < octaves; o++) {
    const n = valueNoise2D(px, pz, sc, salt + o * 131);
    let signal = 1.0 - Math.abs(n * 2.0 - 1.0);
    signal = signal * signal * weight;
    weight = clamp(signal * 1.9, 0.15, 1.0);
    sum += signal * amp;
    norm += amp;
    // Slight octave rotation removes grid-aligned ridge artifacts
    const rx = px * 0.80 - pz * 0.60;
    const rz = px * 0.60 + pz * 0.80;
    px = rx;
    pz = rz;
    sc *= 0.48;
    amp *= 0.50;
  }
  return sum / norm;
}

// =========================================================================
// 512x512 Hydraulic-Eroded Alpine Mountain-Valley Heightfield & Masks
// =========================================================================
const WORLD_HALF = 1200;
const WORLD_SIZE = WORLD_HALF * 2;
const HF_RES = 512;

// Sinuous alpine river path descending gently from North (-Z) to South (+Z)
function creekCenterX(z) {
  return -48 * Math.sin(z * 0.0044 + 0.3) + 26 * Math.cos(z * 0.0092 - 0.7) - 18 * smoothstep(-200, -700, z);
}

function creekWaterY(z) {
  // Smooth downstream gradient: y ~ 24m at z=-620 down to y ~ 7.5m at z=+680
  const t = clamp((680 - z) / 1300, 0, 1);
  return 7.5 + t * 14.0 + Math.pow(t, 2.2) * 8.0;
}

function creekHalfWidth(z) {
  const n = valueNoise2D(z * 0.8, 17.3, 95, 419);
  return 9.5 + n * 7.0 + smoothstep(-100, 520, z) * 4.5;
}

// Secluded Zone B (12-Species Museum) tucked cleanly behind SW forested ridge (zero cut in scenic views!)
const MUSEUM_CENTER_X = -860;
const MUSEUM_Z_MIN = 150;
const MUSEUM_Z_MAX = 730;
const MUSEUM_ELEV = 74.0;

function museumMask(x, z) {
  const mx = smoothstep(175, 88, Math.abs(x - MUSEUM_CENTER_X));
  const mz = smoothstep(370, 295, Math.abs(z - (MUSEUM_Z_MIN + MUSEUM_Z_MAX) * 0.5));
  return mx * mz;
}

// Secluded Zone C (1.2 km LOD Runway) tucked cleanly behind SE forested ridge
const RUNWAY_CENTER_X = 885;
const RUNWAY_Z_START = 740; // 0m marker at south, runs north to z = -460 (1200m)
const RUNWAY_ELEV = 82.0;

function runwayMask(x, z) {
  const rx = smoothstep(155, 62, Math.abs(x - RUNWAY_CENTER_X));
  const rz = smoothstep(715, 620, Math.abs(z - 140));
  return rx * rz;
}

function buildErodedAlpineTerrainField() {
  console.log("[foliage-lab] Sculpting 512x512 Ridged Multifractal Alpine Range + 80K Hydraulic Erosion...");
  const t0 = performance.now();
  const hGrid = new Float32Array(HF_RES * HF_RES);
  const flowGrid = new Float32Array(HF_RES * HF_RES);

  // 1. Tectonic Ridged Multifractal Alpine Uplift + Overlapping Valley Spurs
  for (let gz = 0; gz < HF_RES; gz++) {
    const z = -WORLD_HALF + (gz / (HF_RES - 1)) * WORLD_SIZE;
    const cx = creekCenterX(z);
    const wY = creekWaterY(z);
    for (let gx = 0; gx < HF_RES; gx++) {
      const x = -WORLD_HALF + (gx / (HF_RES - 1)) * WORLD_SIZE;
      const distCreek = Math.abs(x - cx);

      // Primary sharp alpine ridge structure (6-octave domain-warped ridged multifractal)
      const ridgeMajor = ridgedMultifractal2D(x + 140, z - 80, 640, 6, 31);
      const ridgeSecondary = ridgedMultifractal2D(x - 320, z + 210, 260, 5, 89);
      const foothillRoll = fbm2D(x + 55, z + 190, 310, 4, 157);

      // North & Northwest towering alpine peaks (rising dramatically up to ~480 m!)
      const northMassif = smoothstep(-80, -1080, z);
      const nwPeak = Math.exp(-((x + 360) ** 2 / (480 ** 2) + (z + 820) ** 2 / (380 ** 2)));
      const nePeak = Math.exp(-((x - 420) ** 2 / (520 ** 2) + (z + 880) ** 2 / (420 ** 2)));
      const centerBackPeak = Math.exp(-((x + 20) ** 2 / (360 ** 2) + (z + 1040) ** 2 / (310 ** 2)));

      // Diagonal overlapping foothill spurs descending toward central valley from West & East
      const valleyWall = smoothstep(55, 620, distCreek);
      const spurWave = 0.55 + 0.45 * Math.sin(z * 0.0085 + (x < cx ? 0.6 : -1.2) + foothillRoll * 2.2);
      const lateralRidges = valleyWall * (62 + 108 * ridgeMajor * spurWave + 28 * ridgeSecondary);

      // Grand background alpine massif (peaks soaring naturally to ~440-490m!)
      const alpineMassif =
        northMassif * (78 + 165 * Math.pow(ridgeMajor, 1.15) + 42 * ridgeSecondary) +
        (nwPeak * 135 + nePeak * 120 + centerBackPeak * 160) * (0.45 + 0.72 * ridgeMajor);

      // Shield ridges hiding SW Museum (at x=-860) and SE Runway (at x=+885) from main central valley!
      const swShield = Math.exp(-((x + 530) ** 2 / (155 ** 2) + (z - 390) ** 2 / (460 ** 2))) * (72 + 44 * ridgeSecondary);
      const seShield = Math.exp(-((x - 565) ** 2 / (155 ** 2) + (z - 140) ** 2 / (620 ** 2))) * (76 + 44 * ridgeSecondary);

      // Rolling sunlit valley meadow floor flanking the creek
      const meadowFloor = wY + 2.2 + smoothstep(14, 95, distCreek) * (6.0 + foothillRoll * 12.0);
      let h = meadowFloor + lateralRidges + alpineMassif + swShield + seShield;

      // Soften gently on far southern edge behind camera so perimeter stays natural
      const southRim = smoothstep(680, 1180, z) * (48 + 64 * ridgeMajor);
      h += southRim;

      // Carve alpine creek channel (steep riverbanks, flat submerged pebble bed)
      const cSpan = smoothstep(740, 620, Math.abs(z - 20));
      const cHw = creekHalfWidth(z);
      const riverBed = (1 - smoothstep(cHw * 0.62, cHw * 1.65, distCreek)) * cSpan;
      const riverTerrace = (1 - smoothstep(cHw * 1.4, cHw * 4.2, distCreek)) * cSpan;
      const targetTerrace = wY + 1.5 + (foothillRoll - 0.5) * 2.2;
      h = lerp(h, targetTerrace, riverTerrace * 0.85);
      h = lerp(h, wY - 1.9, riverBed);

      hGrid[gz * HF_RES + gx] = h;
    }
  }

  // 2. 80,000-Droplet Particle Hydraulic Erosion in normalized [0..1] elevation space
  // (classic Beyer/Lague stability: prevents meter-scale velocity blowups while carving crisp alpine gullies!)
  const EROSION_H_SCALE = 480.0;
  for (let i = 0; i < hGrid.length; i++) hGrid[i] /= EROSION_H_SCALE;

  const rng = makeRng(20261207);
  const brushOffsets = [];
  const brushWeights = [];
  const radius = 3;
  let wSum = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const d = Math.hypot(dx, dy);
      if (d <= radius) {
        const w = Math.max(0, 1 - d / radius);
        brushOffsets.push([dx, dy]);
        brushWeights.push(w);
        wSum += w;
      }
    }
  }
  for (let i = 0; i < brushWeights.length; i++) brushWeights[i] /= wSum;

  const inertia = 0.14;
  const sedimentCapacityFactor = 4.2;
  const minCapacity = 0.008;
  const erodeSpeed = 0.28;
  const depositSpeed = 0.28;
  const evaporateSpeed = 0.020;
  const gravity = 4.0;
  const maxSteps = 44;

  for (let drop = 0; drop < 80000; drop++) {
    let px = 4 + rng() * (HF_RES - 9);
    let pz = 4 + rng() * (HF_RES - 9);
    let dirX = 0, dirZ = 0;
    let speed = 1.0, water = 1.0, sediment = 0.0;

    for (let step = 0; step < maxSteps; step++) {
      const ix = Math.floor(px);
      const iz = Math.floor(pz);
      if (ix < 3 || ix >= HF_RES - 4 || iz < 3 || iz >= HF_RES - 4) break;
      const fx = px - ix;
      const fz = pz - iz;
      const idx00 = iz * HF_RES + ix;
      const h00 = hGrid[idx00];
      const h10 = hGrid[idx00 + 1];
      const h01 = hGrid[idx00 + HF_RES];
      const h11 = hGrid[idx00 + HF_RES + 1];

      const gradX = (h10 - h00) * (1 - fz) + (h11 - h01) * fz;
      const gradZ = (h01 - h00) * (1 - fx) + (h11 - h10) * fx;
      const height = h00 * (1 - fx) * (1 - fz) + h10 * fx * (1 - fz) + h01 * (1 - fx) * fz + h11 * fx * fz;

      dirX = dirX * inertia - gradX * (1 - inertia);
      dirZ = dirZ * inertia - gradZ * (1 - inertia);
      const len = Math.hypot(dirX, dirZ);
      if (len < 1e-6) {
        const a = rng() * Math.PI * 2;
        dirX = Math.cos(a);
        dirZ = Math.sin(a);
      } else {
        dirX /= len;
        dirZ /= len;
      }

      const nx = px + dirX;
      const nz = pz + dirZ;
      if (nx < 3 || nx >= HF_RES - 4 || nz < 3 || nz >= HF_RES - 4) break;

      const nix = Math.floor(nx);
      const niz = Math.floor(nz);
      const nfx = nx - nix;
      const nfz = nz - niz;
      const nIdx = niz * HF_RES + nix;
      const newHeight =
        hGrid[nIdx] * (1 - nfx) * (1 - nfz) +
        hGrid[nIdx + 1] * nfx * (1 - nfz) +
        hGrid[nIdx + HF_RES] * (1 - nfx) * nfz +
        hGrid[nIdx + HF_RES + 1] * nfx * nfz;

      const deltaH = newHeight - height;
      const capacity = Math.max(-deltaH * speed * water * sedimentCapacityFactor, minCapacity);

      const wx = -WORLD_HALF + (px / (HF_RES - 1)) * WORLD_SIZE;
      const wz = -WORLD_HALF + (pz / (HF_RES - 1)) * WORLD_SIZE;
      const nearCreek = Math.abs(wx - creekCenterX(wz)) < creekHalfWidth(wz) * 2.2;

      if (!nearCreek) {
        if (sediment > capacity || deltaH > 0) {
          const deposit = deltaH > 0 ? Math.min(deltaH, sediment) : (sediment - capacity) * depositSpeed;
          sediment -= deposit;
          hGrid[idx00] += deposit * (1 - fx) * (1 - fz);
          hGrid[idx00 + 1] += deposit * fx * (1 - fz);
          hGrid[idx00 + HF_RES] += deposit * (1 - fx) * fz;
          hGrid[idx00 + HF_RES + 1] += deposit * fx * fz;
        } else {
          const erode = Math.min((capacity - sediment) * erodeSpeed, Math.max(0, -deltaH));
          for (let b = 0; b < brushOffsets.length; b++) {
            const bx = ix + brushOffsets[b][0];
            const bz = iz + brushOffsets[b][1];
            const bIdx = bz * HF_RES + bx;
            const dE = erode * brushWeights[b];
            hGrid[bIdx] = Math.max(0.004, hGrid[bIdx] - dE);
            flowGrid[bIdx] += dE * 40.0;
          }
          sediment += erode;
        }
      }

      speed = Math.sqrt(clamp(speed * speed + Math.max(0, -deltaH) * gravity, 0.05, 16.0));
      water *= 1 - evaporateSpeed;
      px = nx;
      pz = nz;
    }
  }
  for (let i = 0; i < hGrid.length; i++) hGrid[i] *= EROSION_H_SCALE;

  // 3. Thermal Talus Erosion (3 passes — creates realistic granite talus fans below steep cliffs!)
  const cellWorld = WORLD_SIZE / (HF_RES - 1);
  const maxTalusDiff = cellWorld * 0.88; // ~41 deg angle of repose
  const tmpGrid = new Float32Array(hGrid.length);
  for (let pass = 0; pass < 3; pass++) {
    tmpGrid.set(hGrid);
    for (let gz = 1; gz < HF_RES - 1; gz++) {
      for (let gx = 1; gx < HF_RES - 1; gx++) {
        const i = gz * HF_RES + gx;
        const h = hGrid[i];
        let maxDiff = 0;
        let sumDiff = 0;
        const nIdx = [i - 1, i + 1, i - HF_RES, i + HF_RES];
        const diffs = [0, 0, 0, 0];
        for (let k = 0; k < 4; k++) {
          const d = h - hGrid[nIdx[k]];
          if (d > maxTalusDiff) {
            diffs[k] = d - maxTalusDiff;
            sumDiff += diffs[k];
            if (d > maxDiff) maxDiff = d;
          }
        }
        if (sumDiff > 0) {
          const move = 0.28 * (maxDiff - maxTalusDiff);
          tmpGrid[i] -= move;
          for (let k = 0; k < 4; k++) {
            if (diffs[k] > 0) tmpGrid[nIdx[k]] += move * (diffs[k] / sumDiff);
          }
        }
      }
    }
    hGrid.set(tmpGrid);
  }

  // 4. Gently terrace hidden SW Museum & SE Runway shelves (feathered 105m ramps) + re-clean creek bed
  for (let gz = 0; gz < HF_RES; gz++) {
    const z = -WORLD_HALF + (gz / (HF_RES - 1)) * WORLD_SIZE;
    const cx = creekCenterX(z);
    const wY = creekWaterY(z);
    const cHw = creekHalfWidth(z);
    const cSpan = smoothstep(720, 600, Math.abs(z - 20));
    for (let gx = 0; gx < HF_RES; gx++) {
      const x = -WORLD_HALF + (gx / (HF_RES - 1)) * WORLD_SIZE;
      const i = gz * HF_RES + gx;
      let h = hGrid[i];
      const mM = museumMask(x, z);
      const rM = runwayMask(x, z);
      if (mM > 0.001) h = lerp(h, MUSEUM_ELEV, mM);
      if (rM > 0.001) h = lerp(h, RUNWAY_ELEV, rM);

      // Ensure crystal-clear continuous submerged creek bed along main alpine valley
      const distCreek = Math.abs(x - cx);
      if (cSpan > 0.001 && distCreek < cHw * 1.9) {
        const bedW = (1 - smoothstep(cHw * 0.55, cHw * 1.45, distCreek)) * cSpan;
        const bankW = (1 - smoothstep(cHw * 1.15, cHw * 1.9, distCreek)) * cSpan;
        h = lerp(h, Math.max(h, wY + 1.05), bankW * 0.45);
        h = lerp(h, wY - 1.85, bedW);
      }
      hGrid[i] = h;
    }
  }

  // Normalize flowGrid to [0..1]
  let maxFlow = 0.001;
  for (let i = 0; i < flowGrid.length; i++) if (flowGrid[i] > maxFlow) maxFlow = flowGrid[i];
  for (let i = 0; i < flowGrid.length; i++) flowGrid[i] = clamp(Math.sqrt(flowGrid[i] / (maxFlow * 0.35)), 0, 1);

  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i < hGrid.length; i++) {
    if (hGrid[i] < minH) minH = hGrid[i];
    if (hGrid[i] > maxH) maxH = hGrid[i];
  }
  console.log(
    `[foliage-lab] Eroded Alpine Terrain ready in ${((performance.now() - t0) / 1000).toFixed(2)}s ` +
    `(elevation ${minH.toFixed(1)}m .. ${maxH.toFixed(1)}m)`
  );
  assert.ok(minH >= 0 && maxH <= 620, `Terrain elevation out of sane alpine range: ${minH}..${maxH}`);
  return { hGrid, flowGrid, minH, maxH };
}

const ALPINE_FIELD = buildErodedAlpineTerrainField();

function sampleGridBilerp(grid, x, z) {
  const u = clamp((x + WORLD_HALF) / WORLD_SIZE, 0, 1) * (HF_RES - 1);
  const v = clamp((z + WORLD_HALF) / WORLD_SIZE, 0, 1) * (HF_RES - 1);
  const ix0 = Math.min(Math.floor(u), HF_RES - 2);
  const iz0 = Math.min(Math.floor(v), HF_RES - 2);
  const fx = u - ix0;
  const fz = v - iz0;
  const i00 = iz0 * HF_RES + ix0;
  const a = grid[i00] + (grid[i00 + 1] - grid[i00]) * fx;
  const b = grid[i00 + HF_RES] + (grid[i00 + HF_RES + 1] - grid[i00 + HF_RES]) * fx;
  return a + (b - a) * fz;
}

function terrainHeight(x, z) {
  return sampleGridBilerp(ALPINE_FIELD.hGrid, x, z);
}

function terrainFlow(x, z) {
  return sampleGridBilerp(ALPINE_FIELD.flowGrid, x, z);
}

function terrainNormal(x, z) {
  const e = 3.2;
  const nx = terrainHeight(x - e, z) - terrainHeight(x + e, z);
  const nz = terrainHeight(x, z - e) - terrainHeight(x, z + e);
  const len = Math.hypot(nx, 2 * e, nz) || 1;
  return [nx / len, (2 * e) / len, nz / len];
}

function groveDensity(x, z) {
  const h = terrainHeight(x, z);
  const [, ny] = terrainNormal(x, z);
  const slope = 1 - ny;
  const flow = terrainFlow(x, z);

  // Natural timberline (~205m on ridges, higher up to ~250m inside moist sheltered gullies)
  const timberline = 205 + flow * 42 + (fbm2D(x + 90, z - 60, 180, 3, 617) - 0.5) * 32;
  if (h > timberline + 18 || slope > 0.28) return 0;

  const nLarge = fbm2D(x + 140, z - 220, 220, 4, 131);
  const nClump = fbm2D(x - 390, z + 115, 72, 3, 211);
  const combined = nLarge * 0.58 + nClump * 0.34 + flow * 0.14;

  // Keep creek water & sunlit riparian meadow sightline clear in Zone A
  const cDist = Math.abs(x - creekCenterX(z));
  const cHw = creekHalfWidth(z);
  const creekClear = smoothstep(cHw + 4.5, cHw + 32, cDist);
  const heroSightline = smoothstep(26, 74, Math.hypot(x - 10, z - 195));
  const meadowGlade = smoothstep(18, 62, Math.hypot(x + 34, z - 125));
  const inValleyFloor = smoothstep(420, 260, Math.hypot(x, z - 60));

  let d = smoothstep(0.24, 0.62, combined) * smoothstep(timberline + 16, timberline - 28, h);
  if (inValleyFloor > 0.01) {
    d *= 1 - inValleyFloor * (1 - creekClear * heroSightline * meadowGlade) * 0.92;
  }
  if (museumMask(x, z) > 0.05 || runwayMask(x, z) > 0.05) return 0;
  return clamp(d, 0, 1);
}

// =========================================================================
// Helpers & GLB Reader
// =========================================================================
async function atomicWrite(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.partial`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, targetPath);
  } catch {
    await writeFile(targetPath, data);
    await rm(tmp, { force: true }).catch(() => {});
  }
}

class BinaryCollector {
  constructor() {
    this.chunks = [];
    this.byteLength = 0;
  }
  append(bufOrTyped, align = 4) {
    const buf = Buffer.isBuffer(bufOrTyped)
      ? bufOrTyped
      : Buffer.from(bufOrTyped.buffer, bufOrTyped.byteOffset, bufOrTyped.byteLength);
    const pad = (align - (this.byteLength % align)) % align;
    if (pad) {
      this.chunks.push(Buffer.alloc(pad));
      this.byteLength += pad;
    }
    const offset = this.byteLength;
    this.chunks.push(buf);
    this.byteLength += buf.byteLength;
    return { offset, bytes: buf.byteLength };
  }
  concat() {
    return Buffer.concat(this.chunks);
  }
}

function mul4(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

function nodeLocalMat(n) {
  if (n.matrix) return Float64Array.from(n.matrix);
  const t = n.translation ?? [0, 0, 0];
  const r = n.rotation ?? [0, 0, 0, 1];
  const s = n.scale ?? [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return Float64Array.from([
    (1 - yy - zz) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - xx - zz) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - xx - yy) * s[2], 0,
    t[0], t[1], t[2], 1,
  ]);
}

function readGlbFile(buf) {
  assert.equal(buf.readUInt32LE(0), 0x46546c67, "Invalid GLB magic");
  const jsonLen = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  const binOff = 20 + jsonLen + 8;
  const binLen = buf.readUInt32LE(20 + jsonLen);
  const bin = buf.subarray(binOff, binOff + binLen);
  return { doc, bin };
}

function readAccessorFloat(doc, bin, accIdx, comps) {
  const acc = doc.accessors[accIdx];
  const bv = doc.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? comps * 4;
  const out = new Float32Array(acc.count * comps);
  const dv = new DataView(bin.buffer, bin.byteOffset + base, acc.count * stride);
  for (let i = 0; i < acc.count; i++) {
    for (let c = 0; c < comps; c++) {
      out[i * comps + c] = dv.getFloat32(i * stride + c * 4, true);
    }
  }
  return out;
}

function readAccessorIndices(doc, bin, accIdx, vertexCount) {
  if (accIdx === undefined) {
    const idx = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) idx[i] = i;
    return idx;
  }
  const acc = doc.accessors[accIdx];
  const bv = doc.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out = new Uint32Array(acc.count);
  const dv = new DataView(bin.buffer, bin.byteOffset + base);
  if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count; i++) out[i] = dv.getUint32(i * 4, true);
  } else if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count; i++) out[i] = dv.getUint16(i * 2, true);
  } else {
    for (let i = 0; i < acc.count; i++) out[i] = dv.getUint8(i);
  }
  return out;
}

function transformPosNorm(pos, norm, m) {
  const vc = pos.length / 3;
  const outP = new Float32Array(pos.length);
  const outN = new Float32Array(norm.length);
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];
  const c00 = a11 * a22 - a12 * a21, c01 = a12 * a20 - a10 * a22, c02 = a10 * a21 - a11 * a20;
  const c10 = a21 * a02 - a22 * a01, c11 = a22 * a00 - a20 * a02, c12 = a20 * a01 - a21 * a00;
  const c20 = a01 * a12 - a02 * a11, c21 = a02 * a10 - a00 * a12, c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const flip = det < 0;
  for (let i = 0; i < vc; i++) {
    const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
    outP[i * 3] = m[0] * px + m[4] * py + m[8] * pz + m[12];
    outP[i * 3 + 1] = m[1] * px + m[5] * py + m[9] * pz + m[13];
    outP[i * 3 + 2] = m[2] * px + m[6] * py + m[10] * pz + m[14];
    const nx = norm[i * 3], ny = norm[i * 3 + 1], nz = norm[i * 3 + 2];
    let rx = c00 * nx + c01 * ny + c02 * nz;
    let ry = c10 * nx + c11 * ny + c12 * nz;
    let rz = c20 * nx + c21 * ny + c22 * nz;
    if (flip) { rx = -rx; ry = -ry; rz = -rz; }
    const l = Math.hypot(rx, ry, rz) || 1;
    outN[i * 3] = rx / l;
    outN[i * 3 + 1] = ry / l;
    outN[i * 3 + 2] = rz / l;
  }
  return { pos: outP, norm: outN, flip };
}

function getGlbImageBuffer(doc, bin, texIdx) {
  if (texIdx === undefined) return null;
  const tex = doc.textures?.[texIdx];
  if (!tex || tex.source === undefined) return null;
  const img = doc.images?.[tex.source];
  if (!img || img.bufferView === undefined) return null;
  const bv = doc.bufferViews[img.bufferView];
  return bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
}

function compactMesh(pos, norm, uv, idx) {
  const vc = pos.length / 3;
  const remap = new Int32Array(vc).fill(-1);
  let next = 0;
  const outIdx = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    let nv = remap[v];
    if (nv < 0) { nv = next++; remap[v] = nv; }
    outIdx[i] = nv;
  }
  const outP = new Float32Array(next * 3);
  const outN = new Float32Array(next * 3);
  const outU = new Float32Array(next * 2);
  for (let v = 0; v < vc; v++) {
    const nv = remap[v];
    if (nv < 0) continue;
    outP[nv * 3] = pos[v * 3]; outP[nv * 3 + 1] = pos[v * 3 + 1]; outP[nv * 3 + 2] = pos[v * 3 + 2];
    outN[nv * 3] = norm[v * 3]; outN[nv * 3 + 1] = norm[v * 3 + 1]; outN[nv * 3 + 2] = norm[v * 3 + 2];
    outU[nv * 2] = uv[v * 2]; outU[nv * 2 + 1] = uv[v * 2 + 1];
  }
  return { pos: outP, norm: outN, uv: outU, idx: outIdx };
}

function simplifyOpaqueWoodMeshopt(mesh, targetTris, maxError = 0.05) {
  const curTris = mesh.idx.length / 3;
  if (curTris <= targetTris) return mesh;
  const targetIdx = Math.max(300, Math.floor(targetTris) * 3);
  const [simplified] = MeshoptSimplifier.simplify(mesh.idx, mesh.pos, 3, targetIdx, maxError);
  return compactMesh(mesh.pos, mesh.norm, mesh.uv, simplified);
}

function mergeSubmeshesByMaterial(subs) {
  const byMat = new Map();
  for (const s of subs) {
    if (!byMat.has(s.matKey)) byMat.set(s.matKey, []);
    byMat.get(s.matKey).push(s);
  }
  const out = [];
  for (const [matKey, list] of byMat.entries()) {
    let tv = 0, ti = 0;
    for (const s of list) { tv += s.pos.length / 3; ti += s.idx.length; }
    const pos = new Float32Array(tv * 3);
    const norm = new Float32Array(tv * 3);
    const uv = new Float32Array(tv * 2);
    const idx = new Uint32Array(ti);
    let vo = 0, io = 0;
    for (const s of list) {
      pos.set(s.pos, vo * 3);
      norm.set(s.norm, vo * 3);
      uv.set(s.uv, vo * 2);
      for (let i = 0; i < s.idx.length; i++) idx[io + i] = s.idx[i] + vo;
      vo += s.pos.length / 3;
      io += s.idx.length;
    }
    out.push({ matKey, pos, norm, uv, idx });
  }
  return out;
}

function normalizePrototypeSubmeshes(submeshes, targetHeight, rootSinkMeters = 0.0) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of submeshes) {
    for (let i = 0; i < s.pos.length; i += 3) {
      const x = s.pos[i], y = s.pos[i + 1], z = s.pos[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }
  const rawH = Math.max(maxY - minY, 1e-4);
  const scale = (targetHeight + rootSinkMeters) / rawH;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  for (const s of submeshes) {
    for (let i = 0; i < s.pos.length; i += 3) {
      s.pos[i] = (s.pos[i] - cx) * scale;
      s.pos[i + 1] = (s.pos[i + 1] - minY) * scale - rootSinkMeters;
      s.pos[i + 2] = (s.pos[i + 2] - cz) * scale;
    }
  }
  return submeshes;
}

// =========================================================================
// Texture Governance (Alpha Bleed + Pitch-Black Rescue Only — No Chalky Lift!)
// =========================================================================
function bleedRgbaOverAlpha(rgba, w, h, passes = 8) {
  let cur = new Uint8Array(rgba);
  let nxt = new Uint8Array(rgba);
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
  for (let p = 0; p < passes; p++) {
    nxt.set(cur);
    let changed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (cur[i + 3] >= 12) continue;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (const [dx, dy] of dirs) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const ni = (ny * w + nx) * 4;
          if (cur[ni + 3] >= 12) {
            sr += cur[ni]; sg += cur[ni + 1]; sb += cur[ni + 2]; cnt++;
          }
        }
        if (cnt > 0) {
          nxt[i] = Math.round(sr / cnt);
          nxt[i + 1] = Math.round(sg / cnt);
          nxt[i + 2] = Math.round(sb / cnt);
          changed++;
        }
      }
    }
    const tmp = cur; cur = nxt; nxt = tmp;
    if (!changed) break;
  }
  for (let i = 3; i < cur.length; i += 4) cur[i] = rgba[i];
  return cur;
}

function rescuePitchBlackFoliageRgba(rgba) {
  let sumLuma = 0, opaquePx = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] >= 128) {
      sumLuma += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
      opaquePx++;
    }
  }
  const meanLuma = opaquePx > 0 ? sumLuma / opaquePx : 128;
  // Only rescue uncalibrated pitch-black textures (< 34 sRGB); preserve rich dark forest reflectance!
  if (meanLuma >= 34 || opaquePx < 64) return rgba;
  const gain = Math.min(1.45, 44 / Math.max(meanLuma, 14));
  const out = new Uint8Array(rgba);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = Math.min(220, Math.round(out[i] * gain));
    out[i + 1] = Math.min(225, Math.round(out[i + 1] * gain));
    out[i + 2] = Math.min(210, Math.round(out[i + 2] * gain));
  }
  return out;
}

async function prepareImagePng(srcBufOrPath, { maxDim = 1024, isFoliage = false, isNormal = false } = {}) {
  let pipe = sharp(srcBufOrPath);
  const meta = await pipe.metadata();
  let w = meta.width || 512;
  let h = meta.height || 512;
  if (Math.max(w, h) > maxDim) {
    const sc = maxDim / Math.max(w, h);
    w = Math.max(16, Math.round((w * sc) / 4) * 4);
    h = Math.max(16, Math.round((h * sc) / 4) * 4);
    pipe = pipe.resize(w, h, { fit: "fill", kernel: "lanczos3" });
  }
  if (isNormal) return pipe.removeAlpha().png({ compressionLevel: 6 }).toBuffer();
  if (isFoliage) {
    const { data, info } = await pipe.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    rgba = rescuePitchBlackFoliageRgba(rgba);
    rgba = bleedRgbaOverAlpha(rgba, info.width, info.height, 8);
    return sharp(Buffer.from(rgba), { raw: { width: info.width, height: info.height, channels: 4 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
  }
  return pipe.removeAlpha().png({ compressionLevel: 6 }).toBuffer();
}

function computeLinearRgbMean(rgba) {
  let r = 0, g = 0, b = 0;
  const px = rgba.length >> 2;
  for (let i = 0; i < rgba.length; i += 4) {
    r += Math.pow(rgba[i] / 255, 2.2);
    g += Math.pow(rgba[i + 1] / 255, 2.2);
    b += Math.pow(rgba[i + 2] / 255, 2.2);
  }
  const inv = 1 / Math.max(1, px);
  return [Math.max(0.02, r * inv), Math.max(0.02, g * inv), Math.max(0.02, b * inv)];
}

// =========================================================================
// Mip Builders for 3D Photogrammetry GroundCover Mesh Prototypes
// =========================================================================
function buildColorMipChain(rgba, w, h) {
  const mips = [{ width: w, height: h, data: new Uint8Array(rgba) }];
  let cw = w, ch = h, cur = mips[0].data;
  while (cw > 1 || ch > 1) {
    const nw = Math.max(1, cw >> 1);
    const nh = Math.max(1, ch >> 1);
    const nxt = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const y0 = Math.min(ch - 1, y * 2);
      const y1 = Math.min(ch - 1, y0 + 1);
      for (let x = 0; x < nw; x++) {
        const x0 = Math.min(cw - 1, x * 2);
        const x1 = Math.min(cw - 1, x0 + 1);
        const idx = [(y0 * cw + x0) * 4, (y0 * cw + x1) * 4, (y1 * cw + x0) * 4, (y1 * cw + x1) * 4];
        let r = 0, g = 0, b = 0, a = 0;
        for (const k of idx) {
          r += Math.pow(cur[k] / 255, 2.2);
          g += Math.pow(cur[k + 1] / 255, 2.2);
          b += Math.pow(cur[k + 2] / 255, 2.2);
          a += cur[k + 3];
        }
        const o = (y * nw + x) * 4;
        nxt[o] = clamp(Math.round(Math.pow(r * 0.25, 1 / 2.2) * 255), 0, 255);
        nxt[o + 1] = clamp(Math.round(Math.pow(g * 0.25, 1 / 2.2) * 255), 0, 255);
        nxt[o + 2] = clamp(Math.round(Math.pow(b * 0.25, 1 / 2.2) * 255), 0, 255);
        nxt[o + 3] = clamp(Math.round(a * 0.25), 0, 255);
      }
    }
    mips.push({ width: nw, height: nh, data: nxt });
    cw = nw; ch = nh; cur = nxt;
  }
  return mips;
}

function buildNormalMipChain(rgba, w, h) {
  const mips = [{ width: w, height: h, data: new Uint8Array(rgba) }];
  let cw = w, ch = h, cur = mips[0].data;
  while (cw > 1 || ch > 1) {
    const nw = Math.max(1, cw >> 1);
    const nh = Math.max(1, ch >> 1);
    const nxt = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const y0 = Math.min(ch - 1, y * 2);
      const y1 = Math.min(ch - 1, y0 + 1);
      for (let x = 0; x < nw; x++) {
        const x0 = Math.min(cw - 1, x * 2);
        const x1 = Math.min(cw - 1, x0 + 1);
        const idx = [(y0 * cw + x0) * 4, (y0 * cw + x1) * 4, (y1 * cw + x0) * 4, (y1 * cw + x1) * 4];
        let nx = 0, ny = 0, nz = 0;
        for (const k of idx) {
          nx += cur[k] / 127.5 - 1;
          ny += cur[k + 1] / 127.5 - 1;
          nz += cur[k + 2] / 127.5 - 1;
        }
        const len = Math.hypot(nx, ny, nz) || 1;
        const o = (y * nw + x) * 4;
        nxt[o] = clamp(Math.round(((nx / len) * 0.5 + 0.5) * 255), 0, 255);
        nxt[o + 1] = clamp(Math.round(((ny / len) * 0.5 + 0.5) * 255), 0, 255);
        nxt[o + 2] = clamp(Math.round(((nz / len) * 0.5 + 0.5) * 255), 0, 255);
        nxt[o + 3] = 255;
      }
    }
    mips.push({ width: nw, height: nh, data: nxt });
    cw = nw; ch = nh; cur = nxt;
  }
  return mips;
}

// =========================================================================
// Load 3x 1K PolyHaven Photogrammetry Detail Terrain Layers + Synthesize
// 4K Macro Albedo, 2K Eroded Normal, 1K Splat Map & 3D Photogrammetry GroundCover
// =========================================================================
async function loadPhotogrammetryGroundCoverMeshes() {
  const specs = [
    {
      key: "grass_tall_a",
      name: "PolyHaven_GrassMedium_TallA",
      dir: "ph_grass_medium_01",
      gltf: "grass_medium_01_1k.gltf",
      meshIdx: 4,
      targetHeight: 0.42,
      texSize: 512,
      tint: [0.84, 0.90, 0.72],
    },
    {
      key: "grass_tall_b",
      name: "PolyHaven_GrassMedium_TallB",
      dir: "ph_grass_medium_01",
      gltf: "grass_medium_01_1k.gltf",
      meshIdx: 3,
      targetHeight: 0.38,
      texSize: 512,
      tint: [0.92, 0.88, 0.64],
    },
    {
      key: "grass_seed_c",
      name: "PolyHaven_Bermuda_Clump",
      dir: "ph_grass_bermuda_01",
      gltf: "grass_bermuda_01_1k.gltf",
      meshIdx: 12,
      targetHeight: 0.28,
      texSize: 512,
      tint: [0.98, 0.90, 0.60],
    },
    {
      key: "fern_woodland",
      name: "PolyHaven_Woodland_Fern",
      dir: "ph_fern_02",
      gltf: "fern_02_1k.gltf",
      meshIdx: 2,
      targetHeight: 0.62,
      texSize: 512,
      tint: [0.74, 0.86, 0.62],
    },
  ];

  const out = [];
  for (const sp of specs) {
    const dir = join(BLENDER_CITY_MODELS, sp.dir);
    const doc = JSON.parse(await readFile(join(dir, sp.gltf), "utf8"));
    const bin = await readFile(join(dir, doc.buffers[0].uri));
    const mesh = doc.meshes[sp.meshIdx];
    const pr = mesh.primitives[0];
    const pos = readAccessorFloat(doc, bin, pr.attributes.POSITION, 3);
    const norm = readAccessorFloat(doc, bin, pr.attributes.NORMAL, 3);
    const uv = readAccessorFloat(doc, bin, pr.attributes.TEXCOORD_0, 2);
    const idx = readAccessorIndices(doc, bin, pr.indices, pos.length / 3);
    const [normSub] = normalizePrototypeSubmeshes([{ pos, norm, uv, idx }], sp.targetHeight, 0.02);

    const mat = doc.materials[pr.material ?? 0];
    const bcUri = doc.images[doc.textures[mat.pbrMetallicRoughness.baseColorTexture.index].source].uri;
    const nmUri = mat.normalTexture ? doc.images[doc.textures[mat.normalTexture.index].source].uri : null;
    const albRaw = await sharp(join(dir, bcUri))
      .resize(sp.texSize, sp.texSize, { fit: "fill", kernel: "lanczos3" })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const albRgba = new Uint8Array(albRaw.buffer, albRaw.byteOffset, albRaw.byteLength);
    // Ground photogrammetry tint into alpine color space
    for (let i = 0; i < albRgba.length; i += 4) {
      albRgba[i] = clamp(Math.round(albRgba[i] * sp.tint[0]), 0, 255);
      albRgba[i + 1] = clamp(Math.round(albRgba[i + 1] * sp.tint[1]), 0, 255);
      albRgba[i + 2] = clamp(Math.round(albRgba[i + 2] * sp.tint[2]), 0, 255);
      albRgba[i + 3] = 255;
    }
    let normRgba = null;
    if (nmUri) {
      const nRaw = await sharp(join(dir, nmUri))
        .resize(sp.texSize, sp.texSize, { fit: "fill", kernel: "lanczos3" })
        .ensureAlpha()
        .raw()
        .toBuffer();
      normRgba = new Uint8Array(nRaw.buffer, nRaw.byteOffset, nRaw.byteLength);
    }
    console.log(`  [gc3d ] ${sp.key.padEnd(16)} tris=${Math.round(normSub.idx.length / 3)} height=${sp.targetHeight}m`);
    out.push({
      key: sp.key,
      name: sp.name,
      texSize: sp.texSize,
      mesh: normSub,
      albedoMips: buildColorMipChain(albRgba, sp.texSize, sp.texSize),
      normalMips: normRgba ? buildNormalMipChain(normRgba, sp.texSize, sp.texSize) : null,
    });
  }
  return out;
}

async function synthesizeAlpineTerrainAndGroundCover() {
  const detailSize = 1024;
  const loadDetailLayer = async (dir, diffFile, normFile) => {
    const albRaw = await sharp(join(BLENDER_CITY_TEX, dir, diffFile))
      .resize(detailSize, detailSize, { fit: "fill", kernel: "lanczos3" })
      .ensureAlpha()
      .raw()
      .toBuffer();
    const nrmRaw = await sharp(join(BLENDER_CITY_TEX, dir, normFile))
      .resize(detailSize, detailSize, { fit: "fill", kernel: "lanczos3" })
      .removeAlpha()
      .raw()
      .toBuffer();
    const albPng = await sharp(albRaw, { raw: { width: detailSize, height: detailSize, channels: 4 } })
      .removeAlpha()
      .png({ compressionLevel: 6 })
      .toBuffer();
    const nrmPng = await sharp(nrmRaw, { raw: { width: detailSize, height: detailSize, channels: 3 } })
      .png({ compressionLevel: 6 })
      .toBuffer();
    return {
      albPng,
      nrmPng,
      mean: computeLinearRgbMean(new Uint8Array(albRaw.buffer, albRaw.byteOffset, albRaw.byteLength)),
    };
  };

  const [detMeadow, detForest, detRock] = await Promise.all([
    loadDetailLayer("leafy_grass", "leafy_grass_diff_2k.jpg", "leafy_grass_nor_gl_2k.jpg"),
    loadDetailLayer("forrest_ground_03", "forrest_ground_03_Diffuse_2k.jpg", "forrest_ground_03_nor_gl_2k.jpg"),
    loadDetailLayer("aerial_rocks_04", "aerial_rocks_04_Diffuse_2k.jpg", "aerial_rocks_04_nor_gl_2k.jpg"),
  ]);
  const terrainDetailMeans = { meadow: detMeadow.mean, forest: detForest.mean, rock: detRock.mean };

  const texCacheStamp = join(WORK_DIR, "terrain-v3-alpine.stamp");
  const tAlbPath = join(PREP_TEX, "terrain_v3_4k_alb.png");
  const tNrmPath = join(PREP_TEX, "terrain_v3_2k_nrm.png");
  const tSplatPath = join(PREP_TEX, "terrain_v3_1k_splat.png");
  const expectedStamp = "foliage-lab-terrain-v3-alpine-eroded-r1";
  if (
    !FORCE &&
    existsSync(texCacheStamp) &&
    existsSync(tAlbPath) &&
    existsSync(tNrmPath) &&
    existsSync(tSplatPath) &&
    existsSync(join(OUT_DIR, "ground-cover-baked.bin.gz")) &&
    existsSync(join(OUT_DIR, "ground-cover-baked.json")) &&
    (await readFile(texCacheStamp, "utf8")).trim() === expectedStamp
  ) {
    console.log("[foliage-lab] Reusing cached v3 Eroded Alpine Terrain + 3D Photogrammetry GroundCover maps.");
    return {
      albPng: await readFile(tAlbPath),
      nrmPng: await readFile(tNrmPath),
      splatPng: await readFile(tSplatPath),
      detMeadow,
      detForest,
      detRock,
      terrainDetailMeans,
    };
  }

  console.log("[foliage-lab] Synthesizing 4K Alpine Macro Albedo, 2K Eroded Normal, 1K Splat & 3D GroundCover...");
  const albSize = 4096;
  const nrmSize = 2048;
  const splatSize = 1024;
  const alb = Buffer.allocUnsafe(albSize * albSize * 3);
  const nrm = Buffer.allocUnsafe(nrmSize * nrmSize * 3);
  const splat = Buffer.allocUnsafe(splatSize * splatSize * 3);

  const clamp255 = (v) => clamp(Math.round(v), 0, 255);
  const srgb = (lin) => Math.pow(clamp(lin, 0, 1), 1 / 2.2) * 255;

  const evalSurface = (x, z) => {
    const h = terrainHeight(x, z);
    const [, ny] = terrainNormal(x, z);
    const slope = 1 - ny;
    const flow = terrainFlow(x, z);
    const grove = groveDensity(x, z);

    const patch = fbm2D(x + 71, z - 53, 95, 3, 503);
    const med = valueNoise2D(x, z, 18.0, 307);
    const fine = valueNoise2D(x, z, 4.5, 401);
    const micro = valueNoise2D(x, z, 1.8, 919);

    // 1. Rich grounded alpine meadow turf (darker, natural, subtle golden dry-grass patches)
    const dryPatch = smoothstep(0.54, 0.84, patch);
    let r = 0.036 + (patch - 0.5) * 0.016 + (med - 0.5) * 0.010 + (fine - 0.5) * 0.007;
    let g = 0.060 + (patch - 0.5) * 0.020 + (med - 0.5) * 0.014 + (fine - 0.5) * 0.009;
    let b = 0.018 + (patch - 0.5) * 0.007 + (med - 0.5) * 0.005;
    r = lerp(r, 0.072 + fine * 0.016, dryPatch * 0.36);
    g = lerp(g, 0.068 + fine * 0.014, dryPatch * 0.36);
    b = lerp(b, 0.022 + fine * 0.006, dryPatch * 0.36);
    let wForest = 0;
    let wRock = 0;
    let rough = 0.88;

    // 2. Forest Floor humus: rich dark fallen oak leaves, pine duff & moist emerald moss cushions
    const humusW = clamp(smoothstep(0.16, 0.68, grove) + flow * 0.32 * smoothstep(230, 140, h), 0, 1);
    if (humusW > 0.001) {
      const mossMask = smoothstep(0.50, 0.80, fbm2D(x - 120, z + 80, 28, 3, 733) + flow * 0.25);
      let hr = 0.034 + (med - 0.5) * 0.012 + (fine - 0.5) * 0.010 + micro * 0.010;
      let hg = 0.027 + (med - 0.5) * 0.009 + (fine - 0.5) * 0.008 + micro * 0.006;
      let hb = 0.014 + (med - 0.5) * 0.005 + (fine - 0.5) * 0.004;
      hr = lerp(hr, 0.022 + fine * 0.008, mossMask * 0.60);
      hg = lerp(hg, 0.048 + fine * 0.014, mossMask * 0.60);
      hb = lerp(hb, 0.015 + fine * 0.005, mossMask * 0.60);
      r = lerp(r, hr, humusW);
      g = lerp(g, hg, humusW);
      b = lerp(b, hb, humusW);
      wForest = humusW;
      rough = lerp(rough, 0.90, humusW);
    }

    // 3. Damp alpine creekbed slate pebbles & wet darkened banks
    const cDist = Math.abs(x - creekCenterX(z));
    const cHw = creekHalfWidth(z);
    const cSpan = smoothstep(710, 580, Math.abs(z - 20));
    const edgeJitter = (med - 0.5) * 5.5 + (fine - 0.5) * 2.5;
    const creekW = (1 - smoothstep(cHw * 0.85, cHw * 1.95 + edgeJitter, cDist)) * cSpan;
    const wetRim = (1 - smoothstep(cHw * 0.7, cHw * 1.35 + edgeJitter * 0.6, cDist)) * cSpan;
    if (creekW > 0.001) {
      const peb = (micro - 0.5) * 0.024 + (fine - 0.5) * 0.018;
      const wetDark = lerp(1.0, 0.42, wetRim);
      const cr = (0.068 + peb) * wetDark;
      const cg = (0.068 + peb * 0.96) * wetDark;
      const cb = (0.066 + peb * 0.92) * wetDark;
      r = lerp(r, cr, creekW);
      g = lerp(g, cg, creekW);
      b = lerp(b, cb, creekW);
      wRock = Math.max(wRock, creekW);
      wForest *= 1 - creekW;
      rough = lerp(rough, lerp(0.78, 0.34, wetRim), creekW);
    }

    // 4. Stratified weathered Alpine Granite cliffs, erosion gullies & high-peak rocky crags!
    const strata = valueNoise2D(x + z * 0.55, h * 3.2, 22, 601);
    const cliffRock = smoothstep(0.095, 0.22, slope + (strata - 0.5) * 0.03);
    const alpineRock = smoothstep(195, 275, h + (patch - 0.5) * 35);
    const gullyScree = smoothstep(0.45, 0.92, flow) * smoothstep(0.06, 0.16, slope) * 0.72;
    const rockW = clamp(Math.max(cliffRock, alpineRock * 0.92, gullyScree), 0, 1);
    if (rockW > 0.001) {
      const lichen = smoothstep(0.55, 0.85, patch) * smoothstep(260, 140, h) * 0.25;
      const crack = (micro - 0.5) * 0.022 + (strata - 0.5) * 0.044;
      // Cool weathered alpine grey-slate granite (NOT warm mud brown!)
      let rr = 0.092 + crack;
      let rg = 0.096 + crack;
      let rb = 0.102 + crack;
      // Subtle high-altitude pale granite/frost dusting in cold crevices above 335m
      const alpineFrost = smoothstep(320, 445, h) * smoothstep(0.24, 0.06, slope) * (0.45 + 0.55 * fine);
      rr = lerp(rr, 0.42, alpineFrost * 0.62);
      rg = lerp(rg, 0.44, alpineFrost * 0.62);
      rb = lerp(rb, 0.48, alpineFrost * 0.62);
      // Subtle moss/lichen tint on lower forest cliffs
      rr = lerp(rr, 0.042, lichen);
      rg = lerp(rg, 0.058, lichen);
      rb = lerp(rb, 0.032, lichen);
      r = lerp(r, rr, rockW);
      g = lerp(g, rg, rockW);
      b = lerp(b, rb, rockW);
      wRock = Math.max(wRock, rockW);
      wForest *= 1 - rockW;
      rough = lerp(rough, 0.86, rockW);
    }

    // 5. Secluded Zone B Botanical Museum stone promenade (SW behind ridge)
    const inMuseumPath = Math.abs(x - MUSEUM_CENTER_X) < 9.5 && z >= MUSEUM_Z_MIN && z <= MUSEUM_Z_MAX;
    const inMuseumPad = museumMask(x, z) > 0.75;
    if (inMuseumPath) {
      const edge = smoothstep(9.5, 8.2, Math.abs(x - MUSEUM_CENTER_X));
      const tile = (Math.abs(((z + 400) % 4) - 2) < 0.14 || Math.abs((x - MUSEUM_CENTER_X) % 4) < 0.12) ? 0.84 : 1.0;
      r = lerp(r, (0.115 + (fine - 0.5) * 0.014) * tile, edge);
      g = lerp(g, (0.114 + (fine - 0.5) * 0.014) * tile, edge);
      b = lerp(b, (0.108 + (fine - 0.5) * 0.012) * tile, edge);
      wRock = Math.max(wRock, edge);
      wForest *= 1 - edge;
    } else if (inMuseumPad) {
      r = 0.038 + (fine - 0.5) * 0.006;
      g = 0.062 + (fine - 0.5) * 0.008;
      b = 0.022 + (fine - 0.5) * 0.005;
      wRock = 0; wForest = 0;
    }

    // 6. Secluded Zone C 1.2 km LOD Runway (SE behind ridge)
    const inRunway = Math.abs(x - RUNWAY_CENTER_X) < 58 && z >= RUNWAY_Z_START - 1220 && z <= RUNWAY_Z_START + 30;
    if (inRunway) {
      const distFromStart = RUNWAY_Z_START - z;
      const onCenterTrack = Math.abs(x - RUNWAY_CENTER_X) < 7.5;
      const tickDist = Math.abs(((distFromStart % 50) + 50) % 50);
      const onTick = distFromStart >= -2 && distFromStart <= 1205 && (tickDist < 1.3 || tickDist > 48.7);
      const isMajor = [0, 50, 100, 200, 400, 800, 1200].some((m) => Math.abs(distFromStart - m) < 2.2);
      if (isMajor && Math.abs(x - RUNWAY_CENTER_X) < 54) {
        r = 0.28; g = 0.27; b = 0.24; wRock = 1; wForest = 0;
      } else if (onTick && Math.abs(x - RUNWAY_CENTER_X) < 52) {
        r = 0.15; g = 0.15; b = 0.14; wRock = 1; wForest = 0;
      } else if (onCenterTrack) {
        r = 0.095; g = 0.095; b = 0.092; wRock = 1; wForest = 0;
      } else {
        r = 0.042; g = 0.066; b = 0.024; wRock = 0; wForest = 0;
      }
    }

    // Normalize splat weights so wRock + wForest <= 1
    const sumW = wRock + wForest;
    if (sumW > 1) { wRock /= sumW; wForest /= sumW; }

    // 7. Organic feathered GroundCover densities (R=meadow grass, G=woodland ferns, B=golden dry-grass/seed clumps)
    let gcGrass = 0, gcFern = 0, gcSeed = 0;
    const clearHard = inMuseumPath || inRunway || museumMask(x, z) > 0.55 || cDist < cHw * 0.92;
    if (!clearHard && slope < 0.20 && h < 210) {
      const grassClump = smoothstep(0.14, 0.72, fbm2D(x + 19, z - 41, 38, 3, 709));
      // Organic feathery encroachment toward creek banks (ZERO knife-edge border!)
      const creekFeather = smoothstep(cHw * 0.88, cHw * 1.85 + edgeJitter * 1.2, cDist);
      const rockFeather = smoothstep(0.68, 0.15, wRock);
      gcGrass = (1 - wForest * 0.45) * (0.38 + 0.62 * grassClump) * creekFeather * rockFeather;
      // Ferns thrive in damp humus, shaded groves & right along rocky creek banks!
      const bankFern = (1 - smoothstep(cHw * 0.95, cHw * 2.8, cDist)) * cSpan * 0.85;
      gcFern = clamp((0.12 + 0.88 * Math.max(wForest, bankFern)) * (0.36 + 0.64 * valueNoise2D(x, z, 16, 811)) * rockFeather, 0, 1);
      // Warm golden seed-head clumps in sunlit meadow patches
      gcSeed = gcGrass * smoothstep(0.40, 0.80, dryPatch + (med - 0.5) * 0.45);
    }

    return { r, g, b, wRock, wForest, rough, gcGrass, gcFern, gcSeed };
  };

  // 4K Macro Albedo
  for (let py = 0; py < albSize; py++) {
    const z = -WORLD_HALF + ((py + 0.5) / albSize) * WORLD_SIZE;
    for (let px = 0; px < albSize; px++) {
      const x = -WORLD_HALF + ((px + 0.5) / albSize) * WORLD_SIZE;
      const s = evalSurface(x, z);
      const o = (py * albSize + px) * 3;
      alb[o] = clamp255(srgb(s.r));
      alb[o + 1] = clamp255(srgb(s.g));
      alb[o + 2] = clamp255(srgb(s.b));
    }
  }

  // 2K Macro Tangent Normal baked directly from hydraulic-eroded alpine ridges & gullies
  for (let py = 0; py < nrmSize; py++) {
    const z = -WORLD_HALF + ((py + 0.5) / nrmSize) * WORLD_SIZE;
    for (let px = 0; px < nrmSize; px++) {
      const x = -WORLD_HALF + ((px + 0.5) / nrmSize) * WORLD_SIZE;
      const e = 1.6;
      const dX = (terrainHeight(x - e, z) - terrainHeight(x + e, z)) / (2 * e);
      const dZ = (terrainHeight(x, z - e) - terrainHeight(x, z + e)) / (2 * e);
      // Add subtle rock strata micro-relief
      const strataX = (valueNoise2D(x + 1.2, z, 6.0, 601) - valueNoise2D(x - 1.2, z, 6.0, 601)) * 0.22;
      const strataZ = (valueNoise2D(x, z + 1.2, 6.0, 601) - valueNoise2D(x, z - 1.2, 6.0, 601)) * 0.22;
      const gx = clamp(dX * 0.35 + strataX, -0.85, 0.85);
      const gz = clamp(dZ * 0.35 + strataZ, -0.85, 0.85);
      const invL = 1 / Math.hypot(gx, gz, 1);
      const o = (py * nrmSize + px) * 3;
      nrm[o] = clamp255((gx * invL * 0.5 + 0.5) * 255);
      nrm[o + 1] = clamp255((gz * invL * 0.5 + 0.5) * 255);
      nrm[o + 2] = clamp255((invL * 0.5 + 0.5) * 255);
    }
  }

  // 1K Linear Splat Map (R=rock/cliff/pebbles, G=forest humus/moss, B=macroRoughness) + GroundCover Density/Albedo
  const gcDensity = Buffer.allocUnsafe(splatSize * splatSize * 4);
  const gcAlbedo = Buffer.allocUnsafe(splatSize * splatSize * 3);
  for (let py = 0; py < splatSize; py++) {
    const z = -WORLD_HALF + ((py + 0.5) / splatSize) * WORLD_SIZE;
    for (let px = 0; px < splatSize; px++) {
      const x = -WORLD_HALF + ((px + 0.5) / splatSize) * WORLD_SIZE;
      const s = evalSurface(x, z);
      const o3 = (py * splatSize + px) * 3;
      splat[o3] = clamp255(s.wRock * 255);
      splat[o3 + 1] = clamp255(s.wForest * 255);
      splat[o3 + 2] = clamp255(s.rough * 255);

      const o4 = (py * splatSize + px) * 4;
      gcDensity[o4] = clamp255(s.gcGrass * 255);
      gcDensity[o4 + 1] = clamp255(s.gcFern * 255);
      gcDensity[o4 + 2] = clamp255(s.gcSeed * 255);
      gcDensity[o4 + 3] = 255;

      gcAlbedo[o3] = clamp255(srgb(s.r));
      gcAlbedo[o3 + 1] = clamp255(srgb(s.g));
      gcAlbedo[o3 + 2] = clamp255(srgb(s.b));
    }
  }

  const [albPng, nrmPng, splatPng, gcMeshes] = await Promise.all([
    sharp(alb, { raw: { width: albSize, height: albSize, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer(),
    sharp(nrm, { raw: { width: nrmSize, height: nrmSize, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer(),
    sharp(splat, { raw: { width: splatSize, height: splatSize, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer(),
    loadPhotogrammetryGroundCoverMeshes(),
  ]);

  await Promise.all([writeFile(tAlbPath, albPng), writeFile(tNrmPath, nrmPng), writeFile(tSplatPath, splatPng)]);

  // Pack exact 512x512 eroded heightfield + density/albedo maps + 4 real 3D Photogrammetry Mesh Prototypes!
  const gcCol = new BinaryCollector();
  const hSl = gcCol.append(ALPINE_FIELD.hGrid, 4);
  const dSl = gcCol.append(gcDensity, 4);
  const aSl = gcCol.append(gcAlbedo, 4);

  const meshesMeta = [];
  for (const gm of gcMeshes) {
    const pSl = gcCol.append(gm.mesh.pos, 4);
    const nSl = gcCol.append(gm.mesh.norm, 4);
    const uSl = gcCol.append(gm.mesh.uv, 4);
    const iSl = gcCol.append(gm.mesh.idx, 4);
    const albMipMeta = gm.albedoMips.map((m) => {
      const s = gcCol.append(m.data, 4);
      return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
    });
    const normMipMeta = gm.normalMips
      ? gm.normalMips.map((m) => {
          const s = gcCol.append(m.data, 4);
          return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
        })
      : null;
    meshesMeta.push({
      key: gm.key,
      name: gm.name,
      alphaCutoff: 0.0,
      posOffset: pSl.offset, posBytes: pSl.bytes,
      normOffset: nSl.offset, normBytes: nSl.bytes,
      uvOffset: uSl.offset, uvBytes: uSl.bytes,
      idxOffset: iSl.offset, idxBytes: iSl.bytes,
      albedoWidth: gm.texSize,
      albedoHeight: gm.texSize,
      albedoMips: albMipMeta,
      normalMips: normMipMeta,
    });
  }

  const gcGz = gzipSync(gcCol.concat(), { level: 6 });
  const gcMeta = {
    schema: "eengine-ground-cover-baked-v2",
    footprintsRasterized: 0,
    terrain: {
      originX: -WORLD_HALF,
      originZ: -WORLD_HALF,
      sizeX: WORLD_SIZE,
      sizeZ: WORLD_SIZE,
      gridRes: HF_RES,
      heightOffset: hSl.offset,
      heightBytes: hSl.bytes,
      densityWidth: splatSize,
      densityHeight: splatSize,
      densityOffset: dSl.offset,
      densityBytes: dSl.bytes,
      albedoWidth: splatSize,
      albedoHeight: splatSize,
      albedoOffset: aSl.offset,
      albedoBytes: aSl.bytes,
    },
    meshes: meshesMeta,
    gzipBytes: gcGz.byteLength,
  };
  await atomicWrite(join(OUT_DIR, "ground-cover-baked.bin.gz"), gcGz);
  await atomicWrite(join(OUT_DIR, "ground-cover-baked.json"), JSON.stringify(gcMeta, null, 2));
  await writeFile(texCacheStamp, expectedStamp + "\n");

  return { albPng, nrmPng, splatPng, detMeadow, detForest, detRock, terrainDetailMeans };
}

// =========================================================================
// Procedural Box, Terrain Tiles & Shimmering Alpine Creek Water Ribbon
// =========================================================================
function buildBoxGeometry(w, h, d, yBase = 0) {
  const hw = w * 0.5, hd = d * 0.5;
  const y0 = yBase, y1 = yBase + h;
  const faces = [
    { n: [0, 0, 1],  v: [[-hw, y0, hd], [hw, y0, hd], [hw, y1, hd], [-hw, y1, hd]] },
    { n: [0, 0, -1], v: [[hw, y0, -hd], [-hw, y0, -hd], [-hw, y1, -hd], [hw, y1, -hd]] },
    { n: [1, 0, 0],  v: [[hw, y0, hd], [hw, y0, -hd], [hw, y1, -hd], [hw, y1, hd]] },
    { n: [-1, 0, 0], v: [[-hw, y0, -hd], [-hw, y0, hd], [-hw, y1, hd], [-hw, y1, -hd]] },
    { n: [0, 1, 0],  v: [[-hw, y1, hd], [hw, y1, hd], [hw, y1, -hd], [-hw, y1, -hd]] },
    { n: [0, -1, 0], v: [[-hw, y0, -hd], [hw, y0, -hd], [hw, y0, hd], [-hw, y0, hd]] },
  ];
  const pos = new Float32Array(24 * 3);
  const norm = new Float32Array(24 * 3);
  const uv = new Float32Array(24 * 2);
  const idx = new Uint32Array(36);
  let vp = 0, ip = 0;
  for (const f of faces) {
    const base = vp;
    const uvs = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let k = 0; k < 4; k++) {
      pos.set(f.v[k], vp * 3);
      norm.set(f.n, vp * 3);
      uv.set(uvs[k], vp * 2);
      vp++;
    }
    idx.set([base, base + 1, base + 2, base, base + 2, base + 3], ip);
    ip += 6;
  }
  return { pos, norm, uv, idx };
}

function buildTerrainTile(tx, tz, tilesPerAxis, segsPerTile) {
  const tileWorld = WORLD_SIZE / tilesPerAxis;
  const x0 = -WORLD_HALF + tx * tileWorld;
  const z0 = -WORLD_HALF + tz * tileWorld;
  const vertsAxis = segsPerTile + 1;
  const vc = vertsAxis * vertsAxis;
  const pos = new Float32Array(vc * 3);
  const norm = new Float32Array(vc * 3);
  const uv = new Float32Array(vc * 2);
  for (let j = 0; j <= segsPerTile; j++) {
    const z = z0 + (j / segsPerTile) * tileWorld;
    const v = (z + WORLD_HALF) / WORLD_SIZE;
    for (let i = 0; i <= segsPerTile; i++) {
      const x = x0 + (i / segsPerTile) * tileWorld;
      const u = (x + WORLD_HALF) / WORLD_SIZE;
      const k = j * vertsAxis + i;
      const y = terrainHeight(x, z);
      const n = terrainNormal(x, z);
      pos[k * 3] = x; pos[k * 3 + 1] = y; pos[k * 3 + 2] = z;
      norm[k * 3] = n[0]; norm[k * 3 + 1] = n[1]; norm[k * 3 + 2] = n[2];
      uv[k * 2] = u; uv[k * 2 + 1] = v;
    }
  }
  const idx = new Uint32Array(segsPerTile * segsPerTile * 6);
  let p = 0;
  for (let j = 0; j < segsPerTile; j++) {
    for (let i = 0; i < segsPerTile; i++) {
      const a = j * vertsAxis + i, b = a + 1, c = a + vertsAxis, d = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = b;
      idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
  }
  return { pos, norm, uv, idx };
}

function buildAlpineCreekWaterMesh() {
  const segsZ = 220;
  const segsX = 6;
  const zMin = -590, zMax = 660;
  const vc = (segsZ + 1) * (segsX + 1);
  const pos = new Float32Array(vc * 3);
  const norm = new Float32Array(vc * 3);
  const uv = new Float32Array(vc * 2);
  for (let j = 0; j <= segsZ; j++) {
    const tz = j / segsZ;
    const z = lerp(zMin, zMax, tz);
    const cx = creekCenterX(z);
    const wy = creekWaterY(z) - 0.12;
    const hw = creekHalfWidth(z) * 1.18;
    for (let i = 0; i <= segsX; i++) {
      const tx = i / segsX;
      const x = cx + (tx * 2 - 1) * hw;
      const k = j * (segsX + 1) + i;
      pos[k * 3] = x; pos[k * 3 + 1] = wy; pos[k * 3 + 2] = z;
      norm[k * 3] = 0; norm[k * 3 + 1] = 1; norm[k * 3 + 2] = 0;
      uv[k * 2] = tx * 3.0;
      uv[k * 2 + 1] = tz * 95.0;
    }
  }
  const idx = new Uint32Array(segsZ * segsX * 6);
  let p = 0;
  for (let j = 0; j < segsZ; j++) {
    for (let i = 0; i < segsX; i++) {
      const a = j * (segsX + 1) + i, b = a + 1, c = a + (segsX + 1), d = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = b;
      idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
  }
  return { pos, norm, uv, idx };
}

async function synthesizeWaterRippleNormalPng(size = 512) {
  const buf = Buffer.allocUnsafe(size * size * 3);
  for (let y = 0; y < size; y++) {
    const v = (y / size) * Math.PI * 2;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const gx =
        Math.cos(u * 4 + v * 3) * 0.045 +
        Math.cos(u * 9 - v * 6) * 0.032 +
        Math.cos(u * 17 + v * 13) * 0.018;
      const gz =
        Math.sin(u * 3 - v * 5) * 0.050 +
        Math.sin(u * 7 + v * 11) * 0.034 +
        Math.sin(u * 15 - v * 19) * 0.020;
      const inv = 1 / Math.hypot(gx, gz, 1);
      const o = (y * size + x) * 3;
      buf[o] = clamp(Math.round((gx * inv * 0.5 + 0.5) * 255), 0, 255);
      buf[o + 1] = clamp(Math.round((gz * inv * 0.5 + 0.5) * 255), 0, 255);
      buf[o + 2] = clamp(Math.round((inv * 0.5 + 0.5) * 255), 0, 255);
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
}

function yawQuat(rad) {
  const half = rad * 0.5;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

function axisAngleQuat(ax, ay, az, rad) {
  const l = Math.hypot(ax, ay, az) || 1;
  const s = Math.sin(rad * 0.5) / l;
  return [ax * s, ay * s, az * s, Math.cos(rad * 0.5)];
}

function mulQuat(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

// =========================================================================
// Load All 12 Curated AAA Tree Prototypes + 3 Photogrammetry Boulders + Fallen Log
// =========================================================================
async function loadAllPrototypes() {
  const materials = new Map();
  const bakerTexDir = join(WORK_DIR, "baker-tex");
  await mkdir(bakerTexDir, { recursive: true });

  async function registerMat(matKey, spec) {
    if (materials.has(matKey)) return matKey;
    const entry = { ...spec, albedoFile: null, normalFile: null };
    if (spec.albedoPng) {
      const fn = `${sha256(spec.albedoPng).slice(0, 16)}_alb.png`;
      const fp = join(bakerTexDir, fn);
      if (!existsSync(fp)) await writeFile(fp, spec.albedoPng);
      entry.albedoFile = fn;
    }
    if (spec.normalPng) {
      const fn = `${sha256(spec.normalPng).slice(0, 16)}_nrm.png`;
      const fp = join(bakerTexDir, fn);
      if (!existsSync(fp)) await writeFile(fp, spec.normalPng);
      entry.normalFile = fn;
    }
    materials.set(matKey, entry);
    return matKey;
  }

  const prototypes = new Map();

  for (const sp of SPECIES_CATALOG_SPEC) {
    const glbPath = join(SOURCES_DIR, sp.file);
    assert.ok(existsSync(glbPath), `Missing staged AAA source GLB: ${glbPath}`);
    const { doc, bin } = readGlbFile(await readFile(glbPath));

    const parents = new Int32Array(doc.nodes.length).fill(-1);
    doc.nodes.forEach((n, i) => (n.children ?? []).forEach((c) => { parents[c] = i; }));
    const worldMats = new Array(doc.nodes.length);
    const getWorld = (i) => {
      if (worldMats[i]) return worldMats[i];
      const local = nodeLocalMat(doc.nodes[i]);
      return (worldMats[i] = parents[i] >= 0 ? mul4(getWorld(parents[i]), local) : local);
    };

    let primaryBarkMatIdx = -1;
    if (sp.mergeBarkSubmeshes) {
      primaryBarkMatIdx = doc.materials.findIndex(
        (m) => /bark/i.test(m.name ?? "") && m.pbrMetallicRoughness?.baseColorTexture !== undefined
      );
    }

    const subs = [];
    for (let ni = 0; ni < doc.nodes.length; ni++) {
      const node = doc.nodes[ni];
      if (node.mesh === undefined) continue;
      const mesh = doc.meshes[node.mesh];
      const mName = mesh.name ?? "";
      if (sp.theGroveBirchWoodSimplify && (/TheGrove.*Twigs|^Cube__0$/i.test(mName))) continue;
      const wm = getWorld(ni);

      for (const pr of mesh.primitives) {
        let srcMatIdx = pr.material ?? 0;
        const gmOrig = doc.materials[srcMatIdx] ?? {};
        const origMatName = (gmOrig.name ?? "").toLowerCase();

        if (sp.dropCapMats && /^cap_/.test(origMatName)) continue;
        if (sp.dropDefaultMat && origMatName === "default") continue;
        if (sp.mergeBarkSubmeshes && primaryBarkMatIdx >= 0 && /bark/i.test(origMatName)) {
          srcMatIdx = primaryBarkMatIdx;
        }

        const gm = doc.materials[srcMatIdx] ?? {};
        const ml = (gm.name ?? "").toLowerCase();
        const isFol =
          gm.alphaMode === "MASK" ||
          gm.alphaMode === "BLEND" ||
          /leaf|leaves|flower|fern|foliage|needle|card|2_sided|cube__0|lambert2sg|stem/.test(ml);

        const rawP = readAccessorFloat(doc, bin, pr.attributes.POSITION, 3);
        const rawN =
          pr.attributes.NORMAL !== undefined
            ? readAccessorFloat(doc, bin, pr.attributes.NORMAL, 3)
            : new Float32Array(rawP.length);
        const uv =
          pr.attributes.TEXCOORD_0 !== undefined
            ? readAccessorFloat(doc, bin, pr.attributes.TEXCOORD_0, 2)
            : new Float32Array((rawP.length / 3) * 2);
        const uvXform = gm.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform;
        if (uvXform) {
          const sx = uvXform.scale?.[0] ?? 1;
          const sy = uvXform.scale?.[1] ?? 1;
          const ox = uvXform.offset?.[0] ?? 0;
          const oy = uvXform.offset?.[1] ?? 0;
          const rot = uvXform.rotation ?? 0;
          const cr = Math.cos(rot), sr = Math.sin(rot);
          for (let i = 0; i < uv.length; i += 2) {
            const su = uv[i] * sx, sv = uv[i + 1] * sy;
            uv[i] = su * cr + sv * sr + ox;
            uv[i + 1] = -su * sr + sv * cr + oy;
          }
        }
        const idx = readAccessorIndices(doc, bin, pr.indices, rawP.length / 3);
        const { pos, norm, flip } = transformPosNorm(rawP, rawN, wm);
        if (flip) {
          for (let i = 0; i < idx.length; i += 3) {
            const tmp = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = tmp;
          }
        }

        const mk = `${sp.name}_m${srcMatIdx}`;
        if (!materials.has(mk)) {
          const bcRaw = getGlbImageBuffer(doc, bin, gm.pbrMetallicRoughness?.baseColorTexture?.index);
          const nmRaw = getGlbImageBuffer(doc, bin, gm.normalTexture?.index);
          const albedoPng = bcRaw ? await prepareImagePng(Buffer.from(bcRaw), { maxDim: 1024, isFoliage: isFol }) : null;
          const normalPng = nmRaw ? await prepareImagePng(Buffer.from(nmRaw), { maxDim: 512, isNormal: true }) : null;
          const baseFac = gm.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1];
          const tint = isFol ? sp.leafTint : [0.88, 0.88, 0.86];
          await registerMat(mk, {
            name: mk,
            albedoPng,
            normalPng,
            baseColorFactor: [baseFac[0] * tint[0], baseFac[1] * tint[1], baseFac[2] * tint[2], 1.0],
            roughnessFactor: isFol ? sp.leafRoughness : 0.90,
            isFoliage: isFol,
            alphaCutoff: isFol ? sp.alphaCutoff : 0.5,
            doubleSided: isFol,
          });
        }
        subs.push({ matKey: mk, pos, norm, uv, idx });
      }
    }

    let merged = mergeSubmeshesByMaterial(subs);
    if (sp.theGroveBirchWoodSimplify) {
      merged = merged.map((s) =>
        !materials.get(s.matKey).isFoliage
          ? { matKey: s.matKey, ...simplifyOpaqueWoodMeshopt(s, sp.theGroveBirchWoodSimplify, 0.04) }
          : s
      );
    }
    const normalized = normalizePrototypeSubmeshes(merged, sp.targetHeight, sp.rootSink);
    if (sp.organicShrubSculpt) {
      let maxRx = 0.01, maxRz = 0.01, maxY = 0.01;
      for (const s of normalized) {
        for (let i = 0; i < s.pos.length; i += 3) {
          maxRx = Math.max(maxRx, Math.abs(s.pos[i]));
          maxY = Math.max(maxY, s.pos[i + 1]);
          maxRz = Math.max(maxRz, Math.abs(s.pos[i + 2]));
        }
      }
      for (const s of normalized) {
        for (let i = 0; i < s.pos.length; i += 3) {
          const nx = s.pos[i] / maxRx;
          const ny = clamp(s.pos[i + 1] / maxY, 0, 1);
          const nz = s.pos[i + 2] / maxRz;
          const theta = Math.atan2(nz, nx);
          const rRect = Math.max(Math.abs(nx), Math.abs(nz));
          const rCirc = Math.hypot(nx, nz);
          const roundFac = rCirc > 1e-4 ? Math.min(1, rRect / rCirc) : 1;
          const lobe = 1.0 + 0.22 * Math.sin(theta * 3.0 + 0.7) + 0.14 * Math.cos(theta * 2.0 - 0.4);
          const xzScale = (0.76 + 0.24 * roundFac) * (0.90 + 0.22 * Math.sin(ny * Math.PI)) * lobe * 1.18;
          const dome = Math.max(0.28, 1.0 - 0.42 * Math.min(1.2, rCirc * rCirc)) * (0.88 + 0.16 * Math.cos(theta * 3.0 + 1.2));
          s.pos[i] *= xzScale;
          s.pos[i + 2] *= xzScale * (maxRx / maxRz) * 0.92;
          s.pos[i + 1] = s.pos[i + 1] * dome;
        }
      }
    }
    const tris = Math.round(normalized.reduce((acc, s) => acc + s.idx.length / 3, 0));
    console.log(
      `  [proto] ${sp.name.padEnd(16)} tris=${String(tris).padStart(6)} submeshes=${normalized.length} height=${sp.targetHeight}m sink=${sp.rootSink}m`
    );
    prototypes.set(sp.name, { submeshes: normalized, tris });
  }

  // Load 3 distinct PolyHaven Alpine Granite Boulder Prototypes (cleanly simplified ~1.2K-1.4K tris!)
  const boulderSpecs = [
    { key: "Rock_Boulder_A", dir: "ph_boulder_01", gltf: "boulder_01_1k.gltf", diff: "textures/boulder_01_diff_1k.jpg", norm: "textures/boulder_01_nor_gl_1k.jpg", h: 2.2, tint: [0.54, 0.58, 0.56, 1.0] },
    { key: "Rock_Boulder_B", dir: "ph_namaqualand_boulder_02", gltf: "namaqualand_boulder_02_1k.gltf", diff: "textures/namaqualand_boulder_02_diff_1k.jpg", norm: "textures/namaqualand_boulder_02_nor_gl_1k.jpg", h: 2.5, tint: [0.52, 0.55, 0.56, 1.0] },
    { key: "Rock_Boulder_C", dir: "ph_namaqualand_boulder_03", gltf: "namaqualand_boulder_03_1k.gltf", diff: "textures/namaqualand_boulder_03_diff_1k.jpg", norm: "textures/namaqualand_boulder_03_nor_gl_1k.jpg", h: 1.9, tint: [0.48, 0.54, 0.50, 1.0] },
  ];
  const boulderProtos = [];
  for (const bs of boulderSpecs) {
    const dir = join(BLENDER_CITY_MODELS, bs.dir);
    const gltfPath = join(dir, bs.gltf);
    if (!existsSync(gltfPath)) continue;
    const bDoc = JSON.parse(await readFile(gltfPath, "utf8"));
    const bBin = await readFile(join(dir, bDoc.buffers[0].uri));
    const pr = bDoc.meshes[0].primitives[0];
    const pos = readAccessorFloat(bDoc, bBin, pr.attributes.POSITION, 3);
    const norm = readAccessorFloat(bDoc, bBin, pr.attributes.NORMAL, 3);
    const uv = readAccessorFloat(bDoc, bBin, pr.attributes.TEXCOORD_0, 2);
    const idx = readAccessorIndices(bDoc, bBin, pr.indices, pos.length / 3);
    const [sloppyIdx] = MeshoptSimplifier.simplifySloppy(idx, pos, 3, null, 1400 * 3, 0.25);
    const sim = compactMesh(pos, norm, uv, sloppyIdx);
    const bTris = Math.round(sim.idx.length / 3);
    assert.ok(bTris <= 2200, `${bs.key} failed to simplify: ${bTris}`);
    const mk = `${bs.key}_Mat`;
    await registerMat(mk, {
      name: mk,
      albedoPng: existsSync(join(dir, bs.diff)) ? await prepareImagePng(join(dir, bs.diff), { maxDim: 512 }) : null,
      normalPng: existsSync(join(dir, bs.norm)) ? await prepareImagePng(join(dir, bs.norm), { maxDim: 512, isNormal: true }) : null,
      baseColorFactor: bs.tint,
      roughnessFactor: 0.88,
      isFoliage: false,
      alphaCutoff: 0.5,
      doubleSided: false,
    });
    const normRock = normalizePrototypeSubmeshes([{ matKey: mk, ...sim }], bs.h, bs.h * 0.24)[0];
    console.log(`  [prop ] ${bs.key.padEnd(16)} tris=${bTris} (weathered alpine granite)`);
    boulderProtos.push({ key: bs.key, sub: normRock });
  }

  // Fallen Mossy Forest Log extracted from Oak_White's bark trunk (rotated horizontal, ~900 tris!)
  let fallenLogProto = null;
  const oakBark = prototypes.get("Oak_White")?.submeshes.find((s) => !materials.get(s.matKey).isFoliage);
  if (oakBark) {
    // Keep trunk vertices with y in [0.4m, 6.2m] and simplify to ~850 tris, then lay horizontally along +X!
    const keptIdx = [];
    for (let i = 0; i < oakBark.idx.length; i += 3) {
      const a = oakBark.idx[i], b = oakBark.idx[i + 1], c = oakBark.idx[i + 2];
      const ya = oakBark.pos[a * 3 + 1], yb = oakBark.pos[b * 3 + 1], yc = oakBark.pos[c * 3 + 1];
      if (ya >= 0.3 && ya <= 6.5 && yb >= 0.3 && yb <= 6.5 && yc >= 0.3 && yc <= 6.5) {
        keptIdx.push(a, b, c);
      }
    }
    if (keptIdx.length >= 90) {
      const comp = compactMesh(oakBark.pos, oakBark.norm, oakBark.uv, new Uint32Array(keptIdx));
      const [simIdx] = MeshoptSimplifier.simplifySloppy(comp.idx, comp.pos, 3, null, 850 * 3, 0.15);
      const log = compactMesh(comp.pos, comp.norm, comp.uv, simIdx);
      // Rotate Y->X so the log lies naturally flat along the forest floor
      const posH = new Float32Array(log.pos.length);
      const nrmH = new Float32Array(log.norm.length);
      let minY = Infinity;
      for (let i = 0; i < log.pos.length; i += 3) {
        posH[i] = log.pos[i + 1] - 3.2;
        posH[i + 1] = -log.pos[i];
        posH[i + 2] = log.pos[i + 2];
        if (posH[i + 1] < minY) minY = posH[i + 1];
        nrmH[i] = log.norm[i + 1];
        nrmH[i + 1] = -log.norm[i];
        nrmH[i + 2] = log.norm[i + 2];
      }
      for (let i = 0; i < posH.length; i += 3) posH[i + 1] -= minY + 0.16;
      fallenLogProto = { matKey: oakBark.matKey, pos: posH, norm: nrmH, uv: log.uv, idx: log.idx };
      console.log(`  [prop ] Log_Fallen       tris=${Math.round(log.idx.length / 3)} (mossy woodland fallen log)`);
    }
  }

  return { prototypes, materials, boulderProtos, fallenLogProto, bakerTexDir };
}

// =========================================================================
// Bake 8x8 @ 256px (Exact 2048x2048 Power-of-2!) 2x2 SSAA Volumetric Impostors
// =========================================================================
async function bakeOrLoadImpostors(prototypes, materials, bakerTexDir) {
  const GRID_SIZE = 8;
  const CELL_SIZE = 256;
  const atlasSize = GRID_SIZE * CELL_SIZE; // Exact 2048x2048 power-of-2! 4x sharper leaf clusters!
  const planeBytes = atlasSize * atlasSize * 4;
  const canopyVolumeBytes = 16 * 16 * 16 * 2;
  const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;

  const speciesOrder = SPECIES_CATALOG_SPEC.map((s) => s.name);
  const hashObj = speciesOrder.map((n) => ({
    n,
    tris: prototypes.get(n).tris,
    mats: prototypes.get(n).submeshes.map((s) => {
      const m = materials.get(s.matKey);
      return [m.albedoFile, m.normalFile, m.baseColorFactor, m.roughnessFactor, m.isFoliage, m.alphaCutoff];
    }),
  }));
  const bakeHash = sha256(JSON.stringify({
    GRID_SIZE, CELL_SIZE, FOLIAGE_SSS, hashObj,
    sinks: SPECIES_CATALOG_SPEC.map((s) => [s.name, s.rootSink, s.alphaCutoff, s.leafTint, !!s.organicShrubSculpt]),
    v: "v3-alpine-256px-r1",
  }));
  const stampPath = join(OUT_DIR, ".impostor-v3.hash");
  const metaOutPath = join(OUT_DIR, "impostors-meta.json");
  const binOutPath = join(OUT_DIR, "impostors-atlas.bin.gz");

  if (
    !FORCE_IMPOSTORS &&
    existsSync(stampPath) &&
    existsSync(metaOutPath) &&
    existsSync(binOutPath) &&
    (await readFile(stampPath, "utf8")).trim() === bakeHash
  ) {
    console.log("[foliage-lab] Reusing cached 8x8@256px (2048^2) Volumetric Impostor atlas.");
    return JSON.parse(await readFile(metaOutPath, "utf8"));
  }

  console.log(`\n[foliage-lab] Baking ${speciesOrder.length} AAA species at ${GRID_SIZE}x${GRID_SIZE}@${CELL_SIZE}px (${atlasSize}^2 PoT, 2x2 SSAA, 64-ray AO + 16^3 volume)...`);
  const bakerGeom = new BinaryCollector();
  const bakerMaterials = {};
  const impostorSpecs = speciesOrder.map((name, layerIndex) => {
    let alphaCutoff = 0.32;
    const submeshes = prototypes.get(name).submeshes.map((sub, pi) => {
      const m = materials.get(sub.matKey);
      if (!bakerMaterials[sub.matKey]) {
        bakerMaterials[sub.matKey] = {
          albedoFile: m.albedoFile,
          normalFile: m.normalFile,
          baseColorFactor: m.baseColorFactor,
          roughnessFactor: m.roughnessFactor,
          isFoliage: m.isFoliage,
          alphaCutoff: m.alphaCutoff,
          doubleSided: m.doubleSided,
        };
      }
      if (m.isFoliage) alphaCutoff = m.alphaCutoff;
      const pS = bakerGeom.append(sub.pos, 4);
      const nS = bakerGeom.append(sub.norm, 4);
      const uS = bakerGeom.append(sub.uv, 4);
      const iS = bakerGeom.append(sub.idx, 4);
      return {
        name: `${name}_${pi}`,
        material: sub.matKey,
        posOff: pS.offset, posBytes: pS.bytes,
        normOff: nS.offset, normBytes: nS.bytes,
        uvOff: uS.offset, uvBytes: uS.bytes,
        idxOff: iS.offset, idxBytes: iS.bytes,
      };
    });
    return { layerIndex, name, alphaCutoff, submeshes };
  });

  const bakerJobSpec = { gridSize: GRID_SIZE, cellSize: CELL_SIZE, sss: FOLIAGE_SSS, materials: bakerMaterials, impostors: impostorSpecs };
  const bakerGeomBuf = bakerGeom.concat();
  const layerBuffers = new Array(speciesOrder.length);
  const layerMetas = new Array(speciesOrder.length);

  const { createServer } = await import(pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href);
  const { chromium } = await import(pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href);

  const engineSrcRoot = resolve(root, "engine/src").replaceAll("\\", "/");
  const bakerDir = join(WORK_DIR, "baker-app");
  await mkdir(bakerDir, { recursive: true });
  await writeFile(
    join(bakerDir, "baker.html"),
    `<!doctype html><html><head><link rel="icon" href="data:,"></head><body><canvas id="c" width="256" height="256"></canvas><script type="module" src="/baker.ts"></script></body></html>`
  );
  await writeFile(join(bakerDir, "baker.ts"), `
import { DataType, DrawSide, Geometry, Renderer, StandardMaterial, Texture, TextureImage, TransparencyMode } from "${engineSrcRoot}/index.ts";
import { Attribute } from "${engineSrcRoot}/geometry/Attribute.ts";
import { GeometryAttribute } from "${engineSrcRoot}/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "${engineSrcRoot}/geometry/GeometryBuilder.ts";

async function loadTexture(url: string, isSrgb: boolean): Promise<Texture> {
  const res = await fetch(url);
  const bmp = await createImageBitmap(await res.blob());
  const off = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = off.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const rgba = new Uint8Array(ctx.getImageData(0, 0, bmp.width, bmp.height).data.buffer);
  const w = bmp.width, h = bmp.height;
  bmp.close();
  const img = TextureImage.fromArrayBuffer(rgba.buffer, 4, DataType.Uint8, w, h, 1);
  img.normalized = true;
  img.color_space = isSrgb ? 1 : 0;
  return Texture.from(img);
}

async function runBake(): Promise<number> {
  const canvas = document.querySelector<HTMLCanvasElement>("#c")!;
  const context = canvas.getContext("webgpu")!;
  const [spec, geomBuf] = await Promise.all([
    fetch("/__spec.json").then(r => r.json()),
    fetch("/__geom.bin").then(r => r.arrayBuffer())
  ]);
  const renderer = new Renderer({
    enableVsm: false, enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false }
  });
  await renderer.initialize({ context });
  renderer.resize(256, 256);

  const matCache = new Map<string, StandardMaterial>();
  const getMat = async (mKey: string) => {
    if (matCache.has(mKey)) return matCache.get(mKey)!;
    const info = spec.materials[mKey];
    const mat = new StandardMaterial();
    mat.name = mKey;
    if (info.albedoFile) mat.texture_albedo = await loadTexture("/__tex/" + info.albedoFile, true);
    if (info.normalFile) mat.texture_normal = await loadTexture("/__tex/" + info.normalFile, false);
    mat.diffuse_color.set(info.baseColorFactor[0], info.baseColorFactor[1], info.baseColorFactor[2], info.baseColorFactor[3]);
    mat.roughness_factor = info.roughnessFactor;
    mat.metallic_factor = 0;
    if (info.isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = info.alphaCutoff ?? 0.32;
      mat.draw_side = DrawSide.Double;
      mat.translucency_color.set(spec.sss.translucencyColor[0], spec.sss.translucencyColor[1], spec.sss.translucencyColor[2], 1);
      mat.translucency_weight = spec.sss.translucencyWeight;
      mat.subsurface_power = spec.sss.subsurfacePower;
      mat.subsurface_thickness = spec.sss.subsurfaceThickness;
    } else {
      mat.draw_side = info.doubleSided ? DrawSide.Double : DrawSide.Front;
    }
    matCache.set(mKey, mat);
    return mat;
  };

  for (const item of spec.impostors) {
    const subs = [];
    for (const s of item.submeshes) {
      const b = new GeometryBuilder();
      b.name = s.name;
      b.index = Attribute.from(new Uint32Array(geomBuf, s.idxOff, s.idxBytes / 4), 1, "index");
      b.addAttribute(Attribute.from(new Float32Array(geomBuf, s.posOff, s.posBytes / 4), 3, GeometryAttribute.Position));
      b.addAttribute(Attribute.from(new Float32Array(geomBuf, s.normOff, s.normBytes / 4), 3, GeometryAttribute.Normal));
      b.addAttribute(Attribute.from(new Float32Array(geomBuf, s.uvOff, s.uvBytes / 4), 2, GeometryAttribute.Uv0));
      b.computeTangents();
      subs.push({ geometry: new Geometry(b.toSourceGeometry({ sourceId: "fl3:" + s.name })), material: await getMat(s.material) });
    }
    const handle = renderer.bakeOctahedralImpostor(subs, { gridSize: spec.gridSize, cellSize: spec.cellSize, alphaCutoff: item.alphaCutoff });
    const planes = await renderer.readbackOctahedralImpostorMip0(handle);
    const pB = planes.albedoAlphaMip0.byteLength;
    const vB = new Uint8Array(planes.canopyVolumeWords.buffer, planes.canopyVolumeWords.byteOffset, planes.canopyVolumeWords.byteLength);
    const comb = new Uint8Array(pB * 4 + vB.byteLength);
    comb.set(planes.albedoAlphaMip0, 0); comb.set(planes.normalDepthMip0, pB); comb.set(planes.ormSssMip0, pB * 2);
    comb.set(planes.canopyVisMip0, pB * 3); comb.set(vB, pB * 4);
    const meta = encodeURIComponent(JSON.stringify({
      layerIndex: item.layerIndex, name: item.name, center: Array.from(handle.center), radius: handle.radius,
      alphaCutoff: handle.alphaCutoff, subsurfaceColor: Array.from(handle.subsurfaceColor),
      subsurfaceWeight: handle.subsurfaceWeight, subsurfacePower: handle.subsurfacePower,
      subsurfaceThickness: handle.subsurfaceThickness, depthScale: handle.depthScale
    }));
    const r = await fetch("/__up?idx=" + item.layerIndex + "&meta=" + meta, { method: "POST", body: comb });
    if (!r.ok) throw new Error("Upload failed " + item.layerIndex);
  }
  renderer.destroy();
  return spec.impostors.length;
}
Object.assign(window, { __runBake: runBake });
`);

  const viteSrv = await createServer({
    root: bakerDir, configFile: false, logLevel: "error",
    server: { host: "127.0.0.1", port: 0, fs: { allow: [root] } },
    plugins: [{
      name: "fl-baker",
      configureServer(srv) {
        srv.middlewares.use((req, res, next) => {
          const u = new URL(req.url ?? "/", "http://127.0.0.1");
          if (u.pathname === "/__spec.json") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(bakerJobSpec)); return; }
          if (u.pathname === "/__geom.bin") { res.end(bakerGeomBuf); return; }
          if (u.pathname.startsWith("/__tex/")) {
            readFile(join(bakerTexDir, u.pathname.slice(7)))
              .then((b) => { res.setHeader("Content-Type", "image/png"); res.end(b); })
              .catch(() => { res.statusCode = 404; res.end(); });
            return;
          }
          if (u.pathname === "/__up" && req.method === "POST") {
            const idx = Number(u.searchParams.get("idx"));
            const meta = JSON.parse(decodeURIComponent(u.searchParams.get("meta") ?? "{}"));
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
              const b = Buffer.concat(chunks);
              if (b.byteLength !== expectedUploadBytes) {
                res.statusCode = 400; res.end(`Expected ${expectedUploadBytes}, got ${b.byteLength}`); return;
              }
              layerBuffers[idx] = b;
              layerMetas[idx] = meta;
              console.log(`  [baked ${idx + 1}/${speciesOrder.length}] ${meta.name} (R=${meta.radius.toFixed(2)}m)`);
              res.end("ok");
            });
            return;
          }
          next();
        });
      },
    }],
  });
  await viteSrv.listen();
  const port = viteSrv.httpServer.address().port;
  const browser = await chromium.launch({
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    args: ["--enable-dawn-features=allow_unsafe_apis", "--disable-gpu-vsync"],
    ignoreDefaultArgs: ["--enable-unsafe-swiftshader", "--no-sandbox", "--unsafely-disable-devtools-self-xss-warnings"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 256, height: 256 } });
    page.on("pageerror", (e) => console.error("[baker pageerror]", e));
    await page.goto(`http://127.0.0.1:${port}/baker.html`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => typeof window.__runBake === "function", { timeout: 60000 });
    await page.evaluate(() => window.__runBake());
  } finally {
    await browser.close();
    await viteSrv.close();
  }

  const outBin = new BinaryCollector();
  const layersOut = [];
  for (let i = 0; i < speciesOrder.length; i++) {
    const buf = layerBuffers[i];
    assert.ok(buf, `Missing baked impostor layer ${i}`);
    const aS = outBin.append(buf.subarray(0, planeBytes), 4);
    const nS = outBin.append(buf.subarray(planeBytes, planeBytes * 2), 4);
    const oS = outBin.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
    const cS = outBin.append(buf.subarray(planeBytes * 3, planeBytes * 4), 4);
    const vS = outBin.append(buf.subarray(planeBytes * 4, planeBytes * 4 + canopyVolumeBytes), 4);
    layersOut.push({
      ...layerMetas[i],
      albedoOffset: aS.offset, normalOffset: nS.offset, ormOffset: oS.offset, canopyVisOffset: cS.offset,
      canopyVolumeOffset: vS.offset, canopyVolumeBytes: vS.bytes,
    });
  }
  const gz = gzipSync(outBin.concat(), { level: 6 });
  const finalMeta = {
    schema: "eengine-octahedral-impostor-atlas-v1",
    gridSize: GRID_SIZE, cellSize: CELL_SIZE, atlasSize, planeBytes,
    rawBytes: outBin.byteLength, gzipBytes: gz.byteLength,
    layers: layersOut,
  };
  await atomicWrite(binOutPath, gz);
  await atomicWrite(metaOutPath, JSON.stringify(finalMeta, null, 2));
  await writeFile(stampPath, bakeHash + "\n");
  console.log(`[foliage-lab] Baked ${GRID_SIZE}x${GRID_SIZE}@${CELL_SIZE}px atlas (${(gz.byteLength / 1048576).toFixed(1)} MiB gz) -> ${OUT_DIR}`);
  return finalMeta;
}

// =========================================================================
// Natural Alpine Ecological Placement Generator (4-Stratum + Clustered Boulders + Logs)
// =========================================================================
function generatePlacements() {
  const rng = makeRng(20261209);
  const baseTrees = [];
  const museum3d = [];
  const museumImp = [];
  const calibrationBoards = [];
  const runwayPillars = [];
  const boulders = []; // { protoIdx, t, r, s }
  const fallenLogs = []; // { t, r, s }
  const ring25k = [];
  const ring40k = [];
  const ring25kExt = [];

  // Zone B: Secluded 12-Species Botanical Museum (SW shelf behind ridge, x = -860)
  const museumCatalog = [];
  const museumStartZ = MUSEUM_Z_MIN + 40;
  const museumStepZ = 44;
  SPECIES_CATALOG_SPEC.forEach((sp, i) => {
    const z = museumStartZ + i * museumStepZ;
    const isSmall = sp.targetHeight < 3.0;
    const xOffset = isSmall ? 5.2 : 11.5;
    const lx = MUSEUM_CENTER_X - xOffset;
    const rx = MUSEUM_CENTER_X + xOffset;
    const ly = terrainHeight(lx, z);
    const ry = terrainHeight(rx, z);
    museum3d.push({ proto: sp.name, t: [lx, ly, z], r: yawQuat(0.35), s: [1, 1, 1] });
    museumImp.push({ proto: sp.name, t: [rx, ry, z], r: yawQuat(0.35), s: [1, 1, 1] });
    const bxL = MUSEUM_CENTER_X - 24;
    const bxR = MUSEUM_CENTER_X + 24;
    calibrationBoards.push({ t: [bxL, terrainHeight(bxL, z), z], r: yawQuat(0), s: [1, 1, 1] });
    calibrationBoards.push({ t: [bxR, terrainHeight(bxR, z), z], r: yawQuat(0), s: [1, 1, 1] });
    museumCatalog.push({
      index: i,
      name: sp.name,
      label: sp.label,
      category: sp.category,
      targetHeight: sp.targetHeight,
      left3dPos: [lx, ly, z],
      rightImpPos: [rx, ry, z],
      cameraEye: [MUSEUM_CENTER_X, ly + sp.museumCamY, z + sp.museumCamDist],
      cameraTarget: [MUSEUM_CENTER_X, ly + sp.museumTargetY, z],
    });
  });

  // Zone C: Secluded 1.2 km LOD & Shadow Runway (SE shelf behind ridge, x = +885)
  const runwaySpecies = ["Oak_White", "Spruce_Blue", "Birch_Silver", "Pine_Mountain", "Maple_Red", "Cypress_Valley"];
  for (let d = 50, idx = 0; d <= 1200; d += 50, idx++) {
    const z = RUNWAY_Z_START - d;
    const spL = runwaySpecies[idx % runwaySpecies.length];
    const spR = runwaySpecies[(idx + 2) % runwaySpecies.length];
    const xL = RUNWAY_CENTER_X - 18, xR = RUNWAY_CENTER_X + 18;
    const xLO = RUNWAY_CENTER_X - 36, xRO = RUNWAY_CENTER_X + 36;
    baseTrees.push({ proto: spL, t: [xL, terrainHeight(xL, z), z], r: yawQuat(idx * 0.7), s: [1.0, 1.0, 1.0] });
    baseTrees.push({ proto: spR, t: [xR, terrainHeight(xR, z), z], r: yawQuat(idx * 1.1), s: [1.0, 1.0, 1.0] });
    if (d % 100 === 0) {
      baseTrees.push({ proto: "Spruce_Blue", t: [xLO, terrainHeight(xLO, z), z], r: yawQuat(idx * 0.4), s: [1.1, 1.1, 1.1] });
      baseTrees.push({ proto: "Oak_White", t: [xRO, terrainHeight(xRO, z), z], r: yawQuat(idx * 0.9), s: [1.05, 1.05, 1.05] });
    }
  }
  const majorMarks = [
    { dist: 50, colorIdx: 0 }, { dist: 100, colorIdx: 1 }, { dist: 200, colorIdx: 2 },
    { dist: 400, colorIdx: 3 }, { dist: 800, colorIdx: 4 }, { dist: 1200, colorIdx: 5 },
  ];
  for (const m of majorMarks) {
    const z = RUNWAY_Z_START - m.dist;
    const y = terrainHeight(RUNWAY_CENTER_X, z);
    runwayPillars.push({ dist: m.dist, colorIdx: m.colorIdx, t: [RUNWAY_CENTER_X - 58, y, z] });
    runwayPillars.push({ dist: m.dist, colorIdx: m.colorIdx, t: [RUNWAY_CENTER_X + 58, y, z] });
  }

  // Geological Clustered Mossy Granite Boulder Groups (creek bends, rapids & alpine talus slopes — NO isolated potatoes!)
  for (let c = 0; c < 42; c++) {
    const isCreekCluster = c < 28;
    const cz = isCreekCluster ? -420 + rng() * 980 : -680 + rng() * 1160;
    const hw = creekHalfWidth(cz);
    const side = rng() < 0.5 ? -1 : 1;
    const cx = isCreekCluster
      ? creekCenterX(cz) + side * (hw * 0.85 + rng() * 8.5)
      : (rng() * 2 - 1) * 620;
    if (museumMask(cx, cz) > 0.05 || runwayMask(cx, cz) > 0.05) continue;
    const [, ny] = terrainNormal(cx, cz);
    if (!isCreekCluster && ny > 0.88) continue;

    // 1 hero anchor boulder + 2-4 smaller companion rocks nestled closely around it!
    const count = 3 + Math.floor(rng() * 3);
    for (let k = 0; k < count; k++) {
      const spread = k === 0 ? 0 : 1.4 + rng() * 4.4;
      const ang = rng() * Math.PI * 2;
      const rx = cx + Math.cos(ang) * spread;
      const rz = cz + Math.sin(ang) * spread;
      const rh = terrainHeight(rx, rz);
      const sc = k === 0 ? (isCreekCluster ? 0.95 + rng() * 0.95 : 1.3 + rng() * 1.4) : 0.38 + rng() * 0.65;
      boulders.push({
        protoIdx: Math.floor(rng() * 3),
        t: [rx, rh - 0.34 * sc, rz],
        r: yawQuat(rng() * Math.PI * 2),
        s: [sc * (0.9 + rng() * 0.35), sc * (0.55 + rng() * 0.35), sc * (0.9 + rng() * 0.35)],
      });
    }
  }

  // Fallen Mossy Woodland Logs nestled in forest floor groves & along creek banks
  for (let i = 0; i < 120 && fallenLogs.length < 34; i++) {
    const z = -340 + rng() * 680;
    const hw = creekHalfWidth(z);
    const side = rng() < 0.5 ? -1 : 1;
    const x = creekCenterX(z) + side * (hw + 6 + rng() * 110);
    if (museumMask(x, z) > 0.05 || runwayMask(x, z) > 0.05) continue;
    const h = terrainHeight(x, z);
    const [, ny] = terrainNormal(x, z);
    if (ny < 0.86 || h > 95) continue;
    const sc = 0.72 + rng() * 0.52;
    const yaw = rng() * Math.PI * 2;
    const pitch = (rng() - 0.5) * 0.14;
    fallenLogs.push({
      t: [x, h - 0.12 * sc, z],
      r: mulQuat(yawQuat(yaw), axisAngleQuat(0, 0, 1, pitch)),
      s: [sc, sc, sc],
    });
  }

  // Authentic Alpine-Temperate Biome Selector (altitude + hydraulic moisture + slope)
  const pickCanopySpecies = (x, z, h, slope, flow) => {
    const u = rng();
    const cDist = Math.abs(x - creekCenterX(z));
    // Subalpine timberline (> 115 m or steep mountain spurs): pure Pacific Northwest conifers!
    if (h > 115 || slope > 0.14) {
      if (u < 0.48) return { proto: "Spruce_Blue", sc: 0.76 + rng() * 0.58 };
      if (u < 0.80) return { proto: "Pine_Mountain", sc: 0.78 + rng() * 0.54 };
      if (u < 0.94) return { proto: "Cypress_Valley", sc: 0.80 + rng() * 0.46 };
      return { proto: "Birch_Silver", sc: 0.72 + rng() * 0.34 };
    }
    // Riparian creek banks: Silver Birch, Autumn Japanese Maple, Oaks & Ferns!
    if (cDist < creekHalfWidth(z) + 42 && Math.abs(z - 20) < 520 && h < 42) {
      if (u < 0.28) return { proto: "Birch_Silver", sc: 0.82 + rng() * 0.44 };
      if (u < 0.46) return { proto: "Maple_Japanese", sc: 0.88 + rng() * 0.44 };
      if (u < 0.64) return { proto: "Oak_White", sc: 0.84 + rng() * 0.40 };
      if (u < 0.80) return { proto: "Linden_Euro", sc: 0.82 + rng() * 0.38 };
      if (u < 0.92) return { proto: "Spruce_Blue", sc: 0.84 + rng() * 0.42 };
      return { proto: "Cypress_Valley", sc: 0.84 + rng() * 0.38 };
    }
    // Mid-elevation foothills (42..115 m): dramatic mixed conifer-broadleaf slopes with autumn maple touches
    if (h > 42) {
      const coniferBias = flow > 0.28 ? 0.64 : 0.54;
      if (u < coniferBias * 0.52) return { proto: "Spruce_Blue", sc: 0.80 + rng() * 0.56 };
      if (u < coniferBias * 0.84) return { proto: "Pine_Mountain", sc: 0.78 + rng() * 0.52 };
      if (u < coniferBias) return { proto: "Cypress_Valley", sc: 0.82 + rng() * 0.44 };
      if (u < 0.72) return { proto: "Oak_White", sc: 0.82 + rng() * 0.42 };
      if (u < 0.82) return { proto: "Linden_Euro", sc: 0.80 + rng() * 0.40 };
      if (u < 0.90) return { proto: "Maple_Red", sc: 0.82 + rng() * 0.40 };
      if (u < 0.96) return { proto: "Birch_Silver", sc: 0.80 + rng() * 0.38 };
      return { proto: "Maple_Japanese", sc: 0.86 + rng() * 0.38 };
    }
    // Valley floor groves (< 42 m): majestic mixed woodland with clear visual rhythm
    if (u < 0.22) return { proto: "Oak_White", sc: 0.84 + rng() * 0.42 };
    if (u < 0.38) return { proto: "Spruce_Blue", sc: 0.84 + rng() * 0.48 };
    if (u < 0.54) return { proto: "Linden_Euro", sc: 0.82 + rng() * 0.40 };
    if (u < 0.68) return { proto: "Maple_Red", sc: 0.84 + rng() * 0.38 };
    if (u < 0.80) return { proto: "Birch_Silver", sc: 0.82 + rng() * 0.38 };
    if (u < 0.88) return { proto: "Maple_Airy", sc: 0.84 + rng() * 0.36 };
    if (u < 0.94) return { proto: "Maple_Japanese", sc: 0.88 + rng() * 0.38 };
    return { proto: "Pine_Mountain", sc: 0.85 + rng() * 0.42 };
  };

  const pickUnderstorySpecies = () => {
    const u = rng();
    if (u < 0.48) return { proto: "Fern_Boston", sc: 0.85 + rng() * 0.72 };
    if (u < 0.78) return { proto: "Hedge_Woodland", sc: 0.76 + rng() * 0.62 };
    return { proto: "Azalea_Bloom", sc: 0.72 + rng() * 0.56 };
  };

  const tryPlaceTree = (targetArr, x, z, minSlopeCos = 0.74, allowUnderstory = false) => {
    if (Math.abs(x) > WORLD_HALF - 32 || Math.abs(z) > WORLD_HALF - 32) return false;
    if (museumMask(x, z) > 0.05 || runwayMask(x, z) > 0.05) return false;
    const d = groveDensity(x, z);
    if (d < 0.10 || rng() > d * 1.15) return false;
    const h = terrainHeight(x, z);
    const [, ny] = terrainNormal(x, z);
    if (ny < minSlopeCos) return false;
    const flow = terrainFlow(x, z);

    const picked = pickCanopySpecies(x, z, h, 1 - ny, flow);
    const ageRoll = rng();
    const ageMult = ageRoll < 0.22 ? 0.62 + rng() * 0.18 : ageRoll < 0.78 ? 0.88 + rng() * 0.24 : 1.14 + rng() * 0.28;
    const s = picked.sc * ageMult;
    const yEmbed = h - (0.10 + (1 - ny) * 2.2);
    targetArr.push({ proto: picked.proto, t: [x, yEmbed, z], r: yawQuat(rng() * Math.PI * 2), s: [s, s, s] });

    if (allowUnderstory && h < 120 && rng() < 0.74) {
      const shrubs = 1 + (rng() < 0.52 ? 1 : 0);
      for (let k = 0; k < shrubs; k++) {
        const ang = rng() * Math.PI * 2;
        const rad = 2.0 + rng() * 6.0;
        const sx = x + Math.cos(ang) * rad;
        const sz = z + Math.sin(ang) * rad;
        if (museumMask(sx, sz) > 0.05 || runwayMask(sx, sz) > 0.05) continue;
        if (Math.abs(sx - creekCenterX(sz)) < creekHalfWidth(sz) * 1.05) continue;
        const sh = terrainHeight(sx, sz);
        const [, sny] = terrainNormal(sx, sz);
        if (sny < 0.78) continue;
        const us = pickUnderstorySpecies();
        targetArr.push({
          proto: us.proto,
          t: [sx, sh - 0.08, sz],
          r: yawQuat(rng() * Math.PI * 2),
          s: [us.sc, us.sc, us.sc],
        });
      }
    }
    return true;
  };

  // 1. Zone A Core Alpine Valley & Foothills (~6,200 trees + lush understory skirts)
  let attempts = 0;
  while (baseTrees.length < 6200 && attempts < 110000) {
    attempts++;
    tryPlaceTree(baseTrees, (rng() * 2 - 1) * 440, -480 + rng() * 940, 0.76, true);
  }
  // 2. Base Tier Surrounding Mountain Flanks (+3,660 -> ~10,000 base tier)
  attempts = 0;
  while (baseTrees.length < 9860 && attempts < 180000) {
    attempts++;
    const x = (rng() * 2 - 1) * (WORLD_HALF - 40);
    const z = (rng() * 2 - 1) * (WORLD_HALF - 40);
    tryPlaceTree(baseTrees, x, z, 0.73, false);
  }

  // 3. Additive Stress Rings -> 35k (default), 75k (high), 100k (extreme)
  const fillRing = (arr, targetCount, includeValleyFill) => {
    let tries = 0;
    while (arr.length < targetCount && tries < targetCount * 20) {
      tries++;
      const x = (rng() * 2 - 1) * (WORLD_HALF - 36);
      const z = (rng() * 2 - 1) * (WORLD_HALF - 36);
      if (!includeValleyFill && Math.abs(x) < 240 && z > -240 && z < 320) continue;
      const addShrub = includeValleyFill && Math.hypot(x, z) < 520 && rng() < 0.14;
      tryPlaceTree(arr, x, z, 0.72, addShrub);
    }
  };
  fillRing(ring25k, 25000, true);
  fillRing(ring40k, 40000, false);
  fillRing(ring25kExt, 25000, false);

  return { baseTrees, boulders, fallenLogs, museum3d, museumImp, calibrationBoards, runwayPillars, ring25k, ring40k, ring25kExt, museumCatalog };
}

// =========================================================================
// Main Offline Cook Pipeline
// =========================================================================
async function main() {
  const t0 = performance.now();
  await Promise.all([
    mkdir(PREP_TEX, { recursive: true }),
    mkdir(SUB_GLB_DIR, { recursive: true }),
    mkdir(SUB_REL_DIR, { recursive: true }),
    mkdir(COMP_DIR, { recursive: true }),
    mkdir(OUT_DIR, { recursive: true }),
  ]);

  console.log(`[foliage-lab] Loading ${SPECIES_CATALOG_SPEC.length} pristine un-decimated AAA botanical prototypes...`);
  const { prototypes, materials, boulderProtos, fallenLogProto, bakerTexDir } = await loadAllPrototypes();
  const bakedImpostorMeta = await bakeOrLoadImpostors(prototypes, materials, bakerTexDir);
  const impostorLayerByName = new Map(bakedImpostorMeta.layers.map((l) => [l.name, l]));

  const terrTex = await synthesizeAlpineTerrainAndGroundCover();
  const waterNormPng = await synthesizeWaterRippleNormalPng(512);
  const placements = generatePlacements();
  console.log(
    `[foliage-lab] Placements: base=${placements.baseTrees.length}, museum=${placements.museum3d.length}x2, ` +
    `boulders=${placements.boulders.length}, logs=${placements.fallenLogs.length}, ` +
    `ring25k=${placements.ring25k.length}, ring40k=${placements.ring40k.length}, ring100k=${placements.ring25kExt.length}`
  );

  function createGlbBuilder() {
    const bin = new BinaryCollector();
    const doc = {
      asset: { version: "2.0", generator: "EEngine Foliage Lab v3 Alpine AAA Cooker" },
      scene: 0,
      scenes: [{ name: "FoliageLabSub", nodes: [] }],
      nodes: [],
      meshes: [],
      materials: [],
      textures: [],
      images: [],
      samplers: [
        { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
        { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 },
      ],
      bufferViews: [],
      accessors: [],
      buffers: [{ byteLength: 0 }],
    };

    const texMap = new Map();
    const addPngTex = (pngBuf, samplerIdx = 0) => {
      const key = `${sha256(pngBuf).slice(0, 20)}:${samplerIdx}`;
      if (texMap.has(key)) return texMap.get(key);
      const sl = bin.append(pngBuf, 4);
      const bv = doc.bufferViews.length;
      doc.bufferViews.push({ buffer: 0, byteOffset: sl.offset, byteLength: sl.bytes });
      const im = doc.images.length;
      doc.images.push({ bufferView: bv, mimeType: "image/png" });
      const ti = doc.textures.length;
      doc.textures.push({ sampler: samplerIdx, source: im });
      texMap.set(key, ti);
      return ti;
    };

    const matMap = new Map();
    const addProtoMat = (matKey, variantTag = "") => {
      const k = `${matKey}:${variantTag}`;
      if (matMap.has(k)) return matMap.get(k);
      const m = materials.get(matKey);
      const nudge = variantTag === "3d" ? 0.998 : variantTag === "imp" ? 0.996 : 1.0;
      const pbr = {
        baseColorFactor: [m.baseColorFactor[0] * nudge, m.baseColorFactor[1] * nudge, m.baseColorFactor[2] * nudge, 1.0],
        metallicFactor: 0.0,
        roughnessFactor: m.roughnessFactor,
      };
      if (m.albedoPng) pbr.baseColorTexture = { index: addPngTex(m.albedoPng, 0) };
      const gm = {
        name: variantTag ? `${m.name}__${variantTag}` : m.name,
        pbrMetallicRoughness: pbr,
        alphaMode: m.isFoliage ? "MASK" : "OPAQUE",
        ...(m.isFoliage ? {
          alphaCutoff: m.alphaCutoff,
          extras: {
            eengineFoliage: {
              preserveCoverage: true,
              translucencyWeight: FOLIAGE_SSS.translucencyWeight,
            },
          },
        } : {}),
        doubleSided: Boolean(m.doubleSided || m.isFoliage),
      };
      if (m.normalPng) gm.normalTexture = { index: addPngTex(m.normalPng, 0), scale: 1.0 };
      const idx = doc.materials.length;
      doc.materials.push(gm);
      matMap.set(k, idx);
      return idx;
    };

    const addSimpleMat = (name, rgba, roughness = 0.88, metallic = 0.0) => {
      const idx = doc.materials.length;
      doc.materials.push({
        name,
        pbrMetallicRoughness: { baseColorFactor: rgba, metallicFactor: metallic, roughnessFactor: roughness },
        alphaMode: "OPAQUE",
        doubleSided: false,
      });
      return idx;
    };

    const addPrimitive = (pos, norm, uv, idx, matIdx) => {
      let mn0 = Infinity, mn1 = Infinity, mn2 = Infinity, mx0 = -Infinity, mx1 = -Infinity, mx2 = -Infinity;
      for (let i = 0; i < pos.length; i += 3) {
        if (pos[i] < mn0) mn0 = pos[i]; if (pos[i] > mx0) mx0 = pos[i];
        if (pos[i + 1] < mn1) mn1 = pos[i + 1]; if (pos[i + 1] > mx1) mx1 = pos[i + 1];
        if (pos[i + 2] < mn2) mn2 = pos[i + 2]; if (pos[i + 2] > mx2) mx2 = pos[i + 2];
      }
      const addAcc = (arr, type, comp, target, withBounds = false) => {
        const sl = bin.append(arr, 4);
        const bv = doc.bufferViews.length;
        doc.bufferViews.push({ buffer: 0, byteOffset: sl.offset, byteLength: sl.bytes, target });
        const ai = doc.accessors.length;
        const acc = { bufferView: bv, componentType: comp, count: arr.length / (type === "SCALAR" ? 1 : type === "VEC2" ? 2 : 3), type };
        if (withBounds) { acc.min = [mn0, mn1, mn2]; acc.max = [mx0, mx1, mx2]; }
        doc.accessors.push(acc);
        return ai;
      };
      return {
        attributes: {
          POSITION: addAcc(pos, "VEC3", 5126, 34962, true),
          NORMAL: addAcc(norm, "VEC3", 5126, 34962, false),
          TEXCOORD_0: addAcc(uv, "VEC2", 5126, 34962, false),
        },
        indices: addAcc(idx, "SCALAR", 5125, 34963, false),
        material: matIdx,
        mode: 4,
      };
    };

    const protoGeomCache = new Map();
    const addProtoMesh = (protoName, variantTag = "") => {
      const subs = prototypes.get(protoName).submeshes;
      const prims = subs.map((s, pi) => {
        const gKey = `${protoName}:${pi}`;
        let cached = protoGeomCache.get(gKey);
        if (!cached) {
          const base = addPrimitive(s.pos, s.norm, s.uv, s.idx, 0);
          cached = { attributes: base.attributes, indices: base.indices };
          protoGeomCache.set(gKey, cached);
        }
        return { attributes: cached.attributes, indices: cached.indices, material: addProtoMat(s.matKey, variantTag), mode: 4 };
      });
      const mIdx = doc.meshes.length;
      doc.meshes.push({ name: variantTag ? `${protoName}__${variantTag}` : protoName, primitives: prims });
      return mIdx;
    };

    const finalize = () => {
      for (let i = 0; i < doc.nodes.length; i++) doc.scenes[0].nodes.push(i);
      const binBuf = bin.concat();
      const binPad = (4 - (binBuf.byteLength % 4)) % 4;
      const binPadded = binPad ? Buffer.concat([binBuf, Buffer.alloc(binPad)]) : binBuf;
      doc.buffers = [{ byteLength: binPadded.byteLength }];
      const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
      const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
      const jsonPadded = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;
      const total = 12 + 8 + jsonPadded.byteLength + 8 + binPadded.byteLength;
      const out = Buffer.allocUnsafe(total);
      let o = 0;
      out.writeUInt32LE(0x46546c67, o); o += 4;
      out.writeUInt32LE(2, o); o += 4;
      out.writeUInt32LE(total, o); o += 4;
      out.writeUInt32LE(jsonPadded.byteLength, o); o += 4;
      out.writeUInt32LE(0x4e4f534a, o); o += 4;
      jsonPadded.copy(out, o); o += jsonPadded.byteLength;
      out.writeUInt32LE(binPadded.byteLength, o); o += 4;
      out.writeUInt32LE(0x004e4942, o); o += 4;
      binPadded.copy(out, o);
      return { doc, bytes: out };
    };

    return { doc, addPngTex, addProtoMat, addSimpleMat, addPrimitive, addProtoMesh, finalize };
  }

  const buildBaseGlb = () => {
    const gb = createGlbBuilder();

    // 1. Main Eroded Alpine Terrain Material (4K Macro Albedo + 2K Eroded Normal + 1K Linear Splat Map in ORM!)
    const tAlbTex = gb.addPngTex(terrTex.albPng, 1);
    const tNrmTex = gb.addPngTex(terrTex.nrmPng, 1);
    const tSplatTex = gb.addPngTex(terrTex.splatPng, 1);
    const terrainMatIdx = gb.doc.materials.length;
    gb.doc.materials.push({
      name: "Mat_FoliageLab_Terrain_4K",
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        baseColorTexture: { index: tAlbTex },
        metallicFactor: 0.0,
        roughnessFactor: 1.0,
        metallicRoughnessTexture: { index: tSplatTex },
      },
      normalTexture: { index: tNrmTex, scale: 1.15 },
      occlusionTexture: { index: tSplatTex, strength: 1.0 },
      alphaMode: "OPAQUE",
      doubleSided: false,
    });

    // 6x6 = 36 high-res terrain chunks (64x64 quads each -> 384x384 vertices across 2.4 km!)
    for (let tz = 0; tz < 6; tz++) {
      for (let tx = 0; tx < 6; tx++) {
        const tile = buildTerrainTile(tx, tz, 6, 64);
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({
          name: `Terrain_${tx}_${tz}`,
          primitives: [gb.addPrimitive(tile.pos, tile.norm, tile.uv, tile.idx, terrainMatIdx)],
        });
        gb.doc.nodes.push({ mesh: mIdx });
      }
    }

    // 2. 3x 1K PolyHaven Photogrammetry Detail PBR Carrier Materials (compiled into BC7/BC5 for AppearanceGraph!)
    const carrierSpecs = [
      ["terrain_detail_meadow", terrTex.detMeadow],
      ["terrain_detail_forest", terrTex.detForest],
      ["terrain_detail_rock", terrTex.detRock],
    ];
    const tinyPos = new Float32Array([0, -240, 0, 0.2, -240, 0, 0, -240, 0.2]);
    const tinyNrm = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]);
    const tinyUv = new Float32Array([0, 0, 1, 0, 0, 1]);
    const tinyIdx = new Uint32Array([0, 1, 2]);
    for (const [cName, cLayer] of carrierSpecs) {
      const mIdx = gb.doc.materials.length;
      gb.doc.materials.push({
        name: cName,
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0.0,
          roughnessFactor: 0.88,
          baseColorTexture: { index: gb.addPngTex(cLayer.albPng, 0) },
        },
        normalTexture: { index: gb.addPngTex(cLayer.nrmPng, 0), scale: 1.0 },
        alphaMode: "OPAQUE",
        doubleSided: false,
      });
      const meshIdx = gb.doc.meshes.length;
      gb.doc.meshes.push({
        name: `Carrier_${cName}`,
        primitives: [gb.addPrimitive(tinyPos, tinyNrm, tinyUv, tinyIdx, mIdx)],
      });
      gb.doc.nodes.push({ mesh: meshIdx });
    }

    // 3. Shimmering Reflective Alpine Creek Water Ribbon
    const waterMatIdx = gb.doc.materials.length;
    gb.doc.materials.push({
      name: "Mat_Alpine_Creek_Water",
      pbrMetallicRoughness: {
        baseColorFactor: [0.008, 0.022, 0.026, 1.0],
        metallicFactor: 0.0,
        roughnessFactor: 0.055,
      },
      normalTexture: { index: gb.addPngTex(waterNormPng, 0), scale: 0.65 },
      alphaMode: "OPAQUE",
      doubleSided: true,
    });
    const waterGeo = buildAlpineCreekWaterMesh();
    const waterMeshIdx = gb.doc.meshes.length;
    gb.doc.meshes.push({
      name: "Alpine_Creek_Water",
      primitives: [gb.addPrimitive(waterGeo.pos, waterGeo.norm, waterGeo.uv, waterGeo.idx, waterMatIdx)],
    });
    gb.doc.nodes.push({ mesh: waterMeshIdx });

    // 4. 3 Clustered PolyHaven Alpine Granite Boulder Species
    if (boulderProtos.length > 0 && placements.boulders.length > 0) {
      const bMeshes = boulderProtos.map((bp) => {
        const bMat = gb.addProtoMat(bp.sub.matKey, "");
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({
          name: bp.key,
          primitives: [gb.addPrimitive(bp.sub.pos, bp.sub.norm, bp.sub.uv, bp.sub.idx, bMat)],
        });
        return mIdx;
      });
      for (const b of placements.boulders) {
        const meshIdx = bMeshes[b.protoIdx % bMeshes.length];
        gb.doc.nodes.push({ mesh: meshIdx, translation: b.t, rotation: b.r, scale: b.s });
      }
    }

    // 5. Fallen Mossy Woodland Logs
    if (fallenLogProto && placements.fallenLogs.length > 0) {
      const logMat = gb.addProtoMat(fallenLogProto.matKey, "");
      const logMesh = gb.doc.meshes.length;
      gb.doc.meshes.push({
        name: "Prop_Fallen_Log",
        primitives: [gb.addPrimitive(fallenLogProto.pos, fallenLogProto.norm, fallenLogProto.uv, fallenLogProto.idx, logMat)],
      });
      for (const l of placements.fallenLogs) {
        gb.doc.nodes.push({ mesh: logMesh, translation: l.t, rotation: l.r, scale: l.s });
      }
    }

    // 6. Secluded Zone B Calibration Boards
    const greyMat = gb.addSimpleMat("Mat_Calibration_Grey18", [0.18, 0.18, 0.18, 1.0], 0.92, 0.0);
    const boardGeo = buildBoxGeometry(3.8, 4.8, 0.25, 0);
    const boardMeshIdx = gb.doc.meshes.length;
    gb.doc.meshes.push({
      name: "Lab_CalibrationBoard_Grey18",
      primitives: [gb.addPrimitive(boardGeo.pos, boardGeo.norm, boardGeo.uv, boardGeo.idx, greyMat)],
    });
    for (const cb of placements.calibrationBoards) {
      gb.doc.nodes.push({ mesh: boardMeshIdx, translation: cb.t, rotation: cb.r, scale: cb.s });
    }

    // 7. Secluded Zone C Distance Gate Pylons
    const pylonColors = [
      [0.12, 0.62, 0.36, 1.0], [0.14, 0.48, 0.82, 1.0], [0.88, 0.56, 0.10, 1.0],
      [0.86, 0.28, 0.22, 1.0], [0.52, 0.26, 0.78, 1.0], [0.85, 0.85, 0.85, 1.0],
    ];
    const postMat = gb.addSimpleMat("Mat_Runway_Post", [0.22, 0.23, 0.25, 1.0], 0.72, 0.15);
    const capMats = pylonColors.map((rgba, i) => gb.addSimpleMat(`Mat_Runway_Cap_${i}`, rgba, 0.45, 0.05));
    const postGeo = buildBoxGeometry(0.9, 6.0, 0.9, 0);
    const capGeo = buildBoxGeometry(1.5, 1.8, 1.5, 6.0);
    const pylonMeshes = capMats.map((cm, i) => {
      const mIdx = gb.doc.meshes.length;
      gb.doc.meshes.push({
        name: `Lab_RunwayPylon_${i}`,
        primitives: [
          gb.addPrimitive(postGeo.pos, postGeo.norm, postGeo.uv, postGeo.idx, postMat),
          gb.addPrimitive(capGeo.pos, capGeo.norm, capGeo.uv, capGeo.idx, cm),
        ],
      });
      return mIdx;
    });
    for (const p of placements.runwayPillars) {
      gb.doc.nodes.push({ mesh: pylonMeshes[p.colorIdx], translation: p.t });
    }

    // 8. All 12 Tree Prototypes (normal auto, museum __3d, museum __imp)
    const meshRoles = new Map();
    const autoMeshByProto = new Map();
    const m3dMeshByProto = new Map();
    const mImpMeshByProto = new Map();
    for (const sp of SPECIES_CATALOG_SPEC) {
      const aM = gb.addProtoMesh(sp.name, "");
      const tM = gb.addProtoMesh(sp.name, "3d");
      const iM = gb.addProtoMesh(sp.name, "imp");
      autoMeshByProto.set(sp.name, aM);
      m3dMeshByProto.set(sp.name, tM);
      mImpMeshByProto.set(sp.name, iM);
      meshRoles.set(aM, { protoName: sp.name, role: "auto" });
      meshRoles.set(tM, { protoName: sp.name, role: "3d" });
      meshRoles.set(iM, { protoName: sp.name, role: "imp" });
    }
    for (const inst of placements.baseTrees) {
      gb.doc.nodes.push({ mesh: autoMeshByProto.get(inst.proto), translation: inst.t, rotation: inst.r, scale: inst.s });
    }
    for (const inst of placements.museum3d) {
      gb.doc.nodes.push({ mesh: m3dMeshByProto.get(inst.proto), translation: inst.t, rotation: inst.r, scale: inst.s });
    }
    for (const inst of placements.museumImp) {
      gb.doc.nodes.push({ mesh: mImpMeshByProto.get(inst.proto), translation: inst.t, rotation: inst.r, scale: inst.s });
    }

    return { ...gb.finalize(), meshRoles };
  };

  const buildRingGlb = (instList) => {
    const gb = createGlbBuilder();
    const meshRoles = new Map();
    const usedProtos = [...new Set(instList.map((i) => i.proto))];
    const meshByProto = new Map();
    for (const name of usedProtos) {
      const mIdx = gb.addProtoMesh(name, "");
      meshByProto.set(name, mIdx);
      meshRoles.set(mIdx, { protoName: name, role: "auto" });
    }
    for (const inst of instList) {
      gb.doc.nodes.push({ mesh: meshByProto.get(inst.proto), translation: inst.t, rotation: inst.r, scale: inst.s });
    }
    return { ...gb.finalize(), meshRoles };
  };

  const subSpecs = [
    { name: "base_10k",  build: buildBaseGlb, cellSize: 400 },
    { name: "ring_25k",  build: () => buildRingGlb(placements.ring25k), cellSize: 512 },
    { name: "ring_40k",  build: () => buildRingGlb(placements.ring40k), cellSize: 640 },
    { name: "ring_100k", build: () => buildRingGlb(placements.ring25kExt), cellSize: 640 },
  ];

  const cookedSubs = new Map();
  for (const spec of subSpecs) {
    const tSub = performance.now();
    const { doc: subDoc, bytes: glbBytes, meshRoles } = spec.build();
    const glbPath = join(SUB_GLB_DIR, `${spec.name}.glb`);
    const relDir = join(SUB_REL_DIR, spec.name);
    const stampPath = join(relDir, ".source-glb-hash");
    const glbHash = `${sha256(glbBytes)}:cell${spec.cellSize}`;
    const canReuse = !FORCE
      && existsSync(join(relDir, "release.json"))
      && existsSync(join(relDir, "geometry-cook.json"))
      && existsSync(stampPath)
      && (await readFile(stampPath, "utf8")).trim() === glbHash;

    await writeFile(glbPath, glbBytes);
    console.log(
      `[foliage-lab] Sub-release ${spec.name}: ${(glbBytes.byteLength / 1048576).toFixed(1)} MiB GLB ` +
      `(${subDoc.meshes.length} meshes, ${subDoc.nodes.length.toLocaleString()} nodes, ${subDoc.materials.length} mats) ` +
      `${canReuse ? "[CACHE HIT]" : "-> cooking..."}`
    );
    if (!canReuse) {
      await rm(relDir, { recursive: true, force: true });
      await cookOfflineScene({
        input: glbPath,
        output: relDir,
        workers: 4,
        prepareConcurrency: 4,
        cookThreads: 4,
        tiled: false,
        virtualMaterials: "none",
        cookMode: "fixed",
        profile: "ship",
        layout: "locality",
        startupIndex: false,
        spatialCellSize: spec.cellSize,
        assemblyBaseBytes: 1280 * 1024 * 1024,
        domainCapacityBytes: 1536 * 1024 * 1024,
        memoryLimit: 4096 * 1024 * 1024,
        assemblyMemoryBudget: 4096 * 1024 * 1024,
        onProgress: (p) => {
          if (p.completed === 1 || p.completed === p.total || (p.completed && p.completed % 20 === 0) || p.complete === true) {
            console.log(`    [${spec.name} ${p.phase}] ${p.completed ?? ""}/${p.total ?? ""} mesh=${p.mesh ?? ""} reused=${p.importReused ?? ""}`);
          }
        },
      });
      await writeFile(stampPath, glbHash + "\n");
    }

    const verified = await verifyAssetRelease(relDir);
    const sceneProd = JSON.parse((await readBlob(relDir, verified.rows, verified.root.scene)).toString("utf8"));
    const matProd = JSON.parse((await readBlob(relDir, verified.rows, sceneProd.material)).toString("utf8"));
    const geomCook = JSON.parse(await readFile(join(relDir, "geometry-cook.json"), "utf8"));
    const liveGltfMats = [...new Set(geomCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))].sort((a, b) => a - b);
    assert.equal(liveGltfMats.length, matProd.instances.length, `${spec.name}: live materials mismatch`);
    const gltfToLocalMat = new Map(liveGltfMats.map((gi, slot) => [gi, slot]));

    const localFoliageMats = [];
    const localTerrainMats = {};
    for (let slot = 0; slot < liveGltfMats.length; slot++) {
      const gm = subDoc.materials[liveGltfMats[slot]];
      if (gm.alphaMode === "MASK") localFoliageMats.push(slot);
      if (gm.name === "Mat_FoliageLab_Terrain_4K") localTerrainMats.main = slot;
      else if (gm.name === "terrain_detail_meadow") localTerrainMats.detailMeadow = slot;
      else if (gm.name === "terrain_detail_forest") localTerrainMats.detailForest = slot;
      else if (gm.name === "terrain_detail_rock") localTerrainMats.detailRock = slot;
    }

    const localMeshToModels = new Map();
    const modelKeyToIdx = new Map();
    for (const proto of geomCook.prototypes) {
      const key = JSON.stringify(proto.domains.map((d) => [d.asset, gltfToLocalMat.get(d.material), d.sourcePrimitive]));
      let mIdx = modelKeyToIdx.get(key);
      if (mIdx === undefined) { mIdx = modelKeyToIdx.size; modelKeyToIdx.set(key, mIdx); }
      if (!localMeshToModels.has(proto.mesh)) localMeshToModels.set(proto.mesh, []);
      if (!localMeshToModels.get(proto.mesh).includes(mIdx)) localMeshToModels.get(proto.mesh).push(mIdx);
    }
    assert.equal(modelKeyToIdx.size, sceneProd.models.length, `${spec.name}: models mismatch`);

    cookedSubs.set(spec.name, {
      name: spec.name,
      relDir,
      materialCount: matProd.instances.length,
      modelCount: sceneProd.models.length,
      placements: sceneProd.placements,
      localFoliageMats,
      localTerrainMats,
      localMeshToModels,
      meshRoles,
    });
    console.log(
      `    Cooked ${spec.name} in ${((performance.now() - tSub) / 1000).toFixed(1)}s ` +
      `(models=${sceneProd.models.length}, mats=${matProd.instances.length}, placements=${sceneProd.placements.toLocaleString()})`
    );
  }

  // Publish 4 Composable Scale Tiers (10k / 35k / 75k / 100k)
  const tierPlans = [
    { id: "10k",  label: "10k 株 (基础调试)",     subs: ["base_10k"] },
    { id: "35k",  label: "35k 株 (默认高山林谷)", subs: ["base_10k", "ring_25k"] },
    { id: "75k",  label: "75k 株 (高密林海)",     subs: ["base_10k", "ring_25k", "ring_40k"] },
    { id: "100k", label: "100k 株 (极限压测)",    subs: ["base_10k", "ring_25k", "ring_40k", "ring_100k"] },
  ];

  const tierMetaOut = {};
  for (const tp of tierPlans) {
    const tTier = performance.now();
    const tierOut = join(OUT_DIR, `tier-${tp.id}`);
    const subList = tp.subs.map((n) => cookedSubs.get(n));
    let srcDir;
    if (subList.length === 1) {
      srcDir = subList[0].relDir;
    } else {
      srcDir = join(COMP_DIR, tp.id);
      await rm(srcDir, { recursive: true, force: true });
      await composeAssetReleases(subList.map((s) => s.relDir), srcDir);
    }
    await publishScenePackage(srcDir, tierOut, { prune: true });
    const verified = await verifyAssetRelease(tierOut);
    const finalScene = JSON.parse((await readBlob(tierOut, verified.rows, verified.root.scene)).toString("utf8"));

    const foliageMaterialIndices = [];
    const terrainMaterialIndices = {};
    const impostorByModel = {};
    let matBase = 0;
    let modelBase = 0;
    let museumForcedModels = 0;
    for (const sm of subList) {
      for (const f of sm.localFoliageMats) foliageMaterialIndices.push(matBase + f);
      for (const [tk, tv] of Object.entries(sm.localTerrainMats)) {
        if (tv !== undefined) terrainMaterialIndices[tk] = matBase + tv;
      }
      for (const [meshIdx, roleInfo] of sm.meshRoles.entries()) {
        const layer = impostorLayerByName.get(roleInfo.protoName);
        if (!layer) continue;
        const localModels = sm.localMeshToModels.get(meshIdx) ?? [];
        const boundsSphere = [layer.center[0], layer.center[1], layer.center[2], layer.radius];
        const forceImpostor = roleInfo.role === "imp";
        const disableImpostorSwitch = roleInfo.role === "3d";
        for (let i = 0; i < localModels.length; i++) {
          const composedModelIdx = modelBase + localModels[i];
          impostorByModel[String(composedModelIdx)] = {
            layer: layer.layerIndex,
            boundsSphere,
            ...(i > 0 ? { follower: true } : {}),
            ...(forceImpostor ? { forceImpostor: true } : {}),
            ...(disableImpostorSwitch ? { disableImpostorSwitch: true } : {}),
          };
          if (forceImpostor) museumForcedModels++;
        }
      }
      matBase += sm.materialCount;
      modelBase += sm.modelCount;
    }
    assert.equal(modelBase, finalScene.models.length, `Tier ${tp.id} model count mismatch`);
    assert.ok(museumForcedModels >= SPECIES_CATALOG_SPEC.length, `Expected >= ${SPECIES_CATALOG_SPEC.length} forced Museum models, got ${museumForcedModels}`);
    assert.ok(
      terrainMaterialIndices.main !== undefined &&
      terrainMaterialIndices.detailMeadow !== undefined &&
      terrainMaterialIndices.detailForest !== undefined &&
      terrainMaterialIndices.detailRock !== undefined,
      `Tier ${tp.id} missing terrain detail PBR material slots: ${JSON.stringify(terrainMaterialIndices)}`
    );

    const nonVeg = 36 + 3 + 1 + placements.boulders.length + placements.fallenLogs.length + placements.calibrationBoards.length + placements.runwayPillars.length;
    const vegetationCount = finalScene.placements - nonVeg;
    tierMetaOut[tp.id] = {
      id: tp.id,
      label: tp.label,
      releasePath: `tier-${tp.id}/release.json`,
      releaseId: verified.root.releaseId,
      totalPlacements: finalScene.placements,
      vegetationCount,
      models: finalScene.models.length,
      cells: finalScene.cellCount,
      foliageMaterialIndices,
      terrainMaterialIndices,
      impostorByModel,
    };
    console.log(
      `[foliage-lab] Published tier-${tp.id} in ${((performance.now() - tTier) / 1000).toFixed(1)}s: ` +
      `veg=${vegetationCount.toLocaleString()}, models=${finalScene.models.length}, museumForced=${museumForcedModels}`
    );
  }

  const labMeta = {
    schema: "eengine-foliage-lab-meta-v3",
    worldSizeMeters: WORLD_SIZE,
    speciesCount: SPECIES_CATALOG_SPEC.length,
    impostorSpeciesCount: bakedImpostorMeta.layers.length,
    defaultTier: "35k",
    terrainDetailMeans: terrTex.terrainDetailMeans,
    speciesCatalog: placements.museumCatalog.map((m) => ({
      ...m,
      tris: prototypes.get(m.name).tris,
      hasImpostor: impostorLayerByName.has(m.name),
      impostorLayer: impostorLayerByName.get(m.name)?.layerIndex ?? null,
    })),
    tiers: tierMetaOut,
    cookSeconds: +((performance.now() - t0) / 1000).toFixed(1),
  };
  await atomicWrite(join(OUT_DIR, "foliage-lab-meta.json"), JSON.stringify(labMeta, null, 2));
  console.log(`[foliage-lab] ALL DONE in ${labMeta.cookSeconds}s -> ${OUT_DIR}`);
}

main().catch((err) => {
  console.error("[foliage-lab] Cook failed:", err);
  process.exitCode = 1;
});
