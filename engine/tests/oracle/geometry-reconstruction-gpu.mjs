import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { beginRendererCapture, finishRendererCapture } from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";

/** Real authored assets, source membership, Range/Worker decode, final cut,
 * native material pixels and fenced unload/reload. No test production path. */
async function runRelease(name, directory, automatic = false, exactQuery = false, measure = false, variant = {}) {
  const started = performance.now();
  const content = await loadAssetRelease(directory + "/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: variant.effects === true,
    enablePhysicalEnvironment: true,
    surfelGi: exactQuery ? { enabled: true, capacity: 128, diagnostics: true } : { enabled: false },
    screenSpaceReflections: { enabled: variant.effects === true },
    ambientOcclusion: { enabled: variant.effects === true },
    autoExposure: false,
    fixedExposure: 1
  });
  const errors = [],
    samples = [],
    owned = [];
  let attachment;
  const width = measure ? 1920 : 256,
    height = measure ? 1080 : 256;
  let costs;
  let phase = "attach";
  const within = async (promise, label) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `${label} timed out: ${JSON.stringify({ publication: renderer.sourcePublicationEvidence(), pipeline: renderer.pipelinePreparationEvidence() })}`
                )
              ),
            45000
          );
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    attachment = await content.attach(scene);
    assert.equal(attachment.placements, content.product.placements);
    await renderer.initialize(variant.device ? { device: variant.device, adapter: variant.adapter } : undefined);
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(width, height);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.packed_visibility_sse_threshold = 2;
    const sunLength = Math.hypot(0.2, 0.8, 0.6);
    scene.physical_environment.setSun([0.2 / sunLength, 0.8 / sunLength, 0.6 / sunLength], [3, 3, 3]);
    const bounds = content.product.bounds;
    const center = [0, 1, 2].map((axis) => (bounds[axis] + bounds[axis + 3]) * 0.5);
    const radius = Math.max(
      0.1,
      Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3] - bounds[axis]) * 0.5))
    );
    const camera = new PerspectiveCamera();
    camera.aspect = width / height;
    camera.near = Math.max(0.001, radius / 1000);
    const look = (side) => {
      camera.position.set(center[0], center[1] + radius * 0.2, center[2] + radius * 2 * side);
      camera.lookAt({ x: center[0], y: center[1], z: center[2] });
      camera.update();
    };
    look(1);
    let work, capture;
    const visibility = renderer._visibilityFeature;
    const prepare = visibility.prepare.bind(visibility);
    visibility.prepare = (...args) => {
      const result = prepare(...args);
      work = result.execution;
      return result;
    };
    const surface = renderer._defaultViewState.surface;
    const encode = surface.encode.bind(surface);
    surface.encode = (encoder) => {
      encode(encoder);
      if (!capture || capture.read) return;
      const header = renderer.device.createBuffer({
        size: 64,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const hdr = renderer.device.createBuffer({
        size: width * height * 8,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      owned.push(header, hdr);
      encoder.copyBufferToBuffer(work.refs, 0, header, 0, 64);
      encoder.copyTextureToBuffer({ texture: surface.hdr }, { buffer: hdr, bytesPerRow: width * 8 }, [
        width,
        height
      ]);
      capture.read = { header, hdr };
    };
    const draw = async (label) => {
      phase = label;
      capture = {};
      const began = performance.now();
      while (!capture.read && performance.now() - began < 90000) {
        renderer.render(scene, camera);
        if (renderer.deviceLost) throw new Error("Renderer device lost");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(
        capture.read,
        JSON.stringify({
          phase,
          publication: renderer.sourcePublicationEvidence(),
          pipeline: renderer.pipelinePreparationEvidence()
        })
      );
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, [], "GPU command validation must succeed before inspecting output");
      const { header, hdr } = capture.read;
      await Promise.all([header.mapAsync(GPUMapMode.READ), hdr.mapAsync(GPUMapMode.READ)]);
      const words = new Uint32Array(header.getMappedRange().slice(0));
      const pixels = new Uint16Array(hdr.getMappedRange().slice(0));
      header.unmap();
      hdr.unmap();
      assert.equal(
        words[1],
        0,
        "final cut overflow/invalid cannot be reported as successful output"
      );
      assert.ok(words[5] > 0, "the complete source must produce nonzero visible work");
      let litPixels = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        const rgb = [0, 1, 2].map((lane) => decodeFloat16(pixels[index + lane]));
        assert.ok(rgb.every(Number.isFinite), "native material HDR must remain finite");
        if (rgb.some((value) => value > 0)) litPixels++;
      }
      assert.ok(litPixels > 0, "work must reach native material pixels");
      samples.push({
        phase,
        waitMs: performance.now() - began,
        work: words[5],
        geometryStatus: words[1],
        litPixels
      });
      capture = undefined;
    };
    phase = "prepare";
    if (!automatic) await within(renderer.prepare(scene), "initial prepare");
    await draw(automatic ? "automatic-first" : "first");
    if (exactQuery)
      assert.ok(
        renderer.worldStates.get(scene)?.surfelGi?.query?.valid,
        "the production GI consumer must retain a complete exact Query snapshot"
      );
    const membership = scene.changeRevision;
    look(-1);
    await draw("turn");
    look(1);
    await draw("return");
    assert.equal(scene.changeRevision, membership, "view changes cannot rewrite authored membership");
    // Explicit full prepare verifies complete Model publication independently
    // of the camera demand subset used by the automatic loading path above.
    await within(renderer.prepare(scene), "complete prepare after automatic frames");
    const count = renderer.graphics.render_world.runtime(scene).instanceCount;
    if (measure) {
      const pacingStart = performance.now(), submittedTimes = [], encodeSamples = [];
      await new Promise((resolve, reject) => {
        const tick = () => {
          try {
            const before = renderer.frame_count, start = performance.now();
            renderer.render(scene, camera);
            const end = performance.now();
            if (renderer.frame_count > before) { submittedTimes.push(end); encodeSamples.push(end - start); }
            if (end - pacingStart >= 30000) resolve(); else requestAnimationFrame(tick);
          } catch (error) { reject(error); }
        };
        requestAnimationFrame(tick);
      });
      const pacingWallMs = performance.now() - pacingStart;
      const tick = async () => {
        for (let attempt = 0; attempt < 1000; attempt++) {
          const frame = renderer.frame_count,
            began = performance.now();
          renderer.render(scene, camera);
          const cpuMs = performance.now() - began;
          if (renderer.frame_count > frame) {
            await renderer.device.queue.onSubmittedWorkDone();
            return cpuMs;
          }
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        throw new Error("Cost sampling could not submit a complete frame");
      };
      for (let i = 0; i < 24; i++) await tick();
      beginRendererCapture(renderer, 32);
      const cpu = [];
      for (let i = 0; i < 32; i++) cpu.push(await tick());
      const profile = await finishRendererCapture(renderer);
      const gpu = profile.frames.map((frame) => nativeScopeSummary(renderer.devtools, frame));
      assert.equal(gpu.length, 32);
      assert.ok(
        gpu.every((scope) => scope.complete && scope.scopeSumMs > 0),
        JSON.stringify({ gpu, incomplete: profile.frames.map((frame) => frame.incompleteReasons) })
      );
      const distribution = (values) => {
        const sorted = [...values].sort((a, b) => a - b);
        return {
          p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
          p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
          max: sorted.at(-1)
        };
      };
      const stages = [...new Set(gpu.flatMap((scope) => Object.keys(scope.stageScopeSumMs)))];
      costs = {
        width,
        height,
        sse: 2,
        frames: 32,
        continuous: {
          wallMs: pacingWallMs,
          submittedFrames: submittedTimes.length,
          fps: submittedTimes.length * 1000 / pacingWallMs,
          frameIntervalMs: distribution(submittedTimes.slice(1).map((time, i) => time - submittedTimes[i])),
          cpuRenderMs: distribution(encodeSamples),
          qualification: "30s RAF submitted frames without per-frame fence/readback; presentation and physical display FPS are not measured"
        },
        cpuEncodeMs: distribution(cpu),
        gpuScopeSumMs: distribution(gpu.map((scope) => scope.scopeSumMs)),
        gpuCommandSpanMs: gpu.every((scope) => scope.commandSpanMs !== null)
          ? distribution(gpu.map((scope) => scope.commandSpanMs))
          : null,
        gpuStagesMs: Object.fromEntries(
          stages.map((stage) => [stage, distribution(gpu.map((scope) => scope.stageScopeSumMs[stage] ?? 0))])
        ),
        rawCpuEncodeMs: cpu,
        rawGpu: gpu,
        qualification:
          "Small-asset fixed-camera diagnostic capture, serialized queue waits outside CPU encoding; not display FPS, cold-disk IO or a large-scene performance comparison"
      };
    }
    const publication = renderer.sourcePublicationEvidence();
    const geometry = renderer._publications.get(scene).products.map((product) => product.evidence());
    attachment.detach();
    await within(renderer.releaseScene(scene), "release");
    assert.equal(renderer.graphics.render_world.runtime(scene), null);
    attachment = await content.attach(scene);
    await within(renderer.prepare(scene), "reload prepare");
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, count);
    await draw("reload");
    attachment.detach();
    await within(renderer.releaseScene(scene), "final release");
    assert.deepEqual(errors, []);
    return {
      name,
      wallMs: performance.now() - started,
      placements: attachment.placements,
      physicalRows: count,
      samples,
      publication,
      geometry,
      costs,
      qualification:
        "Real small-asset loading, native HDR consumption and lifecycle; no image-reference quality or steady-state performance qualification"
    };
  } catch (error) {
    throw new Error(`${name}/${phase}: ${error.stack ?? error}`, { cause: error });
  } finally {
    renderer.destroy();
    for (const buffer of owned) buffer.destroy();
    await content.close();
    assert.equal(content.evidence().imageMetadataBytes, 0);
  }
}

export const runGeometryReconstructionCornell = () =>
  runRelease("Cornell", "/.local/virtual-geometry-rebuild-20261108-01/cornell-01/release", true);
export const runGeometryReconstructionVenice = () =>
  runRelease("Venice", "/.local/build/geometry-reconstruction/venice-20261107-01/release");
export const runGeometryReconstructionDungeon = () =>
  runRelease("Dungeon", "/.local/virtual-geometry-rebuild-20261108-01/small-02/dungeon");
export const runGeometryReconstructionDungeonEffects = () =>
  runRelease("Dungeon AO/SSSR/VSM", "/.local/virtual-geometry-rebuild-20261108-01/small-02/dungeon", false, false, false, { effects: true });
export const runGeometryReconstructionDungeonPortable = async () => {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const device = await adapter.requestDevice({ requiredFeatures: ["core-features-and-limits", "indirect-first-instance",
    "texture-formats-tier1", "texture-compression-bc"], requiredLimits: {
    maxStorageBuffersPerShaderStage: 16, maxSampledTexturesPerShaderStage: 19,
    maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
    maxBufferSize: adapter.limits.maxBufferSize,
    maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage } });
  try {
    assert.equal(device.features.has("primitive-index"), false);
    return await runRelease("Dungeon portable topology", "/.local/virtual-geometry-rebuild-20261108-01/small-02/dungeon", false, false, false, { device, adapter });
  } finally { device.destroy(); }
};
export const runGeometryReconstructionDungeon1080 = () =>
  runRelease(
    "Dungeon 1080p",
    "/.local/virtual-geometry-rebuild-20261108-01/small-02/dungeon",
    false,
    false,
    true
  );
export const runGeometryReconstructionCornellQuery = () =>
  runRelease(
    "Cornell exact Query/GI",
    "/.local/virtual-geometry-rebuild-20261108-01/cornell-01/release",
    false,
    true
  );
