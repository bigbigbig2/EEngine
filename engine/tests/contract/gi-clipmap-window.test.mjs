import assert from "node:assert/strict";
import { test } from "node:test";
import { giWorldSettings } from "../../.test-dist/render/gi/GiWorldSettings.js";
import {
  giChangedLevels,
  giClipmapOrigins,
  giRingCoord,
  giRingIndex,
  giScrolledRows
} from "../../.test-dist/render/gi/GiClipmapWindowPlan.js";
import {
  GiComposeState,
  giComposeOrder,
  giRowSignatures,
  giSdfInstanceSignatures
} from "../../.test-dist/render/gi/GiSdfClipmapPlan.js";

const settings = giWorldSettings();
const n = settings.logicalBricksPerAxis;
const levels = settings.levels;

test("GI clipmap: a window re-centres only past a quarter brick beyond its central brick", () => {
  // One level, 4 bricks per axis (central brick = origin + 2), edge 1.6 m.
  const one = giWorldSettings({ levels: 1, logicalBricksPerAxis: 4 });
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

test("GI clipmap: ring rows are a bijection of each window and a one-brick move scrolls exactly n² rows of that level", () => {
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

/** CSR grid with instance lists at the given (level, window-local brick) cells. */
function gridWith(geometry, cells) {
  const rows = geometry.levels * geometry.bricksPerAxis ** 3;
  const lists = Array.from({ length: rows }, () => []);
  for (const { level, local, instances } of cells) {
    const origin = geometry.origins[level];
    const row = giRingIndex(level, local.map((v, i) => origin[i] + v), geometry.bricksPerAxis);
    lists[row].push(...instances);
  }
  const offsets = new Uint32Array(rows + 1);
  for (let row = 0; row < rows; row++) offsets[row + 1] = offsets[row] + lists[row].length;
  return { offsets, instances: Uint32Array.from(lists.flat()), entries: offsets[rows] };
}

test("GI P2-3: row signatures change exactly with the brick, its instances' placement or mips", () => {
  const geometry = { origins: giClipmapOrigins([0, 0, 0], settings), baseVoxelSize: 0.2, levels: 2, bricksPerAxis: 6 };
  const assets = [{ key: "p/0" }, { key: "p/1" }];
  const placement = (x) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]);
  const instances = [
    { asset: 0, transform: placement(0), sceneSlot: 0 },
    { asset: 1, transform: placement(1), sceneSlot: 1 }
  ];
  const grid = gridWith(geometry, [
    { level: 0, local: [1, 1, 1], instances: [0] },
    { level: 1, local: [2, 2, 2], instances: [0, 1] }
  ]);
  const base = giRowSignatures(geometry, grid, giSdfInstanceSignatures(assets, instances, [7, 7]));
  const same = giRowSignatures(geometry, grid, giSdfInstanceSignatures(assets, instances, [7, 7]));
  assert.deepEqual(base, same, "deterministic");
  const rowA = giRingIndex(0, [1, 1, 1].map((v, i) => geometry.origins[0][i] + v), 6);
  const rowB = giRingIndex(1, [2, 2, 2].map((v, i) => geometry.origins[1][i] + v), 6);
  const differs = (a, b) =>
    [...Array(a.length / 2).keys()].filter((row) => a[row * 2] !== b[row * 2] || a[row * 2 + 1] !== b[row * 2 + 1]);
  const moved = giRowSignatures(
    geometry,
    grid,
    giSdfInstanceSignatures(assets, [instances[0], { ...instances[1], transform: placement(1.5) }], [7, 7])
  );
  assert.deepEqual(differs(base, moved), [rowB], "moving instance 1 changes only the row listing it");
  const mips = giRowSignatures(geometry, grid, giSdfInstanceSignatures(assets, instances, [3, 7]));
  assert.deepEqual(
    differs(base, mips).sort((a, b) => a - b),
    [rowA, rowB].sort((a, b) => a - b),
    "asset 0 losing a mip changes both rows"
  );
  const scrolled = { ...geometry, origins: geometry.origins.map((o, level) => (level === 0 ? [o[0] + 1, o[1], o[2]] : o)) };
  const empty = gridWith(scrolled, []);
  const after = giRowSignatures(scrolled, empty, giSdfInstanceSignatures(assets, instances, [7, 7]));
  assert.ok(differs(base, after).length > 6 * 6, "a scroll changes the entering rows (and the cleared ones)");
});

test("GI P2-3: composition takes coarsest rows first, nearest first, and settles with its submission", () => {
  const geometry = { origins: giClipmapOrigins([0, 0, 0], settings), baseVoxelSize: 0.2, levels: 3, bricksPerAxis: 4 };
  const rows = 3 * 64;
  const order = giComposeOrder(geometry, [0, 0, 0]);
  assert.equal(new Set(order).size, rows);
  assert.ok(order.subarray(0, 64).every((row) => row >= 128), "coarsest level first");
  const signatures = Uint32Array.from({ length: rows * 2 }, (_, i) => i + 1);
  const state = new GiComposeState(rows);
  state.setTarget(signatures, order);
  assert.equal(state.dirtyCount(), rows);
  const first = state.take(50, 1);
  assert.equal(first.length, 50);
  assert.equal(state.dirtyCount(), rows - 50, "in-flight rows are not taken again");
  state.revert(first, 1);
  assert.equal(state.dirtyCount(), rows, "an aborted frame leaves its rows dirty");
  const again = state.take(64, 2);
  state.commit(again, 2, state.signaturesOf(again));
  assert.equal(state.dirtyCount(2, 64), 0, "the coarsest level is composed");
  // A target change of one composed row makes it dirty again; others stay.
  const changed = signatures.slice();
  changed[again[0] * 2] ^= 1;
  state.setTarget(changed, order);
  assert.equal(state.dirtyCount(2, 64), 1);
  // Two in-flight submissions of one row: the older commit does not clear the newer flight.
  const a = state.take(1, 3);
  changed[a[0] * 2] ^= 2;
  state.setTarget(changed, order);
  const b = state.take(1, 4);
  assert.deepEqual(a, b);
  state.commit(a, 3, [[1, 1]]);
  assert.equal(state.dirty(a[0]), false, "the newer flight is still pending, so the row is not re-taken");
  state.revert(b, 4);
  assert.equal(state.dirty(a[0]), true, "the newer flight aborted: the row is dirty again");
});
