// Physical attribution (D4 merged card, part A): split a T1 disagreement region into lighting components that
// both the engine and Cycles can produce, and name the owner whose component explains the region.
//
// Component mapping (engine AOV  <->  Cycles passes; C2 = sun-only, world-off, emission-off, 0-bounce render):
//   sun-direct     total - indirect_diffuse - indirect_specular - emissive - local_direct   <->  C2.Combined
//   diffuse-other  indirect_diffuse + local_direct                <->  (DiffDir+DiffInd)*DiffCol - C2.DiffDir*C2.DiffCol
//   specular-other indirect_specular                              <->  (GlossDir+GlossInd)*GlossCol - C2.GlossDir*C2.GlossCol
//   emission       emissive                                       <->  Emit
// Sky light is "direct" in Cycles but "indirect" (IBL/GI) in the engine; subtracting the sun-only render puts
// sky, bounce, emissive-lit and local-light lighting on the same side in both. The owner is the component whose
// signed delta carries >= `share` of the region's total delta; otherwise `upstream/mixed`.
import { luminance } from "../detectors/numeric.mjs";

export const COMPONENTS = ["sun-direct", "diffuse-other", "specular-other", "emission"];

const lumAt = (a, i) => (a ? luminance(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]) : 0);

/** Per-pixel component luminance planes for engine and truth. Inputs are 3-float-per-pixel arrays (or null). */
export function componentPlanes({ n, engine, truth }) {
  const E = Object.fromEntries(COMPONENTS.map((c) => [c, new Float32Array(n)]));
  const T = Object.fromEntries(COMPONENTS.map((c) => [c, new Float32Array(n)]));
  for (let i = 0; i < n; i++) {
    const tot = lumAt(engine.total, i), id = lumAt(engine.indirectDiffuse, i), is = lumAt(engine.indirectSpecular, i);
    const em = lumAt(engine.emissive, i), loc = lumAt(engine.localDirect, i);
    E["sun-direct"][i] = tot - id - is - em - loc;
    E["diffuse-other"][i] = id + loc;
    E["specular-other"][i] = is;
    E.emission[i] = em;
    const c2 = lumAt(truth.sunOnly, i);
    T["sun-direct"][i] = c2;
    T["diffuse-other"][i] = lumAt(truth.diffuse, i) - lumAt(truth.sunOnlyDiffuse, i);
    T["specular-other"][i] = lumAt(truth.glossy, i) - lumAt(truth.sunOnlyGlossy, i);
    T.emission[i] = lumAt(truth.emit, i);
  }
  return { E, T };
}

/**
 * Attribute one region (pixel mask restricted to bbox). `extras` optionally carries per-pixel engine `sssr`
 * (3 floats), `ao` (1 float) and truth `contactAo` (1 float) to refine specular and diffuse owners.
 */
export function attributeRegion({ width, planes, bbox, mask, share = 0.5, extras = {} }) {
  const [x0, y0, x1, y1] = bbox;
  const delta = Object.fromEntries(COMPONENTS.map((c) => [c, 0]));
  let px = 0, sssrLum = 0, specLum = 0, ao = 0, cao = 0, aoPx = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask[i]) continue;
      px++;
      for (const c of COMPONENTS) delta[c] += planes.E[c][i] - planes.T[c][i];
      if (extras.sssr) sssrLum += lumAt(extras.sssr, i);
      specLum += planes.E["specular-other"][i];
      if (extras.ao && extras.contactAo) { ao += extras.ao[i]; cao += extras.contactAo[i]; aoPx++; }
    }
  }
  if (!px) return { owner: "unattributed", px: 0 };
  for (const c of COMPONENTS) delta[c] /= px;
  const total = COMPONENTS.reduce((s, c) => s + delta[c], 0);
  const sign = Math.sign(total) || -1;
  const aligned = COMPONENTS.map((c) => [c, delta[c] * sign]).filter(([, v]) => v > 0);
  const alignedSum = aligned.reduce((s, [, v]) => s + v, 0);
  aligned.sort((a, b) => b[1] - a[1]);
  const [top, topV] = aligned[0] ?? [null, 0];
  const topShare = alignedSum > 0 ? topV / alignedSum : 0;
  let owner = "upstream/mixed";
  if (top && topShare >= share) {
    if (top === "sun-direct") owner = "direct/sun";
    else if (top === "emission") owner = "material/emission";
    else if (top === "specular-other") owner = extras.sssr ? (sssrLum < 0.1 * Math.max(specLum, 1e-9) ? "reflections/fallback" : "reflections/sssr") : "reflections/specular";
    else owner = "gi/diffuse";
    if (owner === "gi/diffuse" && sign < 0 && aoPx > 0 && cao / aoPx - ao / aoPx > 0.25) owner = "ao/over-occlusion";
  }
  const r = (v) => Math.round(v * 1e5) / 1e5;
  return {
    owner,
    px,
    sign: sign > 0 ? "over" : "under",
    share: Math.round(topShare * 1000) / 1000,
    deltaMeanLum: Object.fromEntries(COMPONENTS.map((c) => [c, r(delta[c])])),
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
  for (const c of ["sun-direct", "diffuse-other", "specular-other"]) {
    const P = planes.E[c];
    let best = 1, k = 0;
    for (let ty = y0; ty + tile - 1 <= y1; ty += tile) {
      for (let tx = x0; tx + tile - 1 <= x1; tx += tile) {
        // Normalise the component to the tile mean so dim components are not penalised.
        let s = 0, m = 0;
        for (let y = ty; y < ty + tile; y++) for (let x = tx; x < tx + tile; x++) { const i = y * width + x; if (mask[i]) { s += Math.max(0, P[i]); m++; } }
        const scale = m && s > 0 ? m / s : 0;
        if (!scale) continue;
        const L = new Float32Array(P.length);
        for (let y = ty; y < ty + tile; y++) for (let x = tx; x < tx + tile; x++) { const i = y * width + x; const v = Math.max(0, P[i]) * scale * 0.18; L[i] = v / (1 + v); }
        best = Math.max(best, blockRatio(L, width, tx, ty, tile, mask));
        k++;
      }
    }
    ratios[c] = Math.round(best * 1000) / 1000;
  }
  const top = Object.entries(ratios).sort((a, b) => b[1] - a[1])[0];
  let px = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px += mask[y * width + x] ? 1 : 0;
  let owner = "upstream/mixed";
  if (top && top[1] > 1.5) {
    if (top[0] === "specular-other") {
      let s = 0, sp = 0;
      if (extras.sssr) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * width + x; if (mask[i]) { s += lumAt(extras.sssr, i); sp += planes.E["specular-other"][i]; } }
      owner = extras.sssr ? (s < 0.1 * Math.max(sp, 1e-9) ? "reflections/fallback" : "reflections/sssr") : "reflections/specular";
    } else owner = top[0] === "sun-direct" ? "direct/sun" : "gi/diffuse";
  }
  return { owner, px, componentBlockRatio: ratios };
}

function blockRatio(L, width, x0, y0, tile, mask) {
  let best = 1;
  for (const P of [2, 4, 8]) {
    for (const axis of [0, 1]) {
      const sum = new Float64Array(P), cnt = new Float64Array(P);
      for (let y = y0; y < y0 + tile - (axis ? 1 : 0); y++) for (let x = x0; x < x0 + tile - (axis ? 0 : 1); x++) {
        const i = y * width + x, j = axis ? i + width : i + 1;
        if (!mask[i] || !mask[j]) continue;
        const ph = ((axis ? y : x) + 1) % P;
        sum[ph] += Math.abs(L[j] - L[i]); cnt[ph]++;
      }
      let mx = 0, tot = 0, k = 0, step = 0;
      for (let p = 0; p < P; p++) if (cnt[p]) { const m = sum[p] / cnt[p]; tot += m; k++; if (m > mx) mx = m; }
      step = mx;
      if (k === P && tot > 0 && step > 0.006) best = Math.max(best, mx / (tot / k));
    }
  }
  return best;
}
