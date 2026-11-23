/**
 * Coverage descriptors for card geometrization (implementation design §5.3, decisions I6, M1-3).
 *
 *   node engine/tools/vegetation/coverage-descriptor.mjs <scene.gltf> <out-dir> [--materials 2,3]
 *
 * For every alpha-tested (MASK) material, the alpha output of the material's own compiled
 * appearance program is evaluated by the engine's CPU interpreter (evaluateCompiledAppearance)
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
import { evaluateCompiledAppearance } from "../../.test-dist/material/AppearanceGraphEvaluation.js";

export const COVERAGE_DESCRIPTOR_SCHEMA = "eengine-vegetation-coverage-descriptors-v1";
export const ECOV_MAGIC = "ECOV0001";
export const ECOV_HEADER_BYTES = 56;
const WRAP = new Map([[10497, 0], [33071, 1], [33648, 2]]);
const root = fileURLToPath(new URL("../../../", import.meta.url));

export function srgbToLinear(value) {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Decoded texel [0..1]^4 for an appearance binding decode mode. */
export function decodeTexel(rgba, offset, decode) {
  const r = rgba[offset] / 255, g = rgba[offset + 1] / 255, b = rgba[offset + 2] / 255, a = rgba[offset + 3] / 255;
  return decode === "srgb-rgb" ? [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), a] : [r, g, b, a];
}

const wrapIndex = (i, n, mode) => {
  if (mode === 1) return Math.min(Math.max(i, 0), n - 1);
  if (mode === 2) {
    const p = 2 * n, m = ((i % p) + p) % p;
    return m < n ? m : p - 1 - m;
  }
  return ((i % n) + n) % n;
};

/** Bilinear sample of a decoded image at texture UV, glTF row-0-at-v=0 convention. */
export function sampleBilinear(image, u, v, decode) {
  const x = u * image.width - 0.5, y = v * image.height - 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
  const out = [0, 0, 0, 0];
  for (const [dx, dy, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]]) {
    if (w === 0) continue;
    const ix = wrapIndex(x0 + dx, image.width, image.wrapS), iy = wrapIndex(y0 + dy, image.height, image.wrapT);
    const texel = decodeTexel(image.rgba, (iy * image.width + ix) * 4, decode);
    for (let k = 0; k < 4; ++k) out[k] += texel[k] * w;
  }
  return out;
}

/** Affine map uv -> sample UV, recovered by probing and verified at extra points. */
function probeAffines(program, inputName, sampleIndexOf) {
  const captured = (uv) => {
    const seen = new Map();
    evaluateCompiledAppearance(program, {
      inputs: inputName ? { [inputName]: uv } : {},
      sample: (binding, transformed) => {
        seen.set(sampleIndexOf(binding), transformed);
        return [...binding.fallback].map((v) => Math.min(Math.max(v, binding.range.low), binding.range.high));
      }
    });
    return seen;
  };
  const p0 = captured([0, 0]), p1 = captured([1, 0]), p2 = captured([0, 1]);
  const affines = new Map();
  for (const [index, o] of p0) {
    const a = p1.get(index), b = p2.get(index);
    if (!a || !b) return null;
    affines.set(index, [a[0] - o[0], b[0] - o[0], a[1] - o[1], b[1] - o[1], o[0], o[1]]);
  }
  for (const uv of [[0.37, 0.81], [-1.25, 2.5], [0.5, -0.75], [3.0, 3.0]]) {
    const seen = captured(uv);
    for (const [index, m] of affines) {
      const t = seen.get(index);
      const u = m[0] * uv[0] + m[1] * uv[1] + m[4], v = m[2] * uv[0] + m[3] * uv[1] + m[5];
      if (!t || Math.abs(t[0] - u) > 1e-4 || Math.abs(t[1] - v) > 1e-4) return null;
    }
  }
  return affines;
}

function invertAffine([a, b, c, d, e, f]) {
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [d / det, -b / det, -c / det, a / det, (b * f - d * e) / det, (c * e - a * f) / det];
}

export function encodeEcov({ width, height, uvSet, wrapU, wrapV, cutoff, affine, texels }) {
  const bytes = new Uint8Array(ECOV_HEADER_BYTES + texels.length);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 8; ++i) bytes[i] = ECOV_MAGIC.charCodeAt(i);
  [width, height, uvSet, wrapU, wrapV].forEach((v, i) => view.setUint32(8 + i * 4, v, true));
  view.setFloat32(28, cutoff, true);
  affine.forEach((v, i) => view.setFloat32(32 + i * 4, v, true));
  bytes.set(texels, ECOV_HEADER_BYTES);
  return bytes;
}

/**
 * Evaluates one material's coverage program into a u8 image.
 * `images` maps glTF texture index -> { width, height, rgba, wrapS, wrapT }.
 */
export function evaluateCoverage({ coverage, textureIndexOf, images, cutoff }) {
  const inputs = coverage.inputs;
  if (inputs.length > 1) return { reducible: false, reason: `alpha reads ${inputs.length} inputs` };
  const input = inputs[0];
  // The UV set comes from the program's coordinate domains, not from the input's name.
  const domains = [...new Set(coverage.instructions.flatMap((instruction) => instruction.coordinateDomains ?? []))];
  if (input && (input.width !== 2 || input.domain !== "surface" || domains.length !== 1 || !["uv0", "uv1"].includes(domains[0])))
    return { reducible: false, reason: `alpha reads input '${input.name}' outside one UV set` };
  const uvSet = domains[0] === "uv1" ? 1 : 0;
  if (coverage.productReads?.length) return { reducible: false, reason: "alpha reads a baked appearance product" };
  const samples = coverage.samples;
  const sampleIndexOf = (binding) => samples.findIndex((s) => s.binding === binding);
  if (samples.length === 0) {
    const value = evaluateCompiledAppearance(coverage, { inputs: input ? { [input.name]: [0, 0] } : {}, sample: () => [1, 1, 1, 1] }).alpha[0];
    return { reducible: true, constant: value, width: 1, height: 1, uvSet: 0, wrapU: 0, wrapV: 0, affine: [1, 0, 0, 1, 0, 0],
      texels: Uint8Array.of(Math.round(Math.min(Math.max(value, 0), 1) * 255)), exactness: "constant", samples: [] };
  }
  const affines = probeAffines(coverage, input?.name, sampleIndexOf);
  if (!affines || affines.size !== samples.length) return { reducible: false, reason: "sample coordinates are not affine in the UV input" };
  const sampleInfo = samples.map((s, index) => ({ index, texture: textureIndexOf(s.binding.texture), readMask: s.readMask, decode: s.binding.decode, affine: affines.get(index) }));
  if (sampleInfo.some((s) => s.texture === undefined || !images.has(s.texture))) return { reducible: false, reason: "alpha samples an unknown texture" };
  const primary = sampleInfo.reduce((best, s) => {
    const a = images.get(s.texture), b = images.get(best.texture);
    return a.width * a.height > b.width * b.height ? s : best;
  });
  const inverse = invertAffine(primary.affine);
  if (!inverse) return { reducible: false, reason: "primary sample coordinates are singular" };
  const image = images.get(primary.texture);
  const W = image.width, H = image.height;
  const texels = new Uint8Array(W * H);
  const quantize = (alpha) => Math.round(Math.min(Math.max(alpha, 0), 1) * 255);
  const evaluateAt = (uv, sampleOverride) =>
    evaluateCompiledAppearance(coverage, {
      inputs: input ? { [input.name]: uv } : {},
      sample: (binding, transformed) => {
        const index = sampleIndexOf(binding);
        if (index === primary.index && sampleOverride) return sampleOverride;
        return sampleBilinear(images.get(sampleInfo[index].texture), transformed[0], transformed[1], binding.decode);
      }
    }).alpha[0];
  const texelUv = (x, y) => {
    const u = (x + 0.5) / W, v = (y + 0.5) / H;
    return [inverse[0] * u + inverse[1] * v + inverse[4], inverse[2] * u + inverse[3] * v + inverse[5]];
  };
  let exactness;
  if (samples.length === 1) {
    // Alpha is a function of the primary texel only: memoize on the channels it reads.
    exactness = "texel-table";
    const memo = new Map();
    const mask = primary.readMask;
    for (let y = 0; y < H; ++y)
      for (let x = 0; x < W; ++x) {
        const at = (y * W + x) * 4;
        let key = 0;
        for (let k = 0; k < 4; ++k) if (mask & (1 << k)) key = key * 256 + image.rgba[at + k];
        let value = memo.get(key);
        if (value === undefined) {
          value = quantize(evaluateAt(texelUv(x, y), decodeTexel(image.rgba, at, primary.decode)));
          memo.set(key, value);
        }
        texels[y * W + x] = value;
      }
  } else {
    exactness = "texel-centre";
    for (let y = 0; y < H; ++y)
      for (let x = 0; x < W; ++x) {
        const at = (y * W + x) * 4;
        texels[y * W + x] = quantize(evaluateAt(texelUv(x, y), decodeTexel(image.rgba, at, primary.decode)));
      }
  }
  return {
    reducible: true, width: W, height: H, uvSet,
    wrapU: image.wrapS, wrapV: image.wrapT, affine: primary.affine, texels, exactness,
    samples: sampleInfo.map(({ texture, readMask, decode, affine }) => ({ texture, readMask, decode, affine }))
  };
}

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
