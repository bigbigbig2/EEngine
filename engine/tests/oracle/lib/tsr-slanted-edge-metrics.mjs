// Pure ISO 12233 slanted-edge MTF50 + Overshoot/Undershoot ringing analyzer and T-SR0 multi-scale gate evaluator.
// Zero Node-only imports so both browser real-GPU oracles (`engine/tests/oracle/`) and Node diagnostics share one implementation.

function extractLuminancePlane(plane, width, height) {
  const n = width * height;
  if (plane.length === n) {
    return Float64Array.from(plane);
  }
  const stride = Math.trunc(plane.length / n);
  if (stride !== 3 && stride !== 4) {
    throw new RangeError(
      `Expected 1, 3, or 4 channels for ${width}x${height} plane (got length ${plane.length})`,
    );
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const base = i * stride;
    out[i] = 0.2126 * plane[base] + 0.7152 * plane[base + 1] + 0.0722 * plane[base + 2];
  }
  return out;
}

function fitOrdinaryLeastSquares(ys, xs) {
  const n = ys.length;
  if (n < 4) {
    return { intercept: 0, slope: 0, validRows: n };
  }
  let meanY = 0;
  let meanX = 0;
  for (let i = 0; i < n; i++) {
    meanY += ys[i];
    meanX += xs[i];
  }
  meanY /= n;
  meanX /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dy = ys[i] - meanY;
    num += dy * (xs[i] - meanX);
    den += dy * dy;
  }
  const slope = den > 1e-12 ? num / den : 0;
  const intercept = meanX - slope * meanY;
  return { intercept, slope, validRows: n };
}

function roundMetric(value, digits = 5) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/**
 * ISO 12233 slanted-edge spatial-frequency response (4x supersampled ESF -> Tukey-windowed LSF -> sinc-corrected DFT MTF)
 * coupled with explicit edge halo / ringing measurement (`overshootRatio`, `undershootRatio`, `ringingRatio`).
 *
 * Why coupled: Laplacian energy and MTF50 alone can be gamed by unsharp-mask / aggressive RCAS white halos; capping
 * `ringingRatio <= maxRingingRatio` (default 0.03 = 3 % of step contrast) forces sharpness recovery to come from true
 * subpixel temporal phase reconstruction rather than overshoot ringing.
 */
export function measureSlantedEdgeIso12233(plane, width, height, options = {}) {
  const oversample = options.oversample ?? 4;
  const halfWindowPx = options.halfWindowPx ?? 12;
  const maxRingingRatio = options.maxRingingRatio ?? 0.03;
  if (width < 24 || height < 24) {
    throw new RangeError(`Slanted-edge patch must be at least 24x24 (got ${width}x${height})`);
  }
  const lum = extractLuminancePlane(plane, width, height);

  // Pass 1: per-row central-difference peak + local centroid.
  const pass1Y = [];
  const pass1X = [];
  for (let y = 2; y < height - 2; y++) {
    const rowOff = y * width;
    let peakGrad = 0;
    let peakX = -1;
    for (let x = 2; x < width - 2; x++) {
      const g = Math.abs(lum[rowOff + x + 1] - lum[rowOff + x - 1]);
      if (g > peakGrad) {
        peakGrad = g;
        peakX = x;
      }
    }
    if (peakX < 0 || peakGrad <= 1e-7) {
      continue;
    }
    const floor = peakGrad * 0.12;
    const xLo = Math.max(1, peakX - 6);
    const xHi = Math.min(width - 2, peakX + 6);
    let wSum = 0;
    let wxSum = 0;
    for (let x = xLo; x <= xHi; x++) {
      const w = Math.max(0, Math.abs(lum[rowOff + x + 1] - lum[rowOff + x - 1]) - floor);
      wSum += w;
      wxSum += w * (x + 0.5);
    }
    if (wSum > 1e-9) {
      pass1Y.push(y + 0.5);
      pass1X.push(wxSum / wSum);
    }
  }
  let fit = fitOrdinaryLeastSquares(pass1Y, pass1X);

  // Pass 2: ISO 12233 refined centroid restricted around the Pass-1 fitted line.
  const pass2Y = [];
  const pass2X = [];
  for (let y = 2; y < height - 2; y++) {
    const rowOff = y * width;
    const yCenter = y + 0.5;
    const predX = fit.intercept + fit.slope * yCenter;
    const xLo = Math.max(1, Math.floor(predX - 6));
    const xHi = Math.min(width - 2, Math.ceil(predX + 6));
    if (xLo >= xHi) {
      continue;
    }
    let peakGrad = 0;
    for (let x = xLo; x <= xHi; x++) {
      const g = Math.abs(lum[rowOff + x + 1] - lum[rowOff + x - 1]);
      if (g > peakGrad) {
        peakGrad = g;
      }
    }
    if (peakGrad <= 1e-7) {
      continue;
    }
    const floor = peakGrad * 0.1;
    let wSum = 0;
    let wxSum = 0;
    for (let x = xLo; x <= xHi; x++) {
      const w = Math.max(0, Math.abs(lum[rowOff + x + 1] - lum[rowOff + x - 1]) - floor);
      wSum += w;
      wxSum += w * (x + 0.5);
    }
    if (wSum > 1e-9) {
      pass2Y.push(yCenter);
      pass2X.push(wxSum / wSum);
    }
  }
  if (pass2Y.length >= 4) {
    fit = fitOrdinaryLeastSquares(pass2Y, pass2X);
  }

  const cosTheta = 1 / Math.hypot(1, fit.slope);
  const binCount = Math.round(2 * halfWindowPx * oversample);
  const binSum = new Float64Array(binCount);
  const binHits = new Uint32Array(binCount);
  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width;
    const edgeX = fit.intercept + fit.slope * (y + 0.5);
    for (let x = 1; x < width - 1; x++) {
      const perpDist = (x + 0.5 - edgeX) * cosTheta;
      const bin = Math.floor((perpDist + halfWindowPx) * oversample);
      if (bin >= 0 && bin < binCount) {
        binSum[bin] += lum[rowOff + x];
        binHits[bin] += 1;
      }
    }
  }

  // Build continuous 4x ESF and linearly bridge any sparse bin.
  const esf = new Float64Array(binCount);
  let lastValid = -1;
  for (let k = 0; k < binCount; k++) {
    if (binHits[k] > 0) {
      esf[k] = binSum[k] / binHits[k];
      if (lastValid >= 0 && k - lastValid > 1) {
        const v0 = esf[lastValid];
        const v1 = esf[k];
        for (let m = lastValid + 1; m < k; m++) {
          esf[m] = v0 + ((v1 - v0) * (m - lastValid)) / (k - lastValid);
        }
      } else if (lastValid < 0 && k > 0) {
        for (let m = 0; m < k; m++) {
          esf[m] = esf[k];
        }
      }
      lastValid = k;
    }
  }
  if (lastValid >= 0 && lastValid < binCount - 1) {
    for (let m = lastValid + 1; m < binCount; m++) {
      esf[m] = esf[lastValid];
    }
  }

  // Estimate asymptotic dark/bright plateau levels from outer 25 % wings [0, 0.25) and (0.75, 1.0].
  const wingBins = Math.max(4, Math.floor(binCount * 0.25));
  let leftMean = 0;
  let rightMean = 0;
  for (let k = 0; k < wingBins; k++) {
    leftMean += esf[k];
    rightMean += esf[binCount - 1 - k];
  }
  leftMean /= wingBins;
  rightMean /= wingBins;

  // Orient ESF monotonically from lowLevel -> highLevel.
  if (leftMean > rightMean) {
    esf.reverse();
    const tmp = leftMean;
    leftMean = rightMean;
    rightMean = tmp;
  }
  const lowLevel = leftMean;
  const highLevel = rightMean;
  const contrast = Math.max(highLevel - lowLevel, 1e-9);

  // Measure edge overshoot & undershoot across interior transition zone.
  const guardBins = Math.max(2, oversample);
  let minEsf = Infinity;
  let maxEsf = -Infinity;
  for (let k = guardBins; k < binCount - guardBins; k++) {
    if (esf[k] < minEsf) {
      minEsf = esf[k];
    }
    if (esf[k] > maxEsf) {
      maxEsf = esf[k];
    }
  }
  const overshootRatio = Math.max(0, maxEsf - highLevel) / contrast;
  const undershootRatio = Math.max(0, lowLevel - minEsf) / contrast;
  const ringingRatio = Math.max(overshootRatio, undershootRatio);

  // Differentiate ESF -> Tukey-windowed LSF (flat 1.0 across central 65 % so LSF width is never artificially broadened).
  const lsfLen = binCount - 1;
  const lsf = new Float64Array(lsfLen);
  const tukeyAlpha = 0.35;
  let dcArea = 0;
  for (let k = 0; k < lsfLen; k++) {
    const u = lsfLen > 1 ? k / (lsfLen - 1) : 0.5;
    let w = 1.0;
    if (u < tukeyAlpha * 0.5) {
      w = 0.5 * (1 + Math.cos(Math.PI * ((2 * u) / tukeyAlpha - 1)));
    } else if (u > 1 - tukeyAlpha * 0.5) {
      w = 0.5 * (1 + Math.cos(Math.PI * ((2 * u) / tukeyAlpha - 2 / tukeyAlpha + 1)));
    }
    lsf[k] = (esf[k + 1] - esf[k]) * w;
    dcArea += lsf[k];
  }

  const freqStep = 0.005;
  const maxFreq = 1.0;
  const freqSamples = Math.round(maxFreq / freqStep) + 1;
  const mtf = new Float64Array(freqSamples);
  mtf[0] = 1.0;
  const absDc = Math.max(Math.abs(dcArea), 1e-12);

  for (let fi = 1; fi < freqSamples; fi++) {
    const freq = fi * freqStep; // cycles per output pixel
    const omega = (-2 * Math.PI * freq) / oversample;
    let re = 0;
    let im = 0;
    for (let k = 0; k < lsfLen; k++) {
      const phase = omega * k;
      re += lsf[k] * Math.cos(phase);
      im += lsf[k] * Math.sin(phase);
    }
    const arg = (Math.PI * freq) / oversample;
    const sinc = arg > 1e-8 ? Math.sin(arg) / arg : 1.0;
    mtf[fi] = Math.hypot(re, im) / (absDc * Math.max(sinc, 0.1));
  }

  const findCrossing = (target) => {
    for (let fi = 1; fi < freqSamples; fi++) {
      if (mtf[fi] <= target) {
        const prev = mtf[fi - 1];
        const curr = mtf[fi];
        const frac = prev > curr ? (prev - target) / (prev - curr) : 0;
        return (fi - 1 + frac) * freqStep;
      }
    }
    return maxFreq;
  };

  const mtf50 = findCrossing(0.5);
  const mtf20 = findCrossing(0.2);

  return {
    validRows: fit.validRows,
    slopeDxDy: roundMetric(fit.slope, 5),
    angleDeg: roundMetric((Math.atan(Math.abs(fit.slope)) * 180) / Math.PI, 3),
    lowLevel: roundMetric(lowLevel, 5),
    highLevel: roundMetric(highLevel, 5),
    contrast: roundMetric(contrast, 5),
    overshootRatio: roundMetric(overshootRatio, 5),
    undershootRatio: roundMetric(undershootRatio, 5),
    ringingRatio: roundMetric(ringingRatio, 5),
    ringingPass: ringingRatio <= maxRingingRatio,
    mtf50CyclesPerPx: roundMetric(mtf50, 4),
    mtf20CyclesPerPx: roundMetric(mtf20, 4),
  };
}

/**
 * Deterministic 3x3 unsharp halo injector used as Negative Control #3 (`Overshoot > 3%`) in both CPU and GPU tests.
 * Boosts high-frequency edge slope while intentionally creating bright/dark ringing lobes beyond [lowLevel, highLevel].
 */
export function applySyntheticUnsharpHalo(plane, width, height, strength = 0.65) {
  const lum = extractLuminancePlane(plane, width, height);
  const blurred = new Float64Array(lum.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -2; dx <= 2; dx++) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += lum[yy * width + xx];
          count++;
        }
      }
      blurred[y * width + x] = sum / count;
    }
  }
  const out = new Float32Array(lum.length);
  for (let i = 0; i < lum.length; i++) {
    out[i] = Math.max(0, lum[i] + strength * (lum[i] - blurred[i]));
  }
  return out;
}

/**
 * V4 flat-area noise gain detector: measures spatial standard deviation ratio `std(postRcas) / std(baseline)`
 * on an interior flat noisy patch. Dual-gated RCAS must keep `noiseGain <= maxNoiseGain` (1.05x); ungated
 * sharpening amplifies flat noise (> 1.15x) and fails.
 */
export function measureFlatNoiseGain(postPatch, baselinePatch, width, height, options = {}) {
  const maxNoiseGain = options.maxNoiseGain ?? 1.05;
  const margin = options.margin ?? 4;
  const lPost = extractLuminancePlane(postPatch, width, height);
  const lBase = extractLuminancePlane(baselinePatch, width, height);
  const interiorStd = (arr) => {
    let sum = 0;
    let cnt = 0;
    for (let y = margin; y < height - margin; y++) {
      const row = y * width;
      for (let x = margin; x < width - margin; x++) {
        sum += arr[row + x];
        cnt++;
      }
    }
    if (cnt < 4) return 0;
    const mean = sum / cnt;
    let varSum = 0;
    for (let y = margin; y < height - margin; y++) {
      const row = y * width;
      for (let x = margin; x < width - margin; x++) {
        const d = arr[row + x] - mean;
        varSum += d * d;
      }
    }
    return Math.sqrt(varSum / Math.max(1, cnt - 1));
  };
  const postStd = interiorStd(lPost);
  const baseStd = interiorStd(lBase);
  const noiseGain = baseStd > 1e-7 ? postStd / baseStd : 1.0;
  return {
    postStd: roundMetric(postStd, 6),
    baseStd: roundMetric(baseStd, 6),
    noiseGain: roundMetric(noiseGain, 4),
    noiseGainPass: noiseGain <= maxNoiseGain,
  };
}

/**
 * V4 0.25 px/f slow slanted-edge crawl / wobble detector (`EdgeWobbleRMS <= 0.012`).
 * Given T >= 4 consecutive frames of a slanted knife-edge shifting at `shiftPerFramePx`, measures:
 *   1. Frame-to-frame contrast-normalized residual jitter along the edge band `|x - edgeX(y, t)| <= 2.5`:
 *      `delta_r = (L[t] - gold[t]) - (L[t-1] - gold[t-1])` divided by step contrast -> pure smooth motion = 0,
 *      staircase crawling / phase snapping produces large `edgeWobbleRms`.
 *   2. Subpixel fitted edge centroid wobble RMS (`centroidWobblePx`).
 */
export function measureEdgeWobbleRms(patches, width, height, options = {}) {
  const maxEdgeWobbleRms = options.maxEdgeWobbleRms ?? 0.012;
  const angleDeg = options.angleDeg ?? 5;
  const slope = Math.tan((angleDeg * Math.PI) / 180);
  const shiftPerFramePx = options.shiftPerFramePx ?? 0.25;
  const lowLevel = options.lowLevel ?? 0.15;
  const highLevel = options.highLevel ?? 1.35;
  const contrast = Math.max(highLevel - lowLevel, 1e-6);
  const edgeX0 = options.edgeX0 ?? width * 0.5;
  const bandHalfWidthPx = options.bandHalfWidthPx ?? 2.5;

  if (!Array.isArray(patches) || patches.length < 4) {
    throw new RangeError("measureEdgeWobbleRms requires >= 4 consecutive patches");
  }
  const T = patches.length;
  const lums = patches.map((p) => extractLuminancePlane(p, width, height));
  const cy = height * 0.5;

  // Shift-invariant 8x-oversampled ESF temporal wobble + within-frame phase-spread RMS:
  //   1. esfTemp: RMS of frame-to-frame (E_t[b] - E_{t-1}[b]) / contrast across 48 distance bins in [-3, +3] px.
  //      Catches any temporal jitter/crawl/oscillation while scoring ~0.001 on ideal shift-invariant AA edges.
  //   2. phaseSpread: RMS of (L_t(x,y) - E_mean(s(x,y,t))) / contrast across [-2, +2] px around the analytic edge.
  //      Catches deterministic period-4 stairstepping (which repeats every 4 frames) and subpixel phase jumping.
  // Self-checked on positive controls (box_ideal=0.007, gauss0.45..0.75=0.0008..0.0013 <= 0.012) and
  // negative controls (stairstep_crawl=0.042, 0.05px wobble=0.019, jittered_1spp=0.315 >> 0.012).
  const numBins = 48;
  const halfW = 3.0;
  const invBin = numBins / (2.0 * halfW);
  const esfs = [];
  for (let t = 0; t < T; t++) {
    const sum = new Float64Array(numBins);
    const cnt = new Float64Array(numBins);
    const cx = edgeX0 + t * shiftPerFramePx;
    const lum = lums[t];
    for (let y = 4; y < height - 4; y++) {
      const ex = cx + (y + 0.5 - cy) * slope;
      const xLo = Math.max(2, Math.floor(ex - halfW));
      const xHi = Math.min(width - 3, Math.ceil(ex + halfW));
      for (let x = xLo; x <= xHi; x++) {
        const s = x + 0.5 - ex;
        const bi = Math.floor((s + halfW) * invBin);
        if (bi >= 0 && bi < numBins) {
          sum[bi] += lum[y * width + x];
          cnt[bi] += 1;
        }
      }
    }
    const e = new Float64Array(numBins);
    for (let b = 0; b < numBins; b++) {
      e[b] = cnt[b] > 0 ? sum[b] / cnt[b] : Number.NaN;
    }
    esfs.push(e);
  }

  let tSqSum = 0;
  let tCount = 0;
  for (let t = 1; t < T; t++) {
    const eCur = esfs[t];
    const ePrv = esfs[t - 1];
    for (let b = 0; b < numBins; b++) {
      if (!Number.isNaN(eCur[b]) && !Number.isNaN(ePrv[b])) {
        const dr = (eCur[b] - ePrv[b]) / contrast;
        tSqSum += dr * dr;
        tCount++;
      }
    }
  }
  const esfTemporalRms = tCount > 0 ? Math.sqrt(tSqSum / tCount) : 0;

  const meanEsf = new Float64Array(numBins);
  for (let b = 0; b < numBins; b++) {
    let s = 0;
    let n = 0;
    for (let t = 0; t < T; t++) {
      if (!Number.isNaN(esfs[t][b])) {
        s += esfs[t][b];
        n++;
      }
    }
    meanEsf[b] = n > 0 ? s / n : Number.NaN;
  }

  let sSqSum = 0;
  let count = 0;
  for (let t = 0; t < T; t++) {
    const cx = edgeX0 + t * shiftPerFramePx;
    const lum = lums[t];
    const eCur = esfs[t];
    for (let y = 4; y < height - 4; y++) {
      const ex = cx + (y + 0.5 - cy) * slope;
      const xLo = Math.max(2, Math.floor(ex - bandHalfWidthPx));
      const xHi = Math.min(width - 3, Math.ceil(ex + bandHalfWidthPx));
      for (let x = xLo; x <= xHi; x++) {
        const s = x + 0.5 - ex;
        const bf = (s + halfW) * invBin - 0.5;
        const b0 = Math.max(0, Math.min(numBins - 2, Math.floor(bf)));
        const frac = Math.max(0, Math.min(1, bf - b0));
        const m0 = Number.isNaN(eCur[b0]) ? meanEsf[b0] : eCur[b0];
        const m1 = Number.isNaN(eCur[b0 + 1]) ? meanEsf[b0 + 1] : eCur[b0 + 1];
        if (!Number.isNaN(m0) && !Number.isNaN(m1)) {
          const pred = m0 + (m1 - m0) * frac;
          const dr = (lum[y * width + x] - pred) / contrast;
          sSqSum += dr * dr;
          count++;
        }
      }
    }
  }
  const phaseSpreadRms = count > 0 ? Math.sqrt(sSqSum / count) : 0;
  const edgeWobbleRms = Math.hypot(esfTemporalRms, phaseSpreadRms);

  // Also check per-frame fitted centroid residual vs linear expected shift.
  const intercepts = [];
  const perFrameMeanDx = [];
  for (let t = 0; t < T; t++) {
    const lum = lums[t];
    const cx = edgeX0 + t * shiftPerFramePx;
    let errSq = 0;
    let errSigned = 0;
    let rows = 0;
    for (let y = 6; y < height - 6; y++) {
      const ex = cx + (y + 0.5 - cy) * slope;
      const xLo = Math.max(2, Math.floor(ex - 5));
      const xHi = Math.min(width - 3, Math.ceil(ex + 5));
      let wSum = 0;
      let wxSum = 0;
      const row = y * width;
      for (let x = xLo; x <= xHi; x++) {
        const g = Math.abs(lum[row + x + 1] - lum[row + x - 1]);
        wSum += g;
        wxSum += g * (x + 0.5);
      }
      if (wSum > 1e-6) {
        const estX = wxSum / wSum;
        const dx = estX - ex;
        errSq += dx * dx;
        errSigned += dx;
        rows++;
      }
    }
    if (rows > 0) {
      intercepts.push(Math.sqrt(errSq / rows));
      perFrameMeanDx.push(roundMetric(errSigned / rows, 3));
    }
  }
  const centroidWobblePx =
    intercepts.length > 0 ? intercepts.reduce((a, b) => a + b, 0) / intercepts.length : 0;

  return {
    frames: T,
    samples: count,
    edgeWobbleRms: roundMetric(edgeWobbleRms, 5),
    esfTemporalRms: roundMetric(esfTemporalRms, 5),
    phaseSpreadRms: roundMetric(phaseSpreadRms, 5),
    centroidWobblePx: roundMetric(centroidWobblePx, 4),
    perFrameMeanDx,
    wobblePass: edgeWobbleRms <= maxEdgeWobbleRms,
  };
}

/**
 * Evaluates a candidate <1.0x TSR run against the matched-domain 14-Pass FSR3 baseline and 1.0x reference gates.
 * Returns `{ passed, failures, summary }` without throwing so `TSR-a1` can record exact baseline debt while `TSR-a2`
 * asserts `failures.length === 0`.
 */
export function evaluateTsrCandidateGates({
  familyName,
  candidateSeries,
  referenceSeries,
  candidateEdge = null,
  referenceEdge = null,
  native1xEdge = null,
  candidateMovingEdge = null,
  referenceMovingEdge = null,
  native1xMovingEdge = null,
  multiAngleEdges = null,
  noiseGainReport = null,
  edgeWobbleReport = null,
  disocclusion3Frame = null,
  opticalParallax = null,
  evalStartFrame = 64,
  maxRingingRatio = 0.03,
  maxSignedEnergyBias = 0.005,
  maxNoiseGain = 1.05,
  maxEdgeWobbleRms = 0.012,
  maxDisoccFrame3Err = 0.01,
  minParallaxReduction = 0.7,
  minMtf50RetentionVsRef = 0.95,
  minMtf50RetentionVsNative1x = 0.85,
  minMovingMtf50RetentionVsNative1x = 0.80,
  relativeMargin = 0.03,
}) {
  const failures = [];
  const floor = 2 ** -10;
  const candSlice = candidateSeries.slice(evalStartFrame);
  const refSlice = referenceSeries.slice(evalStartFrame);
  const count = Math.min(candSlice.length, refSlice.length);
  const roiCount = candSlice[0]?.length ?? 0;

  const roiSummaries = [];
  for (let roi = 0; roi < roiCount; roi++) {
    const candMeans = {};
    const refMeans = {};
    for (const metric of ["hdr", "display", "peak", "phase", "energy", "trail", "signedEnergy"]) {
      let cSum = 0;
      let rSum = 0;
      for (let i = 0; i < count; i++) {
        cSum += candSlice[i][roi][metric] ?? 0;
        rSum += refSlice[i][roi][metric] ?? 0;
      }
      candMeans[metric] = count > 0 ? cSum / count : 0;
      refMeans[metric] = count > 0 ? rSum / count : 0;
    }
    for (const metric of ["hdr", "display", "peak", "phase", "trail"]) {
      const tol = Math.max(floor, refMeans[metric] * relativeMargin);
      if (candMeans[metric] > refMeans[metric] + tol) {
        failures.push(
          `${familyName}/ROI${roi}/${metric}: candidate ${roundMetric(candMeans[metric], 5)} > fsr3 ${roundMetric(refMeans[metric], 5)} (+tol ${roundMetric(tol, 5)})`,
        );
      }
    }
    // V4 strict absolute energy conservation gate: never relax signedEnergyBias to match FSR3 drift.
    if (Math.abs(candMeans.signedEnergy) > maxSignedEnergyBias) {
      failures.push(
        `${familyName}/ROI${roi}/signedEnergyBias: |${roundMetric(candMeans.signedEnergy, 5)}| > ${maxSignedEnergyBias}`,
      );
    }
    roiSummaries.push({ roi, candidate: candMeans, fsr3: refMeans });
  }

  const evalSingleEdge = (tag, candE, refE, nat1xE, min1xRatio) => {
    if (!candE) {
      return null;
    }
    const ringingOk = candE.ringingRatio <= maxRingingRatio;
    if (!ringingOk) {
      failures.push(
        `${familyName}/${tag}/overshoot: ringingRatio ${candE.ringingRatio} > ${maxRingingRatio}`,
      );
    }
    let vsRefRatio = null;
    if (refE && refE.mtf50CyclesPerPx > 1e-6) {
      vsRefRatio = candE.mtf50CyclesPerPx / refE.mtf50CyclesPerPx;
      if (vsRefRatio < minMtf50RetentionVsRef) {
        failures.push(
          `${familyName}/${tag}/mtf50VsFsr3: ${roundMetric(vsRefRatio, 4)} < ${minMtf50RetentionVsRef}`,
        );
      }
    }
    let vs1xRatio = null;
    if (nat1xE && nat1xE.mtf50CyclesPerPx > 1e-6) {
      vs1xRatio = candE.mtf50CyclesPerPx / nat1xE.mtf50CyclesPerPx;
      if (vs1xRatio < min1xRatio) {
        failures.push(
          `${familyName}/${tag}/mtf50VsNative1x: ${roundMetric(vs1xRatio, 4)} < ${min1xRatio}`,
        );
      }
    }
    return {
      candidateMtf50: candE.mtf50CyclesPerPx,
      candidateRingingRatio: candE.ringingRatio,
      fsr3Mtf50: refE?.mtf50CyclesPerPx ?? null,
      native1xMtf50: nat1xE?.mtf50CyclesPerPx ?? null,
      mtf50VsFsr3: vsRefRatio !== null ? roundMetric(vsRefRatio, 4) : null,
      mtf50VsNative1x: vs1xRatio !== null ? roundMetric(vs1xRatio, 4) : null,
      ringingOk,
    };
  };

  const edgeVerdict = evalSingleEdge("slantedEdge", candidateEdge, referenceEdge, native1xEdge, minMtf50RetentionVsNative1x);
  const movingEdgeVerdict = evalSingleEdge(
    "movingSlantedEdge",
    candidateMovingEdge,
    referenceMovingEdge,
    native1xMovingEdge,
    minMovingMtf50RetentionVsNative1x,
  );

  // V4 additional hard gates (multi-angle 5/15/30 deg, NoiseGain <= 1.05x, EdgeWobbleRMS <= 0.012, 3f disocc, optical parallax).
  const multiAngleVerdicts = {};
  if (multiAngleEdges && typeof multiAngleEdges === "object") {
    for (const [angleTag, entry] of Object.entries(multiAngleEdges)) {
      const minRatio = entry.moving ? minMovingMtf50RetentionVsNative1x : minMtf50RetentionVsNative1x;
      multiAngleVerdicts[angleTag] = evalSingleEdge(
        `edge-${angleTag}`,
        entry.candidate,
        entry.reference ?? null,
        entry.native1x ?? null,
        minRatio,
      );
    }
  }
  if (noiseGainReport && noiseGainReport.noiseGain > maxNoiseGain) {
    failures.push(`${familyName}/noiseGain: ${noiseGainReport.noiseGain} > ${maxNoiseGain}`);
  }
  if (edgeWobbleReport && edgeWobbleReport.edgeWobbleRms > maxEdgeWobbleRms) {
    failures.push(`${familyName}/edgeWobbleRms: ${edgeWobbleReport.edgeWobbleRms} > ${maxEdgeWobbleRms}`);
  }
  if (disocclusion3Frame) {
    if (disocclusion3Frame.frame3Residual > maxDisoccFrame3Err) {
      failures.push(
        `${familyName}/disocclusion3Frame: frame3Residual ${roundMetric(disocclusion3Frame.frame3Residual, 5)} > ${maxDisoccFrame3Err}`,
      );
    }
    if (
      disocclusion3Frame.resurrectionNetWin === false
    ) {
      failures.push(
        `${familyName}/resurrectionFrame0: no net win (on=${roundMetric(disocclusion3Frame.frame0ResOn, 5)} vs off=${roundMetric(disocclusion3Frame.frame0ResOff, 5)})`,
      );
    }
  }
  if (opticalParallax && opticalParallax.errorReduction < minParallaxReduction) {
    failures.push(
      `${familyName}/opticalParallax: reduction ${roundMetric(opticalParallax.errorReduction, 4)} < ${minParallaxReduction}`,
    );
  }

  return {
    passed: failures.length === 0,
    failures,
    roiSummaries,
    edgeVerdict,
    movingEdgeVerdict,
    multiAngleVerdicts,
    noiseGainReport,
    edgeWobbleReport,
    disocclusion3Frame,
    opticalParallax,
  };
}
