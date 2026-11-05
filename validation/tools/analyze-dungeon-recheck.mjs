// Aggregate existing Dungeon captures. Keep host time, queue latency and GPU
// timestamps separate; pool observations rather than averaging percentiles.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { distribution, summarizeCapture } from "./analyze-dungeon-runtime.mjs";

const base = resolve(process.argv[2] ?? ".local/validation/dungeon-production-recheck");
const load = async (path) => JSON.parse(await readFile(path, "utf8"));
const delta = (values) => values.slice(1).map((value, index) => value - values[index]);
const push = (table, key, values) => (table[key] ??= []).push(...values.filter(Number.isFinite));
const summarize = (table) =>
  Object.fromEntries(Object.entries(table).map(([key, values]) => [key, distribution(values)]));
const groups = {},
  runs = {};
for (const entry of await readdir(base, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dir = resolve(base, entry.name);
  let report;
  try {
    report = await load(resolve(dir, "report.json"));
  } catch {
    continue;
  }
  if (!report.completed) continue;
  const main = /^(?:round|attribution)\d+-\d+-([ABPS])$/.exec(entry.name);
  const label = main?.[1] ?? entry.name.replace(/-\d+$/, "");
  const run = (runs[entry.name] = {
    revision: report.revision,
    completed: report.completed,
    errors: report.errors,
    loaded: {
      elapsedMs: report.loaded.elapsedMs,
      phases: report.loaded.phases,
      preparation: report.loaded.preparation
    },
    load: report.loaded.load,
    page: report.page,
    chrome: report.chrome,
    productionFacts: report.productionFacts,
    nativeReplay: report.nativeReplay,
    release: report.released ?? report.release,
    windows: []
  });
  for (const window of report.windows) {
    const raw = await load(resolve(dir, window.file));
    const phase = window.name.replace(/-\d+$/, "");
    const key = `${label}/${phase}`;
    const group = (groups[key] ??= {
      visits: [],
      submitted: 0,
      wallMs: 0,
      samples: {},
      api: {},
      poolGets: {},
      resources: [],
      captures: []
    });
    group.visits.push(entry.name);
    group.submitted += window.submitted;
    group.wallMs += window.wallMs;
    const samples = {};
    const observations = raw.after.observations;
    push(samples, "rafMs", delta(raw.after.raf.map((item) => item.timestamp)));
    push(samples, "submittedIntervalMs", observations.intervals);
    push(
      samples,
      "renderSubmittedMs",
      (raw.after.renderCalls ?? []).filter((item) => item.after > item.first).map((item) => item.ms)
    );
    push(samples, "renderAttemptMs", [...observations.cpu.normal, ...observations.cpu.profiled]);
    push(
      samples,
      "callbackSubmittedMs",
      observations.callbacks.filter((item) => item.submitted).map((item) => item.cpuMs)
    );
    push(
      samples,
      "longTaskMs",
      raw.after.longTasks
        .filter((item) => item.at >= raw.before.at && item.at < raw.after.at)
        .map((item) => item.ms)
    );
    const submissions = raw.after.submissions ?? [];
    push(
      samples,
      "encoderFinishMs",
      submissions.map((item) => item.finishMs)
    );
    push(
      samples,
      "queueSubmitMs",
      submissions.map((item) => item.submitMs)
    );
    push(
      samples,
      "commandCloseMs",
      submissions.map((item) => item.closeMs)
    );
    push(
      samples,
      "queueCompletionObservedMs",
      submissions.filter((item) => item.completedAt != null).map((item) => item.completedAt - item.at)
    );
    // The finish observer runs just before retainSubmittedFrame adds this frame.
    push(
      samples,
      "inFlightAfterSubmit",
      submissions.map((item) => item.coordinator.inFlight + 1)
    );
    push(
      samples,
      "overlapExclusiveBytes",
      submissions.map((item) => item.coordinator.transientPhysical?.exclusiveBytes)
    );
    push(
      samples,
      "overlapAllocatedBytes",
      submissions.map((item) => item.coordinator.transientPhysical?.allocatedBytes)
    );
    const sensors = report.sensors.filter((item) => item.at >= raw.hostStart && item.at <= raw.hostEnd);
    for (const [name, index] of Object.entries({
      temperatureC: 3,
      gpuUtilPercent: 4,
      memoryUtilPercent: 5,
      graphicsMHz: 6,
      memoryMHz: 7,
      powerW: 8,
      deviceMemoryMiB: 10
    }))
      push(
        samples,
        name,
        sensors.map((item) => Number(item.values[index]))
      );
    push(
      samples,
      "thermalSlowdownActive",
      sensors.map((item) => Number(item.values.slice(12).some((value) => value === "Active")))
    );
    for (const [name, values] of Object.entries(samples)) push(group.samples, name, values);
    for (const [name, count] of Object.entries(raw.after.counts))
      group.api[name] = (group.api[name] ?? 0) + count - (raw.before.counts[name] ?? 0);
    for (const [name, count] of Object.entries(raw.after.poolGets ?? {}))
      group.poolGets[name] = (group.poolGets[name] ?? 0) + count;
    const state = raw.after.diagnosticState;
    group.resources.push({
      visit: entry.name,
      coordinator: state?.coordinator,
      bufferPool: state?.bufferPool,
      texturePool: state?.texturePool,
      accounting: state?.memory.accounting,
      graphResources: state?.graph.resources,
      programs: state?.programs,
      cdpDelta: Object.fromEntries(
        ["TaskDuration", "ScriptDuration", "JSHeapUsedSize"].map((name) => [
          name,
          raw.afterMetrics[name] - raw.beforeMetrics[name]
        ])
      )
    });
    const facts = [];
    for (const sample of raw.after.vsmSamples ?? []) {
      if (!sample.words) continue;
      const fields = Object.fromEntries(
        sample.fields.map((field) => [
          field.name,
          sample.words.slice(field.offset / 4, (field.offset + field.bytes) / 4)
        ])
      );
      const popcount = (value) => {
        value -= (value >>> 1) & 0x55555555;
        value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
        return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
      };
      const rawCount = fields.raw.reduce((sum, value) => sum + popcount(value), 0);
      const admitted = fields.demand[1],
        hits = fields.overflow[2];
      facts.push({
        rawCount,
        rawFine: fields.admission[34],
        admittedFine: fields.admission[35],
        admitted,
        hits,
        misses: admitted - hits,
        activeWords: fields.raw.filter(Boolean).length,
        activeHeader: fields.activeWords,
        dirty: fields.allocation[0],
        selected: fields.allocation[1],
        pending: fields.overflow[7],
        evictions: fields.overflow[1],
        allocationFailures: fields.overflow[0]
      });
    }
    let gpu = null;
    if (raw.captureFile) {
      const capture = await load(resolve(dir, raw.captureFile));
      gpu = summarizeCapture(capture);
      group.captures.push(capture);
      const stableClockFrames = capture.frames.filter((frame) => {
        const host = report.navigation.pageOrigin + frame.issuedAtHostMs;
        const nearest = report.sensors.reduce(
          (prior, sensor) => (Math.abs(sensor.at - host) < Math.abs(prior.at - host) ? sensor : prior),
          report.sensors[0]
        );
        return nearest && Math.abs(nearest.at - host) <= 1100 && Number(nearest.values[6]) === 1350;
      });
      if (stableClockFrames.length) {
        const clockGroup = (groups[`${key}/sensor1350`] ??= {
          visits: [],
          submitted: 0,
          wallMs: 0,
          samples: {},
          api: {},
          poolGets: {},
          resources: [],
          captures: []
        });
        clockGroup.visits.push(entry.name);
        clockGroup.captures.push({ ...capture, frames: stableClockFrames });
      }
      // The capture continues after the four-second path ends. Preserve the
      // complete capture and also expose only frames issued during movement.
      if (phase === "motion-gpu") {
        const start = raw.motion?.start ?? raw.before.at;
        const end = raw.motion?.end ?? raw.before.at + report.options.windowMs;
        const moving = {
          ...capture,
          frames: capture.frames.filter(
            (frame) => frame.issuedAtHostMs >= start && frame.issuedAtHostMs < end
          )
        };
        const motionGroup = (groups[`${label}/motion-only`] ??= {
          visits: [],
          submitted: 0,
          wallMs: 0,
          samples: {},
          api: {},
          poolGets: {},
          resources: [],
          captures: []
        });
        motionGroup.visits.push(entry.name);
        motionGroup.captures.push(moving);
      }
    }
    run.windows.push({
      ...window,
      samples: summarize(samples),
      gpu,
      facts,
      refinementBefore: raw.beforeReport.load.refinement,
      refinementAfter: raw.afterReport.load.refinement,
      resourceAudit: raw.after.resourceAudit
        ? {
            bytes: raw.after.resourceAudit.bytes,
            peakBytes: raw.after.resourceAudit.peakBytes,
            unknownFormats: raw.after.resourceAudit.unknownFormats,
            ownersAtPeak: raw.after.resourceAudit.ownersAtPeak
          }
        : null,
      queueReuse: raw.after.queueReuse
    });
  }
  if (report.windows.some((window) => window.name === "cpu-allocation-profile")) {
    const profile = await load(resolve(dir, "cpu.cpuprofile"));
    const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
    const cpu = {},
      allocations = {};
    const label = (frame) => `${frame.functionName} @ ${frame.url}:${frame.lineNumber + 1}`;
    for (let index = 0; index < profile.samples.length; index++) {
      const key = label(nodes.get(profile.samples[index]).callFrame);
      cpu[key] = (cpu[key] ?? 0) + profile.timeDeltas[index] / 1000;
    }
    const heap = await load(resolve(dir, "allocations.json"));
    const visit = (node) => {
      const key = label(node.callFrame);
      allocations[key] = (allocations[key] ?? 0) + node.selfSize;
      for (const child of node.children ?? []) visit(child);
    };
    visit(heap.head);
    const trace = await load(resolve(dir, "trace.json"));
    run.profile = {
      cpuSpanMs: (profile.endTime - profile.startTime) / 1000,
      cpu: Object.entries(cpu).sort((a, b) => b[1] - a[1]),
      allocations: Object.entries(allocations).sort((a, b) => b[1] - a[1]),
      gc: trace.traceEvents
        .filter((event) => event.ph === "X" && /MinorGC|MajorGC|V8.GCScavenger$/.test(event.name))
        .map((event) => ({
          name: event.name,
          ms: event.dur / 1000,
          ts: event.ts,
          pid: event.pid,
          tid: event.tid
        }))
    };
  }
}
for (const group of Object.values(groups)) {
  group.fps = group.wallMs ? (1000 * group.submitted) / group.wallMs : null;
  group.statistics = summarize(group.samples);
  delete group.samples;
  group.apiPerSubmittedFrame = Object.fromEntries(
    Object.entries(group.api).map(([key, value]) => [key, value / group.submitted])
  );
  if (group.captures.length) {
    // Topology IDs are session-local. Remap each catalog before pooling.
    const combined = {
      ...group.captures[0],
      frames: [],
      catalogs: { ...group.captures[0].catalogs, topologies: [] }
    };
    let topologyId = 0;
    const gaps = [],
      starts = [],
      issued = [];
    for (const capture of group.captures) {
      const ids = new Map(capture.catalogs.topologies.map((topology) => [topology.id, topologyId++]));
      combined.catalogs.topologies.push(
        ...capture.catalogs.topologies.map((topology) => ({ ...topology, id: ids.get(topology.id) }))
      );
      combined.frames.push(
        ...capture.frames.map((frame) => ({
          ...frame,
          timings: frame.timings.map((timing) => ({
            ...timing,
            topologyId: ids.get(timing.topologyId) ?? null
          }))
        }))
      );
      const frames = capture.frames.filter((frame) =>
        frame.timings.some((timing) => timing.scopeId === 227 && timing.status === "available")
      );
      const spans = frames.map((frame) =>
        frame.timings.find((timing) => timing.scopeId === 227 && timing.status === "available")
      );
      for (let i = 1; i < spans.length; i++) {
        if (frames[i].key.attemptSerial !== frames[i - 1].key.attemptSerial + 1) continue;
        starts.push(Number(BigInt(spans[i].rawStartNs) - BigInt(spans[i - 1].rawStartNs)) / 1e6);
        gaps.push(Number(BigInt(spans[i].rawStartNs) - BigInt(spans[i - 1].rawEndNs)) / 1e6);
      }
      issued.push(...delta(capture.frames.map((frame) => frame.issuedAtHostMs).filter(Number.isFinite)));
    }
    group.gpu = summarizeCapture(combined);
    group.gpu.gpuStartInterval = distribution(starts);
    group.gpu.interCommandGap = distribution(gaps);
    group.gpu.submittedInterval = distribution(issued);
  }
  delete group.captures;
}
await writeFile(
  resolve(base, "recheck-analysis.json"),
  JSON.stringify({ generatedAt: new Date().toISOString(), runs, groups }, null, 2)
);
for (const [key, group] of Object.entries(groups))
  console.log(
    JSON.stringify({
      key,
      visits: group.visits.length,
      fps: group.fps,
      span: group.gpu?.span,
      gpuGap: group.gpu?.interCommandGap,
      temperature: group.statistics.temperatureC?.mean
    })
  );
