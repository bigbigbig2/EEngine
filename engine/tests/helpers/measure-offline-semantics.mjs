import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { offlineSemanticFixture } from "./offline-semantic-fixture.mjs";

const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const input = process.argv[3] ? resolve(process.argv[3]) : join(output, "source.glb");
if (!process.argv[3]) await writeFile(input, offlineSemanticFixture().glb);
const started = performance.now();
const catalog = await readOfflineCatalog(input);
const compiled = await compileOfflineGeometry({ input, output, catalog, cas: join(output, "cas") });
const release = await compileAssetRelease({ output, compiled, catalog, cas: join(output, "cas") });
const receipt = JSON.parse(await readFile(join(output, "compiler-release.json")));
const bytes = {};
for (const row of release.rows) bytes[row.kind] = (bytes[row.kind] ?? 0) + row.bytes;
const result = {
  source: {
    meshes: new Set(catalog.tasks.map((t) => t.mesh)).size,
    primitives: catalog.tasks.length,
    placements: catalog.placements.length,
    triangles: compiled.sourceTriangles
  },
  products: {
    geometry: bytes["geometry-product"]
      ? release.rows.filter((r) => r.kind === "geometry-product").length
      : 0,
    models: receipt.sceneProduct.models.length,
    instances: receipt.sceneProduct.placements,
    materialBindings: new Set(
      compiled.prototypes.flatMap((prototype) => prototype.domains.map((domain) => domain.material))
    ).size,
    blobs: release.rows.length,
    locators: release.rows.length,
    shards: release.shards.length
  },
  bytes,
  canonicalBytes: compiled.jobs.reduce((s, j) => s + j.canonicalBytes, 0),
  lodMs: compiled.jobs.reduce((s, j) => s + (j.cookWallMilliseconds ?? 0), 0),
  wallMs: performance.now() - started,
  casHits: compiled.jobs.filter((j) => j.reused).length,
  leafVertices: compiled.jobs.reduce((s, j) => s + (j.leafVertices ?? 0), 0),
  parentVertices: compiled.jobs.reduce((s, j) => s + (j.parentVertices ?? 0), 0),
  groups: compiled.jobs.reduce((s, j) => s + (j.groups ?? 0), 0)
};
await writeFile(join(output, "semantic-measurement.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
