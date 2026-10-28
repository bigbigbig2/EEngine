// Q3: full authored inputs, real rendering, bounded retention and explicit visual observations.
// This is not a reference-image oracle, formal performance run or cross-device qualification.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const option = (key, fallback) => (args.includes(`--${key}`) ? args[args.indexOf(`--${key}`) + 1] : fallback);
const scene = option("scene", "dungeon");
assert.ok(["dungeon", "bistro", "hdr"].includes(scene));
const seconds = Number(option("seconds", "600"));
assert.ok(Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 7200);
const refinementSeconds = Number(option("refinement-seconds", "30"));
assert.ok(Number.isSafeInteger(refinementSeconds) && refinementSeconds >= 0 && refinementSeconds <= 120);
const out = resolve(root, option("out", `.local/validation/devtools-q3/${scene}`));
await mkdir(out, { recursive: true });
const example =
  scene === "hdr"
    ? "modules/hello-hdr-gltf"
    : `integrated/${scene === "dungeon" ? "dungeon-warkarma" : "bistro"}-texture-compression`;
const origin = {
  hdr: "http://127.0.0.1:5178",
  dungeon: "http://127.0.0.1:5176",
  bistro: "http://127.0.0.1:5174"
}[scene];
const fingerprint = {};
for (const path of execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "OEngine/src",
    `examples/${example}`,
    "examples/shared",
    "validation/labs/devtools-integration"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/)) {
  if (/\.(ts|wgsl|mjs|html|json|css)$/.test(path))
    fingerprint[path] = createHash("sha256")
      .update(await readFile(resolve(root, path)))
      .digest("hex");
}
const report = {
  scene,
  requestedSustainedSeconds: seconds,
  viewRefinementWaitSeconds: refinementSeconds,
  startedAt: new Date().toISOString(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  accepted: false,
  formalPerformanceQualified: false,
  referenceImageQualified: false,
  checkpoints: [],
  captures: [],
  viewReadiness: [],
  errors: [],
  devHotReloadDisabled: true,
  blockedHotReloads: 0,
  limitations: [
    "One RTX adapter; no second hardware device, hours-long run or formal thermal steady-state qualification.",
    "Screenshots permit visual inspection, not source-renderer equivalence or pixel/material numeric qualification.",
    "Mip metadata and shape-valid visibility do not prove exact LOD, triangle identity, MASK edge coverage or shader substage correctness.",
    "Resource ledgers and JS heap checkpoints are not physical VRAM, combined native/browser/GPU peak or net DevTools allocation.",
    "Device recovery uses real deliberate device.destroy on HDR Product only, not spontaneous driver reset or complex multi-Product recovery."
  ]
};
const save = async () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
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
let run;
try {
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    transport: "cdp",
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--enable-dawn-features=allow_unsafe_apis",
      "--enable-precise-memory-info"
    ]
  });
  report.chrome = run.chromeVersion;
  const page = run.page;
  // Keep Vite's module exports and errors intact, but do not let its development
  // reload channel replace the measured Renderer. Source fingerprints still gate acceptance.
  await page.routeWebSocket((url) => url.host === new URL(origin).host, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const text = typeof message === "string" ? message : message.toString();
      if (/^\s*\{/.test(text)) {
        const payload = JSON.parse(text);
        if (payload.type === "full-reload" || payload.type === "update") {
          report.blockedHotReloads++;
          return;
        }
      }
      socket.send(message);
    });
  });
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  const cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  page.on("pageerror", (error) => {
    if (report.errors.length < 64) report.errors.push({ kind: "page", message: error.message, stack: error.stack });
  });
  page.on("console", (message) => {
    if (message.type() === "error" && report.errors.length < 64)
      report.errors.push({ kind: "console", message: message.text() });
  });
  page.on("response", (response) => {
    if (response.status() >= 400 && report.errors.length < 64)
      report.errors.push({ kind: "network", status: response.status(), url: response.url() });
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(
    `${origin}/${example}/index.html?performanceCapture=1${scene === "dungeon" ? "&gi=1" : ""}`
  );
  await page.waitForFunction(
    (hdr) => {
      const r = window.rendererDevTools?.report();
      return (
        r?.failure ||
        (hdr
          ? r?.refinement?.phase === "view-settled"
          : r?.load.fullGeometrySettled && r?.load.fullQualityMs != null)
      );
    },
    scene === "hdr",
    { timeout: 240000, polling: 500 }
  );
  const read = () => page.evaluate(() => window.rendererDevTools.report());
  const status = () => page.evaluate(() => window.rendererDevTools.status());
  const waitFrames = async (count) => {
    const first = (await status()).frame;
    await page.waitForFunction(
      (target) => {
        if (window.rendererDevTools.report().failure) throw new Error("Scene failed while advancing frames");
        return window.rendererDevTools.status().frame >= target;
      },
      first + count,
      { timeout: 120000, polling: 100 }
    );
  };
  const checkpoint = async (label) => {
    const observation = await read();
    assert.equal(observation.failure, null);
    const state = await status();
    assert.equal(state.deviceLost, false);
    assert.equal(state.diagnosticFailure, null);
    const retention = await page.evaluate(() => window.rendererDevTools.retention());
    const capacity = retention.capacities;
    assert.ok(retention.frames <= capacity.frameSlots);
    assert.ok(retention.observations <= capacity.maxObservations);
    assert.ok(retention.jobs <= capacity.maxJobs);
    assert.ok(retention.controls <= capacity.maxJobs * 4);
    if (scene !== "hdr") assert.equal(observation.renderState.streamingError, null);
    if (observation.gpuErrors) assert.deepEqual(observation.gpuErrors, []);
    const metrics = Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value])
    );
    const result = {
      label,
      at: new Date().toISOString(),
      state,
      retention,
      sensor: sensor(),
      metrics,
      observation
    };
    report.checkpoints.push(result);
    await save();
    console.log(JSON.stringify({ scene, label, frame: state.frame, retained: retention.frames }));
    return result;
  };
  const screenshot = async (label) => {
    await page.screenshot({ path: resolve(out, `${label}.png`), fullPage: true });
  };
  const observeViewReadiness = async (label) => {
    const began = performance.now();
    let refinement;
    do {
      const observation = await read();
      assert.equal(observation.failure, null);
      refinement = observation.load?.refinement ?? observation.refinement ?? null;
      if (refinement?.error) throw new Error(refinement.error);
      if (refinement?.phase === "view-settled" || refinement === null) break;
      if (performance.now() - began >= refinementSeconds * 1000) break;
      await page.waitForTimeout(500);
    } while (true);
    report.viewReadiness.push({
      label,
      waitedMs: performance.now() - began,
      settled: refinement?.phase === "view-settled",
      refinement
    });
    await save();
  };
  const capture = async (label) => {
    await page.evaluate(() =>
      window.rendererDevTools.beginCapture({
        frames: 32,
        warmup: 8,
        geometryHeaders: true,
        vsmHeaders: true,
        workFacts: true,
        visibilityCounters: true
      })
    );
    await page.waitForFunction(
      () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
      null,
      { timeout: 120000, polling: 100 }
    );
    const artifact = await page.evaluate(() => window.rendererDevTools.capture());
    await writeFile(resolve(out, `${label}.json`), JSON.stringify(artifact));
    assert.equal(artifact.capture.state, "finalized");
    assert.equal(artifact.frames.length, 32);
    assert.ok(
      artifact.frames.every((frame) => frame.outcome === "submitted" && frame.finalization === "complete")
    );
    const valid = artifact.frames
      .flatMap((frame) => frame.metrics)
      .filter((metric) => metric.metricId === "visibility.validKeyPixels" && metric.status === "available");
    const invalid = artifact.frames
      .flatMap((frame) => frame.metrics)
      .filter((metric) => metric.metricId === "visibility.invalidKeyPixels" && metric.status === "available");
    assert.equal(valid.length, 32);
    assert.ok(
      valid.every((metric) => metric.value > 0),
      "Target view must contain actual geometry"
    );
    assert.equal(invalid.length, 32);
    assert.ok(
      invalid.every((metric) => metric.value === 0),
      "No malformed VisibilityKeys"
    );
    report.captures.push({
      label,
      frames: artifact.frames.length,
      auxiliaryDrops: artifact.capture.auxiliaryDroppedRecords,
      validPixels: [Math.min(...valid.map((x) => x.value)), Math.max(...valid.map((x) => x.value))],
      timingStatuses: artifact.frames
        .flatMap((frame) => frame.timings)
        .reduce((counts, timing) => {
          counts[timing.status] = (counts[timing.status] ?? 0) + 1;
          return counts;
        }, {}),
      configurations: artifact.configurations,
      topologies: artifact.catalogs.topologies
    });
    await page.evaluate(() => {
      window.rendererDevTools.releaseCapture();
      window.rendererDevTools.select({ enabled: true });
    });
    await save();
  };
  report.loaded = await read();
  assert.equal(report.loaded.failure, null);
  if (scene !== "hdr") {
    assert.equal(report.loaded.fixture, false);
    assert.ok(report.loaded.asset.triangles > 50000);
  } else assert.equal(report.loaded.source.triangles, 295600);
  await checkpoint("loaded-off");
  await screenshot("authored-off");
  await page.evaluate(() => window.rendererDevTools.select({ enabled: true }));
  await waitFrames(120);
  await capture("authored-capture");
  const initial = scene === "hdr" ? report.loaded.camera : report.loaded.renderState.camera;
  const target =
    initial.target ??
    (() => {
      const camera = report.loaded.renderState.camera;
      return camera.position.map((value, index) => value + camera.forward[index] * 120);
    })();
  // Exercise the host's actual camera action; retain/assert the resulting coordinates.
  await page.evaluate(() => window.rendererDevTools.closeView());
  await waitFrames(120);
  await observeViewReadiness("near-authored");
  const near = await checkpoint("near-authored");
  const nearCamera = scene === "hdr" ? near.observation.camera : near.observation.renderState.camera;
  assert.notDeepEqual(
    nearCamera.position,
    initial.position,
    "Close-view action must not reset to saved initial camera"
  );
  await screenshot("near-authored");
  await capture("near-authored-capture");
  if (scene !== "hdr") {
    await page.evaluate(() =>
      window.rendererDevTools.setEffects({
        ao: true,
        sssr: true,
        temporal: true,
        bloom: true,
        shadows: true,
        hzb: true,
        lateHzb: true
      })
    );
    await waitFrames(180);
    await observeViewReadiness("near-combined");
    const combo = await checkpoint("near-combined");
    assert.equal(combo.observation.renderState.gtao, true);
    assert.equal(combo.observation.renderState.ssr.enabled, true);
    assert.equal(combo.observation.renderState.fsr3, true);
    assert.equal(combo.observation.renderState.bloom, true);
    assert.equal(combo.observation.renderState.vsm, true);
    await screenshot("near-combined");
    await capture("near-combined-capture");
    // Return to a wide authored camera to exercise different texture/geometry demand.
    await page.evaluate(({ position, target }) => window.rendererDevTools.setCamera(position, target), {
      position: initial.position,
      target
    });
    await waitFrames(180);
    await observeViewReadiness("wide-combined");
    const wide = await checkpoint("wide-combined");
    const actual = wide.observation.renderState.camera.position;
    for (let index = 0; index < 3; index++)
      assert.ok(Math.abs(actual[index] - initial.position[index]) < 1e-4);
    await screenshot("wide-combined");
    await capture("wide-combined-capture");
    if (scene === "bistro") {
      // Authored Italian_Cypress1 POSITION AABB, multiplied by the cooked instance's
      // diagonal 0.016 transform: center (-9.101, 5.020, -19.976), material #1 MASK.
      report.maskView = {
        material: "Foliage_Leaves.DoubleSided",
        materialIndex: 1,
        sourceBoundsMin: [-652.4217529296875, 125.09234619140625, -1328.0390625],
        sourceBoundsMax: [-485.2252502441406, 502.4363098144531, -1168.8995361328125],
        target: [-9.101, 5.02, -19.976],
        nearPosition: [-4, 5.02, -13],
        farPosition: [-1.9596, 5.02, -10.2096]
      };
      for (const distance of ["near", "far"]) {
        await page.evaluate(({ position, target }) => window.rendererDevTools.setCamera(position, target), {
          position: report.maskView[distance + "Position"],
          target: report.maskView.target
        });
        await waitFrames(180);
        await observeViewReadiness(`mask-${distance}-combined`);
        const mask = await checkpoint(`mask-${distance}-combined`);
        assert.ok(mask.observation.quality.maskMaterials > 0);
        assert.equal(mask.observation.quality.exactMaskCoverage, true);
        assert.equal(mask.observation.quality.allFullMips, true);
        const actual = mask.observation.renderState.camera.position;
        for (let index = 0; index < 3; index++)
          assert.ok(Math.abs(actual[index] - report.maskView[distance + "Position"][index]) < 1e-4);
        await screenshot(`mask-${distance}-combined`);
        await capture(`mask-${distance}-capture`);
      }
    }
  } else {
    for (const tone of ["neutral", "aces", "reinhard", "engine"]) {
      await page.locator("#tone-mapping").selectOption(tone);
      await waitFrames(60);
      await screenshot(`hdr-${tone}`);
    }
  }
  // Fixed view/config during this sustained interval; no forced GC/profiler/periodic materialization.
  await page.evaluate(async () => {
    window.rendererDevTools.select({ enabled: true });
    await window.rendererDevTools.ui(false);
  });
  const hiddenUiStart = await page.evaluate(() => window.rendererDevTools.uiStats());
  const start = await checkpoint("sustained-start");
  const began = performance.now();
  let previousFrame = start.state.frame;
  while ((performance.now() - began) / 1000 < seconds) {
    await page.waitForTimeout(Math.min(30000, Math.max(1, seconds * 1000 - (performance.now() - began))));
    const sample = await checkpoint(`sustained-${Math.round((performance.now() - began) / 1000)}s`);
    assert.equal(sample.retention.sessionId, start.retention.sessionId, "Sustained window must retain its Renderer session");
    assert.ok(sample.state.frame > previousFrame, "Real submissions must continue");
    previousFrame = sample.state.frame;
    assert.equal(
      sample.retention.capacities.reservedTypedArrayBytes,
      start.retention.capacities.reservedTypedArrayBytes
    );
    assert.ok(sample.retention.frames <= sample.retention.capacities.liveFrameSlots);
  }
  const end = await checkpoint("sustained-end");
  report.sustained = {
    elapsedMs: performance.now() - began,
    submittedFrames: end.state.frame - start.state.frame,
    hiddenUiStart,
    hiddenUiEnd: await page.evaluate(() => window.rendererDevTools.uiStats())
  };
  assert.equal(report.sustained.hiddenUiEnd.refreshes, hiddenUiStart.refreshes);
  assert.equal(report.sustained.hiddenUiEnd.totalViewMs, hiddenUiStart.totalViewMs);
  await capture("sustained-end-capture");
  await screenshot("sustained-end");
  // Resize -> restore and UI reconnect remain the same live Renderer ownership.
  await page.setViewportSize({ width: 1280, height: 720 });
  await waitFrames(120);
  await checkpoint("resized-720");
  await screenshot("resized-720");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await waitFrames(120);
  await page.evaluate(() => window.rendererDevTools.ui(true));
  await waitFrames(30);
  await screenshot("reconnected-ui");
  await page.evaluate(() => window.rendererDevTools.disposeUi());
  if (scene === "hdr") {
    report.recovery = await page.evaluate(() => window.rendererDevTools.recoverDevice());
    assert.notEqual(report.recovery.session, report.recovery.previousSession);
    await page.waitForFunction(
      () => window.rendererDevTools.report().refinement?.phase === "view-settled",
      null,
      { timeout: 120000, polling: 250 }
    );
    await page.evaluate(() => window.rendererDevTools.select({ enabled: true }));
    await waitFrames(120);
    await checkpoint("real-device-recovered");
    await screenshot("real-device-recovered");
    await capture("recovered-capture");
  }
  try {
    await page.evaluate(() => window.rendererDevTools.release());
  } finally {
    report.released = await read();
    await save();
  }
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  assert.deepEqual(report.errors, []);
  for (const [path, digest] of Object.entries(fingerprint))
    assert.equal(
      createHash("sha256")
        .update(await readFile(resolve(root, path)))
        .digest("hex"),
      digest,
      `Source changed during run: ${path}`
    );
  report.accepted = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprint, null, 2));
  await save();
  await run?.close();
}
console.log(JSON.stringify({ out, accepted: report.accepted, failure: report.failure ?? null }));
