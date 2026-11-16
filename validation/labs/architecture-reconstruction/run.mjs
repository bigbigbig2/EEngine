import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import os from "node:os";
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { sourceIdentity, verifyTestBuild } from "../../../tools/test-build.mjs";
import { layoutLedger } from "./layout.mjs";
import { summarizeRun } from "./analyze.mjs";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const scenes = {
  bistro: { folder: "bistro-texture-compression", global: "bistroDemo", release: ".local/assets/bistro/release.json" },
  sponza: { folder: "sponza", global: "sponzaDemo", release: ".local/assets/sponza/release.json" },
  dungeon: { folder: "dungeon-warkarma-texture-compression", global: "dungeonDemo", release: ".local/assets/dungeon/release.json" }
};
const scene = option("scene", "bistro");
if (scene !== "bistro") throw Error("Current phase validation is restricted to fixed-camera Bistro");
if (!(scene in scenes)) throw Error("Unknown scene");
const spec = scenes[scene];
const target = option("target", "GTX 1650 Ti");
const frames = Number(option("frames", "600"));
const warmup = Number(option("warmup", "120"));
const timeoutMs = Number(option("timeout-ms", "240000"));
const repeats = Number(option("repeats", "1"));
const coldRepeats = Number(option("cold-repeats", "1"));
const port = Number(option("port", "4197"));
for (const [name, value] of Object.entries({ frames, warmup, timeoutMs, repeats, coldRepeats, port })) {
  if (!Number.isSafeInteger(value) || value < 1) throw Error(`Invalid ${name}`);
}
const runId = new Date().toISOString().replaceAll(":", "-") + "-" + scene;
const output = resolve(root, option("out", `.local/validation/reconstruction/phase0/${runId}`));
await mkdir(output, { recursive: true });
if (existsSync(resolve(output, "raw.json"))) throw Error("Refusing to overwrite existing run");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const harnessFiles = ["run.mjs", "host.mjs", "layout.mjs", "analyze.mjs"];
async function harnessIdentity() {
  return Object.fromEntries(await Promise.all(harnessFiles.map(async (name) =>
    [name, sha(await readFile(resolve(import.meta.dirname, name)))])));
}
const raw = { schemaVersion: 1, harness: await harnessIdentity(), started: new Date().toISOString(), target, scene,
  policy: { frames, warmup, repeats, viewport: [1920, 1080], dpr: 1,
    configuration: "existing example defaults; no camera/effect/SSE/asset overrides",
    cache: "isolated fresh Chrome profile; OS/HTTP/driver cache not cleared",
    motion: "default static camera only; movement matrix pending", normalThenTimestamp: true },
  source: { head: git("rev-parse", "HEAD").trim(), branch: git("branch", "--show-current").trim(),
    status: git("status", "--porcelain=v1", "--untracked-files=all"), remote: git("remote", "-v"),
    tracking: git("rev-list", "--left-right", "--count", "HEAD...origin/master"),
    worktrees: git("worktree", "list", "--porcelain"),
    diffSha256: sha(git("diff", "HEAD", "--binary")), sourceSha256: await sourceIdentity(root) },
  machine: { cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length, ramBytes: os.totalmem(),
    os: os.version(), release: os.release(), arch: os.arch() }, windows: [], errors: [], polls: [], processSamples: [] };
try {
  raw.machine.nvidia = execFileSync("nvidia-smi", ["--query-gpu=name,driver_version,memory.total,memory.used,temperature.gpu,utilization.gpu", "--format=csv,noheader"], { encoding: "utf8", windowsHide: true });
} catch (e) { raw.machine.nvidiaUnavailable = String(e); }
try { raw.build = await verifyTestBuild(root); } catch (e) { raw.build = { status: "unverified", reason: String(e) }; }
raw.scenes = await Promise.all(Object.entries({ ...scenes,
  pine: { release: ".local/assets/pine-forest/release.json" }, zorah: { release: ".local/assets/zorah/release.json" } })
  .map(async ([id, item]) => {
    const path = resolve(root, item.release);
    return existsSync(path) ? { id, path: item.release, bytes: (await stat(path)).size,
      sha256: sha(await readFile(path)), availability: "manifest present; assets/runtime not yet qualified" }
      : { id, path: item.release, availability: "missing" };
  }));
let server, chrome, ledger;
const save = async () => {
  await writeFile(resolve(output, "raw.json"), JSON.stringify(raw, null, 2));
  await writeFile(resolve(output, "summary.json"), JSON.stringify(summarizeRun(raw), null, 2));
};
try {
  server = await createServer({ configFile: resolve(root, `examples/integrated/${spec.folder}/vite.config.ts`),
    clearScreen: false, server: { hmr: false, host: "127.0.0.1", port, strictPort: true,
      fs: { allow: [root] } } });
  await server.listen();
  chrome = await launchChrome({ chromium, executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
    headless: true, extraArgs: ["--force-device-scale-factor=1"] });
  const page = chrome.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.setDefaultTimeout(timeoutMs);
  const cdp = await chrome.browser.newBrowserCDPSession();
  raw.chrome = { version: chrome.chromeVersion, transport: chrome.transport, headless: true,
    system: await cdp.send("SystemInfo.getInfo") };
  page.on("pageerror", (e) => raw.errors.push({ type: "pageerror", message: String(e.stack ?? e) }));
  page.on("console", (e) => { if (e.type() === "error") raw.errors.push({ type: "console", message: e.text() }); });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  raw.probe = await page.evaluate(async () => {
    const limits = (value) => Object.fromEntries([...new Set([
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(value)), ...Object.keys(value)])]
      .filter((k) => typeof value[k] === "number").map((k) => [k, value[k]]));
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance", featureLevel: "core" });
    if (!adapter) throw Error("No hardware WebGPU adapter");
    const required = ["core-features-and-limits", "indirect-first-instance", "texture-formats-tier1", "texture-compression-bc"];
    const features = [...required, ...["primitive-index", "subgroups", "timestamp-query", "float32-blendable", "clip-distances"].filter((f) => adapter.features.has(f))];
    const requestedLimits = { maxStorageBuffersPerShaderStage: 16,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage,
      maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage) };
    const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: requestedLimits });
    const errors = [];
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    device.pushErrorScope("validation");
    const module = device.createShaderModule({ code: `@group(0) @binding(0) var<storage,read_write> value: array<u32>;
      @compute @workgroup_size(1) fn main() { value[0] = 0x12345678u; }` });
    const compilation = await module.getCompilationInfo();
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass(); pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] }));
    pass.dispatchWorkgroups(1); pass.end(); encoder.copyBufferToBuffer(buffer, 0, read, 0, 4);
    device.queue.submit([encoder.finish()]); await read.mapAsync(GPUMapMode.READ);
    const value = new Uint32Array(read.getMappedRange())[0]; read.unmap();
    // Layout-only admission test. No future renderer/AS shader is claimed here.
    const layouts = [];
    for (const [name, storage, textures] of [["fused-count-model", 16, 19], ["query-4bank-model", 14, 0]]) {
      device.pushErrorScope("validation");
      let layoutFailure = null;
      try {
        const a = device.createBindGroupLayout({ entries: Array.from({ length: storage }, (_, binding) =>
          ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } })) });
        const b = device.createBindGroupLayout({ entries: Array.from({ length: textures }, (_, binding) =>
          ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } })) });
        device.createPipelineLayout({ bindGroupLayouts: [a, b] });
      } catch (e) { layoutFailure = String(e); }
      const error = await device.popErrorScope();
      layouts.push({ name, storage, textures, error: error?.message ?? layoutFailure,
        qualification: "layout descriptor only; not generated shader or allocation proof" });
    }
    const validation = await device.popErrorScope();
    const result = { adapterInfo: adapter.info.toJSON?.() ?? { vendor: adapter.info.vendor,
      architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description,
      isFallbackAdapter: adapter.info.isFallbackAdapter }, adapterFeatures: [...adapter.features],
      adapterLimits: limits(adapter.limits), wgsl: [...navigator.gpu.wgslLanguageFeatures],
      requestedLimits, deviceLimits: limits(device.limits), deviceFeatures: [...device.features],
      layoutProbes: layouts,
      test: { value, expected: 0x12345678, dispatches: 1, validation: validation?.message ?? null,
        compilation: compilation.messages.map((m) => ({ type: m.type, message: m.message })), errors } };
    buffer.destroy(); read.destroy(); device.destroy(); return result;
  });
  raw.layout = layoutLedger(raw.probe.deviceLimits);
  const identity = JSON.stringify(raw.probe.adapterInfo) +
    String(raw.chrome.system.gpu.auxAttributes?.glRenderer ?? "");
  raw.targetMatched = identity.toLowerCase().includes(target.toLowerCase());
  console.log(JSON.stringify({ stage: "probe", adapter: raw.probe.adapterInfo, targetMatched: raw.targetMatched, output }));
  await save();
  if (!raw.targetMatched && !args.includes("--allow-other-device")) throw Error(`Requested ${target} unavailable; run explicitly with --allow-other-device for separate reference data`);
  if (!args.includes("--probe-only")) {
    for (let cold = 0; cold < coldRepeats; cold++) {
    raw.activeCold = cold;
    if (cold > 0) {
      await page.goto("about:blank");
      await page.waitForTimeout(1000);
    }
    if (!existsSync(resolve(root, spec.release))) throw Error("Scene manifest missing; no cook/repack allowed");
    await page.goto(`http://127.0.0.1:${port}/integrated/${spec.folder}/?performanceCapture=1`, { waitUntil: "domcontentloaded" });
    const deadline = Date.now() + timeoutMs;
    let startFrame = null;
    while (Date.now() < deadline) {
      const snapshot = await page.evaluate((global) => ({ report: window[global]?.report() ?? null,
        status: window.rendererDevTools?.status() ?? null }), spec.global);
      raw.polls.push({ cold, at: Date.now(), ...snapshot });
      console.log(JSON.stringify({ stage: "startup", phase: snapshot.report?.phase,
        frame: snapshot.status?.frame, failure: snapshot.report?.failure }));
      if (snapshot.report?.failure) throw Error(JSON.stringify(snapshot.report.failure));
      if (snapshot.status?.ready) {
        startFrame ??= snapshot.status.frame;
        const report = snapshot.report;
        const loadReady = report?.load ? report.load.fullGeometrySettled && report.load.fullQualityMs !== null
          : report?.ready;
        if (loadReady && snapshot.status.frame >= startFrame + warmup) break;
      }
      await save();
      await page.waitForTimeout(2000);
    }
    if (Date.now() >= deadline) throw Error("Startup/warmup timeout; no complete baseline");
    const moduleUrl = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/architecture-reconstruction/host.mjs`;
    await page.evaluate(async (url) => { window.phase0Ledger = (await import(url)).installLedger(); }, moduleUrl);
    ledger = true;
    raw.runtimeProbe = await page.evaluate(() => {
      const r = window.rendererDevTools.inspectRenderer();
      const limits = Object.fromEntries(Object.getOwnPropertyNames(Object.getPrototypeOf(r.device.limits))
        .filter((k) => typeof r.device.limits[k] === "number").map((k) => [k, r.device.limits[k]]));
      return { adapter: r.adapter_info, features: [...r.device.features], limits, initial: window.phase0Ledger.detail() };
    });
    for (let repeat = 0; repeat < repeats; repeat++) {
      for (const kind of ["normal", "timestamp"]) {
        console.log(JSON.stringify({ stage: "window", repeat, kind, frames }));
        let remaining = frames;
        let chunk = 0;
        while (remaining > 0) {
          // Existing demo reserves 512 capture slots. Keep each bounded capture
          // below that capacity; retain all chunks and aggregate only raw samples.
          const count = Math.min(remaining, 128);
          const result = await page.evaluate(async ({ kind, frames, timeoutMs }) =>
            window.phase0Ledger.run(kind, frames, timeoutMs), { kind, frames: count, timeoutMs });
          raw.windows.push({ cold, repeat, chunk: chunk++, ...result });
          remaining -= count;
          await save();
          if (!result.complete) throw Error(result.failure ?? "Incomplete diagnostic window");
        }
        const processes = await cdp.send("SystemInfo.getProcessInfo");
        const telemetry = { at: Date.now(), processes };
        try {
          const ids = processes.processInfo.map((p) => p.id).filter(Number.isInteger);
          telemetry.processMemory = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command",
            `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`],
            { encoding: "utf8", windowsHide: true }));
          telemetry.nvidia = execFileSync("nvidia-smi", ["--query-gpu=name,memory.used,temperature.gpu,utilization.gpu", "--format=csv,noheader"],
            { encoding: "utf8", windowsHide: true });
        } catch (e) { telemetry.unavailable = String(e); }
        raw.processSamples.push(telemetry);
        await save();
      }
    }
    await page.screenshot({ path: resolve(output, `scene-${cold}.png`) });
    await page.evaluate(() => window.phase0Ledger.dispose()); ledger = false;
    raw.eventsBeforeDispose = await page.evaluate(() => {
      const ledger = window.rendererDevTools.inspectRenderer().graphics.resource_accounting;
      ledger.beginRecording(); return ledger.snapshot(true);
    });
    await page.evaluate(() => {
      window.phase0Accounting = window.rendererDevTools.inspectRenderer().graphics.resource_accounting;
    });
    await page.evaluate(async (global) => window[global].release(), spec.global);
    raw.teardown = await page.evaluate((global) => ({ report: window[global].report(),
      resources: window.phase0Accounting.snapshot(true),
      events: window.phase0Accounting.endRecording() }), spec.global);
    (raw.teardowns ??= []).push({ cold, ...raw.teardown });
    await save();
    }
  }
} catch (e) {
  raw.failure = String(e.stack ?? e); console.error(raw.failure); process.exitCode = 1;
} finally {
  if (ledger) {
    try { await chrome.page.evaluate(() => window.phase0Ledger.dispose()); } catch (e) { raw.cleanupFailure = String(e); }
  }
  await chrome?.close();
  await server?.close();
  raw.ended = new Date().toISOString();
  raw.sourceChanged = (await sourceIdentity(root)) !== raw.source.sourceSha256;
  raw.harnessChanged = JSON.stringify(await harnessIdentity()) !== JSON.stringify(raw.harness);
  await save();
  console.log(JSON.stringify({ stage: "finished", output, failure: raw.failure ?? null }));
}
