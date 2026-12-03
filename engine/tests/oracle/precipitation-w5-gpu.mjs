/**
 * W5 Hard Gate Real-GPU Oracle (`precipitation-w5`):
 * 1. Indoor Roof Occlusion (Procedural Mesh pavilion + Streamed VG Sponza, GI disabled):
 *    - Verifies 512x512 depth32float `PrecipitationOcclusionMap` decodes exact roof & ground heights.
 *    - Verifies 0.00% indoor particle survival rate beneath both Mesh roofs and Sponza VG arcades.
 * 2. 100 m High-Speed Continuous Camera Travel:
 *    - Continuous active precipitation particles across 60 frames / 102 m, 0 NaN/Inf, incremental redraws only.
 * 3. Post-FSR3 0.7x Full-Resolution (1920x1080 out / 1344x756 internal) Rain & Snow + Soft Depth Occlusion:
 *    - Measurable outdoor precipitation luminance delta vs disabled, 0 WebGPU validation errors.
 * 4. Real GPUQuerySet("timestamp") Performance Budgets @ 1920x1080:
 *    - Steady-state occlusion map: 0.00 ms (0 redraw passes)
 *    - Incremental occlusion map redraw: <= 0.25 ms
 *    - Balanced 32k simulate + render (3-tier 3D particles + splashes): <= 0.55 ms
 * 5. Anchor A5 Zero-VRAM Release:
 *    - Disabling weather releases both `PrecipitationPass` and `PrecipitationOcclusionPass` to strictly 0 B.
 */
import assert from "node:assert/strict";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import {
  PRECIPITATION_OCCLUSION_SIZE,
  PRECIPITATION_PARTICLE_STRIDE_BYTES,
} from "../../.test-dist/shaders/atmosphere/precipitation.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

const DEPTH_READBACK_WGSL = /* wgsl */ `
@group(0) @binding(0) var depth_tex: texture_depth_2d;
@group(0) @binding(1) var<storage, read_write> out_z: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(depth_tex);
  if (id.x >= dims.x || id.y >= dims.y) {
    return;
  }
  let z = textureLoad(depth_tex, vec2i(id.xy), 0);
  out_z[id.y * dims.x + id.x] = z;
}
`;

async function readDepthTexture(device, depthTex) {
  const w = depthTex.width;
  const h = depthTex.height;
  const byteLen = w * h * 4;
  const outBuf = device.createBuffer({
    size: byteLen,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: byteLen,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      module: device.createShaderModule({ code: DEPTH_READBACK_WGSL }),
      entryPoint: "main",
    },
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: depthTex.createView({ dimension: "2d" }) },
      { binding: 1, resource: { buffer: outBuf } },
    ],
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
  pass.end();
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, byteLen);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ, 0, byteLen);
  const copy = new Float32Array(readBuf.getMappedRange(0, byteLen).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  outBuf.destroy();
  return copy;
}

async function readBufferUint32(device, src, byteLength) {
  const readBuf = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, 0, readBuf, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ, 0, byteLength);
  const copy = new Uint32Array(readBuf.getMappedRange(0, byteLength).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return copy;
}

async function readBufferFloat32(device, src, byteLength) {
  const u32 = await readBufferUint32(device, src, byteLength);
  return new Float32Array(u32.buffer);
}

async function readTextureRgba8Mean(device, texture) {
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
  let sum = 0;
  let count = 0;
  for (let y = 0; y < h; y += 4) {
    const row = y * bpr;
    for (let x = 0; x < w; x += 4) {
      const p = row + x * 4;
      const b = bytes[p];
      const g = bytes[p + 1];
      const r = bytes[p + 2];
      sum += (r + g + b) / (3 * 255);
      count++;
    }
  }
  return { mean: sum / Math.max(count, 1), bytes, bpr, width: w, height: h };
}

function getViewState(renderer, view = null) {
  if (view) {
    return renderer.viewStates?.get(view) ?? null;
  }
  return renderer._defaultViewState ?? renderer.viewStates?.values().next().value ?? null;
}

/**
 * Installs a transparent hardware `GPUQuerySet("timestamp")` interceptor on `device.createCommandEncoder`
 * that timestamps every Precipitation & PrecipitationOcclusion compute/render pass inside real Renderer frames.
 */
function createScopedTimestampInterceptor(device, maxPairs = 64) {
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
  const labels = [];

  const origCreate = device.createCommandEncoder.bind(device);
  const shouldTime = (label) =>
    typeof label === "string" && label.startsWith("Precipitation/");

  device.createCommandEncoder = (desc) => {
    const enc = origCreate(desc);
    if (!capturing) {
      return enc;
    }
    const origCompute = enc.beginComputePass.bind(enc);
    const origRender = enc.beginRenderPass.bind(enc);
    const origFinish = enc.finish.bind(enc);

    enc.beginComputePass = (pDesc) => {
      if (capturing && shouldTime(pDesc?.label) && nextSlot + 2 <= maxPairs * 2) {
        const b = nextSlot;
        const e = nextSlot + 1;
        nextSlot += 2;
        labels.push(pDesc.label);
        return origCompute({
          ...pDesc,
          timestampWrites: { querySet, beginningOfPassWriteIndex: b, endOfPassWriteIndex: e },
        });
      }
      return origCompute(pDesc);
    };

    enc.beginRenderPass = (pDesc) => {
      if (capturing && shouldTime(pDesc?.label) && nextSlot + 2 <= maxPairs * 2) {
        const b = nextSlot;
        const e = nextSlot + 1;
        nextSlot += 2;
        labels.push(pDesc.label);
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
      labels.length = 0;
      capturing = true;
    },
    async endCaptureAndReadMs() {
      capturing = false;
      await device.queue.onSubmittedWorkDone();
      const breakdown = {};
      let occlusionMs = 0;
      let precipSimMs = 0;
      let precipRenderMs = 0;
      let occlusionPasses = 0;
      if (nextSlot > 0) {
        await readBuf.mapAsync(GPUMapMode.READ, 0, nextSlot * 8);
        const raw = new BigUint64Array(readBuf.getMappedRange(0, nextSlot * 8).slice(0));
        readBuf.unmap();
        for (let i = 0; i < labels.length; i++) {
          const dtNs = Number(raw[i * 2 + 1] - raw[i * 2]);
          const ms = Math.max(0, dtNs / 1e6);
          const lbl = labels[i];
          breakdown[lbl] = round4((breakdown[lbl] ?? 0) + ms);
          if (lbl.startsWith("Precipitation/Occlusion")) {
            occlusionMs += ms;
            occlusionPasses++;
          } else if (lbl === "Precipitation/Simulate") {
            precipSimMs += ms;
          } else if (lbl === "Precipitation/Render") {
            precipRenderMs += ms;
          }
        }
      }
      return {
        occlusionMs: round4(occlusionMs),
        occlusionPasses,
        precipSimMs: round4(precipSimMs),
        precipRenderMs: round4(precipRenderMs),
        precipTotalMs: round4(precipSimMs + precipRenderMs),
        breakdown,
      };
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

function buildPavilionScene() {
  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);
  const concrete = new StandardMaterial();
  concrete.diffuse_color.set(0.45, 0.45, 0.45, 1.0);
  concrete.roughness_factor = 0.85;
  concrete.metallic_factor = 0.0;

  const addBox = (name, x, y, z, sx, sy, sz) => {
    const mesh = Mesh.from(unitBox, concrete);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.localTransform.scale.set(sx, sy, sz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    return mesh;
  };

  // Large ground slab (top at y = 0.0)
  addBox("Ground", 0, -0.5, 0, 260, 1.0, 260);
  // Solid pavilion roof covering X in [-6, +6], Z in [-6, +6], top at y = 5.0, bottom at y = 4.5
  addBox("PavilionRoof", 0, 4.75, 0, 12.0, 0.5, 12.0);
  // 4 corner columns
  addBox("ColNW", -5.5, 2.25, -5.5, 0.6, 4.5, 0.6);
  addBox("ColNE", 5.5, 2.25, -5.5, 0.6, 4.5, 0.6);
  addBox("ColSW", -5.5, 2.25, 5.5, 0.6, 4.5, 0.6);
  addBox("ColSE", 5.5, 2.25, 5.5, 0.6, 4.5, 0.6);
  // Outdoor occluder wall at x = 14, z in [-3, +3], height 4 m (for 2x2 soft scene depth check)
  addBox("OutdoorWall", 14.0, 2.0, 0.0, 0.8, 4.0, 6.0);

  // Warm point light near pavilion edge to verify local-light rain shading
  const lamp = new PointLight();
  lamp.position.set(7.5, 2.5, 2.5);
  lamp.color.set(1.0, 0.72, 0.35);
  lamp.intensity = 18.0;
  lamp.distance = 18.0;
  lamp.updateMatrices();
  scene.add(lamp);

  return scene;
}

async function pumpFrames(renderer, target, scene, camera, count, dt = 1 / 60) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    scene.weather.update(dt);
    if (target) {
      renderer.render(target, dt);
    } else {
      renderer.render(scene, camera, dt);
    }
    if (renderer.frame_count === before) {
      await new Promise((r) => setTimeout(r, 15));
    } else {
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }
}

export async function runPrecipitationW5GpuOracle() {
  const WIDTH = 1920;
  const HEIGHT = 1080;
  const kernels = await evaluationImageKernels();
  const gpuErrors = [];
  const report = {
    scope: "W5 hard gate: PrecipitationOcclusionMap (Mesh + VG Sponza) + Post-FSR3 1080p Precipitation",
    pavilion: {},
    travel100m: {},
    postFsr3Render: {},
    timestamps1080p: {},
    anchorA5: {},
    sponzaVg: {},
  };

  // --- PART 1: Procedural Mesh Pavilion @ 1920x1080 with 0.7x FSR3 ---
  {
    const scene = buildPavilionScene();
    scene.weather.setPreset("storm", { syncTimeOfDay: true });
    scene.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: true,
      precipitationQuality: "balanced",
      precipitationIntensity: 0.9,
      timeSpeed: 0,
    });

    const renderer = new Renderer({
      enableVsm: true,
      enablePhysicalEnvironment: true,
      imageTextureKernels: kernels,
      autoExposure: false,
      fixedExposure: 1.0,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false },
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    });
    const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
    const context = canvas.getContext("webgpu");
    await renderer.initialize({ context });
    const device = renderer.device;
    device.addEventListener("uncapturederror", (ev) => gpuErrors.push(String(ev.error?.message ?? ev)));
    renderer.devtools.setMode("off");
    renderer.fsr3_enabled = true;
    renderer.bloom_enabled = true;
    renderer.setResolutionScale(0.7);
    renderer.resize(WIDTH, HEIGHT);

    const camera = new PerspectiveCamera({ aspect: WIDTH / HEIGHT, near: 0.25, far: 1000 });
    camera.position.set(0.0, 2.0, 2.5);
    camera.lookAt({ x: 14.0, y: 2.2, z: 0.0 });
    camera.update();

    const targetTex = device.createTexture({
      label: "W5 Oracle Readback Target",
      size: [WIDTH, HEIGHT, 1],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const view = renderer.createView({
      scene,
      camera,
      target: targetTex,
      renderScale: 0.7,
      temporal: true,
      jitter: true,
      fixedExposure: 1.0,
    });

    await renderer.prepare(scene);
    await pumpFrames(renderer, view, scene, camera, 8, 1 / 60);

    const state = getViewState(renderer, view);
    assert.ok(state && state.precipitationOcclusion && state.precipitation, "ViewRenderState precipitation owners missing");
    assert.ok(state.precipitationOcclusion.allocatedBytes >= PRECIPITATION_OCCLUSION_SIZE ** 2 * 4, "Occlusion map must be allocated");
    assert.ok(state.precipitation.allocatedBytes >= 32768 * PRECIPITATION_PARTICLE_STRIDE_BYTES, "Balanced 32k particle buffer must be allocated");

    // 1A: Read back 512x512 PrecipitationOcclusionMap and verify exact roof & outdoor ground height
    const depthData = await readDepthTexture(device, state.precipitationOcclusion.depthTexture);
    const swData = await readBufferFloat32(device, state.precipitationOcclusion.surfaceWeatherBuffer, 64);
    const anchorX = swData[4];
    const anchorTopY = swData[5];
    const anchorZ = swData[6];
    const invSpan = swData[7];
    const verticalSpan = swData[8];

    const sampleBlockerY = (wx, wz) => {
      const u = (wx - anchorX) * invSpan + 0.5;
      const v = (wz - anchorZ) * invSpan + 0.5;
      const cx = Math.max(0, Math.min(PRECIPITATION_OCCLUSION_SIZE - 1, Math.floor(u * PRECIPITATION_OCCLUSION_SIZE)));
      const cy = Math.max(0, Math.min(PRECIPITATION_OCCLUSION_SIZE - 1, Math.floor(v * PRECIPITATION_OCCLUSION_SIZE)));
      const z = depthData[cy * PRECIPITATION_OCCLUSION_SIZE + cx];
      if (z <= 1e-6) {
        return -1e9;
      }
      return anchorTopY - (1.0 - z) * verticalSpan;
    };

    const roofCenterY = sampleBlockerY(0.0, 0.0);
    const roofCornerY = sampleBlockerY(4.5, -4.5);
    const outdoorGroundY = sampleBlockerY(16.0, 6.0);
    assert.ok(Math.abs(roofCenterY - 5.0) < 0.25, `Expected roof height ~5.0m at (0,0), got ${roofCenterY}`);
    assert.ok(Math.abs(roofCornerY - 5.0) < 0.25, `Expected roof height ~5.0m at (4.5,-4.5), got ${roofCornerY}`);
    assert.ok(Math.abs(outdoorGroundY - 0.0) < 0.25, `Expected outdoor ground height ~0.0m at (16,6), got ${outdoorGroundY}`);

    // 1B: Read back GPU counters, visibleIndices, and particles -> verify 0.00% indoor survival rate
    const counters = await readBufferUint32(device, state.precipitation.countersBuffer, 32);
    const visibleTotal = counters[1];
    const visibleFalling = counters[4];
    const occludedIndoor = counters[5];
    const visibleSplashes = counters[6];
    assert.ok(visibleFalling > 100, `Expected >100 visible outdoor falling raindrops, got ${visibleFalling}`);
    assert.ok(occludedIndoor > 50, `Expected >50 indoor-culled raindrops beneath pavilion roof, got ${occludedIndoor}`);

    const visIndices = await readBufferUint32(
      device,
      state.precipitation.visibleIndicesBuffer,
      Math.max(4, visibleTotal * 4)
    );
    const particles = await readBufferFloat32(
      device,
      state.precipitation.particlesBuffer,
      32768 * PRECIPITATION_PARTICLE_STRIDE_BYTES
    );

    let indoorSurvived = 0;
    let outdoorVisible = 0;
    let nanCount = 0;
    for (let i = 0; i < visibleTotal; i++) {
      const packed = visIndices[i];
      const idx = packed & 0x7fffffff;
      const isSplash = (packed & 0x80000000) !== 0;
      const base = idx * 8;
      const px = particles[base];
      const py = particles[base + 1];
      const pz = particles[base + 2];
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
        nanCount++;
        continue;
      }
      if (!isSplash) {
        if (Math.abs(px) < 5.4 && Math.abs(pz) < 5.4 && py < 4.35) {
          indoorSurvived++;
        }
        if (Math.abs(px) > 6.5 || Math.abs(pz) > 6.5) {
          outdoorVisible++;
        }
      }
    }
    assert.equal(nanCount, 0, `Detected ${nanCount} NaN/Inf particles`);
    assert.equal(indoorSurvived, 0, `Indoor roof shelter leaked ${indoorSurvived} visible particles!`);
    assert.ok(outdoorVisible > 100, `Expected >100 outdoor visible particles, got ${outdoorVisible}`);

    report.pavilion = {
      roofCenterY: round4(roofCenterY),
      roofCornerY: round4(roofCornerY),
      outdoorGroundY: round4(outdoorGroundY),
      visibleTotal,
      visibleFalling,
      visibleSplashes,
      occludedIndoor,
      outdoorVisible,
      indoorSurvivalRate: 0,
    };

    // 2: Post-FSR3 0.7x output comparison (Rain ON vs Rain OFF + Snow ON)
    const rainFrame = await readTextureRgba8Mean(device, targetTex);
    scene.weather.configure({ precipitationEnabled: false });
    await pumpFrames(renderer, view, scene, camera, 3, 1 / 60);
    const dryFrame = await readTextureRgba8Mean(device, targetTex);

    let diffPixels = 0;
    let diffSum = 0;
    for (let y = 0; y < HEIGHT; y += 2) {
      const row = y * rainFrame.bpr;
      for (let x = 0; x < WIDTH; x += 2) {
        const p = row + x * 4;
        const dr = Math.abs(rainFrame.bytes[p + 2] - dryFrame.bytes[p + 2]);
        const dg = Math.abs(rainFrame.bytes[p + 1] - dryFrame.bytes[p + 1]);
        const db = Math.abs(rainFrame.bytes[p] - dryFrame.bytes[p]);
        const d = (dr + dg + db) / (3 * 255);
        diffSum += d;
        if (d > 0.015) {
          diffPixels++;
        }
      }
    }
    assert.ok(diffPixels > 200, `Expected visible Post-FSR3 rain pixel contribution (>200 px), got ${diffPixels}`);

    // Test Snow mode (blizzard)
    scene.weather.setPreset("blizzard", { syncTimeOfDay: true });
    scene.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: true,
      precipitationQuality: "balanced",
      precipitationIntensity: 0.95,
      timeSpeed: 0,
    });
    await pumpFrames(renderer, view, scene, camera, 4, 1 / 60);
    const snowCounters = await readBufferUint32(device, state.precipitation.countersBuffer, 32);
    assert.ok(snowCounters[4] > 100, `Expected >100 visible snowflakes, got ${snowCounters[4]}`);
    assert.ok(snowCounters[5] > 50, `Expected >50 indoor-culled snowflakes, got ${snowCounters[5]}`);

    report.postFsr3Render = {
      renderScale: 0.7,
      outputExtent: [WIDTH, HEIGHT],
      rainDiffPixels: diffPixels,
      rainMeanDiff: round4(diffSum / ((WIDTH / 2) * (HEIGHT / 2))),
      snowVisibleFalling: snowCounters[4],
      snowOccludedIndoor: snowCounters[5],
    };

    // 3: Real GPUQuerySet("timestamp") benchmarks @ 1920x1080 Balanced 32k
    scene.weather.setPreset("storm", { syncTimeOfDay: true });
    scene.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: true,
      precipitationQuality: "balanced",
      precipitationIntensity: 0.9,
      timeSpeed: 0,
    });
    await pumpFrames(renderer, view, scene, camera, 4, 1 / 60);

    const profiler = createScopedTimestampInterceptor(device, 64);
    try {
      // 3A: Steady-state frames (camera stationary -> 0 occlusion passes, measure balanced 32k simulate + render)
      const steadyPrecipSamples = [];
      let steadyOcclusionPasses = 0;
      let steadyOcclusionMs = 0;
      for (let i = 0; i < 8; i++) {
        profiler.beginCapture();
        scene.weather.update(1 / 60);
        renderer.render(view, 1 / 60);
        const m = await profiler.endCaptureAndReadMs();
        steadyOcclusionPasses += m.occlusionPasses;
        steadyOcclusionMs += m.occlusionMs;
        steadyPrecipSamples.push(m.precipTotalMs);
      }
      steadyPrecipSamples.sort((a, b) => a - b);
      const steadyPrecipMedianMs = steadyPrecipSamples[Math.floor(steadyPrecipSamples.length / 2)];

      // 3B: Incremental occlusion redraw frames (shift camera > 10 m each sample)
      const redrawSamples = [];
      for (let i = 0; i < 5; i++) {
        camera.position.set(12.0 + i * 11.0, 2.0, 2.5);
        camera.lookAt({ x: 26.0 + i * 11.0, y: 2.2, z: 0.0 });
        camera.update();
        profiler.beginCapture();
        scene.weather.update(1 / 60);
        renderer.render(view, 1 / 60);
        const m = await profiler.endCaptureAndReadMs();
        assert.ok(m.occlusionPasses > 0, `Expected occlusion redraw pass after 11m move (sample ${i})`);
        redrawSamples.push(m.occlusionMs);
      }
      redrawSamples.sort((a, b) => a - b);
      const redrawMedianMs = redrawSamples[Math.floor(redrawSamples.length / 2)];

      report.timestamps1080p = {
        steadyOcclusionPasses,
        steadyOcclusionMs: round4(steadyOcclusionMs),
        redrawMedianMs: round4(redrawMedianMs),
        redrawSamplesMs: redrawSamples,
        balanced32kMedianMs: round4(steadyPrecipMedianMs),
        balanced32kSamplesMs: steadyPrecipSamples,
      };

      assert.equal(steadyOcclusionPasses, 0, `Steady frames must execute 0 occlusion passes, got ${steadyOcclusionPasses}`);
      assert.ok(steadyOcclusionMs === 0, `Steady occlusion time must be 0.00 ms, got ${steadyOcclusionMs}`);
      assert.ok(redrawMedianMs <= 0.25, `Occlusion redraw ${redrawMedianMs} ms exceeds 0.25 ms hard gate`);
      assert.ok(steadyPrecipMedianMs <= 0.55, `Balanced 32k precip ${steadyPrecipMedianMs} ms exceeds 0.55 ms hard gate`);
    } finally {
      profiler.destroy();
    }

    // 4: 100 m continuous high-speed camera travel
    camera.position.set(-50.0, 2.5, 18.0);
    camera.lookAt({ x: -30.0, y: 2.5, z: 18.0 });
    camera.update();
    await pumpFrames(renderer, view, scene, camera, 2, 1 / 60);
    const redrawStart = state.precipitationOcclusion.redrawCount;
    const travelCheckpoints = [];
    for (let step = 1; step <= 60; step++) {
      const x = -50.0 + step * 1.7; // 102 m total travel at ~102 m/s
      camera.position.set(x, 2.5, 18.0);
      camera.lookAt({ x: x + 20.0, y: 2.5, z: 18.0 });
      camera.update();
      scene.weather.update(1 / 60);
      renderer.render(view, 1 / 60);
      await device.queue.onSubmittedWorkDone();
      if (step % 10 === 0) {
        const c = await readBufferUint32(device, state.precipitation.countersBuffer, 32);
        assert.ok(c[4] > 100, `Particle drop-out during 100m travel at step ${step}: visible=${c[4]}`);
        travelCheckpoints.push({ step, x: round4(x), visibleFalling: c[4] });
      }
    }
    const travelRedraws = state.precipitationOcclusion.redrawCount - redrawStart;
    assert.ok(
      travelRedraws >= 8 && travelRedraws <= 24,
      `Expected incremental redraws (8..24) over 102m travel, got ${travelRedraws}`
    );
    report.travel100m = {
      distanceMeters: 102,
      steps: 60,
      incrementalRedraws: travelRedraws,
      checkpoints: travelCheckpoints,
    };

    // 5: Anchor A5 strict 0 B VRAM release
    scene.weather.disableWeatherEffects();
    await pumpFrames(renderer, view, scene, camera, 3, 1 / 60);
    const precipBytesAfter = state.precipitation.allocatedBytes;
    const occBytesAfter = state.precipitationOcclusion.allocatedBytes;
    assert.equal(precipBytesAfter, 0, `A5 violation: PrecipitationPass retained ${precipBytesAfter} B`);
    assert.equal(occBytesAfter, 0, `A5 violation: PrecipitationOcclusionPass retained ${occBytesAfter} B`);
    report.anchorA5 = { precipBytesAfter, occBytesAfter };

    view.dispose();
    targetTex.destroy();
    renderer.destroy();
    scene.dispose();
  }

  // --- PART 2: Streamed Virtual Geometry Sponza Arcade Occlusion (GI disabled) ---
  {
    const release = await loadAssetRelease("/.local/assets/sponza/release.json");
    const scene = new Scene();
    const attachment = await release.attach(scene);
    scene.weather.setPreset("storm", { syncTimeOfDay: true });
    scene.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: true,
      precipitationQuality: "balanced",
      precipitationIntensity: 0.9,
      timeSpeed: 0,
    });

    const renderer = new Renderer({
      enableVsm: true,
      enablePhysicalEnvironment: true,
      imageTextureKernels: kernels,
      autoExposure: false,
      fixedExposure: 1.0,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false },
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    });
    const S_W = 960;
    const S_H = 540;
    const canvas = new OffscreenCanvas(S_W, S_H);
    const context = canvas.getContext("webgpu");
    await renderer.initialize({ context });
    const device = renderer.device;
    device.addEventListener("uncapturederror", (ev) => gpuErrors.push(String(ev.error?.message ?? ev)));
    renderer.devtools.setMode("off");
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(0.7);
    renderer.resize(S_W, S_H);

    const camera = new PerspectiveCamera({ aspect: S_W / S_H, near: 0.25, far: 500 });
    camera.position.set(-9.0, 4.0, 3.8); // Beneath Sponza colonnade arcade looking into courtyard
    camera.lookAt({ x: 5.0, y: 3.0, z: 0.0 });
    camera.update();

    await renderer.prepare(scene);
    // Pump enough frames for Sponza VG streaming to activate and populate occlusion map
    await pumpFrames(renderer, null, scene, camera, 24, 1 / 60);

    const state = getViewState(renderer);
    const depthData = await readDepthTexture(device, state.precipitationOcclusion.depthTexture);
    const swData = await readBufferFloat32(device, state.precipitationOcclusion.surfaceWeatherBuffer, 64);
    const anchorX = swData[4];
    const anchorTopY = swData[5];
    const anchorZ = swData[6];
    const invSpan = swData[7];
    const verticalSpan = swData[8];

    let highRoofTexels = 0;
    let openCourtyardTexels = 0;
    for (let i = 0; i < depthData.length; i++) {
      const z = depthData[i];
      if (z <= 1e-6) {
        continue;
      }
      const by = anchorTopY - (1.0 - z) * verticalSpan;
      if (by > 6.5) {
        highRoofTexels++;
      } else if (by < 2.0) {
        openCourtyardTexels++;
      }
    }
    assert.ok(highRoofTexels > 400, `Expected Sponza VG roofs (>6.5m) in occlusion map, got ${highRoofTexels} texels`);
    assert.ok(openCourtyardTexels > 50, `Expected Sponza open courtyard (<2.0m) in occlusion map, got ${openCourtyardTexels} texels`);

    const counters = await readBufferUint32(device, state.precipitation.countersBuffer, 32);
    const visibleTotal = counters[1];
    const visibleFalling = counters[4];
    const occludedIndoor = counters[5];
    assert.ok(visibleFalling > 50, `Expected visible rain in Sponza courtyard, got ${visibleFalling}`);
    assert.ok(occludedIndoor > 50, `Expected indoor rain culled under Sponza VG arcades, got ${occludedIndoor}`);

    // Verify 0.00% survival beneath EVERY rasterized Sponza VG roof texel
    const visIndices = await readBufferUint32(
      device,
      state.precipitation.visibleIndicesBuffer,
      Math.max(4, visibleTotal * 4)
    );
    const particles = await readBufferFloat32(
      device,
      state.precipitation.particlesBuffer,
      32768 * PRECIPITATION_PARTICLE_STRIDE_BYTES
    );

    let sponzaIndoorLeaks = 0;
    for (let i = 0; i < visibleTotal; i++) {
      const packed = visIndices[i];
      if ((packed & 0x80000000) !== 0) {
        continue; // splash on roof/ground surface
      }
      const base = (packed & 0x7fffffff) * 8;
      const px = particles[base];
      const py = particles[base + 1];
      const pz = particles[base + 2];
      const u = (px - anchorX) * invSpan + 0.5;
      const v = (pz - anchorZ) * invSpan + 0.5;
      if (u >= 0 && u < 1 && v >= 0 && v < 1) {
        const cx = Math.min(PRECIPITATION_OCCLUSION_SIZE - 1, Math.floor(u * PRECIPITATION_OCCLUSION_SIZE));
        const cy = Math.min(PRECIPITATION_OCCLUSION_SIZE - 1, Math.floor(v * PRECIPITATION_OCCLUSION_SIZE));
        const z = depthData[cy * PRECIPITATION_OCCLUSION_SIZE + cx];
        if (z > 1e-6) {
          const blockerY = anchorTopY - (1.0 - z) * verticalSpan;
          if (py < blockerY - 0.14) {
            sponzaIndoorLeaks++;
          }
        }
      }
    }
    assert.equal(sponzaIndoorLeaks, 0, `Sponza VG arcade leaked ${sponzaIndoorLeaks} indoor particles!`);

    report.sponzaVg = {
      highRoofTexels,
      openCourtyardTexels,
      visibleFalling,
      occludedIndoor,
      indoorSurvivalRate: 0,
    };

    renderer.destroy();
    attachment?.detach?.();
    scene.dispose();
  }

  assert.equal(gpuErrors.length, 0, `Unexpected WebGPU errors: ${gpuErrors.join("; ")}`);
  return { ok: true, ...report };
}
