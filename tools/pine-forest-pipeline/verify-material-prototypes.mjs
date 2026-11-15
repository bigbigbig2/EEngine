/** Collect authenticated bounded material experiments; never infer a forest qualification. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { readImagePayloadIndex } from "../../engine/tools/image-payloads.mjs";

const [pipeline, nativeRoot, output] = process.argv.slice(2).map(p => resolve(p));
assert(pipeline && nativeRoot && output);
const json = async path => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const reference = async path => ({ path: resolve(path), bytes: (await stat(path)).size, sha256: await hashFile(path) });
const source = join(pipeline, "..", "polyhaven_pine_fir_forest.blend");
assert.equal(await hashFile(source), "fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb");
const experiments = {};
for (const [kind, folder, triangles, cases, candidates] of [
  ["bark", "bark-material-screen-v6", 23170, 4, 5],
  ["needle", "needle-material-screen-v3", 4312, 5, 4]
]) {
  const root = join(pipeline, folder), report = await json(join(root, "comparison.json"));
  const resources = await json(join(root, "resources.json"));
  assert.equal(report.triangles, triangles);
  assert.equal(report.results.length, cases * candidates);
  assert.equal(resources.exit_code, 0); assert.equal(resources.failure, null);
  assert.equal(resources.script_sha256, resources.script_sha256_at_exit);
  assert.equal(await hashFile(report.source_snapshot), report.source_sha256);
  assert(report.results.every(r => r.finite && Number.isFinite(r.linear_rgb_relative_l1)));
  const groups = Object.groupBy(report.results, r => r.candidate);
  const screens = Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, {
    maxLinearRgbRelativeL1: Math.max(...rows.map(r => r.linear_rgb_relative_l1)),
    minIou: Math.min(...rows.map(r => r.silhouette_iou)),
    maxAbsCoverageError: Math.max(...rows.map(r => Math.abs(r.coverage_relative_error))),
    shadow: rows.find(r => r.case === "shadow")
  }]));
  if (kind === "needle") {
    assert(screens["coverage-compensated"].maxLinearRgbRelativeL1 < 1e-6);
    assert.equal(screens["coverage-compensated"].minIou, 1);
    assert(screens["coverage-gated"].maxLinearRgbRelativeL1 > .02, "Retain the original gating failure");
  } else {
    assert(groups["explicit-bump-after-normal"].find(r => r.case === "near").linear_rgb_relative_l1 > .4);
    assert(groups["baked-source-final-normal"].find(r => r.case === "near").linear_rgb_relative_l1 > .5);
  }
  experiments[kind] = { ...report, resources, screens, reference: await reference(join(root, "comparison.json")) };
}
const gpuPaths = [resolve(".local/pine-material-pilot/gpu-result-compensated.json"), join(nativeRoot, "renderer-result-v8.json")];
const gpu = [];
for (const path of gpuPaths) {
  const report = await json(path);
  assert.equal(report.status, "passed");
  assert.equal(await hashFile(report.oracleFile), report.oracleSha256);
  assert.equal(report.error, null);
  const images = [];
  for (const image of Array.isArray(report.summary.images) ? report.summary.images : []) {
    const file = join(nativeRoot, image.name + ".png");
    assert.equal(Buffer.compare(await readFile(file), Buffer.from(image.png, "base64")), 0);
    images.push({ name: image.name, ...await reference(file) });
  }
  const { images: ignoredImages, ...summary } = report.summary;
  gpu.push({ ...summary, images,
    ...(!Array.isArray(ignoredImages) ? { inputImages: ignoredImages } : {}),
    source: await reference(path), build: report.buildIdentity,
    oracleSha256: report.oracleSha256, adapter: report.adapter, chrome: report.chrome.version });
}
const pilot = await json(join(nativeRoot, "pilot.json")), products = [];
for (const [role, product] of Object.entries(pilot.products)) {
  const folder = join(nativeRoot, role), index = await readImagePayloadIndex(folder);
  const receipt = await json(join(folder, "directory.json.receipt.json"));
  assert.equal(await hashFile(join(nativeRoot, "source", role + ".png")), product.sourceSha256);
  const exact = receipt.directory.planes.findIndex(p => p.semantic === "exact-r");
  products.push({ role, ...product, uniquePackedPayloadBytes: index.bytes,
    uniquePackedPayloads: index.items.size,
    exactR8DecodedBytes: receipt.directory.items.filter(i => i.plane === exact).reduce((n, i) => n + i.decodedBytes, 0) });
}
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
const texRoot = join(pipeline, "..", "textures");
const alpha = await sharp(join(texRoot, "pine_twig_alpha.png")).removeAlpha().raw().toBuffer();
const mask = await sharp(join(texRoot, "pine_twig_mask.png")).removeAlpha().raw().toBuffer();
assert.equal(alpha.length, 4096 ** 2 * 3); assert.equal(mask.length, alpha.length);
let outside = 0, maximumOutside = 0, maximumVisibleWeight = 0;
for (let i = 0; i < alpha.length; i += 3) {
  const s = mask[i] / 255, m = s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
  if (alpha[i] === 0 && m > 0) { outside++; maximumOutside = Math.max(maximumOutside, m); }
  if (alpha[i] > 0) maximumVisibleWeight = Math.max(maximumVisibleWeight, .4 * m / (alpha[i] / 255));
}
assert.equal(outside, 6);
const paths = ["engine/src/material/CanonicalMaterial.ts", "engine/src/material/AppearanceRuntimeInputs.ts",
  "tools/pine-forest-pipeline/needle-material.mjs", "tools/pine-forest-pipeline/material-prototype-pilot.py",
  "engine/tests/contract/material-translucency.test.mjs", "engine/tests/oracle/pine-material-gpu.mjs",
  "engine/tests/oracle/pine-needle-renderer-gpu.mjs"];
const report = { schema: "pine-material-prototypes-v1", source: await reference(source), experiments, gpu, products,
  residual: { zeroAlphaNonzeroMaskTexels: outside, maximumLinearMaskOutsideAlpha: maximumOutside,
    maximumCompensatedWeightOnVisibleTexels: maximumVisibleWeight, denominatorFloor: 1 / 255 },
  currentFiles: await Promise.all(paths.map(reference)),
  architectureReview: {
    result: "needle independent graph/product/native surface/VSM chain verified; bark conversion rejected; specification remains open",
    fixes: ["Canonical demanded outputs must include thin transmission", "explicit graph defaults must not be overwritten by Standard fields"],
    preserved: ["Material Product v1", "Image6 and existing BC/VT owners", "source triangles/placements", "independent exact coverage", "Exact Query semantics", "native frame lifecycle"],
    limits: ["Cycles screenshots compare closure conversion, not EEngine vs Cycles radiance", "Renderer captures are 512 square and one actual twig",
      "No native bark visual acceptance", "No temporal or all-mip fidelity acceptance", "No full forest Cook or final material specification"]
  } };
await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log({ output, needle: experiments.needle.screens["coverage-compensated"],
  barkAccepted: false, gpu: gpu.map(g => ({ passed: g.passed, scope: g.scope })), products });
