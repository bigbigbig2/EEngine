import assert from "node:assert/strict";
import { test } from "node:test";
import { GiWorldDemand } from "../../.test-dist/render/gi/v3/GiWorldDemand.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";

test("M1 View union retains full keys, rolls only across brick boundaries and rejects whole excess", () => {
  const demand = new GiWorldDemand(giV3Settings({ levels: 1, logicalBricksPerAxis: 2 }));
  const first = {}, second = {};
  demand.setView(first, [-0.01, 0, 0]);
  const a = demand.capture(16), revision = demand.version;
  assert.equal(a.length, 8);
  demand.setView(first, [-0.02, 0, 0]);
  assert.equal(demand.version, revision);
  assert.equal(demand.capture(16), a);
  demand.setView(second, [100, 0, 0]);
  assert.equal(demand.capture(16).length, 16);
  assert.throws(() => { demand.setView(second, [101.6, 0, 0]); demand.capture(8); }, /union/);
  demand.releaseView(second);
  assert.equal(demand.capture(16).length, 8);
  assert.throws(() => demand.setView(first, [1, NaN, 0]), RangeError);
  assert.equal(demand.capture(16).length, 8);
  demand.releaseView(first);
  assert.equal(demand.capture(16).length, 0);
});

test("W8 P0: a window re-centres only past a quarter brick beyond its central brick", () => {
  // One level, 4 bricks per axis (central brick = origin + 2), edge 1.6 m.
  const demand = new GiWorldDemand(giV3Settings({ levels: 1, logicalBricksPerAxis: 4 }));
  const view = {};
  const originX = () => Math.min(...demand.capture(64).map((brick) => brick.coord[0]));
  demand.setView(view, [0, 0, 0]);
  const start = demand.version;
  assert.equal(originX(), -2);
  // 1.2 bricks into the window: still inside central brick + hysteresis.
  demand.setView(view, [1.6 * 1.2, 0, 0]);
  assert.equal(demand.version, start);
  // Head bob across a brick boundary does not move the window.
  for (const y of [-0.01, 0.01, -0.02, 0.02]) {
    demand.setView(view, [1.6 * 1.2, y, 0]);
  }
  assert.equal(demand.version, start);
  // 1.3 bricks: re-centres on the camera's brick.
  demand.setView(view, [1.6 * 1.3, 0, 0]);
  assert.equal(demand.version, start + 1);
  assert.equal(originX(), -1);
  // Stepping back by less than the hysteresis keeps the new window.
  demand.setView(view, [1.6 * 0.9, 0, 0]);
  assert.equal(demand.version, start + 1);
  assert.equal(originX(), -1);
});

test("W8 P0: capture order and union match the reference (ring index, then coordinate; no duplicates)", () => {
  const settings = giV3Settings({ levels: 2, logicalBricksPerAxis: 4 });
  const demand = new GiWorldDemand(settings);
  const a = {}, b = {};
  demand.setView(a, [0.3, 0.1, -0.2]);
  demand.setView(b, [2.1, 0.1, 1.9]);
  const captured = demand.capture(1024);
  // Reference: the pre-W8 algorithm (string-keyed union, full sort).
  const d = settings.logicalBricksPerAxis;
  const wrap = (c) => ((c % d) + d) % d;
  const keys = new Map();
  for (const position of [[0.3, 0.1, -0.2], [2.1, 0.1, 1.9]]) {
    for (let level = 0; level < settings.levels; level++) {
      const edge = settings.baseVoxelSize * 2 ** level * 8;
      const origin = position.map((v) => Math.floor(v / edge) - Math.floor(d / 2));
      for (let z = 0; z < d; z++) for (let y = 0; y < d; y++) for (let x = 0; x < d; x++) {
        const coord = [origin[0] + x, origin[1] + y, origin[2] + z];
        const key = `${level}/${coord.join("/")}`;
        if (!keys.has(key)) keys.set(key, { key, ringIndex: level * d ** 3 + wrap(coord[0]) + d * (wrap(coord[1]) + d * wrap(coord[2])), coord });
      }
    }
  }
  const reference = [...keys.values()].sort((p, q) => p.ringIndex - q.ringIndex ||
    p.coord[0] - q.coord[0] || p.coord[1] - q.coord[1] || p.coord[2] - q.coord[2]);
  assert.deepEqual(captured.map((brick) => brick.key), reference.map((brick) => brick.key));
  assert.deepEqual(captured.map((brick) => brick.ringIndex), reference.map((brick) => brick.ringIndex));
  // Bounds are the brick cells, outward-rounded to f32.
  const brick = captured[0];
  const edge = settings.baseVoxelSize * 2 ** brick.level * 8;
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(brick.bounds.min[axis] <= brick.coord[axis] * edge && brick.bounds.max[axis] >= (brick.coord[axis] + 1) * edge);
  }
  // An unchanged revision returns the same frozen capture; unchanged levels reuse their bricks.
  assert.equal(demand.capture(1024), captured);
  demand.setView(b, [2.1 + 1.6 * 2, 0.1, 1.9]);
  const moved = demand.capture(1024);
  const level1 = new Set(captured.filter((x) => x.level === 1));
  assert.ok(moved.filter((x) => x.level === 1 && level1.has(x)).length > 0);
});
