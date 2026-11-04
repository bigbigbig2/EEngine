import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE } from "./asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease, imageBootstrapPayloads } from "./asset-package-planner.mjs";
import { readBlob } from "./asset-release-accounting.mjs";
import { openOegPackV5, MemoryRangeReadablePackV5 } from "../.test-dist/assets/OegPackV5.js";

/** Release-only physical repack. No catalog, source, compiler or codec input. */
export async function repackAssetRelease(
  input,
  output,
  { cas = DEFAULT_ASSET_COMPILER_STORE, shardBytes, trace, layout, signal } = {}
) {
  input = resolve(input);
  output = resolve(output);
  const closure = await verifyAssetRelease(input, null, signal);
  if (trace && !Array.isArray(trace)) {
    if (trace.schema !== "eengine-asset-access-trace-v1" || trace.scene !== closure.root.scene)
      throw new Error("Access trace schema/scene identity mismatch");
    trace = trace.events;
  }
  const store = new AssetCompilerStore(cas, signal),
    blobs = [];
  const scratch = join(output, ".repack");
  await mkdir(scratch, { recursive: true });
  for (const row of closure.rows) {
    signal?.throwIfAborted();
    const path = join(scratch, row.id);
    await writeFile(path, await readBlob(input, closure.rows, row.id, 64 * 1024 ** 2));
    const blob = await store.put(path);
    if (blob.id !== row.id) throw new Error("Repack source changed");
    blobs.push({
      ...blob,
      kind: row.kind,
      kinds: row.kinds,
      priority: row.priority,
      decodedBytes: row.decodedBytes
    });
  }
  await assignReleaseLocality(blobs, closure.root.scene, (id, limit) =>
    readBlob(input, closure.rows, id, limit)
  );
  return planAssetRelease({
    output,
    store,
    blobs,
    scene: closure.root.scene,
    qualityEvaluated: closure.root.qualityEvaluated,
    shardBytes,
    trace,
    layout,
    signal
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
      const pack = await openOegPackV5(
        new MemoryRangeReadablePackV5(await read(product.metadata, 64 * 1024 ** 2))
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
      const product = await json(blob.id),
        dependencyGroup = `image/${blob.id}`,
        dependencies = [],
        firstUse = imageBootstrapPayloads(product);
      for (const item of product.items) {
        const bootstrap = firstUse.has(item.sha256);
        hint(item.sha256, {
          dependencyGroup,
          affinity: `${blob.id}/${item.mip}/${item.x}/${item.y}`,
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

/** Match physical metadata runs to the loader's bounded 32-model frontier.
 * Blob/Product identity is untouched; G/Q access units remain inseparable. */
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
        const group = `activation/${cell.key}/${first / 32}`;
        for (const block of product.blocks.slice(first, first + 32)) {
          const modelId = scene.models[block.model];
          const model = await json(modelId);
          const geometry = await json(model.geometry);
          set(modelId, group, 0);
          set(model.geometry, group, 1);
          set(geometry.metadata, group, 2);
          set(block.blob, group, 3);
          for (const pair of geometry.pages) {
            for (const id of [pair.geometry, pair.query]) {
              for (const blob of byId.get(id) ?? []) {
                if (blob.priority === 0 && !assigned.has(id)) {
                  Object.assign(blob, { dependencyGroup: group, firstUseClass: 4 });
                }
              }
              if ((byId.get(id) ?? []).some((blob) => blob.priority === 0)) assigned.add(id);
            }
          }
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      "Usage: repack-asset-release.mjs <release> <output> [--trace file.json] [--layout affinity|locality|trace|cost] [--shard-bytes N]"
    );
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--trace") {
      const value = JSON.parse(await readFile(args[++i]));
      options.trace = value;
    } else if (args[i] === "--layout") options.layout = args[++i];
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
