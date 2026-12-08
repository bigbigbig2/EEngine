/**
 * EEngine Foliage Lab · Standalone 100% 3D-Matched High-Res Octahedral Impostor Baker (FL-01)
 *
 * Bakes all 18 Foliage Lab botanical species on Headless Chrome WebGPU at
 * 8x8 @ 256px (2048x2048 atlas, 2x2 SSAA = 4096x4096, 64-ray volumetric canopy AO,
 * 16^3 volumetric CanopyVolume, 8 BC7-aligned mips) using the EXACT SAME foliage
 * texture preparation (`liftDarkFoliageRgba` meanLuma<66->76, zero green/yellow tint bias)
 * and botanical SSS parameters (`translucency_color=[0.85,1.00,0.26], weight=0.58, power=4.5,
 * thickness=0.22`) as the 3D meshes in `foliage-lab`, eliminating the 2.08x brightness/hue
 * mismatch with Emerald Metropolis's legacy atlas.
 *
 * Also patches `.local/assets/foliage-lab-cooked/foliage-lab-meta.json` in place so:
 *   1. All 18 species (including `ES_Prop_Hedge`) have matched `boundsSphere` & layer indices.
 *   2. Museum Left 3D twins (`*__3d`) bind `disableImpostorSwitch: true` so they retain
 *      identical 16^3 Volumetric Canopy AO + 26% Crown Normal Transfer while always rendering
 *      100% real 3D geometry & 3D VSM shadows.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { decodePngAlphaMask, optimizeFoliageCards } from "../../../engine/tools/foliage-cutout-optimizer.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "../../..");
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");

const METRO_GOV_DIR = join(root, ".local/assets/.cook-metropolis-v9/governed");
const WORK_DIR = join(root, ".local/assets/.cook-foliage-lab-v1");
const PREP_TEX = join(WORK_DIR, "prepared-textures");
const OUT_DIR = join(root, ".local/assets/foliage-lab-cooked");

// Preserve exact layer order 0..16 from existing foliage-lab tiers, plus 17: ES_Prop_Hedge!
const ORDERED_IMPOSTOR_SPECIES = [
  "Tree_PineFull",         // 0
  "ES_Tree_Linden",        // 1
  "Tree_BirchReal",        // 2
  "Tree_OakWide",          // 3
  "Tree_AshReal",          // 4
  "Tree_BroadleafGame",    // 5
  "ES_Tree_RedMaple",      // 6
  "ES_Tree_JapaneseMaple", // 7
  "ES_Tree_WhiteOak",      // 8
  "Tree_Cypress",          // 9
  "Plant_ForestFern05",    // 10
  "Bush_Fern02",           // 11
  "ES_Prop_Azalea",        // 12
  "Plant_ForestFern04",    // 13
  "Tree_UrbanLush",        // 14
  "Tree_Palm",             // 15
  "Tree_TwinPalm",         // 16
  "ES_Prop_Hedge",         // 17
];

// Shared single-source botanical SSS optics (identical to foliage-lab/main.ts!)
export const FOLIAGE_LAB_SSS_OPTICS = Object.freeze({
  translucencyColor: [0.85, 1.00, 0.26],
  translucencyWeight: 0.58,
  subsurfacePower: 4.5,
  subsurfaceThickness: 0.22,
});

const GRID_SIZE = 8;
const CELL_SIZE = 256; // 8x8 @ 256px = 2048x2048 (4x more pixels/angle than 128px, power-of-two cellSize, 8 BC7-aligned mips 2048->16!)

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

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
}

// Identical texture governance helpers to examples/modules/foliage-lab/prepare.mjs!
function bleedRgbaOverAlpha(rgba, w, h, passes = 6) {
  let cur = new Uint8Array(rgba);
  let nxt = new Uint8Array(rgba);
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
  for (let p = 0; p < passes; p++) {
    nxt.set(cur);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (cur[idx + 3] >= 16) continue;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (const [dx, dy] of dirs) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const ni = (ny * w + nx) * 4;
          if (cur[ni + 3] >= 16) {
            sr += cur[ni]; sg += cur[ni + 1]; sb += cur[ni + 2]; cnt++;
          }
        }
        if (cnt > 0) {
          nxt[idx] = Math.round(sr / cnt);
          nxt[idx + 1] = Math.round(sg / cnt);
          nxt[idx + 2] = Math.round(sb / cnt);
        }
      }
    }
    [cur, nxt] = [nxt, cur];
  }
  return cur;
}

function liftDarkFoliageRgba(rgba) {
  let sumLuma = 0, opaquePx = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] >= 128) {
      sumLuma += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
      opaquePx++;
    }
  }
  const meanLuma = opaquePx > 0 ? sumLuma / opaquePx : 128;
  // Exact 1:1 match with foliage-lab 3D meshes (meanLuma < 66 -> 76, zero yellow/green shift!)
  if (meanLuma >= 66 || opaquePx < 64) return rgba;
  const gain = Math.min(1.65, 76 / Math.max(meanLuma, 16));
  const out = new Uint8Array(rgba);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = Math.min(242, Math.round(out[i] * gain));
    out[i + 1] = Math.min(246, Math.round(out[i + 1] * gain));
    out[i + 2] = Math.min(235, Math.round(out[i + 2] * gain));
  }
  return out;
}

function readGlbJson(glbBuf) {
  assert.equal(glbBuf.readUInt32LE(0), 0x46546c67, "Invalid GLB magic");
  const jsonLen = glbBuf.readUInt32LE(12);
  return JSON.parse(glbBuf.subarray(20, 20 + jsonLen).toString("utf8"));
}

async function main() {
  const t0 = performance.now();
  await Promise.all([mkdir(PREP_TEX, { recursive: true }), mkdir(OUT_DIR, { recursive: true })]);

  const manifest = JSON.parse(await readFile(join(METRO_GOV_DIR, "governed-manifest.json"), "utf8"));
  const protoBuf = await readFile(join(METRO_GOV_DIR, "prototypes.bin"));

  const neededMatIndices = new Set();
  for (const name of ORDERED_IMPOSTOR_SPECIES) {
    const proto = manifest.prototypes[name];
    assert.ok(proto, `Missing prototype ${name}`);
    for (const pr of proto.primitives) neededMatIndices.add(pr.mat);
  }

  const TIER_MAX_DIM = { T0: 1024, T1: 512, T2: 512, T3: 256 };
  const preparedFiles = new Map();
  const savePreparedPng = async (pngBuf, width, height, hasAlpha) => {
    const h = sha256(pngBuf).slice(0, 20);
    const fn = `${h}.png`;
    if (!preparedFiles.has(fn)) {
      const p = join(PREP_TEX, fn);
      if (!existsSync(p)) await writeFile(p, pngBuf);
      preparedFiles.set(fn, { file: fn, hash: h, width, height, hasAlpha, buf: pngBuf });
    }
    return preparedFiles.get(fn);
  };

  const imgCache = new Map();
  const loadPreparedSingle = async (imgKey, tier, mode = "rgb") => {
    const info = manifest.images[imgKey];
    if (!info) return null;
    const maxDim = info.isPalette ? info.width : (TIER_MAX_DIM[tier] ?? 512);
    const cacheKey = `${imgKey}:${maxDim}:${mode}`;
    if (imgCache.has(cacheKey)) return imgCache.get(cacheKey);
    const srcPath = join(METRO_GOV_DIR, "raw-images", info.file);
    let pipe = sharp(srcPath);
    const meta = await pipe.metadata();
    let w = meta.width || info.width || 512;
    let h = meta.height || info.height || 512;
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
      let minA = 255;
      for (let i = 3; i < data.length; i += 4) if (data[i] < minA) minA = data[i];
      hasAlpha = minA < 250;
      const lifted = mode === "rgba_foliage" && hasAlpha ? liftDarkFoliageRgba(data) : data;
      const finalRaw = hasAlpha ? bleedRgbaOverAlpha(lifted, w, h, 6) : lifted;
      pngBuf = await sharp(Buffer.from(finalRaw.buffer, finalRaw.byteOffset, finalRaw.byteLength), {
        raw: { width: w, height: h, channels: 4 },
      }).png({ compressionLevel: 6 }).toBuffer();
    } else {
      const { data, info: ri } = await pipe.removeAlpha().raw().toBuffer({ resolveWithObject: true });
      w = ri.width; h = ri.height;
      pngBuf = await sharp(data, { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
    }
    const rec = await savePreparedPng(pngBuf, w, h, hasAlpha);
    imgCache.set(cacheKey, rec);
    return rec;
  };

  const matPrepared = new Map();
  for (const mi of neededMatIndices) {
    const m = manifest.materials[mi];
    let bcRec = null;
    let effectiveAlphaMode = m.alphaMode;
    if (m.baseColorTex && m.alphaTex && m.baseColorTex !== m.alphaTex) {
      const maxDim = TIER_MAX_DIM[m.tier] ?? 512;
      const bInfo = manifest.images[m.baseColorTex];
      const aInfo = manifest.images[m.alphaTex];
      const sz = Math.min(maxDim, Math.max(bInfo?.width ?? 512, bInfo?.height ?? 512));
      const { data: rgb } = await sharp(join(METRO_GOV_DIR, "raw-images", bInfo.file))
        .resize(sz, sz, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const { data: alp } = await sharp(join(METRO_GOV_DIR, "raw-images", aInfo.file))
        .resize(sz, sz, { fit: "fill" }).grayscale().raw().toBuffer({ resolveWithObject: true });
      const rgba = new Uint8Array(sz * sz * 4);
      for (let i = 0; i < sz * sz; i++) {
        rgba[i * 4] = rgb[i * 3];
        rgba[i * 4 + 1] = rgb[i * 3 + 1];
        rgba[i * 4 + 2] = rgb[i * 3 + 2];
        rgba[i * 4 + 3] = alp[i];
      }
      const lifted = m.isFoliage ? liftDarkFoliageRgba(rgba) : rgba;
      const bled = bleedRgbaOverAlpha(lifted, sz, sz, 6);
      const pngBuf = await sharp(Buffer.from(bled.buffer, bled.byteOffset, bled.byteLength), {
        raw: { width: sz, height: sz, channels: 4 },
      }).png({ compressionLevel: 6 }).toBuffer();
      bcRec = await savePreparedPng(pngBuf, sz, sz, true);
      effectiveAlphaMode = "MASK";
    } else if (m.baseColorTex) {
      const mode = m.alphaMode === "MASK" ? (m.isFoliage ? "rgba_foliage" : "rgba_bleed") : "rgb";
      bcRec = await loadPreparedSingle(m.baseColorTex, m.tier, mode);
      if (effectiveAlphaMode === "MASK" && !bcRec.hasAlpha) effectiveAlphaMode = "OPAQUE";
    }
    const norTier = m.tier === "T0" ? "T1" : "T2";
    const norRec = m.normalTex ? await loadPreparedSingle(m.normalTex, norTier, "rgb") : null;
    matPrepared.set(mi, {
      ...m,
      bcRec,
      norRec,
      effectiveAlphaMode,
      effectiveFoliage: effectiveAlphaMode === "MASK" || m.isFoliage,
    });
  }

  // Exact same R1 cutout optimization as foliage-lab/prepare.mjs!
  const optimizedProtoPrims = new Map();
  for (const name of ORDERED_IMPOSTOR_SPECIES) {
    const proto = manifest.prototypes[name];
    if (!proto?.isTree) continue;
    for (let pi = 0; pi < proto.primitives.length; pi++) {
      const pr = proto.primitives[pi];
      const mp = matPrepared.get(pr.mat);
      if (!mp?.effectiveFoliage || !mp.bcRec?.hasAlpha) continue;
      const pos = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.posOff, pr.posBytes / 4);
      const norm = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.normOff, pr.normBytes / 4);
      const uv = new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.uvOff, pr.uvBytes / 4);
      const idx = new Uint32Array(protoBuf.buffer, protoBuf.byteOffset + pr.idxOff, pr.idxBytes / 4);
      const vc = pos.length / 3;
      const par = new Int32Array(vc);
      for (let i = 0; i < vc; i++) par[i] = i;
      const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
      for (let i = 0; i < idx.length; i += 3) {
        const a = find(idx[i]), b = find(idx[i + 1]), c = find(idx[i + 2]);
        if (a !== b) par[b] = a;
        if (a !== c) par[c] = a;
      }
      const roots = new Set();
      for (let i = 0; i < vc; i++) roots.add(find(i));
      const avgTris = pr.tris / Math.max(1, roots.size);
      if (roots.size < 24 || avgTris > 6.0) continue;
      try {
        const res = optimizeFoliageCards(
          { pos, norm, uv, idx },
          {
            maxCards: Math.min(4800, roots.size),
            curved: false,
            alphaMask: decodePngAlphaMask(mp.bcRec.buf),
            alphaCutoff: mp.alphaCutoff ?? 0.30,
            padTexels: 2,
            targetCoverage: 1.16,
            minCardScale: 1.0,
            maxCardScale: 1.38,
          }
        );
        if (res.stats.outputTriangles >= 12 && res.stats.outputTriangles <= pr.tris) {
          optimizedProtoPrims.set(`${name}:${pi}`, res.mesh);
        }
      } catch {}
    }
  }

  console.log(
    `[foliage-lab baker] Baking ${ORDERED_IMPOSTOR_SPECIES.length} 3D-matched species ` +
    `(${GRID_SIZE}x${GRID_SIZE} @ ${CELL_SIZE}px, 2x2 SSAA, 64-ray AO + 16^3 volume)...`
  );

  const { createServer } = await import(
    pathToFileURL(resolve(root, "validation/node_modules/vite/dist/node/index.js")).href
  );
  const { chromium } = await import(
    pathToFileURL(resolve(root, "validation/node_modules/playwright-core/index.mjs")).href
  );

  const atlasSize = GRID_SIZE * CELL_SIZE;
  const planeBytes = atlasSize * atlasSize * 4;
  const canopyVolumeBytes = 16 * 16 * 16 * 2;
  const expectedUploadBytes = planeBytes * 4 + canopyVolumeBytes;
  const layerBuffers = new Array(ORDERED_IMPOSTOR_SPECIES.length);
  const layerMetas = new Array(ORDERED_IMPOSTOR_SPECIES.length);

  const bakerGeom = new BinaryCollector();
  const bakerMaterials = {};
  const impostorSpecs = ORDERED_IMPOSTOR_SPECIES.map((name, layerIndex) => {
    const proto = manifest.prototypes[name];
    let alphaCutoff = 0.32;
    const submeshes = proto.primitives.map((pr, pi) => {
      const opt = optimizedProtoPrims.get(`${name}:${pi}`);
      const pos = opt ? opt.pos : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.posOff, pr.posBytes / 4);
      const norm = opt ? opt.norm : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.normOff, pr.normBytes / 4);
      const uv = opt ? opt.uv : new Float32Array(protoBuf.buffer, protoBuf.byteOffset + pr.uvOff, pr.uvBytes / 4);
      const idx = opt ? opt.idx : new Uint32Array(protoBuf.buffer, protoBuf.byteOffset + pr.idxOff, pr.idxBytes / 4);
      const mp = matPrepared.get(pr.mat);
      const mKey = `m_${pr.mat}`;
      if (!bakerMaterials[mKey]) {
        bakerMaterials[mKey] = {
          albedoFile: mp.bcRec ? mp.bcRec.file : null,
          normalFile: mp.norRec ? mp.norRec.file : null,
          baseColorFactor: mp.bcRec
            ? [mp.baseColorFactor[0], mp.baseColorFactor[1], mp.baseColorFactor[2], 1.0]
            : mp.baseColorFactor,
          roughnessFactor: mp.roughnessFactor,
          isFoliage: mp.effectiveAlphaMode === "MASK",
          alphaCutoff: mp.alphaCutoff ?? 0.32,
          doubleSided: mp.doubleSided ?? true,
        };
      }
      if (mp.effectiveAlphaMode === "MASK") alphaCutoff = mp.alphaCutoff ?? 0.32;
      const pS = bakerGeom.append(pos, 4);
      const nS = bakerGeom.append(norm, 4);
      const uS = bakerGeom.append(uv, 4);
      const iS = bakerGeom.append(idx, 4);
      return {
        name: `${name}_${pi}`,
        material: mKey,
        posOff: pS.offset, posBytes: pS.bytes,
        normOff: nS.offset, normBytes: nS.bytes,
        uvOff: uS.offset, uvBytes: uS.bytes,
        idxOff: iS.offset, idxBytes: iS.bytes,
      };
    });
    return { layerIndex, name, alphaCutoff, submeshes };
  });

  const bakerJobSpec = {
    gridSize: GRID_SIZE,
    cellSize: CELL_SIZE,
    sss: FOLIAGE_LAB_SSS_OPTICS,
    materials: bakerMaterials,
    impostors: impostorSpecs,
  };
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
  const [spec, geomBuf] = await Promise.all([
    fetch("/__bake-spec.json").then((r) => r.json()),
    fetch("/__src-pack/geometries.bin").then((r) => r.arrayBuffer())
  ]);

  const BATCH_SIZE = 4;
  for (let batchStart = 0; batchStart < spec.impostors.length; batchStart += BATCH_SIZE) {
    const batch = spec.impostors.slice(batchStart, batchStart + BATCH_SIZE);
    const renderer = new Renderer({
      enableVsm: false,
      enablePhysicalEnvironment: false,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    await renderer.initialize({ context });
    renderer.resize(256, 256);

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
        mat.alpha_cutoff = info.alphaCutoff ?? 0.32;
        mat.draw_side = DrawSide.Double;
        mat.translucency_color.set(
          spec.sss.translucencyColor[0],
          spec.sss.translucencyColor[1],
          spec.sss.translucencyColor[2],
          1
        );
        mat.translucency_weight = spec.sss.translucencyWeight;
        mat.subsurface_power = spec.sss.subsurfacePower;
        mat.subsurface_thickness = spec.sss.subsurfaceThickness;
      } else {
        mat.draw_side = info.doubleSided ? DrawSide.Double : DrawSide.Front;
      }
      matCache.set(mKey, mat);
      return mat;
    };

    for (const item of batch) {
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
        const geom = new Geometry(builder.toSourceGeometry({ sourceId: "foliage-lab-bake:" + sub.name }));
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
  }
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
    name: "foliage-lab-impostor-baker",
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
            layerBuffers[idx] = body;
            layerMetas[idx] = meta;
            console.log(`    [baked ${idx + 1}/${ORDERED_IMPOSTOR_SPECIES.length}] ${meta.name} (R=${meta.radius.toFixed(2)}m)`);
            res.statusCode = 200; res.end("ok");
          });
          return;
        }
        next();
      });
    },
  };

  const viteServer = await createServer({
    root: bakerDir,
    configFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, fs: { allow: [root] } },
    plugins: [bakePlugin],
  });
  await viteServer.listen();
  const addr = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    ignoreDefaultArgs: [
      "--enable-unsafe-swiftshader",
      "--no-sandbox",
      "--unsafely-disable-devtools-self-xss-warnings",
    ],
  });

  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 320 } });
    page.on("pageerror", (err) => console.error("[baker pageerror]", err));
    page.on("console", (m) => { if (m.type() === "error") console.error("[baker console.error]", m.text()); });
    await page.goto(`${baseUrl}/baker.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForFunction(() => typeof window.__runOfflineImpostorBake === "function", null, { timeout: 60000 });
    const count = await page.evaluate(() => window.__runOfflineImpostorBake());
    assert.equal(count, ORDERED_IMPOSTOR_SPECIES.length);
    await page.close();
  } finally {
    await browser.close();
    await viteServer.close();
  }

  // Pack all 18 layers into impostors-atlas.bin.gz + impostors-meta.json
  const binCol = new BinaryCollector();
  const finalLayers = layerMetas.map((lm, i) => {
    const buf = layerBuffers[i];
    assert.ok(buf, `Missing baked buffer for layer ${i}`);
    const albS = binCol.append(buf.subarray(0, planeBytes), 4);
    const ndS = binCol.append(buf.subarray(planeBytes, planeBytes * 2), 4);
    const ormS = binCol.append(buf.subarray(planeBytes * 2, planeBytes * 3), 4);
    const visS = binCol.append(buf.subarray(planeBytes * 3, planeBytes * 4), 4);
    const volS = binCol.append(buf.subarray(planeBytes * 4, planeBytes * 4 + canopyVolumeBytes), 4);
    return {
      layerIndex: lm.layerIndex,
      name: lm.name,
      center: lm.center,
      radius: lm.radius,
      alphaCutoff: lm.alphaCutoff,
      subsurfaceColor: lm.subsurfaceColor,
      subsurfaceWeight: lm.subsurfaceWeight,
      subsurfacePower: lm.subsurfacePower,
      subsurfaceThickness: lm.subsurfaceThickness,
      depthScale: lm.depthScale,
      albedoOffset: albS.offset,
      normalDepthOffset: ndS.offset,
      ormSssOffset: ormS.offset,
      canopyVisOffset: visS.offset,
      canopyVolumeOffset: volS.offset,
      canopyVolumeBytes: volS.bytes,
      planeBytes,
    };
  });

  const rawAtlas = Buffer.concat(binCol.chunks);
  const gzAtlas = gzipSync(rawAtlas, { level: 4 });
  const bakedMeta = {
    schema: "eengine-octahedral-impostor-atlas-v2",
    gridSize: GRID_SIZE,
    cellSize: CELL_SIZE,
    atlasSize,
    rawBytes: rawAtlas.byteLength,
    gzipBytes: gzAtlas.byteLength,
    layers: finalLayers,
  };
  await Promise.all([
    atomicWrite(join(OUT_DIR, "impostors-atlas.bin.gz"), gzAtlas),
    atomicWrite(join(OUT_DIR, "impostors-meta.json"), JSON.stringify(bakedMeta, null, 2)),
  ]);
  console.log(
    `[foliage-lab baker] Wrote matched ${GRID_SIZE}x${GRID_SIZE}@${CELL_SIZE}px atlas ` +
    `(${(gzAtlas.byteLength / 1048576).toFixed(1)} MiB gz, ${finalLayers.length} species) ` +
    `in ${((performance.now() - t0) / 1000).toFixed(1)}s`
  );

  // Patch existing foliage-lab-meta.json cleanly so Museum Left 3D twins (*__3d) ALSO receive
  // 16^3 Volumetric Canopy AO + Crown Normal Transfer via disableImpostorSwitch: true, and
  // all 18 species use the updated boundsSphere & layer indices!
  const labMetaPath = join(OUT_DIR, "foliage-lab-meta.json");
  const baseGlbPath = join(WORK_DIR, "sub-glbs/base_10k.glb");
  const baseCookPath = join(WORK_DIR, "sub-releases/base_10k/geometry-cook.json");
  if (existsSync(labMetaPath) && existsSync(baseGlbPath) && existsSync(baseCookPath)) {
    const labMeta = JSON.parse(await readFile(labMetaPath, "utf8"));
    const baseDoc = readGlbJson(await readFile(baseGlbPath));
    const baseCook = JSON.parse(await readFile(baseCookPath, "utf8"));
    const layerByName = new Map(finalLayers.map((l) => [l.name, l]));

    const liveGltfMats = [...new Set(baseCook.prototypes.flatMap((p) => p.domains.map((d) => d.material)))].sort((a, b) => a - b);
    const gltfToLocalMat = new Map(liveGltfMats.map((gi, slot) => [gi, slot]));
    const localMeshToModels = new Map();
    const modelKeyToIdx = new Map();
    for (const proto of baseCook.prototypes) {
      const key = JSON.stringify(proto.domains.map((d) => [d.asset, gltfToLocalMat.get(d.material), d.sourcePrimitive]));
      let mIdx = modelKeyToIdx.get(key);
      if (mIdx === undefined) {
        mIdx = modelKeyToIdx.size;
        modelKeyToIdx.set(key, mIdx);
      }
      if (!localMeshToModels.has(proto.mesh)) localMeshToModels.set(proto.mesh, []);
      if (!localMeshToModels.get(proto.mesh).includes(mIdx)) localMeshToModels.get(proto.mesh).push(mIdx);
    }

    // Build updated base_10k impostorByModel (modelBase = 0 in EVERY tier 10k/35k/75k/100k!)
    const baseImpostorPatch = {};
    let museum3dBound = 0;
    let museumImpBound = 0;
    for (let meshIdx = 0; meshIdx < baseDoc.meshes.length; meshIdx++) {
      const mName = baseDoc.meshes[meshIdx].name ?? "";
      let protoName = mName;
      let role = "normal";
      if (mName.endsWith("__3d")) {
        protoName = mName.slice(0, -4);
        role = "3d";
      } else if (mName.endsWith("__imp")) {
        protoName = mName.slice(0, -5);
        role = "imp";
      }
      const layer = layerByName.get(protoName);
      if (!layer) continue;
      const localModels = localMeshToModels.get(meshIdx) ?? [];
      const boundsSphere = [layer.center[0], layer.center[1], layer.center[2], layer.radius];
      for (let i = 0; i < localModels.length; i++) {
        baseImpostorPatch[String(localModels[i])] = {
          layer: layer.layerIndex,
          boundsSphere,
          ...(i > 0 ? { follower: true } : {}),
          ...(role === "imp" ? { forceImpostor: true } : {}),
          ...(role === "3d" ? { disableImpostorSwitch: true } : {}),
        };
        if (role === "3d") museum3dBound++;
        if (role === "imp") museumImpBound++;
      }
    }

    for (const tier of Object.values(labMeta.tiers)) {
      const updated = { ...tier.impostorByModel };
      // Refresh boundsSphere on ring models too, and merge base_10k patch (including __3d & ES_Prop_Hedge)
      for (const [k, v] of Object.entries(updated)) {
        const layer = finalLayers[v.layer];
        if (layer) {
          updated[k] = { ...v, boundsSphere: [layer.center[0], layer.center[1], layer.center[2], layer.radius] };
        }
      }
      Object.assign(updated, baseImpostorPatch);
      tier.impostorByModel = updated;
    }
    labMeta.impostorSpeciesCount = finalLayers.length;
    labMeta.speciesCatalog = labMeta.speciesCatalog.map((entry) => {
      const layer = layerByName.get(entry.name);
      return {
        ...entry,
        hasImpostor: Boolean(layer),
        impostorLayer: layer ? layer.layerIndex : null,
      };
    });
    await atomicWrite(labMetaPath, JSON.stringify(labMeta, null, 2));
    console.log(
      `[foliage-lab baker] Patched foliage-lab-meta.json across all 4 tiers ` +
      `(museum3dWithCanopyAO=${museum3dBound}, museumForcedImp=${museumImpBound}, species=${finalLayers.length})`
    );
  }
}

main().catch((err) => {
  console.error("[foliage-lab baker] Failed:", err);
  process.exitCode = 1;
});
