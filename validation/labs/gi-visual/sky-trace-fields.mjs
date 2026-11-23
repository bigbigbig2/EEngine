// Per-ray blocker record of sky-trace-page.mjs blockers(), shared with sky-trace-audit.mjs:
// expected transmission, then the probability mass of the ray being stopped by each
// blocker category (each group sums to 1 - transmission).
export const BLOCKER_FIELDS = Object.freeze([
  "transmission",
  "level0", "level1", "level2", "level3", "level4",
  "planarFull", "planarPartial", "boxFull", "boxPartial",
  "facingUp", "facingDown", "facingSide",
  "near1m", "mid4m", "far16m", "beyond16m",
  "twoSided", "viaPending", "backSide"
]);
