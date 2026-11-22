// Zorah 运动长帧逐帧归因：与 motion.mjs 相同的收敛与输入序列，但不在运动中跑全量 GPU 采集。
// 每个 render() 记录 CPU、configureTraversal 耗时、视图包络重建次数、queue.writeBuffer 字节；
// 每次 submit 记录 onSubmittedWorkDone 完成时刻。输出 frames.json 与长帧分类。
// 用法：node validation/labs/zorah-interaction/motion-frames.mjs <新输出目录> [origin]   （ZORAH_HEADED=1 有头）
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const motionSeconds = Number(process.env.ZORAH_MOTION_SECONDS ?? 12);
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";

let browser;
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(origin.startsWith("https:") || (process.env.ZORAH_QUERY ?? "").includes("https") ? ["--ignore-certificate-errors"] : [])]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  // Count queue traffic before the engine creates its device.
  await page.addInitScript(() => {
    const probe = (window.__frameProbe = { writeBytes: 0, writeCalls: 0, smallWrites: 0, writeSizes: new Map(), submits: [], active: false });
    const write = GPUQueue.prototype.writeBuffer;
    GPUQueue.prototype.writeBuffer = function (buffer, offset, data, dataOffset, size) {
      if (probe.active) {
        const bytes = size !== undefined ? size * (data.BYTES_PER_ELEMENT ?? 1) : (data.byteLength ?? 0) - (dataOffset ?? 0) * (data.BYTES_PER_ELEMENT ?? 1);
        probe.writeBytes += bytes;
        probe.writeCalls++;
        if (bytes <= 64) probe.smallWrites++;
        const bucket = bytes <= 64 ? "<=64B" : bytes <= 4096 ? "<=4KiB" : bytes <= 65536 ? "<=64KiB" : bytes <= 262144 ? "<=256KiB" : ">256KiB";
        probe.writeSizes.set(bucket, (probe.writeSizes.get(bucket) ?? 0) + 1);
      }
      return write.apply(this, arguments);
    };
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function (buffers) {
      const result = submit.apply(this, arguments);
      if (probe.active) {
        const record = { at: performance.now(), done: null, buffers: buffers.length };
        probe.submits.push(record);
        this.onSubmittedWorkDone().then(() => {
          record.done = performance.now();
        });
      }
      return result;
    };
  });
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()) + "\nwindow.__zorahRenderer = () => renderer;\n"
    });
  });
  if (process.env.ZORAH_ADMISSION) await page.addInitScript((value) => (window.__zorahAdmission = value), process.env.ZORAH_ADMISSION);
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + (process.env.ZORAH_QUERY ?? ""));
  await page.waitForFunction(() => window.__zorah?.report().frame > 2 && window.__zorahRenderer?.(), undefined, { timeout: 180000 });
  const hooked = await page.evaluate(async (engine) => {
    const probe = window.__frameProbe;
    // Vite adds ?t= to modules edited while the server runs; import the exact
    // URL the page loaded so the patch lands on the live module instance.
    const loaded = (file) =>
      performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .find((name) => name.includes("/src/render/" + file + ".ts")) ?? engine + "src/render/" + file + ".ts";
    const execution = await import(loaded("ViewGeometryExecution"));
    const envelope = await import(loaded("GeometryTraversalViewEnvelope")).catch(() => null);
    probe.configureMs = 0;
    probe.configureCalls = 0;
    probe.envelopeCreates = 0;
    probe.evidenceMs = 0;
    const proto = execution.ViewGeometryExecution.prototype;
    const configure = proto.configureTraversal;
    proto.configureTraversal = function (...args) {
      const start = performance.now();
      try {
        return configure.apply(this, args);
      } finally {
        probe.configureMs += performance.now() - start;
        probe.configureCalls++;
      }
    };
    if (envelope) {
      const create = envelope.GeometryTraversalViewEnvelope.create;
      envelope.GeometryTraversalViewEnvelope.create = function (...args) {
        probe.envelopeCreates++;
        return create.apply(this, args);
      };
    }
    return { envelope: envelope !== null, executionUrl: loaded("ViewGeometryExecution") };
  }, engineFs);

  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming;
      const q = s?.scheduler ?? {};
      return {
        refinement: r.refinement?.phase,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels,
        pending: s?.scheduler?.pending ?? 0,
        staged: s?.scheduler?.staged ?? 0,
        uploadedBytes: s?.scheduler?.uploadedBytes ?? 0,
        counters: {
          requested: q.requested,
          deduplicated: q.deduplicated,
          stale: q.stale,
          cancelled: q.cancelled,
          lateResults: q.lateResults,
          retries: q.retries,
          resident: q.resident,
          uploadBudgetExhausted: q.uploadBudgetExhausted,
          stageBudgetDeferrals: q.stageBudgetDeferrals,
          stagingBackpressure: q.stagingBackpressure,
          cameraCutBursts: q.adaptive?.cameraCutBursts,
          throttledFrames: q.adaptive?.throttledFrames,
          pressureSamples: q.adaptive?.pressureSamples
        },
        readLatencyP50Ms: q.readLatencyP50Ms,
        camera: r.camera.position
      };
    });
  const loadStart = Date.now();
  let consecutive = 0;
  for (const started = Date.now(); Date.now() - started < 600000; ) {
    const s = await state();
    const settled = s.refinement === "view-settled" && s.pending === 0 && s.staged === 0 && s.pendingModels === 0;
    consecutive = settled ? consecutive + 1 : 0;
    if (consecutive >= 5) break;
    await page.waitForTimeout(1000);
  }
  const settledAt = { loadSeconds: (Date.now() - loadStart) / 1000, ...(await state()) };
  await page.waitForTimeout(3000);

  // Per render() record, then the same motion input as motion.mjs.
  const wrapped = await page.evaluate(() => {
    const probe = window.__frameProbe;
    probe.frames = [];
    const renderer = window.__zorahRenderer();
    if (!renderer) return false;
    // ZORAH_ADMISSION=throughput|latency selects frames in flight (3 / 2) for an A/B.
    if (window.__zorahAdmission) renderer.frameAdmissionProfile = window.__zorahAdmission;
    const render = renderer.render;
    renderer.render = function (...args) {
      if (!probe.active) return render.apply(this, args);
      const before = {
        configureMs: probe.configureMs,
        envelopeCreates: probe.envelopeCreates,
        writeBytes: probe.writeBytes,
        submits: probe.submits.length,
        frame: this.frame_count
      };
      // Why a call does not submit: read-only snapshots of the renderer's own state.
      const coordinator = this._frameCoordinator;
      const gate = {
        publicationEncoding: !!this._publicationEncoding,
        canBeginFrame: coordinator?.canBeginFrame,
        inFlight: coordinator?.inFlight?.size,
        active: coordinator?.active != null
      };
      this._lastFrameDeferral = undefined;
      const start = performance.now();
      try {
        return render.apply(this, args);
      } finally {
        probe.frames.push({
          at: start,
          ms: performance.now() - start,
          submitted: this.frame_count > before.frame,
          configureMs: probe.configureMs - before.configureMs,
          envelopeCreates: probe.envelopeCreates - before.envelopeCreates,
          writeBytes: probe.writeBytes - before.writeBytes,
          submitIndex: probe.submits.length > before.submits ? probe.submits.length - 1 : -1,
          ...(this.frame_count > before.frame ? {} : { deferral: this._lastFrameDeferral ?? null, ...gate })
        });
      }
    };
    return true;
  });
  assert.ok(wrapped, "renderer not reachable from window; expose it before running");

  await page.mouse.move(960, 540);
  await page.mouse.click(960, 540);
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(500);
  const before = await state();
  await page.evaluate(() => {
    window.__frameProbe.active = true;
  });
  const motionStart = Date.now();
  let x = 960;
  let direction = 1;
  await page.mouse.down();
  while (Date.now() - motionStart < motionSeconds * 1000) {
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
  await page.evaluate(() => {
    window.__frameProbe.active = false;
  });
  await page.mouse.up();
  await page.keyboard.up("KeyW");
  await page.waitForTimeout(1000);
  const after = await state();
  const probe = await page.evaluate(() => {
    const p = window.__frameProbe;
    return { frames: p.frames, submits: p.submits, writeCalls: p.writeCalls, smallWrites: p.smallWrites, writeSizes: Object.fromEntries(p.writeSizes) };
  });

  // Join frames with their submit and GPU completion.
  const frames = probe.frames.map((frame) => ({
    ...frame,
    submitAt: frame.submitIndex >= 0 ? probe.submits[frame.submitIndex].at : null,
    gpuDone: frame.submitIndex >= 0 ? probe.submits[frame.submitIndex].done : null
  }));
  const submitted = frames.filter((frame) => frame.submitted && frame.submitAt !== null);
  for (let index = 1; index < submitted.length; index++) {
    submitted[index].interval = submitted[index].submitAt - submitted[index - 1].submitAt;
    const previousDone = submitted[index - 1].gpuDone;
    // GPU busy for this frame ≈ completion gap when the GPU never idles in between.
    submitted[index].gpuGap = submitted[index].gpuDone !== null && previousDone !== null ? submitted[index].gpuDone - Math.max(previousDone, submitted[index].submitAt) : null;
  }
  const long = submitted.filter((frame) => frame.interval > 33.4);
  const percentile = (values, f) => {
    const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * f) - 1)] : null;
  };
  // Frames between two submits that did not submit (admission-deferred render calls).
  const summary = {
    hooked,
    settledAt,
    before,
    after,
    uploadedMiB: (after.uploadedBytes - before.uploadedBytes) / 2 ** 20,
    queueWrites: { calls: probe.writeCalls, small: probe.smallWrites, sizes: probe.writeSizes },
    countersDuringMotion: Object.fromEntries(
      Object.keys(after.counters).map((key) => [key, (after.counters[key] ?? 0) - (before.counters[key] ?? 0)])
    ),
    readLatencyP50Ms: after.readLatencyP50Ms,
    submittedFrames: submitted.length,
    renderCalls: frames.length,
    intervalMs: { p50: percentile(submitted.map((f) => f.interval), 0.5), p95: percentile(submitted.map((f) => f.interval), 0.95), max: Math.max(...submitted.slice(1).map((f) => f.interval)) },
    renderMs: { p50: percentile(submitted.map((f) => f.ms), 0.5), p95: percentile(submitted.map((f) => f.ms), 0.95) },
    gpuGapMs: { p50: percentile(submitted.map((f) => f.gpuGap), 0.5), p95: percentile(submitted.map((f) => f.gpuGap), 0.95) },
    envelopeCreates: frames.reduce((sum, f) => sum + f.envelopeCreates, 0),
    framesWithEnvelopeCreate: frames.filter((f) => f.envelopeCreates > 0).length,
    configureMsOnCreate: percentile(frames.filter((f) => f.envelopeCreates > 0).map((f) => f.configureMs), 0.5),
    configureMsOtherwise: percentile(frames.filter((f) => f.envelopeCreates === 0 && f.submitted).map((f) => f.configureMs), 0.5),
    over33: long.length,
    long: long.map((f) => ({
      interval: Number(f.interval.toFixed(1)),
      renderMs: Number(f.ms.toFixed(1)),
      configureMs: Number(f.configureMs.toFixed(1)),
      envelopeCreates: f.envelopeCreates,
      writeKiB: Math.round(f.writeBytes / 1024),
      gpuGap: f.gpuGap === null ? null : Number(f.gpuGap.toFixed(1))
    }))
  };
  await fs.writeFile(resolve(output, "frames.json"), JSON.stringify(frames));
  await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify({ ...summary, long: undefined }, null, 1));
  console.log("long frames:");
  for (const f of summary.long) console.log(JSON.stringify(f));
} finally {
  await browser?.close();
}
