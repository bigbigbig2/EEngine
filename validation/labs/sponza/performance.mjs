import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";

const root = resolve(import.meta.dirname, "../../..");
const output = resolve(root, ".local/validation/sponza-perf-" + (process.env.SPONZA_RUN ?? Date.now()));
await mkdir(output, { recursive: true });
const width = Number(process.env.SPONZA_WIDTH ?? 1280),
  height = (width * 9) / 16;
const result = {
  passed: false,
  scope: "Exploratory complete-scene performance attribution, no quality reduction or formal speed claim",
  errors: [],
  runs: [],
  thermal: [],
  warm: []
};
let server, chrome, page;
const save = () => writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
function telemetry(label) {
  let value;
  try {
    value = execFileSync(
      "nvidia-smi",
      [
        "--query-gpu=timestamp,name,memory.used,temperature.gpu,clocks.gr,clocks.mem,utilization.gpu,power.draw,clocks_event_reasons.sw_thermal_slowdown",
        "--format=csv"
      ],
      { encoding: "utf8", windowsHide: true }
    );
  } catch (error) {
    value = String(error);
  }
  result.thermal.push({ label, value });
}
try {
  const config = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve(root, "examples/integrated/sponza/vite.config.ts")
  );
  server = await createServer({
    ...config.config,
    configFile: false,
    server: {
      ...config.config.server,
      host: "127.0.0.1",
      port: 5194,
      strictPort: true,
      watch: null,
      hmr: false,
      open: false
    }
  });
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  page = chrome.page;
  await page.setViewportSize({ width, height });
  page.on("pageerror", (error) => result.errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  await page.addInitScript(() => {
    const allocations = (window.sponzaAllocationAudit = {
      recent: [],
      live: 0,
      peak: 0,
      count: 0,
      labels: {}
    });
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await request.apply(this, args);
      const create = device.createBuffer.bind(device);
      device.createBuffer = (descriptor) => {
        allocations.recent.push({ label: descriptor.label, bytes: descriptor.size, live: allocations.live });
        if (allocations.recent.length > 30) allocations.recent.shift();
        const buffer = create(descriptor);
        allocations.live += descriptor.size;
        allocations.peak = Math.max(allocations.peak, allocations.live);
        allocations.count++;
        const row = (allocations.labels[descriptor.label] ??= { count: 0, bytes: 0 });
        row.count++;
        row.bytes += descriptor.size;
        const destroy = buffer.destroy.bind(buffer);
        let destroyed = false;
        buffer.destroy = () => {
          if (!destroyed) {
            allocations.live -= descriptor.size;
            row.count--;
            row.bytes -= descriptor.size;
            destroyed = true;
          }
          destroy();
        };
        return buffer;
      };
      return device;
    };
  });
  const supportReplay = process.env.SPONZA_SUPPORT_REPLAY === "1";
  const replay = process.env.SPONZA_QUERY_REPLAY === "1" || supportReplay;
  let injected = await readFile(new URL("./performance-instrument.mjs", import.meta.url), "utf8");
  if (supportReplay)
    injected += await readFile(new URL("./support-replay-instrument.mjs", import.meta.url), "utf8");
  else if (replay)
    injected += await readFile(new URL("./query-replay-instrument.mjs", import.meta.url), "utf8");
  injected = injected.replaceAll("__ROOT__", root.replaceAll("\\", "/"));
  await page.route("**/integrated/sponza/main.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + injected });
  });
  telemetry("before");
  result.environment = { width, height, chromeVersion: chrome.chromeVersion, queryReplay: replay };
  await page.goto("http://127.0.0.1:5194/integrated/sponza/index.html?paused&devtools=0", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => {
      const s = window.sponzaDemo?.report();
      if (s?.failure) throw Error(s.failure);
      return s?.ready && !!window.sponzaPerformance;
    },
    null,
    { timeout: 300000 }
  );
  result.initial = await page.evaluate(() => window.sponzaDemo.report());
  for (let i = 0; i < (replay ? 4 : 60); i++) {
    const row = await page.evaluate(async () => {
      const start = performance.now();
      await window.sponzaDemo.frames(32);
      const r = window.sponzaDemo.report();
      return {
        elapsedMs: performance.now() - start,
        frame: r.frame,
        phase: r.refinement,
        vt: r.texture?.virtual,
        gi: r.scgi,
        memory: r.memory
      };
    });
    result.warm.push(row);
    console.log(
      JSON.stringify({
        phase: "warm",
        frame: row.frame,
        elapsedMs: row.elapsedMs,
        vtPending: row.vt?.pending,
        queryBytes: row.gi?.queryBytes
      })
    );
    if (i === 0) {
      result.coldProbe = await page.evaluate(() => window.sponzaPerformance.measure(2, true));
      await save();
      console.log(
        JSON.stringify({ phase: "cold-probe", passes: result.coldProbe.commands.map((c) => c.passes.length) })
      );
    }
    if (i % 5 === 0) {
      telemetry("warm-" + row.frame);
      await save();
    }
    if (row.phase?.phase === "view-settled") break;
  }
  result.warmState = await page.evaluate(() => window.sponzaDemo.report());
  if (!replay) assert.equal(result.warmState.refinement.phase, "view-settled");
  await page.screenshot({ path: resolve(output, "baseline.png") });
  const run = async (name, settings, warm = 8) => {
    console.log(name);
    telemetry(name + "-before");
    await page.evaluate((v) => window.sponzaPerformance.configure(v), settings);
    await page.evaluate((n) => window.sponzaDemo.frames(n), warm);
    const normal = await page.evaluate(() => window.sponzaPerformance.measure(12, false));
    const row = { name, settings, normal, gpu: null };
    result.runs.push(row);
    await save();
    const gpu = (row.gpu = await page.evaluate(() => window.sponzaPerformance.measure(8, true)));
    telemetry(name + "-after");
    await save();
    assert.equal(gpu.report.failure, null);
    assert.deepEqual(gpu.report.gpuErrors, []);
    console.log(
      JSON.stringify({
        name,
        wallPerFrame: normal.elapsedMs / normal.submitted,
        passes: gpu.commands
          .filter((c) => c.gpuSpanMs)
          .map((c) => [c.gpuSpanMs, c.gpuPassSumMs, c.passes.length])
      })
    );
  };
  if (supportReplay) {
    result.supportReplay = await page.evaluate(
      (fullMatrix) => window.sponzaSupportReplay({ fullMatrix }),
      process.env.SPONZA_SUPPORT_MATRIX === "1"
    );
  } else if (replay) {
    result.queryReplay = await page.evaluate(
      (diagnostics) =>
        window.sponzaQueryReplay(diagnostics ? { diagnostics: true, sizes: [1024, 8192, 32768] } : {}),
      process.env.SPONZA_QUERY_DIAGNOSTICS === "1"
    );
  } else {
    result.realtimeBaseline = await page.evaluate(() => window.sponzaPerformance.realtime(5000));
    await run("all-default", { gi: true, ao: true, ssr: true, vsm: true, fsr: true });
    if (process.env.SPONZA_R13_Q !== "1") {
      await run("without-gi", { gi: false });
      await run("without-gi-ssr", { ssr: false });
      await run("native-aa-only", { ao: false, vsm: false });
      await run("native-no-aa", { fsr: false });
      await run("default-repeat", { gi: true, ao: true, ssr: true, vsm: true, fsr: true }, 64);
      // Diagnostic batching changes capacity only: identical patch/sample budgets,
      // full ray/coverage work, no production preset edit or lower quality claim.
      await page.evaluate(() =>
        window.sponzaPerformance.renderer().setSurfaceCacheGiSettings({ batchRays: 8192 })
      );
      await run("same-quality-batch8192", {}, 12);
      await page.evaluate(() =>
        window.sponzaPerformance.renderer().setSurfaceCacheGiSettings({ batchRays: 1024 })
      );
      await run("default-restored", {}, 8);
    }
  }
  assert.deepEqual(result.errors, []);
  result.measurementsComplete = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  if (page) {
    try {
      result.failedState = await page.evaluate(() => window.sponzaDemo?.report());
      result.allocations = await page.evaluate(() => window.sponzaAllocationAudit);
    } catch {}
  }
  throw error;
} finally {
  telemetry("end");
  if (page) {
    try {
      await page.evaluate(() => window.sponzaDemo?.release());
      result.released = await page.evaluate(() => window.sponzaDemo?.report());
      const teardown = result.released.teardown;
      assert.equal(teardown.textureOwnerZero, true);
      assert.equal(teardown.geometry.totalBytes, 0);
      assert.equal(teardown.accountingAfterDestroy.totalBytes, 0);
      assert.deepEqual(result.errors, []);
      result.passed = result.measurementsComplete === true;
    } catch (error) {
      result.releaseError = String(error);
      process.exitCode = 1;
    }
  }
  await save();
  await chrome?.close();
  await server?.close();
  console.log(output);
}
