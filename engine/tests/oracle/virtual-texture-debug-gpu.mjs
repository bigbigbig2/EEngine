import assert from "node:assert/strict";
import { VIRTUAL_TEXTURE_SAMPLE_WGSL, virtualTextureSampleWgsl } from "../../.test-dist/shaders/virtual_texture.js";
import { nativeSurfaceDebugWgsl } from "../../.test-dist/shaders/render_debug_view.js";
import { nativeSurfaceDescriptor } from "../../.test-dist/shaders/native_surface.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native_material.js";
import { VirtualTextureAtlasPreview } from "../../.test-dist/gpu/VirtualTextureAtlasPreview.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.002, `${message}: ${actual} != ${expected}`);

export async function runVirtualTextureDebugGpu(device) {
  const resources = [];
  const buffer = (size, usage) => { const value = device.createBuffer({ size, usage }); resources.push(value); return value; };
  const texture = (descriptor) => { const value = device.createTexture(descriptor); resources.push(value); return value; };
  const atlas = texture({ size: [2304, 2304], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const view = atlas.createView({ dimension: "2d-array" });
  const page = BufferlessPage([0, 255, 0, 255]);
  device.queue.writeTexture({ texture: atlas }, page, { bytesPerRow: 576 }, [144, 144]);
  device.queue.writeTexture({ texture: atlas, origin: [144, 0] }, BufferlessPage([0, 0, 255, 255]), { bytesPerRow: 576 }, [144, 144]);
  const table = texture({ size: [1024, 1], format: "rg32uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const tableView = table.createView({ dimension: "2d-array" });
  const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  const constants = buffer(112, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const mipData = new Float32Array(28);
  for (let mip = 0; mip < 4; mip++) mipData.set([512 >> mip, 512 >> mip, Math.ceil((512 >> mip) / 128), mip === 0 ? 0 : mip === 1 ? 16 : 20, 0, 0, 0], mip * 7);
  device.queue.writeBuffer(constants, 0, mipData);
  const settings = buffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const output = buffer(256, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const readback = buffer(256, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const shader = (diagnostic) => `
struct Settings { source_payload: vec4u, parameters: vec4f }
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<uniform> settings: Settings;
@group(0) @binding(2) var<storage, read_write> result: array<u32>;
@group(1) @binding(0) var page_table: texture_2d_array<u32>;
@group(1) @binding(1) var atlas: texture_2d_array<f32>;
@group(1) @binding(2) var filtering: sampler;
fn native_material_constant(base: u32, at: u32) -> f32 { return constants[base + at]; }
fn native_vt_record(page: u32, kind: u32) {
  result[4u + kind] += 1u;
  // Exact identities in addition to counts: catches losing the secondary mip
  // or reporting an ancestor as wanted during cold/return transitions.
  result[8u + kind * 8u + result[4u + kind] - 1u] = page;
}
${virtualTextureSampleWgsl(diagnostic)}
@compute @workgroup_size(1) fn main() {
  let delta = settings.parameters.x;
  let color = native_vt_sample(page_table, atlas, filtering, 0u, 0u, 4u, 2u, 0u, true, 1.0, vec2f(0.1, 0.2), vec2f(delta, 0.0), vec2f(0.0, delta));
  result[0] = bitcast<u32>(color.r); result[1] = bitcast<u32>(color.g); result[2] = bitcast<u32>(color.b);
  result[3] = bitcast<u32>(${diagnostic ? "native_vt_debug_value" : "-1.0"});
}`;
  const samplePipelines = [];
  for (const diagnostic of [false, true]) samplePipelines.push(await device.createComputePipelineAsync({ layout: "auto", compute: { module: device.createShaderModule({ code: shader(diagnostic) }), entryPoint: "main" } }));
  async function sample({ first, second, mode, selected = 0, delta = Math.SQRT2 / 512, diagnostic = true,
    missing = false, resident = false }) {
    const entries = new Uint32Array(2048);
    entries[0] = 0; entries[1] = 1 | (first << 24);
    entries[32] = second === 2 ? 0 : 1; entries[33] = 1 | (second << 24);
    entries[40] = 0; entries[41] = 1 | (2 << 24);
    if (missing) { entries[0] = 0xffffffff; entries[1] = 0; entries[32] = 0xffffffff; entries[33] = 0; }
    if (resident) { entries[0] = 1; entries[1] = 1; entries[32] = 0; entries[33] = 1 | (1 << 24); }
    device.queue.writeTexture({ texture: table }, entries, { bytesPerRow: 8192 }, [1024, 1]);
    const data = new ArrayBuffer(32), words = new Uint32Array(data), floats = new Float32Array(data);
    words[2] = mode; words[3] = selected; floats[4] = delta;
    device.queue.writeBuffer(settings, 0, data);
    const pipeline = samplePipelines[Number(diagnostic)];
    const encoder = device.createCommandEncoder(); encoder.clearBuffer(output);
    const pass = encoder.beginComputePass(); pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: constants } }, { binding: 1, resource: { buffer: settings } }, { binding: 2, resource: { buffer: output } }] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [{ binding: 0, resource: tableView }, { binding: 1, resource: view }, { binding: 2, resource: sampler }] }));
    pass.dispatchWorkgroups(1); pass.end(); encoder.copyBufferToBuffer(output, 0, readback, 0, 256);
    device.queue.submit([encoder.finish()]); await readback.mapAsync(GPUMapMode.READ);
    const bytes = readback.getMappedRange().slice(0), values = new Float32Array(bytes), counts = new Uint32Array(bytes);
    readback.unmap(); return { color: [...values.slice(0, 3)], value: values[3], counts: [...counts.slice(5, 7)],
      wanted: [...counts.slice(16, 16 + counts[5])], used: [...counts.slice(24, 24 + counts[6])] };
  }
  try {
    const regular = await sample({ first: 2, second: 1, mode: 3, diagnostic: false });
    const fallback = await sample({ first: 2, second: 1, mode: 3 });
    assert.deepEqual(fallback.color, regular.color); assert.deepEqual(fallback.counts, regular.counts);
    close(fallback.value, 2, "Worst participating fallback");
    close((await sample({ first: 2, second: 1, mode: 1 })).value, 0.5, "Requested lambda");
    close((await sample({ first: 2, second: 1, mode: 2 })).value, 1.5, "Weighted actual mip");
    close((await sample({ first: 0, second: 1, mode: 3 })).value, 0, "Fulfilled trilinear is not a miss");
    close((await sample({ first: 2, second: 2, mode: 2 })).value, 2, "Shared ancestor mip");
    close((await sample({ first: 2, second: 1, mode: 3, delta: 1 / 512 })).value, 2, "Integer lambda skips the second lookup");
    close((await sample({ first: 2, second: 1, mode: 3, selected: 999 })).value, -1, "Unselected source stays absent");
    const demandSequence = [];
    for (const state of ["cold", "resident", "departed", "returned"]) {
      const cold = state === "cold" || state === "returned";
      const result = await sample({ first: 2, second: 1, mode: 3, missing: cold, resident: !cold });
      assert.deepEqual(result.wanted, [0, 16], `${state}: both participating mip identities are wanted`);
      assert.deepEqual(result.used, cold ? [20, 20] : [0, 16], `${state}: used identities follow actual residency`);
      assert.ok(result.color.every(Number.isFinite));
      demandSequence.push({ state, wanted: result.wanted, used: result.used });
    }
    const graph = new AppearanceGraphBuilder();
    graph.output("baseColor", graph.constant([0.2, 0.4, 0.6])); graph.output("roughness", graph.constant(0.35)); graph.output("normalTS", graph.constant([0, 0, 1]));
    const lowered = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
    for (const unlit of [false, true]) {
      const program = { ...lowered, virtualTextures: true, source: VIRTUAL_TEXTURE_SAMPLE_WGSL + lowered.source };
      const descriptor = nativeSurfaceDescriptor(program, [], { compact: false, unlit, reactive: true, finalPixel: true, diagnostic: true, ambientOcclusion: "off", localLights: false });
      const module = device.createShaderModule({ code: descriptor.source });
      const info = await module.getCompilationInfo();
      assert.equal(info.messages.filter((message) => message.type === "error").length, 0, JSON.stringify(info.messages));
      await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: descriptor.groups.map((entries) => device.createBindGroupLayout({ entries })) }), compute: { module, entryPoint: "main" } });
    }
    const diagnostic = texture({ size: [6, 1], format: "rgba32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const colors = new Float32Array([1, 2, 3, 33, 65, 0].flatMap((alpha) => [0.2, 0.4, 0.6, alpha]));
    device.queue.writeTexture({ texture: diagnostic }, colors, { bytesPerRow: 96 }, [6, 1]);
    const depth = texture({ size: [6, 1], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const target = texture({ size: [6, 1], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const size = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST); device.queue.writeBuffer(size, 0, new Uint32Array([6, 1, 0, 0]));
    for (const mode of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      const module = device.createShaderModule({ code: nativeSurfaceDebugWgsl(mode) });
      const pipeline = await device.createRenderPipelineAsync({ layout: "auto", vertex: { module, entryPoint: "vs_main" }, fragment: { module, entryPoint: "fs_main", targets: [{ format: "rgba8unorm" }] }, primitive: { topology: "triangle-list" } });
      const encoder = device.createCommandEncoder();
      const clear = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0.5 } }); clear.end();
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: diagnostic.createView() }, { binding: 1, resource: depth.createView() }, { binding: 2, resource: { buffer: size } }] })); pass.draw(3); pass.end();
      encoder.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow: 256 }, [6, 1]); device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ); const pixels = new Uint8Array(readback.getMappedRange().slice(0)); readback.unmap();
      if (mode >= 6 && mode <= 8) assert.deepEqual([...pixels.slice(0, 4)], [51, 102, 153, 255]);
      if (mode === 3 || mode === 4) { assert.equal(pixels[4], 255); assert.equal(pixels[8], 255); assert.equal(pixels[13], 0); assert.equal(pixels[14], 255); }
      if (mode === 4) { assert.equal(pixels[3], 0); assert.equal(pixels[23], 0); assert.ok(pixels[7] > 0); }
      if (mode === 9) { assert.equal(pixels[3], 0); assert.ok(pixels[19] > 0); }
    }
    const accounting = new ResourceAccounting();
    const preview = new VirtualTextureAtlasPreview(device, accounting);
    const graphics = new GraphicsContext(device);
    const input = { source: 0, layer: 0, texture: atlas, view, kind: 0, occupied: [0] };
    const abort = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    let encoded = false;
    for (let attempt = 0; attempt < 1000 && !(encoded = preview.encode(abort, input, 1)); attempt++) { assert.equal(preview.error, null); await tick(); }
    assert.ok(encoded); abort.abort(new Error("Intentional preview abort"));
    assert.equal(preview.image, null);
    const retry = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(preview.encode(retry, input, 2), true); retry.finish(); await retry.gpuDone;
    for (let attempt = 0; attempt < 1000 && !preview.image; attempt++) { assert.equal(preview.error, null); await tick(); }
    assert.ok(preview.image); assert.equal(preview.image.frame, 2);
    assert.deepEqual([...preview.image.rgba.slice((2 * 384 + 2) * 4, (2 * 384 + 2) * 4 + 4)], [0, 255, 0, 255]);
    assert.deepEqual([...preview.image.rgba.slice((2 * 384 + 25) * 4, (2 * 384 + 25) * 4 + 4)], [6, 6, 6, 255]);
    const retire = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(preview.encode(retire, input, 3), true); preview.destroy();
    assert.ok(accounting.snapshot().totalBytes > 0); retire.finish(); await retire.gpuDone; await tick();
    assert.equal(accounting.snapshot().totalBytes, 0); assert.equal(preview.image, null);
    return { samplingCases: 8, demandSequence, diagnosticViews: 9, surfaceProfiles: 2, originalSamplesAndFeedbackPreserved: true, previewAbortRetryAndRetirement: true };
  } finally { await device.queue.onSubmittedWorkDone(); for (const resource of resources) resource.destroy(); }
}

function BufferlessPage(color) {
  const pixels = new Uint8Array(144 * 144 * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set(color, offset);
  return pixels;
}

export async function runVirtualTextureTerrainDebugGpu(harnessDevice) {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  assert.ok(adapter);
  const device = await adapter.requestDevice({ requiredFeatures: [...harnessDevice.features], requiredLimits: { maxStorageBuffersPerShaderStage: 16 } });
  const gpuErrors = [];
  device.addEventListener("uncapturederror", (event) => gpuErrors.push(event.error.message));
  for (const kind of ["validation", "out-of-memory", "internal"]) device.pushErrorScope(kind);
  const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");
  const { Scene } = await import("../../.test-dist/scene/Scene.js");
  const { PerspectiveCamera } = await import("../../.test-dist/camera/PerspectiveCamera.js");
  const { loadAssetRelease } = await import("../../.test-dist/loaders/loadAssetRelease.js");
  const { evaluationImageKernels } = await import("./texture-fixture.mjs");
  const { decodeFloat16 } = await import("../../.test-dist/core/Float16.js");
  const width = 512, height = 320;
  const canvas = new OffscreenCanvas(width, height);
  const renderer = new Renderer({ autoExposure: false, fixedExposure: 3.2, imageTextureKernels: await evaluationImageKernels(), enableVsm: true, enablePhysicalEnvironment: true, ambientOcclusion: { enabled: false }, requiredLimits: { maxStorageBuffersPerShaderStage: 16 } });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  camera.aspect = width / height; camera.fovDegrees = 60; camera.far = 500;
  camera.position.set(12, 11, 15); camera.lookAt({ x: 0, y: 1, z: -2 }); camera.update();
  const elevation = 42 * Math.PI / 180, azimuth = 125 * Math.PI / 180;
  scene.physical_environment.setSun([Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)], [2.08, 2.96, 3.2]);
  scene.physical_environment.setSkyLuminanceScale(2.5);
  scene.physical_environment.setLightingDiagnostic("all", true);
  let source;
  let capture = false;
  const attached = [];
  const readback = device.createBuffer({ size: width * height * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    await renderer.initialize({ device, adapter, context: canvas.getContext("webgpu") });
    renderer.resize(width, height); renderer.setResolutionScale(1);
    renderer.shadowVisibilityEnabled = false; renderer.bloom_enabled = false;
    renderer.physical_clear_sky_ibl_updates_enabled = false; renderer.temporal_jitter_enabled = false;
    source = await loadAssetRelease(new URL("/.local/assets/virtual-texture-terrain/release.json", location.href).href);
    for await (const cell of source.cells()) { await source.activateCell(cell, scene); attached.push(cell.key); }
    await renderer.prepare(scene);
    const surface = renderer._defaultViewState.surface;
    let frame;
    const prepare = surface.prepareFrameNow.bind(surface), encode = surface.encode.bind(surface);
    surface.prepareFrameNow = (input, ...rest) => { frame = input; return prepare(input, ...rest); };
    surface.encode = (encoder) => { encode(encoder); if (capture) encoder.copyTextureToBuffer({ texture: frame.output }, { buffer: readback, bytesPerRow: width * 8 }, [width, height]); };
    const draw = async () => {
      const start = renderer.frame_count, deadline = performance.now() + 60000;
      while (renderer.frame_count === start && performance.now() < deadline) { renderer.render(scene, camera); await tick(); }
      assert.ok(renderer.frame_count > start, `Deferred terrain frame: ${renderer._lastFrameDeferral}`);
      await device.queue.onSubmittedWorkDone();
    };
    const modes = ["none", "vt-wanted-mip", "vt-actual-mip", "vt-fallback", "vt-fallback-overlay", "vt-pages", "base-color", "shading-normal", "roughness", "none"];
    const results = [];
    for (const mode of modes) {
      renderer.render_debug_view = mode;
      const owner = renderer.graphics.texture_residency.virtualTextures;
      const selected = owner.debugSnapshot().selected;
      assert.ok(selected);
      owner.setDebugSelection(selected.base, mode === "vt-pages");
      renderer.invalidateTemporalHistory(); capture = true;
      await draw();
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Uint16Array(readback.getMappedRange().slice(0)); readback.unmap();
      let finite = 0, positive = 0, selectedPixels = 0;
      for (let pixel = 0; pixel < width * height; pixel++) {
        const red = decodeFloat16(pixels[pixel * 4]), alpha = decodeFloat16(pixels[pixel * 4 + 3]);
        if (Number.isFinite(red) && Number.isFinite(alpha)) finite++;
        if (red > 0) positive++;
        if (alpha > 0 && mode !== "none") selectedPixels++;
      }
      assert.equal(finite, width * height); assert.ok(positive > 100, `${mode} has no material shading`);
      if (mode.startsWith("vt-")) assert.ok(selectedPixels > 100, `${mode} has no native VT diagnostic samples`);
      results.push({ mode, positive, selectedPixels, frame: renderer.frame_count });
    }
    renderer.render_debug_view = "none";
    capture = false;
    const owner = renderer.graphics.texture_residency.virtualTextures;
    const demandObservations = [];
    const observeDemand = owner.feedback.observe.bind(owner.feedback);
    owner.feedback.observe = (value) => {
      observeDemand(value);
      demandObservations.push({ frame: value.frame, wanted: [...value.wanted], used: [...value.used] });
      if (demandObservations.length > 16) demandObservations.shift();
    };
    const settleDemand = async (label) => {
      const started = performance.now();
      const firstFrame = renderer.frame_count;
      const deadline = started + 45000;
      let stable = 0, signature = "";
      while (performance.now() < deadline) {
        // Feedback rotates through four pixel phases. Compare the same phase
        // after complete cycles, rather than requiring adjacent phases equal.
        for (let phase = 0; phase < 4; phase++) { await draw(); }
        const evidence = owner.evidence();
        const next = JSON.stringify([evidence.demand, evidence.resident, evidence.uploadBytes]);
        stable = next === signature && evidence.complete && evidence.demand.wanted > 0 ? stable + 1 : 0;
        signature = next;
        if (stable >= 3 && renderer.frame_count - firstFrame >= 16) {
          assert.equal(evidence.error, null);
          const cycle = demandObservations.filter((value) => value.frame > firstFrame).slice(-4);
          assert.equal(cycle.length, 4, "A settled view must have a complete submitted feedback cycle");
          const wanted = [...new Set(cycle.flatMap((value) => value.wanted))].sort((a, b) => a - b);
          const used = [...new Set(cycle.flatMap((value) => value.used))].sort((a, b) => a - b);
          return { label, frames: renderer.frame_count - firstFrame, elapsedMs: performance.now() - started,
            demand: evidence.demand, wanted, used, feedback: evidence.feedback, resident: evidence.resident };
        }
      }
      assert.fail(`${label}: VT demand did not settle: ${JSON.stringify(owner.evidence())}`);
    };
    const cameraReturn = [await settleDemand("warm-origin")];
    camera.position.set(-12, 8, -15); camera.lookAt({ x: 0, y: 1, z: 2 }); camera.update();
    cameraReturn.push(await settleDemand("opposite-view"));
    camera.position.set(12, 11, 15); camera.lookAt({ x: 0, y: 1, z: -2 }); camera.update();
    cameraReturn.push(await settleDemand("returned-origin"));
    assert.deepEqual(cameraReturn[2].demand, cameraReturn[0].demand,
      "Returned fixed view restores both mip demand summaries without changing feedback frequency");
    assert.deepEqual(cameraReturn[2].wanted, cameraReturn[0].wanted,
      "Returned view restores the exact complete wanted page identity set");
    assert.deepEqual(cameraReturn[2].used, cameraReturn[0].used,
      "Returned view restores the exact complete used page identity set");
    assert.equal(source.product.sourceTriangles, 131074);
    assert.equal(source.product.placements, 2);
    return { sourceTriangles: source.product.sourceTriangles, instances: source.product.placements, fullCookedTerrain: true, width, height, modes: results, cameraReturn };
  } finally {
    capture = false;
    if (source) { for (const key of attached) source.deactivateCell(key); await renderer.releaseScene(scene); await source.close(); }
    renderer.destroy(); readback.destroy();
    for (let scope = 0; scope < 3; scope++) { const error = await device.popErrorScope(); if (error) gpuErrors.push(error.message); }
    device.destroy();
    assert.deepEqual(gpuErrors, []);
  }
}
