import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../.test-dist/gpu/GeometryQueryTransforms.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { GI_WORLD_PROBES_PER_UPDATE, GiWorldField } from "../../.test-dist/render/gi/GiWorldField.js";
import { GI_WORLD_BOUNCE_MAX_LEVEL, GI_WORLD_DIRECTIONS, GI_WORLD_FIELD_BYTES, GI_WORLD_GRID, GI_WORLD_LEVELS, GI_WORLD_LIGHTING_QUEUE,
  GI_WORLD_PROBES, giWorldLattice } from "../../.test-dist/shaders/gi/gi_world_field.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { GiViewGather } from "../../.test-dist/render/gi/GiViewGather.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_VIEW_REJECTION } from "../../.test-dist/shaders/gi/gi_view_gather.js";
import { giBuildSceneDistance } from "../../.test-dist/render/gi/GiAssetDistance.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { mat4Invert } from "../../.test-dist/core/math/Mat4.js";
import { attributeLeak, attributeView, attributeWorldBounce, tileReceivers } from "./gi-b1-leak-attribution.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";

export async function runGiB1WorldCandidateGpu() {
  const renderer = new Renderer({ globalIllumination: { enabled: false }, screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }, enableVsm: false, autoExposure: false });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const material = new StandardMaterial();
  const mesh = new Mesh(new BoxGeometry(2, 2, 1), material);
  scene.add(mesh);
  camera.position.set(0, 0, 4);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  const pending = [];
  const gpuBuffers = [];
  const leases = [];
  const errors = [];
  let source;
  let affine;
  let nativeLease;
  let environment;
  try {
    await renderer.initialize();
    const device = renderer.device;
    const graphics = renderer.graphics;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.resize(65, 47);
    await renderer.prepare(scene);
    const deadline = performance.now() + 15000;
    while (renderer.frame_count === 0 && performance.now() < deadline) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await device.queue.onSubmittedWorkDone();
    assert.ok(renderer.frame_count > 0);
    const runtime = graphics.render_world.runtime(scene);
    const native = runtime.nativeMaterials;
    nativeLease = native.retainGiResources();
    const owner = renderer._publications.get(scene);
    const streaming = renderer._modelResidency.streaming;
    const demand = {};
    for (const product of owner.products) {
      const cut = geometryQueryCut(product.descriptor);
      streaming.requestQueryCut(product, cut, performance.now(), demand);
      const deadline = performance.now() + 15000;
      do {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
        await new Promise((resolve) => setTimeout(resolve, 5));
      } while (cut.pages.some((page) => !product.queryPageReady(page) || !product.pageLocation(page)) && performance.now() < deadline);
      leases.push(product.retainQueryGeometry(undefined, undefined, cut));
    }
    streaming.withdrawQueryConsumer(demand);
    assert.equal(leases.length, 1);
    source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, runtime.instanceHandle);
    affine = await GeometryQueryTransforms.create(device, source);
    const query = await GiSceneQuery.create(device, { sourceSnapshot: source.sourceSnapshot, count: source.count,
      records: affine.records, bounds: affine.bounds }, leases, 4 * 1024 * 1024);
    pending.push(query);
    const materials = await GiSceneMaterials.create(device, nativeLease, native.buildGiMaterialSources(nativeLease), 16384, 8 * 1024 * 1024);
    pending.push(materials);
    const field = await GiWorldField.create(device, false);
    pending.push(field);
    const view = await GiViewGather.create(device, 65, 47);
    pending.push(view);
    environment = device.createTexture({ size: [1, 1], format: "rgba16float",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    device.queue.writeTexture({ texture: environment }, Uint16Array.of(0x3800, 0x3800, 0x3800, 0x3c00), {}, [1, 1]);
    const update = (serial, epoch = 1) => {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      affine.encode(command);
      const scheduled = field.update(command, query, materials, {
        serial, epoch, lattice: [-2, -2, -1, 1.5], sunDirection: [0, 0, 1], sunIrradiance: [0, 0, 0],
        environment: environment.createView(), physical: null, range: 20, distanceSteps: 0,
      });
      return { command, scheduled };
    };
    const count = GI_WORLD_PROBES / GI_WORLD_PROBES_PER_UPDATE;
    const first = update(1);
    assert.equal(first.scheduled, true);
    assert.equal(field.publication.read(1, 1, first.command), null);
    first.command.finish();
    await first.command.gpuDone;
    const inspect = async (serial) => {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const snapshot = field.publication.read(serial, 1, command);
      assert.ok(snapshot);
      const probeRead = device.createBuffer({ size: snapshot.product.field.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      gpuBuffers.push(probeRead);
      command.copyBufferToBuffer(snapshot.product.field, 0, probeRead, 0, probeRead.size);
      command.finish();
      await probeRead.mapAsync(GPUMapMode.READ);
      const values = [...new Float32Array(probeRead.getMappedRange())];
      probeRead.unmap();
      return values;
    };
    const initial = await inspect(2);
    // Probes left inside geometry after relocation publish no support, so at most one batch.
    const firstBins = initial.filter((value, index) => index % 4 === 3 && value > 0).length;
    assert.ok(firstBins > 0 && firstBins <= GI_WORLD_PROBES_PER_UPDATE * GI_WORLD_DIRECTIONS, `first batch bins ${firstBins}`);
    const aborted = update(2);
    assert.equal(aborted.scheduled, true);
    aborted.command.abort();
    for (let serial = 2; serial <= count; serial++) {
      const next = update(serial);
      assert.equal(next.scheduled, true);
      next.command.finish();
      await next.command.gpuDone;
    }
    // Approved revision: updates wrap and keep accumulating into the same epoch.
    const stable = update(count + 1);
    assert.equal(stable.scheduled, true);
    stable.command.abort();
    const values = await inspect(count + 1);
    assert.ok(values.every(Number.isFinite));
    assert.ok(values.some((value, index) => index % 4 < 3 && value > 0.2));
    assert.ok(values.some((value, index) => index % 4 === 3 && value >= 0.999));
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow.bind(surface);
    const encode = surface.encode.bind(surface);
    const renderFrame = renderer.renderFrame.bind(renderer);
    let frameCommand;
    let viewCapture;
    let phase = "off";
    renderer.renderFrame = (observation, batch, time) => {
      frameCommand = batch.frame.command;
      return renderFrame(observation, batch, time);
    };
    surface.prepareFrameNow = (input) => {
      if (phase === "off") return prepare(input);
      view.encode(frameCommand, { camera: input.camera, geometry: input.geometry,
        visibility: input.visibility, depth: input.depth }, field, query, materials, count + 1, 1, 4096);
      const lightingEntries = input.lightingEntries.filter((entry) => ![17, 18, 19].includes(entry.binding)).concat([
        { binding: 17, resource: view.diffuse.createView() }, { binding: 18, resource: view.visibility.createView() },
        { binding: 19, resource: view.identity.createView() },
      ]);
      return prepare({ ...input, lightingEntries, giWorldCandidate: true });
    };
    surface.encode = (encoder) => {
      encode(encoder);
      if (phase === "off" || viewCapture) return;
      const pitch = Math.ceil(view.width * 8 / 256) * 256;
      viewCapture = device.createBuffer({ size: pitch * view.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      gpuBuffers.push(viewCapture);
      encoder.copyTextureToBuffer({ texture: view.diffuse }, { buffer: viewCapture, bytesPerRow: pitch }, [view.width, view.height]);
    };
    phase = "on";
    renderer.render(scene, camera);
    assert.ok(viewCapture);
    await viewCapture.mapAsync(GPUMapMode.READ);
    const bytes = new Uint16Array(viewCapture.getMappedRange());
    const pitchWords = viewCapture.size / view.height / 2;
    let gatherCoverage = 0;
    for (let row = 0; row < view.height; row++) {
      for (let column = 0; column < view.width; column++) gatherCoverage += Number(bytes[row * pitchWords + column * 4 + 3] !== 0);
    }
    viewCapture.unmap();
    assert.ok(gatherCoverage > 200, `actual winner GI support was ${gatherCoverage}`);
    assert.deepEqual(errors, []);
    return { probeEntries: values.length / 4, valid: values.filter((value, index) => index % 4 === 3 && value >= 0.999).length,
      gatherCoverage, probeBatches: count, raysPerUpdate: field.primaryCapacity, worldBytes: field.byteLength };
  } finally {
    await renderer.device?.queue.onSubmittedWorkDone();
    await Promise.all(pending.map((item) => item.retire()));
    nativeLease?.release();
    for (const lease of leases) lease.release();
    source?.destroy();
    affine?.destroy();
    environment?.destroy();
    for (const buffer of gpuBuffers) buffer.destroy();
    await renderer.releaseScene(scene);
    renderer.destroy();
  }
}

export async function runGiB1SponzaCandidateGpu() {
  return runSponza(false);
}

const LEAK_SPACING = 0.5;
// Rigid room + camera shifts in level-0 cells (0.5 m). The lattice centre is snapped to the
// level-0 spacing like GiRenderer, so a fractional shift moves level 0 against the walls and
// every shift moves the world-snapped coarse levels (periods 2, 4, 8 cells). Each axis is swept
// alone at 0, 1/4, 1/2, 3/4, 1 and 3/2 cells (the walls are axis-aligned, so per-axis offsets
// are the primary variable; x is the receiver's view axis and window wall normal), then mixed
// pairs and body diagonals catch interactions. All shifts stay within two cells. Each alignment
// costs about 4 s (sealed + window), so 28 alignments keep one run near two minutes.
const LEAK_STEPS = [0.25, 0.5, 0.75, 1, 1.5];
const LEAK_ALIGNMENTS = [
  [0, 0, 0],
  ...LEAK_STEPS.map((step) => [step, 0, 0]),
  ...LEAK_STEPS.map((step) => [0, step, 0]),
  ...LEAK_STEPS.map((step) => [0, 0, step]),
  [0.5, 0.5, 0],
  [0.5, 0, 0.5],
  [0, 0.5, 0.5],
  [0, 1, 1],
  [1, 0.5, 0.5],
  [0.5, 1, 1.5],
  [1.5, 0.75, 0.25],
  ...LEAK_STEPS.map((step) => [step, step, step]),
];
// Gate (gi.md quality row): sealed extra leak <= 2% of the exterior, per alignment.
const LEAK_GATE = 0.02;
// Sealed interior receivers that must carry a valid gather, so the gate is not passed by Unknown.
const LEAK_MIN_VALID = 0.95;
// Window open-minus-sealed interior increment, as a fraction of the exterior. The pre-sweep
// alignments measured 0.0126-0.0152 absolute against an exterior near 0.5 (2.5%-3.0%); 1.5% keeps
// about 40% margin under the smallest one while staying far above a dark-field response.
const LEAK_MIN_WINDOW_GAIN = 0.015;

function leakVerdict(alignments) {
  let worst = alignments[0];
  for (const alignment of alignments) {
    if (alignment.validLeak > worst.validLeak) {
      worst = alignment;
    }
  }
  const failures = [];
  for (const alignment of alignments) {
    const tag = `shift [${alignment.shift.join(",")}] cells`;
    if (alignment.validLeak > LEAK_GATE || alignment.leak > LEAK_GATE) {
      failures.push(`${tag}: sealed leak ${(alignment.validLeak * 100).toFixed(2)}% (gate 2%)`);
    }
    if (alignment.sealedValid < LEAK_MIN_VALID) {
      failures.push(`${tag}: sealed interior valid ${(alignment.sealedValid * 100).toFixed(1)}%`);
    }
    if (alignment.gainOfExterior < LEAK_MIN_WINDOW_GAIN) {
      failures.push(`${tag}: window gain ${(alignment.gainOfExterior * 100).toFixed(2)}% of exterior`);
    }
  }
  const summary = { worst, alignments };
  if (failures.length > 0) {
    const error = new Error(`leak sweep: ${failures.join("; ")}`);
    error.oracleSummary = summary;
    throw error;
  }
  return summary;
}

/**
 * B1 revision §3 leak gate: a sealed 3 m room under a uniform sky with no sun. Every
 * interior receiver is enclosed, so any gathered interior D is leaked light. Gate: mean
 * interior D ≤ 2% of the mean exterior D, through the production B1 World field and gather.
 */
export async function runGiB1LeakGpu() {
  const alignments = [];
  for (const units of LEAK_ALIGNMENTS) {
    const shift = units.map((unit) => unit * LEAK_SPACING);
    const sealed = await runRoom(0, shift);
    // Window counterpart (B0 aperture case on the B1 chain): a 0.75 m opening in the +x wall
    // must bring measurable sky in, so the sealed result is not a field that is simply dark.
    const window = await runRoom(0.75, shift);
    // Absolute interior increment (the sealed reference is near zero, so a ratio is noise).
    const gain = window.interior.meanD - sealed.interior.meanD;
    alignments.push({
      shift: units,
      leak: sealed.leak,
      gain,
      gainOfExterior: gain / Math.max(sealed.exterior.meanD, 1e-9),
      // Leak over valid interior tiles only: Unknown tiles count as 0 in meanD and must not
      // dilute the gate.
      validLeak: sealed.interior.meanD * sealed.interior.tiles / Math.max(sealed.interior.valid, 1)
        / Math.max(sealed.exterior.meanD, 1e-9),
      sealedInterior: sealed.interior.meanD,
      windowInterior: window.interior.meanD,
      exterior: sealed.exterior.meanD,
      sealedValid: sealed.interior.valid / sealed.interior.tiles,
      windowValid: window.interior.valid / window.interior.tiles,
    });
  }
  return leakVerdict(alignments);
}

async function runRoom(aperture, shift, attribute = false) {
  const renderer = new Renderer({ globalIllumination: { enabled: false }, screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }, enableVsm: false, autoExposure: false });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const half = 1.5, thick = 0.2;
  const wallX = half + thick / 2, side = 2 * half + 2 * thick;
  const a = aperture / 2;
  const east = aperture === 0 ? [[[thick, 2 * half, side], [wallX, 0, 0]]] : [
    [[thick, half - a, side], [wallX, -(half + a) / 2, 0]],
    [[thick, half - a, side], [wallX, (half + a) / 2, 0]],
    [[thick, aperture, (side - aperture) / 2], [wallX, 0, -(side + aperture) / 4]],
    [[thick, aperture, (side - aperture) / 2], [wallX, 0, (side + aperture) / 4]],
  ];
  const slabs = [
    [[side, thick, side], [0, half + thick / 2, 0]],
    [[side, thick, side], [0, -half - thick / 2, 0]],
    ...east,
    [[thick, 2 * half, side], [-half - thick / 2, 0, 0]],
    [[2 * half, 2 * half, thick], [0, 0, half + thick / 2]],
    [[2 * half, 2 * half, thick], [0, 0, -half - thick / 2]],
  ];
  // Rigid alignment shift: room, cameras and lattice centre move together.
  const moved = (point) => [point[0] + shift[0], point[1] + shift[1], point[2] + shift[2]];
  for (const [size, at] of slabs) {
    const mesh = new Mesh(new BoxGeometry(...size), new StandardMaterial());
    mesh.position.set(...moved(at));
    scene.add(mesh);
  }
  const pending = [], leases = [], errors = [];
  let source, affine, nativeLease, environment, capture;
  try {
    await renderer.initialize();
    const device = renderer.device;
    const graphics = renderer.graphics;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.resize(128, 96);
    camera.position.set(...moved([4.5, 0, 0]));
    camera.lookAt({ x: shift[0], y: shift[1], z: shift[2] });
    await renderer.prepare(scene);
    const deadline = performance.now() + 15000;
    while (renderer.frame_count === 0 && performance.now() < deadline) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await device.queue.onSubmittedWorkDone();
    const runtime = graphics.render_world.runtime(scene);
    const native = runtime.nativeMaterials;
    nativeLease = native.retainGiResources();
    const owner = renderer._publications.get(scene);
    const streaming = renderer._modelResidency.streaming;
    const demand = {};
    for (const product of owner.products) {
      const cut = geometryQueryCut(product.descriptor);
      streaming.requestQueryCut(product, cut, performance.now(), demand);
      const until = performance.now() + 15000;
      do {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
        await new Promise((resolve) => setTimeout(resolve, 5));
      } while (cut.pages.some((page) => !product.queryPageReady(page) || !product.pageLocation(page)) && performance.now() < until);
      leases.push(product.retainQueryGeometry(undefined, undefined, cut));
    }
    streaming.withdrawQueryConsumer(demand);
    source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, runtime.instanceHandle);
    affine = await GeometryQueryTransforms.create(device, source);
    const query = await GiSceneQuery.create(device, { sourceSnapshot: source.sourceSnapshot, count: source.count,
      records: affine.records, bounds: affine.bounds }, leases, 8 * 1024 * 1024);
    pending.push(query);
    const materials = await GiSceneMaterials.create(device, nativeLease, native.buildGiMaterialSources(nativeLease), 16384, 8 * 1024 * 1024);
    pending.push(materials);
    const field = await GiWorldField.create(device, false);
    pending.push(field);
    const view = await GiViewGather.create(device, 128, 96);
    pending.push(view);
    environment = device.createTexture({ size: [1, 1], format: "rgba16float",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    device.queue.writeTexture({ texture: environment }, Uint16Array.of(0x3800, 0x3800, 0x3800, 0x3c00), {}, [1, 1]);
    // Lattice centre snapped to the level-0 spacing, as GiRenderer does for the camera.
    const center = moved([1.5, 0, 0]).map((value) => Math.round(value / LEAK_SPACING) * LEAK_SPACING);
    const lattice = giWorldLattice(center, LEAK_SPACING);
    const cycles = 3 * GI_WORLD_PROBES / field.probesPerUpdate;
    for (let serial = 1; serial <= cycles; serial++) {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      affine.encode(command);
      assert.ok(field.update(command, query, materials, { serial, epoch: 1, lattice, sunDirection: [0, 1, 0],
        sunIrradiance: [0, 0, 0], environment: environment.createView(), physical: null, range: 20, distanceSteps: 0 }));
      command.finish();
      await command.gpuDone;
    }
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow.bind(surface);
    const encode = surface.encode.bind(surface);
    const renderFrame = renderer.renderFrame.bind(renderer);
    let frameCommand, armed = false;
    const pitch = Math.ceil(view.width * 8 / 256) * 256;
    renderer.renderFrame = (observation, batch, time) => {
      frameCommand = batch.frame.command;
      return renderFrame(observation, batch, time);
    };
    surface.prepareFrameNow = (input) => {
      if (!armed) return prepare(input);
      view.encode(frameCommand, { camera: input.camera, geometry: input.geometry, visibility: input.visibility,
        depth: input.depth }, field, query, materials, cycles + 1, 1, 4096);
      const lightingEntries = input.lightingEntries.filter((entry) => ![17, 18, 19].includes(entry.binding)).concat([
        { binding: 17, resource: view.diffuse.createView() }, { binding: 18, resource: view.visibility.createView() },
        { binding: 19, resource: view.identity.createView() },
      ]);
      return prepare({ ...input, lightingEntries, giWorldCandidate: true });
    };
    surface.encode = (encoder) => {
      encode(encoder);
      if (!armed) return;
      encoder.copyTextureToBuffer({ texture: view.diffuse }, { buffer: capture, bytesPerRow: pitch }, [view.width, view.height]);
      armed = false;
    };
    const half16 = (bits) => {
      const exponent = (bits >> 10) & 31, mantissa = bits & 1023;
      const value = exponent === 0 ? mantissa / 16777216 : exponent === 31 ? Infinity : (1 + mantissa / 1024) * 2 ** (exponent - 15);
      return bits & 0x8000 ? -value : value;
    };
    // Mean luminance over every gathered tile (invalid tiles contribute 0 GI and fall back to IBL).
    const measure = async (from, to) => {
      camera.position.set(...from);
      camera.lookAt({ x: to[0], y: to[1], z: to[2] });
      capture = device.createBuffer({ size: pitch * view.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      for (let warm = 0; warm < 3; warm++) {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
      }
      armed = true;
      renderer.render(scene, camera);
      await device.queue.onSubmittedWorkDone();
      await capture.mapAsync(GPUMapMode.READ);
      const words = new Uint16Array(capture.getMappedRange());
      let sum = 0, valid = 0, tiles = 0;
      for (let row = 0; row < view.height; row++) {
        for (let column = 0; column < view.width; column++) {
          const at = row * pitch / 2 + column * 4;
          tiles++;
          if (words[at + 3] === 0) continue;
          valid++;
          sum += 0.2126 * half16(words[at]) + 0.7152 * half16(words[at + 1]) + 0.0722 * half16(words[at + 2]);
        }
      }
      capture.unmap();
      capture.destroy();
      return { meanD: sum / tiles, valid, tiles };
    };
    const exterior = await measure(moved([4.5, 0.3, 0.4]), moved([0, 0, 0]));
    const interior = await measure(moved([-1.2, 0.2, 0.3]), moved([half, 0, 0]));
    const leak = interior.meanD / Math.max(exterior.meanD, 1e-9);
    assert.ok(exterior.valid > exterior.tiles * 0.5, `exterior coverage ${exterior.valid}/${exterior.tiles}`);
    assert.ok(exterior.meanD > 0.05, `exterior D ${exterior.meanD}`);
    assert.deepEqual(errors, []);
    if (attribute) {
      const attribution = await attributeSnapshot(device, graphics, field, cycles + 1, camera, view, {
        lattice, shift, half, thick, slabs: slabs.map(([size, at]) => [size, moved(at)]),
      });
      return { exterior, interior, leak, attribution };
    }
    return { exterior, interior, leak };
  } finally {
    await renderer.device?.queue.onSubmittedWorkDone();
    await Promise.all(pending.map((item) => item.retire()));
    nativeLease?.release();
    for (const lease of leases) lease.release();
    source?.destroy();
    affine?.destroy();
    environment?.destroy();
    await renderer.releaseScene(scene);
    renderer.destroy();
  }
}

/**
 * Diagnostic (not a gate): leak attribution of the sealed room at the worst swept alignment and
 * at a low-leak reference alignment. The World snapshot is read back and the View gather is
 * replayed on the CPU (gi-b1-leak-attribution.mjs) to split interior D by corner category.
 */
export async function runGiB1LeakAttributionGpu() {
  const result = {};
  for (const [tag, units] of [["worst", [0.5, 0, 0.5]], ["x05", [0.5, 0, 0]], ["reference", [0, 0, 1]]]) {
    const sealed = await runRoom(0, units.map((unit) => unit * LEAK_SPACING), true);
    result[tag] = { shift: units, leak: sealed.leak, gpuInterior: sealed.interior, ...sealed.attribution,
      replicaLeak: sealed.attribution.meanD / Math.max(sealed.exterior.meanD, 1e-9) };
  }
  return result;
}

async function attributeSnapshot(device, graphics, field, serial, camera, view, room) {
  const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const snapshot = field.publication.read(serial, 1, command);
  assert.ok(snapshot !== null, "attribution needs the published snapshot");
  const names = ["field", "moments", "placement", "clearance"];
  const staging = names.map((name) => device.createBuffer({ size: snapshot.product[name].size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
  names.forEach((name, index) => {
    command.copyBufferToBuffer(snapshot.product[name], 0, staging[index], 0, snapshot.product[name].size);
  });
  command.finish();
  await command.gpuDone;
  const arrays = {};
  for (let index = 0; index < names.length; index++) {
    await staging[index].mapAsync(GPUMapMode.READ);
    arrays[names[index]] = new Float32Array(staging[index].getMappedRange().slice(0));
    staging[index].unmap();
    staging[index].destroy();
  }
  const inverse = new Float32Array(16);
  assert.ok(mat4Invert(inverse, camera.viewProjectionMatrix), "camera view-projection inverse");
  const eye = [camera.position.x, camera.position.y, camera.position.z];
  const receivers = tileReceivers(inverse, eye, view.width * 2, view.height * 2, room.slabs);
  const ctx = attributeLeak({ ...room, ...arrays });
  return { ...attributeView(ctx, receivers), worldBounce: attributeWorldBounce(ctx, room) };
}

export async function runGiB1SponzaBudgetedGpu() {
  return runSponza(true);
}

/** Same fixture as gi-b1-sponza-candidate with BVH4 mesh trees (wide-BVH comparison). */
export async function runGiB1SponzaWideGpu() {
  return runSponza(false, true);
}

/** Single-variable control for the wide comparison: binary mesh trees with cached triangles. */
export async function runGiB1SponzaBinaryCachedGpu() {
  return runSponza(false, false, true);
}

async function runSponza(budgeted, wide = false, cached = budgeted || wide) {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const renderer = new Renderer({ globalIllumination: { enabled: false }, screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }, enableVsm: false, autoExposure: false, fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels() });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const objects = [];
  const leases = [];
  const errors = [];
  const demand = {};
  let attachment, source, affine, nativeLease, distance, streaming, environment, readback, rayReadback, timestamps, resolved;
  try {
    attachment = await release.attach(scene);
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.resize(1920, 1080);
    camera.position.set(-8, 1.6, 3.5);
    camera.lookAt({ x: -7, y: 1.6, z: 3.5 });
    await renderer.prepare(scene);
    const products = renderer._publications.get(scene).products;
    streaming = renderer._modelResidency.streaming;
    const cuts = products.map((product) => ({ product, cut: geometryQueryCut(product.descriptor) }));
    for (const { product, cut } of cuts) streaming.requestQueryCut(product, cut, performance.now(), demand);
    const ready = () => cuts.every(({ product, cut }) => cut.pages.every((page) => product.queryPageReady(page) && product.pageLocation(page)));
    const deadline = performance.now() + 45_000;
    while ((!ready() || renderer.frame_count === 0) && performance.now() < deadline) {
      renderer.render(scene, camera);
      await device.queue.onSubmittedWorkDone();
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    assert.ok(ready(), "full exact comparison fixture did not become resident");
    for (const { product, cut } of cuts) leases.push(product.retainQueryGeometry(undefined, undefined, cut));
    streaming.withdrawQueryConsumer(demand);
    const runtime = renderer.graphics.render_world.runtime(scene);
    const native = runtime.nativeMaterials;
    nativeLease = native.retainGiResources();
    source = new GeometryQueryInstanceSnapshot(device, renderer.graphics.gpu_scene, runtime.instanceHandle);
    affine = await GeometryQueryTransforms.create(device, source);
    distance = await giBuildSceneDistance(device, products.map((product, index) => ({ product, lease: leases[index] })), 8 * 1024 * 1024);
    const query = await GiSceneQuery.create(device, { sourceSnapshot: source.sourceSnapshot, count: source.count,
      records: affine.records, bounds: affine.bounds }, leases, 24 * 1024 * 1024, distance, undefined, cached, wide);
    objects.push(query);
    const materials = await GiSceneMaterials.create(device, nativeLease, native.buildGiMaterialSources(nativeLease), 16384, 10 * 1024 * 1024);
    objects.push(materials);
    const field = await GiWorldField.create(device, false, undefined, budgeted ? GI_WORLD_PROBES_PER_UPDATE : 64);
    objects.push(field);
    const view = await GiViewGather.create(device, 1920, 1080);
    objects.push(view);
    environment = device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    device.queue.writeTexture({ texture: environment }, Uint16Array.of(0x3800, 0x3800, 0x3800, 0x3c00), {}, [1, 1]);
    const vt = renderer.graphics.texture_residency.virtualTextures;
    if (materials.virtual) await vt.enableQueryFeedback();
    const releaseDemand = materials.virtual ? vt.retainQueryDemand() : () => {};
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow.bind(surface);
    const encode = surface.encode.bind(surface);
    const renderFrame = renderer.renderFrame.bind(renderer);
    let frameCommand, serial = 0, pendingPass = false, updates = true, distanceSteps = 0, epoch = 0;
    let gotView = false;
    const pitch = Math.ceil(view.width * 8 / 256) * 256;
    const pixelsBytes = pitch * view.height;
    const diagnosticBytes = Math.max(field.diagnosticPrimaryHits.size, view.diagnosticLinkHits.size);
    const probeBytes = GI_WORLD_FIELD_BYTES;
    // 2 frame marks + 2 per labelled pass. With masked coverage one World batch labels up to 19 passes
    // (two traces × 7, generate/material/resolve/integrate, relocate, certificate): 40 queries.
    const timestampBytes = 64 * 8;
    const timestampAt = pixelsBytes + diagnosticBytes + probeBytes;
    const identityAt = timestampAt + timestampBytes;
    readback = device.createBuffer({ size: identityAt + pixelsBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    // World batch rays: primary rays (hit points, for the far-field share), sun/sky slots, their hits.
    const primaryRayBytes = field.diagnosticPrimaryRays.size;
    const lightingRayBytes = field.diagnosticLightingRays.size;
    rayReadback = device.createBuffer({ size: primaryRayBytes + lightingRayBytes + field.diagnosticLightingHits.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const worldLattice = giWorldLattice([-8, 1.6, 3.5], 0.5);
    // Replica of gi_level_origin / gi_field_level for the far-field share of primary hits.
    const levelOrigin = (level) => {
      if (level === 0) {
        return worldLattice.slice(0, 3);
      }
      const spacing = worldLattice[3] * 2 ** level;
      return [0, 1, 2].map((axis) =>
        (Math.floor((worldLattice[axis] + (GI_WORLD_GRID - 1) * 0.5 * worldLattice[3]) / spacing) - (GI_WORLD_GRID / 2 - 1)) * spacing);
    };
    const finestLevel = (point) => {
      for (let level = 0; level < GI_WORLD_LEVELS; level++) {
        const origin = levelOrigin(level);
        const spacing = worldLattice[3] * 2 ** level;
        const inside = [0, 1, 2].every((axis) => {
          const grid = (point[axis] - origin[axis]) / spacing;
          return grid >= 0 && grid <= GI_WORLD_GRID - 1;
        });
        if (inside) {
          return level;
        }
      }
      return GI_WORLD_LEVELS;
    };
    const RAY_WORDS = GI_SCENE_RAY_BYTES / 4;
    const HIT_WORDS = GI_SCENE_HIT_BYTES / 4;
    // Per World batch: traced sun and sky rays against the lighting queue, sky rays the scene
    // query left Unknown (partial lighting, never a valid zero), and where primary hits land.
    async function lightingStats(primaryHitWords) {
      await rayReadback.mapAsync(GPUMapMode.READ);
      const mapped = rayReadback.getMappedRange();
      const primary = new Float32Array(mapped, 0, primaryRayBytes / 4);
      const lightingRays = new Float32Array(mapped, primaryRayBytes, lightingRayBytes / 4);
      const lightingHits = new Uint32Array(mapped, primaryRayBytes + lightingRayBytes, field.diagnosticLightingHits.size / 4);
      const hitFloats = new Float32Array(primaryHitWords.buffer, primaryHitWords.byteOffset, primaryHitWords.length);
      const stats = { sun: 0, sky: 0, skyUnknown: 0, total: 0, queue: GI_WORLD_LIGHTING_QUEUE, surfaceHits: 0,
        hitsByLevel: new Array(GI_WORLD_LEVELS + 1).fill(0) };
      const traced = (slot) => {
        const at = slot * RAY_WORDS + 4;
        return lightingRays[at] !== 0 || lightingRays[at + 1] !== 0 || lightingRays[at + 2] !== 0;
      };
      const primaryCount = primaryRayBytes / GI_SCENE_RAY_BYTES;
      for (let ray = 0; ray < primaryCount; ray++) {
        if (traced(ray * 2)) {
          stats.sun++;
        }
        if (traced(ray * 2 + 1)) {
          stats.sky++;
          if (lightingHits[(ray * 2 + 1) * HIT_WORDS] === 2) {
            stats.skyUnknown++;
          }
        }
        if (primaryHitWords[ray * HIT_WORDS] !== 1) {
          continue;
        }
        const t = hitFloats[ray * HIT_WORDS + 8];
        const at = ray * RAY_WORDS;
        const point = [0, 1, 2].map((axis) => primary[at + axis] + primary[at + 4 + axis] * t);
        stats.surfaceHits++;
        stats.hitsByLevel[finestLevel(point)]++;
      }
      rayReadback.unmap();
      stats.total = stats.sun + stats.sky;
      const far = stats.hitsByLevel.slice(GI_WORLD_BOUNCE_MAX_LEVEL + 1).reduce((sum, count) => sum + count, 0);
      stats.farHitShare = far / Math.max(stats.surfaceHits, 1);
      assert.ok(stats.total <= GI_WORLD_LIGHTING_QUEUE, `lighting rays ${stats.total} exceed Q ${GI_WORLD_LIGHTING_QUEUE}`);
      return stats;
    }
    if (device.features.has("timestamp-query")) {
      timestamps = device.createQuerySet({ type: "timestamp", count: timestampBytes / 8 });
      resolved = device.createBuffer({ size: timestampBytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    }
    const stageNames = [];
    const timings = (label) => {
      if (!timestamps) return undefined;
      const offset = 2 + stageNames.length * 2;
      stageNames.push(label);
      return { querySet: timestamps, beginningOfPassWriteIndex: offset, endOfPassWriteIndex: offset + 1 };
    };
    const mark = (encoder, index) => {
      if (!timestamps) return;
      encoder.beginComputePass({ timestampWrites: { querySet: timestamps, beginningOfPassWriteIndex: index } }).end();
    };
    renderer.renderFrame = (observation, batch, time) => {
      frameCommand = batch.frame.command;
      return renderFrame(observation, batch, time);
    };
    surface.prepareFrameNow = (input) => {
      if (!pendingPass) return prepare(input);
      mark(frameCommand.gpu_encoder, 0);
      if (updates) {
        affine.encode(frameCommand);
        const feedback = materials.virtual ? vt.beginQueryFeedback(frameCommand) : undefined;
        assert.ok(field.update(frameCommand, query, materials, { serial, epoch, lattice: giWorldLattice([-8, 1.6, 3.5], 0.5), range: 70,
          sunDirection: [0, 1, 0], sunIrradiance: [3, 3, 3], physical: null, environment: environment.createView(),
          distanceSteps, feedback, sampleSequence: 783, timings }));
      } else {
        gotView = view.encode(frameCommand, { camera: input.camera, geometry: input.geometry,
          visibility: input.visibility, depth: input.depth }, field, query, materials, serial, epoch, 4096, false, 17, timings);
      }
      mark(frameCommand.gpu_encoder, 1);
      const lightingEntries = input.lightingEntries.filter((entry) => ![17, 18, 19].includes(entry.binding)).concat([
        { binding: 17, resource: view.diffuse.createView() }, { binding: 18, resource: view.visibility.createView() },
        { binding: 19, resource: view.identity.createView() },
      ]);
      return prepare({ ...input, lightingEntries, giWorldCandidate: true });
    };
    surface.encode = (encoder) => {
      encode(encoder);
      if (!pendingPass) return;
      if (gotView) {
        encoder.copyTextureToBuffer({ texture: view.diffuse }, { buffer: readback, bytesPerRow: pitch }, [view.width, view.height]);
        encoder.copyTextureToBuffer({ texture: view.identity }, { buffer: readback, offset: identityAt, bytesPerRow: pitch }, [view.width, view.height]);
      }
      if (timestamps) {
        const count = 2 + stageNames.length * 2;
        encoder.resolveQuerySet(timestamps, 0, count, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, readback, timestampAt, count * 8);
      }
      const diagnostic = updates ? field.diagnosticPrimaryHits : view.diagnosticLinkHits;
      encoder.copyBufferToBuffer(diagnostic, 0, readback, pixelsBytes, diagnostic.size);
      if (updates) {
        encoder.copyBufferToBuffer(field.diagnosticPrimaryRays, 0, rayReadback, 0, primaryRayBytes);
        encoder.copyBufferToBuffer(field.diagnosticLightingRays, 0, rayReadback, primaryRayBytes, lightingRayBytes);
        encoder.copyBufferToBuffer(field.diagnosticLightingHits, 0, rayReadback, primaryRayBytes + lightingRayBytes,
          field.diagnosticLightingHits.size);
      }
      if (!updates) {
        const current = field.publication.read(serial, epoch, frameCommand);
        if (current) encoder.copyBufferToBuffer(current.product.field, 0, readback, pixelsBytes + diagnosticBytes, probeBytes);
      }
      pendingPass = false;
    };
    async function stamp() {
      pendingPass = true;
      gotView = false;
      stageNames.length = 0;
      const deadline = performance.now() + 15_000;
      while (pendingPass && performance.now() < deadline) {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
      }
      assert.equal(pendingPass, false);
      await readback.mapAsync(GPUMapMode.READ);
      const mapped = readback.getMappedRange();
      const time = timestamps ? new BigUint64Array(mapped, timestampAt, 2 + stageNames.length * 2) : null;
      const statuses = { clear: 0, hit: 0, unknown: 0, reasons: [0, 0, 0, 0, 0], peakNodes: 0, peakTriangles: 0 };
      const diagnostic = updates ? field.diagnosticPrimaryHits : view.diagnosticLinkHits;
      const words = new Uint32Array(mapped, pixelsBytes, diagnostic.size / 4);
      for (let index = 0; index < words.length; index += GI_SCENE_HIT_BYTES / 4) {
        const status = words[index];
        // Unused link slots carry a zero ray and resolve as invalid (reason 4): not a query.
        if (status === 2 && words[index + 19] === 4) { statuses.empty = (statuses.empty ?? 0) + 1; continue; }
        if (status === 0) statuses.clear++;
        if (status === 1) statuses.hit++;
        if (status === 2) {
          statuses.unknown++;
          statuses.reasons[words[index + 19]]++;
        }
        statuses.peakNodes = Math.max(statuses.peakNodes, words[index + 16]);
        statuses.peakTriangles = Math.max(statuses.peakTriangles, words[index + 17]);
      }
      // Lighting queue and far-field share of this World batch (diagnostic, not a gate).
      const lighting = updates ? await lightingStats(words) : null;
      let tileValid = 0;
      const rejection = Object.fromEntries(Object.keys(GI_VIEW_REJECTION).map((reason) => [reason, 0]));
      let reliableProbeBins = 0;
      let meanProbeSupport = 0;
      let meanD = 0;
      let validD = 0;
      if (gotView) {
        const output = new Uint16Array(mapped, 0, pixelsBytes / 2);
        const identities = new Uint32Array(mapped, identityAt, pixelsBytes / 4);
        const reasons = Object.keys(GI_VIEW_REJECTION);
        for (let row = 0; row < view.height; row++) {
          for (let column = 0; column < view.width; column++) {
            const index = row * pitch / 4 + column * 2;
            const valid = output[index * 2 + 3] !== 0;
            assert.equal(identities[index] !== 0xffffffff, valid);
            if (valid) {
              tileValid++;
              meanD += 0.2126 * decodeFloat16(output[index * 2]) + 0.7152 * decodeFloat16(output[index * 2 + 1])
                + 0.0722 * decodeFloat16(output[index * 2 + 2]);
            } else {
              rejection[reasons[identities[index + 1]]]++;
            }
          }
        }
        validD = meanD / Math.max(tileValid, 1);
        meanD /= view.width * view.height;
        assert.equal(tileValid + Object.values(rejection).reduce((sum, count) => sum + count, 0), view.width * view.height);
        const values = new Float32Array(mapped, pixelsBytes + diagnosticBytes, probeBytes / 4);
        for (let index = 3; index < values.length; index += 4) {
          reliableProbeBins += Number(values[index] >= 0.999);
          meanProbeSupport += values[index] / (values.length / 4);
        }
      }
      const milliseconds = time === null ? null : Number(time[1] - time[0]) / 1e6;
      const stages = time === null ? {} : Object.fromEntries(stageNames.map((label, index) =>
        [label, Number(time[3 + index * 2] - time[2 + index * 2]) / 1e6]));
      readback.unmap();
      return { milliseconds, stages, tileValid, rejection, reliableProbeBins, meanProbeSupport, statuses, lighting, meanD, validD };
    }
    try {
      const comparison = [];
      for (const steps of budgeted ? [8] : [0, 0, 8, 8, 0]) {
        epoch++;
        distanceSteps = steps;
        updates = true;
        const batches = [];
        // Three lattice cycles: the field accumulates support across cycles of one epoch.
        for (let index = 0; index < 3 * GI_WORLD_PROBES / field.probesPerUpdate; index++) {
          serial++;
          batches.push(await stamp());
        }
        const world = batches.at(-1);
        serial++;
        updates = false;
        const view = await stamp();
        const lightingPeak = Math.max(...batches.map((batch) => batch.lighting.total));
        comparison.push({ steps, world, view, batchMilliseconds: batches.map((batch) => batch.milliseconds),
          batchStages: batches.map((batch) => batch.stages),
          lightingQueue: { peak: lightingPeak, queue: GI_WORLD_LIGHTING_QUEUE, atCap: lightingPeak >= GI_WORLD_LIGHTING_QUEUE,
            peakSky: Math.max(...batches.map((batch) => batch.lighting.sky)),
            skyUnknown: batches.reduce((sum, batch) => sum + batch.lighting.skyUnknown, 0),
            farHitShare: batches.reduce((sum, batch) => sum + batch.lighting.farHitShare, 0) / batches.length } });
      }
      assert.deepEqual(errors, []);
      return { comparison, instanceCount: source.count, products: products.length, distanceBytes: distance.bytes,
        halfExtent: [960, 540], maximumLinkTiles: 4096, raysPerUpdate: field.primaryCapacity, worldBytes: field.byteLength,
        queryBytes: query.byteLength, viewScratchBytes: view.byteLength };
    } finally {
      releaseDemand();
    }
  } finally {
    await renderer.device?.queue.onSubmittedWorkDone();
    streaming?.withdrawQueryConsumer(demand);
    await Promise.all(objects.map((item) => item.retire()));
    nativeLease?.release();
    for (const lease of leases) lease.release();
    affine?.destroy(); source?.destroy(); distance?.destroy();
    environment?.destroy(); readback?.destroy(); rayReadback?.destroy(); timestamps?.destroy(); resolved?.destroy();
    attachment?.detach();
    await renderer.releaseScene(scene);
    await release.close();
    renderer.destroy();
  }
}
