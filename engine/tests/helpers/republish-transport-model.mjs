// Reuse authenticated P1 image outputs while testing a fresh Exact geometry Cook.
// This is a test helper, not a V1 runtime reader or production publication route.
import { readFile } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { offlineMaterialInputs } from "../../tools/offline-material-usage.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { writeAssetSizeReport } from "../../tools/asset-size-accounting.mjs";
const output = resolve(process.argv[2]),
  compiled = JSON.parse(await readFile(process.argv[3]));
const manifest = JSON.parse(await readFile(join(output, "scene.materials.json")));
const hash = createHash("sha256")
  .update(await readFile(manifest.source.path))
  .digest("hex");
if (hash !== manifest.source.sha256) throw new Error("Frozen source changed");
const catalog = await readOfflineCatalog(manifest.source.path);
// JSON.stringify(-0) loses its sign. The saved receipt is only a job reference;
// recover placement values from the live Native catalog before binary emission.
const placements = new Map(
  catalog.placements.map((placement) => [
    `${placement.node}/${placement.mesh}/${placement.ordinal}`,
    placement
  ])
);
for (let index = 0; index < compiled.sourceInstances.length; index++) {
  const source = compiled.sourceInstances[index];
  const placement = placements.get(`${source.node}/${source.mesh}/${source.instance}`);
  if (!placement) throw new Error("Saved geometry receipt lost its source placement");
  compiled.scene.instances[index].transform = placement.transform;
  compiled.scene.instances[index].flags = placement.flags;
}
const { materials } = offlineMaterialInputs(catalog.document),
  products = new Map();
for (let index = 0; index < manifest.bindings.length; index++) {
  for (const [property, binding] of Object.entries(manifest.bindings[index])) {
    const product = manifest.products.find((product) => product.uri === binding.uri);
    if (!product) throw new Error("Frozen image binding is missing");
    const texture = materials[index][property];
    let views = products.get(texture);
    if (!views) products.set(texture, (views = new Map()));
    const decode = ["texture_albedo", "texture_specular_color", "texture_emissive"].includes(property)
      ? "srgb-rgb"
      : property === "texture_specular"
        ? "linear-alpha"
        : "linear-rgb";
    views.set(decode, product.identity);
  }
}
const release = await compileAssetRelease({
  output,
  compiled,
  catalog,
  materials,
  textureProducts: products,
  imageProducts: manifest.products.map((product) => ({
    identity: product.identity,
    path: join(output, product.uri),
    directory: dirname(join(output, product.uri))
  })),
  qualityEvaluated: manifest.evidence.qualityEvaluated
});
const report = await writeAssetSizeReport(output, { producerEvidence: compiled });
console.log(
  JSON.stringify({
    releaseId: release.root.releaseId,
    total: report.TOTAL,
    source: report.source,
    transport: report.geometry.packs.reduce((result, pack) => {
      for (const [codec, counts] of Object.entries(pack.transport)) {
        result[codec] ??= { blocks: 0, encodedBytes: 0, decodedBytes: 0 };
        for (const key of Object.keys(counts)) result[codec][key] += counts[key];
      }
      return result;
    }, {})
  })
);
