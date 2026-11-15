import { createServer } from "../node_modules/vite/dist/node/index.js";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2),
  option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? fallback : args[i + 1];
  };
const out = resolve(root, option("out", ".local/validation/bistro-audit-2026-11-10"));
const mode = option("mode", "full");
const materialQuality = option("material-quality", "Reference");
if (!["Reference", "Balanced"].includes(materialQuality)) throw Error("Invalid material quality");
const rounds = Number(option("rounds", "3"));
const compactRun = option("quick", "0") === "1";
const timingOnly = option("timing-only", "0") === "1";
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 3) {
  throw Error("Audit rounds must be 1 through 3");
}
if (!["m0", "m1", "smoke", "full", "ablation", "compose", "front", "road"].includes(mode))
  throw Error("Unknown audit mode");
const posePath = option("pose", "");
const pose = posePath ? JSON.parse(await readFile(resolve(root, posePath), "utf8")) : null;
if (["m0", "m1", "front", "road"].includes(mode) && !pose) throw Error("Front-view audit requires a verified pose");
await mkdir(out, { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const files = execFileSync(
  "rg",
  [
    "--files",
    "engine/src",
    "examples/shared",
    "examples/lib",
    "examples/integrated/bistro-texture-compression",
    "validation/labs/bistro-cost-map",
    "validation/tools"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/);
const hashes = {};
for (const file of files)
  hashes[file.replaceAll("\\", "/")] = createHash("sha256")
    .update(await readFile(resolve(root, file)))
    .digest("hex");
const fingerprint = {
  head: git("rev-parse", "HEAD"),
  branch: git("branch", "--show-current"),
  status: git("status", "--porcelain"),
  files: hashes
};
await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprint, null, 2));
const save = (name, value) => writeFile(resolve(out, name + ".json"), JSON.stringify(value));
const index = { mode, started: new Date().toISOString(), windows: [], errors: [], sourceChanged: [] };
const sensorFile = createWriteStream(resolve(out, "nvidia-smi.csv"));
const sensor = spawn(
  "nvidia-smi",
  [
    "--query-gpu=timestamp,name,uuid,driver_version,memory.total,memory.used,pstate,clocks.gr,clocks.mem,temperature.gpu,power.draw,utilization.gpu,utilization.memory",
    "--format=csv",
    "-l",
    "1"
  ],
  { windowsHide: true }
);
sensor.stdout.pipe(sensorFile);
sensor.stderr.on("data", (data) => index.errors.push("Sensor: " + data));
sensor.on("error", (error) => index.errors.push("Sensor: " + error));
const server = await createServer({
  configFile: resolve(root, "examples/integrated/bistro-texture-compression/vite.config.ts"),
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 4183,
    strictPort: true,
    hmr: false,
    watch: { ignored: ["**/*"] },
    fs: { allow: [root] }
  }
});
let browser, page;
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    headless: args.includes("--headless"),
    args: ["--force-device-scale-factor=1"],
    ignoreDefaultArgs: ["--enable-unsafe-swiftshader"]
  });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  if (pose)
    await context.addInitScript(() => {
      // Keep the normal controls update path, but isolate an explicitly locked
      // measurement pose from desktop pointer/key events. No per-frame reset.
      for (const type of [
        "pointerdown",
        "pointermove",
        "pointerup",
        "pointercancel",
        "keydown",
        "keyup",
        "wheel"
      ])
        window.addEventListener(
          type,
          (event) => {
            event.stopImmediatePropagation();
            if (event.cancelable) event.preventDefault();
          },
          { capture: true, passive: false }
        );
    });
  page = await context.newPage();
  page.on("pageerror", (error) => index.errors.push(String(error)));
  page.on("console", (event) => {
    if (event.type() === "error" || (mode === "m0" && event.type() === "warning" &&
        /WebGPU|GPUValidation|invalid|binding/i.test(event.text()))) index.errors.push(event.text());
  });
  const cdp = await browser.newBrowserCDPSession();
  const hardware = {
    browser: browser.version(),
    system: await cdp.send("SystemInfo.getInfo"),
    browserCommand: await cdp
      .send("Browser.getBrowserCommandLine")
      .catch((e) => ({ unavailable: String(e) })),
    sensors: execFileSync("nvidia-smi", ["-q"], { encoding: "utf8", windowsHide: true }),
    host: execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors | ConvertTo-Json; Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,TotalVisibleMemorySize,FreePhysicalMemory | ConvertTo-Json; Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 ProcessName,Id,CPU,WorkingSet64 | ConvertTo-Json"
      ],
      { encoding: "utf8", windowsHide: true }
    )
  };
  await save("hardware", hardware);
  const slice = option("slice", "");
  if (slice && !/^(A|B0|B|C|D|E|F|G|K)$/.test(slice)) throw Error("Invalid native slice");
  await page.goto(
    `http://127.0.0.1:4183/integrated/bistro-texture-compression/?performanceCapture=1&materialQuality=${materialQuality}${mode === "m0" ? "&bppCensus=1" : ""}${slice ? `&nativeCostSlice=${slice}` : ""}`,
    { waitUntil: "domcontentloaded" }
  );
  const startup = [];
  const deadline = Date.now() + 360000;
  while (true) {
    await page.waitForTimeout(1000);
    const report = await page.evaluate(() => window.bistroDemo?.report() ?? null);
    startup.push({ at: new Date().toISOString(), report });
    if (startup.length % 10 === 0) {
      console.log("Startup", report?.phase, report?.renderState?.frame);
      await save("startup-timeline", startup);
    }
    if (report?.failure) throw Error(JSON.stringify(report.failure));
    if (
      report?.load.fullGeometrySettled &&
      report.load.fullQualityMs !== null &&
      report.renderState.frame > 10
    )
      break;
    if (Date.now() > deadline) throw Error("Full Bistro startup timed out");
  }
  await save("startup-timeline", startup);
  const moduleUrl =
    "/@fs/" + resolve(root, "validation/labs/bistro-cost-map/audit-host.mjs").replaceAll("\\", "/");
  await page.evaluate(async (url) => {
    window.bistroAudit = await (await import(url)).installAudit();
  }, moduleUrl);
  await page.evaluate((engine) => window.rendererDevTools.metadata(engine), {
    version: null,
    commit: fingerprint.head,
    dirty: !!fingerprint.status
  });
  await save("original-camera", await page.evaluate(() => window.bistroDemo.report().renderState.camera));
  if (pose) {
    await page.evaluate((p) => window.rendererDevTools.setCamera(p.position, p.target, true), pose);
    await save("camera-pose", pose);
  }
  index.settlement = await page.evaluate(() => window.bistroAudit.settle(120));
  const baseline = await page.evaluate(() => window.bistroAudit.conditions());
  baseline.diagnosticInputLock = !!pose;
  await save("baseline-conditions", baseline);
  hardware.webgpu = {
    adapter: baseline.report.adapter,
    features: baseline.features,
    limits: baseline.limits
  };
  await save("hardware", hardware);
  console.log("Settled", baseline.resolution, baseline.report.renderState.camera);
  const base = baseline.report.renderState.camera;
  const stableConditions = (conditions) =>
    JSON.stringify({
      resolution: conditions.resolution,
      camera: conditions.report.renderState.camera,
      quality: Object.fromEntries(
        [
          "vsmSettings",
          "ambientOcclusionSettings",
          "fsr3",
          "bloom",
          "jitter",
          "hzb",
          "sse",
          "renderScale",
          "exposure",
          "sunCalendar",
          "ssr"
        ].map((k) => [k, conditions.report.renderState[k]])
      ),
      profile: conditions.admission.admissionProfile,
      inFlightLimit: conditions.admission.inFlightLimit
    });
  const baselineSignature = stableConditions(baseline);
  const qualitySignature = (c) => {
    const value = JSON.parse(stableConditions(c));
    delete value.camera;
    return JSON.stringify(value);
  };
  const reset = async () => {
    await page.evaluate(
      (base) =>
        window.rendererDevTools.setCamera(
          base.position,
          base.position.map((x, i) => x + base.forward[i] * 100),
          true
        ),
      base
    );
  };
  async function run(name, kind, duration = 12000, frames = 128, motion = null, continueMotion = false) {
    if (kind === "workload" && frames > 64) {
      await run(name + "-part0", kind, duration, 64, motion, continueMotion);
      return run(name + "-part1", kind, duration, frames - 64, motion, true);
    }
    console.log("Window", name, kind);
    const result = await page.evaluate((request) => window.bistroAudit.run(request), {
      name,
      kind,
      duration,
      frames,
      motion,
      continueMotion,
      cameraLabel: pose?.label ?? "original frameScene"
    });
    await save(name, result);
    if (
      pose &&
      !motion &&
      mode !== "road" &&
      result.attempts.some(
        (attempt) =>
          JSON.stringify(attempt.pose.position) !== JSON.stringify(base.position) ||
          JSON.stringify(attempt.pose.forward) !== JSON.stringify(base.forward)
      )
    )
      throw Error("Locked pose changed within measurement window: " + name);
    if (mode === "road" && qualitySignature(result.conditions) !== qualitySignature(baseline))
      throw Error("Road experiment changed rendering quality");
    if (kind === "workload")
      for (const frame of result.canonical.frames) {
        const m = Object.fromEntries(
          frame.metrics.filter((m) => m.status === "available").map((m) => [m.metricId, m.value])
        );
        const sum = (prefix, suffix, count) =>
          Array.from({ length: count }, (_, i) => m[`surface.audit.${prefix}${i}${suffix}`] ?? 0).reduce(
            (a, b) => a + b,
            0
          );
        if (
          m["surface.audit.validPixels"] !== m["visibility.validKeyPixels"] ||
          sum("bin", "Pixels", 128) !== m["surface.audit.validPixels"] ||
          sum("active", "Tiles", 65) !==
            Math.ceil(result.conditions.resolution.internal[0] / 8) *
              Math.ceil(result.conditions.resolution.internal[1] / 8)
        )
          throw Error("Tile census invariant failed");
      }
    if (
      (name.startsWith("A") || name.startsWith("B-")) &&
      stableConditions(result.conditions) !== baselineSignature
    )
      throw Error("Default baseline conditions changed");
    const row = {
      name,
      kind,
      file: name + ".json",
      submitted: result.submits.length,
      attempts: result.attempts.length,
      frames: result.canonical?.frames.length ?? null,
      complete: result.intervals?.filter((x) => x.complete).length ?? null,
      capture: result.canonical?.capture?.state ?? null
    };
    index.windows.push(row);
    console.log(JSON.stringify(row));
    await save("index", index);
    if (
      result.canonical?.capture &&
      (result.canonical.capture.state !== "finalized" || result.canonical.frames.length !== frames)
    )
      throw Error("Incomplete capture: " + JSON.stringify(result.canonical.capture));
    if (result.canonical?.capture?.auxiliaryDroppedRecords)
      throw Error("Capture lost auxiliary records: " + result.canonical.capture.auxiliaryDroppedRecords);
    if (result.canonical?.capture && row.complete !== frames)
      throw Error("Incomplete GPU intervals: " + JSON.stringify(row));
    if (index.errors.length) throw Error(index.errors.join("\n"));
    return result;
  }
  if (mode === "road") {
    const road = JSON.parse(await readFile(resolve(root, option("road", "")), "utf8"));
    await save("road-conditions", road);
    for (let i = 0; i < road.points.length; i++) {
      await page.evaluate(
        ({ position, lookAt }) =>
          window.rendererDevTools.setCamera(position, [lookAt[0], position[1], lookAt[2]], true),
        { position: road.points[i], lookAt: road.lookAt }
      );
      await page.evaluate(() => window.bistroAudit.settle(120));
      await page.screenshot({ path: resolve(out, `road-station-${i}.png`) });
    }
    console.log("Road screenshots ready; create road-verified.json after inspection");
    while (!(await readFile(resolve(out, "road-verified.json"), "utf8").catch(() => "")))
      await page.waitForTimeout(500);
    for (const [speed, stepMeters, chunks] of [
      ["slow", 0.025, 5],
      ["fast", 0.1, 2]
    ]) {
      const motion = { kind: "road", points: road.points, lookAt: road.lookAt, stepMeters };
      for (let round = 0; round < rounds; round++) {
        const setup = async () => {
          await page.evaluate(
            ({ position, lookAt }) =>
              window.rendererDevTools.setCamera(position, [lookAt[0], position[1], lookAt[2]], true),
            { position: road.points[0], lookAt: road.lookAt }
          );
          await page.evaluate(() => window.bistroAudit.settle(120));
        };
        await setup();
        if (!compactRun) {
          await run(`C-road-${speed}-${round}-normal`, "normal", 20000, 128, motion);
          await run(`C-road-${speed}-${round}-stop`, "normal", 8000);
        }
        await setup();
        for (let chunk = 0; chunk < chunks; chunk++)
          await run(`C-road-${speed}-${round}-capture-${chunk}`, "capture", 0, 128, motion, chunk > 0);
        if (!timingOnly) {
          await setup();
          for (let chunk = 0; chunk < chunks; chunk++)
            await run(`C-road-${speed}-${round}-workload-${chunk}`, "workload", 0, 128, motion, chunk > 0);
        }
      }
    }
    await save("surface-directory", await page.evaluate(() => window.bistroAudit.surface()));
  } else if (mode === "compose") {
    await page.screenshot({ path: resolve(out, "composition.png") });
    console.log("Composition ready; write command.json with position,target,name or stop:true");
    let previous = "";
    while (true) {
      await page.waitForTimeout(500);
      const command = await readFile(resolve(out, "command.json"), "utf8").catch(() => "");
      if (!command || command === previous) continue;
      previous = command;
      const request = JSON.parse(command);
      if (request.stop) break;
      await page.evaluate((p) => window.rendererDevTools.setCamera(p.position, p.target, true), request);
      await page.evaluate(() => window.bistroAudit.settle(120));
      await save(request.name + "-conditions", await page.evaluate(() => window.bistroAudit.conditions()));
      await page.screenshot({ path: resolve(out, request.name + ".png") });
      console.log("Composition", request.name);
    }
  } else if (mode === "m1") {
    await page.screenshot({ path: resolve(out, "tavern-front.png") });
    await run("M1-static-capture", "capture", 0, 120);
    await save("static-execution-work", await page.evaluate(() => window.bistroAudit.executionWork()));
    await reset();
    await page.evaluate(() => window.bistroAudit.settle(120));
    await run("M1-moving-capture", "capture", 0, 120, "pan");
    await save("moving-execution-work", await page.evaluate(() => window.bistroAudit.executionWork()));
    await save("surface-directory", await page.evaluate(() => window.bistroAudit.surface()));
  } else if (mode === "m0") {
    await page.screenshot({ path: resolve(out, "tavern-front.png") });
    // One bounded census per fixed input; the census kernel is excluded from
    // the separate uninstrumented GPU baseline. No production rate switch.
    if (!args.includes("--census-only")) await run("M0-static-capture", "capture", 0, 120);
    await run("M0-static-workload", "workload", 0, 4);
    await save("surface-directory", await page.evaluate(() => window.bistroAudit.surface()));
    await reset();
    await page.evaluate(() => window.bistroAudit.settle(120));
    await run("M0-moving-capture", "capture", 0, 120, "pan");
    await reset();
    await page.evaluate(() => window.bistroAudit.settle(120));
    await run("M0-moving-workload", "workload", 0, 4, "pan");
  } else if (mode === "front") {
    await page.screenshot({ path: resolve(out, "tavern-front.png") });
    if (!compactRun) {
      await run("precheck-capture", "capture", 0, 128);
      await run("precheck-workload", "workload", 0, 64);
    }
    await page.evaluate(() => window.bistroAudit.settle(120));
    for (let round = 0; round < rounds; round++) {
      if (!compactRun)
        await save(`A${round}-minimal-control`, await page.evaluate(() => window.bistroAudit.control()));
      await run(`A${round}-normal-before`, "normal", 15000);
      if (!compactRun) await run(`A${round}-live`, "live", 10000);
      await run(`A${round}-normal-after`, "normal", 15000);
      await run(`A${round}-capture`, "capture");
      await run(`A${round}-workload`, "workload", 0, 128);
    }
    if (!compactRun) await run("B-stability", "normal", 60000);
    await save("surface-directory", await page.evaluate(() => window.bistroAudit.surface()));
    if (!compactRun) {
      const cpu = await context.newCDPSession(page);
      await cpu.send("Profiler.enable");
      await cpu.send("Profiler.setSamplingInterval", { interval: 1000 });
      await cpu.send("Profiler.start");
      await save("CPU-profile-window", await page.evaluate(() => window.bistroAudit.control(5000)));
      await save("CPU-sampling-profile", (await cpu.send("Profiler.stop")).profile);
      await cpu.send("Profiler.disable");
    }
  } else if (mode === "smoke") {
    await run("smoke-normal", "normal", 2000);
    await run("smoke-capture", "capture", 0, 16);
    await run("smoke-workload", "workload", 0, 4);
  } else if (mode === "ablation") {
    for (let i = 0; i < rounds; i++) {
      await run(`slice-${slice}-${i}-normal`, "normal");
      await run(`slice-${slice}-${i}-capture`, "capture");
    }
  } else {
    await run("precheck-capture", "capture", 0, 128);
    await run("precheck-workload", "workload", 0, 64);
    await page.evaluate(() => window.bistroAudit.settle(120));
    // A: interleaved control and observed windows. Original camera untouched.
    for (let round = 0; round < 3; round++) {
      await save(`A${round}-minimal-control`, await page.evaluate(() => window.bistroAudit.control()));
      await run(`A${round}-normal-before`, "normal");
      await run(`A${round}-live`, "live", 10000);
      await run(`A${round}-normal-after`, "normal");
      await run(`A${round}-capture`, "capture");
    }
    // B: no timestamps, same unmodified default camera/effects.
    await run("B-stability", "normal", 60000);
    await page.screenshot({ path: resolve(out, "default-bistro.png") });
    // Independent counters; never use their command duration as unobserved cost.
    for (let round = 0; round < 3; round++) await run(`A${round}-workload`, "workload", 0, 8);
    await save("surface-directory", await page.evaluate(() => window.bistroAudit.surface()));
    // C: auxiliary deterministic frame-index trajectories, all default quality.
    for (const motion of [
      "static",
      "near",
      "far",
      "pan",
      "rotate",
      "fast-stop",
      "leave-return",
      "static-revisit"
    ]) {
      const setup = async () => {
        await reset();
        if (["near", "far"].includes(motion))
          await page.evaluate((name) => window.bistroAudit.setPose(name), motion);
        await page.evaluate(() => window.bistroAudit.settle(120));
      };
      const trajectory = motion.startsWith("static") || ["near", "far"].includes(motion) ? null : motion;
      await setup();
      await run(`C-${motion}`, "capture", 0, 128, trajectory);
      await setup();
      await run(`C-${motion}-workload`, "workload", 0, 128, trajectory);
    }
    await reset();
    await page.evaluate(() => window.bistroAudit.settle(120));
    // E: resize only, preserving original pose and default quality.
    for (const [width, height] of [
      [1920, 1080],
      [1600, 900],
      [1280, 720]
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.bistroAudit.settle(120));
      await run(`E-${width}x${height}-normal`, "normal");
      await run(`E-${width}x${height}-capture`, "capture");
      await run(`E-${width}x${height}-workload`, "workload", 0, 8);
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await reset();
    await page.evaluate(() => window.bistroAudit.settle(120));
    const cpu = await context.newCDPSession(page);
    await cpu.send("Profiler.enable");
    await cpu.send("Profiler.setSamplingInterval", { interval: 1000 });
    await cpu.send("Profiler.start");
    await save("CPU-profile-window", await page.evaluate(() => window.bistroAudit.control(5000)));
    await save("CPU-sampling-profile", (await cpu.send("Profiler.stop")).profile);
    await cpu.send("Profiler.disable");
  }
  await page.evaluate(() => window.bistroAudit.dispose());
  await page.evaluate(() => window.bistroDemo.release());
  index.release = await page.evaluate(() => window.bistroDemo.report());
  index.postRelease = await page.evaluate(() => window.bistroAudit.postRelease());
  await save("release", index.release);
  await save("post-release", index.postRelease);
  if (!index.release.teardown.textureOwnerZero || index.postRelease.geometry.totalBytes !== 0)
    throw Error("Scene release retained GPU resources");
} catch (error) {
  index.failure = String(error.stack ?? error);
  console.error(index.failure);
  process.exitCode = 1;
} finally {
  if (page && !page.isClosed())
    try {
      await page.evaluate(async () => {
        await window.bistroAudit?.dispose();
        await window.bistroDemo?.release();
      });
    } catch (e) {
      index.cleanupFailure = String(e);
    }
  await browser?.close();
  await server.close();
  sensor.kill();
  sensorFile.end();
  for (const [file, hash] of Object.entries(hashes))
    if (
      createHash("sha256")
        .update(await readFile(resolve(root, file)))
        .digest("hex") !== hash
    )
      index.sourceChanged.push(file);
  if (index.sourceChanged.length) {
    index.errors.push("Source changed during capture");
    process.exitCode = 1;
  }
  index.finished = new Date().toISOString();
  await save("index", index);
  console.log("Artifacts", out);
}
