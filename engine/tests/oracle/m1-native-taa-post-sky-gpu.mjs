import assert from "node:assert/strict";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import {
  TEMPORAL_SEED_CODEC_WGSL,
  packTemporalSeedCpu,
  unpackTemporalSeedCpu,
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

async function verifySeedCodecParityOnGpu(device) {
  const testCases = [
    [0, 0, 0],
    [-0, -0, 0],
    [0.5 / 1920, -0.5 / 1080, 12.75],
    [-0.375 / 1920, 0.25 / 1080, 0.125],
    [1.75, -1.625, 1024.5],
    [-1.999, 1.999, 65504.0],
    [4.5, -4.5, -2.0],
    [1e-6, -1e-6, 1e-4],
  ];
  const count = testCases.length;
  const inputData = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    inputData[i * 4 + 0] = testCases[i][0];
    inputData[i * 4 + 1] = testCases[i][1];
    inputData[i * 4 + 2] = testCases[i][2];
    inputData[i * 4 + 3] = 0;
  }

  const inBuffer = device.createBuffer({
    size: inputData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(inBuffer, 0, inputData);

  const packedSize = count * 8;
  const unpackedSize = count * 16;
  const packedBuffer = device.createBuffer({
    size: packedSize,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const unpackedBuffer = device.createBuffer({
    size: unpackedSize,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readPacked = device.createBuffer({
    size: packedSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const readUnpacked = device.createBuffer({
    size: unpackedSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  try {
    const shader = device.createShaderModule({
      code: /* wgsl */ `
        ${TEMPORAL_SEED_CODEC_WGSL}
        @group(0) @binding(0) var<storage, read> inputs: array<vec4f>;
        @group(0) @binding(1) var<storage, read_write> packed_out: array<vec2u>;
        @group(0) @binding(2) var<storage, read_write> unpacked_out: array<vec4f>;

        @compute @workgroup_size(8)
        fn main(@builtin(global_invocation_id) id: vec3u) {
          if (id.x >= ${count}u) { return; }
          let v = inputs[id.x];
          let p = pack_temporal_seed(v.xy, v.z);
          packed_out[id.x] = p;
          let u = unpack_temporal_seed(p);
          unpacked_out[id.x] = vec4f(u.motion, u.expected_depth, 0.0);
        }
      `,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: shader, entryPoint: "main" },
    });
    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: inBuffer } },
        { binding: 1, resource: { buffer: packedBuffer } },
        { binding: 2, resource: { buffer: unpackedBuffer } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(count / 8));
    pass.end();
    encoder.copyBufferToBuffer(packedBuffer, 0, readPacked, 0, packedSize);
    encoder.copyBufferToBuffer(unpackedBuffer, 0, readUnpacked, 0, unpackedSize);
    device.queue.submit([encoder.finish()]);

    await Promise.all([readPacked.mapAsync(GPUMapMode.READ), readUnpacked.mapAsync(GPUMapMode.READ)]);
    const gpuPacked = new Uint32Array(readPacked.getMappedRange());
    const gpuUnpacked = new Float32Array(readUnpacked.getMappedRange());
    for (let i = 0; i < count; i++) {
      const [mx, my, d] = testCases[i];
      const [cpuLo, cpuHi] = packTemporalSeedCpu(mx, my, d);
      assert.equal(gpuPacked[i * 2 + 0], cpuLo, `case ${i} packed lo`);
      assert.equal(gpuPacked[i * 2 + 1], cpuHi, `case ${i} packed hi`);
      const cpuDec = unpackTemporalSeedCpu(cpuLo, cpuHi);
      assert.ok(Math.abs(gpuUnpacked[i * 4 + 0] - cpuDec.motion[0]) <= 1e-7, `case ${i} unpack motionX`);
      assert.ok(Math.abs(gpuUnpacked[i * 4 + 1] - cpuDec.motion[1]) <= 1e-7, `case ${i} unpack motionY`);
      assert.ok(
        Math.abs(gpuUnpacked[i * 4 + 2] - cpuDec.expectedDepth) <= Math.max(1e-7, cpuDec.expectedDepth * 1e-6),
        `case ${i} unpack depth`,
      );
    }
    readPacked.unmap();
    readUnpacked.unmap();
  } finally {
    inBuffer.destroy();
    packedBuffer.destroy();
    unpackedBuffer.destroy();
    readPacked.destroy();
    readUnpacked.destroy();
  }
}

function rmsDiff(a, b) {
  let sumSq = 0;
  const pixels = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const dr = (a[i] - b[i]) / 255;
    const dg = (a[i + 1] - b[i + 1]) / 255;
    const db = (a[i + 2] - b[i + 2]) / 255;
    sumSq += (dr * dr + dg * dg + db * db) / 3;
  }
  return Math.sqrt(sumSq / Math.max(1, pixels));
}

function horizontalEdgeCentroid(rgba, width, height) {
  const row = Math.floor(height / 2);
  let weightedX = 0;
  let weightSum = 0;
  for (let x = 1; x < width; x++) {
    const i0 = (row * width + (x - 1)) * 4;
    const i1 = (row * width + x) * 4;
    const l0 = 0.2126 * rgba[i0] + 0.7152 * rgba[i0 + 1] + 0.0722 * rgba[i0 + 2];
    const l1 = 0.2126 * rgba[i1] + 0.7152 * rgba[i1 + 1] + 0.0722 * rgba[i1 + 2];
    const grad = Math.abs(l1 - l0);
    weightedX += x * grad;
    weightSum += grad;
  }
  return weightSum > 0 ? weightedX / weightSum : width / 2;
}

export async function runM1NativeTaaPostSkyGpu(sharedDevice) {
  await verifySeedCodecParityOnGpu(sharedDevice);

  const width = 128;
  const height = 96;
  const canvas = new OffscreenCanvas(width, height);
  const renderer = new Renderer({
    enableVsm: false,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: true },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
  });

  const scene = new Scene();
  const errors = [];
  const allocatedTargets = [];
  let view = null;
  let foliageSource = null;

  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(width, height);
    renderer.devtools.setMode("off");
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));

    const makeTarget = (w = width, h = height) => {
      const tex = renderer.device.createTexture({
        size: [w, h],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      });
      allocatedTargets.push(tex);
      return tex;
    };

    const readTarget = async (texture) => {
      const row = Math.ceil((texture.width * 4) / 256) * 256;
      const buf = renderer.device.createBuffer({
        size: row * texture.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = renderer.device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow: row }, [
        texture.width,
        texture.height,
      ]);
      renderer.device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const raw = new Uint8Array(buf.getMappedRange());
      const out = new Uint8Array(texture.width * texture.height * 4);
      for (let y = 0; y < texture.height; y++) {
        out.set(raw.subarray(y * row, y * row + texture.width * 4), y * texture.width * 4);
      }
      buf.unmap();
      buf.destroy();
      return out;
    };

    // High-contrast vertical edge: bright white unlit box on left against dark wall on right
    const wallMat = new StandardMaterial();
    wallMat.is_unlit = true;
    wallMat.diffuse_color.set(0.02, 0.02, 0.02, 1);
    const wall = Mesh.from(
      new BoxGeometry(),
      wallMat,
      [12, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0.2, 0, 0, 0, -4, 1],
    );
    scene.add(wall);

    const brightMat = new StandardMaterial();
    brightMat.is_unlit = true;
    brightMat.diffuse_color.set(4.0, 3.5, 3.0, 1); // HDR > 1.0 so Bloom threshold activates
    const mover = Mesh.from(
      new BoxGeometry(),
      brightMat,
      [2.0, 0, 0, 0, 0, 4.0, 0, 0, 0, 0, 0.4, 0, -1.0, 0, -2.0, 1],
    );
    scene.add(mover);

    // Lit receiver so AO & Physical Sky IBL are exercised
    const litMat = new StandardMaterial();
    litMat.roughness_factor = 0.35;
    litMat.metallic_factor = 0.2;
    const litBox = Mesh.from(
      new BoxGeometry(),
      litMat,
      [1.2, 0, 0, 0, 0, 1.2, 0, 0, 0, 0, 1.2, 0, 2.2, -1.2, -2.5, 1],
    );
    scene.add(litBox);

    const target = makeTarget();
    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 2);
    camera.lookAt({ x: 0, y: 0, z: -2 });
    camera.near = 0.1;
    camera.far = 100;
    camera.update();

    view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true });
    const stepFrames = async (count = 1) => {
      const goal = renderer.frame_count + count;
      const deadline = performance.now() + 60000;
      while (renderer.frame_count < goal) {
        if (performance.now() > deadline) throw new Error("M1 oracle frame timeout");
        renderer.render(view, 1 / 60);
        if (renderer.deviceLost) throw new Error("Unexpected device loss");
        await new Promise((r) => setTimeout(r, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };

    await renderer.prepare(scene);

    // 1. Verify Native 1.0 inline graph structure & Bloom terminal fusion
    renderer.bloom_enabled = false;
    renderer.setResolutionScale(1);
    renderer.fsr3_enabled = true;
    await stepFrames(1);
    const frame0Pixels = await readTarget(target);
    const graphNoBloom = renderer.mainFrameGraphEvidence();
    assert.ok(graphNoBloom.program.stages.includes("native-taa"), "Native 1.0 uses native-taa");
    assert.ok(!graphNoBloom.program.stages.includes("fsr3"), "Native 1.0 omits fsr3");
    assert.ok(
      !graphNoBloom.program.stages.includes("temporal-classification"),
      "Native 1.0 inline classification omits standalone Temporal/Seed classification",
    );
    const activePassesNoBloom = graphNoBloom.dump.passes.filter((p) => !p.culled).map((p) => p.name);
    assert.ok(activePassesNoBloom.includes("Temporal/NativeTaa reconstruct"));
    assert.ok(!activePassesNoBloom.some((p) => p.startsWith("FSR3/")));
    assert.ok(!activePassesNoBloom.includes("Temporal/Seed classification"));

    // 2. 16-frame Halton jitter convergence & zero whole-screen wobble check
    const sequenceFrames = [frame0Pixels];
    for (let f = 1; f < 16; f++) {
      await stepFrames(1);
      sequenceFrames.push(await readTarget(target));
    }
    const earlyDelta = rmsDiff(sequenceFrames[1], sequenceFrames[0]);
    const lateDelta = rmsDiff(sequenceFrames[15], sequenceFrames[14]);
    assert.ok(
      lateDelta < earlyDelta * 0.65 || lateDelta < 0.008,
      `TAA failed to converge across 16 Halton phases: early=${earlyDelta}, late=${lateDelta}`,
    );
    const centroids = sequenceFrames.slice(8).map((img) => horizontalEdgeCentroid(img, width, height));
    const centroidMin = Math.min(...centroids);
    const centroidMax = Math.max(...centroids);
    assert.ok(
      centroidMax - centroidMin < 0.35,
      `Whole-screen jitter wobble detected: centroid span=${centroidMax - centroidMin}px`,
    );

    // 3. Bloom terminal fusion: Bloom ON adds HDR halo around bright box without Bloom/composite HDR pass
    const noBloomSteady = sequenceFrames[15];
    renderer.bloom_enabled = true;
    await stepFrames(2);
    const graphWithBloom = renderer.mainFrameGraphEvidence();
    const activePassesBloom = graphWithBloom.dump.passes.filter((p) => !p.culled).map((p) => p.name);
    assert.ok(
      activePassesBloom.includes("Bloom/SPD upsample") || activePassesBloom.includes("Bloom/upsample 0"),
      "Half-res Bloom/up0 produced",
    );
    assert.ok(
      !activePassesBloom.includes("Bloom/composite HDR"),
      "Full-screen Bloom/composite HDR eliminated",
    );
    const withBloomPixels = await readTarget(target);
    let darkSideNoBloomSum = 0;
    let darkSideWithBloomSum = 0;
    for (let y = Math.floor(height * 0.35); y < Math.floor(height * 0.65); y++) {
      for (let x = Math.floor(width * 0.52); x < Math.floor(width * 0.64); x++) {
        const idx = (y * width + x) * 4;
        darkSideNoBloomSum += noBloomSteady[idx] + noBloomSteady[idx + 1] + noBloomSteady[idx + 2];
        darkSideWithBloomSum += withBloomPixels[idx] + withBloomPixels[idx + 1] + withBloomPixels[idx + 2];
      }
    }
    assert.ok(
      darkSideWithBloomSum > darkSideNoBloomSum + 80,
      `Terminal Present Pass failed to composite half-res Bloom glow (${darkSideWithBloomSum} vs ${darkSideNoBloomSum})`,
    );
    renderer.bloom_enabled = false;

    // 4. Moving disocclusion check: shift bright box far left and confirm uncovered wall clears cleanly
    mover.setWorldMatrix([2.0, 0, 0, 0, 0, 4.0, 0, 0, 0, 0, 0.4, 0, -4.5, 0, -2.0, 1]);
    await stepFrames(3);
    const postDisocclusion = await readTarget(target);
    const uncoveredCenterIdx = (Math.floor(height / 2) * width + Math.floor(width * 0.42)) * 4;
    assert.ok(
      postDisocclusion[uncoveredCenterIdx] < 45,
      `Disoccluded background retained bright foreground ghost: R=${postDisocclusion[uncoveredCenterIdx]}`,
    );

    // 5. Hashed-alpha foliage stability + foreground occlusion shielding
    const meanProfile = {
      method: "mean-alpha-v1",
      alphaFactor: 1,
      addressU: "repeat",
      addressV: "repeat",
    };
    const colorPlane = {
      semantic: "color-rgba",
      target: "bc7-rgba",
      mode: "resident",
      mips: "provided",
      addressU: "repeat",
      addressV: "repeat",
      alphaScales: [],
      constants: [32, 220, 48, 128],
    };
    const foliageDir = {
      schemaVersion: 6,
      width: 1,
      height: 1,
      mipCount: 1,
      quality: "high",
      sourceRevision: "a".repeat(64),
      recipe: "b".repeat(64),
      coverageProfile: meanProfile,
      colorEncoding: "premultiplied-linear-v1",
      logicalSemantic: "color-rgba",
      planes: [
        colorPlane,
        { ...colorPlane, semantic: "exact-r", target: "r8", mode: "resident", constants: [128, 0, 0, 255] },
      ],
      items: [],
    };
    foliageSource = ImageTextureSource.fromDirectory(
      "c".repeat(64),
      "http://localhost/m1-mean-alpha.json",
      foliageDir,
      new Map(),
    );
    const foliageMat = new StandardMaterial();
    foliageMat.texture_albedo = Texture.fromImageSource(foliageSource);
    foliageMat.texture_albedo.wrapS = 1;
    foliageMat.texture_albedo.wrapT = 1;
    foliageMat.transparency_mode = 1;
    foliageMat.alpha_method = "hashed";
    foliageMat.diffuse_color.set(0.2, 0.9, 0.25, 1);
    const foliageMesh = Mesh.from(
      new BoxGeometry(),
      foliageMat,
      [2.2, 0, 0, 0, 0, 2.2, 0, 0, 0, 0, 0.2, 0, 0, 0, -2.2, 1],
    );
    scene.add(foliageMesh);
    await renderer.prepare(scene);
    await stepFrames(8);
    const foliageTaaA = await readTarget(target);
    await stepFrames(1);
    const foliageTaaB = await readTarget(target);
    const taaFoliageFlicker = rmsDiff(foliageTaaA, foliageTaaB);

    // Place opaque occluder in front of hashed foliage on Native TAA
    mover.setWorldMatrix([2.4, 0, 0, 0, 0, 2.4, 0, 0, 0, 0, 0.2, 0, 0, 0, -1.2, 1]);
    brightMat.diffuse_color.set(0.8, 0.1, 0.1, 1);
    await stepFrames(4);
    const occludedFoliage = await readTarget(target);
    const centerIdx = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    assert.ok(
      occludedFoliage[centerIdx] > occludedFoliage[centerIdx + 1] * 2,
      `Closer opaque foreground failed to shield hashed-alpha history: RGB=(${occludedFoliage[centerIdx]}, ${occludedFoliage[centerIdx + 1]}, ${occludedFoliage[centerIdx + 2]})`,
    );

    // 6. Debug views at Scale 1.0 (Velocity, HistoryValidity, AmbientOcclusionTemporal)
    for (const dbg of [
      RenderDebugView.Velocity,
      RenderDebugView.HistoryValidity,
      RenderDebugView.AmbientOcclusionTemporal,
    ]) {
      renderer.render_debug_view = dbg;
      await stepFrames(2);
    }
    renderer.render_debug_view = RenderDebugView.None;
    await stepFrames(2);

    // 7. Policy transitions & mutual history retirement (native -> upscale -> native -> bypass)
    const evNative1 = renderer.temporalHistoryEvidence(view);
    assert.equal(evNative1.temporalPolicy, "native");
    assert.ok(evNative1.nativeTaaAllocatedBytes > 116);
    assert.ok(evNative1.fsr3AllocatedBytes < 1024, `FSR3 history leaked on native: ${evNative1.fsr3AllocatedBytes}`);

    view.configure({ renderScale: 0.67 });
    await stepFrames(2);
    const evUpscale = renderer.temporalHistoryEvidence(view);
    assert.equal(evUpscale.temporalPolicy, "upscale");
    assert.equal(evUpscale.reconstruction, "native-tsr");
    assert.ok(evUpscale.nativeTaaAllocatedBytes > 10000);
    assert.equal(
      evUpscale.fsr3AllocatedBytes,
      0,
      `Retired FSR3 history leaked on upscale: ${evUpscale.fsr3AllocatedBytes}`,
    );

    view.configure({ renderScale: 1 });
    await stepFrames(2);
    const evNative2 = renderer.temporalHistoryEvidence(view);
    assert.equal(evNative2.temporalPolicy, "native");
    assert.ok(evNative2.nativeTaaAllocatedBytes > 116);
    assert.ok(evNative2.fsr3AllocatedBytes < 1024, `FSR3 history leaked after upscale->native: ${evNative2.fsr3AllocatedBytes}`);

    renderer.fsr3_enabled = false;
    await stepFrames(2);
    const evBypass = renderer.temporalHistoryEvidence(view);
    assert.equal(evBypass.temporalPolicy, "bypass");
    assert.equal(evBypass.nativeTaaAllocatedBytes, 116);
    assert.ok(evBypass.fsr3AllocatedBytes < 1024);
    renderer.fsr3_enabled = true;
    await stepFrames(2);

    // 8. Clear-sky Schmitt-trigger hysteresis + 6-stage live progressive rebuild
    const world = renderer.worldStates.get(scene);
    const ibl = world.physical.ibl;
    view.camera.position.set(49, 0, 2);
    view.camera.update();
    await stepFrames(1);
    const cachedAfter49m = ibl.cached.length;
    // Move to 60m (< 75m Schmitt-trigger deadband around 0m anchor): 0 rebuilds!
    view.camera.position.set(60, 0, 2);
    view.camera.update();
    await stepFrames(1);
    assert.equal(ibl.evidence.pending, 0, "Schmitt-trigger suppressed 60m boundary hover");
    assert.equal(ibl.cached.length, cachedAfter49m);

    // Live sun elevation update triggers 6-stage progressive clear-sky update (stages 0..5)
    const snap = scene.physical_environment.snapshot();
    scene.physical_environment.setSun([0.3, 0.45, Math.sqrt(1 - 0.09 - 0.2025)], snap.sunIrradiance);
    await stepFrames(1);
    assert.equal(ibl.evidence.pending, 1, "Stage 0 clear-sky build is in flight after frame 1");
    await stepFrames(5);
    assert.equal(ibl.evidence.pending, 0, "6-stage clear-sky build completed after frame 6");

    // 8b. V2-W1 Moving Sun 60-Frame Temporal Seed Preservation (0 VSM->seed.invalidate() resets!)
    const viewStateForSun = renderer.viewStates.get(view);
    await stepFrames(2);
    assert.equal(viewStateForSun.seed.inputHistoryValid, true, "Temporal seed must be valid before sun motion");
    let sunResets = 0;
    for (let step = 0; step < 60; step++) {
      const az = 0.2 + step * 0.015;
      const el = 0.55;
      scene.physical_environment.setSun(
        [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)],
        snap.sunIrradiance,
      );
      await stepFrames(1);
      if (!viewStateForSun.seed.inputHistoryValid) {
        sunResets++;
      }
    }
    assert.equal(
      sunResets,
      0,
      `V2-W1 moving sun must not invalidate NativeTemporalSeed across 60 frames; resets=${sunResets}`,
    );

    // 9. Mid-frame abort/retry + device loss recovery
    const viewState = renderer.viewStates.get(view);
    const origCreate = viewState.nativeTaa.bindGroups.create.bind(viewState.nativeTaa.bindGroups);
    let failOnce = true;
    viewState.nativeTaa.bindGroups.create = (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("M1 injected NativeTaa abort");
      }
      return origCreate(...args);
    };
    const countBeforeAbort = renderer.frame_count;
    let caughtAbort = null;
    try {
      renderer.render(view, 1 / 60);
    } catch (error) {
      caughtAbort = error;
    }
    assert.ok(caughtAbort && /M1 injected NativeTaa abort/.test(caughtAbort.message));
    assert.equal(renderer.frame_count, countBeforeAbort);
    viewState.nativeTaa.bindGroups.create = origCreate;
    await stepFrames(2);

    // Device loss & recovery
    renderer.device.destroy();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(renderer.deviceLost);
    await renderer.recoverAfterDeviceLoss();
    const postLossTarget = makeTarget(width, height);
    renderer.resize(width, height);
    view.configure({ target: postLossTarget });
    await stepFrames(2);

    return {
      codecParity: true,
      earlyDelta,
      lateDelta,
      centroidSpanPx: centroidMax - centroidMin,
      taaFoliageFlicker,
      darkSideNoBloomSum,
      darkSideWithBloomSum,
      mutualRetirementVerified: true,
      progressiveClearSkyVerified: true,
      abortAndDeviceRecoveryVerified: true,
      frames: renderer.frame_count,
    };
  } finally {
    view?.dispose?.();
    scene.dispose();
    foliageSource?.close?.();
    if (renderer.device && !renderer.deviceLost) {
      await renderer.device.queue.onSubmittedWorkDone();
    }
    renderer.destroy();
    for (const tex of allocatedTargets) {
      tex.destroy();
    }
  }
}
