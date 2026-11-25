// GI P2-2: GPU SDF world planning on Sponza (CPU side of GiSdfWorld), in Node.
//   node validation/labs/gi-visual/p2-sdf-world-plan.mjs [scene.glb] [--json=out.json]
// Cooks the scene with the Web cooker (portable wasm) and its mesh SDF stage, places the GLB
// scene instances, then times the residency plan, the tables and the instance grid for a camera
// path through the default clipmap (5 levels, 12 bricks per axis, 0.2 m base) and the default
// 65,536-brick atlas. Requires `npm --prefix engine run build:test`.
import { readFile, writeFile } from "node:fs/promises";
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
const layout = await import(dist("render/gi/GiSdfLayout.js"));
const { giClipmapOrigins } = await import(dist("render/gi/GiWorldResidencyPlan.js"));
const { GI_WORLD_DEFAULTS } = await import(dist("render/gi/GiWorldSettings.js"));
const { GI_SDF_WORLD_DEFAULTS } = await import(dist("render/gi/GiSdfWorld.js"));
const Module = (
  await import(
    new URL(
      "../../../engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs",
      import.meta.url
    ).href
  )
).default;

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
const cooker = new WebGeometryRuntimeCooker(module, {
  maxCanonicalInputBytes: 64 * 1024 * 1024,
  maxDecodedProductBytes: 256 * 1024 * 1024
});
const context = { source, catalog, signal: new AbortController().signal, readRange };
const revision = await cooker.cookBootstrapBatch(catalog.primitives, context);
let sdf;
try {
  // MASK coverage is not needed for planning numbers (brick counts differ by 1.7%, 2.2q).
  ({ sdf } = await cooker.buildMeshSdf(revision, context));
} finally {
  revision.release();
}
const section = sdf.section;
const assets = section.assets.map((_, asset) => ({ key: `sponza/${asset}`, section, asset }));
const byNode = new Map();
for (const instance of catalog.instances) {
  const list = byNode.get(instance.nodeIndex) ?? [];
  list.push(instance.worldMatrix);
  byNode.set(instance.nodeIndex, list);
}
const instances = [];
const sceneAssets = revision.sceneAssetIndices ?? catalog.primitives.map((_, index) => index);
sceneAssets.forEach((primitive, asset) => {
  for (const node of catalog.primitives[primitive].instanceNodeIndices)
    for (const transform of byNode.get(node) ?? [])
      instances.push({ asset, transform, sceneSlot: instances.length });
});

const settings = {
  baseVoxelSize: GI_WORLD_DEFAULTS.baseVoxelSize,
  levels: GI_WORLD_DEFAULTS.levels,
  logicalBricksPerAxis: GI_WORLD_DEFAULTS.logicalBricksPerAxis
};
const capacity = layout.giSdfAtlasCapacity(GI_SDF_WORLD_DEFAULTS.atlas);
// A walk along the nave (Sponza is ~30 m long on x after the 0.008 node scale).
const path = Array.from({ length: 9 }, (_, i) => [-12 + i * 3, 1.7, 0]);
let state = { capacity, resident: new Map() };
let previous = null;
const steps = [];
for (const camera of path) {
  const origins = giClipmapOrigins(camera, settings, previous);
  previous = origins;
  const geometry = { origins, settings, camera };
  const t0 = performance.now();
  const demands = layout.giSdfDemands(assets, instances, geometry);
  const t1 = performance.now();
  const plan = layout.planGiSdfResidency(state, demands);
  const t2 = performance.now();
  const published = [];
  const index = new Map(assets.map((asset, i) => [asset.key, i]));
  for (const [key, slots] of plan.resident) {
    const [assetKey, mip] = key.split("#");
    published.push({ asset: index.get(assetKey), mip: Number(mip), slots });
  }
  const tables = layout.encodeGiSdfTables(assets, published, GI_SDF_WORLD_DEFAULTS.maxLookupEntries);
  const t3 = performance.now();
  const grid = layout.buildGiSdfInstanceGrid(
    assets,
    instances,
    geometry,
    GI_SDF_WORLD_DEFAULTS.maxGridEntries
  );
  const t4 = performance.now();
  state = { capacity, resident: plan.resident };
  steps.push({
    camera: camera.map((v) => +v.toFixed(2)),
    demandedMips: demands.length,
    demandedBricks: demands.reduce((sum, demand) => sum + demand.bricks, 0),
    residentBricks: plan.usedSlots,
    admittedBricks: plan.admit.reduce((sum, item) => sum + item.slots.length, 0),
    evictedMips: plan.evict.length,
    missingMips: plan.missing.length,
    lookupEntries: tables.lookupEntries,
    lookupOverflowMips: tables.lookupOverflow.length,
    gridEntries: grid.entries,
    demandsMs: +(t1 - t0).toFixed(2),
    planMs: +(t2 - t1).toFixed(2),
    tablesMs: +(t3 - t2).toFixed(2),
    gridMs: +(t4 - t3).toFixed(2)
  });
}
const report = {
  scene: scene.replace(root, ""),
  assets: assets.length,
  instances: instances.length,
  sectionBricks: section.brickCount,
  atlasCapacity: capacity,
  steps
};
console.log(JSON.stringify(report, null, 2));
if (jsonOut) await writeFile(jsonOut, JSON.stringify(report, null, 2) + "\n");
