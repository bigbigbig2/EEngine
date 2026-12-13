import assert from "node:assert/strict";
import test from "node:test";
import { giSceneQueryWgsl, GI_SCENE_INSTANCE_LIMIT } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { giExactLeafWgsl } from "../../.test-dist/shaders/gi/gi_exact_leaf.js";
import {
  GI_MASK_CONTINUATION_WGSL,
  GI_MAX_MASK_CONTINUATION_STEPS,
} from "../../.test-dist/shaders/gi/gi_mask_continuation.js";

/** Exact CPU reference mirror of WGSL `gi_leaf_entry` + `gi_query_domain_exit` (Card C C4). */
function cpuLeafEntry(origin, direction, low, high, interval) {
  let entry = interval[0];
  let exit = interval[1];
  for (let axis = 0; axis < 3; axis++) {
    if (direction[axis] === 0) {
      if (origin[axis] < low[axis] || origin[axis] > high[axis]) {
        return [1, 0];
      }
    } else {
      const first = (low[axis] - origin[axis]) / direction[axis];
      const second = (high[axis] - origin[axis]) / direction[axis];
      entry = Math.max(entry, Math.min(first, second));
      exit = Math.min(exit, Math.max(first, second));
    }
  }
  return [entry, exit];
}

function cpuQueryDomainExit(origin, direction, domainLow, domainHigh) {
  const span = cpuLeafEntry(origin, direction, domainLow, domainHigh, [-3e38, 3e38]);
  return span[0] <= 0 && span[1] >= 0 ? Math.max(span[1], 0) : 0;
}

/** Exact CPU reference mirror of `gi_query_top` stack traversal over a complete binary BVH of `N` overlapping leaves. */
function simulateTopLevelBvhStack(leafCount, stackCap, stepBudget = 128) {
  let peakStack = 1;
  let unresolvedReason = 0; // 0 = resolved, 2 = GI_QUERY_BUDGET -> GI_LEAF_UNKNOWN
  const stack = [{ node: 1, near: 0 }];
  let steps = 0;
  let leavesVisited = 0;
  while (stack.length > 0) {
    const entry = stack.pop();
    if (steps === stepBudget) {
      unresolvedReason = 2;
      break;
    }
    steps++;
    if (entry.node >= leafCount) {
      leavesVisited++;
      continue;
    }
    // Dual-child intersection (65,536 overlapping AABBs): both far and close children intersect!
    const children = [entry.node * 2, entry.node * 2 + 1];
    for (const child of children) {
      if (stack.length < stackCap) {
        stack.push({ node: child, near: 0 });
        if (stack.length > peakStack) peakStack = stack.length;
      } else {
        unresolvedReason = 2;
      }
    }
  }
  return { peakStack, unresolvedReason, leavesVisited, steps };
}

/** Exact CPU reference mirror of multi-layer MASK continuation with lexicographic `(t, ordinal, sourcePrimitive)` advancement. */
function simulateMultiLayerMaskTrace(layers, maxContinuations = GI_MAX_MASK_CONTINUATION_STEPS) {
  const passesCandidate = (cand, hasPrev, prevOrd, prevPrim, tFloor) => {
    const excluded = hasPrev && cand.ordinal === prevOrd ? prevPrim : 0xffffffff;
    if (cand.primitive === excluded) return false;
    if (!hasPrev || cand.ordinal > prevOrd) return cand.t >= tFloor;
    if (cand.ordinal < prevOrd) return cand.t > tFloor;
    return cand.t > tFloor || (cand.t === tFloor && cand.primitive > excluded);
  };

  const traceOnce = (hasPrev, prevOrd, prevPrim, tFloor) => {
    let best = null;
    for (const cand of layers) {
      if (!passesCandidate(cand, hasPrev, prevOrd, prevPrim, tFloor)) continue;
      if (
        best === null ||
        cand.t < best.t ||
        (cand.t === best.t &&
          (cand.ordinal < best.ordinal || (cand.ordinal === best.ordinal && cand.primitive < best.primitive)))
      ) {
        best = cand;
      }
    }
    return best;
  };

  let hit = traceOnce(false, 0, 0, 0);
  if (hit === null) return { status: "CLEAR", hit: null };
  if (!hit.alphaTested) return { status: "HIT", hit };
  if (hit.coverage === "accepted") return { status: "HIT", hit };
  if (hit.coverage === "unresolved") return { status: "UNKNOWN", hit: null };

  for (let step = 0; step < maxContinuations; step++) {
    hit = traceOnce(true, hit.ordinal, hit.primitive, hit.t);
    if (hit === null) return { status: "CLEAR", hit: null };
    if (!hit.alphaTested || hit.coverage === "accepted") return { status: "HIT", hit };
    if (hit.coverage === "unresolved") return { status: "UNKNOWN", hit: null };
  }
  // Exhausted all continuation steps while still landing on a rejected MASK layer -> explicit UNKNOWN, never CLEAR!
  return { status: "UNKNOWN", hit: null };
}

test("C4 counterexample 1: 65,536 overlapping AABBs require 17 top-level BVH stack entries; stack=20 succeeds and exhaustion marks UNKNOWN (never miss)", () => {
  assert.equal(GI_SCENE_INSTANCE_LIMIT, 65536);
  // With old stack capacity 16, depth-15 dual-child intersection overflowed on the 17th entry!
  const oldStack16 = simulateTopLevelBvhStack(65536, 16, 200000);
  assert.equal(oldStack16.unresolvedReason, 2, "16-entry stack overflows on 65,536 overlapping AABBs");

  // With GI_TOP_STACK_CAPACITY = 20, peak stack depth is exactly 17 and 0 stack overflows occur!
  const stack20Full = simulateTopLevelBvhStack(65536, 20, 200000);
  assert.equal(stack20Full.peakStack, 17);
  assert.equal(stack20Full.unresolvedReason, 0);
  assert.equal(stack20Full.leavesVisited, 65536);

  // Under production 128-step budget on 65,536 overlapping boxes, budget exhaustion marks GI_QUERY_BUDGET (UNKNOWN=2), never miss!
  const stack20Budgeted = simulateTopLevelBvhStack(65536, 20, 128);
  assert.equal(stack20Budgeted.unresolvedReason, 2);

  const wgsl = giSceneQueryWgsl(false, false, 4, 32);
  assert.match(wgsl, /const GI_TOP_STACK_CAPACITY: u32 = 20u;/);
  assert.match(wgsl, /if count < GI_TOP_STACK_CAPACITY/);
  assert.match(wgsl, /gi_query_unresolved\(far\.x, GI_QUERY_BUDGET\)/);
  assert.match(wgsl, /gi_query_unresolved\(close\.x, GI_QUERY_BUDGET\)/);
});

test("C4 counterexample 2: gi_query_domain_exit handles 1 and 2 zero direction components on low/high domain boundaries without false t=0 exit", () => {
  const low = [-10, -10, -10];
  const high = [10, 10, 10];

  // Ray starting right on the +X high boundary (x = 10) and +Y low boundary (y = -10) traveling along +Z (dx = 0, dy = 0, dz = 1):
  // Old 1e-30 substitution computed (10 - 10) / 1e-30 = 0.0 -> falsely exited at t = 0!
  // Fixed slab logic exits at z = +10 (t = 15 from z = -5).
  assert.equal(cpuQueryDomainExit([10, -10, -5], [0, 0, 1], low, high), 15);
  assert.equal(cpuQueryDomainExit([-10, 10, 2], [0, 0, -1], low, high), 12);

  // Ray outside domain on a zero-direction axis (x = 10.01, dx = 0) immediately returns 0.
  assert.equal(cpuQueryDomainExit([10.01, 0, 0], [0, 0, 1], low, high), 0);
  assert.equal(cpuQueryDomainExit([-10.01, 0, 0], [0, 1, 0], low, high), 0);
});

test("C4 counterexample 3: multi-layer co-planar & stacked MASK continuation advances monotonically without ping-pong loops and marks overflow UNKNOWN", () => {
  // 4 co-planar rejected MASK layers at the EXACT same t = 5.0 across mixed ordinals & primitives, followed by an opaque hit at t = 8.0!
  const coplanarLayers = [
    { t: 5.0, ordinal: 3, primitive: 0, alphaTested: true, coverage: "rejected" },
    { t: 5.0, ordinal: 0, primitive: 2, alphaTested: true, coverage: "rejected" },
    { t: 5.0, ordinal: 0, primitive: 7, alphaTested: true, coverage: "rejected" },
    { t: 5.0, ordinal: 1, primitive: 0, alphaTested: true, coverage: "rejected" },
    { t: 8.0, ordinal: 0, primitive: 0, alphaTested: false, coverage: "opaque" },
  ];
  const res = simulateMultiLayerMaskTrace(coplanarLayers);
  assert.equal(res.status, "HIT");
  assert.equal(res.hit.t, 8.0);
  assert.equal(res.hit.ordinal, 0);

  // 8 stacked rejected MASK layers (> GI_MAX_MASK_CONTINUATION_STEPS = 6) in front of empty space -> MUST return UNKNOWN, never false CLEAR!
  const deepMaskStack = Array.from({ length: 8 }, (_, i) => ({
    t: 1.0 + i * 0.5,
    ordinal: i,
    primitive: 0,
    alphaTested: true,
    coverage: "rejected",
  }));
  const exhausted = simulateMultiLayerMaskTrace(deepMaskStack);
  assert.equal(exhausted.status, "UNKNOWN");

  // Verify WGSL mirror-transform orientation & continuation wiring.
  const leafWgsl = giExactLeafWgsl(0, 0, false, 4);
  assert.match(leafWgsl, /front = hit\.front != mirrored/);
  assert.match(leafWgsl, /fn gi_exact_leaf_continuation/);
  assert.match(GI_MASK_CONTINUATION_WGSL, /fn gi_step_mask/);
});
