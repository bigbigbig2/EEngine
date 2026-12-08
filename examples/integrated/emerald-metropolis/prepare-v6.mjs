/**
 * Grand Coastal Metropolis v6.1 — End-to-End Game-Grade Asset Governance & 6-Subdomain Cooker.
 *
 * Orchestrates the complete Blender -> EEngine Asset Release V2 pipeline:
 *   Stage 1: Blender 5.2.2 LTS Headless Governance (`govern-blender-export.py`)
 *            - 5+1 domain split, poly budget decimation, <=8 domain material consolidation,
 *              64 seamless terrain tiles, 140 spatial infra/water chunks, 28,840 grass/fern strip.
 *   Stage 2: 8K Hardware VT Terrain + GPU GroundCover Density Bake (`bake-terrain-vt-groundcover.mjs`)
 *   Stage 3A: 4-Tier Semantic Texture Governance (sharp resize, alpha-bleed RGBA merge, ORM packing,
 *             water ripple normal synthesis, SHA-256 deduplication).
 *   Stage 3B: R1 Foliage Cutout Optimization (`engine/tools/foliage-cutout-optimizer.mjs`)
 *             on all disconnected leaf-card tree canopies.
 *   Stage 3C: Build 6 clean Subdomain GLBs & run incremental `cookOfflineScene`
 *             (OEGPACK V7 + 8K VT RDO-BC7 + AVIF high ship + Lazy MeshSDF + Semantic Cache).
 *   Stage 3D: Zero-recook `composeAssetReleases` + `repackAssetRelease(layout="locality", startupIndex=true)`
 *             + `publishScenePackage` + `verifyAssetRelease`.
 *   Stage 3E: R4 Multi-Species Octahedral Impostor WebGPU Bake (`8x8 @ 96px`, 64-ray AO + `16^3` volume)
 *             for all major botanical tree species (~16-18 species -> ~54 MiB BC7 VRAM).
 *
 * Usage:
 *   node examples/integrated/emerald-metropolis/prepare-v6.mjs [--skip-stage1] [--skip-stage2] [--skip-impostors]
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib";

import { cookOfflineScene } from "../../../engine/tools/cook-offline-scene.mjs";
import { composeAssetReleases } from "../../../engine/tools/compose-asset-releases.mjs";
import { repackAssetRelease } from "../../../engine/tools/repack-asset-release.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";
import { readBlob } from "../../../engine/tools/asset-release-accounting.mjs";
import { decodePngAlphaMask, optimizeFoliageCards } from "../../../engine/tools/foliage-cutout-optimizer.mjs";
import { bakeTerrainVtAndGroundCover } from "./bake-terrain-vt-groundcover.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");

const BLENDER_BIN = process.env.BLENDER_BIN ?? "D:\\Blender\\blender.exe";
const WORK_DIR    = resolve(root, ".local/assets/.cook-metropolis-v9");
const GOV_DIR     = join(WORK_DIR, "governed");
const PREP_TEX    = join(WORK_DIR, "prepared-textures");
const SUB_GLB_DIR = join(WORK_DIR, "sub-glbs");
const SUB_REL_DIR = join(WORK_DIR, "sub-releases");
const COMP_DIR    = join(WORK_DIR, "composed-release");
const REPACK_DIR  = join(WORK_DIR, "repacked-release");
const COOKED_DIR  = process.env.EMERALD_METROPOLIS_COOKED_DIR
  ? resolve(process.env.EMERALD_METROPOLIS_COOKED_DIR)
  : resolve(root, ".local/assets/emerald-metropolis-cooked");

process.env.EENGINE_ASSET_COMPILER_STORE ??= resolve(root, ".local/assets/.metropolis-v6-cache/compiler-store");
const IMAGE_QUALITY = process.env.EENGINE_IMAGE_QUALITY ?? "high";
process.env.EENGINE_IMAGE_QUALITY = IMAGE_QUALITY;

const flags = new Set(process.argv.slice(2));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function runCmd(bin, args) {
  return new Promise((ok, fail) => {
    const ch = spawn(bin, args, { windowsHide: true, stdio: "inherit" });
    ch.on("error", fail);
    ch.on("exit", (c) => (c === 0 ? ok() : fail(new Error(`${bin} exit ${c}`))));
  });
}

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
  constructor() { this.chunks = []; this.byteLength = 0; }
  append(bufOrTyped, align = 4) {
    const buf = Buffer.isBuffer(bufOrTyped)
      ? bufOrTyped
      : Buffer.from(bufOrTyped.buffer, bufOrTyped.byteOffset, bufOrTyped.byteLength);
    const pad = (align - (this.byteLength % align)) % align;
    if (pad > 0) { this.chunks.push(Buffer.alloc(pad)); this.byteLength += pad; }
    const offset = this.byteLength;
    this.chunks.push(buf);
    this.byteLength += buf.byteLength;
    return { offset, bytes: buf.byteLength };
  }
}

function buildGlbFromChunks(doc, chunks, binLen) {
  const jsonBuf = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonBuf.byteLength % 4)) % 4;
  const jsonChunk = jsonPad ? Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]) : jsonBuf;
  const binPad = (4 - (binLen % 4)) % 4;
  const paddedBinLen = binLen + binPad;
  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + paddedBinLen;
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  header.writeUInt32LE(jsonChunk.byteLength, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(paddedBinLen, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  const parts = [header, jsonChunk, binHdr, ...chunks];
  if (binPad) parts.push(Buffer.alloc(binPad));
  return Buffer.concat(parts);
}

// =========================================================================
// Texture Processing Helpers (4-Tier Semantic Resize, Alpha-Bleed, Water Normal)
// =========================================================================
const TIER_MAX_DIM = { T0: 1024, T1: 512, foliage: 512, T2: 512, T3: 256 };

function liftDarkFoliageRgba(rgba) {
  let sumL = 0, cnt = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] > 96) {
      sumL += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
      cnt++;
    }
  }
  if (cnt < 64) return rgba;
  const meanL = sumL / cnt;
  if (meanL >= 88) return rgba;
  // Lift pitch-black leaf canopies (e.g. Tree_OakWide sRGB ~52 -> ~92) for both 3D meshes & R4 Impostors!
  const gain = Math.min(1.62, 92.0 / Math.max(meanL, 32.0));
  const out = new Uint8Array(rgba);
  for (let i = 0; i < out.length; i += 4) {
    out[i]     = Math.min(255, Math.round(out[i] * gain));
    out[i + 1] = Math.min(255, Math.round(out[i + 1] * (gain * 1.04)));
    out[i + 2] = Math.min(255, Math.round(out[i + 2] * (gain * 0.94)));
  }
  return out;
}

function bleedRgbaOverAlpha(rgba, w, h, passes = 6) {
  const out = new Uint8Array(rgba);
  for (let p = 0; p < passes; p++) {
    const src = new Uint8Array(out);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (src[o + 3] > 20) continue;
        let r = 0, g = 0, b = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy; if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx; if (nx < 0 || nx >= w) continue;
            const no = (ny * w + nx) * 4;
            if (src[no + 3] > 20) { r += src[no]; g += src[no + 1]; b += src[no + 2]; cnt++; }
          }
        }
        if (cnt > 0) {
          out[o] = (r / cnt) | 0; out[o + 1] = (g / cnt) | 0; out[o + 2] = (b / cnt) | 0;
        }
      }
    }
  }
  return out;
}

function synthesizeWaterRippleNormalPng(size = 512) {
  const hash2 = (ix, iy, px, py, seed) => {
    const wx = ((ix % px) + px) % px;
    const wy = ((iy % py) + py) % py;
    let h = Math.imul(wx, 374761393) ^ Math.imul(wy, 668265263) ^ Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const tileNoise = (u, v, px, py, seed) => {
    const x = u * px, y = v * py;
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy, px, py, seed), b = hash2(ix + 1, iy, px, py, seed);
    const c = hash2(ix, iy + 1, px, py, seed), d = hash2(ix + 1, iy + 1, px, py, seed);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };
  const hMap = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let val = 0;
      val += 0.45 * tileNoise(u, v, 8, 8, 13);
      val += 0.28 * tileNoise(u, v, 16, 16, 37);
      val += 0.16 * tileNoise(u, v, 32, 32, 71);
      val += 0.08 * tileNoise(u, v, 64, 64, 109);
      val += 0.03 * tileNoise(u, v, 128, 128, 193);
      hMap[y * size + x] = val;
    }
  }
  const rgb = Buffer.allocUnsafe(size * size * 3);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size, yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size, xp = (x + 1) % size;
      const dx = (hMap[y * size + xp] - hMap[y * size + xm]) * 3.8;
      const dy = (hMap[yp * size + x] - hMap[ym * size + x]) * 3.8;
      const nx = -dx, ny = -dy, nz = 1.0;
      const len = Math.hypot(nx, ny, nz);
      const o = (y * size + x) * 3;
      rgb[o] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      rgb[o + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      rgb[o + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
    }
  }
  return sharp(rgb, { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
}

async function scanDisk(dir) {
  let totalBytes = 0, totalFiles = 0;
  const walk = async (d) => {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) await walk(p);
      else { totalFiles++; totalBytes += (await stat(p)).size; }
    }
  };
  await walk(dir);
  return { totalBytes, totalFiles };
}

// =========================================================================
// Main Pipeline Execution
// =========================================================================
async function main() {
  const tStart = performance.now();
  await mkdir(PREP_TEX, { recursive: true });
  await mkdir(SUB_GLB_DIR, { recursive: true });
  await mkdir(SUB_REL_DIR, { recursive: true });

  // -----------------------------------------------------------------------
  // Stage 1: Blender Headless Governance & Export
  // -----------------------------------------------------------------------
  const manifestPath = join(GOV_DIR, "governed-manifest.json");
  if (!flags.has("--skip-stage1") || !existsSync(manifestPath)) {
    console.log("[prepare-v6] Running Stage 1: Blender 5.2.2 LTS Governance...");
    await runCmd(BLENDER_BIN, ["-b", "--python", join(here, "govern-blender-export.py")]);
  }

  // -----------------------------------------------------------------------
  // Stage 2: 8K VT Terrain + GPU GroundCover Bake
  // -----------------------------------------------------------------------
  const vtAlbPath = join(GOV_DIR, "terrain-vt", "terrain_8k_albedo.png");
  const gcMetaPath = join(GOV_DIR, "ground-cover-baked.json");
  if (!flags.has("--skip-stage2") || !existsSync(vtAlbPath) || !existsSync(gcMetaPath)) {
    console.log("[prepare-v6] Running Stage 2: 8K VT Terrain & GPU GroundCover Bake...");
    await bakeTerrainVtAndGroundCover();
  }

  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const [protoBuf, infraBuf, terrBuf] = await Promise.all([
    readFile(join(GOV_DIR, "prototypes.bin")),
    readFile(join(GOV_DIR, "infra_chunks.bin")),
    readFile(join(GOV_DIR, "terrain_tiles.bin")),
  ]);

  // -----------------------------------------------------------------------
  // Stage 3A: 4-Tier Semantic Texture Governance & SHA-256 Deduplication
  // -----------------------------------------------------------------------
  console.log(`[prepare-v6] Stage 3A: Governing ${Object.keys(manifest.images).length} deduplicated textures + ${manifest.materials.length} canonical materials...`);
  const preparedFiles = new Map(); // contentHash -> { file, buf, width, height, hasAlpha }
  const savePreparedPng = async (pngBuf, width, height, hasAlpha) => {
    const h = sha256(pngBuf).slice(0, 16);
    if (!preparedFiles.has(h)) {
      const file = `${h}.png`;
      const fpath = join(PREP_TEX, file);
      if (!existsSync(fpath)) await writeFile(fpath, pngBuf);
      preparedFiles.set(h, { hash: h, file, buf: pngBuf, width, height, hasAlpha });
    }
    return preparedFiles.get(h);
  };

  // Water ripple normal map
  const waterNormalPng = await synthesizeWaterRippleNormalPng(512);
  const waterNormalRec = await savePreparedPng(waterNormalPng, 512, 512, false);

  const imgCache = new Map(); // "key:maxDim:mode" -> preparedRec
  const loadPreparedSingle = async (imgKey, tier, mode = "rgb") => {
    const info = manifest.images[imgKey];
    if (!info) return null;
    const maxDim = info.isPalette ? info.width : (TIER_MAX_DIM[tier] ?? 512);
    const cacheKey = `${imgKey}:${maxDim}:${mode}`;
    if (imgCache.has(cacheKey)) return imgCache.get(cacheKey);

    const srcPath = join(GOV_DIR, "raw-images", info.file);
    let pipe = sharp(srcPath);
    const meta = await pipe.metadata();
    const origW = meta.width || info.width || 512;
    const origH = meta.height || info.height || 512;
    let w = origW, h = origH;
    if (!info.isPalette && Math.max(w, h) > maxDim) {
      const sc = maxDim / Math.max(w, h);
      w = Math.max(16, Math.round((w * sc) / 4) * 4);
      h = Math.max(16, Math.round((h * sc) / 4) * 4);
      pipe = pipe.resize(w, h, { fit: "fill", kernel: "lanczos3" });
    }
    let pngBuf, hasAlpha = false;
    if (mode === "rgba_bleed" || mode === "rgba_foliage") {
      const { data, info: ri } = await pipe.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      w = ri.width; h = ri.height;
      // Check if alpha channel actually has transparent pixels
      let minA = 255;
      for (let i = 3; i < data.length; i += 4) if (data[i] < minA) minA = data[i];
      hasAlpha = minA < 250;
      const lifted = (mode === "rgba_foliage" && hasAlpha) ? liftDarkFoliageRgba(data) : data;
      const finalRaw = hasAlpha ? bleedRgbaOverAlpha(lifted, w, h, 6) : lifted;
      pngBuf = await sharp(Buffer.from(finalRaw.buffer, finalRaw.byteOffset, finalRaw.byteLength), {
        raw: { width: w, height: h, channels: 4 }
      }).png({ compressionLevel: 6 }).toBuffer();
    } else {
      const { data, info: ri } = await pipe.removeAlpha().raw().toBuffer({ resolveWithObject: true });
      w = ri.width; h = ri.height;
      pngBuf = await sharp(data, { raw: { width: w, height: h, channels: 3 } })
        .png({ compressionLevel: 6 }).toBuffer();
    }
    const rec = await savePreparedPng(pngBuf, w, h, hasAlpha);
    imgCache.set(cacheKey, rec);
    return rec;
  };

  // Prepare per-canonical-material glTF texture bindings (merging separate alphaTex / packing ORM!)
  const matPrepared = new Array(manifest.materials.length);
  for (let mi = 0; mi < manifest.materials.length; mi++) {
    const m = manifest.materials[mi];
    if (m.isWater) {
      matPrepared[mi] = {
        ...m,
        bcRec: null,
        norRec: waterNormalRec,
        mrRec: null,
        emitRec: null,
        effectiveAlphaMode: "OPAQUE",
      };
      continue;
    }

    let bcRec = null;
    let effectiveAlphaMode = m.alphaMode;
    if (m.baseColorTex && m.alphaTex && m.baseColorTex !== m.alphaTex) {
      // Combine RGB from baseColorTex + Alpha from alphaTex with edge-bleed!
      const tier = m.tier;
      const maxDim = TIER_MAX_DIM[tier] ?? 512;
      const bInfo = manifest.images[m.baseColorTex];
      const aInfo = manifest.images[m.alphaTex];
      const targetSz = Math.min(maxDim, Math.max(bInfo?.width ?? 512, bInfo?.height ?? 512));
      const { data: rgb } = await sharp(join(GOV_DIR, "raw-images", bInfo.file))
        .resize(targetSz, targetSz, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const { data: alp } = await sharp(join(GOV_DIR, "raw-images", aInfo.file))
        .resize(targetSz, targetSz, { fit: "fill" }).grayscale().raw().toBuffer({ resolveWithObject: true });
      const rgba = new Uint8Array(targetSz * targetSz * 4);
      for (let i = 0; i < targetSz * targetSz; i++) {
        rgba[i * 4] = rgb[i * 3];
        rgba[i * 4 + 1] = rgb[i * 3 + 1];
        rgba[i * 4 + 2] = rgb[i * 3 + 2];
        rgba[i * 4 + 3] = alp[i];
      }
      const lifted = m.isFoliage ? liftDarkFoliageRgba(rgba) : rgba;
      const bled = bleedRgbaOverAlpha(lifted, targetSz, targetSz, 6);
      const pngBuf = await sharp(Buffer.from(bled.buffer, bled.byteOffset, bled.byteLength), {
        raw: { width: targetSz, height: targetSz, channels: 4 }
      }).png({ compressionLevel: 6 }).toBuffer();
      bcRec = await savePreparedPng(pngBuf, targetSz, targetSz, true);
      effectiveAlphaMode = "MASK";
    } else if (m.baseColorTex) {
      const mode = m.alphaMode === "MASK" ? (m.isFoliage ? "rgba_foliage" : "rgba_bleed") : "rgb";
      bcRec = await loadPreparedSingle(m.baseColorTex, m.tier, mode);
      if (effectiveAlphaMode === "MASK" && !bcRec.hasAlpha) {
        effectiveAlphaMode = "OPAQUE";
      }
    }

    const norTier = m.tier === "T0" ? "T1" : (m.tier === "T1" ? "T2" : "T3");
    const norRec = m.normalTex ? await loadPreparedSingle(m.normalTex, norTier, "rgb") : null;
    const emitRec = m.emissiveTex ? await loadPreparedSingle(m.emissiveTex, "T2", "rgb") : null;

    // Pack ORM if roughnessTex or metallicTex exists
    // Plan C: Sanitize broken metallic=1.0 ORM maps on painted steel/containers/buildings (fixes pitch-black Port containers!)
    let mrRec = null;
    const isTrueBareMetal = /chrome|mirror|steel_rail|rail_steel|silver|gold|brass|aluminum|blade|stainless/i.test(m.name || "");
    if (m.roughnessTex || m.metallicTex) {
      if (m.roughnessTex === m.metallicTex && m.roughnessTex) {
        // Inspect glTF metallicRoughness texture (G=rough, B=metal) and clamp broken B=255 painted surfaces!
        const sInfo = manifest.images[m.roughnessTex];
        const maxDim = TIER_MAX_DIM[norTier] ?? 512;
        const sz = Math.min(maxDim, Math.max(sInfo?.width ?? 256, 256));
        const { data: rawOrm, info: oi } = await sharp(join(GOV_DIR, "raw-images", sInfo.file))
          .resize(sz, sz, { fit: "inside", withoutEnlargement: true })
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        let sumB = 0;
        const nPx = oi.width * oi.height;
        for (let i = 0; i < nPx; i++) sumB += rawOrm[i * 3 + 2];
        const meanB = nPx > 0 ? sumB / nPx : 0;
        if (!isTrueBareMetal && meanB > 180) {
          // Broken metallic=1.0 ORM on painted corrugated containers / architecture -> clamp metallic<=0.18, roughness>=0.40!
          const fixed = Buffer.from(rawOrm);
          for (let i = 0; i < nPx; i++) {
            const o = i * 3;
            fixed[o] = 255;
            fixed[o + 1] = Math.max(fixed[o + 1], 102); // roughness >= 0.40
            fixed[o + 2] = Math.min(46, Math.round(fixed[o + 2] * 0.16)); // metallic <= 0.18
          }
          const pngBuf = await sharp(fixed, { raw: { width: oi.width, height: oi.height, channels: 3 } })
            .png({ compressionLevel: 6 })
            .toBuffer();
          mrRec = await savePreparedPng(pngBuf, oi.width, oi.height, false);
        } else {
          mrRec = await loadPreparedSingle(m.roughnessTex, norTier, "rgb");
        }
      } else {
        const srcKey = m.roughnessTex || m.metallicTex;
        const sInfo = manifest.images[srcKey];
        const sz = Math.min(TIER_MAX_DIM[norTier] ?? 512, Math.max(sInfo?.width ?? 256, 256));
        const rGray = m.roughnessTex
          ? (await sharp(join(GOV_DIR, "raw-images", manifest.images[m.roughnessTex].file)).resize(sz, sz, { fit: "fill" }).grayscale().raw().toBuffer())
          : null;
        const mGray = m.metallicTex
          ? (await sharp(join(GOV_DIR, "raw-images", manifest.images[m.metallicTex].file)).resize(sz, sz, { fit: "fill" }).grayscale().raw().toBuffer())
          : null;
        const orm = Buffer.allocUnsafe(sz * sz * 3);
        const rConst = Math.round(m.roughnessFactor * 255);
        const mConst = Math.round(m.metallicFactor * 255);
        for (let i = 0; i < sz * sz; i++) {
          orm[i * 3] = 255;
          orm[i * 3 + 1] = rGray ? rGray[i] : rConst;
          orm[i * 3 + 2] = mGray ? mGray[i] : mConst;
        }
        const pngBuf = await sharp(orm, { raw: { width: sz, height: sz, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
        mrRec = await savePreparedPng(pngBuf, sz, sz, false);
      }
    }

    matPrepared[mi] = {
      ...m,
      bcRec,
      norRec,
      mrRec,
      emitRec,
      effectiveAlphaMode,
      effectiveFoliage: Boolean(m.isFoliage && effectiveAlphaMode === "MASK"),
    };
  }

  let totalGovMp = 0;
  for (const r of preparedFiles.values()) totalGovMp += (r.width * r.height) / 1e6;
  console.log(`    Prepared ${preparedFiles.size} unique PNGs (${totalGovMp.toFixed(1)} MP vs 2,317.3 MP raw — ${(2317.3 / Math.max(totalGovMp, 1)).toFixed(1)}x reduction!)`);

  // -----------------------------------------------------------------------
  // Stage 3B: R1 Foliage Cutout Optimization on Tree Leaf-Card Primitives!
  // -----------------------------------------------------------------------
  console.log("[prepare-v6] Stage 3B: Applying R1 Foliage Cutout Trimming & Coverage Preservation...");
  const optimizedProtoPrims = new Map(); // "protoName:primIdx" -> { pos, norm, uv, idx }
  let r1OptimizedPrims = 0, r1SavedTris = 0;
  for (const [pName, proto] of Object.entries(manifest.prototypes)) {
    if (!proto.isTree) continue;
    for (let pi = 0; pi < proto.primitives.length; pi++) {
      const prim = proto.primitives[pi];
      const mp = matPrepared[prim.mat];
      if (!mp?.effectiveFoliage || !mp.bcRec?.hasAlpha) continue;
      const pos = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + prim.posOff, prim.posBytes / 4);
      const norm = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + prim.normOff, prim.normBytes / 4);
      const uv = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + prim.uvOff, prim.uvBytes / 4);
      const idx = new Uint32Array(protoBuf.buffer, protoBuf.byteOffset + prim.idxOff, prim.idxBytes / 4);
      // Count disconnected card islands — only run card optimizer on multi-card canopies (>= 24 islands)!
      const vc = pos.length / 3;
      const par = new Int32Array(vc); for (let i = 0; i < vc; i++) par[i] = i;
      const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
      for (let i = 0; i < idx.length; i += 3) {
        const a = find(idx[i]), b = find(idx[i + 1]), c = find(idx[i + 2]);
        if (a !== b) par[b] = a; if (a !== c) par[c] = a;
      }
      const roots = new Set(); for (let i = 0; i < vc; i++) roots.add(find(i));
      const avgTrisPerIsland = prim.tris / Math.max(1, roots.size);
      // Only run flat 2-tri card optimizer on true flat leaf-card canopies (<= 6 tris/island),
      // never collapse curved 3D palm fronds or sculpted multi-segment branch meshes!
      if (roots.size < 24 || avgTrisPerIsland > 6.0) continue;
      try {
        const alphaMask = decodePngAlphaMask(mp.bcRec.buf);
        const res = optimizeFoliageCards(
          { pos, norm, uv, idx },
          {
            maxCards: Math.min(4800, roots.size),
            curved: false,
            alphaMask,
            alphaCutoff: mp.alphaCutoff ?? 0.30,
            padTexels: 2,
            targetCoverage: 1.16,
            minCardScale: 1.0,
            maxCardScale: 1.38
          }
        );
        if (res.stats.outputTriangles >= 12 && res.stats.outputTriangles <= prim.tris) {
          optimizedProtoPrims.set(`${pName}:${pi}`, res.mesh);
          r1OptimizedPrims++;
          r1SavedTris += prim.tris - res.stats.outputTriangles;
          console.log(
            `    R1 Cutout ${pName}[${pi}]: ${prim.tris} -> ${res.stats.outputTriangles} tris ` +
            `(trimArea=${res.stats.avgTrimAreaRatio}, scale=${res.stats.cardScale})`
          );
        }
      } catch (err) {
        console.warn(`    R1 Cutout skipped on ${pName}[${pi}]: ${err.message}`);
      }
    }
  }
  console.log(`    R1 Cutout done: optimized ${r1OptimizedPrims} tree canopy primitives (saved ${r1SavedTris.toLocaleString()} unique tris)`);

  // -----------------------------------------------------------------------
  // Helper: Build Clean glTF 2.0 Subdomain GLB
  // -----------------------------------------------------------------------
  function createGlbBuilder() {
    const bin = new BinaryCollector();
    const doc = {
      asset: { version: "2.0", generator: "EEngine Metropolis v6.1 Governance Pipeline" },
      scene: 0,
      scenes: [{ nodes: [] }],
      nodes: [],
      meshes: [],
      materials: [],
      textures: [],
      images: [],
      samplers: [
        { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }, // 0: repeat bilinear mip
        { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }, // 1: clamp-to-edge (VT terrain)
        { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }, // 2: nearest (palette swatch)
      ],
      accessors: [],
      bufferViews: [],
      buffers: [],
    };
    const texMap = new Map();
    const matMap = new Map(); // canonMatIdx -> local glTF matIdx

    const addPngTex = (key, pngBuf, samplerIdx = 0) => {
      const k = `${key}:${samplerIdx}`;
      if (texMap.has(k)) return texMap.get(k);
      const sl = bin.append(pngBuf, 4);
      const bv = doc.bufferViews.length;
      doc.bufferViews.push({ buffer: 0, byteOffset: sl.offset, byteLength: sl.bytes });
      const im = doc.images.length;
      doc.images.push({ bufferView: bv, mimeType: "image/png", name: key });
      const ti = doc.textures.length;
      doc.textures.push({ sampler: samplerIdx, source: im });
      texMap.set(k, ti);
      return ti;
    };

    const addCanonMat = (cIdx) => {
      if (matMap.has(cIdx)) return matMap.get(cIdx);
      const mp = matPrepared[cIdx];
      const isPal = mp.baseColorTex && manifest.images[mp.baseColorTex]?.isPalette;
      const samp = isPal ? 2 : 0;
      const pbr = {
        baseColorFactor: mp.bcRec ? [mp.baseColorFactor[0], mp.baseColorFactor[1], mp.baseColorFactor[2], 1.0] : mp.baseColorFactor,
        metallicFactor: mp.mrRec ? 1.0 : mp.metallicFactor,
        roughnessFactor: mp.mrRec ? 1.0 : mp.roughnessFactor,
      };
      if (mp.bcRec) pbr.baseColorTexture = { index: addPngTex(mp.bcRec.hash, mp.bcRec.buf, samp) };
      if (mp.mrRec) pbr.metallicRoughnessTexture = { index: addPngTex(mp.mrRec.hash, mp.mrRec.buf, 0) };
      const gmat = {
        name: mp.name,
        pbrMetallicRoughness: pbr,
        alphaMode: mp.effectiveAlphaMode,
        ...(mp.effectiveAlphaMode === "MASK" ? { alphaCutoff: mp.alphaCutoff } : {}),
        doubleSided: mp.doubleSided,
      };
      if (mp.norRec) gmat.normalTexture = { index: addPngTex(mp.norRec.hash, mp.norRec.buf, 0), scale: mp.normalScale };
      if (mp.emitRec) {
        gmat.emissiveTexture = { index: addPngTex(mp.emitRec.hash, mp.emitRec.buf, 0) };
        gmat.emissiveFactor = mp.emissiveFactor.map((v) => Math.min(v, 1.0));
      } else if (mp.emissiveFactor.some((v) => v > 0.01)) {
        gmat.emissiveFactor = mp.emissiveFactor.map((v) => Math.min(v, 1.0));
      }
      const li = doc.materials.length;
      doc.materials.push(gmat);
      matMap.set(cIdx, li);
      return li;
    };

    const addPrimitive = (pos, norm, uv, idx, localMatIdx) => {
      const vc = pos.length / 3;
      const ic = idx.length;
      let mn0 = Infinity, mn1 = Infinity, mn2 = Infinity;
      let mx0 = -Infinity, mx1 = -Infinity, mx2 = -Infinity;
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i], y = pos[i + 1], z = pos[i + 2];
        if (x < mn0) mn0 = x; if (x > mx0) mx0 = x;
        if (y < mn1) mn1 = y; if (y > mx1) mx1 = y;
        if (z < mn2) mn2 = z; if (z > mx2) mx2 = z;
      }
      const sP = bin.append(pos, 4);
      const sN = bin.append(norm, 4);
      const sU = bin.append(uv, 4);
      const sI = bin.append(idx, 4);

      const bvP = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: sP.offset, byteLength: sP.bytes, target: 34962 });
      const bvN = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: sN.offset, byteLength: sN.bytes, target: 34962 });
      const bvU = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: sU.offset, byteLength: sU.bytes, target: 34962 });
      const bvI = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: sI.offset, byteLength: sI.bytes, target: 34963 });

      const aP = doc.accessors.length; doc.accessors.push({ bufferView: bvP, componentType: 5126, count: vc, type: "VEC3", min: [mn0, mn1, mn2], max: [mx0, mx1, mx2] });
      const aN = doc.accessors.length; doc.accessors.push({ bufferView: bvN, componentType: 5126, count: vc, type: "VEC3" });
      const aU = doc.accessors.length; doc.accessors.push({ bufferView: bvU, componentType: 5126, count: vc, type: "VEC2" });
      const aI = doc.accessors.length; doc.accessors.push({ bufferView: bvI, componentType: 5125, count: ic, type: "SCALAR" });

      return { attributes: { POSITION: aP, NORMAL: aN, TEXCOORD_0: aU }, indices: aI, material: localMatIdx };
    };

    const finalize = () => {
      doc.scenes[0].nodes = doc.nodes.map((_, i) => i);
      doc.buffers = [{ byteLength: bin.byteLength }];
      return { doc, bytes: buildGlbFromChunks(doc, bin.chunks, bin.byteLength) };
    };

    return { doc, addPngTex, addCanonMat, addPrimitive, finalize };
  }

  // -----------------------------------------------------------------------
  // Stage 3C: Build & Incrementally Cook All 6 Independent Subdomains!
  // -----------------------------------------------------------------------
  const SUB_SPECS = [
    { name: "01_terrain",       cellSize: 640,  virtualMaterials: ["Mat_Metropolis_Terrain_v7"] },
    { name: "02_infra",         cellSize: 256,  virtualMaterials: null },
    { name: "03_urban_cbd",     cellSize: 512,  virtualMaterials: null },
    { name: "04_port_industry", cellSize: 512,  virtualMaterials: null },
    { name: "05_suburbs_props", cellSize: 768,  virtualMaterials: null },
    { name: "06_foliage_trees", cellSize: 1024, virtualMaterials: null },
  ];

  const subMeta = []; // tracks local material/model mapping per subdomain for exact composition offsets!
  const treeProtoLocalMeshIdx = new Map(); // protoName -> local meshIdx inside 06_foliage_trees
  const terrainDetailMeans = JSON.parse(await readFile(join(GOV_DIR, "terrain-vt", "terrain-detail-means.json"), "utf8"));

  for (const spec of SUB_SPECS) {
    const tSub = performance.now();
    const glbPath = join(SUB_GLB_DIR, `${spec.name}.glb`);
    const relDir  = join(SUB_REL_DIR, spec.name);
    const gb = createGlbBuilder();

    if (spec.name === "01_terrain") {
      const vtDir = join(GOV_DIR, "terrain-vt");
      const [
        albPng, nor4kPng, splatOrmPng,
        gAlbPng, gNorPng, fAlbPng, fNorPng, rAlbPng, rNorPng,
      ] = await Promise.all([
        readFile(join(vtDir, "terrain_8k_albedo.png")),
        readFile(join(vtDir, "terrain_4k_normal.png")),
        readFile(join(vtDir, "terrain_2k_splat_orm.png")),
        readFile(join(vtDir, "detail_grass_albedo.png")),
        readFile(join(vtDir, "detail_grass_normal.png")),
        readFile(join(vtDir, "detail_forest_albedo.png")),
        readFile(join(vtDir, "detail_forest_normal.png")),
        readFile(join(vtDir, "detail_rock_albedo.png")),
        readFile(join(vtDir, "detail_rock_normal.png")),
      ]);
      // Resident normal AVIF has a 4 MiB per-item cap; downsample 4K normal to crisp 2K (2048x2048)
      const norPng = await sharp(nor4kPng).resize(2048, 2048, { kernel: "lanczos3" }).png({ compressionLevel: 6 }).toBuffer();
      const tAlb   = gb.addPngTex("terrain_8k_vt_alb", albPng, 1);
      const tNor   = gb.addPngTex("terrain_2k_vt_nor", norPng, 1);
      const tSplat = gb.addPngTex("terrain_2k_splat_orm", splatOrmPng, 1);
      const matIdx = gb.doc.materials.length;
      gb.doc.materials.push({
        name: "Mat_Metropolis_Terrain_v7",
        pbrMetallicRoughness: {
          baseColorTexture: { index: tAlb }, baseColorFactor: [1, 1, 1, 1],
          metallicRoughnessTexture: { index: tSplat }, metallicFactor: 1.0, roughnessFactor: 1.0,
        },
        normalTexture: { index: tNor, scale: 1.20 },
        alphaMode: "OPAQUE",
        doubleSided: false,
      });
      for (const tile of manifest.terrainTiles) {
        const pos  = new Float32Array(terrBuf.buffer, terrBuf.byteOffset + tile.posOff,  tile.posBytes / 4);
        const norm = new Float32Array(terrBuf.buffer, terrBuf.byteOffset + tile.normOff, tile.normBytes / 4);
        const uv   = new Float32Array(terrBuf.buffer, terrBuf.byteOffset + tile.uvOff,   tile.uvBytes / 4);
        const idx  = new Uint32Array(terrBuf.buffer,  terrBuf.byteOffset + tile.idxOff,  tile.idxBytes / 4);
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({ name: tile.name, primitives: [gb.addPrimitive(pos, norm, uv, idx, matIdx)] });
        gb.doc.nodes.push({ name: tile.name, mesh: mIdx });
      }
      // 3 cooked 1K CC0 Detail PBR carrier materials (Schema6 Resident BC7/BC5) on tiny underground 2cm
      // carrier triangles placed right in the initial camera cells so they stream resident on Frame 1!
      const detailSpecs = [
        ["terrain_detail_grass",  gAlbPng, gNorPng],
        ["terrain_detail_forest", fAlbPng, fNorPng],
        ["terrain_detail_rock",   rAlbPng, rNorPng],
      ];
      for (const [dName, dAlb, dNor] of detailSpecs) {
        const dMatIdx = gb.doc.materials.length;
        gb.doc.materials.push({
          name: dName,
          pbrMetallicRoughness: {
            baseColorTexture: { index: gb.addPngTex(`${dName}_alb`, dAlb, 0) },
            baseColorFactor: [1, 1, 1, 1],
            metallicFactor: 0.0,
            roughnessFactor: 0.88,
          },
          normalTexture: { index: gb.addPngTex(`${dName}_nor`, dNor, 0), scale: 1.0 },
          alphaMode: "OPAQUE",
          doubleSided: false,
        });
        // Place tiny buried 4cm carrier triangles at startup sightline (Port Overview) AND central city
        const cPos = new Float32Array([
          920.00, -14.0, 860.00,  920.04, -14.0, 860.00,  920.02, -14.0, 860.04,
            0.00, -14.0,   0.00,    0.04, -14.0,   0.00,    0.02, -14.0,   0.04,
        ]);
        const cNorm = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
        const cUv   = new Float32Array([0, 0, 1, 0, 0.5, 1, 0, 0, 1, 0, 0.5, 1]);
        const cIdx  = new Uint32Array([0, 2, 1, 3, 5, 4]);
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({ name: `${dName}_carrier`, primitives: [gb.addPrimitive(cPos, cNorm, cUv, cIdx, dMatIdx)] });
        gb.doc.nodes.push({ name: `${dName}_carrier`, mesh: mIdx });
      }
    } else if (spec.name === "02_infra") {
      for (const chunk of manifest.infraChunks) {
        const prims = [];
        for (const pr of chunk.primitives) {
          const pos  = new Float32Array(infraBuf.buffer, infraBuf.byteOffset + pr.posOff,  pr.posBytes / 4);
          const norm = new Float32Array(infraBuf.buffer, infraBuf.byteOffset + pr.normOff, pr.normBytes / 4);
          const uv   = new Float32Array(infraBuf.buffer, infraBuf.byteOffset + pr.uvOff,   pr.uvBytes / 4);
          const idx  = new Uint32Array(infraBuf.buffer,  infraBuf.byteOffset + pr.idxOff,  pr.idxBytes / 4);
          prims.push(gb.addPrimitive(pos, norm, uv, idx, gb.addCanonMat(pr.mat)));
        }
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({ name: chunk.name, primitives: prims });
        gb.doc.nodes.push({ name: chunk.name, mesh: mIdx });
      }
      // Include Water_PacificBay, Water_CentralLake & Water_AlpineTarn cleanly with glossy ripple-normal PBR water!
      for (const wName of ["Water_PacificBay", "Water_CentralLake", "Water_AlpineTarn"]) {
        const wp = manifest.prototypes[wName];
        if (!wp || !wp.primitives.length) continue;
        const pr = wp.primitives[0];
        const pos  = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.posOff,  pr.posBytes / 4);
        const norm = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.normOff, pr.normBytes / 4);
        const idx  = new Uint32Array(protoBuf.buffer,  protoBuf.byteOffset + pr.idxOff,  pr.idxBytes / 4);
        // Generate crisp 24m world-space ripple UVs
        const uv = new Float32Array((pos.length / 3) * 2);
        for (let vi = 0; vi < pos.length / 3; vi++) {
          uv[vi * 2]     = pos[vi * 3] * 0.042;
          uv[vi * 2 + 1] = pos[vi * 3 + 2] * 0.042;
        }
        const isLake = wName === "Water_CentralLake", isAlpine = wName === "Water_AlpineTarn";
        const wMatIdx = gb.doc.materials.length;
        gb.doc.materials.push({
          name: `Mat_${wName}`,
          pbrMetallicRoughness: {
            baseColorFactor: isAlpine ? [0.045, 0.24, 0.28, 1.0] : (isLake ? [0.015, 0.072, 0.095, 1.0] : [0.014, 0.078, 0.118, 1.0]),
            metallicFactor: 0.06,
            roughnessFactor: isLake ? 0.035 : 0.065,
          },
          normalTexture: { index: gb.addPngTex(waterNormalRec.hash, waterNormalRec.buf, 0), scale: isLake ? 0.16 : 0.34 },
          alphaMode: "OPAQUE",
          doubleSided: false,
        });
        const mIdx = gb.doc.meshes.length;
        gb.doc.meshes.push({ name: wName, primitives: [gb.addPrimitive(pos, norm, uv, idx, wMatIdx)] });
        gb.doc.nodes.push({ name: wName, mesh: mIdx });
      }
    } else {
      const SKIP_PROTOS = new Set(["Atmo_CoastalHaze", "Terrain_CoastalBasin", "Water_PacificBay", "Water_CentralLake", "Water_AlpineTarn"]);
      const placements = (manifest.placements[spec.name] ?? []).filter((pl) => !SKIP_PROTOS.has(pl.proto));
      const protoToMeshIdx = new Map();
      for (const pl of placements) {
        let mIdx = protoToMeshIdx.get(pl.proto);
        if (mIdx === undefined) {
          const proto = manifest.prototypes[pl.proto];
          const prims = [];
          for (let pi = 0; pi < proto.primitives.length; pi++) {
            const pr = proto.primitives[pi];
            const mp = matPrepared[pr.mat];
            // Strip Land_SydneyOpera's bogus 2-tri black backdrop quad (material_9)
            if (pl.proto === "Land_SydneyOpera" && pr.tris <= 4 && mp.name === "material_9") {
              console.log(`    Stripped Land_SydneyOpera bogus ${pr.tris}-tri backdrop prim[${pi}] (${mp.name})`);
              continue;
            }
            const opt = optimizedProtoPrims.get(`${pl.proto}:${pi}`);
            const pos  = opt ? opt.pos  : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.posOff,  pr.posBytes / 4);
            const norm = opt ? opt.norm : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.normOff, pr.normBytes / 4);
            const uv   = opt ? opt.uv   : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.uvOff,   pr.uvBytes / 4);
            const idx  = opt ? opt.idx  : new Uint32Array(protoBuf.buffer,  protoBuf.byteOffset + pr.idxOff,  pr.idxBytes / 4);
            prims.push(gb.addPrimitive(pos, norm, uv, idx, gb.addCanonMat(pr.mat)));
          }
          mIdx = gb.doc.meshes.length;
          gb.doc.meshes.push({ name: pl.proto, primitives: prims });
          protoToMeshIdx.set(pl.proto, mIdx);
          if (spec.name === "06_foliage_trees") treeProtoLocalMeshIdx.set(pl.proto, mIdx);
        }
        gb.doc.nodes.push({ mesh: mIdx, translation: pl.t, rotation: pl.r, scale: pl.s });
      }
    }

    const { doc: subDoc, bytes: glbBytes } = gb.finalize();
    const glbHash = `${sha256(glbBytes)}:cell${spec.cellSize}`;
    const stampPath = join(relDir, ".source-glb-hash");
    const canReuse = existsSync(join(relDir, "release.json"))
      && existsSync(join(relDir, "geometry-cook.json"))
      && existsSync(stampPath)
      && (await readFile(stampPath, "utf8")).trim() === glbHash;

    await writeFile(glbPath, glbBytes);
    console.log(
      `[prepare-v6] Subdomain ${spec.name}: ${(glbBytes.byteLength / 1048576).toFixed(1)} MiB GLB ` +
      `(${subDoc.meshes.length} meshes, ${subDoc.nodes.length.toLocaleString()} nodes, ${subDoc.materials.length} mats) ` +
      `${canReuse ? "[CACHE HIT — skipping recook]" : "-> cooking..."}`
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
        virtualMaterials: spec.virtualMaterials,
        cookMode: "fixed",
        profile: "ship",
        layout: "locality",
        startupIndex: false,
        spatialCellSize: spec.cellSize,
        assemblyBaseBytes: 1280 * 1024 * 1024,
        domainCapacityBytes: 1536 * 1024 * 1024,
        memoryLimit: 4096 * 1024 * 1024,
        assemblyMemoryBudget: 4096 * 1024 * 1024,
      });
      await writeFile(stampPath, glbHash + "\n");
    }

    // Read verified release & exact local material/model mapping for composition!
    const verified = await verifyAssetRelease(relDir);
    const sceneProd = JSON.parse((await readBlob(relDir, verified.rows, verified.root.scene)).toString("utf8"));
    const matProd   = JSON.parse((await readBlob(relDir, verified.rows, sceneProd.material)).toString("utf8"));
    const geomCook  = JSON.parse(await readFile(join(relDir, "geometry-cook.json"), "utf8"));

    const liveGltfMats = [...new Set(geomCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))].sort((a, b) => a - b);
    assert.equal(liveGltfMats.length, matProd.instances.length, `${spec.name}: live materials mismatch`);
    const gltfToLocalMat = new Map(liveGltfMats.map((gi, slot) => [gi, slot]));

    const localFoliageMats = [];
    const localEmissiveMats = [];
    const localTerrainMats = {};
    for (let slot = 0; slot < liveGltfMats.length; slot++) {
      const gm = subDoc.materials[liveGltfMats[slot]];
      if (gm.alphaMode === "MASK") localFoliageMats.push(slot);
      if (gm.emissiveTexture || (gm.emissiveFactor && gm.emissiveFactor.some((v) => v > 0.01))) {
        localEmissiveMats.push(slot);
      }
      if (gm.name === "Mat_Metropolis_Terrain_v7") localTerrainMats.main = slot;
      else if (gm.name === "terrain_detail_grass") localTerrainMats.detailGrass = slot;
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

    subMeta.push({
      name: spec.name,
      relDir,
      materialCount: matProd.instances.length,
      modelCount: sceneProd.models.length,
      localFoliageMats,
      localEmissiveMats,
      localTerrainMats,
      localMeshToModels,
    });
    console.log(
      `    Done ${spec.name} in ${((performance.now() - tSub) / 1000).toFixed(1)}s ` +
      `(models=${sceneProd.models.length}, mats=${matProd.instances.length}, cells=${sceneProd.cellCount}, placements=${sceneProd.placements.toLocaleString()})`
    );
  }

  // -----------------------------------------------------------------------
  // Stage 3D: Zero-Recook Composition + Locality Repack + Atomic Publish
  // -----------------------------------------------------------------------
  if (!flags.has("--skip-compose") || !existsSync(join(COOKED_DIR, "release.json"))) {
    console.log("[prepare-v7] Stage 3D: Composing 6 verified sub-releases + Publish...");
    await rm(COMP_DIR, { recursive: true, force: true });
    await composeAssetReleases(subMeta.map((s) => s.relDir), COMP_DIR);
    if (flags.has("--fast-compose")) {
      console.log("[prepare-v7] --fast-compose: Publishing composed release directly (skipping locality repack)...");
      await publishScenePackage(COMP_DIR, COOKED_DIR, { prune: true });
    } else {
      await rm(REPACK_DIR, { recursive: true, force: true });
      await repackAssetRelease(COMP_DIR, REPACK_DIR, {
        layout: "locality",
        startupIndex: true,
        publicationConcurrency: 8,
      });
      await publishScenePackage(REPACK_DIR, COOKED_DIR, { prune: true });
    }
    await copyFile(join(GOV_DIR, "ground-cover-baked.json"), join(COOKED_DIR, "ground-cover-baked.json"));
    await copyFile(join(GOV_DIR, "ground-cover-baked.bin.gz"), join(COOKED_DIR, "ground-cover-baked.bin.gz"));
  } else {
    console.log("[prepare-v7] Stage 3D: Reusing published release.json in", COOKED_DIR);
  }

  const finalVerified = await verifyAssetRelease(COOKED_DIR);
  const finalScene    = JSON.parse((await readBlob(COOKED_DIR, finalVerified.rows, finalVerified.root.scene)).toString("utf8"));

  // Compute exact composed (materialBase, modelBase) offsets matching compose-asset-releases.mjs
  const foliageMaterialIndices = [];
  const emissiveMaterialIndices = [];
  const terrainMaterialIndices = {};
  let matBase = 0, modelBase = 0;
  let foliageModelBase = 0;
  let foliageSubMeta = null;
  for (const sm of subMeta) {
    for (const f of sm.localFoliageMats) foliageMaterialIndices.push(matBase + f);
    for (const e of sm.localEmissiveMats) emissiveMaterialIndices.push(matBase + e);
    for (const [tk, tv] of Object.entries(sm.localTerrainMats ?? {})) {
      terrainMaterialIndices[tk] = matBase + tv;
    }
    if (sm.name === "06_foliage_trees") {
      foliageModelBase = modelBase;
      foliageSubMeta = sm;
    }
    matBase += sm.materialCount;
    modelBase += sm.modelCount;
  }
  assert.equal(modelBase, finalScene.models.length, "Composed total models mismatch");

  // -----------------------------------------------------------------------
  // Stage 3E: R4 Multi-Species Octahedral Impostor WebGPU Bake (All Real Trees!)
  // -----------------------------------------------------------------------
  const foliageCounts = new Map();
  for (const pl of manifest.placements["06_foliage_trees"]) {
    foliageCounts.set(pl.proto, (foliageCounts.get(pl.proto) ?? 0) + 1);
  }
  const treeSpecies = [...foliageCounts.entries()]
    .filter(([name, cnt]) => manifest.prototypes[name]?.isTree && cnt >= 30)
    .sort((a, b) => b[1] - a[1])
    .map(([name, cnt]) => ({ name, count: cnt, localMeshIdx: treeProtoLocalMeshIdx.get(name) }));

  let bakedImpostorMeta;
  if (
    !flags.has("--skip-impostors") ||
    !existsSync(join(COOKED_DIR, "impostors-meta.json")) ||
    !existsSync(join(COOKED_DIR, "impostors-atlas.bin.gz"))
  ) {
    console.log(
      `[prepare-v6] Stage 3E: Baking ${treeSpecies.length} botanical tree species Octahedral Impostors ` +
      `(12x12 @ 128px, 2x2 SSAA + 144-ray AO + 16^3 volume) on Headless Chrome WebGPU...`
    );
    const { createServer } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href
    );
    const { chromium } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href
    );

    const gridSize = 12;
    const cellSize = 128; // 12x12 @ 128px = 1536x1536 (144 angles, all 7 mips divisible by 4 for crisp R4 BC7!)
    const atlasSize = gridSize * cellSize;
    const planeBytes = atlasSize * atlasSize * 4;
    const canopyVolumeBytes = 16 * 16 * 16 * 2;
    const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;
    const layerBuffers = new Array(treeSpecies.length);
    const layerMetas = new Array(treeSpecies.length);

    const bakerGeom = new BinaryCollector();
    const bakerMaterials = {};
    const impostorSpecs = treeSpecies.map((sp, layerIndex) => {
      const proto = manifest.prototypes[sp.name];
      let alphaCutoff = 0.30;
      const submeshes = proto.primitives.map((pr, pi) => {
        const opt = optimizedProtoPrims.get(`${sp.name}:${pi}`);
        const pos  = opt ? opt.pos  : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.posOff,  pr.posBytes / 4);
        const norm = opt ? opt.norm : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.normOff, pr.normBytes / 4);
        const uv   = opt ? opt.uv   : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.uvOff,   pr.uvBytes / 4);
        const idx  = opt ? opt.idx  : new Uint32Array(protoBuf.buffer,  protoBuf.byteOffset + pr.idxOff,  pr.idxBytes / 4);
        const mp = matPrepared[pr.mat];
        const mKey = `m_${pr.mat}`;
        if (!bakerMaterials[mKey]) {
          bakerMaterials[mKey] = {
            albedoFile: mp.bcRec ? mp.bcRec.file : null,
            normalFile: mp.norRec ? mp.norRec.file : null,
            baseColorFactor: mp.bcRec ? [mp.baseColorFactor[0], mp.baseColorFactor[1], mp.baseColorFactor[2], 1.0] : mp.baseColorFactor,
            roughnessFactor: mp.roughnessFactor,
            isFoliage: mp.effectiveFoliage,
            alphaCutoff: mp.alphaCutoff ?? 0.30,
          };
        }
        if (mp.effectiveFoliage) alphaCutoff = mp.alphaCutoff ?? 0.30;
        const pS = bakerGeom.append(pos, 4);
        const nS = bakerGeom.append(norm, 4);
        const uS = bakerGeom.append(uv, 4);
        const iS = bakerGeom.append(idx, 4);
        return {
          name: `${sp.name}_${pi}`,
          material: mKey,
          posOff: pS.offset, posBytes: pS.bytes,
          normOff: nS.offset, normBytes: nS.bytes,
          uvOff: uS.offset, uvBytes: uS.bytes,
          idxOff: iS.offset, idxBytes: iS.bytes,
        };
      });
      return { layerIndex, name: sp.name, localMeshIdx: sp.localMeshIdx, alphaCutoff, submeshes };
    });

    const bakerJobSpec = { gridSize, cellSize, materials: bakerMaterials, impostors: impostorSpecs };
    const bakerGeomBuf = Buffer.concat(bakerGeom.chunks);

    const engineSrcRoot = resolve(root, "engine/src").replaceAll("\\", "/");
    const bakerTsCode = `
import {
  DataType, DrawSide, Geometry, Renderer, StandardMaterial, Texture, TextureImage, TransparencyMode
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
  const getMat = async (mKey: string): Promise<StandardMaterial> => {
    if (matCache.has(mKey)) return matCache.get(mKey)!;
    const info = spec.materials[mKey];
    const mat = new StandardMaterial();
    mat.name = mKey;
    if (info.albedoFile) mat.texture_albedo = await loadTexture("/__prepared-tex/" + info.albedoFile, true);
    if (info.normalFile) mat.texture_normal = await loadTexture("/__prepared-tex/" + info.normalFile, false);
    mat.diffuse_color.set(info.baseColorFactor[0], info.baseColorFactor[1], info.baseColorFactor[2], info.baseColorFactor[3]);
    mat.roughness_factor = info.roughnessFactor;
    mat.metallic_factor = 0.0;
    if (info.isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = info.alphaCutoff ?? 0.30;
      mat.draw_side = DrawSide.Double;
      mat.translucency_color.set(0.42, 0.58, 0.16, 1);
      mat.translucency_weight = 0.38;
      mat.subsurface_power = 7.0;
      mat.subsurface_thickness = 0.28;
    }
    matCache.set(mKey, mat);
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
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: "metro-v6-bake:" + sub.name }));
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
      localMeshIdx: item.localMeshIdx,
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

    const bakerDir = join(WORK_DIR, "baker-app");
    await mkdir(bakerDir, { recursive: true });
    await writeFile(join(bakerDir, "baker.ts"), bakerTsCode, "utf8");
    await writeFile(
      join(bakerDir, "baker.html"),
      `<!doctype html><html><head><link rel="icon" href="data:,"></head><body><canvas id="c" width="256" height="256"></canvas><script type="module" src="/baker.ts"></script></body></html>`,
      "utf8"
    );

    const bakePlugin = {
      name: "metropolis-v6-baker",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (url.pathname === "/favicon.ico") { res.statusCode = 204; res.end(); return; }
          if (url.pathname === "/__bake-spec.json") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(bakerJobSpec)); return; }
          if (url.pathname === "/__src-pack/geometries.bin") { res.setHeader("Content-Type", "application/octet-stream"); res.end(bakerGeomBuf); return; }
          if (url.pathname.startsWith("/__prepared-tex/")) {
            const fn = url.pathname.slice("/__prepared-tex/".length);
            readFile(join(PREP_TEX, fn))
              .then((buf) => { res.setHeader("Content-Type", "image/png"); res.end(buf); })
              .catch(() => { res.statusCode = 404; res.end("Not found"); });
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
                res.statusCode = 400; res.end(`Expected ${expectedUploadBytes}, got ${body.byteLength}`); return;
              }
              layerBuffers[idx] = body; layerMetas[idx] = meta;
              res.statusCode = 200; res.end("ok");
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
      plugins: [bakePlugin],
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
        ignoreDefaultArgs: ["--enable-unsafe-swiftshader", "--no-sandbox", "--unsafely-disable-devtools-self-xss-warnings"]
      });
      const page = await browser.newPage();
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/baker.html`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => typeof window.__runOfflineImpostorBake === "function", { timeout: 60000 });
      const bakedCount = await page.evaluate(() => window.__runOfflineImpostorBake());
      assert.equal(bakedCount, treeSpecies.length);
      if (errs.length > 0) throw new Error(`Impostor baker errors:\n${errs.join("\n")}`);
    } finally {
      if (browser) await browser.close();
      await server.close();
    }

    const atlasCol = new BinaryCollector();
    const layersOut = [];
    for (let i = 0; i < treeSpecies.length; i++) {
      const buf = layerBuffers[i], m = layerMetas[i];
      assert.ok(buf && m, `Missing impostor layer ${i}`);
      const albS = atlasCol.append(buf.subarray(0, planeBytes), 4);
      const ndS  = atlasCol.append(buf.subarray(planeBytes, planeBytes * 2), 4);
      const ormS = atlasCol.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
      const visS = atlasCol.append(buf.subarray(planeBytes * 3, planeBytes * 4), 4);
      const volS = atlasCol.append(buf.subarray(planeBytes * 4, expectedUploadBytes), 4);
      layersOut.push({
        ...m,
        albedoOffset: albS.offset,
        normalDepthOffset: ndS.offset,
        ormSssOffset: ormS.offset,
        canopyVisOffset: visS.offset,
        canopyVolumeOffset: volS.offset,
        canopyVolumeBytes,
        planeBytes,
      });
    }
    const gzAtlas = gzipSync(Buffer.concat(atlasCol.chunks), { level: 6 });
    await atomicWrite(join(COOKED_DIR, "impostors-atlas.bin.gz"), gzAtlas);
    bakedImpostorMeta = {
      schema: "eengine-octahedral-impostors-v2",
      gridSize, cellSize, atlasSize,
      gzipBytes: gzAtlas.byteLength,
      layers: layersOut,
    };
    await atomicWrite(join(COOKED_DIR, "impostors-meta.json"), JSON.stringify(bakedImpostorMeta, null, 2));
    console.log(`    Baked ${layersOut.length} species ${gridSize}x${gridSize}@${cellSize}px impostors (${(gzAtlas.byteLength / 1048576).toFixed(2)} MiB gzip)`);
  } else {
    bakedImpostorMeta = JSON.parse(await readFile(join(COOKED_DIR, "impostors-meta.json"), "utf8"));
  }

  // Map every baked tree species' composed model indices -> CookedModelImpostorBinding!
  const impostorByModel = {};
  for (const layer of bakedImpostorMeta.layers) {
    const localModels = foliageSubMeta?.localMeshToModels.get(layer.localMeshIdx) ?? [];
    const boundsSphere = [layer.center[0], layer.center[1], layer.center[2], layer.radius];
    for (let i = 0; i < localModels.length; i++) {
      const composedModelIdx = foliageModelBase + localModels[i];
      impostorByModel[String(composedModelIdx)] = i === 0
        ? { layer: layer.layerIndex, boundsSphere }
        : { layer: layer.layerIndex, boundsSphere, follower: true };
    }
  }

  // Write final runtime metadata JSON (`emerald-metropolis-meta.json`)
  const disk = await scanDisk(COOKED_DIR);
  const kindBytes = {};
  for (const row of finalVerified.rows) kindBytes[row.kind] = (kindBytes[row.kind] ?? 0) + row.bytes;
  const gcMeta = JSON.parse(await readFile(join(COOKED_DIR, "ground-cover-baked.json"), "utf8"));

  const metaOut = {
    schema: "eengine-emerald-metropolis-meta-v7",
    releaseId: finalVerified.root.releaseId,
    imageQuality: IMAGE_QUALITY,
    foliageMaterialIndices,
    emissiveMaterialIndices,
    terrainMaterialIndices,
    terrainDetailMeans,
    impostorByModel,
    hasGroundCover: true,
    stats: {
      gridNominal: "v9.0-grand-coastal-island",
      citySpanMeters: 3600,
      terrainSpanMeters: 10000,
      placedBlocks: 236,
      westBankBlocks: 148,
      eastBankBlocks: 88,
      zones: manifest.stats.subdomain_placements,
      buildings: manifest.stats.subdomain_placements["03_urban_cbd"] + manifest.stats.subdomain_placements["04_port_industry"],
      trees: manifest.stats.subdomain_placements["06_foliage_trees"],
      forestTrees: manifest.stats.subdomain_placements["06_foliage_trees"],
      quaySegments: manifest.stats.infra_chunks,
      bridges: 2,
      buses: 1082,
      uniqueMeshes: manifest.stats.unique_prototypes,
      totalNodes: finalScene.placements,
      cookedModels: finalScene.models.length,
      cookedCells: finalScene.cellCount,
      cookedPlacements: finalScene.placements,
      cookedImages: finalScene.images.length,
      instancedTriangles: finalScene.sourceTriangles,
      impostorSpecies: bakedImpostorMeta.layers.length,
      groundCoverFootprints: gcMeta.footprintsRasterized,
      cookSeconds: +((performance.now() - tStart) / 1000).toFixed(1),
      diskTotalBytes: disk.totalBytes,
      startupIndexBytes: finalVerified.root.startup?.bytes ?? 0,
      instanceBytes: kindBytes.instance ?? 0,
      geometryBytes: kindBytes.geometry ?? 0,
      imageBytes: kindBytes.image ?? 0,
      meshSdfBytes: kindBytes["mesh-sdf"] ?? 0,
      impostorGzipBytes: bakedImpostorMeta.gzipBytes,
      groundCoverGzipBytes: gcMeta.gzipBytes,
      governance: manifest.stats,
    },
  };
  await atomicWrite(join(COOKED_DIR, "emerald-metropolis-meta.json"), JSON.stringify(metaOut, null, 2));

  console.log(
    `\n=== GRAND METROPOLIS V6.1 COOK & PUBLISH COMPLETE in ${metaOut.stats.cookSeconds}s ===\n` +
    `  Published Dir  : ${COOKED_DIR}\n` +
    `  Total Disk     : ${(disk.totalBytes / 1048576).toFixed(2)} MiB (${disk.totalFiles} files)\n` +
    `  Cooked Scene   : ${finalScene.cellCount} cells | ${finalScene.models.length} models | ${finalScene.placements.toLocaleString()} placements | ${finalScene.images.length} images\n` +
    `  Expanded Tris  : ${(finalScene.sourceTriangles / 1e6).toFixed(1)}M (${(finalScene.sourceTriangles / 1e8).toFixed(2)} 亿面)\n` +
    `  Breakdown      : img=${((kindBytes.image ?? 0)/1048576).toFixed(1)} MiB, geo=${((kindBytes.geometry ?? 0)/1048576).toFixed(1)} MiB, sdf=${((kindBytes["mesh-sdf"] ?? 0)/1048576).toFixed(1)} MiB, inst=${((kindBytes.instance ?? 0)/1048576).toFixed(1)} MiB\n` +
    `  Foliage Tech   : ${bakedImpostorMeta.layers.length} R4 Impostor species (${(bakedImpostorMeta.gzipBytes/1048576).toFixed(2)} MiB gz) + GPU GroundCover (${(gcMeta.gzipBytes/1024).toFixed(1)} KiB gz)`
  );
}

main().catch((err) => {
  console.error("[prepare-v6] FAILED:", err);
  process.exitCode = 1;
});
