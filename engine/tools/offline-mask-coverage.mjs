/**
 * Alpha coverage of the MASK materials used by an offline geometry cook (GI P2-1b,
 * docs/design/eengine-gi-2026-11.md).
 *
 * For every MASK material, the alpha output of the material's own compiled appearance program is
 * evaluated per texel of its largest coverage texture into a u8 `.ecov` image: the same producer
 * (evaluateCoverage) and format the vegetation card geometrization uses. The native pack writer
 * cuts the material's MASK triangles along that contour before computing the mesh SDF.
 *
 * Each image is an immutable CAS action keyed by the glTF material, its sampled textures and
 * samplers, the encoded image bytes and the evaluator sources, so restoring an assembly from a
 * checkpoint reads metadata only.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contentHash } from "./asset-compiler-store.mjs";
import { readOfflineSourceImage } from "./offline-source-image.mjs";
import { decodeOfflineImageBase } from "./offline-image-canonical.mjs";
import { evaluateCoverage, encodeEcov, decodeEcov } from "./vegetation/coverage-descriptor.mjs";
import {
  buildSparseOpacityMicromapN3,
  decodeSparseOpacityMicromapN3Strict
} from "../.test-dist/geometry/SparseOpacityMicromap.js";
import { compileCanonicalMaterial } from "../.test-dist/material/CanonicalMaterial.js";
import { selectAppearanceProductProgram } from "../.test-dist/material/AppearanceGraphCompiler.js";
import { gltfTextureSourceIndex } from "../.test-dist/loaders/gltf/GltfTextureSource.js";
import { assetBlockChecksum } from "../.test-dist/assets/AssetBlocks.js";
import { decodeGroupHeaderV4 } from "../.test-dist/assets/GeometryAbiV4.js";
import {
  decodeMeshletHeaderV5,
  GEOMETRY_V5_ASSET_FLAGS,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES
} from "../.test-dist/assets/GeometryAbiV5.js";
import {
  decodeGeometryQueryPage,
  geometryQueryPrimitiveIdentity
} from "../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { descriptorFromOegPack } from "../.test-dist/assets/geometry-product/OegPackDescriptor.js";
import { inspectOfflineProvokingMeshlet8Bit } from "../.test-dist/geometry/ProvokingMeshlet8Bit.js";

/** glTF sampler wrap -> ECOV wrap (CoverageWrapV5: 0 repeat, 1 clamp, 2 mirror). */
const WRAP = new Map([
  [10497, 0],
  [33071, 1],
  [33648, 2]
]);
const EVALUATOR_SOURCES = [
  "./offline-mask-coverage.mjs",
  "./vegetation/coverage-descriptor.mjs",
  "../.test-dist/material/AlphaCoverage.js",
  "../.test-dist/material/CanonicalMaterial.js",
  "../.test-dist/material/AppearanceGraphCompiler.js",
  "../.test-dist/material/AppearanceGraphEvaluation.js"
];

/**
 * Map from glTF material index to its coverage:
 *   { reducible: true, id, bytes, uvSet, width, height, exactness, coveredFraction }  (id / bytes: CAS blob of the .ecov)
 *   { reducible: false, reason }  (the pack writer keeps that material's MASK triangles excluded)
 * Only MASK materials referenced by catalog tasks appear.
 */
export async function offlineMaskCoverages({ catalog, materialInputs, store, signal }) {
  const document = catalog.document;
  const { sourceMaterials, materials, textureIndices } = materialInputs;
  const masked = [...new Set(catalog.tasks.map((task) => task.material))]
    .filter((index) => Number.isInteger(index) && sourceMaterials[index]?.alphaMode === "MASK")
    .sort((a, b) => a - b);
  const result = new Map();
  if (masked.length === 0) return result;
  const tools = {};
  for (const name of EVALUATOR_SOURCES) tools[name] = contentHash(await readFile(new URL(name, import.meta.url)));
  for (const index of masked) {
    signal?.throwIfAborted();
    const cutoff = sourceMaterials[index].alphaCutoff ?? 0.5;
    const program = compileCanonicalMaterial(materials[index]).appearance;
    if (!program.outputs.alpha) {
      result.set(index, { reducible: false, reason: "no alpha output" });
      continue;
    }
    const coverage = selectAppearanceProductProgram(program, { alpha: program.outputs.alpha });
    const sampled = new Map();
    for (const sample of coverage.samples) {
      const texture = textureIndices.get(sample.binding.texture);
      if (texture !== undefined && !sampled.has(texture)) sampled.set(texture, sample.binding.decode);
    }
    if (coverage.samples.some((sample) => textureIndices.get(sample.binding.texture) === undefined)) {
      result.set(index, { reducible: false, reason: "alpha samples an unknown texture" });
      continue;
    }
    const sources = [];
    for (const [texture, decode] of [...sampled].sort((a, b) => a[0] - b[0])) {
      const imageIndex = gltfTextureSourceIndex(document.textures[texture], document.images?.length ?? 0);
      const imageSource = catalog.imageSources[imageIndex];
      if (!imageSource) throw new Error(`MASK material ${index} samples a missing source image`);
      const encoded = await readOfflineSourceImage(imageSource, signal);
      const sampler = document.samplers?.[document.textures[texture].sampler] ?? {};
      sources.push({ texture, decode, imageSource, encoded, sampler });
    }
    const action = await store.action(
      {
        stage: "offline-mask-coverage-v1",
        tools,
        recipe: {
          material: sourceMaterials[index],
          cutoff,
          textures: sources.map(({ texture, decode, imageSource, sampler }) => ({
            texture,
            decode,
            mimeType: imageSource.mimeType,
            wrapS: sampler.wrapS ?? 10497,
            wrapT: sampler.wrapT ?? 10497
          }))
        },
        inputs: sources.map((source) => contentHash(source.encoded)),
        dependencies: []
      },
      async (work) => {
        const images = new Map();
        for (const { texture, decode, imageSource, encoded, sampler } of sources) {
          // Same decode action (and cache entry) as the material texture cook of this image.
          const base = await decodeOfflineImageBase(
            { mimeType: imageSource.mimeType, options: { semantic: decode === "srgb-rgb" ? "color-rgba" : "data-rgba" } },
            encoded
          );
          images.set(texture, {
            width: base.width,
            height: base.height,
            rgba: base.rgba,
            wrapS: WRAP.get(sampler.wrapS ?? 10497) ?? 0,
            wrapT: WRAP.get(sampler.wrapT ?? 10497) ?? 0
          });
        }
        const evaluated = evaluateCoverage({ coverage, textureIndexOf: (texture) => textureIndices.get(texture), images, cutoff });
        if (!evaluated.reducible) return { files: [], value: { reducible: false, reason: evaluated.reason } };
        await writeFile(join(work, "coverage.ecov"), encodeEcov({ ...evaluated, cutoff }));
        const threshold = cutoff * 255;
        let covered = 0;
        for (const value of evaluated.texels) if (value >= threshold) covered++;
        return {
          files: ["coverage.ecov"],
          value: {
            reducible: true,
            uvSet: evaluated.uvSet,
            width: evaluated.width,
            height: evaluated.height,
            exactness: evaluated.exactness,
            coveredFraction: covered / evaluated.texels.length
          }
        };
      }
    );
    if (!action.value.reducible) {
      result.set(index, { reducible: false, reason: action.value.reason });
      continue;
    }
    const blob = action.outputs.find((output) => output.name === "coverage.ecov");
    if (!blob) throw new Error("MASK coverage action has no image output");
    result.set(index, { ...action.value, id: blob.id, bytes: blob.bytes });
  }
  return result;
}

/** The CAS blob id of a domain's MASK coverage, or null (opaque, blend, or not reducible). */
export function domainMaskCoverage(coverages, domain) {
  const coverage = coverages.get(domain.task.material);
  return coverage?.reducible ? coverage.id : null;
}

/** Writes the domain's coverage into an assembly work directory and returns its path, or "-". */
export async function stageDomainMaskCoverage(coverages, domain, store, work) {
  const coverage = coverages.get(domain.task.material);
  if (!coverage?.reducible) return "-";
  const path = join(work, `coverage-${coverage.id}.ecov`);
  await writeFile(path, await store.readBlob(coverage.id, coverage.bytes));
  return path;
}

const WRAP_TO_ADDRESS = ["repeat", "clamp-to-edge", "mirror-repeat"];
const INVALID_ID = 0xffffffff;
const ASSET_DOMAIN_MASK = GEOMETRY_V5_ASSET_FLAGS.assemblyDomain | GEOMETRY_V5_ASSET_FLAGS.scatterPatch;

let offlineGeometryZstdPromise;
async function offlineGeometryZstdDecoder() {
  if (!offlineGeometryZstdPromise) {
    offlineGeometryZstdPromise = (async () => {
      const manifest = JSON.parse(
        await readFile(new URL("../.test-dist/assets/codec/vendor/geometry-zstd/source.json", import.meta.url), "utf8")
      );
      const wasm = new Uint8Array(
        await readFile(new URL("../.test-dist/assets/codec/vendor/geometry-zstd/geometry_zstd.wasm", import.meta.url))
      );
      if (contentHash(wasm) !== manifest.hashes["geometry_zstd.wasm"] || manifest.memoryBytes !== 4194304) {
        throw new Error("Offline Geometry Zstd binary identity mismatch");
      }
      const { default: create } = await import("../.test-dist/assets/codec/vendor/geometry-zstd/geometry_zstd.js");
      return create({ wasmBinary: wasm });
    })().catch((error) => {
      offlineGeometryZstdPromise = undefined;
      throw error;
    });
  }
  return offlineGeometryZstdPromise;
}

async function decodeOfflineAssetBlock(block, encoded) {
  if (
    encoded.byteLength !== block.encodedBytes ||
    assetBlockChecksum(encoded) !== block.checksum ||
    contentHash(encoded) !== block.blobId
  ) {
    throw new Error("Asset block content identity mismatch");
  }
  if (block.codec === 0) {
    return encoded.slice();
  }
  const module = await offlineGeometryZstdDecoder();
  const input = module._malloc(encoded.length);
  const output = module._malloc(block.decodedBytes);
  if (!input || !output) {
    if (input) module._free(input);
    if (output) module._free(output);
    throw new RangeError("Offline Geometry Zstd heap exhausted");
  }
  try {
    module.HEAPU8.set(encoded, input);
    const result =
      block.codec === 2
        ? module._geometry_mesh_zstd_decode(input, encoded.length, output, block.decodedBytes)
        : module._geometry_zstd_decode(input, encoded.length, output, block.decodedBytes);
    if (result !== 0) {
      throw new Error(`Offline Geometry Zstd frame rejected (${result})`);
    }
    return module.HEAPU8.slice(output, output + block.decodedBytes);
  } finally {
    module._free(output);
    module._free(input);
  }
}

/** Exact IEEE-754 float16 -> float32 decode matching WGSL `unpack2x16float` (`frame_vertex_uv_v5`). */
function decodeFloat16(bits) {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * mant * 5.960464477539063e-8; // 2^-24
  if (exp === 31) return mant === 0 ? sign * Infinity : NaN;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/**
 * Offline N=3 SW-OMM baker from original-triangle-ordered indices, UVs, and cooked `.ecov` coverage blob.
 * Applies the canonical ECOV affine `[a, b, c, d, e, f]` (`u' = a*u + b*v + e`, `v' = c*u + d*v + f`,
 * matching `AlphaCoverage.ts` and `Cardify.cpp`), exact wrap modes, and cutoff.
 * Returns raw little-endian `Uint8Array` bytes for `eengine-geometry-release-v1` `opacityMicromaps`, or `null`.
 */
export function bakeOfflineMaskOmmN3({ indices, uvs, ecovBytes }) {
  if (!indices || indices.length < 3 || !uvs || !ecovBytes || ecovBytes.byteLength < 56) {
    return null;
  }
  const cov = decodeEcov(ecovBytes);
  const [a, b, c, d, tx, ty] = cov.affine;
  const isIdentity = a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0;
  let transformedUvs = uvs;
  if (!isIdentity) {
    transformedUvs = new Float32Array(uvs.length);
    for (let i = 0; i < uvs.length; i += 2) {
      const u = uvs[i];
      const v = uvs[i + 1];
      transformedUvs[i] = a * u + b * v + tx;
      transformedUvs[i + 1] = c * u + d * v + ty;
    }
  }
  const omm = buildSparseOpacityMicromapN3({
    indices,
    uvs: transformedUvs,
    alphaSource: {
      width: cov.width,
      height: cov.height,
      data: cov.texels,
      stride: 1,
      alphaOffset: 0,
      addressU: WRAP_TO_ADDRESS[cov.wrapU] ?? "repeat",
      addressV: WRAP_TO_ADDRESS[cov.wrapV] ?? "repeat"
    },
    alphaCutoff: cov.cutoff ?? 0.5,
    isAlphaTested: true
  });
  if (omm.packedWords.length === 0) return null;
  return new Uint8Array(omm.packedWords.buffer, omm.packedWords.byteOffset, omm.packedWords.byteLength).slice();
}

/**
 * Bakes verifiable `sw-omm-n3` sidecar bytes + bindings for every MASK asset in an OEGPACK 7 pack.
 *
 * Extracts the exact leaf meshlets (`refineGroupId === 0xffffffff`) and their bijective original-triangle
 * IDs from the pack's own `geometry` + `query` blocks (`OQP5`), restoring the exact unrotated corner order
 * `(v0, v1, v2)` and V5 f16 UV set (`uv0` / `uv1`) that GPU CWBVH-8 and Native coverage consume.
 */
export async function bakePackOpacityMicromapsN3({ pack, readBlockBytes, assetCoverages }) {
  const assetCount = pack.assets.length;
  if (!Array.isArray(assetCoverages) || assetCoverages.length !== assetCount) {
    throw new Error("Pack SW-OMM baker requires one coverage entry or null per pack asset");
  }
  const results = new Array(assetCount).fill(null);
  const activeAssets = new Map();
  for (let assetIndex = 0; assetIndex < assetCount; assetIndex++) {
    const entry = assetCoverages[assetIndex];
    if (!entry) continue;
    const asset = pack.assets[assetIndex];
    if (!asset || (asset.flags & ASSET_DOMAIN_MASK) !== 0 || asset.sourceTriangleCount === 0) continue;
    const cov = decodeEcov(entry.ecovBytes);
    if (cov.uvSet !== 0 && cov.uvSet !== 1) continue;
    activeAssets.set(assetIndex, {
      asset,
      cov,
      ecovBytes: entry.ecovBytes,
      ecovHash: entry.ecovHash,
      triCount: asset.sourceTriangleCount,
      seen: new Uint8Array(Math.ceil(asset.sourceTriangleCount / 8)),
      seenCount: 0,
      indices: new Uint32Array(asset.sourceTriangleCount * 3),
      uvs: [],
      missingUv: false
    });
  }
  if (activeAssets.size === 0) return results;

  const descriptor = descriptorFromOegPack(pack);
  const qView = new DataView(pack.queryIndex.buffer, pack.queryIndex.byteOffset, pack.queryIndex.byteLength);
  // Decode only pages that contain at least one group owned by an active MASK asset.
  const pageIds = new Set();
  for (const [assetIndex, state] of activeAssets) {
    const end = state.asset.groupBegin + state.asset.groupCount;
    for (let g = state.asset.groupBegin; g < end; g++) {
      const group = pack.groups[g];
      if (!group || group.pageId === INVALID_ID) continue;
      pageIds.add(group.pageId);
    }
  }
  for (const pageId of [...pageIds].sort((a, b) => a - b)) {
    const page = pack.pages[pageId];
    const encodedGeom = await readBlockBytes(page.geometry);
    const encodedQuery = await readBlockBytes(page.query);
    const decodedGeom = await decodeOfflineAssetBlock(page.geometry, encodedGeom);
    const decodedQuery = await decodeOfflineAssetBlock(page.query, encodedQuery);
    const queryBuf = decodedQuery.buffer.slice(decodedQuery.byteOffset, decodedQuery.byteOffset + decodedQuery.byteLength);
    const queryPage = decodeGeometryQueryPage(descriptor, pageId, queryBuf);
    const pageView = new DataView(decodedGeom.buffer, decodedGeom.byteOffset, decodedGeom.byteLength);

    for (let g = page.firstGroup; g < page.firstGroup + page.groupCount; g++) {
      const group = pack.groups[g];
      if (!group || group.pageId !== pageId) continue;
      const owner = qView.getUint32(128 + g * 64 + 4, true);
      const state = activeAssets.get(owner);
      if (!state || state.missingUv) continue;
      const clusterBegin = qView.getUint32(128 + g * 64 + 8, true);
      const gOff = group.offsetInDecodedPage;
      const header = decodeGroupHeaderV4(pageView, gOff);
      const format = pack.vertexFormats[header.vertexFormatId];
      const requiredUvBit = state.cov.uvSet === 0 ? 8 : 16;
      if (!format || (format.attributeMask & requiredUvBit) === 0) {
        state.missingUv = true;
        continue;
      }
      const uvOffset = state.cov.uvSet === 0 ? format.uv0Offset : format.uv1Offset;
      for (let m = 0; m < header.meshletCount; m++) {
        const meshlet = decodeMeshletHeaderV5(pageView, gOff + header.meshletHeaderOffset + m * GEOMETRY_V5_MESHLET_HEADER_BYTES);
        if (meshlet.refineGroupId !== INVALID_ID) continue;
        const cluster = clusterBegin + m;
        const n = meshlet.vertexCount;
        const uvBase = gOff + meshlet.vertexByteOffset + uvOffset * n;
        const vertBase = state.uvs.length / 2;
        for (let v = 0; v < n; v++) {
          const word = pageView.getUint32(uvBase + v * 4, true);
          state.uvs.push(decodeFloat16(word & 0xffff), decodeFloat16(word >>> 16));
        }
        const triBase = gOff + meshlet.triangleByteOffset;
        const vertexAt = gOff + header.vertexDataOffset;
        const nextMeshlet = m + 1 < header.meshletCount
          ? decodeMeshletHeaderV5(pageView, gOff + header.meshletHeaderOffset + (m + 1) * GEOMETRY_V5_MESHLET_HEADER_BYTES)
          : null;
        const triangleLimit = nextMeshlet ? gOff + nextMeshlet.triangleByteOffset : vertexAt;
        if (
          triBase < gOff + header.triangleDataOffset || triangleLimit > vertexAt ||
          vertexAt > gOff + group.payloadBytes || vertexAt > pageView.byteLength ||
          triBase + meshlet.triangleCount * 3 > triangleLimit
        ) throw new Error("SW-OMM leaf triangle extent escapes its group");
        const hasProvoking = (meshlet.flags & GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit) !== 0;
        const provoking = hasProvoking
          ? inspectOfflineProvokingMeshlet8Bit(pageView, triBase, meshlet.triangleCount, n, triangleLimit)
          : undefined;
        if (hasProvoking && (!provoking || provoking.totalSlots > meshlet.triangleCount + n - 1 ||
          provoking.clonedProvokingCount >= meshlet.triangleCount)) {
          throw new Error("SW-OMM leaf provoking extent is invalid");
        }
        for (let t = 0; t < meshlet.triangleCount; t++) {
          const origTri = geometryQueryPrimitiveIdentity(queryPage, cluster, t);
          if (origTri >= state.triCount || (state.seen[origTri >>> 3] & (1 << (origTri & 7))) !== 0) {
            throw new Error(
              `Pack ${pack.header.productId} asset ${owner} exact leaf mapping is not bijective (tri=${origTri}, count=${state.triCount})`
            );
          }
          state.seen[origTri >>> 3] |= 1 << (origTri & 7);
          state.seenCount++;
          // The producer restores the exact source order before serialization,
          // then its optional offline provoking encoder cyclically rotates it.
          // Recover the source corners from the persisted 2-bit rotation so OMM
          // coverage is indexed in the same barycentric basis as Native queries.
          const rotation = provoking
            ? (pageView.getUint32(provoking.rotCodesByteOffset + 4 * (t >>> 4), true) >>> ((t & 15) * 2)) & 3
            : 0;
          if (rotation === 3) throw new Error("SW-OMM leaf has an invalid provoking rotation");
          for (let corner = 0; corner < 3; corner++) {
            const index = decodedGeom[triBase + t * 3 + (corner + 3 - rotation) % 3];
            if (index >= n) throw new Error("SW-OMM leaf triangle index is invalid");
            state.indices[origTri * 3 + corner] = vertBase + index;
          }
        }
      }
    }
  }

  for (const [assetIndex, state] of activeAssets) {
    if (state.missingUv) continue;
    if (state.seenCount !== state.triCount) {
      throw new Error(
        `Pack ${pack.header.productId} asset ${assetIndex} exact leaves omitted original triangles (${state.seenCount} != ${state.triCount})`
      );
    }
    const bytes = bakeOfflineMaskOmmN3({
      indices: state.indices,
      uvs: Float32Array.from(state.uvs),
      ecovBytes: state.ecovBytes
    });
    if (!bytes) continue;
    decodeSparseOpacityMicromapN3Strict(bytes, { expectedTriangleCount: state.triCount });
    results[assetIndex] = {
      bytes,
      binding: {
        productId: pack.header.productId,
        assetIndex,
        assetId: state.asset.assetId,
        sourceTriangleCount: state.triCount,
        uvSet: state.cov.uvSet,
        alphaCutoff: state.cov.cutoff,
        addressU: WRAP_TO_ADDRESS[state.cov.wrapU] ?? "repeat",
        addressV: WRAP_TO_ADDRESS[state.cov.wrapV] ?? "repeat",
        uvAffine: [...state.cov.affine],
        coverageHash: state.ecovHash
      }
    };
  }
  return results;
}
