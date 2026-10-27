import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { ShadeGPUCommandContext } from "../../.test-dist/framegraph/ShadeGPUCommandContext.js";
import { StandardShadeMaterial } from "../../.test-dist/material/StandardShadeMaterial.js";
import { ShadeTexture } from "../../.test-dist/texture/ShadeTexture.js";
import { sourceFixture, fixtureImageBatch, evaluationImageKernels } from "./texture-fixture.mjs";
import { checkVirtualImageDemand } from "./image-texture-demand-gpu.mjs";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";

export async function runDevToolsResourcesGpu(device) {
  const graphics = new GraphicsContext(
    device,
    undefined,
    {},
    undefined,
    undefined,
    await evaluationImageKernels()
  );
  const { runtime, observations } = graphics.instrumentation;
  const ledger = graphics.resource_accounting;
  let fixture;
  try {
    assert.equal(observations.resources(ledger), null);
    runtime.setMode("live");
    const buffer = device.createBuffer({
      label: "DevTools/resource lifetime oracle",
      size: 64,
      usage: GPUBufferUsage.COPY_DST
    });
    const handle = ledger.created(
      { kind: "buffer", category: "upload", owner: "C/lifetime", bytes: 64 },
      buffer
    );
    assert.equal(
      ledger.created({ kind: "buffer", category: "upload", owner: "C/lifetime", bytes: 64 }, buffer),
      handle
    );
    const command = ShadeGPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    command.clearBuffer(buffer);
    command.onFinished.addOne(() => ledger.setRetired(handle, true));
    command.finish();
    observations.resources(ledger);
    const retained = runtime
      .observationRecords()
      .at(-1)
      .resources.find((row) => row.owner === "C/lifetime");
    assert.equal(retained.knownLogicalBytes, 64);
    assert.equal(retained.retiredCount, 1);
    await command.gpuDone;
    buffer.destroy();
    ledger.destroyed(handle);
    observations.resources(ledger);
    assert.ok(
      !runtime
        .observationRecords()
        .at(-1)
        .resources.some((row) => row.owner === "C/lifetime")
    );

    fixture = await sourceFixture();
    const material = new StandardShadeMaterial();
    material.texture_orm = ShadeTexture.fromImageSource(fixture.source);
    const residency = graphics.texture_residency;
    await residency.prepare();
    const publication = ShadeGPUCommandContext.create(
      graphics,
      "Renderer/GpuRenderWorld/residency-transaction"
    );
    const staged = residency.stage([material], publication);
    await residency.uploadImages([material], publication, (record) => fixtureImageBatch(graphics, record));
    publication.finish();
    await publication.gpuDone;
    const route = staged.surfacePublications.get(material.texture_orm).virtual;
    // Capture admission remains open while the existing production feedback consumes.
    const capacity = runtime.capacities;
    runtime.startCapture({
      profileId: "capture",
      limits: {
        maxFrames: 1,
        maxBytes: capacity.budgetBytes,
        maxSpansPerFrame: capacity.spansPerFrame,
        maxMetricSamplesPerFrame: capacity.metricsPerFrame,
        maxJobs: capacity.maxJobs,
        maxTopologyVersions: capacity.maxTopologies,
        prepareTimeoutMs: 10000,
        warmupTimeoutMs: 10000,
        maxRecordDurationMs: 30000,
        drainTimeoutMs: 10000
      }
    });
    runtime.capturePrepared();
    const demand = await checkVirtualImageDemand(graphics, residency.virtualTextures, route);
    observations.resources(ledger);
    const serial = gpuQueueFacts(device.queue).serial;
    runtime.stopCapture();
    assert.equal(runtime.captureState, "finalized");
    const capture = runtime.captureDocument();
    const feedback = capture.observations.filter((row) =>
      row.provenance?.owner.startsWith("VirtualTextureResidency/")
    );
    assert.ok(feedback.some((row) => row.provenance.owner.endsWith("primary")));
    assert.ok(feedback.some((row) => row.provenance.owner.endsWith("query")));
    for (const row of feedback) {
      assert.equal(row.sourceFrame, null);
      assert.ok(row.provenance.rendererFrameIndex >= 0);
      assert.equal(row.provenance.submissionSerial, null);
      assert.ok(row.metrics.some((metric) => metric.metricId === "vt.used" && metric.status === "available"));
    }
    assert.equal(gpuQueueFacts(device.queue).serial, serial);
    runtime.releaseCapture();
    runtime.setMode("off");
    const count = runtime.observationRecords().length;
    const offId = observations.resources(ledger);
    assert.equal(offId, null);
    assert.equal(runtime.observationRecords().length, count);
    const release = ShadeGPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    residency.release([material], release);
    release.finish();
    await release.gpuDone;
    return {
      physicalDedup: true,
      retiredUntilFence: true,
      feedbackRecords: feedback.length,
      demand,
      sourceIdentity: "owner epoch / producer index / view, exact attempt unavailable",
      extraDiagnosticSubmits: 0
    };
  } finally {
    graphics.destroy();
    fixture?.source.close();
    fixture?.preparation.dispose();
  }
}
