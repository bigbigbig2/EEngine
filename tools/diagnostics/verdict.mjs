// Verdict: applies versioned case thresholds to detector metrics, and owns the judgement-state contract
// (refactoring plan V2 §2 "判定状态合同", A1). Item states:
//   PASS       evidence valid and within thresholds
//   FAIL       evidence valid, result out of bounds (a real defect: always reported first)
//   INVALID    evidence identity, completeness or self-check failed — never read as a pass
//   UNCOVERED  an expected item was not selected, not produced, or no rule covers it; an empty input is UNCOVERED
//   PENDING    an external host or reference is missing (Blender, assets, board, human scorecard)
// INFO checks are reported but never gate: a pose whose only checks are INFO is UNCOVERED.
// Exit codes (highest-priority state wins): FAIL 1 > INVALID 2 > run error 3 > UNCOVERED/PENDING 4 > PASS 0.
// FAIL outranks INVALID so a real defect is never hidden behind broken sibling evidence; reports keep both sets.

export const STATES = Object.freeze(["PASS", "FAIL", "INVALID", "UNCOVERED", "PENDING"]);
/** Run-level state of a crashed sub-run (not an item state). */
export const ERROR = "ERROR";
const PRIORITY = ["FAIL", "INVALID", ERROR, "UNCOVERED", "PENDING", "PASS"];
const EXIT = { PASS: 0, FAIL: 1, INVALID: 2, [ERROR]: 3, UNCOVERED: 4, PENDING: 4 };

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
  const gating = statuses.filter((s) => s !== "INFO");
  for (const s of gating) if (!PRIORITY.includes(s)) throw new Error(`unknown judgement state ${JSON.stringify(s)}`);
  if (!gating.length) return "UNCOVERED";
  return PRIORITY.find((p) => gating.includes(p));
}

export function exitCodeFor(status) {
  if (!(status in EXIT)) throw new Error(`unknown judgement state ${JSON.stringify(status)}`);
  return EXIT[status];
}

export function statusForExitCode(code) {
  if (code === 0) return "PASS";
  if (code === 1) return "FAIL";
  if (code === 2) return "INVALID";
  if (code === 4) return "UNCOVERED";
  return ERROR;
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
