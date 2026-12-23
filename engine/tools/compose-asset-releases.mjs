import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  canonicalJson,
  contentHash
} from "./asset-compiler-store.mjs";
import { verifyAssetRelease, planAssetRelease } from "./asset-package-planner.mjs";
import { readBlob } from "./asset-release-accounting.mjs";
import { readInstanceProduct, writeInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { assignReleaseLocality } from "./repack-asset-release.mjs";

/** Offline composition only. Reuses immutable geometry/image blobs and the same
 * planner. Remaps finite material/model dictionaries and stable placement IDs. */
export async function composeAssetReleases(inputs, output, extras = {}) {
  output = resolve(output);
  if (!inputs.length || inputs.length > 16) throw new Error("Release composition requires 1..16 sources");
  const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE),
    scratch = join(output, ".compiler-products"),
    blobs = [],
    derived = new Map(),
    retained = new Map();
  await mkdir(scratch, { recursive: true });
  const put = async (bytes, kind, priority = 0, affinity = kind) => {
    const path = join(scratch, contentHash(bytes));
    await writeFile(path, bytes);
    const blob = await store.put(path);
    blobs.push({ ...blob, kind, priority, affinity });
    derived.set(blob.id, bytes);
    return blob.id;
  };
  const json = (value, kind, priority, affinity) =>
    put(Buffer.from(canonicalJson(value)), kind, priority, affinity);
  const materials = {
    schema: "eengine-material-product-v1",
    definitions: [],
    parameters: [],
    bindings: [],
    samplers: [],
    transforms: [],
    instances: []
  };
  const images = new Set(),
    models = [],
    cells = [],
    sources = [],
    bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  let placements = 0,
    sourcePlacements = 0,
    sourceTriangles = 0,
    qualityEvaluated = true;
  const interned = new WeakMap();
  const intern = (table, value) => {
    let entries = interned.get(table);
    if (!entries) {
      entries = new Map();
      interned.set(table, entries);
    }
    const key = canonicalJson(value),
      index = entries.get(key);
    if (index !== undefined) return index;
    entries.set(key, table.length);
    table.push(value);
    return table.length - 1;
  };
  for (const [sourceIndex, input] of inputs.entries()) {
    const closure = await verifyAssetRelease(input),
      scene = JSON.parse(await readBlob(input, closure.rows, closure.root.scene));
    const material = JSON.parse(await readBlob(input, closure.rows, scene.material)),
      materialBase = materials.instances.length,
      modelBase = models.length,
      placementBase = placements;
    const definitions = material.definitions.map((value) => intern(materials.definitions, value)),
      parameters = material.parameters.map((value) => intern(materials.parameters, value));
    const samplers = material.samplers.map((value) => intern(materials.samplers, value)),
      transforms = material.transforms.map((value) => intern(materials.transforms, value));
    const bindings = material.bindings.map((value) =>
      intern(
        materials.bindings,
        value.map((binding) => ({
          ...binding,
          sampler: samplers[binding.sampler],
          transform: transforms[binding.transform]
        }))
      )
    );
    materials.instances.push(
      ...material.instances.map((value) => ({
        ...value,
        definition: definitions[value.definition],
        parameters: parameters[value.parameters],
        bindings: bindings[value.bindings]
      }))
    );
    const shardSources = new Map();
    for (const row of closure.rows) {
      if (
        ![
          "geometry",
          "geometry-metadata",
          "geometry-product",
          "query",
          "image",
          "image-product",
          "exact-alpha",
          "mesh-sdf",
          "sw-omm-n3"
        ].includes(row.kind)
      )
        continue;
      if (row.bytes > 64 * 1024 ** 2) throw new Error("Composition blob exceeds read budget");
      let source = shardSources.get(row.uri);
      if (!source) {
        source = await store.openFileSlices(join(input, row.uri), Number(row.objectBytes));
        shardSources.set(row.uri, source);
      }
      // As in release-only repack, the planner authenticates each retained
      // extent while writing its destination shard; no per-blob CAS commit.
      const blob = store.registerSlice(source, row.id, row.bytes, BigInt(row.offset));
      blobs.push({
        ...blob,
        kind: row.kind,
        kinds: row.kinds,
        priority: row.priority ?? 1,
        affinity: row.id,
        decodedBytes: row.decodedBytes
      });
      retained.set(row.id, { input, row });
    }
    for (const id of scene.images) images.add(id);
    for (const id of scene.models) {
      const model = JSON.parse(await readBlob(input, closure.rows, id));
      models.push(
        await json({ ...model, materials: model.materials.map((index) => index + materialBase) }, "model")
      );
    }
    for (const page of scene.cellPages)
      for (const cell of JSON.parse(await readBlob(input, closure.rows, page))) {
        const source = JSON.parse(await readBlob(input, closure.rows, cell.blob)),
          key = `${sourceIndex}/${cell.key}`,
          blocks = [];
        for (const block of source.blocks) {
          const inputBlock = readInstanceProduct(await readBlob(input, closure.rows, block.blob));
          if ([...inputBlock.ids].some((id) => id + placementBase >= 0xffffffff))
            throw new Error("Composed stable ID capacity exceeded");
          const bytes = writeInstanceProduct({
            ...inputBlock,
            ids: inputBlock.ids.map((id) => id + placementBase)
          });
          blocks.push({
            ...block,
            model: block.model + modelBase,
            blob: await put(bytes, "instance", 1, key)
          });
        }
        cells.push({ ...cell, key, blob: await json({ ...source, key, blocks }, "cell", 1, key) });
      }
    for (let axis = 0; axis < 3; axis++) {
      bounds[axis] = Math.min(bounds[axis], scene.bounds[axis]);
      bounds[axis + 3] = Math.max(bounds[axis + 3], scene.bounds[axis + 3]);
    }
    placements += scene.placements;
    sourcePlacements += scene.sourcePlacements;
    sourceTriangles += scene.sourceTriangles;
    sources.push(scene.source);
    qualityEvaluated &&= closure.root.qualityEvaluated;
  }
  const cellPages = [];
  for (let at = 0; at < cells.length; at += 256)
    cellPages.push(await json(cells.slice(at, at + 256), "cell-directory"));
  const material = await json(materials, "material");
  const source = {
    path: sources.map((source) => source.path).join(" + "),
    sha256: contentHash(canonicalJson(sources.map((source) => source.sha256))),
    bytes: sources.reduce((n, source) => n + source.bytes, 0),
    triangles: sourceTriangles,
    meshes: sources.reduce((n, source) => n + source.meshes, 0),
    primitives: sources.reduce((n, source) => n + source.primitives, 0),
    materials: materials.instances.length,
    textures: materials.bindings.reduce((n, table) => n + table.length, 0),
    images: images.size
  };
  const scene = await json(
    {
      schema: "eengine-scene-product-v1",
      material,
      models,
      images: [...images],
      cellPages,
      cellCount: cells.length,
      placements,
      sourcePlacements,
      sourceTriangles,
      bounds,
      source,
      evidence: { qualityEvaluated, cookMode: qualityEvaluated ? "search" : "fixed", runtimeGeometryCook: 0 },
      ...extras
    },
    "scene"
  );
  await assignReleaseLocality(blobs, scene, async (id, limit = 8 * 1024 ** 2) => {
    let bytes = derived.get(id);
    if (!bytes) {
      const source = retained.get(id);
      if (!source) throw new Error("Composition metadata dependency is missing");
      bytes = await readBlob(source.input, [source.row], id, limit);
    }
    if (bytes.length > limit) throw new RangeError("Composition metadata exceeds locality read budget");
    return bytes;
  });
  return planAssetRelease({ output, store, blobs, scene, qualityEvaluated });
}
