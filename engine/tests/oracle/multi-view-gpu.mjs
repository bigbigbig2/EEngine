import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";

const check = (value, message) => {
  if (!value) {
    throw new Error(message);
  }
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function pixels(device, texture) {
  const pitch = Math.ceil((texture.width * 4) / 256) * 256;
  const buffer = device.createBuffer({
    size: pitch * texture.height,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const command = device.createCommandEncoder();
  command.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: pitch }, [texture.width, texture.height]);
  device.queue.submit([command.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const result = new Uint8Array(texture.width * texture.height * 4);
  const mapped = new Uint8Array(buffer.getMappedRange());
  for (let y = 0; y < texture.height; y++) {
    result.set(mapped.subarray(y * pitch, y * pitch + texture.width * 4), y * texture.width * 4);
  }
  buffer.unmap();
  buffer.destroy();
  return result;
}

/** Current production Renderer, not a second rendering implementation. */
export async function runMultiViewGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }
  });
  const scene = new Scene();
  const material = new StandardMaterial();
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), material);
  scene.add(mesh);
  const camera = new PerspectiveCamera({ aspect: 3 });
  camera.position.set(0, 1, 4);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  const errors = [];
  const targets = [];
  try {
    await renderer.initialize();
    let device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    const target = (width, height) => {
      const texture = device.createTexture({
        size: [width, height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
      });
      targets.push(texture);
      return texture;
    };
    const a = renderer.createView({ scene, camera, target: target(48, 48) });
    const b = renderer.createView({ scene, camera, target: target(64, 32), fixedExposure: 2 });
    await renderer.prepare(scene);
    const draw = async (views) => {
      const start = renderer.frame_count;
      const submitted = renderer.frameSubmissionEvidence().submittedCount;
      for (
        const deadline = performance.now() + 60000;
        performance.now() < deadline && renderer.frame_count === start;

      ) {
        renderer.render(views);
        await tick();
      }
      check(
        renderer.frame_count === start + 1,
        `one logical multi-view frame must submit: ${JSON.stringify({ pending: renderer._scgiPending, error: String(renderer._scgiError), frame: renderer.frameSubmissionEvidence(), pipelines: renderer.pipelinePreparationEvidence() })}`
      );
      check(
        renderer.frameSubmissionEvidence().submittedCount === submitted + 1,
        "array render must issue exactly one frame submit"
      );
      await device.queue.onSubmittedWorkDone();
    };
    await draw([a, b]);
    check(camera.aspect === 3, "auto-aspect must not edit the authored Camera");
    const sa = renderer.viewStates.get(a),
      sb = renderer.viewStates.get(b);
    check(
      sa.camera.aspect === 1 && sb.camera.aspect === 2,
      "effective projection must use each output extent"
    );
    check(
      sa.exposure !== sb.exposure && sa.seed !== sb.seed && sa.targets.depth !== sb.targets.depth,
      "mutable observation owners must not alias"
    );
    const pa = await pixels(device, a.target),
      pb = await pixels(device, b.target);
    check(
      pa.some((value, i) => i % 4 !== 3 && value > 0),
      "first view must contain actual rendered color"
    );
    check(
      pb.some((value, i) => i % 4 !== 3 && value > 0),
      "second view must contain actual rendered color"
    );
    check(
      (await renderer.readExposureDiagnostics(a)).exposure === 1 &&
        (await renderer.readExposureDiagnostics(b)).exposure === 2,
      "each real GPU exposure buffer must retain its own fixed value"
    );
    await draw([b, a]);
    const qa = await pixels(device, a.target),
      qb = await pixels(device, b.target);
    check(
      pa.every((v, i) => v === qa[i]) && pb.every((v, i) => v === qb[i]),
      "swapping caller order must preserve each static output"
    );
    const referenceA = renderer.createView({ scene, camera, target: target(48, 48) });
    const referenceB = renderer.createView({ scene, camera, target: target(64, 32), fixedExposure: 2 });
    await draw(referenceA);
    await draw(referenceB);
    const ra = await pixels(device, referenceA.target),
      rb = await pixels(device, referenceB.target);
    check(
      qa.every((v, i) => v === ra[i]) && qb.every((v, i) => v === rb[i]),
      "batch outputs must match separately submitted single-View references"
    );
    referenceA.dispose();
    referenceB.dispose();
    renderer.fsr3_enabled = true;
    await draw([a, b]);
    await draw([a, b]);
    check(
      renderer.temporalHistoryEvidence(a).inputHistoryValid &&
        renderer.temporalHistoryEvidence(b).inputHistoryValid,
      "both Views must independently retain real temporal input"
    );
    const beforeA = sa.frameCount,
      beforeB = sb.frameCount;
    mesh.position.x = 0.1;
    await draw([a]);
    await draw([a, b]);
    check(
      sb.frameCount === beforeB + 1 && sa.frameCount === beforeA + 2,
      "only submitted Views advance their samples"
    );
    check(
      !renderer.temporalHistoryEvidence(b).inputHistoryValid,
      "skipped motion baseline must reset only that View"
    );
    await draw([a, b]);
    a.invalidateHistory();
    await draw([a, b]);
    check(
      !renderer.temporalHistoryEvidence(a).inputHistoryValid &&
        renderer.temporalHistoryEvidence(b).inputHistoryValid,
      "explicit Camera cut must not discard the other View's history"
    );
    b.configure({ renderScale: 0.5 });
    await draw([a, b]);
    check(
      renderer.viewStates.get(b).width === 32 && renderer.viewStates.get(b).height === 16,
      "View-local scale must resize only its internal domain"
    );
    for (const scale of [0.75, 0.5, 0.75, 0.5]) {
      const previousDepth = renderer.viewStates.get(b).targets.depth;
      const previousHzb = renderer.views.peek(b).hierarchical_z_buffer.getCurrentTexture();
      b.configure({ renderScale: scale });
      await draw([a, b]);
      await tick();
      check(
        previousDepth.isDestroyed && previousHzb.isDestroyed,
        "extent replacements must retire their old depth/HZB after the real last fence"
      );
      check(
        renderer.viewStates.get(b).targets.retired.size === 0,
        "repeated View resizing must not accumulate fence-complete attachments"
      );
    }
    renderer.setSurfaceCacheGiSettings({ enabled: true, gather: true });
    await draw([a, b]);
    await draw([a, b]);
    const gi = renderer.worldStates.get(scene).scgi;
    check(
      gi && gi.screens.size === 2 && gi.runtime.sampleSerial === 2,
      "one shared GI world sample per logical frame with private screen gathers"
    );
    check(
      gi.screens.get(renderer.views.peek(a)).gather !== gi.screens.get(renderer.views.peek(b)).gather,
      "GI screen history must not alias between Views"
    );
    let unchanged = 0;
    let queryScene = gi.scenes.current;
    for (let frame = 0; frame < 24 && unchanged < 3; frame++) {
      await draw([a,b]);
      unchanged = queryScene === gi.scenes.current ? unchanged + 1 : 0;
      queryScene = gi.scenes.current;
    }
    check(unchanged === 3, "world query/material publication must settle before PSO reuse assertion");
    const estimator = gi.estimator;
    const retired = [];
    const retire = gi.retireEstimator.bind(gi);
    gi.retireEstimator = () => {
      retired.push(new Error("world transport retirement").stack);
      return retire();
    };
    const refresh = estimator.refresh.bind(estimator);
    let rejectedRefresh;
    estimator.refresh = (input) => {
      const accepted = refresh(input);
      if (!accepted) rejectedRefresh = {
        scene: input.scene === estimator.input.scene,
        physical: input.physical === estimator.input.physical,
        environment: input.environment === estimator.input.environment,
        lights: input.lights.buffer_data === estimator.lightBuffer
      };
      return accepted;
    };
    const gatherA = gi.screens.get(renderer.views.peek(a)).gather;
    const gatherB = gi.screens.get(renderer.views.peek(b)).gather;
    for (const views of [
      [b, a],
      [a, b],
      [b, a]
    ]) {
      await draw(views);
      check(gi.estimator === estimator, "View ordering/extents must not rebuild world transport PSOs: " +
        JSON.stringify({retired,rejectedRefresh,key:gi.estimatorKey,planMatches:estimator.matchesPlan(gi.runtime.currentPlan)}));
      check(
        gi.screens.get(renderer.views.peek(a)).gather === gatherA &&
          gi.screens.get(renderer.views.peek(b)).gather === gatherB,
        "View ordering must retain both independent committed Gather owners"
      );
    }
    gi.retireEstimator = retire;
    estimator.refresh = refresh;
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    await draw([a, b]);
    await draw([a, b]);
    check(
      renderer.viewStates.get(a).reflection !== renderer.viewStates.get(b).reflection,
      "SSSR history must have an independent View owner"
    );
    const tiledTarget = target(96, 48);
    const left = renderer.createView({
      scene,
      camera,
      target: tiledTarget,
      viewport: { x: 0, y: 0, width: 48, height: 48 },
      jitter: false,
      temporal: false
    });
    const right = renderer.createView({
      scene,
      camera,
      target: tiledTarget,
      viewport: { x: 48, y: 0, width: 48, height: 48 },
      jitter: false,
      temporal: false,
      fixedExposure: 2
    });
    await draw([right, left]);
    const tiled = await pixels(device, tiledTarget);
    check(
      tiled.some((v, i) => i % 4 !== 3 && Math.floor(i / 4) % 96 < 48 && v > 0) &&
        tiled.some((v, i) => i % 4 !== 3 && Math.floor(i / 4) % 96 >= 48 && v > 0),
      "disjoint viewports must both survive on a shared borrowed target"
    );
    left.dispose();
    right.dispose();
    const canvasA = renderer.createView({
      scene,
      camera,
      target: new OffscreenCanvas(32, 24),
      temporal: false
    });
    const canvasB = renderer.createView({
      scene,
      camera,
      target: new OffscreenCanvas(24, 32),
      temporal: false
    });
    await draw([canvasA, canvasB]);
    check(
      renderer.viewStates.get(canvasA).width === 32 && renderer.viewStates.get(canvasB).height === 32,
      "two canvas targets must keep independent extent and presentation resources"
    );
    // A later View can compile/allocate asynchronously after an earlier canvas
    // has encoded. Force that boundary across real presentation ticks.
    const viewGi = renderer.worldStates.get(scene).scgi;
    const originalPrepare = viewGi.prepare;
    let delayedCanvas = false;
    viewGi.prepare = function (input) {
      const prepared = originalPrepare.call(this, input);
      if (input.view === renderer.views.peek(canvasB)) {
        delayedCanvas = true;
        return Promise.resolve(prepared).then(async (frame) => {
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return frame;
        });
      }
      return prepared;
    };
    await draw([canvasA, canvasB]);
    viewGi.prepare = originalPrepare;
    check(
      delayedCanvas && !renderer.deviceLost,
      "deferred canvas presentation survives a later cold View across RAF"
    );
    canvasA.dispose();
    canvasB.dispose();
    const otherScene = new Scene();
    const otherMesh = new Mesh(mesh.geometry, material);
    otherMesh.position.x = -0.1;
    otherScene.add(otherMesh);
    const otherView = renderer.createView({
      scene: otherScene,
      camera,
      target: target(32, 32),
      temporal: false
    });
    await renderer.prepare(otherScene);
    await draw([a, otherView]);
    check(
      renderer.worldStates.get(scene) !== renderer.worldStates.get(otherScene),
      "different worlds must not overwrite GI/VSM ownership"
    );
    otherScene.dispose();
    check(otherView.disposed, "Scene disposal must unbind its View");
    check(
      mesh.geometry === otherMesh.geometry && !scene.disposed,
      "Scene disposal must not dispose another world or shared content"
    );
    await renderer.releaseScene(otherScene);
    check(
      !renderer.worldStates.has(otherScene) && !renderer.graphics.render_world.runtime(otherScene),
      "Scene disposal must join actual device publication retirement"
    );
    const floatTarget = device.createTexture({
      size: [64, 32],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    targets.push(floatTarget);
    b.configure({ target: floatTarget });
    await draw([a, b]);
    check(
      renderer.viewStates.get(b).format === "rgba16float",
      "target format change must admit the new Present pipeline before encoding"
    );
    renderer.setFixedExposure(3, b);
    await draw([a, b]);
    check(
      (await renderer.readExposureDiagnostics(b)).exposure === 3 &&
        (await renderer.readExposureDiagnostics(a)).exposure === 1,
      "explicit exposure edits must not write the other View's GPU exposure"
    );
    const createCommand = renderer._frameCoordinator.createCommand;
    const forced = new Error("multi-view pre-submit abort");
    const counts = [renderer.viewStates.get(a).frameCount, renderer.viewStates.get(b).frameCount];
    let aborted = false;
    renderer._frameCoordinator.createCommand = (graphics, label) => {
      const command = createCommand(graphics, label);
      command.onBeforeFinish.addOne(() => {
        throw forced;
      });
      return command;
    };
    try {
      for (const deadline = performance.now() + 60000; !aborted && performance.now() < deadline; ) {
        try {
          renderer.render([a, b]);
        } catch (error) {
          if (error !== forced) {
            throw error;
          }
          aborted = true;
        }
        if (!aborted) {
          await tick();
        }
      }
    } finally {
      renderer._frameCoordinator.createCommand = createCommand;
    }
    check(
      aborted &&
        renderer.viewStates.get(a).frameCount === counts[0] &&
        renderer.viewStates.get(b).frameCount === counts[1],
      "an aborted batch must not advance either View history"
    );
    await draw([a, b]);
    check(
      renderer.viewStates.get(a).frameCount === counts[0] + 1 &&
        renderer.viewStates.get(b).frameCount === counts[1] + 1,
      "the complete multi-View frame must be retryable after abort"
    );
    const available = renderer.onFrameAvailable;
    device.destroy();
    await device.lost;
    check(
      (await renderer.recoverAfterDeviceLoss()) === renderer && renderer.onFrameAvailable === available,
      "recovery must retain the Renderer facade and View descriptors"
    );
    device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    a.configure({ target: target(48, 48) });
    b.configure({ target: target(64, 32) });
    await draw([a, b]);
    check(
      !a.disposed && !b.disposed && !renderer.temporalHistoryEvidence(a).inputHistoryValid,
      "device replacement must rebuild private resources without inventing history"
    );
    check(
      (await renderer.readExposureDiagnostics(b)).exposure === 3,
      "device recovery must preserve authored fixed exposure rather than the old GPU history"
    );
    a.dispose();
    await draw([b]);
    check(!renderer.viewStates.has(a), "disposed View must leave lookup");
    check(
      !b.disposed && b.target.width === 64,
      "disposing a View must not dispose another observation or borrowed targets"
    );
    const reused = renderer.createView({ scene, camera, target: a.target, temporal: false });
    await draw([b, reused]);
    reused.dispose();
    await tick();
    check(errors.length === 0, errors.join("\n"));
    return {
      pass: true,
      sharedCamera: true,
      independentTargets: true,
      oneSubmit: true,
      orderIndependent: true,
      skippedView: true,
      dispose: true,
      temporalIsolation: true,
      giWorldShared: true,
      giScreenIsolated: true,
      reflections: true,
      abortRetry: true,
      sharedTargetViewports: true,
      offscreenCanvases: true,
      distinctWorlds: true,
      sceneDispose: true,
      boundedResizeRetirement: true,
      borrowedTargetReuse: true,
      recovery: true
    };
  } finally {
    renderer.destroy();
    for (const texture of targets) {
      texture.destroy();
    }
  }
}
