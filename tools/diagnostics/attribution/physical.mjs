// Physical attribution (D4 merged card, part A): split a T1 disagreement region into lighting components that
// both the engine and Cycles can produce, and name the owner whose component explains the region.
//
// 2026-12-11 upgrade:
// - Prefers exact single-frame pre-TAA deferred `engine.sunDirect` (`term_sun`) over post-TAA residual subtraction
//   `total - id - is - em - loc` whenever available.
// - Separates local-light specular (`term_local - term_local_diff`) into `specular-other` so it aligns with Cycles
//   `(GlossDir+GlossInd)*GlossCol - C2.GlossDir*C2.GlossCol`.
// - Separates `local-direct` (`direct/local`) from `gi/diffuse` whenever `truth.localOnly` is supplied OR local-light
//   direct radiance dominates indirect diffuse inside a `diffuse-other` error region, eliminating the bug where point /
//   spot / rect light mismatches were misattributed to `gi/diffuse`.
import { luminance } from "../detectors/numeric.mjs";

export const COMPONENTS = ["sun-direct", "local-direct", "diffuse-other", "specular-other", "emission"];

const lumAt = (a, i) => (a ? luminance(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]) : 0);

/** Per-pixel component luminance planes for engine and truth. Inputs are 3-float-per-pixel arrays (or null). */
export function componentPlanes({ n, engine, truth }) {
  const E = Object.fromEntries(COMPONENTS.map((c) => [c, new Float32Array(n)]));
  const T = Object.fromEntries(COMPONENTS.map((c) => [c, new Float32Array(n)]));
  const E_giDiff = new Float32Array(n);
  const E_locDiff = new Float32Array(n);
  const hasTruthLocal = !!(truth.localOnly || truth.localDiffuse);
  for (let i = 0; i < n; i++) {
    const tot = lumAt(engine.total, i), id = lumAt(engine.indirectDiffuse, i), is = lumAt(engine.indirectSpecular, i);
    const em = lumAt(engine.emissive, i), loc = lumAt(engine.localDirect, i);
    const locDiff = engine.localDiffuse ? lumAt(engine.localDiffuse, i) : loc;
    const locSpec = engine.localDiffuse ? Math.max(0, loc - locDiff) : 0;
    const sun = engine.sunDirect ? lumAt(engine.sunDirect, i) : tot - id - is - em - loc;

    E["sun-direct"][i] = sun;
    E_giDiff[i] = id;
    E_locDiff[i] = locDiff;
    if (hasTruthLocal) {
      E["local-direct"][i] = locDiff;
      E["diffuse-other"][i] = id;
    } else {
      E["local-direct"][i] = 0;
      E["diffuse-other"][i] = id + locDiff;
    }
    E["specular-other"][i] = is + locSpec;
    E.emission[i] = em;

    const c2 = lumAt(truth.sunOnly, i);
    const tLocDiff = truth.localDiffuse ? lumAt(truth.localDiffuse, i) : lumAt(truth.localOnly, i);
    T["sun-direct"][i] = c2;
    if (hasTruthLocal) {
      T["local-direct"][i] = tLocDiff;
      T["diffuse-other"][i] = lumAt(truth.diffuse, i) - lumAt(truth.sunOnlyDiffuse, i) - tLocDiff;
    } else {
      T["local-direct"][i] = 0;
      T["diffuse-other"][i] = lumAt(truth.diffuse, i) - lumAt(truth.sunOnlyDiffuse, i);
    }
    T["specular-other"][i] = lumAt(truth.glossy, i) - lumAt(truth.sunOnlyGlossy, i);
    T.emission[i] = lumAt(truth.emit, i);
  }
  return { E, T, E_giDiff, E_locDiff, hasTruthLocal };
}

/**
 * Attribute one region (pixel mask restricted to bbox). `extras` optionally carries per-pixel engine `sssr`
 * (3 floats), `ao` (1 float) and truth `contactAo` (1 float) to refine specular and diffuse owners.
 */
export function attributeRegion({ width, planes, bbox, mask, share = 0.5, extras = {} }) {
  const [x0, y0, x1, y1] = bbox;
  const activeComponents = planes.hasTruthLocal ? COMPONENTS : COMPONENTS.filter((c) => c !== "local-direct");
  const delta = Object.fromEntries(activeComponents.map((c) => [c, 0]));
  let px = 0, sssrLum = 0, specLum = 0, ao = 0, cao = 0, aoPx = 0, giDiffLum = 0, locDiffLum = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask[i]) continue;
      px++;
      for (const c of activeComponents) delta[c] += planes.E[c][i] - planes.T[c][i];
      if (planes.E_giDiff) giDiffLum += planes.E_giDiff[i];
      if (planes.E_locDiff) locDiffLum += planes.E_locDiff[i];
      if (extras.sssr) sssrLum += lumAt(extras.sssr, i);
      specLum += planes.E["specular-other"][i];
      if (extras.ao && extras.contactAo) { ao += extras.ao[i]; cao += extras.contactAo[i]; aoPx++; }
    }
  }
  if (!px) return { owner: "unattributed", px: 0 };
  for (const c of activeComponents) delta[c] /= px;
  const total = activeComponents.reduce((s, c) => s + delta[c], 0);
  const sign = Math.sign(total) || -1;
  const aligned = activeComponents.map((c) => [c, delta[c] * sign]).filter(([, v]) => v > 0);
  const alignedSum = aligned.reduce((s, [, v]) => s + v, 0);
  aligned.sort((a, b) => b[1] - a[1]);
  const [top, topV] = aligned[0] ?? [null, 0];
  const topShare = alignedSum > 0 ? topV / alignedSum : 0;
  let owner = "upstream/mixed";
  if (top && topShare >= share) {
    if (top === "sun-direct") owner = "direct/sun";
    else if (top === "local-direct") owner = "direct/local";
    else if (top === "emission") owner = "material/emission";
    else if (top === "specular-other") owner = extras.sssr ? (sssrLum < 0.1 * Math.max(specLum, 1e-9) ? "reflections/fallback" : "reflections/sssr") : "reflections/specular";
    else {
      // Without a separate Cycles local-light render, distinguish local-light hotspots from GI diffuse when engine
      // localDirect carries >= 65 % of the region's non-sun diffuse radiance (and non-trivial energy).
      const meanLoc = locDiffLum / px, meanGi = giDiffLum / px;
      if (!planes.hasTruthLocal && meanLoc > 0.01 && meanLoc >= 1.85 * Math.max(meanGi, 1e-6)) owner = "direct/local";
      else owner = "gi/diffuse";
    }
    if (owner === "gi/diffuse" && sign < 0 && aoPx > 0 && cao / aoPx - ao / aoPx > 0.25) owner = "ao/over-occlusion";
  }
  const r = (v) => Math.round(v * 1e5) / 1e5;
  return {
    owner,
    px,
    sign: sign > 0 ? "over" : "under",
    share: Math.round(topShare * 1000) / 1000,
    deltaMeanLum: Object.fromEntries(activeComponents.map((c) => [c, r(delta[c])])),
    ...(aoPx ? { aoMean: r(ao / aoPx), contactAoMean: r(cao / aoPx) } : {})
  };
}

/** Attribute every finding (bbox + detector mask) and build an owner histogram weighted by area. */
export function attributePhysical({ width, height, engine, truth, findings, masks, extras }) {
  const planes = componentPlanes({ n: width * height, engine, truth });
  const owners = {};
  for (const f of findings) {
    const mask = masks[f.kind];
    if (!mask) continue;
    f.attribution = f.kind === "blockiness"
      ? attributeBlockStructure({ width, planes, bbox: f.bbox, mask, tile: f.detail?.tile ?? 32, extras })
      : attributeRegion({ width, planes, bbox: f.bbox, mask, extras });
    owners[f.attribution.owner] = (owners[f.attribution.owner] ?? 0) + (f.attribution.px ?? 0);
  }
  const top = Object.entries(owners).sort((a, b) => b[1] - a[1])[0];
  return { owners, mainOwner: top?.[0] ?? null, planes };
}

/**
 * Block structure is not an energy error, so blockiness findings are attributed by which ENGINE component
 * carries the periodic block boundaries: tile blockiness of each component plane, highest ratio wins.
 */
export function attributeBlockStructure({ width, planes, bbox, mask, tile = 32, extras = {} }) {
  const [x0, y0, x1, y1] = bbox;
  const ratios = {};
  const candidates = planes.hasTruthLocal
    ? ["sun-direct", "local-direct", "diffuse-other", "specular-other"]
    : ["sun-direct", "diffuse-other", "specular-other"];
  for (const c of candidates) {
    const P = planes.E[c];
    let best = 1;
    for (let ty = y0; ty + tile - 1 <= y1; ty += tile) {
      for (let tx = x0; tx + tile - 1 <= x1; tx += tile) {
        let s = 0, m = 0;
        for (let y = ty; y < ty + tile; y++) for (let x = tx; x < tx + tile; x++) { const i = y * width + x; if (mask[i]) { s += Math.max(0, P[i]); m++; } }
        const scale = m && s > 0 ? m / s : 0;
        if (!scale) continue;
        const L = new Float32Array(P.length);
        for (let y = ty; y < ty + tile; y++) for (let x = tx; x < tx + tile; x++) { const i = y * width + x; const v = Math.max(0, P[i]) * scale * 0.18; L[i] = v / (1 + v); }
        best = Math.max(best, blockRatio(L, width, tx, ty, tile, mask));
      }
    }
    ratios[c] = Math.round(best * 1000) / 1000;
  }
  const top = Object.entries(ratios).sort((a, b) => b[1] - a[1])[0];
  let px = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px += mask[y * width + x] ? 1 : 0;
  let owner = "upstream/mixed";
  if (top && top[1] > 1.5) {
    if (top[0] === "sun-direct") owner = "direct/sun";
    else if (top[0] === "local-direct") owner = "direct/local";
    else if (top[0] === "diffuse-other") owner = "gi/diffuse";
    else if (extras.sssr) {
      let sssr = 0, spec = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * width + x; if (mask[i]) { sssr += lumAt(extras.sssr, i); spec += planes.E["specular-other"][i]; } }
      owner = sssr < 0.1 * Math.max(spec, 1e-9) ? "reflections/fallback" : "reflections/sssr";
    } else owner = "reflections/specular";
  }
  return { owner, px, blockRatioByComponent: ratios };
}

function blockRatio(L, width, tx, ty, tile, mask) {
  let best = 1;
  for (const p of [2, 4, 8]) {
    const on = [], off = [];
    for (let y = ty; y < ty + tile; y++) {
      for (let x = tx; x + 1 < tx + tile; x++) {
        const i = y * width + x;
        if (!mask[i] || !mask[i + 1]) continue;
        (((x - tx + 1) % p === 0) ? on : off).push(Math.abs(L[i + 1] - L[i]));
      }
    }
    if (on.length < 16 || off.length < 16) continue;
    on.sort((a, b) => a - b); off.sort((a, b) => a - b);
    best = Math.max(best, (on[on.length >> 1] + 1e-4) / (off[off.length >> 1] + 1e-4));
  }
  return best;
}
