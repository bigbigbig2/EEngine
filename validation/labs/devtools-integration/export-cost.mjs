// Q2 only: actual complex scene and browser file/Blob APIs. CPU/heap observers
// are explicit and never combined with the Q1 timing qualification windows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const native = args.includes("--native");
const outIndex = args.indexOf("--out");
const out = resolve(
  root,
  outIndex >= 0
    ? args[outIndex + 1]
    : native
      ? ".local/validation/devtools-q2/native"
      : ".local/validation/devtools-q2/cost"
);
await mkdir(out, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  native,
  accepted: false,
  formalPerformanceQualified: false,
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  actions: [],
  errors: [],
  nativeResults: [],
  limitations: [
    "One hardware adapter and one complete Dungeon scene; not cross-device or visual qualification.",
    "CDP CPU and allocation sampling have observer overhead; repeated actions are descriptive, not isolated net Renderer overhead.",
    "JS heap checkpoints/samples cover the whole page, miss short peaks, and are not total browser/native/GPU memory peaks.",
    "OS working-set sums double-count shared pages; private bytes are committed process memory, not physical residency or DevTools net allocation.",
    "OPFS is a real browser file sink, not the native Save picker. Its failure semantics do not prove OS disk-full/permission handling.",
    "UI file import windows include Playwright file payload transport; their allocations are not UI-only. Separate in-page calls isolate offline functions.",
    "Profiler timeDeltas are sampled wall intervals attributed to leaves, not exact CPU self time. First action is not a fresh V8/module-cache cold boot.",
    "Blob success means download issued; native success additionally requires the saved bytes to match. Unknown memory totals remain null."
  ],
  totalBrowserNativeGpuPeakBytes: null,
  nativeDiskFullOrPermissionFailureVerified: false
};
const fingerprint = {};
for (const path of execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "OEngine/src",
    "examples/integrated/dungeon-warkarma-texture-compression",
    "examples/shared/devtools-host.ts",
    "validation/labs/devtools-integration"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/)) {
  if (/\.(ts|wgsl|mjs|json|html|css)$/.test(path))
    fingerprint[path] = createHash("sha256")
      .update(await readFile(resolve(root, path)))
      .digest("hex");
}
let run;
try {
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: !native,
    transport: native ? "launch" : "cdp",
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--enable-dawn-features=allow_unsafe_apis",
      "--enable-precise-memory-info",
      ...(native ? ["--force-renderer-accessibility"] : []),
      "--window-size=1920,1080"
    ]
  });
  const page = run.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  report.chrome = run.chromeVersion;
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  const cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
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
  await page.goto(
    "http://127.0.0.1:5176/integrated/dungeon-warkarma-texture-compression/index.html?performanceCapture=1"
  );
  await page.waitForFunction(
    () => {
      const r = window.rendererDevTools?.report();
      return r?.failure || (r?.load.fullGeometrySettled && r?.load.fullQualityMs != null);
    },
    null,
    { timeout: 240000, polling: 500 }
  );
  report.scene = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.scene.failure, null);
  assert.equal(report.scene.fixture, false);
  assert.equal(report.scene.asset.triangles, 86875);
  await page.evaluate(() =>
    window.rendererDevTools.beginCapture({
      frames: 128,
      warmup: 8,
      geometryHeaders: true,
      vsmHeaders: true,
      workFacts: true
    })
  );
  await page.waitForFunction(
    () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
    null,
    { timeout: 120000, polling: 100 }
  );
  const artifact = await page.evaluate(() => window.rendererDevTools.capture());
  assert.equal(artifact.capture.state, "finalized");
  const expected = Buffer.from(JSON.stringify(artifact));
  report.artifact = {
    frames: artifact.frames.length,
    bytes: expected.length,
    sha256: createHash("sha256").update(expected).digest("hex"),
    auxiliaryDroppedRecords: artifact.capture.auxiliaryDroppedRecords ?? null
  };
  await writeFile(resolve(out, "capture.json"), expected);
  // The authoritative chunks must produce exactly the same terminal document.
  const streamed = await page.evaluate(() => [...window.rendererDevTools.exportJson()].join(""));
  assert.deepEqual(JSON.parse(streamed), artifact);
  await page.evaluate(() => window.rendererDevTools.ui(true));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value])
    );
  const osMemory = async () => {
    const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
    const ids = processInfo.map((p) => p.id).filter(Number.isSafeInteger);
    if (!ids.length) return { unavailable: "No owned process IDs" };
    try {
      const records = JSON.parse(
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`
          ],
          { encoding: "utf8", windowsHide: true }
        )
      );
      return {
        at: new Date().toISOString(),
        scope: "CDP-owned Chrome processes only; checkpoint, not peak",
        records: Array.isArray(records) ? records : [records],
        processInfo
      };
    } catch (error) {
      return { unavailable: String(error) };
    }
  };

  if (native) {
    for (const [index, expectedStatus] of ["succeeded", "cancelled"].entries()) {
      const baseline = await page.evaluate(() => window.rendererDevTools.uiStats().lastExport?.attempt ?? 0);
      await writeFile(
        resolve(out, "ready.json"),
        JSON.stringify(
          {
            stage: index,
            expectedStatus,
            browserPid: run.processId,
            filePath: resolve(out, "native-capture.json"),
            instruction:
              "Use the actual panel Export JSON button and Windows Save dialog; no replaced picker API."
          },
          null,
          2
        )
      );
      console.log(JSON.stringify({ nativeReady: index, expectedStatus, out }));
      await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
      await page.waitForFunction(
        ({ baseline, expectedStatus }) => {
          const result = window.rendererDevTools.uiStats().lastExport;
          return result?.attempt > baseline && result.status === expectedStatus;
        },
        { baseline, expectedStatus },
        { timeout: 600000, polling: 250 }
      );
      const stats = await page.evaluate(() => window.rendererDevTools.uiStats().lastExport);
      report.nativeResults.push(stats);
      assert.equal(stats.sink, "file");
      if (expectedStatus === "succeeded") {
        const saved = await readFile(resolve(out, "native-capture.json"));
        assert.deepEqual(JSON.parse(saved.toString()), artifact);
        assert.equal(saved.length, report.artifact.bytes);
        report.nativeSavedSha256 = createHash("sha256").update(saved).digest("hex");
      } else {
        assert.equal(stats.bytes, 0);
        assert.equal(stats.write, null);
        assert.match(stats.error, /AbortError/);
      }
      await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
    }
    await page.screenshot({ path: resolve(out, "after-cancel.png"), fullPage: true });
  } else {
    report.osBefore = await osMemory();
    // UI attribution: bounded cumulative wall counter is query+DOM construction only,
    // not layout/paint/compositor work. CDP task/script deltas cover the whole page.
    for (const visible of [false, true, true, false]) {
      await page.evaluate((visible) => {
        window.rendererDevTools.select({ enabled: true, timestampEveryAttempts: 4 });
        return window.rendererDevTools.ui(visible);
      }, visible);
      const before = {
        metrics: await metrics(),
        ui: await page.evaluate(() => window.rendererDevTools.uiStats())
      };
      await page.waitForTimeout(2000);
      const after = {
        metrics: await metrics(),
        ui: await page.evaluate(() => window.rendererDevTools.uiStats())
      };
      const refreshes = after.ui.refreshes - before.ui.refreshes;
      if (!visible) assert.equal(refreshes, 0);
      report.actions.push({
        name: visible ? "live-ui-visible" : "live-ui-hidden",
        before,
        after,
        refreshes,
        queryDomWallMs: after.ui.totalViewMs - before.ui.totalViewMs
      });
    }
    await page.evaluate(async () => {
      window.rendererDevTools.select({ enabled: false });
      await window.rendererDevTools.ui(true);
    });
    // Explicit paused-scene cold experiment, not a production render timing window.
    await page.locator("#pause").evaluate((input) => {
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(300);
    report.coldActionsRenderPaused = await page.evaluate(
      () => window.rendererDevTools.report().renderState.paused
    );
    assert.equal(report.coldActionsRenderPaused, true);
    await button("Compare").click();
    report.pausedBaseline = { metrics: await metrics(), os: await osMemory() };
    const collect = async (name, action) => {
      const before = await metrics();
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
      await cdp.send("Profiler.start");
      await cdp.send("HeapProfiler.startSampling", {
        samplingInterval: 16384,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true
      });
      const start = performance.now();
      const result = await action();
      const wallMs = performance.now() - start;
      const { profile: allocations } = await cdp.send("HeapProfiler.stopSampling");
      const { profile: cpu } = await cdp.send("Profiler.stop");
      const nodes = new Map(cpu.nodes.map((node) => [node.id, node]));
      const byFunction = new Map();
      for (let i = 0; i < (cpu.samples?.length ?? 0); i++) {
        const frame = nodes.get(cpu.samples[i]).callFrame;
        const key = `${frame.url}:${frame.functionName}:${frame.lineNumber + 1}`;
        byFunction.set(key, (byFunction.get(key) ?? 0) + (cpu.timeDeltas?.[i] ?? 0));
      }
      const sourceById = new Map();
      const visit = (node) => {
        sourceById.set(node.id, node.callFrame);
        for (const child of node.children) visit(child);
      };
      visit(allocations.head);
      const allocationBySource = new Map();
      for (const sample of allocations.samples) {
        const frame = sourceById.get(sample.nodeId);
        const key = `${frame?.url}:${frame?.functionName}`;
        allocationBySource.set(key, (allocationBySource.get(key) ?? 0) + sample.size);
      }
      const record = {
        name,
        wallMs,
        result,
        before,
        after: await metrics(),
        cpuSampleIntervalsUsByLeaf: [...byFunction].sort((a, b) => b[1] - a[1]).slice(0, 40),
        sampledAllocationBytes: allocations.samples.reduce((sum, sample) => sum + sample.size, 0),
        allocationBySource: [...allocationBySource].sort((a, b) => b[1] - a[1]).slice(0, 40)
      };
      report.actions.push(record);
      await writeFile(resolve(out, `${name}-cpu.json`), JSON.stringify(cpu));
      await writeFile(resolve(out, `${name}-allocations.json`), JSON.stringify(allocations));
      await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
    };
    for (let repetition = 0; repetition < 5; repetition++) {
      const label = repetition === 0 ? "cold" : `warm-${repetition}`;
      await collect(`materialize-${label}`, () =>
        page.evaluate(() => {
          const start = performance.now();
          const capture = window.rendererDevTools.capture();
          return {
            frames: capture.frames.length,
            wallMs: performance.now() - start,
            heap: performance.memory?.usedJSHeapSize ?? null
          };
        })
      );
      await collect(`opfs-${label}`, () =>
        page.evaluate(
          async (moduleUrl) => {
            const { streamExport } = await import(moduleUrl);
            const directory = await navigator.storage.getDirectory();
            const file = await directory.getFileHandle("capture.json", { create: true });
            let heapPeak = performance.memory?.usedJSHeapSize ?? null;
            const stats = await streamExport(
              window.rendererDevTools.exportJson(),
              await file.createWritable(),
              () => false,
              () => {
                heapPeak = Math.max(heapPeak ?? 0, performance.memory?.usedJSHeapSize ?? 0);
              }
            );
            const saved = await file.getFile();
            const bytes = await saved.arrayBuffer();
            const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
              .map((v) => v.toString(16).padStart(2, "0"))
              .join("");
            return {
              stats,
              bytes: saved.size,
              sha256: digest,
              observedWholePageJsHeapPeakBytes: heapPeak,
              totalPeakBytes: null
            };
          },
          "/@fs/" + root.replaceAll("\\", "/") + "/OEngine/src/devtools-ui/ExportDownload.ts"
        )
      );
      const opfs = report.actions.at(-1).result;
      assert.equal(opfs.sha256, report.artifact.sha256);
      await page.waitForTimeout(5100);
      await collect(`blob-${label}`, async () => {
        // No synthetic activation: exercise the actual Blob branch without replacing browser APIs.
        const downloadEvent = page.waitForEvent("download");
        await cdp.send("Runtime.evaluate", {
          userGesture: false,
          expression: `document.querySelector('[aria-label="EEngine DevTools"]').shadowRoot.querySelector('button[data-action="Export JSON"]').click()`
        });
        const download = await downloadEvent;
        const path = resolve(out, `blob-${label}.json`);
        await download.saveAs(path);
        const bytes = await readFile(path);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), report.artifact.sha256);
        return page.evaluate(() => window.rendererDevTools.uiStats().lastExport);
      });
      await collect(`import-compare-${label}`, async () => {
        await button("Clear offline artifacts").click();
        await page
          .getByLabel("Import Capture A", { exact: true })
          .setInputFiles(resolve(out, "capture.json"));
        await page.waitForFunction(() =>
          document
            .querySelector('[aria-label="EEngine DevTools"]')
            .shadowRoot.textContent.includes("A: 128 frames")
        );
        await page
          .getByLabel("Import Capture B", { exact: true })
          .setInputFiles(resolve(out, "capture.json"));
        await page.waitForFunction(() =>
          document
            .querySelector('[aria-label="EEngine DevTools"]')
            .shadowRoot.textContent.includes("B: 128 frames")
        );
        await button("Compare A → B").click();
        await page.waitForFunction(() =>
          document.querySelector('[aria-label="EEngine DevTools"]').shadowRoot.textContent.includes("p95")
        );
        return page.evaluate(() => window.rendererDevTools.uiStats());
      });
    }
    // One explicit retained artifact in this validation page, never a production history.
    await page.evaluate(
      async (moduleUrl) => {
        window.q2Offline = { capture: window.rendererDevTools.capture(), module: await import(moduleUrl) };
      },
      "/@fs/" + root.replaceAll("\\", "/") + "/OEngine/src/devtools/index.ts"
    );
    for (let index = 0; index < 5; index++) {
      for (const name of ["validate", "compare", "trace-directory"]) {
        await collect(`in-page-${name}-${index}`, () =>
          page.evaluate((name) => {
            const { capture, module } = window.q2Offline;
            const start = performance.now();
            let result;
            if (name === "validate")
              result = { frames: module.validateCaptureDocument(capture).frames.length };
            if (name === "compare") result = { rows: module.compareCaptures(capture, capture).rows.length };
            if (name === "trace-directory") result = { files: module.exportCaptureTraces(capture).length };
            return {
              wallMs: performance.now() - start,
              heap: performance.memory?.usedJSHeapSize ?? null,
              result
            };
          }, name)
        );
      }
    }
    await page.evaluate(() => {
      delete window.q2Offline;
    });
    // Separate validation/import/DOM costs above from the public comparator (which validates again).
    report.comparator = await page.evaluate(
      async (moduleUrl) => {
        const { compareCaptures, validateCaptureDocument } = await import(moduleUrl);
        const capture = window.rendererDevTools.capture();
        validateCaptureDocument(capture);
        const samples = [];
        for (let index = 0; index < 5; index++) {
          const start = performance.now();
          const result = compareCaptures(capture, capture);
          samples.push({ index, wallMs: performance.now() - start, rows: result.rows.length });
        }
        return { scope: "validated artifact already materialized; comparator call only", samples };
      },
      "/@fs/" + root.replaceAll("\\", "/") + "/OEngine/src/devtools/index.ts"
    );
    report.realFileFailures = await page.evaluate(
      async (moduleUrl) => {
        const { streamExport } = await import(moduleUrl);
        const dir = await navigator.storage.getDirectory();
        const file = await dir.getFileHandle("failure.json", { create: true });
        const results = {};
        const closed = await file.createWritable();
        await closed.close();
        try {
          await streamExport(
            ["not-published"],
            closed,
            () => false,
            () => {}
          );
        } catch (error) {
          results.closedSink = {
            name: error.name,
            message: error.message,
            causes: error.errors?.map((e) => e.name) ?? []
          };
        }
        const sink = await file.createWritable();
        const before = await (await file.getFile()).text();
        let disposed = false;
        function* chunks() {
          yield "partial";
          disposed = true;
          yield "never-published";
        }
        try {
          await streamExport(
            chunks(),
            sink,
            () => disposed,
            () => {}
          );
        } catch (error) {
          results.disposed = { name: error.name, message: error.message };
        }
        results.originalPreserved = (await (await file.getFile()).text()) === before;
        return results;
      },
      "/@fs/" + root.replaceAll("\\", "/") + "/OEngine/src/devtools-ui/ExportDownload.ts"
    );
    assert.ok(report.realFileFailures.closedSink);
    assert.ok(report.realFileFailures.disposed);
    assert.equal(report.realFileFailures.originalPreserved, true);
    await button("Clear offline artifacts").click();
    await page.evaluate(() => window.rendererDevTools.disposeUi());
    await cdp.send("HeapProfiler.collectGarbage");
    report.afterClearDisposeGc = await metrics();
    report.osAfter = await osMemory();
  }
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  assert.equal(report.errors.length, 0);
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
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run?.close();
}
console.log(JSON.stringify({ out, accepted: report.accepted, failure: report.failure ?? null }));
