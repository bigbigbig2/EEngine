/**
 * Coverage descriptors for card geometrization (implementation design §5.3, decisions I6, M1-3).
 *
 *   node engine/tools/vegetation/coverage-descriptor.mjs <scene.gltf> <out-dir> [--materials 2,3]
 *
 * For every alpha-tested (MASK) material, the alpha output of the material's own compiled
 * appearance program is evaluated by the engine's CPU interpreter (material/AlphaCoverage.ts)
 * at every texel of the program's largest coverage texture, and stored as a u8 coverage image
 * (`.ecov`, read by asset-core Cardify). Exact whenever alpha depends on that texture alone
 * (a 256-entry or masked-texel table); otherwise the other textures are sampled bilinearly
 * at the texel centre. Reducible = alpha depends only on one UV set through affine sample
 * coordinates and on texture samples; anything else stays MASK.
 * Requires `npm --prefix engine run build:test` and .local/offline-cook-deps (sharp).
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { offlineMaterialInputs } from "../offline-material-usage.mjs";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { selectAppearanceProductProgram } from "../../.test-dist/material/AppearanceGraphCompiler.js";

export const COVERAGE_DESCRIPTOR_SCHEMA = "eengine-vegetation-coverage-descriptors-v1";
// The coverage producer itself lives in the engine (material/AlphaCoverage.ts), so the Web cooker
// mesh SDF (GI P2-1c) evaluates alpha with the same code; this tool and offline-mask-coverage.mjs re-use it.
export {
  ECOV_MAGIC,
  ECOV_HEADER_BYTES,
  srgbToLinear,
  decodeTexel,
  sampleBilinear,
  encodeEcov,
  decodeEcov,
  evaluateCoverage
} from "../../.test-dist/material/AlphaCoverage.js";
import { encodeEcov, evaluateCoverage } from "../../.test-dist/material/AlphaCoverage.js";
const WRAP = new Map([[10497, 0], [33071, 1], [33648, 2]]);
const root = fileURLToPath(new URL("../../../", import.meta.url));

async function decodeImages(document, gltfPath, textureIndices) {
  const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");
  const cache = new Map();
  return async (textureIndex, decode) => {
    if (cache.has(textureIndex)) return cache.get(textureIndex);
    const texture = document.textures[textureIndex];
    const image = document.images[texture.source];
    const sampler = document.samplers?.[texture.sampler] ?? {};
    let pipeline = sharp(join(dirname(gltfPath), decodeURIComponent(image.uri))).rotate();
    if (decode === "srgb-rgb") pipeline = pipeline.toColourspace("srgb");
    const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 4) throw new Error("Coverage image must decode to RGBA");
    const decoded = {
      width: info.width, height: info.height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      wrapS: WRAP.get(sampler.wrapS ?? 10497) ?? 0, wrapT: WRAP.get(sampler.wrapT ?? 10497) ?? 0,
      sha256: createHash("sha256").update(data).digest("hex")
    };
    cache.set(textureIndex, decoded);
    return decoded;
  };
}

export async function buildCoverageDescriptors(gltfPath, outDir, onlyMaterials = null) {
  const document = JSON.parse(await readFile(gltfPath, "utf8"));
  const { sourceMaterials, materials, textureIndices } = offlineMaterialInputs(document);
  const load = await decodeImages(document, gltfPath, textureIndices);
  await mkdir(outDir, { recursive: true });
  const descriptors = [];
  for (let index = 0; index < (document.materials ?? []).length; ++index) {
    if (sourceMaterials[index].alphaMode !== "MASK" || (onlyMaterials && !onlyMaterials.has(index))) continue;
    const started = performance.now();
    const name = sourceMaterials[index].name ?? `material_${index}`;
    const cutoff = sourceMaterials[index].alphaCutoff ?? 0.5;
    const program = compileCanonicalMaterial(materials[index]).appearance;
    if (!program.outputs.alpha) {
      descriptors.push({ material: index, name, reducible: false, reason: "no alpha output" });
      continue;
    }
    const coverage = selectAppearanceProductProgram(program, { alpha: program.outputs.alpha });
    const images = new Map();
    for (const s of coverage.samples) {
      const t = textureIndices.get(s.binding.texture);
      if (t !== undefined) images.set(t, await load(t, s.binding.decode));
    }
    const result = evaluateCoverage({ coverage, textureIndexOf: (texture) => textureIndices.get(texture), images, cutoff });
    if (!result.reducible) {
      descriptors.push({ material: index, name, reducible: false, reason: result.reason });
      continue;
    }
    const ecov = encodeEcov({ ...result, cutoff });
    const file = `coverage-m${String(index).padStart(3, "0")}.ecov`;
    await writeFile(join(outDir, file), ecov);
    const covered = result.texels.reduce((n, v) => n + (v >= cutoff * 255 ? 1 : 0), 0);
    descriptors.push({
      material: index, name, reducible: true, file, sha256: createHash("sha256").update(ecov).digest("hex"),
      width: result.width, height: result.height, uvSet: result.uvSet, uvAffine: result.affine,
      wrap: [result.wrapU, result.wrapV], cutoff, exactness: result.exactness, samples: result.samples,
      coveredFraction: Number((covered / result.texels.length).toFixed(4)),
      sourceImages: [...images].map(([texture, image]) => ({ texture, width: image.width, height: image.height, rgbaSha256: image.sha256 })),
      milliseconds: Math.round(performance.now() - started)
    });
  }
  const manifest = { schema: COVERAGE_DESCRIPTOR_SCHEMA, gltf: gltfPath, descriptors };
  await writeFile(join(outDir, "coverage-descriptors.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gltfArg, outArg, ...rest] = process.argv.slice(2);
  if (!gltfArg || !outArg) throw new Error("usage: coverage-descriptor.mjs <scene.gltf> <out-dir> [--materials 2,3]");
  const flag = rest.indexOf("--materials");
  const only = flag >= 0 ? new Set(rest[flag + 1].split(",").map(Number)) : null;
  const manifest = await buildCoverageDescriptors(resolve(gltfArg), resolve(outArg), only);
  for (const d of manifest.descriptors)
    console.log(d.reducible ? `${d.material} ${d.name}: ${d.width}x${d.height} uv${d.uvSet} ${d.exactness} covered ${(d.coveredFraction * 100).toFixed(1)}% ${d.milliseconds} ms`
      : `${d.material} ${d.name}: NOT reducible (${d.reason})`);
}
