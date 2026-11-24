// GI P2-1c: Web cooker mesh SDF on a real GLB, in Node with the checked-in portable WASM.
//   node validation/labs/gi-visual/p2-web-sdf-cook.mjs [scene.glb] [--json=out.json]
// Default scene: examples/integrated/sponza/assets/source/Sponza.source.glb.
// Cooks the whole catalog as one Product (runtime cooker, same windows as the browser), then
// runs the separate mesh SDF stage with MASK coverage decoded by sharp (.local/offline-cook-deps).
// Requires `npm --prefix engine run build:test`. Numbers go to docs/performance/README.md.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2);
const scene = resolve(
  args.find((a) => !a.startsWith("--")) ??
    resolve(root, "examples/integrated/sponza/assets/source/Sponza.source.glb")
);
const jsonOut = args.find((a) => a.startsWith("--json="))?.slice(7);
const dist = (path) => new URL(`../../../engine/.test-dist/${path}`, import.meta.url).href;

const { openGlbRangeSource } = await import(dist("loaders/gltf/streaming/GlbRangeSource.js"));
const { buildGlbSceneCatalog } = await import(dist("loaders/gltf/streaming/GlbSceneCatalog.js"));
const { WebGeometryRuntimeCooker } = await import(dist("assets/web-cook/WebGeometryRuntimeCooker.js"));
const Module = (
  await import(
    new URL(
      "../../../engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs",
      import.meta.url
    ).href
  )
).default;
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");

const glb = await readFile(scene);
const wasm = await readFile(
  new URL("../../../engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
);
const module = await Module({
  instantiateWasm(info, receive) {
    WebAssembly.instantiate(wasm, info).then((result) => receive(result.instance));
    return {};
  }
});
const source = await openGlbRangeSource("https://lab.test/scene.glb", {
  fetch: async () =>
    new Response(glb.slice().buffer, { status: 200, headers: { "content-encoding": "identity" } })
});
const catalog = await buildGlbSceneCatalog(source);
const readRange = (range) => source.readBufferRange(range.bufferIndex, range.byteOffset, range.byteLength);
const decodeCoverageImage = async (image) => {
  const bytes = image.bufferView
    ? await readRange(image.bufferView)
    : await readFile(fileURLToPath(new URL(image.uri)));
  const { data, info } = await sharp(Buffer.from(bytes))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error("coverage image must decode to RGBA");
  return {
    width: info.width,
    height: info.height,
    rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  };
};
const cooker = new WebGeometryRuntimeCooker(module, {
  maxCanonicalInputBytes: 64 * 1024 * 1024,
  maxDecodedProductBytes: 256 * 1024 * 1024,
  decodeCoverageImage
});
const context = { source, catalog, signal: new AbortController().signal, readRange };

const t0 = performance.now();
const revision = await cooker.cookBootstrapBatch(catalog.primitives, context);
const t1 = performance.now();
let result;
try {
  result = await cooker.buildMeshSdf(revision, context);
} finally {
  revision.release();
}
const t2 = performance.now();

const { sdf, maskMaterials } = result;
const masks = [...maskMaterials.values()];
const report = {
  scene: scene.replace(root, ""),
  primitives: catalog.primitives.length,
  productAssets: sdf.section.assets.length,
  geometryMs: Math.round(t1 - t0),
  sdfStageMs: Math.round(t2 - t1),
  sdfWasmMs: Math.round(sdf.evidence.wallMilliseconds),
  bricks: sdf.section.brickCount,
  bricksPerMip: [0, 1, 2].map((mip) =>
    sdf.section.assets.reduce((sum, asset) => sum + asset.brickCount[mip], 0)
  ),
  pages: sdf.section.pageCount,
  sectionBytes: sdf.sectionBytes.byteLength,
  decodedBytes: sdf.evidence.decodedBytes,
  maskMaterials: masks.length,
  maskMaterialsResolved: masks.filter((mask) => mask.reducible).length,
  maskUnresolvedReasons: masks.filter((mask) => !mask.reducible).map((mask) => mask.reason),
  maskTrianglesResolved: sdf.evidence.maskTrianglesResolved,
  maskOutputTriangles: sdf.evidence.maskOutputTriangles,
  maskTrianglesExcluded: sdf.evidence.maskTrianglesExcluded,
  blendTrianglesExcluded: sdf.evidence.blendTrianglesExcluded,
  unplacedAssets: result.unplacedAssets,
  maxInstanceScale: Math.max(...result.maxInstanceScales),
  minInstanceScale: Math.min(...result.maxInstanceScales),
  wasmMemoryBytes: module.HEAPU8.byteLength
};
console.log(JSON.stringify(report, null, 2));
if (jsonOut) await writeFile(jsonOut, JSON.stringify(report, null, 2) + "\n");
