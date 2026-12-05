/**
 * Offline Real-3D-Asset Metropolis Builder & Cooker (v3)
 * (`examples/integrated/emerald-metropolis/`).
 *
 * Architecture (100% Real Artist-Modeled 3D Buildings — ZERO paper-box buildings!):
 *  1. 35+ Genuine High-Poly 3D Architectural Models (8K–261K tris EACH):
 *     - 15 S-tier CC-BY Skyscrapers & High-Rises (Empire State, Chrysler, Petronas Twins,
 *       One Chase Manhattan, 432 Park Ave, Bank of China, 55 Water St, Melodia Hotel,
 *       Twin-Rib Tower, CSD Dark Tower, NY Annex, Rand Art-Deco, Whitehall, Montgomery Ward,
 *       Le Millefiori + NVIDIA ORCA Sheleg Tower).
 *     - 17 High-Detail Mid-Rise Apartments, Storefronts & Historic Civic Landmarks
 *       (Peel Brick Towers, Park Heights Curved, Downtown Corner 03, NYC Fire-Escape Apt,
 *       Downtown Civic 02, Apt Complex Arch, Brick Modular Apt, Storefront, Koriyama Civic Hall,
 *       Milwaukee Depot + ALL 8 NVIDIA ORCA Emerald Square buildings).
 *     - 4 Photorealistic 3D Suburban Homes (Euro Terracotta 138K, American Duplex,
 *       Brick Bungalow, Suburban Porch) + Real 3D Santiago Bernabeu Stadium +
 *       Photogrammetry Maersk Containers & 2 Ocean Cargo Ships + 2 Real Steel Bridges +
 *       8 Real 3D Vehicles (SUV, Pickup, Yellow Taxi, Police, Van, Ambulance, Buses).
 *  2. ZERO Blurry VT Ground Inside City:
 *     - Two distinct rotated real-3D urban grids (West Bank 0 deg + East Bank +14 deg) built
 *       from real NVIDIA ORCA streets, curbs, crosswalks, sidewalks, traffic signals & lampposts.
 *     - Every interior block lot & waterfront apron is 100% paved/turfed with high-res tiled
 *       CC0 stone plazas, concrete courtyards, lush lawns, driveways, hedges & parks.
 *  3. 8K (8192x8192) Hardware Virtual Texture + 513x513 Hydraulic-Eroded Coastal Mountains
 *     strictly outside the city perimeter + 8.6 km continuous mitered waterfront seawalls +
 *     ~18,000 impostor-backed park, boulevard, yard & mountain-foothill forest trees.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cookOfflineScene } from "../../../engine/tools/cook-offline-scene.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/offline-release-verifier.mjs";
import { ensureMetropolisCc0Textures } from "./fetch-cc0-textures.mjs";
import {
  HEIGHT_GRID,
  TERRAIN_HALF,
  TERRAIN_SPAN,
  WATER_Y,
  centralLakeSignedDist,
  clamp,
  coastlineZ,
  fbm2D,
  generateErodedTerrainField,
  isMarinaPeninsula,
  isPortPier,
  lerp,
  riverCenterX,
  riverHalfWidth,
  smoothstep,
  synthesizeTerrain8kVtMaps,
  urbanEdgeDist,
  urbanRadius,
  waterClearance
} from "./terrain-erosion.mjs";
import {
  DistrictBatchPool,
  MeshBuilder,
  buildContinuousWaterfrontQuays,
  skylineDensity
} from "./city-architecture.mjs";
import { extractNormalizedGlbAsset, parseGlb } from "./normalize-kit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");

const baseGlbPath = resolve(root, ".local/assets/.cook-emerald-square/emerald-square-6x6.glb");
const baseCookedDir = resolve(root, ".local/assets/emerald-square-cooked");
const kitRawDir = resolve(root, ".local/assets/real-city-kit/raw");
const kitV4Dir = resolve(root, ".local/assets/real-city-kit/v4");
const woodlandDir = resolve(root, ".local/assets/verdant-woodland");
const cookedDir = process.env.EMERALD_METROPOLIS_COOKED_DIR
  ? resolve(process.env.EMERALD_METROPOLIS_COOKED_DIR)
  : resolve(root, ".local/assets/emerald-metropolis-cooked");
const workDir = resolve(root, ".local/assets/.cook-emerald-metropolis");
const outGlbPath = join(workDir, "emerald-metropolis-v3.glb");
const cookOutDir = join(workDir, "release-raw");
process.env.EENGINE_ASSET_COMPILER_STORE ??= resolve(root, ".local/assets/.emerald-metropolis-cache/compiler-store");

const IMAGE_QUALITY = process.env.EENGINE_IMAGE_QUALITY ?? "high";
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");

const STEP = 76.75; // exact NVIDIA ORCA Emerald Square block pitch (curb-to-curb seamless!)

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quatAxis(ax, ay, az, rad) {
  const h = rad * 0.5, s = Math.sin(h);
  return [ax * s, ay * s, az * s, Math.cos(h)];
}
function quatMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ];
}
function quatRot(q, v) {
  const [qx, qy, qz, qw] = q, [vx, vy, vz] = v;
  const ix = qw * vx + qy * vz - qz * vy, iy = qw * vy + qz * vx - qx * vz, iz = qw * vz + qx * vy - qy * vx, iw = -qx * vx - qy * vy - qz * vz;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx
  ];
}
const Q_ZUP_TO_YUP = quatAxis(1, 0, 0, -Math.PI / 2);

class BinaryCollector {
  constructor() { this.chunks = []; this.byteLength = 0; }
  append(buf, align = 4) {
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
  const totalBin = binLen + binPad;
  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + totalBin;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonChunk.byteLength, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(totalBin, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jh, jsonChunk, bh, ...chunks, ...(binPad ? [Buffer.alloc(binPad)] : [])]);
}

function appendPrimitiveToGltf(doc, binCollector, builder, materialIdx) {
  const { positions, normals, uvs, indices } = builder.toBuffers();
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const pSlice = binCollector.append(Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength), 4);
  const nSlice = binCollector.append(Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength), 4);
  const uSlice = binCollector.append(Buffer.from(uvs.buffer, uvs.byteOffset, uvs.byteLength), 4);
  const iSlice = binCollector.append(Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength), 4);

  const pBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: pSlice.offset, byteLength: pSlice.bytes, target: 34962 });
  const nBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: nSlice.offset, byteLength: nSlice.bytes, target: 34962 });
  const uBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: uSlice.offset, byteLength: uSlice.bytes, target: 34962 });
  const iBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: iSlice.offset, byteLength: iSlice.bytes, target: 34963 });

  const vCount = (positions.length / 3) | 0;
  const pAcc = doc.accessors.length; doc.accessors.push({ bufferView: pBv, componentType: 5126, count: vCount, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });
  const nAcc = doc.accessors.length; doc.accessors.push({ bufferView: nBv, componentType: 5126, count: vCount, type: "VEC3" });
  const uAcc = doc.accessors.length; doc.accessors.push({ bufferView: uBv, componentType: 5126, count: vCount, type: "VEC2" });
  const iAcc = doc.accessors.length; doc.accessors.push({ bufferView: iBv, componentType: 5125, count: indices.length, type: "SCALAR" });

  return { attributes: { POSITION: pAcc, NORMAL: nAcc, TEXCOORD_0: uAcc }, indices: iAcc, material: materialIdx };
}

function buildTerrainMeshFromField(terrain) {
  const b = new MeshBuilder();
  const N = terrain.N;
  const step = terrain.step;
  for (let iz = 0; iz < N; iz++) {
    const z = -TERRAIN_HALF + iz * step;
    const v = iz / HEIGHT_GRID;
    for (let ix = 0; ix < N; ix++) {
      const x = -TERRAIN_HALF + ix * step;
      const u = ix / HEIGHT_GRID;
      const idx = iz * N + ix;
      const y = terrain.heights[idx];
      const hL = terrain.heights[iz * N + Math.max(0, ix - 1)];
      const hR = terrain.heights[iz * N + Math.min(HEIGHT_GRID, ix + 1)];
      const hD = terrain.heights[Math.max(0, iz - 1) * N + ix];
      const hU = terrain.heights[Math.min(HEIGHT_GRID, iz + 1) * N + ix];
      let nx = (hL - hR) / (2 * step);
      let nz = (hD - hU) / (2 * step);
      const ny = 1.0;
      const nl = Math.hypot(nx, ny, nz) || 1;
      b.addV(x, y, z, nx / nl, ny / nl, nz / nl, u, v);
    }
  }
  for (let iz = 0; iz < HEIGHT_GRID; iz++) {
    for (let ix = 0; ix < HEIGHT_GRID; ix++) {
      const a = iz * N + ix;
      const c = a + 1;
      const d = a + N;
      const e = d + 1;
      b.addTri(a, d, c);
      b.addTri(c, d, e);
    }
  }
  return b;
}

function buildWaterMesh(gridDivs = 48) {
  const b = new MeshBuilder();
  const span = TERRAIN_SPAN + 4000;
  const half = span * 0.5;
  const step = span / gridDivs;
  const n = gridDivs + 1;
  for (let iz = 0; iz < n; iz++) {
    const z = -half + iz * step;
    for (let ix = 0; ix < n; ix++) {
      const x = -half + ix * step;
      b.addV(x, WATER_Y, z, 0, 1, 0, x / 55, z / 55);
    }
  }
  for (let iz = 0; iz < gridDivs; iz++) {
    for (let ix = 0; ix < gridDivs; ix++) {
      const a = iz * n + ix;
      b.addTri(a, a + n, a + 1);
      b.addTri(a + 1, a + n, a + n + 1);
    }
  }
  return b;
}

async function generateWaterNormalPng(size = 256) {
  const rgb = new Uint8Array(size * size * 3);
  const waves = [
    { fx: 2, fz: 3, amp: 0.35, ph: 0.2 },
    { fx: -4, fz: 2, amp: 0.28, ph: 1.7 },
    { fx: 5, fz: -6, amp: 0.22, ph: 2.9 },
    { fx: -7, fz: -5, amp: 0.16, ph: 0.8 },
    { fx: 11, fz: 9, amp: 0.10, ph: 4.1 }
  ];
  for (let py = 0; py < size; py++) {
    const v = (py / size) * Math.PI * 2;
    for (let px = 0; px < size; px++) {
      const u = (px / size) * Math.PI * 2;
      let dhdu = 0, dhdv = 0;
      for (const w of waves) {
        const c = Math.cos(u * w.fx + v * w.fz + w.ph);
        dhdu += c * w.fx * w.amp;
        dhdv += c * w.fz * w.amp;
      }
      const nx = -dhdu * 0.085, ny = -dhdv * 0.085, nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const o = (py * size + px) * 3;
      rgb[o] = clamp(Math.round((nx * inv * 0.5 + 0.5) * 255), 0, 255);
      rgb[o + 1] = clamp(Math.round((ny * inv * 0.5 + 0.5) * 255), 0, 255);
      rgb[o + 2] = clamp(Math.round((nz * inv * 0.5 + 0.5) * 255), 0, 255);
    }
  }
  return sharp(Buffer.from(rgb.buffer), { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
}

async function encodeImageAsPng(filePath, size = 1024) {
  return sharp(filePath).resize(size, size, { fit: "fill" }).removeAlpha().png({ compressionLevel: 5 }).toBuffer();
}

async function packGltfMetallicRoughnessPng(roughPath, metalPath, size = 512, defaultRough = 0.85, defaultMetal = 0.0) {
  const rBuf = roughPath
    ? (await sharp(roughPath).resize(size, size, { fit: "fill" }).grayscale().raw().toBuffer())
    : null;
  const mBuf = metalPath
    ? (await sharp(metalPath).resize(size, size, { fit: "fill" }).grayscale().raw().toBuffer())
    : null;
  const rgb = Buffer.alloc(size * size * 3);
  const defR = Math.round(clamp(defaultRough, 0.05, 1.0) * 255);
  const defM = Math.round(clamp(defaultMetal, 0.0, 1.0) * 255);
  for (let i = 0; i < size * size; i++) {
    rgb[i * 3] = 255;
    rgb[i * 3 + 1] = rBuf ? rBuf[i] : defR;
    rgb[i * 3 + 2] = mBuf ? mBuf[i] : defM;
  }
  return sharp(rgb, { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 5 }).toBuffer();
}

async function scanDisk(dir) {
  let totalFiles = 0, totalBytes = 0;
  async function walk(cur) {
    for (const e of await readdir(cur, { withFileTypes: true })) {
      const p = join(cur, e.name);
      if (e.isDirectory()) await walk(p);
      else { totalBytes += (await stat(p)).size; totalFiles++; }
    }
  }
  await walk(dir);
  return { totalFiles, totalBytes };
}

async function readReleaseBlobJson(releaseDir, rows, shaHex) {
  const row = rows.find((r) => r.id === shaHex);
  assert.ok(row, `Release row missing for ${shaHex}`);
  const shardBuf = await readFile(resolve(releaseDir, row.uri));
  const offset = Number(BigInt(row.offset));
  return JSON.parse(shardBuf.subarray(offset, offset + row.bytes).toString("utf8"));
}

// =========================================================================
// Bridge Corridor Definitions (Aligned Straight Across River — ZERO Clipping!)
// =========================================================================
const BRIDGES = [
  { id: "south_harbor", z: 729.125, kind: "suspension_red",   localDeckY: 16.5, targetDeckY: 6.2 },
  { id: "central_cbd",  z: -115.125, kind: "cantilever_steel", localDeckY: 13.8, targetDeckY: 5.8 },
  { id: "north_gorge",  z: -882.625, kind: "suspension_steel", localDeckY: 16.5, targetDeckY: 6.2 }
];

function nearBridgeCorridor(x, z, padZ = 50, padX = 115) {
  for (const br of BRIDGES) {
    if (Math.abs(z - br.z) > padZ) continue;
    const rcx = riverCenterX(br.z);
    const hw = riverHalfWidth(br.z);
    if (x >= rcx - hw - padX && x <= rcx + hw + padX) return br.id;
  }
  return null;
}

// =========================================================================
// Main v3 Pipeline
// =========================================================================
async function main() {
  const tStart = performance.now();
  assert.ok(existsSync(baseGlbPath), `Missing base GLB: ${baseGlbPath}`);
  assert.ok(existsSync(kitRawDir), `Missing real-city-kit directory: ${kitRawDir}`);
  await mkdir(workDir, { recursive: true });
  await mkdir(cookedDir, { recursive: true });

  // Stage 1: Visually-vetted CC0 PBR terrain/ground textures
  const cc0 = await ensureMetropolisCc0Textures(root);

  // Stage 2: 513x513 Hydraulic-Eroded Coastal Mountain Basin + 8K VT Synthesis (outer mountains!)
  const terrain = generateErodedTerrainField();
  const terrainVt = await synthesizeTerrain8kVtMaps(sharp, terrain, cc0, skylineDensity);

  // Stage 3: Load Base Emerald Square GLB (all 8 real ORCA buildings + streets/curbs/props/trees!)
  const baseBuf = await readFile(baseGlbPath);
  const { doc: baseDoc, bin: baseBin } = parseGlb(baseBuf);
  const baseMeshInfo = baseDoc.meshes.map((m, idx) => {
    const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
    let tris = 0;
    for (const p of m.primitives) {
      if (p.indices !== undefined) tris += baseDoc.accessors[p.indices].count / 3;
      const pos = baseDoc.accessors[p.attributes.POSITION];
      for (let a = 0; a < 3; a++) { bmin[a] = Math.min(bmin[a], pos.min[a]); bmax[a] = Math.max(bmax[a], pos.max[a]); }
    }
    return {
      idx, name: m.name, tris: Math.round(tris), bmin, bmax,
      cx: 0.5 * (bmin[0] + bmax[0]), cy: 0.5 * (bmin[1] + bmax[1]),
      w: bmax[0] - bmin[0], d: bmax[1] - bmin[1], h: bmax[2] - bmin[2]
    };
  });
  const findBase = (name) => {
    const m = baseMeshInfo.find((x) => x.name === name);
    assert.ok(m, `Missing canonical Emerald Square mesh ${name}`);
    return m;
  };

  // Canonical Emerald Square street, vegetation, park/street props & architectural models
  const M_ROAD = findBase("M_Road_Single_Block4_10");
  const M_PARK = findBase("M_ParkGrass_2");
  const M_MAPLE = findBase("M_Japanese_Maple100");
  const M_OAK = findBase("M_White_Oak_13");
  const M_RED_MAPLE = findBase("M_Red_Maple_Young2");
  const M_LINDEN = findBase("M_European_Linden2");
  const M_LAMP = findBase("M_Light_Lamppost10");
  const M_SIGNAL = findBase("M_Signal_Separated1_8");
  const M_HEDGE = findBase("M_Hedge10");
  const M_BENCH = findBase("M_Steel_Bench2_21");
  const M_BENCH_CONC = findBase("M_Bench_Concrete10");
  const M_PICNIC = findBase("M_Picnic_table2");
  const M_AZALEA = findBase("M_Azalea2");
  const M_FERN = findBase("M_Boston_Fern2");
  const M_PLANTER = findBase("M_Cup_Planter2");
  const M_BANNER = findBase("M_PoleBanner25");
  const M_HYDRANT = findBase("M_Hydrant2_60");
  const M_BIKE_RACK = findBase("M_Bike_Rack_Wave10");
  const M_BUS = findBase("M_Bus5");
  const B_SHELEG = findBase("M_Building_Sheleg_Tower_35");
  const B_HOTEL = findBase("M_Building_Hotel_5");
  const B_TOY = findBase("M_Building_Toy_31");
  const B_COFFEE = findBase("M_Building_Coffee_37");
  const B_GEN22 = findBase("M_Building_Generic_2_2_27");
  const B_GENGREEN = findBase("M_Building_Generic_Square_Green_17");
  const B_511_RECT = findBase("M_Building_511_Rectangle_2");
  const B_511_SQ = findBase("M_Building_511_Square_6");
  const B_511_BLUE = findBase("M_Building_511_Square_BlueBrown_8");

  const binCollector = new BinaryCollector();
  binCollector.append(baseBin, 4);

  const doc = {
    asset: { version: "2.0", generator: "eengine-emerald-metropolis-v3-real-assets" },
    scene: 0,
    scenes: [{ name: "EmeraldMetropolis_v3_Real3D", nodes: [] }],
    nodes: [],
    meshes: [...baseDoc.meshes],
    materials: [...baseDoc.materials],
    textures: [...(baseDoc.textures ?? [])],
    images: [...(baseDoc.images ?? [])],
    samplers: [
      { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }, // 0: REPEAT trilinear
      { magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }  // 1: CLAMP_TO_EDGE (8K VT!)
    ],
    bufferViews: [...(baseDoc.bufferViews ?? [])],
    accessors: [...(baseDoc.accessors ?? [])],
    buffers: []
  };

  const embeddedPngCache = new Map();
  function embedPngTex(pngBuf, name, samplerIdx = 0) {
    const hashKey = `${samplerIdx}:${createHash("sha256").update(pngBuf).digest("hex")}`;
    const existing = embeddedPngCache.get(hashKey);
    if (existing !== undefined) return existing;
    const slice = binCollector.append(pngBuf, 4);
    const bvIdx = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: 0, byteOffset: slice.offset, byteLength: slice.bytes });
    const imgIdx = doc.images.length;
    doc.images.push({ name, mimeType: "image/png", bufferView: bvIdx });
    const texIdx = doc.textures.length;
    doc.textures.push({ sampler: samplerIdx, source: imgIdx });
    embeddedPngCache.set(hashKey, texIdx);
    return texIdx;
  }

  // Stage 3B: Pack Terrain 8K VT, Water, and High-Res Tiled Ground/Plaza/Lawn/Quay Materials!
  console.log("[prepare:metropolis-v3] Stage 3: Packing 8K VT mountains + crisp high-res urban ground PBR...");
  const vtAlbTex = embedPngTex(terrainVt.albedoPng, "Metropolis_Terrain_8K_VT_bc", 1);
  const vtNrmTex = embedPngTex(terrainVt.normalPng, "Metropolis_Terrain_2K_nm", 1);
  const vtMrTex = embedPngTex(terrainVt.mrPng, "Metropolis_Terrain_2K_mr", 1);
  const matTerrainIdx = doc.materials.length;
  doc.materials.push({
    name: "Mat_Metropolis_Terrain",
    pbrMetallicRoughness: {
      baseColorTexture: { index: vtAlbTex }, baseColorFactor: [1, 1, 1, 1],
      metallicRoughnessTexture: { index: vtMrTex }, metallicFactor: 1.0, roughnessFactor: 1.0
    },
    normalTexture: { index: vtNrmTex, scale: 1.15 },
    alphaMode: "OPAQUE", doubleSided: false
  });

  const waterNrmTex = embedPngTex(await generateWaterNormalPng(256), "Metropolis_Water_nm", 0);
  const matWaterIdx = doc.materials.length;
  doc.materials.push({
    name: "Mat_Metropolis_Water",
    pbrMetallicRoughness: { baseColorFactor: [0.011, 0.062, 0.118, 1.0], metallicFactor: 0.0, roughnessFactor: 0.075 },
    normalTexture: { index: waterNrmTex, scale: 0.40 },
    alphaMode: "OPAQUE", doubleSided: false
  });

  async function addCc0Mat(name, asset, { size = 512, roughScale = 0.9, tint = [1, 1, 1, 1], normalScale = 1.0 } = {}) {
    const [colPng, nrmPng, mrPng] = await Promise.all([
      encodeImageAsPng(asset.color, size),
      asset.normal ? encodeImageAsPng(asset.normal, Math.min(size, 512)) : Promise.resolve(null),
      packGltfMetallicRoughnessPng(asset.roughness, asset.metalness, Math.min(size, 512), roughScale, 0.0)
    ]);
    const mat = {
      name,
      pbrMetallicRoughness: {
        baseColorTexture: { index: embedPngTex(colPng, `${name}_bc`, 0) },
        baseColorFactor: tint,
        metallicRoughnessTexture: { index: embedPngTex(mrPng, `${name}_mr`, 0) },
        metallicFactor: 0.0, roughnessFactor: roughScale
      },
      alphaMode: "OPAQUE", doubleSided: false
    };
    if (nrmPng) mat.normalTexture = { index: embedPngTex(nrmPng, `${name}_nm`, 0), scale: normalScale };
    const idx = doc.materials.length;
    doc.materials.push(mat);
    return idx;
  }

  const mats = {};
  mats.plaza = await addCc0Mat("Mat_Plaza_Cobble", cc0.ambientcg.PavingStones070, { size: 512, roughScale: 0.88, tint: [0.88, 0.87, 0.84, 1.0] });
  mats.concrete = await addCc0Mat("Mat_Arch_Concrete", cc0.ambientcg.Concrete034, { size: 512, roughScale: 0.90, tint: [0.80, 0.80, 0.78, 1.0] });
  mats.portDeck = await addCc0Mat("Mat_Port_Deck", cc0.ambientcg.Concrete034, { size: 512, roughScale: 0.92, tint: [0.46, 0.48, 0.50, 1.0] });
  mats.lawn = await addCc0Mat("Mat_Suburban_Lawn", cc0.ambientcg.Grass004, { size: 512, roughScale: 0.92, tint: [0.54, 0.78, 0.42, 1.0], normalScale: 0.9 });
  mats.highway = await addCc0Mat("Mat_Road_Highway", cc0.ambientcg.Road007, { size: 1024, roughScale: 0.90, normalScale: 0.85 });
  const addScalar = (name, rgba, rough, metal = 0.0) => {
    const idx = doc.materials.length;
    doc.materials.push({ name, pbrMetallicRoughness: { baseColorFactor: rgba, metallicFactor: metal, roughnessFactor: rough }, alphaMode: "OPAQUE", doubleSided: false });
    return idx;
  };
  mats.portRed = addScalar("Mat_Port_Red", [0.68, 0.14, 0.10, 1.0], 0.48, 0.30);
  mats.steel = addScalar("Mat_Steel_Dark", [0.36, 0.40, 0.44, 1.0], 0.36, 0.78);

  // Stage 4: Embed ALL 34 Visually-Vetted Real 3D Architectural, Vehicle, Bridge & Port Models!
  console.log("[prepare:metropolis-v3] Stage 4: Embedding 34 vetted real 3D models (ZERO paper-box buildings!)...");
  const meshTris = baseMeshInfo.map((m) => m.tris);

  function embedNormalizedAsset(asset) {
    const localToGlobalTex = [];
    for (const t of asset.textures) {
      localToGlobalTex.push(embedPngTex(t.pngBuf, t.name, 0));
    }
    const localToGlobalMat = [];
    for (const m of asset.materials) {
      const cloned = structuredClone(m);
      if (cloned.pbrMetallicRoughness?.baseColorTexture) {
        cloned.pbrMetallicRoughness.baseColorTexture.index = localToGlobalTex[cloned.pbrMetallicRoughness.baseColorTexture.index];
      }
      if (cloned.pbrMetallicRoughness?.metallicRoughnessTexture) {
        cloned.pbrMetallicRoughness.metallicRoughnessTexture.index = localToGlobalTex[cloned.pbrMetallicRoughness.metallicRoughnessTexture.index];
      }
      if (cloned.normalTexture) {
        cloned.normalTexture.index = localToGlobalTex[cloned.normalTexture.index];
      }
      localToGlobalMat.push(doc.materials.length);
      doc.materials.push(cloned);
    }
    const prims = [];
    for (const p of asset.primitives) {
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < p.positions.length; i += 3) {
        const x = p.positions[i], y = p.positions[i + 1], z = p.positions[i + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      const pSl = binCollector.append(Buffer.from(p.positions.buffer, p.positions.byteOffset, p.positions.byteLength), 4);
      const nSl = binCollector.append(Buffer.from(p.normals.buffer, p.normals.byteOffset, p.normals.byteLength), 4);
      const uSl = binCollector.append(Buffer.from(p.uvs.buffer, p.uvs.byteOffset, p.uvs.byteLength), 4);
      const iSl = binCollector.append(Buffer.from(p.indices.buffer, p.indices.byteOffset, p.indices.byteLength), 4);

      const pBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: pSl.offset, byteLength: pSl.bytes, target: 34962 });
      const nBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: nSl.offset, byteLength: nSl.bytes, target: 34962 });
      const uBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: uSl.offset, byteLength: uSl.bytes, target: 34962 });
      const iBv = doc.bufferViews.length; doc.bufferViews.push({ buffer: 0, byteOffset: iSl.offset, byteLength: iSl.bytes, target: 34963 });

      const vCount = (p.positions.length / 3) | 0;
      const pAcc = doc.accessors.length; doc.accessors.push({ bufferView: pBv, componentType: 5126, count: vCount, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });
      const nAcc = doc.accessors.length; doc.accessors.push({ bufferView: nBv, componentType: 5126, count: vCount, type: "VEC3" });
      const uAcc = doc.accessors.length; doc.accessors.push({ bufferView: uBv, componentType: 5126, count: vCount, type: "VEC2" });
      const iAcc = doc.accessors.length; doc.accessors.push({ bufferView: iBv, componentType: 5125, count: p.indices.length, type: "SCALAR" });
      prims.push({ attributes: { POSITION: pAcc, NORMAL: nAcc, TEXCOORD_0: uAcc }, indices: iAcc, material: localToGlobalMat[p.matLocalIdx] });
    }
    const meshIdx = doc.meshes.length;
    doc.meshes.push({ name: `M_Real_${asset.id}`, primitives: prims });
    meshTris[meshIdx] = asset.tris;
    return { meshIdx, ...asset };
  }

  // Refine untextured architectural glass & steel PBR materials so every skyscraper looks photo-real!
  const darkenGlassTweak = (matDef) => {
    const pbr = matDef.pbrMetallicRoughness;
    if (!pbr || pbr.baseColorTexture) return;
    const [r, g, b] = pbr.baseColorFactor;
    // Detect pale cyan/sky-blue untextured glass and deepen into crisp reflective dark steel-blue architectural glass!
    if ((b > r + 0.05 && b > 0.25) || (g > 0.42 && b > 0.48 && r < 0.45)) {
      pbr.baseColorFactor = [0.07, 0.13, 0.20, 1.0];
      pbr.roughnessFactor = 0.14;
      pbr.metallicFactor = 0.48;
    } else if (r > 0.78 && g > 0.78 && b > 0.78) {
      // Soften overly-bright pure-white facade stone slightly so sunlight doesn't clip
      pbr.baseColorFactor = [0.70, 0.70, 0.68, 1.0];
      pbr.roughnessFactor = Math.max(0.58, pbr.roughnessFactor ?? 0.75);
    }
  };

  const shanghaiGlassTweak = (matDef) => {
    const pbr = matDef.pbrMetallicRoughness;
    if (!pbr || pbr.baseColorTexture) return;
    const [r, g, b] = pbr.baseColorFactor;
    if (r > 0.30 && g > 0.30 && b > 0.30) {
      pbr.baseColorFactor = [0.20, 0.33, 0.46, 1.0];
      pbr.roughnessFactor = 0.14;
      pbr.metallicFactor = 0.56;
    }
  };

  // =========================================================================
  // v4 "Pacific Harbor" Full-Detail 3D Asset Library (81 external + 25 Emerald Square = 106+ models!)
  // ZERO mesh simplification (maxTris=0), FULL PBR normal+MR maps, ZERO material truncation!
  // =========================================================================
  const KIT_SPECS = [
    // 1. Core CBD Skyscrapers & 8 Unique World-Class Landmarks (19 external + Emerald Square Sheleg)
    { id: "sky_empire_state",         file: "sky_empire_state.glb",        h: 235, tweak: darkenGlassTweak },
    { id: "sky_chrysler_artdeco",     file: "sky_chrysler_artdeco.glb",    h: 210, tweak: darkenGlassTweak },
    { id: "sky_petronas_twins",       file: "sky_petronas_twins.glb",      h: 222 },
    { id: "sky_432_park_ave",         file: "sky_432_park_ave.glb",        h: 202, tweak: darkenGlassTweak },
    { id: "sky_bank_of_china",        file: "sky_bank_of_china.glb",       h: 192, tweak: darkenGlassTweak },
    { id: "v4_sky_shanghai_tower",    dir: kitV4Dir, file: "v4_sky_shanghai_tower.glb",    h: 245, tweak: shanghaiGlassTweak },
    { id: "v4_sky_parametric_twist",  dir: kitV4Dir, file: "v4_sky_parametric_twist.glb",  h: 178 },
    { id: "v4_sky_tv_tower",          dir: kitV4Dir, file: "v4_sky_tv_tower.glb",          h: 248 },
    { id: "v4_sky_melodia_sandstone", dir: kitV4Dir, file: "v4_sky_melodia_sandstone.glb", h: 142 },
    { id: "v4_sky_pivotal_point",     dir: kitV4Dir, file: "v4_sky_pivotal_point.glb",     h: 126 },
    { id: "sky_twin_rib_tower",       file: "sky_twin_rib_tower.glb",      h: 148, tweak: darkenGlassTweak },
    { id: "sky_csd_dark_tower",       file: "sky_csd_dark_tower.glb",      h: 142 },
    { id: "sky_melodia_hotel",        file: "sky_melodia_hotel.glb",       h: 124 },
    { id: "sky_rand_artdeco",         file: "sky_rand_artdeco.glb",        h: 106 },
    { id: "sky_ny_annex",             file: "sky_ny_annex.glb",            h: 98  },
    { id: "sky_whitehall_office",     file: "sky_whitehall_office.glb",    h: 90  },
    { id: "mid_montgomery_ward",      file: "mid_montgomery_ward.glb",     h: 94  },
    { id: "mid_millefiori_condo",     file: "mid_millefiori_condo.glb",    h: 82  },

    // 2. Modern High-Rise Residential Apartment Towers (Vancouver / Pacific Harbor Signature — 10 models!)
    { id: "v4_hr_miami_condo",   dir: kitV4Dir, file: "v4_hr_miami_condo.glb",        h: 112 },
    { id: "v4_hr_vanc_1",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 64,  filter: (p) => p.includes("/Plane.001") },
    { id: "v4_hr_vanc_2",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 58,  filter: (p) => p.includes("/Plane.048") },
    { id: "v4_hr_vanc_3",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 56,  filter: (p) => p.includes("/Plane.056") },
    { id: "v4_hr_vanc_4",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 54,  filter: (p) => p.includes("/Cube.192") },
    { id: "v4_hr_vanc_5",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 68,  filter: (p) => p.includes("/Cube.009") },
    { id: "v4_hr_vanc_6",        dir: kitV4Dir, file: "v4_hr_modern_block.glb",       h: 62,  filter: (p) => p.endsWith("/Cube") || p.includes("/Cube/") },
    { id: "v4_hr_old_res_4k",    dir: kitV4Dir, file: "v4_hr_old_residential_4k.glb", h: 38  },
    { id: "v4_hr_hk_htype",      dir: kitV4Dir, file: "v4_hr_hk_htype.glb",           h: 72  },
    { id: "mid_park_heights_curved", file: "mid_park_heights_curved.glb", h: 46 },

    // 3. Rich 360-Degree Mid-Rise Commercial, Apartments & Cultural Civic Landmarks (11 external + 8 Emerald Square!)
    { id: "v4_hr_victorian_mid",   dir: kitV4Dir, file: "v4_hr_victorian_mid.glb",   h: 26, filter: (p) => !p.includes("/Plane_0") },
    { id: "mid_peel_brick_towers", file: "mid_peel_brick_towers.glb",   h: 46 },
    { id: "mid_downtown_corner_03",file: "mid_downtown_corner_03.glb",  h: 32 },
    { id: "mid_nyc_fireescape_apt",file: "mid_nyc_fireescape_apt.glb",  h: 28 },
    { id: "mid_apt_complex_arch",  file: "mid_apt_complex_arch.glb",    h: 24 },
    { id: "mid_brick_modular_apt", file: "mid_brick_modular_apt.glb",   h: 32 },
    { id: "mid_washington_317",    file: "mid_washington_317.glb",      h: 21 },
    { id: "mid_koriyama_civic_hall", file: "mid_koriyama_civic_hall.glb", h: 34 },
    { id: "mid_milwaukee_depot",   file: "mid_milwaukee_depot.glb",     h: 32 },
    { id: "v4_land_gare_station",  dir: kitV4Dir, file: "v4_land_gare_station.glb",  h: 19 },
    { id: "v4_land_brick_station", dir: kitV4Dir, file: "v4_land_brick_station.glb", h: 13 },

    // 4. 10 Distinct 360-Degree Coastal & Hillside Luxury Villas & Homes (ZERO monotonous sprawl!)
    { id: "v4_villa_macchiato",   dir: kitV4Dir, file: "v4_villa_macchiato.glb",       h: 13.5 },
    { id: "v4_villa_vic_green",   dir: kitV4Dir, file: "v4_villa_victorian_green.glb", h: 14.0 },
    { id: "v4_villa_medit",       dir: kitV4Dir, file: "v4_villa_mediterranean.glb",   h: 11.5, filter: (p) => p.includes("/villa_0") },
    { id: "v4_villa_contemp",     dir: kitV4Dir, file: "v4_villa_contemporary.glb",    h: 10.2, filter: (p) => !/(Object_262|Object_263|Object_266|Object_267|Object_318)\b/.test(p) },
    { id: "v4_villa_modern_06",   dir: kitV4Dir, file: "v4_villa_modern_06.glb",       h: 9.2  },
    { id: "v4_villa_brick_ranch", dir: kitV4Dir, file: "v4_villa_brick_ranch.glb",     h: 7.5  },
    { id: "house_euro_terracotta",  file: "house_euro_terracotta.glb",  h: 10.2 },
    { id: "house_american_duplex",  file: "house_american_duplex.glb",  h: 9.6  },
    { id: "house_brick_bungalow",   file: "house_brick_bungalow.glb",   h: 7.2  },
    { id: "house_suburban_porch",   file: "house_suburban_porch.glb",   h: 8.6  },

    // 5. Pacific Harbor Opera, Giant Ferris Wheel, Yachts, Cruise Ship, Lighthouse, Stadium, Port & 3 Steel Bridges!
    { id: "v4_land_sydney_opera",    dir: kitV4Dir, file: "v4_land_sydney_opera.glb",    mh: 126, filter: (p) => p.includes("/SydneyOH_Tesr_1") },
    { id: "v4_wf_ferris_wheel",      dir: kitV4Dir, file: "v4_wf_ferris_wheel.glb",      h: 94 },
    {
      id: "landmark_stadium", file: "landmark_stadium.glb", mh: 152,
      filter: (p) => !p.includes("/Plane_15") && !p.includes("/Sphere.001_31") && !p.includes("/Icosphere")
    },
    { id: "v4_wf_luxury_yacht",      dir: kitV4Dir, file: "v4_wf_luxury_yacht.glb",      mh: 30 },
    { id: "v4_wf_sailboat",          dir: kitV4Dir, file: "v4_wf_sailboat.glb",          mh: 18 },
    { id: "v4_wf_sloop_yacht",       dir: kitV4Dir, file: "v4_wf_sloop_yacht.glb",       mh: 14 },
    { id: "v4_wf_cruise_ship",       dir: kitV4Dir, file: "v4_wf_cruise_ship.glb",       mh: 175 },
    { id: "v4_wf_harbor_ferry",      dir: kitV4Dir, file: "v4_wf_harbor_ferry.glb",      mh: 48 },
    { id: "v4_wf_lighthouse_rock",   dir: kitV4Dir, file: "v4_wf_lighthouse_rock.glb",   mh: 76 },
    { id: "v4_port_tower_crane",     dir: kitV4Dir, file: "v4_port_tower_crane.glb",     h: 62 },
    { id: "v4_port_containers_color",dir: kitV4Dir, file: "v4_port_containers_color.glb",mh: 28, filter: (_p, node) => node.mesh !== 24 },
    { id: "port_containers_maersk",  file: "port_containers_maersk.glb",  mh: 42 },
    { id: "port_container_ship",     file: "port_container_ship.glb",     mh: 195 },
    {
      id: "bridge_suspension_red",   file: "bridge_suspension_steel.glb", mh: 330,
      tweak: (m) => { m.pbrMetallicRoughness.baseColorFactor = [0.64, 0.16, 0.12, 1.0]; m.pbrMetallicRoughness.roughnessFactor = 0.45; m.pbrMetallicRoughness.metallicFactor = 0.55; }
    },
    {
      id: "bridge_suspension_steel", file: "bridge_suspension_steel.glb", mh: 310,
      tweak: (m) => { m.pbrMetallicRoughness.baseColorFactor = [0.58, 0.62, 0.66, 1.0]; m.pbrMetallicRoughness.roughnessFactor = 0.42; m.pbrMetallicRoughness.metallicFactor = 0.68; }
    },
    {
      id: "bridge_cantilever_steel", file: "bridge_cantilever_steel.glb", mh: 280,
      tweak: (m) => { m.pbrMetallicRoughness.baseColorFactor = [0.46, 0.50, 0.54, 1.0]; m.pbrMetallicRoughness.roughnessFactor = 0.44; m.pbrMetallicRoughness.metallicFactor = 0.72; }
    },

    // 6. Park Fountains, Monuments, Gazebos, Glass Conservatory & Modern Bus Shelters (8 models)
    { id: "v4_park_grand_fountain",  dir: kitV4Dir, file: "v4_park_grand_fountain.glb",  mh: 32 },
    { id: "v4_park_brno_fountain",   dir: kitV4Dir, file: "v4_park_brno_fountain.glb",   h: 6.2 },
    { id: "v4_park_tier_fountain",   dir: kitV4Dir, file: "v4_park_tier_fountain.glb",   h: 6.0 },
    { id: "v4_park_art_fountain",    dir: kitV4Dir, file: "v4_park_art_fountain.glb",    h: 7.5 },
    { id: "v4_park_column_monument", dir: kitV4Dir, file: "v4_park_column_monument.glb", h: 32 },
    { id: "v4_park_gazebo",          dir: kitV4Dir, file: "v4_park_gazebo.glb",          h: 6.4 },
    { id: "v4_park_glass_pavilion",  dir: kitV4Dir, file: "v4_park_glass_pavilion.glb",  mh: 30 },
    { id: "v4_street_bus_stop",      dir: kitV4Dir, file: "v4_street_bus_stop.glb",      h: 3.3, filter: (p) => !p.includes("/Plane/") },

    // 7. Pacific Northwest Conifers, Cypress, Coastal Palms & Poly Haven 2K Shrubs (4 models)
    { id: "v4_tree_spruce",  dir: kitV4Dir, file: "v4_tree_spruce.glb",       h: 19, foliage: true },
    { id: "v4_tree_cypress", dir: kitV4Dir, file: "v4_tree_cypress.glb",      h: 15, foliage: true },
    { id: "v4_tree_palm",    dir: kitV4Dir, file: "v4_tree_coconut_palm.glb", h: 13.5, foliage: true },
    { id: "v4_shrub_04",     dir: join(woodlandDir, "shrub_04"), file: "shrub_04_2k.gltf", h: 2.6, foliage: true },

    // 8. 12 Real 3D Street Vehicles (PCA-aligned cleanly to +Z!)
    { id: "veh_gmc_suv",          file: "veh_gmc_suv.glb",            mh: 5.2, alignZ: false },
    { id: "veh_pickup_nissan",    file: "veh_pickup_nissan.glb",      mh: 5.1, alignZ: false },
    { id: "v4_veh_coronet_taxi",  dir: kitV4Dir, file: "v4_veh_coronet_taxi.glb", mh: 5.0, alignZ: false },
    { id: "v4_veh_town_bus",      dir: kitV4Dir, file: "v4_veh_town_bus.glb",     mh: 11.5, alignZ: true },
    { id: "veh_taxi",             file: "veh_civil_service_pack.glb", mh: 4.7, alignZ: true, filter: (p) => p.includes("/taxi") },
    { id: "veh_police",           file: "veh_civil_service_pack.glb", mh: 5.0, alignZ: true, filter: (p) => p.includes("/police_sedan") },
    { id: "veh_postvan",          file: "veh_civil_service_pack.glb", mh: 5.6, alignZ: true, filter: (p) => p.includes("/postvan") },
    { id: "veh_ambulance",        file: "veh_civil_service_pack.glb", mh: 6.2, alignZ: true, filter: (p) => p.includes("/ambulance") },
    { id: "veh_citybus",          file: "veh_civil_service_pack.glb", mh: 11.5, alignZ: true, filter: (p) => p.includes("/citybus") },
    { id: "veh_fire_truck",       file: "veh_civil_service_pack.glb", mh: 9.2, alignZ: true, filter: (p) => p.includes("/fire_truck") },
    { id: "veh_school_bus",       file: "veh_civil_service_pack.glb", mh: 10.5, alignZ: true, filter: (p) => p.includes("/school_bus") },
    { id: "veh_garbage_truck",    file: "veh_civil_service_pack.glb", mh: 8.8, alignZ: true, filter: (p) => p.includes("/garbage_truck") }
  ];

  const kit = new Map();
  let totalKitMats = 0, totalKitTex = 0;
  for (const sp of KIT_SPECS) {
    const isVeh = sp.id.includes("veh_");
    const isFoliage = Boolean(sp.foliage);
    const srcPath = join(sp.dir ?? kitRawDir, sp.file);
    const norm = await extractNormalizedGlbAsset(sharp, srcPath, {
      id: sp.id,
      targetHeightM: sp.h ?? null,
      targetMaxHorizM: sp.mh ?? null,
      maxBaseTexSize: isVeh ? 512 : 1024,
      maxAuxTexSize: isVeh ? 256 : 512,
      dropMrMaps: false,
      dropNormalMaps: false,
      maxMaterials: isVeh ? 6 : 10,
      weldVertices: true,
      maxTris: 0,
      convertBlendToMask: isFoliage,
      convertBlendToOpaqueGlass: !isFoliage,
      autoAlignLongAxisToZ: Boolean(sp.alignZ),
      materialTweak: sp.tweak ?? null,
      nodeFilter: sp.filter ?? null
    });
    totalKitMats += norm.materials.length;
    totalKitTex += norm.textures.length;
    kit.set(sp.id, embedNormalizedAsset(norm));
  }
  console.log(`  Embedded ${kit.size} FULL-DETAIL real 3D models (${totalKitMats} full PBR mats, ${totalKitTex} textures, global PNGs=${embeddedPngCache.size})!`);

  // =========================================================================
  // Stage 5: Dual Rotated Real-3D City Grids + Superblocks + Waterfronts + Port + Bridges
  // =========================================================================
  const batchPool = new DistrictBatchPool(384);
  const nodes = doc.nodes;
  let totalInstancedTris = 0;
  const rng = makeRng(20261206);
  const counts = { blocks: 0, westBlocks: 0, eastBlocks: 0, skyscrapers: 0, midrise: 0, houses: 0, landmarks: 0, vehicles: 0, props: 0, trees: 0 };

  function pushNode(meshIdx, t, r = null, s = null) {
    const n = { mesh: meshIdx, translation: t.map((v) => Math.round(v * 1000) / 1000) };
    if (r) n.rotation = r.map((v) => Math.round(v * 100000) / 100000);
    if (s && (Math.abs(s[0] - 1) > 1e-4 || Math.abs(s[1] - 1) > 1e-4 || Math.abs(s[2] - 1) > 1e-4)) {
      n.scale = s.map((v) => Math.round(v * 10000) / 10000);
    }
    nodes.push(n);
    totalInstancedTris += meshTris[meshIdx] ?? 0;
  }

  function placeZUp(info, wx, wy, wz, yaw = 0, xyScale = 1, hScale = 1) {
    const q = quatMul(quatAxis(0, 1, 0, yaw), Q_ZUP_TO_YUP);
    const off = quatRot(q, [info.cx * xyScale, info.cy * xyScale, 0]);
    pushNode(info.idx, [wx - off[0], wy - off[1], wz - off[2]], q, [xyScale, xyScale, hScale]);
  }

  function placeYUp(k, wx, wy, wz, yaw = 0, sx = 1, sy = sx, sz = sx) {
    const q = Math.abs(yaw) > 1e-4 ? quatAxis(0, 1, 0, yaw) : null;
    pushNode(k.meshIdx, [wx, wy, wz], q, [sx, sy, sz]);
  }

  function placeTree(info, wx, wy, wz, yaw, scale = 1) {
    pushNode(info.idx, [wx, wy, wz], quatAxis(0, 1, 0, yaw), [scale, scale, scale]);
    counts.trees++;
  }

  // Helper: fit a normalized real 3D building strictly inside a target lot box (maxW x maxD) without overlap!
  function placeFitBuilding(id, wx, wy, wz, yaw, maxW, maxD, heightMult = 1.0) {
    const k = kit.get(id);
    const rotQuarter = Math.abs(Math.sin(yaw)) > 0.707;
    const effW = rotQuarter ? k.depthM : k.widthM;
    const effD = rotQuarter ? k.widthM : k.depthM;
    const sFit = Math.min(1.05, maxW / Math.max(1, effW), maxD / Math.max(1, effD));
    placeYUp(k, wx, wy, wz, yaw, sFit, sFit * heightMult, sFit);
  }

  // Rich v4 Pacific Harbor architectural pools (ZERO flat-striped boxes, ZERO blank walls, 100% full-detail!)
  const skyPool = [
    "v4_sky_melodia_sandstone", "v4_sky_melodia_sandstone",
    "v4_sky_pivotal_point", "v4_hr_miami_condo",
    "sky_csd_dark_tower", "sky_melodia_hotel", "sky_melodia_hotel",
    "sky_twin_rib_tower", "sky_ny_annex",
    "sky_rand_artdeco", "sky_whitehall_office", "mid_montgomery_ward", "mid_millefiori_condo"
  ];
  const highriseResPool = [
    "v4_hr_miami_condo", "v4_sky_pivotal_point",
    "v4_hr_vanc_1", "v4_hr_vanc_2", "v4_hr_vanc_3", "v4_hr_vanc_4", "v4_hr_vanc_5", "v4_hr_vanc_6",
    "v4_hr_old_res_4k", "v4_hr_old_res_4k", "v4_hr_hk_htype",
    "mid_park_heights_curved", "mid_peel_brick_towers", "mid_millefiori_condo"
  ];
  const midLargePool = [
    "v4_hr_old_res_4k", "v4_hr_old_res_4k", "v4_hr_vanc_4", "v4_hr_vanc_6", "v4_hr_victorian_mid",
    "mid_peel_brick_towers", "mid_peel_brick_towers", "mid_park_heights_curved", "mid_apt_complex_arch",
    "mid_downtown_corner_03", "mid_downtown_corner_03", "mid_washington_317"
  ];
  const midCompactPool = [
    "mid_nyc_fireescape_apt", "mid_brick_modular_apt", "mid_downtown_corner_03", "v4_hr_victorian_mid"
  ];
  const emeraldMidPool = [B_TOY, B_HOTEL, B_COFFEE, B_GEN22, B_GENGREEN, B_511_RECT, B_511_SQ, B_511_BLUE];
  const housePool = [
    "v4_villa_macchiato", "v4_villa_vic_green", "v4_villa_medit", "v4_villa_contemp",
    "v4_villa_modern_06", "v4_villa_brick_ranch",
    "house_euro_terracotta", "house_american_duplex", "house_brick_bungalow", "house_suburban_porch"
  ];
  const carPool = [
    "veh_gmc_suv", "veh_pickup_nissan", "v4_veh_coronet_taxi", "veh_taxi",
    "veh_police", "veh_postvan", "veh_ambulance", "veh_fire_truck", "veh_garbage_truck"
  ];
  const busPool = ["v4_veh_town_bus", "veh_citybus", "veh_school_bus"];

  // 5A. Continuous Waterfront & Urban Park Apron at y = -0.26m (strictly BELOW the -0.20m dark asphalt roadway of
  //     M_Road_Single_Block4_10 so EVERY avenue lane & crosswalk is 100% uncovered, while filling all waterfront park wedges!)
  console.log("[prepare:metropolis-v4] Stage 5A: Building continuous high-res urban ground apron + smooth quays + Opera Promontory + Yacht Marina...");
  const APRON_CELL = 36;
  for (let z = -2250; z <= 1850; z += APRON_CELL) {
    for (let x = -2300; x <= 2300; x += APRON_CELL) {
      if (isPortPier(x, z) || isMarinaPeninsula(x, z)) continue;
      if (centralLakeSignedDist(x, z) < 6) continue;
      const dW = waterClearance(x, z);
      const dU = urbanEdgeDist(x, z);
      if (dW < 4 || dU > 35) continue;
      const dens = skylineDensity(x, z);
      const matIdx = (dW < 110 || dens < 0.34) ? mats.lawn : mats.plaza;
      batchPool.get(x, z, matIdx).addTopCap(x, -0.26, z, APRON_CELL + 0.6, APRON_CELL + 0.6, 0, false, matIdx === mats.lawn ? 10 : 9);
    }
  }
  // Smooth continuous mitered waterfront seawalls + cobblestone promenades + Opera Promontory + 4-Pier Yacht Marina + Port Pier!
  buildContinuousWaterfrontQuays(batchPool, terrain, mats.concrete, mats.plaza, mats.portDeck);

  // Scenic Central Park Lake reflecting water surface at y = -0.95m (recessed nicely inside stone lake rim!)
  {
    const lcx = -576, lcz = 230;
    const bLake = batchPool.get(lcx, lcz, matWaterIdx);
    bLake.addTopCap(lcx, -0.95, lcz, 240, 145, 0, false, 32);
  }

  // Track occupied street blocks so mountain/waterfront trees never clip into buildings or roads!
  const placedBlocks = []; // { x, z, gridYaw, zone }
  const blockInFootprint = (wx, wz, pad = 2) => {
    for (const bl of placedBlocks) {
      const dx = wx - bl.x, dz = wz - bl.z;
      if (Math.abs(dx) > 58 || Math.abs(dz) > 58) continue;
      const ca = Math.cos(-bl.gridYaw), sa = Math.sin(-bl.gridYaw);
      const lx = dx * ca - dz * sa;
      const lz = dx * sa + dz * ca;
      if (Math.abs(lx) < STEP * 0.5 + pad && Math.abs(lz) < STEP * 0.5 + pad) return true;
    }
    return false;
  };

  // Helper to populate a single real 76.75m x 76.75m city block (100% REAL 3D assets, 9-district Pacific Harbor!)
  let heroPlaced = {
    empire: false, shanghai: false, tvTower: false, chrysler: false,
    park432: false, petronas: false, boc: false, parametric: false
  };

  function populateRealBlock(wx, wz, gridYaw, bank, gx, gz) {
    const ca = Math.cos(gridYaw), sa = Math.sin(gridYaw);
    const localToWorld = (lx, lz) => [wx + lx * ca - lz * sa, wz + lx * sa + lz * ca];

    // Real NVIDIA ORCA street (asphalt at y=-0.20m, raised sidewalk curbs at y=0.00m, interior opening 55m x 55m!)
    placeZUp(M_ROAD, wx, 0.0, wz, gridYaw);
    counts.blocks++;
    if (bank === "west") counts.westBlocks++; else counts.eastBlocks++;

    const dens = skylineDensity(wx, wz);
    const dUrb = urbanEdgeDist(wx, wz);
    const dW = waterClearance(wx, wz);
    const parkRoll = fbm2D(wx * 0.0024 + 4.2, wz * 0.0024 - 1.8, 3, 733);

    // Rich Streetscape Props grounded flush on y=0.02m raised sidewalks!
    if (((gx + gz) & 1) === 0 && (gx & 1) === 0) {
      const [lx1, lz1] = localToWorld(-29.2, -29.2);
      placeZUp(M_LAMP, lx1, 0.02, lz1, gridYaw);
      counts.props++;
    }
    if (dens >= 0.20 && (gx & 1) === 0 && (gz & 1) === 0) {
      const [sx, sz] = localToWorld(-29.8, 29.8);
      placeZUp(M_SIGNAL, sx, 0.02, sz, gridYaw);
      counts.props++;
    }
    // Modern glass bus stop shelters, colorful street banners, planters, benches & hydrants on urban avenues!
    if (dens >= 0.22 && ((gx * 3 + gz * 5) & 7) === 0) {
      const [bsx, bsz] = localToWorld(12, 29.8);
      placeYUp(kit.get("v4_street_bus_stop"), bsx, 0.02, bsz, gridYaw, 1.0);
      counts.props++;
    }
    if (dens >= 0.32 && ((gx + gz) & 1) === 1) {
      const [px, pz] = localToWorld(29.2, -16);
      placeZUp(M_PLANTER, px, 0.02, pz, gridYaw);
      const [bx, bz] = localToWorld(-29.2, 12);
      placeZUp(M_BANNER, bx, 0.02, bz, gridYaw);
      counts.props += 2;
    }
    if (dens >= 0.16 && ((gx * 5 + gz) & 3) === 0) {
      const [hx, hz] = localToWorld(29.4, 24);
      placeZUp(rng() < 0.5 ? M_HYDRANT : M_BIKE_RACK, hx, 0.02, hz, gridYaw);
      counts.props++;
    }

    // Dense Real 3D Street Traffic grounded directly on the y=-0.20m dark asphalt roadway (13 vehicle models!)
    const vehChance = dens >= 0.32 ? 0.85 : dens >= 0.18 ? 0.62 : 0.36;
    const vehTries = dens >= 0.36 ? 2 : 1;
    for (let vt = 0; vt < vehTries; vt++) {
      if (rng() >= vehChance) continue;
      const laneSide = rng() < 0.5 ? -1 : 1;
      const alongX = vt === 0 ? rng() < 0.5 : rng() >= 0.5;
      const offsetAlong = (rng() - 0.5) * 40;
      const [vx, vz] = alongX
        ? localToWorld(offsetAlong, 38.375 + laneSide * 3.1)
        : localToWorld(38.375 + laneSide * 3.1, offsetAlong);
      const vYaw = gridYaw + (alongX ? (laneSide < 0 ? Math.PI / 2 : -Math.PI / 2) : (laneSide < 0 ? 0 : Math.PI));
      if (dens >= 0.24 && rng() < 0.16) {
        if (rng() < 0.25) placeZUp(M_BUS, vx, -0.19, vz, vYaw);
        else {
          const bid = busPool[Math.floor(rng() * busPool.length)];
          placeYUp(kit.get(bid), vx, -0.19, vz, vYaw);
        }
      } else {
        const vid = carPool[Math.floor(rng() * carPool.length)];
        placeYUp(kit.get(vid), vx, -0.19, vz, vYaw);
      }
      counts.vehicles++;
    }

    // Lush Landscaped Pocket Parks with Fountains, Gazebos, Flowers & Multi-Species Trees (~8% of non-CBD blocks)
    if (dens < 0.44 && parkRoll > 0.70) {
      placeZUp(M_PARK, wx, 0.01, wz, gridYaw + Math.floor(rng() * 4) * (Math.PI / 2));
      if (rng() < 0.45) {
        placeYUp(kit.get(rng() < 0.5 ? "v4_park_tier_fountain" : "v4_park_gazebo"), wx, 0.02, wz, gridYaw, 1.0);
        counts.props++;
      }
      for (const [bx, bz] of [[-12, 10], [12, -10]]) {
        const [px, pz] = localToWorld(bx, bz);
        placeZUp(M_BENCH, px, 0.02, pz, gridYaw);
        counts.props++;
      }
      for (let t = 0; t < 6; t++) {
        const [tx, tz] = localToWorld((rng() - 0.5) * 44, (rng() - 0.5) * 44);
        const rT = rng();
        if (rT < 0.18) { placeYUp(kit.get("v4_tree_cypress"), tx, 0.02, tz, rng() * Math.PI * 2, 0.85 + rng() * 0.35); counts.trees++; }
        else if (rT < 0.34) placeTree(M_RED_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.85 + rng() * 0.35);
        else if (rT < 0.50) placeTree(M_OAK, tx, 0.02, tz, rng() * Math.PI * 2, 0.72 + rng() * 0.25);
        else placeTree(M_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.95 + rng() * 0.45);
      }
      placedBlocks.push({ x: wx, z: wz, gridYaw, zone: "park" });
      return;
    }

    // =========================================================================
    // ZONE 1: CBD Skyscraper Core (dens >= 0.42) — 8 Unique World Icons + 11 Full-Detail Towers!
    // =========================================================================
    if (dens >= 0.42) {
      batchPool.get(wx, wz, mats.plaza).addTopCap(wx, 0.01, wz, 55.6, 55.6, gridYaw, false, 7.5);
      const bYaw = gridYaw + Math.floor(rng() * 4) * (Math.PI / 2);

      // Place ALL 8 iconic unique world landmarks ONCE each (ZERO duplicate skyline clones!)
      if (bank === "west" && !heroPlaced.empire && Math.hypot(wx + 540, wz + 150) < 120) {
        heroPlaced.empire = true;
        placeFitBuilding("sky_empire_state", wx, 0.02, wz, bYaw, 52, 52, 1.06);
        counts.skyscrapers++;
      } else if (bank === "west" && !heroPlaced.shanghai && Math.hypot(wx + 310, wz + 80) < 130) {
        heroPlaced.shanghai = true;
        placeFitBuilding("v4_sky_shanghai_tower", wx, 0.02, wz, bYaw, 52, 52, 1.04);
        counts.skyscrapers++;
      } else if (bank === "west" && !heroPlaced.tvTower && Math.hypot(wx + 690, wz - 60) < 130) {
        heroPlaced.tvTower = true;
        placeFitBuilding("v4_sky_tv_tower", wx, 0.02, wz, bYaw, 46, 46, 1.04);
        counts.skyscrapers++;
      } else if (bank === "west" && !heroPlaced.chrysler && Math.hypot(wx + 380, wz + 250) < 130) {
        heroPlaced.chrysler = true;
        placeFitBuilding("sky_chrysler_artdeco", wx, 0.02, wz, bYaw, 48, 48, 1.02);
        counts.skyscrapers++;
      } else if (bank === "west" && !heroPlaced.park432 && Math.hypot(wx + 760, wz + 150) < 140) {
        heroPlaced.park432 = true;
        placeFitBuilding("sky_432_park_ave", wx, 0.02, wz, bYaw, 44, 44, 1.04);
        counts.skyscrapers++;
      } else if (bank === "east" && !heroPlaced.petronas && Math.hypot(wx - 700, wz + 80) < 140) {
        heroPlaced.petronas = true;
        placeFitBuilding("sky_petronas_twins", wx, 0.02, wz, bYaw, 53, 53, 1.08);
        counts.skyscrapers++;
      } else if (bank === "east" && !heroPlaced.boc && Math.hypot(wx - 580, wz - 160) < 150) {
        heroPlaced.boc = true;
        placeFitBuilding("sky_bank_of_china", wx, 0.02, wz, bYaw, 48, 48, 1.04);
        counts.skyscrapers++;
      } else if (bank === "east" && !heroPlaced.parametric && Math.hypot(wx - 620, wz + 220) < 150) {
        heroPlaced.parametric = true;
        placeFitBuilding("v4_sky_parametric_twist", wx, 0.02, wz, bYaw, 52, 52, 1.05);
        counts.skyscrapers++;
      } else if (rng() < 0.14) {
        placeZUp(B_SHELEG, wx, 0.02, wz, bYaw, 1.0, 0.95 + rng() * 0.35);
        counts.skyscrapers++;
      } else {
        const pick = skyPool[Math.floor(rng() * skyPool.length)];
        const hVar = clamp(0.76 + dens * 0.38 + (rng() - 0.5) * 0.24, 0.72, 1.18);
        placeFitBuilding(pick, wx, 0.02, wz, bYaw, 51, 51, hVar);
        counts.skyscrapers++;
      }

      // Corner modern plaza art sculptures & street trees
      if (((gx * 7 + gz * 3) & 7) === 0) {
        const [fx, fz] = localToWorld(23.5, 23.5);
        placeYUp(kit.get("v4_park_art_fountain"), fx, 0.02, fz, bYaw, 0.72);
        counts.props++;
      }
      for (const [lx, lz] of [[-24, 29.5], [24, -29.5]]) {
        if (rng() < 0.78) {
          const [tx, tz] = localToWorld(lx, lz);
          placeTree(rng() < 0.20 ? M_RED_MAPLE : M_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.85 + rng() * 0.32);
        }
      }
      placedBlocks.push({ x: wx, z: wz, gridYaw, zone: "cbd" });
      return;
    }

    // =========================================================================
    // ZONE 2: Modern High-Rise Residential Tower Belt (Vancouver / Pacific Harbor Signature!)
    // Covers dens [0.22..0.42) AND scenic coastal high-rise strip (dW < 230 && dens >= 0.12)!
    // =========================================================================
    if (dens >= 0.22 || (dW < 230 && dens >= 0.12 && dUrb < -240)) {
      batchPool.get(wx, wz, rng() < 0.45 ? mats.plaza : mats.lawn).addTopCap(wx, 0.01, wz, 55.6, 55.6, gridYaw, false, 7.5);
      const bYaw = gridYaw + Math.floor(rng() * 4) * (Math.PI / 2);
      const pick = highriseResPool[Math.floor(rng() * highriseResPool.length)];
      const hVar = clamp(0.76 + dens * 0.45 + (rng() - 0.5) * 0.26, 0.72, 1.18);
      placeFitBuilding(pick, wx, 0.02, wz, bYaw, 52, 52, hVar);
      counts.midrise++;

      // Landscaped courtyard hedges, coastal palms/cypresses & maples
      for (const [lx, lz] of [[-24, 29.5], [24, -29.5], [-24, -24]]) {
        if (rng() < 0.70) {
          const [tx, tz] = localToWorld(lx, lz);
          if (dW < 260 && rng() < 0.35) {
            placeYUp(kit.get("v4_tree_palm"), tx, 0.02, tz, rng() * Math.PI * 2, 0.82 + rng() * 0.28);
            counts.trees++;
          } else if (rng() < 0.22) {
            placeYUp(kit.get("v4_tree_cypress"), tx, 0.02, tz, rng() * Math.PI * 2, 0.78 + rng() * 0.32);
            counts.trees++;
          } else {
            placeTree(rng() < 0.18 ? M_RED_MAPLE : M_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.88 + rng() * 0.36);
          }
        }
      }
      placedBlocks.push({ x: wx, z: wz, gridYaw, zone: "highrise" });
      return;
    }

    // =========================================================================
    // ZONE 3: Dense 360-Degree Urban Midtown, Brick Rowblocks & Commercial Quarters
    // Greatly expanded to replace monotonous suburban sprawl!
    // =========================================================================
    if (dens >= 0.095 || dUrb < -290) {
      batchPool.get(wx, wz, rng() < 0.55 ? mats.plaza : mats.concrete).addTopCap(wx, 0.01, wz, 55.6, 55.6, gridYaw, false, 7.5);
      const layout = Math.floor(rng() * 3);

      if (layout === 0) {
        const pick = midLargePool[Math.floor(rng() * midLargePool.length)];
        const bYaw = gridYaw + Math.floor(rng() * 4) * (Math.PI / 2);
        placeFitBuilding(pick, wx, 0.02, wz, bYaw, 51, 51, 0.90 + rng() * 0.26);
        counts.midrise++;
      } else if (layout === 1) {
        for (const s of [-1, 1]) {
          const [bx, bz] = localToWorld(0, s * 13.8);
          const pick = midCompactPool[Math.floor(rng() * midCompactPool.length)];
          placeFitBuilding(pick, bx, 0.02, bz, gridYaw + (s > 0 ? 0 : Math.PI), 46, 24, 0.88 + rng() * 0.28);
          counts.midrise++;
        }
      } else {
        const subSpots = [[-13.0, -13.0, 0], [13.0, -13.0, Math.PI / 2], [-13.0, 13.0, -Math.PI / 2], [13.0, 13.0, Math.PI]];
        for (const [lx, lz, rotOff] of subSpots) {
          if (rng() < 0.22) continue;
          const [bx, bz] = localToWorld(lx, lz);
          if (rng() < 0.60) {
            const eb = emeraldMidPool[Math.floor(rng() * emeraldMidPool.length)];
            const fit = Math.min(0.92, 23.5 / Math.max(eb.w, eb.d));
            placeZUp(eb, bx, 0.02, bz, gridYaw + rotOff, fit, fit * (0.85 + rng() * 0.40));
          } else {
            const pick = midCompactPool[Math.floor(rng() * midCompactPool.length)];
            placeFitBuilding(pick, bx, 0.02, bz, gridYaw + rotOff, 23.5, 23.5, 0.84 + rng() * 0.26);
          }
          counts.midrise++;
        }
      }

      for (const [lx, lz] of [[-23, -29.5], [23, 29.5]]) {
        if (rng() < 0.80) {
          const [tx, tz] = localToWorld(lx, lz);
          placeTree(rng() < 0.18 ? M_RED_MAPLE : M_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.90 + rng() * 0.38);
        }
      }
      placedBlocks.push({ x: wx, z: wz, gridYaw, zone: "midtown" });
      return;
    }

    // =========================================================================
    // ZONE 4: Exclusive Coastal & Hillside Luxury Villa District (10 Distinct 360° Homes!)
    // Strictly limited to outer coastal/foothill rim (~450–650 varied villas instead of 2,000 clones!)
    // =========================================================================
    batchPool.get(wx, wz, mats.lawn).addTopCap(wx, 0.01, wz, 55.6, 55.6, gridYaw, false, 7.5);
    batchPool.get(wx, wz, mats.concrete).addTopCap(wx, 0.022, wz, 55.2, 2.4, gridYaw, false, 6);
    batchPool.get(wx, wz, mats.concrete).addTopCap(wx, 0.022, wz, 2.4, 55.2, gridYaw, false, 6);

    const quadrants = [
      { lx: -14.2, lz: -14.2, rot: Math.PI },
      { lx:  14.2, lz: -14.2, rot: Math.PI },
      { lx: -14.2, lz:  14.2, rot: 0 },
      { lx:  14.2, lz:  14.2, rot: 0 }
    ];
    // Spacious luxury estates: 2–3 distinct villas + lush multi-species garden per outer block!
    const skipA = Math.floor(rng() * 4);
    const skipB = rng() < 0.40 ? (skipA + 2) % 4 : -1;
    for (let qi = 0; qi < quadrants.length; qi++) {
      if (qi === skipA || qi === skipB) continue;
      const q = quadrants[qi];
      const [hx, hz] = localToWorld(q.lx + (rng() - 0.5) * 2.2, q.lz + (rng() - 0.5) * 2.2);
      const hid = housePool[Math.floor(rng() * housePool.length)];
      const hYaw = gridYaw + q.rot + (rng() < 0.25 ? Math.PI / 2 : 0);
      placeFitBuilding(hid, hx, 0.025, hz, hYaw, 21.5, 21.5, 0.94 + rng() * 0.14);
      counts.houses++;
    }
    for (let t = 0; t < 4; t++) {
      const ang = (t / 4) * Math.PI * 2 + rng() * 0.9;
      const rad = 14 + rng() * 11;
      const [tx, tz] = localToWorld(Math.cos(ang) * rad, Math.sin(ang) * rad);
      const tr = rng();
      if (dW < 280 && tr < 0.28) {
        placeYUp(kit.get("v4_tree_palm"), tx, 0.02, tz, rng() * Math.PI * 2, 0.80 + rng() * 0.30);
        counts.trees++;
      } else if (tr < 0.45) {
        placeYUp(kit.get("v4_tree_cypress"), tx, 0.02, tz, rng() * Math.PI * 2, 0.72 + rng() * 0.35);
        counts.trees++;
      } else if (tr < 0.62) {
        placeYUp(kit.get("v4_tree_spruce"), tx, 0.02, tz, rng() * Math.PI * 2, 0.72 + rng() * 0.35);
        counts.trees++;
      } else {
        placeTree(M_MAPLE, tx, 0.02, tz, rng() * Math.PI * 2, 0.88 + rng() * 0.48);
      }
    }
    placedBlocks.push({ x: wx, z: wz, gridYaw, zone: "villa" });
  }

  // =========================================================================
  // Stage 5B: Reserve Hero Superblocks (Central Lake Park, Civic Square, Real Stadium)
  // =========================================================================
  const isWestCentralPark = (gx, gz) => gx >= -9 && gx <= -6 && gz >= 2 && gz <= 4;
  const isWestStadium = (gx, gz) => gx >= -8 && gx <= -7 && gz >= 8 && gz <= 9;
  const isWestCivicSquare = (gx, gz) => gx >= -5 && gx <= -4 && gz >= 3 && gz <= 4;

  // Build West Bank Metropolis Grid (0 deg alignment, fills tightly up to urbanEdgeDist <= -35!)
  console.log("[prepare:metropolis-v4] Stage 5B: Populating West Bank (0°) & East Bank (+14°) 9-district grids...");
  for (let gz = -22; gz <= 20; gz++) {
    for (let gx = -24; gx <= 6; gx++) {
      const wx = gx * STEP;
      const wz = gz * STEP;
      if (wx >= riverCenterX(wz) - riverHalfWidth(wz) - 34) continue;
      if (isMarinaPeninsula(wx, wz)) continue;
      let safe = true;
      for (const [cx, cz] of [[-38, -38], [38, -38], [-38, 38], [38, 38]]) {
        const px = wx + cx, pz = wz + cz;
        if (waterClearance(px, pz) < 20 || urbanEdgeDist(px, pz) > -35) { safe = false; break; }
        if (px >= riverCenterX(pz) - riverHalfWidth(pz) - 18) { safe = false; break; }
      }
      if (!safe) continue;
      if (nearBridgeCorridor(wx, wz, 46, 85)) continue;

      if (isWestCentralPark(gx, gz)) {
        if (centralLakeSignedDist(wx, wz) > 18) {
          placeZUp(M_PARK, wx, 0.01, wz, 0);
        }
        placedBlocks.push({ x: wx, z: wz, gridYaw: 0, zone: "centralPark" });
        continue;
      }
      if (isWestStadium(gx, gz) || isWestCivicSquare(gx, gz)) {
        batchPool.get(wx, wz, mats.plaza).addTopCap(wx, 0.01, wz, STEP + 0.4, STEP + 0.4, 0, false, 8);
        placedBlocks.push({ x: wx, z: wz, gridYaw: 0, zone: "superblock" });
        continue;
      }

      populateRealBlock(wx, wz, 0, "west", gx, gz);
    }
  }

  // Build East Bank Waterfront Metropolis Grid (ROTATED +14° around pivot (820, -40)!)
  const EAST_YAW = (14 * Math.PI) / 180;
  const eastCa = Math.cos(EAST_YAW), eastSa = Math.sin(EAST_YAW);
  const EAST_OX = 820, EAST_OZ = -40;
  for (let ez = -24; ez <= 22; ez++) {
    for (let ex = -14; ex <= 18; ex++) {
      const lx = ex * STEP, lz = ez * STEP;
      const wx = EAST_OX + lx * eastCa - lz * eastSa;
      const wz = EAST_OZ + lx * eastSa + lz * eastCa;
      if (wx <= riverCenterX(wz) + riverHalfWidth(wz) + 34) continue;
      if (wx >= 870 && wx <= 1520 && wz >= 1160 && wz <= 1740) continue;
      let safe = true;
      for (const [cx, cz] of [[-38, -38], [38, -38], [-38, 38], [38, 38]]) {
        const px = wx + cx * eastCa - cz * eastSa;
        const pz = wz + cx * eastSa + cz * eastCa;
        if (waterClearance(px, pz) < 20 || urbanEdgeDist(px, pz) > -35) { safe = false; break; }
        if (px <= riverCenterX(pz) + riverHalfWidth(pz) + 18) { safe = false; break; }
      }
      if (!safe) continue;
      if (nearBridgeCorridor(wx, wz, 46, 85)) continue;

      populateRealBlock(wx, wz, EAST_YAW, "east", ex, ez);
    }
  }

  // =========================================================================
  // Stage 5C: Hero Landmarks, Opera & Ferris Wheel Promontory, Yacht Marina, Central Park & Port!
  // =========================================================================
  // 1. Real 3D Santiago Bernabeu Football Stadium inside West Stadium Superblock (152m true scale!)
  {
    const sx = -7.5 * STEP, sz = 8.5 * STEP;
    placeYUp(kit.get("landmark_stadium"), sx, 0.04, sz, 0.15, 1.0, 1.0, 1.0);
    counts.landmarks++;
    for (let a = 0; a < 16; a++) {
      const ang = (a / 16) * Math.PI * 2;
      placeTree(a % 3 === 0 ? M_RED_MAPLE : M_MAPLE, sx + Math.cos(ang) * 82, 0.04, sz + Math.sin(ang) * 68, ang, 1.05);
    }
  }

  // 2. Grand Historic Civic Square (Koriyama Hall + Gare Saint Rémy + Milwaukee Depot + 32m Column Monument + Fountains!)
  {
    const cx = -4.5 * STEP, cz = 3.5 * STEP;
    placeFitBuilding("mid_koriyama_civic_hall", cx - 26, 0.04, cz - 26, 0, 58, 46, 1.0);
    placeFitBuilding("v4_land_gare_station", cx + 30, 0.04, cz - 28, 0, 56, 36, 1.0);
    placeFitBuilding("mid_milwaukee_depot", cx + 40, 0.04, cz + 26, -Math.PI / 2, 34, 42, 1.0);
    placeFitBuilding("v4_land_brick_station", cx - 38, 0.04, cz + 36, Math.PI / 2, 34, 34, 1.0);
    // Iconic 32m Civic Column Monument centered on grand stone square flanked by tiered fountains & benches!
    placeYUp(kit.get("v4_park_column_monument"), cx - 2, 0.04, cz + 8, 0, 1.0);
    placeYUp(kit.get("v4_park_tier_fountain"), cx - 24, 0.04, cz + 12, 0, 1.0);
    placeYUp(kit.get("v4_park_tier_fountain"), cx + 18, 0.04, cz + 12, 0, 1.0);
    counts.landmarks += 7;
    for (const [ox, oz] of [[-48, 46], [-24, 48], [6, 48], [-50, 8], [48, -4]]) {
      placeTree(M_OAK, cx + ox, 0.04, cz + oz, ox, 0.72);
    }
    for (const [bx, bz] of [[-14, 24], [10, 24], [-14, -4], [10, -4]]) {
      placeZUp(M_BENCH_CONC, cx + bx, 0.04, cz + bz, 0);
      placeZUp(M_PLANTER, cx + bx + 4, 0.04, cz + bz, 0);
      counts.props += 2;
    }
    for (const [ax, az] of [[-18, 28], [14, 28], [-18, -8], [14, -8]]) {
      placeZUp(M_AZALEA, cx + ax, 0.04, cz + az, ax, 0.9);
      counts.props++;
    }
  }

  // 3. Central Emerald Lake Park: Grand 210K Fountain Plaza + Brno Fountain + Glass Conservatory + Gazebos + 7-Species Flora!
  {
    const lcx = -576, lcz = 230;
    // Grand Circular Stone Terraced Fountain Plaza overlooking South Shore of Central Lake!
    placeYUp(kit.get("v4_park_grand_fountain"), lcx + 22, 0.04, lcz + 86, 0, 1.0);
    // Modern Circular Glass Conservatory Pavilion on West Lawn!
    placeYUp(kit.get("v4_park_glass_pavilion"), lcx - 122, 0.04, lcz + 24, 0.4, 1.0);
    // Brno Baroque Sculpture Fountain on North Lawn Promenade!
    placeYUp(kit.get("v4_park_brno_fountain"), lcx - 18, 0.04, lcz - 82, 0, 1.15);
    // Two Octagonal Timber Park Gazebos overlooking the lakefront!
    placeYUp(kit.get("v4_park_gazebo"), lcx + 126, 0.04, lcz - 34, 0.3, 1.0);
    placeYUp(kit.get("v4_park_gazebo"), lcx - 110, 0.04, lcz - 68, -0.5, 1.0);
    counts.landmarks += 5;

    // Lakeside benches, picnic tables, flowering shrubs, azaleas & ferns!
    for (let a = 0; a < 18; a++) {
      const ang = (a / 18) * Math.PI * 2;
      const px = lcx + Math.cos(ang) * 124;
      const pz = lcz + Math.sin(ang) * 76;
      if (centralLakeSignedDist(px, pz) < 10) continue;
      if (a % 3 === 0) placeZUp(M_PICNIC, px, 0.03, pz, ang);
      else placeZUp(M_BENCH, px, 0.03, pz, ang + Math.PI / 2);
      placeZUp(a % 2 === 0 ? M_AZALEA : M_FERN, px + Math.cos(ang) * 4, 0.03, pz + Math.sin(ang) * 4, ang);
      counts.props += 2;
    }
    for (let s = 0; s < 42; s++) {
      const sx = -7.5 * STEP + (rng() - 0.5) * (4 * STEP - 22);
      const sz = 3.0 * STEP + (rng() - 0.5) * (3 * STEP - 22);
      if (centralLakeSignedDist(sx, sz) < 16) continue;
      if (Math.hypot(sx - (lcx + 22), sz - (lcz + 86)) < 22) continue;
      placeYUp(kit.get("v4_shrub_04"), sx, 0.02, sz, rng() * Math.PI * 2, 0.8 + rng() * 0.5);
      counts.props++;
    }
    // Rich 6-Species Park Forest Groves (Oaks, Autumn Red Maples, Lindens, Spruces, Cypresses, Maples!)
    for (let i = 0; i < 620; i++) {
      const tx = -7.5 * STEP + (rng() - 0.5) * (4 * STEP - 16);
      const tz = 3.0 * STEP + (rng() - 0.5) * (3 * STEP - 16);
      if (centralLakeSignedDist(tx, tz) < 15) continue;
      if (Math.hypot(tx - (lcx + 22), tz - (lcz + 86)) < 24) continue;
      if (Math.hypot(tx - (lcx - 122), tz - (lcz + 24)) < 22) continue;
      if (Math.hypot(tx - (lcx - 18), tz - (lcz - 82)) < 12) continue;
      const p = rng();
      if (p < 0.14) { placeYUp(kit.get("v4_tree_spruce"), tx, 0.02, tz, rng() * Math.PI * 2, 0.78 + rng() * 0.45); counts.trees++; }
      else if (p < 0.24) { placeYUp(kit.get("v4_tree_cypress"), tx, 0.02, tz, rng() * Math.PI * 2, 0.75 + rng() * 0.40); counts.trees++; }
      else {
        const tm = p < 0.40 ? M_OAK : p < 0.56 ? M_RED_MAPLE : p < 0.70 ? M_LINDEN : M_MAPLE;
        placeTree(tm, tx, 0.02, tz, rng() * Math.PI * 2, tm === M_MAPLE ? 0.95 + rng() * 0.75 : 0.72 + rng() * 0.40);
      }
    }
  }

  // 3B. PACIFIC HARBOR OPERA & FERRIS WHEEL PROMONTORY + 4-PIER YACHT MARINA + CRUISE LINER + ROCK LIGHTHOUSE!
  {
    // Iconic Sydney Opera House on the SW Harbor Promontory overlooking the bay & red suspension bridge!
    placeYUp(kit.get("v4_land_sydney_opera"), -305, 0.70, 1625, 0.35, 1.0);
    // 94m Giant White Waterfront Ferris Wheel towering over the eastern boardwalk!
    placeYUp(kit.get("v4_wf_ferris_wheel"), -162, 0.70, 1565, -0.52, 1.0);
    // Waterfront Glass Conservatory Pavilion + Brno Fountain + Coastal Palm Promenade!
    placeYUp(kit.get("v4_park_glass_pavilion"), -235, 0.70, 1515, 0.2, 0.95);
    placeYUp(kit.get("v4_park_brno_fountain"), -205, 0.70, 1615, 0, 1.2);
    counts.landmarks += 4;
    for (let a = 0; a < 24; a++) {
      const ang = (a / 24) * Math.PI * 2;
      const px = -260 + Math.cos(ang) * 148;
      const pz = 1590 + Math.sin(ang) * 116;
      placeYUp(kit.get(a % 4 === 0 ? "v4_tree_cypress" : "v4_tree_palm"), px, 0.70, pz, ang, 0.92 + rng() * 0.26);
      counts.trees++;
    }

    // Pacific Yacht Marina: 28 Luxury Superyachts & Racing Sloops moored cleanly along our 4 wooden finger piers!
    const kYacht = kit.get("v4_wf_luxury_yacht");
    const kSloop = kit.get("v4_wf_sloop_yacht");
    const kSail = kit.get("v4_wf_sailboat");
    for (const px of [-760, -670, -580, -490]) {
      const zStart = coastlineZ(px) - 18;
      for (let dz = 46; dz <= 152; dz += 26) {
        for (const side of [-1, 1]) {
          if (rng() < 0.22) continue;
          const bx = px + side * 14.5;
          const bz = zStart + dz + (rng() - 0.5) * 3.0;
          const isBig = rng() < 0.55;
          if (isBig) {
            placeYUp(kYacht, bx, WATER_Y - 0.55, bz, (side > 0 ? Math.PI / 2 : -Math.PI / 2) + (rng() - 0.5) * 0.08, 0.72 + rng() * 0.30);
          } else {
            placeYUp(kSloop, bx, WATER_Y - 0.45, bz, (side > 0 ? 0 : Math.PI) + (rng() - 0.5) * 0.12, 0.85 + rng() * 0.25);
          }
          counts.landmarks++;
        }
      }
    }

    // 16 White-and-Blue Coastal Sailboats & Superyachts gliding across the open harbor bay & estuary!
    for (let s = 0; s < 16; s++) {
      const sx = -980 + rng() * 1950;
      const sz = 1660 + rng() * 680;
      if (waterClearance(sx, sz) > -45 || isPortPier(sx, sz) || isMarinaPeninsula(sx, sz)) continue;
      if (Math.hypot(sx - 340, sz - 1620) < 135 || Math.hypot(sx + 180, sz - 1980) < 90 || Math.hypot(sx + 260, sz - 1590) < 195) continue;
      const yaw = rng() * Math.PI * 2;
      if (s % 3 === 0) placeYUp(kYacht, sx, WATER_Y - 0.55, sz, yaw, 0.95 + rng() * 0.35);
      else placeYUp(kSail, sx, WATER_Y - 0.65, sz, yaw, 0.90 + rng() * 0.40);
      counts.landmarks++;
    }

    // 4 Classic Harbor Passenger Ferries cruising up & down the main river channel!
    const kFerry = kit.get("v4_wf_harbor_ferry");
    for (const fz of [-520, 160, 960, 1460]) {
      const fx = riverCenterX(fz) + (fz % 2 === 0 ? -36 : 36);
      placeYUp(kFerry, fx, WATER_Y - 0.60, fz, Math.PI / 2 + (rng() - 0.5) * 0.15, 0.92);
      counts.landmarks++;
    }

    // Massive 175m White Ocean Cruise Liner moored off the Harbor Cruise Berth & Coastal Rock Lighthouse Island!
    placeYUp(kit.get("v4_wf_cruise_ship"), 340, WATER_Y - 1.25, 1620, 0.25, 1.0);
    placeYUp(kit.get("v4_wf_lighthouse_rock"), -180, WATER_Y - 1.30, 1980, 0.4, 1.0);
    counts.landmarks += 2;
  }

  // 4. SE Deepwater Shipping Container Port (Multi-Color Red/White + Maersk Containers + Real Tower Cranes + 2 Cargo Ships!)
  {
    const y0 = 0.65;
    const kContMaersk = kit.get("port_containers_maersk");
    const kContColor = kit.get("v4_port_containers_color");
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 8; col++) {
        const cx = 965 + col * 58;
        const cz = 1380 + row * 46;
        if ((row + col) % 3 === 0) {
          placeYUp(kContColor, cx, y0, cz, (col % 2) * (Math.PI / 2), 1.05);
        } else {
          placeYUp(kContMaersk, cx, y0, cz - 1.2, 0, 1.0);
          placeYUp(kContMaersk, cx, y0, cz + 1.2, Math.PI, 1.0);
          if ((row + col) % 2 === 0) {
            placeYUp(kContMaersk, cx, y0 + 5.7, cz - 1.2, 0, 1.0);
            placeYUp(kContMaersk, cx, y0 + 5.7, cz + 1.2, Math.PI, 1.0);
          }
        }
        counts.landmarks++;
      }
    }
    // 2 Real 3D Yellow Lattice Tower Cranes overseeing the cargo yard + 2 Ocean Container Ships + 4 Red Gantry Cranes!
    const kTowerCrane = kit.get("v4_port_tower_crane");
    placeYUp(kTowerCrane, 1020, y0, 1300, 0.6, 1.0);
    placeYUp(kTowerCrane, 1340, y0, 1310, -1.1, 1.0);
    const kShip = kit.get("port_container_ship");
    placeYUp(kShip, 1060, WATER_Y - 1.8, 1718, Math.PI / 2, 1.0);
    placeYUp(kShip, 1325, WATER_Y - 1.8, 1718, -Math.PI / 2, 1.0);
    counts.landmarks += 4;

    // 4 Red/Steel Maritime Port Gantry Cranes straddling the south berth
    const bRed = batchPool.get(1190, 1660, mats.portRed);
    const bSteel = batchPool.get(1190, 1660, mats.steel);
    for (let i = 0; i < 4; i++) {
      const gx = 995 + i * 120, gz = 1660;
      for (const lx of [-10, 10]) for (const lz of [-8, 8]) bRed.addBox(gx + lx, y0, gz + lz, 2.2, 50, 2.2, 0, 6, true, false);
      bRed.addBox(gx, y0 + 28, gz, 24, 3.2, 20, 0, 6, true, false);
      bRed.addBox(gx, y0 + 47, gz + 16, 6.2, 3.6, 90, 0, 6, true, false);
      bSteel.addBeam(gx - 8, y0 + 50, gz - 8, gx, y0 + 68, gz - 4, 0.8);
      bSteel.addBeam(gx + 8, y0 + 50, gz - 8, gx, y0 + 68, gz - 4, 0.8);
      bSteel.addBeam(gx, y0 + 68, gz - 4, gx, y0 + 50, gz + 56, 0.5);
    }
  }

  // 5. Three Real 3D Steel Bridges Spanning Cleanly Over the River + Exact-Height Smooth Approach Ramps!
  for (const br of BRIDGES) {
    const rcx = riverCenterX(br.z);
    const hw = riverHalfWidth(br.z);
    const spanNeeded = hw * 2 + 56;
    const kBr = kit.get(
      br.kind === "suspension_red"
        ? "bridge_suspension_red"
        : br.kind === "cantilever_steel"
          ? "bridge_cantilever_steel"
          : "bridge_suspension_steel"
    );
    // Real bridge model has long axis along Z -> rotate +90° (PI/2) so it spans cleanly East-West across river!
    const lenScale = spanNeeded / Math.max(1, kBr.depthM);
    const hScale = 1.0;
    const yBase = br.targetDeckY - br.localDeckY * hScale;
    placeYUp(kBr, rcx, yBase, br.z, Math.PI / 2, 1.0, hScale, lenScale);
    counts.landmarks++;

    // Exact-height smooth sloped concrete & asphalt approach ramps descending from bridge ends flush onto y=0.06m!
    const brHalf = spanNeeded * 0.5;
    const rampLen = 68;
    const roadPts = [];
    // West ramp: x = rcx - brHalf - rampLen -> rcx - brHalf
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      const y = lerp(0.06, br.targetDeckY + 0.15, t * t * (3 - 2 * t));
      roadPts.push({ x: rcx - brHalf - rampLen + t * rampLen, y, z: br.z });
    }
    // Flat roadway across bridge steel deck
    roadPts.push({ x: rcx, y: br.targetDeckY + 0.15, z: br.z });
    // East ramp: x = rcx + brHalf -> rcx + brHalf + rampLen
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      const y = lerp(br.targetDeckY + 0.15, 0.06, t * t * (3 - 2 * t));
      roadPts.push({ x: rcx + brHalf + t * rampLen, y, z: br.z });
    }
    batchPool.get(rcx, br.z, mats.highway).addRoadRibbon(roadPts, 14.5, 18, 0.0, 0.12);
    // Solid concrete abutment walls beneath west & east ramps so ramps never float in mid-air!
    for (const side of [-1, 1]) {
      const rampStart = side < 0 ? rcx - brHalf - rampLen : rcx + brHalf;
      const rampEnd = side < 0 ? rcx - brHalf : rcx + brHalf + rampLen;
      const rPts = [];
      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        const y = side < 0
          ? lerp(0.06, br.targetDeckY + 0.05, t * t * (3 - 2 * t))
          : lerp(br.targetDeckY + 0.05, 0.06, t * t * (3 - 2 * t));
        rPts.push({ x: lerp(rampStart, rampEnd, t), y, z: br.z });
      }
      batchPool.get(rcx + side * (brHalf + rampLen * 0.5), br.z, mats.concrete).addRoadRibbon(rPts, 17.5, 14, br.targetDeckY + 1.2, 0.0);
    }
  }

  // =========================================================================
  // Stage 5D: Waterfront Promenade Trees + Dense Mountain-Foothill Conifer Forests (~18,000 Trees!)
  // =========================================================================
  // 1. Waterfront promenade trees (Coastal Palms along southern bay + Maples/Cypresses along riverbanks!)
  const kPalm = kit.get("v4_tree_palm");
  const kSpruce = kit.get("v4_tree_spruce");
  const kCypress = kit.get("v4_tree_cypress");
  for (let i = 0; i < 7500 && counts.trees < 4200; i++) {
    const x = (rng() - 0.5) * 4400;
    const z = (rng() - 0.5) * 3900 - 100;
    if (isPortPier(x, z) || isMarinaPeninsula(x, z)) continue;
    const dW = waterClearance(x, z);
    const dU = urbanEdgeDist(x, z);
    if (dW < 14 || dU > 35) continue;
    if (blockInFootprint(x, z, 2.5)) continue;
    if (nearBridgeCorridor(x, z, 28, 115)) continue;
    if (z > 1050 && dW < 90 && rng() < 0.45) {
      placeYUp(kPalm, x, -0.29, z, rng() * Math.PI * 2, 0.85 + rng() * 0.35);
      counts.trees++;
    } else if (rng() < 0.20) {
      placeYUp(kCypress, x, -0.29, z, rng() * Math.PI * 2, 0.80 + rng() * 0.40);
      counts.trees++;
    } else {
      placeTree(M_MAPLE, x, -0.29, z, rng() * Math.PI * 2, 0.92 + rng() * 0.62);
    }
  }

  // 2. Dense Pacific Northwest Evergreen Spruce + Broadleaf Mountain Foothill Forests hugging the city edge!
  const groveCenters = [];
  for (let g = 0; g < 760; g++) {
    const ang = rng() * Math.PI * 2;
    const r = urbanRadius(ang) - 65 + Math.pow(rng(), 0.72) * 2350;
    const gx = Math.cos(ang) * r;
    const gz = Math.sin(ang) * r;
    if (Math.abs(gx) > 5400 || Math.abs(gz) > 5400) continue;
    if (waterClearance(gx, gz) < 24) continue;
    const gy = terrain.sampleHeight(gx, gz);
    if (gy < -0.5 || gy > 215) continue;
    if (terrain.sampleSlope(gx, gz) > 0.38) continue;
    groveCenters.push({
      x: gx, z: gz,
      rx: 75 + rng() * 155, rz: 55 + rng() * 120,
      rot: rng() * Math.PI,
      trees: 30 + Math.floor(rng() * 48)
    });
  }
  for (const gv of groveCenters) {
    const ca = Math.cos(gv.rot), sa = Math.sin(gv.rot);
    for (let k = 0; k < gv.trees && counts.trees < 16500; k++) {
      const a = rng() * Math.PI * 2;
      const rr = Math.sqrt(rng());
      const lx = Math.cos(a) * gv.rx * rr, lz = Math.sin(a) * gv.rz * rr;
      const tx = gv.x + lx * ca - lz * sa, tz = gv.z + lx * sa + lz * ca;
      if (Math.abs(tx) > 5600 || Math.abs(tz) > 5600) continue;
      if (waterClearance(tx, tz) < 20) continue;
      if (urbanEdgeDist(tx, tz) < 20 && blockInFootprint(tx, tz, 4)) continue;
      const ty = terrain.sampleHeight(tx, tz);
      if (ty < -0.4 || ty > 215) continue;
      if (terrain.sampleSlope(tx, tz) > 0.42) continue;
      // Blend tall evergreen Pacific Northwest Conifer Spruces (5.1K tris) with impostor-backed Maples!
      if (rng() < 0.35) {
        placeYUp(kSpruce, tx, ty - 0.55, tz, rng() * Math.PI * 2, 1.15 + rng() * 1.15);
        counts.trees++;
      } else {
        placeTree(M_MAPLE, tx, ty - 0.55, tz, rng() * Math.PI * 2, 1.40 + rng() * 1.55);
      }
    }
  }

  // =========================================================================
  // Stage 6: Emit 8K VT Mountain Basin, Water, and Regional 384m Ground/Quay Slabs!
  // =========================================================================
  const terrainMeshIdx = doc.meshes.length;
  const terrainBuilder = buildTerrainMeshFromField(terrain);
  doc.meshes.push({ name: "M_Metropolis_Terrain_512", primitives: [appendPrimitiveToGltf(doc, binCollector, terrainBuilder, matTerrainIdx)] });
  meshTris[terrainMeshIdx] = terrainBuilder.triCount;
  pushNode(terrainMeshIdx, [0, 0, 0]);

  const waterMeshIdx = doc.meshes.length;
  const waterBuilder = buildWaterMesh(48);
  doc.meshes.push({ name: "M_Metropolis_Water", primitives: [appendPrimitiveToGltf(doc, binCollector, waterBuilder, matWaterIdx)] });
  meshTris[waterMeshIdx] = waterBuilder.triCount;
  pushNode(waterMeshIdx, [0, 0, 0]);

  let districtMeshCount = 0, districtTris = 0;
  for (const [cellKey, matMap] of batchPool.cells.entries()) {
    const prims = [];
    let cTris = 0;
    for (const [matIdx, builder] of matMap.entries()) {
      if (builder.triCount === 0) continue;
      prims.push(appendPrimitiveToGltf(doc, binCollector, builder, matIdx));
      cTris += builder.triCount;
    }
    if (prims.length === 0) continue;
    const mIdx = doc.meshes.length;
    doc.meshes.push({ name: `M_GroundDistrict_${cellKey}`, primitives: prims });
    meshTris[mIdx] = cTris;
    pushNode(mIdx, [0, 0, 0]);
    districtMeshCount++;
    districtTris += cTris;
  }

  doc.scenes[0].nodes = nodes.map((_, i) => i);
  doc.buffers = [{ byteLength: binCollector.byteLength }];
  const glbBytes = buildGlbFromChunks(doc, binCollector.chunks, binCollector.byteLength);
  await writeFile(outGlbPath, glbBytes);

  const totalBuildings = counts.skyscrapers + counts.midrise + counts.houses + counts.landmarks;
  console.log(
    `[prepare:metropolis-v3] Stage 4-6 GLB built in ${((performance.now() - tStart) / 1000).toFixed(1)}s:\n` +
      `  Real Street Blocks: ${counts.blocks} (West 0°=${counts.westBlocks}, East +14°=${counts.eastBlocks})\n` +
      `  Real 3D Buildings:  ${totalBuildings.toLocaleString()} (${counts.skyscrapers} skyscrapers, ${counts.midrise} mid-rise, ${counts.houses} houses, ${counts.landmarks} landmarks/port/bridges)\n` +
      `  Traffic & Props:    ${counts.vehicles} real 3D vehicles, ${counts.props} streetlamps/signals/hedges, ${counts.trees.toLocaleString()} trees\n` +
      `  Ground/Quay Cells:  ${districtMeshCount} merged 384m cells (${districtTris.toLocaleString()} tris)\n` +
      `  Total glTF nodes:   ${nodes.length.toLocaleString()} | Instanced tris: ${totalInstancedTris.toLocaleString()} (${(totalInstancedTris / 1e8).toFixed(2)} 亿面)\n` +
      `  Raw GLB size:       ${(glbBytes.byteLength / 1048576).toFixed(1)} MiB`
  );

  // =========================================================================
  // Stage 7: Native EEngine Offline Cook (8K Hardware VT Mountains + Instanced Real 3D City!)
  // =========================================================================
  const tCook = performance.now();
  process.env.EENGINE_IMAGE_QUALITY = IMAGE_QUALITY;
  console.log(`[prepare:metropolis-v3] Stage 7: Cooking v3 Real-3D-Asset Metropolis (8K VT mountains, AVIF ${IMAGE_QUALITY} ship, spatialCellSize=256m)...`);
  await rm(cookOutDir, { recursive: true, force: true });
  await cookOfflineScene({
    input: outGlbPath,
    output: cookOutDir,
    workers: 4,
    prepareConcurrency: 4,
    cookThreads: 4,
    tiled: false,
    virtualMaterials: ["Mat_Metropolis_Terrain"],
    cookMode: "fixed",
    profile: "ship",
    layout: "locality",
    startupIndex: true,
    spatialCellSize: 384,
    assemblyBaseBytes: 1280 * 1024 * 1024,
    domainCapacityBytes: 1536 * 1024 * 1024,
    memoryLimit: 4096 * 1024 * 1024,
    assemblyMemoryBudget: 4096 * 1024 * 1024
  });

  console.log("[prepare:metropolis-v3] Stage 7B: Atomic publish with GC prune...");
  await publishScenePackage(cookOutDir, cookedDir, { prune: true });
  const cookSec = +((performance.now() - tCook) / 1000).toFixed(1);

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
  const emissiveMaterialIndices = [];
  for (let slot = 0; slot < liveMaterials.length; slot++) {
    const mat = doc.materials[liveMaterials[slot]];
    if (mat.alphaMode === "MASK") foliageMaterialIndices.push(slot);
    if (mat.emissiveTexture || (mat.emissiveFactor && mat.emissiveFactor.some((v) => v > 0.01))) {
      emissiveMaterialIndices.push(slot);
    }
  }

  const meshToModelIndices = new Map();
  const modelKeyToIndex = new Map();
  for (const proto of geometryCook.prototypes) {
    const key = JSON.stringify(proto.domains.map((d) => [d.asset, gltfToCookedMaterial.get(d.material), d.sourcePrimitive]));
    let modelIndex = modelKeyToIndex.get(key);
    if (modelIndex === undefined) { modelIndex = modelKeyToIndex.size; modelKeyToIndex.set(key, modelIndex); }
    if (!meshToModelIndices.has(proto.mesh)) meshToModelIndices.set(proto.mesh, []);
    meshToModelIndices.get(proto.mesh).push(modelIndex);
  }
  assert.equal(modelKeyToIndex.size, sceneProduct.models.length);

  await copyFile(join(baseCookedDir, "impostors-meta.json"), join(cookedDir, "impostors-meta.json"));
  await copyFile(join(baseCookedDir, "impostors-atlas.bin.gz"), join(cookedDir, "impostors-atlas.bin.gz"));
  const baseMeta = JSON.parse(await readFile(join(baseCookedDir, "emerald-square-meta.json"), "utf8"));
  const baseImpostorBinding = Object.values(baseMeta.impostorByModel)[0];
  const impostorByModel = {};
  for (const mIdx of meshToModelIndices.get(M_MAPLE.idx) ?? []) {
    impostorByModel[String(mIdx)] = baseImpostorBinding;
  }

  const disk = await scanDisk(cookedDir);
  const kindBytes = {};
  for (const row of verifiedRelease.rows) kindBytes[row.kind] = (kindBytes[row.kind] ?? 0) + row.bytes;

  const metaOut = {
    schema: "eengine-emerald-metropolis-meta-v3",
    releaseId: verifiedRelease.root.releaseId,
    imageQuality: IMAGE_QUALITY,
    foliageMaterialIndices,
    emissiveMaterialIndices,
    impostorByModel,
    stats: {
      gridNominal: "v3-real-3d-dual-grid",
      citySpanMeters: 3800,
      terrainSpanMeters: TERRAIN_SPAN,
      placedBlocks: counts.blocks,
      westBankBlocks: counts.westBlocks,
      eastBankBlocks: counts.eastBlocks,
      zones: counts,
      buildings: totalBuildings,
      trees: counts.trees,
      forestTrees: groveCenters.length,
      quaySegments: districtMeshCount,
      bridges: BRIDGES.length,
      buses: counts.vehicles,
      uniqueMeshes: doc.meshes.length,
      totalNodes: nodes.length,
      cookedModels: sceneProduct.models.length,
      cookedCells: sceneProduct.cellCount,
      cookedPlacements: sceneProduct.placements,
      cookedImages: sceneProduct.images.length,
      instancedTriangles: totalInstancedTris,
      cookSeconds: cookSec,
      diskTotalBytes: disk.totalBytes,
      startupIndexBytes: verifiedRelease.root.startup.bytes,
      instanceBytes: kindBytes.instance ?? 0,
      geometryBytes: kindBytes.geometry ?? 0,
      imageBytes: kindBytes.image ?? 0,
      meshSdfBytes: kindBytes["mesh-sdf"] ?? 0
    }
  };
  await writeFile(join(cookedDir, "emerald-metropolis-meta.json"), JSON.stringify(metaOut, null, 2));

  await rm(outGlbPath, { force: true });
  await rm(cookOutDir, { recursive: true, force: true });

  const finalDisk = await scanDisk(cookedDir);
  console.log(
    `\n[prepare:metropolis-v3] COMPLETE in ${((performance.now() - tStart) / 1000).toFixed(1)}s (cook=${cookSec}s)!\n` +
      `  Published dir:    ${cookedDir}\n` +
      `  Disk total:       ${(finalDisk.totalBytes / 1048576).toFixed(2)} MiB (${finalDisk.totalFiles} files)\n` +
      `  Cooked cells:     ${sceneProduct.cellCount} (256m) | Placements: ${sceneProduct.placements.toLocaleString()} | Models: ${sceneProduct.models.length}\n` +
      `  Breakdown:        image=${((kindBytes.image ?? 0) / 1048576).toFixed(2)} MiB (incl. 8K VT), geo=${((kindBytes.geometry ?? 0) / 1048576).toFixed(2)} MiB, sdf=${((kindBytes["mesh-sdf"] ?? 0) / 1048576).toFixed(2)} MiB, instances=${((kindBytes.instance ?? 0) / 1048576).toFixed(2)} MiB, startup=${(verifiedRelease.root.startup.bytes / 1048576).toFixed(2)} MiB\n` +
      `  Instanced tris:   ${(totalInstancedTris / 1e6).toFixed(1)}M (${(totalInstancedTris / 1e8).toFixed(2)} 亿面)`
  );
}

main().catch((err) => {
  console.error("[prepare:metropolis-v3] FAILED:", err);
  process.exitCode = 1;
});
