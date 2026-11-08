import { GPU_MESHLET_RASTER_WORK_RECORD_STRIDE } from "../../.test-dist/gpu/GpuMeshletRasterWorkAbi.js";
import { productModelFixture } from "../helpers/product-model-fixture.mjs";
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  buildVirtualGeometrySceneSourceV1,
  mergeVirtualGeometryProductSceneSourcesV1
} from "../../.test-dist/assets/geometry-product/VirtualGeometrySceneSourceV1.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GPU_INSTANCE_ABI_VERSION, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GPU_GEOMETRY_ABI_VERSION } from "../../.test-dist/gpu/GpuGeometryAbi.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { HierarchicalWorkGenerator } from "../../.test-dist/render/HierarchicalWorkGenerator.js";
import { VirtualGeometryMeshletWorkCandidate } from "../../.test-dist/render/MeshletWorkCandidate.js";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";
import {
  prepareRendererProfile,
  readDevToolsFrames,
  parseCaptureJson
} from "../../.test-dist/devtools/index.js";
import { GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE } from "../../.test-dist/devtools/GeometryMetrics.js";
import { triangleProductFixture, streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import {
  beginRendererCapture,
  finishRendererCapture,
  prepareCommandDiagnostics,
  attachDiagnosticAttempt
} from "./diagnostic-fixture.mjs";

const delay = () => new Promise((resolve) => setTimeout(resolve, 0));
const metric = (frame, id) => {
  const sample = frame.metrics.find((value) => value.metricId === id);
  assert.ok(sample, `Missing ${id}`);
  return sample;
};
function available(frame, id, expected) {
  const sample = metric(frame, id);
  assert.equal(sample.status, "available", `${id}: ${sample.reason}`);
  assert.equal(sample.value, expected, id);
}

/** Actual Renderer producers, observed independently at the final work header.
 * The oracle adds copies only; it does not change branches, counters or workload. */
async function rendererCase(product) {
  const renderer = new Renderer({ autoExposure: false, fixedExposure: 1 });
  const canvas = new OffscreenCanvas(64, 64);
  const errors = [];
  let multi;
  let modelFixture;
  const reads = [];
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(64, 64);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    camera.aspect = 1;
    camera.position.set(0, 0, 4);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const material = new StandardMaterial();
    material.is_unlit = false;
    if (product) {
      multi = new GeometryProductMultiRuntimeV1(device, { slotCapacity: 1 });
      const { descriptor, page } = triangleProductFixture();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).subarray(0, 16);
      descriptor.pageRecords.set(hash);
      const shard = await multi.load({
        descriptor,
        async readPage(pageId) {
          assert.equal(pageId, 0);
          return {
            productId: descriptor.productId,
            revision: 0,
            pageId,
            decodedHash128: hash,
            decodedPageHash128: hash,
            queryBytes: descriptor.queryPages[pageId].slice().buffer,
            bytes: page.slice().buffer
          };
        },
        release() {}
      });
      const mapped = buildVirtualGeometrySceneSourceV1(
        descriptor,
        [
          {
            hasAuthoredVertexColor: false,
            hasUv0: false,
            hasUv1: false,
            hasUv2: false,
            // The shared triangle format has mask=3 and oct-normal offset=12.
            hasNormal: true,
            hasTangent: false
          }
        ],
        [
          {
            assetIndex: 0,
            materialIndex: 0,
            flags:
              GPU_INSTANCE_FLAGS.DoubleSided |
              GPU_INSTANCE_FLAGS.CastsShadow |
              GPU_INSTANCE_FLAGS.ReceivesShadow,
            transform: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
          }
        ],
        [material]
      );
      const source = mergeVirtualGeometryProductSceneSourcesV1([
        {
          source: mapped.source,
          productTableSlot: shard.productTableSlot,
          productGeneration: shard.productGeneration,
          assetReferenceBegin: shard.assetReferenceBegin
        }
      ]);
      modelFixture = await productModelFixture(source, multi.activeResidencies(), multi);
      scene.add(...modelFixture.instances);
      await renderer.prepare(scene);
    } else {
      const geometry = new BoxGeometry(1, 1, 1);
      scene.add(Mesh.from(geometry, material), Mesh.from(geometry, material));
      await renderer.prepare(scene);
    }
    const tick = async (world = scene) => {
      const before = renderer.frame_count;
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        renderer.render(world, camera);
        await device.queue.onSubmittedWorkDone();
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (renderer.frame_count > before) return;
      }
      throw new Error(
        "Geometry Renderer readiness timeout: " + JSON.stringify(renderer.pipelinePreparationEvidence())
      );
    };
    await tick();
    assert.equal(renderer.devtools.cursor().keys.length, 0);

    // Each copied header is tied to the render call that produced it, never a later frame.
    let observe = false;
    let abort = false;
    let mainQueue;
    const raw = [];
    const visibility = renderer._visibilityFeature;
    const prepare = visibility.prepare.bind(visibility);
    visibility.prepare = (...args) => {
      const result = prepare(...args);
      mainQueue = result.workSet.meshletWorkCandidate.queue;
      return result;
    };
    const inspect = (command, queue, view) => {
      const buffer = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      reads.push(buffer);
      command.gpu_encoder.copyBufferToBuffer(queue, 0, buffer, 0, 32);
      raw.push({ view, buffer, attempt: command.diagnostics.frame.attemptSerial });
    };
    const main = visibility.implementation;
    const encodeMain = main.encodeHierarchy.bind(main);
    main.encodeHierarchy = (job, command, ...rest) => {
      encodeMain(job, command, ...rest);
      if (observe) inspect(command, mainQueue, "main");
      if (abort) throw new Error("Geometry pre-submit abort");
    };
    const shadow = visibility.shadow;
    const encodeShadow = shadow.encode.bind(shadow);
    shadow.encode = (job, prepared, command, ...rest) => {
      encodeShadow(job, prepared, command, ...rest);
      if (observe) inspect(command, prepared.work.queue, "shadow");
    };

    const runtime = renderer.devtools;
    runtime.selectProfile(
      prepareRendererProfile(runtime, {
        mode: "live",
        geometryHeaders: true,
        timestampEveryAttempts: 4,
        counterEveryAttempts: 2
      })
    );
    runtime.setMode("live");
    await tick();
    await tick();
    const live = readDevToolsFrames(runtime, 2);
    assert.equal(live.length, 2);
    assert.ok(live.some((frame) => metric(frame, "geometry.workProduced").status === "not-sampled"));
    assert.ok(live.some((frame) => metric(frame, "geometry.workProduced").status === "available"));

    beginRendererCapture(renderer, 8, { geometryHeaders: true });
    observe = true;
    await tick();
    camera.position.set(10000, 0, 4);
    camera.lookAt({ x: 10000, y: 0, z: 0 });
    camera.update();
    await tick();
    camera.position.set(0, 0, 4);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    await tick();
    // Abort a fully encoded producer; retry reuses renderer index, never FrameKey.
    observe = false;
    abort = true;
    let abortedError;
    try {
      renderer.render(scene, camera);
    } catch (error) {
      abortedError = error;
    }
    assert.ok(/Geometry pre-submit abort/.test(abortedError?.message ?? ""), "Expected the injected abort");
    abort = false;
    observe = true;
    await tick();
    if (!product) {
      // Ordinary Mesh now uses the same Product producer and complete-cut
      // contract. Reject an impossible root budget before encoding partial work.
      renderer.packed_meshlet_work_candidate_capacity = 1;
      let capacityError;
      try {
        await tick();
      } catch (error) {
        capacityError = error;
      }
      assert.ok(/complete root cut/.test(capacityError?.message ?? ""));
      renderer.packed_meshlet_work_candidate_capacity = undefined;
      await tick();
    }
    observe = false;
    await tick(new Scene());
    runtime.stopCapture();
    const drainDeadline = performance.now() + 10000;
    while (runtime.captureState === "draining" && performance.now() < drainDeadline) await delay();
    assert.deepEqual(errors, [], "Renderer device errors must be reported before capture finalization");
    const queried = readDevToolsFrames(runtime);
    const capture = await finishRendererCapture(renderer);
    assert.equal(capture.frames.length, product ? 6 : 8);
    for (const frame of capture.frames) {
      // Compare the complete wire values: Store snapshots may share FrameKey
      // objects while JSON restores equal independent objects for each source.
      assert.equal(
        JSON.stringify(queried.find((value) => value.key.attemptSerial === frame.key.attemptSerial)),
        JSON.stringify(frame),
        "Capture differs from the canonical query snapshot"
      );
    }
    const restored = parseCaptureJson(JSON.stringify(capture), {
      maxBytes: runtime.capacities.budgetBytes,
      maxFrames: 8,
      maxMetrics: runtime.catalog.metrics.length,
      maxScopes: runtime.catalog.scopes.length,
      maxFrameSamples: runtime.capacities.metricsPerFrame + runtime.capacities.spansPerFrame,
      maxAuxiliaryRecords: 32,
      maxDirectoryVersions: 128
    });
    assert.deepEqual(restored.frames, capture.frames);
    const [first, hidden, reset, aborted, retry] = restored.frames;
    const empty = restored.frames.at(-1);
    const normalCount = product ? 1 : 2;
    for (const frame of [first, reset, retry]) {
      available(frame, "geometry.nodesTested", normalCount);
      available(frame, "geometry.clustersAccepted", normalCount);
      available(frame, "geometry.meshletsSelected", normalCount);
      available(frame, "geometry.workProduced", normalCount);
      available(frame, "geometry.queueAttempted", normalCount);
      available(frame, "geometry.queueWritten", normalCount);
      available(frame, "geometry.queueOverflow", 0);
      available(frame, "geometry.queueInvalid", 0);
      available(frame, "geometry.productQueueBytes", normalCount * GPU_MESHLET_RASTER_WORK_RECORD_STRIDE);
      assert.equal(metric(frame, "geometry.queueConsumed").status, "not-instrumented");
      assert.equal(metric(frame, "geometry.candidateTriangles").status, "not-applicable");
    }
    if (!product) {
      const overflow = restored.frames[5],
        recovered = restored.frames[6];
      assert.equal(overflow.outcome, "aborted");
      assert.equal(metric(overflow, "geometry.queueWritten").status, "invalid");
      available(recovered, "geometry.queueWritten", 2);
      available(recovered, "geometry.queueOverflow", 0);
    }
    available(hidden, "geometry.meshletsSelected", 0);
    available(hidden, "geometry.workProduced", 0);
    assert.equal(aborted.outcome, "aborted");
    assert.equal(metric(aborted, "geometry.workProduced").status, "invalid");
    assert.equal(aborted.context.rendererFrameIndex, retry.context.rendererFrameIndex);
    assert.notEqual(aborted.key.attemptSerial, retry.key.attemptSerial);
    assert.ok(
      empty.metrics
        .filter(
          (sample) => sample.metricId.startsWith("geometry.") && sample.metricId !== "geometry.publishedPages"
        )
        .every((sample) => sample.status === "not-applicable" && sample.value === null)
    );
    let shadowSamples = 0;
    for (const { view, buffer, attempt } of raw) {
      await buffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(buffer.getMappedRange().slice(0));
      buffer.unmap();
      const frame = restored.frames.find((value) => value.key.attemptSerial === attempt);
      assert.ok(frame);
      const prefix = view === "main" ? "geometry." : "geometry.shadow.";
      for (const [id, index] of [
        ["queueAttempted", 0],
        ["queueWritten", 1],
        ["queueOverflow", 4],
        ["queueInvalid", 6]
      ]) {
        available(frame, prefix + id, words[index]);
      }
      assert.equal(metric(frame, prefix + "queueConsumed").status, "not-instrumented");
      if (view === "shadow") shadowSamples++;
    }
    assert.ok(shadowSamples > 0, "Actual shadow geometry branch was never observed");
    runtime.setMode("off");
    for (
      let wait = 0;
      wait < 200 && renderer.graphics.resource_accounting.snapshot().categories.profiler?.bytes;
      wait++
    ) {
      await device.queue.onSubmittedWorkDone();
      await delay();
    }
    assert.equal(renderer.graphics.resource_accounting.snapshot().categories.profiler?.bytes ?? 0, 0);
    const serial = gpuQueueFacts(device.queue).serial;
    await tick();
    assert.equal(gpuQueueFacts(device.queue).serial, serial + 1, "Diagnostics introduced another submit");
    assert.equal(runtime.cursor().keys.length, 0);
    assert.deepEqual(errors, []);
    return {
      path: product ? "Product" : "ordinary",
      frames: capture.frames.length,
      shadowSamples,
      counterPayloadBytes: GPU_DIAGNOSTIC_COUNTER_BYTE_SIZE,
      errors
    };
  } finally {
    renderer.destroy();
    await modelFixture?.dispose();
    for (const buffer of reads) buffer.destroy();
    multi?.destroy();
  }
}

async function productFaultCases(device, refined = false) {
  const graphics = new GraphicsContext(device);
  const runtime = prepareCommandDiagnostics(graphics);
  const multi = new GeometryProductMultiRuntimeV1(device, { slotCapacity: 1 });
  const hierarchy = new HierarchicalWorkGenerator(device);
  const candidate = new VirtualGeometryMeshletWorkCandidate(device);
  const buffers = [];
  const buffer = (size) => {
    const result = device.createBuffer({
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    buffers.push(result);
    return result;
  };
  try {
    const { descriptor, page } = triangleProductFixture();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).subarray(0, 16);
    descriptor.pageRecords.set(hash);
    const source = {
      descriptor,
      async readPage(pageId) {
        return {
          productId: descriptor.productId,
          revision: 0,
          pageId,
          decodedHash128: hash,
          decodedPageHash128: hash,
          queryBytes: descriptor.queryPages[pageId].slice().buffer,
          bytes: page.slice().buffer
        };
      },
      release() {}
    };
    const chain = refined ? await streamingProductFixture(2) : undefined;
    if (chain) chain.descriptor.activationPageIds = new Uint32Array([0, 1]);
    const shard = await multi.load(chain?.source ?? source);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const instances = buffer(2 * 176);
    const activeSlots = buffer(2 * 4);
    device.queue.writeBuffer(
      activeSlots,
      0,
      Uint32Array.from({ length: 2 }, (_, i) => i)
    );
    for (let slot = 0; slot < 2; slot++) {
      device.queue.writeBuffer(
        instances,
        slot * 176,
        packGpuInstanceRecord({
          geometryRecordIndex: shard.assetReferenceBegin,
          geometryGeneration: shard.productGeneration,
          productTableSlot: shard.productTableSlot,
          materialHandle: 0,
          flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
          debugId: slot,
          boundsSphere: [0, 0, 0, 1],
          boundsMin: [-1, -1, -1],
          boundsMax: [1, 1, 1],
          currentObjectToWorld: identity,
          previousObjectToWorld: identity
        })
      );
    }
    const scene = { abiVersion: GPU_INSTANCE_ABI_VERSION, instances, highWaterCount: 2 };
    const placeholder = buffer(256);
    const profileId = prepareRendererProfile(runtime, { mode: "capture", geometryHeaders: true });
    const capacity = runtime.capacities;
    runtime.startCapture({
      profileId,
      limits: {
        maxFrames: 16,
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
    const h = hierarchy.prepare(
      {
        assets: {
          abiVersion: GPU_GEOMETRY_ABI_VERSION,
          geometryRecords: placeholder,
          clusterRecords: placeholder,
          clusterChildren: placeholder
        },
        scene,
        activeSlots,
        instanceCount: 2,
        maxHierarchyDepth: 0,
        traversalWorkCapacity: refined ? 4 : 2,
        visibleClusterCapacity: refined ? 4 : 2,
        rasterWorkCapacity: 2,
        counterBuffer: graphics.instrumentation.counterBuffer,
        virtualGeometry: multi.bindings()
      },
      { sseThreshold: 1, countersEnabled: true, diagnosticsEnabled: false, rasterExpansionEnabled: false }
    );
    await hierarchy.prepareWorkPipelines(h);
    await candidate.preparePipelines();
    const prepare = (size) =>
      candidate.prepare({
        virtualGeometry: multi.bindings(),
        visibleClusters: h.generated.visibleClusters,
        viewUniform: h.generated.viewUniform,
        activeSlots,
        instanceCount: 2,
        rootCapacity: 2,
        visibleClusterCapacity: refined ? 4 : 2,
        capacity: size,
        counterBuffer: graphics.instrumentation.counterBuffer,
        countersEnabled: true,
        scene
      });
    const full = prepare(4),
      small = prepare(3);
    const view = {
      kind: "perspective",
      cameraPosition: [0, 0, 4],
      viewportHeight: 64,
      verticalFovRadians: Math.PI / 3,
      nearPlane: 0.1,
      frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1])
    };
    const encode = (work, fault = null, coverageReadback = false) => {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      // Repeated renderer index tests receipt identity across all these submissions.
      const frame = attachDiagnosticAttempt(command, runtime, 7);
      command.diagnostics.setGeometryProductPath(true);
      if (fault !== "absent") {
        hierarchy.encode(
          command.gpu_encoder,
          h,
          fault === "empty"
            ? { ...view, frustumPlanes: [[1, 0, 0, -100], ...view.frustumPlanes.slice(1)] }
            : view,
          { coneEnabled: false },
          command
        );
        command.diagnostics.geometryHierarchyProduced({
          traversalCapacity: 2,
          visibleClusterCapacity: 2,
          rounds: h.generated.encodedRoundCount,
          meshletCapacity: 2,
          product: true
        });
        if (fault === "invalid") {
          // Corrupt only the producer header at its consumer boundary. The real
          // Product prepare must reject the incomplete cut before reading records.
          command.writeBuffer(h.generated.visibleClusters, 0, new Uint32Array([refined ? 5 : 3]).buffer, 0, 4);
        }
        if (fault === "hierarchy-overflow") {
          command.writeBuffer(h.generated.visibleClusters, 12, new Uint32Array([1]).buffer, 0, 4);
        }
        candidate.encode(command, work);
        command.diagnostics.geometryWorkProduced(work.queue, true, "main", fault === "wide" ? 2 ** 32 : 2);
      }
      let cut;
      if (coverageReadback && fault !== "absent") {
        cut = device.createBuffer({
          size: work.queue.size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        command.gpu_encoder.copyBufferToBuffer(work.queue, 0, cut, 0, cut.size);
      }
      command.finish();
      command.diagnostics.end("submitted");
      return { command, frame, cut };
    };
    const states = [];
    for (const [name, work, fault] of [
      ["normal", full, null],
      ["overflow", small, null],
      ["empty-reset", small, "empty"],
      ["invalid-header", full, "invalid"],
      ["valid-reset", full, null],
      ["hierarchy-overflow", full, "hierarchy-overflow"],
      ["unproven-u32-bound", full, "wide"],
      ["absent-producer", full, "absent"]
    ]) {
      const { command, frame, cut } = encode(work, fault, true);
      // end was already published; wait only at the oracle boundary.
      await command.gpuDone;
      const deadline = performance.now() + 5000;
      while (runtime.snapshot(frame).finalization !== "complete" && performance.now() < deadline)
        await delay();
      const result = runtime.snapshot(frame);
      assert.equal(result.finalization, "complete");
      if (fault === "absent") {
        assert.equal(metric(result, "geometry.workProduced").status, "not-instrumented");
      } else if (fault === "wide") {
        assert.equal(metric(result, "geometry.meshletsSelected").status, "unavailable");
        assert.equal(metric(result, "geometry.productQueueBytes").status, "unavailable");
        available(result, "geometry.queueWritten", 2);
      } else {
        const invalid = fault === "invalid";
        const empty = fault === "empty";
        // Overflow in refinement recovers a complete root cut. The final queue
        // itself fits its admitted capacity and must still contain both instances.
        available(result, "geometry.queueOverflow", 0);
        available(result, "geometry.queueInvalid", invalid ? 1 : 0);
        available(result, "geometry.workProduced", empty || invalid ? 0 : 2);
        available(result, "geometry.productQueueBytes", empty || invalid ? 0 : 2 * GPU_MESHLET_RASTER_WORK_RECORD_STRIDE);
      }
      if (fault !== "absent") {
        const bytes = cut;
        await bytes.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(bytes.getMappedRange().slice(0));
        bytes.unmap();
        bytes.destroy();
        const count = fault === "empty" || fault === "invalid" ? 0 : 2;
        assert.equal(words[1], count, "the final queue must retain complete instance coverage");
        if (count)
          assert.deepEqual(
            [words[8], words[18]].sort(),
            [0, 1],
            "recovery cannot duplicate one instance or omit the other"
          );
        if (refined && name === "normal") {
          assert.equal(words[10] >>> 7, 1, "coarse zero-output must retain the fine cut");
          assert.equal(words[20] >>> 7, 1, "both instances retain their fine group");
        }
        assert.equal(
          words[7],
          name === "overflow" || fault === "hierarchy-overflow" ? 1 : 0,
          "quality-target recovery is explicit even when the final queue fits"
        );
      }
      states.push({
        name,
        attempt: frame.attemptSerial,
        outcome: result.outcome,
        samples: result.metrics.filter(
          (sample) => sample.metricId.startsWith("geometry.") && sample.metricId !== "geometry.publishedPages"
        )
      });
    }
    const saturated = [encode(full), encode(full), encode(full), encode(full)];
    const last = saturated.at(-1);
    assert.equal(metric(runtime.snapshot(last.frame), "geometry.queueWritten").status, "dropped");
    await last.command.gpuDone;
    runtime.stopCapture();
    const deadline = performance.now() + 10000;
    while (runtime.captureState === "draining" && performance.now() < deadline) await delay();
    const capture = runtime.captureDocument();
    assert.equal(capture.frames.length, states.length + saturated.length);
    assert.equal(capture.capture.state, "finalized");
    const saturatedDrops = graphics.instrumentation.readback.stats.dropped;
    assert.equal(saturatedDrops, 1);
    runtime.releaseCapture();
    runtime.setMode("off");
    return { states, saturatedDrops };
  } finally {
    candidate.destroy();
    hierarchy.destroy();
    multi.destroy();
    for (const value of buffers) value.destroy();
    graphics.destroy();
  }
}

export async function runDevToolsGeometryGpu(device) {
  // GPU work is serial; each case owns and retires its actual Renderer/device.
  return {
    cases: [await rendererCase(false), await rendererCase(true)],
    faults: await productFaultCases(device),
    refinedZeroCoarse: await productFaultCases(device, true)
  };
}
