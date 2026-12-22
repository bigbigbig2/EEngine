import test from "node:test";
import assert from "node:assert/strict";
import {
  CAPTURE_TAP_IDS,
  armCaptureTaps,
  captureTapArmed,
  captureTapRecord,
  captureTapState,
  clearCaptureTaps,
} from "../../.test-dist/devtools/CaptureTaps.js";
import { ECP_AOV_CHANNELS, ECP_PRODUCT_CATALOG } from "../../.test-dist/devtools/EcpAuditReadback.js";
import { NATIVE_SCOPE_CATALOG } from "../../.test-dist/devtools/NativeScopeCatalog.js";
import { findOracle, oracles } from "../../../tools/gpu-oracle/registry.mjs";
import {
  TSR_CAPTURE_WGSL,
  TSR_EDGE_PATCH_WGSL,
  TSR_METRICS_WGSL,
  TSR_MULTISCALE_FAMILIES,
  TSR_WRITER_A_WGSL,
  TSR_WRITER_B_WGSL,
  runFinalPixelTemporalMatrixGpuOracle,
  runFinalPixelTsrBaselineMatrixGpuOracle,
  runFinalPixelTsrMultiscaleMatrixGpuOracle,
  runFinalPixelTsrParityMatrixGpuOracle,
} from "../oracle/final-pixel-temporal-matrix-gpu.mjs";
import {
  applySyntheticUnsharpHalo,
  evaluateTsrCandidateGates,
  measureEdgeWobbleRms,
  measureFlatNoiseGain,
  measureSlantedEdgeIso12233,
} from "../oracle/lib/tsr-slanted-edge-metrics.mjs";
import { TSR2_FSR3_ADAPTER_WGSL } from "../oracle/lib/tsr2-fsr3-adapter.mjs";

function makeSlantedEdgePatch(width, height, blurRadius = 0) {
  const raw = new Float32Array(width * height);
  const slope = Math.tan((5 * Math.PI) / 180);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let sy = 0; sy < 8; sy++) {
        const py = y + (sy + 0.5) / 8;
        const edgeX = width * 0.5 + (py - height * 0.5) * slope;
        for (let sx = 0; sx < 8; sx++) {
          const px = x + (sx + 0.5) / 8;
          acc += px >= edgeX ? 1.35 : 0.15;
        }
      }
      raw[y * width + x] = acc / 64;
    }
  }
  if (blurRadius <= 0) {
    return raw;
  }
  const out = new Float32Array(raw.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let dy = -blurRadius; dy <= blurRadius; dy++) {
        const yy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -blurRadius; dx <= blurRadius; dx++) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += raw[yy * width + xx];
          count++;
        }
      }
      out[y * width + x] = sum / count;
    }
  }
  return out;
}

test("CaptureTaps and EcpAuditReadback register taa.output / post_taa_hdr with 0 B when unarmed", () => {
  clearCaptureTaps();
  assert.deepEqual(CAPTURE_TAP_IDS, ["taa.input", "taa.output", "physical.composite", "present.input"]);
  assert.equal(captureTapArmed("taa.output"), false);
  assert.equal(captureTapArmed("physical.composite"), false);
  assert.equal(ECP_PRODUCT_CATALOG.physical_composite.resolution, "output");
  assert.equal(captureTapState().stagingBytes, 0);
  assert.match(captureTapRecord("taa.output").reason ?? "", /not armed/);

  const st = armCaptureTaps(["taa.input", "taa.output"]);
  assert.equal(st.armed, true);
  assert.deepEqual(st.taps, ["taa.input", "taa.output"]);
  assert.equal(captureTapArmed("taa.input"), true);
  assert.equal(captureTapArmed("taa.output"), true);
  assert.match(captureTapRecord("taa.output").reason ?? "", /no frame committed/);

  const cleared = clearCaptureTaps();
  assert.equal(cleared.armed, false);
  assert.equal(cleared.stagingBytes, 0);

  assert.ok(ECP_AOV_CHANNELS.includes("post_taa_hdr"));
  const desc = ECP_PRODUCT_CATALOG.post_taa_hdr;
  assert.equal(desc.owner, "temporal");
  assert.equal(desc.resolution, "output");
  assert.equal(desc.alteredWorkload, true);
});

test("NativeScopeCatalog registers unique Scope 375 for Temporal/NativeTSR block shading", () => {
  const seenIds = new Set();
  const seenNames = new Set();
  for (const s of NATIVE_SCOPE_CATALOG) {
    assert.equal(seenIds.has(s.id), false, `duplicate scope id ${s.id}`);
    assert.equal(seenNames.has(`${s.owner}::${s.name}`), false, `duplicate scope ${s.owner}/${s.name}`);
    seenIds.add(s.id);
    seenNames.add(`${s.owner}::${s.name}`);
  }
  const blockScope = NATIVE_SCOPE_CATALOG.find((s) => s.id === 375);
  assert.ok(blockScope, "Scope 375 must exist");
  assert.equal(blockScope.owner, "NativeTaaRuntime");
  assert.equal(blockScope.name, "Temporal/NativeTSR block shading");
});

test("T-SR0 multi-scale oracle exports, registry entries, and WebGPU <=4 storage-texture stage limits hold", () => {
  assert.equal(TSR_MULTISCALE_FAMILIES.length, 7);
  assert.equal(TSR_MULTISCALE_FAMILIES[6], "same-owner-disocclusion-creep-slanted-edge");
  assert.equal(typeof runFinalPixelTemporalMatrixGpuOracle, "function");
  assert.equal(typeof runFinalPixelTsrMultiscaleMatrixGpuOracle, "function");
  assert.equal(typeof runFinalPixelTsrBaselineMatrixGpuOracle, "function");
  assert.equal(typeof runFinalPixelTsrParityMatrixGpuOracle, "function");

  for (const name of [
    "final-pixel-temporal-matrix",
    "final-pixel-tsr-baseline-matrix",
    "final-pixel-tsr-v2-parity-matrix",
  ]) {
    const entry = findOracle(name);
    assert.ok(entry, `missing oracle registry entry ${name}`);
    assert.ok(oracles.includes(entry));
  }

  for (const [label, wgsl] of [
    ["TSR_WRITER_A_WGSL", TSR_WRITER_A_WGSL],
    ["TSR_WRITER_B_WGSL", TSR_WRITER_B_WGSL],
    ["TSR_METRICS_WGSL", TSR_METRICS_WGSL],
    ["TSR_CAPTURE_WGSL", TSR_CAPTURE_WGSL],
    ["TSR_EDGE_PATCH_WGSL", TSR_EDGE_PATCH_WGSL],
  ]) {
    const storageTexMatches = wgsl.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? [];
    assert.ok(
      storageTexMatches.length <= 4,
      `${label} uses ${storageTexMatches.length} write-only storage textures (> WebGPU default 4)`,
    );
  }
});

test("ISO 12233 slanted-edge MTF50 + Overshoot and evaluateTsrCandidateGates fire all negative controls", () => {
  const W = 128;
  const H = 256;
  const sharpPatch = makeSlantedEdgePatch(W, H, 0);
  const blur1Patch = makeSlantedEdgePatch(W, H, 1);
  const blur2Patch = makeSlantedEdgePatch(W, H, 2);
  const haloPatch = applySyntheticUnsharpHalo(sharpPatch, W, H, 0.65);

  const sharp = measureSlantedEdgeIso12233(sharpPatch, W, H);
  const blur1 = measureSlantedEdgeIso12233(blur1Patch, W, H);
  const blur2 = measureSlantedEdgeIso12233(blur2Patch, W, H);
  const halo = measureSlantedEdgeIso12233(haloPatch, W, H);

  assert.ok(Math.abs(sharp.angleDeg - 5.0) < 0.35, `expected ~5 deg slant, got ${sharp.angleDeg}`);
  assert.equal(sharp.ringingPass, true);
  assert.ok(sharp.ringingRatio <= 0.03, `clean box-integrated edge ringing ${sharp.ringingRatio} > 0.03`);
  assert.ok(sharp.mtf50CyclesPerPx > blur1.mtf50CyclesPerPx);
  assert.ok(blur1.mtf50CyclesPerPx > blur2.mtf50CyclesPerPx);

  // Negative Control: unsharp halo artificially inflates MTF50 while tripping Overshoot > 3%
  assert.ok(halo.mtf50CyclesPerPx > sharp.mtf50CyclesPerPx);
  assert.equal(halo.ringingPass, false);
  assert.ok(halo.ringingRatio > 0.03);

  const makeSeries = (overrides = {}) =>
    Array.from({ length: 80 }, () =>
      Array.from({ length: 8 }, () => ({
        hdr: 0.04,
        display: 0.02,
        peak: 0.12,
        phase: 0.015,
        energy: 0.001,
        signedEnergy: 0.001,
        trail: 0.02,
        ...overrides,
      })),
    );

  const baseRef = makeSeries();
  const passVerdict = evaluateTsrCandidateGates({
    familyName: "clean",
    candidateSeries: makeSeries(),
    referenceSeries: baseRef,
    candidateEdge: sharp,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(passVerdict.passed, true);

  // 1. Overshoot > 3% negative control
  const haloVerdict = evaluateTsrCandidateGates({
    familyName: "halo",
    candidateSeries: makeSeries(),
    referenceSeries: baseRef,
    candidateEdge: halo,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(haloVerdict.passed, false);
  assert.ok(haloVerdict.failures.some((f) => f.includes("overshoot")));

  // 2. Blur / no-history MTF50 loss negative control
  const blurVerdict = evaluateTsrCandidateGates({
    familyName: "blur",
    candidateSeries: makeSeries(),
    referenceSeries: baseRef,
    candidateEdge: blur2,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(blurVerdict.passed, false);
  assert.ok(blurVerdict.failures.some((f) => f.includes("mtf50")));

  // 3. Signed energy darkening bias (-7% HDR darkening R5) negative control
  const darkVerdict = evaluateTsrCandidateGates({
    familyName: "hdr-darkening",
    candidateSeries: makeSeries({ signedEnergy: -0.025 }),
    referenceSeries: baseRef,
    candidateEdge: sharp,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(darkVerdict.passed, false);
  assert.ok(darkVerdict.failures.some((f) => f.includes("signedEnergyBias")));

  // 4. Same-owner disocclusion wake / 1-frame lag trail spike negative control
  const wakeVerdict = evaluateTsrCandidateGates({
    familyName: "same-owner-wake",
    candidateSeries: makeSeries({ hdr: 0.18, trail: 0.14 }),
    referenceSeries: baseRef,
    candidateEdge: sharp,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(wakeVerdict.passed, false);
  assert.ok(wakeVerdict.failures.some((f) => f.includes("/trail:")));

  // 5. Moving slanted-edge MTF50 collapse (stationary edge sharp, moving edge blurred) negative control
  const movingBlurVerdict = evaluateTsrCandidateGates({
    familyName: "moving-blur",
    candidateSeries: makeSeries(),
    referenceSeries: baseRef,
    candidateEdge: sharp,
    referenceEdge: sharp,
    native1xEdge: sharp,
    candidateMovingEdge: blur2,
    referenceMovingEdge: sharp,
    native1xMovingEdge: sharp,
  });
  assert.equal(movingBlurVerdict.passed, false);
  assert.ok(movingBlurVerdict.failures.some((f) => f.includes("movingSlantedEdge/mtf50")));

  // 6. V4 strict absolute signedEnergyBias: even if FSR3 reference drifts by -4%, candidate at -2.5% MUST FAIL!
  const strictBiasVerdict = evaluateTsrCandidateGates({
    familyName: "v4-strict-bias",
    candidateSeries: makeSeries({ signedEnergy: -0.025 }),
    referenceSeries: makeSeries({ signedEnergy: -0.04 }),
    candidateEdge: sharp,
    referenceEdge: sharp,
    native1xEdge: sharp,
  });
  assert.equal(strictBiasVerdict.passed, false);
  assert.ok(strictBiasVerdict.failures.some((f) => f.includes("signedEnergyBias")));

  // 7. V4 flat NoiseGain detector: clean patch == 1.0x PASS, unsharp-amplified noisy patch > 1.05x FAIL.
  const nw = 64, nh = 64;
  const noisy = new Float32Array(nw * nh);
  let seed = 1337;
  for (let i = 0; i < noisy.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    noisy[i] = 0.5 + ((seed / 2 ** 32) - 0.5) * 0.14;
  }
  const cleanNg = measureFlatNoiseGain(noisy, noisy, nw, nh);
  assert.equal(cleanNg.noiseGainPass, true);
  assert.equal(cleanNg.noiseGain, 1.0);
  const boostedNg = measureFlatNoiseGain(applySyntheticUnsharpHalo(noisy, nw, nh, 0.5), noisy, nw, nh);
  assert.equal(boostedNg.noiseGainPass, false);
  assert.ok(boostedNg.noiseGain > 1.15);

  // 8. V4 0.25 px/f EdgeWobbleRMS detector: smooth analytic edge -> 0.000 PASS; integer-snapped crawl -> > 0.03 FAIL.
  const ew = 96, eh = 128;
  const slope = Math.tan((5 * Math.PI) / 180);
  const makeMovingFrame = (shift, snapToInt) => {
    const arr = new Float32Array(ew * eh);
    const effShift = snapToInt ? Math.round(shift) : shift;
    for (let y = 0; y < eh; y++) {
      for (let x = 0; x < ew; x++) {
        let s = 0;
        for (let sy = 0; sy < 8; sy++) {
          const py = y + (sy + 0.5) / 8;
          const ex = ew * 0.5 + effShift + (py - eh * 0.5) * slope;
          for (let sx = 0; sx < 8; sx++) s += x + (sx + 0.5) / 8 >= ex ? 1.35 : 0.15;
        }
        arr[y * ew + x] = s / 64;
      }
    }
    return arr;
  };
  const smoothSeq = Array.from({ length: 12 }, (_, t) => makeMovingFrame(t * 0.25, false));
  const crawlSeq = Array.from({ length: 12 }, (_, t) => makeMovingFrame(t * 0.25, true));
  const smoothWobble = measureEdgeWobbleRms(smoothSeq, ew, eh, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: ew * 0.5 });
  const crawlWobble = measureEdgeWobbleRms(crawlSeq, ew, eh, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: ew * 0.5 });
  assert.equal(smoothWobble.wobblePass, true);
  assert.ok(smoothWobble.edgeWobbleRms < 0.008);
  assert.ok(smoothWobble.esfTemporalRms < 0.003);
  assert.equal(crawlWobble.wobblePass, false);
  assert.ok(crawlWobble.edgeWobbleRms > 0.03);

  // 9. V6 validation-only T-SR2 adapter respects WebGPU Core limits (<=4 storage textures).
  const adapterWriteTex = TSR2_FSR3_ADAPTER_WGSL.match(/texture_storage_2d<[^>]+,\s*write>/g) ?? [];
  assert.ok(adapterWriteTex.length <= 4, `TSR2 adapter uses ${adapterWriteTex.length} storage textures`);
});
