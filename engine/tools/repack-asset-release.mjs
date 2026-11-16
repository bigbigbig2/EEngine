import { readFile } from "node:fs/promises";
import { resolve, join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE, canonicalJson } from "./asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease, imageBootstrapPayloads } from "./asset-package-planner.mjs";
import { readBlob } from "./asset-release-accounting.mjs";
import { openOegPackV6, MemoryRangeReadablePackV6 } from "../.test-dist/assets/OegPackV6.js";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";
import { buildReleaseStartupIndex } from "./release-startup-index.mjs";

/** Release-only physical repack. No catalog, source, compiler or codec input. */
export async function repackAssetRelease(
  input,
  output,
  {
    cas = DEFAULT_ASSET_COMPILER_STORE,
    shardBytes,
    trace,
    layout,
    signal,
    deriveModelBounds = false,
    startupIndex = false,
    publicationConcurrency = 1,
    onProgress
  } = {}
) {
  input = resolve(input);
  output = resolve(output);
  const contains = (parent, child) => {
    const value = relative(parent, child);
    return (
      !value ||
      (value !== ".." && !value.startsWith("..\\") && !value.startsWith("../") && !isAbsolute(value))
    );
  };
  if (contains(input, output) || contains(output, input))
    throw new Error("Repack input and output must be disjoint directories; the old release is retained");
  const closure = await verifyAssetRelease(input, null, signal, {
    ioConcurrency: publicationConcurrency,
    onProgress
  });
  if (trace && !Array.isArray(trace)) {
    if (trace.schema !== "eengine-asset-access-trace-v1" || trace.scene !== closure.root.scene)
      throw new Error("Access trace schema/scene identity mismatch");
    trace = trace.events;
  }
  const store = new AssetCompilerStore(cas, signal),
    blobs = [];
  const sources = new Map();
  const derived = new Map();
  let sceneId = closure.root.scene;
  const removed = new Set();
  const rows = new Map(closure.rows.map((row) => [row.id, row]));
  const read = (id, limit) => derived.get(id) ?? readBlob(input, rows, id, limit);
  if (deriveModelBounds) {
    const scene = JSON.parse(await read(sceneId));
    for (let index = 0; index < scene.models.length; index++) {
      signal?.throwIfAborted();
      const oldId = scene.models[index],
        model = JSON.parse(await read(oldId));
      if (model.domains.every((domain) => domain.boundsSphere !== undefined)) continue;
      const product = JSON.parse(await read(model.geometry));
      const pack = await openOegPackV6(
        new MemoryRangeReadablePackV6(await read(product.metadata, 64 * 1024 ** 2))
      );
      for (const domain of model.domains) {
        const asset = pack.assets[domain.asset];
        if (!asset) throw new Error("Derived model bounds reference an undeclared geometry asset");
        const center = asset.boundsMin.map((value, axis) => (value + asset.boundsMax[axis]) / 2);
        const radius =
          Math.hypot(
            ...center.map((value, axis) =>
              Math.max(Math.abs(value - asset.boundsMin[axis]), Math.abs(asset.boundsMax[axis] - value))
            )
          ) *
          (1 + 2 ** -20);
        if (![...center, radius].every(Number.isFinite))
          throw new Error("Derived model sphere is not finite");
        domain.boundsSphere = [...center, radius];
      }
      const bytes = Buffer.from(canonicalJson(model) + "\n"),
        blob = await store.putBytes(bytes);
      derived.set(blob.id, bytes);
      blobs.push({ ...blob, kind: "model", priority: rows.get(oldId).priority, decodedBytes: bytes.length });
      scene.models[index] = blob.id;
      removed.add(oldId);
    }
    if (removed.size) {
      const bytes = Buffer.from(canonicalJson(scene) + "\n"),
        blob = await store.putBytes(bytes);
      derived.set(blob.id, bytes);
      blobs.push({ ...blob, kind: "scene", priority: 0, decodedBytes: bytes.length });
      removed.add(sceneId);
      sceneId = blob.id;
    }
  }
  for (const row of closure.rows) {
    signal?.throwIfAborted();
    if (removed.has(row.id)) continue;
    let source = sources.get(row.uri);
    if (!source) {
      source = await store.openFileSlices(join(input, row.uri), Number(row.objectBytes));
      sources.set(row.uri, source);
    }
    const blob = store.registerSlice(source, row.id, row.bytes, BigInt(row.offset));
    blobs.push({
      ...blob,
      kind: row.kind,
      kinds: row.kinds,
      priority: row.priority,
      decodedBytes: row.decodedBytes
    });
  }
  await assignReleaseLocality(blobs, sceneId, read);
  const startup = startupIndex ? await buildReleaseStartupIndex(sceneId, read) : undefined;
  if (startup) {
    const groupSpatial = new Map();
    for (const blob of blobs) {
      const spatial = startup.spatial.get(blob.id);
      if (spatial && blob.dependencyGroup && !blob.dependencyGroup.startsWith("membership/")) {
        if (!groupSpatial.has(blob.dependencyGroup)) groupSpatial.set(blob.dependencyGroup, spatial);
      }
    }
    for (const blob of blobs) {
      const spatial = startup.spatial.get(blob.id) ?? groupSpatial.get(blob.dependencyGroup);
      if (spatial) {
        const phase = blob.firstUseClass ?? 3;
        const kind = blob.kind === "geometry" ? "geometry" : blob.kind === "image" || blob.kind === "exact-alpha" ? "texture" : "metadata";
        blob.dependencyGroup = `startup/${spatial}/${kind}/${phase}`;
      }
    }
  }
  return planAssetRelease({
    output,
    store,
    blobs,
    scene: sceneId,
    qualityEvaluated: closure.root.qualityEvaluated,
    shardBytes,
    trace,
    layout,
    signal,
    ioConcurrency: publicationConcurrency,
    onProgress,
    startup
  });
}

/** Typed dependency hints shared by release-only repack and composition. */
export async function assignReleaseLocality(blobs, sceneId, read) {
  const byId = new Map(blobs.map((blob) => [blob.id, blob]));
  const aliases = new Map();
  for (const blob of blobs) {
    let rows = aliases.get(blob.id);
    if (!rows) aliases.set(blob.id, (rows = []));
    rows.push(blob);
  }
  const hint = (id, value) => {
    const rows = aliases.get(id);
    if (!rows) throw new Error("Repack dependency is missing");
    for (const blob of rows) Object.assign(blob, value);
  };
  const json = async (id) => JSON.parse(await read(id));
  for (const blob of byId.values()) {
    if (blob.kind === "geometry-product") {
      const product = await json(blob.id);
      const pack = await openOegPackV6(
        new MemoryRangeReadablePackV6(await read(product.metadata, 64 * 1024 ** 2))
      );
      const dependencyGroup = `geometry/${product.productId}`,
        dependencies = [product.metadata];
      hint(product.metadata, { dependencyGroup, firstUseClass: 1 });
      for (const [page, pair] of product.pages.entries()) {
        const bootstrap = pack.bootstrapPageIds.includes(page),
          accessUnit = `${product.productId}/${page}`;
        for (const [order, id] of [pair.geometry, pair.query].entries()) {
          hint(id, {
            dependencyGroup,
            affinity: accessUnit,
            accessUnit,
            order,
            firstUseClass: bootstrap ? 2 : 5
          });
          if (bootstrap) dependencies.push(id);
        }
      }
      hint(blob.id, { dependencyGroup, firstUseClass: 0, dependencies });
    } else if (blob.kind === "image-product") {
      const product = readImageTextureDirectory(await read(blob.id)),
        dependencyGroup = `image/${blob.id}`,
        dependencies = [],
        firstUse = imageBootstrapPayloads(product);
      for (const item of product.items) {
        const bootstrap = firstUse.has(item.sha256);
        hint(item.sha256, {
          dependencyGroup,
          affinity: `${blob.id}/${item.mip}/${item.y}/${item.x}`,
          order: item.kind === "exact" ? 1 : 0,
          firstUseClass: bootstrap ? 2 : 5
        });
        if (bootstrap) dependencies.push(item.sha256);
      }
      hint(blob.id, { dependencyGroup, firstUseClass: 0, dependencies });
    } else if (blob.kind === "cell") {
      const cell = await json(blob.id),
        dependencyGroup = `cell/${cell.key}`;
      hint(blob.id, {
        dependencyGroup,
        spatialKey: cell.key,
        firstUseClass: 3,
        dependencies: cell.blocks.map((block) => block.blob)
      });
      for (const block of cell.blocks)
        hint(block.blob, { dependencyGroup, spatialKey: cell.key, firstUseClass: 4 });
    }
  }
  const scene = await json(sceneId);
  hint(scene.material, { dependencyGroup: "scene-root", firstUseClass: 1, dependencies: scene.images });
  hint(sceneId, {
    dependencyGroup: "scene-root",
    firstUseClass: 0,
    dependencies: [scene.material, ...scene.cellPages]
  });
  for (const id of scene.models) {
    const model = await json(id);
    hint(id, {
      dependencyGroup: byId.get(model.geometry).dependencyGroup,
      firstUseClass: 0,
      dependencies: [model.geometry, scene.material]
    });
  }
  await assignActivationFrontiers(blobs, scene, json);
}

/** Lightweight authored membership precedes demand-admitted geometry. Model
 * and Instance reads must not span a run of geometry metadata/bootstrap bytes.
 * Geometry G/Q units retain their product-local dependency group above. */
export async function assignActivationFrontiers(blobs, scene, json) {
  const byId = new Map();
  for (const blob of blobs) {
    let rows = byId.get(blob.id);
    if (!rows) byId.set(blob.id, (rows = []));
    rows.push(blob);
  }
  const assigned = new Set();
  const set = (id, group, order) => {
    if (assigned.has(id)) return;
    assigned.add(id);
    for (const blob of byId.get(id) ?? []) {
      Object.assign(blob, { dependencyGroup: group, affinity: group, firstUseClass: order, order });
    }
  };
  for (const page of scene.cellPages) {
    for (const cell of await json(page)) {
      const product = await json(cell.blob);
      for (let first = 0; first < product.blocks.length; first += 32) {
        const group = `membership/${cell.key}/${first / 32}`;
        for (const block of product.blocks.slice(first, first + 32)) {
          const modelId = scene.models[block.model];
          set(modelId, group, 0);
          set(block.blob, group, 1);
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      "Usage: repack-asset-release.mjs <release> <output> [--derive-model-bounds] [--startup-index] [--cas directory] [--trace file.json] [--layout affinity|locality|trace|cost] [--shard-bytes N]"
    );
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--trace") {
      const value = JSON.parse(await readFile(args[++i]));
      options.trace = value;
    } else if (args[i] === "--derive-model-bounds") options.deriveModelBounds = true;
    else if (args[i] === "--startup-index") options.startupIndex = true;
    else if (args[i] === "--cas") options.cas = args[++i];
    else if (args[i] === "--layout") options.layout = args[++i];
    else if (args[i] === "--shard-bytes") options.shardBytes = Number(args[++i]);
    else if (i === 0 && /^\d+$/.test(args[i])) options.shardBytes = Number(args[i]);
    else throw new Error(`Unknown repack option ${args[i]}`);
  }
  const result = await repackAssetRelease(input, output, options);
  console.log(
    JSON.stringify({
      releaseId: result.root.releaseId,
      scene: result.root.scene,
      blobs: result.rows.length,
      shards: result.shards.length,
      layoutCosts: result.layoutCosts
    })
  );
}
