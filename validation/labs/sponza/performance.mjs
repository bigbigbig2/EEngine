import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { sourceIdentity } from "../../../tools/test-build.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";

const root = resolve(import.meta.dirname, "../../..");
const output = resolve(root, ".local/validation/sponza-perf-" + (process.env.SPONZA_RUN ?? Date.now()));
await mkdir(output, { recursive: true });
const width = Number(process.env.SPONZA_WIDTH ?? 1280),
  height = (width * 9) / 16;
const result = {
  sourceSha256: await sourceIdentity(),
  passed: false,
  scope: "Exploratory complete-scene performance attribution; quality budgets are explicit per run, no formal speed claim",
  errors: [],
  runs: [],
  thermal: [],
  warm: []
};
result.revision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true
}).trim();
result.sourceDiffSha256 = createHash("sha256")
  .update(execFileSync("git", ["diff", "--", "engine/src"], { cwd: root, windowsHide: true }))
  .digest("hex");
assert.ok(!process.env.SPONZA_BASELINE,
  "Partial R13 owner replay retired with R14; use its complete historical checkout, not mixed production modules");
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
  try {
    result.thermal.at(-1).system = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "$o=Get-CimInstance Win32_OperatingSystem; $g=(Get-Counter '\\GPU Adapter Memory(*)\\*').CounterSamples | Select-Object InstanceName,Path,CookedValue; @{FreePhysicalKiB=$o.FreePhysicalMemory;FreeCommitKiB=$o.FreeVirtualMemory;GpuMemory=$g} | ConvertTo-Json -Depth 4 -Compress"
      ],
      { encoding: "utf8", windowsHide: true }
    );
  } catch (error) {
    result.thermal.at(-1).system = String(error);
  }
}
try {
  const config = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve(root, "examples/integrated/sponza/vite.config.ts")
  );
  server = await createServer({
    ...config.config,
    configFile: false,
    plugins: config.config.plugins,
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
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(process.env.SPONZA_GC_DIAGNOSTIC === "1" ? ["--js-flags=--expose-gc"] : [])]
  });
  page = chrome.page;
  await page.setViewportSize({ width, height });
  page.on("pageerror", (error) => result.errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  await page.addInitScript((root) => {
    const allocations = (window.sponzaAllocationAudit = {
      recent: [],
      live: 0,
      peak: 0,
      count: 0,
      labels: {}, textureLive: 0, texturePeak: 0, textureCount: 0, textureLabels: {}
    });
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await request.apply(this, args);
      const { estimateTextureBytes } = await import(`/@fs/${root}/engine/src/gpu/ResourceAccounting.ts`);
      const createTexture = device.createTexture.bind(device);
      device.createTexture = (descriptor) => {
        const texture = createTexture(descriptor);
        const bytes = estimateTextureBytes({ width: texture.width, height: texture.height, depthOrArrayLayers: texture.depthOrArrayLayers, format: texture.format, dimension: texture.dimension, mipLevelCount: texture.mipLevelCount, sampleCount: texture.sampleCount });
        allocations.textureLive += bytes;
        allocations.texturePeak = Math.max(allocations.texturePeak, allocations.textureLive);
        allocations.textureCount++;
        const row = (allocations.textureLabels[descriptor.label] ??= { count: 0, bytes: 0 });
        row.count++; row.bytes += bytes;
        const destroy = texture.destroy.bind(texture);
        let destroyed = false;
        texture.destroy = () => {
          if (!destroyed) {
            allocations.textureLive -= bytes; row.bytes -= bytes; row.count--; destroyed = true;
          }
          destroy();
        };
        return texture;
      };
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
  }, root.replaceAll("\\", "/"));
  assert.notEqual(process.env.SPONZA_SUPPORT_REPLAY, "1", "R13 bin/occupancy replay is retired with its production representation; use the historical revision for those experiments");
  const replay = process.env.SPONZA_QUERY_REPLAY === "1";
  let injected = await readFile(new URL("./performance-instrument.mjs", import.meta.url), "utf8");
  if (replay)
    injected += await readFile(new URL("./query-replay-instrument.mjs", import.meta.url), "utf8");
  injected = injected.replaceAll("__ROOT__", root.replaceAll("\\", "/"));
  await page.route("**/integrated/sponza/main.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + injected });
  });
  telemetry("before");
  result.environment = {
    width,
    height,
    chromeVersion: chrome.chromeVersion,
    queryReplay: replay,
    source: "Current complete working tree",
    timestampMode: "complete-frame/2-query"
  };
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
  if (process.env.SPONZA_R14 === "1") {
    result.environment.source = "R14 complete current production closure";
    result.environment.qualityScope = "Full original scene/materials; receiver/update budgets are explicit profile tradeoffs";
    for (const [name, settings] of [
      ["low-budget", { gi: true, screenDivisor: 4, updates: 512, hemisphereSamples: 1, patches: 16384 }],
      ["balanced", { gi: true, screenDivisor: 4, updates: 2048, hemisphereSamples: 2, patches: 16384 }],
      ["half-high-update", { gi: true, screenDivisor: 2, updates: 4096, hemisphereSamples: 2, patches: 16384 }],
      ["quality", { gi: true, screenDivisor: 2, updates: 4096, hemisphereSamples: 4, patches: 32768 }],
      ["without-gi", { gi: false }]
    ]) {
      await page.evaluate((value) => window.sponzaPerformance.configure(value), settings);
      await page.evaluate(() => window.sponzaDemo.frames(128));
      const sample = await page.evaluate(() => window.sponzaPerformance.measure(32, "coarse"));
      assert.equal(sample.report.failure, null);
      assert.deepEqual(sample.report.gpuErrors, []);
      assert.equal(sample.report.refinement.phase, "view-settled");
      result.runs.push({ name, settings, sample });
      telemetry(name);
      await save();
      await page.screenshot({ path: resolve(output, name + ".png") });
    }
    await page.evaluate(() => window.sponzaPerformance.configure({ gi: true, screenDivisor: 4, updates: 2048, hemisphereSamples: 2, patches: 16384 }));
    await page.evaluate(() => window.sponzaDemo.frames(32));
    result.attribution = await page.evaluate(() => window.sponzaPerformance.measure(8, true));
    result.multiView = await page.evaluate(() => window.sponzaPerformance.multiView());
    assert.equal(await sourceIdentity(), result.sourceSha256, "production sources stayed frozen");
    result.measurementsComplete = true;
  } else if (process.env.SPONZA_R13_I === "1") {
    result.thermalBlocks = [];
    for (let block = 0; block < 6; block++) {
      await page.evaluate(() => window.sponzaDemo.frames(32));
      telemetry("thermal-soak-" + block);
    }
    result.steady = [];
    for (let block = 0; block < 4; block++) {
      const sample = await page.evaluate(() => window.sponzaPerformance.measure(32, "coarse"));
      result.steady.push(sample);
      telemetry("steady-" + block);
      await save();
    }
    result.attribution = await page.evaluate(() => window.sponzaPerformance.measure(8, true));
    console.log("attribution complete");
    result.beforeResize = await page.evaluate(() => window.sponzaDemo.report());
    result.allocationsBeforeResize = await page.evaluate(() => window.sponzaAllocationAudit);
    await save();
    // Reproduce the original transition after Gather and camera movement, not
    // the cheaper cold-1080 allocation sequence.
    await page.evaluate(() => window.sponzaPerformance.configure({ gather: true }));
    await page.evaluate(() => window.sponzaDemo.frames(16));
    console.log("Gather 720 warm complete");
    result.gather720 = await page.evaluate(() => window.sponzaPerformance.measure(16, "coarse"));
    telemetry("gather720");
    await save();
    await page.evaluate(() => window.sponzaPerformance.configure({ gather: false }));
    for (let i = 0; i < 12; i++) {
      await page.evaluate((t) => window.sponzaDemo.setCamera([-9 + t * 0.12, 5, 3.5], [5, 2, 0], false), i);
      await page.evaluate(() => window.sponzaDemo.frames(1));
    }
    await page.evaluate(() => window.sponzaDemo.viewpoint("atrium"));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForFunction(() => window.sponzaDemo.report().viewport.width === 1920);
    result.resizeBoundary = await page.evaluate(() => window.sponzaDemo.report());
    if (process.env.SPONZA_GC_DIAGNOSTIC === "1") {
      result.forcedGcDiagnostic = true;
      await page.evaluate(() => { window.gc(); });
      telemetry("forced-gc-before-1080");
    }
    console.log("resize boundary");
    await save();
    await page.evaluate(() => window.sponzaDemo.frames(48));
    result.afterResize = await page.evaluate(() => window.sponzaDemo.report());
    result.allocationsAfterResize = await page.evaluate(() => window.sponzaAllocationAudit);
    result.resizeSample = await page.evaluate(() => window.sponzaPerformance.measure(32, "coarse"));
    telemetry("resize1080");
    await save();
    await page.screenshot({ path: resolve(output, "1080.png") });
    await page.evaluate(() => window.sponzaPerformance.configure({ gather: true }));
    await page.evaluate(() => window.sponzaDemo.frames(32));
    result.gather1080 = await page.evaluate(() => window.sponzaPerformance.measure(32, "coarse"));
    telemetry("gather1080");
    await save();
    await page.screenshot({ path: resolve(output, "1080-gather.png") });
    if (process.env.SPONZA_MULTI_VIEW === "1") {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.waitForFunction(() => window.sponzaDemo.report().viewport.width === 1280);
      await page.evaluate(() => window.sponzaDemo.frames(16));
      result.multiView = await page.evaluate(() => window.sponzaPerformance.multiView());
    }
    result.measurementsComplete = true;
    assert.deepEqual(result.errors, []);
  } else {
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
    if (replay) {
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
  }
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
      result.finalAllocations = await page.evaluate(() => window.sponzaAllocationAudit);
      const teardown = result.released.teardown;
      assert.equal(teardown.textureOwnerZero, true);
      assert.equal(teardown.geometry.totalBytes, 0);
      assert.equal(teardown.accountingAfterDestroy.totalBytes, 0);
      assert.equal(result.finalAllocations.live, 0);
      assert.equal(result.finalAllocations.textureLive, 0);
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
