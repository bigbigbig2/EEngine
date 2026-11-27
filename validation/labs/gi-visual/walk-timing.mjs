// GI world V4 acceptance diagnostic: where the GPU time goes while walking Sponza.
//
//   node validation/labs/gi-visual/walk-timing.mjs [--frames=128] [--dt=0.0333] [--walks=arcade,atrium] [--realtime] [--gi-off]
//
// One cold load of the Sponza example (same page and settings as closure.mjs), settle at
// each walk's start pose, then GPU timestamps of stepped frames along the closure walk
// path (no warm-up, so bricks entering the clipmap are built inside the window). Prints
// the frame command span, CPU step time and the scopes with the largest p95 / max.
// --gi-off repeats the stepped walks with GI off (GPU command span, not vsync-capped).
// Output .local/audit/gi-world-v4/<UTC>-walk-timing/summary.json.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { openLab } from "../host/lab-host.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const port = Number(option("port", "4196"));
const frames = Number(option("frames", "128"));
const dt = Number(option("dt", String(1 / 30)));
const walks = option("walks", "arcade,atrium").split(",");
const out = resolve(root, ".local/audit/gi-world-v4", new Date().toISOString().replaceAll(":", "-") + "-walk-timing");
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...data }));
const catalog = await readFile(resolve(root, "engine/src/devtools/NativeScopeCatalog.ts"), "utf8");
const scopeName = Object.fromEntries([
  ...[...catalog.matchAll(/id:\s*(\d+),[\s\S]{0,160}?name:\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]),
  ...[...catalog.matchAll(/\[(\d+),\s*"([^"]+)"\]/g)].map((m) => [m[1], m[2]])
]);
const stats = (values) => {
  const v = [...values].sort((a, b) => a - b);
  return { p50: v[Math.floor(v.length / 2)], p95: v[Math.min(v.length - 1, Math.floor(v.length * 0.95))], max: v.at(-1) };
};
const summary = { frames, dt, walks: {} };
const calibration = args.includes("--b0-calibration");
const offOnly = args.includes("--b0-off-only");
const noCards = args.includes("--b0-no-cards-diagnostic");
const b1Pairs = args.includes("--b1-pairs");
if (offOnly && (!calibration || args.includes("--realtime"))) {
  throw new Error("--b0-off-only requires --b0-calibration and cannot run a GI-on realtime walk");
}
if (noCards && (!calibration || offOnly)) {
  throw new Error("--b0-no-cards-diagnostic requires GI-on calibration; it is not a production measurement");
}
let lab;
try {
  // ------------------------------------------------------------ load (the only one)
  lab = await openLab({ folder: "sponza", port, chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"), headed: args.includes("--headed"),
    ...(noCards ? { profile: "gi-b0-no-cards", host: "off" } : {}) });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  if (calibration) {
    const identityFiles = [
      ".local/assets/sponza/release.json",
      "engine/src/shaders/gi/gi_screen.ts",
      "engine/src/shaders/gi/gi_trace.ts",
      "engine/src/shaders/native/native_surface.ts",
      "engine/src/render/gi/GiCardCapture.ts",
      "validation/labs/host/lab-host.mjs",
      "validation/labs/gi-visual/walk-timing.mjs",
      "validation/labs/gi-visual/closure-page.mjs"
    ];
    summary.identity = {
      head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      source: Object.fromEntries(await Promise.all(identityFiles.map(async (file) => [file,
        createHash("sha256").update(await readFile(resolve(root, file))).digest("hex")]))),
      browser: lab.chromeVersion,
      variant: noCards ? "diagnostic-no-card-draws" : offOnly ? "production-gi-off" : "production",
      input: { width: 1920, height: 1080, renderScale: 1 }
    };
  }
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") {
      pageErrors.push(message.text().slice(0, 2000));
      log("console-error", { text: message.text().slice(0, 600) });
    }
  });
  // --trace-stats: GI screen pipelines count world trace steps (diagnostics; GiScreen.ts
  // reads the global when it builds pipelines). Timings of such a run carry the counters.
  if (args.includes("--trace-stats")) {
    await page.addInitScript(() => { globalThis.__EENGINE_GI_TRACE_STATS__ = true; });
  }
  await page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1${offOnly ? "&gi=0" : ""}`, { waitUntil: "domcontentloaded", timeout: 180000 });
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
  if (installed.gi?.enabled !== !offOnly) throw new Error(`example GI is ${installed.gi?.enabled}, expected ${!offOnly}`);
  if (calibration) summary.giSettings = installed.gi;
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
  summary.firstKnown = await gv("settle", { frames: 90, needGi: !offOnly });
  if (calibration) {
    summary.onDiffuse = await gv("d");
    if (!offOnly && !(summary.firstKnown?.known && summary.onDiffuse?.supportedFraction > 0 && summary.onDiffuse?.meanLuminance > 0)) {
      summary.onQualificationFailure = {
        reason: "no-qualified-diffuse-product",
        settle: summary.firstKnown,
        diffuse: summary.onDiffuse,
      };
    }
    if (offOnly && summary.onDiffuse !== null) throw new Error("GI-off unexpectedly retained a diffuse producer");
    summary.device = await page.evaluate(() => {
      const device = window.rendererDevTools.inspectRenderer().device;
      return { features: [...device.features], storageBuffers: device.limits.maxStorageBuffersPerShaderStage,
        userAgent: navigator.userAgent, dpr: devicePixelRatio };
    });
  }
  summary.source = await gv("sourceAudit");
  log("source", summary.source);

  for (const name of b1Pairs ? [] : walks) {
    await closure("walkPose", name);
    await gv("settle", { frames: 90, needGi: !offOnly });
    const t = await closure("walkTiming", name, frames, dt);
    if (args.includes("--trace-stats")) {
      const traceStats = await closure("traceStats");
      summary.traceStats = { ...(summary.traceStats ?? {}), [name]: traceStats };
      const { stepHistogram, sampleHistogram, ...brief } = traceStats ?? {};
      log("trace-stats", { name, ...brief });
    }
    const top = Object.entries(t.scopes).map(([id, v]) => ({ id, name: scopeName[id] ?? id, ...v }))
      .sort((a, b) => b.p95 - a.p95).slice(0, 18);
    const gi = Object.entries(t.scopes).filter(([id]) => /^GI/.test(scopeName[id] ?? "")).reduce((sum, [, v]) => sum + v.p50, 0);
    const unscoped = t.commandMs.map((value, i) => value - t.unionMs[i]);
    const spikes = t.spikes.map((spike) => ({ ...spike, unscopedMs: +(spike.commandMs - spike.unionMs).toFixed(2),
      above: spike.above.map((entry) => `${scopeName[entry.id] ?? entry.id} +${entry.ms}`) }));
    summary.walks[name] = { command: stats(t.commandMs), union: stats(t.unionMs), unscoped: stats(unscoped), cpu: stats(t.cpuMs),
      giP50Sum: gi, top, spikes, batches: t.batches, commandMs: t.commandMs, unionMs: t.unionMs, cpuMs: t.cpuMs,
      // Every timed scope (not only the top 18), so cheap passes can be compared between runs.
      scopes: Object.fromEntries(Object.entries(t.scopes).map(([id, v]) => [id, { name: scopeName[id] ?? id, ...v }])) };
    log("walk", { name, command: stats(t.commandMs), union: stats(t.unionMs), unscoped: stats(unscoped), giP50Sum: +gi.toFixed(3),
      top: top.slice(0, 8).map((s) => `${s.name} ${s.p50.toFixed(2)}/${s.p95.toFixed(2)}/${s.max.toFixed(2)}`),
      spikes: spikes.slice(0, 10) });
  }
  // GPU frame time of the same stepped walks with GI off on the same page: the
  // real-time ratio below is capped by vsync once GI off reaches the refresh rate,
  // the GPU command span is not.
  // --b1-pairs: B1 acceptance pairing. Serial off/on/on/off repeats of the same stepped walks on
  // one page; every run keeps per-frame command span, per-scope times, renderer frame index and
  // the GI state of each walk step (World snapshot read by the View, epoch, coverage samples).
  // Frames are paired offline by walk step (same pose), never by percentile subtraction.
  if (b1Pairs) {
    summary.b1Sequence = [];
    const order = option("order", "off,on,on,off").split(",");
    const coverageEvery = Number(option("coverage-every", "8"));
    for (const [run, mode] of order.entries()) {
      const gi = mode === "on";
      await gv("setGi", gi);
      for (const name of walks) {
        await closure("walkPose", name);
        const settle = await gv("settle", { frames: 90, needGi: gi });
        const t = await closure("walkTiming", name, frames, dt, 240000, { coverageEvery: gi ? coverageEvery : 0 });
        summary.b1Sequence.push({ run, gi, walk: name, settle, steps: t.steps, frames: t.frames, commandMs: t.commandMs,
          unionMs: t.unionMs, cpuMs: t.cpuMs, frameIndex: t.frameIndex, giSteps: t.giSteps,
          perFrame: Object.fromEntries(Object.entries(t.perFrame).map(([id, v]) => [id, { name: scopeName[id] ?? id, ms: v }])) });
        log("b1-run", { run, gi, name, settleKnown: settle?.known, command: stats(t.commandMs),
          snapshotFrames: t.giSteps.filter((s) => s.snapshot).length, epochs: [...new Set(t.giSteps.map((s) => s.epoch))].length });
      }
    }
    await gv("setGi", true);
  }
  if (!offOnly && !b1Pairs && args.includes("--gi-off")) {
    summary.giOff = {};
    await gv("setGi", false);
    for (const name of walks) {
      await closure("walkPose", name);
      await gv("settle", { frames: 90, needGi: false });
      const t = await closure("walkTiming", name, frames, dt);
      summary.giOff[name] = { command: stats(t.commandMs), commandMs: t.commandMs };
      const on = summary.walks[name].command;
      if (calibration) {
        const matching = summary.walks[name].commandMs;
        if (matching.length !== t.commandMs.length || matching.length !== frames ||
            matching.some((value, index) => !Number.isFinite(value) || !Number.isFinite(t.commandMs[index]))) {
          throw new Error(`Cannot pair baseline timing series for ${name}`);
        }
        summary.giOff[name].pairedDelta = stats(matching.map((value, index) => value - t.commandMs[index]));
      }
      log("gi-off", { name, command: stats(t.commandMs),
        offOverOnP50: +(stats(t.commandMs).p50 / on.p50).toFixed(3), offOverOnP95: +(stats(t.commandMs).p95 / on.p95).toFixed(3) });
    }
    await gv("setGi", true);
  }
  // Real-time walks (closure rule: one render per rAF, pose from wall time), GI on then
  // GI off on the same page: the design's walking target is >= 85 % of GI off.
  if (args.includes("--realtime")) {
    summary.realtime = {};
    for (const gi of [true, false]) {
      await gv("setGi", gi);
      for (const name of walks) {
        await closure("walkPose", name);
        await gv("settle", { frames: 90, needGi: gi });
        const walk = await closure("walk", name, 10);
        (summary.realtime[gi ? "on" : "off"] ??= {})[name] = walk;
        log("realtime", { gi, name, fps: +walk.producedFps.toFixed(1), long: walk.longFrames, p95: walk.frameMs.p95 });
      }
    }
    await gv("setGi", true);
    for (const name of walks) {
      const ratio = summary.realtime.on[name].producedFps / summary.realtime.off[name].producedFps;
      log("realtime-ratio", { name, onOverOff: +ratio.toFixed(3) });
    }
  }
  if (calibration && pageErrors.length) {
    throw new Error(`B0 baseline page failed: ${pageErrors.slice(0, 3).join("; ")}`);
  }
  await writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));
  log("done", { out });
  if (summary.onQualificationFailure) process.exitCode = 1;
} finally {
  await lab?.close?.();
}
