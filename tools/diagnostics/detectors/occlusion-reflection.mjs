// Automated physical detectors & T0 Fermat optical oracles for V2 Pillar 6 (`HybridReflectionsRuntime` +
// inline `32-bit` Visibility Bitmask `VBAO` + Conditional Range-Split Ratio + `Bitmask-GGX` Specular Cone Occlusion):
// 1. `detectThinBlockerOcclusion`: catches horizon-AO infinite-wall halos behind `< 10 cm` thin blockers (`-19.2%`)
//    and `[0.15, 0.35 m]` screen-probe / micro-AO overlap double-darkening (`-14.3%`).
// 2. `detectDirectionalSpecularOcclusion`: catches `< 16 px` crevice specular leaks (`1.000 / 0.717`) and isotropic
//    Lagarde grazing window over-darkening (`-28.3%`) for Phenomenon #9 (`specular-occlusion`).
// 3. `detectDualLobeClearcoatSeparation`: catches clearcoat-blur highlight stealing (`+780%`) and single-buffer
//    mixed-PDF chromaticity crosstalk (`46.5%`) on heterogeneous `coat + base` BSDFs (Phenomenon #8 `clearcoat`).
// 4. `computeParaxialCurvatureVirtualPoint` & `evaluateCurvedVirtualMotion`: exact 3D Fermat optical path-length
//    minimizer for flat & curved (`kappa != 0`) reflectors with simultaneous camera + reflected-object motion (`R9`).
import { luminance } from "./numeric.mjs";

function round4(v) {
  const out = Math.round(v * 10000) / 10000;
  return Object.is(out, -0) ? 0 : out;
}

function summarizeRgbRegion(engineRgb, cyclesRgb, mask, minPixels = 8) {
  const n = mask.length;
  if (engineRgb.length < n * 3 || cyclesRgb.length < n * 3) {
    return { valid: false, reason: "RGB plane length shorter than mask" };
  }
  const absLog2 = [];
  let sumLumE = 0;
  let sumLumC = 0;
  const sumRgbE = [0, 0, 0];
  const sumRgbC = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) {
      continue;
    }
    const er = engineRgb[i * 3];
    const eg = engineRgb[i * 3 + 1];
    const eb = engineRgb[i * 3 + 2];
    const cr = cyclesRgb[i * 3];
    const cg = cyclesRgb[i * 3 + 1];
    const cb = cyclesRgb[i * 3 + 2];
    if (
      !Number.isFinite(er) ||
      !Number.isFinite(eg) ||
      !Number.isFinite(eb) ||
      !Number.isFinite(cr) ||
      !Number.isFinite(cg) ||
      !Number.isFinite(cb)
    ) {
      return { valid: false, reason: `non-finite RGB pixel at index ${i}` };
    }
    const le = luminance(er, eg, eb);
    const lc = luminance(cr, cg, cb);
    sumLumE += le;
    sumLumC += lc;
    sumRgbE[0] += Math.max(0, er);
    sumRgbE[1] += Math.max(0, eg);
    sumRgbE[2] += Math.max(0, eb);
    sumRgbC[0] += Math.max(0, cr);
    sumRgbC[1] += Math.max(0, cg);
    sumRgbC[2] += Math.max(0, cb);
    if (lc > 1e-6 || le > 1e-6) {
      absLog2.push(Math.abs(Math.log2(Math.max(le, 1e-7) / Math.max(lc, 1e-7))));
    }
    count += 1;
  }
  if (count < minPixels) {
    return { valid: false, reason: `insufficient masked pixels (${count} < ${minPixels})` };
  }
  absLog2.sort((a, b) => a - b);
  const p95AbsLog2 = absLog2.length ? absLog2[Math.floor(absLog2.length * 0.95)] : 0;
  const meanE = sumLumE / count;
  const meanC = sumLumC / count;
  const totE = Math.max(sumRgbE[0] + sumRgbE[1] + sumRgbE[2], 1e-9);
  const totC = Math.max(sumRgbC[0] + sumRgbC[1] + sumRgbC[2], 1e-9);
  const chromaE = [sumRgbE[0] / totE, sumRgbE[1] / totE, sumRgbE[2] / totE];
  const chromaC = [sumRgbC[0] / totC, sumRgbC[1] / totC, sumRgbC[2] / totC];
  const chromaErr = Math.hypot(
    chromaE[0] - chromaC[0],
    chromaE[1] - chromaC[1],
    chromaE[2] - chromaC[2]
  );
  return {
    valid: true,
    px: count,
    meanE,
    meanC,
    ratio: meanC > 1e-8 ? meanE / meanC : null,
    signedRelBias: meanC > 1e-8 ? (meanE - meanC) / meanC : 0,
    p95AbsLog2,
    chromaE,
    chromaC,
    chromaErr
  };
}

/**
 * Audits `< 0.35 m` 32-bit Visibility Bitmask (`VBAO`) + Conditional Range-Split Multi-Bounce Ratio `W_micro(rho)`.
 * Catches:
 *   1. Thin-blocker (`< 10 cm` table legs, pipes, foliage stems) horizon-angle infinite-wall dark halos;
 *   2. `[0.15, 0.35 m]` screen-probe + micro-AO overlap double-darkening.
 */
export function detectThinBlockerOcclusion(
  { engineDiffInd, cyclesDiffInd, thinShadowMask, overlapBandMask = null },
  options = {}
) {
  const minPixels = options.minPixels ?? 8;
  const maxThinBiasRel = options.maxThinBiasRel ?? 0.08;
  const maxOverlapBiasRel = options.maxOverlapBiasRel ?? 0.06;
  const maxP95AbsLog2 = options.maxP95AbsLog2 ?? 0.35;

  const thin = summarizeRgbRegion(engineDiffInd, cyclesDiffInd, thinShadowMask, minPixels);
  if (!thin.valid) {
    return { status: "INVALID", reason: `thinShadowMask: ${thin.reason}` };
  }
  let overlap = null;
  if (overlapBandMask) {
    overlap = summarizeRgbRegion(engineDiffInd, cyclesDiffInd, overlapBandMask, minPixels);
    if (!overlap.valid) {
      return { status: "INVALID", reason: `overlapBandMask: ${overlap.reason}` };
    }
  }

  const thinOk = Math.abs(thin.signedRelBias) <= maxThinBiasRel && thin.p95AbsLog2 <= maxP95AbsLog2;
  const overlapOk =
    overlap === null ||
    (Math.abs(overlap.signedRelBias) <= maxOverlapBiasRel && overlap.p95AbsLog2 <= maxP95AbsLog2);

  return {
    status: thinOk && overlapOk ? "PASS" : "FAIL",
    metrics: {
      thinPx: thin.px,
      thinRatio: thin.ratio === null ? null : round4(thin.ratio),
      thinSignedRelBias: round4(thin.signedRelBias),
      thinP95AbsLog2: round4(thin.p95AbsLog2),
      overlapPx: overlap ? overlap.px : 0,
      overlapRatio: overlap && overlap.ratio !== null ? round4(overlap.ratio) : null,
      overlapSignedRelBias: overlap ? round4(overlap.signedRelBias) : null,
      overlapP95AbsLog2: overlap ? round4(overlap.p95AbsLog2) : null
    }
  };
}

/**
 * Audits directional `Bitmask-GGX` Specular Cone Occlusion (Phenomenon #9 `specular-occlusion`).
 * Verifies simultaneously that:
 *   1. Grazing rays reflecting INTO an occluded `< 16 px` crevice are suppressed (no `octFiltered` / Lagarde leak);
 *   2. Grazing rays next to the crevice reflecting AWAY toward an open window/sky are NOT falsely darkened.
 */
export function detectDirectionalSpecularOcclusion(
  { engineSpecInd, cyclesSpecInd, intoCreviceMask, towardWindowMask },
  options = {}
) {
  const minPixels = options.minPixels ?? 8;
  const maxCreviceRelLeak = options.maxCreviceRelLeak ?? 0.12;
  const maxWindowBiasRel = options.maxWindowBiasRel ?? 0.10;
  const minDirectionalContrast = options.minDirectionalContrast ?? 6.0;

  const crevice = summarizeRgbRegion(engineSpecInd, cyclesSpecInd, intoCreviceMask, minPixels);
  if (!crevice.valid) {
    return { status: "INVALID", reason: `intoCreviceMask: ${crevice.reason}` };
  }
  const windowReg = summarizeRgbRegion(engineSpecInd, cyclesSpecInd, towardWindowMask, minPixels);
  if (!windowReg.valid) {
    return { status: "INVALID", reason: `towardWindowMask: ${windowReg.reason}` };
  }
  if (windowReg.meanC <= 1e-6) {
    return { status: "INVALID", reason: "towardWindowMask reference specular radiance is zero" };
  }

  // Normalize crevice leak against the unoccluded open-window grazing specular scale.
  const creviceExcessOverCycles = Math.max(0, crevice.meanE - crevice.meanC) / windowReg.meanC;
  const directionalContrast = windowReg.meanE / Math.max(crevice.meanE, 1e-6);
  const windowOk = Math.abs(windowReg.signedRelBias) <= maxWindowBiasRel;
  const creviceOk =
    creviceExcessOverCycles <= maxCreviceRelLeak && directionalContrast >= minDirectionalContrast;

  return {
    status: creviceOk && windowOk ? "PASS" : "FAIL",
    metrics: {
      crevicePx: crevice.px,
      windowPx: windowReg.px,
      creviceMeanEngine: round4(crevice.meanE),
      creviceMeanCycles: round4(crevice.meanC),
      creviceNormalizedLeak: round4(creviceExcessOverCycles),
      windowRatio: round4(windowReg.ratio ?? 0),
      windowSignedRelBias: round4(windowReg.signedRelBias),
      directionalContrast: round4(Math.min(directionalContrast, 9999))
    }
  };
}

/**
 * Audits Split-Regime Dual-Lobe Clearcoat + Base reflection transport (Phenomenon #8 `clearcoat`).
 * Simultaneously checks luminance energy and normalized RGB chromaticity on both the sharp dielectric
 * coat highlight core and the normal-tilted chromatic metallic/glossy base flank.
 */
export function detectDualLobeClearcoatSeparation(
  { engineSpecInd, cyclesSpecInd, coatHighlightMask, tiltedBaseFlankMask },
  options = {}
) {
  const minPixels = options.minPixels ?? 8;
  const maxRelLumBias = options.maxRelLumBias ?? 0.12;
  const maxChromaError = options.maxChromaError ?? 0.035;

  const coat = summarizeRgbRegion(engineSpecInd, cyclesSpecInd, coatHighlightMask, minPixels);
  if (!coat.valid) {
    return { status: "INVALID", reason: `coatHighlightMask: ${coat.reason}` };
  }
  const base = summarizeRgbRegion(engineSpecInd, cyclesSpecInd, tiltedBaseFlankMask, minPixels);
  if (!base.valid) {
    return { status: "INVALID", reason: `tiltedBaseFlankMask: ${base.reason}` };
  }

  const coatOk = Math.abs(coat.signedRelBias) <= maxRelLumBias && coat.chromaErr <= maxChromaError;
  const baseOk = Math.abs(base.signedRelBias) <= maxRelLumBias && base.chromaErr <= maxChromaError;

  return {
    status: coatOk && baseOk ? "PASS" : "FAIL",
    metrics: {
      coatPx: coat.px,
      coatRatio: coat.ratio === null ? null : round4(coat.ratio),
      coatSignedRelBias: round4(coat.signedRelBias),
      coatChromaError: round4(coat.chromaErr),
      basePx: base.px,
      baseRatio: base.ratio === null ? null : round4(base.ratio),
      baseSignedRelBias: round4(base.signedRelBias),
      baseChromaError: round4(base.chromaErr)
    }
  };
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale3(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function len3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function norm3(a) {
  const l = len3(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

export function projectPinholePx(worldPt, cameraPos, width, height, fovYRad) {
  const fy = (0.5 * height) / Math.tan(0.5 * fovYRad);
  const z = cameraPos[2] - worldPt[2];
  const x = worldPt[0] - cameraPos[0];
  const y = worldPt[1] - cameraPos[1];
  return [width * 0.5 + (x / z) * fy, height * 0.5 - (y / z) * fy];
}

/**
 * Closed-form V2 Paraxial Curvature-Velocity Magnification Jacobian (`R9`) virtual 3D point in frame `t-1`.
 * Coupled mirror-maker focal distance `d_eff(kappa)` + optical magnification `M(kappa) = d_eff / d_hit`
 * applied to Galilean relative target motion `(I - 2 n n^T) (delta_p - delta_r)` in the reflector's rest frame.
 */
export function computeParaxialCurvatureVirtualPoint({
  cameraCur,
  reflectorPosCur,
  reflectorPosPrev = reflectorPosCur,
  normalCur,
  curvatureKappa = 0,
  targetPosCur,
  targetPosPrev = targetPosCur
}) {
  const camToSurf = sub3(reflectorPosCur, cameraCur);
  const dS = Math.max(len3(camToSurf), 1e-5);
  const surfToTarget = sub3(targetPosCur, reflectorPosCur);
  const dHit = Math.max(len3(surfToTarget), 1e-5);
  const viewDir = scale3(camToSurf, -1 / dS);
  const n = norm3(normalCur);
  const cosTheta = Math.max(dot3(n, viewDir), 0.15);

  const u = 1 + (2 * dHit * curvatureKappa) / cosTheta;
  const regDenom = (u < 0 ? -1 : 1) * Math.max(Math.abs(u), 0.25);
  const dEff = dHit / regDenom;
  const magnification = dEff / dHit;

  const dp = sub3(targetPosPrev, targetPosCur);
  const reflectorDelta = sub3(reflectorPosPrev, reflectorPosCur);
  // Galilean invariance in the reflector rest frame: translating a flat mirror parallel to its plane leaves
  // the virtual image stationary (0 px), while a normal shift moves it by 2*(n·delta_r)*n.
  const dpRel = sub3(dp, reflectorDelta);
  const dpReflected = sub3(dpRel, scale3(n, 2 * dot3(dpRel, n)));

  const baseVirtual = add3(cameraCur, scale3(camToSurf, (dS + dEff) / dS));
  return add3(add3(baseVirtual, reflectorDelta), scale3(dpReflected, magnification));
}

/**
 * Independent T0 3D Fermat optical path-length minimizer (`min |X - C| + |P - X|`) for either a flat plane
 * `z = planeZ` (`reflectorRadius = Infinity`) or a convex outer sphere of radius `R` centered at `reflectorCenter`.
 */
export function solveExactFermatReflectionPoint({
  cameraPos,
  targetPos,
  reflectorCenter = [0, 0, 0],
  reflectorRadius = Infinity
}) {
  if (!Number.isFinite(reflectorRadius) || reflectorRadius > 1e5) {
    const planeZ = reflectorCenter[2];
    const mirroredTarget = [targetPos[0], targetPos[1], 2 * planeZ - targetPos[2]];
    const dz = cameraPos[2] - mirroredTarget[2];
    const t = (cameraPos[2] - planeZ) / (Math.abs(dz) > 1e-9 ? dz : 1e-9);
    return add3(cameraPos, scale3(sub3(mirroredTarget, cameraPos), t));
  }

  const R = reflectorRadius;
  let bestTheta = 0;
  let bestPhi = 0;
  let bestPoint = [reflectorCenter[0], reflectorCenter[1], reflectorCenter[2] + R];

  const searchGrid = (tCenter, pCenter, halfSpan, steps) => {
    let minPath = Infinity;
    for (let it = 0; it <= steps; it++) {
      const th = tCenter - halfSpan + (2 * halfSpan * it) / steps;
      const sinT = Math.sin(th);
      const cosT = Math.cos(th);
      for (let ip = 0; ip <= steps; ip++) {
        const ph = pCenter - halfSpan + (2 * halfSpan * ip) / steps;
        const cosP = Math.cos(ph);
        const pt = [
          reflectorCenter[0] + R * sinT * cosP,
          reflectorCenter[1] + R * Math.sin(ph),
          reflectorCenter[2] + R * cosT * cosP
        ];
        const pathLen = len3(sub3(pt, cameraPos)) + len3(sub3(targetPos, pt));
        if (pathLen < minPath) {
          minPath = pathLen;
          bestTheta = th;
          bestPhi = ph;
          bestPoint = pt;
        }
      }
    }
  };

  searchGrid(0, 0, 0.85, 80);
  searchGrid(bestTheta, bestPhi, 0.03, 50);
  searchGrid(bestTheta, bestPhi, 0.001, 50);
  searchGrid(bestTheta, bestPhi, 0.00003, 40);
  return bestPoint;
}

/**
 * Evaluates a batch of flat/curved + camera/target motion cases against exact 3D Fermat reflection truth (`R9`).
 */
export function evaluateCurvedVirtualMotion(cases, options = {}) {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fovYRad = options.fovYRad ?? (50 * Math.PI) / 180;
  const maxEpePx = options.maxEpePx ?? 0.25;

  if (!Array.isArray(cases) || cases.length === 0) {
    return { status: "INVALID", reason: "cases array must be non-empty" };
  }

  const results = [];
  let worstEpe = 0;
  for (const item of cases) {
    const centerCur = item.reflectorCenterCur ?? [0, 0, 0];
    const centerPrev = item.reflectorCenterPrev ?? centerCur;
    const R = item.reflectorRadius ?? Infinity;
    const xCur = solveExactFermatReflectionPoint({
      cameraPos: item.cameraCur,
      targetPos: item.targetCur,
      reflectorCenter: centerCur,
      reflectorRadius: R
    });
    const xPrevTrue = solveExactFermatReflectionPoint({
      cameraPos: item.cameraPrev,
      targetPos: item.targetPrev,
      reflectorCenter: centerPrev,
      reflectorRadius: R
    });
    const truePrevPx = projectPinholePx(xPrevTrue, item.cameraPrev, width, height, fovYRad);

    let predPrevPx = item.predictedPrevPx ?? null;
    if (!predPrevPx) {
      const normalCur = !Number.isFinite(R) || R > 1e5 ? [0, 0, 1] : norm3(sub3(xCur, centerCur));
      const kappa = !Number.isFinite(R) || R > 1e5 ? 0 : 1 / R;
      const xPrevReflector = add3(xCur, sub3(centerPrev, centerCur));
      const pVirtPrev = computeParaxialCurvatureVirtualPoint({
        cameraCur: item.cameraCur,
        reflectorPosCur: xCur,
        reflectorPosPrev: xPrevReflector,
        normalCur,
        curvatureKappa: kappa,
        targetPosCur: item.targetCur,
        targetPosPrev: item.targetPrev
      });
      predPrevPx = projectPinholePx(pVirtPrev, item.cameraPrev, width, height, fovYRad);
    }
    if (!Number.isFinite(predPrevPx[0]) || !Number.isFinite(predPrevPx[1])) {
      return { status: "INVALID", reason: `non-finite predictedPrevPx in case ${item.id ?? "unnamed"}` };
    }
    const epePx = Math.hypot(predPrevPx[0] - truePrevPx[0], predPrevPx[1] - truePrevPx[1]);
    worstEpe = Math.max(worstEpe, epePx);
    results.push({
      id: item.id ?? `case-${results.length}`,
      truePrevPx: [round4(truePrevPx[0]), round4(truePrevPx[1])],
      predictedPrevPx: [round4(predPrevPx[0]), round4(predPrevPx[1])],
      epePx: round4(epePx)
    });
  }

  return {
    status: worstEpe <= maxEpePx ? "PASS" : "FAIL",
    metrics: {
      cases: results.length,
      maxAllowedEpePx: maxEpePx,
      worstEpePx: round4(worstEpe)
    },
    results
  };
}
