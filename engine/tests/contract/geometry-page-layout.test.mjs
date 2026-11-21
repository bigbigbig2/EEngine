import assert from "node:assert/strict";
import test from "node:test";
import { geometryPageLayoutHints } from "../../tools/asset-package-planner.mjs";
import { packAssetAccessUnits } from "../../tools/package-access-units.mjs";

test("geometry pages of a product are contiguous and query pages follow in their own run", () => {
  const product = "a".repeat(64);
  const blobs = [];
  for (let page = 0; page < 12; page++) {
    const hints = geometryPageLayoutHints(product, page, page < 2);
    blobs.push({ id: `g${page}`, kind: "geometry", bytes: 1000, ...hints.geometry });
    blobs.push({ id: `q${page}`, kind: "query", bytes: 100, ...hints.query });
  }
  // The planner's affinity order: numeric affinity, then order, then id.
  blobs.sort(
    (a, b) =>
      a.affinity.localeCompare(b.affinity, "en", { numeric: true }) ||
      a.order - b.order ||
      a.id.localeCompare(b.id)
  );
  const kinds = blobs.map((blob) => blob.kind);
  assert.deepEqual(kinds, [...Array(12).fill("geometry"), ...Array(12).fill("query")]);
  assert.deepEqual(
    blobs.slice(0, 12).map((blob) => blob.id),
    Array.from({ length: 12 }, (_, page) => `g${page}`)
  );
  // Each blob is its own access unit, so a shard boundary never needs to keep a page and its query together.
  const batches = packAssetAccessUnits(blobs, 4096);
  assert.ok(
    batches.every((batch) =>
      batch.every(
        (blob) => blob.accessUnit === `${product}/${blob.kind === "query" ? "query/" : ""}${blob.id.slice(1)}`
      )
    )
  );
  const hints = geometryPageLayoutHints(product, 3, false);
  assert.equal(hints.geometry.dependencyGroup, `geometry/${product}`);
  assert.equal(hints.query.dependencyGroup, hints.geometry.dependencyGroup);
  assert.equal(geometryPageLayoutHints(product, 0, true).geometry.firstUseClass, 2);
});
