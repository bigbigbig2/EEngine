import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir, stat, readdir, copyFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, extname, relative } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const runFile = promisify(execFile);
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}
const root = resolve(import.meta.dirname, "../..");
const demo = "examples/integrated/dungeon-warkarma-texture-compression";
const out = resolve(root, option("out", ".local/validation/dungeon-performance-2026-10-10"));
const frames = Number(option("frames", "120"));
const nativeCostSlice = option("native-slice", null);
const geometrySettled = args.includes("--geometry-settled");
const vsmDemandDiagnostics = args.includes("--vsm-demand-diagnostics");
const gpuSampleInterval = Number(option("gpu-sample-interval", "4"));
const movementAudit = args.includes("--movement-audit");
const observerMode = option("observer-mode", "periodic");
if (observerMode !== "periodic" && observerMode !== "low-tax") {
  throw new Error("--observer-mode must be periodic or low-tax");
}
const temperatureOption = option("pre-window-temperature", null);
const preWindowTemperature = temperatureOption === null ? null : Number(temperatureOption);
if (
  preWindowTemperature !== null &&
  (!Number.isFinite(preWindowTemperature) ||
    preWindowTemperature < 40 ||
    preWindowTemperature > 90 ||
    observerMode !== "low-tax")
) {
  throw new Error(
    "--pre-window-temperature requires low-tax observers and a temperature from 40 through 90 Celsius"
  );
}
if (
  ["--audit", "--temporal-capture", "--shader-capture", "--movement-audit", "--camera-search"].some((flag) =>
    args.includes(flag)
  )
) {
  throw new Error(
    "Private GPU audit/history interception is retired. Use an independent GPU oracle; richer production metrics belong to DevTools Stage 3."
  );
}
if (
  !Number.isSafeInteger(frames) ||
  frames < 1 ||
  frames > 512 ||
  !Number.isSafeInteger(gpuSampleInterval) ||
  gpuSampleInterval < 1
) {
  throw new RangeError("Invalid bounded capture frames or cadence");
}
if (nativeCostSlice !== null && !/^(?:[A-G]|B0|K)$/.test(nativeCostSlice))
  throw new Error("--native-slice must be A through G, B0 or K (Resolve query keys); embedded Q0 is retired");
if (vsmDemandDiagnostics && nativeCostSlice !== null && nativeCostSlice !== "G")
  throw new Error("VSM statistics require full native shading");
const scenarios = args.includes("--load-only")
  ? []
  : option(
      "scenarios",
      "normal-1,normal-2,normal-3,coarse,full,no-vsm,pcf-1,no-fsr,scale-75,scale-50,ao-on,bloom-on,baseline-repeat"
    )
      .split(",")
      .filter(Boolean);
await mkdir(out, { recursive: true });
const sourceFiles = execFileSync("rg", ["--files", "OEngine/src", demo], { cwd: root, encoding: "utf8" })
  .trim()
  .split(/\r?\n/)
  .filter((p) => /\.(ts|mjs|html|css)$/.test(p) && !/[\\/]dist[\\/]/.test(p));
const fingerprint = {};
for (const p of sourceFiles)
  fingerprint[p.replaceAll("\\", "/")] = createHash("sha256")
    .update(await readFile(resolve(root, p)))
    .digest("hex");
const explicitDist = option("dist", null);
const buildProvenance = explicitDist
  ? JSON.parse(await readFile(resolve(root, explicitDist, "build-provenance.json"), "utf8"))
  : null;
await writeFile(
  resolve(out, "source-fingerprint.json"),
  JSON.stringify(buildProvenance?.sources ?? fingerprint, null, 2)
);
const manifest = JSON.parse(
  await readFile(resolve(root, demo, "assets/playground-cooked/scene.materials.json"), "utf8")
);
const modelManifest = JSON.parse(
  await readFile(resolve(root, demo, "assets/cooked/scene.materials.json"), "utf8")
);
function modelBounds(glb) {
  const { mat4, vec3 } = createRequire(resolve(root, "OEngine/package.json"))("gl-matrix");
  const source = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)));
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  function visit(index, parent) {
    const n = source.nodes[index],
      local =
        n.matrix ??
        mat4.fromRotationTranslationScale(
          mat4.create(),
          n.rotation ?? [0, 0, 0, 1],
          n.translation ?? [0, 0, 0],
          n.scale ?? [1, 1, 1]
        ),
      world = mat4.multiply(mat4.create(), parent, local);
    for (const p of source.meshes[n.mesh]?.primitives ?? []) {
      const b = source.accessors[p.attributes.POSITION];
      for (let corner = 0; corner < 8; corner++) {
        const v = vec3.transformMat4(
          vec3.create(),
          [0, 1, 2].map((a) => (corner & (1 << a) ? b.max : b.min)[a]),
          world
        );
        for (let a = 0; a < 3; a++) {
          min[a] = Math.min(min[a], v[a]);
          max[a] = Math.max(max[a], v[a]);
        }
      }
    }
    for (const child of n.children ?? []) visit(child, world);
  }
  for (const node of source.scenes[source.scene ?? 0].nodes) visit(node, mat4.create());
  return {
    min,
    max,
    center: min.map((v, a) => (v + max[a]) / 2),
    radius: Math.hypot(...max.map((v, a) => (v - min[a]) / 2))
  };
}
const report = {
  schema: "dungeon-performance-diagnostic-v2",
  accepted: false,
  startedAt: new Date().toISOString(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirtyPaths: execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" }).trim(),
  buildProvenance,
  options: {
    frames,
    scenarios,
    width: 1920,
    height: 1080,
    headless: !args.includes("--headed"),
    geometryMiB: option("geometryMiB", null),
    movementAudit,
    observerMode,
    preWindowTemperature
  },
  manifest,
  captures: [],
  errors: [],
  sensors: [],
  osSamples: [],
  processSamples: [],
  coolingWindows: [],
  network: []
};
// Built example, HTTP Range and isolation headers match the development host.
const dist = resolve(root, explicitDist ?? `${demo}/dist`);
await mkdir(resolve(out, "maps"), { recursive: true });
const buildFingerprint = {};
for (const name of await readdir(resolve(dist, "assets"))) {
  if (!/\.(js|css|map)$/.test(name)) continue;
  buildFingerprint[name] = createHash("sha256")
    .update(await readFile(resolve(dist, "assets", name)))
    .digest("hex");
  if (name.endsWith(".map")) await copyFile(resolve(dist, "assets", name), resolve(out, "maps", name));
}
await writeFile(resolve(out, "build-fingerprint.json"), JSON.stringify(buildFingerprint, null, 2));
if (buildProvenance && JSON.stringify(buildFingerprint) !== JSON.stringify(buildProvenance.outputs)) {
  throw new Error("Explicit diagnostic build changed after its provenance was recorded");
}
const server = createServer(async (req, res) => {
  try {
    const path = resolve(dist, "." + decodeURIComponent(new URL(req.url, "http://localhost").pathname));
    if (relative(dist, path).startsWith("..")) {
      res.writeHead(403).end();
      return;
    }
    const info = await stat(path);
    if (!info.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader(
      "Content-Type",
      {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".json": "application/json",
        ".wasm": "application/wasm"
      }[extname(path)] ?? "application/octet-stream"
    );
    let start = 0,
      end = info.size - 1,
      status = 200;
    if (req.headers.range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if (!m) {
        res.writeHead(416).end();
        return;
      }
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), end) : end;
      status = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
    }
    res.setHeader("Content-Length", end - start + 1);
    res.writeHead(status);
    if (req.method === "HEAD") res.end();
    else createReadStream(path, { start, end }).pipe(res);
  } catch (error) {
    res.writeHead(404).end(String(error));
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
let run, browserCdp, pageCdp, sensorTimer, osTimer, processTimer, sensorProcess, sensorStopped;
const sensorQuery =
  "uuid,name,driver_version,temperature.gpu,utilization.gpu,utilization.memory,clocks.current.graphics,clocks.current.memory,power.draw,pstate,clocks_event_reasons.sw_thermal_slowdown,clocks_event_reasons.hw_thermal_slowdown,clocks_event_reasons.hw_power_brake_slowdown,clocks_event_reasons.sw_power_cap,memory.used,memory.total";
const sensorFields = [
  "uuid",
  "name",
  "driver",
  "temperatureC",
  "gpuUtilPercent",
  "memoryUtilPercent",
  "graphicsMHz",
  "memoryMHz",
  "powerW",
  "pstate",
  "swThermal",
  "hwThermal",
  "powerBrake",
  "powerCap",
  "memoryUsedMiB",
  "memoryTotalMiB"
];
let scenario = "before-browser",
  sensorBusy = false,
  osBusy = false,
  procBusy = false,
  processIds = [];
async function sensor() {
  if (sensorBusy) return;
  sensorBusy = true;
  const at = Date.now(),
    phase = scenario;
  try {
    const { stdout } = await runFile(
      "nvidia-smi",
      [`--query-gpu=${sensorQuery}`, "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 6000 }
    );
    const values = stdout
      .trim()
      .split(",")
      .map((v) => v.trim());
    report.sensors.push({
      at,
      end: Date.now(),
      scenario: phase,
      ...Object.fromEntries(
        sensorFields.map((k, i) => [k, /^[\d.]+$/.test(values[i]) ? Number(values[i]) : values[i]])
      )
    });
  } catch (e) {
    report.sensors.push({ at, scenario: phase, error: String(e) });
  } finally {
    sensorBusy = false;
  }
}
function startContinuousSensors() {
  // One diagnostic observer process, rather than launching driver/OS helpers
  // during every target window. Raw samples stay on the host clock domain.
  sensorProcess = spawn(
    "nvidia-smi",
    [`--query-gpu=timestamp,${sensorQuery}`, "--format=csv,noheader,nounits", "--loop-ms=250"],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  let pending = "";
  sensorStopped = new Promise((resolveStopped) => sensorProcess.once("close", resolveStopped));
  sensorProcess.on("error", (error) =>
    report.errors.push({ observer: "continuous-gpu-sensor", error: String(error) })
  );
  sensorProcess.stderr.on("data", (chunk) =>
    report.errors.push({ observer: "continuous-gpu-sensor", error: String(chunk) })
  );
  sensorProcess.stdout.on("data", (chunk) => {
    pending += chunk.toString();
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (!line) continue;
      const values = line.split(",").map((value) => value.trim());
      if (values.length !== sensorFields.length + 1) {
        report.errors.push({ observer: "continuous-gpu-sensor", error: `Unexpected sensor record: ${line}` });
        continue;
      }
      report.sensors.push({
        at: Date.now(),
        scenario,
        mode: "continuous-250ms",
        sampledAt: values[0],
        ...Object.fromEntries(
          sensorFields.map((key, index) => {
            const value = values[index + 1];
            return [key, /^[\d.]+$/.test(value) ? Number(value) : value];
          })
        )
      });
    }
  });
}
async function processes() {
  if (!browserCdp || procBusy) return;
  procBusy = true;
  try {
    const info = await browserCdp.send("SystemInfo.getProcessInfo");
    processIds = info.processInfo.map((p) => p.id);
    report.processSamples.push({ at: Date.now(), scenario, ...info });
  } catch (e) {
    report.errors.push({ observer: "process-info", error: String(e) });
  } finally {
    procBusy = false;
  }
}
async function osMemory() {
  if (osBusy || !processIds.length) return;
  osBusy = true;
  const at = Date.now(),
    phase = scenario;
  try {
    const cmd = `$ids = @(${processIds.join(",")}); $ps = @(Get-Process -Id $ids -ErrorAction SilentlyContinue | Select-Object Id,CPU,WorkingSet64,PrivateMemorySize64,VirtualMemorySize64); $gp = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | Where-Object { $_.Name -match '^pid_(\\d+)_' -and $ids -contains [int]$Matches[1] } | Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted); @{ processes=$ps; gpuProcessMemory=$gp } | ConvertTo-Json -Depth 5 -Compress`;
    const { stdout } = await runFile("powershell", ["-NoProfile", "-Command", cmd], {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 1024 ** 2
    });
    report.osSamples.push({ at, end: Date.now(), scenario: phase, ...JSON.parse(stdout) });
  } catch (e) {
    report.osSamples.push({ at, scenario: phase, error: String(e) });
  } finally {
    osBusy = false;
  }
}
async function metrics() {
  return {
    at: Date.now(),
    ...(await pageCdp.send("Performance.getMetrics")),
    heap: await run.page.evaluate(() =>
      performance.memory
        ? {
            used: performance.memory.usedJSHeapSize,
            total: performance.memory.totalJSHeapSize,
            limit: performance.memory.jsHeapSizeLimit
          }
        : null
    )
  };
}
async function control(id, value, checkbox = false) {
  await run.page.locator(`#${id}`).evaluate(
    (el, [v, check]) => {
      if (check) el.checked = v;
      else el.value = String(v);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [value, checkbox]
  );
}
try {
  await sensor();
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: report.options.headless,
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--enable-dawn-features=allow_unsafe_apis",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--js-flags=--expose-gc",
      "--enable-precise-memory-info"
    ]
  });
  report.chromeVersion = run.chromeVersion;
  report.transport = run.transport;
  await run.page.setViewportSize({ width: 1920, height: 1080 });
  browserCdp = await run.browser.newBrowserCDPSession();
  pageCdp = await run.context.newCDPSession(run.page);
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  await pageCdp.send("Performance.enable");
  await pageCdp.send("Network.enable");
  await pageCdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  pageCdp.on("Network.requestWillBeSent", (e) =>
    report.network.push({
      type: "request",
      at: Date.now(),
      id: e.requestId,
      url: e.request.url,
      timestamp: e.timestamp
    })
  );
  pageCdp.on("Network.responseReceived", (e) =>
    report.network.push({
      type: "response",
      at: Date.now(),
      id: e.requestId,
      status: e.response.status,
      timing: e.response.timing,
      timestamp: e.timestamp,
      encodedDataLength: e.response.encodedDataLength,
      fromDiskCache: e.response.fromDiskCache
    })
  );
  pageCdp.on("Network.loadingFinished", (e) =>
    report.network.push({
      type: "finished",
      at: Date.now(),
      id: e.requestId,
      timestamp: e.timestamp,
      encodedDataLength: e.encodedDataLength
    })
  );
  run.page.on("pageerror", (e) => report.errors.push({ scenario, type: "page", message: String(e) }));
  run.page.on("console", (m) => {
    if (m.type() === "error") report.errors.push({ scenario, type: "console", message: m.text() });
  });
  await run.page.addInitScript(() => {
    performance.setResourceTimingBufferSize(10000);
    window.__longTasks = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        window.__longTasks.push({ startTime: entry.startTime, duration: entry.duration });
    }).observe({ type: "longtask", buffered: true });
  });
  await processes();
  await osMemory();
  if (observerMode === "low-tax") {
    startContinuousSensors();
  } else {
    sensorTimer = setInterval(sensor, 1500);
    processTimer = setInterval(processes, 2000);
    osTimer = setInterval(osMemory, 6000);
  }
  scenario = "cold-load";
  const loadStart = Date.now();
  const urlObject = new URL(
    `${origin}/integrated/dungeon-warkarma-texture-compression/index.html?performanceCapture=1`
  );
  if (report.options.geometryMiB !== null)
    urlObject.searchParams.set("geometryMiB", report.options.geometryMiB);
  if (nativeCostSlice !== null) urlObject.searchParams.set("nativeCostSlice", nativeCostSlice);
  if (vsmDemandDiagnostics) urlObject.searchParams.set("vsmDemandDiagnostics", "1");
  if (args.includes("--near") && !args.includes("--camera-search")) {
    const b = modelBounds(await readFile(resolve(root, demo, "assets/dungeon_warkarma.glb")));
    const offset = option("cameraOffset", "-7,-2,-7").split(",").map(Number),
      target = b.center.map((v, a) => v + offset[a]),
      distance = b.radius * 2.24 * Number(option("cameraFactor", ".15")),
      position = [0.6, 0.65, 0.466].map((v, a) => target[a] + v * distance);
    urlObject.searchParams.set("performanceCamera", [...position, ...target].join(","));
  }
  const url = urlObject.href;
  if (args.includes("--load-profile")) {
    await pageCdp.send("Profiler.enable");
    await pageCdp.send("Profiler.setSamplingInterval", { interval: 1000 });
    await pageCdp.send("Profiler.start");
  }
  await run.page.goto(url);
  await run.page.waitForFunction(
    () => window.dungeonDemo?.report().failure || window.dungeonDemo?.report().load.fullQualityMs != null,
    null,
    { timeout: 240000, polling: 1000 }
  );
  if (args.includes("--load-profile")) {
    const { profile } = await pageCdp.send("Profiler.stop");
    await writeFile(resolve(out, "load.cpuprofile"), JSON.stringify(profile));
  }
  report.load = {
    start: loadStart,
    end: Date.now(),
    report: await run.page.evaluate(() => window.dungeonDemo.report()),
    metrics: await metrics(),
    longTasks: await run.page.evaluate(() => window.__longTasks),
    resources: await run.page.evaluate(() => performance.getEntriesByType("resource").map((e) => e.toJSON())),
    navigation: await run.page.evaluate(() =>
      performance.getEntriesByType("navigation").map((e) => e.toJSON())
    )
  };
  if (report.load.report.failure) throw new Error(JSON.stringify(report.load.report.failure));
  report.options.nativeCostSlice = nativeCostSlice;
  report.options.geometrySettled = geometrySettled;
  report.options.vsmDemandDiagnostics = vsmDemandDiagnostics;
  report.options.gpuSampleInterval = gpuSampleInterval;
  await run.page.waitForFunction(() => window.rendererDevTools?.status().frame > 0, null, {
    timeout: 240000
  });
  await run.page.evaluate((engine) => window.rendererDevTools.metadata(engine), {
    version: null,
    commit: report.revision,
    dirty: report.dirtyPaths.length > 0
  });
  const defaults = {
    ao: report.load.report.renderState.gtao,
    sssr: report.load.report.renderState.ssr?.enabled,
    temporal: report.load.report.renderState.jitter,
    bloom: report.load.report.renderState.bloom,
    shadows: report.load.report.renderState.vsm,
    hzb: true,
    lateHzb: true,
    renderScale: 1
  };
  for (const name of scenarios) {
    scenario = name;
    const normal = name.startsWith("normal") || name === "baseline-repeat";
    const known =
      normal ||
      [
        "coarse",
        "full",
        "counters",
        "no-vsm",
        "pcf-1",
        "no-fsr",
        "scale-75",
        "scale-50",
        "ao-on",
        "bloom-on"
      ].includes(name);
    if (!known) {
      throw new Error("Unknown scenario " + name);
    }
    await run.page.evaluate((settings) => window.rendererDevTools.setEffects(settings), {
      ...defaults,
      ...(name === "no-vsm" ? { shadows: false } : {}),
      ...(name === "no-fsr" ? { temporal: false } : {}),
      ...(name === "scale-75" ? { renderScale: 0.75 } : {}),
      ...(name === "scale-50" ? { renderScale: 0.5 } : {}),
      ...(name === "ao-on" ? { ao: true } : {}),
      ...(name === "bloom-on" ? { bloom: true } : {})
    });
    await run.page.evaluate(
      (filterMode) => window.rendererDevTools.setVsm({ filterMode }),
      name === "pcf-1" ? "point" : (report.load.report.renderState.vsmSettings?.filterMode ?? "stable-pcf")
    );
    await run.page.evaluate(() => window.rendererDevTools.select({ enabled: false }));
    const beforeFrame = await run.page.evaluate(() => window.rendererDevTools.status().frame);
    await run.page.waitForFunction((n) => window.rendererDevTools.status().frame >= n + 60, beforeFrame, {
      timeout: 240000
    });
    if (geometrySettled) {
      await run.page.waitForFunction(
        () => window.rendererDevTools.report().load.refinement?.phase === "view-settled",
        null,
        { timeout: 240000 }
      );
    }
    if (preWindowTemperature !== null) {
      const deadline = Date.now() + 180000;
      while (true) {
        await sensor();
        const temperature = report.sensors.at(-1)?.temperatureC;
        if (typeof temperature !== "number") {
          throw new Error("Temperature sensor unavailable");
        }
        if (temperature <= preWindowTemperature) {
          break;
        }
        if (Date.now() > deadline) {
          throw new Error("Cooling window timed out");
        }
        await run.page.waitForTimeout(1000);
      }
    }
    const capture = {
      name,
      before: await metrics(),
      startedAt: Date.now(),
      reportBefore: await run.page.evaluate(() => window.rendererDevTools.report()),
      canonical: null
    };
    if (normal) {
      const first = await run.page.evaluate(() => window.rendererDevTools.status().frame);
      await run.page.waitForFunction((n) => window.rendererDevTools.status().frame >= n, first + frames, {
        timeout: 240000
      });
    } else {
      await run.page.evaluate((options) => window.rendererDevTools.beginCapture(options), {
        frames,
        timestampEveryAttempts: name === "coarse" ? gpuSampleInterval : 1,
        vsmHeaders: name === "counters"
      });
      await run.page.waitForFunction(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
        null,
        { timeout: 240000 }
      );
      capture.canonical = await run.page.evaluate(() => window.rendererDevTools.capture());
      if (capture.canonical.capture.state !== "finalized" || capture.canonical.frames.length !== frames) {
        throw new Error("Partial canonical capture: " + JSON.stringify(capture.canonical.capture));
      }
      await run.page.evaluate(() => window.rendererDevTools.releaseCapture());
    }
    capture.report = await run.page.evaluate(() => window.rendererDevTools.report());
    capture.observations = await run.page.evaluate(() => window.rendererDevTools.observations());
    capture.resources = await run.page.evaluate(() => window.rendererDevTools.resources());
    capture.after = await metrics();
    capture.endedAt = Date.now();
    capture.coverage = {
      gpuElapsedFrameMs: null,
      nativeQueries: "Per native pass; copy/clear and unmeasured work excluded",
      workMetrics: "Selected VSM headers only; remaining producers await Stage 3",
      driverVram: "External sensor only; ledger is not driver VRAM"
    };
    const file = name + ".json";
    await writeFile(resolve(out, file), JSON.stringify(capture, null, 2));
    report.captures.push({ name, file });
    console.log(
      JSON.stringify({
        scenario: name,
        frames: capture.canonical?.frames.length ?? null,
        mode: normal ? "off" : "capture"
      })
    );
    await run.page.evaluate(() => window.rendererDevTools.select({ enabled: false }));
  }
  report.beforeRelease = await run.page.evaluate(() => window.rendererDevTools.report());
  await run.page.evaluate(() => window.rendererDevTools.release());
  report.afterRelease = await run.page.evaluate(() => window.rendererDevTools.report());
  if (
    !report.afterRelease.teardown?.textureOwnerZero ||
    report.afterRelease.teardown?.geometry?.totalBytes !== 0
  ) {
    throw new Error("Scene resources retained after release");
  }
  await processes();
  await osMemory();
  await sensor();
  report.completedAt = new Date().toISOString();
} catch (e) {
  report.errors.push({ scenario, type: "runner", message: String(e), stack: e.stack });
  console.error(e);
  process.exitCode = 1;
} finally {
  clearInterval(sensorTimer);
  clearInterval(processTimer);
  clearInterval(osTimer);
  if (sensorProcess) {
    sensorProcess.kill();
    await sensorStopped;
  }
  while (sensorBusy || osBusy || procBusy) await new Promise((r) => setTimeout(r, 100));
  await writeFile(resolve(out, "suite.json"), JSON.stringify(report, null, 2));
  await run?.close();
  await new Promise((r) => server.close(r));
  console.log(JSON.stringify({ out, completed: report.captures.length, errors: report.errors }));
}
