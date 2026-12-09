#!/usr/bin/env node
// Knob sweep (render diagnostics v3, D4 merged card part B): performance and quality in one ledger.
//   node tools/diagnostics/knobs/sweep.mjs [--case pg-seed-gi-lab] [--knobs id,id] [--static p,p] [--motion p]
//                                         [--frames 48] [--t2-frames 64] [--no-calibrate]
// 1. T2 calibration (unless --no-calibrate): on the T0 case pg-l3-sun-shadow-edge, the T2 reference mode's
//    accumulated sun visibility must agree with the analytic T0 truth (same draft thresholds as the case).
// 2. T2 reference per static pose: all amortizations off (Capture-only owner switches + full-rate settings),
//    64 jittered frames averaged at frozen time (oracles/t2-reference.mjs).
// 3. For every knob with a switch (typed setting or Capture-only owner switch): production (base) vs off.
//    static quality cost = error area of base vs T2 minus error area of off vs T2 (what the amortization costs
//                          on a converged view), per pose, worst pose counts;
//    motion quality cost = temporal error (live vs frozen settle) with base minus with off on a sweep pose;
//    performance benefit = GPU ms (ECP perf capture timestamps) off minus base.
//    Knobs without a switch get verdict "not-applicable" / "unlocated" with the registry's reason.
// Writes .local/diagnostics/knobs-<stamp>/{knobs.json,report.html}. Verdict rules are drafts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../../ecp/gpu-lock.mjs";
import { ADAPTERS } from "../browser/adapters.mjs";
import { REPO_ROOT, captureChannels, exportSceneForOracle, openSession, pick } from "../browser/session.mjs";
import { detectTemporalError } from "../detectors/temporal.mjs";
import { detectShadowEdges } from "../detectors/shadow-edge.mjs";
import { detectLeaks } from "../detectors/leak.mjs";
import { reconstructSurface } from "../oracles/surface.mjs";
import { analyticSunVisibility } from "../oracles/t0-analytic-shadow.mjs";
import { T2_DEFAULTS, accumulate, applySetting, armOverrides, setT2, t2Set } from "../oracles/t2-reference.mjs";
import { evaluateMetrics } from "../verdict.mjs";

const REGISTRY = resolve(REPO_ROOT, "tools/diagnostics/knobs/registry.json");
const CASES = resolve(REPO_ROOT, "validation/labs/proving-ground");

export const SWEEP_DEFAULTS = Object.freeze({
  // Verdict rules (draft, AGENTS.md rule 4: freezing needs user approval)
  maxStaticCost: 0.002, // extra error-area fraction vs T2 caused by the amortization on a converged view
  maxMotionCost: 0.005, // extra temporal error area while moving
  minBenefitMs: 0.05, // below this GPU saving the amortization is not worth any quality cost
  tightenBenefitMs: 0.2
});

function parseArgs(argv) {
  const o = { caseId: "pg-seed-gi-lab", knobs: null, staticPoses: ["cornell", "specular", "pillars"], motionPose: "s-redwall-gate", frames: 48, t2Frames: T2_DEFAULTS.frames, calibrate: true, calibratePoses: ["pillars-e35a60", "table-e35a60", "slant-e60a60"] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--case") o.caseId = argv[++i];
    else if (a === "--knobs") o.knobs = argv[++i].split(",");
    else if (a === "--static") o.staticPoses = argv[++i].split(",").filter(Boolean);
    else if (a === "--motion") o.motionPose = argv[++i] || null;
    else if (a === "--frames") o.frames = Number(argv[++i]);
    else if (a === "--t2-frames") o.t2Frames = Number(argv[++i]);
    else if (a === "--no-calibrate") o.calibrate = false;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

const loadCase = (id) => {
  const c = JSON.parse(readFileSync(join(CASES, id, "pg.case.json"), "utf8"));
  c.thresholdsResolved = JSON.parse(readFileSync(join(CASES, id, c.thresholds ?? "thresholds.json"), "utf8"));
  return c;
};
const log = (stage, data) => console.log(JSON.stringify({ stage, ...data }));
const r5 = (v) => (Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : v);

/** Levels: base (production) and off (amortization disabled). Null when the knob has no switch. */
export function knobLevels(knob) {
  const s = knob.switch;
  if (s.kind === "setting" && !String(s.setter).includes(" ")) return [{ id: "base", kind: "setting", patch: s.base }, { id: "off", kind: "setting", patch: s.off }];
  if (s.kind === "capture-override") return [{ id: "base", kind: "override", off: [] }, { id: "off", kind: "override", off: [s.override] }];
  return null;
}

async function applyLevel(session, knob, level) {
  if (level.kind === "setting") return applySetting(session, knob.switch.setter, level.patch);
  return armOverrides(session, level.off);
}

/** GPU ms per frame: ECP perf capture (hardware timestamps) while the paused page is stepped; fallback wall ms. */
async function measureGpu(session, hook, frames) {
  return session.page.evaluate(async ({ hook, frames }) => {
    const lab = globalThis[hook];
    const bridge = globalThis.__EENGINE_ECP__;
    const device = bridge.renderer.device;
    let done = false, result = null, error = null;
    const p = bridge.invoke("perf", "capture", { frames, warmup: 8, timeoutMs: 60000 }).then((r) => { result = r; }).catch((e) => { error = String(e?.message ?? e); }).finally(() => { done = true; });
    const wall = [];
    for (let k = 0; k < frames + 40 && !done; k++) {
      const t0 = performance.now();
      lab.frames(1);
      await device.queue.onSubmittedWorkDone();
      wall.push(performance.now() - t0);
    }
    for (let k = 0; k < 200 && !done; k++) { lab.frames(1); await device.queue.onSubmittedWorkDone(); }
    await p;
    wall.sort((a, b) => a - b);
    const g = result?.gpuCommandMs ?? null; // ECP perf capture: per-frame GPU command span (timestamp queries)
    return { gpuMs: g?.p50 ?? null, gpuMsP99: g?.p99 ?? null, gpuFrames: result?.completeGpuFrames ?? 0, wallMsP50: wall.length ? wall[wall.length >> 1] : null, error };
  }, { hook, frames });
}

async function hdr(session) {
  const c = await captureChannels(session, ["linear_hdr", "depth_linear"], { float32: false });
  return { hdr: pick(c.linear_hdr, [0, 1, 2]), dist: pick(c.depth_linear, [0]), width: c.linear_hdr.width, height: c.linear_hdr.height };
}

const errVs = (img, ref) => detectTemporalError({ width: img.width, height: img.height, live: img.hdr, settled: ref }).metrics;

async function openCase(session, caseDef) {
  const adapter = ADAPTERS[caseDef.adapter];
  await session.page.setViewportSize({ width: caseDef.viewport[0], height: caseDef.viewport[1] });
  await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
  await adapter.ready(session);
  await adapter.configure(session, caseDef);
  return adapter;
}

/** T2 calibration on the T0 case: accumulated T2 sun visibility vs analytic truth, production single frame alongside. */
async function calibrateT2(session, set, args) {
  const caseDef = loadCase("pg-l3-sun-shadow-edge");
  const adapter = await openCase(session, caseDef);
  await adapter.step(session, 2);
  const poses = caseDef.poses.filter((p) => args.calibratePoses.includes(p.id));
  const out = [];
  for (const pose of poses) {
    if (pose.sun) await adapter.setSun(session, pose.sun);
    await adapter.setPose(session, pose);
    await setT2(session, set, false);
    await adapter.waitForFrames(session);
    await adapter.step(session, caseDef.settleFrames ?? 96);
    const base = await captureChannels(session, ["sun_shadow", "geo_normal"], { float32: false });
    const geo = await captureChannels(session, ["depth_linear"]);
    await setT2(session, set, true);
    await adapter.waitForFrames(session);
    await adapter.step(session, T2_DEFAULTS.settleFrames);
    const acc = await accumulate(session, adapter, { sun_shadow: [0] }, { frames: args.t2Frames });
    await setT2(session, set, false);
    const scene = await exportSceneForOracle(session);
    const { width, height } = geo.depth_linear;
    const surface = reconstructSurface({ width, height, depth: pick(geo.depth_linear, [1]), linearDistance: pick(geo.depth_linear, [0]), normal: pick(base.geo_normal, [0, 1, 2]), camera: geo.depth_linear.meta.camera }, { sunDirection: scene.sunDirection, ...(caseDef.surface ?? {}) });
    const truth = analyticSunVisibility(surface, scene.triangles, caseDef.oracle?.options ?? {}).truth;
    const score = (engine) => {
      const edge = detectShadowEdges({ surface, truth, engine }, caseDef.detectors?.["shadow-edge"] ?? {});
      const leak = detectLeaks({ surface, truth, engine, dTruth: edge.maps.dTruth }, caseDef.detectors?.leak ?? {});
      const metrics = { "shadow-edge": edge.metrics, leak: leak.metrics };
      return { metrics, verdict: evaluateMetrics(metrics, caseDef.thresholdsResolved).status };
    };
    const production = score(pick(base.sun_shadow, [0]));
    const t2 = score(acc.mean.sun_shadow);
    const row = { pose: pose.id, t2: { verdict: t2.verdict, offsetAbsP99Px: t2.metrics["shadow-edge"].offsetAbsP99Px, jagTileMaxPx: t2.metrics["shadow-edge"].jagTileMaxPx, missedEdgeFraction: t2.metrics["shadow-edge"].missedEdgeFraction, leakMaxComponentPx: t2.metrics.leak.leakMaxComponentPx }, production: { verdict: production.verdict, offsetAbsP99Px: production.metrics["shadow-edge"].offsetAbsP99Px, jagTileMaxPx: production.metrics["shadow-edge"].jagTileMaxPx, leakMaxComponentPx: production.metrics.leak.leakMaxComponentPx } };
    out.push(row);
    log("t2-calibration", row);
  }
  return { case: caseDef.id, frames: args.t2Frames, poses: out, pass: out.length > 0 && out.every((r) => r.t2.verdict === "PASS") };
}

function verdictFor(row, o = SWEEP_DEFAULTS) {
  if (!row.levels) return { verdict: row.switch === "unlocated" ? "unlocated" : "not-applicable", reason: row.blockedReason };
  const off = row.levels.find((l) => l.id === "off");
  const base = row.levels.find((l) => l.id === "base");
  if (!off || !base) return { verdict: "invalid", reason: "missing level" };
  const benefit = (off.gpuMs ?? off.wallMsP50 ?? 0) - (base.gpuMs ?? base.wallMsP50 ?? 0); // amortized base should be cheaper
  const staticCost = Math.max(0, ...base.static.map((s, k) => (s.errAreaFraction ?? 0) - (off.static[k]?.errAreaFraction ?? 0)));
  const motionCost = base.motion && off.motion ? base.motion.errAreaFraction - off.motion.errAreaFraction : 0;
  const costly = staticCost > o.maxStaticCost || motionCost > o.maxMotionCost;
  let verdict;
  if (!costly) verdict = benefit >= o.minBenefitMs ? "keep" : "neutral";
  else verdict = benefit >= o.tightenBenefitMs ? "tighten" : "retire";
  return { verdict, benefitMs: Math.round(benefit * 1000) / 1000, staticCost: r5(staticCost), motionCost: r5(motionCost), timing: off.gpuMs != null ? "gpu-timestamp" : "wall-sync" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const registry = JSON.parse(readFileSync(REGISTRY, "utf8"));
  const set = t2Set(registry);
  const caseDef = loadCase(args.caseId);
  const hook = caseDef.adapter === "gi-lab" ? "giLab" : "provingGround";
  const knobs = registry.knobs.filter((k) => !args.knobs || args.knobs.includes(k.id));
  const outDir = resolve(REPO_ROOT, ".local/diagnostics", `knobs-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-")}`);
  mkdirSync(outDir, { recursive: true });
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "diagnostics-knobs", waitMs: 120_000 });
  const t0 = Date.now();
  const rows = [];
  const ledger = { protocol: "eengine-knob-ledger-v2", startedAt: new Date(t0).toISOString(), case: args.caseId, rules: SWEEP_DEFAULTS, rulesStatus: "draft", t2Set: set, t2Calibration: null, t2: {}, knobs: rows };
  let session;
  try {
    session = await openSession();
    if (args.calibrate) ledger.t2Calibration = await calibrateT2(session, set, args);
    const adapter = await openCase(session, caseDef);
    await adapter.setDynamics(session, { shutterAuto: false, movingBox: false, alcoveLightOrbit: false });
    await adapter.waitForFrames(session);
    const poseById = Object.fromEntries(caseDef.poses.map((p) => [p.id, p]));
    // T2 references (and the production image's distance to them, for scale).
    const refs = {};
    for (const pid of args.staticPoses) {
      await adapter.setPose(session, poseById[pid] ?? { view: pid });
      await setT2(session, set, true);
      await adapter.waitForFrames(session);
      await adapter.step(session, T2_DEFAULTS.settleFrames);
      const acc = await accumulate(session, adapter, { pre_taa_hdr: [0, 1, 2] }, { frames: args.t2Frames });
      refs[pid] = acc.mean.pre_taa_hdr;
      const t2Post = await hdr(session);
      await setT2(session, set, false);
      await adapter.waitForFrames(session);
      await adapter.step(session, 120);
      const prod = await hdr(session);
      ledger.t2[pid] = { frames: acc.frames, productionVsT2: errVs(prod, refs[pid]), t2TaaVsT2Accum: errVs(t2Post, refs[pid]) };
      log("t2", { pose: pid, productionErrArea: ledger.t2[pid].productionVsT2.errAreaFraction, t2TaaErrArea: ledger.t2[pid].t2TaaVsT2Accum.errAreaFraction });
    }
    for (const knob of knobs) {
      const levels = knobLevels(knob);
      const row = { id: knob.id, owner: knob.owner, source: knob.source, behavior: knob.behavior, switch: knob.switch.kind };
      if (!levels) {
        row.blockedReason = knob.switch.caveat ?? (knob.switch.kind === "alias" ? `alias of ${knob.switch.of}` : knob.source);
        Object.assign(row, verdictFor(row));
        rows.push(row);
        log("knob", { id: knob.id, verdict: row.verdict });
        continue;
      }
      row.levels = [];
      try {
        for (const level of levels) {
          await applyLevel(session, knob, level);
          await adapter.waitForFrames(session);
          const L = { id: level.id, patch: level.patch ?? { off: level.off }, static: [] };
          for (const pid of args.staticPoses) {
            await adapter.setPose(session, poseById[pid] ?? { view: pid });
            await adapter.step(session, 120);
            const m = errVs(await hdr(session), refs[pid]);
            L.static.push({ pose: pid, errAreaFraction: m.errAreaFraction, lumaErrP99: m.lumaErrP99, chromaErrP99: m.chromaErrP99, maxComponentPx: m.maxComponentPx });
          }
          Object.assign(L, await measureGpu(session, hook, args.frames));
          const mp = args.motionPose ? poseById[args.motionPose] : null;
          if (mp?.sweep) {
            const from = await adapter.setPose(session, mp.sweep.from);
            await adapter.step(session, 96);
            const to = mp.sweep.to;
            await adapter.setPose(session, { position: from.position, target: from.target });
            const total = mp.sweepFrames ?? 40, at = (mp.capture ?? [15])[0];
            await adapter.stepRealtime(session, at, { sweep: { from, to, total, offset: 0 } });
            const live = await hdr(session);
            await adapter.step(session, 60, 0);
            const settled = await hdr(session);
            L.motion = detectTemporalError({ width: live.width, height: live.height, live: live.hdr, settled: settled.hdr }).metrics;
          }
          row.levels.push(L);
          log("level", { knob: knob.id, level: L.id, gpuMs: L.gpuMs, wallMsP50: L.wallMsP50, static: L.static.map((s) => s.errAreaFraction), motion: L.motion?.errAreaFraction, perfError: L.error });
        }
      } catch (error) {
        row.levels = null;
        row.switch = "failed";
        row.blockedReason = `switch failed: ${String(error.message ?? error).split("\n")[0]}`;
      } finally {
        await applyLevel(session, knob, levels[0]).catch(() => {});
      }
      Object.assign(row, verdictFor(row));
      rows.push(row);
      log("knob", { id: knob.id, verdict: row.verdict, benefitMs: row.benefitMs, staticCost: row.staticCost, motionCost: row.motionCost });
    }
    await armOverrides(session, []).catch(() => {});
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
  ledger.wallMs = Date.now() - t0;
  writeFileSync(join(outDir, "knobs.json"), JSON.stringify(ledger, null, 2));
  writeFileSync(join(outDir, "report.html"), renderReport(ledger));
  writeFileSync(resolve(REPO_ROOT, ".local/diagnostics/knobs-latest.json"), JSON.stringify({ dir: outDir, at: ledger.startedAt }, null, 2));
  log("done", { wallMs: ledger.wallMs, dir: outDir, t2Calibration: ledger.t2Calibration?.pass ?? null, verdicts: Object.fromEntries(rows.map((r) => [r.id, r.verdict])) });
}

function renderReport(ledger) {
  const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const cal = ledger.t2Calibration ? `<h2>T2 校准（${esc(ledger.t2Calibration.case)}，${ledger.t2Calibration.pass ? "通过" : "未通过"}）</h2><table><tr><th>位姿</th><th>T2 判定</th><th>T2 偏移 p99</th><th>T2 锯齿</th><th>T2 漏光</th><th>生产 偏移 p99</th><th>生产 漏光</th></tr>${ledger.t2Calibration.poses.map((p) => `<tr><td>${esc(p.pose)}</td><td>${esc(p.t2.verdict)}</td><td>${esc(p.t2.offsetAbsP99Px)}</td><td>${esc(p.t2.jagTileMaxPx)}</td><td>${esc(p.t2.leakMaxComponentPx)}</td><td>${esc(p.production.offsetAbsP99Px)}</td><td>${esc(p.production.leakMaxComponentPx)}</td></tr>`).join("")}</table>` : "";
  const t2 = `<h2>T2 参考</h2><table><tr><th>位姿</th><th>生产 vs T2 误差面积</th><th>T2+TAA vs T2 累积</th></tr>${Object.entries(ledger.t2).map(([p, v]) => `<tr><td>${esc(p)}</td><td>${esc(v.productionVsT2.errAreaFraction)}</td><td>${esc(v.t2TaaVsT2Accum.errAreaFraction)}</td></tr>`).join("")}</table>`;
  const rows = ledger.knobs.map((k) => `<tr><td>${esc(k.id)}</td><td>${esc(k.owner)}</td><td>${esc(k.switch)}</td><td><b>${esc(k.verdict)}</b></td><td>${esc(k.benefitMs)}</td><td>${esc(k.staticCost)}</td><td>${esc(k.motionCost)}</td><td>${esc(k.timing ?? k.reason ?? k.blockedReason ?? "")}</td><td>${esc(k.source)}</td></tr>`).join("");
  const curves = ledger.knobs.filter((k) => k.levels).map((k) => `<h3>${esc(k.id)}</h3><table><tr><th>档位</th><th>设置</th><th>GPU ms</th><th>wall ms</th><th>静态误差面积（对 T2）</th><th>运动误差面积</th></tr>${k.levels.map((l) => `<tr><td>${esc(l.id)}</td><td>${esc(JSON.stringify(l.patch))}</td><td>${esc(l.gpuMs)}</td><td>${esc(l.wallMsP50?.toFixed?.(2))}</td><td>${esc(l.static.map((s) => s.errAreaFraction).join(" / "))}</td><td>${esc(l.motion?.errAreaFraction)}</td></tr>`).join("")}</table>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>knob sweep</title><style>body{font:13px system-ui;margin:16px;background:#111;color:#ddd}table{border-collapse:collapse;margin:6px 0}td,th{border:1px solid #444;padding:2px 6px}</style>
<h1>旋钮同账 ${esc(ledger.case)}</h1><p>${esc(ledger.startedAt)} · ${esc((ledger.wallMs / 1000).toFixed(0))} s · 判定规则 ${esc(JSON.stringify(ledger.rules))}（${esc(ledger.rulesStatus)}）</p>${cal}${t2}
<h2>判定</h2><table><tr><th>旋钮</th><th>owner</th><th>开关</th><th>判定</th><th>性能收益 ms</th><th>静态画质代价</th><th>运动画质代价</th><th>说明</th><th>源码</th></tr>${rows}</table>${curves}`;
}

if (process.argv[1]?.endsWith("sweep.mjs")) {
  main().catch((error) => { console.error(error?.stack ?? error); process.exitCode = 3; });
}
