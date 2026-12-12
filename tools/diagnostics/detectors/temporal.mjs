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
 * Disocclusion band: pixels within |velocity| + margin of a depth silhouette. History is legitimately missing
 * there, so temporal error in the band is reported separately instead of being counted as ghosting.
 * dist: camera distance per pixel (0 = background); velocity: 2 floats per pixel (px) or null.
 */
export function disocclusionBand(width, height, dist, velocity, { depthJump = TEMPORAL_DEFAULTS.depthJump, disoccMarginPx = TEMPORAL_DEFAULTS.disoccMarginPx } = {}) {
  const n = width * height;
  const edge = new Uint8Array(n);
  const jump = (a, b) => (a > 0) !== (b > 0) || (a > 0 && Math.abs(a - b) > depthJump * Math.min(a, b));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if ((x + 1 < width && jump(dist[i], dist[i + 1])) || (y + 1 < height && jump(dist[i], dist[i + width]))) edge[i] = 1;
    }
  }
  const d = distanceTransform(edge, width, height);
  let vmax = 0;
  const band = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = velocity ? Math.hypot(velocity[i * 2], velocity[i * 2 + 1]) : 0;
    if (v > vmax) vmax = v;
    if (d[i] <= v + disoccMarginPx) band[i] = 1;
  }
  return { band, maxVelocityPx: Math.round(vmax * 10) / 10 };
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
      errAreaFraction: round(evalPx ? errPx / evalPx : 0, 5),
      maxComponentPx: comps[0]?.area ?? 0,
      smearMaxComponentPx: findings.filter((f) => f.kind === "temporal-smear").reduce((m, f) => Math.max(m, f.score), 0),
      lumaErrP99: round(percentile(lumaVals, 99)),
      chromaErrP99: round(percentile(chromaVals, 99)),
      disocclusionErrFraction: round(bandPx ? bandErrPx / bandPx : 0, 5)
    },
    findings,
    maps: { mask, bandErr, dL, dC },
    exposure: exp
  };
}

function laplacianTiles(lum, width, height, tile) {
  const tx = Math.ceil(width / tile), ty = Math.ceil(height / tile);
  const energy = new Float64Array(tx * ty), count = new Uint32Array(tx * ty), sum = new Float64Array(tx * ty);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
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

/** Motion blur: per-tile Laplacian energy of live relative to settled (1 = equally sharp, < 1 = blurrier). */
export function detectSharpness({ width, height, live, settled, band = null, exposure = null }, options = {}) {
  const o = { ...TEMPORAL_DEFAULTS, minTileEnergy: 2e-3, ...options };
  const exp = exposure ?? referenceExposure(settled);
  let L = displayPlanes(live, exp).lum, S = displayPlanes(settled, exp).lum;
  if (band) {
    L = Float32Array.from(L); S = Float32Array.from(S);
    for (let i = 0; i < band.length; i++) if (band[i]) { L[i] = 0; S[i] = 0; }
  }
  const a = laplacianTiles(L, width, height, o.tile), b = laplacianTiles(S, width, height, o.tile);
  const ratios = [], tiles = [];
  for (let t = 0; t < a.energy.length; t++) {
    if (!b.count[t]) continue;
    const es = b.energy[t] / b.count[t];
    if (es < o.minTileEnergy) continue;
    const r = (a.energy[t] / a.count[t]) / es;
    ratios.push(r);
    const x = t % a.tx, y = (t - x) / a.tx;
    tiles.push({ r, bbox: [x * o.tile, y * o.tile, Math.min(width, (x + 1) * o.tile) - 1, Math.min(height, (y + 1) * o.tile) - 1] });
  }
  tiles.sort((p, q) => p.r - q.r);
  return {
    metrics: { tiles: ratios.length, sharpRatioP10: round(percentile(ratios, 10)), sharpRatioMedian: round(percentile(ratios, 50)) },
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
  const hit = curve.find((c) => c.errAreaFraction <= epsilon);
  return { metrics: { framesToConverge: hit ? hit.frame : -1, convergedWithin: curve[curve.length - 1]?.frame ?? 0, epsilon }, curve };
}

/**
 * Temporal attribution for one finding region. Decides whether the error originates in TAA/FSR3 history (pre-TAA
 * already matches the converged frame) or upstream (pre-TAA itself lags), then splits upstream lag into the
 * captured lighting components. A component owns the region only if it explains >= 50 % of the pre-TAA delta.
 * live/settled: { post, pre, diffuse?, specular?, local?, sun? } 3-float linear planes in the same units.
 */
export function attributeTemporalRegion(mask, width, bbox, live, settled) {
  const [x0, y0, x1, y1] = bbox;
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
  if (acc.pre < 0.3 * acc.post) return { owner: "temporal/taa-history", ...out };
  const named = {
    "gi/diffuse-lag": acc.diffuse,
    "reflections/specular-lag": acc.specular,
    "local-lights-lag": acc.local,
    "direct-lag": hasSun ? acc.sun + acc.direct : acc.direct
  };
  const total = Object.values(named).reduce((s, v) => s + v, 0);
  const shares = Object.fromEntries(Object.entries(named).map(([k, v]) => [k, total ? round(v / total, 3) : 0]));
  const [best, share] = Object.entries(shares).sort((a, b) => b[1] - a[1])[0];
  return { owner: share >= 0.5 ? best : "upstream/mixed", shares, ...out };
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
export function detectMotionShimmer({ width, height, frames }, options = {}) {
  const o = {
    ...TEMPORAL_DEFAULTS,
    depthRelTol: 0.06,
    flipDeadbandLog2: 0.06,
    hotspotThresholdLog2: 0.2,
    minComponentPx: 16,
    velocitySign: 1, // +1 when velocity = currentPx - prevPx (prevPx = currentPx - velocity)
    ...options
  };
  if (!Array.isArray(frames) || frames.length < 3) throw new Error("detectMotionShimmer needs >= 3 frames");
  const n = width * height, T = frames.length;
  const exposure = options.exposure ?? referenceExposure(frames[0].hdr);
  const lums = frames.map((f) => displayPlanes(f.hdr, exposure).lum);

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

  const sumSq = new Float32Array(n);
  const countValid = new Uint16Array(n);
  const prevDelta = new Float32Array(n).fill(NaN);
  let totalPairs = 0, totalSq = 0, flipOpportunities = 0, flipCount = 0;
  const allAbsDeltas = [];

  for (let t = 1; t < T; t++) {
    const cur = frames[t], prv = frames[t - 1];
    const band = cur.dist && cur.velocity ? disocclusionBand(width, height, cur.dist, cur.velocity, o).band : null;
    const nextDelta = new Float32Array(n).fill(NaN);
    const vel = cur.velocity;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        if (band && band[i]) continue;
        if (cur.dist && !(cur.dist[i] > 0 && cur.dist[i] < 1e4)) continue;
        const vx = vel ? vel[i * 2] * o.velocitySign : 0;
        const vy = vel ? vel[i * 2 + 1] * o.velocitySign : 0;
        const px = x - vx, py = y - vy;
        if (px < 1 || py < 1 || px >= width - 2 || py >= height - 2) continue;
        if (cur.dist && prv.dist) {
          const pd = sampleBilinear(prv.dist, px, py);
          if (!Number.isFinite(pd) || pd <= 0 || pd >= 1e4) continue;
          if (Math.abs(cur.dist[i] - pd) / Math.max(cur.dist[i], 0.1) > o.depthRelTol) continue;
        }
        const prevLum = sampleBilinear(lums[t - 1], px, py);
        if (!Number.isFinite(prevLum)) continue;
        const dLog = Math.log2(lums[t][i] + o.lumaEps) - Math.log2(prevLum + o.lumaEps);
        nextDelta[i] = dLog;
        const sq = dLog * dLog;
        sumSq[i] += sq;
        countValid[i]++;
        totalSq += sq;
        totalPairs++;
        if ((i + t) % 5 === 0) allAbsDeltas.push(Math.abs(dLog));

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
  return {
    metrics: {
      frames: T,
      evaluatedPairs: totalPairs,
      shimmerLog2Rms: round(totalPairs ? Math.sqrt(totalSq / totalPairs) : 0, 4),
      shimmerP99Log2: round(percentile(allAbsDeltas, 99), 4),
      signFlipRate: round(flipOpportunities ? flipCount / flipOpportunities : 0, 4),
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

function round(v, d = 3) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
