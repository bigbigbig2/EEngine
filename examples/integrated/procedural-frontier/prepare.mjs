#!/usr/bin/env node
/**
 * 5-Stage Offline AAA World Generator & Asset Cooker for Procedural Frontier
 * (`examples/integrated/procedural-frontier/` — Scheme A + Scheme B Hybrid Benchmark).
 *
 * Usage:
 *   npm --prefix examples run prepare:procedural-frontier
 *   node examples/integrated/procedural-frontier/prepare.mjs --skip-blender --skip-scene-cook
 *   node examples/integrated/procedural-frontier/prepare.mjs --skip-impostors
 *
 * Pipeline:
 *   Stage 0: Ensure curated Poly Haven CC0 photogrammetry pack is cached in `.local/assets/procedural-frontier-src/`.
 *   Stage 1: Generate deterministic 220m x 220m alpine valley terrain + 4K macro albedo + 512px splat map +
 *            edge-bled RGBA alpha-baked foliage/fence PNGs + ecological scatter plan.
 *   Stage 2: Run headless Blender 5.2 (`assemble-frontier.py`) to build the complete 2-story brick/steel
 *            research outpost, gantry crane, watchtower, chainlink perimeter, power grid, cliffs, boulders,
 *            and island-optimized photogrammetry fir forest (`frontier-scene-raw.glb` + impostor/GC binaries).
 *   Stage 3: Patch glTF foliage Castano coverage flags & alpha modes -> run native EEngine offline cook
 *            (`OEGPACK V5` + Resident BC7/BC5 + 4K SVT `main_terrain`) -> publish & verify AssetRelease.
 *   Stage 4: Headless Chrome WebGPU bake of 6 photogrammetry whole-tree `8x8 @ 128px` 64-ray AO + 16³
 *            volume Octahedral Impostors (`impostors-atlas.bin.gz` + `impostors-meta.json`).
 *   Stage 5: Pack Channel-B `ground-cover-baked.bin.gz` (257x257 heightfield, 512x512 4-channel density
 *            mask strictly excluding apron & road, root albedo, live rescatter fields, and 8 real scanned
 *            Poly Haven 3D PBR understory meshes with Castano mip chains) + `frontier-offline-meta.json`.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

// Auto-bind staged native tools dir on Windows so cookOfflineScene avoids Low-integrity repo ACLs
const stagedNativeDir = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, "EEngine", "native-tools")
  : null;
if (!process.env.EENGINE_NATIVE_TOOL_DIR && stagedNativeDir && existsSync(stagedNativeDir)) {
  process.env.EENGINE_NATIVE_TOOL_DIR = stagedNativeDir;
}
// Tier-1 Extreme Lossless AAA: use EEngine's native `extreme` (q=50 10-bit 4:4:4 AVIF) anchor by default
if (!process.env.EENGINE_IMAGE_QUALITY) {
  process.env.EENGINE_IMAGE_QUALITY = "extreme";
}

import { cookOfflineScene } from "../../../engine/tools/cook-offline-scene.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";
import { fetchAllPolyHavenAssets } from "./fetch-assets.mjs";
import {
  DEFAULT_SEED,
  GRID_RES,
  HERO_VIEWPOINTS,
  PAD_Y,
  UTILITY_POLE_SPOTS,
  WORLD_ORIGIN,
  WORLD_SIZE,
  computeFrontierGroundCoverDensityRgba,
  generateFrontierScatterPlan,
  generateFrontierTerrainField
} from "./frontier-world.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const srcRoot = resolve(root, ".local/assets/procedural-frontier-src");
const workDir = resolve(root, ".local/assets/.cook-procedural-frontier");
const prepTexDir = join(workDir, "prepared-textures");
const cookOutDir = join(workDir, "release-out");
const cookedDir = process.env.PROCEDURAL_FRONTIER_COOKED_DIR
  ? resolve(process.env.PROCEDURAL_FRONTIER_COOKED_DIR)
  : resolve(root, ".local/assets/procedural-frontier-cooked");

const BLENDER_BIN = process.env.BLENDER_BIN ?? "D:\\blender\\blender.exe";

const cliArgs = process.argv.slice(2);
const flags = new Set(cliArgs.filter((a) => !a.includes("=")));
const seedArg = cliArgs.find((a) => a.startsWith("--seed="));
const WORLD_SEED = seedArg ? Math.trunc(Number(seedArg.slice("--seed=".length))) || DEFAULT_SEED : DEFAULT_SEED;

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

function runSubprocess(exe, args, cwd = root) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(exe, args, { cwd, stdio: "inherit" });
    child.on("error", rejectP);
    child.on("exit", (code) => {
      if (code === 0) resolveP();
      else rejectP(new Error(`${exe} exited with code ${code}`));
    });
  });
}

async function dirSizeBytes(dir) {
  let total = 0;
  async function walk(cur) {
    if (!existsSync(cur)) return;
    const entries = await readdir(cur, { withFileTypes: true });
    for (const e of entries) {
      const p = join(cur, e.name);
      if (e.isDirectory()) await walk(p);
      else total += (await stat(p)).size;
    }
  }
  await walk(dir);
  return total;
}

class BinaryCollector {
  constructor() {
    this.chunks = [];
    this.byteLength = 0;
  }
  append(viewOrBuf, align = 4) {
    const pad = (align - (this.byteLength % align)) % align;
    if (pad > 0) {
      this.chunks.push(Buffer.alloc(pad));
      this.byteLength += pad;
    }
    const buf = Buffer.isBuffer(viewOrBuf)
      ? viewOrBuf
      : Buffer.from(viewOrBuf.buffer, viewOrBuf.byteOffset, viewOrBuf.byteLength);
    const offset = this.byteLength;
    this.chunks.push(buf);
    this.byteLength += buf.byteLength;
    return { offset, bytes: buf.byteLength };
  }
}

// ---------------------------------------------------------------------------
// Image Processing Helpers (Alpha bleed, Castano coverage mips, Normal mips)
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

async function decodeRgbaResized(filePath, size, isSrgb = true) {
  let pipe = sharp(filePath).ensureAlpha();
  if (size) {
    pipe = pipe.resize(size, size, {
      fit: "fill",
      kernel: isSrgb ? sharp.kernel.lanczos3 : sharp.kernel.mitchell
    });
  }
  const { data } = await pipe.raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function compositeRgbaAlphaPng(diffPath, alphaPath, outPath, size = 1024) {
  const rgba = await decodeRgbaResized(diffPath, size, true);
  if (alphaPath && existsSync(alphaPath)) {
    const aRgba = await decodeRgbaResized(alphaPath, size, false);
    let aMin = 255, aMax = 0;
    for (let i = 3; i < aRgba.length; i += 4) {
      if (aRgba[i] < aMin) aMin = aRgba[i];
      if (aRgba[i] > aMax) aMax = aRgba[i];
    }
    const useAlphaCh = aMax - aMin > 20;
    for (let i = 0; i < size * size; i++) {
      rgba[i * 4 + 3] = useAlphaCh ? aRgba[i * 4 + 3] : aRgba[i * 4];
    }
  }
  const bled = bleedRgbaOverAlpha(rgba, size, size, 14, 12);
  const png = await sharp(Buffer.from(bled.buffer, bled.byteOffset, bled.byteLength), {
    raw: { width: size, height: size, channels: 4 }
  })
    .png({ compressionLevel: 6 })
    .toBuffer();
  await atomicWrite(outPath, png);
  return outPath;
}

function srgbToLinear(u8) {
  const c = u8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgbU8(lin) {
  const c = Math.max(0, Math.min(1, lin));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
}

async function computeLinearMeanRgb(filePath) {
  const rgba = await decodeRgbaResized(filePath, 256, true);
  let r = 0, g = 0, b = 0;
  const n = 256 * 256;
  for (let i = 0; i < n; i++) {
    r += srgbToLinear(rgba[i * 4]);
    g += srgbToLinear(rgba[i * 4 + 1]);
    b += srgbToLinear(rgba[i * 4 + 2]);
  }
  return [+(r / n).toFixed(4), +(g / n).toFixed(4), +(b / n).toFixed(4)];
}

function buildCoveragePreservingMipChainCpu(rgba, width, height, alphaCutoff = 0.34, maxAlphaBoost = 2.4) {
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
      const boost = 0.5 * (lo + hi);
      for (let i = 3; i < next.length; i += 4) next[i] = Math.min(255, Math.round(next[i] * boost));
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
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
        let nx = 0, ny = 0, nz = 0;
        for (const [sx, sy] of [[sx0, sy0], [sx1, sy0], [sx0, sy1], [sx1, sy1]]) {
          const o = (sy * prevW + sx) * 4;
          nx += prev[o] / 127.5 - 1;
          ny += prev[o + 1] / 127.5 - 1;
          nz += prev[o + 2] / 127.5 - 1;
        }
        const len = Math.max(1e-5, Math.hypot(nx, ny, nz));
        const dst = (y * nextW + x) * 4;
        next[dst] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
        next[dst + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
        next[dst + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
        next[dst + 3] = 255;
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

// Canonical SpeedTree & woodland foliage PBR material classifier (1:1 parity across glTF, Impostor baker & runtime!)
function resolveFoliageMaterialSpec(matName) {
  const low = (matName ?? "").toLowerCase();
  const isLeafOrCard = low.includes("leaf") || low.includes("leaves") || low.includes("cards");
  const isFlower = low.includes("flower");
  if (low.startsWith("st_white_oak_") && isLeafOrCard) {
    return {
      alphaCutoff: 0.34,
      baseColorFactor: [0.84, 0.90, 0.82, 1.0],
      roughnessFactor: 0.58,
      sssColor: [0.30, 0.56, 0.12],
      sssWeight: 0.44,
      windStrength: 0.44,
      windFlutter: 0.36
    };
  }
  if (low.startsWith("st_european_linden_") && isLeafOrCard) {
    return {
      alphaCutoff: 0.34,
      baseColorFactor: [0.60, 0.70, 0.58, 1.0],
      roughnessFactor: 0.58,
      sssColor: [0.32, 0.56, 0.12],
      sssWeight: 0.44,
      windStrength: 0.46,
      windFlutter: 0.38
    };
  }
  if (low.startsWith("st_red_maple_") && isLeafOrCard) {
    return {
      alphaCutoff: 0.34,
      baseColorFactor: [0.62, 0.72, 0.58, 1.0],
      roughnessFactor: 0.58,
      sssColor: [0.30, 0.56, 0.12],
      sssWeight: 0.44,
      windStrength: 0.48,
      windFlutter: 0.40
    };
  }
  if (low.startsWith("st_japanese_maple_") && isLeafOrCard) {
    return {
      alphaCutoff: 0.34,
      baseColorFactor: [0.92, 0.68, 0.56, 1.0],
      roughnessFactor: 0.54,
      sssColor: [0.62, 0.28, 0.12],
      sssWeight: 0.48,
      windStrength: 0.42,
      windFlutter: 0.38
    };
  }
  if (low.startsWith("st_azalea_") && isFlower) {
    return {
      alphaCutoff: 0.32,
      baseColorFactor: [1.0, 0.96, 0.98, 1.0],
      roughnessFactor: 0.66,
      sssColor: [0.92, 0.42, 0.55],
      sssWeight: 0.52,
      windStrength: 0.24,
      windFlutter: 0.32
    };
  }
  if (low.startsWith("st_azalea_") && isLeafOrCard) {
    return {
      alphaCutoff: 0.32,
      baseColorFactor: [0.94, 0.98, 0.92, 1.0],
      roughnessFactor: 0.52,
      sssColor: [0.30, 0.58, 0.12],
      sssWeight: 0.44,
      windStrength: 0.24,
      windFlutter: 0.30
    };
  }
  if (low.includes("shrub_02")) {
    return {
      alphaCutoff: 0.30,
      baseColorFactor: [0.76, 0.86, 0.66, 1.0],
      roughnessFactor: 0.68,
      sssColor: [0.32, 0.58, 0.14],
      sssWeight: 0.42,
      windStrength: 0.26,
      windFlutter: 0.28
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// GLB Patcher + Resident Texture Normalizer (stamps alphaMode, Castano foliage
// extras, strips KHR_materials_transmission, and caps non-SVT textures to 1K 8-bit)
// ---------------------------------------------------------------------------
async function patchGlbMaterials(rawGlbBuf) {
  const magic = rawGlbBuf.readUInt32LE(0);
  assert.equal(magic, 0x46546c67, "Invalid GLB magic");
  const jsonLen = rawGlbBuf.readUInt32LE(12);
  const jsonType = rawGlbBuf.readUInt32LE(16);
  assert.equal(jsonType, 0x4e4f534a, "Expected JSON chunk");
  const doc = JSON.parse(rawGlbBuf.subarray(20, 20 + jsonLen).toString("utf8"));
  const binChunkStart = 20 + jsonLen;
  const binLen = rawGlbBuf.readUInt32LE(binChunkStart);
  const origBinData = rawGlbBuf.subarray(binChunkStart + 8, binChunkStart + 8 + binLen);

  const patchedInfo = {
    foliageNames: [],
    fenceNames: [],
    glassNames: []
  };

  // Strip transmission/volume (unsupported offline) AND specular/ior (unifies shader permutations & slashes cold startup!)
  const STRIP_EXTENSIONS = new Set([
    "KHR_materials_transmission",
    "KHR_materials_volume",
    "KHR_materials_specular",
    "KHR_materials_ior"
  ]);
  if (Array.isArray(doc.extensionsUsed)) {
    doc.extensionsUsed = doc.extensionsUsed.filter((e) => !STRIP_EXTENSIONS.has(e));
  }
  if (Array.isArray(doc.extensionsRequired)) {
    doc.extensionsRequired = doc.extensionsRequired.filter((e) => !STRIP_EXTENSIONS.has(e));
  }

  // 1. Canonicalize material flags & collapse 6 BLEND glass variants down to 1 shared window glass
  for (const mat of doc.materials ?? []) {
    if (mat.extensions) {
      for (const ext of STRIP_EXTENSIONS) delete mat.extensions[ext];
      if (Object.keys(mat.extensions).length === 0) delete mat.extensions;
    }
    const low = (mat.name ?? "").toLowerCase();
    const foliageSpec = resolveFoliageMaterialSpec(mat.name);
    const isChainlink = low.includes("modular_chainlink_fence_wire");
    const hasEmissive = Array.isArray(mat.emissiveFactor) && mat.emissiveFactor.some((v) => v > 0.05);
    // Only the shared architectural factory window glazing uses BLEND OIT; tiny equipment meter covers stay OPAQUE!
    const isWindowGlass = !hasEmissive && low.includes("modular_factory_facade_windows_glass");

    if (foliageSpec) {
      mat.alphaMode = "MASK";
      mat.alphaCutoff = foliageSpec.alphaCutoff;
      mat.doubleSided = true;
      mat.pbrMetallicRoughness = mat.pbrMetallicRoughness ?? {};
      // Exact 1:1 parity with Stage 4 Impostor baker & live main.ts!
      mat.pbrMetallicRoughness.baseColorFactor = foliageSpec.baseColorFactor;
      mat.pbrMetallicRoughness.roughnessFactor = foliageSpec.roughnessFactor;
      mat.pbrMetallicRoughness.metallicFactor = 0.0;
      mat.extras = {
        ...(mat.extras ?? {}),
        eengineFoliage: {
          preserveCoverage: true,
          translucencyWeight: foliageSpec.sssWeight
        }
      };
      patchedInfo.foliageNames.push(mat.name);
    } else if (isChainlink) {
      // Crisp galvanized steel diamond wire without mip-boost blotches!
      mat.alphaMode = "MASK";
      mat.alphaCutoff = 0.48;
      mat.doubleSided = true;
      mat.pbrMetallicRoughness = mat.pbrMetallicRoughness ?? {};
      mat.pbrMetallicRoughness.baseColorFactor = [0.66, 0.68, 0.70, 1.0];
      mat.pbrMetallicRoughness.metallicFactor = 0.68;
      mat.pbrMetallicRoughness.roughnessFactor = 0.45;
      patchedInfo.fenceNames.push(mat.name);
    } else if (isWindowGlass) {
      mat.alphaMode = "BLEND";
      mat.doubleSided = true;
      if (mat.pbrMetallicRoughness) {
        mat.pbrMetallicRoughness.roughnessFactor = Math.min(0.08, mat.pbrMetallicRoughness.roughnessFactor ?? 0.05);
      }
      patchedInfo.glassNames.push(mat.name);
    } else {
      mat.alphaMode = "OPAQUE";
      const needsTwoSided =
        low === "main_terrain" || low.includes("covered_car") || low.includes("crate_cloth");
      mat.doubleSided = needsTwoSided;
    }
  }

  // 2. Unify all glTF samplers into 1 canonical repeat trilinear sampler so Uber-PBR residentSamplers === 1 (<= 3)!
  doc.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
  for (const tex of doc.textures ?? []) {
    tex.sampler = 0;
  }

  // 3. Classify every image by semantic role & screen-coverage tier (1024 / 512 / 256 power-of-two only -> <= 3 banks!)
  const HERO_RE =
    /modular_factory_facade|outpost_asphalt|outpost_concrete|outpost_corrugated|terrain_detail|st_white_oak|st_european_linden|st_japanese_maple|st_red_maple|st_azalea|coastal_cliff|rock_face|rock_moss|boulder_01|chainlink_wire/i;
  const HERO_NORMAL_1K_RE =
    /modular_factory_facade|outpost_asphalt|terrain_detail|rock_moss|boulder_01|st_(white_oak|european_linden|japanese_maple|red_maple|azalea).*(leaf|leaves|cards|flower)/i;
  const MEDIUM_RE =
    /outpost_steel|outpost_metal_grate|covered_car|overhead_crane|fire_escape|portable_generator|compressor|shrub_02|dead_tree|tree_stump|root_cluster|barrier|electricity_poles/i;

  const imgTargetDim = new Map();
  const imgIsLinear = new Map();
  const imgHasAlpha = new Map();
  const texToImg = (texInfo) => {
    if (texInfo?.index === undefined) return -1;
    const t = doc.textures?.[texInfo.index];
    return t?.source !== undefined ? t.source : -1;
  };
  const registerImgUsage = (imgIdx, dim, isLinear, hasAlpha = false) => {
    if (imgIdx < 0) return;
    const prev = imgTargetDim.get(imgIdx) ?? 0;
    if (dim > prev) imgTargetDim.set(imgIdx, dim);
    if (isLinear) imgIsLinear.set(imgIdx, true);
    if (hasAlpha) imgHasAlpha.set(imgIdx, true);
  };

  for (const mat of doc.materials ?? []) {
    const name = mat.name ?? "";
    const low = name.toLowerCase();
    const pbr = mat.pbrMetallicRoughness ?? {};
    const bcIdx = texToImg(pbr.baseColorTexture);
    const mrIdx = texToImg(pbr.metallicRoughnessTexture);
    const nmIdx = texToImg(mat.normalTexture);
    const ocIdx = texToImg(mat.occlusionTexture);
    const emIdx = texToImg(mat.emissiveTexture);
    const isMasked = mat.alphaMode === "MASK";

    if (low === "main_terrain") {
      registerImgUsage(bcIdx, 512, false, false);
      registerImgUsage(mrIdx, 256, true, false);
      registerImgUsage(ocIdx, 256, true, false);
      continue;
    }
    const isHero = HERO_RE.test(name);
    const isHeroNorm1k = HERO_NORMAL_1K_RE.test(name);
    const isMed = !isHero && MEDIUM_RE.test(name);

    const diffDim = isHero ? 1024 : isMed ? 512 : 256;
    const normDim = isHeroNorm1k ? 1024 : isHero || isMed ? 512 : 256;
    const armDim = isHero ? 512 : 256;

    registerImgUsage(bcIdx, diffDim, false, isMasked);
    registerImgUsage(nmIdx, normDim, true, false);
    registerImgUsage(mrIdx, armDim, true, false);
    registerImgUsage(ocIdx, armDim, true, false);
    registerImgUsage(emIdx, 256, false, false);
  }

  // 4. Resize every image to its exact Tier-1 power-of-two target and deduplicate identical buffers by SHA-256!
  const bvToImgIdx = new Map();
  (doc.images ?? []).forEach((img, idx) => {
    if (img.bufferView !== undefined) bvToImgIdx.set(img.bufferView, idx);
  });

  const newCollector = new BinaryCollector();
  const newBufferViews = [];
  const oldBvToNewBv = new Map();
  const oldImgToNewImg = new Map();
  const dedupImages = [];
  const hashToDedupImg = new Map();
  let resizedCount = 0;
  let dedupedCount = 0;

  // First copy all non-image bufferViews (geometry accessors) unchanged
  for (let i = 0; i < (doc.bufferViews ?? []).length; i++) {
    if (bvToImgIdx.has(i)) continue;
    const bv = doc.bufferViews[i];
    const start = bv.byteOffset ?? 0;
    const slice = origBinData.subarray(start, start + bv.byteLength);
    const s = newCollector.append(slice, 4);
    oldBvToNewBv.set(i, newBufferViews.length);
    newBufferViews.push({ ...bv, byteOffset: s.offset, byteLength: s.bytes });
  }

  // Next resize + deduplicate all images in parallel batches
  const origImages = doc.images ?? [];
  const processedImages = await Promise.all(
    origImages.map(async (imgObj, imgIdx) => {
      const bv = doc.bufferViews[imgObj.bufferView];
      const start = bv.byteOffset ?? 0;
      const slice = origBinData.subarray(start, start + bv.byteLength);
      const imgName = (imgObj.name ?? "").toLowerCase();
      const targetDim = imgTargetDim.get(imgIdx) ?? 256;
      const isLinear = imgIsLinear.get(imgIdx) ?? /nor|arm|rough|ao|splat|metal/.test(imgName);
      const needsAlpha = imgHasAlpha.get(imgIdx) ?? imgName.includes("rgba");

      const meta = await sharp(slice).metadata();
      const maxDim = Math.max(meta.width ?? 0, meta.height ?? 0);
      const is16Bit = meta.depth === "ushort";
      const tgt = Math.min(targetDim, maxDim >= 1024 ? 1024 : maxDim >= 512 ? 512 : 256);

      let outBuf = slice;
      let outMime = imgObj.mimeType ?? "image/png";
      let didResize = false;

      if (maxDim !== tgt || (meta.width !== meta.height) || is16Bit) {
        let pipe = sharp(slice).resize(tgt, tgt, {
          fit: "fill",
          kernel: isLinear ? sharp.kernel.mitchell : sharp.kernel.lanczos3
        });
        if (needsAlpha || meta.hasAlpha || isLinear) {
          outBuf = await pipe.png({ compressionLevel: 6, bitdepth: 8 }).toBuffer();
          outMime = "image/png";
        } else {
          outBuf = await pipe.jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();
          outMime = "image/jpeg";
        }
        didResize = true;
      }
      return { imgIdx, imgObj, outBuf, outMime, hash: sha256(outBuf), didResize };
    })
  );

  for (const item of processedImages) {
    if (item.didResize) resizedCount++;
    const existingIdx = hashToDedupImg.get(item.hash);
    if (existingIdx !== undefined) {
      oldImgToNewImg.set(item.imgIdx, existingIdx);
      dedupedCount++;
      continue;
    }
    const s = newCollector.append(item.outBuf, 4);
    const newBvIdx = newBufferViews.length;
    newBufferViews.push({ buffer: 0, byteOffset: s.offset, byteLength: s.bytes });
    const newImgIdx = dedupImages.length;
    dedupImages.push({
      ...item.imgObj,
      mimeType: item.outMime,
      bufferView: newBvIdx
    });
    hashToDedupImg.set(item.hash, newImgIdx);
    oldImgToNewImg.set(item.imgIdx, newImgIdx);
  }

  // Remap accessor bufferView indices and texture image indices
  for (const acc of doc.accessors ?? []) {
    if (acc.bufferView !== undefined) {
      acc.bufferView = oldBvToNewBv.get(acc.bufferView);
    }
    if (acc.sparse?.indices?.bufferView !== undefined) {
      acc.sparse.indices.bufferView = oldBvToNewBv.get(acc.sparse.indices.bufferView);
    }
    if (acc.sparse?.values?.bufferView !== undefined) {
      acc.sparse.values.bufferView = oldBvToNewBv.get(acc.sparse.values.bufferView);
    }
  }
  for (const tex of doc.textures ?? []) {
    if (tex.source !== undefined) {
      tex.source = oldImgToNewImg.get(tex.source);
    }
  }
  doc.images = dedupImages;
  doc.bufferViews = newBufferViews;
  doc.buffers = [{ byteLength: newCollector.byteLength }];
  const binData = Buffer.concat(newCollector.chunks);

  // Re-pack GLB cleanly with 4-byte padded JSON chunk
  let jsonBytes = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPad > 0) jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (binData.length % 4)) % 4;
  const binPadded = binPad > 0 ? Buffer.concat([binData, Buffer.alloc(binPad, 0)]) : binData;

  const totalLen = 12 + 8 + jsonBytes.length + 8 + binPadded.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);

  const jHdr = Buffer.alloc(8);
  jHdr.writeUInt32LE(jsonBytes.length, 0);
  jHdr.writeUInt32LE(0x4e4f534a, 4);

  const bHdr = Buffer.alloc(8);
  bHdr.writeUInt32LE(binPadded.length, 0);
  bHdr.writeUInt32LE(0x004e4942, 4);

  return {
    doc,
    patchedInfo: { ...patchedInfo, resizedCount, dedupedCount, uniqueImages: dedupImages.length },
    glbBytes: Buffer.concat([header, jHdr, jsonBytes, bHdr, binPadded])
  };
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

// ===========================================================================
// MAIN 5-STAGE PIPELINE
// ===========================================================================
async function main() {
  const tAll = performance.now();
  await mkdir(workDir, { recursive: true });
  await mkdir(prepTexDir, { recursive: true });
  await mkdir(cookedDir, { recursive: true });

  // -------------------------------------------------------------------------
  // STAGE 0: Ensure Poly Haven CC0 photogrammetry sources are present
  // -------------------------------------------------------------------------
  const manifestPath = join(srcRoot, "polyhaven-manifest.json");
  let manifest;
  if (!existsSync(manifestPath)) {
    manifest = await fetchAllPolyHavenAssets();
  } else {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  }
  const rawSourceBytes = await dirSizeBytes(srcRoot);

  // -------------------------------------------------------------------------
  // STAGE 1: Terrain field, 4K macro albedo, 512px splat map & RGBA alpha PNGs
  // -------------------------------------------------------------------------
  const tStage1 = performance.now();
  console.log(`[prepare:procedural-frontier] Stage 1: Synthesizing 220m alpine terrain (seed=${WORLD_SEED}) & alpha-baked PNGs...`);
  const terrain = generateFrontierTerrainField(WORLD_SEED);
  const scatter = generateFrontierScatterPlan(terrain, WORLD_SEED);

  const heightsBinPath = join(workDir, "terrain-heights.f32");
  await atomicWrite(heightsBinPath, Buffer.from(terrain.heights.buffer, terrain.heights.byteOffset, terrain.heights.byteLength));

  // Synthesize 2K/4K macro terrain albedo + 512px root albedo + 512px splat map from real Poly Haven 2K terrain textures!
  const tTex = manifest.textures;
  const [meadowTile, forestTile, gravelTile, rockTile, meadowMean, forestMean, trailMean] = await Promise.all([
    decodeRgbaResized(tTex.aerial_grass_rock.maps.diffuse, 512, true),
    decodeRgbaResized(tTex.forest_ground_04.maps.diffuse, 512, true),
    decodeRgbaResized(tTex.bicolour_gravel.maps.diffuse, 512, true),
    decodeRgbaResized(tTex.dark_rock.maps.diffuse, 512, true),
    computeLinearMeanRgb(tTex.aerial_grass_rock.maps.diffuse),
    computeLinearMeanRgb(tTex.forest_ground_04.maps.diffuse),
    computeLinearMeanRgb(tTex.bicolour_gravel.maps.diffuse)
  ]);

  const MACRO_RES = 512; // Resident 512x512 macro biome modulation + 52x-64x 1K detail splat = zero SVT overhead!
  const macroRgba = new Uint8Array(MACRO_RES * MACRO_RES * 4);
  const SPLAT_RES = 256;
  const splatRgba = new Uint8Array(SPLAT_RES * SPLAT_RES * 4);
  const rootAlbRgba = new Uint8Array(SPLAT_RES * SPLAT_RES * 4);

  const sampleRegions = (vx, vz) => {
    const fx = Math.max(0, Math.min(GRID_RES - 1.0001, vx * (GRID_RES - 1)));
    const fz = Math.max(0, Math.min(GRID_RES - 1.0001, vz * (GRID_RES - 1)));
    const ix = Math.floor(fx), iz = Math.floor(fz);
    const tx = fx - ix, tz = fz - iz;
    const o00 = (iz * GRID_RES + ix) * 4;
    const o10 = o00 + 4;
    const o01 = o00 + GRID_RES * 4;
    const o11 = o01 + 4;
    const ch = (c) =>
      ((terrain.regions[o00 + c] * (1 - tx) + terrain.regions[o10 + c] * tx) * (1 - tz) +
        (terrain.regions[o01 + c] * (1 - tx) + terrain.regions[o11 + c] * tx) * tz) /
      255;
    return [ch(0), ch(1), ch(2), ch(3)]; // gravel, forest, rock, meadow
  };

  // Bake soft broadleaf SpeedTree canopy ambient-occlusion shadows directly into the woodland floor!
  const canopyShadow = new Float32Array(MACRO_RES * MACRO_RES);
  canopyShadow.fill(1.0);
  const TREE_AO_RADII = {
    st_white_oak: 6.4,
    st_european_linden: 4.6,
    st_red_maple: 3.8,
    st_japanese_maple: 3.4
  };
  for (const tr of scatter.trees) {
    const cx = ((tr.x - WORLD_ORIGIN) / WORLD_SIZE) * MACRO_RES;
    const cz = ((tr.z - WORLD_ORIGIN) / WORLD_SIZE) * MACRO_RES;
    const radM = (TREE_AO_RADII[tr.proto] ?? (tr.isTall ? 4.8 : 3.4)) * tr.scale;
    const radPx = (radM / WORLD_SIZE) * MACRO_RES;
    const x0 = Math.max(0, Math.floor(cx - radPx));
    const x1 = Math.min(MACRO_RES - 1, Math.ceil(cx + radPx));
    const z0 = Math.max(0, Math.floor(cz - radPx));
    const z1 = Math.min(MACRO_RES - 1, Math.ceil(cz + radPx));
    const strength = tr.proto === "st_white_oak" ? 0.38 : 0.32;
    for (let pz = z0; pz <= z1; pz++) {
      const dz = (pz + 0.5 - cz) / radPx;
      for (let px = x0; px <= x1; px++) {
        const dx = (px + 0.5 - cx) / radPx;
        const d2 = dx * dx + dz * dz;
        if (d2 >= 1.0) continue;
        const falloff = (1.0 - d2) * (1.0 - d2);
        const idx = pz * MACRO_RES + px;
        canopyShadow[idx] *= 1.0 - strength * falloff;
      }
    }
  }

  for (let y = 0; y < MACRO_RES; y++) {
    const vz = (y + 0.5) / MACRO_RES;
    const ty = ((y * 3) & 511) * 512;
    for (let x = 0; x < MACRO_RES; x++) {
      const vx = (x + 0.5) / MACRO_RES;
      const [wG, wF, wR, wM] = sampleRegions(vx, vz);
      const tIdx = (ty + ((x * 3) & 511)) * 4;
      // Ground-truth Pacific Northwest damp pine-needle humus + mossy turf + dark basalt gravel/cliff
      // (eliminates washed-out yellow desert-sand hillside tone!).
      const fR = srgbToLinear(forestTile[tIdx]) * 0.58;
      const fG = srgbToLinear(forestTile[tIdx + 1]) * 0.64;
      const fB = srgbToLinear(forestTile[tIdx + 2]) * 0.50;
      const mR = srgbToLinear(meadowTile[tIdx]) * 0.56;
      const mG = srgbToLinear(meadowTile[tIdx + 1]) * 0.78;
      const mB = srgbToLinear(meadowTile[tIdx + 2]) * 0.52;
      const gR = srgbToLinear(gravelTile[tIdx]) * 0.76;
      const gG = srgbToLinear(gravelTile[tIdx + 1]) * 0.76;
      const gB = srgbToLinear(gravelTile[tIdx + 2]) * 0.74;
      const rR = srgbToLinear(rockTile[tIdx]) * 0.72;
      const rG = srgbToLinear(rockTile[tIdx + 1]) * 0.74;
      const rB = srgbToLinear(rockTile[tIdx + 2]) * 0.78;

      const r = gR * wG + fR * wF + rR * wR + mR * wM;
      const g = gG * wG + fG * wF + rG * wR + mG * wM;
      const b = gB * wG + fB * wF + rB * wR + mB * wM;

      // Combine natural canopy ground-shadow AO + organic macro forest-floor tonal breakup
      const treeAo = Math.max(0.46, canopyShadow[y * MACRO_RES + x]);
      const macroVar = 0.88 + 0.14 * Math.sin(vx * 19.0 + vz * 11.0) * Math.cos(vz * 17.0 - vx * 9.0);
      const shade = treeAo * macroVar;
      const o = (y * MACRO_RES + x) * 4;
      macroRgba[o] = linearToSrgbU8(r * shade);
      macroRgba[o + 1] = linearToSrgbU8(g * shade);
      macroRgba[o + 2] = linearToSrgbU8(b * shade);
      macroRgba[o + 3] = 255;
    }
  }

  for (let y = 0; y < SPLAT_RES; y++) {
    const vz = (y + 0.5) / SPLAT_RES;
    const my = Math.min(MACRO_RES - 1, Math.floor(vz * MACRO_RES));
    for (let x = 0; x < SPLAT_RES; x++) {
      const vx = (x + 0.5) / SPLAT_RES;
      const mx = Math.min(MACRO_RES - 1, Math.floor(vx * MACRO_RES));
      const [wG, wF, wR] = sampleRegions(vx, vz);
      const o = (y * SPLAT_RES + x) * 4;
      // Splat texture stored in ORM (R=trail/gravel, G=forest/rock, B=rock) -> 1-R-G = meadow turf!
      splatRgba[o] = Math.round(Math.min(1, wG) * 255);
      splatRgba[o + 1] = Math.round(Math.min(1, wF + wR * 0.7) * 255);
      splatRgba[o + 2] = Math.round(Math.min(1, wR) * 255);
      splatRgba[o + 3] = 255;

      const mo = (my * MACRO_RES + mx) * 4;
      rootAlbRgba[o] = macroRgba[mo];
      rootAlbRgba[o + 1] = macroRgba[mo + 1];
      rootAlbRgba[o + 2] = macroRgba[mo + 2];
      rootAlbRgba[o + 3] = 255;
    }
  }

  const terrainMacroPath = join(prepTexDir, "terrain-macro-albedo-512.png");
  const terrainSplatPath = join(prepTexDir, "terrain-splat-256.png");
  await Promise.all([
    sharp(Buffer.from(macroRgba), { raw: { width: MACRO_RES, height: MACRO_RES, channels: 4 } })
      .png({ compressionLevel: 6 })
      .toFile(terrainMacroPath),
    sharp(Buffer.from(splatRgba), { raw: { width: SPLAT_RES, height: SPLAT_RES, channels: 4 } })
      .png({ compressionLevel: 6 })
      .toFile(terrainSplatPath)
  ]);

  // Convert official NVIDIA ORCA SpeedTree v2 DDS textures -> OpenGL glTF PBR PNGs (cached on disk!)
  const speedtreeRoot = resolve(root, ".local/assets/nvidia-orca-speedtree/extracted/SpeedTree_v2");
  const speedtreeTexDir = join(prepTexDir, "speedtree");
  const speedtreeTexManifest = join(speedtreeTexDir, "speedtree-tex-manifest.json");
  const convertStScript = join(here, "convert_speedtree_textures.py");
  if (flags.has("--force") || flags.has("--force-speedtree") || !existsSync(speedtreeTexManifest)) {
    console.log("[prepare:procedural-frontier] Stage 1b: Converting official NVIDIA ORCA SpeedTree DDS -> OpenGL PBR PNGs...");
    assert.ok(existsSync(speedtreeRoot), `NVIDIA ORCA SpeedTree_v2 pack not found at ${speedtreeRoot}`);
    assert.ok(existsSync(BLENDER_BIN), `Blender not found at ${BLENDER_BIN}`);
    await runSubprocess(BLENDER_BIN, [
      "--background",
      "--python-exit-code",
      "1",
      "--python",
      convertStScript,
      "--",
      speedtreeRoot,
      speedtreeTexDir
    ]);
  }

  // Pre-composite crisp edge-bled RGBA PNGs for shrub & chainlink fence alpha cutouts!
  const mTex = (id, file) => join(dirname(manifest.models[id].gltfPath), "textures", file);
  const preparedTextures = {
    terrainMacroAlbedo: terrainMacroPath,
    terrainSplatMap: terrainSplatPath,
    shrub02Rgba: await compositeRgbaAlphaPng(
      mTex("shrub_02", "shrub_02_diff_1k.jpg"),
      manifest.models.shrub_02.alphaMaps.alpha,
      join(prepTexDir, "shrub_02_rgba.png"),
      512
    ),
    chainlinkWireRgba: await compositeRgbaAlphaPng(
      mTex("modular_chainlink_fence", "modular_chainlink_fence_wire_diff_1k.jpg"),
      manifest.models.modular_chainlink_fence.alphaMaps.wire_alpha,
      join(prepTexDir, "chainlink_wire_rgba.png"),
      1024
    )
  };

  console.log(
    `[prepare:procedural-frontier] Stage 1 done in ${((performance.now() - tStage1) / 1000).toFixed(1)}s: ` +
      `trees=${scatter.trees.length}, shrubs=${scatter.shrubs.length}, boulders=${scatter.boulders.length}, ` +
      `cliffs=${scatter.cliffs.length}, deadwood=${scatter.deadwood.length}`
  );

  // -------------------------------------------------------------------------
  // STAGE 2: Blender 5.2 Headless Scene & Outpost Assembly
  // -------------------------------------------------------------------------
  const rawGlbPath = join(workDir, "frontier-scene-raw.glb");
  const glbPath = join(workDir, "frontier-scene.glb");
  const impostorBinPath = join(workDir, "impostor-sources.bin");
  const impostorJsonPath = join(workDir, "impostor-sources.json");
  const gcBinPath = join(workDir, "gc-meshes.bin");
  const gcJsonPath = join(workDir, "gc-meshes.json");
  const assemblyMetaPath = join(workDir, "frontier-assembly-meta.json");
  const blenderCfgPath = join(workDir, "blender-config.json");

  await atomicWrite(
    blenderCfgPath,
    JSON.stringify(
      {
        padY: PAD_Y,
        worldSize: WORLD_SIZE,
        worldOrigin: WORLD_ORIGIN,
        gridRes: GRID_RES,
        heightsBinPath,
        manifest,
        preparedTextures,
        speedtreeTexManifest,
        utilityPoles: UTILITY_POLE_SPOTS,
        scatter,
        glbOut: rawGlbPath,
        impostorBinOut: impostorBinPath,
        impostorJsonOut: impostorJsonPath,
        gcBinOut: gcBinPath,
        gcJsonOut: gcJsonPath,
        assemblyMetaOut: assemblyMetaPath
      },
      null,
      2
    )
  );

  const tStage2 = performance.now();
  if (!flags.has("--skip-blender") || !existsSync(rawGlbPath) || !existsSync(assemblyMetaPath)) {
    console.log(`[prepare:procedural-frontier] Stage 2: Running Blender 5.2 assembly (${BLENDER_BIN})...`);
    assert.ok(existsSync(BLENDER_BIN), `Blender not found at ${BLENDER_BIN}`);
    await runSubprocess(BLENDER_BIN, [
      "--background",
      "--python-exit-code",
      "1",
      "--python",
      join(here, "assemble-frontier.py"),
      "--",
      blenderCfgPath
    ]);
    console.log(`[prepare:procedural-frontier] Stage 2 done in ${((performance.now() - tStage2) / 1000).toFixed(1)}s`);
  } else {
    console.log("[prepare:procedural-frontier] Stage 2: Reusing existing Blender output (--skip-blender).");
  }

  const assemblyMeta = JSON.parse(await readFile(assemblyMetaPath, "utf8"));
  const rawGlbBuf = await readFile(rawGlbPath);
  const { doc: patchedDoc, patchedInfo, glbBytes } = await patchGlbMaterials(rawGlbBuf);
  await atomicWrite(glbPath, glbBytes);
  const glbHash = sha256(glbBytes);
  console.log(
    `[prepare:procedural-frontier] Patched GLB (${(glbBytes.length / (1024 * 1024)).toFixed(1)} MiB, ` +
      `resized=${patchedInfo.resizedCount}, deduped=${patchedInfo.dedupedCount}, uniqueImages=${patchedInfo.uniqueImages}): ` +
      `foliage=${patchedInfo.foliageNames.length}, fence=${patchedInfo.fenceNames.length}, glass=${patchedInfo.glassNames.length}`
  );

  // -------------------------------------------------------------------------
  // STAGE 3: Native EEngine Offline Cook (OEGPACK V5 + Pure Resident BC7/BC5 extreme q=50, ZERO SVT!)
  // -------------------------------------------------------------------------
  const tStage3 = performance.now();
  if (!flags.has("--skip-scene-cook") || !existsSync(join(cookOutDir, "release.json"))) {
    console.log(
      `[prepare:procedural-frontier] Stage 3: Running EEngine native offline cook (pure resident BC7/BC5, quality=${process.env.EENGINE_IMAGE_QUALITY}, zero SVT)...`
    );
    await rm(cookOutDir, { recursive: true, force: true });
    await cookOfflineScene({
      input: glbPath,
      output: cookOutDir,
      cas: join(workDir, "cas"),
      workers: 4,
      prepareConcurrency: 4,
      cookThreads: 4,
      tiled: false,
      virtualMaterials: [],
      cookMode: "fixed",
      assemblyBaseBytes: 1280 * 1024 * 1024,
      domainCapacityBytes: 1536 * 1024 * 1024,
      memoryLimit: 4096 * 1024 * 1024,
      assemblyMemoryBudget: 4096 * 1024 * 1024
    });
  } else {
    console.log("[prepare:procedural-frontier] Stage 3: Reusing existing scene cook (--skip-scene-cook).");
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

  const gltfMaterialNames = (patchedDoc.materials ?? []).map((m) => m.name ?? "");
  const foliageMaterialIndices = [];
  const foliageMaterialSpecs = {};
  const glassMaterialIndices = [];
  const terrainMaterialIndices = {};

  for (let slot = 0; slot < liveMaterials.length; slot++) {
    const matName = gltfMaterialNames[liveMaterials[slot]];
    const fSpec = resolveFoliageMaterialSpec(matName);
    if (fSpec) {
      foliageMaterialIndices.push(slot);
      foliageMaterialSpecs[String(slot)] = {
        sssColor: fSpec.sssColor,
        sssWeight: fSpec.sssWeight,
        windStrength: fSpec.windStrength,
        windFlutter: fSpec.windFlutter
      };
    }
    if (patchedInfo.glassNames.includes(matName)) glassMaterialIndices.push(slot);
    if (matName === "main_terrain") terrainMaterialIndices.main = slot;
    else if (matName === "terrain_detail_meadow") terrainMaterialIndices.detailMeadow = slot;
    else if (matName === "terrain_detail_forest") terrainMaterialIndices.detailForest = slot;
    else if (matName === "terrain_detail_trail") terrainMaterialIndices.detailTrail = slot;
    else if (matName === "terrain_detail_cliff") terrainMaterialIndices.detailCliff = slot;
  }

  // Map glTF mesh name -> cooked modelIndex (for exact ImpostorProxyFollower bindings!)
  const meshNameToGltfIdx = new Map();
  (patchedDoc.meshes ?? []).forEach((m, i) => {
    if (m.name) meshNameToGltfIdx.set(m.name, i);
  });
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
    `[prepare:procedural-frontier] Stage 3 done in ${((performance.now() - tStage3) / 1000).toFixed(1)}s: ` +
      `releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., ${sceneProduct.models.length} models, ` +
      `${sceneProduct.placements} placements, foliageMats=${JSON.stringify(foliageMaterialIndices)}, ` +
      `terrainMats=${JSON.stringify(terrainMaterialIndices)}`
  );

  // -------------------------------------------------------------------------
  // STAGE 4: Headless Chrome WebGPU Bake of 3 Photogrammetry Whole-Tree 6x6 WebP Impostors
  // -------------------------------------------------------------------------
  const tStage4 = performance.now();
  const impSourcesJson = JSON.parse(await readFile(impostorJsonPath, "utf8"));
  let bakedImpostorMeta;
  if (
    !flags.has("--skip-impostors") ||
    !existsSync(join(cookedDir, "impostors-meta.json")) ||
    !existsSync(join(cookedDir, "impostors-atlas.bin"))
  ) {
    console.log(
      `[prepare:procedural-frontier] Stage 4: Baking ${impSourcesJson.impostors.length} photogrammetry whole-tree impostors (6x6 @ 128px, 64-ray AO + 16³ volume -> WebP)...`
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
    const canopyVolumeBytes = 16 * 16 * 16 * 2;
    const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;
    const layerBuffers = new Array(impSourcesJson.impostors.length);
    const layerMetas = new Array(impSourcesJson.impostors.length);
    const impGeomBuf = await readFile(impostorBinPath);

    // Map unique texture disk paths to clean HTTP route IDs for the local baker server
    const texFileMap = new Map();
    const registerTex = (absPath) => {
      if (!absPath || !existsSync(absPath)) return null;
      const norm = resolve(absPath);
      for (const [k, v] of texFileMap.entries()) {
        if (v === norm) return k;
      }
      const key = `tex_${texFileMap.size}.png`;
      texFileMap.set(key, norm);
      return key;
    };

    const bakerJobSpec = {
      gridSize,
      cellSize,
      impostors: impSourcesJson.impostors.map((sp) => ({
        layerIndex: sp.layerIndex,
        name: sp.name,
        trunkMeshName: sp.trunkMeshName,
        canopyMeshName: sp.canopyMeshName,
        alphaCutoff: sp.alphaCutoff ?? 0.34,
        submeshes: sp.submeshes.map((sub) => ({
          ...sub,
          albedoKey: registerTex(sub.albedoPath),
          normalKey: registerTex(sub.normalPath)
        }))
      }))
    };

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

const texCache = new Map<string, Texture>();
async function loadTexture(key: string, isSrgb: boolean): Promise<Texture> {
  const ck = key + ":" + (isSrgb ? "s" : "l");
  const cached = texCache.get(ck);
  if (cached) return cached;
  const res = await fetch("/__tex/" + key);
  if (!res.ok) throw new Error("Failed texture fetch " + key + ": " + res.status);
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
  const tex = Texture.from(img);
  texCache.set(ck, tex);
  return tex;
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
    fetch("/__imp-geom.bin").then((r) => r.arrayBuffer())
  ]);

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
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: "fr-bake:" + sub.name }));
      const mat = new StandardMaterial();
      mat.name = sub.name;
      if (sub.albedoKey) mat.texture_albedo = await loadTexture(sub.albedoKey, true);
      if (sub.normalKey) mat.texture_normal = await loadTexture(sub.normalKey, false);
      mat.roughness_factor = sub.roughness ?? (sub.isFoliage ? 0.56 : 0.86);
      mat.metallic_factor = 0.0;
      const bcf = Array.isArray(sub.baseColorFactor) ? sub.baseColorFactor : [1, 1, 1, 1];
      mat.diffuse_color.set(bcf[0] ?? 1, bcf[1] ?? 1, bcf[2] ?? 1, bcf[3] ?? 1);
      if (sub.isFoliage) {
        // Exact 1:1 parity with patched glTF & runtime main.ts per SpeedTree species!
        mat.transparency_mode = TransparencyMode.AlphaTested;
        mat.alpha_method = "threshold";
        mat.alpha_cutoff = sub.alphaCutoff ?? item.alphaCutoff ?? 0.34;
        mat.draw_side = DrawSide.Double;
        const sssC = Array.isArray(sub.sssColor) ? sub.sssColor : [0.36, 0.64, 0.14];
        mat.translucency_color.set(sssC[0] ?? 0.36, sssC[1] ?? 0.64, sssC[2] ?? 0.14, 1);
        mat.translucency_weight = sub.sssWeight ?? 0.46;
        mat.subsurface_power = 6.5;
        mat.subsurface_thickness = 0.30;
      }
      bakeSubmeshes.push({ geometry: geom, material: mat });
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
      trunkMeshName: item.trunkMeshName,
      canopyMeshName: item.canopyMeshName,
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
      name: "procedural-frontier-baker-io",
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
          if (url.pathname === "/__imp-geom.bin") {
            res.setHeader("Content-Type", "application/octet-stream");
            res.end(impGeomBuf);
            return;
          }
          if (url.pathname.startsWith("/__tex/")) {
            const key = url.pathname.slice("/__tex/".length);
            const absPath = texFileMap.get(key);
            if (!absPath) {
              res.statusCode = 404;
              res.end("Not found");
              return;
            }
            sharp(absPath)
              .png({ compressionLevel: 2 })
              .toBuffer()
              .then((buf) => {
                res.setHeader("Content-Type", "image/png");
                res.end(buf);
              })
              .catch(() => {
                res.statusCode = 500;
                res.end("Decode error");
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
      server: { host: "127.0.0.1", port: 0, fs: { allow: [root, bakerDir] } },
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
      assert.equal(count, impSourcesJson.impostors.length);
      if (pageErrors.length > 0) throw new Error(`Offline impostor baker errors:\n${pageErrors.join("\n")}`);
    } finally {
      if (browser) await browser.close();
      await server.close();
    }

    // Pack each RGBA8 impostor plane into 100% opaque (A=255) RGB WebPs so browser Canvas 2D decoding
    // NEVER premultiplies or zeroes RGB channels when A=0 (e.g. trunk SSS=0 or sky mask A=0)!
    const encodeOpaqueRgbWebp = (rgb3Buf, quality) =>
      sharp(rgb3Buf, { raw: { width: atlasSize, height: atlasSize, channels: 3 } })
        .webp({ quality, effort: 5, smartSubsample: false })
        .toBuffer();

    const extractRgb3 = (rgbaBuf) => {
      const px = atlasSize * atlasSize;
      const out = Buffer.allocUnsafe(px * 3);
      for (let p = 0; p < px; p++) {
        out[p * 3] = rgbaBuf[p * 4];
        out[p * 3 + 1] = rgbaBuf[p * 4 + 1];
        out[p * 3 + 2] = rgbaBuf[p * 4 + 2];
      }
      return out;
    };

    const packThreeAlphasRgb3 = (rgbaA, rgbaB, rgbaC) => {
      const px = atlasSize * atlasSize;
      const out = Buffer.allocUnsafe(px * 3);
      for (let p = 0; p < px; p++) {
        out[p * 3] = rgbaA[p * 4 + 3];
        out[p * 3 + 1] = rgbaB ? rgbaB[p * 4 + 3] : 255;
        out[p * 3 + 2] = rgbaC ? rgbaC[p * 4 + 3] : 255;
      }
      return out;
    };

    const atlasCollector = new BinaryCollector();
    const layersOut = [];
    for (let i = 0; i < impSourcesJson.impostors.length; i++) {
      const buf = layerBuffers[i];
      const m = layerMetas[i];
      assert.ok(buf && m, `Missing baked impostor layer ${i}`);
      const albRaw = buf.subarray(0, planeBytes);
      const ndRaw = buf.subarray(planeBytes, planeBytes * 2);
      const ormRaw = buf.subarray(planeBytes * 2, planeBytes * 3);
      const visRaw = buf.subarray(planeBytes * 3, planeBytes * 4);
      const [albRgbW, ndRgbW, ormRgbW, visRgbW, alpha1W, alpha2W] = await Promise.all([
        encodeOpaqueRgbWebp(extractRgb3(albRaw), 88),
        encodeOpaqueRgbWebp(extractRgb3(ndRaw), 94),
        encodeOpaqueRgbWebp(extractRgb3(ormRaw), 88),
        encodeOpaqueRgbWebp(extractRgb3(visRaw), 90),
        encodeOpaqueRgbWebp(packThreeAlphasRgb3(albRaw, ndRaw, ormRaw), 96),
        encodeOpaqueRgbWebp(packThreeAlphasRgb3(visRaw, null, null), 92)
      ]);
      const albSlice = atlasCollector.append(albRgbW, 4);
      const ndSlice = atlasCollector.append(ndRgbW, 4);
      const ormSlice = atlasCollector.append(ormRgbW, 4);
      const visSlice = atlasCollector.append(visRgbW, 4);
      const a1Slice = atlasCollector.append(alpha1W, 4);
      const a2Slice = atlasCollector.append(alpha2W, 4);
      const volSlice = atlasCollector.append(buf.subarray(planeBytes * 4, expectedUploadBytes), 4);
      layersOut.push({
        ...m,
        albedoRgbOffset: albSlice.offset,
        albedoRgbBytes: albSlice.bytes,
        normalRgbOffset: ndSlice.offset,
        normalRgbBytes: ndSlice.bytes,
        ormRgbOffset: ormSlice.offset,
        ormRgbBytes: ormSlice.bytes,
        canopyVisRgbOffset: visSlice.offset,
        canopyVisRgbBytes: visSlice.bytes,
        alphaPack1Offset: a1Slice.offset,
        alphaPack1Bytes: a1Slice.bytes,
        alphaPack2Offset: a2Slice.offset,
        alphaPack2Bytes: a2Slice.bytes,
        canopyVolumeOffset: volSlice.offset,
        canopyVolumeBytes,
        planeBytes
      });
    }
    const packedAtlas = Buffer.concat(atlasCollector.chunks);
    await rm(join(cookedDir, "impostors-atlas.bin.gz"), { force: true });
    await atomicWrite(join(cookedDir, "impostors-atlas.bin"), packedAtlas);
    bakedImpostorMeta = {
      schema: "eengine-octahedral-impostors-webp-opaque-v3",
      encoding: "webp-opaque-rgb",
      gridSize,
      cellSize,
      atlasSize,
      packedBytes: packedAtlas.byteLength,
      sha256Packed: sha256(packedAtlas),
      layers: layersOut
    };
    await atomicWrite(join(cookedDir, "impostors-meta.json"), JSON.stringify(bakedImpostorMeta, null, 2));
    console.log(
      `[prepare:procedural-frontier] Stage 4 done in ${((performance.now() - tStage4) / 1000).toFixed(1)}s: ` +
        `${layersOut.length} photogrammetry ${gridSize}x${gridSize}@${cellSize}px 64-ray AO WebP impostors ` +
        `(${(packedAtlas.byteLength / (1024 * 1024)).toFixed(2)} MiB)`
    );
  } else {
    bakedImpostorMeta = JSON.parse(await readFile(join(cookedDir, "impostors-meta.json"), "utf8"));
  }

  // -------------------------------------------------------------------------
  // STAGE 5: Compact Deduplicated WebP Channel-B GroundCover Pack (8 Real 3D PBR Meshes, 5 Shared Texture Sets!)
  // -------------------------------------------------------------------------
  const tStage5 = performance.now();
  const GC_DENSITY_RES = 1024;
  const gcDensityRgba = computeFrontierGroundCoverDensityRgba({
    width: GC_DENSITY_RES,
    height: GC_DENSITY_RES,
    originX: WORLD_ORIGIN,
    originZ: WORLD_ORIGIN,
    sizeX: WORLD_SIZE,
    sizeZ: WORLD_SIZE,
    gridRes: GRID_RES,
    regions: terrain.regions,
    roadMask: terrain.roadMask,
    creekMask: terrain.creekMask,
    padMask: terrain.padMask,
    grassSeed: WORLD_SEED
  });

  // Pack all non-image binary arrays (terrain heightfield, density, live masks, 8 mesh geometries) into one gzipped sub-blob
  const geomBin = new BinaryCollector();
  const hfSlice = geomBin.append(terrain.heights, 4);
  const densSlice = geomBin.append(gcDensityRgba, 4);
  const regSlice = geomBin.append(terrain.regions, 4);
  const roadSlice = geomBin.append(terrain.roadMask, 4);
  const creekSlice = geomBin.append(terrain.creekMask, 4);
  const padSlice = geomBin.append(terrain.padMask, 4);

  const gcSrcJson = JSON.parse(await readFile(gcJsonPath, "utf8"));
  const gcSrcBuf = await readFile(gcBinPath);

  // Deduplicate textures across meshes (fern_a/b/c share 1 fern_02 WebP; grass_tuft_mid/tall share 1 grass_medium_01 WebP!)
  const gcPack = new BinaryCollector();
  const rootAlbRgb = Buffer.allocUnsafe(SPLAT_RES * SPLAT_RES * 3);
  for (let p = 0; p < SPLAT_RES * SPLAT_RES; p++) {
    rootAlbRgb[p * 3] = rootAlbRgba[p * 4];
    rootAlbRgb[p * 3 + 1] = rootAlbRgba[p * 4 + 1];
    rootAlbRgb[p * 3 + 2] = rootAlbRgba[p * 4 + 2];
  }
  const rootAlbWebp = await sharp(rootAlbRgb, {
    raw: { width: SPLAT_RES, height: SPLAT_RES, channels: 3 }
  })
    .webp({ quality: 86, effort: 5 })
    .toBuffer();
  const rootAlbSlice = gcPack.append(rootAlbWebp, 4);

  const texSetByKey = new Map();
  const gcTextureSetsOut = [];
  const gcMeshesOut = [];

  for (const gm of gcSrcJson.meshes) {
    const pos = gcSrcBuf.subarray(gm.posOff, gm.posOff + gm.posBytes);
    const norm = gcSrcBuf.subarray(gm.normOff, gm.normOff + gm.normBytes);
    const uv = gcSrcBuf.subarray(gm.uvOff, gm.uvOff + gm.uvBytes);
    const idx = gcSrcBuf.subarray(gm.idxOff, gm.idxOff + gm.idxBytes);

    const posS = geomBin.append(pos, 4);
    const normS = geomBin.append(norm, 4);
    const uvS = geomBin.append(uv, 4);
    const idxS = geomBin.append(idx, 4);

    const texSize = gm.key.startsWith("st_") ? 1024 : gm.key.startsWith("fern") ? 512 : 256;
    const texKey = `${gm.diffPath}|${gm.alphaPath ?? ""}|${gm.normalPath ?? ""}|${texSize}|${gm.alphaCutoff}`;
    let textureSetIndex = texSetByKey.get(texKey);

    if (textureSetIndex === undefined) {
      const diffRgba = await decodeRgbaResized(gm.diffPath, texSize, true);
      if (gm.alphaPath && existsSync(gm.alphaPath)) {
        const aRgba = await decodeRgbaResized(gm.alphaPath, texSize, false);
        let aMin = 255, aMax = 0;
        for (let i = 3; i < aRgba.length; i += 4) {
          if (aRgba[i] < aMin) aMin = aRgba[i];
          if (aRgba[i] > aMax) aMax = aRgba[i];
        }
        const useA = aMax - aMin > 20;
        for (let i = 0; i < texSize * texSize; i++) {
          diffRgba[i * 4 + 3] = useA ? aRgba[i * 4 + 3] : aRgba[i * 4];
        }
      }
      const albRgba = gm.alphaCutoff > 0 ? bleedRgbaOverAlpha(diffRgba, texSize, texSize, 14, 12) : diffRgba;
      const px = texSize * texSize;
      const albRgb = Buffer.allocUnsafe(px * 3);
      for (let p = 0; p < px; p++) {
        albRgb[p * 3] = albRgba[p * 4];
        albRgb[p * 3 + 1] = albRgba[p * 4 + 1];
        albRgb[p * 3 + 2] = albRgba[p * 4 + 2];
      }
      const albWebp = await sharp(albRgb, { raw: { width: texSize, height: texSize, channels: 3 } })
        .webp({ quality: 84, effort: 5 })
        .toBuffer();
      const albS = gcPack.append(albWebp, 4);

      // Separate opaque alpha mask WebP preserves edge-bled RGB completely without Canvas 2D premultiplication!
      let alphaSOut = null;
      if (gm.alphaCutoff > 0) {
        const aRgb = Buffer.allocUnsafe(px * 3);
        for (let p = 0; p < px; p++) {
          const a = albRgba[p * 4 + 3];
          aRgb[p * 3] = a;
          aRgb[p * 3 + 1] = a;
          aRgb[p * 3 + 2] = a;
        }
        const aWebp = await sharp(aRgb, { raw: { width: texSize, height: texSize, channels: 3 } })
          .webp({ quality: 95, effort: 5 })
          .toBuffer();
        const as = gcPack.append(aWebp, 4);
        alphaSOut = { offset: as.offset, bytes: as.bytes };
      }

      let normSOut = null;
      if (gm.normalPath && existsSync(gm.normalPath)) {
        const normRgba = await decodeRgbaResized(gm.normalPath, texSize, false);
        const normRgb = Buffer.allocUnsafe(px * 3);
        for (let p = 0; p < px; p++) {
          normRgb[p * 3] = normRgba[p * 4];
          normRgb[p * 3 + 1] = normRgba[p * 4 + 1];
          normRgb[p * 3 + 2] = normRgba[p * 4 + 2];
        }
        const normWebp = await sharp(normRgb, { raw: { width: texSize, height: texSize, channels: 3 } })
          .webp({ quality: 88, effort: 5 })
          .toBuffer();
        const ns = gcPack.append(normWebp, 4);
        normSOut = { offset: ns.offset, bytes: ns.bytes };
      }

      textureSetIndex = gcTextureSetsOut.length;
      texSetByKey.set(texKey, textureSetIndex);
      gcTextureSetsOut.push({
        width: texSize,
        height: texSize,
        alphaCutoff: gm.alphaCutoff,
        albedoOffset: albS.offset,
        albedoBytes: albS.bytes,
        alphaOffset: alphaSOut ? alphaSOut.offset : null,
        alphaBytes: alphaSOut ? alphaSOut.bytes : 0,
        normalOffset: normSOut ? normSOut.offset : null,
        normalBytes: normSOut ? normSOut.bytes : 0
      });
    }

    gcMeshesOut.push({
      key: gm.key,
      name: gm.name,
      alphaCutoff: gm.alphaCutoff,
      vertexCount: gm.vertexCount,
      indexCount: gm.indexCount,
      textureSetIndex,
      posOffset: posS.offset, posBytes: posS.bytes,
      normOffset: normS.offset, normBytes: normS.bytes,
      uvOffset: uvS.offset, uvBytes: uvS.bytes,
      idxOffset: idxS.offset, idxBytes: idxS.bytes
    });
  }

  const rawGeomBuf = Buffer.concat(geomBin.chunks);
  const gzGeomBuf = gzipSync(rawGeomBuf, { level: 9 });
  const geomGzSlice = gcPack.append(gzGeomBuf, 4);

  const packedGcBin = Buffer.concat(gcPack.chunks);
  await rm(join(cookedDir, "ground-cover-baked.bin.gz"), { force: true });
  await atomicWrite(join(cookedDir, "ground-cover-baked.bin"), packedGcBin);
  const gcBakedMeta = {
    schema: "eengine-procedural-ground-cover-webp-v2",
    packedBytes: packedGcBin.byteLength,
    sha256Packed: sha256(packedGcBin),
    geomGzipOffset: geomGzSlice.offset,
    geomGzipBytes: geomGzSlice.bytes,
    terrain: {
      originX: WORLD_ORIGIN,
      originZ: WORLD_ORIGIN,
      sizeX: WORLD_SIZE,
      sizeZ: WORLD_SIZE,
      gridRes: GRID_RES,
      minHeight: terrain.minHeight,
      maxHeight: terrain.maxHeight,
      heightOffset: hfSlice.offset, heightBytes: hfSlice.bytes,
      densityWidth: GC_DENSITY_RES, densityHeight: GC_DENSITY_RES,
      densityOffset: densSlice.offset, densityBytes: densSlice.bytes,
      albedoWidth: SPLAT_RES, albedoHeight: SPLAT_RES,
      albedoWebpOffset: rootAlbSlice.offset, albedoWebpBytes: rootAlbSlice.bytes,
      liveRegionsOffset: regSlice.offset, liveRegionsBytes: regSlice.bytes,
      liveRoadOffset: roadSlice.offset, liveRoadBytes: roadSlice.bytes,
      liveCreekOffset: creekSlice.offset, liveCreekBytes: creekSlice.bytes,
      livePadOffset: padSlice.offset, livePadBytes: padSlice.bytes
    },
    textureSets: gcTextureSetsOut,
    meshes: gcMeshesOut
  };
  await atomicWrite(join(cookedDir, "ground-cover-baked.json"), JSON.stringify(gcBakedMeta, null, 2));
  console.log(
    `[prepare:procedural-frontier] Stage 5 done in ${((performance.now() - tStage5) / 1000).toFixed(1)}s: ` +
      `${gcMeshesOut.length} 3D PBR meshes sharing ${gcTextureSetsOut.length} WebP texture sets ` +
      `(${(packedGcBin.byteLength / (1024 * 1024)).toFixed(2)} MiB)`
  );

  // Build exact modelIndex -> CookedModelImpostorBinding map for all 6 photogrammetry conifers!
  const impostorByModel = {};
  for (const layer of bakedImpostorMeta.layers) {
    const boundsSphere = [layer.center[0], layer.center[1], layer.center[2], layer.radius];
    const trunkGltfMesh = meshNameToGltfIdx.get(layer.trunkMeshName);
    const canopyGltfMesh = meshNameToGltfIdx.get(layer.canopyMeshName);
    const trunkModelIdx = trunkGltfMesh !== undefined ? meshToModelIndex.get(trunkGltfMesh) : undefined;
    const canopyModelIdx = canopyGltfMesh !== undefined ? meshToModelIndex.get(canopyGltfMesh) : undefined;
    if (trunkModelIdx !== undefined && canopyModelIdx !== undefined) {
      impostorByModel[trunkModelIdx] = { layer: layer.layerIndex, boundsSphere };
      impostorByModel[canopyModelIdx] = { layer: layer.layerIndex, boundsSphere, follower: true };
    }
  }

  const cookedTotalBytes = await dirSizeBytes(cookedDir);
  const compressionRatio = rawSourceBytes > 0 ? +(rawSourceBytes / Math.max(1, cookedTotalBytes)).toFixed(1) : 1.0;

  const frontierMeta = {
    schema: "eengine-procedural-frontier-offline-v2",
    seed: WORLD_SEED,
    releaseId: verifiedRelease.root.releaseId,
    glbSha256: glbHash,
    foliageMaterialIndices,
    foliageMaterialSpecs,
    glassMaterialIndices,
    terrainMaterialIndices,
    impostorByModel,
    terrainDetailMeans: {
      meadow: meadowMean,
      forest: forestMean,
      trail: trailMean
    },
    lightAnchors: assemblyMeta.lightAnchors,
    viewpoints: HERO_VIEWPOINTS,
    stats: {
      worldSizeMeters: WORLD_SIZE,
      terrainGridRes: GRID_RES,
      models: sceneProduct.models.length,
      placements: sceneProduct.placements,
      impostorSpecies: bakedImpostorMeta.layers.length,
      groundCoverMeshes: gcMeshesOut.length,
      totalUniqueTriangles: assemblyMeta.stats.uniqueTriangles,
      trees: assemblyMeta.stats.trees,
      shrubs: assemblyMeta.stats.shrubs,
      boulders: assemblyMeta.stats.boulders,
      cliffs: assemblyMeta.stats.cliffs,
      deadwood: assemblyMeta.stats.deadwood,
      rawSourceMiB: +(rawSourceBytes / (1024 * 1024)).toFixed(1),
      cookedReleaseMiB: +(cookedTotalBytes / (1024 * 1024)).toFixed(1),
      compressionRatio
    }
  };
  await atomicWrite(join(cookedDir, "frontier-offline-meta.json"), JSON.stringify(frontierMeta, null, 2));

  console.log(
    `[prepare:procedural-frontier] ALL DONE in ${((performance.now() - tAll) / 1000).toFixed(1)}s -> ${cookedDir}\n` +
      `  releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., models=${sceneProduct.models.length}, ` +
      `placements=${sceneProduct.placements}, uniqueTris=${assemblyMeta.stats.uniqueTriangles.toLocaleString()}\n` +
      `  Scheme A+B footprint: ${frontierMeta.stats.rawSourceMiB} MiB raw Poly Haven photogrammetry -> ` +
      `${frontierMeta.stats.cookedReleaseMiB} MiB cooked OEGPACK V5 + BC7/BC5 + Impostors + GC (${compressionRatio}x compression!)`
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[prepare:procedural-frontier] FAILED:", err);
    process.exit(1);
  });
