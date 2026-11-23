// GI world V4 root-cause audit M5 / M6 (sky light lost on Sponza).
//
//   node validation/labs/gi-visual/sky-trace-audit.mjs [--keep=4] [--frames=6] [--reference=.local/audit/sponza-ref-v4-feedback]
//
// One cold load of the Sponza example (closure settings), sky-only lighting (sun off).
// Per pose (arcade, atrium, gallery): settle 96 + 200 frames, then over `frames` frames
// the rays of every `keep`-th traced probe (position, normal, drawn direction, weight,
// class, radiance), then the raw and far-filtered probe grids and engine D at the
// reference sample pixels.
// M5: every captured ray is traced against the source mesh (sponza-reference.mjs
//   --rays): sky energy (sky table radiance x cosine x importance weight) of the rays
//   that see the sky through the mesh versus those the engine classifies as a miss,
//   split by elevation and by the engine class of the lost rays.
// M6: at the reference samples, sky irradiance after each stage: single trace
//   (matched traced probes), raw probe grid (trace + probe history), far-filtered grid,
//   final D; against the reference (all sky and direct sky).
// Blockers (GI world V4 9b.5): every captured ray is replayed through the world store on
// the CPU (sky-trace-page.mjs blockers()); sky energy the mesh sees but the voxels stop is
// split by blocking level, voxel type (planar / box x full / partial coverage), facing,
// distance, two-sided, via a pending fallback and back-side entry.
// Output .local/audit/gi-world-v4/<UTC>-sky-trace/summary.json.
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";
import { BLOCKER_FIELDS } from "./sky-trace-fields.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4194"));
const keep = Number(option("keep", "4"));
const FRAMES = Number(option("frames", "6"));
const refDir = resolve(root, option("reference", ".local/audit/sponza-ref-v4-feedback"));
const out = resolve(root, ".local/audit/gi-world-v4", new Date().toISOString().replaceAll(":", "-") + "-sky-trace");
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...data }));
const POSES = {
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const RAYS = 36;
// GI_SCREEN_RAY_CLASS (engine/src/shaders/gi_screen.ts, P1). This Node script reads
// page captures and cannot import the TypeScript source; keep the two in step.
// 2 / 3 (the voxel fallback of a rejected screen hit) were retired in P1.
const CLASS = {
  1: "screenRadiance",
  4: "worldVoxel",
  5: "environmentMiss",
  6: "worldCached",
  7: "worldNearest"
};
const cachedEngine = JSON.parse(await readFile(resolve(refDir, "engine.json"), "utf8"));
const reference = JSON.parse(await readFile(resolve(refDir, "reference.json"), "utf8"));
const L = cachedEngine.lighting;
const Y = (v) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
const skyAt = (d) => {
  const t = Math.min(L.thetaBins - 1, Math.max(0, Math.floor(((1 - d[1]) / 2) * L.thetaBins)));
  let phi = Math.atan2(d[2], d[0]); if (phi < 0) phi += 2 * Math.PI;
  const p = Math.min(L.phiBins - 1, Math.floor((phi / (2 * Math.PI)) * L.phiBins));
  const k = (t * L.phiBins + p) * 3;
  return Y([L.sky[k], L.sky[k + 1], L.sky[k + 2]]);
};
const floats = (b64) => { const b = Buffer.from(b64, "base64"); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const captured = {};
let lab;
try {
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
  await page.evaluate(async (u) => { window.giSkyTrace = (await import(u)).installSkyTrace(); }, fs("validation/labs/gi-visual/sky-trace-page.mjs"));
  const gv = (name, ...params) => page.evaluate(({ name, params }) => window.giVisual[name](...params), { name, params });
  const closure = (name, ...params) => page.evaluate(({ name, params }) => window.giClosure[name](...params), { name, params });
  log("ready", { ms: Date.now() - loadStarted, gi: installed.gi });

  const lighting0 = await gv("lighting");
  const restore = { sky: lighting0.skyLuminanceScale, solar: lighting0.solarEnabled };
  await gv("setLighting", { solar: false });
  for (const [name, pose] of Object.entries(POSES)) {
    await gv("pose", pose.position, pose.target, true);
    await gv("settle", { frames: 96 });
    await gv("step", 200);
    const rays = [];
    const blockers = [];
    for (let f = 0; f < FRAMES; f++) {
      await gv("step", 1);
      rays.push(floats(await page.evaluate((k) => window.giSkyTrace.rays(k), keep)));
      blockers.push(floats(await page.evaluate(() => window.giSkyTrace.blockers())));
    }
    const grids = await page.evaluate(() => window.giSkyTrace.probes());
    const pixels = cachedEngine.poses[name].samples.map((s) => [s.px, s.py]);
    const samples = (await page.evaluate((list) => window.giRef.samples({ pixels: list }), pixels)).samples;
    captured[name] = { rays, blockers, raw: floats(grids.raw), far: floats(grids.far), samples };
    log("captured", { name, rays: rays.reduce((a, r) => a + r.length / 14, 0), raw: grids.raw.length, far: grids.far.length });
  }
  await gv("setLighting", restore);
} finally {
  await lab?.close?.();
}

// ---------------------------------------------------------------- M5: mesh visibility
const records = [];
for (const [name, c] of Object.entries(captured)) for (const r of c.rays) records.push({ name, r });
const total = records.reduce((a, x) => a + x.r.length / 14, 0);
const bin = new Float32Array(total * 6);
let k = 0;
for (const { r } of records) {
  for (let i = 0; i < r.length; i += 14) {
    bin.set([r[i] + r[i + 3] * 0.02, r[i + 1] + r[i + 4] * 0.02, r[i + 2] + r[i + 5] * 0.02, r[i + 6], r[i + 7], r[i + 8]], k * 6);
    k++;
  }
}
const raysPath = resolve(out, "rays.bin");
await writeFile(raysPath, Buffer.from(bin.buffer));
const traced = spawnSync(process.execPath, [resolve(root, "validation/labs/gi-visual/sponza-reference.mjs"), `--rays=${raysPath}`],
  { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
log("mesh", { status: traced.status, tail: (traced.stdout + traced.stderr).trim().split(/\r?\n/).slice(-2) });
const hits = new Uint8Array(await readFile(raysPath + ".hits"));

const summary = { keep, frames: FRAMES, poses: {} };
const BANDS = [[-1, 0.05], [0.05, 0.2], [0.2, 0.4], [0.4, 0.7], [0.7, 1.01]];
let cursor = 0;
for (const [name, c] of Object.entries(captured)) {
  const probes = [];
  const acc = { weight: 0, truth: 0, engine: 0, engineTable: 0, cachedSky: 0, lost: {}, leaked: 0, bands: BANDS.map(() => ({ truth: 0, engine: 0, truthRays: 0, engineRays: 0 })) };
  // Replayed blocking of the sky the mesh sees: expected stopped energy per category,
  // and replay agreement (expected blocking of engine-lost vs engine-miss truth rays).
  const blocked = Object.fromEntries(BLOCKER_FIELDS.slice(1).map((f) => [f, 0]));
  const agree = { lostBlock: 0, lostEnergy: 0, missBlock: 0, missEnergy: 0, expectedBlocked: 0 };
  for (const [frame, r] of c.rays.entries()) {
    const b = c.blockers[frame];
    const F = BLOCKER_FIELDS.length;
    // A probe = consecutive records with the same setup position (up to 36 rays).
    let probe = null;
    {
      for (let j = 0; j < r.length; j += 14) {
        if (probe === null || r[j] !== probe.p[0] || r[j + 1] !== probe.p[1] || r[j + 2] !== probe.p[2]) {
          probe = { p: [r[j], r[j + 1], r[j + 2]], n: [r[j + 3], r[j + 4], r[j + 5]], total: 0, truth: 0, engine: 0, weight: 0 };
          probes.push(probe);
        }
        const d = [r[j + 6], r[j + 7], r[j + 8]];
        const cos = Math.max(0, d[0] * probe.n[0] + d[1] * probe.n[1] + d[2] * probe.n[2]);
        const cw = (2 / RAYS) * cos * r[j + 9];
        const cls = Math.round(r[j + 10]);
        const Le = Y([r[j + 11], r[j + 12], r[j + 13]]);
        const sky = skyAt(d);
        const meshMiss = hits[cursor++] === 0;
        const engineMiss = cls === 5;
        probe.weight += cw;
        probe.total += cw * Le;
        if (meshMiss) probe.truth += cw * sky;
        if (engineMiss) probe.engine += cw * Le;
        acc.weight += cw;
        if (meshMiss) acc.truth += cw * sky;
        if (engineMiss) { acc.engine += cw * Le; acc.engineTable += cw * sky; }
        if (cls === 6) acc.cachedSky += cw * Le;
        if (meshMiss && !engineMiss) acc.lost[CLASS[cls] ?? cls] = (acc.lost[CLASS[cls] ?? cls] ?? 0) + cw * sky;
        if (!meshMiss && engineMiss) acc.leaked += cw * sky;
        if (meshMiss) {
          const at = (j / 14) * F, stop = 1 - b[at];
          agree.expectedBlocked += cw * sky * stop;
          BLOCKER_FIELDS.slice(1).forEach((f, q) => { blocked[f] += cw * sky * b[at + 1 + q]; });
          if (engineMiss) { agree.missBlock += cw * sky * stop; agree.missEnergy += cw * sky; }
          else if (cls === 4) { agree.lostBlock += cw * sky * stop; agree.lostEnergy += cw * sky; }
        }
        const band = BANDS.findIndex(([lo, hi]) => d[1] >= lo && d[1] < hi);
        if (band >= 0) {
          const b = acc.bands[band];
          if (meshMiss) { b.truth += cw * sky; b.truthRays++; }
          if (engineMiss) { b.engine += cw * sky; b.engineRays++; }
        }
      }
    }
  }
  const per = (v) => v / Math.max(1, probes.length);
  const lostTotal = Object.values(acc.lost).reduce((a, b) => a + b, 0);
  const rows = reference.poses[name].rows;
  const refDirect = rows.reduce((a, x) => a + Y(x.sky0), 0) / rows.length;
  // ------------------------------------------------------------ M6: stages at samples
  const grid = (f) => { const list = []; for (let i = 0; i < f.length; i += 9) list.push({ p: [f[i], f[i + 1], f[i + 2]], n: [f[i + 3], f[i + 4], f[i + 5]], E: Y([f[i + 6], f[i + 7], f[i + 8]]) }); return list; };
  const raw = grid(c.raw), far = grid(c.far);
  const near = (list, s, value) => {
    let sum = 0, count = 0;
    for (const q of list) {
      const dx = q.p[0] - s.p[0], dy = q.p[1] - s.p[1], dz = q.p[2] - s.p[2];
      if (dx * dx + dy * dy + dz * dz > 0.09) continue;
      if (q.n[0] * s.n[0] + q.n[1] * s.n[1] + q.n[2] * s.n[2] < 0.9) continue;
      sum += value(q); count++;
    }
    return count ? sum / count : null;
  };
  const cached = cachedEngine.poses[name].samples;
  const valid = cached.map((s, index) => ({ s, index })).filter(({ s }) => s.valid);
  const stage = { n: 0, ref: 0, refDirect: 0, traceTotal: 0, traceTruthDirect: 0, traceEngineDirect: 0, raw: 0, far: 0, D: 0 };
  valid.forEach(({ s, index }, k2) => {
    const now = c.samples[index];
    const row = rows[k2];
    if (!now?.valid || !row || Math.hypot(...now.p.map((v, i) => v - s.p[i])) > 0.02) return;
    const sample = { p: s.p, n: s.n };
    const tt = near(probes, sample, (q) => q.total), td = near(probes, sample, (q) => q.truth), te = near(probes, sample, (q) => q.engine);
    const rr = near(raw, sample, (q) => q.E), ff = near(far, sample, (q) => q.E);
    if (tt === null || rr === null || ff === null) return;
    stage.n++;
    stage.ref += Y(row.refSky); stage.refDirect += Y(row.sky0);
    stage.traceTotal += tt; stage.traceTruthDirect += td; stage.traceEngineDirect += te;
    stage.raw += rr; stage.far += ff; stage.D += Y(now.D);
  });
  const ratio = (v) => +(v / Math.max(1e-12, stage.ref)).toFixed(3);
  summary.poses[name] = {
    probes: probes.length,
    weightPerProbe: +per(acc.weight).toFixed(3),
    M5: {
      truthDirect: +per(acc.truth).toExponential(3), engineDirect: +per(acc.engine).toExponential(3),
      engineDirectAtTableRadiance: +per(acc.engineTable).toExponential(3), engineCachedSky: +per(acc.cachedSky).toExponential(3),
      engineOverTruth: +(acc.engine / Math.max(1e-12, acc.truth)).toFixed(3),
      engineOverTruthSameRadiance: +(acc.engineTable / Math.max(1e-12, acc.truth)).toFixed(3),
      lostShareOfTruth: +(lostTotal / Math.max(1e-12, acc.truth)).toFixed(3),
      leakedShareOfTruth: +(acc.leaked / Math.max(1e-12, acc.truth)).toFixed(3),
      lostByClass: Object.fromEntries(Object.entries(acc.lost).map(([k3, v]) => [k3, +(v / Math.max(1e-12, lostTotal)).toFixed(3)])),
      bands: acc.bands.map((b, i) => ({ dy: BANDS[i], truthShare: +(b.truth / Math.max(1e-12, acc.truth)).toFixed(3),
        engineOverTruth: +(b.engine / Math.max(1e-12, b.truth)).toFixed(3), truthRays: b.truthRays, engineRays: b.engineRays })),
      referenceDirectMean: +refDirect.toExponential(3)
    },
    blockers: {
      // Share of the mesh-visible sky energy the replayed voxels stop (9b.5 B target <= 0.15).
      blockedShareOfTruth: +(agree.expectedBlocked / Math.max(1e-12, acc.truth)).toFixed(3),
      // Replay check: engine worldVoxel-lost rays should be blocked, engine misses not.
      replayBlockOfEngineLost: +(agree.lostBlock / Math.max(1e-12, agree.lostEnergy)).toFixed(3),
      replayBlockOfEngineMiss: +(agree.missBlock / Math.max(1e-12, agree.missEnergy)).toFixed(3),
      // Category shares of the blocked energy (groups: level, type, facing, distance; flags).
      shares: Object.fromEntries(Object.entries(blocked).map(([f, v]) => [f, +(v / Math.max(1e-12, agree.expectedBlocked)).toFixed(3)]))
    },
    M6: { samples: stage.n, refSky: 1, refDirectShare: ratio(stage.refDirect), traceTotal: ratio(stage.traceTotal),
      traceTruthDirect: ratio(stage.traceTruthDirect), traceEngineDirect: ratio(stage.traceEngineDirect),
      rawProbe: ratio(stage.raw), farProbe: ratio(stage.far), finalD: ratio(stage.D) }
  };
  log("pose", { name, ...summary.poses[name] });
}
await writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
log("done", { out });
