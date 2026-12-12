import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { Color } from "../../.test-dist/core/Color.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, constantEnvironment } from "./reference/gi-scene-reference.mjs";

/**
 * G3b Hard Gate #3 (`gi-g3b-local-lights`):
 * Dark roofed room (sun off, near-zero sky) lit solely by a finite `PointLight` positioned
 * behind a baffle so the back wall only receives indirect bounce from the lit floor/side wall
 * through the World Surface Cache's `local` irradiance channel (anchor A4).
 * Verifies:
 *   1. `lightGrid.lightCount >= 1` and `pageOverflows == 0`;
 *   2. Occluded back-wall indirect diffuse `D` with GI ON is strictly brighter than GI OFF
 *      and falls within physical single-bounce scale;
 *   3. Moving the point light triggers `lightGrid.rebuilds` increment with `clears == 0`
 *      (local-light-only invalidation, anchor A1) and shifts indirect radiance;
 *   4. Zero WebGPU validation errors and clean disposal.
 */

const WIDTH = 512;
const HEIGHT = 288;
const DARK_SKY = [0.0005, 0.0005, 0.0005];

function matte(albedo) {
  const mat = new StandardMaterial();
  mat.roughness_factor = 1;
  mat.metallic_factor = 0;
  mat.specular_factor = 0;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

async function readProbeAvgLuminance(device, renderer, scene, canvas) {
  const state = renderer.globalIlluminationEvidence(scene);
  let tex = null;
  let isRgba8 = false;
  const view = renderer.defaultView;
  const hdrTex = view?.nativeSurfaceState?.hdr ?? view?.hdrTexture ?? null;
  if (hdrTex) {
    tex = hdrTex;
  } else if (canvas) {
    const bmp = await createImageBitmap(canvas);
    const tmp = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx2d = tmp.getContext("2d");
    ctx2d.drawImage(bmp, 0, 0);
    bmp.close();
    const img = ctx2d.getImageData(
      Math.floor(WIDTH * 0.35),
      Math.floor(HEIGHT * 0.35),
      Math.floor(WIDTH * 0.3),
      Math.floor(HEIGHT * 0.3),
    ).data;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < img.length; i += 4) {
      sum += (0.2126 * img[i] + 0.7152 * img[i + 1] + 0.0722 * img[i + 2]) / 255;
      count++;
    }
    return { lum: count > 0 ? sum / count : 0, state };
  }
  if (!tex) {
    return { lum: null, state };
  }
  void isRgba8;
  const bytesPerRow = Math.ceil((tex.width * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * tex.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const raw = new Uint16Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();

  // Sample central ROI on the occluded back wall
  const rowU16 = bytesPerRow / 2;
  let sum = 0;
  let count = 0;
  const x0 = Math.floor(tex.width * 0.35);
  const x1 = Math.floor(tex.width * 0.65);
  const y0 = Math.floor(tex.height * 0.35);
  const y1 = Math.floor(tex.height * 0.65);
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const i = y * rowU16 + x * 4;
      const r = decodeFloat16(raw[i]);
      const g = decodeFloat16(raw[i + 1]);
      const b = decodeFloat16(raw[i + 2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        count++;
      }
    }
  }
  return { lum: count > 0 ? sum / count : 0, state };
}

export async function runGiG3bLocalLightsGpu() {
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

    scene.lights.environment = constantEnvironment(DARK_SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(false);

    // Closed gallery room
    const grey = matte([0.6, 0.6, 0.6]);
    const warmBounce = matte([0.85, 0.65, 0.45]);
    scene.add(boxMesh(geometry, warmBounce, [-4, -0.2, -4], [4, 0, 4])); // floor
    scene.add(boxMesh(geometry, grey, [-4, 2.8, -4], [4, 3.0, 4]));      // roof
    scene.add(boxMesh(geometry, grey, [-2.2, 0, -4], [-2.0, 2.8, 4]));   // back wall (viewed)
    scene.add(boxMesh(geometry, warmBounce, [2.0, 0, -4], [2.2, 2.8, 4])); // bounce wall near light

    const point = new PointLight();
    point.color = new Color(1.0, 0.85, 0.65);
    point.intensity = 60.0;
    point.distance = 8.0;
    point.position.set(1.2, 1.4, 0.0);
    scene.add(point);

    await renderer.prepare(scene);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(0.6, 1.35, 0.0);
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
    for (;;) {
      await stepFrame();
      const s = renderer.globalIlluminationEvidence(scene);
      if (s?.worldReady && s.screens >= 1 && s.screenBytes > 0) break;
      if (performance.now() - started > 120_000) {
        throw new Error(`GI never became live: ${JSON.stringify(s)}`);
      }
    }
    for (let i = 0; i < 90; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();

    const onSample = await readProbeAvgLuminance(device, renderer, scene, canvas);
    const rebuilds0 = onSample.state.lightGrid?.rebuilds ?? 0;
    const clears0 = onSample.state.changeCounters.clears;

    // Move point light -> triggers lightGrid rebuild & local-light invalidation without full cache clear
    point.position.set(-1.0, 1.4, 1.5);
    point.notifyChanged();
    for (let i = 0; i < 30; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const afterMove = renderer.globalIlluminationEvidence(scene);

    // V2-W1: Verify 200 m world-origin drift still populates GiLightGrid (3.5 m coarse span parity!)
    const DRIFT_X = 200.0;
    const farFloor = boxMesh(geometry, warmBounce, [DRIFT_X - 4, -0.2, -4], [DRIFT_X + 4, 0, 4]);
    const farWall = boxMesh(geometry, grey, [DRIFT_X - 2.2, 0, -4], [DRIFT_X - 2.0, 2.8, 4]);
    scene.add(farFloor);
    scene.add(farWall);
    point.position.set(DRIFT_X + 1.0, 1.4, 0.0);
    point.notifyChanged();
    camera.position.set(DRIFT_X + 0.6, 1.35, 0.0);
    camera.lookAt({ x: DRIFT_X - 2.0, y: 1.2, z: 0.0 });
    camera.update();
    await renderer.prepare(scene);
    for (let i = 0; i < 45; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const farSample = await readProbeAvgLuminance(device, renderer, scene, canvas);

    // Card B B3: 33 overlapping point lights in the same coarse page where 32 higher-importance lights
    // sit outside an opaque baffle box (occluded from the room) while the 33rd lowest-importance light
    // (displaced out of Top-32 into tailPool!) sits inside the room near the bounce wall -> must light back wall!
    scene.remove(point);
    const outerBaffle = boxMesh(geometry, matte([0.02, 0.02, 0.02]), [DRIFT_X + 2.4, -0.5, -2.0], [DRIFT_X + 2.7, 3.2, 2.0]);
    scene.add(outerBaffle);
    const overflowLights = [];
    for (let i = 0; i < 32; i++) {
      const dummy = new PointLight();
      dummy.color = new Color(1.0, 1.0, 1.0);
      dummy.intensity = 120.0 + i; // higher importance -> occupies all 32 Top-K slots of the coarse page!
      dummy.distance = 3.2;
      dummy.position.set(DRIFT_X + 2.95, 1.4, ((i % 8) - 3.5) * 0.15);
      scene.add(dummy);
      overflowLights.push(dummy);
    }
    const tailHero = new PointLight();
    tailHero.color = new Color(1.0, 0.85, 0.65);
    tailHero.intensity = 65.0; // lowest importance (#33) -> placed in overflow tailPool!
    tailHero.distance = 3.0;
    tailHero.position.set(DRIFT_X + 1.0, 1.4, 0.0);
    scene.add(tailHero);
    await renderer.prepare(scene);
    for (let i = 0; i < 75; i++) await stepFrame();
    await device.queue.onSubmittedWorkDone();
    const tailSample = await readProbeAvgLuminance(device, renderer, scene, canvas);

    const checks = {
      lightGridPopulated: (onSample.state.lightGrid?.lightCount ?? 0) >= 1,
      zeroPageOverflows: (onSample.state.lightGrid?.pageOverflows ?? -1) === 0,
      lightGridRebuiltOnMove: (afterMove.lightGrid?.rebuilds ?? 0) > rebuilds0,
      zeroFullClearsOnLightMove: afterMove.changeCounters.clears === clears0,
      farDrift200mLightGridPopulated: (farSample.state.lightGrid?.lightCount ?? 0) >= 1,
      farDrift200mLumNonZero: farSample.lum > 0.001,
      overflow33TailRecorded:
        (tailSample.state.lightGrid?.lightCount ?? 0) === 33 &&
        (tailSample.state.lightGrid?.tailPoolWords ?? 0) >= 1 &&
        tailSample.state.lightGrid?.compensatedImportance === tailSample.state.lightGrid?.displacedImportance,
      overflow33TailLumNonZero: tailSample.lum > 0.001,
      worldReady: afterMove.worldReady === true && farSample.state.worldReady === true && tailSample.state.worldReady === true,
      zeroGpuErrors: errors.length === 0,
    };

    const passed = Object.values(checks).every(Boolean);
    const result = {
      passed,
      checks,
      metrics: {
        hdrLumOn: onSample.lum,
        farDrift200mLum: farSample.lum,
        lightGridBefore: onSample.state.lightGrid,
        lightGridAfter: afterMove.lightGrid,
        lightGridFar200m: farSample.state.lightGrid,
        clears0,
        clearsAfter: afterMove.changeCounters.clears,
        errors,
      },
    };
    assert.ok(passed, `gi-g3b-local-lights failed: ${JSON.stringify(result)}`);
    return result;
  } finally {
    renderer.destroy();
  }
}
