#!/usr/bin/env node
// Render diagnostics v3 runner (D1).
//   node tools/diagnostics/run.mjs <case-id> [<case-id> ...] [--smoke] [--poses a,b] [--headed] [--settle N]
// --smoke runs each case's `smoke` pose subset (gate set; budget 120 s for the whole invocation, one browser).
// Loads validation/labs/proving-ground/<case-id>/pg.case.json, renders each pose with explicit frame stepping,
// captures engine products, builds the T0 oracle from the live scene, runs detectors, applies versioned
// thresholds, and writes .local/diagnostics/<case-id>-<stamp>/{ledger.json,report.html,*.png}.
// GPU work is serialised through the repository GPU lock (tools/ecp/gpu-lock.mjs).
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannel, captureChannels, exportSceneForOracle, openSession, pick } from "./browser/session.mjs";
import { attributeSunShadow, counterfactualAgreement, decodeProbe, recompositionGate } from "./attribution/sun-shadow.mjs";
import { analyzeTemporalPair, captureHdr, captureTemporalPlanes, runConvergence, runFlicker } from "./temporal-stage.mjs";
import { detectLeaks } from "./detectors/leak.mjs";
import { detectNumeric } from "./detectors/numeric.mjs";
import { detectShadowEdges } from "./detectors/shadow-edge.mjs";
import { reconstructSurface } from "./oracles/surface.mjs";
import { analyticSunVisibility } from "./oracles/t0-analytic-shadow.mjs";
import { buildPanels, writeCrop, writeOverview, writeReport } from "./report.mjs";
import { combine, evaluateMetrics, validityChecks } from "./verdict.mjs";

const CASES_DIR = resolve(REPO_ROOT, "validation/labs/proving-ground");

function parseArgs(argv) {
  const out = { caseIds: [], poses: null, headed: false, settle: null, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--poses") out.poses = argv[++i].split(",");
    else if (a === "--headed") out.headed = true;
    else if (a === "--smoke") out.smoke = true;
    else if (a === "--settle") out.settle = Number(argv[++i]);
    else if (!a.startsWith("--")) out.caseIds.push(a);
    else throw new Error(`unknown option ${a}`);
  }
  if (out.caseIds.length === 0) throw new Error("usage: node tools/diagnostics/run.mjs <case-id> [<case-id> ...] [--smoke] [--poses a,b] [--headed] [--settle N]");
  return out;
}

const SMOKE_BUDGET_MS = 120_000;

const git = (cmd) => { try { return execSync(`git ${cmd}`, { cwd: REPO_ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } };
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));

/**
 * Pose drivers. Static: settle with GPU sync, one capture. Motion / sweep: real-time-paced frames with no
 * forced GPU sync and a capture at each listed frame index, so defects that only exist while async
 * feedback (VSM pages, streaming, temporal history) lags behind the camera are observable.
 */
async function runPose(session, adapter, caseDef, pose, outDir, settle) {
  if (pose.sun) await adapter.setSun(session, pose.sun);
  if (!pose.motion && !pose.sweep) {
    const t0 = Date.now();
    const resolvedPose = await adapter.setPose(session, pose);
    await adapter.step(session, settle);
    const base = await analyzeCapture(session, caseDef, pose.id, outDir, { requestedPose: pose, resolvedPose, driveMs: Date.now() - t0 });
    await runCounterfactuals(session, adapter, caseDef, pose, base, settle);
    if (pose.flicker) await runFlicker(session, adapter, base, pose.flicker);
    if (pose.convergence) await runConvergence(session, adapter, base, pose, pose.convergence);
    reverdict(base, caseDef);
    return [base];
  }
  const temporalOn = caseDef.temporal?.enabled === true && pose.temporal !== false;
  const results = [];
  const captures = [...(pose.capture ?? [pose.frames ?? 30])].sort((a, b) => a - b);
  let from = null, to = null;
  if (pose.sweep) {
    from = await adapter.setPose(session, pose.sweep.from);
    await adapter.step(session, pose.warmFrames ?? settle);
    to = await adapter.setPose(session, pose.sweep.to);
    await adapter.setPose(session, { position: from.position, target: from.target });
  } else if (pose.start) {
    await adapter.setPose(session, pose.start);
    await adapter.step(session, pose.warmFrames ?? settle);
  } else if (pose.motion) {
    // Warm at the motion's current pose with frozen time, so cold-start convergence is not counted as motion lag.
    await adapter.startMotion(session, pose.motion);
    await adapter.step(session, pose.warmFrames ?? settle, 0);
  }
  // sweepFrames fixes the sweep speed independently of which frames are captured (smoke subsets capture fewer).
  const total = pose.sweepFrames ?? captures[captures.length - 1];
  let done = 0;
  for (const at of captures) {
    const t0 = Date.now();
    const driver = pose.motion ? { motion: pose.motion } : { sweep: { from, to, total, offset: done } };
    await adapter.stepRealtime(session, at - done, driver);
    done = at;
    const live = await analyzeCapture(session, caseDef, `${pose.id}@f${at}`, outDir, { requestedPose: pose, frame: at, driveMs: Date.now() - t0 });
    if (temporalOn && live._data) live._data.temporal = await captureTemporalPlanes(session, live._data.width, live._data.height);
    results.push(live);
    if (pose.settleCheck !== false) {
      // Frozen settle: dt = 0 keeps sim time, dynamics and camera exactly at the captured state; GPU-synced
      // frames let async feedback catch up. Live FAIL + settled PASS = transient (update lag), both FAIL =
      // persistent (steady-state error). Subsequent captures of this pose resume motion from here.
      await adapter.step(session, caseDef.settleCheckFrames ?? 60, 0);
      const settled = await analyzeCapture(session, caseDef, `${pose.id}@f${at}-settled`, outDir, { requestedPose: pose, frame: at, settledOf: live.id });
      if (temporalOn && settled._data) {
        settled._data.temporal = await captureTemporalPlanes(session, settled._data.width, settled._data.height);
        let baselineHdr = null;
        if (caseDef.temporal.baseline && !caseDef.lightArtifacts) {
          await adapter.step(session, 1, 0);
          baselineHdr = await captureHdr(session);
        }
        analyzeTemporalPair(live, settled, outDir, { baselineHdr, options: caseDef.detectors?.temporal ?? {} });
        reverdict(live, caseDef);
      }
      live.lag = classifyLag(live, settled);
      settled.lag = live.lag;
      // Counterfactual for lag owners: the frozen settle removes exactly the update latency.
      if (live._data?.attribution && settled._data?.engine) {
        const owners = ["vsm/page-not-ready", "vsm/coarse-fallback", "vsm/level-fallback"];
        live.counterfactuals = [{ id: "settle", ...counterfactualAgreement({ base: live._data.attribution, cfEngine: settled._data.engine, truth: live._data.truth, evalMask: live._data.evalMask, owners }) }];
      }
      results.push(settled);
    }
  }
  if (pose.motion) await adapter.stopMotion(session);
  return results;
}

function classifyLag(live, settled) {
  const failing = (r) => new Set((r.verdict?.checks ?? []).filter((c) => c.status === "FAIL").map((c) => c.key));
  const a = failing(live), b = failing(settled);
  const out = {};
  for (const key of a) out[key] = b.has(key) ? "persistent" : "transient";
  for (const key of b) if (!a.has(key)) out[key] = "settled-only";
  return out;
}

function reverdict(r, caseDef) {
  if (!r.metrics || r.invalidReasons?.length) return;
  r.verdict = evaluateMetrics(r.metrics, caseDef.thresholdsResolved);
}

/**
 * Static-pose counterfactuals: remove one suspected cause (e.g. filterMode point), settle, recapture the
 * production sun_shadow, and measure how many pixels attributed to that cause become correct. Restores the
 * original settings afterwards. Skipped when the base attribution names fewer than `minPx` such pixels.
 */
async function runCounterfactuals(session, adapter, caseDef, pose, base, settle) {
  // Counterfactuals validate attribution; they are not gates, so the smoke tier skips them (time budget).
  if (caseDef.skipCounterfactuals) return;
  const specs = pose.counterfactuals ?? caseDef.counterfactuals ?? [];
  const attribution = base._data?.attribution;
  if (!attribution || specs.length === 0) return;
  base.counterfactuals = [];
  for (const spec of specs) {
    const attributed = spec.owners.reduce((s, o) => s + (attribution.pose.owners[o] ?? 0), 0);
    if (attributed < (spec.minPx ?? 20)) {
      base.counterfactuals.push({ id: spec.id, owners: spec.owners, attributedPx: attributed, skipped: "too few attributed pixels" });
      continue;
    }
    let previous;
    try {
      previous = await session.page.evaluate((patch) => {
        const r = globalThis.__EENGINE_ECP__.renderer;
        const prev = {};
        for (const k of Object.keys(patch)) prev[k] = r.vsmSettings[k];
        r.setVsmSettings(patch);
        return prev;
      }, spec.vsm);
    } catch (error) {
      base.counterfactuals.push({ id: spec.id, owners: spec.owners, invalid: `setting rejected: ${String(error.message ?? error).split("\n")[0]}` });
      continue;
    }
    try {
      await adapter.step(session, spec.settleFrames ?? 24, 0); // dt = 0: same geometry/dynamics as the base capture
      const cf = await captureChannel(session, "sun_shadow");
      if (!cf.available) {
        base.counterfactuals.push({ id: spec.id, owners: spec.owners, invalid: cf.reason });
        continue;
      }
      base.counterfactuals.push({ id: spec.id, patch: spec.vsm, ...counterfactualAgreement({ base: attribution, cfEngine: pick(cf, [0]), truth: base._data.truth, evalMask: base._data.evalMask, owners: spec.owners }) });
    } finally {
      await session.page.evaluate((prev) => globalThis.__EENGINE_ECP__.renderer.setVsmSettings(prev), previous);
      await adapter.step(session, spec.settleFrames ?? 24, 0); // dt = 0: same geometry/dynamics as the base capture
    }
  }
}

async function analyzeCapture(session, caseDef, id, outDir, meta) {
  const t0 = Date.now();
  const pose = { id };
  const health = await session.ecp("session", "health").catch((e) => ({ error: String(e.message ?? e) }));
  // Unit-range products travel as float16 (|err| <= 5e-4 << 1/255 gates); depth, HDR and the probe stay exact.
  const captured = {
    ...(await captureChannels(session, ["sun_shadow", "geo_normal"], { float32: false })),
    ...(await captureChannels(session, ["depth_linear", "linear_hdr", "sun_shadow_probe"]))
  };
  const probeCh = captured.sun_shadow_probe;
  const channels = { sun_shadow: captured.sun_shadow, depth_linear: captured.depth_linear, geo_normal: captured.geo_normal, linear_hdr: captured.linear_hdr };
  const scene = await exportSceneForOracle(session);
  const captureMs = Date.now() - t0;

  const invalid = [];
  if (!scene.solarEnabled) invalid.push("sun disabled in scene");
  const avail = Object.values(channels).every((c) => c.available);
  const sizes = avail ? new Set(Object.values(channels).map((c) => `${c.width}x${c.height}`)) : new Set();
  if (avail && sizes.size !== 1) invalid.push(`channel resolutions differ: ${[...sizes].join(" ")}`);
  const result = { id, ...meta, captureMs, health: summarizeHealth(health), scene: { triangles: scene.triangles.length / 9, meshes: scene.meshes.length, sunDirection: scene.sunDirection, source: scene.source } };
  if (!avail || invalid.length) {
    result.invalidReasons = [...validityChecks({ channels }), ...invalid];
    result.verdict = { status: "INVALID", checks: [] };
    return result;
  }

  const { width, height } = channels.depth_linear;
  const camera = channels.depth_linear.meta.camera;
  result.camera = { position: camera.position, fovDegrees: camera.fovDegrees };
  result.resolution = [width, height];
  const t1 = Date.now();
  const surface = reconstructSurface({
    width, height,
    depth: pick(channels.depth_linear, [1]),
    linearDistance: pick(channels.depth_linear, [0]),
    normal: pick(channels.geo_normal, [0, 1, 2]),
    camera
  }, { sunDirection: scene.sunDirection, ...(caseDef.surface ?? {}) });
  const oracle = analyticSunVisibility(surface, scene.triangles, caseDef.oracle?.options ?? {});
  const engine = pick(channels.sun_shadow, [0]);
  const hdr = pick(channels.linear_hdr, [0, 1, 2]);
  const edge = detectShadowEdges({ surface, truth: oracle.truth, engine }, caseDef.detectors?.["shadow-edge"] ?? {});
  const leak = detectLeaks({ surface, truth: oracle.truth, engine, dTruth: edge.maps.dTruth }, caseDef.detectors?.leak ?? {});
  const numeric = detectNumeric({ width, height, hdr }, caseDef.detectors?.numeric ?? {});
  // D2: decompose the production sun-shadow mask and attribute every disagreement to its first wrong stage.
  let attribution = null;
  if (!probeCh.available) {
    result.attribution = { status: "INVALID", reason: probeCh.reason };
  } else if (probeCh.width !== width || probeCh.height !== height) {
    result.attribution = { status: "INVALID", reason: `probe ${probeCh.width}x${probeCh.height} != ${width}x${height}` };
  } else {
    const probe = decodeProbe(probeCh.words, width, height);
    const gate = recompositionGate(probe, engine, surface.evalMask);
    const edgeAndLeak = [...edge.findings.slice(0, 6), ...leak.findings.slice(0, 10)];
    attribution = attributeSunShadow({ surface, truth: oracle.truth, engine, probe, findings: edgeAndLeak });
    result.attribution = gate.pass
      ? { status: "VALID", gate, pose: attribution.pose, direction: attribution.direction, vsmStatus: attribution.vsmStatus, filter: probeCh.probe?.vsmFilter, bendSss: probeCh.probe?.bendSss }
      : { status: "INVALID", reason: "recomposition gate failed: probe does not reproduce the production mask", gate };
    if (!gate.pass) attribution = null;
    else edgeAndLeak.forEach((f, k) => { f.attribution = attribution.perFinding[k]; });
  }
  // Per-pose working data (large arrays): non-enumerable so it never reaches the ledger; dropped after the pose.
  Object.defineProperty(result, "_data", { enumerable: false, configurable: true, writable: true, value: { engine, truth: oracle.truth, evalMask: surface.evalMask, attribution, hdr, dist: pick(channels.depth_linear, [0]), width, height } });
  let evalPx = 0;
  for (const v of surface.evalMask) evalPx += v;
  result.analysisMs = Date.now() - t1;
  result.oracle = { kind: "T0-analytic-sun-visibility", ...oracle.stats, evalPx, reconstruction: surface.reconstruction };
  result.metrics = { "shadow-edge": edge.metrics, leak: leak.metrics, numeric: numeric.metrics };

  const invalidReasons = validityChecks({ surface, oracleStats: oracle.stats, channels });
  // Product-semantics guard: a unitless visibility must reach ~1 on truly lit receivers. Catches decode/scale
  // bugs (e.g. visibility divided by pre-exposure) that would otherwise read as "shadow everywhere".
  {
    const lit = [];
    for (let i = 0; i < engine.length; i += 3) if (surface.evalMask[i] && oracle.truth[i] >= 0.5) lit.push(engine[i]);
    lit.sort((a, b) => a - b);
    const p90 = lit.length ? lit[Math.floor(lit.length * 0.9)] : 1;
    result.oracle.engineLitP90 = Math.round(p90 * 1000) / 1000;
    if (lit.length > 500 && p90 < 0.9) invalidReasons.push(`engine sun visibility never reaches 1 on oracle-lit receivers (p90 ${p90.toFixed(3)}): product decode/scale error`);
  }
  const thresholds = caseDef.thresholdsResolved;
  const verdict = invalidReasons.length ? { status: "INVALID", checks: [] } : evaluateMetrics(result.metrics, thresholds);
  result.invalidReasons = invalidReasons;
  result.verdict = verdict;

  const panels = buildPanels({ width, height, hdr, engine, truth: oracle.truth, surface, maps: { ...leak.maps, truthEdge: edge.maps.truthEdge, engineEdge: edge.maps.engineEdge }, ownerMap: attribution?.ownerMap });
  const findings = [
    ...edge.findings.slice(0, 6),
    ...leak.findings.filter((f) => f.kind === "light-leak").slice(0, 6),
    ...leak.findings.filter((f) => f.kind === "false-shadow").slice(0, 4),
    ...numeric.findings.slice(0, 4)
  ];
  // Smoke tier: images only for poses that do not PASS (gate evidence); findings are still listed.
  if (caseDef.lightArtifacts && verdict.status === "PASS") {
    result.findings = findings.map((f) => ({ ...f }));
    return result;
  }
  const ovName = `${pose.id}-overview.png`;
  writeOverview(join(outDir, ovName), panels, width, height);
  result.overview = ovName;
  result.findings = findings.map((f, k) => {
    const crop = `${pose.id}-${String(k).padStart(2, "0")}-${f.kind}.png`;
    const window = writeCrop(join(outDir, crop), panels, width, height, f.bbox);
    return { ...f, crop, cropWindow: window };
  });
  return result;
}

function summarizeHealth(h) {
  if (!h || h.error) return h;
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
  return { ...pick(h, ["ok", "deviceLost", "uncapturedErrorCount", "uncapturedErrors"]), vsm: h.vsm ?? h.vsmBacklog ?? null };
}

async function runCase(session, caseId, args) {
  const caseDir = join(CASES_DIR, caseId);
  const caseDef = JSON.parse(readFileSync(join(caseDir, "pg.case.json"), "utf8"));
  caseDef.thresholdsResolved = JSON.parse(readFileSync(join(caseDir, caseDef.thresholds ?? "thresholds.json"), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  if (!adapter) throw new Error(`unknown adapter ${caseDef.adapter}`);
  const selected = args.poses ?? (args.smoke ? caseDef.smoke : null);
  if (args.smoke && !caseDef.smoke) throw new Error(`${caseId} declares no smoke pose subset`);
  const poses = caseDef.poses.filter((p) => !selected || selected.includes(p.id));
  const settle = args.settle ?? caseDef.settleFrames ?? 96;
  caseDef.skipCounterfactuals = args.smoke;
  caseDef.lightArtifacts = args.smoke;
  const outDir = resolve(REPO_ROOT, ".local/diagnostics", `${caseId}${args.smoke ? "-smoke" : ""}-${stamp()}`);
  mkdirSync(outDir, { recursive: true });

  const ledger = {
    protocol: "eengine-diagnostics-ledger-v1",
    case: { id: caseDef.id, layer: caseDef.layer, kind: caseDef.kind },
    run: { head: git("rev-parse --short HEAD"), dirty: git("status --porcelain -- engine examples").length > 0, startedAt: new Date().toISOString(), adapter: caseDef.adapter, viewport: caseDef.viewport, settleFrames: settle, smoke: args.smoke, chromeVersion: session.chromeVersion },
    thresholds: { version: caseDef.thresholdsResolved.version, status: caseDef.thresholdsResolved.status },
    poses: []
  };
  const t0 = Date.now();
  const errorsBefore = session.consoleErrors.length;
  if (caseDef.viewport) await session.page.setViewportSize({ width: caseDef.viewport[0], height: caseDef.viewport[1] });
  await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
  await adapter.ready(session);
  await adapter.configure(session, caseDef);
  await adapter.step(session, 2);
  ledger.run.pageReport = await adapter.report(session);
  ledger.run.loadMs = Date.now() - t0;
  for (const pose of poses) {
    for (const r of await runPose(session, adapter, caseDef, pose, outDir, settle)) {
      delete r._data;
      ledger.poses.push(r);
      log("pose", { case: caseId, id: r.id, verdict: r.verdict.status, captureMs: r.captureMs, analysisMs: r.analysisMs, invalid: r.invalidReasons, metrics: r.metrics ? { edge: r.metrics["shadow-edge"], leak: r.metrics.leak } : undefined });
    }
  }
  ledger.run.consoleErrors = session.consoleErrors.slice(errorsBefore, errorsBefore + 50);
  ledger.run.wallMs = Date.now() - t0;
  ledger.verdict = combine(ledger.poses.map((p) => p.verdict.status));
  ledger.seeds = seedSummary(caseDef, ledger);
  ledger.attribution = attributionSummary(ledger);
  ledger.temporal = temporalSummary(ledger);
  writeReport(outDir, ledger);
  writeFileSync(resolve(REPO_ROOT, ".local/diagnostics", `${caseId}${args.smoke ? "-smoke" : ""}-latest.json`), JSON.stringify({ dir: outDir, verdict: ledger.verdict, at: ledger.run.startedAt }, null, 2));
  log("case", { case: caseId, verdict: ledger.verdict, wallMs: ledger.run.wallMs, report: join(outDir, "report.html"), seeds: ledger.seeds, attribution: ledger.attribution, temporal: ledger.temporal });
  return { caseId, verdict: ledger.verdict, wallMs: ledger.run.wallMs, report: join(outDir, "report.html"), attribution: ledger.attribution };
}

/** Case-level evidence quality and attribution correctness: recomposition gate and pooled counterfactuals. */
function temporalSummary(ledger) {
  const t = ledger.poses.filter((p) => p.temporal);
  if (!t.length) return null;
  const baseline = t.filter((p) => p.temporal.baseline);
  const owners = {};
  for (const p of t) for (const [k, v] of Object.entries(p.temporal.owners ?? {})) owners[k] = (owners[k] ?? 0) + v;
  return {
    poses: t.length,
    valid: t.filter((p) => p.temporal.status === "VALID").length,
    baselinePoses: baseline.length,
    baselineClean: baseline.filter((p) => p.temporal.baseline.maxComponentPx === 0).length,
    ownersPx: owners
  };
}

function attributionSummary(ledger) {
  const withProbe = ledger.poses.filter((p) => p.attribution);
  const gateFail = withProbe.filter((p) => p.attribution.status !== "VALID").map((p) => ({ id: p.id, reason: p.attribution.reason, gate: p.attribution.gate }));
  const pooled = {};
  for (const p of ledger.poses) {
    for (const c of p.counterfactuals ?? []) {
      if (c.skipped || c.invalid || !c.attributedPx) continue;
      pooled[c.id] ??= { attributedPx: 0, fixedPx: 0, poses: 0 };
      pooled[c.id].attributedPx += c.attributedPx;
      pooled[c.id].fixedPx += c.fixedPx;
      pooled[c.id].poses++;
    }
  }
  for (const v of Object.values(pooled)) v.agreement = Math.round((v.fixedPx / v.attributedPx) * 10000) / 10000;
  return { posesWithProbe: withProbe.length, gatePass: withProbe.length - gateFail.length, gateFail, counterfactuals: pooled };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "diagnostics-v3", waitMs: 120_000 });
  const t0 = Date.now();
  const results = [];
  let session;
  try {
    session = await openSession({ headed: args.headed });
    log("session", { origin: session.origin, startupMs: session.startupMs });
    for (const caseId of args.caseIds) results.push(await runCase(session, caseId, args));
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
  const wallMs = Date.now() - t0;
  const verdict = combine(results.map((r) => r.verdict));
  const budget = args.smoke ? { budgetMs: SMOKE_BUDGET_MS, withinBudget: wallMs <= SMOKE_BUDGET_MS } : {};
  log("done", { verdict, wallMs, ...budget, cases: results });
  process.exitCode = verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 2;
}

/** Which seed defects this run reproduced: a seed is "reported" when any pose FAILs one of its checks. */
function seedSummary(caseDef, ledger) {
  const out = {};
  for (const [key, rule] of Object.entries(caseDef.thresholdsResolved.metrics ?? {})) {
    if (!rule.seed) continue;
    const failing = ledger.poses.filter((p) => p.verdict.checks.some((c) => c.key === key && c.status === "FAIL")).map((p) => p.id);
    out[rule.seed] ??= { reported: false, by: [] };
    if (failing.length) { out[rule.seed].reported = true; out[rule.seed].by.push({ check: key, poses: failing }); }
  }
  return out;
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exitCode = 3;
});
