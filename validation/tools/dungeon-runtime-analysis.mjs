// Serial diagnostics against the existing full Dungeon host. No production shader changes.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
import { installDungeonGpuAudit } from "./dungeon-gpu-audit.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) => (args.includes(`--${key}`) ? args[args.indexOf(`--${key}`) + 1] : fallback);
const root = resolve(option("source-root", resolve(import.meta.dirname, "../..")));
const suite = option("suite", "baseline");
const rounds = Number(option("rounds", "3"));
const frames = Number(option("frames", "128"));
const windowMs = Number(option("window-ms", "6000"));
const warmup = Number(option("warmup", "90"));
const vsmSpecialize = args.includes("--vsm-specialize");
const width = Number(option("width", "1920"));
const height = Number(option("height", "1080"));
const out = resolve(root, option("out", `.local/validation/dungeon-runtime-2026-11-04/${suite}`));
const url = new URL(
  option("url", "http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html"),
);
url.searchParams.set("devtools", "1");
if (suite === "gi" || args.includes("--gi")) url.searchParams.set("gi", "1");
if (option("native-slice", null)) url.searchParams.set("nativeCostSlice", option("native-slice"));
assert.ok(
  [
    "pilot",
    "baseline",
    "isolation",
    "lifecycle",
    "profile",
    "gi",
    "throughput",
    "motion",
    "span",
    "facts",
    "overlap",
    "vsm",
    "recheck",
  ].includes(suite),
);
assert.ok(frames >= 16 && frames <= 128 && rounds >= 1 && rounds <= 4);
if (suite === "throughput") url.searchParams.set("performanceCapture", "1");
await mkdir(out, { recursive: true });
const report = {
  schema: "dungeon-runtime-diagnostic-v1",
  suite,
  url: url.href,
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirtyPaths: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
  options: {
    rounds,
    frames,
    windowMs,
    warmup,
    width,
    height,
    headless: !args.includes("--headed"),
    audit: args.includes("--audit"),
    vsmSpecialize,
    sourceRoot: root,
    gi: suite === "gi" || args.includes("--gi"),
    resourceAudit: args.includes("--resource-audit"),
    reuseProof: args.includes("--reuse-proof"),
    facts: args.includes("--facts"),
    nativeReplay: args.includes("--native-replay"),
    settledInterior: args.includes("--settled-interior"),
    aoMode: option("ao-mode", null),
    reflectionResolution: option("reflection-resolution", "low-rate"),
    admissionProfile: option("admission-profile", "latency"),
  },
  startedAt: new Date().toISOString(),
  windows: [],
  errors: [],
  sensors: [],
  network: [],
  formalPerformanceQualified: false,
};
const sourcePaths = execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "engine/src",
    "examples/lib",
    "examples/shared",
    "examples/integrated/dungeon-warkarma-texture-compression",
  ],
  { cwd: root, encoding: "utf8" },
)
  .trim()
  .split(/\r?\n/)
  .filter((p) => /\.(ts|wgsl|mjs|html|json)$/.test(p) && existsSync(resolve(root, p)));
const fingerprints = Object.fromEntries(
  await Promise.all(
    sourcePaths.map(async (p) => [
      p,
      createHash("sha256")
        .update(await readFile(resolve(root, p)))
        .digest("hex"),
    ]),
  ),
);
await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprints, null, 2));
let run, sensorProcess, cdp;
let phase = "initialization";
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
const progress = (value) => console.log(JSON.stringify({ phase, ...value }));
try {
  sensorProcess = spawn(
    "nvidia-smi",
    [
      "--query-gpu=timestamp,name,driver_version,temperature.gpu,utilization.gpu,utilization.memory,clocks.gr,clocks.mem,power.draw,pstate,memory.used,memory.total,clocks_event_reasons.sw_thermal_slowdown,clocks_event_reasons.hw_thermal_slowdown",
      "--format=csv,noheader,nounits",
      "--loop-ms=1000",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let pending = "";
  sensorProcess.stdout.on("data", (chunk) => {
    pending += chunk.toString();
    let i;
    while ((i = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      report.sensors.push({ at: Date.now(), phase, values: line.split(",").map((v) => v.trim()) });
    }
  });
  sensorProcess.on("error", (e) => report.errors.push({ kind: "sensor", message: String(e) }));
  sensorProcess.stderr.on("data", (s) => report.errors.push({ kind: "sensor", message: String(s) }));
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: report.options.headless,
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--enable-dawn-features=allow_unsafe_apis",
      "--enable-precise-memory-info",
    ],
  });
  const page = run.page;
  page.setDefaultTimeout(180000);
  report.chrome = run.chromeVersion;
  report.transport = run.transport;
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  cdp.on("Network.responseReceived", (e) =>
    report.network.push({
      phase,
      type: "response",
      at: e.timestamp,
      status: e.response.status,
      url: e.response.url,
      disk: e.response.fromDiskCache,
    }),
  );
  cdp.on("Network.loadingFinished", (e) =>
    report.network.push({ phase, type: "finished", at: e.timestamp, bytes: e.encodedDataLength }),
  );
  page.on("pageerror", (e) => report.errors.push({ phase, kind: "page", message: String(e) }));
  page.on("console", (m) => {
    if (m.type() === "error") report.errors.push({ phase, kind: "console", message: m.text() });
  });
  await page.setViewportSize({ width, height });
  if (args.includes("--resource-audit"))
    await page.addInitScript(installDungeonGpuAudit, { readbackUsage: false });
  await page.addInitScript(
    ({ audit, vsmSpecialize }) => {
      window.runtimeProbe = {
        longTasks: [],
        counts: {},
        pipelines: [],
        deviceErrors: [],
        raf: [],
        active: false,
      };
      const p = window.runtimeProbe;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) p.longTasks.push({ at: e.startTime, ms: e.duration });
      }).observe({ type: "longtask", buffered: true });
      const tick = (at) => {
        if (p.active) p.raf.push({ timestamp: at, host: performance.now() });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      if (vsmSpecialize) {
        // Controlled compiler experiment, stable-pcf only, in this disposable page.
        // Same selected algorithm; delete unreachable point/PCSS branches at compile time.
        p.specializedModules = [];
        const create = GPUDevice.prototype.createShaderModule;
        GPUDevice.prototype.createShaderModule = function (descriptor) {
          const marker = "let mode = vsm_constants.control.z;";
          if (descriptor.code.includes(marker)) {
            p.specializedModules.push({ label: descriptor.label, at: performance.now() });
            return create.call(this, {
              ...descriptor,
              code: descriptor.code.replace(marker, "let mode = 1u;"),
            });
          }
          return create.call(this, descriptor);
        };
      }
      if (!audit) return;
      const count = (key) => {
        p.counts[key] = (p.counts[key] ?? 0) + 1;
      };
      // Counts only; no shader, resource contents, pass descriptors or GPU work are changed.
      for (const [proto, names] of [
        [
          GPUDevice.prototype,
          [
            "createBuffer",
            "createTexture",
            "createBindGroup",
            "createCommandEncoder",
            "createShaderModule",
            "createComputePipeline",
            "createComputePipelineAsync",
            "createRenderPipeline",
            "createRenderPipelineAsync",
          ],
        ],
        [
          GPUCommandEncoder.prototype,
          [
            "beginComputePass",
            "beginRenderPass",
            "copyBufferToBuffer",
            "copyTextureToBuffer",
            "copyBufferToTexture",
            "copyTextureToTexture",
            "clearBuffer",
            "resolveQuerySet",
          ],
        ],
        [
          GPUComputePassEncoder.prototype,
          ["dispatchWorkgroups", "dispatchWorkgroupsIndirect", "setBindGroup", "setPipeline"],
        ],
        [
          GPURenderPassEncoder.prototype,
          [
            "draw",
            "drawIndirect",
            "drawIndexed",
            "drawIndexedIndirect",
            "executeBundles",
            "setBindGroup",
            "setPipeline",
          ],
        ],
        [
          GPUQueue.prototype,
          ["submit", "writeBuffer", "writeTexture", "copyExternalImageToTexture", "onSubmittedWorkDone"],
        ],
        [GPUBuffer.prototype, ["mapAsync", "destroy"]],
        [GPUTexture.prototype, ["createView", "destroy"]],
      ])
        for (const name of names) {
          const original = proto[name];
          if (!original) continue;
          const key = `${proto.constructor.name}.${name}`;
          proto[name] = function (...callArgs) {
            count(key);
            if (name.includes("Pipeline") && name.startsWith("create"))
              p.pipelines.push({ at: performance.now(), name, label: callArgs[0]?.label });
            return original.apply(this, callArgs);
          };
        }
    },
    { audit: report.options.audit, vsmSpecialize },
  );
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 120000 });
  report.navigation = { at: Date.now(), pageOrigin: await page.evaluate(() => performance.timeOrigin) };
  const waitUntil = async (predicate, value, timeout = 180000) =>
    page.waitForFunction(predicate, value, { polling: 1000, timeout });
  await waitUntil(
    () =>
      window.rendererDevTools?.report().failure ||
      window.rendererDevTools?.report().load.firstUsefulMs != null,
  );
  report.firstUseful = await page.evaluate(() => window.rendererDevTools.report());
  await save();
  assert.equal(report.firstUseful.failure, null);
  phase = "refinement";
  await waitUntil(() => {
    const r = window.rendererDevTools.report();
    return (
      r.failure ||
      (r.load.fullGeometrySettled &&
        r.load.fullQualityMs != null &&
        !r.texture?.virtual?.pending &&
        !r.geometryPages?.retiring)
    );
  });
  if (option("ao-mode", null)) {
    await page.evaluate((aoMode) => window.rendererDevTools.setEffects({ aoMode }), option("ao-mode"));
  }
  if (option("reflection-resolution", null)) {
    await page.evaluate((reflectionResolution) => window.rendererDevTools.setEffects({ reflectionResolution }),
      option("reflection-resolution"));
  }
  if (option("ao-radius", null)) {
    await page.evaluate(({radius,power}) => window.rendererDevTools.inspectRenderer().setAmbientOcclusionSettings({radiusMeters:radius,finalValuePower:power}),
      {radius:Number(option("ao-radius")),power:Number(option("ao-power","2"))});
  }
  report.loaded = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.loaded.failure, null);
  assert.equal(report.loaded.fixture, false);
  assert.equal(report.loaded.asset.triangles, 86875);
  assert.equal(report.loaded.renderState.surfelGi.enabled, suite === "gi" || args.includes("--gi"));
  if (vsmSpecialize) assert.equal(report.loaded.renderState.vsmSettings.filterMode, "stable-pcf");
  report.page = await page.evaluate(() => ({
    dpr: devicePixelRatio,
    visibility: document.visibilityState,
    ua: navigator.userAgent,
    screen: { width: screen.width, height: screen.height },
    canvas: [...document.querySelectorAll("canvas")].map((c) => ({
      width: c.width,
      height: c.height,
      css: c.getBoundingClientRect().toJSON(),
    })),
  }));
  await page.evaluate(
    (engine) => {
      window.rendererDevTools.metadata(engine);
      window.rendererDevTools.disposeUi();
    },
    { commit: report.revision, version: null, dirty: report.dirtyPaths.length > 0 },
  );
  if (["profile", "motion", "span", "overlap", "recheck", "facts"].includes(suite)) {
    await page.evaluate(
      async (moduleUrl) => {
        const renderer = window.rendererDevTools.inspectRenderer();
        window.runtimeProbe.renderer = renderer;
        const original = renderer.render;
        window.runtimeProbe.renderCalls = [];
        renderer.render = function (...a) {
          window.runtimeProbe.renderer = this;
          const begin = performance.now(),
            first = this.frame_count;
          const value = original.apply(this, a);
          if (window.runtimeProbe.active)
            window.runtimeProbe.renderCalls.push({
              at: begin,
              ms: performance.now() - begin,
              first,
              after: this.frame_count,
            });
          return value;
        };
      },
      `/@fs/${root.replaceAll("\\", "/")}/engine/src/render/pipeline/RendererCore.ts`,
    );
  }
  if (suite === "recheck") {
    await page.evaluate(
      async ({ base, reuseProof }) => {
        const p = window.runtimeProbe;
        p.submissions = [];
        p.poolGets = { buffer: 0, bufferReuse: 0, texture: 0, textureReuse: 0 };
        p.vsmSamples = [];
        p.vsmReadbacks = [];
        p.poolSeen = { buffer: new WeakSet(), texture: new WeakSet() };
        p.queueReuse = { buffer: 0, texture: 0 };
        const { GPUCommandContext } = await import(base + "/framegraph/GPUCommandContext.ts");
        const finish = GPUCommandContext.prototype.finish;
        GPUCommandContext.prototype.finish = function (...args) {
          const start = performance.now();
          const result = finish.apply(this, args);
          if (this.wasSubmitted && p.vsmReadbacks.length) {
            const reads = p.vsmReadbacks.splice(0);
            for (const read of reads)
              void read.buffer.mapAsync(GPUMapMode.READ).then(
                () => {
                  read.record.words = Array.from(new Uint32Array(read.buffer.getMappedRange()));
                  read.buffer.unmap();
                  read.buffer.destroy();
                },
                (error) => {
                  read.record.error = String(error);
                  read.buffer.destroy();
                },
              );
          }
          if (p.active && this.wasSubmitted && this.label === "Renderer/visibility-frame") {
            const renderer = p.renderer;
            const entry = {
              at: this.submittedAtMs,
              finishMs: this.finishCpuMs,
              submitMs: this.submitCpuMs,
              closeMs: performance.now() - start,
              completedAt: null,
              coordinator: renderer._frameCoordinator.evidence(),
            };
            p.submissions.push(entry);
            void this.gpuDone.then(
              () => {
                entry.completedAt = performance.now();
              },
              (error) => {
                entry.failure = String(error);
              },
            );
            if (p.submissions.length % 16 === 0)
              entry.pools = {
                buffer: renderer.graphics.buffer_allocator_main.evidence(),
                texture: renderer.graphics.allocator_textures.evidence(),
                stagingBytes: renderer.graphics.buffer_allocator_staging.gpu_memory_usage,
              };
          }
          return result;
        };
        for (const [kind, file, name] of [
          ["buffer", "GPUBufferAllocator", "GPUBufferAllocator"],
          ["texture", "GPUTextureAllocator", "GPUTextureAllocator"],
        ]) {
          const type = (await import(base + "/gpu/" + file + ".ts"))[name];
          const pending = new WeakMap();
          if (reuseProof && type.prototype.releaseSubmitted) {
            const release = type.prototype.releaseSubmitted;
            type.prototype.releaseSubmitted = function (resource, fence) {
              const token = {};
              pending.set(resource, token);
              void fence.then(
                () => {
                  if (pending.get(resource) === token) pending.delete(resource);
                },
                () => {
                  if (pending.get(resource) === token) pending.delete(resource);
                },
              );
              return release.call(this, resource, fence);
            };
          }
          const get = type.prototype.get;
          type.prototype.get = function (...args) {
            const resource = get.apply(this, args);
            if (p.active) {
              p.poolGets[kind]++;
              if (p.poolSeen[kind].has(resource)) p.poolGets[kind + "Reuse"]++;
              if (reuseProof && pending.has(resource)) p.queueReuse[kind]++;
            }
            p.poolSeen[kind].add(resource);
            return resource;
          };
        }
        if (reuseProof) {
          // Copies are enabled only by a --facts window, after performance sampling.
          // They share the production encoder and never determine visible work.
          const begin = GPUCommandEncoder.prototype.beginComputePass;
          GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
            const pass = begin.call(this, descriptor);
            if (descriptor?.label === "VSM/complete demand and ordered residency") {
              const end = pass.end.bind(pass),
                encoder = this;
              pass.end = () => {
                end();
                if (!p.vsmFactsEnabled || !p.active || p.vsmSamples.length >= 32) return;
                const vsm = [...p.renderer.worldStates.values()].find((world) => world.vsm)?.vsm;
                if (!vsm) return;
                const sources = [
                  ["raw", vsm.requestedPages, vsm.requestedPages.size],
                  ["demand", vsm.demand, 16],
                  ["admission", vsm.getBuffer("admissionStatistics"), 144],
                  ["allocation", vsm.allocation, 16],
                  ["overflow", vsm.overflowCounters, 32],
                  ["activeWords", vsm.getBuffer("demandWords"), 16],
                ].filter((item) => item[1] && item[1].usage & GPUBufferUsage.COPY_SRC);
                let size = 0;
                const fields = sources.map(([name, buffer, bytes]) => {
                  const field = { name, offset: size, bytes };
                  size += bytes;
                  return field;
                });
                const buffer = p.renderer.device.createBuffer({
                  label: "Diagnostic/VSM frame facts",
                  size,
                  usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
                });
                sources.forEach((source, index) =>
                  encoder.copyBufferToBuffer(source[1], 0, buffer, fields[index].offset, source[2]),
                );
                const record = { at: performance.now(), fields, words: null };
                p.vsmSamples.push(record);
                p.vsmReadbacks.push({ buffer, record });
              };
            }
            return pass;
          };
        }
      },
      { base: `/@fs/${root.replaceAll("\\", "/")}/engine/src`, reuseProof: args.includes("--reuse-proof") },
    );
  }
  const defaultCamera = report.loaded.renderState.camera;
  const waitFrames = async (n = warmup) => {
    const first = await page.evaluate(() => window.rendererDevTools.status().frame);
    await waitUntil(
      (target) =>
        window.rendererDevTools.status().frame >= target || window.rendererDevTools.report().failure,
      first + n,
    );
    assert.equal(await page.evaluate(() => window.rendererDevTools.report().failure), null);
  };
  const metrics = async () =>
    Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  const startWindow = async (name, mode, facts = false) => {
    phase = name;
    progress({ state: "start", mode });
    const beforeReport = await page.evaluate(() => window.rendererDevTools.report());
    const beforeMetrics = await metrics();
    const before = await page.evaluate(
      ({ mode, frames, facts }) => {
        const h = window.rendererDevTools;
        h.resetSamples();
        const p = window.runtimeProbe;
        p.raf = [];
        p.renderCalls = [];
        if (p.submissions) p.submissions = [];
        if (p.poolGets) for (const key in p.poolGets) p.poolGets[key] = 0;
        if (p.queueReuse) for (const key in p.queueReuse) p.queueReuse[key] = 0;
        if (p.vsmSamples) p.vsmSamples = [];
        p.vsmFactsEnabled = facts;
        p.active = true;
        if (mode === "capture")
          h.beginCapture({
            frames,
            timestampEveryAttempts: 1,
            workFacts: facts,
            geometryHeaders: facts,
            vsmHeaders: facts,
            visibilityCounters: facts,
            counterEveryAttempts: 1,
          });
        return {
          at: performance.now(),
          frame: h.status().frame,
          counts: { ...p.counts },
          longTaskIndex: p.longTasks.length,
        };
      },
      { mode, frames: facts ? 32 : frames, facts },
    );
    return { name, mode, beforeReport, beforeMetrics, before, hostStart: Date.now() };
  };
  const finishWindow = async (w) => {
    const after = await page.evaluate(() => {
      const p = window.runtimeProbe;
      p.active = false;
      return {
        at: performance.now(),
        frame: window.rendererDevTools.status().frame,
        counts: { ...p.counts },
        raf: p.raf,
        renderCalls: p.renderCalls,
        longTasks: p.longTasks,
        observations: structuredClone(window.rendererDevTools.observations()),
        status: window.rendererDevTools.status(),
        submissions: p.submissions,
        poolGets: p.poolGets,
        queueReuse: p.queueReuse,
        vsmSamples: p.vsmSamples,
        resourceAudit: window.dungeonGpuAudit?.snapshot(),
        diagnosticState: p.renderer
          ? {
              coordinator: p.renderer._frameCoordinator.evidence(),
              bufferPool: p.renderer.graphics.buffer_allocator_main.evidence(),
              texturePool: p.renderer.graphics.allocator_textures.evidence(),
              memory: p.renderer.memoryEvidence(),
              graph: p.renderer.mainFrameGraphEvidence(),
              programs: p.renderer.graphics.appearance_programs.evidence(),
            }
          : null,
      };
    });
    const afterMetrics = await metrics();
    const afterReport = await page.evaluate(() => window.rendererDevTools.report());
    const record = { ...w, after, afterMetrics, afterReport, hostEnd: Date.now() };
    if (w.mode === "capture") {
      const capture = await page.evaluate(() => window.rendererDevTools.capture());
      record.captureState = capture.capture;
      record.captureFile = `${w.name}.capture.json`;
      await writeFile(resolve(out, record.captureFile), JSON.stringify(capture));
      await page.evaluate(() => {
        window.rendererDevTools.releaseCapture();
        window.rendererDevTools.select({ enabled: false });
      });
    }
    await writeFile(resolve(out, `${w.name}.json`), JSON.stringify(record));
    report.windows.push({
      name: w.name,
      mode: w.mode,
      file: `${w.name}.json`,
      submitted: after.frame - w.before.frame,
      wallMs: after.at - w.before.at,
      fps: ((after.frame - w.before.frame) * 1000) / (after.at - w.before.at),
    });
    await save();
    progress(report.windows.at(-1));
    assert.equal(afterReport.failure, null);
    return record;
  };
  const measure = async (name, mode = "capture", facts = false, motion = false) => {
    const w = await startWindow(name, mode, facts);
    if (motion) {
      w.motion = await page.evaluate(
        async ({ duration, camera }) => {
          const start = performance.now();
          const target = camera.target;
          const dx = camera.position[0] - target[0],
            dz = camera.position[2] - target[2];
          while (performance.now() - start < duration) {
            await new Promise(requestAnimationFrame);
            const t = Math.min(1, (performance.now() - start) / duration);
            const angle = Math.sin(t * Math.PI * 2) * 0.65;
            const zoom = 1 - 0.72 * Math.sin(t * Math.PI) ** 2;
            window.rendererDevTools.setCamera(
              [
                target[0] + (dx * Math.cos(angle) - dz * Math.sin(angle)) * zoom,
                target[1] + (camera.position[1] - target[1]) * zoom,
                target[2] + (dx * Math.sin(angle) + dz * Math.cos(angle)) * zoom,
              ],
              target,
              false,
            );
          }
          window.rendererDevTools.setCamera(camera.position, target, false);
          return { start, end: performance.now(), duration };
        },
        { duration: windowMs, camera: defaultCamera },
      );
    } else if (mode === "capture") {
      await waitUntil(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
        null,
      );
    } else {
      await page.evaluate((ms) => new Promise((yes) => setTimeout(yes, ms)), windowMs);
    }
    if (mode === "capture" && motion)
      await waitUntil(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
        null,
      );
    return finishWindow(w);
  };
  await page.evaluate(() => window.rendererDevTools.select({ enabled: false }));
  await waitFrames();
  if (option("admission-profile", null)) {
    await page.evaluate(
      (profile) => window.rendererDevTools.setEffects({ admissionProfile: profile }),
      option("admission-profile"),
    );
    await waitFrames();
  }
  await page.screenshot({ path: resolve(out, "default.png") });
  if (["pilot", "baseline", "throughput", "gi"].includes(suite)) {
    for (let i = 0; i < rounds; i++) {
      await measure(`default-off-${i}`, "off");
      await measure(`default-gpu-${i}`);
      await waitFrames(30);
    }
    await measure("default-work", "capture", true);
    if (suite === "baseline") {
      // A fixed close view with dense foreground occlusion, preserved in the artifact.
      await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
      await waitFrames(120);
      await page.screenshot({ path: resolve(out, "interior.png") });
      for (let i = 0; i < rounds; i++) {
        await measure(`interior-off-${i}`, "off");
        await measure(`interior-gpu-${i}`);
      }
      await measure("interior-work", "capture", true);
      await page.evaluate((c) => window.rendererDevTools.setCamera(c.position, c.target), defaultCamera);
      await waitFrames(90);
      for (let i = 0; i < rounds; i++) {
        await measure(`motion-${i}`, "off", false, true);
        await measure(`post-motion-immediate-${i}`, "off");
        await waitFrames(90);
        await measure(`post-motion-gpu-${i}`);
      }
    }
  }
  if (suite === "recheck") {
    const quick = args.includes("--static-only");
    for (let i = 0; i < rounds; i++) {
      await measure(`default-off-${i}`, "off");
      await measure(`default-gpu-${i}`);
      if (quick) continue;
      await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
      await measure(`interior-inflow-${i}`, "off");
      if (args.includes("--inflow-capture")) await measure(`interior-inflow-work-${i}`, "capture", true);
      await waitFrames();
      if (args.includes("--settled-interior"))
        await waitUntil(() => {
          const report = window.rendererDevTools.report();
          return (
            report.failure ||
            (report.load.refinement?.phase === "view-settled" && !report.texture?.virtual?.pending)
          );
        });
      await page.screenshot({ path: resolve(out, `interior-${i}.png`) });
      await measure(`interior-off-${i}`, "off");
      await measure(`interior-gpu-${i}`);
      if (args.includes("--facts")) await measure(`interior-work-${i}`, "capture", true);
      await page.evaluate((c) => window.rendererDevTools.setCamera(c.position, c.target), defaultCamera);
      await waitFrames();
      await measure(`motion-gpu-${i}`, "capture", false, true);
      if (args.includes("--inflow-capture")) await measure(`motion-work-${i}`, "capture", true, true);
      await measure(`post-motion-immediate-${i}`, "off");
      await waitFrames();
      await measure(`post-motion-gpu-${i}`);
      await page.evaluate(() => window.rendererDevTools.setCamera([2.3, 7, -90], [2.3, 7, -180]));
      await measure(`look-away-${i}`, "off");
      await page.evaluate((c) => window.rendererDevTools.setCamera(c.position, c.target), defaultCamera);
      await measure(`return-inflow-${i}`, "off");
      if (args.includes("--inflow-capture")) await measure(`return-inflow-work-${i}`, "capture", true);
      await waitFrames();
      await measure(`return-stable-gpu-${i}`);
    }
    if (args.includes("--facts")) {
      await measure("default-work", "capture", true);
      report.productionFacts = await page.evaluate(async () => {
        const r = window.runtimeProbe.renderer;
        const worlds = [...r.worldStates.values()];
        const scene = [...r.worldStates.keys()][0];
        const native = r.graphics.render_world.runtime(scene)?.nativeMaterials;
        const shaders = native
          ? native.publication.bins.map((bin) => {
              const source = native.publication.descriptor(bin.programIndex).source;
              const begin = source.indexOf("fn vsm_sample_query(");
              const end = source.indexOf("var<private> vsm_visibility_qualified", begin);
              return {
                programIndex: bin.programIndex,
                bindingSet: bin.bindingSet,
                sourceBytes: source.length,
                filterEntry: begin >= 0 ? source.slice(begin, end) : null,
              };
            })
          : [];
        const vsm = worlds.find((world) => world.vsm)?.vsm;
        const reflection = r._defaultViewState.reflection;
        const reflectionEvidence = reflection ? {
          allocatedBytes: reflection.allocatedBytes,
          reservedBytes: reflection.reservedBytes,
          capacity: reflection.active.capacity,
          textures: reflection.active.textures.map((texture) => ({ label: texture.label,
            width: texture.width, height: texture.height, format: texture.format,
            mipLevelCount: texture.mipLevelCount, layers: texture.depthOrArrayLayers })),
          buffers: reflection.active.buffers.map((buffer) => ({ label: buffer.label, bytes: buffer.size })),
          phase: reflection.phase
        } : null;
        if (!vsm) return { shaders, reflectionEvidence };
        // Cold diagnostic copy only after ordinary performance windows. Uses
        // an independent readback submit and never steers production work.
        await r.device.queue.onSubmittedWorkDone();
        const entries = [
          ["raw", vsm.requestedPages, 0, vsm.requestedPages.size],
          ["demand", vsm.demand, 0, 16],
          ["admission", vsm.getBuffer("admissionStatistics"), 0, 144],
          ["allocation", vsm.allocation, 0, 16],
          ["overflow", vsm.overflowCounters, 0, 32],
          ["activeWords", vsm.getBuffer("demandWords"), 0, 16],
        ].filter((entry) => entry[1] && entry[1].usage & GPUBufferUsage.COPY_SRC);
        const reads = entries.map((entry) =>
          r.device.createBuffer({ size: entry[3], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
        );
        const encoder = r.device.createCommandEncoder();
        entries.forEach((entry, i) => encoder.copyBufferToBuffer(entry[1], entry[2], reads[i], 0, entry[3]));
        r.device.queue.submit([encoder.finish()]);
        const values = {};
        for (let i = 0; i < entries.length; i++) {
          await reads[i].mapAsync(GPUMapMode.READ);
          values[entries[i][0]] = Array.from(new Uint32Array(reads[i].getMappedRange()));
          reads[i].unmap();
          reads[i].destroy();
        }
        return { shaders, reflectionEvidence, values, capabilities: vsm.capabilities };
      });
    }
    if (args.includes("--native-replay")) {
      // Supplemental frozen full-Dungeon replay. Ordinary performance windows
      // above remain untouched; reuse the existing exact-HDR comparison oracle.
      await page.evaluate(
        async (base) => {
          const p = window.runtimeProbe;
          const { NativeSurface } = await import(base + "/render/surface/NativeSurface.ts");
          const prepare = NativeSurface.prototype.prepareFrameNow;
          NativeSurface.prototype.prepareFrameNow = function (frame, ...rest) {
            p.nativeReplayFrame = frame;
            return prepare.call(this, frame, ...rest);
          };
        },
        `/@fs/${root.replaceAll("\\", "/")}/engine/src`,
      );
      await waitFrames(4);
      report.nativeReplay = await page.evaluate(
        async (base) => {
          const p = window.runtimeProbe,
            r = p.renderer;
          const render = r.render;
          r.render = () => {};
          try {
            await r.device.queue.onSubmittedWorkDone();
            const scene = [...r.worldStates.keys()][0];
            const native = r.graphics.render_world.runtime(scene).nativeMaterials;
            const { compareNativeVsmFilters } = await import(
              base + "/engine/tests/oracle/vsm-native-filter-performance.mjs"
            );
            return await compareNativeVsmFilters(
              r.device,
              p.nativeReplayFrame,
              native.active.sources,
              r.graphics.appearance_programs,
            );
          } finally {
            r.render = render;
          }
        },
        `/@fs/${root.replaceAll("\\", "/")}`,
      );
    }
  }
  if (suite === "isolation") {
    const variants = [
      ["default", {}],
      ["scale75", { renderScale: 0.75 }],
      ["scale50", { renderScale: 0.5 }],
      ["no-sssr", { sssr: false }],
      ["no-ao", { ao: false }],
      ["no-temporal", { temporal: false }],
      ["no-vsm", { shadows: false }],
    ];
    for (let round = 0; round < rounds; round++) {
      const ordered = round % 2 ? [...variants].reverse() : variants;
      for (const [name, patch] of ordered) {
        await page.evaluate(
          (patch) =>
            window.rendererDevTools.setEffects({
              renderScale: 1,
              sssr: true,
              ao: true,
              temporal: true,
              shadows: true,
              ...patch,
            }),
          patch,
        );
        await waitFrames();
        await measure(`${name}-${round}`);
      }
    }
  }
  if (suite === "lifecycle") {
    for (let i = 0; i < rounds; i++) {
      phase = `resize-small-${i}`;
      await page.setViewportSize({ width: 1280, height: 720 });
      await measure(`resize-small-${i}`, "off");
      await waitFrames();
      await measure(`resize-small-stable-${i}`);
      await page.setViewportSize({ width, height });
      await measure(`resize-return-${i}`, "off");
      await waitFrames();
      await measure(`resize-return-stable-${i}`);
      await page.evaluate(() => window.rendererDevTools.setCamera([2.3, 7, -90], [2.3, 7, -180]));
      await measure(`look-away-${i}`, "off");
      await page.evaluate((c) => window.rendererDevTools.setCamera(c.position, c.target), defaultCamera);
      await measure(`return-streaming-${i}`, "off");
      await waitFrames();
      await measure(`return-stable-${i}`);
    }
  }
  if (suite === "profile") {
    const trace = [];
    cdp.on("Tracing.dataCollected", ({ value }) => trace.push(...value));
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
    await cdp.send("Profiler.start");
    await cdp.send("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    await cdp.send("Tracing.start", {
      categories: "v8,disabled-by-default-v8.gc,devtools.timeline",
      options: "record-as-much-as-possible",
    });
    await measure("profile-steady", "off");
    await measure("profile-motion", "off", false, true);
    const tracingDone = new Promise((yes) => cdp.once("Tracing.tracingComplete", yes));
    await cdp.send("Tracing.end");
    await tracingDone;
    await writeFile(resolve(out, "trace.json"), JSON.stringify({ traceEvents: trace }));
    await writeFile(
      resolve(out, "cpu.cpuprofile"),
      JSON.stringify((await cdp.send("Profiler.stop")).profile),
    );
    await writeFile(
      resolve(out, "allocations.json"),
      JSON.stringify((await cdp.send("HeapProfiler.stopSampling")).profile),
    );
    await measure("audit-work", "capture", true);
  }
  if (suite === "motion") {
    for (let i = 0; i < rounds; i++) {
      await measure(`motion-gpu-${i}`, "capture", false, true);
      await measure(`motion-recovery-${i}`, "capture");
      await waitFrames();
    }
  }
  if (suite === "span") {
    for (let i = 0; i < rounds; i++) {
      await measure(`off-${i}`, "off");
      await measure(`full-${i}`, "capture");
      const w = await startWindow(`span-${i}`, "span");
      await page.evaluate((frames) => {
        const r = window.runtimeProbe.renderer.devtools;
        const id = "diagnostic-command-span-only";
        if (!r.profile(id))
          r.registerProfile(
            {
              id,
              mode: "capture",
              groups: ["command-span"],
              timestampScopes: [227],
              timestampEveryAttempts: 1,
              maxGpuIntervals: 1,
              maxReadbackBytesPerSample: 16,
              experimentId: null,
            },
            [],
          );
        const c = r.capacities;
        r.startCapture({
          profileId: id,
          warmupSuccessfulFrames: 0,
          limits: {
            maxFrames: frames,
            maxBytes: c.budgetBytes,
            maxSpansPerFrame: c.spansPerFrame,
            maxMetricSamplesPerFrame: c.metricsPerFrame,
            maxJobs: c.maxJobs,
            maxTopologyVersions: c.maxTopologies,
            prepareTimeoutMs: 120000,
            warmupTimeoutMs: 120000,
            maxRecordDurationMs: 120000,
            drainTimeoutMs: 10000,
          },
        });
        r.capturePrepared();
      }, frames);
      await waitUntil(
        () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
        null,
      );
      w.mode = "capture";
      await finishWindow(w);
    }
  }
  if (suite === "facts") {
    await page.evaluate(
      async (moduleUrl) => {
        const owner = window.rendererDevTools.inspectRenderer()._defaultViewState.reflection;
        const original = owner.dispatchCommon;
        window.runtimeProbe.reflections = [];
        window.runtimeProbe.factRemaining = 0;
        owner.dispatchCommon = function (encoder, stage, ...a) {
          const value = original.call(this, encoder, stage, ...a);
          if (stage === "intersect" && window.runtimeProbe.factRemaining > 0) {
            const p = this.pending;
            const buffer = this.device.createBuffer({
              label: "Diagnostic/SSSR counts",
              size: 8,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            });
            encoder.copyBufferToBuffer(p.set.counts, 0, buffer, 0, 8);
            const record = {
              at: performance.now(),
              phase: this.phase,
              width: p.input.width,
              height: p.input.height,
              lobes: p.input.lobeCount,
              lobe: a[0] === this.commonGroup(p.set, p.input, 0) ? 0 : 1,
              workWidth: p.set.capacity.workWidth ?? p.input.width,
              workHeight: p.set.capacity.workHeight ?? p.input.height,
              counts: null,
            };
            window.runtimeProbe.reflections.push(record);
            window.runtimeProbe.factRemaining--;
            p.command.onFinished.addOne(() => {
              void buffer.mapAsync(GPUMapMode.READ).then(
                () => {
                  record.counts = Array.from(new Uint32Array(buffer.getMappedRange()));
                  buffer.unmap();
                  buffer.destroy();
                },
                (e) => {
                  record.error = String(e);
                  buffer.destroy();
                },
              );
            });
          }
          return value;
        };
      },
      `/@fs/${root.replaceAll("\\", "/")}/engine/src/render/reflections/SssrRuntime.ts`,
    );
    for (const name of ["default", "interior"]) {
      if (name === "interior") {
        await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
        await waitFrames(120);
      }
      await page.evaluate(() => {
        window.runtimeProbe.factRemaining = 64;
      });
      await measure(`sssr-facts-${name}`, "off");
      await writeFile(
        resolve(out, `sssr-${name}.json`),
        JSON.stringify(await page.evaluate(() => window.runtimeProbe.reflections)),
      );
      await page.evaluate(() => {
        window.runtimeProbe.reflections = [];
      });
    }
  }
  if (suite === "overlap") {
    // Disposable diagnostic only: change admission headroom, retaining all pixels,
    // effects, queue fences and the existing two-frame limit. This is not a fix.
    for (const [i, mib] of [256, 512, 512, 256].entries()) {
      await page.evaluate((mib) => {
        window.runtimeProbe.renderer._frameCoordinator.transientOverlapBudget = mib * 1024 ** 2;
      }, mib);
      await waitFrames();
      await measure(`budget-${mib}-${i}`, "off");
      await measure(`budget-${mib}-${i}-gpu`, "capture");
    }
  }
  if (suite === "vsm") {
    for (const [i, mode] of ["stable-pcf", "point", "point", "stable-pcf"].entries()) {
      await page.evaluate((mode) => window.rendererDevTools.setVsm({ filterMode: mode }), mode);
      await waitFrames();
      await measure(`${mode}-${i}`);
    }
  }
  if (suite === "recheck" && args.includes("--profile")) {
    const events = [];
    cdp.on("Tracing.dataCollected", ({ value }) => events.push(...value));
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 1000 });
    await cdp.send("Profiler.start");
    await cdp.send("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    await cdp.send("Tracing.start", {
      categories: "v8,disabled-by-default-v8.gc,devtools.timeline",
      options: "record-as-much-as-possible",
    });
    await measure("cpu-allocation-profile", "off");
    const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await done;
    await writeFile(resolve(out, "trace.json"), JSON.stringify({ traceEvents: events }));
    await writeFile(
      resolve(out, "cpu.cpuprofile"),
      JSON.stringify((await cdp.send("Profiler.stop")).profile),
    );
    await writeFile(
      resolve(out, "allocations.json"),
      JSON.stringify((await cdp.send("HeapProfiler.stopSampling")).profile),
    );
  }
  phase = "release";
  report.beforeRelease = await page.evaluate(() => {
    const { renderer, ...probe } = window.runtimeProbe;
    return {
      report: window.rendererDevTools.report(),
      probe,
      resources: window.rendererDevTools.resources(),
    };
  });
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  assert.equal(report.released.teardown.textureOwnerZero, true);
  assert.equal(report.released.teardown.geometry.totalBytes, 0);
  for (const [p, hash] of Object.entries(fingerprints))
    assert.equal(
      createHash("sha256")
        .update(await readFile(resolve(root, p)))
        .digest("hex"),
      hash,
      `Source changed: ${p}`,
    );
  report.sourceUnchanged = true;
  report.completed = true;
} catch (e) {
  report.failure = { phase, message: String(e), stack: e.stack };
  if (run) {
    try {
      report.failureSnapshot = await run.page.evaluate(() => {
        const { renderer, ...probe } = window.runtimeProbe ?? {};
        return {
          report: window.rendererDevTools?.report(),
          status: window.rendererDevTools?.status(),
          probe,
        };
      });
    } catch (snapshotError) {
      report.snapshotError = String(snapshotError);
    }
  }
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  sensorProcess?.kill();
  await save();
  await run?.close();
}
progress({
  out,
  completed: report.completed ?? false,
  failure: report.failure,
  errors: report.errors.length,
});
