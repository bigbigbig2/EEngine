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
 * Archived v2 `FgiPath` word stride (before compact PathID/one gas fold):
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

/** Version3 private packed arena's per-PathID charged storage (header/table
 * are separate, as recorded by its current source receipt). */
export function expectedPackedSecondaryPathWords(dielectric=false,medium=false,uniformStack=false,mixedStack=false){return 16+(dielectric?(uniformStack?8:mixedStack?24:36):0)+(medium?16:0);}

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
  const packed=row.schemaVersion===3;
  if (!packed && row.schemaVersion !== SECONDARY_CENSUS_SCHEMA.schemaVersion) {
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
  if(packed&&((row.pathArenaVersion!==2&&row.pathArenaVersion!==3)||row.pathArenaVersion===3&&(typeof row.mixedStack!=="boolean"||row.mixedStack&&row.uniformStack)||row.pathArenaVersion===2&&row.mixedStack===true||typeof row.uniformStack!=="boolean"||typeof row.compactFacts!=="boolean"||typeof row.compactMaterials!=="boolean"||row.compactFacts!==row.compactMaterials))reasons.push("missing or inconsistent packed arena identity");
  const expectedWords = packed?expectedPackedSecondaryPathWords(row.dielectric,row.medium,row.uniformStack,row.pathArenaVersion===3&&row.mixedStack):expectedSecondaryPathWords(row.dielectric, row.medium);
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

function summarizeWaveHardwareTimestampsForLegs(legsGroup) {
  if (!Array.isArray(legsGroup) || legsGroup.length === 0) {
    return null;
  }
  let frameCount = 0;
  let scope400Passes = 0;
  let scope400ActivePassesGe40us = 0;
  let scope400EmptyOrTinyPassesLt40us = 0;
  let scope400TotalKernelMs = 0;
  let scope400ActiveKernelMs = 0;
  let scope400EmptyOrTinyKernelMs = 0;
  let scope400AdjacentInterPassGapMs = 0;
  let interleavedScope326Passes = 0;
  let interleavedScope326ActivePassesGe10us = 0;
  let interleavedScope326EmptyPassesLt10us = 0;
  let interleavedScope326TotalKernelMs = 0;
  let interleavedScope326ActiveKernelMs = 0;
  let interleavedScope326EmptyKernelMs = 0;
  let waveTransitionUncoveredGapMs = 0;

  for (const leg of legsGroup) {
    if (!isPlainObject(leg) || !Array.isArray(leg.frames)) {
      continue;
    }
    for (const frame of leg.frames) {
      if (!isPlainObject(frame) || !Array.isArray(frame.rows)) {
        continue;
      }
      // Exclude outer command-envelope scope 227 so adjacent rows represent true sequential passes.
      const rows = frame.rows.filter(
        (r) =>
          isPlainObject(r) &&
          r.status === "available" &&
          r.id !== 227 &&
          r.rawStartNs !== undefined &&
          r.rawEndNs !== undefined
      );
      if (rows.length === 0) {
        continue;
      }
      frameCount += 1;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const startNs = BigInt(r.rawStartNs);
        const endNs = BigInt(r.rawEndNs);
        const durMs = endNs > startNs ? Number(endNs - startNs) / 1e6 : 0;
        if (r.id === 400) {
          scope400Passes += 1;
          scope400TotalKernelMs += durMs;
          if (durMs >= 0.04) {
            scope400ActivePassesGe40us += 1;
            scope400ActiveKernelMs += durMs;
          } else {
            scope400EmptyOrTinyPassesLt40us += 1;
            scope400EmptyOrTinyKernelMs += durMs;
          }
          if (i > 0 && rows[i - 1].id === 400) {
            const prevEndNs = BigInt(rows[i - 1].rawEndNs);
            if (startNs > prevEndNs) {
              scope400AdjacentInterPassGapMs += Number(startNs - prevEndNs) / 1e6;
            }
          }
        } else if (
          r.id === 326 &&
          i > 0 &&
          i + 1 < rows.length &&
          rows[i - 1].id === 400 &&
          rows[i + 1].id === 400
        ) {
          interleavedScope326Passes += 1;
          interleavedScope326TotalKernelMs += durMs;
          if (durMs >= 0.01) {
            interleavedScope326ActivePassesGe10us += 1;
            interleavedScope326ActiveKernelMs += durMs;
          } else {
            interleavedScope326EmptyPassesLt10us += 1;
            interleavedScope326EmptyKernelMs += durMs;
          }
          const prevEndNs = BigInt(rows[i - 1].rawEndNs);
          const nextStartNs = BigInt(rows[i + 1].rawStartNs);
          if (startNs > prevEndNs) {
            waveTransitionUncoveredGapMs += Number(startNs - prevEndNs) / 1e6;
          }
          if (nextStartNs > endNs) {
            waveTransitionUncoveredGapMs += Number(nextStartNs - endNs) / 1e6;
          }
        }
      }
    }
  }

  if (frameCount === 0 || scope400Passes === 0) {
    return null;
  }

  const inv = 1 / frameCount;
  const s400Kernel = scope400TotalKernelMs * inv;
  const s400Active = scope400ActiveKernelMs * inv;
  const s400Empty = scope400EmptyOrTinyKernelMs * inv;
  const s400Gap = scope400AdjacentInterPassGapMs * inv;
  const s326Total = interleavedScope326TotalKernelMs * inv;
  const s326Active = interleavedScope326ActiveKernelMs * inv;
  const s326Empty = interleavedScope326EmptyKernelMs * inv;
  const transGap = waveTransitionUncoveredGapMs * inv;
  const totalPhysicalKernelMs = s400Active + s326Active;
  const totalSchedulingOverheadMs = s400Empty + s326Empty + s400Gap + transGap;

  return Object.freeze({
    sampledFrames: frameCount,
    scope400PassesPerFrame: +(scope400Passes * inv).toFixed(1),
    scope400ActivePassesGe40usPerFrame: +(scope400ActivePassesGe40us * inv).toFixed(1),
    scope400EmptyOrTinyPassesLt40usPerFrame: +(scope400EmptyOrTinyPassesLt40us * inv).toFixed(1),
    scope400TotalKernelMs: +s400Kernel.toFixed(3),
    scope400ActiveKernelMs: +s400Active.toFixed(3),
    scope400EmptyOrTinyKernelMs: +s400Empty.toFixed(3),
    scope400AdjacentInterPassGapMs: +s400Gap.toFixed(3),
    interleavedScope326PassesPerFrame: +(interleavedScope326Passes * inv).toFixed(1),
    interleavedScope326ActivePassesGe10usPerFrame: +(interleavedScope326ActivePassesGe10us * inv).toFixed(1),
    interleavedScope326EmptyPassesLt10usPerFrame: +(interleavedScope326EmptyPassesLt10us * inv).toFixed(1),
    interleavedScope326TotalKernelMs: +s326Total.toFixed(3),
    interleavedScope326ActiveKernelMs: +s326Active.toFixed(3),
    interleavedScope326EmptyKernelMs: +s326Empty.toFixed(3),
    waveTransitionUncoveredGapMs: +transGap.toFixed(3),
    totalPhysicalActiveRayAndAlphaKernelMs: +totalPhysicalKernelMs.toFixed(3),
    totalEmptyWaveAndPassSchedulingOverheadMs: +totalSchedulingOverheadMs.toFixed(3)
  });
}

/**
 * Attributes 16-wave `SecondaryTransport` execution into physically necessary active ray-bounce work
 * versus static 16-wave / multi-chunk empty-wave scheduling overhead (empty indirect dispatches,
 * per-pass WebGPU barrier transitions, and fixed 1-workgroup tail/reset dispatches).
 *
 * Uses actual GPU census wave rows (`counts[i].words[0]` = active GPU lane count at `(batch, depth)`,
 * `counts[i].words[70]` = local shadow ray requests) plus hardware GPU timestamp rows (`Scope 400`
 * and strictly wave-interleaved `Scope 326` inline-alpha passes, with zero double-counting of
 * non-pass `command.clearBuffer` or active `Scope 326` work).
 */
export function attributeSecondaryTransportWaveWork(census, options = {}) {
  const rows = Array.isArray(census?.counts) ? census.counts : [];
  const secondaryDomains = isPlainObject(options.secondaryDomains) ? options.secondaryDomains : {};
  const sharedReceipt = isPlainObject(options.sharedReceipt) ? options.sharedReceipt : null;
  const legs = Array.isArray(options.legs) ? options.legs : [];
  const bLegs = legs.filter((l) => isPlainObject(l) && Boolean(l.value) === true);
  const aLegs = legs.filter((l) => isPlainObject(l) && Boolean(l.value) === false);
  const bHw = summarizeWaveHardwareTimestampsForLegs(bLegs.length > 0 ? bLegs : legs);
  const aHw = bLegs.length > 0 && aLegs.length > 0 ? summarizeWaveHardwareTimestampsForLegs(aLegs) : null;

  const sharedDomainMs =
    typeof options.sharedDomainMs === "number" && Number.isFinite(options.sharedDomainMs) && options.sharedDomainMs >= 0
      ? options.sharedDomainMs
      : bHw !== null
        ? bHw.scope400TotalKernelMs
        : null;
  // In SecondaryTransport.encode, each encoded service wave opens ~7-8 compute passes on average
  // (2,326 Scope-400 passes / ~308 service waves in 1080p Atrium = ~7.55 passes/wave).
  const measuredScope400PassesPerFrame =
    typeof options.measuredScope400PassesPerFrame === "number" &&
    Number.isFinite(options.measuredScope400PassesPerFrame) &&
    options.measuredScope400PassesPerFrame > 0
      ? options.measuredScope400PassesPerFrame
      : bHw !== null
        ? bHw.scope400PassesPerFrame
        : null;

  const byDomain = new Map();
  const ensureDomain = (name) => {
    let entry = byDomain.get(name);
    if (!entry) {
      entry = {
        domain: name,
        batches: new Map(),
        encodedWaves: 0,
        activeWaves: 0,
        emptyWaves: 0,
        admittedLaneCapacity: 0,
        actualPrimaryRays: 0,
        totalActiveRayBounces: 0,
        totalCompletedTerminalPaths: 0,
        totalRayMisses: 0,
        totalPendingPaths: 0,
        totalLocalShadowRequests: 0,
        maxActiveDepth: -1,
        activeLanesByDepth: new Array(17).fill(0)
      };
      byDomain.set(name, entry);
    }
    return entry;
  };

  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.product !== "string" || !Array.isArray(row.words)) {
      continue;
    }
    const d = ensureDomain(row.product);
    const depth = Number.isInteger(row.depth) ? row.depth : 0;
    const activeLanes = Number(row.words[0] ?? 0);
    const completedLanes = Number(row.words[1] ?? 0);
    const missLanes = Number(row.words[4] ?? 0);
    const pendingLanes = Number(row.words[18] ?? 0);
    const localShadowLanes = Number(row.words[70] ?? 0);

    let batchInfo = d.batches.get(row.batch);
    if (!batchInfo) {
      batchInfo = {
        batch: row.batch,
        capacity: Number(row.count ?? 0),
        encodedWaves: 0,
        activeWaves: 0,
        primaryRays: 0,
        activeRayBounces: 0
      };
      d.batches.set(row.batch, batchInfo);
    }
    batchInfo.encodedWaves += 1;
    d.encodedWaves += 1;
    if (depth === 0) {
      d.admittedLaneCapacity += Number(row.count ?? 0);
      d.actualPrimaryRays += activeLanes;
      batchInfo.primaryRays += activeLanes;
    }
    if (activeLanes > 0) {
      d.activeWaves += 1;
      batchInfo.activeWaves += 1;
      d.totalActiveRayBounces += activeLanes;
      batchInfo.activeRayBounces += activeLanes;
      if (depth > d.maxActiveDepth) {
        d.maxActiveDepth = depth;
      }
      if (depth >= 0 && depth < d.activeLanesByDepth.length) {
        d.activeLanesByDepth[depth] += activeLanes;
      }
    } else {
      d.emptyWaves += 1;
    }
    d.totalCompletedTerminalPaths += completedLanes;
    d.totalRayMisses += missLanes;
    d.totalPendingPaths += pendingLanes;
    d.totalLocalShadowRequests += localShadowLanes;
  }

  // Include encoded 0-demand domains (such as `gi-source-exact`) reported in `secondaryDomains`
  // even when they do not emit per-wave census rows in reflection/glass hooks.
  for (const [domainName, receipt] of Object.entries(secondaryDomains)) {
    if (!isPlainObject(receipt) || byDomain.has(domainName)) {
      continue;
    }
    const encodedWaves = Number(receipt.encodedWaves ?? 0);
    const admittedCap = Number(receipt.admittedCount ?? receipt.cpuEncodedCount ?? 0);
    const actualWork = Number(receipt.gpuActualWorkCount ?? receipt.requestedCount ?? 0);
    if (encodedWaves <= 0 && admittedCap <= 0) {
      continue;
    }
    const d = ensureDomain(domainName);
    const syntheticChunks = Math.max(1, Math.round(encodedWaves / 16));
    const perChunkCap = syntheticChunks > 0 ? Math.round(admittedCap / syntheticChunks) : admittedCap;
    for (let c = 0; c < syntheticChunks; c++) {
      d.batches.set(`domain-${c}`, {
        batch: `domain-${c}`,
        capacity: perChunkCap,
        encodedWaves: Math.round(encodedWaves / syntheticChunks),
        activeWaves: c === 0 && actualWork > 0 ? 1 : 0,
        primaryRays: c === 0 ? actualWork : 0,
        activeRayBounces: c === 0 ? actualWork : 0
      });
    }
    d.encodedWaves = encodedWaves;
    d.activeWaves = actualWork > 0 ? 1 : 0;
    d.emptyWaves = Math.max(0, encodedWaves - d.activeWaves);
    d.admittedLaneCapacity = admittedCap;
    d.actualPrimaryRays = actualWork;
    d.totalActiveRayBounces = actualWork;
    if (actualWork > 0) {
      d.maxActiveDepth = 0;
      d.activeLanesByDepth[0] = actualWork;
    }
  }

  const domainsOut = {};
  let totalEncodedChunks = 0;
  let totalActiveChunks = 0;
  let totalEmptyChunks = 0;
  let totalEncodedWaves = 0;
  let totalActiveWaves = 0;
  let totalEmptyWaves = 0;
  let totalAdmittedLaneCapacity = 0;
  let totalPrimaryRays = 0;
  let totalActiveRayBounces = 0;
  let totalLocalShadowRequests = 0;
  let globalMaxActiveDepth = -1;

  for (const [name, d] of byDomain.entries()) {
    const batches = [...d.batches.values()];
    const encodedChunks = batches.length;
    const activeChunks = batches.filter((b) => b.activeRayBounces > 0).length;
    const emptyChunks = encodedChunks - activeChunks;
    totalEncodedChunks += encodedChunks;
    totalActiveChunks += activeChunks;
    totalEmptyChunks += emptyChunks;
    totalEncodedWaves += d.encodedWaves;
    totalActiveWaves += d.activeWaves;
    totalEmptyWaves += d.emptyWaves;
    totalAdmittedLaneCapacity += d.admittedLaneCapacity;
    totalPrimaryRays += d.actualPrimaryRays;
    totalActiveRayBounces += d.totalActiveRayBounces;
    totalLocalShadowRequests += d.totalLocalShadowRequests;
    if (d.maxActiveDepth > globalMaxActiveDepth) {
      globalMaxActiveDepth = d.maxActiveDepth;
    }
    domainsOut[name] = Object.freeze({
      domain: name,
      encodedChunks,
      activeChunks,
      emptyChunks,
      encodedWaves: d.encodedWaves,
      activeWaves: d.activeWaves,
      emptyWaves: d.emptyWaves,
      emptyWaveFraction: d.encodedWaves > 0 ? d.emptyWaves / d.encodedWaves : 0,
      admittedLaneCapacity: d.admittedLaneCapacity,
      actualPrimaryRays: d.actualPrimaryRays,
      laneUtilizationAtSpawn:
        d.admittedLaneCapacity > 0 ? d.actualPrimaryRays / d.admittedLaneCapacity : 0,
      totalActiveRayBounces: d.totalActiveRayBounces,
      meanBouncesPerPrimaryRay:
        d.actualPrimaryRays > 0 ? d.totalActiveRayBounces / d.actualPrimaryRays : 0,
      maxActiveDepth: d.maxActiveDepth,
      totalLocalShadowRequests: d.totalLocalShadowRequests,
      totalCompletedTerminalPaths: d.totalCompletedTerminalPaths,
      totalRayMisses: d.totalRayMisses,
      totalPendingPaths: d.totalPendingPaths,
      activeLanesByDepth: Object.freeze([...d.activeLanesByDepth])
    });
  }

  const reportedServiceWaves = Number(sharedReceipt?.encodedServiceWaves ?? sharedReceipt?.serviceWaves ?? totalEncodedWaves);
  const avgPassesPerWave =
    measuredScope400PassesPerFrame !== null && totalEncodedWaves > 0
      ? measuredScope400PassesPerFrame / totalEncodedWaves
      : 7.2;
  const estimatedEmptyWaveComputePasses = Math.round(totalEmptyWaves * avgPassesPerWave);
  const estimatedActiveWaveComputePasses = Math.round(totalActiveWaves * avgPassesPerWave);

  const hardwareTimestampAttribution =
    bHw !== null
      ? Object.freeze({
          B: bHw,
          ...(aHw !== null ? { A1: aHw } : {})
        })
      : null;

  let costAttribution = null;
  if (bHw !== null) {
    costAttribution = Object.freeze({
      attributionSource: "hardware-gpu-timestamps",
      sharedDomainMs: bHw.scope400TotalKernelMs,
      measuredScope400PassesPerFrame: bHw.scope400PassesPerFrame,
      avgPassesPerWave: +avgPassesPerWave.toFixed(3),
      estimatedActiveWaveComputePasses,
      estimatedEmptyWaveComputePasses,
      measuredScope400ActiveKernelMs: bHw.scope400ActiveKernelMs,
      measuredScope400EmptyOrTinyKernelMs: bHw.scope400EmptyOrTinyKernelMs,
      measuredScope400AdjacentInterPassGapMs: bHw.scope400AdjacentInterPassGapMs,
      measuredInterleavedScope326ActiveKernelMs: bHw.interleavedScope326ActiveKernelMs,
      measuredInterleavedScope326EmptyKernelMs: bHw.interleavedScope326EmptyKernelMs,
      measuredWaveTransitionUncoveredGapMs: bHw.waveTransitionUncoveredGapMs,
      measuredPhysicalActiveRayAndAlphaKernelMs: bHw.totalPhysicalActiveRayAndAlphaKernelMs,
      measuredEmptyWaveSchedulingOverheadMs: bHw.totalEmptyWaveAndPassSchedulingOverheadMs,
      estimatedEmptyPassSchedulingOverheadRangeMs: Object.freeze([
        bHw.scope400EmptyOrTinyKernelMs,
        bHw.totalEmptyWaveAndPassSchedulingOverheadMs
      ]),
      estimatedPhysicalRayWorkRangeMs: Object.freeze([
        bHw.scope400ActiveKernelMs,
        bHw.totalPhysicalActiveRayAndAlphaKernelMs
      ]),
      meanEffectiveUsPerActiveRayBounce:
        totalActiveRayBounces > 0
          ? +((bHw.scope400ActiveKernelMs * 1000) / totalActiveRayBounces).toFixed(4)
          : null,
      hardwareTimestampAttribution,
      w4DependencyReason:
        "WebGPU forbids same-frame GPU->CPU readback; eliminating empty wave/chunk passes without relaxing 16-bounce physical completeness requires W4 Execution/Temporal coalesced multi-dispatch wave passes and actual screen-tile upper-bound chunking."
    });
  } else if (sharedDomainMs !== null) {
    // Fallback model when only scalar sharedDomainMs is supplied without per-pass timestamp rows.
    const lowPerEmptyPassMs = 0.008;
    const highPerEmptyPassMs = 0.012;
    const schedulingOverheadLowMs = Math.min(sharedDomainMs, estimatedEmptyWaveComputePasses * lowPerEmptyPassMs);
    const schedulingOverheadHighMs = Math.min(sharedDomainMs, estimatedEmptyWaveComputePasses * highPerEmptyPassMs);
    costAttribution = Object.freeze({
      attributionSource: "pass-count-analytical-fallback",
      sharedDomainMs,
      measuredScope400PassesPerFrame,
      avgPassesPerWave: +avgPassesPerWave.toFixed(3),
      estimatedActiveWaveComputePasses,
      estimatedEmptyWaveComputePasses,
      estimatedEmptyPassSchedulingOverheadRangeMs: Object.freeze([
        +schedulingOverheadLowMs.toFixed(3),
        +schedulingOverheadHighMs.toFixed(3)
      ]),
      estimatedPhysicalRayWorkRangeMs: Object.freeze([
        +Math.max(0, sharedDomainMs - schedulingOverheadHighMs).toFixed(3),
        +Math.max(0, sharedDomainMs - schedulingOverheadLowMs).toFixed(3)
      ]),
      meanEffectiveUsPerActiveRayBounce:
        totalActiveRayBounces > 0 ? +((sharedDomainMs * 1000) / totalActiveRayBounces).toFixed(4) : null,
      hardwareTimestampAttribution: null,
      w4DependencyReason:
        "WebGPU forbids same-frame GPU->CPU readback; eliminating empty wave/chunk passes without relaxing 16-bounce physical completeness requires W4 Execution/Temporal coalesced multi-dispatch wave passes and actual screen-tile upper-bound chunking."
    });
  }

  return Object.freeze({
    totalEncodedChunks,
    totalActiveChunks,
    totalEmptyChunks,
    emptyChunkFraction: totalEncodedChunks > 0 ? totalEmptyChunks / totalEncodedChunks : 0,
    totalEncodedWaves,
    reportedServiceWaves,
    totalActiveWaves,
    totalEmptyWaves,
    emptyWaveFraction: totalEncodedWaves > 0 ? totalEmptyWaves / totalEncodedWaves : 0,
    totalAdmittedLaneCapacity,
    totalPrimaryRays,
    spawnCapacityUtilization:
      totalAdmittedLaneCapacity > 0 ? totalPrimaryRays / totalAdmittedLaneCapacity : 0,
    totalActiveRayBounces,
    meanBouncesPerPrimaryRay:
      totalPrimaryRays > 0 ? totalActiveRayBounces / totalPrimaryRays : 0,
    globalMaxActiveDepth,
    totalLocalShadowRequests,
    estimatedActiveWaveComputePasses,
    estimatedEmptyWaveComputePasses,
    domains: Object.freeze(domainsOut),
    hardwareTimestampAttribution,
    costAttribution
  });
}
