// Concentrated, serial, same-scene cost experiment. Results do not automatically
// grant a low-overhead, GPU elapsed-frame, visual or cross-device qualification.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { MODE_ORDERS, distribution, pairedDeltas } from "./cost-statistics.mjs";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const option = (key, fallback) => args.includes(`--${key}`) ? args[args.indexOf(`--${key}`) + 1] : fallback;
const scene = option("scene", "dungeon");
assert.ok(["bistro", "dungeon"].includes(scene));
const frames = Number(option("frames", "128"));
const rounds = Number(option("rounds", "4"));
const warmup = Number(option("warmup", "120"));
// The default negotiated JSON ceiling admits 128 conservative worst-case frames,
// not 256. Repeat bounded windows instead of weakening the Runtime reservation.
assert.ok(Number.isSafeInteger(frames) && frames >= 128 && frames <= 160);
assert.ok(Number.isSafeInteger(rounds) && rounds >= 4 && rounds <= 16 && rounds % 4 === 0);
assert.ok(Number.isSafeInteger(warmup) && warmup >= 90 && warmup <= 180);
const out = resolve(root, option("out", `.local/validation/devtools-cost-${scene}`));
const example = `examples/integrated/${scene === "bistro" ? "bistro" : "dungeon-warkarma"}-texture-compression`;
const origin = option("origin", scene === "bistro" ? "http://127.0.0.1:5174" : "http://127.0.0.1:5176");
await mkdir(out, { recursive: true });
const fingerprint = {};
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "OEngine/src", example, "examples/shared/devtools-host.ts", "validation/labs/devtools-integration"], { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/);
for (const path of files) if (/\.(ts|wgsl|mjs|html|css|json)$/.test(path)) {
  fingerprint[path] = createHash("sha256").update(await readFile(resolve(root, path))).digest("hex");
}
const report = {
  scene, frames, rounds, warmup, startedAt: new Date().toISOString(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirty: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim() !== "",
  accepted: false, formalPerformanceQualified: false,
  windows: [], errors: [], pairs: [],
  limitations: [
    "One actual adapter, no cross-device qualification. No performance pass threshold is invented.",
    "CPU is synchronous example draw duration; submitted interval is not presentation time or GPU elapsed-frame time.",
    "Four modes use their declared daily/work profiles; differences are whole-mode observations, not isolated query/UI attribution.",
    "No allocation sampling/GC tracing in timing windows. CDP Performance, host counters and 100ms polling still have observer cost.",
    "Thermal/clock endpoint checks cannot prove continuous stability, identical GPU background load or VSM settled work.",
    "OS/native/GPU memory peaks, exact map count and Off GPU timing remain unavailable. Resource accounting is not physical VRAM."
  ]
};
const sensor = () => {
  try {
    const rows = execFileSync("nvidia-smi", ["--query-gpu=name,driver_version,uuid,temperature.gpu,clocks.gr,clocks.mem,power.draw", "--format=csv,noheader,nounits"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/);
    // Do not guess which sensor belongs to the browser on a multi-adapter host.
    if (rows.length !== 1) return null;
    const [name, driver, uuid, temperature, graphicsClock, memoryClock, power] = rows[0].split(",").map((v) => v.trim());
    const result = { name, driver, uuid, temperature: Number(temperature), graphicsClock: Number(graphicsClock), memoryClock: Number(memoryClock), power: Number(power) };
    return [result.temperature, result.graphicsClock, result.memoryClock, result.power].every(Number.isFinite) ? result : null;
  } catch { return null; }
};
const conditions = (snapshot) => {
  const state = snapshot.renderState;
  return {
    asset: snapshot.asset.sha256,
    resolution: state.resolution, camera: state.camera, view: state.view,
    vsm: state.vsm, vsmSettings: state.vsmSettings,
    ao: state.gtao, aoSettings: state.ambientOcclusionSettings ?? null,
    temporal: state.fsr3, temporalPolicy: state.temporal?.temporalPolicy ?? null,
    bloom: state.bloom, hzb: state.hzb, cone: state.cone, sse: state.sse,
    ssr: state.ssr, gi: state.surfaceCacheGi ?? null,
    exposure: state.exposure, environment: state.environment,
    stages: state.stages,
    geometryResidentBytes: snapshot.geometryPages?.residentBytes ?? null,
    textureResidentBytes: snapshot.texture?.residentTextureBytes ?? null,
    vtResidentBytes: snapshot.texture?.virtual?.residentBytes ?? null
  };
};
let run;
try {
  run = await launchChrome({ chromium, executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, extraArgs: ["--enable-unsafe-webgpu", "--enable-dawn-features=allow_unsafe_apis"] });
  const page = run.page;
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.chrome = run.chromeVersion;
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  const activeGpu = report.systemInfo.gpu.devices[0];
  assert.ok(/NVIDIA/i.test(activeGpu.vendorString + " " + activeGpu.deviceString), "Do not associate NVIDIA sensors with an unconfirmed browser adapter");
  const cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  page.on("pageerror", (error) => { if (report.errors.length < 128) report.errors.push({ kind: "page", message: error.message }); });
  page.on("console", (message) => { if (message.type() === "error" && report.errors.length < 128) report.errors.push({ kind: "console", message: message.text() }); });
  page.on("response", (response) => { if (response.status() >= 400 && report.errors.length < 128) report.errors.push({ kind: "network", status: response.status(), url: response.url() }); });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${origin}/${example.replace("examples/", "")}/index.html?performanceCapture=1`);
  await page.waitForFunction(() => { const r = window.rendererDevTools?.report(); return r?.failure || r?.load.fullGeometrySettled && r?.load.fullQualityMs != null; }, null, { timeout: 240000, polling: 500 });
  const loaded = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(loaded.failure, null);
  assert.equal(loaded.fixture, false);
  assert.ok(loaded.asset.triangles > 50000);
  report.loaded = loaded;
  const waitFrames = async (count) => {
    const first = await page.evaluate(() => window.rendererDevTools.status().frame);
    await page.waitForFunction((target) => window.rendererDevTools.status().frame >= target, first + count, { timeout: 120000, polling: 100 });
    assert.equal(await page.evaluate(() => window.rendererDevTools.report().failure), null);
  };
  // Create and hide the same panel before every window; Off is not charged a first import.
  await page.evaluate(() => window.rendererDevTools.ui(false));
  for (let round = 0; round < rounds; round++) for (const name of MODE_ORDERS[round % 4]) {
    console.log(JSON.stringify({ round, name, state: "warmup" }));
    await page.evaluate(async (name) => {
      const host = window.rendererDevTools;
      if (["finalized", "partial"].includes(host.status().capture?.state)) host.releaseCapture();
      await host.ui(name === "live-visible");
      host.select({ enabled: name.startsWith("live"), timestampEveryAttempts: 4 });
      host.resetSamples();
    }, name);
    await waitFrames(warmup);
    const beforeReport = await page.evaluate(() => window.rendererDevTools.report());
    const sensorBefore = sensor();
    const beforeMetrics = await metrics();
    const before = await page.evaluate(({ name, frames }) => {
      const host = window.rendererDevTools;
      if (name === "capture") host.beginCapture({ frames, warmup: 0, geometryHeaders: true, vsmHeaders: true, workFacts: true });
      return { at: performance.now(), frame: host.status().frame, observations: host.observations(), ui: host.uiStats() };
    }, { name, frames });
    await waitFrames(frames);
    const after = await page.evaluate(() => {
      const host = window.rendererDevTools;
      return { at: performance.now(), frame: host.status().frame, observations: host.observations(), ui: host.uiStats(), status: host.status() };
    });
    const afterMetrics = await metrics();
    const sensorAfter = sensor();
    const afterReport = await page.evaluate(() => window.rendererDevTools.report());
    const invalidReasons = [];
    const raw = {};
    for (const key of ["normal", "profiled"]) {
      const start = before.observations.cpu[key].length;
      if (after.observations.cpu[key].length === 600) invalidReasons.push("host-cpu-sample-ring-full");
      raw[key] = after.observations.cpu[key].slice(start);
    }
    raw.intervals = after.observations.intervals.slice(before.observations.intervals.length);
    raw.callbacks = after.observations.callbacks.slice(before.observations.callbacks.length);
    if (after.observations.callbacks.length === 600 || after.observations.intervals.length === 600) invalidReasons.push("host-interval-sample-ring-full");
    const submitted = after.frame - before.frame;
    if (raw.normal.length + raw.profiled.length !== submitted) invalidReasons.push("cpu-samples-do-not-cover-window");
    if (raw.intervals.length !== submitted) invalidReasons.push("interval-samples-do-not-cover-window");
    if (!beforeReport.load.fullGeometrySettled || !afterReport.load.fullGeometrySettled) invalidReasons.push("geometry-not-settled");
    if (JSON.stringify(conditions(beforeReport)) !== JSON.stringify(conditions(afterReport))) invalidReasons.push("conditions-changed-within-window");
    for (const snapshot of [beforeReport, afterReport]) {
      if (snapshot.renderState.streamingError || snapshot.texture?.virtual?.pending || snapshot.texture?.pendingTextureCount || snapshot.geometryPages?.retiring) invalidReasons.push("residency-not-settled");
      if ((snapshot.texture?.virtual?.sources ?? 0) > 0 && (!snapshot.texture.virtual.complete || snapshot.texture.virtual.limited)) invalidReasons.push("vt-incomplete-or-limited");
      if (snapshot.geometryPages?.residentBytes == null || snapshot.texture?.residentTextureBytes == null) invalidReasons.push("residency-identity-unavailable");
    }
    const cpuValues = [...raw.normal, ...raw.profiled];
    if (!cpuValues.length || !raw.intervals.length) invalidReasons.push("empty-sample-window");
    const window = {
      round, name, targetFrames: frames, submitted, wallMs: after.at - before.at,
      frameRange: [before.frame, after.frame], conditions: conditions(beforeReport),
      sensors: [sensorBefore, sensorAfter], invalidReasons: [...new Set(invalidReasons)],
      cpu: distribution(cpuValues), interval: distribution(raw.intervals), raw,
      cdp: { before: beforeMetrics, after: afterMetrics },
      ui: { before: before.ui, after: after.ui }, capacities: after.status.capacities,
      // No extra per-frame snapshot, readback, timestamp or fence is added to the experiment.
      gpuElapsedFrameMs: null, netDevToolsCpuMs: null, totalMemoryPeakBytes: null,
      capture: null
    };
    if (name === "capture") {
      await page.waitForFunction(() => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 30000, polling: 100 });
      const artifact = await page.evaluate(() => window.rendererDevTools.capture());
      window.capture = { state: artifact.capture.state, frames: artifact.frames.length, auxiliaryDroppedRecords: artifact.capture.auxiliaryDroppedRecords ?? null };
      if (artifact.capture.state !== "finalized" || artifact.frames.length !== frames) window.invalidReasons.push("capture-not-complete");
      await writeFile(resolve(out, `capture-round-${round}.json`), JSON.stringify(artifact));
    }
    report.windows.push(window);
    await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  }
  report.pairs = pairedDeltas(report.windows);
  await page.screenshot({ path: resolve(out, "scene.png"), fullPage: true });
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  for (const [path, digest] of Object.entries(fingerprint)) assert.equal(createHash("sha256").update(await readFile(resolve(root, path))).digest("hex"), digest, `Source changed during run: ${path}`);
  assert.equal(report.errors.length, 0);
  report.accepted = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprint, null, 2));
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run?.close();
}
console.log(JSON.stringify({ out, accepted: report.accepted, validPairs: report.pairs.filter((p) => p.valid).length, formalPerformanceQualified: false, failure: report.failure ?? null }));
