/**
 * Stage 2: 8K Hardware Virtual Texture Terrain Synthesis + GPU GroundCover Baker (v6.1).
 *
 * Reads `terrain_grand_v6.bin` (1025x1025) + pure non-alpha 2K geological splats +
 * stripped `groundcover_footprints.bin` (~28,840 wild grass & fern instances) and bakes:
 *   1. `terrain-vt/terrain_8k_albedo.png` (8192x8192) — 5-layer CC0 PBR mix + 3-scale organic mottling
 *   2. `terrain-vt/terrain_4k_normal.png` (4096x4096) — combined heightfield micro-crag + tiled PBR normal
 *   3. `terrain-vt/terrain_2k_mr.png`     (2048x2048) — glTF MetallicRoughness (matte rock/grass/sand/snow)
 *   4. `ground-cover-baked.json` + `ground-cover-baked.bin.gz` — GroundCoverSurface heightfield + 4-ch density + albedo
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");

const BLENDER_DIR = resolve(root, ".local/assets/blender-city");
const TEX_DIR     = join(BLENDER_DIR, "textures");
const ACG_DIR     = resolve(root, ".local/assets/metropolis-cc0/ambientcg");
const GOV_DIR     = resolve(root, ".local/assets/.cook-metropolis-v9/governed");
const VT_DIR      = join(GOV_DIR, "terrain-vt");

function findPhTex(folder, substr) {
  const dir = join(TEX_DIR, folder);
  if (!existsSync(dir)) throw new Error(`Missing Poly Haven texture dir: ${dir}`);
  const keys = substr.toLowerCase() === "diffuse" ? ["diffuse", "_diff_"] : [substr.toLowerCase()];
  const f = readdirSync(dir).find((n) => keys.some((k) => n.toLowerCase().includes(k)) && /\.(jpg|png)$/i.test(n));
  if (!f) throw new Error(`Missing '${substr}' in ${dir}`);
  return join(dir, f);
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// Fast deterministic 2D value noise for organic 3-scale landscape mottling (matches Blender v6.1 shader!)
function hash2(ix, iy, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function vnoise2(x, y, seed) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed), b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed), d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}
function fbm2(x, y, seed, oct = 3) {
  let s = 0, a = 0.5, f = 1.0, norm = 0;
  for (let i = 0; i < oct; i++) {
    s += a * vnoise2(x * f, y * f, seed + i * 31);
    norm += a; a *= 0.52; f *= 2.04;
  }
  return s / norm;
}

async function loadRawRgb(path, size) {
  const { data } = await sharp(path)
    .resize(size, size, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data; // Uint8Array size*size*3
}

async function loadRawGray(path, size) {
  const { data } = await sharp(path)
    .resize(size, size, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data; // Uint8Array size*size
}

export async function bakeTerrainVtAndGroundCover() {
  const t0 = performance.now();
  await mkdir(VT_DIR, { recursive: true });

  const tmeta = JSON.parse(await readFile(join(BLENDER_DIR, "terrain_island_v9_meta.json"), "utf8"));
  const N = tmeta.n, HALF = tmeta.half, SPAN = tmeta.span, STEP = tmeta.step;
  const rawBin = await readFile(join(BLENDER_DIR, "terrain_island_v9.bin"));
  const H_ARR = new Float32Array(rawBin.buffer, rawBin.byteOffset, N * N);

  console.log("[stage2] Loading v9 Island 2K splats & 5 CC0 PBR terrain layers...");
  const SPLAT_SZ = 2048;
  const splatRgb = await loadRawRgb(join(BLENDER_DIR, "terrain_island_v9_splat_rgb.png"), SPLAT_SZ);
  const splatSnw = await loadRawGray(join(BLENDER_DIR, "terrain_island_v9_snow.png"), SPLAT_SZ);

  // Verify North-at-top orientation (top half should have snow > bottom half!)
  let topSnow = 0, botSnow = 0;
  for (let y = 0; y < SPLAT_SZ >> 1; y++) for (let x = 0; x < SPLAT_SZ; x += 8) topSnow += splatSnw[y * SPLAT_SZ + x];
  for (let y = SPLAT_SZ >> 1; y < SPLAT_SZ; y++) for (let x = 0; x < SPLAT_SZ; x += 8) botSnow += splatSnw[y * SPLAT_SZ + x];
  const flipSplatY = botSnow > topSnow;
  console.log(`[stage2] Splat snow check: top=${topSnow}, bot=${botSnow} -> flipSplatY=${flipSplatY}`);

  const T = 512;
  const [
    grassC, forestC, rockC, sandC, snowC,
    grassN, forestN, rockN, sandN,
  ] = await Promise.all([
    loadRawRgb(join(ACG_DIR, "Grass004", "Grass004_2K-JPG_Color.jpg"), T),
    loadRawRgb(findPhTex("forrest_ground_03", "Diffuse"), T),
    loadRawRgb(join(ACG_DIR, "Rock058", "Rock058_2K-JPG_Color.jpg"), T),
    loadRawRgb(findPhTex("coast_sand_01", "Diffuse"), T),
    loadRawRgb(findPhTex("snow_field_aerial", "Diffuse"), T),
    loadRawRgb(join(ACG_DIR, "Grass004", "Grass004_2K-JPG_NormalGL.jpg"), T),
    loadRawRgb(findPhTex("forrest_ground_03", "nor_gl"), T),
    loadRawRgb(join(ACG_DIR, "Rock058", "Rock058_2K-JPG_NormalGL.jpg"), T),
    loadRawRgb(findPhTex("coast_sand_01", "nor_gl"), T),
  ]);

  // -------------------------------------------------------------------------
  // 1. Synthesize 8192x8192 Albedo PNG (8K Hardware Virtual Texture!)
  // -------------------------------------------------------------------------
  const W8 = 8192;
  console.log("[stage2] Synthesizing 8192x8192 8K Virtual Texture terrain albedo...");
  const alb8k = Buffer.allocUnsafe(W8 * W8 * 3);

  // Precompute 1024x1024 macro+medium organic mottling table (fast bilinear lookup per 8K pixel!)
  const M = 1024;
  const mottleR = new Float32Array(M * M);
  const mottleG = new Float32Array(M * M);
  const mottleB = new Float32Array(M * M);
  for (let my = 0; my < M; my++) {
    const wy = -HALF + (my / M) * SPAN; // world Z (-HALF North .. +HALF South)
    for (let mx = 0; mx < M; mx++) {
      const wx = -HALF + (mx / M) * SPAN;
      const nMac = fbm2(wx * 0.0022, wy * 0.0022, 11, 3);
      const nMid = fbm2(wx * 0.016, wy * 0.016, 47, 3);
      const f = clamp((nMac * 0.55 + nMid * 0.45 - 0.25) / 0.50, 0.0, 1.0);
      const idx = my * M + mx;
      mottleR[idx] = 0.52 + 0.72 * f;
      mottleG[idx] = 0.58 + 0.62 * f;
      mottleB[idx] = 0.48 + 0.58 * f;
    }
  }

  // Rich natural desaturated Pacific-NW palette tints (deep mossy forest humus + warm olive alpine meadows!)
  const T_GRASS  = [0.42, 0.56, 0.28];
  const T_FOREST = [0.22, 0.30, 0.16];
  const T_ROCK   = [0.62, 0.64, 0.68];
  const T_SAND   = [0.92, 0.86, 0.72];
  const T_SNOW   = [0.95, 0.97, 1.00];

  const TMask = T - 1;
  for (let y = 0; y < W8; y++) {
    const sy = flipSplatY ? (SPLAT_SZ - 1 - (y >> 2)) : (y >> 2);
    const splatRow = sy * SPLAT_SZ;
    const my = y >> 3;
    const mRow = my * M;
    // Tile periods across 8192px (16x = 625m/tile -> crisp detail at ~1.2m/texel!)
    const gy_t = ((y * 16) & TMask) * T;
    const fy_t = ((y * 14) & TMask) * T;
    const ry_t = ((y * 12) & TMask) * T;
    const ay_t = ((y * 16) & TMask) * T;
    const ny_t = ((y * 10) & TMask) * T;
    const outRow = y * W8 * 3;

    for (let x = 0; x < W8; x++) {
      const spIdx = splatRow + (x >> 2);
      const sp3 = spIdx * 3;
      const wRock   = splatRgb[sp3]     / 255.0;
      const wForest = splatRgb[sp3 + 1] / 255.0;
      const wSand   = splatRgb[sp3 + 2] / 255.0;
      const wSnow   = splatSnw[spIdx]   / 255.0;

      const go = (gy_t + ((x * 16) & TMask)) * 3;
      const fo = (fy_t + ((x * 14) & TMask)) * 3;
      const ro = (ry_t + ((x * 12) & TMask)) * 3;
      const ao = (ay_t + ((x * 16) & TMask)) * 3;
      const no = (ny_t + ((x * 10) & TMask)) * 3;

      let r = grassC[go]     * T_GRASS[0];
      let g = grassC[go + 1] * T_GRASS[1];
      let b = grassC[go + 2] * T_GRASS[2];

      if (wForest > 0.004) {
        const iw = 1 - wForest;
        r = r * iw + forestC[fo]     * T_FOREST[0] * wForest;
        g = g * iw + forestC[fo + 1] * T_FOREST[1] * wForest;
        b = b * iw + forestC[fo + 2] * T_FOREST[2] * wForest;
      }
      if (wRock > 0.004) {
        const iw = 1 - wRock;
        r = r * iw + rockC[ro]     * T_ROCK[0] * wRock;
        g = g * iw + rockC[ro + 1] * T_ROCK[1] * wRock;
        b = b * iw + rockC[ro + 2] * T_ROCK[2] * wRock;
      }
      if (wSand > 0.004) {
        const iw = 1 - wSand;
        r = r * iw + sandC[ao]     * T_SAND[0] * wSand;
        g = g * iw + sandC[ao + 1] * T_SAND[1] * wSand;
        b = b * iw + sandC[ao + 2] * T_SAND[2] * wSand;
      }
      if (wSnow > 0.004) {
        const iw = 1 - wSnow;
        r = r * iw + snowC[no]     * T_SNOW[0] * wSnow;
        g = g * iw + snowC[no + 1] * T_SNOW[1] * wSnow;
        b = b * iw + snowC[no + 2] * T_SNOW[2] * wSnow;
      }

      const mi = mRow + (x >> 3);
      const o = outRow + x * 3;
      alb8k[o]     = clamp((r * mottleR[mi]) | 0, 0, 255);
      alb8k[o + 1] = clamp((g * mottleG[mi]) | 0, 0, 255);
      alb8k[o + 2] = clamp((b * mottleB[mi]) | 0, 0, 255);
    }
  }

  const albPath = join(VT_DIR, "terrain_8k_albedo.png");
  await sharp(alb8k, { raw: { width: W8, height: W8, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toFile(albPath);

  // Downsample 512x512 RGBA albedo for GroundCover root-blending (GroundCoverSurface requires RGBA4!)
  const gcAlb512 = await sharp(alb8k, { raw: { width: W8, height: W8, channels: 3 } })
    .resize(512, 512, { kernel: "lanczos3" })
    .ensureAlpha()
    .raw()
    .toBuffer();

  // -------------------------------------------------------------------------
  // 2. Synthesize 4096x4096 OpenGL Tangent-Space Normal Map + 2048x2048 MR Map
  // -------------------------------------------------------------------------
  const W4 = 4096;
  console.log("[stage2] Synthesizing 4096x4096 crisp detail Normal & 2048x2048 MR maps...");
  const nor4k = Buffer.allocUnsafe(W4 * W4 * 3);
  for (let y = 0; y < W4; y++) {
    const sy = flipSplatY ? (SPLAT_SZ - 1 - (y >> 1)) : (y >> 1);
    const splatRow = sy * SPLAT_SZ;
    const gy_t = ((y * 8) & TMask) * T;
    const fy_t = ((y * 7) & TMask) * T;
    const ry_t = ((y * 6) & TMask) * T;
    const ay_t = ((y * 8) & TMask) * T;
    const outRow = y * W4 * 3;
    for (let x = 0; x < W4; x++) {
      const sp3 = (splatRow + (x >> 1)) * 3;
      const wRock = splatRgb[sp3] / 255.0;
      const wFor  = splatRgb[sp3 + 1] / 255.0;
      const wSand = splatRgb[sp3 + 2] / 255.0;

      const go = (gy_t + ((x * 8) & TMask)) * 3;
      const fo = (fy_t + ((x * 7) & TMask)) * 3;
      const ro = (ry_t + ((x * 6) & TMask)) * 3;
      const ao = (ay_t + ((x * 8) & TMask)) * 3;

      let nx = grassN[go] - 128, ny = grassN[go + 1] - 128, nz = grassN[go + 2] - 128;
      if (wFor > 0.004) {
        const iw = 1 - wFor;
        nx = nx * iw + (forestN[fo] - 128) * wFor;
        ny = ny * iw + (forestN[fo + 1] - 128) * wFor;
        nz = nz * iw + (forestN[fo + 2] - 128) * wFor;
      }
      if (wRock > 0.004) {
        const iw = 1 - wRock;
        nx = nx * iw + (rockN[ro] - 128) * wRock * 1.35;
        ny = ny * iw + (rockN[ro + 1] - 128) * wRock * 1.35;
        nz = nz * iw + (rockN[ro + 2] - 128) * wRock;
      }
      if (wSand > 0.004) {
        const iw = 1 - wSand;
        nx = nx * iw + (sandN[ao] - 128) * wSand;
        ny = ny * iw + (sandN[ao + 1] - 128) * wSand;
        nz = nz * iw + (sandN[ao + 2] - 128) * wSand;
      }
      const len = Math.hypot(nx, ny, nz) || 1;
      const o = outRow + x * 3;
      nor4k[o]     = clamp(Math.round((nx / len) * 127 + 128), 0, 255);
      nor4k[o + 1] = clamp(Math.round((ny / len) * 127 + 128), 0, 255);
      nor4k[o + 2] = clamp(Math.round((nz / len) * 127 + 128), 128, 255);
    }
  }
  const norPath = join(VT_DIR, "terrain_4k_normal.png");
  await sharp(nor4k, { raw: { width: W4, height: W4, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toFile(norPath);

  const W2 = 2048;
  const mr2k = Buffer.allocUnsafe(W2 * W2 * 3);
  for (let y = 0; y < W2; y++) {
    const sy = flipSplatY ? (SPLAT_SZ - 1 - y) : y;
    for (let x = 0; x < W2; x++) {
      const spIdx = sy * SPLAT_SZ + x;
      const wRock = splatRgb[spIdx * 3] / 255.0;
      const wSand = splatRgb[spIdx * 3 + 2] / 255.0;
      const wSnow = splatSnw[spIdx] / 255.0;
      const rough = clamp(0.92 - wSnow * 0.14 - wSand * 0.06 - wRock * 0.04, 0.74, 0.96);
      const o = (y * W2 + x) * 3;
      mr2k[o] = 255;                        // R = AO (1.0)
      mr2k[o + 1] = Math.round(rough * 255); // G = Roughness
      mr2k[o + 2] = 0;                       // B = Metallic (0.0)
    }
  }
  const mrPath = join(VT_DIR, "terrain_2k_mr.png");
  await sharp(mr2k, { raw: { width: W2, height: W2, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toFile(mrPath);

  // -------------------------------------------------------------------------
  // 2B. Export 2K Linear Splat Map (R=rock, G=forest, B=sand) + 3x 1K CC0 Detail PBR Pairs
  //     for the Native EEngine Multi-Scale Detail + True Triplanar Cliff Material Graph!
  // -------------------------------------------------------------------------
  console.log("[stage2] Preparing 2K linear splat & 3x 1K CC0 Detail PBR layers for Native Terrain Graph...");
  const splatOut = Buffer.allocUnsafe(W2 * W2 * 3);
  for (let y = 0; y < W2; y++) {
    const sy = flipSplatY ? (SPLAT_SZ - 1 - y) : y;
    splatRgb.copy(splatOut, y * W2 * 3, sy * SPLAT_SZ * 3, (sy + 1) * SPLAT_SZ * 3);
  }
  const splatOrmPath = join(VT_DIR, "terrain_2k_splat_orm.png");
  await sharp(splatOut, { raw: { width: W2, height: W2, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toFile(splatOrmPath);

  const DET_SZ = 1024;
  const srgbToLin = (u8) => {
    const x = u8 / 255.0;
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  const prepareDetailPair = async (prefix, albSrc, norSrc) => {
    const { data: albRaw } = await sharp(albSrc)
      .resize(DET_SZ, DET_SZ, { fit: "fill", kernel: "lanczos3" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let sr = 0, sg = 0, sb = 0;
    const nPx = DET_SZ * DET_SZ;
    for (let i = 0; i < nPx; i++) {
      sr += srgbToLin(albRaw[i * 3]);
      sg += srgbToLin(albRaw[i * 3 + 1]);
      sb += srgbToLin(albRaw[i * 3 + 2]);
    }
    await Promise.all([
      sharp(albRaw, { raw: { width: DET_SZ, height: DET_SZ, channels: 3 } })
        .png({ compressionLevel: 6 })
        .toFile(join(VT_DIR, `${prefix}_albedo.png`)),
      sharp(norSrc)
        .resize(DET_SZ, DET_SZ, { fit: "fill", kernel: "lanczos3" })
        .removeAlpha()
        .png({ compressionLevel: 6 })
        .toFile(join(VT_DIR, `${prefix}_normal.png`)),
    ]);
    return [+(sr / nPx).toFixed(4), +(sg / nPx).toFixed(4), +(sb / nPx).toFixed(4)];
  };

  const [meanGrass, meanForest, meanRock] = await Promise.all([
    prepareDetailPair("detail_grass",  findPhTex("leafy_grass", "Diffuse"),      findPhTex("leafy_grass", "nor_gl")),
    prepareDetailPair("detail_forest", findPhTex("forrest_ground_03", "Diffuse"), findPhTex("forrest_ground_03", "nor_gl")),
    prepareDetailPair("detail_rock",   findPhTex("cliff_side", "Diffuse"),       findPhTex("cliff_side", "nor_gl")),
  ]);
  await writeFile(
    join(VT_DIR, "terrain-detail-means.json"),
    JSON.stringify({ grass: meanGrass, forest: meanForest, rock: meanRock }, null, 2)
  );

  // -------------------------------------------------------------------------
  // 3. Bake GPU GroundCover Pack (513x513 Y-Up Heightfield + 1024x1024 4-ch Density!)
  // -------------------------------------------------------------------------
  console.log("[stage2] Baking GPU GroundCover heightfield & density map from stripped grass/fern footprints...");
  const GC_H = 513;
  const gcHeights = new Float32Array(GC_H * GC_H);
  const hStride = Math.max(1, Math.round((N - 1) / (GC_H - 1)));
  // Row iz=0 -> worldZ = -HALF (North -> Blender y=+HALF -> iy_bl = N-1)
  // Row iz=GC_H-1 -> worldZ = +HALF (South -> Blender y=-HALF -> iy_bl = 0)
  for (let iz = 0; iz < GC_H; iz++) {
    const iy_bl = Math.max(0, Math.min(N - 1, (N - 1) - iz * hStride));
    for (let ix = 0; ix < GC_H; ix++) {
      const ix_bl = Math.max(0, Math.min(N - 1, ix * hStride));
      gcHeights[iz * GC_H + ix] = H_ARR[iy_bl * N + ix_bl];
    }
  }

  const GC_D = 1024;
  const gcDensity = new Uint8Array(GC_D * GC_D * 4);
  // Base meadow & forest-floor grass density from terrain splat (strictly outside ocean, steep rock & sand!)
  for (let iz = 0; iz < GC_D; iz++) {
    const sy = flipSplatY ? (SPLAT_SZ - 1 - iz * 2) : (iz * 2);
    const iy_bl = Math.max(0, Math.min(N - 1, Math.round((1 - iz / (GC_D - 1)) * (N - 1))));
    for (let ix = 0; ix < GC_D; ix++) {
      const ix_bl = Math.max(0, Math.min(N - 1, Math.round((ix / (GC_D - 1)) * (N - 1))));
      const h = H_ARR[iy_bl * N + ix_bl];
      if (h < 2.1 || h > 215.0) continue;
      const spIdx = sy * SPLAT_SZ + ix * 2;
      const wRock = splatRgb[spIdx * 3] / 255.0;
      const wFor  = splatRgb[spIdx * 3 + 1] / 255.0;
      const wSand = splatRgb[spIdx * 3 + 2] / 255.0;
      const wSnow = splatSnw[spIdx] / 255.0;
      const bare  = Math.max(0, 1 - wRock * 1.4 - wSand * 1.8 - wSnow * 2.5);
      if (bare < 0.1) continue;
      const o = (iz * GC_D + ix) * 4;
      gcDensity[o]     = Math.round(clamp(bare * (1 - wFor * 0.45) * 0.55, 0, 1) * 255); // R: meadow grass
      gcDensity[o + 1] = Math.round(clamp(bare * wFor * 0.65, 0, 1) * 255);              // G: forest underbrush/ferns
      gcDensity[o + 2] = Math.round(clamp(wFor * 0.45, 0, 1) * 255);                     // B: moss/litter
      gcDensity[o + 3] = Math.round(clamp(bare * 0.5, 0, 1) * 255);
    }
  }

  // Splat our exact ~28,840 stripped Blender wild grass & forest fern footprints onto the density map!
  const fpPath = join(GOV_DIR, "groundcover_footprints.bin");
  let fpCount = 0;
  if (existsSync(fpPath)) {
    const fpBuf = await readFile(fpPath);
    const fp = new Float32Array(fpBuf.buffer, fpBuf.byteOffset, fpBuf.byteLength / 4);
    fpCount = (fp.length / 5) | 0;
    for (let i = 0; i < fpCount; i++) {
      const wx = fp[i * 5];
      const wz = fp[i * 5 + 2];
      const kind = fp[i * 5 + 3] | 0; // 0=grass, 1=fern/bush
      const u = (wx + HALF) / SPAN;
      const v = (wz + HALF) / SPAN;
      const cx = Math.round(u * (GC_D - 1));
      const cz = Math.round(v * (GC_D - 1));
      const rad = kind === 0 ? 2 : 3;
      for (let dz = -rad; dz <= rad; dz++) {
        const pz = cz + dz;
        if (pz < 0 || pz >= GC_D) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const px = cx + dx;
          if (px < 0 || px >= GC_D) continue;
          const d2 = dx * dx + dz * dz;
          if (d2 > rad * rad) continue;
          const boost = Math.round((1 - Math.sqrt(d2) / (rad + 0.5)) * 185);
          const o = (pz * GC_D + px) * 4;
          if (kind === 0) gcDensity[o] = Math.min(255, gcDensity[o] + boost);
          else gcDensity[o + 1] = Math.min(255, gcDensity[o + 1] + boost);
          gcDensity[o + 3] = Math.min(255, gcDensity[o + 3] + (boost >> 1));
        }
      }
    }
  }

  // Pack unified gzip binary matching GroundCoverSurface.fromHeightfield
  const heightBuf = Buffer.from(gcHeights.buffer, gcHeights.byteOffset, gcHeights.byteLength);
  const densBuf   = Buffer.from(gcDensity.buffer, gcDensity.byteOffset, gcDensity.byteLength);
  const combined  = Buffer.concat([heightBuf, densBuf, gcAlb512]);
  const gzBuf     = gzipSync(combined, { level: 6 });

  const gcMeta = {
    schema: "eengine-metropolis-groundcover-v1",
    footprintsRasterized: fpCount,
    terrain: {
      originX: -HALF,
      originZ: -HALF,
      sizeX: SPAN,
      sizeZ: SPAN,
      gridRes: GC_H,
      heightOffset: 0,
      heightBytes: heightBuf.byteLength,
      densityWidth: GC_D,
      densityHeight: GC_D,
      densityOffset: heightBuf.byteLength,
      densityBytes: densBuf.byteLength,
      albedoWidth: 512,
      albedoHeight: 512,
      albedoOffset: heightBuf.byteLength + densBuf.byteLength,
      albedoBytes: gcAlb512.byteLength,
    },
    gzipBytes: gzBuf.byteLength,
  };
  await writeFile(join(GOV_DIR, "ground-cover-baked.json"), JSON.stringify(gcMeta, null, 2));
  await writeFile(join(GOV_DIR, "ground-cover-baked.bin.gz"), gzBuf);

  const dt = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(
    `[stage2] COMPLETE in ${dt}s!\n` +
    `  8K VT Albedo : ${albPath}\n` +
    `  4K Normal    : ${norPath}\n` +
    `  2K MR        : ${mrPath}\n` +
    `  GroundCover  : ${(gzBuf.byteLength / 1024).toFixed(1)} KiB gzip (${fpCount.toLocaleString()} footprints rasterized)`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bakeTerrainVtAndGroundCover().catch((err) => {
    console.error("[stage2] FAILED:", err);
    process.exitCode = 1;
  });
}
