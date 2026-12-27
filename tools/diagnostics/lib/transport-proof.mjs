/**
 * Shared Transport Product Verification & Diagnostic Schema Contract (`t-proof`).
 *
 * Bridges real producer -> consumer lobe receipts, secondary transport census
 * ABI validation (`GI_MEDIUM_IDENTITY_VERSION = 3`, `GI_MEDIUM_CERT_HEADER_VEC4S = 4`),
 * task/sample qualification invariants, and Welch two-sample statistical
 * equivalence + negative-control occlusion separation for stochastic transport.
 */

export const SECONDARY_CENSUS_SCHEMA = Object.freeze({
  schemaVersion: 2,
  bufferBytes: 9864,
  wordCount: 2466,
  headerWords: 80,
  basePathWords: 16,
  dielectricMediumWords: 36,
  gasMediumSegmentWords: 24,
  mediumIdentityVersion: 3,
  mediumCertHeaderVec4s: 4,
  boundsCertCountWordIndex: 68
});

const KNOWN_SECONDARY_DOMAINS = new Set([
  "reflection",
  "glass",
  "gi-source-exact",
  "forward-incident"
]);

const NON_TERMINAL_TASK_STATES = new Set([
  "runnable",
  "cpu-encoded",
  "wait-dependency",
  "wait-budget",
  "in-command-continuation",
  "queued-replay"
]);

const KNOWN_TASK_STATES = new Set([
  ...NON_TERMINAL_TASK_STATES,
  "cancelled-stale",
  "complete",
  "unsupported-capability",
  "invalid-input"
]);

const TERMINAL_SAMPLE_QUALIFICATIONS = new Set([
  "exact-complete",
  "known-zero",
  "rr-terminated",
  "qualified-approx"
]);

const KNOWN_SAMPLE_QUALIFICATIONS = new Set([
  ...TERMINAL_SAMPLE_QUALIFICATIONS,
  "partial",
  "invalid",
  "unsupported"
]);

const KNOWN_GPU_WORK_STATES = new Set([
  "not-encoded",
  "gpu-indirect-unread",
  "known-zero",
  "gpu-verified"
]);

const CERTIFYING_OPTICAL_QUALIFICATIONS = new Set([
  "exact-complete",
  "known-zero",
  "no-demand"
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Exact `FgiPath` word stride matching `giForwardPathBytes(dielectric, medium) / 4`:
 *   - Base `FgiPath` (`state`, `local`, `throughput`, `position`): 16 words (64 B)
 *   - `GiPathMedium` (`header` + 4 x `(identity: vec4u, optics: vec4f)`): 36 words (144 B)
 *   - Volumetric segment (`segmentS`, `segmentT`, `skySource`, `eventPosition`, `eventCoeff`, `eventDirection`): 24 words (96 B)
 */
export function expectedSecondaryPathWords(dielectric = false, medium = false) {
  return (
    SECONDARY_CENSUS_SCHEMA.basePathWords +
    (Boolean(dielectric) ? SECONDARY_CENSUS_SCHEMA.dielectricMediumWords : 0) +
    (Boolean(medium) ? SECONDARY_CENSUS_SCHEMA.gasMediumSegmentWords : 0)
  );
}

/**
 * Validates that a captured secondary census row conforms to the v2 schema
 * (`GI_MEDIUM_IDENTITY_VERSION = 3`, `GI_MEDIUM_CERT_HEADER_VEC4S = 4`) and
 * matches the exact `FgiPath` word stride for `(dielectric, medium)`.
 */
export function verifySecondaryCensusLayout(row) {
  const reasons = [];
  if (!row || typeof row !== "object") {
    return Object.freeze({ valid: false, reasons: Object.freeze(["missing census row"]) });
  }
  if (row.schemaVersion !== SECONDARY_CENSUS_SCHEMA.schemaVersion) {
    reasons.push(
      `census schemaVersion mismatch: expected ${SECONDARY_CENSUS_SCHEMA.schemaVersion}, got ${String(row.schemaVersion)}`
    );
  }
  if (row.mediumIdentityVersion !== SECONDARY_CENSUS_SCHEMA.mediumIdentityVersion) {
    reasons.push(
      `mediumIdentityVersion mismatch: expected ${SECONDARY_CENSUS_SCHEMA.mediumIdentityVersion}, got ${String(row.mediumIdentityVersion)}`
    );
  }
  if (row.mediumCertHeaderVec4s !== SECONDARY_CENSUS_SCHEMA.mediumCertHeaderVec4s) {
    reasons.push(
      `mediumCertHeaderVec4s mismatch: expected ${SECONDARY_CENSUS_SCHEMA.mediumCertHeaderVec4s}, got ${String(row.mediumCertHeaderVec4s)}`
    );
  }
  const expectedWords = expectedSecondaryPathWords(row.dielectric, row.medium);
  if (row.pathWords !== expectedWords) {
    reasons.push(
      `pathWords mismatch for dielectric=${Boolean(row.dielectric)} medium=${Boolean(row.medium)}: expected ${expectedWords}, got ${String(row.pathWords)}`
    );
  }
  if (!Array.isArray(row.words) || row.words.length !== SECONDARY_CENSUS_SCHEMA.headerWords) {
    reasons.push(
      `census header words length mismatch: expected ${SECONDARY_CENSUS_SCHEMA.headerWords}, got ${Array.isArray(row.words) ? row.words.length : "non-array"}`
    );
  } else if (row.hasBounds) {
    const boxCount = row.words[22] ?? -1;
    const certCount = row.words[SECONDARY_CENSUS_SCHEMA.boundsCertCountWordIndex] ?? -1;
    if (!Number.isInteger(boxCount) || boxCount < 0) {
      reasons.push(`invalid boundsHeader boxCount: ${String(boxCount)}`);
    }
    if (!Number.isInteger(certCount) || certCount < 0 || certCount > boxCount) {
      reasons.push(
        `invalid boundsHeader certCount (${String(certCount)}) relative to boxCount (${String(boxCount)})`
      );
    }
  }
  return Object.freeze({
    valid: reasons.length === 0,
    expectedPathWords: expectedWords,
    reasons: Object.freeze(reasons)
  });
}

/**
 * Validates a secondary domain task receipt against Item 3's strict separation
 * of CPU-encoded work, GPU actual work counts, continuation, and terminal
 * physical completion.
 */
export function verifySecondaryDomainReceipt(receipt, options = {}) {
  const reasons = [];
  if (!isPlainObject(receipt)) {
    return Object.freeze({ valid: false, reasons: Object.freeze(["missing domain receipt"]) });
  }
  const { domain, taskState, sampleQualification, gpuWorkState } = receipt;
  if (!KNOWN_SECONDARY_DOMAINS.has(domain)) {
    reasons.push(`unknown or missing secondary domain '${String(domain)}'`);
  }
  if (!KNOWN_TASK_STATES.has(taskState)) {
    reasons.push(`domain ${String(domain)} has missing or unknown taskState '${String(taskState)}'`);
  }
  if (!KNOWN_SAMPLE_QUALIFICATIONS.has(sampleQualification)) {
    reasons.push(
      `domain ${String(domain)} has missing or unknown sampleQualification '${String(sampleQualification)}'`
    );
  }
  if (!KNOWN_GPU_WORK_STATES.has(gpuWorkState)) {
    reasons.push(
      `domain ${String(domain)} has missing or unknown gpuWorkState '${String(gpuWorkState)}'`
    );
  }
  if (NON_TERMINAL_TASK_STATES.has(taskState)) {
    if (TERMINAL_SAMPLE_QUALIFICATIONS.has(sampleQualification)) {
      reasons.push(
        `domain ${String(domain)} non-terminal taskState '${taskState}' illegally carries terminal qualification '${sampleQualification}'`
      );
    } else if (sampleQualification !== "partial") {
      reasons.push(
        `domain ${String(domain)} non-terminal taskState '${taskState}' requires 'partial' qualification, got '${String(sampleQualification)}'`
      );
    }
  }
  if (taskState === "complete") {
    if (!TERMINAL_SAMPLE_QUALIFICATIONS.has(sampleQualification)) {
      reasons.push(
        `domain ${String(domain)} complete taskState requires terminal sampleQualification, got '${String(sampleQualification)}'`
      );
    }
    if (gpuWorkState !== "gpu-verified" && gpuWorkState !== "known-zero") {
      reasons.push(
        `domain ${String(domain)} cannot mark taskState 'complete' while gpuWorkState is '${String(gpuWorkState)}'`
      );
    }
  }
  if (taskState === "unsupported-capability" && sampleQualification !== "unsupported") {
    reasons.push(`domain ${String(domain)} unsupported-capability must qualify as unsupported`);
  }
  if (
    (taskState === "invalid-input" || taskState === "cancelled-stale") &&
    sampleQualification !== "invalid"
  ) {
    reasons.push(`domain ${String(domain)} ${taskState} must qualify as invalid`);
  }
  const isEmptyKnownZero =
    taskState === "complete" &&
    sampleQualification === "known-zero" &&
    (receipt.requestedCount ?? 0) === 0 &&
    (receipt.gpuActualWorkCount ?? 0) === 0;
  if (!isPlainObject(receipt.closure)) {
    if (!isEmptyKnownZero) {
      reasons.push(`domain ${String(domain)} missing request closure receipt`);
    }
  } else if (receipt.closure.valid !== true) {
    const delta = receipt.closure.unaccountedDelta ?? receipt.closure.delta;
    reasons.push(
      `domain ${String(domain)} request closure invalid (unaccountedDelta=${String(delta)})`
    );
  }
  if (options.requireGpuVerified === true) {
    if (taskState !== "complete") {
      reasons.push(
        `domain ${String(domain)} expected post-fence 'complete', got '${String(taskState)}' (${String(receipt.reason ?? "no reason")})`
      );
    }
    if (gpuWorkState !== "gpu-verified" && gpuWorkState !== "known-zero") {
      reasons.push(
        `domain ${String(domain)} expected GPU-verified work state, got '${String(gpuWorkState)}'`
      );
    }
    if (!Number.isSafeInteger(receipt.gpuActualWorkCount) || receipt.gpuActualWorkCount < 0) {
      reasons.push(
        `domain ${String(domain)} missing verified GPU actual work count (${String(receipt.gpuActualWorkCount)})`
      );
    } else if (
      !Number.isSafeInteger(receipt.gpuCompletedCount) ||
      receipt.gpuCompletedCount !== receipt.gpuActualWorkCount
    ) {
      reasons.push(
        `domain ${String(domain)} GPU completed count (${String(receipt.gpuCompletedCount)}) != actual work count (${receipt.gpuActualWorkCount})`
      );
    }
    if (!Number.isSafeInteger(receipt.gpuPendingCount) || receipt.gpuPendingCount !== 0) {
      reasons.push(
        `domain ${String(domain)} requires verified zero gpuPendingCount, got ${String(receipt.gpuPendingCount)}`
      );
    }
    if (!Number.isSafeInteger(receipt.gpuContinuationCount) || receipt.gpuContinuationCount !== 0) {
      reasons.push(
        `domain ${String(domain)} requires verified zero gpuContinuationCount, got ${String(receipt.gpuContinuationCount)}`
      );
    }
  }
  return Object.freeze({
    valid: reasons.length === 0,
    reasons: Object.freeze(reasons)
  });
}

/**
 * Evaluates coherent Transport product qualification from a frame witness or
 * `renderer.lastOpticalQualification` without requiring legacy `revert.transport-*`
 * override bridges.
 */
export function evaluateTransportProductQualification(observation, options = {}) {
  const reasons = [];
  const requireExactOptical = options.requireExactOptical === true;
  const requireGpuVerified = options.requireGpuVerified === true || requireExactOptical;
  const transport = observation?.transport ?? null;
  const optical =
    observation?.opticalQualification ??
    transport?.opticalQualification ??
    null;

  if (!isPlainObject(optical)) {
    reasons.push("missing opticalQualification snapshot");
  } else {
    if (!Number.isSafeInteger(optical.commandId) || optical.commandId < 0) {
      reasons.push(`invalid opticalQualification commandId: ${String(optical.commandId)}`);
    }
    if (requireGpuVerified && optical.gpuQualified !== true) {
      reasons.push(
        `expected post-fence GPU-qualified optical snapshot (gpuQualified === true), got ${String(optical.gpuQualified)}`
      );
    }
    if (requireGpuVerified && typeof optical.opticalComplete !== "boolean") {
      reasons.push(
        `missing settled boolean opticalComplete verdict (${String(optical.opticalComplete)})`
      );
    }
    if (requireExactOptical && optical.opticalComplete !== true) {
      reasons.push(
        `optical verdict incomplete (${String(optical.opticalComplete)}): ${(optical.opticalReasons ?? []).join("; ") || "missing or failed startup optical verdict"}`
      );
    }

    const startupDomains = optical.startupDomainQualifications;
    const secondaryCount = isPlainObject(optical.secondaryDomains)
      ? Object.keys(optical.secondaryDomains).length
      : 0;
    const startupCount = isPlainObject(startupDomains) ? Object.keys(startupDomains).length : 0;

    if (!isPlainObject(optical.secondaryDomains)) {
      reasons.push("missing secondaryDomains snapshot");
    } else {
      if (
        secondaryCount === 0 &&
        startupCount === 0 &&
        (optical.caustics === null || optical.caustics === undefined) &&
        (optical.giGapStats === null || optical.giGapStats === undefined)
      ) {
        reasons.push("opticalQualification contains zero transport or optical domain evidence");
      }
      for (const [domain, receipt] of Object.entries(optical.secondaryDomains)) {
        if (!isPlainObject(receipt)) {
          reasons.push(`secondary domain '${domain}' receipt is null or invalid`);
          continue;
        }
        if (receipt.domain !== domain) {
          reasons.push(
            `secondary domain '${domain}' receipt carries mismatched domain '${String(receipt.domain)}'`
          );
        }
        if (receipt.commandId !== optical.commandId) {
          reasons.push(
            `domain ${domain} receipt commandId (${String(receipt.commandId)}) != optical commandId (${String(optical.commandId)})`
          );
        }
        const check = verifySecondaryDomainReceipt(receipt, {
          requireGpuVerified
        });
        if (!check.valid) {
          reasons.push(...check.reasons);
        }
      }
    }

    if (requireGpuVerified || requireExactOptical) {
      if (!isPlainObject(startupDomains) || startupCount === 0) {
        reasons.push("missing or empty startupDomainQualifications evidence");
      } else {
        const nonWorldOpticalDomains = Object.keys(startupDomains).filter((d) => d !== "world");
        if (nonWorldOpticalDomains.length === 0 && secondaryCount === 0) {
          reasons.push(
            "startupDomainQualifications lacks any optical transport domain beyond 'world'"
          );
        }
      }
    }

    if (isPlainObject(startupDomains)) {
      if (requireExactOptical) {
        for (const [domain, qual] of Object.entries(startupDomains)) {
          if (!CERTIFYING_OPTICAL_QUALIFICATIONS.has(qual)) {
            reasons.push(
              `optical domain '${domain}' qualification '${String(qual)}' is not certifying`
            );
          }
        }
      }
      if ("caustics" in startupDomains && !isPlainObject(optical.caustics)) {
        reasons.push("demanded caustics domain is missing optical.caustics evidence");
      }
      if (
        requireExactOptical &&
        startupDomains.gi === "exact-complete" &&
        !isPlainObject(optical.giGapStats)
      ) {
        reasons.push("demanded exact GI domain is missing optical.giGapStats GPU gap receipt");
      }
      if (
        options.allowNonSharedSecondary !== true &&
        isPlainObject(optical.secondaryDomains)
      ) {
        for (const secDomain of ["reflection", "glass"]) {
          if (
            secDomain in startupDomains &&
            startupDomains[secDomain] !== "no-demand" &&
            !isPlainObject(optical.secondaryDomains[secDomain])
          ) {
            reasons.push(
              `demanded '${secDomain}' domain is missing secondaryDomains.${secDomain} task receipt`
            );
          }
        }
      }
    }

    if (
      options.allowNonSharedSecondary !== true &&
      isPlainObject(transport) &&
      isPlainObject(optical.secondaryDomains)
    ) {
      const reflDemanded =
        isPlainObject(transport.reflection) &&
        ((transport.reflection.encodedChunks ?? 0) > 0 ||
          (transport.reflection.unresolvedChunks ?? 0) > 0);
      if (reflDemanded && !isPlainObject(optical.secondaryDomains.reflection)) {
        reasons.push(
          "transport witness reports active reflection work without secondaryDomains.reflection receipt"
        );
      }
      const glassDemanded =
        transport.glassRequired === true ||
        (isPlainObject(transport.glass) && transport.glass.commandId === optical.commandId);
      if (glassDemanded && !isPlainObject(optical.secondaryDomains.glass)) {
        reasons.push(
          "transport witness reports demanded glass work without secondaryDomains.glass receipt"
        );
      }
    }

    if (Array.isArray(options.requiredDomains)) {
      for (const reqDomain of options.requiredDomains) {
        const inStartup = isPlainObject(startupDomains) && reqDomain in startupDomains;
        const inSecondary =
          isPlainObject(optical.secondaryDomains) && isPlainObject(optical.secondaryDomains[reqDomain]);
        if (!inStartup && !inSecondary) {
          reasons.push(`missing required domain evidence for '${String(reqDomain)}'`);
        }
      }
    }

    if (optical.caustics !== null && optical.caustics !== undefined) {
      if (!isPlainObject(optical.caustics)) {
        reasons.push("invalid optical.caustics evidence");
      } else {
        const c = optical.caustics;
        if (typeof c.encoded !== "boolean" || typeof c.qualification !== "string" || !c.qualification) {
          reasons.push("optical.caustics missing boolean encoded or string qualification");
        }
        const hasHeuristicDrop =
          (c.rangeCulledCasterCount ?? 0) > 0 ||
          (c.thresholdCulledEmitterCount ?? 0) > 0 ||
          (c.capTruncatedEmitterCount ?? 0) > 0;
        if (
          hasHeuristicDrop &&
          (c.outcome === "demand-culled" || c.outcome === "encoded-culled") &&
          CERTIFYING_OPTICAL_QUALIFICATIONS.has(c.qualification)
        ) {
          reasons.push(
            `caustics heuristic culling (${c.outcome}) illegally carries certifying qualification '${c.qualification}'`
          );
        }
        if (
          typeof c.gpuPendingCount === "number" &&
          c.gpuPendingCount > 0 &&
          CERTIFYING_OPTICAL_QUALIFICATIONS.has(c.qualification)
        ) {
          reasons.push(
            `caustics has non-zero gpuPendingCount (${c.gpuPendingCount}) with certifying qualification '${c.qualification}'`
          );
        }
        if (
          c.encoded === true &&
          (requireGpuVerified || CERTIFYING_OPTICAL_QUALIFICATIONS.has(c.qualification))
        ) {
          if (
            c.gpuVerified !== true ||
            !Number.isSafeInteger(c.gpuPendingCount) ||
            c.gpuPendingCount !== 0
          ) {
            reasons.push(
              `encoded caustics requires GPU-verified zero pending count (gpuVerified=${String(c.gpuVerified)}, gpuPendingCount=${String(c.gpuPendingCount)})`
            );
          }
        }
        if (requireExactOptical && !CERTIFYING_OPTICAL_QUALIFICATIONS.has(c.qualification)) {
          reasons.push(
            `caustics qualification '${String(c.qualification)}' is not physically exact (${String(c.reason ?? c.outcome)})`
          );
        }
      }
    }

    if (optical.giGapStats !== null && optical.giGapStats !== undefined) {
      if (!isPlainObject(optical.giGapStats)) {
        reasons.push("invalid optical.giGapStats evidence");
      } else {
        if (optical.giGapStats.commandId !== optical.commandId) {
          reasons.push(
            `giGapStats commandId (${String(optical.giGapStats.commandId)}) != optical commandId (${String(optical.commandId)})`
          );
        }
        if (requireExactOptical) {
          if (
            !Number.isSafeInteger(optical.giGapStats.unresolvedGapPixels) ||
            optical.giGapStats.unresolvedGapPixels < 0
          ) {
            reasons.push(
              `invalid giGapStats.unresolvedGapPixels (${String(optical.giGapStats.unresolvedGapPixels)})`
            );
          } else if (optical.giGapStats.unresolvedGapPixels > 0) {
            reasons.push(
              `GI deferred resolve left ${optical.giGapStats.unresolvedGapPixels} unresolved sub-probe gap pixels (provisionalFill=${optical.giGapStats.provisionalFillPixels ?? 0})`
            );
          }
          if (
            !Number.isSafeInteger(optical.giGapStats.provisionalFillPixels) ||
            optical.giGapStats.provisionalFillPixels < 0
          ) {
            reasons.push(
              `invalid giGapStats.provisionalFillPixels (${String(optical.giGapStats.provisionalFillPixels)})`
            );
          } else if (optical.giGapStats.provisionalFillPixels > 0) {
            reasons.push(
              `GI deferred resolve used ${optical.giGapStats.provisionalFillPixels} provisional gap-fill pixels`
            );
          }
        }
      }
    }
  }

  if (transport !== null || options.requireWorld === true) {
    if (!isPlainObject(transport?.world)) {
      reasons.push("missing transport.world readiness snapshot");
    } else {
      const w = transport.world;
      const q = w.support;
      if (w.ready !== true || w.inlineReady !== true || w.epochsConsistent !== true) {
        reasons.push("world scene query not ready or epochs inconsistent");
      }
      if (!isPlainObject(q)) {
        reasons.push("missing transport.world.support geometry completeness receipt");
      } else if (
        q.unrepresentedAssetCount !== 0 ||
        q.unmatchedInstanceCount !== 0 ||
        q.pendingInstanceCount !== 0
      ) {
        reasons.push("world scene query has unrepresented, unmatched, or pending geometry instances");
      }
      if (!Number.isSafeInteger(w.commandId) || w.commandId < 0) {
        reasons.push(`invalid transport.world commandId (${String(w.commandId)})`);
      } else if (isPlainObject(optical) && optical.commandId !== w.commandId) {
        reasons.push(
          `opticalQualification commandId (${optical.commandId}) != world commandId (${w.commandId})`
        );
      }
    }
  }

  return Object.freeze({
    valid: reasons.length === 0,
    reasons: Object.freeze(reasons)
  });
}

function sampleStatistics(values) {
  if (!Array.isArray(values) || values.length < 2) {
    throw new RangeError("Stochastic transport evaluation requires at least 2 finite samples per arm");
  }
  let n = 0;
  let mean = 0;
  let m2 = 0;
  let positive = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const raw of values) {
    const x = Number(raw);
    if (!Number.isFinite(x)) {
      throw new RangeError(`Non-finite stochastic transport sample: ${String(raw)}`);
    }
    n++;
    if (x > 0) positive++;
    if (x < min) min = x;
    if (x > max) max = x;
    const delta = x - mean;
    mean += delta / n;
    m2 += delta * (x - mean);
  }
  const variance = m2 / (n - 1);
  const stdDev = Math.sqrt(Math.max(0, variance));
  const stdErr = stdDev / Math.sqrt(n);
  return Object.freeze({
    count: n,
    mean,
    variance,
    stdDev,
    stdErr,
    min,
    max,
    positiveFraction: positive / n
  });
}

/**
 * Evaluates statistical equivalence of two independent stochastic transport sample
 * sequences (`samplesA` vs `samplesB`) plus optional negative-control occlusion
 * separation (`blockedSamples`), verifying:
 *   1. Positive physical support (`positiveFraction >= minPositiveFraction`).
 *   2. Bounded estimator noise (`stdErr <= maxRelativeStdErr * abs(mean)`).
 *   3. Welch two-sample 95% confidence interval (`meanA - meanB ± 1.96 * seDiff`)
 *      stays strictly within `[-tolerance, +tolerance]` where
 *      `tolerance = max(absTolerance, relTolerance * max(|meanA|, |meanB|))`
 *      AND `|meanA - meanB|` is consistent with estimator variance (or within
 *      `zMax * seDiff` + `absTolerance`).
 *   4. Optional `blockedSamples` negative control drops strictly below `samplesA`
 *      by at least `minOcclusionDropRatio` and `> 3 * seBlockedDiff`.
 */
export function evaluateStochasticTransportEquivalence(samplesA, samplesB, options = {}) {
  const statsA = sampleStatistics(samplesA);
  const statsB = sampleStatistics(samplesB);
  const minPositiveFraction = options.minPositiveFraction ?? 0.9;
  const relTolerance = options.relTolerance ?? 0.08;
  const absTolerance = options.absTolerance ?? 1e-3;
  const maxRelativeStdErr = options.maxRelativeStdErr ?? 0.1;

  const meanDiff = statsA.mean - statsB.mean;
  const seDiff = Math.hypot(statsA.stdErr, statsB.stdErr);
  const ci95HalfWidth = 1.96 * seDiff;
  const ci95 = Object.freeze([meanDiff - ci95HalfWidth, meanDiff + ci95HalfWidth]);
  const scale = Math.max(Math.abs(statsA.mean), Math.abs(statsB.mean), 1e-6);
  const tolerance = Math.max(absTolerance, relTolerance * scale);

  const reasons = [];
  if (statsA.positiveFraction < minPositiveFraction || statsB.positiveFraction < minPositiveFraction) {
    reasons.push(
      `insufficient positive sampling support (A=${statsA.positiveFraction.toFixed(3)}, B=${statsB.positiveFraction.toFixed(3)}, required>=${minPositiveFraction})`
    );
  }
  if (statsA.stdErr > Math.max(absTolerance, maxRelativeStdErr * scale) ||
      statsB.stdErr > Math.max(absTolerance, maxRelativeStdErr * scale)) {
    reasons.push(
      `excessive estimator standard error (seA=${statsA.stdErr.toExponential(3)}, seB=${statsB.stdErr.toExponential(3)})`
    );
  }
  if (Math.abs(ci95[0]) > tolerance || Math.abs(ci95[1]) > tolerance) {
    reasons.push(
      `95% CI [${ci95[0].toExponential(3)}, ${ci95[1].toExponential(3)}] exceeds equivalence bound +- ${tolerance.toExponential(3)}`
    );
  }

  let negativeControl = null;
  if (options.blockedSamples !== undefined && options.blockedSamples !== null) {
    const statsBlocked = sampleStatistics(options.blockedSamples);
    const drop = statsA.mean - statsBlocked.mean;
    const seDrop = Math.hypot(statsA.stdErr, statsBlocked.stdErr);
    const minDropRatio = options.minOcclusionDropRatio ?? 0.25;
    const dropRatio = statsA.mean > 1e-6 ? drop / statsA.mean : 0;
    const separated = dropRatio >= minDropRatio && drop > Math.max(absTolerance, 3.0 * seDrop);
    if (!separated) {
      reasons.push(
        `negative-control occlusion did not separate from unoccluded transport (dropRatio=${dropRatio.toFixed(3)}, drop=${drop.toExponential(3)}, 3*se=${(3 * seDrop).toExponential(3)})`
      );
    }
    negativeControl = Object.freeze({
      stats: statsBlocked,
      drop,
      dropRatio,
      seDrop,
      separated
    });
  }

  return Object.freeze({
    equivalent: reasons.length === 0,
    statsA,
    statsB,
    meanDiff,
    seDiff,
    ci95,
    tolerance,
    negativeControl,
    reasons: Object.freeze(reasons)
  });
}
