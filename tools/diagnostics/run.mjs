#!/usr/bin/env node
// Render diagnostics v3 runner (D1).
//   node tools/diagnostics/run.mjs <case-id> [<case-id> ...] [--smoke] [--poses a,b] [--headed] [--settle N] [--resume <run-dir>]
// --smoke runs each case's `smoke` pose subset (gate set; budget 300 s at 1080p for the whole invocation, one browser).
// Every finished pose is written to <run-dir>/ledger.partial.json; --resume <run-dir> continues an interrupted
// run of ONE case in the same directory, skipping poses already recorded (the full receipt must match: HEAD,
// working-tree delta, case, thresholds, source map, diagnostics tools, effective arguments, GPU lock).
// The expected result set is fixed from the request before anything renders: unknown or duplicated pose ids are
// errors, and missing / duplicated / unexpected results are UNCOVERED / INVALID (verdict.mjs state contract).
// Exit code: 0 PASS, 1 FAIL, 2 INVALID, 3 run error, 4 UNCOVERED / PENDING.
// Loads validation/labs/proving-ground/<case-id>/pg.case.json, renders each pose with explicit frame stepping,
// captures engine products, builds the T0 oracle from the live scene, runs detectors, applies versioned
// thresholds, and writes .local/diagnostics/<case-id>-<stamp>/{ledger.json,report.html,*.png}.
// GPU work is serialised through the repository GPU lock (tools/ecp/gpu-lock.mjs).
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock, gpuLockPath } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannel, captureChannels, exportSceneForOracle, openSession, pick } from "./browser/session.mjs";
import { attributeSunShadow, counterfactualAgreement, decodeProbe, recompositionGate } from "./attribution/sun-shadow.mjs";
import { analyzeTemporalPair, captureHdr, captureTemporalPlanes, runConvergence, runFlicker } from "./temporal-stage.mjs";
import { runPhysicalStage } from "./physical-stage.mjs";
import { detectFurnace } from "./detectors/furnace.mjs";
import { mat4Multiply } from "./lib/mat4.mjs";
import { detectLeaks } from "./detectors/leak.mjs";
import { detectNumeric } from "./detectors/numeric.mjs";
import { detectShadowEdges } from "./detectors/shadow-edge.mjs";
import { reconstructSurface } from "./oracles/surface.mjs";
import { analyticSunVisibility } from "./oracles/t0-analytic-shadow.mjs";
import { buildPanels, writeCrop, writeOverview, writeReport } from "./report.mjs";
import { dualVerdict, evaluateMetrics, validityChecks } from "./verdict.mjs";
import { buildReceipt, expectedResultIds, receiptMismatch, selectPoses, summarize } from "./lib/evidence-set.mjs";
import { encodePng } from "./lib/png.mjs";
import { resamplePlane } from "./lib/resample.mjs";

const CASES_DIR = resolve(REPO_ROOT, "validation/labs/proving-ground");

function parseArgs(argv) {
  const out = { caseIds: [], poses: null, headed: false, settle: null, smoke: false, resume: null, renderScale: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--poses") out.poses = argv[++i].split(",");
    else if (a === "--headed") out.headed = true;
    else if (a === "--build-references") out.buildReferences = true;
    else if (a === "--smoke") out.smoke = true;
    else if (a === "--settle") out.settle = Number(argv[++i]);
    else if (a === "--render-scale") out.renderScale = Number(argv[++i]);
    else if (a === "--resume") out.resume = argv[++i];
    else if (a === "--gate-result") out.gateResult = argv[++i];
    else if (!a.startsWith("--")) out.caseIds.push(a);
    else throw new Error(`unknown option ${a}`);
  }
  if (out.caseIds.length === 0) throw new Error("usage: node tools/diagnostics/run.mjs <case-id> [<case-id> ...] [--smoke] [--poses a,b] [--headed] [--settle N] [--render-scale R]");
  return out;
}

// 2026-12-10: 300 s at 1920×1080 (user-approved; was 120 s at 720p, measured 250 s at 1080p). Do not reach
// the budget by lowering resolution (gi-lab workstream).
const SMOKE_BUDGET_MS = 300_000;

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
  // Scene state (lighting preset, animation switches) changes only when a pose needs a different one: each
  // change republishes the scene, during which no view renders (waitForFrames).
  const want = { lighting: pose.lighting ?? caseDef._lighting ?? null, dynamics: pose.dynamics ?? caseDef.dynamics ?? null };
  const cur = caseDef._state ?? { lighting: caseDef._lighting ?? null, dynamics: caseDef.dynamics ?? null };
  let changed = false;
  if (want.lighting && want.lighting !== cur.lighting) { await adapter.setLighting(session, want.lighting); changed = true; }
  if (want.dynamics && JSON.stringify(want.dynamics) !== JSON.stringify(cur.dynamics)) { await adapter.setDynamics(session, want.dynamics); changed = true; }
  caseDef._state = want;
  if (changed) {
    const w = await adapter.waitForFrames(session);
    if (!w.ready) throw new Error(`${pose.id}: renderer produced no frame within ${w.stepped} frames after the scene change`);
  }
  return runPoseInner(session, adapter, caseDef, pose, outDir, settle);
}

async function runPoseInner(session, adapter, caseDef, pose, outDir, settle) {
  if (caseDef.oracle?.kind === "T3-white-furnace") return [await analyzeFurnace(session, adapter, caseDef, pose, settle, outDir)];
  if (pose.runtime) return [await analyzeRuntime(session, adapter, caseDef, pose, settle)];
  const temporalOn = (pose.motion || pose.sweep) && caseDef.temporal?.enabled === true && pose.temporal !== false;
  const needTerms = !!(pose.t1 || temporalOn);
  const wantScale = caseDef._cliRenderScale ?? pose.renderScale ?? caseDef.renderScale ?? null;
  if (wantScale !== null) {
    await session.ecp("perf", "set_effects", { renderScale: wantScale, temporal: true }).catch(() => {});
  }
  if (needTerms) {
    await session.ecp("visual", "set_lighting_terms", { on: true }).catch(() => {});
  }
  try {
    if (temporalOn) {
      const taps = await session.ecp("visual", "set_capture_taps", { taps: ["taa.input", "taa.output"] });
      if (!taps.armed) throw new Error("missing temporal input/output taps");
    }
    if (!pose.motion && !pose.sweep) {
      const t0 = Date.now();
      const resolvedPose = await adapter.setPose(session, pose);
      await adapter.step(session, pose.settleFrames ?? settle, pose.settleDt ?? 1 / 60);
      const base = await analyzeCapture(session, caseDef, pose.id, outDir, { requestedPose: pose, resolvedPose, driveMs: Date.now() - t0 });
      // D4 A: T1 physical truth for converged static poses (skipped on the smoke tier unless the pose opts in).
      if (pose.t1 && (!caseDef.lightArtifacts || pose.t1Smoke)) await runPhysicalStage(session, caseDef, pose, base, outDir);
      await runCounterfactuals(session, adapter, caseDef, pose, base, settle);
      if (pose.flicker) await runFlicker(session, adapter, base, pose.flicker);
      if (pose.convergence) await runConvergence(session, adapter, base, pose, pose.convergence);
      reverdict(base, caseDef);
      return [base];
    }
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
            baselineHdr = await captureHdr(session, "post_taa_hdr");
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
  } finally {
    if (temporalOn) await session.ecp("visual", "clear_capture_taps");
    if (needTerms) await session.ecp("visual", "set_lighting_terms", { on: false }).catch(() => {});
    if (pose.renderScale !== undefined && caseDef._cliRenderScale == null && caseDef.renderScale == null) {
      await session.ecp("perf", "set_effects", { renderScale: 1, temporal: true }).catch(() => {});
    }
  }
}

/**
 * L0 frame-runtime poses (replace tools/audit/run-audit.mjs cold-start / vram-soak modes):
 *   cold-start: reload the page, time to ready and to the first default-view frame, then a convergence curve
 *               (checkpoints vs the converged frame) for GI / history warm-up after a cold start;
 *   vram-soak:  VRAM ledger before, after a long motion roam with scene toggles, and after the toggles are
 *               undone; growth that survives the undo is a leak. Device health (uncaptured errors, device lost)
 *               is checked throughout.
 */
async function analyzeRuntime(session, adapter, caseDef, pose, settle) {
  const result = { id: pose.id, requestedPose: pose, runtime: { kind: pose.runtime } };
  const vram = async () => {
    const s = await session.ecp("arch", "vram_snapshot", {}).catch((e) => ({ error: String(e.message ?? e) }));
    const total = s?.liveBytes ?? null; // ResourceAccounting live bytes (retired = pending destruction, not counted)
    return { totalMiB: typeof total === "number" ? Math.round((total / 2 ** 20) * 100) / 100 : null, error: s?.error };
  };
  const health = async () => summarizeHealth(await session.ecp("session", "health").catch((e) => ({ error: String(e.message ?? e) })));
  const metrics = {};
  if (pose.runtime === "cold-start") {
    const t0 = Date.now();
    await session.page.reload({ waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    const readyMs = Date.now() - t0;
    await adapter.configure(session, caseDef);
    const w = await adapter.waitForFrames(session, { chunk: 1, maxFrames: 900 });
    caseDef._state = { lighting: caseDef._lighting ?? null, dynamics: caseDef.dynamics ?? null };
    // Convergence needs a static scene: the cold start itself keeps the case dynamics, the curve does not.
    if (pose.dynamics) { await adapter.setDynamics(session, pose.dynamics); caseDef._state.dynamics = pose.dynamics; await adapter.waitForFrames(session); }
    await adapter.setPose(session, pose);
    const checkpoints = pose.checkpoints ?? [1, 4, 16, 64, 240];
    const cps = [];
    let done = 0;
    for (const f of checkpoints) { await adapter.step(session, f - done); done = f; cps.push({ frame: f, hdr: await captureHdr(session) }); }
    await adapter.step(session, settle);
    const ref = await captureHdr(session);
    const c = (await import("./detectors/temporal.mjs")).convergenceCurve(cps, ref, caseDef.viewport[0], caseDef.viewport[1]);
    metrics.runtime = { readyMs, framesToFirstImage: w.ready ? w.stepped : null, coldStartMs: Date.now() - t0 };
    metrics.convergence = c.metrics;
    result.convergenceCurve = c.curve;
  } else if (pose.runtime === "vram-soak") {
    await adapter.step(session, settle);
    const before = await vram();
    const h0 = await health();
    const frames = pose.frames ?? 1800;
    const toggles = pose.toggles ?? [];
    const per = Math.max(1, Math.floor(frames / (toggles.length + 1)));
    await adapter.startMotion(session, pose.motion ?? "random-whip");
    for (let k = 0; k <= toggles.length; k++) {
      await adapter.stepRealtime(session, per, { motion: pose.motion ?? "random-whip" });
      if (k < toggles.length) {
        const t = toggles[k];
        if (t.lighting) await adapter.setLighting(session, t.lighting);
        if (t.dynamics) await adapter.setDynamics(session, t.dynamics);
        await adapter.waitForFrames(session);
      }
    }
    await adapter.stopMotion(session);
    const peak = await vram();
    // Undo the toggles, settle, and measure what survives.
    if (caseDef._lighting) await adapter.setLighting(session, caseDef._lighting);
    if (caseDef.dynamics) await adapter.setDynamics(session, caseDef.dynamics);
    caseDef._state = { lighting: caseDef._lighting ?? null, dynamics: caseDef.dynamics ?? null };
    await adapter.waitForFrames(session);
    await adapter.step(session, settle);
    const after = await vram();
    const h1 = await health();
    const d = (a, b) => (a.totalMiB != null && b.totalMiB != null ? Math.round((a.totalMiB - b.totalMiB) * 100) / 100 : null);
    metrics.runtime = { frames, vramBeforeMiB: before.totalMiB, vramPeakMiB: peak.totalMiB, vramAfterMiB: after.totalMiB, vramGrowthMiB: d(after, before), vramPeakGrowthMiB: d(peak, before), deviceLost: !!h1?.deviceLost, uncapturedErrors: (h1?.uncapturedErrorCount ?? 0) - (h0?.uncapturedErrorCount ?? 0) };
    if (before.error || after.error) result.invalidReasons = [`vram_snapshot failed: ${before.error ?? after.error}`];
  }
  const hdr = await captureHdr(session).catch(() => null);
  if (hdr) metrics.numeric = detectNumeric({ width: caseDef.viewport[0], height: caseDef.viewport[1], hdr }, caseDef.detectors?.numeric ?? {}).metrics;
  result.metrics = metrics;
  result.invalidReasons ??= [];
  if (pose.runtime === "vram-soak" && metrics.runtime.vramBeforeMiB == null) result.invalidReasons.push("vram_snapshot returned no total (ledger shape not recognised)");
  // Each runtime kind is judged only on its own metrics (cold start has no VRAM soak and vice versa).
  const own = { "cold-start": ["runtime.readyMs", "runtime.framesToFirstImage", "runtime.coldStartMs", "convergence."], "vram-soak": ["runtime.vram", "runtime.uncapturedErrors", "runtime.deviceLost", "runtime.frames"] }[pose.runtime] ?? [];
  const th = caseDef.thresholdsResolved;
  const scoped = { ...th, metrics: Object.fromEntries(Object.entries(th.metrics ?? {}).filter(([k]) => k.startsWith("numeric.") || own.some((p) => k.startsWith(p)))) };
  result.verdict = result.invalidReasons.length ? { status: "INVALID", checks: [] } : evaluateMetrics(metrics, scoped);
  return result;
}

/** T3 white furnace: analytic truth L = 1 on every albedo-1 sphere (no sun, no T0). */
async function analyzeFurnace(session, adapter, caseDef, pose, settle, outDir) {
  const t0 = Date.now();
  await adapter.setPose(session, pose);
  await adapter.step(session, pose.settleFrames ?? settle);
  const ch = await captureChannels(session, ["linear_hdr", "depth_linear"]);
  const result = { id: pose.id, requestedPose: pose, captureMs: Date.now() - t0 };
  if (!ch.linear_hdr.available || !ch.depth_linear.available) {
    result.invalidReasons = [`capture unavailable: ${ch.linear_hdr.reason ?? ch.depth_linear.reason}`];
    result.verdict = { status: "INVALID", checks: [] };
    return result;
  }
  const { width, height } = ch.linear_hdr;
  const camera = ch.depth_linear.meta.camera;
  const report = await adapter.report(session);
  const hdr = pick(ch.linear_hdr, [0, 1, 2]);
  const furnace = detectFurnace({ width, height, hdr, spheres: report.spheres ?? [], camera, mul: mat4Multiply, dist: pick(ch.depth_linear, [0]) }, caseDef.detectors?.furnace ?? {});
  const numeric = detectNumeric({ width, height, hdr }, caseDef.detectors?.numeric ?? {});
  const ov = `${pose.id}-overview.png`;
  writeHdrOverview(join(outDir, ov), hdr, width, height);
  result.overview = ov;
  result.camera = { position: camera.position, fovDegrees: camera.fovDegrees };
  result.resolution = [width, height];
  result.oracle = { kind: "T3-white-furnace", truth: "L = 1" };
  result.metrics = { furnace: furnace.metrics, numeric: numeric.metrics };
  result.furnace = furnace.spheres;
  result.invalidReasons = furnace.metrics.spheres < (report.spheres?.length ?? 0) ? [`only ${furnace.metrics.spheres}/${report.spheres?.length} spheres measurable`] : [];
  result.verdict = result.invalidReasons.length ? { status: "INVALID", checks: [] } : evaluateMetrics(result.metrics, caseDef.thresholdsResolved);
  return result;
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
  // Under FSR3 (< 1.0x render scale), G-buffer / shadow products are at internal render resolution whereas
  // linear_hdr is at display output resolution. Require internal surface channels to agree, not match linear_hdr.
  const internalChannels = [channels.sun_shadow, channels.depth_linear, channels.geo_normal];
  const internalSizes = avail ? new Set(internalChannels.map((c) => `${c.width}x${c.height}`)) : new Set();
  if (avail && internalSizes.size !== 1) invalid.push(`internal channel resolutions differ: ${[...internalSizes].join(" ")}`);
  const result = { id, ...meta, captureMs, health: summarizeHealth(health), scene: { triangles: scene.triangles.length / 9, meshes: scene.meshes.length, sunDirection: scene.sunDirection, source: scene.source } };
  if (!avail || invalid.length) {
    result.invalidReasons = [...validityChecks({ channels }), ...invalid];
    result.verdict = { status: "INVALID", checks: [] };
    return result;
  }

  const { width, height } = channels.depth_linear;
  const hdrW = channels.linear_hdr.width, hdrH = channels.linear_hdr.height;
  const camera = channels.depth_linear.meta.camera;
  result.camera = { position: camera.position, fovDegrees: camera.fovDegrees };
  result.resolution = [hdrW, hdrH];
  if (hdrW !== width || hdrH !== height) result.internalResolution = [width, height];
  const t1 = Date.now();
  const rawDist = pick(channels.depth_linear, [0]);
  const surface = reconstructSurface({
    width, height,
    depth: pick(channels.depth_linear, [1]),
    linearDistance: rawDist,
    normal: pick(channels.geo_normal, [0, 1, 2]),
    camera
  }, { sunDirection: scene.sunDirection, ...(caseDef.surface ?? {}) });
  const oracle = analyticSunVisibility(surface, scene.triangles, caseDef.oracle?.options ?? {});
  const engine = pick(channels.sun_shadow, [0]);
  const hdrDisplay = pick(channels.linear_hdr, [0, 1, 2]);
  const hdrForPanels = (hdrW === width && hdrH === height) ? hdrDisplay : resamplePlane(hdrDisplay, hdrW, hdrH, width, height, 3);
  const edge = detectShadowEdges({ surface, truth: oracle.truth, engine }, caseDef.detectors?.["shadow-edge"] ?? {});
  const leak = detectLeaks({ surface, truth: oracle.truth, engine, dTruth: edge.maps.dTruth }, caseDef.detectors?.leak ?? {});
  const numeric = detectNumeric({ width: hdrW, height: hdrH, hdr: hdrDisplay }, caseDef.detectors?.numeric ?? {});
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
  // `hdr`, `dist`, `width`, `height` live at display output resolution (`hdrW x hdrH`) so temporal/FSR3 stages score output pixels.
  const distDisplay = (hdrW === width && hdrH === height) ? rawDist : resamplePlane(rawDist, width, height, hdrW, hdrH, 1);
  Object.defineProperty(result, "_data", { enumerable: false, configurable: true, writable: true, value: { view: channels.linear_hdr.meta.viewFrame, engine, truth: oracle.truth, evalMask: surface.evalMask, attribution, hdr: hdrDisplay, dist: distDisplay, width: hdrW, height: hdrH, internalWidth: width, internalHeight: height } });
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

  const panels = buildPanels({ width, height, hdr: hdrForPanels, engine, truth: oracle.truth, surface, maps: { ...leak.maps, truthEdge: edge.maps.truthEdge, engineEdge: edge.maps.engineEdge }, ownerMap: attribution?.ownerMap });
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

function writeHdrOverview(path, hdr, width, height) {
  const hw = Math.floor(width / 2), hh = Math.floor(height / 2);
  const lum = [];
  for (let i = 0; i < width * height; i += 11) lum.push(0.2126 * hdr[i * 3] + 0.7152 * hdr[i * 3 + 1] + 0.0722 * hdr[i * 3 + 2]);
  lum.sort((a, b) => a - b);
  const ex = 0.18 / Math.max(lum[lum.length >> 1] ?? 1, 1e-6);
  const out = new Uint8Array(hw * hh * 4);
  for (let y = 0; y < hh; y++) for (let x = 0; x < hw; x++) {
    const i = (y * 2) * width + x * 2;
    for (let c = 0; c < 3; c++) { const v = Math.max(0, hdr[i * 3 + c] * ex); out[(y * hw + x) * 4 + c] = Number.isFinite(v) ? Math.round(255 * Math.pow(v / (1 + v), 1 / 2.2)) : 255; }
    out[(y * hw + x) * 4 + 3] = 255;
  }
  writeFileSync(path, encodePng(hw, hh, out));
}

function summarizeHealth(h) {
  if (!h || h.error) return h;
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
  return { ...pick(h, ["ok", "deviceLost", "uncapturedErrorCount", "uncapturedErrors"]), vsm: h.vsm ?? h.vsmBacklog ?? null };
}

async function runCase(session, caseId, args) {
  const caseDir = join(CASES_DIR, caseId);
  const caseDef = JSON.parse(readFileSync(join(caseDir, "pg.case.json"), "utf8"));
  const thresholdsFile = join(caseDir, caseDef.thresholds ?? "thresholds.json");
  caseDef.thresholdsResolved = JSON.parse(readFileSync(thresholdsFile, "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  if (!adapter) throw new Error(`unknown adapter ${caseDef.adapter}`);
  const poses = selectPoses(caseDef, { poses: args.poses, smoke: args.smoke });
  const expected = poses.flatMap((p) => expectedResultIds(p));
  const settle = args.settle ?? caseDef.settleFrames ?? 96;
  caseDef._cliRenderScale = args.renderScale;
  caseDef.skipCounterfactuals = args.smoke;
  caseDef.lightArtifacts = args.smoke;
  caseDef.allowReferenceBuild = args.buildReferences === true;
  const receipt = buildReceipt({
    repoRoot: REPO_ROOT,
    caseDir,
    thresholdsFile,
    args: { caseId, poses: poses.map((p) => p.id), smoke: args.smoke, settle, renderScale: args.renderScale },
    extra: { gpuLock: gpuLockPath(REPO_ROOT), chromeVersion: session.chromeVersion ?? null }
  });
  const resumed = args.resume ? JSON.parse(readFileSync(join(resolve(args.resume), "ledger.partial.json"), "utf8")) : null;
  if (resumed && resumed.case?.id !== caseDef.id) throw new Error(`--resume ledger is for ${resumed.case?.id}, not ${caseDef.id}`);
  if (resumed) {
    const diff = receiptMismatch(resumed.receipt, receipt);
    if (diff.length) throw new Error(`--resume refused: receipt differs in ${diff.join(", ")} (recorded at ${resumed.run?.head ?? "?"}); start a fresh run`);
  }
  const outDir = resumed ? resolve(args.resume) : resolve(REPO_ROOT, ".local/diagnostics", `${caseId}${args.smoke ? "-smoke" : ""}-${stamp()}`);
  mkdirSync(outDir, { recursive: true });

  const ledger = resumed ?? {
    protocol: "eengine-diagnostics-ledger-v1",
    case: { id: caseDef.id, layer: caseDef.layer, kind: caseDef.kind },
    receipt,
    run: { head: git("rev-parse --short HEAD"), dirty: receipt.dirty, startedAt: new Date().toISOString(), adapter: caseDef.adapter, viewport: caseDef.viewport, settleFrames: settle, smoke: args.smoke, chromeVersion: session.chromeVersion },
    thresholds: { version: caseDef.thresholdsResolved.version, status: caseDef.thresholdsResolved.status },
    poses: []
  };
  ledger.run.completedPoses ??= [];
  if (resumed) (ledger.run.resumedAt ??= []).push(new Date().toISOString());
  const priorWallMs = ledger.run.wallMs ?? 0;
  const t0 = Date.now();
  const errorsBefore = session.consoleErrors.length;
  if (caseDef.viewport) await session.page.setViewportSize({ width: caseDef.viewport[0], height: caseDef.viewport[1] });
  await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
  await adapter.ready(session);
  await adapter.configure(session, caseDef);
  await adapter.step(session, 2);
  ledger.run.pageReport = await adapter.report(session);
  caseDef._lighting = caseDef.lighting ?? ledger.run.pageReport?.lightingPreset ?? null;
  ledger.run.loadMs = Date.now() - t0;
  for (const pose of poses) {
    if (ledger.run.completedPoses.includes(pose.id)) continue;
    for (const r of await runPose(session, adapter, caseDef, pose, outDir, settle)) {
      delete r._data;
      ledger.poses.push(r);
      log("pose", { case: caseId, id: r.id, verdict: r.verdict.status, captureMs: r.captureMs, analysisMs: r.analysisMs, invalid: r.invalidReasons, metrics: r.metrics ? { edge: r.metrics["shadow-edge"], leak: r.metrics.leak } : undefined });
    }
    ledger.run.completedPoses.push(pose.id);
    ledger.run.wallMs = priorWallMs + (Date.now() - t0);
    writeFileSync(join(outDir, "ledger.partial.json"), JSON.stringify(ledger));
  }
  ledger.run.consoleErrors = session.consoleErrors.slice(errorsBefore, errorsBefore + 50);
  ledger.run.wallMs = priorWallMs + (Date.now() - t0);
  const items = ledger.poses.map((pose) => ({ id: pose.id, status: pose.verdict.status }));
  ledger.evidence = summarize(items, expected);
  ledger.verdict = ledger.evidence.status;
  ledger.seeds = seedSummary(caseDef, ledger);
  ledger.attribution = attributionSummary(ledger);
  ledger.temporal = temporalSummary(ledger);
  ledger.physical = physicalSummary(ledger);
  writeReport(outDir, ledger);
  writeFileSync(resolve(REPO_ROOT, ".local/diagnostics", `${caseId}${args.smoke ? "-smoke" : ""}-latest.json`), JSON.stringify({ dir: outDir, verdict: ledger.verdict, at: ledger.run.startedAt }, null, 2));
  const { raw, decision, sets, missing, duplicate, unexpected, complete } = ledger.evidence;
  const result = { caseId, verdict: ledger.verdict, raw, decision, complete, sets, expected, wallMs: ledger.run.wallMs, report: join(outDir, "report.html"), attribution: ledger.attribution, seeds: ledger.seeds, physical: ledger.physical };
  log("case", { case: caseId, ...result, missing, duplicate, unexpected, temporal: ledger.temporal });
  return { ...result, items };
}

/** T1 evidence quality (round trip) and pooled owners per seed defect. */
function physicalSummary(ledger) {
  const t = ledger.poses.filter((p) => p.t1);
  if (!t.length) return null;
  const bySeed = {};
  for (const p of t) for (const [seed, owners] of Object.entries(p.t1.ownersBySeed ?? {})) {
    bySeed[seed] ??= {};
    for (const [o, px] of Object.entries(owners)) bySeed[seed][o] = (bySeed[seed][o] ?? 0) + px;
  }
  const main = Object.fromEntries(Object.entries(bySeed).map(([s, o]) => [s, Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null]));
  return {
    poses: t.length,
    valid: t.filter((p) => p.t1.status === "VALID").length,
    invalid: t.filter((p) => p.t1.status !== "VALID").map((p) => ({ id: p.id, reason: p.t1.reason })),
    cached: t.filter((p) => p.t1.cached).length,
    roundTripMin: t.reduce((m, p) => Math.min(m, p.t1.roundTrip?.geometryMatch ?? 1), 1),
    sunAgreementMin: t.reduce((m, p) => Math.min(m, p.t1.roundTrip?.sunAgreement ?? 1), 1),
    ownersBySeed: bySeed,
    mainOwnerBySeed: main
  };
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
  const { raw, decision } = dualVerdict(results.map(({ caseId, verdict, decision }) => ({ id: caseId, status: verdict, decision })));
  const budget = args.smoke ? { budgetMs: SMOKE_BUDGET_MS, withinBudget: wallMs <= SMOKE_BUDGET_MS } : {};
  const report = { verdict: raw.status, raw, decision, wallMs, ...budget, cases: results };
  if (args.gateResult) writeFileSync(args.gateResult, JSON.stringify(report), { flag: "wx" });
  log("done", report);
  process.exitCode = raw.exitCode;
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
