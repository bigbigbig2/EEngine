// M0 Truth Ruler, Dynamic Automation & Hardware Roofline Calibration unit tests
// (docs/modules/M0-truth-and-roofline.md).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { knownAnswers, validateAnswers } from "../../engine/tests/oracle/k-cal0-stream-gpu.mjs";
import { CALIBRATION_PROTOCOL, deviceKey, validCalibration } from "../diagnostics/lib/device-calibration.mjs";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gate, parseParityArgs } from "../diagnostics/parity.mjs";
import { EVENTS, parseDynamicT1Args } from "../diagnostics/dynamic-t1.mjs";
import { auditMultiDomainTerms } from "../diagnostics/terms-check.mjs";
import { compareLivenessFrames, parseLivenessArgs } from "../diagnostics/liveness-check.mjs";
import {
  buildViewportContext,
  computeScopeRoofline,
  resolveGpuProfile
} from "../diagnostics/lib/roofline-model.mjs";
import { ADAPTERS } from "../diagnostics/browser/adapters.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("M0-1: Blender Cycles render.py is pure native Principled BSDF with zero OpenPBR approximation hacks", () => {
  const src = readFileSync(resolve(ROOT, "tools/diagnostics/oracles/t1-cycles/render.py"), "utf8");
  assert.doesNotMatch(src, /def openpbr_coat_tir_color/, "engine-side OpenPBR TIR approximation must be deleted");
  assert.doesNotMatch(src, /def openpbr_coat_base_roughness/, "engine-side OpenPBR coat roughness hack must be deleted");
  assert.match(src, /"materialModel":\s*"blender-native-principled-pure"/, "meta.json must stamp pure Cycles material model");
  assert.match(src, /ShaderNodeBsdfPrincipled/, "pure native Principled BSDF must be wired");
});

test("M0-1b: parity.mjs automated gate does not block on missing human scorecard when scorecardAllPass is false", () => {
  const thresholds = JSON.parse(
    readFileSync(resolve(ROOT, "validation/labs/proving-ground/pg-lighting-parity/thresholds.json"), "utf8")
  );
  assert.equal(thresholds.parity.scorecardAllPass, false);
  assert.equal(thresholds.parity.jodMin, 9.5);
  assert.equal(thresholds.parity.flipMeanMax, 0.05);
  assert.equal(thresholds.parity.flipBelow01Min, 0.9);

  const passingPose = {
    id: "hall",
    metrics: {
      displaySelfCheck: { pass: true, maxDiff: 0, excludedTransparentFraction: 0 },
      engine: { jod: 9.7, flipMean: 0.03, flipMedian: 0.02, pixelsBelow0_1: 0.96 }
    }
  };
  const automated = gate({ requested: ["hall"], poses: [passingPose] }, thresholds.parity, null);
  assert.equal(automated.status, "PASS", "automated gate must PASS when metrics pass and scorecard is optional");
  assert.equal(automated.poses[0].checks.scorecard, "INFO");

  const forcedCard = gate({ requested: ["hall"], poses: [passingPose] }, thresholds.parity, null, { requireScorecard: true });
  assert.equal(forcedCard.status, "PENDING", "explicit --require-scorecard still requires scorecard");

  const parsed = parseParityArgs(["--case", "pg-m0-calibration", "--reference", "--require-scorecard"]);
  assert.equal(parsed.reference, true);
  assert.equal(parsed.requireScorecard, true);
});

test("M0-3: terms-check auditMultiDomainTerms validates finiteness, non-negativity, and detects corruption", () => {
  const n = 4;
  const zero = new Float32Array(n * 4);
  const pos = new Float32Array([
    0.1, 0.2, 0.3, 1,
    0, 0, 0, 1,
    0.5, 0.4, 0.2, 1,
    0, 0, 0, 1
  ]);
  const clean = auditMultiDomainTerms({ term_media: zero, term_transmission: pos }, n);
  assert.equal(clean.status, "PASS");
  assert.equal(clean.nonFiniteValues, 0);
  assert.equal(clean.negativeValues, 0);

  const bad = Float32Array.from(pos);
  bad[2] = Number.NaN;
  const nanRes = auditMultiDomainTerms({ term_media: zero, term_transmission: bad }, n);
  assert.equal(nanRes.status, "INVALID");
  assert.equal(nanRes.nonFiniteValues, 1);

  const neg = Float32Array.from(pos);
  neg[0] = -0.05;
  const negRes = auditMultiDomainTerms({ term_media: neg, term_transmission: zero }, n);
  assert.equal(negRes.status, "INVALID");
  assert.equal(negRes.negativeValues, 1);

  const uncovered = auditMultiDomainTerms({}, n);
  assert.equal(uncovered.status, "UNCOVERED");
});

test("M0-4: dynamic-t1 supports concurrent combined-camera-box-light event and --reference judge tier", () => {
  assert.ok(EVENTS["combined-camera-box-light"], "combined-camera-box-light must be registered");
  assert.equal(EVENTS["combined-camera-box-light"].kind, "camera-orbit-and-scene");
  assert.equal(EVENTS["combined-camera-box-light"].dynamics.movingBox, true);
  assert.equal(EVENTS["combined-camera-box-light"].dynamics.alcoveLightOrbit, true);

  const args = parseDynamicT1Args([
    "--case", "pg-m0-calibration",
    "--pose", "dynamic",
    "--event", "combined-camera-box-light",
    "--motion-frames", "36",
    "--reference",
    "--seed-count", "8"
  ]);
  assert.equal(args.caseId, "pg-m0-calibration");
  assert.equal(args.motionFrames, 36);
  assert.equal(args.reference, true);
  assert.equal(args.samples, 1024);
  assert.equal(args.seedCount, 8);
});

function fixtureCalibration() {
  const adapter = { vendor: "fixture", architecture: "arch", device: "01", description: "synthetic" };
  const chromeVersion = "test-v1";
  const key = deviceKey({ adapter, chromeVersion, timestampQuery: true });
  const clock = { name: adapter.description, available: true, smMHz: 1500, memMHz: 6000 };
  return {
    clock: { before: clock, after: clock, samples: [clock, clock] },
    kernels: {
      streamCopy: { medianMs: 1, bytesPerDispatch: 360000000, bandwidthGBps: 360 },
      streamTriad: { medianMs: 1, bytesPerDispatch: 340000000, bandwidthGBps: 340 },
      fp32Fma: { medianMs: 1, flopsPerDispatch: 6800000000, tflops: 6.8 },
      pipeXu: { medianMs: 1, opsPerDispatch: 1700000000, gopsPs: 1700 }
    },
    status: "PASS", protocol: CALIBRATION_PROTOCOL, deviceKey: key, adapter, chromeVersion,
    device: { features: ["timestamp-query"] }, quantized: false, tickGcdNs: "1", answers: knownAnswers(),
    oracleSha256: createHash("sha256").update(readFileSync(resolve(ROOT, "engine/tests/oracle/k-cal0-stream-gpu.mjs"))).digest("hex"),
    effectiveBandwidthGBps: 360, effectiveFp32Tflops: 6.8, effectiveXuGopsPs: 1700, verifiedAt: "2026-12-15T00:00:00Z"
  };
}

test("R0.03: reject stale, unbound or overwritten K-CAL0 outputs independently", () => {
  const calibration = fixtureCalibration();
  const key = calibration.deviceKey;
  assert.ok(validCalibration(calibration, key));
  assert.equal(validCalibration({ ...calibration, effectiveBandwidthGBps: 900 }, key), false);
  const wrongClock = structuredClone(calibration);
  wrongClock.clock.samples[1].name = "other device";
  assert.equal(validCalibration(wrongClock, key), false);
  for (const field of ["copy", "triad", "fma", "xu"]) {
    const corrupt = structuredClone(calibration);
    corrupt.answers[field][1] += 0.25;
    assert.throws(() => validateAnswers(corrupt.answers), new RegExp(field));
    assert.equal(validCalibration(corrupt, key), false);
  }
  for (const override of [{ deviceKey: "wrong" }, { adapter: { ...calibration.adapter, device: "02" } },
    { chromeVersion: "other" }, { device: { features: [] } }, { quantized: true }, { oracleSha256: null }]) {
    assert.equal(validCalibration({ ...calibration, ...override }, key), false);
  }
  assert.equal(resolveGpuProfile(null, { kCal0: calibration }).calibrated, undefined);
  assert.equal(resolveGpuProfile("unrecognized-2060-device").bandwidthGBps, null);
  assert.equal(resolveGpuProfile({ bandwidthGBps: 100 }).texGtexelsPs, null);
  assert.equal(resolveGpuProfile({ bandwidthGBps: 100 }).vramMiB, null);
  assert.equal(deviceKey({ adapter: calibration.adapter, chromeVersion: "test-v1", timestampQuery: false }), null);
});

test("M0-5: Roofline K-CAL0 empirical calibration + Scope 394 Refl/SpatialPolish + calibrated SHaRC update", () => {
  const raw = resolveGpuProfile("rtx-2060-super");
  assert.equal(raw.bandwidthGBps, 448.0, "default theoretical peak preserved");

  const kCal0 = fixtureCalibration();
  const cal = resolveGpuProfile("rtx-2060-super", { kCal0, deviceKey: kCal0.deviceKey });
  assert.equal(cal.calibrated, true);
  assert.equal(cal.theoreticalBandwidthGBps, 448.0);
  assert.equal(cal.effectiveBandwidthGBps, 360.0);
  assert.equal(cal.bandwidthGBps, 448.0);

  const ctx = buildViewportContext({
    width: 1920,
    height: 1080,
    renderScale: 1.0,
    activeCacheCells: 32768,
    raysPerProbe: 32
  });
  const polish = computeScopeRoofline(
    { id: 394, owner: "HybridReflectionsRuntime", name: "HybridReflectionsRuntime/Refl/SpatialPolish", p50Ms: 0.25 },
    cal,
    ctx
  );
  assert.equal(polish.modeled, true, "Scope 394 Refl/SpatialPolish must be modeled");
  assert.ok(polish.dramMiB > 0 && polish.tFloorMs > 0);

  const cacheUpdate = computeScopeRoofline(
    { id: 245, owner: "GiSurfaceCache", name: "GI/world cache update", p50Ms: 0.8 },
    cal,
    ctx
  );
  assert.equal(cacheUpdate.modeled, true);
  assert.ok(cacheUpdate.dramMiB > 15, `expected multi-bounce SHaRC DRAM > 15 MiB for 32k active cells, got ${cacheUpdate.dramMiB}`);
});

test("M0-6: liveness-check catches dead pass (INVALID exit 2), passes live toggle (PASS exit 0), and guards non-finite", () => {
  const base = new Float32Array([0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.1, 0.1, 0.1, 0.8, 0.2, 0.05]);
  const same = Float32Array.from(base);
  const dead = compareLivenessFrames(base, same, { threshold: 1e-4 });
  assert.equal(dead.status, "INVALID", "zero-delta pass must be flagged INVALID");
  assert.equal(dead.alive, false);
  assert.equal(dead.maxAbsDiff, 0);

  const diff = Float32Array.from(base);
  diff[3] += 0.08;
  const alive = compareLivenessFrames(base, diff, { threshold: 1e-4 });
  assert.equal(alive.status, "PASS", "real visual delta must PASS liveness check");
  assert.equal(alive.alive, true);
  assert.equal(alive.changedPixels, 1);

  const guardPass = compareLivenessFrames(base, same, { threshold: 1e-4, expectZero: true });
  assert.equal(guardPass.status, "PASS");
  const guardFail = compareLivenessFrames(base, diff, { threshold: 1e-4, expectZero: true });
  assert.equal(guardFail.status, "FAIL");

  const corrupt = Float32Array.from(base);
  corrupt[0] = Number.NaN;
  const nanCheck = compareLivenessFrames(base, corrupt);
  assert.equal(nanCheck.status, "INVALID");

  const parsed = parseLivenessArgs([
    "--case", "pg-m0-calibration",
    "--pose", "calibration",
    "--override", "revert.p1-refl-hit-light",
    "--effect", "bloom=0",
    "--settle", "60"
  ]);
  assert.deepEqual(parsed.overrides, ["revert.p1-refl-hit-light"]);
  assert.deepEqual(parsed.effects, { bloom: false });
});

test("M0-7: pg-m0-calibration proving ground case, adapter, and page files exist and are consistent", () => {
  assert.ok(ADAPTERS["m0-calibration"], "m0-calibration adapter must be registered");
  assert.equal(ADAPTERS["m0-calibration"].hookName, "m0CalibrationLab");
  const casePath = resolve(ROOT, "validation/labs/proving-ground/pg-m0-calibration/pg.case.json");
  const threshPath = resolve(ROOT, "validation/labs/proving-ground/pg-m0-calibration/thresholds.json");
  assert.ok(existsSync(casePath) && existsSync(threshPath));
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  const t = JSON.parse(readFileSync(threshPath, "utf8"));
  assert.equal(c.adapter, "m0-calibration");
  assert.deepEqual(c.poses.map((p) => p.id), ["calibration", "glass", "dynamic", "furnace"]);
  assert.equal(t.parity.scorecardAllPass, false);
  assert.ok(existsSync(resolve(ROOT, "examples/modules/range-m0-calibration/index.html")));
  assert.ok(existsSync(resolve(ROOT, "examples/modules/range-m0-calibration/main.ts")));
  assert.ok(existsSync(resolve(ROOT, "examples/modules/range-m0-calibration/scene.ts")));
});
