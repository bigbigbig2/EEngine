// L3 sun-shadow attribution (render diagnostics v3, D2).
// Input: the engine's sun_shadow product, the sun_shadow_probe decomposition, and the T0 truth. Each pixel
// where the engine disagrees with the truth is assigned to the FIRST stage of the production chain that is
// already wrong. Stage order mirrors vsm_sample_directional -> vsm_sample_query -> Bend SSS min.

/** Mirrors SUN_SHADOW_PROBE_FLAGS in engine/src/shaders/opaque_deferred_lighting.ts (checked by contract test). */
export const PROBE_FLAGS = Object.freeze({
  statusMask: 0xf, levelShift: 4, levelMask: 0xff, mipShift: 12, mipMask: 0xf, selectedShift: 16, selectedMask: 0xff,
  receivesShadow: 1 << 24, vsmActive: 1 << 25, evaluated: 1 << 26, transitionBlend: 1 << 27,
  statusNotQueried: 7, selectedInvalid: 0xff
});
/** VSM_QUERY_* in engine/src/shaders/vsm/vsm_sampling.ts. */
export const VSM_STATUS = Object.freeze(["fine", "coarse", "missing", "stale", "dirty", "outside", "empty", "not-queried"]);

export const OWNERS = Object.freeze([
  "vsm/page-not-ready",
  "vsm/coarse-fallback",
  "vsm/level-fallback",
  "vsm/empty-page",
  "vsm/outside-clipmap",
  "vsm/filter",
  "vsm/depth-content",
  "bend-sss",
  "not-receiver",
  "unexplained"
]);
const OWNER_INDEX = Object.fromEntries(OWNERS.map((o, i) => [o, i]));

/** Decode the uint32x4 probe words into planar arrays. */
export function decodeProbe(words, width, height) {
  const n = width * height;
  if (words.length !== n * 4) throw new Error(`probe: expected ${n * 4} words, got ${words.length}`);
  const f = new Float32Array(words.buffer, words.byteOffset, words.length);
  const filtered = new Float32Array(n), unfiltered = new Float32Array(n), bend = new Float32Array(n);
  const status = new Uint8Array(n), level = new Uint8Array(n), mip = new Uint8Array(n), selected = new Uint8Array(n), flags = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    filtered[i] = f[i * 4];
    unfiltered[i] = f[i * 4 + 1];
    bend[i] = f[i * 4 + 2];
    const w = words[i * 4 + 3];
    flags[i] = w;
    status[i] = w & PROBE_FLAGS.statusMask;
    level[i] = (w >>> PROBE_FLAGS.levelShift) & PROBE_FLAGS.levelMask;
    mip[i] = (w >>> PROBE_FLAGS.mipShift) & PROBE_FLAGS.mipMask;
    selected[i] = (w >>> PROBE_FLAGS.selectedShift) & PROBE_FLAGS.selectedMask;
  }
  return { width, height, filtered, unfiltered, bend, status, level, mip, selected, flags };
}

/**
 * Faithfulness gate: min(filtered, bend) must reproduce the production product on evaluated receivers.
 * Fails on stale inputs, aliased transient memory or WGSL drift; attribution is INVALID when it fails.
 */
export function recompositionGate(probe, engine, evalMask, { tolerance = 1.5 / 255, minFraction = 0.99 } = {}) {
  let n = 0, ok = 0, maxErr = 0;
  for (let i = 0; i < engine.length; i++) {
    if (!evalMask[i] || !(probe.flags[i] & PROBE_FLAGS.evaluated)) continue;
    const recomposed = Math.min(Math.max(0, Math.min(1, probe.filtered[i])), probe.bend[i]);
    const err = Math.abs(recomposed - engine[i]);
    n++;
    if (err <= tolerance) ok++;
    if (err > maxErr) maxErr = err;
  }
  const fraction = n ? ok / n : 0;
  return { samples: n, matchFraction: round(fraction, 5), maxError: round(maxErr, 4), pass: n > 0 && fraction >= minFraction };
}

/** Owner of one disagreeing pixel. `wantLit` = truth binary. */
export function classifyPixel(i, probe, wantLit, threshold = 0.5) {
  const fl = probe.flags[i];
  if (!(fl & PROBE_FLAGS.receivesShadow)) return "not-receiver";
  const s = probe.status[i];
  if (s === 2 || s === 3 || s === 4) return "vsm/page-not-ready";
  if (s === 5) return "vsm/outside-clipmap";
  if (s === 6) return wantLit ? "unexplained" : "vsm/empty-page";
  if (s === 1) return "vsm/coarse-fallback";
  if (s === 0) {
    const sel = probe.selected[i];
    const filteredOk = (probe.filtered[i] >= threshold) === wantLit;
    const unfilteredOk = (probe.unfiltered[i] >= threshold) === wantLit;
    if (sel !== PROBE_FLAGS.selectedInvalid && probe.level[i] > sel && !filteredOk) return "vsm/level-fallback";
    if (!filteredOk && unfilteredOk) return "vsm/filter";
    if (!filteredOk) return "vsm/depth-content";
    if ((Math.min(probe.filtered[i], probe.bend[i]) >= threshold) !== wantLit) return "bend-sss";
  }
  return "unexplained";
}

/**
 * Attribute every disagreeing evaluated pixel. Returns a per-pixel owner map (index into OWNERS, 255 = none),
 * a pose-level owner histogram and a per-finding histogram for each bbox.
 */
export function attributeSunShadow({ surface, truth, engine, probe, findings = [], threshold = 0.5 }) {
  const n = engine.length;
  const owner = new Uint8Array(n).fill(255);
  const hist = new Array(OWNERS.length).fill(0);
  // missing = truth shadowed, engine lit (under-shadowing / peter-panning); extra = truth lit, engine shadowed.
  const missing = new Array(OWNERS.length).fill(0);
  const statusHist = new Array(8).fill(0);
  let disagree = 0;
  for (let i = 0; i < n; i++) {
    if (!surface.evalMask[i]) continue;
    statusHist[probe.status[i]]++;
    const wantLit = truth[i] >= threshold;
    if ((engine[i] >= threshold) === wantLit) continue;
    disagree++;
    const o = OWNER_INDEX[classifyPixel(i, probe, wantLit, threshold)];
    owner[i] = o;
    hist[o]++;
    if (!wantLit) missing[o]++;
  }
  const summarize = (h, total) => {
    const entries = OWNERS.map((name, k) => [name, h[k]]).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
    return { total, dominant: entries[0]?.[0] ?? null, dominantShare: total ? round(entries[0][1] / total, 3) : 0, owners: Object.fromEntries(entries) };
  };
  const perFinding = findings.map((f) => {
    const [x0, y0, x1, y1] = f.bbox;
    const h = new Array(OWNERS.length).fill(0);
    let total = 0;
    for (let y = Math.max(0, y0); y <= Math.min(surface.height - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(surface.width - 1, x1); x++) {
        const o = owner[y * surface.width + x];
        if (o !== 255) { h[o]++; total++; }
      }
    }
    return summarize(h, total);
  });
  const evaluated = statusHist.reduce((a, b) => a + b, 0);
  return {
    pose: summarize(hist, disagree),
    direction: Object.fromEntries(OWNERS.map((name, k) => [name, hist[k]]).filter(([, c]) => c > 0).map(([name, c]) => [name, { missingShadowPx: missing[OWNER_INDEX[name]], extraShadowPx: c - missing[OWNER_INDEX[name]] }])),
    perFinding,
    vsmStatus: Object.fromEntries(VSM_STATUS.map((s, k) => [s, evaluated ? round(statusHist[k] / evaluated, 5) : 0])),
    ownerMap: owner
  };
}

/**
 * Counterfactual agreement: pixels attributed to `owners` in `base` that the counterfactual capture (same pose,
 * one cause removed) renders correctly. High agreement = the attribution named the real cause.
 */
export function counterfactualAgreement({ base, cfEngine, truth, evalMask, owners, threshold = 0.5 }) {
  const ids = new Set(owners.map((o) => OWNER_INDEX[o]));
  let attributed = 0, fixed = 0;
  for (let i = 0; i < truth.length; i++) {
    if (!evalMask[i] || !ids.has(base.ownerMap[i])) continue;
    attributed++;
    if ((cfEngine[i] >= threshold) === (truth[i] >= threshold)) fixed++;
  }
  return { owners, attributedPx: attributed, fixedPx: fixed, agreement: attributed ? round(fixed / attributed, 4) : null };
}

function round(v, d = 3) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
