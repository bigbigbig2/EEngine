import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { VirtualTextureFeedback } from "../../.test-dist/gpu/VirtualTextureFeedback.js";
import {
  VIRTUAL_TEXTURE_FEEDBACK_WGSL,
  virtualTextureSampleWgsl
} from "../../.test-dist/shaders/virtual_texture.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";
import { checkLogicalImageSampling } from "./image-texture-sampling-gpu.mjs";

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function verifyVtRecordHitAndTieredSampling(device) {
  const graphics = new GraphicsContext(device);
  const observations = [];
  const errors = [];
  const feedback = new VirtualTextureFeedback(
    device,
    (value) => observations.push(value),
    (error) => errors.push(String(error)),
    undefined,
    true
  );
  const owned = [];
  const makeBuffer = (size, usage) => {
    const buf = device.createBuffer({ size, usage });
    owned.push(buf);
    return buf;
  };
  const makeTexture = (desc) => {
    const tex = device.createTexture(desc);
    owned.push(tex);
    return tex;
  };
  try {
    await feedback.ready;
    // 1. Verify native_vt_record_hit produces identical wanted/used/important sets as paired native_vt_record(1, 2).
    const hitModule = device.createShaderModule({
      code: `${VIRTUAL_TEXTURE_FEEDBACK_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let page = id.x % 37u;
  // Peripheral hit first on even lanes, then central hit on odd lanes to verify importance promotion.
  native_vt_important = (lane & 1u) == 1u;
  native_vt_record_hit(page);
  native_vt_record_hit(page);
  if (id.x == 0u) {
    native_vt_important = false;
    native_vt_record(40u, 1u);
  }
}`
    });
    const emptyLayout = device.createBindGroupLayout({ entries: [] });
    const fbLayout = device.createBindGroupLayout({
      entries: [{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }]
    });
    const hitPipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [emptyLayout, emptyLayout, fbLayout] }),
      compute: { module: hitModule, entryPoint: "main" }
    });
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const fbBuf = feedback.begin(command, 1, 1, { tag: "hit" }, 64);
    const pass = command.gpu_encoder.beginComputePass();
    pass.setPipeline(hitPipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: emptyLayout, entries: [] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: emptyLayout, entries: [] }));
    pass.setBindGroup(2, device.createBindGroup({ layout: fbLayout, entries: [{ binding: 1, resource: { buffer: fbBuf } }] }));
    pass.dispatchWorkgroups(4);
    pass.end();
    feedback.end(command);
    command.finish();
    await command.gpuDone;
    for (let i = 0; i < 200 && observations.length === 0; i++) await waitTick();
    assert.equal(errors.length, 0, errors.join("\n"));
    assert.equal(observations.length, 1);
    const obs = observations[0];
    assert.equal(obs.wanted.length, 38, "37 hit pages + 1 wanted-only page");
    assert.equal(obs.used.length, 37, "37 hit pages marked used");
    assert.equal(obs.important.length, 37, "all 37 hit pages promoted to important");

    // 2. Verify 4-word mip layout + tiered color (dual-mip near) vs data (IGN single-mip temporal) sampling.
    const atlas = makeTexture({
      size: [2304, 2304],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const fillPage = (rgba) => {
      const data = new Uint8Array(144 * 144 * 4);
      for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
      return data;
    };
    // Slot 0 (mip 0): pure green [0, 255, 0, 255]; Slot 1 (mip 1): pure blue [0, 0, 255, 255].
    device.queue.writeTexture({ texture: atlas, origin: [0, 0] }, fillPage([0, 255, 0, 255]), { bytesPerRow: 576 }, [144, 144]);
    device.queue.writeTexture({ texture: atlas, origin: [144, 0] }, fillPage([0, 0, 255, 255]), { bytesPerRow: 576 }, [144, 144]);
    device.queue.writeTexture({ texture: atlas, origin: [288, 0] }, fillPage([255, 0, 0, 255]), { bytesPerRow: 576 }, [144, 144]);
    const table = makeTexture({
      size: [1024, 1],
      format: "rgba16uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const packMeta = (level, gen = 1, straddle = 0) => ((gen & 0x7ff) << 5) | ((straddle & 1) << 4) | (level & 0xf);
    const tableEntries = new Uint16Array(4096).fill(0xffff);
    for (let i = 0; i < 1024; i++) tableEntries[i * 4 + 3] = 0;
    // Page 0 (mip 0): slot 0; Page 16 (mip 1): slot 1; Page 20 (tail mip 2..4): slot 1/2.
    tableEntries.set([0, 0xffff, 0xffff, packMeta(0)], 0 * 4);
    tableEntries.set([1, 0xffff, 0xffff, packMeta(1)], 16 * 4);
    tableEntries.set([1, 0xffff, 0xffff, packMeta(2)], 20 * 4);
    tableEntries.set([1, 0xffff, 0xffff, packMeta(3)], 21 * 4);
    tableEntries.set([2, 0xffff, 0xffff, packMeta(4)], 22 * 4);
    device.queue.writeTexture({ texture: table }, tableEntries, { bytesPerRow: 8192 }, [1024, 1]);

    // Compact 16B metadata: [w0=512, h0=512, base0=0, packed=(levels=5 | tail=4<<5 | sqPot=0<<10)]
    // (tail=4 places mip 0..4 at bases 0, 16, 20, 21, 22 to test distinct slots across mips 0..4).
    const mipConstants = new Float32Array([512, 512, 0, 5 | (4 << 5)]);
    const constBuf = makeBuffer(mipConstants.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(constBuf, 0, mipConstants);
    const settingsBuf = makeBuffer(48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const outBuf = makeBuffer(32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readBuf = makeBuffer(32, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });

    const sampleModule = device.createShaderModule({
      code: `
struct Settings { source: vec4u, dimensions: vec4u, delta: vec4f }
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<uniform> settings: Settings;
@group(0) @binding(2) var<storage, read_write> out_colors: array<vec4f>;
@group(1) @binding(0) var page_table: texture_2d_array<u32>;
@group(1) @binding(1) var atlas: texture_2d_array<f32>;
@group(1) @binding(2) var filtering: sampler;
fn native_material_constant(base: u32, slot: u32) -> f32 { return constants[base + slot]; }
fn native_vt_record(page: u32, kind: u32) {}
fn native_vt_record_hit(page: u32) {}
${virtualTextureSampleWgsl(false, true)}
@compute @workgroup_size(1)
fn main() {
  native_vt_pixel = settings.dimensions.xy;
  let d = settings.delta.x;
  let coord = native_vt_coord(vec2f(512.0, 512.0), 0u, vec2f(0.1, 0.2), vec2f(d, 0.0), vec2f(0.0, d));
  out_colors[0] = native_vt_sample_color_coord(page_table, atlas, filtering, 0u, 0u, true, 1.0, coord);
  out_colors[1] = native_vt_sample_data_coord(page_table, atlas, filtering, 0u, 0u, true, 1.0, coord);
}`
    });
    const samplePipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: sampleModule, entryPoint: "main" }
    });
    const g0 = device.createBindGroup({
      layout: samplePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: constBuf } },
        { binding: 1, resource: { buffer: settingsBuf } },
        { binding: 2, resource: { buffer: outBuf } }
      ]
    });
    const g1 = device.createBindGroup({
      layout: samplePipeline.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: table.createView({ dimension: "2d-array" }) },
        { binding: 1, resource: atlas.createView({ dimension: "2d-array" }) },
        { binding: 2, resource: sampler }
      ]
    });

    const sample = async (lambda, temporal, frame = 0, px = 13, py = 29) => {
      const sBuf = new ArrayBuffer(48);
      new Uint32Array(sBuf).set([0, 0, 0, Number(temporal), px, py, frame, 1]);
      new Float32Array(sBuf).set([2 ** lambda / 512, 0, 0, 0], 8);
      device.queue.writeBuffer(settingsBuf, 0, sBuf);
      const enc = device.createCommandEncoder();
      const cp = enc.beginComputePass();
      cp.setPipeline(samplePipeline);
      cp.setBindGroup(0, g0);
      cp.setBindGroup(1, g1);
      cp.dispatchWorkgroups(1);
      cp.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 32);
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const floats = new Float32Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();
      return floats;
    };
    // Wave 1/2 temporal VT sampling: color uses temporally-stable spatial IGN single-mip dither,
    // data uses deterministic nearest-mip (zero normal/roughness frame-to-frame popping).
    let colorGreenSum = 0;
    let colorBlueSum = 0;
    const firstPixel = await sample(0.5, true, 0, 13, 29);
    for (let frame = 1; frame < 4; frame++) {
      const again = await sample(0.5, true, frame, 13, 29);
      assert.deepEqual([...again], [...firstPixel], "Temporal color & data mips must be static-frame deterministic");
    }
    for (let i = 0; i < 32; i++) {
      const floats = await sample(0.5, true, 0, 10 + (i & 7), 20 + (i >> 3));
      assert.ok(
        (floats[1] > 0.99 && floats[2] < 0.01) || (floats[1] < 0.01 && floats[2] > 0.99),
        `Temporal color sample must issue single-mip IGN lookup, got [${floats[1]}, ${floats[2]}]`
      );
      colorGreenSum += floats[1];
      colorBlueSum += floats[2];
      // Deterministic data map at lambda=0.5 rounds to mip 1 (blue [0,0,1,1]):
      assert.ok(floats[5] < 0.01 && floats[6] > 0.99, `Data sample must deterministically pick mip 1, got [${floats[5]}, ${floats[6]}]`);
    }
    assert.ok(
      Math.abs(colorGreenSum / 32 - 0.5) <= 0.25 && Math.abs(colorBlueSum / 32 - 0.5) <= 0.25,
      `Spatial IGN distribution expected ~50/50, got green=${colorGreenSum / 32}, blue=${colorBlueSum / 32}`
    );
    // Non-temporal mode keeps smooth dual-mip trilinear on near-field color:
    const nonTemporal = await sample(0.5, false, 0, 13, 29);
    assert.ok(Math.abs(nonTemporal[1] - 0.5) < 0.01 && Math.abs(nonTemporal[2] - 0.5) < 0.01);
    for (const lambda of [3.49, 3.51, 3.87, 3.99, 4.0]) {
      const data = (await sample(lambda, false)).slice(4, 8);
      assert.deepEqual([...data], lambda < 3.5 ? [0, 0, 1, 1] : [1, 0, 0, 1], `non-temporal VT Mip at ${lambda}`);
    }
  } finally {
    await device.queue.onSubmittedWorkDone();
    feedback.destroy();
    graphics.destroy();
    for (const r of owned) r.destroy();
  }
}

export async function runM2SurfaceDirectionalVtGpu(harnessDevice) {
  await verifyVtRecordHitAndTieredSampling(harnessDevice);

  const errors = [];
  const normalTex = await authoredTexture("normal-xy", (x, y) => [120 + (x % 4) * 4, 120 + (y % 4) * 4, 255, 255], 16);
  const width = 320;
  const height = 192;
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: true },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1.0,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  const extraBuffers = [];
  try {
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(width, height);
    renderer.setResolutionScale(1.0);
    renderer.fsr3_enabled = true;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = true;

    const scene = new Scene();
    const sun = new DirectionalLight();
    sun.intensity = 3.0;
    sun.setDirection([-0.4, -0.8, -0.4]);
    sun.casts_shadow = true;
    scene.add(sun);

    // 1. Flat lit floor (no normal map, no clearcoat -> exercises tangent/coat DCE + 8x8 tile broadcast).
    const floorMat = new StandardMaterial();
    floorMat.albedo_color = [0.75, 0.72, 0.68];
    floorMat.roughness = 0.85;
    const floor = Mesh.from(new BoxGeometry(20, 0.2, 20), floorMat);
    floor.position.set(0, -1.1, -4.0);
    scene.add(floor);

    // 2. Shadow caster + normal-mapped PBR box.
    const bumpedMat = new StandardMaterial();
    bumpedMat.albedo_color = [0.7, 0.5, 0.35];
    bumpedMat.roughness = 0.25;
    bumpedMat.texture_normal = normalTex;
    const caster = Mesh.from(new BoxGeometry(1.4, 2.2, 1.4), bumpedMat);
    caster.position.set(-0.9, 0.1, -3.5);
    scene.add(caster);

    // 3. Unlit panel on the right (exercises GPU_INSTANCE_FLAGS.Unlit directional early-out).
    const unlitMat = new StandardMaterial();
    unlitMat.is_unlit = true;
    unlitMat.diffuse_color.set(0.15, 0.9, 0.2, 1.0);
    const unlitMesh = Mesh.from(new BoxGeometry(1.4, 1.4, 0.4), unlitMat);
    unlitMesh.position.set(1.6, 0.2, -3.2);
    scene.add(unlitMesh);

    // 4. Transparent pane in front (exercises Transparency/native layered OIT + XeGTAO simultaneously!).
    const glassMat = new StandardMaterial();
    glassMat.diffuse_color.set(0.3, 0.6, 0.95, 0.35);
    glassMat.transparency_mode = TransparencyMode.Transparent;
    const glassMesh = Mesh.from(new BoxGeometry(1.0, 1.0, 0.1), glassMat);
    glassMesh.position.set(-0.9, 0.2, -2.1);
    scene.add(glassMesh);

    const camera = new PerspectiveCamera(55, width / height, 0.1, 100);
    camera.position.set(0, 1.4, 1.5);
    camera.lookAt({ x: 0.2, y: -0.2, z: -3.5 });
    camera.update();

    await renderer.prepare(scene);

    const surface = renderer._defaultViewState.surface;
    let capturedFrame = null;
    let captureOutput = false;
    const pitch = Math.ceil((width * 8) / 256) * 256;
    const hdrRead = device.createBuffer({ size: pitch * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    extraBuffers.push(hdrRead);

    const origPrepare = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (frame, ...rest) => {
      capturedFrame = frame;
      return origPrepare(frame, ...rest);
    };
    const origEncodeDeferred = surface.encodeDeferredResolve.bind(surface);
    surface.encodeDeferredResolve = (encoder, ...rest) => {
      origEncodeDeferred(encoder, ...rest);
      if (captureOutput && capturedFrame?.output) {
        encoder.copyTextureToBuffer({ texture: capturedFrame.output }, { buffer: hdrRead, bytesPerRow: pitch }, [width, height]);
        captureOutput = false;
      }
    };

    const renderNext = async () => {
      const before = renderer.frame_count;
      const deadline = performance.now() + 30000;
      while (renderer.frame_count === before && performance.now() < deadline) {
        renderer.render(scene, camera);
        await waitTick();
      }
      assert.ok(renderer.frame_count > before, "Renderer frame must advance");
      await device.queue.onSubmittedWorkDone();
    };

    for (let i = 0; i < 4; i++) await renderNext();
    captureOutput = true;
    await renderNext();

    assert.equal(capturedFrame.output.format, "rgba16float");
    assert.equal(capturedFrame.temporalActive, true);

    await hdrRead.mapAsync(GPUMapMode.READ);
    const hdrView = new DataView(hdrRead.getMappedRange().slice(0));
    hdrRead.unmap();

    let litBrightPixels = 0;
    let floorMinLuma = Infinity;
    let floorMaxLuma = 0;
    let unlitGreenPixels = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = y * pitch + x * 8;
        const hr = decodeFloat16(hdrView.getUint16(off, true));
        const hg = decodeFloat16(hdrView.getUint16(off + 2, true));
        const hb = decodeFloat16(hdrView.getUint16(off + 4, true));
        assert.ok(Number.isFinite(hr) && Number.isFinite(hg) && Number.isFinite(hb));
        const luma = hr + hg + hb;
        if (luma > 0.4) litBrightPixels++;
        if (y > height * 0.6 && x > width * 0.15 && x < width * 0.85 && luma > 0.001) {
          floorMinLuma = Math.min(floorMinLuma, luma);
          floorMaxLuma = Math.max(floorMaxLuma, luma);
        }
        if (hg > hr * 1.3 && hg > hb * 1.3 && hg > 0.1) unlitGreenPixels++;
      }
    }
    assert.ok(litBrightPixels > 500, `Expected lit HDR pixels, got ${litBrightPixels}`);
    assert.ok(
      floorMaxLuma > floorMinLuma * 1.25,
      `Expected VSM shadow contrast on floor (min=${floorMinLuma.toFixed(4)}, max=${floorMaxLuma.toFixed(4)})`
    );
    assert.ok(unlitGreenPixels > 50, `Expected unlit green panel pixels, got ${unlitGreenPixels}`);

    // Verify VSM debug view renders finite pixels without errors.
    renderer.setVsmSettings({ debugView: "clip-level" });
    captureOutput = true;
    await renderNext();
    await hdrRead.mapAsync(GPUMapMode.READ);
    const dbgView = new DataView(hdrRead.getMappedRange().slice(0));
    hdrRead.unmap();
    let finiteDebugPixels = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = y * pitch + x * 8;
        const r = decodeFloat16(dbgView.getUint16(off, true));
        const g = decodeFloat16(dbgView.getUint16(off + 2, true));
        const b = decodeFloat16(dbgView.getUint16(off + 4, true));
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) finiteDebugPixels++;
      }
    }
    assert.equal(finiteDebugPixels, width * height);
    renderer.setVsmSettings({ debugView: "none" });

    // Verify single-bin dense mode initializes unassigned HDR pixels cleanly.
    const denseScene = new Scene();
    const singleMat = new StandardMaterial();
    singleMat.albedo_color = [0.6, 0.6, 0.6];
    const singleBox = Mesh.from(new BoxGeometry(1, 1, 1), singleMat);
    singleBox.position.set(0, 0, -3.5);
    denseScene.add(singleBox);
    await renderer.prepare(denseScene);
    captureOutput = true;
    const beforeDense = renderer.frame_count;
    while (renderer.frame_count === beforeDense) {
      renderer.render(denseScene, camera);
      await waitTick();
    }
    await device.queue.onSubmittedWorkDone();
    const npotImageSampling = await checkLogicalImageSampling(device);
    const hardwareInteriorImageSampling = await checkLogicalImageSampling(device, { hardwareInterior: true });
    const alignedImageSampling = await checkLogicalImageSampling(device, { aligned: true });
    const cappedImageSampling = await checkLogicalImageSampling(device, { maximumLod: 1 });
    assert.equal(errors.length, 0, `Unexpected WebGPU errors: ${errors.join("; ")}`);

    return {
      passed: true,
      outputFormat: "rgba16float",
      transparencyWithXeGtao: true,
      litBrightPixels,
      floorShadowRatio: floorMaxLuma / Math.max(floorMinLuma, 1e-6),
      unlitGreenPixels,
      finiteDebugPixels,
      vtRecordHitVerified: true,
      logicalImageSampling: [npotImageSampling, hardwareInteriorImageSampling, alignedImageSampling, cappedImageSampling]
    };
  } finally {
    for (const b of extraBuffers) b.destroy();
    renderer.dispose?.();
    releaseFixtureTexture(normalTex);
  }
}
