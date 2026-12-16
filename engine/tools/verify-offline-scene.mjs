import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { verifyAssetRelease } from "./asset-package-planner.mjs";
import { runGeometryWorkers, offlineWorkerCount } from "./offline-geometry-worker-pool.mjs";
import { readReleaseExtent } from "./offline-release-reader.mjs";
import { readInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";
import { unpackMicroNtcTilePayload } from "../.test-dist/assets/codec/MicroNtcGuidedBc.js";

export async function verifyOfflineScene(directory, { workers, ioConcurrency = 4, onProgress, signal } = {}) {
  directory = resolve(directory);
  const { root, rows } = await verifyAssetRelease(directory, null, signal, { ioConcurrency, onProgress });
  const entries = new Map(rows.map((row) => [row.id, row]));
  const read = (id, max = 64 * 1024 ** 2) => readReleaseExtent(directory, entries.get(id), max, signal);
  const json = async (id) => JSON.parse(new TextDecoder().decode(await read(id, 8 * 1024 ** 2)));
  const counts = {
    geometryProducts: 0,
    pages: 0,
    decodedGeometryBytes: 0,
    decodedQueryBytes: 0,
    leafTriangles: 0,
    exactBytes: 0,
    imageItems: 0,
    instances: 0,
    cells: 0
  };
  const scene = await json(root.scene),
    stableIds = new Set();
  const results = await runGeometryWorkers(directory, rows, { workers, mode: "verify", signal, onProgress });
  for (const result of results)
    for (const key of Object.keys(counts)) {
      if (typeof result[key] === "number") counts[key] += result[key];
    }
  const geometryBounds = new Map(results.map((result) => [result.geometryBlobId, result.assetBounds]));
  for (const id of scene.models) {
    const model = await json(id),
      bounds = geometryBounds.get(model.geometry);
    assert.ok(bounds, "Model references an unverified Geometry Product");
    for (const domain of model.domains) {
      assert.ok(bounds[domain.asset], "Model asset escapes the verified directory");
      if (domain.boundsSphere === undefined) continue; // Older packages are explicitly fail-open.
      const sphere = domain.boundsSphere;
      assert.ok(
        Array.isArray(sphere) && sphere.length === 4 && sphere.every(Number.isFinite) && sphere[3] >= 0,
        "Invalid lightweight model demand bound"
      );
      const box = bounds[domain.asset];
      for (let corner = 0; corner < 8; corner++) {
        const distance = Math.hypot(
          ...[0, 1, 2].map((axis) => (corner & (1 << axis) ? box.max[axis] : box.min[axis]) - sphere[axis])
        );
        assert.ok(distance <= sphere[3], "Lightweight model bound excludes verified geometry");
      }
    }
  }
  for (const row of rows.filter((row) => row.kind === "image-product")) {
    const product = readImageTextureDirectory(await read(row.id, 8 * 1024 ** 2));
    for (const item of product.items) {
      const encoded = await read(item.sha256, 4 * 1024 ** 2);
      if (item.kind === "exact" || item.kind === "bc-page" || item.kind === "ntc-guided-bc") {
        const bytes = item.codec === "zstd" ? zstdDecompressSync(encoded) : encoded;
        assert.equal(bytes.length, item.decodedBytes);
        if (item.kind === "ntc-guided-bc") {
          const decodedNtc = unpackMicroNtcTilePayload(bytes);
          assert.equal(decodedNtc.width, item.width);
          assert.equal(decodedNtc.height, item.height);
          counts.imageItems++;
        } else if (item.kind === "exact") {
          counts.exactBytes += bytes.length;
        } else {
          counts.imageItems++;
        }
      } else counts.imageItems++;
    }
  }
  for (const id of scene.cellPages)
    for (const cell of await json(id)) {
      const product = await json(cell.blob);
      let count = 0;
      for (const block of product.blocks) {
        const input = readInstanceProduct(await read(block.blob, 512 * 1024));
        assert.equal(input.ids.length, block.count);
        for (const id of input.ids) {
          assert.ok(!stableIds.has(id));
          assert.ok(id < scene.placements);
          stableIds.add(id);
        }
        count += input.ids.length;
      }
      assert.equal(count, cell.count);
      counts.instances += count;
      counts.cells++;
    }
  assert.equal(counts.instances, scene.placements);
  assert.equal(counts.cells, scene.cellCount);

  return {
    releaseId: root.releaseId,
    source: scene.source,
    qualityEvaluated: root.qualityEvaluated,
    ...counts,
    contract:
      "All release blobs + all geometry/query pages through pinned WASM and resident validation; complete source leaf and placement coverage"
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2),
    directory = args.shift() ?? ".local/validation/asset-release-gpu";
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--workers") options.workers = offlineWorkerCount(args[++i]);
    else if (args[i] === "--io-workers") options.ioConcurrency = Number(args[++i]);
    else if (args[i] === "--progress")
      options.onProgress = (event) => process.stderr.write(JSON.stringify(event) + "\n");
    else throw new Error("Unknown verification option " + args[i]);
  }
  try {
    console.log(JSON.stringify(await verifyOfflineScene(directory, options), null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
