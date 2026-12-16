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
import { buildSparseOpacityMicromapN3 } from "../.test-dist/geometry/SparseOpacityMicromap.js";
import { compileCanonicalMaterial } from "../.test-dist/material/CanonicalMaterial.js";
import { selectAppearanceProductProgram } from "../.test-dist/material/AppearanceGraphCompiler.js";
import { gltfTextureSourceIndex } from "../.test-dist/loaders/gltf/GltfTextureSource.js";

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

/**
 * M1 offline N=3 SW-OMM baker from a domain's indices, UVs, and cooked `.ecov` coverage blob.
 * Returns raw little-endian `Uint8Array` bytes for `eengine-geometry-release-v1` `opacityMicromaps`, or `null`.
 */
export function bakeOfflineMaskOmmN3({ indices, uvs, ecovBytes }) {
  if (!indices || indices.length < 3 || !uvs || !ecovBytes || ecovBytes.byteLength < 56) {
    return null;
  }
  const cov = decodeEcov(ecovBytes);
  const [a, b, tx, c, d, ty] = cov.affine;
  const isIdentity = a === 1 && b === 0 && tx === 0 && c === 0 && d === 1 && ty === 0;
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
