import assert from "node:assert/strict";
import { bppGiApertureFixture } from "../helpers/bpp-gi-aperture-fixture.mjs";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { createDefaultWebGeometryCookerModule, encodeWebCanonicalGeometryV1, encodeWebGeometryCookRecipeV1 } from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { GiWorld } from "../../.test-dist/render/gi/v3/GiWorld.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { GI_ROW_DIRTY, GI_ROW_STATE, giRingIndex } from "../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";
import { GI_RESIDENCY_CONTROL as RC } from "../../.test-dist/shaders/gi_world_residency.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { SceneLights } from "../../.test-dist/scene/Scene.js";

/** Two levels of 4³ bricks, 0.2 m voxels: level 0 bricks are 1.6 m, level 1 3.2 m. */
const WORLD = { levels: 2, logicalBricksPerAxis: 4, brickCapacity: 64, pendingBrickCapacity: 8, sourceReferenceCapacity: 4096 };
const N = WORLD.logicalBricksPerAxis;

/**
 * GI world V4 stage 1 on a real VG Product: source generations (initial, delayed
 * cut, re-pin after sealing), the persistent residency (scroll locality, blocked
 * and empty rows, bounded batches, a stable world encoding nothing), frame and
 * preparation aborts, the lighting owner, device loss and complete accounting.
 */
export async function runGiV3WorldGpu(device) {
  const graphics = new GraphicsContext(device);
  const accounting = new ResourceAccounting();
  const products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [];
  let releaseAssets, product, command, worldOwner;
  const material = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  buffers.push(material);
  device.queue.writeBuffer(material, 0, new Uint32Array([0, 0, 0, 1]));
  let materialRetains = 0;
  const retainMaterial = () => {
    materialRetains++;
    let released = false;
    return { valid: true, isCurrent: () => true, release() { if (!released) { released = true; materialRetains--; } } };
  };
  const read = async (buffer, size = buffer.size) => {
    const staging = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap(); staging.destroy();
    return data;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const countPasses = (target, encode) => {
    const encoder = target.gpu_encoder, begin = encoder.beginComputePass;
    let passes = 0;
    encoder.beginComputePass = function (...args) { passes++; return begin.apply(this, args); };
    try { encode(); } finally { encoder.beginComputePass = begin; }
    return passes;
  };
  try {
    const module = await createDefaultWebGeometryCookerModule();
    const revision = await cookWasmGeometryProductRevisionV1(module,
      encodeWebCanonicalGeometryV1([bppGiApertureFixture()]), encodeWebGeometryCookRecipeV1(), {
        producerId: "gi-v4-world", producerVersion: "1", revision: 0,
        sourceIdentityKind: "content-sha256", sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 64 * 1024 ** 2
      });
    product = await products.load({ descriptor: revision.product, readPage: (page) => revision.readPage(page), release: () => revision.release() });
    releaseAssets = await product.residency.retainAssets([0], undefined, true);
    // Instance 0 at the origin (valid material); instance 1 at y = -2.4 with a
    // material handle outside the directory: its bricks are blocked, never empty,
    // and do not overlap the centre brick (0, 0, 0).
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const handle = graphics.gpu_scene.instantiate({
      count: 2, geometryHandles: [],
      virtualGeometry: { productTableSlot: product.productTableSlot, productGeneration: product.productGeneration, assetCount: 1 },
      geometryIndices: new Uint32Array([product.assetReferenceBegin, product.assetReferenceBegin]),
      materialHandles: new Uint32Array([0, 99]),
      currentTransforms: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1,
        1,0,0,0, 0,1,0,0, 0,0,1,0, 0,-2.4,0,1]),
      flags: new Uint32Array([147, 147]),
      boundsSpheres: new Float32Array([0,0,0,2, 0,0,0,2]),
      boundsMin: new Float32Array([-1,-1,0, -1,-1,0]),
      boundsMax: new Float32Array([1,1,.02, 1,1,.02])
    }, command);
    command.finish(); await command.gpuDone;
    const builder = new AppearanceGraphBuilder(); builder.output("baseColor", builder.constant([.2, .4, .6]));
    const binding = createNativeGiBindings({ graph: compileAppearanceGraph(builder.build()), bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(), textureMipRanges: new Map(), texturePublications: new Map(), obtainSampler: (d) => graphics.samplers.obtain(d) }, false, true);
    const geometryMaterials = [{ materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants) }];

    worldOwner = new GiWorld(device, 1, accounting, WORLD);
    const input = () => ({ command: GPUCommandContext.create(graphics, "Renderer/visibility-frame"), scene: graphics.gpu_scene,
      world: handle, products: [product.residency], materialDirectory: material, materialRevision: 1, retainMaterial,
      materials: geometryMaterials });
    let serial = 0;
    /** Background source check; returns whether a generation was submitted. */
    const prepare = async () => {
      const request = input(); command = request.command;
      const encoded = await worldOwner.prepare(request);
      if (encoded) { command.finish(); await command.gpuDone; } else { command.abort(new Error("unchanged source")); }
      await settle();
      return encoded;
    };
    /** One frame: world update only (the renderer adds lighting and screen passes). */
    const frame = async (feedback) => {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const passes = countPasses(command, () => worldOwner.encodeFrame(command, { serial: ++serial, ...(feedback ? { feedback } : {}) }));
      command.finish(); await command.gpuDone; await settle();
      return passes;
    };
    const rowsOf = async () => read(worldOwner.residency.rows);
    const lookupOf = async () => {
      const store = worldOwner.world;
      const words = await read(store.bricks, (store.capacity.lookupWordBase + store.capacity.ringCount * 4) * 4);
      return Array.from({ length: store.capacity.ringCount }, (_, ring) => words[store.capacity.lookupWordBase + ring * 4 + 3] & 0xff);
    };

    // 1. Cold start: the first generation has the empty seed cut; the delayed
    // query result arrives as a resident-page change (a second, soft generation).
    {
      const idle = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      assert.equal(countPasses(idle, () => worldOwner.encodeFrame(idle, { serial: 0 })), 0, "before any source the frame encodes nothing");
      idle.abort(new Error("no world yet"));
    }
    worldOwner.setCamera([0.1, 0.1, 0.1]);
    assert.equal(worldOwner.needsSource, true);
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      if (worldOwner.needsSource || i % 4 === 0) await prepare();
      await frame();
      ready = worldOwner.ready && worldOwner.residency.idle;
    }
    assert.ok(ready, `the world becomes ready (coarsest level built, no pending row): ${JSON.stringify({
      ready: worldOwner.ready, storeReady: worldOwner.world?.ready, evidence: worldOwner.prepareEvidence })}`);
    assert.ok(worldOwner.residency.status.blocked > 0, "blocked rows are counted apart from pending work");
    let evidence = worldOwner.prepareEvidence;
    assert.equal(evidence.reasons.initial, 1, "one initial source");
    assert.ok(evidence.reasons.pages >= 1, "the delayed cut arrives as a page change, not a window change");
    assert.equal(evidence.reasons.window, 0);
    assert.equal(evidence.captures, 1, "one capture for the whole cold start");
    const centre = giRingIndex(0, [0, 0, 0], N);
    const blocked = giRingIndex(0, [0, -2, 0], N);
    let rows = await rowsOf();
    let lookup = await lookupOf();
    assert.equal(rows[centre * 8 + 3], GI_ROW_STATE.ready, "the aperture brick has sources");
    assert.equal(lookup[centre] & 0x7f, STORE.lookupStatus.surface, "and traces as surface");
    assert.equal(rows[blocked * 8 + 3], GI_ROW_STATE.pending, "a brick with an invalid material is never certified empty");
    assert.equal(rows[blocked * 8 + 6], GI_ROW_DIRTY.blocked, "it waits for the next source change instead of spinning");
    assert.ok(rows[blocked * 8] & 4, "material flag recorded");
    assert.equal(lookup[blocked] & 0x7f, STORE.lookupStatus.pending);
    const emptyRing = giRingIndex(0, [-2, -2, -2], N);
    assert.equal(rows[emptyRing * 8 + 3], GI_ROW_STATE.empty, "empty space is known empty without a slot");
    assert.equal(rows[emptyRing * 8 + 4], 0xffffffff);

    // 2. A stable world encodes nothing.
    assert.equal(await frame(), 0, "a stable built world encodes no residency, build or lookup pass");
    assert.equal(await prepare(), false, "an unchanged source creates no generation and no transaction");

    // 3. A finer window move scrolls only the entering slice; the source is kept.
    const before = worldOwner.generation;
    const scrolledBefore = (await read(worldOwner.residency.control, RC.headerWords * 4))[RC.scrolledTotal];
    worldOwner.setCamera([2.1, 0.1, 0.1]);
    assert.equal(worldOwner.needsSource, false, "a level-0 move needs no source");
    assert.equal(await prepare(), false, "no source generation for a finer window move");
    assert.ok((await frame()) > 0, "the scroll and a batch are encoded into the frame");
    const scrolledAfter = (await read(worldOwner.residency.control, RC.headerWords * 4))[RC.scrolledTotal];
    assert.equal(scrolledAfter - scrolledBefore, N * N, "exactly one n² slice of level 0 is invalidated");
    assert.equal(worldOwner.generation, before, "the published source is unchanged");
    // The VT owner rotates its feedback buffers frame to frame: the world keeps its
    // source binding (GI world V4: each rotation used to re-capture and rebuild it).
    const feedbacks = [0, 1].map(() => device.createBuffer({ size: 256, usage: GPUBufferUsage.STORAGE }));
    const rebuildsBefore = worldOwner.prepareEvidence.rebuilds;
    for (let i = 0; i < 8 && !worldOwner.residency.idle; i++) await frame(feedbacks[i % 2]);
    assert.ok(worldOwner.residency.idle, "the entering slice is built in bounded batches");
    assert.equal(worldOwner.needsSource, false, "a rotated VT feedback buffer needs no source");
    assert.equal(worldOwner.prepareEvidence.rebuilds, rebuildsBefore, "and creates no source generation");
    feedbacks.forEach((buffer) => buffer.destroy());
    evidence = worldOwner.prepareEvidence;
    assert.equal(evidence.scrolls[0], 1);
    assert.equal(evidence.scrolls[1], 0);

    // 4. A frame aborted before submission re-applies its scroll next frame.
    worldOwner.setCamera([0.1, 0.1, 0.1]);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    worldOwner.encodeFrame(command, { serial: ++serial });
    command.abort(new Error("deliberate frame abort"));
    const retryScroll = (await read(worldOwner.residency.control, RC.headerWords * 4))[RC.scrolledTotal];
    assert.equal(retryScroll, scrolledAfter, "the aborted scroll never ran");
    assert.ok((await frame()) > 0);
    assert.equal((await read(worldOwner.residency.control, RC.headerWords * 4))[RC.scrolledTotal] - scrolledAfter, N * N,
      "the next frame scrolls the same slice once");
    for (let i = 0; i < 8 && !worldOwner.residency.idle; i++) await frame();
    rows = await rowsOf();
    assert.equal(rows[centre * 8 + 3], GI_ROW_STATE.ready, "the returning brick is rebuilt");

    // 5. Sealing releases the source pins; the next scroll re-pins (no new capture).
    assert.equal(worldOwner.sealGeometry(), true, "an idle world releases its source pins");
    assert.equal(worldOwner.generation.sealed, true);
    assert.equal(await frame(), 0, "a sealed idle world still encodes nothing");
    worldOwner.setCamera([2.1, 0.1, 0.1]);
    await frame();
    for (let i = 0; i < 4 && !worldOwner.needsSource; i++) await frame();
    assert.equal(worldOwner.needsSource, true, "a scroll after sealing asks for a re-pinned source");
    assert.equal(await prepare(), true);
    evidence = worldOwner.prepareEvidence;
    assert.equal(evidence.reasons.unseal, 1, "re-pinning is not a source change");
    assert.equal(evidence.captures, 1, "and needs no new capture");
    for (let i = 0; i < 8 && !worldOwner.residency.idle; i++) await frame();
    assert.ok(worldOwner.residency.idle);

    // 6. An aborted preparation never publishes its generation.
    worldOwner.setCamera([60, 0.1, 0.1]);
    assert.equal(worldOwner.needsSource, true, "the coarsest window moved");
    const published = worldOwner.generation;
    const aborted = input(); command = aborted.command;
    assert.equal(await worldOwner.prepare(aborted), true);
    command.abort(new Error("deliberate preparation abort"));
    await settle();
    assert.equal(worldOwner.generation, published, "the aborted candidate is retired");
    assert.equal(await prepare(), true, "the retry publishes the new window");
    assert.ok(worldOwner.prepareEvidence.reasons.window >= 1);
    // Cold start, the aborted window capture (its copy never ran, so it is not
    // reused) and the retry: no capture for any finer window move or re-pin.
    assert.equal(worldOwner.prepareEvidence.captures, 3, "captures only for the coarse window");

    // 7. Lighting owner: per-frame epochs reuse it, a new environment replaces it.
    const radianceLights = new GPULightCollection(graphics, new SceneLights());
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame"); radianceLights.build(command); command.finish(); await command.gpuDone;
    const radianceSky = device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const skyView = radianceSky.createView();
    let radianceRetains = 0;
    const lighting = (epoch, view = skyView) => ({ lightEpoch: epoch, environmentEpoch: epoch, lights: radianceLights, environment: view,
      sunDirection: [0, 0, 1], sunIrradiance: [0, 0, 0], retain: () => { radianceRetains++; return { valid: true, release: () => radianceRetains-- }; } });
    const owner = await worldOwner.ensureLighting(lighting(1));
    for (let i = 0; i < 3; i++) {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      worldOwner.encodeFrame(command, { serial: ++serial });
      const encoded = worldOwner.encodeLighting(command, lighting(i + 2), { serial });
      assert.equal(encoded, owner, "epochs are per-frame scalars of the captured owner");
      command.finish(); await command.gpuDone;
    }
    const relit = await worldOwner.ensureLighting(lighting(9, radianceSky.createView()));
    assert.ok(relit !== owner, "a new environment capture replaces the lighting owner");
    assert.equal(worldOwner.worldLighting, relit);

    await worldOwner.retire();
    await device.queue.onSubmittedWorkDone(); await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(materialRetains, 0, "material captures retired once");
    assert.equal(accounting.snapshot().totalBytes, 0, "all GI source/residency/world accounting returns to zero");
    assert.equal(radianceRetains, 0, "world releases every lighting capture lease");
    radianceLights.destroy(); radianceSky.destroy();

    // 8. A real secondary device loss tears everything down before late retire calls.
    const adapter = await navigator.gpu.requestAdapter(); assert.ok(adapter);
    assert.ok(adapter.limits.maxStorageBuffersPerShaderStage >= 16);
    const lostDevice = await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 16 } });
    const lostGraphics = new GraphicsContext(lostDevice), lossLedger = new ResourceAccounting();
    let lossMaterialReleased = 0;
    const lossMaterial = lostDevice.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    const lossWorld = new GiWorld(lostDevice, 2, lossLedger, { levels: 1, logicalBricksPerAxis: 2, brickCapacity: 8, pendingBrickCapacity: 2, sourceReferenceCapacity: 16 });
    command = GPUCommandContext.create(lostGraphics, "Renderer/visibility-frame");
    const lossHandle = lostGraphics.gpu_scene.instantiate({ count: 0, geometryHandles: [], geometryIndices: new Uint32Array(0),
      materialHandles: new Uint32Array(0), currentTransforms: new Float32Array(0), flags: new Uint32Array(0), boundsSpheres: new Float32Array(0) }, command);
    command.finish(); await command.gpuDone;
    const lossBuilder = new AppearanceGraphBuilder(); lossBuilder.output("baseColor", lossBuilder.constant([.2, .4, .6]));
    const lossBinding = createNativeGiBindings({ graph: compileAppearanceGraph(lossBuilder.build()), bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(), textureMipRanges: new Map(), texturePublications: new Map(), obtainSampler: (d) => lostGraphics.samplers.obtain(d) }, false, true);
    lossWorld.setCamera([0, 0, 0]);
    command = GPUCommandContext.create(lostGraphics, "Renderer/visibility-frame");
    assert.equal(await lossWorld.prepare({ command, scene: lostGraphics.gpu_scene, world: lossHandle, products: [], materialDirectory: lossMaterial,
      materialRevision: 1, retainMaterial: () => ({ valid: true, isCurrent: () => true, release: () => lossMaterialReleased++ }),
      materials: [{ materialSlot: 0, binding: lossBinding, constants: Float32Array.from(lossBinding.program.constants) }] }), true);
    command.finish(); await command.gpuDone;
    command = GPUCommandContext.create(lostGraphics, "Renderer/visibility-frame");
    lossWorld.encodeFrame(command, { serial: 1 });
    command.finish(); await command.gpuDone;
    const lossLights = new GPULightCollection(lostGraphics, new SceneLights());
    command = GPUCommandContext.create(lostGraphics, "Renderer/visibility-frame"); lossLights.build(command); command.finish(); await command.gpuDone;
    const lossSky = lostDevice.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    await lossWorld.ensureLighting({ lightEpoch: 1, environmentEpoch: 1, lights: lossLights, environment: lossSky.createView(),
      sunDirection: [0, 0, 1], sunIrradiance: [0, 0, 0], retain: () => ({ valid: true, release() {} }) });
    assert.ok(lossLedger.snapshot().totalBytes > 0, "loss world owns its source, residency, store and lighting");
    lostDevice.destroy(); await lostDevice.lost; await new Promise((resolve) => setTimeout(resolve, 0));
    await lossWorld.retire(); await lossWorld.retire();
    assert.equal(lossMaterialReleased, 1, "loss followed by late retirement is idempotent");
    assert.equal(lossLedger.snapshot().totalBytes, 0, "device loss releases GI buffers and captures");
    lostGraphics.destroy();
    return { scope: "GI world V4 stage 1: source generations, persistent residency, frame-encoded builds", rebuilds: evidence.rebuilds,
      captures: worldOwner.prepareEvidence.captures, accountingBytes: 0 };
  } finally {
    if (command && !command.closed) command.abort();
    await worldOwner?.retire();
    releaseAssets?.();
    product?.release?.(); products.destroy?.();
    for (const buffer of buffers) buffer.destroy(); graphics.destroy?.();
  }
}
