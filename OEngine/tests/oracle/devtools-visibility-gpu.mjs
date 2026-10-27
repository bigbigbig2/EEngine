import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry, buildBoxSourceGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { cookGeometryAssetPackage } from "../../.test-dist/geometry/GeometryCooker.js";
import { createGeometryCookRecipe } from "../../.test-dist/assets/GeometryCookRecipe.js";
import { createPackedSceneSourceFromScene } from "../../.test-dist/gpu/GpuSceneAdapter.js";
import { StandardShadeMaterial } from "../../.test-dist/material/StandardShadeMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  buildVirtualGeometrySceneSourceV1,
  mergeVirtualGeometryProductSceneSourcesV1
} from "../../.test-dist/assets/geometry-product/VirtualGeometrySceneSourceV1.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { ShadeGPUCommandContext } from "../../.test-dist/framegraph/ShadeGPUCommandContext.js";
import { VisibilityCounterPass } from "../../.test-dist/render/passes/VisibilityCounterPass.js";
import {
  prepareRendererProfile,
  readDevToolsFrames,
  parseCaptureJson,
  nativeScopeSummary
} from "../../.test-dist/devtools/index.js";
import {
  prepareCommandDiagnostics,
  attachDiagnosticAttempt,
  settleDiagnosticAttempt
} from "./diagnostic-fixture.mjs";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";
import { GeometryPageStreamingRuntimeV1 } from "../../.test-dist/gpu/GeometryPageStreamingRuntime.js";

const delay = () => new Promise((resolve) => setTimeout(resolve, 5));
const ids = ["visibility.validKeyPixels", "visibility.emptyPixels", "visibility.invalidKeyPixels"];
const samples = (frame) =>
  ids.map((id) => {
    const sample = frame.metrics.find((value) => value.metricId === id);
    assert.ok(sample, `Missing ${id}`);
    return sample;
  });
function expectCounts(frame, counts) {
  samples(frame).forEach((sample, index) => {
    assert.equal(sample.status, "available", `${sample.metricId}: ${sample.reason}`);
    assert.equal(sample.value, counts[index], sample.metricId);
    assert.equal(sample.source.key.attemptSerial, frame.key.attemptSerial);
  });
}
function countKeys(words) {
  // Independent scalar oracle: shape validity only, deliberately no work-table lookup.
  const counts = [0, 0, 0];
  for (const word of words) {
    if (word === 0xffffffff) counts[1]++;
    else if (word === 0xfffffffe || word >>> 24 > 127) counts[2]++;
    else counts[0]++;
  }
  return counts;
}
function startCapture(runtime, frames, every = 1) {
  const capacity = runtime.capacities;
  runtime.startCapture({
    profileId: prepareRendererProfile(runtime, {
      mode: "capture",
      visibilityCounters: true,
      timestampEveryAttempts: 1,
      counterEveryAttempts: every
    }),
    limits: {
      maxFrames: frames,
      maxBytes: capacity.budgetBytes,
      maxSpansPerFrame: capacity.spansPerFrame,
      maxMetricSamplesPerFrame: capacity.metricsPerFrame,
      maxJobs: capacity.maxJobs,
      maxTopologyVersions: capacity.maxTopologies,
      prepareTimeoutMs: 30000,
      warmupTimeoutMs: 30000,
      maxRecordDurationMs: 30000,
      drainTimeoutMs: 10000
    }
  });
  runtime.capturePrepared();
}
async function finishCapture(runtime, expected = "finalized") {
  const deadline = performance.now() + 10000;
  while (runtime.captureState === "draining" && performance.now() < deadline) await delay();
  assert.equal(runtime.captureState, expected);
  const queried = readDevToolsFrames(runtime);
  const capture = runtime.captureDocument();
  for (const frame of capture.frames) {
    assert.equal(
      JSON.stringify(queried.find((value) => value.key.attemptSerial === frame.key.attemptSerial)),
      JSON.stringify(frame),
      "Query/Capture wire mismatch"
    );
  }
  const restored = parseCaptureJson(JSON.stringify(capture), {
    maxBytes: runtime.capacities.budgetBytes,
    maxFrames: runtime.capacities.frameSlots,
    maxMetrics: runtime.catalog.metrics.length,
    maxScopes: runtime.catalog.scopes.length,
    maxFrameSamples: runtime.capacities.metricsPerFrame + runtime.capacities.spansPerFrame,
    maxAuxiliaryRecords: 32,
    maxDirectoryVersions: 128
  });
  assert.equal(JSON.stringify(restored.frames), JSON.stringify(capture.frames));
  runtime.releaseCapture();
  return capture;
}

async function reducerCases(device) {
  const graphics = new GraphicsContext(device);
  const runtime = prepareCommandDiagnostics(graphics);
  const owner = new VisibilityCounterPass();
  const textures = [];
  try {
    await owner.preparePipelines(graphics);
    startCapture(runtime, 5);
    const cases = [
      { width: 13, height: 11, pattern: [0xffffffff, 0xfffffffe, 0, 0x7f000000, 0x80000000, 0x7fffffff, 1] },
      { width: 1, height: 1, pattern: [0xffffffff] },
      { width: 9, height: 17, pattern: [0xfffffffe, 0x80000000] },
      { width: 7, height: 3, pattern: [0, 0x7fffffff] }
    ];
    const results = [];
    for (const input of cases) {
      const words = Uint32Array.from(
        { length: input.width * input.height },
        (_, index) => input.pattern[index % input.pattern.length]
      );
      const texture = device.createTexture({
        size: [input.width, input.height],
        format: "r32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      textures.push(texture);
      device.queue.writeTexture({ texture }, words, { bytesPerRow: input.width * 4 }, [
        input.width,
        input.height
      ]);
      const graph = new FrameGraph("Visibility scalar oracle");
      graph.diagnosticLayoutKey = "visibility-key-shape-v2";
      const image = graph.import_resource("keys", { kind: "imported" }, texture);
      const counters = graph.import_resource(
        "counter sample",
        { kind: "imported" },
        graphics.instrumentation.counterBuffer
      );
      graph.withStage(
        "visibility",
        "VisibilityCounterPass",
        () => owner.addToGraph(graph, input, { visibility: image, counters }),
        "instrumentation"
      );
      const command = ShadeGPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const frame = attachDiagnosticAttempt(command, runtime, 7);
      command.encodeGraph(graph);
      command.finish();
      const snapshot = await settleDiagnosticAttempt(command, runtime, frame);
      const expected = countKeys(words);
      expectCounts(snapshot, expected);
      if (!device.features.has("timestamp-query")) {
        assert.ok(snapshot.timings.some((value) => value.scopeId === 225 && value.status === "unavailable"));
      }
      assert.equal(
        expected.reduce((sum, value) => sum + value),
        words.length
      );
      assert.equal(runtime.topology(snapshot.context.topologyId).passes[0].role, "instrumentation");
      results.push({
        width: input.width,
        height: input.height,
        counts: expected,
        attempt: frame.attemptSerial
      });
    }
    // An admitted attempt with no Visibility product is never an available zero.
    const absent = ShadeGPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const frame = attachDiagnosticAttempt(absent, runtime, 7);
    absent.finish();
    const missing = await settleDiagnosticAttempt(absent, runtime, frame);
    assert.ok(samples(missing).every((value) => value.status === "not-applicable" && value.value === null));
    await finishCapture(runtime);
    runtime.setMode("off");
    await device.queue.onSubmittedWorkDone();
    await delay();
    assert.equal(graphics.resource_accounting.snapshot().categories.profiler?.bytes ?? 0, 0);
    return results;
  } finally {
    for (const texture of textures) texture.destroy();
    graphics.destroy();
  }
}

async function rendererCase(product) {
  let renderer = new Renderer({
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1
  });
  const original = renderer;
  const canvas = new OffscreenCanvas(13, 11);
  const errors = [],
    reads = [];
  let multi;
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(13, 11);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    let device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const scene = new Scene(),
      camera = new PerspectiveCamera(),
      material = new StandardShadeMaterial();
    renderer.devtools.setMode("live");
    material.is_unlit = true;
    camera.aspect = 13 / 11;
    camera.transform.position.set(0, 0, 4);
    camera.transform.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    if (product) {
      multi = new GeometryProductMultiRuntimeV1(device, { slotCapacity: 1 });
      const { descriptor, page } = triangleProductFixture();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).subarray(0, 16);
      descriptor.pageRecords.set(hash);
      const shard = await multi.load({
        descriptor,
        async readPage(pageId) {
          return {
            productId: descriptor.productId,
            revision: 0,
            pageId,
            decodedHash128: hash,
            decodedPageHash128: hash,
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
            hasNormal: false,
            hasTangent: false
          }
        ],
        [
          {
            assetIndex: 0,
            materialIndex: 0,
            flags: GPU_INSTANCE_FLAGS.DoubleSided,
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
      const streaming = new GeometryPageStreamingRuntimeV1(device, shard.residency);
      await renderer.uploadVirtualGeometryScene(scene, source, shard.residency, streaming, undefined, {
        bindings: multi.bindings(),
        assetCount: source.assetCount,
        multiRuntime: multi
      });
    } else {
      const geometry = new BoxGeometry(1, 1, 1);
      scene.add(Mesh.from(geometry, material));
      const cooked = await cookGeometryAssetPackage(
        buildBoxSourceGeometry(1, 1, 1),
        createGeometryCookRecipe()
      );
      const mapped = createPackedSceneSourceFromScene(scene, [{ geometry, asset: cooked.asset }]);
      await renderer.uploadPackedScene(scene, mapped.source);
    }
    const tick = async (world = scene) => {
      const before = renderer.frame_count,
        deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        renderer.render(camera, world);
        await renderer.device.queue.onSubmittedWorkDone();
        await delay();
        if (renderer.frame_count > before) return;
      }
      throw new Error(
        "Visibility Renderer preparation timeout: " + JSON.stringify(renderer.pipelinePreparationEvidence())
      );
    };
    await tick();
    const runtime = renderer.devtools;
    assert.ok(
      runtime.jobRecords().some((job) => job.kind === "pipeline-compile" && job.state === "succeeded")
    );
    assert.ok(
      runtime
        .jobRecords()
        .some((job) => job.kind === "first-scene-submit-complete" && job.state === "succeeded")
    );
    const checkpointSerial = gpuQueueFacts(device.queue).serial;
    assert.ok(renderer.observeDevToolsResources() !== null);
    assert.equal(gpuQueueFacts(device.queue).serial, checkpointSerial);
    assert.ok(
      runtime
        .observationRecords()
        .some(
          (row) =>
            row.kind === "resources" &&
            !row.complete &&
            row.metrics.some(
              (sample) => sample.metricId === "resources.driverBytes" && sample.status === "unknown"
            )
        )
    );
    runtime.selectProfile(prepareRendererProfile(runtime, { mode: "live", timestampEveryAttempts: 1 }));
    runtime.setMode("live");
    await tick();
    const live = readDevToolsFrames(runtime).at(-1);
    assert.ok(
      !runtime
        .topology(live.context.topologyId)
        .passes.some((value) => value.owner === "VisibilityCounterPass")
    );
    assert.ok(!live.timings.some((value) => value.scopeId === 225));
    let observe = true,
      skipReducer = false;
    const reductions = [];
    const counter = renderer._visibilityCounter,
      add = counter.addToGraph.bind(counter);
    counter.addToGraph = (graph, size, input) => {
      const output = skipReducer ? input.counters : add(graph, size, input);
      graph.withStage(
        "visibility",
        "Oracle",
        () => {
          const builder = graph.add("Oracle/final VisibilityKey copy", {}, (_data, resources, context) => {
            if (!observe) return;
            const command = context.encoder;
            const resource = resources.get(input.visibility);
            const texture = resource.isGPUTextureContext ? resource.gpu_texture : resource;
            const pitch = Math.ceil((size.width * 4) / 256) * 256;
            const buffer = device.createBuffer({
              size: pitch * size.height,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
            });
            reads.push(buffer);
            command.gpu_encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: pitch }, [
              size.width,
              size.height
            ]);
            reductions.push({
              buffer,
              pitch,
              width: size.width,
              height: size.height,
              attempt: command.diagnostics.frame.attemptSerial
            });
          });
          builder.read(input.visibility);
          builder.make_side_effect();
        },
        "instrumentation"
      );
      return output;
    };
    startCapture(runtime, 4, 2);
    await tick();
    await tick();
    renderer.resize(17, 9);
    camera.aspect = 17 / 9;
    camera.update();
    await tick();
    await tick();
    const capture = await finishCapture(runtime);
    if (product) {
      assert.ok(
        capture.observations.some(
          (row) =>
            row.provenance?.owner === "GeometryPageStreamingRuntime" &&
            row.sourceFrame === null &&
            row.metrics.some((sample) => sample.metricId === "geometry.streaming.pending")
        )
      );
      assert.ok(capture.jobs.some((job) => job.kind === "feedback-consume" && job.state === "succeeded"));
    }
    assert.equal(capture.frames[0].context.topologyId, capture.frames[1].context.topologyId);
    assert.equal(capture.frames[2].context.topologyId, capture.frames[3].context.topologyId);
    assert.notEqual(capture.frames[0].context.topologyId, capture.frames[2].context.topologyId);
    let sampled = 0;
    for (const read of reductions) {
      await read.buffer.mapAsync(GPUMapMode.READ);
      const data = new Uint32Array(read.buffer.getMappedRange().slice(0));
      read.buffer.unmap();
      const keys = [];
      for (let y = 0; y < read.height; y++)
        for (let x = 0; x < read.width; x++) keys.push(data[(y * read.pitch) / 4 + x]);
      const frame = capture.frames.find((value) => value.key.attemptSerial === read.attempt);
      const topology = capture.catalogs.topologies.find((value) => value.id === frame.context.topologyId);
      assert.ok(
        topology.passes.some(
          (value) => value.owner === "VisibilityCounterPass" && value.role === "instrumentation"
        )
      );
      if (samples(frame)[0].status === "available") {
        expectCounts(frame, countKeys(keys));
        assert.ok(samples(frame)[0].value > 0, "The actual geometry never produced covered pixels");
        assert.ok(frame.timings.some((value) => value.scopeId === 225));
        sampled++;
      } else {
        assert.ok(samples(frame).every((value) => value.status === "not-sampled" && value.value === null));
        assert.ok(!frame.timings.some((value) => value.scopeId === 225));
      }
      const sum = nativeScopeSummary(runtime, frame);
      assert.equal(runtime.catalog.scope(225).role, "instrumentation");
      assert.equal(sum.complete, device.features.has("timestamp-query"));
    }
    assert.equal(sampled, 2);
    reductions.length = 0;
    startCapture(runtime, 1);
    await tick(new Scene());
    const empty = await finishCapture(runtime);
    assert.ok(
      samples(empty.frames[0]).every((value) => value.status === "not-applicable" && value.value === null)
    );

    // Stop globally during an admitted attempt: its frozen Capture graph must still encode the selected reducer.
    startCapture(runtime, 1);
    const visibility = renderer._visibilityFeature,
      prepare = visibility.prepare.bind(visibility);
    let stop = true;
    visibility.prepare = (...args) => {
      const prepared = prepare(...args);
      if (stop) {
        stop = false;
        runtime.setMode("off");
      }
      return prepared;
    };
    await tick();
    const frozen = await finishCapture(runtime, "partial");
    assert.ok(samples(frozen.frames[0]).every((value) => value.status === "available"));
    assert.ok(
      runtime
        .topology(frozen.frames[0].context.topologyId)
        ?.passes.some((value) => value.owner === "VisibilityCounterPass") ??
        frozen.catalogs.topologies.some(
          (value) =>
            value.id === frozen.frames[0].context.topologyId &&
            value.passes.some((pass) => pass.owner === "VisibilityCounterPass")
        )
    );
    observe = false;
    await delay();
    assert.equal(renderer.graphics.resource_accounting.snapshot().categories.profiler?.bytes ?? 0, 0);
    const serial = gpuQueueFacts(device.queue).serial;
    await tick();
    assert.equal(gpuQueueFacts(device.queue).serial, serial + 1);
    runtime.selectProfile(prepareRendererProfile(runtime, { mode: "live", timestampEveryAttempts: 1 }));
    runtime.setMode("live");
    await tick();
    const resumed = readDevToolsFrames(runtime).at(-1);
    assert.ok(
      !runtime
        .topology(resumed.context.topologyId)
        .passes.some((value) => value.owner === "VisibilityCounterPass")
    );
    assert.ok(!resumed.timings.some((value) => value.scopeId === 225));

    // Deliberately omit the real producer on a fresh topology; supported must not become available 0.
    renderer.resize(19, 15);
    camera.aspect = 19 / 15;
    camera.update();
    skipReducer = true;
    startCapture(runtime, 1);
    await tick();
    skipReducer = false;
    const missing = await finishCapture(runtime);
    assert.ok(
      samples(missing.frames[0]).every((value) => value.status === "not-instrumented" && value.value === null)
    );

    let recovered = false;
    if (!product) {
      // Keep recording until loss; map rejection may settle a one-frame range before device.lost runs.
      renderer.resize(21, 15);
      startCapture(runtime, 2);
      renderer.onFrameFinished.addOne(() => device.destroy());
      const deadline = performance.now() + 30000;
      while (!renderer.deviceLost && performance.now() < deadline) {
        renderer.render(camera, scene);
        await delay();
      }
      await device.lost;
      const lost = await finishCapture(runtime, "partial");
      assert.ok(
        samples(lost.frames[0]).every((value) => value.status === "unavailable" && value.value === null)
      );
      const oldSession = runtime.sessionId;
      renderer = await renderer.recoverAfterDeviceLoss();
      device = renderer.device;
      device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
      assert.notEqual(renderer.devtools.sessionId, oldSession);
      assert.equal(renderer.devtools.snapshot(capture.frames[0].key), null);
      await tick();
      startCapture(renderer.devtools, 1);
      await tick();
      const fresh = await finishCapture(renderer.devtools);
      assert.ok(samples(fresh.frames[0]).every((value) => value.status === "available"));
      recovered = true;
    }
    assert.deepEqual(errors, []);
    return {
      path: product ? "Product/native + current-HZB recovery" : "ordinary/native",
      sampled,
      resize: true,
      frozenProfile: true,
      missingProducer: true,
      recovered,
      errors
    };
  } finally {
    for (const buffer of reads) buffer.destroy();
    renderer.destroy();
    if (renderer !== original) original.destroy();
    multi?.destroy();
  }
}

export async function runDevToolsVisibilityGpu(device) {
  return {
    scalar: await reducerCases(device),
    renderers: [await rendererCase(false), await rendererCase(true)]
  };
}
