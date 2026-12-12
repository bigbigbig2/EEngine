#!/usr/bin/env node
// L1 write-domain capture check (refactoring plan V2 §2.2 step 3, A2 / Q6; warm-session L1 support §2.9 R0-4 / Q16).
//   node tools/diagnostics/capture-check.mjs [--view specular] [--settle 240] [--warm] [--out file.json]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { daemonRpc } from "../ecp/client.mjs";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession } from "./browser/session.mjs";
import {
  DEFAULT_COLD_AUDIT_EVERY,
  buildL1Receipt,
  defaultWarmLedgerPath,
  gateWarmL1Run,
  loadWarmLedger,
  prepareZeroStateL1Session,
  readPageStateManifest,
  recordColdRunInLedger,
  saveWarmLedger,
  withTimeout
} from "./lib/warm-l1.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

export const CAPTURE_CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

export function parseCaptureArgs(argv) {
  const o = { view: "specular", out: null, settle: 240, warm: false, auditEvery: DEFAULT_COLD_AUDIT_EVERY, ledger: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--view") o.view = argv[++i];
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (argv[i] === "--warm") o.warm = true;
    else if (argv[i] === "--audit-every") o.auditEvery = Number(argv[++i]);
    else if (argv[i] === "--ledger") o.ledger = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  return o;
}

export function canonicalCaptureArgs(args) {
  return { view: args.view ?? "specular", settle: Number(args.settle ?? 240) };
}

const W709 = [0.2126, 0.7152, 0.0722];
function stats(ch) {
  if (!ch?.available) return null;
  const { data, stride, width, height } = ch;
  let s = 0, n = 0;
  for (let i = 0; i < width * height; i++) {
    const l = W709[0] * data[i * stride] + W709[1] * data[i * stride + 1] + W709[2] * data[i * stride + 2];
    if (Number.isFinite(l)) { s += l; n++; }
  }
  return { mean: n ? s / n : null, width, height };
}
function relDiff(a, b) {
  if (!a?.available || !b?.available || a.data.length !== b.data.length) return null;
  let d = 0, m = 0, changed = 0;
  for (let i = 0; i < a.data.length; i++) {
    if (a.stride === 4 && i % 4 === 3) continue;
    const x = a.data[i], y = b.data[i];
    if (x !== y) changed++;
    d += Math.abs(x - y); m += Math.abs(x) + Math.abs(y);
  }
  return { rel: m > 0 ? (2 * d) / m : 0, changedValues: changed };
}

export async function runCaptureOnPreparedSession(session, args, caseDef, { quiet = false } = {}) {
  const adapter = ADAPTERS[caseDef.adapter];
  const emit = quiet ? () => {} : log;
  const r = {};
  const cap = (s, names) => captureChannels(s, names, { float32: true });
  const tSettle = Date.now();
  try {
    await adapter.setPose(session, { view: args.view });
    await adapter.step(session, args.settle);
    const settleMs = Date.now() - tSettle;
    emit("settled", { settleMs, view: args.view });

    const tJudge = Date.now();
    await session.ecp("visual", "clear_capture_taps", {});
    const unarmed = await cap(session, ["pre_taa_hdr"]);
    r.unarmed = { status: unarmed.pre_taa_hdr.available ? "FAIL" : "PASS", reason: unarmed.pre_taa_hdr.reason ?? null };

    const armedState = await session.ecp("visual", "set_capture_taps", { taps: ["taa.input"] });
    const stale = await cap(session, ["pre_taa_hdr"]);
    r.stale = { status: stale.pre_taa_hdr.available ? "FAIL" : "PASS", reason: stale.pre_taa_hdr.reason ?? null, armedState };

    await adapter.step(session, 1);
    const f1 = await cap(session, ["pre_taa_hdr", "pre_taa_hdr_legacy", "linear_hdr"]);
    const tap1 = f1.pre_taa_hdr;
    r.tap = { status: tap1.available && typeof tap1.probe?.taaFrame === "number" ? "PASS" : "FAIL", probe: tap1.probe ?? null, reason: tap1.reason ?? null };

    await adapter.step(session, 1);
    const f2 = await cap(session, ["pre_taa_hdr", "linear_hdr"]);
    const sTap = stats(f2.pre_taa_hdr), sOut = stats(f2.linear_hdr);
    const change = relDiff(f1.pre_taa_hdr, f2.pre_taa_hdr);
    const energy = sTap && sOut && sOut.mean > 0 ? sTap.mean / sOut.mean : null;
    const frameAdvanced = f2.pre_taa_hdr.probe?.taaFrame === (f1.pre_taa_hdr.probe?.taaFrame ?? -9) + 1;
    r.jitter = {
      status: change && change.changedValues > 0 && frameAdvanced ? "PASS" : "FAIL",
      frameToFrame: change,
      frameAdvanced,
      reconstructionEnergy: { status: "INFO", owner: "E (Q12)", inputOverOutputMean: energy, inputMean: sTap?.mean ?? null, outputMean: sOut?.mean ?? null },
      taaFrames: [f1.pre_taa_hdr.probe?.taaFrame, f2.pre_taa_hdr.probe?.taaFrame]
    };

    const before = await cap(session, ["pre_taa_hdr", "pre_taa_hdr_legacy"]);
    const poison = await session.ecp("visual", "poison_taa_input_transient", { value: 4096 });
    const after = await cap(session, ["pre_taa_hdr", "pre_taa_hdr_legacy"]);
    const tapSame = relDiff(before.pre_taa_hdr, after.pre_taa_hdr);
    const legacyAfter = stats(after.pre_taa_hdr_legacy), legacyBefore = stats(before.pre_taa_hdr_legacy);
    r.poison = {
      status: poison.poisoned && tapSame?.changedValues === 0 && legacyAfter && legacyBefore && legacyAfter.mean > 10 * Math.max(legacyBefore.mean, 1e-6) ? "PASS" : poison.poisoned ? "FAIL" : "UNCOVERED",
      poison,
      tapChangedValues: tapSame?.changedValues ?? null,
      legacyMeanBefore: legacyBefore?.mean ?? null,
      legacyMeanAfter: legacyAfter?.mean ?? null
    };

    const sssr = await cap(session, ["sssr_trace", "sssr_raw"]);
    const sd = relDiff(sssr.sssr_trace, sssr.sssr_raw);
    r.sssrStages = {
      status: !sssr.sssr_trace.available || !sssr.sssr_raw.available ? "UNCOVERED" : sssr.sssr_trace.width === sssr.sssr_raw.width && sd && sd.changedValues > 0 ? "PASS" : "FAIL",
      trace: stats(sssr.sssr_trace),
      resolved: stats(sssr.sssr_raw),
      traceVsResolved: sd,
      reasons: [sssr.sssr_trace.reason, sssr.sssr_raw.reason].filter(Boolean)
    };

    const cleared = await session.ecp("visual", "clear_capture_taps", {});
    const offCap = await cap(session, ["pre_taa_hdr"]);
    r.off = { status: cleared.stagingBytes === 0 && !cleared.armed && !offCap.pre_taa_hdr.available ? "PASS" : "FAIL", cleared, armedStagingBytes: armedState.stagingBytes };
    for (const [k, v] of Object.entries(r)) emit(k, v);
    const judgeMs = Date.now() - tJudge;
    return { status: combine(Object.values(r).map((x) => x.status)), results: r, timings: { settleMs, judgeMs } };
  } finally {
    await withTimeout(session.ecp("visual", "clear_capture_taps", {}), 3000, "capture teardown").catch(() => {});
  }
}

export async function runColdCaptureCheck(rawArgs = {}) {
  const args = { view: "specular", settle: 240, ...rawArgs };
  const cArgs = canonicalCaptureArgs(args);
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CAPTURE_CASE}/pg.case.json`), "utf8"));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-capture", waitMs: 120_000 });
  const t0 = Date.now();
  let session;
  let prep;
  let outRun;
  let afterManifest = null;
  let cleanupMs = 0;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    prep = await prepareZeroStateL1Session(session, { repoRoot: REPO_ROOT, caseDef, tearDownFirst: false });
    outRun = await withTimeout(runCaptureOnPreparedSession(session, cArgs, caseDef, { quiet: !!rawArgs.quiet }), 90_000, "capture check");
    afterManifest = await readPageStateManifest(session, { repoRoot: REPO_ROOT, adapterId: caseDef.adapter });
  } finally {
    const tc = Date.now();
    await session?.close().catch(() => {});
    lock.release();
    cleanupMs = Date.now() - tc;
  }
  const wallMs = Date.now() - t0;
  const receipt = buildL1Receipt({
    repoRoot: REPO_ROOT,
    checkId: "capture",
    caseId: CAPTURE_CASE,
    args: cArgs,
    mode: "cold",
    extra: { gpuLockFile: lock.lockFile, chromeVersion: session?.chromeVersion ?? null }
  });
  return {
    protocol: "eengine-a2-capture-v1",
    mode: "cold",
    case: CAPTURE_CASE,
    view: cArgs.view,
    settleFrames: cArgs.settle,
    wallMs,
    timings: {
      startupMs: session?.startupMs ?? null,
      loadMs: prep?.timings?.loadMs ?? null,
      settleMs: outRun.timings.settleMs,
      judgeMs: outRun.timings.judgeMs,
      cleanupMs,
      totalMs: wallMs
    },
    stateManifest: { before: prep.before, after: afterManifest },
    receipt,
    status: outRun.status,
    results: outRun.results
  };
}

async function main() {
  const args = parseCaptureArgs(process.argv.slice(2));
  const cArgs = canonicalCaptureArgs(args);
  const ledgerPath = args.ledger ? resolve(args.ledger) : defaultWarmLedgerPath(REPO_ROOT);
  const ledger = loadWarmLedger(ledgerPath);
  let summary;
  if (args.warm) {
    const t0 = Date.now();
    const warmRes = await daemonRpc("diag", "run_l1", { check: "capture", args: cArgs }, { timeoutMs: 150_000 });
    warmRes.wallMs = Date.now() - t0;
    const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CAPTURE_CASE}/pg.case.json`), "utf8"));
    summary = gateWarmL1Run({
      checkId: "capture",
      warmSummary: warmRes,
      expectedState: { viewport: caseDef.viewport, renderScale: 1 },
      ledger,
      auditEvery: args.auditEvery
    });
    saveWarmLedger(ledgerPath, ledger);
  } else {
    summary = await runColdCaptureCheck(cArgs);
    recordColdRunInLedger(ledger, "capture", summary);
    saveWarmLedger(ledgerPath, ledger);
  }
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-capture-${args.warm ? "warm-" : ""}${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { mode: summary.mode, status: summary.status, downgraded: summary.downgraded ?? false, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(summary.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
