// Self-calibration & regression tests for the 2026-12-11 diagnostics & validation system upgrade:
// - FSR3 / multi-resolution plane resampling & velocity vector scaling (lib/resample.mjs)
// - Motion-compensated inter-frame shimmer / boiling detector (detectors/temporal.mjs)
// - Exact deferred term_* & local-light physical attribution separation (attribution/physical.mjs)
// - T0 participating-media / volumetric & wet-surface physical truth oracle (oracles/t0-analytic-volume.mjs)
// - Continuous dynamic video trajectory spline & CLI configuration (video-parity.mjs)
import test from "node:test";
import assert from "node:assert/strict";
import { resamplePlane } from "../diagnostics/lib/resample.mjs";
import { detectMotionShimmer } from "../diagnostics/detectors/temporal.mjs";
import { attributeRegion, componentPlanes } from "../diagnostics/attribution/physical.mjs";
import {
  analyticUniformVolumeBeam,
  effectiveWetSurfaceMaterial,
  evaluatePhase,
  exponentialHeightFogMedium,
  exportVolumeGridForCycles,
  grid3DMedium,
  integrateVolumeRay
} from "../diagnostics/oracles/t0-analytic-volume.mjs";
import { buildBvh } from "../diagnostics/lib/bvh.mjs";
import { evaluateCameraTrajectory, parseVideoArgs, resolveDynamicsPatch } from "../diagnostics/video-parity.mjs";

test("resamplePlane: FSR3 internal->display upsampling preserves linear gradients and scales pixel velocity", () => {
  const srcW = 64, srcH = 36, dstW = 96, dstH = 54; // 0.667x FSR3 Balanced ratio
  const srcVel = new Float32Array(srcW * srcH * 2);
  const srcHdr = new Float32Array(srcW * srcH * 3);
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      const i = y * srcW + x;
      srcVel[i * 2] = 4.0;
      srcVel[i * 2 + 1] = -2.0;
      srcHdr[i * 3] = x / srcW;
      srcHdr[i * 3 + 1] = y / srcH;
      srcHdr[i * 3 + 2] = 0.5;
    }
  }
  const upVel = resamplePlane(srcVel, srcW, srcH, dstW, dstH, 2, {
    scaleValues: [dstW / srcW, dstH / srcH]
  });
  assert.equal(upVel.length, dstW * dstH * 2);
  assert.ok(Math.abs(upVel[0] - 6.0) < 1e-5, `scaled vx=${upVel[0]} expected 6.0`);
  assert.ok(Math.abs(upVel[1] - -3.0) < 1e-5, `scaled vy=${upVel[1]} expected -3.0`);

  const upHdr = resamplePlane(srcHdr, srcW, srcH, dstW, dstH, 3);
  const mid = (Math.floor(dstH / 2) * dstW + Math.floor(dstW / 2)) * 3;
  assert.ok(Math.abs(upHdr[mid] - 0.5) < 0.03);
  assert.ok(Math.abs(upHdr[mid + 1] - 0.5) < 0.03);
  assert.ok(Math.abs(upHdr[mid + 2] - 0.5) < 1e-6);

  // Integer IDs default to nearest-neighbor without fractional blending.
  const ids = new Uint32Array([10, 20, 30, 40]);
  const upIds = resamplePlane(ids, 2, 2, 4, 4, 1);
  for (const v of upIds) assert.ok([10, 20, 30, 40].includes(v));
});

test("detectMotionShimmer: zero false alarm under smooth textured camera pan; monotonic under alternating boiling", () => {
  const W = 96, H = 64, N = W * H, T = 8;
  const vx = 3, vy = 1;
  const makeSequence = (boilAmp = 0) => {
    const frames = [];
    for (let t = 0; t < T; t++) {
      const hdr = new Float32Array(N * 3);
      const dist = new Float32Array(N).fill(10);
      const velocity = new Float32Array(N * 2);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          velocity[i * 2] = vx;
          velocity[i * 2 + 1] = vy;
          // World-locked pattern moving by (vx, vy) pixels per frame on screen: wx = x - vx*t, wy = y - vy*t.
          const wx = x - vx * t, wy = y - vy * t;
          let v = 0.35 + 0.2 * Math.sin(wx * 0.25) * Math.cos(wy * 0.2);
          if (boilAmp > 0 && x >= 28 && x <= 68 && y >= 16 && y <= 48) {
            const sign = (t % 2 === 0 ? 1 : -1) * ((x + y) % 2 === 0 ? 1 : -1);
            v *= Math.pow(2, sign * boilAmp);
          }
          hdr[i * 3] = v;
          hdr[i * 3 + 1] = v * 0.96;
          hdr[i * 3 + 2] = v * 0.9;
        }
      }
      frames.push({ hdr, dist, velocity });
    }
    return frames;
  };

  const clean = detectMotionShimmer({ width: W, height: H, frames: makeSequence(0) });
  assert.ok(clean.metrics.shimmerLog2Rms < 0.005, `clean moving pattern RMS ${clean.metrics.shimmerLog2Rms}`);
  assert.equal(clean.metrics.hotspotPx, 0);
  assert.equal(clean.metrics.signFlipRate, 0);

  let prevRms = clean.metrics.shimmerLog2Rms;
  for (const amp of [0.15, 0.3, 0.5]) {
    const r = detectMotionShimmer({ width: W, height: H, frames: makeSequence(amp) });
    assert.ok(r.metrics.shimmerLog2Rms > prevRms, `amp ${amp}: ${r.metrics.shimmerLog2Rms} <= ${prevRms}`);
    prevRms = r.metrics.shimmerLog2Rms;
    if (amp >= 0.3) {
      assert.ok(r.metrics.hotspotPx > 200, `amp ${amp} hotspotPx=${r.metrics.hotspotPx}`);
      assert.ok(r.metrics.signFlipRate > 0.2, `amp ${amp} signFlipRate=${r.metrics.signFlipRate}`);
      assert.equal(r.findings[0].kind, "temporal-shimmer");
    }
  }
});

test("physical attribution: separates direct/local from gi/diffuse and routes local specular accurately", () => {
  const W = 32, H = 32, N = W * H;
  const mask = new Uint8Array(N).fill(1);
  const bbox = [0, 0, W - 1, H - 1];
  const fill = (v) => new Float32Array(N * 3).fill(v);
  const zero = () => new Float32Array(N * 3);

  // Case 1: 4-render truth with explicit localOnly -> local-light over-energy maps to direct/local, NOT gi/diffuse.
  const truth4 = {
    sunOnly: fill(0.2),
    localOnly: fill(0.15),
    diffuse: fill(0.55), // 0.2 sun + 0.15 local + 0.20 GI
    sunOnlyDiffuse: fill(0.2),
    glossy: fill(0.1),
    sunOnlyGlossy: fill(0.04),
    emit: zero()
  };
  const engOverLocal = {
    total: fill(0.91),
    sunDirect: fill(0.2),
    localDirect: fill(0.45), // 3x too bright local light
    localDiffuse: fill(0.45),
    indirectDiffuse: fill(0.2), // GI matches Cycles exactly (0.20)
    indirectSpecular: fill(0.06),
    emissive: zero()
  };
  let planes = componentPlanes({ n: N, engine: engOverLocal, truth: truth4 });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "direct/local");

  // Case 2: 2-render truth (no truth.localOnly) where a local light hotspot dominates GI diffuse -> direct/local.
  const truth2 = {
    sunOnly: fill(0.1),
    diffuse: fill(0.25),
    sunOnlyDiffuse: fill(0.1),
    glossy: fill(0.05),
    sunOnlyGlossy: fill(0.02),
    emit: zero()
  };
  const engHotspot2 = {
    total: fill(0.68),
    sunDirect: fill(0.1),
    localDirect: fill(0.5),
    localDiffuse: fill(0.5),
    indirectDiffuse: fill(0.05),
    indirectSpecular: fill(0.03),
    emissive: zero()
  };
  planes = componentPlanes({ n: N, engine: engHotspot2, truth: truth2 });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "direct/local");

  // Case 3: Local specular error (term_local - term_local_diff) routes into specular-other -> reflections/specular.
  const engLocalSpec = {
    total: fill(0.65),
    sunDirect: fill(0.1),
    localDirect: fill(0.45),
    localDiffuse: fill(0.1), // diffuse fine, local specular = 0.35 (way over 0.03)
    indirectDiffuse: fill(0.05),
    indirectSpecular: fill(0.03),
    emissive: zero()
  };
  planes = componentPlanes({ n: N, engine: engLocalSpec, truth: truth2 });
  assert.equal(attributeRegion({ width: W, planes, bbox, mask }).owner, "reflections/specular");
});

test("T0 participating-media oracle: phase normalization, closed-form slab identity, BVH light shafts & Cycles 3D export", () => {
  // 1. All phase functions integrate over 4*pi steradians (2*pi * int_{-1}^1 p(mu) dmu) to 1.0.
  const phases = [
    { kind: "isotropic" },
    { kind: "rayleigh" },
    { kind: "hg", g: 0.72 },
    { kind: "hg", g: -0.4 },
    { kind: "cornette-shanks", g: 0.65 },
    { kind: "dual-hg", g: 0.8, g2: -0.3, weight2: 0.25 }
  ];
  const K = 2000;
  for (const ph of phases) {
    let integral = 0;
    for (let i = 0; i < K; i++) {
      const mu = -1 + ((i + 0.5) * 2) / K;
      integral += evaluatePhase(mu, ph) * (2 / K) * 2 * Math.PI;
    }
    assert.ok(Math.abs(integral - 1) < 1e-4, `phase ${ph.kind} integral=${integral}`);
  }

  // 2. Uniform slab numerical integrator matches closed-form analytic solution to < 1e-12.
  const sigmaS = [0.03, 0.05, 0.08], sigmaA = [0.01, 0.01, 0.02];
  const sigmaT = sigmaS.map((s, i) => s + sigmaA[i]);
  const sunDir = [0, 0.8, 0.6], rayDir = [0, 0, 1];
  const sunE = [10, 9.5, 9], ambE = [1.2, 1.4, 1.8], bg = [0.4, 0.3, 0.2];
  const phase = { kind: "hg", g: 0.65 };
  const exact = analyticUniformVolumeBeam({
    distance: 25,
    sigmaS,
    sigmaA,
    sunIrradiance: sunE,
    ambientIrradiance: ambE,
    backgroundRadiance: bg,
    cosTheta: 0.6,
    phase
  });
  const num = integrateVolumeRay({
    origin: [0, 2, 0],
    dir: rayDir,
    tNear: 0,
    tFar: 25,
    medium: () => ({ sigmaS, sigmaT }),
    sunDirection: sunDir,
    sunIrradiance: sunE,
    ambientIrradiance: ambE,
    backgroundRadiance: bg,
    phase,
    steps: 64
  });
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(num.transmittance[c] - exact.transmittance[c]) < 1e-12);
    assert.ok(Math.abs(num.radiance[c] - exact.radiance[c]) < 1e-12);
  }

  // 3. BVH volumetric light-shaft shadow: roof blocking first half of the ray (z in [0, 10]) halves single-scattered sun shaft.
  const roof = new Float32Array([
    -10, 5, 0,  10, 5, 0,  10, 5, 10,
    -10, 5, 0,  10, 5, 10, -10, 5, 10
  ]);
  const bvh = buildBvh(roof);
  const unoccluded = integrateVolumeRay({
    origin: [0, 1, 0],
    dir: [0, 0, 1],
    tFar: 20,
    medium: () => ({ sigmaS: [0.001, 0.001, 0.001], sigmaT: [0.001, 0.001, 0.001] }),
    sunDirection: [0, 1, 0],
    sunIrradiance: [20, 20, 20],
    steps: 200
  });
  const shafted = integrateVolumeRay({
    origin: [0, 1, 0],
    dir: [0, 0, 1],
    tFar: 20,
    medium: () => ({ sigmaS: [0.001, 0.001, 0.001], sigmaT: [0.001, 0.001, 0.001] }),
    sunDirection: [0, 1, 0],
    sunIrradiance: [20, 20, 20],
    bvh,
    steps: 200
  });
  const ratio = shafted.inScattering[0] / unoccluded.inScattering[0];
  assert.ok(Math.abs(ratio - 0.5) < 0.02, `50% shadowed shaft ratio=${ratio}`);

  // 4. 3D Cycles volume grid export + trilinear reconstruction & wet-surface PBR mapping.
  const fog = exponentialHeightFogMedium({ baseDensity: 0.04, baseHeight: 0, falloffHeight: 10 });
  const exported = exportVolumeGridForCycles(null, { bounds: [-5, 0, -5, 5, 20, 5], dims: [16, 32, 16], medium: fog });
  const gridMed = grid3DMedium({ bounds: exported.meta.bounds, dims: exported.meta.dims, density: exported.density, albedo: exported.meta.albedo });
  assert.ok(Math.abs(gridMed(0, 5, 0).sigmaT[0] - fog(0, 5, 0).sigmaT[0]) < 1e-3);

  const dryStone = { baseColor: [0.5, 0.5, 0.5], roughness: 0.8, metallic: 0, clearcoat: 0 };
  const wetStone = effectiveWetSurfaceMaterial(dryStone, { wetness: 1.0, porosity: 0.6 });
  assert.ok(wetStone.baseColor[0] < dryStone.baseColor[0], "porous dielectric darkens when wet");
  assert.equal(wetStone.clearcoat, 1.0);
  const dryChrome = { baseColor: [0.9, 0.9, 0.9], roughness: 0.05, metallic: 1.0 };
  const wetChrome = effectiveWetSurfaceMaterial(dryChrome, { wetness: 1.0, porosity: 0.6 });
  assert.equal(wetChrome.baseColor[0], dryChrome.baseColor[0], "conductors do not darken via pore absorption");
});

test("video-parity: C1 camera trajectory spline & CLI args", () => {
  const parsed = parseVideoArgs(["--frames", "48", "--fps", "60", "--render-scale", "0.67", "--dynamics", "box"]);
  assert.equal(parsed.frames, 48);
  assert.equal(parsed.renderScale, 0.67);
  assert.deepEqual(resolveDynamicsPatch(parsed.dynamics), { shutterAuto: false, movingBox: true, alcoveLightOrbit: false });

  const kf = [
    { position: [0, 2, 0], target: [0, 2, -5] },
    { position: [4, 2, -4], target: [0, 2, -8] },
    { position: [8, 3, -8], target: [2, 2, -12] }
  ];
  assert.deepEqual(evaluateCameraTrajectory(kf, 0, 25).position, [0, 2, 0]);
  assert.deepEqual(evaluateCameraTrajectory(kf, 24, 25).position, [8, 3, -8]);
  const mid = evaluateCameraTrajectory(kf, 12, 25);
  assert.deepEqual(mid.position, [4, 2, -4]);
});
