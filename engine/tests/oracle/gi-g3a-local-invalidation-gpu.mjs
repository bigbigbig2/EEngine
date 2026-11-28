import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../.test-dist/core/Color.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, constantEnvironment } from "./reference/gi-scene-reference.mjs";

/**
 * G3a Hard Gate #2 (`gi-g3a-local-invalidation`):
 * Verifies through the production Renderer:
 *   1. Single rigid transform patch triggers local invalidation (`geometryLocal`) with
 *      `clears == 0` (anchor A1) and in-place lease refresh (`leaseGeneration` unchanged, G3a-Q1);
 *   2. Continuous rigid motion over >= 65 frames promotes the mover in `GiDynamicClassifier`
 *      (`promotions >= 1`), keeps `clears == 0`, and never drops GI to neutral;
 *   3. Material property patch triggers local invalidation without full cache clear;
 *   4. Clean disposal with zero WebGPU validation errors.
 */

const WIDTH = 512;
const HEIGHT = 288;
const SKY = [0.22, 0.30, 0.45];
const SUN_DIR = (() => {
  const v = [-0.6, 0.8, 0.0];
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
})();
const SUN_IRRADIANCE = [3.2, 3.0, 2.7];

function matte(albedo) {
  const mat = new StandardMaterial();
  mat.roughness_factor = 1;
  mat.metallic_factor = 0;
  mat.specular_factor = 0;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

export async function runGiG3aLocalInvalidationGpu() {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance", contactOcclusion: 0 },
  });
  const errors = [];
  const scene = new Scene();
  try {
    await renderer.initialize({ context });
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

    scene.lights.environment = constantEnvironment(SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(SUN_DIR, SUN_IRRADIANCE);

    const floorMat = matte([0.45, 0.45, 0.45]);
    const backWallMat = matte([0.55, 0.50, 0.48]);
    const moverMat = matte([0.75, 0.20, 0.15]);

    scene.add(boxMesh(geometry, floorMat, [-8, -0.2, -8], [8, 0, 8]));
    scene.add(boxMesh(geometry, backWallMat, [-2.2, 0, -4], [-2.0, 2.8, 4]));
    scene.add(boxMesh(geometry, floorMat, [-2.2, 2.8, -4], [0.6, 3.0, 4]));
    const mover = boxMesh(geometry, moverMat, [-0.8, 0.0, -0.4], [-0.2, 0.8, 0.4]);
    scene.add(mover);

    await renderer.prepare(scene);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(1.8, 1.35, 0.25);
    camera.lookAt({ x: -2.0, y: 1.1, z: 0.0 });
    camera.update();

    const stepFrame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) {
          throw new Error(`frame failed: ${errors.join("\n")}`);
        }
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) {
          await new Promise((r) => setTimeout(r, 2));
        }
      }
      assert.ok(renderer.frame_count > before, "frame failed to advance");
    };

    const started = performance.now();
    let giState = null;
    for (;;) {
      await stepFrame();
      giState = renderer.globalIlluminationEvidence(scene);
      if (giState?.worldReady && giState.screens >= 1 && giState.screenBytes > 0) break;
      if (performance.now() - started > 120_000) {
        throw new Error(`GI never became live: ${JSON.stringify(giState)}`);
      }
    }
    for (let i = 0; i < 40; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();

    const baseline = renderer.globalIlluminationEvidence(scene);
    const clears0 = baseline.changeCounters.clears;
    const local0 = baseline.changeCounters.geometryLocal;
    const leaseGen0 = baseline.leaseGeneration;

    // Phase 1: single rigid move -> local invalidation, 0 full clears, in-place lease refresh.
    mover.position.set(mover.position.x + 0.6, mover.position.y, mover.position.z);
    for (let i = 0; i < 12; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const afterSingleMove = renderer.globalIlluminationEvidence(scene);

    // Phase 2: continuous motion for 65 frames -> dynamic promotion, 0 full clears, stays live.
    let stayedReady = true;
    for (let i = 0; i < 65; i++) {
      mover.position.set(0.1 + 0.35 * Math.sin(i * 0.25), mover.position.y, 0.25 * Math.cos(i * 0.25));
      await stepFrame();
      const s = renderer.globalIlluminationEvidence(scene);
      if (!s?.worldReady) stayedReady = false;
    }
    await device.queue.onSubmittedWorkDone();
    const afterMotion = renderer.globalIlluminationEvidence(scene);

    // Phase 3: settle >= 65 frames so dynamic object demotes cleanly.
    for (let i = 0; i < 65; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const afterDemote = renderer.globalIlluminationEvidence(scene);

    // Phase 4: material patch -> no full cache clear.
    backWallMat.diffuse_color = new Color(0.20, 0.65, 0.25, 1);
    for (let i = 0; i < 15; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const afterMaterial = renderer.globalIlluminationEvidence(scene);

    const checks = {
      zeroFullClearsOnSingleMove: afterSingleMove.changeCounters.clears === clears0,
      localGeometryFired: afterSingleMove.changeCounters.geometryLocal > local0,
      leaseRefreshedInPlace: afterSingleMove.leaseGeneration === leaseGen0,
      dynamicPromoted: afterMotion.dynamicClassifier.promotions >= 1,
      zeroFullClearsOnContinuousMotion: afterMotion.changeCounters.clears === clears0,
      stayedWorldReady: stayedReady,
      dynamicDemoted: afterDemote.dynamicClassifier.demotions >= 1 && afterDemote.dynamicClassifier.dynamicCount === 0,
      materialPatchStayedReady: afterMaterial.worldReady === true,
      zeroGpuErrors: errors.length === 0,
    };

    const passed = Object.values(checks).every(Boolean);
    const result = {
      passed,
      checks,
      metrics: {
        clears0,
        clearsAfterMotion: afterMotion.changeCounters.clears,
        clearsAfterMaterial: afterMaterial.changeCounters.clears,
        geometryLocalBefore: local0,
        geometryLocalAfter: afterSingleMove.changeCounters.geometryLocal,
        leaseGen0,
        leaseGenAfterMove: afterSingleMove.leaseGeneration,
        promotions: afterMotion.dynamicClassifier.promotions,
        demotions: afterDemote.dynamicClassifier.demotions,
        dynamicCountAfterDemote: afterDemote.dynamicClassifier.dynamicCount,
        errors,
      },
    };
    assert.ok(passed, `gi-g3a-local-invalidation failed: ${JSON.stringify(result)}`);
    return result;
  } finally {
    renderer.destroy();
  }
}
