/**
 * Offline asset baking & cooking pipeline for the PolyHaven Pine Forest demo.
 *
 * Produces a 100% self-contained immutable offline release under
 * `.local/assets/vegetation-forest-cooked/` (or `VEGETATION_FOREST_COOKED_DIR`):
 *
 *   Stage A: Canonical GLB assembly (74 macro prototypes + main_terrain + river_water,
 *            MikkTSpace/UV tangents, 3-layer terrain splat composite, organic river ripple
 *            normal, 4-pass alpha-bleed foliage textures, Blender-calibrated PBR materials,
 *            and explicit `eengineFoliage` / `castShadow` metadata).
 *   Stage B: Native EEngine offline cook (`eengine-asset-cooker.exe` VG LOD + OEGPACK V5,
 *            NVTT bilinear coverage-preserving foliage alpha mips, offline RDO BC7/BC5/R8
 *            Zstd Virtual Texture pages) + `publishScenePackage` -> `release.json` + shards.
 *   Stage C: Offline headless Chrome WebGPU bake of all 46 hemi-octahedral impostors via
 *            production `bakeOctahedralImpostor` + `readbackOctahedralImpostorMip0` ->
 *            `impostors-meta.json` + `impostors-atlas.bin.gz`.
 *   Stage D: Offline Channel B GroundCover bake (heightfield, 4-channel ecological density,
 *            8 3D PBR meshes, pre-dilated 512x512 albedo/normal textures with full
 *            coverage-preserving mip chains) -> `ground-cover-baked.json` +
 *            `ground-cover-baked.bin.gz` + `evening-sky-1k-aligned.hdr` +
 *            `forest-offline-meta.json`.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const examplesRoot = resolve(root, "examples");
const DEFAULT_TEXTURE_SOURCE_DIR =
  "D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2";

const flags = new Set(process.argv.slice(2));
const ALLOWED_FLAGS = new Set(["--skip-scene-cook", "--skip-impostors", "--skip-ground-cover"]);
for (const flag of flags) {
  if (!ALLOWED_FLAGS.has(flag)) {
    throw new Error(`Unknown vegetation-forest prepare flag: ${flag}`);
  }
}

function resolvePackDir() {
  if (process.env.VEGETATION_FOREST_PACK_DIR) return resolve(process.env.VEGETATION_FOREST_PACK_DIR);
  const preferred = resolve(root, ".local/assets/vegetation-forest");
  if (existsSync(resolve(preferred, "scene-manifest.json"))) return preferred;
  return resolve(root, ".local/validation/m5-pine-forest-pack");
}

function resolveTextureImagesDir() {
  if (process.env.VEGETATION_FOREST_TEX_DIR) return resolve(process.env.VEGETATION_FOREST_TEX_DIR);
  return resolve(DEFAULT_TEXTURE_SOURCE_DIR, "images");
}

function resolveCookedDir() {
  if (process.env.VEGETATION_FOREST_COOKED_DIR) return resolve(process.env.VEGETATION_FOREST_COOKED_DIR);
  return resolve(root, ".local/assets/vegetation-forest-cooked");
}

const packDir = resolvePackDir();
const texImagesDir = resolveTextureImagesDir();
const cookedDir = resolveCookedDir();
const scratchDir = resolve(root, ".local/assets/.cook-vegetation-forest");
const preparedTexDir = join(scratchDir, "prepared-textures");
const cookOutDir = join(scratchDir, "scene-cook");
const glbPath = join(scratchDir, "forest-macro.glb");

const sharpRequire = createRequire(resolve(root, ".local/offline-cook-deps/package.json"));
const sharp = sharpRequire("sharp");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function atomicWrite(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.partial`;
  await writeFile(tmp, content);
  try {
    await rename(tmp, path);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EBUSY")) {
      // On Windows an active dev server holding a read-only fd blocks rename(2)
      // while allowing in-place overwrite.
      await writeFile(path, content);
      await rm(tmp, { force: true });
      return;
    }
    throw err;
  }
}

function runNode(scriptRel, args = []) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve(root, scriptRel), ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "inherit"
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? accept() : reject(new Error(`${scriptRel}: exit ${code}`))
    );
  });
}

function resolveTexPath(uri) {
  // Manifest URIs are "images/<hash>.png"; map onto texImagesDir
  const rel = uri.startsWith("images/") ? uri.slice("images/".length) : uri;
  return resolve(texImagesDir, rel);
}

/** 4-neighbor alpha bleed dilation matching runtime quality (zero dark/white cutout halos). */
function dilateAlphaBleed(rgba, w, h, passes = 4) {
  const tmp = new Uint8Array(rgba.length);
  let mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = rgba[i * 4 + 3] >= 24 ? 1 : 0;
  for (let pass = 0; pass < passes; pass++) {
    tmp.set(rgba);
    const nextMask = new Uint8Array(mask);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (mask[p]) continue;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        if (x > 0 && mask[p - 1]) {
          const o = (p - 1) * 4;
          sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2]; cnt++;
        }
        if (x + 1 < w && mask[p + 1]) {
          const o = (p + 1) * 4;
          sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2]; cnt++;
        }
        if (y > 0 && mask[p - w]) {
          const o = (p - w) * 4;
          sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2]; cnt++;
        }
        if (y + 1 < h && mask[p + w]) {
          const o = (p + w) * 4;
          sr += rgba[o]; sg += rgba[o + 1]; sb += rgba[o + 2]; cnt++;
        }
        if (cnt > 0) {
          const o = p * 4;
          tmp[o] = Math.round(sr / cnt);
          tmp[o + 1] = Math.round(sg / cnt);
          tmp[o + 2] = Math.round(sb / cnt);
          nextMask[p] = 1;
        }
      }
    }
    rgba.set(tmp);
    mask = nextMask;
  }
}

async function decodeRgbaResized(uri, size, { isSrgb = true } = {}) {
  const filePath = resolveTexPath(uri);
  let pipeline = sharp(filePath).rotate().resize(size, size, { fit: "fill" });
  if (isSrgb) pipeline = pipeline.toColourspace("srgb");
  const { data } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function loadCombinedRgba(
  uri,
  { alphaUri = null, alphaInvert = false, size = 512, isSrgb = true, bleed = Boolean(alphaUri) } = {}
) {
  const rgba = await decodeRgbaResized(uri, size, { isSrgb });
  if (alphaUri) {
    const aData = await decodeRgbaResized(alphaUri, size, { isSrgb: false });
    let aMin = 255;
    let aMax = 0;
    for (let i = 3; i < aData.length; i += 4) {
      const a = aData[i];
      if (a < aMin) aMin = a;
      if (a > aMax) aMax = a;
    }
    const useAlphaCh = aMax - aMin > 20;
    for (let i = 0; i < rgba.length; i += 4) {
      const rawA = useAlphaCh ? aData[i + 3] : aData[i];
      rgba[i + 3] = alphaInvert ? 255 - rawA : rawA;
    }
    if (bleed) dilateAlphaBleed(rgba, size, size, 4);
  }
  return rgba;
}

async function encodeRgbaPng(rgba, width, height) {
  return await sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width, height, channels: 4 }
  })
    .png({ compressionLevel: 6 })
    .toBuffer();
}

/**
 * Synthesize tileable multi-octave domain-warped FBM forest-stream ripples.
 * Pure value-noise octaves on wrapped integer lattices avoid any periodic sine-grid
 * or fish-scale pattern at grazing angles and far camera distances.
 */
function synthesizeWaterRippleNormalRgba(size = 512) {
  const hash2 = (ix, iy, seed) => {
    let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
    n = (n ^ (n >>> 13)) >>> 0;
    n = Math.imul(n, 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const tileNoise = (u, v, periodU, periodV, seed) => {
    const x = (((u % 1) + 1) % 1) * periodU;
    const y = (((v % 1) + 1) % 1) * periodV;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = (x0 + 1) % periodU;
    const y1 = (y0 + 1) % periodV;
    const fx = fade(x - x0);
    const fy = fade(y - y0);
    const a = hash2(x0, y0, seed);
    const b = hash2(x1, y0, seed);
    const c = hash2(x0, y1, seed);
    const d = hash2(x1, y1, seed);
    return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
  };
  const fbm = (u, v, seedBase) => {
    // Slightly anisotropic along creek flow direction (v) without grid alignment
    let sum = 0;
    sum += tileNoise(u, v, 5, 8, seedBase + 1) * 0.42;
    sum += tileNoise(u, v, 11, 16, seedBase + 2) * 0.27;
    sum += tileNoise(u, v, 21, 31, seedBase + 3) * 0.16;
    sum += tileNoise(u, v, 43, 61, seedBase + 4) * 0.095;
    sum += tileNoise(u, v, 83, 113, seedBase + 5) * 0.055;
    return sum;
  };
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const wx = (fbm(u, v, 17) - 0.5) * 0.14;
      const wy = (fbm(u + 0.37, v + 0.61, 43) - 0.5) * 0.14;
      h[y * size + x] = fbm(u + wx, v + wy, 97);
    }
  }
  const rgba = new Uint8Array(size * size * 4);
  const strength = 1.15;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (h[y * size + xp] - h[y * size + xm]) * strength;
      const dy = (h[yp * size + x] - h[ym * size + x]) * strength;
      const inv = 1 / Math.hypot(-dx, -dy, 1.0);
      const o = (y * size + x) * 4;
      rgba[o] = Math.round(((-dx * inv) * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round(((-dy * inv) * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

/** Composite 3-layer splatted tangent-space terrain normal map matching the 42x42 albedo tiling. */
async function buildTerrainSplatNormalRgba(manifest, splatBytes, outSz = 2048) {
  const tMatInfo = manifest.materials.main_terrain;
  const rawLayers = tMatInfo?.normalLayers;
  const uniqueUris = rawLayers ? [...new Set(rawLayers)] : [];
  if (!splatBytes || uniqueUris.length < 3) {
    return await decodeRgbaResized(tMatInfo.normal, 512, { isSrgb: false });
  }
  const tileSz = 512;
  const [n0, n1, n2] = await Promise.all([
    decodeRgbaResized(uniqueUris[0], tileSz, { isSrgb: false }),
    decodeRgbaResized(uniqueUris[1], tileSz, { isSrgb: false }),
    decodeRgbaResized(uniqueUris[2], tileSz, { isSrgb: false })
  ]);
  const out = new Uint8Array(outSz * outSz * 4);
  const sW = manifest.terrain.width;
  const sH = manifest.terrain.height;
  const tiles = 42;
  for (let y = 0; y < outSz; y++) {
    const v = y / (outSz - 1);
    const sy = Math.min(sH - 1, Math.round(v * (sH - 1)));
    const ty = Math.floor(((v * tiles) % 1) * tileSz) & (tileSz - 1);
    for (let x = 0; x < outSz; x++) {
      const u = x / (outSz - 1);
      const sx = Math.min(sW - 1, Math.round(u * (sW - 1)));
      const tx = Math.floor(((u * tiles) % 1) * tileSz) & (tileSz - 1);
      const tOff = (ty * tileSz + tx) * 4;
      const sOff = (sy * sW + sx) * 2;
      const wPebble = splatBytes[sOff] / 255;
      const wGravel = Math.min(1, Math.pow(splatBytes[sOff + 1] / 255, 0.76) * 1.08);

      let nx = (n0[tOff] / 255) * 2 - 1;
      let ny = (n0[tOff + 1] / 255) * 2 - 1;
      let nz = (n0[tOff + 2] / 255) * 2 - 1;

      const n1x = (n1[tOff] / 255) * 2 - 1;
      const n1y = (n1[tOff + 1] / 255) * 2 - 1;
      const n1z = (n1[tOff + 2] / 255) * 2 - 1;
      nx = nx * (1 - wPebble) + n1x * wPebble;
      ny = ny * (1 - wPebble) + n1y * wPebble;
      nz = nz * (1 - wPebble) + n1z * wPebble;

      const n2x = (n2[tOff] / 255) * 2 - 1;
      const n2y = (n2[tOff + 1] / 255) * 2 - 1;
      const n2z = (n2[tOff + 2] / 255) * 2 - 1;
      nx = nx * (1 - wGravel) + n2x * wGravel;
      ny = ny * (1 - wGravel) + n2y * wGravel;
      nz = nz * (1 - wGravel) + n2z * wGravel;

      const inv = 1 / (Math.hypot(nx, ny, Math.max(nz, 0.05)) || 1);
      const o = (y * outSz + x) * 4;
      out[o] = Math.min(255, Math.max(0, Math.round((nx * inv * 0.5 + 0.5) * 255)));
      out[o + 1] = Math.min(255, Math.max(0, Math.round((ny * inv * 0.5 + 0.5) * 255)));
      out[o + 2] = Math.min(255, Math.max(0, Math.round((Math.max(nz, 0.05) * inv * 0.5 + 0.5) * 255)));
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Composite Blender's exact 3-layer main_terrain splat shader + mossy forest floor infusion. */
async function buildTerrainSplatAlbedoRgba(manifest, splatBytes, densBytes, outSz = 2048) {
  const tMatInfo = manifest.materials.main_terrain;
  const layerUris = tMatInfo?.baseColorLayers;
  if (!splatBytes || !layerUris || layerUris.length < 3) {
    return await decodeRgbaResized(tMatInfo.baseColor, 1024, { isSrgb: true });
  }
  const tileSz = 512;
  const [l0, l1, l2] = await Promise.all([
    decodeRgbaResized(layerUris[0], tileSz, { isSrgb: true }),
    decodeRgbaResized(layerUris[1], tileSz, { isSrgb: true }),
    decodeRgbaResized(layerUris[2], tileSz, { isSrgb: true })
  ]);
  const out = new Uint8Array(outSz * outSz * 4);
  const sW = manifest.terrain.width;
  const sH = manifest.terrain.height;
  const dW = manifest.terrain.densityRgbaWidth ?? sW;
  const dH = manifest.terrain.densityRgbaHeight ?? sH;
  const hasDens4 = densBytes && densBytes.length === dW * dH * 4;
  const tiles = 42;

  for (let y = 0; y < outSz; y++) {
    const v = y / (outSz - 1);
    const sy = Math.min(sH - 1, Math.round(v * (sH - 1)));
    const dy = Math.min(dH - 1, Math.round(v * (dH - 1)));
    const ty = Math.floor(((v * tiles) % 1) * tileSz) & (tileSz - 1);
    for (let x = 0; x < outSz; x++) {
      const u = x / (outSz - 1);
      const sx = Math.min(sW - 1, Math.round(u * (sW - 1)));
      const dx = Math.min(dW - 1, Math.round(u * (dW - 1)));
      const tx = Math.floor(((u * tiles) % 1) * tileSz) & (tileSz - 1);
      const tOff = (ty * tileSz + tx) * 4;
      const sOff = (sy * sW + sx) * 2;
      const wPebble = splatBytes[sOff] / 255;
      const wGravel = splatBytes[sOff + 1] / 255;
      const mossD = hasDens4 ? densBytes[(dy * dW + dx) * 4 + 2] / 255 : 0;
      const fernD = hasDens4 ? densBytes[(dy * dW + dx) * 4 + 1] / 255 : 0;
      const forestFloorGreen = Math.max(mossD, fernD * 0.8) * (1 - Math.min(1, wGravel * 1.6));

      let r = l0[tOff] * 0.62;
      let g = l0[tOff + 1] * 0.68;
      let b = l0[tOff + 2] * 0.56;
      r = r * (1 - wPebble) + l1[tOff] * 0.88 * wPebble;
      g = g * (1 - wPebble) + l1[tOff + 1] * 0.9 * wPebble;
      b = b * (1 - wPebble) + l1[tOff + 2] * 0.86 * wPebble;
      const mossMix = forestFloorGreen * 0.58;
      r = r * (1 - mossMix) + 52 * mossMix;
      g = g * (1 - mossMix) + 68 * mossMix;
      b = b * (1 - mossMix) + 32 * mossMix;
      const gBoost = Math.min(1, Math.pow(wGravel, 0.76) * 1.08);
      r = r * (1 - gBoost) + l2[tOff] * 0.82 * gBoost;
      g = g * (1 - gBoost) + l2[tOff + 1] * 0.82 * gBoost;
      b = b * (1 - gBoost) + l2[tOff + 2] * 0.78 * gBoost;

      const o = (y * outSz + x) * 4;
      out[o] = Math.min(255, Math.max(0, Math.round(r)));
      out[o + 1] = Math.min(255, Math.max(0, Math.round(g)));
      out[o + 2] = Math.min(255, Math.max(0, Math.round(b)));
      out[o + 3] = 255;
    }
  }
  return out;
}

function buildTerrainGeometryData(manifest, hfHeights) {
  const { width: w, height: h, originX, originZ, sizeX, sizeZ } = manifest.terrain;
  const pos = new Float32Array(w * h * 3);
  const norm = new Float32Array(w * h * 3);
  const uv = new Float32Array(w * h * 2);
  const idx = new Uint32Array((w - 1) * (h - 1) * 6);
  const dx = sizeX / (w - 1);
  const dz = sizeZ / (h - 1);
  const getH = (ix, iz) =>
    hfHeights[Math.min(h - 1, Math.max(0, iz)) * w + Math.min(w - 1, Math.max(0, ix))];

  for (let iz = 0; iz < h; iz++) {
    for (let ix = 0; ix < w; ix++) {
      const i = iz * w + ix;
      pos[i * 3] = originX + ix * dx;
      pos[i * 3 + 1] = getH(ix, iz);
      pos[i * 3 + 2] = originZ + iz * dz;
      const nx = -(getH(ix + 1, iz) - getH(ix - 1, iz)) / (2 * dx);
      const nz = -(getH(ix, iz + 1) - getH(ix, iz - 1)) / (2 * dz);
      const inv = 1 / Math.hypot(nx, 1, nz);
      norm[i * 3] = nx * inv;
      norm[i * 3 + 1] = inv;
      norm[i * 3 + 2] = nz * inv;
      uv[i * 2] = ix / (w - 1);
      uv[i * 2 + 1] = iz / (h - 1);
    }
  }
  let ptr = 0;
  for (let iz = 0; iz < h - 1; iz++) {
    for (let ix = 0; ix < w - 1; ix++) {
      const a = iz * w + ix;
      idx[ptr++] = a;
      idx[ptr++] = a + w;
      idx[ptr++] = a + 1;
      idx[ptr++] = a + 1;
      idx[ptr++] = a + w;
      idx[ptr++] = a + w + 1;
    }
  }
  return { pos, norm, uv, idx };
}

function buildGlbFromChunks(jsonObj, binChunks, binTotalBytes) {
  const jsonBufRaw = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPad = (4 - (jsonBufRaw.length % 4)) % 4;
  const jsonChunkLen = jsonBufRaw.length + jsonPad;
  const binPad = (4 - (binTotalBytes % 4)) % 4;
  const binChunkLen = binTotalBytes + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;

  const out = Buffer.alloc(totalLen);
  let off = 0;
  out.writeUInt32LE(0x46546c67, off); off += 4; // "glTF"
  out.writeUInt32LE(2, off); off += 4;          // version 2
  out.writeUInt32LE(totalLen, off); off += 4;

  out.writeUInt32LE(jsonChunkLen, off); off += 4;
  out.writeUInt32LE(0x4e4f534a, off); off += 4; // "JSON"
  jsonBufRaw.copy(out, off); off += jsonBufRaw.length;
  for (let i = 0; i < jsonPad; i++) out[off++] = 0x20;

  out.writeUInt32LE(binChunkLen, off); off += 4;
  out.writeUInt32LE(0x004e4942, off); off += 4; // "BIN\0"
  for (const chunk of binChunks) {
    chunk.copy(out, off);
    off += chunk.length;
  }
  for (let i = 0; i < binPad; i++) out[off++] = 0x00;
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
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = this.byteLength;
    this.chunks.push(buf);
    this.byteLength += buf.length;
    return { offset, bytes: buf.length };
  }
  toBuffer() {
    return Buffer.concat(this.chunks, this.byteLength);
  }
}

async function readReleaseBlobJson(dir, rows, id) {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error(`Missing release blob ${id}`);
  const shardPath = resolve(dir, row.uri);
  const shardBytes = await readFile(shardPath);
  const offset = Number(BigInt(row.offset));
  const slice = shardBytes.subarray(offset, offset + row.bytes);
  return JSON.parse(slice.toString("utf8"));
}

async function main() {
  const tStart = performance.now();
  await mkdir(scratchDir, { recursive: true });
  await mkdir(preparedTexDir, { recursive: true });
  await mkdir(cookedDir, { recursive: true });

  // Ensure engine/.test-dist is fresh (needed for GeometryBuilder, buildCoveragePreservingMipChain, cooker)
  await runNode("tools/test-build.mjs");
  await stat(resolve(root, ".local/bin/eengine-asset-cooker.exe"));
  await stat(resolve(root, ".local/image-resample-build/image-resample.exe"));

  const { GeometryBuilder } = await import(
    pathToFileURL(resolve(root, "engine/.test-dist/geometry/GeometryBuilder.js")).href
  );
  const { Attribute } = await import(
    pathToFileURL(resolve(root, "engine/.test-dist/geometry/Attribute.js")).href
  );
  const { GeometryAttribute } = await import(
    pathToFileURL(resolve(root, "engine/.test-dist/geometry/GeometryAttribute.js")).href
  );
  const { buildCoveragePreservingMipChain } = await import(
    pathToFileURL(resolve(root, "engine/.test-dist/render/foliage/GroundCover.js")).href
  );

  const computeTangentsForMesh = (name, pos, norm, uv, idx) => {
    const builder = new GeometryBuilder();
    builder.name = name;
    builder.index = Attribute.from(idx, 1, "index");
    builder.addAttribute(Attribute.from(pos, 3, GeometryAttribute.Position));
    builder.addAttribute(Attribute.from(norm, 3, GeometryAttribute.Normal));
    builder.addAttribute(Attribute.from(uv, 2, GeometryAttribute.Uv0));
    builder.computeTangents();
    const tanAttr = builder.getAttribute(GeometryAttribute.Tangent);
    return tanAttr.data;
  };

  console.log(`[prepare:vegetation-forest] Reading source pack from ${packDir}`);
  const manifest = JSON.parse(await readFile(join(packDir, "scene-manifest.json"), "utf8"));
  const [geomBufRaw, instBufRaw, hfBufRaw, densBufRaw, gcMeshBufRaw, splatBufRaw, riverBufRaw] =
    await Promise.all([
      readFile(join(packDir, "geometries.bin")),
      readFile(join(packDir, "instances.bin")),
      readFile(join(packDir, "terrain-heightfield.f32")),
      readFile(join(packDir, "terrain-density-rgba.u8")),
      readFile(join(packDir, "ground-cover-meshes.bin")),
      manifest.terrain.hasSplat ? readFile(join(packDir, "terrain-splat.u8")) : Promise.resolve(null),
      manifest.riverWater
        ? readFile(join(packDir, manifest.riverWater.file ?? "river-water.bin"))
        : Promise.resolve(null)
    ]);

  const geomBuf = geomBufRaw.buffer.slice(geomBufRaw.byteOffset, geomBufRaw.byteOffset + geomBufRaw.byteLength);
  const instBuf = instBufRaw.buffer.slice(instBufRaw.byteOffset, instBufRaw.byteOffset + instBufRaw.byteLength);
  const hfHeights = new Float32Array(
    hfBufRaw.buffer,
    hfBufRaw.byteOffset,
    hfBufRaw.byteLength / 4
  );
  const densBytes = new Uint8Array(densBufRaw.buffer, densBufRaw.byteOffset, densBufRaw.byteLength);
  const gcMeshBuf = gcMeshBufRaw.buffer.slice(
    gcMeshBufRaw.byteOffset,
    gcMeshBufRaw.byteOffset + gcMeshBufRaw.byteLength
  );
  const splatBytes = splatBufRaw
    ? new Uint8Array(splatBufRaw.buffer, splatBufRaw.byteOffset, splatBufRaw.byteLength)
    : null;
  const riverBuf = riverBufRaw
    ? riverBufRaw.buffer.slice(riverBufRaw.byteOffset, riverBufRaw.byteOffset + riverBufRaw.byteLength)
    : null;

  // =========================================================================
  // STAGE A: Prepare calibrated PBR textures & assemble canonical GLB
  // =========================================================================
  console.log("[prepare:vegetation-forest] Stage A: Assembling canonical GLB + calibrated textures...");
  const tStageA = performance.now();

  const bin = new BinaryCollector();
  const bufferViews = [];
  const accessors = [];
  const images = [];
  const samplers = [
    // sampler 0: repeat (trunks, foliage, rocks, ruins, river ripples)
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
    // sampler 1: clamp-to-edge (world-mapped terrain splat)
    { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }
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

  // Ordered macro material definitions
  const macroMatOrder = [];
  const seenMat = new Set();
  for (const p of manifest.prototypes) {
    if (!seenMat.has(p.material)) {
      seenMat.add(p.material);
      macroMatOrder.push({ name: p.material, isFoliage: p.isFoliage });
    }
  }

  for (const { name: matName, isFoliage } of macroMatOrder) {
    const info = manifest.materials[matName];
    const isHero =
      isFoliage ||
      matName.startsWith("montaigle_ruins") ||
      matName.startsWith("pine_trunk") ||
      matName.startsWith("fir_trunk") ||
      matName.startsWith("pine_bark") ||
      matName.startsWith("fir_bark");
    const albedoSize = isHero ? 1024 : 512;

    let baseColorTexIndex;
    let normalTexIndex;
    let albedoFile = null;
    let normalFile = null;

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

    const baseColorFactor = isFoliage
      ? matName === "fir_twig"
        ? [0.38, 0.46, 0.28, 1]
        : [0.68, 0.74, 0.56, 1]
      : [1, 1, 1, 1];
    const roughnessFactor = isFoliage ? 0.78 : matName.startsWith("rock_moss") ? 0.78 : 0.88;

    const gltfMat = {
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
            alphaCutoff: 0.28
          }
        : { alphaMode: "OPAQUE" })
    };
    const matIdx = materials.length;
    materials.push(gltfMat);
    gltfMaterialIndexByName.set(matName, matIdx);
    gltfMaterialNames.push(matName);
    preparedMaterialFiles[matName] = {
      albedoFile,
      normalFile,
      isFoliage,
      baseColorFactor,
      roughnessFactor
    };
  }

  // Material: main_terrain (2048x2048 composited 3-layer splat albedo + 2048x2048 3-layer splat normal)
  let terrainAlbedo512Rgba = null;
  {
    const terrainOutSize = 2048;
    const terrainAlbedoRgba = await buildTerrainSplatAlbedoRgba(
      manifest,
      splatBytes,
      densBytes,
      terrainOutSize
    );
    const terrainAlbedoPng = await encodeRgbaPng(terrainAlbedoRgba, terrainOutSize, terrainOutSize);
    const addedAlb = await addPngTexture("mat_main_terrain_albedo", terrainAlbedoPng, 1);

    // Compact 512x512 copy for Channel B GroundCoverSurface root color fusion
    const { data: alb512 } = await sharp(
      Buffer.from(terrainAlbedoRgba.buffer, terrainAlbedoRgba.byteOffset, terrainAlbedoRgba.byteLength),
      { raw: { width: terrainOutSize, height: terrainOutSize, channels: 4 } }
    )
      .resize(512, 512, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    terrainAlbedo512Rgba = new Uint8Array(alb512.buffer, alb512.byteOffset, alb512.byteLength);

    let terrainNormTexIndex;
    if (manifest.materials.main_terrain?.normal || manifest.materials.main_terrain?.normalLayers?.length) {
      const nRgba = await buildTerrainSplatNormalRgba(manifest, splatBytes, 1024);
      const nDim = Math.round(Math.sqrt(nRgba.byteLength / 4));
      const nPng = await encodeRgbaPng(nRgba, nDim, nDim);
      terrainNormTexIndex = (await addPngTexture("mat_main_terrain_normal", nPng, 1)).texIndex;
    }

    const matIdx = materials.length;
    materials.push({
      name: "main_terrain",
      pbrMetallicRoughness: {
        baseColorFactor: [0.76, 0.75, 0.70, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.92,
        baseColorTexture: { index: addedAlb.texIndex }
      },
      ...(terrainNormTexIndex !== undefined ? { normalTexture: { index: terrainNormTexIndex } } : {}),
      doubleSided: false,
      alphaMode: "OPAQUE"
    });
    gltfMaterialIndexByName.set("main_terrain", matIdx);
    gltfMaterialNames.push("main_terrain");
  }

  // Material: river_flow (512x512 non-periodic domain-warped FBM normal + natural stream roughness)
  {
    const rippleRgba = synthesizeWaterRippleNormalRgba(512);
    const ripplePng = await encodeRgbaPng(rippleRgba, 512, 512);
    const addedNorm = await addPngTexture("mat_river_flow_normal", ripplePng, 0);

    const matIdx = materials.length;
    materials.push({
      name: "river_flow",
      pbrMetallicRoughness: {
        baseColorFactor: [0.010, 0.018, 0.012, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.085
      },
      normalTexture: { index: addedNorm.texIndex },
      doubleSided: true,
      alphaMode: "OPAQUE"
    });
    gltfMaterialIndexByName.set("river_flow", matIdx);
    gltfMaterialNames.push("river_flow");
  }

  // Helper to append one indexed mesh primitive with POSITION, NORMAL, TANGENT, TEXCOORD_0
  const meshes = [];
  const addMeshPrimitive = (name, pos, norm, uv, idx, materialIndex) => {
    const vCount = pos.length / 3;
    const tangent = computeTangentsForMesh(name, pos, norm, uv, idx);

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
      bufferViews.push({
        buffer: 0,
        byteOffset: slice.offset,
        byteLength: slice.bytes,
        target
      });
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

    const posAcc = pushAccessor(pos, 5126, "VEC3", 34962, {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ]
    });
    const normAcc = pushAccessor(norm, 5126, "VEC3", 34962);
    const tanAcc = pushAccessor(tangent, 5126, "VEC4", 34962);
    const uvAcc = pushAccessor(uv, 5126, "VEC2", 34962);
    const idxAcc = pushAccessor(idx, 5125, "SCALAR", 34963);
    assert.equal(tangent.length, vCount * 4);

    const meshIndex = meshes.length;
    meshes.push({
      name,
      primitives: [
        {
          attributes: {
            POSITION: posAcc,
            NORMAL: normAcc,
            TANGENT: tanAcc,
            TEXCOORD_0: uvAcc
          },
          indices: idxAcc,
          material: materialIndex,
          mode: 4
        }
      ]
    });
    return meshIndex;
  };

  // Meshes 0..73: the 74 macro prototypes (in exact proto.id order), recording local bounding radius
  const protoLocalRadii = new Float32Array(manifest.prototypes.length);
  for (let i = 0; i < manifest.prototypes.length; i++) {
    const p = manifest.prototypes[i];
    assert.equal(p.id, i, `Expected prototype id ${i}, got ${p.id}`);
    const pos = new Float32Array(geomBuf, p.posOff, p.posBytes / 4);
    let maxR = 0;
    for (let k = 0; k < pos.length; k += 3) {
      const r = Math.hypot(pos[k], pos[k + 1], pos[k + 2]);
      if (r > maxR) maxR = r;
    }
    protoLocalRadii[i] = maxR;
    const norm = new Float32Array(geomBuf, p.normOff, p.normBytes / 4);
    const uv = new Float32Array(geomBuf, p.uvOff, p.uvBytes / 4);
    const idx = new Uint32Array(geomBuf, p.idxOff, p.idxBytes / 4);
    addMeshPrimitive(p.name, pos, norm, uv, idx, gltfMaterialIndexByName.get(p.material));
  }

  // Mesh 74: main_terrain
  const terrainGeom = buildTerrainGeometryData(manifest, hfHeights);
  const terrainMeshIndex = addMeshPrimitive(
    "PolyHavenTerrainMain",
    terrainGeom.pos,
    terrainGeom.norm,
    terrainGeom.uv,
    terrainGeom.idx,
    gltfMaterialIndexByName.get("main_terrain")
  );

  // Mesh 75: river_water (if present)
  let riverMeshIndex = -1;
  if (manifest.riverWater && riverBuf) {
    const rw = manifest.riverWater;
    const pos = new Float32Array(riverBuf, rw.posOff, rw.posBytes / 4);
    const norm = new Float32Array(riverBuf, rw.normOff, rw.normBytes / 4);
    const uvSrc = new Float32Array(riverBuf, rw.uvOff, rw.uvBytes / 4);
    const uv = new Float32Array(uvSrc.length);
    for (let i = 0; i < uvSrc.length; i += 2) {
      uv[i] = uvSrc[i] * 1.8;
      uv[i + 1] = uvSrc[i + 1] * 1.2;
    }
    const idx = new Uint32Array(riverBuf, rw.idxOff, rw.idxBytes / 4);
    riverMeshIndex = addMeshPrimitive(
      "PolyHavenRiverWater",
      pos,
      norm,
      uv,
      idx,
      gltfMaterialIndexByName.get("river_flow")
    );
  }

  // Scene nodes: 12,697 macro instances + terrain + river
  const nodes = [];
  const instView = new DataView(instBuf);
  const instCount = instBuf.byteLength / 44;
  let pebbleNoShadowCount = 0;
  for (let i = 0; i < instCount; i++) {
    const base = i * 44;
    const pid = instView.getUint32(base, true);
    const tx = instView.getFloat32(base + 4, true);
    const ty = instView.getFloat32(base + 8, true);
    const tz = instView.getFloat32(base + 12, true);
    let qx = instView.getFloat32(base + 16, true);
    let qy = instView.getFloat32(base + 20, true);
    let qz = instView.getFloat32(base + 24, true);
    let qw = instView.getFloat32(base + 28, true);
    const qLen = Math.hypot(qx, qy, qz, qw) || 1;
    qx /= qLen; qy /= qLen; qz /= qLen; qw /= qLen;
    const sx = instView.getFloat32(base + 32, true);
    const sy = instView.getFloat32(base + 36, true);
    const sz = instView.getFloat32(base + 40, true);
    const protoMeta = manifest.prototypes[pid];
    const node = {
      mesh: pid,
      translation: [tx, ty, tz],
      rotation: [qx, qy, qz, qw],
      scale: [sx, sy, sz]
    };
    const worldRadius = protoLocalRadii[pid] * Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz));
    const isTinyPebble = protoMeta.category === "rock" && worldRadius < 0.25;
    if (isTinyPebble) pebbleNoShadowCount++;
    if (protoMeta.category === "sapling_canopy" || isTinyPebble) {
      node.extras = { castShadow: false, receiveShadow: true };
    }
    nodes.push(node);
  }
  nodes.push({ name: "main_terrain", mesh: terrainMeshIndex });
  if (riverMeshIndex >= 0) {
    nodes.push({
      name: "river_water",
      mesh: riverMeshIndex,
      extras: { castShadow: false, receiveShadow: true }
    });
  }

  const gltfDoc = {
    asset: { version: "2.0", generator: "eengine-vegetation-forest-prepare-v1" },
    scene: 0,
    scenes: [{ name: "PolyHavenPineForest", nodes: Array.from({ length: nodes.length }, (_, i) => i) }],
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
    `[prepare:vegetation-forest] Stage A done in ${((performance.now() - tStageA) / 1000).toFixed(1)}s: ` +
      `${meshes.length} meshes, ${materials.length} materials, ${images.length} images, ${nodes.length} nodes ` +
      `(${(glbBytes.length / (1024 * 1024)).toFixed(1)} MiB GLB)`
  );

  // =========================================================================
  // STAGE B: Native EEngine offline cook (VG LOD + OEGPACK V5 + Resident BC7/BC5/R8)
  // Using resident textures instead of --vt avoids ~4 ms/frame VT page-table indirection
  // for this 29-texture forest (~15 MiB total VRAM) and speeds up cold boot significantly.
  // =========================================================================
  const tStageB = performance.now();
  if (!flags.has("--skip-scene-cook") || !existsSync(join(cookOutDir, "release.json"))) {
    console.log("[prepare:vegetation-forest] Stage B: Running EEngine native offline cook (resident --fixed)...");
    await rm(cookOutDir, { recursive: true, force: true });
    await runNode("engine/tools/cook-offline-scene.mjs", [glbPath, cookOutDir, "4", "--fixed"]);
  } else {
    console.log("[prepare:vegetation-forest] Stage B: Reusing existing scene cook (--skip-scene-cook).");
  }

  // Remove stale release artifacts before publishing fresh content-addressed shards
  await Promise.all([
    rm(join(cookedDir, "shards"), { recursive: true, force: true }),
    rm(join(cookedDir, "locators"), { recursive: true, force: true }),
    rm(join(cookedDir, "release.json"), { force: true })
  ]);
  const published = await publishScenePackage(cookOutDir, cookedDir);
  const geometryCook = JSON.parse(await readFile(join(cookOutDir, "geometry-cook.json"), "utf8"));
  const cookReceipt = JSON.parse(await readFile(join(cookOutDir, "cook-receipt.json"), "utf8"));
  const verifiedRelease = await verifyAssetRelease(cookedDir);
  const sceneProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, verifiedRelease.root.scene);
  const materialProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, sceneProduct.material);

  // Reconstruct exact deterministic liveMaterials & modelIndex mapping matching compile-asset-release.mjs
  const liveMaterials = [
    ...new Set(geometryCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))
  ].sort((a, b) => a - b);
  assert.equal(
    liveMaterials.length,
    materialProduct.instances.length,
    "MaterialProduct instance count must match liveMaterials"
  );
  const gltfToCookedMaterial = new Map(liveMaterials.map((gltfMatIdx, slot) => [gltfMatIdx, slot]));
  const materialNamesByIndex = {};
  const foliageMaterialIndices = [];
  for (let slot = 0; slot < liveMaterials.length; slot++) {
    const gltfMatIdx = liveMaterials[slot];
    const matName = gltfMaterialNames[gltfMatIdx];
    materialNamesByIndex[slot] = matName;
    if (matName === "fir_twig" || matName === "pine_twig") {
      foliageMaterialIndices.push(slot);
    }
  }

  // Reconstruct exact modelIndex per glTF mesh index matching compile-asset-release.mjs deduplication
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
  assert.equal(
    modelKeyToIndex.size,
    sceneProduct.models.length,
    `Derived model count (${modelKeyToIndex.size}) must match SceneProduct.models (${sceneProduct.models.length})`
  );

  // Cryptographically verify every modelIndex's material binding against the published ModelProduct blob!
  for (const proto of geometryCook.prototypes) {
    const modelIndex = meshToModelIndex.get(proto.mesh);
    const modelProduct = await readReleaseBlobJson(
      cookedDir,
      verifiedRelease.rows,
      sceneProduct.models[modelIndex]
    );
    const expectedMatSlot = gltfToCookedMaterial.get(proto.domains[0].material);
    assert.equal(
      modelProduct.materials[0],
      expectedMatSlot,
      `Model ${modelIndex} (mesh ${proto.mesh}) material mismatch`
    );
  }

  console.log(
    `[prepare:vegetation-forest] Stage B done in ${((performance.now() - tStageB) / 1000).toFixed(1)}s: ` +
      `releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., ${sceneProduct.models.length} models, ` +
      `${sceneProduct.placements} placements, ${materialProduct.instances.length} materials ` +
      `(foliageMaterialIndices=${JSON.stringify(foliageMaterialIndices)})`
  );

  // =========================================================================
  // STAGE C: Offline headless Chrome WebGPU bake of 23 Unified Whole-Tree
  // Octahedral Impostors (6x6 grid @ 128px/cell = 768x768, 4x sharper per cell!)
  // Each species bakes [trunk/branches + canopy] together into ONE layer so
  // both parts switch in lockstep on the shared union bounding sphere.
  // =========================================================================
  const impostorProtos = manifest.prototypes.filter((p) => p.hasImpostor);
  assert.equal(impostorProtos.length % 2, 0, "Expected paired trunk+canopy impostor prototypes");
  const impostorSpecies = [];
  for (let i = 0; i < impostorProtos.length; i += 2) {
    const trunk = impostorProtos[i];
    const canopy = impostorProtos[i + 1];
    assert.ok(!trunk.isFoliage && canopy.isFoliage, `Expected trunk+canopy pair at ${trunk.name}/${canopy.name}`);
    const baseName = trunk.name.replace(/_(trunk|branches)$/, "");
    impostorSpecies.push({
      layerIndex: impostorSpecies.length,
      name: baseName,
      trunk,
      canopy
    });
  }

  const tStageC = performance.now();
  let bakedImpostorMeta;
  if (
    !flags.has("--skip-impostors") ||
    !existsSync(join(cookedDir, "impostors-meta.json")) ||
    !existsSync(join(cookedDir, "impostors-atlas.bin.gz"))
  ) {
    console.log(
      `[prepare:vegetation-forest] Stage C: Baking ${impostorSpecies.length} unified whole-tree impostors (6x6 @ 128px) offline on WebGPU...`
    );
    const { createServer } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href
    );
    const { chromium } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href
    );

    const gridSize = 6;
    const cellSize = 128;
    const atlasSize = gridSize * cellSize;
    const planeBytes = atlasSize * atlasSize * 4;
    const layerBuffers = new Array(impostorSpecies.length);
    const layerMetas = new Array(impostorSpecies.length);

    const packSub = (p) => ({
      protoId: p.id,
      name: p.name,
      material: p.material,
      isFoliage: p.isFoliage,
      posOff: p.posOff,
      posBytes: p.posBytes,
      normOff: p.normOff,
      normBytes: p.normBytes,
      uvOff: p.uvOff,
      uvBytes: p.uvBytes,
      idxOff: p.idxOff,
      idxBytes: p.idxBytes
    });

    const bakerJobSpec = {
      gridSize,
      cellSize,
      materials: preparedMaterialFiles,
      impostors: impostorSpecies.map((sp) => ({
        layerIndex: sp.layerIndex,
        protoId: sp.trunk.id,
        canopyProtoId: sp.canopy.id,
        name: sp.name,
        alphaCutoff: 0.28,
        submeshes: [packSub(sp.trunk), packSub(sp.canopy)]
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

async function loadTexture(url: string, isSrgb: boolean): Promise<Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed texture fetch " + url + ": " + res.status);
  const bmp = await createImageBitmap(await res.blob());
  const off = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = off.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const rgba = new Uint8Array(ctx.getImageData(0, 0, bmp.width, bmp.height).data.buffer);
  const w = bmp.width;
  const h = bmp.height;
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
    if (info.albedoFile) {
      mat.texture_albedo = await loadTexture("/__prepared-tex/" + info.albedoFile, true);
    }
    if (info.normalFile) {
      mat.texture_normal = await loadTexture("/__prepared-tex/" + info.normalFile, false);
    }
    mat.diffuse_color.set(
      info.baseColorFactor[0],
      info.baseColorFactor[1],
      info.baseColorFactor[2],
      info.baseColorFactor[3]
    );
    mat.roughness_factor = info.roughnessFactor;
    mat.metallic_factor = 0.0;
    if (info.isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = 0.28;
      mat.draw_side = DrawSide.Double;
      mat.translucency_color.set(0.38, 0.62, 0.12, 1);
      mat.translucency_weight = 0.52;
      mat.subsurface_power = 6.5;
      mat.subsurface_thickness = 0.32;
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
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: "offline-bake:" + sub.name }));
      const mat = await getMat(sub.material);
      bakeSubmeshes.push({ geometry: geom, material: mat });
    }
    const handle = renderer.bakeOctahedralImpostor(bakeSubmeshes, {
      gridSize: spec.gridSize,
      cellSize: spec.cellSize,
      alphaCutoff: item.alphaCutoff
    });
    const planes = await renderer.readbackOctahedralImpostorMip0(handle);
    const combined = new Uint8Array(planes.albedoAlphaMip0.byteLength * 3);
    combined.set(planes.albedoAlphaMip0, 0);
    combined.set(planes.normalDepthMip0, planes.albedoAlphaMip0.byteLength);
    combined.set(planes.ormSssMip0, planes.albedoAlphaMip0.byteLength * 2);

    const metaHeader = encodeURIComponent(JSON.stringify({
      layerIndex: item.layerIndex,
      protoId: item.protoId,
      canopyProtoId: item.canopyProtoId,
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
    if (!up.ok) throw new Error("Upload failed for layer " + item.layerIndex + ": " + up.status);
  }
  renderer.destroy();
  return spec.impostors.length;
}

Object.assign(window, { __runOfflineImpostorBake: runBake });
`;

    await writeFile(join(scratchDir, "offline-impostor-baker.ts"), bakerTsCode, "utf8");
    await writeFile(
      join(scratchDir, "offline-impostor-baker.html"),
      `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>` +
        `<canvas id="c" width="256" height="256"></canvas>` +
        `<script type="module" src="/offline-impostor-baker.ts"></script></body></html>\n`,
      "utf8"
    );

    const bakerPlugin = {
      name: "offline-impostor-baker",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url, "http://127.0.0.1");
          if (url.pathname === "/__bake-spec.json") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(bakerJobSpec));
            return;
          }
          if (url.pathname === "/__src-pack/geometries.bin") {
            res.setHeader("Content-Type", "application/octet-stream");
            res.end(geomBufRaw);
            return;
          }
          if (url.pathname.startsWith("/__prepared-tex/")) {
            const name = basename(url.pathname);
            const data = await readFile(join(preparedTexDir, name));
            res.setHeader("Content-Type", "image/png");
            res.end(data);
            return;
          }
          if (url.pathname === "/__upload-layer" && req.method === "POST") {
            const idx = Number(url.searchParams.get("idx"));
            const meta = JSON.parse(decodeURIComponent(url.searchParams.get("meta") ?? "{}"));
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const full = Buffer.concat(chunks);
            if (full.length !== planeBytes * 3) {
              res.statusCode = 400;
              res.end(`Unexpected layer byte length ${full.length}, expected ${planeBytes * 3}`);
              return;
            }
            layerBuffers[idx] = full;
            layerMetas[idx] = meta;
            res.statusCode = 200;
            res.end("ok");
            return;
          }
          next();
        });
      }
    };

    const viteServer = await createServer({
      configFile: false,
      root: scratchDir,
      publicDir: false,
      optimizeDeps: { noDiscovery: true },
      plugins: [bakerPlugin],
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        fs: { allow: [scratchDir, root] }
      },
      clearScreen: false,
      logLevel: "error"
    });

    let browser;
    try {
      await viteServer.listen();
      const port = viteServer.httpServer.address().port;
      const chromePath =
        process.env.CHROME_PATH ??
        (existsSync("C:/Program Files/Google/Chrome/Application/chrome.exe")
          ? "C:/Program Files/Google/Chrome/Application/chrome.exe"
          : undefined);
      browser = await chromium.launch({
        ...(chromePath ? { executablePath: chromePath } : {}),
        headless: true,
        ignoreDefaultArgs: [
          "--enable-unsafe-swiftshader",
          "--no-sandbox",
          "--unsafely-disable-devtools-self-xss-warnings"
        ]
      });
      const context = await browser.newContext({ viewport: { width: 512, height: 512 } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(`pageerror: ${e}`));
      page.on("response", (r) => {
        if (r.status() >= 400) pageErrors.push(`HTTP ${r.status()}: ${r.url()}`);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(`http://127.0.0.1:${port}/offline-impostor-baker.html`, {
        waitUntil: "networkidle"
      });
      const bakedCount = await page.evaluate(() => window.__runOfflineImpostorBake());
      if (pageErrors.length > 0) {
        throw new Error(`Offline impostor baker browser errors:\n${pageErrors.join("\n")}`);
      }
      assert.equal(bakedCount, impostorSpecies.length);
    } finally {
      if (browser) await browser.close();
      await viteServer.close();
    }

    const impostorBin = new BinaryCollector();
    const metaLayers = [];
    for (let i = 0; i < impostorSpecies.length; i++) {
      const buf = layerBuffers[i];
      const meta = layerMetas[i];
      assert.ok(buf && meta, `Missing baked impostor layer ${i}`);
      const albSlice = impostorBin.append(buf.subarray(0, planeBytes), 4);
      const ndSlice = impostorBin.append(buf.subarray(planeBytes, planeBytes * 2), 4);
      const ormSlice = impostorBin.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
      metaLayers.push({
        ...meta,
        albedoOffset: albSlice.offset,
        normalDepthOffset: ndSlice.offset,
        ormSssOffset: ormSlice.offset,
        planeBytes
      });
    }
    const rawImpostorBuf = impostorBin.toBuffer();
    const gzImpostorBuf = gzipSync(rawImpostorBuf, { level: 6 });
    bakedImpostorMeta = {
      schema: "eengine-impostor-atlas-v1",
      gridSize,
      cellSize,
      atlasSize,
      planeBytes,
      rawBytes: rawImpostorBuf.length,
      gzipBytes: gzImpostorBuf.length,
      rawSha256: sha256(rawImpostorBuf),
      layers: metaLayers
    };
    await atomicWrite(join(cookedDir, "impostors-atlas.bin.gz"), gzImpostorBuf);
    await atomicWrite(join(cookedDir, "impostors-meta.json"), JSON.stringify(bakedImpostorMeta, null, 2) + "\n");
    console.log(
      `[prepare:vegetation-forest] Stage C done in ${((performance.now() - tStageC) / 1000).toFixed(1)}s: ` +
        `${metaLayers.length} unified whole-tree layers (${gridSize}x${gridSize}@${cellSize}px, ` +
        `${(rawImpostorBuf.length / (1024 * 1024)).toFixed(1)} MiB raw -> ` +
        `${(gzImpostorBuf.length / (1024 * 1024)).toFixed(2)} MiB gzip)`
    );
  } else {
    bakedImpostorMeta = JSON.parse(await readFile(join(cookedDir, "impostors-meta.json"), "utf8"));
    console.log("[prepare:vegetation-forest] Stage C: Reusing existing impostor atlas (--skip-impostors).");
  }

  // Bind each paired trunk (master) + canopy (follower) to the exact same union sphere & unified impostor layer
  const impostorByModel = {};
  for (const sp of impostorSpecies) {
    const layerMeta = bakedImpostorMeta.layers[sp.layerIndex];
    assert.ok(layerMeta, `Missing impostor layer metadata ${sp.layerIndex}`);
    const unionSphere = [layerMeta.center[0], layerMeta.center[1], layerMeta.center[2], layerMeta.radius];
    const trunkModel = meshToModelIndex.get(sp.trunk.id);
    const canopyModel = meshToModelIndex.get(sp.canopy.id);
    assert.ok(Number.isInteger(trunkModel) && Number.isInteger(canopyModel));
    impostorByModel[trunkModel] = { layer: sp.layerIndex, boundsSphere: unionSphere, follower: false };
    impostorByModel[canopyModel] = { layer: sp.layerIndex, boundsSphere: unionSphere, follower: true };
  }

  // =========================================================================
  // STAGE D: Pre-bake Channel B GroundCover (meshes + prebuilt mip chains + surface albedo) + HDR
  // =========================================================================
  const tStageD = performance.now();
  if (!flags.has("--skip-ground-cover")) {
    console.log("[prepare:vegetation-forest] Stage D: Pre-baking Channel B GroundCover mip chains...");
    const gcAlphaCutoffs = {
      grass_small: 0.36,
      grass_mid: 0.36,
      fern_b: 0.36,
      fern_a: 0.36,
      moss_01: 0.22,
      moss_03: 0.22,
      pine_cover: 0.30,
      dry_branches: 0.0
    };
    const gcBin = new BinaryCollector();
    const heightsSlice = gcBin.append(hfBufRaw, 4);
    const densitySlice = gcBin.append(densBufRaw, 4);
    const albedoSlice = terrainAlbedo512Rgba ? gcBin.append(terrainAlbedo512Rgba, 4) : null;

    // Deduplicate identical (material, alphaCutoff) baked mip chains across pairs like fern_a/fern_b!
    const bakedAlbedoMipsCache = new Map();
    const bakedNormalMipsCache = new Map();
    const gcMeshesMeta = [];

    for (const gcm of manifest.groundCoverMeshes ?? []) {
      const matInfo = manifest.materials[gcm.material];
      const alphaCutoff = gcAlphaCutoffs[gcm.id] ?? 0.35;
      const texSize = 512;

      const albedoKey = `${gcm.material}|${alphaCutoff}`;
      let albedoMipsMeta = bakedAlbedoMipsCache.get(albedoKey);
      if (!albedoMipsMeta) {
        const albedoRgba = await loadCombinedRgba(matInfo.baseColor, {
          alphaUri: matInfo.alphaMode === "MASK" ? matInfo.alpha : null,
          alphaInvert: Boolean(matInfo.alphaInvert),
          size: texSize,
          isSrgb: true,
          bleed: matInfo.alphaMode === "MASK"
        });
        const mipChain = buildCoveragePreservingMipChain(albedoRgba, texSize, texSize, alphaCutoff);
        albedoMipsMeta = mipChain.map((mip) => {
          const s = gcBin.append(mip.data, 4);
          return { width: mip.width, height: mip.height, offset: s.offset, bytes: s.bytes };
        });
        bakedAlbedoMipsCache.set(albedoKey, albedoMipsMeta);
      }

      let normalMipsMeta = null;
      if (matInfo?.normal) {
        normalMipsMeta = bakedNormalMipsCache.get(matInfo.normal);
        if (!normalMipsMeta) {
          const normalRgba = await decodeRgbaResized(matInfo.normal, 512, { isSrgb: false });
          const mipChain = buildCoveragePreservingMipChain(normalRgba, 512, 512, 0.0);
          normalMipsMeta = mipChain.map((mip) => {
            const s = gcBin.append(mip.data, 4);
            return { width: mip.width, height: mip.height, offset: s.offset, bytes: s.bytes };
          });
          bakedNormalMipsCache.set(matInfo.normal, normalMipsMeta);
        }
      }

      const posSlice = gcBin.append(new Uint8Array(gcMeshBuf, gcm.posOff, gcm.posBytes), 4);
      const normSlice = gcBin.append(new Uint8Array(gcMeshBuf, gcm.normOff, gcm.normBytes), 4);
      const uvSlice = gcBin.append(new Uint8Array(gcMeshBuf, gcm.uvOff, gcm.uvBytes), 4);
      const idxSlice = gcBin.append(new Uint8Array(gcMeshBuf, gcm.idxOff, gcm.idxBytes), 4);

      gcMeshesMeta.push({
        id: gcm.id,
        object: gcm.object,
        material: gcm.material,
        densityChannel: gcm.densityChannel,
        authoredScale: gcm.authoredScale,
        localHeightM: gcm.localHeightM,
        alphaCutoff,
        vertexCount: gcm.vertexCount,
        triangleCount: gcm.triangleCount,
        posOffset: posSlice.offset,
        posBytes: posSlice.bytes,
        normOffset: normSlice.offset,
        normBytes: normSlice.bytes,
        uvOffset: uvSlice.offset,
        uvBytes: uvSlice.bytes,
        idxOffset: idxSlice.offset,
        idxBytes: idxSlice.bytes,
        albedoMips: albedoMipsMeta,
        normalMips: normalMipsMeta
      });
    }

    const rawGcBuf = gcBin.toBuffer();
    const gzGcBuf = gzipSync(rawGcBuf, { level: 6 });
    const gcMeta = {
      schema: "eengine-ground-cover-baked-v1",
      rawBytes: rawGcBuf.length,
      gzipBytes: gzGcBuf.length,
      rawSha256: sha256(rawGcBuf),
      terrain: {
        width: manifest.terrain.width,
        height: manifest.terrain.height,
        originX: manifest.terrain.originX,
        originZ: manifest.terrain.originZ,
        sizeX: manifest.terrain.sizeX,
        sizeZ: manifest.terrain.sizeZ,
        densityWidth: manifest.terrain.densityRgbaWidth ?? manifest.terrain.width,
        densityHeight: manifest.terrain.densityRgbaHeight ?? manifest.terrain.height,
        heightsOffset: heightsSlice.offset,
        heightsBytes: heightsSlice.bytes,
        densityOffset: densitySlice.offset,
        densityBytes: densitySlice.bytes,
        ...(albedoSlice
          ? {
              albedoWidth: 512,
              albedoHeight: 512,
              albedoOffset: albedoSlice.offset,
              albedoBytes: albedoSlice.bytes
            }
          : {})
      },
      meshes: gcMeshesMeta
    };
    await atomicWrite(join(cookedDir, "ground-cover-baked.bin.gz"), gzGcBuf);
    await atomicWrite(join(cookedDir, "ground-cover-baked.json"), JSON.stringify(gcMeta, null, 2) + "\n");

    if (manifest.skyHdr) {
      await copyFile(join(packDir, manifest.skyHdr), join(cookedDir, manifest.skyHdr));
    }

    console.log(
      `[prepare:vegetation-forest] Stage D done in ${((performance.now() - tStageD) / 1000).toFixed(1)}s: ` +
        `${gcMeshesMeta.length} ground-cover meshes with prebuilt mip chains ` +
        `(${(rawGcBuf.length / (1024 * 1024)).toFixed(1)} MiB raw -> ${(gzGcBuf.length / (1024 * 1024)).toFixed(2)} MiB gzip)`
    );
  }

  // Write top-level offline metadata manifest
  const forestMeta = {
    schema: "vegetation-forest-offline-v1",
    sourceSchema: manifest.schema,
    sourceGlbSha256: glbHash,
    releaseId: verifiedRelease.root.releaseId,
    skyHdr: manifest.skyHdr ?? null,
    stats: {
      prototypeCount: manifest.prototypes.length,
      macroMeshCount: meshes.length,
      macroInstanceCount: sceneProduct.placements,
      totalUniqueTriangles: cookReceipt.source.triangles,
      impostorLayerCount: impostorSpecies.length,
      groundCoverMeshCount: (manifest.groundCoverMeshes ?? []).length,
      pebbleNoShadowCount
    },
    foliageMaterialIndices,
    materialNamesByIndex,
    impostorByModel,
    cook: cookReceipt.evidence
  };
  await atomicWrite(join(cookedDir, "forest-offline-meta.json"), JSON.stringify(forestMeta, null, 2) + "\n");

  console.log(
    `[prepare:vegetation-forest] Complete in ${((performance.now() - tStart) / 1000).toFixed(1)}s -> ${cookedDir}`
  );
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
});
