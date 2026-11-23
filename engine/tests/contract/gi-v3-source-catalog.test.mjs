import assert from "node:assert/strict";
import test from "node:test";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { giLevelCut, giSourceCatalog, giUniformLevelCut } from "../../.test-dist/render/gi/v3/GiSourceCatalog.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";

// GI world V4 unit A: one coverage-error cut per clipmap level (level k tolerates
// 2^k x the level-0 error), unioned for pinning, catalogued per (level, cluster).
test("per-level cuts double the tolerated error per level and catalogue each level", async () => {
  const { descriptor } = await streamingProductFixture(6);
  // Fixture chain: using cluster p costs 1/(p+1).
  const cut = giLevelCut(descriptor, [{ active: true, domain: null, maximumError: 0.15 }], 3);
  assert.deepEqual(cut.levels, [[5], [3], [1]]);
  assert.deepEqual(cut.clusters, [1, 3, 5]);
  assert.deepEqual(cut.pages, [1, 3, 5]);
  const lease = {
    cut, productTableSlot: 7, productGeneration: 9, assetReferenceBegin: 40,
    segments: [{ queryAssets: [{ cutCount: 3 }] }]
  };
  const { bytes, rows } = giSourceCatalog([lease], 3);
  assert.equal(rows, 3);
  const words = new Uint32Array(bytes.buffer);
  const row = (i) => [...words.subarray(i * 16, i * 16 + 8)];
  // Sorted by identity then level: (cluster, segment, local, page, level).
  assert.deepEqual(row(0), [7, 9, 40, 5, 0, 2, 5, 0]);
  assert.deepEqual(row(1), [7, 9, 40, 3, 0, 1, 3, 1]);
  assert.deepEqual(row(2), [7, 9, 40, 1, 0, 0, 1, 2]);
});

test("a shared cluster is segmented once but catalogued for every level using it", async () => {
  const { descriptor } = await streamingProductFixture(6);
  const exact = geometryQueryCut(descriptor);
  const uniform = giUniformLevelCut(exact, 4);
  assert.equal(giUniformLevelCut(uniform, 4), uniform);
  const lease = { cut: uniform, productTableSlot: 1, productGeneration: 2, assetReferenceBegin: 0,
    segments: [{ queryAssets: [{ cutCount: 1 }] }] };
  const { bytes, rows } = giSourceCatalog([lease], 4);
  assert.equal(rows, 4);
  const words = new Uint32Array(bytes.buffer);
  assert.deepEqual([0, 1, 2, 3].map((i) => [words[i * 16 + 3], words[i * 16 + 5], words[i * 16 + 7]]),
    [[5, 0, 0], [5, 0, 1], [5, 0, 2], [5, 0, 3]]);
  assert.throws(() => giSourceCatalog([{ ...lease, cut: giLevelCut(descriptor,
    [{ active: true, domain: null, maximumError: 0.15 }], 3) }], 4), /every clipmap level/);
});

test("level error fraction is a [0, 1] setting defaulting to half a voxel", () => {
  assert.equal(giV3Settings().levelErrorFraction, 0.5);
  assert.equal(giV3Settings({ levelErrorFraction: 0 }).levelErrorFraction, 0);
  assert.throws(() => giV3Settings({ levelErrorFraction: 1.5 }), /levelErrorFraction/);
  assert.throws(() => giV3Settings({ levelErrorFraction: Number.NaN }), /levelErrorFraction/);
});
