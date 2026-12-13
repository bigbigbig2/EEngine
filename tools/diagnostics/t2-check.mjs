#!/usr/bin/env node
// L1 T2 reference check (refactoring plan V2 §2.2 step 5, A3 / Q8).
//   node tools/diagnostics/t2-check.mjs [--view specular] [--other cornell] [--samples 16] [--out file.json]
// T2 = Capture-only zero-amortization (knob registry overrides) + the taa.input tap averaged over N jittered
// frames at frozen time. Controls:
//   reset A→B→A   T2 at view A, visit view B, return to A with a full reset, T2 again: the two must agree within
//                 2x the split-half noise of the first accumulation (no residue from B or from history).
//   halves         first-half vs second-half mean of one accumulation: the reference's own noise floor.
//   stale frame    capturing the tap twice without rendering must be rejected (same TAA frame), i.e. a repeated
//                 sample can never enter an average.
//   history        T2 (tap average) vs production TAA output at the same frame: REPORTED (INFO) — the gap is the
//                 reconstruction's own bias (Q12, owner E), which T2 is meant to separate.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { setT2, settleT2, t2Set } from "./oracles/t2-reference.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
const args = (() => {
  const o = { view: "specular", other: "cornell", samples: 16, settle: 240, out: null };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--view") o.view = a[++i];
    else if (a[i] === "--other") o.other = a[++i];
    else if (a[i] === "--samples") o.samples = Math.max(8, Number(a[++i]));
    else if (a[i] === "--settle") o.settle = Number(a[++i]);
    else if (a[i] === "--out") o.out = a[++i];
    else throw new Error(`unknown option ${a[i]}`);
  }
  return o;
})();

/** Relative mean absolute difference over RGB of two float rgb planes. */
export function relMad(a, b) {
  let d = 0, m = 0;
  for (let i = 0; i < a.length; i++) { if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue; d += Math.abs(a[i] - b[i]); m += 0.5 * (Math.abs(a[i]) + Math.abs(b[i])); }
  return m > 0 ? d / m : null;
}

async function tapAverage(session, adapter, n) {
  const halves = [null, null];
  let last = null, lastTaa = null, historyResets = 0;
  for (let f = 0; f < n; f++) {
    await adapter.step(session, 1, 0);
    const c = await captureChannels(session, ["pre_taa_hdr"], { float32: false });
    if (!c.pre_taa_hdr.available) throw new Error(`tap unavailable: ${c.pre_taa_hdr.reason}`);
    // Sample identity = monotonic tap commit serial. The TAA frame index restarts at 0 when history is invalidated;
    // count those restarts (they do not affect T2, which averages the history-free input).
    const tf = c.pre_taa_hdr.probe.commitSerial, taa = c.pre_taa_hdr.probe.taaFrame;
    if (last !== null && tf <= last) throw new Error(`tap commit did not advance (${last} -> ${tf})`);
    if (lastTaa !== null && taa <= lastTaa) historyResets++;
    last = tf; lastTaa = taa;
    const v = pick(c.pre_taa_hdr, [0, 1, 2]);
    const h = f < n / 2 ? 0 : 1;
    halves[h] ??= new Float64Array(v.length);
    for (let i = 0; i < v.length; i++) halves[h][i] += v[i];
  }
  const k = n / 2;
  const h0 = Float32Array.from(halves[0], (x) => x / k), h1 = Float32Array.from(halves[1], (x) => x / k);
  const mean = Float32Array.from(h0, (x, i) => 0.5 * (x + h1[i]));
  return { mean, h0, h1, lastFrame: last, historyResets };
}

async function main() {
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const t2 = t2Set(JSON.parse(readFileSync(resolve(REPO_ROOT, "tools/diagnostics/knobs/registry.json"), "utf8")));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a3-t2", waitMs: 120_000 });
  const t0 = Date.now();
  const r = {};
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.setDynamics(session, OFF);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
    const settles = [];
    const readFrameCount = () => session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
    const waitForT2Ready = async ({ maxFrames = 300, batch = 4, postWarm = 16 } = {}) => {
      let stepped = 0;
      let stableBatches = 0;
      let lastState = null;
      while (stepped < maxFrames) {
        const before = await readFrameCount();
        await adapter.step(session, batch, 0);
        stepped += batch;
        const after = await readFrameCount();
        const committed = after - before;
        const st = await session.page.evaluate(() => {
          const b = globalThis.__EENGINE_ECP__;
          const r = b?.renderer;
          const gi = b?.scene ? r?.globalIlluminationEvidence?.(b.scene) : null;
          const res = r?.resolutionEvidence?.() ?? null;
          const giState = b?.scene ? r?.globalIlluminationOracleWorldState?.(b.scene) : null;
          const physical = Boolean(b?.scene?.physical_environment?.source === "physical");
          const screenReady = giState?.screenProbes?.isReadyFor?.(gi?.profile ?? "quality", physical) ?? true;
          return {
            profile: gi?.profile ?? null,
            worldReady: Boolean(gi?.worldReady),
            probesPerUpdate: gi?.probesPerUpdate ?? 0,
            sunVsmReady: gi?.surfaceCache?.sunVsmReady ?? true,
            screenReady,
            lastDeferral: res?.lastDeferral ?? "none",
          };
        });
        lastState = { ...st, committed, stepped };
        const readyNow =
          committed === batch &&
          st.lastDeferral === "none" &&
          st.profile === "quality" &&
          st.worldReady &&
          st.screenReady &&
          st.probesPerUpdate > 0 &&
          st.sunVsmReady;
        stableBatches = readyNow ? stableBatches + 1 : 0;
        if (stableBatches >= 2) break;
      }
      if (postWarm > 0) await adapter.step(session, postWarm, 0);
      return lastState;
    };
    const visit = async (view) => {
      await adapter.setPose(session, { view });
      const beforeReset = await readFrameCount();
      await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
      await adapter.step(session, args.settle, 0);
      const s = await settleT2(session, adapter);
      const afterSettle = await readFrameCount();
      settles.push({ view, settled: s.settled, frames: s.frames, committedFrames: afterSettle - beforeReset, lastWindows: s.windows.slice(-4) });
      return s.settled;
    };
    await setT2(session, t2, true);
    // Prewarm T2 async quality-GI / sun-VSM / full-SSSR compute pipelines and clear frame deferrals
    // before Visit 1's deterministic reset so Visit 1/2/3 execute identical committed frame counts & RNG phases.
    const prewarm = await waitForT2Ready();
    log("prewarm", prewarm);
    if (!(await visit(args.view))) {
      // The reference never reached a steady state at frozen time: T2 is not qualified on this build (INVALID).
      r.settle = { status: "INVALID", reasons: [`T2 did not settle at ${args.view}`], settles };
      await setT2(session, t2, false);
      for (const [k, v] of Object.entries(r)) log(k, v);
      return finish(r, t0);
    }
    const prod = await captureChannels(session, ["linear_hdr"], { float32: false });
    const first = await tapAverage(session, adapter, args.samples);
    const halfNoise = relMad(first.h0, first.h1);
    // Qualification (plan V2 §9.2 "以分块收敛及自对照判资格"): split-half agreement within 2 % and no TAA history
    // restart during the frozen accumulation; otherwise the reference itself is not usable (INVALID).
    const qualified = halfNoise !== null && halfNoise <= 0.02 && first.historyResets === 0;
    r.halves = { status: halfNoise === null ? "UNCOVERED" : qualified ? "PASS" : "INVALID", splitHalfRelMad: halfNoise, samples: args.samples, taaHistoryResets: first.historyResets, settle: settles[0] };

    // stale-frame negative control: two reads with no rendered frame in between share one TAA frame.
    const s1 = await captureChannels(session, ["pre_taa_hdr"], { float32: false });
    const s2 = await captureChannels(session, ["pre_taa_hdr"], { float32: false });
    const sameFrame = s1.pre_taa_hdr.probe?.commitSerial === s2.pre_taa_hdr.probe?.commitSerial;
    r.staleFrame = { status: sameFrame ? "PASS" : "FAIL", note: "accumulate() rejects a non-advancing tap commit; two reads without a render share one commit", commits: [s1.pre_taa_hdr.probe?.commitSerial, s2.pre_taa_hdr.probe?.commitSerial] };

    await visit(args.other);
    await adapter.step(session, 30, 0);
    if (!(await visit(args.view))) r.resetSettle = { status: "INVALID", reasons: [`T2 did not re-settle at ${args.view} after ${args.other}`], settles };
    const second = await tapAverage(session, adapter, args.samples);
    const aba = relMad(first.mean, second.mean);
    const bound = 2 * (halfNoise ?? 0);
    // The A->B->A bound is only meaningful when the reference qualified; otherwise it is undecided.
    r.resetABA = { status: !qualified ? "UNCOVERED" : aba !== null && aba <= Math.max(bound, 1e-4) ? "PASS" : "FAIL", relMad: aba, bound, other: args.other, settle: settles.at(-1) };
    // A->A control: the same reset + settle protocol without visiting B. If A->A is as far as A->B->A the gap is the
    // reset/settle reproducibility itself; if A->A is inside the bound and A->B->A is not, B left a residue.
    await visit(args.view);
    const third = await tapAverage(session, adapter, args.samples);
    const aa = relMad(first.mean, third.mean);
    const residueFromB = aba !== null && aa !== null && aba > Math.max(bound, 1e-4) && aa <= Math.max(bound, 1e-4);
    r.resetAA = { status: !qualified ? "UNCOVERED" : aa !== null && aa <= Math.max(bound, 1e-4) ? "PASS" : "FAIL", relMad: aa, bound, attribution: r.resetABA.status !== "FAIL" ? null : residueFromB ? `residue from ${args.other} survives the reset (owner C: resetPoseState)` : "reset + settle is not reproducible even without another view (owner C: resetPoseState / convergence)" };

    const prodHdr = pick(prod.linear_hdr, [0, 1, 2]);
    r.history = { status: "INFO", owner: "E (Q12)", t2VsProductionRelMad: prodHdr.length === first.mean.length ? relMad(first.mean, prodHdr) : null, note: "reconstruction bias, not a T2 defect" };
    await setT2(session, t2, false);
    for (const [k, v] of Object.entries(r)) log(k, v);
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
  return finish(r, t0);
}

function finish(r, t0) {
  const status = combine(Object.values(r).map((x) => x.status));
  const summary = { protocol: "eengine-a3-t2-v1", case: CASE, view: args.view, wallMs: Date.now() - t0, status, results: r };
  const out = args.out ? resolve(args.out) : join(resolve(REPO_ROOT, ".local/validation"), `a3-t2-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(status);
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
