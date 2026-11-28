import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { ROOM_BOXES, ROOM_POSE, ROOM_SUN, ROOM_SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * Runtime GI toggle (G1 migrated lifecycle gate, no real scene).
 *
 * The synthetic room renders with G1 GI World live (lease + World SDF composed +
 * surfaceCache stepping); GI is switched off for 90 frames and on again until the
 * G1 World is live again. Every frame must submit without GPU errors, disabling GI
 * must leave zero GI owner/evidence/bytes, and toggling must not compile any
 * Native Surface / material program.
 */

const WIDTH = 1280;
const HEIGHT = 720;
const isGi = (label) => /^GI\b|GI\/|^Geometry\/(query|shared query)/.test(label);

function isG1WorldLive(gi) {
  return gi !== null && gi.leaseGeneration > 0 &&
    gi.worldSdf !== null && gi.worldSdf.backlog === 0 && gi.worldSdf.tilesComposed > 0 && gi.worldSdf.directoryRows > 0 &&
    gi.surfaceCache !== null && gi.surfaceCache.steps > 0;
}

export async function runGiToggleGpu() {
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
  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    scene.lights.environment = constantEnvironment(ROOM_SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
    for (const box of ROOM_BOXES) scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(...ROOM_POSE[0]);
    camera.lookAt({ x: ROOM_POSE[1][0], y: ROOM_POSE[1][1], z: ROOM_POSE[1][2] });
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
    const live = async (timeoutMs) => {
      const started = performance.now();
      for (;;) {
        await frame();
        const gi = renderer.globalIlluminationEvidence(scene);
        if (isG1WorldLive(gi)) {
          return Math.round(performance.now() - started);
        }
        if (performance.now() - started > timeoutMs) throw new Error(`G1 GI World never became live ${JSON.stringify(gi)}`);
      }
    };
    const firstLiveMs = await live(120000);
    for (let i = 0; i < 60; i++) await frame();
    const compiled = () => renderer.pipelinePreparationEvidence().compilations.map((c) => c.label);
    const before = compiled().length;

    renderer.setGlobalIlluminationSettings({ enabled: false });
    for (let i = 0; i < 90; i++) await frame();
    const offEvidence = renderer.globalIlluminationEvidence(scene);
    const offStage = renderer.mainFrameGraphEvidence()?.program?.stages?.includes("global-illumination") ?? false;
    renderer.setGlobalIlluminationSettings({ enabled: true });
    const relitMs = await live(120000);
    for (let i = 0; i < 30; i++) await frame();

    const added = compiled().slice(before);
    const material = added.filter((label) => !isGi(label));
    const summary = { firstLiveMs, relitMs, offEvidence, offStage, compiledDuringToggle: added.length,
      materialCompilations: material, giCompilations: added.filter(isGi), errors };
    const failures = [];
    if (errors.length) failures.push(`GPU errors: ${errors.join("; ")}`);
    if (offEvidence !== null) failures.push(`GI evidence non-null while off: ${JSON.stringify(offEvidence)}`);
    if (offStage) failures.push("GI stage still present in frame program while off");
    if (material.length) failures.push(`toggling GI compiled ${material.length} non-GI programs: ${material.slice(0, 6).join(", ")}`);
    if (failures.length) {
      const failure = new Error(`GI toggle failed:\n- ${failures.join("\n- ")}`);
      failure.oracleSummary = summary;
      throw failure;
    }
    return summary;
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI toggle teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}
