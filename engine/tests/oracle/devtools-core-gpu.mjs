import {
  DevToolsRuntime,
  GpuTimingRuntime,
  GpuMetricReadback,
  MetricCatalog,
  parseCaptureJson
} from "../../.test-dist/devtools/index.js";
import { GPUFrameTimingRing } from "../../.test-dist/framegraph/GPUFrameTiming.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

const check = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const configuration = {
  revision: 1,
  outputRevision: 1,
  outputWidth: 8,
  outputHeight: 8,
  internalWidth: 8,
  internalHeight: 8,
  cssWidth: null,
  cssHeight: null,
  pixelRatio: 1,
  renderScale: 1,
  admissionProfile: "latency",
  temporalPolicy: "none",
  debugViewId: "none",
  values: [],
  alteredWorkload: false,
  alteredReasons: []
};
const context = (index) => ({
  rendererFrameIndex: index,
  submissionSerial: null,
  topologyId: 1,
  configRevision: 1,
  outputRevision: 1,
  temporalRevision: 0,
  temporalFrameIndex: null
});
const scope = {
  scopeId: 7,
  occurrence: 0,
  topologyId: 1,
  passId: 0,
  parentTimingIndex: null,
  clockDomain: "fixture-device-clock",
  startMs: null
};
const limits = {
  maxFrames: 3,
  maxBytes: 512 * 1024,
  maxSpansPerFrame: 4,
  maxMetricSamplesPerFrame: 3,
  maxJobs: 2,
  maxTopologyVersions: 2,
  prepareTimeoutMs: 5000,
  warmupTimeoutMs: 5000,
  maxRecordDurationMs: 5000,
  drainTimeoutMs: 5000
};
function makeRuntime(id, commandSpan = false) {
  const catalog = new MetricCatalog(
    [
      { id: "host.encode", scalar: "f64", origin: "cpu", group: "cpu" },
      { id: "fixture.header", scalar: "u32", origin: "gpu", group: "work" },
      { id: "fixture.wide", scalar: "u64", origin: "gpu", group: "work" }
    ].map((metric) => ({
      semanticVersion: 1,
      unit: "count",
      owner: "fixture",
      coverage: "4-word header",
      aggregation: "last",
      definition: "Independent GPU input/output fixture",
      source: "devtools-core-gpu kernel",
      ...metric
    })),
    [
      { id: 7, owner: "fixture", name: "single native compute pass", domain: "gpu", role: "production" },
      ...(commandSpan ? [{ id: 227, owner: "Command", name: "Complete command GPU span", domain: "gpu", role: "instrumentation" }] : [])
    ]
  );
  const runtime = new DevToolsRuntime({
    sessionId: id,
    catalog,
    budget: {
      liveFrames: 3,
      captureFrames: 3,
      spansPerFrame: 4,
      metricsPerFrame: 3,
      maxJobs: 2,
      maxObservations: 2,
      maxTopologyVersions: 2,
      maxConfigurationVersions: 2,
      maxDirectoryBytes: 64 * 1024,
      maxBytes: 1024 * 1024
    }
  });
  for (const mode of ["live", "capture"]) {
    runtime.registerProfile(
      {
        id: mode,
        mode,
        groups: ["cpu", "work", ...(commandSpan ? ["command-span"] : [])],
        timestampScopes: [7, ...(commandSpan ? [227] : [])],
        maxGpuIntervals: 4,
        maxReadbackBytesPerSample: commandSpan ? 64 : 32,
        experimentId: null
      },
      [0, 1, 2].map((metric) => ({ metric, capability: "supported", everyAttempts: 1, reason: null }))
    );
  }
  runtime.registerConfiguration(configuration);
  runtime.registerTopology({
    id: 1,
    programKey: "fixture",
    diagnosticLayoutKey: "none",
    passes: [
      {
        id: 0,
        logicalId: "fixture-header",
        stage: "surface",
        owner: "fixture",
        role: "production",
        dependencies: []
      }
    ]
  });
  runtime.selectProfile("live");
  runtime.setMode("live");
  return runtime;
}
async function settleCounters(readback) {
  const deadline = performance.now() + 5000;
  while (readback.stats.pending > 0) {
    if (performance.now() > deadline) {
      throw new Error("GPU counter MAP_READ did not settle");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export async function runDevToolsCoreGpu(device) {
  const runtime = makeRuntime("actual-webgpu");
  const ledger = new ResourceAccounting();
  const ring = new GPUFrameTimingRing(device, 3, 4, ledger);
  const timing = new GpuTimingRuntime(runtime, ring);
  timing.prepare();
  const allocatedBefore = ring.evidence();
  const counters = new GpuMetricReadback(device, runtime, {
    byteLength: 16,
    fields: [
      { metric: 1, byteOffset: 0, encoding: "u32" },
      { metric: 2, byteOffset: 8, encoding: "u64" }
    ],
    label: "DevTools fixture counters",
    accounting: ledger
  });
  const source = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({
        code: `
@group(0) @binding(0) var<storage, read_write> header: array<u32>;
@compute @workgroup_size(1) fn main() {
  let signature = header[0] + 1u;
  header[0] = signature;
  header[1] = 0u;
  header[2] = signature;
  header[3] = 0x80000000u;
}

`
      })
    }
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: source } }]
  });
  const encoded = [];
  let primary;
  try {
    runtime.startCapture({ profileId: "capture", limits });
    runtime.capturePrepared();
    for (const [index, signature] of [3, 11, 29].entries()) {
      // The renderer index deliberately repeats; admitted-attempt identity must not.
      const frame = runtime.beginAttempt(context(4));
      const encoder = device.createCommandEncoder();
      const sample = timing.beginFrame(frame);
      runtime.recordMetric(frame, 0, "available", index);
      device.queue.writeBuffer(source, 0, new Uint32Array([signature - 1, 0, 0, 0]));
      const pass = encoder.beginComputePass({ timestampWrites: sample.writes(scope, "compute") });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      const ticket = counters.encode(encoder, source, frame);
      sample.resolve(encoder);
      device.queue.submit([encoder.finish()]);
      const issuance = runtime.issueSubmission(frame, index + 1);
      sample.markIssued(issuance);
      counters.markIssued(ticket, issuance);
      // This cannot cancel an issued MAP_READ slot.
      counters.abort(ticket, "late abort must not release mapping");
      runtime.endAttempt(frame, "submitted");
      encoded.push({ frame, sample, signature });
    }
    check(counters.stats.pending === 3, "Counter mapping slots were reused before settlement");
    check(runtime.captureState === "draining", "Capture did not stop at three admitted attempts");
    const overflowFrame = runtime.beginAttempt(context(5));
    runtime.recordMetric(overflowFrame, 0, "available", 0);
    const overflow = timing.beginFrame(overflowFrame);
    check(overflow.writes(scope, "compute") === undefined, "Saturated timestamp ring allocated another slot");
    const encoder = device.createCommandEncoder();
    check(counters.encode(encoder, source, overflowFrame) === null, "Saturated counter ring grew");
    overflow.abort();
    runtime.endAttempt(overflowFrame, "aborted");
    check(ring.evidence().dropped === 1 && counters.stats.dropped === 1, "Diagnostic drops were not visible");
    check(ring.evidence().bufferBytes === allocatedBefore.bufferBytes, "Queries grew during frame encoding");

    // Caller order is reversed deliberately. Each result still goes to its captured source frame.
    const downloads = [...encoded].reverse().map(({ sample }) => sample.readback());
    ring.destroy();
    check(ledger.snapshot().retiredBytes > 0, "Pending query resource retirement was lost");
    await Promise.all(downloads);
    await settleCounters(counters);
    runtime.poll();
    check(runtime.captureState === "finalized", "Capture did not drain its own samples");
    const text = [...runtime.exportJsonChunks()].join("");
    const capture = parseCaptureJson(text, {
      maxBytes: limits.maxBytes,
      maxFrames: 3,
      maxMetrics: 3,
      maxScopes: 1,
      maxFrameSamples: 7,
      maxAuxiliaryRecords: 2,
      maxDirectoryVersions: 2
    });
    for (let index = 0; index < capture.frames.length; index++) {
      const frame = capture.frames[index];
      const expected = encoded[index].signature;
      check(
        frame.context.rendererFrameIndex === 4 && frame.key.attemptSerial === index + 1,
        "Renderer retry identity was substituted"
      );
      check(frame.context.submissionSerial === index + 1, "Issued serial is missing");
      check(frame.metrics[1].value === expected, "GPU u32 header was associated with the wrong attempt");
      check(
        frame.metrics[2].value === ((1n << 63n) + BigInt(expected)).toString(),
        "GPU u64 header lost precision or identity"
      );
      check(
        frame.timings.length === 1 && frame.timings[0].status === "available",
        "Native scope did not return a timestamp pair"
      );
      check(
        BigInt(frame.timings[0].rawEndNs) >= BigInt(frame.timings[0].rawStartNs),
        "Timestamp duration was invalid"
      );
      check(
        encoded[index].sample.evidence().markerPasses === 0,
        "Native scope mode inserted hidden marker passes"
      );
    }
    const immutable = [...runtime.exportJsonChunks()].join("");
    runtime.registerConfiguration({ ...configuration, revision: 2, outputRevision: 2 });
    check(
      [...runtime.exportJsonChunks()].join("") === immutable,
      "Retained capture changed after Live configuration change"
    );
    primary = {
      frames: capture.frames.map((frame) => ({
        key: frame.key,
        submissionSerial: frame.context.submissionSerial,
        value: frame.metrics[1].value,
        wide: frame.metrics[2].value,
        gpuMs: frame.timings[0].durationMs
      })),
      queriesPerFrame: 2,
      markerPassesPerFrame: 0,
      counterReadbackBytesPerFrame: 16,
      timestampReadbackBytesPerFrame: 16,
      fixedQueryBuffers: allocatedBefore.bufferBytes,
      droppedQueries: ring.evidence().dropped,
      droppedCounterSamples: counters.stats.dropped
    };
  } finally {
    runtime.dispose();
    ring.destroy();
    counters.destroy();
    await settleCounters(counters);
    source.destroy();
  }
  check(ledger.snapshot().totalBytes === 0, "Query/counter buffer retirement leaked");

  // A REAL separately negotiated device without timestamp-query, not a mocked feature set.
  const adapter = await navigator.gpu.requestAdapter();
  check(adapter !== null, "No adapter for independently negotiated feature profile");
  const plain = await adapter.requestDevice();
  const plainLost = plain.lost;
  const noTimestamp = makeRuntime("without-timestamps");
  const plainRing = new GPUFrameTimingRing(plain, 3, 4);
  const plainTiming = new GpuTimingRuntime(noTimestamp, plainRing);
  try {
    check(!plain.features.has("timestamp-query"), "Negative feature profile unexpectedly enabled timestamps");
    plainTiming.prepare();
    const frame = noTimestamp.beginAttempt(context(0));
    const sample = plainTiming.beginFrame(frame);
    check(sample.writes(scope, "compute") === undefined, "Unsupported timestamp feature encoded queries");
    noTimestamp.endAttempt(frame, "aborted");
    check(
      noTimestamp.snapshot(frame).timings[0].status === "unavailable",
      "Missing timestamp capability became zero"
    );
    check(
      plainRing.evidence().bufferBytes === 0 && plainRing.evidence().slots === 0,
      "Unsupported queries allocated buffers"
    );
    const lostFrame = noTimestamp.beginAttempt(context(1));
    noTimestamp.recordMetric(lostFrame, 0, "available", 0);
    const lostSource = plain.createBuffer({
      label: "DevTools loss fixture source",
      size: 16,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const lostReadback = new GpuMetricReadback(plain, noTimestamp, {
      byteLength: 16,
      label: "DevTools loss fixture",
      fields: [
        { metric: 1, byteOffset: 0, encoding: "u32" },
        { metric: 2, byteOffset: 8, encoding: "u64" }
      ]
    });
    const lostEncoder = plain.createCommandEncoder({ label: "DevTools loss fixture encoder" });
    const lostTicket = lostReadback.encode(lostEncoder, lostSource, lostFrame);
    plain.queue.submit([lostEncoder.finish()]);
    const lostIssuance = noTimestamp.issueSubmission(lostFrame, 1);
    lostReadback.markIssued(lostTicket, lostIssuance);
    noTimestamp.endAttempt(lostFrame, "submitted");
    noTimestamp.replaceDevice();
    plain.destroy();
    await plainLost;
    await settleCounters(lostReadback);
    check(lostReadback.stats.failed === 1, "Destroyed device did not settle the pending map failure");
    check(
      noTimestamp.snapshot(lostFrame).metrics[1].status === "unavailable",
      "Device loss revived an old epoch sample"
    );
    lostReadback.destroy();
    lostSource.destroy();
  } finally {
    noTimestamp.dispose();
    plainRing.destroy();
    plain.destroy();
  }
  return {
    passed: true,
    primary,
    ledgerAfterDestroy: ledger.snapshot().totalBytes,
    deviceLossMapSettlement: "pending map rejected and old epoch stayed terminal",
    withoutTimestamp: "unavailable, zero query allocation",
    scope:
      "Real native GPU headers/timestamps and bounded diagnostic lifecycle; no renderer performance qualification"
  };
}


export async function runDevToolsCommandSpanGpu(device) {
  const runtime = makeRuntime("complete-command-span", true);
  const ring = new GPUFrameTimingRing(device, 1, 4);
  const timing = new GpuTimingRuntime(runtime, ring);
  const source = device.createBuffer({ size: 4096, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  const target = device.createBuffer({ size: 4096, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    timing.prepare();
    const frame = runtime.beginAttempt(context(0));
    const sample = timing.beginFrame(frame);
    const encoder = device.createCommandEncoder();
    sample.begin(encoder);
    // Saturate native scope storage deliberately. The command pair was reserved
    // before these scopes, and includes every copy even after scope truncation.
    for (let i = 0; i < 12; i++) {
      encoder.clearBuffer(source);
      encoder.copyBufferToBuffer(source, 0, target, 0, 4096);
      const pass = encoder.beginComputePass({ timestampWrites: sample.writes({ ...scope, occurrence: i }, "compute") });
      pass.end();
    }
    sample.resolve(encoder);
    device.queue.submit([encoder.finish()]);
    const issue = runtime.issueSubmission(frame, 1);
    sample.markIssued(issue);
    runtime.endAttempt(frame, "submitted");
    await sample.readback();
    const snapshot = runtime.snapshot(frame);
    const command = snapshot.timings.find((entry) => entry.scopeId === 227);
    check(command?.status === "available", "Native scope saturation lost complete command timing");
    check(command.durationMs >= 0, "Finite nonnegative command GPU span");
    for (const entry of snapshot.timings) {
      if (entry.scopeId !== 227 && entry.status === "available") {
        check(BigInt(command.rawStartNs) <= BigInt(entry.rawStartNs), "Command missed an early pass");
        check(BigInt(command.rawEndNs) >= BigInt(entry.rawEndNs), "Command missed a late pass");
      }
    }
    await target.mapAsync(GPUMapMode.READ);
    check(new Uint32Array(target.getMappedRange()).every((value) => value === 0), "Copy/clear work changed with profiling");
    target.unmap();
    check(sample.evidence().markerPasses === 2, "Explicit command profile declares exactly two marker passes");
    check(sample.evidence().queries === 8, "Command timing stays within the prepared query capacity");
    return { passed: true, command, evidence: sample.evidence(), nativeScopeSaturation: "command span remains available" };
  } finally {
    ring.destroy(); runtime.dispose(); source.destroy(); target.destroy();
  }
}
