/** Material experiments for the one audited fern closure. Geometry is copied
 * byte for byte from the official exporter; these are not production recipes. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { contentHash, hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { foliageHashDomain } from "../../engine/tools/offline-foliage-profile.mjs";
import { resampleOfflineMipChain } from "../../engine/tools/offline-image-resample.mjs";

const [input, output] = process.argv.slice(2, 4).map(p => resolve(p));
const edge = Number(process.argv[4] ?? 4096);
assert(input && output && [4096, 2048].includes(edge),
  "pack-fern-material.mjs <extraction directory> <new output directory> [4096|2048]");
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const source = await json(join(input, "material-source.json"));
assert.equal(source.schema, "pine-fern-material-source-v1");
assert.equal(source.material, "fern_02");
assert.equal(source.mix_multiplier, .5);
const audited = await json(resolve("tools/pine-forest-audit/results-2026-11-14/textures.json"));
const frozen = new Map(audited.map(f => [resolve(f.path), f]));
const document = await json(join(input, source.geometry)), primitive = document.meshes[0].primitives[0];
assert.equal(document.meshes.length, 1);
assert.equal(document.meshes[0].primitives.length, 1);
assert.equal(document.accessors[primitive.indices].count, source.triangles * 3);
assert.deepEqual(Object.keys(primitive.attributes).sort(), ["NORMAL", "POSITION", "TANGENT", "TEXCOORD_0"]);
const entries = Object.entries(source.textures);
assert.deepEqual(entries.map(([role]) => role).sort(), ["alpha", "base", "normal", "roughness"]);
for (const [, f] of entries) {
  const expected = frozen.get(resolve(f.path));
  assert(expected, `Missing frozen source identity for ${f.path}`);
  assert.equal(f.sha256, expected.sha256);
  assert.equal(f.bytes, expected.bytes);
  assert.deepEqual(expected.source_semantics, [f.color_space]);
  assert.equal(await hashFile(f.path), f.sha256);
}
await mkdir(output);
const textureDirectory = join(output, "images");
await mkdir(textureDirectory);
const geometry = join(input, document.buffers[0].uri);
await copyFile(geometry, join(output, "geometry.bin"));
document.buffers[0].uri = "geometry.bin";

const decode = async role => {
  const image = sharp(await readFile(source.textures[role].path), { limitInputPixels: 4096 ** 2 });
  const metadata = await image.metadata();
  assert.equal(metadata.depth, "ushort", `${role} source precision changed`);
  assert.equal(metadata.hasProfile, false, `${role} requires an explicit ICC conversion`);
  const result = await image.toColourspace("rgb16").removeAlpha().raw({ depth: "ushort" })
    .toBuffer({ resolveWithObject: true });
  assert.equal(result.info.channels, 3);
  return { info: result.info, samples: new Uint16Array(result.data.buffer, result.data.byteOffset, result.data.byteLength / 2) };
};
const base = await decode("base"), alpha = await decode("alpha"), rough = await decode("roughness");
const { width, height } = alpha.info;
assert.equal(base.info.width, width); assert.equal(base.info.height, height);
const direct = Buffer.alloc(width * height * 4), closure = Buffer.alloc(direct.length);
const histogram = new Uint32Array(256), closureHistogram = new Uint32Array(256);
for (let i = 0; i < width * height; i++) {
  const src = 3 * i, dst = 4 * i, sample = alpha.samples[src];
  assert(alpha.samples[src + 1] === sample && alpha.samples[src + 2] === sample, "Alpha must be grayscale RGB");
  for (let c = 0; c < 3; c++) direct[dst + c] = closure[dst + c] = Math.round(base.samples[src + c] / 257);
  direct[dst + 3] = Math.round(sample / 257);
  const a = sample / 65535;
  const opacity = Math.round((a * (1 - .5 * a) + .5 * a) * 255);
  closure[dst + 3] = opacity;
  histogram[direct[dst + 3]]++;
  closureHistogram[opacity]++;
}
const metalRough = Buffer.alloc(rough.samples.length);
for (let i = 0; i < rough.samples.length; i += 3) {
  assert(rough.samples[i] === rough.samples[i + 1] && rough.samples[i] === rough.samples[i + 2], "Roughness must be grayscale RGB");
  metalRough[i] = 255; metalRough[i + 1] = Math.round(rough.samples[i] / 257); // AO is unbound, metallic is zero.
}
const outputs = {};
async function writeImage(name, bytes) {
  await writeFile(join(textureDirectory, name), bytes, { flag: "wx" });
  outputs[name] = { bytes: bytes.length, sha256: contentHash(bytes) };
}
let filter;
const executable = resolve(".local/image-resample-build/image-resample.exe");
if (edge < width) {
  filter = await json(executable + ".json");
  assert.equal(await hashFile(executable), filter.binaryHash);
  for (const [file, hash] of Object.entries(filter.inputs)) assert.equal(await hashFile(file), hash, file);
}
for (const [name, data] of [["base-mask.png", direct], ["base-opacity.png", closure]]) {
  const inputMip = { width, height, rgba: data };
  let level = inputMip;
  if (filter) {
    const scratch = join(output, name + "-resample");
    await mkdir(scratch);
    level = resampleOfflineMipChain(executable, scratch, inputMip, true, false).find(m => m.width === edge);
    assert(level && level.height === edge);
  }
  await writeImage(name, await sharp(level.rgba, { raw: { width: level.width, height: level.height, channels: 4 } }).png().toBuffer());
}
await writeImage("metal-rough.png", await sharp(metalRough, { raw: {
  width: rough.info.width, height: rough.info.height, channels: 3 } }).png().toBuffer());
await writeImage("normal.png", await readFile(source.textures.normal.path));

const profiles = [
  { name: "fixed-mask", image: "base-mask.png", alpha: "hard threshold of authored mask" },
  { name: "mean-opacity", image: "base-opacity.png", alpha: "inferred closure opacity quantized to UNORM8 before mip filtering",
    hash: { scale: .3, maxLod: 6, domain: foliageHashDomain(document) } }
];
const candidates = [];
for (const profile of profiles) {
  const candidate = structuredClone(document);
  candidate.meshes[0].primitives[0].material = 0;
  candidate.images = [profile.image, "metal-rough.png", "normal.png"].map(name => ({ uri: `images/${name}` }));
  candidate.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }];
  candidate.textures = candidate.images.map((_, index) => ({ source: index, sampler: 0 }));
  candidate.extensionsUsed = ["KHR_materials_ior"];
  candidate.materials = [{ name: "fern_02", alphaMode: "MASK", alphaCutoff: .5, doubleSided: true,
    pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 },
      metallicFactor: 0, roughnessFactor: 1 }, normalTexture: { index: 2 },
    extensions: { KHR_materials_ior: { ior: source.ior } },
    // Source Translucent weight varies with sampled a and uses diffuse tint.
    // Existing import exposes only a constant weight; the white multiplier
    // preserves tint from the sampled base color in StandardAppearanceGraph.
    extras: { eengineFoliage: { preserveCoverage: true, translucencyWeight: .5,
      ...(profile.hash ? { alphaHash: profile.hash } : {}) } } }];
  const path = join(output, profile.name + ".gltf");
  await writeFile(path, JSON.stringify(candidate), { flag: "wx" });
  candidates.push({ ...profile, path, sha256: await hashFile(path) });
}
const report = { schema: "pine-fern-material-candidates-v1", source, geometrySha256: await hashFile(geometry),
  baseDimensions: [edge, edge], outputs, filter, histogram: [...histogram], closureHistogram: [...closureHistogram],
  candidates, qualifications: [edge === width ? "4K inputs retained: isolates conversion from resize and compression choices" :
    "Only base-color and alpha resolution changed together; 4K normal/roughness, geometry, placements and coverage profile retained",
    "Base RGB, direct alpha and roughness are rounded from 16-bit to nearest UNORM8; normal file is copied unchanged",
    "Opacity hypothesis: 1 - (1-a)*(1-0.5*a). Baking before filtering does not commute with nonlinear evaluation",
    "No claim of Cycles BSDF equivalence: base-color-tinted thin transmission has constant weight and no dynamic mix attenuation",
    "alphaHash scale and mip cap are the existing demo pilot profile, not a tuned Pine Forest choice"] };
await writeFile(join(output, "candidates.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log({ candidates: candidates.map(x => x.name), outputs, triangles: source.triangles });
