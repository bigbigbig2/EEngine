import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, zstdDecompressSync } from "node:zlib";
import { decodeMeshTransport } from "../../tools/decode-asset-transport.mjs";
import { GEOMETRY_V5_MESHLET_FLAGS, GEOMETRY_V5_MESHLET_HEADER_BYTES } from "../../.test-dist/assets/GeometryAbiV5.js";
import { createHash } from "node:crypto";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { cookOfflineScene } from "../../tools/cook-offline-scene.mjs";
import { verifyAssetRelease } from "../../tools/offline-release-verifier.mjs";
import { bakeOfflineMaskOmmN3 } from "../../tools/offline-mask-coverage.mjs";
import { canonicalJson } from "../../tools/asset-compiler-store.mjs";
import { writeReleaseLocators } from "../../.test-dist/assets/ReleaseLocator.js";
import { TextureImage } from "../../.test-dist/texture/TextureImage.js";
import {
  SW_OMM_SUB_STATE,
  buildSparseOpacityMicromapN3,
  decodeSparseOpacityMicromapN3Strict,
  evaluateSparseOmmN3Cpu,
  materialBaseColorUvAffine,
  swOmmSubtriCornersN3,
  validateReleaseOpacityMicromapBinding,
  withOpacityMicromapBinding
} from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { encodeEcov } from "../../.test-dist/material/AlphaCoverage.js";
import { buildPackedGltfSource } from "../../.test-dist/loaders/load_gltf.js";
import { openOegPackV7 } from "../../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackV6.js";
import { AssetReleaseScene } from "../../.test-dist/loaders/loadAssetRelease.js";
import { mkdir } from "node:fs/promises";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Minimal deterministic RGBA8 PNG encoder using Node built-in zlib (zero external deps).
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (~c) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function encodeRgbaPng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(
      raw,
      y * (1 + width * 4) + 1
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

/**
 * 32x32 RGBA8 test texture:
 *   - u in [0, 0.4375), v in [0, 0.4375): solid opaque (alpha = 255)
 *   - u in [0.5625, 1.0), v in [0, 0.4375): solid transparent hole (alpha = 0)
 *   - v in [0.5625, 1.0): diagonal alpha ramp (alpha = 255 where u + v > 1.35 else 0) producing mixed Unknown edges
 *   - mid-band [0.4375, 0.5625): intermediate alpha = 150 (opaque for cutoff=0.4, transparent for cutoff=0.7)
 */
function buildQuadrantAlphaTexture(width = 32, height = 32) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      let alpha = 150;
      if (v < 0.4375) {
        if (u < 0.4375) alpha = 255;
        else if (u >= 0.5625) alpha = 0;
      } else if (v >= 0.5625) {
        alpha = u + v > 1.35 ? 255 : 0;
      }
      const at = (y * width + x) * 4;
      rgba[at] = 80;
      rgba[at + 1] = 190;
      rgba[at + 2] = 60;
      rgba[at + 3] = alpha;
    }
  }
  return { width, height, rgba, png: encodeRgbaPng(width, height, rgba) };
}

function sampleAlphaBilinearIndependent(width, height, rgba, u, v, wrapU, wrapV) {
  const wrapCoord = (val, mode) => {
    if (mode === "clamp-to-edge") return Math.max(0, Math.min(1, val));
    if (mode === "mirror-repeat") {
      const f = Math.abs(val) % 2;
      return f <= 1 ? f : 2 - f;
    }
    const f = val - Math.floor(val);
    return f < 0 ? f + 1 : f;
  };
  const wrapIdx = (c, n, mode) => {
    if (mode === "clamp-to-edge") return Math.max(0, Math.min(n - 1, c));
    if (mode === "mirror-repeat") {
      const p = 2 * n;
      const m = ((c % p) + p) % p;
      return m < n ? m : p - 1 - m;
    }
    return ((c % n) + n) % n;
  };
  const fx = wrapCoord(u, wrapU) * width - 0.5;
  const fy = wrapCoord(v, wrapV) * height - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const at = (ix, iy) => rgba[(wrapIdx(iy, height, wrapV) * width + wrapIdx(ix, width, wrapU)) * 4 + 3] / 255;
  const a0 = at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx;
  const a1 = at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx;
  return a0 * (1 - ty) + a1 * ty;
}

/** Builds a nx*ny grid (2*nx*ny triangles) with explicit UV0 and distinct UV1. */
function makeGridMesh(nx, ny, zOffset = 0, uvScale = 1, uvOffset = [0, 0]) {
  const vertCount = (nx + 1) * (ny + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uv0 = new Float32Array(vertCount * 2);
  const uv1 = new Float32Array(vertCount * 2);
  for (let y = 0; y <= ny; y++) {
    for (let x = 0; x <= nx; x++) {
      const vi = y * (nx + 1) + x;
      const fx = x / nx;
      const fy = y / ny;
      positions[vi * 3] = fx * 2 - 1;
      positions[vi * 3 + 1] = fy * 2 - 1;
      positions[vi * 3 + 2] = zOffset;
      normals[vi * 3 + 2] = 1;
      uv0[vi * 2] = fx * uvScale + uvOffset[0];
      uv0[vi * 2 + 1] = fy * uvScale + uvOffset[1];
      // UV1 flipped in U to distinguish UV0 vs UV1 cleanly.
      uv1[vi * 2] = (1 - fx) * uvScale + uvOffset[0];
      uv1[vi * 2 + 1] = fy * uvScale + uvOffset[1];
    }
  }
  const indices = new Uint32Array(nx * ny * 6);
  let ii = 0;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const a = y * (nx + 1) + x;
      const b = a + 1;
      const c = a + (nx + 1);
      const d = c + 1;
      indices[ii++] = a; indices[ii++] = b; indices[ii++] = d;
      indices[ii++] = a; indices[ii++] = d; indices[ii++] = c;
    }
  }
  return { positions, normals, uv0, uv1, indices, triCount: nx * ny * 2 };
}

function buildMultiMaskGlb(tex) {
  const chunks = [];
  const views = [];
  const accessors = [];
  let length = 0;
  const addAccessor = (values, type, componentType = 5126) => {
    const pad = (4 - (length % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      length += pad;
    }
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    const view = views.length;
    views.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    chunks.push(bytes);
    length += bytes.length;
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type];
    const index = accessors.length;
    const acc = { bufferView: view, componentType, count: values.length / comps, type };
    if (type === "VEC3") {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < values.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          if (values[i + k] < min[k]) min[k] = values[i + k];
          if (values[i + k] > max[k]) max[k] = values[i + k];
        }
      }
      acc.min = min;
      acc.max = max;
    }
    accessors.push(acc);
    return index;
  };
  // Mesh 0: 12x12 = 288 triangles (> 128 -> multi-meshlet CLOD reordering!), UV0, KHR_texture_transform (rot 90 deg + offset), clamp-to-edge, cutoff=0.7
  const g0 = makeGridMesh(12, 12, 0.0, 1.2, [-0.1, -0.1]);
  // Mesh 1: 4x4 = 32 triangles, UV1, mirror-repeat, cutoff=0.4
  const g1 = makeGridMesh(4, 4, 1.5, 1.6, [0, 0]);
  // Mesh 2: 2x2 = 8 triangles, pure OPAQUE (must emit null OMM slot / 0 B)
  const g2 = makeGridMesh(2, 2, 3.0, 1.0, [0, 0]);

  const imgPad = (4 - (length % 4)) % 4;
  if (imgPad) { chunks.push(new Uint8Array(imgPad)); length += imgPad; }
  const imgView = views.length;
  views.push({ buffer: 0, byteOffset: length, byteLength: tex.png.byteLength });
  chunks.push(new Uint8Array(tex.png.buffer, tex.png.byteOffset, tex.png.byteLength));
  length += tex.png.byteLength;

  const prim = (g, material, includeUv1) => ({
    attributes: {
      POSITION: addAccessor(g.positions, "VEC3"),
      NORMAL: addAccessor(g.normals, "VEC3"),
      TEXCOORD_0: addAccessor(g.uv0, "VEC2"),
      ...(includeUv1 ? { TEXCOORD_1: addAccessor(g.uv1, "VEC2") } : {})
    },
    indices: addAccessor(g.indices, "SCALAR", 5125),
    material
  });

  const document = {
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_texture_transform"],
    scene: 0,
    scenes: [{ nodes: [0, 1, 2, 3] }],
    nodes: [
      { name: "mask_rot_clamp", mesh: 0 },
      // Mirrored / negative-determinant (反手) placement of the same multi-meshlet asset!
      { name: "mask_rot_clamp_mirrored", mesh: 0, translation: [3, 0, 0], scale: [-1, 1, 1] },
      { name: "mask_uv1_mirror", mesh: 1, translation: [0, 0, 2] },
      { name: "opaque_ctrl", mesh: 2, translation: [0, 0, 4] }
    ],
    samplers: [
      { wrapS: 33071, wrapT: 33071, magFilter: 9729, minFilter: 9987 }, // 0: clamp-to-edge
      { wrapS: 33648, wrapT: 10497, magFilter: 9729, minFilter: 9987 }  // 1: mirror-repeat U, repeat V
    ],
    images: [{ bufferView: imgView, mimeType: "image/png" }],
    textures: [
      { source: 0, sampler: 0 },
      { source: 0, sampler: 1 }
    ],
    materials: [
      {
        name: "mask_rot_clamp_mat",
        alphaMode: "MASK",
        alphaCutoff: 0.7,
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorTexture: {
            index: 0,
            extensions: {
              KHR_texture_transform: {
                offset: [0.85, 0.1],
                scale: [0.75, 0.8],
                rotation: Math.PI / 2
              }
            }
          }
        }
      },
      {
        name: "mask_uv1_mirror_mat",
        alphaMode: "MASK",
        alphaCutoff: 0.4,
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorTexture: {
            index: 1,
            texCoord: 1
          }
        }
      },
      {
        name: "opaque_mat",
        alphaMode: "OPAQUE",
        pbrMetallicRoughness: { baseColorFactor: [0.6, 0.5, 0.4, 1.0] }
      }
    ],
    meshes: [
      { name: "grid_288", primitives: [prim(g0, 0, false)] },
      { name: "grid_32_uv1", primitives: [prim(g1, 1, true)] },
      { name: "grid_8_opaque", primitives: [prim(g2, 2, false)] }
    ],
    buffers: [{ byteLength: length }],
    bufferViews: views,
    accessors
  };

  const binary = new Uint8Array(Math.ceil(length / 4) * 4);
  let at = 0;
  for (const chunk of chunks) { binary.set(chunk, at); at += chunk.length; }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(document));
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4).fill(32);
  jsonPadded.set(jsonBytes);
  const glb = new Uint8Array(28 + jsonPadded.length + binary.length);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, glb.length, true);
  dv.setUint32(12, jsonPadded.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonPadded, 20);
  dv.setUint32(20 + jsonPadded.length, binary.length, true);
  dv.setUint32(24 + jsonPadded.length, 0x004e4942, true);
  glb.set(binary, 28 + jsonPadded.length);
  return { glb, g0, g1, g2 };
}

test("bakeOfflineMaskOmmN3 applies canonical [a,b,c,d,e,f] ECOV affine, wrap modes, and cutoff accurately", () => {
  const tex = buildQuadrantAlphaTexture(32, 32);
  const texels = new Uint8Array(tex.width * tex.height);
  for (let i = 0; i < texels.length; i++) texels[i] = tex.rgba[i * 4 + 3];
  const g = makeGridMesh(4, 4, 0, 1.0, [0, 0]);
  const affine = materialBaseColorUvAffine([0.85, 0.1], [0.75, 0.8], Math.PI / 2);
  // ECOV wrap: 0=repeat, 1=clamp-to-edge, 2=mirror-repeat.
  const ecovBytes = encodeEcov({
    width: tex.width,
    height: tex.height,
    uvSet: 0,
    wrapU: 1,
    wrapV: 2,
    cutoff: 0.7,
    affine,
    texels
  });
  const bytes = bakeOfflineMaskOmmN3({ indices: g.indices, uvs: g.uv0, ecovBytes });
  assert.ok(bytes && bytes.byteLength > 16, "Must bake non-empty sw-omm-n3 for mixed MASK grid");
  const decoded = decodeSparseOpacityMicromapN3Strict(bytes, { expectedTriangleCount: g.triCount });
  assert.ok(decoded.transparentTriCount + decoded.mixedTriCount > 0);
  assert.ok(decoded.opaqueTriCount + decoded.mixedTriCount > 0);

  // Independently verify zero false skips across all 32*64 = 2048 sub-triangles!
  const [a, b, c, d, e, f] = affine;
  let transpCount = 0, opaqueCount = 0, unknownCount = 0;
  for (let t = 0; t < g.triCount; t++) {
    const i0 = g.indices[t * 3], i1 = g.indices[t * 3 + 1], i2 = g.indices[t * 3 + 2];
    const u0 = g.uv0[i0 * 2], v0 = g.uv0[i0 * 2 + 1];
    const u1 = g.uv0[i1 * 2], v1 = g.uv0[i1 * 2 + 1];
    const u2 = g.uv0[i2 * 2], v2 = g.uv0[i2 * 2 + 1];
    for (let s = 0; s < 64; s++) {
      const corners = swOmmSubtriCornersN3(s);
      const bu = (corners[0][0] + corners[1][0] + corners[2][0]) / 3;
      const bv = (corners[0][1] + corners[1][1] + corners[2][1]) / 3;
      const mu = u0 + (u1 - u0) * bu + (u2 - u0) * bv;
      const mv = v0 + (v1 - v0) * bu + (v2 - v0) * bv;
      const tu = a * mu + b * mv + e;
      const tv = c * mu + d * mv + f;
      const trueAlpha = sampleAlphaBilinearIndependent(tex.width, tex.height, tex.rgba, tu, tv, "clamp-to-edge", "mirror-repeat");
      const state = evaluateSparseOmmN3Cpu(decoded.packedWords, t, bu, bv);
      if (state === SW_OMM_SUB_STATE.Transparent) {
        transpCount++;
        assert.ok(trueAlpha < 0.7, `False transparent skip on tri ${t} sub ${s}: alpha=${trueAlpha}`);
      } else if (state === SW_OMM_SUB_STATE.Opaque) {
        opaqueCount++;
        assert.ok(trueAlpha >= 0.7, `False opaque claim on tri ${t} sub ${s}: alpha=${trueAlpha}`);
      } else {
        unknownCount++;
      }
    }
  }
  assert.ok(transpCount > 100 && opaqueCount > 100 && unknownCount > 0,
    `Expected transparent (${transpCount}), opaque (${opaqueCount}), and unknown (${unknownCount}) subtris`);
});

test("runtime glTF importer OMM matches offline baker across UV1, KHR_texture_transform, and wrap modes", () => {
  const tex = buildQuadrantAlphaTexture(32, 32);
  const g = makeGridMesh(4, 4, 0, 1.2, [-0.1, 0.05]);
  const affine = materialBaseColorUvAffine([0.2, 0.7], [0.9, 0.85], Math.PI / 3);
  const buffers = [g.positions, g.normals, g.uv0, g.uv1, g.indices];
  const byteArrays = buffers.map((arr) => new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  let total = 0;
  const bufferViews = [];
  for (const b of byteArrays) {
    bufferViews.push({ buffer: 0, byteOffset: total, byteLength: b.byteLength });
    total += b.byteLength;
  }
  const merged = new Uint8Array(total);
  let cursor = 0;
  for (const b of byteArrays) { merged.set(b, cursor); cursor += b.byteLength; }
  const gltfDoc = {
    asset: { version: "2.0" },
    buffers: [merged.buffer],
    bufferViews,
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: g.positions.length / 3, type: "VEC3" },
      { bufferView: 1, byteOffset: 0, componentType: 5126, count: g.normals.length / 3, type: "VEC3" },
      { bufferView: 2, byteOffset: 0, componentType: 5126, count: g.uv0.length / 2, type: "VEC2" },
      { bufferView: 3, byteOffset: 0, componentType: 5126, count: g.uv1.length / 2, type: "VEC2" },
      { bufferView: 4, byteOffset: 0, componentType: 5125, count: g.indices.length, type: "SCALAR" }
    ],
    nodes: [{ mesh: 0, worldMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
    samplers: [{ wrapS: 33071, wrapT: 33648 }], // clamp-to-edge U, mirror-repeat V
    images: [{ width: tex.width, height: tex.height, itemSize: 4, data: tex.rgba }],
    textures: [{ source: 0, sampler: 0 }],
    materials: [{
      name: "rt_mask",
      alphaMode: "MASK",
      alphaCutoff: 0.7,
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorTexture: {
          index: 0,
          texCoord: 1,
          extensions: {
            KHR_texture_transform: { offset: [0.2, 0.7], scale: [0.9, 0.85], rotation: Math.PI / 3 }
          }
        }
      }
    }],
    meshes: [{
      name: "rt_grid",
      primitives: [{
        mode: 4,
        material: 0,
        indices: 4,
        attributes: {
          POSITION: 0,
          NORMAL: 1,
          TEXCOORD_0: 2,
          TEXCOORD_1: 3
        }
      }]
    }]
  };
  const packed = buildPackedGltfSource(gltfDoc);
  assert.ok(packed.opacityMicromaps?.[0], "Runtime glTF importer must bake OMM for UV1 + KHR_texture_transform MASK");
  const rtOmm = packed.opacityMicromaps[0];
  assert.equal(rtOmm.binding?.sourceKind, "runtime-importer");
  assert.equal(rtOmm.binding?.uvSet, 1);
  assert.equal(rtOmm.binding?.addressU, "clamp-to-edge");
  assert.equal(rtOmm.binding?.addressV, "mirror-repeat");
  assert.equal(rtOmm.binding?.alphaCutoff, 0.7);

  const texels = new Uint8Array(tex.width * tex.height);
  for (let i = 0; i < texels.length; i++) texels[i] = tex.rgba[i * 4 + 3];
  const ecovBytes = encodeEcov({
    width: tex.width, height: tex.height, uvSet: 1, wrapU: 1, wrapV: 2, cutoff: 0.7, affine, texels
  });
  const offlineBytes = bakeOfflineMaskOmmN3({ indices: g.indices, uvs: g.uv1, ecovBytes });
  const offlineOmm = decodeSparseOpacityMicromapN3Strict(offlineBytes, { expectedTriangleCount: g.triCount });
  assert.deepEqual(rtOmm.packedWords, offlineOmm.packedWords,
    "Runtime glTF importer and offline ECOV baker must produce bit-identical SW-OMM words");
});

test("strict sw-omm-n3 decoder rejects V7 pages, truncation, trailing garbage, wrong counts, and corrupt headers", () => {
  const oegV7 = new Uint8Array(64);
  new TextEncoder().encodeInto("OEGPACK\0", oegV7);
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(oegV7), /V7 geometry\/query page/);

  const oqp5 = new Uint8Array(64);
  new DataView(oqp5.buffer).setUint32(0, 0x3550514f, true);
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(oqp5), /V7 geometry\/query page/);

  const tex = buildQuadrantAlphaTexture(16, 16);
  const g = makeGridMesh(2, 2);
  const valid = buildSparseOpacityMicromapN3({
    indices: g.indices,
    uvs: g.uv0,
    alphaSource: { width: tex.width, height: tex.height, data: tex.rgba, stride: 4, alphaOffset: 3 },
    alphaCutoff: 0.5
  });
  assert.ok(valid.packedWords.length > 0);
  const raw = new Uint8Array(valid.packedWords.buffer, valid.packedWords.byteOffset, valid.packedWords.byteLength).slice();
  decodeSparseOpacityMicromapN3Strict(raw, { expectedTriangleCount: 8 });
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(raw, { expectedTriangleCount: 9 }), /triangleCount mismatch/);
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(raw.subarray(0, raw.length - 4)), /Corrupt sw-omm-n3/);
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(new Uint8Array([...raw, 0, 0, 0, 0])), /Corrupt sw-omm-n3/);
  // Set unused tail bit (bit 8 in 8-tri chunk) -> must reject!
  const badTail = valid.packedWords.slice();
  badTail[5] |= 1 << 8;
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(badTail), /tail bits/);
  // Wrong chunk mixedBase -> must reject!
  const badBase = valid.packedWords.slice();
  badBase[4] = 1;
  assert.throws(() => decodeSparseOpacityMicromapN3Strict(badBase), /mixedBase/);
});

test("end-to-end offline cook -> sw-omm-n3 sidecar -> origTri mapping -> verifier + rejection negative controls", async () => {
  const root = await mkdtemp(join(tmpdir(), "r107-omm-sidecar-"));
  const input = join(root, "scene.glb");
  const output = join(root, "release");
  const cas = join(root, "cas");
  const tex = buildQuadrantAlphaTexture(32, 32);
  const { glb, g0, g1 } = buildMultiMaskGlb(tex);
  await writeFile(input, glb);

  await cookOfflineScene({
    input,
    output,
    cas,
    workers: 1,
    cookMode: "fixed",
    profile: "dev",
    memoryLimit: 1024 ** 3,
    assemblyMemoryBudget: 1024 ** 3,
    domainCapacityBytes: 128 * 1024 ** 2
  });

  // 1. Positive control: release must contain real sw-omm-n3 blobs and pass full verifyAssetRelease!
  const verified = await verifyAssetRelease(output);
  const ommRows = verified.rows.filter((r) => r.kind === "sw-omm-n3");
  assert.equal(ommRows.length, 2, `Expected 2 sw-omm-n3 sidecar blobs (grid_288 + grid_32_uv1), got ${ommRows.length}`);

  // Helper to read any blob directly from release shards.
  const byId = new Map(verified.rows.map((r) => [r.id, r]));
  const readBlob = async (id) => {
    const row = byId.get(id);
    assert.ok(row, `Missing blob ${id}`);
    const shard = await readFile(join(output, row.uri));
    return shard.subarray(Number(row.offset), Number(row.offset) + row.bytes);
  };

  // Inspect every geometry-product in the release and cross-check every single original triangle!
  const geomProducts = verified.rows.filter((r) => r.kind === "geometry-product");
  assert.ok(geomProducts.length >= 2);
  const accounting = JSON.parse(await readFile(join(output, "size-accounting.json"), "utf8"));
  let provokingTotal = 0, multiMeshlet = 0;
  for (const row of geomProducts) {
    const product = JSON.parse(await readBlob(row.id));
    const pack = await openOegPackV7(new MemoryRangeReadablePackV6(await readBlob(product.metadata)));
    const expected = [0, 0];
    for (const [pageId, page] of pack.pages.entries()) {
      const encoded = await readBlob(product.pages[pageId].geometry);
      const decoded = Buffer.from(page.geometry.codec === 0 ? encoded : page.geometry.codec === 1
        ? zstdDecompressSync(encoded) : await decodeMeshTransport(encoded, page.decodedBytes));
      for (const group of pack.groups.filter(g => g.pageId === pageId)) {
        const data = decoded.subarray(group.offsetInDecodedPage, group.offsetInDecodedPage + group.payloadBytes);
        const count = data.readUInt16LE(44);
        if (count > 1) multiMeshlet++;
        let cursor = data.readUInt32LE(52);
        for (let m = 0; m < count; m++) {
          const at = 64 + m * GEOMETRY_V5_MESHLET_HEADER_BYTES, triangles = data[at + 1];
          const storedOffset = data.readUInt32LE(at + 8), flags = data.readUInt16LE(at + 2);
          assert.equal(storedOffset, cursor);
          const indices = Math.ceil(triangles * 3 / 4) * 4;
          cursor += indices;
          if (flags & GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit) {
            const slots = data.readUInt16LE(cursor);
            // Independent physical C++ producer formula: header, u16 pairs,
            // u8 slot remap and 2-bit rotation codes, each word bounded.
            const bytes = 4 + 4 * Math.ceil(triangles / 2) + 4 * Math.ceil(slots / 4) + 4 * Math.ceil(triangles / 16);
            expected[data[46] === 0 ? 0 : 1] += bytes;
            cursor += bytes;
          }
        }
        assert.equal(Math.ceil(cursor / 16) * 16, data.readUInt32LE(56));
      }
    }
    const measured = accounting.geometry.packs.find(p => p.productId === product.productId);
    assert.ok(measured, "Physical accounting must include every real geometry Product");
    for (const [index, details] of [measured.leaf, measured.parent].entries()) {
      assert.equal(details.provokingBytes, expected[index], "Actual provoking tables must not be classified as padding");
      const attributes = ["positionBytes", "normalBytes", "tangentBytes", "tangentSignBytes", "uv0Bytes", "uv1Bytes", "colorBytes"].reduce((sum, key) => sum + details[key], 0);
      assert.equal(details.payloadBytes, attributes + details.triangleBytes + details.provokingBytes +
        details.meshletHeaderBytes + details.groupHeaderBytes + details.internalAlignmentBytes);
    }
    provokingTotal += expected[0] + expected[1];
  }
  assert.ok(provokingTotal > 0 && multiMeshlet > 0, "Real producer fixture must cover embedded provoking data and consecutive meshlets");
  assert.equal(accounting.geometry.leaf.provokingBytes + accounting.geometry.parent.provokingBytes, provokingTotal);
  let verified288 = false;
  let verified32Uv1 = false;
  let verifiedOpaqueZero = false;

  for (const row of geomProducts) {
    const prod = JSON.parse(await readBlob(row.id));
    const pack = await openOegPackV7(new MemoryRangeReadablePackV6(await readBlob(prod.metadata)));
    if (prod.opacityMicromaps === undefined) {
      assert.equal(prod.opacityMicromapBindings, undefined);
      assert.ok(pack.assets.every((a) => a.sourceTriangleCount === 8), "Opaque pack must emit 0 B OMM");
      verifiedOpaqueZero = true;
      continue;
    }
    assert.equal(prod.opacityMicromaps.length, pack.assets.length);
    assert.equal(prod.opacityMicromapBindings.length, pack.assets.length);
    for (let oi = 0; oi < pack.assets.length; oi++) {
      const ommId = prod.opacityMicromaps[oi];
      const binding = prod.opacityMicromapBindings[oi];
      assert.ok(typeof ommId === "string" && binding !== null);
      const ommBytes = await readBlob(ommId);
      const parsed = decodeSparseOpacityMicromapN3Strict(ommBytes, {
        expectedTriangleCount: pack.assets[oi].sourceTriangleCount,
        binding: validateReleaseOpacityMicromapBinding(binding, {
          productId: pack.header.productId,
          assetIndex: oi,
          assetId: pack.assets[oi].assetId,
          sourceTriangleCount: pack.assets[oi].sourceTriangleCount
        })
      });
      if (pack.assets[oi].sourceTriangleCount === 288) {
        assert.equal(binding.uvSet, 0);
        assert.equal(binding.addressU, "clamp-to-edge");
        assert.equal(binding.addressV, "clamp-to-edge");
        assert.ok(Math.abs(binding.alphaCutoff - 0.7) < 1e-6);
        // Verify original-triangle indexing across ALL 288 multi-meshlet CLOD triangles!
        const [a, b, c, d, e, f] = binding.uvAffine;
        let skips = 0, hits = 0, unknowns = 0;
        for (let t = 0; t < g0.triCount; t++) {
          const i0 = g0.indices[t * 3], i1 = g0.indices[t * 3 + 1], i2 = g0.indices[t * 3 + 2];
          const u0 = g0.uv0[i0 * 2], v0 = g0.uv0[i0 * 2 + 1];
          const u1 = g0.uv0[i1 * 2], v1 = g0.uv0[i1 * 2 + 1];
          const u2 = g0.uv0[i2 * 2], v2 = g0.uv0[i2 * 2 + 1];
          for (let s = 0; s < 64; s++) {
            const corners = swOmmSubtriCornersN3(s);
            const bu = (corners[0][0] + corners[1][0] + corners[2][0]) / 3;
            const bv = (corners[0][1] + corners[1][1] + corners[2][1]) / 3;
            const mu = u0 + (u1 - u0) * bu + (u2 - u0) * bv;
            const mv = v0 + (v1 - v0) * bu + (v2 - v0) * bv;
            const alpha = sampleAlphaBilinearIndependent(
              tex.width, tex.height, tex.rgba,
              a * mu + b * mv + e, c * mu + d * mv + f,
              "clamp-to-edge", "clamp-to-edge"
            );
            const st = evaluateSparseOmmN3Cpu(parsed.packedWords, t, bu, bv);
            if (st === SW_OMM_SUB_STATE.Transparent) {
              skips++;
              assert.ok(alpha < 0.7, `Multi-meshlet origTri ${t} sub ${s} false transparent skip (alpha=${alpha})`);
            } else if (st === SW_OMM_SUB_STATE.Opaque) {
              hits++;
              assert.ok(alpha >= 0.7, `Multi-meshlet origTri ${t} sub ${s} false opaque claim (alpha=${alpha})`);
            } else {
              unknowns++;
            }
          }
        }
        assert.ok(skips > 1000 && hits > 1000 && unknowns > 0,
          `Expected 288-tri multi-meshlet skips (${skips}), hits (${hits}), unknowns (${unknowns})`);
        verified288 = true;
      } else if (pack.assets[oi].sourceTriangleCount === 32) {
        assert.equal(binding.uvSet, 1);
        assert.equal(binding.addressU, "mirror-repeat");
        assert.equal(binding.addressV, "repeat");
        assert.ok(Math.abs(binding.alphaCutoff - 0.4) < 1e-6);
        let skips = 0, hits = 0;
        for (let t = 0; t < g1.triCount; t++) {
          const i0 = g1.indices[t * 3], i1 = g1.indices[t * 3 + 1], i2 = g1.indices[t * 3 + 2];
          const u0 = g1.uv1[i0 * 2], v0 = g1.uv1[i0 * 2 + 1];
          const u1 = g1.uv1[i1 * 2], v1 = g1.uv1[i1 * 2 + 1];
          const u2 = g1.uv1[i2 * 2], v2 = g1.uv1[i2 * 2 + 1];
          for (let s = 0; s < 64; s++) {
            const corners = swOmmSubtriCornersN3(s);
            const bu = (corners[0][0] + corners[1][0] + corners[2][0]) / 3;
            const bv = (corners[0][1] + corners[1][1] + corners[2][1]) / 3;
            const mu = u0 + (u1 - u0) * bu + (u2 - u0) * bv;
            const mv = v0 + (v1 - v0) * bu + (v2 - v0) * bv;
            const alpha = sampleAlphaBilinearIndependent(
              tex.width, tex.height, tex.rgba, mu, mv, "mirror-repeat", "repeat"
            );
            const st = evaluateSparseOmmN3Cpu(parsed.packedWords, t, bu, bv);
            if (st === SW_OMM_SUB_STATE.Transparent) {
              skips++;
              assert.ok(alpha < 0.4, `UV1 origTri ${t} sub ${s} false transparent skip (alpha=${alpha})`);
            } else if (st === SW_OMM_SUB_STATE.Opaque) {
              hits++;
              assert.ok(alpha >= 0.4, `UV1 origTri ${t} sub ${s} false opaque claim (alpha=${alpha})`);
            }
          }
        }
        assert.ok(skips > 100 && hits > 100);
        verified32Uv1 = true;
      }
    }
  }
  assert.ok(verified288 && verified32Uv1 && verifiedOpaqueZero, "Must verify all 3 geometry products");

  // 2. Verifier negative controls: rebuild release with tampered geometry-product / sw-omm-n3 payloads
  //    (with valid SHA-256 hashes!) to prove verifier NEVER passes on mere blob existence!
  let maskedGeomRow = null;
  let maskedGeomJson = null;
  for (const r of geomProducts) {
    const parsed = JSON.parse(await readBlob(r.id));
    if (Array.isArray(parsed.opacityMicromaps)) {
      maskedGeomRow = r;
      maskedGeomJson = parsed;
      break;
    }
  }
  assert.ok(maskedGeomRow && maskedGeomJson);
  const otherOmmRow = ommRows.find((r) => r.id !== maskedGeomJson.opacityMicromaps[0]);
  assert.ok(otherOmmRow);

  // Build helper that writes a valid-hash release directory with ONE mutated geometry-product / omm blob
  // so SHA-256 hash checks pass and ONLY semantic verification in verifyAssetRelease catches the defect!
  async function republishMutated(name, mutate) {
    const dir = join(root, `neg-${name}`);
    await mkdir(join(dir, "shards"), { recursive: true });
    await mkdir(join(dir, "locators"), { recursive: true });
    const clonedBlobs = [];
    const payloadMap = new Map();
    for (const r of verified.rows) {
      const buf = Buffer.from(await readBlob(r.id));
      clonedBlobs.push({
        id: r.id,
        bytes: buf.length,
        kind: r.kind,
        kinds: [...(r.kinds ?? [r.kind])],
        priority: r.priority ?? 1,
        decodedBytes: r.decodedBytes ?? buf.length
      });
      payloadMap.set(r.id, buf);
    }
    const ctx = {
      sceneId: verified.root.scene,
      geomRowId: maskedGeomRow.id,
      geomJson: structuredClone(maskedGeomJson),
      blobs: clonedBlobs,
      payloads: payloadMap,
      putBlob(buf, kind) {
        const id = sha256(buf);
        const existing = clonedBlobs.find((b) => b.id === id);
        if (!existing) {
          payloadMap.set(id, buf);
          clonedBlobs.push({ id, bytes: buf.length, kind, kinds: [kind], priority: 0, decodedBytes: buf.length });
        } else if (!existing.kinds.includes(kind)) {
          existing.kinds.push(kind);
        }
        return id;
      }
    };
    mutate(ctx);
    const newGeomBuf = Buffer.from(canonicalJson(ctx.geomJson));
    const newGeomId = ctx.putBlob(newGeomBuf, "geometry-product");
    const modelReplacements = new Map();
    for (const b of [...ctx.blobs]) {
      if (b.kind !== "model") continue;
      const m = JSON.parse(ctx.payloads.get(b.id));
      if (m.geometry !== ctx.geomRowId) continue;
      m.geometry = newGeomId;
      const mbuf = Buffer.from(canonicalJson(m));
      modelReplacements.set(b.id, ctx.putBlob(mbuf, "model"));
    }
    const sceneJson = JSON.parse(ctx.payloads.get(ctx.sceneId));
    sceneJson.models = sceneJson.models.map((mid) => modelReplacements.get(mid) ?? mid);
    const newSceneId = ctx.putBlob(Buffer.from(canonicalJson(sceneJson)), "scene");
    const liveBlobs = ctx.blobs.filter((b) => b.id !== ctx.geomRowId && !modelReplacements.has(b.id) && b.id !== ctx.sceneId);
    // Pack all live blobs into one immutable shard and write locator pages + release.json.
    const shardChunks = [];
    const offsets = new Map();
    let offset = 0;
    for (const b of liveBlobs) {
      const buf = ctx.payloads.get(b.id);
      offsets.set(b.id, offset);
      shardChunks.push(buf);
      offset += buf.length;
    }
    const shardBuf = Buffer.concat(shardChunks);
    const shardId = sha256(shardBuf);
    const shardUri = `shards/${shardId}.oepack`;
    await writeFile(join(dir, shardUri), shardBuf);
    const byPrefix = new Map();
    for (const b of liveBlobs) {
      const prefix = b.id.slice(0, 2);
      let group = byPrefix.get(prefix);
      if (!group) byPrefix.set(prefix, (group = []));
      group.push({
        id: b.id,
        bytes: b.bytes,
        uri: shardUri,
        offset: String(offsets.get(b.id)),
        objectBytes: String(shardBuf.length),
        kind: b.kind,
        kinds: b.kinds,
        decodedBytes: b.decodedBytes,
        priority: b.priority
      });
    }
    const locatorPages = {};
    for (const [prefix, rows] of [...byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      rows.sort((a, b) => a.id.localeCompare(b.id));
      const locBytes = writeReleaseLocators(rows);
      const locId = sha256(locBytes);
      const locUri = `locators/${locId}.bin`;
      await writeFile(join(dir, locUri), locBytes);
      locatorPages[prefix] = { uri: locUri, id: locId, bytes: locBytes.byteLength };
    }
    const content = {
      schema: "eengine-asset-release-v2",
      profile: "exact-soa4-query4-image5-scene1",
      scene: newSceneId,
      locatorPages,
      blobCount: liveBlobs.length,
      qualityEvaluated: false
    };
    const rootJson = { ...content, releaseId: sha256(canonicalJson(content)) };
    await writeFile(join(dir, "release.json"), canonicalJson(rootJson) + "\n");
    return dir;
  }

  // Neg A: V7 geometry page masquerading as sw-omm-n3 sidecar!
  const negV7 = await republishMutated("v7-as-omm", (ctx) => {
    ctx.geomJson.opacityMicromaps[0] = ctx.geomJson.pages[0].geometry;
  });
  await assert.rejects(verifyAssetRelease(negV7), /V7 geometry\/query\/metadata blob/);

  // Neg B: Missing opacityMicromapBindings ("only check blob exists" shortcut deleted!)
  const negNoBinding = await republishMutated("missing-binding", (ctx) => {
    delete ctx.geomJson.opacityMicromapBindings;
  });
  await assert.rejects(verifyAssetRelease(negNoBinding), /lacks matching opacityMicromapBindings/);

  // Neg C: Swapped OMM from the other asset (wrong triangle count, valid sw-omm-n3 blob!)
  const negWrongTri = await republishMutated("wrong-tri-omm", (ctx) => {
    ctx.geomJson.opacityMicromaps[0] = otherOmmRow.id;
  });
  await assert.rejects(verifyAssetRelease(negWrongTri), /triangleCount mismatch/);

  // Neg D: Wrong assetId / wrong generation productId in binding!
  const negWrongAsset = await republishMutated("wrong-asset-id", (ctx) => {
    ctx.geomJson.opacityMicromapBindings[0].assetId = "f".repeat(64);
  });
  await assert.rejects(verifyAssetRelease(negWrongAsset), /assetId mismatch/);

  const negWrongProd = await republishMutated("wrong-product-id", (ctx) => {
    ctx.geomJson.opacityMicromapBindings[0].productId = "0".repeat(64);
  });
  await assert.rejects(verifyAssetRelease(negWrongProd), /productId mismatch/);

  // Neg E: Corrupt binary sw-omm-n3 bytes with valid SHA-256 and kind="sw-omm-n3" (proves structural decode!)
  const negCorruptBytes = await republishMutated("corrupt-omm-bytes", (ctx) => {
    const garbage = Buffer.alloc(32, 0xaa);
    ctx.geomJson.opacityMicromaps[0] = ctx.putBlob(garbage, "sw-omm-n3");
  });
  await assert.rejects(verifyAssetRelease(negCorruptBytes), /Corrupt sw-omm-n3/);

  // Neg F: Slot length mismatch (extra null slot != pack.assets.length)
  const negSlotLen = await republishMutated("slot-length-mismatch", (ctx) => {
    ctx.geomJson.opacityMicromaps.push(null);
    ctx.geomJson.opacityMicromapBindings.push(null);
  });
  await assert.rejects(verifyAssetRelease(negSlotLen), /disagrees with pack assets/);

  // Neg G: Valid release opens cleanly via AssetReleaseScene (loader metadata sanity)
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (urlInput, init) => {
    const bytes = await readFile(join(output, new URL(urlInput).pathname));
    const range = new Headers(init?.headers).get("Range");
    if (!range) return new Response(bytes);
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return new Response(bytes.subarray(begin, end + 1), {
      status: 206,
      headers: {
        "Content-Range": `bytes ${begin}-${end}/${bytes.length}`,
        "Content-Length": String(end - begin + 1)
      }
    });
  };
  let releaseScene;
  try {
    releaseScene = await AssetReleaseScene.open("https://r107-omm.test/release.json");
    assert.equal(releaseScene.evidence().models, 0);
  } finally {
    await releaseScene?.close();
    globalThis.fetch = prevFetch;
  }
});
