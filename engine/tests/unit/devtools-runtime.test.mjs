import "../webgpu-test-globals.mjs";
import {
  RendererInstrumentation,
  prepareRendererProfile,
  DEFAULT_RENDERER_DEVTOOLS_BUDGET
} from "../../.test-dist/devtools/RendererInstrumentation.js";
import assert from "node:assert/strict";
import test from "node:test";
import { GPU_COUNTER_FIELDS, counterByteOffset } from "../../.test-dist/debug/GpuFrameCounters.js";
import {
  GEOMETRY_SHADOW_SAMPLE_OFFSET,
  GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE,
  SHADOW_GEOMETRY_HEADER_FIELDS
} from "../../.test-dist/devtools/GeometryMetrics.js";
import {
  DevToolsRuntime,
  MetricCatalog,
  SAMPLE_STATUSES,
  parseCaptureJson
} from "../../.test-dist/devtools/index.js";
import { visibilityCounterDispatchSize } from "../../.test-dist/render/passes/VisibilityCounterPass.js";

const baseMetrics = [
  { id: "cpu.encode", scalar: "f64", origin: "cpu", group: "cpu" },
  { id: "gpu.work", scalar: "u32", origin: "gpu", group: "gpu" }
];
const descriptor = (metric) => ({
  semanticVersion: 1,
  unit: "count",
  owner: "fixture",
  coverage: "fixture input",
  aggregation: "last",
  definition: "Independent diagnostic lifecycle fixture",
  source: "devtools-runtime fixture",
  ...metric
});
const budget = {
  liveFrames: 2,
  captureFrames: 3,
  spansPerFrame: 8,
  metricsPerFrame: 16,
  maxJobs: 4,
  maxObservations: 4,
  maxTopologyVersions: 4,
  maxConfigurationVersions: 4,
  maxDirectoryBytes: 128 * 1024,
  maxBytes: 2 * 1024 * 1024
};
const limits = {
  maxFrames: 3,
  maxBytes: 512 * 1024,
  maxSpansPerFrame: 8,
  maxMetricSamplesPerFrame: 16,
  maxJobs: 4,
  maxTopologyVersions: 4,
  prepareTimeoutMs: 100,
  warmupTimeoutMs: 100,
  maxRecordDurationMs: 200,
  drainTimeoutMs: 30
};
const configuration = (revision = 1) => ({
  revision,
  outputRevision: revision,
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
const context = (index = 4, revision = 1) => ({
  rendererFrameIndex: index,
  submissionSerial: null,
  topologyId: null,
  configRevision: revision,
  outputRevision: revision,
  temporalRevision: revision,
  temporalFrameIndex: index
});
const parseLimits = {
  maxBytes: 2 * 1024 * 1024,
  maxFrames: 4,
  maxMetrics: 32,
  maxScopes: 8,
  maxFrameSamples: 32,
  maxAuxiliaryRecords: 8,
  maxDirectoryVersions: 8
};
function fixture({ metrics = baseMetrics, selections, ...options } = {}) {
  let now = 10;
  const catalog = new MetricCatalog(metrics.map(descriptor), [
    { id: 1, owner: "fixture", name: "CPU scope", domain: "cpu", role: "production" },
    { id: 7, owner: "fixture", name: "GPU kernel", domain: "gpu", role: "production" }
  ]);
  const runtime = new DevToolsRuntime({
    sessionId: "session",
    budget,
    catalog,
    automaticDeadlines: false,
    now: () => now,
    ...options
  });
  const groups = [...new Set(metrics.map((metric) => metric.group))];
  for (const mode of ["live", "capture"]) {
    runtime.registerProfile(
      {
        id: mode,
        mode,
        groups,
        timestampScopes: [7],
        maxGpuIntervals: 8,
        maxReadbackBytesPerSample: 32,
        experimentId: null
      },
      selections ??
        metrics.map((_, metric) => ({ metric, capability: "supported", everyAttempts: 1, reason: null }))
    );
  }
  runtime.registerConfiguration(configuration());
  runtime.selectProfile("live");
  return {
    runtime,
    catalog,
    advance(ms) {
      now += ms;
    },
    setTime(value) {
      now = value;
    }
  };
}
function submitted(runtime, frame, serial = frame.attemptSerial) {
  const issue = runtime.issueSubmission(frame, serial);
  runtime.endAttempt(frame, "submitted");
  return issue;
}
function closeCpu(runtime, frame) {
  runtime.recordMetric(frame, "cpu.encode", "available", 0);
}
function start(runtime, overrides = {}) {
  runtime.startCapture({ profileId: "capture", limits, ...overrides });
  runtime.capturePrepared();
}
function exported(runtime) {
  return parseCaptureJson([...runtime.exportJsonChunks()].join(""), parseLimits);
}

test("settled Off creates no frame storage or clock reads, and safe attempts are never reused", () => {
  let reads = 0;
  const { runtime } = fixture({
    now: () => {
      reads++;
      return 10;
    }
  });
  reads = 0;
  for (let index = 0; index < 100; index++) {
    assert.equal(runtime.beginAttempt(context()), null);
  }
  assert.equal(reads, 0);
  assert.equal(runtime.capacities.reservedTypedArrayBytes, 0);
  runtime.setMode("live");
  const frame = runtime.beginAttempt(context());
  assert.equal(frame.attemptSerial, 101);
  runtime.endAttempt(frame, "aborted");
  runtime.setMode("off");
  assert.equal(runtime.capacities.reservedTypedArrayBytes, 0);
  runtime.dispose();
});

test("suspended attempt preserves distinct synchronous segments and async wall in query and Capture", () => {
  const { runtime, advance } = fixture();
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const frame = runtime.beginAttempt(context());
  const before = runtime.beginCpuScope(frame, 1, null, null, 0);
  advance(2);
  runtime.endCpuScope(before);
  const wait = runtime.beginCpuScope(frame, 1, null, null, 1);
  advance(75);
  runtime.endCpuScope(wait);
  const after = runtime.beginCpuScope(frame, 1, null, null, 2);
  advance(3);
  runtime.endCpuScope(after);
  closeCpu(runtime, frame);
  runtime.recordMetric(frame, "gpu.work", "not-sampled");
  submitted(runtime, frame, 19);
  const snapshot = runtime.snapshot(frame);
  assert.equal(snapshot.context.submissionSerial, 19);
  assert.equal(snapshot.cpuEndMs - snapshot.cpuBeginMs, 80);
  assert.deepEqual(snapshot.timings.map((timing) => [timing.occurrence, timing.durationMs]), [[0, 2], [1, 75], [2, 3]]);
  assert.equal(runtime.frameOverviews(1)[0].attemptWallMs, 80);
  assert.deepEqual(exported(runtime).frames[0].timings, snapshot.timings);
  runtime.dispose();
});

test("abort/retry, out-of-order completion, duplicate callbacks and slot reuse preserve source identity", () => {
  const { runtime } = fixture();
  runtime.setMode("live");
  const aborted = runtime.beginAttempt(context());
  const cancelled = runtime.requestMetric(aborted, "gpu.work");
  runtime.endAttempt(aborted, "aborted");
  const retry = runtime.beginAttempt(context());
  assert.notEqual(aborted.attemptSerial, retry.attemptSerial);
  assert.equal(
    runtime.snapshot(aborted).context.rendererFrameIndex,
    runtime.snapshot(retry).context.rendererFrameIndex
  );
  closeCpu(runtime, retry);
  const ticket = runtime.requestMetric(retry, "gpu.work");
  const issue = submitted(runtime, retry, 7);
  const bound = runtime.bindTicket(ticket, issue);
  assert.equal(runtime.completeMetric({ ...cancelled, issuedSerial: 7 }, "available", 99), false);
  assert.equal(runtime.completeMetric({ ...bound, issuedSerial: 8 }, "available", 99), false);
  assert.equal(runtime.completeMetric(bound, "available", 17), true);
  assert.equal(runtime.completeMetric(bound, "available", 18), false);
  const next = runtime.beginAttempt(context(5));
  runtime.endAttempt(next, "aborted");
  const reused = runtime.beginAttempt(context(6));
  closeCpu(runtime, reused);
  const newTicket = runtime.requestMetric(reused, "gpu.work");
  const newIssue = submitted(runtime, reused, 9);
  assert.equal(runtime.snapshot(retry), null);
  assert.equal(runtime.completeMetric(bound, "available", 1000), false);
  assert.equal(runtime.completeMetric(runtime.bindTicket(newTicket, newIssue), "available", 33), true);
  assert.equal(runtime.snapshot(reused).metrics[1].value, 33);
  runtime.dispose();
});

test("Off drains already issued samples without allocating another frame", () => {
  const { runtime } = fixture();
  runtime.setMode("live");
  const frame = runtime.beginAttempt(context());
  closeCpu(runtime, frame);
  const ticket = runtime.requestMetric(frame, "gpu.work");
  const issue = submitted(runtime, frame);
  const bound = runtime.bindTicket(ticket, issue);
  runtime.setMode("off");
  assert.ok(runtime.capacities.reservedTypedArrayBytes > 0);
  assert.equal(runtime.beginAttempt(context(5)), null);
  assert.equal(runtime.completeMetric(bound, "available", 21), true);
  assert.equal(runtime.capacities.reservedTypedArrayBytes, 0);
  assert.equal(runtime.completeMetric(bound, "available", 22), false);
  runtime.dispose();
});

test("capture warmup counts successful submits, stops at its bound and drains while Live continues", () => {
  const { runtime, advance } = fixture();
  runtime.setMode("live");
  start(runtime, { limits: { ...limits, maxFrames: 1 }, warmupSuccessfulFrames: 1 });
  assert.equal(runtime.captureState, "warmup");
  const aborted = runtime.beginAttempt(context());
  runtime.endAttempt(aborted, "aborted");
  assert.equal(runtime.captureState, "warmup");
  const warm = runtime.beginAttempt(context());
  closeCpu(runtime, warm);
  runtime.recordMetric(warm, "gpu.work", "not-sampled");
  submitted(runtime, warm);
  assert.equal(runtime.captureState, "recording");
  const frame = runtime.beginAttempt(context(5));
  closeCpu(runtime, frame);
  const ticket = runtime.requestMetric(frame, "gpu.work");
  const issue = submitted(runtime, frame, 20);
  assert.equal(runtime.captureState, "draining");
  for (let index = 0; index < 5; index++) {
    const live = runtime.beginAttempt(context(6 + index));
    runtime.endAttempt(live, "aborted");
  }
  advance(5);
  assert.equal(runtime.completeMetric(runtime.bindTicket(ticket, issue), "available", 57), true);
  assert.equal(runtime.captureState, "finalized");
  const document = exported(runtime);
  assert.equal(document.frames.length, 1);
  assert.equal(document.capture.warmupSuccessfulFrames, 1);
  assert.equal(document.frames[0].metrics[1].value, 57);
  assert.equal(runtime.snapshot(frame).metrics[1].value, 57);
  assert.throws(() => runtime.startCapture({ profileId: "capture", limits }), /Release/);
  const frozen = [...runtime.exportJsonChunks()].join("");
  runtime.setMode("live");
  const later = runtime.beginAttempt(context(20));
  runtime.endAttempt(later, "aborted");
  assert.equal([...runtime.exportJsonChunks()].join(""), frozen);
  const reserved = runtime.capacities.reservedTypedArrayBytes;
  runtime.setMode("off");
  assert.equal(runtime.capacities.reservedTypedArrayBytes, reserved);
  assert.deepEqual(runtime.cursor().keys, [document.frames[0].key]);
  assert.equal([...runtime.exportJsonChunks()].join(""), frozen);
  runtime.releaseCapture();
  assert.equal(runtime.capacities.reservedTypedArrayBytes, 0);
  assert.equal(runtime.snapshot(frame), null);
  assert.equal(runtime.completeMetric({ ...ticket, issuedSerial: issue.serial }, "available", 999), false);
  runtime.dispose();
});

test("capture deadlines terminalize pending fields without accepting a late callback", () => {
  const { runtime, advance } = fixture();
  start(runtime);
  const frame = runtime.beginAttempt(context());
  closeCpu(runtime, frame);
  const ticket = runtime.requestMetric(frame, "gpu.work");
  const issue = submitted(runtime, frame, 4);
  runtime.stopCapture();
  advance(31);
  assert.equal(runtime.completeMetric(runtime.bindTicket(ticket, issue), "available", 98), false);
  assert.equal(runtime.captureState, "partial");
  const document = exported(runtime);
  assert.equal(document.frames[0].metrics[1].status, "dropped");
  assert.equal(document.frames[0].metrics[1].value, null);
  assert.ok(document.capture.reasons.includes("drain-timeout"));
  runtime.dispose();
});

test("prepare, warmup, record duration and device replacement are bounded independent phases", () => {
  for (const phase of ["preparing", "warmup", "recording"]) {
    const { runtime, advance } = fixture();
    runtime.startCapture({
      profileId: "capture",
      limits,
      warmupSuccessfulFrames: phase === "warmup" ? 3 : 0
    });
    if (phase !== "preparing") {
      runtime.capturePrepared();
    }
    advance(phase === "recording" ? 201 : 101);
    runtime.poll();
    assert.ok(["finalized", "partial"].includes(runtime.captureState));
    runtime.dispose();
  }
  const { runtime } = fixture();
  start(runtime);
  const old = runtime.beginAttempt(context());
  closeCpu(runtime, old);
  const ticket = runtime.requestMetric(old, "gpu.work");
  const issue = submitted(runtime, old);
  const bound = runtime.bindTicket(ticket, issue);
  runtime.replaceDevice();
  assert.equal(runtime.completeMetric(bound, "available", 123), false);
  assert.equal(exported(runtime).frames[0].metrics[1].status, "unavailable");
  runtime.releaseCapture();
  runtime.setMode("live");
  const replacement = runtime.beginAttempt(context());
  assert.equal(replacement.deviceEpoch, 1);
  runtime.endAttempt(replacement, "aborted");
  runtime.dispose();
});

test("all terminal statuses and u64 survive JSON; null/numeric and reference corruption is rejected", () => {
  const terminal = SAMPLE_STATUSES.filter((status) => status !== "pending");
  const metrics = terminal.map((status) => ({ id: status, scalar: "f64", origin: "cpu", group: "cpu" }));
  metrics.push({ id: "wide", scalar: "u64", origin: "cpu", group: "cpu" });
  const { runtime } = fixture({ metrics });
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const frame = runtime.beginAttempt(context());
  for (const status of terminal) {
    runtime.recordMetric(
      frame,
      status,
      status,
      status === "available" ? 0 : null,
      ["invalid", "dropped", "unavailable", "unknown"].includes(status) ? status : null
    );
  }
  runtime.recordMetric(frame, "wide", "available", "18446744073709551615");
  runtime.endAttempt(frame, "aborted");
  const document = exported(runtime);
  assert.deepEqual(
    document.frames[0].metrics.slice(0, terminal.length).map((sample) => sample.status),
    terminal
  );
  assert.equal(document.frames[0].metrics.at(-1).value, "18446744073709551615");
  const corruptions = [
    (copy) => {
      copy.frames[0].metrics[0].value = null;
    },
    (copy) => {
      copy.frames[0].metrics[1].value = 0;
    },
    (copy) => {
      copy.frames[0].metrics.at(-1).value = "18446744073709551616";
    },
    (copy) => {
      copy.frames[0].context.configRevision = 77;
    },
    (copy) => {
      copy.frames.push(copy.frames[0]);
      copy.capture.frameKeys.push(copy.capture.frameKeys[0]);
    },
    (copy) => {
      copy.frames[0].metrics[0].source.key.attemptSerial = 999;
    },
    (copy) => {
      delete copy.frames[0].cpuEndMs;
    },
    (copy) => {
      copy.frames[0].metrics[0].status = "pending";
      copy.frames[0].metrics[0].value = null;
    }
  ];
  for (const corrupt of corruptions) {
    const copy = structuredClone(document);
    corrupt(copy);
    assert.throws(() => parseCaptureJson(JSON.stringify(copy), parseLimits));
  }
  assert.throws(() => parseCaptureJson(JSON.stringify(document), { ...parseLimits, maxBytes: 12 }), /byte/);
  runtime.dispose();
});

test("catalog capabilities and sampled groups never fabricate available zeroes", () => {
  const { runtime } = fixture({
    selections: [
      { metric: 0, capability: "not-applicable", everyAttempts: 1, reason: null },
      { metric: 1, capability: "unavailable", everyAttempts: 1, reason: "feature missing" }
    ]
  });
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const frame = runtime.beginAttempt(context());
  runtime.endAttempt(frame, "aborted");
  const samples = exported(runtime).frames[0].metrics;
  assert.deepEqual(
    samples.map(({ status, value }) => [status, value]),
    [
      ["not-applicable", null],
      ["unavailable", null]
    ]
  );
  runtime.dispose();
});

test("CPU timing nesting and frame topology are explicit, with rejected writes publishing nothing", () => {
  const { runtime, advance } = fixture();
  runtime.registerTopology({
    id: 1,
    programKey: "real-program",
    diagnosticLayoutKey: "none",
    passes: [
      {
        id: 6,
        logicalId: "real-pass",
        stage: "surface",
        owner: "fixture",
        role: "production",
        dependencies: []
      }
    ]
  });
  runtime.setMode("live");
  const frame = runtime.beginAttempt({ ...context(), topologyId: 1 });
  const outer = runtime.beginCpuScope(frame, 1);
  advance(2);
  const inner = runtime.beginCpuScope(frame, 1, outer.index, 6);
  advance(3);
  runtime.endCpuScope(inner);
  advance(1);
  runtime.endCpuScope(outer);
  assert.equal(runtime.endCpuScope(outer), false);
  const revision = runtime.revision;
  assert.throws(() => runtime.recordMetric(frame, "cpu.encode", "available", null), /Invalid f64/);
  assert.equal(runtime.revision, revision);
  runtime.endAttempt(frame, "aborted");
  const snapshot = runtime.snapshot(frame);
  assert.deepEqual(
    snapshot.timings.map((timing) => timing.durationMs),
    [6, 3]
  );
  assert.equal(snapshot.timings[1].passId, 6);
  runtime.dispose();
});

test("notifications carry a coalesced revision; consumer exceptions cannot roll back data", async () => {
  const { runtime } = fixture();
  let count = 0;
  runtime.subscribe((revision) => {
    assert.ok(revision > 0);
    count++;
  });
  runtime.subscribe(() => {
    throw new Error("UI failed");
  });
  runtime.setMode("live");
  const frame = runtime.beginAttempt(context());
  closeCpu(runtime, frame);
  runtime.endAttempt(frame, "aborted");
  await Promise.resolve();
  assert.equal(count, 1);
  assert.equal(runtime.observerErrors, 1);
  assert.equal(runtime.snapshot(frame).metrics[0].value, 0);
  runtime.dispose();
});

test("observations keep source semantics and immutable job versions remain exportable after Live updates", () => {
  const { runtime } = fixture();
  const job = {
    id: 1,
    parentJobId: null,
    owner: "pipeline",
    kind: "compile",
    state: "queued",
    queuedAtHostMs: 1,
    startedAtHostMs: null,
    endedAtHostMs: null,
    reason: null,
    sourceFrame: null,
    metrics: []
  };
  runtime.recordJob(job);
  runtime.updateJob({ ...job, state: "running", startedAtHostMs: 2 });
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const frame = runtime.beginAttempt(context());
  runtime.recordObservation(
    {
      id: 1,
      kind: "resources",
      sourceFrame: null,
      sourceRevision: null,
      observedAtHostMs: 10,
      complete: false,
      coverageGaps: ["driver memory unavailable"],
      metrics: [],
      resources: [
        {
          owner: "shader",
          category: "pipeline",
          kind: "pipeline",
          liveCount: 1,
          retiredCount: 0,
          knownLogicalBytes: 0,
          estimatedFootprintBytes: 0,
          unknownSizeCount: 1
        }
      ]
    },
    frame
  );
  runtime.endAttempt(frame, "aborted");
  const before = exported(runtime);
  runtime.updateJob({ ...job, state: "succeeded", startedAtHostMs: 2, endedAtHostMs: 11 });
  const after = exported(runtime);
  assert.equal(before.jobs[0].state, "running");
  assert.equal(after.jobs[0].state, "running");
  assert.equal(after.observations[0].sourceFrame, null);
  assert.deepEqual(after.frames[0].observationIds, [1]);
  runtime.dispose();
});

test("capacity rejection is atomic and dispose terminalizes an issued pending sample", () => {
  const { runtime } = fixture();
  assert.throws(
    () => runtime.startCapture({ profileId: "capture", limits: { ...limits, maxBytes: 100 } }),
    /byte/
  );
  assert.equal(runtime.captureState, null);
  start(runtime);
  const frame = runtime.beginAttempt(context());
  closeCpu(runtime, frame);
  const ticket = runtime.requestMetric(frame, "gpu.work");
  const issue = submitted(runtime, frame);
  const bound = runtime.bindTicket(ticket, issue);
  runtime.dispose();
  assert.equal(runtime.completeMetric(bound, "available", 1), false);
  assert.equal(exported(runtime).frames[0].metrics[1].status, "dropped");
});

test("an idle runtime finalizes capture through its deadline timer without a new frame", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runtime, advance } = fixture({ automaticDeadlines: true });
  runtime.startCapture({ profileId: "capture", limits });
  assert.equal(runtime.captureState, "preparing");
  advance(limits.prepareTimeoutMs);
  t.mock.timers.tick(limits.prepareTimeoutMs);
  assert.equal(runtime.captureState, "partial");
  assert.deepEqual(exported(runtime).capture.reasons, ["prepare-timeout"]);
  runtime.dispose();
});

test("directory reclamation preserves prepared versions and frozen capture references", () => {
  const { runtime } = fixture();
  for (const revision of [2, 3, 4]) {
    runtime.registerConfiguration(configuration(revision));
  }
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const retained = runtime.beginAttempt(context(0, 1));
  runtime.endAttempt(retained, "aborted");
  runtime.setMode("live");
  for (const revision of [3, 4]) {
    const frame = runtime.beginAttempt(context(revision, revision));
    runtime.endAttempt(frame, "aborted");
  }
  assert.throws(() => runtime.registerConfiguration(configuration(5)), /capacity/);
  assert.ok(runtime.configuration(1), "Capture keeps its configuration");
  assert.ok(runtime.configuration(2), "Unused prepared configuration is not reclaimed");
  runtime.releaseCapture();
  runtime.registerConfiguration(configuration(5));
  assert.equal(runtime.configuration(1), null);
  assert.ok(runtime.configuration(2));
  assert.ok(runtime.configuration(3));
  assert.ok(runtime.configuration(4));
  runtime.dispose();
});

test("renderer configuration versions preserve pixel ratio, state identity and altered workload", () => {
  const owner = new RendererInstrumentation();
  const { revision: _revision, outputRevision: _output, ...input } = configuration();
  try {
    const first = owner.configurationRevision(input);
    assert.equal(owner.configurationRevision(structuredClone(input)), first);
    input.pixelRatio = 2;
    const second = owner.configurationRevision(input);
    assert.equal(second, first + 1);
    assert.equal(owner.runtime.configuration(first).pixelRatio, 1);
    input.alteredWorkload = true;
    input.alteredReasons = ["explicit view"];
    const third = owner.configurationRevision(input);
    assert.equal(third, second + 1);
    input.alteredReasons = ["explicit shader"];
    assert.equal(owner.configurationRevision(input), third + 1);
    assert.equal(owner.runtime.configuration(third).alteredReasons[0], "explicit view");
  } finally {
    owner.destroy();
  }
});

test("counter profiles negotiate selected capacity without prebuilding every combination", () => {
  const owner = new RendererInstrumentation({ ...DEFAULT_RENDERER_DEVTOOLS_BUDGET, metricsPerFrame: 32 });
  try {
    assert.ok(owner.runtime.profile("live"));
    assert.equal(owner.runtime.profile("live-geometry"), null);
    const geometry = prepareRendererProfile(owner.runtime, { mode: "capture", geometryHeaders: true });
    assert.ok(owner.runtime.profile(geometry).groups.includes("geometry"));
    assert.throws(
      () =>
        prepareRendererProfile(owner.runtime, {
          mode: "capture",
          geometryHeaders: true,
          vsmHeaders: true
        }),
      /capacity/
    );
    assert.equal(owner.runtime.capacities.reservedTypedArrayBytes, 0);
  } finally {
    owner.destroy();
  }
});

test("renderer geometry counter profiles are opt-in and bounded to one ABI readback", () => {
  const owner = new RendererInstrumentation();
  try {
    assert.ok(!owner.runtime.profile("live").groups.includes("geometry"));
    const id = prepareRendererProfile(owner.runtime, {
      mode: "live",
      timestampEveryAttempts: 4,
      counterEveryAttempts: 4,
      geometryHeaders: true
    });
    const profile = owner.runtime.profile(id);
    assert.equal(profile.mode, "live");
    assert.ok(profile.groups.includes("geometry"));
    assert.equal(profile.maxReadbackBytesPerSample, 384 * 16 + GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE);
    const nodes = owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex("geometry.nodesTested")];
    assert.equal(nodes.group, "geometry");
    assert.equal(nodes.origin, "gpu");
    for (const id of [
      "geometry.queueAttempted",
      "geometry.queueWritten",
      "geometry.queueOverflow",
      "geometry.workProduced"
    ]) {
      const metric = owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex(id)];
      assert.equal(metric.group, "geometry");
      assert.equal(metric.origin, "gpu");
    }
    assert.equal(
      owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex("vsm.dirtyPages")].group,
      "vsm"
    );
    assert.throws(
      () => prepareRendererProfile(owner.runtime, { mode: "live", visibilityCounters: true }),
      /Capture-only/
    );
    assert.throws(
      () => prepareRendererProfile(owner.runtime, { mode: "live", producerGroups: ["visibility"] }),
      /Capture-only/
    );
    const visibilityProfile = owner.runtime.profile(
      prepareRendererProfile(owner.runtime, { mode: "capture", visibilityCounters: true })
    );
    assert.ok(visibilityProfile.groups.includes("visibility"));
    const visibilityMetric =
      owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex("visibility.validKeyPixels")];
    assert.equal(visibilityMetric.semanticVersion, 2);
    assert.match(visibilityMetric.coverage, /shape only/);
    for (const id of ["visibility.emptyPixels", "visibility.invalidKeyPixels"]) {
      const descriptor = owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex(id)];
      assert.equal(descriptor.origin, "gpu");
      assert.equal(descriptor.group, "visibility");
    }
    const geometryBytes = GPU_COUNTER_FIELDS.find((field) => field.name === "geometryQueueBytes");
    const productBytes = GPU_COUNTER_FIELDS.find((field) => field.name === "geometryProductQueueBytes");
    assert.equal(productBytes.index, 127);
    assert.equal(counterByteOffset("geometryProductQueueBytes"), productBytes.index * 4);
    assert.notEqual(productBytes.index, geometryBytes.index);
    assert.equal(counterByteOffset("geometryProductQueueBytes") + 4 <= 848, true);
    assert.equal(GEOMETRY_SHADOW_SAMPLE_OFFSET, 848);
    assert.equal(GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE, 1100);
    for (const { id } of SHADOW_GEOMETRY_HEADER_FIELDS) {
      const descriptor = owner.runtime.catalog.metrics[owner.runtime.catalog.metricIndex(id)];
      assert.equal(descriptor.owner, "ShadowGeometryWork");
      assert.equal(descriptor.group, "geometry");
      assert.equal(descriptor.origin, "gpu");
    }
    assert.equal(nodes.semanticVersion, 2);
    assert.match(nodes.coverage, /excludes shadow/);
  } finally {
    owner.destroy();
  }
});

test("visibility reduction bounds its complete pixel and dispatch domain before encoding", () => {
  assert.deepEqual(visibilityCounterDispatchSize(13, 11), [2, 2]);
  assert.deepEqual(visibilityCounterDispatchSize(1, 1), [1, 1]);
  assert.throws(() => visibilityCounterDispatchSize(0, 1), /positive/);
  assert.throws(() => visibilityCounterDispatchSize(1.5, 8), /positive/);
  assert.throws(() => visibilityCounterDispatchSize(65536, 65536), /u32/);
  assert.throws(() => visibilityCounterDispatchSize(17, 8, 2), /dispatch/);
});

test("frameProfile stays frozen across mode changes and expires with its Store receipt", () => {
  const { runtime } = fixture();
  runtime.setMode("live");
  const frame = runtime.beginAttempt(context());
  assert.equal(runtime.frameProfile(frame).id, "live");
  runtime.setMode("off");
  assert.equal(runtime.frameProfile(frame).id, "live");
  runtime.endAttempt(frame, "aborted");
  assert.equal(runtime.frameProfile(frame), null);
  runtime.dispose();
});


test("rail queries do not materialize samples and only add root GPU scopes", () => {
  const { runtime } = fixture(); runtime.setMode("live");
  const frame = runtime.beginAttempt(context());
  const timing = (parentTimingIndex, occurrence) => ({ scopeId: 7, occurrence, topologyId: null, passId: null,
    parentTimingIndex, clockDomain: "gpu-0", startMs: null, observedAtHostMs: 10 });
  const root = runtime.requestGpuTiming(frame, timing(null, 0));
  const child = runtime.requestGpuTiming(frame, timing(0, 1));
  const issue = submitted(runtime, frame);
  runtime.completeGpuTiming(runtime.bindTicket(root, issue), 4, [10000000n, 14000000n]);
  runtime.completeGpuTiming(runtime.bindTicket(child, issue), 2, [11000000n, 13000000n]);
  const rows = runtime.frameOverviews(2);
  assert.equal(rows[0].gpuScopeSumMs, 4);
  assert.equal(rows[0].key.attemptSerial, frame.attemptSerial);
  assert.equal(Object.hasOwn(rows[0], "metrics"), false);
  assert.throws(() => runtime.frameOverviews(0), RangeError);
  runtime.dispose();
});

test("bounded canonical controls retain original Live identity through Capture and reject stale phases", () => {
  const { runtime } = fixture(); runtime.setMode("live");
  const id = runtime.requestControl("bloom", false, ["next-frame"]);
  runtime.controlPhase(id, "accepted"); runtime.controlPhase(id, "accepted");
  const frame = runtime.beginAttempt(context()); closeCpu(runtime, frame); submitted(runtime, frame);
  runtime.controlPhase(id, "applied", null, frame);
  runtime.controlPhase(id, "rejected", "late callback");
  assert.deepEqual(runtime.controlRecords().map((event) => event.phase), ["requested", "accepted", "applied"]);
  start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const captured = runtime.beginAttempt(context()); closeCpu(runtime, captured); submitted(runtime, captured);
  runtime.stopCapture(); runtime.poll(1000);
  const document = runtime.captureDocument();
  assert.equal(document.controls[2].appliedFrame.attemptSerial, frame.attemptSerial);
  assert.notEqual(document.controls[2].appliedFrame.attemptSerial, document.frames[0].key.attemptSerial);
  runtime.releaseCapture();
  for (let index = 0; index < 100; index++) {
    const request = runtime.requestControl("bloom", false, []); assert.notEqual(request, null);
    runtime.controlPhase(request, "rejected", "invalid");
  }
  assert.ok(runtime.controlRecords().length <= budget.maxJobs * 4);
  const pending = runtime.requestControl("bloom", true, []);
  runtime.controlPhase(pending, "accepted"); runtime.replaceDevice();
  assert.equal(runtime.controlRecords().findLast((event) => event.requestId === pending).reason, "device-replaced");
  assert.throws(() => runtime.requestControl("bad", NaN, []), TypeError);
  runtime.dispose();
});


test("Capture control saturation preserves terminal capacity and frozen metadata", () => {
  const { runtime } = fixture(); start(runtime, { limits: { ...limits, maxFrames: 1 } });
  const requests = [];
  for (let i = 0; i < 100; i++) {
    const id = runtime.requestControl("bloom", false, ["next-frame"]);
    if (id === null) break;
    runtime.controlPhase(id, "accepted"); requests.push(id);
  }
  assert.ok(requests.length > 0 && requests.length < 100);
  for (const id of requests) runtime.controlPhase(id, "rejected", "cancelled before encode");
  assert.ok(runtime.controlRecords().length <= budget.maxJobs * 4);
  assert.ok(runtime.controlRecords().filter((event) => event.phase === "rejected").length === requests.length);
  const frame = runtime.beginAttempt(context()); closeCpu(runtime, frame); submitted(runtime, frame);
  runtime.poll(1000);
  const before = runtime.captureDocument();
  assert.ok(before.capture.auxiliaryDroppedRecords > 0);
  const id = runtime.requestControl("bloom", true, []); runtime.controlPhase(id, "rejected", "after freeze");
  assert.deepEqual(runtime.captureDocument().controls, before.controls);
  assert.throws(() => runtime.requestControl("bloom", undefined, []), TypeError);
  runtime.dispose();
});

test("one command retains both view topologies and explicit CPU pass provenance", () => {
  const { runtime } = fixture();
  runtime.registerTopology({ id: 1, programKey: "first", diagnosticLayoutKey: "none", passes: [{ id: 0, logicalId: "a", stage: "surface", owner: "fixture", role: "production", dependencies: [] }] });
  runtime.registerTopology({ id: 2, programKey: "second", diagnosticLayoutKey: "none", passes: [{ id: 0, logicalId: "b", stage: "clouds", owner: "fixture", role: "production", dependencies: [] }] });
  runtime.setMode("live"); const frame = runtime.beginAttempt(context());
  runtime.associateTopology(frame, 1); let cpu = runtime.beginCpuScope(frame, 1, null, 0, 0, 1); runtime.endCpuScope(cpu);
  runtime.associateTopology(frame, 2); cpu = runtime.beginCpuScope(frame, 1, null, 0, 1, 2); runtime.endCpuScope(cpu);
  closeCpu(runtime, frame); submitted(runtime, frame);
  const snapshot = runtime.snapshot(frame);
  assert.equal(snapshot.context.topologyId, 1);
  assert.deepEqual(snapshot.timings.map(t => t.topologyId), [1, 2]);
  assert.throws(() => runtime.beginCpuScope(frame, 1, null, 0, 0, 99), /physical pass/);
  runtime.dispose();
});
