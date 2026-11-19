import assert from "node:assert/strict";
import { mat4 } from "/__gpu-oracle/vendor/gl-matrix/esm/index.js";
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
import { GiWorldDemand } from "../../.test-dist/render/gi/v3/GiWorldDemand.js";
import { GI_V3_DEFAULTS } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { GiBrickPoolSnapshot } from "../../.test-dist/render/gi/v3/GiBrickPool.js";
import { GiVoxelStore } from "../../.test-dist/render/gi/v3/GiVoxelStore.js";
import { GiHybridQuery } from "../../.test-dist/render/gi/v3/GiHybridQuery.js";
import { GiRadianceSolver } from "../../.test-dist/render/gi/v3/GiRadianceSolver.js";
import { GiScreenGuide } from "../../.test-dist/render/gi/v3/GiScreenGuide.js";
import { GiView } from "../../.test-dist/render/gi/v3/GiView.js";
import { GI_SCREEN_ABI } from "../../.test-dist/render/gi/v3/GiScreenAbi.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { countGiEncoding } from "./reference/gi-v3-encoding.mjs";

const width = 1920, height = 1080, pixels = width * height;
const mib = 1024 ** 2;
const eye = [-9, 1.5, 3.5];
const forward = { x: 8, y: 1.8, z: 3.5 };
const away = { x: -18, y: 1.8, z: 3.5 };
const releasePath = "/.local/assets/sponza/release.json";
const releaseSha256 = "fac44df258245f8c5d0928115c458348f5124249e315ab90fd72fee7fd9be182";

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
}

// Readbacks belong to the oracle, after all measured work. They never select
// the next runtime receiver or radiance chunk.
async function words(device, buffer, offset = 0, size = buffer.size) {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const copy = device.createCommandEncoder();
    copy.copyBufferToBuffer(buffer, offset, staging, 0, size);
    device.queue.submit([copy.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    return new Uint32Array(staging.getMappedRange()).slice();
  } finally {
    staging.destroy();
  }
}

async function countImage(device, view, capture, firstNeed, frameNumber) {
  const count = (await words(device, view.receiverQueue, 0, GI_SCREEN_ABI.receiverHeaderBytes));
  const rgba = new Uint16Array((await words(device, capture)).buffer);
  const sparse = view.receiverTiles !== undefined;
  const scheduled = sparse ? count[4] : count[0];
  const deferred = sparse ? count[5] : 0;
  const needed = new Uint8Array(pixels);
  const chosen = scheduled > 0 ? await words(device, view.receiverQueue, GI_SCREEN_ABI.receiverHeaderBytes, scheduled * 4) : [];
  if (sparse) {
    const tiles = await words(device, view.receiverTiles);
    const tilesX = width / 8;
    for (let tile = 0; tile < tiles.length / 4; tile++) {
      for (let half = 0; half < 2; half++) {
        let mask = tiles[tile * 4 + half];
        while (mask !== 0) {
          const bit = 31 - Math.clz32(mask & -mask) + half * 32;
          const pixel = (Math.floor(tile / tilesX) * 8 + (bit >> 3)) * width + (tile % tilesX) * 8 + (bit & 7);
          needed[pixel] = 1;
          mask &= mask - 1;
        }
      }
    }
  } else {
    for (const pixel of chosen) needed[pixel] = 1;
  }
  assert.equal(needed.reduce((sum, present) => sum + present, 0), count[0]);
  if (frameNumber === 1) {
    for (let p = 0; p < pixels; p++) firstNeed[p] = needed[p];
  }
  const chosenSet = new Set();
  for (const pixel of chosen) {
    assert.equal(needed[pixel], 1, "every query starts at a distinct current receiver");
    chosenSet.add(pixel);
    if (firstNeed[pixel] > 0) firstNeed[pixel] = -1;
  }
  assert.equal(chosenSet.size, scheduled);
  let valid = 0, validReceivers = 0, mean = 0, cohortPending = 0, cohortRecovered = 0, cohortServed = 0;
  for (let p = 0; p < pixels; p++) {
    const available = rgba[p * 4 + 3] === 0x3c00;
    if (available) {
      valid++;
      validReceivers += needed[p];
      mean += 0.2126 * decodeFloat16(rgba[p * 4]) + 0.7152 * decodeFloat16(rgba[p * 4 + 1]) +
        0.0722 * decodeFloat16(rgba[p * 4 + 2]);
    }
    if (firstNeed[p] !== 0) {
      cohortPending += Number(firstNeed[p] > 0 && needed[p] !== 0);
      cohortRecovered += Number(available);
      cohortServed += Number(firstNeed[p] < 0);
    }
  }
  assert.equal(count[1], 0);
  assert.equal(count[2], 0);
  return { receivers: count[0], scheduled, deferred, rejectedCohorts: count[3], valid, validReceivers,
    meanLuminance: mean / Math.max(1, valid), cohortPending, cohortRecovered, cohortServed };
}

export async function runGiV3SponzaGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enableVsm: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
    surfelGi: { enabled: false },
  });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("webgpu");
  assert.ok(context);
  const active = [], assetLeases = [], stores = [], errors = [];
  const ledger = new ResourceAccounting();
  const originalPrepare = NativeSurface.prototype.prepareFrameNow;
  const originalEncode = NativeSurface.prototype.encode;
  let source, instances, snapshot, material, materialLease, query, solver, guide, view, lights, resources = [];
  let command, captured, readCamera;
  let phase = "release-lock";
  const enter = (name) => {
    phase = name;
    console.info(`oracle-progress GI V3 Sponza ${name}`);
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
    const visibility = device.createTexture({ size: [width, height], format: "rg32uint",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    const depth = device.createTexture({ size: [width, height], format: "depth32float",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    resources.push(visibility, depth);
    const frames = new WeakMap();
    NativeSurface.prototype.prepareFrameNow = function (frame) {
      originalPrepare.call(this, frame);
      frames.set(this, frame);
    };
    NativeSurface.prototype.encode = function (encoder) {
      originalEncode.call(this, encoder);
      const frame = frames.get(this);
      if (frame?.width === width && frame.height === height) {
        encoder.copyTextureToTexture({ texture: frame.visibility }, { texture: visibility }, [width, height]);
        encoder.copyTextureToTexture({ texture: frame.depth, aspect: "depth-only" },
          { texture: depth, aspect: "depth-only" }, [width, height]);
        captured = frame;
      }
    };
    source = await loadAssetRelease(new URL(releasePath, location.href).href);
    for await (const cell of source.cells()) {
      await source.activateCell(cell, scene);
      active.push(cell.key);
    }
    await renderer.prepare(scene);
    const runtime = graphics.render_world.runtime(scene);
    assert.equal(runtime.materials.length, 25);
    assert.ok(runtime.instanceCount > 0);
    const native = runtime.nativeMaterials;
    native.setSurfaceGiEnabled(true);
    const products = renderer._publications.get(scene).products;
    assert.ok(products.length > 0);
    enter("admit exact Product pages");
    for (const product of products) {
      const assets = Array.from({ length: product.descriptor.assetRecords.byteLength / 128 }, (_, i) => i);
      const signal = AbortSignal.timeout(120000);
      await renderer.serviceContentCapacityUntil(
        product.retainAssets(assets, signal, true).then((release) => assetLeases.push(release)),
        () => renderer.prepareContentCapacity(renderer.deviceEpoch, false, signal), signal,
      );
    }
    camera.aspect = width / height;
    camera.fovDegrees = 60;
    camera.near = 0.05;
    camera.far = 300;
    camera.position.set(...eye);
    const capture = async (target) => {
      camera.lookAt(target);
      camera.update();
      const stop = renderer.frame_count + 1;
      const deadline = performance.now() + 120000;
      while (renderer.frame_count < stop) {
        if (renderer.deviceLost || errors.length) throw new Error(`Native capture failed: ${errors.join("\n")}`);
        if (performance.now() > deadline) throw new Error("Sponza Native visibility did not submit");
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count < stop) await new Promise((resolve) => setTimeout(resolve, 8));
      }
      await device.queue.onSubmittedWorkDone();
      assert.ok(captured, "real NativeSurface frame captured at 1920×1080");
      readCamera = { view: camera.viewMatrix, projection: camera.projectionMatrix,
        inverseViewProjection: mat4.invert(mat4.create(), camera.viewProjectionMatrix), position: eye };
    };
    enter("capture Native visibility and stream the complete exact cuts");
    const cuts = products.map((product) => geometryQueryCut(product.descriptor));
    const streaming = renderer._modelResidency.streaming;
    assert.ok(streaming);
    cuts.forEach((cut, i) => streaming.requestQueryCut(products[i], cut, performance.now(), camera));
    const residencyDeadline = performance.now() + 120000;
    for (let i = 0; ; i++) {
      await capture(forward);
      const pendingPages = cuts.reduce((sum, cut, index) => sum +
        cut.pages.filter((page) => !products[index].queryPageReady(page)).length, 0);
      if (i >= 7 && pendingPages === 0) break;
      if (performance.now() > residencyDeadline) throw new Error(`${pendingPages} exact Query pages remain unavailable`);
    }
    enter("M1 complete query cut");
    const submit = async (encode) => {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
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
    const demand = new GiWorldDemand(GI_V3_DEFAULTS);
    demand.setView(camera, eye);
    const bricks = demand.capture(GI_V3_DEFAULTS.levels * GI_V3_DEFAULTS.logicalBricksPerAxis ** 3);
    const coldStart = performance.now();
    await submit(async (command) => {
      instances = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, runtime.instanceHandle, ledger, command);
      instances.encode(command);
      materialLease = native.retainGi(command, true);
      const plan = planWorldRayMaterials(materialLease.materials);
      material = device.createBuffer({ size: plan.directory.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(material, 0, plan.directory);
      const leases = products.map((product, i) => product.retainQueryGeometry(command, undefined, cuts[i]));
      snapshot = await GiBrickPoolSnapshot.create({ device, generation: 1, bricks, source: instances, leases,
        materialDirectory: material, materialRevision: materialLease.revision, materialLease,
        sourceSignature: releaseSha256, referenceCapacity: GI_V3_DEFAULTS.sourceReferenceCapacity,
        physicalCapacity: GI_V3_DEFAULTS.brickCapacity, maximumBytes: 256 * mib, accounting: ledger });
      snapshot.encode(command);
    });
    streaming.withdrawQueryConsumer(camera);
    const control = await words(device, snapshot.control, 0, 64);
    assert.equal(control[0], 0, `source directory control ${control}`);
    assert.equal(control[4], 1);
    const rows = await words(device, snapshot.rows);
    for (let i = 0; i < bricks.length; i++) {
      const state = rows[i * 8 + 3];
      assert.ok(state === 1 || state === 2, `complete source required, brick ${i} state ${state}`);
    }
    const ranges = [];
    let begin = 0;
    while (begin < bricks.length) {
      const state = rows[begin * 8 + 3];
      if (state === 1) { begin++; continue; }
      // Empty gaps are legal in M3. Group nearby occupied rows to avoid one
      // query routing window per row. Keep the entire configured clipmap.
      let end = Math.min(bricks.length, begin + 384);
      while (rows[(end - 1) * 8 + 3] === 1) end--;
      ranges.push([begin, end]);
      begin = end;
    }
    enter(`M2 geometry (${ranges.length} windows)`);
    const counts = [];
    for (const [begin, end] of ranges) {
      let fragmentCapacity = 131072, attachmentCapacity = 262144;
      for (;;) {
        enter(`M2 window ${begin}..${end}, capacities ${fragmentCapacity}/${attachmentCapacity}`);
        const store = await GiVoxelStore.create({ source: snapshot, materials: materialLease.materials,
          feedback: captured.virtualFeedback,
          capacity: { brickBegin: begin, brickCount: end - begin, fragmentCapacity, attachmentCapacity,
            maximumBytes: 256 * mib }, accounting: ledger });
        stores.push(store);
        await submit((command) => store.encode(command));
        const header = await words(device, store.data, 0, 32);
        if (header[4] === 1) {
          counts.push({ begin, end, fragments: header[1], attachments: header[2], fragmentCapacity,
            attachmentCapacity, shaderRoutes: store.hybridBindingCount });
          break;
        }
        // M2 publishes exact required counts on capacity rejection. Retry the
        // whole window, keeping every source primitive and both valid sides.
        if (header[1] <= fragmentCapacity && header[2] <= attachmentCapacity) {
          throw new Error(`M2 rejected window ${begin}/${end}: ${header}`);
        }
        await store.retire();
        stores.pop();
        fragmentCapacity = Math.max(fragmentCapacity, header[1]);
        attachmentCapacity = Math.max(attachmentCapacity, header[2]);
      }
    }
    enter("M3 complete query");
    await submit(async (command) => {
      query = await GiHybridQuery.create({ source: snapshot, windows: stores.map((store) => ({ begin: store.brickBegin, store })),
        maximumBytes: 1024 * mib, baseVoxelSize: GI_V3_DEFAULTS.baseVoxelSize, accounting: ledger });
      query.encode(command);
    });
    enter("M4 seed");
    const environment = device.createTexture({ size: [1, 1], format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    resources.push(environment);
    device.queue.writeTexture({ texture: environment }, new Uint16Array([0x3800, 0x3800, 0x3800, 0x3c00]), { bytesPerRow: 8 }, [1, 1]);
    lights = new GPULightCollection(graphics, new SceneLights());
    await submit((command) => lights.build(command));
    const radianceSettings = { batchCapacity: GI_V3_DEFAULTS.surfaceUpdatesPerFrame,
      surfaceUpdatesPerFrame: GI_V3_DEFAULTS.surfaceUpdatesPerFrame,
      maximumBytes: 768 * mib, querySteps: 64, queryRounds: 16, deviceEpoch: 1, originEpoch: 1 };
    solver = await GiRadianceSolver.create({ query, settings: radianceSettings, accounting: ledger,
      lighting: { lightEpoch: 1, environmentEpoch: 1, lights, environment: environment.createView(),
        sunDirection: [0, 1, 0], sunIrradiance: [0, 0, 0], retain: () => ({ valid: true, release() {} }) } });
    const measure = device.createQuerySet({ type: "timestamp", count: 4 });
    const resolve = device.createBuffer({ size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const stamps = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const outputCapture = device.createBuffer({ size: pixels * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    resources.push(measure, resolve, stamps, outputCapture);
    const radianceFrames = [];
    const seeded = performance.now();
    for (let i = 0; i < solver.sweepChunks; i++) {
      if (i % 64 === 0) console.info(`oracle-progress GI V3 Sponza seed ${i}/${solver.sweepChunks}`);
      await submit((command) => solver.encode(command));
    }
    assert.equal(solver.completedSweeps, 1);
    console.info("GI V3 Sponza M4", JSON.stringify({ instances: instances.count, counts, seedFrames: solver.sweepChunks,
      seedMs: performance.now() - seeded, giBytes: ledger.snapshot().totalBytes }));

    enter("M5 view prepare");
    guide = await GiScreenGuide.create(device, {
      geometry: captured.geometry, visibility, publication: captured.publication, routes: captured.routes,
      generation: captured.generation, instanceIdentities: graphics.gpu_scene.queryBindings().identities,
      feedback: captured.virtualFeedback, retain: () => captured.publication.retainQuery(),
    }, width, height, 768 * mib, ledger);
    view = await GiView.create({ guide, solver, depth, accounting: ledger, settings: {
      maximumBytes: 512 * mib, batchProbes: Math.floor(GI_V3_DEFAULTS.screenRayBatchCapacity / 36),
      querySteps: 64, queryRounds: 16,
    } });
    const viewFrames = [];
    const firstNeed = new Int8Array(pixels);
    const runFrame = async (index, epoch, reset, diagnostic) => {
      let worldEncodeMs, viewEncodeMs, commands;
      console.info(`oracle-progress GI V3 Sponza encode epoch ${epoch}, frame ${index}`);
      await submit((command) => {
        let start = performance.now();
        solver.encode(command, { querySet: measure, first: 0 });
        worldEncodeMs = performance.now() - start;
        const encode = () => view.encode(command, { camera: readCamera, viewProjection: camera.viewProjectionMatrix,
          near: camera.near, cameraEpoch: epoch, reset, seconds: 1 / 60 }, { querySet: measure, first: 2 });
        start = performance.now();
        if (diagnostic) commands = countGiEncoding(command, encode);
        else encode();
        viewEncodeMs = performance.now() - start;
        console.info(`oracle-progress GI V3 Sponza recorded ${JSON.stringify({ epoch, index, worldEncodeMs, viewEncodeMs, commands })}`);
        const encoder = command.gpu_encoder;
        encoder.resolveQuerySet(measure, 0, 4, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, stamps, 0, 32);
        encoder.copyTextureToBuffer({ texture: view.output }, { buffer: outputCapture, bytesPerRow: width * 8 }, [width, height]);
      });
      await stamps.mapAsync(GPUMapMode.READ);
      const times = new BigUint64Array(stamps.getMappedRange());
      const worldGpuMs = Number(times[1] - times[0]) / 1e6;
      const viewGpuMs = Number(times[3] - times[2]) / 1e6;
      stamps.unmap();
      assert.ok(worldGpuMs > 0 && viewGpuMs > 0);
      const radiance = await words(device, solver.control);
      radianceFrames.push({ worldGpuMs, worldEncodeMs, initialized: radiance[1], updated: radiance[2], unknown: radiance[3] });
      viewFrames.push({ frame: index, epoch, measured: !diagnostic, viewGpuMs, viewEncodeMs, commands,
        ...await countImage(device, view, outputCapture, firstNeed, epoch === 3 ? index : 0) });
      console.info(`oracle-progress GI V3 Sponza submitted ${JSON.stringify(viewFrames.at(-1))}`);
    };
    enter("M5 static/turn/return");
    const frozenGeometry = captured.geometry;
    for (let i = 0; i < 6; i++) await runFrame(i, 1, i === 0, i === 0);
    await capture(away);
    for (const key of ["completion", "instances", "residentClusters"]) assert.equal(captured.geometry[key], frozenGeometry[key]);
    await runFrame(1, 2, true, false);
    await capture(forward);
    for (const key of ["completion", "instances", "residentClusters"]) assert.equal(captured.geometry[key], frozenGeometry[key]);
    for (let i = 1; i <= 12; i++) await runFrame(i, 3, i === 1, false);
    const costSamples = viewFrames.filter((frame) => frame.epoch === 1 && frame.frame >= 2 && frame.measured);
    return { scope: "Isolated M1–M5. Native visibility/depth capture and diffuse image capture lie outside GI timestamps. Outgoing feedback is zero.",
      adapter: renderer.adapter_info, width, height, dpr: devicePixelRatio, release: releaseSha256,
      activeCells: active.length, products: products.length, instances: instances.count, materials: runtime.materials.length,
      logicalBricks: bricks.length, geometry: counts, coldAndReplayMs: performance.now() - coldStart,
      ledger: ledger.snapshot(), seedFrames: solver.sweepChunks, radianceFrames, viewFrames,
      screenTiming: { p50: percentile(costSamples.map((f) => f.viewGpuMs), 0.5), p95: percentile(costSamples.map((f) => f.viewGpuMs), 0.95) } };
  } catch (error) {
    console.error(`GI V3 Sponza failed during ${phase}`, String(error?.stack ?? error));
    throw new Error(`${phase}: ${error.message}`, { cause: error });
  } finally {
    NativeSurface.prototype.encode = originalEncode;
    NativeSurface.prototype.prepareFrameNow = originalPrepare;
    if (command && !command.closed) command.abort(new Error("Sponza oracle cleanup"));
    await view?.retire();
    await guide?.retire();
    await solver?.retire();
    await query?.retire();
    for (const store of stores) await store.retire();
    if (snapshot) await snapshot.retire();
    else materialLease?.release();
    instances?.destroy();
    material?.destroy();
    lights?.destroy();
    for (const resource of resources) resource.destroy();
    for (const release of assetLeases) release();
    for (const key of active) source?.deactivateCell(key);
    await renderer.releaseScene(scene);
    await source?.close();
    renderer.destroy();
  }
}
