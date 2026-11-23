// PSO 冷编译归因 · 采集：加载一次 Bistro，从页面外部记录每个材质 program 的
// WGSL、bind group layout 与编译时间。不修改 engine/src，不改变任何生产配置。
//
// 用法：node validation/labs/pso-compile-attribution/capture.mjs [--scene=bistro] [--timeout-ms=300000]
// 输出：.local/audit/pso-compile/<ISO-run-id>-capture/{sources/*.wgsl, capture.json, analysis.json}

import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { analyzeCapture } from "./analyze.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const scenes = {
  bistro: { folder: "bistro-texture-compression", global: "bistroDemo" },
  dungeon: { folder: "dungeon-warkarma-texture-compression", global: "dungeonDemo" }
};
const scene = option("scene", "bistro");
const spec = scenes[scene];
if (!spec) {
  throw Error(`Unknown scene ${scene}`);
}
const timeoutMs = Number(option("timeout-ms", "300000"));
const settleMs = Number(option("settle-ms", "3000"));
const port = Number(option("port", "4198"));
const runId = new Date().toISOString().replaceAll(":", "-") + `-${scene}-capture`;
const output = resolve(root, option("out", `.local/audit/pso-compile/${runId}`));
if (existsSync(resolve(output, "capture.json"))) {
  throw Error("Refusing to overwrite an existing capture");
}
await mkdir(resolve(output, "sources"), { recursive: true });

const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 30 });
const capture = {
  schemaVersion: 1,
  started: new Date().toISOString(),
  scene,
  source: {
    head: git("rev-parse", "HEAD").trim(),
    status: git("status", "--porcelain=v1", "--untracked-files=all")
  },
  machine: { cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length, ramBytes: os.totalmem(), os: os.version() },
  errors: [],
  polls: 0
};
try {
  capture.machine.nvidia = execFileSync(
    "nvidia-smi",
    ["--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"],
    { encoding: "utf8", windowsHide: true }
  ).trim();
} catch (error) {
  capture.machine.nvidiaUnavailable = String(error);
}

/** Runs in the page before any example code. Observation only: every wrapper calls
 * the original API with the original arguments and returns its result unchanged. */
function installTrace() {
  const LABEL = "Appearance/program";
  const layoutEntries = new WeakMap();
  const pipelineLayouts = new WeakMap();
  const modules = new WeakMap();
  const sources = [];
  const sourceIndex = new Map();
  const records = [];
  const requested = { features: null, limits: null };
  const submits = [];
  const frames = [];
  const device = GPUDevice.prototype;

  // Frame pacing during compilation: every queue submission, and every animation
  // frame callback (main-thread blocking shows up as rAF gaps).
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (commandBuffers) {
    submits.push(performance.now());
    return submit.call(this, commandBuffers);
  };
  const onFrame = (time) => {
    frames.push(time);
    requestAnimationFrame(onFrame);
  };
  requestAnimationFrame(onFrame);

  const createBindGroupLayout = device.createBindGroupLayout;
  device.createBindGroupLayout = function (descriptor) {
    const layout = createBindGroupLayout.call(this, descriptor);
    layoutEntries.set(layout, JSON.parse(JSON.stringify(descriptor.entries)));
    return layout;
  };

  const createPipelineLayout = device.createPipelineLayout;
  device.createPipelineLayout = function (descriptor) {
    const layout = createPipelineLayout.call(this, descriptor);
    pipelineLayouts.set(layout, [...descriptor.bindGroupLayouts]);
    return layout;
  };

  const createShaderModule = device.createShaderModule;
  device.createShaderModule = function (descriptor) {
    const createdAt = performance.now();
    const module = createShaderModule.call(this, descriptor);
    if (descriptor.label === LABEL) {
      let index = sourceIndex.get(descriptor.code);
      if (index === undefined) {
        index = sources.length;
        sources.push(descriptor.code);
        sourceIndex.set(descriptor.code, index);
      }
      modules.set(module, { source: index, createdAt, compiledAt: null });
    }
    return module;
  };

  const getCompilationInfo = GPUShaderModule.prototype.getCompilationInfo;
  GPUShaderModule.prototype.getCompilationInfo = function () {
    const info = modules.get(this);
    const promise = getCompilationInfo.call(this);
    if (info !== undefined) {
      promise.then(() => {
        info.compiledAt ??= performance.now();
      });
    }
    return promise;
  };

  const createComputePipelineAsync = device.createComputePipelineAsync;
  device.createComputePipelineAsync = function (descriptor) {
    const info = descriptor.label === LABEL ? modules.get(descriptor.compute.module) : undefined;
    const startedAt = performance.now();
    const promise = createComputePipelineAsync.call(this, descriptor);
    if (info !== undefined) {
      const groups =
        descriptor.layout === "auto"
          ? null
          : (pipelineLayouts.get(descriptor.layout) ?? []).map((layout) => layoutEntries.get(layout) ?? null);
      const record = { module: info, entryPoint: descriptor.compute.entryPoint, groups, startedAt, finishedAt: null, failed: null };
      records.push(record);
      promise.then(
        () => {
          record.finishedAt = performance.now();
        },
        (error) => {
          record.finishedAt = performance.now();
          record.failed = String(error);
        }
      );
    }
    return promise;
  };

  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    requested.features = [...(descriptor?.requiredFeatures ?? [])];
    requested.limits = { ...(descriptor?.requiredLimits ?? {}) };
    return requestDevice.call(this, descriptor);
  };

  window.__psoTrace = () => ({
    timeOrigin: performance.timeOrigin,
    requested,
    submits,
    frames,
    sources,
    records: records.map((record) => ({
      source: record.module.source,
      entryPoint: record.entryPoint,
      groups: record.groups,
      moduleCreatedAt: record.module.createdAt,
      moduleCompiledAt: record.module.compiledAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      failed: record.failed
    }))
  });
}

let server;
let chrome;
const save = () => writeFile(resolve(output, "capture.json"), JSON.stringify(capture, null, 2));
try {
  server = await createServer({
    configFile: resolve(root, `examples/integrated/${spec.folder}/vite.config.ts`),
    clearScreen: false,
    server: { hmr: false, host: "127.0.0.1", port, strictPort: true, fs: { allow: [root] } }
  });
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    headless: true,
    extraArgs: ["--force-device-scale-factor=1"]
  });
  capture.chrome = { version: chrome.chromeVersion, transport: chrome.transport };
  const page = chrome.page;
  page.on("pageerror", (error) => capture.errors.push({ type: "pageerror", message: String(error.stack ?? error) }));
  page.on("console", (message) => {
    if (message.type() === "error") {
      capture.errors.push({ type: "console", message: message.text() });
    }
  });
  await page.addInitScript(installTrace);
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.setDefaultTimeout(timeoutMs);
  const navigatedAt = Date.now();
  // Native scale and (Bistro) GI off: the example defaults changed to 0.75 + FSR3 and GI on;
  // the attribution baselines were recorded without them.
  await page.goto(`http://127.0.0.1:${port}/integrated/${spec.folder}/?performanceCapture=1&renderScale=1${scene === "bistro" ? "&gi=0" : ""}`, {
    waitUntil: "domcontentloaded"
  });

  const deadline = navigatedAt + timeoutMs;
  let completeAt = null;
  while (Date.now() < deadline) {
    const state = await page.evaluate((global) => {
      const report = window[global]?.report?.() ?? null;
      const trace = window.__psoTrace?.() ?? null;
      const initialization = report?.load?.rendererInitialization ?? null;
      return {
        failure: report?.failure ?? null,
        firstFullMaterial: initialization?.firstFullMaterialCompletedAtMs ?? null,
        pending: trace ? trace.records.filter((record) => record.finishedAt === null).length : null,
        programs: trace ? trace.records.length : 0,
        queue: initialization?.pipelines ?? null
      };
    }, spec.global);
    capture.polls++;
    console.log(
      JSON.stringify({
        stage: "startup",
        seconds: Math.round((Date.now() - navigatedAt) / 1000),
        programs: state.programs,
        pending: state.pending,
        firstFullMaterial: state.firstFullMaterial
      })
    );
    if (state.failure) {
      throw Error(JSON.stringify(state.failure));
    }
    if (state.firstFullMaterial !== null && state.pending === 0 && state.programs > 0) {
      completeAt ??= Date.now();
      if (Date.now() - completeAt >= settleMs) {
        break;
      }
    } else {
      completeAt = null;
    }
    await page.waitForTimeout(1000);
  }
  capture.timedOut = completeAt === null;

  const result = await page.evaluate((global) => {
    const report = window[global]?.report?.() ?? null;
    const load = report?.load ?? null;
    const { rendererInitialization, ...rest } = load ?? {};
    return { trace: window.__psoTrace(), initialization: rendererInitialization ?? null, load: load ? rest : null };
  }, spec.global);
  capture.adapter = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    return adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description } : null;
  });
  capture.requested = result.trace.requested;
  capture.timeOrigin = result.trace.timeOrigin;
  capture.initialization = result.initialization;
  capture.load = result.load;
  capture.records = result.trace.records;
  capture.submits = result.trace.submits;
  capture.frames = result.trace.frames;
  capture.sourceCount = result.trace.sources.length;
  for (const [index, source] of result.trace.sources.entries()) {
    await writeFile(resolve(output, "sources", `${String(index).padStart(3, "0")}.wgsl`), source);
  }
  capture.finished = new Date().toISOString();
  await save();
  const analysis = await analyzeCapture(root, capture, result.trace.sources);
  await writeFile(resolve(output, "analysis.json"), JSON.stringify(analysis, null, 2));
  console.log(JSON.stringify({ stage: "done", output, summary: analysis.summary }, null, 2));
} catch (error) {
  capture.failure = String(error.stack ?? error);
  await save();
  throw error;
} finally {
  await chrome?.close?.();
  await server?.close?.();
}
