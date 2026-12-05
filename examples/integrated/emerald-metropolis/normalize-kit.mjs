/**
 * Reusable glTF 2.0 Real-City Asset Normalizer for EEngine.
 *
 * Loads visually-vetted CC-BY/CC0 `.glb` architectural models (e.g. from allenai/objaverse),
 * bakes full scene-graph transforms (handling negative-determinant mirrored wings properly!),
 * converts legacy KHR_materials_pbrSpecularGlossiness to standard pbrMetallicRoughness,
 * merges primitives by material into ONE clean instanced multi-primitive mesh, grounds bottom-center
 * at (0, 0, 0) in exact real-world meters, and downscales oversized embedded textures cleanly.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let _meshoptPromise = null;
async function getMeshoptSimplifier() {
  if (!_meshoptPromise) {
    _meshoptPromise = (async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const enginePkg = resolve(here, "../../../engine/package.json");
      const mod = createRequire(enginePkg)("meshoptimizer");
      await mod.MeshoptSimplifier.ready;
      return mod.MeshoptSimplifier;
    })();
  }
  return _meshoptPromise;
}

export function parseGlb(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) {
    throw new Error("Invalid GLB magic header");
  }
  const jLen = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.subarray(20, 20 + jLen).toString("utf8"));
  let bin = Buffer.alloc(0);
  const binOff = 20 + jLen;
  if (binOff + 8 <= buf.length && buf.readUInt32LE(binOff + 4) === 0x004e4942) {
    const bLen = buf.readUInt32LE(binOff);
    bin = buf.subarray(binOff + 8, binOff + 8 + bLen);
  }
  return { doc, bin };
}

function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Mul(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1
  ];
}

function mat3NormalMatrix(m) {
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) < 1e-12) return { nm: [1, 0, 0, 0, 1, 0, 0, 0, 1], det: 1 };
  const inv = 1 / det;
  // Transpose of inverse = cofactor matrix * (1/det) stored row-major for quick vec mul
  return {
    nm: [c00 * inv, c01 * inv, c02 * inv, c10 * inv, c11 * inv, c12 * inv, c20 * inv, c21 * inv, c22 * inv],
    det
  };
}

const COMP_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function readAccessor(doc, bin, accIdx) {
  const acc = doc.accessors[accIdx];
  const nComp = TYPE_COMPS[acc.type];
  const compType = acc.componentType;
  const elemBytes = COMP_BYTES[compType];
  const out = new Float32Array(acc.count * nComp);
  if (acc.bufferView === undefined) return out;
  const bv = doc.bufferViews[acc.bufferView];
  const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? nComp * elemBytes;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const norm = Boolean(acc.normalized);

  for (let i = 0; i < acc.count; i++) {
    const rowOff = baseOff + i * stride;
    for (let c = 0; c < nComp; c++) {
      const o = rowOff + c * elemBytes;
      let v = 0;
      if (compType === 5126) v = dv.getFloat32(o, true);
      else if (compType === 5125) v = dv.getUint32(o, true);
      else if (compType === 5123) v = norm ? dv.getUint16(o, true) / 65535 : dv.getUint16(o, true);
      else if (compType === 5122) v = norm ? Math.max(-1, dv.getInt16(o, true) / 32767) : dv.getInt16(o, true);
      else if (compType === 5121) v = norm ? dv.getUint8(o) / 255 : dv.getUint8(o);
      else if (compType === 5120) v = norm ? Math.max(-1, dv.getInt8(o) / 127) : dv.getInt8(o);
      out[i * nComp + c] = v;
    }
  }
  return out;
}

function readIndices(doc, bin, accIdx) {
  const acc = doc.accessors[accIdx];
  const compType = acc.componentType;
  const elemBytes = COMP_BYTES[compType];
  const out = new Uint32Array(acc.count);
  const bv = doc.bufferViews[acc.bufferView];
  const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? elemBytes;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  for (let i = 0; i < acc.count; i++) {
    const o = baseOff + i * stride;
    if (compType === 5125) out[i] = dv.getUint32(o, true);
    else if (compType === 5123) out[i] = dv.getUint16(o, true);
    else if (compType === 5121) out[i] = dv.getUint8(o);
  }
  return out;
}

async function extractImageBuffer(doc, bin, imgIdx, baseDir = null) {
  const img = doc.images?.[imgIdx];
  if (!img) return null;
  if (img.bufferView !== undefined) {
    const bv = doc.bufferViews[img.bufferView];
    const off = bv.byteOffset ?? 0;
    return { buf: bin.subarray(off, off + bv.byteLength), mimeType: img.mimeType ?? "image/png" };
  }
  if (img.uri && img.uri.startsWith("data:")) {
    const comma = img.uri.indexOf(",");
    const mime = img.uri.slice(5, img.uri.indexOf(";")) || "image/png";
    return { buf: Buffer.from(img.uri.slice(comma + 1), "base64"), mimeType: mime };
  }
  if (img.uri && baseDir) {
    const p = resolve(baseDir, decodeURIComponent(img.uri));
    if (existsSync(p)) return { buf: await readFile(p), mimeType: img.mimeType ?? "image/png" };
  }
  return null;
}

/**
 * Extracts, normalizes, and merges a GLB/glTF into a clean single-mesh asset object ready to embed into any target glTF:
 *  {
 *    id, widthM, heightM, depthM, tris,
 *    materials: [{ name, pbrMetallicRoughness, normalTexture?, alphaMode, alphaCutoff?, doubleSided }],
 *    textures: [{ key, pngBuf, wrapS, wrapT }],
 *    primitives: [{ matLocalIdx, positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array }]
 *  }
 */
export async function extractNormalizedGlbAsset(sharp, glbPath, opts = {}) {
  const {
    id = "asset",
    targetHeightM = null,
    targetMaxHorizM = null,
    maxBaseTexSize = 1024,
    maxAuxTexSize = 512,
    dropMrMaps = false,
    dropNormalMaps = false,
    maxMaterials = 0,
    weldVertices = true,
    maxTris = 0,
    convertBlendToOpaqueGlass = true,
    convertBlendToMask = false,
    autoAlignLongAxisToZ = false,
    materialTweak = null,
    nodeFilter = null
  } = opts;

  const baseDir = dirname(glbPath);
  let doc, bin;
  if (glbPath.toLowerCase().endsWith(".gltf")) {
    doc = JSON.parse(await readFile(glbPath, "utf8"));
    const b0 = doc.buffers?.[0];
    if (b0?.uri) {
      bin = b0.uri.startsWith("data:")
        ? Buffer.from(b0.uri.slice(b0.uri.indexOf(",") + 1), "base64")
        : await readFile(resolve(baseDir, decodeURIComponent(b0.uri)));
    } else {
      bin = Buffer.alloc(0);
    }
  } else {
    const rawBuf = await readFile(glbPath);
    ({ doc, bin } = parseGlb(rawBuf));
  }
  const nodes = doc.nodes ?? [];
  const meshes = doc.meshes ?? [];
  const sceneIdx = doc.scene ?? 0;
  const rootNodes = doc.scenes?.[sceneIdx]?.nodes ?? nodes.map((_, i) => i);

  // 1. Traverse scene graph and collect transformed triangle buckets per source material index!
  const buckets = new Map(); // srcMatIdx -> { pos: [], nrm: [], uv: [], idx: [] }
  const getBucket = (mIdx) => {
    let b = buckets.get(mIdx);
    if (!b) {
      b = { pos: [], nrm: [], uv: [], idx: [] };
      buckets.set(mIdx, b);
    }
    return b;
  };

  function visitNode(nIdx, parentMat, parentPath) {
    const node = nodes[nIdx];
    if (!node) return;
    const localMat = node.matrix
      ? node.matrix
      : mat4FromTRS(node.translation, node.rotation, node.scale);
    const worldMat = mat4Mul(parentMat, localMat);
    const pathName = parentPath ? `${parentPath}/${node.name ?? nIdx}` : (node.name ?? String(nIdx));

    if (node.mesh !== undefined && (!nodeFilter || nodeFilter(pathName, node))) {
      const mesh = meshes[node.mesh];
      const { nm, det } = mat3NormalMatrix(worldMat);
      const flipWinding = det < 0;
      for (const prim of mesh?.primitives ?? []) {
        const mode = prim.mode ?? 4;
        if (mode !== 4) continue; // TRIANGLES only!
        if (prim.attributes?.POSITION === undefined) continue;

        const srcPos = readAccessor(doc, bin, prim.attributes.POSITION);
        const vCount = (srcPos.length / 3) | 0;
        const srcNrm = prim.attributes.NORMAL !== undefined ? readAccessor(doc, bin, prim.attributes.NORMAL) : null;
        const srcUv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(doc, bin, prim.attributes.TEXCOORD_0) : null;
        const srcIdx = prim.indices !== undefined ? readIndices(doc, bin, prim.indices) : null;

        const matKey = prim.material ?? -1;
        const b = getBucket(matKey);
        const baseV = (b.pos.length / 3) | 0;

        // Transform positions & normals
        const wPos = new Float32Array(vCount * 3);
        const wNrm = new Float32Array(vCount * 3);
        for (let i = 0; i < vCount; i++) {
          const px = srcPos[i * 3], py = srcPos[i * 3 + 1], pz = srcPos[i * 3 + 2];
          wPos[i * 3] = worldMat[0] * px + worldMat[4] * py + worldMat[8] * pz + worldMat[12];
          wPos[i * 3 + 1] = worldMat[1] * px + worldMat[5] * py + worldMat[9] * pz + worldMat[13];
          wPos[i * 3 + 2] = worldMat[2] * px + worldMat[6] * py + worldMat[10] * pz + worldMat[14];
          if (srcNrm) {
            let nx = nm[0] * srcNrm[i * 3] + nm[1] * srcNrm[i * 3 + 1] + nm[2] * srcNrm[i * 3 + 2];
            let ny = nm[3] * srcNrm[i * 3] + nm[4] * srcNrm[i * 3 + 1] + nm[5] * srcNrm[i * 3 + 2];
            let nz = nm[6] * srcNrm[i * 3] + nm[7] * srcNrm[i * 3 + 1] + nm[8] * srcNrm[i * 3 + 2];
            const nl = Math.hypot(nx, ny, nz) || 1;
            wNrm[i * 3] = nx / nl;
            wNrm[i * 3 + 1] = ny / nl;
            wNrm[i * 3 + 2] = nz / nl;
          }
        }

        // Compute flat/averaged normals if source mesh lacked NORMAL attribute
        if (!srcNrm) {
          const triCount = srcIdx ? (srcIdx.length / 3) | 0 : (vCount / 3) | 0;
          for (let t = 0; t < triCount; t++) {
            const i0 = srcIdx ? srcIdx[t * 3] : t * 3;
            const i1 = srcIdx ? srcIdx[t * 3 + 1] : t * 3 + 1;
            const i2 = srcIdx ? srcIdx[t * 3 + 2] : t * 3 + 2;
            const a = flipWinding ? i0 : i0;
            const b1 = flipWinding ? i2 : i1;
            const c1 = flipWinding ? i1 : i2;
            const e1x = wPos[b1 * 3] - wPos[a * 3], e1y = wPos[b1 * 3 + 1] - wPos[a * 3 + 1], e1z = wPos[b1 * 3 + 2] - wPos[a * 3 + 2];
            const e2x = wPos[c1 * 3] - wPos[a * 3], e2y = wPos[c1 * 3 + 1] - wPos[a * 3 + 1], e2z = wPos[c1 * 3 + 2] - wPos[a * 3 + 2];
            const fnx = e1y * e2z - e1z * e2y;
            const fny = e1z * e2x - e1x * e2z;
            const fnz = e1x * e2y - e1y * e2x;
            for (const vi of [i0, i1, i2]) {
              wNrm[vi * 3] += fnx;
              wNrm[vi * 3 + 1] += fny;
              wNrm[vi * 3 + 2] += fnz;
            }
          }
          for (let i = 0; i < vCount; i++) {
            const nl = Math.hypot(wNrm[i * 3], wNrm[i * 3 + 1], wNrm[i * 3 + 2]);
            if (nl > 1e-6) {
              wNrm[i * 3] /= nl; wNrm[i * 3 + 1] /= nl; wNrm[i * 3 + 2] /= nl;
            } else {
              wNrm[i * 3 + 1] = 1;
            }
          }
        }

        for (let i = 0; i < vCount; i++) {
          b.pos.push(wPos[i * 3], wPos[i * 3 + 1], wPos[i * 3 + 2]);
          b.nrm.push(wNrm[i * 3], wNrm[i * 3 + 1], wNrm[i * 3 + 2]);
          if (srcUv) {
            const u = Number.isFinite(srcUv[i * 2]) ? srcUv[i * 2] : 0;
            const v = Number.isFinite(srcUv[i * 2 + 1]) ? srcUv[i * 2 + 1] : 0;
            b.uv.push(u, v);
          } else {
            b.uv.push(0, 0);
          }
        }

        const triCount = srcIdx ? (srcIdx.length / 3) | 0 : (vCount / 3) | 0;
        for (let t = 0; t < triCount; t++) {
          const i0 = (srcIdx ? srcIdx[t * 3] : t * 3) + baseV;
          const i1 = (srcIdx ? srcIdx[t * 3 + 1] : t * 3 + 1) + baseV;
          const i2 = (srcIdx ? srcIdx[t * 3 + 2] : t * 3 + 2) + baseV;
          if (flipWinding) b.idx.push(i0, i2, i1);
          else b.idx.push(i0, i1, i2);
        }
      }
    }
    for (const c of node.children ?? []) visitNode(c, worldMat, pathName);
  }

  for (const r of rootNodes) visitNode(r, mat4Identity(), "");

  // 2. Optional 2D XZ PCA rotation so radially-placed vehicles align cleanly with their long axis along +Z!
  if (autoAlignLongAxisToZ) {
    let sx = 0, sz = 0, cnt = 0;
    for (const b of buckets.values()) {
      for (let i = 0; i < b.pos.length; i += 3) {
        const x = b.pos[i], z = b.pos[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        sx += x; sz += z; cnt++;
      }
    }
    if (cnt > 3) {
      const mx = sx / cnt, mz = sz / cnt;
      let cxx = 0, cxz = 0, czz = 0;
      for (const b of buckets.values()) {
        for (let i = 0; i < b.pos.length; i += 3) {
          const dx = b.pos[i] - mx, dz = b.pos[i + 2] - mz;
          if (!Number.isFinite(dx) || !Number.isFinite(dz)) continue;
          cxx += dx * dx; cxz += dx * dz; czz += dz * dz;
        }
      }
      // Principal axis angle in XZ; rotate so major eigenvector aligns with +Z (0, 1)
      const majorAng = 0.5 * Math.atan2(2 * cxz, cxx - czz);
      const rotY = Math.PI * 0.5 - majorAng;
      const ca = Math.cos(rotY), sa = Math.sin(rotY);
      for (const b of buckets.values()) {
        for (let i = 0; i < b.pos.length; i += 3) {
          const dx = b.pos[i] - mx, dz = b.pos[i + 2] - mz;
          b.pos[i] = dx * ca - dz * sa;
          b.pos[i + 2] = dx * sa + dz * ca;
          const nx = b.nrm[i], nz = b.nrm[i + 2];
          b.nrm[i] = nx * ca - nz * sa;
          b.nrm[i + 2] = nx * sa + nz * ca;
        }
      }
    }
  }

  // 2B. Compute exact AABB across all buckets and normalize to grounded real-world meters!
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let totalTris = 0;
  for (const b of buckets.values()) {
    totalTris += (b.idx.length / 3) | 0;
    for (let i = 0; i < b.pos.length; i += 3) {
      const x = b.pos[i], y = b.pos[i + 1], z = b.pos[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }
  if (totalTris === 0 || !Number.isFinite(minY)) {
    throw new Error(`No valid triangles in ${glbPath}`);
  }

  const rawW = Math.max(1e-4, maxX - minX);
  const rawH = Math.max(1e-4, maxY - minY);
  const rawD = Math.max(1e-4, maxZ - minZ);
  let scale = 1.0;
  if (targetHeightM !== null) scale = targetHeightM / rawH;
  else if (targetMaxHorizM !== null) scale = targetMaxHorizM / Math.max(rawW, rawD);

  const cx = 0.5 * (minX + maxX);
  const cz = 0.5 * (minZ + maxZ);

  // 3. Process used textures & standardize materials to pure glTF 2.0 pbrMetallicRoughness!
  const texCache = new Map(); // `${srcImgIdx}_${role}` -> localTexIdx
  const outTextures = [];
  async function importTex(texInfo, role = "base") {
    if (!texInfo || texInfo.index === undefined) return null;
    const srcTex = doc.textures?.[texInfo.index];
    if (!srcTex || srcTex.source === undefined) return null;
    const imgIdx = srcTex.source;
    const key = `${imgIdx}_${role}`;
    if (texCache.has(key)) return texCache.get(key);
    const extracted = await extractImageBuffer(doc, bin, imgIdx, baseDir);
    if (!extracted) return null;

    const maxDim = role === "base" ? maxBaseTexSize : maxAuxTexSize;
    let pngBuf;
    try {
      const meta = await sharp(extracted.buf).metadata();
      let pipeline = sharp(extracted.buf);
      if ((meta.width ?? 0) > maxDim || (meta.height ?? 0) > maxDim) {
        pipeline = pipeline.resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true });
      }
      if (role === "base") {
        pngBuf = await pipeline.png({ compressionLevel: 5 }).toBuffer();
      } else if (role === "normal") {
        pngBuf = await pipeline.removeAlpha().png({ compressionLevel: 5 }).toBuffer();
      } else if (role === "mr") {
        // Ensure 3-channel RGB PNG (G=roughness, B=metallic)
        pngBuf = await pipeline.removeAlpha().png({ compressionLevel: 5 }).toBuffer();
      } else if (role === "glossToMr") {
        // Convert SpecularGlossiness alpha channel (glossiness) -> roughness = 255 - alpha in G, metallic=0 in B!
        const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const out = Buffer.alloc(info.width * info.height * 3);
        for (let i = 0; i < info.width * info.height; i++) {
          const gloss = data[i * 4 + 3];
          out[i * 3] = 255;
          out[i * 3 + 1] = Math.max(30, 255 - gloss);
          out[i * 3 + 2] = 0;
        }
        pngBuf = await sharp(out, { raw: { width: info.width, height: info.height, channels: 3 } }).png({ compressionLevel: 5 }).toBuffer();
      }
    } catch {
      return null;
    }

    const srcSampler = srcTex.sampler !== undefined ? doc.samplers?.[srcTex.sampler] : null;
    const localIdx = outTextures.length;
    outTextures.push({
      name: `${id}_tex_${localIdx}_${role}`,
      pngBuf,
      wrapS: srcSampler?.wrapS ?? 10497,
      wrapT: srcSampler?.wrapT ?? 10497
    });
    texCache.set(key, localIdx);
    return localIdx;
  }

  const outMaterials = [];
  const outPrimitives = [];

  for (const [srcMatIdx, b] of buckets.entries()) {
    if (b.idx.length === 0) continue;
    const srcMat = srcMatIdx >= 0 ? (doc.materials?.[srcMatIdx] ?? {}) : {};
    const sg = srcMat.extensions?.KHR_materials_pbrSpecularGlossiness;
    const pbr = srcMat.pbrMetallicRoughness ?? {};

    let baseColorFactor = [0.8, 0.8, 0.8, 1.0];
    let metallicFactor = 0.0;
    let roughnessFactor = 0.78;
    let baseTexLocal = null;
    let mrTexLocal = null;

    if (sg) {
      baseColorFactor = sg.diffuseFactor ? [...sg.diffuseFactor] : [1, 1, 1, 1];
      if (baseColorFactor.length === 3) baseColorFactor.push(1);
      baseTexLocal = await importTex(sg.diffuseTexture, "base");
      const gloss = sg.glossinessFactor ?? 0.3;
      roughnessFactor = Math.min(0.95, Math.max(0.12, 1.0 - gloss));
      if (!dropMrMaps && sg.specularGlossinessTexture) {
        mrTexLocal = await importTex(sg.specularGlossinessTexture, "glossToMr");
        roughnessFactor = 1.0;
      }
      const spec = sg.specularFactor;
      if (spec && (spec[0] + spec[1] + spec[2]) / 3 > 0.65) {
        metallicFactor = 0.25;
      }
    } else {
      baseColorFactor = pbr.baseColorFactor ? [...pbr.baseColorFactor] : [1, 1, 1, 1];
      if (baseColorFactor.length === 3) baseColorFactor.push(1);
      baseTexLocal = await importTex(pbr.baseColorTexture, "base");
      metallicFactor = pbr.metallicFactor ?? 0.0;
      roughnessFactor = pbr.roughnessFactor ?? 0.78;
      if (!dropMrMaps && pbr.metallicRoughnessTexture) {
        mrTexLocal = await importTex(pbr.metallicRoughnessTexture, "mr");
      } else if (dropMrMaps && pbr.metallicRoughnessTexture) {
        roughnessFactor = Math.min(0.90, Math.max(0.35, roughnessFactor * 0.85));
      }
    }

    const normalTexLocal = !dropNormalMaps && srcMat.normalTexture ? await importTex(srcMat.normalTexture, "normal") : null;
    let alphaMode = srcMat.alphaMode ?? "OPAQUE";
    let alphaCutoff = srcMat.alphaCutoff;
    let doubleSided = Boolean(srcMat.doubleSided);
    if (alphaMode === "BLEND" && convertBlendToMask) {
      alphaMode = "MASK";
      alphaCutoff = 0.42;
      doubleSided = true;
    } else if (alphaMode === "BLEND" && convertBlendToOpaqueGlass) {
      // Turn translucent architectural glass into crisp reflective opaque window glass for Virtual Geometry + VSM!
      alphaMode = "OPAQUE";
      const lum = 0.299 * baseColorFactor[0] + 0.587 * baseColorFactor[1] + 0.114 * baseColorFactor[2];
      if (!baseTexLocal && lum > 0.5) {
        baseColorFactor = [baseColorFactor[0] * 0.28, baseColorFactor[1] * 0.36, baseColorFactor[2] * 0.44, 1.0];
      } else {
        baseColorFactor[3] = 1.0;
      }
      roughnessFactor = Math.min(roughnessFactor, 0.14);
      metallicFactor = Math.max(metallicFactor, 0.32);
    } else if (alphaMode === "OPAQUE") {
      baseColorFactor[3] = 1.0;
    }

    const matDef = {
      name: `${id}_m${outMaterials.length}_${(srcMat.name ?? "mat").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20)}`,
      pbrMetallicRoughness: {
        baseColorFactor,
        metallicFactor,
        roughnessFactor
      },
      alphaMode,
      doubleSided
    };
    if (alphaMode === "MASK") matDef.alphaCutoff = alphaCutoff ?? 0.5;
    if (baseTexLocal !== null) matDef.pbrMetallicRoughness.baseColorTexture = { index: baseTexLocal };
    if (mrTexLocal !== null) matDef.pbrMetallicRoughness.metallicRoughnessTexture = { index: mrTexLocal };
    if (normalTexLocal !== null) matDef.normalTexture = { index: normalTexLocal, scale: srcMat.normalTexture?.scale ?? 1.0 };
    if (materialTweak) materialTweak(matDef, srcMat);

    const matLocalIdx = outMaterials.length;
    outMaterials.push(matDef);

    // Apply grounding & real-world scale to vertex positions
    const vCount = (b.pos.length / 3) | 0;
    const positions = new Float32Array(vCount * 3);
    for (let i = 0; i < vCount; i++) {
      positions[i * 3] = (b.pos[i * 3] - cx) * scale;
      positions[i * 3 + 1] = (b.pos[i * 3 + 1] - minY) * scale;
      positions[i * 3 + 2] = (b.pos[i * 3 + 2] - cz) * scale;
    }

    outPrimitives.push({
      matLocalIdx,
      positions,
      normals: new Float32Array(b.nrm),
      uvs: new Float32Array(b.uv),
      indices: new Uint32Array(b.idx)
    });
  }

  // 4. Deduplicate identical materials & optionally consolidate tiny secondary trims down to maxMaterials!
  function mergeTwoPrims(dst, src) {
    const baseV = (dst.positions.length / 3) | 0;
    const p = new Float32Array(dst.positions.length + src.positions.length);
    p.set(dst.positions); p.set(src.positions, dst.positions.length);
    const n = new Float32Array(dst.normals.length + src.normals.length);
    n.set(dst.normals); n.set(src.normals, dst.normals.length);
    const u = new Float32Array(dst.uvs.length + src.uvs.length);
    u.set(dst.uvs); u.set(src.uvs, dst.uvs.length);
    const idx = new Uint32Array(dst.indices.length + src.indices.length);
    idx.set(dst.indices);
    for (let i = 0; i < src.indices.length; i++) idx[dst.indices.length + i] = src.indices[i] + baseV;
    dst.positions = p; dst.normals = n; dst.uvs = u; dst.indices = idx;
  }

  // 4A. Merge identical materials (same texture indices + quantized color/roughness/metallic)
  const dedupKeyToSlot = new Map();
  let finalMats = [];
  let finalPrims = [];
  for (const pr of outPrimitives) {
    const m = outMaterials[pr.matLocalIdx];
    const pbr = m.pbrMetallicRoughness;
    const key = JSON.stringify([
      pbr.baseColorTexture?.index ?? -1,
      pbr.metallicRoughnessTexture?.index ?? -1,
      m.normalTexture?.index ?? -1,
      m.alphaMode,
      pbr.baseColorFactor.map((v) => Math.round(v * 12)),
      Math.round((pbr.roughnessFactor ?? 0.8) * 6),
      Math.round((pbr.metallicFactor ?? 0) * 4)
    ]);
    const slot = dedupKeyToSlot.get(key);
    if (slot === undefined) {
      const idx = finalMats.length;
      dedupKeyToSlot.set(key, idx);
      finalMats.push(m);
      finalPrims.push({ ...pr, matLocalIdx: idx });
    } else {
      mergeTwoPrims(finalPrims[slot], pr);
    }
  }

  // 4B. Optional cap on material domains per building (keeps ALL textured/major materials, collapses tiny trim slots!)
  if (maxMaterials > 0 && finalPrims.length > maxMaterials) {
    // Rank by textured priority + triangle count so primary architectural walls/roofs/windows ALWAYS stay intact
    const order = finalPrims
      .map((p, idx) => ({
        idx,
        tris: (p.indices.length / 3) | 0,
        hasTex: finalMats[p.matLocalIdx].pbrMetallicRoughness.baseColorTexture !== undefined
      }))
      .sort((a, b) => (b.tris * (b.hasTex ? 1.8 : 1.0)) - (a.tris * (a.hasTex ? 1.8 : 1.0)));

    const keptIndices = new Set(order.slice(0, maxMaterials).map((o) => o.idx));
    const keptList = [...keptIndices];
    const matDist = (a, b) => {
      const ca = finalMats[a].pbrMetallicRoughness.baseColorFactor;
      const cb = finalMats[b].pbrMetallicRoughness.baseColorFactor;
      const texPen = (finalMats[a].pbrMetallicRoughness.baseColorTexture ? 1 : 0) !== (finalMats[b].pbrMetallicRoughness.baseColorTexture ? 1 : 0) ? 0.6 : 0;
      return Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]) + texPen;
    };
    for (let i = 0; i < finalPrims.length; i++) {
      if (keptIndices.has(i)) continue;
      let best = keptList[0], bestD = Infinity;
      for (const k of keptList) {
        const d = matDist(i, k);
        if (d < bestD) { bestD = d; best = k; }
      }
      mergeTwoPrims(finalPrims[best], finalPrims[i]);
    }
    const newMats = [];
    const newPrims = [];
    for (const k of keptList) {
      const newSlot = newMats.length;
      newMats.push(finalMats[k]);
      newPrims.push({ ...finalPrims[k], matLocalIdx: newSlot });
    }
    finalMats = newMats;
    finalPrims = newPrims;
  }

  // 4C. Compact outTextures to only those still referenced by finalMats!
  const oldToNewTex = new Map();
  const compactTex = [];
  const remapTex = (ref) => {
    if (!ref || ref.index === undefined) return;
    let ni = oldToNewTex.get(ref.index);
    if (ni === undefined) {
      ni = compactTex.length;
      oldToNewTex.set(ref.index, ni);
      compactTex.push(outTextures[ref.index]);
    }
    ref.index = ni;
  };
  for (const m of finalMats) {
    remapTex(m.pbrMetallicRoughness?.baseColorTexture);
    remapTex(m.pbrMetallicRoughness?.metallicRoughnessTexture);
    remapTex(m.normalTexture);
  }

  // 4D. Spatial+Normal+UV Vertex Welding + High-Fidelity Attribute-Preserving Meshopt Simplification!
  // Welds duplicate split vertices so EEngine's offline Virtual Geometry DAG simplifies cleanly to
  // tiny root cluster counts at distant aerial views, while capping overly dense raw Sketchfab scans.
  function compactPrimitive(positions, normals, uvs, indices) {
    const vCount = (positions.length / 3) | 0;
    const oldToNew = new Int32Array(vCount).fill(-1);
    const outPos = [];
    const outNrm = [];
    const outUv = [];
    const outIdx = new Uint32Array(indices.length);
    let nextV = 0;
    for (let i = 0; i < indices.length; i++) {
      const ov = indices[i];
      let nv = oldToNew[ov];
      if (nv < 0) {
        nv = nextV++;
        oldToNew[ov] = nv;
        outPos.push(positions[ov * 3], positions[ov * 3 + 1], positions[ov * 3 + 2]);
        outNrm.push(normals[ov * 3], normals[ov * 3 + 1], normals[ov * 3 + 2]);
        outUv.push(uvs[ov * 2], uvs[ov * 2 + 1]);
      }
      outIdx[i] = nv;
    }
    return {
      positions: new Float32Array(outPos),
      normals: new Float32Array(outNrm),
      uvs: new Float32Array(outUv),
      indices: outIdx
    };
  }

  if (weldVertices) {
    for (const pr of finalPrims) {
      const map = new Map();
      const nPos = [];
      const nNrm = [];
      const nUv = [];
      const vCount = (pr.positions.length / 3) | 0;
      const remap = new Uint32Array(vCount);
      for (let i = 0; i < vCount; i++) {
        const px = pr.positions[i * 3], py = pr.positions[i * 3 + 1], pz = pr.positions[i * 3 + 2];
        const nx = pr.normals[i * 3], ny = pr.normals[i * 3 + 1], nz = pr.normals[i * 3 + 2];
        const u = pr.uvs[i * 2], v = pr.uvs[i * 2 + 1];
        const key = `${Math.round(px * 500)},${Math.round(py * 500)},${Math.round(pz * 500)}|${Math.round(nx * 25)},${Math.round(ny * 25)},${Math.round(nz * 25)}|${Math.round(u * 500)},${Math.round(v * 500)}`;
        let nv = map.get(key);
        if (nv === undefined) {
          nv = (nPos.length / 3) | 0;
          map.set(key, nv);
          nPos.push(px, py, pz);
          nNrm.push(nx, ny, nz);
          nUv.push(u, v);
        }
        remap[i] = nv;
      }
      const nIdx = [];
      for (let i = 0; i < pr.indices.length; i += 3) {
        const a = remap[pr.indices[i]];
        const b = remap[pr.indices[i + 1]];
        const c = remap[pr.indices[i + 2]];
        if (a !== b && b !== c && c !== a) nIdx.push(a, b, c);
      }
      if (nIdx.length >= 3) {
        pr.positions = new Float32Array(nPos);
        pr.normals = new Float32Array(nNrm);
        pr.uvs = new Float32Array(nUv);
        pr.indices = new Uint32Array(nIdx);
      }
    }
  }

  let finalTris = finalPrims.reduce((acc, p) => acc + ((p.indices.length / 3) | 0), 0);
  if (maxTris > 0 && finalTris > maxTris) {
    const simplifier = await getMeshoptSimplifier();
    const ratio = maxTris / finalTris;
    // Topology-safe LockBorder + strong UV weight (ZERO Prune/Permissive -> ZERO holes or crumpled balconies!)
    const attrWeights = [0.3, 0.3, 0.3, 1.0, 1.0];
    for (const pr of finalPrims) {
      const curTris = (pr.indices.length / 3) | 0;
      const targetTris = Math.min(curTris, Math.max(200, Math.round(curTris * ratio)));
      if (targetTris >= curTris) continue;
      const vCnt = (pr.positions.length / 3) | 0;
      const attrs = new Float32Array(vCnt * 5);
      for (let i = 0; i < vCnt; i++) {
        attrs[i * 5] = pr.normals[i * 3];
        attrs[i * 5 + 1] = pr.normals[i * 3 + 1];
        attrs[i * 5 + 2] = pr.normals[i * 3 + 2];
        attrs[i * 5 + 3] = pr.uvs[i * 2];
        attrs[i * 5 + 4] = pr.uvs[i * 2 + 1];
      }
      const [outIdx] = simplifier.simplifyWithAttributes(
        pr.indices,
        pr.positions,
        3,
        attrs,
        5,
        attrWeights,
        null,
        targetTris * 3,
        0.01,
        ["LockBorder"]
      );
      if (outIdx.length >= 3 && outIdx.length < pr.indices.length) {
        const compacted = compactPrimitive(pr.positions, pr.normals, pr.uvs, outIdx);
        pr.positions = compacted.positions;
        pr.normals = compacted.normals;
        pr.uvs = compacted.uvs;
        pr.indices = compacted.indices;
      }
    }
    finalTris = finalPrims.reduce((acc, p) => acc + ((p.indices.length / 3) | 0), 0);
  }

  return {
    id,
    widthM: +(rawW * scale).toFixed(2),
    heightM: +(rawH * scale).toFixed(2),
    depthM: +(rawD * scale).toFixed(2),
    tris: finalTris,
    materials: finalMats,
    textures: compactTex,
    primitives: finalPrims
  };
}
