import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GI_SCREEN_BINDINGS as B, GI_SCREEN_RAY_CLASS } from "../../.test-dist/shaders/gi_screen.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment, worldEvidence } from "./reference/gi-scene-reference.mjs";
import { GI_SCREEN_REFERENCE } from "./fixtures/gi-screen-reference.mjs";
import { ROOM_BOXES as BOXES, ROOM_POSE as POSE, ROOM_SUN as SUN, ROOM_SKY as SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * GI screen-probe trace equivalence (docs/VALIDATION.md, "输出不变的重构").
 *
 * A refactor of the screen trace (W6 S3: splitting the trace kernel) must keep
 * every traced ray. This oracle runs the production Renderer on a synthetic
 * room built to exercise every ray path (screen hits at a wall base, a pillar
 * edge and a thin rod; world hits; sky through a roof opening). On each captured
 * frame the probe grid is copied before production's screen passes; after them the
 * frozen reference trace stages (fixtures/gi-screen-reference.mjs) run in the same
 * command buffer on that copy, with the same frame uniform, depth, nearest pyramid
 * and world store. Production `rays[]` and the reference rays are then compared ray
 * by ray: class (rays[].w) and radiance.
 *
 * No real scene is loaded: this is a module check.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const CAPTURED_FRAMES = 8; // two full 2x2 interleave cycles
const LIMITS = Object.freeze({
  classMismatch: 0.002, // fraction of traced rays whose class differs
  meanRelative: 1e-3, // mean per-ray relative radiance error (matching classes)
  largeRelative: 1e-2, // a ray counts as "large" above this relative error ...
  largeFraction: 0.002, // ... and at most this fraction of rays may be large
  screenHits: 0.01, // coverage: the fixture must exercise each path
  screenRadiance: 0.8, // GI U1: share of screen hits that read last frame's radiance (static camera)
  worldHits: 0.1,
  environment: 0.005
});

const classNames = Object.fromEntries(Object.entries(GI_SCREEN_RAY_CLASS).map(([name, value]) => [value, name]));

async function mapWords(buffer) {
  await buffer.mapAsync(GPUMapMode.READ);
  const words = new Float32Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  return words;
}

function compare(production, reference) {
  const rays = production.length / 4;
  const classes = {};
  let traced = 0, mismatched = 0, matched = 0, relativeSum = 0, large = 0, maxRelative = 0;
  const examples = [];
  for (let i = 0; i < rays; i++) {
    const pc = Math.round(production[i * 4 + 3]), rc = Math.round(reference[i * 4 + 3]);
    if (pc === 0 && rc === 0) continue;
    traced++;
    const name = classNames[pc] ?? `class${pc}`;
    classes[name] = (classes[name] ?? 0) + 1;
    if (pc !== rc) {
      mismatched++;
      if (examples.length < 8) examples.push({ ray: i, production: pc, reference: rc });
      continue;
    }
    matched++;
    let relative = 0;
    for (let c = 0; c < 3; c++) {
      const a = production[i * 4 + c], b = reference[i * 4 + c];
      relative = Math.max(relative, Math.abs(a - b) / Math.max(Math.abs(b), 1e-4));
    }
    relativeSum += relative;
    maxRelative = Math.max(maxRelative, relative);
    if (relative > LIMITS.largeRelative) large++;
  }
  return { rays, traced, classes, mismatched, matched, meanRelative: relativeSum / Math.max(1, matched), maxRelative, large, examples };
}

export async function runGiScreenEquivalenceGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const camera = new PerspectiveCamera();
  const errors = [];
  const scene = new Scene();
  let proto = null, originalEncode = null;
  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    scene.lights.environment = constantEnvironment(SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(SUN.direction, SUN.irradiance);
    for (const box of BOXES) scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(...POSE[0]);
    camera.lookAt({ x: POSE[1][0], y: POSE[1][1], z: POSE[1][2] });
    camera.update();

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame was never submitted");
      await device.queue.onSubmittedWorkDone();
    };
    const started = performance.now();
    for (;;) {
      await frame();
      const gi = renderer.globalIlluminationEvidence(scene);
      if (gi?.worldReady && gi.screens > 0 && (await worldEvidence(renderer, scene))?.lookup.pending === 0) break;
      if (performance.now() - started > 120000) throw new Error(`GI never became live and known ${JSON.stringify(gi)}`);
    }
    for (let i = 0; i < 64; i++) await frame();
    const settleMs = Math.round(performance.now() - started);

    const screen = [...renderer.worldStates.get(scene).gi.views.values()][0].screen;
    const variant = renderer.worldStates.get(scene).gi.world.worldLighting.environmentVariant;
    if (variant.physical || variant.clouds) throw new Error(`reference covers physical=false clouds=false, scene uses ${JSON.stringify(variant)}`);
    const raysPerFrame = screen.capacity.raysPerFrame;
    // Traced slots per frame: every admitted trace batch (W7 B4); rays[] is sized for it.
    const activeProbes = (screen.capacity.traceBatches ?? 1) * screen.capacity.activeColumns * screen.capacity.activeRows;
    const rayBytes = raysPerFrame * 16;
    const reference = GI_SCREEN_REFERENCE;
    const referenceRays = device.createBuffer({ label: "equivalence reference rays", size: rayBytes * reference.rayEntries,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const probeBytes = screen.diagnosticResources.probes.size;
    const referenceProbes = device.createBuffer({ label: "equivalence reference probes", size: probeBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const referenceWork = device.createBuffer({ label: "equivalence reference screen work", size: screen.capacity.workBytes, usage: GPUBufferUsage.STORAGE });
    // Probe tiles (W8 probe_reproject runs one lane per tile).
    const tiles = screen.capacity.probeColumns * screen.capacity.probeRows;
    const dummyTexture = (format, usage) => device.createTexture({ size: [1, 1], format, usage }).createView();
    const readTexture = dummyTexture("rgba16float", GPUTextureUsage.TEXTURE_BINDING);
    const writeTexture = dummyTexture("rgba16float", GPUTextureUsage.STORAGE_BINDING);
    const writeVisibility = dummyTexture("rgba8unorm", GPUTextureUsage.STORAGE_BINDING);
    const readGeometry = B.geometry === undefined ? null : dummyTexture("rgba32float", GPUTextureUsage.TEXTURE_BINDING);
    const writeGeometry = B.geometryOutput === undefined ? null : dummyTexture("rgba32float", GPUTextureUsage.STORAGE_BINDING);
    const readVisibility = B.visibilityHistory === undefined ? null : dummyTexture("rgba8unorm", GPUTextureUsage.TEXTURE_BINDING);
    let referencePipelines = null;
    let job = null;

    proto = Object.getPrototypeOf(screen);
    originalEncode = proto.encode;
    proto.encode = function (command, input, pipelines) {
      const capturing = this === screen && job !== null && !job.encoded;
      // Probe grid as production's trace reads it (before this frame's passes).
      if (capturing) command.gpu_encoder.copyBufferToBuffer(this.probes, 0, referenceProbes, 0, probeBytes);
      originalEncode.call(this, command, input, pipelines);
      if (!capturing) return;
      const lighting = input.lighting;
      if (!referencePipelines) {
        const layout = device.createPipelineLayout({
          bindGroupLayouts: [pipelines.screenLayout, lighting.screenLayouts.world, lighting.screenLayouts.capture]
        });
        const module = device.createShaderModule({ code: reference.wgsl });
        referencePipelines = reference.stages.map((stage) => ({ ...stage, pipeline: device.createComputePipeline({
          label: `GI screen equivalence reference ${reference.label} ${stage.entry}`, layout, compute: { module, entryPoint: stage.entry } }) }));
      }
      const group = device.createBindGroup({
        layout: pipelines.screenLayout,
        entries: [
          { binding: B.frame, resource: { buffer: this.frameBuffer } },
          { binding: B.depth, resource: input.depth.createView() },
          { binding: B.nearest, resource: input.nearest.createView() },
          { binding: B.rays, resource: { buffer: referenceRays } },
          { binding: B.probes, resource: { buffer: referenceProbes } },
          { binding: B.reconstructed, resource: readTexture },
          { binding: B.history, resource: readTexture },
          { binding: B.output, resource: writeTexture },
          { binding: B.visibility, resource: writeVisibility },
          ...(B.work === undefined ? [] : [{ binding: B.work, resource: { buffer: referenceWork } }]),
          ...(readGeometry === null ? [] : [{ binding: B.geometry, resource: readGeometry }]),
          ...(writeGeometry === null ? [] : [{ binding: B.geometryOutput, resource: writeGeometry }]),
          ...(readVisibility === null ? [] : [{ binding: B.visibilityHistory, resource: readVisibility }]),
          // GI U1: the reference reads the same radiance history as production.
          ...(B.radianceHistory === undefined
            ? []
            : [{ binding: B.radianceHistory, resource: this.diagnosticResources.radianceHistory.createView() }])
        ]
      });
      const encoder = command.gpu_encoder;
      for (const stage of referencePipelines) {
        const pass = encoder.beginComputePass({ label: `GI screen equivalence reference ${stage.entry}` });
        pass.setPipeline(stage.pipeline);
        pass.setBindGroup(0, group);
        pass.setBindGroup(1, lighting.worldBindGroup);
        pass.setBindGroup(2, lighting.captureBindGroup);
        const lanes = stage.lanes === "tiles" ? tiles : stage.lanes === "probes" ? activeProbes : raysPerFrame;
        pass.dispatchWorkgroups(Math.ceil(lanes / 64));
        pass.end();
      }
      job.production = device.createBuffer({ size: rayBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      job.reference = device.createBuffer({ size: rayBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyBufferToBuffer(this.diagnosticResources.rays, 0, job.production, 0, rayBytes);
      encoder.copyBufferToBuffer(referenceRays, 0, job.reference, 0, rayBytes);
      job.serial = input.serial;
      job.encoded = true;
    };

    const frames = [];
    const total = { traced: 0, mismatched: 0, matched: 0, large: 0, relativeSum: 0, maxRelative: 0, classes: {} };
    for (let f = 0; f < CAPTURED_FRAMES; f++) {
      job = { encoded: false };
      await frame();
      if (!job.encoded) throw new Error("GI screen did not encode on a captured frame");
      const result = compare(await mapWords(job.production), await mapWords(job.reference));
      frames.push({ serial: job.serial, traced: result.traced, mismatched: result.mismatched, meanRelative: result.meanRelative,
        maxRelative: result.maxRelative, large: result.large, examples: result.examples });
      total.traced += result.traced;
      total.mismatched += result.mismatched;
      total.matched += result.matched;
      total.large += result.large;
      total.relativeSum += result.meanRelative * result.matched;
      total.maxRelative = Math.max(total.maxRelative, result.maxRelative);
      for (const [name, count] of Object.entries(result.classes)) total.classes[name] = (total.classes[name] ?? 0) + count;
    }
    job = null;
    referenceRays.destroy();
    referenceProbes.destroy();
    referenceWork.destroy();

    const fraction = (name) => (total.classes[name] ?? 0) / Math.max(1, total.traced);
    // GI U1: screen hits read last frame's radiance, or the voxels when the
    // reprojection is rejected.
    const screenHits = fraction("screenRadiance") + fraction("screenFallback") + fraction("screenUnresolved");
    const reprojected = fraction("screenRadiance") / Math.max(screenHits, 1e-9);
    const summary = {
      reference: reference.label,
      settleMs,
      raysPerFrame,
      capturedFrames: CAPTURED_FRAMES,
      traced: total.traced,
      classFractions: Object.fromEntries(Object.keys(total.classes).map((name) => [name, Number(fraction(name).toFixed(4))])),
      classMismatchFraction: total.mismatched / Math.max(1, total.traced),
      screenRadianceShare: reprojected,
      meanRelative: total.relativeSum / Math.max(1, total.matched),
      maxRelative: total.maxRelative,
      largeFraction: total.large / Math.max(1, total.traced),
      exact: total.mismatched === 0 && total.maxRelative === 0,
      limits: LIMITS,
      frames,
      errors
    };
    const failures = [];
    if (errors.length) failures.push(`GPU errors: ${errors.join("; ")}`);
    if (!(screenHits >= LIMITS.screenHits)) failures.push(`fixture covers too few screen hits (${screenHits.toFixed(4)})`);
    // Static camera after settling: every captured frame follows a captured one, so
    // the screen hits that fall back are only those the depth test rejects.
    if (!(reprojected >= LIMITS.screenRadiance)) failures.push(`too few screen hits read last frame's radiance (${reprojected.toFixed(4)})`);
    if (!(fraction("worldVoxel") >= LIMITS.worldHits)) failures.push(`fixture covers too few world hits (${fraction("worldVoxel").toFixed(4)})`);
    if (!(fraction("environmentMiss") >= LIMITS.environment)) failures.push("fixture covers too few sky rays");
    if (!(summary.classMismatchFraction <= LIMITS.classMismatch)) failures.push(`ray class mismatch ${summary.classMismatchFraction}`);
    if (!(summary.meanRelative <= LIMITS.meanRelative)) failures.push(`mean relative radiance error ${summary.meanRelative}`);
    if (!(summary.largeFraction <= LIMITS.largeFraction)) failures.push(`rays above ${LIMITS.largeRelative} relative error: ${summary.largeFraction}`);
    if (failures.length) {
      const error = new Error(`GI screen trace equivalence failed:\n- ${failures.join("\n- ")}`);
      error.oracleSummary = summary;
      throw error;
    }
    return summary;
  } finally {
    if (proto && originalEncode) proto.encode = originalEncode;
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI screen equivalence teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}
