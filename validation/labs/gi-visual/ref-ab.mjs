// GI world V4 root-cause experiments: engine D at the cached reference sample pixels,
// scored against the cached CPU reference without re-running the path tracer.
//
//   node validation/labs/gi-visual/ref-ab.mjs --label=<variant> [--reference=.local/audit/sponza-ref-v4-feedback]
//
// One cold load of the Sponza example (closure settings). Per pose (arcade, atrium,
// gallery) engine D all / sun only / sky only after 96 + 304 frames at the pixels of the
// reference's engine.json, aligned to its rows (valid samples in order; a sample whose
// world position moved more than 2 cm is dropped). Scores: ratio all / sun / sky, and the
// least-squares split of engine sky on (direct sky, bounced sky) and engine sun on
// (one-bounce sun, multi-bounce sun) of the reference paths. Also the ray classes of the
// probes on the arcade floor (M4). Output .local/audit/gi-world-v4/<UTC>-ref-ab-<label>/.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4195"));
const label = option("label", "base");
const refDir = resolve(root, option("reference", ".local/audit/sponza-ref-v4-feedback"));
const out = resolve(root, ".local/audit/gi-world-v4", new Date().toISOString().replaceAll(":", "-") + "-ref-ab-" + label);
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...data }));
const POSES = {
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  gallery: { position: [6, 5.4, 3.6], target: [-8, 4.8, 3.6] }
};
const REF = { settle: 96, step: 304 };
const cachedEngine = JSON.parse(await readFile(resolve(refDir, "engine.json"), "utf8"));
const reference = JSON.parse(await readFile(resolve(refDir, "reference.json"), "utf8"));
const Y = (v) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
function lsq(X, y) {
  const n = X[0].length, A = Array.from({ length: n }, () => Array(n).fill(0)), b = Array(n).fill(0);
  for (let i = 0; i < y.length; i++) for (let a = 0; a < n; a++) { b[a] += X[i][a] * y[i]; for (let c = 0; c < n; c++) A[a][c] += X[i][a] * X[i][c]; }
  for (let i = 0; i < n; i++) {
    let p = i; for (let j = i + 1; j < n; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let j = 0; j < n; j++) { if (j === i) continue; const f = A[j][i] / A[i][i]; for (let c = 0; c < n; c++) A[j][c] -= f * A[i][c]; b[j] -= f * b[i]; }
  }
  return b.map((v, i) => +(v / A[i][i]).toFixed(3));
}
const summary = { label, reference: refDir, poses: {} };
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
  log("ready", { ms: Date.now() - loadStarted, gi: installed.gi });

  const lighting0 = await gv("lighting");
  const restore = { sky: lighting0.skyLuminanceScale, solar: lighting0.solarEnabled };
  for (const [name, pose] of Object.entries(POSES)) {
    const cached = cachedEngine.poses[name].samples;
    const pixels = cached.map((s) => [s.px, s.py]);
    const result = {};
    for (const [mode, setting] of [["all", null], ["sun", { sky: 0 }], ["sky", { solar: false }]]) {
      await gv("setLighting", restore);
      if (setting) await gv("setLighting", setting);
      await gv("pose", pose.position, pose.target, true);
      await gv("settle", { frames: REF.settle });
      await gv("step", REF.step);
      result[mode] = (await page.evaluate((list) => window.giRef.samples({ pixels: list }), pixels)).samples;
      if (mode === "all" && name === "arcade") {
        // M4: probes on the arcade floor (normal up) and on its walls, ray classes.
        const floor = await page.evaluate((box) => window.giRef.probeLeak({ box, minDownNormal: 0.9 }), [[-12, -0.6, -1], [12, 0.6, 8]]);
        const upper = await page.evaluate((box) => window.giRef.probeLeak({ box, minDownNormal: 0.9 }), [[-12, 0.6, -1], [12, 6, 8]]);
        summary.arcadeProbes = { floor, upper };
      }
    }
    await gv("setLighting", restore);
    const rows = reference.poses[name].rows;
    const valid = cached.map((s, index) => ({ s, index })).filter(({ s }) => s.valid);
    const aligned = [];
    valid.forEach(({ s, index }, k) => {
      const now = result.all[index];
      if (!now?.valid || !rows[k]) return;
      if (Math.hypot(...now.p.map((c, i) => c - s.p[i])) > 0.02) return;
      const sun = result.sun[index]?.valid ? result.sun[index].D : [0, 0, 0];
      const sky = result.sky[index]?.valid ? result.sky[index].D : [0, 0, 0];
      aligned.push({ row: rows[k], all: now.D, sun, sky });
    });
    const groups = { all: aligned };
    for (const a of aligned) (groups[a.row.kind] ??= []).push(a);
    const scores = {};
    for (const [key, list] of Object.entries(groups)) {
      const mean = (f) => list.reduce((sum, a) => sum + Y(f(a)), 0) / Math.max(1, list.length);
      scores[key] = {
        n: list.length,
        all: +(mean((a) => a.all) / mean((a) => a.row.ref)).toFixed(3),
        sun: +(mean((a) => a.sun) / mean((a) => a.row.refSun)).toFixed(3),
        sky: +(mean((a) => a.sky) / mean((a) => a.row.refSky)).toFixed(3),
        rb: +(list.reduce((s, a) => s + a.all[0], 0) / Math.max(1e-12, list.reduce((s, a) => s + a.all[2], 0))).toFixed(2),
        refRb: +(list.reduce((s, a) => s + a.row.ref[0], 0) / Math.max(1e-12, list.reduce((s, a) => s + a.row.ref[2], 0))).toFixed(2)
      };
    }
    const skySplit = lsq(aligned.map((a) => [Y(a.row.sky0), Y(a.row.sky1) + Y(a.row.skyMulti)]), aligned.map((a) => Y(a.sky)));
    const sunSplit = lsq(aligned.map((a) => [Y(a.row.sun1), Y(a.row.sunMulti)]), aligned.map((a) => Y(a.sun)));
    summary.poses[name] = { aligned: aligned.length, rows: rows.length, scores, skySplit: { direct: skySplit[0], bounced: skySplit[1] },
      sunSplit: { oneBounce: sunSplit[0], multi: sunSplit[1] } };
    log("pose", { name, aligned: aligned.length, rows: rows.length, ...scores.all, kinds: Object.fromEntries(Object.entries(scores).filter(([k]) => k !== "all")),
      skySplit: summary.poses[name].skySplit, sunSplit: summary.poses[name].sunSplit });
  }
  if (summary.arcadeProbes) {
    const brief = (g) => ({ probes: g.probes, rays: g.rays, classes: Object.fromEntries(Object.entries(g.classes).map(([k, v]) => [k, { share: +(v.count / Math.max(1, g.rays)).toFixed(3), energyShare: v.energyShare ?? null }])) });
    log("arcade-probes", { floor: brief(summary.arcadeProbes.floor.any), upper: brief(summary.arcadeProbes.upper.any) });
  }
  await writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
  log("done", { out });
} finally {
  await lab?.close?.();
}
