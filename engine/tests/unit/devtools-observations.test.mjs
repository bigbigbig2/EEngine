import assert from "node:assert/strict";
import test from "node:test";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { DevToolsRuntime } from "../../.test-dist/devtools/DevToolsRuntime.js";
import { MetricCatalog } from "../../.test-dist/devtools/MetricCatalog.js";
import { RendererObservations, OBSERVATION_METRICS } from "../../.test-dist/devtools/RendererObservations.js";
import {
  parseCaptureJson,
  validateObservation,
  validateJob
} from "../../.test-dist/devtools/CaptureValidation.js";

function fixture() {
  let now = 0;
  const runtime = new DevToolsRuntime({
    sessionId: "observations",
    now: () => now++,
    automaticDeadlines: false,
    catalog: new MetricCatalog(OBSERVATION_METRICS, []),
    budget: {
      liveFrames: 2,
      captureFrames: 2,
      spansPerFrame: 2,
      metricsPerFrame: 2,
      maxJobs: 4,
      maxObservations: 3,
      maxTopologyVersions: 2,
      maxConfigurationVersions: 2,
      maxDirectoryBytes: 256 * 1024,
      maxBytes: 4 * 1024 * 1024
    }
  });
  for (const mode of ["live", "capture"])
    runtime.registerProfile(
      {
        id: mode,
        mode,
        groups: ["host"],
        timestampScopes: [],
        maxGpuIntervals: 0,
        maxReadbackBytesPerSample: 0,
        experimentId: null
      },
      []
    );
  runtime.selectProfile("live");
  return {
    runtime,
    observations: new RendererObservations(runtime),
    advance: () => {
      now += 1000;
    }
  };
}
function capture(runtime) {
  runtime.startCapture({
    profileId: "capture",
    limits: {
      maxFrames: 1,
      maxBytes: 4 * 1024 * 1024,
      maxSpansPerFrame: 2,
      maxMetricSamplesPerFrame: 2,
      maxJobs: 4,
      maxTopologyVersions: 2,
      prepareTimeoutMs: 100,
      warmupTimeoutMs: 100,
      maxRecordDurationMs: 1000,
      drainTimeoutMs: 100
    }
  });
  runtime.capturePrepared();
}
const facts = { "vt.wanted": 7, "vt.missing": null };

test("resource ledger deduplicates physical identity and preserves retired, estimated and unknown rows", () => {
  const ledger = new ResourceAccounting(),
    physical = {};
  const handle = ledger.created({ kind: "buffer", owner: "owner", bytes: 64 }, physical);
  assert.equal(ledger.created({ kind: "buffer", owner: "owner", bytes: 64 }, physical), handle);
  assert.throws(
    () => ledger.created({ kind: "buffer", owner: "owner", bytes: 64, category: "readback" }, physical),
    /conflicting/
  );
  const texture = ledger.created({
    kind: "texture",
    owner: "owner",
    bytes: 128
  });
  const pipeline = ledger.created({
    kind: "pipeline",
    owner: "owner",
    bytes: 0
  });
  ledger.setRetired(handle, true);
  const before = ledger.snapshot(true);
  assert.equal(before.retiredBytes, 64);
  assert.equal(before.resources.find((r) => r.kind === "buffer").retiredCount, 1);
  assert.equal(before.resources.find((r) => r.kind === "texture").estimatedFootprintBytes, 128);
  assert.equal(before.resources.find((r) => r.kind === "pipeline").unknownSizeCount, 1);
  ledger.destroyed(handle);
  assert.throws(() => ledger.destroyed(handle), /already released/);
  ledger.destroyed(texture);
  ledger.destroyed(pipeline);
  assert.equal(ledger.snapshot().totalBytes, 0);
  assert.ok(ledger.snapshot().revision > before.revision);
  assert.equal(before.resources.length, 3);
});

test("Off never enumerates ledger; Live recycles a bounded immutable observation tail", () => {
  const { runtime, observations } = fixture();
  assert.equal(
    observations.resources({
      snapshot() {
        throw new Error("Off scan");
      }
    }),
    null
  );
  assert.equal(runtime.beginObservedJob("owner", "Off"), null);
  runtime.setMode("live");
  for (let i = 0; i < 10; i++) observations.facts("VT", i, facts, i, false);
  const rows = runtime.observationRecords();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].sourceRevision, 7);
  assert.equal(rows[0].sourceFrame, null);
  assert.equal(rows[0].provenance.rendererFrameIndex, 7);
  assert.equal(rows[0].metrics[1].status, "unknown");
  assert.equal(rows[0].metrics[1].value, null);
  assert.ok(Object.isFrozen(rows[0].metrics));
  runtime.dispose();
});

test("Capture pins auxiliary records, exposes drops, waits for admitted jobs and round-trips provenance", () => {
  const { runtime, observations } = fixture();
  capture(runtime);
  for (let i = 0; i < 4; i++) observations.facts("VT", i, facts, i);
  assert.equal(runtime.observationRecords().length, 3);
  assert.equal(runtime.droppedAuxiliaryRecords, 1);
  const job = runtime.beginObservedJob("decoder", "queued-work", null, true);
  runtime.stopCapture();
  assert.equal(runtime.captureState, "draining");
  runtime.startObservedJob(job);
  runtime.endObservedJob(job, "succeeded");
  assert.equal(runtime.captureState, "finalized");
  const document = runtime.captureDocument();
  assert.equal(document.capture.auxiliaryDroppedRecords, 1);
  assert.ok(document.session.deviceEpochs.includes(runtime.deviceEpoch));
  const decoded = parseCaptureJson(JSON.stringify(document), {
    maxBytes: 4 * 1024 * 1024,
    maxFrames: 2,
    maxMetrics: 100,
    maxScopes: 10,
    maxFrameSamples: 4,
    maxAuxiliaryRecords: 8,
    maxDirectoryVersions: 8
  });
  assert.deepEqual(decoded.observations, document.observations);
  assert.equal(document.jobs[0].state, "succeeded");
  assert.ok(document.jobs[0].startedAtHostMs >= document.jobs[0].queuedAtHostMs);
  runtime.releaseCapture();
  runtime.dispose();
});

test("Capture starts with fresh auxiliary capacity after a full Live observation tail", () => {
  const { runtime, observations } = fixture();
  runtime.setMode("live");
  for (let i = 0; i < 4; i++) {
    const job = runtime.beginObservedJob("feedback", "consume");
    runtime.endObservedJob(job, "succeeded");
  }
  for (let i = 0; i < 10; i++) observations.facts("VT", i, facts, i);
  assert.equal(runtime.observationRecords().length, 3);
  // Live's existing one-row reclaimer also runs when inserting observations.
  assert.equal(runtime.jobRecords().length, 3);
  capture(runtime);
  assert.deepEqual(runtime.observationRecords().map(row => row.sourceRevision), [9]);
  assert.equal(runtime.jobRecords().length, 0);
  observations.facts("VT", 10, facts, 10);
  observations.facts("VT", 11, facts, 11);
  for (let i = 0; i < 4; i++) {
    const job = runtime.beginObservedJob("feedback", "consume");
    assert.ok(job);
    runtime.endObservedJob(job, "succeeded");
  }
  runtime.stopCapture();
  assert.equal(runtime.captureDocument().capture.auxiliaryDroppedRecords, 0);
  runtime.releaseCapture();
  runtime.dispose();
});

test("job failure, timeout, device loss and late callbacks cannot revive terminal or old epoch records", () => {
  const { runtime, advance } = fixture();
  runtime.setMode("live");
  let job = runtime.beginObservedJob("upload", "failed");
  runtime.endObservedJob(job, "failed", "original failure");
  assert.equal(runtime.job(job.id).reason, "original failure");
  runtime.endObservedJob(job, "succeeded");
  assert.equal(runtime.job(job.id).state, "failed");
  job = runtime.beginObservedJob("upload", "lost");
  runtime.replaceDevice();
  runtime.endObservedJob(job, "succeeded");
  assert.equal(runtime.job(job.id).state, "cancelled");
  const oldObservation = {
    id: 99,
    kind: "streaming",
    sourceFrame: null,
    sourceRevision: null,
    provenance: {
      owner: "old-device",
      deviceEpoch: job.deviceEpoch,
      rendererFrameIndex: 7,
      submissionSerial: null,
      viewRevision: null
    },
    observedAtHostMs: 1,
    complete: false,
    coverageGaps: [],
    resources: [],
    metrics: []
  };
  assert.equal(runtime.observe(oldObservation, facts), null);
  assert.equal(runtime.observationRecords().length, 0);
  assert.throws(
    () =>
      validateObservation(
        {
          ...oldObservation,
          sourceFrame: {
            sessionId: "observations",
            deviceEpoch: runtime.deviceEpoch,
            attemptSerial: 0
          }
        },
        runtime.catalog,
        "observations"
      ),
    /another device epoch/
  );
  assert.throws(
    () =>
      validateJob(
        {
          ...runtime.job(job.id),
          sourceFrame: {
            sessionId: "observations",
            deviceEpoch: runtime.deviceEpoch,
            attemptSerial: 0
          }
        },
        runtime.catalog,
        "observations"
      ),
    /another device epoch/
  );
  capture(runtime);
  runtime.beginObservedJob("upload", "never settles");
  runtime.stopCapture();
  advance();
  runtime.poll();
  assert.equal(runtime.captureState, "partial");
  assert.ok(runtime.captureDocument().capture.reasons.includes("capture-job-drain-timeout"));
  assert.deepEqual(runtime.captureDocument().session.deviceEpochs, [0, 1]);
  runtime.releaseCapture();
  runtime.dispose();
});

test("pending jobs saturate bounded capacity without blocking production or terminal updates", () => {
  const { runtime } = fixture();
  runtime.setMode("live");
  const jobs = Array.from({ length: 4 }, () => runtime.beginObservedJob("compiler", "compile", null, true));
  assert.ok(jobs.every(Boolean));
  assert.equal(runtime.beginObservedJob("compiler", "overflow"), null);
  assert.equal(runtime.droppedAuxiliaryRecords, 1);
  for (const receipt of jobs) {
    runtime.startObservedJob(receipt);
    runtime.endObservedJob(receipt, "failed", "bounded reason".repeat(100));
    assert.equal(runtime.job(receipt.id).reason.length, 256);
  }
  assert.ok(runtime.beginObservedJob("compiler", "reclaimed"));
  assert.equal(runtime.jobRecords().length, 4);
  runtime.setMode("off");
  assert.ok(runtime.jobRecords().every((job) => !["queued", "running"].includes(job.state)));
  runtime.dispose();
});

test("an idle recording deadline enters drain before finalizing outstanding producer jobs", () => {
  const { runtime, advance } = fixture();
  capture(runtime);
  const job = runtime.beginObservedJob("compiler", "delayed");
  advance();
  runtime.poll();
  assert.equal(runtime.captureState, "draining");
  runtime.endObservedJob(job, "succeeded");
  assert.equal(runtime.captureState, "finalized");
  assert.equal(runtime.captureDocument().jobs[0].state, "succeeded");
  runtime.releaseCapture();
  runtime.dispose();
});
