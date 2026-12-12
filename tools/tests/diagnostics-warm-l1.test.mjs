// Unit tests for R0-4 / Q16 warm-session L1 state manifests, input fingerprints, cold self-noise equivalence,
// periodic cold-audit expiry, and tampered-state downgrade to UNCOVERED (CPU only).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildL1Receipt,
  compareWarmToCold,
  gateWarmL1Run,
  loadWarmLedger,
  recordColdRunInLedger,
  saveWarmLedger,
  verifyStateManifest
} from "../diagnostics/lib/warm-l1.mjs";
import { parseWarmL1Args } from "../diagnostics/warm-l1-check.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

function cleanSide(readyFrame = 0) {
  return {
    readyFrame,
    frameCount: readyFrame === 0 ? 160 : 420,
    deviceLost: false,
    viewport: [1920, 1080],
    devicePixelRatio: 1,
    resolution: { outputWidth: 1920, outputHeight: 1080, internalWidth: 1920, internalHeight: 1080, renderScale: 1 },
    bloomEnabled: false,
    debugView: "none",
    autoExposure: false,
    fixedExposure: 3.2,
    effects: { gi: true, sssr: true, ao: true, vsm: true },
    dynamics: { shutterAuto: false, movingBox: false, alcoveLightOrbit: false },
    captureOverrides: { armed: false, off: [] },
    captureTaps: { armed: false, taps: [], stagingBytes: 0 },
    lightingTerms: { armed: false },
    gpuErrorCount: 0,
    consoleErrorCount: 0
  };
}

function cleanManifest() {
  return { before: cleanSide(0), after: { ...cleanSide(0), readyFrame: undefined, frameCount: 192 } };
}

function velocityFixture({ mode = "cold", fp = "fp-vel-1", hfp = "hfp-vel-1", wallMs = 38_000, p95 = 0.00012, status = "PASS", manifest = cleanManifest() } = {}) {
  return {
    protocol: "eengine-a2-velocity-v1",
    mode,
    wallMs,
    status,
    stateManifest: manifest,
    receipt: { inputFingerprint: fp, harnessFingerprint: hfp },
    results: {
      pan: { status, p95ErrorPx: p95, meanErrorPx: p95 * 0.5 },
      still: { status, p95ErrorPx: 0.0001 },
      rigid: { status, rigid: { count: 100000, moving: 99500 } }
    }
  };
}

test("Q16 buildL1Receipt: cold and warm runs with identical args share one inputFingerprint; changed args change it", () => {
  const cold = buildL1Receipt({
    repoRoot: ROOT,
    checkId: "velocity",
    caseId: "pg-seed-gi-lab",
    args: { view: "cornell", shift: 0.03, settle: 160 },
    mode: "cold"
  });
  const warm = buildL1Receipt({
    repoRoot: ROOT,
    checkId: "velocity",
    caseId: "pg-seed-gi-lab",
    args: { settle: 160, shift: 0.03, view: "cornell" },
    mode: "warm",
    extra: { daemonPid: 1234 }
  });
  assert.equal(cold.inputFingerprint, warm.inputFingerprint);
  const altered = buildL1Receipt({
    repoRoot: ROOT,
    checkId: "velocity",
    caseId: "pg-seed-gi-lab",
    args: { view: "cornell", shift: 0.05, settle: 160 },
    mode: "warm"
  });
  assert.notEqual(cold.inputFingerprint, altered.inputFingerprint);
  assert.notEqual(cold.harnessFingerprint, altered.harnessFingerprint);
});

test("Q16 buildL1Receipt (R0b R1): engine source does not enter harnessFingerprint, measurement harness does", () => {
  const base = { repoRoot: ROOT, checkId: "velocity", caseId: "pg-seed-gi-lab", args: { view: "cornell" } };
  const a = buildL1Receipt({ ...base, harnessHash: "harness-A" });
  const b = buildL1Receipt({ ...base, harnessHash: "harness-A", mode: "warm" });
  const c = buildL1Receipt({ ...base, harnessHash: "harness-B" });
  assert.equal(a.harnessFingerprint, b.harnessFingerprint);
  assert.notEqual(a.harnessFingerprint, c.harnessFingerprint);
  assert.equal(a.inputFingerprint, c.inputFingerprint, "harness hash override must not alter the full input identity");
  const real = buildL1Receipt(base);
  assert.match(real.harness, /^[0-9a-f]{64}$/);
});

test("Q16 verifyStateManifest: catches skipped page rebuild, armed overrides, leaked taps, renderScale/bloom drift", () => {
  assert.equal(verifyStateManifest(cleanManifest()).ok, true);

  const unreset = cleanManifest();
  unreset.before.readyFrame = 192;
  assert.match(verifyStateManifest(unreset).reasons.join("; "), /zero-rebuilt renderer/);

  const armedOv = cleanManifest();
  armedOv.before.captureOverrides = { armed: true, off: ["sssr.checkerboard"] };
  assert.match(verifyStateManifest(armedOv).reasons.join("; "), /captureOverrides contaminated/);

  const leakedTap = cleanManifest();
  leakedTap.after.captureTaps = { armed: true, taps: ["taa.input"], stagingBytes: 16588800 };
  assert.match(verifyStateManifest(leakedTap).reasons.join("; "), /captureTaps leaked/);

  const badScale = cleanManifest();
  badScale.before.resolution.renderScale = 0.67;
  badScale.before.bloomEnabled = true;
  const check = verifyStateManifest(badScale);
  assert.equal(check.ok, false);
  assert.equal(check.reasons.length, 2);
});

test("Q16 gateWarmL1Run: passes equivalent warm run, downgrades tampered state, metric drift, budget overrun, and overdue cold audit to UNCOVERED", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-warm-l1-"));
  try {
    const ledgerFile = join(dir, "ledger.json");
    let ledger = loadWarmLedger(ledgerFile);
    const cold1 = velocityFixture({ mode: "cold", p95: 0.00011 });
    const cold2 = velocityFixture({ mode: "cold", p95: 0.00014 });

    // 1. Without any cold baseline in ledger, warm run must downgrade to UNCOVERED.
    const uncal = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00012 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(uncal.status, "UNCOVERED");
    assert.equal(uncal.downgraded, true);

    // Record the two independent cold runs and persist.
    recordColdRunInLedger(ledger, "velocity", cold1);
    recordColdRunInLedger(ledger, "velocity", cold2);
    saveWarmLedger(ledgerFile, ledger);
    ledger = loadWarmLedger(ledgerFile);

    // 2. Clean warm run #1 within cold self-noise -> PASS.
    const warmOk1 = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00013 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(warmOk1.status, "PASS");
    assert.equal(warmOk1.downgraded, false);

    // 3. Tampered state (bloom left on) -> downgraded to UNCOVERED (does not consume clean warm count).
    const badManifest = cleanManifest();
    badManifest.before.bloomEnabled = true;
    const tampered = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00013, manifest: badManifest }),
      ledger,
      auditEvery: 2
    });
    assert.equal(tampered.status, "UNCOVERED");
    assert.equal(tampered.rawWarmStatus, "PASS");
    assert.match(tampered.warmGate.reasons.join("; "), /bloomEnabled/);

    // 4. Metric outside cold self-noise envelope -> downgraded to UNCOVERED.
    const drifted = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.04 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(drifted.status, "UNCOVERED");
    assert.match(drifted.warmGate.reasons.join("; "), /exceeds bound/);

    // 5. Budget overrun (> 120 s) -> downgraded to UNCOVERED.
    const slow = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00013, wallMs: 125_000 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(slow.status, "UNCOVERED");
    assert.match(slow.warmGate.reasons.join("; "), /exceeded 120000 ms/);

    // 6. Clean warm run #2 reaches auditEvery=2; run #3 must require a fresh periodic cold-start control!
    const warmOk2 = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00012 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(warmOk2.status, "PASS");
    const overdue = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: velocityFixture({ mode: "warm", p95: 0.00012 }),
      ledger,
      auditEvery: 2
    });
    assert.equal(overdue.status, "UNCOVERED");
    assert.match(overdue.warmGate.reasons.join("; "), /periodic cold-start control due/);

    // Compare status mismatch directly.
    const statusDiff = compareWarmToCold("velocity", velocityFixture({ mode: "warm", status: "FAIL" }), [cold1, cold2]);
    assert.equal(statusDiff.ok, false);
    assert.match(statusDiff.reasons.join("; "), /status/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Q16 gateWarmL1Run (R0b R1): engine edit on a calibrated harness stands, uncalibrated harness or changed harness downgrades", () => {
  const ledger = loadWarmLedger(null);
  recordColdRunInLedger(ledger, "velocity", velocityFixture({ p95: 0.00011 }));
  // One cold run is not enough to calibrate: an engine edit must stay UNCOVERED.
  const early = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", fp: "fp-vel-2" }), ledger });
  assert.equal(early.status, "UNCOVERED");
  assert.match(early.warmGate.reasons.join("; "), /harness not yet calibrated/);
  // Same-input warm run against one cold run passes but does not calibrate.
  const single = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", p95: 0.00011 }), ledger });
  assert.equal(single.status, "PASS");
  assert.equal(ledger.entries["velocity:hfp-vel-1"].calibration, null);
  recordColdRunInLedger(ledger, "velocity", velocityFixture({ p95: 0.00014 }));
  assert.equal(ledger.entries["velocity:hfp-vel-1"].coldRuns.length, 2);
  const calib = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", p95: 0.00013 }), ledger });
  assert.equal(calib.warmGate.equivalence.mode, "same-input");
  assert.equal(ledger.entries["velocity:hfp-vel-1"].calibration.inputFingerprint, "fp-vel-1");
  // Engine source edited (new inputFingerprint, same harness): accepted without a fresh cold start, even if the
  // engine change moved the metric (warm/cold equivalence is a harness property).
  const edited = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", fp: "fp-vel-3", p95: 0.004, status: "FAIL" }), ledger });
  assert.equal(edited.downgraded, false);
  assert.equal(edited.status, "FAIL");
  assert.equal(edited.warmGate.equivalence.mode, "harness-calibrated");
  // Still guarded: contaminated state on the edited source downgrades.
  const dirty = cleanManifest();
  dirty.after.captureTaps = { armed: true, taps: ["taa.input"], stagingBytes: 1 };
  const leaked = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", fp: "fp-vel-3", manifest: dirty }), ledger });
  assert.equal(leaked.status, "UNCOVERED");
  // Measurement harness changed: no calibration carries over.
  const newHarness = gateWarmL1Run({ checkId: "velocity", warmSummary: velocityFixture({ mode: "warm", hfp: "hfp-vel-2" }), ledger });
  assert.equal(newHarness.status, "UNCOVERED");
  assert.match(newHarness.warmGate.reasons.join("; "), /no cold-start calibration recorded/);
  // A cold audit keeps the calibration and resets the counter.
  recordColdRunInLedger(ledger, "velocity", velocityFixture({ fp: "fp-vel-3", p95: 0.004, status: "FAIL" }));
  const entry = ledger.entries["velocity:hfp-vel-1"];
  assert.equal(entry.warmRunsSinceCold, 0);
  assert.ok(entry.calibration);
  assert.equal(entry.coldRuns.length, 3);
});

test("Q16 parseWarmL1Args validates check names", () => {
  assert.deepEqual(parseWarmL1Args(["--checks", "velocity,terms"]).checks, ["velocity", "terms"]);
  assert.throws(() => parseWarmL1Args(["--checks", "bogus"]), /unknown check/);
});
