#!/usr/bin/env node
// L1 attribution check (refactoring plan V2 §2.2 step 4, A2 / Q7; warm-session L1 support §2.9 R0-4 / Q16).
//   node tools/diagnostics/terms-check.mjs [--views cornell,specular,alcove] [--settle 120] [--warm] [--out file.json]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { daemonRpc } from "../ecp/client.mjs";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession } from "./browser/session.mjs";
import { CLOSURE_TERMS, LOCAL_SUB_TERMS, MULTI_DOMAIN_TERMS, USGRF_SUB_TERMS, judgeClosure, missingEvidence } from "./lib/term-attribution.mjs";
import { withBudget } from "./lib/l1-budget.mjs";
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
import { validateTermBatch } from "./lib/signal-identity.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

export const TERMS_CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const CHANNELS = [...CLOSURE_TERMS, "term_total", ...LOCAL_SUB_TERMS, ...USGRF_SUB_TERMS, ...MULTI_DOMAIN_TERMS];

export function parseTermsArgs(argv) {
  const o = { views: ["cornell", "specular", "alcove"], out: null, settle: 120, viewTimeoutMs: 90_000, warm: false, auditEvery: DEFAULT_COLD_AUDIT_EVERY, ledger: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--views") o.views = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (argv[i] === "--view-timeout") o.viewTimeoutMs = Number(argv[++i]) * 1000;
    else if (argv[i] === "--warm") o.warm = true;
    else if (argv[i] === "--audit-every") o.auditEvery = Number(argv[++i]);
    else if (argv[i] === "--ledger") o.ledger = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!o.views.length) throw new Error("--views is empty");
  return o;
}

export function canonicalTermsArgs(args) {
  return {
    views: [...(args.views ?? ["cornell", "specular", "alcove"])],
    settle: Number(args.settle ?? 120),
    viewTimeoutMs: Number(args.viewTimeoutMs ?? 90_000)
  };
}

/**
 * Pure validation helper for captured lighting-term channels:
 * - Safely handles uncaptured trailing channels after early break (`!ch[k]?.available` -> `UNCOVERED`, zero TypeError).
 * - Rejects missing, non-integer, or cross-batch mismatched `meta.frameCount` as `INVALID`.
 */
export function validateCapturedTermChannels(ch, channels = CHANNELS) {
  const unavailable = channels.filter((k) => !ch[k]?.available);
  if (unavailable.length) {
    return {
      ok: false,
      verdict: {
        status: "UNCOVERED",
        reasons: unavailable.map(
          (k) => `${k}: ${ch[k]?.reason ?? "not captured (stopped after earlier unavailable channel)"}`
        )
      }
    };
  }
  const sizes = new Set(channels.map((k) => `${ch[k].width}x${ch[k].height}`));
  if (sizes.size !== 1) {
    return {
      ok: false,
      verdict: { status: "INVALID", reasons: [`term grids differ: ${[...sizes].join(" ")}`] }
    };
  }
  const frameCounts = channels.map((k) => ch[k].meta?.frameCount);
  const missingFrameMeta = channels.filter((_, idx) => !Number.isSafeInteger(frameCounts[idx]) || frameCounts[idx] < 0);
  if (missingFrameMeta.length) {
    return {
      ok: false,
      verdict: {
        status: "INVALID",
        reasons: [`term capture missing valid integer meta.frameCount on: ${missingFrameMeta.join(", ")}`]
      }
    };
  }
  const frames = new Set(frameCounts);
  if (frames.size !== 1) {
    return {
      ok: false,
      verdict: {
        status: "INVALID",
        reasons: [`term capture frames differ across batches: ${[...frames].join(" ")}`]
      }
    };
  }
  try {
    return { ok: true, verdict: null, identity: validateTermBatch(ch, channels) };
  } catch (error) {
    return { ok: false, verdict: { status: "INVALID", reasons: [error.message] } };
  }
}

/**
 * M0 multi-domain finiteness & cross-domain conservation audit (term_media & term_transmission).
 * Returns `{ status, nonFiniteValues, mediaMaxAbs, transmissionMaxAbs, reasons }`.
 */
export function auditMultiDomainTerms(planes, pixelCount) {
  let nonFiniteValues = 0;
  let mediaMaxAbs = 0;
  let transmissionMaxAbs = 0;
  let negativeValues = 0;
  for (const mk of MULTI_DOMAIN_TERMS) {
    const arr = planes[mk];
    if (!arr || arr.length < pixelCount * 4) {
      return {
        status: "UNCOVERED",
        nonFiniteValues: 0,
        negativeValues: 0,
        mediaMaxAbs: 0,
        transmissionMaxAbs: 0,
        reasons: [`multi-domain channel ${mk} missing or truncated`]
      };
    }
    for (let p = 0; p < pixelCount; p++) {
      const base = p * 4;
      for (let c = 0; c < 3; c++) {
        const v = arr[base + c];
        if (!Number.isFinite(v)) {
          nonFiniteValues++;
        } else {
          if (v < -1e-4) negativeValues++;
          const av = Math.abs(v);
          if (mk === "term_media" && av > mediaMaxAbs) mediaMaxAbs = av;
          if (mk === "term_transmission" && av > transmissionMaxAbs) transmissionMaxAbs = av;
        }
      }
      if (!Number.isFinite(arr[base + 3])) {
        nonFiniteValues++;
      }
    }
  }
  const reasons = [];
  if (nonFiniteValues > 0) reasons.push(`multi-domain terms had ${nonFiniteValues} non-finite values`);
  if (negativeValues > 0) reasons.push(`multi-domain terms had ${negativeValues} negative RGB values (< -1e-4)`);
  const status = nonFiniteValues > 0 || negativeValues > 0 ? "INVALID" : "PASS";
  return { status, nonFiniteValues, negativeValues, mediaMaxAbs: +mediaMaxAbs.toFixed(6), transmissionMaxAbs: +transmissionMaxAbs.toFixed(6), reasons };
}

export async function runTermsOnPreparedSession(session, args, caseDef, { quiet = false } = {}) {
  const adapter = ADAPTERS[caseDef.adapter];
  const emit = quiet ? () => {} : log;
  const views = {};
  const pending = {};
  let settleMs = 0;
  let judgeMs = 0;
  try {
    await session.ecp("visual", "set_lighting_terms", { on: true });
    async function judgeView(view) {
      const ts = Date.now();
      await adapter.setPose(session, { view });
      await adapter.step(session, args.settle);
      settleMs += Date.now() - ts;
      const tj = Date.now();
      const ch = {};
      for (const k of CHANNELS) {
        const single = await captureChannels(session, [k], { float32: false });
        ch[k] = single[k];
        if (!ch[k]?.available) break;
      }
      const check = validateCapturedTermChannels(ch, CHANNELS);
      if (!check.ok) {
        pending[view] = check.verdict;
        judgeMs += Date.now() - tj;
        if (check.verdict.status === "UNCOVERED") {
          emit("view", { view, ...pending[view] });
        }
        return;
      }
      const n = ch.term_total.width * ch.term_total.height;
      const planes = Object.fromEntries(CHANNELS.map((k) => [k, ch[k].data]));
      pending[view] = judgeClosure(planes, n);
      pending[view].identity = check.identity;
      const multiDomain = auditMultiDomainTerms(planes, n);
      pending[view].multiDomain = multiDomain;
      if (multiDomain.status !== "PASS") {
        pending[view].status = combine([pending[view].status, multiDomain.status]);
        (pending[view].reasons ??= []).push(...multiDomain.reasons);
      }
      // M0 fix: when 0 deferred pixels are covered (`UNCOVERED`), return UNCOVERED (exit 4) cleanly
      // instead of falling through into out-of-bounds NaN injection and downgrading to INVALID (exit 2).
      if ((pending[view].covered ?? 0) === 0) {
        judgeMs += Date.now() - tj;
        emit("view", { view, ...pending[view] });
        return;
      }
      const swapTotal = Float32Array.from(planes.term_total);
      for (let p = 0; p < n; p++) { const r = swapTotal[p * 4]; swapTotal[p * 4] = swapTotal[p * 4 + 2]; swapTotal[p * 4 + 2] = r; }
      const dupDiff = Float32Array.from(planes.term_diff_ind);
      for (let p = 0; p < n * 4; p++) if (p % 4 !== 3) dupDiff[p] *= 2;
      let nanIdx = 0;
      while (nanIdx < n && !(planes.term_total[nanIdx * 4 + 3] > 0.5)) nanIdx++;
      let nonFiniteStatus = "UNCOVERED";
      if (nanIdx < n) {
        const savedSun = planes.term_sun[nanIdx * 4];
        planes.term_sun[nanIdx * 4] = NaN;
        try {
          nonFiniteStatus = judgeClosure(planes, n).status;
        } finally {
          planes.term_sun[nanIdx * 4] = savedSun;
        }
      }
      const savedMedia0 = planes.term_media[0];
      planes.term_media[0] = NaN;
      let mediaNonFiniteStatus;
      try {
        mediaNonFiniteStatus = auditMultiDomainTerms(planes, n).status;
      } finally {
        planes.term_media[0] = savedMedia0;
      }
      const controls = {
        swapRB: judgeClosure({ ...planes, term_total: swapTotal }, n).status,
        envTwice: judgeClosure({ ...planes, term_diff_ind: dupDiff }, n).status,
        nonFinite: nonFiniteStatus,
        multiDomainNonFinite: mediaNonFiniteStatus
      };
      let localControlOk = true;
      if ((pending[view].localSplitPixels ?? 0) > 0) {
        const swapLocalDiff = Float32Array.from(planes.term_local_diff);
        for (let p = 0; p < n; p++) {
          const r = swapLocalDiff[p * 4], b = swapLocalDiff[p * 4 + 2];
          swapLocalDiff[p * 4] = b * (0.0722 / 0.2126);
          swapLocalDiff[p * 4 + 2] = r * (0.2126 / 0.0722);
        }
        controls.swapLocalIsoLuma = judgeClosure({ ...planes, term_local_diff: swapLocalDiff }, n).status;
        localControlOk = controls.swapLocalIsoLuma === "FAIL";
      }
      const fired =
        controls.swapRB === "FAIL" &&
        controls.envTwice === "FAIL" &&
        controls.nonFinite === "INVALID" &&
        controls.multiDomainNonFinite === "INVALID" &&
        localControlOk;
      pending[view].controls = controls;
      if (!fired) {
        pending[view].status = combine([pending[view].status, "INVALID"]);
        (pending[view].reasons ??= []).push(`a negative control did not fire on real data: ${JSON.stringify(controls)}`);
      }
      judgeMs += Date.now() - tj;
      emit("view", { view, ...pending[view] });
    }
    for (const view of args.views) {
      const r = await withBudget(judgeView(view).then(() => null, (err) => ({ status: "ERROR", reasons: [String(err?.message ?? err)] })), args.viewTimeoutMs, `view ${view}`);
      if (r?.timedOut || r?.status === "ERROR") {
        views[view] = { status: r.status, reasons: r.reasons };
        emit("view", { view, ...views[view] });
        break;
      }
      views[view] = pending[view];
    }
  } finally {
    await withTimeout(session.ecp("visual", "set_lighting_terms", { on: false }), 3000, "terms teardown").catch(() => {});
  }
  const missingViews = args.views.filter((v) => !views[v]);
  for (const v of missingViews) views[v] = { status: "UNCOVERED", reasons: ["not dispatched after an earlier view error"] };
  return {
    status: combine(Object.values(views).map((v) => v.status)),
    views,
    missingEvidence: missingEvidence(),
    timings: { settleMs, judgeMs }
  };
}

export async function runColdTermsCheck(rawArgs = {}) {
  const args = { views: ["cornell", "specular", "alcove"], settle: 120, viewTimeoutMs: 90_000, ...rawArgs };
  const cArgs = canonicalTermsArgs(args);
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${TERMS_CASE}/pg.case.json`), "utf8"));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-terms", waitMs: 120_000 });
  const t0 = Date.now();
  let session;
  let prep;
  let outRun;
  let afterManifest = null;
  let cleanupMs = 0;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    prep = await prepareZeroStateL1Session(session, { repoRoot: REPO_ROOT, caseDef, tearDownFirst: false });
    outRun = await runTermsOnPreparedSession(session, cArgs, caseDef, { quiet: !!rawArgs.quiet });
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
    checkId: "terms",
    caseId: TERMS_CASE,
    args: cArgs,
    mode: "cold",
    extra: { gpuLockFile: lock.lockFile, chromeVersion: session?.chromeVersion ?? null }
  });
  return {
    protocol: "eengine-a2-terms-v1",
    mode: "cold",
    case: TERMS_CASE,
    viewsRequested: cArgs.views,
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
    views: outRun.views,
    missingEvidence: outRun.missingEvidence
  };
}

async function main() {
  const args = parseTermsArgs(process.argv.slice(2));
  const cArgs = canonicalTermsArgs(args);
  const ledgerPath = args.ledger ? resolve(args.ledger) : defaultWarmLedgerPath(REPO_ROOT);
  const ledger = loadWarmLedger(ledgerPath);
  let summary;
  if (args.warm) {
    const t0 = Date.now();
    const warmRes = await daemonRpc("diag", "run_l1", { check: "terms", args: cArgs }, { timeoutMs: 180_000 });
    warmRes.wallMs = Date.now() - t0;
    const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${TERMS_CASE}/pg.case.json`), "utf8"));
    summary = gateWarmL1Run({
      checkId: "terms",
      warmSummary: warmRes,
      expectedState: { viewport: caseDef.viewport, renderScale: 1 },
      ledger,
      auditEvery: args.auditEvery
    });
    saveWarmLedger(ledgerPath, ledger);
  } else {
    summary = await runColdTermsCheck(cArgs);
    recordColdRunInLedger(ledger, "terms", summary);
    saveWarmLedger(ledgerPath, ledger);
  }
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-terms-${args.warm ? "warm-" : ""}${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { mode: summary.mode, status: summary.status, downgraded: summary.downgraded ?? false, wallMs: summary.wallMs, pendingRows: summary.missingEvidence?.length ?? 0, out });
  process.exitCode = exitCodeFor(summary.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
