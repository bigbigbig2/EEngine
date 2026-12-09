// Verdict: applies versioned case thresholds to detector metrics. PASS / FAIL / INVALID — INVALID means the
// evidence itself is unusable (missing product, reconstruction mismatch, empty evaluation domain) and must never
// be read as a pass. Metrics without a threshold entry are reported but do not gate.

export function evaluateMetrics(metricsByDetector, thresholds) {
  const checks = [];
  for (const [key, rule] of Object.entries(thresholds.metrics ?? {})) {
    const [detector, metric] = key.split(".");
    // A detector that did not run on this pose (e.g. temporal checks on a static pose) is not applicable;
    // a detector that ran but lacks the metric is broken evidence.
    if (metricsByDetector[detector] === undefined) continue;
    const value = metricsByDetector[detector]?.[metric];
    if (value === undefined) {
      checks.push({ key, status: "INVALID", reason: "metric not produced" });
      continue;
    }
    if (rule.report) {
      checks.push({ key, value, status: "INFO" });
      continue;
    }
    const failMax = rule.max !== undefined && value > rule.max;
    const failMin = rule.min !== undefined && value < rule.min;
    checks.push({ key, value, ...(rule.max !== undefined ? { max: rule.max } : {}), ...(rule.min !== undefined ? { min: rule.min } : {}), status: failMax || failMin ? "FAIL" : "PASS", ...(rule.seed ? { seed: rule.seed } : {}) });
  }
  return { status: combine(checks.map((c) => c.status)), checks };
}

export function combine(statuses) {
  if (statuses.includes("INVALID")) return "INVALID";
  if (statuses.includes("FAIL")) return "FAIL";
  return "PASS";
}

/** Evidence validity gates: run before thresholds so a broken capture cannot pass. */
export function validityChecks({ surface, oracleStats, channels }) {
  const reasons = [];
  for (const [name, ch] of Object.entries(channels)) if (!ch.available) reasons.push(`${name} unavailable: ${ch.reason}`);
  if (surface) {
    let evalPx = 0;
    for (const v of surface.evalMask) evalPx += v;
    if (evalPx < 1000) reasons.push(`evaluation domain too small (${evalPx} px)`);
    if (surface.reconstruction.samples > 0 && surface.reconstruction.meanRelError > 2e-3) {
      reasons.push(`world reconstruction disagrees with engine depth_linear (mean rel err ${surface.reconstruction.meanRelError.toExponential(2)})`);
    }
  }
  if (oracleStats && oracleStats.triangles === 0) reasons.push("oracle received no shadow-casting triangles");
  return reasons;
}
