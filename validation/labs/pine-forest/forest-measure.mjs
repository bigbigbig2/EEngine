// Pine Forest measurement (review 10.21): 2.07M placements, 881,649 authored roots.
//   node validation/labs/pine-forest/forest-measure.mjs <new output dir>
// Headed Chrome (real rAF). For each fixed viewpoint: wait for view-settled
// (bounded), then a frame-interval probe, View geometry work/overflow counters,
// a GPU span capture and a screenshot. Then a 6 s mouse-drag orbit for motion.
// SSE, membership and effects are the example's defaults; nothing is overridden.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const output = resolve(process.argv[2] ?? "");
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await mkdir(output, { recursive: true });
const VIEWS = (process.env.FOREST_VIEWS ?? "dense-forest,terrain-far,lod-transition,trunk-near").split(",");
const SETTLE_MS = Number(process.env.FOREST_SETTLE_MS ?? 120000);
const PROBE_MS = Number(process.env.FOREST_PROBE_MS ?? 6000);
const { createServer } = createRequire(resolve("examples/package.json"))("vite");
const { chromium } = createRequire(resolve("validation/package.json"))("playwright-core");
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);
const quantile = (values, q) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 100) / 100 : null;
};
const result = { views: {}, errors: [] };
let server, browser, page;

async function report() {
  return page.evaluate(() => {
    const r = window.__pineForest.report();
    const header = r.streaming?.workStatus?.header ?? null;
    return {
      failure: r.failure,
      frame: r.frame,
      phase: r.refinement?.phase,
      placements: r.placements,
      attachedPlacements: r.attachedPlacements,
      sse: r.sse,
      errors: r.errors,
      header,
      overflow: r.streaming?.packetOverflow ?? null,
      residentPages: (r.streaming?.products ?? []).reduce((a, p) => a + (p.residentPages ?? 0), 0),
      residentMiB: Math.round((r.streaming?.products ?? []).reduce((a, p) => a + (p.residentBytes ?? 0), 0) / 1048576),
      evicted: (r.streaming?.products ?? []).reduce((a, p) => a + (p.evictedPages ?? 0), 0),
      pending: r.streaming?.scheduler?.pending ?? null,
      geometryMiB: r.geometry ? Math.round((r.geometry.allocatedBytes ?? r.geometry.totalBytes ?? 0) / 1048576) : null,
    };
  });
}

async function probe(ms) {
  await page.evaluate(() => {
    const probe = (window.__forestProbe = { frames: [], rafs: [], active: true });
    probe.stop = window.__pineForest.observeFrames(() => probe.active && probe.frames.push(performance.now()));
    const tick = (now) => {
      if (!probe.active) return;
      probe.rafs.push(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const before = await report();
  await page.waitForTimeout(ms);
  const raw = await page.evaluate(() => {
    const probe = window.__forestProbe;
    probe.active = false;
    probe.stop();
    return { frames: probe.frames, rafs: probe.rafs };
  });
  const after = await report();
  const intervals = raw.frames.slice(1).map((t, i) => t - raw.frames[i]);
  const rafs = raw.rafs.slice(1).map((t, i) => t - raw.rafs[i]);
  return {
    frames: raw.frames.length,
    fps: Math.round((raw.frames.length / (ms / 1000)) * 10) / 10,
    frameIntervalMs: { p50: quantile(intervals, 0.5), p90: quantile(intervals, 0.9), p99: quantile(intervals, 0.99), max: quantile(intervals, 1) },
    over33: intervals.filter((v) => v > 33.4).length,
    rafIntervalP50: quantile(rafs, 0.5),
    header: after.header,
    overflowFrames: (after.overflow?.frames ?? 0) - (before.overflow?.frames ?? 0),
    traversalDropped: (after.overflow?.traversalDropped ?? 0) - (before.overflow?.traversalDropped ?? 0),
    packetDropped: (after.overflow?.droppedTriangles ?? 0) - (before.overflow?.droppedTriangles ?? 0),
    peakWave: after.overflow?.peakWave ?? null,
    evicted: after.evicted - before.evicted,
    residentMiB: after.residentMiB,
    pending: after.pending,
  };
}

async function gpuSpan() {
  try {
    const capture = await page.evaluate(() => window.__pineForest.capturePerformance(60, "span"));
    const rows = (capture?.rows ?? []).slice(0, 14).map((row) => ({ owner: row.owner, mean: row.mean, p95: row.p95 }));
    return { gpu: capture?.gpu ?? capture?.gpuSpan ?? null, cpu: (capture?.cpu ?? []).slice(0, 6), rows };
  } catch (error) {
    return { error: String(error) };
  }
}

async function settle(label, limit) {
  const start = Date.now();
  let consecutive = 0;
  while (Date.now() - start < limit) {
    const r = await report();
    if (r.failure) throw new Error(`${label}: ${r.failure.split("\n")[0]}`);
    consecutive = r.phase === "view-settled" ? consecutive + 1 : 0;
    if (consecutive >= 3) return { settled: true, seconds: (Date.now() - start) / 1000 };
    await page.waitForTimeout(1000);
  }
  return { settled: false, seconds: (Date.now() - start) / 1000 };
}

try {
  server = await createServer({
    configFile: resolve("examples/integrated/pine-forest/vite.config.ts"),
    server: { open: false, port: 0, strictPort: false, hmr: false },
  });
  await server.listen();
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: false,
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-features=CalculateNativeWinOcclusion"],
  });
  page = browser.page;
  page.setDefaultTimeout(300000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.on("pageerror", (error) => result.errors.push(String(error).slice(0, 600)));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text().slice(0, 600));
  });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/integrated/pine-forest/index.html`;
  const loadStart = Date.now();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const r = window.__pineForest?.report();
    return r?.ready || r?.failure;
  }, null, { timeout: 300000, polling: 1000 });
  result.firstFrameSeconds = (Date.now() - loadStart) / 1000;
  result.load = await report();
  log("ready", result.firstFrameSeconds, "s", JSON.stringify({ placements: result.load.placements, attached: result.load.attachedPlacements, failure: result.load.failure }));
  for (const view of VIEWS) {
    await page.evaluate((id) => window.__pineForest.viewpoint(id), view);
    const settled = await settle(view, SETTLE_MS);
    const frames = await probe(PROBE_MS);
    const gpu = await gpuSpan();
    await page.screenshot({ path: join(output, `${view}.png`) });
    result.views[view] = { settled, ...frames, gpu };
    log(view, JSON.stringify({ settled, fps: frames.fps, p50: frames.frameIntervalMs.p50, p90: frames.frameIntervalMs.p90, drops: [frames.traversalDropped, frames.packetDropped], peakWave: frames.peakWave, clusters: frames.header?.selectedClusters, tris: frames.header?.emittedTriangles, status: frames.header?.status }));
    await writeFile(join(output, "summary.json"), JSON.stringify(result, null, 1));
  }
  // Motion: drag-orbit around the dense-forest target for PROBE_MS.
  await page.evaluate(() => window.__pineForest.viewpoint("dense-forest"));
  await settle("motion start", SETTLE_MS);
  await page.mouse.move(960, 540);
  await page.mouse.down();
  const motion = probe(PROBE_MS);
  const steps = Math.round(PROBE_MS / 16);
  for (let i = 0; i < steps; i++) {
    const t = i / steps;
    await page.mouse.move(960 + Math.sin(t * Math.PI * 2) * 600, 540 + Math.sin(t * Math.PI * 4) * 80);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  result.motion = await motion;
  log("orbit", JSON.stringify({ fps: result.motion.fps, p50: result.motion.frameIntervalMs.p50, p90: result.motion.frameIntervalMs.p90, over33: result.motion.over33, drops: [result.motion.traversalDropped, result.motion.packetDropped], evicted: result.motion.evicted }));
  result.final = await report();
  result.status = result.errors.length ? "errors" : "passed";
} catch (error) {
  result.status = "failed";
  result.error = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    result.lastReport = await report().catch(() => null);
    await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "summary.json"), JSON.stringify(result, null, 1));
  await page?.evaluate(() => window.__pineForest?.close()).catch(() => {});
  await browser?.close();
  if (server) {
    const closing = server.close();
    server.httpServer.closeAllConnections();
    await closing;
  }
}
console.log(JSON.stringify({ status: result.status, output, error: result.error?.split("\n")[0] }));
