// Mutually exclusive contribution table and engine-side closure judge (refactoring plan V2 §2.2 step 4, A2 / Q7).
//
// Engine terms come from the env-gi lighting-term buffer (EcpAuditReadback term_*: f16 storage, linear Rec.709,
// pre-exposure removed, a = 1 on covered deferred pixels). The table states, for every physical path of
// architecture C3, which engine channel carries it, in what form, and who owes the missing ones. A path without
// an engine writer is PENDING evidence with an owner — never derived as "total minus the rest".
//
// Closure: Σ(emit, sun, local, diffInd, specInd) = total is an INTERNAL self-check (same statements as the HDR
// pixel), judged per RGB channel with both the signed and the ABSOLUTE residual so that positive / negative errors
// cannot cancel and an equal-luminance colour swap cannot pass. It never replaces the per-term comparison
// against an independent reference (component-ledger / T1).
//
// Error budget: each f16 term carries <= 2^-11 relative rounding; five terms plus total give a per-pixel bound of
// 6 * 2^-11 * max(|term|) ≈ 0.003 * max term. The judge uses 0.004 * max term + 1e-6 absolute per channel and
// fails when more than 0.1 % of covered pixels exceed it, or when the frame-level |Σ residual| / Σ total exceeds
// 0.1 % (the closure requirement of architecture §9.3).

const W709 = [0.2126, 0.7152, 0.0722];
export const CLOSURE_TERMS = Object.freeze(["term_emit", "term_sun", "term_local", "term_diff_ind", "term_spec_ind"]);

/** C3 paths -> engine carrier. form: rgb | luminance | none. */
export const CONTRIBUTION_TABLE = Object.freeze([
  { path: "emission", carrier: "term_emit", form: "rgb", owner: null },
  { path: "sun direct (diffuse + specular + coat + subsurface)", carrier: "term_sun", form: "rgb", owner: null },
  { path: "sun direct diffuse lobe", carrier: "term_sun_diff", form: "luminance", owner: "B/E", gap: "luminance only: RGB diffuse/specular split of the sun is missing evidence" },
  { path: "sun direct specular lobe", carrier: null, form: "none", owner: "B/E", gap: "no writer; luminance(term_sun) - term_sun_diff is a cross-check only, not evidence" },
  { path: "local direct (incl. folded rect-light ambient fill)", carrier: "term_local", form: "rgb", owner: null, note: "ambient fill is folded in: not mutually exclusive with a fill path until B separates it" },
  { path: "local direct diffuse lobe", carrier: "term_local_diff", form: "luminance", owner: "B", gap: "deterministic path writes the local-pass diffuse LUMINANCE as grey (local_direct_out.a) plus RGB ambient-fill diffuse; MegaLights writes 0. RGB split is missing evidence" },
  { path: "local direct specular lobe", carrier: "lum(term_local) - lum(term_local_diff)", form: "luminance", owner: "B", derived: true, gap: "luminance cross-check only; never per-channel" },
  { path: "ambient fill", carrier: null, form: "none", owner: "B", gap: "folded into term_local" },
  { path: "indirect diffuse (sky + bounce, incl. translucency back-lighting)", carrier: "term_diff_ind", form: "rgb", owner: null },
  { path: "indirect diffuse: environment direct vs multi-bounce", carrier: null, form: "none", owner: "C/E", gap: "no split writer" },
  { path: "indirect specular (reflections / GI specular / sky IBL, base + coat)", carrier: "term_spec_ind", form: "rgb", owner: null },
  { path: "indirect specular: environment direct vs multi-bounce", carrier: null, form: "none", owner: "H", gap: "no split writer" },
  { path: "transmission direct / indirect", carrier: null, form: "none", owner: "I", gap: "not in the deferred term buffer (transparency resolves after)" },
  { path: "participating media", carrier: null, form: "none", owner: "I", gap: "fog / volumetrics composite after the term buffer" }
]);

export const PIXEL_REL_TOL = 0.004;
export const PIXEL_ABS_TOL = 1e-6;
export const MAX_BAD_FRACTION = 0.001;
export const FRAME_CLOSURE_TOL = 0.001;

/**
 * planes: { term_emit, ..., term_total, term_local_diff? } each Float32Array(n*4) (rgb + coverage a).
 * Non-finite values are counted BEFORE anything is summed: any non-finite covered pixel makes the result INVALID.
 */
export function judgeClosure(planes, n, { relTol = PIXEL_REL_TOL, absTol = PIXEL_ABS_TOL, maxBadFraction = MAX_BAD_FRACTION, frameTol = FRAME_CLOSURE_TOL } = {}) {
  const missing = [...CLOSURE_TERMS, "term_total"].filter((k) => !planes[k]);
  if (missing.length) return { status: "UNCOVERED", reasons: [`missing channels: ${missing.join(",")}`] };
  const total = planes.term_total;
  let covered = 0, nonFinite = 0, bad = 0, negative = 0, localSpecNegative = 0, splitPixels = 0;
  const signed = [0, 0, 0], abs = [0, 0, 0], sumTotal = [0, 0, 0];
  for (let p = 0; p < n; p++) {
    if (!(total[p * 4 + 3] > 0.5)) continue;
    covered++;
    let pixelBad = false, finite = true;
    for (let c = 0; c < 3; c++) {
      let s = 0, maxTerm = Math.abs(total[p * 4 + c]);
      for (const k of CLOSURE_TERMS) {
        const v = planes[k][p * 4 + c];
        if (!Number.isFinite(v)) { finite = false; continue; }
        if (v < -absTol) negative++;
        s += v;
        if (Math.abs(v) > maxTerm) maxTerm = Math.abs(v);
      }
      const t = total[p * 4 + c];
      if (!Number.isFinite(t)) finite = false;
      if (!finite) continue;
      const r = s - t;
      signed[c] += r; abs[c] += Math.abs(r); sumTotal[c] += t;
      if (Math.abs(r) > relTol * maxTerm + absTol) pixelBad = true;
    }
    if (!finite) { nonFinite++; continue; }
    if (pixelBad) bad++;
    if (planes.term_local_diff) {
      // term_local_diff is a luminance carrier (grey local diffuse + RGB fill): compare luminances only.
      const lum = (a) => W709[0] * a[p * 4] + W709[1] * a[p * 4 + 1] + W709[2] * a[p * 4 + 2];
      const lo = lum(planes.term_local), ld = lum(planes.term_local_diff);
      if (ld > 0) splitPixels++;
      if (lo - ld < -(relTol * Math.abs(lo) + absTol)) localSpecNegative++;
    }
  }
  const reasons = [];
  const rel = (v, c) => (sumTotal[c] > 0 ? v / sumTotal[c] : null);
  const frameSigned = [0, 1, 2].map((c) => rel(signed[c], c));
  const frameAbs = [0, 1, 2].map((c) => rel(abs[c], c));
  if (!covered) return { status: "UNCOVERED", covered, reasons: ["no covered deferred pixels"] };
  if (nonFinite) reasons.push(`${nonFinite} covered pixels with non-finite terms (counted before any cleaning)`);
  if (localSpecNegative) reasons.push(`${localSpecNegative} pixels where lum(term_local_diff) > lum(term_local) (derived local specular < 0: channel broken)`);
  const badFraction = bad / covered;
  if (badFraction > maxBadFraction) reasons.push(`${(badFraction * 100).toFixed(3)} % pixels outside the f16 closure bound`);
  const frameFail = frameAbs.some((v) => v !== null && v > frameTol);
  if (frameFail) reasons.push(`frame |residual| / total = ${frameAbs.map((v) => (v === null ? "-" : v.toExponential(2))).join(", ")} > ${frameTol}`);
  const status = nonFinite || localSpecNegative ? "INVALID" : badFraction > maxBadFraction || frameFail ? "FAIL" : "PASS";
  return {
    status, covered, localSplitPixels: splitPixels, nonFinitePixels: nonFinite, negativeTermValues: negative, localSpecNegativePixels: localSpecNegative,
    badPixels: bad, badFraction: +badFraction.toFixed(6),
    frameSignedResidual: frameSigned.map((v) => (v === null ? null : +v.toExponential(3))),
    frameAbsResidual: frameAbs.map((v) => (v === null ? null : +v.toExponential(3))),
    reasons
  };
}

/** Rows of the table without an engine writer: reported as PENDING evidence with their owner. */
export function missingEvidence() {
  return CONTRIBUTION_TABLE.filter((r) => r.form !== "rgb").map((r) => ({ path: r.path, status: "PENDING", owner: r.owner, gap: r.gap }));
}
