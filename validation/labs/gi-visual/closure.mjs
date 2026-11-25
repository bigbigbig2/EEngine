// GI closure session (docs/VALIDATION.md §4): one Sponza page load, every W6 metric.
//
//   node validation/labs/gi-visual/closure.mjs [--label=NAME] [--baseline=<closure run dir>]
//        [--port=4197] [--chrome=<chrome.exe>] [--headed] [--any-adapter]
//
// Order inside the single load (camera motion rebuilds the GI world, so it is last):
//   1 static GPU timing window at the arcade pose (128 frames, per-pass scopes)
//   2 reference export (arcade, atrium, gallery; all + sun-only + sky-only D at the
//     sample pixels); the CPU path tracer (sponza-reference.mjs) then runs in the
//     background while the browser continues
//   3 sky visibility (voxel / mesh at the atrium points, probe rays / CPU voxel march)
//   4 warm-up: both camera paths once without measuring, so the GI world and the VSM
//     pages along them exist; then static D temporal CV (64 frames) after D has
//     converged at the arcade pose, measured twice to expose the session's own noise
//   5 dolly and pan D flicker (150 frames each, also twice)
//   6 real-time walks (arcade 1.4 m/s, atrium 3 m/s, 10 s each, W8 P0): produced frames
//     per second and long frames (> 2.5 vsync periods, i.e. stalls of 3+ vsyncs) while
//     frames run at their own pace, plus the GI directory rebuilds meanwhile; then the
//     runtime GI toggle
// Verdicts: "regression" compares with the baseline (the previous closure, or the W6
// S1 gate when none is given) and decides the exit code; "progress" reports the W6
// completion targets and never fails the run.
// Output .local/audit/gi-closure/<UTC>[-label]/summary.json.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4197"));
const label = option("label", "");
// Stability is measured twice; the spread is the measurement noise of this session.
const STABILITY_REPEATS = 2;
const runId = new Date().toISOString().replaceAll(":", "-") + (label ? `-${label}` : "");
const out = resolve(root, ".local/audit/gi-closure", runId);
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...data }));

const TRACE_SCOPES = [241, 232, 242, 243];
// Screen passes added after W6 are counted too: 305 probe reproject, 306 cache store
// (W8), 315 radiance capture (GI U1).
const GI_SCOPES = [228, 229, 230, 231, 305, ...TRACE_SCOPES, 233, 306, 234, 235, 236, 239, 240, 237, 315];
const POSES = {
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const MOTION = {
  frames: 150,
  dolly: { from: [-9, 1.5, 3.5], to: [-3, 1.5, 3.5], look: [17, 0.3, 0] },
  pan: { position: [-9, 5, 3.5], target: [5, 2, 0], yaw: 0.45 }
};
const REF = { settle: 96, step: 304 };
const WALK = { names: ["arcade", "atrium"], seconds: 10, settle: 90 };
// W6 completion targets (docs/history/workstreams/gi-w6.md "目标与验收").
const TARGETS = { giMs: 4.5, frameP95Ms: 22, refLow: 0.8, refHigh: 1.25, splitLow: 0.6, splitHigh: 1.6,
  skyVoxelMesh: 0.8, probeVoxelLow: 0.8, probeVoxelHigh: 1.25, staticCv: 0.05, flickerStage: 0.06, flickerFinal: 0.02 };
// W6 S1 gate (2026-11-20T10-51-02.469Z-s1-baseline) when no closure baseline exists yet.
const S1_BASELINE = { label: "W6 S1 gate", giMs: 5.70, frameP95Ms: 24.1,
  reference: { arcade: 1.151, atrium: 0.933, gallery: 1.203 },
  sky: { voxelMesh: 0.74, probeOverVoxel: 1.217 }, staticCv: 0.044, flickerP95: 0.17 };

const percentile = (values, p) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
};

function child(script, scriptArgs) {
  return new Promise((done) => {
    const started = Date.now();
    const proc = spawn(process.execPath, [resolve(root, script), ...scriptArgs], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    proc.stdout.on("data", (d) => (tail = (tail + d).slice(-4000)));
    proc.stderr.on("data", (d) => (tail = (tail + d).slice(-4000)));
    proc.on("close", (code) => done({ code, ms: Date.now() - started, tail }));
  });
}

const summary = { runId, started: new Date().toISOString(), metrics: {}, regression: [], progress: [], steps: {} };
const save = () => writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
let lab;
try {
  const baseline = option("baseline", "")
    ? JSON.parse(await readFile(resolve(option("baseline", ""), "summary.json"), "utf8")).baseline
    : S1_BASELINE;
  summary.baselineUsed = baseline.label ?? option("baseline", "");

  // ------------------------------------------------------------ load (the only one)
  lab = await openLab({ folder: "sponza", port, chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"), headed: args.includes("--headed") });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") {
      pageErrors.push(message.text().slice(0, 2000));
      log("console-error", { text: message.text().slice(0, 600) });
    }
  });
  await page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1`, { waitUntil: "domcontentloaded", timeout: 180000 });
  const loadStarted = Date.now();
  for (;;) {
    const state = await page.evaluate(() => ({ report: window.sponzaDemo?.report?.() ?? null, devtools: !!window.rendererDevTools }));
    if (state.report?.failure) throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
    if (state.devtools && state.report?.ready) break;
    if (Date.now() - loadStarted > 300000) throw new Error("example never became ready");
    await page.waitForTimeout(1000);
  }
  const fs = (path) => `/@fs/${root.replaceAll("\\", "/")}/${path}`;
  const installed = await page.evaluate(async (u) => (await import(u)).install(), fs("validation/labs/gi-visual/page.mjs"));
  if (installed.gi?.enabled !== true) throw new Error(`example GI is ${installed.gi?.enabled}, expected true`);
  // The adapter the page actually got. On hybrid laptops Chrome can hand WebGPU the
  // integrated GPU (lab-host passes --force-high-performance-gpu); every number of
  // this session would then describe the wrong GPU. --any-adapter skips the check.
  const adapter = await page.evaluate(() => {
    const info = window.rendererDevTools.inspectRenderer().device.adapterInfo ?? {};
    return { vendor: info.vendor ?? "", architecture: info.architecture ?? "", description: info.description ?? "" };
  });
  summary.adapter = adapter;
  log("adapter", adapter);
  if (!args.includes("--any-adapter") && !/nvidia|amd|radeon/i.test(`${adapter.vendor} ${adapter.description}`)) {
    throw new Error(`WebGPU adapter is not a discrete GPU: ${JSON.stringify(adapter)} (pass --any-adapter to measure it anyway)`);
  }
  await page.evaluate(() => window.giVisual.takeOver());
  await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport { visibility: visible !important; }" });
  await page.evaluate(async (urls) => {
    window.giSkyAudit = (await import(urls.sky)).installSkyAudit();
    window.giRef = (await import(urls.ref)).installReference();
    (await import(urls.closure)).installClosure();
  }, { sky: fs("validation/labs/gi-visual/sky-audit.mjs"), ref: fs("validation/labs/gi-visual/ref-page.mjs"),
    closure: fs("validation/labs/gi-visual/closure-page.mjs") });
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const closure = (name, ...params) => page.evaluate(({ name, params }) => window.giClosure[name](...params), { name, params });
  summary.steps.load = { ms: Date.now() - loadStarted, gi: installed.gi };
  log("ready", summary.steps.load);

  // ------------------------------------------------------------ 1 static GPU timing
  await gv("pose", POSES.arcade.position, POSES.arcade.target, true);
  await gv("settle", { frames: 96 });
  await gv("step", 60);
  const t = await closure("timing", 128);
  const p50 = (id) => t.scopes[id]?.p50 ?? 0;
  summary.metrics.perf = {
    complete: t.complete, frames: t.frames,
    giMs: GI_SCOPES.reduce((sum, id) => sum + p50(id), 0),
    traceMs: TRACE_SCOPES.reduce((sum, id) => sum + p50(id), 0),
    worldMs: p50(228) + p50(229) + p50(230) + p50(231),
    denoiseMs: p50(239) + p50(240),
    passes: Object.fromEntries(GI_SCOPES.map((id) => [id, t.scopes[id] ?? null])),
    frameP50Ms: t.commandMs.p50, frameP95Ms: t.commandMs.p95, unionP50Ms: t.unionMs.p50, unionP95Ms: t.unionMs.p95
  };
  // Timed GI scopes seen in the window: one scope per GI dispatch site (GiScreen
  // GI_SCREEN_SCOPES, world 228-231, capture 315), so their count is the measured
  // number of timed GI passes, against GiRenderer.cost.frameDispatches (a formula).
  summary.metrics.perf.timedGiScopes = GI_SCOPES.filter((id) => t.scopes[id]?.p50 !== undefined && t.scopes[id]?.p50 !== null);
  log("perf", { ...summary.metrics.perf, passes: undefined });
  // Ray class histogram (rays[].w of the last frame) and GI cost / SDF atlas evidence.
  summary.metrics.rays = await closure("rayHistogram");
  summary.metrics.cost = await closure("cost");
  log("rays", { rays: summary.metrics.rays, frameDispatches: summary.metrics.cost?.frameDispatches, timed: summary.metrics.perf.timedGiScopes.length, sdf: summary.metrics.cost?.sdf });
  await save();

  // ------------------------------------------------------------ 2 reference export
  const cache = resolve(root, ".local/audit/sponza-ref");
  await mkdir(cache, { recursive: true });
  if (!existsSync(resolve(cache, "materials.json"))) {
    const materials = await page.evaluate((u) => window.giRef.materials(u), fs("examples/integrated/sponza/assets/source/Sponza.gltf"));
    await writeFile(resolve(cache, "materials.json"), JSON.stringify(materials));
  }
  const lighting0 = await gv("lighting");
  const restore = { sky: lighting0.skyLuminanceScale, solar: lighting0.solarEnabled };
  const engine = { poses: {} };
  const split = { poses: {} };
  const refStarted = Date.now();
  await gv("pose", POSES.arcade.position, POSES.arcade.target, true);
  await gv("settle", { frames: REF.settle });
  engine.lighting = await page.evaluate((p) => window.giRef.lighting(p), POSES.arcade.position);
  for (const [name, pose] of Object.entries(POSES)) {
    await gv("pose", pose.position, pose.target, true);
    await gv("settle", { frames: REF.settle });
    const early = await page.evaluate(() => window.giRef.samples({ stride: 48 }));
    await gv("step", REF.step);
    const pixels = early.samples.map((s) => [s.px, s.py]);
    const late = await page.evaluate((p) => window.giRef.samples({ pixels: p }), pixels);
    engine.poses[name] = { camera: late.camera, width: late.width, height: late.height,
      samples: late.samples.map((s, i) => ({ ...s, D96: early.samples[i].D })) };
    const result = { all: late.samples.map((x) => (x.valid ? x.D : null)) };
    for (const [mode, setting] of [["sun", { sky: 0 }], ["sky", { solar: false }]]) {
      await gv("setLighting", restore);
      await gv("setLighting", setting);
      await gv("settle", { frames: REF.settle });
      await gv("step", REF.step);
      const r = await page.evaluate((list) => window.giRef.samples({ pixels: list }), pixels);
      result[mode] = r.samples.map((x) => (x.valid ? x.D : null));
    }
    await gv("setLighting", restore);
    split.poses[name] = result;
    log("reference-export", { pose: name });
  }
  await writeFile(resolve(cache, "engine.json"), JSON.stringify(engine));
  await writeFile(resolve(cache, "engine-split.json"), JSON.stringify(split));
  summary.steps.referenceExport = { ms: Date.now() - refStarted };
  const referencing = child("validation/labs/gi-visual/sponza-reference.mjs", ["--scene=sponza", "--paths=2048", "--bounces=12"]);

  // ------------------------------------------------------------ 3 sky visibility
  const skyStarted = Date.now();
  const sky = {};
  const points = { floor: [0, 0.3, 0], mid: [0, 5, 0] };
  const views = [[0.017, 1, 0], [0.766, 0.643, 0], [0, 0.643, 0.766], [-0.766, 0.643, 0], [0, 0.643, -0.766]];
  const N = 24;
  // P2-3 retired the voxel store this audit compares against; record the gap instead of
  // aborting the session (the sky term itself is measured by the reference export, step 2).
  let skyRetired = null;
  for (const [name, p] of Object.entries(points)) {
    if (skyRetired) break;
    const bins = new Map();
    for (const v of views) {
      await gv("pose", p, p.map((c, i) => c + v[i]), true);
      await gv("settle", { frames: 48 });
      let r;
      try { r = await page.evaluate(() => window.giSkyAudit.meshCompare({ stride: 32 })); }
      catch (error) { skyRetired = String(error?.message ?? error).split("\n")[0]; break; }
      for (const [dx, dy, dz, meshSky, voxelSky] of r.rays) {
        if (dy <= 0) continue;
        const key = Math.floor((dx + 1) / 2 * N) + N * Math.floor((dz + 1) / 2 * N);
        const b = bins.get(key) ?? { n: 0, mesh: 0, voxel: 0 };
        b.n++; b.mesh += meshSky; b.voxel += voxelSky;
        bins.set(key, b);
      }
    }
    if (skyRetired) break;
    let covered = 0, mesh = 0, voxel = 0;
    for (const b of bins.values()) { covered++; mesh += b.mesh / b.n; voxel += b.voxel / b.n; }
    sky[name] = (voxel / covered) / (mesh / covered);
  }
  if (skyRetired) {
    summary.metrics.sky = { retired: true, reason: `voxel sky audit unavailable after P2-3: ${skyRetired}` };
  } else {
    await gv("pose", [-8, 7, 0.4], [4, 0, 0.4], true);
    await gv("settle", { frames: 96 });
    await gv("step", 1);
    const probe = await page.evaluate(() => window.giSkyAudit.probeAudit({ maxProbes: 300, dirs: 48 }));
    summary.metrics.sky = { floorVoxelMesh: sky.floor, midVoxelMesh: sky.mid, voxelMesh: Math.min(sky.floor, sky.mid),
      probeOverVoxel: probe.gpuSkyFraction / Math.max(1e-6, probe.cpuVoxelSkyLifted) };
  }
  summary.steps.sky = { ms: Date.now() - skyStarted };
  log("sky", summary.metrics.sky);
  await save();

  // ------------------------------------------------------------ 4 static CV, 5 motion
  const pathPose = (kind, i) => {
    const t = i / Math.max(1, MOTION.frames - 1);
    if (kind === "dolly") {
      const position = MOTION.dolly.from.map((v, a) => v + (MOTION.dolly.to[a] - v) * t);
      return [position, position.map((v, a) => v + MOTION.dolly.look[a])];
    }
    const p = MOTION.pan.position, f = MOTION.pan.target.map((v, a) => v - p[a]);
    const angle = MOTION.pan.yaw * Math.sin(2 * Math.PI * t);
    const c = Math.cos(angle), s = Math.sin(angle);
    return [p, [p[0] + f[0] * c - f[2] * s, p[1] + f[1], p[2] + f[0] * s + f[2] * c]];
  };
  /** Step until the mean D luminance changes by <= 0.3 % over 24 frames (twice), at most `max` frames. */
  const converge = async (max = 600) => {
    let previous = (await gv("d")).meanLuminance, calm = 0;
    for (let used = 24; used <= max; used += 24) {
      await gv("step", 24);
      const current = (await gv("d")).meanLuminance;
      calm = Math.abs(current - previous) <= 0.003 * Math.max(previous, 1e-6) ? calm + 1 : 0;
      previous = current;
      if (calm >= 2) return used;
    }
    return max;
  };
  const runPath = async (kind, measure) => {
    const [p0, q0] = pathPose(kind, 0);
    await gv("pose", p0, q0, true);
    await gv("settle", { frames: 64 });
    if (measure) await converge(240);
    await gv("resetMotion");
    if (measure) await closure("reprojectReset");
    const flicker = [], reprojected = [];
    // Flicker source split summed over the path (W6 flicker analysis, informational).
    const source = { edge: [0, 0], interior: [0, 0], near: [0, 0], far: [0, 0], brighter: 0, darker: 0 };
    let maxPending = 0, surface = 1;
    for (let i = 0; i < MOTION.frames; i++) {
      const [p, q] = pathPose(kind, i);
      await gv("pose", p, q, false);
      if (!measure) { await gv("step", 1); continue; }
      const frame = await gv("motionFrame", { detail: i % 10 === 0 });
      if (Number.isFinite(frame.flickerFraction)) flicker.push(frame.flickerFraction);
      const r = await closure("reprojectFrame");
      if (Number.isFinite(r?.value)) reprojected.push(r.value);
      if (r?.detail) {
        for (const k of ["edge", "interior", "near", "far"]) { source[k][0] += r.detail[k].compared; source[k][1] += r.detail[k].flicker; }
        source.brighter += r.detail.brighter;
        source.darker += r.detail.darker;
      }
      maxPending = Math.max(maxPending, frame.world?.lookup?.pending ?? 0);
      surface = Math.max(surface, frame.world?.lookup?.surface ?? 0);
    }
    return measure ? { flickerP95: percentile(flicker, 0.95), flickerMean: flicker.reduce((a, b) => a + b, 0) / Math.max(1, flicker.length),
      reprojectedP95: percentile(reprojected, 0.95), reprojectedMean: reprojected.reduce((a, b) => a + b, 0) / Math.max(1, reprojected.length),
      flickerSource: (() => {
        const all = source.edge[1] + source.interior[1];
        const rate = (k) => +(source[k][1] / Math.max(1, source[k][0])).toFixed(4);
        return { edgeRate: rate("edge"), interiorRate: rate("interior"), nearRate: rate("near"), farRate: rate("far"),
          edgeShareOfCompared: +(source.edge[0] / Math.max(1, source.edge[0] + source.interior[0])).toFixed(4),
          edgeShareOfFlicker: +(source.edge[1] / Math.max(1, all)).toFixed(4),
          brighterShare: +(source.brighter / Math.max(1, source.brighter + source.darker)).toFixed(4) };
      })(),
      pendingBrickFraction: maxPending / surface } : null;
  };
  const warmStarted = Date.now();
  for (const kind of ["dolly", "pan"]) await runPath(kind, false);
  summary.steps.warmup = { ms: Date.now() - warmStarted };
  summary.metrics.stability = [];
  for (let repeat = 0; repeat < STABILITY_REPEATS; repeat++) {
    await gv("pose", POSES.arcade.position, POSES.arcade.target, true);
    await gv("settle", { frames: 64 });
    const convergedAfter = await converge();
    await gv("resetMotion");
    await gv("beginStatic");
    for (let i = 0; i < 64; i++) await gv("motionFrame");
    const stat = await gv("endStatic");
    const dolly = await runPath("dolly", true);
    const pan = await runPath("pan", true);
    const entry = { repeat, convergedAfter, staticCv: stat?.meanTemporalCv ?? null, staticNoisy: stat?.noisyFraction ?? null,
      dolly, pan, flickerP95: Math.max(dolly.flickerP95, pan.flickerP95),
      reprojectedP95: Math.max(dolly.reprojectedP95, pan.reprojectedP95) };
    summary.metrics.stability.push(entry);
    log("stability", entry);
    await save();
  }
  // ------------------------------------------------------------ 6 real-time walks
  const walkStarted = Date.now();
  summary.metrics.walk = {};
  for (const name of WALK.names) {
    await closure("walkPose", name);
    await gv("settle", { frames: WALK.settle });
    summary.metrics.walk[name] = await closure("walk", name, WALK.seconds);
    log("walk", summary.metrics.walk[name]);
  }
  // The same walks with GI off: produced FPS on / off.
  summary.metrics.walkGiOff = {};
  summary.metrics.walkOnOffFps = {};
  await gv("setGi", false);
  for (const name of WALK.names) {
    await closure("walkPose", name);
    await gv("step", WALK.settle);
    const w = await closure("walk", name, WALK.seconds);
    summary.metrics.walkGiOff[name] = w;
    summary.metrics.walkOnOffFps[name] = w.producedFps ? summary.metrics.walk[name].producedFps / w.producedFps : null;
    log("walk-gi-off", { ...w, onOff: summary.metrics.walkOnOffFps[name] });
  }
  await gv("setGi", true);
  await gv("settle", { frames: 30, timeoutMs: 60000 });
  summary.steps.walk = { ms: Date.now() - walkStarted };
  await save();
  let toggle = { ok: true, error: null };
  try {
    await gv("setGi", false);
    await gv("step", 30);
    await gv("setGi", true);
    const back = await gv("settle", { frames: 30, timeoutMs: 60000 });
    if (!back.known) throw new Error(`GI did not come back: ${JSON.stringify(back.world?.lookup ?? null)}`);
  } catch (error) {
    toggle = { ok: false, error: String(error?.message ?? error).split("\n")[0] };
  }
  summary.metrics.runtimeToggle = toggle;
  summary.pageErrors = pageErrors;
  await lab.close();
  lab = null;

  // ------------------------------------------------------------ reference ratios
  const r = await referencing;
  summary.steps.referenceCpu = { ms: r.ms, code: r.code, ...(r.code ? { tail: r.tail } : {}) };
  // A failed reference child leaves the previous run's reference.json in the cache:
  // reading it would report the old ratios as this run's (closure D, CPU child OOM).
  if (r.code !== 0) throw new Error(`CPU reference failed (exit ${r.code}); rerun sponza-reference.mjs on this run's engine export: ${r.tail.slice(-300)}`);
  const ref = JSON.parse(await readFile(resolve(cache, "reference.json"), "utf8"));
  summary.metrics.reference = Object.fromEntries(Object.entries(ref.poses).map(([name, pose]) => [name,
    { ratio: pose.summary.all.ratio400, sun: pose.summary.all.split?.sunRatio ?? null, sky: pose.summary.all.split?.skyRatio ?? null }]));
  log("reference", summary.metrics.reference);

  // ------------------------------------------------------------ verdicts
  const perf = summary.metrics.perf;
  // Two stability repeats: verdicts use their mean, the spread is reported as session noise.
  const repeats = summary.metrics.stability;
  const mean = (key) => repeats.reduce((sum, entry) => sum + entry[key], 0) / repeats.length;
  const spread = (key) => Math.max(...repeats.map((e) => e[key])) - Math.min(...repeats.map((e) => e[key]));
  const stability = { staticCv: mean("staticCv"), flickerP95: mean("flickerP95"), reprojectedP95: mean("reprojectedP95"),
    spread: { staticCv: spread("staticCv"), flickerP95: spread("flickerP95") } };
  summary.metrics.stabilityMean = stability;
  const regression = (name, value, limit, pass) => summary.regression.push({ name, value, limit, pass });
  const progress = (name, value, target, met) => summary.progress.push({ name, value, target, met });
  regression("Sponza GI P50 (ms) not slower", perf.giMs, `<= ${(baseline.giMs * 1.05).toFixed(2)}`, perf.giMs <= baseline.giMs * 1.05);
  for (const [name, b] of Object.entries(baseline.reference)) {
    const v = summary.metrics.reference[name]?.ratio;
    const allowed = Math.abs(b - 1) + 0.1;
    regression(`reference ${name}: |ratio - 1|`, v, `<= ${allowed.toFixed(3)} (baseline ${b})`, Number.isFinite(v) && Math.abs(v - 1) <= allowed);
  }
  regression("sky voxel / mesh (min)", summary.metrics.sky.voxelMesh, `>= ${(baseline.sky.voxelMesh - 0.05).toFixed(3)}`,
    summary.metrics.sky.voxelMesh >= baseline.sky.voxelMesh - 0.05);
  const probeDistance = (v) => (v < TARGETS.probeVoxelLow ? TARGETS.probeVoxelLow - v : v > TARGETS.probeVoxelHigh ? v - TARGETS.probeVoxelHigh : 0);
  regression("sky probe / voxel outside 0.8–1.25 by", probeDistance(summary.metrics.sky.probeOverVoxel),
    `<= ${(probeDistance(baseline.sky.probeOverVoxel) + 0.05).toFixed(3)}`, probeDistance(summary.metrics.sky.probeOverVoxel) <= probeDistance(baseline.sky.probeOverVoxel) + 0.05);
  const cvLimit = Math.max(TARGETS.staticCv, baseline.staticCv * 1.1) + stability.spread.staticCv;
  regression("static D CV (mean of repeats)", stability.staticCv, `<= ${cvLimit.toFixed(3)} (incl. session spread)`, stability.staticCv <= cvLimit);
  const flickerLimit = baseline.flickerP95 * 1.1 + 0.005 + stability.spread.flickerP95;
  regression("flicker p95 max(dolly, pan), mean of repeats", stability.flickerP95, `<= ${flickerLimit.toFixed(3)} (incl. session spread)`,
    stability.flickerP95 <= flickerLimit);
  for (const [name, w] of Object.entries(summary.metrics.walk)) {
    const b = baseline.walk?.[name];
    if (b) {
      // Long frames are counts of discrete stalls: one extra per 10 s is session noise.
      regression(`walk ${name}: long frames / 10 s`, w.longPer10s, `<= ${(b.longPer10s + 1).toFixed(1)}`, w.longPer10s <= b.longPer10s + 1);
      regression(`walk ${name}: produced FPS`, w.producedFps, `>= ${(b.producedFps * 0.95).toFixed(1)}`, w.producedFps >= b.producedFps * 0.95);
    }
    progress(`walk ${name}: long frames / 10 s (> 2.5 vsync)`, w.longPer10s, "<= 1", w.longPer10s <= 1);
    progress(`walk ${name}: produced FPS`, w.producedFps, ">= 60", w.producedFps >= 60);
  }
  regression("runtime GI toggle", toggle.ok ? "ok" : toggle.error, "ok", toggle.ok);
  regression("page errors", pageErrors.length, "0", pageErrors.length === 0);
  progress("Sponza GI P50 (ms)", perf.giMs, `<= ${TARGETS.giMs}`, perf.giMs <= TARGETS.giMs);
  progress("Sponza frame GPU P95 (ms, command span)", perf.frameP95Ms, `< ${TARGETS.frameP95Ms}`, perf.frameP95Ms < TARGETS.frameP95Ms);
  for (const [name, m] of Object.entries(summary.metrics.reference)) {
    progress(`reference ${name}`, m.ratio, `${TARGETS.refLow}–${TARGETS.refHigh}`, m.ratio >= TARGETS.refLow && m.ratio <= TARGETS.refHigh);
    if (m.sun !== null) progress(`reference ${name} sun / sky`, `${m.sun} / ${m.sky}`, `${TARGETS.splitLow}–${TARGETS.splitHigh}`,
      Math.min(m.sun, m.sky) >= TARGETS.splitLow && Math.max(m.sun, m.sky) <= TARGETS.splitHigh);
  }
  progress("sky voxel / mesh (min)", summary.metrics.sky.voxelMesh, `>= ${TARGETS.skyVoxelMesh}`, summary.metrics.sky.voxelMesh >= TARGETS.skyVoxelMesh);
  progress("sky probe / voxel", summary.metrics.sky.probeOverVoxel, `${TARGETS.probeVoxelLow}–${TARGETS.probeVoxelHigh}`, probeDistance(summary.metrics.sky.probeOverVoxel) === 0);
  progress("static D CV", stability.staticCv, `<= ${TARGETS.staticCv}`, stability.staticCv <= TARGETS.staticCv);
  progress("flicker p95, same texel (stage / final)", stability.flickerP95, `<= ${TARGETS.flickerStage} / ${TARGETS.flickerFinal}`, stability.flickerP95 <= TARGETS.flickerStage);
  progress("flicker p95, reprojected (proposed metric)", stability.reprojectedP95, `<= ${TARGETS.flickerStage} / ${TARGETS.flickerFinal}`, stability.reprojectedP95 <= TARGETS.flickerStage);
  // Values this run leaves as the baseline of the next closure.
  summary.baseline = { label: runId, giMs: perf.giMs, frameP95Ms: perf.frameP95Ms,
    reference: Object.fromEntries(Object.entries(summary.metrics.reference).map(([k, v]) => [k, v.ratio])),
    sky: { voxelMesh: summary.metrics.sky.voxelMesh, probeOverVoxel: summary.metrics.sky.probeOverVoxel },
    staticCv: stability.staticCv, flickerP95: stability.flickerP95, reprojectedP95: stability.reprojectedP95,
    walk: Object.fromEntries(Object.entries(summary.metrics.walk).map(([k, w]) => [k, { producedFps: w.producedFps, longPer10s: w.longPer10s }])) };
  summary.passed = summary.regression.every((c) => c.pass);
  summary.totalMs = Date.now() - t0;
  await save();
  const fmt = (v) => (typeof v === "number" ? v.toFixed(3) : String(v));
  console.log(`\nGI closure ${runId} ${Math.round(summary.totalMs / 1000)} s  regression ${summary.passed ? "PASS" : "FAIL"} (baseline: ${summary.baselineUsed})`);
  for (const c of summary.regression) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name.padEnd(40)} ${fmt(c.value).padStart(14)}   ${c.limit}`);
  console.log("progress (W6 targets, informational):");
  for (const c of summary.progress) console.log(`${c.met ? " met" : "open"}  ${c.name.padEnd(40)} ${fmt(c.value).padStart(14)}   ${c.target}`);
  console.log(`stability repeats: static CV ${repeats.map((e) => fmt(e.staticCv)).join(" / ")}, flicker p95 ${repeats.map((e) => fmt(e.flickerP95)).join(" / ")} (spread = session noise)`);
  for (const e of repeats) for (const kind of ["dolly", "pan"]) {
    const f = e[kind]?.flickerSource;
    if (f) console.log(`flicker source (repeat ${e.repeat}, ${kind}): edge ${f.edgeRate} / interior ${f.interiorRate} (edge ${f.edgeShareOfCompared} of texels, ${f.edgeShareOfFlicker} of flicker), near ${f.nearRate} / far ${f.farRate}, brighter ${f.brighterShare}`);
  }
  console.log(`summary: ${resolve(out, "summary.json")}`);
  process.exitCode = summary.passed ? 0 : 1;
} catch (error) {
  summary.error = String(error?.stack ?? error);
  await save();
  log("error", { error: String(error?.message ?? error), output: out });
  process.exitCode = 2;
} finally {
  await lab?.close();
}
