import assert from "node:assert/strict";
import { test } from "node:test";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import {
  GI_HASH_SEED,
  GI_ROW_DIRTY,
  giChangedLevels,
  giClipmapOrigins,
  giEvictionOrder,
  giHashClusters,
  giRingCoord,
  giRingIndex,
  giScrolledRows,
  giSlotReservation,
  giSourceChange,
  giWindowDistance
} from "../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";
import { GI_RESIDENCY_STAGES, GI_WORLD_RESIDENCY_WGSL, giResidencyControlLayout } from "../../.test-dist/shaders/gi_world_residency.js";

const settings = giV3Settings();
const n = settings.logicalBricksPerAxis;
const levels = settings.levels;

function sourceKey(origins, patch = {}) {
  const base = {
    coarseOrigin: origins[levels - 1],
    instances: sourceKey.scene,
    instanceRevision: 7,
    products: [{ product: sourceKey.product, revision: 3, generation: 1 }],
    materialRevision: 11,
    materialIdentity: sourceKey.materials,
    coverageRevision: 11,
    readyHash: 1234
  };
  return { ...base, ...patch };
}
sourceKey.scene = {};
sourceKey.product = {};
sourceKey.materials = [];

test("GI V4: a window re-centres only past a quarter brick beyond its central brick", () => {
  // One level, 4 bricks per axis (central brick = origin + 2), edge 1.6 m.
  const one = giV3Settings({ levels: 1, logicalBricksPerAxis: 4 });
  let origins = giClipmapOrigins([0, 0, 0], one);
  assert.equal(origins[0][0], -2);
  // 1.2 bricks into the window: still inside central brick + hysteresis.
  let next = giClipmapOrigins([1.6 * 1.2, 0, 0], one, origins);
  assert.deepEqual(giChangedLevels(origins, next), []);
  // Head bob across a brick boundary does not move the window.
  for (const y of [-0.01, 0.01, -0.02, 0.02]) {
    next = giClipmapOrigins([1.6 * 1.2, y, 0], one, next);
    assert.deepEqual(giChangedLevels(origins, next), []);
  }
  // 1.3 bricks: re-centres on the camera's brick.
  next = giClipmapOrigins([1.6 * 1.3, 0, 0], one, next);
  assert.deepEqual(giChangedLevels(origins, next), [0]);
  assert.equal(next[0][0], -1);
  origins = next;
  // Stepping back by less than the hysteresis keeps the new window.
  next = giClipmapOrigins([1.6 * 0.9, 0, 0], one, origins);
  assert.equal(next[0][0], -1);
  assert.throws(() => giClipmapOrigins([1, Number.NaN, 0], one), RangeError);
});

test("GI V4: ring rows are a bijection of each window and a one-brick move scrolls exactly n² rows of that level", () => {
  const origins = giClipmapOrigins([3.3, 1.1, -7.9], settings);
  for (let level = 0; level < levels; level++) {
    const seen = new Set();
    for (let local = 0; local < n ** 3; local++) {
      const ring = level * n ** 3 + local;
      const { level: l, coord } = giRingCoord(ring, origins, n);
      assert.equal(l, level);
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(coord[axis] >= origins[level][axis] && coord[axis] < origins[level][axis] + n);
      }
      assert.equal(giRingIndex(level, coord, n), ring, "ring index of the held coordinate is the row itself");
      seen.add(coord.join("/"));
    }
    assert.equal(seen.size, n ** 3, `level ${level} rows cover the window exactly once`);
  }
  // Move level 0 by one brick along x only.
  const moved = origins.map((origin, level) => (level === 0 ? [origin[0] + 1, origin[1], origin[2]] : origin));
  const rows = giScrolledRows(origins, moved, n);
  assert.equal(rows.length, n * n, "exactly the entering slice");
  assert.ok(rows.every((ring) => ring < n ** 3), "only level 0 rows change");
  // Every scrolled row now holds a brick of the entering slice x = origin + n.
  for (const ring of rows) {
    assert.equal(giRingCoord(ring, moved, n).coord[0], origins[0][0] + n);
  }
  // A diagonal move by one brick on all three axes: n³ - (n-1)³ rows.
  const diagonal = origins.map((origin, level) => (level === 2 ? [origin[0] - 1, origin[1] + 1, origin[2] - 1] : origin));
  assert.equal(giScrolledRows(origins, diagonal, n).length, n ** 3 - (n - 1) ** 3);
  assert.equal(giScrolledRows(origins, origins, n).length, 0, "an unchanged window scrolls nothing");
});

test("GI V4: only the coarsest window, instances, Products, materials, coverage or pages rebuild the source", () => {
  const origins = giClipmapOrigins([0.5, 1.5, 2.5], settings);
  const key = sourceKey(origins);
  const initial = giSourceChange(null, key);
  assert.equal(initial.rebuild, true);
  assert.equal(initial.dirty, GI_ROW_DIRTY.build);
  assert.equal(giSourceChange(key, sourceKey(origins)).rebuild, false, "identical key");
  // Move every finer window but not the coarsest one.
  const finer = origins.map((origin, level) => (level === levels - 1 ? origin : [origin[0] + 3, origin[1] - 2, origin[2] + 1]));
  assert.ok(giChangedLevels(origins, finer).length === levels - 1);
  assert.equal(giSourceChange(key, sourceKey(finer)).rebuild, false, "finer window moves never rebuild the source");
  const coarse = origins.map((origin, level) => (level === levels - 1 ? [origin[0] + 1, origin[1], origin[2]] : origin));
  const window = giSourceChange(key, sourceKey(coarse));
  assert.equal(window.rebuild, true);
  assert.equal(window.capture, true);
  assert.equal(window.reasons.window, true);
  assert.equal(window.dirty, GI_ROW_DIRTY.soft, "a coarse window move keeps built bricks whose assignment digest matches");
  const instances = giSourceChange(key, sourceKey(origins, { instanceRevision: 8 }));
  assert.equal(instances.reasons.instances, true);
  assert.equal(instances.dirty & GI_ROW_DIRTY.build, GI_ROW_DIRTY.build);
  const products = giSourceChange(key, sourceKey(origins, { products: [{ product: sourceKey.product, revision: 3, generation: 2 }] }));
  assert.equal(products.reasons.products, true);
  assert.equal(products.capture, true);
  // A content revision alone is a page commit (tracked by readyHash), not a new Product.
  const committed = giSourceChange(key, sourceKey(origins, { products: [{ product: sourceKey.product, revision: 4, generation: 1 }] }));
  assert.equal(committed.rebuild, false, "a page commit elsewhere in the Product does not rebuild the source");
  const material = giSourceChange(key, sourceKey(origins, { materialRevision: 12 }));
  assert.equal(material.rebuild, true);
  assert.equal(material.capture, false, "a material change re-pins without a new capture");
  assert.equal(material.dirty, GI_ROW_DIRTY.material);
  const pages = giSourceChange(key, sourceKey(origins, { readyHash: 99 }));
  assert.equal(pages.reasons.pages, true);
  assert.equal(pages.capture, false);
  assert.equal(pages.dirty, GI_ROW_DIRTY.soft);
});

test("GI V4: a 10 s walk at 3 m/s rebuilds the source only when the coarsest window moves", () => {
  let origins = giClipmapOrigins([0, 1.7, 0], settings);
  let published = sourceKey(origins);
  let rebuilds = 0;
  let coarseMoves = 0;
  let scrolledRows = 0;
  const scrolls = new Array(levels).fill(0);
  for (let frame = 1; frame <= 600; frame++) {
    const t = frame / 60;
    // Walk along x with a little head bob and a slow drift in z.
    const position = [3 * t, 1.7 + 0.03 * Math.sin(t * 9), 0.4 * t];
    const next = giClipmapOrigins(position, settings, origins);
    for (const level of giChangedLevels(origins, next)) {
      scrolls[level]++;
    }
    if (giChangedLevels(origins, next).includes(levels - 1)) {
      coarseMoves++;
    }
    scrolledRows += giScrolledRows(origins, next, n).length;
    origins = next;
    const change = giSourceChange(published, sourceKey(origins));
    if (change.rebuild) {
      rebuilds++;
      published = sourceKey(origins);
    }
  }
  assert.equal(rebuilds, coarseMoves, "every rebuild is a coarse window move");
  assert.ok(rebuilds <= 2, `30 m of walking moves the 307 m window at most twice (got ${rebuilds})`);
  assert.ok(scrolls[0] >= 15, `the finest window follows the camera (${scrolls[0]} scrolls)`);
  // Each scroll replaces at most one slice per moved axis, never the whole window.
  assert.ok(scrolledRows < scrolls.reduce((sum, count) => sum + count, 0) * 3 * n * n,
    `scrolled ${scrolledRows} rows over ${scrolls.join("/")} scrolls`);
});

test("GI V4: coarse levels keep reserved slots and a full pool demotes the farthest finest bricks first", () => {
  const reservation = giSlotReservation(settings);
  assert.deepEqual(reservation.reserved.slice(0, levels - 2), new Array(levels - 2).fill(0));
  assert.equal(reservation.reserved[levels - 1], 90, "coarsest level reserves about 5 % of its window");
  assert.equal(reservation.reserved[levels - 2], 320, "next level reserves about 18.5 % of its window");
  assert.equal(reservation.shared, settings.brickCapacity - 410);
  assert.equal(reservation.evictableLevels, levels - 2);
  assert.throws(() => giSlotReservation({ ...settings, brickCapacity: 400 }), /exceed/);
  const half = n / 2;
  assert.equal(giWindowDistance([half, half - 1, half], n), 0, "central cells");
  assert.equal(giWindowDistance([0, half, half], n), half - 1, "boundary shell");
  assert.equal(giWindowDistance([n - 1, half, half], n), half - 1, "boundary shell, far side");
  const candidates = [
    { id: "L4 edge", level: 4, distance: 5 },
    { id: "L3 edge", level: 3, distance: 5 },
    { id: "L1 far", level: 1, distance: 5 },
    { id: "L0 near", level: 0, distance: 1 },
    { id: "L0 far", level: 0, distance: 5 },
    { id: "L0 centre", level: 0, distance: 0 },
    { id: "L2 mid", level: 2, distance: 3 }
  ];
  const order = giEvictionOrder(candidates, reservation).map((candidate) => candidate.id);
  assert.deepEqual(order, ["L0 far", "L0 near", "L1 far", "L2 mid"]);
  assert.ok(!order.includes("L4 edge") && !order.includes("L3 edge"), "reserved levels are never demoted");
  assert.ok(!order.includes("L0 centre"), "the bricks around the camera are never demoted");
});

test("GI V4: residency WGSL is generated from the same plan and the control layout fits the batch", () => {
  for (const stage of GI_RESIDENCY_STAGES) {
    assert.match(GI_WORLD_RESIDENCY_WGSL, new RegExp(`fn ${stage}\\(`), `${stage} entry point`);
  }
  assert.match(GI_WORLD_RESIDENCY_WGSL, new RegExp(`DIRTY_STARVED: u32 = ${GI_ROW_DIRTY.starved}u`));
  assert.match(GI_WORLD_RESIDENCY_WGSL, new RegExp(`DIRTY_BLOCKED: u32 = ${GI_ROW_DIRTY.blocked}u`));
  // WGSL forbids mixing * and ^ (or other bitwise operators) without parentheses.
  assert.doesNotMatch(GI_WORLD_RESIDENCY_WGSL, /[*/]\s*[^\s(][^;\n]*\s[\^|&]\s|[\^|&]\s[^;\n(]*\s[*/]\s/);
  const layout = giResidencyControlLayout(64, 4096);
  assert.equal(layout.buildQueueWordOffset, 48 + 5 * 64);
  assert.equal(layout.usedWordOffset, layout.buildQueueWordOffset + 4 * 64);
  assert.equal(layout.freeWordOffset, layout.usedWordOffset + 4096);
  assert.equal(layout.words, layout.freeWordOffset + 4096);
});

test("GI V4: cluster hashes replace string signatures and separate prefixes", () => {
  const a = giHashClusters(GI_HASH_SEED, [1, 2, 3]);
  assert.equal(a, giHashClusters(GI_HASH_SEED, Uint32Array.from([1, 2, 3])));
  assert.notEqual(a, giHashClusters(GI_HASH_SEED, [1, 2]));
  assert.notEqual(a, giHashClusters(GI_HASH_SEED, [3, 2, 1]));
  assert.notEqual(giHashClusters(GI_HASH_SEED, []), giHashClusters(GI_HASH_SEED, [0]));
});

test("GI voxel build hooks every VT miss return, including namespaced material programs", async () => {
  const { giVtMissHook } = await import("../../.test-dist/shaders/gi_voxel_build.js");
  // WorldRay planning renames declared identifiers, struct fields included.
  const namespaced = [
    "fn world_ray_gi_0_native_vt_physical(hit: world_ray_gi_0_NativeVtLookup) -> vec4f {",
    "  if hit.world_ray_gi_0_generation == 0u { return vec4f(0.0); }",
    "  return vec4f(1.0);",
    "}",
    "fn other(hit: NativeVtLookup) -> vec4f {",
    "  if hit.generation == 0u { return vec4f(0.0); }",
    "  return vec4f(1.0);",
    "}"
  ].join("\n");
  const hooked = giVtMissHook(namespaced, true);
  assert.equal(hooked.match(/gi_vt_invalid = true/g)?.length, 2, "both the namespaced and the plain miss are hooked");
  assert.match(hooked, /if hit\.world_ray_gi_0_generation == 0u \{ gi_vt_invalid = true; return vec4f\(0\.0\); \}/);
  assert.throws(() => giVtMissHook("fn f() -> vec4f { return vec4f(0.0); }", true), /no VT miss return/,
    "a VT material whose miss can no longer be found is rejected, never silently built black");
  assert.equal(giVtMissHook("fn f() -> vec4f { return vec4f(0.0); }", false), "fn f() -> vec4f { return vec4f(0.0); }",
    "non-VT materials are unchanged");
});
