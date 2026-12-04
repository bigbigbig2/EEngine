/**
 * Offline 6x6 Open-World City Builder & Asset Cooker for NVIDIA ORCA Emerald Square
 * (`examples/integrated/emerald-square/`).
 *
 * Usage:
 *   npm --prefix examples run prepare:emerald-square
 *   node examples/integrated/emerald-square/prepare.mjs [--skip-blender] [--skip-scene-cook] [--skip-impostors]
 *
 * Pipeline (1B + 2A + 3A: AVIF high q=80 + Spark BC7/BC5/BC4 + lazy GI MeshSDF + 2 Central Park blocks):
 *   Stage A1: Blender 5.2 LTS headless -> deduplicate 222->111 materials & 159->71 meshes, remove
 *             1.62M-tri Grass_HighPoly_24, decimate bloated street props, assemble exact 6x6 city
 *             (36 blocks + 24 EndCap + 4 EndCapCorner = 537.25 m x 537.25 m) via glTF instancing.
 *   Stage A2: Parallel FFmpeg DDS decode + 4-tier semantic resolution budgeting (T0 2K/1K, T1 1K/512,
 *             T2 512/256, T3 256) + DirectX->OpenGL normal Y flip + broken R(AO)=0 omission + constant
 *             scalar folding + SHA-256 PNG deduplication -> patch into textured GLB.
 *   Stage B : Native EEngine offline cook (OEGPACK V7 + 10-bit AVIF high + lazy Mesh SDF) ->
 *             `repackAssetRelease(..., { startupIndex: true, layout: "locality" })` -> atomic publish.
 *   Stage C : Headless Chrome WebGPU bake of `Japanese_Maple` (672 instances) unified whole-tree
 *             Octahedral Impostor (`8x8 @ 96px` = 768x768, 64 views, 64-ray AO + 16^3 canopy volume).
 *   Stage D : Central Park GPU GroundCover offline pack (exact rasterization of the 916 `ParkGrass_2`
 *             `Grass_Patterned` lawn triangles over both central Park blocks `153.5 m x 76.75 m`).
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
import { repackAssetRelease } from "../../../engine/tools/repack-asset-release.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");

const srcDir = process.env.EMERALD_SQUARE_SRC_DIR
  ? resolve(process.env.EMERALD_SQUARE_SRC_DIR)
  : resolve(root, ".local/assets/emerald-square-src");
const srcFbx = join(srcDir, "EmeraldSquare_Dusk.fbx");
const srcTexDir = join(srcDir, "Textures");

const cookedDir = process.env.EMERALD_SQUARE_COOKED_DIR
  ? resolve(process.env.EMERALD_SQUARE_COOKED_DIR)
  : resolve(root, ".local/assets/emerald-square-cooked");
const workDir = resolve(root, ".local/assets/.cook-emerald-square");
const geomGlbPath = join(workDir, "emerald-square-geom.glb");
const rawMetaPath = join(workDir, "emerald-raw-meta.json");
const preparedTexDir = join(workDir, "prepared-textures");
const texturedGlbPath = join(workDir, "emerald-square-6x6.glb");
const cookOutDir = join(workDir, "release-raw");
const repackOutDir = join(workDir, "release-startup");

const BLENDER_BIN = process.env.BLENDER_BIN ?? "D:\\blender\\blender.exe";
const IMAGE_QUALITY = process.env.EENGINE_IMAGE_QUALITY ?? "high"; // 1B: high (q=80)

const cliArgs = process.argv.slice(2);
const flags = new Set(cliArgs.filter((a) => !a.includes("=")));

const sharpRequire = createRequire(resolve(root, ".local/offline-cook-deps/package.json"));
const sharp = sharpRequire("sharp");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function srgbByteToLinear(b) {
  const c = b / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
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

function runCommand(bin, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: "inherit", ...opts });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${bin} exited with code ${code}`));
    });
  });
}

// =========================================================================
// 4-Tier Semantic Resolution Budget for Online Web Showcase
// =========================================================================
const TIER0_HERO = new Set([
  "Road",
  "Sheleg_1F_Concrete",
  "Sheleg_2F_Concrete",
  "Tower_Moulding_Big",
  "Tower_Observation_Arch",
  "Tower_Windows_Ball",
  "hotel_arch",
  "hotel_moulding",
  "Arch",
  "arch_1f",
  "KWOW",
  "Bus_Body",
  "Emissive_Window_Inst",
  "Emissive_Window_2_Inst",
  "Grass_Patterned",
  "trampled_sand",
  "PineForestFloor"
]);

const TIER2_PROPS = new Set([
  "Bench",
  "SteelBench",
  "Picnic_Table1",
  "BikeRacks",
  "Bollard",
  "Hydrant",
  "ParkingMeter",
  "DumpsterBrown",
  "Trash",
  "Trash_Black",
  "Recycling",
  "StreetSigns",
  "Sign",
  "Banners1",
  "PoleBanner_1",
  "Chalboard_Material_3",
  "Chalkboard_1",
  "Chalkboard_Material_6",
  "Chalkboard_Sign_2",
  "Chalkboard_Sign_4",
  "Chalkboard_Sign_5",
  "Chalkboard_Sign_7",
  "Leasing",
  "Open",
  "OpenHouse",
  "Signal",
  "Railing_Black",
  "Metal_Dividers",
  "Blue",
  "Green",
  "Red"
]);

const TIER3_TINY = new Set(["Pink_Flower", "FlowerStem_05", "WorldGridMaterial"]);

function textureTierForMaterial(matName) {
  const base = matName.replace(/_DS$/, "").replace(/_\d+$/, "");
  if (TIER0_HERO.has(base)) {
    return { tier: 0, baseColor: 2048, normal: 1024, specular: 512, emissive: 1024 };
  }
  if (TIER3_TINY.has(base)) {
    return { tier: 3, baseColor: 256, normal: 256, specular: 256, emissive: 256 };
  }
  if (TIER2_PROPS.has(base)) {
    return { tier: 2, baseColor: 512, normal: 512, specular: 256, emissive: 512 };
  }
  // Tier 1: secondary architecture, frames, awnings, trim, roofs, foliage, bark
  return { tier: 1, baseColor: 1024, normal: 1024, specular: 512, emissive: 512 };
}

function readDdsDims(filePath) {
  return readFile(filePath).then((buf) => ({
    w: buf.readUInt32LE(16),
    h: buf.readUInt32LE(12)
  }));
}

function decodeDdsViaFfmpeg(filePath, targetW, targetH) {
  return new Promise((resolvePromise, reject) => {
    const args = [
      "-v", "error",
      "-i", filePath,
      "-vf", `scale=${targetW}:${targetH}:flags=lanczos`,
      "-f", "rawvideo",
      "-pix_fmt", "rgba",
      "pipe:1"
    ];
    const child = spawn("ffmpeg", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`ffmpeg decode failed for ${filePath}: ${stderr}`));
      else {
        const raw = Buffer.concat(chunks);
        assert.equal(raw.byteLength, targetW * targetH * 4, `Unexpected RGBA byte length for ${filePath}`);
        resolvePromise(raw);
      }
    });
  });
}

function computeRgbaStats(rgba) {
  const min = [255, 255, 255, 255];
  const max = [0, 0, 0, 0];
  const sum = [0, 0, 0, 0];
  const n = rgba.length >> 2;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r < min[0]) min[0] = r;
    if (r > max[0]) max[0] = r;
    sum[0] += r;
    if (g < min[1]) min[1] = g;
    if (g > max[1]) max[1] = g;
    sum[1] += g;
    if (b < min[2]) min[2] = b;
    if (b > max[2]) max[2] = b;
    sum[2] += b;
    if (a < min[3]) min[3] = a;
    if (a > max[3]) max[3] = a;
    sum[3] += a;
  }
  return {
    min,
    max,
    mean: sum.map((s) => s / Math.max(1, n))
  };
}

/** Dilate valid RGB into transparent pixels so mip filtering never bleeds dark fringes on foliage. */
function bleedRgbaOverAlpha(rgba, width, height, passes = 4) {
  const out = new Uint8Array(rgba);
  let valid = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    valid[i] = out[i * 4 + 3] >= 24 ? 1 : 0;
  }
  const offsets = [
    [-1, 0], [1, 0], [0, -1], [0, 1],
    [-1, -1], [1, -1], [-1, 1], [1, 1]
  ];
  for (let pass = 0; pass < passes; pass++) {
    const nextValid = new Uint8Array(valid);
    let filled = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (valid[idx]) continue;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (const [dx, dy] of offsets) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const nIdx = ny * width + nx;
          if (!valid[nIdx]) continue;
          sr += out[nIdx * 4];
          sg += out[nIdx * 4 + 1];
          sb += out[nIdx * 4 + 2];
          cnt++;
        }
        if (cnt > 0) {
          out[idx * 4] = Math.round(sr / cnt);
          out[idx * 4 + 1] = Math.round(sg / cnt);
          out[idx * 4 + 2] = Math.round(sb / cnt);
          nextValid[idx] = 1;
          filled++;
        }
      }
    }
    valid = nextValid;
    if (filled === 0) break;
  }
  return out;
}

async function encodePng(buf, width, height, channels) {
  return sharp(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), {
    raw: { width, height, channels }
  })
    .png({ compressionLevel: 6 })
    .toBuffer();
}

function rgbaToRgb(rgba) {
  const n = rgba.length >> 2;
  const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return rgb;
}

/** Convert DirectX (-Y) BC5 normal RGBA to standard OpenGL (+Y) RGB with reconstructed unit Z. */
function convertDxNormalToGlRgb(rgba) {
  const n = rgba.length >> 2;
  const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const r = rgba[i];
    const g = 255 - rgba[i + 1]; // DirectX -Y -> OpenGL +Y
    const nx = (r / 255) * 2 - 1;
    const ny = (g / 255) * 2 - 1;
    const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
    rgb[j] = r;
    rgb[j + 1] = g;
    rgb[j + 2] = Math.round(clamp(nz * 0.5 + 0.5, 0, 1) * 255);
  }
  return rgb;
}

/** Pack glTF metallicRoughness RGB: R=255 (unused), G=Roughness, B=Metallic (or 0 if dielectric). */
function packMetallicRoughnessRgb(rgba, zeroMetal) {
  const n = rgba.length >> 2;
  const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = 255;
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = zeroMetal ? 0 : rgba[i + 2];
  }
  return rgb;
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

function parseGlb(buf) {
  assert.equal(buf.readUInt32LE(0), 0x46546c67, "Invalid GLB magic");
  assert.equal(buf.readUInt32LE(4), 2, "GLB version must be 2");
  const jsonLen = buf.readUInt32LE(12);
  assert.equal(buf.readUInt32LE(16), 0x4e4f534a, "Expected JSON chunk");
  const doc = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  const binOff = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binOff);
  assert.equal(buf.readUInt32LE(binOff + 4), 0x004e4942, "Expected BIN chunk");
  const bin = buf.subarray(binOff + 8, binOff + 8 + binLen);
  return { doc, bin };
}

function buildGlbFromChunks(gltfJson, binChunks, binByteLength) {
  const jsonBufRaw = Buffer.from(JSON.stringify(gltfJson), "utf8");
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
  const shardBuf = await readFile(resolve(releaseDir, row.uri));
  const offset = Number(BigInt(row.offset));
  return JSON.parse(shardBuf.subarray(offset, offset + row.bytes).toString("utf8"));
}

/** Extract typed array from a glTF accessor inside (doc, bin). */
function readGltfAccessor(doc, bin, accessorIndex) {
  const acc = doc.accessors[accessorIndex];
  const bv = doc.bufferViews[acc.bufferView];
  const byteOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const numComp = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[acc.type];
  const count = acc.count * numComp;
  const stride = bv.byteStride ?? 0;
  const Ctor = {
    5121: Uint8Array,
    5123: Uint16Array,
    5125: Uint32Array,
    5126: Float32Array
  }[acc.componentType];
  assert.ok(Ctor, `Unsupported accessor componentType ${acc.componentType}`);
  const bpe = Ctor.BYTES_PER_ELEMENT;
  if (!stride || stride === numComp * bpe) {
    const slice = bin.subarray(byteOffset, byteOffset + count * bpe);
    const out = new Ctor(count);
    new Uint8Array(out.buffer).set(slice);
    return out;
  }
  const out = new Ctor(count);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  for (let i = 0; i < acc.count; i++) {
    const base = byteOffset + i * stride;
    for (let c = 0; c < numComp; c++) {
      const o = base + c * bpe;
      out[i * numComp + c] =
        acc.componentType === 5126 ? dv.getFloat32(o, true)
        : acc.componentType === 5125 ? dv.getUint32(o, true)
        : acc.componentType === 5123 ? dv.getUint16(o, true)
        : dv.getUint8(o);
    }
  }
  return out;
}

/** Fast 2D triangle rasterization with soft distance feathering for Central Park GroundCover density. */
function rasterizeParkLawnDensity(trianglesEE, originX, originZ, sizeX, sizeZ, width, height) {
  const mask = new Float32Array(width * height);
  const dx = sizeX / width;
  const dz = sizeZ / height;

  for (const tri of trianglesEE) {
    const [x0, z0, x1, z1, x2, z2] = tri;
    const minPx = Math.max(0, Math.floor((Math.min(x0, x1, x2) - originX) / dx));
    const maxPx = Math.min(width - 1, Math.ceil((Math.max(x0, x1, x2) - originX) / dx));
    const minPz = Math.max(0, Math.floor((Math.min(z0, z1, z2) - originZ) / dz));
    const maxPz = Math.min(height - 1, Math.ceil((Math.max(z0, z1, z2) - originZ) / dz));
    const denom = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
    if (Math.abs(denom) < 1e-8) continue;
    const invD = 1 / denom;

    for (let py = minPz; py <= maxPz; py++) {
      const wz = originZ + (py + 0.5) * dz;
      for (let px = minPx; px <= maxPx; px++) {
        const wx = originX + (px + 0.5) * dx;
        const w0 = ((z1 - z2) * (wx - x2) + (x2 - x1) * (wz - z2)) * invD;
        const w1 = ((z2 - z0) * (wx - x2) + (x0 - x2) * (wz - z2)) * invD;
        const w2 = 1 - w0 - w1;
        if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
          mask[py * width + px] = 1.0;
        }
      }
    }
  }

  // Erode 1 texel from path borders so blades never poke over curbs/sand paths, then 3x3 smooth feather
  const eroded = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let minN = 1.0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = clamp(y + oy, 0, height - 1);
        for (let ox = -1; ox <= 1; ox++) {
          const nx = clamp(x + ox, 0, width - 1);
          const v = mask[ny * width + nx];
          if (v < minN) minN = v;
        }
      }
      eroded[y * width + x] = minN;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  const hash2 = (x, y) => {
    const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const vnoise = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };

  let covered = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Soft 3x3 average on eroded mask
      let s = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = clamp(y + oy, 0, height - 1);
        for (let ox = -1; ox <= 1; ox++) {
          const nx = clamp(x + ox, 0, width - 1);
          s += eroded[ny * width + nx];
        }
      }
      const m = s / 9;
      const idx = (y * width + x) * 4;
      if (m > 0.04) {
        const fbm = 0.65 * vnoise(x * 0.06, y * 0.06) + 0.35 * vnoise(x * 0.16, y * 0.16);
        const lush = clamp(m * (0.72 + 0.28 * fbm), 0, 1);
        const clover = clamp(m * Math.max(0, fbm - 0.35) * 1.4, 0, 1);
        rgba[idx] = Math.round(lush * 255);      // R: manicured city park lawn grass
        rgba[idx + 1] = Math.round(clover * 255); // G: slightly taller grass tuft patches
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 255;
        covered++;
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 255;
      }
    }
  }
  return { rgba, coveredFraction: covered / (width * height) };
}

async function main() {
  const tStart = performance.now();
  await mkdir(workDir, { recursive: true });
  await mkdir(preparedTexDir, { recursive: true });
  await mkdir(cookedDir, { recursive: true });

  assert.ok(existsSync(srcFbx), `Missing Emerald Square FBX: ${srcFbx}`);
  assert.ok(existsSync(srcTexDir), `Missing Emerald Square Textures dir: ${srcTexDir}`);

  // =========================================================================
  // STAGE A1: Blender 6x6 Geometry Deduplication & Export
  // =========================================================================
  if (!flags.has("--skip-blender") || !existsSync(geomGlbPath) || !existsSync(rawMetaPath)) {
    console.log("[prepare:emerald-square] Stage A1: Running Blender 6x6 builder...");
    await runCommand(BLENDER_BIN, [
      "--background",
      "--factory-startup",
      "--python", join(here, "build-emerald-square.py"),
      "--",
      "--fbx", srcFbx,
      "--out-glb", geomGlbPath,
      "--out-meta", rawMetaPath
    ]);
  } else {
    console.log("[prepare:emerald-square] Stage A1: Reusing existing Blender geometry GLB (--skip-blender).");
  }

  const rawMeta = JSON.parse(await readFile(rawMetaPath, "utf8"));
  const geomGlbBytes = await readFile(geomGlbPath);
  const { doc: gltfDoc, bin: geomBin } = parseGlb(geomGlbBytes);

  // =========================================================================
  // STAGE A2: Parallel FFmpeg DDS -> Tiered PBR PNG + Content-Hash Dedup
  // =========================================================================
  const tStageA2 = performance.now();
  console.log(`[prepare:emerald-square] Stage A2: Processing PBR textures for ${gltfDoc.materials.length} canonical materials...`);

  // Collect all unique (ddsFile, role, targetSize) conversion jobs
  const jobMap = new Map();
  const matJobKeys = new Map();

  for (const mat of gltfDoc.materials) {
    const info = rawMeta.canonicalMaterials[mat.name];
    assert.ok(info, `Missing canonicalMaterials entry for ${mat.name}`);
    const tier = textureTierForMaterial(mat.name);
    const keys = {};
    for (const role of ["baseColor", "normal", "specular", "emissive"]) {
      const fn = info[role];
      if (!fn) continue;
      const targetSize = tier[role];
      const key = `${role}:${targetSize}:${fn}`;
      keys[role] = key;
      if (!jobMap.has(key)) {
        jobMap.set(key, { key, role, fn, targetSize, doubleSided: info.doubleSided });
      }
    }
    matJobKeys.set(mat.name, { info, tier, keys });
  }

  const jobs = [...jobMap.values()];
  const jobResults = new Map();
  let nextJob = 0;
  let constantFolded = 0;
  let flatNormalDropped = 0;

  const texWorkers = Array.from({ length: 10 }, async () => {
    while (nextJob < jobs.length) {
      const job = jobs[nextJob++];
      const fullPath = join(srcTexDir, job.fn);
      const { w: srcW, h: srcH } = await readDdsDims(fullPath);
      const outW = Math.min(srcW, job.targetSize);
      const outH = Math.min(srcH, job.targetSize);
      const rgba = await decodeDdsViaFfmpeg(fullPath, outW, outH);
      const stats = computeRgbaStats(rgba);

      if (job.role === "baseColor") {
        const hasRealAlpha = stats.min[3] < 250;
        const isConstColor = !hasRealAlpha && [0, 1, 2].every((c) => stats.max[c] - stats.min[c] <= 2);
        if (isConstColor) {
          constantFolded++;
          jobResults.set(job.key, {
            kind: "scalar",
            baseColorFactor: [
              srgbByteToLinear(stats.mean[0]),
              srgbByteToLinear(stats.mean[1]),
              srgbByteToLinear(stats.mean[2]),
              1.0
            ],
            hasRealAlpha: false
          });
        } else if (hasRealAlpha) {
          const bled = bleedRgbaOverAlpha(rgba, outW, outH, 4);
          const png = await encodePng(bled, outW, outH, 4);
          jobResults.set(job.key, { kind: "texture", png, hash: sha256(png), hasRealAlpha: true, w: outW, h: outH });
        } else {
          const rgb = rgbaToRgb(rgba);
          const png = await encodePng(rgb, outW, outH, 3);
          jobResults.set(job.key, { kind: "texture", png, hash: sha256(png), hasRealAlpha: false, w: outW, h: outH });
        }
      } else if (job.role === "normal") {
        const isFlat = (stats.max[0] - stats.min[0] <= 2 && stats.max[1] - stats.min[1] <= 2) || outW <= 2;
        if (isFlat) {
          flatNormalDropped++;
          jobResults.set(job.key, { kind: "omit" });
        } else {
          const rgb = convertDxNormalToGlRgb(rgba);
          const png = await encodePng(rgb, outW, outH, 3);
          jobResults.set(job.key, { kind: "texture", png, hash: sha256(png), w: outW, h: outH });
        }
      } else if (job.role === "specular") {
        // NOTE: Emerald Square _Specular.dds has R(AO) ~ 0 everywhere; NEVER bind occlusionTexture!
        // G = Roughness, B = Metallic
        const roughConst = stats.max[1] - stats.min[1] <= 4;
        const metalZero = stats.max[2] <= 4;
        const metalConst = stats.max[2] - stats.min[2] <= 4;
        if (roughConst && metalConst) {
          constantFolded++;
          jobResults.set(job.key, {
            kind: "scalar",
            roughnessFactor: clamp(stats.mean[1] / 255, 0.06, 0.98),
            metallicFactor: metalZero ? 0.0 : clamp(stats.mean[2] / 255, 0.0, 1.0)
          });
        } else {
          const rgb = packMetallicRoughnessRgb(rgba, metalZero);
          const png = await encodePng(rgb, outW, outH, 3);
          jobResults.set(job.key, {
            kind: "texture",
            png,
            hash: sha256(png),
            roughnessFactor: 1.0,
            metallicFactor: metalZero ? 0.0 : 1.0,
            w: outW,
            h: outH
          });
        }
      } else if (job.role === "emissive") {
        const isConst = [0, 1, 2].every((c) => stats.max[c] - stats.min[c] <= 2);
        if (isConst) {
          constantFolded++;
          jobResults.set(job.key, {
            kind: "scalar",
            emissiveFactor: [
              srgbByteToLinear(stats.mean[0]),
              srgbByteToLinear(stats.mean[1]),
              srgbByteToLinear(stats.mean[2])
            ]
          });
        } else {
          const rgb = rgbaToRgb(rgba);
          const png = await encodePng(rgb, outW, outH, 3);
          jobResults.set(job.key, { kind: "texture", png, hash: sha256(png), w: outW, h: outH });
        }
      }
    }
  });
  await Promise.all(texWorkers);

  // Content-addressed PNG deduplication & GLB embedding
  const binCollector = new BinaryCollector();
  binCollector.append(geomBin, 4); // preserve all existing geometry bufferView offsets unchanged!
  const bufferViews = [...(gltfDoc.bufferViews ?? [])];
  const images = [];
  const textures = [];
  const samplers = [
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 } // linear + trilinear repeat
  ];
  const hashToTexIndex = new Map();
  const hashToDiskFile = new Map();
  let totalPngBytes = 0;

  async function admitPngTexture(res, debugName) {
    if (hashToTexIndex.has(res.hash)) {
      return { texIndex: hashToTexIndex.get(res.hash), diskFile: hashToDiskFile.get(res.hash) };
    }
    const slice = binCollector.append(res.png, 4);
    const bvIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: slice.offset, byteLength: slice.bytes });
    const imgIndex = images.length;
    images.push({ name: debugName, mimeType: "image/png", bufferView: bvIndex });
    const texIndex = textures.length;
    textures.push({ sampler: 0, source: imgIndex });
    hashToTexIndex.set(res.hash, texIndex);
    totalPngBytes += slice.bytes;

    // Also persist prepared PNGs for Japanese_Maple impostor baking (Stage C)
    const diskFile = `${res.hash.slice(0, 16)}_${debugName.replace(/[^a-zA-Z0-9_]/g, "_")}.png`;
    hashToDiskFile.set(res.hash, diskFile);
    await writeFile(join(preparedTexDir, diskFile), res.png);
    return { texIndex, diskFile };
  }

  const newMaterials = [];
  const gltfMaterialNames = [];
  const materialRoleMeta = {};

  for (const origMat of gltfDoc.materials) {
    const matName = origMat.name;
    const { info, keys } = matJobKeys.get(matName);
    const bcRes = keys.baseColor ? jobResults.get(keys.baseColor) : null;
    const nmRes = keys.normal ? jobResults.get(keys.normal) : null;
    const spRes = keys.specular ? jobResults.get(keys.specular) : null;
    const emRes = keys.emissive ? jobResults.get(keys.emissive) : null;

    const pbr = {
      baseColorFactor: [1, 1, 1, 1],
      metallicFactor: 0.0,
      roughnessFactor: 0.78
    };
    let albedoDiskFile = null;
    let normalDiskFile = null;
    let isFoliage = false;

    if (bcRes) {
      if (bcRes.kind === "scalar") {
        pbr.baseColorFactor = bcRes.baseColorFactor;
      } else {
        const added = await admitPngTexture(bcRes, `${matName}_bc`);
        pbr.baseColorTexture = { index: added.texIndex };
        albedoDiskFile = added.diskFile;
        isFoliage = bcRes.hasRealAlpha;
      }
    }

    if (spRes) {
      if (spRes.kind === "scalar") {
        pbr.roughnessFactor = spRes.roughnessFactor;
        pbr.metallicFactor = spRes.metallicFactor;
      } else {
        const added = await admitPngTexture(spRes, `${matName}_mr`);
        pbr.metallicRoughnessTexture = { index: added.texIndex };
        pbr.roughnessFactor = spRes.roughnessFactor;
        pbr.metallicFactor = spRes.metallicFactor;
      }
    }

    const gltfMat = {
      name: matName,
      pbrMetallicRoughness: pbr,
      doubleSided: Boolean(info.doubleSided || isFoliage)
    };

    if (nmRes && nmRes.kind === "texture") {
      const added = await admitPngTexture(nmRes, `${matName}_nm`);
      gltfMat.normalTexture = { index: added.texIndex };
      normalDiskFile = added.diskFile;
    }

    let isEmissive = false;
    if (emRes) {
      isEmissive = true;
      if (emRes.kind === "scalar") {
        gltfMat.emissiveFactor = emRes.emissiveFactor;
      } else {
        const added = await admitPngTexture(emRes, `${matName}_em`);
        gltfMat.emissiveTexture = { index: added.texIndex };
        gltfMat.emissiveFactor = [1, 1, 1];
      }
    }

    if (isFoliage) {
      gltfMat.alphaMode = "MASK";
      gltfMat.alphaCutoff = 0.45;
      gltfMat.extras = {
        eengineFoliage: {
          preserveCoverage: true,
          translucencyWeight: 0.45
        }
      };
    } else {
      gltfMat.alphaMode = "OPAQUE";
    }

    const low = matName.toLowerCase();
    const isGlass = low === "glass" || low === "hotel_windows" || low.includes("glass_sign");
    const isRoad = low === "road" || low.startsWith("road_");

    newMaterials.push(gltfMat);
    gltfMaterialNames.push(matName);
    materialRoleMeta[matName] = {
      isFoliage,
      isEmissive,
      isGlass,
      isRoad,
      albedoFile: albedoDiskFile,
      normalFile: normalDiskFile,
      baseColorFactor: pbr.baseColorFactor,
      roughnessFactor: pbr.roughnessFactor,
      metallicFactor: pbr.metallicFactor,
      alphaCutoff: gltfMat.alphaCutoff ?? 0.45
    };
  }

  gltfDoc.bufferViews = bufferViews;
  gltfDoc.buffers = [{ byteLength: binCollector.byteLength }];
  gltfDoc.images = images;
  gltfDoc.textures = textures;
  gltfDoc.samplers = samplers;
  gltfDoc.materials = newMaterials;
  gltfDoc.asset = { version: "2.0", generator: "eengine-emerald-square-prepare-v1" };

  const texturedGlbBytes = buildGlbFromChunks(gltfDoc, binCollector.chunks, binCollector.byteLength);
  await atomicWrite(texturedGlbPath, texturedGlbBytes);
  const glbSha256 = sha256(texturedGlbBytes);

  console.log(
    `[prepare:emerald-square] Stage A2 done in ${((performance.now() - tStageA2) / 1000).toFixed(1)}s: ` +
      `${jobs.length} DDS inputs -> ${images.length} unique deduplicated PNGs ` +
      `(${constantFolded} folded to scalars, ${flatNormalDropped} flat normals dropped, ` +
      `PNG sum ${(totalPngBytes / 1048576).toFixed(1)} MiB, GLB ${(texturedGlbBytes.length / 1048576).toFixed(1)} MiB)`
  );

  // =========================================================================
  // STAGE B: Native EEngine Offline Cook (1B AVIF high + 2A lazy MeshSDF)
  //          + Locality Repack & Frustum Startup Index
  // =========================================================================
  const tStageB = performance.now();
  process.env.EENGINE_IMAGE_QUALITY = IMAGE_QUALITY;
  if (!flags.has("--skip-scene-cook") || !existsSync(join(cookOutDir, "release.json"))) {
    console.log(`[prepare:emerald-square] Stage B: Running cookOfflineScene (resident AVIF ${IMAGE_QUALITY}, Spark GPU BC7/BC5/BC4, OEGPACK V7)...`);
    await rm(cookOutDir, { recursive: true, force: true });
    await cookOfflineScene({
      input: texturedGlbPath,
      output: cookOutDir,
      workers: 4,
      prepareConcurrency: 4,
      cookThreads: 4,
      tiled: false,
      cookMode: "fixed",
      assemblyBaseBytes: 1280 * 1024 * 1024,
      domainCapacityBytes: 1536 * 1024 * 1024,
      memoryLimit: 4096 * 1024 * 1024,
      assemblyMemoryBudget: 4096 * 1024 * 1024
    });
  } else {
    console.log("[prepare:emerald-square] Stage B: Reusing existing scene cook (--skip-scene-cook).");
  }

  console.log("[prepare:emerald-square] Stage B2: Repacking with locality layout + frustum startupIndex...");
  await rm(repackOutDir, { recursive: true, force: true });
  const repackResult = await repackAssetRelease(cookOutDir, repackOutDir, {
    startupIndex: true,
    layout: "locality"
  });

  await Promise.all([
    rm(join(cookedDir, "shards"), { recursive: true, force: true }),
    rm(join(cookedDir, "locators"), { recursive: true, force: true }),
    rm(join(cookedDir, "startup"), { recursive: true, force: true }),
    rm(join(cookedDir, "release.json"), { force: true })
  ]);
  await publishScenePackage(repackOutDir, cookedDir);

  const geometryCook = JSON.parse(await readFile(join(cookOutDir, "geometry-cook.json"), "utf8"));
  const sizeAccounting = JSON.parse(await readFile(join(cookOutDir, "size-accounting.json"), "utf8"));
  const verifiedRelease = await verifyAssetRelease(cookedDir);
  const sceneProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, verifiedRelease.root.scene);
  const materialProduct = await readReleaseBlobJson(cookedDir, verifiedRelease.rows, sceneProduct.material);

  // Map glTF material indices -> cooked material slots
  const liveMaterials = [
    ...new Set(geometryCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))
  ].sort((a, b) => a - b);
  assert.equal(liveMaterials.length, materialProduct.instances.length);
  const gltfToCookedMaterial = new Map(liveMaterials.map((gltfMatIdx, slot) => [gltfMatIdx, slot]));

  const foliageMaterialIndices = [];
  const emissiveMaterialIndices = [];
  const roadMaterialIndices = [];
  const glassMaterialIndices = [];
  const parkGrassMaterialIndices = [];

  for (let slot = 0; slot < liveMaterials.length; slot++) {
    const matName = gltfMaterialNames[liveMaterials[slot]];
    const role = materialRoleMeta[matName];
    if (role.isFoliage) foliageMaterialIndices.push(slot);
    if (role.isEmissive) emissiveMaterialIndices.push(slot);
    if (role.isRoad) roadMaterialIndices.push(slot);
    if (role.isGlass) glassMaterialIndices.push(slot);
    if (matName.startsWith("Grass_Patterned")) parkGrassMaterialIndices.push(slot);
  }

  // Map glTF mesh index -> cooked model index (meshes with >8 prims split into multiple prototypes)
  const meshToModelIndices = new Map();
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
    if (!meshToModelIndices.has(proto.mesh)) meshToModelIndices.set(proto.mesh, []);
    meshToModelIndices.get(proto.mesh).push(modelIndex);
  }
  assert.equal(modelKeyToIndex.size, sceneProduct.models.length);

  console.log(
    `[prepare:emerald-square] Stage B done in ${((performance.now() - tStageB) / 1000).toFixed(1)}s: ` +
      `releaseId=${verifiedRelease.root.releaseId.slice(0, 12)}..., ${sceneProduct.models.length} models, ` +
      `${sceneProduct.placements} placements, ${repackResult.shards.length} shards, ` +
      `startupIndex=${(verifiedRelease.root.startup.bytes / 1024).toFixed(1)} KiB`
  );

  // =========================================================================
  // STAGE C: Offline Headless Chrome WebGPU Bake of Japanese_Maple Impostor
  //          (672 street trees -> 8x8 @ 96px = 768x768, 64-ray AO + 16^3 vol)
  // =========================================================================
  const tStageC = performance.now();
  const mapleMeshIdx = gltfDoc.meshes.findIndex((m) => m.name === "M_Japanese_Maple100");
  assert.ok(mapleMeshIdx >= 0, "Could not find M_Japanese_Maple100 mesh in GLB");
  const mapleModelIndices = meshToModelIndices.get(mapleMeshIdx) ?? [];
  assert.ok(mapleModelIndices.length >= 1, `Expected >=1 cooked model for Japanese_Maple, got ${mapleModelIndices.length}`);

  let bakedImpostorMeta;
  if (
    !flags.has("--skip-impostors") ||
    !existsSync(join(cookedDir, "impostors-meta.json")) ||
    !existsSync(join(cookedDir, "impostors-atlas.bin.gz"))
  ) {
    console.log("[prepare:emerald-square] Stage C: Baking Japanese_Maple (672 instances) 8x8@128px Octahedral Impostor on WebGPU...");
    const { createServer } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href
    );
    const { chromium } = await import(
      pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href
    );

    const gridSize = 8;
    const cellSize = 128;
    const atlasSize = gridSize * cellSize; // 1024x1024 -> crisp AAA quality, ~3-4 MiB gzip for 1 species!
    const planeBytes = atlasSize * atlasSize * 4;
    const canopyVolumeBytes = 16 * 16 * 16 * 2;
    const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;

    const bakerGeom = new BinaryCollector();
    const mapleMesh = gltfDoc.meshes[mapleMeshIdx];
    const submeshes = [];
    for (let pi = 0; pi < mapleMesh.primitives.length; pi++) {
      const prim = mapleMesh.primitives[pi];
      const pos = readGltfAccessor(gltfDoc, geomBin, prim.attributes.POSITION);
      const norm = readGltfAccessor(gltfDoc, geomBin, prim.attributes.NORMAL);
      const uv = readGltfAccessor(gltfDoc, geomBin, prim.attributes.TEXCOORD_0);
      const rawIdx = readGltfAccessor(gltfDoc, geomBin, prim.indices);
      const idx = rawIdx instanceof Uint32Array ? rawIdx : Uint32Array.from(rawIdx);
      const matName = gltfMaterialNames[prim.material];
      const posS = bakerGeom.append(pos, 4);
      const normS = bakerGeom.append(norm, 4);
      const uvS = bakerGeom.append(uv, 4);
      const idxS = bakerGeom.append(idx, 4);
      submeshes.push({
        name: `maple_prim_${pi}`,
        material: matName,
        posOff: posS.offset,
        posBytes: posS.bytes,
        normOff: normS.offset,
        normBytes: normS.bytes,
        uvOff: uvS.offset,
        uvBytes: uvS.bytes,
        idxOff: idxS.offset,
        idxBytes: idxS.bytes
      });
    }
    const bakerGeomBuf = Buffer.concat(bakerGeom.chunks);

    const bakerJobSpec = {
      gridSize,
      cellSize,
      materials: Object.fromEntries(
        submeshes.map((s) => [s.material, materialRoleMeta[s.material]])
      ),
      impostors: [
        {
          layerIndex: 0,
          name: "Japanese_Maple",
          alphaCutoff: 0.42,
          submeshes
        }
      ]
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
    mat.metallic_factor = info.metallicFactor ?? 0.0;
    if (info.isFoliage) {
      mat.transparency_mode = TransparencyMode.AlphaTested;
      mat.alpha_method = "threshold";
      mat.alpha_cutoff = info.alphaCutoff ?? 0.42;
      mat.draw_side = DrawSide.Double;
      mat.translucency_color.set(0.55, 0.28, 0.14, 1);
      mat.translucency_weight = 0.45;
      mat.subsurface_power = 7.0;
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
      const geom = new Geometry(builder.toSourceGeometry({ sourceId: "es-bake:" + sub.name }));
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

    const layerBuffers = [];
    const layerMetas = [];
    const bakeServerPlugin = {
      name: "emerald-square-baker-io",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (url.pathname === "/favicon.ico") { res.statusCode = 204; res.end(); return; }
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
        ignoreDefaultArgs: ["--enable-unsafe-swiftshader", "--no-sandbox", "--unsafely-disable-devtools-self-xss-warnings"]
      });
      const page = await browser.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") pageErrors.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/baker.html`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => typeof window.__runOfflineImpostorBake === "function", { timeout: 60000 });
      const count = await page.evaluate(() => window.__runOfflineImpostorBake());
      assert.equal(count, 1);
      if (pageErrors.length > 0) throw new Error(`Impostor baker errors:\n${pageErrors.join("\n")}`);
    } finally {
      if (browser) await browser.close();
      await server.close();
    }

    const atlasCollector = new BinaryCollector();
    const buf = layerBuffers[0];
    const m = layerMetas[0];
    const albSlice = atlasCollector.append(buf.subarray(0, planeBytes), 4);
    const ndSlice = atlasCollector.append(buf.subarray(planeBytes, planeBytes * 2), 4);
    const ormSlice = atlasCollector.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
    const visSlice = atlasCollector.append(buf.subarray(planeBytes * 3, planeBytes * 4), 4);
    const volSlice = atlasCollector.append(buf.subarray(planeBytes * 4, expectedUploadBytes), 4);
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
      layers: [{
        ...m,
        albedoOffset: albSlice.offset,
        normalDepthOffset: ndSlice.offset,
        ormSssOffset: ormSlice.offset,
        canopyVisOffset: visSlice.offset,
        canopyVolumeOffset: volSlice.offset,
        canopyVolumeBytes,
        planeBytes
      }]
    };
    await atomicWrite(join(cookedDir, "impostors-meta.json"), JSON.stringify(bakedImpostorMeta, null, 2));
    console.log(
      `[prepare:emerald-square] Stage C done in ${((performance.now() - tStageC) / 1000).toFixed(1)}s: ` +
        `Japanese_Maple ${gridSize}x${gridSize}@${cellSize}px impostor (${(gzAtlas.byteLength / 1048576).toFixed(2)} MiB gzip)`
    );
  } else {
    bakedImpostorMeta = JSON.parse(await readFile(join(cookedDir, "impostors-meta.json"), "utf8"));
  }

  const impostorByModel = {};
  const l0 = bakedImpostorMeta.layers[0];
  const sharedSphere = [l0.center[0], l0.center[1], l0.center[2], l0.radius];
  // First cooked model (e.g. opaque trunk) owns the unified whole-tree impostor draw;
  // any sibling cohort models (e.g. alpha-masked foliage) switch out of VG in lockstep via follower=true.
  mapleModelIndices.forEach((modelIdx, i) => {
    impostorByModel[String(modelIdx)] = i === 0
      ? { layer: 0, boundsSphere: sharedSphere }
      : { layer: 0, boundsSphere: sharedSphere, follower: true };
  });

  // =========================================================================
  // STAGE D: Central Park GPU GroundCover Pack (replaces 1.62M-tri static grass!)
  // =========================================================================
  const tStageD = performance.now();
  const parkB = rawMeta.parkLawnBoundsEE; // { minX: -76.75, maxX: 76.75, minZ: 0.0, maxZ: 76.75 }
  const parkSizeX = parkB.maxX - parkB.minX;
  const parkSizeZ = parkB.maxZ - parkB.minZ;
  const hfW = 65, hfH = 33;
  const heights = new Float32Array(hfW * hfH);
  heights.fill(0.004); // 4mm above flat Z=0 ParkGrass_2 plane so roots embed cleanly

  const densW = 512, densH = 256;
  const { rgba: densityRgba, coveredFraction } = rasterizeParkLawnDensity(
    rawMeta.parkLawnTrianglesEE,
    parkB.minX,
    parkB.minZ,
    parkSizeX,
    parkSizeZ,
    densW,
    densH
  );

  // Sample average root albedo color from Grass_Patterned_BaseColor.dds for seamless lawn root fusion
  const albW = 64, albH = 32;
  const grassDds = join(srcTexDir, "Grass_Patterned_BaseColor.dds");
  const grassSample = await decodeDdsViaFfmpeg(grassDds, 64, 64);
  const grassStats = computeRgbaStats(grassSample);
  const rootR = Math.round(grassStats.mean[0]);
  const rootG = Math.round(grassStats.mean[1]);
  const rootB = Math.round(grassStats.mean[2]);
  const albedoRgba = new Uint8Array(albW * albH * 4);
  for (let i = 0; i < albW * albH; i++) {
    albedoRgba[i * 4] = rootR;
    albedoRgba[i * 4 + 1] = rootG;
    albedoRgba[i * 4 + 2] = rootB;
    albedoRgba[i * 4 + 3] = 255;
  }

  const gcBin = new BinaryCollector();
  const hfSlice = gcBin.append(heights, 4);
  const densSlice = gcBin.append(densityRgba, 4);
  const albSlice = gcBin.append(albedoRgba, 4);
  const gcRaw = Buffer.concat(gcBin.chunks);
  const gcGz = gzipSync(gcRaw, { level: 6 });
  await atomicWrite(join(cookedDir, "ground-cover-baked.bin.gz"), gcGz);

  const gcMeta = {
    schema: "eengine-emerald-ground-cover-v1",
    rawBytes: gcRaw.byteLength,
    gzipBytes: gcGz.byteLength,
    sha256Raw: sha256(gcRaw),
    surface: {
      originX: parkB.minX,
      originZ: parkB.minZ,
      sizeX: parkSizeX,
      sizeZ: parkSizeZ,
      gridWidth: hfW,
      gridHeight: hfH,
      heightOffset: hfSlice.offset,
      heightBytes: hfSlice.bytes,
      densityWidth: densW,
      densityHeight: densH,
      densityOffset: densSlice.offset,
      densityBytes: densSlice.bytes,
      albedoWidth: albW,
      albedoHeight: albH,
      albedoOffset: albSlice.offset,
      albedoBytes: albSlice.bytes,
      coveredFraction: Number(coveredFraction.toFixed(4))
    }
  };
  await atomicWrite(join(cookedDir, "ground-cover-baked.json"), JSON.stringify(gcMeta, null, 2));
  console.log(
    `[prepare:emerald-square] Stage D done in ${((performance.now() - tStageD) / 1000).toFixed(1)}s: ` +
      `Park GroundCover ${(gcGz.byteLength / 1024).toFixed(1)} KiB gzip (lawn coverage ${(coveredFraction * 100).toFixed(1)}%)`
  );

  // =========================================================================
  // Final Showcase Metadata (`emerald-square-meta.json`)
  // =========================================================================
  // Coordinate reminder (EEngine Y-Up):
  //   Central Park blocks (2,2) & (3,2) span X in [-76.75, +76.75], Z in [0, +76.75].
  //   North Avenue is along Z = 0; South Avenue is along Z = +76.75.
  //   Central North-South Avenue runs down X = 0 between the 2 Park blocks & directly toward Sheleg Tower at (2,3) (X in [-76.75,0], Z in [-76.75,0]) and (4,3) (X in [76.75,153.5], Z in [-76.75,0])!
  const viewpoints = [
    {
      id: "park-skyline-hero",
      label: "中央公园 · 摩天大楼天际线",
      eye: [12.0, 4.2, 62.0],
      target: [-16.0, 26.0, -32.0],
      fov: 52
    },
    {
      id: "downtown-avenue",
      label: "中轴大道 · 商业街景",
      eye: [0.0, 3.2, 118.0],
      target: [0.0, 12.0, -45.0],
      fov: 50
    },
    {
      id: "park-walkway",
      label: "翡翠草坪 · 公园近景",
      eye: [-48.0, 2.0, 52.0],
      target: [-18.0, 6.5, 22.0],
      fov: 52
    },
    {
      id: "sheleg-canyon",
      label: "高楼峡谷 · 街角仰视",
      eye: [-76.75, 2.8, 12.0],
      target: [-32.0, 36.0, -38.0],
      fov: 54
    },
    {
      id: "skyline-aerial",
      label: "全城鸟瞰 · 6×6 开放世界",
      eye: [175.0, 96.0, 185.0],
      target: [-10.0, 18.0, -15.0],
      fov: 48
    },
    {
      id: "intersection-night",
      label: "十字路口 · 霓虹雨夜视角",
      eye: [76.75, 2.6, 5.0],
      target: [28.0, 8.5, -24.0],
      fov: 50
    }
  ];

  // Summarize actual published release sizes (geometry vs images vs lazy MeshSDF)
  const geoPacks = sizeAccounting.geometry?.packs ?? [];
  const geoPagesBytes = geoPacks.reduce((s, p) => s + (p.encodedPageBytes ?? 0), 0);
  const meshSdfBytes = geoPacks.reduce((s, p) => s + (p.meshSdf?.encodedBytes ?? 0), 0);
  const bootstrapGeoBytes = geoPacks.reduce((s, p) => s + (p.bootstrapEncodedBytes ?? 0), 0);

  const metaOut = {
    schema: "eengine-emerald-square-offline-v1",
    upstream: {
      name: "NVIDIA ORCA Emerald Square",
      license: "CC BY-NC-SA 3.0",
      url: "https://developer.nvidia.com/orca/nvidia-emerald-square"
    },
    releaseId: verifiedRelease.root.releaseId,
    glbSha256,
    imageQuality: IMAGE_QUALITY,
    foliageMaterialIndices,
    emissiveMaterialIndices,
    roadMaterialIndices,
    glassMaterialIndices,
    parkGrassMaterialIndices,
    impostorByModel,
    lampAnchors: rawMeta.lampAnchors,
    viewpoints,
    stats: {
      ...rawMeta.stats,
      worldSizeMeters: rawMeta.worldSizeMeters,
      cookedModels: sceneProduct.models.length,
      cookedPlacements: sceneProduct.placements,
      cookedImages: images.length,
      shards: repackResult.shards.length,
      startupIndexBytes: verifiedRelease.root.startup.bytes,
      geoPagesBytes,
      bootstrapGeoBytes,
      meshSdfBytes,
      queryBytes: sizeAccounting.TOTAL.query,
      imageBytes: sizeAccounting.TOTAL.image,
      metadataBytes: sizeAccounting.TOTAL.metadata,
      totalReleasePhysicalBytes: sizeAccounting.TOTAL.physicalBytes,
      playableNoSdfBytes: sizeAccounting.TOTAL.physicalBytes - meshSdfBytes,
      impostorGzipBytes: bakedImpostorMeta.gzipBytes,
      groundCoverGzipBytes: gcMeta.gzipBytes
    }
  };
  await atomicWrite(join(cookedDir, "emerald-square-meta.json"), JSON.stringify(metaOut, null, 2));

  const mb = (b) => `${(b / 1048576).toFixed(2)} MiB`;
  console.log("\n=== EMERALD SQUARE 6x6 COOK COMPLETE ===");
  console.log(`  Total wall time:        ${((performance.now() - tStart) / 1000).toFixed(1)}s`);
  console.log(`  World size:             ${rawMeta.worldSizeMeters} m x ${rawMeta.worldSizeMeters} m (6x6 + EndCap ring)`);
  console.log(`  Unique tris / Insts:    ${rawMeta.stats.uniqueTriangles.toLocaleString()} / ${rawMeta.stats.totalInstances.toLocaleString()} (${rawMeta.stats.instancedTriangles.toLocaleString()} inst tris)`);
  console.log(`  Geometry pages (all):   ${mb(geoPagesBytes)} (bootstrap LOD: ${mb(bootstrapGeoBytes)})`);
  console.log(`  Textures (AVIF ${IMAGE_QUALITY}):  ${mb(sizeAccounting.TOTAL.image)} (${images.length} deduplicated images)`);
  console.log(`  Query / Metadata:       ${mb(sizeAccounting.TOTAL.query)} / ${mb(sizeAccounting.TOTAL.metadata)}`);
  console.log(`  Startup index:          ${(verifiedRelease.root.startup.bytes / 1024).toFixed(1)} KiB`);
  console.log(`  Impostor + GroundCover: ${mb(bakedImpostorMeta.gzipBytes)} + ${(gcMeta.gzipBytes / 1024).toFixed(1)} KiB`);
  console.log(`  Playable pkg (no SDF):  ${mb(metaOut.stats.playableNoSdfBytes)}`);
  console.log(`  Lazy GI Mesh SDF:       ${mb(meshSdfBytes)} (0 bytes downloaded unless GI enabled)`);
  console.log(`  Full CDN release dir:   ${mb(sizeAccounting.TOTAL.physicalBytes)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
