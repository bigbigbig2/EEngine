import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { accountAssetRelease, readBlob } from "../../tools/asset-release-accounting.mjs";
import { verifyAssetRelease } from "../../tools/asset-package-planner.mjs";

// A frozen reader is an independent measurement oracle, never a production path.
const output = resolve(process.argv[2]),
  directories = process.argv.slice(3),
  results = [];
if (!directories.length)
  throw new Error("Usage: report-semantic-optimization.mjs <report.json> <releases...>");
for (const directory of directories) {
  const before = directory.endsWith("-before");
  const verify = before
    ? (await import("../../../.local/offline-before/engine/tools/asset-package-planner.mjs"))
        .verifyAssetRelease
    : verifyAssetRelease;
  const account = before
    ? (await import("../../../.local/offline-before/engine/tools/asset-release-accounting.mjs"))
        .accountAssetRelease
    : accountAssetRelease;
  const closure = await verify(directory);
  const report = await account(directory);
  const json = async (id) => JSON.parse(await readBlob(directory, closure.rows, id));
  const scene = await json(closure.root.scene),
    models = await Promise.all(scene.models.map(json));
  const kinds = {};
  for (const row of closure.rows) kinds[row.kind] = (kinds[row.kind] ?? 0) + row.bytes;
  let cook = null;
  try {
    const geometry = JSON.parse(await readFile(join(directory, "geometry-cook.json"))),
      material = JSON.parse(
        await readFile(join(directory, before ? "scene.materials.json" : "cook-receipt.json"))
      );
    cook = {
      canonicalBytes: geometry.jobs.reduce((sum, job) => sum + job.canonicalBytes, 0),
      canonicalMs: before ? null : geometry.jobs.reduce((sum, job) => sum + job.canonicalMs, 0),
      nativeCookMs: geometry.jobs.reduce((sum, job) => sum + job.cookWallMilliseconds, 0),
      nativeCookScope: before ? "import/LOD/assembly/compression" : "LOD only; compression/assembly separate",
      lodHits: geometry.jobs.filter((job) => job.reused).length,
      lodMisses: geometry.jobs.filter((job) => !job.reused).length,
      canonicalHits: geometry.jobs.filter((job) => job.canonicalReused).length,
      canonicalExecutions: geometry.jobs.reduce((sum, job) => sum + (job.canonicalExecutions ?? 0), 0),
      lodExecutions: geometry.jobs.reduce((sum, job) => sum + (job.lodExecutions ?? 0), 0),
      receiptPreparationWallMs: material.evidence.wallMs,
      leafVertices: report.geometry.leaf.vertices,
      parentVertices: report.geometry.parent.vertices,
      groups: report.geometry.leaf.groups + report.geometry.parent.groups,
      meshlets: report.geometry.leaf.meshlets + report.geometry.parent.meshlets,
      note: "Cached receipt native times are original action costs, not time spent on a cache hit; before/after cache states differ and do not establish cook speedup"
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  results.push({
    directory,
    releaseId: closure.root.releaseId,
    sceneId: closure.root.scene,
    source: { ...scene.source, placements: scene.sourcePlacements },
    products: {
      geometryPrototypes: closure.rows.filter((row) => row.kind === "geometry-product").length,
      models: models.length,
      materialDefinitions: report.material.uniqueDefinitions,
      materialBindingTables: report.material.bindingTables,
      modelSlotBindings: models.reduce((sum, model) => sum + (model.materials?.length ?? 1), 0),
      instanceRows: scene.placements,
      imageProducts: scene.images.length,
      blobs: closure.rows.length,
      locatorEntries: closure.rows.length,
      shards: report.pack.shards
    },
    bytes: report.TOTAL,
    typedBytes: kinds,
    bootstrapBytes: report.pack.bootstrapBytes,
    cas: report.cas,
    cook
  });
  await writeFile(output, JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify({ directory, products: results.at(-1).products, bytes: report.TOTAL }));
}
