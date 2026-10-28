// Q4 functional observation closure, not a performance or image-quality qualification.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const gi = !args.includes("--no-gi");
const interactive = args.includes("--interactive");
const outIndex = args.indexOf("--out");
const out = resolve(
  root,
  outIndex < 0
    ? `.local/validation/devtools-q4/${gi ? "scgi" : "no-gi"}-${interactive ? "interactive" : "throughput"}`
    : args[outIndex + 1]
);
await mkdir(out, { recursive: true });
const fingerprint = {};
for (const path of execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "OEngine/src",
    "examples/shared",
    "examples/integrated/dungeon-warkarma-texture-compression",
    "validation/labs/devtools-integration/submission.mjs"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/)) {
  if (/\.(ts|mjs|html|css)$/.test(path))
    fingerprint[path] = createHash("sha256")
      .update(await readFile(resolve(root, path)))
      .digest("hex");
}
const report = {
  gi,
  interactive,
  accepted: false,
  formalPerformanceQualified: false,
  errors: [],
  blockedHotReloads: 0
};
let run;
try {
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    transport: "cdp",
    extraArgs: ["--enable-unsafe-webgpu", "--enable-dawn-features=allow_unsafe_apis"]
  });
  const page = run.page;
  report.chrome = run.chromeVersion;
  report.systemInfo = await (await run.browser.newBrowserCDPSession()).send("SystemInfo.getInfo");
  page.on("pageerror", (error) => {
    if (report.errors.length < 64) report.errors.push({ kind: "page", message: error.message });
  });
  page.on("console", (message) => {
    if (message.type() === "error" && report.errors.length < 64)
      report.errors.push({ kind: "console", message: message.text() });
  });
  page.on("response", (response) => {
    if (response.status() >= 400 && report.errors.length < 64)
      report.errors.push({ kind: "network", url: response.url(), status: response.status() });
  });
  await page.routeWebSocket(
    (url) => url.host === "127.0.0.1:5176",
    (socket) => {
      socket.connectToServer().onMessage((message) => {
        const text = typeof message === "string" ? message : message.toString();
        if (/^\s*\{/.test(text) && ["full-reload", "update"].includes(JSON.parse(text).type)) {
          report.blockedHotReloads++;
        } else socket.send(message);
      });
    }
  );
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(
    `http://127.0.0.1:5176/integrated/dungeon-warkarma-texture-compression/index.html?${interactive ? "devtools=1" : "performanceCapture=1"}&gi=${Number(gi)}`
  );
  await page.waitForFunction(
    () => {
      const r = window.rendererDevTools?.report();
      if (r?.failure) throw new Error(r.failure.message);
      return r?.load.fullGeometrySettled && r.load.fullQualityMs !== null;
    },
    null,
    { timeout: 240000, polling: 250 }
  );
  const read = () =>
    page.evaluate(() => ({
      state: window.rendererDevTools.status(),
      report: window.rendererDevTools.report(),
      observations: window.rendererDevTools.observations()
    }));
  const waitFrames = async (count) => {
    const first = await page.evaluate(() => window.rendererDevTools.status().frame);
    await page.waitForFunction(
      (target) => {
        if (window.rendererDevTools.report().failure) throw new Error("Scene failed");
        return window.rendererDevTools.status().frame >= target;
      },
      first + count,
      { timeout: 120000, polling: 50 }
    );
  };
  await page.evaluate(() => {
    window.rendererDevTools.disposeUi();
    window.rendererDevTools.select({ enabled: false });
    window.rendererDevTools.resetSamples();
  });
  await waitFrames(180);
  report.off = await read();
  assert.equal(report.off.report.fixture, false);
  assert.equal(report.off.report.asset.triangles, 86875);
  assert.equal(report.off.state.mode, "off");
  assert.equal(report.off.state.capacities.reservedTypedArrayBytes, 0);
  for (const mode of ["off", "live"]) {
    if (mode === "live") {
      await page.evaluate(() => {
        window.rendererDevTools.select({ enabled: true });
        window.rendererDevTools.resetSamples();
      });
      await waitFrames(180);
      report.live = await read();
    }
    const sample = report[mode];
    assert.equal(sample.report.failure, null);
    assert.ok(sample.report.stable.submissions.framesPerSecond > 0);
    assert.equal(sample.report.stable.pacing.submittedFrames, sample.state.frame);
    assert.ok(sample.observations.intervals.length > 0);
    assert.ok(sample.observations.cpu[mode === "off" ? "normal" : "profiled"].length > 0);
    if (gi) assert.ok(sample.observations.callbacks.every((callback) => !callback.submitted));
  }
  await page.getByText("Frame / profiling", { exact: true }).click();
  await page.locator("#pause").check();
  await page.waitForTimeout(1500);
  const paused = await page.evaluate(() => window.rendererDevTools.status().frame);
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.rendererDevTools.status().frame), paused);
  await page.locator("#step").click();
  await page.waitForFunction((frame) => window.rendererDevTools.status().frame > frame, paused, {
    timeout: 120000
  });
  await page.waitForTimeout(1000);
  report.singleStep = await read();
  assert.equal(report.singleStep.state.frame, paused + 1);
  await page.locator("#pause").uncheck();
  await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 16 }));
  await page.waitForFunction(
    () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
    null,
    { timeout: 120000 }
  );
  const artifact = await page.evaluate(() => window.rendererDevTools.capture());
  await writeFile(resolve(out, "capture.json"), JSON.stringify(artifact));
  assert.equal(artifact.capture.state, "finalized");
  assert.equal(artifact.frames.length, 16);
  for (const frame of artifact.frames) {
    assert.equal(frame.outcome, "submitted");
    assert.equal(frame.finalization, "complete");
    const views = frame.timings.filter((timing) => timing.scopeId === 11);
    const waits = frame.timings.filter((timing) => timing.scopeId === 15);
    assert.deepEqual(
      views.map((timing) => timing.occurrence),
      gi ? [0, 1, 2] : [0]
    );
    assert.deepEqual(
      waits.map((timing) => timing.occurrence),
      gi ? [0, 1] : []
    );
    // Preserve producer order when a zero-duration wait shares the next segment's timestamp.
    const segments = frame.timings.filter((timing) => timing.scopeId === 11 || timing.scopeId === 15);
    for (let i = 0; i < segments.length; i++) {
      assert.equal(segments[i].status, "available");
      assert.ok(segments[i].durationMs >= 0);
      assert.ok(segments[i].startMs >= frame.cpuBeginMs);
      assert.ok(segments[i].startMs + segments[i].durationMs <= frame.cpuEndMs);
      if (i > 0) assert.ok(segments[i - 1].startMs + segments[i - 1].durationMs <= segments[i].startMs);
    }
  }
  report.offline = await page.evaluate(async () => {
    const { compareCaptures, exportCaptureTraces, parseCaptureJson } =
      await import("/@fs/D:/shu/engine/OEngine/src/devtools/index.ts");
    const document = parseCaptureJson([...window.rendererDevTools.exportJson()].join(""), {
      maxBytes: 32 * 1024 * 1024,
      maxFrames: 16,
      maxMetrics: 4096,
      maxScopes: 4096,
      maxFrameSamples: 8192,
      maxAuxiliaryRecords: 8192,
      maxDirectoryVersions: 1024
    });
    const comparison = compareCaptures(document, document);
    const trace = JSON.parse([...exportCaptureTraces(document)[0].chunks()].join(""));
    return {
      rows: comparison.rows.map(({ id, label, coverage }) => ({ id, label, coverage })),
      attemptCategories: [
        ...new Set(
          trace.traceEvents.filter((event) => event.ph === "X" && event.tid === 1).map((event) => event.cat)
        )
      ]
    };
  });
  assert.ok(report.offline.rows.some((row) => row.id === "host.attempt-wall"));
  assert.deepEqual(report.offline.attemptCategories, ["host-attempt-wall-not-cpu-busy"]);
  await page.evaluate(() => window.rendererDevTools.ui(true));
  await page.waitForFunction(() =>
    [...document.querySelectorAll("section")].some((section) =>
      section.shadowRoot?.textContent.includes("Attempt host wall")
    )
  );
  report.uiText = await page.evaluate(
    () =>
      [...document.querySelectorAll("section")].find((section) => section.shadowRoot)?.shadowRoot.textContent
  );
  assert.ok(!report.uiText.includes("CPU attempt encode"));
  assert.ok(!report.uiText.includes("CPU encode / native GPU sum"));
  await page.screenshot({ path: resolve(out, "ui.png"), fullPage: true });
  await page.evaluate(() => {
    window.rendererDevTools.releaseCapture();
    window.rendererDevTools.select({ enabled: true });
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await waitFrames(30);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await waitFrames(30);
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  assert.deepEqual(report.errors, []);
  for (const [path, digest] of Object.entries(fingerprint))
    assert.equal(
      createHash("sha256")
        .update(await readFile(resolve(root, path)))
        .digest("hex"),
      digest,
      path
    );
  report.accepted = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprint, null, 2));
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run?.close();
}
console.log(JSON.stringify({ out, accepted: report.accepted, failure: report.failure ?? null }));
