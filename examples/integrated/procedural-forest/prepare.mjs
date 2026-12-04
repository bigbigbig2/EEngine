/**
 * Offline Procedural World Generator & Asset Cooker for the WickedEngine-Ported
 * Procedural Forest AAA Example (`examples/integrated/procedural-forest/`).
 *
 * Usage:
 *   npm --prefix examples run prepare:procedural-forest
 *   node examples/integrated/procedural-forest/prepare.mjs --seed=3926
 *   node examples/integrated/procedural-forest/prepare.mjs --skip-scene-cook --skip-impostors
 *
 * Pipeline (100% deterministic from `--seed`, 0 runtime geometry cook / 0 runtime PNG decode):
 *   Stage A: Run faithful MIT port of WickedEngine `wiTerrain.cpp` (Perlin + Voronoi modifiers,
 *            winding forest dirt trail & woodland brook spline carving, 4-region slope/altitude
 *            biome weights, SplitMix64 + elliptical grove clumping prop scatter + spatial-hash
 *            anti-overlap) -> synthesize 2K 5-layer terrain splat + 1K blended normal + brook water
 *            ribbon + curated CC0 hero tree/boulder/log GLB.
 *   Stage B: Native EEngine offline cook (`OEGPACK V5` + Resident BC7/BC5/R8 AssetRelease).
 *   Stage C: Headless Chrome WebGPU bake of 12 unified whole-tree `8x8 @ 128px` (1024x1024, 64 views)
 *            Octahedral Impostors (`ImpostorProxyFollower` + shared union bounding sphere +
 *            64-ray multi-view Canopy AO / SkyVis / Normal Spread + `16³` 3D Canopy Volume).
 *   Stage D: Channel B GroundCover offline pack (257x257 heightfield, 512x512 WickedEngine pow8
 *            4-channel ecological density map, 512x512 terrain splat root albedoMap, live browser
 *            re-scatter region/spline/shade fields, and 11 CC0 3D PBR meshes with Castano mip chains).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib";
import { cookOfflineScene } from "../../../engine/tools/cook-offline-scene.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";
import { loadVerdantWoodlandAssets } from "./verdant-woodland-loader.mjs";
import { buildConiferBoughCanopy, synthesizeFirBoughAtlas } from "./conifer-bough-builder.mjs";
import {
  buildCanopyShadeField,
  clamp,
  computeWickedGrassDensityRgba,
  computeWickedPropPlacements,
  generateWickedTerrainField,
  lerp,
  saturate,
  smoothstep,
  weightNorm4
} from "./wicked-terrain-port.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const srcAssetDir = process.env.VEGETATION_FOREST_PACK_DIR
  ? resolve(process.env.VEGETATION_FOREST_PACK_DIR)
  : resolve(root, ".local/assets/vegetation-forest");
const verdantDir = process.env.VERDANT_WOODLAND_DIR
  ? resolve(process.env.VERDANT_WOODLAND_DIR)
  : resolve(root, ".local/assets/verdant-woodland");
const DEFAULT_TEXTURE_SOURCE_DIR =
  "D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2";
const texImagesDir = process.env.VEGETATION_FOREST_TEX_DIR
  ? resolve(process.env.VEGETATION_FOREST_TEX_DIR)
  : resolve(DEFAULT_TEXTURE_SOURCE_DIR, "images");
const cookedDir = process.env.PROCEDURAL_FOREST_COOKED_DIR
  ? resolve(process.env.PROCEDURAL_FOREST_COOKED_DIR)
  : resolve(root, ".local/assets/procedural-forest-cooked");
const workDir = resolve(root, ".local/assets/.cook-procedural-forest");
const cookOutDir = join(workDir, "release-out");
const preparedTexDir = join(workDir, "prepared-textures");
const glbPath = join(workDir, "procedural-forest.glb");

const cliArgs = process.argv.slice(2);
const flags = new Set(cliArgs.filter((a) => !a.includes("=")));
const seedArg = cliArgs.find((a) => a.startsWith("--seed="));
const WORLD_SEED = seedArg ? Math.trunc(Number(seedArg.slice("--seed=".length))) || 3926 : 3926;

const sharpRequire = createRequire(resolve(root, ".local/offline-cook-deps/package.json"));
const sharp = sharpRequire("sharp");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function atomicWrite(targetPath, data) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.partial`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, targetPath);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : "";
    if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
      await writeFile(targetPath, data);
      await rm(tmp, { force: true }).catch(() => {});
      return;
    }
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function runNode(scriptRel, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [resolve(root, scriptRel), ...args], {
      cwd: root,
      stdio: "inherit"
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${scriptRel} exited with code ${code}`));
    });
  });
}

// ---------------------------------------------------------------------------
// Image & Procedural Texture Helpers (CC0 Poly Haven base textures + FBM water)
// ---------------------------------------------------------------------------
function bleedRgbaOverAlpha(rgba, width, height, alphaThreshold = 14, passes = 12) {
  const cur = new Uint8Array(rgba);
  const nxt = new Uint8Array(rgba.length);
  const valid = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (cur[i * 4 + 3] >= alphaThreshold) valid[i] = 1;
  }
  const nxtValid = new Uint8Array(valid.length);
  for (let pass = 0; pass < passes; pass++) {
    nxt.set(cur);
    nxtValid.set(valid);
    let changed = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (valid[idx]) continue;
        let r = 0, g = 0, b = 0, wSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const ni = ny * width + nx;
            if (!valid[ni]) continue;
            const w = dx === 0 || dy === 0 ? 1.0 : 0.707;
            r += cur[ni * 4] * w;
            g += cur[ni * 4 + 1] * w;
            b += cur[ni * 4 + 2] * w;
            wSum += w;
          }
        }
        if (wSum > 0) {
          nxt[idx * 4] = Math.round(r / wSum);
          nxt[idx * 4 + 1] = Math.round(g / wSum);
          nxt[idx * 4 + 2] = Math.round(b / wSum);
          nxtValid[idx] = 1;
          changed = true;
        }
      }
    }
    cur.set(nxt);
    valid.set(nxtValid);
    if (!changed) break;
  }
  return cur;
}

async function decodeRgbaResized(relUri, size, { isSrgb = true } = {}) {
  const inPack = join(srcAssetDir, relUri);
  const fileName = relUri.split(/[\\/]/).pop();
  const fullPath = existsSync(relUri) ? relUri : existsSync(inPack) ? inPack : join(texImagesDir, fileName);
  let pipe = sharp(fullPath).ensureAlpha();
  if (size) {
    pipe = pipe.resize(size, size, {
      fit: "fill",
      kernel: isSrgb ? sharp.kernel.lanczos3 : sharp.kernel.mitchell
    });
  }
  const { data } = await pipe.raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function loadCombinedRgba(albedoUri, { alphaUri = null, alphaInvert = false, size = 1024, isSrgb = true, bleed = false } = {}) {
  const rgba = await decodeRgbaResized(albedoUri, size, { isSrgb });
  if (alphaUri) {
    const aRgba = await decodeRgbaResized(alphaUri, size, { isSrgb: false });
    let aMin = 255;
    let aMax = 0;
    for (let i = 3; i < aRgba.length; i += 4) {
      const a = aRgba[i];
      if (a < aMin) aMin = a;
      if (a > aMax) aMax = a;
    }
    const useAlphaCh = aMax - aMin > 20;
    for (let i = 0; i < size * size; i++) {
      const rawA = useAlphaCh ? aRgba[i * 4 + 3] : aRgba[i * 4];
      rgba[i * 4 + 3] = alphaInvert ? 255 - rawA : rawA;
    }
  }
  return bleed ? bleedRgbaOverAlpha(rgba, size, size) : rgba;
}

async function encodeRgbaPng(rgba, width, height) {
  return sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width, height, channels: 4 }
  })
    .png({ compressionLevel: 6 })
    .toBuffer();
}

function buildCoveragePreservingMipChainCpu(rgba, width, height, alphaCutoff = 0.35, maxAlphaBoost = 2.4) {
  const levels = [{ width, height, data: rgba }];
  const cutoff255 = Math.max(1, Math.min(254, Math.round(alphaCutoff * 255)));
  const measureCoverage = (buf, scale = 1.0) => {
    const px = buf.length >> 2;
    let covered = 0;
    for (let i = 3; i < buf.length; i += 4) {
      if (Math.min(255, buf[i] * scale) >= cutoff255) covered++;
    }
    return covered / Math.max(1, px);
  };
  const targetCoverage = alphaCutoff > 0 ? measureCoverage(rgba, 1.0) : 1.0;

  let prevW = width, prevH = height, prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const a00 = prev[o00 + 3], a10 = prev[o10 + 3], a01 = prev[o01 + 3], a11 = prev[o11 + 3];
        const aSum = a00 + a10 + a01 + a11;
        const dst = (y * nextW + x) * 4;
        if (aSum > 0) {
          const w00 = a00 / aSum, w10 = a10 / aSum, w01 = a01 / aSum, w11 = a11 / aSum;
          next[dst] = Math.round(prev[o00] * w00 + prev[o10] * w10 + prev[o01] * w01 + prev[o11] * w11);
          next[dst + 1] = Math.round(prev[o00 + 1] * w00 + prev[o10 + 1] * w10 + prev[o01 + 1] * w01 + prev[o11 + 1] * w11);
          next[dst + 2] = Math.round(prev[o00 + 2] * w00 + prev[o10 + 2] * w10 + prev[o01 + 2] * w01 + prev[o11 + 2] * w11);
        } else {
          next[dst] = (prev[o00] + prev[o10] + prev[o01] + prev[o11]) >> 2;
          next[dst + 1] = (prev[o00 + 1] + prev[o10 + 1] + prev[o01 + 1] + prev[o11 + 1]) >> 2;
          next[dst + 2] = (prev[o00 + 2] + prev[o10 + 2] + prev[o01 + 2] + prev[o11 + 2]) >> 2;
        }
        next[dst + 3] = (aSum + 2) >> 2;
      }
    }
    if (alphaCutoff > 0 && targetCoverage > 0.005 && targetCoverage < 0.995 && nextW >= 4 && nextH >= 4) {
      let lo = 0.65, hi = maxAlphaBoost;
      for (let iter = 0; iter < 8; iter++) {
        const mid = 0.5 * (lo + hi);
        if (measureCoverage(next, mid) < targetCoverage) lo = mid;
        else hi = mid;
      }
      const scale = 0.5 * (lo + hi);
      if (Math.abs(scale - 1.0) > 0.02) {
        for (let i = 3; i < next.length; i += 4) {
          next[i] = Math.min(255, Math.round(next[i] * scale));
        }
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW; prevH = nextH; prev = next;
  }
  return levels;
}

function buildNormalMipChainCpu(rgba, width, height) {
  const levels = [{ width, height, data: rgba }];
  let prevW = width, prevH = height, prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        let nx = 0, ny = 0, nz = 0;
        for (const o of [o00, o10, o01, o11]) {
          nx += (prev[o] / 255) * 2 - 1;
          ny += (prev[o + 1] / 255) * 2 - 1;
          nz += (prev[o + 2] / 255) * 2 - 1;
        }
        const len = Math.hypot(nx, ny, nz) || 1;
        const dst = (y * nextW + x) * 4;
        next[dst] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
        next[dst + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
        next[dst + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
        next[dst + 3] = 255;
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW; prevH = nextH; prev = next;
  }
  return levels;
}

/** 5-octave tileable domain-warped FBM normal map for natural clear woodland brook ripples. */
function synthesizeWaterRippleNormalRgba(size = 512) {
  const hash2 = (ix, iy, px, py, seed) => {
    const wx = ((ix % px) + px) % px;
    const wy = ((iy % py) + py) % py;
    let h = Math.imul(wx, 374761393) ^ Math.imul(wy, 668265263) ^ Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const valueNoiseTile = (u, v, px, py, seed) => {
    const x = u * px, y = v * py;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const fx = x - x0, fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const n00 = hash2(x0, y0, px, py, seed);
    const n10 = hash2(x0 + 1, y0, px, py, seed);
    const n01 = hash2(x0, y0 + 1, px, py, seed);
    const n11 = hash2(x0 + 1, y0 + 1, px, py, seed);
    return (n00 + (n10 - n00) * sx) * (1 - sy) + (n01 + (n11 - n01) * sx) * sy;
  };
  const fbm = (u, v) => {
    const wx = valueNoiseTile(u, v, 4, 4, 17) - 0.5;
    const wy = valueNoiseTile(u, v, 4, 4, 43) - 0.5;
    const du = u + wx * 0.14;
    const dv = v + wy * 0.11;
    let sum = 0;
    sum += (valueNoiseTile(du, dv, 5, 3, 101) - 0.5) * 0.44;
    sum += (valueNoiseTile(du, dv, 11, 7, 211) - 0.5) * 0.28;
    sum += (valueNoiseTile(du, dv, 23, 15, 307) - 0.5) * 0.16;
    sum += (valueNoiseTile(du, dv, 47, 31, 409) - 0.5) * 0.08;
    sum += (valueNoiseTile(du, dv, 93, 61, 521) - 0.5) * 0.04;
    return sum;
  };
  const heights = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      heights[y * size + x] = fbm(x / size, v);
    }
  }
  const rgba = new Uint8Array(size * size * 4);
  const strength = 2.6;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dhdx = (heights[y * size + xp] - heights[y * size + xm]) * strength;
      const dhdy = (heights[yp * size + x] - heights[ym * size + x]) * strength;
      let nx = -dhdx, ny = -dhdy, nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const o = (y * size + x) * 4;
      rgba[o] = Math.round((nx * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Computes the exact linear RGB mean of an sRGB RGBA8 buffer so the runtime
 * Material Graph can apply energy-neutral high-pass detail modulation (`det / mean`).
 */
function computeLinearRgbMean(rgba) {
  let rSum = 0, gSum = 0, bSum = 0;
  const px = rgba.length >> 2;
  for (let i = 0; i < rgba.length; i += 4) {
    rSum += Math.pow(rgba[i] / 255, 2.2);
    gSum += Math.pow(rgba[i + 1] / 255, 2.2);
    bSum += Math.pow(rgba[i + 2] / 255, 2.2);
  }
  const inv = 1 / Math.max(1, px);
  return [
    Math.max(0.02, rSum * inv),
    Math.max(0.02, gSum * inv),
    Math.max(0.02, bSum * inv)
  ];
}

/**
 * Composites Terrain Option C (3A standard):
 * - 4K (4096x4096) Streaming Virtual Texture macro albedo (5.8 cm/texel, organic trail verge breakup)
 * - 2K (2048x2048) Streaming Virtual Texture macro normal (11.7 cm/texel)
 * - 512x512 linear RGB splat weight + macro roughness map (R=trail/rock, G=forest/moss, B=roughness)
 * - 3x 1024x1024 tiled CC0 Poly Haven detail PBR sets (albedo + normal) for ~0.4 cm/texel near relief
 */
async function buildProceduralTerrainMaps(
  manifest,
  terrain,
  canopyShade,
  albedoSize = 4096,
  normalSize = 1024,
  splatSize = 512,
  detailSize = 1024
) {
  const matInfo = manifest.materials.main_terrain;
  const albTileSize = detailSize;
  const normTileSize = detailSize;
  const layerAlbUrls = [
    matInfo.baseColorLayers?.[0] ?? matInfo.baseColor,
    matInfo.baseColorLayers?.[1] ?? matInfo.baseColor,
    matInfo.baseColorLayers?.[2] ?? matInfo.baseColor
  ];
  const layerNormUrls = [
    matInfo.normalLayers?.[0] ?? matInfo.normal,
    matInfo.normalLayers?.[2] ?? matInfo.normal,
    matInfo.normalLayers?.[4] ?? matInfo.normal
  ];

  const [alb0, alb1, alb2, norm0, norm1, norm2] = await Promise.all([
    decodeRgbaResized(layerAlbUrls[0], albTileSize, { isSrgb: true }),
    decodeRgbaResized(layerAlbUrls[1], albTileSize, { isSrgb: true }),
    decodeRgbaResized(layerAlbUrls[2], albTileSize, { isSrgb: true }),
    decodeRgbaResized(layerNormUrls[0], normTileSize, { isSrgb: false }),
    decodeRgbaResized(layerNormUrls[1], normTileSize, { isSrgb: false }),
    decodeRgbaResized(layerNormUrls[2], normTileSize, { isSrgb: false })
  ]);

  const { gridRes, regions, splineTrail, splineBrook } = terrain;

  const sampleBilerp = (arr, u, v, stride = 1, off = 0) => {
    const fx = u * (gridRes - 1);
    const fz = v * (gridRes - 1);
    const ix0 = Math.min(Math.floor(fx), gridRes - 2);
    const iz0 = Math.min(Math.floor(fz), gridRes - 2);
    const tx = fx - ix0;
    const tz = fz - iz0;
    const i00 = (iz0 * gridRes + ix0) * stride + off;
    const i10 = (iz0 * gridRes + ix0 + 1) * stride + off;
    const i01 = ((iz0 + 1) * gridRes + ix0) * stride + off;
    const i11 = ((iz0 + 1) * gridRes + ix0 + 1) * stride + off;
    return lerp(lerp(arr[i00], arr[i10], tx), lerp(arr[i01], arr[i11], tx), tz);
  };

  // Multi-frequency organic breakup so the dirt trail edge merges naturally with encroaching turf & stones
  const organicVergeNoise = (u, v) =>
    0.50 * Math.sin(u * 137.0 + Math.cos(v * 119.0) * 1.8) +
    0.32 * Math.cos(v * 223.0 - Math.sin(u * 191.0) * 1.5) +
    0.18 * Math.sin((u + v) * 347.0);

  // 4K Macro Albedo composite (SVT-streamed)
  const outAlb = new Uint8Array(albedoSize * albedoSize * 4);
  const tileRepeat = 32.0;
  for (let py = 0; py < albedoSize; py++) {
    const v = py / (albedoSize - 1);
    const ty = Math.floor(((v * tileRepeat) % 1) * albTileSize);
    const tyTrail = Math.floor(((v * 44.0) % 1) * albTileSize);
    for (let px = 0; px < albedoSize; px++) {
      const u = px / (albedoSize - 1);
      const tx = Math.floor(((u * tileRepeat) % 1) * albTileSize);
      const txTrail = Math.floor(((u * 44.0) % 1) * albTileSize);
      const to = (ty * albTileSize + tx) * 4;
      const toTrail = (tyTrail * albTileSize + txTrail) * 4;

      const r = [
        sampleBilerp(regions, u, v, 4, 0) / 255,
        sampleBilerp(regions, u, v, 4, 1) / 255,
        sampleBilerp(regions, u, v, 4, 2) / 255,
        sampleBilerp(regions, u, v, 4, 3) / 255
      ];
      weightNorm4(r);
      const trailRaw = sampleBilerp(splineTrail, u, v, 1, 0) / 255;
      const vergeJitter = organicVergeNoise(u, v) * 0.24;
      const trail = trailRaw > 0.01 ? smoothstep(0.14, 0.86, trailRaw + vergeJitter * (1.0 - Math.abs(trailRaw * 2.0 - 1.0))) : 0;
      const brook = sampleBilerp(splineBrook, u, v, 1, 0) / 255;
      const shade = sampleBilerp(canopyShade, u, v, 1, 0) / 255;

      // Multi-scale macro tonal variation so hillsides never show visible tiling
      const macroVar =
        0.88 +
        0.09 * Math.sin(u * 27.0 + Math.cos(v * 21.0) * 1.4) +
        0.06 * Math.cos(v * 37.0 - u * 17.0) +
        0.04 * Math.sin(u * 71.0 + v * 53.0);

      // Region 0 (Meadow Grass Turf): deep lush temperate meadow moss-green ground hiding grass roots seamlessly
      const meadowR = (alb1[to] * 0.68 + alb0[to] * 0.32) * 0.48;
      const meadowG = (alb1[to + 1] * 0.68 + alb0[to + 1] * 0.32) * 0.80;
      const meadowB = (alb1[to + 2] * 0.68 + alb0[to + 2] * 0.32) * 0.35;

      // Region 1 (Steep Earthy/Rocky Bank): rich dark loamy soil + stone grit
      const slopeR = alb2[to] * 0.60;
      const slopeG = alb2[to + 1] * 0.56;
      const slopeB = alb2[to + 2] * 0.44;

      // Region 2 (Low Alt Brook Bank): deep damp emerald mossy dark earth
      const lowR = alb1[to] * 0.36;
      const lowG = alb1[to + 1] * 0.64;
      const lowB = alb1[to + 2] * 0.30;

      // Region 3 (High Alt Woodland Ridge): rich dark forest humus + pine-needle litter
      const highR = (alb0[to] * 0.60 + alb1[to] * 0.40) * 0.52;
      const highG = (alb0[to + 1] * 0.60 + alb1[to + 1] * 0.40) * 0.66;
      const highB = (alb0[to + 2] * 0.60 + alb1[to + 2] * 0.40) * 0.36;

      let cr = meadowR * r[0] + slopeR * r[1] + lowR * r[2] + highR * r[3];
      let cg = meadowG * r[0] + slopeG * r[1] + lowG * r[2] + highG * r[3];
      let cb = meadowB * r[0] + slopeB * r[1] + lowB * r[2] + highB * r[3];

      // Deep shaded broadleaf & conifer grove floor shifts toward rich damp leaf-mold & pine litter
      const groveFloor = smoothstep(0.20, 0.84, shade) * (1 - trail);
      cr = lerp(cr, (alb0[to] * 0.68 + alb1[to] * 0.32) * 0.48, groveFloor * 0.56);
      cg = lerp(cg, (alb0[to + 1] * 0.68 + alb1[to + 1] * 0.32) * 0.54, groveFloor * 0.56);
      cb = lerp(cb, (alb0[to + 2] * 0.68 + alb1[to + 2] * 0.32) * 0.32, groveFloor * 0.56);

      // Damp brook bed & wet bank darkening
      if (brook > 0.01) {
        cr = lerp(cr, alb2[to] * 0.34, brook * 0.88);
        cg = lerp(cg, alb2[to + 1] * 0.38, brook * 0.88);
        cb = lerp(cb, alb2[to + 2] * 0.32, brook * 0.88);
      }

      // Organic Dirt Trail: earthy packed soil + gravel shoulders + subtle compacted center ruts
      if (trail > 0.01) {
        const trackEdge = Math.sin(trail * Math.PI);
        const rutTone = 1.0 - 0.16 * Math.pow(trackEdge, 1.8) - 0.08 * smoothstep(0.55, 0.95, trail);
        const pathR = (alb2[toTrail] * 0.64 + alb0[toTrail] * 0.36) * 1.04 * rutTone;
        const pathG = (alb2[toTrail + 1] * 0.64 + alb0[toTrail + 1] * 0.36) * 0.86 * rutTone;
        const pathB = (alb2[toTrail + 2] * 0.64 + alb0[toTrail + 2] * 0.36) * 0.58 * rutTone;
        cr = lerp(cr, pathR, trail);
        cg = lerp(cg, pathG, trail);
        cb = lerp(cb, pathB, trail);
      }

      const o = (py * albedoSize + px) * 4;
      outAlb[o] = clamp(Math.round(cr * macroVar), 0, 255);
      outAlb[o + 1] = clamp(Math.round(cg * macroVar), 0, 255);
      outAlb[o + 2] = clamp(Math.round(cb * macroVar), 0, 255);
      outAlb[o + 3] = 255;
    }
  }

  // 2K Macro Normal map composite (SVT-streamed)
  const outNorm = new Uint8Array(normalSize * normalSize * 4);
  for (let py = 0; py < normalSize; py++) {
    const v = py / (normalSize - 1);
    const ty = Math.floor(((v * tileRepeat) % 1) * normTileSize);
    for (let px = 0; px < normalSize; px++) {
      const u = px / (normalSize - 1);
      const tx = Math.floor(((u * tileRepeat) % 1) * normTileSize);
      const to = (ty * normTileSize + tx) * 4;

      const r = [
        sampleBilerp(regions, u, v, 4, 0) / 255,
        sampleBilerp(regions, u, v, 4, 1) / 255,
        sampleBilerp(regions, u, v, 4, 2) / 255,
        sampleBilerp(regions, u, v, 4, 3) / 255
      ];
      weightNorm4(r);
      const trail = sampleBilerp(splineTrail, u, v, 1, 0) / 255;

      const w0 = r[0] + r[3] * 0.7;
      const w1 = r[2] + r[3] * 0.3;
      const w2 = r[1] + trail * 1.4;
      const wSum = w0 + w1 + w2 || 1;
      const nx =
        (((norm0[to] / 255) * 2 - 1) * w0 +
          ((norm1[to] / 255) * 2 - 1) * w1 +
          ((norm2[to] / 255) * 2 - 1) * w2) /
        wSum;
      const ny =
        (((norm0[to + 1] / 255) * 2 - 1) * w0 +
          ((norm1[to + 1] / 255) * 2 - 1) * w1 +
          ((norm2[to + 1] / 255) * 2 - 1) * w2) /
        wSum;
      const damp = lerp(0.82, 0.58, trail);
      const sx = nx * damp;
      const sy = ny * damp;
      const sz = Math.sqrt(Math.max(0.05, 1 - sx * sx - sy * sy));
      const o = (py * normalSize + px) * 4;
      outNorm[o] = clamp(Math.round((sx * 0.5 + 0.5) * 255), 0, 255);
      outNorm[o + 1] = clamp(Math.round((sy * 0.5 + 0.5) * 255), 0, 255);
      outNorm[o + 2] = clamp(Math.round((sz * 0.5 + 0.5) * 255), 0, 255);
      outNorm[o + 3] = 255;
    }
  }

  // 512x512 Linear RGB Splat Weight + Macro Roughness map (R=trail/gravel, G=forest/humus, B=macroRoughness)
  const splatOrmRgba = new Uint8Array(splatSize * splatSize * 4);
  for (let py = 0; py < splatSize; py++) {
    const v = py / (splatSize - 1);
    for (let px = 0; px < splatSize; px++) {
      const u = px / (splatSize - 1);
      const r = [
        sampleBilerp(regions, u, v, 4, 0) / 255,
        sampleBilerp(regions, u, v, 4, 1) / 255,
        sampleBilerp(regions, u, v, 4, 2) / 255,
        sampleBilerp(regions, u, v, 4, 3) / 255
      ];
      weightNorm4(r);
      const trailRaw = sampleBilerp(splineTrail, u, v, 1, 0) / 255;
      const vergeJitter = organicVergeNoise(u, v) * 0.22;
      const trail = trailRaw > 0.01 ? smoothstep(0.14, 0.86, trailRaw + vergeJitter * (1.0 - Math.abs(trailRaw * 2.0 - 1.0))) : 0;
      const brook = sampleBilerp(splineBrook, u, v, 1, 0) / 255;
      const shade = sampleBilerp(canopyShade, u, v, 1, 0) / 255;

      let wTrail = clamp(trail + r[1] * 0.78 * (1 - trail), 0, 1);
      let wForest = clamp((r[3] * 0.85 + r[2] * 0.65 + smoothstep(0.22, 0.82, shade) * 0.72) * (1 - wTrail), 0, 1);
      const sumTF = wTrail + wForest;
      if (sumTF > 1.0) {
        wTrail /= sumTF;
        wForest /= sumTF;
      }
      const wMeadow = clamp(1.0 - wTrail - wForest, 0, 1);
      let macroRough = wMeadow * 0.86 + wForest * 0.82 + wTrail * 0.93;
      macroRough = lerp(macroRough, 0.60, smoothstep(0.15, 0.85, brook));

      const o = (py * splatSize + px) * 4;
      splatOrmRgba[o] = clamp(Math.round(wTrail * 255), 0, 255);
      splatOrmRgba[o + 1] = clamp(Math.round(wForest * 255), 0, 255);
      splatOrmRgba[o + 2] = clamp(Math.round(macroRough * 255), 0, 255);
      splatOrmRgba[o + 3] = 255;
    }
  }

  return {
    albedoRgba: outAlb,
    albedoSize,
    normalRgba: outNorm,
    normalSize,
    splatOrmRgba,
    splatSize,
    detailSize,
    detailLayers: {
      meadow: { albedoRgba: alb1, normalRgba: norm1, linearMean: computeLinearRgbMean(alb1) },
      forest: { albedoRgba: alb0, normalRgba: norm0, linearMean: computeLinearRgbMean(alb0) },
      trail: { albedoRgba: alb2, normalRgba: norm2, linearMean: computeLinearRgbMean(alb2) }
    }
  };
}

// ---------------------------------------------------------------------------
// GLB Assembly Helpers
// ---------------------------------------------------------------------------
function computeTangentsForMesh(pos, norm, uv, idx) {
  const vCount = pos.length / 3;
  const tan1 = new Float32Array(vCount * 3);
  const tan2 = new Float32Array(vCount * 3);
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i], i1 = idx[i + 1], i2 = idx[i + 2];
    const x1 = pos[i1 * 3] - pos[i0 * 3], x2 = pos[i2 * 3] - pos[i0 * 3];
    const y1 = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], y2 = pos[i2 * 3 + 1] - pos[i0 * 3 + 1];
    const z1 = pos[i1 * 3 + 2] - pos[i0 * 3 + 2], z2 = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
    const s1 = uv[i1 * 2] - uv[i0 * 2], s2 = uv[i2 * 2] - uv[i0 * 2];
    const t1 = uv[i1 * 2 + 1] - uv[i0 * 2 + 1], t2 = uv[i2 * 2 + 1] - uv[i0 * 2 + 1];
    const denom = s1 * t2 - s2 * t1;
    if (Math.abs(denom) < 1e-12) continue;
    const r = 1 / denom;
    const sdirX = (t2 * x1 - t1 * x2) * r, sdirY = (t2 * y1 - t1 * y2) * r, sdirZ = (t2 * z1 - t1 * z2) * r;
    const tdirX = (s1 * x2 - s2 * x1) * r, tdirY = (s1 * y2 - s2 * y1) * r, tdirZ = (s1 * z2 - s2 * z1) * r;
    for (const vi of [i0, i1, i2]) {
      tan1[vi * 3] += sdirX; tan1[vi * 3 + 1] += sdirY; tan1[vi * 3 + 2] += sdirZ;
      tan2[vi * 3] += tdirX; tan2[vi * 3 + 1] += tdirY; tan2[vi * 3 + 2] += tdirZ;
    }
  }
  const out = new Float32Array(vCount * 4);
  for (let v = 0; v < vCount; v++) {
    const nx = norm[v * 3], ny = norm[v * 3 + 1], nz = norm[v * 3 + 2];
    const tx = tan1[v * 3], ty = tan1[v * 3 + 1], tz = tan1[v * 3 + 2];
    const ndt = nx * tx + ny * ty + nz * tz;
    let ox = tx - nx * ndt, oy = ty - ny * ndt, oz = tz - nz * ndt;
    let len = Math.hypot(ox, oy, oz);
    if (len < 1e-6) {
      if (Math.abs(ny) < 0.99) {
        ox = -nz; oy = 0; oz = nx;
      } else {
        ox = 1; oy = 0; oz = 0;
      }
      len = Math.hypot(ox, oy, oz) || 1;
    }
    ox /= len; oy /= len; oz /= len;
    const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
    const w = cx * tan2[v * 3] + cy * tan2[v * 3 + 1] + cz * tan2[v * 3 + 2] < 0 ? -1 : 1;
    out[v * 4] = ox; out[v * 4 + 1] = oy; out[v * 4 + 2] = oz; out[v * 4 + 3] = w;
  }
  return out;
}

class BinaryCollector {
  constructor() {
    this.chunks = [];
    this.byteLength = 0;
  }
  append(bytes, align = 4) {
    const pad = (align - (this.byteLength % align)) % align;
    if (pad > 0) {
      this.chunks.push(Buffer.alloc(pad));
      this.byteLength += pad;
    }
    const offset = this.byteLength;
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : Buffer.from(bytes);
    this.chunks.push(buf);
    this.byteLength += buf.byteLength;
    return { offset, bytes: buf.byteLength };
  }
}

function buildGlbFromChunks(gltfJson, binChunks, binByteLength) {
  const jsonText = JSON.stringify(gltfJson);
  const jsonBufRaw = Buffer.from(jsonText, "utf8");
  const jsonPad = (4 - (jsonBufRaw.byteLength % 4)) % 4;
  const jsonBuf = jsonPad > 0 ? Buffer.concat([jsonBufRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonBufRaw;
  const binPad = (4 - (binByteLength % 4)) % 4;
  const paddedBinLen = binByteLength + binPad;
  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + paddedBinLen;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.byteLength, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(paddedBinLen, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  const parts = [header, jsonHdr, jsonBuf, binHdr, ...binChunks];
  if (binPad > 0) parts.push(Buffer.alloc(binPad));
  return Buffer.concat(parts);
}

async function readReleaseBlobJson(releaseDir, rows, shaHex) {
  const row = rows.find((r) => r.id === shaHex);
  assert.ok(row, `Release row missing for ${shaHex}`);
  const shardPath = resolve(releaseDir, row.uri);
  const shardBuf = await readFile(shardPath);
  const offset = Number(BigInt(row.offset));
  const slice = shardBuf.subarray(offset, offset + row.bytes);
  return JSON.parse(slice.toString("utf8"));
}

/** Converts `(yaw, surfaceNormal, alignWeight)` to a unit quaternion `[x, y, z, w]`. */
function quatFromYawAndNormal(yaw, normal, alignWeight = 0) {
  const halfYaw = yaw * 0.5;
  const qy = Math.sin(halfYaw);
  const qw = Math.cos(halfYaw);
  if (!(alignWeight > 0.001)) return [0, qy, 0, qw];

  // Tilt world +Y toward blended surface normal
  let nx = normal[0] * alignWeight;
  let ny = lerp(1, normal[1], alignWeight);
  let nz = normal[2] * alignWeight;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len; ny /= len; nz /= len;

  // Shortest-arc quat from (0,1,0) to (nx,ny,nz): axis = cross(Y, N) = (nz, 0, -nx), dot = ny
  let tx = nz, ty = 0, tz = -nx, tw = 1 + ny;
  const tLen = Math.hypot(tx, ty, tz, tw) || 1;
  tx /= tLen; ty /= tLen; tz /= tLen; tw /= tLen;

  // Multiply tilt * yaw: q = t * qYaw
  const rx = tw * 0 + tx * qw + ty * 0 - tz * qy;
  const ry = tw * qy - tx * 0 + ty * qw + tz * 0;
  const rz = tw * 0 + tx * qy - ty * 0 + tz * qw;
  const rw = tw * qw - tx * 0 - ty * qy - tz * 0;
  const rLen = Math.hypot(rx, ry, rz, rw) || 1;
  return [rx / rLen, ry / rLen, rz / rLen, rw / rLen];
}

/** Builds a smooth, near-level water surface ribbon along the carved woodland brook spline. */
function buildBrookWaterMesh(brookSpline) {
  const samples = brookSpline.samples;
  const halfWidth = 3.5;
  const segCount = samples.length;
  const pos = new Float32Array(segCount * 2 * 3);
  const norm = new Float32Array(segCount * 2 * 3);
  const uv = new Float32Array(segCount * 2 * 2);
  const idx = new Uint32Array((segCount - 1) * 6);

  for (let i = 0; i < segCount; i++) {
    const s = samples[i];
    // Right vector perpendicular to tangent
    const rx = -s.tz;
    const rz = s.tx;
    // Gentle level water surface ~0.46 m above carved brook bed and ~0.26 m below meadow bank rim
    const waterY = s.y - brookSpline.terrainPushdown + 0.46;

    for (let side = 0; side < 2; side++) {
      const sign = side === 0 ? -1 : 1;
      const vi = i * 2 + side;
      pos[vi * 3] = s.x + rx * halfWidth * sign;
      pos[vi * 3 + 1] = waterY;
      pos[vi * 3 + 2] = s.z + rz * halfWidth * sign;
      norm[vi * 3] = 0;
      norm[vi * 3 + 1] = 1;
      norm[vi * 3 + 2] = 0;
      uv[vi * 2] = side * 1.4;
      uv[vi * 2 + 1] = s.s * 0.22;
    }
    if (i < segCount - 1) {
      const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
      const k = i * 6;
      idx[k] = a; idx[k + 1] = c; idx[k + 2] = b;
      idx[k + 3] = b; idx[k + 4] = c; idx[k + 5] = d;
    }
  }
  return { pos, norm, uv, idx };
}

// ---------------------------------------------------------------------------
// Main Procedural World Generation & Offline Cook
// ---------------------------------------------------------------------------
async function main() {
  const tAll = performance.now();
  if (!existsSync(join(srcAssetDir, "scene-manifest.json"))) {
    throw new Error(`Source CC0 asset directory missing: ${srcAssetDir}`);
  }
  await Promise.all([
    mkdir(cookedDir, { recursive: true }),
    mkdir(workDir, { recursive: true }),
    mkdir(preparedTexDir, { recursive: true })
  ]);

  const manifest = JSON.parse(await readFile(join(srcAssetDir, "scene-manifest.json"), "utf8"));
  const [geomBufRaw, gcMeshBufRaw, verdant] = await Promise.all([
    readFile(join(srcAssetDir, "geometries.bin")),
    readFile(join(srcAssetDir, "ground-cover-meshes.bin")),
    loadVerdantWoodlandAssets(verdantDir)
  ]);
  const geomBuf = geomBufRaw.buffer.slice(geomBufRaw.byteOffset, geomBufRaw.byteOffset + geomBufRaw.byteLength);
  const gcMeshBuf = gcMeshBufRaw.buffer.slice(gcMeshBufRaw.byteOffset, gcMeshBufRaw.byteOffset + gcMeshBufRaw.byteLength);
  const allMaterialsInfo = { ...manifest.materials, ...verdant.materials };

  // =========================================================================
  // STAGE A: WickedEngine Procedural Terrain + Spline Trail/Brook + Grove Scatter
  // =========================================================================
  console.log(`[prepare:procedural-forest] Stage A: Running WickedEngine wiTerrain port (seed=${WORLD_SEED})...`);
  const tStageA = performance.now();

  const WORLD_SIZE = 240;
  const WORLD_ORIGIN = -WORLD_SIZE * 0.5;
  const GRID_RES = 257;

  // Scenic meandering dirt trail (WickedEngine Spline #1) & gentle level southern woodland brook (Spline #2)
  const trailControlPoints = [
    [-116, 16],
    [-68, 5],
    [-22, -6],
    [22, -12],
    [68, -4],
    [116, -20]
  ];
  const brookControlPoints = [
    [-116, 54],
    [-60, 42],
    [-6, 36],
    [46, 46],
    [116, 32]
  ];

  const terrain = generateWickedTerrainField({
    originX: WORLD_ORIGIN,
    originZ: WORLD_ORIGIN,
    sizeX: WORLD_SIZE,
    sizeZ: WORLD_SIZE,
    gridRes: GRID_RES,
    seed: WORLD_SEED,
    bottomLevel: -2.2,
    topLevel: 13.5,
    region1: 0.46,
    region2: 0.85,
    region3: 0.90,
    rimHillHeight: 12.5,
    splines: [
      {
        name: "forest_trail",
        kind: "trail",
        halfWidthMeters: 3.5,
        terrainPushdown: 0.08,
        terrainTextureFalloff: 0.44,
        gradeSmoothPasses: 10,
        controlPoints: trailControlPoints
      },
      {
        name: "woodland_brook",
        kind: "brook",
        halfWidthMeters: 6.2,
        terrainPushdown: 0.72,
        terrainTextureFalloff: 0.48,
        fixedElevation: -0.25,
        elevationSlope: -0.35,
        controlPoints: brookControlPoints
      }
    ]
  });

  const trailSpline = terrain.splines[0];
  const brookSpline = terrain.splines[1];

  // Derive guaranteed unobstructed scenic meadow clearing beside the hero trail stretch (matching wicked_steam_0.jpg)
  const heroTrailPt = trailSpline.sampleAtFraction(0.50);
  const meadowClearingPt = {
    x: heroTrailPt.x + heroTrailPt.tz * 10.5,
    z: heroTrailPt.z - heroTrailPt.tx * 10.5
  };

  // Curated cohesive 4-story mixed broadleaf-conifer CC0 woodland (12 whole-tree & shrub species + 4 mossy boulders + 3 fallen logs):
  // - 4 hero broadleaf canopy species (`jacaranda_giant`, `broadleaf_oak_01`, `broadleaf_oak_02`, `woodland_beech_01`)
  // - 5 dense mid-story woodland shrubs (`searsia_shrub_a/b/c`, `thicket_bush_a/b`)
  // - 3 darkest full-crown evergreen fir accents (`silver_fir_01`, `silver_fir_03`, `fir_sapling_medium_a`)
  const protoByName = new Map(manifest.prototypes.map((p) => [p.name, p]));
  for (const sp of verdant.treeSpecies) {
    protoByName.set(sp.trunkName, {
      name: sp.trunkName,
      material: sp.trunkMat,
      isFoliage: false,
      inlineMesh: sp.trunk
    });
    protoByName.set(sp.canopyName, {
      name: sp.canopyName,
      material: sp.canopyMat,
      isFoliage: true,
      inlineMesh: sp.canopy
    });
  }

  // Upgrade sparse microscopic single-needle conifer canopies into lush, real-world-scale
  // 3D arched & crossed multi-needle Silver Fir boughs anchored along the scanned branches.
  const firBoughAtlas = synthesizeFirBoughAtlas(1024, 7331);
  const coniferCanopySpecs = [
    {
      name: "silver_fir_01_canopy",
      cellSize: 0.25,
      minNeedlesPerCell: 2,
      doubleSprayThreshold: 4,
      baseLength: 0.48,
      tipLength: 0.26,
      baseWidth: 0.36,
      tipWidth: 0.20,
      seed: 4109
    },
    {
      name: "silver_fir_03_canopy",
      cellSize: 0.24,
      minNeedlesPerCell: 2,
      doubleSprayThreshold: 4,
      baseLength: 0.46,
      tipLength: 0.25,
      baseWidth: 0.35,
      tipWidth: 0.20,
      seed: 4217
    },
    {
      name: "fir_sapling_medium_a_canopy",
      cellSize: 0.18,
      minNeedlesPerCell: 2,
      doubleSprayThreshold: 5,
      baseLength: 0.30,
      tipLength: 0.16,
      baseWidth: 0.23,
      tipWidth: 0.14,
      seed: 4327
    }
  ];
  for (const spec of coniferCanopySpecs) {
    const rawProto = protoByName.get(spec.name);
    if (!rawProto) continue;
    const rawPos = new Float32Array(geomBuf, rawProto.posOff, rawProto.posBytes / 4);
    const rawIdx = new Uint32Array(geomBuf, rawProto.idxOff, rawProto.idxBytes / 4);
    const boughMesh = buildConiferBoughCanopy(
      { pos: rawPos, idx: rawIdx },
      { ...spec, label: spec.name }
    );
    protoByName.set(spec.name, {
      ...rawProto,
      inlineMesh: boughMesh
    });
  }
  const selectedTreeSpecies = [
    ...verdant.treeSpecies.map((sp) => ({
      name: sp.speciesName,
      trunk: sp.trunkName,
      canopy: sp.canopyName,
      tier: sp.tier
    })),
    { name: "silver_fir_01", trunk: "silver_fir_01_trunk", canopy: "silver_fir_01_canopy", tier: "conifer" },
    { name: "silver_fir_03", trunk: "silver_fir_03_trunk", canopy: "silver_fir_03_canopy", tier: "conifer" },
    { name: "fir_sapling_medium_a", trunk: "fir_sapling_medium_a_trunk", canopy: "fir_sapling_medium_a_canopy", tier: "shrub" }
  ];
  const selectedRockNames = [
    "rock_moss_set_01_a_lod1",
    "rock_moss_set_01_b_lod1",
    "rock_moss_set_02_rock07_lod1",
    "rock_moss_set_02_rock08_lod1"
  ];
  const selectedWoodNames = ["tree_trunk", "dead_tree", "tree_roots_a"];

  // Run WickedEngine `ComputePropPlacements` with elliptical grove clumping + spatial-hash spacing!
  const clearings = [
    // Open sunlit grass meadow directly beside the hero trail stretch (like wicked_steam_0.jpg!)
    { x: meadowClearingPt.x, z: meadowClearingPt.z, radius: 13.5, excludeKinds: ["mature_tree", "sapling"] },
    // Keep hero trail lookout corridor open for crisp sightline
    { x: heroTrailPt.x, z: heroTrailPt.z, radius: 7.5, excludeKinds: ["mature_tree", "sapling", "rock"] }
  ];

  const propRules = [
    // 1. Emergent Giant Broadleaf Canopy (tall, majestic overarching crowns framing groves & distant horizons)
    {
      name: "emergent_broadleaf_canopy",
      kind: "mature_tree",
      species: ["jacaranda_giant", "broadleaf_oak_01", "jacaranda_giant"],
      seed: WORLD_SEED + 83,
      density: 220,
      region: 0,
      allowAnyRegion: true,
      regionPower: 0.34,
      clumping: 0.34,
      clumpSpacing: 44,
      minSize: 0.78,
      maxSize: 1.12,
      minYOffset: -0.26,
      maxYOffset: -0.08,
      minSpacing: 5.8,
      collisionMask: 1,
      splineClearanceMultiplier: 1.52,
      chanceThreshold: 0.22,
      minSlopeCos: 0.74
    },
    // 2. Main Broadleaf Woodland Groves (dense oak & beech mid-upper canopy creating sculptural green mass)
    {
      name: "mid_broadleaf_groves",
      kind: "mature_tree",
      species: ["broadleaf_oak_01", "broadleaf_oak_02", "woodland_beech_01", "broadleaf_oak_01", "woodland_beech_01"],
      seed: WORLD_SEED + 101,
      density: 540,
      region: 0,
      allowAnyRegion: true,
      regionPower: 0.36,
      clumping: 0.36,
      clumpSpacing: 36,
      minSize: 0.85,
      maxSize: 1.24,
      minYOffset: -0.24,
      maxYOffset: -0.06,
      minSpacing: 3.4,
      collisionMask: 1,
      splineClearanceMultiplier: 1.32,
      chanceThreshold: 0.19,
      minSlopeCos: 0.70
    },
    // 3. Dark-Emerald Conifer Accents (deep cool vertical evergreen silhouettes along ridges & mixed groves)
    {
      name: "emerald_conifer_accents",
      kind: "mature_tree",
      species: ["silver_fir_01", "silver_fir_03", "silver_fir_01"],
      seed: WORLD_SEED + 211,
      density: 340,
      region: 3,
      allowAnyRegion: true,
      regionPower: 0.28,
      clumping: 0.26,
      clumpSpacing: 40,
      minSize: 0.88,
      maxSize: 1.28,
      minYOffset: -0.26,
      maxYOffset: -0.06,
      minSpacing: 3.2,
      collisionMask: 1,
      splineClearanceMultiplier: 1.28,
      chanceThreshold: 0.18,
      minSlopeCos: 0.68
    },
    // 4. Lush Mid-Story Woodland Understory Shrubs & Thickets (fills lower-canopy gap under mature trees!)
    {
      name: "woodland_understory_shrubs",
      kind: "sapling",
      species: [
        "searsia_shrub_a",
        "searsia_shrub_b",
        "searsia_shrub_c",
        "thicket_bush_a",
        "thicket_bush_b",
        "fir_sapling_medium_a"
      ],
      seed: WORLD_SEED + 307,
      density: 580,
      region: 0,
      allowAnyRegion: true,
      regionPower: 0.42,
      clumping: 0.40,
      clumpSpacing: 22,
      minSize: 0.82,
      maxSize: 1.28,
      minYOffset: -0.14,
      maxYOffset: -0.02,
      minSpacing: 1.85,
      collisionMask: 2,
      splineClearanceMultiplier: 1.18,
      chanceThreshold: 0.20,
      minSlopeCos: 0.70
    },
    // 5. Bold mossy boulders on steep embankments & woodland slopes (ZERO tiny pebbles!)
    {
      name: "slope_moss_boulders",
      kind: "rock",
      species: selectedRockNames,
      seed: WORLD_SEED + 521,
      density: 95,
      region: 1,
      regionPower: 0.32,
      clumping: 0.35,
      clumpSpacing: 22,
      minSize: 1.10,
      maxSize: 2.35,
      minYOffset: -0.28,
      maxYOffset: -0.08,
      minSpacing: 2.8,
      collisionMask: 4,
      splineClearanceMultiplier: 1.15,
      chanceThreshold: 0.14,
      minSlopeCos: 0.45,
      alignToNormal: 0.55
    },
    // 6. Woodland brook-bank mossy boulders
    {
      name: "brook_boulders",
      kind: "rock",
      species: selectedRockNames,
      seed: WORLD_SEED + 613,
      density: 120,
      region: 2,
      regionPower: 0.30,
      clumping: 0.32,
      clumpSpacing: 16,
      minSize: 0.95,
      maxSize: 2.05,
      minYOffset: -0.22,
      maxYOffset: -0.04,
      minSpacing: 2.2,
      collisionMask: 4,
      ignoreBrook: true,
      splineClearanceMultiplier: 1.35,
      chanceThreshold: 0.12,
      minSlopeCos: 0.55,
      alignToNormal: 0.45
    },
    // 7. Mossy forest-floor & meadow-shoulder boulders
    {
      name: "forest_moss_boulders",
      kind: "rock",
      species: selectedRockNames,
      seed: WORLD_SEED + 677,
      density: 42,
      region: 0,
      allowAnyRegion: true,
      regionPower: 0.40,
      clumping: 0.50,
      clumpSpacing: 26,
      minSize: 1.00,
      maxSize: 2.15,
      minYOffset: -0.24,
      maxYOffset: -0.06,
      minSpacing: 3.4,
      collisionMask: 4,
      splineClearanceMultiplier: 1.25,
      chanceThreshold: 0.30,
      minSlopeCos: 0.65,
      alignToNormal: 0.45
    },
    // 8. Fallen mossy logs & exposed roots at grove margins
    {
      name: "fallen_logs_and_roots",
      kind: "wood",
      species: selectedWoodNames,
      seed: WORLD_SEED + 733,
      density: 32,
      region: 0,
      allowAnyRegion: true,
      regionPower: 0.40,
      clumping: 0.32,
      clumpSpacing: 34,
      minSize: 0.85,
      maxSize: 1.28,
      minYOffset: -0.14,
      maxYOffset: -0.02,
      minSpacing: 4.2,
      collisionMask: 4,
      splineClearanceMultiplier: 1.35,
      chanceThreshold: 0.28,
      minSlopeCos: 0.78,
      alignToNormal: 0.65
    }
  ];

  const placements = computeWickedPropPlacements(terrain, propRules, {
    chunkSide: 64,
    propDensity: 1.0,
    borderMargin: 7.0,
    clearings
  });
  const canopyShade = buildCanopyShadeField(terrain, placements);

  const countByKind = {};
  for (const p of placements) countByKind[p.kind] = (countByKind[p.kind] || 0) + 1;
  console.log(
    `[prepare:procedural-forest] WickedEngine scatter generated ${placements.length} props: ` +
      JSON.stringify(countByKind)
  );

  // Build Terrain Option C: 4K SVT macro albedo + 2K SVT macro normal + 512px linear splat + 3x 1K tiled PBR details
  const terrainMaps = await buildProceduralTerrainMaps(manifest, terrain, canopyShade, 4096, 1024, 512, 1024);
  const {
    albedoRgba: terrainAlbedoRgba,
    albedoSize: terrainAlbedoSize,
    normalRgba: terrainNormalRgba,
    normalSize: terrainNormalSize,
    splatOrmRgba: terrainSplatOrmRgba,
    splatSize: terrainSplatSize,
    detailSize: terrainDetailSize,
    detailLayers: terrainDetailLayers
  } = terrainMaps;

  const { data: alb512Buf } = await sharp(
    Buffer.from(terrainAlbedoRgba.buffer, terrainAlbedoRgba.byteOffset, terrainAlbedoRgba.byteLength),
    { raw: { width: terrainAlbedoSize, height: terrainAlbedoSize, channels: 4 } }
  )
    .resize(512, 512, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const terrainAlbedo512Rgba = new Uint8Array(alb512Buf.buffer, alb512Buf.byteOffset, alb512Buf.byteLength);

  // Assemble canonical GLB with curated CC0 prototypes + procedural terrain + woodland brook
  const bin = new BinaryCollector();
  const bufferViews = [];
  const accessors = [];
  const images = [];
  const samplers = [
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }, // 0: repeat
    { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }  // 1: clamp-to-edge
  ];
  const textures = [];
  const materials = [];
  const gltfMaterialIndexByName = new Map();
  const gltfMaterialNames = [];
  const preparedMaterialFiles = {};

  const addPngTexture = async (key, pngBuffer, samplerIndex = 0) => {
    const fileName = `${key}.png`;
    await writeFile(join(preparedTexDir, fileName), pngBuffer);
    const slice = bin.append(pngBuffer, 4);
    const bvIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: slice.offset, byteLength: slice.bytes });
    const imgIndex = images.length;
    images.push({ bufferView: bvIndex, mimeType: "image/png", name: key });
    const texIndex = textures.length;
    textures.push({ sampler: samplerIndex, source: imgIndex, name: key });
    return { texIndex, fileName };
  };

  // Collect all unique materials needed by our curated prototypes
  const usedProtos = [];
  for (const sp of selectedTreeSpecies) {
    const tr = protoByName.get(sp.trunk);
    const cn = protoByName.get(sp.canopy);
    assert.ok(tr && cn, `Missing source CC0 tree pair: ${sp.name}`);
    usedProtos.push(tr, cn);
  }
  for (const rn of [...selectedRockNames, ...selectedWoodNames]) {
    const pr = protoByName.get(rn);
    assert.ok(pr, `Missing source CC0 prop: ${rn}`);
    usedProtos.push(pr);
  }

  const seenMats = new Set();
  for (const p of usedProtos) {
    if (seenMats.has(p.material)) continue;
    seenMats.add(p.material);
    const matName = p.material;
    const isFoliage = Boolean(p.isFoliage);
    const info = allMaterialsInfo[matName];
    const isHero =
      isFoliage ||
      matName.startsWith("pine_trunk") ||
      matName.startsWith("fir_trunk") ||
      matName.startsWith("pine_bark") ||
      matName.startsWith("fir_bark") ||
      matName.endsWith("_wood");
    const albedoSize = isHero ? 1024 : 512;

    let baseColorTexIndex;
    let normalTexIndex;
    let albedoFile = null;
    let normalFile = null;

    if (matName === "fir_twig") {
      const pngAlb = await encodeRgbaPng(firBoughAtlas.albedoRgba, firBoughAtlas.width, firBoughAtlas.height);
      const addedAlb = await addPngTexture(`mat_${matName}_albedo`, pngAlb, 0);
      baseColorTexIndex = addedAlb.texIndex;
      albedoFile = addedAlb.fileName;

      const { data: norm512Buf } = await sharp(
        Buffer.from(firBoughAtlas.normalRgba.buffer, firBoughAtlas.normalRgba.byteOffset, firBoughAtlas.normalRgba.byteLength),
        { raw: { width: firBoughAtlas.width, height: firBoughAtlas.height, channels: 4 } }
      )
        .resize(512, 512, { fit: "fill", kernel: sharp.kernel.mitchell })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pngNorm = await encodeRgbaPng(
        new Uint8Array(norm512Buf.buffer, norm512Buf.byteOffset, norm512Buf.byteLength),
        512,
        512
      );
      const addedNorm = await addPngTexture(`mat_${matName}_normal`, pngNorm, 0);
      normalTexIndex = addedNorm.texIndex;
      normalFile = addedNorm.fileName;
    } else {
      if (info?.baseColor) {
        const rgba = await loadCombinedRgba(info.baseColor, {
          alphaUri: isFoliage ? info.alpha : null,
          alphaInvert: Boolean(info.alphaInvert),
          size: albedoSize,
          isSrgb: true,
          bleed: isFoliage && Boolean(info.alpha)
        });
        const png = await encodeRgbaPng(rgba, albedoSize, albedoSize);
        const added = await addPngTexture(`mat_${matName}_albedo`, png, 0);
        baseColorTexIndex = added.texIndex;
        albedoFile = added.fileName;
      }
      if (info?.normal) {
        const rgba = await decodeRgbaResized(info.normal, 512, { isSrgb: false });
        const png = await encodeRgbaPng(rgba, 512, 512);
        const added = await addPngTexture(`mat_${matName}_normal`, png, 0);
        normalTexIndex = added.texIndex;
        normalFile = added.fileName;
      }
    }

    const baseColorFactor = info?.baseColorFactor
      ? info.baseColorFactor
      : isFoliage
        ? matName === "fir_twig"
          ? [0.95, 1.0, 0.90, 1]
          : [0.76, 0.88, 0.62, 1]
        : [1, 1, 1, 1];
    const roughnessFactor =
      info?.roughnessFactor ??
      (matName === "fir_twig" ? 0.74 : isFoliage ? 0.44 : matName.startsWith("rock_moss") ? 0.78 : 0.88);
    const alphaCutoff = matName === "fir_twig" ? 0.30 : (info?.alphaCutoff ?? 0.28);
    const translucencyWeight = info?.translucencyWeight ?? 0.58;

    const matIdx = materials.length;
    materials.push({
      name: matName,
      pbrMetallicRoughness: {
        baseColorFactor,
        metallicFactor: 0.0,
        roughnessFactor,
        ...(baseColorTexIndex !== undefined ? { baseColorTexture: { index: baseColorTexIndex } } : {})
      },
      ...(normalTexIndex !== undefined ? { normalTexture: { index: normalTexIndex } } : {}),
      doubleSided: isFoliage,
      ...(isFoliage
        ? {
            alphaMode: "MASK",
            alphaCutoff,
            extras: {
              eengineFoliage: {
                preserveCoverage: true,
                translucencyWeight
              }
            }
          }
        : { alphaMode: "OPAQUE" })
    });
    gltfMaterialIndexByName.set(matName, matIdx);
    gltfMaterialNames.push(matName);
    preparedMaterialFiles[matName] = {
      albedoFile,
      normalFile,
      isFoliage,
      baseColorFactor,
      roughnessFactor,
      alphaCutoff,
      translucencyWeight
    };
  }

  // Terrain material (`main_terrain`: 4K SVT macro albedo + 2K SVT macro normal + 512px linear splat/roughness)
  {
    const terrainAlbPng = await encodeRgbaPng(terrainAlbedoRgba, terrainAlbedoSize, terrainAlbedoSize);
    const addedAlb = await addPngTexture("mat_main_terrain_albedo", terrainAlbPng, 1);
    const terrainNormPng = await encodeRgbaPng(terrainNormalRgba, terrainNormalSize, terrainNormalSize);
    const addedNorm = await addPngTexture("mat_main_terrain_normal", terrainNormPng, 1);
    const terrainSplatPng = await encodeRgbaPng(terrainSplatOrmRgba, terrainSplatSize, terrainSplatSize);
    const addedSplat = await addPngTexture("mat_main_terrain_splat_orm", terrainSplatPng, 1);
    const matIdx = materials.length;
    materials.push({
      name: "main_terrain",
      pbrMetallicRoughness: {
        baseColorFactor: [0.86, 0.86, 0.82, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.90,
        baseColorTexture: { index: addedAlb.texIndex },
        metallicRoughnessTexture: { index: addedSplat.texIndex }
      },
      occlusionTexture: { index: addedSplat.texIndex, strength: 1.0 },
      normalTexture: { index: addedNorm.texIndex },
      doubleSided: false,
      alphaMode: "OPAQUE"
    });
    gltfMaterialIndexByName.set("main_terrain", matIdx);
    gltfMaterialNames.push("main_terrain");
  }

  // 3 tiled 1K CC0 Detail PBR carrier materials cooked into Schema6 Resident BC7/BC5 for the Terrain AppearanceGraph
  const terrainDetailCarrierNames = [
    ["terrain_detail_meadow", terrainDetailLayers.meadow],
    ["terrain_detail_forest", terrainDetailLayers.forest],
    ["terrain_detail_trail", terrainDetailLayers.trail]
  ];
  for (const [detName, detLayer] of terrainDetailCarrierNames) {
    const detAlbPng = await encodeRgbaPng(detLayer.albedoRgba, terrainDetailSize, terrainDetailSize);
    const addedDetAlb = await addPngTexture(`mat_${detName}_albedo`, detAlbPng, 0);
    const detNormPng = await encodeRgbaPng(detLayer.normalRgba, terrainDetailSize, terrainDetailSize);
    const addedDetNorm = await addPngTexture(`mat_${detName}_normal`, detNormPng, 0);
    const matIdx = materials.length;
    materials.push({
      name: detName,
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.88,
        baseColorTexture: { index: addedDetAlb.texIndex }
      },
      normalTexture: { index: addedDetNorm.texIndex },
      doubleSided: false,
      alphaMode: "OPAQUE"
    });
    gltfMaterialIndexByName.set(detName, matIdx);
    gltfMaterialNames.push(detName);
  }

  // Woodland brook water material (`woodland_brook_water`)
  {
    const rippleRgba = synthesizeWaterRippleNormalRgba(512);
    const ripplePng = await encodeRgbaPng(rippleRgba, 512, 512);
    const addedNorm = await addPngTexture("mat_woodland_brook_normal", ripplePng, 0);
    const matIdx = materials.length;
    materials.push({
      name: "woodland_brook_water",
      pbrMetallicRoughness: {
        baseColorFactor: [0.012, 0.022, 0.016, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.085
      },
      normalTexture: { index: addedNorm.texIndex },
      doubleSided: true,
      alphaMode: "OPAQUE"
    });
    gltfMaterialIndexByName.set("woodland_brook_water", matIdx);
    gltfMaterialNames.push("woodland_brook_water");
  }

  const meshes = [];
  const addMeshPrimitive = (name, pos, norm, uv, idx, materialIndex) => {
    const tangent = computeTangentsForMesh(pos, norm, uv, idx);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const pushAccessor = (typedArray, componentType, type, target, minMax = null) => {
      const slice = bin.append(typedArray, 4);
      const bv = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: slice.offset, byteLength: slice.bytes, target });
      const acc = accessors.length;
      const comps = type === "SCALAR" ? 1 : type === "VEC2" ? 2 : type === "VEC3" ? 3 : 4;
      accessors.push({
        bufferView: bv,
        componentType,
        count: typedArray.length / comps,
        type,
        ...(minMax ? { min: minMax.min, max: minMax.max } : {})
      });
      return acc;
    };
    const posAcc = pushAccessor(pos, 5126, "VEC3", 34962, { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });
    const normAcc = pushAccessor(norm, 5126, "VEC3", 34962);
    const tanAcc = pushAccessor(tangent, 5126, "VEC4", 34962);
    const uvAcc = pushAccessor(uv, 5126, "VEC2", 34962);
    const idxAcc = pushAccessor(idx, 5125, "SCALAR", 34963);
    const meshIdx = meshes.length;
    meshes.push({
      name,
      primitives: [
        {
          attributes: { POSITION: posAcc, NORMAL: normAcc, TANGENT: tanAcc, TEXCOORD_0: uvAcc },
          indices: idxAcc,
          material: materialIndex,
          mode: 4
        }
      ]
    });
    return meshIdx;
  };

  // Add curated prototype meshes (supports both inline verdant broadleaf/shrub geometry and manifest pack buffers)
  const meshIdxByProtoName = new Map();
  let totalUniqueTriangles = 0;
  for (const p of usedProtos) {
    const pos = p.inlineMesh ? p.inlineMesh.pos : new Float32Array(geomBuf, p.posOff, p.posBytes / 4);
    const norm = p.inlineMesh ? p.inlineMesh.norm : new Float32Array(geomBuf, p.normOff, p.normBytes / 4);
    const uv = p.inlineMesh ? p.inlineMesh.uv : new Float32Array(geomBuf, p.uvOff, p.uvBytes / 4);
    const idx = p.inlineMesh ? p.inlineMesh.idx : new Uint32Array(geomBuf, p.idxOff, p.idxBytes / 4);
    const mi = addMeshPrimitive(p.name, pos, norm, uv, idx, gltfMaterialIndexByName.get(p.material));
    meshIdxByProtoName.set(p.name, mi);
    totalUniqueTriangles += idx.length / 3;
  }

  // Add procedural WickedEngine chunked terrain meshes (4x4 seamless chunks, 65x65 verts each = 131,072 tris, 1.25 m grid)
  const terrainChunkMeshes = [];
  {
    const chunksPerAxis = 4;
    const chunkVerts = 65; // 64 quads/side -> ~0.94 m spacing, smooth trail ruts & brook banks
    const chunkWorldSize = WORLD_SIZE / chunksPerAxis;
    const step = chunkWorldSize / (chunkVerts - 1);
    const terrainMatIdx = gltfMaterialIndexByName.get("main_terrain");
    for (let cz = 0; cz < chunksPerAxis; cz++) {
      for (let cx = 0; cx < chunksPerAxis; cx++) {
        const chunkOriginX = WORLD_ORIGIN + cx * chunkWorldSize;
        const chunkOriginZ = WORLD_ORIGIN + cz * chunkWorldSize;
        const vCount = chunkVerts * chunkVerts;
        const pos = new Float32Array(vCount * 3);
        const norm = new Float32Array(vCount * 3);
        const uv = new Float32Array(vCount * 2);
        for (let gz = 0; gz < chunkVerts; gz++) {
          const wz = chunkOriginZ + gz * step;
          for (let gx = 0; gx < chunkVerts; gx++) {
            const wx = chunkOriginX + gx * step;
            const surf = terrain.sampleSurface(wx, wz);
            const vi = gz * chunkVerts + gx;
            pos[vi * 3] = wx;
            pos[vi * 3 + 1] = surf.y;
            pos[vi * 3 + 2] = wz;
            norm[vi * 3] = surf.normal[0];
            norm[vi * 3 + 1] = surf.normal[1];
            norm[vi * 3 + 2] = surf.normal[2];
            uv[vi * 2] = (wx - WORLD_ORIGIN) / WORLD_SIZE;
            uv[vi * 2 + 1] = (wz - WORLD_ORIGIN) / WORLD_SIZE;
          }
        }
        const quads = (chunkVerts - 1) * (chunkVerts - 1);
        const idx = new Uint32Array(quads * 6);
        let ptr = 0;
        for (let gz = 0; gz < chunkVerts - 1; gz++) {
          for (let gx = 0; gx < chunkVerts - 1; gx++) {
            const a = gz * chunkVerts + gx;
            const b = a + 1;
            const c = a + chunkVerts;
            const d = c + 1;
            idx[ptr++] = a; idx[ptr++] = c; idx[ptr++] = b;
            idx[ptr++] = b; idx[ptr++] = c; idx[ptr++] = d;
          }
        }
        totalUniqueTriangles += idx.length / 3;
        const meshIdx = addMeshPrimitive(
          `terrain_chunk_${cx}_${cz}`,
          pos,
          norm,
          uv,
          idx,
          terrainMatIdx
        );
        terrainChunkMeshes.push({ name: `terrain_chunk_${cx}_${cz}`, meshIdx });
      }
    }
  }

  // Add procedural woodland brook water ribbon
  const brookWaterMeshIdx = (() => {
    const bm = buildBrookWaterMesh(brookSpline);
    totalUniqueTriangles += bm.idx.length / 3;
    return addMeshPrimitive(
      "woodland_brook_water",
      bm.pos,
      bm.norm,
      bm.uv,
      bm.idx,
      gltfMaterialIndexByName.get("woodland_brook_water")
    );
  })();

  // Emit glTF nodes from WickedEngine procedural placements
  const treeSpecByName = new Map(selectedTreeSpecies.map((s) => [s.name, s]));
  const nodes = [];
  for (const pl of placements) {
    const rot = quatFromYawAndNormal(pl.yaw, pl.normal, pl.alignToNormal);
    const treeSpec = treeSpecByName.get(pl.species);
    if (treeSpec) {
      // Paired trunk + canopy with bit-identical transform for lockstep unified whole-tree Impostor switching
      nodes.push({
        mesh: meshIdxByProtoName.get(treeSpec.trunk),
        translation: [pl.x, pl.y, pl.z],
        rotation: rot,
        scale: [pl.scale, pl.scale, pl.scale]
      });
      const canopyNode = {
        mesh: meshIdxByProtoName.get(treeSpec.canopy),
        translation: [pl.x, pl.y, pl.z],
        rotation: rot,
        scale: [pl.scale, pl.scale, pl.scale]
      };
      if (treeSpec.tier === "small" || treeSpec.tier === "shrub") {
        canopyNode.extras = { castShadow: false, receiveShadow: true };
      }
      nodes.push(canopyNode);
    } else {
      nodes.push({
        mesh: meshIdxByProtoName.get(pl.species),
        translation: [pl.x, pl.y, pl.z],
        rotation: rot,
        scale: [pl.scale, pl.scale, pl.scale]
      });
    }
  }
  for (const tc of terrainChunkMeshes) {
    nodes.push({ name: tc.name, mesh: tc.meshIdx });
  }
  nodes.push({
    name: "woodland_brook_water",
    mesh: brookWaterMeshIdx,
    extras: { castShadow: false, receiveShadow: true }
  });
  // 3 tiny underground 2cm carrier triangles placed under the hero trail sightline so all 3x 1K Detail PBR
  // materials arrive in the initial frustum batch (zero duplicate shader recompile & zero glossy fallback flash).
  const carrierAnchor = trailSpline.sampleAtFraction(0.52);
  const carrierY = terrain.sampleSurface(carrierAnchor.x, carrierAnchor.z).y - 0.45;
  for (const [detName] of terrainDetailCarrierNames) {
    const carrierPos = new Float32Array([
      carrierAnchor.x - 0.01, carrierY, carrierAnchor.z - 0.01,
      carrierAnchor.x + 0.01, carrierY, carrierAnchor.z - 0.01,
      carrierAnchor.x,        carrierY, carrierAnchor.z + 0.01
    ]);
    const carrierNorm = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]);
    const carrierUv = new Float32Array([0, 0, 1, 0, 0.5, 1]);
    const carrierIdx = new Uint32Array([0, 2, 1]);
    const carrierMeshIdx = addMeshPrimitive(
      `${detName}_carrier`,
      carrierPos,
      carrierNorm,
      carrierUv,
      carrierIdx,
      gltfMaterialIndexByName.get(detName)
    );
    nodes.push({
      name: `${detName}_carrier`,
      mesh: carrierMeshIdx,
      extras: { castShadow: false, receiveShadow: false }
    });
  }

  const gltfDoc = {
    asset: { version: "2.0", generator: "eengine-procedural-forest-prepare-v1" },
    scene: 0,
    scenes: [{ name: "WickedProceduralForest", nodes: Array.from({ length: nodes.length }, (_, i) => i) }],
    nodes,
    meshes,
    materials,
    textures,
    images,
    samplers,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.byteLength }]
  };
  const glbBytes = buildGlbFromChunks(gltfDoc, bin.chunks, bin.byteLength);
  await atomicWrite(glbPath, glbBytes);
  const glbHash = sha256(glbBytes);
  console.log(
    `[prepare:procedural-forest] Stage A done in ${((performance.now() - tStageA) / 1000).toFixed(1)}s: ` +
      `${meshes.length} meshes, ${materials.length} materials, ${nodes.length} placements ` +
      `(${(glbBytes.length / (1024 * 1024)).toFixed(1)} MiB GLB)`
  );

  // =========================================================================
  // STAGE B: Native EEngine offline cook (OEGPACK V5 + Resident BC7/BC5/R8)
  // =========================================================================
  const tStageB = performance.now();
  if (!flags.has("--skip-scene-cook") || !existsSync(join(cookOutDir, "release.json"))) {
    console.log("[prepare:procedural-forest] Stage B: Running EEngine native offline cook (main_terrain SVT + resident --fixed)...");
    await rm(cookOutDir, { recursive: true, force: true });
    await cookOfflineScene({
      input: glbPath,
      output: cookOutDir,
      workers: 2,
      prepareConcurrency: 2,
      cookThreads: 4,
      tiled: false,
      virtualMaterials: ["main_terrain"],
      cookMode: "fixed",
      assemblyBaseBytes: 1280 * 1024 * 1024,
      domainCapacityBytes: 1536 * 1024 * 1024,
      memoryLimit: 4096 * 1024 * 1024,
      assemblyMemoryBudget: 4096 * 1024 * 1024
    });
  } else {
    console.log("[prepare:procedural-forest] Stage B: Reusing existing scene cook (--skip-scene-cook).");
  }

  await Promise.all([
    rm(join(cookedDir, "shards"), { recursive: true, force: true }),
    rm(join(cookedDir, "locators"), { recursive: true, force: true }),
    rm(join(cookedDir, "release.json"), { force: true })
  ]);
  await publishScenePackage(cookOutDir, cookedDir);
  const geometryCook = JSON.parse(await readFile(join(cookOutDir, "geometry-cook.json"), "utf8"));
  const verifiedRelease = await verifyAssetRelease(cookedDir);
  const sceneProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, verifiedRelease.root.scene);
  const materialProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, sceneProduct.material);

  const liveMaterials = [
    ...new Set(geometryCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))
  ].sort((a, b) => a - b);
  assert.equal(liveMaterials.length, materialProduct.instances.length);
  const gltfToCookedMaterial = new Map(liveMaterials.map((gltfMatIdx, slot) => [gltfMatIdx, slot]));
  const foliageMaterialIndices = [];
  const firMaterialIndices = [];
  const terrainMaterialIndices = {};
  for (let slot = 0; slot < liveMaterials.length; slot++) {
    const matName = gltfMaterialNames[liveMaterials[slot]];
    if (preparedMaterialFiles[matName]?.isFoliage === true) {
      foliageMaterialIndices.push(slot);
      if (/fir/i.test(matName)) firMaterialIndices.push(slot);
    }
    if (matName === "main_terrain") terrainMaterialIndices.main = slot;
    else if (matName === "terrain_detail_meadow") terrainMaterialIndices.detailMeadow = slot;
    else if (matName === "terrain_detail_forest") terrainMaterialIndices.detailForest = slot;
    else if (matName === "terrain_detail_trail") terrainMaterialIndices.detailTrail = slot;
  }

  const meshToModelIndex = new Map();
  const modelKeyToIndex = new Map();
  for (const proto of geometryCook.prototypes) {
    const key = JSON.stringify(
      proto.domains.map((d) => [d.asset, gltfToCookedMaterial.get(d.material), d.sourcePrimitive])
    );
    let modelIndex = modelKeyToIndex.get(key);
    if (modelIndex === undefined) {
      modelIndex = modelKeyToIndex.size;
      modelKeyToIndex.set(key, modelIndex);
    }
    meshToModelIndex.set(proto.mesh, modelIndex);
  }
  assert.equal(modelKeyToIndex.size, sceneProduct.models.length);

  console.log(
    `[prepare:procedural-forest] Stage B done in ${((performance.now() - tStageB) / 1000).toFixed(1)}s: ` +
      `releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., ${sceneProduct.models.length} models, ` +
      `${sceneProduct.placements} placements, foliageMaterialIndices=${JSON.stringify(foliageMaterialIndices)}`
  );

  // =========================================================================
  // STAGE C: Offline Headless Chrome WebGPU Bake of 12 Unified Whole-Tree
  //          Octahedral Impostors (8x8 @ 128px = 1024x1024, 64 views,
  //          64-ray Canopy AO + SkyVis + Normal Spread + 16³ 3D Canopy Volume)
  // =========================================================================
  const tStageC = performance.now();
  let bakedImpostorMeta;
  if (
    !flags.has("--skip-impostors") ||
    !existsSync(join(cookedDir, "impostors-meta.json")) ||
    !existsSync(join(cookedDir, "impostors-atlas.bin.gz"))
  ) {
    console.log(
      `[prepare:procedural-forest] Stage C: Baking ${selectedTreeSpecies.length} unified whole-tree impostors (8x8 @ 128px, 64-ray AO + 16³ volume) offline on WebGPU...`
    );
    const { createServer } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href
    );
    const { chromium } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href
    );

    const gridSize = 8;
    const cellSize = 128;
    const atlasSize = gridSize * cellSize;
    const planeBytes = atlasSize * atlasSize * 4;
    const canopyVolumeBytes = 16 * 16 * 16 * 2; // 2048 u32 words = 8192 bytes per species
    const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;
    const layerBuffers = new Array(selectedTreeSpecies.length);
    const layerMetas = new Array(selectedTreeSpecies.length);

    // Pack all 12 tree/shrub species (both inline verdant broadleaf & manifest fir) into a unified baker buffer
    const bakerGeom = new BinaryCollector();
    const packSub = (p) => {
      const pos = p.inlineMesh ? p.inlineMesh.pos : new Float32Array(geomBuf, p.posOff, p.posBytes / 4);
      const norm = p.inlineMesh ? p.inlineMesh.norm : new Float32Array(geomBuf, p.normOff, p.normBytes / 4);
      const uv = p.inlineMesh ? p.inlineMesh.uv : new Float32Array(geomBuf, p.uvOff, p.uvBytes / 4);
      const idx = p.inlineMesh ? p.inlineMesh.idx : new Uint32Array(geomBuf, p.idxOff, p.idxBytes / 4);
      const posS = bakerGeom.append(pos, 4);
      const normS = bakerGeom.append(norm, 4);
      const uvS = bakerGeom.append(uv, 4);
      const idxS = bakerGeom.append(idx, 4);
      return {
        name: p.name,
        material: p.material,
        isFoliage: p.isFoliage,
        posOff: posS.offset,
        posBytes: posS.bytes,
        normOff: normS.offset,
        normBytes: normS.bytes,
        uvOff: uvS.offset,
        uvBytes: uvS.bytes,
        idxOff: idxS.offset,
        idxBytes: idxS.bytes
      };
    };

    const bakerJobSpec = {
      gridSize,
      cellSize,
      materials: preparedMaterialFiles,
      impostors: selectedTreeSpecies.map((sp, layerIndex) => {
        const canopyProto = protoByName.get(sp.canopy);
        const canopyMatInfo = preparedMaterialFiles[canopyProto.material];
        return {
          layerIndex,
          name: sp.name,
          trunkMeshIdx: meshIdxByProtoName.get(sp.trunk),
          canopyMeshIdx: meshIdxByProtoName.get(sp.canopy),
          alphaCutoff: canopyMatInfo?.alphaCutoff ?? 0.28,
          submeshes: [packSub(protoByName.get(sp.trunk)), packSub(canopyProto)]
        };
      })
    };
    const bakerGeomBuf = Buffer.concat(bakerGeom.chunks);

    const engineSrcRoot = resolve(root, "engine/src").replaceAll("\\", "/");
    const bakerTsCode = `
import {
  DataType,
  DrawSide,
  Geometry,
  Renderer,
  StandardMaterial,
  Texture,
  TextureImage,
  TransparencyMode
} from "${engineSrcRoot}/index.ts";
import { Attribute } from "${engineSrcRoot}/geometry/Attribute.ts";
import { GeometryAttribute } from "${engineSrcRoot}/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "${engineSrcRoot}/geometry/GeometryBuilder.ts";

async function loadTexture(url: string, isSrgb: boolean): Promise<Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed texture fetch " + url + ": " + res.status);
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
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("Headless WebGPU unavailable");
  const renderer = new Renderer({
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  await renderer.initialize({ context });
  renderer.resize(256, 256);

  const [spec, geomBuf] = await Promise.all([
    fetch("/__bake-spec.json").then((r) => r.json()),
    fetch("/__src-pack/geometries.bin").then((r) => r.arrayBuffer())
  ]);

  const matCache = new Map<string, StandardMaterial>();
  const getMat = async (matName: string): Promise<StandardMaterial> => {
    const cached = matCache.get(matName);
    if (cached) return cached;
    const info = spec.materials[matName];
    const mat = new StandardMaterial();
    mat.name = matName;
    if (info.albedoFile) mat.texture_albedo = await loadTexture("/__prepared-tex/" + info.albedoFile, true);
    if (info.normalFile) mat.texture_normal = await loadTexture("/__prepared-tex/" + info.normalFile, false);
    mat.diffuse_color.set(info.baseColorFactor[0], info.baseColorFactor[1], info.baseColorFactor[2], info.baseColorFactor[3]);
    mat.roughness_factor = info.roughnessFactor;
    mat.metallic_factor = 0.0;
    if (info.isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = info.alphaCutoff ?? 0.28;
      mat.draw_side = DrawSide.Double;
      mat.translucency_color.set(0.46, 0.78, 0.14, 1);
      mat.translucency_weight = info.translucencyWeight ?? 0.58;
      mat.subsurface_power = 7.5;
      mat.subsurface_thickness = 0.28;
    }
    matCache.set(matName, mat);
    return mat;
  };

  for (const item of spec.impostors) {
    const bakeSubmeshes = [];
    for (const sub of item.submeshes) {
      const pos = new Float32Array(geomBuf, sub.posOff, sub.posBytes / 4);
      const norm = new Float32Array(geomBuf, sub.normOff, sub.normBytes / 4);
      const uv = new Float32Array(geomBuf, sub.uvOff, sub.uvBytes / 4);
      const idx = new Uint32Array(geomBuf, sub.idxOff, sub.idxBytes / 4);
      const builder = new GeometryBuilder();
      builder.name = sub.name;
      builder.index = Attribute.from(idx, 1, "index");
      builder.addAttribute(Attribute.from(pos, 3, GeometryAttribute.Position));
      builder.addAttribute(Attribute.from(norm, 3, GeometryAttribute.Normal));
      builder.addAttribute(Attribute.from(uv, 2, GeometryAttribute.Uv0));
      builder.computeTangents();
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: "pf-bake:" + sub.name }));
      bakeSubmeshes.push({ geometry: geom, material: await getMat(sub.material) });
    }
    const handle = renderer.bakeOctahedralImpostor(bakeSubmeshes, {
      gridSize: spec.gridSize,
      cellSize: spec.cellSize,
      alphaCutoff: item.alphaCutoff
    });
    const planes = await renderer.readbackOctahedralImpostorMip0(handle);
    const pBytes = planes.albedoAlphaMip0.byteLength;
    const volBytes = new Uint8Array(
      planes.canopyVolumeWords.buffer,
      planes.canopyVolumeWords.byteOffset,
      planes.canopyVolumeWords.byteLength
    );
    const combined = new Uint8Array(pBytes * 4 + volBytes.byteLength);
    combined.set(planes.albedoAlphaMip0, 0);
    combined.set(planes.normalDepthMip0, pBytes);
    combined.set(planes.ormSssMip0, pBytes * 2);
    combined.set(planes.canopyVisMip0, pBytes * 3);
    combined.set(volBytes, pBytes * 4);

    const metaHeader = encodeURIComponent(JSON.stringify({
      layerIndex: item.layerIndex,
      trunkMeshIdx: item.trunkMeshIdx,
      canopyMeshIdx: item.canopyMeshIdx,
      name: item.name,
      center: Array.from(handle.center),
      radius: handle.radius,
      alphaCutoff: handle.alphaCutoff,
      subsurfaceColor: Array.from(handle.subsurfaceColor),
      subsurfaceWeight: handle.subsurfaceWeight,
      subsurfacePower: handle.subsurfacePower,
      subsurfaceThickness: handle.subsurfaceThickness,
      depthScale: handle.depthScale
    }));
    const up = await fetch("/__upload-layer?idx=" + item.layerIndex + "&meta=" + metaHeader, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: combined
    });
    if (!up.ok) throw new Error("Upload failed for layer " + item.layerIndex);
  }
  renderer.destroy();
  return spec.impostors.length;
}
Object.assign(window, { __runOfflineImpostorBake: runBake });
`;
    const bakerDir = join(workDir, "baker-app");
    await mkdir(bakerDir, { recursive: true });
    await writeFile(join(bakerDir, "baker.ts"), bakerTsCode, "utf8");
    await writeFile(
      join(bakerDir, "baker.html"),
      `<!doctype html><html><head><link rel="icon" href="data:,"></head><body><canvas id="c" width="256" height="256"></canvas><script type="module" src="/baker.ts"></script></body></html>`,
      "utf8"
    );

    const bakeServerPlugin = {
      name: "procedural-forest-baker-io",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (url.pathname === "/favicon.ico") {
            res.statusCode = 204;
            res.end();
            return;
          }
          if (url.pathname === "/__bake-spec.json") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(bakerJobSpec));
            return;
          }
          if (url.pathname === "/__src-pack/geometries.bin") {
            res.setHeader("Content-Type", "application/octet-stream");
            res.end(bakerGeomBuf);
            return;
          }
          if (url.pathname.startsWith("/__prepared-tex/")) {
            const fn = url.pathname.slice("/__prepared-tex/".length);
            readFile(join(preparedTexDir, fn))
              .then((buf) => {
                res.setHeader("Content-Type", "image/png");
                res.end(buf);
              })
              .catch(() => {
                res.statusCode = 404;
                res.end("Not found");
              });
            return;
          }
          if (url.pathname === "/__upload-layer" && req.method === "POST") {
            const idx = Number(url.searchParams.get("idx"));
            const meta = JSON.parse(decodeURIComponent(url.searchParams.get("meta") ?? "{}"));
            const parts = [];
            req.on("data", (c) => parts.push(c));
            req.on("end", () => {
              const body = Buffer.concat(parts);
              if (body.byteLength !== expectedUploadBytes) {
                res.statusCode = 400;
                res.end(`Expected ${expectedUploadBytes} bytes, got ${body.byteLength}`);
                return;
              }
              layerBuffers[idx] = body;
              layerMetas[idx] = meta;
              res.statusCode = 200;
              res.end("ok");
            });
            return;
          }
          next();
        });
      }
    };

    const server = await createServer({
      root: bakerDir,
      configFile: false,
      plugins: [bakeServerPlugin],
      server: {
        host: "127.0.0.1",
        port: 0,
        fs: { allow: [root, bakerDir] }
      },
      optimizeDeps: { noDiscovery: true },
      logLevel: "error"
    });
    let browser;
    try {
      await server.listen();
      const port = server.httpServer.address().port;
      browser = await chromium.launch({
        executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
        headless: true,
        ignoreDefaultArgs: [
          "--enable-unsafe-swiftshader",
          "--no-sandbox",
          "--unsafely-disable-devtools-self-xss-warnings"
        ]
      });
      const page = await browser.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      page.on("console", (m) => {
        if (m.type() === "error") pageErrors.push(m.text());
      });
      await page.goto(`http://127.0.0.1:${port}/baker.html`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => typeof window.__runOfflineImpostorBake === "function", { timeout: 60000 });
      const count = await page.evaluate(() => window.__runOfflineImpostorBake());
      assert.equal(count, selectedTreeSpecies.length);
      if (pageErrors.length > 0) throw new Error(`Offline impostor baker errors:\n${pageErrors.join("\n")}`);
    } finally {
      if (browser) await browser.close();
      await server.close();
    }

    const atlasCollector = new BinaryCollector();
    const layersOut = [];
    for (let i = 0; i < selectedTreeSpecies.length; i++) {
      const buf = layerBuffers[i];
      const m = layerMetas[i];
      assert.ok(buf && m, `Missing baked impostor layer ${i}`);
      const albSlice = atlasCollector.append(buf.subarray(0, planeBytes), 4);
      const ndSlice = atlasCollector.append(buf.subarray(planeBytes, planeBytes * 2), 4);
      const ormSlice = atlasCollector.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
      const visSlice = atlasCollector.append(buf.subarray(planeBytes * 3, planeBytes * 4), 4);
      const volSlice = atlasCollector.append(buf.subarray(planeBytes * 4, expectedUploadBytes), 4);
      layersOut.push({
        ...m,
        albedoOffset: albSlice.offset,
        normalDepthOffset: ndSlice.offset,
        ormSssOffset: ormSlice.offset,
        canopyVisOffset: visSlice.offset,
        canopyVolumeOffset: volSlice.offset,
        canopyVolumeBytes,
        planeBytes
      });
    }
    const rawAtlas = Buffer.concat(atlasCollector.chunks);
    const gzAtlas = gzipSync(rawAtlas, { level: 6 });
    await atomicWrite(join(cookedDir, "impostors-atlas.bin.gz"), gzAtlas);
    bakedImpostorMeta = {
      schema: "eengine-octahedral-impostors-v2",
      gridSize,
      cellSize,
      atlasSize,
      rawBytes: rawAtlas.byteLength,
      gzipBytes: gzAtlas.byteLength,
      sha256Raw: sha256(rawAtlas),
      layers: layersOut
    };
    await atomicWrite(join(cookedDir, "impostors-meta.json"), JSON.stringify(bakedImpostorMeta, null, 2));
    console.log(
      `[prepare:procedural-forest] Stage C done in ${((performance.now() - tStageC) / 1000).toFixed(1)}s: ` +
        `${layersOut.length} unified 8x8@128px 64-ray AO + 16³ volume impostors (${(gzAtlas.byteLength / (1024 * 1024)).toFixed(2)} MiB gzip)`
    );
  } else {
    bakedImpostorMeta = JSON.parse(await readFile(join(cookedDir, "impostors-meta.json"), "utf8"));
  }

  // =========================================================================
  // STAGE D: Channel B GroundCover Bundle + Live WickedEngine Rescatter Data
  // =========================================================================
  const tStageD = performance.now();
  const GC_DENSITY_RES = 512;
  const gcDensityRgba = computeWickedGrassDensityRgba({
    width: GC_DENSITY_RES,
    height: GC_DENSITY_RES,
    originX: WORLD_ORIGIN,
    originZ: WORLD_ORIGIN,
    sizeX: WORLD_SIZE,
    sizeZ: WORLD_SIZE,
    gridRes: GRID_RES,
    heights: terrain.heights,
    regions: terrain.regions,
    splineTrail: terrain.splineTrail,
    splineBrook: terrain.splineBrook,
    region1: terrain.region1,
    region2: terrain.region2,
    region3: terrain.region3,
    grassSeed: WORLD_SEED,
    canopyShade
  });

  const gcBin = new BinaryCollector();
  const hfSlice = gcBin.append(terrain.heights, 4);
  const densSlice = gcBin.append(gcDensityRgba, 4);
  const terrAlbSlice = gcBin.append(terrainAlbedo512Rgba, 4);
  const liveRegSlice = gcBin.append(terrain.regions, 4);
  const liveTrailSlice = gcBin.append(terrain.splineTrail, 4);
  const liveBrookSlice = gcBin.append(terrain.splineBrook, 4);
  const liveShadeSlice = gcBin.append(canopyShade, 4);

  const gcMeshesOut = [];
  for (const gm of manifest.groundCoverMeshes) {
    const pos = new Float32Array(gcMeshBuf, gm.posOff, gm.posBytes / 4);
    const norm = new Float32Array(gcMeshBuf, gm.normOff, gm.normBytes / 4);
    const uv = new Float32Array(gcMeshBuf, gm.uvOff, gm.uvBytes / 4);
    const idx = new Uint32Array(gcMeshBuf, gm.idxOff, gm.idxBytes / 4);

    const posS = gcBin.append(pos, 4);
    const normS = gcBin.append(norm, 4);
    const uvS = gcBin.append(uv, 4);
    const idxS = gcBin.append(idx, 4);

    const meshKey = gm.id ?? gm.key;
    const meshName = gm.object ?? gm.name ?? meshKey;
    const texInfo = manifest.materials[gm.material];
    const texSize = meshKey.startsWith("fern") ? 512 : 256;
    const albRgba = await loadCombinedRgba(texInfo.baseColor, {
      alphaUri: texInfo.alpha ?? null,
      alphaInvert: Boolean(texInfo.alphaInvert),
      size: texSize,
      isSrgb: true,
      bleed: Boolean(texInfo.alpha)
    });
    const alphaCutoff = texInfo.alpha ? (meshKey.startsWith("fern") ? 0.28 : 0.34) : 0;
    const albMips = buildCoveragePreservingMipChainCpu(albRgba, texSize, texSize, alphaCutoff, 2.4);
    const albMipMeta = albMips.map((m) => {
      const s = gcBin.append(m.data, 4);
      return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
    });

    let normMipMeta = null;
    if (texInfo.normal) {
      const normRgba = await decodeRgbaResized(texInfo.normal, texSize, { isSrgb: false });
      const normMips = buildNormalMipChainCpu(normRgba, texSize, texSize);
      normMipMeta = normMips.map((m) => {
        const s = gcBin.append(m.data, 4);
        return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
      });
    }

    gcMeshesOut.push({
      key: meshKey,
      name: meshName,
      material: gm.material,
      alphaCutoff,
      vertexCount: pos.length / 3,
      indexCount: idx.length,
      posOffset: posS.offset,
      posBytes: posS.bytes,
      normOffset: normS.offset,
      normBytes: normS.bytes,
      uvOffset: uvS.offset,
      uvBytes: uvS.bytes,
      idxOffset: idxS.offset,
      idxBytes: idxS.bytes,
      albedoWidth: texSize,
      albedoHeight: texSize,
      albedoMips: albMipMeta,
      normalMips: normMipMeta
    });
  }

  // Append verdant CC0 broadleaf woodland herbs & dense meadow grass tufts
  for (const vm of verdant.groundCoverMeshes) {
    const { pos, norm, uv, idx } = vm.mesh;
    const posS = gcBin.append(pos, 4);
    const normS = gcBin.append(norm, 4);
    const uvS = gcBin.append(uv, 4);
    const idxS = gcBin.append(idx, 4);
    const texSize = 512;
    const albRgba = await loadCombinedRgba(vm.baseColor, {
      alphaUri: vm.alpha ?? null,
      size: texSize,
      isSrgb: true,
      bleed: Boolean(vm.alpha)
    });
    const albMips = buildCoveragePreservingMipChainCpu(albRgba, texSize, texSize, vm.alphaCutoff, 2.4);
    const albMipMeta = albMips.map((m) => {
      const s = gcBin.append(m.data, 4);
      return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
    });

    let normMipMeta = null;
    if (vm.normal) {
      const normRgba = await decodeRgbaResized(vm.normal, texSize, { isSrgb: false });
      const normMips = buildNormalMipChainCpu(normRgba, texSize, texSize);
      normMipMeta = normMips.map((m) => {
        const s = gcBin.append(m.data, 4);
        return { width: m.width, height: m.height, offset: s.offset, bytes: s.bytes };
      });
    }

    gcMeshesOut.push({
      key: vm.key,
      name: vm.name,
      material: vm.material,
      alphaCutoff: vm.alphaCutoff,
      vertexCount: pos.length / 3,
      indexCount: idx.length,
      posOffset: posS.offset,
      posBytes: posS.bytes,
      normOffset: normS.offset,
      normBytes: normS.bytes,
      uvOffset: uvS.offset,
      uvBytes: uvS.bytes,
      idxOffset: idxS.offset,
      idxBytes: idxS.bytes,
      albedoWidth: texSize,
      albedoHeight: texSize,
      albedoMips: albMipMeta,
      normalMips: normMipMeta
    });
  }

  const rawGcBin = Buffer.concat(gcBin.chunks);
  const gzGcBin = gzipSync(rawGcBin, { level: 6 });
  await atomicWrite(join(cookedDir, "ground-cover-baked.bin.gz"), gzGcBin);
  const gcBakedMeta = {
    schema: "eengine-procedural-ground-cover-v1",
    rawBytes: rawGcBin.byteLength,
    gzipBytes: gzGcBin.byteLength,
    sha256Raw: sha256(rawGcBin),
    terrain: {
      originX: WORLD_ORIGIN,
      originZ: WORLD_ORIGIN,
      sizeX: WORLD_SIZE,
      sizeZ: WORLD_SIZE,
      gridRes: GRID_RES,
      minHeight: terrain.minHeight,
      maxHeight: terrain.maxHeight,
      region1: terrain.region1,
      region2: terrain.region2,
      region3: terrain.region3,
      heightOffset: hfSlice.offset,
      heightBytes: hfSlice.bytes,
      densityWidth: GC_DENSITY_RES,
      densityHeight: GC_DENSITY_RES,
      densityOffset: densSlice.offset,
      densityBytes: densSlice.bytes,
      albedoWidth: 512,
      albedoHeight: 512,
      albedoOffset: terrAlbSlice.offset,
      albedoBytes: terrAlbSlice.bytes,
      liveRegionsOffset: liveRegSlice.offset,
      liveRegionsBytes: liveRegSlice.bytes,
      liveTrailOffset: liveTrailSlice.offset,
      liveTrailBytes: liveTrailSlice.bytes,
      liveBrookOffset: liveBrookSlice.offset,
      liveBrookBytes: liveBrookSlice.bytes,
      liveShadeOffset: liveShadeSlice.offset,
      liveShadeBytes: liveShadeSlice.bytes
    },
    meshes: gcMeshesOut
  };
  await atomicWrite(join(cookedDir, "ground-cover-baked.json"), JSON.stringify(gcBakedMeta, null, 2));

  // Build exact modelIndex -> CookedModelImpostorBinding map (lockstep union sphere + follower flag)
  const impostorByModel = {};
  for (const layer of bakedImpostorMeta.layers) {
    const boundsSphere = [layer.center[0], layer.center[1], layer.center[2], layer.radius];
    const trunkModelIdx = meshToModelIndex.get(layer.trunkMeshIdx);
    const canopyModelIdx = meshToModelIndex.get(layer.canopyMeshIdx);
    assert.ok(trunkModelIdx !== undefined && canopyModelIdx !== undefined);
    impostorByModel[trunkModelIdx] = { layer: layer.layerIndex, boundsSphere };
    impostorByModel[canopyModelIdx] = { layer: layer.layerIndex, boundsSphere, follower: true };
  }

  // Derive 5 guaranteed-clear deterministic camera viewpoints straight from the procedural splines & terrain!
  const sampleEye = (x, z, eyeH = 1.75) => [x, terrain.sampleSurface(x, z).y + eyeH, z];
  const tpA = trailSpline.sampleAtFraction(0.46);
  const tpAhead = trailSpline.sampleAtFraction(0.66);
  const tpBack = trailSpline.sampleAtFraction(0.58);
  const tpBackLook = trailSpline.sampleAtFraction(0.36);
  const tpBrook = brookSpline.sampleAtFraction(0.44);
  const tpBrookLook = brookSpline.sampleAtFraction(0.64);
  const ridgeEye = sampleEye(-64, -72, 24.5);
  const ridgeTarget = sampleEye(12, 18, 2.0);

  const viewpoints = [
    {
      id: "trail-hero",
      label: "1 · 林间步道 (Wicked 对标)",
      fov: 46,
      eye: sampleEye(tpA.x, tpA.z, 1.70),
      target: sampleEye(tpAhead.x, tpAhead.z, 2.25)
    },
    {
      id: "meadow-clearing",
      label: "2 · 阳光草甸林缘",
      fov: 45,
      eye: sampleEye(meadowClearingPt.x - tpA.tx * 5.0, meadowClearingPt.z - tpA.tz * 5.0, 1.95),
      target: sampleEye(meadowClearingPt.x + tpA.tx * 16.0, meadowClearingPt.z + tpA.tz * 16.0, 2.6)
    },
    {
      id: "brook-crossing",
      label: "3 · 溪畔苔岩林影",
      fov: 44,
      eye: sampleEye(tpBrook.x + tpBrook.tz * 5.2, tpBrook.z - tpBrook.tx * 5.2, 1.85),
      target: sampleEye(tpBrookLook.x, tpBrookLook.z, 0.45)
    },
    {
      id: "ridge-overlook",
      label: "4 · 岭上全景 (万树 Impostor)",
      fov: 45,
      eye: ridgeEye,
      target: ridgeTarget
    },
    {
      id: "canopy-backlight",
      label: "5 · 林荫逆光与风影",
      fov: 44,
      eye: sampleEye(tpBack.x, tpBack.z, 1.72),
      target: sampleEye(tpBackLook.x, tpBackLook.z, 3.2)
    }
  ];

  const forestMeta = {
    schema: "eengine-procedural-forest-offline-v1",
    seed: WORLD_SEED,
    upstream: {
      name: "WickedEngine",
      license: "MIT",
      repo: "https://github.com/turanszkij/WickedEngine",
      commit: "6c5d0e61f1e4ad7ecd4fe0d7ce9927e1c4e8cc71"
    },
    releaseId: verifiedRelease.root.releaseId,
    glbSha256: glbHash,
    foliageMaterialIndices,
    firMaterialIndices,
    terrainMaterialIndices,
    impostorByModel,
    terrainDetailMeans: {
      meadow: terrainDetailLayers.meadow.linearMean,
      forest: terrainDetailLayers.forest.linearMean,
      trail: terrainDetailLayers.trail.linearMean
    },
    viewpoints,
    stats: {
      worldSizeMeters: WORLD_SIZE,
      terrainGridRes: GRID_RES,
      models: sceneProduct.models.length,
      placements: sceneProduct.placements,
      propsByKind: countByKind,
      impostorSpecies: bakedImpostorMeta.layers.length,
      groundCoverMeshes: gcMeshesOut.length,
      totalUniqueTriangles: Math.round(totalUniqueTriangles)
    }
  };
  await atomicWrite(join(cookedDir, "forest-offline-meta.json"), JSON.stringify(forestMeta, null, 2));

  console.log(
    `[prepare:procedural-forest] ALL DONE in ${((performance.now() - tAll) / 1000).toFixed(1)}s -> ${cookedDir}\n` +
      `  releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., seed=${WORLD_SEED}, ` +
      `models=${sceneProduct.models.length}, placements=${sceneProduct.placements}, ` +
      `impostors=${bakedImpostorMeta.layers.length} (${(bakedImpostorMeta.gzipBytes / (1024 * 1024)).toFixed(2)} MiB gz), ` +
      `gc=${(gzGcBin.byteLength / (1024 * 1024)).toFixed(2)} MiB gz`
  );
}

main().catch((err) => {
  console.error("[prepare:procedural-forest] FAILED:", err);
  process.exit(1);
});
