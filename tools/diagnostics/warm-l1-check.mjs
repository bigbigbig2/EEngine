#!/usr/bin/env node
// R0-4 / Q16 warm-session L1 equivalence & tampered-state proof harness (refactoring plan V2 §2.9).
//   node tools/diagnostics/warm-l1-check.mjs [--checks velocity,capture,terms] [--out file.json]
//
// Strictly serial single-GPU execution:
// 1. Stops any running ECP daemon so independent cold-start runs own ~/.eengine/gpu-lock.json exclusively.
// 2. Runs 2 independent cold starts per check to measure cold segmented wall-clocks (§2.4) and cold self-noise.
// 3. Starts tools/ecp/daemon.mjs once (recording T_fixed = daemonStartupMs), then runs each check warm via
//    `diag.run_l1`, asserting identical verdict, metrics inside the cold self-noise envelope, and <= 120 s budget.
// 4. Runs deliberate tampered-state negative controls on tools/ecp/daemon.mjs (unreleased prior page, armed override,
//    altered renderScale/bloom) plus an overdue periodic cold-audit control, asserting every contaminated or overdue
//    sample is downgraded to `UNCOVERED` (never PASS or FAIL). An engine-edit control re-gates the clean warm result
//    under a different `inputFingerprint` (same `harnessFingerprint`): it must stand on the calibrated harness and
//    must be UNCOVERED on an uncalibrated copy of the ledger (R0b review R1).
// 5. Shuts down tools/ecp/daemon.mjs and verifies the machine-wide GPU lock is released.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { daemonRpc, startDaemon, stopDaemon } from "../ecp/client.mjs";
import { readGpuLockStatus } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT } from "./browser/session.mjs";
import { canonicalCaptureArgs, CAPTURE_CASE, runColdCaptureCheck } from "./capture-check.mjs";
import {
  DEFAULT_COLD_HISTORY,
  DEFAULT_COLD_AUDIT_EVERY,
  WARM_L1_PROTOCOL,
  defaultWarmLedgerPath,
  gateWarmL1Run,
  loadWarmLedger,
  recordColdRunInLedger,
  saveWarmLedger,
  verifyStateManifest
} from "./lib/warm-l1.mjs";
import { canonicalTermsArgs, runColdTermsCheck, TERMS_CASE } from "./terms-check.mjs";
import { canonicalVelocityArgs, runColdVelocityCheck, VELOCITY_CASE } from "./velocity-check.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

const CHECK_SPECS = Object.freeze({
  velocity: {
    caseId: VELOCITY_CASE,
    defaultArgs: canonicalVelocityArgs({}),
    runCold: runColdVelocityCheck,
    tamper: { skipPageRelease: true, dynamics: { movingBox: true } },
    tamperLabel: "skipPageRelease + movingBox left active before velocity check"
  },
  capture: {
    caseId: CAPTURE_CASE,
    defaultArgs: canonicalCaptureArgs({}),
    runCold: runColdCaptureCheck,
    tamper: { captureOverrides: ["sssr.checkerboard"], bloom: true },
    tamperLabel: "armed sssr.checkerboard override + bloom enabled"
  },
  terms: {
    caseId: TERMS_CASE,
    defaultArgs: canonicalTermsArgs({}),
    runCold: runColdTermsCheck,
    tamper: { renderScale: 0.67, bloom: true },
    tamperLabel: "renderScale 0.67 + bloom enabled"
  }
});

export function parseWarmL1Args(argv) {
  const o = { checks: ["velocity", "capture", "terms"], coldRepeats: 2, out: null, ledger: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--checks") {
      o.checks = argv[++i].split(",").filter(Boolean);
    } else if (argv[i] === "--cold-repeats") {
      o.coldRepeats = Math.max(2, Number(argv[++i]));
    } else if (argv[i] === "--out") {
      o.out = argv[++i];
    } else if (argv[i] === "--ledger") {
      o.ledger = argv[++i];
    } else {
      throw new Error(`unknown option ${argv[i]}`);
    }
  }
  for (const id of o.checks) {
    if (!(id in CHECK_SPECS)) {
      throw new Error(`unknown check '${id}' (expected velocity,capture,terms)`);
    }
  }
  return o;
}

async function main() {
  const args = parseWarmL1Args(process.argv.slice(2));
  const tAll = Date.now();
  const ledgerPath = args.ledger ? resolve(args.ledger) : defaultWarmLedgerPath(REPO_ROOT);
  const ledger = loadWarmLedger(ledgerPath);
  const reportChecks = {};
  let daemonFixedStartupMs = null;
  let daemonInfo = null;

  await stopDaemon();

  try {
    // Phase 1: Independent cold-start runs (strictly serial, each owns & releases GPU lock).
    for (const checkId of args.checks) {
      const spec = CHECK_SPECS[checkId];
      const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${spec.caseId}/pg.case.json`), "utf8"));
      const coldRuns = [];
      for (let k = 0; k < args.coldRepeats; k++) {
        log("cold-start", { checkId, index: k + 1 });
        let cold;
        try {
          cold = await spec.runCold({ ...spec.defaultArgs, quiet: true });
        } catch (err) {
          const msg = String(err?.message ?? err);
          if (/timed out|did not become ready/i.test(msg)) {
            log("cold-relaunch", { checkId, index: k + 1, reason: msg });
            cold = await spec.runCold({ ...spec.defaultArgs, quiet: true });
          } else {
            throw err;
          }
        }
        const manifest = verifyStateManifest(cold.stateManifest, { viewport: caseDef.viewport, renderScale: 1 });
        coldRuns.push({
          status: cold.status,
          wallMs: cold.wallMs,
          timings: cold.timings,
          inputFingerprint: cold.receipt.inputFingerprint,
          manifestOk: manifest.ok,
          manifestReasons: manifest.reasons,
          raw: cold
        });
        recordColdRunInLedger(ledger, checkId, cold, Math.max(args.coldRepeats, DEFAULT_COLD_HISTORY));
        log("cold-done", { checkId, index: k + 1, status: cold.status, wallMs: cold.wallMs, manifestOk: manifest.ok });
      }
      saveWarmLedger(ledgerPath, ledger);
      reportChecks[checkId] = { caseId: spec.caseId, args: spec.defaultArgs, coldRuns };
    }

    // Phase 2: Start warm ECP daemon once (T_fixed) and run clean warm L1 + tampered negative controls serially.
    const td = Date.now();
    const started = await startDaemon({ width: 1920, height: 1080, timeoutMs: 60_000 });
    daemonFixedStartupMs = Date.now() - td;
    daemonInfo = { pid: started.state.pid, chromeVersion: started.state.chromeVersion ?? null, tFixedStartupMs: daemonFixedStartupMs };
    log("daemon-ready", daemonInfo);

    for (const checkId of args.checks) {
      const spec = CHECK_SPECS[checkId];
      const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${spec.caseId}/pg.case.json`), "utf8"));

      // 2a. Clean warm L1 run
      const tw = Date.now();
      const warmRaw = await daemonRpc("diag", "run_l1", { check: checkId, args: spec.defaultArgs }, { autoStart: false, timeoutMs: 180_000 });
      const rpcWallMs = Date.now() - tw;
      warmRaw.rpcWallMs = rpcWallMs;
      const gatedWarm = gateWarmL1Run({
        checkId,
        warmSummary: warmRaw,
        expectedState: { viewport: caseDef.viewport, renderScale: 1 },
        ledger,
        auditEvery: DEFAULT_COLD_AUDIT_EVERY
      });
      saveWarmLedger(ledgerPath, ledger);
      log("warm-done", {
        checkId,
        status: gatedWarm.status,
        downgraded: gatedWarm.downgraded,
        wallMs: gatedWarm.wallMs,
        rpcWallMs,
        timings: gatedWarm.timings
      });

      // 2b. Deliberately tampered warm L1 negative control (must be rejected & downgraded to UNCOVERED)
      const tt = Date.now();
      const tamperedRaw = await daemonRpc(
        "diag",
        "run_l1",
        { check: checkId, args: spec.defaultArgs, tamper: spec.tamper },
        { autoStart: false, timeoutMs: 180_000 }
      );
      const tamperedRpcWallMs = Date.now() - tt;
      const gatedTampered = gateWarmL1Run({
        checkId,
        warmSummary: tamperedRaw,
        expectedState: { viewport: caseDef.viewport, renderScale: 1 },
        ledger,
        auditEvery: DEFAULT_COLD_AUDIT_EVERY
      });
      const tamperRejected = gatedTampered.status === "UNCOVERED" && gatedTampered.downgraded === true;
      log("tamper-done", {
        checkId,
        tamperLabel: spec.tamperLabel,
        rawStatus: gatedTampered.rawWarmStatus ?? tamperedRaw.status,
        gatedStatus: gatedTampered.status,
        tamperRejected,
        reasons: gatedTampered.warmGate.reasons
      });

      // 2c. Overdue periodic cold-start control check (auditEvery = 1 after 1 warm run -> must downgrade to UNCOVERED)
      const overdueGate = gateWarmL1Run({
        checkId,
        warmSummary: warmRaw,
        expectedState: { viewport: caseDef.viewport, renderScale: 1 },
        ledger,
        auditEvery: 1
      });
      const overdueRejected = overdueGate.status === "UNCOVERED" && overdueGate.downgraded === true;

      // 2d. Engine-edit control: same harness, different engine source. Evaluated on ledger copies so the real
      // audit counter is not advanced.
      const edited = { ...warmRaw, receipt: { ...warmRaw.receipt, inputFingerprint: `engine-edit:${warmRaw.receipt.inputFingerprint}` } };
      const calibratedLedger = structuredClone(ledger);
      const engineEditGate = gateWarmL1Run({ checkId, warmSummary: edited, expectedState: { viewport: caseDef.viewport, renderScale: 1 }, ledger: calibratedLedger, auditEvery: DEFAULT_COLD_AUDIT_EVERY });
      const uncalibratedLedger = structuredClone(ledger);
      for (const e of Object.values(uncalibratedLedger.entries)) e.calibration = null;
      const engineEditUncalibrated = gateWarmL1Run({ checkId, warmSummary: edited, expectedState: { viewport: caseDef.viewport, renderScale: 1 }, ledger: uncalibratedLedger, auditEvery: DEFAULT_COLD_AUDIT_EVERY });
      const engineEditOk =
        !engineEditGate.downgraded && engineEditGate.warmGate.equivalence?.mode === "harness-calibrated" &&
        engineEditUncalibrated.status === "UNCOVERED";

      const coldAllValid = reportChecks[checkId].coldRuns.every((c) => c.manifestOk && (c.status === "PASS" || c.status === "FAIL"));
      const warmMatchesCold = !gatedWarm.downgraded && gatedWarm.status === reportChecks[checkId].coldRuns[0].status;
      const checkProofStatus =
        coldAllValid && warmMatchesCold && tamperRejected && overdueRejected && engineEditOk
          ? "PASS"
          : !coldAllValid || !tamperRejected || !overdueRejected
            ? "INVALID"
            : "UNCOVERED";

      reportChecks[checkId] = {
        caseId: spec.caseId,
        args: spec.defaultArgs,
        proofStatus: checkProofStatus,
        coldRuns: reportChecks[checkId].coldRuns.map(({ raw: _drop, ...keep }) => keep),
        warmRun: {
          status: gatedWarm.status,
          downgraded: gatedWarm.downgraded,
          wallMs: gatedWarm.wallMs,
          rpcWallMs,
          timings: gatedWarm.timings,
          inputFingerprint: gatedWarm.receipt.inputFingerprint,
          harnessFingerprint: gatedWarm.receipt.harnessFingerprint,
          warmGate: gatedWarm.warmGate
        },
        tamperControl: {
          label: spec.tamperLabel,
          injected: spec.tamper,
          rawWarmStatus: gatedTampered.rawWarmStatus ?? tamperedRaw.status,
          gatedStatus: gatedTampered.status,
          rejectedAsUncovered: tamperRejected,
          rpcWallMs: tamperedRpcWallMs,
          reasons: gatedTampered.warmGate.reasons
        },
        periodicAuditExpiryControl: {
          gatedStatus: overdueGate.status,
          rejectedAsUncovered: overdueRejected,
          reasons: overdueGate.warmGate.reasons
        },
        engineEditControl: {
          calibratedStatus: engineEditGate.status,
          calibratedMode: engineEditGate.warmGate.equivalence?.mode ?? null,
          uncalibratedStatus: engineEditUncalibrated.status,
          ok: engineEditOk,
          reasons: [...engineEditGate.warmGate.reasons, ...engineEditUncalibrated.warmGate.reasons]
        }
      };
    }
  } finally {
    await stopDaemon();
  }

  const lockAfter = readGpuLockStatus(REPO_ROOT);
  const itemStatuses = Object.values(reportChecks).map((c) => c.proofStatus);
  if (lockAfter.locked) {
    itemStatuses.push("INVALID");
  }
  const status = combine(itemStatuses);

  const summary = {
    protocol: WARM_L1_PROTOCOL,
    status,
    totalWallMs: Date.now() - tAll,
    daemon: daemonInfo,
    gpuLockReleasedAfter: !lockAfter.locked,
    ledgerPath,
    checks: reportChecks
  };

  const outDir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(outDir, { recursive: true });
  const out = args.out
    ? resolve(args.out)
    : join(outDir, `r0b-q16-warm-l1-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, totalWallMs: summary.totalWallMs, daemonFixedStartupMs, gpuLockReleasedAfter: !lockAfter.locked, out });
  process.exitCode = exitCodeFor(status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
