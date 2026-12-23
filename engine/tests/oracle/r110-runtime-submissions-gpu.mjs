import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";

/**
 * R1.10 Real-GPU Production Lab (`r110-runtime-submissions`):
 * Proves on real WebGPU hardware (BC7-capable adapter):
 * 1. In-frame atlas grow (4 -> 8) + uploading 8 distinct-color BC7 layers across 2 visible
 *    frames uses strictly 1 coordinator queue.submit per visible frame (0 private tool submits).
 * 2. Under a genuinely delayed completion fence, all old atlas textures/buffers stay alive and
 *    tracked as retiring until the delayed fence settles, then destroy cleanly to 0 retired bytes.
 * 3. Hardware-decompressed BC7 readout across all 8 layers (mip 0 & mip 2) matches each layer's
 *    distinct color with zero cross-layer overwrite/bleed.
 * 4. GpuRadiometryPass diagnostics OFF performs 0 MAP_READ copies, 0 mapAsync, 0 readback bytes;
 *    frame-tail diagnostics ON rides inside the coordinator's single visible-frame submit (0 extra
 *    submits); turning ring back OFF restores 0 copy/map; standalone one-shot is classified
 *    debug-readback.
 * 5. Standalone uploadPrebakedOctahedralImpostors (4 BC7 layers) executes in 1 classified tool
 *    submit (not 4 per-layer submits) with all 4 distinct BC7 colors intact.
 */

function makeSolidPrebakedLayer(atlasSize, rgba) {
  const byteLen = atlasSize * atlasSize * 4;
  const fill = (r, g, b, a) => {
    const out = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i += 4) {
      out[i + 0] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
    }
    return out;
  };
  return {
    center: [0, 3.0, 0],
    radius: 2.5,
    alphaCutoff: 0.45,
    subsurfaceColor: [0.35, 0.72, 0.22],
    subsurfaceWeight: 0.45,
    subsurfacePower: 8.0,
    subsurfaceThickness: 0.3,
    depthScale: 1.0,
    albedoAlphaMip0: fill(rgba[0], rgba[1], rgba[2], rgba[3]),
    normalDepthMip0: fill(128, 255, 128, 128),
    ormSssMip0: fill(255, 200, 0, 128),
    canopyVisMip0: fill(220, 210, 200, 255),
    canopyVolumeWords: new Uint32Array(2048).fill(0x3f800000)
  };
}

/**
 * Samples the center texel RGBA of every layer in `albedoAlphaTex` at a given `mip`
 * using a compute shader (hardware-decompressing `bc7-rgba-unorm` or `rgba8unorm`).
 */
async function sampleAllLayersRgba(device, tex, layerCount, mip) {
  const dim = Math.max(1, tex.width >> mip);
  const cx = Math.floor(dim / 2);
  const cy = Math.floor(dim / 2);
  const shader = device.createShaderModule({
    label: "R110 sampleAllLayersRgba",
    code: /* wgsl */ `
      struct Params { cx: u32, cy: u32, mip: u32, layerCount: u32 }
      @group(0) @binding(0) var<uniform> params: Params;
      @group(0) @binding(1) var src_tex: texture_2d_array<f32>;
      @group(0) @binding(2) var<storage, read_write> out_rgba: array<vec4f>;
      @compute @workgroup_size(1, 1, 1)
      fn main(@builtin(global_invocation_id) gid: vec3u) {
        if (gid.x >= params.layerCount) { return; }
        let c = textureLoad(src_tex, vec2i(i32(params.cx), i32(params.cy)), i32(gid.x), i32(params.mip));
        out_rgba[gid.x] = c;
      }
    `
  });
  const pipeline = await device.createComputePipelineAsync({
    label: "R110 sampleAllLayersRgbaPipe",
    layout: "auto",
    compute: { module: shader, entryPoint: "main" }
  });
  const paramsBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  const outBytes = layerCount * 16;
  const outBuf = device.createBuffer({
    size: outBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: outBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([cx, cy, mip, layerCount]));
    const view = tex.createView({
      dimension: "2d-array",
      baseMipLevel: 0,
      mipLevelCount: tex.mipLevelCount,
      baseArrayLayer: 0,
      arrayLayerCount: layerCount
    });
    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: view },
        { binding: 2, resource: { buffer: outBuf } }
      ]
    });
    const enc = device.createCommandEncoder({ label: "R110 sampleAllLayersRgbaEnc" });
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(layerCount, 1, 1);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const floats = new Float32Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    const layers = [];
    for (let i = 0; i < layerCount; i++) {
      layers.push([floats[i * 4], floats[i * 4 + 1], floats[i * 4 + 2], floats[i * 4 + 3]]);
    }
    return layers;
  } finally {
    paramsBuf.destroy();
    outBuf.destroy();
    readBuf.destroy();
  }
}

export async function runR110RuntimeSubmissionsGpu() {
  const gpuErrors = [];
  const W = 256;
  const H = 256;

  // Instrument global prototypes cleanly and restore in finally.
  const destroyedResources = new WeakSet();
  const origTexDestroy = GPUTexture.prototype.destroy;
  const origBufDestroy = GPUBuffer.prototype.destroy;
  const origCopyBufToBuf = GPUCommandEncoder.prototype.copyBufferToBuffer;
  const origMapAsync = GPUBuffer.prototype.mapAsync;

  let radiometryMapReadCopies = 0;
  let radiometryMapAsyncCalls = 0;
  let allMapReadLabels = [];
  let allMapAsyncLabels = [];

  GPUTexture.prototype.destroy = function (...args) {
    destroyedResources.add(this);
    return origTexDestroy.apply(this, args);
  };
  GPUBuffer.prototype.destroy = function (...args) {
    destroyedResources.add(this);
    return origBufDestroy.apply(this, args);
  };
  GPUCommandEncoder.prototype.copyBufferToBuffer = function (src, srcOff, dst, dstOff, size) {
    if (dst && (dst.usage & GPUBufferUsage.MAP_READ) !== 0) {
      const lbl = dst.label || "<unlabeled>";
      allMapReadLabels.push(lbl);
      if (lbl.startsWith("Radiometry/")) {
        radiometryMapReadCopies++;
      }
    }
    return origCopyBufToBuf.call(this, src, srcOff, dst, dstOff, size);
  };
  GPUBuffer.prototype.mapAsync = function (...args) {
    const lbl = this.label || "<unlabeled>";
    allMapAsyncLabels.push(lbl);
    if (lbl.startsWith("Radiometry/")) {
      radiometryMapAsyncCalls++;
    }
    return origMapAsync.apply(this, args);
  };

  try {
    // =========================================================================
    // PART 1 & PART 2: Live Renderer — same-frame grow + 8 BC7 colors + delayed
    // fence + Radiometry diagnostics OFF vs frame-tail ring ON vs standalone.
    // =========================================================================
    const renderer = new Renderer({
      autoExposure: true,
      enableVsm: false,
      enablePhysicalEnvironment: true,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    const context = new OffscreenCanvas(W, H).getContext("webgpu");
    await renderer.initialize({ context });
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => gpuErrors.push(`R110: ${e.error.message}`));
    renderer.resize(W, H);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;

    const target = device.createTexture({
      label: "R110 lab target",
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    const sLen = Math.hypot(0.4, 0.82, 0.38);
    scene.physical_environment.setSun([0.4 / sLen, 0.82 / sLen, 0.38 / sLen], [4.5, 4.3, 4.0]);
    const mat = new StandardMaterial();
    mat.diffuse_color.set(0.55, 0.58, 0.52, 1.0);
    mat.roughness_factor = 0.7;
    const ground = new Mesh(new BoxGeometry(12, 0.5, 12), mat);
    ground.position.set(0, -0.25, 0);
    scene.add(ground);

    const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.1, far: 100, aspect: W / H });
    camera.position.set(0, 3, 9);
    camera.lookAt({ x: 0, y: 0.5, z: 0 });
    const view = renderer.createView({
      scene,
      camera,
      target,
      temporal: false
    });

    // Warm up async pipelines until visible frames have genuinely rendered and settled.
    const warmupDeadline = performance.now() + 20000;
    while (renderer.frame_count < 3 && performance.now() < warmupDeadline) {
      renderer.render([view]);
      await device.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(renderer.frame_count >= 3, `Warmup failed to reach 3 rendered frames (got ${renderer.frame_count})`);

    // Instrument device.queue.submit & controllable delayed onSubmittedWorkDone gate.
    const origSubmit = device.queue.submit.bind(device.queue);
    const origOnSubmittedWorkDone = device.queue.onSubmittedWorkDone.bind(device.queue);
    let rawSubmitCount = 0;
    let holdFences = false;
    const heldResolvers = [];

    device.queue.submit = (cmdBuffers) => {
      rawSubmitCount++;
      return origSubmit(cmdBuffers);
    };
    device.queue.onSubmittedWorkDone = () => {
      const realDone = origOnSubmittedWorkDone();
      if (!holdFences) {
        return realDone;
      }
      return new Promise((resolve, reject) => {
        heldResolvers.push(() => {
          realDone.then(resolve, reject);
        });
      });
    };

    const gridSize = 4;
    const cellSize = 32;
    const atlasSize = gridSize * cellSize; // 128x128, mipCount=5
    const batch0Colors = [
      [235, 25, 25, 255],   // Layer 0: Red
      [25, 235, 25, 255],   // Layer 1: Green
      [25, 25, 235, 255],   // Layer 2: Blue
      [235, 235, 25, 255]   // Layer 3: Yellow
    ];
    const batch1Colors = [
      [235, 25, 235, 255],  // Layer 4: Magenta
      [25, 235, 235, 255],  // Layer 5: Cyan
      [240, 130, 20, 255],  // Layer 6: Orange
      [145, 35, 235, 255]   // Layer 7: Purple
    ];
    const allExpectedColors = [...batch0Colors, ...batch1Colors];

    // --- Frame A: upload 4 initial BC7 layers deferred into visible coordinator frame ---
    holdFences = true;
    const submitsBeforeA = rawSubmitCount;
    const factsBeforeA = gpuQueueFacts(device.queue);

    const handles0 = renderer.uploadPrebakedOctahedralImpostors(
      {
        gridSize,
        cellSize,
        layers: batch0Colors.map((c) => makeSolidPrebakedLayer(atlasSize, c))
      },
      { deferToFrame: true }
    );
    assert.equal(handles0.length, 4);
    assert.equal(rawSubmitCount, submitsBeforeA, "deferToFrame must perform 0 private submits before render");

    renderer.render([view]);
    const factsAfterA = gpuQueueFacts(device.queue);
    const frameASubmits = rawSubmitCount - submitsBeforeA;
    assert.equal(frameASubmits, 1, `Frame A (4 BC7 layers + render) must use strictly 1 submit; got ${frameASubmits}`);
    assert.equal(factsAfterA.submitsByKind["render-frame"] - factsBeforeA.submitsByKind["render-frame"], 1);
    assert.equal(factsAfterA.submitsByKind.tool - factsBeforeA.submitsByKind.tool, 0);
    assert.equal(factsAfterA.submitsByKind["debug-readback"] - factsBeforeA.submitsByKind["debug-readback"], 0);

    const atlas = renderer._graphics.impostorAtlas;
    assert.equal(atlas.capacity, 4);
    assert.equal(atlas.layerCount, 4);
    const oldBacking = atlas.getBackingTextures();
    assert.ok(oldBacking, "Atlas backing textures must exist after Frame A");
    assert.equal(oldBacking.format, "bc7-rgba-unorm", "GTX 1650 Ti must use hardware BC7 atlas format");

    // --- Frame B: while Frame A's fence is STILL DELAYED, grow 4 -> 8 and upload 4 MORE BC7 colors in 1 frame! ---
    const submitsBeforeB = rawSubmitCount;
    const factsBeforeB = gpuQueueFacts(device.queue);

    const handles1 = renderer.uploadPrebakedOctahedralImpostors(
      {
        gridSize,
        cellSize,
        layers: batch1Colors.map((c) => makeSolidPrebakedLayer(atlasSize, c))
      },
      { deferToFrame: true }
    );
    assert.equal(handles1.length, 4);
    assert.equal(rawSubmitCount, submitsBeforeB, "deferToFrame grow batch must perform 0 private submits");

    renderer.render([view]);
    const factsAfterB = gpuQueueFacts(device.queue);
    const frameBSubmits = rawSubmitCount - submitsBeforeB;
    assert.equal(
      frameBSubmits,
      1,
      `Frame B (grow 4->8 + 4 BC7 layers + render) must use strictly 1 coordinator submit; got ${frameBSubmits}`
    );
    assert.equal(factsAfterB.submitsByKind["render-frame"] - factsBeforeB.submitsByKind["render-frame"], 1);
    assert.equal(factsAfterB.submitsByKind.tool - factsBeforeB.submitsByKind.tool, 0);
    assert.equal(factsAfterB.submitsByKind["debug-readback"] - factsBeforeB.submitsByKind["debug-readback"], 0);
    assert.equal(atlas.capacity, 8);
    assert.equal(atlas.layerCount, 8);

    // Delayed fence verification: wait 20 ms while fences stay held -> old references MUST stay alive!
    await new Promise((r) => setTimeout(r, 20));
    const oldResources = [
      oldBacking.albedoAlpha,
      oldBacking.normalDepth,
      oldBacking.ormSss,
      oldBacking.canopyVis,
      oldBacking.canopyVoxelStore
    ];
    const oldAliveWhileDelayed = oldResources.every((res) => !destroyedResources.has(res));
    const retiringCountWhileDelayed = atlas.retiringResourceCount;
    const retiredBytesWhileDelayed = renderer._graphics.resource_accounting.snapshot().retiredBytes;
    assert.equal(oldAliveWhileDelayed, true, "Old atlas textures/buffers must NOT be destroyed while fence is delayed");
    assert.ok(retiringCountWhileDelayed >= 6, `Expected >= 6 retiring resources; got ${retiringCountWhileDelayed}`);
    assert.ok(retiredBytesWhileDelayed > 0, `Expected retiredBytes > 0 while delayed; got ${retiredBytesWhileDelayed}`);

    // Release delayed fences and wait for real hardware completion!
    const heldCount = heldResolvers.length;
    holdFences = false;
    while (heldResolvers.length > 0) heldResolvers.shift()();
    await origOnSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 20));

    const oldDestroyedAfterFence = oldResources.every((res) => destroyedResources.has(res));
    const retiringCountAfterFence = atlas.retiringResourceCount;
    const retiredBytesAfterFence = renderer._graphics.resource_accounting.snapshot().retiredBytes;
    assert.equal(oldDestroyedAfterFence, true, "All old atlas resources must destroy once delayed fences settle");
    assert.equal(retiringCountAfterFence, 0, `Expected 0 retiring resources after fence; got ${retiringCountAfterFence}`);
    assert.equal(retiredBytesAfterFence, 0, `Expected 0 retiredBytes after fence; got ${retiredBytesAfterFence}`);

    // Restore unmodified submit/onSubmittedWorkDone while running GPU readout shader (re-instrument below).
    device.queue.submit = origSubmit;
    device.queue.onSubmittedWorkDone = origOnSubmittedWorkDone;

    // Sample all 8 BC7 layers at mip 0 and mip 2 on real GPU to verify 0 cross-layer overwrite/bleed!
    const newBacking = atlas.getBackingTextures();
    assert.ok(newBacking);
    const mip0Samples = await sampleAllLayersRgba(device, newBacking.albedoAlpha, 8, 0);
    const mip2Samples = await sampleAllLayersRgba(device, newBacking.albedoAlpha, 8, 2);

    const layerColorReport = [];
    let maxChannelErrorMip0 = 0;
    let maxChannelErrorMip2 = 0;
    for (let i = 0; i < 8; i++) {
      const exp = allExpectedColors[i].map((v) => v / 255);
      const s0 = mip0Samples[i];
      const s2 = mip2Samples[i];
      const err0 = Math.max(
        Math.abs(s0[0] - exp[0]),
        Math.abs(s0[1] - exp[1]),
        Math.abs(s0[2] - exp[2]),
        Math.abs(s0[3] - exp[3])
      );
      const err2 = Math.max(
        Math.abs(s2[0] - exp[0]),
        Math.abs(s2[1] - exp[1]),
        Math.abs(s2[2] - exp[2]),
        Math.abs(s2[3] - exp[3])
      );
      maxChannelErrorMip0 = Math.max(maxChannelErrorMip0, err0);
      maxChannelErrorMip2 = Math.max(maxChannelErrorMip2, err2);
      layerColorReport.push({
        layer: i,
        expectedRgb: allExpectedColors[i].slice(0, 3),
        mip0Rgba: s0.map((v) => Number(v.toFixed(4))),
        mip2Rgba: s2.map((v) => Number(v.toFixed(4))),
        maxErrMip0: Number(err0.toFixed(4)),
        maxErrMip2: Number(err2.toFixed(4))
      });
      assert.ok(
        err0 <= 0.05,
        `Layer ${i} mip 0 BC7 color mismatch (err=${err0.toFixed(4)}, got=${s0}, exp=${exp})`
      );
      assert.ok(
        err2 <= 0.05,
        `Layer ${i} mip 2 BC7 color mismatch (err=${err2.toFixed(4)}, got=${s2}, exp=${exp})`
      );
    }

    // =========================================================================
    // PART 2: GpuRadiometryPass Diagnostics OFF vs Frame-Tail Ring ON vs One-Shot
    // =========================================================================
    rawSubmitCount = 0;
    device.queue.submit = (cmdBuffers) => {
      rawSubmitCount++;
      return origSubmit(cmdBuffers);
    };

    // 2A: Diagnostics OFF (3 steady visible frames) -> 0 Radiometry MAP_READ copy, 0 Radiometry mapAsync, 0 readbackBytes, 1 submit/frame.
    const offStartCopies = radiometryMapReadCopies;
    const offStartMaps = radiometryMapAsyncCalls;
    const offLabelStart = allMapReadLabels.length;
    const offStartFacts = gpuQueueFacts(device.queue);
    const offStartSubmits = rawSubmitCount;
    for (let i = 0; i < 3; i++) {
      renderer.render([view]);
      await origOnSubmittedWorkDone();
    }
    const offEndFacts = gpuQueueFacts(device.queue);
    const offOtherMapReadLabels = [...new Set(allMapReadLabels.slice(offLabelStart))];
    const offMetrics = {
      frames: 3,
      submits: rawSubmitCount - offStartSubmits,
      radiometryMapReadCopies: radiometryMapReadCopies - offStartCopies,
      radiometryMapAsyncCalls: radiometryMapAsyncCalls - offStartMaps,
      otherMapReadLabelsObserved: offOtherMapReadLabels,
      readbackBytesDelta: offEndFacts.readbackBytes - offStartFacts.readbackBytes,
      debugReadbackSubmitsDelta:
        offEndFacts.submitsByKind["debug-readback"] - offStartFacts.submitsByKind["debug-readback"]
    };
    assert.equal(offMetrics.submits, 3, "3 frames with diagnostics OFF must execute 3 coordinator submits");
    assert.equal(offMetrics.radiometryMapReadCopies, 0, "Diagnostics OFF must perform 0 Radiometry MAP_READ copies");
    assert.equal(offMetrics.radiometryMapAsyncCalls, 0, "Diagnostics OFF must perform 0 Radiometry mapAsync calls");
    assert.equal(offMetrics.readbackBytesDelta, 0, "Diagnostics OFF must record 0 readbackBytes");
    assert.equal(offMetrics.debugReadbackSubmitsDelta, 0);

    // 2B: Frame-tail next-frame diagnostics ON -> 0 extra submits, 1 Radiometry MAP_READ copy (32 B), valid ExposureDiagnostics!
    const nextStartCopies = radiometryMapReadCopies;
    const nextStartMaps = radiometryMapAsyncCalls;
    const nextStartFacts = gpuQueueFacts(device.queue);
    const nextStartSubmits = rawSubmitCount;
    const nextFrameDiagPromise = renderer.readExposureDiagnostics(view, { mode: "next-frame" });
    renderer.render([view]);
    const nextFrameDiag = await nextFrameDiagPromise;
    await origOnSubmittedWorkDone();
    const nextEndFacts = gpuQueueFacts(device.queue);
    const nextFrameMetrics = {
      submits: rawSubmitCount - nextStartSubmits,
      radiometryMapReadCopies: radiometryMapReadCopies - nextStartCopies,
      radiometryMapAsyncCalls: radiometryMapAsyncCalls - nextStartMaps,
      readbackBytesDelta: nextEndFacts.readbackBytes - nextStartFacts.readbackBytes,
      debugReadbackSubmitsDelta:
        nextEndFacts.submitsByKind["debug-readback"] - nextStartFacts.submitsByKind["debug-readback"],
      exposure: Number(nextFrameDiag.exposure.toFixed(6)),
      adaptedLuminance: Number(nextFrameDiag.adaptedLuminance.toFixed(6)),
      historyValid: nextFrameDiag.historyValid
    };
    assert.equal(nextFrameMetrics.submits, 1, "Frame-tail diagnostics must add 0 extra queue.submit calls");
    assert.equal(nextFrameMetrics.debugReadbackSubmitsDelta, 0);
    assert.equal(nextFrameMetrics.radiometryMapReadCopies, 1);
    assert.equal(nextFrameMetrics.radiometryMapAsyncCalls, 1);
    assert.equal(nextFrameMetrics.readbackBytesDelta, 32);
    assert.ok(Number.isFinite(nextFrameDiag.exposure) && nextFrameDiag.exposure > 0);
    assert.equal(nextFrameDiag.historyValid, true);

    // 2C: Continuous frame-tail ring ON (2 frames) -> 0 extra submits; then turn OFF (2 frames) -> 0 copy/map!
    renderer.setExposureDiagnosticsRingEnabled(true, view);
    const ringStartCopies = radiometryMapReadCopies;
    const ringStartFacts = gpuQueueFacts(device.queue);
    const ringStartSubmits = rawSubmitCount;
    for (let i = 0; i < 2; i++) {
      renderer.render([view]);
      await origOnSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 15));
    }
    const ringEndFacts = gpuQueueFacts(device.queue);
    const ringOnMetrics = {
      frames: 2,
      submits: rawSubmitCount - ringStartSubmits,
      radiometryMapReadCopies: radiometryMapReadCopies - ringStartCopies,
      readbackBytesDelta: ringEndFacts.readbackBytes - ringStartFacts.readbackBytes,
      debugReadbackSubmitsDelta:
        ringEndFacts.submitsByKind["debug-readback"] - ringStartFacts.submitsByKind["debug-readback"],
      latestExposure: Number((renderer.latestExposureDiagnostics(view)?.exposure ?? 0).toFixed(6))
    };
    assert.equal(ringOnMetrics.submits, 2, "Ring ON for 2 frames must execute strictly 2 coordinator submits");
    assert.equal(ringOnMetrics.debugReadbackSubmitsDelta, 0);
    assert.equal(ringOnMetrics.radiometryMapReadCopies, 2);
    assert.equal(ringOnMetrics.readbackBytesDelta, 64);
    assert.ok(ringOnMetrics.latestExposure > 0);

    renderer.setExposureDiagnosticsRingEnabled(false, view);
    await new Promise((r) => setTimeout(r, 20));
    const afterOffCopies = radiometryMapReadCopies;
    const afterOffMaps = radiometryMapAsyncCalls;
    const afterOffFacts = gpuQueueFacts(device.queue);
    const afterOffSubmits = rawSubmitCount;
    for (let i = 0; i < 2; i++) {
      renderer.render([view]);
      await origOnSubmittedWorkDone();
    }
    const afterOffEndFacts = gpuQueueFacts(device.queue);
    const ringOffAgainMetrics = {
      frames: 2,
      submits: rawSubmitCount - afterOffSubmits,
      radiometryMapReadCopies: radiometryMapReadCopies - afterOffCopies,
      radiometryMapAsyncCalls: radiometryMapAsyncCalls - afterOffMaps,
      readbackBytesDelta: afterOffEndFacts.readbackBytes - afterOffFacts.readbackBytes
    };
    assert.equal(ringOffAgainMetrics.submits, 2);
    assert.equal(ringOffAgainMetrics.radiometryMapReadCopies, 0, "Turning ring OFF must restore 0 Radiometry MAP_READ copies");
    assert.equal(ringOffAgainMetrics.radiometryMapAsyncCalls, 0, "Turning ring OFF must restore 0 Radiometry mapAsync calls");
    assert.equal(ringOffAgainMetrics.readbackBytesDelta, 0);

    // 2D: Standalone one-shot readExposureDiagnostics() -> classified debug-readback (1 submit, 32 B)
    const oneShotBefore = gpuQueueFacts(device.queue);
    const oneShotDiag = await renderer.readExposureDiagnostics(view);
    const oneShotAfter = gpuQueueFacts(device.queue);
    const oneShotMetrics = {
      debugReadbackSubmitsDelta:
        oneShotAfter.submitsByKind["debug-readback"] - oneShotBefore.submitsByKind["debug-readback"],
      readbackBytesDelta: oneShotAfter.readbackBytes - oneShotBefore.readbackBytes,
      exposure: Number(oneShotDiag.exposure.toFixed(6))
    };
    assert.equal(oneShotMetrics.debugReadbackSubmitsDelta, 1);
    assert.equal(oneShotMetrics.readbackBytesDelta, 32);
    assert.ok(Number.isFinite(oneShotDiag.exposure) && oneShotDiag.exposure > 0);

    device.queue.submit = origSubmit;
    target.destroy();
    renderer.destroy();

    // =========================================================================
    // PART 3: Standalone uploadPrebakedOctahedralImpostors (4 distinct BC7 layers)
    // Must execute in 1 single classified "tool" submit (NOT 4 per-layer submits!).
    // =========================================================================
    const toolRenderer = new Renderer({
      autoExposure: false,
      enableVsm: false,
      enablePhysicalEnvironment: false,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    const toolCtx = new OffscreenCanvas(64, 64).getContext("webgpu");
    await toolRenderer.initialize({ context: toolCtx });
    const toolDev = toolRenderer.device;
    toolDev.addEventListener("uncapturederror", (e) => gpuErrors.push(`R110-tool: ${e.error.message}`));

    let toolRawSubmits = 0;
    const origToolSubmit = toolDev.queue.submit.bind(toolDev.queue);
    toolDev.queue.submit = (cmdBuffers) => {
      toolRawSubmits++;
      return origToolSubmit(cmdBuffers);
    };
    const toolFactsBefore = gpuQueueFacts(toolDev.queue);
    const standaloneHandles = toolRenderer.uploadPrebakedOctahedralImpostors({
      gridSize,
      cellSize,
      layers: batch1Colors.map((c) => makeSolidPrebakedLayer(atlasSize, c))
    });
    const toolFactsAfter = gpuQueueFacts(toolDev.queue);
    await toolDev.queue.onSubmittedWorkDone();
    toolDev.queue.submit = origToolSubmit;

    assert.equal(standaloneHandles.length, 4);
    assert.equal(toolRawSubmits, 1, `Standalone 4-layer BC7 upload must use 1 tool submit; got ${toolRawSubmits}`);
    assert.equal(toolFactsAfter.submitsByKind.tool - toolFactsBefore.submitsByKind.tool, 1);
    assert.equal(toolFactsAfter.submitsByKind["render-frame"] - toolFactsBefore.submitsByKind["render-frame"], 0);

    const toolBacking = toolRenderer._graphics.impostorAtlas.getBackingTextures();
    assert.ok(toolBacking && toolBacking.format === "bc7-rgba-unorm");
    const toolSamples = await sampleAllLayersRgba(toolDev, toolBacking.albedoAlpha, 4, 0);
    let toolMaxErr = 0;
    for (let i = 0; i < 4; i++) {
      const exp = batch1Colors[i].map((v) => v / 255);
      const got = toolSamples[i];
      const err = Math.max(
        Math.abs(got[0] - exp[0]),
        Math.abs(got[1] - exp[1]),
        Math.abs(got[2] - exp[2]),
        Math.abs(got[3] - exp[3])
      );
      toolMaxErr = Math.max(toolMaxErr, err);
      assert.ok(err <= 0.05, `Standalone BC7 layer ${i} mismatch: err=${err.toFixed(4)}`);
    }
    toolRenderer.destroy();

    assert.deepEqual(gpuErrors, [], `GPU validation errors: ${gpuErrors.join("; ")}`);

    return {
      ok: true,
      part1InFrameGrowBc7: {
        atlasFormat: "bc7-rgba-unorm",
        atlasSize,
        frameASubmits,
        frameBSubmits,
        heldFenceCount: heldCount,
        oldAliveWhileDelayed,
        retiringCountWhileDelayed,
        retiredBytesWhileDelayed,
        oldDestroyedAfterFence,
        retiringCountAfterFence,
        retiredBytesAfterFence,
        maxChannelErrorMip0: Number(maxChannelErrorMip0.toFixed(4)),
        maxChannelErrorMip2: Number(maxChannelErrorMip2.toFixed(4)),
        layers: layerColorReport
      },
      part2RadiometryDiagnostics: {
        off: offMetrics,
        frameTailNextFrame: nextFrameMetrics,
        frameTailRingOn: ringOnMetrics,
        frameTailRingOffAgain: ringOffAgainMetrics,
        standaloneOneShot: oneShotMetrics
      },
      part3StandaloneToolBatch: {
        layerCount: 4,
        rawSubmits: toolRawSubmits,
        toolSubmitsDelta: toolFactsAfter.submitsByKind.tool - toolFactsBefore.submitsByKind.tool,
        maxChannelErrorMip0: Number(toolMaxErr.toFixed(4))
      },
      gpuErrors
    };
  } finally {
    GPUTexture.prototype.destroy = origTexDestroy;
    GPUBuffer.prototype.destroy = origBufDestroy;
    GPUCommandEncoder.prototype.copyBufferToBuffer = origCopyBufToBuf;
    GPUBuffer.prototype.mapAsync = origMapAsync;
  }
}
