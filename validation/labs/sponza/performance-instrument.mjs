// Appended by the independent diagnostic host; never a production feature path.
import { GPUCommandContext as PerformanceCommand } from "/@fs/__ROOT__/engine/src/framegraph/GPUCommandContext.ts";
import { ScgiRenderer as PerformanceGi } from "/@fs/__ROOT__/engine/src/render/gi/ScgiRenderer.ts";
import { ScgiEstimator as PerformanceEstimator } from "/@fs/__ROOT__/engine/src/render/gi/ScgiEstimator.ts";

const perf = {
  enabled: false,
  timestamps: false,
  commands: [],
  jobs: [],
  calls: [],
  resources: {},
  active: null,
  lastTransaction: null
};
const perfOriginalCreate = PerformanceCommand.create;
PerformanceCommand.create = function (graphics, label) {
  const command = perfOriginalCreate.call(this, graphics, label);
  if (!perf.enabled) return command;
  const start = performance.now();
  const row = {
    label,
    start,
    finish: null,
    finishCpuMs: null,
    passes: [],
    draws: 0,
    dispatches: 0,
    indirectDispatches: 0,
    copies: 0,
    clears: 0,
    counters: null
  };
  perf.commands.push(row);
  const device = graphics.device,
    encoder = command.gpu_encoder;
  if (perf.timestamps && !device.features.has("timestamp-query")) {
    throw new Error("Sponza GPU attribution requires timestamp-query");
  }
  const coarse = perf.timestamps === "coarse";
  const query = perf.timestamps
    ? device.createQuerySet({ type: "timestamp", count: coarse ? 2 : 4096 })
    : null;
  const marker = encoder.beginComputePass.bind(encoder);
  if (coarse)
    marker({
      label: "diagnostic/frame begin",
      timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 }
    }).end();
  for (const name of ["beginComputePass", "beginRenderPass"]) {
    if (coarse) continue;
    const begin = encoder[name].bind(encoder);
    encoder[name] = (descriptor = {}) => {
      const index = row.passes.length;
      if (index >= 2048) throw new Error("Sponza diagnostic pass capacity exceeded");
      const record = {
        label: descriptor.label ?? "unlabeled",
        kind: name,
        pipeline: null,
        dispatches: 0,
        indirect: 0,
        draws: 0
      };
      row.passes.push(record);
      const pass = begin(
        query && !coarse
          ? {
              ...descriptor,
              timestampWrites: {
                querySet: query,
                beginningOfPassWriteIndex: index * 2,
                endOfPassWriteIndex: index * 2 + 1
              }
            }
          : descriptor
      );
      const pipeline = pass.setPipeline.bind(pass);
      pass.setPipeline = (value) => {
        record.pipeline = value.label;
        return pipeline(value);
      };
      for (const method of [
        "dispatchWorkgroups",
        "dispatchWorkgroupsIndirect",
        "draw",
        "drawIndirect",
        "drawIndexed",
        "drawIndexedIndirect"
      ]) {
        if (!pass[method]) continue;
        const original = pass[method].bind(pass);
        pass[method] = (...args) => {
          if (method.startsWith("dispatch")) {
            row.dispatches++;
            record.dispatches++;
            if (method.endsWith("Indirect")) {
              row.indirectDispatches++;
              record.indirect++;
            }
          } else {
            row.draws++;
            record.draws++;
          }
          return original(...args);
        };
      }
      return pass;
    };
  }
  for (const method of [
    "copyBufferToBuffer",
    "copyBufferToTexture",
    "copyTextureToBuffer",
    "copyTextureToTexture",
    "clearBuffer"
  ]) {
    const original = encoder[method].bind(encoder);
    encoder[method] = (...args) => {
      if (method === "clearBuffer") row.clears++;
      else row.copies++;
      return original(...args);
    };
  }
  let resolved, read, control;
  command.onBeforeFinish.addOne(() => {
    if (!query || (!coarse && row.passes.length === 0)) return;
    if (coarse)
      marker({
        label: "diagnostic/frame end",
        timestampWrites: { querySet: query, endOfPassWriteIndex: 1 }
      }).end();
    const count = coarse ? 2 : row.passes.length * 2;
    const size = count * 8;
    resolved = device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    encoder.resolveQuerySet(query, 0, count, resolved, 0);
    encoder.copyBufferToBuffer(resolved, 0, read, 0, size);
    const tx = perf.lastTransaction;
    if (!coarse && tx?.command === command) {
      control = device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      encoder.copyBufferToBuffer(
        tx.publication.privateScratch.buffer,
        tx.workset.plan.scratch.ranges.cacheControl.offset,
        control,
        0,
        256
      );
    }
  });
  const finish = command.finish.bind(command);
  command.finish = (...args) => {
    const before = performance.now();
    try {
      return finish(...args);
    } finally {
      row.finish = performance.now();
      row.finishCpuMs = row.finish - before;
    }
  };
  const job = command.gpuDone
    .then(async () => {
      row.completeObserved = performance.now();
      if (!read) return;
      await read.mapAsync(GPUMapMode.READ);
      const values = new BigUint64Array(read.getMappedRange());
      if (coarse) {
        row.gpuSpanMs = Number(values[1] - values[0]) / 1e6;
        row.timestampMode = "complete-frame/2-query";
      } else {
        row.gpuPassSumMs = 0;
        let first, last;
        for (let i = 0; i < row.passes.length; i++) {
          const a = values[i * 2],
            b = values[i * 2 + 1];
          row.passes[i].ms = Number(b - a) / 1e6;
          row.gpuPassSumMs += row.passes[i].ms;
          if (first === undefined || a < first) first = a;
          if (last === undefined || b > last) last = b;
        }
        row.gpuSpanMs = Number(last - first) / 1e6;
      }
      read.unmap();
      if (control) {
        await control.mapAsync(GPUMapMode.READ);
        row.counters = [...new Uint32Array(control.getMappedRange())];
        control.unmap();
      }
    })
    .finally(() => {
      read?.destroy();
      resolved?.destroy();
      control?.destroy();
      query?.destroy();
    });
  perf.jobs.push(job);
  return command;
};
const perfEncode = PerformanceGi.prototype.encode;
PerformanceGi.prototype.encode = function (frame, ...args) {
  perf.lastTransaction = frame.transaction;
  return perfEncode.call(this, frame, ...args);
};
const perfPrepare = PerformanceGi.prototype.prepare;
PerformanceGi.prototype.prepare = function (...args) {
  const start = performance.now(),
    result = perfPrepare.apply(this, args),
    syncMs = performance.now() - start;
  if (perf.enabled)
    perf.calls.push({
      owner: "ScgiRenderer.prepare sync",
      ms: syncMs,
      asynchronous: result instanceof Promise
    });
  return result;
};
const perfEstimate = PerformanceEstimator.prototype.encode;
PerformanceEstimator.prototype.encode = function (...args) {
  const start = performance.now();
  try {
    return perfEstimate.apply(this, args);
  } finally {
    if (perf.enabled) perf.calls.push({ owner: "ScgiEstimator.encode", ms: performance.now() - start });
  }
};

window.sponzaPerformance = {
  renderer: () => renderer,
  state: () => window.sponzaDemo.report(),
  async multiView() {
    const a = renderer.defaultView;
    if (!a) throw Error("Sponza default View is missing");
    const target = renderer.device.createTexture({
      label: "diagnostic/Sponza second full 720 View",
      size: [1280, 720],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    const b = renderer.createView({ scene, camera, target });
    const gi = renderer.worldStates.get(scene).scgi;
    const draw = async (views) => {
      const initial = renderer.frame_count;
      const deadline = performance.now() + 120000;
      while (renderer.frame_count === initial) {
        if (performance.now() > deadline)
          throw Error(
            "Sponza multi-View timed out: " +
              JSON.stringify({
                lost: renderer.deviceLost,
                pending: renderer._scgiPending,
                frame: renderer.frame_count,
                submission: renderer.frameSubmissionEvidence()
              })
          );
        renderer.render(views);
        await new Promise((done) => setTimeout(done, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
    };
    const serial = gi.runtime.sampleSerial;
    try {
      for (let i = 0; i < 8; i++) await draw(i % 2 ? [a, b] : [b, a]);
      if (gi.runtime.sampleSerial !== serial + 8)
        throw Error("Multi-View advanced the world more than once per frame");
      const sa = gi.screens.get(renderer.views.peek(a));
      const sb = gi.screens.get(renderer.views.peek(b));
      if (!sa || !sb || sa === sb || sa.anchors === sb.anchors || sa.filter === sb.filter)
        throw Error("Multi-View screen ownership aliases or is absent");
      const gatherEnabled = renderer.surfaceCacheGiSettings.gather;
      if (gatherEnabled && (!sa.gather || !sb.gather || sa.gather === sb.gather))
        throw Error("Enabled Multi-View Gather history aliases or is absent");
      if (!gatherEnabled && (sa.gather || sb.gather)) throw Error("Disabled Gather still owns a history");
      const buffer = renderer.device.createBuffer({
        size: 1280 * 720 * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });
      try {
        const encoder = renderer.device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: 1280 * 4 }, [1280, 720]);
        renderer.device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const pixels = new Uint8Array(buffer.getMappedRange());
        let rgb = 0;
        for (let i = 0; i < pixels.length; i++) if (i % 4 !== 3) rgb += pixels[i];
        buffer.unmap();
        if (rgb === 0) throw Error("Second complete Sponza View is black");
        return {
          frames: 8,
          worldSamples: gi.runtime.sampleSerial - serial,
          uniqueScreens: true,
          uniqueGather: gatherEnabled,
          secondRgbSum: rgb,
          memory: renderer.memoryEvidence()
        };
      } finally {
        buffer.destroy();
      }
    } finally {
      b.dispose();
      await draw([a]);
      target.destroy();
    }
  },
  async measure(count, timestamps = false) {
    perf.commands = [];
    perf.calls = [];
    perf.jobs = [];
    perf.enabled = true;
    perf.timestamps = timestamps;
    const start = performance.now(),
      first = renderer.frame_count;
    try {
      await window.sponzaDemo.frames(count);
      await Promise.all(perf.jobs);
    } finally {
      perf.enabled = false;
    }
    return {
      elapsedMs: performance.now() - start,
      submitted: renderer.frame_count - first,
      commands: perf.commands,
      cpu: perf.calls,
      report: window.sponzaDemo.report()
    };
  },
  configure(values) {
    if (values.screenDivisor !== undefined || values.updates !== undefined || values.hemisphereSamples !== undefined || values.patches !== undefined) {
      renderer.setSurfaceCacheGiSettings({
        screenDivisor: values.screenDivisor ?? renderer.surfaceCacheGiSettings.screenDivisor,
        updates: values.updates ?? renderer.surfaceCacheGiSettings.updates,
        hemisphereSamples: values.hemisphereSamples ?? renderer.surfaceCacheGiSettings.hemisphereSamples,
        patches: values.patches ?? renderer.surfaceCacheGiSettings.patches,
        updateMode: "bounded",
        batchRays: 0
      });
    }
    if (values.gi !== undefined) renderer.setSurfaceCacheGiSettings({ enabled: values.gi });
    if (values.gather !== undefined) renderer.setSurfaceCacheGiSettings({ gather: values.gather });
    if (values.ao !== undefined) renderer.setAmbientOcclusionSettings({ enabled: values.ao });
    if (values.ssr !== undefined) renderer.setScreenSpaceReflectionsSettings({ enabled: values.ssr });
    if (values.vsm !== undefined) renderer.shadowVisibilityEnabled = values.vsm;
    if (values.fsr !== undefined) {
      renderer.fsr3_enabled = values.fsr;
      renderer.temporal_jitter_enabled = values.fsr;
    }
  },
  async realtime(ms) {
    renderer.devtools.setMode("off");
    const start = performance.now(),
      first = renderer.frame_count;
    window.sponzaDemo.setPaused(false);
    await new Promise((done) => setTimeout(done, ms));
    window.sponzaDemo.setPaused(true);
    await renderer.device.queue.onSubmittedWorkDone();
    return {
      elapsedMs: performance.now() - start,
      submitted: renderer.frame_count - first,
      report: window.sponzaDemo.report()
    };
  }
};
