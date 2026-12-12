#!/usr/bin/env node
// L1 velocity check (refactoring plan V2 §2.2 step 2, A2 / Q5; warm-session L1 support §2.9 R0-4 / Q16).
//   node tools/diagnostics/velocity-check.mjs [--view cornell] [--shift 0.03] [--settle 160] [--warm] [--out file.json]
//   pan    camera translated right by --shift metres between two frames (no cut): every valid static pixel's
//          exported velocity must match the analytic reference (lib/velocity-check.mjs, p95 <= 0.05 px)
//   still  camera unchanged for one more frame (only the TAA jitter phase advances): static pixels must be ~0,
//          i.e. the jitter delta is removed exactly as NativeTaa does
//   rigid  movingBox on, camera fixed: production must report rigid-path pixels and they must move, while
//          static pixels stay ~0
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { daemonRpc } from "../ecp/client.mjs";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { judgeStaticVelocity, pathMotion } from "./lib/velocity-check.mjs";
import {
  DEFAULT_COLD_AUDIT_EVERY,
  DYNAMICS_OFF,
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

export const VELOCITY_CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));

export function parseVelocityArgs(argv) {
  const o = { view: "cornell", shift: 0.03, out: null, settle: 160, warm: false, auditEvery: DEFAULT_COLD_AUDIT_EVERY, ledger: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--view") o.view = argv[++i];
    else if (argv[i] === "--shift") o.shift = Number(argv[++i]);
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (argv[i] === "--warm") o.warm = true;
    else if (argv[i] === "--audit-every") o.auditEvery = Number(argv[++i]);
    else if (argv[i] === "--ledger") o.ledger = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!(o.shift > 0)) throw new Error("--shift must be positive");
  return o;
}

export function canonicalVelocityArgs(args) {
  return { view: args.view ?? "cornell", shift: Number(args.shift ?? 0.03), settle: Number(args.settle ?? 160) };
}

const camOf = (ch) => {
  const c = ch.meta?.camera;
  if (!c?.viewMatrix || !c?.projectionMatrix) throw new Error("capture meta has no camera");
  return { viewMatrix: c.viewMatrix, projectionMatrix: c.projectionMatrix };
};

async function grab(session) {
  const ch = await captureChannels(session, ["velocity", "depth_linear"]);
  for (const n of ["velocity", "depth_linear"]) if (!ch[n].available) throw new Error(`${n} unavailable: ${ch[n].reason}`);
  const v = ch.velocity, d = ch.depth_linear;
  if (v.width !== d.width || v.height !== d.height) throw new Error(`velocity ${v.width}x${v.height} != depth ${d.width}x${d.height}`);
  return { velocity: v.data, depth: pick(d, [1]), width: v.width, height: v.height, cam: camOf(d), probe: v.probe };
}

export async function runVelocityOnPreparedSession(session, args, caseDef, { quiet = false } = {}) {
  const adapter = ADAPTERS[caseDef.adapter];
  const emit = quiet ? () => {} : log;
  const results = {};
  const tSettle = Date.now();
  try {
    const pose = await adapter.setPose(session, { view: args.view });
    await adapter.step(session, args.settle);
    const settleMs = Date.now() - tSettle;
    emit("settled", { settleMs, view: args.view, pose });

    const tJudge = Date.now();
    // pan: frame A (reference camera) -> move right by shift without a cut -> frame B.
    const a = await grab(session);
    const V = a.cam.viewMatrix;
    const right = [V[0], V[4], V[8]];
    const moved = { position: pose.position.map((p, i) => p + right[i] * args.shift), target: pose.target.map((p, i) => p + right[i] * args.shift) };
    await session.page.evaluate(({ position, target }) => globalThis.giLab.setCamera(position, target, false), moved);
    await adapter.step(session, 1);
    const b = await grab(session);
    results.pan = { ...judgeStaticVelocity({ velocity: b.velocity, depth: b.depth, width: b.width, height: b.height, camPrev: a.cam, camCur: b.cam }), probe: b.probe };
    // Negative controls on the real capture: reversed sign (the old static branch) and an un-removed jitter delta.
    const flipped = Float32Array.from(b.velocity);
    for (let i = 0; i < b.width * b.height; i++) { flipped[i * 4] *= -1; flipped[i * 4 + 1] *= -1; }
    const jit = b.probe?.jitterRemoved?.uv ?? [0, 0];
    const jittered = Float32Array.from(b.velocity);
    for (let i = 0; i < b.width * b.height; i++) { jittered[i * 4] += jit[0] * b.width; jittered[i * 4 + 1] += jit[1] * b.height; }
    const ctl = (v) => judgeStaticVelocity({ velocity: v, depth: b.depth, width: b.width, height: b.height, camPrev: a.cam, camCur: b.cam }).status;
    results.pan.controls = { reversedSign: ctl(flipped), jitterKept: ctl(jittered), jitterDeltaPx: [jit[0] * b.width, jit[1] * b.height] };
    if (results.pan.controls.reversedSign !== "FAIL" || (Math.hypot(...results.pan.controls.jitterDeltaPx) > 0.1 && results.pan.controls.jitterKept !== "FAIL")) {
      results.pan.status = combine([results.pan.status, "INVALID"]);
      results.pan.reasons.push(`a negative control did not fire on real data: ${JSON.stringify(results.pan.controls)}`);
    }
    emit("pan", results.pan);

    // still: one more frame at the same camera.
    await adapter.step(session, 1);
    const c = await grab(session);
    results.still = { ...judgeStaticVelocity({ velocity: c.velocity, depth: c.depth, width: c.width, height: c.height, camPrev: b.cam, camCur: c.cam }), probe: c.probe };
    emit("still", results.still);

    // rigid: movingBox on, camera fixed.
    await adapter.setDynamics(session, { ...DYNAMICS_OFF, movingBox: true });
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after enabling movingBox");
    await adapter.step(session, 30);
    const r = await grab(session);
    const rigid = pathMotion(r.velocity, r.width, r.height, 2);
    const staticAfter = judgeStaticVelocity({ velocity: r.velocity, depth: r.depth, width: r.width, height: r.height, camPrev: r.cam, camCur: r.cam });
    const rigidStatus = rigid.moving > 50 ? "PASS" : rigid.count === 0 ? "UNCOVERED" : "FAIL";
    results.rigid = { status: combine([rigidStatus, staticAfter.status]), rigid, staticPixels: staticAfter, reasons: rigidStatus === "PASS" ? [] : [`rigid path pixels ${rigid.count}, moving ${rigid.moving}`] };
    emit("rigid", results.rigid);
    const judgeMs = Date.now() - tJudge;
    return { status: combine(Object.values(results).map((x) => x.status)), results, timings: { settleMs, judgeMs } };
  } finally {
    await withTimeout(adapter.setDynamics(session, DYNAMICS_OFF), 3000, "velocity teardown").catch(() => {});
  }
}

export async function runColdVelocityCheck(rawArgs = {}) {
  const args = { view: "cornell", shift: 0.03, settle: 160, ...rawArgs };
  const cArgs = canonicalVelocityArgs(args);
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${VELOCITY_CASE}/pg.case.json`), "utf8"));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-velocity", waitMs: 120_000 });
  const t0 = Date.now();
  let session;
  let prep;
  let outRun;
  let afterManifest = null;
  let cleanupMs = 0;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    prep = await prepareZeroStateL1Session(session, { repoRoot: REPO_ROOT, caseDef, tearDownFirst: false });
    outRun = await withTimeout(runVelocityOnPreparedSession(session, cArgs, caseDef, { quiet: !!rawArgs.quiet }), 90_000, "velocity check");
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
    checkId: "velocity",
    caseId: VELOCITY_CASE,
    args: cArgs,
    mode: "cold",
    extra: { gpuLockFile: lock.lockFile, chromeVersion: session?.chromeVersion ?? null }
  });
  return {
    protocol: "eengine-a2-velocity-v1",
    mode: "cold",
    case: VELOCITY_CASE,
    view: cArgs.view,
    shiftM: cArgs.shift,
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
  const args = parseVelocityArgs(process.argv.slice(2));
  const cArgs = canonicalVelocityArgs(args);
  const ledgerPath = args.ledger ? resolve(args.ledger) : defaultWarmLedgerPath(REPO_ROOT);
  const ledger = loadWarmLedger(ledgerPath);
  let summary;
  if (args.warm) {
    const t0 = Date.now();
    const warmRes = await daemonRpc("diag", "run_l1", { check: "velocity", args: cArgs }, { timeoutMs: 150_000 });
    warmRes.wallMs = Date.now() - t0;
    const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${VELOCITY_CASE}/pg.case.json`), "utf8"));
    summary = gateWarmL1Run({
      checkId: "velocity",
      warmSummary: warmRes,
      expectedState: { viewport: caseDef.viewport, renderScale: 1 },
      ledger,
      auditEvery: args.auditEvery
    });
    saveWarmLedger(ledgerPath, ledger);
  } else {
    summary = await runColdVelocityCheck(cArgs);
    recordColdRunInLedger(ledger, "velocity", summary);
    saveWarmLedger(ledgerPath, ledger);
  }
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-velocity-${args.warm ? "warm-" : ""}${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { mode: summary.mode, status: summary.status, downgraded: summary.downgraded ?? false, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(summary.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
