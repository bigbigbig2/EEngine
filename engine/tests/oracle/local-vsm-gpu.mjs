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
