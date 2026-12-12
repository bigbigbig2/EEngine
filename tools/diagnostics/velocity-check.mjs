#!/usr/bin/env node
// L1 velocity check (refactoring plan V2 §2.2 step 2, A2 / Q5): one gi-lab view, dynamics off, three events.
//   node tools/diagnostics/velocity-check.mjs [--view cornell] [--shift 0.03] [--out file.json]
//   pan    camera translated right by --shift metres between two frames (no cut): every valid static pixel's
//          exported velocity must match the analytic reference (lib/velocity-check.mjs, p95 <= 0.05 px)
//   still  camera unchanged for one more frame (only the TAA jitter phase advances): static pixels must be ~0,
//          i.e. the jitter delta is removed exactly as NativeTaa does
//   rigid  movingBox on, camera fixed: production must report rigid-path pixels and they must move, while
//          static pixels stay ~0
// One browser, one GPU lock, ~1 minute. Exit code follows verdict.mjs (0 PASS, 1 FAIL, 2 INVALID, 3 error,
// 4 UNCOVERED). Writes the summary to .local/validation/a2-velocity-<stamp>.json (no pixel arrays).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { judgeStaticVelocity, pathMotion } from "./lib/velocity-check.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };

function parseArgs(argv) {
  const o = { view: "cornell", shift: 0.03, out: null, settle: 160 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--view") o.view = argv[++i];
    else if (argv[i] === "--shift") o.shift = Number(argv[++i]);
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!(o.shift > 0)) throw new Error("--shift must be positive");
  return o;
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-velocity", waitMs: 120_000 });
  const t0 = Date.now();
  const results = {};
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.setDynamics(session, OFF);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
    const pose = await adapter.setPose(session, { view: args.view });
    await adapter.step(session, args.settle);
    log("loaded", { ms: Date.now() - t0, view: args.view, pose });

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
    const flipped = Float32Array.from(b.velocity); for (let i = 0; i < b.width * b.height; i++) { flipped[i * 4] *= -1; flipped[i * 4 + 1] *= -1; }
    const jit = b.probe?.jitterRemoved?.uv ?? [0, 0];
    const jittered = Float32Array.from(b.velocity); for (let i = 0; i < b.width * b.height; i++) { jittered[i * 4] += jit[0] * b.width; jittered[i * 4 + 1] += jit[1] * b.height; }
    const ctl = (v) => judgeStaticVelocity({ velocity: v, depth: b.depth, width: b.width, height: b.height, camPrev: a.cam, camCur: b.cam }).status;
    results.pan.controls = { reversedSign: ctl(flipped), jitterKept: ctl(jittered), jitterDeltaPx: [jit[0] * b.width, jit[1] * b.height] };
    if (results.pan.controls.reversedSign !== "FAIL" || (Math.hypot(...results.pan.controls.jitterDeltaPx) > 0.1 && results.pan.controls.jitterKept !== "FAIL")) {
      results.pan.status = combine([results.pan.status, "INVALID"]);
      results.pan.reasons.push(`a negative control did not fire on real data: ${JSON.stringify(results.pan.controls)}`);
    }
    log("pan", results.pan);

    // still: one more frame at the same camera.
    await adapter.step(session, 1);
    const c = await grab(session);
    results.still = { ...judgeStaticVelocity({ velocity: c.velocity, depth: c.depth, width: c.width, height: c.height, camPrev: b.cam, camCur: c.cam }), probe: c.probe };
    log("still", results.still);

    // rigid: movingBox on, camera fixed.
    await adapter.setDynamics(session, { ...OFF, movingBox: true });
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after enabling movingBox");
    await adapter.step(session, 30);
    const r = await grab(session);
    const rigid = pathMotion(r.velocity, r.width, r.height, 2);
    const staticAfter = judgeStaticVelocity({ velocity: r.velocity, depth: r.depth, width: r.width, height: r.height, camPrev: r.cam, camCur: r.cam });
    const rigidStatus = rigid.moving > 50 ? "PASS" : rigid.count === 0 ? "UNCOVERED" : "FAIL";
    results.rigid = { status: combine([rigidStatus, staticAfter.status]), rigid, staticPixels: staticAfter, reasons: rigidStatus === "PASS" ? [] : [`rigid path pixels ${rigid.count}, moving ${rigid.moving}`] };
    log("rigid", results.rigid);
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
  const status = combine(Object.values(results).map((x) => x.status));
  const summary = { protocol: "eengine-a2-velocity-v1", case: CASE, view: args.view, shiftM: args.shift, wallMs: Date.now() - t0, status, results };
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-velocity-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(status);
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
