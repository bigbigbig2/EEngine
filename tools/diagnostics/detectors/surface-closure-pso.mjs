// Automated Ruler-v2 #9 physical & lifecycle detectors for Module G + D/M8:
// 1. `detectCoplanarWinnerCorruption`: catches Scheme 2B HW MRT (`depthCompare: "equal"`, `depthReadOnly: true`)
//    coplanar loser triangles overwriting `RT0..RT2` when `visibility` winner identity is not checked.
// 2. `detectVtMipSeamAndIndexSpill`: catches `1/8 HW VT Feedback` missing `floor(lambda) + 1` trilinear partner pages
//    across HW/SW seams (`native_packet_visibility.ts:1205`) and `view_geometry_route.ts:461` proportional index
//    truncation dropping visible triangles instead of spilling excess clusters to `vis_bins`.
// 3. `verifyProvokingMeshlet8Bit`: reference constructive algorithm & verifier for `zeux/meshoptimizer` (MIT)
//    `meshopt_generateProvokingIndexBuffer` cyclic CCW rotation on `<= 128`-tri V5 clusters, proving 8-bit slot
//    `(hw_idx << 8u) | slot8` recovers bit-exact `local_primitive` (`0..127`) without `@builtin(primitive_index)`.
// 4. `auditSparseTileClosurePool`: validates `8x8` Dual-Bitmask (`POPC`) Variable-Slab (`0 / 16 / 32 B`) OpenPBR
//    Closure Pool (`0 B` full-screen `RT3`, `0` weather-allocated slabs, subset bitmask invariant, collision-free
//    `countOneBits` offsets, and `0 B` pool when zero authored extended materials exist).
// 5. `auditPsoColdCompileAndStreamingTail`: enforces D/M8 `0` main-loop sync pipeline creations, single-module
//    `override` cold-compile ceiling, VSM cluster-page triangle-incidence cap (blocking `<= 4096` caster bypass),
//    quiet-frame EMA marginal streaming budget (no `18.33 ms` 60 Hz constant), and Single-Heavy-Event exclusivity.

function round(v, d = 4) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return null;
  }
  const k = 10 ** d;
  return Math.round(v * k) / k;
}

function popcnt32(u) {
  let x = u >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * 1) Coplanar Winner Integrity Detector (`NativePacketPipelines.ts:119` & `native_packet_visibility.ts:912`).
 * Verifies that every coplanar pixel's shaded G-Buffer owner & albedo match the `visibility` winner identity.
 */
export function detectCoplanarWinnerCorruption({
  visibilityWinnerKey,
  shadedOwnerKey,
  gbufferAlbedo = null,
  expectedWinnerAlbedo = null,
  coplanarMask = null,
  maxCorruptedPixels = 0,
  maxAlbedoAbsErr = 2 / 255
}) {
  if (!visibilityWinnerKey || !shadedOwnerKey || visibilityWinnerKey.length !== shadedOwnerKey.length || visibilityWinnerKey.length === 0) {
    return { status: "INVALID", reason: "visibilityWinnerKey and shadedOwnerKey must be non-empty equal-length arrays." };
  }
  const n = visibilityWinnerKey.length;
  if (gbufferAlbedo && expectedWinnerAlbedo && (gbufferAlbedo.length !== n * 3 || expectedWinnerAlbedo.length !== n * 3)) {
    return { status: "INVALID", reason: "gbufferAlbedo and expectedWinnerAlbedo must have length 3 * pixelCount." };
  }

  let evaluatedPixels = 0;
  let ownerMismatchPixels = 0;
  let albedoMismatchPixels = 0;
  let worstAlbedoErr = 0;

  for (let i = 0; i < n; i++) {
    if (coplanarMask && !coplanarMask[i]) {
      continue;
    }
    evaluatedPixels += 1;
    if (visibilityWinnerKey[i] !== shadedOwnerKey[i]) {
      ownerMismatchPixels += 1;
    }
    if (gbufferAlbedo && expectedWinnerAlbedo) {
      const dr = Math.abs(gbufferAlbedo[i * 3] - expectedWinnerAlbedo[i * 3]);
      const dg = Math.abs(gbufferAlbedo[i * 3 + 1] - expectedWinnerAlbedo[i * 3 + 1]);
      const db = Math.abs(gbufferAlbedo[i * 3 + 2] - expectedWinnerAlbedo[i * 3 + 2]);
      const err = Math.max(dr, dg, db);
      if (err > worstAlbedoErr) {
        worstAlbedoErr = err;
      }
      if (err > maxAlbedoAbsErr) {
        albedoMismatchPixels += 1;
      }
    }
  }

  if (evaluatedPixels === 0) {
    return { status: "INVALID", reason: "No coplanar pixels selected by coplanarMask." };
  }

  const corruptedPixels = Math.max(ownerMismatchPixels, albedoMismatchPixels);
  const checks = {
    zeroCoplanarOverwrite: corruptedPixels <= maxCorruptedPixels,
    albedoExactMatch: worstAlbedoErr <= maxAlbedoAbsErr
  };

  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      evaluatedPixels,
      ownerMismatchPixels,
      albedoMismatchPixels,
      corruptedPixels,
      worstAlbedoErr: round(worstAlbedoErr, 5)
    },
    checks
  };
}

/**
 * 2) Stochastic Dual-Mip `1/8 HW VT Feedback` Seam & `hwIndices` Overflow Spill Detector.
 * - `hwRequestedMipSet`: `Set<number>` or array of mip levels requested by `1/8 HW VT Feedback` across the seam ROI.
 * - `swSampledMipPairs`: array of `[mipLo, mipHi]` pairs sampled by SW `virtual_texture.ts` (`two_levels = true`) across the seam ROI.
 * - `routeCounters`: `{ totalSurvivedTriangles, hwWrittenTriangles, swSpilledTriangles, idxTriCap }`.
 */
export function detectVtMipSeamAndIndexSpill({
  hwRequestedMips,
  swSampledMipPairs,
  routeCounters,
  maxMissingTrilinearFraction = 0.02,
  maxDroppedVisibleTriangles = 0
}) {
  if (!Array.isArray(swSampledMipPairs) || swSampledMipPairs.length === 0 || !hwRequestedMips) {
    return { status: "INVALID", reason: "hwRequestedMips and non-empty swSampledMipPairs are required." };
  }
  if (!routeCounters || !(routeCounters.totalSurvivedTriangles >= 0)) {
    return { status: "INVALID", reason: "routeCounters with totalSurvivedTriangles is required." };
  }

  const reqSet = new Set(Array.from(hwRequestedMips));
  let trilinearPairs = 0;
  let missingPartnerCount = 0;
  for (const pair of swSampledMipPairs) {
    const [lo, hi] = pair;
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      return { status: "INVALID", reason: "Non-finite mip level in swSampledMipPairs." };
    }
    trilinearPairs += 1;
    if (!reqSet.has(lo) || !reqSet.has(hi)) {
      missingPartnerCount += 1;
    }
  }

  const missingTrilinearFraction = missingPartnerCount / trilinearPairs;
  const hwWritten = routeCounters.hwWrittenTriangles ?? 0;
  const swSpilled = routeCounters.swSpilledTriangles ?? 0;
  const survived = routeCounters.totalSurvivedTriangles;
  const idxCap = routeCounters.idxTriCap ?? Infinity;
  const droppedVisibleTriangles = Math.max(0, survived - (hwWritten + swSpilled));

  const checks = {
    dualMipTrilinearParity: missingTrilinearFraction <= maxMissingTrilinearFraction,
    zeroDroppedVisibleTriangles: droppedVisibleTriangles <= maxDroppedVisibleTriangles,
    hwIndexCapRespected: hwWritten <= idxCap
  };

  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      trilinearPairs,
      missingPartnerCount,
      missingTrilinearFraction: round(missingTrilinearFraction, 4),
      survivedTriangles: survived,
      hwWrittenTriangles: hwWritten,
      swSpilledTriangles: swSpilled,
      droppedVisibleTriangles
    },
    checks
  };
}

/**
 * 3) Constructive Port & Verifier of `zeux/meshoptimizer` (MIT) `meshopt_generateProvokingIndexBuffer`
 * for `<= 128`-triangle V5 clusters: cyclic CCW rotation `(a,b,c) -> (b,c,a) -> (c,a,b)` assigns a unique
 * provoking slot `slot8 === localPrimitive` (`0..T-1`) while preserving orientation and keeping total slots
 * `T + V - k <= 256` (`8-bit` index inside `(hw_idx << 8u) | slot8`, `0` `@builtin(primitive_index)` needed).
 */
export function verifyProvokingMeshlet8Bit({ triangles, vertexCount }) {
  if (!Array.isArray(triangles) || triangles.length === 0 || triangles.length > 128 || !(vertexCount > 0 && vertexCount <= 256)) {
    return { status: "INVALID", reason: "V5 meshlet requires 1..128 triangles and 1..256 unique vertices." };
  }
  const triCount = triangles.length;
  const valence = new Int32Array(vertexCount);
  for (const tri of triangles) {
    if (!Array.isArray(tri) || tri.length !== 3 || tri.some((v) => v < 0 || v >= vertexCount)) {
      return { status: "INVALID", reason: "Triangle vertex index out of [0, vertexCount) bounds." };
    }
    valence[tri[0]] += 1;
    valence[tri[1]] += 1;
    valence[tri[2]] += 1;
  }

  const usedAsProvoking = new Uint8Array(vertexCount);
  const reorderTable = new Uint8Array(256); // slot8 -> original local_v
  const provokingIndices = new Uint8Array(triCount * 3);
  const sharedSlot = new Int16Array(vertexCount).fill(-1);

  // Reserve slots 0..triCount-1 strictly for provoking vertices (`slot8 === localPrimitive`).
  const rotatedTris = new Array(triCount);
  let clonedProvokingCount = 0;
  for (let t = 0; t < triCount; t++) {
    const [a, b, c] = triangles[t];
    // Pick unused vertex with smallest remaining valence to maximize free vertices for subsequent triangles.
    let bestRot = -1;
    let bestVal = 1e9;
    const candidates = [a, b, c];
    for (let r = 0; r < 3; r++) {
      const v = candidates[r];
      if (!usedAsProvoking[v] && valence[v] < bestVal) {
        bestVal = valence[v];
        bestRot = r;
      }
    }
    valence[a] -= 1;
    valence[b] -= 1;
    valence[c] -= 1;

    let p0, p1, p2;
    if (bestRot === 0) {
      [p0, p1, p2] = [a, b, c];
      usedAsProvoking[p0] = 1;
    } else if (bestRot === 1) {
      [p0, p1, p2] = [b, c, a]; // cyclic CCW shift preserves front/back winding!
      usedAsProvoking[p0] = 1;
    } else if (bestRot === 2) {
      [p0, p1, p2] = [c, a, b]; // cyclic CCW shift preserves front/back winding!
      usedAsProvoking[p0] = 1;
    } else {
      // All 3 vertices already served as provoking for earlier triangles -> clone p0 into slot `t`.
      [p0, p1, p2] = [a, b, c];
      clonedProvokingCount += 1;
    }

    reorderTable[t] = p0;
    // If this vertex was never assigned a shared non-provoking slot yet, reuse slot `t`!
    if (sharedSlot[p0] < 0) {
      sharedSlot[p0] = t;
    }
    rotatedTris[t] = [t, p1, p2];
  }

  let nextSlot = triCount;
  for (let t = 0; t < triCount; t++) {
    const [slot0, v1, v2] = rotatedTris[t];
    let s1 = sharedSlot[v1];
    if (s1 < 0) {
      if (nextSlot >= 256) {
        return { status: "FAIL", reason: `8-bit slot overflow (${nextSlot} >= 256)` };
      }
      s1 = nextSlot++;
      reorderTable[s1] = v1;
      sharedSlot[v1] = s1;
    }
    let s2 = sharedSlot[v2];
    if (s2 < 0) {
      if (nextSlot >= 256) {
        return { status: "FAIL", reason: `8-bit slot overflow (${nextSlot} >= 256)` };
      }
      s2 = nextSlot++;
      reorderTable[s2] = v2;
      sharedSlot[v2] = s2;
    }
    provokingIndices[t * 3] = slot0;
    provokingIndices[t * 3 + 1] = s1;
    provokingIndices[t * 3 + 2] = s2;
  }

  // Verify bit-exact primitive ID + winding preservation on all triangles.
  let exactMatches = 0;
  for (let t = 0; t < triCount; t++) {
    const s0 = provokingIndices[t * 3];
    const s1 = provokingIndices[t * 3 + 1];
    const s2 = provokingIndices[t * 3 + 2];
    const orig = triangles[t];
    const rec = [reorderTable[s0], reorderTable[s1], reorderTable[s2]];
    const cyclicMatch =
      (rec[0] === orig[0] && rec[1] === orig[1] && rec[2] === orig[2]) ||
      (rec[0] === orig[1] && rec[1] === orig[2] && rec[2] === orig[0]) ||
      (rec[0] === orig[2] && rec[1] === orig[0] && rec[2] === orig[1]);
    if (s0 === t && cyclicMatch) {
      exactMatches += 1;
    }
  }

  const checks = {
    fitsIn8BitSlot: nextSlot <= 256,
    exactPrimitiveRecovery: exactMatches === triCount
  };

  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      triangleCount: triCount,
      vertexCount,
      totalSlotsUsed: nextSlot,
      clonedProvokingCount,
      vsInvocationSavingVsUnindexedPct: round((1 - nextSlot / (triCount * 3)) * 100, 2)
    },
    checks
  };
}

/**
 * 4) `8x8` Dual-Bitmask (`POPC`) Variable-Slab (`0 / 16 / 32 B`) OpenPBR Closure Pool Auditor.
 * Each tile entry in `tiles` has `{ mask1Lo, mask1Hi, poolBase1, flags, mask2Lo, mask2Hi, poolBase2 }`.
 */
export function auditSparseTileClosurePool({
  viewport = [1920, 1080],
  tiles,
  allocatedSlab1Records,
  allocatedSlab2Records = 0,
  poolAllocatedBytes,
  fullScreenRt3Bytes = 0,
  weatherActive = false,
  weatherAllocatedClosureSlabs = 0
}) {
  if (!Array.isArray(tiles)) {
    return { status: "INVALID", reason: "tiles array is required." };
  }
  const tileCount = Math.ceil(viewport[0] / 8) * Math.ceil(viewport[1] / 8);
  const headerBytes = tiles.length * 32;

  let totalSlab1 = 0;
  let totalSlab2 = 0;
  let subsetViolations = 0;
  let overlapOrBoundsViolations = 0;
  const used1 = new Uint8Array(Math.max(0, allocatedSlab1Records));
  const used2 = new Uint8Array(Math.max(0, allocatedSlab2Records));

  for (const t of tiles) {
    const m1Lo = t.mask1Lo >>> 0;
    const m1Hi = t.mask1Hi >>> 0;
    const m2Lo = (t.mask2Lo ?? 0) >>> 0;
    const m2Hi = (t.mask2Hi ?? 0) >>> 0;

    // Slab 2 requires Slab 1 (`m2` must be a bitwise subset of `m1`).
    if (((m2Lo & ~m1Lo) >>> 0) !== 0 || ((m2Hi & ~m1Hi) >>> 0) !== 0) {
      subsetViolations += 1;
    }

    const c1 = popcnt32(m1Lo) + popcnt32(m1Hi);
    const c2 = popcnt32(m2Lo) + popcnt32(m2Hi);
    totalSlab1 += c1;
    totalSlab2 += c2;

    if (c1 > 0) {
      if (t.poolBase1 < 0 || t.poolBase1 + c1 > allocatedSlab1Records) {
        overlapOrBoundsViolations += 1;
      } else {
        for (let k = 0; k < c1; k++) {
          if (used1[t.poolBase1 + k]) {
            overlapOrBoundsViolations += 1;
            break;
          }
          used1[t.poolBase1 + k] = 1;
        }
      }
    }
    if (c2 > 0) {
      if (t.poolBase2 < 0 || t.poolBase2 + c2 > allocatedSlab2Records) {
        overlapOrBoundsViolations += 1;
      } else {
        for (let k = 0; k < c2; k++) {
          if (used2[t.poolBase2 + k]) {
            overlapOrBoundsViolations += 1;
            break;
          }
          used2[t.poolBase2 + k] = 1;
        }
      }
    }
  }

  const legacyFullScreenRt3Bytes = viewport[0] * viewport[1] * 16;
  const zeroAuthoredExt = totalSlab1 === 0 && totalSlab2 === 0;
  const checks = {
    fullScreenRt3Retired: fullScreenRt3Bytes === 0,
    zeroWeatherRt3Inflation: !weatherActive || weatherAllocatedClosureSlabs === 0,
    slab2SubsetOfSlab1: subsetViolations === 0,
    popcOffsetsCollisionFree: overlapOrBoundsViolations === 0,
    zeroPoolWhenNoExtendedMaterials: !zeroAuthoredExt || poolAllocatedBytes === 0
  };

  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      expectedViewportTiles: tileCount,
      auditedTiles: tiles.length,
      headerMiB: round(headerBytes / 1048576, 3),
      activeSlab1Pixels: totalSlab1,
      activeSlab2Pixels: totalSlab2,
      poolMiB: round((poolAllocatedBytes ?? 0) / 1048576, 3),
      totalClosureMiB: round(((zeroAuthoredExt ? 0 : headerBytes) + (poolAllocatedBytes ?? 0)) / 1048576, 3),
      legacyRt3MiB: round(legacyFullScreenRt3Bytes / 1048576, 3),
      vramSavedPct: round((1 - ((zeroAuthoredExt ? 0 : headerBytes) + (poolAllocatedBytes ?? 0)) / legacyFullScreenRt3Bytes) * 100, 1)
    },
    checks
  };
}

/**
 * 5) D/M8 Cold PSO Compile, VSM Triangle-Incidence Budget & Quiet-Baseline Streaming Tail Auditor.
 */
export function auditPsoColdCompileAndStreamingTail({
  syncPipelineCreations = 0,
  uniquePsoCount,
  coldCompileWindowMs,
  vsmFrameIncidenceTris = [],
  quietBaselineMs,
  streamingFrameTimesMs = [],
  usesFixed60HzTarget = false,
  coScheduledHeavyEvents = 0,
  untrackedDirectBuffers = 0,
  thresholds = {}
}) {
  const th = {
    maxUniquePsoCount: 36,
    maxColdCompileWindowMs: 5000,
    maxVsmIncidenceTrisPerFrame: 384000,
    maxMarginalRatioOfBaseline: 0.45,
    maxMarginalCapMs: 12.0,
    ...thresholds
  };

  if (!(uniquePsoCount > 0) || !(coldCompileWindowMs >= 0) || !(quietBaselineMs > 0)) {
    return { status: "INVALID", reason: "uniquePsoCount > 0, coldCompileWindowMs >= 0, and quietBaselineMs > 0 are required." };
  }

  const worstVsmIncidenceTris = vsmFrameIncidenceTris.length > 0 ? Math.max(...vsmFrameIncidenceTris) : 0;
  const marginalBudgetMs = Math.min(th.maxMarginalRatioOfBaseline * quietBaselineMs, th.maxMarginalCapMs);
  const worstStreamingDeltaMs =
    streamingFrameTimesMs.length > 0 ? Math.max(0, ...streamingFrameTimesMs.map((t) => t - quietBaselineMs)) : 0;

  const checks = {
    zeroSyncPipelineStalls: syncPipelineCreations === 0,
    psoCountWithinUberBudget: uniquePsoCount <= th.maxUniquePsoCount,
    coldCompileWindowMet: coldCompileWindowMs <= th.maxColdCompileWindowMs,
    vsmTriangleIncidenceCapped: worstVsmIncidenceTris <= th.maxVsmIncidenceTrisPerFrame,
    noFixed60HzStreamingTarget: usesFixed60HzTarget === false,
    marginalStreamingBudgetMet: worstStreamingDeltaMs <= marginalBudgetMs + 1e-6,
    singleHeavyEventExclusivity: coScheduledHeavyEvents === 0,
    zeroUntrackedDirectAllocations: untrackedDirectBuffers === 0
  };

  return {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    metrics: {
      syncPipelineCreations,
      uniquePsoCount,
      coldCompileWindowMs: round(coldCompileWindowMs, 1),
      worstVsmIncidenceTris,
      quietBaselineMs: round(quietBaselineMs, 3),
      marginalBudgetMs: round(marginalBudgetMs, 3),
      worstStreamingDeltaMs: round(worstStreamingDeltaMs, 3),
      coScheduledHeavyEvents,
      untrackedDirectBuffers
    },
    thresholds: th,
    checks
  };
}
