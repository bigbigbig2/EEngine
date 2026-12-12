// Mutually exclusive contribution table and engine-side closure judge (refactoring plan V2 §2.2 step 4, A2 / Q7; Card B RGB local sub-terms).
//
// Engine terms come from the env-gi lighting-term buffer (EcpAuditReadback term_*: f16 storage, linear Rec.709,
// pre-exposure removed, a = 1 on covered deferred pixels). The table states, for every physical path of
// architecture C3, which engine channel carries it, in what form, and who owes the missing ones. A path without
// an engine writer is PENDING evidence with an owner — never derived as "total minus the rest".
//
// Closure: Σ(emit, sun, local, diffInd, specInd) = total is an INTERNAL self-check (same statements as the HDR
// pixel), judged per RGB channel with both the signed and the ABSOLUTE residual so that positive / negative errors
// cannot cancel and an equal-luminance colour swap cannot pass. When RGB local sub-terms (`term_local_diff` and
// `term_local_spec`) are present, per-channel sub-closure `term_local_diff + term_local_spec == term_local` and
// `0 <= term_ambient_fill <= term_local` are enforced with the same f16 rounding budget. It never replaces the
// per-term comparison against an independent reference (component-ledger / T1).
//
// Error budget: each f16 term carries <= 2^-11 relative rounding; five terms plus total give a per-pixel bound of
// 6 * 2^-11 * max(|term|) ≈ 0.003 * max term. The judge uses 0.004 * max term + 1e-6 absolute per channel and
// fails when more than 0.1 % of covered pixels exceed it, or when the frame-level |Σ residual| / Σ total exceeds
// 0.1 % (the closure requirement of architecture §9.3).

const W709 = [0.2126, 0.7152, 0.0722];
export const CLOSURE_TERMS = Object.freeze(["term_emit", "term_sun", "term_local", "term_diff_ind", "term_spec_ind"]);
export const LOCAL_SUB_TERMS = Object.freeze(["term_local_diff", "term_local_spec", "term_ambient_fill"]);

/** C3 paths -> engine carrier. form: rgb | luminance | none. */
export const CONTRIBUTION_TABLE = Object.freeze([
  { path: "emission", carrier: "term_emit", form: "rgb", owner: null },
  { path: "sun direct (diffuse + specular + coat + subsurface)", carrier: "term_sun", form: "rgb", owner: null },
  { path: "sun direct diffuse lobe", carrier: "term_sun_diff", form: "luminance", owner: "E", gap: "luminance only: RGB diffuse/specular split of the sun is missing evidence" },
  { path: "sun direct specular lobe", carrier: null, form: "none", owner: "E", gap: "no writer; luminance(term_sun) - term_sun_diff is a cross-check only, not evidence" },
  { path: "local direct (incl. folded rect-light ambient fill)", carrier: "term_local", form: "rgb", owner: null, note: "sub-decomposed in RGB by term_local_diff + term_local_spec == term_local and term_ambient_fill" },
  { path: "local direct diffuse lobe", carrier: "term_local_diff", form: "rgb", owner: null, note: "real RGB writer across Direct + ReSTIR Mode A/B (includes ambient-fill diffuse)" },
  { path: "local direct specular lobe", carrier: "term_local_spec", form: "rgb", owner: null, note: "real RGB writer across Direct + ReSTIR Mode A/B (includes ambient-fill specular)" },
  { path: "ambient fill", carrier: "term_ambient_fill", form: "rgb", owner: null, note: "real RGB writer for authored rect-light ambient fill (subset of term_local_diff + term_local_spec)" },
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
 * planes: { term_emit, ..., term_total, term_local_diff?, term_local_spec?, term_ambient_fill? } each Float32Array(n*4).
 * Non-finite values are counted BEFORE anything is summed: any non-finite covered pixel makes the result INVALID.
 */
export function judgeClosure(planes, n, { relTol = PIXEL_REL_TOL, absTol = PIXEL_ABS_TOL, maxBadFraction = MAX_BAD_FRACTION, frameTol = FRAME_CLOSURE_TOL } = {}) {
  const missing = [...CLOSURE_TERMS, "term_total"].filter((k) => !planes[k]);
  if (missing.length) return { status: "UNCOVERED", reasons: [`missing channels: ${missing.join(",")}`] };
  const total = planes.term_total;
  const hasRgbLocalSplit = Boolean(planes.term_local_diff && planes.term_local_spec);
  let covered = 0, nonFinite = 0, bad = 0, negative = 0, localSpecNegative = 0, localSubBad = 0, ambientFillBad = 0, splitPixels = 0;
  const signed = [0, 0, 0], abs = [0, 0, 0], sumTotal = [0, 0, 0];
  const localSubAbs = [0, 0, 0], sumLocal = [0, 0, 0];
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
    if (hasRgbLocalSplit) {
      for (let c = 0; c < 3; c++) {
        const lo = planes.term_local[p * 4 + c];
        const ld = planes.term_local_diff[p * 4 + c];
        const ls = planes.term_local_spec[p * 4 + c];
        if (!Number.isFinite(ld) || !Number.isFinite(ls)) { finite = false; continue; }
        if (ld < -absTol || ls < -absTol) localSpecNegative++;
        const maxSub = Math.max(Math.abs(lo), Math.abs(ld), Math.abs(ls));
        const subRes = ld + ls - lo;
        localSubAbs[c] += Math.abs(subRes);
        sumLocal[c] += Math.max(lo, 0);
        if (Math.abs(subRes) > relTol * maxSub + absTol) localSubBad++;
        if (planes.term_ambient_fill) {
          const af = planes.term_ambient_fill[p * 4 + c];
          if (!Number.isFinite(af)) { finite = false; continue; }
          if (af < -absTol || af - lo > relTol * Math.max(Math.abs(lo), Math.abs(af)) + absTol) {
            ambientFillBad++;
          }
        }
      }
      if (finite) {
        const ldSum = planes.term_local_diff[p * 4] + planes.term_local_diff[p * 4 + 1] + planes.term_local_diff[p * 4 + 2];
        const lsSum = planes.term_local_spec[p * 4] + planes.term_local_spec[p * 4 + 1] + planes.term_local_spec[p * 4 + 2];
        if (ldSum + lsSum > 0) splitPixels++;
      }
    } else if (planes.term_local_diff && finite) {
      const lum = (a) => W709[0] * a[p * 4] + W709[1] * a[p * 4 + 1] + W709[2] * a[p * 4 + 2];
      const lo = lum(planes.term_local), ld = lum(planes.term_local_diff);
      if (!Number.isFinite(ld)) finite = false;
      else {
        if (ld > 0) splitPixels++;
        if (lo - ld < -(relTol * Math.abs(lo) + absTol)) localSpecNegative++;
      }
    }
    if (!finite) { nonFinite++; continue; }
    if (pixelBad) bad++;
  }
  const reasons = [];
  const rel = (v, c) => (sumTotal[c] > 0 ? v / sumTotal[c] : null);
  const relLocal = (v, c) => (sumLocal[c] > 1e-6 ? v / sumLocal[c] : null);
  const frameSigned = [0, 1, 2].map((c) => rel(signed[c], c));
  const frameAbs = [0, 1, 2].map((c) => rel(abs[c], c));
  const localSubFrameAbs = [0, 1, 2].map((c) => relLocal(localSubAbs[c], c));
  if (!covered) return { status: "UNCOVERED", covered, reasons: ["no covered deferred pixels"] };
  if (nonFinite) reasons.push(`${nonFinite} covered pixels with non-finite terms (counted before any cleaning)`);
  if (localSpecNegative) reasons.push(`${localSpecNegative} channel values where local sub-lobe < 0 or lum(term_local_diff) > lum(term_local)`);
  if (ambientFillBad) reasons.push(`${ambientFillBad} channel values where term_ambient_fill is negative or exceeds term_local`);
  const badFraction = bad / covered;
  if (badFraction > maxBadFraction) reasons.push(`${(badFraction * 100).toFixed(3)} % pixels outside the f16 closure bound`);
  const localSubBadFraction = localSubBad / (covered * 3);
  const localSubFrameFail =
    hasRgbLocalSplit &&
    [0, 1, 2].some((c) => sumLocal[c] > 0 && localSubAbs[c] > frameTol * sumLocal[c] + Math.max(splitPixels, 1) * absTol);
  if (hasRgbLocalSplit && (localSubBadFraction > maxBadFraction || localSubFrameFail)) {
    reasons.push(`RGB local sub-closure (term_local_diff + term_local_spec != term_local): bad=${localSubBad}, frame=${localSubFrameAbs.map((v) => (v === null ? "-" : v.toExponential(2))).join(", ")}`);
  }
  const frameFail = frameAbs.some((v) => v !== null && v > frameTol);
  if (frameFail) reasons.push(`frame |residual| / total = ${frameAbs.map((v) => (v === null ? "-" : v.toExponential(2))).join(", ")} > ${frameTol}`);
  const status = nonFinite || localSpecNegative || ambientFillBad
    ? "INVALID"
    : badFraction > maxBadFraction || frameFail || localSubBadFraction > maxBadFraction || localSubFrameFail
      ? "FAIL"
      : "PASS";
  return {
    status, covered, localSplitPixels: splitPixels, nonFinitePixels: nonFinite, negativeTermValues: negative,
    localSpecNegativePixels: localSpecNegative, localSubBadChannels: localSubBad, ambientFillBadChannels: ambientFillBad,
    badPixels: bad, badFraction: +badFraction.toFixed(6),
    frameSignedResidual: frameSigned.map((v) => (v === null ? null : +v.toExponential(3))),
    frameAbsResidual: frameAbs.map((v) => (v === null ? null : +v.toExponential(3))),
    ...(hasRgbLocalSplit ? { localSubFrameAbsResidual: localSubFrameAbs.map((v) => (v === null ? null : +v.toExponential(3))) } : {}),
    reasons
  };
}

/** Rows of the table without an engine writer: reported as PENDING evidence with their owner. */
export function missingEvidence() {
  return CONTRIBUTION_TABLE.filter((r) => r.form !== "rgb").map((r) => ({ path: r.path, status: "PENDING", owner: r.owner, gap: r.gap }));
}
