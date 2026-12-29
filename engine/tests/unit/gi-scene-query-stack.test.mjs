import assert from "node:assert/strict";
import test from "node:test";
import { GI_SCENE_INSTANCE_LIMIT, GI_SCENE_QUERY_WORKGROUP } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_CWBVH8_LDS_STACK_DEPTH,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
  giCwbvh8RefractTraceCore8InlineWgsl,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8TraceWgsl,
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {
  buildQueryHeaderInitWords,
  computeQueryArenaLayout,
  decodeQueryHeaders,
  QUERY_HEADER_BYTES,
  QUERY_HEADER_WORDS,
  QUERY_HEADER_WORD_OFFSETS,
  QUERY_KIND,
  verifyQueryWaveConservation,
} from "../../.test-dist/gpu/QueryQueueAbi.js";
import { giSurfaceCacheSplitCwbvh8TraceWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import { giScreenProbeWorldTraceCwbvh8Wgsl } from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { reflCwbvhMirrorBounceWgsl } from "../oracle/reference/reflection-legacy-hit-light.mjs";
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

test("R2.02 QueryHeader ABI layout and wave input conservation positive & negative controls", () => {
  assert.equal(QUERY_HEADER_WORDS, 16);
  assert.equal(QUERY_HEADER_BYTES, 64);

  const layout = computeQueryArenaLayout(64, 256, 4);
  const words = buildQueryHeaderInitWords(layout, {
    kind: QUERY_KIND.CLOSEST_HIT,
    layoutEpoch: 0x1234abcd,
    wave0Count: 100,
    indirectWave0: false,
  });

  // Positive control: 3-wave lossless handoff (100 -> 35 -> 7 -> 0).
  const setWave = (w, count, resolved, continued, explicitUnresolved, overflow = 0) => {
    const off = w * QUERY_HEADER_WORDS;
    words[off + QUERY_HEADER_WORD_OFFSETS.count] = count;
    words[off + QUERY_HEADER_WORD_OFFSETS.resolved] = resolved;
    words[off + QUERY_HEADER_WORD_OFFSETS.continued] = continued;
    words[off + QUERY_HEADER_WORD_OFFSETS.explicitUnresolved] = explicitUnresolved;
    words[off + QUERY_HEADER_WORD_OFFSETS.overflow] = overflow;
  };
  setWave(0, 100, 60, 35, 5);
  setWave(1, 35, 28, 7, 0);
  setWave(2, 7, 6, 0, 1);
  setWave(3, 0, 0, 0, 0);
  words[QUERY_HEADER_WORD_OFFSETS.spillUsed] = 84;

  const decoded = decodeQueryHeaders(words, 4);
  assert.equal(decoded[0].kind, QUERY_KIND.CLOSEST_HIT);
  assert.equal(decoded[0].layoutEpoch, 0x1234abcd);
  const okReport = verifyQueryWaveConservation(decoded);
  assert.equal(okReport.valid, true, okReport.violations.join("; "));
  assert.equal(okReport.totalReceivedWave0, 100);
  assert.equal(okReport.totalResolved, 94);
  assert.equal(okReport.totalExplicitUnresolved, 6);
  assert.equal(okReport.maxWaveReached, 2);
  assert.equal(okReport.spillUsed, 84);

  // Negative control 1: silently dropped ray on wave 1 breaks wave conservation.
  setWave(1, 35, 27, 7, 0);
  const badSum = verifyQueryWaveConservation(decodeQueryHeaders(words, 4));
  assert.equal(badSum.valid, false);

  // Negative control 2: wave 2 received count disagrees with wave 1 continued count.
  setWave(1, 35, 28, 7, 0);
  setWave(2, 6, 6, 0, 0);
  const badHandoff = verifyQueryWaveConservation(decodeQueryHeaders(words, 4));
  assert.equal(badHandoff.valid, false);

  // Negative control 3: final wave emits continuation with no downstream wave.
  setWave(2, 7, 6, 1, 0);
  setWave(3, 1, 0, 1, 0);
  const badFinal = verifyQueryWaveConservation(decodeQueryHeaders(words, 4));
  assert.equal(badFinal.valid, false);
});

/** Exact CPU reference mirror of R2.02 multi-wave finite-stack spill-pool LIFO closest-hit traversal. */
function simulateFiniteStackMultiWave(nodes, stackDepth, maxWaves, spillCapacity) {
  // Each node: { nearT, farT, children?: number[], leafTris?: { t: number, id: number }[] }
  const spillPool = [];
  const headers = Array.from({ length: maxWaves }, (_, w) => ({
    waveIndex: w,
    count: w === 0 ? 1 : 0,
    resolved: 0,
    continued: 0,
    explicitUnresolved: 0,
    overflow: 0,
    spillUsed: 0,
  }));

  let cont = {
    requestId: 0,
    bestT: 100.0,
    bestId: -1,
    unresT: Infinity,
    nodeGroup: [0], // pending siblings at current level
    spillHead: -1,
    nearBound: 0.0,
  };

  let finalResult = null;
  for (let w = 0; w < maxWaves && cont !== null; w++) {
    const hdr = headers[w];
    let { bestT, bestId, unresT, nodeGroup, spillHead, nearBound } = cont;
    const ldsStack = [];
    cont = null;

    while (true) {
      if (nodeGroup.length > 0) {
        const cur = nodeGroup[0];
        const rem = nodeGroup.slice(1);
        if (rem.length > 0) {
          if (ldsStack.length < stackDepth) {
            ldsStack.push(rem);
          } else if (w + 1 < maxWaves && spillPool.length + ldsStack.length + 1 <= spillCapacity) {
            let prev = spillHead;
            for (const entry of ldsStack) {
              spillPool.push({ entry, prev });
              prev = spillPool.length - 1;
            }
            spillPool.push({ entry: rem, prev });
            prev = spillPool.length - 1;
            headers[0].spillUsed = spillPool.length;
            hdr.continued++;
            headers[w + 1].count++;
            cont = { requestId: 0, bestT, bestId, unresT, nodeGroup: [cur], spillHead: prev, nearBound };
            break;
          } else {
            hdr.overflow++;
            unresT = Math.min(unresT, nearBound);
          }
        }
        nodeGroup = [];
        const node = nodes[cur];
        if (node.nearT > bestT) {
          continue;
        }
        if (node.leafTris) {
          for (const tri of node.leafTris) {
            if (tri.t < bestT) {
              bestT = tri.t;
              bestId = tri.id;
            }
          }
        }
        if (node.children && node.children.length > 0) {
          const hitChildren = node.children
            .filter((cid) => nodes[cid].nearT <= bestT)
            .sort((a, b) => nodes[a].nearT - nodes[b].nearT);
          if (hitChildren.length > 0) {
            const first = hitChildren[0];
            const rest = hitChildren.slice(1);
            if (rest.length > 0) {
              if (ldsStack.length < stackDepth) {
                ldsStack.push(rest);
              } else if (w + 1 < maxWaves && spillPool.length + ldsStack.length + 1 <= spillCapacity) {
                let prev = spillHead;
                for (const entry of ldsStack) {
                  spillPool.push({ entry, prev });
                  prev = spillPool.length - 1;
                }
                spillPool.push({ entry: rest, prev });
                prev = spillPool.length - 1;
                headers[0].spillUsed = spillPool.length;
                hdr.continued++;
                headers[w + 1].count++;
                cont = { requestId: 0, bestT, bestId, unresT, nodeGroup: [first], spillHead: prev, nearBound };
                break;
              } else {
                hdr.overflow++;
                unresT = Math.min(unresT, nearBound);
              }
            }
            nodeGroup = [first];
          }
        }
      } else if (ldsStack.length > 0) {
        nodeGroup = ldsStack.pop();
      } else if (spillHead >= 0) {
        nodeGroup = spillPool[spillHead].entry;
        spillHead = spillPool[spillHead].prev;
      } else {
        if (unresT <= bestT) {
          hdr.explicitUnresolved++;
          finalResult = { status: "UNRESOLVED", bestT, bestId: -1 };
        } else if (bestId >= 0) {
          hdr.resolved++;
          finalResult = { status: "HIT", bestT, bestId };
        } else {
          hdr.resolved++;
          finalResult = { status: "CLEAR", bestT, bestId: -1 };
        }
        break;
      }
    }
  }
  return { finalResult, headers };
}

test("R2.02 finite-stack LIFO spill finds nearer hit in later branch under stackDepth=1 and never finalizes truncated candidate on overflow", () => {
  // Deep tree: near-AABB branch descends first and hits FAR triangle (t=8.0), while a deeper
  // sibling branch (spilled under stackDepth=1!) holds the true NEAR triangle (t=2.0).
  const nodes = [
    { nearT: 1.0, farT: 10.0, children: [1, 2] }, // 0: root
    { nearT: 1.0, farT: 10.0, children: [3, 4] }, // 1: near-AABB subtree
    { nearT: 1.5, farT: 4.0, leafTris: [{ t: 2.0, id: 99 }] }, // 2: later branch with NEAR triangle (t=2.0)!
    { nearT: 1.0, farT: 9.0, children: [5, 6] }, // 3: deeper decoy
    { nearT: 1.2, farT: 9.0, leafTris: [{ t: 7.5, id: 44 }] }, // 4
    { nearT: 1.0, farT: 9.0, leafTris: [{ t: 8.0, id: 10 }] }, // 5: first visited leaf (FAR t=8.0)
    { nearT: 1.1, farT: 9.0, leafTris: [{ t: 6.5, id: 20 }] }, // 6
  ];

  // Positive control: stackDepth=1 spills across waves and converges to exact nearest hit t=2.0 (id=99)!
  const ok = simulateFiniteStackMultiWave(nodes, 1, 8, 64);
  assert.deepEqual(ok.finalResult, { status: "HIT", bestT: 2.0, bestId: 99 });
  assert.ok(ok.headers[0].continued === 1, "stackDepth=1 must trigger wave continuation");
  assert.ok(verifyQueryWaveConservation(ok.headers).valid);

  // Negative control: maxWaves=1 cannot spill -> MUST report UNRESOLVED, never finalize decoy t=8.0 and never CLEAR!
  const capped = simulateFiniteStackMultiWave(nodes, 1, 1, 64);
  assert.equal(capped.finalResult.status, "UNRESOLVED");
  assert.equal(capped.headers[0].explicitUnresolved, 1);
  assert.ok(verifyQueryWaveConservation(capped.headers).valid);

  // Negative control: spillCapacity=0 -> overflow recorded and reports UNRESOLVED, never decoy hit!
  const noSpill = simulateFiniteStackMultiWave(nodes, 1, 8, 0);
  assert.equal(noSpill.finalResult.status, "UNRESOLVED");
  assert.ok(noSpill.headers[0].overflow > 0);
  assert.ok(verifyQueryWaveConservation(noSpill.headers).valid);
});

test("R2.02 WGSL contracts: :3139 forbids finalizing truncated candidates, multi-wave trace emits continue entry, shadow & callers never treat unresolved as lit", () => {
  const multiWaveWgsl = giCwbvh8TraceWgsl(true, 1, false, 2, true);
  assert.match(multiWaveWgsl, /var<workgroup> wg_blas_stack: array<u32, 128>;/);
  assert.match(multiWaveWgsl, /fn gi_try_spill_and_yield/);
  assert.match(multiWaveWgsl, /fn gi_cwbvh8_trace_continue/);
  assert.match(multiWaveWgsl, /QUERY_HDR_RESOLVED/);
  assert.match(multiWaveWgsl, /QUERY_HDR_CONTINUED/);
  assert.match(multiWaveWgsl, /QUERY_HDR_EXPLICIT_UNRESOLVED/);

  const inlineWgsl = giCwbvh8RefractTraceInlineWgsl(64, 1, true, 6);
  assert.match(inlineWgsl, /let unresolvedBeforeBest = unresT < 3\.0e38 && \(bestOrdinal == 0xffffffffu \|\| unresT <= bestT\);/);
  assert.match(inlineWgsl, /let hitFound = bestOrdinal != 0xffffffffu && !unresolvedBeforeBest;/);
  assert.match(inlineWgsl, /result\.escaped = !hitFound && !truncated && !unresolvedBeforeBest;/);

  const core8Wgsl = giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 5);
  assert.match(core8Wgsl, /let unresolvedBeforeBest = unresT < 3\.0e38 && \(best\.status == RFR_QUERY_MISS \|\| unresT <= bitcast<f32>\(best\.key\.x\)\);/);

  assert.match(GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, /blasSteps >= sh_limits\.y[\s\S]{0,120}statusHit\.x \|= 8u/);

  const scTrace = giSurfaceCacheSplitCwbvh8TraceWgsl();
  assert.match(scTrace, /select\(select\(0u, 3u, hit\.escaped\), 1u, hit\.hit\)/);
  assert.match(scTrace, /if hit\.escaped \{\s*out\.surf\.w \|= 1u;/);
  assert.match(giScreenProbeWorldTraceCwbvh8Wgsl(), /if hit\.escaped \{\s*out\.surf\.w \|= 1u;/);
  assert.match(reflCwbvhMirrorBounceWgsl(), /if \(tr\.escaped\) \{\s*b2Rad \+= b2Tp \* diffSun2;/);
});
