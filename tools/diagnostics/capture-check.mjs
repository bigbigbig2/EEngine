#!/usr/bin/env node
// L1 write-domain capture check (refactoring plan V2 §2.2 step 3, A2 / Q6): one gi-lab view, dynamics off.
//   node tools/diagnostics/capture-check.mjs [--view cornell] [--out file.json]
// Controls (each must come out as stated, otherwise the run FAILs):
//   unarmed      pre_taa_hdr unavailable while the taa.input tap is not armed (no silent fallback)
//   stale        armed but no frame committed since arming -> unavailable
//   tap          after one frame: tap available, tagged with the committed TAA frame
//   jitter       static camera, next frame: the tap is tagged with the next TAA frame and its content changes
//                (jittered reconstruction input). The input/output mean ratio is REPORTED, not gated: it measures
//                the reconstruction's energy (plan V2 §3 E, Q12), not the capture; the tap's identity rests on
//                the frame tag, the jitter change and the poison control.
//   poison       a known pattern written into the recycled transient after submit: pre_taa_hdr_legacy reads the
//                pattern, the tap is bit-identical to its pre-poison read
//   off          clearing the taps frees every staging byte and pre_taa_hdr is unavailable again
//   sssr stages  sssr_trace and sssr_raw both available on the same grid and not identical (denoise ran)
// Exit code follows verdict.mjs. Summary (no pixel arrays) in .local/validation/a2-capture-<stamp>.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession } from "./browser/session.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const CASE = "pg-seed-gi-lab";
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const OFF = { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };

function parseArgs(argv) {
  const o = { view: "specular", out: null, settle: 240 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--view") o.view = argv[++i];
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--out") o.out = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  return o;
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-capture", waitMs: 120_000 });
  const t0 = Date.now();
  const r = {};
  const cap = (s, names) => captureChannels(s, names, { float32: true });
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.setDynamics(session, OFF);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
    await adapter.setPose(session, { view: args.view });
    await adapter.step(session, args.settle);
    log("loaded", { ms: Date.now() - t0, view: args.view });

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
      frameToFrame: change, frameAdvanced,
      reconstructionEnergy: { status: "INFO", owner: "E (Q12)", inputOverOutputMean: energy, inputMean: sTap?.mean ?? null, outputMean: sOut?.mean ?? null }, taaFrames: [f1.pre_taa_hdr.probe?.taaFrame, f2.pre_taa_hdr.probe?.taaFrame]
    };

    const before = await cap(session, ["pre_taa_hdr", "pre_taa_hdr_legacy"]);
    const poison = await session.ecp("visual", "poison_taa_input_transient", { value: 4096 });
    const after = await cap(session, ["pre_taa_hdr", "pre_taa_hdr_legacy"]);
    const tapSame = relDiff(before.pre_taa_hdr, after.pre_taa_hdr);
    const legacyAfter = stats(after.pre_taa_hdr_legacy), legacyBefore = stats(before.pre_taa_hdr_legacy);
    r.poison = {
      status: poison.poisoned && tapSame?.changedValues === 0 && legacyAfter && legacyBefore && legacyAfter.mean > 10 * Math.max(legacyBefore.mean, 1e-6) ? "PASS" : poison.poisoned ? "FAIL" : "UNCOVERED",
      poison, tapChangedValues: tapSame?.changedValues ?? null, legacyMeanBefore: legacyBefore?.mean ?? null, legacyMeanAfter: legacyAfter?.mean ?? null
    };

    const sssr = await cap(session, ["sssr_trace", "sssr_raw"]);
    const sd = relDiff(sssr.sssr_trace, sssr.sssr_raw);
    r.sssrStages = {
      status: !sssr.sssr_trace.available || !sssr.sssr_raw.available ? "UNCOVERED" : sssr.sssr_trace.width === sssr.sssr_raw.width && sd && sd.changedValues > 0 ? "PASS" : "FAIL",
      trace: stats(sssr.sssr_trace), resolved: stats(sssr.sssr_raw), traceVsResolved: sd, reasons: [sssr.sssr_trace.reason, sssr.sssr_raw.reason].filter(Boolean)
    };

    const cleared = await session.ecp("visual", "clear_capture_taps", {});
    const offCap = await cap(session, ["pre_taa_hdr"]);
    r.off = { status: cleared.stagingBytes === 0 && !cleared.armed && !offCap.pre_taa_hdr.available ? "PASS" : "FAIL", cleared, armedStagingBytes: armedState.stagingBytes };
    for (const [k, v] of Object.entries(r)) log(k, v);
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
  const status = combine(Object.values(r).map((x) => x.status));
  const summary = { protocol: "eengine-a2-capture-v1", case: CASE, view: args.view, wallMs: Date.now() - t0, status, results: r };
  const dir = resolve(REPO_ROOT, ".local/validation");
  mkdirSync(dir, { recursive: true });
  const out = args.out ? resolve(args.out) : join(dir, `a2-capture-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  writeFileSync(out, JSON.stringify(summary, null, 2));
  log("done", { status, wallMs: summary.wallMs, out });
  process.exitCode = exitCodeFor(status);
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
