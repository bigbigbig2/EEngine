/**
 * W4 Hard Gate GPU Oracle:
 * 1. Combined Phase 1 real GPUQuerySet("timestamp") benchmark @ 1920x1080 balanced
 *    (AtmosphereView + FogView + CloudResources BSM + CloudView + LightShaftsPass <= 3.0 ms).
 * 2. End-to-end Scene.weather + real GpuRadiometryPass 24h auto-exposure convergence across
 *    morningMist (06:55), fairCumulus (12:45), goldenDusk (16:45), and moonlitNight (23:20).
 * 3. Anchor A1 steady-state 0 World LUT rebuild verification & Anchor A5 0 B VRAM release.
 */
import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { AtmosphereView } from "../../.test-dist/render/environment/AtmosphereView.js";
import { FogView } from "../../.test-dist/render/environment/FogView.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";
import { LightShaftsPass } from "../../.test-dist/render/environment/LightShaftsPass.js";
import { HierarchicalZBuffer } from "../../.test-dist/render/HierarchicalZBuffer.js";
import { WEATHER_AUTO_EXPOSURE_SETTINGS } from "../../.test-dist/render/environment/WeatherPresets.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

function makeCommand(device, encoder) {
  const observers = [];
  const transients = [];
  return {
    device,
    gpu_encoder: encoder,
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      device.queue.writeBuffer(buffer, offset, data, dataOffset, size);
    },
    allocateTransientBufferAndLoad(data, usage = GPUBufferUsage.UNIFORM) {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const buf = device.createBuffer({
        size: Math.max(16, Math.ceil(bytes.byteLength / 16) * 16),
        usage: usage | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
      new Uint8Array(buf.getMappedRange()).set(bytes);
      buf.unmap();
      transients.push(buf);
      return buf;
    },
    observeSubmission(obs) {
      observers.push(obs);
    },
    notifySubmitted(fence) {
      for (const obs of observers) obs.submitted?.(fence);
      void fence.then(() => {
        for (const b of transients) b.destroy();
      });
    },
  };
}

function createTimestampProfiler(device, maxPairs = 32) {
  if (!device.features.has("timestamp-query")) {
    return null;
  }
  const count = maxPairs * 2;
  const querySet = device.createQuerySet({ type: "timestamp", count });
  const resolveBuf = device.createBuffer({
    size: count * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: count * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  let nextSlot = 0;
  let labels = [];
  return {
    reset() {
      nextSlot = 0;
      labels = [];
    },
    wrapEncoder(rawEncoder) {
      const origBegin = rawEncoder.beginComputePass.bind(rawEncoder);
      rawEncoder.beginComputePass = (desc) => {
        if (nextSlot + 2 > count) {
          return origBegin(desc);
        }
        const beginIdx = nextSlot;
        const endIdx = nextSlot + 1;
        nextSlot += 2;
        labels.push(desc?.label ?? "pass");
        return origBegin({
          ...(desc ?? {}),
          timestampWrites: {
            querySet,
            beginningOfPassWriteIndex: beginIdx,
            endOfPassWriteIndex: endIdx,
          },
        });
      };
      return () => {
        rawEncoder.beginComputePass = origBegin;
      };
    },
    resolve(encoder) {
      if (nextSlot > 0) {
        encoder.resolveQuerySet(querySet, 0, nextSlot, resolveBuf, 0);
        encoder.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, nextSlot * 8);
      }
    },
    async readBreakdownMs() {
      if (nextSlot === 0) {
        return { totalMs: 0, breakdown: {} };
      }
      await readBuf.mapAsync(GPUMapMode.READ, 0, nextSlot * 8);
      const raw = new BigUint64Array(readBuf.getMappedRange(0, nextSlot * 8).slice(0));
      readBuf.unmap();
      let totalMs = 0;
      const breakdown = {};
      for (let i = 0; i < labels.length; i++) {
        const dt = Number(raw[i * 2 + 1] - raw[i * 2]) * 1e-6;
        totalMs += dt;
        breakdown[labels[i]] = round4((breakdown[labels[i]] ?? 0) + dt);
      }
      return { totalMs, breakdown };
    },
    destroy() {
      querySet.destroy();
      resolveBuf.destroy();
      readBuf.destroy();
    },
  };
}

function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

async function runPhase1CombinedTimestampBenchmark(device) {
  const width = 1920;
  const height = 1080;
  const graphics = new GraphicsContext(device);
  const profiler = createTimestampProfiler(device, 32);
  assert.ok(profiler, "timestamp-query feature required for W4 Phase 1 GPU timing gate");

  const scene = new Scene();
  // Activate goldenDusk with clouds + Froxel fog + 2-cascade BSM + 48-tap LightShafts all running simultaneously!
  scene.weather.setPreset("goldenDusk", { syncTimeOfDay: true });

  const envRuntime = new PhysicalEnvironmentRuntime(device);
  const atmoView = new AtmosphereView(device);
  const fogView = new FogView(device);
  const cloudView = new CloudView(device);
  const lightShafts = new LightShaftsPass(device);
  const hzb = new HierarchicalZBuffer(graphics);

  const depthTex = device.createTexture({
    label: "W4/bench-depth",
    size: [width, height],
    format: "depth32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const depthView = depthTex.createView();
  const depthCtx = {
    gpu_texture: depthTex,
    width,
    height,
    obtainView: (d) => depthTex.createView(d),
  };

  const cam = new PerspectiveCamera({ aspect: width / height, near: 0.3, far: 25000 });
  cam.fovDegrees = 56;
  cam.position.set(0, 27, 0);
  // Look toward the golden dusk sun so LightShafts actually runs both occlusion + 48-tap blur!
  const sunDir = scene.weather.snapshot().astronomy.sunDirectionWorld;
  cam.lookAt({ x: sunDir[0] * 240, y: 27 + Math.max(sunDir[1], 0.08) * 240, z: sunDir[2] * 240 });
  cam.update();
  const camFwd = [
    sunDir[0],
    Math.max(sunDir[1], 0.08),
    sunDir[2],
  ];
  const fwdLen = Math.hypot(camFwd[0], camFwd[1], camFwd[2]);
  const forwardNorm = [camFwd[0] / fwdLen, camFwd[1] / fwdLen, camFwd[2] / fwdLen];
  const vpMat = mulMat4(cam.projectionMatrix, cam.viewMatrix);

  const gpuErrors = [];
  const onErr = (e) => gpuErrors.push(e.error?.message ?? String(e));
  device.addEventListener("uncapturederror", onErr);

  try {
    await Promise.all([
      envRuntime.preparePipelines(false),
      envRuntime.clouds.prepare(),
      atmoView.preparePipelines(),
      fogView.prepare({ shadows: false, localLights: false }),
      cloudView.prepare(false),
      lightShafts.preparePipelines(),
      HierarchicalZBuffer.preparePipelines(graphics),
    ]);

    // Clear depth to 0.0 (open sky Reverse-Z) and build HZB once
    let hzbTex;
    {
      const enc = device.createCommandEncoder();
      const rp = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: depthView,
          depthClearValue: 0.0,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });
      rp.end();
      hzb.setViewportSize(width, height);
      hzb.beginFrame(1, {});
      hzb.build(enc, depthCtx);
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      hzbTex = hzb.getCurrentTexture().gpu_texture;
    }

    const sampleTotals = [];
    let lastBreakdown = {};
    for (let frame = 0; frame < 14; frame++) {
      scene.weather.update(1 / 60);
      const envSnap = scene.physical_environment.snapshot();
      const fogSnap = scene.volumetrics.snapshot();
      const shaftsSnap = scene.volumetrics.lightShafts;
      const measure = frame >= 6;
      const rawEnc = device.createCommandEncoder();
      let restore = () => {};
      if (measure) {
        profiler.reset();
        restore = profiler.wrapEncoder(rawEnc);
      }
      const cmd = makeCommand(device, rawEnc);
      const gpuCam = new GPUCameraState(device, cam);
      gpuCam.update(cmd);

      const gen = envRuntime.record(rawEnc, envSnap, (buf, data) => {
        device.queue.writeBuffer(buf, 0, data, 0, data.byteLength);
      });
      const envView = envRuntime.selectView(
        cmd,
        envSnap,
        [cam.position.x, cam.position.y, cam.position.z],
        false,
        undefined,
        frame === 0,
        atmoView,
        gpuCam.view_projection_matrix_inverse
      );
      const sel = envView.clouds;
      assert.ok(sel, "Clouds must be active in goldenDusk preset");
      cloudView.allocate(width, height, sel.viewDivisor, sel.viewPhaseStride);
      cloudView.encode(
        cmd,
        sel,
        gpuCam.buffer,
        envRuntime.parameters,
        depthTex,
        envRuntime.luts.views.transmittance,
        atmoView.aerialPerspective,
        envRuntime.luts.sampler,
        envSnap.timeSeconds,
        "w4-bench",
        frame === 0,
        hzbTex
      );
      const fogFrame = fogView.stage(cmd, scene, cam, null, fogSnap, {
        frameIndex: frame,
        resetHistory: frame === 0,
      });
      fogView.encode(cmd, fogFrame, envView);
      const shaftsOut = lightShafts.encode(cmd, {
        settings: shaftsSnap,
        environment: envSnap,
        viewProjection: vpMat,
        cameraPosition: [cam.position.x, cam.position.y, cam.position.z],
        cameraForward: forwardNorm,
        sceneDepth: depthView,
        cloudLuminance: cloudView.output[0].createView(),
        internalWidth: width,
        internalHeight: height,
        frameIndex: frame,
      });
      assert.ok(shaftsOut !== null, "LightShafts must execute during goldenDusk facing sun");

      restore();
      if (measure) {
        profiler.resolve(rawEnc);
      }
      device.queue.submit([rawEnc.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      cmd.notifySubmitted(done);
      if (gen !== null) {
        envRuntime.commit(gen);
      }
      fogView.commit(done);
      await done;
      gpuCam.destroy();

      if (measure) {
        const res = await profiler.readBreakdownMs();
        sampleTotals.push(res.totalMs);
        lastBreakdown = res.breakdown;
      }
    }

    sampleTotals.sort((a, b) => a - b);
    const medianMs = sampleTotals[Math.floor(sampleTotals.length / 2)];
    assert.deepEqual(gpuErrors, [], `GPU errors during Phase 1 benchmark: ${gpuErrors.join("; ")}`);
    assert.ok(
      medianMs <= 3.0,
      `Phase 1 combined 1080p balanced GPU time ${round4(medianMs)} ms exceeds 3.0 ms budget (${JSON.stringify(lastBreakdown)})`
    );

    return {
      combinedMedianGpuMs: round4(medianMs),
      budgetMs: 3.0,
      breakdownMs: lastBreakdown,
    };
  } finally {
    device.removeEventListener("uncapturederror", onErr);
    profiler.destroy();
    depthTex.destroy();
    hzb.destroy();
    lightShafts.destroy();
    cloudView.destroy();
    fogView.destroy();
    atmoView.destroy();
    envRuntime.destroy();
  }
}

async function runAutoExposure24hGate() {
  const width = 320;
  const height = 180;
  const rowBytes = Math.ceil((width * 4) / 256) * 256;
  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    autoExposure: true,
    exposure: WEATHER_AUTO_EXPOSURE_SETTINGS,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
  });

  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);
  const deckMat = new StandardMaterial();
  deckMat.diffuse_color.set(0.22, 0.23, 0.25, 1);
  deckMat.roughness_factor = 0.72;
  const deck = Mesh.from(unitBox, deckMat);
  deck.position.set(0, -0.5, -20);
  deck.localTransform.scale.set(200, 1, 200);
  deck.updateMatrices();
  scene.add(deck);

  const pillarMat = new StandardMaterial();
  pillarMat.diffuse_color.set(0.45, 0.43, 0.4, 1);
  pillarMat.roughness_factor = 0.85;
  const pillar = Mesh.from(unitBox, pillarMat);
  pillar.position.set(6, 3, -12);
  pillar.localTransform.scale.set(1.2, 6, 1.2);
  pillar.updateMatrices();
  scene.add(pillar);

  scene.weather.setPreset("fairCumulus", { syncTimeOfDay: true });

  const errors = [];
  let target;
  try {
    await renderer.initialize({ context: new OffscreenCanvas(width, height).getContext("webgpu") });
    renderer.resize(width, height);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

    target = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const camera = new PerspectiveCamera({ aspect: width / height, near: 0.3, far: 25000 });
    camera.fovDegrees = 56;
    camera.position.set(0, 2.5, 4);
    camera.lookAt({ x: 0, y: 18, z: -120 });
    camera.update();

    const view = renderer.createView({ scene, camera, target, temporal: true });
    const renderFrames = async (count, dt = 0.1) => {
      const targetCount = renderer.frame_count + count;
      const deadline = performance.now() + 60000;
      while (renderer.frame_count < targetCount) {
        assert.ok(performance.now() < deadline, "W4 renderer frame timeout");
        const before = renderer.frame_count;
        scene.weather.update(dt);
        renderer.render(view, dt);
        await renderer.device.queue.onSubmittedWorkDone();
        if (renderer.frame_count === before) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      assert.deepEqual(errors, [], `Renderer GPU errors: ${errors.join("; ")}`);
    };

    const readImageStats = async () => {
      const read = renderer.device.createBuffer({
        size: rowBytes * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = renderer.device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [width, height]);
      renderer.device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(read.getMappedRange().slice(0));
      read.unmap();
      read.destroy();

      let sum = 0;
      let clipped = 0;
      const n = width * height;
      for (let y = 0; y < height; y++) {
        const base = y * rowBytes;
        for (let x = 0; x < width; x++) {
          const i = base + x * 4;
          const l = (bytes[i] * 0.2126 + bytes[i + 1] * 0.7152 + bytes[i + 2] * 0.0722) / 255;
          sum += l;
          if (bytes[i] >= 254 && bytes[i + 1] >= 254 && bytes[i + 2] >= 254) {
            clipped++;
          }
        }
      }
      return { meanLuma: round4(sum / n), clippedFrac: round4(clipped / n) };
    };

    await renderer.prepare(scene);

    const stages = [
      { key: "dawn", preset: "morningMist", time: 6.95 },
      { key: "noon", preset: "fairCumulus", time: 12.8 },
      { key: "dusk", preset: "goldenDusk", time: 16.75 },
      { key: "night", preset: "moonlitNight", time: 23.3 },
    ];
    const exposureResults = {};
    for (let idx = 0; idx < stages.length; idx++) {
      const s = stages[idx];
      scene.weather.setPreset(s.preset, { syncTimeOfDay: false });
      scene.weather.setTimeOfDay(s.time);
      if (idx > 0) {
        renderer.resetExposure(view);
      }
      await renderFrames(16, 0.15);
      const diag = await renderer.readExposureDiagnostics(view);
      const img = await readImageStats();
      assert.equal(diag.autoExposure, true, "autoExposure must be active");
      assert.ok(Number.isFinite(diag.exposure) && diag.exposure > 0, `${s.key} invalid exposure`);
      exposureResults[s.key] = {
        adaptedExposure: round4(diag.exposure),
        adaptedLuminance: round4(diag.adaptedLuminance),
        meteredLuminance: round4(diag.meteredLuminance),
        compensationEv: round4(diag.compensationEv),
        ...img,
      };
    }

    assert.ok(
      exposureResults.night.adaptedExposure > exposureResults.noon.adaptedExposure * 1.4,
      `Night exposure (${exposureResults.night.adaptedExposure}) must adapt well above noon (${exposureResults.noon.adaptedExposure})`
    );
    assert.ok(
      exposureResults.noon.clippedFrac < 0.25,
      `Noon highlights overly clipped: ${exposureResults.noon.clippedFrac}`
    );
    assert.ok(
      exposureResults.night.meanLuma > 0.005 && exposureResults.night.meanLuma < 0.45,
      `Night mean luma out of realistic dark band: ${exposureResults.night.meanLuma}`
    );

    // Anchor A1: steady frames must trigger 0 opticalRevision bumps
    const optBefore = scene.physical_environment.snapshot().opticalRevision;
    await renderFrames(10, 1 / 60);
    const optAfter = scene.physical_environment.snapshot().opticalRevision;
    assert.equal(optAfter, optBefore, `Steady frames caused ${optAfter - optBefore} spurious opticalRevision bumps`);

    // Anchor A5: disableWeatherEffects() releases cloud, froxel & lightShafts buffers to 0 B
    scene.weather.disableWeatherEffects();
    await renderFrames(6, 1 / 60);
    const viewState = renderer.viewStates.values().next().value;
    const worldState = renderer.worldStates.values().next().value;
    const offCloudView = viewState?.clouds?.allocatedBytes ?? 0;
    const offCloudWorld = worldState?.physical?.clouds?.evidence?.bytes ?? 0;
    const offFog = viewState?.fog?.allocatedFroxelBytes ?? 0;
    const offShafts = viewState?.lightShafts?.allocatedBytes ?? 0;
    assert.equal(offCloudView + offCloudWorld, 0, "A5 off must release cloud VRAM to 0 B");
    assert.equal(offFog, 0, "A5 off must release froxel VRAM to 0 B");
    assert.equal(offShafts, 0, "A5 off must release light shafts VRAM to 0 B");

    return {
      exposureResults,
      steadyOpticalDelta: optAfter - optBefore,
      a5OffBytes: { cloud: offCloudView + offCloudWorld, fog: offFog, shafts: offShafts },
    };
  } finally {
    target?.destroy();
    renderer.destroy();
    scene.dispose();
  }
}

export async function runWeatherCycleW4GpuOracle(device) {
  const phase1Combined = await runPhase1CombinedTimestampBenchmark(device);
  const autoExposure24h = await runAutoExposure24hGate();
  return {
    ok: true,
    phase1Combined,
    autoExposure24h,
  };
}
