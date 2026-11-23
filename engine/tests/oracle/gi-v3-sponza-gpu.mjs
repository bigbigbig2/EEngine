import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Scene, SceneLights } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { giClipmapOrigins } from "../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { createGiWorldSourceGeneration } from "../../.test-dist/render/gi/v3/GiWorldSource.js";
import { GiWorldResidency } from "../../.test-dist/render/gi/v3/GiWorldResidency.js";
import { GI_RESIDENCY_CONTROL as RC } from "../../.test-dist/shaders/gi_world_residency.js";
import { GiVoxelWorld } from "../../.test-dist/render/gi/v3/GiVoxelWorld.js";
import { GiWorldLighting } from "../../.test-dist/render/gi/v3/GiWorldLighting.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { giWorldTraceBatchWgsl } from "../../.test-dist/shaders/gi_trace.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { countGiEncoding } from "./reference/gi-v3-encoding.mjs";
import { readWords, syntheticVsm } from "./reference/gi-world-synthetic.mjs";

const width = 1920, height = 1080;
const mib = 1024 ** 2;
const eye = [-9, 1.5, 3.5];
const forward = { x: 8, y: 1.8, z: 3.5 };
const releasePath = "/.local/assets/sponza/release.json";
// Local complete cooked release manifest re-pinned for W4a (2026-11-20).
const releaseSha256 = "d3052a9f908a89c741c56aca0c05493578677bcddb49f222f055df3c762e9a14";

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null;
}

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export async function runGiV3SponzaGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enableVsm: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: false }
  });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("webgpu");
  assert.ok(context);
  const active = [], assetLeases = [], errors = [], resources = [], cleanup = [];
  const ledger = new ResourceAccounting();
  const originalPrepare = NativeSurface.prototype.prepareFrameNow;
  let source, instances, snapshot, material, materialLease, world, residency, lighting, lights, captured;
  let phase = "release-lock";
  const enter = (name) => {
    phase = name;
    console.info(`oracle-progress GI W4a Sponza ${name}`);
  };
  try {
    const manifest = await fetch(releasePath).then((response) => response.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", manifest));
    assert.equal(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""), releaseSha256);
    enter("load full scene");
    await renderer.initialize({ context });
    renderer.resize(width, height);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.devtools.setMode("off");
    const { device, graphics } = renderer;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    NativeSurface.prototype.prepareFrameNow = function (frame) {
      originalPrepare.call(this, frame);
      if (frame?.width === width && frame.height === height) captured = frame;
    };
    source = await loadAssetRelease(new URL(releasePath, location.href).href);
    for await (const cell of source.cells()) {
      await source.activateCell(cell, scene);
      active.push(cell.key);
    }
    await renderer.prepare(scene);
    const runtime = graphics.render_world.runtime(scene);
    assert.ok(runtime.materials.length > 0);
    const native = runtime.nativeMaterials;
    native.setGiEnabled(true);
    const products = renderer._publications.get(scene).products;
    enter("admit complete Product pages");
    for (const product of products) {
      const assets = Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, (_, i) => i);
      const signal = AbortSignal.timeout(120000);
      await renderer.serviceContentCapacityUntil(
        product.retainAssets(assets, signal, true).then((release) => assetLeases.push(release)),
        () => renderer.prepareContentCapacity(renderer.deviceEpoch, false, signal), signal
      );
    }
    camera.aspect = width / height;
    camera.fovDegrees = 60;
    camera.near = 0.05;
    camera.far = 300;
    camera.position.set(...eye);
    camera.lookAt(forward);
    camera.update();
    enter("stream the complete query cuts");
    const cuts = products.map((product) => geometryQueryCut(product.descriptor));
    const streaming = renderer._modelResidency.streaming;
    cuts.forEach((cut, i) => streaming.requestQueryCut(products[i], cut, performance.now(), camera));
    const deadline = performance.now() + 120000;
    for (let i = 0; ; i++) {
      const stop = renderer.frame_count + 1;
      while (renderer.frame_count < stop) {
        if (renderer.deviceLost || errors.length) throw new Error(`Native frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count < stop) await new Promise((resolve) => setTimeout(resolve, 8));
      }
      await device.queue.onSubmittedWorkDone();
      const pending = cuts.reduce((sum, cut, index) =>
        sum + cut.pages.filter((page) => !products[index].queryPageReady(page)).length, 0);
      if (i >= 7 && pending === 0) break;
      if (performance.now() > deadline) throw new Error(`${pending} Query pages remain unavailable`);
    }
    streaming.withdrawQueryConsumer(camera);
    assert.ok(captured?.virtualFeedback, "real Native VT feedback owner captured");
    const submit = async (encode) => {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      try {
        await encode(command);
        command.finish();
        await command.gpuDone;
        assert.equal(errors.length, 0, `WebGPU ${errors.length} errors. First: ${errors[0]}`);
      } catch (error) {
        if (!command.closed) command.abort(error);
        throw error;
      }
    };

    enter("GI source generation");
    const settings = giV3Settings({ maxWorldBytes: 512 * mib });
    const origins = giClipmapOrigins(eye, settings);
    await submit(async (command) => {
      instances = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, runtime.instanceHandle, ledger, command);
      instances.encode(command);
      materialLease = native.retainGi(command);
      const plan = planWorldRayMaterials(materialLease.materials);
      material = device.createBuffer({ size: plan.directory.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(material, 0, plan.directory);
      const leases = products.map((product, i) => product.retainQueryGeometry(command, undefined, cuts[i]));
      snapshot = createGiWorldSourceGeneration({ device, generation: 1, source: instances, leases, levels: settings.levels,
        materialDirectory: material, materialRevision: materialLease.revision, materialLease,
        maximumBytes: 384 * mib, accounting: ledger });
      snapshot.observeUse(command);
    });

    enter("world store cold build");
    world = await GiVoxelWorld.create(device, settings, ledger);
    residency = await GiWorldResidency.create(device, settings, ledger);
    await world.prepareBinding(snapshot, residency, materialLease.materials, captured.virtualFeedback);
    let serial = 0;
    // One frame of the world update: residency scroll + one bounded batch, then
    // the store's slot release, cold build and lookup (exactly what a frame encodes).
    const update = (command) => {
      residency.encode(command, snapshot, { origins, dirty: 0, scroll: true, batch: true, serial: ++serial });
      world.encodeUpdate(command, snapshot, { build: true, feedback: captured.virtualFeedback });
    };
    const buildStart = performance.now();
    let batches = 0;
    let residencyControl;
    // Per batch wall time (submit to GPU done) of the residency passes and of the store
    // update, submitted separately: the GPU cost a walking frame pays per batch.
    const batchMs = { residency: [], store: [] };
    for (;;) {
      let started = performance.now();
      await submit(async (command) => residency.encode(command, snapshot, { origins, dirty: 0, scroll: true, batch: true, serial: ++serial }));
      batchMs.residency.push(performance.now() - started);
      started = performance.now();
      await submit(async (command) => world.encodeUpdate(command, snapshot, { build: true, feedback: captured.virtualFeedback }));
      batchMs.store.push(performance.now() - started);
      batches++;
      residencyControl = await readWords(device, residency.control, 0, RC.headerWords * 4);
      // Nothing selectable left (built, empty, or waiting for a source change).
      // Drained: nothing selectable and no batch still built over frames.
      if (residencyControl[RC.batchCount] === 0 && residencyControl[RC.buildBusy] === 0) break;
      if (batches % 20 === 0) {
        console.info(`oracle-progress GI V4 Sponza build batch ${batches}, pending ${residencyControl[RC.pendingTotal]}`);
      }
      assert.ok(batches < 800, "cold build drains");
    }
    const buildMs = performance.now() - buildStart;
    // One more frame to count a stable world update's passes (scroll, batch, lookup).
    const buildBatch = {};
    {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const encoder = command.gpu_encoder, begin = encoder.beginComputePass;
      let passes = 0;
      encoder.beginComputePass = function (...args) { passes++; return begin.apply(this, args); };
      try {
        update(command);
      } finally {
        encoder.beginComputePass = begin;
      }
      command.finish();
      await command.gpuDone;
      buildBatch.passes = passes;
    }
    const rows = await readWords(device, residency.rows);
    const rowStates = [0, 0, 0];
    let sourceReferences = 0;
    for (let ring = 0; ring < residency.ringCount; ring++) {
      rowStates[rows[ring * 8 + 3]]++;
      if (rows[ring * 8 + 3] === 2) sourceReferences += rows[ring * 8 + 1];
    }
    const store = await readWords(device, world.control, 0, STORE.controlHeaderWords * 4);
    const brickWords = await readWords(device, world.bricks);
    let builtSlots = 0, emptyBuilt = 0, rejectedSlots = 0, invalidSlots = 0;
    const perLevel = Array.from({ length: settings.levels }, () => ({ bricks: 0, voxels: 0 }));
    for (let slot = 0; slot < settings.brickCapacity; slot++) {
      const at = world.capacity.slotWordBase + slot * STORE.slotWords;
      const state = brickWords[at + STORE.slot.state];
      const count = brickWords[at + STORE.slot.count];
      if (state === STORE.slotState.built) {
        builtSlots++;
        if (count === 0) emptyBuilt++;
        const level = brickWords[at + 3];
        if (level < settings.levels) {
          perLevel[level].bricks++;
          perLevel[level].voxels += count;
        }
      } else if (state === STORE.slotState.rejected) rejectedSlots++;
      else if (count !== 0) invalidSlots++;
    }
    const lookupStatus = [0, 0, 0, 0];
    for (let ring = 0; ring < world.capacity.ringCount; ring++) {
      lookupStatus[brickWords[world.capacity.lookupWordBase + ring * 4 + 3] & 3]++;
    }
    const liveVoxels = store[STORE.control.liveVoxels];
    const occupancy = {
      liveVoxels,
      sourceReferences,
      builtBricks: store[STORE.control.builtBricks],
      builtSlots, emptyBuilt, rejectedSlots, invalidSlots,
      freeChunks: store[STORE.control.freeChunks],
      perLevel,
      lookup: { outside: lookupStatus[0], empty: lookupStatus[1], surface: lookupStatus[2], pending: lookupStatus[3] },
      rowStates
    };
    assert.equal(rejectedSlots, 0, "capacity admits the complete Sponza world");
    // Bytes of the performance-profile world sized to the measured occupancy.
    const voxelBytes = world.capacity.voxelWords * 4;
    const chunkVoxels = (settings.voxelCapacity / 64 - occupancy.freeChunks) * 64;
    const memory = {
      allocatedWorldBytes: world.capacity.worldBytes,
      allocatedParts: world.capacity.parts,
      bricksBytes: world.capacity.bricksBytes,
      voxelBytesPerRecord: voxelBytes,
      liveVoxelBytes: liveVoxels * voxelBytes,
      chunkedVoxelBytes: chunkVoxels * voxelBytes,
      fittedWorldBytes: world.capacity.worldBytes - world.capacity.voxelsBytes + Math.ceil(chunkVoxels / 0.9 / 64) * 64 * voxelBytes,
      sourceDirectoryBytes: snapshot.byteLength + residency.byteLength,
      ledgerBytes: ledger.snapshot().totalBytes
    };

    enter("world lighting");
    lights = new GPULightCollection(graphics, new SceneLights());
    await submit((command) => lights.build(command));
    const environment = device.createTexture({ size: [1, 1], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    resources.push(environment);
    device.queue.writeTexture({ texture: environment }, new Uint16Array([0x3800, 0x3800, 0x3800, 0x3c00]), { bytesPerRow: 8 }, [1, 1]);
    const vsm = await syntheticVsm(device, 0);
    resources.push(vsm.atlasTexture);
    cleanup.push(vsm.destroy);
    const sun = Math.hypot(0.3, 0.9, 0.3);
    lighting = await GiWorldLighting.create({ world, accounting: ledger, lighting: {
      lightEpoch: 1, environmentEpoch: 1, lights, environment: environment.createView(),
      sunDirection: [0.3 / sun, 0.9 / sun, 0.3 / sun], sunIrradiance: [8, 8, 8],
      retain: () => ({ valid: true, release() {} })
    } });
    const querySet = device.createQuerySet({ type: "timestamp", count: 8 * 96 });
    const resolve = device.createBuffer({ size: 8 * 96 * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    resources.push(querySet, resolve);
    // Every valid compact voxel record of the built world (for the visible bucket).
    const valid = [];
    for (let slot = 0; slot < settings.brickCapacity; slot++) {
      const at = world.capacity.slotWordBase + slot * STORE.slotWords;
      if (brickWords[at + STORE.slot.state] !== STORE.slotState.built) continue;
      const count = brickWords[at + STORE.slot.count];
      for (let rank = 0; rank < count; rank++) {
        valid.push(brickWords[at + STORE.slot.chunks + Math.floor(rank / 64)] * 64 + (rank % 64));
      }
    }
    assert.equal(valid.length, liveVoxels, "chunk lists address every live voxel");
    const updates = world.capacity.profile.updatesPerFrame;
    const visibleBase = world.capacity.visibleQueueWordBase;
    const visibleCapacity = settings.visibleQueueCapacity;
    let visibleTail = 0;
    let cursor = 0;
    let encodeCounts;
    const encodeMs = [];
    // Phase A (cold bucket) until every new voxel is initialized, then phase B:
    // the visible bucket is fed U valid voxels per frame (screen-read emulation),
    // so every scheduled lane carries real work. Frames are submitted back to
    // back; timestamps are read once at the end.
    const frameCount = 96;
    const phase = [];
    for (let frame = 1; frame <= frameCount; frame++) {
      const cold = frame <= Math.ceil(liveVoxels / updates);
      if (!cold) {
        const entries = new Uint32Array(updates);
        for (let i = 0; i < updates; i++) entries[i] = valid[(cursor + i) % valid.length];
        cursor += updates;
        const first = visibleTail % visibleCapacity;
        const head = Math.min(updates, visibleCapacity - first);
        device.queue.writeBuffer(world.control, (visibleBase + first) * 4, entries, 0, head);
        if (head < updates) device.queue.writeBuffer(world.control, visibleBase * 4, entries, head, updates - head);
        visibleTail += updates;
        device.queue.writeBuffer(world.control, STORE.control.visibleTail * 4, new Uint32Array([visibleTail]));
      }
      phase.push(cold ? "cold" : "visible");
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const start = performance.now();
      const encode = () => lighting.encode(command, { serial: frame, shadow: vsm.source,
        timing: { querySet, first: (frame - 1) * 8 } });
      if (frame === 1) encodeCounts = countGiEncoding(command, encode);
      else encode();
      encodeMs.push(performance.now() - start);
      command.finish();
      if (frame % 8 === 0) await command.gpuDone;
    }
    await device.queue.onSubmittedWorkDone();
    {
      const encoder = device.createCommandEncoder();
      encoder.resolveQuerySet(querySet, 0, 8 * frameCount, resolve, 0);
      device.queue.submit([encoder.finish()]);
    }
    const stamps = new BigUint64Array((await readWords(device, resolve, 0, 8 * frameCount * 8)).buffer);
    const frames = [];
    for (let i = 0; i < frameCount; i++) {
      const pass = [0, 1, 2, 3].map((p) => Number(stamps[i * 8 + p * 2 + 1] - stamps[i * 8 + p * 2]) / 1e6);
      frames.push({ frame: i + 1, phase: phase[i], schedule: pass[0], direct: pass[1], gather: pass[2], publish: pass[3],
        total: Number(stamps[i * 8 + 7] - stamps[i * 8]) / 1e6, encodeMs: encodeMs[i] });
    }
    const lightControl = await readWords(device, world.control, 0, STORE.controlHeaderWords * 4);
    // Full-load frames only: every one of the U lanes schedules a valid voxel.
    const steady = frames.filter((f) => f.phase === "visible").slice(4);
    const stat = (key) => ({ p50: percentile(steady.map((f) => f[key]), 0.5), p95: percentile(steady.map((f) => f[key]), 0.95),
      max: Math.max(...steady.map((f) => f[key])) });
    const timing = { frames: steady.length, schedule: stat("schedule"), direct: stat("direct"), gather: stat("gather"),
      publish: stat("publish"), total: stat("total"), encodeMs: stat("encodeMs"),
      coldFrames: frames.filter((f) => f.phase === "cold").slice(0, 3) };
    const samples = {
      initialized: lightControl[STORE.control.initialized],
      updated: lightControl[STORE.control.updated],
      hits: lightControl[STORE.control.hitSamples],
      misses: lightControl[STORE.control.missSamples],
      exhausted: lightControl[STORE.control.exhaustedSamples],
      faults: lightControl[STORE.control.faultUpdates],
      coldRemaining: lightControl[STORE.control.coldTail] - lightControl[STORE.control.coldHead]
    };
    assert.equal(encodeCounts.passes, 4, "four world lighting passes");
    assert.equal(encodeCounts.direct + encodeCounts.indirect, 4, "four world lighting dispatches");
    assert.equal(samples.faults, 0, "no rejected world updates");

    enter("trace throughput");
    const module = device.createShaderModule({ code: giWorldTraceBatchWgsl() });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "gi_trace_batch" } });
    const random = lcg(0x51);
    const rayCount = 262144;
    const rays = new ArrayBuffer(rayCount * 32);
    const f = new Float32Array(rays), u = new Uint32Array(rays);
    for (let i = 0; i < rayCount; i++) {
      const z = random() * 2 - 1, phi = random() * 2 * Math.PI, r = Math.sqrt(1 - z * z);
      f.set([eye[0] + (random() * 2 - 1) * 8, 0.5 + random() * 6, eye[2] + (random() * 2 - 1) * 3, 60,
        r * Math.cos(phi), r * Math.sin(phi), z], i * 8);
      u[i * 8 + 7] = i;
    }
    const input = device.createBuffer({ size: rays.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = device.createBuffer({ size: rayCount * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    resources.push(input, output);
    device.queue.writeBuffer(input, 0, rays);
    const traceRuns = [];
    {
      const worldGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: world.params } },
        { binding: 1, resource: { buffer: world.bricks } },
        { binding: 2, resource: { buffer: world.voxels } }
      ] });
      const batchGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } }
      ] });
      // Eight back-to-back single-pass dispatches keep the GPU at its working clock.
      const encoder = device.createCommandEncoder();
      for (let run = 0; run < 8; run++) {
        const pass = encoder.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: run * 2,
          endOfPassWriteIndex: run * 2 + 1 } });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, worldGroup);
        pass.setBindGroup(1, batchGroup);
        pass.dispatchWorkgroups(rayCount / 64);
        pass.end();
      }
      encoder.resolveQuerySet(querySet, 0, 16, resolve, 0);
      device.queue.submit([encoder.finish()]);
      const stamps = new BigUint64Array((await readWords(device, resolve, 0, 128)).buffer);
      for (let run = 0; run < 8; run++) traceRuns.push(Number(stamps[run * 2 + 1] - stamps[run * 2]) / 1e6);
    }
    const traced = await readWords(device, output);
    const status = [0, 0, 0];
    let steps = 0, budget = 0;
    for (let i = 0; i < rayCount; i++) {
      status[traced[i * 4] & 255]++;
      steps += traced[i * 4 + 3];
      if ((traced[i * 4] & 255) === STORE.traceStatus.exhausted) budget++;
    }
    const traceMs = percentile(traceRuns.slice(2), 0.5);
    const trace = { rays: rayCount, gpuMsRuns: traceRuns, raysPerMs: rayCount / traceMs,
      hit: status[1], miss: status[0], exhausted: status[2], stepBudgetExhausted: budget, meanSteps: steps / rayCount };
    return {
      scope: "W4a isolated GI world (scheme S, performance profile) on the complete Sponza release; VSM is a synthetic all-resident lit product",
      adapter: renderer.adapter_info,
      release: releaseSha256,
      products: products.length,
      instances: instances.count,
      materials: runtime.materials.length,
      logicalBricks: residency.ringCount,
      build: { batches, wallMs: buildMs, passesPerBatch: buildBatch.passes,
        batchMs: Object.fromEntries(Object.entries(batchMs).map(([key, values]) => {
          const sorted = [...values].sort((a, b) => a - b);
          return [key, { p50: +sorted[Math.floor(sorted.length / 2)].toFixed(2), p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(2),
            max: +sorted.at(-1).toFixed(2) }];
        })) },
      occupancy,
      memory,
      lighting: { timing, samples, encoding: encodeCounts, frames: frames.length,
        gatherRaysPerFrame: world.capacity.profile.updatesPerFrame * world.capacity.profile.gatherRays,
        gatherRaysPerMs: (world.capacity.profile.updatesPerFrame * world.capacity.profile.gatherRays) / timing.gather.p50 },
      trace,
      ledgerBytes: ledger.snapshot().totalBytes
    };
  } catch (error) {
    console.error(`GI W4a Sponza failed during ${phase}`, String(error?.stack ?? error));
    throw new Error(`${phase}: ${error.message}`, { cause: error });
  } finally {
    NativeSurface.prototype.prepareFrameNow = originalPrepare;
    await lighting?.retire();
    await world?.retire();
    await residency?.retire();
    if (snapshot) await snapshot.retire();
    else materialLease?.release();
    instances?.destroy();
    material?.destroy();
    lights?.destroy();
    for (const resource of resources) resource.destroy();
    for (const release of cleanup) release();
    for (const release of assetLeases) release();
    for (const key of active) source?.deactivateCell(key);
    // Teardown failures (known Sponza release-fence issue) must not mask the result.
    try {
      await renderer.releaseScene(scene);
      await source?.close();
      renderer.destroy();
    } catch (error) {
      console.warn("GI W4a Sponza teardown", String(error?.stack ?? error));
    }
  }
}
