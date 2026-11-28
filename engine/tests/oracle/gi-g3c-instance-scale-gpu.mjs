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
 * G3c Hard Gate #4 (`gi-g3c-instance-scale`):
 * Verifies the G3c > 512 multi-dispatch LBVH top-level builder (30-bit Morton + 4-pass 8-bit
 * Radix Sort + leaf write + bottom-up level refit) through the production Renderer at
 * 600 instances and 2,048 instances (both exceeding `GI_SCENE_FAST_TOP_LIMIT = 512`):
 *   1. `worldReady === true` and `capacityFailure === null`;
 *   2. `worldSdf.instanceOverflowGenerations === 0` (SDF composition runs without skipping);
 *   3. Screen probes become live (`screens >= 1`, `screenBytes > 0`);
 *   4. Zero WebGPU validation errors and clean disposal.
 */

const WIDTH = 512;
const HEIGHT = 288;
const SKY = [0.22, 0.30, 0.45];
const SUN_DIR = (() => {
  const v = [-0.5, 0.85, 0.15];
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
})();
const SUN_IRRADIANCE = [3.0, 2.9, 2.7];

function matte(albedo) {
  const mat = new StandardMaterial();
  mat.roughness_factor = 1;
  mat.metallic_factor = 0;
  mat.specular_factor = 0;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

async function runScaleCase(instanceCount) {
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

    const mat = matte([0.5, 0.5, 0.5]);
    scene.add(boxMesh(geometry, mat, [-25, -0.2, -25], [25, 0, 25]));

    // Populate (instanceCount - 1) small boxes in a compact grid inside the GI lease window
    const cols = Math.ceil(Math.sqrt(instanceCount));
    const spacing = 0.65;
    const half = (cols * spacing) * 0.5;
    for (let i = 0; i < instanceCount - 1; i++) {
      const gx = i % cols;
      const gz = Math.floor(i / cols);
      const x = gx * spacing - half;
      const z = gz * spacing - half;
      const y = 0.25 + ((i * 7) % 3) * 0.35;
      scene.add(boxMesh(geometry, mat, [x - 0.15, y - 0.15, z - 0.15], [x + 0.15, y + 0.15, z + 0.15]));
    }

    await renderer.prepare(scene);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.05;
    camera.far = 200;
    camera.position.set(0.0, 5.5, 10.0);
    camera.lookAt({ x: 0.0, y: 0.5, z: 0.0 });
    camera.update();

    const stepFrame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) {
          throw new Error(`frame failed (${instanceCount} inst): ${errors.join("\n")}`);
        }
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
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
        throw new Error(`GI never became live at ${instanceCount} instances: ${JSON.stringify(giState)}`);
      }
    }
    for (let i = 0; i < 20; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    giState = renderer.globalIlluminationEvidence(scene);

    return {
      instanceCount,
      worldReady: giState.worldReady,
      capacityFailure: giState.capacityFailure,
      instanceOverflowGenerations: giState.worldSdf?.instanceOverflowGenerations ?? -1,
      screens: giState.screens,
      worldBytes: giState.worldBytes,
      errors,
    };
  } finally {
    renderer.destroy();
  }
}

export async function runGiG3cInstanceScaleGpu() {
  const results = [];
  for (const count of [600, 2048]) {
    results.push(await runScaleCase(count));
  }
  const passed = results.every(
    (r) =>
      r.worldReady === true &&
      r.capacityFailure === null &&
      r.instanceOverflowGenerations === 0 &&
      r.screens >= 1 &&
      r.errors.length === 0
  );
  const summary = { passed, cases: results };
  assert.ok(passed, `gi-g3c-instance-scale failed: ${JSON.stringify(summary)}`);
  return summary;
}
