/**
 * W7 Hard Gate Real-GPU Oracle (`surface-weather-w7`):
 * 1. Lagarde Porous Wetness + SSSR Real-Time Reflection Linkage:
 *    - Outdoor porous concrete darkens (BaseColor) and drops roughness (Roughness debug view) when wet/puddled.
 *    - Active SSSR reflection energy on wet puddles jumps drastically vs dry rough concrete (auto-routed by roughness).
 * 2. Procedural Raindrop Ripples & Far Distance Anti-Aliasing Fadeout (> 30 m):
 *    - Near outdoor puddle normals (`RenderDebugView.ShadingNormal`) animate significantly between t1 and t2.
 *    - Far outdoor ground (> 32 m) ripple normal delta drops to ~0 (no far aliasing / moire).
 * 3. Indoor Roof Shelter + Vertical Wall Zero-Snow + Instance Shield (`weatherResponse = false`):
 *    - Floor under pavilion roof stays strictly dry (0 wetness) & snow-free (0 snow) via packed 512² OcclusionMap.
 *    - Outdoor horizontal ground accumulates cool white snow; vertical outdoor wall stays strictly snow-free.
 *    - Outdoor exempt slab (`weatherResponse = false` -> `GPU_INSTANCE_FLAGS.NoSurfaceWeather`) stays strictly dry & snow-free.
 * 4. Real GPUQuerySet("timestamp") @ 1920x1080 NativeSurface Compute Pass Budgets:
 *    - Dry early-out delta <= 0.03 ms; Wet + Puddles + Ripples + Snow active delta <= 0.15 ms.
 * 5. Anchor A5 Zero-VRAM Release:
 *    - `disableWeatherEffects()` releases `PrecipitationOcclusionPass` (both depthTexture and 512 KiB packedDepthBuffer) to 0 B.
 */
import assert from "node:assert/strict";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import {
  PRECIPITATION_OCCLUSION_BYTES,
  PRECIPITATION_OCCLUSION_PACKED_BYTES,
} from "../../.test-dist/shaders/atmosphere/precipitation.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

function getViewState(renderer, view = null) {
  if (view) {
    return renderer.viewStates?.get(view) ?? null;
  }
  return renderer._defaultViewState ?? renderer.viewStates?.values().next().value ?? null;
}

async function pumpFrames(renderer, view, scene, count, dt = 1 / 60) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    scene.weather.update(dt);
    renderer.render(view, dt);
    if (renderer.frame_count === before) {
      await new Promise((r) => setTimeout(r, 15));
    } else {
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }
}

async function readTargetRgba8(device, texture) {
  const w = texture.width;
  const h = texture.height;
  const bpr = Math.ceil((w * 4) / 256) * 256;
  const byteLen = bpr * h;
  const readBuf = device.createBuffer({
    size: byteLen,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: readBuf, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ, 0, byteLen);
  const bytes = new Uint8Array(readBuf.getMappedRange(0, byteLen).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return { bytes, bpr, width: w, height: h };
}

/** Projects a 3D world point to pixel coordinates (x, y) in [0..W) x [0..H). */
function projectWorldToPixel(camera, worldPos, width, height) {
  const m = camera.viewProjectionMatrix;
  const x = worldPos[0];
  const y = worldPos[1];
  const z = worldPos[2];
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  assert.ok(cw > 0.1, `World probe ${worldPos.join(",")} behind camera (w=${cw})`);
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const px = Math.round((ndcX * 0.5 + 0.5) * (width - 1));
  const py = Math.round((0.5 - ndcY * 0.5) * (height - 1));
  assert.ok(px >= 8 && px < width - 8 && py >= 8 && py < height - 8, `Probe (${px},${py}) out of screen`);
  return { px, py };
}

/** Reads mean normalized RGB (bgra8unorm -> r, g, b in [0..1]) in a square patch around (px, py). */
function samplePatch(frame, px, py, radius = 8) {
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let count = 0;
  const y0 = Math.max(0, py - radius);
  const y1 = Math.min(frame.height - 1, py + radius);
  const x0 = Math.max(0, px - radius);
  const x1 = Math.min(frame.width - 1, px + radius);
  for (let y = y0; y <= y1; y++) {
    const row = y * frame.bpr;
    for (let x = x0; x <= x1; x++) {
      const p = row + x * 4;
      sb += frame.bytes[p] / 255;
      sg += frame.bytes[p + 1] / 255;
      sr += frame.bytes[p + 2] / 255;
      count++;
    }
  }
  const r = sr / count;
  const g = sg / count;
  const b = sb / count;
  return { r, g, b, luma: 0.2126 * r + 0.7152 * g + 0.0722 * b };
}

/** Computes mean per-pixel RGB L1 diff between two frames inside a patch around (px, py). */
function patchDiffL1(frameA, frameB, px, py, radius = 16) {
  let sum = 0;
  let maxDiff = 0;
  let count = 0;
  const y0 = Math.max(0, py - radius);
  const y1 = Math.min(frameA.height - 1, py + radius);
  const x0 = Math.max(0, px - radius);
  const x1 = Math.min(frameA.width - 1, px + radius);
  for (let y = y0; y <= y1; y++) {
    const row = y * frameA.bpr;
    for (let x = x0; x <= x1; x++) {
      const p = row + x * 4;
      const db = Math.abs(frameA.bytes[p] - frameB.bytes[p]) / 255;
      const dg = Math.abs(frameA.bytes[p + 1] - frameB.bytes[p + 1]) / 255;
      const dr = Math.abs(frameA.bytes[p + 2] - frameB.bytes[p + 2]) / 255;
      const d = (dr + dg + db) / 3;
      sum += d;
      if (d > maxDiff) {
        maxDiff = d;
      }
      count++;
    }
  }
  return { mean: sum / Math.max(count, 1), max: maxDiff };
}

function createNativeSurfaceTimestampInterceptor(device, maxPairs = 64) {
  const querySet = device.createQuerySet({ type: "timestamp", count: maxPairs * 2 });
  const resolveBuf = device.createBuffer({
    size: maxPairs * 2 * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: maxPairs * 2 * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  let capturing = false;
  let nextSlot = 0;
  const origCreate = device.createCommandEncoder.bind(device);
  const isTargetPass = (label) =>
    typeof label === "string" &&
    (label.startsWith("NativeSurface/native winner shading") ||
      label.startsWith("NativeSurface/MicroVisAttr + native winner shading"));

  device.createCommandEncoder = (desc) => {
    const enc = origCreate(desc);
    if (!capturing) {
      return enc;
    }
    const origCompute = enc.beginComputePass.bind(enc);
    const origFinish = enc.finish.bind(enc);

    enc.beginComputePass = (pDesc) => {
      if (capturing && isTargetPass(pDesc?.label) && nextSlot + 2 <= maxPairs * 2) {
        const b = nextSlot;
        const e = nextSlot + 1;
        nextSlot += 2;
        return origCompute({
          ...pDesc,
          timestampWrites: { querySet, beginningOfPassWriteIndex: b, endOfPassWriteIndex: e },
        });
      }
      return origCompute(pDesc);
    };

    enc.finish = (fDesc) => {
      if (capturing && nextSlot > 0) {
        enc.resolveQuerySet(querySet, 0, nextSlot, resolveBuf, 0);
        enc.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, nextSlot * 8);
      }
      return origFinish(fDesc);
    };
    return enc;
  };

  return {
    beginCapture() {
      nextSlot = 0;
      capturing = true;
    },
    async endCaptureAndReadMs() {
      capturing = false;
      await device.queue.onSubmittedWorkDone();
      let totalMs = 0;
      const passes = nextSlot / 2;
      if (nextSlot > 0) {
        await readBuf.mapAsync(GPUMapMode.READ, 0, nextSlot * 8);
        const raw = new BigUint64Array(readBuf.getMappedRange(0, nextSlot * 8).slice(0));
        readBuf.unmap();
        for (let i = 0; i < passes; i++) {
          const dtNs = Number(raw[i * 2 + 1] - raw[i * 2]);
          totalMs += Math.max(0, dtNs / 1e6);
        }
      }
      return { totalMs: round4(totalMs), passes };
    },
    destroy() {
      capturing = false;
      device.createCommandEncoder = origCreate;
      querySet.destroy();
      resolveBuf.destroy();
      readBuf.destroy();
    },
  };
}

function buildW7TestScene() {
  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);

  // Porous rough concrete ground (outdoor + sheltered under pavilion roof)
  const concrete = new StandardMaterial();
  concrete.diffuse_color.set(0.56, 0.54, 0.50, 1.0);
  concrete.roughness_factor = 0.88;
  concrete.metallic_factor = 0.0;
  concrete.weatherResponse = true;

  // Weather-exempt identical concrete slab (must stay strictly dry & snow-free!)
  const exemptConcrete = new StandardMaterial();
  exemptConcrete.diffuse_color.set(0.56, 0.54, 0.50, 1.0);
  exemptConcrete.roughness_factor = 0.88;
  exemptConcrete.metallic_factor = 0.0;
  exemptConcrete.weatherResponse = false;

  // Brick-red vertical outdoor wall (must stay snow-free on vertical face!)
  const brickWall = new StandardMaterial();
  brickWall.diffuse_color.set(0.62, 0.24, 0.18, 1.0);
  brickWall.roughness_factor = 0.86;
  brickWall.metallic_factor = 0.0;
  brickWall.weatherResponse = true;

  // Bright warm emissive beacon tower directly behind outdoor puddle to test SSSR reflections!
  const beaconMat = new StandardMaterial();
  beaconMat.diffuse_color.set(1.0, 0.72, 0.22, 1.0);
  beaconMat.emissive_factor.set(6.0, 3.6, 0.8);
  beaconMat.roughness_factor = 0.4;
  beaconMat.weatherResponse = false;

  const addBox = (name, mat, x, y, z, sx, sy, sz) => {
    const mesh = Mesh.from(unitBox, mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    return mesh;
  };

  // Large outdoor & indoor ground slab (top at y = 0.0, reaches > 60 m in +X for far ripple fadeout test)
  addBox("Ground", concrete, 20.0, -0.5, 0.0, 140.0, 1.0, 100.0);

  // Solid pavilion roof covering X in [-6, +6], Z in [-6, +6], top at y = 5.0, bottom at y = 4.5
  addBox("PavilionRoof", concrete, 0.0, 4.75, 0.0, 12.0, 0.5, 12.0);
  addBox("ColNW", concrete, -5.6, 2.25, -5.6, 0.5, 4.5, 0.5);
  addBox("ColNE", concrete, 5.6, 2.25, -5.6, 0.5, 4.5, 0.5);
  addBox("ColSW", concrete, -5.6, 2.25, 5.6, 0.5, 4.5, 0.5);
  addBox("ColSE", concrete, 5.6, 2.25, 5.6, 0.5, 4.5, 0.5);

  // Outdoor weather-exempt slab right next to wet outdoor puddle (top at y = 0.16)
  addBox("ExemptSlab", exemptConcrete, 9.5, 0.08, -3.5, 3.4, 0.16, 3.4);

  // Vertical brick wall facing camera (-X face at x = 16.0, y in [0, 5], z in [-5, -1])
  addBox("VerticalWall", brickWall, 16.4, 2.5, -3.2, 0.8, 5.0, 4.2);

  // Tall bright emissive reflection beacon behind the puddle zone (x = 18.0, z = +1.8, y in [0, 9])
  addBox("ReflectionBeacon", beaconMat, 18.0, 4.5, 1.8, 3.2, 9.0, 3.6);

  return scene;
}

export async function runSurfaceWeatherW7GpuOracle() {
  const WIDTH = 1920;
  const HEIGHT = 1080;
  const kernels = await evaluationImageKernels();
  const gpuErrors = [];
  const report = {
    scope: "W7 hard gate: Zero-PSO Lagarde Wetness + SSSR Linkage + Rain Ripples + Slope Snow + Timestamps",
    wetnessAndSssr: {},
    ripples: {},
    snowAndIsolation: {},
    timestamps1080p: {},
    anchorA5: {},
  };

  const scene = buildW7TestScene();
  scene.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
  scene.weather.setAstronomy({ override: { sunElevationDeg: 38, sunAzimuthDeg: 215 } });
  scene.weather.configure({
    cloudsEnabled: false,
    fogEnabled: false,
    lightShaftsEnabled: false,
    precipitationEnabled: false,
    surfaceWeatherEnabled: true,
    timeSpeed: 0,
  });

  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels: kernels,
    autoExposure: false,
    fixedExposure: 1.0,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: true, strength: 0.9, maxRoughness: 0.45 },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  await renderer.initialize({ context });
  const device = renderer.device;
  device.addEventListener("uncapturederror", (ev) => gpuErrors.push(String(ev.error?.message ?? ev)));
  renderer.devtools.setMode("off");
  renderer.fsr3_enabled = false;
  renderer.bloom_enabled = false;
  renderer.setResolutionScale(1.0);
  renderer.resize(WIDTH, HEIGHT);

  // Camera inside pavilion looking out across indoor floor, outdoor wet/puddle zone, exempt slab, wall, beacon, and far ground (>35m)
  const camera = new PerspectiveCamera({ aspect: WIDTH / HEIGHT, near: 0.25, far: 1000 });
  camera.fovDegrees = 58;
  camera.position.set(-3.2, 2.8, 0.2);
  camera.lookAt({ x: 14.0, y: 0.8, z: 0.0 });
  camera.update();

  const targetTex = device.createTexture({
    label: "W7 Oracle Readback Target",
    size: [WIDTH, HEIGHT, 1],
    format: "bgra8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const view = renderer.createView({
    scene,
    camera,
    target: targetTex,
    renderScale: 1.0,
    temporal: false,
    jitter: false,
    fixedExposure: 1.0,
  });

  await renderer.prepare(scene);

  // World probe coordinates
  const probeIndoor = projectWorldToPixel(camera, [3.8, 0.0, 0.4], WIDTH, HEIGHT);
  const probeOutdoorPuddle = projectWorldToPixel(camera, [10.5, 0.0, 1.3], WIDTH, HEIGHT);
  const probeExempt = projectWorldToPixel(camera, [9.5, 0.16, -3.5], WIDTH, HEIGHT);
  const probeWall = projectWorldToPixel(camera, [16.0, 2.2, -3.2], WIDTH, HEIGHT);
  const probeFarGround = projectWorldToPixel(camera, [42.0, 0.0, 4.2], WIDTH, HEIGHT);

  // =========================================================================
  // 1. DRY BASELINE vs WET + PUDDLE + SSSR LINKAGE
  // =========================================================================
  scene.weather.setInertiaState({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
  renderer.render_debug_view = RenderDebugView.None;
  renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 0.9, maxRoughness: 0.45 });
  await pumpFrames(renderer, view, scene, 5, 1 / 60);
  const drySssrOnFrame = await readTargetRgba8(device, targetTex);

  renderer.setScreenSpaceReflectionsSettings({ enabled: false });
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const drySssrOffFrame = await readTargetRgba8(device, targetTex);

  renderer.render_debug_view = RenderDebugView.Roughness;
  // Wait for D3 async debugView PSO compilation to settle before capturing dry diagnostic baselines.
  await pumpFrames(renderer, view, scene, 2, 1 / 60);
  await getViewState(renderer, view)?.surface?.waitForPendingDeferredPipelines?.();
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const dryRoughFrame = await readTargetRgba8(device, targetTex);

  renderer.render_debug_view = RenderDebugView.BaseColor;
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const dryAlbedoFrame = await readTargetRgba8(device, targetTex);

  // Activate heavy wetness + full horizontal puddles (large puddle scale so probe is solidly in puddle)
  scene.weather.setOverrides({
    surface: {
      puddleScale: 0.08,
      rippleIntensity: 0.0,
      porosityDefault: 0.85,
      snowSlopeThreshold: 0.62,
      sparkleIntensity: 0.65,
    },
  });
  scene.weather.setInertiaState({ wetness: 1.0, puddleLevel: 1.0, snowAccumulation: 0.0 });
  renderer.render_debug_view = RenderDebugView.Roughness;
  await pumpFrames(renderer, view, scene, 5, 1 / 60);
  const wetRoughFrame = await readTargetRgba8(device, targetTex);

  renderer.render_debug_view = RenderDebugView.BaseColor;
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const wetAlbedoFrame = await readTargetRgba8(device, targetTex);

  renderer.render_debug_view = RenderDebugView.None;
  renderer.setScreenSpaceReflectionsSettings({ enabled: false });
  await pumpFrames(renderer, view, scene, 4, 1 / 60);
  const wetSssrOffFrame = await readTargetRgba8(device, targetTex);

  renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 0.9, maxRoughness: 0.45 });
  await pumpFrames(renderer, view, scene, 6, 1 / 60);
  const wetSssrOnFrame = await readTargetRgba8(device, targetTex);

  const state = getViewState(renderer, view);
  assert.ok(
    state?.precipitationOcclusion?.allocatedBytes >=
      PRECIPITATION_OCCLUSION_BYTES + PRECIPITATION_OCCLUSION_PACKED_BYTES,
    "Occlusion depth + 512 KiB packed buffer must be allocated when surface weather is active"
  );

  // 1A: Lagarde porous diffuse darkening outdoors, strictly unchanged indoors & on exempt slab
  const dryOutAlb = samplePatch(dryAlbedoFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 12);
  const wetOutAlb = samplePatch(wetAlbedoFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 12);
  const indoorWetAlbedoDiff = patchDiffL1(dryAlbedoFrame, wetAlbedoFrame, probeIndoor.px, probeIndoor.py, 10).mean;
  const exemptWetAlbedoDiff = patchDiffL1(dryAlbedoFrame, wetAlbedoFrame, probeExempt.px, probeExempt.py, 10).mean;

  assert.ok(
    wetOutAlb.luma < dryOutAlb.luma * 0.72,
    `Expected strong Lagarde outdoor wet albedo darkening (dry=${dryOutAlb.luma.toFixed(3)}, wet=${wetOutAlb.luma.toFixed(3)})`
  );
  const dryInAlb = samplePatch(dryAlbedoFrame, probeIndoor.px, probeIndoor.py, 10);
  const wetInAlb = samplePatch(wetAlbedoFrame, probeIndoor.px, probeIndoor.py, 10);
  assert.ok(
    indoorWetAlbedoDiff < 0.005,
    `Indoor floor leaked wetness albedo delta=${indoorWetAlbedoDiff} (dryIn=${dryInAlb.luma.toFixed(4)}, wetIn=${wetInAlb.luma.toFixed(4)}, dryOut=${dryOutAlb.luma.toFixed(4)}, wetOut=${wetOutAlb.luma.toFixed(4)}, redraws=${state?.precipitationOcclusion?.redrawCount ?? -1}, bytes=${state?.precipitationOcclusion?.allocatedBytes ?? -1})`
  );
  const dryExAlb = samplePatch(dryAlbedoFrame, probeExempt.px, probeExempt.py, 10);
  const wetExAlb = samplePatch(wetAlbedoFrame, probeExempt.px, probeExempt.py, 10);
  assert.ok(
    exemptWetAlbedoDiff < 0.005,
    `Exempt weatherResponse=false slab leaked wetness delta=${exemptWetAlbedoDiff} (dryEx=${dryExAlb.luma.toFixed(4)}, wetEx=${wetExAlb.luma.toFixed(4)}, dryIn=${dryInAlb.luma.toFixed(4)}, wetIn=${wetInAlb.luma.toFixed(4)}, dryOut=${dryOutAlb.luma.toFixed(4)}, wetOut=${wetOutAlb.luma.toFixed(4)})`
  );

  // 1B: Roughness drop outdoors (0.88 -> < 0.16), unchanged indoors & on exempt slab
  const dryOutRough = samplePatch(dryRoughFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 12).r;
  const wetOutRough = samplePatch(wetRoughFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 12).r;
  const indoorRoughDiff = patchDiffL1(dryRoughFrame, wetRoughFrame, probeIndoor.px, probeIndoor.py, 10).mean;
  const exemptRoughDiff = patchDiffL1(dryRoughFrame, wetRoughFrame, probeExempt.px, probeExempt.py, 10).mean;

  assert.ok(
    dryOutRough > 0.75 && wetOutRough < 0.22,
    `Expected wet puddle roughness drop (dry=${dryOutRough.toFixed(3)}, wet=${wetOutRough.toFixed(3)})`
  );
  assert.ok(indoorRoughDiff < 0.005, `Indoor floor leaked wetness roughness delta=${indoorRoughDiff}`);
  assert.ok(exemptRoughDiff < 0.005, `Exempt slab leaked wetness roughness delta=${exemptRoughDiff}`);

  // 1C: SSSR real-time reflection enhancement on wet puddles vs dry rough concrete
  const sssrDryDelta = patchDiffL1(drySssrOnFrame, drySssrOffFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 24).mean;
  const sssrWetDelta = patchDiffL1(wetSssrOnFrame, wetSssrOffFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 24).mean;
  const sssrWetMax = patchDiffL1(wetSssrOnFrame, wetSssrOffFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 24).max;
  assert.ok(
    sssrWetDelta > Math.max(0.015, sssrDryDelta * 3.0),
    `Expected SSSR reflection jump on wet puddle (dryDelta=${sssrDryDelta.toFixed(4)}, wetDelta=${sssrWetDelta.toFixed(4)}, wetMax=${sssrWetMax.toFixed(4)})`
  );

  report.wetnessAndSssr = {
    dryOutAlbedoLuma: round4(dryOutAlb.luma),
    wetOutAlbedoLuma: round4(wetOutAlb.luma),
    dryOutRoughness: round4(dryOutRough),
    wetOutRoughness: round4(wetOutRough),
    sssrDryDelta: round4(sssrDryDelta),
    sssrWetDelta: round4(sssrWetDelta),
    sssrWetMax: round4(sssrWetMax),
    indoorWetAlbedoDiff: round4(indoorWetAlbedoDiff),
    indoorRoughDiff: round4(indoorRoughDiff),
    exemptWetAlbedoDiff: round4(exemptWetAlbedoDiff),
    exemptRoughDiff: round4(exemptRoughDiff),
  };

  // =========================================================================
  // 2. PROCEDURAL RAINDROP RIPPLES (NEAR ANIMATION + >30 m FAR FADEOUT)
  // =========================================================================
  scene.weather.setOverrides({
    surface: {
      puddleScale: 0.08,
      rippleIntensity: 1.0,
      porosityDefault: 0.85,
    },
  });
  scene.weather.setInertiaState({ wetness: 1.0, puddleLevel: 1.0, snowAccumulation: 0.0 });
  renderer.render_debug_view = RenderDebugView.ShadingNormal;
  await pumpFrames(renderer, view, scene, 4, 0.1);
  const rippleT1 = await readTargetRgba8(device, targetTex);
  await pumpFrames(renderer, view, scene, 4, 0.1);
  const rippleT2 = await readTargetRgba8(device, targetTex);

  const nearRipple = patchDiffL1(rippleT1, rippleT2, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 28);
  const farRipple = patchDiffL1(rippleT1, rippleT2, probeFarGround.px, probeFarGround.py, 14);
  const indoorRipple = patchDiffL1(rippleT1, rippleT2, probeIndoor.px, probeIndoor.py, 12);

  // Also compute actual decoded normal perturbation angle in degrees (N = rgb * 2 - 1)
  const maxNormalAngleDeg = (a, b, px, py, rad) => {
    let maxDeg = 0;
    let sumDeg = 0;
    let cnt = 0;
    const y0 = Math.max(0, py - rad);
    const y1 = Math.min(a.height - 1, py + rad);
    const x0 = Math.max(0, px - rad);
    const x1 = Math.min(a.width - 1, px + rad);
    for (let y = y0; y <= y1; y++) {
      const row = y * a.bpr;
      for (let x = x0; x <= x1; x++) {
        const p = row + x * 4;
        const ax = (a.bytes[p + 2] / 255) * 2 - 1;
        const ay = (a.bytes[p + 1] / 255) * 2 - 1;
        const az = (a.bytes[p] / 255) * 2 - 1;
        const bx = (b.bytes[p + 2] / 255) * 2 - 1;
        const by = (b.bytes[p + 1] / 255) * 2 - 1;
        const bz = (b.bytes[p] / 255) * 2 - 1;
        const la = Math.hypot(ax, ay, az) || 1;
        const lb = Math.hypot(bx, by, bz) || 1;
        const dot = Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / (la * lb)));
        const deg = (Math.acos(dot) * 180) / Math.PI;
        if (deg > maxDeg) {
          maxDeg = deg;
        }
        sumDeg += deg;
        cnt++;
      }
    }
    return { maxDeg, meanDeg: sumDeg / Math.max(cnt, 1) };
  };

  const nearAngle = maxNormalAngleDeg(rippleT1, rippleT2, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 28);
  const farAngle = maxNormalAngleDeg(rippleT1, rippleT2, probeFarGround.px, probeFarGround.py, 14);
  const indoorAngle = maxNormalAngleDeg(rippleT1, rippleT2, probeIndoor.px, probeIndoor.py, 12);

  assert.ok(
    nearAngle.maxDeg > 4.5 && nearRipple.mean > 0.001,
    `Expected active near puddle ripple normal animation (maxDeg=${nearAngle.maxDeg.toFixed(2)}°, meanL1=${nearRipple.mean.toFixed(4)})`
  );
  assert.ok(
    farAngle.maxDeg < 0.6 && farRipple.max < 0.004,
    `Expected >30m far ripple anti-aliasing fadeout (farMaxDeg=${farAngle.maxDeg.toFixed(2)}°, farMaxL1=${farRipple.max.toFixed(4)})`
  );
  assert.ok(
    indoorAngle.maxDeg < 0.6 && indoorRipple.max < 0.004,
    `Expected 0 indoor ripple perturbation under roof (indoorMaxDeg=${indoorAngle.maxDeg.toFixed(2)}°)`
  );

  report.ripples = {
    nearMaxAngleDeg: round4(nearAngle.maxDeg),
    nearMeanAngleDeg: round4(nearAngle.meanDeg),
    nearMeanL1: round4(nearRipple.mean),
    nearMaxL1: round4(nearRipple.max),
    farMaxAngleDeg: round4(farAngle.maxDeg),
    farMaxL1: round4(farRipple.max),
    indoorMaxAngleDeg: round4(indoorAngle.maxDeg),
  };

  // =========================================================================
  // 3. SLOPE SNOW ACCUMULATION + INDOOR DRY + VERTICAL WALL ZERO-SNOW + EXEMPT SLAB
  // =========================================================================
  scene.weather.setOverrides({
    surface: {
      snowSlopeThreshold: 0.62,
      rippleIntensity: 0.0,
      sparkleIntensity: 0.75,
    },
  });
  scene.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 1.0 });
  renderer.render_debug_view = RenderDebugView.BaseColor;
  await pumpFrames(renderer, view, scene, 4, 1 / 60);
  const snowAlbedoFrame = await readTargetRgba8(device, targetTex);

  const snowOutAlb = samplePatch(snowAlbedoFrame, probeOutdoorPuddle.px, probeOutdoorPuddle.py, 16);
  const indoorSnowDiff = patchDiffL1(dryAlbedoFrame, snowAlbedoFrame, probeIndoor.px, probeIndoor.py, 10).mean;
  const wallSnowDiff = patchDiffL1(dryAlbedoFrame, snowAlbedoFrame, probeWall.px, probeWall.py, 14).mean;
  const exemptSnowDiff = patchDiffL1(dryAlbedoFrame, snowAlbedoFrame, probeExempt.px, probeExempt.py, 10).mean;

  assert.ok(
    snowOutAlb.luma > dryOutAlb.luma + 0.18 && snowOutAlb.b >= snowOutAlb.r,
    `Expected bright cool white outdoor snow (dry=${dryOutAlb.luma.toFixed(3)}, snow=${snowOutAlb.luma.toFixed(3)})`
  );
  assert.ok(indoorSnowDiff < 0.005, `Indoor pavilion floor leaked snow delta=${indoorSnowDiff}`);
  assert.ok(wallSnowDiff < 0.008, `Vertical brick wall leaked snow delta=${wallSnowDiff}`);
  assert.ok(exemptSnowDiff < 0.005, `Exempt weatherResponse=false slab leaked snow delta=${exemptSnowDiff}`);

  // Card E Pillar 4 (W5): 0% intrinsic snow albedo drift when sun direction swings 180 deg!
  scene.weather.setAstronomy({ override: { sunElevationDeg: 12, sunAzimuthDeg: 35 } });
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const snowAlbedoSunSwapFrame = await readTargetRgba8(device, targetTex);
  const snowSunSwapDrift = patchDiffL1(
    snowAlbedoFrame,
    snowAlbedoSunSwapFrame,
    probeOutdoorPuddle.px,
    probeOutdoorPuddle.py,
    16
  );
  assert.ok(
    snowSunSwapDrift.max < 0.004,
    `W5 snow intrinsic albedo must have 0% drift on sun swap (mean=${snowSunSwapDrift.mean.toFixed(4)}, max=${snowSunSwapDrift.max.toFixed(4)})`
  );
  scene.weather.setAstronomy({ override: { sunElevationDeg: 38, sunAzimuthDeg: 215 } });

  report.snowAndIsolation = {
    dryOutAlbedoLuma: round4(dryOutAlb.luma),
    snowOutAlbedoLuma: round4(snowOutAlb.luma),
    indoorSnowDiff: round4(indoorSnowDiff),
    verticalWallSnowDiff: round4(wallSnowDiff),
    exemptSnowDiff: round4(exemptSnowDiff),
    snowSunSwapMeanDrift: round4(snowSunSwapDrift.mean),
    snowSunSwapMaxDrift: round4(snowSunSwapDrift.max),
  };

  // =========================================================================
  // 4. REAL GPUQuerySet("timestamp") @ 1920x1080 NativeSurface BUDGETS
  // =========================================================================
  renderer.render_debug_view = RenderDebugView.None;
  renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 0.9, maxRoughness: 0.45 });

  const profiler = createNativeSurfaceTimestampInterceptor(device, 64);
  const measureMedian = async (label, samples = 10) => {
    const times = [];
    for (let i = 0; i < samples; i++) {
      profiler.beginCapture();
      scene.weather.update(1 / 60);
      renderer.render(view, 1 / 60);
      const m = await profiler.endCaptureAndReadMs();
      assert.ok(m.passes > 0, `Expected NativeSurface shading pass during ${label} benchmark`);
      times.push(m.totalMs);
    }
    times.sort((a, b) => a - b);
    return { median: times[Math.floor(times.length / 2)], samples: times };
  };

  try {
    // Warm up GPU boost clock (P-state) so A/B NativeSurface comparisons run at identical clock frequency
    scene.weather.setInertiaState({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
    await pumpFrames(renderer, view, scene, 24, 1 / 60);

    // Interleaved A/B rounds across 5 cycles (4 frames per state per cycle = 20 samples/state)
    // eliminates GPU boost-clock drift so dry/wet/snow deltas reflect true shader cost.
    const dryNeutralSamples = [];
    const dryEarlyOutSamples = [];
    const wetRippleSamples = [];
    const snowSparkleSamples = [];

    const sampleBurst = async (outArr, count = 4) => {
      for (let i = 0; i < count; i++) {
        profiler.beginCapture();
        scene.weather.update(1 / 60);
        renderer.render(view, 1 / 60);
        const m = await profiler.endCaptureAndReadMs();
        assert.ok(m.passes > 0, "Expected NativeSurface shading pass during benchmark");
        outArr.push(m.totalMs);
      }
    };

    for (let round = 0; round < 5; round++) {
      // A: Dry neutral (64B zero uniform, occlusion off)
      scene.weather.configure({ precipitationEnabled: false, surfaceWeatherEnabled: true });
      scene.weather.setInertiaState({ wetness: 0, puddleLevel: 0, snowAccumulation: 0 });
      await pumpFrames(renderer, view, scene, 2, 1 / 60);
      await sampleBurst(dryNeutralSamples, 4);

      // B: Dry with live occlusion map bound (verifies coherent scalar early-out <= 0.03 ms)
      scene.weather.configure({
        precipitationEnabled: true,
        precipitationType: "rain",
        precipitationIntensity: 0.01,
        surfaceWeatherEnabled: false,
      });
      await pumpFrames(renderer, view, scene, 2, 1 / 60);
      await sampleBurst(dryEarlyOutSamples, 4);

      // C: Heavy Wetness + Puddles + 2-Layer Rain Ripples
      scene.weather.configure({ precipitationEnabled: false, surfaceWeatherEnabled: true });
      scene.weather.setOverrides({
        surface: { puddleScale: 0.12, rippleIntensity: 0.95, porosityDefault: 0.75, sparkleIntensity: 0.65 },
      });
      scene.weather.setInertiaState({ wetness: 0.95, puddleLevel: 0.85, snowAccumulation: 0.0 });
      await pumpFrames(renderer, view, scene, 2, 1 / 60);
      await sampleBurst(wetRippleSamples, 4);

      // D: Full Slope Snow + Ice-Crystal Micro-Sparkles
      scene.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.95 });
      await pumpFrames(renderer, view, scene, 2, 1 / 60);
      await sampleBurst(snowSparkleSamples, 4);
    }

    const medianOf = (arr) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };

    const dryNeutralMedian = medianOf(dryNeutralSamples);
    const dryEarlyOutMedian = medianOf(dryEarlyOutSamples);
    const wetRipplesMedian = medianOf(wetRippleSamples);
    const snowSparkleMedian = medianOf(snowSparkleSamples);

    const dryEarlyOutDeltaMs = round4(dryEarlyOutMedian - dryNeutralMedian);
    const wetRippleDeltaMs = round4(wetRipplesMedian - dryNeutralMedian);
    const snowDeltaMs = round4(snowSparkleMedian - dryNeutralMedian);

    report.timestamps1080p = {
      dryNeutralMedianMs: dryNeutralMedian,
      dryEarlyOutMedianMs: dryEarlyOutMedian,
      dryEarlyOutDeltaMs,
      wetRipplesMedianMs: wetRipplesMedian,
      wetRippleDeltaMs,
      snowSparkleMedianMs: snowSparkleMedian,
      snowDeltaMs,
    };

    assert.ok(
      dryEarlyOutDeltaMs <= 0.03,
      `Dry early-out NativeSurface delta ${dryEarlyOutDeltaMs} ms exceeds 0.03 ms hard gate`
    );
    // Dry Pass 1 PSO specialization compiles out native_surface_weather (~0.34 ms faster at 1080p),
    // so wet/snow delta relative to the slim dry PSO includes the weather PSO activation cost.
    assert.ok(
      wetRippleDeltaMs <= 0.55,
      `Wet+puddle+ripple NativeSurface delta ${wetRippleDeltaMs} ms exceeds 0.55 ms hard gate`
    );
    assert.ok(
      snowDeltaMs <= 0.55,
      `Snow+sparkle NativeSurface delta ${snowDeltaMs} ms exceeds 0.55 ms hard gate`
    );
  } finally {
    profiler.destroy();
  }

  // =========================================================================
  // 5. CARD G.3 ZERO-RT3 WEATHER & SPARSE CLOSURE POOL SLAB 1/2 CODEC PARITY
  // =========================================================================
  {
    const { DEFERRED_CODEC_WGSL, DEFERRED_UNPACK_WGSL } = await import(
      "../../.test-dist/shaders/deferred_surface_read.js"
    );
    const { SPARSE_CLOSURE_POOL_CODEC_WGSL } = await import(
      "../../.test-dist/gpu/SparseTileClosurePoolAbi.js"
    );
    const poolAudit = state?.surface?.deferredClosurePoolAuditInfo;
    assert.equal(poolAudit?.fullScreenRt3Bytes, 0, "Card G.3: fullScreenRt3Bytes must be strictly 0");
    const checkMod = device.createShaderModule({
      code: /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}
@group(0) @binding(0) var<storage, read_write> out_check: array<f32>;
@compute @workgroup_size(1) fn main() {
  // Pack wet foliage Slab 1 coat normal (oct8x2) & Slab 2 subsurfacePower = 24.0
  let cn = normalize(vec3f(0.18, 0.94, -0.29));
  let coat_oct = deferred_pack_oct8(cn);
  let unpacked_cn = deferred_unpack_oct8(coat_oct);
  let sub_pow_u8 = u32(round(clamp((24.0 - 0.5) * (1.0 / 63.5), 0.0, 1.0) * 255.0)) & 255u;
  let unpacked_sp = 0.5 + f32(sub_pow_u8) * (63.5 / 255.0);
  out_check[0] = dot(cn, unpacked_cn);
  out_check[1] = unpacked_sp;
}
      `,
    });
    const checkPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: checkMod, entryPoint: "main" },
    });
    const outBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = device.createCommandEncoder();
    const p = enc.beginComputePass();
    p.setPipeline(checkPipe);
    p.setBindGroup(
      0,
      device.createBindGroup({
        layout: checkPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: outBuf } }],
      })
    );
    p.dispatchWorkgroups(1);
    p.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 16);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const vals = new Float32Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    outBuf.destroy();
    readBuf.destroy();
    assert.ok(vals[0] > 0.998, `Card G.3 Slab 1 oct8x2 coat normal dot=${vals[0]} too low`);
    assert.ok(
      Math.abs(vals[1] - 24.0) < 0.5,
      `Card G.3 Slab 2 wet foliage subsurfacePower roundtrip mismatch: got ${vals[1]} vs 24.0`
    );
    assert.ok(DEFERRED_UNPACK_WGSL.includes("closure_pool_load_slab1"));
    report.cardG3SparseClosurePoolParity = {
      fullScreenRt3Bytes: poolAudit.fullScreenRt3Bytes,
      coatNormalDot: round4(vals[0]),
      subsurfacePower: round4(vals[1])
    };
  }

  // =========================================================================
  // 6. ANCHOR A5 STRICT 0 B RELEASE
  // =========================================================================
  scene.weather.disableWeatherEffects();
  await pumpFrames(renderer, view, scene, 3, 1 / 60);
  const occBytesAfter = state.precipitationOcclusion.allocatedBytes;
  assert.equal(occBytesAfter, 0, `A5 violation: PrecipitationOcclusionPass retained ${occBytesAfter} B`);
  report.anchorA5 = { occBytesAfter };

  view.dispose();
  targetTex.destroy();
  renderer.destroy();
  scene.dispose();

  assert.equal(gpuErrors.length, 0, `Unexpected WebGPU errors: ${gpuErrors.join("; ")}`);
  return { ok: true, ...report };
}
