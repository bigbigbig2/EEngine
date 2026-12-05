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
 * G4a Hard Gate (`gi-g4a-rough-specular`):
 * Production Renderer with BOTH GI (`performance`) AND SSSR enabled on a 3-strip test room
 * (Tier 1 glossy r=0.08, Tier 2 mid-rough r=0.42, Tier 3 rough r=0.78) facing an off-screen
 * sunlit red wall so SSSR screen-space rays miss and trigger G4a rough-specular fallback.
 * Verifies:
 *   1. `giState.worldReady === true` and `giState.roughSpecular.ready === true`;
 *   2. `giState.roughSpecular.dispatches > 0` (G4a hook executes inside SSSR encode);
 *   3. Runtime GI toggle off -> on recovers cleanly (`roughSpecular.ready === true`, `worldReady === true`);
 *   4. Zero WebGPU validation errors and clean `renderer.destroy()`.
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

function stripMat(albedo, roughness, metallic = 0.0) {
  const mat = new StandardMaterial();
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

export async function runGiG4aRoughSpecularGpu() {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
    screenSpaceReflections: { enabled: true, maxRoughness: 0.9 },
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

    // Floor + 3 roughness strips on the viewed back wall + sunlit off-screen red wall behind camera
    scene.add(boxMesh(geometry, stripMat([0.45, 0.45, 0.45], 0.85), [-6, -0.2, -6], [6, 0, 6]));
    scene.add(boxMesh(geometry, stripMat([0.75, 0.75, 0.75], 0.08, 0.9), [-2.2, 0.1, -2.5], [-2.0, 2.5, -0.85])); // Tier 1
    scene.add(boxMesh(geometry, stripMat([0.75, 0.75, 0.75], 0.42, 0.9), [-2.2, 0.1, -0.80], [-2.0, 2.5, 0.80])); // Tier 2
    scene.add(boxMesh(geometry, stripMat([0.75, 0.75, 0.75], 0.78, 0.9), [-2.2, 0.1, 0.85], [-2.0, 2.5, 2.5]));   // Tier 3
    scene.add(boxMesh(geometry, stripMat([0.85, 0.12, 0.12], 0.95), [3.0, 0.0, -4.0], [3.2, 3.0, 4.0]));          // Off-screen red wall

    await renderer.prepare(scene);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(1.5, 1.3, 0.0);
    camera.lookAt({ x: -2.0, y: 1.2, z: 0.0 });
    camera.update();

    const stepFrame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) {
          throw new Error(`frame failed: ${errors.join("\n")}`);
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
      if (giState?.worldReady && giState.screens >= 1 && giState.roughSpecular?.ready) break;
      if (performance.now() - started > 120_000) {
        throw new Error(`GI + G4a rough specular never became live: ${JSON.stringify(giState)}`);
      }
    }
    for (let i = 0; i < 24; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const settled = renderer.globalIlluminationEvidence(scene);

    // Sample rendered pixels across the 3 metallic roughness strips (all facing the off-screen
    // sunlit red wall behind the camera under a blue sky):
    //   - Left strip  (x ~ 22%): r = 0.08 (Step 2 glossy World SDF + WRC off-screen fallback)
    //   - Center strip(x ~ 50%): r = 0.42 (Step 3 probe octahedral directional rough specular)
    //   - Right strip (x ~ 78%): r = 0.78 (Step 3 probe SH-L1 rough specular)
    const sampleCanvas = new OffscreenCanvas(WIDTH, HEIGHT);
    const sampleCtx = sampleCanvas.getContext("2d");
    sampleCtx.drawImage(canvas, 0, 0);
    const imgData = sampleCtx.getImageData(0, 0, WIDTH, HEIGHT).data;
    const meanStripRgb = (x0Frac, x1Frac) => {
      const x0 = Math.floor(WIDTH * x0Frac);
      const x1 = Math.floor(WIDTH * x1Frac);
      const y0 = Math.floor(HEIGHT * 0.35);
      const y1 = Math.floor(HEIGHT * 0.65);
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = (y * WIDTH + x) * 4;
          r += imgData[idx];
          g += imgData[idx + 1];
          b += imgData[idx + 2];
          n++;
        }
      }
      return n > 0 ? [+(r / n).toFixed(2), +(g / n).toFixed(2), +(b / n).toFixed(2)] : [0, 0, 0];
    };
    const stripRgb = {
      glossy008: meanStripRgb(0.16, 0.28),
      midRough042: meanStripRgb(0.44, 0.56),
      rough078: meanStripRgb(0.72, 0.84),
    };

    // Toggle GI off -> on and verify G4a + GI recover cleanly without black/error
    renderer.setGlobalIlluminationSettings({ enabled: false, profile: "performance", contactOcclusion: 0 });
    for (let i = 0; i < 6; i++) await stepFrame();
    renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance", contactOcclusion: 0 });
    for (let i = 0; i < 300; i++) {
      await stepFrame();
      const g = renderer.globalIlluminationEvidence(scene);
      if (g?.worldReady && g.screens >= 1 && g.roughSpecular?.ready && g.roughSpecular.dispatches > 0) break;
    }
    await device.queue.onSubmittedWorkDone();
    const afterToggle = renderer.globalIlluminationEvidence(scene);

    const checks = {
      worldReady: settled.worldReady === true,
      roughSpecularReady: settled.roughSpecular?.ready === true,
      roughSpecularDispatched: (settled.roughSpecular?.dispatches ?? 0) > 0,
      toggleRecovered:
        afterToggle?.worldReady === true &&
        afterToggle.roughSpecular?.ready === true &&
        (afterToggle.roughSpecular?.dispatches ?? 0) > 0,
      zeroGpuErrors: errors.length === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    const result = {
      passed,
      checks,
      metrics: {
        settledRoughSpec: settled.roughSpecular,
        afterToggleRoughSpec: afterToggle?.roughSpecular ?? null,
        stripRgb,
        errors,
      },
    };
    assert.ok(passed, `gi-g4a-rough-specular failed: ${JSON.stringify(result)}`);
    return result;
  } finally {
    renderer.destroy();
  }
}
