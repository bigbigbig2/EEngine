import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";

import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { resolveTextureView } from "../../.test-dist/render/RenderTargetViews.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { AMBIENT_OCCLUSION_DEFAULT_SETTINGS as defaults } from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const bytes = (samples) => samples.filter((_, i) => i % 4 === 0).map((v) => Math.round(v * 255));
const maxDifference = (a, b) => a.reduce((maximum, value, i) => Math.max(maximum, Math.abs(value - b[i])), 0);

/** Small production scene; observers only read real products in the ordinary
 * frame encoder. They do not substitute shaders, AO output or renderer control. */
export async function runAoFunctionalityGpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance",
    featureLevel: "core"
  });
  check(adapter, "AO requires a hardware adapter");
  const features = [
    "core-features-and-limits",
    "indirect-first-instance",
    "texture-formats-tier1",
    "texture-compression-bc"
  ];
  for (const optional of ["primitive-index", "subgroups", "timestamp-query"]) {
    if (adapter.features.has(optional)) features.push(optional);
  }
  let device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  let renderer = new Renderer({ autoExposure: false, fixedExposure: 1, enablePhysicalEnvironment: false });
  const context = new OffscreenCanvas(192, 128).getContext("webgpu");
  const errors = [];
  const reports = [];
  let observations = true;
  let scalar = null,
    debug = null,
    raw = null,
    actualFrame = null,
    colorReset = null,
    seedPreviousValid = null;
  let upscaleReset = null;
  let abortNext = false;
  const buffers = new Map();
  let observerPipeline;
  let scalarPipeline;
  let directionalPipeline;
  const createObservers = () => {
    const shader = (isScalar, directional = false) => /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<${isScalar && directional ? "u32" : "f32"}>;
${isScalar ? `@group(0) @binding(1) var depth: texture_depth_2d; @group(0) @binding(2) var raw: texture_2d<${directional ? "u32" : "f32"}>;` : ""}
${isScalar ? "@group(0) @binding(4) var<uniform> ao_constants: array<vec4f, 6>;" : ""}
@group(0) @binding(${isScalar ? 3 : 1}) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(source);
  if (any(id.xy >= size)) { return; }
  let p = vec2i(id.xy);
  output[id.y * size.x + id.x] = ${
    isScalar
      ? `vec4f(${directional ? "f32(textureLoad(source, p, 0).r >> 24u) / 255.0" : "textureLoad(source, p, 0).r"}, textureLoad(depth, p, 0), ${directional ? "f32(textureLoad(raw, vec2i(min(id.xy / select(2u, 1u, textureDimensions(raw).x == size.x), textureDimensions(raw) - 1u)), 0).r >> 24u) / 255.0" : "textureLoad(raw, vec2i(min(id.xy / 2u, textureDimensions(raw) - 1u)), 0).r"}, ao_constants[3].w)`
      : "textureLoad(source, p, 0)"
  };
}`;
    observerPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: shader(false) }), entryPoint: "main" }
    });
    directionalPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: shader(true, true) }), entryPoint: "main" }
    });
    scalarPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: shader(true) }), entryPoint: "main" }
    });
  };
  const observe = (graph, name, product, depth, rawAo, constants) => {
    const pass = graph.add(`AO oracle/${name}`, {}, (_data, resources, execution) => {
      if (!observations) return;
      const texture = resources.get(product);
      const pipeline =
        depth === undefined
          ? observerPipeline
          : texture.format === "r32uint"
            ? directionalPipeline
            : scalarPipeline;
      const size = texture.width * texture.height * 16;
      let pair = buffers.get(name);
      if (!pair || pair.size !== size) {
        pair?.gpu.destroy();
        pair?.cpu.destroy();
        pair = {
          size,
          gpu: device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }),
          cpu: device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        };
        buffers.set(name, pair);
      }
      const entries = [{ binding: 0, resource: resolveTextureView(texture) }];
      if (depth !== undefined)
        entries.push(
          { binding: 1, resource: resolveTextureView(resources.get(depth)) },
          { binding: 2, resource: resolveTextureView(resources.get(rawAo)) }
        );
      entries.push({ binding: depth === undefined ? 1 : 3, resource: { buffer: pair.gpu } });
      if (constants !== undefined)
        entries.push({ binding: 4, resource: { buffer: resources.get(constants) } });
      const command = execution.encoder;
      const encode = command.beginComputePass({ label: `AO oracle/${name}` });
      encode.setPipeline(pipeline);
      encode.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
      encode.dispatchWorkgroups(Math.ceil(texture.width / 8), Math.ceil(texture.height / 8));
      encode.end();
      command.copyBufferToBuffer(pair.gpu, 0, pair.cpu, 0, size);
    });
    pass.read(product);
    if (depth !== undefined) {
      pass.read(depth);
      pass.read(rawAo);
      pass.read(constants);
    }
    pass.make_side_effect();
  };
  const instrument = () => {
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    createObservers();
    const denoise = renderer._xeGtaoFilter.addToGraph.bind(renderer._xeGtaoFilter);
    renderer._xeGtaoFilter.addToGraph = (graph, input) => {
      const result = denoise(graph, input);
      observe(
        graph,
        "scalar",
        result.texture,
        input.prepared.depth,
        input.main.rawAo,
        input.prepared.constants
      );
      return result;
    };
    const debugPass = renderer._renderDebugViewPass.addToGraph.bind(renderer._renderDebugViewPass);
    renderer._renderDebugViewPass.addToGraph = (graph, ...args) => {
      const result = debugPass(graph, ...args);
      observe(graph, "debug", result);
      return result;
    };
    const surface = renderer._defaultViewState.surface.prepareFrameNow.bind(
      renderer._defaultViewState.surface
    );
    renderer._defaultViewState.surface.prepareFrameNow = (input, ...rest) => {
      actualFrame = input;
      return surface(input, ...rest);
    };
    const encode = renderer._defaultViewState.surface.encode.bind(renderer._defaultViewState.surface);
    renderer._defaultViewState.surface.encode = (...args) => {
      if (abortNext) {
        abortNext = false;
        throw new Error("AO injected abort");
      }
      return encode(...args);
    };
    const upscale = renderer._defaultViewState.fsr3.prepareFrame.bind(renderer._defaultViewState.fsr3);
    renderer._defaultViewState.fsr3.prepareFrame = (command, input) => {
      upscaleReset = input.reset;
      colorReset = input.reset;
      seedPreviousValid = renderer._defaultViewState.seed.frame.previousValid;
      return upscale(command, input);
    };
  };
  const read = async (name) => {
    const pair = buffers.get(name);
    check(pair, `Missing ${name} GPU observation`);
    await pair.cpu.mapAsync(GPUMapMode.READ);
    const result = Float32Array.from(new Float32Array(pair.cpu.getMappedRange()));
    pair.cpu.unmap();
    return result;
  };
  const graph = () => renderer._lastFrameGraph.compiled.dump();
  const liveAo = () =>
    graph().passes.filter(
      (pass) => !pass.culled && pass.name.startsWith("XeGTAO/") && !pass.name.includes("update preparation")
    );
  const scene = new Scene();
  const geometry = new BoxGeometry();
  const material = new StandardMaterial();
  material.roughness_factor = 1;
  const transforms = [
    [6, 0.2, 6, 0, -0.6, 0],
    [1, 1, 1, 0, 0, 0],
    [6, 3, 0.2, 0, 0.8, -1.5]
  ];
  const meshes = transforms.map(([x, y, z, px, py, pz]) =>
    Mesh.from(geometry, material, [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, px, py, pz, 1])
  );
  for (const mesh of meshes) scene.add(mesh);
  const image = new TextureImage();
  image.width = image.height = 7;
  image.depth = 1;
  image.data_type = "float32";
  image.color_space = 2;
  image.source = new Float32Array(7 * 7 * 4).fill(0.4).buffer;
  scene.lights.environment = Texture.from(image);
  scene.physical_environment.setSource("authored");
  const camera = new PerspectiveCamera();
  const placeCamera = (units = 1, offset = 0) => {
    camera.aspect = renderer.aspect_ratio;
    camera.near = 0.1 * units;
    camera.far = 100 * units;
    camera.position.set((2 + offset) * units, 2 * units, 5 * units);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
  };
  let currentScene = scene;
  const tick = async () => {
    const start = renderer.frame_count;
    const deadline = performance.now() + 60_000;
    while (renderer.frame_count === start && performance.now() < deadline) {
      renderer.render(currentScene, camera);
      await device.queue.onSubmittedWorkDone();
      if (renderer.frame_count === start) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    check(renderer.frame_count === start + 1, `AO frame deferred: ${renderer._lastFrameDeferral}`);
    check(errors.length === 0, errors.join("\n"));
  };
  const snapshot = async (sameSample = false) => {
    if (sameSample && !["directional", "reference"].includes(renderer.ambientOcclusionSettings.mode)) {
      while (renderer._defaultViewState.frameCount % 64 !== 0) {
        await tick();
      }
      renderer._defaultViewState.ao.invalidate();
    }
    await tick();
    scalar = await read("scalar");
    const directional = ["directional", "reference"].includes(renderer.ambientOcclusionSettings.mode);
    check(
      scalar[3] === (directional ? 0 : (renderer._defaultViewState.frameCount - 1) % 64),
      "AO phase must follow its actual history consumer"
    );
    debug = await read("debug");
    for (let p = 0; p < scalar.length; p += 4) {
      const expected = scalar[p + 1] > 0 ? scalar[p] : 1;
      for (let c = 0; c < 3; c++) {
        check(
          Math.abs(debug[p + c] - expected) <= 1 / 255,
          "AO debug is not the final scalar/neutral background"
        );
      }
    }
    return bytes(scalar);
  };
  const hdr = async () => {
    const texture = actualFrame.output;
    const row = Math.ceil((texture.width * 8) / 256) * 256;
    const buffer = device.createBuffer({
      size: row * texture.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const command = device.createCommandEncoder();
    command.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [texture.width, texture.height]);
    // Readback after a completed production frame; this submit contains no render work/control.
    device.queue.submit([command.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const packed = new Uint16Array(buffer.getMappedRange());
    const result = [];
    for (let y = 0; y < texture.height; y++)
      for (let x = 0; x < texture.width; x++) {
        for (let c = 0; c < 3; c++) result.push(decodeFloat16(packed[(y * row) / 2 + x * 4 + c]));
      }
    buffer.unmap();
    buffer.destroy();
    check(result.every(Number.isFinite), "Nonfinite AO Surface HDR");
    return result;
  };
  try {
    await renderer.initialize({ adapter, device, context });
    renderer.pixel_ratio = 1;
    renderer.resize(192, 128);
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.render_debug_view = RenderDebugView.AmbientOcclusion;

    await renderer.prepare(scene);
    placeCamera();
    instrument();
    const owners = [renderer._xeGtaoMain, renderer._xeGtaoFilter, renderer._xeGtaoPreparation];
    const lut = renderer._xeGtaoMain.hilbertLut;
    const full = await snapshot(true);
    const fullHdr = await hdr();
    const intermediateViews = [
      RenderDebugView.AoRaw,
      RenderDebugView.AoSpatial,
      RenderDebugView.AoTemporal,
      RenderDebugView.AoEdges,
      RenderDebugView.AoNormal,
      RenderDebugView.AoViewDepth,
      RenderDebugView.AoDepthMip1,
      RenderDebugView.AoDepthMip2,
      RenderDebugView.AoDepthMip3,
      RenderDebugView.AoDepthMip4
    ];
    for (const view of intermediateViews) {
      renderer.render_debug_view = view;
      await tick();
      check((await read("debug")).every(Number.isFinite), `finite ${view}`);
    }
    renderer.render_debug_view = RenderDebugView.AmbientOcclusion;
    await snapshot();
    check(Math.min(...full) < 240, "Scene has no meaningful AO contact");
    const baseGraph = renderer._lastFrameGraph.compiled;
    await snapshot();
    check(colorReset === false && seedPreviousValid, "Warm frame did not retain histories");
    const exposureGeneration = renderer._defaultViewState.radiometry.generationValue;
    renderer.setAmbientOcclusionSettings({ strength: 0.5 });
    const half = await snapshot(true);
    const halfHdr = await hdr();
    check(renderer._lastFrameGraph.compiled === baseGraph, "Numeric AO edit rebuilt the graph");
    check(seedPreviousValid, "AO edit reset identity");
    check(
      renderer._defaultViewState.radiometry.generationValue === exposureGeneration,
      "AO edit reset exposure"
    );
    const strengthError = maxDifference(
      half,
      full.map((v) => Math.floor(255 - 0.5 * (255 - v) + 0.5))
    );
    check(strengthError <= 1, `Independent R8 strength formula differs by ${strengthError} bytes`);
    check(
      halfHdr.some((v, i) => v > fullHdr[i] + 1e-4),
      `Native diffuse IBL did not consume AO strength: ${JSON.stringify({
        fullRange: [Math.min(...fullHdr), Math.max(...fullHdr)],
        halfRange: [Math.min(...halfHdr), Math.max(...halfHdr)],
        maximumDifference: maxDifference(fullHdr, halfHdr),
        programs: actualFrame.publication.bins.map((bin) => ({
          program: bin.programIndex,
          bootstrap: actualFrame.publication.descriptor(bin.programIndex).bootstrap,
          unlit: actualFrame.publication.descriptor(bin.programIndex).unlit
        }))
      })}`
    );
    check(
      halfHdr.every((v, i) => v >= fullHdr[i] - 0.002),
      "AO strength unexpectedly darkened Native HDR"
    );
    await snapshot();
    check(colorReset === false, "AO color reset repeated after successful commit");
    renderer.setAmbientOcclusionSettings({ strength: 0 });
    await tick();
    check(liveAo().length === 0, "Zero strength retained AO work");
    const neutral = await read("debug");
    check(
      neutral.every((v) => v === 1),
      "Disabled AO debug is not neutral white"
    );
    await tick();
    const offGraph = renderer._lastFrameGraph.compiled;
    renderer.setAmbientOcclusionSettings({ radiusMeters: 2, mode: "reference" });
    await tick();
    check(
      colorReset === false && renderer._lastFrameGraph.compiled === offGraph,
      "Inactive settings invalidated color or graph"
    );
    renderer.setAmbientOcclusionSettings(defaults);
    const restored = await snapshot(true);
    check(maxDifference(full, restored) === 0, "Default restoration changed the deterministic scalar");
    renderer.setAmbientOcclusionSettings({ radiusMeters: 2 });
    const larger = await snapshot(true);
    check(maxDifference(full, larger) > 1, "Radius did not reach cached preparation constants");
    renderer.setAmbientOcclusionSettings({ radiusMeters: 1, metersPerWorldUnit: 0.5 });
    const sameRadius = await snapshot(true);
    check(
      maxDifference(larger, sameRadius) === 0 && colorReset === false,
      "Equivalent physical radius reset or changed output"
    );
    renderer.setAmbientOcclusionSettings(defaults);
    for (const [index, mesh] of meshes.entries()) {
      const [x, y, z, px, py, pz] = transforms[index].map((value) => value * 16);
      mesh.setLocalMatrix([x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, px, py, pz, 1]);
      mesh.updateMatrices();
    }
    renderer.setAmbientOcclusionSettings({ metersPerWorldUnit: 1 / 16 });
    placeCamera(16);
    renderer.invalidateTemporalHistory();
    const scaledScene = await snapshot(true);
    const unitError = maxDifference(full, scaledScene);
    check(unitError <= 1, `Same physical scene in 16x world units differs by ${unitError} R8 bytes`);
    for (const [index, mesh] of meshes.entries()) {
      const [x, y, z, px, py, pz] = transforms[index];
      mesh.setLocalMatrix([x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, px, py, pz, 1]);
      mesh.updateMatrices();
    }
    placeCamera();
    renderer.invalidateTemporalHistory();
    for (const mode of ["performance", "fast", "directional", "reference"]) {
      renderer.setAmbientOcclusionSettings({ ...defaults, mode });
      const filtered = await snapshot(true);
      check(Math.min(...filtered) < 250 && Math.max(...filtered) <= 255, `real AO ${mode}`);
      const expected = mode === "performance" ? 0 : mode === "reference" ? 3 : 1;
      check(
        liveAo().filter((pass) => pass.name.startsWith("XeGTAO/Filter")).length === expected,
        `fixed filter count ${mode}`
      );
      const fact = renderer._lastFrameGraph.program.facts.find(
        (fact) => fact.product === "indirect-visibility"
      );
      check(
        fact.format === (mode === "performance" || mode === "fast" ? "r8unorm" : "r32uint"),
        `typed final ${mode}`
      );
      renderer.setAmbientOcclusionSettings({ strength: 0.5 });
      const mixed = await snapshot(true);
      check(
        maxDifference(
          mixed,
          filtered.map((v) => Math.floor(255 - 0.5 * (255 - v) + 0.5))
        ) <= 1,
        `strength once ${mode}`
      );
    }
    check(
      owners[0] === renderer._xeGtaoMain &&
        owners[1] === renderer._xeGtaoFilter &&
        owners[2] === renderer._xeGtaoPreparation &&
        lut === renderer._xeGtaoMain.hilbertLut,
      "manual mode changes retain device owners/LUT"
    );
    renderer.setAmbientOcclusionSettings(defaults);
    await snapshot();
    const committed = renderer._defaultViewState.aoKey;
    const aoRoleBeforeAbort = renderer._defaultViewState.ao.evidence().readIndex;
    renderer.setAmbientOcclusionSettings({ strength: 0.375, finalValuePower: 1.7 });
    const runtime = renderer.graphics.render_world.runtime(scene);
    const canPrepare = runtime.nativeMaterials.canPrepareFrame;
    runtime.nativeMaterials.canPrepareFrame = () => false;
    const deferredFrame = renderer.frame_count;
    try {
      renderer.render(scene, camera);
    } finally {
      runtime.nativeMaterials.canPrepareFrame = canPrepare;
    }
    check(
      renderer.frame_count === deferredFrame && renderer._defaultViewState.aoKey === committed,
      "Deferred publication committed desired AO content"
    );
    abortNext = true;
    let aborted = false;
    try {
      await tick();
    } catch (error) {
      check(error.message.includes("AO injected abort"), error.message);
      aborted = true;
    }
    check(aborted && renderer._defaultViewState.aoKey === committed, "Abort committed desired AO content");
    check(
      renderer._defaultViewState.ao.evidence().readIndex === aoRoleBeforeAbort,
      "AO aborted frame published history role"
    );
    await snapshot();
    check(
      colorReset === true && renderer._defaultViewState.aoKey !== committed,
      "Retry dropped pending AO reset"
    );
    await snapshot();
    check(colorReset === false, "Retry never committed AO content");
    renderer.setAmbientOcclusionSettings({ strength: 1 });
    const curved = await snapshot();
    check(maxDifference(full, curved) > 1, "Final power did not reach Main constants");
    placeCamera(1, 0.05);
    await snapshot();
    check(colorReset === false && seedPreviousValid, "Ordinary motion lost AO/Temporal continuity");
    renderer.resize(193, 129);
    placeCamera();
    await snapshot();
    renderer.setResolutionScale(0.73);
    await tick();
    check(renderer._lastFrameGraph.program.stages.includes("fsr3"), "AO upscale consumer did not execute");
    await tick();
    check(upscaleReset === false, "Warm upscale did not retain color");
    renderer.setAmbientOcclusionSettings({ strength: 0.5 });
    await tick();
    check(upscaleReset === true && seedPreviousValid, "AO edit did not reset upscale color alone");
    await tick();
    check(upscaleReset === false, "Upscale AO reset repeated after commit");
    renderer.setResolutionScale(1);
    await snapshot();
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await tick();
    check(liveAo().length === 0, "Disabled AO retained production work");
    renderer.setAmbientOcclusionSettings({ enabled: true });
    await snapshot();
    renderer.setAmbientOcclusionSettings(defaults);
    renderer.render_debug_view = RenderDebugView.None;
    await tick();
    let phase = (await read("scalar"))[3];
    check(
      phase === (renderer._defaultViewState.frameCount - 1) % 64,
      "Scalar AO must keep its spatial phase under Native reconstruction"
    );
    const phaseBeforeAbort = renderer.frame_count;
    abortNext = true;
    try {
      await tick();
      throw new Error("Expected AO phase abort");
    } catch (error) {
      check(error.message.includes("AO injected abort"), error.message);
    }
    check(renderer.frame_count === phaseBeforeAbort, "Aborted temporal AO advanced submitted frame phase");
    await tick();
    check((await read("scalar"))[3] === phaseBeforeAbort % 64, "AO retry skipped the source noise phase");
    renderer.fsr3_enabled = false;
    await tick();
    check(
      (await read("scalar"))[3] === (renderer._defaultViewState.frameCount - 1) % 64,
      "Bypass rotated AO without an accumulation consumer"
    );
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(0.73);
    await tick();
    check(
      (await read("scalar"))[3] === (renderer._defaultViewState.frameCount - 1) % 64,
      "Upscale consumer lost the source noise phase"
    );
    renderer.setResolutionScale(1);
    renderer.setAmbientOcclusionSettings(defaults);
    renderer.render_debug_view = RenderDebugView.AmbientOcclusion;
    await snapshot();
    observations = false;
    // Real dynamic occluder: move a rigid box away without clearing history.
    // At the same submitted sample phase, compare warm reprojection with an
    // independently cold AO history to detect residual shadows.
    renderer.setAmbientOcclusionSettings(defaults);
    for (let warm = 0; warm < 96; warm++) {
      await tick();
    }
    const moving = meshes[1];
    moving.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2.5, 0, 0, 1]);
    moving.updateMatrices();
    for (let warm = 0; warm < 96; warm++) {
      await tick();
    }
    const dynamicWarm = bytes(await read("scalar"));
    const warmPhase = (renderer._defaultViewState.frameCount - 1) % 64;
    while (renderer._defaultViewState.frameCount % 64 !== warmPhase) {
      await tick();
    }
    renderer._defaultViewState.ao.invalidate();
    await tick();
    const dynamicCold = bytes(await read("scalar"));
    const dynamicMeanError =
      dynamicWarm.reduce((sum, value, i) => sum + Math.abs(value - dynamicCold[i]), 0) / dynamicWarm.length;
    check(dynamicMeanError < 8, `Moved occluder left a persistent AO shadow: ${dynamicMeanError}`);
    moving.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    moving.updateMatrices();
    renderer.invalidateTemporalHistory();
    renderer.resize(1920, 1080);
    placeCamera();
    const start = performance.now();
    await tick();
    const costMs = performance.now() - start;
    const costPasses = liveAo().map((pass) => pass.name);
    check(costPasses.length === 6, `Default AO dispatch count is ${costPasses.length}`);
    check(!costPasses.some((name) => name.includes("pack")), "Unused packed consumer survived");
    const costGraph = renderer._lastFrameGraph.compiled.graph;
    const liveWrites = new Set(
      graph()
        .passes.filter((pass) => !pass.culled && pass.name.startsWith("XeGTAO/"))
        .flatMap((pass) => pass.writes)
    );
    let logicalBytes = 0;
    const physicalTextures = new Set();
    for (const id of liveWrites) {
      const descriptor = costGraph.getDescriptor(id);
      if (descriptor?.kind === "transient_texture") {
        const physical = costGraph.getResourceNode(id).resource_id;
        if (physicalTextures.has(physical)) continue;
        physicalTextures.add(physical);
        for (let mip = 0; mip < (descriptor.mipLevelCount ?? 1); mip++) {
          logicalBytes +=
            Math.max(1, descriptor.width >> mip) *
            Math.max(1, descriptor.height >> mip) *
            (descriptor.format === "r8unorm"
              ? 1
              : descriptor.format === "r16float"
                ? 2
                : descriptor.format === "rgba32uint"
                  ? 16
                  : 4);
        }
      }
    }
    check(
      physicalTextures.size === 5,
      "V3 fast uses one depth chain, guide, raw, filter and full scalar output"
    );
    const expectedBytes = 1920 * 1080 + (16 + 2 + 2) * 960 * 540 + (4 * 1920 * 1088 * 341) / 256;
    check(logicalBytes === expectedBytes, `AO V3 logical bytes ${logicalBytes} vs ${expectedBytes}`);
    const aoHistoryBytes = renderer._defaultViewState.ao.evidence().allocatedBytes;
    check(
      aoHistoryBytes === 960 * 540 * 80 + 144,
      "AO history capacity must include both roles and camera ABI"
    );
    const memory = renderer.memoryEvidence();
    const accounting = renderer.graphics.resource_accounting.snapshot();
    check(
      accounting.peakBytes >= accounting.totalBytes &&
        Number.isSafeInteger(memory.transientPoolBytes) &&
        memory.transientPoolBytes >= 0,
      "Invalid shared allocator/retirement accounting"
    );
    renderer.resize(192, 128);
    placeCamera();
    observations = true;
    renderer.setAmbientOcclusionSettings({
      strength: 0.625,
      finalValuePower: 1.8,
      mode: "directional"
    });
    const wanted = renderer.ambientOcclusionSettings;
    device.destroy();
    await device.lost;
    const replacementAdapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
    if (!replacementAdapter) throw new Error("Missing replacement adapter");
    const replacementDevice = await replacementAdapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
    });
    renderer = await renderer.recoverAfterDeviceLoss({
      adapter: replacementAdapter,
      device: replacementDevice
    });
    device = renderer.device;
    check(
      JSON.stringify(renderer.ambientOcclusionSettings) === JSON.stringify(wanted),
      "Device recovery lost runtime AO settings"
    );
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.render_debug_view = RenderDebugView.AmbientOcclusion;
    for (const pair of buffers.values()) {
      pair.gpu.destroy();
      pair.cpu.destroy();
    }
    buffers.clear();
    instrument();
    await snapshot();
    renderer.setAmbientOcclusionSettings({ mode: "fast" });
    await snapshot();
    check(
      renderer.temporalHistoryEvidence().ao.valid &&
        renderer.temporalHistoryEvidence().ao.allocatedBytes === 96 * 64 * 80 + 144,
      "Recovered device failed to create and publish fresh scalar AO history"
    );
    observations = false;
    const secondaryTarget = device.createTexture({
      size: [192, 128],
      format: renderer._format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    const secondary = renderer.createView({ scene, camera, target: secondaryTarget });
    const submitView = async (view) => {
      const start = renderer.frame_count;
      const deadline = performance.now() + 60_000;
      while (renderer.frame_count === start && performance.now() < deadline) {
        renderer.render(view);
        await device.queue.onSubmittedWorkDone();
        if (renderer.frame_count === start) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      check(renderer.frame_count === start + 1, "Secondary AO View did not submit");
    };
    await submitView(secondary);
    const secondaryState = renderer.viewStates.get(secondary);
    check(
      secondaryState.ao !== renderer._defaultViewState.ao && secondaryState.ao.evidence().valid,
      "AO Views must publish independent history owners"
    );
    const secondaryFrames = secondaryState.frameCount;
    observations = true;
    await tick();
    scalar = await read("scalar");
    check(
      scalar[3] === (renderer._defaultViewState.frameCount - 1) % 64 &&
        secondaryState.frameCount === secondaryFrames,
      "AO sampling phase advanced because another View rendered"
    );
    secondary.dispose();
    secondaryTarget.destroy();
    const unlitScene = new Scene();
    const unlit = new StandardMaterial();
    unlit.is_unlit = true;
    unlitScene.add(Mesh.from(geometry, unlit));
    await renderer.prepare(unlitScene);
    currentScene = unlitScene;
    await tick();
    check(
      liveAo().length === 0 && (await read("debug")).every((v) => v === 1),
      "Unlit AO debug forced AO work"
    );
    currentScene = new Scene();
    await tick();
    check(
      liveAo().length === 0 &&
        renderer._defaultViewState.aoKey === null &&
        renderer._defaultViewState.ao.evidence().allocatedBytes === 144,
      `Empty scene retained AO history: ${JSON.stringify({ stages: renderer._lastFrameGraph.program.stages,
        aoKey: renderer._defaultViewState.aoKey, ao: renderer._defaultViewState.ao.evidence() })}`
    );
    reports.push({
      strengthErrorBytes: strengthError,
      physicalUnitErrorBytes: unitError,
      defaultRestoreExact: true,
      radiusLateBinding: true,
      finalPowerLateBinding: true,
      modes: ["performance", "fast", "directional", "reference"],
      abortRetry: true,
      defer: true,
      motion: true,
      dynamicOccluderMeanErrorBytes: dynamicMeanError,
      oddResize: true,
      upscale: true,
      recovery: true,
      independentViewHistory: true,
      intermediateViews,
      sourceNoiseConsumers: ["debug-fixed", "native", "abort-retry", "bypass-fixed", "upscale"],
      unlitEmpty: true,
      cost: {
        output: [1920, 1080],
        dispatches: costPasses,
        logicalBytes,
        aoHistoryBytes,
        registeredBytes: accounting.totalBytes,
        registeredPeakBytes: accounting.peakBytes,
        registeredRetiredBytes: accounting.retiredBytes,
        sharedTransientPoolBytes: memory.transientPoolBytes,
        singleFrameCpuAndQueueMs: costMs,
        note: "One cold production frame plus debug/observers; not a GPU timing or speedup claim."
      },
      exposureGeneration
    });
    check(errors.length === 0, errors.join("\n"));
    return { cases: reports, gpuErrors: errors };
  } finally {
    for (const pair of buffers.values()) {
      pair.gpu.destroy();
      pair.cpu.destroy();
    }
    renderer.destroy();
    device.destroy();
  }
}
