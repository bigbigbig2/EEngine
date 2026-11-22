// GI world V4 stage 0: Bistro baseline (docs/design/eengine-gi-world-v4-2026-11.md).
//
//   node validation/labs/gi-visual/bistro-walk.mjs [--configs=gi,gi0] [--port=4191] [--chrome=<exe>]
//
// Per config one cold page load of the Bistro example at 0.75 internal scale + FSR3 and
// fixed exposure 5 (gi = GI on, gi0 = ?gi=0). After the view settles (and, with GI, the
// world reports ready):
//   1 three static poses: 8 s settle, produced frames over 3 s, screenshot, and with GI
//     the world composition (lookup states per level incl. ring collisions, M1 rows:
//     unknown / empty / sources / capacity rejected), the screen ray classes, and the
//     camera-ray voxel vs depth-buffer comparison (sky pixels the voxels block);
//   2 a 10 s real-time walk down the street at 3 m/s with the view swinging +-25 deg:
//     rAF and produced-frame intervals, GI rebuilds and their reasons, long tasks.
// With both configs, the shadow brightness of each pose is compared on the darkest 40 %
// of the GI-off screenshot (same fixed exposure, linear luminance).
// Output .local/audit/gi-world-v4/<UTC>-bistro-walk/summary.json and screenshots.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { freemem } from "node:os";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";
import { decodePng, LINEAR } from "./png.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const CONFIGS = { gi: "", gi0: "&gi=0" };
const configs = option("configs", "gi,gi0").split(",");
for (const name of configs) if (!(name in CONFIGS)) throw new Error(`unknown config ${name}`);
// Tavern front (example default view), down the street, and looking back.
const POSES = {
  front: { position: [9, 2.02, 17], target: [5, 2.02, 3] },
  street: { position: [6.5, 2.0, 8], target: [2, 2.6, -6] },
  back: { position: [5, 2.0, 3], target: [10, 2.6, 17] }
};
const WALK_SECONDS = 10;
const out = resolve(root, ".local/audit/gi-world-v4", `${new Date().toISOString().replaceAll(":", "-")}-bistro-walk`);
await mkdir(out, { recursive: true });
const t0 = Date.now();
const log = (stage, d = {}) => console.log(JSON.stringify({ stage, s: Math.round((Date.now() - t0) / 1000), ...d }));
const resources = () => {
  let vram = 0;
  try { vram = Number(execSync("nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits", { encoding: "utf8" }).trim()); } catch {}
  return { freeMB: Math.round(freemem() / 1048576), vramMB: vram };
};
// docs/VALIDATION.md resource rule: start at >= 4 GB free, keep >= 3 GB, VRAM <= 3.4 GB.
const guard = (where, minFree = 3072) => {
  const r = resources();
  log("resources", { where, ...r });
  if (r.freeMB < minFree || r.vramMB > 3400) throw new Error(`resource guard at ${where}: ${JSON.stringify(r)}`);
  return r;
};
const summary = { startedAt: new Date().toISOString(), configs, poses: POSES, runs: [] };
const save = () => writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 1));

guard("start", 4096);
// One Chrome per config: after a Bistro + GI page, a new tab in the same browser still
// starts below the 3 GB host-memory floor (the GPU process keeps the old allocations).
const openBrowser = () => openLab({ folder: "bistro-texture-compression", profile: "plain", port: Number(option("port", "4191")),
  ...(option("chrome", "") ? { chrome: option("chrome", "") } : {}), headed: true });
let lab = null;
let page = null;
try {
  for (const name of configs) {
    if (lab) {
      await lab.close();
      await new Promise((r) => setTimeout(r, 8000));
      guard(`${name}/start`, 4096);
    }
    lab = await openBrowser();
    page = lab.page;
    page.setDefaultTimeout(0);
    page.on("pageerror", (e) => log("pageerror", { e: String(e).slice(0, 400) }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const url = `${lab.origin}/integrated/bistro-texture-compression/?renderScale=0.75&exposure=fixed&fixedExposure=5${CONFIGS[name]}`;
    log("load", { name, url });
    const loadStart = Date.now();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 180000 });
    for (;;) {
      const st = await page.evaluate(() => {
        const r = window.bistroDemo?.report?.() ?? null;
        const s = window.rendererDevTools?.status?.() ?? null;
        let renderer = null;
        try { renderer = window.rendererDevTools?.inspectRenderer?.() ?? null; } catch {}
        const gi = renderer?.globalIlluminationEvidence?.() ?? null;
        return { failure: r?.failure ?? null, ready: !!s?.ready, settled: r?.load?.fullGeometrySettled === true,
          full: r?.load?.fullQualityMs ?? null, giEnabled: renderer?.globalIlluminationSettings?.enabled ?? null,
          giReady: gi?.worldReady ?? null };
      });
      if (st.failure) throw new Error(`${name}: ${JSON.stringify(st.failure).slice(0, 400)}`);
      if (st.ready && st.settled && st.full !== null && (st.giEnabled === false || st.giReady === true)) break;
      if (Date.now() - loadStart > 360000) throw new Error(`${name}: not ready ${JSON.stringify(st)}`);
      await page.waitForTimeout(2000);
    }
    const loadMs = Date.now() - loadStart;
    log("ready", { name, loadMs });
    guard(`${name}/ready`);
    await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport, #viewport * { visibility: visible !important; }" });
    const gi = name === "gi";
    if (gi) {
      const fs = (file) => `/@fs/${root.replaceAll("\\", "/")}/validation/labs/gi-visual/${file}`;
      await page.evaluate(async (u) => (await import(u)).install(), fs("page.mjs"));
      await page.evaluate(async (u) => { window.giSkyAudit = (await import(u)).installSkyAudit(); }, fs("sky-audit.mjs"));
    }
    const setup = await page.evaluate(() => {
      const r = window.rendererDevTools.inspectRenderer();
      return { fsr3: r.fsr3_enabled, scale: r.internal_resolution_scale, gi: r.globalIlluminationSettings, resolution: r.resolutionEvidence() };
    });
    const run = { name, url, loadMs, setup, poses: {}, walk: null };
    for (const [pose, view] of Object.entries(POSES)) {
      await page.evaluate(({ p, t }) => window.rendererDevTools.setCamera(p, t, true), { p: view.position, t: view.target });
      await page.waitForTimeout(8000);
      const f0 = await page.evaluate(() => window.rendererDevTools.status().frame);
      await page.waitForTimeout(3000);
      const f1 = await page.evaluate(() => window.rendererDevTools.status().frame);
      const shot = resolve(out, `${name}-${pose}.png`);
      await page.screenshot({ path: shot, timeout: 60000 });
      const entry = { producedFps: +((f1 - f0) / 3).toFixed(1), shot };
      if (gi) {
        entry.world = await page.evaluate(() => window.giVisual.worldAudit());
        entry.rays = await page.evaluate(() => window.giVisual.rays());
        // Camera rays through the voxel world vs the depth buffer: sky pixels the voxels block.
        const mesh = await page.evaluate(() => window.giSkyAudit.meshCompare({ stride: 32 }));
        delete mesh.rays;
        entry.meshCompare = mesh;
      }
      run.poses[pose] = entry;
      const classes = entry.rays ? Object.fromEntries(Object.entries(entry.rays.classes).map(([k, v]) => [k, +v.fraction.toFixed(3)])) : null;
      log("pose", { name, pose, fps: entry.producedFps, slotDemand: entry.world?.slotDemand, slotRejected: entry.world?.slotRejected, classes,
        meshSkyRays: entry.meshCompare?.meshSkyRays, falseBlock: entry.meshCompare?.falseBlockFraction, falseBlockByLevel: entry.meshCompare?.falseBlockByLevel });
      await save();
    }
    guard(`${name}/poses`);
    run.walk = await page.evaluate(async (seconds) => {
      const dt = window.rendererDevTools;
      const r = dt.inspectRenderer();
      const before = r.globalIlluminationEvidence?.()?.prepare ?? null;
      const longTasks = [];
      const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push(Math.round(e.duration)); });
      try { observer.observe({ type: "longtask", buffered: false }); } catch {}
      const raf = [], produced = [];
      let lastFrame = dt.status().frame, lastProducedAt = performance.now();
      const start = performance.now();
      await new Promise((done) => {
        const step = (now) => {
          const t = (now - start) / 1000;
          if (t > seconds) return done();
          const s = t * 3;
          const p = [9 - 0.274 * s, 2.02, 17 - 0.962 * s];
          const yaw = Math.atan2(-0.962, -0.274) + (25 * Math.PI / 180) * Math.sin((2 * Math.PI * t) / 4);
          dt.setCamera(p, [p[0] + Math.cos(yaw), 2.02, p[2] + Math.sin(yaw)], false);
          raf.push(now);
          const frame = dt.status().frame;
          if (frame !== lastFrame) { produced.push(now - lastProducedAt); lastProducedAt = now; lastFrame = frame; }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
      observer.disconnect();
      const after = r.globalIlluminationEvidence?.()?.prepare ?? null;
      const intervals = raf.slice(1).map((v, i) => v - raf[i]);
      const pct = (a, q) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.ceil(a.length * q) - 1)] : null);
      return { seconds, producedFps: produced.length / seconds,
        rafP50: pct(intervals, 0.5), rafMax: Math.max(...intervals), rafOver50ms: intervals.filter((v) => v > 50).length,
        producedP95: pct(produced, 0.95), producedOver100ms: produced.filter((v) => v > 100).length,
        longTasks: longTasks.length, longTaskMax: longTasks.length ? Math.max(...longTasks) : 0,
        giRebuilds: before && after ? after.rebuilds - before.rebuilds : null,
        giReasons: before && after ? Object.fromEntries(Object.keys(after.reasons).map((k) => [k, after.reasons[k] - before.reasons[k]])) : null,
        giLastRebuildMs: after?.lastRebuildMs ?? null, giMaxRebuildMs: after?.maxRebuildMs ?? null };
    }, WALK_SECONDS);
    run.walk.resourcesAfter = guard(`${name}/walk`);
    log("walk", { name, ...run.walk });
    summary.runs.push(run);
    await save();
  }
  // Shadow brightness: darkest 40 % of the GI-off frame (same fixed exposure).
  const on = summary.runs.find((r) => r.name === "gi"), off = summary.runs.find((r) => r.name === "gi0");
  if (on && off) {
    summary.shadow = {};
    for (const pose of Object.keys(POSES)) {
      const lum = async (file) => {
        const { rgb } = decodePng(await readFile(file));
        const out = new Float64Array(rgb.length / 3);
        for (let i = 0; i < out.length; i++) out[i] = 0.2126 * LINEAR[rgb[i * 3]] + 0.7152 * LINEAR[rgb[i * 3 + 1]] + 0.0722 * LINEAR[rgb[i * 3 + 2]];
        return out;
      };
      const a = await lum(on.poses[pose].shot), b = await lum(off.poses[pose].shot);
      const threshold = [...b].sort((x, y) => x - y)[Math.floor(b.length * 0.4)];
      let sa = 0, sb = 0, n = 0;
      for (let i = 0; i < b.length; i++) if (b[i] <= threshold) { sa += a[i]; sb += b[i]; n++; }
      summary.shadow[pose] = { giOn: +(sa / n).toPrecision(4), giOff: +(sb / n).toPrecision(4), ratio: +(sa / Math.max(sb, 1e-12)).toFixed(3) };
    }
    log("shadow", summary.shadow);
  }
  log("done", { out });
} catch (error) {
  log("error", { error: String(error?.stack ?? error).slice(0, 1500) });
  summary.error = String(error?.stack ?? error);
  process.exitCode = 1;
} finally {
  await save();
  try { await lab?.close(); } catch {}
}
