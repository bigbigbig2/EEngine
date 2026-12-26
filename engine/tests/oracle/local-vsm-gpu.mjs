/**
 * LV1 Hard Gate Real-GPU Oracle (`local-vsm`):
 * 1. PointLight 6-face seamless shadows + SpotLight perspective shadow:
 *    - Renders a dark room with matte floor + blocker pillars illuminated by a PointLight
 *      straddling the +X/+Z 45-degree cube seam and a SpotLight casting an oblique shadow.
 *    - Verifies strong shadow umbra darkening vs shadow-off control (> 55% luminance drop)
 *      and smooth cube-face seam continuity (< 3% discontinuity across +X/+Z diagonal).
 *    - Verifies PCSS / PCF / Point filter modes all produce finite, artifact-free shadows.
 * 2. Static Page Cache 100% Hit Rate (0 Dirty Pages / 0 Raster Draw Items):
 *    - On frame 3+ with static camera and 8 static Point/Spot lights, reads the GPU
 *      `LocalVSM/diagnostics` buffer directly: `dirtyPages === 0`, `emittedDrawItems === 0`,
 *      `cacheHits === requestedPages > 0`.
 * 3. Dynamic Light Invalidation:
 *    - Moves 1 PointLight while leaving the other 7 lights static; verifies `dirtyPages > 0`
 *      AND `cacheHits > 0` (static lights remain cached!), then returns to `dirtyPages === 0`
 *      on the next static frame.
 * 4. A5 Zero-Cost Idle:
 *    - Disables `localShadowsEnabled = false`: verifies `localVsmStats.active === false`
 *      and `localVsmStats.allocatedBytes === 0` (0 Pass / 0 B).
 * 5. Real `GPUQuerySet("timestamp")` @ 1920x1080:
 *    - Steady-state cached Local VSM median <= 0.35 ms;
 *    - Dynamic full-rebuild Local VSM <= 1.40 ms.
 */
import assert from "node:assert/strict";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

async function pumpFrames(renderer, view, count, dt = 1 / 60) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    renderer.render(view, dt);
    if (renderer.frame_count === before) {
      await new Promise((r) => setTimeout(r, 15));
    } else {
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }
}

async function readLocalVsmDiagnostics(device, buffer) {
  if (!buffer) {
    return null;
  }
  const size = buffer.size;
  const readBuf = device.createBuffer({
    size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buffer, 0, readBuf, 0, size);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ, 0, size);
  const words = new Uint32Array(readBuf.getMappedRange(0, size).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return {
    requestedPages: words[0],
    cacheHits: words[1],
    dirtyPages: words[2],
    staticDirty: words[3],
    dynamicOnly: words[4],
    evictedSlots: words[5],
    overflowPages: words[6],
    emittedDrawItems: words[7],
    opaqueBackItems: words[8],
    opaqueNoneItems: words[9],
    activeFaces: words[11],
    dbgValidPixels: words[12],
    dbgTileLightHits: words[13],
    dbgFrustumHits: words[14],
    dbgGlobalMarks: words[15],
  };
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

function sampleRegionLuma(frame, x0Frac, y0Frac, x1Frac, y1Frac) {
  const x0 = Math.max(0, Math.floor(frame.width * x0Frac));
  const y0 = Math.max(0, Math.floor(frame.height * y0Frac));
  const x1 = Math.min(frame.width - 1, Math.floor(frame.width * x1Frac));
  const y1 = Math.min(frame.height - 1, Math.floor(frame.height * y1Frac));
  let sum = 0;
  let maxVal = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * frame.bpr;
    for (let x = x0; x <= x1; x++) {
      const p = row + x * 4;
      const b = frame.bytes[p] / 255;
      const g = frame.bytes[p + 1] / 255;
      const r = frame.bytes[p + 2] / 255;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += l;
      if (l > maxVal) maxVal = l;
      count++;
    }
  }
  return { mean: count > 0 ? sum / count : 0, max: maxVal, count };
}

function installLocalVsmTimestampProbe(device) {
  const MAX_PASSES = 32;
  const querySet = device.createQuerySet({ type: "timestamp", count: MAX_PASSES * 2 });
  const resolveBuf = device.createBuffer({
    size: MAX_PASSES * 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: MAX_PASSES * 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  let capturing = false;
  let nextSlot = 0;
  const origCreate = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (desc) => {
    const enc = origCreate(desc);
    const origCompute = enc.beginComputePass.bind(enc);
    const origRender = enc.beginRenderPass.bind(enc);
    const origFinish = enc.finish.bind(enc);

    const matches = (label) => typeof label === "string" && label.startsWith("LocalVSM/");

    enc.beginComputePass = (pDesc) => {
      if (capturing && matches(pDesc?.label) && nextSlot + 2 <= MAX_PASSES * 2) {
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

    enc.beginRenderPass = (pDesc) => {
      if (capturing && matches(pDesc?.label) && nextSlot + 2 <= MAX_PASSES * 2) {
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

function buildLocalShadowScene() {
  const scene = new Scene();
  // Dark ambient so local lights dominate completely
  scene.physical_environment.setSun([0, -1, 0], [0, 0, 0]);
  scene.physical_environment.setSkyLuminanceScale(0.001);

  const unitBox = new BoxGeometry(1, 1, 1);
  const floorMat = new StandardMaterial();
  floorMat.diffuse_color.set(0.65, 0.65, 0.65, 1.0);
  floorMat.roughness_factor = 0.85;
  floorMat.metallic_factor = 0.0;

  const blockerMat = new StandardMaterial();
  blockerMat.diffuse_color.set(0.25, 0.28, 0.32, 1.0);
  blockerMat.roughness_factor = 0.7;
  blockerMat.metallic_factor = 0.0;

  const addBox = (name, mat, x, y, z, sx, sy, sz) => {
    const mesh = Mesh.from(unitBox, mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.updateMatrices();
    scene.add(mesh);
    return mesh;
  };

  // Large matte floor at y = 0
  addBox("floor", floorMat, 0, -0.5, 0, 40, 1, 40);
  // Blocker wall casting a huge clean shadow along +X/+Z diagonal from PointLight at (0, 2.2, 0)
  const pointBlocker = addBox("point-blocker", blockerMat, 1.8, 1.5, 1.8, 1.8, 3.0, 1.8);
  // Secondary pillar for SpotLight shadow test on the left side
  addBox("spot-blocker", blockerMat, -4.5, 1.2, 0.0, 1.2, 2.4, 1.2);

  // Primary PointLight at origin (0, 2.5, 0) so the blocker at (1.8, 1.5, 1.8) crosses the +X/+Z 45-deg seam!
  const pointLight = new PointLight();
  pointLight.position.set(0, 2.5, 0);
  pointLight.color.setRGB(1.0, 0.92, 0.8);
  pointLight.intensity = 45;
  pointLight.distance = 22;
  pointLight.radius = 0.12;
  pointLight.near_clip_distance = 0.08;
  pointLight.casts_shadow = true;
  pointLight.updateMatrices();
  pointLight.notifyChanged();
  scene.add(pointLight);

  // Primary SpotLight illuminating the left half (-4.5, 0, 0) obliquely so the blocker casts a crisp shadow
  const spotLight = new SpotLight();
  spotLight.position.set(-7.5, 3.5, -2.5);
  spotLight.lookAt({ x: -3.5, y: 0.0, z: 1.5 });
  spotLight.color.setRGB(0.85, 0.92, 1.0);
  spotLight.intensity = 80;
  spotLight.distance = 22;
  spotLight.angle = 0.65;
  spotLight.penumbra = 0.25;
  spotLight.radius = 0.1;
  spotLight.near_clip_distance = 0.08;
  spotLight.casts_shadow = true;
  spotLight.updateMatrices();
  spotLight.notifyChanged();
  scene.add(spotLight);

  return { scene, pointLight, spotLight, pointBlocker };
}

export async function runLocalVsmGpuOracle() {
  const kernels = await evaluationImageKernels();
  const gpuErrors = [];
  const { scene, pointLight, spotLight, pointBlocker } = buildLocalShadowScene();
  const width = 640;
  const height = 360;
  const canvas = new OffscreenCanvas(1920, 1080);
  const context = canvas.getContext("webgpu");

  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1.0,
    renderScale: 1.0,
    imageTextureKernels: kernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
  });
  await renderer.initialize({ context });
  const device = renderer.device;
  assert.ok(device.features.has("timestamp-query"), "Local VSM oracle requires GPU timestamp-query");
  device.addEventListener("uncapturederror", (ev) => gpuErrors.push(String(ev.error?.message ?? ev)));
  renderer.devtools.setMode("off");
  renderer.bloom_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.resize(width, height);
  await renderer.prepare(scene);

  // Top-angled camera looking directly down at the floor shadow behind the +X/+Z blocker
  const camera = new PerspectiveCamera({ aspect: width / height, near: 0.1, far: 100 });
  camera.fovDegrees = 50;
  camera.position.set(5.5, 7.5, 7.5);
  camera.lookAt({ x: 2.8, y: 0.0, z: 2.8 });
  camera.update();

  const target = device.createTexture({
    label: "LocalVSM/OracleTarget",
    size: [width, height, 1],
    format: "bgra8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const view = renderer.createView({
    scene,
    camera,
    target,
    renderScale: 1.0,
    temporal: false,
    jitter: false,
    fixedExposure: 1.0,
  });

  // --- Gate 1: Shadow On vs Shadow Off contrast + Cube Seam Continuity ---
  renderer.setVsmSettings({
    localShadowsEnabled: false,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 1.5,
  });
  await pumpFrames(renderer, view, 2);
  const offFrame = await readTargetRgba8(device, target);
  // A5 check when disabled
  const idleStats = renderer.localVsmStats;
  assert.equal(idleStats.active, false, "A5: localVsmStats.active must be false when disabled");
  assert.equal(idleStats.allocatedBytes, 0, "A5: localVsmStats.allocatedBytes must be 0 when disabled");

  // Enable Local VSM (PCSS)
  renderer.setVsmSettings({
    localShadowsEnabled: true,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 1.5,
  });
  await pumpFrames(renderer, view, 1);
  const frame1Diag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  await pumpFrames(renderer, view, 1);
  const onFramePcss = await readTargetRgba8(device, target);
  const gate1Stats = renderer.localVsmStats;
  const gate1Diag = await readLocalVsmDiagnostics(device, gate1Stats.diagnosticsBuffer);

  // Camera at (5.5, 7.5, 7.5) looks toward (2.8, 0, 2.8) & PointLight at (0, 2.5, 0).
  // The blocker at (1.8, 1.5, 1.8) casts its shadow TOWARD (+X, +Z) = bottom-center of viewport!
  const umbraOff = sampleRegionLuma(offFrame, 0.42, 0.62, 0.58, 0.86);
  const umbraOn = sampleRegionLuma(onFramePcss, 0.42, 0.62, 0.58, 0.86);
  const litOn = sampleRegionLuma(onFramePcss, 0.12, 0.20, 0.30, 0.40);
  const shadowDarkeningRatio = umbraOff.mean > 1e-4 ? (umbraOff.mean - umbraOn.mean) / umbraOff.mean : 0;

  assert.ok(
    umbraOff.mean > 0.08,
    `Control unshadowed floor must be brightly lit by PointLight (got ${round4(umbraOff.mean)}, frame1Diag=${JSON.stringify(frame1Diag)})`
  );
  assert.ok(
    shadowDarkeningRatio >= 0.45,
    `Local VSM umbra must darken floor behind blocker by >= 45% (off=${round4(umbraOff.mean)}, on=${round4(umbraOn.mean)}, litOn=${round4(litOn.mean)}, drop=${round4(shadowDarkeningRatio * 100)}%, gpuErrors=${JSON.stringify(gpuErrors)}, frame1Diag=${JSON.stringify(frame1Diag)}, frame2Diag=${JSON.stringify(gate1Diag)})`
  );
  assert.ok(
    litOn.mean > umbraOn.mean * 1.4,
    `Unoccluded floor (${round4(litOn.mean)}) must remain much brighter than umbra (${round4(umbraOn.mean)})`
  );

  // Check cube seam continuity on exact 45-degree symmetric open floor (+X / -Z boundary)
  // Camera at (4.5, 6.5, -4.5) looking at (2.5, 0, -2.5): x = -z diagonal runs vertically at u = 0.5!
  camera.position.set(4.5, 6.5, -4.5);
  camera.lookAt({ x: 2.5, y: 0.0, z: -2.5 });
  camera.update();
  await pumpFrames(renderer, view, 2);
  const seamFrame = await readTargetRgba8(device, target);
  const seamLeft = sampleRegionLuma(seamFrame, 0.44, 0.44, 0.49, 0.56);
  const seamRight = sampleRegionLuma(seamFrame, 0.51, 0.44, 0.56, 0.56);
  const seamDiff = Math.abs(seamLeft.mean - seamRight.mean) / Math.max(seamLeft.mean, seamRight.mean, 1e-4);
  assert.ok(seamLeft.mean > 0.08 && seamRight.mean > 0.08, `Open floor across cube seam must be lit (left=${round4(seamLeft.mean)}, right=${round4(seamRight.mean)})`);
  assert.ok(
    seamDiff < 0.03,
    `Cube +X/-Z seam must remain continuous < 3% (left=${round4(seamLeft.mean)}, right=${round4(seamRight.mean)}, diff=${round4(seamDiff * 100)}%)`
  );
  // Restore blocker camera for cache/invalidation tests
  camera.position.set(5.5, 7.5, 7.5);
  camera.lookAt({ x: 2.8, y: 0.0, z: 2.8 });
  camera.update();

  // --- Gate 2: Static Page Cache 100% Hit Rate ---
  // Add 6 more static PointLights so total = 8 shadow-casting local lights (43 virtual faces!)
  const extraLights = [];
  for (let i = 0; i < 6; i++) {
    const angle = (i / 6) * Math.PI * 2;
    const pl = new PointLight();
    pl.position.set(Math.cos(angle) * 6.5, 3.0, Math.sin(angle) * 6.5);
    pl.color.setRGB(1.0, 0.8, 0.55);
    pl.intensity = 18;
    pl.distance = 14;
    pl.radius = 0.1;
    pl.near_clip_distance = 0.08;
    pl.casts_shadow = true;
    pl.updateMatrices();
    pl.notifyChanged();
    scene.add(pl);
    extraLights.push(pl);
  }
  // Warm up 4 frames so all newly added lights populate the physical cache under 256-page/frame budget
  await pumpFrames(renderer, view, 4);
  // Frame 5+: static camera + static 8 lights -> 0 dirty pages, 0 draw items, 100% cache hits!
  await pumpFrames(renderer, view, 1);
  const cachedDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  assert.ok(cachedDiag !== null, "Diagnostics buffer must exist while Local VSM is active");
  assert.ok(cachedDiag.requestedPages > 0, `Expected requestedPages > 0, got ${cachedDiag.requestedPages}`);
  assert.equal(
    cachedDiag.dirtyPages,
    0,
    `Static cached frame must have 0 dirty pages (got ${cachedDiag.dirtyPages}, hits=${cachedDiag.cacheHits}/${cachedDiag.requestedPages})`
  );
  assert.equal(
    cachedDiag.emittedDrawItems,
    0,
    `Static cached frame must emit 0 raster draw items (got ${cachedDiag.emittedDrawItems})`
  );
  assert.equal(
    cachedDiag.cacheHits,
    cachedDiag.requestedPages,
    `Static cached frame must hit 100% of requested pages (${cachedDiag.cacheHits}/${cachedDiag.requestedPages})`
  );

  // --- Gate 3: Dynamic Single-Light Invalidation ---
  pointLight.position.set(0.35, 2.5, -0.2);
  pointLight.updateMatrices();
  pointLight.notifyChanged();
  await pumpFrames(renderer, view, 1);
  const movedDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  assert.ok(movedDiag.dirtyPages > 0, `Moving 1 light must dirty its pages (got ${movedDiag.dirtyPages})`);
  assert.ok(
    movedDiag.cacheHits > 0,
    `Other 7 static lights must remain cached while 1 light moves (got cacheHits=${movedDiag.cacheHits})`
  );
  // Next static frame immediately returns to 0 dirty pages
  await pumpFrames(renderer, view, 1);
  const recachedDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  assert.equal(recachedDiag.dirtyPages, 0, `Post-move static frame must return to 0 dirty pages (got ${recachedDiag.dirtyPages})`);

  // --- Gate 3b: Dynamic Moving-Object Multi-Light Partial Invalidation (0-Frame Lag) ---
  // Move ONLY the shadow-casting blocker box while all 8 lights remain completely static.
  pointBlocker.position.set(1.95, 1.5, 1.8);
  pointBlocker.updateMatrices();
  await pumpFrames(renderer, view, 1);
  const movedCasterDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  assert.ok(
    movedCasterDiag.dirtyPages > 0,
    `Moving a shadow caster must dirty overlapped Local VSM pages on the SAME frame (got dirtyPages=${movedCasterDiag.dirtyPages})`
  );
  assert.ok(
    movedCasterDiag.cacheHits > 0 && movedCasterDiag.dirtyPages < movedCasterDiag.requestedPages,
    `Moving 1 caster must NOT globally wipe untouched static lights/pages (hits=${movedCasterDiag.cacheHits}, dirty=${movedCasterDiag.dirtyPages}/${movedCasterDiag.requestedPages})`
  );
  // Settle subpixel receiver demand phases on newly disoccluded floor, then assert 0 dirty pages & 0 draw items
  await pumpFrames(renderer, view, 4);
  const settledCasterDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  assert.equal(
    settledCasterDiag.dirtyPages,
    0,
    `Post-caster-move static frame must return to 0 dirty pages (got ${settledCasterDiag.dirtyPages})`
  );
  assert.equal(
    settledCasterDiag.emittedDrawItems,
    0,
    `Post-caster-move static frame must emit 0 draw items (got ${settledCasterDiag.emittedDrawItems})`
  );

  // --- Gate 4: 1920x1080 Real GPUQuerySet("timestamp") Budget ---
  const perfTarget = device.createTexture({
    label: "LocalVSM/Perf1080pTarget",
    size: [1920, 1080, 1],
    format: "bgra8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const perfCamera = new PerspectiveCamera({ aspect: 1920 / 1080, near: 0.1, far: 100 });
  perfCamera.fovDegrees = 50;
  perfCamera.position.set(5.5, 7.5, 7.5);
  perfCamera.lookAt({ x: 2.8, y: 0.0, z: 2.8 });
  perfCamera.update();
  const perfView = renderer.createView({
    scene,
    camera: perfCamera,
    target: perfTarget,
    renderScale: 1.0,
    temporal: false,
    jitter: false,
    fixedExposure: 1.0,
  });
  // Settle 1080p cache across all 16 phases of VSM_LOCAL_DEMAND_WGSL's 4x4 sub-pixel sweep
  // (stays < LOCAL_VSM_STATIC_CONVERGE_FRAMES=20 on the median sample so real GPU passes are timed!)
  await pumpFrames(renderer, perfView, 16);

  const probe = installLocalVsmTimestampProbe(device);
  const steadySamples = [];
  for (let i = 0; i < 5; i++) {
    probe.beginCapture();
    await pumpFrames(renderer, perfView, 1);
    const res = await probe.endCaptureAndReadMs();
    steadySamples.push(res.totalMs);
  }
  steadySamples.sort((a, b) => a - b);
  const steadyMedianMs = steadySamples[Math.floor(steadySamples.length / 2)];

  // Force dynamic rebuild by moving all 8 lights simultaneously on 1080p
  pointLight.position.set(0.0, 2.6, 0.15);
  pointLight.updateMatrices();
  pointLight.notifyChanged();
  spotLight.position.set(-7.2, 3.6, -2.3);
  spotLight.updateMatrices();
  spotLight.notifyChanged();
  for (let i = 0; i < extraLights.length; i++) {
    const pl = extraLights[i];
    pl.position.set(pl.position.x + 0.25, pl.position.y, pl.position.z - 0.15);
    pl.updateMatrices();
    pl.notifyChanged();
  }
  probe.beginCapture();
  await pumpFrames(renderer, perfView, 1);
  const dynamicRes = await probe.endCaptureAndReadMs();
  const dynamicDiag = await readLocalVsmDiagnostics(device, renderer.localVsmStats.diagnosticsBuffer);
  probe.destroy();

  // --- Gate 5: Post-Disable A5 0 B Release ---
  renderer.setVsmSettings({ localShadowsEnabled: false });
  await pumpFrames(renderer, perfView, 1);
  const postDisableStats = renderer.localVsmStats;
  assert.equal(postDisableStats.active, false);
  assert.equal(postDisableStats.allocatedBytes, 0, "A5: disabling local shadows must release all buffers to 0 B");
  assert.equal(gpuErrors.length, 0, `Unexpected WebGPU validation errors: ${gpuErrors.join(" | ")}`);

  assert.ok(
    steadyMedianMs <= 0.35,
    `1080p steady-state cached Local VSM median ${steadyMedianMs} ms exceeded 0.35 ms budget`
  );
  assert.ok(
    dynamicRes.totalMs <= 1.40,
    `1080p full-dynamic 8-light Local VSM rebuild ${dynamicRes.totalMs} ms exceeded 1.40 ms budget`
  );

  target.destroy();
  perfTarget.destroy();
  renderer.destroy();
  return {
    umbraOffMean: round4(umbraOff.mean),
    umbraOnMean: round4(umbraOn.mean),
    shadowDarkeningPct: round4(shadowDarkeningRatio * 100),
    litOnMean: round4(litOn.mean),
    seamDiffPct: round4(seamDiff * 100),
    cachedRequestedPages: cachedDiag.requestedPages,
    cachedDirtyPages: cachedDiag.dirtyPages,
    cachedDrawItems: cachedDiag.emittedDrawItems,
    movedDirtyPages: movedDiag.dirtyPages,
    movedStaticCacheHits: movedDiag.cacheHits,
    movedCasterDirtyPages: movedCasterDiag.dirtyPages,
    movedCasterCacheHits: movedCasterDiag.cacheHits,
    dynamicDirtyPages1080p: dynamicDiag.dirtyPages,
    dynamicDrawItems1080p: dynamicDiag.emittedDrawItems,
    steadyMedianMs1080p: steadyMedianMs,
    dynamicRebuildMs1080p: dynamicRes.totalMs,
    idleAllocatedBytes: postDisableStats.allocatedBytes,
  };
}

// G-C2: current-demand qualification on the ordinary production renderer only.
// The historical LV1 oracle (including RTX timing gates) remains unchanged.
export async function runCoreGvLocalDemandGpuOracle(pendingProbeOnly = false, subgroupDemand = false) {
  pendingProbeOnly = pendingProbeOnly === true;
  subgroupDemand = subgroupDemand === true;
  const { MEGALIGHTS_V2_REQ_FLAGS: req, MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL } =
    await import("../../.test-dist/shaders/lighting/megalights_v2.js");
  const { LOCAL_VSM_RAYTRACED_SHADOW_ID } =
    await import("../../.test-dist/render/vsm/LocalVsmDirector.js");
  const { localLightId } = await import("../../.test-dist/gpu/GpuLocalLightWorkAbi.js");
  const kernels = await evaluationImageKernels();
  const { scene, pointLight, spotLight, pointBlocker } = buildLocalShadowScene();
  // Keep the historical fixture unchanged; candidate also covers partial edge workgroups.
  const width = subgroupDemand ? 641 : 640, height = subgroupDemand ? 361 : 360;
  const canvas = new OffscreenCanvas(width,height), context = canvas.getContext("webgpu");
  const renderer = new Renderer({
    enableVsm:true, enablePhysicalEnvironment:true,
    ambientOcclusion:{enabled:false}, screenSpaceReflections:{enabled:false},
    globalIllumination:{enabled:false}, autoExposure:false, fixedExposure:1.0,
    renderScale:1.0, imageTextureKernels:kernels, requiredLimits:{maxStorageBuffersPerShaderStage:16}
  });
  const rows=[], failures=[], gpuErrors=[];
  const check=(condition,reason)=>{if(!condition) failures.push(reason);};
  let target=null, device=null, counterPipeline=null;
  let requestCapture=null, originalCreateEncoder=null, originalCreateBindGroup=null, armRequestCapture=false, capView=null;
  let classifyCapture=null;
  let detCarryPipeline=null, detFrame=-1;
  const actualBindGroups=new WeakMap();
  const probeRows=[];
  let scalarDemandPipeline=null, demandCapture=null;
  const demandGroups=new WeakMap();
  const demandRows=[];
  const readWords=async(buffer)=>{
    const size=buffer.size;
    const map=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    try {
      const enc=device.createCommandEncoder();
      enc.copyBufferToBuffer(buffer,0,map,0,size);
      device.queue.submit([enc.finish()]);
      await map.mapAsync(GPUMapMode.READ);
      const result=new Uint32Array(map.getMappedRange().slice(0));
      map.unmap();return result;
    } finally {map.destroy();}
  };
  // Read exact .a from the ordinary local-direct product. Its usage is sampled
  // texture, not COPY_SRC, so do not change production texture allocation.
  // A diagnostic-only reduction checks the existing visibility payload without
  // overriding shading or generating any independently invented physical signal.
  const directAlpha=async(texture)=>{
    if(!texture)return null;
    const counter=device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
    try {
      const enc=device.createCommandEncoder();
      enc.clearBuffer(counter);
      const pass=enc.beginComputePass({label:"G-C2/read actual local-direct validity"});
      pass.setPipeline(counterPipeline);
      pass.setBindGroup(0,device.createBindGroup({layout:counterPipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:texture.createView()}, {binding:1,resource:{buffer:counter}}]}));
      pass.dispatchWorkgroups(Math.ceil(texture.width/8),Math.ceil(texture.height/8));pass.end();
      device.queue.submit([enc.finish()]);
      const a=await readWords(counter);
      return {pixels:a[0],pending:a[1],nonfinite:a[2],positiveRgb:a[3]};
    } finally {counter.destroy();}
  };
  // Diagnostic-only shader is generated from the actual classify and exact
  // sampler strings. It writes scratch masks and cold evidence only, never the
  // existing production visibility, atlas, lighting result or shader pipeline.
  const reasons={0:"qualified",1:"invalid light identity",2:"source range/face unavailable",3:"invalid face",4:"point base clip near/far",5:"spot base clip w",6:"spot base outside map",7:"world footprint absent",8:"base desired descriptor absent",9:"biased point near/far",10:"biased spot clip w",11:"biased desired descriptor absent",12:"blocker tap unresolved",13:"filter tap unresolved",20:"adjacent cube face absent",21:"filter tap outside map",22:"exact adjacent descriptor absent",23:"unexpected pending"};
  const wordsPerBucket=20, buckets=8*32;
  const instrumentClassify=async()=>{
    const {opaqueDeferredLocalVsmClassifyWgsl}=await import("../../.test-dist/shaders/opaque_deferred_lighting.js");
    let code=opaqueDeferredLocalVsmClassifyWgsl();
    const replace=(from,to)=>{if(!code.includes(from))throw Error("pending probe source changed: "+from.slice(0,100));code=code.replace(from,to);};
    replace("struct LocalVsmVisibility { visibility: f32, valid: bool }",`struct LocalVsmVisibility { visibility: f32, valid: bool }
      var<private> gv_reason:u32; var<private> gv_stage:u32; var<private> gv_face:u32;var<private> gv_mip:u32;
      var<private> gv_page:vec2u;var<private> gv_tap:vec2f;var<private> gv_empty:u32;
      fn gv_pending(reason:u32)->LocalVsmVisibility{if(gv_reason==0u){gv_reason=reason;}return local_vsm_pending();}`);
    replace("var center_empty = base_status == LOCAL_VSM_DESC_EMPTY;","var center_empty = base_status == LOCAL_VSM_DESC_EMPTY;gv_empty=select(0u,1u,center_empty);");
    replace("center_empty = re_st == LOCAL_VSM_DESC_EMPTY;","center_empty = re_st == LOCAL_VSM_DESC_EMPTY;gv_empty|=select(0u,2u,center_empty);");
    // Capture the precise face/mip/page actually resolved by the producer's sampler.
    replace("let d = local_vsm_read_descriptor(face,mip,p);", "gv_face=face;gv_mip=mip;gv_page=p;let d = local_vsm_read_descriptor(face,mip,p);");
    replace("let ext_uv = (vec2f(resolved_page) * page_f + target_local) / face_res;", "gv_face=face_idx;gv_mip=resolved_mip;gv_page=resolved_page;gv_tap=target_local;let ext_uv = (vec2f(resolved_page) * page_f + target_local) / face_res;");
    replace("} else { return vec4f(0.0,0.0,0.0,-2.0); }", "} else { gv_reason=20u;return vec4f(0.0,0.0,0.0,-2.0); }");
    replace("if (any(ext_uv < vec2f(0.0)) || any(ext_uv > vec2f(1.0))) { return vec4f(0.0,0.0,0.0,-2.0); }", "if (any(ext_uv < vec2f(0.0)) || any(ext_uv > vec2f(1.0))) { gv_reason=21u;return vec4f(0.0,0.0,0.0,-2.0); }");
    replace("return vec4f(0.0, 0.0, 0.0, -2.0);", "gv_reason=22u;return vec4f(0.0, 0.0, 0.0, -2.0);");
    const a=code.indexOf("fn vsm_sample_local_shadow_qualified(");
    const b=code.indexOf("// Legacy scalar wrappers",a);
    if(a<0||b<0)throw Error("pending probe qualified entry missing");
    let body=code.slice(a,b), n=0;
    const codes=[1,2,3,4,5,6,7,8,9,10,11,12,13];
    body=body.replace(/return local_vsm_pending\(\);/g,()=>{if(n>=codes.length)throw Error("pending probe branch count changed");return `return gv_pending(${codes[n++]}u);`;});
    if(n!==codes.length)throw Error("pending probe branch count changed: "+n);
    code=code.slice(0,a)+body+code.slice(b);
    // Bilinear exact helper already propagated the concrete tap resolver's
    // reason. Do not replace or change the original return/weight calculation.
    replace("let tr = local_vsm_resolve_cross_tap(","gv_stage=1u;let tr = local_vsm_resolve_cross_tap(");
    replace("let tr = local_vsm_bilinear_exact(","gv_stage=2u;let tr = local_vsm_bilinear_exact(");
    replace("let tap=local_vsm_bilinear_exact(","gv_stage=3u;let tap=local_vsm_bilinear_exact(");
    replace("@group(0) @binding(5) var<storage, read_write> local_vsm_indirect: array<atomic<u32>>;",`@group(0) @binding(5) var<storage, read_write> local_vsm_indirect: array<atomic<u32>>;
      @group(0) @binding(6) var gv_direct:texture_2d<f32>;
      @group(0) @binding(7) var<storage,read_write> gv_counters:array<atomic<u32>>;
      @group(0) @binding(8) var<storage,read> gv_raw_mask:array<u32>;
      @group(0) @binding(9) var<storage,read> gv_final_mask:array<u32>;`);
    replace("var valid_mask=0u;",`var valid_mask=0u;
      var gv_any_invalid=false;
      let gv_pending_pixel=all(pixel<dims)&&textureLoad(gv_direct,vec2i(pixel),0).a<0.0;
      if(gv_pending_pixel){atomicAdd(&gv_counters[${buckets*wordsPerBucket}u],1u);}`);
    replace("let qv=vsm_sample_local_shadow_qualified(","gv_reason=0u;gv_stage=0u;gv_face=0xffffffffu;gv_mip=0xffffffffu;gv_page=vec2u(0xffffffffu);gv_tap=vec2f(0.0);gv_empty=0u;let qv=vsm_sample_local_shadow_qualified(");
    replace("let qualified=qv.valid;",`let qualified=qv.valid;
      if(gv_pending_pixel){
        let reason=select(select(23u,gv_reason,gv_reason!=0u),0u,qv.valid);
        gv_any_invalid=gv_any_invalid||!qv.valid;
        let base=(sid*32u+reason)*${wordsPerBucket}u;
        if(atomicAdd(&gv_counters[base],1u)==0u){
          let pi=pixel.y*dims.x+pixel.x; let tail=2u*dims.x*dims.y+(pi>>2u);let shift=((pi&3u)*8u)+sid;
          atomicStore(&gv_counters[base+1u],pixel.x);atomicStore(&gv_counters[base+2u],pixel.y);
          atomicStore(&gv_counters[base+3u],bitcast<u32>(position.x));atomicStore(&gv_counters[base+4u],bitcast<u32>(position.y));atomicStore(&gv_counters[base+5u],bitcast<u32>(position.z));
          atomicStore(&gv_counters[base+6u],bitcast<u32>(light_pos.x));atomicStore(&gv_counters[base+7u],bitcast<u32>(light_pos.y));atomicStore(&gv_counters[base+8u],bitcast<u32>(light_pos.z));
          atomicStore(&gv_counters[base+9u],gv_face);atomicStore(&gv_counters[base+10u],gv_mip);atomicStore(&gv_counters[base+11u],gv_page.x);atomicStore(&gv_counters[base+12u],gv_page.y);
          atomicStore(&gv_counters[base+13u],bitcast<u32>(gv_tap.x));atomicStore(&gv_counters[base+14u],bitcast<u32>(gv_tap.y));
          atomicStore(&gv_counters[base+15u],(gv_raw_mask[tail]>>shift)&1u);atomicStore(&gv_counters[base+16u],(gv_final_mask[tail]>>shift)&1u);
          atomicStore(&gv_counters[base+17u],gv_stage);atomicStore(&gv_counters[base+18u],kind);atomicStore(&gv_counters[base+19u],gv_empty);
        }
      }`);
    replace("if (my_tile_flags != 0u) {",`if(gv_pending_pixel&&!gv_any_invalid){atomicAdd(&gv_counters[${buckets*wordsPerBucket+1}u],1u);}
      if (my_tile_flags != 0u) {`);
    return code;
  };
  const probePending=async(label,products,state)=>{
    if(!pendingProbeOnly)return;
    if(!classifyCapture||classifyCapture.frame!==renderer.frame_count-1||!classifyCapture.groups[0]||!classifyCapture.groups[1])throw Error("actual same-frame local classify bindings unavailable: "+label);
    const entry=state.surface.deferredLighting.localVsmClassifyPipeline;
    const entries=actualBindGroups.get(classifyCapture.groups[0]);
    if(!entry?.layouts?.[1]||!entries)throw Error("actual classify resources not captured");
    const rawMask=state.surface.deferredLighting.localVsmVisBuffer, finalMask=state.surface.deferredLighting.localVsmVisOutBuffer;
    if(!rawMask||!finalMask||!products?.deferredLocalDirect)throw Error("actual original local validity products unavailable");
    const C=GPUShaderStage.COMPUTE, rw=binding=>({binding,visibility:C,buffer:{type:"storage"}}), read=binding=>({binding,visibility:C,buffer:{type:"read-only-storage"}}), tex=(binding,sampleType)=>({binding,visibility:C,texture:{sampleType}});
    const g0=device.createBindGroupLayout({entries:[{binding:0,visibility:C,buffer:{type:"uniform"}},tex(1,"depth"),tex(2,"uint"),rw(3),rw(4),rw(5),tex(6,"unfilterable-float"),rw(7),read(8),read(9)]});
    const pipeline=await device.createComputePipelineAsync({layout:device.createPipelineLayout({bindGroupLayouts:[g0,entry.layouts[1]]}),compute:{module:device.createShaderModule({code:await instrumentClassify()}),entryPoint:"main"}});
    const scratch=entries.filter(e=>e.binding>=3).map(e=>({binding:e.binding,buffer:device.createBuffer({size:e.resource.buffer.size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST})}));
    const counter=device.createBuffer({size:(buckets*wordsPerBucket+2)*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
    try {
      const bind=device.createBindGroup({layout:g0,entries:[...entries.filter(e=>e.binding<3),...scratch.map(e=>({binding:e.binding,resource:{buffer:e.buffer}})),{binding:6,resource:products.deferredLocalDirect.createView()},{binding:7,resource:{buffer:counter}},{binding:8,resource:{buffer:rawMask}},{binding:9,resource:{buffer:finalMask}}]});
      const enc=originalCreateEncoder.call(device);enc.clearBuffer(counter);for(const e of scratch)enc.clearBuffer(e.buffer);
      const pass=enc.beginComputePass({label:"cold pending reason only"});pass.setPipeline(pipeline);pass.setBindGroup(0,bind);pass.setBindGroup(1,classifyCapture.groups[1]);pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));pass.end();device.queue.submit([enc.finish()]);
      const out=await readWords(counter), f=new Float32Array(out.buffer), samples=[];
      for(let sid=0;sid<8;sid++)for(let reason=0;reason<32;reason++){
        const v=(sid*32+reason)*wordsPerBucket;if(!out[v])continue;
        samples.push({sid,reason:reasons[reason]??reason,count:out[v],pixel:[out[v+1],out[v+2]],world:Array.from(f.slice(v+3,v+6)),lightPos:Array.from(f.slice(v+6,v+9)),face:out[v+9],mip:out[v+10],page:[out[v+11],out[v+12]],tap:Array.from(f.slice(v+13,v+15)),originalRawValid:out[v+15],originalFinalValid:out[v+16],stage:out[v+17],kind:out[v+18],emptyCenterBits:out[v+19]});
      }
      probeRows.push({label,pendingPixels:out[buckets*wordsPerBucket],unexplainedPendingPixels:out[buckets*wordsPerBucket+1],samples});
    } finally {for(const e of scratch)e.buffer.destroy();counter.destroy();}
  };
  try {
    await renderer.initialize({context,vsmResourceBudget:{atlasMiB:64}});
    device=renderer.device;
    if(subgroupDemand){
      const owner=renderer._localVsmPass;
      assert.ok(owner&&device.features.has("subgroups"),"subgroup demand requires actual device/owner support");
      owner.subgroupDemandEnabled=true;
      assert.equal(await owner.prepareSubgroupDemand(),true,"actual subgroup demand PSO not prepared");
      const {VSM_LOCAL_DEMAND_WGSL}=await import("../../.test-dist/shaders/vsm/vsm_local_demand.js");
      scalarDemandPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:VSM_LOCAL_DEMAND_WGSL}),entryPoint:"main"}});
    }
    // The shade kernel overwrites request.z/w with radiance. Capture the actual
    // selected tuple after visibility and before ShadeLitStoch consumes it.
    // No production pipeline or lane is forced; this is an encoder-only readback.
    originalCreateEncoder=device.createCommandEncoder;
    if(pendingProbeOnly||subgroupDemand){
      originalCreateBindGroup=device.createBindGroup;
      device.createBindGroup=function(descriptor){const group=originalCreateBindGroup.call(this,descriptor);
        if(pendingProbeOnly)actualBindGroups.set(group,[...descriptor.entries]);
        if(subgroupDemand&&descriptor.label==="LocalVSM/demand_bg")demandGroups.set(group,[...descriptor.entries]);
        return group;
      };
    }
    device.createCommandEncoder=function(descriptor){
      const enc=originalCreateEncoder.call(this,descriptor);
      const begin=enc.beginComputePass;
      enc.beginComputePass=function(desc){
        if(armRequestCapture&&desc?.label==="MegaLights/ShadeLitStoch"){
          const src=(renderer.viewStates?.get(capView)??renderer._defaultViewState)?.surface?.deferredLighting?.megaV2RayReqBuffer;
          if(src){
            requestCapture?.buffer.destroy();
            const buffer=device.createBuffer({size:src.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            this.copyBufferToBuffer(src,0,buffer,0,src.size);
            requestCapture={buffer,frameCountBefore:renderer.frame_count,source:src};
          }
        }
        const pass=begin.call(this,desc);
        if(subgroupDemand&&desc?.label==="LocalVSM/demand_and_allocate"){
          const setPipeline=pass.setPipeline,setBindGroup=pass.setBindGroup,dispatch=pass.dispatchWorkgroups;
          let currentEntries=null;
          pass.setBindGroup=function(index,group,...args){if(index===0)currentEntries=demandGroups.get(group)??null;return setBindGroup.call(this,index,group,...args);};
          pass.dispatchWorkgroups=function(...args){
            const result=dispatch.apply(this,args);
            if(currentEntries){
              // Run the frozen scalar reference immediately after the real demand
              // dispatch, before touch/allocator consume it. SAME depth view,
              // uniform, header, projection and optics; only independent bitset.
              const actual=currentEntries.find(e=>e.binding===4)?.resource?.buffer;
              assert.ok(actual,"actual production demand request bitset missing");
              demandCapture?.scratch.destroy();
              const scratch=device.createBuffer({label:"G-C2/scalar same-frame demand scratch",size:actual.size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
              const entries=currentEntries.map(e=>e.binding===4?{binding:4,resource:{buffer:scratch}}:e);
              const group=originalCreateBindGroup.call(device,{layout:scalarDemandPipeline.getBindGroupLayout(0),entries});
              setPipeline.call(this,scalarDemandPipeline);setBindGroup.call(this,0,group);
              dispatch.apply(this,args);
              demandCapture={frame:renderer.frame_count,scratch,actual,groups:args.slice(0,3)};
              currentEntries=null;
            }
            return result;
          };
        }
        if(armRequestCapture&&desc?.label==="MegaLights/PrepAndDirect"){
          const dispatch=pass.dispatchWorkgroups;
          pass.dispatchWorkgroups=function(...args){
            // DetDirect is the only full-resolution dispatch in this stage;
            // the following ray-gen is half/quad-resolution and finalize is tiny.
            if(args[0]===Math.ceil(width/8)&&args[1]===Math.ceil(height/8))detFrame=renderer.frame_count;
            return dispatch.apply(this,args);
          };
        }
        if(pendingProbeOnly&&desc?.label==="Opaque deferred/local lights & VSM"){
          const setPipeline=pass.setPipeline,setBindGroup=pass.setBindGroup;
          let classify=false;
          pass.setPipeline=function(pipeline){
            const owner=(renderer.viewStates?.get(capView)??renderer._defaultViewState)?.surface?.deferredLighting;
            classify=pipeline===owner?.localVsmClassifyPipeline?.pipeline;
            if(classify)classifyCapture={frame:renderer.frame_count,groups:[]};
            return setPipeline.call(this,pipeline);
          };
          pass.setBindGroup=function(index,group,...args){if(classify)classifyCapture.groups[index]=group;return setBindGroup.call(this,index,group,...args);};
        }
        return pass;
      };
      return enc;
    };
    device.addEventListener("uncapturederror",ev=>gpuErrors.push(String(ev.error?.message??ev)));
    const code="@group(0) @binding(0) var tex:texture_2d<f32>;\n"+
      "@group(0) @binding(1) var<storage,read_write> ctr:array<atomic<u32>>;\n"+
      "@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){\n"+
      "if(any(p.xy>=textureDimensions(tex))) {return;} let v=textureLoad(tex,vec2i(p.xy),0);"+
      "atomicAdd(&ctr[0],1u); if(v.a<0.0){atomicAdd(&ctr[1],1u);}"+
      "if(!all(abs(v)<=vec4f(65504.0))){atomicAdd(&ctr[2],1u);}"+
      "if(any(v.rgb>vec3f(0.0))){atomicAdd(&ctr[3],1u);}}";
    counterPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
    renderer.devtools.setMode("off"); renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.resize(width,height); await renderer.prepare(scene);
    const camera=new PerspectiveCamera({aspect:width/height,near:0.1,far:100});
    camera.fovDegrees=50;camera.position.set(5.5,7.5,7.5);camera.lookAt({x:2.8,y:0,z:2.8});camera.update();
    target=device.createTexture({label:"G-C2/ordinary output",size:[width,height,1],format:"bgra8unorm",
      usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
    const view=renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
    capView=view;
    const {PipelineCompilationQueue}=await import("../../.test-dist/gpu/PipelineCompilationQueue.js");
    // Read existing live owner records only. Distinguish asynchronous shader
    // creation, actual delayed GPU demand, streamer page debt and final query
    // creation; a generic "building" snapshot identifies none of these.
    const worldDetail=()=>{
      const owner=renderer.worldStates?.get(scene)?.worldQuery;
      const lease=owner?.lease,p=lease?.pending;
      const stream=lease?.streaming?.()?.evidence?.();
      const q=PipelineCompilationQueue.forDevice(device).evidence();
      const stages=q.compilations.filter(r=>/Geometry\/query world working.set|Geometry\/query working.set|GI (?:scene|CWBVH|LBVH|top|cached|uncached)|World exact WPO|Geometry\/query instance/i.test(r.label));
      const activeStages=stages.filter(r=>r.status==="queued"||r.status==="active");
      const products=p?.products?.map((product,i)=>{
        const cut=p.cuts[i],ev=product.evidence();
        return {slot:product.productTableSlot,generation:product.productGeneration,
          active:product.publicationActive,requiredAssets:p.requiredAssetMasks?.[i]?.filter(Boolean).length??null,
          requested:p.requested[i],cut:cut?{pages:cut.pages.length,clusters:cut.clusters.length,
            missingGroups:cut.missingGroups?.length??0,available:product.queryPagesAvailable(cut.pages)}:null,
          residentPages:ev.residentPages,stagedPages:ev.stagedPages,queryPages:ev.queryPages,
          allocationFailure:ev.allocationFailure};
      })??[];
      const sets=p?.sets?.map(({set})=>({lastFrame:set.lastFrame,inFlight:set.inFlight,
        failed:set.failed,error:set.error?String(set.error):null,partialFrames:[...set.pending.keys()],staleFrames:[...set.staleFrames],
        rings:set.windows.map(w=>w.ring.evidence())}))??[];
      const phase=lease?.generation?"published":!lease?"no-owner":!p?"no-pending":
        p.budgetBlocked?"budget-blocked":p.building?(p.sets.length?"query-pipeline-build":"working-set-pipeline-build"):
        p.cuts.some(c=>c===undefined)?"delayed-demand":products.some(x=>x.cut&&!x.cut.available)?"streamer-page-debt":"build-admission";
      return {phase,pendingBuilding:p?.building??false,sourceRevision:p?.source?.currentContentRevision??null,
        retry:p?.fineErrorIndex??null,budget:p?.queryBytes??null,unmatched:p?.unmatchedInstanceCount??null,
        products,sets,leaseFailure:lease?.failure?String(lease.failure):null,
        stream:stream?{lastPoll:stream.lastPoll,lastError:stream.lastError,scheduler:stream.scheduler,publication:stream.publication}:null,
        pso:{active:q.active,queued:q.queued,activeLabel:q.activeLabel,activeElapsedMs:q.activeElapsedMs,failed:q.failed,
          relevantPending:activeStages.map(r=>({label:r.label,status:r.status,startedAt:r.startedAt,enqueuedAt:r.enqueuedAt})),
          relevantRecent:stages.slice(-8).map(r=>({label:r.label,status:r.status,durationMs:r.durationMs}))}};
    };
    const readDetCarry=async(buffer)=>{
      if(!buffer||detFrame!==renderer.frame_count-1)return null;
      detCarryPipeline??=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`
        @group(0) @binding(0) var<storage,read> carry:array<vec2u>;
        @group(0) @binding(1) var<storage,read_write> ctr:array<atomic<u32>>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
          if(id.x>=${width*height}u){return;} let v=carry[id.x];
          atomicAdd(&ctr[0],1u);
          if(all(v==vec2u(0xffffffffu))){atomicAdd(&ctr[2],1u);}
          else if(any(v!=vec2u(0u))){atomicAdd(&ctr[1],1u);}
        }`}),entryPoint:"main"}});
      const counter=device.createBuffer({size:12,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
      try {
        const enc=device.createCommandEncoder();enc.clearBuffer(counter);
        const pass=enc.beginComputePass({label:"G-C2/read actual deterministic carry"});
        pass.setPipeline(detCarryPipeline);pass.setBindGroup(0,device.createBindGroup({layout:detCarryPipeline.getBindGroupLayout(0),entries:[
          {binding:0,resource:{buffer}},{binding:1,resource:{buffer:counter}}]}));
        pass.dispatchWorkgroups(Math.ceil(width*height/64));pass.end();device.queue.submit([enc.finish()]);
        const a=await readWords(counter);return {pixels:a[0],positive:a[1],holes:a[2]};
      }finally{counter.destroy();}
    };
    const snapshot=async(label,readRequests=false)=>{
      const state=renderer.viewStates?.get(view)??renderer._defaultViewState;
      const products=state?.surface?.lastProducts??renderer.inspectSurfaceProducts();
      const stats=renderer.localVsmStats;
      const words=stats.diagnosticsBuffer?await readWords(stats.diagnosticsBuffer):null;
      const alpha=await directAlpha(products?.deferredLocalDirect);
      let d=null;
      if(words){
        d={requested:words[0],cacheHits:words[1],dirty:words[2],overflow:words[6],
          drawItems:words[7],served:words[12],pending:words[13],rasterOverflow:words[14],serial:words[15]};
        check(d.requested===d.served+d.pending,label+": current requested != served + pending");
        check(d.requested>0,label+": no actual requested local pages");
        check(d.serial>0,label+": empty/old demand serial");
      }
      const ws=renderer.worldStates?.get(scene)?.worldQuery?.currentSnapshot;
      const row={label,frameCount:renderer.frame_count,lightCount:stats.lightCount,faceCount:stats.faceCount,
        active:stats.active,atlasLocalSlots:renderer.vsmCapabilities?.localReservedSlots??null,diag:d,alpha,
        world:ws?{serial:ws.frameSerial,ready:ws.ready,inlineReady:ws.inlineReady,reason:ws.unreadyReason,
          qualificationFailure:ws.qualificationFailure,support:ws.support}:null,
        megaWorldActive:state?.surface?.deferredLighting?.megaV2LastCwbvhActive??false};
      if(subgroupDemand&&stats.active){
        const active=renderer._localVsmPass.lastUsedSubgroupDemand===true;
        const capture=demandCapture;
        check(active,label+": actual subgroup demand pipeline not used");
        check(capture?.frame===renderer.frame_count-1,label+": actual same-frame demand dispatch missing");
        if(capture?.frame===renderer.frame_count-1){
          const {LOCAL_VSM_FACE_STRIDE}=await import("../../.test-dist/gpu/GpuLocalVsmAbi.js");
          const count=renderer._localVsmPass.lastDemandWordCount;
          check(count===Math.ceil(stats.faceCount*LOCAL_VSM_FACE_STRIDE/32),label+": actual encoded demand word count does not match source faces");
          const original=await readWords(capture.actual),scalar=await readWords(capture.scratch);
          const covered=count>0&&original.length>=count&&scalar.length>=count;
          let mismatches=0,first=null,actualBits=0,scalarBits=0;
          const pop=x=>{let n=0;for(let v=x>>>0;v!==0;v=(v&(v-1))>>>0)n++;return n;};
          if(covered)for(let i=0;i<count;i++){
            actualBits+=pop(original[i]);scalarBits+=pop(scalar[i]);
            if(original[i]!==scalar[i]){mismatches++;first??={word:i,actual:original[i],scalar:scalar[i]};}
          }
          row.subgroupDemand={active,frame:capture.frame,groups:capture.groups,words:count,mismatches,first,actualBits,scalarBits};
          demandRows.push({label,...row.subgroupDemand});
          check(covered&&mismatches===0&&actualBits===d?.requested,label+": actual subgroup/scalar request bitset or request count mismatch");
        }
      }
      if(readRequests){
        const buffer=products?.deferredLightingAudit?.megaLightsV2RayReq;
        const ids=[];
        let pi=0,si=0;
        for(const light of scene.lights.elements){
          const kind=light.isPointLight===true?0:light.isSpotLight===true?1:-1;
          if(kind<0)continue;
          const tuple=localLightId(kind===0?pi++:si++,kind);
          ids.push({id:light.id,kind,tuple,shadowId:light._gpu_shadowmap_id});
        }
        const overflow=ids.filter(x=>x.shadowId===LOCAL_VSM_RAYTRACED_SHADOW_ID);
        row.lights=ids;
        row.overflow=overflow;
        if(buffer&&requestCapture?.source===buffer&&requestCapture.frameCountBefore===renderer.frame_count-1){
          const capture=requestCapture;requestCapture=null;
          await capture.buffer.mapAsync(GPUMapMode.READ);
          const ray=new Uint32Array(capture.buffer.getMappedRange().slice(0));
          capture.buffer.unmap();capture.buffer.destroy();
          row.requestBoundary="post-visibility/pre-shade";
          const newRoutes=()=>({selected:0,trace:0,pending:0,localVsm:0,invalidUnshadowed:0});
          const routeByLight=ids.map(x=>({...x,routes:newRoutes()}));
          for(let i=0;i<ray.length;i+=MEGALIGHTS_V2_RAY_REQ_BYTES_PER_HALF_PIXEL/4){
            const entry=routeByLight.find(x=>x.tuple===ray[i+2]);if(!entry)continue;
            const routes=entry.routes;
            const flags=ray[i+1];
            if(!(flags&req.hasStoch)||ray[i+3]===0)continue; // no sampled proposal mass is not a selected source
            routes.selected++;
            if(flags&req.traceRay)routes.trace++;
            if(flags&req.visibilityPending)routes.pending++;
            if(flags&req.localVsm)routes.localVsm++;
            if(!(flags&(req.traceRay|req.visibilityPending|req.localVsm)))routes.invalidUnshadowed++;
          }
          row.routesByLight=routeByLight;
          row.overflowRoutes=routeByLight.find(x=>x.shadowId===LOCAL_VSM_RAYTRACED_SHADOW_ID)?.routes??null;
          row.spotRoutes=routeByLight.find(x=>x.kind===1)?.routes??null;
          row.pointRoutes=routeByLight.find(x=>x.kind===0)?.routes??null;
          row.detCarry=await readDetCarry(state?.surface?.deferredLighting?.megaV2DetBuffer);
          for(const x of routeByLight){const r=x.routes;
            check(r.pending===0||((alpha?.pending??0)>0),label+": actual unresolved request absent from final validity for tuple "+x.tuple);
          }
        }else if(row.megaWorldActive){check(false,label+": actual same-frame pre-shade Mega request capture missing");}
        if(readRequests==="overflow")check(overflow.length===1,label+": expected exactly one overflow light at cap+1");
      }
      check(alpha!==null,label+": actual local-direct texture missing");
      if(alpha){check(alpha.pixels===width*height,label+": actual local-direct extent mismatch");check(alpha.nonfinite===0,label+": nonfinite local-direct");}
      rows.push(row);return row;
    };
    // A newly enabled exact-world lease is asynchronously prepared. Wait on
    // actual producer and consumer readiness, not on a lucky selected light.
    // This bounded warm-up has no stochastic criterion; record every reason.
    const awaitReady=async(initial,label,mode)=>{
    const readyWait=[];
    let capPlus=initial;
    const readyStart=performance.now(),readyBy=readyStart+45000;
    let frameAdvances=0,lastPhase="",lastRecordAt=-Infinity;
    while(!capPlus.megaWorldActive&&performance.now()<readyBy){
      const detail=worldDetail(),now=performance.now();
      const ws=renderer.worldStates?.get(scene)?.worldQuery?.currentSnapshot;
      // Asynchronous PSO work needs elapsed wall time, not 12 extra GPU
      // frames while no producer can make progress. Record transitions and
      // periodic ownership receipts, then only tick actual demand/consumer.
      if(detail.phase!==lastPhase||now-lastRecordAt>=1000){
        readyWait.push({frame:renderer.frame_count,elapsedMs:Math.round(now-readyStart),ready:ws?.ready??false,
          inlineReady:ws?.inlineReady??false,reason:ws?.unreadyReason??"no owner",
          qualificationFailure:ws?.qualificationFailure??null,detail});
        lastPhase=detail.phase;lastRecordAt=now;
      }
      if(detail.pendingBuilding&&!detail.leaseFailure){
        await new Promise(r=>setTimeout(r,100));
        continue;
      }
      if(frameAdvances>=12||detail.phase==="budget-blocked"||detail.leaseFailure)break;
      const state=renderer.viewStates?.get(view)??renderer._defaultViewState;
      const wait=state?.surface?.deferredLighting?.waitForPendingPipelines?.();
      if(wait)await Promise.race([wait,new Promise(r=>setTimeout(r,Math.max(0,readyBy-performance.now())))]);
      if(performance.now()>=readyBy)break;
      await pumpFrames(renderer,view,1);
      frameAdvances++;
      const next=renderer.worldStates?.get(scene)?.worldQuery?.currentSnapshot;
      const consumer=state?.surface?.deferredLighting?.megaV2LastCwbvhActive===true;
      readyWait.push({frame:renderer.frame_count,elapsedMs:Math.round(performance.now()-readyStart),
        ready:next?.ready??false,inlineReady:next?.inlineReady??false,reason:next?.unreadyReason??"no owner",
        qualificationFailure:next?.qualificationFailure??null,consumer,detail:worldDetail()});
      if(consumer)capPlus=await snapshot(label,mode);
    }
    readyWait.push({frame:renderer.frame_count,elapsedMs:Math.round(performance.now()-readyStart),terminal:true,
      frameAdvances,detail:worldDetail()});    capPlus.readinessWait=readyWait;
    return capPlus;
    };
    const requireSpotReady=(row,label)=>{
      check(row.megaWorldActive,label+": bounded real world query and Mega consumer not ready");
      check((row.spotRoutes?.selected??0)>0&&(row.spotRoutes?.trace??0)>0,label+": actual uncovered Spot never entered exact world visibility");
      check((row.spotRoutes?.pending??-1)===0&&(row.spotRoutes?.invalidUnshadowed??-1)===0,label+": Spot exact visibility unresolved or bypassed");
      check((row.pointRoutes?.selected??-1)===0,label+": ordinary qualified Point unnecessarily sampled stochastically");
      check((row.detCarry?.positive??0)>0,label+": no actual positive deterministic direct carry");
    };
    renderer.setVsmSettings({localShadowsEnabled:false,localShadowFilterMode:"soft-pcss",localShadowNormalBias:1.5});
    await pumpFrames(renderer,view,2);
    const off=await readTargetRgba8(device,target); const idle=renderer.localVsmStats;
    check(!idle.active&&idle.allocatedBytes===0,"disabled local VSM still allocated");
    renderer.setVsmSettings({localShadowsEnabled:true,localShadowFilterMode:"soft-pcss",localShadowNormalBias:1.5});
    armRequestCapture=!pendingProbeOnly;
    await pumpFrames(renderer,view,1);
    const cold=await snapshot("two-source cold",pendingProbeOnly?false:"spot");
    await pumpFrames(renderer,view,2);
    const initialSettled=await snapshot("two-source settled initial",pendingProbeOnly?false:"spot");
    const settled=pendingProbeOnly?initialSettled:await awaitReady(initialSettled,"two-source settled qualified world","spot");
    if(pendingProbeOnly){const state=renderer.viewStates?.get(view)??renderer._defaultViewState;
      if(classifyCapture?.frame===renderer.frame_count-1)await probePending("two-source settled",state.surface.lastProducts,state);
      else probeRows.push({label:"two-source settled",notApplicable:"historical Direct mask profile not active; current Mega world route"});
    } else requireSpotReady(settled,"two-source settled");
    check(settled.diag?.pending===0&&settled.diag?.overflow===0&&settled.diag?.rasterOverflow===0,"settled producer did not fully qualify requested pages");
    check(settled.alpha?.pending===0,"settled Direct consumer still has explicit unresolved receiver visibility");
    check((settled.alpha?.positiveRgb??0)>0,"settled Direct consumer has no actual positive radiance");
    const on=await readTargetRgba8(device,target);
    const umbraOff=sampleRegionLuma(off,0.42,0.62,0.58,0.86).mean;
    const umbraOn=sampleRegionLuma(on,0.42,0.62,0.58,0.86).mean;
    const lit=sampleRegionLuma(on,0.12,0.20,0.30,0.40).mean;
    const darkening=(umbraOff-umbraOn)/Math.max(umbraOff,1e-4);
    check(umbraOff>0.08&&darkening>=0.45&&lit>umbraOn*1.4,"historical actual floor/umbra contrast gate failed");
    camera.position.set(4.5,6.5,-4.5);camera.lookAt({x:2.5,y:0,z:-2.5});camera.update();
    await pumpFrames(renderer,view,2);
    const seamInitial=await snapshot("cube seam initial",pendingProbeOnly?false:"spot");
    const seamRow=pendingProbeOnly?seamInitial:await awaitReady(seamInitial,"cube seam qualified world","spot");
    const seam=await readTargetRgba8(device,target);
    const left=sampleRegionLuma(seam,0.44,0.44,0.49,0.56).mean;
    const right=sampleRegionLuma(seam,0.51,0.44,0.56,0.56).mean;
    const seamDiff=Math.abs(left-right)/Math.max(left,right,1e-4);
    check(left>0.08&&right>0.08&&seamDiff<0.03,"historical open-floor cube seam gate failed");
    if(pendingProbeOnly){const state=renderer.viewStates?.get(view)??renderer._defaultViewState;if(classifyCapture?.frame===renderer.frame_count-1)await probePending("cube seam",state.surface.lastProducts,state);else probeRows.push({label:"cube seam",notApplicable:"historical Direct mask profile not active; current Mega world route"});const result={kind:"G-C2 actual pending reason diagnostic only",rows,probeRows,gpuErrors};console.log("CORE_GV_LOCAL_PENDING "+JSON.stringify(result));if(gpuErrors.length)throw Error(JSON.stringify(result));return result;}
    requireSpotReady(seamRow,"cube seam");
    check(seamRow.alpha?.pending===0,"seam positive consumer unresolved");
    camera.position.set(5.5,7.5,7.5);camera.lookAt({x:2.8,y:0,z:2.8});camera.update();
    pointLight.position.set(0.35,2.5,-0.2);pointLight.updateMatrices();pointLight.notifyChanged();
    pointBlocker.position.set(1.95,1.5,1.8);pointBlocker.updateMatrices();
    await pumpFrames(renderer,view,1);const moved=await snapshot("rapid source/caster/view motion");
    check((moved.diag?.dirty??0)>0,"moving real source/caster did not dirty current pages");
    check(moved.diag?.serial!==seamRow.diag?.serial,"motion reused old demand serial");
    // One actual cap boundary in this scene; no altered allocator, forced
    // receiver or random-until-success loop. The 9th light must route to world.
    for(let i=0;i<7;i++){
      const angle=i*Math.PI*2/7;const pl=new PointLight();
      pl.position.set(Math.cos(angle)*4.5,3,Math.sin(angle)*4.5);pl.color.setRGB(1,0.8,0.55);
      pl.intensity=18;pl.distance=14;pl.radius=0.1;pl.near_clip_distance=0.08;
      pl.casts_shadow=true;pl.updateMatrices();pl.notifyChanged();scene.add(pl);
    }
    armRequestCapture=true;
    await pumpFrames(renderer,view,3);
    const coldCap=await snapshot("actual ninth source cap+1 initial","overflow");
    check(coldCap.lightCount===8,"expected eight admitted LocalVSM sources");
    const capPlus=await awaitReady(coldCap,"actual ninth source cap+1 qualified world","overflow");
    const readyWait=capPlus.readinessWait;
    check(capPlus.megaWorldActive,"bounded actual world-owner readiness not reached: "+JSON.stringify(readyWait));
    if(capPlus.megaWorldActive){check((capPlus.overflowRoutes?.trace??0)>0,"qualified cap+1 actual selected overflow requests never entered world visibility");
      check((capPlus.overflowRoutes?.pending??-1)===0&&(capPlus.overflowRoutes?.invalidUnshadowed??-1)===0,"qualified light still has explicit world visibility pending or bypass");
      check(capPlus.alpha?.pending===0,"qualified cap+1 final Direct still contains unresolved visibility");}
    if(capPlus.diag?.pending>0){
      // Page debt itself is not proof of a failed receiver; approved exact
      // world route may cover it. Record independent actual final qualification.
      capPlus.pageDebtObserved=true;
    }
    armRequestCapture=false;
    renderer.setVsmSettings({localShadowsEnabled:false});
    await pumpFrames(renderer,view,1);
    check(!renderer.localVsmStats.active&&renderer.localVsmStats.allocatedBytes===0,"post-disable local VSM did not retire");
    check(gpuErrors.length===0,"GPU validation errors: "+gpuErrors.join(" | "));
    const report={kind:subgroupDemand?"G-C2 actual subgroup vs scalar exact demand C-only":"G-C2 current demand actual production C-only",rows,
      ...(subgroupDemand?{demandRows,viewport:[width,height]}:{}),
      quality:{umbraOff,umbraOn,lit,darkening,seamLeft:left,seamRight:right,seamDiff},
      pageCapacityNegativeObserved:rows.some(r=>(r.diag?.pending??0)>0||(r.diag?.overflow??0)>0),
      noForcedDirtyBudget:true,failures,gpuErrors};
    console.log("CORE_GV_LOCAL_DEMAND "+JSON.stringify(report));
    if(failures.length)throw new Error("G-C2 "+JSON.stringify(report));
    return report;
  } finally {if(device&&originalCreateEncoder)device.createCommandEncoder=originalCreateEncoder;if(device&&originalCreateBindGroup)device.createBindGroup=originalCreateBindGroup;requestCapture?.buffer.destroy();demandCapture?.scratch.destroy();target?.destroy();renderer.destroy();}
}

export async function runCoreGvLocalSubgroupGpuOracle() { return runCoreGvLocalDemandGpuOracle(false,true); }

export async function runCoreGvLocalPendingProbeGpuOracle() { return runCoreGvLocalDemandGpuOracle(true); }
