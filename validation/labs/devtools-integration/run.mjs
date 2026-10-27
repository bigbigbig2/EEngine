// Run against the unmodified full example host served by its existing Vite config.
// This is diagnostic evidence, not a formal whole-renderer performance qualification.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { summarizeSeries } from "../../../OEngine/.test-dist/devtools/Statistics.js";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const option = (key, fallback) => (args.includes("--" + key) ? args[args.indexOf("--" + key) + 1] : fallback);
const scene = option("scene", "bistro");
assert.ok(["bistro", "dungeon"].includes(scene));
const origin = option("origin", scene === "bistro" ? "http://127.0.0.1:5174" : "http://127.0.0.1:5176");
const out = resolve(root, option("out", ".local/validation/devtools-e-" + scene));
const frames = Number(option("frames", "120"));
assert.ok(Number.isSafeInteger(frames) && frames >= 32 && frames <= 512);
await mkdir(out, { recursive: true });
const example = `examples/integrated/${scene === "bistro" ? "bistro" : "dungeon-warkarma"}-texture-compression`;
const sourceFiles = execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "OEngine/src",
    example,
    "examples/shared/devtools-host.ts"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/)
  .filter((file) => /\.(ts|wgsl|mjs|html|css)$/.test(file));
const fingerprint = {};
for (const file of sourceFiles) {
  fingerprint[file] = createHash("sha256")
    .update(await readFile(resolve(root, file)))
    .digest("hex");
}
await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprint, null, 2));
const report = {
  stage: "devtools-e-integration",
  scene,
  frames,
  startedAt: new Date().toISOString(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  accepted: false,
  formalPerformanceQualified: false,
  phases: [],
  pageErrors: [],
  consoleErrors: [],
  networkFailures: [],
  limitations: [
    "One machine, one order, CDP observers active in every window; no net-speedup claim.",
    "No GPU elapsed time in Off; native scopes exclude uncovered copies/gaps.",
    "Heap allocation is sampled, heap snapshots are observations not process/browser/GPU memory peaks.",
    "Map call count has no canonical producer and is unavailable; do not infer it from metric count."
  ]
};
let run;
const sensor = () => {
  try {
    return execFileSync(
      "nvidia-smi",
      [
        "--query-gpu=name,driver_version,memory.total,temperature.gpu,clocks.gr,clocks.mem,power.draw",
        "--format=csv,noheader,nounits"
      ],
      { encoding: "utf8", windowsHide: true }
    ).trim();
  } catch (error) {
    return { unavailable: String(error) };
  }
};
try {
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--enable-dawn-features=allow_unsafe_apis",
      "--enable-precise-memory-info"
    ]
  });
  const page = run.page;
  report.chrome = run.chromeVersion;
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  const cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value])
    );
  page.on("pageerror", (error) => {
    if (report.pageErrors.length < 64) report.pageErrors.push(error.message);
  });
  page.on("console", (message) => {
    if (message.type() === "error" && report.consoleErrors.length < 64)
      report.consoleErrors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400 && report.networkFailures.length < 64)
      report.networkFailures.push({ url: response.url(), status: response.status() });
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${origin}/${example.replace("examples/", "")}/index.html?performanceCapture=1`);
  await page.waitForFunction(
    () => {
      const report = window.rendererDevTools?.report();
      return report?.failure || report?.load.fullQualityMs != null;
    },
    null,
    { timeout: 240000, polling: 1000 }
  );
  report.loaded = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.loaded.fixture, false, "No smoke fixture as a complex scene substitute");
  assert.equal(report.loaded.failure, null);
  assert.ok(report.loaded.asset.triangles > 50000);
  // Geometry/VSM may not settle: retain that failure; do not turn off effects or shrink the scene.
  try {
    await page.waitForFunction(() => window.rendererDevTools.report().load.fullGeometrySettled, null, {
      timeout: 120000,
      polling: 1000
    });
    report.settled = true;
  } catch (error) {
    report.settled = false;
    report.settleFailure = String(error);
  }
  await page.evaluate((engine) => window.rendererDevTools.metadata(engine), {
    version: null,
    commit: report.revision,
    dirty: true
  });
  const waitFrames = async (count) => {
    const first = await page.evaluate(() => window.rendererDevTools.status().frame);
    await page.waitForFunction((target) => window.rendererDevTools.status().frame >= target, first + count, {
      timeout: 120000,
      polling: 100
    });
  };
  let activeGc = null;
  cdp.on("Tracing.dataCollected", ({ value }) => {
    if (!activeGc) return;
    for (const event of value) {
      if (event.ph !== "X" || !/GC|Scavenge|MarkCompact/.test(event.name)) continue;
      const entry = activeGc[event.name] ?? { count: 0, inclusiveUs: 0 };
      entry.count++;
      entry.inclusiveUs += event.dur ?? 0;
      activeGc[event.name] = entry;
    }
  });
  for (const name of ["off", "live-hidden", "live-visible", "capture"]) {
    await page.evaluate(async (name) => {
      await window.rendererDevTools.ui(name === "live-visible");
      window.rendererDevTools.select({ enabled: name.startsWith("live"), timestampEveryAttempts: 4 });
    }, name);
    await waitFrames(60);
    const phase = {
      name,
      sensorBefore: sensor(),
      before: await metrics(),
      statusBefore: await page.evaluate(() => window.rendererDevTools.status()),
      uiBefore: await page.evaluate(() => window.rendererDevTools.uiStats())
    };
    const start = Date.now();
    activeGc = {};
    await cdp.send("Tracing.start", {
      categories: "v8,disabled-by-default-v8.gc",
      options: "record-as-much-as-possible"
    });
    await cdp.send("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true
    });
    if (name === "capture") {
      await page.evaluate(
        ({ frames, scene }) =>
          window.rendererDevTools.beginCapture({
            frames: Math.min(frames, 64),
            warmup: 8,
            geometryHeaders: true,
            vsmHeaders: true,
            workFacts: true,
            conditions: {
              scene: scene + " full authored scene",
              camera: "host default / fixed / no user input",
              residency: null,
              thermal: null
            }
          }),
        { frames, scene }
      );
      await page.waitForFunction(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
        null,
        { timeout: 120000, polling: 100 }
      );
    } else {
      await waitFrames(frames);
    }
    phase.wallMs = Date.now() - start;
    const { profile } = await cdp.send("HeapProfiler.stopSampling");
    phase.sampledAllocationBytes = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
    const stopped = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await stopped;
    phase.gcInclusiveByName = activeGc;
    activeGc = null;
    phase.after = await metrics();
    phase.sensorAfter = sensor();
    phase.statusAfter = await page.evaluate(() => window.rendererDevTools.status());
    phase.uiAfter = await page.evaluate(() => window.rendererDevTools.uiStats());
    phase.reportAfter = await page.evaluate(() => window.rendererDevTools.report());
    if (name === "off") assert.equal(phase.statusAfter.capacities.reservedTypedArrayBytes, 0);
    if (name !== "live-visible") assert.equal(phase.uiAfter.refreshes, phase.uiBefore.refreshes);
    report.phases.push(phase);
  }
  const a = await page.evaluate(() => window.rendererDevTools.capture());
  assert.equal(a.capture.state, "finalized");
  assert.ok(
    a.frames.every((frame) => frame.context.submissionSerial !== null && frame.context.topologyId !== null)
  );
  assert.ok(
    a.frames.some((frame) =>
      frame.metrics.some((sample) => sample.metricId.startsWith("geometry.") && sample.status === "available")
    )
  );
  assert.ok(
    a.frames.some((frame) =>
      frame.metrics.some((sample) => sample.metricId.startsWith("surface.") && sample.status === "available")
    )
  );
  assert.ok(a.observations.some((observation) => observation.kind === "resources"));
  await writeFile(resolve(out, "capture-a.json"), JSON.stringify(a));
  report.captureEvidence = {
    frameCount: a.frames.length,
    nativeScopeCount: a.frames[0].timings.filter(
      (timing) => a.catalogs.scopes.find((scope) => scope.id === timing.scopeId).domain === "gpu"
    ).length,
    readbackBytes: summarizeSeries(
      a.frames
        .map((frame) => frame.metrics.find((sample) => sample.metricId === "command.readbackBytes"))
        .filter((sample) => sample?.status === "available")
        .map((sample) => sample.value)
    ),
    timingStatuses: {},
    metricStatuses: {},
    auxiliaryDrops: a.capture.auxiliaryDroppedRecords ?? null,
    observationKinds: [...new Set(a.observations.map((observation) => observation.kind))]
  };
  for (const frame of a.frames) {
    for (const timing of frame.timings)
      report.captureEvidence.timingStatuses[timing.status] =
        (report.captureEvidence.timingStatuses[timing.status] ?? 0) + 1;
    for (const sample of frame.metrics)
      report.captureEvidence.metricStatuses[sample.status] =
        (report.captureEvidence.metricStatuses[sample.status] ?? 0) + 1;
  }
  await page.evaluate((scene) => {
    window.rendererDevTools.releaseCapture();
    window.rendererDevTools.beginCapture({
      frames: 32,
      warmup: 8,
      geometryHeaders: true,
      vsmHeaders: true,
      workFacts: true,
      conditions: {
        scene: scene + " full authored scene",
        camera: "host default / fixed / no user input",
        residency: null,
        thermal: null
      }
    });
  }, scene);
  await page.waitForFunction(
    () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
    null,
    { timeout: 120000, polling: 100 }
  );
  // Import through the existing Vite /@fs route, not a separate implementation or bundle.
  report.offline = await page.evaluate(
    async ({ baseline, moduleUrl }) => {
      const { compareCaptures, exportCaptureTraces, validateCaptureDocument } = await import(moduleUrl);
      const start = performance.now();
      const candidate = window.rendererDevTools.capture();
      validateCaptureDocument(candidate);
      const comparison = compareCaptures(baseline, candidate);
      const traces = exportCaptureTraces(candidate).map((file) => {
        const json = [...file.chunks()].join("");
        const parsed = JSON.parse(json);
        return {
          fileName: file.fileName,
          clockDomain: file.clockDomain,
          json,
          events: parsed.traceEvents.length
        };
      });
      return {
        candidate,
        comparison,
        traces,
        coldWallMs: performance.now() - start,
        heapObserved: performance.memory?.usedJSHeapSize ?? null
      };
    },
    { baseline: a, moduleUrl: "/@fs/" + root.replaceAll("\\", "/") + "/OEngine/src/devtools/index.ts" }
  );
  assert.ok(report.offline.comparison.rows.some((row) => row.id.startsWith("scope:")));
  assert.ok(report.offline.traces.length >= 2);
  await writeFile(resolve(out, "capture-b.json"), JSON.stringify(report.offline.candidate));
  await writeFile(resolve(out, "compare.json"), JSON.stringify(report.offline.comparison, null, 2));
  for (const trace of report.offline.traces) {
    await writeFile(resolve(out, trace.fileName), trace.json);
    delete trace.json;
  }
  delete report.offline.candidate;
  await page.evaluate(() => window.rendererDevTools.ui(true));
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(out, "scene-with-ui.png"), fullPage: true });
  const uiClick = (text) =>
    page.evaluate((text) => {
      const shadow = document.querySelector('[aria-label="EEngine DevTools"]').shadowRoot;
      const button = [...shadow.querySelectorAll("button")].find((button) => button.textContent === text);
      if (!button) throw new Error("Missing UI action: " + text);
      button.click();
    }, text);
  const downloadEvent = page.waitForEvent("download");
  // Expire activation and dispatch without CDP's synthetic userGesture; exercise the actual
  // Blob sink without opening an unattended native Save dialog or replacing a browser API.
  await page.waitForTimeout(5100);
  await cdp.send("Runtime.evaluate", {
    userGesture: false,
    expression: `document.querySelector('[aria-label="EEngine DevTools"]').shadowRoot.querySelector('button[data-action="Export JSON"]').click()`
  });
  const download = await downloadEvent;
  const downloadedPath = resolve(out, "ui-export.json");
  await download.saveAs(downloadedPath);
  assert.deepEqual(
    JSON.parse(await readFile(downloadedPath, "utf8")),
    JSON.parse(await readFile(resolve(out, "capture-b.json"), "utf8"))
  );
  report.uiExport = await page.evaluate(() => window.rendererDevTools.uiStats().lastExport);
  await uiClick("Compare");
  await page.waitForTimeout(200);
  await page.getByLabel("Import Capture A", { exact: true }).setInputFiles(resolve(out, "capture-a.json"));
  await page.waitForTimeout(300);
  await page.getByLabel("Import Capture B", { exact: true }).setInputFiles(resolve(out, "capture-b.json"));
  await page.waitForTimeout(300);
  await uiClick("Compare A → B");
  await page.waitForTimeout(300);
  const comparisonText = await page.evaluate(
    () => document.querySelector('[aria-label="EEngine DevTools"]').shadowRoot.textContent
  );
  assert.ok(comparisonText.includes("p95"));
  assert.ok(comparisonText.includes("thermal: unknown"));
  await page.screenshot({ path: resolve(out, "compare-ui.png"), fullPage: true });
  report.uiOfflineImportCompare = true;
  await page.evaluate(() => window.rendererDevTools.ui(false));
  await page.screenshot({ path: resolve(out, "scene.png"), fullPage: true });
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  assert.equal(report.pageErrors.length, 0);
  assert.equal(report.consoleErrors.length, 0);
  report.accepted = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run?.close();
}
console.log(
  JSON.stringify({ out, accepted: report.accepted, settled: report.settled, failure: report.failure ?? null })
);
