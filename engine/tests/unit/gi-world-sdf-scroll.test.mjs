import assert from "node:assert/strict";
import test from "node:test";
import { giWorldSdfCompactRequests, giWorldSdfPageCoord, giWorldSdfRingSlot, giWorldSdfScrollRequests, giWorldSdfStableOrigin } from "../../.test-dist/render/gi/GiWorldSdf.js";

// G1 step 2 (world SDF composition): pure CPU ring/page-coordinate logic, no GPU involved.

test("giWorldSdfPageCoord: fine (0.1 m voxel, 0.7 m page span) and coarse (0.5 m voxel, 3.5 m page span)", () => {
  assert.deepEqual(giWorldSdfPageCoord([0, 0, 0], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([0.69, 0, 0], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([0.71, 0, 0], 0), [1, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([-0.01, 0, 0], 0), [-1, 0, 0], "floor division toward negative infinity");
  assert.deepEqual(giWorldSdfPageCoord([3.49, 0, 0], 1), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([3.51, 0, 0], 1), [1, 0, 0]);
});

test("giWorldSdfRingSlot: wraps toroidally and is always within [0, dim^3)", () => {
  const dim = 23;
  assert.equal(giWorldSdfRingSlot([0, 0, 0], dim), 0);
  const wrapped = giWorldSdfRingSlot([dim, 0, 0], dim);
  assert.equal(wrapped, giWorldSdfRingSlot([0, 0, 0], dim), "a full period returns to the same slot");
  const negative = giWorldSdfRingSlot([-1, -1, -1], dim);
  assert.ok(negative >= 0 && negative < dim ** 3, "negative coordinates still land in range");
  assert.equal(negative, giWorldSdfRingSlot([dim - 1, dim - 1, dim - 1], dim));
});

test("giWorldSdfScrollRequests: cold start requests the full dim^3 window", () => {
  const dim = 5;
  const requests = giWorldSdfScrollRequests(null, [0, 0, 0], dim);
  assert.equal(requests.length, dim ** 3);
  // Every coordinate in [-2, 2]^3 (half = 2 for dim 5) must be present exactly once.
  const seen = new Set(requests.map((r) => r.join(",")));
  assert.equal(seen.size, dim ** 3, "no duplicate requests");
  assert.ok(seen.has("-2,-2,-2") && seen.has("2,2,2"));
});

test("giWorldSdfScrollRequests: a one-axis shift by one page requests exactly one new shell", () => {
  const dim = 5; // half = 2, window covers [-2, 2] per axis
  const requests = giWorldSdfScrollRequests([0, 0, 0], [1, 0, 0], dim);
  // New window is x in [-1, 3]; old window was x in [-2, 2]. Only x == 3 is new (one 5x5 shell).
  assert.equal(requests.length, dim * dim);
  assert.ok(requests.every((r) => r[0] === 3));
});

test("giWorldSdfScrollRequests: no movement requests nothing", () => {
  const dim = 7;
  assert.equal(giWorldSdfScrollRequests([4, -3, 2], [4, -3, 2], dim).length, 0);
});

test("giWorldSdfScrollRequests: a full-size jump (lease regeneration) requests the whole window again", () => {
  const dim = 3;
  const previous = [0, 0, 0];
  const next = [100, 100, 100]; // far enough that no overlap remains
  assert.equal(giWorldSdfScrollRequests(previous, next, dim).length, dim ** 3);
});

test("a reversal drops stale fine pages rather than overwriting the same slots after live requests", () => {
  const dim = 23;
  const origin = [0, 0, 0];
  const neighbor = [1, 0, 0];
  const outbound = giWorldSdfScrollRequests(origin, neighbor, dim).slice(256).map((coord) => ({ coord, level: 0 }));
  const returning = giWorldSdfScrollRequests(neighbor, origin, dim).map((coord) => ({ coord, level: 0 }));
  const current = returning.find(({ coord }) => coord[1] === outbound[0].coord[1] && coord[2] === outbound[0].coord[2]);
  assert.equal(giWorldSdfRingSlot(current.coord, dim), giWorldSdfRingSlot(outbound[0].coord, dim));
  const coarse = { coord: current.coord, level: 1 };
  const pending = [current, ...returning, coarse, ...outbound];
  giWorldSdfCompactRequests(pending, [origin, origin], dim, new Uint8Array(2 * dim ** 3));
  assert.deepEqual(pending, [current, ...returning.filter((request) => request !== current), coarse]);
});

test("giWorldSdfStableOrigin: Schmitt hysteresis prevents boundary chatter during small camera orbits", () => {
  // Cold start uses exact page coord.
  const start = giWorldSdfStableOrigin(null, [0.35, 0.35, 0.35], 0);
  assert.deepEqual(start, [0, 0, 0]);
  // Moving 1.5m (< (2 + 0.5) * 0.7 = 1.75m from cell center 0.35m) holds origin steady.
  assert.deepEqual(giWorldSdfStableOrigin(start, [1.9, 0.35, 0.35], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfStableOrigin(start, [-1.2, 0.35, 0.35], 0), [0, 0, 0]);
  // Moving beyond 1.75m from center (0.35 + 1.8 = 2.15m -> page 3) advances cleanly.
  assert.deepEqual(giWorldSdfStableOrigin(start, [2.15, 0.35, 0.35], 0), [3, 0, 0]);
  // Coarse (3.5m span, hysteresis=1 -> threshold 5.25m from center 1.75m): holds at 6.9m, scrolls at 7.1m.
  const c0 = giWorldSdfStableOrigin(null, [1.75, 0, 0], 1);
  assert.deepEqual(c0, [0, 0, 0]);
  assert.deepEqual(giWorldSdfStableOrigin(c0, [6.9, 0, 0], 1), [0, 0, 0]);
  assert.deepEqual(giWorldSdfStableOrigin(c0, [7.1, 0, 0], 1), [2, 0, 0]);
});
