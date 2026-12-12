#!/usr/bin/env node
// L1 attribution check (refactoring plan V2 §2.2 step 4, A2 / Q7): RGB closure of the engine lighting terms on
// real frames plus the missing-evidence rows of the contribution table. Internal consistency only: it does not
// compare against Cycles (component-ledger / T1 do).
//   node tools/diagnostics/terms-check.mjs [--views cornell,specular] [--out file.json]
// One browser, one GPU lock. Exit code follows verdict.mjs; missing table rows are PENDING but reported, not
// merged into the closure verdict (they are owed by B/C/E/H/I, see lib/term-attribution.mjs).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession } from "./browser/session.mjs";
import { CLOSURE_TERMS, judgeClosure, missingEvidence } from "./lib/term-attribution.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
const CHANNELS = [...CLOSURE_TERMS, "term_total", "term_local_diff"];

function parseArgs(argv) {
  const o = { views: ["cornell", "specular", "alcove"], out: null, settle: 120, viewTimeoutMs: 90_000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--views") o.views = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (argv[i] === "--view-timeout") o.viewTimeoutMs = Number(argv[++i]) * 1000;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!o.views.length) throw new Error("--views is empty");
  return o;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-terms", waitMs: 120_000 });
  const t0 = Date.now();
  const views = {};
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.setDynamics(session, OFF);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
    await session.ecp("visual", "set_lighting_terms", { on: true });
    log("loaded", { ms: Date.now() - t0 });
    const withTimeout = (p, ms, what) => {
      let timer;
      const guard = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} exceeded ${ms / 1000} s`)), ms); });
      return Promise.race([p, guard]).finally(() => clearTimeout(timer));
    };
    for (const view of args.views) {
      // Explicit per-view timeout (plan V2 §2.4): a hang is reported as a run ERROR for that view, the run stops
      // dispatching (the page state is unknown) and never counts as an algorithm failure.
      try {
        await withTimeout(judgeView(view), args.viewTimeoutMs, `view ${view}`);
      } catch (e) {
        views[view] = { status: "ERROR", reasons: [String(e?.message ?? e)] };
        log("view", { view, ...views[view] });
        break;
      }
    }
    async function judgeView(view) {
      await adapter.setPose(session, { view });
      await adapter.step(session, args.settle);
      const ch = await captureChannels(session, CHANNELS, { float32: true });
      const unavailable = CHANNELS.filter((k) => !ch[k].available);
      if (unavailable.length) { views[view] = { status: "UNCOVERED", reasons: unavailable.map((k) => `${k}: ${ch[k].reason}`) }; log("view", { view, ...views[view] }); return; }
      const n = ch.term_total.width * ch.term_total.height;
      const sizes = new Set(CHANNELS.map((k) => `${ch[k].width}x${ch[k].height}`));
      if (sizes.size !== 1) { views[view] = { status: "INVALID", reasons: [`term grids differ: ${[...sizes].join(" ")}`] }; return; }
      const planes = Object.fromEntries(CHANNELS.map((k) => [k, ch[k].data]));
      views[view] = judgeClosure(planes, n);
      // Negative controls on the real capture (each must stop the pass): swapped R/B of total (equal-ish
      // luminance colour error), environment counted twice, one non-finite term value.
      const clone = () => Object.fromEntries(Object.entries(planes).map(([k, v]) => [k, Float32Array.from(v)]));
      const swap = clone(); for (let p = 0; p < n; p++) { const r = swap.term_total[p * 4]; swap.term_total[p * 4] = swap.term_total[p * 4 + 2]; swap.term_total[p * 4 + 2] = r; }
      const dup = clone(); for (let p = 0; p < n * 4; p++) if (p % 4 !== 3) dup.term_diff_ind[p] *= 2;
      const nan = clone(); { let p = 0; while (p < n && !(nan.term_total[p * 4 + 3] > 0.5)) p++; nan.term_sun[p * 4] = NaN; }
      const controls = { swapRB: judgeClosure(swap, n).status, envTwice: judgeClosure(dup, n).status, nonFinite: judgeClosure(nan, n).status };
      const fired = controls.swapRB === "FAIL" && controls.envTwice === "FAIL" && controls.nonFinite === "INVALID";
      views[view].controls = controls;
      if (!fired) { views[view].status = combine([views[view].status, "INVALID"]); (views[view].reasons ??= []).push(`a negative control did not fire on real data: ${JSON.stringify(controls)}`); }
      log("view", { view, ...views[view] });
    }
  } finally {
    await session?.ecp("visual", "set_lighting_terms", { on: false }).catch(() => {});
    await session?.close().catch(() => {});
    lock.release();
  }
  const missingViews = args.views.filter((v) => !views[v]);
  for (const v of missingViews) views[v] = { status: "UNCOVERED", reasons: ["not dispatched after an earlier view error"] };
  const status = combine(Object.values(views).map((v) => v.status));
  const summary = { protocol: "eengine-a2-terms-v1", case: CASE, wallMs: Date.now() - t0, status, views, missingEvidence: missingEvidence() };
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-terms-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, wallMs: summary.wallMs, pendingRows: summary.missingEvidence.length, out });
  process.exitCode = exitCodeFor(status);
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
