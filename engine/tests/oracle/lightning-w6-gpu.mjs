/**
 * W6 Hard Gate Real-GPU Oracle (`lightning-w6`):
 * 1. Silent Period Anchor A5 (0 Pass / 0 B):
 *    - During silent thunderstorm periods, `LightningBoltPass.allocatedBytes === 0` and GPU render
 *      pass `Lightning/BoltRender` has strictly 0 dispatches.
 * 2. 4-Way Photometric Linkage + Foreground Reverse-Z Depth Occlusion:
 *    - Intra-cloud `sheet` lightning brightens `CloudView` & `FogView` cleanly with `0 B` bolt VRAM
 *      and `0` `opticalRevision` bumps (Anchor A1).
 *    - `cloud-to-ground` forked bolt renders HDR plasma on Post-FSR3 `1.0x` `reconstructedRadiance`
 *      (< 64 KiB VRAM), illuminates clouds + fog + sky/IBL, and is cleanly occluded by foreground
 *      opaque walls (zero bleed through foreground geometry).
 * 3. Anchor A7 Auto-Exposure Anti-Blackout Contrast Hard Gate:
 *    - Under a bright 400 ms lightning pulse with real auto-exposure active:
 *      - With `exposureHoldEnabled = true`, post-flash frames 1..10 `adaptedExposure` drop is < 2.0%.
 *      - Control run with `exposureHoldEnabled = false` drops significantly (> 10%), proving causal
 *        GPU protection by `GpuRadiometryPass` `metering.z`.
 * 4. Real `GPUQuerySet("timestamp")` @ 1920x1080 Active Bolt Budget (<= 0.15 ms) + Post-Pulse 0 B Release.
 */
import assert from "node:assert/strict";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { WEATHER_AUTO_EXPOSURE_SETTINGS } from "../../.test-dist/render/environment/WeatherPresets.js";
import { LIGHTNING_BOLT_MAX_BUFFER_BYTES } from "../../.test-dist/render/environment/LightningDirector.js";
import { LIGHTNING_BOLT_UNIFORM_BYTES } from "../../.test-dist/shaders/atmosphere/lightning_bolt.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

function getViewState(renderer, view = null) {
  if (view) {
    return renderer.viewStates?.get(view) ?? null;
  }
  return renderer._defaultViewState ?? renderer.viewStates?.values().next().value ?? null;
}

async function pumpFrames(renderer, view, scene, count, dt = 1 / 60, updateWeather = true) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    if (updateWeather) {
      scene.weather.update(dt);
    }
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

function sampleRegionStats(frame, x0Frac, y0Frac, x1Frac, y1Frac) {
  const x0 = Math.max(0, Math.floor(frame.width * x0Frac));
  const y0 = Math.max(0, Math.floor(frame.height * y0Frac));
  const x1 = Math.min(frame.width - 1, Math.floor(frame.width * x1Frac));
  const y1 = Math.min(frame.height - 1, Math.floor(frame.height * y1Frac));
  let sumLuma = 0;
  let maxLuma = 0;
  let brightPixels = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * frame.bpr;
    for (let x = x0; x <= x1; x++) {
      const p = row + x * 4;
      const b = frame.bytes[p] / 255;
      const g = frame.bytes[p + 1] / 255;
      const r = frame.bytes[p + 2] / 255;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLuma += l;
      if (l > maxLuma) {
        maxLuma = l;
      }
      if (l > 0.65) {
        brightPixels++;
      }
      count++;
    }
  }
  return {
    meanLuma: sumLuma / Math.max(count, 1),
    maxLuma,
    brightPixels,
    count,
  };
}

function projectWorldToPixel(camera, worldPos, width, height) {
  const m = camera.viewProjectionMatrix;
  const x = worldPos[0];
  const y = worldPos[1];
  const z = worldPos[2];
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  assert.ok(cw > 0.1, `Probe ${worldPos.join(",")} behind camera`);
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  return {
    px: Math.round((ndcX * 0.5 + 0.5) * (width - 1)),
    py: Math.round((0.5 - ndcY * 0.5) * (height - 1)),
  };
}

function createLightningBoltTimestampInterceptor(device, maxPairs = 32) {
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
  const isBoltPass = (label) => label === "Lightning/BoltRender";

  device.createCommandEncoder = (desc) => {
    const enc = origCreate(desc);
    if (!capturing) {
      return enc;
    }
    const origRender = enc.beginRenderPass.bind(enc);
    const origFinish = enc.finish.bind(enc);

    enc.beginRenderPass = (pDesc) => {
      if (capturing && isBoltPass(pDesc?.label) && nextSlot + 2 <= maxPairs * 2) {
        const b = nextSlot;
        const e = nextSlot + 1;
        nextSlot += 2;
        return origRender({
          ...pDesc,
          timestampWrites: { querySet, beginningOfPassWriteIndex: b, endOfPassWriteIndex: e },
        });
      }
      return origRender(pDesc);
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

function buildStormScene() {
  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);

  const groundMat = new StandardMaterial();
  groundMat.diffuse_color.set(0.22, 0.23, 0.25, 1.0);
  groundMat.roughness_factor = 0.78;
  groundMat.metallic_factor = 0.0;

  const wallMat = new StandardMaterial();
  wallMat.diffuse_color.set(0.05, 0.06, 0.07, 1.0);
  wallMat.roughness_factor = 0.92;
  wallMat.metallic_factor = 0.0;

  const addBox = (name, mat, x, y, z, sx, sy, sz) => {
    const mesh = Mesh.from(unitBox, mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.updateMatrices();
    scene.add(mesh);
    return mesh;
  };

  addBox("W6Ground", groundMat, 0, -0.2, -30, 180, 0.4, 180);
  // Foreground opaque wall at z = -12, y in [0, 4.2] directly in front of the z = -650 bolt's lower trunk
  addBox("W6OcclusionWall", wallMat, 0, 2.1, -12, 14, 4.2, 0.8);

  return scene;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

export async function runLightningW6GpuOracle() {
  const kernels = await evaluationImageKernels();
  const gpuErrors = [];

  const PERF_W = 1920;
  const PERF_H = 1080;
  const renderer = new Renderer({
    enableVsm: false,
    enablePhysicalEnvironment: true,
    imageTextureKernels: kernels,
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
  });
  const canvas = new OffscreenCanvas(PERF_W, PERF_H);
  const context = canvas.getContext("webgpu");
  await renderer.initialize({ context });
  const device = renderer.device;
  assert.ok(device.features.has("timestamp-query"), "W6 oracle requires GPU timestamp-query");
  device.addEventListener("uncapturederror", (ev) => gpuErrors.push(String(ev.error?.message ?? ev)));
  renderer.devtools.setMode("off");
  renderer.fsr3_enabled = true;
  renderer.bloom_enabled = true;
  renderer.setResolutionScale(0.7);
  renderer.resize(PERF_W, PERF_H);

  let linkageSummary;
  let protectedExp;
  let unprotectedExp;
  let perfSummary;

  try {
    // =========================================================================
    // 1 & 2. SILENT A5 + 4-WAY LINKAGE (CLOUD / FOG / SKY / BOLT) + DEPTH OCCLUSION
    // =========================================================================
    const PHOT_W = 960;
    const PHOT_H = 540;
    const scene = buildStormScene();
    scene.weather.setPreset("storm", { syncTimeOfDay: false, syncSurface: true });
    scene.weather.setTimeOfDay(21.2);
    scene.weather.setLightningSeed(20261203);
    scene.weather.configure({
      cloudsEnabled: true,
      cloudQuality: "balanced",
      fogEnabled: true,
      froxelEnabled: true,
      fogQuality: "balanced",
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      lightningEnabled: true,
      lightningFrequency: 0,
      exposureHoldEnabled: true,
    });

    const camera = new PerspectiveCamera({ aspect: PHOT_W / PHOT_H, near: 0.25, far: 10000 });
    camera.fovDegrees = 54;
    camera.position.set(0, 2.2, 0);
    camera.lookAt({ x: 0, y: 6.2, z: -12 });
    camera.update();

    const photTarget = device.createTexture({
      label: "W6/PhotometricTarget",
      size: [PHOT_W, PHOT_H, 1],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const photView = renderer.createView({
      scene,
      camera,
      target: photTarget,
      renderScale: 0.7,
      temporal: true,
      jitter: true,
      fixedExposure: 2.4,
    });

    await renderer.prepare(scene);

    try {
      await pumpFrames(renderer, photView, scene, 12, 1 / 60);
      const viewState = getViewState(renderer, photView);
      assert.ok(viewState, "ViewRenderState missing");

      // Silent baseline: strictly 0 B allocated for LightningBoltPass
      const silentBoltBytes = viewState.lightningBolt.allocatedBytes;
      assert.equal(silentBoltBytes, 0, `Silent period must hold 0 B bolt VRAM, got ${silentBoltBytes}`);
      const optRevSilent = scene.physical_environment.snapshot().opticalRevision;
      const silentImg = await readTargetRgba8(device, photTarget);
      const silentSkyClouds = sampleRegionStats(silentImg, 0.2, 0.05, 0.8, 0.42);
      const silentFogHorizon = sampleRegionStats(silentImg, 0.05, 0.45, 0.22, 0.62);

      // 2a. Verify camera-relative automatic forward placement spawns strictly in front of camera
      const autoEv = scene.weather.triggerLightning({
        type: "cloud-to-ground",
        distanceMeters: 900,
        azimuthOffsetDeg: 0,
        peakIntensity: 1.4,
        durationSeconds: 0.30,
      });
      const vm = camera.viewMatrix;
      const camFwdX = -vm[2];
      const camFwdZ = -vm[10];
      const relX = autoEv.strikeGroundPosition[0] - camera.worldMatrix[12];
      const relZ = autoEv.strikeGroundPosition[2] - camera.worldMatrix[14];
      const forwardDot = relX * camFwdX + relZ * camFwdZ;
      assert.ok(
        forwardDot > 700,
        `Camera-relative lightning must spawn strictly in front of camera (forwardDot=${forwardDot.toFixed(1)}m)`
      );
      scene.weather.resetLightning();

      // 2b. Intra-cloud `sheet` lightning
      scene.weather.triggerLightning({
        type: "sheet",
        worldPosition: [0, 1850, -2400],
        peakIntensity: 2.2,
        durationSeconds: 0.32,
      });
      await pumpFrames(renderer, photView, scene, 2, 1 / 120, false);
      const sheetBoltBytes = viewState.lightningBolt.allocatedBytes;
      const optRevSheet = scene.physical_environment.snapshot().opticalRevision;
      const sheetImg = await readTargetRgba8(device, photTarget);
      const sheetSkyClouds = sampleRegionStats(sheetImg, 0.2, 0.05, 0.8, 0.42);
      const sheetFogHorizon = sampleRegionStats(sheetImg, 0.05, 0.45, 0.22, 0.62);

      assert.equal(sheetBoltBytes, 0, `Intra-cloud sheet flash must keep bolt VRAM at 0 B, got ${sheetBoltBytes}`);
      assert.equal(optRevSheet, optRevSilent, `Lightning must NOT bump opticalRevision (A1)`);
      assert.ok(
        sheetSkyClouds.meanLuma > silentSkyClouds.meanLuma + 0.04,
        `Sheet lightning must brighten storm clouds/sky (${silentSkyClouds.meanLuma.toFixed(4)} -> ${sheetSkyClouds.meanLuma.toFixed(4)})`
      );
      assert.ok(
        sheetFogHorizon.meanLuma > silentFogHorizon.meanLuma + 0.015,
        `Sheet lightning must brighten storm fog (${silentFogHorizon.meanLuma.toFixed(4)} -> ${sheetFogHorizon.meanLuma.toFixed(4)})`
      );

      // 2b. Cloud-to-ground forked bolt behind foreground occlusion wall (x=0, z=-650)
      const wallCenterPx = projectWorldToPixel(camera, [0, 2.0, -11.6], PHOT_W, PHOT_H);
      const wallSilentStats = sampleRegionStats(
        silentImg,
        (wallCenterPx.px - 24) / PHOT_W,
        (wallCenterPx.py - 16) / PHOT_H,
        (wallCenterPx.px + 24) / PHOT_W,
        (wallCenterPx.py + 16) / PHOT_H
      );

      scene.weather.triggerLightning({
        type: "cloud-to-ground",
        worldPosition: [0, 1250, -650],
        strikeGroundPosition: [0, 0, -650],
        peakIntensity: 1.6,
        durationSeconds: 0.34,
      });
      await pumpFrames(renderer, photView, scene, 2, 1 / 120, false);
      const activeBoltBytes = viewState.lightningBolt.allocatedBytes;
      const optRevBolt = scene.physical_environment.snapshot().opticalRevision;
      const boltImg = await readTargetRgba8(device, photTarget);
      const upperBoltSky = sampleRegionStats(boltImg, 0.30, 0.04, 0.70, 0.42);
      const wallDuringBolt = sampleRegionStats(
        boltImg,
        (wallCenterPx.px - 24) / PHOT_W,
        (wallCenterPx.py - 16) / PHOT_H,
        (wallCenterPx.px + 24) / PHOT_W,
        (wallCenterPx.py + 16) / PHOT_H
      );

      const expectedActiveBytes = LIGHTNING_BOLT_UNIFORM_BYTES + LIGHTNING_BOLT_MAX_BUFFER_BYTES;
      assert.equal(activeBoltBytes, expectedActiveBytes);
      assert.ok(activeBoltBytes < 64 * 1024, `Active bolt VRAM must stay < 64 KiB, got ${activeBoltBytes}`);
      assert.equal(optRevBolt, optRevSilent, `Cloud-to-ground lightning must NOT bump opticalRevision (A1)`);
      assert.ok(
        upperBoltSky.maxLuma > 0.85 && upperBoltSky.brightPixels >= 120,
        `Forked bolt must render crisp HDR plasma in open sky above wall (maxLuma=${upperBoltSky.maxLuma.toFixed(3)}, brightPx=${upperBoltSky.brightPixels})`
      );
      assert.ok(
        wallDuringBolt.maxLuma < 0.55 && wallDuringBolt.brightPixels === 0,
        `Foreground opaque wall must cleanly occlude lower bolt trunk (wallMaxLuma=${wallDuringBolt.maxLuma.toFixed(3)}, wallBrightPx=${wallDuringBolt.brightPixels})`
      );
      // Card E Pillar 1: 0-frame SkyCloudField IBL immediately illuminates the scene on f0..f2 of the strike!
      assert.ok(
        wallDuringBolt.meanLuma > wallSilentStats.meanLuma + 0.005,
        `0-frame SkyCloudField must illuminate opaque wall during bolt (${wallSilentStats.meanLuma.toFixed(4)} -> ${wallDuringBolt.meanLuma.toFixed(4)})`
      );

      // 2c. Card E Pillar 1 W6 3-frame pulse zero-ghost hard gate: expire strike immediately on f3 ->
      // verify strict A5 release to 0 B AND zero delayed IBL ghost across f3..f15!
      scene.weather.update(0.70);
      await pumpFrames(renderer, photView, scene, 1, 1 / 60);
      const postF3Img = await readTargetRgba8(device, photTarget);
      const wallF3Stats = sampleRegionStats(
        postF3Img,
        (wallCenterPx.px - 24) / PHOT_W,
        (wallCenterPx.py - 16) / PHOT_H,
        (wallCenterPx.px + 24) / PHOT_W,
        (wallCenterPx.py + 16) / PHOT_H
      );
      await pumpFrames(renderer, photView, scene, 12, 1 / 60);
      const postF15Img = await readTargetRgba8(device, photTarget);
      const wallF15Stats = sampleRegionStats(
        postF15Img,
        (wallCenterPx.px - 24) / PHOT_W,
        (wallCenterPx.py - 16) / PHOT_H,
        (wallCenterPx.px + 24) / PHOT_W,
        (wallCenterPx.py + 16) / PHOT_H
      );
      const postReleaseBytes = viewState.lightningBolt.allocatedBytes;
      assert.equal(postReleaseBytes, 0, `Silent period after pulse must release bolt VRAM to 0 B, got ${postReleaseBytes}`);
      const ghostF3 = Math.max(0, wallF3Stats.meanLuma - wallSilentStats.meanLuma);
      const ghostF15 = Math.max(0, wallF15Stats.meanLuma - wallSilentStats.meanLuma);
      assert.ok(
        ghostF3 < 0.015 && ghostF15 < 0.015,
        `USGRF 0-frame SkyCloudField must leave zero delayed lightning ghost on f3..f15 (silent=${wallSilentStats.meanLuma.toFixed(4)}, bolt=${wallDuringBolt.meanLuma.toFixed(4)}, f3=${wallF3Stats.meanLuma.toFixed(4)}, f15=${wallF15Stats.meanLuma.toFixed(4)})`
      );

      linkageSummary = {
        silentBoltBytes,
        sheetBoltBytes,
        activeBoltBytes,
        postReleaseBytes,
        opticalRevisionUnchanged: optRevSilent === optRevSheet && optRevSheet === optRevBolt,
        silentCloudMeanLuma: round4(silentSkyClouds.meanLuma),
        sheetCloudMeanLuma: round4(sheetSkyClouds.meanLuma),
        silentFogMeanLuma: round4(silentFogHorizon.meanLuma),
        sheetFogMeanLuma: round4(sheetFogHorizon.meanLuma),
        upperBoltMaxLuma: round4(upperBoltSky.maxLuma),
        upperBoltBrightPixels: upperBoltSky.brightPixels,
        wallSilentMeanLuma: round4(wallSilentStats.meanLuma),
        wallSilentMaxLuma: round4(wallSilentStats.maxLuma),
        wallDuringBoltMeanLuma: round4(wallDuringBolt.meanLuma),
        wallDuringBoltMaxLuma: round4(wallDuringBolt.maxLuma),
        wallDuringBoltBrightPixels: wallDuringBolt.brightPixels,
        wallPostF3MeanLuma: round4(wallF3Stats.meanLuma),
        wallPostF15MeanLuma: round4(wallF15Stats.meanLuma),
        ghostDeltaF3: round4(ghostF3),
        ghostDeltaF15: round4(ghostF15),
      };
    } finally {
      photView.dispose();
      photTarget.destroy();
      scene.dispose();
    }

    // =========================================================================
    // 3. ANCHOR A7 AUTO-EXPOSURE ANTI-BLACKOUT CONTRAST (PROTECTED VS UNPROTECTED)
    // =========================================================================
    const runExposureContrast = async (exposureHoldEnabled) => {
      const EXP_W = 640;
      const EXP_H = 360;
      const expScene = buildStormScene();
      expScene.weather.setPreset("storm", { syncTimeOfDay: false, syncSurface: true });
      expScene.weather.setTimeOfDay(21.5);
      expScene.weather.setLightningSeed(777888);
      expScene.weather.configure({
        cloudsEnabled: true,
        cloudQuality: "performance",
        fogEnabled: true,
        froxelEnabled: true,
        fogQuality: "performance",
        precipitationEnabled: false,
        surfaceWeatherEnabled: false,
        lightningEnabled: true,
        lightningFrequency: 0,
        exposureHoldEnabled,
      });

      const expCam = new PerspectiveCamera({ aspect: EXP_W / EXP_H, near: 0.25, far: 10000 });
      expCam.fovDegrees = 54;
      expCam.position.set(0, 2.2, 0);
      expCam.lookAt({ x: 0, y: 8.0, z: -12 });
      expCam.update();

      const expTarget = device.createTexture({
        label: `W6/ExposureTarget/${exposureHoldEnabled ? "hold" : "unprotected"}`,
        size: [EXP_W, EXP_H, 1],
        format: "bgra8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const expView = renderer.createView({
        scene: expScene,
        camera: expCam,
        target: expTarget,
        renderScale: 1.0,
        temporal: false,
        jitter: false,
      });

      await renderer.prepare(expScene);

      try {
        // Settle auto-exposure on silent stormy night
        await pumpFrames(renderer, expView, expScene, 50, 1 / 30);
        const expState = getViewState(renderer, expView);
        assert.ok(expState, "Exposure ViewRenderState missing");
        const baselineDiag = await expState.exposure.readDiagnostics();
        const baselineExposure = baselineDiag.exposure;
        assert.ok(baselineExposure > 0.1, `Invalid baseline exposure: ${baselineExposure}`);

        // Trigger bright 400 ms thunderstorm flash
        expScene.weather.triggerLightning({
          type: "cloud-to-ground",
          worldPosition: [0, 1100, -450],
          strikeGroundPosition: [0, 0, -450],
          peakIntensity: 2.8,
          durationSeconds: 0.40,
        });

        // Advance 24 frames across the 400 ms flash (dt = 1/60)
        await pumpFrames(renderer, expView, expScene, 24, 1 / 60);
        const endFlashDiag = await expState.exposure.readDiagnostics();

        // Advance post-flash frames 1..10 (measuring exposure immediately after pulse ends!)
        const postExposures = [];
        let maxDropPct = 0;
        for (let f = 1; f <= 10; f++) {
          await pumpFrames(renderer, expView, expScene, 1, 1 / 60);
          const d = await expState.exposure.readDiagnostics();
          postExposures.push(round4(d.exposure));
          const dropPct = ((baselineExposure - d.exposure) / baselineExposure) * 100;
          if (dropPct > maxDropPct) {
            maxDropPct = dropPct;
          }
        }

        return {
          exposureHoldEnabled,
          baselineExposure: round4(baselineExposure),
          endFlashExposure: round4(endFlashDiag.exposure),
          minPostExposure: round4(Math.min(...postExposures)),
          maxDropPct: round4(maxDropPct),
          postExposures,
        };
      } finally {
        expView.dispose();
        expTarget.destroy();
        expScene.dispose();
      }
    };

    protectedExp = await runExposureContrast(true);
    unprotectedExp = await runExposureContrast(false);

    assert.ok(
      protectedExp.maxDropPct < 2.0,
      `Anchor A7 exposure hold failed: post-flash frames 1-10 dropped ${protectedExp.maxDropPct}% (must be < 2.0%)`
    );
    assert.ok(
      unprotectedExp.maxDropPct > 10.0,
      `Control run without A7 hold must exhibit measurable blackout darkening (> 10%), got ${unprotectedExp.maxDropPct}%`
    );

    // =========================================================================
    // 4. REAL GPUQuerySet("timestamp") @ 1920x1080 ACTIVE BOLT BUDGET (<= 0.15 ms) & SILENT 0-PASS
    // =========================================================================
    const perfScene = buildStormScene();
    perfScene.weather.setPreset("storm", { syncTimeOfDay: false, syncSurface: true });
    perfScene.weather.setTimeOfDay(21.2);
    perfScene.weather.setLightningSeed(606060);
    perfScene.weather.configure({
      cloudsEnabled: true,
      cloudQuality: "balanced",
      fogEnabled: true,
      froxelEnabled: true,
      fogQuality: "balanced",
      precipitationEnabled: true,
      precipitationQuality: "balanced",
      surfaceWeatherEnabled: true,
      lightningEnabled: true,
      lightningFrequency: 0,
      exposureHoldEnabled: true,
    });

    const perfCam = new PerspectiveCamera({ aspect: PERF_W / PERF_H, near: 0.25, far: 10000 });
    perfCam.fovDegrees = 54;
    perfCam.position.set(0, 2.2, 0);
    perfCam.lookAt({ x: 0, y: 6.5, z: -12 });
    perfCam.update();

    const perfTarget = device.createTexture({
      label: "W6/PerfTarget1080p",
      size: [PERF_W, PERF_H, 1],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const perfView = renderer.createView({
      scene: perfScene,
      camera: perfCam,
      target: perfTarget,
      renderScale: 0.7,
      temporal: true,
      jitter: true,
    });

    await renderer.prepare(perfScene);
    const profiler = createLightningBoltTimestampInterceptor(device, 32);

    try {
      // Silent period check: strictly 0 passes & 0 B
      await pumpFrames(renderer, perfView, perfScene, 6, 1 / 60);
      profiler.beginCapture();
      perfScene.weather.update(1 / 60);
      renderer.render(perfView, 1 / 60);
      const silentTiming = await profiler.endCaptureAndReadMs();
      const silentPerfBytes = getViewState(renderer, perfView)?.lightningBolt.allocatedBytes ?? -1;
      assert.equal(silentPerfBytes, 0, `1080p silent bolt VRAM must be 0 B, got ${silentPerfBytes}`);
      assert.equal(silentTiming.passes, 0, `Silent period must record 0 Lightning/BoltRender passes, got ${silentTiming.passes}`);

      // Active bolt 1080p benchmark: 10 warmup + 30 measured frames
      perfScene.weather.triggerLightning({
        type: "cloud-to-ground",
        worldPosition: [35, 1350, -720],
        strikeGroundPosition: [15, 0, -720],
        peakIntensity: 1.5,
        durationSeconds: 0.36,
      });
      await pumpFrames(renderer, perfView, perfScene, 10, 1 / 120, false);

      const samplesMs = [];
      for (let i = 0; i < 30; i++) {
        profiler.beginCapture();
        renderer.render(perfView, 1 / 60);
        const m = await profiler.endCaptureAndReadMs();
        assert.equal(m.passes, 1, `Expected 1 Lightning/BoltRender pass during active bolt frame ${i}`);
        samplesMs.push(m.totalMs);
      }

      const boltMedianMs = median(samplesMs);
      const boltP95Ms = percentile(samplesMs, 0.95);
      assert.ok(
        boltMedianMs <= 0.15,
        `1080p LightningBoltPass median GPU time ${boltMedianMs.toFixed(4)} ms exceeds <= 0.15 ms budget`
      );

      // Expire strike -> verify silent 0 B & 0 passes again
      perfScene.weather.update(0.75);
      await pumpFrames(renderer, perfView, perfScene, 3, 1 / 60);
      profiler.beginCapture();
      renderer.render(perfView, 1 / 60);
      const afterTiming = await profiler.endCaptureAndReadMs();
      const afterBytes = getViewState(renderer, perfView)?.lightningBolt.allocatedBytes ?? -1;
      assert.equal(afterBytes, 0, `Post-pulse silent VRAM must be 0 B, got ${afterBytes}`);
      assert.equal(afterTiming.passes, 0, `Post-pulse silent passes must be 0, got ${afterTiming.passes}`);

      perfSummary = {
        resolution: "1920x1080",
        silentBoltBytes: silentPerfBytes,
        silentBoltPasses: silentTiming.passes,
        postPulseBoltBytes: afterBytes,
        postPulseBoltPasses: afterTiming.passes,
        sampleCount: samplesMs.length,
        boltMedianMs: round4(boltMedianMs),
        boltP95Ms: round4(boltP95Ms),
        budgetMs: 0.15,
      };
    } finally {
      profiler.destroy();
      perfView.dispose();
      perfTarget.destroy();
      perfScene.dispose();
    }
  } finally {
    renderer.destroy();
  }

  assert.equal(gpuErrors.length, 0, `Unexpected WebGPU errors: ${gpuErrors.join("; ")}`);

  return {
    ok: true,
    linkage: linkageSummary,
    exposureHoldContrast: {
      protected: protectedExp,
      unprotected: unprotectedExp,
    },
    performance1080p: perfSummary,
  };
}
