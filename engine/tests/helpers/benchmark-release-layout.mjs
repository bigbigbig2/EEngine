// Frozen P1 receipts are test-only input. New output uses the sole current planner.
import { readFile, writeFile, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease } from "../../tools/asset-package-planner.mjs";
import { writeReleaseLocators } from "../../.test-dist/assets/ReleaseLocator.js";
import { imageRanges } from "../../.test-dist/assets/codec/ImageTextureDelivery.js";
import { readImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";
import { writeAssetSizeReport } from "../../tools/asset-size-accounting.mjs";

const source = resolve(process.argv[2]),
  output = resolve(process.argv[3]);
const receipt = JSON.parse(await readFile(join(source, "compiler-release.json")));
const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
const byId = new Map(receipt.rows.map((row) => [row.id, row]));
const metadata = async (row) => {
  const file = await open(join(source, row.uri), "r"),
    bytes = Buffer.alloc(row.bytes);
  try {
    assert.equal((await file.read(bytes, 0, bytes.length, Number(row.offset))).bytesRead, bytes.length);
  } finally {
    await file.close();
  }
  return JSON.parse(bytes);
};
const readBinary = async (row) => {
  const file = await open(join(source, row.uri), "r"),
    bytes = Buffer.alloc(row.bytes);
  try {
    assert.equal((await file.read(bytes, 0, bytes.length, Number(row.offset))).bytesRead, bytes.length);
  } finally {
    await file.close();
  }
  return bytes;
};
const blobs = receipt.rows.map((row) => ({ ...row, affinity: row.id, order: 0 }));
const inputs = new Map(blobs.map((blob) => [blob.id, blob]));
for (const row of receipt.rows) {
  if (row.kind === "geometry-product") {
    const product = await metadata(row);
    product.pages.forEach((page, index) => {
      for (const [order, kind] of ["geometry", "query"].entries()) {
        const blob = inputs.get(page[kind]);
        blob.affinity = `${product.productId}/${index}`;
        blob.order = order;
      }
    });
  } else if (row.kind === "image-product") {
    const product = readImageTextureDirectory(await readBinary(row));
    for (const item of product.items) {
      const blob = inputs.get(item.sha256);
      blob.affinity = `${row.id}/${item.mip}/${item.x}/${item.y}`;
      blob.order = item.kind === "exact" ? 1 : 0;
    }
  }
}
await mkdir(output, { recursive: true });
const results = [];
for (const mib of [1, 4, 16, 64]) {
  const directory = join(output, `${mib}mib`),
    started = performance.now();
  const release = await planAssetRelease({
    output: directory,
    store,
    blobs,
    scene: receipt.root.scene,
    qualityEvaluated: receipt.root.qualityEvaluated,
    shardBytes: mib * 1024 ** 2
  });
  const traces = [];
  for (const [name, kinds] of [
    ["main", ["geometry", "image", "exact-alpha"]],
    ["vsm", ["geometry", "exact-alpha"]],
    ["query", ["geometry", "query"]]
  ]) {
    const all = release.rows.filter((row) => kinds.includes(row.kind));
    for (const demand of ["sparse", "dense", "moving"]) {
      const requested =
        demand === "dense"
          ? all
          : demand === "sparse"
            ? all.filter((_, i) => i % 16 === 0)
            : all.filter((_, i) => i % 4 !== 0);
      for (const hit of [0, 0.5, 1])
        for (const gap of [0, 4096, 65536]) {
          const missing = requested.filter((_, i) => i >= Math.floor(requested.length * hit));
          const ranges = imageRanges(
            missing.map((row, id) => ({ ...row, id, priority: row.priority })),
            { maxBytes: 512 * 1024, maxGapBytes: gap, maxOverfetchRatio: 0.125 }
          );
          traces.push({
            name,
            demand,
            hit,
            gap,
            requests: ranges.length,
            usefulBytes: ranges.reduce((s, r) => s + r.usefulBytes, 0),
            fetchedBytes: ranges.reduce((s, r) => s + r.fetchedBytes, 0),
            peakRangeBytes: Math.max(0, ...ranges.map((r) => r.fetchedBytes))
          });
        }
    }
  }
  const originalLocatorBytes = Object.values(receipt.root.locatorPages).reduce(
    (s, page) => s + page.bytes,
    0
  );
  const locatorBytes = Object.values(release.root.locatorPages).reduce((s, page) => s + page.bytes, 0);
  const bootstrapBytes = release.rows
    .filter((row) => row.priority === 0)
    .reduce((s, row) => s + row.bytes, 0);
  const pages = new Map();
  for (const row of release.rows) {
    const prefix = row.id.slice(0, 2);
    if (!pages.has(prefix)) pages.set(prefix, []);
    pages.get(prefix).push(row);
  }
  for (const [prefix, rows] of pages)
    assert.equal(writeReleaseLocators(rows).length, release.root.locatorPages[prefix].bytes);
  const row = {
    mib,
    releaseId: release.root.releaseId,
    blobs: release.rows.length,
    uniqueBytes: release.uniqueBytes,
    shards: release.shards.length,
    locatorBytes,
    originalLocatorBytes,
    bootstrapBytes,
    maxShardUpdateBytes: Math.max(...release.shards.map((shard) => shard.bytes)),
    bucketRewriteWorstBytes: Math.max(
      ...[...new Set(release.shards.map((s) => s.bucket))].map((bucket) =>
        release.shards.filter((s) => s.bucket === bucket).reduce((n, s) => n + s.bytes, 0)
      )
    ),
    wallMs: performance.now() - started,
    traces
  };
  if (mib === 16) {
    await writeFile(
      join(directory, "compiler-release.json"),
      JSON.stringify({ ...release, logicalBytes: receipt.logicalBytes })
    );
    const accounting = await writeAssetSizeReport(directory);
    row.totalBytes = accounting.TOTAL.physicalBytes;
  }
  results.push(row);
  console.log(JSON.stringify({ ...row, traces: row.traces.length }));
}
await writeFile(
  join(output, "results.json"),
  JSON.stringify(
    {
      baseline: receipt.root.releaseId,
      traceScope: "synthetic complete role demand over all declared blobs; not camera telemetry",
      results
    },
    null,
    2
  )
);
