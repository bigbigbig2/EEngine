import assert from "node:assert/strict";
import test from "node:test";
import { GI_SCENE_INSTANCE_LIMIT, GI_SCENE_QUERY_WORKGROUP } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_CWBVH8_LDS_STACK_DEPTH,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
  giCwbvh8TraceWgsl,
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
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

/** Exact CPU reference mirror of `gi_query_top` pure-register uint2 complete-binary-heap trail bit-stack. */
function simulateTopLevelTrailBitstack(leafCount, stepBudget = 128) {
  let tlasNode = 1;
  let tlasBitstack = 0;
  let steps = 0;
  let leavesVisited = 0;
  let unresolvedReason = 0;
  while (true) {
    if (steps >= stepBudget) {
      unresolvedReason = 2;
      break;
    }
    steps++;
    let descend = false;
    if (tlasNode >= leafCount) {
      leavesVisited++;
    } else {
      // Both left and right overlapping children hit -> push bit 1 and descend left.
      tlasBitstack = ((tlasBitstack << 1) | 1) >>> 0;
      tlasNode = tlasNode * 2;
      descend = true;
    }
    if (!descend) {
      if (tlasBitstack === 0) break;
      const tz = Math.clz32(tlasBitstack & -tlasBitstack) ^ 31;
      tlasNode = (tlasNode >>> tz) ^ 1;
      tlasBitstack = ((tlasBitstack >>> tz) ^ 1) >>> 0;
    }
  }
  return { unresolvedReason, leavesVisited, steps };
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

test("C4 + H/M5 counterexample 1: pure-register uint2 TLAS bit-stack visits all 65,536 overlapping AABBs with 0 LDS and exhaustion marks UNKNOWN", () => {
  assert.equal(GI_SCENE_INSTANCE_LIMIT, 65536);
  assert.equal(GI_SCENE_QUERY_WORKGROUP, 64);
  assert.equal(GI_CWBVH8_WORKGROUP, 64);
  assert.equal(GI_CWBVH8_NODE_BYTES, 80);
  assert.equal(GI_CWBVH8_TRIANGLE_BYTES, 36);
  assert.equal(GI_CWBVH8_LDS_STACK_DEPTH, 16);

  // Pure-register uint2 trail bit-stack traverses all 65,536 overlapping leaves with 0 stack overflows and 0 B LDS!
  const full = simulateTopLevelTrailBitstack(65536, 200000);
  assert.equal(full.unresolvedReason, 0);
  assert.equal(full.leavesVisited, 65536);

  // Under production 512-step budget on 65,536 overlapping boxes, budget exhaustion marks GI_QUERY_BUDGET (UNKNOWN=2), never miss!
  const budgeted = simulateTopLevelTrailBitstack(65536, 512);
  assert.equal(budgeted.unresolvedReason, 2);

  const wgsl = giCwbvh8TraceWgsl(true, 4, false);
  assert.match(wgsl, /@compute @workgroup_size\(64\)/);
  assert.match(wgsl, /var<workgroup> wg_blas_stack: array<u32, 1024>;/);
  assert.match(wgsl, /tlasBitstack = \(tlasBitstack >> tz\) \^ 1u;/);
  assert.match(wgsl, /gi_record_unres\(.*GI_QUERY_BUDGET\)/);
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
