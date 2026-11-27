// GI B1 image acceptance against an independent CPU one-bounce reference (gi.md quality row and
// acceptance rows "geometry -> lighting", "field and View -> image"). Correctness only: no
// timing. The production B1 World field and View gather are driven exactly as gi-b1-leak does
// (actual renderer publication, scene query, native materials); View diffuse D, visibility and
// identity are read back per 2x2 tile and compared tile by tile with
// reference/gi-b1-bounce-reference.mjs, which shares no code with the engine or its WGSL.
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../.test-dist/core/Color.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../.test-dist/gpu/GeometryQueryTransforms.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { GiWorldField } from "../../.test-dist/render/gi/GiWorldField.js";
import { GI_WORLD_PROBES, giWorldLattice } from "../../.test-dist/shaders/gi/gi_world_field.js";
import { GiViewGather } from "../../.test-dist/render/gi/GiViewGather.js";
import { GI_VIEW_REJECTION } from "../../.test-dist/shaders/gi/gi_view_gather.js";
import { decodeFloat16, encodeFloat16 } from "../../.test-dist/core/Float16.js";
import { mat4Invert } from "../../.test-dist/core/math/Mat4.js";
import { tileReceivers } from "./gi-b1-leak-attribution.mjs";
import { giB1Box, giB1BounceReference, luminance } from "./reference/gi-b1-bounce-reference.mjs";
import { GI_B1_EMISSIVE, GI_B1_GALLERY, GI_B1_WINDOW, GI_B1_WINDOW_APERTURE, giB1WindowRoom } from "./fixtures/gi-b1-bounce.mjs";

// ------------------------------------------------------------ registered gates (gi.md, start values)
// Off-screen colour: per tile, max over RGB of |GPU - reference| <= 10% of the fixture's fixed
// bright-side range. A stable opaque ROI passes when >= 95% of its tiles pass independently;
// an unknown (rejected) tile is a failed tile, never black and never excluded.
const COLOUR_GATE = 0.1;
const ROI_PASS_GATE = 0.95;
// The error of a tile is its distance to the reference bracket [single, multi] per channel:
// production World field irradiance at the hit carries earlier bounces (levels 0-1), so any
// value between strict one bounce and the full path is the design's own result, not an error.
// The strict one-bounce error is reported alongside.
// Fixed bright ranges, registered from the CPU pre-scan before any GPU run (max RGB channel of the
// one-bounce reference over each fixture's ROIs, rounded up):
//   window-room    0.50  exterior wall sees only the 0.5 sky (exact)
//   sun-gallery    0.17  sunlit red wall, blue channel 0.166 (sky + floor bounce)
//   emissive-panel 0.14  lit wall, red channel 0.132
const BRIGHT_RANGE = { "window-room": 0.5, "sun-gallery": 0.17, "emissive-panel": 0.14 };
// Window open/close increment (mean luminance over the interior ROI tiles, open - closed):
// relative error <= 20% of the reference increment. A reference increment below LOW_REFERENCE is
// "very low" and uses the absolute range LOW_ABSOLUTE instead. LOW_REFERENCE = 2% of the window
// bright range (0.01): the sealed-room gate itself allows up to 2% leak, which varies with lattice
// alignment and does not cancel between the open and closed runs, so below it a ratio measures
// permitted leak. LOW_ABSOLUTE = 20% x LOW_REFERENCE, so both rules agree at the switch. The
// pre-scan reference increment of the 0.75 m window is 0.0051-0.0056 (very low).
const INCREMENT_GATE = 0.2;
const LOW_REFERENCE = 0.02 * BRIGHT_RANGE["window-room"];
const LOW_ABSOLUTE = INCREMENT_GATE * LOW_REFERENCE;
// Reference samples per tile: stratified, per-tile max-RGB standard deviation <= 0.004 in the
// pre-scan (<= 30% of the tightest colour tolerance, 0.014).
const SAMPLES_PER_TILE = 1024;
// Tiles compared per ROI (deterministic stride beyond this; reported).
const MAX_ROI_TILES = 256;
// A GPU tile whose view depth differs from the CPU receiver by more than this is a different
// receiver (edge tile): reported as mismatch and counted as failed.
const DEPTH_MATCH = 0.02;
// Lattice cycles of World updates before the View is read (each cycle traces every probe once).
const LATTICE_CYCLES = 4;
// Level-0 probe spacing and View size of gi-b1-leak (64 x 48 tiles).
const SPACING = 0.5;
const WIDTH = 128;
const HEIGHT = 96;

function matteMaterial(albedo, emission) {
  const material = new StandardMaterial();
  material.roughness_factor = 1;
  material.metallic_factor = 0;
  material.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  material.emissive_factor = new Color(emission[0], emission[1], emission[2]);
  return material;
}

/** Sky radiance as the 1x1 rgba16float environment the World field samples. */
function skyEnvironment(device, sky) {
  const texture = device.createTexture({
    size: [1, 1],
    format: "rgba16float",
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  const texel = Uint16Array.of(encodeFloat16(sky[0]), encodeFloat16(sky[1]), encodeFloat16(sky[2]), encodeFloat16(1));
  device.queue.writeTexture({ texture }, texel, {}, [1, 1]);
  return texture;
}

/** One View read-back per 2x2 tile: D rgb + view depth, gathered confidence, identity/reason. */
function decodeView(words, pitch, width, height) {
  const tiles = [];
  const halves = new Uint16Array(words);
  const sectionHalves = pitch * height / 2;
  const identities = new Uint32Array(words, 2 * sectionHalves * 2);
  // Levels (r32uint) were copied with the same row pitch: finest | gathered << GI_VIEW_LEVEL_SHIFT.
  const levels = new Uint32Array(words, 3 * sectionHalves * 2);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const at = row * pitch / 2 + column * 4;
      const id = row * pitch / 4 + column * 2;
      tiles.push({
        rgb: [decodeFloat16(halves[at]), decodeFloat16(halves[at + 1]), decodeFloat16(halves[at + 2])],
        depth: decodeFloat16(halves[at + 3]),
        confidence: decodeFloat16(halves[sectionHalves + at + 3]),
        valid: identities[id] !== 0xffffffff,
        reason: identities[id + 1],
        finestLevel: levels[row * pitch / 4 + column] & 0xff,
        gatherLevel: (levels[row * pitch / 4 + column] >> 8) & 0xff,
      });
    }
  }
  return tiles;
}

/**
 * Production B1 chain on one fixed fixture, as gi-b1-leak drives it (renderer publication,
 * scene query, native materials, World field updates, View gather substituted for the frame's
 * GI inputs). Returns, per fixture view, the View tiles and the camera needed for receivers.
 */
async function runFixture(boxes, fixture, sampleSequence = undefined) {
  const renderer = new Renderer({ globalIllumination: { enabled: false }, screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }, enableVsm: false, autoExposure: false });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  for (const [size, centre, albedo, emission] of boxes) {
    const mesh = new Mesh(new BoxGeometry(...size), matteMaterial(albedo, emission));
    mesh.position.set(...centre);
    scene.add(mesh);
  }
  const pending = [];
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
    renderer.resize(WIDTH, HEIGHT);
    const first = Object.values(fixture.views)[0];
    camera.position.set(...first.from);
    camera.lookAt({ x: first.to[0], y: first.to[1], z: first.to[2] });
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
    const materials = await GiSceneMaterials.create(device, nativeLease, native.buildGiMaterialSources(nativeLease),
      16384, 8 * 1024 * 1024);
    pending.push(materials);
    const field = await GiWorldField.create(device, false);
    pending.push(field);
    const view = await GiViewGather.create(device, WIDTH, HEIGHT);
    pending.push(view);
    environment = skyEnvironment(device, fixture.sky);
    // Lattice centre snapped to the level-0 spacing, as GiRenderer does for the camera.
    const center = fixture.latticeCenter.map((value) => Math.round(value / SPACING) * SPACING);
    const lattice = giWorldLattice(center, SPACING);
    const sunDirection = fixture.sun ? fixture.sun.direction : [0, 1, 0];
    const sunIrradiance = fixture.sun ? fixture.sun.irradiance : [0, 0, 0];
    const cycles = LATTICE_CYCLES * GI_WORLD_PROBES / field.probesPerUpdate;
    for (let serial = 1; serial <= cycles; serial++) {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      affine.encode(command);
      assert.ok(field.update(command, query, materials, { serial, epoch: 1, lattice, sunDirection, sunIrradiance,
        environment: environment.createView(), physical: null, range: 20, distanceSteps: 0,
        sampleSequence: sampleSequence === undefined ? undefined : sampleSequence + serial }));
      command.finish();
      await command.gpuDone;
    }
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow.bind(surface);
    const encode = surface.encode.bind(surface);
    const renderFrame = renderer.renderFrame.bind(renderer);
    const pitch = Math.ceil(view.width * 8 / 256) * 256;
    const section = pitch * view.height;
    let frameCommand;
    let armed = false;
    let capture;
    renderer.renderFrame = (observation, batch, time) => {
      frameCommand = batch.frame.command;
      return renderFrame(observation, batch, time);
    };
    // Every frame gathers the View from the published field (GI output = indirect diffuse only;
    // NativeSurface applies the direct sun itself, so D is compared without any direct term).
    surface.prepareFrameNow = (input) => {
      view.encode(frameCommand, { camera: input.camera, geometry: input.geometry, visibility: input.visibility,
        depth: input.depth }, field, query, materials, cycles + 1, 1, 4096);
      const lightingEntries = input.lightingEntries.filter((entry) => ![17, 18, 19].includes(entry.binding)).concat([
        { binding: 17, resource: view.diffuse.createView() },
        { binding: 18, resource: view.visibility.createView() },
        { binding: 19, resource: view.identity.createView() },
      ]);
      return prepare({ ...input, lightingEntries, giWorldCandidate: true });
    };
    surface.encode = (encoder) => {
      encode(encoder);
      if (!armed) {
        return;
      }
      const extent = [view.width, view.height];
      encoder.copyTextureToBuffer({ texture: view.diffuse }, { buffer: capture, bytesPerRow: pitch }, extent);
      encoder.copyTextureToBuffer({ texture: view.visibility }, { buffer: capture, offset: section, bytesPerRow: pitch }, extent);
      encoder.copyTextureToBuffer({ texture: view.identity }, { buffer: capture, offset: 2 * section, bytesPerRow: pitch }, extent);
      encoder.copyTextureToBuffer({ texture: view.levels }, { buffer: capture, offset: 3 * section, bytesPerRow: pitch }, extent);
      armed = false;
    };
    const slabs = boxes.map(([size, centre]) => [size, centre]);
    const result = {};
    for (const [name, pose] of Object.entries(fixture.views)) {
      camera.position.set(...pose.from);
      camera.lookAt({ x: pose.to[0], y: pose.to[1], z: pose.to[2] });
      capture = device.createBuffer({ size: 4 * section, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      for (let warm = 0; warm < 3; warm++) {
        renderer.render(scene, camera);
        await device.queue.onSubmittedWorkDone();
      }
      armed = true;
      renderer.render(scene, camera);
      await device.queue.onSubmittedWorkDone();
      assert.equal(armed, false, `view ${name} was captured`);
      await capture.mapAsync(GPUMapMode.READ);
      const tiles = decodeView(capture.getMappedRange().slice(0), pitch, view.width, view.height);
      capture.unmap();
      capture.destroy();
      const inverse = new Float32Array(16);
      assert.ok(mat4Invert(inverse, camera.viewProjectionMatrix), "camera view-projection inverse");
      const eye = [camera.position.x, camera.position.y, camera.position.z];
      const receivers = tileReceivers(inverse, eye, WIDTH, HEIGHT, slabs);
      result[name] = { tiles, receivers };
    }
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await renderer.device?.queue.onSubmittedWorkDone();
    await Promise.all(pending.map((item) => item.retire()));
    nativeLease?.release();
    for (const lease of leases) {
      lease.release();
    }
    source?.destroy();
    affine?.destroy();
    environment?.destroy();
    await renderer.releaseScene(scene);
    renderer.destroy();
  }
}

const REASON_NAMES = Object.fromEntries(Object.entries(GI_VIEW_REJECTION).map(([name, value]) => [value, name]));
const quantile = (sorted, q) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);

/** Distance of a GPU value to the reference bracket [min(single, multi), max(single, multi)]. */
function bracketError(gpu, single, multi) {
  let worst = 0;
  for (let c = 0; c < 3; c++) {
    const low = Math.min(single[c], multi[c]);
    const high = Math.max(single[c], multi[c]);
    worst = Math.max(worst, low - gpu[c], gpu[c] - high);
  }
  return worst;
}

/** Tiles of one ROI: receivers selected by the fixture predicate, deterministic stride. */
function roiTiles(capture, roi) {
  const picked = [];
  capture.receivers.forEach((receiver, index) => {
    if (receiver !== null && roi.test(receiver.position, receiver.normal)) {
      picked.push(index);
    }
  });
  const stride = Math.max(1, Math.ceil(picked.length / MAX_ROI_TILES));
  return { total: picked.length, indices: picked.filter((_, i) => i % stride === 0) };
}

/**
 * Tile-by-tile comparison of one ROI. A tile passes when it is valid, is the same receiver as the
 * CPU ray (view depth within DEPTH_MATCH) and lies within COLOUR_GATE x range of the reference
 * bracket on every channel. Unknown tiles are failed tiles, split by View rejection reason.
 */
function evaluateRoi(boxes, light, capture, roi, range, seed) {
  const { total, indices } = roiTiles(capture, roi);
  const receivers = indices.map((index) => capture.receivers[index]);
  const references = giB1BounceReference(boxes, receivers, light, SAMPLES_PER_TILE, seed);
  const tolerance = COLOUR_GATE * range;
  const unknown = {};
  const byLevel = {};
  const failing = [];
  const bracketErrors = [];
  const strictErrors = [];
  let passed = 0;
  let mismatched = 0;
  let gpuLuminance = 0;
  let referenceLuminance = 0;
  let multiLuminance = 0;
  let confidence = 0;
  let standardError = 0;
  indices.forEach((index, k) => {
    const tile = capture.tiles[index];
    const reference = references[k];
    referenceLuminance += luminance(reference.single);
    multiLuminance += luminance(reference.multi);
    standardError = Math.max(standardError, reference.standardError);
    if (!tile.valid) {
      const reason = REASON_NAMES[tile.reason] ?? `reason${tile.reason}`;
      unknown[reason] = (unknown[reason] ?? 0) + 1;
      return;
    }
    gpuLuminance += luminance(tile.rgb);
    confidence += tile.confidence;
    if (Math.abs(tile.depth - receivers[k].viewDepth) > DEPTH_MATCH * receivers[k].viewDepth) {
      mismatched++;
      return;
    }
    const error = bracketError(tile.rgb, reference.single, reference.multi);
    bracketErrors.push(error);
    strictErrors.push(Math.max(...[0, 1, 2].map((c) => Math.abs(tile.rgb[c] - reference.single[c]))));
    // Diagnostic split by the field level the tile was gathered from.
    const level = (byLevel[tile.gatherLevel] ??= { tiles: 0, passed: 0, errorSum: 0, signedSum: 0 });
    level.tiles++;
    level.errorSum += error;
    level.signedSum += luminance(tile.rgb) - luminance(reference.multi);
    if (error <= tolerance) {
      passed++;
      level.passed++;
    } else if (failing.length < 64) {
      failing.push({ index, position: receivers[k].position.map((v) => Number(v.toFixed(2))),
        error: Number(error.toFixed(4)), gpu: luminance(tile.rgb), multi: luminance(reference.multi) });
    }
  });
  for (const level of Object.values(byLevel)) {
    level.meanError = level.errorSum / level.tiles;
    level.meanOverMulti = level.signedSum / level.tiles;
    delete level.errorSum;
    delete level.signedSum;
  }
  const n = Math.max(indices.length, 1);
  const valid = indices.length - Object.values(unknown).reduce((sum, count) => sum + count, 0);
  bracketErrors.sort((a, b) => a - b);
  strictErrors.sort((a, b) => a - b);
  return {
    name: roi.name, tiles: indices.length, roiTiles: total, range, tolerance,
    passShare: passed / n, unknownShare: 1 - valid / n, unknown, mismatchShare: mismatched / n, byLevel, failing,
    bracketError: { p50: quantile(bracketErrors, 0.5), p95: quantile(bracketErrors, 0.95), max: bracketErrors.at(-1) ?? null },
    strictError: { p50: quantile(strictErrors, 0.5), p95: quantile(strictErrors, 0.95), max: strictErrors.at(-1) ?? null },
    // Means over all ROI tiles; an unknown tile contributes 0 GI (it falls back to IBL).
    gpuMean: gpuLuminance / n, referenceMean: referenceLuminance / n, multiMean: multiLuminance / n,
    gpuValidMean: gpuLuminance / Math.max(valid, 1), meanConfidence: confidence / Math.max(valid, 1),
    referenceStandardError: standardError,
  };
}

const toBoxes = (list) => list.map(([size, centre, albedo, emission]) => giB1Box(size, centre, albedo, emission));

async function measureFixture(fixture, list, seedBase, sampleSequence = undefined) {
  const capture = await runFixture(list, fixture, sampleSequence);
  const boxes = toBoxes(list);
  const light = { sky: fixture.sky, sun: fixture.sun };
  const range = BRIGHT_RANGE[fixture.name];
  return fixture.rois.map((roi, index) => evaluateRoi(boxes, light, capture[roi.view], roi, range, seedBase + index));
}

/**
 * GI B1 one-bounce acceptance: off-screen colour per ROI (sun gallery with off-screen sunlit red
 * wall and roof shadow, emissive panel behind the camera, window room) and the small-window
 * open/close increment of the window room against the independent CPU reference.
 */
export async function runGiB1BounceReferenceGpu() {
  const fixtures = {};
  fixtures[GI_B1_GALLERY.name] = await measureFixture(GI_B1_GALLERY, GI_B1_GALLERY.boxes, 101);
  fixtures[GI_B1_EMISSIVE.name] = await measureFixture(GI_B1_EMISSIVE, GI_B1_EMISSIVE.boxes, 201);
  const closed = await measureFixture(GI_B1_WINDOW, giB1WindowRoom(0), 301);
  const open = await measureFixture(GI_B1_WINDOW, giB1WindowRoom(GI_B1_WINDOW_APERTURE), 401);
  fixtures[`${GI_B1_WINDOW.name}-closed`] = closed;
  fixtures[`${GI_B1_WINDOW.name}-open`] = open;
  // Increment over the interior ROIs together (tile-weighted means, unknown tiles as 0 GI).
  const interior = (rows, key) => {
    let sum = 0;
    let tiles = 0;
    for (const row of rows) {
      if (GI_B1_WINDOW.rois.find((roi) => roi.name === row.name).interior) {
        sum += row[key] * row.tiles;
        tiles += row.tiles;
      }
    }
    return sum / Math.max(tiles, 1);
  };
  const gpuIncrement = interior(open, "gpuMean") - interior(closed, "gpuMean");
  const singleIncrement = interior(open, "referenceMean") - interior(closed, "referenceMean");
  const multiIncrement = interior(open, "multiMean") - interior(closed, "multiMean");
  const low = Math.max(singleIncrement, multiIncrement) < LOW_REFERENCE;
  const nearest = Math.min(Math.max(gpuIncrement, Math.min(singleIncrement, multiIncrement)), Math.max(singleIncrement, multiIncrement));
  const increment = {
    gpu: gpuIncrement, single: singleIncrement, multi: multiIncrement, low,
    absoluteError: Math.abs(gpuIncrement - nearest),
    relativeError: Math.abs(gpuIncrement - nearest) / Math.max(Math.abs(nearest), 1e-9),
    strictRelativeError: Math.abs(gpuIncrement - singleIncrement) / Math.max(Math.abs(singleIncrement), 1e-9),
    rule: low ? `absolute <= ${LOW_ABSOLUTE}` : `relative <= ${INCREMENT_GATE}`,
  };
  increment.pass = low ? increment.absoluteError <= LOW_ABSOLUTE : increment.relativeError <= INCREMENT_GATE;
  const failures = [];
  for (const [name, rows] of Object.entries(fixtures)) {
    for (const row of rows) {
      if (row.passShare < ROI_PASS_GATE) {
        failures.push(`${name}/${row.name}: ${(row.passShare * 100).toFixed(1)}% tiles pass (unknown ${(row.unknownShare * 100).toFixed(1)}%)`);
      }
    }
  }
  if (!increment.pass) {
    failures.push(`window increment ${gpuIncrement.toFixed(4)} vs reference ${singleIncrement.toFixed(4)}-${multiIncrement.toFixed(4)} (${increment.rule})`);
  }
  const summary = { gates: { COLOUR_GATE, ROI_PASS_GATE, INCREMENT_GATE, LOW_REFERENCE, LOW_ABSOLUTE, BRIGHT_RANGE }, fixtures, increment };
  if (failures.length > 0) {
    const error = new Error(`B1 one-bounce reference: ${failures.join("; ")}`);
    error.oracleSummary = summary;
    throw error;
  }
  return summary;
}

/**
 * Diagnostic only (no gate): the emissive-panel fixture with three World sample sequences, so a
 * per-tile miss splits into field sampling noise (failing tiles move between sequences) and a
 * fixed spatial bias (the same tiles fail every time).
 */
export async function runGiB1BounceEmissiveSeedsGpu() {
  const runs = [];
  for (const sequence of [1000, 5000, 9000]) {
    const rows = await measureFixture(GI_B1_EMISSIVE, GI_B1_EMISSIVE.boxes, 201, sequence);
    runs.push({ sequence, rows: rows.map((row) => ({ name: row.name, passShare: row.passShare,
      bracketError: row.bracketError, gpuValidMean: row.gpuValidMean, multiMean: row.multiMean,
      failing: row.failing.map((tile) => tile.index) })) });
  }
  const wall = runs.map((run) => new Set(run.rows.find((row) => row.name === "lit-wall").failing));
  const common = [...wall[0]].filter((index) => wall[1].has(index) && wall[2].has(index));
  return { runs, litWallFailing: wall.map((set) => set.size), litWallFailingInAll: common.length };
}
