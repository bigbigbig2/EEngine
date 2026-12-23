// Temporal detectors (render diagnostics v3, D3). The truth for a moving frame is the SAME pose and sim time,
// rendered until converged (frozen settle). All comparisons happen in a display-referred space so that dark
// noise does not dominate: per-channel x/(1+x) after an exposure that maps the reference median to 0.18.
import { connectedComponents, distanceTransform, percentile } from "../lib/raster.mjs";
import { luminance } from "./numeric.mjs";
export { applySyntheticUnsharpHalo, measureSlantedEdgeIso12233 } from "../../../engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs";

export const TEMPORAL_DEFAULTS = Object.freeze({
  lumaThreshold: 0.35, // |log2| of tonemapped luminance ratio (~27 %)
  chromaThreshold: 0.06, // L1 distance of rgb chromaticity
  darkFloor: 0.03, // tonemapped luminance below which chroma is not judged
  lumaEps: 0.02,
  minArea: 24,
  maxFindings: 12,
  depthJump: 0.02, // relative camera-distance jump that marks a silhouette
  disoccMarginPx: 2,
  tile: 32
});

export function referenceExposure(hdr) {
  const lums = [];
  for (let i = 0; i < hdr.length / 3; i += 7) lums.push(luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]));
  lums.sort((a, b) => a - b);
  return 0.18 / Math.max(lums.length ? lums[lums.length >> 1] : 1, 1e-6);
}

/** Tonemap 3-channel linear HDR to display-referred [0,1) planes + luminance. */
export function displayPlanes(hdr, exposure) {
  const n = hdr.length / 3;
  const rgb = new Float32Array(n * 3), lum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const x = Math.max(0, hdr[i * 3 + c] * exposure);
      rgb[i * 3 + c] = Number.isFinite(x) ? x / (1 + x) : 1;
    }
    lum[i] = luminance(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);
  }
  return { rgb, lum };
}

/**
 * Disocclusion band (V2 physical reprojection fix):
 * When `prevDist` (and optional `currId`/`prevId`) are supplied, computes the TRUE physical disocclusion mask
 * by reprojecting `(x, y) -> (x - vx, y - vy)` into frame `t - 1` and checking depth + instance-ID agreement
 * across the 2x2 reprojected footprint:
 *   - Moving foreground rigid bodies match their own prior depth & ID -> band = 0 (kept in steady-motion zone!).
 *   - Newly uncovered background behind a fast occluder fails depth/ID match -> band = 1 across the entire wake!
 * Falls back to directional occluder crossing when only a single frame's depth is available.
 */
export function disocclusionBand(
  width,
  height,
  dist,
  velocity,
  {
    depthJump = TEMPORAL_DEFAULTS.depthJump,
    disoccMarginPx = TEMPORAL_DEFAULTS.disoccMarginPx,
    prevDist = null,
    currId = null,
    prevId = null,
    depthRelTol = 0.04,
    velocitySign = 1
  } = {}
) {
  const n = width * height;
  let vmax = 0;
  if (prevDist) {
    const raw = new Uint8Array(n);
    let anyRaw = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const vx = velocity ? velocity[i * 2] * velocitySign : 0;
        const vy = velocity ? velocity[i * 2 + 1] * velocitySign : 0;
        const v = Math.hypot(vx, vy);
        if (v > vmax) vmax = v;
        const px = x - vx;
        const py = y - vy;
        if (px < 0 || py < 0 || px > width - 1 || py > height - 1) {
          raw[i] = 1;
          anyRaw = true;
          continue;
        }
        const x0 = Math.floor(px);
        const y0 = Math.floor(py);
        const x1 = Math.min(width - 1, x0 + 1);
        const y1 = Math.min(height - 1, y0 + 1);
        const curD = dist[i];
        const hasId = Boolean(currId && prevId);
        const cid = hasId ? currId[i] : 0;
        let matched = false;
        const coords = [y0 * width + x0, y0 * width + x1, y1 * width + x0, y1 * width + x1];
        for (let k = 0; k < 4; k++) {
          const j = coords[k];
          if (hasId && prevId[j] !== cid) continue;
          const prvD = prevDist[j];
          const curSky = !(curD > 0 && curD < 1e4);
          const prvSky = !(prvD > 0 && prvD < 1e4);
          if (curSky && prvSky) {
            matched = true;
            break;
          }
          if (!curSky && !prvSky) {
            const tol = depthRelTol * Math.max(curD, prvD, 0.1);
            if (Math.abs(curD - prvD) <= tol) {
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          raw[i] = 1;
          anyRaw = true;
        }
      }
    }
    const physMargin = Math.min(1, Math.max(0, disoccMarginPx));
    let band = raw;
    if (anyRaw && physMargin > 0) {
      const dt = distanceTransform(raw, width, height);
      band = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (dt[i] <= physMargin) band[i] = 1;
      }
    }
    return { band, rawDisocclusion: raw, maxVelocityPx: Math.round(vmax * 10) / 10, mode: "physical-reprojection" };
  }

  // Single-frame fallback (no prevDist supplied): mark silhouette margin + directional occluder crossing.
  const edge = new Uint8Array(n);
  const jump = (a, b) => (a > 0) !== (b > 0) || (a > 0 && Math.abs(a - b) > depthJump * Math.min(a, b));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if ((x + 1 < width && jump(dist[i], dist[i + 1])) || (y + 1 < height && jump(dist[i], dist[i + width]))) edge[i] = 1;
    }
  }
  const d = distanceTransform(edge, width, height);
  const band = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const vx = velocity ? velocity[i * 2] * velocitySign : 0;
      const vy = velocity ? velocity[i * 2 + 1] * velocitySign : 0;
      const v = Math.hypot(vx, vy);
      if (v > vmax) vmax = v;
      if (d[i] <= disoccMarginPx) {
        band[i] = 1;
        continue;
      }
      if (v > 0.25) {
        const px = Math.round(x - vx);
        const py = Math.round(y - vy);
        if (px < 0 || py < 0 || px >= width || py >= height) {
          band[i] = 1;
        } else {
          const curD = dist[i];
          const srcD = dist[py * width + px];
          // Background pixel whose reprojected source sits on a closer occluder is disoccluded.
          if (srcD > 0 && (curD <= 0 || srcD < curD * (1 - depthJump))) {
            band[i] = 1;
          }
        }
      }
    }
  }
  return { band, maxVelocityPx: Math.round(vmax * 10) / 10, mode: "single-frame-fallback" };
}

/** Live vs settled error map (luma and chroma), components outside the disocclusion band. */
export function detectTemporalError({ width, height, live, settled, band = null, exposure = null }, options = {}) {
  const o = { ...TEMPORAL_DEFAULTS, ...options };
  const n = width * height;
  const exp = exposure ?? referenceExposure(settled);
  const L = displayPlanes(live, exp), S = displayPlanes(settled, exp);
  const dL = new Float32Array(n), dC = new Float32Array(n);
  const mask = new Uint8Array(n), bandErr = new Uint8Array(n);
  const lumaVals = [], chromaVals = [];
  let evalPx = 0, errPx = 0, bandPx = 0, bandErrPx = 0;
  for (let i = 0; i < n; i++) {
    const a = L.lum[i], b = S.lum[i];
    const dl = Math.abs(Math.log2((a + o.lumaEps) / (b + o.lumaEps)));
    let dc = 0;
    if (Math.max(a, b) >= o.darkFloor) {
      const sa = L.rgb[i * 3] + L.rgb[i * 3 + 1] + L.rgb[i * 3 + 2] + 1e-6;
      const sb = S.rgb[i * 3] + S.rgb[i * 3 + 1] + S.rgb[i * 3 + 2] + 1e-6;
      for (let c = 0; c < 3; c++) dc += Math.abs(L.rgb[i * 3 + c] / sa - S.rgb[i * 3 + c] / sb);
    }
    dL[i] = dl; dC[i] = dc;
    const bad = dl > o.lumaThreshold || dc > o.chromaThreshold;
    if (band && band[i]) {
      bandPx++;
      if (bad) { bandErr[i] = 1; bandErrPx++; }
      continue;
    }
    evalPx++;
    if (i % 3 === 0) { lumaVals.push(dl); chromaVals.push(dc); }
    if (bad) { mask[i] = 1; errPx++; }
  }
  const comps = connectedComponents(mask, width, height, { minArea: o.minArea, maxComponents: 64, weight: dC });
  const findings = comps.slice(0, o.maxFindings).map((c) => {
    let sl = 0, sc = 0, k = 0;
    const [x0, y0, x1, y1] = c.bbox;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * width + x; if (mask[i]) { sl += dL[i]; sc += dC[i]; k++; } }
    const meanL = k ? sl / k : 0, meanC = k ? sc / k : 0;
    return { kind: meanC / o.chromaThreshold >= meanL / o.lumaThreshold ? "temporal-smear" : "temporal-luma-lag", score: c.area, bbox: c.bbox, detail: { areaPx: c.area, meanLumaErr: round(meanL), meanChromaErr: round(meanC) } };
  });
  return {
    metrics: {
      evalPx,
      errAreaFraction: evalPx ? round(errPx / evalPx, 5) : null,
      maxComponentPx: comps[0]?.area ?? 0,
      smearMaxComponentPx: findings.filter((f) => f.kind === "temporal-smear").reduce((m, f) => Math.max(m, f.score), 0),
      lumaErrP99: lumaVals.length ? round(percentile(lumaVals, 99)) : null,
      chromaErrP99: chromaVals.length ? round(percentile(chromaVals, 99)) : null,
      disocclusionErrFraction: bandPx ? round(bandErrPx / bandPx, 5) : null
    },
    findings,
    maps: { mask, bandErr, dL, dC },
    exposure: exp
  };
}

function laplacianTiles(lum, width, height, tile, excludeMask = null, includeMask = null) {
  const tx = Math.ceil(width / tile), ty = Math.ceil(height / tile);
  const energy = new Float64Array(tx * ty), count = new Uint32Array(tx * ty), sum = new Float64Array(tx * ty);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      // V2 fix: skip pixels whose 5-tap stencil touches the excluded band instead of zeroing luminance
      // (zeroing injected artificial step edges along every mask boundary).
      if (
        excludeMask &&
        (excludeMask[i] || excludeMask[i - 1] || excludeMask[i + 1] || excludeMask[i - width] || excludeMask[i + width])
      ) {
        continue;
      }
      if (includeMask && !includeMask[i]) {
        continue;
      }
      const l = 4 * lum[i] - lum[i - 1] - lum[i + 1] - lum[i - width] - lum[i + width];
      const t = Math.floor(y / tile) * tx + Math.floor(x / tile);
      energy[t] += l * l;
      sum[t] += lum[i];
      count[t]++;
    }
  }
  // Contrast-normalised: divide by squared tile mean so a pure brightness change (e.g. GI lag) is not read as blur.
  for (let t = 0; t < energy.length; t++) if (count[t]) { const m = sum[t] / count[t]; energy[t] /= m * m + 1e-4; }
  return { energy, count, tx, ty };
}

/** Motion blur: per-tile linear RMS Laplacian gradient ratio of live relative to settled (1 = equally sharp, < 1 = blurrier). */
export function detectSharpness({ width, height, live, settled, band = null, includeMask = null, exposure = null }, options = {}) {
  const o = { ...TEMPORAL_DEFAULTS, minTileEnergy: 2e-3, minTilePixels: 16, ...options };
  const exp = exposure ?? referenceExposure(settled);
  const L = displayPlanes(live, exp).lum;
  const S = displayPlanes(settled, exp).lum;
  const a = laplacianTiles(L, width, height, o.tile, band, includeMask);
  const b = laplacianTiles(S, width, height, o.tile, band, includeMask);
  const ratios = [], tiles = [];
  for (let t = 0; t < a.energy.length; t++) {
    if (b.count[t] < o.minTilePixels) continue;
    const es = b.energy[t] / b.count[t];
    if (es < o.minTileEnergy) continue;
    // Linear RMS gradient ratio sqrt(<L_live^2> / <L_ref^2>) instead of squared energy ratio,
    // so a 10% linear edge contrast loss reads 0.90 rather than 0.81.
    const r = Math.sqrt(Math.max(0, (a.energy[t] / a.count[t]) / es));
    ratios.push(r);
    const x = t % a.tx, y = (t - x) / a.tx;
    tiles.push({ r, bbox: [x * o.tile, y * o.tile, Math.min(width, (x + 1) * o.tile) - 1, Math.min(height, (y + 1) * o.tile) - 1] });
  }
  tiles.sort((p, q) => p.r - q.r);
  return {
    metrics: {
      formula: "linear-sqrt-laplacian",
      tiles: ratios.length,
      sharpRatioP10: ratios.length ? round(percentile(ratios, 10)) : null,
      sharpRatioMedian: ratios.length ? round(percentile(ratios, 50)) : null
    },
    findings: tiles.slice(0, Math.min(o.maxFindings, 6)).map((t) => ({ kind: "motion-blur", score: round(t.r), bbox: t.bbox, detail: { sharpRatio: round(t.r) } }))
  };
}

/** Static flicker: per-pixel std of log2 tonemapped luminance over K frames of a converged, still camera. */
export function detectFlicker({ width, height, frames }, options = {}) {
  const o = { ...TEMPORAL_DEFAULTS, flickerThreshold: 0.15, ...options };
  if (frames.length < 3) throw new Error("flicker needs >= 3 frames");
  const exp = referenceExposure(frames[0]);
  const logs = frames.map((f) => displayPlanes(f, exp).lum.map((v) => Math.log2(v + o.lumaEps)));
  const n = width * height, k = frames.length;
  const sd = new Float32Array(n), mask = new Uint8Array(n);
  const vals = [];
  let bad = 0;
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = 0; j < k; j++) m += logs[j][i];
    m /= k;
    let v = 0;
    for (let j = 0; j < k; j++) v += (logs[j][i] - m) ** 2;
    sd[i] = Math.sqrt(v / (k - 1));
    if (i % 3 === 0) vals.push(sd[i]);
    if (sd[i] > o.flickerThreshold) { mask[i] = 1; bad++; }
  }
  const comps = connectedComponents(mask, width, height, { minArea: 4, weight: sd });
  return {
    metrics: { frames: k, flickerP99: round(percentile(vals, 99)), flickerFraction: round(bad / n, 5), flickerMaxComponentPx: comps[0]?.area ?? 0 },
    findings: comps.slice(0, o.maxFindings).map((c) => ({ kind: "flicker", score: c.area, bbox: c.bbox, detail: { areaPx: c.area, maxStd: round(c.maxWeight) } }))
  };
}

/** Convergence after a cut: error-area fraction at each checkpoint; frames until it falls below epsilon. */
export function convergenceCurve(checkpoints, settled, width, height, band = null, { epsilon = 0.002, ...options } = {}) {
  const exposure = referenceExposure(settled);
  const curve = checkpoints.map(({ frame, hdr }) => {
    const m = detectTemporalError({ width, height, live: hdr, settled, band, exposure }, options).metrics;
    return { frame, errAreaFraction: m.errAreaFraction, lumaErrP99: m.lumaErrP99 };
  });
  const hit = curve.find((c) => Number.isFinite(c.errAreaFraction) && c.errAreaFraction <= epsilon);
  return { metrics: { framesToConverge: hit ? hit.frame : -1, convergedWithin: curve[curve.length - 1]?.frame ?? 0, epsilon }, curve };
}

export function attributeTemporalRegion(mask, width, bbox, live, settled) {
  const [x0, y0, x1, y1] = bbox;
  if (![live.pre, settled.pre, live.post, settled.post].every(plane => plane?.length === mask.length * 3)) {
    return { owner: "unattributed", reason: "missing or mismatched reconstruction taps" };
  }
  const acc = { post: 0, pre: 0, diffuse: 0, specular: 0, local: 0, sun: 0, direct: 0, ref: 0, n: 0 };
  const lum = (p, i) => (p ? luminance(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) : 0);
  const hasSun = !!(live.sun && settled.sun);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask[i]) continue;
      acc.n++;
      acc.ref += lum(settled.post, i);
      acc.post += Math.abs(lum(live.post, i) - lum(settled.post, i));
      const pl = lum(live.pre, i), ps = lum(settled.pre, i);
      acc.pre += Math.abs(pl - ps);
      const parts = ["diffuse", "specular", "local"];
      let restL = pl, restS = ps;
      for (const k of parts) {
        const a = lum(live[k], i), b = lum(settled[k], i);
        acc[k] += Math.abs(a - b);
        restL -= a; restS -= b;
      }
      if (hasSun) {
        const sa = lum(live.sun, i), sb = lum(settled.sun, i);
        acc.sun += Math.abs(sa - sb);
        restL -= sa; restS -= sb;
      }
      acc.direct += Math.abs(restL - restS);
    }
  }
  if (!acc.n || !live.pre || !settled.pre) return { owner: "unattributed", reason: acc.n ? "no pre-TAA product" : "empty region" };
  const rel = (v) => round(v / Math.max(acc.ref, 1e-9), 4);
  const out = { px: acc.n, postDelta: rel(acc.post), preDelta: rel(acc.pre) };
  if (acc.pre === 0 && acc.post > 0) return { owner: "temporal/taa-history", firstObserved: "taa.output", candidateOnly: true, ...out };
  if (acc.pre === 0 || ["diffuse", "specular", "local"].some(key => !live[key] || !settled[key])) {
    return { owner: "unattributed", firstObserved: acc.pre ? "taa.input" : null, ...out };
  }
  const named = {
    "gi/diffuse-lag": acc.diffuse,
    "reflections/specular-lag": acc.specular,
    "local-lights-lag": acc.local,
    "sun-lag": acc.sun,
    unattributed: acc.direct
  };
  const total = Object.values(named).reduce((s, v) => s + v, 0);
  const shares = Object.fromEntries(Object.entries(named).map(([k, v]) => [k, total ? round(v / total, 3) : 0]));
  const [best, share] = Object.entries(shares).sort((a, b) => b[1] - a[1])[0];
  return { owner: share > 0.5 ? best : "upstream/mixed", firstObserved: "taa.input", candidateOnly: true, shares, ...out };
}

/**
 * Motion-compensated inter-frame shimmer / boiling detector for continuous dynamic & FSR3 sequences.
 * Reprojects each pixel (x, y) in frame t back to (x - vx, y - vy) in frame t-1 using pixel-space velocity,
 * rejects disocclusion bands and depth jumps (|d_t - d_{t-1}| / max(d_t, 0.1) > depthRelTol), and measures:
 *   - shimmerLog2Rms: RMS of reprojected frame-to-frame log2 display luminance delta;
 *   - shimmerP99Log2: 99th-percentile reprojected log2 luminance jump;
 *   - signFlipRate: fraction of consecutive 3-frame tracks where (L_t - L_{t-1})*(L_{t-1} - L_{t-2}) < 0
 *                   above `flipDeadbandLog2` (separates high-frequency temporal oscillation/fizzle from smooth lighting change);
 *   - hotspotPx / hotspotMaxComponentPx: connected spatial regions whose temporal shimmer RMS exceeds `hotspotThresholdLog2`.
 *
 * Input `frames`: Array<{ hdr: Float32Array(N*3), velocity?: Float32Array(N*2), dist?: Float32Array(N) }> (>= 3 frames).
 */
class Float32GrowList {
  constructor(initialCap = 65536) {
    this.data = new Float32Array(initialCap);
    this.length = 0;
  }
  push(v) {
    if (this.length >= this.data.length) {
      const next = new Float32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
  percentile(p) {
    if (this.length === 0) return null;
    const view = this.data.subarray(0, this.length);
    view.sort();
    const rank = Math.min(this.length - 1, Math.max(0, Math.ceil((p / 100) * this.length) - 1));
    return view[rank];
  }
}

export function createMotionShimmerAccumulator({ width, height }, options = {}) {
  const o = {
    ...TEMPORAL_DEFAULTS,
    depthRelTol: 0.06,
    flipDeadbandLog2: 0.06,
    hotspotThresholdLog2: 0.2,
    minComponentPx: 16,
    velocitySign: 1, // +1 when velocity = currentPx - prevPx (prevPx = currentPx - velocity)
    ...options
  };
  const n = width * height;
  let exposure = options.exposure ?? null;
  const sampleBilinear = (plane, fx, fy) => {
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    if (x0 < 0 || y0 < 0 || x0 + 1 >= width || y0 + 1 >= height) return NaN;
    const wx = fx - x0, wy = fy - y0;
    const i00 = y0 * width + x0, i10 = i00 + 1, i01 = i00 + width, i11 = i01 + 1;
    return (
      plane[i00] * (1 - wx) * (1 - wy) +
      plane[i10] * wx * (1 - wy) +
      plane[i01] * (1 - wx) * wy +
      plane[i11] * wx * wy
    );
  };
  const sampleCatmullRom = (plane, fx, fy) => {
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    if (x0 < 1 || y0 < 1 || x0 + 2 >= width || y0 + 2 >= height) return sampleBilinear(plane, fx, fy);
    const tx = fx - x0;
    const tx2 = tx * tx;
    const tx3 = tx2 * tx;
    const wx0 = -0.5 * tx + tx2 - 0.5 * tx3;
    const wx1 = 1.0 - 2.5 * tx2 + 1.5 * tx3;
    const wx2 = 0.5 * tx + 2.0 * tx2 - 1.5 * tx3;
    const wx3 = -0.5 * tx2 + 0.5 * tx3;
    const ty = fy - y0;
    const ty2 = ty * ty;
    const ty3 = ty2 * ty;
    const wy0 = -0.5 * ty + ty2 - 0.5 * ty3;
    const wy1 = 1.0 - 2.5 * ty2 + 1.5 * ty3;
    const wy2 = 0.5 * ty + 2.0 * ty2 - 1.5 * ty3;
    const wy3 = -0.5 * ty2 + 0.5 * ty3;
    const r0 = (y0 - 1) * width + x0;
    const r1 = y0 * width + x0;
    const r2 = (y0 + 1) * width + x0;
    const r3 = (y0 + 2) * width + x0;
    const v10 = plane[r1], v11 = plane[r1 + 1];
    const v20 = plane[r2], v21 = plane[r2 + 1];
    let cmin = v10 < v11 ? v10 : v11;
    let cmax = v10 > v11 ? v10 : v11;
    if (v20 < cmin) cmin = v20; else if (v20 > cmax) cmax = v20;
    if (v21 < cmin) cmin = v21; else if (v21 > cmax) cmax = v21;
    const s0 = plane[r0 - 1] * wx0 + plane[r0] * wx1 + plane[r0 + 1] * wx2 + plane[r0 + 2] * wx3;
    const s1 = plane[r1 - 1] * wx0 + v10 * wx1 + v11 * wx2 + plane[r1 + 2] * wx3;
    const s2 = plane[r2 - 1] * wx0 + v20 * wx1 + v21 * wx2 + plane[r2 + 2] * wx3;
    const s3 = plane[r3 - 1] * wx0 + plane[r3] * wx1 + plane[r3 + 1] * wx2 + plane[r3 + 2] * wx3;
    const acc = s0 * wy0 + s1 * wy1 + s2 * wy2 + s3 * wy3;
    const clamped = acc < cmin ? cmin : acc > cmax ? cmax : acc;
    return clamped > 0 ? clamped : 0;
  };

  const sumSq = new Float32Array(n);
  const countValid = new Uint16Array(n);
  const prevDelta = new Float32Array(n).fill(NaN);
  const nextDelta = new Float32Array(n);
  let totalPairs = 0, totalSq = 0, flipOpportunities = 0, flipCount = 0;
  const allAbsDeltas = new Float32GrowList(Math.min(1 << 20, Math.max(65536, Math.ceil(n / 5))));
  const allAbsLumDeltas = new Float32GrowList(Math.min(1 << 20, Math.max(65536, Math.ceil(n / 5))));
  const movingAbsLumDeltas = new Float32GrowList(Math.min(1 << 19, Math.max(32768, Math.ceil(n / 10))));
  let movingPairs = 0;
  let frameCount = 0;
  let prevLum = null, prevDist = null, prevId = null;

  return {
    push(cur) {
      const t = frameCount;
      if (cur.hdr?.length !== n * 3 || cur.velocity?.length !== n * 2 || cur.dist?.length !== n ||
          (cur.velocityValid && cur.velocityValid.length !== n) || (cur.instanceId && cur.instanceId.length !== n) ||
          (cur.frame !== undefined && cur.frame !== t)) throw new Error("invalid temporal support at frame " + t);
      if (exposure === null) exposure = referenceExposure(cur.hdr);
      const curLum = displayPlanes(cur.hdr, exposure).lum;
      if (t > 0) {
        if (cur.cut) {
          prevDelta.fill(NaN);
        } else {
          const band =
            cur.dist && cur.velocity
              ? disocclusionBand(width, height, cur.dist, cur.velocity, {
                  ...o,
                  prevDist,
                  currId: cur.instanceId ?? null,
                  prevId
                }).band
              : null;
          nextDelta.fill(NaN);
          const vel = cur.velocity;
          for (let y = 1; y < height - 1; y++) {
            for (let x = 1; x < width - 1; x++) {
              const i = y * width + x;
              if (band && band[i]) continue;
              if (cur.velocityValid && cur.velocityValid[i] !== 1) continue;
              if (cur.dist && !(cur.dist[i] > 0 && cur.dist[i] < 1e4)) continue;
              const vx = vel ? vel[i * 2] * o.velocitySign : 0;
              const vy = vel ? vel[i * 2 + 1] * o.velocitySign : 0;
              const px = x - vx, py = y - vy;
              if (px < 1 || py < 1 || px >= width - 2 || py >= height - 2) continue;
              if (cur.dist && prevDist) {
                const pd = sampleBilinear(prevDist, px, py);
                if (!Number.isFinite(pd) || pd <= 0 || pd >= 1e4) continue;
                if (Math.abs(cur.dist[i] - pd) / Math.max(cur.dist[i], 0.1) > o.depthRelTol) continue;
              }
              const pLum = sampleCatmullRom(prevLum, px, py);
              if (!Number.isFinite(pLum)) continue;
              const absLumDelta = Math.abs(curLum[i] - pLum);
              const dLog = Math.log2(curLum[i] + o.lumaEps) - Math.log2(pLum + o.lumaEps);
              nextDelta[i] = dLog;
              const sq = dLog * dLog;
              sumSq[i] += sq;
              countValid[i]++;
              totalSq += sq;
              totalPairs++;
              const moving = Math.hypot(vx, vy) >= 0.05;
              if (moving) movingPairs++;
              if ((i + t) % 5 === 0) {
                allAbsDeltas.push(Math.abs(dLog));
                allAbsLumDeltas.push(absLumDelta);
                if (moving) movingAbsLumDeltas.push(absLumDelta);
              }
              const pIdx = Math.round(py) * width + Math.round(px);
              const pdLog = prevDelta[pIdx];
              if (Number.isFinite(pdLog)) {
                flipOpportunities++;
                if (Math.abs(dLog) >= o.flipDeadbandLog2 && Math.abs(pdLog) >= o.flipDeadbandLog2 && dLog * pdLog < 0) {
                  flipCount++;
                }
              }
            }
          }
          prevDelta.set(nextDelta);
        }
      }
      prevLum = curLum;
      prevDist = cur.dist ?? null;
      prevId = cur.instanceId ?? null;
      frameCount++;
    },
    finish() {
      if (frameCount < 3) throw new Error("detectMotionShimmer needs >= 3 frames");
      prevLum = null;
      prevDist = null;
      prevId = null;
      const rmsMap = new Float32Array(n);
      const hotMask = new Uint8Array(n);
      let hotspotPx = 0;
      for (let i = 0; i < n; i++) {
        if (countValid[i] < 2) continue;
        rmsMap[i] = Math.sqrt(sumSq[i] / countValid[i]);
        if (rmsMap[i] > o.hotspotThresholdLog2) {
          hotMask[i] = 1;
          hotspotPx++;
        }
      }
      const comps = connectedComponents(hotMask, width, height, { minArea: o.minComponentPx, weight: rmsMap });
      const p99Log2 = allAbsDeltas.percentile(99);
      const p99Lum = allAbsLumDeltas.percentile(99);
      const p99Moving = movingAbsLumDeltas.percentile(99);
      return {
        metrics: {
          frames: frameCount,
          evaluatedPairs: totalPairs,
          movingPairs,
          movingPercentileSamples: movingAbsLumDeltas.length,
          shimmerLog2Rms: totalPairs ? round(Math.sqrt(totalSq / totalPairs), 4) : null,
          shimmerP99Log2: p99Log2 !== null ? round(p99Log2, 4) : null,
          flickerP99: p99Lum !== null ? round(p99Lum, 4) : null,
          movingFlickerP99: p99Moving !== null ? round(p99Moving, 4) : null,
          signFlipRate: flipOpportunities ? round(flipCount / flipOpportunities, 4) : null,
          hotspotPx,
          hotspotFraction: round(hotspotPx / n, 5),
          hotspotMaxComponentPx: comps[0]?.area ?? 0
        },
        maps: { rmsMap, hotMask },
        findings: comps.slice(0, o.maxFindings).map((c) => ({
          kind: "temporal-shimmer",
          score: c.area,
          bbox: c.bbox,
          detail: { areaPx: c.area, maxRmsLog2: round(c.maxWeight, 4) }
        }))
      };
    }
  };
}

export function detectMotionShimmer({ width, height, frames }, options = {}) {
  if (!Array.isArray(frames) || frames.length < 3) throw new Error("detectMotionShimmer needs >= 3 frames");
  const acc = createMotionShimmerAccumulator({ width, height }, options);
  for (const frame of frames) acc.push(frame);
  return acc.finish();
}

function round(v, d = 3) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}

function edgeMoments(plane, start, width) {
  const floor = plane[start], range = plane[start + width - 1] - floor;
  if (!range) return null;
  let center = 0, second = 0, variation = 0;
  for (let offset = 1; offset < width; offset++) {
    const gradient = (plane[start + offset] - plane[start + offset - 1]) / range;
    center += gradient * offset;
    second += gradient * offset * offset;
    variation += Math.abs(gradient);
  }
  return { center, spread: Math.max(0, second - center * center), ringing: Math.max(0, variation - 1) };
}

export function temporalWitness({ width, height, frames, mask, edgeRow, tolerance }) {
  const count = width * height;
  const invalid = reason => ({ status: "INVALID", reason });
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0) || !Array.isArray(frames) || frames.length < 3 ||
      (mask && mask.length !== count) || (edgeRow !== undefined && (!Number.isSafeInteger(edgeRow) || edgeRow < 0 || edgeRow >= height))) {
    return invalid("invalid grid or sequence");
  }
  const keys = ["alternation", "trail", "jitter", "spread", "ringing"];
  if (tolerance && keys.some(key => !Number.isFinite(tolerance[key]) || tolerance[key] < 0)) return invalid("incomplete calibration");
  const peaks = Object.fromEntries(keys.map(key => [key, null]));
  const observe = (kind, score, frame, index) => {
    if (!peaks[kind] || score > peaks[kind].score) peaks[kind] = { score, frame, pixel: [index % width, Math.floor(index / width)] };
  };
  let support = 0, edges = 0, contrast = 0, positionSq = 0;
  let minOffset = Infinity, maxOffset = -Infinity;
  for (const [index, row] of frames.entries()) {
    if (row.frame !== index || row.domain !== frames[0].domain || !row.domain || row.live?.length !== count ||
        row.reference?.length !== count || row.referenceFrame !== index) return invalid("broken frame/domain at " + index);
    const before = frames[index - 1], earlier = frames[index - 2];
    for (let pixel = 0; pixel < count; pixel++) {
      if (mask && !mask[pixel]) continue;
      if (!Number.isFinite(row.live[pixel]) || !Number.isFinite(row.reference[pixel])) return invalid("nonfinite sample");
      support++;
      if (!before || row.cut) continue;
      const error = row.live[pixel] - row.reference[pixel];
      const previous = before.live[pixel] - before.reference[pixel];
      const change = row.reference[pixel] - before.reference[pixel];
      if (change !== 0) {
        contrast++;
        observe("trail", Math.max(0, -error / change), index, pixel);
      }
      if (earlier && !before.cut) {
        const delta = error - previous;
        const prior = previous - (earlier.live[pixel] - earlier.reference[pixel]);
        observe("alternation", delta * prior < 0 ? Math.min(Math.abs(delta), Math.abs(prior)) : 0, index, pixel);
      }
    }
    if (edgeRow === undefined) continue;
    const start = edgeRow * width;
    if (mask && mask.subarray(start, start + width).some(value => !value)) continue;
    const reference = edgeMoments(row.reference, start, width);
    if (!reference) continue;
    const live = edgeMoments(row.live, start, width);
    if (!live) return invalid("lost reference edge");
    edges++;
    const offset = live.center - reference.center;
    positionSq += offset ** 2;
    minOffset = Math.min(minOffset, offset);
    maxOffset = Math.max(maxOffset, offset);
    const pixel = start + Math.min(width - 1, Math.max(0, Math.floor(reference.center)));
    observe("jitter", Math.abs(offset), index, pixel);
    observe("spread", Math.max(0, live.spread - reference.spread), index, pixel);
    observe("ringing", Math.max(0, live.ringing - reference.ringing), index, pixel);
  }
  const findings = tolerance ? keys.filter(key => peaks[key] && peaks[key].score > tolerance[key]) : [];
  const status = !support || (edgeRow !== undefined && !edges) ? "UNCOVERED" : !tolerance ? "UNSCORED" :
    findings.length ? "FAIL" : "MEASURED";
  return { status, support, contrast, edges, peaks, findings, rmsPx: edges ? Math.sqrt(positionSq / edges) : null,
    peakToPeakPx: edges ? maxOffset - minOffset : null };
}
