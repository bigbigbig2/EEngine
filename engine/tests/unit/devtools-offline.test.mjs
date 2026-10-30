import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  DevToolsRuntime,
  MetricCatalog,
  compareCaptures,
  exportCaptureTraces,
  validateCaptureDocument
} from "../../.test-dist/devtools/index.js";

function capture(values = ["9007199254740993", "9007199254740995", "9007199254740999"]) {
  let now = 10;
  const catalog = new MetricCatalog(
    [
      {
        id: "bytes",
        semanticVersion: 1,
        unit: "B",
        scalar: "u64",
        origin: "cpu",
        owner: "fixture",
        group: "host",
        coverage: "independent offline fixture",
        aggregation: "last",
        definition: "Exact u64 fixture",
        source: "test"
      }
    ],
    [{ id: 1, owner: "fixture", name: "Native", domain: "gpu", role: "production" }]
  );
  const runtime = new DevToolsRuntime({
    sessionId: "offline",
    catalog,
    automaticDeadlines: false,
    now: () => now,
    environment: {
      browser: "fixed-browser",
      adapter: { device: "fixed-device", driver: "fixed-driver" },
      features: ["timestamp-query"],
      limits: { maxBufferSize: 1024 }
    },
    budget: {
      liveFrames: 2,
      captureFrames: 4,
      spansPerFrame: 8,
      metricsPerFrame: 8,
      maxJobs: 4,
      maxObservations: 4,
      maxTopologyVersions: 4,
      maxConfigurationVersions: 4,
      maxDirectoryBytes: 128 * 1024,
      maxBytes: 2 * 1024 * 1024
    }
  });
  runtime.registerProfile(
    {
      id: "capture",
      mode: "capture",
      groups: ["host"],
      timestampScopes: [1],
      maxGpuIntervals: 4,
      maxReadbackBytesPerSample: 0,
      experimentId: null
    },
    [{ metric: 0, capability: "supported", everyAttempts: 1, reason: null }]
  );
  runtime.registerConfiguration({
    revision: 1,
    outputRevision: 1,
    outputWidth: 64,
    outputHeight: 64,
    internalWidth: 64,
    internalHeight: 64,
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
  });
  const conditions = { scene: "fixed", camera: "fixed", residency: "settled", thermal: "controlled" };
  runtime.startCapture({
    profileId: "capture",
    conditions,
    limits: {
      maxFrames: values.length,
      maxBytes: 2 * 1024 * 1024,
      maxSpansPerFrame: 8,
      maxMetricSamplesPerFrame: 8,
      maxJobs: 4,
      maxTopologyVersions: 4,
      prepareTimeoutMs: 100,
      warmupTimeoutMs: 100,
      maxRecordDurationMs: 100,
      drainTimeoutMs: 100
    }
  });
  conditions.scene = "mutated after admission";
  runtime.capturePrepared();
  for (const [index, value] of values.entries()) {
    const frame = runtime.beginAttempt({
      rendererFrameIndex: index,
      submissionSerial: null,
      topologyId: null,
      configRevision: 1,
      outputRevision: 1,
      temporalRevision: 0,
      temporalFrameIndex: null
    });
    runtime.recordMetric(
      frame,
      "bytes",
      value === null ? "dropped" : "available",
      value,
      value === null ? "ring-full" : null
    );
    now += 2;
    runtime.issueSubmission(frame, index + 1);
    runtime.endAttempt(frame, "submitted");
  }
  runtime.poll();
  assert.throws(() => runtime.captureDocument(undefined, 4), /materialization byte ceiling/);
  assert.throws(() => runtime.captureDocument(undefined, 0), /materialization byte ceiling/);
  const result = runtime.captureDocument();
  runtime.dispose();
  return result;
}

test("Compare uses nearest rank and exact u64 deltas without converting missing samples to zero", () => {
  const a = capture(),
    b = capture(["9007199254740995", null, "9007199254741001"]);
  assert.equal(a.capture.conditions.scene, "fixed");
  const report = compareCaptures(a, b);
  assert.equal(report.comparable, true);
  const row = report.rows.find((row) => row.id === "metric:bytes");
  assert.equal(row.baseline.distribution.p50, "9007199254740995");
  assert.equal(row.candidate.distribution.p95, "9007199254741001");
  assert.equal(row.delta.p95, "2");
  assert.equal(row.candidate.statuses.dropped, 1);
  assert.equal(row.candidate.reasons["ring-full"], 1);
  assert.equal(row.candidate.distribution.count, 2);
});

test("Compare rejects condition/semantic drift, reports missing and excludes failed frames", () => {
  const a = capture(),
    b = structuredClone(a);
  b.environment.browser = "other";
  assert.ok(compareCaptures(a, b).rows.every((row) => row.delta === null));
  b.environment.browser = a.environment.browser;
  b.catalogs.metrics[0].semanticVersion++;
  assert.equal(compareCaptures(a, b).rows.find((row) => row.id === "metric:bytes").compatible, false);
  b.catalogs.metrics[0].semanticVersion--;
  b.frames[0].metrics = [];
  b.frames[1].outcome = "submitted-with-error";
  const row = compareCaptures(a, b).rows.find((row) => row.id === "metric:bytes");
  assert.equal(row.candidate.statuses.missing, 1);
  assert.equal(row.candidate.statuses["excluded-frame"], 1);
  assert.equal(row.candidate.distribution.count, 1);
  delete b.capture.conditions;
  assert.equal(compareCaptures(a, b).comparable, false);
  b.schemaVersion = 2;
  assert.throws(() => compareCaptures(a, b), /schema|format/i);
  assert.throws(() => compareCaptures(a, a, { maxBytes: 4 }), /byte/);
});

test("Compare and Trace describe admitted host wall, never CPU busy or GPU elapsed", () => {
  const document = capture();
  document.frames[0].cpuEndMs = document.frames[0].cpuBeginMs + 75;
  const row = compareCaptures(document, document).rows.find((row) => row.id === "host.attempt-wall");
  assert.ok(row);
  assert.match(row.label, /host wall/i);
  const trace = JSON.parse([...exportCaptureTraces(document)[0].chunks()].join(""));
  const attempt = trace.traceEvents.find((event) => event.ph === "X" && event.tid === 1);
  assert.equal(attempt.cat, "host-attempt-wall-not-cpu-busy");
  assert.equal(attempt.dur, 75000);
});

test("Trace exports independent epochs/clocks, exact relative raw ticks and no flows", () => {
  const document = capture();
  const origin = 18446744000000000000n;
  document.session.gpuClockDomains = ["gpu-uncalibrated"];
  for (const [index, frame] of document.frames.entries()) {
    const start = origin + BigInt(index) * 1000000n;
    frame.timings = [
      {
        scopeId: 1,
        occurrence: 0,
        topologyId: null,
        passId: null,
        parentTimingIndex: null,
        clockDomain: "gpu-uncalibrated",
        status: "available",
        startMs: null,
        durationMs: 0.5,
        rawStartNs: start.toString(),
        rawEndNs: (start + 500000n).toString(),
        observedAtHostMs: 20,
        reason: null
      }
    ];
  }
  validateCaptureDocument(document);
  const files = exportCaptureTraces(document);
  assert.equal(files.length, 2);
  const cpu = JSON.parse([...files[0].chunks()].join(""));
  const gpu = JSON.parse([...files[1].chunks()].join(""));
  assert.equal(cpu.metadata.clockDomain, "performance.now-ms");
  assert.equal(gpu.metadata.origin, origin.toString());
  assert.deepEqual(
    gpu.traceEvents.filter((event) => event.ph === "X").map((event) => [event.ts, event.dur]),
    [
      [0, 500],
      [1000, 500],
      [2000, 500]
    ]
  );
  assert.ok(
    [...cpu.traceEvents, ...gpu.traceEvents].every(
      (event) =>
        ["X", "M"].includes(event.ph) && typeof event.pid === "number" && typeof event.tid === "number"
    )
  );
  document.frames[0].timings[0].rawStartNs = null;
  document.frames[0].timings[0].rawEndNs = null;
  assert.equal(
    JSON.parse([...exportCaptureTraces(document)[1].chunks()].join("")).traceEvents.filter(
      (event) => event.ph === "X"
    ).length,
    2
  );
  document.capture.conditions.thermal = "";
  assert.throws(() => exportCaptureTraces(document), /condition/);
});

test("Compare never treats mixed configurations or empty device identity as fixed conditions", () => {
  const a = capture(),
    b = structuredClone(a);
  b.configurations.push({ ...structuredClone(b.configurations[0]), revision: 2, debugViewId: "depth" });
  b.frames[1].context.configRevision = 2;
  assert.equal(compareCaptures(b, b).comparable, false);
  b.frames[1].context.configRevision = 1;
  b.environment.adapter = {};
  assert.equal(
    compareCaptures(a, b).conditions.find((condition) => condition.name === "device").status,
    "unknown"
  );
});

test("Trace keeps repeated clock names in separate epoch files and refuses lossy relative ns", () => {
  const a = capture();
  a.session.deviceEpochs.push(1);
  a.session.gpuClockDomains = ["same-name"];
  for (const [index, frame] of a.frames.entries()) {
    const epoch = index === 0 ? 0 : 1;
    frame.key.deviceEpoch = epoch;
    for (const metric of frame.metrics) metric.source.key.deviceEpoch = epoch;
    a.capture.frameKeys[index].deviceEpoch = epoch;
    frame.timings = [
      {
        scopeId: 1,
        occurrence: 0,
        topologyId: null,
        passId: null,
        parentTimingIndex: null,
        clockDomain: "same-name",
        status: "available",
        startMs: null,
        durationMs: 1e-6,
        rawStartNs: "100",
        rawEndNs: "101",
        observedAtHostMs: 20,
        reason: null
      }
    ];
  }
  assert.equal(exportCaptureTraces(a).length, 3);
  const raw = BigInt(Number.MAX_SAFE_INTEGER) + 101n;
  a.frames[2].timings[0].rawStartNs = raw.toString();
  a.frames[2].timings[0].rawEndNs = (raw + 1n).toString();
  assert.throws(() => [...exportCaptureTraces(a)[2].chunks()], /exact numeric range/);
});
