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
import { createServer } from "../../../examples/node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { acquireGpuLock } from "../../../tools/ecp/gpu-lock.mjs";
import { sourceIdentity } from "../../../tools/diagnostics/lib/evidence-set.mjs";
import { analyzeCapture } from "./analyze.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const eq = args.find((x) => x.startsWith(`--${name}=`));
  if (eq !== undefined) return eq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < args.length && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return fallback;
};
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
const giFlag = option("gi", null);
const renderScaleFlag = option("render-scale", null);
const geometryMibFlag = option("geometry-mib", null);
const viewportWidth = Number(option("width", "1920"));
const viewportHeight = Number(option("height", "1080"));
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
    ...sourceIdentity(root),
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
    const p = requestDevice.call(this, descriptor);
    p.then((dev) => {
      dev.addEventListener("uncapturederror", (ev) => {
        console.error("WebGPU uncapturederror:", ev.error?.constructor?.name, ev.error?.message);
      });
      dev.lost.then((info) => {
        console.error("WebGPU device.lost:", JSON.stringify({ reason: info.reason, message: info.message }));
      });
    }, () => undefined);
    return p;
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
let releaseGpuLock;
const save = () => writeFile(resolve(output, "capture.json"), JSON.stringify(capture, null, 2));
try {
  releaseGpuLock = await acquireGpuLock({ repoRoot: root, owner: `pso-compile-attribution:${scene}`, waitMs: 0 });
  server = await createServer({
    configFile: resolve(root, "examples/vite.config.ts"),
    clearScreen: false,
    logLevel: "warn",
    server: { hmr: false, watch: null, host: "127.0.0.1", port, strictPort: true, fs: { allow: [root] } }
  });
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    headless: true,
    transport: "cdp",
    extraArgs: ["--force-device-scale-factor=1", "--force-high-performance-gpu", "--enable-webgpu-developer-features"]
  });
  capture.chrome = { version: chrome.chromeVersion, transport: chrome.transport };
  const page = chrome.page;
  page.on("pageerror", (error) => capture.errors.push({ type: "pageerror", message: String(error.stack ?? error) }));
  let crashed = false;
  page.on("crash", () => {
    crashed = true;
    capture.errors.push({ type: "crash", message: "Renderer page crashed" });
  });
  page.on("requestfailed", (req) => {
    const entry = { type: "requestfailed", url: req.url(), method: req.method(), error: req.failure()?.errorText ?? "unknown" };
    capture.errors.push(entry);
    console.error(JSON.stringify(entry));
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      capture.errors.push({ type: "console", message: message.text() });
    }
  });
  const networkAudit = {
    requests: 0,
    range206: 0,
    totalBytes: 0,
    streamingRequests: 0,
    streamingBytes: 0,
    failedStatus: []
  };
  page.on("response", (res) => {
    try {
      const url = res.url();
      const status = res.status();
      const cl = Number(res.headers()["content-length"] ?? 0);
      const bytes = Number.isFinite(cl) && cl > 0 ? cl : 0;
      networkAudit.requests++;
      if (status === 206) networkAudit.range206++;
      if (status >= 400) networkAudit.failedStatus.push({ url, status });
      networkAudit.totalBytes += bytes;
      if (
        url.endsWith(".oepack") ||
        url.endsWith(".oelc") ||
        url.endsWith(".bin") ||
        url.includes("/cooked/") ||
        url.includes("/shards/")
      ) {
        networkAudit.streamingRequests++;
        networkAudit.streamingBytes += bytes;
      }
    } catch {}
  });
  await page.addInitScript(installTrace);
  capture.viewport = [viewportWidth, viewportHeight];
  await page.setViewportSize({ width: viewportWidth, height: viewportHeight });
  page.setDefaultTimeout(30000);
  const navigatedAt = Date.now();
  // Full-stack capture by default (preserves GI + example default scale/FSR3). Pass --gi=0, --render-scale=1, or --geometry-mib=512 explicitly as needed.
  const giQuery = giFlag !== null ? `&gi=${encodeURIComponent(giFlag)}` : "";
  const scaleQuery = renderScaleFlag !== null ? `&renderScale=${encodeURIComponent(renderScaleFlag)}` : "";
  const geomQuery = geometryMibFlag !== null ? `&geometryMiB=${encodeURIComponent(geometryMibFlag)}` : "";
  const targetUrl = `http://127.0.0.1:${port}/integrated/${spec.folder}/?performanceCapture=1${scaleQuery}${giQuery}${geomQuery}`;
  capture.targetUrl = targetUrl;
  await page.goto(targetUrl, {
    waitUntil: "domcontentloaded"
  });

  const deadline = navigatedAt + timeoutMs;
  let completeAt = null;
  while (Date.now() < deadline) {
    if (crashed) {
      throw Error("Renderer page crashed during capture");
    }
    const state = await page.evaluate((global) => {
      const report = window[global]?.report?.() ?? null;
      const trace = window.__psoTrace?.() ?? null;
      const initialization = report?.load?.rendererInitialization ?? null;
      const queue = initialization?.pipelines ?? null;
      return {
        failure: report?.failure ?? null,
        firstFullMaterial: initialization?.firstFullMaterialCompletedAtMs ?? null,
        firstFullOptical: initialization?.firstFullOpticalCompletedAtMs ?? null,
        backgroundDrain: initialization?.backgroundDrainCompletedAtMs ?? queue?.backgroundDrainCompletedAtMs ?? null,
        pending: trace ? trace.records.filter((record) => record.finishedAt === null).length : null,
        programs: trace ? trace.records.length : 0,
        queueQueued: queue?.queued ?? null,
        queueActive: queue?.active ?? null,
        totalEnqueued: queue?.totalEnqueued ?? null,
        completed: queue?.completed ?? null,
        firstUseObserved: queue?.firstUseObservedCount ?? null
      };
    }, spec.global);
    capture.polls++;
    console.log(
      JSON.stringify({
        stage: "startup",
        seconds: Math.round((Date.now() - navigatedAt) / 1000),
        programs: state.programs,
        pending: state.pending,
        queueQueued: state.queueQueued,
        queueActive: state.queueActive,
        totalEnqueued: state.totalEnqueued,
        firstUseObserved: state.firstUseObserved,
        firstFullMaterial: state.firstFullMaterial,
        firstFullOptical: state.firstFullOptical,
        backgroundDrain: state.backgroundDrain
      })
    );
    if (state.failure) {
      throw Error(JSON.stringify(state.failure));
    }
    const queueIdle = state.queueQueued === 0 && state.queueActive === 0;
    if (
      state.firstFullMaterial !== null &&
      state.firstFullOptical !== null &&
      queueIdle &&
      state.pending === 0 &&
      state.programs > 0
    ) {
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
    const dt = window.rendererDevTools;
    let r = null;
    try { r = dt?.inspectRenderer?.() ?? null; } catch {}
    const comps = rendererInitialization?.pipelines?.compilations ?? [];
    const bakerJobs = comps.filter((c) => /ProceduralMaterialBaker|procedural.*bake/i.test(c.label ?? "")).length;
    const transcoderJobs = comps.filter((c) => /ImageTextureTranscoder/i.test(c.label ?? "")).length;
    const mem = r && typeof r.memoryEvidence === "function" ? r.memoryEvidence() : null;
    const sub = r && typeof r.frameSubmissionEvidence === "function" ? r.frameSubmissionEvidence() : null;
    return {
      trace: window.__psoTrace(),
      initialization: rendererInitialization ?? null,
      load: load ? rest : null,
      l2RuntimeAudit: {
        bakerJobs,
        transcoderJobs,
        frameCount: r ? Number(r.frame_count ?? 0) : null,
        frameSubmission: sub,
        stagingOwnerBytes: mem?.owners?.GPUStagingBufferAllocator ?? null,
        totalAllocatedBytes: mem?.allocatedBytes ?? null,
        retiringBytes: mem?.retiringBytes ?? null,
        peakAccountedBytes: mem?.accounting?.peakBytes ?? null
      }
    };
  }, spec.global);
  capture.l2RuntimeAudit = { ...result.l2RuntimeAudit, network: networkAudit };
  capture.steadyStateObserverCheck = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const dt = window.rendererDevTools;
        let r = null;
        try { r = dt?.inspectRenderer?.() ?? null; } catch {}
        if (!r || typeof r.pipelinePreparationEvidence !== "function") {
          resolve(null);
          return;
        }
        const startFrame = Number(r.frame_count ?? 0);
        let phase = "wait";
        let wrapsBefore = 0;
        let framesBefore = 0;
        const deadline = performance.now() + 25000;
        const tick = () => {
          const fc = Number(r.frame_count ?? 0);
          const ev = r.pipelinePreparationEvidence();
          if (phase === "wait") {
            if (!ev.firstUseObservationActive || fc >= startFrame + 80 || performance.now() > deadline) {
              phase = "check";
              wrapsBefore = ev.encoderWrapCount ?? 0;
              framesBefore = fc;
            }
          } else if (fc >= framesBefore + 15 || performance.now() > deadline) {
            resolve({
              framesWaited: framesBefore - startFrame,
              framesChecked: fc - framesBefore,
              firstUseObservationActive: Boolean(ev.firstUseObservationActive),
              wrapsBefore,
              wrapsAfter: ev.encoderWrapCount ?? 0,
              steadyStateWrapDelta: (ev.encoderWrapCount ?? 0) - wrapsBefore
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );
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
  const initPipes = result.initialization?.pipelines ?? null;
  if (initPipes) {
    const comps = initPipes.compilations ?? [];
    capture.dagSummary = {
      totalEnqueued: initPipes.totalEnqueued,
      recordedCount: comps.length,
      truncated: initPipes.totalEnqueued !== comps.length,
      completed: initPipes.completed,
      failed: initPipes.failed,
      activeWallUnionMs: initPipes.activeWallUnionMs,
      enqueuedWallSpanMs: initPipes.enqueuedWallSpanMs,
      serviceTimeSumMs: initPipes.serviceTimeSumMs,
      queueWaitSumMs: initPipes.queueWaitSumMs,
      firstUseObservedCount: initPipes.firstUseObservedCount,
      unobservedBoundCount: initPipes.unobservedBoundCount ?? initPipes.unusedCompletedCount ?? null,
      firstNonEmptySubmittedCount: initPipes.firstNonEmptySubmittedCount ?? null,
      unresolvedNonEmptyWorkCount: initPipes.unresolvedNonEmptyWorkCount ?? null,
      firstUseObservationActive: initPipes.firstUseObservationActive,
      encoderWrapCount: initPipes.encoderWrapCount,
      nullPhaseCount: comps.filter((c) => !c.phase).length,
      unknownCallerCount: comps.filter((c) => !c.caller || c.caller === "unknown").length,
      genericLabelCount: comps.filter((c) => c.label === "pipeline").length,
      firstCompletedAtMs: result.initialization?.firstCompletedAtMs ?? null,
      firstFullMaterialCompletedAtMs: result.initialization?.firstFullMaterialCompletedAtMs ?? null,
      firstFullOpticalCompletedAtMs: result.initialization?.firstFullOpticalCompletedAtMs ?? null,
      backgroundDrainCompletedAtMs:
        result.initialization?.backgroundDrainCompletedAtMs ?? initPipes.backgroundDrainCompletedAtMs ?? null,
      dag: initPipes.dag ?? null,
      byPhase: initPipes.byPhase ?? null
    };
  }
  for (const [index, source] of result.trace.sources.entries()) {
    await writeFile(resolve(output, "sources", `${String(index).padStart(3, "0")}.wgsl`), source);
  }
  const currentIdentity = sourceIdentity(root);
  if (currentIdentity.head !== capture.source.head || currentIdentity.dirtyHash !== capture.source.dirtyHash) {
    throw new Error("Source changed during PSO capture");
  }
  capture.status = capture.timedOut ? "UNCOVERED" : "MEASURED";
  capture.finished = new Date().toISOString();
  await save();
  const analysis = await analyzeCapture(root, capture, result.trace.sources);
  await writeFile(resolve(output, "analysis.json"), JSON.stringify(analysis, null, 2));
  console.log(JSON.stringify({ stage: "done", status: capture.status, output, dagSummary: capture.dagSummary ?? null, summary: analysis.summary }, null, 2));
  if (capture.timedOut) process.exitCode = 4;
} catch (error) {
  capture.failure = String(error.stack ?? error);
  await save();
  throw error;
} finally {
  await chrome?.close?.().catch(() => undefined);
  server?.httpServer?.closeAllConnections?.();
  if (server) {
    await Promise.race([server.close().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  }
  if (typeof releaseGpuLock === "function") await releaseGpuLock();
  else if (typeof releaseGpuLock?.release === "function") await releaseGpuLock.release();
}
