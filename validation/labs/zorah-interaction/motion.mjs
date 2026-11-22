// Zorah 运动性能：在默认机位收敛后，持续 WASD + 鼠标转向，测运动期间的
// 提交间隔、render() CPU、32 帧全 scope GPU timestamp，并用 CDP Profiler 采样主线程 CPU。
// 另可在加载阶段（导航到默认机位收敛）采样一次 CPU。
// 用法：node validation/labs/zorah-interaction/motion.mjs <新输出目录> [origin]
// 环境：ZORAH_HEADED=1（有头）  ZORAH_MOTION_SECONDS=12  ZORAH_PROFILE_LOAD=1

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");
const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
assert.ok(process.argv[2], "output directory required");
assert.ok(!existsSync(output), "output directory must be new");
await fs.mkdir(output, { recursive: true });
const motionSeconds = Number(process.env.ZORAH_MOTION_SECONDS ?? 12);
const profileLoad = process.env.ZORAH_PROFILE_LOAD === "1";
const save = (name, value) => fs.writeFile(resolve(output, name + ".json"), JSON.stringify(value, null, 2));
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? null;
const percentile = (values, f) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(sorted.length * f) - 1] : null;
};

/** Self time per function from a CDP cpuprofile, grouped by function + script. */
function summarizeProfile(profile, top = 40) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map();
  const deltas = profile.timeDeltas ?? [];
  for (let index = 0; index < profile.samples.length; index++) {
    const node = nodes.get(profile.samples[index]);
    const frame = node?.callFrame;
    if (!frame) continue;
    const url = frame.url.replace(/^.*\/(engine|examples|node_modules)\//, "$1/").replace(/\?.*$/, "");
    const key = `${frame.functionName || "(anonymous)"} @ ${url || "(native)"}:${frame.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + (deltas[index] ?? 0) / 1000);
  }
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  const byFile = new Map();
  for (const [key, ms] of self) {
    const file = key.split(" @ ")[1].replace(/:\d+$/, "");
    byFile.set(file, (byFile.get(file) ?? 0) + ms);
  }
  return {
    totalSampledMs: Math.round(total),
    topFunctions: [...self].sort((a, b) => b[1] - a[1]).slice(0, top).map(([key, ms]) => ({ key, ms: Math.round(ms), share: Number((ms / total).toFixed(3)) })),
    topFiles: [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([file, ms]) => ({ file, ms: Math.round(ms), share: Number((ms / total).toFixed(3)) }))
  };
}

let browser;
const errors = [];
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(origin.startsWith("https:") ? ["--ignore-certificate-errors"] : [])]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  const cdp = await browser.context.newCDPSession(page);
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
  const performanceSource = (await fs.readFile(new URL("./performance.ts", import.meta.url), "utf8")).replaceAll("../../../engine/", engineFs);
  await page.route("**/__lab_performance.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(performanceSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
    })
  );
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({
      response,
      body:
        'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' +
        body +
        "\nwindow.testMotion = { install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; } };\n"
    });
  });
  if (profileLoad) await cdp.send("Profiler.start");
  const loadStart = Date.now();
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html");
  await page.waitForFunction(() => window.__zorah?.report().frame > 2 && window.testMotion?.install(), undefined, { timeout: 180000 });

  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming;
      return {
        phase: r.phase,
        failure: r.failure,
        frame: r.frame,
        refinement: r.refinement?.phase,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels,
        pending: s?.scheduler?.pending ?? 0,
        staged: s?.scheduler?.staged ?? 0,
        work: s?.workStatus?.header ?? null,
        camera: r.camera.position
      };
    });
  let consecutive = 0;
  for (const started = Date.now(); Date.now() - started < 600000; ) {
    const s = await state();
    if (s.failure) throw new Error(s.failure);
    const settled = s.refinement === "view-settled" && s.pending === 0 && s.staged === 0 && s.pendingModels === 0;
    consecutive = settled ? consecutive + 1 : 0;
    if (consecutive >= 5) break;
    await page.waitForTimeout(1000);
  }
  const settledAt = await state();
  await save("settled", { loadSeconds: (Date.now() - loadStart) / 1000, ...settledAt });
  if (profileLoad) {
    const { profile } = await cdp.send("Profiler.stop");
    await fs.writeFile(resolve(output, "load.cpuprofile"), JSON.stringify(profile));
    await save("load-profile-summary", summarizeProfile(profile));
  }

  // Static reference window (same camera, no input), then continuous motion.
  await page.evaluate(() => window.testPerfBegin("static"));
  await page.waitForTimeout(5000);
  const staticWindow = await page.evaluate(() => window.testPerfEnd());

  await page.mouse.move(960, 540);
  await page.mouse.click(960, 540);
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(500);
  await cdp.send("Profiler.start");
  await page.evaluate(() => window.testPerfBegin("motion"));
  const gpuPromise = page.evaluate(() => window.testGpuCaptureFull("motion"));
  const motionStart = Date.now();
  let x = 960;
  let direction = 1;
  let turnHeld = false;
  while (Date.now() - motionStart < motionSeconds * 1000) {
    // Continuous yaw: drag the mouse back and forth while walking forward.
    if (!turnHeld) {
      await page.mouse.down();
      turnHeld = true;
    }
    x += direction * 12;
    if (x > 1500 || x < 420) direction = -direction;
    await page.mouse.move(x, 540);
    await page.waitForTimeout(16);
    if ((Date.now() - motionStart) % 4000 < 20) {
      await page.keyboard.up("KeyW");
      await page.keyboard.down(direction > 0 ? "KeyD" : "KeyA");
      await page.waitForTimeout(400);
      await page.keyboard.up(direction > 0 ? "KeyD" : "KeyA");
      await page.keyboard.down("KeyW");
    }
  }
  const motionWindow = await page.evaluate(() => window.testPerfEnd());
  const { profile: motionProfile } = await cdp.send("Profiler.stop");
  await page.mouse.up();
  await page.keyboard.up("KeyW");
  const gpu = await gpuPromise;
  const afterMotion = await state();

  await fs.writeFile(resolve(output, "motion.cpuprofile"), JSON.stringify(motionProfile));
  await fs.writeFile(resolve(output, "motion-gpu-all.json"), JSON.stringify(gpu));
  const summarizeWindow = (window_) => {
    const seconds = (window_.end - window_.start) / 1000;
    const intervals = window_.submits.slice(1).map((time, index) => time - window_.submits[index]);
    const all = window_.cpuCalls.map((call) => call.ms);
    const submitted = window_.cpuCalls.filter((call) => call.submitted).map((call) => call.ms);
    return {
      seconds,
      submittedFps: window_.submits.length / seconds,
      renderCalls: window_.cpuCalls.length,
      submittedCalls: submitted.length,
      intervalMs: { p50: percentile(intervals, 0.5), p95: percentile(intervals, 0.95), p99: percentile(intervals, 0.99), max: Math.max(...intervals) },
      over33: intervals.filter((v) => v > 33.4).length,
      over50: intervals.filter((v) => v > 50).length,
      renderCpuAllMs: { p50: percentile(all, 0.5), p95: percentile(all, 0.95), max: Math.max(...all) },
      renderCpuSubmittedMs: { p50: percentile(submitted, 0.5), p95: percentile(submitted, 0.95), max: Math.max(...submitted) }
    };
  };
  const names = new Map(gpu.scopeNames.map((scope) => [scope.id, scope.name]));
  const perScope = new Map();
  for (const frame of gpu.frames) {
    const sums = new Map();
    for (const timing of frame.timings) {
      if (!names.has(timing.scopeId) || timing.status !== "available") continue;
      sums.set(timing.scopeId, (sums.get(timing.scopeId) ?? 0) + timing.durationMs);
    }
    for (const [scope, ms] of sums) perScope.set(scope, [...(perScope.get(scope) ?? []), ms]);
  }
  const gpuScopes = [...perScope]
    .map(([scope, values]) => ({ scope, name: names.get(scope), median: median(values), p95: percentile(values, 0.95) }))
    .sort((a, b) => b.median - a.median)
    .slice(0, 16);
  const result = {
    staticWindow: summarizeWindow(staticWindow),
    motionWindow: summarizeWindow(motionWindow),
    gpuCaptureState: gpu.capture?.state,
    gpuCaptureReasons: gpu.capture?.reasons,
    gpuFrames: gpu.frames.length,
    gpuScopes,
    workBefore: settledAt.work,
    workAfter: afterMotion.work,
    cameraBefore: settledAt.camera,
    cameraAfter: afterMotion.camera,
    motionCpu: summarizeProfile(motionProfile),
    errors
  };
  await save("summary", result);
  console.log(JSON.stringify({ static: result.staticWindow, motion: result.motionWindow, gpu: gpuScopes.slice(0, 8) }, null, 1));
  console.log(JSON.stringify(result.motionCpu.topFiles.slice(0, 10), null, 1));
  console.log(JSON.stringify(result.motionCpu.topFunctions.slice(0, 20), null, 1));
} catch (error) {
  await save("failure", { error: String(error.stack ?? error), errors });
  throw error;
} finally {
  await browser?.close();
}
